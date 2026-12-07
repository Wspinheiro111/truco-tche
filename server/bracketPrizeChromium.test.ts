/**
 * PR #46, rodada 3: o mesmo código da fila da chave e dos prêmios num Chromium de verdade,
 * com duas páginas do mesmo endereço. As duas dividem o localStorage, a trava do navegador
 * (Web Locks, navigator.locks) e recebem o evento storage de verdade quando a outra grava.
 *
 * Roda só com CHROMIUM_IT=1 (precisa do Chromium do Playwright instalado na máquina).
 * O servidor do jogo é falso (como em bracketPrizeClient.test.ts): grava cada partida uma vez,
 * devolve o reenvio igual como duplicate e a chave com os vencedores gravados.
 */
import { readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const RUN = process.env.CHROMIUM_IT === "1";
const client = readFileSync(path.resolve(__dirname, "../client/public/game-runtime.js"), "utf8");
function slice(from: string, to: string) {
  const start = client.indexOf(from);
  const end = client.indexOf(to, start);
  if (start < 0 || end < 0) throw new Error(`trecho não encontrado: ${from}`);
  return client.slice(start, end);
}
const PRIZE_CODE = `${slice("const TRANSIENT_TRPC_CODES", "function enqueueTourneyFlush")}
${slice("const TOURNEY_PRIZES_KEY", "// O torneio em memória pertence à conta que o criou.")}
${slice("function playBracketMatch", "function resetBracket")}
${slice("// O título de campeão da chave conta uma vez por chave", "function playBracketMatch")}`;

const OWNER = 7;
const DB = 42;
const P_EU = { id: 0, name: "Eu", avatar: "🤠", seed: 0 };
const PL = (id: number) => ({ id, name: `J${id}`, avatar: "🌄", seed: id });
const semis = () => [{ name: "Semifinal", matches: [{ p1: P_EU, p2: PL(3), winner: null }, { p1: PL(1), p2: PL(2), winner: null }] }];

// Estado do servidor falso, trocado a cada teste.
// template: a chave guardada no servidor (semifinais de 4, ou só a final de 2).
const finalOnly = () => [{ name: "Final", matches: [{ p1: P_EU, p2: PL(3), winner: null }] }];
// refuse: códigos que o servidor devolve como recusa definitiva, um por envio (rodada 4).
let game = { final: "9:9", prize: 200, recorded: new Map<string, any>(), calls: 0, template: semis as () => any[], refuse: [] as string[] };
// Rodada 6: segura a próxima resposta HTTP depois de o servidor gravar (a requisição fica em voo).
const HOLD: { on: boolean; arrived: boolean; release: null | (() => void) } = { on: false, arrived: false, release: null };
function answer(p: any) {
  game.calls++;
  const code = game.refuse.shift();
  if (code) return { error: { code, message: "recusado" } };
  const k = `${p.roundIndex}:${p.matchIndex}`;
  const duplicate = game.recorded.has(k);
  if (!duplicate) game.recorded.set(k, p);
  const rounds = game.template() as any[];
  for (const [key, q] of game.recorded) {
    const [r, m] = key.split(":").map(Number);
    if (rounds[r]?.matches[m]) { rounds[r].matches[m].winner = q.winnerPlayer; rounds[r].matches[m].score = q.score; }
  }
  const done = game.recorded.has(game.final);
  return { status: done ? "completed" : "active", bracketData: { rounds }, coinsAwarded: done ? game.prize : undefined, duplicate };
}

const PAGE = `<!doctype html><meta charset="utf-8"><title>chave</title><body><script>
var TT_P = JSON.parse(localStorage.getItem('truco_P5') || 'null') || { coins: 100, tourneyPrizesPaid: [] };
var BRACKET = { size: 4, rounds: [], players: [], currentMatch: null, dbId: null };
var TOASTS = [], STARTED = [], WARNINGS = [];
var TOURNEY_UNSYNCED = new Set();
// Rodada 4: falha de gravação injetada, por chave, como um armazenamento cheio.
var FAIL = new Set();
const realSetItem = Storage.prototype.setItem;
Storage.prototype.setItem = function (k, v) { if (FAIL.has(k)) throw new DOMException('cheio', 'QuotaExceededError'); return realSetItem.call(this, k, v); };
function saveP() { try { localStorage.setItem('truco_P5', JSON.stringify(TT_P)); } catch (e) {} }
var CHARS = [{ name: 'x' }];
const realWarn = console.warn.bind(console);
console.warn = (m, ...rest) => { WARNINGS.push(String(m)); realWarn(m, ...rest); };
function toast(m) { TOASTS.push(m); }
var ME = ${OWNER}; // rodada 5: a conta conectada pode mudar no meio do envio
function currentLocalUserId() { return ME; }
// Rodada 5: a consulta das travas do navegador pode ficar esperando (QUERY_GATE).
var QUERY_GATE = null;
const realQuery = navigator.locks.query.bind(navigator.locks);
navigator.locks.query = async () => { if (QUERY_GATE) { window.ASKED = true; await QUERY_GATE; } return realQuery(); };
function renderTournament() {}
function renderBracketInner() {}
function restoreTourneyForCurrentUser() {}
function resumeTourneyQueuesForCurrentUser() {}
function show() {}
function startGame(c) { STARTED.push(c); }
function getBracketRoundName() { return 'Final'; }
async function trpcMutation(name, p) {
  const r = await fetch('/mutate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(p) });
  const j = await r.json();
  if (j && j.error) throw Object.assign(new Error(j.error.message), { code: j.error.code, httpStatus: 409 });
  return j;
}
</script><script src="/code.js"></script></body>`;

const req = createRequire(import.meta.url);
let browser: any; let server: http.Server; let base = "";

describe.skipIf(!RUN)("PR #46, rodada 3, no Chromium: duas páginas dividindo o armazenamento e a trava", () => {
  beforeAll(async () => {
    server = http.createServer((rq, rs) => {
      if (rq.url === "/") { rs.setHeader("content-type", "text/html; charset=utf-8"); rs.end(PAGE); return; }
      if (rq.url === "/code.js") { rs.setHeader("content-type", "text/javascript; charset=utf-8"); rs.end(PRIZE_CODE); return; }
      if (rq.url === "/mutate") {
        let body = "";
        rq.on("data", c => { body += c; });
        rq.on("end", async () => {
          const reply = answer(JSON.parse(body));
          // Rodada 6: a resposta (já gravada no servidor) pode ficar segurada até o teste soltar.
          if (HOLD.on) { HOLD.on = false; HOLD.arrived = true; await new Promise<void>(r => { HOLD.release = r; }); }
          rs.setHeader("content-type", "application/json"); rs.end(JSON.stringify(reply));
        });
        return;
      }
      rs.statusCode = 404; rs.end();
    });
    await new Promise<void>(r => server.listen(0, "127.0.0.1", () => r()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    browser = await req("playwright").chromium.launch();
  }, 60_000);
  afterAll(async () => { await browser?.close(); server?.close(); });

  async function twoPages() {
    game = { final: "9:9", prize: 200, recorded: new Map(), calls: 0, template: semis, refuse: [] };
    const context = await browser.newContext();
    const a = await context.newPage(); await a.goto(base);
    const b = await context.newPage(); await b.goto(base);
    const errors: string[] = [];
    for (const p of [a, b]) p.on("pageerror", (e: Error) => errors.push(e.message));
    return { context, a, b, errors };
  }
  const openBracket = (rounds: unknown) => `BRACKET = { size: 4, name: 'Torneio', ownerId: ${OWNER}, dbId: ${DB}, players: [], currentMatch: null, rounds: ${JSON.stringify(rounds)} };`;
  const pay = (r: number, m: number, w: unknown = P_EU) => ({ tournamentId: DB, result: "win", score: "12×4", scorePlayer: 12, scoreOpponent: 4, roundIndex: r, matchIndex: m, winnerPlayer: w });

  it("C-01: o Chromium tem Web Locks; as duas páginas usam a trava do navegador", async () => {
    const { context, a, b, errors } = await twoPages();
    expect(await a.evaluate("deviceLockMode()")).toBe("web-locks");
    expect(await b.evaluate("deviceLockMode()")).toBe("web-locks");
    expect(await a.evaluate("WARNINGS.filter(w => w.includes('Trava entre abas')).length")).toBe(0);
    expect(errors).toEqual([]);
    await context.close();
  });

  it("C-02 (P2-046-02): as duas páginas guardam 20 partidas cada, ao mesmo tempo: as 40 ficam na fila", async () => {
    const { context, a, b, errors } = await twoPages();
    const many = (from: number) => `Promise.all(Array.from({ length: 20 }, (_, i) => enqueueBracketResult(${OWNER}, ${DB}, { tournamentId: ${DB}, roundIndex: 0, matchIndex: ${from} + i, score: '12×1', winnerPlayer: { id: 0 } })))`;
    await Promise.all([a.evaluate(many(0)), b.evaluate(many(100))]);
    const saved = JSON.parse(await a.evaluate("localStorage.getItem('truco_bracket_pending')"));
    expect(saved).toHaveLength(40);
    expect(new Set(saved.map((e: any) => e.matchIndex)).size).toBe(40);
    expect(errors).toEqual([]);
    await context.close();
  });

  it("C-03 (P2-046-07): partida confirmada numa página aparece na outra pelo evento storage real e não pode ser jogada lá", async () => {
    const { context, a, b, errors } = await twoPages();
    await a.evaluate(openBracket(semis())); await b.evaluate(openBracket(semis()));
    await a.evaluate(`(async () => { BRACKET.rounds[0].matches[0].winner = ${JSON.stringify(P_EU)}; await enqueueBracketResult(${OWNER}, ${DB}, ${JSON.stringify(pay(0, 0))}); await flushBracketQueue(); })()`);
    await b.waitForFunction("BRACKET.rounds[0].matches[0].winner && BRACKET.rounds[0].matches[0].winner.id === 0", null, { timeout: 5000 });
    await b.evaluate("playBracketMatch(0, 0)");
    expect(await b.evaluate("STARTED.length")).toBe(0);
    expect(await b.evaluate("TOASTS")).toContain("Esta partida já foi confirmada.");
    await b.evaluate("playBracketMatch(0, 1)");
    expect(await b.evaluate("STARTED.length")).toBe(1);
    expect(game.calls).toBe(1);
    expect(errors).toEqual([]);
    await context.close();
  });

  it("C-04 (P2-046-04): prêmio da chave numa página e dos Piquetes na outra, ao mesmo tempo: os dois entram uma vez", async () => {
    const { context, a, b, errors } = await twoPages();
    game.final = "0:0"; game.template = finalOnly; // chave de 2: a final decide
    await Promise.all([
      a.evaluate(`(async () => { await enqueueBracketResult(${OWNER}, ${DB}, ${JSON.stringify(pay(0, 0))}); await flushBracketQueue(); })()`),
      b.evaluate(`awardTourneyPrize({ ownerId: ${OWNER} }, 'db-77', 80)`),
    ]);
    await Promise.all([a.evaluate("applyPendingTourneyPrizes()"), b.evaluate("applyPendingTourneyPrizes()")]);
    const saved = JSON.parse(await a.evaluate("localStorage.getItem('truco_P5')"));
    expect(saved.coins).toBe(380);
    expect([...saved.tourneyPrizesPaid].sort()).toEqual([`${OWNER}:bracket-db-${DB}`, `${OWNER}:db-77`]);
    expect(await b.evaluate("TT_P.coins")).toBe(380);
    expect(errors).toEqual([]);
    await context.close();
  });
  // ── R4-16 (rodada 4): as mesmas falhas de gravação no Chromium, com duas páginas ──
  const queueIn = async (pg: any) => JSON.parse(await pg.evaluate("localStorage.getItem('truco_bracket_pending') || '[]'"));
  const both = async (a: any, b: any, js: string) => { await a.evaluate(js); await b.evaluate(js); };

  it("R4-16a (P2-046-09): o estado confirmado não grava: o resultado fica na fila, a outra página não joga a partida, e na volta conclui sem pagar duas vezes", async () => {
    const { context, a, b, errors } = await twoPages();
    game.final = "0:0"; game.template = finalOnly;
    await a.evaluate(openBracket(finalOnly())); await b.evaluate(openBracket(finalOnly()));
    await both(a, b, "FAIL.add('truco_bracket_state')"); // o armazenamento é do aparelho: falha nas duas
    await a.evaluate(`(async () => { await enqueueBracketResult(${OWNER}, ${DB}, ${JSON.stringify(pay(0, 0))}); await flushBracketQueue(); })()`);
    expect(await queueIn(a)).toHaveLength(1);
    expect(await a.evaluate("localStorage.getItem('truco_bracket_state')")).toBeNull();
    expect(game.calls).toBe(1);
    await b.evaluate("playBracketMatch(0, 0)");
    expect(await b.evaluate("STARTED.length")).toBe(0);
    // A recusa tenta o envio de novo (como já fazia): o servidor reconhece (duplicate), o
    // prêmio não entra outra vez, o estado ainda não grava e o resultado continua na fila.
    await b.evaluate("navigator.locks.request('truco_bracket_send', () => {})"); // espera esse envio
    expect(game.calls).toBe(2);
    expect(await queueIn(b)).toHaveLength(1);
    expect(JSON.parse(await b.evaluate("localStorage.getItem('truco_P5')")).coins).toBe(300);
    await both(a, b, "FAIL.clear()");
    await a.evaluate("flushBracketQueue()");
    expect(await queueIn(a)).toEqual([]);
    expect(game.calls).toBe(3); // na volta, um reenvio, que também volta como duplicate
    const saved = JSON.parse(await a.evaluate("localStorage.getItem('truco_P5')"));
    expect(saved.coins).toBe(300);
    expect(saved.tourneyPrizesPaid).toEqual([`${OWNER}:bracket-db-${DB}`]);
    await b.waitForFunction("BRACKET.rounds[0].matches[0].winner && BRACKET.rounds[0].matches[0].winner.id === 0", null, { timeout: 5000 });
    await b.evaluate("playBracketMatch(0, 0)");
    expect(await b.evaluate("STARTED.length")).toBe(0);
    expect(errors).toEqual([]);
    await context.close();
  });

  it("R4-16b (P2-046-10): recusa definitiva com a fila sem gravar: a outra página não reenvia, vê o conflito, e a marca grava na volta", async () => {
    const { context, a, b, errors } = await twoPages();
    await a.evaluate(openBracket(semis())); await b.evaluate(openBracket(semis()));
    await a.evaluate(`enqueueBracketResult(${OWNER}, ${DB}, ${JSON.stringify(pay(0, 0))})`);
    await both(a, b, "FAIL.add('truco_bracket_pending')");
    game.refuse.push("CONFLICT");
    await a.evaluate("flushBracketQueue()");
    expect(game.calls).toBe(1);
    // a trava de parada do navegador está segura pela página a
    expect(await b.evaluate("navigator.locks.query().then(s => s.held.filter(l => l.name === 'truco_bracket_halt').length)")).toBe(1);
    await b.evaluate("flushBracketQueue()");
    expect(game.calls).toBe(1);
    await b.waitForFunction("bracketMatchBlocked(0, 1) === 'Um resultado desta chave ficou guardado para conferência.'", null, { timeout: 5000 });
    await both(a, b, "FAIL.clear()");
    await a.evaluate("flushBracketQueue()");
    await b.waitForFunction("navigator.locks.query().then(s => !s.held.some(l => l.name === 'truco_bracket_halt'))", null, { timeout: 5000 });
    const q = await queueIn(b);
    expect(q).toHaveLength(1);
    expect(q[0].conflict.code).toBe("CONFLICT");
    await b.evaluate("flushBracketQueue()");
    expect(game.calls).toBe(1);
    expect(errors).toEqual([]);
    await context.close();
  });

  it("R4-16c (P2-046-10): a página que falhou fecha antes de voltar a gravar: a outra grava o diário recebido e não reenvia", async () => {
    const { context, a, b, errors } = await twoPages();
    await a.evaluate(openBracket(semis())); await b.evaluate(openBracket(semis()));
    await a.evaluate(`enqueueBracketResult(${OWNER}, ${DB}, ${JSON.stringify(pay(0, 0))})`);
    await both(a, b, "FAIL.add('truco_bracket_pending')");
    game.refuse.push("CONFLICT");
    await a.evaluate("flushBracketQueue()");
    await b.waitForFunction("readBracketQueue().some(e => e.conflict)", null, { timeout: 5000 });
    await a.close(); // a trava de parada cai com a página
    await b.evaluate("FAIL.clear()");
    await b.evaluate("flushBracketQueue()");
    const q = await queueIn(b);
    expect(q[0].conflict.code).toBe("CONFLICT");
    expect(game.calls).toBe(1);
    expect(errors).toEqual([]);
    await context.close();
  });

  it("R4-16d (P3-046-12): duas páginas contam títulos ao mesmo tempo (+2 diferentes, +1 o mesmo), com falha de gravação no meio", async () => {
    const { context, a, b, errors } = await twoPages();
    await a.evaluate("localStorage.setItem('truco_P5', JSON.stringify({ coins: 100, tourneyPrizesPaid: [], name: 'Eu', advStats: { tourneyWins: 4 } }))");
    await a.reload(); await b.reload();
    const champ = (id: number) => `BRACKET = { size: 2, name: 'T', ownerId: ${OWNER}, dbId: ${id}, players: [], currentMatch: null, rounds: [{ name: 'Final', matches: [{ p1: ${JSON.stringify(P_EU)}, p2: ${JSON.stringify(PL(2))}, winner: ${JSON.stringify(P_EU)}, score: '12×3' }] }] };`;
    await a.evaluate(champ(42)); await b.evaluate(champ(43));
    await Promise.all([a.evaluate("countBracketChampionOnce()"), b.evaluate("countBracketChampionOnce()")]);
    let saved = JSON.parse(await a.evaluate("localStorage.getItem('truco_P5')"));
    expect(saved.advStats.tourneyWins).toBe(6);
    await a.evaluate(champ(44)); await b.evaluate(champ(44));
    await both(a, b, "FAIL.add('truco_P5')");
    expect(await a.evaluate("countBracketChampionOnce()")).toBe(false);
    await both(a, b, "FAIL.clear()");
    await Promise.all([a.evaluate("countBracketChampionOnce()"), b.evaluate("countBracketChampionOnce()")]);
    saved = JSON.parse(await a.evaluate("localStorage.getItem('truco_P5')"));
    expect(saved.advStats.tourneyWins).toBe(7);
    expect([...saved.bracketChampionsCounted].sort()).toEqual(["db-42", "db-43", "db-44"]);
    expect(errors).toEqual([]);
    await context.close();
  });
  // ── Rodada 5 no Chromium ──
  it("R5-10a (P2-046-13): a conta muda enquanto a consulta real das travas espera: nada é enviado", async () => {
    const { context, a, errors } = await twoPages();
    await a.evaluate(openBracket(semis()));
    await a.evaluate(`enqueueBracketResult(${OWNER}, ${DB}, ${JSON.stringify(pay(0, 0))})`);
    await a.evaluate("window.OPEN_GATE = null; QUERY_GATE = new Promise(r => { window.OPEN_GATE = r; }); window.RUN = flushBracketQueue(); 0;");
    await a.waitForFunction("window.ASKED === true"); // a consulta está esperando
    await a.evaluate("ME = 9; window.OPEN_GATE(); QUERY_GATE = null; 0;");
    await a.evaluate("window.RUN");
    expect(game.calls).toBe(0);
    const q = await queueIn(a);
    expect(q).toHaveLength(1);
    expect(q[0].conflict).toBeUndefined();
    await a.evaluate(`ME = ${OWNER}; flushBracketQueue()`);
    expect(game.calls).toBe(1);
    expect(await queueIn(a)).toEqual([]);
    expect(errors).toEqual([]);
    await context.close();
  });

  it("R5-10b (P2-046-14): o canal real entrega a inclusão antiga depois da confirmação (aba congelada): nada volta à fila", async () => {
    const { context, a, b, errors } = await twoPages();
    await a.evaluate(openBracket(semis())); await b.evaluate(openBracket(semis()));
    // A página b fica congelada: as mensagens do canal chegam, mas só são tratadas depois.
    await b.evaluate("window.HELD = []; window.REAL_ONMESSAGE = BRACKET_CHANNEL.onmessage; BRACKET_CHANNEL.onmessage = e => HELD.push(e);");
    await both(a, b, "FAIL.add('truco_bracket_pending')");
    await a.evaluate(`enqueueBracketResult(${OWNER}, ${DB}, ${JSON.stringify(pay(0, 0))})`);
    await b.waitForFunction("HELD.length >= 1");
    await both(a, b, "FAIL.clear()");
    await a.evaluate("flushBracketQueue()");
    expect(await queueIn(a)).toEqual([]);
    expect(game.calls).toBe(1);
    await b.evaluate("BRACKET_CHANNEL.onmessage = REAL_ONMESSAGE; for (const e of HELD.splice(0)) REAL_ONMESSAGE(e);");
    await b.evaluate("flushBracketQueue()");
    await b.evaluate("navigator.locks.request('truco_bracket_send', () => {})");
    expect(await queueIn(b)).toEqual([]);
    expect(await b.evaluate("readBracketQueue().length")).toBe(0);
    expect(game.calls).toBe(1);
    expect(errors).toEqual([]);
    await context.close();
  });

  it("R5-10c (P3-046-15): o perfil não grava, a página do campeão fecha; a outra página conta o título uma vez, sem a tela", async () => {
    const { context, a, b, errors } = await twoPages();
    await a.evaluate("localStorage.setItem('truco_P5', JSON.stringify({ coins: 100, tourneyPrizesPaid: [], name: 'Eu', advStats: { tourneyWins: 4 } }))");
    await a.reload(); await b.reload();
    game.final = "0:0"; game.template = finalOnly;
    await a.evaluate(openBracket(finalOnly()));
    await both(a, b, "FAIL.add('truco_P5')");
    await a.evaluate(`(async () => { await enqueueBracketResult(${OWNER}, ${DB}, ${JSON.stringify(pay(0, 0))}); await flushBracketQueue(); await countBracketChampionOnce(); })()`);
    expect(await queueIn(a)).toEqual([]);
    await a.close();
    await b.evaluate("FAIL.clear()");
    await b.evaluate("applyPendingTourneyPrizes()");
    let saved = JSON.parse(await b.evaluate("localStorage.getItem('truco_P5')"));
    expect(saved.advStats.tourneyWins).toBe(5);
    expect(saved.coins).toBe(300);
    await b.evaluate(openBracket(finalOnly().map((r: any) => ({ ...r, matches: r.matches.map((m: any) => ({ ...m, winner: P_EU, score: "12×4" })) }))));
    await b.evaluate("countBracketChampionOnce()");
    await b.evaluate("applyPendingTourneyPrizes()");
    saved = JSON.parse(await b.evaluate("localStorage.getItem('truco_P5')"));
    expect(saved.advStats.tourneyWins).toBe(5);
    expect(errors).toEqual([]);
    await context.close();
  });

  it("R6-07 (P2-046-16): a conta muda durante uma resposta HTTP real bem-sucedida: o título fica anotado para a dona e conta quando ela volta", async () => {
    const { context, a, errors } = await twoPages();
    await a.evaluate("localStorage.setItem('truco_P5', JSON.stringify({ coins: 100, tourneyPrizesPaid: [], name: 'Eu', advStats: { tourneyWins: 4 } }))");
    await a.reload();
    game.final = "0:0"; game.template = finalOnly;
    await a.evaluate(openBracket(finalOnly()));
    await a.evaluate(`enqueueBracketResult(${OWNER}, ${DB}, ${JSON.stringify(pay(0, 0))})`);
    HOLD.on = true; HOLD.arrived = false; HOLD.release = null;
    await a.evaluate("window.RUN = flushBracketQueue(); 0;");
    for (let i = 0; i < 200 && !HOLD.release; i++) await new Promise(r => setTimeout(r, 25));
    expect(HOLD.arrived).toBe(true); // o servidor gravou; a resposta está em voo
    await a.evaluate("ME = 9; TT_P.name = 'B'; 0;"); // outra conta entra, com outro nome
    HOLD.release!();
    await a.evaluate("window.RUN");
    expect(game.calls).toBe(1);
    expect(await queueIn(a)).toEqual([]);
    const titles = JSON.parse(await a.evaluate("localStorage.getItem('truco_bracket_titles') || '{}'"));
    expect(titles).toEqual({ [`${OWNER}:db-${DB}`]: { owner: OWNER, key: `db-${DB}` } }); // no e89cbef: {}
    await a.evaluate("applyPendingTourneyPrizes()");
    let saved = JSON.parse(await a.evaluate("localStorage.getItem('truco_P5')"));
    expect(saved.advStats.tourneyWins).toBe(4); // nada conta na conta 9
    await a.evaluate(`ME = ${OWNER}; TT_P.name = 'Eu'; applyPendingTourneyPrizes()`);
    saved = JSON.parse(await a.evaluate("localStorage.getItem('truco_P5')"));
    expect(saved.advStats.tourneyWins).toBe(5); // no e89cbef: 4
    expect(saved.coins).toBe(300);
    await a.evaluate("applyPendingTourneyPrizes()");
    saved = JSON.parse(await a.evaluate("localStorage.getItem('truco_P5')"));
    expect(saved.advStats.tourneyWins).toBe(5);
    expect(errors).toEqual([]);
    await context.close();
  });
});
