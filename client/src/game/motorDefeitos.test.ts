// Defeitos do motor do jogo contra a máquina (client/public/game-runtime.js), reproduzidos
// de forma determinística: sem navegador, sem relógio real e sem sorteio.
//
//   1. Envido aceito somado mais de uma vez (Enter repetido na revelação de 2,9 s).
//   2. Tecla F (e humanFlor) depois do fim da partida: grava uma segunda partida.
//   3. Temporizadores de uma mão ou de uma partida anterior agindo sobre a atual.
//
// O trecho do runtime é lido do próprio arquivo e executado com um mundo mínimo: o DOM, os
// sons e o armazenamento são "mudos" (qualquer coisa que o jogo toque lá devolve um objeto
// que aceita tudo), o relógio é um agendador controlado pelo teste e o estado do jogo
// (TT_G, TT_P) é o que o teste monta. Nada aqui altera regra, pontuação ou premiação: os
// testes só conferem QUANTAS VEZES e EM QUE MOMENTO as regras existentes são aplicadas.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const runtime = readFileSync(resolve(process.cwd(), "client/public/game-runtime.js"), "utf8");

/** O texto de uma função de nível superior (do `function nome(` até a chave na coluna 0). */
function topLevelFunction(name: string): string | null {
  const re = new RegExp(`^(?:async )?function ${name}\\(`, "m");
  const match = re.exec(runtime);
  if (!match) return null;
  const end = runtime.indexOf("\n}\n", match.index);
  expect(end, `fim da função ${name}`).toBeGreaterThan(match.index);
  return runtime.slice(match.index, end + 2);
}

/** Um objeto que aceita qualquer leitura, chamada e atribuição (o DOM e os sons do jogo). */
function mute(): any {
  const target = function () {};
  return new Proxy(target, {
    get: (_t, key) => (key === Symbol.toPrimitive ? () => "" : key === "then" ? undefined : mute()),
    apply: () => mute(),
    construct: () => mute(),
    set: () => true,
  });
}

type Timer = { id: number; at: number; fn: () => void };

/** Agendador controlado pelo teste: nada acontece até `advance`/`runAll`. */
function fakeClock() {
  let now = 0;
  let seq = 0;
  let timers: Timer[] = [];
  return {
    setTimeout: (fn: () => void, ms = 0) => { const id = ++seq; timers.push({ id, at: now + ms, fn }); return id; },
    clearTimeout: (id: number) => { timers = timers.filter(timer => timer.id !== id); },
    /** Dispara, em ordem de prazo, tudo o que vence até `ms` à frente (inclusive o que nasce no caminho). */
    advance(ms: number) {
      const limit = now + ms;
      for (;;) {
        const due = timers.filter(timer => timer.at <= limit).sort((a, b) => a.at - b.at || a.id - b.id)[0];
        if (!due) break;
        timers = timers.filter(timer => timer !== due);
        now = Math.max(now, due.at);
        due.fn();
      }
      now = limit;
    },
    pending: () => timers.length,
  };
}

type World = Record<string, any> & { clock: ReturnType<typeof fakeClock>; calls: Record<string, unknown[][]> };

/**
 * Carrega as funções pedidas (as que existem) e devolve o mundo em que elas rodam. As
 * funções chamam umas às outras pelo nome; tudo o que não é delas (TT_G, TT_P, DOM, sons)
 * vem do mundo, e o que o teste quiser espiar entra em `overrides`.
 */
