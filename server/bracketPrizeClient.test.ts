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
  function dynamicRounds() {
    const [fr] = final.split(":").map(Number);
    let last = fr;
    for (const key of recorded.keys()) last = Math.max(last, Number(key.split(":")[0]));
    const out: any[] = [];
    for (let r = 0; r <= last; r++) {
      let n = r === last ? 1 : 2;
      for (const key of recorded.keys()) { const [rr, mm] = key.split(":").map(Number); if (rr === r) n = Math.max(n, mm + 1); }
      const matches = [];
      for (let m = 0; m < n; m++) {
        const w: any = winners.get(`${r}:${m}`);
        const other = PL(100 + r * 10 + m);
        matches.push(w ? { p1: { ...w }, p2: other, winner: { ...w }, score: recorded.get(`${r}:${m}`) } : { p1: PL(50 + r * 10 + m), p2: other, winner: null });
      }
      out.push({ name: r === last ? "Final" : `Rodada ${r + 1}`, matches });
    }
    return out;
  }
  function answer(p: any) {
    const k = `${p.roundIndex}:${p.matchIndex}`;
    const duplicate = recorded.has(k);
    if (!duplicate) { recorded.set(k, p.score); winners.set(k, p.winnerPlayer); }
    const done = recorded.has(final) || completedIds.has(p.tournamentId);
    // Sem chave dada: a chave é montada a partir do que foi gravado, no formato e na regra do
    // servidor (cada partida gravada tem o vencedor enviado como um dos dois jogadores; a
    // última rodada é a final, de uma partida; "completed" quando ela está decidida).
    let rounds: any[] = opts.rounds ?? dynamicRounds();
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
// noLocks: navegador sem Web Locks. noChannel: navegador sem BroadcastChannel.
// A trava imita a do navegador: exclusiva (em fila) ou compartilhada, com query() e liberada
// quando a aba que a segura fecha (closePage).
function makeDevice(opts: { storageEvents?: boolean; noLocks?: boolean; noChannel?: boolean } = {}) {
  const store = new Map<string, string>();
  const onRead = new Map<string, () => void>();
  const pages: Array<{ id: number; dispatch: (key: string) => void; closed?: boolean }> = [];
  const failWrites = new Set<string>();
  const chains = new Map<string, Promise<unknown>>();
  const lockNames: string[] = [];
  const held: Array<{ name: string; mode: string; page: number }> = [];
  const channels: Array<{ page: number; name: string; inst: any }> = [];
  // queryGate: a próxima consulta de travas espera esta função terminar.
  // holdChannel: as mensagens do canal ficam retidas (entrega atrasada) até releaseChannel().
  const hooks: { queryGate: null | (() => Promise<void>); holdChannel: boolean; held: Array<() => void> } = { queryGate: null, holdChannel: false, held: [] };
  const releaseChannel = () => { hooks.holdChannel = false; const q = hooks.held.splice(0); for (const f of q) f(); };
  function request(page: number, name: string, a: any, b?: any) {
    const options = typeof a === "function" ? {} : (a ?? {});
    const cb: () => unknown = typeof a === "function" ? a : b;
    lockNames.push(name);
    const hold = { name, mode: options.mode ?? "exclusive", page };
    const runHeld = () => {
      held.push(hold);
      const out = Promise.resolve().then(() => cb());
      const drop = () => { const i = held.indexOf(hold); if (i >= 0) held.splice(i, 1); };
      out.then(drop, drop);
      return out;
    };
    if (hold.mode === "shared") return runHeld();
    const prev = chains.get(name) ?? Promise.resolve();
    const run = prev.then(runHeld);
    chains.set(name, run.catch(() => {}));
    return run;
  }
  const locksFor = (page: number) => ({
    request: (name: string, a: any, b?: any) => request(page, name, a, b),
    query: async () => {
      // Rodada 5: a consulta pode ficar pendente numa promessa controlada pelo teste.
      const gate = hooks.queryGate; if (gate) { hooks.queryGate = null; await gate(); }
      return { held: held.map(h => ({ name: h.name, mode: h.mode })), pending: [] };
    },
  });
  const locks = locksFor(-1);
  // A aba fecha: as travas que ela segura caem e ela não recebe mais avisos.
  const closePage = (page: number) => {
    for (let i = held.length - 1; i >= 0; i--) if (held[i].page === page) { if (held[i].mode === "exclusive") chains.delete(held[i].name); held.splice(i, 1); }
    const pg = pages.find(p => p.id === page); if (pg) pg.closed = true;
    for (let i = channels.length - 1; i >= 0; i--) if (channels[i].page === page) channels.splice(i, 1);
  };
  return { store, failWrites, locks, locksFor, held, channels, closePage, lockNames, onRead, pages, opts, hooks, releaseChannel, me: 7 as number | null | undefined };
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
        if (device.opts.storageEvents) for (const other of device.pages) if (other.id !== pageId && !other.closed) other.dispatch(k);
      },
    },
    navigator: device.opts.noLocks ? {} : { locks: device.locksFor(pageId) },
    BroadcastChannel: device.opts.noChannel ? undefined : class {
      onmessage: ((e: { data: unknown }) => void) | null = null;
      constructor(public name: string) { device.channels.push({ page: pageId, name, inst: this }); }
      postMessage(m: unknown) {
        const data = JSON.parse(JSON.stringify(m));
        for (const c of device.channels) if (c.page !== pageId && c.name === this.name) {
          const deliver = () => { if (device.channels.includes(c)) c.inst.onmessage?.({ data }); };
          if (device.hooks.holdChannel) device.hooks.held.push(deliver); else setImmediate(deliver);
        }
      }
    },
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
      d.closePage(0);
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
      res.bracketData.rounds[0].name = `após ${q.matchIndex}`;
      return res;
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
    await p.api.enqueueBracketResult(OWNER, DB, pay(0, 1, { result: "lose", winnerPlayer: m(2) })); // J2 venceu (como na chave)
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
      { status: 200, body: { result: { data: { json: { status: "completed", coinsAwarded: 200, duplicate: false, bracketData: { rounds: [{ name: "Final", matches: [{ p1: { id: 0, name: "Eu" }, p2: PL(1), winner: { id: 0, name: "Eu" }, score: "12×4" }] }] } } } } } },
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
      d.closePage(0); // a página fechou (a trava de parada dela cai junto, como no navegador)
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
    await settle(); // a contagem grava sob a trava do perfil (rodada 4)
    expect(p.ctx.TT_P.advStats.tourneyWins).toBe(5);
    expect(p.el("bracket-actions-inner").innerHTML).toContain("Novo Torneio");
    const again = openPage(d, s, { render: true }); // recarregou: perfil do aparelho, mesma chave
    again.ctx.BRACKET = { size: 2, name: "Torneio", ownerId: OWNER, dbId: DB, players: [P_EU, PL(2)], currentMatch: null, rounds: champ() };
    again.api.renderBracketInner(); again.api.renderBracketInner(); await settle();
    expect(again.ctx.TT_P.advStats.tourneyWins).toBe(5);
    // Outra chave ganha conta de novo (a regra não muda).
    again.ctx.BRACKET = { size: 2, name: "Outro", ownerId: OWNER, dbId: DB + 1, players: [P_EU, PL(2)], currentMatch: null, rounds: champ() };
    again.api.renderBracketInner(); await settle();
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

