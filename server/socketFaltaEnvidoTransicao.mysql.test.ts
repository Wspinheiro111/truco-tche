/**
 * PR #55, rodada 2 (P2-055-01): Falta Envido pendente gravada pela versão anterior, que guardava em
 * `envidoBet` a meta inteira ("vale a partida"). Depois da atualização, a partida volta do banco (a memória
 * da sala some, como num reinício) e cada jogador sincroniza: o painel tem de mostrar o mesmo valor que o
 * aceite concede, meta menos o maior placar (regra do Will, 13/12). Servidor real (initSocketServer),
 * sockets de verdade e MySQL local, em 1x1, 2x2 e 3x3.
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco NODE_EXTRA_CA_CERTS=/tmp/ca.pem \
 *     pnpm vitest run --no-file-parallelism server/socketFaltaEnvidoTransicao.mysql.test.ts
 */
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { io as connectClient, type Socket as ClientSocket } from "socket.io-client";
import mysql from "mysql2/promise";
import type { Server } from "socket.io";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { users } from "../drizzle/schema";
import * as db from "./db";
import * as engine from "../shared/gameEngine";
import * as teamEngine from "../shared/teamGameEngine";
import { __rooms, __teamRooms, initSocketServer } from "./socketServer";
import { mysqlTestUrl } from "./authMysqlTestHarness";

vi.setConfig({ testTimeout: 90_000 });

const TAG = `fe55-${Date.now()}`.slice(0, 20);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

type View = { myRole: string; turn: string; myHand: { id: string }[]; phase: string; envidoBet?: number; envidoChain?: string[]; envidoResolved?: boolean };
type Player = {
  client: ClientSocket; userId: number; states: View[]; last: () => View;
  resolved: Array<{ accepted: boolean; points: number }>;
};

async function waitFor(condition: () => boolean | Promise<boolean>, ms: number, what = "a condição"): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await sleep(50);
  }
  throw new Error(`esperou ${ms} ms por ${what}`);
}

