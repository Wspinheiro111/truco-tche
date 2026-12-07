/**
 * Rodada 2 do PR da Flor online, P2-FLOR-01: nas equipes (duplas e trios), quem responde ao Truco ou ao
 * Envido com Flor é decidido pelo servidor e mandado pronto ao jogador (`canFlorAnswer`). Servidor real
 * (initSocketServer), sockets de verdade e MySQL local, com baralho montado para dar a Flor a um assento certo.
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco \
 *     pnpm vitest run --no-file-parallelism server/socketFlorEquipes.mysql.test.ts
 */
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { io as connectClient, type Socket as ClientSocket } from "socket.io-client";
import mysql from "mysql2/promise";
import type { Server } from "socket.io";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { activeOnlineGames, users } from "../drizzle/schema";
import { eq } from "drizzle-orm";
import * as db from "./db";
import * as teamEngine from "../shared/teamGameEngine";
import { makeDeck } from "../shared/gameEngine";
import { __rooms, __teamRooms, initSocketServer } from "./socketServer";
import { mysqlTestUrl } from "./authMysqlTestHarness";

vi.setConfig({ testTimeout: 90_000 });

const TAG = `fl2-${Date.now()}`.slice(0, 20);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const UNCONFIRMED = "O servidor ainda não confirmou a última jogada desta mesa. Aguarde um instante e tente de novo.";
const CONFLICT = "Estado atualizado por outra instância. Tente novamente.";

type Card = { id: string };
type View = { myRole: string; turn: string; myHand: Card[]; table: unknown[]; phase: string; version?: number; roomCode: string };
type Player = {
  client: ClientSocket; userId: number; userName: string; states: View[]; last: () => View;
  overs: Array<Record<string, unknown>>; errors: Array<Record<string, unknown>>; recovered: Array<Record<string, unknown>>;
};

async function waitFor(condition: () => boolean | Promise<boolean>, ms: number, what = "a condição"): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await sleep(50);
  }
  throw new Error(`esperou ${ms} ms por ${what}`);
}