// ── Rodada 4 do GPT no PR #46: P2-046-09, P2-046-10, P3-046-11 e P3-046-12 ──
// Mesmo método da rodada 3: os testes rodam iguais no head 11ef335 e falham lá pelo defeito.
const finalOnly = () => [{ name: "Final", matches: [{ p1: P_EU, p2: PL(3), winner: null }] }];
const profileSaved = (d: Device) => JSON.parse(d.store.get("truco_P5") ?? "{}");
const stateSaved = (d: Device) => JSON.parse(d.store.get("truco_bracket_state") ?? "{}")[`${OWNER}:${DB}`];
const champBracket = (dbId: number) => ({ size: 2, name: `Torneio ${dbId}`, ownerId: OWNER, dbId, players: [P_EU, PL(2)], currentMatch: null,
  rounds: [{ name: "Final", matches: [{ p1: P_EU, p2: PL(2), winner: P_EU, score: "12×3" }] }] });
const seedProfile = (d: Device, extra: Record<string, unknown> = {}) =>
  d.store.set("truco_P5", JSON.stringify({ coins: 100, tourneyPrizesPaid: [], name: "Eu", advStats: { tourneyWins: 4 }, ...extra }));

describe("PR #46, rodada 4: estado confirmado, parada entre abas, resposta do servidor e título de campeão (R4-01 a R4-15)", () => {
  it("R4-01 (P2-046-09): a gravação de truco_bracket_state falha com a fila gravando: o resultado não sai da fila e o envio para", async () => {
    const d = makeDevice(); const s = makeServer({ final: "9:9", live: semis(), limit: 20 });
    const p = openPage(d, s); openBracket(p);
    p.ctx.BRACKET.rounds[0].matches[0].winner = P_EU;
    await p.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
    d.failWrites.add("truco_bracket_state");
    expect(await finishes(p.api.flushBracketQueue())).toBe(true);
    expect(queueOf(d)).toHaveLength(1); // no 11ef335: sai da fila sem o estado confirmado gravado
    expect(s.calls).toHaveLength(1);
    expect(stateSaved(d)).toBeUndefined();
    expect(p.warnings.some(w => w.includes("estado confirmado"))).toBe(true);
  });

  it("R4-02 (P2-046-09): durante essa falha, a outra aba tenta jogar a partida confirmada: recusada", async () => {
    const d = makeDevice(); const s = makeServer({ final: "9:9", live: semis(), limit: 20 });
    const a = openPage(d, s); const b = openPage(d, s);
    openBracket(a); openBracket(b);
    a.ctx.BRACKET.rounds[0].matches[0].winner = P_EU;
    await a.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
    d.failWrites.add("truco_bracket_state");
    await a.api.flushBracketQueue(); await settle();
    b.api.playBracketMatch(0, 0);
    expect(b.started).toHaveLength(0); // no 11ef335: a aba b joga de novo a partida confirmada
    expect(b.toasts.some(t => t.includes("esperando o servidor confirmar") || t.includes("já foi confirmada"))).toBe(true);
    b.api.playBracketMatch(0, 1); // a outra semifinal continua jogável
    expect(b.started).toHaveLength(1);
  });

  it("R4-03 (P2-046-09): o armazenamento volta: o estado grava, o resultado sai da fila e o prêmio não entra duas vezes", async () => {
    const d = makeDevice({ storageEvents: true }); const s = makeServer({ final: "0:0", live: finalOnly(), limit: 20 });
    const a = openPage(d, s); const b = openPage(d, s);
    for (const pg of [a, b]) pg.ctx.BRACKET = { size: 2, name: "Torneio", ownerId: OWNER, dbId: DB, players: [], currentMatch: null, rounds: finalOnly() };
    await a.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
    d.failWrites.add("truco_bracket_state");
    await a.api.flushBracketQueue(); await settle();
    expect(coinsSaved(d)).toBe(300); // o prêmio foi anotado e aplicado antes
    expect(queueOf(d)).toHaveLength(1); // no 11ef335: já saiu da fila sem o estado
    d.failWrites.clear();
    await b.fire("online"); await a.fire("online");
    expect(queueOf(d)).toEqual([]);
    expect(stateSaved(d)?.rounds[0].matches[0].winner.id).toBe(0);
    expect(coinsSaved(d)).toBe(300);
    expect(a.ctx.TT_P.coins).toBe(300); expect(b.ctx.TT_P.coins).toBe(300);
    expect(profileSaved(d).tourneyPrizesPaid.filter((k: string) => k === `${OWNER}:bracket-db-${DB}`)).toHaveLength(1);
    expect(s.calls).toHaveLength(2); // o reenvio único volta como duplicate
    b.api.playBracketMatch(0, 0);
    expect(b.started).toHaveLength(0);
  });

  it("R4-04 (P2-046-10): recusa definitiva com a marca sem gravar; outra aba tenta enviar: não envia (com Web Locks e canal, só trava, só canal)", async () => {
    for (const opts of [{}, { noChannel: true }, { noLocks: true }]) {
      const d = makeDevice(opts); const s = makeServer({ final: "9:9", live: semis(), limit: 20 });
      const a = openPage(d, s); const b = openPage(d, s);
      openBracket(a); openBracket(b);
      await a.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
      d.failWrites.add("truco_bracket_pending");
      s.steps.push({ code: "CONFLICT" });
      await a.api.flushBracketQueue(); await settle();
      expect(s.calls).toHaveLength(1);
      expect(await finishes(b.api.flushBracketQueue())).toBe(true);
      await b.fire("online"); await b.fire("load");
      expect(s.calls).toHaveLength(1); // no 11ef335: a aba b reenvia o resultado recusado
      if (!(opts as any).noChannel) {
        expect(b.api.bracketMatchBlocked(0, 1)).toBe("Um resultado desta chave ficou guardado para conferência.");
      }
    }
  });

  it("R4-05 (P2-046-10): o diário compartilhado se recupera e a marca de conflito fica gravada (também com a aba que falhou já fechada)", async () => {
    // a) a aba que falhou volta a gravar
    {
      const d = makeDevice(); const s = makeServer({ final: "9:9", live: semis(), limit: 20 });
      const a = openPage(d, s); const b = openPage(d, s);
      openBracket(a); openBracket(b);
      await a.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
      d.failWrites.add("truco_bracket_pending");
      s.steps.push({ code: "CONFLICT" });
      await a.api.flushBracketQueue(); await settle();
      await b.api.flushBracketQueue(); await settle();
      d.failWrites.clear();
      await a.fire("online"); await settle();
      expect(queueOf(d)).toHaveLength(1);
      expect(queueOf(d)[0].conflict.code).toBe("CONFLICT");
      expect(d.held.filter(h => h.name === "truco_bracket_halt")).toEqual([]); // ninguém segue parado
      const c = openPage(d, s); openBracket(c); await c.fire("load");
      expect(s.calls).toHaveLength(1); // no 11ef335: a aba b já tinha reenviado o recusado
      expect(c.api.bracketMatchBlocked(0, 1)).toBe("Um resultado desta chave ficou guardado para conferência.");
    }
    // b) a aba que falhou fecha antes de voltar a gravar: a outra aba recebeu o diário e o grava
    {
      const d = makeDevice(); const s = makeServer({ final: "9:9", live: semis(), limit: 20 });
      const a = openPage(d, s); const b = openPage(d, s);
      openBracket(a); openBracket(b);
      await a.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
      d.failWrites.add("truco_bracket_pending");
      s.steps.push({ code: "CONFLICT" });
      await a.api.flushBracketQueue(); await settle();
      d.closePage(0);
      d.failWrites.clear();
      await b.fire("online"); await settle();
      expect(s.calls).toHaveLength(1); // no 11ef335: a aba b reenvia o recusado
      expect(queueOf(d)[0]?.conflict?.code).toBe("CONFLICT");
    }
  });

  // Respostas estruturalmente válidas que não confirmam o que foi enviado (P3-046-11): o
  // resultado fica na fila, nada é pago, a tela não muda; depois a resposta certa conclui.
  async function rejects(reply: unknown, opts: { payload?: any; final?: string; live?: any[]; after?: number } = {}) {
    const d = makeDevice(); const s = makeServer({ final: opts.final ?? "9:9", live: opts.live ?? semis(), limit: 40 });
    const p = openPage(d, s); openBracket(p);
    s.steps.push(...Array(6).fill({ reply }));
    await p.api.enqueueBracketResult(OWNER, DB, opts.payload ?? pay(0, 0));
    expect(await finishes(p.api.flushBracketQueue())).toBe(true);
    const kept = queueOf(d).length;
    const coins = p.ctx.TT_P.coins;
    const shown = JSON.stringify(p.ctx.BRACKET.rounds);
    await p.fire("online");
    return { kept, coins, shown, after: { queue: queueOf(d).length, coins: p.ctx.TT_P.coins } };
  }
  const withWinners = (w: Array<unknown>) => { const r = semis() as any[]; r[0].matches.forEach((m: any, i: number) => { m.winner = w[i] ?? null; if (w[i]) m.score = "12×4"; }); return r; };

  it("R4-06 (P3-046-11): resposta válida na estrutura em que a partida enviada continua sem vencedor: não confirma", async () => {
    const r = await rejects({ status: "active", bracketData: { rounds: semis() }, duplicate: false });
    expect(r.kept).toBe(1); // no 11ef335: sai da fila
    expect(r.shown).toBe(JSON.stringify(semis()));
    expect(r.after.queue).toBe(0);
  });

  it("R4-07 (P3-046-11): vencedor que não joga a partida: não confirma", async () => {
    for (const w of [[PL(99)], [P_EU, PL(3)]]) { // na partida enviada; e em outra partida da chave
      const r = await rejects({ status: "active", bracketData: { rounds: withWinners(w) }, duplicate: false });
      expect(r.kept).toBe(1); // no 11ef335: sai da fila
      expect(r.after.queue).toBe(0);
    }
    // vencedor da partida enviada diferente do enviado (mesmo sendo jogador dela)
    const r = await rejects({ status: "active", bracketData: { rounds: withWinners([PL(3)]) }, duplicate: false });
    expect(r.kept).toBe(1);
  });

  it("R4-08 (P3-046-11): 'completed' incoerente com a chave (final por decidir) e 'active' com a final decidida: não confirmam nem pagam", async () => {
    const a = await rejects({ status: "completed", bracketData: { rounds: withWinners([P_EU]) }, coinsAwarded: 200, duplicate: false });
    expect(a.kept).toBe(1); // no 11ef335: sai da fila e paga 200
    expect(a.coins).toBe(100);
    expect(a.after.coins).toBe(100); // a chave real segue ativa: sem prêmio
    const decided = [{ name: "Final", matches: [{ p1: P_EU, p2: PL(3), winner: P_EU, score: "12×4" }] }];
    const b = await rejects({ status: "active", bracketData: { rounds: decided }, duplicate: false });
    expect(b.kept).toBe(1);
    expect(b.after.queue).toBe(0);
  });

  it("R4-09 (P3-046-11): resposta sem a partida enviada: não confirma", async () => {
    const live = [...semis(), { name: "Final", matches: [{ p1: P_EU, p2: PL(1), winner: null }] }];
    const r = await rejects({ status: "active", bracketData: { rounds: withWinners([P_EU, PL(1)]) }, duplicate: false },
      { payload: pay(1, 0), final: "1:0", live });
    expect(r.kept).toBe(1); // no 11ef335: sai da fila
    expect(r.after).toEqual({ queue: 0, coins: 300 }); // a resposta certa conclui e paga uma vez
  });

  it("R4-10 (P3-046-12): duas abas contam dois títulos diferentes ao mesmo tempo: +2", async () => {
    const d = makeDevice(); const s = makeServer(); seedProfile(d);
    const a = openPage(d, s, { render: true }); const b = openPage(d, s, { render: true });
    a.ctx.BRACKET = champBracket(42); b.ctx.BRACKET = champBracket(43);
    a.api.renderBracketInner(); b.api.renderBracketInner(); await settle();
    const saved = profileSaved(d);
    expect(saved.advStats.tourneyWins).toBe(6); // no 11ef335: 5 (uma aba grava por cima da outra)
    expect([...saved.bracketChampionsCounted].sort()).toEqual(["db-42", "db-43"]);
    a.api.renderBracketInner(); b.api.renderBracketInner(); await settle();
    expect(profileSaved(d).advStats.tourneyWins).toBe(6);
  });

  it("R4-11 (P3-046-12): duas abas mostram o mesmo título ao mesmo tempo: +1 (sem perder o título que uma delas já tinha contado)", async () => {
    const d = makeDevice(); const s = makeServer(); seedProfile(d);
    const a = openPage(d, s, { render: true }); const b = openPage(d, s, { render: true });
    b.ctx.BRACKET = champBracket(43); b.api.renderBracketInner(); await settle(); // b já tinha contado outro título
    a.ctx.BRACKET = champBracket(42); b.ctx.BRACKET = champBracket(42);
    b.api.renderBracketInner(); a.api.renderBracketInner(); await settle();
    const saved = profileSaved(d);
    expect(saved.advStats.tourneyWins).toBe(6); // 4 + 43 + 42; no 11ef335: 5
    expect([...saved.bracketChampionsCounted].sort()).toEqual(["db-42", "db-43"]);
    expect(a.ctx.TT_P.advStats.tourneyWins).toBe(6);
  });

  it("R4-12 (P3-046-12): a gravação do perfil falha, volta, e a tela é desenhada de novo: o título conta uma vez e fica gravado", async () => {
    const d = makeDevice(); const s = makeServer(); seedProfile(d);
    const p = openPage(d, s, { render: true });
    p.ctx.BRACKET = champBracket(42);
    d.failWrites.add("truco_P5");
    p.api.renderBracketInner(); p.api.renderBracketInner(); await settle();
    expect(profileSaved(d).advStats.tourneyWins).toBe(4);
    d.failWrites.clear();
    p.api.renderBracketInner(); await settle();
    expect(profileSaved(d).advStats.tourneyWins).toBe(5); // no 11ef335: 4 (marcado como contado sem gravar)
    expect(profileSaved(d).bracketChampionsCounted).toEqual(["db-42"]);
    p.api.renderBracketInner(); await settle();
    const again = openPage(d, s, { render: true }); again.ctx.BRACKET = champBracket(42);
    again.api.renderBracketInner(); await settle();
    expect(profileSaved(d).advStats.tourneyWins).toBe(5);
    expect(p.ctx.TT_P.advStats.tourneyWins).toBe(5);
  });

  it("R4-13 (P3-046-12): título contado ao mesmo tempo que a entrega do prêmio: saldo, títulos, marcas e demais campos ficam", async () => {
    for (const titleFirst of [true, false]) {
      const d = makeDevice(); const s = makeServer({ final: "0:0" });
      seedProfile(d, { tourneyPrizesPaid: [`${OWNER}:db-77`], bracketChampionsCounted: ["db-5"], cosmetic: "chapeu" });
      const a = openPage(d, s); const b = openPage(d, s, { render: true });
      b.ctx.BRACKET = champBracket(DB);
      await a.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
      if (titleFirst) { b.api.renderBracketInner(); await a.api.flushBracketQueue(); }
      else { const f = a.api.flushBracketQueue(); b.api.renderBracketInner(); await f; }
      await settle();
      const saved = profileSaved(d);
      expect(saved.coins).toBe(300); // no 11ef335: a outra aba grava o saldo velho (100)
      expect(saved.advStats.tourneyWins).toBe(5); // no 11ef335: a entrega grava o total velho (4)
      expect([...saved.tourneyPrizesPaid].sort()).toEqual([`${OWNER}:bracket-db-${DB}`, `${OWNER}:db-77`]);
      expect([...saved.bracketChampionsCounted].sort()).toEqual(["db-42", "db-5"]);
      expect(saved.cosmetic).toBe("chapeu");
    }
  });

  it("R4-14: troca de conta durante a recuperação: nada sai pela outra conta, nada é contado nela; de volta à dona, conclui uma vez", async () => {
    const d = makeDevice(); const s = makeServer({ final: "0:0", limit: 20 }); seedProfile(d);
    const p = openPage(d, s, { render: true });
    await p.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
    d.failWrites.add("truco_bracket_state");
    await p.api.flushBracketQueue(); await settle();
    expect(queueOf(d)).toHaveLength(1);
    d.me = 9; // outra conta entra
    d.failWrites.clear();
    await p.fire("online"); p.api.onTourneyAccountChanged(); await settle();
    expect(s.calls).toHaveLength(1);
    expect(queueOf(d)).toHaveLength(1);
    // Rodada 5 (P3-046-15): o título desta chave já foi contado quando o servidor confirmou a
    // final, ainda com a dona conectada (antes era só no desenho da tela). A outra conta não
    // conta nada: nem esta chave de novo, nem outra chave da dona desenhada na tela.
    expect(profileSaved(d).advStats.tourneyWins).toBe(5);
    p.ctx.BRACKET = champBracket(DB); p.api.renderBracketInner(); await settle();
    p.ctx.BRACKET = champBracket(DB + 1); p.api.renderBracketInner(); await settle();
    expect(profileSaved(d).advStats.tourneyWins).toBe(5); // título da dona não conta na outra conta
    d.me = OWNER; // a dona volta
    p.api.onTourneyAccountChanged(); await settle();
    expect(s.calls).toHaveLength(2); // no 11ef335: 1 (já tinha saído da fila sem o estado)
    expect(queueOf(d)).toEqual([]);
    expect(stateSaved(d)?.status).toBe("completed");
    expect(coinsSaved(d)).toBe(300);
    p.api.renderBracketInner(); p.api.renderBracketInner(); await settle();
    expect(profileSaved(d).advStats.tourneyWins).toBe(6); // a outra chave, agora com a dona
    p.ctx.BRACKET = champBracket(DB); p.api.renderBracketInner(); await settle();
    expect(profileSaved(d).advStats.tourneyWins).toBe(6); // esta chave, uma vez só
  });

  it("R4-15 (P3-046-11): respostas legítimas do servidor continuam aceitas: duplicate, prêmio 0 e chave trocada (abandoned) no reenvio", async () => {
    // duplicate com o mesmo vencedor e placar (resposta perdida, reenviada)
    {
      const d = makeDevice(); const s = makeServer({ final: "0:0", live: finalOnly() });
      const p = openPage(d, s);
      s.steps.push("lost");
      await p.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
      await p.api.flushBracketQueue(); await settle();
      expect(queueOf(d)).toEqual([]); expect(coinsSaved(d)).toBe(300); expect(s.calls).toHaveLength(2);
    }
    // chave terminada com prêmio 0 (jogador eliminado: as vitórias dele valem 0)
    {
      const d = makeDevice(); const s = makeServer({ final: "0:0", live: finalOnly(), prize: 0 });
      const p = openPage(d, s);
      await p.api.enqueueBracketResult(OWNER, DB, pay(0, 0, { result: "lose", winnerPlayer: PL(3), score: "4×12", scorePlayer: 4, scoreOpponent: 12 }));
      await p.api.flushBracketQueue(); await settle();
      expect(queueOf(d)).toEqual([]); expect(p.ctx.TT_P.coins).toBe(100);
      expect(p.ctx.TT_P.tourneyPrizesPaid).toContain(`${OWNER}:bracket-db-${DB}`);
    }
    // reenvio de uma partida de chave que o jogador trocou por outra: o servidor devolve a chave
    // como está, status "abandoned", duplicate: confirma a partida, sem prêmio
    {
      const d = makeDevice(); const s = makeServer({ final: "9:9", live: semis() });
      const p = openPage(d, s); openBracket(p);
      const rounds = withWinners([P_EU]);
      s.steps.push(...Array(6).fill({ reply: { status: "abandoned", bracketData: { rounds }, duplicate: true } })); // toda tentativa
      await p.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
      await p.api.flushBracketQueue(); await settle();
      expect(queueOf(d)).toEqual([]); expect(p.ctx.TT_P.coins).toBe(100); // no 11ef335: "abandoned" é recusado e o resultado fica preso
      expect(s.calls).toHaveLength(1);
      // "abandoned" sem ser reenvio não é resposta de gravação nova: não confirma
      const d2 = makeDevice(); const s2 = makeServer({ final: "9:9", live: semis(), limit: 20 });
      const p2 = openPage(d2, s2); openBracket(p2);
      s2.steps.push(...Array(6).fill({ reply: { status: "abandoned", bracketData: { rounds }, duplicate: false } }));
      await p2.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
      await p2.api.flushBracketQueue(); await settle();
      expect(queueOf(d2)).toHaveLength(1);
    }
  });
});

