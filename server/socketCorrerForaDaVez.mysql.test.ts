/**
 * PR #58, rodada 3 (P2-058-01): correr pelo servidor de verdade (sockets, MySQL real) quando o pé corre antes de a
 * mão jogar. A chance de Envido vale 2 enquanto ninguém jogou carta; depois da primeira carta, correr vale 1 (ou o
 * último Truco aceito). Cobre o botão Correr (`fold_hand`) fora da vez, o tempo esgotado antes e depois da primeira
 * carta, a meta fechada por uma desistência, a vista de quem reconecta e a corrida entre a jogada e a desistência.
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco NODE_EXTRA_CA_CERTS=/tmp/ca.pem \
 *     pnpm vitest run --no-file-parallelism server/socketCorrerForaDaVez.mysql.test.ts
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
import * as engine from "../shared/gameEngine";
import { mysqlTestUrl } from "./authMysqlTestHarness";

const TAG = `cfd58-${Date.now()}`.slice(0, 20);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

type Role = "p1" | "p2";
type View = { myRole: Role; turn: Role; myHand: { id: string }[]; phase: string; score: Record<Role, number>; foldPoints: number };
type Player = { client: ClientSocket; userId: number; userName: string; states: View[]; last: () => View };

describe.skipIf(!mysqlTestUrl)("correr da vez do pé (chance de Envido) pelo servidor (sockets, MySQL real)", () => {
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

  afterEach(() => { vi.restoreAllMocks(); });

  afterAll(async () => {
    for (const client of clients) client.close();
    for (const code of roomCodes) serverA.__rooms.delete(code);
    io.close();
    await new Promise(resolve => http.close(resolve));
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

  async function newPlayer(label: string): Promise<Player> {
    const d = (await dbA.getDb())!;
    seq += 1;
    const userName = `Jogador ${label}`;
    const [row] = await d.insert(users).values({ openId: `local:${TAG}-${seq}-${label}`, name: userName });
    userIds.push(row.insertId);
    const client = connectClient(url, { path: "/api/socketio", transports: ["websocket"], forceNew: true, reconnection: false });
    clients.push(client);
    await new Promise<void>(resolve => client.on("connect", () => resolve()));
    expect((await client.timeout(6000).emitWithAck("auth", { userId: row.insertId, userName }))?.success).toBe(true);
    const states: View[] = [];
    client.on("game_state", (state: View) => states.push(state));
    return { client, userId: row.insertId, userName, states, last: () => states[states.length - 1] };
  }

  /**
   * Partida 1×1 com a semente 1 (ninguém tem Flor, p1 é a mão e joga primeiro). Com `expiring`, a primeira vez da mão
   * nasce com o prazo quase vencido (faltam ~700 ms dos 30 s), para o tempo esgotado antes de qualquer carta.
   */
  async function openMatch(expiring = false) {
    const deal = engine.dealHand;
    vi.spyOn(engine, "dealHand").mockImplementation((state, deck) => {
      // Só a distribuição de início da sala ('waiting'): a próxima mão de outra sala, já agendada, passa direto.
      if (state.phase !== "waiting") return deal(state, deck);
      const dealt = deal(state, engine.makeDeckSeeded(1));
      return expiring ? { ...dealt, turnStartedAt: Date.now() - engine.TURN_TIMEOUT_MS + 700 } : dealt;
    });
    const host = await newPlayer("anfitrião");
    const guest = await newPlayer("convidado");
    const created = await host.client.timeout(6000).emitWithAck("create_room", { mode: "1v1" });
    expect(created?.success).toBe(true);
    const code = created.code as string;
    roomCodes.push(code);
    expect((await guest.client.timeout(6000).emitWithAck("join_room", { code }))?.success).toBe(true);
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && !(host.last()?.myHand?.length === 3 && guest.last()?.myHand?.length === 3)) await sleep(50);
    expect(host.last()?.turn).toBe("p1");
    const by: Record<Role, Player> = host.last().myRole === "p1" ? { p1: host, p2: guest } : { p1: guest, p2: host };
    return { code, by };
  }

  async function storedScore(code: string) {
    const d = (await dbA.getDb())!;
    const [row] = await d.select().from(activeOnlineGames).where(eq(activeOnlineGames.roomCode, code));
    return JSON.parse(row.stateJson) as { phase: string; winner?: Role; score: Record<Role, number> };
  }

  /** Espera a gravação mostrar a pontuação esperada (o tempo esgotado é gravado pelo temporizador do servidor). */
  async function waitScore(code: string, who: Role, pts: number) {
    const deadline = Date.now() + 6000;
    let after = await storedScore(code);
    while (Date.now() < deadline && after.score[who] !== pts) { await sleep(100); after = await storedScore(code); }
    return after;
  }

  /** Espera a última vista recebida pelo jogador satisfazer `ok` (a vista chega por evento, depois do ack). */
  async function viewAfter(p: Player, ok: (v: View) => boolean): Promise<View> {
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline && !(p.last() && ok(p.last()))) await sleep(50);
    expect(p.last() && ok(p.last()), "a vista do jogador chegou").toBe(true);
    return p.last();
  }

  /** Quem entra de novo (mesmo usuário, outro socket) recebe a vista da mesa pelo sync_game_state. */
  async function reconnectView(code: string, p: Player): Promise<View> {
    const client = connectClient(url, { path: "/api/socketio", transports: ["websocket"], forceNew: true, reconnection: false });
    clients.push(client);
    await new Promise<void>(resolve => client.on("connect", () => resolve()));
    expect((await client.timeout(6000).emitWithAck("auth", { userId: p.userId, userName: p.userName }))?.success).toBe(true);
    const views: View[] = [];
    client.on("game_state", (state: View) => views.push(state));
    await client.timeout(6000).emitWithAck("sync_game_state", { roomCode: code });
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline && views.length === 0) await sleep(50);
    expect(views.length, "a vista chegou").toBeGreaterThan(0);
    return views[views.length - 1];
  }

  it("pé corre antes de a mão jogar: a mão leva 2 (chance de Envido aberta)", async () => {
    const { code, by } = await openMatch();
    expect(by.p2.last().foldPoints).toBe(2);
    // O pé não é a vez, e mesmo assim pode correr.
    expect(by.p1.last().turn).toBe("p1");
    expect((await by.p2.client.timeout(6000).emitWithAck("fold_hand", {}))?.ok).toBe(true);
    const after = await storedScore(code);
    expect(after.score).toEqual({ p1: 2, p2: 0 });
  });

  it("depois de a mão jogar a primeira carta, sem Envido, correr vale 1", async () => {
    const { code, by } = await openMatch();
    const cardId = by.p1.last().myHand[0].id;
    expect((await by.p1.client.timeout(6000).emitWithAck("play_card", { cardId }))?.ok).toBe(true);
    // A vista do pé chega depois do ack: espera a vez dele antes de ler a pontuação de correr.
    expect((await viewAfter(by.p2, v => v.turn === "p2")).foldPoints).toBe(1);
    expect((await by.p2.client.timeout(6000).emitWithAck("fold_hand", {}))?.ok).toBe(true);
    expect((await storedScore(code)).score).toEqual({ p1: 1, p2: 0 });
  });

  it("tempo esgotado antes de qualquer carta: a mão perde a vez e o pé leva 2", async () => {
    const { code, by } = await openMatch(true);
    expect(serverA.__rooms.get(code)!.state!.turn).toBe("p1");
    const after = await waitScore(code, "p2", 2);
    expect(after.score).toEqual({ p1: 0, p2: 2 });
    await sleep(600); // nada soma de novo depois do tempo esgotado
    expect((await storedScore(code)).score).toEqual({ p1: 0, p2: 2 });
  }, 15_000);

  it("tempo esgotado depois da primeira carta da mão: o pé perde a vez e a mão leva 1", async () => {
    const { code, by } = await openMatch();
    const cardId = by.p1.last().myHand[0].id;
    // Só a jogada da mão ganha a vez quase vencida: o pé tem ~700 ms. playCard devolve { state, ... }: o prazo vai no state.
    const real = engine.playCard;
    vi.spyOn(engine as any, "playCard").mockImplementationOnce((...args: unknown[]) => {
      const result = (real as (...a: unknown[]) => { state: engine.GameState })(...args);
      return { ...result, state: { ...result.state, turnStartedAt: Date.now() - engine.TURN_TIMEOUT_MS + 700 } };
    });
    expect((await by.p1.client.timeout(6000).emitWithAck("play_card", { cardId }))?.ok).toBe(true);
    expect(serverA.__rooms.get(code)!.state!.turn).toBe("p2");
    const after = await waitScore(code, "p1", 1);
    expect(after.score).toEqual({ p1: 1, p2: 0 });
    await sleep(600);
    expect((await storedScore(code)).score).toEqual({ p1: 1, p2: 0 });
  }, 15_000);

  it("correr que alcança a meta (16 + 2 = 18) encerra a partida uma vez, com a mão vencedora", async () => {
    const { code, by } = await openMatch();
    const room = serverA.__rooms.get(code)!;
    room.state = { ...room.state!, score: { p1: 16, p2: 0 } };
    expect((await by.p2.client.timeout(6000).emitWithAck("fold_hand", {}))?.ok).toBe(true);
    const after = await storedScore(code);
    expect(after.phase).toBe("game_over");
    expect(after.winner).toBe("p1");
    expect(after.score).toEqual({ p1: 18, p2: 0 });
    expect((await by.p2.client.timeout(6000).emitWithAck("fold_hand", {}))?.ok).not.toBe(true);
    expect((await storedScore(code)).score).toEqual({ p1: 18, p2: 0 });
  });

  it("quem reconecta vê 2 antes da primeira carta e 1 depois dela", async () => {
    const { code, by } = await openMatch();
    expect((await reconnectView(code, by.p2)).foldPoints).toBe(2);
    const cardId = by.p1.last().myHand[0].id;
    expect((await by.p1.client.timeout(6000).emitWithAck("play_card", { cardId }))?.ok).toBe(true);
    const view = await reconnectView(code, by.p2);
    expect(view.myRole).toBe("p2");
    expect(view.foldPoints).toBe(1);
  });

  // A jogada da mão e a desistência do pé chegam juntas, por sockets diferentes: a ordem de chegada não é fixa, então
  // a ordem de envio alterna entre as rodadas. As duas passam pela mesma fila da sala: ou a desistência vem primeiro
  // (vale 2, e a jogada da mão é recusada), ou a jogada vem primeiro (vale 1). Nunca as duas somas.
  it("corrida entre a jogada da mão e a desistência do pé: um resultado consistente, sem soma dupla (10 vezes)", async () => {
    for (let round = 0; round < 10; round++) {
      const { code, by } = await openMatch();
      const cardId = by.p1.last().myHand[0].id;
      const playCall = () => by.p1.client.timeout(6000).emitWithAck("play_card", { cardId });
      const foldCall = () => by.p2.client.timeout(6000).emitWithAck("fold_hand", {});
      const playFirst = round % 2 === 0;
      const results = await Promise.all(playFirst ? [playCall(), foldCall()] : [foldCall(), playCall()]);
      const played = playFirst ? results[0] : results[1];
      const folded = playFirst ? results[1] : results[0];      expect(folded?.ok, `rodada ${round}: a desistência foi aceita`).toBe(true);
      const expected = played?.ok ? 1 : 2;
      const after = await waitScore(code, "p1", expected);
      expect(after.score, `rodada ${round}: jogada ${played?.ok ? "antes" : "depois"} da desistência`).toEqual({ p1: expected, p2: 0 });
      await sleep(150);
      expect((await storedScore(code)).score, `rodada ${round}: nada soma depois`).toEqual({ p1: expected, p2: 0 });
    }
  }, 120_000);
});
