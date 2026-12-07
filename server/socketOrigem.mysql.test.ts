/**
 * P2-003 (auditoria geral de 2026-12-07, main 9a209da): o Socket.IO aceita conexão de qualquer origem
 * (`cors: { origin: "*" }`, e o WebSocket não passa por CORS), e o cookie de sessão em HTTPS é
 * `SameSite=None`: o navegador o manda junto quando uma página de OUTRO site abre um WebSocket para o jogo.
 * O evento `auth` lê esse cookie do handshake. Resultado: uma página maliciosa aberta pelo jogador logado
 * consegue entrar no socket como ele (sequestro de WebSocket entre sites).
 *
 * O teste faz o papel do navegador: abre o WebSocket com o cabeçalho Origin de outro site e o cookie de sessão
 * do jogador (como o navegador mandaria com SameSite=None) e tenta o `auth`.
 * Agora o handshake com Origin de outro site é recusado; o mesmo site (Origin igual ao Host), as origens
 * listadas em SOCKET_ALLOWED_ORIGINS e clientes sem Origin (não são navegadores) seguem entrando.
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco_b \
 *     pnpm vitest run --no-file-parallelism server/socketOrigem.mysql.test.ts
 */
import { createServer, type Server as HttpServer } from "node:http";
import { connect as connectTcp, type AddressInfo } from "node:net";
import { io as connectClient, type Socket as ClientSocket } from "socket.io-client";
import mysql from "mysql2/promise";
import type { Server } from "socket.io";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { COOKIE_NAME } from "../shared/const";
import { users } from "../drizzle/schema";
import * as db from "./db";
import * as socketServer from "./socketServer";
import { sdk } from "./_core/sdk";
import { mysqlTestUrl } from "./authMysqlTestHarness";

vi.setConfig({ testTimeout: 30_000 });
const TAG = `orig-${Date.now()}`.slice(0, 20);

