import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { AuthRateLimiter, RateLimiter, getClientIp, rateLimitKeyForRequest, rateLimitStoreKey, type RateLimitStore } from './authRateLimit';
import { buildPasswordResetEmail, buildVerificationEmail, getEmailConfig, getPublicAppUrl, getResendEndpoint, logEmailConfigStatus, sendEmail } from './email';
import { decideAccountLink } from './_core/oauth';
import { guardSocketHandlers, SESSION_REVOKED_MESSAGE } from './socketGuard';
import * as db from './db';
import { isSocketSessionCurrent } from './socketServer';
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
    vi.stubEnv('EMAIL_FROM', 'Truco Meu Galo <nao-responda@trucomeugalo.com.br>');
    vi.stubEnv('EMAIL_REPLY_TO', 'contato@trucomeugalo.com.br');
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ id: 'abc' }), { status: 200 }));
    await expect(sendEmail({ ...message, idempotencyKey: 'welcome-1' }, fetchMock)).resolves.toEqual({ ok: true, id: 'abc' });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.resend.com/emails');
    expect(init.headers).toMatchObject({ Authorization: 'Bearer re_chave', 'Idempotency-Key': 'welcome-1' });
    expect(JSON.parse(init.body)).toEqual({
      from: 'Truco Meu Galo <nao-responda@trucomeugalo.com.br>',
      to: ['peao@example.test'],
      subject: 'Assunto',
      html: '<p>oi</p>',
      text: 'oi',
      reply_to: 'contato@trucomeugalo.com.br',
    });
  });

  it('devolve send_failed quando o Resend recusa ou a rede cai', async () => {
    vi.stubEnv('RESEND_API_KEY', 're_chave');
    vi.stubEnv('EMAIL_FROM', 'nao-responda@trucomeugalo.com.br');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const refused = vi.fn().mockResolvedValue(new Response('{"message":"domain not verified"}', { status: 403 }));
    await expect(sendEmail(message, refused)).resolves.toEqual({ ok: false, reason: 'send_failed' });
    const offline = vi.fn().mockRejectedValue(new TypeError('fetch failed'));
    await expect(sendEmail(message, offline)).resolves.toEqual({ ok: false, reason: 'send_failed' });
  });

  it('escapa o nome do jogador no HTML do e-mail', () => {
    const { html, text } = buildVerificationEmail('<img src=x onerror=alert(1)>', 'https://www.trucomeugalo.com.br/?verifyEmail=abc');
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(text).toContain('https://www.trucomeugalo.com.br/?verifyEmail=abc');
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
    const current = await sdk.signSession({ openId: 'local:a@b.c', appId: 'truco-meu-galo', name: 'A', sessionVersion: 3 });
    expect(await sdk.verifySession(current)).toMatchObject({ openId: 'local:a@b.c', sessionVersion: 3 });
    const legacy = await sdk.signSession({ openId: 'local:a@b.c', appId: 'truco-meu-galo', name: 'A' });
    expect(await sdk.verifySession(legacy)).toMatchObject({ sessionVersion: 0 });
  });

  it('só aceita a sessão da versão atual da conta', () => {
    expect(isSessionCurrent(0, 0)).toBe(true);
    expect(isSessionCurrent(0, null)).toBe(true);
    expect(isSessionCurrent(0, 1)).toBe(false);
    expect(isSessionCurrent(2, 2)).toBe(true);
  });
});

