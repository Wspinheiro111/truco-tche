/**
 * O caminho que o Will fez no teste da VPS (17/12), contra um MySQL local de verdade e SEM
 * VITE_APP_ID, como na VPS: conta que só entrava pelo Google pede a primeira senha, cria a
 * senha pelo link, e a sessão criada precisa valer (HTTP e tempo real). Depois, o login
 * com e-mail e senha também. Antes da correção a sessão nascia com appId vazio e era
 * recusada em toda requisição: a conta "caía" logo depois de criar a senha.
 *
 * Rodada 2 (GPT, PR #80): o tempo real é conferido no servidor Socket.IO de verdade
 * (P3-080-01); a suíte só pega o próprio pedido de nova senha, pelo id, e prova que o de
 * outra suíte ou servidor fica intacto (P3-080-02); e as recusas continuam sem VITE_APP_ID:
 * assinatura adulterada, conta apagada e versão de sessão revogada (P3-080-03).
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco \
 *     pnpm vitest run --no-file-parallelism server/sessaoContaGoogleVps.mysql.test.ts
 */
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import bcrypt from "bcryptjs";
import type { Server } from "socket.io";
import { io as connectClient, type Socket as ClientSocket } from "socket.io-client";
import { COOKIE_NAME } from "@shared/const";
import { ENV } from "./_core/env";
import { sdk } from "./_core/sdk";
import * as db from "./db";
import { localAuthRouter } from "./localAuth";
import { handlePasswordResetJob, type PasswordResetJobDeps } from "./passwordResetJobs";
import { initSocketServer } from "./socketServer";
import { createAuthMysqlHarness, mysqlTestUrl } from "./authMysqlTestHarness";

vi.setConfig({ testTimeout: 30_000 });
const TAG = `vps-${Date.now()}`;

/** O id que um cliente malicioso diria ser o seu: o servidor precisa ignorá-lo. */
const CLAIMED_USER_ID = 999_999_999;

