/**
 * W.O. de ausente, de ponta a ponta: só o segundo sorteado entra na sala e o primeiro nunca joga.
 * Quem está presente joga carta a carta; o ausente perde a vez por tempo de jogada. Mede quanto leva.
 * WO_TURN_MS (padrão 1000) encurta o tempo de jogada; 30000 é o valor real do jogo.
 * Usa os handlers de verdade (create_tournament, join_tournament, start_tournament, update_tournament,
 * leave_tournament, cancel_tournament, join_room) e as funções do servidor; nada de SQL copiado.
 *
 * Para as corridas, uma segunda conexão segura a trava da linha do torneio enquanto as duas operações são
 * disparadas: as duas ficam de fato esperando a mesma trava e o InnoDB decide a ordem ao soltar.
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco NODE_EXTRA_CA_CERTS=<ca> \
 *     pnpm vitest run --no-file-parallelism server/tournamentIntegrated.mysql.test.ts
 */
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { io as connectClient, type Socket as ClientSocket } from "socket.io-client";
import mysql from "mysql2/promise";
import type { Server } from "socket.io";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as serverA from "./socketServer";
import { mysqlTestUrl } from "./authMysqlTestHarness";

const TURN_MS = Number(process.env.WO_TURN_MS ?? 1000);
vi.mock("../shared/gameEngine", async importOriginal => {
  const real = await importOriginal<typeof import("../shared/gameEngine")>();
  return { ...real, TURN_TIMEOUT_MS: Number(process.env.WO_TURN_MS ?? 1000) };
});
vi.setConfig({ testTimeout: 1_800_000 });

const TAG = `ti-${Date.now()}`.slice(0, 18);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
type Player = { client: ClientSocket; userId: number; userName: string };
const ack = (p: Player, event: string, data: unknown = {}) => p.client.timeout(10_000).emitWithAck(event, data);

