/**
 * Rodada 7 da auditoria do PR 17 (P2-17-18), contra um MySQL local de verdade: a gravação
 * versionada do 1×1 quando outra instância já gravou na frente.
 *
 * Duas instâncias do servidor não compartilham memória: cada uma tem a sua cópia da sala e
 * só o snapshot do banco é comum. Aqui as duas cópias são montadas à mão (roomFromSnapshot,
 * a mesma que uma instância faz ao hidratar a partida) e a ordem das gravações é fixa. Os
 * cenários com sockets de verdade (duas instâncias, eventos recebidos) ficam em
 * scripts/repro-1v1-duas-instancias.mjs.
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco \
 *     pnpm vitest run --no-file-parallelism server/socketRodada7.mysql.test.ts
 */
import mysql from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { callTruco, createGameState, dealHand, fold, playCard, refuseTruco, type GameState } from "../shared/gameEngine";
import { activeOnlineGames, onlineRooms, users } from "../drizzle/schema";
import { eq } from "drizzle-orm";
import { getDb } from "./db";
import { readOnlineResult } from "./onlineResults";
import { persistRoomState, roomFromSnapshot } from "./socketServer";
import { mysqlTestUrl } from "./authMysqlTestHarness";

const TAG = `r7s-${Date.now()}`.slice(0, 24);

