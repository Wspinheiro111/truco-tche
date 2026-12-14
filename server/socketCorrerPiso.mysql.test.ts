/**
 * PR #49, rodada 2 (P3-49-01): correr pelo servidor de verdade (sockets, MySQL real) respeita o último
 * Truco aceito, tanto pelo botão Correr (`fold_hand`) quanto pelo tempo esgotado (`turn_timeout`).
 * Regra do Will (2026-12-13): Truco pedido 1, aceito 2; Retruco pedido 2, aceito 3; Vale Quatro pedido 3, aceito 4.
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco NODE_EXTRA_CA_CERTS=/tmp/ca.pem \
 *     pnpm vitest run --no-file-parallelism server/socketCorrerPiso.mysql.test.ts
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

const TAG = `cp49-${Date.now()}`.slice(0, 20);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

type Role = "p1" | "p2";
type View = { myRole: Role; turn: Role; myHand: { id: string }[]; phase: string; score: Record<Role, number> };
type Player = { client: ClientSocket; userId: number; userName: string; states: View[]; last: () => View };
type Step = [Role, "call_truco" | "accept_truco" | "raise_truco"];

describe.skipIf(!mysqlTestUrl)("correr pelo servidor respeita o último Truco aceito (sockets, MySQL real)", () => {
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

  /** Semente 1: ninguém tem Flor e p1 começa. Devolve os jogadores pelo papel. */
  async function openMatch() {
    const deal = engine.dealHand;
    vi.spyOn(engine, "dealHand").mockImplementationOnce(state => deal(state, engine.makeDeckSeeded(1)));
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
    const state = JSON.parse(row.stateJson) as { phase: string; score: Record<Role, number> };
    return state;
  }

  async function play(by: Record<Role, Player>, steps: Step[]) {
    for (const [who, event] of steps) {
      const r = await by[who].client.timeout(6000).emitWithAck(event, {});
      expect(r?.ok, `${who} ${event}: ${r?.error ?? ""}`).toBe(true);
    }
  }

  const T: Step = ["p1", "call_truco"];
  const CASES: { name: string; steps: Step[]; folder: Role; winner: Role; pts: number }[] = [
    { name: "Truco pedido (chance de Envido aberta)", steps: [T], folder: "p2", winner: "p1", pts: 2 },
    // Antes da primeira carta, quem não tem a vez (o mão ainda não jogou) corre por 2: a chance de Envido está aberta.
    { name: "sem Truco, antes da primeira carta, fora da vez", steps: [], folder: "p2", winner: "p1", pts: 2 },
    { name: "Truco aceito", steps: [T, ["p2", "accept_truco"]], folder: "p1", winner: "p2", pts: 2 },
    { name: "Retruco pedido", steps: [T, ["p2", "raise_truco"]], folder: "p1", winner: "p2", pts: 2 },
    { name: "Retruco aceito", steps: [T, ["p2", "raise_truco"], ["p1", "accept_truco"]], folder: "p2", winner: "p1", pts: 3 },
    { name: "Vale Quatro pedido", steps: [T, ["p2", "raise_truco"], ["p1", "raise_truco"]], folder: "p2", winner: "p1", pts: 3 },
    { name: "Vale Quatro aceito", steps: [T, ["p2", "raise_truco"], ["p1", "raise_truco"], ["p2", "accept_truco"]], folder: "p1", winner: "p2", pts: 4 },
  ];

  for (const c of CASES) {
    it(`fold_hand com ${c.name}: ${c.winner} ganha ${c.pts}`, async () => {
      const { code, by } = await openMatch();
      await play(by, c.steps);
      expect((await by[c.folder].client.timeout(6000).emitWithAck("fold_hand", {}))?.ok).toBe(true);
      const after = await storedScore(code);
      expect(after.score[c.winner]).toBe(c.pts);
      expect(after.score[c.folder]).toBe(0);
      // Um segundo Correr na mesma mão é recusado e não soma.
      const again = await by[c.folder].client.timeout(6000).emitWithAck("fold_hand", {});
      expect(again?.ok).not.toBe(true);
      expect((await storedScore(code)).score).toEqual(after.score);
    });
  }

  // Depois da primeira carta (o mão jogou sem pedir Envido), a chance de Envido já passou: correr vale 1, não 2.
  it("fold_hand depois da primeira carta, sem Truco, vale 1 (a chance de Envido passou)", async () => {
    const { code, by } = await openMatch();
    const card = by.p1.last().myHand[0];
    const played = await by.p1.client.timeout(6000).emitWithAck("play_card", { cardId: card.id });
    expect(played?.ok, `${played?.error ?? ""}`).toBe(true);
    expect((await by.p2.client.timeout(6000).emitWithAck("fold_hand", {}))?.ok).toBe(true);
    const after = await storedScore(code);
    expect(after.score).toEqual({ p1: 1, p2: 0 });
  });

  // Tempo esgotado: a última ação do caso nasce com a vez quase vencida (o prazo real é de 30 s). O jogador da vez
  // é quem "corre" pelo tempo; o servidor usa o mesmo fold() do motor.
  const TIMEOUT_CASES: { name: string; steps: Step[]; timedOut: Role; winner: Role; pts: number }[] = [
    { name: "Truco pedido (chance de Envido aberta)", steps: [T], timedOut: "p2", winner: "p1", pts: 2 },
    { name: "Truco aceito", steps: [T, ["p2", "accept_truco"]], timedOut: "p1", winner: "p2", pts: 2 },
    { name: "Retruco pedido", steps: [T, ["p2", "raise_truco"]], timedOut: "p1", winner: "p2", pts: 2 },
    // Aceito o Retruco, a vez volta a quem jogava antes do Truco (p1).
    { name: "Retruco aceito", steps: [T, ["p2", "raise_truco"], ["p1", "accept_truco"]], timedOut: "p1", winner: "p2", pts: 3 },
    { name: "Vale Quatro pedido", steps: [T, ["p2", "raise_truco"], ["p1", "raise_truco"]], timedOut: "p2", winner: "p1", pts: 3 },
    { name: "Vale Quatro aceito", steps: [T, ["p2", "raise_truco"], ["p1", "raise_truco"], ["p2", "accept_truco"]], timedOut: "p1", winner: "p2", pts: 4 },
  ];

  for (const c of TIMEOUT_CASES) {
    it(`turn_timeout com ${c.name}: ${c.winner} ganha ${c.pts}`, async () => {
      const { code, by } = await openMatch();
      const last = c.steps[c.steps.length - 1][1];
      const fnName = last === "call_truco" ? "callTruco" : last === "raise_truco" ? "raiseTruco" : "acceptTruco";
      const real = (engine as any)[fnName] as (...args: unknown[]) => engine.GameState;
      // Só a última ação ganha a vez quase vencida: faltam ~700 ms dos 30 s.
      await play(by, c.steps.slice(0, -1));
      vi.spyOn(engine as any, fnName).mockImplementationOnce((...args: unknown[]) => ({
        ...real(...args), turnStartedAt: Date.now() - engine.TURN_TIMEOUT_MS + 700,
      }));
      await play(by, c.steps.slice(-1));
      expect(serverA.__rooms.get(code)!.state!.turn).toBe(c.timedOut);
      const deadline = Date.now() + 6000;
      let after = await storedScore(code);
      while (Date.now() < deadline && after.score[c.winner] === 0) { await sleep(100); after = await storedScore(code); }
      expect(after.score[c.winner]).toBe(c.pts);
      expect(after.score[c.timedOut]).toBe(0);
      await sleep(600); // nada soma de novo depois do tempo esgotado
      expect((await storedScore(code)).score[c.winner]).toBe(c.pts);
    }, 15_000);
  }

  it("fold_hand que alcança a meta encerra a partida uma vez", async () => {
    const { code, by } = await openMatch();
    const room = serverA.__rooms.get(code)!;
    room.state = { ...room.state!, score: { p1: 16, p2: 0 } };
    await play(by, [T, ["p2", "raise_truco"], ["p1", "accept_truco"]]);
    expect((await by.p2.client.timeout(6000).emitWithAck("fold_hand", {}))?.ok).toBe(true);
    const after = await storedScore(code);
    expect(after.phase).toBe("game_over");
    expect(after.score.p1).toBe(19);
    expect((await by.p2.client.timeout(6000).emitWithAck("fold_hand", {}))?.ok).not.toBe(true);
    expect((await storedScore(code)).score).toEqual(after.score);
  });
});
