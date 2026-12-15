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
import * as engine from "../shared/gameEngine";
import * as teamEngine from "../shared/teamGameEngine";
import { __rooms, __socketToRoom, __teamRooms, initSocketServer } from "./socketServer";
import { mysqlTestUrl } from "./authMysqlTestHarness";
import { configureRoomLockForTests, roomLockStats } from "./roomLock";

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
    for (const code of roomCodes) { __rooms.delete(code); __teamRooms.delete(code); }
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

  /**
   * Uma partida 1×1 começada (cada jogador com 3 cartas) e quem está na vez. Com `deckSeed`, a
   * primeira mão sai de um baralho fixo (P3-23-14): o Envido só existe se ninguém tem Flor, e com
   * o baralho do servidor (aleatório) uma Flor aparece em cerca de 1 mão em 10. A semente 1 não dá
   * Flor a ninguém (conferido abaixo, em toda execução).
   */
  async function openMatch(options: { deckSeed?: number; withFlor?: boolean } = {}) {
    if (options.deckSeed !== undefined) {
      const deal = engine.dealHand;
      const seed = options.deckSeed;
      vi.spyOn(engine, "dealHand").mockImplementationOnce(state => deal(state, engine.makeDeckSeeded(seed)));
    }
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
    if (options.deckSeed !== undefined) {
      // A primeira mão é mesmo a do baralho fixo, e ninguém tem Flor nela.
      const dealt = __rooms.get(code)!.state!;
      if (!options.withFlor) expect(dealt.hasFlor).toEqual({ p1: false, p2: false });
      else expect(dealt.hasFlor.p1 || dealt.hasFlor.p2).toBe(true);
      const expected = engine.dealHand(dealt, engine.makeDeckSeeded(options.deckSeed));
      expect(dealt.hands).toEqual(expected.hands);
    }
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
    // Se a primeira ação for recusada sem gravar (regra do jogo), o portão nunca seria alcançado e o
    // teste esperaria até estourar o tempo (P3-23-14): falha na hora, com a resposta do servidor.
    const reached = await Promise.race([gate.reached.then(() => true), firstAck.then(() => false)]);
    if (!reached) throw new Error(`a primeira ação respondeu sem gravar: ${JSON.stringify(await firstAck)}`);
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
    // Baralho fixo nos três casos: o Envido não depende da sorte de ninguém ter Flor (P3-23-14).
    const { code, first, second } = await openMatch({ deckSeed: 1 });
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

  it("P3-23-14 com a regra da casa de 06/12 (flor obrigatória): o Envido contra quem tem Flor vira a flor dele, que vale 3 na hora, gravada uma vez", async () => {
    // Semente 19: o jogador p2 tem Flor (≈9,4% das mãos têm Flor de alguém; medido em 20.000 sementes). Antes, o
    // Envido era recusado por causa da Flor do adversário, o que entregava a flor dele; agora a flor é cantada.
    const { code, first, second } = await openMatch({ deckSeed: 19, withFlor: true });
    const dealt = __rooms.get(code)!.state!;
    const holder = dealt.hasFlor.p1 ? "p1" : "p2";
    // Quem tem a vez (e pede o Envido) não tem flor; quem recebe tem.
    expect(dealt.hasFlor[dealt.turn]).toBe(false);
    const florResolved = collect(first.client, "flor_resolved");
    expect(await first.client.timeout(10000).emitWithAck("call_envido", { action: "envido" })).toEqual({ ok: true });
    // A Flor nunca sai sozinha (Will, 15/12): o Envido fica pendente e quem tem a Flor a canta clicando.
    const pending = await snapshot(code);
    expect(pending.version).toBe(2);
    expect(pending.state).toMatchObject({ phase: "envido_neg", florChain: [], score: { p1: 0, p2: 0 } });
    const holderClient = second;                 // quem recebe o Envido é quem tem a Flor (conferido acima)
    const accepted = await holderClient.client.timeout(10000).emitWithAck("accept_envido", {});   // quem tem Flor não aceita o Envido
    expect(typeof accepted?.error).toBe("string");
    expect((await snapshot(code)).version).toBe(2);
    expect(await holderClient.client.timeout(10000).emitWithAck("call_flor", { action: "flor" })).toEqual({ ok: true });
    const after = await snapshot(code);
    expect(after.version).toBe(3);
    const state = after.state as unknown as { phase: string; score: Record<string, number>; florChain: string[]; envidoChain: string[]; florCaller: string };
    expect(state).toMatchObject({ phase: "playing", score: { [holder]: 3, [holder === "p1" ? "p2" : "p1"]: 0 }, florChain: ["flor"], envidoChain: [], florCaller: holder });
    // Não há envido pendente: a recusa é negada pela regra, sem gravar.
    const refused = await second.client.timeout(10000).emitWithAck("refuse_envido", {});
    expect(typeof refused?.error).toBe("string");
    expect((await snapshot(code)).version).toBe(3);
    await sleep(300);
    expect(florResolved.map(event => (event as { points: number; direct: boolean }).points)).toEqual([3]);
  });

  // P3-031-03: o evento do Envido aceito traz EXATAMENTE estes campos (nenhum showdown nem carta), e o da recusa
  // não traz número nenhum. `toMatchObject` deixaria passar uma propriedade a mais; aqui as chaves são conferidas.
  const ACCEPTED_KEYS = ["accepted", "envidoPoints", "points", "roomCode", "winnerName"];
  const ACCEPTED_TEAM_KEYS = [...ACCEPTED_KEYS, "teamGame"].sort();
  const REFUSED_KEYS = ["accepted", "points", "roomCode"];
  const REFUSED_TEAM_KEYS = [...REFUSED_KEYS, "teamGame"].sort();
  const noCards = (event: unknown) => expect(JSON.stringify(event)).not.toMatch(/showdown|cards|"rank"|"suit"/);

  it("Envido aceito no 1×1: o anúncio traz os pontos de envido dos dois e nenhuma carta, e o estado continua sem eles", async () => {
    const { code, first, second } = await openMatch({ deckSeed: 1 });
    const dealt = __rooms.get(code)!.state!;
    const seenFirst = collect(first.client, "envido_resolved");
    const seenSecond = collect(second.client, "envido_resolved");
    expect(await first.client.timeout(10000).emitWithAck("call_envido", { action: "envido" })).toEqual({ ok: true });
    expect(await second.client.timeout(10000).emitWithAck("accept_envido", {})).toEqual({ ok: true });
    await sleep(300);
    for (const seen of [seenFirst, seenSecond]) {
      expect(seen).toHaveLength(1);
      expect(Object.keys(seen[0] as object).sort()).toEqual(ACCEPTED_KEYS);
      expect(seen[0]).toMatchObject({ accepted: true, roomCode: code, envidoPoints: { p1: dealt.envidoPoints.p1, p2: dealt.envidoPoints.p2 } });
      expect(Object.keys((seen[0] as { envidoPoints: object }).envidoPoints).sort()).toEqual(["p1", "p2"]);
      noCards(seen[0]);
    }
    // A regra da casa segue no estado: no meio da mão, nem os pontos do adversário nem as cartas dele.
    expect(memory(code).state!.phase).toBe("playing");
    for (const player of [first, second]) {
      const view = player.last() as unknown as { myRole: "p1" | "p2"; envidoPoints: Record<string, number>; showdown?: unknown[] };
      const other = view.myRole === "p1" ? "p2" : "p1";
      expect(view.envidoPoints[other]).toBe(0);
      expect(view.showdown ?? []).toEqual([]);
    }
  });

  it("Envido recusado no 1×1: o anúncio não traz número nenhum nem carta", async () => {
    const { first, second } = await openMatch({ deckSeed: 1 });
    const seenFirst = collect(first.client, "envido_resolved");
    const seenSecond = collect(second.client, "envido_resolved");
    expect(await first.client.timeout(10000).emitWithAck("call_envido", { action: "envido" })).toEqual({ ok: true });
    expect(await second.client.timeout(10000).emitWithAck("refuse_envido", {})).toEqual({ ok: true });
    await sleep(300);
    for (const seen of [seenFirst, seenSecond]) {
      expect(seen).toHaveLength(1);
      expect(Object.keys(seen[0] as object).sort()).toEqual(REFUSED_KEYS);
      expect(seen[0]).toMatchObject({ accepted: false });
      noCards(seen[0]);
    }
  });

  // Duplas e trios, com baralho fixo e sem Flor (semente 1: a equipe A e a B têm melhores envidos diferentes), em vez de sorteio.
  describe.each(["2v2", "3v3"] as const)("Envido aceito e recusado em %s (baralho fixo)", mode => {
    const openFixed = async () => {
      const deal = teamEngine.dealTeamHand;
      vi.spyOn(teamEngine, "dealTeamHand").mockImplementationOnce(state => deal(state, engine.makeDeckSeeded(1)));
      const match = await openTeamMatch(mode);
      const dealt = teamMemory(match.code).state!;
      expect(Object.values(dealt.hasFlor).some(Boolean)).toBe(false);
      const expected = teamEngine.dealTeamHand(dealt, engine.makeDeckSeeded(1));
      expect(dealt.hands).toEqual(expected.hands);
      return { ...match, dealt };
    };
    const negotiate = async (match: Awaited<ReturnType<typeof openFixed>>, answer: "accept_envido" | "refuse_envido") => {
      const { code, players, turn } = match;
      const seen = players.map(player => collect(player.client, "envido_resolved"));
      expect(await turn.client.timeout(10000).emitWithAck("team_action", { type: "call_envido", action: "envido" })).toEqual({ ok: true });
      const responderRole = teamMemory(code).state!.turn;
      const responder = players.find(player => player.last().myRole === responderRole)!;
      expect(await responder.client.timeout(10000).emitWithAck("team_action", { type: answer })).toEqual({ ok: true });
      await sleep(300);
      return seen;
    };

    it("aceito: todos os jogadores recebem o melhor envido de cada equipe, sem carta nenhuma", async () => {
      const match = await openFixed();
      const { dealt, players } = match;
      const best = (team: string) => Math.max(...dealt.playerOrder.filter(p => dealt.teams[p] === team).map(p => dealt.envidoPoints[p]));
      expect(best("A")).not.toBe(best("B"));
      expect(players).toHaveLength(mode === "2v2" ? 4 : 6);
      const seen = await negotiate(match, "accept_envido");
      for (const events of seen) {
        expect(events).toHaveLength(1);
        expect(Object.keys(events[0] as object).sort()).toEqual(ACCEPTED_TEAM_KEYS);
        expect(events[0]).toMatchObject({ accepted: true, teamGame: true, envidoPoints: { A: best("A"), B: best("B") } });
        expect(Object.keys((events[0] as { envidoPoints: object }).envidoPoints).sort()).toEqual(["A", "B"]);
        noCards(events[0]);
      }
    });

    it("recusado: nenhum jogador recebe número nem carta", async () => {
      const match = await openFixed();
      const seen = await negotiate(match, "refuse_envido");
      for (const events of seen) {
        expect(events).toHaveLength(1);
        expect(Object.keys(events[0] as object).sort()).toEqual(REFUSED_TEAM_KEYS);
        expect(events[0]).toMatchObject({ accepted: false, teamGame: true });
        noCards(events[0]);
      }
    });
  });

  it("P2-23-11 online: correr repetido (três cliques do jogador e um do adversário, juntos): um ponto, um aviso, uma mão seguinte", async () => {
    const { code, first, second } = await openMatch({ deckSeed: 1 });
    const foldedFirst = collect(first.client, "player_folded");
    const foldedSecond = collect(second.client, "player_folded");
    const before = await snapshot(code);
    expect(before.version).toBe(1);
    const acks = await Promise.all([
      first.client.timeout(10000).emitWithAck("fold_hand", {}),
      first.client.timeout(10000).emitWithAck("fold_hand", {}),
      second.client.timeout(10000).emitWithAck("fold_hand", {}),
      first.client.timeout(10000).emitWithAck("fold_hand", {}),
    ]);
    // A primeira desistência fecha a mão (entre mãos); as outras são recusadas pela regra, sem gravar.
    expect(acks[0]).toEqual({ ok: true });
    expect(acks.slice(1).every(ack => typeof ack?.error === "string")).toBe(true);
    const afterFold = await snapshot(code);
    expect(afterFold.version).toBe(2);
    expect(afterFold.lastEventId).toBe("fold_hand");
    const score = (afterFold.state as unknown as { score: Record<string, number> }).score;
    expect(score.p1 + score.p2).toBe(2); // chance de Envido aberta (ninguém jogou carta): correr vale 2
    // A mão seguinte é distribuída uma vez (1,5 s depois) e nada mais grava.
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline && (await snapshot(code)).version < 3) await sleep(100);
    await sleep(2000);
    const next = await snapshot(code);
    expect(next.version).toBe(3);
    expect(next.state.phase).toBe("playing");
    expect((next.state as unknown as { score: Record<string, number> }).score).toEqual(score);
    expect(first.last().myHand).toHaveLength(3);
    expect(second.last().myHand).toHaveLength(3);
    expect(foldedFirst).toHaveLength(1);
    expect(foldedSecond).toHaveLength(1);
    expect(memory(code).snapshotVersion).toBe(3);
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

  // ── P2-23-05: gravação do snapshot sem confirmação (falha injetada, MySQL real) ──
  // A injeção é determinística: a PRIMEIRA gravação da sala cujo evento casa com `matches`
  // lança, antes de gravar ("antes") ou depois de gravar de verdade ("depois", a resposta se
  // perdeu). `readsDown` faz a releitura do banco lançar enquanto estiver ligado.
  const UNCONFIRMED = "O servidor ainda não confirmou a última jogada desta mesa. Aguarde um instante e tente de novo.";
  function injectWrite(code: string, matches: (eventId: string) => boolean, when: "antes" | "depois") {
    const original = db.updateActiveOnlineGame;
    let fired = false;
    const writes: string[] = [];
    vi.spyOn(db, "updateActiveOnlineGame").mockImplementation(async (roomCode, expectedVersion, patch) => {
      if (roomCode === code) writes.push(String(patch.lastEventId));
      if (roomCode === code && !fired && matches(String(patch.lastEventId))) {
        fired = true;
        if (when === "antes") throw new Error("falha injetada antes do commit");
        await original(roomCode, expectedVersion, patch);
        throw new Error("falha injetada: commit feito, resposta perdida");
      }
      return original(roomCode, expectedVersion, patch);
    });
    const reads = { down: false, failed: 0 };
    const originalRead = db.getActiveOnlineGameByRoom;
    vi.spyOn(db, "getActiveOnlineGameByRoom").mockImplementation(async roomCode => {
      if (roomCode === code && reads.down) { reads.failed += 1; throw new Error("banco fora (leitura injetada)"); }
      return originalRead(roomCode);
    });
    return { writes, reads, fired: () => fired };
  }
  function collect(client: ClientSocket, event: string) {
    const seen: unknown[] = [];
    client.on(event, (payload: unknown) => seen.push(payload));
    return seen;
  }
  const memory = (code: string) => __rooms.get(code)!;

  it("P2-23-05 1×1, falha antes do commit: nada fica na memória, nenhum anúncio, e a mesma jogada vale depois", async () => {
    const { code, first, second } = await openMatch();
    const card = first.last().myHand[0].id;
    const seenBySecond = second.states.length;
    const rounds = collect(second.client, "round_result");
    const fault = injectWrite(code, id => id.startsWith("play_card:"), "antes");
    const ack = await first.client.timeout(10000).emitWithAck("play_card", { cardId: card });
    expect(fault.fired()).toBe(true);
    expect(ack?.ok).not.toBe(true);
    // Banco e memória na versão 1, mesa vazia: a jogada não existe em lugar nenhum.
    const stored = await snapshot(code);
    expect(stored.version).toBe(1);
    expect(stored.state.table).toHaveLength(0);
    expect(memory(code).snapshotVersion).toBe(1);
    expect(memory(code).state!.table).toHaveLength(0);
    expect(memory(code).storeDirty).toBeFalsy();
    await sleep(200);
    // O adversário não viu a carta fantasma.
    expect(second.states.slice(seenBySecond).every(state => state.table.length === 0)).toBe(true);
    expect(rounds).toHaveLength(0);
    // A mesma jogada, de novo, vale (a carta continua na mão).
    expect(await first.client.timeout(10000).emitWithAck("play_card", { cardId: card })).toEqual({ ok: true });
    expect((await snapshot(code)).version).toBe(2);
    expect(memory(code).snapshotVersion).toBe(2);
  });

  it("P2-23-05 1×1, commit feito e resposta perdida: a jogada vale uma vez, versão igual ao banco, e a sala segue", async () => {
    const { code, first, second } = await openMatch();
    const card = first.last().myHand[0].id;
    const fault = injectWrite(code, id => id.startsWith("play_card:"), "depois");
    const ack = await first.client.timeout(10000).emitWithAck("play_card", { cardId: card });
    expect(fault.fired()).toBe(true);
    // A releitura achou a gravação (versão seguinte, mesmo evento): segue como gravada.
    expect(ack).toEqual({ ok: true });
    expect((await snapshot(code)).version).toBe(2);
    expect(memory(code).snapshotVersion).toBe(2);
    await sleep(200);
    for (const player of [first, second]) {
      expect(player.last().version).toBe(2);
      expect(player.last().table).toHaveLength(1);
    }
    // Sem divergência de versão: a resposta do adversário grava na versão 3.
    expect(await second.client.timeout(10000).emitWithAck("play_card", { cardId: second.last().myHand[0].id })).toEqual({ ok: true });
    const stored = await snapshot(code);
    expect(stored.version).toBe(3);
    expect(stored.state.roundWins).toHaveLength(1);
    expect(fault.writes.filter(id => id === `play_card:${card}`)).toHaveLength(1);
  });

  it("P2-23-05 1×1, conflito de versão: a sala adota o banco, sem anúncio, e a próxima jogada grava em cima", async () => {
    const { code, first, second } = await openMatch();
    const card = first.last().myHand[0].id;
    const original = db.updateActiveOnlineGame;
    let raced = false;
    vi.spyOn(db, "updateActiveOnlineGame").mockImplementation(async (roomCode, expectedVersion, patch) => {
      if (roomCode === code && !raced && String(patch.lastEventId).startsWith("play_card:")) {
        raced = true;
        // Outra instância grava antes (uma marca que não muda a mão): a versão esperada some.
        await conn.execute("UPDATE activeOnlineGames SET version = version + 1, lastEventId = 'outra-instancia' WHERE roomCode = ?", [code]);
      }
      return original(roomCode, expectedVersion, patch);
    });
    const rounds = collect(second.client, "round_result");
    const ack = await first.client.timeout(10000).emitWithAck("play_card", { cardId: card });
    expect(ack).toEqual({ error: "Estado atualizado por outra instância. Tente novamente." });
    const stored = await snapshot(code);
    expect(stored.version).toBe(2);
    expect(stored.lastEventId).toBe("outra-instancia");
    expect(memory(code).snapshotVersion).toBe(2);
    expect(memory(code).state!.table).toHaveLength(0);
    expect(rounds).toHaveLength(0);
    expect(await first.client.timeout(10000).emitWithAck("play_card", { cardId: card })).toEqual({ ok: true });
    expect((await snapshot(code)).version).toBe(3);
  });

  it("P2-23-05 1×1, releitura também falha: a próxima ação da fila e a sincronização esperam o banco, e nada sai da memória", async () => {
    const { code, first, second } = await openMatch();
    const card = first.last().myHand[0].id;
    const fault = injectWrite(code, id => id.startsWith("play_card:"), "depois");
    fault.reads.down = true;
    const ack = await first.client.timeout(10000).emitWithAck("play_card", { cardId: card });
    expect(ack?.ok).not.toBe(true);
    expect(fault.reads.failed).toBeGreaterThan(0);
    // O commit aconteceu, mas a sala não sabe: fica marcada.
    expect(memory(code).storeDirty).toBe(true);
    expect((await snapshot(code)).version).toBe(2);
    const statesBefore = second.states.length;
    const rounds = collect(second.client, "round_result");
    // A próxima ação na fila (o adversário) e uma sincronização: recusadas com aviso, sem gravar.
    const reply = second.last().myHand[0].id;
    expect(await second.client.timeout(10000).emitWithAck("play_card", { cardId: reply })).toEqual({ error: UNCONFIRMED });
    expect(await second.client.timeout(10000).emitWithAck("sync_game_state", { roomCode: code })).toEqual({ error: UNCONFIRMED });
    expect(second.states.length).toBe(statesBefore);
    expect((await snapshot(code)).version).toBe(2);
    expect(fault.writes.filter(id => id === `play_card:${reply}`)).toHaveLength(0);
    // O banco volta: a próxima ação relê, os jogadores recebem o estado confirmado (v2) e a jogada grava (v3).
    fault.reads.down = false;
    expect(await second.client.timeout(10000).emitWithAck("play_card", { cardId: reply })).toEqual({ ok: true });
    expect(memory(code).storeDirty).toBeFalsy();
    const stored = await snapshot(code);
    expect(stored.version).toBe(3);
    expect(stored.state.roundWins).toHaveLength(1);
    await sleep(200);
    expect(rounds).toHaveLength(1);
    for (const player of [first, second]) {
      const versions = player.states.map(state => state.version as number);
      expect([...versions].sort((a, b) => a - b)).toEqual(versions);
      expect(versions[versions.length - 1]).toBe(3);
    }
  });

  it("P2-23-05 1×1, fim da partida com resposta perdida: um game_over só, resultado gravado uma vez", async () => {
    const { code, first, second } = await openMatch();
    const overs = collect(second.client, "game_over");
    const fault = injectWrite(code, id => id === "leave_match", "depois");
    const ack = await first.client.timeout(10000).emitWithAck("leave_match", {});
    expect(fault.fired()).toBe(true);
    expect(ack).toEqual({ ok: true });
    const deadline = Date.now() + 8000;
    let matches: unknown[] = [];
    while (Date.now() < deadline) {
      [matches] = await conn.execute("SELECT id FROM onlineMatches WHERE roomCode = ?", [code]) as unknown as [unknown[]];
      if (matches.length > 0) break;
      await sleep(100);
    }
    await sleep(400);
    expect(overs).toHaveLength(1);
    const [rows] = await conn.execute("SELECT id FROM onlineMatches WHERE roomCode = ?", [code]) as unknown as [unknown[]];
    expect(rows).toHaveLength(1);
    const stored = await snapshot(code);
    expect(stored.lastEventId).toBe("leave_match");
    // A memória ficou com o snapshot final gravado pela saída (versão 2); o registro do
    // resultado mexe na mesma linha depois (versão 3), sem mudar o estado da partida.
    expect(memory(code).state!.phase).toBe("game_over");
    expect(memory(code).snapshotVersion).toBe(2);
    expect(stored.state.phase).toBe("game_over");
    expect((stored.state as { winner?: string }).winner).toBe(memory(code).state!.winner);
    expect((stored.state as { score?: unknown }).score).toEqual(memory(code).state!.score);
  });

  /** Uma mesa de duplas (Mesa Presencial 2×2) começada, com o estado de cada jogador. */
  async function openTeamMatch(mode: "2v2" | "3v3" = "2v2") {
    const host = await newPlayer("dupla-1");
    const created = await host.client.timeout(6000).emitWithAck("create_in_person_table", { mode });
    expect(created?.success).toBe(true);
    const code = created.code as string;
    roomCodes.push(code);
    const others = [await newPlayer("dupla-2"), await newPlayer("dupla-3"), await newPlayer("dupla-4")];
    if (mode === "3v3") others.push(await newPlayer("trio-5"), await newPlayer("trio-6"));
    for (const other of others) {
      const joined = await other.client.timeout(6000).emitWithAck("join_room", { code, inPersonToken: created.inviteToken });
      expect(joined?.success).toBe(true);
    }
    const players = [host, ...others];
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline && !players.every(player => player.last()?.myHand?.length === 3)) await sleep(50);
    for (const player of players) expect(player.last()?.myHand).toHaveLength(3);
    const turn = players.find(player => player.last().turn === player.last().myRole)!;
    return { code, players, turn };
  }
  const teamMemory = (code: string) => __teamRooms.get(code)!;

  it("P2-23-05 duplas, falha antes do commit: a carta fantasma não fica na memória nem chega a ninguém", async () => {
    const { code, players, turn } = await openTeamMatch();
    const before = (await snapshot(code)).version;
    const card = turn.last().myHand[0].id;
    const counts = players.map(player => player.states.length);
    injectWrite(code, id => id.startsWith("team_play_card:"), "antes");
    const ack = await turn.client.timeout(10000).emitWithAck("team_play_card", { cardId: card });
    expect(ack?.ok).not.toBe(true);
    expect((await snapshot(code)).version).toBe(before);
    expect(teamMemory(code).snapshotVersion).toBe(before);
    expect(teamMemory(code).state!.table).toHaveLength(0);
    await sleep(200);
    players.forEach((player, index) => expect(player.states.slice(counts[index]).every(state => state.table.length === 0)).toBe(true));
    expect(await turn.client.timeout(10000).emitWithAck("team_play_card", { cardId: card })).toEqual({ ok: true });
    expect((await snapshot(code)).version).toBe(before + 1);
  });

  // ── P2-23-03: identidade do vínculo socket/mesa (A→B→A) ──
  it("P2-23-03: ação enfileirada na mesa A não roda depois de o socket ir para B e voltar para A (A→B→A)", async () => {
    const { code, first, second } = await openMatch();
    const gate = makeGate(id => id.startsWith("play_card:"));
    const original = db.updateActiveOnlineGame;
    const writes: string[] = [];
    vi.spyOn(db, "updateActiveOnlineGame").mockImplementation(async (roomCode, expectedVersion, patch) => {
      if (roomCode === code) writes.push(String(patch.lastEventId));
      if (roomCode === code && gate.matches(String(patch.lastEventId)) && gate.claim()) await gate.wait();
      return original(roomCode, expectedVersion, patch);
    });
    const firstCard = first.last().myHand[0].id;
    const firstAck = first.client.timeout(10000).emitWithAck("play_card", { cardId: firstCard });
    await gate.reached;
    // Na fila da mesa A, atrás da gravação parada: o Truco do adversário.
    const queued = second.client.timeout(10000).emitWithAck("call_truco", {});
    await sleep(100);
    // Enquanto espera, o vínculo do socket vai para outra mesa e volta para a mesma A.
    const socketId = second.client.id!;
    __socketToRoom.set(socketId, "OUTRA");
    __socketToRoom.set(socketId, code);
    gate.open();
    expect(await firstAck).toEqual({ ok: true });
    expect(await queued).toEqual({ error: "A mesa mudou antes desta ação; ela foi cancelada" });
    expect(writes.filter(id => id === "call_truco")).toHaveLength(0);
    // Sem trava presa (nada de impasse): o vínculo novo age normalmente na mesma mesa.
    expect(await second.client.timeout(10000).emitWithAck("play_card", { cardId: second.last().myHand[0].id })).toEqual({ ok: true });
    expect((await snapshot(code)).version).toBe(3);
  });

  it("P2-23-03: regravar o mesmo vínculo (sincronização) não cancela a ação legítima que já esperava na fila", async () => {
    const { code, first, second } = await openMatch();
    const gate = makeGate(id => id.startsWith("play_card:"));
    const original = db.updateActiveOnlineGame;
    vi.spyOn(db, "updateActiveOnlineGame").mockImplementation(async (roomCode, expectedVersion, patch) => {
      if (roomCode === code && gate.matches(String(patch.lastEventId)) && gate.claim()) await gate.wait();
      return original(roomCode, expectedVersion, patch);
    });
    const firstAck = first.client.timeout(10000).emitWithAck("play_card", { cardId: first.last().myHand[0].id });
    await gate.reached;
    const replyCard = second.last().myHand[0].id;
    const queued = second.client.timeout(10000).emitWithAck("play_card", { cardId: replyCard });
    await sleep(100);
    __socketToRoom.set(second.client.id!, code);
    gate.open();
    expect(await firstAck).toEqual({ ok: true });
    expect(await queued).toEqual({ ok: true });
    expect((await snapshot(code)).version).toBe(3);
  });

  it("P3-23-09: com a fila da mesa cheia, a ação do jogador volta com aviso e não roda; a jogada que segurava a mesa termina", async () => {
    const { code, first, second } = await openMatch();
    const undo = configureRoomLockForTests({ maxQueue: 2, warn: () => {} });
    try {
      const gate = makeGate(id => id.startsWith("play_card:"));
      const original = db.updateActiveOnlineGame;
      const writes: string[] = [];
      vi.spyOn(db, "updateActiveOnlineGame").mockImplementation(async (roomCode, expectedVersion, patch) => {
        if (roomCode === code) writes.push(String(patch.lastEventId));
        if (roomCode === code && gate.matches(String(patch.lastEventId)) && gate.claim()) await gate.wait();
        return original(roomCode, expectedVersion, patch);
      });
      const firstAck = first.client.timeout(10000).emitWithAck("play_card", { cardId: first.last().myHand[0].id });
      await gate.reached;
      const queued = second.client.timeout(10000).emitWithAck("play_card", { cardId: second.last().myHand[0].id });
      await sleep(100);
      expect(roomLockStats(code)).toMatchObject({ depth: 2, waiting: 1, running: { label: "play_card" } });
      const refused = await second.client.timeout(10000).emitWithAck("call_truco", {});
      expect(refused).toEqual({ error: "A mesa está com muitas ações na fila. Aguarde um instante e tente de novo.", code: "room_busy", scope: "room" });
      gate.open();
      expect(await firstAck).toEqual({ ok: true });
      expect(await queued).toEqual({ ok: true });
      expect(writes.filter(id => id === "call_truco")).toHaveLength(0);
      expect((await snapshot(code)).version).toBe(3);
      await sleep(50);
      expect(roomLockStats(code)).toBeNull();
    } finally {
      undo();
    }
  });

  // ── P2-23-02: sincronização completa (equipes e trios, cliente novo, concorrência) ──
  /** Segura a primeira leitura do snapshot do usuário (a leitura feita antes da fila da sincronização). */
  function holdFirstUserRead(userId: number) {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let started!: () => void;
    const reading = new Promise<void>(resolve => { started = resolve; });
    const original = db.getActiveOnlineGameForUser;
    let claimed = false;
    vi.spyOn(db, "getActiveOnlineGameForUser").mockImplementation(async id => {
      const row = await original(id);
      if (id === userId && !claimed) { claimed = true; started(); await held; }
      return row;
    });
    return { release, reading };
  }

  it("P2-23-02 duplas: sincronização com leitura velha não regride a memória nem a tela, e a voz sai só da versão adotada", async () => {
    const { code, players, turn } = await openTeamMatch();
    const before = (await snapshot(code)).version;
    const late = players.find(player => player !== turn)!;
    const hold = holdFirstUserRead(late.userId);
    const voices = collect(late.client, "negotiation_voice");
    const sync = late.client.timeout(10000).emitWithAck("sync_game_state", { roomCode: code });
    await hold.reading;
    expect(await turn.client.timeout(10000).emitWithAck("team_play_card", { cardId: turn.last().myHand[0].id })).toEqual({ ok: true });
    const seen = late.states.length;
    hold.release();
    const ack = await sync;
    expect(ack).toEqual({ ok: true, version: before + 1 });
    await sleep(200);
    const delivered = late.states.slice(seen);
    expect(delivered.length).toBeGreaterThan(0);
    for (const state of delivered) {
      expect(state.version).toBe(before + 1);
      expect(state.table).toHaveLength(1);
    }
    expect(teamMemory(code).snapshotVersion).toBe(before + 1);
    expect(voices).toHaveLength(0);
  });

  it("P2-23-02 trios: seis sincronizações concorrentes durante uma jogada e um cliente novo do mesmo jogador ficam na mesma versão do banco", async () => {
    const host = await newPlayer("trio-1");
    const created = await host.client.timeout(6000).emitWithAck("create_in_person_table", { mode: "3v3" });
    expect(created?.success).toBe(true);
    const code = created.code as string;
    roomCodes.push(code);
    const players = [host];
    for (let index = 2; index <= 6; index++) {
      const other = await newPlayer(`trio-${index}`);
      expect((await other.client.timeout(6000).emitWithAck("join_room", { code, inPersonToken: created.inviteToken }))?.success).toBe(true);
      players.push(other);
    }
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline && !players.every(player => player.last()?.myHand?.length === 3)) await sleep(50);
    for (const player of players) expect(player.last()?.myHand).toHaveLength(3);
    const turn = players.find(player => player.last().turn === player.last().myRole)!;
    const before = (await snapshot(code)).version;
    // A jogada segura a gravação; as seis sincronizações chegam juntas e esperam na fila da mesa.
    const gate = makeGate(id => id.startsWith("team_play_card:"));
    const original = db.updateActiveOnlineGame;
    vi.spyOn(db, "updateActiveOnlineGame").mockImplementation(async (roomCode, expectedVersion, patch) => {
      if (roomCode === code && gate.matches(String(patch.lastEventId)) && gate.claim()) await gate.wait();
      return original(roomCode, expectedVersion, patch);
    });
    const play = turn.client.timeout(10000).emitWithAck("team_play_card", { cardId: turn.last().myHand[0].id });
    await gate.reached;
    const syncs = players.map(player => player.client.timeout(10000).emitWithAck("sync_game_state", { roomCode: code }));
    await sleep(200);
    gate.open();
    expect(await play).toEqual({ ok: true });
    for (const ack of await Promise.all(syncs)) expect(ack).toEqual({ ok: true, version: before + 1 });
    await sleep(200);
    for (const player of players) {
      const versions = player.states.map(state => state.version as number);
      expect([...versions].sort((a, b) => a - b)).toEqual(versions);
      expect(player.last().version).toBe(before + 1);
      expect(player.last().table).toHaveLength(1);
    }
    // Um cliente novo do mesmo jogador (outra conexão) reconecta e recebe a mesma versão.
    const fresh = connectClient(url, { path: "/api/socketio", transports: ["websocket"], forceNew: true, reconnection: false });
    clients.push(fresh);
    await new Promise<void>(resolve => fresh.on("connect", () => resolve()));
    expect((await fresh.timeout(6000).emitWithAck("auth", { userId: players[3].userId, userName: "Jogador trio-4" }))?.success).toBe(true);
    const freshStates: View[] = [];
    fresh.on("game_state", (state: View) => freshStates.push(state));
    const reconnected = await fresh.timeout(10000).emitWithAck("reconnect_game", {});
    expect(reconnected).toMatchObject({ success: true, roomCode: code, teamGame: true, version: before + 1 });
    await sleep(200);
    expect(freshStates.at(-1)?.version).toBe(before + 1);
    expect(__teamRooms.get(code)!.participants.get(players[3].last().myRole as never)?.socketId).toBe(fresh.id);
    expect((await snapshot(code)).version).toBe(before + 1);
  });

  it("P2-23-05 duplas, commit feito e resposta perdida, com a releitura fora: espera o banco e depois segue sem divergir", async () => {
    const { code, players, turn } = await openTeamMatch();
    const before = (await snapshot(code)).version;
    const card = turn.last().myHand[0].id;
    const fault = injectWrite(code, id => id.startsWith("team_play_card:"), "depois");
    fault.reads.down = true;
    const ack = await turn.client.timeout(10000).emitWithAck("team_play_card", { cardId: card });
    expect(ack?.ok).not.toBe(true);
    expect(teamMemory(code).storeDirty).toBe(true);
    expect((await snapshot(code)).version).toBe(before + 1);
    // Quem joga em seguida (a vez gravada no banco) espera a confirmação do banco.
    const stored = await snapshot(code);
    const nextPlayer = players.find(player => player.last().myRole === stored.state.turn)!;
    expect(nextPlayer).not.toBe(turn);
    expect(await nextPlayer.client.timeout(10000).emitWithAck("team_play_card", { cardId: nextPlayer.last().myHand[0].id })).toEqual({ error: UNCONFIRMED });
    expect((await snapshot(code)).version).toBe(before + 1);
    // Com o banco de volta, a próxima ação relê: todos recebem a versão confirmada e a jogada grava em cima.
    fault.reads.down = false;
    expect(await nextPlayer.client.timeout(10000).emitWithAck("team_play_card", { cardId: nextPlayer.last().myHand[0].id })).toEqual({ ok: true });
    expect(teamMemory(code).storeDirty).toBeFalsy();
    expect((await snapshot(code)).version).toBe(before + 2);
    expect(teamMemory(code).snapshotVersion).toBe(before + 2);
    await sleep(200);
    for (const player of players) {
      const versions = player.states.map(state => state.version as number);
      expect([...versions].sort((a, b) => a - b)).toEqual(versions);
      expect(versions[versions.length - 1]).toBe(before + 2);
    }
  });
});

//
// Rótulo usado pelo teste de ordem na limpeza.
void onlineRooms;
