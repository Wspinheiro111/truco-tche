/**
 * Prêmio da chave local, do servidor ao saldo do aparelho (decisão do Will, 07/12/2026:
 * "Creditar uma vez só, com reenvio"). O envio real do cliente (sendBracketResult, em
 * client/public/game-runtime.js) fala com o roteador real gravando num MySQL de verdade.
 * Só a rede e o localStorage são simulados: a rede "perde" respostas depois de o servidor
 * já ter gravado, que é o caso em que o reenvio poderia pagar ou contar duas vezes.
 *
 * Roda só com MYSQL_IT_DATABASE_URL apontando para um MySQL local; sem isso é pulado.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import mysql from "mysql2/promise";
import { appRouter } from "./routers";
import type { TrpcContext } from "./_core/context";

const rawUrl = process.env.MYSQL_IT_DATABASE_URL;
const url =
  rawUrl && ["127.0.0.1", "localhost"].includes(new URL(rawUrl).hostname)
    ? rawUrl
    : undefined;
const TAG = `bp-test-${Date.now()}`;
const runtime = readFileSync(path.resolve(__dirname, "../client/public/game-runtime.js"), "utf8");
const cut = (from: string, to: string) => {
  const s = runtime.indexOf(from);
  return runtime.slice(s, runtime.indexOf(to, s));
};

describe.skipIf(!url)("prêmio da chave: servidor real + envio real do cliente", () => {
  let conn: mysql.Connection;
  let userId = 0;
  const savedEnv = {
    VITEST: process.env.VITEST,
    NODE_ENV: process.env.NODE_ENV,
    DATABASE_URL: process.env.DATABASE_URL,
  };
  const caller = () =>
    appRouter.createCaller({
      user: {
        id: userId, openId: TAG, name: "Prêmio Teste", role: "user", loginMethod: "local",
        createdAt: new Date(), updatedAt: new Date(), lastSignedIn: new Date(),
      },
      req: { protocol: "https", headers: {} },
      res: { clearCookie: () => {} },
    } as unknown as TrpcContext);

  // Aparelho: o código do cliente num contexto isolado. `loseReply` decide, a cada envio,
  // se a resposta do servidor (já gravada) se perde na rede.
  function device(loseReply: (n: number) => boolean) {
    const store = new Map<string, string>();
    let sent = 0;
    const ctx: Record<string, any> = {
      TT_P: { coins: 0, tourneyPrizesPaid: [] as string[] },
      localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } },
      toast: () => {},
      console: { warn: () => {}, log: () => {} },
      setTimeout: (fn: () => void) => { fn(); return 0; },
      TOURNEY_UNSYNCED: new Set(),
      currentLocalUserId: () => userId,
      trpcMutation: async (name: string, payload: any) => {
        expect(name).toBe("tournament.recordMatchResult");
        const res = await caller().tournament.recordMatchResult(payload);
        if (loseReply(++sent)) throw new TypeError("Failed to fetch"); // gravou, mas a resposta se perdeu
        return JSON.parse(JSON.stringify(res));
      },
    };
    vm.createContext(ctx);
    vm.runInContext(
      `${cut("const TRANSIENT_TRPC_CODES", "function enqueueTourneyFlush")}
       ${cut("const TOURNEY_PRIZES_KEY", "// Quando a conta muda (login)")}
       globalThis.send = sendBracketResult;`,
      ctx
    );
    return { ctx, sentCount: () => sent };
  }

  // Joga a chave inteira como o aparelho joga: o jogador (id 0) vence até `humanWinsUntil`
  // rodadas e perde a seguinte; nas partidas sem ele, o aparelho joga pelo p2 e vence.
  async function playOut(tid: number, humanWinsUntil: number, dev: ReturnType<typeof device>) {
    for (let guard = 0; guard < 40; guard++) {
      const [[t]] = (await conn.query("SELECT status, bracketData FROM tournaments WHERE id = ?", [tid])) as any;
      if (t.status === "completed") return;
      const bd = JSON.parse(t.bracketData);
      const ri = bd.currentRoundIdx;
      const round = bd.rounds[ri];
      for (let mi = 0; mi < round.matches.length; mi++) {
        const m = round.matches[mi];
        if (m.winner) continue;
        const humanIn = m.p1.id === 0 || m.p2.id === 0;
        const side = m.p1.id === 0 ? m.p1 : m.p2;
        const winner = humanIn ? (ri < humanWinsUntil ? side : (m.p1.id === 0 ? m.p2 : m.p1)) : m.p2;
        const win = winner.id === side.id;
        const res = await dev.ctx.send({ ownerId: userId, dbId: tid }, {
          tournamentId: tid, result: win ? "win" : "lose", score: win ? "12×4" : "4×12",
          scorePlayer: win ? 12 : 4, scoreOpponent: win ? 4 : 12, roundIndex: ri, matchIndex: mi,
          winnerPlayer: { id: winner.id, name: winner.name, avatar: winner.avatar, seed: winner.seed },
        }, () => 0);
        expect(res).not.toBeNull();
      }
    }
    throw new Error("a chave não terminou");
  }
  const players = (n: number) => Array.from({ length: n }, (_, i) => ({ id: i, name: i === 0 ? "Eu" : `J${i}`, avatar: "🌄", seed: i }));
  const row = async (tid: number) => ((await conn.query("SELECT status, wins, coinsAwarded FROM tournaments WHERE id = ?", [tid])) as any)[0][0];

  beforeAll(async () => {
    delete process.env.VITEST;
    process.env.NODE_ENV = "development";
    process.env.DATABASE_URL = url!;
    conn = await mysql.createConnection(url!);
    const [r] = await conn.execute("INSERT INTO users (openId, name) VALUES (?, 'Prêmio Teste')", [TAG]);
    userId = (r as mysql.ResultSetHeader).insertId;
  });

  afterAll(async () => {
    if (userId) {
      await conn.execute("DELETE FROM tournamentMatches WHERE userId = ?", [userId]);
      await conn.execute("DELETE FROM tournaments WHERE userId = ?", [userId]);
      await conn.execute("DELETE FROM users WHERE id = ?", [userId]);
    }
    await conn.end();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("campeão com todas as respostas perdidas uma vez: servidor conta certo e o saldo recebe o prêmio uma vez", async () => {
    const { tournamentId: tid } = await caller().tournament.startBracket({ name: "Chave", players: players(8) });
    const dev = device(n => n % 2 === 1); // toda primeira resposta de cada partida se perde
    await playOut(tid, Infinity, dev);
    expect(await row(tid)).toMatchObject({ status: "completed", wins: 3, coinsAwarded: 400 });
    expect(dev.ctx.TT_P.coins).toBe(400);
    expect(dev.ctx.TT_P.tourneyPrizesPaid).toEqual([`${userId}:bracket-db-${tid}`]);
    expect(dev.sentCount()).toBe(14); // 7 partidas, cada uma enviada duas vezes
  });

  it("a final reenviada de novo depois de paga (outra aba, nova tentativa) não paga outra vez", async () => {
    const { tournamentId: tid } = await caller().tournament.startBracket({ name: "Chave", players: players(4) });
    const dev = device(() => false);
    await playOut(tid, Infinity, dev);
    expect(dev.ctx.TT_P.coins).toBe(200);
    const [[t]] = (await conn.query("SELECT bracketData FROM tournaments WHERE id = ?", [tid])) as any;
    const fin = JSON.parse(t.bracketData).rounds[1].matches[0];
    for (let i = 0; i < 3; i++) {
      const res = await dev.ctx.send({ ownerId: userId, dbId: tid }, {
        tournamentId: tid, result: "win", score: fin.score, scorePlayer: 12, scoreOpponent: 4,
        roundIndex: 1, matchIndex: 0, winnerPlayer: fin.winner,
      }, () => 0);
      expect(res).toMatchObject({ status: "completed", coinsAwarded: 200, duplicate: true });
    }
    expect(dev.ctx.TT_P.coins).toBe(200);
    expect(await row(tid)).toMatchObject({ wins: 2, coinsAwarded: 200 });
  });

  it("jogador eliminado na semifinal: recebe só a parte das vitórias dele, uma vez", async () => {
    const { tournamentId: tid } = await caller().tournament.startBracket({ name: "Chave", players: players(8) });
    const dev = device(n => n === 7); // uma resposta perdida no meio
    await playOut(tid, 1, dev);
    // 8 jogadores, prêmio 400, 3 rodadas; o jogador venceu 1 partida: floor(400 × 1 / 3) = 133.
    expect(await row(tid)).toMatchObject({ status: "completed", wins: 1, coinsAwarded: 133 });
    expect(dev.ctx.TT_P.coins).toBe(133);
  });
});
