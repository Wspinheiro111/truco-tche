/**
 * Prêmio da chave local no saldo do aparelho (decisão do Will, 07/12/2026: "Creditar uma vez
 * só, com reenvio"), rodada 2 do PR #46 (parecer do GPT: P2-046-01 a 04, P3-046-05 e 06).
 *
 * Roda o código real de client/public/game-runtime.js (fila da chave, entrega única dos
 * prêmios, trava do aparelho, eventos online/load/storage, tRPC) em contextos isolados. Cada
 * contexto é uma página (aba). Páginas do mesmo aparelho dividem o armazenamento local e a
 * trava entre abas; o servidor é falso mas se comporta como o do PR #32 (reenvio idêntico
 * volta como duplicate, com o mesmo prêmio).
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
const PRIZE_CODE = `${slice("const TRANSIENT_TRPC_CODES", "function enqueueTourneyFlush")}
${slice("const TOURNEY_PRIZES_KEY", "// O torneio em memória pertence à conta que o criou.")}
${slice("function playBracketMatch", "function resetBracket")}`;
const TRPC_CODE = slice("function trpcErrorFrom", "async function trpcQuery");

// ── Servidor falso com o comportamento do PR #32 ──
type Step = "ok" | "lost" | "down" | "hang" | "hangAfterRecord" | { code: string };
function makeServer(opts: { final?: string; prize?: number; completedIds?: number[]; rounds?: unknown[] } = {}) {
  const recorded = new Map<string, string>();
  const steps: Step[] = [];
  const calls: any[] = [];
  const hanging: Array<() => void> = [];
  const final = opts.final ?? "1:0";
  const prize = opts.prize ?? 200;
  const completedIds = new Set(opts.completedIds ?? []);
  function answer(p: any) {
    const k = `${p.roundIndex}:${p.matchIndex}`;
    const duplicate = recorded.has(k);
    if (!duplicate) recorded.set(k, p.score);
    const done = recorded.has(final) || completedIds.has(p.tournamentId);
    return { status: done ? "completed" : "active", bracketData: { rounds: opts.rounds ?? [{ name: "r", matches: [] }] }, coinsAwarded: done ? prize : undefined, duplicate };
  }
  const server = {
    recorded, steps, calls, hanging,
    async mutate(name: string, p: any) {
      calls.push({ name, p: JSON.parse(JSON.stringify(p)) });
      const s = steps.shift() ?? "ok";
      if (s === "ok") return answer(p);
      if (s === "lost") { answer(p); throw new TypeError("Failed to fetch"); }
      if (s === "down") throw Object.assign(new Error("Service Unavailable"), { code: "SERVICE_UNAVAILABLE", httpStatus: 503 });
      // Sem resposta nenhuma (a página é recarregada antes): o servidor gravou ou não.
      if (s === "hang" || s === "hangAfterRecord") { if (s === "hangAfterRecord") answer(p); return new Promise(() => { hanging.push(() => {}); }); }
      throw Object.assign(new Error("recusado"), { code: s.code, httpStatus: 400 });
    },
  };
  return server;
}

// ── Aparelho: armazenamento e trava entre abas compartilhados ──
function makeDevice() {
  const store = new Map<string, string>();
  const failWrites = new Set<string>();
  const chains = new Map<string, Promise<unknown>>();
  const lockNames: string[] = [];
  const locks = {
    request(name: string, cb: () => unknown) {
      lockNames.push(name);
      const prev = chains.get(name) ?? Promise.resolve();
      const run = prev.then(() => cb());
      chains.set(name, run.catch(() => {}));
      return run;
    },
  };
  return { store, failWrites, locks, lockNames, me: 7 as number | null | undefined };
}
type Device = ReturnType<typeof makeDevice>;

// ── Página (aba) ──
function openPage(device: Device, server: ReturnType<typeof makeServer>, opts: { onWait?: () => void } = {}) {
  const handlers: Record<string, Array<(e?: any) => void>> = {};
  const toasts: string[] = [];
  const started: unknown[] = [];
  const saved = device.store.get("truco_P5");
  const ctx: Record<string, any> = {
    TT_P: saved ? JSON.parse(saved) : { coins: 100, tourneyPrizesPaid: [] },
    BRACKET: { size: 4, rounds: [], players: [], currentMatch: null, dbId: null },
    localStorage: {
      getItem: (k: string) => (device.store.has(k) ? device.store.get(k)! : null),
      setItem: (k: string, v: string) => {
        if (device.failWrites.has(k)) throw new Error("QuotaExceededError");
        device.store.set(k, v);
      },
    },
    navigator: { locks: device.locks },
    window: { addEventListener: (ev: string, fn: (e?: any) => void) => { (handlers[ev] ??= []).push(fn); } },
    document: { getElementById: () => null },
    toast: (m: string) => toasts.push(m),
    console: { warn: () => {}, log: () => {} },
    setTimeout: (fn: () => void) => { opts.onWait?.(); Promise.resolve().then(fn); return 0; },
    TOURNEY_UNSYNCED: new Set(),
    renderTournament: () => {},
    renderBracketInner: () => {},
    restoreTourneyForCurrentUser: () => {},
    resumeTourneyQueuesForCurrentUser: () => {},
    show: () => {},
    startGame: (c: unknown) => started.push(c),
    CHARS: [{ name: "x" }],
    getBracketRoundName: () => "Final",
    trpcMutation: (name: string, p: unknown) => server.mutate(name, p),
  };
  ctx.currentLocalUserId = () => device.me;
  vm.createContext(ctx);
  vm.runInContext(`${PRIZE_CODE}
    globalThis.api = { enqueueBracketResult, flushBracketQueue, readBracketQueue, applyPendingTourneyPrizes,
      awardTourneyPrize, bracketMatchBlocked, playBracketMatch, advanceBracketLocal, applyBracketResponse,
      onTourneyAccountChanged, bracketPendingOf };`, ctx);
  const fire = async (ev: string, e?: any) => { for (const fn of handlers[ev] ?? []) fn(e); await settle(); };
  return { ctx, api: ctx.api as any, toasts, started, fire, handlers };
}
// Deixa terminar as promessas e as travas pendentes.
async function settle() { for (let i = 0; i < 200; i++) await new Promise(r => setImmediate(r)); }

const OWNER = 7;
const DB = 42;
const pay = (round: number, match: number, extra: Record<string, unknown> = {}) => ({
  tournamentId: DB, result: "win", score: "12×4", scorePlayer: 12, scoreOpponent: 4,
  roundIndex: round, matchIndex: match, winnerPlayer: { id: 0, name: "Eu", avatar: "🤠", seed: 0 }, ...extra,
});
const coinsSaved = (d: Device) => JSON.parse(d.store.get("truco_P5") ?? "{}").coins;
const queueOf = (d: Device) => JSON.parse(d.store.get("truco_bracket_pending") ?? "[]");

describe("chave local: fila gravada no aparelho e prêmio uma única vez (PR #46, rodada 2)", () => {
  it("o fim da partida da chave guarda o resultado na fila e dispara o envio (não manda direto)", () => {
    const hook = slice("// --- Bracket hook ---", "// --- Stats + ELO ---");
    expect(hook).toContain("enqueueBracketResult(bracketOwner, bracketDbId, {");
    expect(hook).toContain("flushBracketQueue();");
    expect(hook).not.toContain("trpcMutation(");
    expect(hook).not.toContain("BRACKET.rounds = res.bracketData");
  });

  it("chave terminada: paga uma vez; respostas duplicate repetidas não pagam de novo", async () => {
    const d = makeDevice(); const s = makeServer();
    const p = openPage(d, s);
    p.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
    p.api.enqueueBracketResult(OWNER, DB, pay(1, 0));
    await p.api.flushBracketQueue(); await settle();
    expect(p.ctx.TT_P.coins).toBe(300);
    for (let i = 0; i < 3; i++) { p.api.enqueueBracketResult(OWNER, DB, pay(1, 0)); await p.api.flushBracketQueue(); await settle(); }
    expect(p.ctx.TT_P.coins).toBe(300);
    expect(coinsSaved(d)).toBe(300);
    expect(queueOf(d)).toEqual([]);
  });

  it("GPT 1: recarregar antes da primeira resposta (servidor gravou ou não): a página nova reenvia e paga uma vez", async () => {
    for (const recordedBefore of [true, false]) {
      const d = makeDevice(); const s = makeServer({ final: "0:0" });
      const p1 = openPage(d, s);
      s.steps.push(recordedBefore ? "hangAfterRecord" : "hang");
      p1.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
      void p1.api.flushBracketQueue(); await settle();
      expect(queueOf(d)).toHaveLength(1); // a fila está gravada mesmo sem resposta
      // Recarregou: a página antiga some (a trava do navegador cai com ela).
      d.locks.request = makeDevice().locks.request;
      const p2 = openPage(d, s);
      await p2.fire("load");
      expect(p2.ctx.TT_P.coins).toBe(300);
      expect(queueOf(d)).toEqual([]);
      expect(s.recorded.size).toBe(1);
      expect(s.calls).toHaveLength(2);
    }
  });

  it("GPT 2 e 3: servidor confirma a final mas todas as respostas se perdem; esgotadas as 6 tentativas, a rede volta e paga uma vez", async () => {
    const d = makeDevice(); const s = makeServer({ final: "0:0" });
    const p = openPage(d, s);
    s.steps.push("lost", "lost", "lost", "lost", "lost", "lost");
    p.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
    await p.api.flushBracketQueue(); await settle();
    expect(s.calls).toHaveLength(6);
    expect(p.ctx.TT_P.coins).toBe(100);
    expect(queueOf(d)).toHaveLength(1); // nada se perdeu
    await p.fire("online");
    expect(p.ctx.TT_P.coins).toBe(300);
    expect(queueOf(d)).toEqual([]);
    await p.fire("online");
    expect(p.ctx.TT_P.coins).toBe(300);
  });

  it("GPT 3: depois das 6 tentativas, o login retoma o envio", async () => {
    const d = makeDevice(); const s = makeServer({ final: "0:0" });
    const p = openPage(d, s);
    s.steps.push(...Array(6).fill("down"));
    p.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
    await p.api.flushBracketQueue(); await settle();
    expect(p.ctx.TT_P.coins).toBe(100);
    p.api.onTourneyAccountChanged(); await settle();
    expect(p.ctx.TT_P.coins).toBe(300);
  });

  it("GPT 4: fechar e reabrir o navegador: a fila e o prêmio voltam com o aparelho", async () => {
    const d = makeDevice(); const s = makeServer({ final: "0:0" });
    const p1 = openPage(d, s);
    s.steps.push(...Array(6).fill("down"));
    p1.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
    await p1.api.flushBracketQueue(); await settle();
    const reopened = openPage(d, s); // contexto novo, mesmo armazenamento
    await reopened.fire("load");
    expect(reopened.ctx.TT_P.coins).toBe(300);
    expect(coinsSaved(d)).toBe(300);
  });

  it("GPT 5: duas abas independentes no mesmo aparelho: o prêmio entra uma vez e as duas ficam com o saldo certo", async () => {
    const d = makeDevice(); const s = makeServer({ final: "0:0" });
    const a = openPage(d, s);
    const b = openPage(d, s); // b carregou antes do prêmio: saldo 100 em memória
    a.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
    // As duas abas tentam ao mesmo tempo (load nas duas).
    await Promise.all([a.fire("load"), b.fire("load")]);
    await Promise.all([a.api.flushBracketQueue(), b.api.flushBracketQueue()]); await settle();
    expect(coinsSaved(d)).toBe(300);
    const paid = JSON.parse(d.store.get("truco_P5")!).tourneyPrizesPaid;
    expect(paid.filter((k: string) => k === `${OWNER}:bracket-db-${DB}`)).toHaveLength(1);
    // A aba que não pagou fica sabendo pelo evento de armazenamento e não grava saldo velho.
    await b.fire("storage", { key: "truco_P5" });
    expect(b.ctx.TT_P.coins).toBe(300);
    expect(a.ctx.TT_P.coins).toBe(300);
    // E as duas recebendo a mesma confirmação de novo, cada uma com sua memória: nada muda.
    await Promise.all([
      b.api.awardTourneyPrize({ ownerId: OWNER }, `bracket-db-${DB}`, 200),
      a.api.applyPendingTourneyPrizes(), b.api.applyPendingTourneyPrizes(),
    ]); await settle();
    expect(coinsSaved(d)).toBe(300);
  });

  it("GPT 5: abas com memória velha aplicando ao mesmo tempo: a trava faz a segunda partir do saldo gravado", async () => {
    const d = makeDevice(); const s = makeServer();
    const a = openPage(d, s); const b = openPage(d, s);
    // As duas veem o prêmio anotado (por exemplo, gravado pela aba a) e aplicam juntas.
    d.store.set("truco_tourney_prizes", JSON.stringify({ [`${OWNER}:bracket-db-${DB}`]: { owner: OWNER, coins: 200, paid: false } }));
    await Promise.all([a.api.applyPendingTourneyPrizes(), b.api.applyPendingTourneyPrizes()]); await settle();
    expect(coinsSaved(d)).toBe(300);
    expect(a.ctx.TT_P.coins + b.ctx.TT_P.coins).toBe(600); // as duas com 300, nenhuma com 500
    // A aplicação passou pela trava do navegador entre abas (Web Locks).
    expect(d.lockNames.filter(n => n === "truco_tourney_prize").length).toBeGreaterThanOrEqual(2);
  });

  it("GPT 6: respostas fora de ordem não acontecem: o segundo resultado só sai depois do primeiro confirmado, e a tela só recebe o último estado", async () => {
    const d = makeDevice(); const s = makeServer({ final: "9:9" });
    const p = openPage(d, s);
    p.ctx.BRACKET = { ownerId: OWNER, dbId: DB, rounds: [{ matches: [] }], players: [] };
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    p.ctx.trpcMutation = async (n: string, q: any) => {
      order.push(`start ${q.matchIndex}`);
      if (q.matchIndex === 0) await gate;
      const res = await s.mutate(n, q);
      order.push(`end ${q.matchIndex}`);
      return { ...res, bracketData: { rounds: [{ name: `após ${q.matchIndex}`, matches: [] }] } };
    };
    p.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
    void p.api.flushBracketQueue();
    await settle();
    p.api.enqueueBracketResult(OWNER, DB, pay(0, 1, { result: "lose" }));
    void p.api.flushBracketQueue();
    await settle();
    expect(order).toEqual(["start 0"]); // o segundo espera
    release(); await settle();
    expect(order).toEqual(["start 0", "end 0", "start 1", "end 1"]);
    expect(p.ctx.BRACKET.rounds[0].name).toBe("após 1");
    // Uma resposta velha com resultado ainda pendente não passa por cima da tela.
    p.api.enqueueBracketResult(OWNER, DB, pay(0, 2));
    p.api.applyBracketResponse({ owner: OWNER, dbId: DB }, { status: "active", bracketData: { rounds: [{ name: "velha", matches: [] }] } });
    expect(p.ctx.BRACKET.rounds[0].name).toBe("após 1");
  });

  it("GPT 7: não joga a rodada seguinte nem avança antes de o servidor confirmar a rodada", async () => {
    const m = (id: number) => ({ id, name: `J${id}`, avatar: "🌄", seed: id });
    const rounds = [{ matches: [{ p1: m(0), p2: m(3), winner: m(0) }, { p1: m(1), p2: m(2), winner: m(2) }] }, { matches: [{ p1: m(0), p2: m(2), winner: null }] }];
    const d = makeDevice(); const s = makeServer({ final: "9:9", rounds });
    const p = openPage(d, s);
    p.ctx.BRACKET = { ownerId: OWNER, dbId: DB, players: [], rounds: JSON.parse(JSON.stringify(rounds)) };
    s.steps.push(...Array(6).fill("down"));
    p.api.enqueueBracketResult(OWNER, DB, pay(0, 1));
    await p.api.flushBracketQueue(); await settle();
    p.api.playBracketMatch(1, 0);
    p.api.playBracketMatch(0, 1); // a mesma partida de novo
    const before = p.ctx.BRACKET.rounds.length;
    p.api.advanceBracketLocal();
    expect(p.started).toHaveLength(0);
    expect(p.ctx.BRACKET.rounds.length).toBe(before);
    expect(p.toasts).toContain("Aguardando o servidor confirmar a rodada anterior.");
    expect(p.toasts).toContain("Esta partida já foi jogada e está esperando o servidor confirmar.");
    await p.fire("online"); // confirmado
    p.api.playBracketMatch(1, 0);
    expect(p.started).toHaveLength(1);
  });

  it("GPT 8: troca de conta durante a espera do reenvio: para, guarda e retoma quando a dona volta", async () => {
    const d = makeDevice(); const s = makeServer({ final: "0:0" });
    const p = openPage(d, s, { onWait: () => { d.me = 9; } }); // outra conta entra durante a espera
    s.steps.push("down");
    p.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
    await p.api.flushBracketQueue(); await settle();
    expect(s.calls).toHaveLength(1); // não reenviou na conta 9
    expect(queueOf(d)).toHaveLength(1);
    await p.fire("online"); // rede volta com a conta 9: nada sai
    expect(s.calls).toHaveLength(1);
    d.me = OWNER;
    p.api.onTourneyAccountChanged(); await settle();
    expect(s.calls).toHaveLength(2);
    expect(p.ctx.TT_P.coins).toBe(300);
  });

  it("GPT 9: falha ao gravar o saldo (truco_P5) e depois o evento online real: o prêmio entra uma vez", async () => {
    const d = makeDevice(); const s = makeServer({ final: "0:0" });
    const p = openPage(d, s);
    d.failWrites.add("truco_P5");
    p.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
    await p.api.flushBracketQueue(); await settle();
    expect(p.ctx.TT_P.coins).toBe(100);
    expect(queueOf(d)).toEqual([]); // o prêmio ficou anotado; o resultado saiu da fila
    d.failWrites.clear();
    await p.fire("online"); // só o evento, sem chamar nada à mão
    expect(p.ctx.TT_P.coins).toBe(300);
    await p.fire("online");
    expect(coinsSaved(d)).toBe(300);
  });

  it("falha ao anotar o prêmio (truco_tourney_prizes): o resultado fica na fila e o reenvio paga uma vez", async () => {
    const d = makeDevice(); const s = makeServer({ final: "0:0" });
    const p = openPage(d, s);
    d.failWrites.add("truco_tourney_prizes");
    p.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
    await p.api.flushBracketQueue(); await settle();
    expect(p.ctx.TT_P.coins).toBe(100);
    expect(queueOf(d)).toHaveLength(1);
    d.failWrites.clear();
    await p.fire("online");
    expect(p.ctx.TT_P.coins).toBe(300);
    expect(queueOf(d)).toEqual([]);
  });

  it("GPT 10: HTTP 503 e 429 com JSON fora do formato tRPC são temporários e o resultado é reenviado", async () => {
    // trpcMutation real com um fetch falso.
    const replies = [
      { status: 503, body: { message: "Service Unavailable" } },
      { status: 429, body: { error: "Too Many Requests" } },
      { status: 200, body: { result: { data: { json: { status: "completed", coinsAwarded: 200, duplicate: false, bracketData: { rounds: [] } } } } } },
    ];
    const net: Record<string, any> = {
      TRPC_BASE: "/api/trpc",
      fetch: async () => { const r = replies.shift()!; return { ok: r.status < 400, status: r.status, json: async () => r.body }; },
    };
    vm.createContext(net);
    vm.runInContext(`${TRPC_CODE}; globalThis.trpcMutation = trpcMutation;`, net);
    const d = makeDevice(); const s = makeServer();
    const p = openPage(d, s);
    p.ctx.trpcMutation = net.trpcMutation;
    p.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
    await p.api.flushBracketQueue(); await settle();
    expect(replies).toHaveLength(0); // três envios
    expect(p.ctx.TT_P.coins).toBe(300);
  });

  it("GPT 11: reenvio de prêmio já creditado depois de recarregar não paga de novo", async () => {
    const d = makeDevice(); const s = makeServer({ final: "0:0" });
    const p1 = openPage(d, s);
    p1.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
    await p1.api.flushBracketQueue(); await settle();
    expect(coinsSaved(d)).toBe(300);
    d.store.set("truco_tourney_prizes", "{}"); // até a anotação se perdeu
    const p2 = openPage(d, s); // perfil recarregado do aparelho
    p2.api.enqueueBracketResult(OWNER, DB, pay(0, 0)); // o mesmo resultado volta à fila
    await p2.fire("load");
    expect(p2.ctx.TT_P.coins).toBe(300);
    expect(coinsSaved(d)).toBe(300);
  });

  it("GPT 12: sem pagamento retroativo: chave antiga concluída no servidor e nada na fila não gera prêmio", async () => {
    const d = makeDevice(); const s = makeServer({ completedIds: [99] });
    const p = openPage(d, s);
    await p.fire("load");
    await p.fire("online");
    p.api.onTourneyAccountChanged(); await settle();
    expect(s.calls).toHaveLength(0);
    expect(p.ctx.TT_P.coins).toBe(100);
    expect(d.store.get("truco_tourney_prizes") ?? "{}").toBe("{}");
  });

  it("recusa definitiva: não reenvia, não paga, guarda para conferência e trava a chave", async () => {
    const d = makeDevice(); const s = makeServer({ final: "0:0" });
    const p = openPage(d, s);
    p.ctx.BRACKET = { ownerId: OWNER, dbId: DB, rounds: [], players: [] };
    s.steps.push({ code: "CONFLICT" });
    p.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
    p.api.enqueueBracketResult(OWNER, DB, pay(0, 1));
    await p.api.flushBracketQueue(); await settle();
    await p.fire("online");
    expect(s.calls).toHaveLength(1);
    expect(queueOf(d)[0].conflict.code).toBe("CONFLICT");
    expect(queueOf(d)).toHaveLength(2);
    expect(p.ctx.TT_P.coins).toBe(100);
    expect(p.api.bracketMatchBlocked(0, 2)).toBe("Um resultado desta chave ficou guardado para conferência.");
  });

  it("chave e Piquetes com o mesmo número no servidor não se confundem", async () => {
    const d = makeDevice(); const s = makeServer({ final: "0:0" });
    const p = openPage(d, s);
    expect(p.api.awardTourneyPrize({ ownerId: OWNER }, `db-${DB}`, 80)).toBe(true); // Piquetes 42
    await settle();
    p.api.enqueueBracketResult(OWNER, DB, pay(0, 0)); // chave 42
    await p.api.flushBracketQueue(); await settle();
    expect(p.ctx.TT_P.coins).toBe(380);
  });

  it("valor do prêmio é o do servidor, sem arredondar para cima nem aceitar negativo", async () => {
    for (const [prize, expected] of [[66.9, 166], [-50, 100]] as const) {
      const d = makeDevice(); const s = makeServer({ final: "0:0", prize });
      const p = openPage(d, s);
      p.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
      await p.api.flushBracketQueue(); await settle();
      expect(p.ctx.TT_P.coins).toBe(expected);
    }
  });
});
