/**
 * P2-23-24 (rodada 5 do PR #23): o retorno que o assento mostra e o retorno que o banco guarda.
 * Duas cópias independentes do servidor real (memória, HTTP e socket.io próprios, como duas instâncias
 * do Autoscale) sobre o MESMO MySQL. A partida começa na instância A; o jogador cai, e quem guarda o
 * prazo de abandono é a A. O jogador volta pela instância B.
 *
 * A instância B reassenta o socket do jogador ANTES de gravar a marca de retorno (a coluna que a A lê
 * quando o prazo vence). Se a gravação falha, o assento da B diz "presente" e o banco diz "ausente":
 * nenhuma sincronização pode responder sucesso com base no assento enquanto a marca não existe no banco.
 *
 *   1  retorno em outra instância com falha antes do commit
 *   2  reassentamento seguido de falha em todas as tentativas
 *   3  nova sincronização pelo mesmo socket (não pode devolver sucesso sem a marca)
 *   4  recuperação posterior do banco, sem nenhuma ação do jogador
 *   5  o jogador não perde por W.O.
 *   6  desconexão durante a gravação da marca, depois do reassentamento
 *   7  commit feito e resposta perdida
 *   8  corrida retorno / desconexão / encerramento da partida
 *   9  relógios entre as instâncias: o que a marca prova (desvios controlados)
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco \
 *     pnpm vitest run --no-file-parallelism server/socketDuasInstanciasRodada5.mysql.test.ts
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

const TAG = `dr5-${Date.now()}`.slice(0, 20);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

type View = { myRole: "p1" | "p2"; turn: "p1" | "p2"; myHand: { id: string }[]; roomCode: string; version?: number };
type Player = { client: ClientSocket; userId: number; userName: string; states: View[]; events: string[]; overs: number; last: () => View };

async function waitFor(condition: () => boolean | Promise<boolean>, ms: number, what: string) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await sleep(50);
  }
  throw new Error(`esperou ${ms} ms por ${what}`);
}

describe.skipIf(!mysqlTestUrl)("P2-23-24: o retorno por outra instância só é dado como feito com a marca no banco", () => {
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
    return { code, host, guest, role: host.last().myRole };
  }

  async function stored(code: string) {
    const d = (await dbA.getDb())!;
    const [row] = await d.select().from(activeOnlineGames).where(eq(activeOnlineGames.roomCode, code));
    return row;
  }
  const markOf = (row: Awaited<ReturnType<typeof stored>>, role: "p1" | "p2") => (role === "p1" ? row.player1ReconnectedAt : row.player2ReconnectedAt);

  async function drop(player: Player) {
    player.client.close();
    await sleep(250); // a instância A percebe a queda e arma o prazo
  }

  /** As gravações de retorno (`reconnect:*`) da instância B lançam ANTES do commit enquanto `on` for verdadeiro. */
  function failReturnWritesOnB(code: string) {
    const control = { on: false, attempts: 0, writes: [] as string[] };
    const original = dbB.updateActiveOnlineGame;
    vi.spyOn(dbB, "updateActiveOnlineGame").mockImplementation(async (roomCode, expectedVersion, patch) => {
      if (roomCode === code) control.writes.push(String(patch.lastEventId));
      if (roomCode === code && control.on && String(patch.lastEventId).startsWith("reconnect:")) {
        control.attempts += 1;
        throw new Error("falha injetada antes do commit");
      }
      return original(roomCode, expectedVersion, patch);
    });
    return control;
  }

  /** Segura a primeira gravação de retorno da B; ao soltar, ela segue, ou lança antes ou depois do commit. */
  function holdReturnWriteOnB(code: string) {
    const original = dbB.updateActiveOnlineGame;
    let claimed = false;
    const writes: string[] = [];
    let release!: (how: "ok" | "depois") => void;
    const released = new Promise<"ok" | "depois">(resolve => { release = resolve; });
    let reached!: () => void;
    const arrived = new Promise<void>(resolve => { reached = resolve; });
    vi.spyOn(dbB, "updateActiveOnlineGame").mockImplementation(async (roomCode, expectedVersion, patch) => {
      if (roomCode === code) writes.push(String(patch.lastEventId));
      if (roomCode === code && !claimed && String(patch.lastEventId).startsWith("reconnect:")) {
        claimed = true;
        reached();
        const how = await released;
        if (how === "depois") {
          await original(roomCode, expectedVersion, patch);
          throw new Error("falha injetada: commit feito, resposta perdida");
        }
      }
      return original(roomCode, expectedVersion, patch);
    });
    return { arrived, release, writes };
  }

  // ── 1, 2, 3 e 5: falha antes do commit, reassentamento, nova sincronização pelo mesmo socket ──
  it("1+2+3+5: a gravação da marca falha em todas as tentativas; a nova sincronização do MESMO socket não devolve sucesso sem a marca; quando o banco volta o jogador não perde por W.O.", async () => {
    serverA.configureWalkoverForTests({ graceMs: 3500, retryMs: 300 });
    const { code, host, guest, role } = await openMatchOnA();
    await drop(host);
    expect(serverA.__rooms.get(code)!.disconnectedPlayers.has(role)).toBe(true);
    const back = await connectAs(urlB, host.userId, host.userName);
    const fail = failReturnWritesOnB(code);
    fail.on = true;

    // 1+2: a volta chega à B, o assento é reassentado, e a marca falha em todas as tentativas.
    const first = await back.client.timeout(10000).emitWithAck("sync_game_state", { roomCode: code });
    expect(first?.ok, "sincronização com a marca por gravar não pode ser sucesso").not.toBe(true);
    expect(fail.attempts).toBeGreaterThan(0);
    expect(serverB.__rooms.get(code)!.playerMap[role]).toBe(back.client.id);
    expect(markOf(await stored(code), role)).toBeFalsy();

    // 3: nova sincronização pelo mesmo socket, com o banco ainda fora: o assento já é dele, e a marca não existe.
    const second = await back.client.timeout(10000).emitWithAck("sync_game_state", { roomCode: code });
    expect(second?.ok, "o assento da memória não prova a presença: sem marca no banco, nada de sucesso").not.toBe(true);
    expect(markOf(await stored(code), role)).toBeFalsy();
    const statesBefore = back.states.length;
    await sleep(100);
    expect(back.states.length, "nenhum estado sai como se a presença estivesse confirmada").toBe(statesBefore);

    // O banco volta: a sincronização seguinte (ou a recuperação em segundo plano) grava a marca.
    fail.on = false;
    const third = await back.client.timeout(10000).emitWithAck("sync_game_state", { roomCode: code });
    expect(third?.ok).toBe(true);
    expect(markOf(await stored(code), role)).toBeTruthy();

    // 5: passado o prazo da A, a partida segue ativa e ninguém perdeu por W.O.
    await sleep(4800);
    const final = await stored(code);
    expect(final.status).toBe("active");
    expect(guest.events).not.toContain("game_over");
    expect(guest.events).not.toContain("opponent_disconnected");
    expect(back.events).not.toContain("game_over");
    expect(serverA.__rooms.get(code)!.disconnectedPlayers.has(role)).toBe(false);
  });

  // ── 4: o banco volta e ninguém faz nada ──
  it("4: a marca falhou e o jogador não sincroniza mais: quando o banco volta a própria sala grava a marca, e ele não perde por W.O.", async () => {
    serverA.configureWalkoverForTests({ graceMs: 9000, retryMs: 300 });
    const { code, host, guest, role } = await openMatchOnA();
    await drop(host);
    const back = await connectAs(urlB, host.userId, host.userName);
    const fail = failReturnWritesOnB(code);
    fail.on = true;
    const first = await back.client.timeout(10000).emitWithAck("sync_game_state", { roomCode: code });
    expect(first?.ok).not.toBe(true);
    expect(markOf(await stored(code), role)).toBeFalsy();
    // O banco volta. O jogador não sincroniza nem reconecta de novo: nenhuma ação do cliente daqui em diante.
    fail.on = false;
    await waitFor(async () => !!markOf(await stored(code), role), 12000, "a marca gravada em segundo plano");
    expect(fail.writes.filter(id => id.startsWith("reconnect:")).length).toBeGreaterThan(fail.attempts);
    await sleep(9500);
    expect((await stored(code)).status).toBe("active");
    expect(guest.events).not.toContain("game_over");
    expect(back.events).not.toContain("game_over");
  });

  // ── 6: o jogador cai de novo enquanto a marca está sendo gravada ──
  // A coluna da marca guarda SEGUNDOS e o MySQL arredonda o que recebe (09,7 s vira 10 s; 09,4 s vira 09 s):
  // o resultado não pode depender de em que fração do segundo o jogador voltou.
  it.each([
    { label: "o retorno cai na segunda metade do segundo: a marca do banco arredonda para CIMA", from: 650, to: 850 },
    { label: "o retorno cai na primeira metade do segundo: a marca do banco arredonda para BAIXO", from: 50, to: 250 },
  ])("6 ($label): a conexão cai durante a gravação da marca, depois do reassentamento: a volta não vale como presença; quem fica ausente perde por W.O., uma vez", async ({ from, to }) => {
    serverA.configureWalkoverForTests({ graceMs: 1500, retryMs: 300 });
    serverB.configureWalkoverForTests({ graceMs: 1500, retryMs: 300 });
    const { code, host, guest, role } = await openMatchOnA();
    await drop(host);
    const back = await connectAs(urlB, host.userId, host.userName);
    const hold = holdReturnWriteOnB(code);
    await waitFor(() => Date.now() % 1000 >= from && Date.now() % 1000 < to, 3000, "a fração do segundo escolhida para o retorno");
    const request = back.client.timeout(15000).emitWithAck("sync_game_state", { roomCode: code }).catch(() => ({ closed: true }));
    await hold.arrived;
    // A B já reassentou o socket; a conexão cai antes de a marca ser confirmada.
    expect(serverB.__rooms.get(code)!.playerMap[role]).toBe(back.client.id);
    back.client.close();
    await sleep(200);
    hold.release("ok");
    await request;
    // O jogador voltou e caiu de novo: o prazo da B (armado na segunda queda) é quem vale.
    // A marca é a hora do retorno (anterior à segunda queda): não cancela esse prazo.
    await waitFor(async () => (await stored(code)).status === "finished", 15000, "o fim por W.O. de quem ficou ausente");
    // A A (que tinha o prazo da primeira queda) entrega o fim gravado ao convidado, uma vez, quando ele sincroniza.
    const synced = await guest.client.timeout(10000).emitWithAck("sync_game_state", { roomCode: code });
    expect(synced).toEqual({ finished: true });
    await sleep(500);
    expect(guest.overs).toBe(1);
    expect((await stored(code)).status).toBe("finished");
    expect(host.userId).toBeTruthy();
  });

  // ── 7: commit feito, resposta perdida ──
  it("7: a marca foi gravada, mas a resposta da gravação se perdeu: vale uma vez só, a sincronização tem sucesso e ninguém perde por W.O.", async () => {
    serverA.configureWalkoverForTests({ graceMs: 1800, retryMs: 300 });
    const { code, host, guest, role } = await openMatchOnA();
    await drop(host);
    const before = (await stored(code)).version as number;
    const back = await connectAs(urlB, host.userId, host.userName);
    const hold = holdReturnWriteOnB(code);
    const request = back.client.timeout(15000).emitWithAck("sync_game_state", { roomCode: code });
    await hold.arrived;
    hold.release("depois");
    const ack = await request;
    expect(ack?.ok).toBe(true);
    const after = await stored(code);
    expect(after.version).toBe(before + 1);
    expect(after.lastEventId).toBe(`reconnect:${role}`);
    expect(markOf(after, role)).toBeTruthy();
    expect(hold.writes.filter(id => id.startsWith("reconnect:"))).toHaveLength(1);
    await sleep(3000);
    expect((await stored(code)).status).toBe("active");
    expect(guest.events).not.toContain("game_over");
  });

  // ── 8: a partida acaba (por outro caminho) enquanto o retorno grava ──
  it("8: o adversário sai da partida enquanto o retorno grava a marca: o retorno perde a versão, entrega o fim gravado e não reabre a partida", async () => {
    serverA.configureWalkoverForTests({ graceMs: 8000, retryMs: 300 });
    const { code, host, guest, role } = await openMatchOnA();
    await drop(host);
    const before = (await stored(code)).version as number;
    const back = await connectAs(urlB, host.userId, host.userName);
    const hold = holdReturnWriteOnB(code);
    const request = back.client.timeout(20000).emitWithAck("sync_game_state", { roomCode: code });
    await hold.arrived;
    // A partida é encerrada pela A (o convidado sai) enquanto a marca da B espera para gravar.
    expect((await guest.client.timeout(10000).emitWithAck("leave_match", {}))?.ok).toBe(true);
    await waitFor(async () => (await stored(code)).status === "finished", 8000, "o fim gravado pela A");
    hold.release("ok");
    expect(await request).toEqual({ finished: true });
    await waitFor(() => back.overs >= 1, 5000, "o fim entregue a quem voltou");
    await sleep(800);
    expect(back.overs).toBe(1);
    const final = await stored(code);
    expect(final.status).toBe("finished");
    expect(final.lastEventId).toBe("leave_match");
    // O fim e o cumprimento do resultado gravaram por cima; a marca de retorno perdeu a versão e nunca chegou ao banco.
    expect(final.version).toBeGreaterThanOrEqual(before + 1);
    expect(markOf(final, role)).toBeFalsy();
    expect(guest.overs).toBeLessThanOrEqual(1);
  });

  // ── 9: relógios entre as instâncias ──
  describe("9: relógios entre as instâncias (a coluna guarda SEGUNDOS; a comparação é feita na instância que guarda o prazo)", () => {
    /**
     * A marca vale como "voltou depois de cair" se o seu SEGUNDO é igual ou posterior ao segundo da queda
     * (relógio da instância que guarda o prazo). Garantia, em função do desvio entre o relógio de quem grava
     * a marca e o de quem guarda o prazo: uma marca até 1 s ANTES da queda (mesmo segundo) conta como volta
     * (o erro é sempre a favor de quem volta); uma marca de mais de 1 s antes da queda é de uma volta antiga
     * e não cancela o W.O.; uma marca depois da queda (qualquer desvio positivo) conta.
     */
    it.each([
      ["relógio da B 3 s ATRASADO (a marca parece de antes da queda)", -3_000, "finished"],
      ["relógio da B igual (mesmo segundo da queda)", 0, "active"],
      ["relógio da B 2 s ADIANTADO", 2_000, "active"],
    ] as const)("%s", async (_label, skewMs, expected) => {
      serverA.configureWalkoverForTests({ graceMs: 1500, retryMs: 300 });
      const { code, host, guest, role } = await openMatchOnA();
      await drop(host);
      const disconnectedAt = serverA.__rooms.get(code)!.disconnectedPlayers.get(role)!.disconnectedAt;
      // Marca gravada por "outra instância" (a coluna em segundos), no desvio escolhido em relação à queda.
      const seconds = Math.floor((disconnectedAt + skewMs) / 1000);
      const column = role === "p1" ? "player1ReconnectedAt" : "player2ReconnectedAt";
      await conn.execute(`UPDATE activeOnlineGames SET ${column} = FROM_UNIXTIME(?) WHERE roomCode = ?`, [seconds, code]);
      await waitFor(async () => (await stored(code)).status === expected || (expected === "active" && !serverA.__rooms.get(code)!.disconnectedPlayers.has(role)), 8000, "o prazo vencer");
      await sleep(1500);
      expect((await stored(code)).status).toBe(expected);
      if (expected === "finished") expect(guest.events).toContain("game_over");
      else expect(guest.events).not.toContain("game_over");
    });
  });
});