describe.skipIf(!mysqlTestUrl)("Rodada 7: 1×1 entre instâncias, gravação versionada (MySQL real)", () => {
  let conn: mysql.Connection;
  const userIds: number[] = [];
  const roomCodes: string[] = [];
  let seq = 0;
  const saved = { VITEST: process.env.VITEST, NODE_ENV: process.env.NODE_ENV, DATABASE_URL: process.env.DATABASE_URL };

  beforeAll(async () => {
    // getDb() se desliga dentro do vitest para proteger o banco gerenciado; aqui, e só aqui,
    // ele é ligado de propósito contra o MySQL local indicado (como nos outros testes MySQL).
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

  /**
   * Partida 1×1 gravada em andamento (versão 1), com as duas cópias (X e Y) lidas dela,
   * como duas instâncias que hidratam a mesma partida. A vez é do p1.
   */
  async function openGame(score = { p1: 0, p2: 0 }) {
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
    const state: GameState = { ...dealHand(createGameState()), score, turn: "p1", turnStartedAt: Date.now() };
    expect(state.phase).toBe("playing");
    await d.insert(onlineRooms).values({ code, hostId: ids[0], hostName: "Jogador a", guestId: ids[1], guestName: "Jogador b", status: "playing" });
    await d.insert(activeOnlineGames).values({
      roomCode: code, player1Id: ids[0], player1Name: "Jogador a", player2Id: ids[1], player2Name: "Jogador b",
      stateJson: JSON.stringify(state), version: 1, status: "active", lastEventId: "start",
    });
    const snapshot = (await d.select().from(activeOnlineGames).where(eq(activeOnlineGames.roomCode, code)))[0];
    return { code, x: roomFromSnapshot(snapshot), y: roomFromSnapshot(snapshot) };
  }

  const row = async (code: string) => {
    const [rows] = await conn.query("SELECT version, status, lastEventId, stateJson FROM activeOnlineGames WHERE roomCode = ?", [code]);
    return (rows as { version: number; status: string; lastEventId: string; stateJson: string }[])[0];
  };

  /** O p1 pede truco e o p2 corre: com o placar 11×0, o p1 fecha a partida em 12×0. */
  function finishByRefusal(state: GameState) {
    const refused = refuseTruco(callTruco(state, "p1"), "p2");
    expect(refused.gameWinner).toBe("p1");
    return refused.state;
  }

  it("jogada gravada por X antes do tempo esgotado de Y: o tempo de Y perde a versão e a cópia de Y fica com a jogada", async () => {
    const { code, x, y } = await openGame();
    // X grava a jogada do p1 (versão 1 → 2).
    const card = x.state!.hands.p1[0];
    x.state = playCard(x.state!, "p1", card.id).state;
    await expect(persistRoomState(x, `play_card:${card.id}`)).resolves.toBe(true);
    // Y, ainda na versão 1, esgota o tempo do p1 e tenta gravar o desistir.
    y.state = { ...fold(y.state!, "p1").state, phase: "between_hands" } as GameState;
    await expect(persistRoomState(y, "turn_timeout")).resolves.toBe(false);
    const stored = await row(code);
    expect(stored).toMatchObject({ version: 2, status: "active", lastEventId: `play_card:${card.id}` });
    // A cópia de Y deixou o desistir que não foi gravado e ficou com a jogada de X.
    expect(y.snapshotVersion).toBe(2);
    expect(y.state).toEqual(JSON.parse(stored.stateJson));
    expect(y.state!.score).toEqual({ p1: 0, p2: 0 });
  });

  it("fim gravado por X e tempo esgotado de Y com outro resultado: o banco não muda e Y fica com o fim gravado", async () => {
    const { code, x, y } = await openGame({ p1: 11, p2: 0 });
    x.state = finishByRefusal(x.state!);
    await expect(persistRoomState(x, "game_over:p1")).resolves.toBe(true);
    const finished = await row(code);
    expect(finished.status).toBe("finished");
    expect(readOnlineResult(finished.stateJson)?.obligation.winner).toBe("p1");

    // Y, atrasada, esgota o tempo do p1: o adversário ganharia 2 pontos (11×2, chance de Envido aberta), outro resultado.
    y.state = { ...fold(y.state!, "p1").state, phase: "between_hands" } as GameState;
    expect(y.state!.score).toEqual({ p1: 11, p2: 2 });
    await expect(persistRoomState(y, "turn_timeout")).resolves.toBe(false);

    // O banco ficou igual: mesma versão, mesmo fim, mesma obrigação do resultado.
    expect(await row(code)).toEqual(finished);
    // A cópia de Y adotou o fim gravado. Antes ela ficava com o 11×1 que ninguém gravou, e
    // era esse estado que os jogadores de Y viam, sem game_over.
    expect(y.state!.phase).toBe("game_over");
    expect(y.state!.winner).toBe("p1");
    expect(y.state!.score).toEqual({ p1: 12, p2: 0 });
    expect(y.snapshotVersion).toBe(finished.version);
  });

  it("o mesmo fim em X e em Y: uma gravação só, e Y adota a obrigação gravada", async () => {
    const { code, x, y } = await openGame({ p1: 11, p2: 0 });
    const end = finishByRefusal(x.state!);
    x.state = end;
    y.state = end;
    await expect(persistRoomState(x, "game_over:p1")).resolves.toBe(true);
    const finished = await row(code);
    // Y chega ao mesmo fim: a linha já está encerrada, nada é gravado e Y adota a obrigação.
    await expect(persistRoomState(y, "game_over:p1")).resolves.toBe(true);
    expect(await row(code)).toEqual(finished);
    expect(y.resultObligation).toEqual(readOnlineResult(finished.stateJson)!.obligation);
    expect(y.resultObligation).toEqual(x.resultObligation);
    const [games] = await conn.query("SELECT COUNT(*) AS total FROM activeOnlineGames WHERE roomCode = ?", [code]);
    expect(Number((games as { total: number }[])[0].total)).toBe(1);
  });

  it("marca de retorno de Y entre duas mãos: X perde a versão ao distribuir, adota a mão encerrada e a próxima gravação segue sobre ela", async () => {
    const { code, x, y } = await openGame({ p1: 5, p2: 3 });
    // X encerra a mão (fica entre mãos) e grava.
    x.state = { ...x.state!, phase: "between_hands" } as GameState;
    await expect(persistRoomState(x, "play_card:fim-da-mao")).resolves.toBe(true);
    // Y só vê a mão encerrada (sincronização) e grava a marca de retorno do anfitrião.
    const [fresh] = await (await getDb())!.select().from(activeOnlineGames).where(eq(activeOnlineGames.roomCode, code));
    y.state = JSON.parse(fresh.stateJson) as GameState;
    y.snapshotVersion = fresh.version;
    await expect(persistRoomState(y, "reconnect:p1")).resolves.toBe(true);
    // X, que ainda está na versão 2, distribui a próxima mão: perde a versão para a marca.
    x.state = dealHand(x.state!);
    await expect(persistRoomState(x, "next_hand:play_card")).resolves.toBe(false);
    const mark = await row(code);
    expect(mark).toMatchObject({ version: 3, status: "active", lastEventId: "reconnect:p1" });
    // X adotou a versão da marca, ainda entre mãos: é daí que dealNextHand distribui de novo.
    expect(x.snapshotVersion).toBe(3);
    expect(x.state!.phase).toBe("between_hands");
    x.state = dealHand(x.state!);
    await expect(persistRoomState(x, "next_hand:resume")).resolves.toBe(true);
    expect(await row(code)).toMatchObject({ version: 4, status: "active", lastEventId: "next_hand:resume" });
    expect(JSON.parse((await row(code)).stateJson).phase).toBe("playing");
  });
});