describe('Endereços usados nos e-mails', () => {
  it('ignora o Resend falso em produção', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(getResendEndpoint({ RESEND_API_URL: 'http://127.0.0.1:4010/emails', NODE_ENV: 'production' })).toBe('https://api.resend.com/emails');
    expect(getResendEndpoint({ RESEND_API_URL: 'http://127.0.0.1:4010/emails', NODE_ENV: 'development' })).toBe('http://127.0.0.1:4010/emails');
    expect(getResendEndpoint({ NODE_ENV: 'production' })).toBe('https://api.resend.com/emails');
  });

  it('aceita só https com a origem do site; http só para localhost fora da produção', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const fallback = 'https://www.trucomeugalo.com.br';
    expect(getPublicAppUrl({ PUBLIC_APP_URL: 'https://novotrucotche.manus.space' })).toBe('https://novotrucotche.manus.space');
    expect(getPublicAppUrl({ PUBLIC_APP_URL: 'https://trucomeugalo.com.br/' })).toBe('https://trucomeugalo.com.br');
    expect(getPublicAppUrl({})).toBe(fallback);
    expect(getPublicAppUrl({ PUBLIC_APP_URL: 'http://www.trucomeugalo.com.br' })).toBe(fallback);
    expect(getPublicAppUrl({ PUBLIC_APP_URL: 'https://user:senha@outro.site' })).toBe(fallback);
    expect(getPublicAppUrl({ PUBLIC_APP_URL: 'https://outro.site/caminho?x=1' })).toBe(fallback);
    expect(getPublicAppUrl({ PUBLIC_APP_URL: 'javascript:alert(1)' })).toBe(fallback);
    expect(getPublicAppUrl({ PUBLIC_APP_URL: 'http://localhost:3000', NODE_ENV: 'development' })).toBe('http://localhost:3000');
    expect(getPublicAppUrl({ PUBLIC_APP_URL: 'http://localhost:3000', NODE_ENV: 'production' })).toBe(fallback);
  });

  it('o e-mail da primeira senha tem assunto e texto próprios', () => {
    expect(buildPasswordResetEmail('Ana', 'https://x.test/?resetToken=1', true).subject).toContain('Crie uma senha');
    expect(buildPasswordResetEmail('Ana', 'https://x.test/?resetToken=1').subject).toContain('Redefinir');
  });
});

describe('Login pelo Google com o e-mail de uma conta local', () => {
  const local = {
    id: 7, openId: 'local:ana@example.test', email: 'ana@example.test', loginMethod: 'local',
    googleLinked: false, emailVerifiedAt: new Date() as Date | null, sessionVersion: 2,
  };
  const intent = { userId: 7, openId: 'local:ana@example.test', email: 'ana@example.test', sessionVersion: 2 };
  const session = { id: 7, sessionVersion: 2 };

  it('o mesmo e-mail nunca basta: sem pedido de vínculo do dono logado, recusa, seja qual for o provedor', () => {
    expect(decideAccountLink(local, { openId: 'g-1' }, null, null)).toBe('refuse');
    expect(decideAccountLink(local, { openId: 'g-1' }, null, session)).toBe('refuse');
    expect(decideAccountLink(local, { openId: 'g-1' }, intent, null)).toBe('refuse');
  });

  it('liga só com pedido e sessão da mesma conta, na mesma versão, e e-mail confirmado no Truco Meu Galo', () => {
    expect(decideAccountLink(local, { openId: 'g-1' }, intent, session)).toBe('link');
    expect(decideAccountLink({ ...local, emailVerifiedAt: null }, { openId: 'g-1' }, intent, session)).toBe('refuse');
    expect(decideAccountLink(local, { openId: 'g-1' }, { ...intent, userId: 8 }, session)).toBe('refuse');
    expect(decideAccountLink(local, { openId: 'g-1' }, intent, { id: 8, sessionVersion: 2 })).toBe('refuse');
    expect(decideAccountLink(local, { openId: 'g-1' }, { ...intent, sessionVersion: 1 }, session)).toBe('refuse');
    expect(decideAccountLink({ ...local, sessionVersion: 3 }, { openId: 'g-1' }, intent, { id: 7, sessionVersion: 3 })).toBe('refuse');
    expect(decideAccountLink(local, { openId: 'g-1' }, { ...intent, email: 'outra@example.test' }, session)).toBe('refuse');
  });

  it('sem conta local, ou conta já ligada, nada muda', () => {
    expect(decideAccountLink(undefined, { openId: 'g-1' }, null, null)).toBe('none');
    expect(decideAccountLink({ ...local, googleLinked: true }, { openId: 'g-1' }, null, null)).toBe('none');
    expect(decideAccountLink({ ...local, openId: 'g-1' }, { openId: 'g-1' }, null, null)).toBe('none');
  });
});

