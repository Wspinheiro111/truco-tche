/**
 * P1-038-01 (reauditoria do GPT, rodada 2 do PR #38): `roomFromSnapshot` remontava a sala com
 * `isPrivate: false` e `privateInviteeId: null`. Uma sala particular recuperada do snapshot (outra
 * instância do Autoscale, ou a mesma depois de um reinício) virava pública: `canWatchRoom` deixava
 * qualquer um assistir (nomes, placar e os anúncios da sala).
 *
 * Duas cópias do servidor real (cada uma com a sua memória de salas e o seu socket.io) sobre o MESMO
 * MySQL. A partida particular começa na instância A; um dos jogadores volta pela instância B (que
 * nunca viu a sala), por sincronização ou por reconexão. Na B, um estranho logado e um socket sem
 * login tentam assistir. Controle: a sala pública recuperada na B continua aberta.
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco \
 *     pnpm vitest run --no-file-parallelism server/espectadorSnapshotPrivado.mysql.test.ts
 */
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { io as connectClient, type Socket as ClientSocket } from "socket.io-client";
import mysql from "mysql2/promise";
import type { Server } from "socket.io";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { activeOnlineGames, users } from "../drizzle/schema";
import { eq } from "drizzle-orm";
import * as dbA from "./db";
import * as serverA from "./socketServer";
import { mysqlTestUrl } from "./authMysqlTestHarness";

vi.setConfig({ testTimeout: 60_000 });

const TAG = `esn-${Date.now()}`.slice(0, 20);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

type View = { myHand?: { id: string }[] };
type Player = { client: ClientSocket; userId: number; userName: string; states: View[]; events: string[] };

async function waitFor(condition: () => boolean, ms: number, what: string) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (condition()) return;
    await sleep(50);
  }
  throw new Error(`esperou ${ms} ms por ${what}`);
}

