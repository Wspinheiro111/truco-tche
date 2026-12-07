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
// A tela da chave (rodada 3, P3-046-08): desenha a chave e o campeão.
const RENDER_CODE = slice("function renderBracketInner", "function playBracketMatch");

// Estado de chave no formato que o servidor devolve (rodadas com partidas e jogadores com id).
const PL = (id: number) => ({ id, name: `J${id}`, avatar: "🌄", seed: id });
const roundsNamed = (name = "r") => [{ name, matches: [{ p1: PL(0), p2: PL(1), winner: null }] }];

// ── Servidor falso com o comportamento do PR #32 ──
type Step = "ok" | "lost" | "down" | "hang" | "hangAfterRecord" | { code: string } | { reply: unknown };
// live: a chave guardada no servidor; a resposta traz os vencedores já gravados (como o PR #32).
// limit: depois de tantas chamadas o servidor não responde mais (corta um reenvio sem fim).
// onAnswer: chamado quando o servidor responde (para encaixar uma ação de outra aba ali).
function makeServer(opts: { final?: string; prize?: number; completedIds?: number[]; rounds?: unknown[]; live?: any[]; limit?: number; onAnswer?: () => void } = {}) {
  const recorded = new Map<string, string>();
  const winners = new Map<string, unknown>();
  const steps: Step[] = [];
  const calls: any[] = [];
  const hanging: Array<() => void> = [];
  const final = opts.final ?? "1:0";
  const prize = opts.prize ?? 200;
  const completedIds = new Set(opts.completedIds ?? []);
  function answer(p: any) {
    const k = `${p.roundIndex}:${p.matchIndex}`;
    const duplicate = recorded.has(k);
    if (!duplicate) { recorded.set(k, p.score); winners.set(k, p.winnerPlayer); }
    const done = recorded.has(final) || completedIds.has(p.tournamentId);
    let rounds = opts.rounds ?? roundsNamed();
    if (opts.live) {
      rounds = JSON.parse(JSON.stringify(opts.live));
      for (const [key, w] of winners) {
        const [r, m] = key.split(":").map(Number);
        if (rounds[r]?.matches[m]) { rounds[r].matches[m].winner = w; rounds[r].matches[m].score = recorded.get(key); }
      }
    }
    opts.onAnswer?.();
    return { status: done ? "completed" : "active", bracketData: { rounds }, coinsAwarded: done ? prize : undefined, duplicate };
  }
  const server = {
    recorded, steps, calls, hanging,
    async mutate(name: string, p: any) {
      calls.push({ name, p: JSON.parse(JSON.stringify(p)) });
      if (opts.limit !== undefined && calls.length > opts.limit) return new Promise(() => {});
      const s = steps.shift() ?? "ok";
      if (typeof s === "object" && "reply" in s) { answer(p); return JSON.parse(JSON.stringify(s.reply)); }
      if (s === "ok") return answer(p);
      if (s === "lost") { answer(p); throw new TypeError("Failed to fetch"); }
      if (s === "down") throw Object.assign(new Error("Service Unavailable"), { code: "SERVICE_UNAVAILABLE", httpStatus: 503 });
      // Sem resposta nenhuma (a página é recarregada antes): o servidor gravou ou não.
      if (s === "hang" || s === "hangAfterRecord") { if (s === "hangAfterRecord") answer(p); return new Promise(() => { hanging.push(() => {}); }); }
      throw Object.assign(new Error("recusado"), { code: (s as { code: string }).code, httpStatus: 400 });
    },
  };
  return server;
}

