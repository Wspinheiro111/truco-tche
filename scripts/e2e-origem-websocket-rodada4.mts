/**
 * P2-003, rodada 4 (reauditoria do GPT, PR #41: P2-041-05 e P3-041-06): Chromium de verdade, atrás de um
 * proxy reverso, nos dois transportes do Socket.IO, com as cinco configurações de SOCKET_ALLOWED_ORIGINS.
 *
 *   - Servidor do jogo (socket.io real, MySQL real, NODE_ENV=production) em 127.0.0.1:<porta interna>.
 *   - Proxy reverso em 127.0.0.1:<proxy>: troca o Host pelo interno e põe X-Forwarded-Host/Proto; repassa
 *     o upgrade do WebSocket. Ele registra, de cada pedido do handshake, Origin, Sec-Fetch-Site e a resposta
 *     do servidor: é a prova de quais pedidos de navegador chegam SEM Origin.
 *   - Site do jogo: http://jogo.localhost:<proxy> (página servida pelo proxy, mesma origem do socket).
 *     Site estranho: http://outro.localhost:<porta>.
 *
 * Para cada configuração (ausente, vazia, inválida com os casos do auditor, parcialmente inválida, correta):
 *   1. página do jogo, WebSocket e polling (o GET inicial do polling sai sem Origin);
 *   2. página estranha, WebSocket e polling; polling com X-Forwarded-Host forjado;
 *   3. pedidos de navegador sem Origin vindos de fora: <img> apontando para o handshake (sem CORS), link
 *      clicado na página estranha (navegação entre sites) e endereço digitado (Sec-Fetch-Site none);
 *   4. cliente que não é navegador (socket.io-client do Node, sem Origin), pelo proxy.
 * O script confere cada resultado com o esperado e sai com 1 se algum não bater.
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco JWT_SECRET=... \
 *     npx tsx scripts/e2e-origem-websocket-rodada4.mts
 */
import { createServer, request as httpRequest, type IncomingMessage } from "node:http";
import { connect as netConnect, type AddressInfo, type Socket } from "node:net";
import mysql from "mysql2/promise";
import { createRequire } from "node:module";
import { io as nodeClient } from "socket.io-client";

// O Playwright do ambiente fica fora do projeto (não é dependência do repositório).
const { chromium } = createRequire(import.meta.url)("playwright") as typeof import("playwright");

const dbUrl = process.env.MYSQL_IT_DATABASE_URL;
if (!dbUrl) throw new Error("defina MYSQL_IT_DATABASE_URL");
process.env.DATABASE_URL = dbUrl;
process.env.NODE_ENV = "production";
delete process.env.SOCKET_ALLOWED_ORIGINS;

const { initSocketServer } = await import("../server/socketServer");
const { sdk } = await import("../server/_core/sdk");
const { COOKIE_NAME } = await import("../shared/const");

const listen = (server: ReturnType<typeof createServer>) =>
  new Promise<number>(resolve => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));

const game = createServer();
initSocketServer(game);
const gamePort = await listen(game);

type Seen = { caso: string; method: string; transport: string; handshake: boolean; origin: string; secFetchSite: string; status: string };
const seen: Seen[] = [];
const describeReq = (req: IncomingMessage, status: string): Seen => {
  const url = new URL(req.url ?? "/", "http://x");
  return {
    caso: url.searchParams.get("caso") ?? "", method: req.method ?? "", transport: url.searchParams.get("transport") ?? "",
    handshake: !url.searchParams.get("sid"), origin: String(req.headers.origin ?? "(sem Origin)"),
    secFetchSite: String(req.headers["sec-fetch-site"] ?? "(sem Sec-Fetch-Site)"), status,
  };
};

