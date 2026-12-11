/**
 * Rodada 6 da auditoria do PR 17, contra um MySQL local de verdade:
 * - P1-17-02: validar um cookie nunca cria nem recria conta. O último acesso é gravado
 *   pelo id, com a identidade e a versão conferidas; corridas com vínculo e desvínculo do
 *   Google não recriam o openId antigo nem fazem um cookie revogado voltar a valer;
 * - P2-17-11: fim e nova tentativa de um pedido da fila só com o prazo correndo, mesmo
 *   que ninguém tenha retomado; a tentativa concedida é lida na mesma transação da troca;
 *   os outros caminhos que geram links (nova senha pedida na tela e troca do PIN) com
 *   contas diferentes ao mesmo tempo.
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco \
 *     pnpm vitest run --no-file-parallelism server/authRodada6.mysql.test.ts
 */
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import bcrypt from "bcryptjs";
import { COOKIE_NAME } from "@shared/const";
import { ENV } from "./_core/env";
import { sdk } from "./_core/sdk";
import * as db from "./db";
import { handlePasswordResetJob, type PasswordResetJobDeps } from "./passwordResetJobs";
import { createAuthMysqlHarness, mysqlTestUrl } from "./authMysqlTestHarness";

const TAG = `r6-${Date.now()}`;
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

