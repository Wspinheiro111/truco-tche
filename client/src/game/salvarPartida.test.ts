// Salvar e retomar a partida contra a máquina (runtime clássico em client/public/game-runtime.js).
// O salvamento grava o estado de verdade (TT_G) em truco_save, no formato {G, ts}. Ao carregar a página,
// checkSavedGame pergunta se o jogador quer continuar; se disser que sim (e a partida tiver menos de 1 hora),
// devolve o jogo como estava. Roda as funções de verdade do runtime, com a tela e o localStorage de mentira.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

const runtime = readFileSync(resolve(process.cwd(), "client/public/game-runtime.js"), "utf8");

function fn(name: string): string {
  const start = runtime.indexOf(`function ${name}(`);
  expect(start).toBeGreaterThan(-1);
  let depth = 0;
  for (let i = runtime.indexOf("{", start); i < runtime.length; i++) {
    if (runtime[i] === "{") depth++;
    else if (runtime[i] === "}" && --depth === 0) return runtime.slice(start, i + 1);
  }
  throw new Error(`função ${name} sem fim`);
}

const BAGUAL = { id: "bagual", name: "Bagual", loc: "Pampa", style: "calmo", bluff: 0.2 };
const OUTRO = { id: "gaucho", name: "Gaúcho", loc: "Serra", style: "ousado", bluff: 0.5 };

// Uma mão no meio da partida: a carta da máquina já está na mesa e a sua espera. Tem todos os campos que a partida abre.
function mesa(over: Record<string, unknown> = {}): Record<string, any> {
  const carta = (id: string, rank: number, suit: string) => ({ id, rank, suit, tv: rank, ev: rank });
  return {
    char: BAGUAL, target: 12, score: { ai: 3, hu: 5 }, phase: "playing", turn: "hu", mano: "hu", handMano: "ai",
    pHand: [carta("O3", 3, "Ouros"), carta("E7", 7, "Espadas")], aiHand: [carta("C4", 4, "Copas"), carta("B1", 1, "Bastos")],
    dealt: { hu: [], ai: [] }, table: [{ card: carta("C4", 4, "Copas"), player: "ai" }], rw: [], done: [], handNo: 4,
    truLvl: 1, truChal: null, lastTruChal: null, envChain: [], envBet: 0, envChal: null, lastEnvChal: null, envRes: false,
    envPts: { ai: 0, hu: 0 }, florChain: [], flBet: 0, florChal: null, trucoPendEnv: false, hFlor: { ai: false, hu: false },
    pfirst: { ai: true, hu: false }, bluffing: false, hist: [], replay: [{ type: "card_played", data: { player: "ai" } }], isOnline: false,
    _gen: Symbol("mao"), _dealUntil: Date.now() + 900, _handEnding: false, _envResolving: false, _florResolving: false, _ended: false,
    ...over,
  };
}

// O runtime da página com o localStorage, a confirmação e a tela de mentira. TT_G começa vazio, como ao abrir a página.
function pagina(opts: { store?: Record<string, string>; confirma?: boolean } = {}) {
  const store: Record<string, string> = opts.store ?? {};
  const elemento = () => ({ textContent: "", innerHTML: "", style: {}, classList: { add() {}, remove() {} } });
  const ctx: Record<string, any> = {
    localStorage: {
      getItem: (k: string) => store[k] ?? null,
      setItem: (k: string, v: string) => { store[k] = String(v); },
      removeItem: (k: string) => { delete store[k]; },
    },
    confirm: () => opts.confirma ?? true,
    CHARS: [BAGUAL, OUTRO],
    charAvatarHTML: () => "",
    document: { getElementById: elemento },
    show() {}, renderAll() {}, updateManoIndicator() {}, setPh() {}, startTimer() {}, checkRound() {},
    guardedTimeout() {}, aiTurn() {}, aiDelay: (n: number) => n, aiName: () => "Bagual",
  };
  vm.createContext(ctx);
  vm.runInContext([fn("cpuFaltaEnvidoValue"), fn("saveGameState"), fn("clearGameSave"), fn("checkSavedGame"), "var TT_G={};"].join("\n"), ctx);
  return { store, ctx };
}

function salvar(estado: Record<string, any>): string {
  const p = pagina();
  p.ctx.TT_G = estado;
  vm.runInContext("saveGameState()", p.ctx);
  const gravado = p.store.truco_save;
  expect(gravado).toBeTypeOf("string");
  return gravado;
}

