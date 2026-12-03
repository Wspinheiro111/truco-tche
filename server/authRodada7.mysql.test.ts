/**
 * Rodada 7 da auditoria do PR 17 (P3-17-19), contra um MySQL local de verdade: o login
 * com o PIN antigo (que emite o link da troca do PIN) e a nova senha pelo link do e-mail.
 *
 * Política (decisão do Will, 2026-12-02): o link do e-mail tem prioridade. Emitir o link da
 * troca do PIN não derruba o link do e-mail; usar qualquer um dos dois derruba o outro; e
 * nenhuma credencial substituída volta a gerar link válido.
 *
 * Cada ordem é montada passo a passo, sem depender de quem chega primeiro. Duas delas
 * encaixam um pedido inteiro no meio do outro, no ponto exato em que a disputa acontece
 * (entre conferir e gravar): o login com o PIN no meio da nova senha, e a nova senha no
 * meio do login com o PIN. A corrida dos dois pedidos ao mesmo tempo roda R7_ROUNDS vezes
 * (padrão 40), com a largada de um e de outro adiantada em passos diferentes.
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco \
 *     pnpm vitest run --no-file-parallelism server/authRodada7.mysql.test.ts
 */
import { createHash } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import bcrypt from "bcryptjs";
import * as db from "./db";
import { localAuthRouter } from "./localAuth";
import { passwordResetJobToken } from "./passwordResetJobs";
import { createAuthMysqlHarness, mysqlTestUrl } from "./authMysqlTestHarness";

const TAG = `r7-${Date.now()}`;
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const ROUNDS = Number(process.env.R7_ROUNDS) || 40;
const PIN = "123456";
const NEW_PASSWORD = "senha-nova-1234";
/** Quanto o login larga antes da nova senha em cada rodada da corrida (negativo: depois). */
const LEADS_MS = [0, 5, -5, 15, -15, 40, -40, 120];