// ── Aparelho: armazenamento e trava entre abas compartilhados ──
// onRead: ação de outra aba encaixada logo depois de uma leitura (a leitura devolve o valor de
// antes), uma vez, para reproduzir duas abas alterando o mesmo dado ao mesmo tempo.
// storageEvents: cada gravação avisa as outras abas (evento storage), como o navegador faz.
// noLocks: navegador sem Web Locks.
function makeDevice(opts: { storageEvents?: boolean; noLocks?: boolean } = {}) {
  const store = new Map<string, string>();
  const onRead = new Map<string, () => void>();
  const pages: Array<{ id: number; dispatch: (key: string) => void }> = [];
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
  return { store, failWrites, locks, lockNames, onRead, pages, opts, me: 7 as number | null | undefined };
}
type Device = ReturnType<typeof makeDevice>;

// ── Página (aba) ──
function openPage(device: Device, server: ReturnType<typeof makeServer>, opts: { onWait?: () => void; render?: boolean } = {}) {
  const handlers: Record<string, Array<(e?: any) => void>> = {};
  const toasts: string[] = [];
  const warnings: string[] = [];
  const pageId = device.pages.length;
  const elements = new Map<string, any>();
  const el = (id: string) => { if (!elements.has(id)) elements.set(id, { innerHTML: "", style: {} }); return elements.get(id); };
  const started: unknown[] = [];
  const saved = device.store.get("truco_P5");
  const ctx: Record<string, any> = {
    TT_P: saved ? JSON.parse(saved) : { coins: 100, tourneyPrizesPaid: [] },
    BRACKET: { size: 4, rounds: [], players: [], currentMatch: null, dbId: null },
    localStorage: {
      getItem: (k: string) => {
        const v = device.store.has(k) ? device.store.get(k)! : null;
        const hook = device.onRead.get(k);
        if (hook) { device.onRead.delete(k); hook(); }
        return v;
      },
      setItem: (k: string, v: string) => {
        if (device.failWrites.has(k)) throw new Error("QuotaExceededError");
        device.store.set(k, v);
        if (device.opts.storageEvents) for (const other of device.pages) if (other.id !== pageId) other.dispatch(k);
      },
    },
    navigator: device.opts.noLocks ? {} : { locks: device.locks },
    window: { addEventListener: (ev: string, fn: (e?: any) => void) => { (handlers[ev] ??= []).push(fn); } },
    document: { getElementById: opts.render ? el : () => null },
    toast: (m: string) => toasts.push(m),
    console: { warn: (m: unknown) => { warnings.push(String(m)); }, log: () => {} },
    escapeRoomText: (t: unknown) => String(t),
    saveP: () => { try { ctx.localStorage.setItem("truco_P5", JSON.stringify(ctx.TT_P)); } catch (e) { /* como o jogo */ } },
    renderBracketPlayerSlots: () => {},
    restoreActiveBracket: () => {},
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
  // Nomes que só existem a partir da rodada 3 entram se existirem: o mesmo teste roda no head
  // antigo e falha pelo comportamento, não por faltar a função.
  const maybe = (n: string) => `${n}: typeof ${n} !== 'undefined' ? ${n} : undefined`;
  vm.runInContext(`${PRIZE_CODE}
    ${opts.render ? RENDER_CODE : ""}
    globalThis.api = { enqueueBracketResult, flushBracketQueue, readBracketQueue, applyPendingTourneyPrizes,
      awardTourneyPrize, bracketMatchBlocked, playBracketMatch, advanceBracketLocal, applyBracketResponse,
      onTourneyAccountChanged, bracketPendingOf, renderBracketInner,
      ${["deviceLockMode", "syncBracketFromSaved", "confirmedBracketState"].map(maybe).join(", ")} };`, ctx);
  if (opts.render) el("tourney-panel-bracket").style.display = "block";
  const fire = async (ev: string, e?: any) => { for (const fn of handlers[ev] ?? []) fn(e); await settle(); };
  device.pages.push({ id: pageId, dispatch: (key: string) => { setImmediate(() => { for (const fn of handlers.storage ?? []) fn({ key }); }); } });
  return { ctx, api: ctx.api as any, toasts, warnings, started, fire, handlers, el };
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
    expect(hook).toContain(".then(() => flushBracketQueue())"); // envia depois de a fila gravar
    expect(hook).not.toContain("trpcMutation(");
    expect(hook).not.toContain("BRACKET.rounds = res.bracketData");
  });

  it("chave terminada: paga uma vez; respostas duplicate repetidas não pagam de novo", async () => {
    const d = makeDevice(); const s = makeServer();
    const p = openPage(d, s);
    await p.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
    await p.api.enqueueBracketResult(OWNER, DB, pay(1, 0));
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
      await p1.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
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
    await p.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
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
    await p.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
    await p.api.flushBracketQueue(); await settle();
    expect(p.ctx.TT_P.coins).toBe(100);
    p.api.onTourneyAccountChanged(); await settle();
    expect(p.ctx.TT_P.coins).toBe(300);
  });

  it("GPT 4: fechar e reabrir o navegador: a fila e o prêmio voltam com o aparelho", async () => {
    const d = makeDevice(); const s = makeServer({ final: "0:0" });
    const p1 = openPage(d, s);
    s.steps.push(...Array(6).fill("down"));
    await p1.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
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
    await a.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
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
      return { ...res, bracketData: { rounds: roundsNamed(`após ${q.matchIndex}`) } };
    };
    await p.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
    void p.api.flushBracketQueue();
    await settle();
    await p.api.enqueueBracketResult(OWNER, DB, pay(0, 1, { result: "lose" }));
    void p.api.flushBracketQueue();
    await settle();
    expect(order).toEqual(["start 0"]); // o segundo espera
    release(); await settle();
    expect(order).toEqual(["start 0", "end 0", "start 1", "end 1"]);
    expect(p.ctx.BRACKET.rounds[0].name).toBe("após 1");
    // Uma resposta velha com resultado ainda pendente não passa por cima da tela.
    await p.api.enqueueBracketResult(OWNER, DB, pay(0, 2));
    p.api.applyBracketResponse({ owner: OWNER, dbId: DB }, { status: "active", bracketData: { rounds: roundsNamed("velha") } });
    expect(p.ctx.BRACKET.rounds[0].name).toBe("após 1");
  });

  it("GPT 7: não joga a rodada seguinte nem avança antes de o servidor confirmar a rodada", async () => {
    const m = (id: number) => ({ id, name: `J${id}`, avatar: "🌄", seed: id });
    const rounds = [{ matches: [{ p1: m(0), p2: m(3), winner: m(0) }, { p1: m(1), p2: m(2), winner: m(2) }] }, { matches: [{ p1: m(0), p2: m(2), winner: null }] }];
    const d = makeDevice(); const s = makeServer({ final: "9:9", rounds });
    const p = openPage(d, s);
    p.ctx.BRACKET = { ownerId: OWNER, dbId: DB, players: [], rounds: JSON.parse(JSON.stringify(rounds)) };
    s.steps.push(...Array(6).fill("down"));
    await p.api.enqueueBracketResult(OWNER, DB, pay(0, 1));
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
    await p.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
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
    await p.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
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
    await p.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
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
      { status: 200, body: { result: { data: { json: { status: "completed", coinsAwarded: 200, duplicate: false, bracketData: { rounds: roundsNamed() } } } } } },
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
    await p.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
    await p.api.flushBracketQueue(); await settle();
    expect(replies).toHaveLength(0); // três envios
    expect(p.ctx.TT_P.coins).toBe(300);
  });

  it("GPT 11: reenvio de prêmio já creditado depois de recarregar não paga de novo", async () => {
    const d = makeDevice(); const s = makeServer({ final: "0:0" });
    const p1 = openPage(d, s);
    await p1.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
    await p1.api.flushBracketQueue(); await settle();
    expect(coinsSaved(d)).toBe(300);
    d.store.set("truco_tourney_prizes", "{}"); // até a anotação se perdeu
    const p2 = openPage(d, s); // perfil recarregado do aparelho
    await p2.api.enqueueBracketResult(OWNER, DB, pay(0, 0)); // o mesmo resultado volta à fila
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
    await p.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
    await p.api.enqueueBracketResult(OWNER, DB, pay(0, 1));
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
    expect(await p.api.awardTourneyPrize({ ownerId: OWNER }, `db-${DB}`, 80)).toBe(true); // Piquetes 42
    await settle();
    await p.api.enqueueBracketResult(OWNER, DB, pay(0, 0)); // chave 42
    await p.api.flushBracketQueue(); await settle();
    expect(p.ctx.TT_P.coins).toBe(380);
  });

  it("valor do prêmio é o do servidor, sem arredondar para cima nem aceitar negativo", async () => {
    for (const [prize, expected] of [[66.9, 166], [-50, 100]] as const) {
      const d = makeDevice(); const s = makeServer({ final: "0:0", prize });
      const p = openPage(d, s);
      await p.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
      await p.api.flushBracketQueue(); await settle();
      expect(p.ctx.TT_P.coins).toBe(expected);
    }
  });
});

