/**
 * Teste de integração da gravação de rodada do Torneio dos Piquetes contra um MySQL de
 * verdade, inclusive com dois envios simultâneos em conexões diferentes do pool.
 * Roda só com MYSQL_IT_DATABASE_URL apontando para um MySQL local (127.0.0.1 ou
 * localhost); sem isso a suíte é pulada. Grava e apaga dados de teste.
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco \
 *     pnpm vitest run server/tournamentRound.mysql.test.ts
 *
 * (O pool do projeto usa SSL; com o MySQL do Docker, passe também NODE_EXTRA_CA_CERTS.)
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import mysql from "mysql2/promise";
import { recordAiRound, AiRoundError } from "./tournamentDb";
import { appRouter } from "./routers";
import type { TrpcContext } from "./_core/context";

const rawUrl = process.env.MYSQL_IT_DATABASE_URL;
const url =
  rawUrl && ["127.0.0.1", "localhost"].includes(new URL(rawUrl).hostname)
    ? rawUrl
    : undefined;
const TAG = `tr-test-${Date.now()}`;

describe.skipIf(!url)("recordAiRound (MySQL real)", () => {
  let conn: mysql.Connection;
  let userId = 0;
  const savedEnv = {
    VITEST: process.env.VITEST,
    NODE_ENV: process.env.NODE_ENV,
    DATABASE_URL: process.env.DATABASE_URL,
  };

  async function newTournament(totalRounds: number, prizeCoins: number) {
    const [res] = await conn.execute(
      "INSERT INTO tournaments (userId, name, type, status, totalRounds, currentRound, wins, losses, prizeCoins) VALUES (?, 'Teste', 'ai', 'active', ?, 0, 0, 0, ?)",
      [userId, totalRounds, prizeCoins]
    );
    return (res as mysql.ResultSetHeader).insertId;
  }
  const round = (
    roundIndex: number,
    result: "win" | "lose" = "win",
    score = "12×3"
  ) => ({ roundIndex, result, score, scorePlayer: 12, scoreOpponent: 3 });
  async function rows(tid: number) {
    const [[t]] = (await conn.query(
      "SELECT status, currentRound, wins, coinsAwarded FROM tournaments WHERE id = ?",
      [tid]
    )) as any;
    const [m] = (await conn.query(
      "SELECT roundIndex FROM tournamentMatches WHERE tournamentId = ? ORDER BY roundIndex",
      [tid]
    )) as any;
    return { t, rounds: (m as any[]).map(r => r.roundIndex) };
  }

  beforeAll(async () => {
    // getDb() se desliga dentro do vitest para proteger o banco gerenciado; aqui ele é
    // ligado de propósito contra o MySQL local indicado acima.
    delete process.env.VITEST;
    process.env.NODE_ENV = "development";
    process.env.DATABASE_URL = url!;
    conn = await mysql.createConnection(url!);
    const [res] = await conn.execute(
      "INSERT INTO users (openId, name) VALUES (?, 'Torneio Teste')",
      [TAG]
    );
    userId = (res as mysql.ResultSetHeader).insertId;
  });

  afterAll(async () => {
    if (userId) {
      await conn.execute("DELETE FROM tournamentMatches WHERE userId = ?", [
        userId,
      ]);
      await conn.execute("DELETE FROM tournaments WHERE userId = ?", [userId]);
      await conn.execute("DELETE FROM users WHERE id = ?", [userId]);
    }
    await conn.end();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("dois envios simultâneos da final: uma partida, um avanço, um prêmio", async () => {
    const tid = await newTournament(2, 200);
    await recordAiRound(userId, tid, round(0));
    const [a, b] = await Promise.all([
      recordAiRound(userId, tid, round(1)),
      recordAiRound(userId, tid, round(1)),
    ]);
    expect([a.duplicate, b.duplicate].sort()).toEqual([false, true]);
    expect(a.status).toBe("completed");
    expect(b.status).toBe("completed");
    expect(a.coinsAwarded).toBe(200);
    expect(b.coinsAwarded).toBe(200);
    const r = await rows(tid);
    expect(r.rounds).toEqual([0, 1]);
    expect(r.t).toMatchObject({
      status: "completed",
      currentRound: 2,
      wins: 2,
      coinsAwarded: 200,
    });
  });

  it("reenvio depois (resposta perdida) é reconhecido sem gravar de novo", async () => {
    const tid = await newTournament(2, 200);
    await recordAiRound(userId, tid, round(0));
    await recordAiRound(userId, tid, round(1));
    const again = await recordAiRound(userId, tid, round(1));
    const again0 = await recordAiRound(userId, tid, round(0));
    expect(again).toMatchObject({
      duplicate: true,
      status: "completed",
      coinsAwarded: 200,
    });
    expect(again0.duplicate).toBe(true);
    expect((await rows(tid)).rounds).toEqual([0, 1]);
  });

  it("reenvio com placar diferente é conflito e não grava", async () => {
    const tid = await newTournament(3, 300);
    await recordAiRound(userId, tid, round(0, "win", "12×3"));
    await expect(
      recordAiRound(userId, tid, round(0, "lose", "5×12"))
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect((await rows(tid)).rounds).toEqual([0]);
  });

  it("rodada fora de ordem é conflito e não grava", async () => {
    const tid = await newTournament(3, 300);
    await expect(recordAiRound(userId, tid, round(1))).rejects.toBeInstanceOf(
      AiRoundError
    );
    expect((await rows(tid)).rounds).toEqual([]);
  });

  it("outro usuário não grava no torneio", async () => {
    const tid = await newTournament(2, 200);
    await expect(
      recordAiRound(userId + 999999, tid, round(0))
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("torneio abandonado recusa rodada nova", async () => {
    const tid = await newTournament(2, 200);
    await conn.execute(
      "UPDATE tournaments SET status = 'abandoned' WHERE id = ?",
      [tid]
    );
    await expect(recordAiRound(userId, tid, round(0))).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
  });
  it("startBracket: reenvio com a mesma identidade devolve a mesma chave; outra identidade com o mesmo nome cria outra", async () => {
    const ctx = {
      user: {
        id: userId,
        openId: TAG,
        name: "Torneio Teste",
        role: "user",
        loginMethod: "local",
        createdAt: new Date(),
        updatedAt: new Date(),
        lastSignedIn: new Date(),
      },
      req: { protocol: "https", headers: {} },
      res: { clearCookie: () => {} },
    } as unknown as TrpcContext;
    const caller = appRouter.createCaller(ctx);
    const players = (a: string, b: string) => [
      { id: 0, name: a, avatar: "🤠", seed: 0 },
      { id: 1, name: b, avatar: "🌄", seed: 1 },
    ];
    const first = await caller.tournament.startBracket({
      name: "Torneio Gaúcho",
      players: players("Ana", "Beto"),
      requestId: "req-aaaaaaaa",
    });
    const again = await caller.tournament.startBracket({
      name: "Torneio Gaúcho",
      players: players("Ana", "Beto"),
      requestId: "req-aaaaaaaa",
    });
    expect(first.duplicate).toBe(false);
    expect(again.duplicate).toBe(true);
    expect(again.tournamentId).toBe(first.tournamentId);
    const other = await caller.tournament.startBracket({
      name: "Torneio Gaúcho",
      players: players("Caio", "Duda"),
      requestId: "req-bbbbbbbb",
    });
    expect(other.duplicate).toBe(false);
    expect(other.tournamentId).not.toBe(first.tournamentId);
    const active = await caller.tournament.getActive();
    expect(active?.tournament.id).toBe(other.tournamentId);
    expect(active?.bracketData?.requestId).toBe("req-bbbbbbbb");
    const [rows] = (await conn.query(
      "SELECT COUNT(*) AS n FROM tournaments WHERE userId = ? AND type = 'bracket'",
      [userId]
    )) as any;
    expect(Number(rows[0].n)).toBe(2);
  });
});