describe.skipIf(!mysqlTestUrl)("Rodada 7: PIN antigo × nova senha pelo e-mail (MySQL real)", () => {
  const h = createAuthMysqlHarness(TAG);
  const { addUser, row } = h;
  const conn = () => h.state.conn;
  let ip = 0;
  const caller = () => localAuthRouter.createCaller(h.context(`198.51.${100 + Math.floor(ip / 250)}.${(ip++ % 250) + 1}`).ctx);

  beforeAll(() => h.setup());
  afterEach(() => h.restoreMocks());
  afterAll(() => h.teardown());

  async function user(id: number) {
    const found = await db.getUserById(id);
    if (!found) throw new Error(`jogador ${id} sumiu`);
    return found;
  }

  /** Conta do tempo do PIN, com saldo e papel para conferir que nada disso muda. */
  async function pinAccount(key: string, role: "user" | "admin" = "user") {
    const created = await addUser(key, { passwordHash: await bcrypt.hash(PIN, 4), role });
    await db.creditPilas(created.id, 10, "teste PIN");
    return created;
  }

  /**
   * O link do e-mail como em produção: um pedido da fila, pego por este worker.
   * `beforeIssue` roda entre o pedido entrar na fila e o worker emitir o link.
   */
  async function emailLink(email: string, beforeIssue?: () => Promise<void>) {
    const id = await db.enqueuePasswordResetJob(email);
    await conn().execute("UPDATE passwordResetJobs SET status = 'processing', attempts = 1, lockedUntil = NOW(3) + INTERVAL 1 MINUTE WHERE id = ?", [id]);
    const [rows] = await conn().query("SELECT createdAt FROM passwordResetJobs WHERE id = ?", [id]);
    const job = { id, email, createdAt: new Date((rows as { createdAt: Date }[])[0].createdAt), attempts: 1 };
    const issue = () => db.issuePasswordResetForJob(job, generation => sha256(passwordResetJobToken(job, generation)), 60_000);
    await beforeIssue?.();
    await expect(issue()).resolves.toMatchObject({ outcome: "send", generation: 0 });
    return { token: passwordResetJobToken(job, 0), issue };
  }

  async function pinLogin(email: string) {
    const result = await caller().login({ email, password: PIN });
    if (!("upgradeToken" in result)) throw new Error("o PIN abriu sessão em vez de pedir a troca");
    return result.upgradeToken;
  }

  const rejected = (token: string, password = "senha-do-atacante-1") =>
    expect(caller().resetPassword({ resetToken: token, newPassword: password })).rejects.toMatchObject({ code: "BAD_REQUEST" });

  async function openLinks(id: number) {
    const open = await row<{ total: number }>("SELECT COUNT(*) AS total FROM pinResetTokens WHERE userId = ? AND used = 0", [id]);
    return Number(open.total);
  }

  async function expectUntouched(id: number, email: string, role: "user" | "admin" = "user") {
    expect(await user(id)).toMatchObject({ id, role, openId: `local:${email}` });
    await expect(db.getPilasBalance(id)).resolves.toBe(10);
  }

  it("PIN antes da nova senha: o link do e-mail continua valendo e, usado, derruba o da troca do PIN", async () => {
    const { id, email } = await pinAccount("pin-antes");
    const link = await emailLink(email);
    const upgrade = await pinLogin(email);
    expect(await openLinks(id)).toBe(2);
    const before = await user(id);
    await expect(caller().resetPassword({ resetToken: link.token, newPassword: NEW_PASSWORD })).resolves.toMatchObject({ success: true });
    const after = await user(id);
    expect(await bcrypt.compare(NEW_PASSWORD, after.passwordHash!)).toBe(true);
    expect(after.sessionVersion).toBe((before.sessionVersion ?? 0) + 1);
    // Nenhum link anterior à troca volta a valer: nem o do PIN, nem o próprio link do e-mail.
    await rejected(upgrade);
    await rejected(link.token);
    expect(await openLinks(id)).toBe(0);
    expect(await bcrypt.compare(NEW_PASSWORD, (await user(id)).passwordHash!)).toBe(true);
    // O PIN substituído não entra nem emite outro link.
    await expect(caller().login({ email, password: PIN })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(db.createPinUpgradeToken(id, sha256(`tardio-${TAG}`), { passwordHash: before.passwordHash!, sessionVersion: before.sessionVersion ?? 0 })).resolves.toBe(false);
    await expectUntouched(id, email);
  });

  it("nova senha antes do PIN: o PIN não entra, não emite link e o link do e-mail não se repete", async () => {
    const { id, email } = await pinAccount("pin-depois", "admin");
    const link = await emailLink(email);
    await expect(caller().resetPassword({ resetToken: link.token, newPassword: NEW_PASSWORD })).resolves.toMatchObject({ success: true });
    await expect(caller().login({ email, password: PIN })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await rejected(link.token);
    expect(await openLinks(id)).toBe(0);
    // A retomada do pedido do e-mail depois do uso termina sem envio.
    await expect(link.issue()).resolves.toEqual({ outcome: "skip", reason: "consumed" });
    expect(await bcrypt.compare(NEW_PASSWORD, (await user(id)).passwordHash!)).toBe(true);
    await expectUntouched(id, email, "admin");
  });

  it("PIN conferido antes da nova senha e emitido depois dela: a emissão recusa a credencial substituída", async () => {
    const { id, email } = await pinAccount("pin-meio");
    const link = await emailLink(email);
    // O login conferiu o PIN (bcrypt) com esta credencial e esta versão...
    const checked = await user(id);
    // ...a nova senha entra antes de o login emitir o link...
    await expect(caller().resetPassword({ resetToken: link.token, newPassword: NEW_PASSWORD })).resolves.toMatchObject({ success: true });
    // ...e a emissão, com a conta travada, vê a credencial trocada.
    await expect(db.createPinUpgradeToken(id, sha256(`meio-${TAG}`), { passwordHash: checked.passwordHash!, sessionVersion: checked.sessionVersion ?? 0 })).resolves.toBe(false);
    expect(await openLinks(id)).toBe(0);
    await expectUntouched(id, email);
  });

  it("troca do PIN usada primeiro: o link do e-mail deixa de valer e a retomada do pedido não reenvia", async () => {
    const { id, email } = await pinAccount("pin-usado");
    const link = await emailLink(email);
    const upgrade = await pinLogin(email);
    await expect(caller().resetPassword({ resetToken: upgrade, newPassword: "senha-pelo-pin-1" })).resolves.toMatchObject({ success: true });
    await rejected(link.token);
    await rejected(upgrade);
    expect(await openLinks(id)).toBe(0);
    expect(await bcrypt.compare("senha-pelo-pin-1", (await user(id)).passwordHash!)).toBe(true);
    await expect(link.issue()).resolves.toEqual({ outcome: "skip", reason: "superseded" });
    await expectUntouched(id, email);
  });

  it("troca do PIN emitida depois do pedido do e-mail: a retomada do pedido reaproveita o mesmo link, que segue valendo", async () => {
    const { id, email } = await pinAccount("pin-retomada");
    const link = await emailLink(email);
    const upgrade = await pinLogin(email);
    await expect(link.issue()).resolves.toMatchObject({ outcome: "send", generation: 0 });
    // Um segundo login com o PIN troca só o link do PIN; o do e-mail fica.
    const second = await pinLogin(email);
    await rejected(upgrade);
    expect(await openLinks(id)).toBe(2);
    await expect(caller().resetPassword({ resetToken: link.token, newPassword: NEW_PASSWORD })).resolves.toMatchObject({ success: true });
    await rejected(second);
    expect(await openLinks(id)).toBe(0);
    await expectUntouched(id, email);
  });

  it("troca do PIN emitida antes do pedido do e-mail: o link do e-mail sai e derruba o da troca do PIN", async () => {
    const { id, email } = await pinAccount("pin-primeiro");
    const upgrade = await pinLogin(email);
    expect(await openLinks(id)).toBe(1);
    const link = await emailLink(email);
    await rejected(upgrade);
    expect(await openLinks(id)).toBe(1);
    await expect(caller().resetPassword({ resetToken: link.token, newPassword: NEW_PASSWORD })).resolves.toMatchObject({ success: true });
    expect(await openLinks(id)).toBe(0);
    expect(await bcrypt.compare(NEW_PASSWORD, (await user(id)).passwordHash!)).toBe(true);
    await expectUntouched(id, email);
  });

  it("login com o PIN entre o pedido do e-mail e a emissão do link: o e-mail sai mesmo assim", async () => {
    const { id, email } = await pinAccount("pin-antes-da-emissao", "admin");
    let upgrade = "";
    // O pedido já está na fila; o login com o PIN chega antes de o worker emitir o link.
    // Antes, o worker encerrava o pedido sem enviar ('newer_request').
    const link = await emailLink(email, async () => { upgrade = await pinLogin(email); });
    expect(upgrade).not.toBe("");
    await rejected(upgrade);
    expect(await openLinks(id)).toBe(1);
    await expect(caller().resetPassword({ resetToken: link.token, newPassword: NEW_PASSWORD })).resolves.toMatchObject({ success: true });
    expect(await openLinks(id)).toBe(0);
    expect(await bcrypt.compare(NEW_PASSWORD, (await user(id)).passwordHash!)).toBe(true);
    await expectUntouched(id, email, "admin");
  });

  it("login com o PIN no meio da nova senha (link conferido, senha ainda não gravada): a nova senha vale mesmo assim", async () => {
    const { id, email } = await pinAccount("pin-no-meio-da-senha");
    const link = await emailLink(email);
    // resetPassword confere o link, calcula o hash da senha nova e só então grava. O login
    // com o PIN entra inteiro nesse intervalo: é a ordem que derrubava o link do e-mail.
    const realHash = bcrypt.hash.bind(bcrypt) as (value: string, rounds: number) => Promise<string>;
    let upgrade = "";
    const hashSpy = vi.spyOn(bcrypt, "hash").mockImplementationOnce((async (value: string, rounds: number) => {
      upgrade = await pinLogin(email);
      return realHash(value, rounds);
    }) as never);
    await expect(caller().resetPassword({ resetToken: link.token, newPassword: NEW_PASSWORD })).resolves.toMatchObject({ success: true });
    expect(hashSpy).toHaveBeenCalledTimes(1);
    expect(upgrade).not.toBe("");
    expect(await bcrypt.compare(NEW_PASSWORD, (await user(id)).passwordHash!)).toBe(true);
    await rejected(upgrade);
    await rejected(link.token);
    expect(await openLinks(id)).toBe(0);
    expect(await bcrypt.compare(NEW_PASSWORD, (await user(id)).passwordHash!)).toBe(true);
    await expectUntouched(id, email);
  });

  it("nova senha inteira no meio do login com o PIN (PIN conferido, link ainda não emitido): o login é recusado e não sobra link", async () => {
    const { id, email } = await pinAccount("senha-no-meio-do-pin", "admin");
    const link = await emailLink(email);
    // O login confere o PIN (bcrypt.compare) e depois emite o link da troca. A nova senha
    // pelo e-mail entra inteira nesse intervalo.
    const realCompare = bcrypt.compare.bind(bcrypt) as (value: string, hash: string) => Promise<boolean>;
    let resetDone = false;
    const compareSpy = vi.spyOn(bcrypt, "compare").mockImplementationOnce((async (value: string, hash: string) => {
      const matches = await realCompare(value, hash);
      await caller().resetPassword({ resetToken: link.token, newPassword: NEW_PASSWORD });
      resetDone = true;
      return matches;
    }) as never);
    await expect(caller().login({ email, password: PIN })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(compareSpy).toHaveBeenCalled();
    expect(resetDone).toBe(true);
    expect(await openLinks(id)).toBe(0);
    expect(await bcrypt.compare(NEW_PASSWORD, (await user(id)).passwordHash!)).toBe(true);
    await rejected(link.token);
    await expectUntouched(id, email, "admin");
  });

  it(`login com PIN e nova senha ao mesmo tempo (${ROUNDS} vezes): a nova senha sempre vale e nenhum link sobra`, async () => {
    const outcomes = { pinFirst: 0, pinRefused: 0 };
    for (let round = 0; round < ROUNDS; round++) {
      const role = round % 2 ? "admin" : "user";
      const { id, email } = await pinAccount(`pin-corrida-${round}`, role);
      const link = await emailLink(email);
      // Largada adiantada em passos diferentes: positivo adianta o login, negativo a nova senha.
      const lead = LEADS_MS[round % LEADS_MS.length];
      const after = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
      const [login, reset] = await Promise.allSettled([
        after(Math.max(0, -lead)).then(() => caller().login({ email, password: PIN })),
        after(Math.max(0, lead)).then(() => caller().resetPassword({ resetToken: link.token, newPassword: NEW_PASSWORD })),
      ]);
      expect(reset.status, `rodada ${round}: ${reset.status === "rejected" ? String(reset.reason) : ""}`).toBe("fulfilled");
      expect(await bcrypt.compare(NEW_PASSWORD, (await user(id)).passwordHash!)).toBe(true);
      if (login.status === "fulfilled" && "upgradeToken" in login.value) {
        outcomes.pinFirst += 1;
        await rejected(login.value.upgradeToken);
      } else {
        outcomes.pinRefused += 1;
        // O PIN já substituído: credenciais inválidas, e não um limite de tentativas.
        expect(login.status).toBe("rejected");
        expect((login as PromiseRejectedResult).reason).toMatchObject({ code: "UNAUTHORIZED" });
      }
      await rejected(link.token);
      expect(await openLinks(id)).toBe(0);
      expect(await bcrypt.compare(NEW_PASSWORD, (await user(id)).passwordHash!)).toBe(true);
      await expectUntouched(id, email, role);
    }
    console.log(`[P3-17-19] ${ROUNDS} rodadas: link do PIN emitido antes da troca em ${outcomes.pinFirst}, PIN recusado em ${outcomes.pinRefused}`);
  }, 120_000);
});
