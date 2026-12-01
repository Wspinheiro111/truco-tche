import { createHash } from 'node:crypto';
import type { Request } from 'express';

/**
 * Limite de tentativas por endereço (IP), por e-mail ou por conta, em janela fixa.
 *
 * Os contadores ficam no banco (tabela authRateLimits), então valem para todas as
 * instâncias, e cada tentativa é reservada antes do trabalho (bcrypt, e-mail), de
 * forma atômica: pedidos simultâneos não passam juntos pela checagem. Sem banco
 * (desenvolvimento sem MySQL, ou o banco fora do ar), vale o contador em memória
 * desta instância.
 */
export type RateLimitRule = { limit: number; windowMs: number };

export const AUTH_RATE_LIMITS = {
  /** Senhas erradas vindas do mesmo IP, somando todas as contas. */
  loginFailuresPerIp: { limit: 20, windowMs: 15 * 60 * 1000 },
  /**
   * Senhas erradas para o mesmo e-mail, de qualquer IP: na 6ª o e-mail fica travado até a
   * janela vencer. Vale igual para e-mail com ou sem conta, para não revelar quem tem cadastro.
   */
  loginFailuresPerEmail: { limit: 5, windowMs: 15 * 60 * 1000 },
  /** Contas novas criadas a partir do mesmo IP (folga para um CTG inteiro no mesmo Wi-Fi). */
  registerPerIp: { limit: 30, windowMs: 60 * 60 * 1000 },
  /** Pedidos de link de nova senha a partir do mesmo IP. */
  passwordResetPerIp: { limit: 10, windowMs: 15 * 60 * 1000 },
  /** Pedidos de link de nova senha para o mesmo e-mail. */
  passwordResetPerEmail: { limit: 3, windowMs: 60 * 60 * 1000 },
  /** Reenvios do e-mail de confirmação pela mesma conta. */
  verificationResendPerUser: { limit: 3, windowMs: 15 * 60 * 1000 },
  /** Tentativas de abrir links de confirmação ou de nova senha a partir do mesmo IP. */
  tokenChecksPerIp: { limit: 30, windowMs: 15 * 60 * 1000 },
} satisfies Record<string, RateLimitRule>;

export type RateLimitBucket = keyof typeof AUTH_RATE_LIMITS;

type Entry = { count: number; resetAt: number };

export class RateLimiter {
  private entries = new Map<string, Entry>();
  private lastSweep = 0;

  constructor(private readonly rules: Record<string, RateLimitRule>, private readonly now: () => number = Date.now) {}

  private key(bucket: string, id: string) {
    return `${bucket}:${id}`;
  }

  private current(bucket: string, id: string): Entry | null {
    const entry = this.entries.get(this.key(bucket, id));
    if (!entry) return null;
    if (entry.resetAt <= this.now()) {
      this.entries.delete(this.key(bucket, id));
      return null;
    }
    return entry;
  }

  /** Quanto falta para liberar, em ms; 0 quando ainda há tentativas. */
  retryAfterMs(bucket: string, id: string): number {
    const rule = this.rules[bucket];
    const entry = this.current(bucket, id);
    if (!rule || !entry || entry.count < rule.limit) return 0;
    return Math.max(0, entry.resetAt - this.now());
  }

  /** Devolve uma tentativa reservada. */
  release(bucket: string, id: string): void {
    const entry = this.current(bucket, id);
    if (entry && entry.count > 0) entry.count--;
  }

  /** Zera o contador. */
  clear(bucket: string, id: string): void {
    this.entries.delete(this.key(bucket, id));
  }

  /** Conta uma tentativa. */
  hit(bucket: string, id: string): void {
    const rule = this.rules[bucket];
    if (!rule) return;
    this.sweep();
    const entry = this.current(bucket, id);
    if (entry) entry.count++;
    else this.entries.set(this.key(bucket, id), { count: 1, resetAt: this.now() + rule.windowMs });
  }

  /** Verifica e já conta; devolve o tempo de espera se o limite foi atingido. */
  consume(bucket: string, id: string): number {
    const wait = this.retryAfterMs(bucket, id);
    if (wait > 0) return wait;
    this.hit(bucket, id);
    return 0;
  }

  reset(): void {
    this.entries.clear();
  }

  /** Remove janelas vencidas de tempos em tempos, para o mapa não crescer sem fim. */
  private sweep() {
    const now = this.now();
    if (now - this.lastSweep < 60_000) return;
    this.lastSweep = now;
    this.entries.forEach((entry, key) => {
      if (entry.resetAt <= now) this.entries.delete(key);
    });
  }
}

