/**
 * Rodada 4 do PR #23, itens P3: servidor real (initSocketServer), sockets de verdade e MySQL local.
 *
 *   P3-23-20  game_started (1×1 e equipes) e guest_joined levam o código da mesa
 *   P3-23-21  saturação: a operação que não termina segura a sala sem soltar a trava, os
 *             jogadores são avisados, as ações além da fila são recusadas na hora, e ao terminar
 *             só UMA jogada vale (nada duplicado)
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco \
 *     pnpm vitest run --no-file-parallelism server/socketRodada4P3.mysql.test.ts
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
import { configureRoomLockForTests, roomLockStats, roomLockSummary } from "./roomLock";
import { __rooms, __teamRooms, DEFAULT_RECONNECT_GRACE_MS, initSocketServer } from "./socketServer";
import { mysqlTestUrl } from "./authMysqlTestHarness";

const TAG = `r4p3-${Date.now()}`.slice(0, 20);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

type Card = { id: string };
type View = { myRole: string; turn: string; myHand: Card[]; table: unknown[]; phase: string; version?: number; roomCode: string; opponentAwayMs?: number; opponentName?: string };
type Player = { client: ClientSocket; userId: number; userName: string; states: View[]; last: () => View; errors: Array<Record<string, unknown>>; recovered: Array<Record<string, unknown>>; started: Array<Record<string, unknown>>; joined: Array<Record<string, unknown>> };

describe.skipIf(!mysqlTestUrl)("rodada 4 do PR 23, P3 (MySQL real, sockets de verdade)", () => {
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
    return connectAs(row.insertId, userName);
  }

  /** Uma conexão nova do mesmo usuário (a página recarregada, o aparelho que volta). */
  async function connectAs(userId: number, userName: string): Promise<Player> {
    const client = connectClient(url, { path: "/api/socketio", transports: ["websocket"], forceNew: true, reconnection: false });
    clients.push(client);
    await new Promise<void>(resolve => client.on("connect", () => resolve()));
    const auth = await client.timeout(6000).emitWithAck("auth", { userId, userName });
    expect(auth?.success).toBe(true);
    const states: View[] = [];
    const errors: Array<Record<string, unknown>> = [];
    const recovered: Array<Record<string, unknown>> = [];
    const started: Array<Record<string, unknown>> = [];
    const joined: Array<Record<string, unknown>> = [];
    client.on("game_state", (state: View) => states.push(state));
    client.on("game_error", (event: Record<string, unknown>) => errors.push(event));
    client.on("room_recovered", (event: Record<string, unknown>) => recovered.push(event));
    client.on("game_started", (event: Record<string, unknown>) => started.push(event));
    client.on("guest_joined", (event: Record<string, unknown>) => joined.push(event));
    return { client, userId, userName, states, errors, recovered, started, joined, last: () => states[states.length - 1] };
  }

  async function waitFor(condition: () => boolean, ms = 8000) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline && !condition()) await sleep(25);
    expect(condition()).toBe(true);
  }

  async function openMatch() {
    const host = await newPlayer("anfitrião");
    const guest = await newPlayer("convidado");
    const created = await host.client.timeout(6000).emitWithAck("create_room", { mode: "1v1" });
    expect(created?.success).toBe(true);
    const code = created.code as string;
    roomCodes.push(code);
    expect((await guest.client.timeout(6000).emitWithAck("join_room", { code }))?.success).toBe(true);
    await waitFor(() => host.last()?.myHand?.length === 3 && guest.last()?.myHand?.length === 3, 10000);
    const first = host.last().turn === host.last().myRole ? host : guest;
    const second = first === host ? guest : host;
    return { code, host, guest, first, second };
  }

  async function version(code: string) {
    const d = (await db.getDb())!;
    const [stored] = await d.select().from(activeOnlineGames).where(eq(activeOnlineGames.roomCode, code));
    return stored.version as number;
  }

  it("P3-23-20: game_started (1×1) e guest_joined levam o código da mesa", async () => {
    const { code, host, guest } = await openMatch();
    expect(host.joined).toHaveLength(1);
    expect(host.joined[0].roomCode).toBe(code);
    expect(host.started).toHaveLength(1);
    expect(guest.started).toHaveLength(1);
    expect(host.started[0].roomCode).toBe(code);
    expect(guest.started[0].roomCode).toBe(code);
  });

  it.each(["2v2", "3v3"] as const)("P3-23-20: game_started (equipes, %s) leva o código da mesa a todos os assentos", async mode => {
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
    await waitFor(() => players.every(player => player.started.length >= 1), 10000);
    for (const player of players) {
      expect(player.started).toHaveLength(1);
      expect(player.started[0].roomCode).toBe(code);
      expect(player.started[0].teamGame).toBe(true);
    }
  });

  it("P3-23-23: o adversário dentro do prazo de reconexão vai no estado de quem volta à mesa ou sincroniza; o estado normal não leva o campo", async () => {
    const { code, host, guest } = await openMatch();
    // Os dois presentes: nenhum estado leva ausência.
    expect(host.last().opponentAwayMs).toBeUndefined();
    expect(guest.last().opponentAwayMs).toBeUndefined();

    // O convidado perde a conexão: o prazo de reconexão da instância começa (60 s desde o PR #53; eram 30 s).
    guest.client.close();
    await waitFor(() => __rooms.get(code)!.disconnectedPlayers.size === 1, 5000);

    // O anfitrião sincroniza (sem ver o aviso ao vivo, como quem recarregou): o estado diz quanto falta.
    const before = host.states.length;
    expect((await host.client.timeout(10000).emitWithAck("sync_game_state", { roomCode: code })).error).toBeUndefined();
    await waitFor(() => host.states.length > before, 5000);
    const synced = host.last();
    expect(typeof synced.opponentAwayMs).toBe("number");
    expect(synced.opponentAwayMs!).toBeGreaterThan(0);
    expect(synced.opponentAwayMs!).toBeLessThanOrEqual(DEFAULT_RECONNECT_GRACE_MS);
    expect(synced.opponentName).toBe(guest.userName);

    // O anfitrião volta com uma conexão nova (página recarregada): a resposta da reconexão traz o mesmo dado.
    const reloaded = await connectAs(host.userId, host.userName);
    expect((await reloaded.client.timeout(10000).emitWithAck("reconnect_game", {})).success).toBe(true);
    await waitFor(() => reloaded.states.length > 0, 5000);
    expect(typeof reloaded.last().opponentAwayMs).toBe("number");
    expect(reloaded.last().opponentAwayMs!).toBeLessThanOrEqual(DEFAULT_RECONNECT_GRACE_MS);

    // Uma jogada do anfitrião passa o estado ao vivo: também leva o campo (a presença não some no estado periódico).
    const mover = reloaded.last().turn === reloaded.last().myRole ? reloaded : null;
    if (mover) {
      const count = mover.states.length;
      expect(await mover.client.timeout(10000).emitWithAck("play_card", { cardId: mover.last().myHand[0].id })).toEqual({ ok: true });
      await waitFor(() => mover.states.length > count, 5000);
      expect(typeof mover.last().opponentAwayMs).toBe("number");
    }

    // O convidado volta: o prazo se encerra e o estado deixa de levar o campo, para os dois.
    const back = await connectAs(guest.userId, guest.userName);
    expect((await back.client.timeout(10000).emitWithAck("reconnect_game", {})).success).toBe(true);
    await waitFor(() => __rooms.get(code)!.disconnectedPlayers.size === 0, 5000);
    expect(back.last().opponentAwayMs).toBeUndefined();
    const count = reloaded.states.length;
    expect((await reloaded.client.timeout(10000).emitWithAck("sync_game_state", { roomCode: code })).error).toBeUndefined();
    await waitFor(() => reloaded.states.length > count, 5000);
    expect(reloaded.last().opponentAwayMs).toBeUndefined();
  }, 60000);

  it("P3-23-21: a operação que não termina segura a sala sem soltar a trava; os jogadores são avisados; as ações além da fila são recusadas; ao terminar vale UMA jogada", async () => {
    const { code, host, guest, first, second } = await openMatch();
    const undoLock = configureRoomLockForTests({ maxQueue: 4, stuckMs: 250, ownerActions: 99, warn: () => {} });
    try {
      const versionBefore = await version(code);
      const card = first.last().myHand[0].id;

      // O banco "não responde" na gravação da jogada: o portão só abre quando o teste manda.
      let open!: () => void;
      const opened = new Promise<void>(resolve => { open = resolve; });
      let reached!: () => void;
      const arrived = new Promise<void>(resolve => { reached = resolve; });
      const original = db.updateActiveOnlineGame;
      let held = false;
      vi.spyOn(db, "updateActiveOnlineGame").mockImplementation(async (roomCode, expectedVersion, patch) => {
        if (roomCode === code && !held && String(patch.lastEventId).startsWith("play_card:")) {
          held = true;
          reached();
          await opened;
        }
        return original(roomCode, expectedVersion, patch);
      });

      const firstPlay = first.client.timeout(20000).emitWithAck("play_card", { cardId: card });
      await arrived;
      expect(roomLockStats(code)!.running?.label).toBe("play_card");

      // Fila: a jogada em andamento já ocupa um lugar; mais três entram, o resto é recusado na hora.
      // O mesmo jogador insiste com outra carta: quando rodarem, a vez já será do adversário.
      const insist = first.last().myHand[1].id;
      const attempts = Array.from({ length: 9 }, () => first.client.timeout(20000).emitWithAck("play_card", { cardId: insist }));
      const settled: Array<Record<string, unknown>> = [];
      attempts.forEach(attempt => { void attempt.then(result => { settled.push(result); }); });
      await sleep(150);
      const refusedNow = settled.filter(result => result.code === "room_busy");
      expect(refusedNow).toHaveLength(9 - 3);
      expect(roomLockStats(code)!.depth).toBe(4);
      expect(roomLockStats(code)!.rejected).toBe(6);

      // Passado o prazo, a sala está travada: os dois jogadores sabem que a partida está pausada.
      await waitFor(() => roomLockStats(code)?.stuck === true, 3000);
      await waitFor(() => host.errors.some(event => event.code === "room_unavailable") && guest.errors.some(event => event.code === "room_unavailable"), 3000);
      expect(roomLockSummary().stuck).toBeGreaterThanOrEqual(1);
      // A trava continua com a operação: a jogada ainda não gravou e as três que esperam não rodaram.
      expect(await version(code)).toBe(versionBefore);
      expect(roomLockStats(code)!.running?.label).toBe("play_card");
      expect(settled.filter(result => result.code !== "room_busy")).toHaveLength(0);

      // O banco responde: a jogada vale uma vez; as três que esperavam rodam depois, na ordem, e são recusadas por regra (não é a vez).
      open();
      expect(await firstPlay).toEqual({ ok: true });
      const results = await Promise.all(attempts);
      expect(results.filter(result => result.code === "room_busy")).toHaveLength(6);
      const ran = results.filter(result => result.code !== "room_busy");
      expect(ran).toHaveLength(3);
      for (const result of ran) expect(result.error).toBeTruthy();
      await waitFor(() => host.recovered.length >= 1 && guest.recovered.length >= 1, 3000);

      // Uma jogada gravada, uma carta na mesa, nenhuma duplicada.
      expect(await version(code)).toBe(versionBefore + 1);
      await waitFor(() => first.last()?.table?.length === 1, 3000);
      expect(first.last().table).toHaveLength(1);
      expect(second.last().table).toHaveLength(1);
      expect(__rooms.get(code)!.state!.table).toHaveLength(1);
      expect(roomLockStats(code)).toBeNull();

      // A sala anda: a resposta do outro jogador entra normalmente.
      const reply = second.last().myHand[0].id;
      expect(await second.client.timeout(10000).emitWithAck("play_card", { cardId: reply })).toEqual({ ok: true });
      expect(await version(code)).toBe(versionBefore + 2);
    } finally {
      undoLock();
    }
  }, 60000);
});
