/**
 * P3-001 (auditoria geral de 2026-12-07, main 9a209da): `spectate` põe o socket em `room.spectators`, mas não
 * anota a sala em `socketToRoom`; a limpeza da desconexão só tira o espectador da sala anotada ali. Resultado:
 * o espectador que fecha a página continua contado na sala (lista ao vivo) e o servidor segue mandando
 * `spectator_state` para um socket que não existe mais.
 *
 * Servidor real (socket.io e MySQL): D e E jogam numa sala pública; C assiste e depois fecha a conexão.
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco_b \
 *     pnpm vitest run --no-file-parallelism server/espectadorDesconectado.mysql.test.ts
 */
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { io as connectClient, type Socket as ClientSocket } from "socket.io-client";
import mysql from "mysql2/promise";
import type { Server } from "socket.io";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { users } from "../drizzle/schema";
import * as dbA from "./db";
import { sdk } from "./_core/sdk";
import { COOKIE_NAME } from "../shared/const";
import * as serverA from "./socketServer";
import { mysqlTestUrl } from "./authMysqlTestHarness";

vi.setConfig({ testTimeout: 60_000 });

const TAG = `espd-${Date.now()}`.slice(0, 20);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

type View = { myHand?: { id: string }[] };
type Player = { client: ClientSocket; userId: number; states: View[]; events: string[] };

async function waitFor(condition: () => boolean, ms: number, what: string) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (condition()) return;
    await sleep(50);
  }
  throw new Error(`esperou ${ms} ms por ${what}`);
}

