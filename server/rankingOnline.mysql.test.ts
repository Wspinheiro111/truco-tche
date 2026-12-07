/**
 * Auditoria geral (2026-12-07), P1-001, com a decisão do Will ("Dois rankings: online e
 * máquina"): o ranking oficial (localAuth.ranking / getRanking) conta só as partidas online
 * gravadas pelo servidor; as partidas contra a máquina, informadas pelo navegador, ficam
 * num ranking à parte (localAuth.machineRanking / getMachineRanking).
 *
 * Roda só com MYSQL_IT_DATABASE_URL apontando para um MySQL local (127.0.0.1 ou
 * localhost); sem isso a suíte é pulada. Usa os estados "ZW" e "ZV", que não existem no
 * Brasil, e apaga tudo no fim. A parte do parecer do GPT (P3-035-01 e testes pedidos) usa
 * também "ZU", "ZS", "ZR", "ZQ" e "ZT".
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import type { SQL } from "drizzle-orm";
import mysql from "mysql2/promise";
import { appRouter } from "./routers";
import type { TrpcContext } from "./_core/context";
import { getDb, getRanking } from "./db";
import { newOnlineResultObligation, ONLINE_RESULT_KEY, settleOnlineResult } from "./onlineResults";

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
  const roomCodes: string[] = [];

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
      if (roomCodes.length) {
        const rm = roomCodes.map(() => "?").join(",");
        await conn.execute(`DELETE FROM activeOnlineGames WHERE roomCode IN (${rm})`, roomCodes);
        await conn.execute(`DELETE FROM onlineRooms WHERE code IN (${rm})`, roomCodes);
      }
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

  // ── Parecer do GPT (07/12): desempate estável, filtro de cidade, limite de 100 e percurso real ──

  it("P3-035-01: empate em vitórias e % de vitórias sai sempre na ordem do id", async () => {
    await addUser("perdeT", "Perde Tudo", "ZT");
    for (const k of ["t1", "t2", "t3"]) await addUser(k, `Empate ${k}`, "ZU");
    // Partidas gravadas do id maior para o menor. Neste MySQL 8 a consulta antiga já devolvia
    // na ordem do id por acaso (o teste passa antes e depois); sem o desempate na consulta,
    // nada garante essa ordem em outro plano de execução. O teste segura a garantia.
    for (const k of ["t3", "t2", "t1"]) await addOnline(k, "perdeT", k, 12, 5);
    const rows = (await caller().localAuth.ranking({ state: "ZU" })) as any[];
    expect(rows.map(r => Number(r.id))).toEqual([ids.t1, ids.t2, ids.t3]);
    const again = (await caller().localAuth.ranking({ state: "ZU" })) as any[];
    expect(again.map(r => Number(r.id))).toEqual([ids.t1, ids.t2, ids.t3]);
  });

  it("P3-035-01: na fronteira dos 100, quem fica de fora é sempre o mesmo (o de id maior)", async () => {
    if (!ids.perdeT) await addUser("perdeT", "Perde Tudo", "ZT");
    const keys: string[] = [];
    for (let i = 0; i < 101; i++) { const k = `l${i}`; keys.push(k); await addUser(k, `Limite ${i}`, "ZS"); }
    for (const k of [...keys].reverse()) await addOnline(k, "perdeT", k, 12, 3);
    const rows = (await caller().localAuth.ranking({ state: "ZS" })) as any[];
    expect(rows).toHaveLength(100);
    const sorted = keys.map(k => ids[k]).sort((a, b) => a - b);
    expect(rows.map(r => Number(r.id))).toEqual(sorted.slice(0, 100));
  });

  it("o filtro de cidade vale no ranking oficial", async () => {
    await addUser("rx", "Rita Cidade X", "ZR", "Cidade X");
    await addUser("ry", "Rui Cidade Y", "ZR", "Cidade Y");
    await addOnline("rx", "ry", "rx", 12, 8);
    const rows = (await caller().localAuth.ranking({ state: "ZR", city: "Cidade X" })) as any[];
    expect(rows.map(r => r.name)).toEqual(["Rita Cidade X"]);
  });

  it("percurso real: o fim da partida online gravado pelo servidor entra no ranking uma vez só, mesmo cumprido de novo", async () => {
    await addUser("eva", "Eva Real", "ZQ");
    await addUser("fabi", "Fabi Real", "ZQ");
    const code = `Q${Date.now().toString(36).slice(-6).toUpperCase()}`;
    roomCodes.push(code);
    await conn.execute(
      "INSERT INTO onlineRooms (code, hostId, hostName, guestId, guestName, mode, status) VALUES (?, ?, 'Eva Real', ?, 'Fabi Real', '1v1', 'playing')",
      [code, ids.eva, ids.fabi]
    );
    const obligation = newOnlineResultObligation({
      kind: "1v1", winner: "p2", isWalkover: false, startTime: Date.now() - 60_000,
      mode: "1v1", tournamentId: null, score: { p1: 7, p2: 12 },
    });
    await conn.execute(
      "INSERT INTO activeOnlineGames (roomCode, player1Id, player1Name, player2Id, player2Name, stateJson, status) VALUES (?, ?, 'Eva Real', ?, 'Fabi Real', ?, 'finished')",
      [code, ids.eva, ids.fabi, JSON.stringify({ [ONLINE_RESULT_KEY]: obligation })]
    );
    const db = (await getDb())!;
    const noBracket = async () => ({ kind: "applied" as const });
    const first = await settleOnlineResult(db as any, code, noBracket as any);
    expect(first.status).toBe("done");
    // Cumprir de novo (reenvio, outra instância, varredura) não grava outra partida.
    const second = await settleOnlineResult(db as any, code, noBracket as any);
    expect(second.status).toBe("done");
    const [count] = await conn.execute("SELECT COUNT(*) AS n FROM onlineMatches WHERE roomCode = ?", [code]);
    expect(Number((count as any[])[0].n)).toBe(1);
    const rows = (await caller().localAuth.ranking({ state: "ZQ" })) as any[];
    expect(rows.map(r => r.name)).toEqual(["Fabi Real", "Eva Real"]);
    expect(Number(rows[0].wins)).toBe(1);
    expect(Number(rows[1].losses)).toBe(1);
  });

  it("P3-035-02: a consulta do ranking oficial ordena por vitórias, % de vitórias e id (detecta a remoção do desempate)", async () => {
    // Neste MySQL a ordem por id sai por acaso mesmo sem o critério (ver o teste de empate);
    // este teste olha a consulta enviada ao banco, então falha se "u.id ASC" sair dela.
    const db = (await getDb())!;
    const spy = vi.spyOn(db, "execute");
    try {
      await getRanking({ state: "ZU" });
      const sent = spy.mock.calls.map(c => new MySqlDialect().sqlToQuery(c[0] as SQL).sql.replace(/\s+/g, " "));
      expect(sent.some(q => /ORDER BY wins DESC, winRate DESC, u\.id ASC LIMIT 100/.test(q))).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});