describe("salvar a partida: o que vai para truco_save", () => {
  it("grava o jogo inteiro (TT_G) no formato {G, ts}, com a mesa e as mãos", () => {
    const salvo = JSON.parse(salvar(mesa()));
    expect(Object.keys(salvo)).toEqual(["G", "ts"]);
    expect(typeof salvo.ts).toBe("number");
    expect(salvo.G.score).toEqual({ ai: 3, hu: 5 });
    expect(salvo.G.handNo).toBe(4);
    expect(salvo.G.table).toEqual([{ card: { id: "C4", rank: 4, suit: "Copas", tv: 4, ev: 4 }, player: "ai" }]);
    expect(salvo.G.pHand.map((c: { id: string }) => c.id)).toEqual(["O3", "E7"]);
    expect(salvo.G.aiHand.map((c: { id: string }) => c.id)).toEqual(["C4", "B1"]);
    expect(salvo.G._gen).toBeUndefined(); // Symbol não vai para o JSON: a retomada cria outra geração
  });

  it("não grava partida encerrada, nem sem personagem", () => {
    for (const estado of [mesa({ phase: "game_over" }), mesa({ char: null })]) {
      const p = pagina();
      p.ctx.TT_G = estado;
      vm.runInContext("saveGameState()", p.ctx);
      expect(p.store.truco_save).toBeUndefined();
    }
  });

  it("uma gravação nova substitui a anterior: vale a última mesa", () => {
    const p = pagina();
    p.ctx.TT_G = mesa({ handNo: 4 });
    vm.runInContext("saveGameState()", p.ctx);
    p.ctx.TT_G = mesa({ handNo: 4, table: [] , turn: "ai" });
    vm.runInContext("saveGameState()", p.ctx);
    expect(JSON.parse(p.store.truco_save).G.table).toEqual([]);
    expect(JSON.parse(p.store.truco_save).G.turn).toBe("ai");
  });
});

describe("retomar a partida salva ao carregar a página", () => {
  it("se o jogador confirmar, a partida volta como estava: placar, mãos, mesa, vez e mão", () => {
    const raw = salvar(mesa());
    const p = pagina({ store: { truco_save: raw }, confirma: true });
    expect(vm.runInContext("checkSavedGame()", p.ctx)).toBe(true);
    const tt = p.ctx.TT_G;
    expect(tt.score).toEqual({ ai: 3, hu: 5 });
    expect(tt.target).toBe(12);
    expect(tt.handNo).toBe(4);
    expect(tt.turn).toBe("hu"); // a máquina já jogou a carta da mesa; a vez é do jogador
    expect(tt.phase).toBe("playing");
    expect(tt.pHand.map((c: { id: string }) => c.id)).toEqual(["O3", "E7"]);
    expect(tt.aiHand.map((c: { id: string }) => c.id)).toEqual(["C4", "B1"]);
    expect(tt.table).toHaveLength(1);
    expect(tt.char.id).toBe("bagual");
    expect(tt.char).toBe(p.ctx.CHARS[0]); // o personagem volta a ser o da lista, não uma cópia
  });

  it("ao restaurar, zera o que é do instante da distribuição e dá uma geração nova aos temporizadores", () => {
    const raw = salvar(mesa({ _dealUntil: Date.now() + 900, _handEnding: true }));
    const p = pagina({ store: { truco_save: raw }, confirma: true });
    vm.runInContext("checkSavedGame()", p.ctx);
    expect(p.ctx.TT_G._dealUntil).toBe(0);
    expect(p.ctx.TT_G._handEnding).toBe(false);
    expect(typeof p.ctx.TT_G._gen).toBe("symbol");
  });

  it("se a mesa tiver as duas cartas, a retomada apura a vaza (checkRound) em vez de pedir jogada", () => {
    const raw = salvar(mesa({ table: [{ card: { id: "C4", rank: 4, suit: "Copas", tv: 4, ev: 4 }, player: "ai" }, { card: { id: "O3", rank: 3, suit: "Ouros", tv: 3, ev: 3 }, player: "hu" }] }));
    const p = pagina({ store: { truco_save: raw }, confirma: true });
    let apurou = 0;
    p.ctx.checkRound = () => { apurou++; };
    vm.runInContext("checkSavedGame()", p.ctx);
    expect(apurou).toBe(1);
  });

  it("se o jogador recusar, a partida não volta e o salvamento é apagado", () => {
    const raw = salvar(mesa());
    const p = pagina({ store: { truco_save: raw }, confirma: false });
    expect(vm.runInContext("checkSavedGame()", p.ctx)).toBe(false);
    expect(p.store.truco_save).toBeUndefined();
    expect(p.ctx.TT_G).toEqual({});
  });

  it("um salvamento com mais de 1 hora é descartado sem perguntar", () => {
    const salvo = { G: JSON.parse(salvar(mesa())).G, ts: Date.now() - 3_600_001 };
    const p = pagina({ store: { truco_save: JSON.stringify(salvo) }, confirma: true });
    expect(vm.runInContext("checkSavedGame()", p.ctx)).toBe(false);
    expect(p.store.truco_save).toBeUndefined();
    expect(p.ctx.TT_G).toEqual({});
  });

  it("sem salvamento, nada acontece", () => {
    const p = pagina();
    expect(vm.runInContext("checkSavedGame()", p.ctx)).toBe(false);
    expect(p.ctx.TT_G).toEqual({});
  });
});
