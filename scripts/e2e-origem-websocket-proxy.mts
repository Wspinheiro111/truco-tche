/**
 * P2-003, rodada 2 (reauditoria do GPT, PR #41): navegador de verdade (Chromium), atrás de um proxy reverso,
 * nos dois transportes do Socket.IO (websocket e polling com credenciais).
 *
 *   - O servidor do jogo (socket.io real, MySQL real) escuta em 127.0.0.1:<porta interna>.
 *   - Um proxy reverso em 127.0.0.1:<porta do proxy> repassa HTTP e upgrade, troca o Host pelo interno e
 *     põe X-Forwarded-Host/X-Forwarded-Proto (como a plataforma faz).
 *   - O site do jogo é http://jogo.localhost:<proxy>; o site estranho é http://outro.localhost:<estranho>.
 *     O navegador tem o cookie de sessão do jogador no site do jogo (SameSite=None não existe em http, então
 *     o teste manda o cookie via withCredentials no polling e confere o auth no websocket do próprio site).
 *
 * Cenários (NODE_ENV=production):
 *   1. SOCKET_ALLOWED_ORIGINS=http://jogo.localhost:<proxy>: o site do jogo conecta nos dois transportes e o
 *      auth com o cookie vale; o site estranho é recusado nos dois.
 *   2. Mesma lista, e o site estranho manda X-Forwarded-Host forjado: continua recusado.
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco JWT_SECRET=... \
 *     npx tsx scripts/e2e-origem-websocket-proxy.mts
 */
import { createServer, request as httpRequest, type IncomingMessage } from "node:http";
import { connect as netConnect, type AddressInfo, type Socket } from "node:net";
import mysql from "mysql2/promise";
import { createRequire } from "node:module";

// O Playwright do ambiente fica fora do projeto (não é dependência do repositório).
const { chromium } = createRequire(import.meta.url)("playwright") as typeof import("playwright");

const dbUrl = process.env.MYSQL_IT_DATABASE_URL;
if (!dbUrl) throw new Error("defina MYSQL_IT_DATABASE_URL");
process.env.DATABASE_URL = dbUrl;
process.env.NODE_ENV = "production";

const { initSocketServer } = await import("../server/socketServer");
const { sdk } = await import("../server/_core/sdk");
const { COOKIE_NAME } = await import("../shared/const");

const listen = (server: ReturnType<typeof createServer>) =>
  new Promise<number>(resolve => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));

// Servidor do jogo.
const game = createServer();
initSocketServer(game);
const gamePort = await listen(game);