describe('Limites guardados fora da memória', () => {
  function fakeStore(): RateLimitStore & { hits: Map<string, number> } {
    const hits = new Map<string, number>();
    return {
      hits,
      async consume(key, rule) {
        await new Promise(resolve => setTimeout(resolve, Math.random() * 5));
        const count = (hits.get(key) ?? 0) + 1;
        hits.set(key, count);
        return { allowed: count <= rule.limit, retryAfterMs: count <= rule.limit ? 0 : rule.windowMs, windowId: 'w1' };
      },
      async release(key) { hits.set(key, Math.max(0, (hits.get(key) ?? 0) - 1)); return true; },
    };
  }

  it('usa o contador compartilhado e guarda só o hash do IP ou do e-mail', async () => {
    const store = fakeStore();
    const limiter = new AuthRateLimiter(undefined, store);
    const results = await Promise.all(Array.from({ length: 9 }, () => limiter.consume('loginFailuresPerEmail', 'ana@example.test')));
    expect(results.filter(wait => wait === 0)).toHaveLength(5);
    const [key] = Array.from(store.hits.keys());
    expect(key).toBe(rateLimitStoreKey('loginFailuresPerEmail', 'ana@example.test'));
    expect(key).not.toContain('ana@');
  });

  it('fora da produção, com o banco fora do ar, cai no contador em memória', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const broken: RateLimitStore = {
      consume: async () => { throw new Error('ECONNREFUSED'); },
      release: async () => false,
    };
    const limiter = new AuthRateLimiter(undefined, broken, undefined, () => false);
    const waits = [];
    for (let i = 0; i < 6; i++) waits.push(await limiter.consume('loginFailuresPerEmail', 'ana@example.test'));
    expect(waits.slice(0, 5).every(wait => wait === 0)).toBe(true);
    expect(waits[5]).toBeGreaterThan(0);
  });
});

describe('Sockets com sessão encerrada', () => {
  function fakeSocket() {
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const emitted: [string, unknown][] = [];
    const socket = {
      on: (event: string, handler: (...args: unknown[]) => unknown) => { handlers.set(event, handler); return socket; },
      emit: (event: string, payload: unknown) => { emitted.push([event, payload]); return true; },
    };
    return { socket, handlers, emitted };
  }

  it('recusa o evento de um socket cuja sessão foi encerrada, com o código session_revoked', async () => {
    const { socket, handlers } = fakeSocket();
    let current = true;
    guardSocketHandlers(socket as never, { checkSession: async () => current });
    const played = vi.fn();
    socket.on('play_card', (_data: unknown, cb: (value: unknown) => void) => { played(); cb({ ok: true }); });
    const first = vi.fn();
    handlers.get('play_card')!({ cardId: '1-espada' }, first);
    await vi.waitFor(() => expect(first).toHaveBeenCalledWith({ ok: true }));
    current = false;
    const second = vi.fn();
    handlers.get('play_card')!({ cardId: '7-ouro' }, second);
    await vi.waitFor(() => expect(second).toHaveBeenCalledWith({ error: SESSION_REVOKED_MESSAGE, code: 'session_revoked' }));
    expect(played).toHaveBeenCalledTimes(1);
  });

  it('os eventos do mesmo socket começam na ordem em que chegaram, mesmo com a checagem lenta', async () => {
    const { socket, handlers } = fakeSocket();
    const delays = [30, 0, 10];
    let call = 0;
    guardSocketHandlers(socket as never, { checkSession: () => new Promise(resolve => setTimeout(() => resolve(true), delays[call++ % delays.length])) });
    const order: string[] = [];
    socket.on('play_card', (data: { cardId: string }) => { order.push(data.cardId); });
    for (const cardId of ['a', 'b', 'c']) handlers.get('play_card')!({ cardId });
    await vi.waitFor(() => expect(order).toEqual(['a', 'b', 'c']));
  });

  it('o próprio login do socket não passa pela checagem', () => {
    const { socket, handlers } = fakeSocket();
    const check = vi.fn(() => false);
    guardSocketHandlers(socket as never, { checkSession: check });
    const auth = vi.fn();
    socket.on('auth', auth);
    handlers.get('auth')!({ userId: 1 });
    expect(auth).toHaveBeenCalled();
    expect(check).not.toHaveBeenCalled();
  });

  it('confere a versão no banco: vale a atual, cai a antiga e cai conta apagada', async () => {
    const versions = vi.spyOn(db, 'getSessionVersions');
    versions.mockResolvedValue(new Map([[501, 3]]));
    await expect(isSocketSessionCurrent({ userId: 501, sessionVersion: 3 })).resolves.toBe('current');
    versions.mockResolvedValue(new Map([[502, 4]]));
    await expect(isSocketSessionCurrent({ userId: 502, sessionVersion: 3 })).resolves.toBe('revoked');
    versions.mockResolvedValue(new Map());
    await expect(isSocketSessionCurrent({ userId: 503, sessionVersion: 0 })).resolves.toBe('revoked');
    // Socket sem sessão de cookie (só em desenvolvimento) não é conferido.
    await expect(isSocketSessionCurrent(undefined)).resolves.toBe('current');
  });
});
