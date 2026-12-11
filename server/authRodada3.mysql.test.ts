/**
 * Rodada 3 da auditoria do PR 17, contra um MySQL local de verdade: vínculo Google
 * pelo callback completo, ordem das travas sob concorrência, links presos à
 * identidade, PIN antigo preservado, fila persistente de nova senha, limites por
 * janela, Pilas preservadas e desvínculo pelo router.
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco \
 *     NODE_EXTRA_CA_CERTS=/caminho/ca.pem pnpm vitest run server/authRodada3.mysql.test.ts
 *
 * Sem a variável (ou com um host que não seja local), a suíte é pulada. As suítes de
 * MySQL dividem a fila de nova senha: rode-as com --no-file-parallelism.
 */
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import bcrypt from "bcryptjs";
import { COOKIE_NAME } from "@shared/const";
import { ENV } from "./_core/env";
import { GOOGLE_LINK_COOKIE, signGoogleLinkIntent } from "./_core/googleLink";
import { registerOAuthRoutes } from "./_core/oauth";
import { encodeOAuthState, newOAuthNonce, OAUTH_STATE_COOKIE, signOAuthStateCookie } from "./_core/oauthState";
import { sdk } from "./_core/sdk";
import { AUTH_RATE_LIMITS } from "./authRateLimit";
import * as db from "./db";
import { localAuthRouter } from "./localAuth";
import { handlePasswordResetJob, passwordResetJobToken, processPasswordResetJobs } from "./passwordResetJobs";
import { appRouter } from "./routers";
import { createAuthMysqlHarness, mysqlTestUrl } from "./authMysqlTestHarness";

const TAG = `r3-${Date.now()}`;
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

