/**
 * Apoio às suítes de conta que rodam contra um MySQL local de verdade
 * (MYSQL_IT_DATABASE_URL em 127.0.0.1 ou localhost, já migrado até a 0027).
 *
 * Tudo o que a suíte cria é anotado e apagado no fim: jogadores (e as linhas ligadas
 * a eles), pedidos de nova senha e TODOS os contadores de limite que os pedidos
 * tocaram, inclusive os que o router grava com o SHA-256 do IP, do e-mail ou do id.
 * Nunca use o banco de produção.
 */
import { vi } from "vitest";
import mysql from "mysql2/promise";
import type { TrpcContext } from "./_core/context";
import { ENV } from "./_core/env";
import { AUTH_RATE_LIMITS, rateLimitStoreKey } from "./authRateLimit";

const rawUrl = process.env.MYSQL_IT_DATABASE_URL;
export const mysqlTestUrl = rawUrl && ["127.0.0.1", "localhost"].includes(new URL(rawUrl).hostname) ? rawUrl : undefined;

type UserFields = {
  passwordHash?: string | null;
  loginMethod?: string;
  googleLinked?: boolean;
  emailVerifiedAt?: Date | null;
  openId?: string;
  role?: "user" | "admin";
};

export function createAuthMysqlHarness(tag: string) {
  const state = {
    conn: null as unknown as mysql.Connection,
    userIds: [] as number[],
    /** IPs, e-mails e ids que passaram pelos limites. */
    rateLimitIds: new Set<string>(),
    /** Chaves gravadas direto (sem o hash do router). */
    rawKeys: new Set<string>(),
    firstJobId: 0,
  };
  const savedEnv = { VITEST: process.env.VITEST, NODE_ENV: process.env.NODE_ENV, DATABASE_URL: process.env.DATABASE_URL };
  const savedSecret = ENV.cookieSecret;

  async function setup() {
    // getDb() se desliga dentro do vitest para proteger o banco gerenciado; aqui, e só
    // aqui, ele é ligado de propósito contra o MySQL local indicado.
    delete process.env.VITEST;
    process.env.NODE_ENV = "development";
    process.env.DATABASE_URL = mysqlTestUrl!;
    ENV.cookieSecret = "segredo-de-teste-com-tamanho-suficiente";
    state.conn = await mysql.createConnection(mysqlTestUrl!);
    const [rows] = await state.conn.query("SELECT COALESCE(MAX(id), 0) AS id FROM passwordResetJobs");
    state.firstJobId = Number((rows as { id: number }[])[0].id);
  }

  async function teardown() {
    const { conn, userIds } = state;
    if (userIds.length) {
      const marks = userIds.map(() => "?").join(",");
      for (const table of ["matches", "pinResetTokens", "emailVerificationTokens", "pilasTransactions", "pilasBalance"]) {
        await conn.execute(`DELETE FROM ${table} WHERE userId IN (${marks})`, userIds);
      }
      await conn.execute(`DELETE FROM users WHERE id IN (${marks})`, userIds);
    }
    for (const id of Array.from(state.userIds)) state.rateLimitIds.add(String(id));
    const keys = Array.from(state.rawKeys);
    for (const id of Array.from(state.rateLimitIds)) {
      for (const bucket of Object.keys(AUTH_RATE_LIMITS)) keys.push(rateLimitStoreKey(bucket, id));
    }
    for (let i = 0; i < keys.length; i += 200) {
      const chunk = keys.slice(i, i + 200);
      await conn.query(`DELETE FROM authRateLimits WHERE bucketKey IN (${chunk.map(() => "?").join(",")})`, chunk);
    }
    await conn.execute("DELETE FROM passwordResetJobs WHERE id > ?", [state.firstJobId]);
    await conn.end();
    ENV.cookieSecret = savedSecret;
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }

  async function addUser(key: string, fields: UserFields = {}) {
    const email = `${key}-${tag}@example.test`;
    state.rateLimitIds.add(email);
    const [res] = await state.conn.execute(
      "INSERT INTO users (openId, name, email, pinHash, loginMethod, googleLinked, emailVerifiedAt, role) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      [fields.openId ?? `local:${email}`.slice(0, 64), `Teste ${key}`, email, fields.passwordHash ?? null,
        fields.loginMethod ?? "local", fields.googleLinked ?? false, fields.emailVerifiedAt ?? null, fields.role ?? "user"],
    );
    const id = (res as mysql.ResultSetHeader).insertId;
    state.userIds.push(id);
    return { id, email };
  }

  async function row<T>(query: string, params: unknown[] = []): Promise<T> {
    const [rows] = await state.conn.execute(query, params as never[]);
    return (rows as T[])[0];
  }

  /** Contexto de um pedido HTTP vindo de `ip`, com ou sem jogador logado. */
  function context(ip: string, user: TrpcContext["user"] = null) {
    state.rateLimitIds.add(ip);
    const cookie = vi.fn();
    const clearCookie = vi.fn();
    return {
      ctx: {
        user,
        req: { protocol: "http", headers: { "x-forwarded-for": ip } } as unknown as TrpcContext["req"],
        res: { cookie, clearCookie } as unknown as TrpcContext["res"],
      } satisfies TrpcContext,
      cookie,
      clearCookie,
    };
  }

  function trackEmail(email: string) {
    state.rateLimitIds.add(email.toLowerCase());
  }

  function trackRawKey(key: string) {
    state.rawKeys.add(key);
  }

  return { state, setup, teardown, addUser, row, context, trackEmail, trackRawKey };
}