describe.skipIf(!mysqlTestUrl)("Sessão de conta que veio do Google, sem VITE_APP_ID (MySQL real)", () => {
  const h = createAuthMysqlHarness(TAG);
  const savedAppId = ENV.appId;
  let http: HttpServer;
  let io: Server;
  let port = 0;
  const clients: ClientSocket[] = [];
  /** Jogador que só recebe o evento de amizade: mostra com que id o servidor identificou o outro socket. */
  let witness: { id: number; client: ClientSocket };
  /** Pedido de nova senha de "outra suíte ou servidor" no mesmo banco: a suíte não pode tocá-lo. */
  let foreignJob: { id: number; email: string };

  beforeAll(async () => {
    await h.setup();
    ENV.appId = "";

    foreignJob = { id: 0, email: `alheio-${TAG}@example.test` };
    const [res] = await h.state.conn.execute(
      "INSERT INTO passwordResetJobs (email, status, attempts, nextAttemptAt) VALUES (?, 'pending', 0, NOW(3))",
      [foreignJob.email],
    );
    foreignJob.id = (res as { insertId: number }).insertId;

    http = createServer();
    io = initSocketServer(http);
    await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
    port = (http.address() as AddressInfo).port;

    const local = await h.addUser("testemunha", { passwordHash: await bcrypt.hash("senha-da-testemunha", 4), emailVerifiedAt: new Date() });
    const login = h.context("203.0.113.80");
    await localAuthRouter.createCaller(login.ctx).login({ email: local.email, password: "senha-da-testemunha" });
    const auth = await socketAuth(sessionToken(login.cookie));
    expect(auth.ack).toEqual({ success: true });
    witness = { id: local.id, client: auth.client };
  });

  afterAll(async () => {
    for (const client of clients) client.close();
    io?.close();
    if (http) await new Promise(resolve => http.close(resolve));
    if (foreignJob?.id) await h.state.conn.execute("DELETE FROM passwordResetJobs WHERE id = ?", [foreignJob.id]);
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

  /**
   * Pega SÓ o pedido indicado, como o claimPasswordResetJob faria com ele (processing,
   * tentativa + 1, prazo de 60 s). A fila é de todo o banco: pegar "o próximo" poderia
   * levar o pedido de outra suíte ou de um servidor local (P3-080-02).
   */
  async function claimOwnJob(jobId: number): Promise<db.PasswordResetJob> {
    const [res] = await h.state.conn.execute(
      `UPDATE passwordResetJobs SET status = 'processing', attempts = attempts + 1, lockedUntil = NOW(3) + INTERVAL 60 SECOND
        WHERE id = ? AND status = 'pending'`,
      [jobId],
    );
    expect((res as { affectedRows: number }).affectedRows).toBe(1);
    const row = await h.row<{ id: number; email: string; attempts: number; createdAt: Date }>(
      "SELECT id, email, attempts, createdAt FROM passwordResetJobs WHERE id = ?", [jobId],
    );
    return { id: row.id, email: row.email, attempts: row.attempts, createdAt: new Date(row.createdAt) };
  }

  /** Pede a nova senha e devolve o token e se o e-mail foi o da primeira senha. */
  async function requestLink(email: string) {
    const job = await claimOwnJob(await db.enqueuePasswordResetJob(email));
    const sent: { token: string; firstPassword: boolean }[] = [];
    const deps: PasswordResetJobDeps = {
      claim: async () => { throw new Error("o teste não pega pedidos da fila"); },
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

  let ipSeq = 100;
  /** Cria a senha pelo link do e-mail e devolve o cookie emitido pela troca. */
  async function resetWithLink(email: string, newPassword: string, expectFirstPassword: boolean) {
    const link = await requestLink(email);
    expect(link.firstPassword).toBe(expectFirstPassword);
    const reset = h.context(`203.0.113.${ipSeq++}`);
    await expect(localAuthRouter.createCaller(reset.ctx).resetPassword({ resetToken: link.token, newPassword }))
      .resolves.toMatchObject({ success: true });
    return sessionToken(reset.cookie);
  }

  async function loginToken(email: string, password: string) {
    const login = h.context(`203.0.113.${ipSeq++}`);
    await expect(localAuthRouter.createCaller(login.ctx).login({ email, password })).resolves.toMatchObject({ success: true });
    return sessionToken(login.cookie);
  }

  /** Conta como as 34 importadas da Manus: openId do Google, sem senha. */
  async function importedGoogleAccount(key: string) {
    const openId = `g-${TAG}-${key}`.slice(0, 64);
    const user = await h.addUser(key, { openId, loginMethod: "google", googleLinked: true, passwordHash: null, emailVerifiedAt: new Date() });
    return { ...user, openId };
  }

  /**
   * Abre o socket com o cookie (sem Origin, como o app) e manda o auth dizendo ser outro
   * jogador. NODE_ENV=production durante a conexão: sem o atalho de desenvolvimento.
   */
  async function socketAuth(token: string) {
    const savedNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      const client = connectClient(`http://127.0.0.1:${port}`, {
        path: "/api/socketio", transports: ["websocket"], forceNew: true, reconnection: false,
        extraHeaders: { cookie: `${COOKIE_NAME}=${token}` },
      });
      clients.push(client);
      await new Promise<void>((resolve, reject) => {
        client.once("connect", () => resolve());
        client.once("connect_error", reject);
      });
      const ack = await client.timeout(5000).emitWithAck("auth", { userId: CLAIMED_USER_ID, userName: "Outro jogador" }) as { success: boolean; error?: string };
      return { client, ack };
    } finally {
      process.env.NODE_ENV = savedNodeEnv;
    }
  }

  /** Com que id e nome o servidor identificou o socket: o evento chega à testemunha com o remetente. */
  async function identityOf(client: ClientSocket) {
    const received = new Promise<{ senderId: number; senderName: string }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("a testemunha não recebeu o evento")), 5000);
      witness.client.once("friendship_updated", (data: { senderId: number; senderName: string }) => { clearTimeout(timer); resolve(data); });
    });
    client.emit("friendship_event", { targetUserId: witness.id, kind: "request" });
    return received;
  }

  it("conta só do Google: cria a primeira senha pelo link e a sessão vale; o login com a senha também", async () => {
    const { id, email, openId } = await importedGoogleAccount("so-google");

    const afterReset = await resetWithLink(email, "senha-nova-do-gaucho", true);
    await expect(sdk.verifySession(afterReset)).resolves.toMatchObject({ openId, appId: "truco-meu-galo" });
    await expect(authenticate(afterReset)).resolves.toMatchObject({ id, openId });

    await expect(authenticate(await loginToken(email, "senha-nova-do-gaucho"))).resolves.toMatchObject({ id, openId });
  });

  it("P3-080-01: no Socket.IO real, o cookie da primeira senha e o do login entram, com o id do banco", async () => {
    const { id, email } = await importedGoogleAccount("socket");
    const afterReset = await resetWithLink(email, "senha-do-socket-1", true);
    const afterLogin = await loginToken(email, "senha-do-socket-1");

    for (const token of [afterReset, afterLogin]) {
      const { client, ack } = await socketAuth(token);
      expect(ack).toEqual({ success: true });
      // O cliente disse ser o 999999999; o servidor usou a conta do cookie, pelo id do banco.
      await expect(identityOf(client)).resolves.toEqual(expect.objectContaining({ senderId: id, senderName: "Teste socket" }));
    }
  });

  it("P3-080-03 + P3-080-01: versão revogada (nova senha) recusa os cookies antigos no HTTP e no socket; o novo vale", async () => {
    const { id, email } = await importedGoogleAccount("revogada");
    const firstReset = await resetWithLink(email, "senha-antiga-1", true);
    const firstLogin = await loginToken(email, "senha-antiga-1");
    const versionBefore = (await h.row<{ sessionVersion: number }>("SELECT sessionVersion FROM users WHERE id = ?", [id])).sessionVersion;

    // Trocar a senha de novo pelo link encerra todas as sessões anteriores.
    const secondReset = await resetWithLink(email, "senha-nova-2", false);
    const versionAfter = (await h.row<{ sessionVersion: number }>("SELECT sessionVersion FROM users WHERE id = ?", [id])).sessionVersion;
    expect(versionAfter).toBeGreaterThan(versionBefore);

    for (const old of [firstReset, firstLogin]) {
      await expect(sdk.verifySession(old)).resolves.toMatchObject({ appId: "truco-meu-galo", sessionVersion: versionBefore });
      await expect(authenticate(old)).rejects.toThrow("Session revoked");
      expect((await socketAuth(old)).ack).toEqual({ success: false, error: "Invalid session" });
    }
    await expect(authenticate(secondReset)).resolves.toMatchObject({ id });
    const fresh = await socketAuth(secondReset);
    expect(fresh.ack).toEqual({ success: true });
    await expect(identityOf(fresh.client)).resolves.toEqual(expect.objectContaining({ senderId: id }));
  });

  it("P3-080-03: assinatura adulterada é recusada no HTTP e no socket", async () => {
    const { email } = await importedGoogleAccount("adulterada");
    const valid = await resetWithLink(email, "senha-da-assinatura", true);
    const [header, payload, signature] = valid.split(".");
    const i = Math.floor(signature.length / 2);
    const forged = `${header}.${payload}.${signature.slice(0, i)}${signature[i] === "A" ? "B" : "A"}${signature.slice(i + 1)}`;
    expect(forged).not.toBe(valid);

    await expect(sdk.verifySession(forged)).resolves.toBeNull();
    await expect(authenticate(forged)).rejects.toThrow("Invalid session cookie");
    expect((await socketAuth(forged)).ack).toEqual({ success: false, error: "Invalid session" });
  });

  it("P3-080-03: conta apagada: o cookie dela não entra mais no HTTP nem no socket", async () => {
    const { id, email } = await importedGoogleAccount("apagada");
    const token = await resetWithLink(email, "senha-da-apagada", true);
    await expect(authenticate(token)).resolves.toMatchObject({ id });

    await h.state.conn.execute("DELETE FROM users WHERE id = ?", [id]);
    await expect(sdk.verifySession(token)).resolves.toMatchObject({ appId: "truco-meu-galo" });
    await expect(authenticate(token)).rejects.toThrow("User not found");
    expect((await socketAuth(token)).ack).toEqual({ success: false, error: "User session is not synchronized" });
  });

  it("conta local continua entrando como antes", async () => {
    const { id, email } = await h.addUser("local", { passwordHash: await bcrypt.hash("senha-do-dono-1", 4), emailVerifiedAt: new Date() });
    await expect(authenticate(await loginToken(email, "senha-do-dono-1"))).resolves.toMatchObject({ id });
  });

  it("P3-080-02: o pedido de nova senha de outra suíte ou servidor ficou intacto", async () => {
    await expect(h.row("SELECT status, attempts, email FROM passwordResetJobs WHERE id = ?", [foreignJob.id]))
      .resolves.toEqual({ status: "pending", attempts: 0, email: foreignJob.email });
  });
});
