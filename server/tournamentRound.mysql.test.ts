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
import { recordAiRound, AiRoundError, startBracketAtomic, updateTournamentProgress } from "./tournamentDb";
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

  // ── Rodada 5 (P2-12-R4-02): criação de chave atômica e serializada por conta ──
  const bracketCaller = () =>
    appRouter.createCaller({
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
    } as unknown as TrpcContext);
  const twoPlayers = (a: string, b: string) => [
    { id: 0, name: a, avatar: "🤠", seed: 0 },
    { id: 1, name: b, avatar: "🌄", seed: 1 },
  ];
  async function bracketsWith(requestId: string) {
    const [r] = (await conn.query(
      "SELECT id, status FROM tournaments WHERE userId = ? AND type = 'bracket' AND bracketData LIKE ?",
      [userId, `%"requestId":"${requestId}"%`]
    )) as any;
    return r as { id: number; status: string }[];
  }
  async function activeIds() {
    const [r] = (await conn.query(
      "SELECT id FROM tournaments WHERE userId = ? AND status = 'active' ORDER BY id",
      [userId]
    )) as any;
    return (r as any[]).map(x => x.id);
  }

  it("startBracket: o mesmo requestId em duas conexões ao mesmo tempo cria uma chave só, com um ID e um torneio ativo", async () => {
    const input = { name: "Torneio Gaúcho", players: twoPlayers("Gil", "Hugo"), requestId: "req-concorrente-1" };
    const [a, b] = await Promise.all([
      bracketCaller().tournament.startBracket(input),
      bracketCaller().tournament.startBracket(input),
    ]);
    expect(a.tournamentId).toBe(b.tournamentId);
    expect([a.duplicate, b.duplicate].sort()).toEqual([false, true]);
    const rows = await bracketsWith("req-concorrente-1");
    expect(rows).toHaveLength(1);
    expect(await activeIds()).toEqual([a.tournamentId]);
  });

  it("startBracket: X, depois Y, depois um reenvio atrasado de X devolve o ID original de X e mantém Y ativa", async () => {
    const caller = bracketCaller();
    const x = await caller.tournament.startBracket({ name: "Torneio Gaúcho", players: twoPlayers("Ivo", "Jair"), requestId: "req-x-atrasado" });
    const y = await caller.tournament.startBracket({ name: "Torneio Gaúcho", players: twoPlayers("Kika", "Lia"), requestId: "req-y-substituta" });
    const [[{ n: before }]] = (await conn.query("SELECT COUNT(*) AS n FROM tournaments WHERE userId = ?", [userId])) as any;
    const xAgain = await caller.tournament.startBracket({ name: "Torneio Gaúcho", players: twoPlayers("Ivo", "Jair"), requestId: "req-x-atrasado" });
    const [[{ n: after }]] = (await conn.query("SELECT COUNT(*) AS n FROM tournaments WHERE userId = ?", [userId])) as any;
    expect(xAgain.duplicate).toBe(true);
    expect(xAgain.tournamentId).toBe(x.tournamentId);
    expect(xAgain.tournament.status).toBe("abandoned");
    expect(Number(after)).toBe(Number(before));
    expect(await activeIds()).toEqual([y.tournamentId]);
  });

  it("startBracket: falha entre o abandono e a inserção desfaz tudo e o torneio anterior continua ativo", async () => {
    const caller = bracketCaller();
    const prev = await caller.tournament.startBracket({ name: "Torneio Gaúcho", players: twoPlayers("Mano", "Nina"), requestId: "req-anterior-ok" });
    const [[{ n: before }]] = (await conn.query("SELECT COUNT(*) AS n FROM tournaments WHERE userId = ?", [userId])) as any;
    await expect(
      startBracketAtomic(
        userId,
        {
          values: { name: "Falha", type: "bracket", status: "active", totalRounds: 1, currentRound: 0, wins: 0, losses: 0, prizeCoins: 100 },
          bracketData: { players: twoPlayers("Otto", "Pia"), rounds: [], currentRoundIdx: 0, requestId: "req-falha-meio" },
        },
        { afterAbandon: () => { throw new Error("falha simulada entre o abandono e a inserção"); } }
      )
    ).rejects.toThrow("falha simulada");
    const [[{ n: after }]] = (await conn.query("SELECT COUNT(*) AS n FROM tournaments WHERE userId = ?", [userId])) as any;
    expect(Number(after)).toBe(Number(before));
    expect(await activeIds()).toEqual([prev.tournamentId]);
    expect(await bracketsWith("req-falha-meio")).toHaveLength(0);
  });

  // ── Rodada 7 (P2-12-R6-01): ordem das criações garantida no servidor ──
  it("startBracket: uma criação mais antiga do mesmo aparelho que chega depois da mais nova é recusada e não abandona a nova", async () => {
    const caller = bracketCaller();
    const dev = "dev-aparelho-ordem-1";
    // Y (tentativa 2) é gravada primeiro; X (tentativa 1) chega depois, como um envio cuja
    // resposta se perdeu e que o servidor só processou mais tarde.
    const y = await caller.tournament.startBracket({ name: "Torneio Gaúcho", players: twoPlayers("Yago", "Yara"), requestId: "req-ordem-y", clientId: dev, clientSeq: 2 });
    const [[{ n: before }]] = (await conn.query("SELECT COUNT(*) AS n FROM tournaments WHERE userId = ?", [userId])) as any;
    await expect(
      caller.tournament.startBracket({ name: "Torneio Gaúcho", players: twoPlayers("Xavi", "Ximena"), requestId: "req-ordem-x", clientId: dev, clientSeq: 1 })
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const [[{ n: after }]] = (await conn.query("SELECT COUNT(*) AS n FROM tournaments WHERE userId = ?", [userId])) as any;
    expect(Number(after)).toBe(Number(before));
    expect(await bracketsWith("req-ordem-x")).toHaveLength(0);
    expect(await activeIds()).toEqual([y.tournamentId]);
    // Idempotência preservada: reenviar Y devolve Y.
    const yAgain = await caller.tournament.startBracket({ name: "Torneio Gaúcho", players: twoPlayers("Yago", "Yara"), requestId: "req-ordem-y", clientId: dev, clientSeq: 2 });
    expect(yAgain).toMatchObject({ tournamentId: y.tournamentId, duplicate: true });
    // Nova tentativa do jogador (número maior) com a identidade de X: cria X agora.
    const xRetry = await caller.tournament.startBracket({ name: "Torneio Gaúcho", players: twoPlayers("Xavi", "Ximena"), requestId: "req-ordem-x", clientId: dev, clientSeq: 3 });
    expect(xRetry.duplicate).toBe(false);
    expect(await activeIds()).toEqual([xRetry.tournamentId]);
    // O envio antigo de X que ainda chegasse agora é reconhecido pela identidade (duplicate).
    const xLate = await caller.tournament.startBracket({ name: "Torneio Gaúcho", players: twoPlayers("Xavi", "Ximena"), requestId: "req-ordem-x", clientId: dev, clientSeq: 1 });
    expect(xLate).toMatchObject({ tournamentId: xRetry.tournamentId, duplicate: true });
    expect(await bracketsWith("req-ordem-x")).toHaveLength(1);
  });

  // ── Rodada 8 (P2-12-R7-01): o reenvio idempotente registra a sequência mais recente ──
  it("startBracket: reenvio de X com sequência nova registra a sequência; um Y intermediário atrasado é recusado e X continua ativa", async () => {
    const caller = bracketCaller();
    const dev = "dev-aparelho-r7-01";
    // 1. X com sequência 1 é gravada (a resposta se perde).
    const x = await caller.tournament.startBracket({ name: "Torneio Gaúcho", players: twoPlayers("Quim", "Quela"), requestId: "req-r7-x", clientId: dev, clientSeq: 1 });
    // 2. Y com sequência 2 fica no caminho. 3. O reenvio de X chega com sequência 3.
    const xAgain = await caller.tournament.startBracket({ name: "Torneio Gaúcho", players: twoPlayers("Quim", "Quela"), requestId: "req-r7-x", clientId: dev, clientSeq: 3 });
    expect(xAgain).toMatchObject({ tournamentId: x.tournamentId, duplicate: true });
    expect(xAgain.bracketData.clientSeq).toBe(3);
    const [[row]] = (await conn.query("SELECT bracketData FROM tournaments WHERE id = ?", [x.tournamentId])) as any;
    expect(JSON.parse(row.bracketData).clientSeq).toBe(3);
    // 4. Y chega: é mais antigo que a sequência registrada e é recusado sem abandonar X.
    await expect(
      caller.tournament.startBracket({ name: "Torneio Gaúcho", players: twoPlayers("Rui", "Rita"), requestId: "req-r7-y", clientId: dev, clientSeq: 2 })
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await activeIds()).toEqual([x.tournamentId]);
    expect(await bracketsWith("req-r7-y")).toHaveLength(0);
    // Um reenvio com sequência menor não rebaixa a sequência registrada.
    await caller.tournament.startBracket({ name: "Torneio Gaúcho", players: twoPlayers("Quim", "Quela"), requestId: "req-r7-x", clientId: dev, clientSeq: 1 });
    const [[row2]] = (await conn.query("SELECT bracketData FROM tournaments WHERE id = ?", [x.tournamentId])) as any;
    expect(JSON.parse(row2.bracketData).clientSeq).toBe(3);
  });

  it("atualização das rodadas da chave não sobrescreve a identidade nem a sequência registrada", async () => {
    const caller = bracketCaller();
    const dev = "dev-aparelho-r7-02";
    const x = await caller.tournament.startBracket({ name: "Torneio Gaúcho", players: twoPlayers("Sara", "Teo"), requestId: "req-r7-rodada", clientId: dev, clientSeq: 1 });
    // O cliente/rota lê a chave com sequência 1 e, enquanto isso, um reenvio registra 5.
    const stale = { ...x.bracketData };
    await caller.tournament.startBracket({ name: "Torneio Gaúcho", players: twoPlayers("Sara", "Teo"), requestId: "req-r7-rodada", clientId: dev, clientSeq: 5 });
    // A atualização da rodada grava os dados lidos antes (sequência 1, ou sem identidade).
    await updateTournamentProgress(x.tournamentId, { currentRound: 0, bracketData: { ...stale, currentRoundIdx: 0 } });
    await updateTournamentProgress(x.tournamentId, { bracketData: { players: stale.players, rounds: stale.rounds, currentRoundIdx: 0 } });
    const [[row]] = (await conn.query("SELECT bracketData FROM tournaments WHERE id = ?", [x.tournamentId])) as any;
    const data = JSON.parse(row.bracketData);
    expect(data).toMatchObject({ requestId: "req-r7-rodada", clientId: dev, clientSeq: 5 });
    // E pelo caminho real: o resultado de uma partida da chave preserva a sequência.
    await caller.tournament.recordMatchResult({
      tournamentId: x.tournamentId, roundIndex: 0, matchIndex: 0, result: "win", score: "12×3",
      winnerPlayer: stale.players[0],
    } as any);
    const [[row3]] = (await conn.query("SELECT bracketData FROM tournaments WHERE id = ?", [x.tournamentId])) as any;
    expect(JSON.parse(row3.bracketData)).toMatchObject({ requestId: "req-r7-rodada", clientId: dev, clientSeq: 5 });
    expect(JSON.parse(row3.bracketData).rounds[0].matches[0].winner.name).toBe("Sara");
  });

  // ── Achado do Codex sobre 98a7ec3: Piquetes e chave na mesma ordem do aparelho ──
  it("startAI e startBracket: uma criação de chave mais antiga que chega depois do Piquetes é recusada e não o abandona", async () => {
    const caller = bracketCaller();
    const dev = "dev-aparelho-r8-ai1";
    const ai = await caller.tournament.startAI({ name: "Torneio dos Piquetes", opponentIds: ["a", "b"], prizeCoins: 200, clientId: dev, clientSeq: 5 });
    await expect(
      caller.tournament.startBracket({ name: "Torneio Gaúcho", players: twoPlayers("Nina", "Nico"), requestId: "req-r8-nina", clientId: dev, clientSeq: 4 })
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await activeIds()).toEqual([ai.tournamentId]);
    expect(await bracketsWith("req-r8-nina")).toHaveLength(0);
    // Uma chave mais nova do mesmo aparelho cria normalmente (é a ação mais recente).
    const b = await caller.tournament.startBracket({ name: "Torneio Gaúcho", players: twoPlayers("Nina", "Nico"), requestId: "req-r8-nina", clientId: dev, clientSeq: 6 });
    expect(await activeIds()).toEqual([b.tournamentId]);
  });

  it("startAI: um Piquetes mais antigo que chega depois de uma chave mais nova do mesmo aparelho é recusado e não a abandona", async () => {
    const caller = bracketCaller();
    const dev = "dev-aparelho-r8-ai2";
    const b = await caller.tournament.startBracket({ name: "Torneio Gaúcho", players: twoPlayers("Olga", "Otto"), requestId: "req-r8-olga", clientId: dev, clientSeq: 8 });
    const [[{ n: before }]] = (await conn.query("SELECT COUNT(*) AS n FROM tournaments WHERE userId = ?", [userId])) as any;
    await expect(
      caller.tournament.startAI({ name: "Torneio dos Piquetes", opponentIds: ["a", "b"], prizeCoins: 200, clientId: dev, clientSeq: 7 })
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const [[{ n: after }]] = (await conn.query("SELECT COUNT(*) AS n FROM tournaments WHERE userId = ?", [userId])) as any;
    expect(Number(after)).toBe(Number(before));
    expect(await activeIds()).toEqual([b.tournamentId]);
    // Sem aparelho informado, o startAI continua como antes: abandona o ativo e cria.
    const ai = await caller.tournament.startAI({ name: "Torneio dos Piquetes", opponentIds: ["a", "b"], prizeCoins: 200 });
    expect(await activeIds()).toEqual([ai.tournamentId]);
  });

  it("startBracket: a ordem vale por aparelho; outro aparelho da mesma conta não é recusado pela numeração do primeiro", async () => {
    const caller = bracketCaller();
    await caller.tournament.startBracket({ name: "Torneio Gaúcho", players: twoPlayers("Ana", "Bia"), requestId: "req-dev-a-9", clientId: "dev-aparelho-a", clientSeq: 9 });
    const other = await caller.tournament.startBracket({ name: "Torneio Gaúcho", players: twoPlayers("Caio", "Dani"), requestId: "req-dev-b-1", clientId: "dev-aparelho-b", clientSeq: 1 });
    expect(other.duplicate).toBe(false);
    expect(await activeIds()).toEqual([other.tournamentId]);
  });
});