// Proxy reverso: troca Host, põe X-Forwarded-*; repassa upgrade (websocket) em TCP.
const proxy = createServer((req, res) => {
  // A página de teste do site do jogo é servida pelo próprio proxy (mesma origem do socket).
  if (req.url === "/pagina") { res.setHeader("content-type", "text/html"); res.end(page(gameSite)); return; }
  const upstream = httpRequest({ host: "127.0.0.1", port: gamePort, method: req.method, path: req.url, headers: forwardHeaders(req) }, up => {
    res.writeHead(up.statusCode ?? 502, up.headers);
    up.pipe(res);
  });
  upstream.on("error", () => { res.writeHead(502); res.end(); });
  req.pipe(upstream);
});
function forwardHeaders(req: IncomingMessage) {
  return { ...req.headers, host: `127.0.0.1:${gamePort}`, "x-forwarded-host": req.headers.host ?? "", "x-forwarded-proto": "http" };
}
proxy.on("upgrade", (req: IncomingMessage, client: Socket, head: Buffer) => {
  const upstream = netConnect(gamePort, "127.0.0.1", () => {
    const headers = forwardHeaders(req);
    const lines = [`${req.method} ${req.url} HTTP/1.1`, ...Object.entries(headers).map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(", ") : v}`), "", ""];
    if (process.env.DEBUG_PROXY) console.log("[proxy] pedido:", JSON.stringify(lines));
    upstream.write(lines.join("\r\n"));
    if (head.length) upstream.write(head);
    if (process.env.DEBUG_PROXY) upstream.once("data", d => console.log("[proxy] resposta do upgrade:", d.toString().split("\r\n")[0]));
    upstream.pipe(client);
    client.pipe(upstream);
  });
  upstream.on("error", () => client.destroy());
  client.on("error", () => upstream.destroy());
});
const proxyPort = await listen(proxy);
const gameSite = `http://jogo.localhost:${proxyPort}`;

// Página que tenta conectar (servida pelo site do jogo, pelo proxy, e por um site estranho).
const page = (target: string) => `<!doctype html><meta charset="utf-8"><script src="${target}/api/socketio/socket.io.js"></script>
<script>
window.tryConnect = (transport, forgedHost) => new Promise(resolve => {
  const s = io("${target}", { path: "/api/socketio", transports: [transport], withCredentials: true, reconnection: false, forceNew: true, timeout: 4000,
    ...(forgedHost ? { extraHeaders: { "x-forwarded-host": forgedHost } } : {}) });
  s.on("connect", () => s.timeout(4000).emit("auth", { userId: 1, userName: "x" }, (err, res) => { s.close(); resolve({ connected: true, auth: err ? "sem resposta" : res }); }));
  s.on("connect_error", e => { s.close(); resolve({ connected: false, error: String(e && e.message) }); });
});
</script>`;
const strange = createServer((_req, res) => { res.setHeader("content-type", "text/html"); res.end(page(gameSite)); });
const strangePort = await listen(strange);

// Jogador com sessão de verdade.
const conn = await mysql.createConnection(dbUrl);
const openId = `local:origem-proxy-${Date.now()}`;
const [ins] = await conn.execute("INSERT INTO users (openId, name) VALUES (?, ?)", [openId, "Jogador Proxy"]);
const userId = (ins as { insertId: number }).insertId;
const token = await sdk.createSessionToken(openId, { name: "Jogador Proxy", sessionVersion: 0 });

const browser = await chromium.launch();
const results: string[] = [];
try {
  process.env.SOCKET_ALLOWED_ORIGINS = gameSite;
  const context = await browser.newContext();
  await context.addCookies([{ name: COOKIE_NAME, value: token, domain: "jogo.localhost", path: "/", httpOnly: true, sameSite: "Lax" }]);

  // O site do jogo: a página é da mesma origem do socket (jogo.localhost:<proxy>), servida pelo proxy em /pagina.
  const own = await context.newPage();
  await own.goto(`${gameSite}/pagina`);
  for (const transport of ["websocket", "polling"]) {
    const r = await own.evaluate(t => (window as unknown as { tryConnect: (t: string) => Promise<unknown> }).tryConnect(t), transport);
    results.push(`site do jogo (${gameSite}) via proxy, ${transport}: ${JSON.stringify(r)}`);
  }

  const other = await context.newPage();
  await other.goto(`http://outro.localhost:${strangePort}/`);
  for (const transport of ["websocket", "polling"]) {
    const r = await other.evaluate(t => (window as unknown as { tryConnect: (t: string) => Promise<unknown> }).tryConnect(t), transport);
    results.push(`site estranho (http://outro.localhost:${strangePort}), ${transport}: ${JSON.stringify(r)}`);
  }
  const forged = await other.evaluate(() => (window as unknown as { tryConnect: (t: string, h: string) => Promise<unknown> }).tryConnect("polling", "jogo.localhost"));
  results.push(`site estranho, polling com X-Forwarded-Host forjado: ${JSON.stringify(forged)}`);
} finally {
  await browser.close();
  await conn.execute("DELETE FROM users WHERE id = ?", [userId]);
  await conn.end();
  for (const s of [game, proxy, strange]) s.close();
}
for (const line of results) console.log(line);
const ok = results[0].includes('"connected":true') && results[0].includes('"success":true')
  && results[1].includes('"connected":true') && results[1].includes('"success":true')
  && results.slice(2).every(line => line.includes('"connected":false'));
console.log(ok ? "RESULTADO: ok" : "RESULTADO: FALHOU");
process.exit(ok ? 0 : 1);
