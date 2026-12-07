/**
 * P1-002 com MySQL real e sessão de verdade (cookie JWT assinado, conferido pelo sdk): o certificado do
 * campeão só sai para o campeão gravado na chave do torneio (ou um administrador). O armazenamento é um
 * servidor falso local.
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco \
 *     pnpm vitest run --no-file-parallelism server/storageProxyCertificado.mysql.test.ts
 */
import express from "express";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { COOKIE_NAME } from "../shared/const";
import { createAuthMysqlHarness, mysqlTestUrl } from "./authMysqlTestHarness";
import * as db from "./db";
import { sdk } from "./_core/sdk";
import { ENV } from "./_core/env";
import { registerStorageProxy } from "./_core/storageProxy";

describe.skipIf(!mysqlTestUrl)("P1-002: certificado do campeão com sessão e banco reais", () => {
  const h = createAuthMysqlHarness(`sp-${Date.now()}`);
  let forge: Server;
  let server: Server;
  let base = "";
  let tournamentId = 0;
  const key = () => `certificates/tournament-${tournamentId}-champion.pdf`;
  const ids = { champion: 0, other: 0, admin: 0 };
  const saved = { url: ENV.forgeApiUrl, key: ENV.forgeApiKey, VITEST: process.env.VITEST, NODE_ENV: process.env.NODE_ENV, DATABASE_URL: process.env.DATABASE_URL };

  beforeAll(async () => {
    await h.setup();
    delete process.env.VITEST;
    process.env.NODE_ENV = "development";
    process.env.DATABASE_URL = mysqlTestUrl;
    forge = createServer((req, res) => {
      const path = new URL(req.url ?? "/", "http://f").searchParams.get("path") ?? "";
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ url: `https://bucket.example/signed/${encodeURIComponent(path)}` }));
    });
    await new Promise<void>(resolve => forge.listen(0, "127.0.0.1", resolve));
    ENV.forgeApiUrl = `http://127.0.0.1:${(forge.address() as AddressInfo).port}`;
    ENV.forgeApiKey = "chave-do-servidor";
    ids.champion = (await h.addUser("campeao")).id;
    ids.other = (await h.addUser("outro")).id;
    ids.admin = (await h.addUser("admin")).id;
    await h.state.conn.execute("UPDATE users SET role = 'admin' WHERE id = ?", [ids.admin]);
    const bracket = { rounds: [[{ p1Id: ids.champion, p2Id: ids.other, winnerId: ids.champion }]] };
    const [res] = await h.state.conn.execute(
      "INSERT INTO onlineTournaments (creatorId, name, maxPlayers, status, bracketData, totalRounds, currentRound, completedAt) VALUES (?, ?, 2, 'completed', ?, 1, 1, NOW())",
      [ids.other, "Taça P1-002", JSON.stringify(bracket)],
    );
    tournamentId = (res as { insertId: number }).insertId;
    await h.state.conn.execute("UPDATE onlineTournaments SET championCertificateKey = ?, championCertificateUrl = ? WHERE id = ?", [key(), `/manus-storage/${key()}`, tournamentId]);
    const app = express();
    registerStorageProxy(app);
    server = app.listen(0, "127.0.0.1");
    await new Promise<void>(resolve => server.once("listening", () => resolve()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise(resolve => server.close(resolve));
    await new Promise(resolve => forge.close(resolve));
    if (tournamentId) await h.state.conn.execute("DELETE FROM onlineTournaments WHERE id = ?", [tournamentId]);
    ENV.forgeApiUrl = saved.url;
    ENV.forgeApiKey = saved.key;
    await h.teardown();
    for (const k of ["VITEST", "NODE_ENV", "DATABASE_URL"] as const) {
      if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    }
  });

  async function cookieOf(id: number) {
    const found = await db.getUserById(id);
    return `${COOKIE_NAME}=${await sdk.createSessionToken(found!.openId, { name: found!.name ?? "", sessionVersion: found!.sessionVersion })}`;
  }
  const get = async (id?: number) => fetch(`${base}/manus-storage/${key()}`, { redirect: "manual", headers: id ? { cookie: await cookieOf(id) } : {} });

  it("sem sessão: 401", async () => { expect((await get()).status).toBe(401); });
  it("outro jogador: 403", async () => { expect((await get(ids.other)).status).toBe(403); });
  it("o campeão: 307 para a URL assinada", async () => {
    const res = await get(ids.champion);
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain(encodeURIComponent(key()));
  });
  it("administrador: 307", async () => { expect((await get(ids.admin)).status).toBe(307); });
  it("sessão revogada (sair de todos os aparelhos) do campeão: 401", async () => {
    const cookie = await cookieOf(ids.champion);
    await h.state.conn.execute("UPDATE users SET sessionVersion = sessionVersion + 1 WHERE id = ?", [ids.champion]);
    const res = await fetch(`${base}/manus-storage/${key()}`, { redirect: "manual", headers: { cookie } });
    expect(res.status).toBe(401);
  });

  // Rodada 2 (P1-036-01 e P3-036-03).
  const extraTournaments: number[] = [];
  async function insertTournament(name: string, championId: number, certKey: string, certUrl: string) {
    const bracket = { rounds: [[{ p1Id: championId, p2Id: ids.admin, winnerId: championId }]] };
    const [res] = await h.state.conn.execute(
      "INSERT INTO onlineTournaments (creatorId, name, maxPlayers, status, bracketData, totalRounds, currentRound, completedAt, championCertificateKey, championCertificateUrl) VALUES (?, ?, 2, 'completed', ?, 1, 1, NOW(), ?, ?)",
      [ids.admin, name, JSON.stringify(bracket), certKey, certUrl],
    );
    const id = (res as { insertId: number }).insertId;
    extraTournaments.push(id);
    return id;
  }
  afterAll(async () => {
    for (const id of extraTournaments) await h.state.conn.execute("DELETE FROM onlineTournaments WHERE id = ?", [id]);
  });

  it("P3-036-03: chave que traz o id de OUTRO torneio não vale para o campeão da linha que a gravou", async () => {
    // A linha deste torneio (campeão: "outro") gravou uma chave com o id de um torneio que não existe.
    const strayKey = `certificates/tournament-${tournamentId + 1_000_000}-champion.pdf`;
    await insertTournament("Taça chave trocada", ids.other, strayKey, `/manus-storage/${strayKey}`);
    const res = await fetch(`${base}/manus-storage/${strayKey}`, { redirect: "manual", headers: { cookie: await cookieOf(ids.other) } });
    expect(res.status).toBe(403);
  });

  it("P3-036-03: a mesma chave gravada em dois torneios não é resolvida pela primeira linha", async () => {
    const sharedKey = key();
    await insertTournament("Taça duplicada", ids.other, sharedKey, `/manus-storage/${sharedKey}`);
    const duplicateId = extraTournaments.at(-1)!;
    try {
      for (const id of [ids.champion, ids.other]) {
        const res = await fetch(`${base}/manus-storage/${sharedKey}`, { redirect: "manual", headers: { cookie: await cookieOf(id) } });
        expect(res.status, String(id)).toBe(403);
      }
    } finally {
      await h.state.conn.execute("UPDATE onlineTournaments SET championCertificateKey = NULL WHERE id = ?", [duplicateId]);
    }
  });

  it("P1-036-01: linha antiga com o endereço direto do armazenamento gravado: o perfil entrega só a rota protegida", async () => {
    const legacyKey = `certificates/tournament-${tournamentId}-champion.pdf`;
    await h.state.conn.execute("UPDATE onlineTournaments SET championCertificateUrl = ? WHERE id = ?", ["https://bucket.example/public/certificates/direct.pdf", tournamentId]);
    try {
      const history = await db.getChampionTournamentHistory(ids.champion);
      const mine = history.find(t => t.id === tournamentId);
      expect(mine?.certificateUrl).toBe(`/manus-storage/${legacyKey}`);
      expect(JSON.stringify(history)).not.toContain("bucket.example");
    } finally {
      await h.state.conn.execute("UPDATE onlineTournaments SET championCertificateUrl = ? WHERE id = ?", [`/manus-storage/${key()}`, tournamentId]);
    }
  });
});