describe.skipIf(!mysqlTestUrl)("torneio: W.O. de ausente de ponta a ponta", () => {
  let conn: mysql.Connection;
  let locker: mysql.Connection;
  let http: HttpServer;
  let io: Server;
  let url = "";
  const userIds: number[] = [];
  const tournamentIds: number[] = [];
  const clients: ClientSocket[] = [];
  const saved = { VITEST: process.env.VITEST, NODE_ENV: process.env.NODE_ENV, DATABASE_URL: process.env.DATABASE_URL };
  let seq = 0;

  beforeAll(async () => {
    delete process.env.VITEST;
    process.env.NODE_ENV = "development";
    process.env.DATABASE_URL = mysqlTestUrl;
    conn = await mysql.createConnection(mysqlTestUrl!);
    locker = await mysql.createConnection(mysqlTestUrl!);
    http = createServer();
    io = serverA.initSocketServer(http);
    await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await conn.query("DROP TRIGGER IF EXISTS ti_falha_sala");
    for (const client of clients) client.close();
    io.close();
    await new Promise(resolve => http.close(resolve));
    const codes: string[] = [];
    for (const id of tournamentIds) {
      const [rows] = (await conn.query("SELECT code FROM onlineRooms WHERE tournamentId = ?", [id])) as any;
      codes.push(...rows.map((r: any) => r.code));
    }
    for (const code of codes) {
      serverA.__rooms.delete(code);
      await conn.execute("DELETE FROM activeOnlineGames WHERE roomCode = ?", [code]);
      await conn.execute("DELETE FROM onlineMatches WHERE roomCode = ?", [code]);
      await conn.execute("DELETE FROM onlineRooms WHERE code = ?", [code]);
    }
    for (const id of tournamentIds) {
      await conn.execute("DELETE FROM onlineTournamentPlayers WHERE tournamentId = ?", [id]);
      await conn.execute("DELETE FROM onlineTournaments WHERE id = ?", [id]);
    }
    if (userIds.length) {
      const marks = userIds.map(() => "?").join(",");
      await conn.query(`DELETE FROM friendGameInvites WHERE 1=0`).catch(() => {});
      await conn.query(`DELETE FROM users WHERE id IN (${marks})`, userIds);
    }
    await conn.end();
    await locker.end();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });

  async function newPlayer(label: string): Promise<Player & { states: any[] }> {
    seq += 1;
    const userName = `Jogador ${label}`;
    const [res] = await conn.execute("INSERT INTO users (openId, name) VALUES (?, ?)", [`local:${TAG}-${seq}-${label}`, userName]);
    const userId = (res as mysql.ResultSetHeader).insertId;
    userIds.push(userId);
    const client = connectClient(url, { path: "/api/socketio", transports: ["websocket"], forceNew: true, reconnection: false });
    clients.push(client);
    await new Promise<void>(resolve => client.on("connect", () => resolve()));
    const auth = await client.timeout(10_000).emitWithAck("auth", { userId, userName });
    expect(auth?.success).toBe(true);
    const states: any[] = [];
    client.on("game_state", (s: any) => states.push(s));
    return { client, userId, userName, states };
  }

  it("só o 2º sorteado entra e joga; o 1º nunca aparece: o presente ganha a série (2 a 0) e o torneio fecha", async () => {
    const [a, b] = [await newPlayer("Au1"), await newPlayer("Au2")];
    const created = await ack(a, "create_tournament", { name: `Torneio ${TAG}`, maxPlayers: 2 });
    const id = created.tournamentId as number;
    tournamentIds.push(id);
    expect((await ack(b, "join_tournament", { tournamentId: id }))?.ok).toBe(true);
    expect((await ack(a, "start_tournament", { tournamentId: id })).ok).toBe(true);
    const [[t0]] = (await conn.query("SELECT bracketData FROM onlineTournaments WHERE id = ?", [id])) as any;
    const match = JSON.parse(t0.bracketData).rounds[0][0];
    const absent = match.p1UserId === a.userId ? a : b; // o 1º sorteado é o anfitrião da sala: é o ausente
    const present = absent === a ? b : a;
    const [[room]] = (await conn.query("SELECT code FROM onlineRooms WHERE tournamentId = ?", [id])) as any;
    const startedAt = Date.now();
    expect((await ack(present, "join_room", { code: room.code }))?.success).toBe(true);
    let joinedRoom: string = room.code;
    let hands = 0;
    let lastHandKey = "";
    let status = "active";
    let games = 0;
    let winner: number | null = null;
    const deadline = Date.now() + 25 * 60_000;
    while (Date.now() < deadline) {
      await sleep(150);
      const s = present.states[present.states.length - 1];
      if (s && s.phase === "playing" && s.turn === s.myRole && s.myHand?.length) {
        const key = `${s.handNumber ?? ""}:${s.myHand.length}:${s.tableCards?.length ?? 0}`;
        if (key !== lastHandKey) lastHandKey = key;
        await present.client.timeout(5000).emitWithAck("play_card", { cardId: s.myHand[0].id }).catch(() => {});
      }
      const [[r]] = (await conn.query("SELECT status, bracketData FROM onlineTournaments WHERE id = ?", [id])) as any;
      status = r.status;
      const m0 = JSON.parse(r.bracketData).rounds[0][0];
      // Melhor de 3: a cada partida decidida nasce uma sala nova; o presente entra nela como o cliente faz.
      if (status === "active" && m0.roomCode && m0.roomCode !== joinedRoom) {
        const j = await ack(present, "join_room", { code: m0.roomCode });
        if (j?.success) joinedRoom = m0.roomCode;
      }
      if (status === "completed") { winner = m0.winnerId; games = m0.games?.length ?? 1; break; }
    }
    const minutes = (Date.now() - startedAt) / 60_000;
    hands = present.states.filter((x: any) => x?.phase === "between_hands").length;
    console.log(`[W.O. ausente] tempo de jogada=${TURN_MS} ms · partidas=${games} · duração=${minutes.toFixed(2)} min · estados entre mãos vistos=${hands} · status=${status} · vencedor=${winner} · presente=${present.userId} · ausente=${absent.userId}`);
    expect(status).toBe("completed");
    expect(winner).toBe(present.userId);
    expect(winner).not.toBe(absent.userId);
    expect(games).toBe(2); // melhor de 3: o ausente nunca ganha, então são 2 partidas
  });
});
