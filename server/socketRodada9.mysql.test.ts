/**
 * Rodada 9 da auditoria do PR 17 (P2-17-18, residual): um só controle de entrega do fim.
 *
 * `deliverPersistedFinish` conferia `finishDelivered` antes de uma consulta assíncrona ao
 * banco: duas chamadas concorrentes passavam pela conferência e entregavam o mesmo fim duas
 * vezes. Aqui as duas cópias da sala são montadas à mão (roomFromSnapshot, a mesma que uma
 * instância faz ao hidratar a partida), o fim é gravado por uma delas e a entrega é chamada
 * em paralelo. Os cenários com sockets de verdade (duas instâncias, mesa anterior com a
 * próxima já ativa) ficam em scripts/repro-1v1-duas-instancias.mjs.
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco \
 *     pnpm vitest run --no-file-parallelism server/socketRodada9.mysql.test.ts
 */
import mysql from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { callTruco, createGameState, dealHand, refuseTruco, type GameState } from "../shared/gameEngine";
import { activeOnlineGames, onlineRooms, users } from "../drizzle/schema";
import { eq } from "drizzle-orm";
import { getDb } from "./db";
import { __rooms, deliverPersistedFinish, deliverTableFinishToSocket, persistRoomState, roomFromSnapshot } from "./socketServer";
import { mysqlTestUrl } from "./authMysqlTestHarness";

const TAG = `r9s-${Date.now()}`.slice(0, 24);

