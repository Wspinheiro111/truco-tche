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
${slice("function playBracketMatch", "function resetBracket")}`;

const OWNER = 7;
const DB = 42;
const P_EU = { id: 0, name: "Eu", avatar: "🤠", seed: 0 };
const PL = (id: number) => ({ id, name: `J${id}`, avatar: "🌄", seed: id });
const semis = () => [{ name: "Semifinal", matches: [{ p1: P_EU, p2: PL(3), winner: null }, { p1: PL(1), p2: PL(2), winner: null }] }];

// Estado do servidor falso, trocado a cada teste.
let game = { final: "9:9", prize: 200, recorded: new Map<string, any>(), calls: 0 };
function answer(p: any) {
  game.calls++;
  const k = `${p.roundIndex}:${p.matchIndex}`;
  const duplicate = game.recorded.has(k);
  if (!duplicate) game.recorded.set(k, p);
  const rounds = semis() as any[];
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
var CHARS = [{ name: 'x' }];
const realWarn = console.warn.bind(console);
console.warn = (m, ...rest) => { WARNINGS.push(String(m)); realWarn(m, ...rest); };
function toast(m) { TOASTS.push(m); }
function currentLocalUserId() { return ${OWNER}; }
function renderTournament() {}
function renderBracketInner() {}
function restoreTourneyForCurrentUser() {}
function resumeTourneyQueuesForCurrentUser() {}
function show() {}
function startGame(c) { STARTED.push(c); }
function getBracketRoundName() { return 'Final'; }
async function trpcMutation(name, p) {
  const r = await fetch('/mutate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(p) });
  return r.json();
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
        rq.on("end", () => { rs.setHeader("content-type", "application/json"); rs.end(JSON.stringify(answer(JSON.parse(body)))); });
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
    game = { final: "9:9", prize: 200, recorded: new Map(), calls: 0 };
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
    game.final = "0:0";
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
});
