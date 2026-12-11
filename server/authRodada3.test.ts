/**
 * Rodada 3 da auditoria do PR 17, sem banco: sessão dos sockets sem cache e sem
 * passar quando o banco não responde, limites que não caem para a memória em
 * produção, fila de nova senha (novas tentativas e idempotência), timeout do Resend
 * e a troca do PIN antigo no login.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('./socketServer', async importOriginal => {
  const actual = await importOriginal<typeof import('./socketServer')>();
  return { ...actual, disconnectUserSockets: vi.fn(() => 0) };
});
import bcrypt from 'bcryptjs';
import type { TrpcContext } from './_core/context';
import { sdk } from './_core/sdk';
import { AuthRateLimiter, RateLimiter, RateLimitUnavailableError, authRateLimiter, type RateLimitStore } from './authRateLimit';
import * as db from './db';
import { sendEmail } from './email';
import { localAuthRouter, meetsPasswordPolicy } from './localAuth';
import {
  PASSWORD_RESET_JOB_BACKOFF_MS,
  PASSWORD_RESET_JOB_MAX_ATTEMPTS,
  handlePasswordResetJob,
  passwordResetJobIdempotencyKey,
  passwordResetJobToken,
  type PasswordResetJobDeps,
} from './passwordResetJobs';
import { guardSocketHandlers, SESSION_UNVERIFIABLE_MESSAGE } from './socketGuard';
import { isSocketSessionCurrent } from './socketServer';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  authRateLimiter.reset();
});

describe('P1-17-02: sessão dos sockets', () => {
  it('lê a versão no banco a cada evento: a revogação vale já no evento seguinte, sem esperar cache', async () => {
    const versions = vi.spyOn(db, 'getSessionVersions');
    versions.mockResolvedValueOnce(new Map([[601, 3]]));
    await expect(isSocketSessionCurrent({ userId: 601, sessionVersion: 3 })).resolves.toBe('current');
    // "Sair de todos" em outra instância: a versão sobe no banco. O próximo evento já cai.
    versions.mockResolvedValueOnce(new Map([[601, 4]]));
    await expect(isSocketSessionCurrent({ userId: 601, sessionVersion: 3 })).resolves.toBe('revoked');
    expect(versions).toHaveBeenCalledTimes(2);
  });

  it('banco sem resposta (null ou erro): "unverifiable", nunca passa como sessão válida', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const versions = vi.spyOn(db, 'getSessionVersions');
    versions.mockResolvedValueOnce(null);
    await expect(isSocketSessionCurrent({ userId: 602, sessionVersion: 0 })).resolves.toBe('unverifiable');
    versions.mockRejectedValueOnce(new Error('ECONNRESET'));
    await expect(isSocketSessionCurrent({ userId: 602, sessionVersion: 0 })).resolves.toBe('unverifiable');
  });

  function fakeSocket() {
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const socket = {
      on: (event: string, handler: (...args: unknown[]) => unknown) => { handlers.set(event, handler); return socket; },
      emit: vi.fn(() => true),
    };
    return { socket, handlers };
  }

  it('o guard recusa o evento com session_unverifiable quando a sessão não pode ser conferida', async () => {
    for (const check of [async () => 'unverifiable' as const, async () => { throw new Error('banco fora'); }]) {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const { socket, handlers } = fakeSocket();
      guardSocketHandlers(socket as never, { checkSession: check });
      const played = vi.fn();
      socket.on('play_card', (_data: unknown, cb: (value: unknown) => void) => { played(); cb({ ok: true }); });
      const reply = vi.fn();
      handlers.get('play_card')!({ cardId: '1-espada' }, reply);
      await vi.waitFor(() => expect(reply).toHaveBeenCalledWith({ error: SESSION_UNVERIFIABLE_MESSAGE, code: 'session_unverifiable' }));
      expect(played).not.toHaveBeenCalled();
    }
  });
});

describe('P2-17-03: limites em produção e devolução por janela', () => {
  const broken: RateLimitStore = { consume: async () => { throw new Error('ECONNREFUSED'); }, release: async () => false };
  const empty: RateLimitStore = { consume: async () => null, release: async () => false };

  it('em produção, sem o contador compartilhado, recusa (não cai para a memória)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(new AuthRateLimiter(undefined, broken, undefined, () => true).reserve('loginFailuresPerIp', '203.0.113.1'))
      .rejects.toBeInstanceOf(RateLimitUnavailableError);
    await expect(new AuthRateLimiter(undefined, empty, undefined, () => true).reserve('loginFailuresPerIp', '203.0.113.1'))
      .rejects.toBeInstanceOf(RateLimitUnavailableError);
  });

  it('a reserva leva a janela: a devolução vai para o banco com essa janela, e recusa não devolve nada', async () => {
    const release = vi.fn(async () => true);
    const store: RateLimitStore = {
      consume: async (_key, rule) => ({ allowed: rule.limit > 0, retryAfterMs: 0, windowId: '2026-12-01 10:00:00.123000' }),
      release,
    };
    const limiter = new AuthRateLimiter(undefined, store, undefined, () => true);
    const reservation = await limiter.reserve('loginFailuresPerEmail', 'ana@example.test');
    await limiter.release(reservation);
    expect(release).toHaveBeenCalledWith(reservation.key, '2026-12-01 10:00:00.123000');
    await limiter.release({ ...reservation, wait: 1000 });
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('na memória, devolver uma reserva de janela vencida não desconta tentativas da janela nova', () => {
    let now = 0;
    const memory = new RateLimiter({ b: { limit: 2, windowMs: 1000 } }, () => now);
    const old = memory.reserve('b', 'x');
    now = 1500; // a janela venceu; outro pedido abre a janela nova
    memory.reserve('b', 'x');
    memory.reserve('b', 'x');
    memory.release('b', 'x', old.windowId);
    expect(memory.retryAfterMs('b', 'x')).toBeGreaterThan(0);
  });
});

describe('P2-17-11: fila de nova senha', () => {
  const job = { id: 77, email: 'peao@example.test', attempts: 1, createdAt: new Date('2026-12-01T12:00:00Z') };
  const user = { id: 9, email: 'peao@example.test', name: 'Peão', passwordHash: 'hash' };

  function deps(send: PasswordResetJobDeps['send']) {
    return {
      claim: vi.fn(),
      holds: vi.fn().mockResolvedValue(true),
      finish: vi.fn().mockResolvedValue(true),
      retry: vi.fn().mockResolvedValue(true),
      issue: vi.fn().mockResolvedValue({ outcome: 'send', userId: user.id, to: user.email, name: user.name, firstPassword: false, generation: 0 }),
      send: vi.fn(send),
    } satisfies PasswordResetJobDeps;
  }

  it('o link e a chave de idempotência são os mesmos em todas as tentativas do mesmo pedido', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const fake = deps(async () => ({ ok: false, reason: 'send_failed' }));
    await handlePasswordResetJob(job, fake);
    await handlePasswordResetJob({ ...job, attempts: 2 }, fake);
    const [first, second] = fake.send.mock.calls;
    expect(first[2]).toBe(second[2]);
    expect(first[4]).toBe(passwordResetJobIdempotencyKey(77, 0));
    expect(second[4]).toBe(first[4]);
    expect(first[2]).toBe(passwordResetJobToken(job, 0));
    expect(passwordResetJobToken({ ...job, id: 78 }, 0)).not.toBe(first[2]);
    // Geração nova (link anterior venceu sem uso): link e chave novos.
    expect(passwordResetJobToken(job, 1)).not.toBe(first[2]);
    expect(passwordResetJobIdempotencyKey(77, 1)).not.toBe(first[4]);
  });

  it('Resend fora: devolve à fila com espera crescente e desiste na 5ª tentativa, apagando o e-mail', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const fake = deps(async () => ({ ok: false, reason: 'send_failed' }));
    for (let attempts = 1; attempts < PASSWORD_RESET_JOB_MAX_ATTEMPTS; attempts++) {
      await expect(handlePasswordResetJob({ ...job, attempts }, fake)).resolves.toBe('retry');
      expect(fake.retry).toHaveBeenLastCalledWith(77, attempts, PASSWORD_RESET_JOB_BACKOFF_MS[attempts - 1]);
    }
    await expect(handlePasswordResetJob({ ...job, attempts: PASSWORD_RESET_JOB_MAX_ATTEMPTS }, fake)).resolves.toBe('failed');
    expect(fake.finish).toHaveBeenCalledWith(77, PASSWORD_RESET_JOB_MAX_ATTEMPTS, 'failed');
  });

  it('erro no meio (banco) também volta para a fila; e-mail sem conta termina sem enviar', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const broken = deps(async () => ({ ok: true, id: 'x' }));
    broken.issue.mockRejectedValueOnce(new Error('ECONNRESET'));
    await expect(handlePasswordResetJob(job, broken)).resolves.toBe('retry');
    const nobody = deps(async () => ({ ok: true, id: 'x' }));
    nobody.issue.mockResolvedValue({ outcome: 'skip', reason: 'no_account' });
    await expect(handlePasswordResetJob(job, nobody)).resolves.toBe('skipped');
    expect(nobody.send).not.toHaveBeenCalled();
    expect(nobody.finish).toHaveBeenCalledWith(77, 1, 'skipped');
  });
});

describe('P3-17-14: timeout do Resend', () => {
  it('um Resend que não responde é abandonado no prazo e vira send_failed', async () => {
    vi.stubEnv('RESEND_API_KEY', 're_teste');
    vi.stubEnv('EMAIL_FROM', 'nao-responda@trucomeugalo.com.br');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const hang = vi.fn((_url: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
    }));
    const started = Date.now();
    const result = await sendEmail({ to: 'a@example.test', subject: 's', html: 'h', text: 't' }, hang as unknown as typeof fetch, 50);
    expect(result).toEqual({ ok: false, reason: 'send_failed' });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(hang).toHaveBeenCalledTimes(1);
  });
});

describe('P2-17-08: PIN antigo no login', () => {
  const email = 'pin@example.test';
  const account = {
    id: 12, email, name: 'Peão do PIN', openId: `local:${email}`, phone: null, state: null, city: null,
    role: 'user' as const, lockedUntil: null, googleLinked: false, loginMethod: 'local', failedLoginAttempts: 0,
    passwordHash: null as string | null, emailVerifiedAt: null, sessionVersion: 0, lastSignedIn: null,
    createdAt: new Date(), updatedAt: new Date(),
  };

  function caller() {
    const cookie = vi.fn();
    const router = localAuthRouter.createCaller({
      user: null,
      req: { protocol: 'http', headers: { 'x-forwarded-for': '198.51.100.40' } } as unknown as TrpcContext['req'],
      res: { cookie, clearCookie: vi.fn() } as unknown as TrpcContext['res'],
    });
    return { router, cookie };
  }

  it('a regra da senha atual nunca aceita o PIN de 6 dígitos', () => {
    expect(meetsPasswordPolicy('123456')).toBe(false);
    expect(meetsPasswordPolicy('senha-forte-1')).toBe(true);
  });

  it('PIN certo não abre sessão: devolve um link de troca de uso único, sem depender de e-mail', async () => {
    const stored = await bcrypt.hash('123456', 4);
    vi.spyOn(db, 'getUserByEmail').mockResolvedValue({ ...account, passwordHash: stored });
    const issue = vi.spyOn(db, 'createPinUpgradeToken').mockResolvedValue(true);
    const session = vi.spyOn(sdk, 'createSessionToken');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { router, cookie } = caller();
    const result = await router.login({ email, password: '123456' });
    expect(result).toMatchObject({ success: false, requiresPasswordUpgrade: true, upgradeToken: expect.stringMatching(/^[a-f0-9]{64}$/) });
    // O link só sai preso ao hash e à versão de sessão que o login conferiu.
    expect(issue).toHaveBeenCalledWith(account.id, expect.not.stringMatching((result as { upgradeToken: string }).upgradeToken),
      { passwordHash: stored, sessionVersion: 0 });
    expect(session).not.toHaveBeenCalled();
    expect(cookie).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('PIN errado continua com a mesma resposta de senha errada', async () => {
    vi.spyOn(db, 'getUserByEmail').mockResolvedValue({ ...account, passwordHash: await bcrypt.hash('123456', 4) });
    const issue = vi.spyOn(db, 'createPinUpgradeToken');
    await expect(caller().router.login({ email, password: '654321' })).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(issue).not.toHaveBeenCalled();
  });
});
