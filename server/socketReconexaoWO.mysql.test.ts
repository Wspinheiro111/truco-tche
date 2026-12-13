/**
 * Reconexão e W.O. no 1×1 (rodada 3 do PR #23, achados da revisão interna): o servidor real
 * (initSocketServer), sockets de verdade e um MySQL local, com o prazo de reconexão encurtado
 * por `configureWalkoverForTests` (nada espera o prazo real de 60 s).
 *
 *   1. quem volta por sincronização não perde por W.O. (a sincronização não cancelava o prazo);
 *   2. uma reconexão recusada (fila da mesa cheia) não faz o jogador perder: a tentativa dentro do
 *      prazo o reinicia uma vez, e a nova tentativa entra;
 *   3. quem não volta perde por W.O.: o fim é gravado e só depois anunciado.
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco \
 *     pnpm vitest run --no-file-parallelism server/socketReconexaoWO.mysql.test.ts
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
import { __rooms, configureWalkoverForTests, initSocketServer } from "./socketServer";
import { mysqlTestUrl } from "./authMysqlTestHarness";
import { configureRoomLockForTests, withRoomLock } from "./roomLock";

const TAG = `wo-${Date.now()}`.slice(0, 20);
// Relógio real guardado: os testes com relógio simulado (P3-053-01) não podem parar a espera dos sockets e do MySQL.
const realSetTimeout = globalThis.setTimeout;
const sleep = (ms: number) => new Promise(resolve => realSetTimeout(resolve, ms));

type View = { myRole: "p1" | "p2"; turn: "p1" | "p2"; myHand: { id: string }[]; roomCode: string };
type Player = { client: ClientSocket; userId: number; userName: string; states: View[]; events: string[]; last: () => View };

describe.skipIf(!mysqlTestUrl)("reconexão e W.O. no 1×1 (MySQL real, sockets de verdade)", () => {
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

  afterEach(() => { vi.useRealTimers(); configureWalkoverForTests(null); });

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

  async function connectAs(userId: number, userName: string): Promise<Player> {
    const client = connectClient(url, { path: "/api/socketio", transports: ["websocket"], forceNew: true, reconnection: false });
    clients.push(client);
    await new Promise<void>(resolve => client.on("connect", () => resolve()));
    const auth = await client.timeout(6000).emitWithAck("auth", { userId, userName });
    expect(auth?.success).toBe(true);
    const states: View[] = [];
    const events: string[] = [];
    client.on("game_state", (state: View) => states.push(state));
    for (const name of ["game_over", "opponent_disconnected", "opponent_disconnected_temp", "opponent_reconnected"]) client.on(name, () => events.push(name));
    return { client, userId, userName, states, events, last: () => states[states.length - 1] };
  }

  async function newPlayer(label: string) {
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
    return { code, host, guest };
  }

  async function status(code: string) {
    const d = (await db.getDb())!;
    const [row] = await d.select().from(activeOnlineGames).where(eq(activeOnlineGames.roomCode, code));
    return row.status;
  }

  async function dropConnection(player: Player) {
    player.client.close();
    // O servidor percebe a queda e marca o prazo (opponent_disconnected_temp para o outro lado).
    await sleep(250);
  }

  it("quem volta por sincronização (sem reconnect_game) não perde por W.O.", async () => {
    configureWalkoverForTests({ graceMs: 900, retryMs: 300 });
    const { code, host, guest } = await openMatch();
    await dropConnection(host);
    const back = await connectAs(host.userId, host.userName);
    const synced = await back.client.timeout(6000).emitWithAck("sync_game_state", { roomCode: code });
    expect(synced?.ok).toBe(true);
    // Passa do prazo: antes da correção o prazo seguia valendo e o outro lado ganhava por W.O.
    await sleep(1600);
    expect(await status(code)).toBe("active");
    expect(__rooms.get(code)?.state?.phase).not.toBe("game_over");
    expect(guest.events).not.toContain("game_over");
    expect(guest.events).not.toContain("opponent_disconnected");
  });

  it("reconexão recusada (fila da mesa cheia): o prazo recomeça uma vez e a nova tentativa entra", async () => {
    configureWalkoverForTests({ graceMs: 1500, retryMs: 300 });
    const { code, host, guest } = await openMatch();
    await dropConnection(host); // ~250 ms depois da queda
    await sleep(350); // ~600 ms depois da queda
    const back = await connectAs(host.userId, host.userName);

    // Uma operação segura a trava da mesa e a fila está no limite: a reconexão é recusada.
    const restore = configureRoomLockForTests({ maxQueue: 1, warn: () => {} });
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const holder = withRoomLock(code, () => held, { essential: true, label: "teste" });
    await sleep(50);
    const refused = await back.client.timeout(6000).emitWithAck("reconnect_game", {});
    expect(refused).toMatchObject({ code: "room_busy" });
    release();
    await holder;
    restore();

    // Passa do prazo original (1500 ms depois da queda) e tenta de novo antes do prazo recomeçado.
    await sleep(1100); // ~1750 ms depois da queda
    expect(await status(code)).toBe("active");
    const again = await back.client.timeout(6000).emitWithAck("reconnect_game", {});
    expect(again).toMatchObject({ success: true, role: host.last().myRole });
    expect(await status(code)).toBe("active");
    await sleep(1800); // passa também do prazo recomeçado: já voltou, nada acontece
    expect(await status(code)).toBe("active");
    expect(guest.events).not.toContain("game_over");
    expect(guest.events).not.toContain("opponent_disconnected");
  });

  /** Segura a trava da mesa (como uma gravação lenta) até `release()`. */
  function holdRoom(code: string) {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const holder = withRoomLock(code, () => held, { essential: true, label: "teste" });
    return { release, holder };
  }

  it("candidato 16: quem cai enquanto a reconexão espera na fila não deixa assento morto, e o abandono perde por W.O. no prazo", async () => {
    configureWalkoverForTests({ graceMs: 900, retryMs: 300 });
    const { code, host, guest } = await openMatch();
    const role = host.last().myRole;
    await dropConnection(host);
    const back = await connectAs(host.userId, host.userName);
    const gate = holdRoom(code);
    await sleep(50);
    const refusedOrLost = back.client.timeout(3000).emitWithAck("reconnect_game", {}).catch(() => ({ lost: true }));
    await sleep(150); // o pedido entrou na fila da mesa
    const deadId = back.client.id;
    back.client.close(); // a nova conexão cai antes de a reconexão rodar: o 'disconnect' dela não acha vínculo
    await sleep(200);
    gate.release();
    await gate.holder;
    await sleep(100);
    await refusedOrLost;
    const room = __rooms.get(code);
    // O assento NÃO foi entregue ao socket morto e o prazo do abandono continua valendo.
    expect(room?.playerMap[role]).not.toBe(deadId);
    expect(guest.events).not.toContain("opponent_reconnected");
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline && !guest.events.includes("opponent_disconnected")) await sleep(50);
    expect(guest.events).toContain("opponent_disconnected");
    expect(await status(code)).toBe("finished");
  });

  it("candidato 16 (sincronização): o socket sentado cai com uma sincronização na fila; ela não cancela o prazo de abandono", async () => {
    configureWalkoverForTests({ graceMs: 1200, retryMs: 300 });
    const { code, host, guest } = await openMatch();
    const role = host.last().myRole;
    const gate = holdRoom(code);
    await sleep(50);
    host.client.emit("sync_game_state", { roomCode: code }); // a sondagem periódica, atrás da gravação lenta
    await sleep(150);
    host.client.close(); // o servidor percebe a queda e arma o prazo de abandono
    await sleep(250);
    gate.release();
    await gate.holder;
    await sleep(150); // a sincronização do socket morto roda agora
    const room = __rooms.get(code);
    expect(room?.disconnectedPlayers.has(role)).toBe(true);
    expect(guest.events).not.toContain("opponent_reconnected");
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline && !guest.events.includes("opponent_disconnected")) await sleep(50);
    expect(guest.events).toContain("opponent_disconnected");
    expect(await status(code)).toBe("finished");
  });

  it("quem não volta perde por W.O.: o fim é gravado e só depois anunciado", async () => {
    configureWalkoverForTests({ graceMs: 500, retryMs: 300 });
    const { code, host, guest } = await openMatch();
    await dropConnection(host);
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !guest.events.includes("opponent_disconnected")) await sleep(50);
    expect(guest.events).toContain("opponent_disconnected_temp");
    // O anúncio do W.O. chega depois do fim, e o fim já está gravado quando ele chega.
    expect(guest.events).toContain("opponent_disconnected");
    expect(guest.events.indexOf("game_over")).toBeGreaterThanOrEqual(0);
    expect(guest.events.indexOf("game_over")).toBeLessThan(guest.events.indexOf("opponent_disconnected"));
    expect(await status(code)).toBe("finished");
  });
  // P3-053-01 (PR #53): o prazo PADRÃO (60 s), sem encurtar por `configureWalkoverForTests`. O relógio do
  // servidor (setTimeout e Date) é simulado só depois de a partida abrir; sockets e MySQL seguem reais.
  describe("prazo padrão de 60 s (relógio simulado)", () => {
    const fakeServerClock = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    async function waitFor(check: () => boolean | Promise<boolean>, what: string) {
      for (let i = 0; i < 160; i += 1) { // até ~8 s reais (o Date pode estar simulado)
        if (await check()) return;
        await sleep(50);
      }
      throw new Error(`não aconteceu: ${what}`);
    }

    it("o servidor anuncia 60 000 ms ao adversário que cai", async () => {
      const { host, guest } = await openMatch();
      let temp: { gracePeriodMs?: number } | null = null;
      guest.client.on("opponent_disconnected_temp", (data: { gracePeriodMs?: number }) => { temp = data; });
      await dropConnection(host);
      expect(temp).toMatchObject({ gracePeriodMs: 60_000 });
    });

    it("aos 30 s e aos 59,999 s ainda não há W.O.; aos 60 s o W.O. é gravado e anunciado", async () => {
      const { code, host, guest } = await openMatch();
      fakeServerClock();
      await dropConnection(host);
      await vi.advanceTimersByTimeAsync(30_000);
      await sleep(150);
      expect(await status(code)).toBe("active");
      expect(guest.events).not.toContain("opponent_disconnected");
      await vi.advanceTimersByTimeAsync(29_999); // 59,999 s
      await sleep(150);
      expect(await status(code)).toBe("active");
      expect(guest.events).not.toContain("opponent_disconnected");
      await vi.advanceTimersByTimeAsync(1); // 60,000 s
      await waitFor(() => guest.events.includes("opponent_disconnected"), "o W.O. aos 60 s");
      expect(await status(code)).toBe("finished");
    });

    it("reconexão aos 45 s em partida ativa: aceita, sem W.O., e o prazo cancelado não dispara aos 60 s", async () => {
      const { code, host, guest } = await openMatch();
      fakeServerClock();
      await dropConnection(host);
      await vi.advanceTimersByTimeAsync(45_000);
      await sleep(150);
      const back = await connectAs(host.userId, host.userName);
      const again = await back.client.timeout(6000).emitWithAck("reconnect_game", {});
      expect(again).toMatchObject({ success: true, role: host.last().myRole });
      await vi.advanceTimersByTimeAsync(30_000); // passa dos 60 s da queda
      await sleep(250);
      expect(await status(code)).toBe("active");
      expect(guest.events).not.toContain("opponent_disconnected");
      expect(guest.events).not.toContain("game_over");
    });

    it("configureWalkoverForTests(null) devolve o prazo padrão de 60 s", async () => {
      configureWalkoverForTests({ graceMs: 200, retryMs: 300 });
      configureWalkoverForTests(null);
      const { host, guest } = await openMatch();
      let temp: { gracePeriodMs?: number } | null = null;
      guest.client.on("opponent_disconnected_temp", (data: { gracePeriodMs?: number }) => { temp = data; });
      await dropConnection(host);
      expect(temp).toMatchObject({ gracePeriodMs: 60_000 });
      await sleep(600); // passa do prazo encurtado de antes: nada acontece
      expect(guest.events).not.toContain("opponent_disconnected");
    });
  });
});
