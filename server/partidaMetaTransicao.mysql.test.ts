/**
 * PR #57, rodada 2 (P2-057-02): transição de versão da meta. Uma partida iniciada antes da mudança (meta 12)
 * volta do banco depois da atualização (a memória da sala some, como num reinício) e tem de:
 *   - continuar com a meta 12 (não passar a 18);
 *   - manter a meta 12 numa nova mão, distribuída a partir do estado restaurado;
 *   - ter a Falta Envido pendente valendo o que falta a 12, e encerrar aos 12.
 * Uma partida nova (criada agora) segue com 18. Servidor real (initSocketServer), sockets de verdade e MySQL
 * local, em 1x1.
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco NODE_EXTRA_CA_CERTS=/tmp/ca.pem \
 *     pnpm vitest run --no-file-parallelism server/partidaMetaTransicao.mysql.test.ts
 */
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { io as connectClient, type Socket as ClientSocket } from "socket.io-client";
import mysql from "mysql2/promise";
import type { Server } from "socket.io";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { users } from "../drizzle/schema";
import * as db from "./db";
import * as engine from "../shared/gameEngine";
import { __rooms, __teamRooms, initSocketServer } from "./socketServer";
import { mysqlTestUrl } from "./authMysqlTestHarness";

vi.setConfig({ testTimeout: 90_000 });

const TAG = `mt57-${Date.now()}`.slice(0, 20);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

type View = { myRole: string; turn: string; myHand: { id: string }[]; phase: string; envidoBet?: number; envidoChain?: string[] };
type Player = { client: ClientSocket; userId: number; states: View[]; last: () => View; resolved: Array<{ accepted: boolean; points: number }> };

async function waitFor(condition: () => boolean | Promise<boolean>, ms: number, what = "a condição"): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await sleep(50);
  }
  throw new Error(`esperou ${ms} ms por ${what}`);
}

describe.skipIf(!mysqlTestUrl)("meta da partida sobrevive à atualização (MySQL real, 1x1)", () => {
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
    const client = connectClient(url, { path: "/api/socketio", transports: ["websocket"], forceNew: true, reconnection: false });
    clients.push(client);
    await new Promise<void>(resolve => client.on("connect", () => resolve()));
    expect((await client.timeout(6000).emitWithAck("auth", { userId: row.insertId, userName }))?.success).toBe(true);
    const states: View[] = [];
    const resolved: Array<{ accepted: boolean; points: number }> = [];
    client.on("game_state", (state: View) => states.push(state));
    client.on("envido_resolved", (payload: { accepted: boolean; points: number }) => resolved.push(payload));
    return { client, userId: row.insertId, states, resolved, last: () => states[states.length - 1] };
  }

  async function stored(code: string): Promise<Record<string, any>> {
    const [rows] = await conn.execute("SELECT stateJson FROM activeOnlineGames WHERE roomCode = ?", [code]);
    return JSON.parse((rows as Array<{ stateJson: string }>)[0].stateJson);
  }

  /** Grava o estado como a versão anterior o teria gravado e tira a sala da memória: a próxima leitura é do banco. */
  async function persistAsOldVersion(code: string, state: Record<string, any>) {
    await conn.execute("UPDATE activeOnlineGames SET stateJson = ?, version = version + 1 WHERE roomCode = ?", [JSON.stringify(state), code]);
    __rooms.delete(code);
    __teamRooms.delete(code);
  }

  async function createOneVsOne() {
    const host = await newPlayer("anfitrião");
    const guest = await newPlayer("convidado");
    const created = await host.client.timeout(6000).emitWithAck("create_room", { mode: "1v1" });
    expect(created?.success).toBe(true);
    const code = created.code as string;
    roomCodes.push(code);
    expect((await guest.client.timeout(6000).emitWithAck("join_room", { code }))?.success).toBe(true);
    await waitFor(() => host.last()?.myHand?.length === 3 && guest.last()?.myHand?.length === 3, 8000, "as mãos");
    await sleep(300);
    const by = host.last().myRole === "p1" ? { p1: host, p2: guest } : { p1: guest, p2: host };
    return { code, by };
  }

  it("partida nova de 1x1 nasce com meta 18", async () => {
    const { code } = await createOneVsOne();
    const base = await stored(code);
    expect(base.target).toBe(18);
  });

  it("partida antiga de 12 restaurada do banco: a Falta pendente vale o que falta a 12 e encerra aos 12", async () => {
    const { code, by } = await createOneVsOne();
    const base = await stored(code);
    // Estado como a versão anterior o gravava: meta 12, Falta pendente com 8 a 7 (vale 4, fecha a partida aos 12).
    // Sem Flor nas mãos, para o Envido ser válido independentemente da distribuição aleatória.
    const oldGame = engine.callEnvido(
      { ...base, target: 12, score: { p1: 8, p2: 8 }, hasFlor: { p1: false, p2: false } } as engine.GameState,
      base.turn,
      "falta_envido",
    );
    await persistAsOldVersion(code, { ...oldGame, target: 12 } as unknown as Record<string, any>);
    expect((await stored(code)).target).toBe(12);

    // Sincroniza depois de voltar do banco: a vista traz a Falta pendente.
    const responder = by[oldGame.turn as "p1" | "p2"];
    responder.states.length = 0;
    const sync = await responder.client.timeout(10000).emitWithAck("sync_game_state", { roomCode: code });
    expect(sync?.ok, `sync: ${sync?.error ?? ""}`).toBe(true);
    await waitFor(() => responder.states.some(s => s.phase === "envido_neg"), 8000, "a Falta pendente");

    const r = await responder.client.timeout(10000).emitWithAck("accept_envido", {});
    expect(r?.ok, `accept: ${r?.error ?? ""}`).toBe(true);
    await waitFor(() => responder.resolved.length > 0, 8000, "o resultado do envido");
    expect(responder.resolved.at(-1)).toMatchObject({ accepted: true, points: 4 });

    const after = await stored(code);
    expect(after.target).toBe(12);
    // Com 8 a 8, a Falta vale 4 para quem ganha o envido, que chega aos 12; o outro lado fica em 8.
    const winner = after.winner as "p1" | "p2";
    const other = winner === "p1" ? "p2" : "p1";
    expect(["p1", "p2"]).toContain(winner);
    expect(after.phase).toBe("game_over");
    expect(after.score).toEqual({ [winner]: 12, [other]: 8 });
  });

  it("partida antiga de 12 restaurada: uma nova mão, distribuída a partir do banco, mantém a meta 12", async () => {
    const { code } = await createOneVsOne();
    const base = await stored(code);
    // Estado de 12 no meio de uma partida, sem envido pendente, pronto para a próxima mão.
    const oldGame = { ...base, target: 12, score: { p1: 5, p2: 4 }, handNo: 3 };
    await persistAsOldVersion(code, oldGame as unknown as Record<string, any>);
    // A distribuição da próxima mão é a mesma que o servidor faz a partir do estado lido (dealHand).
    const restored = await stored(code);
    const nextHand = engine.dealHand({ ...restored, phase: "playing" } as engine.GameState);
    expect(nextHand.target).toBe(12);
    expect(nextHand.score).toEqual({ p1: 5, p2: 4 });
    expect(nextHand.phase).toBe("playing");
  });
});
