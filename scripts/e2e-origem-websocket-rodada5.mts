/**
 * P2-003, rodada 5 (reauditoria do GPT, PR #41, P2-041-07): Chromium de verdade. O GET de mesma origem do
 * polling chega SEM Origin; o servidor tem de conferir se a origem pública EFETIVA (o endereço que o navegador
 * abriu) está em SOCKET_ALLOWED_ORIGINS, e não só se a lista tem alguma origem.
 *
 *   - Servidor do jogo (socket.io real, MySQL real, NODE_ENV=production) em 127.0.0.1:<jogo>; ele também
 *     serve a página de teste em /pagina (acesso direto, sem proxy).
 *   - Proxy reverso em 127.0.0.1:<proxy>, que SOBRESCREVE X-Forwarded-Host/Proto (como deve fazer um proxy
 *     confiável) e troca o Host pelo interno. Atende dois nomes: jogo.localhost (o site) e alias.localhost
 *     (domínio alternativo que chega ao mesmo servidor).
 *   - Site estranho em outro.localhost.
 * Cenários: proxy confiável (SOCKET_TRUST_FORWARDED_HEADERS=1) com a lista certa, com lista de outro domínio,
 * com protocolo e porta divergentes; proxy sem a confiança ligada; acesso direto. Em cada um, WebSocket e
 * polling da página do site e do domínio alternativo; a página do alternativo tentando forjar
 * X-Forwarded-Host; site estranho; cliente Node (não navegador). O proxy registra cada handshake.
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco JWT_SECRET=... \
 *     npx tsx scripts/e2e-origem-websocket-rodada5.mts
 */
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { connect as netConnect, type AddressInfo, type Socket } from "node:net";
import mysql from "mysql2/promise";
import { createRequire } from "node:module";
import { io as nodeClient } from "socket.io-client";

const { chromium } = createRequire(import.meta.url)("playwright") as typeof import("playwright");

const dbUrl = process.env.MYSQL_IT_DATABASE_URL;
if (!dbUrl) throw new Error("defina MYSQL_IT_DATABASE_URL");
process.env.DATABASE_URL = dbUrl;
process.env.NODE_ENV = "production";
delete process.env.SOCKET_ALLOWED_ORIGINS;
delete process.env.SOCKET_TRUST_FORWARDED_HEADERS;

const { initSocketServer } = await import("../server/socketServer");
const { sdk } = await import("../server/_core/sdk");
const { COOKIE_NAME } = await import("../shared/const");

const listen = (server: ReturnType<typeof createServer>) =>
  new Promise<number>(resolve => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));

type Seen = { caso: string; method: string; via: string; // "proxy" (visto no proxy, com a resposta) ou "chegou ao servidor"
  origin: string; secFetchSite: string; host: string; xfh: string; xfp: string; status: string };
const seen: Seen[] = [];
const record = (req: IncomingMessage, via: string, status: string, sent: Record<string, unknown> = req.headers) => {
  const url = new URL(req.url ?? "/", "http://x");
  if (url.searchParams.get("sid")) return;
  seen.push({ caso: url.searchParams.get("caso") ?? "", method: req.method ?? "", via, origin: String(req.headers.origin ?? "(sem Origin)"),
    secFetchSite: String(req.headers["sec-fetch-site"] ?? "(nenhum)"), host: String(sent.host ?? ""), xfh: String(sent["x-forwarded-host"] ?? ""), xfp: String(sent["x-forwarded-proto"] ?? ""), status });
};

// Página de teste: conecta no endereço de onde foi servida (mesma origem).
const page = () => `<!doctype html><meta charset="utf-8"><script src="/api/socketio/socket.io.js"></script>
<script>
window.tryConnect = (transport, caso, forgedHost) => new Promise(resolve => {
  const s = io(location.origin, { path: "/api/socketio", transports: [transport], withCredentials: true, reconnection: false, forceNew: true, timeout: 4000,
    query: { caso }, ...(forgedHost ? { extraHeaders: { "x-forwarded-host": forgedHost, "x-forwarded-proto": "http" } } : {}) });
  s.on("connect", () => s.timeout(4000).emit("auth", { userId: 1, userName: "x" }, (err, res) => { s.close(); resolve({ connected: true, auth: err ? "sem resposta" : res }); }));
  s.on("connect_error", e => { s.close(); resolve({ connected: false, error: String(e && e.message) }); });
});
</script>`;
const servePage = (req: IncomingMessage, res: ServerResponse) => {
  if (req.url === "/pagina") { res.setHeader("content-type", "text/html"); res.end(page()); return true; }
  return false;
};