// ── Rodada 5 do GPT no PR #46: P2-046-13, P2-046-14 e P3-046-15 ──
// Os testes rodam iguais no head 6918151 e falham lá pelo defeito.
describe("PR #46, rodada 5: conta trocada durante a espera, diário atrasado e título pendente (R5-01 a R5-09)", () => {
  it("R5-01 (P2-046-13): a conta muda enquanto a consulta da trava está pendente: nenhuma requisição sai e a pendência fica intacta", async () => {
    const d = makeDevice(); const s = makeServer({ final: "9:9", live: semis() });
    const p = openPage(d, s); openBracket(p);
    await p.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
    let release!: () => void; let asked = false;
    d.hooks.queryGate = () => { asked = true; return new Promise<void>(r => { release = r; }); };
    const run = p.api.flushBracketQueue();
    await settle();
    expect(asked).toBe(true); // a consulta da trava está pendente
    d.me = 9; // troca de conta durante a consulta
    release(); await run; await settle();
    expect(s.calls).toHaveLength(0); // no 6918151: o resultado da conta 7 sai com a conta 9 conectada
    expect(queueOf(d)).toHaveLength(1);
    expect(queueOf(d)[0].conflict).toBeUndefined();
    d.me = OWNER; p.api.onTourneyAccountChanged(); await settle();
    expect(s.calls).toHaveLength(1); // de volta à dona, sai uma vez
    expect(queueOf(d)).toEqual([]);
  });

  it("R5-02 (P2-046-13): a conta muda durante a requisição e a resposta é uma recusa: a pendência não é marcada como conflito", async () => {
    const d = makeDevice(); const s = makeServer({ final: "9:9", live: semis() });
    const p = openPage(d, s); openBracket(p);
    await p.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
    const mutate = s.mutate.bind(s);
    let first = true;
    s.mutate = async (name: string, payload: any) => {
      if (first) { first = false; d.me = 9; s.calls.push({ name, p: payload }); throw Object.assign(new Error("Acesso negado."), { code: "FORBIDDEN", httpStatus: 403 }); }
      return mutate(name, payload);
    };
    await p.api.flushBracketQueue(); await settle();
    expect(queueOf(d)).toHaveLength(1);
    expect(queueOf(d)[0].conflict).toBeUndefined(); // no 6918151: marcada como conflito e a chave trava
    d.me = OWNER; p.api.onTourneyAccountChanged(); await settle();
    expect(queueOf(d)).toEqual([]); // a dona volta e o resultado sai normalmente
    expect(s.calls).toHaveLength(2);
  });

  it("R5-03 (P2-046-14): inclusão do diário entregue atrasada depois de o resultado ser confirmado e tirado da fila: não volta", async () => {
    const d = makeDevice(); const s = makeServer({ final: "9:9", live: semis(), limit: 20 });
    const a = openPage(d, s); const b = openPage(d, s);
    openBracket(a); openBracket(b);
    d.hooks.holdChannel = true; // o canal atrasa as mensagens
    d.failWrites.add("truco_bracket_pending");
    await a.api.enqueueBracketResult(OWNER, DB, pay(0, 0)); // não grava: vai pelo diário (mensagem retida)
    d.failWrites.clear();
    await a.api.flushBracketQueue(); await settle(); // grava o diário, envia, confirma, tira da fila
    expect(queueOf(d)).toEqual([]);
    expect(s.calls).toHaveLength(1);
    d.releaseChannel(); await settle(); // a mensagem antiga chega agora à aba b
    await b.fire("online"); await b.fire("load");
    expect(queueOf(d)).toEqual([]); // no 6918151: a aba b põe o resultado confirmado de volta na fila
    expect(b.api.readBracketQueue()).toEqual([]);
    expect(s.calls).toHaveLength(1); // e não reenvia
  });

  it("R5-04 (P2-046-14): aba suspensa que acorda com o diário velho depois da confirmação: não ressuscita nada", async () => {
    const d = makeDevice(); const s = makeServer({ final: "0:0", live: finalOnly(), limit: 20 });
    const a = openPage(d, s); const b = openPage(d, s);
    for (const pg of [a, b]) pg.ctx.BRACKET = { size: 2, name: "Torneio", ownerId: OWNER, dbId: DB, players: [], currentMatch: null, rounds: finalOnly() };
    d.failWrites.add("truco_bracket_pending");
    await a.api.enqueueBracketResult(OWNER, DB, pay(0, 0)); await settle(); // a aba b recebe o diário com a inclusão
    expect(b.api.readBracketQueue()).toHaveLength(1);
    d.hooks.holdChannel = true; // a aba b fica suspensa: não recebe mais nada
    d.failWrites.clear();
    await a.api.flushBracketQueue(); await settle(); // a aba a grava, envia, confirma (com prêmio) e tira da fila
    expect(queueOf(d)).toEqual([]);
    expect(coinsSaved(d)).toBe(300);
    d.hooks.holdChannel = false; d.hooks.held.length = 0; // acorda sem ter recebido os avisos
    await b.fire("online"); await settle();
    expect(queueOf(d)).toEqual([]); // no 6918151: o diário velho da aba b grava o resultado de volta
    expect(s.calls).toHaveLength(1);
    expect(coinsSaved(d)).toBe(300);
    b.api.playBracketMatch(0, 0);
    expect(b.started).toHaveLength(0);
  });

  it("R5-05 (P2-046-14): o armazenamento volta depois da confirmação, com a inclusão e a saída no diário em qualquer ordem: a saída vale", async () => {
    const d = makeDevice(); const s = makeServer({ final: "9:9", live: semis(), limit: 20 });
    const a = openPage(d, s); const b = openPage(d, s);
    openBracket(a); openBracket(b);
    await a.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
    d.failWrites.add("truco_bracket_pending");
    d.failWrites.add("truco_bracket_state");
    await a.api.flushBracketQueue(); await settle(); // confirmado no servidor; estado e fila sem gravar
    d.failWrites.delete("truco_bracket_state");
    await a.api.flushBracketQueue(); await settle(); // reenvio (duplicate): estado grava, a saída fica no diário
    expect(a.api.readBracketQueue()).toEqual([]);
    // A aba b recebe, fora de ordem, a inclusão antiga depois da saída.
    const key = `${OWNER}:${DB}:0:0`;
    const entry = { owner: OWNER, dbId: DB, roundIndex: 0, matchIndex: 0, payload: pay(0, 0) };
    for (const c of d.channels.filter(c => c.page === 1)) c.inst.onmessage({ data: { type: "journal", ops: [{ type: "remove", key }] } });
    for (const c of d.channels.filter(c => c.page === 1)) c.inst.onmessage({ data: { type: "journal", ops: [{ type: "add", entry }] } });
    d.closePage(0); // a aba a fecha antes de o armazenamento voltar: só o diário da aba b fica
    d.failWrites.clear();
    await b.fire("online"); await settle();
    expect(queueOf(d)).toEqual([]); // no 6918151: a inclusão atrasada passa por cima da saída e o resultado volta
    expect(s.calls).toHaveLength(2); // o envio e o único reenvio da recuperação do estado
  });

  it("R5-06 (P3-046-15): o perfil não grava, a página fecha com o resultado já confirmado e o prêmio anotado: o título conta uma vez depois", async () => {
    const d = makeDevice(); const s = makeServer({ final: "0:0", live: finalOnly() }); seedProfile(d);
    const p = openPage(d, s, { render: true });
    p.ctx.BRACKET = { size: 2, name: "Torneio", ownerId: OWNER, dbId: DB, players: [], currentMatch: null, rounds: finalOnly() };
    d.failWrites.add("truco_P5");
    await p.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
    await p.api.flushBracketQueue(); await settle();
    p.api.renderBracketInner(); await settle(); // a tela do campeão aparece, mas o perfil não grava
    expect(queueOf(d)).toEqual([]); // confirmado e fora da fila
    expect(profileSaved(d).advStats.tourneyWins).toBe(4);
    d.closePage(0); d.failWrites.clear();
    const again = openPage(d, s); // a chave concluída não volta à tela (restoreActiveBracket só traz as ativas)
    await again.fire("load"); await settle();
    const saved = profileSaved(d);
    expect(saved.advStats.tourneyWins).toBe(5); // no 6918151: 4 (o título se perde)
    expect(saved.bracketChampionsCounted).toEqual([`db-${DB}`]);
    expect(saved.coins).toBe(300); // o prêmio entra uma vez
    await again.fire("online"); again.api.onTourneyAccountChanged(); await settle();
    expect(profileSaved(d).advStats.tourneyWins).toBe(5);
    expect(d.store.get("truco_bracket_titles")).toBe("{}");
  });

  it("R5-07 (P3-046-15): título pendente com a tela do campeão aberta em outra aba ao mesmo tempo: conta uma vez", async () => {
    const d = makeDevice(); const s = makeServer({ final: "0:0", live: finalOnly() }); seedProfile(d);
    const a = openPage(d, s); const b = openPage(d, s, { render: true });
    d.failWrites.add("truco_P5");
    await a.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
    await a.api.flushBracketQueue(); await settle();
    d.failWrites.clear();
    b.ctx.BRACKET = champBracket(DB);
    b.api.renderBracketInner(); void a.api.applyPendingTourneyPrizes(); await settle();
    b.api.renderBracketInner(); await a.api.applyPendingTourneyPrizes(); await settle();
    expect(profileSaved(d).advStats.tourneyWins).toBe(5); // no 6918151: o título conta só pela tela; aqui conta uma vez pelas duas vias
    expect(profileSaved(d).coins).toBe(300);
    expect(d.store.get("truco_bracket_titles")).toBe("{}"); // no 6918151 essa anotação não existe
  });

  it("R5-08 (P3-046-15): título pendente da dona com outra conta conectada: só conta quando a dona volta, uma vez", async () => {
    const d = makeDevice(); const s = makeServer({ final: "0:0", live: finalOnly() }); seedProfile(d);
    const p = openPage(d, s);
    d.failWrites.add("truco_P5");
    await p.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
    await p.api.flushBracketQueue(); await settle();
    d.failWrites.clear();
    d.me = 9; p.api.onTourneyAccountChanged(); await settle();
    expect(profileSaved(d).advStats.tourneyWins).toBe(4);
    d.me = OWNER; p.api.onTourneyAccountChanged(); await settle();
    expect(profileSaved(d).advStats.tourneyWins).toBe(5); // no 6918151: 4
    p.api.onTourneyAccountChanged(); await settle();
    expect(profileSaved(d).advStats.tourneyWins).toBe(5);
  });

  it("R5-09 (P3-046-15): sem retroativo e sem título para quem não foi campeão; a anotação que não grava deixa o resultado na fila", async () => {
    // a) chave terminada em que o campeão é outro jogador: nenhum título pendente
    {
      const d = makeDevice(); const s = makeServer({ final: "0:0", live: finalOnly(), prize: 0 }); seedProfile(d);
      const p = openPage(d, s);
      await p.api.enqueueBracketResult(OWNER, DB, pay(0, 0, { result: "lose", winnerPlayer: PL(3), score: "4×12", scorePlayer: 4, scoreOpponent: 12 }));
      await p.api.flushBracketQueue(); await settle();
      expect(queueOf(d)).toEqual([]);
      expect(profileSaved(d).advStats.tourneyWins).toBe(4);
      expect(JSON.parse(d.store.get("truco_bracket_titles") ?? "{}")).toEqual({});
    }
    // b) a anotação do título não grava: o resultado fica na fila e sai depois, contando uma vez
    {
      const d = makeDevice(); const s = makeServer({ final: "0:0", live: finalOnly(), limit: 20 }); seedProfile(d);
      const p = openPage(d, s);
      d.failWrites.add("truco_bracket_titles");
      await p.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
      await p.api.flushBracketQueue(); await settle();
      expect(queueOf(d)).toHaveLength(1);
      d.failWrites.clear();
      await p.fire("online");
      expect(queueOf(d)).toEqual([]);
      expect(profileSaved(d).advStats.tourneyWins).toBe(5);
      expect(profileSaved(d).coins).toBe(300);
    }
    // c) carregar a página sem nada na fila não cria título (nada retroativo)
    {
      const d = makeDevice(); const s = makeServer(); seedProfile(d);
      const p = openPage(d, s); await p.fire("load"); await p.fire("online");
      expect(profileSaved(d).advStats.tourneyWins).toBe(4);
    }
  });
});

