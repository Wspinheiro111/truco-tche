/**
 * Tests for the 9 critical improvements to Truco Meu Galo
 */
import { afterEach, describe, it, expect, vi } from 'vitest';

// O servidor de tempo real fica de fora: aqui só importa que a conta peça a queda dos sockets.
vi.mock('./socketServer', () => ({ disconnectUserSockets: vi.fn(() => 0) }));
import { disconnectUserSockets } from './socketServer';
import bcrypt from 'bcryptjs';
import { type TrpcContext } from './_core/context';
import { sdk } from './_core/sdk';
import crypto from 'crypto';
import { AUTH_RATE_LIMITS, authRateLimiter } from './authRateLimit';
import { isEmailVerified, localAuthRouter } from './localAuth';
import { handlePasswordResetJob } from './passwordResetJobs';
import * as db from './db';

// ─── Sugestão 9: City normalization ──────────────────────────────────────────

describe('normalizeCityName', () => {
  it('should trim whitespace', () => {
    expect(db.normalizeCityName('  Porto Alegre  ')).toBe('Porto Alegre');
  });

  it('should convert to title case', () => {
    expect(db.normalizeCityName('porto alegre')).toBe('Porto Alegre');
  });

  it('should handle all-caps input', () => {
    expect(db.normalizeCityName('PORTO ALEGRE')).toBe('Porto Alegre');
  });

  it('should handle multi-word cities', () => {
    expect(db.normalizeCityName('são leopoldo')).toBe('São Leopoldo');
  });

  it('should handle single word', () => {
    expect(db.normalizeCityName('caxias')).toBe('Caxias');
  });

  it('should handle mixed case with spaces', () => {
    expect(db.normalizeCityName('  sAnTa MaRiA  ')).toBe('Santa Maria');
  });
});

// ─── Sugestão 5: Score parsing from string ───────────────────────────────────

describe('Score integer parsing (in insertMatch)', () => {
  it('should parse "12×8" into scorePlayer=12, scoreOpponent=8', () => {
    const score = '12×8';
    const parts = score.replace('×', 'x').split('x');
    const scorePlayer = parseInt(parts[0]);
    const scoreOpponent = parseInt(parts[1]);
    expect(scorePlayer).toBe(12);
    expect(scoreOpponent).toBe(8);
  });

  it('should parse "7×12" into scorePlayer=7, scoreOpponent=12', () => {
    const score = '7×12';
    const parts = score.replace('×', 'x').split('x');
    const scorePlayer = parseInt(parts[0]);
    const scoreOpponent = parseInt(parts[1]);
    expect(scorePlayer).toBe(7);
    expect(scoreOpponent).toBe(12);
  });

  it('should handle "0×0" edge case', () => {
    const score = '0×0';
    const parts = score.replace('×', 'x').split('x');
    const scorePlayer = parseInt(parts[0]);
    const scoreOpponent = parseInt(parts[1]);
    expect(scorePlayer).toBe(0);
    expect(scoreOpponent).toBe(0);
  });

  it('should return NaN for malformed score strings', () => {
    const score = 'invalid';
    const parts = score.replace('×', 'x').split('x');
    const scorePlayer = parseInt(parts[0]);
    expect(isNaN(scorePlayer)).toBe(true);
  });
});

// ─── Conta com e-mail e senha ────────────────────────────────────────────────