// Servidor do jogo (acesso direto também serve a página).
const game = createServer();
initSocketServer(game);
game.on("request", (req, res) => { if (!req.url?.startsWith("/api/socketio")) servePage(req, res) || (res.writeHead(404), res.end()); });
const gamePort = await listen(game);
// Registro do acesso direto: o Host que chega ao servidor é o que o navegador escreveu.
game.prependListener("request", req => { if (req.url?.startsWith("/api/socketio/?")) record(req, "chegou ao servidor", "(ver resultado)"); });

// Proxy confiável: sobrescreve X-Forwarded-Host/Proto com o que ELE viu, troca o Host.
function forwardHeaders(req: IncomingMessage) {
  return { ...req.headers, host: `127.0.0.1:${gamePort}`, "x-forwarded-host": req.headers.host ?? "", "x-forwarded-proto": "http" };
}
const proxy = createServer((req, res) => {
  if (servePage(req, res)) return;
  const headers = forwardHeaders(req);
  const upstream = httpRequest({ host: "127.0.0.1", port: gamePort, method: req.method, path: req.url, headers }, up => {
    if (req.url?.startsWith("/api/socketio/?")) record(req, "proxy", String(up.statusCode), headers);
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
    upstream.once("data", d => record(req, "proxy", `upgrade: ${d.toString().split("\r\n")[0]}`, headers));
    upstream.pipe(client);
    client.pipe(upstream);
  });
  upstream.on("error", () => client.destroy());
  client.on("error", () => upstream.destroy());
});
const proxyPort = await listen(proxy);
const strange = createServer((_req, res) => { res.setHeader("content-type", "text/html"); res.end(`<!doctype html><script src="http://jogo.localhost:${proxyPort}/api/socketio/socket.io.js"></script><script>
window.tryConnect = (transport, caso) => new Promise(resolve => { const s = io("http://jogo.localhost:${proxyPort}", { path: "/api/socketio", transports: [transport], withCredentials: true, reconnection: false, forceNew: true, timeout: 4000, query: { caso } });
s.on("connect", () => { s.close(); resolve({ connected: true }); }); s.on("connect_error", e => { s.close(); resolve({ connected: false, error: String(e && e.message) }); }); });</script>`); });
const strangePort = await listen(strange);

const viaProxy = (name: string) => `http://${name}.localhost:${proxyPort}`;
const direct = (name: string) => `http://${name}.localhost:${gamePort}`;

const conn = await mysql.createConnection(dbUrl);
const openId = `local:origem-r5-${Date.now()}`;
const [ins] = await conn.execute("INSERT INTO users (openId, name) VALUES (?, ?)", [openId, "Jogador Rodada 5"]);
const userId = (ins as { insertId: number }).insertId;
const token = await sdk.createSessionToken(openId, { name: "Jogador Rodada 5", sessionVersion: 0 });

type Expect = { site: string; siteEnters: boolean; alias: string };
const scenarios: Array<[string, string, string | undefined, Expect]> = [
  ["proxy confiável, lista com o site", viaProxy("jogo"), "1", { site: viaProxy("jogo"), siteEnters: true, alias: viaProxy("alias") }],
  ["proxy confiável, lista válida de OUTRO domínio", "http://outro-dominio.localhost:1", "1", { site: viaProxy("jogo"), siteEnters: false, alias: viaProxy("alias") }],
  ["proxy confiável, lista com protocolo divergente (https)", `https://jogo.localhost:${proxyPort}`, "1", { site: viaProxy("jogo"), siteEnters: false, alias: viaProxy("alias") }],
  ["proxy confiável, lista com porta divergente", `http://jogo.localhost:${proxyPort + 1}`, "1", { site: viaProxy("jogo"), siteEnters: false, alias: viaProxy("alias") }],
  ["proxy SEM a confiança ligada, lista com o site (só o WebSocket, que leva Origin, entra)", viaProxy("jogo"), undefined, { site: viaProxy("jogo"), siteEnters: true, alias: viaProxy("alias") }],
  ["acesso direto, sem proxy, lista com o site", direct("jogo"), undefined, { site: direct("jogo"), siteEnters: true, alias: direct("alias") }],
];

