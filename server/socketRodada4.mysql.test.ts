/**
 * Rodada 4 do PR #23 (reauditoria do GPT do `df4e96b`): o servidor real (initSocketServer),
 * sockets de verdade e um MySQL local. Nada espera por sorte: cada falha é injetada num ponto
 * conhecido (portão controlado pelo teste, escrita que lança depois do commit, leitura que
 * lança ou devolve nulo).
 *
 *   P2-23-15  o vínculo do socket muda (A→B→A) enquanto a sala relê o banco: a ação antiga não age
 *   P2-23-17  releitura sem linha, sem banco ou ilegível não libera a memória
 *   P2-23-18  a gravação só é reconhecida como própria se a linha é a que a operação escreveria
 *   P2-23-19  o fim de duplas e trios é recuperado sozinho e entregue uma vez a todos os assentos
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco \
 *     pnpm vitest run --no-file-parallelism server/socketRodada4.mysql.test.ts
 */
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { io as connectClient, type Socket as ClientSocket } from "socket.io-client";
import mysql from "mysql2/promise";
import type { Server } from "socket.io";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { activeOnlineGames, onlineMatches, onlineRooms, users } from "../drizzle/schema";
import { eq } from "drizzle-orm";
import * as db from "./db";
import * as engine from "../shared/gameEngine";
import * as teamEngine from "../shared/teamGameEngine";
import { SnapshotUnconfirmedError, __rooms, __socketToRoom, __teamRooms, __userToRoom, initSocketServer, persistRoomState, persistTeamRoomState } from "./socketServer";
import { mysqlTestUrl } from "./authMysqlTestHarness";

const TAG = `r4-${Date.now()}`.slice(0, 20);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const UNCONFIRMED = "O servidor ainda não confirmou a última jogada desta mesa. Aguarde um instante e tente de novo.";

type Card = { id: string };
type View = { myRole: string; turn: string; myHand: Card[]; table: unknown[]; phase: string; version?: number; roomCode: string };
type Player = { client: ClientSocket; userId: number; userName: string; states: View[]; last: () => View; overs: Array<Record<string, unknown>> };

function makeGate() {
  let open!: () => void;
  const opened = new Promise<void>(resolve => { open = resolve; });
  let entered!: () => void;
  const reached = new Promise<void>(resolve => { entered = resolve; });
  let held = false;
  return { open, reached, claim: () => { if (held) return false; held = true; entered(); return true; }, wait: () => opened };
}