describe.skipIf(!mysqlTestUrl)("Rodada 6: sessão no SDK e posse da fila (MySQL real)", () => {
  const h = createAuthMysqlHarness(TAG);
  const { addUser, row } = h;
  const conn = () => h.state.conn;
  const savedAppId = ENV.appId;

  beforeAll(async () => {
    await h.setup();
    ENV.appId = "truco-meu-galo-teste";
  });

  afterAll(async () => {
    ENV.appId = savedAppId;
    // Uma conta recriada por engano (o defeito que estes testes procuram) também sai.
    const [rows] = await conn().query("SELECT id FROM users WHERE email LIKE ? OR openId LIKE ?", [`%${TAG}%`, `%${TAG}%`]);
    for (const { id } of rows as { id: number }[]) if (!h.state.userIds.includes(id)) h.state.userIds.push(id);
    await h.teardown();
  });

  async function user(id: number) {
    const found = await db.getUserById(id);
    if (!found) throw new Error(`jogador ${id} sumiu`);
    return found;
  }

  async function cookieOf(id: number) {
    const u = await user(id);
    return `${COOKIE_NAME}=${await sdk.createSessionToken(u.openId, { name: u.name ?? "", sessionVersion: u.sessionVersion })}`;
  }

  const authenticate = (cookie: string) => sdk.authenticateRequest({ headers: { cookie } } as never);
  const works = (cookie: string) => authenticate(cookie).then(() => true, () => false);

  async function rowsWithOpenId(openId: string) {
    const found = await row<{ n: number }>("SELECT COUNT(*) AS n FROM users WHERE openId = ?", [openId]);
    return Number(found.n);
  }

  const googleId = (key: string) => `g-${TAG}-${key}`.slice(0, 64);

  async function link(id: number, key: string) {
    const u = await user(id);
    return db.linkGoogleAccount(id, googleId(key), { openId: u.openId, email: u.email!, sessionVersion: u.sessionVersion });
  }

  async function localAccount(key: string) {
    return addUser(key, { passwordHash: await bcrypt.hash("senha-do-dono-1", 4), emailVerifiedAt: new Date() });
  }

  // ─── P1-17-02 ──────────────────────────────────────────────────────────────

  describe("P1-17-02: validar a sessão não recria contas", () => {
    it("sessão válida: autentica e grava o último acesso pelo id, sem criar linha", async () => {
      const { id } = await localAccount("valida");
      const cookie = await cookieOf(id);
      await conn().execute("UPDATE users SET lastSignedIn = '2020-01-01 00:00:00' WHERE id = ?", [id]);
      const before = await row<{ n: number }>("SELECT COUNT(*) AS n FROM users");
      await expect(authenticate(cookie)).resolves.toMatchObject({ id });
      expect((await user(id)).lastSignedIn.getFullYear()).toBeGreaterThan(2020);
      expect(await row("SELECT COUNT(*) AS n FROM users")).toEqual(before);
    });

    it("vínculo entre a leitura da conta e o último acesso: o openId local antigo não é recriado e o cookie não passa", async () => {
      const { id } = await localAccount("vinc-meio");
      const old = await user(id);
      const cookie = await cookieOf(id);
      const original = db.getUserByOpenId;
      vi.spyOn(db, "getUserByOpenId").mockImplementationOnce(async openId => {
        const found = await original(openId);
        await expect(link(id, "vinc-meio")).resolves.toBe("linked");
        return found;
      });
      await expect(authenticate(cookie)).rejects.toThrow(/Session revoked/);
      h.restoreMocks();
      expect(await rowsWithOpenId(old.openId)).toBe(0);
      expect(await user(id)).toMatchObject({ openId: googleId("vinc-meio"), sessionVersion: old.sessionVersion + 1 });
      expect(await works(cookie)).toBe(false);
    });

    it("desvínculo entre a leitura da conta e o último acesso: o openId do Google não é recriado e o cookie não passa", async () => {
      const { id } = await localAccount("desv-meio");
      await link(id, "desv-meio");
      const linked = await user(id);
      const googleCookie = await cookieOf(id);
      const original = db.getUserByOpenId;
      vi.spyOn(db, "getUserByOpenId").mockImplementationOnce(async openId => {
        const found = await original(openId);
        await expect(db.unlinkGoogleAccount(id, { openId: linked.openId, sessionVersion: linked.sessionVersion })).resolves.toMatchObject({ outcome: "unlinked" });
        return found;
      });
      await expect(authenticate(googleCookie)).rejects.toThrow(/Session revoked/);
      h.restoreMocks();
      expect(await rowsWithOpenId(googleId("desv-meio"))).toBe(0);
      expect((await user(id)).openId).toMatch(/^local:/);
      expect(await works(googleCookie)).toBe(false);
    });

    it("cookie de uma identidade que não existe mais (Google depois do desvínculo): recusado, sem perguntar ao login externo e sem criar conta", async () => {
      const { id } = await localAccount("sem-linha");
      await link(id, "sem-linha");
      const linked = await user(id);
      const googleCookie = await cookieOf(id);
      await db.unlinkGoogleAccount(id, { openId: linked.openId, sessionVersion: linked.sessionVersion });
      const external = vi.spyOn(sdk, "getUserInfoWithJwt").mockResolvedValue({
        openId: googleId("sem-linha"), name: "Fantasma", email: `fantasma-${TAG}@example.test`, loginMethod: "google",
      } as never);
      await expect(authenticate(googleCookie)).rejects.toThrow(/User not found/);
      expect(external).not.toHaveBeenCalled();
      h.restoreMocks();
      expect(await rowsWithOpenId(googleId("sem-linha"))).toBe(0);
    });

    it("pedidos HTTP com o cookie antigo ao mesmo tempo que o vínculo: nenhum openId antigo recriado, nenhum cookie revogado volta", async () => {
      for (let round = 0; round < 10; round++) {
        const { id } = await localAccount(`vinc-corrida-${round}`);
        const old = await user(id);
        const cookie = await cookieOf(id);
        await Promise.allSettled([
          ...Array.from({ length: 4 }, () => authenticate(cookie)),
          link(id, `vinc-corrida-${round}`),
          ...Array.from({ length: 4 }, () => authenticate(cookie)),
        ]);
        expect(await rowsWithOpenId(old.openId)).toBe(0);
        expect((await user(id)).openId).toBe(googleId(`vinc-corrida-${round}`));
        expect(await works(cookie)).toBe(false);
      }
    });

    it("pedidos HTTP com o cookie do Google ao mesmo tempo que o desvínculo: o Google não volta e o cookie dele não vale", async () => {
      for (let round = 0; round < 10; round++) {
        const { id } = await localAccount(`desv-corrida-${round}`);
        await link(id, `desv-corrida-${round}`);
        const linked = await user(id);
        const googleCookie = await cookieOf(id);
        await Promise.allSettled([
          ...Array.from({ length: 4 }, () => authenticate(googleCookie)),
          db.unlinkGoogleAccount(id, { openId: linked.openId, sessionVersion: linked.sessionVersion }),
          ...Array.from({ length: 4 }, () => authenticate(googleCookie)),
        ]);
        expect(await rowsWithOpenId(googleId(`desv-corrida-${round}`))).toBe(0);
        expect((await user(id)).openId).toMatch(/^local:/);
        expect(await works(googleCookie)).toBe(false);
      }
    });

    it("sair de todos no meio da validação: o cookie que estava sendo validado não passa", async () => {
      const { id } = await localAccount("sair-meio");
      const cookie = await cookieOf(id);
      const original = db.getUserByOpenId;
      vi.spyOn(db, "getUserByOpenId").mockImplementationOnce(async openId => {
        const found = await original(openId);
        await db.bumpSessionVersion(id);
        return found;
      });
      await expect(authenticate(cookie)).rejects.toThrow(/Session revoked/);
      h.restoreMocks();
      expect(await works(cookie)).toBe(false);
      await expect(authenticate(await cookieOf(id))).resolves.toMatchObject({ id });
    });
  });

  // ─── P2-17-11 ──────────────────────────────────────────────────────────────

  describe("P2-17-11: posse da fila em todas as etapas", () => {
    async function drain() {
      while (await db.claimPasswordResetJob(60_000).then(job => job && db.finishPasswordResetJob(job.id, job.attempts, "skipped"))) { /* vazio */ }
    }

    async function expireLease(jobId: number) {
      await conn().execute("UPDATE passwordResetJobs SET lockedUntil = NOW(3) - INTERVAL 1 SECOND WHERE id = ?", [jobId]);
    }

    async function claimedJob(key: string) {
      const { email } = await localAccount(key);
      await drain();
      const jobId = await db.enqueuePasswordResetJob(email);
      const job = (await db.claimPasswordResetJob(60_000))!;
      expect(job).toMatchObject({ id: jobId, attempts: 1 });
      return job;
    }

    it("prazo vencido antes do fim, sem ninguém retomar: o worker não fecha o pedido", async () => {
      const job = await claimedJob("fim-vencido");
      await expireLease(job.id);
      await expect(db.finishPasswordResetJob(job.id, job.attempts, "sent")).resolves.toBe(false);
      expect(await row("SELECT status, attempts, email IS NOT NULL AS hasEmail FROM passwordResetJobs WHERE id = ?", [job.id]))
        .toEqual({ status: "processing", attempts: 1, hasEmail: 1 });
      // O pedido continua disponível: quem o pegar agora termina.
      const again = (await db.claimPasswordResetJob(60_000))!;
      expect(again).toMatchObject({ id: job.id, attempts: 2 });
      await expect(db.finishPasswordResetJob(again.id, again.attempts, "sent")).resolves.toBe(true);
    });

    it("prazo vencido antes da nova tentativa, sem ninguém retomar: o worker não remarca o pedido", async () => {
      const job = await claimedJob("retry-vencido");
      await expireLease(job.id);
      await expect(db.retryPasswordResetJob(job.id, job.attempts, 60_000)).resolves.toBe(false);
      expect(await row("SELECT status, attempts FROM passwordResetJobs WHERE id = ?", [job.id])).toEqual({ status: "processing", attempts: 1 });
      const again = (await db.claimPasswordResetJob(60_000))!;
      expect(again).toMatchObject({ id: job.id, attempts: 2 });
      await db.finishPasswordResetJob(again.id, again.attempts, "skipped");
    });

    it("prazo vence durante o envio: o worker não fecha, e quem retoma envia o mesmo link (mesma chave)", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const job = await claimedJob("envio-vencido");
      const keys: string[] = [];
      const deps = (onSend?: () => Promise<void>): PasswordResetJobDeps => ({
        claim: db.claimPasswordResetJob,
        holds: db.holdsPasswordResetJob,
        finish: db.finishPasswordResetJob,
        retry: db.retryPasswordResetJob,
        issue: db.issuePasswordResetForJob,
        send: async (_to, _name, _token, _first, key) => { await onSend?.(); keys.push(key); return { ok: true, id: key }; },
      });
      await expect(handlePasswordResetJob(job, deps(() => expireLease(job.id)))).resolves.toBe("lost");
      const again = (await db.claimPasswordResetJob(60_000))!;
      await expect(handlePasswordResetJob(again, deps())).resolves.toBe("sent");
      expect(new Set(keys).size).toBe(1);
      expect(Number((await row<{ n: number }>("SELECT COUNT(*) AS n FROM pinResetTokens WHERE jobId = ?", [job.id])).n)).toBe(1);
      h.restoreMocks();
    });

    it("falha no envio com o prazo vencido: não remarca; o pedido volta a ficar disponível sem espera", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const job = await claimedJob("falha-vencido");
      const outcome = await handlePasswordResetJob(job, {
        claim: db.claimPasswordResetJob,
        holds: db.holdsPasswordResetJob,
        finish: db.finishPasswordResetJob,
        retry: db.retryPasswordResetJob,
        issue: db.issuePasswordResetForJob,
        send: async () => { await expireLease(job.id); return { ok: false, error: "fora do ar" } as never; },
      });
      expect(outcome).toBe("lost");
      expect(await db.claimPasswordResetJob(60_000)).toMatchObject({ id: job.id, attempts: 2 });
      h.restoreMocks();
      await drain();
      const left = await row<{ status: string }>("SELECT status FROM passwordResetJobs WHERE id = ?", [job.id]);
      if (left.status === "processing") await conn().execute("UPDATE passwordResetJobs SET status = 'skipped', email = NULL WHERE id = ?", [job.id]);
    });

    it("muitas instâncias pegando ao mesmo tempo: cada tentativa concedida é única e é a gravada no banco", async () => {
      await drain();
      const ids: number[] = [];
      for (let i = 0; i < 10; i++) ids.push(await db.enqueuePasswordResetJob((await localAccount(`pega-${i}`)).email));
      const claimed = (await Promise.all(Array.from({ length: 16 }, () => db.claimPasswordResetJob(60_000)))).filter(Boolean) as db.PasswordResetJob[];
      const mine = claimed.filter(job => ids.includes(job.id));
      expect(new Set(mine.map(job => job.id)).size).toBe(mine.length);
      for (const job of mine) {
        expect(await row("SELECT status, attempts FROM passwordResetJobs WHERE id = ?", [job.id])).toEqual({ status: "processing", attempts: job.attempts });
        await expect(db.finishPasswordResetJob(job.id, job.attempts, "skipped")).resolves.toBe(true);
      }
      await drain();
    });

    it("nova senha pedida na tela, contas diferentes ao mesmo tempo: sem impasse", async () => {
      const failures: string[] = [];
      for (let round = 0; round < 15; round++) {
        const a = await localAccount(`tela-${round}-a`);
        const b = await localAccount(`tela-${round}-b`);
        const results = await Promise.allSettled([a, b].map(({ id }) => db.createPasswordResetToken(id, sha256(`${TAG}-tela-${round}-${id}`))));
        for (const result of results) {
          if (result.status === "rejected") failures.push(String((result.reason as { cause?: { code?: string } })?.cause?.code ?? result.reason));
        }
      }
      expect(failures).toEqual([]);
    });

    it("troca do PIN, contas diferentes ao mesmo tempo: sem impasse", async () => {
      const failures: string[] = [];
      for (let round = 0; round < 15; round++) {
        const a = await localAccount(`pin-${round}-a`);
        const b = await localAccount(`pin-${round}-b`);
        const results = await Promise.allSettled([a, b].map(async ({ id }) => {
          const u = await user(id);
          return db.createPinUpgradeToken(id, sha256(`${TAG}-pin-${round}-${id}`), { passwordHash: u.passwordHash!, sessionVersion: u.sessionVersion });
        }));
        for (const result of results) {
          if (result.status === "rejected") failures.push(String((result.reason as { cause?: { code?: string } })?.cause?.code ?? result.reason));
          else if (result.value !== true) failures.push("não emitiu");
        }
      }
      expect(failures).toEqual([]);
    });
  });
});
