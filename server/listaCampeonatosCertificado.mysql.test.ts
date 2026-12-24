/**
 * P1-036-04 (reauditoria do GPT, rodada 2 do PR #36): `list_tournaments` fazia `select()` de toda a linha de
 * `onlineTournaments` e devolvia `...t`. O organizador de um campeonato encerrado recebia
 * `championCertificateKey` e `championCertificateUrl`, e um campeonato antigo pode ter gravado ali o endereço
 * direto do armazenamento. A listagem agora devolve só os campos que a tela usa.
 *
 * Servidor real (socket.io e MySQL), rota protegida real e armazenamento falso local.
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco \
 *     pnpm vitest run --no-file-parallelism server/listaCampeonatosCertificado.mysql.test.ts
 */
import express from "express";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import mysql from "mysql2/promise";
import type { Server } from "socket.io";
import { io as connectClient, type Socket as ClientSocket } from "socket.io-client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { COOKIE_NAME } from "../shared/const";
import { users } from "../drizzle/schema";
import { mysqlTestUrl } from "./authMysqlTestHarness";
import * as db from "./db";
import { sdk } from "./_core/sdk";
import { ENV } from "./_core/env";
import { TOURNAMENT_BEST_OF } from "./onlineTournamentRules";
import { registerStorageProxy } from "./_core/storageProxy";
import * as socketServer from "./socketServer";

vi.setConfig({ testTimeout: 60_000 });

const TAG = `lcc-${Date.now()}`.slice(0, 20);
const DIRECT_URL = "https://bucket.example/public/certificates/certificado-direto.pdf";

/** Os campos que a tela de campeonatos lê (client/public/game-runtime.js, renderTournamentsList e afins). */
const LIST_KEYS = [
  "autoStart", "bestOf", "completedAt", "createdAt", "creatorId", "currentPlayers", "currentRound", "id", "joined", "maxPlayers",
  "name", "official", "players", "prize", "scheduledStartAt", "status", "totalRounds",
].sort();

