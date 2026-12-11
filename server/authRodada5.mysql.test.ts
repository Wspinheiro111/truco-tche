/**
 * Rodada 5 da auditoria do PR 17, contra um MySQL local de verdade:
 * - P1-17-02: nenhuma operação que perdeu a autorização no meio do caminho sai com uma
 *   sessão nova (desvínculo contra sair de todos e contra nova senha; duas novas senhas
 *   ao mesmo tempo; versão do cookie igual à que a própria transação gravou);
 * - P2-17-11: posse dos pedidos da fila (duas instâncias, prazo vencido, worker antigo
 *   retomado);
 * - P2-17-12: um e-mail, uma conta (duas contas com o mesmo endereço, trocas e cadastros
 *   simultâneos com o mesmo endereço).
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco \
 *     pnpm vitest run --no-file-parallelism server/authRodada5.mysql.test.ts
 */
import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import bcrypt from "bcryptjs";
import { COOKIE_NAME } from "@shared/const";
import { ENV } from "./_core/env";
import { EMAIL_IN_USE_REDIRECT, registerOAuthRoutes } from "./_core/oauth";
import { encodeOAuthState, newOAuthNonce, OAUTH_STATE_COOKIE, signOAuthStateCookie } from "./_core/oauthState";
import { sdk } from "./_core/sdk";
import * as db from "./db";
import { localAuthRouter } from "./localAuth";
import {
  PASSWORD_RESET_JOB_LEASE_MS,
  handlePasswordResetJob,
  passwordResetJobIdempotencyKey,
  passwordResetJobToken,
  type PasswordResetJobDeps,
} from "./passwordResetJobs";
import { appRouter } from "./routers";
import { createAuthMysqlHarness, mysqlTestUrl } from "./authMysqlTestHarness";

const TAG = `r5-${Date.now()}`;
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const CALLBACK = "http://localhost:3000/api/oauth/callback";