describe.skipIf(!mysqlTestUrl)("P1-038-01: sala particular recuperada do snapshot continua particular", () => {
  let conn: mysql.Connection;
  let httpA: HttpServer;
  let httpB: HttpServer;
  let ioA: Server;
  let ioB: Server;
  let urlA = "";
  let urlB = "";
  let serverB: typeof serverA;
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
    httpA = createServer();
    ioA = serverA.initSocketServer(httpA);
    await new Promise<void>(resolve => httpA.listen(0, "127.0.0.1", resolve));
    urlA = `http://127.0.0.1:${(httpA.address() as AddressInfo).port}`;
    vi.resetModules();
    serverB = await import("./socketServer");
    expect(serverB.__rooms).not.toBe(serverA.__rooms);
    httpB = createServer();
    ioB = serverB.initSocketServer(httpB);
    await new Promise<void>(resolve => httpB.listen(0, "127.0.0.1", resolve));
    urlB = `http://127.0.0.1:${(httpB.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    for (const client of clients) client.close();
    for (const code of roomCodes) { serverA.__rooms.delete(code); serverB.__rooms.delete(code); }
    ioA.close();
    ioB.close();
    await new Promise(resolve => httpA.close(resolve));
    await new Promise(resolve => httpB.close(resolve));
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

  async function socketOnly(url: string) {
    const client = connectClient(url, { path: "/api/socketio", transports: ["websocket"], forceNew: true, reconnection: false });
    clients.push(client);
    await new Promise<void>(resolve => client.on("connect", () => resolve()));
    return client;
  }

  async function connectAs(url: string, userId: number, userName: string): Promise<Player> {
    const client = await socketOnly(url);
    const auth = await client.timeout(6000).emitWithAck("auth", { userId, userName });
    expect(auth?.success).toBe(true);
    const player: Player = { client, userId, userName, states: [], events: [] };
    client.on("game_state", (state: View) => player.states.push(state));
    client.on("spectator_state", () => player.events.push("spectator_state"));
    return player;
  }

  async function newPlayer(url: string, label: string): Promise<Player> {
    const d = (await dbA.getDb())!;
    seq += 1;
    const userName = `Jogador ${label}`;
    const [row] = await d.insert(users).values({ openId: `local:${TAG}-${seq}-${label}`, name: userName });
    userIds.push(row.insertId);
    return connectAs(url, row.insertId, userName);
  }

  /** A partida começa na instância A, com os dois jogadores ligados a ela. */
  async function startMatchOnA(host: Player, guest: Player, privateInviteeId?: number) {
    const created = await host.client.timeout(6000).emitWithAck("create_room", { mode: "1v1", ...(privateInviteeId ? { privateInviteeId } : {}) });
    expect(created?.success, JSON.stringify(created)).toBe(true);
    const code = created.code as string;
    roomCodes.push(code);
    expect((await guest.client.timeout(6000).emitWithAck("join_room", { code }))?.success).toBe(true);
    await waitFor(() => (host.states.at(-1)?.myHand?.length ?? 0) === 3 && (guest.states.at(-1)?.myHand?.length ?? 0) === 3, 8000, "as mãos");
    const d = (await dbA.getDb())!;
    const [snap] = await d.select().from(activeOnlineGames).where(eq(activeOnlineGames.roomCode, code));
    expect(snap?.status).toBe("active");
    return code;
  }

  let privateCode = "";
  let publicCode = "";
  let host: Player;
  let publicHost: Player;
  let strangerB: Player;
  let anonB: ClientSocket;

  it("prepara: partida particular (A e B, amigos) e partida pública, as duas na instância A", async () => {
    host = await newPlayer(urlA, "A");
    const friend = await newPlayer(urlA, "B");
    await conn.execute("INSERT INTO friendships (requesterId, addresseeId, status, respondedAt) VALUES (?, ?, 'accepted', NOW())", [host.userId, friend.userId]);
    privateCode = await startMatchOnA(host, friend, friend.userId);
    expect(serverA.__rooms.get(privateCode)?.isPrivate).toBe(true);
    publicHost = await newPlayer(urlA, "D");
    publicCode = await startMatchOnA(publicHost, await newPlayer(urlA, "E"));
    strangerB = await newPlayer(urlB, "C");
    anonB = await socketOnly(urlB);
    expect(serverB.__rooms.has(privateCode)).toBe(false);
  });

  it("volta por SINCRONIZAÇÃO na instância B: a sala recuperada é particular, com o convidado de antes", async () => {
    const back = await connectAs(urlB, host.userId, host.userName);
    const synced = await back.client.timeout(6000).emitWithAck("sync_game_state", { roomCode: privateCode });
    expect(synced?.ok, JSON.stringify(synced)).toBe(true);
    const restored = serverB.__rooms.get(privateCode);
    expect(restored).toBeTruthy();
    expect(restored!.isPrivate).toBe(true);
    expect(restored!.privateInviteeId).toBe(serverA.__rooms.get(privateCode)!.privateInviteeId);
  });

  it("na instância B, um estranho logado não assiste nem vê a sala particular recuperada", async () => {
    const res = await strangerB.client.timeout(6000).emitWithAck("spectate", { code: privateCode });
    expect(res?.error).toBeTruthy();
    const list = await strangerB.client.timeout(6000).emitWithAck("list_live_rooms", {});
    expect((list?.rooms ?? []).map((r: { code: string }) => r.code)).not.toContain(privateCode);
    await sleep(300);
    expect(strangerB.events).not.toContain("spectator_state");
    expect(serverB.__rooms.get(privateCode)!.spectators.size).toBe(0);
  });

  it("na instância B, um socket sem login não assiste à sala particular recuperada", async () => {
    let got = false;
    anonB.on("spectator_state", () => { got = true; });
    const res = await anonB.timeout(6000).emitWithAck("spectate", { code: privateCode });
    expect(res?.error).toBeTruthy();
    await sleep(300);
    expect(got).toBe(false);
  });

  it("depois de um REINÍCIO (memória vazia), a volta por RECONEXÃO também recupera a sala como particular", async () => {
    serverB.__rooms.delete(privateCode);
    const back = await connectAs(urlB, host.userId, host.userName);
    const res = await back.client.timeout(6000).emitWithAck("reconnect_game", {});
    expect(res?.success, JSON.stringify(res)).toBe(true);
    expect(serverB.__rooms.get(privateCode)?.isPrivate).toBe(true);
    const spect = await strangerB.client.timeout(6000).emitWithAck("spectate", { code: privateCode });
    expect(spect?.error).toBeTruthy();
    expect(serverB.__rooms.get(privateCode)!.spectators.size).toBe(0);
  });

  it("controle: a sala pública recuperada na instância B continua aberta para assistir", async () => {
    const back = await connectAs(urlB, publicHost.userId, publicHost.userName);
    const synced = await back.client.timeout(6000).emitWithAck("sync_game_state", { roomCode: publicCode });
    expect(synced?.ok, JSON.stringify(synced)).toBe(true);
    expect(serverB.__rooms.get(publicCode)?.isPrivate).toBe(false);
    const res = await strangerB.client.timeout(6000).emitWithAck("spectate", { code: publicCode });
    expect(res?.ok).toBe(true);
    await waitFor(() => strangerB.events.includes("spectator_state"), 3000, "o estado de espectador");
  });

  it("sem a linha da sala no banco, a privacidade não é presumida: a sala vale como particular", async () => {
    expect(await serverB.loadRoomPrivacy("ZZZZZZ")).toEqual({ isPrivate: true, privateInviteeId: null });
  });

  it("com o banco fora do ar, a sala também vale como particular", async () => {
    const getDbSpy = vi.spyOn(dbA, "getDb").mockResolvedValue(null);
    try {
      // A sala pública existe no banco; sem banco, a resposta é a de sala particular.
      expect(await serverA.loadRoomPrivacy(publicCode)).toEqual({ isPrivate: true, privateInviteeId: null });
      expect(getDbSpy).toHaveBeenCalled();
    } finally {
      getDbSpy.mockRestore();
    }
    expect(await serverA.loadRoomPrivacy(publicCode)).toEqual({ isPrivate: false, privateInviteeId: null });
  });
});
