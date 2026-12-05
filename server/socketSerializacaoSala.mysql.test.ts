/**
 * Duas ações da MESMA sala 1×1 que chegam com a primeira ainda gravando (P2 da rodada 3 do
 * PR 20, defeitos 3 e 4): o servidor real (initSocketServer), dois jogadores por socket
 * de verdade e um MySQL local. O único "truque" é segurar a gravação da primeira ação por
 * um portão controlado pelo teste, e então soltar: não há espera por tempo e nenhuma
 * dependência de sorte. O teste falha na `main` `78f16dc` e passa com a serialização por sala.
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco \
 *     pnpm vitest run --no-file-parallelism server/socketSerializacaoSala.mysql.test.ts
 */
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { io as connectClient, type Socket as ClientSocket } from "socket.io-client";
import mysql from "mysql2/promise";
import type { Server } from "socket.io";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { activeOnlineGames, onlineRooms, users } from "../drizzle/schema";
import { eq } from "drizzle-orm";
import * as db from "./db";
import { __rooms, initSocketServer } from "./socketServer";
import { mysqlTestUrl } from "./authMysqlTestHarness";

const TAG = `ser-${Date.now()}`.slice(0, 20);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

type Card = { id: string };
type View = { myRole: "p1" | "p2"; turn: "p1" | "p2"; myHand: Card[]; table: unknown[]; roundWins: string[]; phase: string; version?: number; roomCode: string };
type Ack = { ok?: boolean; error?: string };
type Player = { client: ClientSocket; userId: number; states: View[]; last: () => View };

/** Um portão: a primeira gravação que casa com `matches` fica parada até o teste soltar. */
function makeGate(matches: (eventId: string) => boolean) {
  let open!: () => void;
  const opened = new Promise<void>(resolve => { open = resolve; });
  let entered!: () => void;
  const reached = new Promise<void>(resolve => { entered = resolve; });
  const seen: Array<{ eventId: string; expectedVersion: number }> = [];
  let held = false;
  return { open, reached, seen, matches, claim: () => { if (held) return false; held = true; entered(); return true; }, wait: () => opened };
}