// ── Rodada 3 do PR #46 (parecer do GPT sobre o 194ed97): os 14 testes obrigatórios ──
// Cada um reproduz o defeito do 194ed97 pelo comportamento (reenvio sem fim, resultado
// perdido, prêmio perdido, partida jogada de novo, título contado de novo...). Onde o head
// antigo entraria num reenvio sem fim, o servidor falso para de responder depois de um limite
// e o teste dá um prazo à fila, para falhar em vez de travar.
const P_EU = { id: 0, name: "Eu", avatar: "🤠", seed: 0 };
// Chave de 4 com duas semifinais por jogar (o formato que o servidor guarda).
const semis = () => [{ name: "Semifinal", matches: [{ p1: P_EU, p2: PL(3), winner: null }, { p1: PL(1), p2: PL(2), winner: null }] }];
const openBracket = (p: ReturnType<typeof openPage>) => {
  p.ctx.BRACKET = { size: 4, name: "Torneio", ownerId: OWNER, dbId: DB, players: [], currentMatch: null, rounds: semis() };
};
// Dá à fila um prazo (em voltas do laço de eventos) e diz se ela terminou nesse prazo.
async function finishes(work: Promise<unknown>) {
  let done = false;
  void work.then(() => { done = true; });
  await settle();
  return done;
}
const journalView = (p: ReturnType<typeof openPage>) => p.api.readBracketQueue() as any[];