// ── Rodada 6 (P2-046-16): o campeão é o jogador humano da chave (id 0), não quem tem o nome do perfil ──
// Um adversário com o mesmo nome do jogador (homônimo).
const HOM = { id: 3, name: "Eu", avatar: "🌄", seed: 3 };
const finalVs = (opp: unknown) => [{ name: "Final", matches: [{ p1: P_EU, p2: opp, winner: null }] }];
const champOf = (dbId: number, opp: unknown, winner: unknown) => ({ size: 2, name: `Torneio ${dbId}`, ownerId: OWNER, dbId, players: [P_EU, opp], currentMatch: null,
  rounds: [{ name: "Final", matches: [{ p1: P_EU, p2: opp, winner, score: "12×3" }] }] });
const titlesSaved = (d: Device) => JSON.parse(d.store.get("truco_bracket_titles") ?? "{}");
const lose = (opp: { id: number; name: string }) => pay(0, 0, { result: "lose", winnerPlayer: opp, score: "4×12", scorePlayer: 4, scoreOpponent: 12 });
// Outra conta entra (com outro perfil na memória da aba) no meio da requisição, depois de o
// servidor gravar e antes de a resposta chegar.
function switchDuringHttp(d: Device, page: () => { ctx: Record<string, any> }, name: string) {
  return () => { d.me = 9; page().ctx.TT_P.name = name; };
}