describe.skipIf(!mysqlTestUrl)("rodada 4 do PR 23 (MySQL real, sockets de verdade)", () => {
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
    client.on("game_state", (state: View) => states.push(state));
    client.on("game_over", (payload: Record<string, unknown>) => overs.push(payload));
    return { client, userId, userName, states, overs, last: () => states[states.length - 1] };
  }

  async function newPlayer(label: string): Promise<Player> {
    const d = (await db.getDb())!;
    seq += 1;
    const userName = `Jogador ${label}`;
    const [row] = await d.insert(users).values({ openId: `local:${TAG}-${seq}-${label}`, name: userName });
    userIds.push(row.insertId);
    return connectAs(row.insertId, userName);
  }

  async function openMatch() {
    const host = await newPlayer("anfitrião");
    const guest = await newPlayer("convidado");
    const created = await host.client.timeout(6000).emitWithAck("create_room", { mode: "1v1" });
    expect(created?.success).toBe(true);
    const code = created.code as string;
    roomCodes.push(code);
    expect((await guest.client.timeout(6000).emitWithAck("join_room", { code }))?.success).toBe(true);
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && !(host.last()?.myHand?.length === 3 && guest.last()?.myHand?.length === 3)) await sleep(50);
    expect(host.last()?.myHand).toHaveLength(3);
    expect(guest.last()?.myHand).toHaveLength(3);
    const first = host.last().turn === host.last().myRole ? host : guest;
    const second = first === host ? guest : host;
    return { code, first, second };
  }

  /** Mesa de duplas (2v2, 4 jogadores) ou trios (3v3, 6 jogadores) começada. */
  async function openTeamMatch(mode: "2v2" | "3v3") {
    const count = mode === "2v2" ? 4 : 6;
    const host = await newPlayer(`${mode}-1`);
    const created = await host.client.timeout(6000).emitWithAck("create_in_person_table", { mode });
    expect(created?.success).toBe(true);
    const code = created.code as string;
    roomCodes.push(code);
    const players = [host];
    for (let index = 2; index <= count; index++) {
      const other = await newPlayer(`${mode}-${index}`);
      expect((await other.client.timeout(6000).emitWithAck("join_room", { code, inPersonToken: created.inviteToken }))?.success).toBe(true);
      players.push(other);
    }
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline && !players.every(player => player.last()?.myHand?.length === 3)) await sleep(50);
    for (const player of players) expect(player.last()?.myHand).toHaveLength(3);
    const turn = players.find(player => player.last().turn === player.last().myRole)!;
    return { code, players, turn };
  }

  async function row(code: string) {
    const d = (await db.getDb())!;
    const [stored] = await d.select().from(activeOnlineGames).where(eq(activeOnlineGames.roomCode, code));
    return stored;
  }
  const memory = (code: string) => __rooms.get(code)!;
  const teamMemory = (code: string) => __teamRooms.get(code)!;

  /** A PRIMEIRA gravação cujo evento casa lança: antes de gravar, ou depois de gravar de verdade (resposta perdida). */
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
    const reads = { down: false, absent: false, failed: 0 };
    const originalRead = db.getActiveOnlineGameByRoom;
    vi.spyOn(db, "getActiveOnlineGameByRoom").mockImplementation(async roomCode => {
      if (roomCode === code && reads.down) { reads.failed += 1; throw new Error("banco fora (leitura injetada)"); }
      if (roomCode === code && reads.absent) { reads.failed += 1; return null; }
      return originalRead(roomCode);
    });
    return { writes, reads, fired: () => fired };
  }

  // ── P2-23-15: o vínculo muda durante a releitura que a própria ação espera ──
  it("P2-23-15: A→B→A enquanto a sala relê o banco (depois da primeira conferência): a ação antiga é cancelada e nada grava", async () => {
    const { code, first, second } = await openMatch();
    const gate = makeGate();
    const originalRead = db.getActiveOnlineGameByRoom;
    // A sala está marcada (gravação anterior sem confirmação): a próxima ação relê o banco, e a leitura fica parada.
    memory(code).storeDirty = true;
    vi.spyOn(db, "getActiveOnlineGameByRoom").mockImplementation(async roomCode => {
      if (roomCode === code && gate.claim()) await gate.wait();
      return originalRead(roomCode);
    });
    const writes: string[] = [];
    const originalWrite = db.updateActiveOnlineGame;
    vi.spyOn(db, "updateActiveOnlineGame").mockImplementation(async (roomCode, expectedVersion, patch) => {
      if (roomCode === code) writes.push(String(patch.lastEventId));
      return originalWrite(roomCode, expectedVersion, patch);
    });
    const card = first.last().myHand[0].id;
    const ack = first.client.timeout(10000).emitWithAck("play_card", { cardId: card });
    await gate.reached;
    // A ação já passou pela conferência do vínculo e está na releitura; só agora o socket vai para outra mesa e volta.
    __socketToRoom.set(first.client.id!, "OUTRA");
    __socketToRoom.set(first.client.id!, code);
    gate.open();
    expect(await ack).toEqual({ error: "A mesa mudou antes desta ação; ela foi cancelada" });
    expect(writes.filter(id => id === `play_card:${card}`)).toHaveLength(0);
    expect((await row(code)).version).toBe(1);
    expect(memory(code).state!.table).toHaveLength(0);
    // O vínculo novo age normalmente na mesma mesa, e a sala não ficou presa.
    expect(await first.client.timeout(10000).emitWithAck("play_card", { cardId: card })).toEqual({ ok: true });
    expect((await row(code)).version).toBe(2);
    expect(second.last()).toBeTruthy();
  });

  it("P2-23-15: sem troca de vínculo, a ação que esperou a releitura roda (sem falso cancelamento)", async () => {
    const { code, first } = await openMatch();
    memory(code).storeDirty = true;
    const card = first.last().myHand[0].id;
    expect(await first.client.timeout(10000).emitWithAck("play_card", { cardId: card })).toEqual({ ok: true });
    expect((await row(code)).version).toBe(2);
    expect(memory(code).storeDirty).toBeFalsy();
  });

  // ── P2-23-15, metade da reconexão: reconnect_game relê a mesa do jogador depois da releitura ──
  it("P2-23-15 reconnect_game: o jogador vai para outra mesa enquanto a reconexão espera a releitura: ela é recusada e não age na mesa nova", async () => {
    const { code, first } = await openMatch();
    const gate = makeGate();
    const originalRead = db.getActiveOnlineGameByRoom;
    memory(code).storeDirty = true;
    vi.spyOn(db, "getActiveOnlineGameByRoom").mockImplementation(async roomCode => {
      if (roomCode === code && gate.claim()) await gate.wait();
      return originalRead(roomCode);
    });
    const versionBefore = (await row(code)).version;
    const ack = first.client.timeout(10000).emitWithAck("reconnect_game", {});
    await gate.reached;
    // A reconexão já tomou a trava da mesa e está na releitura; só agora o jogador vai para outra mesa.
    __userToRoom.set(first.userId, "OUTRA1");
    gate.open();
    expect(await ack).toEqual({ error: "A sua mesa mudou; tente reconectar de novo." });
    expect((await row(code)).version).toBe(versionBefore);
    expect(__userToRoom.get(first.userId)).toBe("OUTRA1");
    // Voltando à mesa dele, a reconexão segue normalmente (a sala não ficou presa).
    __userToRoom.set(first.userId, code);
    expect(await first.client.timeout(10000).emitWithAck("reconnect_game", {})).toMatchObject({ success: true, roomCode: code });
  });

  it("candidato 6: reconnect_game com a sala marcada e o banco fora: recusado com o motivo, sem reassentar; com o banco de volta, reconecta", async () => {
    const { code, first } = await openMatch();
    const seam = injectWrite(code, () => false, "antes");
    memory(code).storeDirty = true;
    seam.reads.down = true;
    const seated = memory(code).playerMap[first.last().myRole];
    expect(await first.client.timeout(10000).emitWithAck("reconnect_game", {})).toEqual({ error: UNCONFIRMED });
    expect(memory(code).playerMap[first.last().myRole]).toBe(seated);
    expect(memory(code).storeDirty).toBe(true);
    seam.reads.down = false;
    expect(await first.client.timeout(10000).emitWithAck("reconnect_game", {})).toMatchObject({ success: true, roomCode: code });
    expect(memory(code).storeDirty).toBeFalsy();
  });

  it("candidato 49: quem voltou com uma conexão nova (por sincronização) joga com ela, e o adversário recebe a jogada", async () => {
    const { code, first, second } = await openMatch();
    const card = first.last().myHand[0].id;
    first.client.disconnect();
    await sleep(150);
    const back = await connectAs(first.userId, first.userName);
    expect(await back.client.timeout(10000).emitWithAck("sync_game_state", { roomCode: code })).toMatchObject({ ok: true });
    await sleep(150);
    expect(back.last()?.myHand).toHaveLength(3);
    const seen = second.states.length;
    // A conexão antiga não existe mais: a jogada só pode vir da nova, e é a mesma vez.
    expect(await back.client.timeout(10000).emitWithAck("play_card", { cardId: card })).toEqual({ ok: true });
    await sleep(150);
    expect((await row(code)).version).toBeGreaterThanOrEqual(2);
    expect(second.states.length).toBeGreaterThan(seen);
    expect(second.last().table).toHaveLength(1);
  });

  it("candidato 51: sync_game_state: a partida ativa do jogador muda entre a leitura da chegada e a da trava: a sincronização é recusada e não mexe na sala", async () => {
    const { code, first } = await openMatch();
    const original = db.getActiveOnlineGameForUser;
    let reads = 0;
    vi.spyOn(db, "getActiveOnlineGameForUser").mockImplementation(async userId => {
      const stored = await original(userId);
      if (userId !== first.userId) return stored;
      reads += 1;
      // A primeira leitura (na chegada) é a mesa do jogador; a segunda (já com a trava) devolve outra mesa.
      return reads === 2 && stored ? { ...stored, roomCode: "OUTRA2" } : stored;
    });
    const seen = first.states.length;
    const versionBefore = (await row(code)).version;
    expect(await first.client.timeout(10000).emitWithAck("sync_game_state", { roomCode: code })).toEqual({ error: "A sua mesa mudou; sincronize de novo." });
    await sleep(150);
    expect(reads).toBe(2);
    // Nada foi emitido nem adotado, e o banco não mudou.
    expect(first.states.length).toBe(seen);
    expect((await row(code)).version).toBe(versionBefore);
    // Sem a troca, a mesma sincronização segue normalmente.
    reads = 99;
    expect(await first.client.timeout(10000).emitWithAck("sync_game_state", { roomCode: code })).toMatchObject({ ok: true });
  });

  it("candidato 14: o ponteiro de mesa aponta para uma sala em espera sem estado e a partida ativa é outra: a reconexão segue na partida ativa", async () => {
    const { code, first } = await openMatch();
    // O jogador abriu uma sala em espera noutra aba: o ponteiro mudou, mas a partida ativa continua a mesma.
    __userToRoom.set(first.userId, "ESPERA1");
    expect(await first.client.timeout(10000).emitWithAck("reconnect_game", {})).toMatchObject({ success: true, roomCode: code });
    expect(__userToRoom.get(first.userId)).toBe(code);
  });

  // ── P2-23-17: nem a ausência de exceção, nem a ausência de linha, confirmam a memória ──
  it("P2-23-17: commit feito, resposta perdida e a releitura devolve NULO: a sala continua marcada e nada sai da memória", async () => {
    const { code, first, second } = await openMatch();
    const card = first.last().myHand[0].id;
    const fault = injectWrite(code, id => id.startsWith("play_card:"), "depois");
    fault.reads.absent = true;
    const seenBySecond = second.states.length;
    const ack = await first.client.timeout(10000).emitWithAck("play_card", { cardId: card });
    expect(ack?.ok).not.toBe(true);
    expect(fault.reads.failed).toBeGreaterThan(0);
    // O commit aconteceu (v2), mas a sala não sabe: não pode declarar a memória confiável.
    expect((await row(code)).version).toBe(2);
    expect(memory(code).storeDirty).toBe(true);
    // Nenhum anúncio e nenhuma jogada: a próxima ação e a sincronização esperam o banco.
    const reply = second.last().myHand[0].id;
    expect(await second.client.timeout(10000).emitWithAck("play_card", { cardId: reply })).toEqual({ error: UNCONFIRMED });
    expect(await second.client.timeout(10000).emitWithAck("sync_game_state", { roomCode: code })).toEqual({ error: UNCONFIRMED });
    expect(fault.writes.filter(id => id === `play_card:${reply}`)).toHaveLength(0);
    expect(second.states.slice(seenBySecond).every(state => state.table.length === 0)).toBe(true);
    // A linha volta: a próxima ação relê, a sala adota a v2 confirmada e a resposta grava em cima (v3).
    fault.reads.absent = false;
    expect(await second.client.timeout(10000).emitWithAck("play_card", { cardId: reply })).toEqual({ ok: true });
    expect(memory(code).storeDirty).toBeFalsy();
    expect((await row(code)).version).toBe(3);
  });

  it("P2-23-17: banco indisponível (a leitura devolve nulo e não há conexão): a sala fica marcada, com o motivo", async () => {
    const { code } = await openMatch();
    const room = memory(code);
    const before = room.state;
    room.storeDirty = true;
    vi.spyOn(db, "getActiveOnlineGameByRoom").mockResolvedValue(null);
    vi.spyOn(db, "getDb").mockResolvedValue(null);
    await expect(persistRoomState(room, "qualquer")).rejects.toMatchObject({ name: "SnapshotUnconfirmedError", reason: "banco_indisponivel" });
    expect(room.storeDirty).toBe(true);
    expect(room.state).toBe(before);
  });

  it("P2-23-17: banco de pé e linha ausente numa sala que já gravou: a sala fica marcada, com o motivo", async () => {
    const { code } = await openMatch();
    const room = memory(code);
    const before = room.state;
    room.storeDirty = true;
    vi.spyOn(db, "getActiveOnlineGameByRoom").mockResolvedValue(null);
    const error = await persistRoomState(room, "qualquer").catch(e => e);
    expect(error).toBeInstanceOf(SnapshotUnconfirmedError);
    expect(error.reason).toBe("ausente");
    expect(room.storeDirty).toBe(true);
    expect(room.state).toBe(before);
  });

  it.each([
    ["JSON ilegível", "{não é json"],
    ["JSON nulo", "null"],
    ["objeto sem fase", "{}"],
    ["valor que não é objeto", "42"],
  ])("P2-23-17: leitura inválida (%s) não troca a memória nem a libera", async (_label, stateJson) => {
    const { code } = await openMatch();
    const room = memory(code);
    const before = room.state;
    const stored = await row(code);
    room.storeDirty = true;
    vi.spyOn(db, "getActiveOnlineGameByRoom").mockResolvedValue({ ...stored, stateJson });
    const error = await persistRoomState(room, "qualquer").catch(e => e);
    expect(error).toBeInstanceOf(SnapshotUnconfirmedError);
    expect(error.reason).toBe("invalido");
    expect(room.storeDirty).toBe(true);
    expect(room.state).toBe(before);
  });

  it("P2-23-17: snapshot encerrado: a sala adota o fim gravado e é liberada; a mudança calculada não é gravada", async () => {
    const { code } = await openMatch();
    const room = memory(code);
    const finishedState = { ...room.state!, phase: "game_over", winner: "p1" };
    await conn.execute("UPDATE activeOnlineGames SET status = 'finished', version = version + 1, stateJson = ? WHERE roomCode = ?", [JSON.stringify(finishedState), code]);
    room.storeDirty = true;
    const written = await persistRoomState(room, "qualquer");
    expect(written).toBe(false);
    expect(room.storeDirty).toBe(false);
    expect(room.state!.phase).toBe("game_over");
    expect(room.snapshotVersion).toBe((await row(code)).version);
  });

  it("P2-23-17: snapshot ativo: a sala adota o estado e a versão gravados e é liberada", async () => {
    const { code, first } = await openMatch();
    const room = memory(code);
    // Outra instância jogou uma carta (v2); esta cópia ficou marcada e atrasada.
    expect(await first.client.timeout(10000).emitWithAck("play_card", { cardId: first.last().myHand[0].id })).toEqual({ ok: true });
    const advanced = await row(code);
    room.state = JSON.parse(JSON.stringify(room.state));
    room.state!.table = [];
    room.snapshotVersion = 1;
    room.storeDirty = true;
    expect(await persistRoomState(room, "qualquer")).toBe(false);
    expect(room.storeDirty).toBe(false);
    expect(room.snapshotVersion).toBe(advanced.version);
    expect(room.state!.table).toHaveLength(1);
  });

  // ── P2-23-18: identidade da gravação ──
  const copyOf = <T extends { state: unknown }>(room: T): T => ({ ...room, state: JSON.parse(JSON.stringify(room.state)) });

  it("P2-23-18 1×1: duas instâncias, MESMO evento (próxima mão), baralhos diferentes, resposta perdida: a segunda não toma a gravação da primeira como sua", async () => {
    const { code } = await openMatch();
    const a = memory(code);
    a.state = { ...a.state!, phase: "between_hands" };
    expect(await persistRoomState(a, "mao_encerrada")).toBe(true);
    const b = copyOf(a);
    // A instância A distribui e grava primeiro.
    a.state = engine.dealHand(a.state!, engine.makeDeckSeeded(11));
    expect(await persistRoomState(a, "next_hand:resume")).toBe(true);
    const winner = await row(code);
    // A instância B distribui outro baralho com o MESMO evento sobre a mesma versão e a resposta se perde.
    b.state = engine.dealHand(b.state!, engine.makeDeckSeeded(22));
    expect(JSON.stringify(b.state)).not.toBe(winner.stateJson);
    vi.spyOn(db, "updateActiveOnlineGame").mockImplementationOnce(async () => { throw new Error("resposta perdida"); });
    await expect(persistRoomState(b, "next_hand:resume")).rejects.toThrow("resposta perdida");
    // B ficou com a mão que está gravada (a de A), nunca com a que ela mesma calculou.
    expect(b.snapshotVersion).toBe(winner.version);
    expect(b.state!.hands).toEqual(a.state!.hands);
    expect(b.storeDirty).toBeFalsy();
  });

  it("P2-23-18 1×1: conflito de versão com o mesmo evento: a segunda perde a gravação e adota a primeira", async () => {
    const { code } = await openMatch();
    const a = memory(code);
    a.state = { ...a.state!, phase: "between_hands" };
    expect(await persistRoomState(a, "mao_encerrada")).toBe(true);
    const b = copyOf(a);
    a.state = engine.dealHand(a.state!, engine.makeDeckSeeded(11));
    expect(await persistRoomState(a, "next_hand:resume")).toBe(true);
    b.state = engine.dealHand(b.state!, engine.makeDeckSeeded(22));
    expect(await persistRoomState(b, "next_hand:resume")).toBe(false);
    expect(b.state!.hands).toEqual(a.state!.hands);
    expect(b.snapshotVersion).toBe((await row(code)).version);
  });

  it("P2-23-18 1×1: dois tempos esgotados iguais (mesmo evento, mesmo resultado): a segunda reconhece a linha igual como a que escreveria", async () => {
    const { code, first } = await openMatch();
    const a = memory(code);
    const turnPlayer = a.state!.turn;
    const folded = JSON.parse(JSON.stringify({ ...engine.fold(a.state!, turnPlayer).state, phase: "between_hands" }));
    const b = copyOf(a);
    a.state = folded;
    expect(await persistRoomState(a, "turn_timeout")).toBe(true);
    const winner = await row(code);
    b.state = JSON.parse(JSON.stringify(folded));
    vi.spyOn(db, "updateActiveOnlineGame").mockImplementationOnce(async () => { throw new Error("resposta perdida"); });
    // A linha gravada é byte a byte a que B gravaria: o que B anunciaria é o que está gravado.
    expect(await persistRoomState(b, "turn_timeout")).toBe(true);
    expect(b.snapshotVersion).toBe(winner.version);
    expect((await row(code)).version).toBe(winner.version);
    expect(first.client.connected).toBe(true);
  });

  it("P2-23-18 duplas: duas instâncias, MESMO evento (próxima mão), resposta perdida: a segunda adota a mão gravada pela primeira", async () => {
    const { code } = await openTeamMatch("2v2");
    const a = teamMemory(code);
    a.state = { ...a.state!, phase: "between_hands" };
    expect(await persistTeamRoomState(a, "mao_encerrada")).toBe(true);
    const b = { ...a, state: JSON.parse(JSON.stringify(a.state)) };
    a.state = teamEngine.dealTeamHand(a.state!);
    expect(await persistTeamRoomState(a, "next_hand:resume")).toBe(true);
    const winner = await row(code);
    b.state = teamEngine.dealTeamHand(b.state);
    expect(JSON.stringify(b.state)).not.toBe(winner.stateJson);
    vi.spyOn(db, "updateActiveOnlineGame").mockImplementationOnce(async () => { throw new Error("resposta perdida"); });
    await expect(persistTeamRoomState(b, "next_hand:resume")).rejects.toThrow("resposta perdida");
    expect(b.snapshotVersion).toBe(winner.version);
    expect(b.state!.hands).toEqual(a.state!.hands);
  });

  // ── P2-23-19: o fim de duplas e trios, recuperado sozinho ──
  async function finishTeamWithLostResponse(mode: "2v2" | "3v3") {
    const { code, players, turn } = await openTeamMatch(mode);
    const room = teamMemory(code);
    // O time da vez está a um ponto de ganhar: se o adversário recusar o Truco, o time fecha a partida.
    const callerTeam = room.state!.teams[turn.last().myRole as never] as "A" | "B";
    room.state = { ...room.state!, score: { ...room.state!.score, [callerTeam]: room.state!.target - 1 } };
    expect(await persistTeamRoomState(room, "preparo")).toBe(true);
    expect(await turn.client.timeout(10000).emitWithAck("team_action", { type: "call_truco" })).toEqual({ ok: true });
    await sleep(300);
    const responder = players.find(player => player.last().turn === player.last().myRole && player !== turn)!;
    expect(responder).toBeTruthy();
    const fault = injectWrite(code, id => id === "team_action:refuse_truco", "depois");
    fault.reads.down = true;
    const ack = await responder.client.timeout(10000).emitWithAck("team_action", { type: "refuse_truco" });
    return { code, players, turn, responder, fault, ack, callerTeam };
  }

  it.each([
    ["duplas", "2v2", 4],
    ["trios", "3v3", 6],
  ] as const)("P2-23-19 %s: fim gravado, resposta perdida e releitura fora: quando o banco volta, todos os assentos recebem o fim, uma vez, sem nova ação", async (_label, mode, seats) => {
    const { code, players, fault, ack, callerTeam } = await finishTeamWithLostResponse(mode);
    expect(players).toHaveLength(seats);
    expect(fault.fired()).toBe(true);
    expect(ack?.ok).not.toBe(true);
    // O commit do fim aconteceu, mas a sala não sabe e ninguém foi avisado.
    expect((await row(code)).status).toBe("finished");
    expect(teamMemory(code).storeDirty).toBe(true);
    expect(players.every(player => player.overs.length === 0)).toBe(true);
    // O banco volta. Ninguém joga, sincroniza nem recarrega: a recuperação segue sozinha.
    fault.reads.down = false;
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline && !players.every(player => player.overs.length >= 1)) await sleep(100);
    await sleep(1200);
    for (const player of players) {
      expect(player.overs).toHaveLength(1);
      expect(player.overs[0]).toMatchObject({ roomCode: code, winner: callerTeam, teamGame: true });
    }
    // Uma vez só: a sala está liberada, o resultado cumprido e sem registro duplicado.
    expect(teamMemory(code).storeDirty).toBeFalsy();
    expect(teamMemory(code).state!.phase).toBe("game_over");
    const d = (await db.getDb())!;
    const [room] = await d.select().from(onlineRooms).where(eq(onlineRooms.code, code));
    expect(room?.status).toBe("finished");
    const matches = await d.select().from(onlineMatches).where(eq(onlineMatches.roomCode, code));
    expect(matches).toHaveLength(0);
    const stored = JSON.parse((await row(code)).stateJson) as { onlineResult?: { pending: boolean; roomFinished: boolean } };
    expect(stored.onlineResult).toMatchObject({ pending: false, roomFinished: true });
    // Uma sincronização depois não entrega de novo a quem já recebeu.
    const ackSync = await players[0].client.timeout(10000).emitWithAck("sync_game_state", { roomCode: code });
    expect(ackSync?.error ?? ackSync?.finished).toBeTruthy();
    await sleep(300);
    for (const player of players) expect(player.overs).toHaveLength(1);
  }, 60000);

  it("P2-23-19 duplas: quem estava desconectado no fim recebe o resultado gravado ao sincronizar a nova conexão (uma vez)", async () => {
    const { code, players, turn } = await openTeamMatch("2v2");
    const room = teamMemory(code);
    const callerTeam = room.state!.teams[turn.last().myRole as never] as "A" | "B";
    // Quem sai é do time de quem canta o Truco (o adversário que responde fica conectado).
    const absent = players.find(player => player !== turn && room.state!.teams[player.last().myRole as never] === callerTeam)!;
    absent.client.close();
    await sleep(300);
    room.state = { ...room.state!, score: { ...room.state!.score, [callerTeam]: room.state!.target - 1 } };
    expect(await persistTeamRoomState(room, "preparo")).toBe(true);
    expect(await turn.client.timeout(10000).emitWithAck("team_action", { type: "call_truco" })).toEqual({ ok: true });
    await sleep(300);
    const responder = players.find(player => player !== absent && player.last().turn === player.last().myRole && player !== turn)!;
    expect(await responder.client.timeout(10000).emitWithAck("team_action", { type: "refuse_truco" })).toEqual({ ok: true });
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && !players.filter(player => player !== absent).every(player => player.overs.length >= 1)) await sleep(100);
    // O jogador volta com uma conexão nova, depois do fim.
    const back = await connectAs(absent.userId, absent.userName);
    const synced = await back.client.timeout(10000).emitWithAck("sync_game_state", { roomCode: code });
    expect(synced).toEqual({ finished: true });
    await sleep(300);
    expect(back.overs).toHaveLength(1);
    expect(back.overs[0]).toMatchObject({ roomCode: code, winner: callerTeam, teamGame: true });
    // Outra sincronização da mesma conexão não repete.
    await back.client.timeout(10000).emitWithAck("sync_game_state", { roomCode: code });
    await sleep(300);
    expect(back.overs).toHaveLength(1);
  }, 60000);
});