describe.skipIf(!mysqlTestUrl)("P3-001: espectador desconectado sai da contagem da sala", () => {
  let conn: mysql.Connection;
  let http: HttpServer;
  let io: Server;
  let url = "";
  const userIds: number[] = [];
  const roomCodes: string[] = [];
  const clients: ClientSocket[] = [];
  const saved = { VITEST: process.env.VITEST, NODE_ENV: process.env.NODE_ENV, DATABASE_URL: process.env.DATABASE_URL };
  let seq = 0;

  beforeAll(async () => {
    delete process.env.VITEST;
    process.env.NODE_ENV = "development";
    process.env.DATABASE_URL = mysqlTestUrl;
    conn = await mysql.createConnection(mysqlTestUrl!);
    http = createServer();
    io = serverA.initSocketServer(http);
    await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    for (const client of clients) client.close();
    for (const code of roomCodes) serverA.__rooms.delete(code);
    io.close();
    await new Promise(resolve => http.close(resolve));
    for (const code of roomCodes) {
      await conn.execute("DELETE FROM activeOnlineGames WHERE roomCode = ?", [code]);
      await conn.execute("DELETE FROM onlineMatches WHERE roomCode = ?", [code]);
      await conn.execute("DELETE FROM friendGameInvites WHERE roomCode = ?", [code]);
      await conn.execute("DELETE FROM onlineRooms WHERE code = ?", [code]);
    }
    if (userIds.length) {
      const marks = userIds.map(() => "?").join(",");
      await conn.query(`DELETE FROM friendships WHERE requesterId IN (${marks}) OR addresseeId IN (${marks})`, [...userIds, ...userIds]);
      await conn.query(`DELETE FROM users WHERE id IN (${marks})`, userIds);
    }
    await conn.end();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  async function socketOnly() {
    const client = connectClient(url, { path: "/api/socketio", transports: ["websocket"], forceNew: true, reconnection: false });
    clients.push(client);
    await new Promise<void>(resolve => client.on("connect", () => resolve()));
    return client;
  }

  async function newPlayer(label: string): Promise<Player> {
    const d = (await dbA.getDb())!;
    seq += 1;
    const userName = `Jogador ${label}`;
    const [row] = await d.insert(users).values({ openId: `local:${TAG}-${seq}-${label}`, name: userName });
    userIds.push(row.insertId);
    const client = await socketOnly();
    const auth = await client.timeout(6000).emitWithAck("auth", { userId: row.insertId, userName });
    expect(auth?.success).toBe(true);
    const player: Player = { client, userId: row.insertId, states: [], events: [] };
    client.on("game_state", (state: View) => player.states.push(state));
    client.on("spectator_state", () => player.events.push("spectator_state"));
    client.on("round_result", () => player.events.push("round_result"));
    return player;
  }

  async function startMatch(host: Player, guest: Player, privateInviteeId?: number) {
    const created = await host.client.timeout(6000).emitWithAck("create_room", { mode: "1v1", ...(privateInviteeId ? { privateInviteeId } : {}) });
    expect(created?.success, JSON.stringify(created)).toBe(true);
    const code = created.code as string;
    roomCodes.push(code);
    expect((await guest.client.timeout(6000).emitWithAck("join_room", { code }))?.success).toBe(true);
    await waitFor(() => (host.states.at(-1)?.myHand?.length ?? 0) === 3 && (guest.states.at(-1)?.myHand?.length ?? 0) === 3, 8000, "as mãos");
    return code;
  }

  it("o espectador que fecha a conexão deixa de ser contado na sala e na lista ao vivo", async () => {
    const code = await startMatch(await newPlayer("D"), await newPlayer("E"));
    const watcher = await newPlayer("C");
    const other = await newPlayer("F");
    expect((await watcher.client.timeout(6000).emitWithAck("spectate", { code }))?.ok).toBe(true);
    expect(serverA.__rooms.get(code)?.spectators.size).toBe(1);
    const listed = async () => ((await other.client.timeout(6000).emitWithAck("list_live_rooms", {}))?.rooms ?? [])
      .find((r: { code: string }) => r.code === code)?.spectators;
    expect(await listed()).toBe(1);
    watcher.client.close();
    await waitFor(() => (serverA.__rooms.get(code)?.spectators.size ?? 0) === 0, 3000, "a saída do espectador");
    expect(await listed()).toBe(0);
  });

  it("um socket que assistiu duas salas sai das duas ao desconectar", async () => {
    const one = await startMatch(await newPlayer("G"), await newPlayer("H"));
    const two = await startMatch(await newPlayer("I"), await newPlayer("J"));
    const watcher = await newPlayer("K");
    expect((await watcher.client.timeout(6000).emitWithAck("spectate", { code: one }))?.ok).toBe(true);
    expect((await watcher.client.timeout(6000).emitWithAck("spectate", { code: two }))?.ok).toBe(true);
    watcher.client.close();
    await waitFor(() => (serverA.__rooms.get(one)?.spectators.size ?? 0) === 0 && (serverA.__rooms.get(two)?.spectators.size ?? 0) === 0, 3000, "a saída das duas salas");
  });

  it("um jogador que desconecta não é afetado pela limpeza de espectadores (segue o prazo de volta)", async () => {
    const host = await newPlayer("L");
    const guest = await newPlayer("M");
    const code = await startMatch(host, guest);
    guest.client.close();
    await sleep(400);
    const room = serverA.__rooms.get(code)!;
    expect(room.disconnectedPlayers.size).toBe(1);
  });

  // Rodada 2 (P2-043-01): o pedido de assistir que ficou esperando a conferência da sessão não pode
  // voltar a registrar o socket depois que a saída já limpou as salas dele.
  it("spectate pendente na conferência da sessão quando a conexão cai: o socket não volta a ser contado", async () => {
    const code = await startMatch(await newPlayer("N"), await newPlayer("O"));
    // O espectador entra com sessão de verdade (cookie JWT): cada evento dele passa pela conferência no banco.
    const d = (await dbA.getDb())!;
    seq += 1;
    const openId = `local:${TAG}-${seq}-P`;
    const [row] = await d.insert(users).values({ openId, name: "Jogador P" });
    userIds.push(row.insertId);
    const token = await sdk.createSessionToken(openId, { name: "Jogador P", sessionVersion: 0 });
    const client = connectClient(url, { path: "/api/socketio", transports: ["websocket"], forceNew: true, reconnection: false, extraHeaders: { cookie: `${COOKIE_NAME}=${token}` } });
    clients.push(client);
    await new Promise<void>(resolve => client.on("connect", () => resolve()));
    expect((await client.timeout(6000).emitWithAck("auth", { userId: row.insertId, userName: "Jogador P" }))?.success).toBe(true);

    // A próxima conferência da sessão deste usuário fica parada até o teste soltar.
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let heldCalls = 0;
    const real = dbA.getSessionVersions;
    const spy = vi.spyOn(dbA, "getSessionVersions").mockImplementation(async ids => {
      if (ids.length === 1 && ids[0] === row.insertId && heldCalls === 0) {
        heldCalls += 1;
        await held;
      }
      return real(ids);
    });
    try {
      client.emit("spectate", { code });
      await waitFor(() => heldCalls === 1, 3000, "a conferência da sessão parada");
      client.close();
      await sleep(300); // a saída (isenta da conferência) roda já
      release();
      await sleep(300); // o spectate pendente roda agora
      expect(serverA.__rooms.get(code)?.spectators.size ?? 0).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  it("o espectador que sai é tirado só das salas que assistia (sem percorrer as outras)", async () => {
    const one = await startMatch(await newPlayer("Q"), await newPlayer("R"));
    const two = await startMatch(await newPlayer("S"), await newPlayer("T"));
    const a = await newPlayer("U");
    const b = await newPlayer("V");
    expect((await a.client.timeout(6000).emitWithAck("spectate", { code: one }))?.ok).toBe(true);
    expect((await b.client.timeout(6000).emitWithAck("spectate", { code: two }))?.ok).toBe(true);
    // Um Set que conta as remoções mostra quais salas a saída tocou.
    const touched: string[] = [];
    for (const [code, room] of serverA.__rooms) {
      const original = room.spectators;
      const counting = new Set(original);
      const del = counting.delete.bind(counting);
      counting.delete = (id: string) => { touched.push(code); return del(id); };
      room.spectators = counting;
    }
    a.client.close();
    await waitFor(() => (serverA.__rooms.get(one)?.spectators.size ?? 0) === 0, 3000, "a saída de U");
    expect(touched).toEqual([one]);
    expect(serverA.__rooms.get(two)?.spectators.size).toBe(1);
  });
});
