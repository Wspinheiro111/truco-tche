/**
 * Auditoria geral (2026-12-07), P1-001, com a decisão do Will ("Dois rankings: online e
 * máquina"): o ranking oficial (localAuth.ranking / getRanking) conta só as partidas online
 * gravadas pelo servidor; as partidas contra a máquina, informadas pelo navegador, ficam
 * num ranking à parte (localAuth.machineRanking / getMachineRanking).
 *
 * Roda só com MYSQL_IT_DATABASE_URL apontando para um MySQL local (127.0.0.1 ou
 * localhost); sem isso a suíte é pulada. Usa os estados "ZW" e "ZV", que não existem no
 * Brasil, e apaga tudo no fim.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import mysql from "mysql2/promise";
import { appRouter } from "./routers";
import type { TrpcContext } from "./_core/context";

const rawUrl = process.env.MYSQL_IT_DATABASE_URL;
const url =
  rawUrl && ["127.0.0.1", "localhost"].includes(new URL(rawUrl).hostname)
    ? rawUrl
    : undefined;
const TAG = `rko-test-${Date.now()}`;

describe.skipIf(!url)("ranking oficial online e ranking contra a máquina (MySQL real)", () => {
  let conn: mysql.Connection;
  const ids: Record<string, number> = {};
  const savedEnv = {
    VITEST: process.env.VITEST,
    NODE_ENV: process.env.NODE_ENV,
    DATABASE_URL: process.env.DATABASE_URL,
  };

  // Chamada sem login: o ranking é público.
  const caller = () =>
    appRouter.createCaller({
      user: null,
      req: { protocol: "https", headers: {} },
      res: { clearCookie: () => {} },
    } as unknown as TrpcContext);

  async function addUser(key: string, name: string, state: string, city = "Teste") {
    const [res] = await conn.execute("INSERT INTO users (openId, name, state, city) VALUES (?, ?, ?, ?)", [`${TAG}-${key}`, name, state, city]);
    ids[key] = (res as mysql.ResultSetHeader).insertId;
  }
  async function addLocal(key: string, result: "win" | "lose", n = 1) {
    for (let i = 0; i < n; i++) {
      await conn.execute(
        "INSERT INTO matches (userId, result, score, scorePlayer, scoreOpponent) VALUES (?, ?, ?, ?, ?)",
        [ids[key], result, result === "win" ? "12×0" : "0×12", result === "win" ? 12 : 0, result === "win" ? 0 : 12]
      );
    }
  }
  async function addOnline(p1: string, p2: string, winner: string, s1: number, s2: number, opts: { walkover?: boolean } = {}) {
    await conn.execute(
      "INSERT INTO onlineMatches (roomCode, player1Id, player1Name, player2Id, player2Name, winnerId, scoreP1, scoreP2, mode, isWalkover) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '1v1', ?)",
      ["TST1", ids[p1], p1, ids[p2], p2, ids[winner], s1, s2, opts.walkover ? 1 : 0]
    );
  }

  beforeAll(async () => {
    delete process.env.VITEST;
    process.env.NODE_ENV = "development";
    process.env.DATABASE_URL = url!;
    conn = await mysql.createConnection(url!);
    await addUser("fraude", "Só Máquina", "ZW"); // 50 vitórias contra a máquina, nenhuma online
    await addUser("ana", "Ana Online", "ZW");
    await addUser("beto", "Beto Online", "ZW");
    await addUser("caio", "Caio Fora", "ZV");
    await addLocal("fraude", "win", 50);
    await addLocal("ana", "lose", 3);
    // Ana: 2 vitórias (uma como jogadora 1, uma por W.O. como jogadora 2) e 1 derrota.
    await addOnline("ana", "beto", "ana", 12, 7);
    await addOnline("beto", "ana", "ana", 4, 12, { walkover: true });
    await addOnline("ana", "beto", "beto", 9, 12);
    await addOnline("caio", "beto", "caio", 12, 10);
  });

  afterAll(async () => {
    const list = Object.values(ids);
    if (list.length) {
      const marks = list.map(() => "?").join(",");
      await conn.execute(`DELETE FROM onlineMatches WHERE player1Id IN (${marks}) OR player2Id IN (${marks})`, [...list, ...list]);
      await conn.execute(`DELETE FROM matches WHERE userId IN (${marks})`, list);
      await conn.execute(`DELETE FROM users WHERE id IN (${marks})`, list);
    }
    await conn.end();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("P1-001: vitórias contra a máquina (enviadas pelo navegador) não entram no ranking oficial", async () => {
    const rows = (await caller().localAuth.ranking({ state: "ZW" })) as any[];
    expect(rows.map(r => r.name)).not.toContain("Só Máquina");
  });

  it("P1-001: o ranking oficial conta as partidas online dos dois lados, inclusive W.O.", async () => {
    const rows = (await caller().localAuth.ranking({ state: "ZW" })) as any[];
    expect(rows.map(r => r.name)).toEqual(["Ana Online", "Beto Online"]);
    const ana = rows[0];
    expect(Number(ana.wins)).toBe(2);
    expect(Number(ana.losses)).toBe(1);
    expect(Number(ana.total)).toBe(3);
    expect(Number(ana.winRate)).toBe(67);
    // Pontos da Ana: 12, 12, 9 → 11; do adversário: 7, 4, 12 → 7,67.
    expect(Number(ana.avgScorePlayer)).toBeCloseTo(11, 4);
    expect(Number(ana.avgScoreOpponent)).toBeCloseTo(23 / 3, 4);
    // Beto: 1 vitória e 3 derrotas (a derrota para o Caio, de outro estado, também conta).
    expect(Number(rows[1].wins)).toBe(1);
    expect(Number(rows[1].losses)).toBe(3);
    expect(Number(rows[1].total)).toBe(4);
  });

  it("P1-001: o filtro de estado vale no ranking oficial", async () => {
    const rows = (await caller().localAuth.ranking({ state: "ZV" })) as any[];
    expect(rows.map(r => r.name)).toEqual(["Caio Fora"]);
  });

  it("P1-001: o ranking contra a máquina continua mostrando as partidas locais, à parte", async () => {
    const rows = (await (caller().localAuth as any).machineRanking({ state: "ZW" })) as any[];
    expect(rows.map(r => r.name)).toEqual(["Só Máquina", "Ana Online"]);
    expect(Number(rows[0].wins)).toBe(50);
    expect(Number(rows[1].losses)).toBe(3);
  });
});