export type RateLimitStore = {
  consume(key: string, rule: RateLimitRule): Promise<{ allowed: boolean; retryAfterMs: number } | null>;
  release(key: string): Promise<boolean>;
  clear(key: string): Promise<boolean>;
  prune?(): Promise<void>;
};

/** Contadores no MySQL, compartilhados entre instâncias. */
export const mysqlRateLimitStore: RateLimitStore = {
  async consume(key, rule) {
    const db = await import('./db');
    return db.consumeAuthRateLimit(key, rule.limit, rule.windowMs);
  },
  async release(key) {
    const db = await import('./db');
    return db.releaseAuthRateLimit(key);
  },
  async clear(key) {
    const db = await import('./db');
    return db.clearAuthRateLimit(key);
  },
  async prune() {
    const db = await import('./db');
    await db.pruneAuthRateLimits();
  },
};

/** A chave guarda o SHA-256 do IP ou do e-mail, nunca o valor. */
export function rateLimitStoreKey(bucket: string, id: string): string {
  return `${bucket}:${createHash('sha256').update(id).digest('hex')}`;
}

/**
 * Limites de autenticação. Cada chamada a `consume` já conta a tentativa (reserva) e
 * devolve o tempo de espera quando o limite estourou; `release` devolve a reserva de
 * quem acertou a senha, e `clear` zera o balde.
 */
export class AuthRateLimiter {
  constructor(
    private readonly rules: Record<RateLimitBucket, RateLimitRule> = AUTH_RATE_LIMITS,
    private readonly store: RateLimitStore | null = mysqlRateLimitStore,
    private readonly memory = new RateLimiter(rules),
  ) {}

  async consume(bucket: RateLimitBucket, id: string): Promise<number> {
    const rule = this.rules[bucket];
    if (this.store) {
      try {
        const decision = await this.store.consume(rateLimitStoreKey(bucket, id), rule);
        if (decision) {
          if (this.store.prune && Math.random() < 0.01) void this.store.prune().catch(() => undefined);
          return decision.allowed ? 0 : decision.retryAfterMs;
        }
      } catch (error) {
        console.error('[Auth] Limite no banco indisponível, usando o da memória:', error instanceof Error ? error.message : error);
      }
    }
    return this.memory.consume(bucket, id);
  }

  async release(bucket: RateLimitBucket, id: string): Promise<void> {
    this.memory.release(bucket, id);
    if (this.store) await this.store.release(rateLimitStoreKey(bucket, id)).catch(() => false);
  }

  async clear(bucket: RateLimitBucket, id: string): Promise<void> {
    this.memory.clear(bucket, id);
    if (this.store) await this.store.clear(rateLimitStoreKey(bucket, id)).catch(() => false);
  }

  reset(): void {
    this.memory.reset();
  }
}

export const authRateLimiter = new AuthRateLimiter();

/**
 * IP de quem fez o pedido. Atrás do proxy da Manus o endereço da conexão é o do
 * proxy, então vale o X-Forwarded-For. Cada proxy acrescenta um endereço à direita:
 * com TRUSTED_PROXY_HOPS=1 (padrão) o último da lista é o que o proxy viu, e não
 * pode ser forjado pelo navegador. Com 0, usa só o endereço da conexão.
 */
export function getClientIp(req: Pick<Request, 'headers'> & { socket?: { remoteAddress?: string } }, env: NodeJS.ProcessEnv = process.env): string {
  const hops = Math.max(0, Number.parseInt(env.TRUSTED_PROXY_HOPS ?? '1', 10) || 0);
  const header = req.headers['x-forwarded-for'];
  const raw = Array.isArray(header) ? header.join(',') : header;
  if (hops > 0 && raw) {
    const chain = raw.split(',').map(part => part.trim()).filter(Boolean);
    const candidate = chain[Math.max(0, chain.length - hops)];
    if (candidate) return candidate;
  }
  return req.socket?.remoteAddress || 'desconhecido';
}

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

/**
 * IP usado nos limites. Em desenvolvimento, pedidos da própria máquina (testes
 * automatizados que cadastram dezenas de jogadores) ficam fora do limite.
 */
export function rateLimitKeyForRequest(req: Parameters<typeof getClientIp>[0], env: NodeJS.ProcessEnv = process.env): string | null {
  const ip = getClientIp(req, env);
  if (env.NODE_ENV === 'development' && LOOPBACK.has(ip)) return null;
  return ip;
}

export function formatWait(ms: number): string {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  return `${minutes} minuto${minutes > 1 ? 's' : ''}`;
}
