/**
 * Prêmio da chave local no saldo do aparelho (decisão do Will, 07/12/2026: "Creditar uma vez
 * só, com reenvio"). Roda o código real de client/public/game-runtime.js (envio da chave e
 * entrega única de prêmio dos torneios) num contexto isolado, com servidor e localStorage
 * falsos.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

const client = readFileSync(path.resolve(__dirname, "../client/public/game-runtime.js"), "utf8");

function slice(from: string, to: string) {
  const start = client.indexOf(from);
  const end = client.indexOf(to, start);
  if (start < 0 || end < 0) throw new Error(`trecho não encontrado: ${from}`);
  return client.slice(start, end);
}

type Reply = { ok: unknown } | { err: unknown };

function setup(opts: { me?: number | undefined; replies?: Reply[]; failWritesOf?: string[] } = {}) {
  const store = new Map<string, string>();
  const failWrites = new Set(opts.failWritesOf ?? []);
  const calls: unknown[] = [];
  const replies = [...(opts.replies ?? [])];
  const toasts: string[] = [];
  const ctx: Record<string, any> = {
    me: "me" in opts ? opts.me : 7,
    TT_P: { coins: 100, tourneyPrizesPaid: [] as string[] },
    localStorage: {
      getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
      setItem: (k: string, v: string) => {
        if (failWrites.has(k)) throw new Error("QuotaExceededError");
        store.set(k, v);
      },
    },
    toast: (m: string) => toasts.push(m),
    console: { warn: () => {}, log: () => {} },
    setTimeout: (fn: () => void) => { fn(); return 0; },
    TOURNEY_UNSYNCED: new Set(),
    trpcMutation: async (name: string, payload: unknown) => {
      calls.push({ name, payload });
      const r = replies.shift();
      if (!r) throw new Error("sem resposta preparada");
      if ("err" in r) throw r.err;
      return r.ok;
    },
  };
  ctx.currentLocalUserId = () => ctx.me;
  vm.createContext(ctx);
  vm.runInContext(
    `${slice("const TRANSIENT_TRPC_CODES", "function enqueueTourneyFlush")}
     ${slice("const TOURNEY_PRIZES_KEY", "// Quando a conta muda (login)")}
     globalThis.api = { sendBracketResult, retryBracketPrizes, applyPendingTourneyPrizes, awardTourneyPrize, BRACKET_PRIZE_RETRY };`,
    ctx
  );
  return {
    ctx, calls, toasts, store, failWrites,
    api: ctx.api as {
      sendBracketResult: (owner: unknown, payload: unknown, waitMs?: (n: number) => number) => Promise<any>;
      retryBracketPrizes: () => void;
      applyPendingTourneyPrizes: () => void;
      awardTourneyPrize: (t: unknown, ref: string, coins: number) => boolean;
      BRACKET_PRIZE_RETRY: Map<string, unknown>;
    },
  };
}

const owner = { ownerId: 7, dbId: 42 };
const payload = { tournamentId: 42, result: "win", score: "12×4", roundIndex: 1, matchIndex: 0 };
const completed = { ok: { status: "completed", coinsAwarded: 200, duplicate: false } };
const completedDup = { ok: { status: "completed", coinsAwarded: 200, duplicate: true } };
const noWait = () => 0;
const transient = (code = "INTERNAL_SERVER_ERROR") => ({ err: Object.assign(new Error("falha"), { code }) });

describe("chave local: prêmio no saldo do aparelho, uma única vez", () => {
  it("o resultado da chave passa pelo envio com reenvio (não mais pela chamada única sem prêmio)", () => {
    const hook = slice("// --- Bracket hook ---", "// --- Stats + ELO ---");
    expect(hook).toContain("sendBracketResult({ ownerId: bracketOwner, dbId: bracketDbId }");
    expect(hook).not.toContain("trpcMutation('tournament.recordMatchResult'");
  });

  it("chave terminada: o prêmio entra no saldo da conta dona", async () => {
    const t = setup({ replies: [completed] });
    const res = await t.api.sendBracketResult(owner, payload, noWait);
    expect(res.status).toBe("completed");
    expect(t.ctx.TT_P.coins).toBe(300);
    expect(t.ctx.TT_P.tourneyPrizesPaid).toEqual(["7:bracket-db-42"]);
    // O saldo foi gravado junto com a lista de prêmios pagos.
    expect(JSON.parse(t.store.get("truco_P5")!).coins).toBe(300);
  });

  it("reenvio da mesma final (resposta duplicate) não paga de novo, nem em várias repetições", async () => {
    const t = setup({ replies: [completed, completedDup, completedDup, completedDup] });
    for (let i = 0; i < 4; i++) await t.api.sendBracketResult(owner, payload, noWait);
    expect(t.ctx.TT_P.coins).toBe(300);
    expect(t.ctx.TT_P.tourneyPrizesPaid).toEqual(["7:bracket-db-42"]);
  });

  it("falha temporária e depois sucesso: reenvia o mesmo resultado e paga uma vez", async () => {
    const t = setup({ replies: [{ err: new TypeError("Failed to fetch") }, transient("TOO_MANY_REQUESTS"), transient(), completed] });
    const res = await t.api.sendBracketResult(owner, payload, noWait);
    expect(res.coinsAwarded).toBe(200);
    expect(t.calls).toHaveLength(4);
    for (const c of t.calls) expect((c as any).payload).toEqual(payload);
    expect(t.ctx.TT_P.coins).toBe(300);
  });

  it("servidor fora do ar o tempo todo: para em 6 tentativas e não paga", async () => {
    const t = setup({ replies: Array.from({ length: 10 }, () => transient("SERVICE_UNAVAILABLE")) });
    expect(await t.api.sendBracketResult(owner, payload, noWait)).toBeNull();
    expect(t.calls).toHaveLength(6);
    expect(t.ctx.TT_P.coins).toBe(100);
  });

  it("recusa definitiva ou sessão expirada: não reenvia e não paga", async () => {
    for (const code of ["BAD_REQUEST", "FORBIDDEN", "CONFLICT", "UNAUTHORIZED"]) {
      const t = setup({ replies: [{ err: Object.assign(new Error("não"), { code, httpStatus: 400 }) }, completed] });
      expect(await t.api.sendBracketResult(owner, payload, noWait)).toBeNull();
      expect(t.calls).toHaveLength(1);
      expect(t.ctx.TT_P.coins).toBe(100);
    }
  });

  it("partida que não termina a chave: nada entra no saldo", async () => {
    const t = setup({ replies: [{ ok: { status: "active" } }] });
    await t.api.sendBracketResult(owner, payload, noWait);
    expect(t.ctx.TT_P.coins).toBe(100);
    expect(t.store.get("truco_tourney_prizes") ?? "{}").toBe("{}");
  });

  it("outra conta entrou antes da resposta: o prêmio fica guardado e entra quando a dona voltar, uma vez", async () => {
    const t = setup({ me: 9, replies: [completed] });
    await t.api.sendBracketResult(owner, payload, noWait);
    expect(t.ctx.TT_P.coins).toBe(100); // a conta 9 não recebe
    t.ctx.me = 7;
    t.ctx.TT_P = { coins: 50, tourneyPrizesPaid: [] }; // perfil da dona carregado
    t.api.applyPendingTourneyPrizes();
    t.api.applyPendingTourneyPrizes();
    expect(t.ctx.TT_P.coins).toBe(250);
  });

  it("anotação no aparelho falhou: guarda e paga uma vez quando a gravação volta a funcionar", async () => {
    const t = setup({ replies: [completed], failWritesOf: ["truco_tourney_prizes"] });
    await t.api.sendBracketResult(owner, payload, noWait);
    expect(t.ctx.TT_P.coins).toBe(100);
    expect(t.api.BRACKET_PRIZE_RETRY.size).toBe(1);
    t.failWrites.clear();
    t.api.retryBracketPrizes();
    t.api.retryBracketPrizes();
    expect(t.ctx.TT_P.coins).toBe(300);
    expect(t.api.BRACKET_PRIZE_RETRY.size).toBe(0);
  });

  it("saldo não gravado (truco_P5 falha): nada muda e o prêmio entra depois, uma vez", async () => {
    const t = setup({ replies: [completed], failWritesOf: ["truco_P5"] });
    await t.api.sendBracketResult(owner, payload, noWait);
    expect(t.ctx.TT_P.coins).toBe(100);
    expect(t.ctx.TT_P.tourneyPrizesPaid).toEqual([]);
    t.failWrites.clear();
    t.api.applyPendingTourneyPrizes();
    t.api.applyPendingTourneyPrizes();
    expect(t.ctx.TT_P.coins).toBe(300);
  });

  it("chave e Piquetes com o mesmo número no servidor não se confundem", async () => {
    const t = setup({ replies: [completed] });
    expect(t.api.awardTourneyPrize({ ownerId: 7 }, "db-42", 80)).toBe(true); // Piquetes 42
    await t.api.sendBracketResult(owner, payload, noWait); // chave 42
    expect(t.ctx.TT_P.coins).toBe(380);
  });

  it("valor do prêmio é o do servidor, sem arredondar para cima nem aceitar negativo", async () => {
    const t = setup({ replies: [{ ok: { status: "completed", coinsAwarded: 66.9 } }] });
    await t.api.sendBracketResult(owner, payload, noWait);
    expect(t.ctx.TT_P.coins).toBe(166);
    const u = setup({ replies: [{ ok: { status: "completed", coinsAwarded: -50 } }] });
    await u.api.sendBracketResult(owner, payload, noWait);
    expect(u.ctx.TT_P.coins).toBe(100);
  });
});
