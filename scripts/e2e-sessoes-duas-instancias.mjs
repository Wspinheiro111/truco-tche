#!/usr/bin/env node
/**
 * "Sair de todos os aparelhos" com duas instâncias de verdade do servidor, ligadas ao
 * mesmo banco. Confere que a sessão cai nas duas: na instância que recebeu o pedido os
 * sockets caem na hora; na outra, o próximo evento é recusado e o socket parado sai na
 * varredura periódica. O cookie antigo também deixa de valer no HTTP da outra instância.
 *
 *   HOST_URL=http://localhost:3001 GUEST_URL=http://localhost:3002 node scripts/e2e-sessoes-duas-instancias.mjs
 *
 * Use só com um banco descartável: o teste cria uma conta.
 */
import { io } from "socket.io-client";

const A = process.env.HOST_URL ?? "http://localhost:3001";
const B = process.env.GUEST_URL ?? "http://localhost:3002";
const SWEEP_TIMEOUT_MS = 25_000;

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

const email = `duas-instancias-${Date.now()}@test.local`;
const register = await trpc(A, "localAuth.register", { name: "Peão Duas Instâncias", email, password: "senha-forte-123" });
if (register.status !== 200 || !register.setCookie) fail(`cadastro na instância A: HTTP ${register.status}`);
const cookie = register.setCookie.split(";")[0];

const profileOnB = await trpc(B, "localAuth.profile", undefined, cookie);
if (profileOnB.status !== 200) fail(`o cookie da instância A deveria valer na B: HTTP ${profileOnB.status}`);

const localSocket = await connect(A, cookie, "socket na A");
const activeSocket = await connect(B, cookie, "socket ativo na B");
const idleSocket = await connect(B, cookie, "socket parado na B");
console.log("ok — a mesma sessão autentica sockets nas instâncias A e B");

const logout = await trpc(A, "localAuth.logoutAllDevices", {}, cookie);
if (logout.status !== 200) fail(`sair de todos na A: HTTP ${logout.status}`);
const loggedOutAt = Date.now();

const localMs = await waitFor(() => localSocket.disconnected, 3_000, "socket da instância A cair");
if (!localSocket.revoked) fail("o socket da A deveria receber session_revoked antes de cair");
console.log(`ok — na instância A o socket cai na hora (${localMs} ms)`);

await new Promise(resolve => setTimeout(resolve, 1_100)); // passa o cache de 1 s da versão
const refusal = await new Promise(resolve => activeSocket.emit("list_rooms", {}, resolve));
if (refusal?.code !== "session_revoked") fail(`o evento na B deveria ser recusado: ${JSON.stringify(refusal)}`);
await waitFor(() => activeSocket.disconnected, 3_000, "socket ativo da B cair depois da recusa");
console.log("ok — na instância B o próximo evento é recusado (session_revoked) e o socket cai");

const idleMs = await waitFor(() => idleSocket.disconnected, SWEEP_TIMEOUT_MS, "socket parado da B cair na varredura");
if (!idleSocket.revoked) fail("o socket parado da B deveria receber session_revoked");
console.log(`ok — na instância B o socket parado cai na varredura (${Math.round((Date.now() - loggedOutAt) / 1000)} s depois; espera ${idleMs} ms)`);

const oldCookieOnB = await trpc(B, "localAuth.profile", undefined, cookie);
if (oldCookieOnB.status === 200) fail("o cookie antigo não deveria valer mais na instância B");
console.log(`ok — o cookie antigo não vale mais no HTTP da instância B (HTTP ${oldCookieOnB.status})`);

const relogin = await trpc(B, "localAuth.login", { email, password: "senha-forte-123" });
if (relogin.status !== 200 || !relogin.setCookie) fail(`login de novo na B: HTTP ${relogin.status}`);
const fresh = await connect(A, relogin.setCookie.split(";")[0], "socket novo na A");
fresh.close();
console.log("ok — depois de entrar de novo, a sessão nova vale nas duas instâncias");
process.exit(0);