describe.skipIf(!mysqlTestUrl)("Falta Envido pendente da versão anterior: tela = aceite depois de voltar do banco (MySQL real)", () => {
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

  async function newPlayer(label: string): Promise<Player> {
    const d = (await db.getDb())!;
    seq += 1;
    const userName = `Jogador ${label}`;
    const [row] = await d.insert(users).values({ openId: `local:${TAG}-${seq}-${label}`, name: userName });
    userIds.push(row.insertId);
    const client = connectClient(url, { path: "/api/socketio", transports: ["websocket"], forceNew: true, reconnection: false });
    clients.push(client);
    await new Promise<void>(resolve => client.on("connect", () => resolve()));
    expect((await client.timeout(6000).emitWithAck("auth", { userId: row.insertId, userName }))?.success).toBe(true);
    const states: View[] = [];
    const resolved: Array<{ accepted: boolean; points: number }> = [];
    client.on("game_state", (state: View) => states.push(state));
    client.on("envido_resolved", (payload: { accepted: boolean; points: number }) => resolved.push(payload));
    return { client, userId: row.insertId, states, resolved, last: () => states[states.length - 1] };
  }

  async function stored(code: string): Promise<Record<string, any>> {
    const [rows] = await conn.execute("SELECT stateJson FROM activeOnlineGames WHERE roomCode = ?", [code]);
    return JSON.parse((rows as Array<{ stateJson: string }>)[0].stateJson);
  }

  /**
   * Grava no banco a Falta pendente como a versão anterior gravava (envidoBet = meta) e tira a sala da
   * memória: a próxima leitura vem do banco, como depois de publicar a versão nova.
   */
  async function persistOldFalta(code: string, state: Record<string, any>) {
    const old = { ...state, envidoBet: state.target };
    await conn.execute("UPDATE activeOnlineGames SET stateJson = ?, version = version + 1 WHERE roomCode = ?", [JSON.stringify(old), code]);
    __rooms.delete(code);
    __teamRooms.delete(code);
    expect((await stored(code)).envidoBet).toBe(state.target);
  }

  /** P3-055-05: depois do Envido resolvido, a vista de cada jogador traz o valor concedido (não um recálculo). */
  async function resolvedBets(code: string, players: Player[]) {
    const bets: number[] = [];
    for (const player of players) {
      player.states.length = 0;
      const r = await player.client.timeout(10000).emitWithAck("sync_game_state", { roomCode: code });
      expect(r?.ok, `sync: ${r?.error ?? ""}`).toBe(true);
      await waitFor(() => player.states.some(s => s.envidoResolved === true), 8000, "o estado com o envido resolvido");
      bets.push(player.states.filter(s => s.envidoResolved === true).at(-1)!.envidoBet!);
    }
    return bets;
  }

  /** Cada jogador sincroniza e recebe a Falta pendente do banco: devolve o valor que o painel mostraria. */
  async function syncedBets(code: string, players: Player[]) {
    const bets: number[] = [];
    for (const player of players) {
      player.states.length = 0;
      const r = await player.client.timeout(10000).emitWithAck("sync_game_state", { roomCode: code });
      expect(r?.ok, `sync: ${r?.error ?? ""}`).toBe(true);
      await waitFor(() => player.states.some(s => s.phase === "envido_neg"), 8000, "o estado da Falta pendente");
      const view = player.states.filter(s => s.phase === "envido_neg").at(-1)!;
      expect(view.envidoChain).toEqual(["falta_envido"]);
      bets.push(view.envidoBet!);
    }
    return bets;
  }

  it("1x1 (meta 12), 8 a 7: gravada com 12, a tela mostra 4 e o aceite concede 4", async () => {
    const deal = engine.dealHand;
    vi.spyOn(engine, "dealHand").mockImplementationOnce(state => deal(state, engine.makeDeckSeeded(1)));
    const host = await newPlayer("anfitrião");
    const guest = await newPlayer("convidado");
    const created = await host.client.timeout(6000).emitWithAck("create_room", { mode: "1v1" });
    expect(created?.success).toBe(true);
    const code = created.code as string;
    roomCodes.push(code);
    expect((await guest.client.timeout(6000).emitWithAck("join_room", { code }))?.success).toBe(true);
    await waitFor(() => host.last()?.myHand?.length === 3 && guest.last()?.myHand?.length === 3, 8000, "as mãos");
    await sleep(300);
    const by = host.last().myRole === "p1" ? { p1: host, p2: guest } : { p1: guest, p2: host };

    const base = await stored(code);
    expect(base.target).toBe(18);
    const falta = engine.callEnvido({ ...base, score: { p1: 14, p2: 13 } } as engine.GameState, base.turn, "falta_envido");
    await persistOldFalta(code, falta as unknown as Record<string, any>);

    expect(await syncedBets(code, [by.p1, by.p2])).toEqual([4, 4]);

    const responder = by[falta.turn as "p1" | "p2"];
    const r = await responder.client.timeout(10000).emitWithAck("accept_envido", {});
    expect(r?.ok, `accept: ${r?.error ?? ""}`).toBe(true);
    await waitFor(() => responder.resolved.length > 0, 8000, "o resultado do envido");
    expect(responder.resolved.at(-1)).toMatchObject({ accepted: true, points: 4 });
    const after = await stored(code);
    const gained = { p1: after.score.p1 - 14, p2: after.score.p2 - 13 };
    expect([gained.p1, gained.p2].sort()).toEqual([0, 4]);
    // 14 + 4 fecha a partida (meta 18); 13 + 4 = 17 segue jogando.
    expect(after.phase).toBe(gained.p1 === 4 ? "game_over" : "playing");
    // P3-055-05: o valor concedido fica guardado e, com a partida seguindo, é o que a vista mostra.
    expect(after.envidoBet).toBe(4);
    if (after.phase === "playing") expect(await resolvedBets(code, [by.p1, by.p2])).toEqual([4, 4]);
  });

  type Mode = "2v2" | "3v3";
  const SEM_FLOR = [
    ["4-Ouros", "5-Bastos", "6-Espadas"], ["4-Copas", "5-Ouros", "7-Bastos"], ["10-Ouros", "11-Bastos", "12-Espadas"],
    ["4-Bastos", "5-Copas", "6-Ouros"], ["10-Copas", "11-Ouros", "12-Bastos"], ["4-Espadas", "5-Espadas", "7-Copas"],
  ];

  function deckFor(hands: string[][]) {
    const base = engine.makeDeck();
    const used = hands.flat();
    return [...used.map(id => base.find(card => card.id === id)!), ...base.filter(card => !used.includes(card.id))];
  }

  for (const mode of ["2v2", "3v3"] as Mode[]) {
    it(`${mode} (meta 24), 5 a 10: gravada com 24, todos veem 14 e o aceite concede 14`, async () => {
      const count = mode === "2v2" ? 4 : 6;
      const real = teamEngine.dealTeamHand;
      vi.spyOn(teamEngine, "dealTeamHand").mockImplementationOnce((state, deck) => real(state, deck ?? deckFor(SEM_FLOR.slice(0, count))) as never);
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
      await sleep(300);

      const base = await stored(code);
      expect(base.target).toBe(24);
      const falta = teamEngine.callTeamEnvido({ ...base, score: { A: 5, B: 10 } } as teamEngine.TeamGameState, base.turn, "falta_envido");
      expect(falta.phase).toBe("envido_neg");
      await persistOldFalta(code, falta as unknown as Record<string, any>);

      expect(await syncedBets(code, players)).toEqual(Array(count).fill(14));

      const responder = players.find(player => player.last().myRole === falta.turn)!;
      const r = await responder.client.timeout(10000).emitWithAck("team_action", { type: "accept_envido" });
      expect(r?.ok, `accept: ${r?.error ?? ""}`).toBe(true);
      await waitFor(() => responder.resolved.length > 0, 8000, "o resultado do envido");
      expect(responder.resolved.at(-1)).toMatchObject({ accepted: true, points: 14 });
      const after = await stored(code);
      const gained = { A: after.score.A - 5, B: after.score.B - 10 };
      expect([gained.A, gained.B].sort((a, b) => a - b)).toEqual([0, 14]);
      // 10 + 14 fecha a partida (meta 24); 5 + 14 = 19 segue jogando.
      expect(after.phase).toBe(gained.B === 14 ? "game_over" : "playing");
      // P3-055-05: o valor concedido fica guardado e, com a partida seguindo, é o que a vista mostra.
      expect(after.envidoBet).toBe(14);
      if (after.phase === "playing") expect(await resolvedBets(code, players)).toEqual(Array(count).fill(14));
    });
  }
});