function forwardHeaders(req: IncomingMessage) {
  return { ...req.headers, host: `127.0.0.1:${gamePort}`, "x-forwarded-host": req.headers.host ?? "", "x-forwarded-proto": "http" };
}
const proxy = createServer((req, res) => {
  if (req.url === "/pagina") { res.setHeader("content-type", "text/html"); res.end(page(gameSite, gameSite)); return; }
  const upstream = httpRequest({ host: "127.0.0.1", port: gamePort, method: req.method, path: req.url, headers: forwardHeaders(req) }, up => {
    if (req.url?.startsWith("/api/socketio/?")) seen.push(describeReq(req, String(up.statusCode)));
    res.writeHead(up.statusCode ?? 502, up.headers);
    up.pipe(res);
  });
  upstream.on("error", () => { res.writeHead(502); res.end(); });
  req.pipe(upstream);
});
proxy.on("upgrade", (req: IncomingMessage, client: Socket, head: Buffer) => {
  const upstream = netConnect(gamePort, "127.0.0.1", () => {
    const headers = forwardHeaders(req);
    const lines = [`${req.method} ${req.url} HTTP/1.1`, ...Object.entries(headers).map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(", ") : v}`), "", ""];
    upstream.write(lines.join("\r\n"));
    if (head.length) upstream.write(head);
    upstream.once("data", d => seen.push(describeReq(req, `upgrade: ${d.toString().split("\r\n")[0]}`)));
    upstream.pipe(client);
    client.pipe(upstream);
  });
  upstream.on("error", () => client.destroy());
  client.on("error", () => upstream.destroy());
});
const proxyPort = await listen(proxy);
const gameSite = `http://jogo.localhost:${proxyPort}`;

const page = (target: string, self: string) => `<!doctype html><meta charset="utf-8"><title>${self}</title>
<script src="${target}/api/socketio/socket.io.js"></script>
<script>
window.tryConnect = (transport, caso, forgedHost) => new Promise(resolve => {
  const s = io("${target}", { path: "/api/socketio", transports: [transport], withCredentials: true, reconnection: false, forceNew: true, timeout: 4000,
    query: { caso }, ...(forgedHost ? { extraHeaders: { "x-forwarded-host": forgedHost } } : {}) });
  s.on("connect", () => s.timeout(4000).emit("auth", { userId: 1, userName: "x" }, (err, res) => { s.close(); resolve({ connected: true, auth: err ? "sem resposta" : res }); }));
  s.on("connect_error", e => { s.close(); resolve({ connected: false, error: String(e && e.message) }); });
});
window.loadImage = caso => new Promise(resolve => {
  const img = new Image();
  img.onload = img.onerror = () => resolve("carregado");
  img.src = "${target}/api/socketio/?EIO=4&transport=polling&caso=" + caso;
  setTimeout(() => resolve("tempo"), 3000);
});
window.clickLink = caso => {
  const a = document.createElement("a");
  a.href = "${target}/api/socketio/?EIO=4&transport=polling&caso=" + caso;
  document.body.appendChild(a);
  a.click();
};
</script>`;
const strange = createServer((_req, res) => { res.setHeader("content-type", "text/html"); res.end(page(gameSite, "estranho")); });
const strangePort = await listen(strange);
const strangeSite = `http://outro.localhost:${strangePort}`;

const conn = await mysql.createConnection(dbUrl);
const openId = `local:origem-r4-${Date.now()}`;
const [ins] = await conn.execute("INSERT INTO users (openId, name) VALUES (?, ?)", [openId, "Jogador Rodada 4"]);
const userId = (ins as { insertId: number }).insertId;
const token = await sdk.createSessionToken(openId, { name: "Jogador Rodada 4", sessionVersion: 0 });

const auditorCases = [`${gameSite}/a/..`, `${gameSite}/%2e`, `${gameSite}/?`, `${gameSite}/#`, `http:jogo.localhost:${proxyPort}`];
const configs: Array<[string, string | undefined, boolean]> = [
  ["ausente", undefined, false],
  ["vazia", "", false],
  ["inválida (os cinco casos do auditor, escritos com o site do jogo)", auditorCases.join(", "), false],
  ["parcialmente inválida", `${auditorCases[0]}, ${auditorCases[4]}, ${gameSite}`, true],
  ["correta", gameSite, true],
];

const lines: string[] = [];
let failures = 0;
const check = (label: string, ok: boolean, detail: unknown) => {
  if (!ok) failures++;
  lines.push(`${ok ? "OK     " : "FALHOU "} ${label}: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`);
};
const findSeen = (caso: string) => seen.filter(s => s.caso === caso);
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const browser = await chromium.launch();
try {
  for (const [label, value, siteEnters] of configs) {
    if (value === undefined) delete process.env.SOCKET_ALLOWED_ORIGINS; else process.env.SOCKET_ALLOWED_ORIGINS = value;
    lines.push("", `== SOCKET_ALLOWED_ORIGINS ${label}: ${value === undefined ? "(não definida)" : JSON.stringify(value)}`);
    const context = await browser.newContext();
    await context.addCookies([{ name: COOKIE_NAME, value: token, domain: "jogo.localhost", path: "/", httpOnly: true, sameSite: "Lax" }]);
    const tag = label.split(" ")[0];

    const own = await context.newPage();
    await own.goto(`${gameSite}/pagina`);
    for (const transport of ["websocket", "polling"]) {
      const caso = `${tag}-jogo-${transport}`;
      const r = await own.evaluate(([t, c]) => (window as unknown as { tryConnect: (t: string, c: string) => Promise<{ connected: boolean; auth?: { success?: boolean } }> }).tryConnect(t, c), [transport, caso]);
      const ok = siteEnters ? r.connected && r.auth?.success === true : !r.connected;
      check(`página do jogo, ${transport} (${siteEnters ? "deve conectar e o auth valer" : "deve ser recusada"})`, ok, r);
      const hs = findSeen(caso).filter(s => s.handshake);
      lines.push(`        handshake visto no proxy: ${JSON.stringify(hs.map(({ method, origin, secFetchSite, status }) => ({ method, origin, secFetchSite, status })))}`);
    }

    const other = await context.newPage();
    await other.goto(`${strangeSite}/`);
    for (const transport of ["websocket", "polling"]) {
      const r = await other.evaluate(([t, c]) => (window as unknown as { tryConnect: (t: string, c: string) => Promise<{ connected: boolean }> }).tryConnect(t, c), [transport, `${tag}-estranho-${transport}`]);
      check(`página estranha, ${transport} (deve ser recusada)`, !r.connected, r);
    }
    const forged = await other.evaluate(c => (window as unknown as { tryConnect: (t: string, c: string, h: string) => Promise<{ connected: boolean }> }).tryConnect("polling", c, "jogo.localhost"), `${tag}-forjado`);
    check("página estranha, polling com X-Forwarded-Host forjado (deve ser recusada)", !forged.connected, forged);

    // Pedidos de navegador sem Origin, vindos de fora.
    await other.evaluate(c => (window as unknown as { loadImage: (c: string) => Promise<string> }).loadImage(c), `${tag}-img`);
    await wait(300);
    const img = findSeen(`${tag}-img`);
    check("página estranha, <img> para o handshake, sem Origin (deve dar 403)", img.length > 0 && img.every(s => s.status === "403"), img);
    await Promise.all([other.waitForLoadState("load").catch(() => {}), other.evaluate(c => (window as unknown as { clickLink: (c: string) => void }).clickLink(c), `${tag}-link`)]);
    await wait(500);
    const link = findSeen(`${tag}-link`);
    check("link clicado na página estranha, navegação sem Origin (deve dar 403)", link.length > 0 && link.every(s => s.status === "403"), link);
    const typed = await context.newPage();
    await typed.goto(`${gameSite}/api/socketio/?EIO=4&transport=polling&caso=${tag}-digitado`).catch(() => {});
    const typedSeen = findSeen(`${tag}-digitado`);
    check("endereço do handshake digitado na barra, sem Origin (deve dar 403)", typedSeen.length > 0 && typedSeen.every(s => s.status === "403"), typedSeen);

    // Cliente que não é navegador, sem Origin e sem Sec-Fetch-Site, pelo proxy.
    for (const transport of ["websocket", "polling"] as const) {
      const c = nodeClient(gameSite.replace("jogo.localhost", "127.0.0.1"), { path: "/api/socketio", transports: [transport], forceNew: true, reconnection: false, query: { caso: `${tag}-node-${transport}` }, extraHeaders: { cookie: `${COOKIE_NAME}=${token}` } });
      const r = await new Promise<{ connected: boolean; auth?: unknown }>(resolve => {
        c.on("connect", () => c.timeout(4000).emit("auth", { userId: 1, userName: "x" }, (err: unknown, res: unknown) => resolve({ connected: true, auth: err ? "sem resposta" : res })));
        c.on("connect_error", e => resolve({ connected: false, auth: String(e.message) }));
      });
      c.close();
      check(`cliente que não é navegador (Node), ${transport}, sem Origin (entra; o auth vale pela sessão)`, r.connected && (r.auth as { success?: boolean })?.success === true, r);
    }
    await context.close();
  }
} finally {
  await browser.close();
  await conn.execute("DELETE FROM users WHERE id = ?", [userId]);
  await conn.end();
  for (const s of [game, proxy, strange]) s.close();
}
for (const line of lines) console.log(line);
console.log("");
console.log(failures === 0 ? "RESULTADO: ok" : `RESULTADO: FALHOU (${failures} verificações)`);
process.exit(failures === 0 ? 0 : 1);
