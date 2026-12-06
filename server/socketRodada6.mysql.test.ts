/**
 * P2-23-30 (rodada 6 do PR #23): a volta legítima por outra instância não pode ser confundida com uma
 * volta ANTERIOR da própria instância que guarda o prazo.
 *
 * A coluna da marca de retorno guarda SEGUNDOS, e o MySQL arredonda o que recebe. A regra da rodada 5 tratava
 * como "marca desta instância" qualquer marca a menos de 1 s da que ela mesma gravou: com a volta (A),
 * a queda (A) e a volta legítima (B) no mesmo segundo, a volta de B parecia a de A e a partida acabava por
 * W.O. com o jogador PRESENTE. A decisão passou a depender da identidade da volta (uma geração gravada dentro
 * do snapshot, sem coluna nova), não da proximidade no tempo.
 *
 * Duas cópias independentes do servidor real (memória, HTTP e socket.io próprios) sobre o MESMO MySQL.
 * O relógio (`Date`) é controlado em milissegundos, para cair onde se quer dentro do segundo; os
 * cronômetros (prazo de reconexão) seguem reais.
 *
 *   1  volta em A, queda em A e volta em B, tudo no mesmo segundo (arredonda para baixo)
 *   2  o mesmo, na segunda metade do segundo (arredonda para cima)
 *   3  queda sem volta depois: o W.O. legítimo continua valendo (mesmo com uma volta própria no segundo)
 *   4  volta legítima seguida de uma queda nova: a queda nova decide, por quem a guarda
 *   5  uma tarefa de gravação antiga não sobrescreve uma volta mais nova
 *   6  conflito de versão durante a tentativa de W.O., seguido de nova tentativa
 *   7  queda e volta simultâneas, sob concorrência
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco \
 *     pnpm vitest run --no-file-parallelism server/socketRodada6.mysql.test.ts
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
import { mysqlTestUrl } from "./authMysqlTestHarness";

vi.setConfig({ testTimeout: 90_000 });

const TAG = `dr6-${Date.now()}`.slice(0, 20);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
// O relógio do teste pode estar congelado (`Date` falso): as esperas usam o relógio de verdade.
const clockNow = () => performance.now();

type View = { myRole: "p1" | "p2"; turn: "p1" | "p2"; myHand: { id: string }[]; roomCode: string; version?: number };
type Seat = "p1" | "p2";
type Player = { client: ClientSocket; userId: number; userName: string; states: View[]; events: string[]; overs: number; last: () => View };

async function waitFor(condition: () => boolean | Promise<boolean>, ms: number, what: string) {
  const deadline = clockNow() + ms;
  while (clockNow() < deadline) {
    if (await condition()) return;
    await sleep(50);
  }
  throw new Error(`esperou ${ms} ms por ${what}`);
}

describe.skipIf(!mysqlTestUrl)("P2-23-30: a volta legítima por outra instância não é confundida com uma volta anterior da própria instância", () => {
  let conn: mysql.Connection;
  let httpA: HttpServer;
  let httpB: HttpServer;
  let ioA: Server;
  let ioB: Server;
  let urlA = "";
  let urlB = "";
  let serverB: typeof serverA;
  let dbB: typeof dbA;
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
    httpA = createServer();
    ioA = serverA.initSocketServer(httpA);
    await new Promise<void>(resolve => httpA.listen(0, "127.0.0.1", resolve));
    urlA = `http://127.0.0.1:${(httpA.address() as AddressInfo).port}`;
    // A segunda instância: outra cópia dos módulos (memória, mapas, cronômetros e banco próprios), o mesmo MySQL.
    vi.resetModules();
    serverB = await import("./socketServer");
    dbB = await import("./db");
    expect(serverB.__rooms).not.toBe(serverA.__rooms);
    expect(dbB).not.toBe(dbA);
    httpB = createServer();
    ioB = serverB.initSocketServer(httpB);
    await new Promise<void>(resolve => httpB.listen(0, "127.0.0.1", resolve));
    urlB = `http://127.0.0.1:${(httpB.address() as AddressInfo).port}`;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    serverA.configureWalkoverForTests(null);
    serverB.configureWalkoverForTests(null);
  });

  afterAll(async () => {
    for (const client of clients) client.close();
    for (const code of roomCodes) { serverA.__rooms.delete(code); serverB.__rooms.delete(code); }
    ioA.close();
    ioB.close();
    await new Promise(resolve => httpA.close(resolve));
    await new Promise(resolve => httpB.close(resolve));
    for (const code of roomCodes) {
      await conn.execute("DELETE FROM activeOnlineGames WHERE roomCode = ?", [code]);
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

  async function connectAs(url: string, userId: number, userName: string): Promise<Player> {
    const client = connectClient(url, { path: "/api/socketio", transports: ["websocket"], forceNew: true, reconnection: false });
    clients.push(client);
    await new Promise<void>(resolve => client.on("connect", () => resolve()));
    const auth = await client.timeout(6000).emitWithAck("auth", { userId, userName });
    expect(auth?.success).toBe(true);
    const states: View[] = [];
    const events: string[] = [];
    const player: Player = { client, userId, userName, states, events, overs: 0, last: () => states[states.length - 1] };
    client.on("game_state", (state: View) => states.push(state));
    client.on("game_over", () => { player.overs += 1; events.push("game_over"); });
    for (const name of ["opponent_disconnected", "opponent_disconnected_temp", "opponent_reconnected"]) client.on(name, () => events.push(name));
    return player;
  }

  async function newPlayer(url: string, label: string) {
    const d = (await dbA.getDb())!;
    seq += 1;
    const userName = `Jogador ${label}`;
    const [row] = await d.insert(users).values({ openId: `local:${TAG}-${seq}-${label}`, name: userName });
    userIds.push(row.insertId);
    return connectAs(url, row.insertId, userName);
  }

  /** A partida começa na instância A (os dois jogadores ligados a ela). */
  async function openMatchOnA() {
    const host = await newPlayer(urlA, "anfitrião");
    const guest = await newPlayer(urlA, "convidado");
    const created = await host.client.timeout(6000).emitWithAck("create_room", { mode: "1v1" });
    expect(created?.success).toBe(true);
    const code = created.code as string;
    roomCodes.push(code);
    expect((await guest.client.timeout(6000).emitWithAck("join_room", { code }))?.success).toBe(true);
    await waitFor(() => host.last()?.myHand?.length === 3 && guest.last()?.myHand?.length === 3, 8000, "as mãos");
    return { code, host, guest, role: host.last().myRole as Seat };
  }

  async function stored(code: string) {
    const d = (await dbA.getDb())!;
    const [row] = await d.select().from(activeOnlineGames).where(eq(activeOnlineGames.roomCode, code));
    return row;
  }
  const markOf = (row: Awaited<ReturnType<typeof stored>>, role: Seat) => (role === "p1" ? row.player1ReconnectedAt : row.player2ReconnectedAt);
  /** A geração de retorno gravada dentro do snapshot (undefined se o snapshot não traz identidade). */
  const generationOf = (row: Awaited<ReturnType<typeof stored>>, role: Seat): number | undefined => JSON.parse(row.stateJson)?.onlinePresence?.[role];

  /** Fecha a conexão do jogador; a instância que a tinha percebe a queda e arma o prazo. */
  async function drop(player: Player) {
    player.client.close();
    await sleep(250);
  }

  /** O jogador volta pela instância dada, por sincronização. */
  async function returnVia(url: string, player: Player, code: string) {
    const back = await connectAs(url, player.userId, player.userName);
    const ack = await back.client.timeout(15000).emitWithAck("sync_game_state", { roomCode: code });
    expect(ack?.ok, "a volta tem de ser aceita").toBe(true);
    return back;
  }

  /** Congela o relógio (só o `Date`) no instante dado: os cronômetros continuam reais. */
  const freezeAt = (ms: number) => { vi.useFakeTimers({ toFake: ["Date"], now: ms }); };
  const clock = (ms: number) => { vi.setSystemTime(ms); };
  /** Um segundo inteiro bem à frente do relógio real, para os milissegundos escolhidos caírem onde se quer. */
  const wholeSecond = () => Math.floor(Date.now() / 1000) * 1000 + 2_000;

  const GRACE = 2500;

  /** Volta em A, queda em A e volta legítima em B, nos milissegundos dados (relativos ao início do segundo). */
  async function returnDropReturn(offsets: { backA: number; dropA: number; backB: number }) {
    serverA.configureWalkoverForTests({ graceMs: GRACE, retryMs: 300 });
    serverB.configureWalkoverForTests({ graceMs: GRACE, retryMs: 300 });
    const { code, host, guest, role } = await openMatchOnA();
    const base = wholeSecond();
    freezeAt(base + offsets.backA - 50);
    await drop(host); // primeira queda: a A arma um prazo, que a volta seguinte cancela
    clock(base + offsets.backA);
    const onA = await returnVia(urlA, host, code); // a volta própria da A
    clock(base + offsets.dropA);
    await drop(onA); // a queda que vale: a A guarda o prazo desta queda
    expect(serverA.__rooms.get(code)!.disconnectedPlayers.get(role)?.disconnectedAt).toBe(base + offsets.dropA);
    clock(base + offsets.backB);
    const onB = await returnVia(urlB, host, code); // a volta legítima, por outra instância
    vi.useRealTimers();
    return { code, host, guest, role, onA, onB, base };
  }

  // ── 1 e 2: o caso do parecer ──
  it.each([
    { label: "primeira metade do segundo: a marca do banco arredonda para BAIXO", offsets: { backA: 100, dropA: 200, backB: 300 } },
    { label: "segunda metade do segundo: a marca do banco arredonda para CIMA", offsets: { backA: 600, dropA: 700, backB: 800 } },
    { label: "a volta da B cai no último milissegundo do segundo", offsets: { backA: 100, dropA: 200, backB: 999 } },
  ])("1+2 ($label): volta em A, queda em A e volta em B no mesmo segundo: o jogador está presente e a A não o dá como derrotado", async ({ offsets }) => {
    const { code, guest, role } = await returnDropReturn(offsets);
    await sleep(GRACE + 2000);
    const final = await stored(code);
    expect(final.status).toBe("active");
    expect(guest.events).not.toContain("game_over");
    expect(guest.events).not.toContain("opponent_disconnected");
    expect(serverA.__rooms.get(code)!.disconnectedPlayers.has(role)).toBe(false);
    expect(markOf(final, role)).toBeTruthy();
  });

  it("1+2: a identidade da volta (geração) é gravada no snapshot, uma por volta, sem coluna nova", async () => {
    const { code, role } = await returnDropReturn({ backA: 100, dropA: 200, backB: 300 });
    const row = await stored(code);
    // Duas voltas gravadas (a da A e a da B): a geração do assento sobe de uma em uma.
    expect(generationOf(row, role)).toBe(2);
    expect(generationOf(row, role === "p1" ? "p2" : "p1")).toBeUndefined();
  });

  // ── 3: a queda sem volta continua perdendo por W.O. ──
  it("3: uma volta própria no mesmo segundo e depois uma queda SEM volta: o W.O. legítimo acontece, uma vez só", async () => {
    serverA.configureWalkoverForTests({ graceMs: 1500, retryMs: 300 });
    const { code, host, guest, role } = await openMatchOnA();
    const base = wholeSecond();
    freezeAt(base + 50);
    await drop(host);
    clock(base + 100);
    const onA = await returnVia(urlA, host, code);
    clock(base + 200);
    await drop(onA);
    vi.useRealTimers();
    await waitFor(async () => (await stored(code)).status === "finished", 10000, "o W.O. de quem ficou ausente");
    await waitFor(() => guest.overs >= 1, 5000, "o fim entregue ao convidado");
    await sleep(600);
    expect(guest.overs).toBe(1);
    expect(guest.events).toContain("opponent_disconnected");
    expect((await stored(code)).status).toBe("finished");
    expect(host.userId).toBeTruthy();
    expect(role).toBeTruthy();
  });

  // ── 4: volta legítima e depois queda nova ──
  it("4: a volta por outra instância cancela o W.O. daquela queda; uma queda NOVA depois da volta é decidida por quem a guarda e acaba por W.O., uma vez", async () => {
    serverA.configureWalkoverForTests({ graceMs: 1500, retryMs: 300 });
    serverB.configureWalkoverForTests({ graceMs: 1500, retryMs: 300 });
    const { code, host, guest, role } = await openMatchOnA();
    const base = wholeSecond();
    freezeAt(base + 50);
    await drop(host);
    clock(base + 100);
    const onB = await returnVia(urlB, host, code); // volta legítima: cancela o prazo da A
    vi.useRealTimers();
    await sleep(1500 + 1200);
    expect((await stored(code)).status, "a A não o dá como derrotado").toBe("active");
    expect(guest.events).not.toContain("game_over");
    // Queda nova, agora na B (que gravou a volta): é o prazo da B que vale, e a volta anterior não o cancela.
    clock(base + 3_000);
    await drop(onB);
    await waitFor(async () => (await stored(code)).status === "finished", 10000, "o W.O. da queda nova");
    const synced = await guest.client.timeout(10000).emitWithAck("sync_game_state", { roomCode: code });
    expect(synced).toEqual({ finished: true });
    await sleep(500);
    expect(guest.overs).toBe(1);
    expect(role).toBeTruthy();
  });

  // ── 5: uma gravação antiga não sobrescreve uma volta mais nova ──
  it("5: a volta da A não foi gravada (banco falhando) e a tarefa de fundo ficou pendente; o jogador volta pela B; a tarefa antiga desiste e não sobrescreve a volta da B", async () => {
    serverA.configureWalkoverForTests({ graceMs: GRACE, retryMs: 300 });
    serverB.configureWalkoverForTests({ graceMs: GRACE, retryMs: 300 });
    const { code, host, guest, role } = await openMatchOnA();
    await drop(host);
    // A gravação da volta falha na A (nenhuma volta gravada), com a tarefa de fundo tentando de novo.
    const control = { on: true, attempts: 0 };
    const original = dbA.updateActiveOnlineGame;
    vi.spyOn(dbA, "updateActiveOnlineGame").mockImplementation(async (roomCode, expectedVersion, patch) => {
      if (roomCode === code && control.on && String(patch.lastEventId).startsWith("reconnect:")) {
        control.attempts += 1;
        throw new Error("falha injetada antes do commit");
      }
      return original(roomCode, expectedVersion, patch);
    });
    const onA = await connectAs(urlA, host.userId, host.userName);
    const first = await onA.client.timeout(15000).emitWithAck("sync_game_state", { roomCode: code });
    expect(first?.ok).not.toBe(true);
    expect(serverA.__rooms.get(code)!.returnPending?.has(role)).toBe(true);
    // O jogador cai da A de novo (o prazo desta queda é da A) e volta de verdade, pela B.
    await drop(onA);
    const onB = await returnVia(urlB, host, code);
    const afterB = await stored(code);
    expect(generationOf(afterB, role)).toBe(1);
    const markB = markOf(afterB, role);
    expect(markB).toBeTruthy();
    // O banco da A volta: a tarefa antiga (a volta da A, MAIS VELHA que a da B) acha a volta da B e desiste.
    control.on = false;
    await waitFor(() => !serverA.__rooms.get(code)!.returnPending?.has(role), 20000, "a tarefa antiga da A terminar");
    const settled = await stored(code);
    expect(generationOf(settled, role), "a tarefa antiga não grava mais uma volta por cima da da B").toBe(1);
    expect(markOf(settled, role)?.getTime()).toBe(markB!.getTime());
    // A queda da A não é dada como W.O. (a B gravou uma volta depois dela).
    await sleep(GRACE + 1500);
    expect((await stored(code)).status).toBe("active");
    expect(guest.events).not.toContain("game_over");
    // E a queda nova da B, depois, vale: a tarefa antiga não deixou uma geração "mais nova" para cancelá-la.
    onB.client.close();
    await waitFor(async () => (await stored(code)).status === "finished", 12000, "o W.O. da queda nova na B");
    await waitFor(() => guest.overs >= 1 || serverA.__rooms.get(code)?.state?.phase === "game_over", 8000, "o fim visível na A").catch(() => undefined);
  });

  // ── 6: conflito de versão durante a tentativa de W.O. ──
  it("6: a gravação do W.O. perde a versão para a volta da B; a nova tentativa acha a volta e cancela o W.O.", async () => {
    serverA.configureWalkoverForTests({ graceMs: 1200, retryMs: 400 });
    const { code, host, guest, role } = await openMatchOnA();
    await drop(host);
    // Segura a gravação do fim (game_over) da A.
    const original = dbA.updateActiveOnlineGame;
    let claimed = false;
    let release!: () => void;
    const released = new Promise<void>(resolve => { release = resolve; });
    let reached!: () => void;
    const arrived = new Promise<void>(resolve => { reached = resolve; });
    vi.spyOn(dbA, "updateActiveOnlineGame").mockImplementation(async (roomCode, expectedVersion, patch) => {
      if (roomCode === code && !claimed && String(patch.lastEventId).startsWith("game_over")) {
        claimed = true;
        reached();
        await released;
      }
      return original(roomCode, expectedVersion, patch);
    });
    await arrived; // a A decidiu o W.O. (nada tinha voltado) e vai gravá-lo
    const onB = await returnVia(urlB, host, code); // a volta da B grava uma versão nova
    expect(generationOf(await stored(code), role)).toBe(1);
    release(); // a gravação do W.O. da A perde a versão
    await sleep(400 + 2500);
    const final = await stored(code);
    expect(final.status, "a nova tentativa acha a volta e cancela o W.O.").toBe("active");
    expect(guest.events).not.toContain("game_over");
    expect(onB.events).not.toContain("game_over");
    expect(serverA.__rooms.get(code)!.disconnectedPlayers.has(role)).toBe(false);
  });

  // ── 7: queda e volta simultâneas ──
  it.each([1, 2, 3])("7 (rodada %i): a queda na A e a volta na B ao mesmo tempo: o jogador presente não perde por W.O.", async () => {
    serverA.configureWalkoverForTests({ graceMs: GRACE, retryMs: 300 });
    serverB.configureWalkoverForTests({ graceMs: GRACE, retryMs: 300 });
    const { code, host, guest, role } = await openMatchOnA();
    const back = await connectAs(urlB, host.userId, host.userName);
    // A queda (A) e a volta (B) saem juntas.
    const [, ack] = await Promise.all([
      Promise.resolve().then(() => host.client.close()),
      back.client.timeout(15000).emitWithAck("sync_game_state", { roomCode: code }),
    ]);
    expect(ack?.ok).toBe(true);
    await sleep(GRACE + 2000);
    expect((await stored(code)).status).toBe("active");
    expect(guest.events).not.toContain("game_over");
    expect(back.events).not.toContain("game_over");
    expect(serverA.__rooms.get(code)!.disconnectedPlayers.has(role)).toBe(false);
  });
});