describe.skipIf(!mysqlTestUrl)("serialização por sala (MySQL real, sockets de verdade)", () => {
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
    for (const code of roomCodes) __rooms.delete(code);
    io.close();
    await new Promise(resolve => http.close(resolve));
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

  async function newPlayer(label: string): Promise<Player> {
    const d = (await db.getDb())!;
    seq += 1;
    const [row] = await d.insert(users).values({ openId: `local:${TAG}-${seq}-${label}`, name: `Jogador ${label}` });
    userIds.push(row.insertId);
    const client = connectClient(url, { path: "/api/socketio", transports: ["websocket"], forceNew: true, reconnection: false });
    clients.push(client);
    await new Promise<void>(resolve => client.on("connect", () => resolve()));
    const auth = await client.timeout(6000).emitWithAck("auth", { userId: row.insertId, userName: `Jogador ${label}` });
    expect(auth?.success).toBe(true);
    const states: View[] = [];
    client.on("game_state", (state: View) => states.push(state));
    return { client, userId: row.insertId, states, last: () => states[states.length - 1] };
  }

  /** Uma partida 1×1 começada (cada jogador com 3 cartas) e quem está na vez. */
  async function openMatch() {
    const host = await newPlayer("anfitrião");
    const guest = await newPlayer("convidado");
    const created = await host.client.timeout(6000).emitWithAck("create_room", { mode: "1v1" });
    expect(created?.success).toBe(true);
    const code = created.code as string;
    roomCodes.push(code);
    const joined = await guest.client.timeout(6000).emitWithAck("join_room", { code });
    expect(joined?.success).toBe(true);
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && !(host.last()?.myHand?.length === 3 && guest.last()?.myHand?.length === 3)) await sleep(50);
    expect(host.last()?.myHand).toHaveLength(3);
    expect(guest.last()?.myHand).toHaveLength(3);
    const first = host.last().turn === host.last().myRole ? host : guest;
    const second = first === host ? guest : host;
    return { code, first, second };
  }

  async function snapshot(code: string) {
    const d = (await db.getDb())!;
    const [row] = await d.select().from(activeOnlineGames).where(eq(activeOnlineGames.roomCode, code));
    return { version: row.version, state: JSON.parse(row.stateJson) as { table: unknown[]; roundWins: string[]; trucoLevel: number; phase: string; turn: string; envidoChain?: string[] }, lastEventId: row.lastEventId };
  }

  /** Segura a gravação da primeira ação da sala, deixa a segunda chegar e solta. */
  async function raceTwoActions(code: string, first: { run: () => Promise<Ack>; eventId: (id: string) => boolean }, second: () => Promise<Ack>) {
    const gate = makeGate(first.eventId);
    const original = db.updateActiveOnlineGame;
    vi.spyOn(db, "updateActiveOnlineGame").mockImplementation(async (roomCode, expectedVersion, patch) => {
      if (roomCode === code) gate.seen.push({ eventId: String(patch.lastEventId), expectedVersion });
      if (roomCode === code && gate.matches(String(patch.lastEventId)) && gate.claim()) await gate.wait();
      return original(roomCode, expectedVersion, patch);
    });
    const firstAck = first.run();
    await gate.reached;
    const secondAck = second();
    // A segunda ação chega enquanto a primeira ainda grava. Dá tempo de o servidor processá-la
    // (se ele processa em paralelo, ela já terá tentado gravar).
    await sleep(400);
    const writesWhileHeld = gate.seen.map(item => item.eventId);
    gate.open();
    return { first: await firstAck, second: await secondAck, writesWhileHeld };
  }

  it("segunda jogada de carta chega enquanto a primeira ainda grava: as duas são aceitas e gravadas em ordem", async () => {
    const { code, first, second } = await openMatch();
    const firstCard = first.last().myHand[0].id;
    const secondCard = second.last().myHand[0].id;
    const result = await raceTwoActions(
      code,
      { run: () => first.client.timeout(10000).emitWithAck("play_card", { cardId: firstCard }), eventId: id => id.startsWith("play_card:") },
      () => second.client.timeout(10000).emitWithAck("play_card", { cardId: secondCard }),
    );
    // Só a primeira tentou gravar enquanto o portão estava fechado: a segunda espera a vez da sala.
    expect(result.writesWhileHeld).toEqual([`play_card:${firstCard}`]);
    expect(result.first).toEqual({ ok: true });
    expect(result.second).toEqual({ ok: true });
    const stored = await snapshot(code);
    expect(stored.version).toBe(3);
    expect(stored.lastEventId).toBe(`play_card:${secondCard}`);
    // As duas cartas foram jogadas: a vaza fechou.
    expect(stored.state.roundWins).toHaveLength(1);
  });

  it.each([
    ["jogada de carta e depois Truco", "play_card", "call_truco", (self: Player) => ({ cardId: self.last().myHand[0].id }), () => ({}), (id: string) => id.startsWith("play_card:")],
    ["Truco e depois aceitar o Truco", "call_truco", "accept_truco", () => ({}), () => ({}), (id: string) => id === "call_truco"],
    ["Envido e depois recusar o Envido", "call_envido", "refuse_envido", () => ({ action: "envido" }), () => ({}), (id: string) => id.startsWith("call_envido:")],
  ])("outra ação da mesma sala, mesmo mecanismo: %s", async (_label, firstEvent, secondEvent, firstData, secondData, matches) => {
    const { code, first, second } = await openMatch();
    const result = await raceTwoActions(
      code,
      { run: () => first.client.timeout(10000).emitWithAck(firstEvent, firstData(first)), eventId: matches },
      () => second.client.timeout(10000).emitWithAck(secondEvent, secondData(second)),
    );
    expect(result.writesWhileHeld).toHaveLength(1);
    expect(result.first).toEqual({ ok: true });
    expect(result.second).toEqual({ ok: true });
    expect((await snapshot(code)).version).toBe(3);
  });

  it("sincronização com uma leitura velha do banco não devolve a sala a um estado antigo", async () => {
    const { code, first, second } = await openMatch();
    // O jogador de trás pede a sincronização; a leitura do banco dele (versão 1) fica parada.
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let reading!: () => void;
    const readingStarted = new Promise<void>(resolve => { reading = resolve; });
    const original = db.getActiveOnlineGameForUser;
    let claimed = false;
    vi.spyOn(db, "getActiveOnlineGameForUser").mockImplementation(async userId => {
      const row = await original(userId);
      if (userId === second.userId && !claimed) { claimed = true; reading(); await held; }
      return row;
    });
    const sync = second.client.timeout(10000).emitWithAck("sync_game_state", { roomCode: code });
    await readingStarted;
    // Enquanto isso o jogador da vez joga a carta e a gravação termina (versão 2).
    const card = first.last().myHand[0].id;
    expect(await first.client.timeout(10000).emitWithAck("play_card", { cardId: card })).toEqual({ ok: true });
    expect((await snapshot(code)).version).toBe(2);
    const before = second.states.length;
    release();
    expect(await sync).toMatchObject({ ok: true });
    await sleep(200);
    // O estado que a sincronização entrega já tem a carta jogada e a versão nova; nunca a velha.
    const delivered = second.states.slice(before).filter((state: View) => state.table.length >= 0);
    expect(delivered.length).toBeGreaterThan(0);
    for (const state of delivered) {
      expect(state.table).toHaveLength(1);
      if (state.version !== undefined) expect(state.version).toBeGreaterThanOrEqual(2);
    }
    // E a sala continua em frente: o jogador de trás consegue jogar a dele.
    const reply = second.last().myHand[0].id;
    expect(await second.client.timeout(10000).emitWithAck("play_card", { cardId: reply })).toEqual({ ok: true });
    expect((await snapshot(code)).version).toBe(3);
  });

  it("todo estado 1×1 enviado ao jogador traz a versão do snapshot, e ela só cresce", async () => {
    const { code, first, second } = await openMatch();
    for (const player of [first, second]) {
      expect(typeof player.last().version).toBe("number");
    }
    const card = first.last().myHand[0].id;
    await first.client.timeout(10000).emitWithAck("play_card", { cardId: card });
    await second.client.timeout(10000).emitWithAck("play_card", { cardId: second.last().myHand[0].id });
    await sleep(200);
    for (const player of [first, second]) {
      const versions = player.states.map(state => state.version as number);
      expect(versions.every(version => typeof version === "number")).toBe(true);
      expect([...versions].sort((a, b) => a - b)).toEqual(versions);
      expect(versions[versions.length - 1]).toBe((await snapshot(code)).version);
    }
  });

  it("P2-23-03: uma ação enfileirada depois de o socket sair da mesa é cancelada, e não roda sob a trava da mesa antiga", async () => {
    const { code, first, second } = await openMatch();
    const firstCard = first.last().myHand[0].id;
    const laterCard = first.last().myHand[1].id;
    const gate = makeGate(id => id.startsWith("play_card:"));
    const original = db.updateActiveOnlineGame;
    vi.spyOn(db, "updateActiveOnlineGame").mockImplementation(async (roomCode, expectedVersion, patch) => {
      if (roomCode === code && gate.matches(String(patch.lastEventId)) && gate.claim()) await gate.wait();
      return original(roomCode, expectedVersion, patch);
    });
    // A primeira jogada segura a trava; na mesma fila, o jogador sai da mesa e tenta jogar de novo.
    const firstAck = first.client.timeout(10000).emitWithAck("play_card", { cardId: firstCard });
    await gate.reached;
    const leaveAck = first.client.timeout(10000).emitWithAck("leave_match", {});
    const laterAck = first.client.timeout(10000).emitWithAck("play_card", { cardId: laterCard });
    await sleep(200);
    gate.open();
    expect(await firstAck).toEqual({ ok: true });
    expect((await leaveAck)?.ok).toBe(true);
    // A ação de uma mesa que o socket já deixou é recusada com aviso, nunca executada.
    expect(await laterAck).toEqual({ error: "A mesa mudou antes desta ação; ela foi cancelada" });
    expect(second.client.connected).toBe(true);
    expect(code).toBeTruthy();
  });
});

// 
// Rótulo usado pelo teste de ordem na limpeza.
void onlineRooms;
