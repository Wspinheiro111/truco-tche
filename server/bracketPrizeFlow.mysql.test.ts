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

  // Aparelho: armazenamento e trava entre abas compartilhados pelas páginas (abas) dele.
  function makeDevice() {
    const store = new Map<string, string>();
    const chains = new Map<string, Promise<unknown>>();
    const locks = { request(name: string, cb: () => unknown) {
      const run = (chains.get(name) ?? Promise.resolve()).then(() => cb());
      chains.set(name, run.catch(() => {}));
      return run;
    } };
    return { store, locks };
  }
  // Página: o código real do cliente num contexto isolado. `loseReply` decide, a cada envio,
  // se a resposta do servidor (já gravada) se perde na rede.
  function page(dev: ReturnType<typeof makeDevice>, loseReply: (n: number) => boolean) {
    let sent = 0;
    const replies: Array<{ payload: any; res: any; lost: boolean }> = []; // R4-15: o que o servidor real respondeu
    const handlers: Record<string, Array<() => void>> = {};
    const saved = dev.store.get("truco_P5");
    const ctx: Record<string, any> = {
      TT_P: saved ? JSON.parse(saved) : { coins: 0, tourneyPrizesPaid: [] as string[] },
      BRACKET: { rounds: [], players: [], dbId: null },
      localStorage: { getItem: (k: string) => dev.store.get(k) ?? null, setItem: (k: string, v: string) => { dev.store.set(k, v); } },
      navigator: { locks: dev.locks },
      window: { addEventListener: (ev: string, fn: () => void) => { (handlers[ev] ??= []).push(fn); } },
      document: { getElementById: () => null },
      toast: () => {},
      console: { warn: () => {}, log: () => {} },
      setTimeout: (fn: () => void) => { Promise.resolve().then(fn); return 0; },
      TOURNEY_UNSYNCED: new Set(),
      renderTournament: () => {}, restoreTourneyForCurrentUser: () => {}, resumeTourneyQueuesForCurrentUser: () => {},
      currentLocalUserId: () => userId,
      trpcMutation: async (name: string, payload: any) => {
        expect(name).toBe("tournament.recordMatchResult");
        const res = await caller().tournament.recordMatchResult(payload);
        const lost = loseReply(++sent);
        replies.push({ payload: JSON.parse(JSON.stringify(payload)), res: JSON.parse(JSON.stringify(res)), lost });
        if (lost) throw new TypeError("Failed to fetch"); // gravou, mas a resposta se perdeu
        return JSON.parse(JSON.stringify(res));
      },
    };
    vm.createContext(ctx);
    vm.runInContext(
      `${cut("const TRANSIENT_TRPC_CODES", "function enqueueTourneyFlush")}
       ${cut("const TOURNEY_PRIZES_KEY", "// O torneio em memória pertence à conta que o criou.")}
       globalThis.api = { enqueueBracketResult, flushBracketQueue, validBracketResponse };`,
      ctx
    );
    // Dispara o evento e espera o envio que ele começou (a fila roda sob a trava: a chamada
    // seguinte só termina depois da anterior).
    const fire = async (ev: string) => { for (const fn of handlers[ev] ?? []) fn(); await ctx.api.flushBracketQueue(); await settle(); };
    return { ctx, api: ctx.api as any, fire, sentCount: () => sent, replies };
  }
  const settle = async () => { for (let i = 0; i < 300; i++) await new Promise(r => setImmediate(r)); };

  // Joga a chave inteira como o aparelho joga: o jogador (id 0) vence até `humanWinsUntil`
  // rodadas e perde a seguinte; nas partidas sem ele, o aparelho joga pelo p2 e vence.
  async function playOut(tid: number, humanWinsUntil: number, pg: ReturnType<typeof page>, stopBeforeFinal = false) {
    for (let guard = 0; guard < 40; guard++) {
      const [[t]] = (await conn.query("SELECT status, bracketData FROM tournaments WHERE id = ?", [tid])) as any;
      if (t.status === "completed") return;
      const bd = JSON.parse(t.bracketData);
      const ri = bd.currentRoundIdx;
      const round = bd.rounds[ri];
      if (stopBeforeFinal && round.matches.length === 1) return round.matches[0];
      for (let mi = 0; mi < round.matches.length; mi++) {
        const m = round.matches[mi];
        if (m.winner) continue;
        const humanIn = m.p1.id === 0 || m.p2.id === 0;
        const side = m.p1.id === 0 ? m.p1 : m.p2;
        const winner = humanIn ? (ri < humanWinsUntil ? side : (m.p1.id === 0 ? m.p2 : m.p1)) : m.p2;
        const win = winner.id === side.id;
        pg.api.enqueueBracketResult(userId, tid, {
          tournamentId: tid, result: win ? "win" : "lose", score: win ? "12×4" : "4×12",
          scorePlayer: win ? 12 : 4, scoreOpponent: win ? 4 : 12, roundIndex: ri, matchIndex: mi,
          winnerPlayer: { id: winner.id, name: winner.name, avatar: winner.avatar, seed: winner.seed },
        });
      }
      await pg.api.flushBracketQueue(); await settle();
    }
    throw new Error("a chave não terminou");
  }
  const players = (n: number) => Array.from({ length: n }, (_, i) => ({ id: i, name: i === 0 ? "Eu" : `J${i}`, avatar: "🌄", seed: i }));
  const state = async (tid: number) => ((await conn.query("SELECT bracketData FROM tournaments WHERE id = ?", [tid])) as any)[0][0];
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

  const queue = (dev: ReturnType<typeof makeDevice>) => JSON.parse(dev.store.get("truco_bracket_pending") ?? "[]");
  const coins = (dev: ReturnType<typeof makeDevice>) => JSON.parse(dev.store.get("truco_P5") ?? "{}").coins ?? 0;

  it("campeão com toda primeira resposta perdida: servidor conta certo e o saldo recebe o prêmio uma vez", async () => {
    const { tournamentId: tid } = await caller().tournament.startBracket({ name: "Chave", players: players(8) });
    const dev = makeDevice();
    const pg = page(dev, n => n % 2 === 1);
    await playOut(tid, Infinity, pg);
    expect(await row(tid)).toMatchObject({ status: "completed", wins: 3, coinsAwarded: 400 });
    expect(pg.ctx.TT_P.coins).toBe(400);
    expect(pg.ctx.TT_P.tourneyPrizesPaid).toEqual([`${userId}:bracket-db-${tid}`]);
    expect(pg.sentCount()).toBe(14); // 7 partidas, cada uma enviada duas vezes
    expect(queue(dev)).toEqual([]);
  });

  it("final gravada, todas as respostas perdidas e a página recarregada: a página nova paga uma vez", async () => {
    const { tournamentId: tid } = await caller().tournament.startBracket({ name: "Chave", players: players(4) });
    const dev = makeDevice();
    const p1 = page(dev, () => false);
    await playOut(tid, Infinity, p1, true);
    const lost = page(dev, () => true); // a mesma aba, agora sem nenhuma resposta
    const fin = (JSON.parse((await state(tid)).bracketData).rounds[1].matches[0]);
    lost.api.enqueueBracketResult(userId, tid, {
      tournamentId: tid, result: "win", score: "12×4", scorePlayer: 12, scoreOpponent: 4, roundIndex: 1, matchIndex: 0,
      winnerPlayer: { id: 0, name: fin.p1.id === 0 ? fin.p1.name : fin.p2.name, avatar: "🌄", seed: 0 },
    });
    await lost.api.flushBracketQueue(); await settle();
    expect(lost.sentCount()).toBe(6);
    expect(await row(tid)).toMatchObject({ status: "completed", wins: 2, coinsAwarded: 200 });
    expect(coins(dev)).toBe(0);
    expect(queue(dev)).toHaveLength(1);
    const p2 = page(dev, () => false); // recarregou
    await p2.fire("load");
    expect(p2.ctx.TT_P.coins).toBe(200);
    expect(coins(dev)).toBe(200);
    expect(queue(dev)).toEqual([]);
    expect(await row(tid)).toMatchObject({ wins: 2, coinsAwarded: 200 });
  });

  it("duas abas independentes reenviando a mesma final já gravada: o prêmio entra uma vez", async () => {
    const { tournamentId: tid } = await caller().tournament.startBracket({ name: "Chave", players: players(4) });
    const dev = makeDevice();
    const p1 = page(dev, () => false);
    await playOut(tid, Infinity, p1);
    expect(coins(dev)).toBe(200);
    const [[t]] = (await conn.query("SELECT bracketData FROM tournaments WHERE id = ?", [tid])) as any;
    const fin = JSON.parse(t.bracketData).rounds[1].matches[0];
    const a = page(dev, () => false);
    const b = page(dev, () => false);
    for (const tab of [a, b]) {
      tab.api.enqueueBracketResult(userId, tid, {
        tournamentId: tid, result: "win", score: fin.score, scorePlayer: 12, scoreOpponent: 4,
        roundIndex: 1, matchIndex: 0, winnerPlayer: fin.winner,
      });
    }
    await Promise.all([a.fire("load"), b.fire("load"), a.fire("online"), b.fire("online")]);
    expect(coins(dev)).toBe(200);
    expect(a.ctx.TT_P.coins).toBe(200);
    expect(b.ctx.TT_P.coins).toBe(200);
    expect(await row(tid)).toMatchObject({ wins: 2, coinsAwarded: 200 });
  });

  it("jogador eliminado na semifinal: recebe só a parte das vitórias dele, uma vez", async () => {
    const { tournamentId: tid } = await caller().tournament.startBracket({ name: "Chave", players: players(8) });
    const dev = makeDevice();
    const pg = page(dev, n => n === 7); // uma resposta perdida no meio
    await playOut(tid, 1, pg);
    // 8 jogadores, prêmio 400, 3 rodadas; o jogador venceu 1 partida: floor(400 × 1 / 3) = 133.
    expect(await row(tid)).toMatchObject({ status: "completed", wins: 1, coinsAwarded: 133 });
    expect(pg.ctx.TT_P.coins).toBe(133);
  });

  it("sem pagamento retroativo: chave concluída antes, sem nada na fila do aparelho, não paga", async () => {
    const { tournamentId: tid } = await caller().tournament.startBracket({ name: "Chave", players: players(4) });
    const elsewhere = page(makeDevice(), () => false); // concluída em outro aparelho
    await playOut(tid, Infinity, elsewhere);
    const dev = makeDevice();
    const pg = page(dev, () => false);
    await pg.fire("load"); await pg.fire("online");
    expect(pg.sentCount()).toBe(0);
    expect(pg.ctx.TT_P.coins).toBe(0);
    expect(JSON.parse(dev.store.get("truco_tourney_prizes") ?? "{}")).toEqual({});
  });
  // R4-15 (rodada 4, P3-046-11): a validação nova aceita toda resposta legítima do servidor
  // real: gravação nova, reenvio (duplicate), chave terminada com prêmio 0 e reenvio de uma
  // partida de chave trocada por outra (status "abandoned").
  const accepted = (pg: ReturnType<typeof page>) =>
    pg.replies.map(r => pg.api.validBracketResponse(r.res, { payload: r.payload, roundIndex: r.payload.roundIndex, matchIndex: r.payload.matchIndex }));

  it("R4-15: campeão com respostas perdidas: toda resposta do servidor (nova e duplicate) é aceita", async () => {
    const { tournamentId: tid } = await caller().tournament.startBracket({ name: "Chave", players: players(8) });
    const dev = makeDevice();
    const pg = page(dev, n => n % 2 === 1);
    await playOut(tid, Infinity, pg);
    expect(pg.replies.some(r => r.res.duplicate)).toBe(true);
    expect(pg.replies.some(r => r.res.status === "completed")).toBe(true);
    expect(accepted(pg).every(Boolean)).toBe(true);
    expect(queue(dev)).toEqual([]);
    expect(coins(dev)).toBe(400);
  });

  it("R4-15: eliminado na primeira rodada: chave concluída com prêmio 0 é aceita e marca o prêmio, sem moedas", async () => {
    const { tournamentId: tid } = await caller().tournament.startBracket({ name: "Chave", players: players(4) });
    const dev = makeDevice();
    const pg = page(dev, n => n === 2);
    await playOut(tid, 0, pg);
    expect(await row(tid)).toMatchObject({ status: "completed", wins: 0, coinsAwarded: 0 });
    expect(pg.replies.find(r => r.res.status === "completed")?.res.coinsAwarded).toBe(0);
    expect(accepted(pg).every(Boolean)).toBe(true);
    expect(queue(dev)).toEqual([]);
    expect(pg.ctx.TT_P.coins).toBe(0);
    expect(pg.ctx.TT_P.tourneyPrizesPaid).toEqual([`${userId}:bracket-db-${tid}`]);
  });

  it("R4-15: reenvio de partida de uma chave trocada por outra: o servidor devolve 'abandoned' e duplicate; é aceito, sem prêmio", async () => {
    const { tournamentId: tid } = await caller().tournament.startBracket({ name: "Chave", players: players(4) });
    const [[t]] = (await conn.query("SELECT bracketData FROM tournaments WHERE id = ?", [tid])) as any;
    const round = JSON.parse(t.bracketData).rounds[0];
    const mi = round.matches.findIndex((m: any) => m.p1.id === 0 || m.p2.id === 0);
    const me = round.matches[mi].p1.id === 0 ? round.matches[mi].p1 : round.matches[mi].p2;
    const dev = makeDevice();
    const lost = page(dev, () => true); // gravou, mas nenhuma resposta chega
    lost.api.enqueueBracketResult(userId, tid, {
      tournamentId: tid, result: "win", score: "12×4", scorePlayer: 12, scoreOpponent: 4, roundIndex: 0, matchIndex: mi,
      winnerPlayer: { id: me.id, name: me.name, avatar: me.avatar, seed: me.seed },
    });
    await lost.api.flushBracketQueue(); await settle();
    expect(queue(dev)).toHaveLength(1);
    await caller().tournament.startBracket({ name: "Outra", players: players(4) }); // troca de chave
    expect((await row(tid)).status).toBe("abandoned");
    const pg = page(dev, () => false); // recarregou
    await pg.fire("load");
    const last = pg.replies[pg.replies.length - 1].res;
    expect(last).toMatchObject({ status: "abandoned", duplicate: true });
    expect(accepted(pg).every(Boolean)).toBe(true);
    expect(queue(dev)).toEqual([]);
    expect(pg.ctx.TT_P.coins).toBe(0);
  });
});
