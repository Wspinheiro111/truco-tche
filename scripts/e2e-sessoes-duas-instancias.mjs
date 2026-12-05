#!/usr/bin/env node
/**
 * "Sair de todos os aparelhos" e "nova senha" com duas instâncias de verdade do
 * servidor, ligadas ao mesmo banco. Confere que a sessão cai nas duas: na instância que
 * recebeu o pedido os sockets caem na hora; na outra, o evento seguinte, mandado logo
 * depois da revogação (sem esperar nada), já é recusado, e o socket parado sai na
 * varredura (a cada 2 s). O cookie antigo também deixa de valer no HTTP da outra instância.
 *
 * O script sobe um Resend falso em FAKE_RESEND_PORT (padrão 4010) para pegar o link de
 * nova senha; as duas instâncias precisam de RESEND_API_URL=http://127.0.0.1:4010/emails.
 *
 *   HOST_URL=http://localhost:3001 GUEST_URL=http://localhost:3002 node scripts/e2e-sessoes-duas-instancias.mjs
 *
 * Use só com um banco descartável: o teste cria contas.
 */
import http from "node:http";
import { io } from "socket.io-client";

const A = process.env.HOST_URL ?? "http://localhost:3001";
const B = process.env.GUEST_URL ?? "http://localhost:3002";
const FAKE_RESEND_PORT = Number(process.env.FAKE_RESEND_PORT ?? 4010);
/** A varredura roda a cada 2 s; a folga cobre a consulta e o atraso do aviso. */
const SWEEP_TIMEOUT_MS = 4_000;

const mailbox = [];
const fakeResend = http.createServer((req, res) => {
  let body = "";
  req.on("data", chunk => { body += chunk; });
  req.on("end", () => {
    try { mailbox.push(JSON.parse(body)); } catch { /* ignora */ }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: `fake-${mailbox.length}` }));
  });
});
await new Promise(resolve => fakeResend.listen(FAKE_RESEND_PORT, "127.0.0.1", resolve));

function fail(message) {
  console.error(`FALHOU: ${message}`);
  process.exit(1);
}

async function trpc(base, path, input, cookie) {
  const response = await fetch(`${base}/api/trpc/${path}`, {
    method: input === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
    body: input === undefined ? undefined : JSON.stringify({ json: input }),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null, setCookie: response.headers.get("set-cookie") };
}

function connect(base, cookie, label) {
  return new Promise((resolve, reject) => {
    const socket = io(base, { path: "/api/socketio", transports: ["websocket"], extraHeaders: { cookie }, reconnection: false });
    socket.revoked = null;
    socket.on("session_revoked", payload => { socket.revoked = { at: Date.now(), payload }; });
    socket.on("connect_error", error => reject(new Error(`${label}: ${error.message}`)));
    socket.on("connect", () => {
      socket.emit("auth", { userId: 1, userName: "x" }, result => {
        if (result?.success) resolve(socket);
        else reject(new Error(`${label}: auth recusado (${JSON.stringify(result)})`));
      });
    });
  });
}

function waitFor(check, timeoutMs, label) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (check()) return resolve(Date.now() - started);
      if (Date.now() - started > timeoutMs) return reject(new Error(`tempo esgotado: ${label}`));
      setTimeout(tick, 100);
    };
    tick();
  });
}

/** Cadastra, abre um socket na A e dois na B (um ativo e um parado). */
async function setup(label) {
  const email = `duas-instancias-${label.replace(/\W+/g, "-")}-${Date.now()}@test.local`;
  const register = await trpc(A, "localAuth.register", { name: "Peão Duas Instâncias", email, password: "senha-forte-123" });
  if (register.status !== 200 || !register.setCookie) fail(`${label}: cadastro na instância A: HTTP ${register.status}`);
  const cookie = register.setCookie.split(";")[0];
  const profileOnB = await trpc(B, "localAuth.profile", undefined, cookie);
  if (profileOnB.status !== 200) fail(`${label}: o cookie da instância A deveria valer na B: HTTP ${profileOnB.status}`);
  const localSocket = await connect(A, cookie, "socket na A");
  const activeSocket = await connect(B, cookie, "socket ativo na B");
  const idleSocket = await connect(B, cookie, "socket parado na B");
  // O parado fica numa sala da B, como um jogador esperando adversário.
  const created = await new Promise(resolve => idleSocket.emit("create_room", { mode: "1v1" }, resolve));
  if (!created || created.error) fail(`${label}: criar sala na B: ${JSON.stringify(created)}`);
  console.log(`ok [${label}] — a mesma sessão autentica sockets nas instâncias A e B`);
  return { email, cookie, localSocket, activeSocket, idleSocket };
}