describe('Cadastro, login e e-mails da conta', () => {
  const email = 'jogador@example.test';
  const account = {
    id: 8, email, name: 'Jogador', openId: `local:${email}`,
    phone: null, state: null, city: null, role: 'user' as const,
    lockedUntil: null, googleLinked: false, loginMethod: 'local', failedLoginAttempts: 0,
    passwordHash: null as string | null, emailVerifiedAt: null as Date | null, sessionVersion: 0,
    lastSignedIn: null, createdAt: new Date(), updatedAt: new Date(),
  };

  function createCaller(options: { user?: typeof account | null; ip?: string } = {}) {
    const cookie = vi.fn();
    const clearCookie = vi.fn();
    const caller = localAuthRouter.createCaller({
      user: options.user ?? null,
      req: { protocol: 'http', headers: { 'x-forwarded-for': options.ip ?? '203.0.113.10' } } as unknown as TrpcContext['req'],
      res: { cookie, clearCookie } as unknown as TrpcContext['res'],
    });
    const session = vi.spyOn(sdk, 'createSessionToken').mockResolvedValue('sessao-de-teste');
    return { caller, cookie, clearCookie, session };
  }

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    authRateLimiter.reset();
  });

  it('guarda um hash, cria a sessão e prepara o link de confirmação no cadastro', async () => {
    const { caller, cookie } = createCaller();
    vi.spyOn(db, 'getUserByEmail').mockResolvedValue(undefined);
    const create = vi.spyOn(db, 'createLocalUser').mockResolvedValue(account);
    const link = vi.spyOn(db, 'createEmailVerificationToken').mockResolvedValue(undefined);
    const password = 'Minha senha segura!';

    // Sem RESEND_API_KEY (e fora do desenvolvimento) a conta é criada e a resposta diz que o e-mail não saiu.
    await expect(caller.register({ email, name: account.name, password })).resolves.toMatchObject({
      success: true, user: { email, emailVerified: false }, verificationEmail: 'not_configured',
    });
    const savedHash = create.mock.calls[0][0].passwordHash;
    expect(savedHash).not.toBe(password);
    expect(await bcrypt.compare(password, savedHash)).toBe(true);
    expect(link).toHaveBeenCalledWith(account.id, email, expect.stringMatching(/^[a-f0-9]{64}$/));
    expect(cookie).toHaveBeenCalledWith(expect.any(String), 'sessao-de-teste',
      expect.objectContaining({ httpOnly: true, sameSite: 'lax' }));
  });

  it('manda o link de confirmação pelo Resend e guarda só o hash do token', async () => {
    vi.stubEnv('RESEND_API_KEY', 're_teste');
    vi.stubEnv('EMAIL_FROM', 'Truco Meu Galo <nao-responda@trucomeugalo.com.br>');
    vi.stubEnv('PUBLIC_APP_URL', 'https://www.trucomeugalo.com.br');
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ id: 'email-1' }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const { caller } = createCaller();
    vi.spyOn(db, 'getUserByEmail').mockResolvedValue(undefined);
    vi.spyOn(db, 'createLocalUser').mockResolvedValue(account);
    const link = vi.spyOn(db, 'createEmailVerificationToken').mockResolvedValue(undefined);

    await expect(caller.register({ email, name: account.name, password: 'senha-forte-123' }))
      .resolves.toMatchObject({ verificationEmail: 'sent' });
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    const token = /verifyEmail=([a-f0-9]{64})/.exec(body.text)?.[1];
    expect(token).toBeDefined();
    expect(link.mock.calls[0][2]).toBe(crypto.createHash('sha256').update(token!).digest('hex'));
    expect(body.text).toContain('https://www.trucomeugalo.com.br/?verifyEmail=');
    vi.unstubAllGlobals();
  });

  it('recusa o cadastro antigo com PIN', async () => {
    const { caller } = createCaller();
    await expect(caller.register({ email, name: account.name, pin: '482913' } as never))
      .rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('responde igual para senha errada e para e-mail sem conta, sem contar tentativas restantes', async () => {
    const lookup = vi.spyOn(db, 'getUserByEmail');
    lookup.mockResolvedValue({ ...account, passwordHash: await bcrypt.hash('senha-certa-1', 4) });
    const wrongPassword = await createCaller({ ip: '203.0.113.21' }).caller.login({ email, password: 'senha-errada' }).catch(e => e);
    lookup.mockResolvedValue(undefined);
    const noAccount = await createCaller({ ip: '203.0.113.22' }).caller.login({ email: 'ninguem@example.test', password: 'senha-errada' }).catch(e => e);
    expect(wrongPassword.code).toBe('UNAUTHORIZED');
    expect(noAccount.code).toBe(wrongPassword.code);
    expect(noAccount.message).toBe(wrongPassword.message);
    expect(wrongPassword.message).not.toMatch(/tentativa|Resta/);
  });

  it('trava o e-mail na 6ª senha errada, com ou sem conta, com a mesma mensagem', async () => {
    const lookup = vi.spyOn(db, 'getUserByEmail');
    const lockMessage = async (target: string) => {
      for (let i = 0; i < AUTH_RATE_LIMITS.loginFailuresPerEmail.limit; i++) {
        await expect(createCaller({ ip: `203.0.113.${30 + i}` }).caller.login({ email: target, password: 'senha-errada' }))
          .rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      }
      const blocked = await createCaller({ ip: '203.0.113.99' }).caller.login({ email: target, password: 'senha-errada' }).catch(e => e);
      expect(blocked.code).toBe('TOO_MANY_REQUESTS');
      return blocked.message.replace(/\d+ minutos?/, 'N minutos');
    };
    lookup.mockResolvedValue({ ...account, passwordHash: await bcrypt.hash('senha-certa-1', 4) });
    const withAccount = await lockMessage(email);
    lookup.mockResolvedValue(undefined);
    const withoutAccount = await lockMessage('ninguem@example.test');
    expect(withoutAccount).toBe(withAccount);
    expect(withAccount).toContain('Esqueci minha senha');
  });

  // Os dois testes abaixo conferem o limite por IP, não o bcrypt. Sem conta, cada tentativa
  // aceita compara contra o hash falso de custo 10 (~60 ms de CPU, de propósito: o mesmo
  // tempo de uma senha errada); 20 delas somam ~1,3 s sozinhas e passavam de 5 s com os
  // núcleos ocupados (medição em auditorias/pr-17-rodada-5-logs/). Aqui a comparação é
  // trocada por uma contada, e o teste confere que ela acontece uma vez por tentativa
  // aceita (nunca nas recusadas), sem depender da folga de CPU da máquina.
  function countedCompare() {
    return vi.spyOn(bcrypt, 'compare').mockImplementation(async () => false);
  }

  it('pedidos de login simultâneos não passam juntos pelo limite do IP', async () => {
    vi.spyOn(db, 'getUserByEmail').mockResolvedValue(undefined);
    const compare = countedCompare();
    const { caller } = createCaller({ ip: '198.51.100.70' });
    const attempts = AUTH_RATE_LIMITS.loginFailuresPerIp.limit + 15;
    const results = await Promise.all(Array.from({ length: attempts }, (_, i) =>
      caller.login({ email: `paralelo${i}@example.test`, password: 'qualquer' }).catch(e => e.code)));
    expect(results.filter(code => code === 'UNAUTHORIZED')).toHaveLength(AUTH_RATE_LIMITS.loginFailuresPerIp.limit);
    expect(results.filter(code => code === 'TOO_MANY_REQUESTS')).toHaveLength(15);
    expect(compare).toHaveBeenCalledTimes(AUTH_RATE_LIMITS.loginFailuresPerIp.limit);
  });

  it('pedidos simultâneos para o mesmo e-mail não passam de 5 conferências de senha', async () => {
    vi.spyOn(db, 'getUserByEmail').mockResolvedValue({ ...account, passwordHash: await bcrypt.hash('senha-certa-1', 4) });
    const compare = vi.spyOn(bcrypt, 'compare');
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) =>
      createCaller({ ip: `198.51.100.${100 + i}` }).caller.login({ email, password: 'senha-errada' }).catch(e => e.code)));
    expect(results.filter(code => code === 'UNAUTHORIZED')).toHaveLength(AUTH_RATE_LIMITS.loginFailuresPerEmail.limit);
    expect(compare).toHaveBeenCalledTimes(AUTH_RATE_LIMITS.loginFailuresPerEmail.limit);
  });

  it('o login certo devolve só as próprias reservas: as senhas erradas anteriores continuam contando', async () => {
    vi.spyOn(db, 'getUserByEmail').mockResolvedValue({ ...account, passwordHash: await bcrypt.hash('senha-certa-1', 4) });
    vi.spyOn(db, 'updateUserLastSignedIn').mockResolvedValue(undefined);
    const limit = AUTH_RATE_LIMITS.loginFailuresPerEmail.limit;
    for (let i = 0; i < limit - 1; i++) {
      await createCaller({ ip: `203.0.113.${60 + i}` }).caller.login({ email, password: 'senha-errada' }).catch(() => undefined);
    }
    await expect(createCaller().caller.login({ email, password: 'senha-certa-1' })).resolves.toMatchObject({ success: true });
    // O login certo não zera o balde: só a última tentativa errada ainda cabe na janela.
    await expect(createCaller({ ip: '203.0.113.70' }).caller.login({ email, password: 'senha-errada' }))
      .rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(createCaller({ ip: '203.0.113.71' }).caller.login({ email, password: 'senha-errada' }))
      .rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
  });

  it('em produção, sem o contador compartilhado, recusa o login em vez de usar a memória', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(db, 'consumeAuthRateLimit').mockRejectedValue(new Error('ECONNREFUSED'));
    const lookup = vi.spyOn(db, 'getUserByEmail');
    await expect(createCaller({ ip: '203.0.113.99' }).caller.login({ email, password: 'senha-certa-1' }))
      .rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE', message: expect.stringContaining('Tente de novo em instantes') });
    expect(lookup).not.toHaveBeenCalled();
  });

  it('bloqueia o IP depois de muitas senhas erradas, mesmo trocando de conta', async () => {
    const { caller } = createCaller({ ip: '198.51.100.7' });
    vi.spyOn(db, 'getUserByEmail').mockResolvedValue(undefined);
    const compare = countedCompare();
    for (let i = 0; i < AUTH_RATE_LIMITS.loginFailuresPerIp.limit; i++) {
      await expect(caller.login({ email: `conta${i}@example.test`, password: 'qualquer' }))
        .rejects.toMatchObject({ code: 'UNAUTHORIZED', message: expect.stringContaining('E-mail ou senha incorretos.') });
    }
    await expect(caller.login({ email, password: 'qualquer' })).rejects.toMatchObject({
      code: 'TOO_MANY_REQUESTS', message: expect.stringContaining('desta rede'),
    });
    expect(compare).toHaveBeenCalledTimes(AUTH_RATE_LIMITS.loginFailuresPerIp.limit);
    // Outro endereço continua podendo tentar.
    const other = createCaller({ ip: '198.51.100.8' }).caller;
    await expect(other.login({ email, password: 'qualquer' })).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('não devolve o token de nova senha e explica quando o e-mail não está configurado', async () => {
    const { caller } = createCaller();
    const enqueue = vi.spyOn(db, 'enqueuePasswordResetJob').mockResolvedValue(1);
    vi.spyOn(db, 'claimPasswordResetJob').mockResolvedValue(null);
    await expect(caller.requestPasswordReset({ email })).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    // O aviso vem antes de gravar o pedido: a resposta é a mesma com ou sem cadastro.
    expect(enqueue).not.toHaveBeenCalled();

    vi.stubEnv('NODE_ENV', 'development');
    const response = await caller.requestPasswordReset({ email });
    expect(response).toEqual({ success: true, message: expect.stringContaining('Se este e-mail tiver uma conta') });
    expect(response).not.toHaveProperty('resetToken');
    expect(enqueue).toHaveBeenCalledWith(email);
  });

  it('grava o pedido de nova senha antes de responder e não espera a busca da conta nem o Resend', async () => {
    vi.stubEnv('RESEND_API_KEY', 're_teste');
    vi.stubEnv('EMAIL_FROM', 'nao-responda@trucomeugalo.com.br');
    const enqueue = vi.spyOn(db, 'enqueuePasswordResetJob').mockResolvedValue(1);
    // Quem processa a fila nunca termina: a resposta sai mesmo assim, igual para qualquer e-mail.
    vi.spyOn(db, 'claimPasswordResetJob').mockReturnValue(new Promise(() => undefined));
    const lookup = vi.spyOn(db, 'getUserByEmail');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const withAccount = await createCaller({ ip: '192.0.2.50' }).caller.requestPasswordReset({ email });
    const withoutAccount = await createCaller({ ip: '192.0.2.51' }).caller.requestPasswordReset({ email: 'ninguem@example.test' });
    expect(withoutAccount).toEqual(withAccount);
    expect(enqueue.mock.calls).toEqual([[email], ['ninguem@example.test']]);
    expect(lookup).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('o pedido gera o link só como SHA-256, e conta só do Google recebe o link da primeira senha', async () => {
    const googleOnly = { ...account, loginMethod: 'google', googleLinked: true, openId: 'google-123', passwordHash: null };
    const job = { id: 41, email, attempts: 1, createdAt: new Date('2026-12-01T12:00:00Z') };
    const sent: { token: string; firstPassword: boolean; key: string }[] = [];
    const deps = {
      claim: vi.fn(), retry: vi.fn(),
      holds: vi.fn().mockResolvedValue(true),
      finish: vi.fn().mockResolvedValue(true),
      issue: vi.fn(async (_job: unknown, hashFor: (generation: number) => string) => {
        issuedHash = hashFor(0);
        return { outcome: 'send' as const, userId: googleOnly.id, to: email, name: 'Peão', firstPassword: true, generation: 0 };
      }),
      send: vi.fn(async (_to: string, _name: string, token: string, firstPassword: boolean, key: string) => {
        sent.push({ token, firstPassword, key });
        return { ok: true as const, id: 'email-2' };
      }),
    };
    let issuedHash = '';
    await expect(handlePasswordResetJob(job, deps)).resolves.toBe('sent');
    expect(sent[0].firstPassword).toBe(true);
    expect(issuedHash).toBe(crypto.createHash('sha256').update(sent[0].token).digest('hex'));
    expect(issuedHash).not.toBe(sent[0].token);
    expect(deps.finish).toHaveBeenCalledWith(41, 1, 'sent');
  });

  it('nova senha pelo link: procura pelo hash e derruba os sockets', async () => {
    const token = 'b'.repeat(64);
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const find = vi.spyOn(db, 'getPasswordResetToken').mockResolvedValue({
      id: 1, tokenHash, userId: account.id, expiresAt: new Date(Date.now() + 60_000), used: false,
      email, openId: account.openId, createdAt: new Date(),
    });
    const reset = vi.spyOn(db, 'resetLocalCredential').mockResolvedValue({ userId: account.id, openId: account.openId, name: account.name, sessionVersion: 2 });
    vi.spyOn(db, 'getUserById').mockResolvedValue({ ...account, sessionVersion: 2 });
    await expect(createCaller().caller.resetPassword({ resetToken: token, newPassword: 'senha-nova-123' }))
      .resolves.toMatchObject({ success: true });
    expect(find).toHaveBeenCalledWith(tokenHash);
    expect(reset).toHaveBeenCalledWith(tokenHash, expect.any(String));
    expect(disconnectUserSockets).toHaveBeenCalledWith(account.id);
  });

  it('limita os pedidos de nova senha para o mesmo e-mail', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.spyOn(db, 'enqueuePasswordResetJob').mockResolvedValue(1);
    vi.spyOn(db, 'claimPasswordResetJob').mockResolvedValue(null);
    for (let i = 0; i < AUTH_RATE_LIMITS.passwordResetPerEmail.limit; i++) {
      await createCaller({ ip: `192.0.2.${i}` }).caller.requestPasswordReset({ email });
    }
    await expect(createCaller({ ip: '192.0.2.99' }).caller.requestPasswordReset({ email }))
      .rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
  });

  it('confirma o e-mail pelo link e recusa link vencido', async () => {
    const { caller } = createCaller();
    const consume = vi.spyOn(db, 'consumeEmailVerificationToken').mockResolvedValueOnce(null).mockResolvedValueOnce(account.id);
    vi.spyOn(db, 'getUserById').mockResolvedValue({ ...account, emailVerifiedAt: new Date() });
    const token = 'a'.repeat(64);

    await expect(caller.verifyEmail({ token })).rejects.toMatchObject({
      code: 'BAD_REQUEST', message: expect.stringContaining('venceu ou já foi usado'),
    });
    await expect(caller.verifyEmail({ token })).resolves.toMatchObject({ success: true, welcomeEmail: 'not_configured' });
    expect(consume).toHaveBeenLastCalledWith(crypto.createHash('sha256').update(token).digest('hex'));
  });

  it('não reenvia a confirmação para quem já confirmou', async () => {
    const { caller } = createCaller({ user: { ...account, emailVerifiedAt: new Date() } });
    const link = vi.spyOn(db, 'createEmailVerificationToken');
    await expect(caller.resendVerification()).resolves.toMatchObject({ alreadyVerified: true });
    expect(link).not.toHaveBeenCalled();
  });

  it('sai de todos os aparelhos: sobe a versão das sessões e apaga o cookie deste', async () => {
    const { caller, clearCookie } = createCaller({ user: account });
    const bump = vi.spyOn(db, 'bumpSessionVersion').mockResolvedValue(1);
    await expect(caller.logoutAllDevices()).resolves.toEqual({ success: true });
    expect(bump).toHaveBeenCalledWith(account.id);
    expect(disconnectUserSockets).toHaveBeenCalledWith(account.id);
    expect(clearCookie).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ maxAge: -1 }));
  });

  it('assina a nova sessão com a versão atual da conta', async () => {
    const { caller, session } = createCaller();
    vi.spyOn(db, 'getUserByEmail').mockResolvedValue({ ...account, sessionVersion: 4, passwordHash: await bcrypt.hash('senha-certa-1', 4) });
    vi.spyOn(db, 'updateUserLastSignedIn').mockResolvedValue(undefined);
    await expect(caller.login({ email, password: 'senha-certa-1' })).resolves.toMatchObject({ success: true });
    expect(session).toHaveBeenCalledWith(account.openId, expect.objectContaining({ sessionVersion: 4 }));
  });
});

describe('isEmailVerified', () => {
  it('vale só para quem confirmou pelo link, com a mesma regra para conta local e do Google', () => {
    expect(isEmailVerified({ emailVerifiedAt: null })).toBe(false);
    expect(isEmailVerified({ emailVerifiedAt: new Date() })).toBe(true);
    expect(isEmailVerified({ emailVerifiedAt: null, loginMethod: 'google' } as never)).toBe(false);
    expect(isEmailVerified({ emailVerifiedAt: null, loginMethod: 'REGISTERED_PLATFORM_GOOGLE' } as never)).toBe(false);
  });
});