describe("PR #46, rodada 3: fila com diário, travas, estado entre abas e validação (14 testes do GPT)", () => {
  it("R3-01 (P2-046-01): a gravação da fila falha depois de uma resposta válida: não reenvia, o prêmio entra uma vez e o envio para", async () => {
    const d = makeDevice(); const s = makeServer({ final: "0:0", limit: 20 });
    const p = openPage(d, s);
    await p.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
    d.failWrites.add("truco_bracket_pending");
    const ended = await finishes(p.api.flushBracketQueue());
    expect(s.calls).toHaveLength(1); // no 194ed97: o mesmo resultado sai de novo até o servidor parar de responder
    expect(ended).toBe(true);
    expect(p.ctx.TT_P.coins).toBe(300);
    expect(coinsSaved(d)).toBe(300);
    expect(journalView(p)).toEqual([]); // nesta aba o resultado saiu
    expect(queueOf(d)).toHaveLength(1); // a fila gravada ainda o tem: progresso não gravado
  });

  it("R3-02 (P2-046-01): a gravação falha depois de uma recusa definitiva: a marca não some, nada é reenviado e o envio para", async () => {
    const d = makeDevice(); const s = makeServer({ final: "9:9", limit: 20 });
    const p = openPage(d, s); openBracket(p);
    await p.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
    await p.api.enqueueBracketResult(OWNER, DB, pay(0, 1, { result: "lose", winnerPlayer: PL(1) }));
    d.failWrites.add("truco_bracket_pending");
    s.steps.push(...Array(20).fill({ code: "CONFLICT" }));
    const ended = await finishes(p.api.flushBracketQueue());
    expect(s.calls).toHaveLength(1); // no 194ed97: o mesmo resultado sai de novo até o servidor parar de responder
    expect(ended).toBe(true); // nem a mesma de novo, nem a seguinte
    expect(journalView(p)[0].conflict.code).toBe("CONFLICT");
    expect(p.api.bracketMatchBlocked(0, 1)).toBe("Um resultado desta chave ficou guardado para conferência.");
    await p.fire("online");
    expect(s.calls).toHaveLength(1);
  });

  it("R3-03 (P2-046-01): sem reenvio infinito: com a fila sem gravar, nem rede, nem carregamento, nem login reenviam o confirmado", async () => {
    const d = makeDevice(); const s = makeServer({ final: "0:0", limit: 20 });
    const p = openPage(d, s);
    await p.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
    d.failWrites.add("truco_bracket_pending");
    const first = await finishes(p.api.flushBracketQueue());
    expect(s.calls).toHaveLength(1); // no 194ed97: o confirmado sai de novo até o servidor parar de responder
    expect(first).toBe(true);
    for (let i = 0; i < 3; i++) { await p.fire("online"); await p.fire("load"); p.api.onTourneyAccountChanged(); await settle(); }
    const ended = await finishes(p.api.flushBracketQueue());
    expect(s.calls).toHaveLength(1); // no 194ed97: o mesmo resultado sai de novo até o servidor parar de responder
    expect(ended).toBe(true);
    expect(p.ctx.TT_P.coins).toBe(300);
  });

  it("R3-04 (P2-046-01): o armazenamento volta: o diário é gravado, nada é reenviado; recarregar antes disso reenvia uma vez só e não paga de novo", async () => {
    // a) volta antes de recarregar
    {
      const d = makeDevice(); const s = makeServer({ final: "0:0", limit: 20 });
      const p = openPage(d, s);
      await p.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
      d.failWrites.add("truco_bracket_pending");
      const first = await finishes(p.api.flushBracketQueue());
      expect(s.calls).toHaveLength(1); // no 194ed97: o confirmado sai de novo até o servidor parar de responder
      expect(first).toBe(true);
      d.failWrites.clear();
      await p.fire("online");
      expect(queueOf(d)).toEqual([]); // a saída da fila ficou gravada
      expect(s.calls).toHaveLength(1);
      const again = openPage(d, s); await again.fire("load");
      expect(s.calls).toHaveLength(1);
      expect(coinsSaved(d)).toBe(300);
    }
    // b) a página fecha antes de o armazenamento voltar: a fila gravada reenvia uma vez, o
    // servidor reconhece (duplicate) e o prêmio já pago não entra de novo.
    {
      const d = makeDevice(); const s = makeServer({ final: "0:0", limit: 20 });
      const p = openPage(d, s);
      await p.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
      d.failWrites.add("truco_bracket_pending");
      const first = await finishes(p.api.flushBracketQueue());
      expect(s.calls).toHaveLength(1); // no 194ed97: o confirmado sai de novo até o servidor parar de responder
      expect(first).toBe(true);
      d.failWrites.clear();
      const reopened = openPage(d, s);
      await reopened.fire("load");
      expect(s.calls).toHaveLength(2);
      expect(queueOf(d)).toEqual([]);
      expect(coinsSaved(d)).toBe(300);
    }
  });

  it("R3-05 (P2-046-02): duas abas guardam partidas diferentes ao mesmo tempo: as duas ficam na fila", async () => {
    const d = makeDevice(); const s = makeServer();
    const a = openPage(d, s); const b = openPage(d, s);
    const fromB: Promise<unknown>[] = [];
    // A aba b grava logo depois de a aba a ler a fila (antes de a aba a gravar).
    d.onRead.set("truco_bracket_pending", () => { fromB.push(Promise.resolve(b.api.enqueueBracketResult(OWNER, DB, pay(0, 1, { winnerPlayer: PL(1), result: "lose" })))); });
    await a.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
    await Promise.all(fromB); await settle();
    expect(queueOf(d).map((e: any) => `${e.roundIndex}:${e.matchIndex}`).sort()).toEqual(["0:0", "0:1"]);
  });

  it("R3-06 (P2-046-02): uma aba guarda uma partida enquanto outra tira da fila uma confirmada: a nova não se perde", async () => {
    const d = makeDevice();
    const fromB: Promise<unknown>[] = [];
    let b!: ReturnType<typeof openPage>;
    const s = makeServer({
      final: "9:9",
      // Assim que o servidor confirma a partida da aba a, a aba b guarda outra partida, encaixada
      // logo depois da próxima leitura da fila (a da saída da partida confirmada).
      onAnswer: () => { d.onRead.set("truco_bracket_pending", () => { fromB.push(Promise.resolve(b.api.enqueueBracketResult(OWNER, DB, pay(0, 1, { winnerPlayer: PL(1), result: "lose" })))); }); },
    });
    const a = openPage(d, s); b = openPage(d, s);
    await a.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
    s.steps.push("ok", "hang"); // a partida de b fica esperando o servidor: não sai da fila
    void a.api.flushBracketQueue(); await settle(); await Promise.all(fromB); await settle();
    expect(queueOf(d).map((e: any) => `${e.roundIndex}:${e.matchIndex}`)).toEqual(["0:1"]);
  });

  it("R3-07 (P2-046-04): prêmio dos Piquetes e prêmio da chave anotados ao mesmo tempo: os dois entram, uma vez cada", async () => {
    const d = makeDevice(); const s = makeServer({ final: "0:0" });
    const a = openPage(d, s); const b = openPage(d, s);
    const fromB: Promise<unknown>[] = [];
    // A aba b anota o prêmio de um torneio dos Piquetes logo depois de a aba a ler as anotações
    // para anotar o prêmio da chave.
    d.onRead.set("truco_tourney_prizes", () => { fromB.push(Promise.resolve(b.api.awardTourneyPrize({ ownerId: OWNER }, "db-77", 80))); });
    await a.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
    await a.api.flushBracketQueue(); await Promise.all(fromB); await settle();
    await b.api.applyPendingTourneyPrizes(); await a.api.applyPendingTourneyPrizes(); await settle();
    expect(coinsSaved(d)).toBe(380);
    const paid = JSON.parse(d.store.get("truco_P5")!).tourneyPrizesPaid;
    expect(paid).toContain(`${OWNER}:bracket-db-${DB}`);
    expect(paid).toContain(`${OWNER}:db-77`);
    expect(paid).toHaveLength(2);
  });

  it("R3-08 (P2-046-07): duas abas com a mesma chave, confirmada só numa: a outra passa a mostrar o resultado confirmado", async () => {
    const d = makeDevice({ storageEvents: true }); const s = makeServer({ final: "9:9", live: semis() });
    const a = openPage(d, s); const b = openPage(d, s);
    openBracket(a); openBracket(b);
    a.ctx.BRACKET.rounds[0].matches[0].winner = P_EU; // a aba a terminou a partida
    await a.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
    await a.api.flushBracketQueue(); await settle();
    expect(queueOf(d)).toEqual([]);
    expect(b.ctx.BRACKET.rounds[0].matches[0].winner?.id).toBe(0);
    expect(b.ctx.BRACKET.rounds[0].matches[1].winner).toBeNull();
  });

  it("R3-09 (P2-046-07): tentar jogar numa aba a partida já confirmada pela outra (já fora da fila): recusa e mostra o resultado", async () => {
    const d = makeDevice(); // o aviso entre abas ainda não chegou à aba b
    const s = makeServer({ final: "9:9", live: semis() });
    const a = openPage(d, s); const b = openPage(d, s);
    openBracket(a); openBracket(b);
    a.ctx.BRACKET.rounds[0].matches[0].winner = P_EU;
    await a.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
    await a.api.flushBracketQueue(); await settle();
    expect(queueOf(d)).toEqual([]);
    b.api.playBracketMatch(0, 0);
    expect(b.started).toHaveLength(0);
    expect(b.toasts).toContain("Esta partida já foi confirmada.");
    expect(b.ctx.BRACKET.rounds[0].matches[0].winner?.id).toBe(0);
    b.api.playBracketMatch(0, 1); // a outra semifinal continua jogável
    expect(b.started).toHaveLength(1);
    expect(s.calls).toHaveLength(1);
  });

  it("R3-10 (P3-046-06): respostas com a estrutura interna inválida não confirmam nada: o resultado fica e a tela não muda", async () => {
    const bad: unknown[] = [
      { status: "active", bracketData: { rounds: [] } },
      { status: "active", bracketData: { rounds: [{ name: "x", matches: "x" }] } },
      { status: "active", bracketData: { rounds: [{ name: "x", matches: [] }] } },
      { status: "active", bracketData: { rounds: [{ name: "x", matches: [{ p1: null, p2: PL(1), winner: null }] }] } },
      { status: "active", bracketData: { rounds: [{ name: "x", matches: [{ p1: { name: "sem id" }, p2: PL(1), winner: null }] }] } },
      { status: "active", bracketData: { rounds: [{ name: "x", matches: [{ p1: PL(0), p2: PL(1), winner: { name: "sem id" } }] }] } },
      { status: "active", bracketData: { rounds: [null] } },
    ];
    for (const reply of bad) {
      const d = makeDevice(); const s = makeServer({ final: "9:9", limit: 20 });
      const p = openPage(d, s); openBracket(p);
      s.steps.push(...Array(6).fill({ reply }));
      await p.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
      expect(await finishes(p.api.flushBracketQueue())).toBe(true);
      expect(queueOf(d)).toHaveLength(1);
      expect(p.ctx.BRACKET.rounds[0].name).toBe("Semifinal");
      expect(p.ctx.BRACKET.rounds[0].matches).toHaveLength(2);
      await p.fire("online"); // depois o servidor responde certo
      expect(queueOf(d)).toEqual([]);
    }
  });

  it("R3-11 (P3-046-06): chave terminada sem prêmio válido não sai da fila; prêmio 0 é legítimo e conclui", async () => {
    for (const coinsAwarded of [undefined, null, "200", -5, Number.NaN]) {
      const d = makeDevice(); const s = makeServer({ final: "0:0", limit: 20 });
      const p = openPage(d, s);
      s.steps.push(...Array(6).fill({ reply: { status: "completed", bracketData: { rounds: roundsNamed() }, coinsAwarded, duplicate: false } }));
      await p.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
      expect(await finishes(p.api.flushBracketQueue())).toBe(true);
      expect(queueOf(d)).toHaveLength(1);
      expect(p.ctx.TT_P.coins).toBe(100);
      await p.fire("online"); // o servidor responde com o prêmio
      expect(queueOf(d)).toEqual([]);
      expect(p.ctx.TT_P.coins).toBe(300);
    }
    const d = makeDevice(); const s = makeServer({ final: "0:0", prize: 0 });
    const p = openPage(d, s);
    await p.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
    await p.api.flushBracketQueue(); await settle();
    expect(queueOf(d)).toEqual([]);
    expect(p.ctx.TT_P.coins).toBe(100);
    expect(p.ctx.TT_P.tourneyPrizesPaid).toContain(`${OWNER}:bracket-db-${DB}`);
  });

  it("R3-12 (P3-046-08): a tela do campeão desenhada várias vezes (e depois de recarregar) conta o título uma vez", async () => {
    const d = makeDevice(); const s = makeServer();
    const champ = () => [{ name: "Final", matches: [{ p1: P_EU, p2: PL(2), winner: P_EU, score: "12×3" }] }];
    const p = openPage(d, s, { render: true });
    p.ctx.TT_P = { coins: 100, tourneyPrizesPaid: [], name: "Eu", advStats: { tourneyWins: 4 } };
    p.ctx.BRACKET = { size: 2, name: "Torneio", ownerId: OWNER, dbId: DB, players: [P_EU, PL(2)], currentMatch: null, rounds: champ() };
    for (let i = 0; i < 3; i++) p.api.renderBracketInner();
    expect(p.ctx.TT_P.advStats.tourneyWins).toBe(5);
    expect(p.el("bracket-actions-inner").innerHTML).toContain("Novo Torneio");
    const again = openPage(d, s, { render: true }); // recarregou: perfil do aparelho, mesma chave
    again.ctx.BRACKET = { size: 2, name: "Torneio", ownerId: OWNER, dbId: DB, players: [P_EU, PL(2)], currentMatch: null, rounds: champ() };
    again.api.renderBracketInner(); again.api.renderBracketInner();
    expect(again.ctx.TT_P.advStats.tourneyWins).toBe(5);
    // Outra chave ganha conta de novo (a regra não muda).
    again.ctx.BRACKET = { size: 2, name: "Outro", ownerId: OWNER, dbId: DB + 1, players: [P_EU, PL(2)], currentMatch: null, rounds: champ() };
    again.api.renderBracketInner();
    expect(again.ctx.TT_P.advStats.tourneyWins).toBe(6);
  });

  it("R3-13: falhas de gravação com troca de conta: nada é reenviado na outra conta, e de volta à dona o confirmado não volta a sair", async () => {
    const d = makeDevice(); const s = makeServer({ final: "0:0", limit: 20 });
    let switched = false; // outra conta entra durante a (primeira) espera do reenvio
    const p = openPage(d, s, { onWait: () => { if (!switched) { switched = true; d.me = 9; } } });
    await p.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
    d.failWrites.add("truco_bracket_pending");
    s.steps.push("down");
    const ended = await finishes(p.api.flushBracketQueue());
    expect(s.calls).toHaveLength(1); // no 194ed97: o mesmo resultado sai de novo até o servidor parar de responder
    expect(ended).toBe(true);
    await p.fire("online"); p.api.onTourneyAccountChanged(); await settle(); // conta 9
    expect(s.calls).toHaveLength(1);
    expect(p.ctx.TT_P.coins).toBe(100);
    d.me = OWNER; // a dona volta, a fila ainda sem gravar
    p.api.onTourneyAccountChanged(); await settle();
    expect(s.calls).toHaveLength(2); // no 194ed97: o confirmado sai de novo até o servidor parar de responder
    expect(p.ctx.TT_P.coins).toBe(300);
    for (let i = 0; i < 3; i++) { await p.fire("online"); p.api.onTourneyAccountChanged(); await settle(); }
    expect(s.calls).toHaveLength(2);
    d.failWrites.clear(); await p.fire("online");
    expect(queueOf(d)).toEqual([]);
    expect(s.calls).toHaveLength(2);
    expect(coinsSaved(d)).toBe(300);
  });

  it("R3-14: sem Web Locks o comportamento é explícito: modo 'só esta aba', aviso no console e a aba continua serializada", async () => {
    const d = makeDevice({ noLocks: true }); const s = makeServer({ final: "0:0" });
    const p = openPage(d, s);
    await p.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
    await Promise.all([p.api.flushBracketQueue(), p.api.flushBracketQueue(), p.api.applyPendingTourneyPrizes()]); await settle();
    const warn = p.warnings.filter(w => w.includes("Trava entre abas indisponível"));
    expect(warn).toHaveLength(1);
    expect(warn[0]).toContain("só dentro desta aba");
    expect(p.api.deviceLockMode?.()).toBe("tab-only");
    expect(s.calls).toHaveLength(1); // dentro da aba, um envio por vez
    expect(coinsSaved(d)).toBe(300);
    expect(d.lockNames).toEqual([]); // nenhuma trava do navegador foi pedida
  });
});
