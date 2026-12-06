/**
 * P2-23-16 (rodada 4 do PR #23): o retorno de quem volta por OUTRA instância. Duas cópias
 * independentes do servidor real (cada uma com a sua memória de salas, o seu servidor HTTP e o
 * seu socket.io, como duas instâncias do Autoscale) sobre o MESMO MySQL. A partida começa na
 * instância A; o jogador cai, e quem guarda o prazo de abandono é a A. O jogador volta pela
 * instância B, por sincronização, sem fazer nenhuma jogada depois.
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco \
 *     pnpm vitest run --no-file-parallelism server/socketDuasInstancias.mysql.test.ts
 *
 * O mesmo cenário com dois PROCESSOS do servidor está em `scripts/repro-rodada4-duas-instancias.mjs`.
 */
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { io as connectClient, type Socket as ClientSocket } from "socket.io-client";
import mysql from "mysql2/promise";
import type { Server } from "socket.io";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { activeOnlineGames, users } from "../drizzle/schema";
import { eq } from "drizzle-orm";
import * as dbA from "./db";
import * as serverA from "./socketServer";
import { mysqlTestUrl } from "./authMysqlTestHarness";

const TAG = `dup-${Date.now()}`.slice(0, 20);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

type View = { myRole: "p1" | "p2"; turn: "p1" | "p2"; myHand: { id: string }[]; roomCode: string; synchronized?: boolean; reconnected?: boolean };
type Player = { client: ClientSocket; userId: number; userName: string; states: View[]; events: string[]; last: () => View };