describe("PR #46, rodada 6: identidade do campeão pelo id 0 (R6-01 a R6-06 e R6-08)", () => {
  it("R6-01 (P2-046-16): vitória com troca de conta durante a requisição: o título fica anotado para a dona e conta quando ela volta", async () => {
    let p: any;
    const d = makeDevice(); const s = makeServer({ final: "0:0", live: finalOnly(), onAnswer: () => switchDuringHttp(d, () => p, "B")() }); seedProfile(d);
    p = openPage(d, s);
    await p.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
    await p.api.flushBracketQueue(); await settle();
    expect(queueOf(d)).toEqual([]); // confirmado e fora da fila
    expect(titlesSaved(d)).toEqual({ [`${OWNER}:db-${DB}`]: { owner: OWNER, key: `db-${DB}` } }); // no e89cbef: {} (nome "B" ≠ "Eu")
    p.api.onTourneyAccountChanged(); await settle();
    expect(profileSaved(d).advStats.tourneyWins).toBe(4); // nada conta na conta 9
    d.me = OWNER; p.ctx.TT_P.name = "Eu"; p.api.onTourneyAccountChanged(); await settle();
    expect(profileSaved(d).advStats.tourneyWins).toBe(5); // no e89cbef: 4 (título perdido)
    expect(profileSaved(d).coins).toBe(300);
    p.api.onTourneyAccountChanged(); await settle();
    expect(profileSaved(d).advStats.tourneyWins).toBe(5);
  });

  it("R6-02 (P2-046-16): derrota com troca para uma conta cujo nome é o do adversário: nenhum título", async () => {
    let p: any;
    const d = makeDevice(); const s = makeServer({ final: "0:0", live: finalOnly(), prize: 0, onAnswer: () => switchDuringHttp(d, () => p, "J3")() }); seedProfile(d);
    p = openPage(d, s);
    await p.api.enqueueBracketResult(OWNER, DB, lose(PL(3)));
    await p.api.flushBracketQueue(); await settle();
    expect(queueOf(d)).toEqual([]);
    expect(titlesSaved(d)).toEqual({}); // no e89cbef: título anotado para a dona
    d.me = OWNER; p.ctx.TT_P.name = "Eu"; p.api.onTourneyAccountChanged(); await settle();
    expect(profileSaved(d).advStats.tourneyWins).toBe(4); // no e89cbef: 5
  });

  it("R6-03 (P2-046-16): vitória depois de mudar o nome do perfil: o título conta pela confirmação e pela tela", async () => {
    const d = makeDevice(); const s = makeServer({ final: "0:0", live: finalOnly() }); seedProfile(d);
    const p = openPage(d, s, { render: true });
    p.ctx.TT_P.name = "Eu Novo"; p.ctx.saveP(); // o jogador muda o nome depois de criar a chave
    await p.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
    await p.api.flushBracketQueue(); await settle();
    expect(profileSaved(d).advStats.tourneyWins).toBe(5); // no e89cbef: 4
    expect(profileSaved(d).bracketChampionsCounted).toEqual([`db-${DB}`]);
    // pela tela, outra chave ganha com o nome antigo na chave
    p.ctx.BRACKET = champBracket(DB + 1); p.api.renderBracketInner(); await settle();
    expect(profileSaved(d).advStats.tourneyWins).toBe(6); // no e89cbef: 4
    p.ctx.BRACKET = champBracket(DB); p.api.renderBracketInner(); await settle();
    expect(profileSaved(d).advStats.tourneyWins).toBe(6); // a chave confirmada não conta de novo
  });

  it("R6-04 (P2-046-16): derrota para um adversário homônimo: nenhum título, nem pela confirmação nem pela tela", async () => {
    const d = makeDevice(); const s = makeServer({ final: "0:0", live: finalVs(HOM), prize: 0 }); seedProfile(d);
    const p = openPage(d, s, { render: true });
    await p.api.enqueueBracketResult(OWNER, DB, lose(HOM));
    await p.api.flushBracketQueue(); await settle();
    expect(queueOf(d)).toEqual([]);
    expect(titlesSaved(d)).toEqual({}); // no e89cbef: título anotado
    p.api.applyPendingTourneyPrizes(); await settle();
    p.ctx.BRACKET = champOf(DB, HOM, HOM); p.api.renderBracketInner(); await settle();
    p.ctx.BRACKET = champOf(DB + 1, HOM, HOM); p.api.renderBracketInner(); await settle();
    expect(profileSaved(d).advStats.tourneyWins).toBe(4); // no e89cbef: 6
    expect(profileSaved(d).bracketChampionsCounted ?? []).toEqual([]);
  });

  it("R6-05 (P2-046-16): vitória contra um adversário homônimo: exatamente um título", async () => {
    const d = makeDevice(); const s = makeServer({ final: "0:0", live: finalVs(HOM) }); seedProfile(d);
    const p = openPage(d, s, { render: true });
    await p.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
    await p.api.flushBracketQueue(); await settle();
    p.ctx.BRACKET = champOf(DB, HOM, P_EU); p.api.renderBracketInner(); p.api.renderBracketInner(); await settle();
    await p.api.applyPendingTourneyPrizes(); await settle();
    expect(profileSaved(d).advStats.tourneyWins).toBe(5);
    expect(profileSaved(d).bracketChampionsCounted).toEqual([`db-${DB}`]);
    expect(profileSaved(d).coins).toBe(300);
    expect(titlesSaved(d)).toEqual({});
  });

  it("R6-06 (P2-046-16): confirmação durável numa aba e a tela do campeão na outra ao mesmo tempo (nome mudado): exatamente um título", async () => {
    const d = makeDevice(); const s = makeServer({ final: "0:0", live: finalOnly() }); seedProfile(d, { name: "Eu Novo" });
    const a = openPage(d, s); const b = openPage(d, s, { render: true });
    await a.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
    b.ctx.BRACKET = champBracket(DB);
    const run = a.api.flushBracketQueue(); b.api.renderBracketInner(); b.api.renderBracketInner();
    await run; await settle();
    b.api.renderBracketInner(); await a.api.applyPendingTourneyPrizes(); await b.api.applyPendingTourneyPrizes(); await settle();
    expect(profileSaved(d).advStats.tourneyWins).toBe(5); // no e89cbef: 4 (nenhuma das vias reconhece o jogador)
    expect(profileSaved(d).bracketChampionsCounted).toEqual([`db-${DB}`]);
    expect(profileSaved(d).coins).toBe(300);
  });

  it("R6-08 (P2-046-16): a página fecha depois da confirmação com outra conta conectada; a dona volta numa página nova e recupera o título", async () => {
    let p: any;
    const d = makeDevice(); const s = makeServer({ final: "0:0", live: finalOnly(), onAnswer: () => switchDuringHttp(d, () => p, "B")() }); seedProfile(d);
    p = openPage(d, s);
    await p.api.enqueueBracketResult(OWNER, DB, pay(0, 0));
    await p.api.flushBracketQueue(); await settle();
    expect(queueOf(d)).toEqual([]);
    d.closePage(0); // fecha ainda com a conta 9; a chave concluída não volta à tela
    d.me = OWNER;
    const again = openPage(d, s);
    await again.fire("load"); await settle();
    expect(profileSaved(d).advStats.tourneyWins).toBe(5); // no e89cbef: 4
    expect(profileSaved(d).bracketChampionsCounted).toEqual([`db-${DB}`]);
    expect(profileSaved(d).coins).toBe(300);
    expect(titlesSaved(d)).toEqual({});
    await again.fire("online"); again.api.onTourneyAccountChanged(); await settle();
    expect(profileSaved(d).advStats.tourneyWins).toBe(5);
    expect(s.calls).toHaveLength(1);
  });
});