function loadWorld(names: string[], overrides: Record<string, unknown> = {}): World {
  const clock = fakeClock();
  const calls: Record<string, unknown[][]> = {};
  const spy = (name: string, impl: (...args: any[]) => unknown = () => undefined) => (...args: unknown[]) => {
    (calls[name] ||= []).push(args);
    return impl(...args);
  };
  const sources = names.map(name => ({ name, source: topLevelFunction(name) })).filter((entry): entry is { name: string; source: string } => Boolean(entry.source));
  const local = new Set(sources.map(entry => entry.name));
  const store: Record<string, any> = {
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    Date, Math, JSON, Object, Array, String, Number, Boolean, Error, console: { error() {}, warn() {}, log() {} },
    TT_G: {}, TT_P: {}, CFG: {}, BRACKET: { currentMatch: null }, CHARS: [], _gameStart: 0,
    ...overrides,
  };
  const world = new Proxy(store, {
    has: (_t, key) => typeof key === "string" && !local.has(key),
    // Símbolos (como Symbol.unscopables, que o `with` consulta) nunca são "mudos".
    get: (target, key) => (key in target ? target[key as string] : typeof key === "symbol" ? undefined : mute()),
    set: (target, key, value) => { target[key as string] = value; return true; },
  });
  const exported = `return { ${sources.map(entry => entry.name).join(", ")} };`;
  const factory = new Function("__world", "__spy", `with (__world) { ${sources.map(entry => entry.source).join("\n")}\n${exported} }`);
  const fns = factory(world, spy);
  return Object.assign(store, fns, { clock, calls, __spy: spy }) as unknown as World;
}

const hand = (extra: Record<string, unknown> = {}) => ({
  char: { id: "gauchao", name: "Gauchão", av: "🤠", diff: 1 },
  target: 12, score: { hu: 0, ai: 0 }, phase: "envido_neg", turn: "hu", mano: "ai", handMano: "hu", handNo: 1,
  pHand: [], aiHand: [], table: [], rw: [], truLvl: 1, truChal: null, lastTruChal: null,
  envChain: ["envido"], envBet: 2, envChal: "ai", lastEnvChal: "ai", envRes: false,
  envPts: { ai: 20, hu: 30 }, florChain: [], flBet: 0, florChal: null, trucoPendEnv: false,
  hFlor: { ai: false, hu: false }, pfirst: { ai: false, hu: false }, replay: [], hist: [],
  ...extra,
});

const player = () => ({ games: 0, wins: 0, losses: 0, streak: 0, bestStreak: 0, xp: 0, coins: 0, lv: 1, unlocked: [], advStats: {} });