describe.skipIf(!mysqlTestUrl)("P2-003: o handshake do WebSocket confere a origem", () => {
  let conn: mysql.Connection;
  let http: HttpServer;
  let io: Server;
  let port = 0;
  let userId = 0;
  let cookie = "";
  const clients: ClientSocket[] = [];
  const saved = { VITEST: process.env.VITEST, NODE_ENV: process.env.NODE_ENV, DATABASE_URL: process.env.DATABASE_URL, SOCKET_ALLOWED_ORIGINS: process.env.SOCKET_ALLOWED_ORIGINS };

  beforeAll(async () => {
    delete process.env.VITEST;
    // Produção: sem o atalho de identidade local do modo de desenvolvimento.
    process.env.NODE_ENV = "production";
    process.env.DATABASE_URL = mysqlTestUrl;
    process.env.SOCKET_ALLOWED_ORIGINS = "https://app-parceiro.example";
    conn = await mysql.createConnection(mysqlTestUrl!);
    const d = (await db.getDb())!;
    const [row] = await d.insert(users).values({ openId: `local:${TAG}`, name: "Jogador vítima" });
    userId = row.insertId;
    cookie = `${COOKIE_NAME}=${await sdk.createSessionToken(`local:${TAG}`, { name: "Jogador vítima", sessionVersion: 0 })}`;
    http = createServer();
    io = socketServer.initSocketServer(http);
    await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
    port = (http.address() as AddressInfo).port;
  });

  afterAll(async () => {
    for (const client of clients) client.close();
    io.close();
    await new Promise(resolve => http.close(resolve));
    await conn.execute("DELETE FROM users WHERE id = ?", [userId]);
    await conn.end();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  /** Abre o socket como um navegador em `origin` (null: cliente sem Origin) e tenta o auth com o cookie. */
  async function tryAs(origin: string | null, transport: "websocket" | "polling" = "websocket") {
    const headers: Record<string, string> = { cookie };
    if (origin) headers.origin = origin;
    const client = connectClient(`http://127.0.0.1:${port}`, {
      path: "/api/socketio", transports: [transport], forceNew: true, reconnection: false, extraHeaders: headers,
    });
    clients.push(client);
    const connected = await new Promise<boolean>(resolve => {
      client.on("connect", () => resolve(true));
      client.on("connect_error", () => resolve(false));
    });
    if (!connected) return { connected, auth: null };
    const auth = await client.timeout(5000).emitWithAck("auth", { userId: 999999, userName: "x" }).catch(() => null);
    client.close();
    // Registro para a evidência: com quem o servidor aceitou o auth.
    console.log(`[P2-003] Origin=${origin ?? "(nenhum)"} transporte=${transport} conectou=${connected} auth=${JSON.stringify(auth)}`);
    return { connected, auth };
  }

  it("página de outro site com o cookie do jogador: a conexão é recusada (WebSocket)", async () => {
    const result = await tryAs("https://site-malicioso.example");
    expect(result.connected).toBe(false);
    expect(result.auth).toBeNull();
  });

  it("página de outro site: também recusada pelo transporte polling", async () => {
    expect((await tryAs("https://site-malicioso.example", "polling")).connected).toBe(false);
  });

  it("Origin 'null' (iframe isolado, arquivo local): recusada", async () => {
    expect((await tryAs("null")).connected).toBe(false);
  });

  it("com a lista configurada, Origin igual ao Host mas fora da lista: recusada (a lista manda, P2-041-02)", async () => {
    expect((await tryAs(`http://127.0.0.1:${port}`)).connected).toBe(false);
  });

  it("o próprio site, listado em SOCKET_ALLOWED_ORIGINS: conecta e o auth com o cookie vale", async () => {
    const before = process.env.SOCKET_ALLOWED_ORIGINS;
    process.env.SOCKET_ALLOWED_ORIGINS = `${before}, http://127.0.0.1:${port}`;
    let result: Awaited<ReturnType<typeof tryAs>>;
    try {
      result = await tryAs(`http://127.0.0.1:${port}`);
    } finally {
      process.env.SOCKET_ALLOWED_ORIGINS = before;
    }
    expect(result.connected).toBe(true);
    expect(result.auth?.success).toBe(true);
  });

  it("origem listada em SOCKET_ALLOWED_ORIGINS: conecta", async () => {
    expect((await tryAs("https://app-parceiro.example")).connected).toBe(true);
  });

  it("cliente sem Origin (não é navegador, não carrega cookie de terceiros): conecta como antes", async () => {
    expect((await tryAs(null)).connected).toBe(true);
  });

  it("P3-041-03: polling da origem listada recebe CORS com credenciais; outro site não recebe CORS", async () => {
    const poll = (origin: string) => fetch(`http://127.0.0.1:${port}/api/socketio/?EIO=4&transport=polling`, { headers: { origin, cookie } });
    const ok = await poll("https://app-parceiro.example");
    expect(ok.status).toBe(200);
    expect(ok.headers.get("access-control-allow-origin")).toBe("https://app-parceiro.example");
    expect(ok.headers.get("access-control-allow-credentials")).toBe("true");
    const evil = await poll("https://site-malicioso.example");
    expect(evil.status).not.toBe(200);
    expect(evil.headers.get("access-control-allow-origin")).toBeNull();
  });

  // Rodada 3 (P2-041-04): a lista ausente ou inválida não pode reabrir a regra do Host em produção. O
  // "próprio site" aqui é https://127.0.0.1:<porta>, igual ao Host do pedido: era exatamente o que a regra
  // do Host aceitava.
  describe("rodada 3 (P2-041-04): produção sem lista válida recusa navegador nos dois transportes", () => {
    const ownSite = () => `https://127.0.0.1:${port}`;
    const configs: Array<[string, () => string | undefined, boolean]> = [
      ["ausente", () => undefined, false],
      ["vazia", () => "", false],
      ["inválida", () => "127.0.0.1, null, lixo", false],
      ["só com caminho (não é origem)", () => `${ownSite()}/jogo`, false],
      ["parcialmente inválida (com o site)", () => `lixo, ${ownSite()}`, true],
      ["correta", () => ownSite(), true],
    ];
    for (const [label, value, expected] of configs) {
      for (const transport of ["websocket", "polling"] as const) {
        it(`lista ${label}, ${transport}: o próprio site ${expected ? "conecta e o auth vale" : "é recusado"}; o site estranho com X-Forwarded-Host forjado é recusado`, async () => {
          const before = process.env.SOCKET_ALLOWED_ORIGINS;
          const next = value();
          if (next === undefined) delete process.env.SOCKET_ALLOWED_ORIGINS; else process.env.SOCKET_ALLOWED_ORIGINS = next;
          try {
            const own = await tryAs(ownSite(), transport);
            expect(own.connected).toBe(expected);
            if (expected) expect(own.auth?.success).toBe(true);
            const evil = connectClient(`http://127.0.0.1:${port}`, {
              path: "/api/socketio", transports: [transport], forceNew: true, reconnection: false,
              extraHeaders: { cookie, origin: "https://site-malicioso.example", "x-forwarded-host": "site-malicioso.example" },
            });
            clients.push(evil);
            const evilConnected = await new Promise<boolean>(resolve => {
              evil.on("connect", () => resolve(true));
              evil.on("connect_error", () => resolve(false));
            });
            evil.close();
            expect(evilConnected).toBe(false);
          } finally {
            if (before === undefined) delete process.env.SOCKET_ALLOWED_ORIGINS; else process.env.SOCKET_ALLOWED_ORIGINS = before;
          }
        });
      }
    }
  });

  // Rodada 4 (P2-041-05 e P3-041-06), sockets de verdade em produção. O "próprio site" é
  // https://127.0.0.1:<porta>. As entradas "quase origem" do auditor, escritas com o próprio site, eram
  // normalizadas para ele e abriam a porta. O pedido sem Origin com Sec-Fetch-Site é o navegador: o GET de
  // mesma origem do polling chega assim.
  describe("rodada 4: lista conferida no texto original e pedido sem Origin, nos dois transportes", () => {
    const ownSite = () => `https://127.0.0.1:${port}`;
    const auditorCases = () => [`${ownSite()}/a/..`, `${ownSite()}/%2e`, `${ownSite()}/?`, `${ownSite()}/#`, `https:127.0.0.1:${port}`];
    async function attempt(headers: Record<string, string>, transport: "websocket" | "polling") {
      const client = connectClient(`http://127.0.0.1:${port}`, {
        path: "/api/socketio", transports: [transport], forceNew: true, reconnection: false, extraHeaders: { cookie, ...headers },
      });
      clients.push(client);
      const connected = await new Promise<boolean>(resolve => {
        client.on("connect", () => resolve(true));
        client.on("connect_error", () => resolve(false));
      });
      const auth = connected ? await client.timeout(5000).emitWithAck("auth", { userId: 999999, userName: "x" }).catch(() => null) : null;
      client.close();
      console.log(`[rodada 4] ${JSON.stringify(headers)} transporte=${transport} conectou=${connected} auth=${JSON.stringify(auth)}`);
      return { connected, auth };
    }
    async function withList<T>(value: string | undefined, run: () => Promise<T>) {
      const before = process.env.SOCKET_ALLOWED_ORIGINS;
      if (value === undefined) delete process.env.SOCKET_ALLOWED_ORIGINS; else process.env.SOCKET_ALLOWED_ORIGINS = value;
      try { return await run(); } finally {
        if (before === undefined) delete process.env.SOCKET_ALLOWED_ORIGINS; else process.env.SOCKET_ALLOWED_ORIGINS = before;
      }
    }

    for (const transport of ["websocket", "polling"] as const) {
      for (const [index, label] of ["a/..", "%2e", "consulta vazia", "fragmento vazio", "https:host"].entries()) {
        it(`P2-041-05, ${transport}: lista só com "${label}" do próprio site não deixa o próprio site entrar`, async () => {
          const result = await withList(auditorCases()[index], () => attempt({ origin: ownSite() }, transport));
          expect(result.connected).toBe(false);
        });
      }
      it(`P2-041-05, ${transport}: os cinco casos do auditor mais a origem pura: só a pura vale`, async () => {
        await withList([...auditorCases(), "https://app-parceiro.example"].join(", "), async () => {
          expect((await attempt({ origin: ownSite() }, transport)).connected).toBe(false);
          const partner = await attempt({ origin: "https://app-parceiro.example" }, transport);
          expect(partner.connected).toBe(true);
          expect(partner.auth?.success).toBe(true);
        });
      });

      const configs: Array<[string, () => string | undefined, boolean]> = [
        ["ausente", () => undefined, false],
        ["vazia", () => "", false],
        ["inválida (casos do auditor)", () => auditorCases().join(", "), false],
        ["parcialmente inválida", () => `${auditorCases()[0]}, ${ownSite()}`, true],
        ["correta", () => ownSite(), true],
      ];
      for (const [label, value, sameOriginEnters] of configs) {
        it(`P3-041-06, lista ${label}, ${transport}: sem Origin, mesma origem ${sameOriginEnters ? "entra" : "é recusada"}; outro site, digitado e forjado são recusados; cliente que não é navegador entra`, async () => {
          await withList(value(), async () => {
            // Rodada 5 (P2-041-07): o same-origin só entra se a origem efetiva do pedido estiver na lista. O
            // "próprio site" é https://127.0.0.1:<porta> atrás de um proxy confiável, que põe os X-Forwarded-*.
            process.env.SOCKET_TRUST_FORWARDED_HEADERS = "1";
            const same = await attempt({ "sec-fetch-site": "same-origin", "x-forwarded-host": `127.0.0.1:${port}`, "x-forwarded-proto": "https" }, transport).finally(() => { delete process.env.SOCKET_TRUST_FORWARDED_HEADERS; });
            expect(same.connected).toBe(sameOriginEnters);
            if (sameOriginEnters) expect(same.auth?.success).toBe(true);
            expect((await attempt({ "sec-fetch-site": "cross-site" }, transport)).connected).toBe(false);
            expect((await attempt({ "sec-fetch-site": "same-site" }, transport)).connected).toBe(false);
            expect((await attempt({ "sec-fetch-site": "none" }, transport)).connected).toBe(false);
            expect((await attempt({ "sec-fetch-site": "cross-site", "x-forwarded-host": `127.0.0.1:${port}`, host: `127.0.0.1:${port}` }, transport)).connected).toBe(false);
            const notBrowser = await attempt({}, transport);
            expect(notBrowser.connected).toBe(true);
            expect(notBrowser.auth?.success).toBe(true);
          });
        });
      }
    }
  });

  // Rodada 5 (P2-041-07): sem Origin e com Sec-Fetch-Site same-origin, a origem pública efetiva do pedido tem
  // de estar na lista. Sem proxy (padrão): Host + TLS do soquete (aqui, http). Com
  // SOCKET_TRUST_FORWARDED_HEADERS=1: X-Forwarded-Host + X-Forwarded-Proto, um valor cada.
  describe("rodada 5 (P2-041-07): o same-origin sem Origin confere a origem efetiva", () => {
    const direct = () => `http://127.0.0.1:${port}`;
    async function sameOrigin(headers: Record<string, string>, transport: "websocket" | "polling", list: string, trust?: string) {
      const before = { list: process.env.SOCKET_ALLOWED_ORIGINS, trust: process.env.SOCKET_TRUST_FORWARDED_HEADERS };
      process.env.SOCKET_ALLOWED_ORIGINS = list;
      if (trust === undefined) delete process.env.SOCKET_TRUST_FORWARDED_HEADERS; else process.env.SOCKET_TRUST_FORWARDED_HEADERS = trust;
      try {
        const client = connectClient(`http://127.0.0.1:${port}`, {
          path: "/api/socketio", transports: [transport], forceNew: true, reconnection: false,
          extraHeaders: { cookie, "sec-fetch-site": "same-origin", ...headers },
        });
        clients.push(client);
        const connected = await new Promise<boolean>(resolve => {
          client.on("connect", () => resolve(true));
          client.on("connect_error", () => resolve(false));
        });
        const auth = connected ? await client.timeout(5000).emitWithAck("auth", { userId: 999999, userName: "x" }).catch(() => null) : null;
        client.close();
        console.log(`[rodada 5] lista=${list} confia=${trust ?? "não"} ${JSON.stringify(headers)} ${transport} conectou=${connected} auth=${JSON.stringify(auth)}`);
        return { connected, auth };
      } finally {
        if (before.list === undefined) delete process.env.SOCKET_ALLOWED_ORIGINS; else process.env.SOCKET_ALLOWED_ORIGINS = before.list;
        if (before.trust === undefined) delete process.env.SOCKET_TRUST_FORWARDED_HEADERS; else process.env.SOCKET_TRUST_FORWARDED_HEADERS = before.trust;
      }
    }

    for (const transport of ["websocket", "polling"] as const) {
      it(`${transport}, sem proxy: origem pública autorizada entra e o auth com a sessão vale`, async () => {
        const r = await sameOrigin({}, transport, direct());
        expect(r.connected).toBe(true);
        expect(r.auth?.success).toBe(true);
      });
      it(`${transport}, sem proxy: lista válida de outro domínio recusa`, async () => {
        expect((await sameOrigin({}, transport, "https://outro-dominio.example")).connected).toBe(false);
      });
      it(`${transport}, sem proxy: protocolo divergente (lista https, pedido http) e porta divergente recusam`, async () => {
        expect((await sameOrigin({}, transport, `https://127.0.0.1:${port}`)).connected).toBe(false);
        expect((await sameOrigin({}, transport, `http://127.0.0.1:${port + 1}`)).connected).toBe(false);
      });
      it(`${transport}, sem proxy: X-Forwarded-Host/Proto não confiáveis não abrem a porta`, async () => {
        expect((await sameOrigin({ "x-forwarded-host": "app-parceiro.example", "x-forwarded-proto": "https" }, transport, "https://app-parceiro.example")).connected).toBe(false);
      });
      it(`${transport}, proxy confiável: origem pública autorizada entra e o auth vale`, async () => {
        const r = await sameOrigin({ "x-forwarded-host": "jogo.example", "x-forwarded-proto": "https" }, transport, "https://jogo.example", "1");
        expect(r.connected).toBe(true);
        expect(r.auth?.success).toBe(true);
      });
      it(`${transport}, proxy confiável: domínio alternativo, protocolo, porta e valor acrescentado recusam`, async () => {
        expect((await sameOrigin({ "x-forwarded-host": "alias.example", "x-forwarded-proto": "https" }, transport, "https://jogo.example", "1")).connected).toBe(false);
        expect((await sameOrigin({ "x-forwarded-host": "jogo.example", "x-forwarded-proto": "http" }, transport, "https://jogo.example", "1")).connected).toBe(false);
        expect((await sameOrigin({ "x-forwarded-host": "jogo.example:8443", "x-forwarded-proto": "https" }, transport, "https://jogo.example", "1")).connected).toBe(false);
        expect((await sameOrigin({ "x-forwarded-host": "alias.example, jogo.example", "x-forwarded-proto": "https" }, transport, "https://jogo.example", "1")).connected).toBe(false);
        // Com a confiança ligada, o Host direto deixa de contar.
        expect((await sameOrigin({}, transport, direct(), "1")).connected).toBe(false);
      });
    }
  });

  // Fechamento (P3-041-08): cabeçalhos FISICAMENTE repetidos, escritos linha a linha num soquete TCP cru,
  // como chegam no fio. Não é valor separado por vírgula: o Node guarda só o primeiro Host em req.headers e
  // junta as repetições de X-Forwarded-* e Sec-Fetch-Site com ", "; o servidor tem de ver a repetição.
  describe("fechamento (P3-041-08): cabeçalhos fisicamente repetidos, em HTTP real", () => {
    const direct = () => `127.0.0.1:${port}`;
    /** Abre o handshake do Socket.IO à mão e devolve o código HTTP da resposta (101 = WebSocket aceito). */
    function rawHandshake(lines: string[], transport: "polling" | "websocket"): Promise<number> {
      const upgrade = transport === "websocket"
        ? ["Connection: Upgrade", "Upgrade: websocket", "Sec-WebSocket-Version: 13", "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ=="]
        : ["Connection: close"];
      const request = [`GET /api/socketio/?EIO=4&transport=${transport} HTTP/1.1`, ...lines, `Cookie: ${cookie}`, "Sec-Fetch-Mode: cors", ...upgrade, "", ""].join("\r\n");
      return new Promise((resolve, reject) => {
        const tcp = connectTcp(port, "127.0.0.1", () => tcp.write(request));
        let head = "";
        tcp.setTimeout(5000, () => { tcp.destroy(); reject(new Error("sem resposta")); });
        tcp.on("data", chunk => {
          head += chunk.toString("latin1");
          if (head.includes("\r\n")) {
            tcp.destroy();
            const status = Number(head.split(" ")[1]);
            console.log(`[fechamento] ${transport} ${JSON.stringify(lines)} -> ${status}`);
            resolve(status);
          }
        });
        tcp.on("error", reject);
      });
    }
    const accepted = (transport: "polling" | "websocket") => (transport === "websocket" ? 101 : 200);
    async function withEnv<T>(list: string, trust: string | undefined, run: () => Promise<T>): Promise<T> {
      const before = { list: process.env.SOCKET_ALLOWED_ORIGINS, trust: process.env.SOCKET_TRUST_FORWARDED_HEADERS };
      process.env.SOCKET_ALLOWED_ORIGINS = list;
      if (trust === undefined) delete process.env.SOCKET_TRUST_FORWARDED_HEADERS; else process.env.SOCKET_TRUST_FORWARDED_HEADERS = trust;
      try { return await run(); } finally {
        if (before.list === undefined) delete process.env.SOCKET_ALLOWED_ORIGINS; else process.env.SOCKET_ALLOWED_ORIGINS = before.list;
        if (before.trust === undefined) delete process.env.SOCKET_TRUST_FORWARDED_HEADERS; else process.env.SOCKET_TRUST_FORWARDED_HEADERS = before.trust;
      }
    }

    for (const transport of ["polling", "websocket"] as const) {
      it(`${transport}, sem proxy: um Host só, autorizado, entra (controle)`, async () => {
        const status = await withEnv(`http://${direct()}`, undefined, () => rawHandshake([`Host: ${direct()}`, "Sec-Fetch-Site: same-origin"], transport));
        expect(status).toBe(accepted(transport));
      });
      it(`${transport}, sem proxy: dois Host (o autorizado primeiro, depois um alternativo) recusam`, async () => {
        const status = await withEnv(`http://${direct()}`, undefined, () => rawHandshake([`Host: ${direct()}`, "Host: alias.example", "Sec-Fetch-Site: same-origin"], transport));
        expect(status).not.toBe(accepted(transport));
      });
      it(`${transport}, sem proxy: dois Host iguais e autorizados também recusam; o alternativo primeiro recusa`, async () => {
        await withEnv(`http://${direct()}`, undefined, async () => {
          expect(await rawHandshake([`Host: ${direct()}`, `Host: ${direct()}`, "Sec-Fetch-Site: same-origin"], transport)).not.toBe(accepted(transport));
          expect(await rawHandshake(["Host: alias.example", `Host: ${direct()}`, "Sec-Fetch-Site: same-origin"], transport)).not.toBe(accepted(transport));
        });
      });
      it(`${transport}, sem proxy: Sec-Fetch-Site repetido recusa`, async () => {
        const status = await withEnv(`http://${direct()}`, undefined, () => rawHandshake([`Host: ${direct()}`, "Sec-Fetch-Site: same-origin", "Sec-Fetch-Site: same-origin"], transport));
        expect(status).not.toBe(accepted(transport));
      });
      it(`${transport}, proxy confiável: um X-Forwarded-Host e um X-Forwarded-Proto entram (controle); repetidos recusam`, async () => {
        await withEnv("https://jogo.example", "1", async () => {
          const base = [`Host: ${direct()}`, "Sec-Fetch-Site: same-origin"];
          expect(await rawHandshake([...base, "X-Forwarded-Host: jogo.example", "X-Forwarded-Proto: https"], transport)).toBe(accepted(transport));
          expect(await rawHandshake([...base, "X-Forwarded-Host: jogo.example", "X-Forwarded-Host: jogo.example", "X-Forwarded-Proto: https"], transport)).not.toBe(accepted(transport));
          expect(await rawHandshake([...base, "X-Forwarded-Host: jogo.example", "X-Forwarded-Host: alias.example", "X-Forwarded-Proto: https"], transport)).not.toBe(accepted(transport));
          expect(await rawHandshake([...base, "X-Forwarded-Host: jogo.example", "X-Forwarded-Proto: https", "X-Forwarded-Proto: https"], transport)).not.toBe(accepted(transport));
        });
      });
      it(`${transport}: cliente que não é navegador (sem Origin e sem Sec-Fetch-Site) segue entrando, mesmo com Host repetido`, async () => {
        const status = await withEnv(`http://${direct()}`, undefined, () => rawHandshake([`Host: ${direct()}`, "Host: alias.example"], transport));
        expect(status).toBe(accepted(transport));
      });
    }
  });
});
