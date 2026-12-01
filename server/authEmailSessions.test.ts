import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { RateLimiter, getClientIp, rateLimitKeyForRequest } from './authRateLimit';
import { buildVerificationEmail, getEmailConfig, logEmailConfigStatus, sendEmail } from './email';
import { ENV } from './_core/env';
import { isSessionCurrent, sdk } from './_core/sdk';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('E-mail pelo Resend', () => {
  const message = { to: 'peao@example.test', subject: 'Assunto', html: '<p>oi</p>', text: 'oi' };

  it('sem chave não envia, avisa no log e devolve not_configured', async () => {
    vi.stubEnv('RESEND_API_KEY', '');
    vi.stubEnv('EMAIL_FROM', '');
    const fetchMock = vi.fn();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(getEmailConfig()).toBeNull();
    await expect(sendEmail(message, fetchMock)).resolves.toEqual({ ok: false, reason: 'not_configured' });
    expect(fetchMock).not.toHaveBeenCalled();
    logEmailConfigStatus();
    expect(warn).toHaveBeenLastCalledWith(expect.stringContaining('RESEND_API_KEY e EMAIL_FROM ausente'));
  });

  it('envia com remetente e resposta configurados e a chave no cabeçalho', async () => {
    vi.stubEnv('RESEND_API_KEY', 're_chave');
    vi.stubEnv('EMAIL_FROM', 'Truco Tchê <nao-responda@trucotche.com.br>');
    vi.stubEnv('EMAIL_REPLY_TO', 'contato@trucotche.com.br');
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ id: 'abc' }), { status: 200 }));
    await expect(sendEmail({ ...message, idempotencyKey: 'welcome-1' }, fetchMock)).resolves.toEqual({ ok: true, id: 'abc' });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.resend.com/emails');
    expect(init.headers).toMatchObject({ Authorization: 'Bearer re_chave', 'Idempotency-Key': 'welcome-1' });
    expect(JSON.parse(init.body)).toEqual({
      from: 'Truco Tchê <nao-responda@trucotche.com.br>',
      to: ['peao@example.test'],
      subject: 'Assunto',
      html: '<p>oi</p>',
      text: 'oi',
      reply_to: 'contato@trucotche.com.br',
    });
  });

  it('devolve send_failed quando o Resend recusa ou a rede cai', async () => {
    vi.stubEnv('RESEND_API_KEY', 're_chave');
    vi.stubEnv('EMAIL_FROM', 'nao-responda@trucotche.com.br');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const refused = vi.fn().mockResolvedValue(new Response('{"message":"domain not verified"}', { status: 403 }));
    await expect(sendEmail(message, refused)).resolves.toEqual({ ok: false, reason: 'send_failed' });
    const offline = vi.fn().mockRejectedValue(new TypeError('fetch failed'));
    await expect(sendEmail(message, offline)).resolves.toEqual({ ok: false, reason: 'send_failed' });
  });

  it('escapa o nome do jogador no HTML do e-mail', () => {
    const { html, text } = buildVerificationEmail('<img src=x onerror=alert(1)>', 'https://www.trucotche.com.br/?verifyEmail=abc');
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(text).toContain('https://www.trucotche.com.br/?verifyEmail=abc');
  });
});

describe('Limite de tentativas', () => {
  it('bloqueia ao atingir o limite e libera quando a janela vence', () => {
    let now = 1_000;
    const limiter = new RateLimiter({ teste: { limit: 2, windowMs: 60_000 } }, () => now);
    expect(limiter.consume('teste', 'ip')).toBe(0);
    expect(limiter.consume('teste', 'ip')).toBe(0);
    expect(limiter.consume('teste', 'ip')).toBe(60_000);
    expect(limiter.consume('teste', 'outro-ip')).toBe(0);
    now += 60_000;
    expect(limiter.consume('teste', 'ip')).toBe(0);
  });

  it('usa o endereço acrescentado pelo proxy, não o que o navegador inventa', () => {
    const req = { headers: { 'x-forwarded-for': '6.6.6.6, 203.0.113.5' }, socket: { remoteAddress: '10.0.0.1' } };
    expect(getClientIp(req, {})).toBe('203.0.113.5');
    expect(getClientIp(req, { TRUSTED_PROXY_HOPS: '2' })).toBe('6.6.6.6');
    expect(getClientIp(req, { TRUSTED_PROXY_HOPS: '0' })).toBe('10.0.0.1');
    expect(getClientIp({ headers: {}, socket: { remoteAddress: '10.0.0.2' } }, {})).toBe('10.0.0.2');
  });
});

describe('Limite por IP fora da produção', () => {
  it('só dispensa a própria máquina, e só em desenvolvimento', () => {
    const local = { headers: {}, socket: { remoteAddress: '127.0.0.1' } };
    expect(rateLimitKeyForRequest(local, { NODE_ENV: 'development' })).toBeNull();
    expect(rateLimitKeyForRequest(local, { NODE_ENV: 'production' })).toBe('127.0.0.1');
    const forwarded = { headers: { 'x-forwarded-for': '198.51.100.9' }, socket: { remoteAddress: '127.0.0.1' } };
    expect(rateLimitKeyForRequest(forwarded, { NODE_ENV: 'development' })).toBe('198.51.100.9');
  });
});

describe('Versão das sessões', () => {
  it('grava a versão no cookie e trata cookies antigos como versão 0', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const previousSecret = ENV.cookieSecret;
    ENV.cookieSecret = 'segredo-de-teste-com-tamanho-suficiente';
    onTestFinished(() => { ENV.cookieSecret = previousSecret; });
    const current = await sdk.signSession({ openId: 'local:a@b.c', appId: 'truco-tche', name: 'A', sessionVersion: 3 });
    expect(await sdk.verifySession(current)).toMatchObject({ openId: 'local:a@b.c', sessionVersion: 3 });
    const legacy = await sdk.signSession({ openId: 'local:a@b.c', appId: 'truco-tche', name: 'A' });
    expect(await sdk.verifySession(legacy)).toMatchObject({ sessionVersion: 0 });
  });

  it('só aceita a sessão da versão atual da conta', () => {
    expect(isSessionCurrent(0, 0)).toBe(true);
    expect(isSessionCurrent(0, null)).toBe(true);
    expect(isSessionCurrent(0, 1)).toBe(false);
    expect(isSessionCurrent(2, 2)).toBe(true);
  });
});
