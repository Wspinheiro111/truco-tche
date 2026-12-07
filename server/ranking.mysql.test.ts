/**
 * Teste de integração do ranking contra a máquina (antigo ranking global) num MySQL de verdade.
 * Desde a auditoria de 2026-12-07 (P1-001) o ranking oficial é o online: ver rankingOnline.mysql.test.ts.
 * Roda só quando MYSQL_IT_DATABASE_URL aponta para um MySQL local (127.0.0.1 ou
 * localhost); sem isso, a suíte é pulada e aparece como "skipped". Nunca use o
 * banco de produção: o teste grava e apaga jogadores.
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco \
 *     pnpm vitest run server/ranking.mysql.test.ts
 *
 * (O pool do projeto usa SSL; com o MySQL do Docker, passe também
 * NODE_EXTRA_CA_CERTS com o ca.pem do contêiner.)
 *
 * Os jogadores de teste usam os estados "ZZ" e "ZY", que não existem no Brasil,
 * e são apagados no fim.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import mysql from "mysql2/promise";
import { getMachineRanking } from "./db";

const rawUrl = process.env.MYSQL_IT_DATABASE_URL;
const url =
  rawUrl && ["127.0.0.1", "localhost"].includes(new URL(rawUrl).hostname)
    ? rawUrl
    : undefined;
const TAG = `rk-test-${Date.now()}`;
const CITY = 'Vila "A" & Centro';

describe.skipIf(!url)("getMachineRanking: ranking contra a máquina (MySQL real)", () => {
  let conn: mysql.Connection;
  const ids: Record<string, number> = {};

  async function addUser(
    key: string,
    name: string,
    state: string,
    city: string
  ) {
    const [res] = await conn.execute(
      "INSERT INTO users (openId, name, state, city) VALUES (?, ?, ?, ?)",
      [`${TAG}-${key}`, name, state, city]
    );
    ids[key] = (res as mysql.ResultSetHeader).insertId;
  }
  async function addMatch(key: string, result: "win" | "lose") {
    await conn.execute(
      "INSERT INTO matches (userId, result, score, scorePlayer, scoreOpponent, characterName, characterAvatar) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [
        ids[key],
        result,
        result === "win" ? "12x5" : "5x12",
        result === "win" ? 12 : 5,
        result === "win" ? 5 : 12,
        "Teste",
        "🤠",
      ]
    );
  }

  const savedEnv = {
    VITEST: process.env.VITEST,
    NODE_ENV: process.env.NODE_ENV,
    DATABASE_URL: process.env.DATABASE_URL,
  };

  beforeAll(async () => {
    // getDb() se desliga dentro do vitest para proteger o banco gerenciado; aqui, e só
    // aqui, ele é ligado de propósito contra o MySQL local indicado acima.
    delete process.env.VITEST;
    process.env.NODE_ENV = "development";
    process.env.DATABASE_URL = url!;
    conn = await mysql.createConnection(url!);
    await addUser("none", "Sem Partidas", "ZZ", CITY); // nenhuma partida
    await addUser("oneLoss", "Uma Derrota", "ZZ", CITY); // 1 derrota
    await addUser("mixed", "Duas e Uma", "ZZ", CITY); // 2 vitórias + 1 derrota
    await addUser("other", "Outra Cidade", "ZY", "Outra"); // outro estado
    await addMatch("oneLoss", "lose");
    await addMatch("mixed", "win");
    await addMatch("mixed", "win");
    await addMatch("mixed", "lose");
    await addMatch("other", "win");
  });

  afterAll(async () => {
    const list = Object.values(ids);
    if (list.length) {
      const marks = list.map(() => "?").join(",");
      await conn.execute(
        `DELETE FROM matches WHERE userId IN (${marks})`,
        list
      );
      await conn.execute(`DELETE FROM users WHERE id IN (${marks})`, list);
    }
    await conn.end();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("conta só partidas reais: sem partidas fica fora, 1 derrota = 1 jogo, 2V/1D = 3 jogos e 67%", async () => {
    const rows = (await getMachineRanking({ state: "ZZ" })) as any[];
    const byName = Object.fromEntries(rows.map(r => [r.name, r]));
    expect(byName["Sem Partidas"]).toBeUndefined();
    expect(Number(byName["Uma Derrota"].total)).toBe(1);
    expect(Number(byName["Uma Derrota"].wins)).toBe(0);
    expect(Number(byName["Uma Derrota"].losses)).toBe(1);
    expect(Number(byName["Uma Derrota"].winRate)).toBe(0);
    expect(Number(byName["Duas e Uma"].total)).toBe(3);
    expect(Number(byName["Duas e Uma"].wins)).toBe(2);
    expect(Number(byName["Duas e Uma"].losses)).toBe(1);
    expect(Number(byName["Duas e Uma"].winRate)).toBe(67);
    expect(rows).toHaveLength(2);
    // ordem: mais vitórias primeiro
    expect(rows[0].name).toBe("Duas e Uma");
  });

  it("filtra por estado", async () => {
    const zy = (await getMachineRanking({ state: "ZY" })) as any[];
    expect(zy.map(r => r.name)).toEqual(["Outra Cidade"]);
  });

  it("filtra por cidade com aspas e & (sem diferenciar maiúsculas)", async () => {
    const rows = (await getMachineRanking({
      state: "ZZ",
      city: '  vila "a" & centro ',
    })) as any[];
    expect(rows.map(r => r.name).sort()).toEqual(["Duas e Uma", "Uma Derrota"]);
    const none = (await getMachineRanking({ state: "ZY", city: CITY })) as any[];
    expect(none).toEqual([]);
  });

  it("filtro sem ninguém devolve lista vazia", async () => {
    expect(await getMachineRanking({ state: "ZX" })).toEqual([]);
  });
});