describe.skipIf(!mysqlTestUrl)("Rodada 3: segurança da conta (MySQL real)", () => {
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

  /** Nonce da próxima ida ao Google (o pedido de vínculo e a volta usam o mesmo). */
  let pendingNonce: string | null = null;
  function nextNonce() {
    pendingNonce = newOAuthNonce();
    return pendingNonce;
  }

  /**
   * Volta do Google com `googleOpenId` e `email`, levando os cookies informados, o
   * `state` com o nonce da ida e o cookie desse nonce (como faz o navegador de verdade).
   */
  async function oauthCallback(googleOpenId: string, email: string, cookies: string[], nonce = pendingNonce ?? newOAuthNonce()) {
    pendingNonce = null;
    const state = encodeOAuthState("http://localhost:3000/api/oauth/callback", nonce);
    cookies = [...cookies, `${OAUTH_STATE_COOKIE}=${await signOAuthStateCookie(nonce)}`];
    vi.spyOn(sdk, "exchangeCodeForToken").mockResolvedValue({ accessToken: `token-${googleOpenId}` } as never);
    vi.spyOn(sdk, "getUserInfo").mockResolvedValue({
      openId: googleOpenId, email, name: "Nome no Google", loginMethod: "REGISTERED_PLATFORM_GOOGLE", platform: "google",
    } as never);
    const response = await fetch(`${base}/api/oauth/callback?code=c&state=${encodeURIComponent(state)}`, {
      redirect: "manual",
      headers: cookies.length ? { cookie: cookies.join("; ") } : {},
    });
    const setCookie = response.headers.getSetCookie();
    return {
      status: response.status,
      location: response.headers.get("location"),
      session: setCookie.find(value => value.startsWith(`${COOKIE_NAME}=`) && !value.includes("Max-Age=0") && !/Expires=Thu, 01 Jan 1970/.test(value)),
      clearedIntent: setCookie.some(value => value.startsWith(`${GOOGLE_LINK_COOKIE}=`)),
    };
  }

  async function verifiedLocal(key: string, password = "senha-do-dono-1") {
    return addUser(key, { passwordHash: await bcrypt.hash(password, 4), emailVerifiedAt: new Date() });
  }

  // ─── P1-17-01 ──────────────────────────────────────────────────────────────

  describe("P1-17-01: vínculo Google pelo callback completo", () => {
    it("mesmo e-mail sem pedido de vínculo: recusa, não abre sessão e não muda a conta, mesmo com provedor 'google'", async () => {
      const { id, email } = await verifiedLocal("sem-pedido");
      const before = await user(id);
      const result = await oauthCallback(`g-${TAG}-1`, email, []);
      expect(result).toMatchObject({ status: 302, location: "/?conta=entre-com-senha" });
      expect(result.session).toBeUndefined();
      expect(await user(id)).toMatchObject({ openId: before.openId, googleLinked: false, passwordHash: before.passwordHash });
      expect(await db.getUserByOpenId(`g-${TAG}-1`)).toBeUndefined();
    });

    it("pedido do dono logado, e-mail confirmado: liga e preserva id, senha, Pilas, partidas e histórico", async () => {
      const { id, email } = await verifiedLocal("liga");
      await conn().execute("INSERT INTO matches (userId, result, score) VALUES (?, 'win', '12x3')", [id]);
      await db.creditPilas(id, 40, "teste rodada 3");
      const before = await user(id);
      const intent = await signGoogleLinkIntent(before, nextNonce());
      const result = await oauthCallback(`g-${TAG}-2`, email, [await sessionCookie(id), `${GOOGLE_LINK_COOKIE}=${intent}`]);
      expect(result).toMatchObject({ status: 302, location: "/?linked=google", clearedIntent: true });
      expect(result.session).toBeDefined();
      const after = await user(id);
      expect(after).toMatchObject({ id, openId: `g-${TAG}-2`, googleLinked: true, passwordHash: before.passwordHash, sessionVersion: before.sessionVersion + 1 });
      await expect(db.getPilasBalance(id)).resolves.toBe(40);
      expect(Number((await row<{ total: number }>("SELECT COUNT(*) AS total FROM matches WHERE userId = ?", [id])).total)).toBe(1);
      await expect(localAuthRouter.createCaller(h.context("203.0.113.30").ctx).login({ email, password: "senha-do-dono-1" }))
        .resolves.toMatchObject({ success: true });
    });

    it("pedido válido, mas conta local sem e-mail confirmado: recusa e volta para a conta", async () => {
      const { id, email } = await addUser("nao-confirmada", { passwordHash: await bcrypt.hash("senha-do-dono-1", 4) });
      const intent = await signGoogleLinkIntent(await user(id), nextNonce());
      const result = await oauthCallback(`g-${TAG}-3`, email, [await sessionCookie(id), `${GOOGLE_LINK_COOKIE}=${intent}`]);
      expect(result).toMatchObject({ status: 302, location: "/?conta=vinculo-recusado" });
      expect(result.session).toBeUndefined();
      expect(await user(id)).toMatchObject({ googleLinked: false, loginMethod: "local" });
    });

    it("pedido de uma conta com a sessão de outra conta no navegador: recusa", async () => {
      const victim = await verifiedLocal("vitima");
      const attacker = await verifiedLocal("outra");
      const intent = await signGoogleLinkIntent(await user(victim.id), nextNonce());
      const result = await oauthCallback(`g-${TAG}-4`, victim.email, [await sessionCookie(attacker.id), `${GOOGLE_LINK_COOKIE}=${intent}`]);
      expect(result.location).toBe("/?conta=vinculo-recusado");
      expect(await user(victim.id)).toMatchObject({ googleLinked: false });
    });

    it("pedido feito antes de 'sair de todos os aparelhos': a versão mudou e o vínculo é recusado", async () => {
      const { id, email } = await verifiedLocal("versao");
      const intent = await signGoogleLinkIntent(await user(id), nextNonce());
      const oldSession = await sessionCookie(id);
      await db.bumpSessionVersion(id);
      const result = await oauthCallback(`g-${TAG}-5`, email, [oldSession, `${GOOGLE_LINK_COOKIE}=${intent}`]);
      expect(result.location).toBe("/?conta=vinculo-recusado");
      expect(await user(id)).toMatchObject({ googleLinked: false });
    });

    it("Google com outro e-mail depois do pedido: recusa e não abre sessão numa conta nova", async () => {
      const { id } = await verifiedLocal("outro-email");
      const intent = await signGoogleLinkIntent(await user(id), nextNonce());
      const result = await oauthCallback(`g-${TAG}-6`, `diferente-${TAG}@example.test`, [await sessionCookie(id), `${GOOGLE_LINK_COOKIE}=${intent}`]);
      expect(result).toMatchObject({ location: "/?conta=vinculo-recusado" });
      expect(result.session).toBeUndefined();
      expect(await db.getUserByOpenId(`g-${TAG}-6`)).toBeUndefined();
    });

    it("duas voltas simultâneas com o mesmo pedido: só uma liga, sem erro 500", async () => {
      const { id, email } = await verifiedLocal("simultaneo");
      const nonce = newOAuthNonce();
      const cookies = [await sessionCookie(id), `${GOOGLE_LINK_COOKIE}=${await signGoogleLinkIntent(await user(id), nonce)}`];
      const results = await Promise.all([
        oauthCallback(`g-${TAG}-7`, email, cookies, nonce),
        oauthCallback(`g-${TAG}-7`, email, cookies, nonce),
      ]);
      expect(results.every(result => result.status === 302)).toBe(true);
      expect(results.filter(result => result.location === "/?linked=google")).toHaveLength(1);
      expect(await user(id)).toMatchObject({ openId: `g-${TAG}-7`, googleLinked: true });
    });

    it("revalida dentro da transação: conta que mudou entre a decisão e a gravação não é ligada", async () => {
      const { id, email } = await verifiedLocal("revalida");
      const expected = { openId: (await user(id)).openId, email, sessionVersion: 0 };
      await db.bumpSessionVersion(id);
      await expect(db.linkGoogleAccount(id, `g-${TAG}-8`, expected)).resolves.toBe("stale");
      const other = await verifiedLocal("dono-do-google");
      await conn().execute("UPDATE users SET openId = ? WHERE id = ?", [`g-${TAG}-9`, other.id]);
      const fresh = await user(id);
      await expect(db.linkGoogleAccount(id, `g-${TAG}-9`, { openId: fresh.openId, email, sessionVersion: fresh.sessionVersion })).resolves.toBe("taken");
      expect(await user(id)).toMatchObject({ googleLinked: false });
    });
  });

  // ─── P2-17-06 ──────────────────────────────────────────────────────────────

  describe("P2-17-06: ordem das travas (conta, depois link) sob concorrência", () => {
    it("emissão de link novo contra consumo do link antigo: sem impasse, e no fim só um link vale", async () => {
      const { id } = await addUser("emissao-consumo", { passwordHash: await bcrypt.hash("senha-antiga-1", 4) });
      const hash = await bcrypt.hash("senha-nova-1234", 4);
      for (let round = 0; round < 15; round++) {
        const oldHash = sha256(`old-${TAG}-${round}`);
        await db.createPasswordResetToken(id, oldHash);
        const results = await Promise.allSettled([
          db.createPasswordResetToken(id, sha256(`new-${TAG}-${round}`)),
          db.resetLocalCredential(oldHash, hash),
        ]);
        expect(results.filter(result => result.status === "rejected")).toEqual([]);
        const open = await row<{ total: number }>("SELECT COUNT(*) AS total FROM pinResetTokens WHERE userId = ? AND used = 0", [id]);
        expect(Number(open.total)).toBeLessThanOrEqual(1);
      }
    });

    it("consumo do link contra vínculo Google: sem impasse, e só um dos dois acontece", async () => {
      for (let round = 0; round < 10; round++) {
        const { id, email } = await verifiedLocal(`consumo-vinculo-${round}`);
        const tokenHash = sha256(`cv-${TAG}-${round}`);
        await db.createPasswordResetToken(id, tokenHash);
        const fresh = await user(id);
        const [reset, link] = await Promise.allSettled([
          db.resetLocalCredential(tokenHash, await bcrypt.hash("senha-nova-1234", 4)),
          db.linkGoogleAccount(id, `g-${TAG}-cv-${round}`, { openId: fresh.openId, email, sessionVersion: fresh.sessionVersion }),
        ]);
        expect(reset.status).toBe("fulfilled");
        expect(link.status).toBe("fulfilled");
        const resetDone = (reset as PromiseFulfilledResult<{ userId: number } | null>).value?.userId === id;
        const linked = (link as PromiseFulfilledResult<string>).value === "linked";
        expect(Number(resetDone) + Number(linked)).toBe(1);
      }
    });

    it("confirmação contra reenvio do link de confirmação: sem impasse, e no fim só um link vale ou o e-mail está confirmado", async () => {
      const { id, email } = await addUser("confirma-reenvia");
      for (let round = 0; round < 15; round++) {
        await conn().execute("UPDATE users SET emailVerifiedAt = NULL WHERE id = ?", [id]);
        const oldHash = sha256(`vold-${TAG}-${round}`);
        await db.createEmailVerificationToken(id, email, oldHash);
        const results = await Promise.allSettled([
          db.consumeEmailVerificationToken(oldHash),
          db.createEmailVerificationToken(id, email, sha256(`vnew-${TAG}-${round}`)),
        ]);
        expect(results.filter(result => result.status === "rejected")).toEqual([]);
        const open = await row<{ total: number }>("SELECT COUNT(*) AS total FROM emailVerificationTokens WHERE userId = ? AND usedAt IS NULL", [id]);
        expect(Number(open.total)).toBe(1);
      }
    });
  });

  // ─── P2-17-12 ──────────────────────────────────────────────────────────────

  describe("P2-17-12: link de nova senha preso à identidade", () => {
    it("guarda o e-mail e o openId da emissão; vincular o Google invalida o link", async () => {
      const { id, email } = await verifiedLocal("link-identidade");
      const tokenHash = sha256(`li-${TAG}`);
      await db.createPasswordResetToken(id, tokenHash);
      const stored = await row<{ email: string; openId: string }>("SELECT email, openId FROM pinResetTokens WHERE token = ?", [tokenHash]);
      expect(stored).toEqual({ email, openId: (await user(id)).openId });
      const fresh = await user(id);
      await expect(db.linkGoogleAccount(id, `g-${TAG}-li`, { openId: fresh.openId, email, sessionVersion: fresh.sessionVersion })).resolves.toBe("linked");
      await expect(db.resetLocalCredential(tokenHash, await bcrypt.hash("senha-nova-1234", 4))).resolves.toBeNull();
    });

    it("troca de e-mail ou de openId depois da emissão: o link não vale mais", async () => {
      const { id, email } = await addUser("troca-email", { passwordHash: await bcrypt.hash("senha-antiga-1", 4) });
      const tokenHash = sha256(`te-${TAG}`);
      await db.createPasswordResetToken(id, tokenHash);
      await conn().execute("UPDATE users SET email = ? WHERE id = ?", [`novo-${email}`, id]);
      await expect(db.resetLocalCredential(tokenHash, await bcrypt.hash("senha-nova-1234", 4))).resolves.toBeNull();
      expect((await user(id)).sessionVersion).toBe(0);
    });

    it("desvincular o Google pelo router: volta ao openId local, invalida os links e mantém as Pilas", async () => {
      const googleOpenId = `g-${TAG}-unlink`;
      const { id, email } = await addUser("desvincula", {
        openId: googleOpenId, loginMethod: "google", googleLinked: true,
        passwordHash: await bcrypt.hash("senha-do-dono-1", 4), emailVerifiedAt: new Date(),
      });
      await db.creditPilas(id, 25, "teste desvínculo");
      const tokenHash = sha256(`un-${TAG}`);
      await db.createPasswordResetToken(id, tokenHash);
      await db.createEmailVerificationToken(id, email, sha256(`unv-${TAG}`));
      const caller = appRouter.createCaller(h.context("203.0.113.31", await user(id)).ctx);
      await expect(caller.auth.unlinkGoogle()).resolves.toEqual({ success: true });
      expect(await user(id)).toMatchObject({ id, openId: `local:${email}`, googleLinked: false, loginMethod: "local" });
      await expect(db.getPilasBalance(id)).resolves.toBe(25);
      const open = await row<{ total: number }>(
        "SELECT (SELECT COUNT(*) FROM pinResetTokens WHERE userId = ? AND used = 0) + (SELECT COUNT(*) FROM emailVerificationTokens WHERE userId = ? AND usedAt IS NULL) AS total", [id, id]);
      expect(Number(open.total)).toBe(0);
    });

    it("conta que entrou só pelo Google não conta como e-mail confirmado", async () => {
      const { id } = await addUser("so-google-r3", { openId: `g-${TAG}-so`, loginMethod: "REGISTERED_PLATFORM_GOOGLE", googleLinked: false });
      const profile = await localAuthRouter.createCaller(h.context("203.0.113.33", await user(id)).ctx).profile();
      expect(profile.emailVerified).toBe(false);
    });
  });

  // ─── P2-17-08 ──────────────────────────────────────────────────────────────

  describe("P2-17-08: PIN antigo e senhas preservados", () => {
    it("a migração 0027 não mexe na tabela users (nenhuma senha apagada, ninguém deslogado)", () => {
      const sqlText = readFileSync(new URL("../drizzle/0027_auth_limites_tokens_pin.sql", import.meta.url), "utf8");
      const statements = sqlText.split("--> statement-breakpoint").map(part => part.replace(/^--.*$/gm, "").trim()).filter(Boolean);
      expect(statements.some(statement => /`users`/.test(statement))).toBe(false);
      expect(sqlText).not.toMatch(/pinHash`\s*=\s*NULL/);
    });

    it("conta do tempo do PIN: o PIN entra uma vez, cria a senha nova sem e-mail e mantém id, Pilas e partidas", async () => {
      vi.stubGlobal("fetch", vi.fn(() => { throw new Error("o Resend não deveria ser chamado"); }));
      try {
        const { id, email } = await addUser("pin-legado", { passwordHash: await bcrypt.hash("123456", 4) });
        const bystander = await addUser("outro-jogador", { passwordHash: await bcrypt.hash("senha-forte-99", 4) });
        await conn().execute("INSERT INTO matches (userId, result, score) VALUES (?, 'lose', '7x12')", [id]);
        await db.creditPilas(id, 15, "teste PIN");

        const first = h.context("203.0.113.40");
        const login = await localAuthRouter.createCaller(first.ctx).login({ email, password: "123456" });
        expect(login).toMatchObject({ success: false, requiresPasswordUpgrade: true });
        expect(first.cookie).not.toHaveBeenCalled();

        const upgrade = h.context("203.0.113.41");
        await expect(localAuthRouter.createCaller(upgrade.ctx).resetPassword({
          resetToken: (login as { upgradeToken: string }).upgradeToken, newPassword: "senha-nova-do-peao",
        })).resolves.toMatchObject({ success: true });
        expect(upgrade.cookie).toHaveBeenCalledWith(COOKIE_NAME, expect.any(String), expect.any(Object));

        await expect(localAuthRouter.createCaller(h.context("203.0.113.42").ctx).login({ email, password: "senha-nova-do-peao" }))
          .resolves.toMatchObject({ success: true });
        await expect(localAuthRouter.createCaller(h.context("203.0.113.43").ctx).login({ email, password: "123456" }))
          .rejects.toMatchObject({ code: "UNAUTHORIZED" });
        // O link de troca é de uso único.
        await expect(localAuthRouter.createCaller(h.context("203.0.113.44").ctx).resetPassword({
          resetToken: (login as { upgradeToken: string }).upgradeToken, newPassword: "outra-senha-1234",
        })).rejects.toMatchObject({ code: "BAD_REQUEST" });

        expect((await user(id)).id).toBe(id);
        await expect(db.getPilasBalance(id)).resolves.toBe(15);
        expect(Number((await row<{ total: number }>("SELECT COUNT(*) AS total FROM matches WHERE userId = ?", [id])).total)).toBe(1);
        expect((await user(bystander.id)).sessionVersion).toBe(0);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("admin com PIN passa pela mesma troca e continua admin", async () => {
      const { id, email } = await addUser("admin-pin", { passwordHash: await bcrypt.hash("654321", 4), role: "admin" });
      const login = await localAuthRouter.createCaller(h.context("203.0.113.45").ctx).login({ email, password: "654321" });
      expect(login).toMatchObject({ requiresPasswordUpgrade: true });
      await localAuthRouter.createCaller(h.context("203.0.113.46").ctx).resetPassword({
        resetToken: (login as { upgradeToken: string }).upgradeToken, newPassword: "senha-de-admin-1",
      });
      expect((await user(id)).role).toBe("admin");
    });

    it("senha forte existente continua entrando, com o mesmo hash; conta só do Google continua sem senha", async () => {
      const strongHash = await bcrypt.hash("senha-forte-existente", 4);
      const { id, email } = await addUser("senha-forte", { passwordHash: strongHash });
      await expect(localAuthRouter.createCaller(h.context("203.0.113.47").ctx).login({ email, password: "senha-forte-existente" }))
        .resolves.toMatchObject({ success: true });
      expect((await user(id)).passwordHash).toBe(strongHash);
      const google = await addUser("google-sem-senha", { openId: `g-${TAG}-ss`, loginMethod: "google", googleLinked: true });
      await expect(localAuthRouter.createCaller(h.context("203.0.113.48").ctx).login({ email: google.email, password: "123456" }))
        .rejects.toMatchObject({ code: "UNAUTHORIZED" });
    });
  });

  // ─── P2-17-11 ──────────────────────────────────────────────────────────────

  describe("P2-17-11: fila persistente de nova senha", () => {
    it("o pedido é gravado antes da resposta, com ou sem conta, e termina com o e-mail apagado", async () => {
      vi.spyOn(console, "log").mockImplementation(() => undefined);
      const { email } = await addUser("fila-com-conta", { passwordHash: await bcrypt.hash("senha-antiga-1", 4) });
      const before = await row<{ id: number }>("SELECT COALESCE(MAX(id), 0) AS id FROM passwordResetJobs");
      const nobody = `ninguem-${TAG}@example.test`;
      h.trackEmail(nobody);
      const a = await localAuthRouter.createCaller(h.context("203.0.113.50").ctx).requestPasswordReset({ email });
      const b = await localAuthRouter.createCaller(h.context("203.0.113.51").ctx).requestPasswordReset({ email: nobody });
      expect(a).toEqual(b);
      const rows = await conn().query("SELECT id FROM passwordResetJobs WHERE id > ?", [before.id]);
      expect((rows[0] as unknown[]).length).toBe(2);
      await vi.waitFor(async () => {
        const [done] = await conn().query("SELECT status, email FROM passwordResetJobs WHERE id > ? ORDER BY id", [before.id]);
        expect(done).toEqual([{ status: "sent", email: null }, { status: "skipped", email: null }]);
      }, { timeout: 10_000 });
      h.restoreMocks();
    }, 15_000);

    it("pedido largado no meio (servidor caiu): volta quando o prazo acaba e sai uma vez, com o mesmo link", async () => {
      const { id, email } = await addUser("fila-retoma", { passwordHash: await bcrypt.hash("senha-antiga-1", 4) });
      await processPasswordResetJobs(); // esvazia o que outros testes deixaram
      const jobId = await db.enqueuePasswordResetJob(email);
      const crashed = await db.claimPasswordResetJob(60_000);
      expect(crashed?.id).toBe(jobId);
      // A instância que pegou o pedido morreu: ninguém mais pega enquanto o prazo vale.
      await expect(db.claimPasswordResetJob(60_000)).resolves.toBeNull();
      // A tentativa que caiu já tinha gravado o link (com a posse em dia) antes de cair.
      await db.issuePasswordResetForJob(crashed!, generation => sha256(passwordResetJobToken(crashed!, generation)), 60_000);
      await conn().execute("UPDATE passwordResetJobs SET lockedUntil = NOW(3) - INTERVAL 1 SECOND WHERE id = ?", [jobId]);

      const sent: { token: string; key: string }[] = [];
      const deps = {
        claim: db.claimPasswordResetJob, holds: db.holdsPasswordResetJob, finish: db.finishPasswordResetJob, retry: db.retryPasswordResetJob,
        issue: db.issuePasswordResetForJob,
        send: async (_to: string, _name: string, token: string, _first: boolean, key: string) => {
          sent.push({ token, key });
          return { ok: true as const, id: "r" };
        },
      };
      // A retomada reaproveita o link que a tentativa caída gravou.
      await expect(processPasswordResetJobs(deps)).resolves.toBe(1);
      expect(sent).toHaveLength(1);
      expect(sent[0].token).toBe(passwordResetJobToken(crashed!, 0));
      expect(sent[0].key).toBe(`password-reset-job-${jobId}-0`);
      const job = await row<{ status: string; email: string | null; attempts: number }>("SELECT status, email, attempts FROM passwordResetJobs WHERE id = ?", [jobId]);
      expect(job).toEqual({ status: "sent", email: null, attempts: 2 });
      const tokens = await row<{ total: number; open: number }>(
        "SELECT COUNT(*) AS total, SUM(used = 0) AS open FROM pinResetTokens WHERE userId = ?", [id]);
      expect([Number(tokens.total), Number(tokens.open)]).toEqual([1, 1]);
      // O link enviado funciona.
      await expect(db.resetLocalCredential(sha256(sent[0].token), await bcrypt.hash("senha-nova-1234", 4))).resolves.toMatchObject({ userId: id });
    });

    it("Resend fora: o pedido volta para a fila com nova tentativa marcada, e o prazo antigo do dono não vale mais", async () => {
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const { email } = await addUser("fila-falha", { passwordHash: await bcrypt.hash("senha-antiga-1", 4) });
      await processPasswordResetJobs();
      const jobId = await db.enqueuePasswordResetJob(email);
      const job = await db.claimPasswordResetJob(60_000);
      expect(job?.id).toBe(jobId);
      const outcome = await handlePasswordResetJob(job!, {
        claim: db.claimPasswordResetJob, holds: db.holdsPasswordResetJob, finish: db.finishPasswordResetJob, retry: db.retryPasswordResetJob,
        issue: db.issuePasswordResetForJob,
        send: async () => ({ ok: false, reason: "send_failed" }),
      });
      expect(outcome).toBe("retry");
      const stored = await row<{ status: string; email: string | null; waitMs: number }>(
        "SELECT status, email, TIMESTAMPDIFF(MICROSECOND, NOW(3), nextAttemptAt) DIV 1000 AS waitMs FROM passwordResetJobs WHERE id = ?", [jobId]);
      expect(stored.status).toBe("pending");
      expect(stored.email).toBe(email);
      expect(Number(stored.waitMs)).toBeGreaterThan(20_000);
      // Quem perdeu o pedido não consegue fechá-lo como enviado depois.
      await expect(db.finishPasswordResetJob(jobId, job!.attempts, "sent")).resolves.toBe(false);
      await conn().execute("UPDATE passwordResetJobs SET status = 'failed', email = NULL WHERE id = ?", [jobId]);
      h.restoreMocks();
    });

    it("várias instâncias pegando ao mesmo tempo: cada pedido sai para uma só", async () => {
      await processPasswordResetJobs();
      const ids = await Promise.all([0, 1, 2].map(i => db.enqueuePasswordResetJob(`concorrente-${i}-${TAG}@example.test`)));
      const claims = await Promise.all(Array.from({ length: 8 }, () => db.claimPasswordResetJob(60_000)));
      const claimed = claims.filter(Boolean).map(job => job!.id).sort((a, b) => a - b);
      expect(claimed).toEqual(ids.sort((a, b) => a - b));
      for (const job of claims.filter(Boolean)) await db.finishPasswordResetJob(job!.id, job!.attempts, "skipped");
    });
  });

  // ─── P2-17-03 / P3-17-13 ───────────────────────────────────────────────────

  describe("P2-17-03: devolução presa à janela, sem apagar reservas alheias", () => {
    it("devolver uma reserva de janela vencida não desconta a janela nova", async () => {
      const key = `it-${TAG}-janela-r3`;
      h.trackRawKey(key);
      const old = await db.consumeAuthRateLimit(key, 3, 60_000);
      await conn().execute("UPDATE authRateLimits SET resetAt = NOW(3) - INTERVAL 1 SECOND WHERE bucketKey = ?", [key]);
      await db.consumeAuthRateLimit(key, 3, 60_000);
      await db.consumeAuthRateLimit(key, 3, 60_000);
      await expect(db.releaseAuthRateLimit(key, old!.windowId)).resolves.toBe(false);
      expect(Number((await row<{ hits: number }>("SELECT hits FROM authRateLimits WHERE bucketKey = ?", [key])).hits)).toBe(2);
    });

    it("login certo no meio de senhas erradas de outros pedidos: as erradas continuam contando no banco", async () => {
      const { email } = await addUser("login-meio", { passwordHash: await bcrypt.hash("senha-certa-123", 4) });
      const limit = AUTH_RATE_LIMITS.loginFailuresPerEmail.limit;
      const attempts = await Promise.allSettled([
        ...Array.from({ length: limit - 1 }, (_, i) =>
          localAuthRouter.createCaller(h.context(`203.0.113.${60 + i}`).ctx).login({ email, password: "senha-errada-1" })),
        localAuthRouter.createCaller(h.context("203.0.113.70").ctx).login({ email, password: "senha-certa-123" }),
      ]);
      expect(attempts.at(-1)).toMatchObject({ status: "fulfilled" });
      const stored = await row<{ hits: number }>("SELECT hits FROM authRateLimits WHERE bucketKey = ?",
        [(await import("./authRateLimit")).rateLimitStoreKey("loginFailuresPerEmail", email)]);
      expect(Number(stored.hits)).toBe(limit - 1);
    });
  });
});
