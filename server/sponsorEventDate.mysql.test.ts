/**
 * Auditoria geral (2026-12-07), P3-002: o dia das métricas de patrocinador segue o
 * horário de Brasília, o mesmo da vigência das campanhas (sponsorRules.brToday).
 *
 * Roda só com MYSQL_IT_DATABASE_URL apontando para um MySQL local (127.0.0.1 ou
 * localhost); sem isso a suíte é pulada. Grava e apaga dados de teste.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import mysql from "mysql2/promise";
import { getTodayImpressions, recordSponsorEvent } from "./db";

const rawUrl = process.env.MYSQL_IT_DATABASE_URL;
const url =
  rawUrl && ["127.0.0.1", "localhost"].includes(new URL(rawUrl).hostname)
    ? rawUrl
    : undefined;

describe.skipIf(!url)("métricas de patrocinador no dia de Brasília (MySQL real)", () => {
  let conn: mysql.Connection;
  // Cada teste cria o próprio patrocinador (P3-034-01 do parecer do GPT): nenhum teste
  // depende das linhas gravadas por outro.
  let sponsorId = 0;
  const created: number[] = [];
  const savedEnv = {
    VITEST: process.env.VITEST,
    NODE_ENV: process.env.NODE_ENV,
    DATABASE_URL: process.env.DATABASE_URL,
  };

  async function days() {
    const [r] = (await conn.query(
      "SELECT eventType, eventDate, count FROM sponsorEvents WHERE sponsorId = ? ORDER BY eventDate, eventType",
      [sponsorId]
    )) as any;
    return r;
  }
  function at(iso: string) {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(iso));
  }

  beforeAll(async () => {
    delete process.env.VITEST;
    process.env.NODE_ENV = "development";
    process.env.DATABASE_URL = url!;
    conn = await mysql.createConnection(url!);
  });

  beforeEach(async () => {
    const [res] = await conn.execute(
      "INSERT INTO sponsors (name, mediaUrl) VALUES ('Fuso Teste', 'https://exemplo.invalid/x.png')"
    );
    sponsorId = (res as mysql.ResultSetHeader).insertId;
    created.push(sponsorId);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  afterAll(async () => {
    if (created.length) {
      const marks = created.map(() => "?").join(",");
      await conn.execute(`DELETE FROM sponsorEvents WHERE sponsorId IN (${marks})`, created);
      await conn.execute(`DELETE FROM sponsors WHERE id IN (${marks})`, created);
    }
    await conn.end();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("P3-002: impressão e clique às 22h30 de Brasília (01h30 UTC do dia seguinte) contam no dia de Brasília", async () => {
    at("2026-12-07T01:30:00Z"); // 06/12, 22h30 em Brasília
    await recordSponsorEvent(sponsorId, "impression");
    await recordSponsorEvent(sponsorId, "impression");
    await recordSponsorEvent(sponsorId, "click");
    expect(await days()).toEqual([
      { eventType: "impression", eventDate: "2026-12-06", count: 2 },
      { eventType: "click", eventDate: "2026-12-06", count: 1 },
    ]);
    // A meta diária confere o mesmo dia de Brasília.
    expect(await getTodayImpressions(sponsorId)).toBe(2);
  });

  it("P3-002: os dois lados da meia-noite de Brasília (23h59 e 00h01) caem em dias diferentes", async () => {
    at("2026-12-07T02:59:00Z"); // 06/12, 23h59 em Brasília (já 07/12 em UTC)
    await recordSponsorEvent(sponsorId, "impression");
    expect(await getTodayImpressions(sponsorId)).toBe(1);
    at("2026-12-07T03:01:00Z"); // 07/12, 00h01 em Brasília
    await recordSponsorEvent(sponsorId, "impression");
    await recordSponsorEvent(sponsorId, "impression");
    // O dia novo começa do zero: a impressão das 23h59 ficou no dia 06.
    expect(await getTodayImpressions(sponsorId)).toBe(2);
    expect(await days()).toEqual([
      { eventType: "impression", eventDate: "2026-12-06", count: 1 },
      { eventType: "impression", eventDate: "2026-12-07", count: 2 },
    ]);
  });

  it("P3-002: a meia-noite UTC (21h de Brasília) não divide o dia de Brasília", async () => {
    at("2026-12-06T23:59:00Z"); // 06/12, 20h59 em Brasília
    await recordSponsorEvent(sponsorId, "impression");
    at("2026-12-07T00:01:00Z"); // 06/12, 21h01 em Brasília (já 07/12 em UTC)
    await recordSponsorEvent(sponsorId, "impression");
    expect(await getTodayImpressions(sponsorId)).toBe(2);
    expect(await days()).toEqual([
      { eventType: "impression", eventDate: "2026-12-06", count: 2 },
    ]);
  });
});