describe.skipIf(!mysqlTestUrl)("retorno por outra instância (duas cópias do servidor, MySQL real, sockets de verdade)", () => {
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
    // A segunda instância: outra cópia do módulo (memória, mapas e cronômetros próprios), o mesmo banco.
    vi.resetModules();
    serverB = await import("./socketServer");
    expect(serverB.__rooms).not.toBe(serverA.__rooms);
    httpB = createServer();
    ioB = serverB.initSocketServer(httpB);
    await new Promise<void>(resolve => httpB.listen(0, "127.0.0.1", resolve));
    urlB = `http://127.0.0.1:${(httpB.address() as AddressInfo).port}`;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    serverA.configureWalkoverForTests(null);
    serverB.configureWalkoverForTests(null);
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
      await conn.execute("DELETE FROM onlineRooms WHERE code = ?", [code]);
    }
    if (userIds.length) await conn.query(`DELETE FROM users WHERE id IN (${userIds.map(() => "?").join(",")})`, userIds);
    await conn.end();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  async function connectAs(url: string, userId: number, userName: string): Promise<Player> {
    const client = connectClient(url, { path: "/api/socketio", transports: ["websocket"], forceNew: true, reconnection: false });
    clients.push(client);
    await new Promise<void>(resolve => client.on("connect", () => resolve()));
    const auth = await client.timeout(6000).emitWithAck("auth", { userId, userName });
    expect(auth?.success).toBe(true);
    const states: View[] = [];
    const events: string[] = [];
    client.on("game_state", (state: View) => states.push(state));
    for (const name of ["game_over", "opponent_disconnected", "opponent_disconnected_temp", "opponent_reconnected"]) client.on(name, () => events.push(name));
    return { client, userId, userName, states, events, last: () => states[states.length - 1] };
  }

  async function newPlayer(url: string, label: string) {
    const d = (await dbA.getDb())!;
    seq += 1;
    const userName = `Jogador ${label}`;
    const [row] = await d.insert(users).values({ openId: `local:${TAG}-${seq}-${label}`, name: userName });
    userIds.push(row.insertId);
    return connectAs(url, row.insertId, userName);
  }

  /** A partida começa na instância A (os dois jogadores ligados a ela). */
  async function openMatchOnA() {
    const host = await newPlayer(urlA, "anfitrião");
    const guest = await newPlayer(urlA, "convidado");
    const created = await host.client.timeout(6000).emitWithAck("create_room", { mode: "1v1" });
    expect(created?.success).toBe(true);
    const code = created.code as string;
    roomCodes.push(code);
    expect((await guest.client.timeout(6000).emitWithAck("join_room", { code }))?.success).toBe(true);
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && !(host.last()?.myHand?.length === 3 && guest.last()?.myHand?.length === 3)) await sleep(50);
    expect(host.last()?.myHand).toHaveLength(3);
    expect(guest.last()?.myHand).toHaveLength(3);
    return { code, host, guest };
  }

  async function stored(code: string) {
    const d = (await dbA.getDb())!;
    const [row] = await d.select().from(activeOnlineGames).where(eq(activeOnlineGames.roomCode, code));
    return row;
  }

  async function drop(player: Player) {
    player.client.close();
    await sleep(250); // a instância A percebe a queda e arma o prazo
  }

  it("quem volta por SINCRONIZAÇÃO em outra instância, sem jogar depois, não perde por W.O. na instância que guarda o prazo", async () => {
    serverA.configureWalkoverForTests({ graceMs: 1200, retryMs: 300 });
    const { code, host, guest } = await openMatchOnA();
    const role = host.last().myRole;
    await drop(host);
    expect(serverA.__rooms.get(code)!.disconnectedPlayers.has(role)).toBe(true);
    // O jogador volta pela instância B (a B nunca viu a sala): sincronização, nenhuma jogada depois.
    const back = await connectAs(urlB, host.userId, host.userName);
    const synced = await back.client.timeout(6000).emitWithAck("sync_game_state", { roomCode: code });
    expect(synced?.ok).toBe(true);
    await sleep(100);
    // A volta ficou gravada, com confirmação: a marca do retorno está no banco.
    const afterReturn = await stored(code);
    expect(role === "p1" ? afterReturn.player1ReconnectedAt : afterReturn.player2ReconnectedAt).toBeTruthy();
    expect(afterReturn.lastEventId).toBe(`reconnect:${role}`);
    expect(serverB.__rooms.get(code)!.playerMap[role]).toBe(back.client.id);
    // Passa do prazo da instância A (1,2 s) e das tentativas seguintes.
    await sleep(2600);
    const final = await stored(code);
    expect(final.status).toBe("active");
    expect(guest.events).not.toContain("game_over");
    expect(guest.events).not.toContain("opponent_disconnected");
    expect(back.events).not.toContain("game_over");
    // A cópia da A adotou o estado gravado e já não espera o jogador.
    expect(serverA.__rooms.get(code)!.disconnectedPlayers.has(role)).toBe(false);
    expect(serverA.__rooms.get(code)!.snapshotVersion).toBe(final.version);
  });

  it("quem volta por RECONEXÃO em outra instância continua protegido (a marca é a mesma)", async () => {
    serverA.configureWalkoverForTests({ graceMs: 1200, retryMs: 300 });
    const { code, host, guest } = await openMatchOnA();
    const role = host.last().myRole;
    await drop(host);
    const back = await connectAs(urlB, host.userId, host.userName);
    const reconnected = await back.client.timeout(6000).emitWithAck("reconnect_game", {});
    expect(reconnected).toMatchObject({ success: true, role });
    await sleep(2200);
    expect((await stored(code)).status).toBe("active");
    expect(guest.events).not.toContain("game_over");
  });

  it("quem NÃO volta perde por W.O. na instância que guarda o prazo, e quem chega depois pela outra instância recebe o fim", async () => {
    serverA.configureWalkoverForTests({ graceMs: 700, retryMs: 300 });
    const { code, host, guest } = await openMatchOnA();
    await drop(host);
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline && (await stored(code)).status !== "finished") await sleep(100);
    expect((await stored(code)).status).toBe("finished");
    expect(guest.events).toContain("game_over");
    // O jogador chega tarde pela instância B: recebe o fim gravado, uma vez, e a partida não reabre.
    const late = await connectAs(urlB, host.userId, host.userName);
    const synced = await late.client.timeout(6000).emitWithAck("sync_game_state", { roomCode: code });
    expect(synced).toEqual({ finished: true });
    await sleep(200);
    expect(late.events.filter(name => name === "game_over")).toHaveLength(1);
    expect((await stored(code)).status).toBe("finished");
  });

  it("a corrida no prazo: o fim do W.O. segurado na A e a marca de retorno gravada pela B na mesma versão — só uma vence, e a que vence é a marca", async () => {
    serverA.configureWalkoverForTests({ graceMs: 600, retryMs: 300 });
    const { code, host, guest } = await openMatchOnA();
    const role = host.last().myRole;
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let reached!: () => void;
    const reachedFinish = new Promise<void>(resolve => { reached = resolve; });
    let claimed = false;
    const original = dbA.updateActiveOnlineGame;
    vi.spyOn(dbA, "updateActiveOnlineGame").mockImplementation(async (roomCode, expectedVersion, patch) => {
      if (roomCode === code && String(patch.lastEventId).startsWith("game_over:") && !claimed) {
        claimed = true;
        reached();
        await held;
      }
      return original(roomCode, expectedVersion, patch);
    });
    await drop(host);
    // O prazo venceu na A, que já confirmou que nenhuma marca existe e está a ponto de gravar o fim.
    await reachedFinish;
    const back = await connectAs(urlB, host.userId, host.userName);
    expect((await back.client.timeout(6000).emitWithAck("sync_game_state", { roomCode: code }))?.ok).toBe(true);
    expect((await stored(code)).lastEventId).toBe(`reconnect:${role}`);
    release();
    // A gravação do fim, sobre uma versão que já mudou, não vale; a nova tentativa vê a marca e desiste.
    await sleep(1800);
    expect((await stored(code)).status).toBe("active");
    expect(guest.events).not.toContain("game_over");
    expect(guest.events).not.toContain("opponent_disconnected");
    expect(serverA.__rooms.get(code)!.state!.phase).not.toBe("game_over");
  });

  it("a sincronização periódica da MESMA conexão não grava marca nem sobe a versão", async () => {
    const { code, host } = await openMatchOnA();
    const before = (await stored(code)).version;
    for (let i = 0; i < 4; i++) expect((await host.client.timeout(6000).emitWithAck("sync_game_state", { roomCode: code }))?.ok).toBe(true);
    expect((await stored(code)).version).toBe(before);
  });
});
