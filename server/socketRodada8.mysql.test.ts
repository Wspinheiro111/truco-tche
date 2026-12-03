/**
 * Rodada 8 da auditoria do PR 17 (P2-17-18, residual): entrega do fim gravado.
 *
 * `deliverPersistedFinish` conferia `finishDelivered` antes de uma consulta assíncrona ao
 * banco: duas chamadas concorrentes passavam pela conferência e entregavam o mesmo fim duas
 * vezes. Aqui as duas cópias da sala são montadas à mão (roomFromSnapshot, a mesma que uma
 * instância faz ao hidratar a partida), o fim é gravado por uma delas e a entrega é chamada
 * em paralelo. Os cenários com sockets de verdade (duas instâncias, mesa anterior com a
 * próxima já ativa) ficam em scripts/repro-1v1-duas-instancias.mjs.
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco \
 *     pnpm vitest run --no-file-parallelism server/socketRodada8.mysql.test.ts
 */
import mysql from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { callTruco, createGameState, dealHand, refuseTruco, type GameState } from "../shared/gameEngine";
import { activeOnlineGames, onlineRooms, users } from "../drizzle/schema";
import { eq } from "drizzle-orm";
import { getDb } from "./db";
import { deliverPersistedFinish, persistRoomState, roomFromSnapshot } from "./socketServer";
import { mysqlTestUrl } from "./authMysqlTestHarness";

const TAG = `r8s-${Date.now()}`.slice(0, 24);

describe.skipIf(!mysqlTestUrl)("Rodada 8: entrega do fim gravado (MySQL real)", () => {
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
    return { code, x: roomFromSnapshot(snapshot), y: roomFromSnapshot(snapshot) };
  }

  /** Um `io` com uma conexão em cada sala pedida; `emitted` lista o que ela recebeu. */
  function fakeIo(...codes: string[]) {
    const emitted: { room: string; event: string; data: unknown }[] = [];
    const rooms = new Map<string, Set<string>>();
    const sockets = new Map<string, { emit: (event: string, data: unknown) => boolean }>();
    for (const code of codes) {
      rooms.set(code, new Set([`s-${code}`]));
      sockets.set(`s-${code}`, { emit: (event, data) => { emitted.push({ room: code, event, data }); return true; } });
    }
    return { io: { sockets: { adapter: { rooms }, sockets } } as never, emitted };
  }

  async function finishInX() {
    const game = await openGame();
    game.x.state = refuseTruco(callTruco(game.x.state!, "p1"), "p2").state;
    await expect(persistRoomState(game.x, "game_over:p1")).resolves.toBe(true);
    return game;
  }

  it("duas chamadas concorrentes entregam o fim gravado uma vez só", async () => {
    const { code, y } = await finishInX();
    const { io, emitted } = fakeIo(code);
    await Promise.all([deliverPersistedFinish(io, y), deliverPersistedFinish(io, y), deliverPersistedFinish(io, y)]);
    const delivered = emitted.filter(e => e.event === "game_over");
    expect(delivered).toHaveLength(1);
    expect(delivered[0].room).toBe(code);
    expect(delivered[0].data).toMatchObject({ roomCode: code, winner: "p1", score: { p1: 12, p2: 0 } });
    expect(y.finishDelivered).toBe(true);
  });

  it("uma chamada depois da entrega não repete o fim", async () => {
    const { code, y } = await finishInX();
    const { io, emitted } = fakeIo(code);
    await deliverPersistedFinish(io, y);
    await deliverPersistedFinish(io, y);
    expect(emitted.filter(e => e.event === "game_over")).toHaveLength(1);
  });

  it("sem fim gravado a entrega não marca nada e uma chamada seguinte ainda entrega", async () => {
    const { code, x, y } = await openGame();
    const { io, emitted } = fakeIo(code);
    // A partida ainda está em andamento: nada a entregar, e a tentativa não pode travar a seguinte.
    await Promise.all([deliverPersistedFinish(io, y), deliverPersistedFinish(io, y)]);
    expect(emitted).toHaveLength(0);
    expect(y.finishDelivered).toBeFalsy();
    x.state = refuseTruco(callTruco(x.state!, "p1"), "p2").state;
    await expect(persistRoomState(x, "game_over:p1")).resolves.toBe(true);
    await deliverPersistedFinish(io, y);
    expect(emitted.filter(e => e.event === "game_over" && e.room === code)).toHaveLength(1);
  });
});
