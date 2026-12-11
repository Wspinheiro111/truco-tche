/**
 * Rodada 4 da auditoria do PR 17, contra um MySQL local de verdade, com as funções
 * novas: volta do Google com estado inválido, vencido ou repetido; versão das sessões
 * no vínculo, no desvínculo e na nova senha; emissão da troca do PIN presa ao hash e à
 * versão; estados do link da fila (ativo, vencido, usado, substituído, pedido mais
 * novo); e troca de e-mail pelo login externo.
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco \
 *     pnpm vitest run --no-file-parallelism server/authRodada4.mysql.test.ts
 */
import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import bcrypt from "bcryptjs";
import { SignJWT } from "jose";
import { COOKIE_NAME } from "@shared/const";
import { ENV } from "./_core/env";
import { GOOGLE_LINK_COOKIE, signGoogleLinkIntent } from "./_core/googleLink";
import { OAUTH_EXPIRED_REDIRECT, registerOAuthRoutes } from "./_core/oauth";
import { encodeOAuthState, newOAuthNonce, OAUTH_STATE_COOKIE, signOAuthStateCookie } from "./_core/oauthState";
import { sdk } from "./_core/sdk";
import * as db from "./db";
import { localAuthRouter } from "./localAuth";
import {
  PASSWORD_RESET_JOB_MAX_ATTEMPTS,
  handlePasswordResetJob,
  passwordResetJobIdempotencyKey,
  passwordResetJobToken,
  type PasswordResetJobDeps,
} from "./passwordResetJobs";
import { appRouter } from "./routers";
import { createAuthMysqlHarness, mysqlTestUrl } from "./authMysqlTestHarness";

const TAG = `r4-${Date.now()}`;
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const CALLBACK = "http://localhost:3000/api/oauth/callback";