describe.skipIf(!mysqlTestUrl)("Rodada 5: sessões, fila e e-mail (MySQL real)", () => {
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
    // Contas criadas pelo cadastro e pelo login externo (fora do addUser) também saem.
    const [rows] = await conn().query("SELECT id FROM users WHERE email LIKE ? OR openId LIKE ?", [`%${TAG}%`, `%${TAG}%`]);
    for (const { id } of rows as { id: number }[]) if (!h.state.userIds.includes(id)) h.state.userIds.push(id);
    await h.teardown();
  });

  async function user(id: number) {
    const found = await db.getUserById(id);
    if (!found) throw new Error(`jogador ${id} sumiu`);
    return found;
  }

  /** A sessão do cookie ainda vale? (mesma conferência dos pedidos HTTP) */
  async function cookieWorks(token: string | undefined) {
    if (!token) return false;
    return sdk.authenticateRequest({ headers: { cookie: `${COOKIE_NAME}=${token}` } } as never).then(() => true, () => false);
  }

  function issuedCookie(cookie: ReturnType<typeof vi.fn>) {
    return cookie.mock.calls.find(call => call[0] === COOKIE_NAME)?.[1] as string | undefined;
  }

  async function sessionVersionOf(token: string) {
    return (await sdk.verifySession(token))!.sessionVersion;
  }

  async function linkedGoogle(key: string) {
    const created = await addUser(key, { passwordHash: await bcrypt.hash("senha-do-dono-1", 4), emailVerifiedAt: new Date() });
    const u = await user(created.id);
    await expect(db.linkGoogleAccount(created.id, `g-${TAG}-${key}`.slice(0, 64), { openId: u.openId, email: created.email, sessionVersion: u.sessionVersion })).resolves.toBe("linked");
    return created;
  }

  // ─── P1-17-02 ──────────────────────────────────────────────────────────────

  describe("P1-17-02: operação que perdeu a autorização não sai com sessão nova", () => {
    it("desvínculo autorizado por uma sessão revogada antes da trava (sair de todos): recusado, nada muda, nenhum cookie", async () => {
      const { id } = await linkedGoogle("desv-sair");
      const before = await user(id);
      const { ctx, cookie } = h.context("203.0.113.10", before);
      // Outro aparelho sai de todos entre a conferência do cookie e a transação.
      const original = db.unlinkGoogleAccount;
      vi.spyOn(db, "unlinkGoogleAccount").mockImplementationOnce(async (userId, authorizedBy) => {
        await db.bumpSessionVersion(userId);
        return original(userId, authorizedBy);
      });
      await expect(appRouter.createCaller(ctx).auth.unlinkGoogle()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
      expect(vi.mocked(db.unlinkGoogleAccount)).toHaveBeenCalledTimes(1);
      expect(issuedCookie(cookie)).toBeUndefined();
      expect(cookie).not.toHaveBeenCalled();
      h.restoreMocks();
      expect(await user(id)).toMatchObject({ openId: before.openId, googleLinked: true, sessionVersion: before.sessionVersion + 1 });
    });

    it("desvínculo contra sair de todos, ao mesmo tempo: o cookie do desvínculo nunca sobrevive ao sair de todos", async () => {
      for (let round = 0; round < 10; round++) {
        const { id } = await linkedGoogle(`desv-corrida-${round}`);
        const authorizer = await user(id);
        const { ctx, cookie } = h.context(`203.0.113.${20 + round}`, authorizer);
        const [unlink] = await Promise.allSettled([
          appRouter.createCaller(ctx).auth.unlinkGoogle(),
          db.bumpSessionVersion(id),
        ]);
        const token = issuedCookie(cookie);
        if (unlink.status === "fulfilled") {
          // O desvínculo veio antes: o cookie dele tem exatamente a versão que ele gravou,
          // e o sair de todos, depois, a derrubou.
          expect(await sessionVersionOf(token!)).toBe(authorizer.sessionVersion + 1);
        } else {
          expect(token).toBeUndefined();
        }
        expect(await cookieWorks(token)).toBe(false);
      }
    });

    it("desvínculo contra nova senha, ao mesmo tempo: só um dos dois acontece, e o cookie que sai tem a versão que a própria operação gravou", async () => {
      for (let round = 0; round < 10; round++) {
        const { id } = await linkedGoogle(`desv-senha-${round}`);
        const resetToken = `${"e".repeat(56)}${String(round).padStart(8, "0")}`;
        await db.createPasswordResetToken(id, sha256(resetToken));
        const authorizer = await user(id);
        const unlinkCtx = h.context(`203.0.113.${40 + round}`, authorizer);
        const resetCtx = h.context(`203.0.113.${60 + round}`);
        const [unlink, reset] = await Promise.allSettled([
          appRouter.createCaller(unlinkCtx.ctx).auth.unlinkGoogle(),
          localAuthRouter.createCaller(resetCtx.ctx).resetPassword({ resetToken, newPassword: "senha-nova-1234" }),
        ]);
        expect(Number(unlink.status === "fulfilled") + Number(reset.status === "fulfilled")).toBe(1);
        const winner = issuedCookie(unlink.status === "fulfilled" ? unlinkCtx.cookie : resetCtx.cookie)!;
        const loser = issuedCookie(unlink.status === "fulfilled" ? resetCtx.cookie : unlinkCtx.cookie);
        expect(loser).toBeUndefined();
        expect(await sessionVersionOf(winner)).toBe(authorizer.sessionVersion + 1);
        expect((await user(id)).sessionVersion).toBe(authorizer.sessionVersion + 1);
        expect(await cookieWorks(winner)).toBe(true);
      }
    });

    it("nova senha seguida de sair de todos antes do cookie: o cookie leva a versão da troca e já nasce vencido", async () => {
      const { id } = await addUser("senha-sair", { passwordHash: await bcrypt.hash("senha-antiga-1", 4) });
      const resetToken = "f".repeat(64);
      await db.createPasswordResetToken(id, sha256(resetToken));
      const original = db.resetLocalCredential;
      vi.spyOn(db, "resetLocalCredential").mockImplementationOnce(async (tokenHash, passwordHash) => {
        const done = await original(tokenHash, passwordHash);
        await db.bumpSessionVersion(id); // sair de todos logo depois do commit da troca
        return done;
      });
      const { ctx, cookie } = h.context("203.0.113.90");
      await localAuthRouter.createCaller(ctx).resetPassword({ resetToken, newPassword: "senha-nova-1234" });
      const token = issuedCookie(cookie)!; // antes de restoreMocks, que também limpa as chamadas anotadas
      h.restoreMocks();
      expect(await sessionVersionOf(token)).toBe(1);
      expect((await user(id)).sessionVersion).toBe(2);
      expect(await cookieWorks(token)).toBe(false);
    });

    it("duas novas senhas ao mesmo tempo (dois links, dois aparelhos): no máximo um cookie vale, e cada cookie tem a versão da sua troca", async () => {
      for (let round = 0; round < 8; round++) {
        const { id } = await addUser(`senha-dupla-${round}`, { passwordHash: await bcrypt.hash("senha-antiga-1", 4) });
        const first = `${"a".repeat(56)}${String(round).padStart(8, "0")}`;
        await db.createPasswordResetToken(id, sha256(first));
        const results = await Promise.allSettled([0, 1].map(async device => {
          const { ctx, cookie } = h.context(`203.0.113.${100 + round * 2 + device}`);
          await localAuthRouter.createCaller(ctx).resetPassword({ resetToken: first, newPassword: `senha-nova-${device}-1234` });
          return issuedCookie(cookie)!;
        }));
        const cookies = results.filter((r): r is PromiseFulfilledResult<string> => r.status === "fulfilled").map(r => r.value);
        expect(cookies).toHaveLength(1); // o mesmo link só vale uma vez
        expect(await sessionVersionOf(cookies[0])).toBe(1);
        expect(await cookieWorks(cookies[0])).toBe(true);
      }
      // Dois links diferentes do mesmo jogador: o segundo emitido derruba o primeiro, e
      // quem troca por último é o único com sessão valendo.
      const { id } = await addUser("senha-dois-links", { passwordHash: await bcrypt.hash("senha-antiga-1", 4) });
      const a = "1".repeat(64);
      const b = "2".repeat(64);
      await db.createPasswordResetToken(id, sha256(a));
      await db.createPasswordResetToken(id, sha256(b));
      const issued: string[] = [];
      for (const [i, token] of [a, b].entries()) {
        const { ctx, cookie } = h.context(`203.0.113.${130 + i}`);
        await localAuthRouter.createCaller(ctx).resetPassword({ resetToken: token, newPassword: "senha-nova-1234" }).catch(() => undefined);
        const value = issuedCookie(cookie);
        if (value) issued.push(value);
      }
      const valid = await Promise.all(issued.map(cookieWorks));
      expect(valid.filter(Boolean).length).toBeLessThanOrEqual(1);
    });

    it("login externo depois de um vínculo: se a conta mudou entre o vínculo e a sessão, nenhuma sessão sai", async () => {
      const created = await addUser("vinculo-sync", { passwordHash: await bcrypt.hash("senha-do-dono-1", 4), emailVerifiedAt: new Date() });
      const googleOpenId = `g-${TAG}-vs`;
      await expect(db.syncOAuthUser({ openId: googleOpenId, name: "G", email: created.email, loginMethod: "google", expectedSessionVersion: 1 }))
        .rejects.toBeInstanceOf(db.StaleSessionError);
      const u = await user(created.id);
      await db.linkGoogleAccount(created.id, googleOpenId, { openId: u.openId, email: created.email, sessionVersion: u.sessionVersion });
      await db.bumpSessionVersion(created.id); // outra operação no meio
      await expect(db.syncOAuthUser({ openId: googleOpenId, name: "G", email: created.email, loginMethod: "google", expectedSessionVersion: 1 }))
        .rejects.toBeInstanceOf(db.StaleSessionError);
      await expect(db.syncOAuthUser({ openId: googleOpenId, name: "G", email: created.email, loginMethod: "google", expectedSessionVersion: 2 }))
        .resolves.toMatchObject({ id: created.id, sessionVersion: 2 });
    });
  });

  // ─── P2-17-11 ──────────────────────────────────────────────────────────────

  describe("P2-17-11: posse dos pedidos da fila", () => {
    const hashFor = (job: { id: number; createdAt: Date }) => (generation: number) => sha256(passwordResetJobToken(job, generation));

    function workerDeps(sent: { worker: string; key: string }[], worker: string, beforeSend?: () => Promise<void>): PasswordResetJobDeps {
      return {
        claim: db.claimPasswordResetJob,
        holds: db.holdsPasswordResetJob,
        finish: db.finishPasswordResetJob,
        retry: db.retryPasswordResetJob,
        issue: db.issuePasswordResetForJob,
        send: async (_to, _name, _token, _first, key) => {
          await beforeSend?.();
          sent.push({ worker, key });
          return { ok: true, id: `${worker}-${key}` };
        },
      };
    }

    async function expireLease(jobId: number) {
      await conn().execute("UPDATE passwordResetJobs SET lockedUntil = NOW(3) - INTERVAL 1 SECOND WHERE id = ?", [jobId]);
    }

    async function drain() {
      // Pedidos prontos de outras suítes saem antes (cada teste pega só os seus).
      while (await db.claimPasswordResetJob(60_000).then(job => job && db.finishPasswordResetJob(job.id, job.attempts, "skipped"))) { /* vazio */ }
    }

    it("worker atrasado, prazo vencido e pedido retomado por outra instância: o atrasado não gera link, não envia e não fecha", async () => {
      const { email } = await addUser("posse-atrasado", { passwordHash: await bcrypt.hash("senha-antiga-1", 4) });
      await drain();
      const jobId = await db.enqueuePasswordResetJob(email);
      const late = (await db.claimPasswordResetJob(60_000))!;
      expect(late.id).toBe(jobId);
      await expireLease(jobId);
      const fresh = (await db.claimPasswordResetJob(60_000))!;
      expect(fresh).toMatchObject({ id: jobId, attempts: late.attempts + 1 });

      // O atrasado acorda: nada de link, nada de envio, e o pedido continua com quem retomou.
      await expect(db.issuePasswordResetForJob(late, hashFor(late), PASSWORD_RESET_JOB_LEASE_MS)).resolves.toEqual({ outcome: "lost" });
      const sent: { worker: string; key: string }[] = [];
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      await expect(handlePasswordResetJob(late, workerDeps(sent, "atrasado"))).resolves.toBe("lost");
      expect(sent).toEqual([]);
      expect(Number((await row<{ total: number }>("SELECT COUNT(*) AS total FROM pinResetTokens WHERE jobId = ?", [jobId])).total)).toBe(0);

      await expect(handlePasswordResetJob(fresh, workerDeps(sent, "novo"))).resolves.toBe("sent");
      expect(sent).toEqual([{ worker: "novo", key: passwordResetJobIdempotencyKey(jobId, 0) }]);
      expect(await row("SELECT status, attempts FROM passwordResetJobs WHERE id = ?", [jobId])).toEqual({ status: "sent", attempts: 2 });
      h.restoreMocks();
    });

    it("prazo vencido sem ninguém retomar: o worker também não gera link (precisa pegar de novo)", async () => {
      const { email } = await addUser("posse-vencida", { passwordHash: await bcrypt.hash("senha-antiga-1", 4) });
      await drain();
      const jobId = await db.enqueuePasswordResetJob(email);
      const job = (await db.claimPasswordResetJob(60_000))!;
      await expireLease(jobId);
      await expect(db.issuePasswordResetForJob(job, hashFor(job), PASSWORD_RESET_JOB_LEASE_MS)).resolves.toEqual({ outcome: "lost" });
      await expect(db.holdsPasswordResetJob(jobId, job.attempts)).resolves.toBe(false);
      // Ao pegar de novo, o pedido segue normalmente.
      const again = (await db.claimPasswordResetJob(60_000))!;
      const sent: { worker: string; key: string }[] = [];
      await expect(handlePasswordResetJob(again, workerDeps(sent, "de-novo"))).resolves.toBe("sent");
      expect(sent).toHaveLength(1);
    });

    it("perda da posse entre o link e o envio: quem perdeu não envia; quem retomou envia o mesmo link uma vez", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const { email } = await addUser("posse-envio", { passwordHash: await bcrypt.hash("senha-antiga-1", 4) });
      await drain();
      const jobId = await db.enqueuePasswordResetJob(email);
      const first = (await db.claimPasswordResetJob(60_000))!;
      const sent: { worker: string; key: string }[] = [];
      let second: db.PasswordResetJob | null = null;
      // O primeiro gera o link e trava (pausa longa) antes do envio; o prazo vence e outra instância retoma.
      const deps = workerDeps(sent, "primeiro");
      deps.holds = async (id, attempts) => {
        await expireLease(id);
        second = await db.claimPasswordResetJob(60_000);
        return db.holdsPasswordResetJob(id, attempts);
      };
      await expect(handlePasswordResetJob(first, deps)).resolves.toBe("lost");
      expect(sent).toEqual([]);
      expect(second).toMatchObject({ id: jobId, attempts: first.attempts + 1 });
      await expect(handlePasswordResetJob(second!, workerDeps(sent, "segundo"))).resolves.toBe("sent");
      expect(sent).toEqual([{ worker: "segundo", key: passwordResetJobIdempotencyKey(jobId, 0) }]);
      const tokens = await row<{ total: number }>("SELECT COUNT(*) AS total FROM pinResetTokens WHERE jobId = ?", [jobId]);
      expect(Number(tokens.total)).toBe(1); // a retomada reaproveitou o link (mesma geração, mesma chave)
      h.restoreMocks();
    });

    it("perda da posse depois do envio: o fim não vale para quem perdeu", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const { email } = await addUser("posse-fim", { passwordHash: await bcrypt.hash("senha-antiga-1", 4) });
      await drain();
      const jobId = await db.enqueuePasswordResetJob(email);
      const first = (await db.claimPasswordResetJob(60_000))!;
      const sent: { worker: string; key: string }[] = [];
      const outcome = await handlePasswordResetJob(first, workerDeps(sent, "primeiro", async () => {
        await expireLease(jobId);
        await db.claimPasswordResetJob(60_000);
      }));
      expect(outcome).toBe("lost");
      expect(await row("SELECT status, attempts FROM passwordResetJobs WHERE id = ?", [jobId])).toEqual({ status: "processing", attempts: 2 });
      h.restoreMocks();
    });

    it("duas instâncias processando a fila ao mesmo tempo, com prazos vencendo no meio: cada pedido sai uma vez, com um link só", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      await drain();
      const ids: number[] = [];
      for (let i = 0; i < 12; i++) {
        const { email } = await addUser(`posse-duas-${i}`, { passwordHash: await bcrypt.hash("senha-antiga-1", 4) });
        ids.push(await db.enqueuePasswordResetJob(email));
      }
      const sent: { worker: string; key: string }[] = [];
      let pauses = 0;
      const instance = async (name: string) => {
        const deps = workerDeps(sent, name, async () => {
          // De vez em quando, uma instância "trava" no envio e o prazo do pedido vence.
          if (++pauses % 4 === 0) {
            const [rows] = await conn().query("SELECT id FROM passwordResetJobs WHERE status = 'processing' AND id IN (?)", [ids]);
            for (const { id } of rows as { id: number }[]) await expireLease(id);
          }
        });
        for (;;) {
          const job = await db.claimPasswordResetJob(60_000);
          if (!job) {
            const [left] = await conn().query("SELECT COUNT(*) AS n FROM passwordResetJobs WHERE status IN ('pending', 'processing') AND id IN (?)", [ids]);
            if (Number((left as { n: number }[])[0].n) === 0) return;
            await new Promise(resolve => setTimeout(resolve, 20));
            continue;
          }
          await handlePasswordResetJob(job, deps);
        }
      };
      await Promise.all([instance("A"), instance("B")]);
      const [jobs] = await conn().query("SELECT id, status FROM passwordResetJobs WHERE id IN (?)", [ids]);
      expect((jobs as { status: string }[]).every(job => job.status === "sent")).toBe(true);
      // Um link (geração 0) por pedido, e cada chave de idempotência enviada é a da geração 0
      // do próprio pedido: um envio repetido teria a mesma chave e o Resend o descartaria.
      const [tokens] = await conn().query("SELECT jobId, COUNT(*) AS n FROM pinResetTokens WHERE jobId IN (?) GROUP BY jobId", [ids]);
      expect((tokens as { n: number }[]).map(t => Number(t.n))).toEqual(ids.map(() => 1));
      expect(new Set(sent.map(item => item.key))).toEqual(new Set(ids.map(id => passwordResetJobIdempotencyKey(id, 0))));
      h.restoreMocks();
    });

    // Achado ao rodar a suíte no SHA final: o teste acima travava de vez em quando por 60 s.
    // Duas instâncias gerando links de contas diferentes ao mesmo tempo davam impasse no
    // MySQL (ER_LOCK_DEADLOCK), e o pedido perdedor ia para a fila de novo com espera.
    it("duas instâncias gerando links de contas diferentes ao mesmo tempo não dão impasse", async () => {
      await drain();
      const failures: string[] = [];
      for (let round = 0; round < 15; round++) {
        for (let i = 0; i < 2; i++) {
          const { email } = await addUser(`impasse-fila-${round}-${i}`, { passwordHash: await bcrypt.hash("senha-antiga-1", 4) });
          await db.enqueuePasswordResetJob(email);
        }
        const jobs = [(await db.claimPasswordResetJob(60_000))!, (await db.claimPasswordResetJob(60_000))!];
        const results = await Promise.allSettled(jobs.map(job =>
          db.issuePasswordResetForJob(job, generation => sha256(`${TAG}-${job.id}-${generation}`), 60_000)));
        for (const result of results) {
          if (result.status === "rejected") failures.push(String((result.reason as { cause?: { code?: string } })?.cause?.code ?? result.reason));
          else if (result.value.outcome !== "send") failures.push(result.value.outcome);
        }
        for (const job of jobs) await db.finishPasswordResetJob(job.id, job.attempts, "sent");
      }
      expect(failures).toEqual([]);
    });
  });

  // ─── P2-17-12 ──────────────────────────────────────────────────────────────

  describe("P2-17-12: um e-mail, uma conta", () => {
    async function duplicatePair(key: string) {
      const a = await addUser(`${key}-a`, { passwordHash: await bcrypt.hash("senha-da-conta-a", 4) });
      const b = await addUser(`${key}-b`, { openId: `g-${TAG}-${key}`, loginMethod: "google", googleLinked: true, passwordHash: await bcrypt.hash("senha-da-conta-b", 4) });
      // Duplicidade antiga: as duas contas com o mesmo endereço (só dá para criar direto no banco).
      await conn().execute("UPDATE users SET email = ? WHERE id = ?", [a.email, b.id]);
      return { a, b, email: a.email };
    }

    it("duas contas com o mesmo e-mail: login e recuperação recusam, e nenhuma conta é alterada", async () => {
      const { a, b, email } = await duplicatePair("dup");
      const before = [await user(a.id), await user(b.id)];
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      await expect(db.getUserByEmail(email)).resolves.toBeUndefined();
      for (const password of ["senha-da-conta-a", "senha-da-conta-b"]) {
        await expect(localAuthRouter.createCaller(h.context("203.0.113.140").ctx).login({ email, password }))
          .rejects.toMatchObject({ code: "UNAUTHORIZED" });
      }
      // Recuperação: o pedido termina sem link e sem e-mail.
      const jobId = await db.enqueuePasswordResetJob(email);
      await conn().execute("UPDATE passwordResetJobs SET status = 'processing', attempts = 1, lockedUntil = NOW(3) + INTERVAL 1 MINUTE WHERE id = ?", [jobId]);
      const job = { id: jobId, email, attempts: 1, createdAt: new Date() };
      await expect(db.issuePasswordResetForJob(job, hashForJob(job), 60_000)).resolves.toEqual({ outcome: "skip", reason: "ambiguous_email" });
      expect(Number((await row<{ total: number }>("SELECT COUNT(*) AS total FROM pinResetTokens WHERE userId IN (?, ?)", [a.id, b.id])).total)).toBe(0);
      // Cadastro novo com o mesmo e-mail também não sai.
      await expect(localAuthRouter.createCaller(h.context("203.0.113.141").ctx).register({ name: "Terceiro", email, password: "senha-terceira-1" }))
        .rejects.toMatchObject({ code: "CONFLICT" });
      expect([await user(a.id), await user(b.id)]).toEqual(before);
      h.restoreMocks();
    });

    it("login externo com o e-mail de outra conta: não cria, não troca, não abre sessão", async () => {
      const owner = await addUser("dono-email", { passwordHash: await bcrypt.hash("senha-do-dono-1", 4) });
      const other = await addUser("outro-google", { openId: `g-${TAG}-og`, loginMethod: "google", googleLinked: true });
      const before = [await user(owner.id), await user(other.id)];
      // Conta nova pelo Google (ou por outro provedor) com o e-mail de uma conta que já existe e não é local.
      await conn().execute("UPDATE users SET loginMethod = 'google', googleLinked = 1, openId = ? WHERE id = ?", [`g-${TAG}-dono`, owner.id]);
      const ownerBefore = await user(owner.id);
      await expect(db.syncOAuthUser({ openId: `apple-${TAG}`, name: "A", email: owner.email, loginMethod: "apple" })).rejects.toBeInstanceOf(db.EmailInUseError);
      // A conta Google existente que passa a informar o e-mail da outra: a troca não acontece.
      await expect(db.syncOAuthUser({ openId: `g-${TAG}-og`, name: "G", email: owner.email, loginMethod: "google" })).rejects.toBeInstanceOf(db.EmailInUseError);
      expect(await user(owner.id)).toEqual(ownerBefore);
      expect(await user(other.id)).toEqual(before[1]);
      expect(Number((await row<{ total: number }>("SELECT COUNT(*) AS total FROM users WHERE openId = ?", [`apple-${TAG}`])).total)).toBe(0);

      // Pelo callback: volta para o aviso, sem cookie de sessão.
      const n = newOAuthNonce();
      vi.spyOn(sdk, "exchangeCodeForToken").mockResolvedValue({ accessToken: "t" } as never);
      vi.spyOn(sdk, "getUserInfo").mockResolvedValue({ openId: `apple-${TAG}-cb`, email: owner.email, name: "A", loginMethod: "apple", platform: "apple" } as never);
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const response = await fetch(`${base}/api/oauth/callback?code=c&state=${encodeURIComponent(encodeOAuthState(CALLBACK, n))}`, {
        redirect: "manual",
        headers: { cookie: `${OAUTH_STATE_COOKIE}=${await signOAuthStateCookie(n)}` },
      });
      h.trackRawKey(`once:${sha256(`oauth-state:${n}`)}`);
      h.restoreMocks();
      expect(response.headers.get("location")).toBe(EMAIL_IN_USE_REDIRECT);
      expect(response.headers.getSetCookie().some(value => value.startsWith(`${COOKIE_NAME}=`) && !value.includes("Max-Age=0") && !/Expires=Thu, 01 Jan 1970/.test(value))).toBe(false);
    });

    it("duas contas trocando para o mesmo e-mail ao mesmo tempo: só uma fica com ele", async () => {
      for (let round = 0; round < 10; round++) {
        const a = await addUser(`troca-a-${round}`, { openId: `ga-${TAG}-${round}`, loginMethod: "google", googleLinked: true });
        const b = await addUser(`troca-b-${round}`, { openId: `gb-${TAG}-${round}`, loginMethod: "google", googleLinked: true });
        const target = `alvo-${round}-${TAG}@example.test`;
        h.trackEmail(target);
        const results = await Promise.allSettled([
          db.syncOAuthUser({ openId: `ga-${TAG}-${round}`, name: "A", email: target, loginMethod: "google" }),
          db.syncOAuthUser({ openId: `gb-${TAG}-${round}`, name: "B", email: target, loginMethod: "google" }),
        ]);
        expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
        const refused = results.find((r): r is PromiseRejectedResult => r.status === "rejected")!;
        expect(refused.reason).toBeInstanceOf(db.EmailInUseError);
        expect(Number((await row<{ total: number }>("SELECT COUNT(*) AS total FROM users WHERE email = ?", [target])).total)).toBe(1);
        const loser = results[0].status === "rejected" ? a : b;
        expect((await user(loser.id)).email).toBe(loser.email); // a conta recusada ficou como estava
      }
    });

    it("cadastro local e conta nova do login externo com o mesmo e-mail, ao mesmo tempo: só uma conta é criada", async () => {
      const hash = await bcrypt.hash("senha-local-1234", 4);
      for (let round = 0; round < 10; round++) {
        const email = `corrida-${round}-${TAG}@example.test`;
        h.trackEmail(email);
        const results = await Promise.allSettled([
          db.createLocalUser({ name: "Local", email, passwordHash: hash }),
          db.syncOAuthUser({ openId: `gn-${TAG}-${round}`, name: "Google", email, loginMethod: "google" }),
        ]);
        expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
        expect((results.find((r): r is PromiseRejectedResult => r.status === "rejected")!).reason).toBeInstanceOf(db.EmailInUseError);
        expect(Number((await row<{ total: number }>("SELECT COUNT(*) AS total FROM users WHERE email = ?", [email])).total)).toBe(1);
      }
    });

    it("cadastro devolve a conta criada pela própria transação (versão 0), e o cookie vale", async () => {
      const email = `cadastro-${TAG}@example.test`;
      h.trackEmail(email);
      const { ctx, cookie } = h.context("203.0.113.150");
      await localAuthRouter.createCaller(ctx).register({ name: "Novo", email, password: "senha-nova-1234" });
      const token = issuedCookie(cookie)!;
      expect(await sessionVersionOf(token)).toBe(0);
      expect(await cookieWorks(token)).toBe(true);
    });
  });

  function hashForJob(job: { id: number; createdAt: Date }) {
    return (generation: number) => sha256(passwordResetJobToken(job, generation));
  }
});
