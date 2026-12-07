/**
 * Parecer do GPT, rodada 2 (07/12/2026), P3-033-02 e P3-033-03: histórico e perfil leem
 * lista e totais na mesma foto do banco, com REPEATABLE READ explícito.
 *
 * O servidor de teste é posto em READ COMMITTED (nível global, só durante este arquivo),
 * o ambiente em que a garantia antiga, implícita, não valia. Uma partida é gravada por
 * outra conexão ENTRE as consultas (gancho determinístico, sem depender de sorte de tempo).
 *
 * Roda só com MYSQL_IT_DATABASE_URL apontando para um MySQL local; sem isso é pulado.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import mysql from "mysql2/promise";
import { getMatchHistoryWithTotals, getProfileMatchSnapshot } from "./db";

const rawUrl = process.env.MYSQL_IT_DATABASE_URL;
const url =
  rawUrl && ["127.0.0.1", "localhost"].includes(new URL(rawUrl).hostname)
    ? rawUrl
    : undefined;
const TAG = `snap-test-${Date.now()}`;

describe.skipIf(!url)("leitura consistente do histórico e do perfil (MySQL real)", () => {
  let conn: mysql.Connection;
  let userId = 0;
  let rivalId = 0;
  let savedIsolation = "REPEATABLE-READ";
  const savedEnv = {
    VITEST: process.env.VITEST,
    NODE_ENV: process.env.NODE_ENV,
    DATABASE_URL: process.env.DATABASE_URL,
  };

  const insertLocal = () =>
    conn.execute("INSERT INTO matches (userId, result, score, scorePlayer, scoreOpponent) VALUES (?, 'win', '12×2', 12, 2)", [userId]);
  const insertOnline = () =>
    conn.execute(
      "INSERT INTO onlineMatches (roomCode, player1Id, player1Name, player2Id, player2Name, winnerId, scoreP1, scoreP2, mode) VALUES ('SNAP', ?, 'Foto', ?, 'Rival', ?, 12, 4, '1v1')",
      [userId, rivalId, userId]
    );

  beforeAll(async () => {
    delete process.env.VITEST;
    process.env.NODE_ENV = "development";
    process.env.DATABASE_URL = url!;
    conn = await mysql.createConnection(url!);
    const [[iso]] = (await conn.query("SELECT @@GLOBAL.transaction_isolation AS v")) as any;
    savedIsolation = iso.v;
    // Antes de o pool do servidor abrir conexões: elas nascem em READ COMMITTED.
    await conn.query("SET GLOBAL transaction_isolation = 'READ-COMMITTED'");
    const [a] = await conn.execute("INSERT INTO users (openId, name) VALUES (?, 'Foto Teste')", [TAG]);
    userId = (a as mysql.ResultSetHeader).insertId;
    const [b] = await conn.execute("INSERT INTO users (openId, name) VALUES (?, 'Rival Foto')", [`${TAG}-r`]);
    rivalId = (b as mysql.ResultSetHeader).insertId;
  });

  beforeEach(async () => {
    await conn.execute("DELETE FROM matches WHERE userId = ?", [userId]);
    await conn.execute("DELETE FROM onlineMatches WHERE player1Id = ? OR player2Id = ?", [userId, userId]);
  });

  afterAll(async () => {
    await conn.query(`SET GLOBAL transaction_isolation = '${savedIsolation === "READ-COMMITTED" ? "READ-COMMITTED" : "REPEATABLE-READ"}'`);
    if (userId) {
      await conn.execute("DELETE FROM matches WHERE userId = ?", [userId]);
      await conn.execute("DELETE FROM onlineMatches WHERE player1Id IN (?, ?) OR player2Id IN (?, ?)", [userId, rivalId, userId, rivalId]);
      await conn.execute("DELETE FROM users WHERE id IN (?, ?)", [userId, rivalId]);
    }
    await conn.end();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("P3-033-02: partida gravada entre a lista e os totais do histórico não aparece em só um dos dois", async () => {
    await insertLocal();
    const r = await getMatchHistoryWithTotals(userId, "all", new Date(), { betweenReads: async () => { await insertLocal(); } });
    expect(r.matches).toHaveLength(1);
    expect(r.totals.wins + r.totals.losses).toBe(r.matches.length);
    // Depois da leitura, as duas partidas estão gravadas.
    const after = await getMatchHistoryWithTotals(userId, "all");
    expect(after.matches).toHaveLength(2);
    expect(after.totals.wins).toBe(2);
  });

  it("P3-033-03: perfil com linha do tempo e indicadores da mesma foto, mesmo com partidas gravadas no meio", async () => {
    await insertLocal();
    await insertOnline();
    const r = await getProfileMatchSnapshot(userId, {
      betweenReads: async () => { await insertLocal(); await insertOnline(); },
    });
    expect(r.localMatches).toHaveLength(1);
    expect(r.localTotals.wins + r.localTotals.losses).toBe(1);
    expect(r.onlineMatches).toHaveLength(1);
    expect(r.onlineTotals.wins + r.onlineTotals.losses).toBe(1);
  });
});