describe.skipIf(!mysqlTestUrl)("Flor nas equipes (rodada 2 do PR da Flor online): MySQL real, sockets de verdade", () => {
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
    const states: View[] = [];
    const overs: Array<Record<string, unknown>> = [];
    const errors: Array<Record<string, unknown>> = [];
    const recovered: Array<Record<string, unknown>> = [];
    client.on("game_state", (state: View) => states.push(state));
    client.on("game_over", (payload: Record<string, unknown>) => overs.push(payload));
    client.on("game_error", (payload: Record<string, unknown>) => errors.push(payload));
    client.on("room_recovered", (payload: Record<string, unknown>) => recovered.push(payload));
    return { client, userId, userName, states, overs, errors, recovered, last: () => states[states.length - 1] };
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
  const SEM_FLOR = [["4-Ouros", "5-Bastos", "6-Espadas"], ["4-Copas", "5-Ouros", "7-Bastos"], ["10-Ouros", "11-Bastos", "12-Espadas"], ["4-Bastos", "5-Copas", "6-Ouros"], ["10-Copas", "11-Ouros", "12-Bastos"]];
  const FLOR = ["7-Ouros", "6-Ouros", "5-Ouros"];

  function deckFor(hands: string[][]) {
    const base = makeDeck();
    const used = hands.flat();
    return [...used.map(id => base.find(card => card.id === id)!), ...base.filter(card => !used.includes(card.id))];
  }

  /** Mesa de equipes com a Flor só no assento `florSeat` (índice 0 a N-1); o baralho é montado para isso. */
  async function openWithFlor(mode: Mode, florSeat: number) {
    const count = mode === "2v2" ? 4 : 6;
    const hands = Array.from({ length: count }, (_, index) => (index === florSeat ? FLOR : SEM_FLOR[index - (index > florSeat ? 1 : 0)]));
    const real = teamEngine.dealTeamHand;
    vi.spyOn(teamEngine, "dealTeamHand").mockImplementationOnce((state, deck) => real(state, deck ?? deckFor(hands)) as never);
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
    return { code, players, bySeat };
  }

  const action = (player: Player, type: string, extra: Record<string, unknown> = {}) => player.client.timeout(10000).emitWithAck("team_action", { type, ...extra });
  type TeamView = View & { canFlorAnswer?: boolean; score: { A: number; B: number }; trucoLevel: number; teams: Record<string, string>; hasFlor: Record<string, boolean> };
  const view = (player: Player) => player.last() as TeamView;

  it.each([["2v2", 3, "p4", "p2"], ["3v3", 5, "p6", "p2"]] as const)("%s: com Flor só no companheiro %s, só ele responde ao Truco; o assento da vez sem Flor e a equipe que pediu não", async (mode, seatIndex, florSeat, turnSeat) => {
    const { players, bySeat } = await openWithFlor(mode, seatIndex);
    const caller = bySeat(view(players[0]).turn);
    const callerSeat = caller.last().myRole;
    // Quem joga primeiro é o mano; a equipe que ele enfrenta tem a Flor (assento par = equipe B).
    expect(view(caller).hasFlor[callerSeat]).toBe(false);
    const florPlayer = bySeat(florSeat);
    expect(view(florPlayer).hasFlor[florSeat]).toBe(true);
    expect((await action(caller, "call_truco"))?.ok).toBe(true);
    await waitFor(() => players.every(player => view(player).phase === "truco_neg"), 6000, "o pedido de Truco");
    const asked = bySeat(view(caller).turn);
    expect(asked.last().myRole).toBe(turnSeat);
    expect(view(asked).canFlorAnswer).toBe(false); // na vez, mas sem Flor: não é ele
    expect(view(florPlayer).canFlorAnswer).toBe(true); // o companheiro com Flor vê a resposta
    for (const player of players.filter(other => view(other).teams[other.last().myRole] === view(caller).teams[callerSeat])) expect(view(player).canFlorAnswer).toBe(false);
    // Chamadas diretas pelo socket de quem não pode: recusadas pelo servidor, nada muda.
    const scoreBefore = JSON.stringify(view(florPlayer).score);
    expect((await action(asked, "call_flor", { action: "flor" }))?.error).toBeTruthy();
    for (const mate of players.filter(other => other !== caller && view(other).teams[other.last().myRole] === view(caller).teams[callerSeat])) {
      expect((await action(mate, "call_flor", { action: "flor" }))?.error).toBeTruthy();
    }
    expect((await action(caller, "call_flor", { action: "flor" }))?.error).toBeTruthy();
    expect(JSON.stringify(view(florPlayer).score)).toBe(scoreBefore);
    // O companheiro com Flor responde: 3 pontos automáticos e volta a pergunta do Truco ao assento da vez.
    expect((await action(florPlayer, "call_flor", { action: "flor" }))?.ok).toBe(true);
    await waitFor(() => view(asked).score.B === 3, 6000, "os 3 pontos da Flor");
    expect(view(asked).phase).toBe("truco_neg");
    expect(view(asked).turn).toBe(turnSeat);
    expect(view(florPlayer).canFlorAnswer).toBe(false);
    expect((await action(florPlayer, "call_flor", { action: "flor" }))?.error).toBeTruthy(); // uma só na mão
    expect((await action(asked, "accept_truco"))?.ok).toBe(true);
    await waitFor(() => view(caller).phase === "playing", 6000, "a mão seguir");
    expect(view(caller).trucoLevel).toBe(2);
  });

  it.each([["2v2", 2], ["3v3", 2]] as const)("%s: Flor cantada fora da vez (mão em jogo) é recusada pelo servidor", async (mode, seatIndex) => {
    const { players, bySeat } = await openWithFlor(mode, seatIndex);
    const florPlayer = bySeat(`p${seatIndex + 1}`);
    expect(view(florPlayer).hasFlor[florPlayer.last().myRole]).toBe(true);
    expect(view(florPlayer).turn).not.toBe(florPlayer.last().myRole);
    expect((await action(florPlayer, "call_flor", { action: "flor" }))?.error).toBeTruthy();
    expect(players.every(player => view(player).score.A === 0 && view(player).score.B === 0)).toBe(true);
  });
});
