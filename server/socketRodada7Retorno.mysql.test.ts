/**
 * P2-23-30, resíduo (rodada 7 do PR #23): a ordem em que as voltas chegam ao banco não é a ordem lógica da presença.
 *
 * O caso do parecer: a A tem uma volta antiga do jogador ainda pendente (a gravação não respondeu), o jogador cai
 * da A (a A arma o W.O. conhecendo a geração 0) e volta de verdade pela B. A tarefa antiga da A grava PRIMEIRO
 * (geração 1, da própria A); a B perde a versão, adota o banco, via "geração maior que a minha base" e dava a
 * própria volta como gravada sem gravar nada. No prazo, a A reconhecia a geração 1 como sua e decretava W.O.
 * com o jogador presente.
 *
 * Correção: uma volta VIVA (a conexão segue no assento) só é confirmada pela PRÓPRIA gravação; só a volta cuja
 * conexão já caiu nesta instância cede a uma volta mais nova de outra instância. Cada gravação de volta leva uma
 * identidade única dentro do snapshot, para a confirmação de uma resposta perdida não tomar como sua a volta
 * igual gravada por outra instância.
 *
 * Duas cópias independentes do servidor real (memória, HTTP e socket.io próprios) sobre o MESMO MySQL. A ordem
 * das gravações é controlada por barreiras nas chamadas ao banco de cada instância (nada de esperar tempo para
 * acertar a ordem); o prazo de reconexão é real e o teste confere que a sequência inteira coube antes dele.
 *
 *   1  a tarefa antiga da A grava ANTES da volta da B
 *   2  a volta da B grava ANTES da tarefa antiga da A
 *   3  a tarefa antiga da A grava e o jogador NÃO volta: W.O. legítimo, uma vez só
 *   4  confirmação ambígua (gravou e a resposta se perdeu) somada ao conflito de versão, nos dois lados
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco \
 *     pnpm vitest run --no-file-parallelism server/socketRodada7Retorno.mysql.test.ts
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

const TAG = `dr7-${Date.now()}`.slice(0, 20);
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

describe.skipIf(!mysqlTestUrl)("P2-23-30 (rodada 7): a ordem de GRAVAÇÃO das voltas não é a ordem da presença", () => {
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

  const GRACE = 3000;

  /**
   * Barreira numa gravação de volta (`reconnect:*`) de uma instância. Cada gravação de volta da sala consome o
   * próximo passo do roteiro; sem passo, grava normalmente. `hold`: espera `release()` antes de ir ao banco.
   * `outcome`: "commit" grava; "commit-then-lose" grava e a resposta se perde; "lose" não grava e a resposta se perde.
   */
  type Outcome = "commit" | "commit-then-lose" | "lose";
  type Step = { outcome: Outcome; hold: boolean; reached: Promise<void>; release: () => void; settled: Promise<string> };
  function step(outcome: Outcome, hold = true): Step {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let reach!: () => void;
    const reached = new Promise<void>(resolve => { reach = resolve; });
    let settle!: (what: string) => void;
    const settled = new Promise<string>(resolve => { settle = resolve; });
    const s = { outcome, hold, reached, release, settled, gate, reach, settle };
    return s as unknown as Step;
  }
  function scriptReturnWrites(db: typeof dbA, code: string, plan: Step[]) {
    const original = db.updateActiveOnlineGame;
    vi.spyOn(db, "updateActiveOnlineGame").mockImplementation(async (roomCode, expectedVersion, patch) => {
      if (roomCode !== code || !String(patch.lastEventId).startsWith("reconnect:")) return original(roomCode, expectedVersion, patch);
      const next = plan.shift() as (Step & { gate: Promise<void>; reach: () => void; settle: (what: string) => void }) | undefined;
      if (!next) return original(roomCode, expectedVersion, patch);
      next.reach();
      if (next.hold) await next.gate;
      if (next.outcome === "lose") { next.settle("lose"); throw new Error("falha injetada: nada gravado, resposta perdida"); }
      const landed = await original(roomCode, expectedVersion, patch);
      next.settle(`commit:${landed}`);
      if (next.outcome === "commit-then-lose" && landed) throw new Error("falha injetada: gravado, resposta perdida");
      return landed;
    });
  }

  /**
   * O começo comum: a partida na A, o jogador cai e VOLTA pela A, mas a gravação dessa volta fica presa na barreira
   * (a "tarefa antiga" do parecer). Com ela presa, o jogador cai da A de novo: a A arma o W.O. desta queda.
   */
  async function oldReturnPendingOnA(stepA: Step) {
    serverA.configureWalkoverForTests({ graceMs: GRACE, retryMs: 300 });
    serverB.configureWalkoverForTests({ graceMs: GRACE, retryMs: 300 });
    const { code, host, guest, role } = await openMatchOnA();
    await drop(host);
    scriptReturnWrites(dbA, code, [stepA]);
    const onA = await connectAs(urlA, host.userId, host.userName);
    onA.client.emit("sync_game_state", { roomCode: code }); // a resposta não vem: a gravação está presa
    await stepA.reached;
    expect(serverA.__rooms.get(code)!.returnPending?.has(role), "a volta da A está pendente").toBe(true);
    const droppedAt = clockNow();
    await drop(onA);
    const held = serverA.__rooms.get(code)!.disconnectedPlayers.get(role);
    expect(held, "a A guarda o prazo da nova queda").toBeTruthy();
    expect(held!.knownReturn, "a A conhecia a geração 0 ao cair").toBe(0);
    return { code, host, guest, role, droppedAt };
  }

  /** A sequência coube antes do prazo da A: a ordem foi a das barreiras, não a do relógio. */
  function withinGrace(droppedAt: number) {
    expect(clockNow() - droppedAt, "a sequência controlada terminou antes do prazo da A").toBeLessThan(GRACE - 500);
  }

  /** O jogador está presente pela B: nenhum W.O. depois do prazo da A. */
  async function presentAfterDeadline(code: string, guest: Player, onB: Player, role: Seat) {
    await sleep(GRACE + 1500);
    expect((await stored(code)).status, "o jogador presente não perde por W.O.").toBe("active");
    expect(guest.events).not.toContain("game_over");
    expect(guest.events).not.toContain("opponent_disconnected");
    expect(onB.events).not.toContain("game_over");
    expect(serverA.__rooms.get(code)!.disconnectedPlayers.has(role), "o prazo da A foi cancelado").toBe(false);
  }

  /** Uma queda NOVA, agora na B, sem volta: o W.O. legítimo acontece, e uma vez só. */
  async function newDropEndsOnce(code: string, guest: Player, onB: Player) {
    onB.client.close();
    await waitFor(async () => (await stored(code)).status === "finished", 12000, "o W.O. da queda nova na B");
    const synced = await guest.client.timeout(10000).emitWithAck("sync_game_state", { roomCode: code });
    expect(synced).toEqual({ finished: true });
    await sleep(500);
    expect(guest.overs, "o fim chega uma vez só").toBe(1);
  }

  // ── 1: a tarefa antiga da A grava antes da volta da B ──
  it("1: a tarefa antiga da A grava ANTES da volta da B: a B perde a versão, grava a PRÓPRIA geração e o jogador presente não perde", async () => {
    const stepA = step("commit");
    const firstB = step("commit");
    const { code, host, guest, role, droppedAt } = await oldReturnPendingOnA(stepA);
    // O jogador volta de verdade pela B; a primeira gravação da B fica presa (leu a mesma versão que a A).
    scriptReturnWrites(dbB, code, [firstB]);
    const onB = await connectAs(urlB, host.userId, host.userName);
    const ackB = onB.client.timeout(15000).emitWithAck("sync_game_state", { roomCode: code });
    await firstB.reached;
    // Ordem do parecer: a tarefa antiga da A grava primeiro (geração 1, dela).
    stepA.release();
    expect(await stepA.settled).toBe("commit:true");
    expect(generationOf(await stored(code), role)).toBe(1);
    // Depois a B: perde a versão, adota o banco e grava a própria volta (geração 2).
    firstB.release();
    expect(await firstB.settled, "a primeira gravação da B perde a versão").toBe("commit:false");
    expect((await ackB)?.ok, "a volta pela B é aceita").toBe(true);
    withinGrace(droppedAt);
    await presentAfterDeadline(code, guest, onB, role);
    expect(generationOf(await stored(code), role), "a volta da B tem geração própria, depois da da A").toBe(2);
    await newDropEndsOnce(code, guest, onB);
  });

  // ── 2: a volta da B grava antes da tarefa antiga da A ──
  it("2: a volta da B grava ANTES da tarefa antiga da A: a tarefa antiga perde a versão e cede; nenhum W.O. indevido; a queda nova na B vale", async () => {
    const stepA = step("commit");
    const { code, host, guest, role, droppedAt } = await oldReturnPendingOnA(stepA);
    const onB = await connectAs(urlB, host.userId, host.userName);
    expect((await onB.client.timeout(15000).emitWithAck("sync_game_state", { roomCode: code }))?.ok).toBe(true);
    const afterB = await stored(code);
    expect(generationOf(afterB, role)).toBe(1);
    // A tarefa antiga da A chega depois: perde a versão, e a volta dela (anterior à queda) cede à da B.
    stepA.release();
    expect(await stepA.settled).toBe("commit:false");
    await waitFor(() => !serverA.__rooms.get(code)!.returnPending?.has(role), 10000, "a tarefa antiga da A terminar");
    withinGrace(droppedAt);
    const settled = await stored(code);
    expect(generationOf(settled, role), "a tarefa antiga não grava uma volta depois da da B").toBe(1);
    expect(markOf(settled, role)?.getTime()).toBe(markOf(afterB, role)?.getTime());
    await presentAfterDeadline(code, guest, onB, role);
    await newDropEndsOnce(code, guest, onB);
  });

  // ── 3: a tarefa antiga grava e o jogador não volta ──
  it("3: a tarefa antiga da A grava depois da queda e o jogador NÃO volta: a geração é da própria A e o W.O. legítimo acontece, uma vez só", async () => {
    const stepA = step("commit");
    const { code, guest, role } = await oldReturnPendingOnA(stepA);
    stepA.release();
    expect(await stepA.settled).toBe("commit:true");
    expect(generationOf(await stored(code), role)).toBe(1);
    await waitFor(async () => (await stored(code)).status === "finished", 12000, "o W.O. de quem ficou ausente");
    await waitFor(() => guest.overs >= 1, 5000, "o fim entregue ao convidado");
    await sleep(800);
    expect(guest.overs, "o fim chega uma vez só").toBe(1);
    expect(guest.events.filter(event => event === "opponent_disconnected")).toHaveLength(1);
  });

  // ── 4: confirmação ambígua somada ao conflito de versão ──
  it("4a: a tarefa antiga da A grava primeiro; a B perde a versão e a gravação seguinte dela PEGA mas a resposta se perde: a B confirma a própria volta pela identidade", async () => {
    const stepA = step("commit");
    const firstB = step("commit");
    const secondB = step("commit-then-lose", false);
    const { code, host, guest, role, droppedAt } = await oldReturnPendingOnA(stepA);
    scriptReturnWrites(dbB, code, [firstB, secondB]);
    const onB = await connectAs(urlB, host.userId, host.userName);
    const ackB = onB.client.timeout(15000).emitWithAck("sync_game_state", { roomCode: code });
    await firstB.reached;
    stepA.release();
    expect(await stepA.settled).toBe("commit:true");
    firstB.release();
    expect(await firstB.settled).toBe("commit:false");
    expect((await ackB)?.ok, "a B confirma a própria volta relendo o banco").toBe(true);
    withinGrace(droppedAt);
    await presentAfterDeadline(code, guest, onB, role);
    const second = await Promise.race([secondB.settled, sleep(0).then(() => "a B não gravou a própria volta")]);
    expect(second, "a segunda gravação da B pegou (e a resposta se perdeu)").toBe("commit:true");
    expect(generationOf(await stored(code), role)).toBe(2);
  });

  it("4b: a B grava a volta; a tarefa antiga da A falha SEM gravar e a resposta se perde: a A não toma a volta igual da B como sua", async () => {
    const stepA = step("lose");
    const { code, host, guest, role, droppedAt } = await oldReturnPendingOnA(stepA);
    const onB = await connectAs(urlB, host.userId, host.userName);
    expect((await onB.client.timeout(15000).emitWithAck("sync_game_state", { roomCode: code }))?.ok).toBe(true);
    expect(generationOf(await stored(code), role)).toBe(1);
    // A gravação da A não pegou; ao reler, a A acha a linha seguinte com o mesmo evento e a mesma geração (a da B).
    stepA.release();
    expect(await stepA.settled).toBe("lose");
    await waitFor(() => !serverA.__rooms.get(code)!.returnPending?.has(role), 10000, "a tarefa antiga da A terminar");
    withinGrace(droppedAt);
    await presentAfterDeadline(code, guest, onB, role);
    expect([...(serverA.__rooms.get(code)!.ownReturnGens?.get(role) ?? [])], "a geração 1 é da B, não da A").not.toContain(1);
    expect(generationOf(await stored(code), role)).toBe(1);
    await newDropEndsOnce(code, guest, onB);
  });
});
