/**
 * P1-005 (auditoria geral de 2026-12-07, main 9a209da): a entrada como jogador numa sala particular confere o
 * convite (`canJoinPrivateRoom`), mas `list_live_rooms` listava TODAS as partidas em andamento (código, nomes,
 * placar), sem login, e `spectate` aceitava qualquer código, sem login e sem conferir a sala particular: quem
 * assistia recebia o placar, os nomes e todos os anúncios da sala (socket.join na sala).
 *
 * Servidor real (socket.io e MySQL), clientes de verdade:
 *   A e B são amigos; A abre uma sala particular para B e B entra: a partida começa.
 *   C (estranho, logado) e um socket sem login tentam listar e assistir.
 *   Controle: uma sala pública continua listada e aberta para assistir.
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco_b \
 *     pnpm vitest run --no-file-parallelism server/espectadorSalaPrivada.mysql.test.ts
 */
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { io as connectClient, type Socket as ClientSocket } from "socket.io-client";
import mysql from "mysql2/promise";
import type { Server } from "socket.io";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { users } from "../drizzle/schema";
import * as dbA from "./db";
import * as serverA from "./socketServer";
import { mysqlTestUrl } from "./authMysqlTestHarness";

vi.setConfig({ testTimeout: 60_000 });

const TAG = `esp-${Date.now()}`.slice(0, 20);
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

describe.skipIf(!mysqlTestUrl)("P1-005: espectadores e listagem respeitam a sala particular", () => {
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

  let privateCode = "";
  let publicCode = "";
  let stranger: Player;
  let anon: ClientSocket;

  it("prepara: partida particular entre amigos (A e B) e partida pública (D e E)", async () => {
    const a = await newPlayer("A");
    const b = await newPlayer("B");
    await conn.execute("INSERT INTO friendships (requesterId, addresseeId, status, respondedAt) VALUES (?, ?, 'accepted', NOW())", [a.userId, b.userId]);
    privateCode = await startMatch(a, b, b.userId);
    expect(serverA.__rooms.get(privateCode)?.isPrivate).toBe(true);
    publicCode = await startMatch(await newPlayer("D"), await newPlayer("E"));
    stranger = await newPlayer("C");
    anon = await socketOnly();
  });

  it("list_live_rooms não mostra a partida particular a um estranho logado", async () => {
    const res = await stranger.client.timeout(6000).emitWithAck("list_live_rooms", {});
    const codes = (res?.rooms ?? []).map((r: { code: string }) => r.code);
    expect(codes).not.toContain(privateCode);
    expect(codes).toContain(publicCode);
  });

  it("list_live_rooms sem login não mostra a partida particular", async () => {
    const res = await anon.timeout(6000).emitWithAck("list_live_rooms", {});
    const codes = (res?.rooms ?? []).map((r: { code: string }) => r.code);
    expect(codes).not.toContain(privateCode);
  });

  it("spectate de um estranho logado na sala particular é recusado e não recebe nada da sala", async () => {
    const res = await stranger.client.timeout(6000).emitWithAck("spectate", { code: privateCode });
    expect(res?.error).toBeTruthy();
    await sleep(300);
    expect(stranger.events).not.toContain("spectator_state");
    expect(serverA.__rooms.get(privateCode)?.spectators.size ?? 0).toBe(0);
  });

  it("spectate sem login na sala particular é recusado", async () => {
    let got = false;
    anon.on("spectator_state", () => { got = true; });
    const res = await anon.timeout(6000).emitWithAck("spectate", { code: privateCode });
    expect(res?.error).toBeTruthy();
    await sleep(300);
    expect(got).toBe(false);
  });

  it("controle: a sala pública continua aberta para assistir", async () => {
    const res = await stranger.client.timeout(6000).emitWithAck("spectate", { code: publicCode });
    expect(res?.ok).toBe(true);
    await waitFor(() => stranger.events.includes("spectator_state"), 3000, "o estado de espectador");
  });
});
