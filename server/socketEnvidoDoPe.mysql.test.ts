/**
 * PR #64, rodada 2 do GPT (P3-064-02): o Envido do pé depois da carta do mão pelo servidor de verdade (initSocketServer,
 * sockets e MySQL real). Cobre a comprovação com a mão original gravada no banco (P2-064-01/02), a vez que volta ao
 * pé, a reconexão no meio da negociação, a Falta Envido que fecha a partida, a flor obrigatória com carta na mesa, a
 * privacidade das cartas durante a mão e, nas duplas, o último da 1ª vaza pedindo Envido.
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco NODE_EXTRA_CA_CERTS=/tmp/ca.pem \
 *     pnpm vitest run --no-file-parallelism server/socketEnvidoDoPe.mysql.test.ts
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
import * as teamEngine from "../shared/teamGameEngine";
import { mysqlTestUrl } from "./authMysqlTestHarness";

vi.setConfig({ testTimeout: 60_000 });

const TAG = `edp64-${Date.now()}`.slice(0, 20);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

type Role = "p1" | "p2";
type Entry = { player: string; kind: string; points: number; cards: { id: string }[] };
type View = {
  myRole: string; turn: string; myHand: { id: string }[]; phase: string; score: Record<string, number>;
  canEnvido?: boolean; canFlor?: boolean; canFlorAnswer?: boolean; showdown?: Entry[]; envidoPoints?: Record<string, number>;
};
type Player = { client: ClientSocket; userId: number; userName: string; states: View[]; last: () => View; resolved: Array<Record<string, any>> };
type Stored = { phase: string; turn: string; winner?: string; score: Record<string, number>; envidoResolved: boolean; roundWins: unknown[]; showdown?: Entry[] };

const ids = (cards: { id: string }[] | undefined) => (cards ?? []).map(c => c.id).sort();

describe.skipIf(!mysqlTestUrl)("Envido do pé depois da carta do mão pelo servidor (sockets, MySQL real)", () => {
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
    for (const code of roomCodes) { serverA.__rooms.delete(code); serverA.__teamRooms.delete(code); }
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
    expect((await client.timeout(6000).emitWithAck("auth", { userId, userName }))?.success).toBe(true);
    const states: View[] = [];
    const resolved: Array<Record<string, any>> = [];
    client.on("game_state", (state: View) => states.push(state));
    client.on("envido_resolved", (payload: Record<string, any>) => resolved.push(payload));
    return { client, userId, userName, states, resolved, last: () => states[states.length - 1] };
  }

  async function newPlayer(label: string): Promise<Player> {
    const d = (await dbA.getDb())!;
    seq += 1;
    const userName = `Jogador ${label}`;
    const [row] = await d.insert(users).values({ openId: `local:${TAG}-${seq}-${label}`, name: userName });
    userIds.push(row.insertId);
    return connectAs(row.insertId, userName);
  }

  function deckFor(hands: string[][]) {
    const base = engine.makeDeck();
    const used = hands.flat();
    return [...used.map(id => base.find(card => card.id === id)!), ...base.filter(card => !used.includes(card.id))];
  }

  async function stored(code: string): Promise<Stored> {
    const d = (await dbA.getDb())!;
    const [row] = await d.select().from(activeOnlineGames).where(eq(activeOnlineGames.roomCode, code));
    return JSON.parse(row.stateJson) as Stored;
  }

  async function waitFor(ok: () => boolean | Promise<boolean>, what: string, ms = 6000) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (await ok()) return;
      await sleep(50);
    }
    throw new Error(`esperou ${ms} ms por ${what}`);
  }

  const MANO_33 = ["7-Copas", "6-Copas", "1-Ouros"];
  const MANO_FLOR = ["7-Copas", "6-Copas", "5-Copas"];
  const PE_29 = ["5-Espadas", "4-Espadas", "12-Bastos"];

  /** 1×1 com as mãos montadas: p1 é a mão. Devolve os jogadores por assento. */
  async function openMatch(p1: string[], p2: string[]) {
    const deal = engine.dealHand;
    vi.spyOn(engine, "dealHand").mockImplementation((state, deck) => (state.phase !== "waiting" ? deal(state, deck) : deal(state, deckFor([p1, p2]))));
    const host = await newPlayer("anfitrião");
    const guest = await newPlayer("convidado");
    const created = await host.client.timeout(6000).emitWithAck("create_room", { mode: "1v1" });
    expect(created?.success).toBe(true);
    const code = created.code as string;
    roomCodes.push(code);
    expect((await guest.client.timeout(6000).emitWithAck("join_room", { code }))?.success).toBe(true);
    await waitFor(() => host.last()?.myHand?.length === 3 && guest.last()?.myHand?.length === 3, "as mãos");
    const by: Record<Role, Player> = host.last().myRole === "p1" ? { p1: host, p2: guest } : { p1: guest, p2: host };
    expect(ids(by.p1.last().myHand)).toEqual([...p1].sort());
    return { code, by };
  }

  /** A mão joga o 7 de Copas e o pé recebe a vez (com o Envido ou a Flor no botão). */
  async function manoPlays(by: Record<Role, Player>) {
    expect((await by.p1.client.timeout(6000).emitWithAck("play_card", { cardId: "7-Copas" }))?.ok).toBe(true);
    await waitFor(() => by.p2.last()?.turn === "p2", "a vez do pé");
  }

  it("1×1: o pé pede Envido, a mão reconecta no meio da negociação e aceita; o banco guarda a comprovação com o 7 de Copas e a vez volta ao pé", async () => {
    const { code, by } = await openMatch(MANO_33, PE_29);
    await manoPlays(by);
    expect(by.p2.last().canEnvido).toBe(true);
    expect(by.p1.last().canEnvido).toBe(false);
    expect((await by.p2.client.timeout(6000).emitWithAck("call_envido", { action: "envido" }))?.ok).toBe(true);
    expect((await stored(code))).toMatchObject({ phase: "envido_neg", turn: "p1" });

    // A mão cai e volta (outro socket, mesmo usuário) no meio da negociação: a vista mostra a pergunta dela.
    const back = await connectAs(by.p1.userId, by.p1.userName);
    await back.client.timeout(6000).emitWithAck("sync_game_state", { roomCode: code });
    await waitFor(() => back.last()?.phase === "envido_neg", "a vista de quem voltou");
    expect(back.last()).toMatchObject({ myRole: "p1", turn: "p1", phase: "envido_neg" });
    expect(ids(back.last().myHand)).toEqual(["1-Ouros", "6-Copas"]);

    expect((await back.client.timeout(6000).emitWithAck("accept_envido", {}))?.ok).toBe(true);
    const after = await stored(code);
    expect(after).toMatchObject({ phase: "playing", turn: "p2", envidoResolved: true, score: { p1: 2, p2: 0 } });
    expect(after.showdown).toHaveLength(1);
    expect(after.showdown![0]).toMatchObject({ player: "p1", kind: "envido", points: 33 });
    expect(ids(after.showdown![0].cards)).toEqual(["6-Copas", "7-Copas"]);

    // Privacidade: no meio da mão, a vista do pé não traz cartas nem pontos do Envido; o evento do Quero também não.
    await waitFor(() => by.p2.last()?.phase === "playing" && by.p2.last()?.turn === "p2", "a vez de volta ao pé");
    expect(by.p2.last().showdown ?? []).toEqual([]);
    await waitFor(() => by.p2.resolved.length === 1, "o resultado do Envido");
    expect(by.p2.resolved[0].showdown).toBeUndefined();

    // O pé joga e a 1ª vaza fecha.
    expect((await by.p2.client.timeout(6000).emitWithAck("play_card", { cardId: by.p2.last().myHand[0].id }))?.ok).toBe(true);
    expect((await stored(code)).roundWins).toHaveLength(1);
  });

  it("1×1: a Falta Envido do pé depois da carta da mão fecha a partida (16 + 2 = 18) e a comprovação sai com o 7 de Copas", async () => {
    const { code, by } = await openMatch(MANO_33, PE_29);
    await manoPlays(by);
    const room = serverA.__rooms.get(code)!;
    room.state = { ...room.state!, score: { p1: 16, p2: 10 } };
    expect((await by.p2.client.timeout(6000).emitWithAck("call_envido", { action: "falta_envido" }))?.ok).toBe(true);
    expect((await by.p1.client.timeout(6000).emitWithAck("accept_envido", {}))?.ok).toBe(true);
    const after = await stored(code);
    expect(after).toMatchObject({ phase: "game_over", winner: "p1", score: { p1: 18, p2: 10 } });
    expect(ids(after.showdown![0].cards)).toEqual(["6-Copas", "7-Copas"]);
    // Com a partida fechada, o evento leva a comprovação (vencedor confirmado).
    await waitFor(() => by.p2.resolved.length === 1, "o resultado da Falta Envido");
    expect(ids(by.p2.resolved[0].showdown?.[0]?.cards)).toEqual(["6-Copas", "7-Copas"]);
    // Nada soma de novo.
    expect((await by.p1.client.timeout(6000).emitWithAck("accept_envido", {}))?.ok).not.toBe(true);
    expect((await stored(code)).score).toEqual({ p1: 18, p2: 10 });
  });

  it("1×1: a mão tem Flor e já jogou; o Envido do pé fica pendente e a flor só vale (3) no clique do mão, com as três cartas gravadas e a vez de volta ao pé", async () => {
    const { code, by } = await openMatch(MANO_FLOR, PE_29);
    await manoPlays(by);
    expect((await by.p2.client.timeout(6000).emitWithAck("call_envido", { action: "envido" }))?.ok).toBe(true);
    // A Flor nunca sai sozinha (Will, 15/12): o Envido espera, o mão vê o botão Flor e não pode aceitar.
    expect(await stored(code)).toMatchObject({ phase: "envido_neg", turn: "p1", score: { p1: 0, p2: 0 } });
    await waitFor(() => by.p1.last()?.canFlorAnswer === true, "o botão Flor do mão");
    expect((await by.p1.client.timeout(6000).emitWithAck("accept_envido", {}))?.ok).not.toBe(true);
    expect((await by.p1.client.timeout(6000).emitWithAck("call_flor", { action: "flor" }))?.ok).toBe(true);
    const after = await stored(code);
    expect(after).toMatchObject({ phase: "playing", turn: "p2", envidoResolved: true, score: { p1: 3, p2: 0 } });
    expect(after.showdown![0]).toMatchObject({ player: "p1", kind: "flor", points: 38 });
    expect(ids(after.showdown![0].cards)).toEqual(["5-Copas", "6-Copas", "7-Copas"]);
    await waitFor(() => by.p2.last()?.score?.p1 === 3, "a flor no placar");
    expect(by.p2.last().showdown ?? []).toEqual([]);
    // A mão não abre Flor nem Envido depois da própria carta (chamada direta pelo socket).
    expect((await by.p1.client.timeout(6000).emitWithAck("call_flor", { action: "flor" }))?.ok).not.toBe(true);
  });

  it("2v2: o último da 1ª vaza (p4) pede Envido; a equipe A aceita e ganha com 33; o banco guarda a comprovação com o 7 de Copas e a vez volta a p4", async () => {
    const hands = [MANO_33, PE_29, ["2-Ouros", "3-Bastos", "10-Espadas"], ["6-Ouros", "7-Bastos", "11-Copas"]];
    const real = teamEngine.dealTeamHand;
    vi.spyOn(teamEngine, "dealTeamHand").mockImplementationOnce((state, deck) => real(state, deck ?? deckFor(hands)) as never);
    const host = await newPlayer("2v2-1");
    const created = await host.client.timeout(6000).emitWithAck("create_in_person_table", { mode: "2v2" });
    expect(created?.success).toBe(true);
    const code = created.code as string;
    roomCodes.push(code);
    const players = [host];
    for (let index = 2; index <= 4; index++) {
      const joiner = await newPlayer(`2v2-${index}`);
      expect((await joiner.client.timeout(6000).emitWithAck("join_room", { code, inPersonToken: created.inviteToken }))?.success).toBe(true);
      players.push(joiner);
    }
    await waitFor(() => players.every(p => p.last()?.myHand?.length === 3), "as mãos", 10000);
    const seat = (role: string) => players.find(p => p.last().myRole === role)!;
    expect(seat("p1").last().turn).toBe("p1");
    // p1, p2 e p3 jogam; a vez chega a p4.
    for (const [role, cardId] of [["p1", "7-Copas"], ["p2", "12-Bastos"], ["p3", "10-Espadas"]] as const) {
      expect((await seat(role).client.timeout(10000).emitWithAck("team_play_card", { cardId }))?.ok).toBe(true);
    }
    await waitFor(() => seat("p4").last()?.turn === "p4", "a vez de p4");
    const action = (p: Player, type: string, extra: Record<string, unknown> = {}) => p.client.timeout(10000).emitWithAck("team_action", { type, ...extra });
    // Quem já jogou não abre o Envido (chamada direta pelo socket).
    expect((await action(seat("p1"), "call_envido", { action: "envido" }))?.ok).not.toBe(true);
    expect((await action(seat("p4"), "call_envido", { action: "envido" }))?.ok).toBe(true);
    expect(await stored(code)).toMatchObject({ phase: "envido_neg", turn: "p1" });
    expect((await action(seat("p1"), "accept_envido"))?.ok).toBe(true);
    const after = await stored(code);
    expect(after).toMatchObject({ phase: "playing", turn: "p4", envidoResolved: true, score: { A: 2, B: 0 } });
    expect(after.showdown![0]).toMatchObject({ player: "p1", kind: "envido", points: 33 });
    expect(ids(after.showdown![0].cards)).toEqual(["6-Copas", "7-Copas"]);
    // A carta de p4 fecha a 1ª vaza.
    await waitFor(() => seat("p4").last()?.phase === "playing" && seat("p4").last()?.turn === "p4", "a vez de volta a p4");
    expect((await seat("p4").client.timeout(10000).emitWithAck("team_play_card", { cardId: seat("p4").last().myHand[0].id }))?.ok).toBe(true);
    expect((await stored(code)).roundWins).toHaveLength(1);
  });
});
