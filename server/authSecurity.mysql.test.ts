/**
 * Segurança da conta contra um MySQL de verdade: limites atômicos, links de e-mail
 * sob concorrência e primeira senha. O vínculo com o Google e o PIN antigo estão em
 * authRodada3.mysql.test.ts.
 * Roda só quando MYSQL_IT_DATABASE_URL aponta para um MySQL local (127.0.0.1 ou
 * localhost) já migrado até a 0027; sem isso, a suíte é pulada. Nunca use o banco
 * de produção: o teste grava e apaga jogadores.
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco \
 *     NODE_EXTRA_CA_CERTS=/caminho/ca.pem pnpm vitest run server/authSecurity.mysql.test.ts
 */
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import bcrypt from "bcryptjs";
import * as db from "./db";
import { localAuthRouter } from "./localAuth";
import { createAuthMysqlHarness, mysqlTestUrl } from "./authMysqlTestHarness";

const TAG = `auth-it-${Date.now()}`;
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

describe.skipIf(!mysqlTestUrl)("Segurança da conta (MySQL real)", () => {
  const h = createAuthMysqlHarness(TAG);
  const { addUser, row } = h;
  const conn = () => h.state.conn;

  function caller(ip: string) {
    return localAuthRouter.createCaller(h.context(ip).ctx);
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

  beforeAll(() => h.setup());
  afterAll(() => h.teardown());

  it("limite no banco: 25 tentativas simultâneas, só 5 passam", async () => {
    const key = `it-${TAG}-simultaneas`;
    h.trackRawKey(key);
    const decisions = await Promise.all(Array.from({ length: 25 }, () => db.consumeAuthRateLimit(key, 5, 60_000)));
    expect(decisions.filter(d => d?.allowed)).toHaveLength(5);
    expect(decisions.filter(d => d && !d.allowed).every(d => d!.retryAfterMs > 0 && d!.retryAfterMs <= 60_000)).toBe(true);
    const stored = await row<{ hits: number }>("SELECT hits FROM authRateLimits WHERE bucketKey = ?", [key]);
    expect(Number(stored.hits)).toBe(25);
  });

  it("limite no banco: janela vencida recomeça a contagem; a devolução desconta da própria janela", async () => {
    const key = `it-${TAG}-janela`;
    h.trackRawKey(key);
    for (let i = 0; i < 3; i++) await db.consumeAuthRateLimit(key, 3, 60_000);
    expect((await db.consumeAuthRateLimit(key, 3, 60_000))?.allowed).toBe(false);
    await conn().execute("UPDATE authRateLimits SET resetAt = NOW(3) - INTERVAL 1 SECOND WHERE bucketKey = ?", [key]);
    const fresh = await db.consumeAuthRateLimit(key, 3, 60_000);
    expect(fresh?.allowed).toBe(true);
    await expect(db.releaseAuthRateLimit(key, fresh!.windowId)).resolves.toBe(true);
    expect(Number((await row<{ hits: number }>("SELECT hits FROM authRateLimits WHERE bucketKey = ?", [key])).hits)).toBe(0);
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
      db.resetLocalCredential(tokenHash, await bcrypt.hash("senha-nova-um", 4)),
      db.resetLocalCredential(tokenHash, await bcrypt.hash("senha-nova-dois", 4)),
    ]);
    expect(results.filter(result => result?.userId === id)).toHaveLength(1);
    const user = await row<{ sessionVersion: number }>("SELECT sessionVersion FROM users WHERE id = ?", [id]);
    expect(user.sessionVersion).toBe(1);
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