/** Depois da revogação feita na A: confere as quedas nas duas instâncias, sem esperar cache. */
async function expectRevoked(label, { cookie, localSocket, activeSocket, idleSocket }, revokedAt) {
  // O evento vai para a B imediatamente, sem pausa nenhuma depois da revogação.
  const refusal = await new Promise(resolve => activeSocket.emit("list_rooms", {}, resolve));
  const refusalMs = Date.now() - revokedAt;
  if (refusal?.code !== "session_revoked") fail(`${label}: o evento na B, logo depois da revogação, deveria ser recusado: ${JSON.stringify(refusal)}`);
  console.log(`ok [${label}] — na instância B o primeiro evento depois da revogação é recusado (session_revoked, ${refusalMs} ms depois)`);

  const localMs = await waitFor(() => localSocket.disconnected, 3_000, "socket da instância A cair");
  if (!localSocket.revoked) fail(`${label}: o socket da A deveria receber session_revoked antes de cair`);
  console.log(`ok [${label}] — na instância A o socket cai na hora (${localMs} ms)`);
  await waitFor(() => activeSocket.disconnected, 3_000, "socket ativo da B cair depois da recusa");

  await waitFor(() => idleSocket.disconnected, SWEEP_TIMEOUT_MS, "socket parado da B cair na varredura");
  if (!idleSocket.revoked) fail(`${label}: o socket parado da B deveria receber session_revoked`);
  console.log(`ok [${label}] — na instância B o socket parado (numa sala) cai na varredura (${Date.now() - revokedAt} ms depois)`);

  const oldCookieOnB = await trpc(B, "localAuth.profile", undefined, cookie);
  if (oldCookieOnB.status === 200) fail(`${label}: o cookie antigo não deveria valer mais na instância B`);
  console.log(`ok [${label}] — o cookie antigo não vale mais no HTTP da instância B (HTTP ${oldCookieOnB.status})`);
}

// 1) Sair de todos os aparelhos, pedido na instância A.
const logoutCase = await setup("sair de todos");
const logout = await trpc(A, "localAuth.logoutAllDevices", {}, logoutCase.cookie);
if (logout.status !== 200) fail(`sair de todos na A: HTTP ${logout.status}`);
await expectRevoked("sair de todos", logoutCase, Date.now());
const relogin = await trpc(B, "localAuth.login", { email: logoutCase.email, password: "senha-forte-123" });
if (relogin.status !== 200 || !relogin.setCookie) fail(`login de novo na B: HTTP ${relogin.status}`);
const fresh = await connect(A, relogin.setCookie.split(";")[0], "socket novo na A");
fresh.close();
console.log("ok [sair de todos] — depois de entrar de novo, a sessão nova vale nas duas instâncias");

// 2) Nova senha: pedida na B, link do e-mail usado na A.
const resetCase = await setup("nova senha");
const before = mailbox.length;
const request = await trpc(B, "localAuth.requestPasswordReset", { email: resetCase.email });
if (request.status !== 200) fail(`pedido de nova senha na B: HTTP ${request.status}`);
await waitFor(() => mailbox.slice(before).some(mail => mail.to?.includes(resetCase.email)), 10_000, "e-mail de nova senha chegar ao Resend falso");
const mail = mailbox.slice(before).find(item => item.to?.includes(resetCase.email));
const resetToken = /resetToken=([a-f0-9]{64})/.exec(mail.text)?.[1];
if (!resetToken) fail("o e-mail de nova senha não trouxe o link");
console.log("ok [nova senha] — o pedido feito na B sai pela fila e o link chega por e-mail");
const reset = await trpc(A, "localAuth.resetPassword", { resetToken, newPassword: "senha-nova-456" });
if (reset.status !== 200 || !reset.setCookie) fail(`nova senha na A: HTTP ${reset.status}`);
await expectRevoked("nova senha", resetCase, Date.now());
const newCookieOnB = await trpc(B, "localAuth.profile", undefined, reset.setCookie.split(";")[0]);
if (newCookieOnB.status !== 200) fail(`a sessão nova deveria valer na B: HTTP ${newCookieOnB.status}`);
const oldPassword = await trpc(B, "localAuth.login", { email: resetCase.email, password: "senha-forte-123" });
if (oldPassword.status === 200) fail("a senha antiga não deveria entrar mais");
console.log("ok [nova senha] — a sessão aberta pelo link vale na B, e a senha antiga não entra mais");

fakeResend.close();
process.exit(0);
