/**
 * O caminho que o Will fez no teste da VPS (17/12), contra um MySQL local de verdade e SEM
 * VITE_APP_ID, como na VPS: conta que só entrava pelo Google pede a primeira senha, cria a
 * senha pelo link, e a sessão criada precisa valer (HTTP e tempo real). Depois, o login
 * com e-mail e senha também. Antes da correção a sessão nascia com appId vazio e era
 * recusada em toda requisição: a conta "caía" logo depois de criar a senha.
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco \
 *     pnpm vitest run --no-file-parallelism server/sessaoContaGoogleVps.mysql.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import bcrypt from "bcryptjs";
import { COOKIE_NAME } from "@shared/const";
import { ENV } from "./_core/env";
import { sdk } from "./_core/sdk";
import * as db from "./db";
import { localAuthRouter } from "./localAuth";
import { handlePasswordResetJob, type PasswordResetJobDeps } from "./passwordResetJobs";
import { createAuthMysqlHarness, mysqlTestUrl } from "./authMysqlTestHarness";

const TAG = `vps-${Date.now()}`;

describe.skipIf(!mysqlTestUrl)("Sessão de conta que veio do Google, sem VITE_APP_ID (MySQL real)", () => {
  const h = createAuthMysqlHarness(TAG);
  const savedAppId = ENV.appId;

  beforeAll(async () => {
    await h.setup();
    ENV.appId = "";
  });

  afterAll(async () => {
    ENV.appId = savedAppId;
    await h.teardown();
  });

  const authenticate = (token: string) => sdk.authenticateRequest({ headers: { cookie: `${COOKIE_NAME}=${token}` } } as never);

  /** Valor do cookie de sessão gravado pela chamada (o mock do res.cookie). */
  function sessionToken(cookie: ReturnType<typeof h.context>["cookie"]): string {
    const call = cookie.mock.calls.find(([name]) => name === COOKIE_NAME);
    expect(call, "a chamada deveria gravar o cookie de sessão").toBeTruthy();
    return call![1] as string;
  }

  async function drain() {
    while (await db.claimPasswordResetJob(60_000).then(job => job && db.finishPasswordResetJob(job.id, job.attempts, "skipped"))) { /* vazio */ }
  }

  /** Pede a nova senha e devolve o token e se o e-mail foi o da primeira senha. */
  async function requestLink(email: string) {
    await drain();
    const jobId = await db.enqueuePasswordResetJob(email);
    const job = (await db.claimPasswordResetJob(60_000))!;
    expect(job).toMatchObject({ id: jobId });
    const sent: { token: string; firstPassword: boolean }[] = [];
    const deps: PasswordResetJobDeps = {
      claim: db.claimPasswordResetJob,
      holds: db.holdsPasswordResetJob,
      finish: db.finishPasswordResetJob,
      retry: db.retryPasswordResetJob,
      issue: db.issuePasswordResetForJob,
      send: async (_to, _name, token, firstPassword, key) => { sent.push({ token, firstPassword }); return { ok: true, id: key }; },
    };
    await expect(handlePasswordResetJob(job, deps)).resolves.toBe("sent");
    expect(sent).toHaveLength(1);
    return sent[0];
  }

  it("conta só do Google: cria a primeira senha pelo link e a sessão vale; o login com a senha também", async () => {
    const googleOpenId = `g-${TAG}-1`.slice(0, 64);
    const { id, email } = await h.addUser("so-google", {
      openId: googleOpenId, loginMethod: "google", googleLinked: true, passwordHash: null, emailVerifiedAt: new Date(),
    });

    const link = await requestLink(email);
    expect(link.firstPassword).toBe(true);

    const reset = h.context("203.0.113.70");
    await expect(localAuthRouter.createCaller(reset.ctx).resetPassword({ resetToken: link.token, newPassword: "senha-nova-do-gaucho" }))
      .resolves.toMatchObject({ success: true, user: { id } });
    const afterReset = sessionToken(reset.cookie);
    await expect(sdk.verifySession(afterReset)).resolves.toMatchObject({ openId: googleOpenId, appId: "truco-meu-galo" });
    await expect(authenticate(afterReset)).resolves.toMatchObject({ id, openId: googleOpenId });

    const login = h.context("203.0.113.71");
    await expect(localAuthRouter.createCaller(login.ctx).login({ email, password: "senha-nova-do-gaucho" }))
      .resolves.toMatchObject({ success: true });
    await expect(authenticate(sessionToken(login.cookie))).resolves.toMatchObject({ id, openId: googleOpenId });
  });

  it("conta local continua entrando como antes", async () => {
    const { id, email } = await h.addUser("local", { passwordHash: await bcrypt.hash("senha-do-dono-1", 4), emailVerifiedAt: new Date() });
    const login = h.context("203.0.113.72");
    await expect(localAuthRouter.createCaller(login.ctx).login({ email, password: "senha-do-dono-1" }))
      .resolves.toMatchObject({ success: true });
    await expect(authenticate(sessionToken(login.cookie))).resolves.toMatchObject({ id });
  });
});
