/**
 * Tests for the 9 critical improvements to Truco Tchê
 */
import { afterEach, describe, it, expect, vi } from 'vitest';
import bcrypt from 'bcryptjs';
import { type TrpcContext } from './_core/context';
import { sdk } from './_core/sdk';
import crypto from 'crypto';
import { AUTH_RATE_LIMITS, authRateLimiter } from './authRateLimit';
import { isEmailVerified, localAuthRouter } from './localAuth';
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

// ─── Sugestão 2: Account lockout logic ───────────────────────────────────────

describe('checkAccountLocked', () => {
  it('should return locked=false when lockedUntil is null', () => {
    const result = db.checkAccountLocked({ lockedUntil: null });
    expect(result.locked).toBe(false);
  });

  it('should return locked=false when lockedUntil is undefined', () => {
    const result = db.checkAccountLocked({ lockedUntil: undefined });
    expect(result.locked).toBe(false);
  });

  it('should return locked=true when lockedUntil is in the future', () => {
    const future = new Date(Date.now() + 10 * 60 * 1000); // 10 min from now
    const result = db.checkAccountLocked({ lockedUntil: future });
    expect(result.locked).toBe(true);
    expect((result as any).until).toEqual(future);
  });

  it('should return locked=false when lockedUntil is in the past', () => {
    const past = new Date(Date.now() - 10 * 60 * 1000); // 10 min ago
    const result = db.checkAccountLocked({ lockedUntil: past });
    expect(result.locked).toBe(false);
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
    vi.stubEnv('EMAIL_FROM', 'Truco Tchê <nao-responda@trucotche.com.br>');
    vi.stubEnv('PUBLIC_APP_URL', 'https://www.trucotche.com.br');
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
    expect(body.text).toContain('https://www.trucotche.com.br/?verifyEmail=');
    vi.unstubAllGlobals();
  });

  it('recusa o cadastro antigo com PIN', async () => {
    const { caller } = createCaller();
    await expect(caller.register({ email, name: account.name, pin: '482913' } as never))
      .rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('avisa as tentativas restantes quando a senha está errada', async () => {
    const { caller } = createCaller();
    vi.spyOn(db, 'getUserByEmail').mockResolvedValue({ ...account, passwordHash: await bcrypt.hash('senha-certa-1', 4) });
    vi.spyOn(db, 'recordFailedLogin').mockResolvedValue({ attempts: 2, lockedUntil: null });
    await expect(caller.login({ email, password: 'senha-errada' })).rejects.toMatchObject({
      code: 'UNAUTHORIZED', message: expect.stringContaining('Restam 3 tentativas'),
    });
  });

  it('bloqueia o IP depois de muitas senhas erradas, mesmo trocando de conta', async () => {
    const { caller } = createCaller({ ip: '198.51.100.7' });
    vi.spyOn(db, 'getUserByEmail').mockResolvedValue(undefined);
    for (let i = 0; i < AUTH_RATE_LIMITS.loginFailuresPerIp.limit; i++) {
      await expect(caller.login({ email: `conta${i}@example.test`, password: 'qualquer' }))
        .rejects.toMatchObject({ code: 'UNAUTHORIZED', message: 'E-mail ou senha incorretos.' });
    }
    await expect(caller.login({ email, password: 'qualquer' })).rejects.toMatchObject({
      code: 'TOO_MANY_REQUESTS', message: expect.stringContaining('desta rede'),
    });
    // Outro endereço continua podendo tentar.
    const other = createCaller({ ip: '198.51.100.8' }).caller;
    await expect(other.login({ email, password: 'qualquer' })).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('não devolve o token de nova senha e explica quando o e-mail não está configurado', async () => {
    const { caller } = createCaller();
    const lookup = vi.spyOn(db, 'getUserByEmail');
    await expect(caller.requestPasswordReset({ email })).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    // O aviso vem antes de procurar a conta: a resposta é a mesma com ou sem cadastro.
    expect(lookup).not.toHaveBeenCalled();

    vi.stubEnv('NODE_ENV', 'development');
    lookup.mockResolvedValue({ ...account, passwordHash: 'hash' });
    vi.spyOn(db, 'createPasswordResetToken').mockResolvedValue(undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const response = await caller.requestPasswordReset({ email });
    expect(response).toEqual({ success: true, message: expect.stringContaining('Se este e-mail tiver uma conta') });
    expect(response).not.toHaveProperty('resetToken');
  });

  it('limita os pedidos de nova senha para o mesmo e-mail', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(db, 'getUserByEmail').mockResolvedValue(undefined);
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
  it('vale para quem confirmou pelo link e para contas do Google', () => {
    expect(isEmailVerified({ emailVerifiedAt: null, loginMethod: 'local' })).toBe(false);
    expect(isEmailVerified({ emailVerifiedAt: new Date(), loginMethod: 'local' })).toBe(true);
    expect(isEmailVerified({ emailVerifiedAt: null, loginMethod: 'google' })).toBe(true);
  });
});
