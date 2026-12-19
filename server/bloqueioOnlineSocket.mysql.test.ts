/**
 * Bloqueio de jogo online pelo servidor de verdade (sockets, MySQL real): jogador bloqueado
 * não cria sala, não entra em sala, não procura partida nem entra em campeonato, e recebe o
 * aviso com a hora do fim; desbloqueado, joga. O aviso do bloqueio automático chega na hora.
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco NODE_EXTRA_CA_CERTS=/tmp/ca.pem \
 *     pnpm vitest run --no-file-parallelism server/bloqueioOnlineSocket.mysql.test.ts
 */
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { io as connectClient, type Socket as ClientSocket } from "socket.io-client";
import mysql from "mysql2/promise";
import type { Server } from "socket.io";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { onlineBlocks, users } from "../drizzle/schema";
import * as dbA from "./db";
import * as serverA from "./socketServer";
import { mysqlTestUrl } from "./authMysqlTestHarness";
import { unblockUser } from "./onlineBlocks";

const TAG = `bqs-${Date.now()}`.slice(0, 20);

describe.skipIf(!mysqlTestUrl)("bloqueio de jogo online nas entradas do servidor (sockets, MySQL real)", () => {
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
    io = serverA.initSocketServer(http);
    await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    for (const client of clients) client.close();
    for (const code of roomCodes) serverA.__rooms.delete(code);
    io.close();
    await new Promise(resolve => http.close(resolve));
    for (const code of roomCodes) await conn.execute("DELETE FROM onlineRooms WHERE code = ?", [code]);
    if (userIds.length) {
      const marks = userIds.map(() => "?").join(",");
      await conn.query(`DELETE FROM onlineBlocks WHERE userId IN (${marks})`, userIds);
      await conn.query(`DELETE FROM users WHERE id IN (${marks})`, userIds);
    }
    await conn.end();
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  });

  async function newPlayer(label: string) {
    const d = (await dbA.getDb())!;
    seq += 1;
    const userName = `Jogador ${label}`;
    const [row] = await d.insert(users).values({ openId: `local:${TAG}-${seq}-${label}`, name: userName });
    userIds.push(row.insertId);
    const client = connectClient(url, { path: "/api/socketio", transports: ["websocket"], forceNew: true, reconnection: false });
    clients.push(client);
    await new Promise<void>(resolve => client.on("connect", () => resolve()));
    expect((await client.timeout(6000).emitWithAck("auth", { userId: row.insertId, userName }))?.success).toBe(true);
    return { client, userId: row.insertId };
  }

  it("bloqueado: não cria sala, não entra em sala, não procura partida; desbloqueado, cria", async () => {
    const host = await newPlayer("anfitrião");
    const guest = await newPlayer("bloqueado");
    const created = await host.client.timeout(6000).emitWithAck("create_room", { mode: "1v1" });
    expect(created?.success).toBe(true);
    roomCodes.push(created.code);

    const d = (await dbA.getDb())!;
    await d.insert(onlineBlocks).values({ userId: guest.userId, kind: "auto", reason: "teste", blockedUntil: new Date(Date.now() + 48 * 3600_000), triggerMatchId: 1 });

    const msg = /bloqueado de jogar online.*18-0.*até \d{2}\/\d{2} às \d{2}:\d{2} \(horário de Brasília\)/;
    expect((await guest.client.timeout(6000).emitWithAck("create_room", { mode: "1v1" })).error).toMatch(msg);
    expect((await guest.client.timeout(6000).emitWithAck("join_room", { code: created.code })).error).toMatch(msg);
    expect((await guest.client.timeout(6000).emitWithAck("find_match", { mode: "1v1" })).error).toMatch(msg);
    expect((await guest.client.timeout(6000).emitWithAck("join_tournament", { tournamentId: 1 })).error).toMatch(msg);

    await unblockUser(d as any, guest.userId, host.userId);
    const joined = await guest.client.timeout(6000).emitWithAck("join_room", { code: created.code });
    expect(joined?.success).toBe(true);
  });

  it("bloqueio manual sem prazo mostra a mensagem da administração", async () => {
    const p = await newPlayer("manual");
    const d = (await dbA.getDb())!;
    await d.insert(onlineBlocks).values({ userId: p.userId, kind: "manual", reason: "teste", blockedUntil: null });
    const res = await p.client.timeout(6000).emitWithAck("create_room", { mode: "1v1" });
    expect(res.error).toMatch(/decisão da administração.*até um administrador desbloquear/);
  });

  it("banco do bloqueio indisponível: recusa a entrada (não libera) e volta ao normal depois", async () => {
    const p = await newPlayer("sem-banco");
    await conn.query("RENAME TABLE onlineBlocks TO onlineBlocks_off");
    try {
      const res = await p.client.timeout(6000).emitWithAck("create_room", { mode: "1v1" });
      expect(res.error).toMatch(/Não foi possível verificar o seu acesso/);
      expect(res.success).toBeUndefined();
    } finally {
      await conn.query("RENAME TABLE onlineBlocks_off TO onlineBlocks");
    }
    const ok = await p.client.timeout(6000).emitWithAck("create_room", { mode: "1v1" });
    expect(ok?.success).toBe(true);
    roomCodes.push(ok.code);
  });

  it("o aviso do bloqueio automático chega na hora a quem está conectado", async () => {
    const p = await newPlayer("aviso");
    const got = new Promise<{ message: string; blockedUntil: string }>(resolve => p.client.once("online_blocked", resolve));
    const until = new Date(Date.now() + 48 * 3600_000);
    serverA.notifyAutoBlock(io, [{ userId: p.userId, blockedUntil: until }]);
    const info = await Promise.race([got, new Promise<never>((_, rej) => setTimeout(() => rej(new Error("sem aviso")), 4000))]);
    expect(info.message).toMatch(/48 horas/);
    expect(info.blockedUntil).toBe(until.toISOString());
  });
});