describe("defeito 1: Envido aceito somado mais de uma vez", () => {
  const ENVIDO = ["resolveEnvido", "afterEnvido", "guardedTimeout"];

  it("Enter repetido durante a revelação soma o Envido uma vez só", () => {
    const w = loadWorld(ENVIDO, { TT_G: hand(), TT_P: player(), envRefusePts: () => 1, endGame: () => {}, aiName: () => "Gauchão", aiNameHtml: () => "Gauchão" });
    // O jogador segura o Enter: o atalho chama resolveEnvido(true) a cada repetição da tecla.
    w.resolveEnvido(true);
    w.clock.advance(300);
    w.resolveEnvido(true);
    w.clock.advance(300);
    w.resolveEnvido(true);
    w.clock.advance(5_000);
    // 30 contra 20 no envido: o jogador leva os 2 pontos da aposta, uma vez.
    expect(w.TT_G.score).toEqual({ hu: 2, ai: 0 });
    expect(w.TT_G.envRes).toBe(true);
  });

  it("a repetição também não duplica a contagem de estatísticas do envido", () => {
    const stats: string[] = [];
    const w = loadWorld(ENVIDO, { TT_G: hand(), TT_P: player(), trackStat: (name: string) => stats.push(name), envRefusePts: () => 1, endGame: () => {}, aiName: () => "Gauchão", aiNameHtml: () => "Gauchão" });
    w.resolveEnvido(true);
    w.resolveEnvido(true);
    w.clock.advance(5_000);
    expect(stats.filter(name => name === "envidoCalled")).toHaveLength(1);
    expect(stats.filter(name => name === "envidoWins")).toHaveLength(1);
    expect(w.TT_P.advStats.envidoCount).toBe(1);
  });

  it("o Envido recusado repetido também vale uma vez só", () => {
    const w = loadWorld(ENVIDO, { TT_G: hand({ envChal: "hu" }), TT_P: player(), envRefusePts: () => 1, endGame: () => {}, aiName: () => "Gauchão", aiNameHtml: () => "Gauchão" });
    w.resolveEnvido(false);
    w.resolveEnvido(false);
    w.clock.advance(5_000);
    expect(w.TT_G.score).toEqual({ hu: 1, ai: 0 });
  });

  it("a revelação que sobra de uma mão encerrada não soma pontos na mão seguinte", () => {
    const w = loadWorld(ENVIDO, { TT_G: hand(), TT_P: player(), envRefusePts: () => 1, endGame: () => {}, aiName: () => "Gauchão", aiNameHtml: () => "Gauchão" });
    w.resolveEnvido(true);
    // Antes de os 2,9 s passarem a mão acaba (o jogador correu) e a seguinte já foi dada.
    w.clock.advance(1_000);
    Object.assign(w.TT_G, hand({ handNo: 2, phase: "playing", envChain: [], envBet: 0, envChal: null, lastEnvChal: null, envRes: false }));
    w.clock.advance(5_000);
    expect(w.TT_G.score).toEqual({ hu: 0, ai: 0 });
    expect(w.TT_G.envRes).toBe(false);
  });

  it("a revelação que sobra de uma partida anterior não soma pontos na partida nova", () => {
    const w = loadWorld(ENVIDO, { TT_G: hand(), TT_P: player(), envRefusePts: () => 1, endGame: () => {}, aiName: () => "Gauchão", aiNameHtml: () => "Gauchão" });
    w.resolveEnvido(true);
    w.clock.advance(1_000);
    // O jogador começa outra partida: startGame troca o objeto inteiro do estado.
    w.TT_G = hand({ phase: "playing", envChain: [], envBet: 0, envChal: null, lastEnvChal: null });
    w.clock.advance(5_000);
    expect(w.TT_G.score).toEqual({ hu: 0, ai: 0 });
    expect(w.TT_G.envRes).toBe(false);
  });
});

