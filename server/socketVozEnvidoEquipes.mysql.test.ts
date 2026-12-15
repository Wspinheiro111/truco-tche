/**
 * PR #72, P2-072-01: nas duplas e nos trios, a fala do canto (negotiation_voice: "Quero" / "Não quero") sai ANTES do
 * resultado do Envido (envido_resolved), na mesma ordem do 1×1; o cliente toca a fala gravada e só então narra o
 * resultado. Servidor real (initSocketServer), sockets de verdade e MySQL local.
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco \
 *     pnpm vitest run --no-file-parallelism server/socketVozEnvidoEquipes.mysql.test.ts
 */
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { io as connectClient, type Socket as ClientSocket } from "socket.io-client";
import mysql from "mysql2/promise";
import type { Server } from "socket.io";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { users } from "../drizzle/schema";
import * as db from "./db";
import { __rooms, __teamRooms, initSocketServer } from "./socketServer";
import { mysqlTestUrl } from "./authMysqlTestHarness";

vi.setConfig({ testTimeout: 90_000 });

const TAG = `ve${Date.now()}`.slice(0, 20);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

type Card = { id: string };
type TeamView = {
  myRole: string; turn: string; myHand: Card[]; table: unknown[]; phase: string; roomCode: string;
  score: { A: number; B: number }; teams: Record<string, "A" | "B">; foldPoints?: number; canFold?: boolean;
  trucoLevel: number; team?: "A" | "B";
};
type FoldEvent = { folder: string; folderTeam: "A" | "B"; winnerName: string; reveal: { kind: string }; teamGame?: boolean; roomCode: string };
type Player = {
  client: ClientSocket; userId: number; userName: string; states: TeamView[]; folds: FoldEvent[];
  overs: Array<Record<string, unknown>>; last: () => TeamView; order: string[];
};

async function waitFor(condition: () => boolean | Promise<boolean>, ms: number, what = "a condição"): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await sleep(50);
  }
  throw new Error(`esperou ${ms} ms por ${what}`);
}

describe.skipIf(!mysqlTestUrl)("Ordem da fala e do resultado do Envido nas equipes: MySQL real, sockets de verdade", () => {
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
    io = initSocketServer(http);
    await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  });

  afterEach(() => { vi.restoreAllMocks(); });

  afterAll(async () => {
    for (const client of clients) client.close();
    for (const code of roomCodes) { __rooms.delete(code); __teamRooms.delete(code); }
    io.close();
    await new Promise(resolve => http.close(resolve));
    for (const code of roomCodes) {
      await conn.execute("DELETE FROM activeOnlineGames WHERE roomCode = ?", [code]);
      await conn.execute("DELETE FROM activeOnlineGamePlayers WHERE roomCode = ?", [code]);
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

  async function connectAs(userId: number, userName: string): Promise<Player> {
    const client = connectClient(url, { path: "/api/socketio", transports: ["websocket"], forceNew: true, reconnection: false });
    clients.push(client);
    await new Promise<void>(resolve => client.on("connect", () => resolve()));
    const auth = await client.timeout(6000).emitWithAck("auth", { userId, userName });
    expect(auth?.success).toBe(true);
    const states: TeamView[] = [];
    const folds: FoldEvent[] = [];
    const overs: Array<Record<string, unknown>> = [];
    client.on("game_state", (state: TeamView) => states.push(state));
    client.on("player_folded", (event: FoldEvent) => folds.push(event));
    client.on("game_over", (payload: Record<string, unknown>) => overs.push(payload));
    // A ordem em que o servidor entrega a este jogador a fala do canto e o resultado do Envido.
    const order: string[] = [];
    client.onAny((event: string, ...args: Array<{ text?: string }>) => {
      if (event === "negotiation_voice") order.push(`voz:${args[0]?.text}`);
      else if (event === "envido_resolved") order.push("resultado");
    });
    return { client, userId, userName, states, folds, overs, last: () => states[states.length - 1], order };
  }

  async function newPlayer(label: string): Promise<Player> {
    const d = (await db.getDb())!;
    seq += 1;
    const userName = `Jogador ${label}`;
    const [row] = await d.insert(users).values({ openId: `local:${TAG}-${seq}-${label}`, name: userName });
    userIds.push(row.insertId);
    return connectAs(row.insertId, userName);
  }

  type Mode = "2v2" | "3v3";
  const SEATS: Record<Mode, number> = { "2v2": 4, "3v3": 6 };

  async function openTable(mode: Mode) {
    const count = SEATS[mode];
    const host = await newPlayer(`${mode}-1`);
    const created = await host.client.timeout(6000).emitWithAck("create_in_person_table", { mode });
    expect(created?.success).toBe(true);
    const code = created.code as string;
    roomCodes.push(code);
    const players = [host];
    for (let index = 2; index <= count; index++) {
      const joiner = await newPlayer(`${mode}-${index}`);
      expect((await joiner.client.timeout(6000).emitWithAck("join_room", { code, inPersonToken: created.inviteToken }))?.success).toBe(true);
      players.push(joiner);
    }
    await waitFor(() => players.every(player => player.last()?.myHand?.length === 3), 10000, "as mãos");
    const bySeat = (seat: string) => players.find(player => player.last().myRole === seat)!;
    return { code, players, turnPlayer: () => bySeat(players[0].last().turn) };
  }

  const action = (player: Player, type: string, extra: Record<string, unknown> = {}) =>
    player.client.timeout(10000).emitWithAck("team_action", { type, ...extra });

  it.each([
    ["2v2", "accept_envido", "Quero"],
    ["3v3", "accept_envido", "Quero"],
    ["2v2", "refuse_envido", "Não quero"],
    ["3v3", "refuse_envido", "Não quero"],
  ] as const)("%s: %s entrega a fala \"%s\" a todos ANTES do resultado do Envido", async (mode, answer, text) => {
    const { code, players, turnPlayer } = await openTable(mode);
    // Sem Flor na mesa (as mãos são sorteadas): o Envido fica de pé e espera resposta.
    const room = __teamRooms.get(code)!;
    room.state!.hasFlor = Object.fromEntries(Object.keys(room.state!.hasFlor).map(seat => [seat, false])) as typeof room.state.hasFlor;
    expect((await action(turnPlayer(), "call_envido", { action: "envido" }))?.ok).toBe(true);
    await waitFor(() => players.every(player => player.last().phase === "envido_neg"), 6000, "o Envido pendente");
    for (const player of players) player.order.length = 0;
    expect((await action(turnPlayer(), answer))?.ok).toBe(true);
    await waitFor(() => players.every(player => player.order.includes("resultado")), 6000, "o resultado do Envido");
    for (const player of players) {
      const voice = player.order.indexOf(`voz:${text}`);
      expect(voice, `${player.userName}: a fala "${text}" chegou (${player.order.join(", ")})`).toBeGreaterThanOrEqual(0);
      expect(voice, `${player.userName}: a fala vem antes do resultado (${player.order.join(", ")})`).toBeLessThan(player.order.indexOf("resultado"));
    }
  });
});
