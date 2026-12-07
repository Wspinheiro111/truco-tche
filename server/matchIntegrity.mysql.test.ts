/**
 * Auditoria geral (2026-12-07), P2-005 e P2-006: placar das partidas contra a máquina
 * (localAuth.saveMatch) e totais do histórico e do perfil, contra um MySQL de verdade.
 *
 * Roda só com MYSQL_IT_DATABASE_URL apontando para um MySQL local (127.0.0.1 ou
 * localhost); sem isso a suíte é pulada. Grava e apaga dados de teste.
 *
 *   NODE_EXTRA_CA_CERTS=/tmp/ca.pem MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco \
 *     pnpm vitest run server/matchIntegrity.mysql.test.ts
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import mysql from "mysql2/promise";
import { appRouter } from "./routers";
import type { TrpcContext } from "./_core/context";
import { getMatchHistoryWithTotals } from "./db";

const rawUrl = process.env.MYSQL_IT_DATABASE_URL;
const url =
  rawUrl && ["127.0.0.1", "localhost"].includes(new URL(rawUrl).hostname)
    ? rawUrl
    : undefined;
const TAG = `mi-test-${Date.now()}`;

describe.skipIf(!url)("partidas contra a máquina: placar e totais (MySQL real)", () => {
  let conn: mysql.Connection;
  let userId = 0;
  let otherId = 0;
  const savedEnv = {
    VITEST: process.env.VITEST,
    NODE_ENV: process.env.NODE_ENV,
    DATABASE_URL: process.env.DATABASE_URL,
  };

  const caller = () =>
    appRouter.createCaller({
      user: {
        id: userId, openId: TAG, name: "Placar Teste", role: "user", loginMethod: "local",
        createdAt: new Date(), updatedAt: new Date(), lastSignedIn: new Date(),
      },
      req: { protocol: "https", headers: {} },
      res: { clearCookie: () => {} },
    } as unknown as TrpcContext);

  async function stored() {
    const [r] = (await conn.query(
      "SELECT result, score, scorePlayer, scoreOpponent FROM matches WHERE userId = ? ORDER BY id",
      [userId]
    )) as any;
    return r as { result: string; score: string; scorePlayer: number | null; scoreOpponent: number | null }[];
  }

  beforeAll(async () => {
    delete process.env.VITEST;
    process.env.NODE_ENV = "development";
    process.env.DATABASE_URL = url!;
    conn = await mysql.createConnection(url!);
    const [a] = await conn.execute("INSERT INTO users (openId, name) VALUES (?, 'Placar Teste')", [TAG]);
    userId = (a as mysql.ResultSetHeader).insertId;
    const [b] = await conn.execute("INSERT INTO users (openId, name) VALUES (?, 'Rival Teste')", [`${TAG}-rival`]);
    otherId = (b as mysql.ResultSetHeader).insertId;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  beforeEach(async () => {
    await conn.execute("DELETE FROM matches WHERE userId IN (?, ?)", [userId, otherId]);
    await conn.execute("DELETE FROM onlineMatches WHERE player1Id = ? OR player2Id = ?", [userId, userId]);
  });

  afterAll(async () => {
    if (userId) {
      await conn.execute("DELETE FROM matches WHERE userId IN (?, ?)", [userId, otherId]);
      await conn.execute("DELETE FROM onlineMatches WHERE player1Id IN (?, ?) OR player2Id IN (?, ?)", [userId, otherId, userId, otherId]);
      await conn.execute("DELETE FROM users WHERE id IN (?, ?)", [userId, otherId]);
    }
    await conn.end();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  // ── P2-005 ──
  it("P2-005: vitória com placar em texto de derrota (sem números) é recusada e nada é gravado", async () => {
    await expect(caller().localAuth.saveMatch({ result: "win", score: "3×12" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await stored()).toEqual([]);
  });

  it("P2-005: texto que contradiz os números é recusado", async () => {
    await expect(caller().localAuth.saveMatch({ result: "win", score: "30×0", scorePlayer: 12, scoreOpponent: 3 })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await stored()).toEqual([]);
  });

  it("P2-005: só um número informado, completado pelo texto, não contorna a validação", async () => {
    // Antes: passava (a validação só olha quando os dois números vêm) e gravava 12 × 12 como vitória.
    await expect(caller().localAuth.saveMatch({ result: "win", score: "3x12", scorePlayer: 12 })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await stored()).toEqual([]);
  });

  it("P2-005: placar ilegível e sem números é recusado", async () => {
    await expect(caller().localAuth.saveMatch({ result: "win", score: "ganhei" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(caller().localAuth.saveMatch({ result: "win", score: "99×0" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await stored()).toEqual([]);
  });

  it("P2-005: o que o jogo envia hoje continua aceito (texto e números iguais; só texto)", async () => {
    await caller().localAuth.saveMatch({ result: "win", score: "12×3", scorePlayer: 12, scoreOpponent: 3, characterName: "Gauchão", characterAvatar: "🤠", durationSeconds: 300 });
    await caller().localAuth.saveMatch({ result: "lose", score: "5x12" });
    expect(await stored()).toEqual([
      { result: "win", score: "12×3", scorePlayer: 12, scoreOpponent: 3 },
      { result: "lose", score: "5x12", scorePlayer: 5, scoreOpponent: 12 },
    ]);
  });

  // ── P2-006 ──
  async function seedMany() {
    // 205 partidas: as 5 mais antigas são vitórias 12×0; das 200 mais novas, 145 vitórias (12×6) e 55 derrotas (4×12).
    const base = Date.UTC(2026, 0, 1, 12, 0, 0);
    const rows: unknown[][] = [];
    for (let i = 0; i < 205; i++) {
      const old = i < 5;
      const win = old || i < 5 + 145;
      rows.push([userId, win ? "win" : "lose", old ? "12×0" : win ? "12×6" : "4×12", old ? 12 : win ? 12 : 4, old ? 0 : win ? 6 : 12, new Date(base + i * 60_000)]);
    }
    await conn.query("INSERT INTO matches (userId, result, score, scorePlayer, scoreOpponent, playedAt) VALUES ?", [rows]);
  }

  it("P2-006: histórico 'all' com mais de 200 partidas mostra os totais de todas, e a lista segue com as 200 mais recentes", async () => {
    await seedMany();
    const h = await caller().localAuth.history({ period: "all" });
    expect(h.matches).toHaveLength(200);
    // 150 vitórias, 55 derrotas; média do jogador: (5×12 + 145×12 + 55×4) / 205 = 2020/205 = 9,85 → 10.
    // Média do adversário: (5×0 + 145×6 + 55×12) / 205 = 1530/205 = 7,46 → 7.
    expect(h.stats).toEqual({ wins: 150, losses: 55, total: 205, winRate: 73, avgScorePlayer: 10, avgScoreOpponent: 7 });
  });

  it("P2-006: perfil soma todas as partidas contra a máquina e todas as online, não só as últimas", async () => {
    await seedMany();
    // 120 partidas online: 70 vitórias (12×7 como jogador 1) e 50 derrotas (8×12 como jogador 2).
    const base = Date.UTC(2026, 1, 1, 12, 0, 0);
    const rows: unknown[][] = [];
    for (let i = 0; i < 120; i++) {
      const win = i < 70;
      rows.push(win
        ? [`T${i}`, userId, "Placar Teste", otherId, "Rival Teste", userId, 12, 7, "1v1", new Date(base + i * 60_000)]
        : [`T${i}`, otherId, "Rival Teste", userId, "Placar Teste", otherId, 12, 8, "1v1", new Date(base + i * 60_000)]);
    }
    await conn.query("INSERT INTO onlineMatches (roomCode, player1Id, player1Name, player2Id, player2Name, winnerId, scoreP1, scoreP2, mode, playedAt) VALUES ?", [rows]);
    const d = await caller().localAuth.profileDashboard();
    // Total 205 + 120 = 325; vitórias 150 + 70 = 220 → 68%.
    // Média do jogador: (2020 + 70×12 + 50×8) / 325 = 3260/325 = 10,03 → 10.
    // Média do adversário: (1530 + 70×7 + 50×12) / 325 = 2620/325 = 8,06 → 8.
    expect(d.stats).toEqual({ wins: 220, losses: 105, total: 325, winRate: 68, onlineMatches: 120, averageScore: 10, averageOpponentScore: 8 });
    expect(d.recentMatches).toHaveLength(25);
  });

  it("P2-006: sem partidas, os totais continuam zerados", async () => {
    const h = await caller().localAuth.history({ period: "all" });
    expect(h.stats).toEqual({ wins: 0, losses: 0, total: 0, winRate: 0, avgScorePlayer: null, avgScoreOpponent: null });
    const d = await caller().localAuth.profileDashboard();
    expect(d.stats).toEqual({ wins: 0, losses: 0, total: 0, winRate: 0, onlineMatches: 0, averageScore: null, averageOpponentScore: null });
  });

  // ── Parecer do GPT (07/12) ──
  it("P2-033-01: texto ilegível com os dois números é recusado e nada é gravado", async () => {
    // Antes: com os dois números, o texto ilegível passava e era gravado.
    await expect(caller().localAuth.saveMatch({ result: "win", score: "ganhei", scorePlayer: 12, scoreOpponent: 3 })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(caller().localAuth.saveMatch({ result: "win", score: "99×0", scorePlayer: 12, scoreOpponent: 3 })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await stored()).toEqual([]);
  });

  it("placares antigos sem números contam nas vitórias e derrotas, mas ficam fora das médias", async () => {
    await conn.query("INSERT INTO matches (userId, result, score, scorePlayer, scoreOpponent) VALUES ?", [[
      [userId, "win", "12×3", null, null],
      [userId, "lose", "5×12", null, null],
      [userId, "win", "12×6", 12, 6],
    ]]);
    const h = await caller().localAuth.history({ period: "all" });
    expect(h.matches).toHaveLength(3);
    expect(h.stats).toEqual({ wins: 2, losses: 1, total: 3, winRate: 67, avgScorePlayer: 12, avgScoreOpponent: 6 });
  });

  it("limites de período: virada do ano às 00h00 locais, lista e totais iguais em cada período", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2027, 0, 1, 0, 0, 30)); // 01/01/2027, sexta-feira, 00h00min30s
    await conn.query("INSERT INTO matches (userId, result, score, scorePlayer, scoreOpponent, playedAt) VALUES ?", [[
      [userId, "win", "12×1", 12, 1, new Date(2026, 11, 31, 23, 59, 30)], // ano, mês e dia anteriores; mesma semana
      [userId, "lose", "2×12", 2, 12, new Date(2027, 0, 1, 0, 0, 10)],
    ]]);
    const expected: Record<string, number> = { day: 1, week: 2, month: 1, year: 1, all: 2 };
    for (const period of ["day", "week", "month", "year", "all"] as const) {
      const h = await caller().localAuth.history({ period });
      expect([period, h.matches.length]).toEqual([period, expected[period]]);
      expect([period, h.stats.total]).toEqual([period, expected[period]]);
    }
  });

  it("P3-033-02: lista e totais saem do mesmo início de período", async () => {
    await conn.query("INSERT INTO matches (userId, result, score, scorePlayer, scoreOpponent, playedAt) VALUES ?", [[
      [userId, "win", "12×1", 12, 1, new Date(2026, 11, 31, 23, 59, 30)],
      [userId, "lose", "2×12", 2, 12, new Date(2027, 0, 1, 0, 0, 10)],
    ]]);
    // Um instante antes e um depois da meia-noite: o mesmo "agora" vale para as duas consultas.
    for (const now of [new Date(2026, 11, 31, 23, 59, 59, 999), new Date(2027, 0, 1, 0, 0, 0, 1)]) {
      const r = await getMatchHistoryWithTotals(userId, "day", now);
      expect(r.since?.getDate()).toBe(now.getDate());
      expect(r.matches.length).toBe(r.totals.wins + r.totals.losses);
    }
  });

  it("isolamento entre usuários: partidas de outro jogador não entram nos totais", async () => {
    await conn.query("INSERT INTO matches (userId, result, score, scorePlayer, scoreOpponent) VALUES ?", [[
      [otherId, "win", "12×0", 12, 0],
      [otherId, "win", "12×0", 12, 0],
      [userId, "lose", "3×12", 3, 12],
    ]]);
    await conn.query("INSERT INTO onlineMatches (roomCode, player1Id, player1Name, player2Id, player2Name, winnerId, scoreP1, scoreP2, mode) VALUES ?", [[
      ["ISO1", otherId, "Rival Teste", otherId, "Rival Teste", otherId, 12, 0, "1v1"],
    ]]);
    const h = await caller().localAuth.history({ period: "all" });
    expect(h.stats).toEqual({ wins: 0, losses: 1, total: 1, winRate: 0, avgScorePlayer: 3, avgScoreOpponent: 12 });
    const d = await caller().localAuth.profileDashboard();
    expect(d.stats).toMatchObject({ wins: 0, losses: 1, total: 1, onlineMatches: 0 });
  });
});
