/**
 * Auditoria geral (2026-12-07), P3-002: o dia das métricas de patrocinador segue o
 * horário de Brasília, o mesmo da vigência das campanhas (sponsorRules.brToday).
 *
 * Roda só com MYSQL_IT_DATABASE_URL apontando para um MySQL local (127.0.0.1 ou
 * localhost); sem isso a suíte é pulada. Grava e apaga dados de teste.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import mysql from "mysql2/promise";
import { getTodayImpressions, recordSponsorEvent } from "./db";

const rawUrl = process.env.MYSQL_IT_DATABASE_URL;
const url =
  rawUrl && ["127.0.0.1", "localhost"].includes(new URL(rawUrl).hostname)
    ? rawUrl
    : undefined;

describe.skipIf(!url)("métricas de patrocinador no dia de Brasília (MySQL real)", () => {
  let conn: mysql.Connection;
  let sponsorId = 0;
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

  beforeAll(async () => {
    delete process.env.VITEST;
    process.env.NODE_ENV = "development";
    process.env.DATABASE_URL = url!;
    conn = await mysql.createConnection(url!);
    const [res] = await conn.execute(
      "INSERT INTO sponsors (name, mediaUrl) VALUES ('Fuso Teste', 'https://exemplo.invalid/x.png')"
    );
    sponsorId = (res as mysql.ResultSetHeader).insertId;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  afterAll(async () => {
    if (sponsorId) {
      await conn.execute("DELETE FROM sponsorEvents WHERE sponsorId = ?", [sponsorId]);
      await conn.execute("DELETE FROM sponsors WHERE id = ?", [sponsorId]);
    }
    await conn.end();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("P3-002: impressão e clique às 22h30 de Brasília (01h30 UTC do dia seguinte) contam no dia de Brasília", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-07T01:30:00Z")); // 06/12, 22h30 em Brasília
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

  it("P3-002: à meia-noite e meia de Brasília já é o dia novo", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-07T03:30:00Z")); // 07/12, 00h30 em Brasília
    await recordSponsorEvent(sponsorId, "impression");
    expect(await getTodayImpressions(sponsorId)).toBe(1);
    const rows = await days();
    expect(rows.find((r: any) => r.eventDate === "2026-12-07")).toMatchObject({ eventType: "impression", count: 1 });
  });
});