describe.skipIf(!mysqlTestUrl)("Rodada 9: caminhos mistos de entrega do fim (MySQL real)", () => {
  let conn: mysql.Connection;
  const userIds: number[] = [];
  const roomCodes: string[] = [];
  let seq = 0;
  const saved = { VITEST: process.env.VITEST, NODE_ENV: process.env.NODE_ENV, DATABASE_URL: process.env.DATABASE_URL };

  beforeAll(async () => {
    // getDb() se desliga dentro do vitest; aqui, e só aqui, ele liga no MySQL local indicado.
    delete process.env.VITEST;
    process.env.NODE_ENV = "development";
    process.env.DATABASE_URL = mysqlTestUrl;
    conn = await mysql.createConnection(mysqlTestUrl!);
  });

  afterAll(async () => {
    for (const code of roomCodes) __rooms.delete(code);
    for (const code of roomCodes) {
      await conn.execute("DELETE FROM activeOnlineGames WHERE roomCode = ?", [code]);
      await conn.execute("DELETE FROM onlineRooms WHERE code = ?", [code]);
    }
    if (userIds.length) await conn.query(`DELETE FROM users WHERE id IN (${userIds.map(() => "?").join(",")})`, userIds);
    await conn.end();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  /** Partida 11×0 em andamento (versão 1) e as duas cópias (X e Y) lidas dela. */
  async function openGame() {
    const d = (await getDb())!;
    seq += 1;
    const code = `${TAG.slice(-5)}${seq}`.toUpperCase().slice(0, 10);
    roomCodes.push(code);
    const ids: number[] = [];
    for (const who of ["a", "b"]) {
      const [row] = await d.insert(users).values({ openId: `${TAG}-${seq}-${who}`, name: `Jogador ${who}` });
      ids.push(row.insertId);
      userIds.push(row.insertId);
    }
    const state: GameState = { ...dealHand(createGameState()), score: { p1: 11, p2: 0 }, turn: "p1", turnStartedAt: Date.now() };
    await d.insert(onlineRooms).values({ code, hostId: ids[0], hostName: "Jogador a", guestId: ids[1], guestName: "Jogador b", status: "playing" });
    await d.insert(activeOnlineGames).values({
      roomCode: code, player1Id: ids[0], player1Name: "Jogador a", player2Id: ids[1], player2Name: "Jogador b",
      stateJson: JSON.stringify(state), version: 1, status: "active", lastEventId: "start",
    });
    const snapshot = (await d.select().from(activeOnlineGames).where(eq(activeOnlineGames.roomCode, code)))[0];
    const y = roomFromSnapshot(snapshot);
    // A instância Y guarda a cópia da sala (é ela que as sincronizações e a entrega encontram).
    __rooms.set(code, y);
    return { code, ids, x: roomFromSnapshot(snapshot), y };
  }

  /**
   * Um `io` com sockets de mentira, só o que a entrega usa: quem está em cada sala e o que cada
   * conexão recebeu. `join` põe a conexão na sala; `leave` tira (como o socket.io).
   */
  function fakeIo() {
    const rooms = new Map<string, Set<string>>();
    const sockets = new Map<string, FakeSocket>();
    const io = { sockets: { adapter: { rooms }, sockets } };
    class FakeSocket {
      received: { event: string; data: unknown }[] = [];
      constructor(readonly id: string) { sockets.set(id, this); }
      emit(event: string, data: unknown) { this.received.push({ event, data }); return true; }
      async leave(code: string) { await Promise.resolve(); rooms.get(code)?.delete(this.id); }
      join(code: string) { if (!rooms.has(code)) rooms.set(code, new Set()); rooms.get(code)!.add(this.id); return this; }
      get finals() { return this.received.filter(e => e.event === "game_over"); }
    }
    return { io: io as never, socket: (id: string, code?: string) => { const s = new FakeSocket(id); if (code) s.join(code); return s; } };
  }

  async function finishInX() {
    const game = await openGame();
    game.x.state = refuseTruco(callTruco(game.x.state!, "p1"), "p2").state;
    await expect(persistRoomState(game.x, "game_over:p1")).resolves.toBe(true);
    return game;
  }

  const asSocket = (s: unknown) => s as never;

  it("individual, depois coletiva: o outro jogador recebe uma vez e quem pediu não repete", async () => {
    const { code, ids, y } = await finishInX();
    const { io, socket } = fakeIo();
    const a = socket("a1", code), b = socket("b1", code);
    expect(await deliverTableFinishToSocket(io, asSocket(a), ids[0], code)).toBe(true);
    await deliverPersistedFinish(io, y);
    await deliverPersistedFinish(io, y);
    expect(a.finals).toHaveLength(1);
    expect(b.finals).toHaveLength(1);
    expect(b.finals[0].data).toMatchObject({ roomCode: code, winner: "p1", score: { p1: 12, p2: 0 } });
  });

  it("coletiva, depois individual: a mesma conexão não repete, e uma conexão nova recebe de novo", async () => {
    const { code, ids, y } = await finishInX();
    const { io, socket } = fakeIo();
    const a = socket("a1", code), b = socket("b1", code);
    await deliverPersistedFinish(io, y);
    expect(a.finals).toHaveLength(1);
    expect(b.finals).toHaveLength(1);
    // Sincronizações do mesmo socket depois da entrega coletiva: nada de novo.
    expect(await deliverTableFinishToSocket(io, asSocket(a), ids[0], code)).toBe(true);
    expect(await deliverTableFinishToSocket(io, asSocket(a), ids[0], code)).toBe(true);
    expect(a.finals).toHaveLength(1);
    // O jogador reconecta: a conexão nova ainda recupera o resultado, uma vez só.
    const a2 = socket("a2");
    await deliverTableFinishToSocket(io, asSocket(a2), ids[0], code);
    await deliverTableFinishToSocket(io, asSocket(a2), ids[0], code);
    expect(a2.finals).toHaveLength(1);
  });

  it("concorrência entre os caminhos: cada conexão recebe o fim exatamente uma vez", async () => {
    const { code, ids, y } = await finishInX();
    const { io, socket } = fakeIo();
    const a = socket("a1", code), b = socket("b1", code), watcher = socket("w1", code);
    await Promise.all([
      deliverPersistedFinish(io, y),
      deliverTableFinishToSocket(io, asSocket(a), ids[0], code),
      deliverTableFinishToSocket(io, asSocket(a), ids[0], code),
      deliverPersistedFinish(io, y),
      deliverTableFinishToSocket(io, asSocket(b), ids[1], code),
    ]);
    expect([a.finals.length, b.finals.length, watcher.finals.length]).toEqual([1, 1, 1]);
  });

  it("quem não jogou a partida não recebe nada pelo caminho individual", async () => {
    const { code, y } = await finishInX();
    const { io, socket } = fakeIo();
    const stranger = socket("s1");
    expect(await deliverTableFinishToSocket(io, asSocket(stranger), 999999999, code)).toBe(false);
    expect(stranger.finals).toHaveLength(0);
    // E a entrega individual a um terceiro não consome a coletiva dos jogadores.
    const a = socket("a1", code);
    await deliverPersistedFinish(io, y);
    expect(a.finals).toHaveLength(1);
  });

  it("nada é gravado nem liquidado por esses caminhos", async () => {
    const { code, ids, y } = await finishInX();
    const before = (await conn.query("SELECT COUNT(*) AS n FROM onlineMatches WHERE roomCode = ?", [code]) as any)[0][0].n;
    const { io, socket } = fakeIo();
    const a = socket("a1", code);
    await deliverTableFinishToSocket(io, asSocket(a), ids[0], code);
    await deliverPersistedFinish(io, y);
    const after = (await conn.query("SELECT COUNT(*) AS n FROM onlineMatches WHERE roomCode = ?", [code]) as any)[0][0].n;
    expect(after).toBe(before);
  });
});