describe("defeito 2: a tecla F e a Flor depois do fim da partida", () => {
  /** O atalho de teclado real, registrado no mundo do teste. */
  function loadKeyboard(world: Record<string, unknown>) {
    const start = runtime.indexOf("document.addEventListener('keydown',e=>{");
    const end = runtime.indexOf("\nfunction toggleKbdHint", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const listeners: Array<(event: { key: string }) => void> = [];
    const fake = { addEventListener: (_type: string, fn: (event: { key: string }) => void) => listeners.push(fn), activeElement: { tagName: "BODY" }, querySelector: () => ({ id: "game" }) };
    const names = new Set(Object.keys(world));
    const proxy = new Proxy({ document: fake, CFG: { kbd: true }, ...world } as Record<string, any>, {
      has: (_t, key) => typeof key === "string" && key !== "e",
      get: (target, key) => (key in target ? target[key as string] : typeof key === "symbol" || names.has(String(key)) ? undefined : mute()),
    });
    new Function("__world", `with (__world) { ${runtime.slice(start, end)} }`)(proxy);
    expect(listeners).toHaveLength(1);
    return (key: string) => listeners[0]({ key });
  }

  const finished = () => hand({ phase: "game_over", turn: "hu", score: { hu: 12, ai: 11 }, hFlor: { ai: true, hu: true }, rw: [] });

  it("F depois do fim da partida não canta Flor", () => {
    const humanFlor = () => { humanFlor.called += 1; };
    humanFlor.called = 0;
    const press = loadKeyboard({ TT_G: finished(), humanFlor });
    press("f");
    press("F");
    expect(humanFlor.called).toBe(0);
  });

  it("F no jogo, com Flor e a vez do jogador, continua cantando Flor", () => {
    const humanFlor = () => { humanFlor.called += 1; };
    humanFlor.called = 0;
    const press = loadKeyboard({ TT_G: hand({ phase: "playing", turn: "hu", hFlor: { ai: false, hu: true } }), humanFlor });
    press("f");
    expect(humanFlor.called).toBe(1);
  });

  it("F fora da vez do jogador (a máquina negociando) não canta Flor", () => {
    const humanFlor = () => { humanFlor.called += 1; };
    humanFlor.called = 0;
    const press = loadKeyboard({ TT_G: hand({ phase: "truco_neg", turn: "ai", hFlor: { ai: false, hu: true } }), humanFlor });
    press("f");
    expect(humanFlor.called).toBe(0);
  });

  const FLOR = ["humanFlor", "resolveFlor", "aiRespondFlor", "endGame", "guardedTimeout"];
  const florWorld = (state: Record<string, unknown>) => {
    const histories: unknown[] = [];
    const world = loadWorld(FLOR, {
      TT_G: state, TT_P: player(), saveMatchHistory: (entry: unknown) => histories.push(entry),
      florRefusePts: () => 1, claimTourneyRound: () => null, getMyElo: () => 1000, calcElo: () => 1010,
      lvlOf: () => 1, aiName: () => "Gauchão", aiNameHtml: () => "Gauchão", slang: () => "", initAdvStats: () => {},
    });
    return { world, histories };
  };

  it("com a partida encerrada, a Flor não cria uma segunda partida nem soma de novo vitórias e XP", () => {
    // Placar 12×11 já encerrado (vitória), jogador e máquina com Flor.
    const { world, histories } = florWorld(hand({ phase: "playing", score: { hu: 11, ai: 11 }, hFlor: { ai: true, hu: true }, envPts: { ai: 33, hu: 31 } }));
    world.TT_G.score.hu = 12;
    world.endGame("hu");
    expect(world.TT_G.phase).toBe("game_over");
    expect(world.TT_P).toMatchObject({ games: 1, wins: 1, xp: 120 });
    // O jogador aperta F ou clica em Flor depois do fim.
    world.humanFlor("flor");
    world.clock.advance(10_000);
    expect(world.TT_P).toMatchObject({ games: 1, wins: 1, losses: 0, xp: 120 });
    expect(histories).toHaveLength(1);
    expect(world.TT_G.phase).toBe("game_over");
  });

  it("o fim da partida é idempotente mesmo que a fase seja mexida depois dele", () => {
    const { world, histories } = florWorld(hand({ phase: "playing", score: { hu: 12, ai: 11 } }));
    world.endGame("hu");
    // Qualquer caminho que mude a fase de volta (era o que a Flor fazia) não reabre o fim.
    world.TT_G.phase = "flor_neg";
    world.TT_G.score.ai = 14;
    world.endGame("ai");
    expect(world.TT_P).toMatchObject({ games: 1, wins: 1, losses: 0 });
    expect(histories).toHaveLength(1);
  });

  it("uma partida nova (estado novo) pode terminar normalmente depois de uma encerrada", () => {
    const { world, histories } = florWorld(hand({ phase: "playing", score: { hu: 12, ai: 11 } }));
    world.endGame("hu");
    world.TT_G = hand({ phase: "playing", score: { hu: 3, ai: 12 } });
    world.endGame("ai");
    expect(world.TT_P).toMatchObject({ games: 2, wins: 1, losses: 1 });
    expect(histories).toHaveLength(2);
  });
});

describe("defeito 3 (proteção): temporizadores de mãos e partidas anteriores", () => {
  const TRUCO = ["refuseTruco", "humanFold", "guardedTimeout"];
  const trucoWorld = () => {
    const dealt: number[] = [];
    const world = loadWorld(TRUCO, {
      TT_G: hand({ phase: "truco_neg", truChal: "ai", truLvl: 2, turn: "hu", _trucoAnswered: false, target: 12 }),
      TT_TN: ["", "Truco", "Truco"], TT_TP: [0, 1, 2, 3, 4], aiName: () => "Gauchão", aiNameHtml: () => "Gauchão",
      endGame: () => {}, confirm: () => true,
    });
    // Como o deal de verdade, distribuir uma mão passa para a seguinte.
    world.deal = () => { dealt.push(world.TT_G.handNo); world.TT_G.handNo += 1; };
    return { world, dealt };
  };

  it("correr do Truco distribui a mão seguinte uma vez, no prazo", () => {
    const { world, dealt } = trucoWorld();
    world.refuseTruco();
    expect(dealt).toEqual([]);
    world.clock.advance(1_200);
    expect(dealt).toEqual([1]);
  });

  it("a mão seguinte marcada por uma partida anterior não é distribuída sobre a partida nova", () => {
    const { world, dealt } = trucoWorld();
    world.refuseTruco();
    // Antes dos 1,2 s o jogador abre outra partida (startGame troca o objeto do estado).
    world.TT_G = hand({ phase: "playing", handNo: 1, score: { hu: 0, ai: 0 } });
    world.clock.advance(5_000);
    expect(dealt).toEqual([]);
  });

  it("a mão seguinte marcada duas vezes na mesma mão é distribuída uma vez só", () => {
    const { world, dealt } = trucoWorld();
    world.refuseTruco();
    // Um segundo caminho agenda a mesma distribuição (cliques repetidos / tarefa atrasada).
    world.TT_G._trucoAnswered = false;
    world.TT_G.phase = "truco_neg";
    world.refuseTruco();
    world.clock.advance(1_200);
    expect(dealt).toHaveLength(1);
  });
});

// Rodada 2 da auditoria (PR #23): temporizadores internos e Flor idempotente.
const FLOR_NAMES = ["resolveFlor", "aiRespondFlor", "guardedTimeout"];
const florOverrides = (extra: Record<string, unknown> = {}) => ({
  TT_G: hand({ phase: "flor_neg", turn: "ai", florChal: "hu", florChain: ["flor"], flBet: 3, trucoPendEnv: false, score: { hu: 5, ai: 4 }, target: 12, envRes: false, _gen: Symbol("mao") }),
  TT_P: player(), closeModal: () => {}, addHist: () => {}, toast: () => {}, renderScores: () => {},
  florRefusePts: () => 3, renderAll: () => {}, setPh: () => {}, startTimer: () => {}, aiName: () => "Gauchão",
  aiNameHtml: () => "Gauchão", showTrucoModal: () => {}, bubbleSay: () => {}, slang: () => "", aiTurn: () => {}, aiDelay: () => 900,
  endGame: () => {}, ...extra,
});

describe("auditoria rodada 2: Flor idempotente e temporizadores internos da IA", () => {
  it("P2-23-04: a Flor aceita uma vez só, e nada muda a pontuação depois do fim da partida", () => {
    const endings: string[] = [];
    const w = loadWorld(FLOR_NAMES, florOverrides({ endGame: (winner: string) => endings.push(winner) }));
    w.resolveFlor(false);
    const after = { ...w.TT_G.score };
    w.resolveFlor(false);
    w.resolveFlor(true);
    expect(w.TT_G.score).toEqual(after);
    expect(endings.length).toBeLessThanOrEqual(1);
  });

  it("P2-23-04: depois do fim, nem a Flor nem a resposta da IA mexem na pontuação", () => {
    const w = loadWorld(FLOR_NAMES, florOverrides());
    w.TT_G._ended = true;
    const before = { ...w.TT_G.score };
    w.resolveFlor(true);
    w.aiRespondFlor();
    w.clock.advance(5_000);
    expect(w.TT_G.score).toEqual(before);
  });

  it("P2-23-04: a resposta da IA só vale na fase de Flor, com a vez da IA", () => {
    const w = loadWorld(FLOR_NAMES, florOverrides({ TT_G: hand({ phase: "playing", turn: "hu", florChal: "hu", score: { hu: 5, ai: 4 }, target: 12, _gen: Symbol("mao") }) }));
    const before = { ...w.TT_G.score };
    w.aiRespondFlor();
    w.clock.advance(5_000);
    expect(w.TT_G.score).toEqual(before);
  });

  it("P2-23-06: a jogada da IA agendada numa mão não age sobre a mão seguinte", () => {
    const played: unknown[] = [];
    const w = loadWorld(["aiTurn", "guardedTimeout"], {
      TT_G: hand({ phase: "playing", turn: "ai", handNo: 1, aiHand: [{ id: "a" }], table: [], _gen: Symbol("mao1") }),
      TT_P: player(), bubbleSay: () => {}, slang: () => "", aiDelay: () => 900,
      aiPlay: (card: unknown) => played.push(card), pickCard: () => ({ id: "x" }),
      aiCallTruco: () => played.push("truco"), aiCallEnvido: () => played.push("envido"), aiCallFlor: () => played.push("flor"),
      aiAdaptiveAggression: () => 0.5, renderAll: () => {}, setPh: () => {}, startTimer: () => {},
    });
    w.aiTurn();
    // Antes de o temporizador vencer, a mão termina e começa outra, em que a IA também joga primeiro.
    w.TT_G.handNo = 2; w.TT_G._gen = Symbol("mao2"); w.TT_G.table = [];
    w.clock.advance(5_000);
    expect(played).toEqual([]);
  });

  it("P2-23-06: a jogada da IA agendada antes de restaurar a partida não age sobre a partida restaurada", () => {
    const played: unknown[] = [];
    const w = loadWorld(["aiTurn", "guardedTimeout"], {
      TT_G: hand({ phase: "playing", turn: "ai", handNo: 3, aiHand: [{ id: "a" }], table: [], _gen: Symbol("antes") }),
      TT_P: player(), bubbleSay: () => {}, slang: () => "", aiDelay: () => 900,
      aiPlay: (card: unknown) => played.push(card), pickCard: () => ({ id: "x" }),
      aiCallTruco: () => {}, aiCallEnvido: () => {}, aiCallFlor: () => {}, aiAdaptiveAggression: () => 0.5,
      renderAll: () => {}, setPh: () => {}, startTimer: () => {},
    });
    w.aiTurn();
    // Restauração: mesmo objeto e mesmo número de mão, outra geração.
    w.TT_G._gen = Symbol("restaurada");
    w.clock.advance(5_000);
    expect(played).toEqual([]);
  });
});

describe("auditoria rodada 3: desistência única e Envido depois do fim", () => {
  const FOLD_NAMES = ["humanFold", "guardedTimeout"];
  const foldWorld = (extra: Record<string, unknown> = {}) => loadWorld(FOLD_NAMES, {
    TT_G: hand({ phase: "playing", turn: "hu", score: { hu: 4, ai: 4 }, target: 12, handNo: 1, _gen: Symbol("mao") }),
    TT_P: player(), confirm: () => true, stopTimer: () => {}, addHist: () => {}, toast: () => {}, renderScores: () => {},
    aiName: () => "Gauchão", aiNameHtml: () => "Gauchão", endGame: () => {}, deal: () => { deals.push(1); },
    ...extra,
  });
  const deals: number[] = [];

  it("P2-23-11: clique repetido na desistência soma 1 ponto e agenda uma única distribuição", () => {
    deals.length = 0;
    const w = foldWorld();
    w.humanFold(); w.humanFold(); w.humanFold();
    w.clock.advance(5_000);
    expect(w.TT_G.score).toEqual({ hu: 4, ai: 5 });
    expect(deals).toHaveLength(1);
  });

  it("P2-23-12: o Envido de uma partida encerrada não altera pontos nem estatísticas", () => {
    const stats: string[] = [];
    const w = loadWorld(["resolveEnvido", "afterEnvido", "guardedTimeout"], {
      TT_G: hand({ _ended: true }), TT_P: player(), trackStat: (name: string) => stats.push(name),
      envRefusePts: () => 1, endGame: () => {}, aiName: () => "Gauchão", aiNameHtml: () => "Gauchão",
    });
    const before = { ...w.TT_G.score };
    w.resolveEnvido(true);
    w.clock.advance(5_000);
    expect(w.TT_G.score).toEqual(before);
    expect(stats).toEqual([]);
  });
});
