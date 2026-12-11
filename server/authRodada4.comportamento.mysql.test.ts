/**
 * Rodada 4 do PR 17: o comportamento de cada achado residual, só por caminhos públicos
 * que existem tanto no commit auditado (e35462a) quanto no novo: o callback HTTP do
 * OAuth, os routers, as funções de banco com a mesma assinatura e o processador da fila.
 * A mesma suíte roda nos dois commits e serve de prova "antes e depois".
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco \
 *     pnpm vitest run --no-file-parallelism server/authRodada4.comportamento.mysql.test.ts
 *
 * O `state` e os cookies da ida ao Google são montados aqui à mão (jose), no formato do
 * código novo; o código antigo ignora o nonce, então a mesma requisição vale nos dois.
 */
import { createHash, randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import bcrypt from "bcryptjs";
import mysql from "mysql2/promise";
import { SignJWT } from "jose";
import { COOKIE_NAME } from "@shared/const";
import type { TrpcContext } from "./_core/context";
import { ENV } from "./_core/env";
import { registerOAuthRoutes } from "./_core/oauth";
import { sdk } from "./_core/sdk";
import * as db from "./db";
import { localAuthRouter } from "./localAuth";
import { processPasswordResetJobs } from "./passwordResetJobs";
import { appRouter } from "./routers";
import { isSocketSessionCurrent } from "./socketServer";
import { createAuthMysqlHarness, mysqlTestUrl } from "./authMysqlTestHarness";

const TAG = `r4c-${Date.now()}`;
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const CALLBACK = "http://localhost:3000/api/oauth/callback";

describe.skipIf(!mysqlTestUrl)("Rodada 4: comportamento por caminhos públicos (MySQL real)", () => {
  const h = createAuthMysqlHarness(TAG);
  const { addUser, row } = h;
  const conn = () => h.state.conn;
  let server: Server;
  let base = "";
  const savedAppId = ENV.appId;
  const savedEnv = { RESEND_API_KEY: process.env.RESEND_API_KEY, EMAIL_FROM: process.env.EMAIL_FROM, RESEND_API_URL: process.env.RESEND_API_URL };

  beforeAll(async () => {
    await h.setup();
    ENV.appId = "truco-meu-galo-teste";
    process.env.RESEND_API_KEY = "re_teste";
    process.env.EMAIL_FROM = "Truco Meu Galo <nao-responda@trucomeugalo.com.br>";
    delete process.env.RESEND_API_URL;
    const app = express();
    registerOAuthRoutes(app);
    server = app.listen(0);
    await new Promise(resolve => server.once("listening", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise(resolve => server.close(resolve));
    ENV.appId = savedAppId;
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    vi.unstubAllGlobals();
    await h.teardown();
  });

  async function user(id: number) {
    const found = await db.getUserById(id);
    if (!found) throw new Error(`jogador ${id} sumiu`);
    return found;
  }

  async function sessionCookie(id: number) {
    const found = await user(id);
    return `${COOKIE_NAME}=${await sdk.createSessionToken(found.openId, { name: found.name ?? "", sessionVersion: found.sessionVersion })}`;
  }

  const nonce = () => randomBytes(24).toString("base64url");
  const state = (n: string, redirect = CALLBACK) => Buffer.from(`${redirect}#tt=${n}`).toString("base64");
  const sign = (purpose: string, payload: Record<string, unknown>) =>
    new SignJWT(payload).setProtectedHeader({ alg: "HS256", typ: "JWT" }).setExpirationTime("10m")
      .sign(new TextEncoder().encode(`${purpose}:${ENV.cookieSecret}`));
  const stateCookie = async (n: string) => `tt_oauth_state=${await sign("oauth-state", { purpose: "oauth-state", n })}`;
  async function intentCookie(id: number, n: string) {
    const u = await user(id);
    return `tt_google_link=${await sign("google-link", { purpose: "google-link", uid: u.id, oid: u.openId, email: u.email, sv: u.sessionVersion, n })}`;
  }

  /** Volta do login externo com o `state` e os cookies informados. */
  async function callback(info: { openId: string; email: string; platform?: string }, stateValue: string, cookies: string[]) {
    vi.spyOn(sdk, "exchangeCodeForToken").mockResolvedValue({ accessToken: `token-${info.openId}` } as never);
    vi.spyOn(sdk, "getUserInfo").mockResolvedValue({
      openId: info.openId, email: info.email, name: "Nome no Google", loginMethod: info.platform ?? "google", platform: info.platform ?? "google",
    } as never);
    const response = await fetch(`${base}/api/oauth/callback?code=c&state=${encodeURIComponent(stateValue)}`, {
      redirect: "manual",
      headers: { cookie: cookies.join("; ") },
    });
    h.restoreMocks();
    const session = response.headers.getSetCookie()
      .find(value => value.startsWith(`${COOKIE_NAME}=`) && !value.includes("Max-Age=0") && !/Expires=Thu, 01 Jan 1970/.test(value));
    return { status: response.status, location: response.headers.get("location"), session };
  }

  async function verifiedLocal(key: string) {
    return addUser(key, { passwordHash: await bcrypt.hash("senha-do-dono-1", 4), emailVerifiedAt: new Date() });
  }

  // ─── P1-17-01 ──────────────────────────────────────────────────────────────

  it("P1-17-01: a mesma volta do Google repetida (mesmo state e cookies) não abre sessão de novo", async () => {
    const email = `so-google-repete-${TAG}@example.test`;
    h.trackEmail(email);
    const n = nonce();
    const cookies = [await stateCookie(n)];
    const first = await callback({ openId: `g-${TAG}-rep`, email }, state(n), cookies);
    expect(first).toMatchObject({ status: 302, location: "/" });
    expect(first.session).toBeDefined();
    const created = await db.getUserByOpenId(`g-${TAG}-rep`);
    if (created) h.state.userIds.push(created.id);
    const replay = await callback({ openId: `g-${TAG}-rep`, email }, state(n), cookies);
    expect(replay.session).toBeUndefined();
  });

  it("P1-17-01: pedido de vínculo de outra ida (nonce do state diferente) não liga", async () => {
    const { id, email } = await verifiedLocal("outra-ida");
    const mine = nonce();
    const other = nonce();
    const result = await callback({ openId: `g-${TAG}-ida`, email }, state(other),
      [await sessionCookie(id), await intentCookie(id, mine), await stateCookie(other)]);
    expect(result.session).toBeUndefined();
    expect(await user(id)).toMatchObject({ googleLinked: false, loginMethod: "local" });
  });

  it("P1-17-01: provedor que não é o Google não liga, mesmo com pedido válido", async () => {
    const { id, email } = await verifiedLocal("github");
    const n = nonce();
    const result = await callback({ openId: `g-${TAG}-gh`, email, platform: "github" }, state(n),
      [await sessionCookie(id), await intentCookie(id, n), await stateCookie(n)]);
    expect(result.session).toBeUndefined();
    expect(await user(id)).toMatchObject({ googleLinked: false, loginMethod: "local" });
  });

  it("P1-17-01: endereço de retorno fora da configuração do servidor é recusado", async () => {
    const { id, email } = await verifiedLocal("origem");
    const n = nonce();
    const result = await callback({ openId: `g-${TAG}-or`, email }, state(n, "https://atacante.example/api/oauth/callback"),
      [await sessionCookie(id), await intentCookie(id, n), await stateCookie(n)]);
    expect(result.status).toBe(400);
    expect(await user(id)).toMatchObject({ googleLinked: false });
  });

  // ─── P1-17-02 ──────────────────────────────────────────────────────────────

  it("P1-17-02: local → Google → local: o cookie original não volta a valer, e o socket antigo cai no vínculo", async () => {
    const { id, email } = await verifiedLocal("ciclo");
    const original = await sessionCookie(id);
    const before = await user(id);
    await expect(db.linkGoogleAccount(id, `g-${TAG}-ciclo`, { openId: before.openId, email, sessionVersion: before.sessionVersion })).resolves.toBe("linked");
    const socketAfterLink = await isSocketSessionCurrent({ userId: id, sessionVersion: before.sessionVersion });
    expect([false, "revoked"]).toContain(socketAfterLink);

    const caller = appRouter.createCaller(h.context("203.0.113.60", await user(id)).ctx);
    await expect(caller.auth.unlinkGoogle()).resolves.toEqual({ success: true });
    expect((await user(id)).openId).toBe(`local:${email}`);

    const revived = await sdk.authenticateRequest({ headers: { cookie: original } } as never).then(() => true, () => false);
    expect(revived).toBe(false);
    const socketAfterUnlink = await isSocketSessionCurrent({ userId: id, sessionVersion: before.sessionVersion });
    expect([false, "revoked"]).toContain(socketAfterUnlink);
  });

  // ─── P2-17-08 ──────────────────────────────────────────────────────────────

  it("P2-17-08: senha trocada no meio do login com o PIN: o link de troca não sai", async () => {
    const { id, email } = await addUser("pin-corrida", { passwordHash: await bcrypt.hash("123456", 4) });
    const replacement = await bcrypt.hash("senha-nova-de-outro-pedido", 4);
    const compare = bcrypt.compare.bind(bcrypt);
    vi.spyOn(bcrypt, "compare").mockImplementation((async (password: string, hash: string) => {
      const ok = await compare(password, hash);
      if (password === "123456") {
        // Outro pedido grava a senha nova enquanto este login confere o PIN.
        await conn().execute("UPDATE users SET pinHash = ?, sessionVersion = sessionVersion + 1 WHERE id = ?", [replacement, id]);
      }
      return ok;
    }) as never);
    const result = await localAuthRouter.createCaller(h.context("203.0.113.61").ctx).login({ email, password: "123456" })
      .catch(error => ({ error: error.code as string }));
    h.restoreMocks();
    expect(result).not.toMatchObject({ requiresPasswordUpgrade: true });
    const open = await row<{ total: number }>("SELECT COUNT(*) AS total FROM pinResetTokens WHERE userId = ? AND used = 0 AND expiresAt > NOW()", [id]);
    expect(Number(open.total)).toBe(0);
  });

  // ─── P2-17-11 ──────────────────────────────────────────────────────────────

  /** Resend falso: devolve o status pedido e guarda o link de cada e-mail. */
  function fakeResend(status: number) {
    const links: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      const body = String(init.body ?? "");
      const token = body.match(/resetToken=([a-f0-9]{64})/)?.[1];
      if (token && status < 300) links.push(token);
      return new Response(JSON.stringify(status < 300 ? { id: "email-1" } : { message: "fora" }), { status });
    }));
    return links;
  }

  async function jobStatus(jobId: number) {
    return (await row<{ status: string }>("SELECT status FROM passwordResetJobs WHERE id = ?", [jobId])).status;
  }

  it("P2-17-11: Resend fora por mais de 15 minutos: o link que finalmente sai ainda funciona", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { id, email } = await addUser("fila-vencida", { passwordHash: await bcrypt.hash("senha-antiga-1", 4) });
    const jobId = await db.enqueuePasswordResetJob(email);
    fakeResend(500);
    await processPasswordResetJobs();
    expect(await jobStatus(jobId)).toBe("pending");
    // 20 minutos depois: o link da 1ª tentativa venceu e o pedido está pronto de novo.
    await conn().execute("UPDATE pinResetTokens SET expiresAt = NOW() - INTERVAL 5 MINUTE WHERE userId = ?", [id]);
    await conn().execute("UPDATE passwordResetJobs SET nextAttemptAt = NOW(3) WHERE id = ?", [jobId]);
    const links = fakeResend(200);
    await processPasswordResetJobs();
    vi.unstubAllGlobals();
    h.restoreMocks();
    expect(links).toHaveLength(1);
    await expect(localAuthRouter.createCaller(h.context("203.0.113.62").ctx).resetPassword({ resetToken: links[0], newPassword: "senha-nova-1234" }))
      .resolves.toMatchObject({ success: true });
    expect(await jobStatus(jobId)).toBe("sent");
  });

  it("P2-17-11: pedido antigo retomado depois de um pedido mais novo: não manda link morto nem marca como enviado", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { email } = await addUser("fila-substituida", { passwordHash: await bcrypt.hash("senha-antiga-1", 4) });
    const older = await db.enqueuePasswordResetJob(email);
    fakeResend(500);
    await processPasswordResetJobs();
    const newer = await db.enqueuePasswordResetJob(email);
    const newerLinks = fakeResend(200);
    await processPasswordResetJobs();
    expect(newerLinks).toHaveLength(1);
    expect(await jobStatus(newer)).toBe("sent");
    // O pedido antigo volta a ficar pronto.
    await conn().execute("UPDATE passwordResetJobs SET nextAttemptAt = NOW(3) WHERE id = ?", [older]);
    const olderLinks = fakeResend(200);
    await processPasswordResetJobs();
    vi.unstubAllGlobals();
    h.restoreMocks();
    expect(olderLinks).toEqual([]);
    expect(await jobStatus(older)).not.toBe("sent");
    // O link do pedido mais novo continua valendo.
    await expect(localAuthRouter.createCaller(h.context("203.0.113.63").ctx).resetPassword({ resetToken: newerLinks[0], newPassword: "senha-nova-1234" }))
      .resolves.toMatchObject({ success: true });
  });

  // ─── P2-17-12 ──────────────────────────────────────────────────────────────

  it("P2-17-12: o Google informa outro e-mail na volta: a confirmação e os links anteriores deixam de valer", async () => {
    const googleOpenId = `g-${TAG}-muda`;
    const { id } = await addUser("muda-email", { openId: googleOpenId, loginMethod: "google", googleLinked: true,
      passwordHash: await bcrypt.hash("senha-do-dono-1", 4), emailVerifiedAt: new Date() });
    const tokenHash = sha256(`muda-${TAG}`);
    await db.createPasswordResetToken(id, tokenHash);
    const newEmail = `novo-muda-email-${TAG}@example.test`;
    h.trackEmail(newEmail);
    const n = nonce();
    const result = await callback({ openId: googleOpenId, email: newEmail }, state(n), [await stateCookie(n)]);
    expect(result.status).toBe(302);
    const after = await user(id);
    expect(after.email).toBe(newEmail);
    expect(after.emailVerifiedAt).toBeNull();
    await expect(db.resetLocalCredential(tokenHash, await bcrypt.hash("senha-nova-1234", 4))).resolves.toBeNull();
  });

  it("P2-17-12: e-mail trocado enquanto a fila prepara o envio: nada vai para o endereço antigo", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { id, email } = await addUser("fila-corrida-email", { passwordHash: await bcrypt.hash("senha-antiga-1", 4) });
    const newEmail = `novo-${email}`;
    h.trackEmail(newEmail);
    const jobId = await db.enqueuePasswordResetJob(email);
    const sentTo: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      sentTo.push(JSON.parse(String(init.body)).to?.[0] ?? JSON.parse(String(init.body)).to);
      return new Response(JSON.stringify({ id: "email-1" }), { status: 200 });
    }));
    // Outra conexão segura a conta e troca o e-mail enquanto a fila trabalha.
    const other = await mysql.createConnection(mysqlTestUrl!);
    await other.beginTransaction();
    await other.execute("SELECT id FROM users WHERE id = ? FOR UPDATE", [id]);
    const processing = processPasswordResetJobs();
    await new Promise(resolve => setTimeout(resolve, 300));
    await other.execute("UPDATE users SET email = ? WHERE id = ?", [newEmail, id]);
    await other.commit();
    await other.end();
    await processing;
    vi.unstubAllGlobals();
    h.restoreMocks();
    expect(sentTo).not.toContain(email);
    const open = await row<{ total: number }>("SELECT COUNT(*) AS total FROM pinResetTokens WHERE userId = ? AND used = 0", [id]);
    expect(Number(open.total)).toBe(0);
    expect(await jobStatus(jobId)).not.toBe("sent");
  });
});
