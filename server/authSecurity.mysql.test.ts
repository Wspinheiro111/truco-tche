/**
 * Segurança da conta contra um MySQL de verdade: limites atômicos, links de e-mail
 * sob concorrência, vínculo com o Google, fim do PIN e primeira senha.
 * Roda só quando MYSQL_IT_DATABASE_URL aponta para um MySQL local (127.0.0.1 ou
 * localhost) já migrado até a 0027; sem isso, a suíte é pulada. Nunca use o banco
 * de produção: o teste grava e apaga jogadores.
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco \
 *     NODE_EXTRA_CA_CERTS=/caminho/ca.pem pnpm vitest run server/authSecurity.mysql.test.ts
 */
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import bcrypt from "bcryptjs";
import mysql from "mysql2/promise";
import type { TrpcContext } from "./_core/context";
import { ENV } from "./_core/env";
import * as db from "./db";
import { localAuthRouter } from "./localAuth";

const rawUrl = process.env.MYSQL_IT_DATABASE_URL;
const url = rawUrl && ["127.0.0.1", "localhost"].includes(new URL(rawUrl).hostname) ? rawUrl : undefined;
const TAG = `auth-it-${Date.now()}`;
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

describe.skipIf(!url)("Segurança da conta (MySQL real)", () => {
  let conn: mysql.Connection;
  const userIds: number[] = [];
  const savedEnv = { VITEST: process.env.VITEST, NODE_ENV: process.env.NODE_ENV, DATABASE_URL: process.env.DATABASE_URL };
  const savedSecret = ENV.cookieSecret;

  async function addUser(key: string, fields: { passwordHash?: string | null; loginMethod?: string; googleLinked?: boolean; emailVerifiedAt?: Date | null; openId?: string } = {}) {
    const email = `${key}-${TAG}@example.test`;
    const [res] = await conn.execute(
      "INSERT INTO users (openId, name, email, pinHash, loginMethod, googleLinked, emailVerifiedAt) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [fields.openId ?? `local:${email}`.slice(0, 64), `Teste ${key}`, email, fields.passwordHash ?? null,
        fields.loginMethod ?? "local", fields.googleLinked ?? false, fields.emailVerifiedAt ?? null],
    );
    const id = (res as mysql.ResultSetHeader).insertId;
    userIds.push(id);
    return { id, email };
  }

  async function row<T>(query: string, params: unknown[]): Promise<T> {
    const [rows] = await conn.execute(query, params as never[]);
    return (rows as T[])[0];
  }

  function caller(ip: string) {
    return localAuthRouter.createCaller({
      user: null,
      req: { protocol: "http", headers: { "x-forwarded-for": ip } } as unknown as TrpcContext["req"],
      res: { cookie: vi.fn(), clearCookie: vi.fn() } as unknown as TrpcContext["res"],
    });
  }

  /** Pede o link pela tela de "Esqueci minha senha" e pega o token no log de desenvolvimento. */
  async function requestResetLink(email: string, ip: string): Promise<string> {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await caller(ip).requestPasswordReset({ email });
      let token: string | undefined;
      await vi.waitFor(() => {
        const printed = log.mock.calls.map(call => String(call[0])).find(line => line.includes(`Para: ${email}`));
        token = printed ? /resetToken=([a-f0-9]{64})/.exec(printed)?.[1] : undefined;
        expect(token).toBeDefined();
      }, { timeout: 5000 });
      return token!;
    } finally {
      log.mockRestore();
    }
  }

  beforeAll(async () => {
    // getDb() se desliga dentro do vitest para proteger o banco gerenciado; aqui, e só
    // aqui, ele é ligado de propósito contra o MySQL local indicado acima.
    delete process.env.VITEST;
    process.env.NODE_ENV = "development";
    process.env.DATABASE_URL = url!;
    ENV.cookieSecret = "segredo-de-teste-com-tamanho-suficiente";
    conn = await mysql.createConnection(url!);
  });

  afterAll(async () => {
    if (userIds.length) {
      const marks = userIds.map(() => "?").join(",");
      for (const table of ["matches", "pinResetTokens", "emailVerificationTokens"]) {
        await conn.execute(`DELETE FROM ${table} WHERE userId IN (${marks})`, userIds);
      }
      await conn.execute(`DELETE FROM users WHERE id IN (${marks})`, userIds);
    }
    await conn.execute("DELETE FROM authRateLimits WHERE bucketKey LIKE ?", [`it-${TAG}%`]);
    await conn.end();
    ENV.cookieSecret = savedSecret;
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("limite no banco: 25 tentativas simultâneas, só 5 passam", async () => {
    const key = `it-${TAG}-simultaneas`;
    const decisions = await Promise.all(Array.from({ length: 25 }, () => db.consumeAuthRateLimit(key, 5, 60_000)));
    expect(decisions.filter(d => d?.allowed)).toHaveLength(5);
    expect(decisions.filter(d => d && !d.allowed).every(d => d!.retryAfterMs > 0 && d!.retryAfterMs <= 60_000)).toBe(true);
    const stored = await row<{ hits: number }>("SELECT hits FROM authRateLimits WHERE bucketKey = ?", [key]);
    expect(Number(stored.hits)).toBe(25);
  });

  it("limite no banco: janela vencida recomeça a contagem; devolver e zerar funcionam", async () => {
    const key = `it-${TAG}-janela`;
    for (let i = 0; i < 3; i++) await db.consumeAuthRateLimit(key, 3, 60_000);
    expect((await db.consumeAuthRateLimit(key, 3, 60_000))?.allowed).toBe(false);
    await conn.execute("UPDATE authRateLimits SET resetAt = NOW(3) - INTERVAL 1 SECOND WHERE bucketKey = ?", [key]);
    expect((await db.consumeAuthRateLimit(key, 3, 60_000))?.allowed).toBe(true);
    await db.releaseAuthRateLimit(key);
    expect(Number((await row<{ hits: number }>("SELECT hits FROM authRateLimits WHERE bucketKey = ?", [key])).hits)).toBe(0);
    await db.clearAuthRateLimit(key);
    expect(await row("SELECT hits FROM authRateLimits WHERE bucketKey = ?", [key])).toBeUndefined();
  });

  it("10 links de nova senha pedidos juntos: só o último fica valendo, e só como hash", async () => {
    const { id } = await addUser("reset-concorrente", { passwordHash: await bcrypt.hash("senha-antiga-1", 4) });
    await Promise.all(Array.from({ length: 10 }, (_, i) => db.createPasswordResetToken(id, sha256(`token-${i}`))));
    const valid = await row<{ total: number }>("SELECT COUNT(*) AS total FROM pinResetTokens WHERE userId = ? AND used = 0", [id]);
    expect(Number(valid.total)).toBe(1);
    const total = await row<{ total: number }>("SELECT COUNT(*) AS total FROM pinResetTokens WHERE userId = ?", [id]);
    expect(Number(total.total)).toBe(10);
  });

  it("10 links de confirmação pedidos juntos: só o último fica valendo", async () => {
    const { id, email } = await addUser("verificacao-concorrente");
    await Promise.all(Array.from({ length: 10 }, (_, i) => db.createEmailVerificationToken(id, email, sha256(`verif-${i}`))));
    const valid = await row<{ total: number }>("SELECT COUNT(*) AS total FROM emailVerificationTokens WHERE userId = ? AND usedAt IS NULL", [id]);
    expect(Number(valid.total)).toBe(1);
  });

  it("o mesmo link de nova senha usado duas vezes ao mesmo tempo só vale uma", async () => {
    const { id } = await addUser("reset-duplo", { passwordHash: await bcrypt.hash("senha-antiga-1", 4) });
    const tokenHash = sha256(`duplo-${TAG}`);
    await db.createPasswordResetToken(id, tokenHash);
    const results = await Promise.all([
      db.resetLocalCredential(id, tokenHash, await bcrypt.hash("senha-nova-um", 4)),
      db.resetLocalCredential(id, tokenHash, await bcrypt.hash("senha-nova-dois", 4)),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const user = await row<{ sessionVersion: number }>("SELECT sessionVersion FROM users WHERE id = ?", [id]);
    expect(user.sessionVersion).toBe(1);
  });

  it("Google numa conta local sem e-mail confirmado: liga, apaga a senha local, derruba sessões e links", async () => {
    const { id, email } = await addUser("google-nao-confirmada", { passwordHash: await bcrypt.hash("senha-do-intruso", 4) });
    await conn.execute("INSERT INTO matches (userId, result, score) VALUES (?, 'win', '12x3')", [id]);
    await db.createPasswordResetToken(id, sha256(`intruso-${TAG}`));
    await db.createEmailVerificationToken(id, email, sha256(`intruso-verif-${TAG}`));

    await db.linkGoogleAccount(id, `google-${TAG}-a`.slice(0, 64), { localEmailVerified: false });

    const user = await row<{ pinHash: string | null; emailVerifiedAt: Date | null; sessionVersion: number; googleLinked: number; openId: string }>(
      "SELECT pinHash, emailVerifiedAt, sessionVersion, googleLinked, openId FROM users WHERE id = ?", [id]);
    expect(user.pinHash).toBeNull();
    expect(user.emailVerifiedAt).not.toBeNull();
    expect(user.sessionVersion).toBe(1);
    expect(user.googleLinked).toBe(1);
    expect(user.openId).toBe(`google-${TAG}-a`.slice(0, 64));
    const openLinks = await row<{ total: number }>(
      "SELECT (SELECT COUNT(*) FROM pinResetTokens WHERE userId = ? AND used = 0) + (SELECT COUNT(*) FROM emailVerificationTokens WHERE userId = ? AND usedAt IS NULL) AS total",
      [id, id]);
    expect(Number(openLinks.total)).toBe(0);
    const history = await row<{ total: number }>("SELECT COUNT(*) AS total FROM matches WHERE userId = ?", [id]);
    expect(Number(history.total)).toBe(1);
    // A senha cadastrada por outra pessoa não entra mais.
    await expect(caller("203.0.113.201").login({ email, password: "senha-do-intruso" })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });

  it("Google numa conta local com e-mail confirmado: liga e mantém a senha", async () => {
    const { id, email } = await addUser("google-confirmada", { passwordHash: await bcrypt.hash("senha-do-dono-1", 4), emailVerifiedAt: new Date() });
    await db.linkGoogleAccount(id, `google-${TAG}-b`.slice(0, 64), { localEmailVerified: true });
    const user = await row<{ pinHash: string | null; sessionVersion: number }>("SELECT pinHash, sessionVersion FROM users WHERE id = ?", [id]);
    expect(user.pinHash).not.toBeNull();
    expect(user.sessionVersion).toBe(0);
    await expect(caller("203.0.113.202").login({ email, password: "senha-do-dono-1" })).resolves.toMatchObject({ success: true });
  });

  it("conta do tempo do PIN: a migração apaga o PIN, derruba as sessões e mantém o histórico", async () => {
    const statements = readFileSync(new URL("../drizzle/0027_auth_limites_tokens_pin.sql", import.meta.url), "utf8")
      .split("--> statement-breakpoint").map(part => part.trim()).filter(Boolean);
    const pinStatement = statements.find(part => part.includes("SET `pinHash` = NULL"))!;
    const { id, email } = await addUser("pin-migracao", { passwordHash: await bcrypt.hash("123456", 4) });
    await conn.execute("INSERT INTO matches (userId, result, score) VALUES (?, 'lose', '7x12')", [id]);
    // Numa transação desfeita no fim: o comando vale para a tabela toda.
    await conn.beginTransaction();
    try {
      await conn.query(pinStatement);
      const user = await row<{ pinHash: string | null; sessionVersion: number }>("SELECT pinHash, sessionVersion FROM users WHERE id = ?", [id]);
      expect(user.pinHash).toBeNull();
      expect(user.sessionVersion).toBe(1);
      const history = await row<{ total: number }>("SELECT COUNT(*) AS total FROM matches WHERE userId = ?", [id]);
      expect(Number(history.total)).toBe(1);
    } finally {
      await conn.rollback();
    }
    expect(email).toContain("pin-migracao");
  });

  it("conta do tempo do PIN, já migrada: o PIN não entra e a senha nova vem pelo e-mail", async () => {
    const { id, email } = await addUser("pin-transicao");
    await conn.execute("INSERT INTO matches (userId, result, score) VALUES (?, 'win', '12x9')", [id]);
    await expect(caller("203.0.113.210").login({ email, password: "123456" })).rejects.toMatchObject({
      code: "UNAUTHORIZED", message: expect.stringContaining("Esqueci minha senha"),
    });

    const token = await requestResetLink(email, "203.0.113.211");
    const stored = await row<{ token: string }>("SELECT token FROM pinResetTokens WHERE userId = ? AND used = 0", [id]);
    expect(stored.token).toBe(sha256(token));
    expect(stored.token).not.toBe(token);

    await expect(caller("203.0.113.212").resetPassword({ resetToken: token, newPassword: "senha-nova-do-peao" })).resolves.toMatchObject({ success: true });
    await expect(caller("203.0.113.213").login({ email, password: "senha-nova-do-peao" })).resolves.toMatchObject({ success: true });
    const history = await row<{ total: number }>("SELECT COUNT(*) AS total FROM matches WHERE userId = ?", [id]);
    expect(Number(history.total)).toBe(1);
  });

  it("conta só do Google cria a primeira senha pelo link do e-mail e continua ligada", async () => {
    const googleOpenId = `google-${TAG}-c`.slice(0, 64);
    const { id, email } = await addUser("so-google", { openId: googleOpenId, loginMethod: "google", googleLinked: true });
    const token = await requestResetLink(email, "203.0.113.220");
    await expect(caller("203.0.113.221").resetPassword({ resetToken: token, newPassword: "primeira-senha-1" })).resolves.toMatchObject({ success: true });
    await expect(caller("203.0.113.222").login({ email, password: "primeira-senha-1" })).resolves.toMatchObject({ success: true });
    const user = await row<{ openId: string; googleLinked: number }>("SELECT openId, googleLinked FROM users WHERE id = ?", [id]);
    expect(user.openId).toBe(googleOpenId);
    expect(user.googleLinked).toBe(1);
  });
});