describe.skipIf(!mysqlTestUrl)("P1-036-04: a listagem de campeonatos não entrega chave nem URL direta do certificado", () => {
  let conn: mysql.Connection;
  let http: HttpServer;
  let io: Server;
  let forge: HttpServer;
  let proxy: HttpServer;
  let socketUrl = "";
  let proxyBase = "";
  let tournamentId = 0;
  const ids = { organizer: 0, champion: 0, stranger: 0 };
  const clients: ClientSocket[] = [];
  const legacyKey = () => `certificates/tournament-${tournamentId}-champion.pdf`;
  const saved = {
    VITEST: process.env.VITEST, NODE_ENV: process.env.NODE_ENV, DATABASE_URL: process.env.DATABASE_URL,
    forgeUrl: ENV.forgeApiUrl, forgeKey: ENV.forgeApiKey,
  };

  beforeAll(async () => {
    delete process.env.VITEST;
    process.env.NODE_ENV = "development";
    process.env.DATABASE_URL = mysqlTestUrl;
    conn = await mysql.createConnection(mysqlTestUrl!);
    const d = (await db.getDb())!;
    for (const label of ["organizer", "champion", "stranger"] as const) {
      const [row] = await d.insert(users).values({ openId: `local:${TAG}-${label}`, name: `Jogador ${label}` });
      ids[label] = row.insertId;
    }
    // Campeonato ANTIGO encerrado: chave no formato antigo e o endereço direto do armazenamento gravado.
    const bracket = { rounds: [[{ p1Id: ids.champion, p2Id: ids.stranger, winnerId: ids.champion }]] };
    const [res] = await conn.execute(
      "INSERT INTO onlineTournaments (creatorId, name, maxPlayers, status, bracketData, totalRounds, currentRound, completedAt) VALUES (?, ?, 2, 'completed', ?, 1, 1, NOW())",
      [ids.organizer, `Taça ${TAG}`, JSON.stringify(bracket)],
    );
    tournamentId = (res as { insertId: number }).insertId;
    await conn.execute(
      "UPDATE onlineTournaments SET championCertificateKey = ?, championCertificateUrl = ? WHERE id = ?",
      [legacyKey(), DIRECT_URL, tournamentId],
    );
    await conn.execute(
      "INSERT INTO onlineTournamentPlayers (tournamentId, userId, userName, seed, eliminated) VALUES (?, ?, ?, 1, false), (?, ?, ?, 2, true)",
      [tournamentId, ids.champion, "Jogador champion", tournamentId, ids.stranger, "Jogador stranger"],
    );

    http = createServer();
    io = socketServer.initSocketServer(http);
    await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
    socketUrl = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;

    forge = createServer((req, res) => {
      const path = new URL(req.url ?? "/", "http://f").searchParams.get("path") ?? "";
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ url: `https://bucket.example/signed/${encodeURIComponent(path)}` }));
    });
    await new Promise<void>(resolve => forge.listen(0, "127.0.0.1", resolve));
    ENV.forgeApiUrl = `http://127.0.0.1:${(forge.address() as AddressInfo).port}`;
    ENV.forgeApiKey = "chave-do-servidor";
    const app = express();
    registerStorageProxy(app);
    proxy = app.listen(0, "127.0.0.1");
    await new Promise<void>(resolve => proxy.once("listening", () => resolve()));
    proxyBase = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    for (const client of clients) client.close();
    io.close();
    await new Promise(resolve => http.close(resolve));
    await new Promise(resolve => proxy.close(resolve));
    await new Promise(resolve => forge.close(resolve));
    if (tournamentId) {
      await conn.execute("DELETE FROM onlineTournamentPlayers WHERE tournamentId = ?", [tournamentId]);
      await conn.execute("DELETE FROM onlineTournaments WHERE id = ?", [tournamentId]);
    }
    const marks = Object.values(ids).filter(Boolean);
    if (marks.length) await conn.query(`DELETE FROM users WHERE id IN (${marks.map(() => "?").join(",")})`, marks);
    await conn.end();
    ENV.forgeApiUrl = saved.forgeUrl;
    ENV.forgeApiKey = saved.forgeKey;
    for (const k of ["VITEST", "NODE_ENV", "DATABASE_URL"] as const) {
      if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    }
  });

  async function connectAs(userId: number) {
    const client = connectClient(socketUrl, { path: "/api/socketio", transports: ["websocket"], forceNew: true, reconnection: false });
    clients.push(client);
    await new Promise<void>(resolve => client.on("connect", () => resolve()));
    const auth = await client.timeout(6000).emitWithAck("auth", { userId, userName: `Jogador ${userId}` });
    expect(auth?.success).toBe(true);
    return client;
  }

  async function cookieOf(id: number) {
    const found = await db.getUserById(id);
    return `${COOKIE_NAME}=${await sdk.createSessionToken(found!.openId, { name: found!.name ?? "", sessionVersion: found!.sessionVersion })}`;
  }

  it("o organizador (que não é o campeão) lista o campeonato encerrado sem a chave, sem a URL direta e só com os campos da tela", async () => {
    const organizer = await connectAs(ids.organizer);
    const res = await organizer.timeout(6000).emitWithAck("list_tournaments", {});
    const mine = (res?.tournaments ?? []).find((t: { id: number }) => t.id === tournamentId);
    expect(mine, "o organizador continua vendo o próprio campeonato encerrado").toBeTruthy();
    expect(mine).not.toHaveProperty("championCertificateKey");
    expect(mine).not.toHaveProperty("championCertificateUrl");
    expect(Object.keys(mine).sort()).toEqual(LIST_KEYS);
    const wire = JSON.stringify(res);
    expect(wire).not.toContain("bucket.example");
    expect(wire).not.toContain("certificates/");
    // O que a tela usa continua lá.
    expect(mine).toMatchObject({ id: tournamentId, creatorId: ids.organizer, status: "completed", currentPlayers: 2, maxPlayers: 2 });
    expect(mine.players.map((p: { userName: string }) => p.userName).sort()).toEqual(["Jogador champion", "Jogador stranger"]);
    expect(Object.keys(mine.players[0]).sort()).toEqual(["eliminated", "seed", "userName"]);
  });

  it("a lista diz só a quem pergunta se ele está inscrito; sem conta, ninguém está", async () => {
    const [open] = await conn.query<mysql.ResultSetHeader>(
      "INSERT INTO onlineTournaments (creatorId, name, maxPlayers, status, totalRounds) VALUES (?, ?, 4, 'registering', 2)", [ids.organizer, `${TAG}-aberto`]);
    try {
      await conn.query("INSERT INTO onlineTournamentPlayers (tournamentId, userId, userName, seed) VALUES (?, ?, 'Jogador champion', 1)", [open.insertId, ids.champion]);
      const joinedOf = async (client: ClientSocket) => {
        const res = await client.timeout(6000).emitWithAck("list_tournaments", {});
        return (res?.tournaments ?? []).find((t: { id: number }) => t.id === open.insertId)?.joined;
      };
      expect(await joinedOf(await connectAs(ids.champion)), "inscrito").toBe(true);
      expect(await joinedOf(await connectAs(ids.organizer)), "organizador que não se inscreveu").toBe(false);
      // Formato que o sorteio vai aplicar, já na inscrição.
      const { tournaments } = await (await connectAs(ids.organizer)).timeout(6000).emitWithAck("list_tournaments", {});
      expect(tournaments.find((t: { id: number }) => t.id === open.insertId)?.bestOf).toBe(TOURNAMENT_BEST_OF);
      const guest = connectClient(socketUrl, { path: "/api/socketio", transports: ["websocket"], forceNew: true, reconnection: false });
      clients.push(guest);
      await new Promise<void>(resolve => guest.on("connect", () => resolve()));
      expect(await joinedOf(guest), "sem conta").toBe(false);
    } finally {
      await conn.query("DELETE FROM onlineTournaments WHERE id = ?", [open.insertId]);
    }
  });

  it("o campeão continua pegando o certificado pela rota protegida (link e download)", async () => {
    const champion = await connectAs(ids.champion);
    const cert = await champion.timeout(6000).emitWithAck("get_tournament_certificate", { tournamentId });
    expect(cert?.certificateUrl).toBe(`/manus-storage/${legacyKey()}`);
    expect(JSON.stringify(cert)).not.toContain("bucket.example");
    const res = await fetch(`${proxyBase}/manus-storage/${legacyKey()}`, { redirect: "manual", headers: { cookie: await cookieOf(ids.champion) } });
    expect(res.status).toBe(307);
  });

  it("quem não é o campeão continua recebendo 403 na rota protegida (o organizador também)", async () => {
    for (const id of [ids.stranger, ids.organizer]) {
      const res = await fetch(`${proxyBase}/manus-storage/${legacyKey()}`, { redirect: "manual", headers: { cookie: await cookieOf(id) } });
      expect(res.status, String(id)).toBe(403);
    }
  });
});