describe.skipIf(!mysqlTestUrl)("Rodada 4: segurança da conta (MySQL real)", () => {
  const h = createAuthMysqlHarness(TAG);
  const { addUser, row } = h;
  const conn = () => h.state.conn;
  let server: Server;
  let base = "";
  const savedAppId = ENV.appId;

  beforeAll(async () => {
    await h.setup();
    ENV.appId = "truco-meu-galo-teste";
    const app = express();
    registerOAuthRoutes(app);
    server = app.listen(0);
    await new Promise(resolve => server.once("listening", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise(resolve => server.close(resolve));
    ENV.appId = savedAppId;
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

  async function callback(info: { openId: string; email: string }, state: string, cookies: string[]) {
    vi.spyOn(sdk, "exchangeCodeForToken").mockResolvedValue({ accessToken: "t" } as never);
    vi.spyOn(sdk, "getUserInfo").mockResolvedValue({ ...info, name: "Google", loginMethod: "google", platform: "google" } as never);
    const response = await fetch(`${base}/api/oauth/callback?code=c&state=${encodeURIComponent(state)}`, {
      redirect: "manual",
      headers: { cookie: cookies.join("; ") },
    });
    const exchanged = vi.mocked(sdk.exchangeCodeForToken).mock.calls.length;
    h.restoreMocks();
    const session = response.headers.getSetCookie()
      .find(value => value.startsWith(`${COOKIE_NAME}=`) && !value.includes("Max-Age=0") && !/Expires=Thu, 01 Jan 1970/.test(value));
    return { status: response.status, location: response.headers.get("location"), session, exchanged };
  }

  async function verifiedLocal(key: string) {
    return addUser(key, { passwordHash: await bcrypt.hash("senha-do-dono-1", 4), emailVerifiedAt: new Date() });
  }

  // ─── P1-17-01 ──────────────────────────────────────────────────────────────

  describe("P1-17-01: volta do Google presa à ida deste navegador", () => {
    it("sem o cookie do nonce (ida de outro navegador, login CSRF): recusa antes de trocar o código", async () => {
      const result = await callback({ openId: `g-${TAG}-csrf`, email: `csrf-${TAG}@example.test` }, encodeOAuthState(CALLBACK, newOAuthNonce()), []);
      expect(result).toMatchObject({ status: 302, location: OAUTH_EXPIRED_REDIRECT, exchanged: 0 });
      expect(result.session).toBeUndefined();
    });

    it("state sem nonce (formato antigo) ou cookie vencido: recusa", async () => {
      const n = newOAuthNonce();
      const legacy = Buffer.from(CALLBACK).toString("base64");
      const noNonce = await callback({ openId: `g-${TAG}-old`, email: `old-${TAG}@example.test` }, legacy, [`${OAUTH_STATE_COOKIE}=${await signOAuthStateCookie(n)}`]);
      expect(noNonce).toMatchObject({ location: OAUTH_EXPIRED_REDIRECT, exchanged: 0 });
      const expired = await new SignJWT({ purpose: "oauth-state", n }).setProtectedHeader({ alg: "HS256" })
        .setExpirationTime(Math.floor(Date.now() / 1000) - 60).sign(new TextEncoder().encode(`oauth-state:${ENV.cookieSecret}`));
      const late = await callback({ openId: `g-${TAG}-late`, email: `late-${TAG}@example.test` }, encodeOAuthState(CALLBACK, n), [`${OAUTH_STATE_COOKIE}=${expired}`]);
      expect(late).toMatchObject({ location: OAUTH_EXPIRED_REDIRECT, exchanged: 0 });
    });

    it("pedido de vínculo adulterado ou vencido: não liga e não abre sessão", async () => {
      const { id, email } = await verifiedLocal("intent-ruim");
      const n = newOAuthNonce();
      const tampered = `${await signGoogleLinkIntent(await user(id), n)}x`;
      const bad = await callback({ openId: `g-${TAG}-ruim`, email }, encodeOAuthState(CALLBACK, n),
        [await sessionCookie(id), `${GOOGLE_LINK_COOKIE}=${tampered}`, `${OAUTH_STATE_COOKIE}=${await signOAuthStateCookie(n)}`]);
      expect(bad.session).toBeUndefined();
      expect(bad.location).toBe("/?conta=entre-com-senha");

      const n2 = newOAuthNonce();
      const u = await user(id);
      const old = await new SignJWT({ purpose: "google-link", uid: u.id, oid: u.openId, email: u.email, sv: u.sessionVersion, n: n2 })
        .setProtectedHeader({ alg: "HS256" }).setExpirationTime(Math.floor(Date.now() / 1000) - 60)
        .sign(new TextEncoder().encode(`google-link:${ENV.cookieSecret}`));
      const late = await callback({ openId: `g-${TAG}-ruim`, email }, encodeOAuthState(CALLBACK, n2),
        [await sessionCookie(id), `${GOOGLE_LINK_COOKIE}=${old}`, `${OAUTH_STATE_COOKIE}=${await signOAuthStateCookie(n2)}`]);
      expect(late.session).toBeUndefined();
      expect(await user(id)).toMatchObject({ googleLinked: false, loginMethod: "local" });
    });

    it("cada nonce vale uma vez, em qualquer instância (registro no banco)", async () => {
      const key = `oauth-state:${newOAuthNonce()}`;
      h.trackRawKey(`once:${sha256(key)}`);
      await expect(db.consumeOneTimeKey(key, 60_000)).resolves.toBe(true);
      await expect(db.consumeOneTimeKey(key, 60_000)).resolves.toBe(false);
    });
  });

  // ─── P1-17-02 ──────────────────────────────────────────────────────────────

  describe("P1-17-02: versão das sessões nas mudanças de identidade", () => {
    it("vínculo pelo callback: versão sobe, a sessão nova vale e a antiga não", async () => {
      const { id, email } = await verifiedLocal("vinculo-versao");
      const old = await sessionCookie(id);
      const n = newOAuthNonce();
      const result = await callback({ openId: `g-${TAG}-vv`, email }, encodeOAuthState(CALLBACK, n),
        [old, `${GOOGLE_LINK_COOKIE}=${await signGoogleLinkIntent(await user(id), n)}`, `${OAUTH_STATE_COOKIE}=${await signOAuthStateCookie(n)}`]);
      expect(result.location).toBe("/?linked=google");
      expect((await user(id)).sessionVersion).toBe(1);
      const fresh = result.session!.split(";")[0];
      await expect(sdk.authenticateRequest({ headers: { cookie: fresh } } as never)).resolves.toMatchObject({ id });
      await expect(sdk.authenticateRequest({ headers: { cookie: old } } as never)).rejects.toBeTruthy();
    });

    it("desvínculo pelo router: versão sobe, este aparelho recebe sessão nova; o cookie do Google e o local de antes não valem", async () => {
      const { id, email } = await verifiedLocal("desv-versao");
      const localBefore = await sessionCookie(id);
      const u = await user(id);
      await db.linkGoogleAccount(id, `g-${TAG}-dv`, { openId: u.openId, email, sessionVersion: u.sessionVersion });
      const googleCookie = await sessionCookie(id);
      const { ctx, cookie } = h.context("203.0.113.70", await user(id));
      await expect(appRouter.createCaller(ctx).auth.unlinkGoogle()).resolves.toEqual({ success: true });
      expect(await user(id)).toMatchObject({ openId: `local:${email}`, sessionVersion: 2 });
      const issued = cookie.mock.calls.find(call => call[0] === COOKIE_NAME)?.[1] as string;
      await expect(sdk.authenticateRequest({ headers: { cookie: `${COOKIE_NAME}=${issued}` } } as never)).resolves.toMatchObject({ id });
      for (const stale of [localBefore, googleCookie]) {
        await expect(sdk.authenticateRequest({ headers: { cookie: stale } } as never)).rejects.toBeTruthy();
      }
    });
  });

  // ─── P2-17-08 ──────────────────────────────────────────────────────────────

  describe("P2-17-08: troca do PIN presa à credencial conferida", () => {
    it("emite só com o mesmo hash e a mesma versão; senha trocada ou sair de todos impedem", async () => {
      const pinHash = await bcrypt.hash("123456", 4);
      const { id } = await addUser("pin-emissao", { passwordHash: pinHash });
      await expect(db.createPinUpgradeToken(id, sha256(`pe1-${TAG}`), { passwordHash: pinHash, sessionVersion: 0 })).resolves.toBe(true);
      await db.bumpSessionVersion(id);
      await expect(db.createPinUpgradeToken(id, sha256(`pe2-${TAG}`), { passwordHash: pinHash, sessionVersion: 0 })).resolves.toBe(false);
      await conn().execute("UPDATE users SET pinHash = ? WHERE id = ?", [await bcrypt.hash("outra-senha-1", 4), id]);
      await expect(db.createPinUpgradeToken(id, sha256(`pe3-${TAG}`), { passwordHash: pinHash, sessionVersion: 1 })).resolves.toBe(false);
      const open = await row<{ total: number }>("SELECT COUNT(*) AS total FROM pinResetTokens WHERE userId = ? AND used = 0", [id]);
      expect(Number(open.total)).toBe(1);
    });

    it("login com PIN e nova senha ao mesmo tempo: nunca sobra um link de troca para o PIN substituído", async () => {
      for (let round = 0; round < 8; round++) {
        const { id, email } = await addUser(`pin-corrida-${round}`, { passwordHash: await bcrypt.hash("123456", 4), role: round % 2 ? "admin" : "user" });
        await db.creditPilas(id, 10, "teste PIN");
        // O link do e-mail como em produção: emitido pela fila (P3-17-19: ele tem
        // prioridade sobre o link da troca do PIN, então a nova senha sempre vale).
        const jobId = await db.enqueuePasswordResetJob(email);
        await conn().execute("UPDATE passwordResetJobs SET status = 'processing', attempts = 1, lockedUntil = NOW(3) + INTERVAL 1 MINUTE WHERE id = ?", [jobId]);
        const [jobRows] = await conn().query("SELECT createdAt FROM passwordResetJobs WHERE id = ?", [jobId]);
        const job = { id: jobId, email, createdAt: new Date((jobRows as { createdAt: Date }[])[0].createdAt), attempts: 1 };
        const resetToken = passwordResetJobToken(job, 0);
        await expect(db.issuePasswordResetForJob(job, generation => sha256(passwordResetJobToken(job, generation)), 60_000)).resolves.toMatchObject({ outcome: "send", generation: 0 });
        const [login, reset] = await Promise.allSettled([
          localAuthRouter.createCaller(h.context(`203.0.113.${80 + round}`).ctx).login({ email, password: "123456" }),
          localAuthRouter.createCaller(h.context(`203.0.113.${100 + round}`).ctx).resetPassword({ resetToken, newPassword: "senha-nova-1234" }),
        ]);
        expect(reset.status).toBe("fulfilled");
        const after = await user(id);
        expect(await bcrypt.compare("senha-nova-1234", after.passwordHash!)).toBe(true);
        if (login.status === "fulfilled" && "upgradeToken" in login.value) {
          // O login emitiu antes da troca: a nova senha invalidou o link.
          await expect(localAuthRouter.createCaller(h.context(`203.0.113.${120 + round}`).ctx)
            .resetPassword({ resetToken: login.value.upgradeToken, newPassword: "senha-do-atacante-1" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
        }
        expect(after).toMatchObject({ id, role: round % 2 ? "admin" : "user", openId: `local:${email}` });
        await expect(db.getPilasBalance(id)).resolves.toBe(10);
      }
    });
  });

  // ─── P2-17-11 ──────────────────────────────────────────────────────────────

  describe("P2-17-11: estados do link da fila", () => {
    const hashFor = (job: { id: number; createdAt: Date }) => (generation: number) => sha256(passwordResetJobToken(job, generation));

    async function newJob(email: string) {
      const id = await db.enqueuePasswordResetJob(email);
      // Pego por este worker (tentativa 1), como o claim faria.
      await conn().execute("UPDATE passwordResetJobs SET status = 'processing', attempts = 1, lockedUntil = NOW(3) + INTERVAL 1 MINUTE WHERE id = ?", [id]);
      const [rows] = await conn().query("SELECT createdAt FROM passwordResetJobs WHERE id = ?", [id]);
      return { id, email, createdAt: new Date((rows as { createdAt: Date }[])[0].createdAt), attempts: 1 };
    }

    it("ativo: reaproveita a mesma geração; vencido sem uso: geração nova; e o link antigo não vale", async () => {
      const { id, email } = await addUser("fila-geracao", { passwordHash: await bcrypt.hash("senha-antiga-1", 4) });
      const job = await newJob(email);
      await expect(db.issuePasswordResetForJob(job, hashFor(job), 60_000)).resolves.toMatchObject({ outcome: "send", generation: 0, to: email });
      await expect(db.issuePasswordResetForJob(job, hashFor(job), 60_000)).resolves.toMatchObject({ outcome: "send", generation: 0 });
      await conn().execute("UPDATE pinResetTokens SET expiresAt = NOW() - INTERVAL 1 MINUTE WHERE userId = ?", [id]);
      await expect(db.issuePasswordResetForJob(job, hashFor(job), 60_000)).resolves.toMatchObject({ outcome: "send", generation: 1 });
      await expect(db.resetLocalCredential(hashFor(job)(0), "x")).resolves.toBeNull();
      await expect(db.resetLocalCredential(hashFor(job)(1), await bcrypt.hash("senha-nova-1234", 4))).resolves.toMatchObject({ userId: id });
      // Usado: a retomada termina sem envio.
      await expect(db.issuePasswordResetForJob(job, hashFor(job), 60_000)).resolves.toEqual({ outcome: "skip", reason: "consumed" });
    });

    it("link a menos de 2 minutos de vencer: sai uma geração nova em vez de mandar um link quase vencido", async () => {
      const { id, email } = await addUser("fila-quase", { passwordHash: await bcrypt.hash("senha-antiga-1", 4) });
      const job = await newJob(email);
      await db.issuePasswordResetForJob(job, hashFor(job), 60_000);
      await conn().execute("UPDATE pinResetTokens SET expiresAt = NOW() + INTERVAL 30 SECOND WHERE userId = ?", [id]);
      await expect(db.issuePasswordResetForJob(job, hashFor(job), 60_000)).resolves.toMatchObject({ outcome: "send", generation: 1 });
    });

    it("substituído por um pedido mais novo, ou pela troca do PIN: a retomada não mexe no link mais novo", async () => {
      const { id, email } = await addUser("fila-nova", { passwordHash: await bcrypt.hash("senha-antiga-1", 4) });
      const older = await newJob(email);
      await db.issuePasswordResetForJob(older, hashFor(older), 60_000);
      const newer = await newJob(email);
      await expect(db.issuePasswordResetForJob(newer, hashFor(newer), 60_000)).resolves.toMatchObject({ outcome: "send", generation: 0 });
      await expect(db.issuePasswordResetForJob(older, hashFor(older), 60_000)).resolves.toEqual({ outcome: "skip", reason: "newer_request" });
      // Pedido antigo que ainda nem tinha link, retomado depois do novo: também não mexe.
      const { email: email2 } = await addUser("fila-nova-2", { passwordHash: await bcrypt.hash("senha-antiga-1", 4) });
      const first = await newJob(email2);
      const second = await newJob(email2);
      await db.issuePasswordResetForJob(second, hashFor(second), 60_000);
      await expect(db.issuePasswordResetForJob(first, hashFor(first), 60_000)).resolves.toEqual({ outcome: "skip", reason: "newer_request" });
      // O link do pedido novo continua valendo.
      await expect(db.resetLocalCredential(hashFor(newer)(0), await bcrypt.hash("senha-nova-1234", 4))).resolves.toMatchObject({ userId: id });
    });

    it("invalidado por mudança da conta (vínculo Google): termina sem envio", async () => {
      const { id, email } = await verifiedLocal("fila-vinculo");
      const job = await newJob(email);
      await db.issuePasswordResetForJob(job, hashFor(job), 60_000);
      const u = await user(id);
      await db.linkGoogleAccount(id, `g-${TAG}-fv`, { openId: u.openId, email, sessionVersion: u.sessionVersion });
      await expect(db.issuePasswordResetForJob(job, hashFor(job), 60_000)).resolves.toEqual({ outcome: "skip", reason: "superseded" });
    });

    it("Resend fora até a última tentativa (depois de 15 minutos): sai um link válido em cada geração e, no fim, 'failed' sem e-mail na linha", async () => {
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const { id, email } = await addUser("fila-longa", { passwordHash: await bcrypt.hash("senha-antiga-1", 4) });
      const job = await newJob(email);
      const sent: { token: string; key: string }[] = [];
      const deps: PasswordResetJobDeps = {
        claim: db.claimPasswordResetJob, holds: db.holdsPasswordResetJob, finish: db.finishPasswordResetJob, retry: db.retryPasswordResetJob,
        issue: db.issuePasswordResetForJob,
        send: async (_to, _name, token, _first, key) => {
          sent.push({ token, key });
          return { ok: false, reason: "send_failed" };
        },
      };
      await conn().execute("UPDATE passwordResetJobs SET status = 'processing', attempts = 1, lockedUntil = NOW(3) + INTERVAL 1 MINUTE WHERE id = ?", [job.id]);
      for (let attempts = 1; attempts <= PASSWORD_RESET_JOB_MAX_ATTEMPTS; attempts++) {
        if (attempts > 1) {
          // Tempo passando: as tentativas 4 e 5 acontecem depois do prazo de 15 minutos do link.
          if (attempts >= 4) await conn().execute("UPDATE pinResetTokens SET expiresAt = NOW() - INTERVAL 1 MINUTE WHERE userId = ? AND used = 0", [id]);
          await conn().execute("UPDATE passwordResetJobs SET status = 'processing', attempts = ?, lockedUntil = NOW(3) + INTERVAL 1 MINUTE WHERE id = ?", [attempts, job.id]);
        }
        await handlePasswordResetJob({ ...job, attempts }, deps);
        const last = sent[sent.length - 1];
        const live = await row<{ total: number }>("SELECT COUNT(*) AS total FROM pinResetTokens WHERE token = ? AND used = 0 AND expiresAt > NOW()", [sha256(last.token)]);
        expect(Number(live.total)).toBe(1);
      }
      expect(sent.map(item => item.key)).toEqual([0, 0, 0, 1, 2].map(generation => passwordResetJobIdempotencyKey(job.id, generation)));
      expect(await row<{ status: string; email: string | null }>("SELECT status, email FROM passwordResetJobs WHERE id = ?", [job.id]))
        .toEqual({ status: "failed", email: null });
      h.restoreMocks();
    });
  });

  // ─── P2-17-12 ──────────────────────────────────────────────────────────────

  describe("P2-17-12: e-mail como dado de segurança", () => {
    it("login externo com e-mail novo: confirmação zerada, links e sessões antigas caem; o mesmo e-mail não muda nada", async () => {
      const googleOpenId = `g-${TAG}-em`;
      const { id, email } = await addUser("oauth-email", { openId: googleOpenId, loginMethod: "google", googleLinked: true, emailVerifiedAt: new Date() });
      const same = await db.syncOAuthUser({ openId: googleOpenId, name: "G", email, loginMethod: "google" });
      expect(same).toEqual({ id, sessionVersion: 0, emailChanged: false });
      expect((await user(id)).emailVerifiedAt).not.toBeNull();
      await db.createEmailVerificationToken(id, email, sha256(`ev-${TAG}`));
      const newEmail = `novo-oauth-${TAG}@example.test`;
      h.trackEmail(newEmail);
      const changed = await db.syncOAuthUser({ openId: googleOpenId, name: "G", email: newEmail, loginMethod: "google" });
      expect(changed).toEqual({ id, sessionVersion: 1, emailChanged: true });
      expect(await user(id)).toMatchObject({ email: newEmail, emailVerifiedAt: null });
      await expect(db.consumeEmailVerificationToken(sha256(`ev-${TAG}`))).resolves.toBeNull();
    });

    it("o destinatário é o e-mail conferido com a conta travada, o mesmo gravado no link", async () => {
      const { email } = await addUser("destinatario", { passwordHash: await bcrypt.hash("senha-antiga-1", 4) });
      const job = { id: await db.enqueuePasswordResetJob(email.toUpperCase()), email: email.toUpperCase(), createdAt: new Date(), attempts: 1 };
      await conn().execute("UPDATE passwordResetJobs SET status = 'processing', attempts = 1, lockedUntil = NOW(3) + INTERVAL 1 MINUTE WHERE id = ?", [job.id]);
      const issue = await db.issuePasswordResetForJob(job, generation => sha256(passwordResetJobToken(job, generation)), 60_000);
      expect(issue).toMatchObject({ outcome: "send", to: email });
      const stored = await row<{ email: string }>("SELECT email FROM pinResetTokens WHERE jobId = ?", [job.id]);
      expect(stored.email).toBe(email);
    });
  });
});