const lines: string[] = [];
let failures = 0;
const check = (label: string, ok: boolean, detail: unknown) => {
  if (!ok) failures++;
  lines.push(`${ok ? "OK     " : "FALHOU "} ${label}: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`);
};
const handshakes = (caso: string) => seen.filter(s => s.caso === caso).map(({ via, method, origin, secFetchSite, host, xfh, xfp, status }) => ({ via, method, origin, secFetchSite, host, xfh, xfp, status }));
type Result = { connected: boolean; auth?: { success?: boolean } };
const run = (p: import("playwright").Page, transport: string, caso: string, forged?: string) =>
  p.evaluate(([t, c, f]) => (window as unknown as { tryConnect: (t: string, c: string, f?: string) => Promise<Result> }).tryConnect(t, c, f || undefined), [transport, caso, forged ?? ""]);

const browser = await chromium.launch();
try {
  for (const [index, [label, list, trust, exp]] of scenarios.entries()) {
    process.env.SOCKET_ALLOWED_ORIGINS = list;
    if (trust === undefined) delete process.env.SOCKET_TRUST_FORWARDED_HEADERS; else process.env.SOCKET_TRUST_FORWARDED_HEADERS = trust;
    lines.push("", `== ${label}: SOCKET_ALLOWED_ORIGINS=${list} SOCKET_TRUST_FORWARDED_HEADERS=${trust ?? "(não definida)"}`);
    const context = await browser.newContext();
    for (const domain of ["jogo.localhost", "alias.localhost"]) await context.addCookies([{ name: COOKIE_NAME, value: token, domain, path: "/", httpOnly: true, sameSite: "Lax" }]);
    const proxyWithoutTrust = trust === undefined && exp.site.includes(String(proxyPort));

    const own = await context.newPage();
    await own.goto(`${exp.site}/pagina`);
    for (const transport of ["websocket", "polling"]) {
      const caso = `c${index}-site-${transport}`;
      const r = await run(own, transport, caso);
      const enters = exp.siteEnters && !(proxyWithoutTrust && transport === "polling");
      check(`página do site (${exp.site}), ${transport}: ${enters ? "conecta e o auth vale" : "recusada"}`, enters ? r.connected && r.auth?.success === true : !r.connected, r);
      lines.push(`        handshake: ${JSON.stringify(handshakes(caso))}`);
    }

    const alias = await context.newPage();
    await alias.goto(`${exp.alias}/pagina`);
    for (const transport of ["websocket", "polling"]) {
      const caso = `c${index}-alias-${transport}`;
      const r = await run(alias, transport, caso);
      check(`domínio alternativo (${exp.alias}), ${transport}: recusado`, !r.connected, r);
      lines.push(`        handshake: ${JSON.stringify(handshakes(caso))}`);
    }
    const forgedCase = `c${index}-alias-forjado`;
    const forged = await run(alias, "polling", forgedCase, new URL(exp.site).host);
    check(`domínio alternativo, polling forjando X-Forwarded-Host=${new URL(exp.site).host}: recusado`, !forged.connected, forged);
    lines.push(`        handshake: ${JSON.stringify(handshakes(forgedCase))}`);

    const other = await context.newPage();
    await other.goto(`http://outro.localhost:${strangePort}/`);
    for (const transport of ["websocket", "polling"]) {
      const r = await other.evaluate(([t, c]) => (window as unknown as { tryConnect: (t: string, c: string) => Promise<Result> }).tryConnect(t, c), [transport, `c${index}-estranho-${transport}`]);
      check(`site estranho, ${transport}: recusado`, !r.connected, r);
    }
    for (const transport of ["websocket", "polling"] as const) {
      const c = nodeClient(`http://127.0.0.1:${proxyPort}`, { path: "/api/socketio", transports: [transport], forceNew: true, reconnection: false, extraHeaders: { cookie: `${COOKIE_NAME}=${token}` } });
      const r = await new Promise<Result>(resolve => {
        c.on("connect", () => c.timeout(4000).emit("auth", { userId: 1, userName: "x" }, (err: unknown, res: Result["auth"]) => resolve({ connected: true, auth: err ? undefined : res })));
        c.on("connect_error", () => resolve({ connected: false }));
      });
      c.close();
      check(`cliente que não é navegador (Node), ${transport}: entra e o auth vale`, r.connected && r.auth?.success === true, r);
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
