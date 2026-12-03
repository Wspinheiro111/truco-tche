/**
 * Rodada 3 do PR 17: o comportamento de cada achado, só por caminhos públicos que
 * existem tanto no commit auditado quanto no novo (router, callback HTTP, funções de
 * banco com a mesma assinatura). Serve de prova "antes e depois": a mesma suíte roda
 * nos dois commits.
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco pnpm vitest run server/authRodada3.comportamento.mysql.test.ts
 */
import { readFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import bcrypt from "bcryptjs";
import mysql from "mysql2/promise";
import { SignJWT } from "jose";
import type { TrpcContext } from "./_core/context";
import { ENV } from "./_core/env";
import { registerOAuthRoutes } from "./_core/oauth";
import { sdk } from "./_core/sdk";
import { AUTH_RATE_LIMITS, rateLimitStoreKey } from "./authRateLimit";
import * as db from "./db";
import { createAuthMysqlHarness } from "./authMysqlTestHarness";
import { localAuthRouter } from "./localAuth";
import { isSocketSessionCurrent } from "./socketServer";

const rawUrl = process.env.MYSQL_IT_DATABASE_URL;
const url = rawUrl && ["127.0.0.1", "localhost"].includes(new URL(rawUrl).hostname) ? rawUrl : undefined;
const TAG = `r3c-${Date.now()}`;
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

describe.skipIf(!url)("Rodada 3: comportamento por caminhos públicos (MySQL real)", () => {
  let conn: mysql.Connection;
  let server: Server;
  let base = "";
  // Só para anotar os ids dos pedidos de nova senha criados aqui (limpeza exata).
  const jobs = createAuthMysqlHarness(TAG);
  const userIds: number[] = [];
  const limitIds = new Set<string>();
  const savedEnv = { VITEST: process.env.VITEST, NODE_ENV: process.env.NODE_ENV, DATABASE_URL: process.env.DATABASE_URL };
  const savedSecret = ENV.cookieSecret;

  async function addUser(key: string, fields: { passwordHash?: string | null; loginMethod?: string; emailVerifiedAt?: Date | null; openId?: string } = {}) {
    const email = `${key}-${TAG}@example.test`;
    limitIds.add(email);
    const [res] = await conn.execute(
      "INSERT INTO users (openId, name, email, pinHash, loginMethod, emailVerifiedAt) VALUES (?, ?, ?, ?, ?, ?)",
      [fields.openId ?? `local:${email}`.slice(0, 64), `Teste ${key}`, email, fields.passwordHash ?? null, fields.loginMethod ?? "local", fields.emailVerifiedAt ?? null],
    );
    const id = (res as mysql.ResultSetHeader).insertId;
    userIds.push(id);
    return { id, email };
  }

  async function row<T>(query: string, params: unknown[] = []): Promise<T> {
    const [rows] = await conn.execute(query, params as never[]);
    return (rows as T[])[0];
  }

  function caller(ip: string, user: TrpcContext["user"] = null) {
    limitIds.add(ip);
    const cookie = vi.fn();
    return {
      router: localAuthRouter.createCaller({
        user,
        req: { protocol: "http", headers: { "x-forwarded-for": ip } } as unknown as TrpcContext["req"],
        res: { cookie, clearCookie: vi.fn() } as unknown as TrpcContext["res"],
      }),
      cookie,
    };
  }

  beforeAll(async () => {
    delete process.env.VITEST;
    process.env.NODE_ENV = "development";
    process.env.DATABASE_URL = url!;
    ENV.cookieSecret = "segredo-de-teste-com-tamanho-suficiente";
    conn = await mysql.createConnection(url!);
    jobs.state.conn = conn;
    jobs.restoreMocks();
    const app = express();
    registerOAuthRoutes(app);
    server = app.listen(0);
    await new Promise(resolve => server.once("listening", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise(resolve => server.close(resolve));
    if (userIds.length) {
      const marks = userIds.map(() => "?").join(",");
      for (const table of ["matches", "pinResetTokens", "emailVerificationTokens"]) {
        await conn.execute(`DELETE FROM ${table} WHERE userId IN (${marks})`, userIds);
      }
      await conn.execute(`DELETE FROM users WHERE id IN (${marks})`, userIds);
    }
    userIds.forEach(id => limitIds.add(String(id)));
    const keys = Array.from(limitIds).flatMap(id => Object.keys(AUTH_RATE_LIMITS).map(bucket => rateLimitStoreKey(bucket, id)));
    keys.push(...Array.from(jobs.state.rawKeys)); // nonces de uso único da volta do Google
    if (keys.length) await conn.query(`DELETE FROM authRateLimits WHERE bucketKey IN (${keys.map(() => "?").join(",")})`, keys);
    const jobIds = Array.from(jobs.state.jobIds);
    if (jobIds.length) await conn.query(`DELETE FROM passwordResetJobs WHERE id IN (${jobIds.map(() => "?").join(",")})`, jobIds);
    await conn.end();
    ENV.cookieSecret = savedSecret;
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("P1-17-01: volta do Google com o e-mail de uma conta local, sem pedido do dono logado, não liga nem entra", async () => {
    const { id, email } = await addUser("google-sem-pedido", { passwordHash: await bcrypt.hash("senha-do-dono-1", 4), emailVerifiedAt: new Date() });
    vi.spyOn(sdk, "exchangeCodeForToken").mockResolvedValue({ accessToken: "t" } as never);
    vi.spyOn(sdk, "getUserInfo").mockResolvedValue({ openId: `g-${TAG}`, email, name: "Google", loginMethod: "REGISTERED_PLATFORM_GOOGLE", platform: "google" } as never);
    // Ida feita neste navegador: state com o endereço de retorno e o nonce, mais o cookie do nonce.
    const nonce = randomBytes(24).toString("base64url");
    const state = Buffer.from(`http://localhost:3000/api/oauth/callback#tt=${nonce}`).toString("base64");
    const stateCookie = await new SignJWT({ purpose: "oauth-state", n: nonce }).setProtectedHeader({ alg: "HS256" })
      .setExpirationTime("10m").sign(new TextEncoder().encode(`oauth-state:${ENV.cookieSecret}`));
    const response = await fetch(`${base}/api/oauth/callback?code=c&state=${encodeURIComponent(state)}`, {
      redirect: "manual",
      headers: { cookie: `tt_oauth_state=${stateCookie}` },
    });
    jobs.restoreMocks();
    expect(response.headers.get("location")).toBe("/?conta=entre-com-senha");
    const user = await row<{ openId: string; googleLinked: number }>("SELECT openId, googleLinked FROM users WHERE id = ?", [id]);
    expect(user).toEqual({ openId: `local:${email}`, googleLinked: 0 });
  });

  it("P1-17-02: a revogação vale no evento seguinte, sem cache", async () => {
    const versions = vi.spyOn(db, "getSessionVersions");
    versions.mockResolvedValueOnce(new Map([[9_001, 1]]));
    const first = await isSocketSessionCurrent({ userId: 9_001, sessionVersion: 1 });
    versions.mockResolvedValueOnce(new Map([[9_001, 2]]));
    const second = await isSocketSessionCurrent({ userId: 9_001, sessionVersion: 1 });
    versions.mockResolvedValueOnce(null);
    const unknown = await isSocketSessionCurrent({ userId: 9_002, sessionVersion: 1 });
    jobs.restoreMocks();
    expect([true, "current"]).toContain(first);
    expect([false, "revoked"]).toContain(second);
    expect(unknown === true || unknown === "current").toBe(false);
  });

  it("P2-17-03: o login certo não apaga as senhas erradas dos outros pedidos", async () => {
    const { email } = await addUser("login-nao-zera", { passwordHash: await bcrypt.hash("senha-certa-123", 4) });
    for (let i = 0; i < 3; i++) await caller(`203.0.113.${110 + i}`).router.login({ email, password: "senha-errada-1" }).catch(() => undefined);
    await caller("203.0.113.120").router.login({ email, password: "senha-certa-123" });
    const stored = await row<{ hits: number } | undefined>("SELECT hits FROM authRateLimits WHERE bucketKey = ?", [rateLimitStoreKey("loginFailuresPerEmail", email)]);
    expect(Number(stored?.hits ?? 0)).toBe(3);
  });

  it("P2-17-06: emissão e consumo de links da mesma conta ao mesmo tempo não dão impasse", async () => {
    const { id, email } = await addUser("impasse", { passwordHash: await bcrypt.hash("senha-antiga-1", 4) });
    const failures: string[] = [];
    // O drizzle embrulha o erro do MySQL: o código (ER_LOCK_DEADLOCK) vem na causa.
    const describe = (reason: { message?: string; cause?: { code?: string } }) => `${reason?.cause?.code ?? "sem código"}: ${String(reason?.message ?? reason).split("\n")[0]}`;
    for (let round = 0; round < 20; round++) {
      const token = `${"a".repeat(56)}${String(round).padStart(8, "0")}`;
      await db.createPasswordResetToken(id, sha256(token));
      const results = await Promise.allSettled([
        caller(`203.0.113.${130 + (round % 50)}`).router.resetPassword({ resetToken: token, newPassword: "senha-nova-1234" }),
        db.createPasswordResetToken(id, sha256(`novo-${TAG}-${round}`)),
      ]);
      for (const result of results) {
        if (result.status === "rejected" && !/venceu ou já foi usado/.test(String(result.reason?.message))) failures.push(describe(result.reason));
      }
      const verifyOld = sha256(`vo-${TAG}-${round}`);
      await conn.execute("UPDATE users SET emailVerifiedAt = NULL WHERE id = ?", [id]);
      await db.createEmailVerificationToken(id, email, verifyOld);
      const verify = await Promise.allSettled([
        db.consumeEmailVerificationToken(verifyOld),
        db.createEmailVerificationToken(id, email, sha256(`vn-${TAG}-${round}`)),
      ]);
      for (const result of verify) if (result.status === "rejected") failures.push(describe(result.reason));
    }
    expect(failures).toEqual([]);
  });

  it("P2-17-08: a migração 0027 não apaga senhas nem derruba sessões; o PIN não abre sessão direto", async () => {
    const sqlText = readFileSync(new URL("../drizzle/0027_auth_limites_tokens_pin.sql", import.meta.url), "utf8");
    expect(sqlText).not.toMatch(/UPDATE `users`/);
    const { email } = await addUser("pin", { passwordHash: await bcrypt.hash("123456", 4) });
    const { router, cookie } = caller("203.0.113.180");
    const result = await router.login({ email, password: "123456" }).catch(error => ({ error: error.code }));
    expect(cookie).not.toHaveBeenCalled();
    expect(result).toMatchObject({ requiresPasswordUpgrade: true });
  });

  it("P2-17-11: o pedido de nova senha fica gravado no banco antes da resposta", async () => {
    const before = await row<{ id: number }>("SELECT COALESCE(MAX(id), 0) AS id FROM passwordResetJobs");
    const nobody = `ninguem-${TAG}@example.test`;
    limitIds.add(nobody);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    await caller("203.0.113.190").router.requestPasswordReset({ email: nobody });
    const created = await row<{ total: number }>("SELECT COUNT(*) AS total FROM passwordResetJobs WHERE id > ?", [before.id]);
    jobs.restoreMocks();
    expect(Number(created.total)).toBe(1);
  });

  it("P2-17-12: entrar pelo Google não conta como e-mail confirmado; trocar o e-mail invalida o link de nova senha", async () => {
    const google = await addUser("so-google", { openId: `g2-${TAG}`, loginMethod: "REGISTERED_PLATFORM_GOOGLE" });
    const [found] = await conn.execute("SELECT * FROM users WHERE id = ?", [google.id]);
    const profile = await caller("203.0.113.191", (found as TrpcContext["user"][])[0]).router.profile();
    expect(profile.emailVerified).toBe(false);

    const { id, email } = await addUser("troca-email", { passwordHash: await bcrypt.hash("senha-antiga-1", 4) });
    const token = "c".repeat(64);
    await db.createPasswordResetToken(id, sha256(token));
    await conn.execute("UPDATE users SET email = ? WHERE id = ?", [`novo-${email}`, id]);
    await expect(caller("203.0.113.192").router.resetPassword({ resetToken: token, newPassword: "senha-nova-1234" }))
      .rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});
