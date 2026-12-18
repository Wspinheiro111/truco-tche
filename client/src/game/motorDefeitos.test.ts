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
import { calcEnvido, makeDeck, makeDeckSeeded, TRUCO_NAMES, TRUCO_POINTS } from "@shared/gameEngine";
import { CHARS } from "./characters";

// MOTOR_RUNTIME aponta outro arquivo do motor (por exemplo, a versão anterior a uma correção) para
// mostrar que um teste falha antes e passa depois. Sem ela, vale o runtime do repositório.
const runtime = readFileSync(
  process.env.MOTOR_RUNTIME ? resolve(process.env.MOTOR_RUNTIME) : resolve(process.cwd(), "client/public/game-runtime.js"),
  "utf8",
);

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
  const ENVIDO = ["resolveEnvido", "canHumanAnswerEnvidoWithFlor", "afterEnvido", "guardedTimeout", "markAction", "stepPending"];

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
    // As condições do atalho são as funções reais do runtime (declaradas logo abaixo), não mudos. P3-064-01: a tecla F
    // usa canHumanOpenFlor, a mesma condição do botão e da execução.
    const real = ["trucoAnswerOpen", "canHumanOpenFlor", "canHumanAnswerEnvidoWithFlor", "stepPending"];
    const proxy = new Proxy({ document: fake, CFG: { kbd: true }, ...world } as Record<string, any>, {
      has: (_t, key) => typeof key === "string" && key !== "e" && !real.includes(key),
      get: (target, key) => (key in target ? target[key as string] : typeof key === "symbol" || names.has(String(key)) ? undefined : mute()),
    });
    const sources = real.map(name => topLevelFunction(name));
    for (const source of sources) expect(source).toBeTruthy();
    new Function("__world", `with (__world) { ${sources.join("\n")}\n${runtime.slice(start, end)} }`)(proxy);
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

  it("F na resposta ao Truco da máquina (primeira rodada, com Flor) canta Flor, como na main", () => {
    const humanFlor = () => { humanFlor.called += 1; };
    humanFlor.called = 0;
    const answering = { phase: "truco_neg", turn: "hu", truChal: "ai", hFlor: { ai: false, hu: true } };
    loadKeyboard({ TT_G: hand(answering), humanFlor })("f");
    expect(humanFlor.called).toBe(1);
    // Resposta já dada, Truco que o próprio jogador cantou, ou segunda rodada em diante: F não canta.
    for (const extra of [{ _trucoAnswered: true }, { truChal: "hu" }, { rw: ["hu"] }, { hFlor: { ai: false, hu: false } }, { florChal: "ai" }, { envRes: true }]) {
      humanFlor.called = 0;
      loadKeyboard({ TT_G: hand({ ...answering, ...extra }), humanFlor })("F");
      expect(humanFlor.called, JSON.stringify(extra)).toBe(0);
    }
  });

  it("P3-064-01: F depois da própria primeira carta não abre a Flor (nem na vez, nem na resposta ao Truco)", () => {
    const humanFlor = () => { humanFlor.called += 1; };
    humanFlor.called = 0;
    const played = { pfirst: { ai: false, hu: true }, table: [{ player: "hu", card: { rank: 7, suit: "copas", ev: 7, tv: 5 } }] };
    loadKeyboard({ TT_G: hand({ phase: "playing", turn: "hu", hFlor: { ai: false, hu: true }, ...played }), humanFlor })("f");
    loadKeyboard({ TT_G: hand({ phase: "truco_neg", turn: "hu", truChal: "ai", hFlor: { ai: false, hu: true }, ...played }), humanFlor })("F");
    expect(humanFlor.called).toBe(0);
  });

  const FLOR = ["humanFlor", "canHumanOpenFlor", "canHumanAnswerEnvidoWithFlor", "resolveFlor", "aiRespondFlor", "cpuNextFlor", "cpuFlorBet", "endGame", "guardedTimeout", "markAction", "stepPending", "trucoAnswerOpen", "showTrucoModal"];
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

  it("Flor cantada na resposta ao Truco da máquina resolve e volta à resposta do Truco, uma vez só", () => {
    const answering = hand({ phase: "truco_neg", turn: "hu", truChal: "ai", truLvl: 2, lastTruChal: "ai", envChain: [], envBet: 0, envChal: null,
      lastEnvChal: null, hFlor: { ai: false, hu: true }, florChain: [], flBet: 0, florChal: null, rw: [], score: { hu: 0, ai: 0 }, _gen: Symbol("mao") });
    const { world } = florWorld(answering);
    world.humanFlor("flor");
    // Regra da casa de 06/12 (flor do jogo real): a máquina não tem Flor, então a Flor vale 3 na hora, sem resposta
    // dela, e a pergunta do Truco volta para o jogador.
    expect(world.TT_G).toMatchObject({ phase: "truco_neg", turn: "hu", truChal: "ai", trucoPendEnv: true, envRes: true, flBet: 3, score: { hu: 3, ai: 0 } });
    world.clock.advance(5_000);
    expect(world.TT_G).toMatchObject({ phase: "truco_neg", turn: "hu", truChal: "ai", envRes: true, score: { hu: 3, ai: 0 } });
    // Cantar de novo (clique repetido, tecla) não soma nem muda a pergunta pendente.
    world.humanFlor("flor");
    world.clock.advance(5_000);
    expect(world.TT_G).toMatchObject({ phase: "truco_neg", turn: "hu", score: { hu: 3, ai: 0 } });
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
  const TRUCO = ["refuseTruco", "humanFold", "machineFoldPoints", "guardedTimeout", "markAction", "stepPending", "foldBlocked", "dealing", "trucoAnswerOpen"];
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
const FLOR_NAMES = ["resolveFlor", "aiRespondFlor", "cpuNextFlor", "cpuFlorBet", "guardedTimeout", "markAction", "stepPending"];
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
    // Regra da casa de 06/12 (flor do jogo real): a flor sozinha não se recusa; o Não quero vale contra a Contra-Flor.
    const w = loadWorld(FLOR_NAMES, florOverrides({ endGame: (winner: string) => endings.push(winner),
      TT_G: hand({ phase: "flor_neg", turn: "ai", florChal: "hu", florChain: ["flor", "contra_flor"], flBet: 6, trucoPendEnv: false, score: { hu: 5, ai: 4 }, target: 12, envRes: false, _gen: Symbol("mao") }) }));
    w.resolveFlor(false);
    expect(w.TT_G.score).toEqual({ hu: 8, ai: 4 });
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
    const w = loadWorld(["aiTurn", "guardedTimeout", "markAction", "stepPending"], {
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
    const w = loadWorld(["aiTurn", "guardedTimeout", "markAction", "stepPending"], {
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
  const FOLD_NAMES = ["humanFold", "machineFoldPoints", "guardedTimeout", "markAction", "stepPending", "foldBlocked", "dealing"];
  const foldWorld = (extra: Record<string, unknown> = {}) => loadWorld(FOLD_NAMES, {
    TT_G: hand({ phase: "playing", turn: "hu", score: { hu: 4, ai: 4 }, target: 12, handNo: 1, pfirst: { ai: true, hu: false }, _gen: Symbol("mao") }),
    TT_P: player(), TT_TP: TRUCO_POINTS, confirm: () => true, stopTimer: () => {}, addHist: () => {}, toast: () => {}, renderScores: () => {},
    aiName: () => "Gauchão", aiNameHtml: () => "Gauchão", endGame: () => {}, deal: () => { deals.push(1); },
    ...extra,
  });
  const deals: number[] = [];

  // Correr da mão contra a máquina: o último Truco aceito é o piso (Will, 2026-12-13).
  it.each([[1, 1], [2, 2], [3, 3], [4, 4]])("correr na jogada com o nível %i aceito entrega %i ponto(s)", (truLvl, pts) => {
    deals.length = 0;
    const confirms: string[] = [];
    const w = foldWorld({
      TT_G: hand({ phase: "playing", turn: "hu", truLvl, score: { hu: 4, ai: 4 }, target: 12, handNo: 1, pfirst: { ai: true, hu: false }, _gen: Symbol("mao") }),
      confirm: (text: string) => { confirms.push(text); return true; },
    });
    w.humanFold();
    expect(w.TT_G.score).toEqual({ hu: 4, ai: 4 + pts });
    expect(confirms[0]).toContain(`leva ${pts} ponto`);
  });

  it("correr com o Retruco aceito perto da meta fecha a partida uma vez, na meta, sem nova mão nem segunda soma", () => {
    deals.length = 0;
    const ends: string[] = [];
    const w = foldWorld({
      TT_G: hand({ phase: "playing", turn: "hu", truLvl: 3, score: { hu: 4, ai: 10 }, target: 12, handNo: 1, pfirst: { ai: true, hu: false }, _gen: Symbol("mao") }),
      endGame: (who: string) => { ends.push(who); },
    });
    w.humanFold(); w.humanFold();
    w.clock.advance(5_000);
    expect(w.TT_G.score).toEqual({ hu: 4, ai: 12 });
    expect(ends).toEqual(["ai"]);
    expect(deals).toHaveLength(0);
  });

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
    const w = loadWorld(["resolveEnvido", "afterEnvido", "guardedTimeout", "markAction", "stepPending"], {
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

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Auditoria rodada 3 (PR #23): identidade de cada ação (P2-23-06) e validação antes de qualquer
// efeito (P2-23-12). Aqui o motor contra a máquina roda quase inteiro (distribuição, jogadas, vaza,
// Truco, Envido, Flor, desistência, fim da partida); só o DOM, os sons e o relógio são do teste.
// ─────────────────────────────────────────────────────────────────────────────────────────────
const ENGINE = [
  "deal", "humanPlay", "aiPlay", "checkRound", "handWinner", "aiTurn", "pickCard", "aiAdaptiveAggression",
  "aiRespondTruco", "aiRespondEnvido", "aiRespondFlor", "aiCallTruco", "aiCallEnvido", "aiCallFlor",
  "humanTruco", "acceptTruco", "refuseTruco", "humanRaiseTruco", "showTrucoModal", "trucoAnswerOpen",
  "humanEnvido", "canHumanEnvido", "humanCounter", "resolveEnvido", "afterEnvido", "humanFlor", "canHumanOpenFlor", "canHumanAnswerEnvidoWithFlor", "resolveFlor", "humanFold", "machineFoldPoints",
  "endGame", "guardedTimeout", "markAction", "stepPending", "foldBlocked", "dealing", "envRefusePts", "florRefusePts", "aiDelay", "slang",
  // Regra da casa de 06/12: florRefusePts lê o valor de antes do último aumento em cpuFlorBet; a cadeia sai de cpuNextFlor.
  "cpuFlorBet", "cpuNextFlor", "cpuNextEnvido",
  // PR #62 (rodada 3): o vencedor da vaza sai de cpuRoundWinner, a mesma regra que a validação da partida salva usa.
  "cpuRoundWinner",
  // Vez depois de um Truco aceito (quem abre a vaza não depende de quem cantou por último).
  "cpuTurnAfterTruco",
];

/** Gerador determinístico (mulberry32): a mesma semente dá a mesma partida. */
function seeded(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type HistEntry = { hand: number; msg: string };

function engineWorld(state: Record<string, unknown>, opts: { random?: () => number; deckSeed?: number; extra?: string[] } = {}) {
  const hist: HistEntry[] = [];
  const histories: unknown[] = [];
  const closed: string[] = [];
  const stats: string[] = [];
  let deckSeed = opts.deckSeed ?? 1;
  const random = opts.random ?? (() => 0.5);
  const fakeMath = Object.create(Math, { random: { value: random } });
  const store: Record<string, any> = {};
  const w = loadWorld([...ENGINE, ...(opts.extra ?? [])], {
    TT_G: state, TT_P: player(), TT_TN: TRUCO_NAMES, TT_TP: TRUCO_POINTS, TARGET_1v1: 18, CFG: { speed: 2 },
    Math: fakeMath, makeDeck: () => makeDeckSeeded(deckSeed++), calcEnvido, confirm: () => true, _coachMode: false,
    addHist: (msg: unknown) => hist.push({ hand: Number(store.w?.TT_G?.handNo), msg: String(msg) }),
    closeModal: (id: string) => closed.push(id), trackStat: (name: string) => stats.push(name),
    saveMatchHistory: (entry: unknown) => histories.push(entry), claimTourneyRound: () => null,
    getMyElo: () => 1000, calcElo: () => 1010, lvlOf: () => 1, initAdvStats: () => {},
    aiName: () => "Gauchão", aiNameHtml: () => "Gauchão", escapeRoomText: (text: unknown) => String(text),
    // A mostra das cartas de quem corre é só tela; o tempo até a próxima mão (baralho) segue os 1,2 s de antes.
    playMachineFoldReveal: () => 1200,
    // Partida salva (PR #62): testes próprios em salvarPartida.test.ts; aqui o fim da partida só solta a trava.
    // Rodada 4 (P2-062-R3-01): cpuSaveDrop diz se a gravação anterior deixou de valer (aqui não há gravação).
    cpuSaveDrop: () => true, cpuSaveSchedule: () => {}, cpuSaveRelease: () => {}, cpuSaveHalt: () => {},
    cpuSaveOwnerStill: () => true,
  });
  store.w = w;
  return Object.assign(w, { hist, histories, closed, stats });
}

const gauchao = () => ({ ...CHARS.find(c => c.id === "gauchao")! });
const both = (table: Array<{ player: string }>) => table.some(t => t.player === "hu") && table.some(t => t.player === "ai");
const card = (id: string, tv: number) => ({ id, tv, rank: 4, suit: "Copas" });

describe("auditoria rodada 3: identidade de cada ação (P2-23-06)", () => {
  it("a resposta da IA agendada para um Truco não responde ao Retruco seguinte, mesmo com a mesma fase e o mesmo turno", () => {
    // Sequência de sorteios: 1º a IA sobe (sorteio baixo), depois só aceita.
    const draws = [0, 0];
    const w = engineWorld(
      hand({ char: gauchao(), phase: "playing", turn: "hu", envChain: [], envBet: 0, envChal: null, lastEnvChal: null,
        pHand: [card("h1", 5), card("h2", 6)], aiHand: [card("a1", 13), card("a2", 12)], table: [], rw: ["hu"], _gen: Symbol("mao") }),
      { random: () => (draws.length ? draws.shift()! : 0.99) },
    );
    w.humanTruco(); // Truco do jogador: resposta da IA marcada para daqui a 1,5 s
    w.clock.advance(1_000);
    // Antes dessa resposta vencer, a negociação anda por outro caminho (a resposta chegou antes, por um
    // temporizador duplicado): a IA sobe para Retruco e o jogador sobe para Vale Quatro. Fase e turno voltam a
    // ser os do primeiro Truco (truco_neg, vez da IA), com uma resposta nova marcada para 1,5 s depois.
    w.aiRespondTruco();
    expect(w.TT_G).toMatchObject({ phase: "truco_neg", truLvl: 3, truChal: "ai", turn: "hu" });
    w.humanRaiseTruco(4);
    expect(w.TT_G).toMatchObject({ phase: "truco_neg", truLvl: 4, truChal: "hu", turn: "ai" });
    // O temporizador do primeiro Truco vence aqui (1,5 s). Ele não pode responder ao Vale Quatro.
    w.clock.advance(600);
    expect(w.TT_G.phase).toBe("truco_neg");
    expect(w.hist.filter(h => /disse (Quero|Não quero)/.test(h.msg))).toHaveLength(0);
    // A resposta do Vale Quatro vem do temporizador dele, uma vez.
    w.clock.advance(1_000);
    expect(w.hist.filter(h => /disse (Quero|Não quero)/.test(h.msg))).toHaveLength(1);
    expect(w.TT_G.phase).toBe("playing");
  });

  it("Truco cantado durante a apuração da vaza não é aceito: nenhum ponto depois de a mão estar decidida", () => {
    // 2ª vaza: o jogador ganhou a 1ª; a IA jogou primeiro e o jogador cobre e decide a mão (1 ponto).
    const w = engineWorld(hand({ char: gauchao(), phase: "playing", turn: "hu", score: { hu: 3, ai: 3 }, envChain: [], envBet: 0,
      envChal: null, lastEnvChal: null, envRes: true, rw: ["hu"], handMano: "hu", pHand: [card("h1", 9), card("h2", 2)],
      aiHand: [card("a2", 1)], table: [{ card: card("a1", 3), player: "ai" }], pfirst: { ai: true, hu: true }, _gen: Symbol("mao") }));
    w.humanPlay(0);
    expect(both(w.TT_G.table)).toBe(true);
    // Durante os 1,85 s da apuração o jogador aperta Truco (a vez e a fase ainda parecem dele) e depois corre.
    w.clock.advance(300);
    w.humanTruco();
    w.humanFold();
    w.clock.advance(1_500); // a IA, com mão fraca, recusaria o Truco aqui
    w.clock.advance(400); // apuração da vaza: o jogador ganha a mão
    expect(w.TT_G.score).toEqual({ hu: 4, ai: 3 });
    expect(w.hist.filter(h => /ganhou a mão|correu/.test(h.msg))).toHaveLength(1);
  });

  it("com a mão decidida, nada do jogador soma ponto antes da próxima distribuição", () => {
    const w = engineWorld(hand({ char: gauchao(), phase: "playing", turn: "hu", score: { hu: 3, ai: 3 }, envChain: [], envBet: 0,
      envChal: null, lastEnvChal: null, envRes: true, rw: ["hu"], handMano: "hu", mano: "ai", handNo: 4, pHand: [card("h1", 9), card("h2", 2)],
      aiHand: [card("a2", 1)], table: [{ card: card("a1", 3), player: "ai" }], pfirst: { ai: true, hu: true }, _gen: Symbol("mao") }));
    w.humanPlay(0);
    w.clock.advance(1_850); // mão decidida: +1 para o jogador, próxima mão em 1,9 s
    expect(w.TT_G.score).toEqual({ hu: 4, ai: 3 });
    w.humanTruco(); w.humanFold(); w.humanPlay(0);
    w.clock.advance(100);
    expect(w.TT_G.score).toEqual({ hu: 4, ai: 3 });
    // A resposta a um Truco aceito aqui venceria antes da próxima mão (1,5 s < 1,9 s) e somaria ponto.
    w.clock.advance(2_000);
    expect(w.TT_G.handNo).toBe(5); // a próxima mão foi distribuída, uma vez
    expect(w.TT_G.score).toEqual({ hu: 4, ai: 3 });
  });
});

describe("auditoria rodada 3: validação antes de qualquer efeito (P2-23-12)", () => {
  // Flor dos dois lados: só assim a Flor fica pendente (regra da casa de 06/12: contra quem não tem flor vale 3 na hora).
  const florPending = () => hand({ char: gauchao(), phase: "playing", turn: "hu", envChain: [], envBet: 0, envChal: null, lastEnvChal: null,
    hFlor: { ai: true, hu: true }, florChain: [], flBet: 0, florChal: null, rw: [], _gen: Symbol("mao") });

  it("Flor cantada de novo durante a negociação pendente não muda aposta, turno, histórico nem agenda outra resposta", () => {
    const w = engineWorld(florPending());
    w.humanFlor("flor");
    const after = { flBet: w.TT_G.flBet, florChain: [...w.TT_G.florChain], turn: w.TT_G.turn, phase: w.TT_G.phase };
    const pending = w.clock.pending();
    w.humanFlor("flor");
    w.humanFlor("contra_flor_resto");
    expect({ flBet: w.TT_G.flBet, florChain: w.TT_G.florChain, turn: w.TT_G.turn, phase: w.TT_G.phase }).toEqual(after);
    expect(w.clock.pending()).toBe(pending);
    expect(w.hist.filter(h => /Flor/.test(h.msg))).toHaveLength(1);
  });

  it("Envido cantado durante a revelação de outro Envido não muda a aposta que a revelação soma", () => {
    // A máquina cantou Envido (2); o jogador aceita e, na revelação, tenta cantar Falta Envido.
    const w = engineWorld(hand({ char: gauchao(), phase: "envido_neg", turn: "hu", envChain: ["envido"], envBet: 2, envChal: "ai",
      lastEnvChal: "ai", envPts: { ai: 20, hu: 30 }, score: { hu: 2, ai: 2 }, rw: [], pfirst: { ai: false, hu: false }, _gen: Symbol("mao") }));
    w.resolveEnvido(true);
    w.clock.advance(500);
    w.humanEnvido("falta_envido");
    expect(w.TT_G.envBet).toBe(2);
    w.clock.advance(5_000);
    expect(w.TT_G.score).toEqual({ hu: 4, ai: 2 });
  });

  it("aumento de Envido sem um Envido da máquina pendente não muda aposta nem turno", () => {
    const w = engineWorld(hand({ char: gauchao(), phase: "playing", turn: "hu", envChain: [], envBet: 0, envChal: null, lastEnvChal: null, _gen: Symbol("mao") }));
    w.humanCounter("falta_envido");
    expect(w.TT_G).toMatchObject({ envBet: 0, envChain: [], turn: "hu", phase: "playing" });
    expect(w.clock.pending()).toBe(0);
  });

  it("aceitar, correr ou aumentar sem Truco da máquina esperando resposta não muda nada", () => {
    const w = engineWorld(hand({ char: gauchao(), phase: "playing", turn: "hu", truLvl: 1, truChal: null, score: { hu: 1, ai: 1 }, _gen: Symbol("mao") }));
    w.acceptTruco(); w.refuseTruco(); w.humanRaiseTruco(2);
    expect(w.TT_G).toMatchObject({ phase: "playing", turn: "hu", truLvl: 1, truChal: null, score: { hu: 1, ai: 1 } });
    expect(w.clock.pending()).toBe(0);
  });

  it("resposta de Envido fora da negociação de Envido não fecha modal nem conta estatística", () => {
    const w = engineWorld(hand({ char: gauchao(), phase: "playing", turn: "hu", envChain: [], envChal: null, lastEnvChal: null, _gen: Symbol("mao") }));
    w.resolveEnvido(true);
    w.resolveEnvido(false);
    expect(w.closed).toEqual([]);
    expect(w.stats).toEqual([]);
    expect(w.TT_G.score).toEqual({ hu: 0, ai: 0 });
  });

  it("a resposta da IA a um Truco não age no meio de uma negociação de Envido", () => {
    const w = engineWorld(hand({ char: gauchao(), phase: "envido_neg", turn: "ai", truLvl: 2, truChal: "hu", lastTruChal: "hu",
      envChain: ["envido"], envBet: 2, envChal: "hu", lastEnvChal: "hu", aiHand: [card("a1", 1)], _gen: Symbol("mao") }), { random: () => 0.99 });
    w.aiRespondTruco();
    expect(w.TT_G).toMatchObject({ phase: "envido_neg", truLvl: 2, score: { hu: 0, ai: 0 } });
  });
});

describe("auditoria rodada 3: partidas inteiras com entradas repetidas e fora de hora", () => {
  /** O que o jogador pode fazer agora, do ponto de vista da tela (sem passo automático pendente). */
  function humanHasFloor(G: any): boolean {
    if (G._ended || G.phase === "game_over" || G._handEnding || (G._envResolving && !G.envRes) || both(G.table || [])) return false;
    if (G.turn !== "hu") return false;
    if (G.phase === "playing") return !(G.table || []).some((t: any) => t.player === "hu");
    if (G.phase === "truco_neg") return G.truChal === "ai" && !G._trucoAnswered;
    return G.phase === "envido_neg" || G.phase === "flor_neg";
  }

  function act(w: any, pick: () => number) {
    const G = w.TT_G;
    const any = (xs: Array<() => void>) => xs[Math.floor(pick() * xs.length)]();
    const actions: Array<() => void> = [
      () => w.humanPlay(Math.floor(pick() * 4)), () => w.humanTruco(), () => w.acceptTruco(), () => w.refuseTruco(),
      () => w.humanRaiseTruco(1 + Math.floor(pick() * 4)), () => w.humanEnvido(["envido", "real_envido", "falta_envido"][Math.floor(pick() * 3)]),
      () => w.humanCounter(["real_envido", "falta_envido"][Math.floor(pick() * 2)]), () => w.resolveEnvido(pick() < 0.5),
      () => w.humanFlor(["flor", "contra_flor", "contra_flor_resto"][Math.floor(pick() * 3)]), () => w.resolveFlor(pick() < 0.5),
      () => w.humanFold(),
    ];
    // Na maior parte das vezes o jogador faz o que a tela oferece; no resto, qualquer coisa (clique repetido,
    // tecla segurada, botão que ficou na tela, chamada fora de hora).
    const sensible = (): void => {
      if (G.phase === "truco_neg") return any([() => w.acceptTruco(), () => w.refuseTruco(), () => w.humanRaiseTruco(G.truLvl + 1)]);
      if (G.phase === "envido_neg") return any([() => w.resolveEnvido(true), () => w.resolveEnvido(false), () => w.humanCounter("falta_envido")]);
      if (G.phase === "flor_neg") return any([() => w.resolveFlor(true), () => w.resolveFlor(false), () => w.humanFlor("contra_flor")]);
      if (pick() < 0.75) return w.humanPlay(Math.floor(pick() * Math.max(1, G.pHand.length)));
      return any([() => w.humanTruco(), () => w.humanEnvido("envido"), () => w.humanFlor("flor"), () => w.humanFold()]);
    };
    const times = pick() < 0.2 ? 3 : 1;
    const fn = pick() < 0.65 ? sensible : () => any(actions);
    for (let i = 0; i < times; i++) fn();
  }

  function playGames(games: number) {
    const problems: string[] = [];
    let finished = 0;
    for (let game = 1; game <= games; game++) {
      const pick = seeded(game * 7919);
      // A meta é fixada pelo startGame (P2-057-01); deal() não a define mais.
      const w = engineWorld({ char: gauchao(), target: 18, score: { hu: 0, ai: 0 }, mano: game % 2 ? "hu" : "ai", handNo: 0, replay: [], hist: [] },
        { random: seeded(game * 104729), deckSeed: game * 1000 });
      w.deal();
      let last = { ...w.TT_G.score };
      let decided: { hand: number; score: string } | null = null;
      for (let step = 0; step < 6_000 && !w.TT_G._ended; step++) {
        const r = pick();
        try {
          if (r < 0.35) w.clock.advance(Math.floor(pick() * 2_600));
          else if (r < 0.5) w.clock.advance(Math.floor(pick() * 250));
          else act(w, pick);
        } catch (error) {
          problems.push(`partida ${game}, mão ${w.TT_G.handNo}: erro no motor (${(error as Error).message})`);
          break;
        }
        const G = w.TT_G;
        if (G.score.hu < last.hu || G.score.ai < last.ai) problems.push(`partida ${game}: placar diminuiu`);
        // Depois do acontecimento que encerra a mão, o placar dessa mão não muda mais.
        const ends = w.hist.filter((h: HistEntry) => h.hand === G.handNo && /ganhou a mão|correu/.test(h.msg));
        if (ends.length > 1) problems.push(`partida ${game}, mão ${G.handNo}: ${ends.length} encerramentos (${ends.map((h: HistEntry) => h.msg).join(" | ")})`);
        if (ends.length && (!decided || decided.hand !== G.handNo)) decided = { hand: G.handNo, score: JSON.stringify(G.score) };
        else if (decided && decided.hand === G.handNo && JSON.stringify(G.score) !== decided.score && !G._ended)
          problems.push(`partida ${game}, mão ${G.handNo}: ponto depois de a mão estar decidida`);
        for (const kind of [/ganhou o envido|Envido não-querido/, /ganhou a Flor|Flor não-querida/]) {
          const n = w.hist.filter((h: HistEntry) => h.hand === G.handNo && kind.test(h.msg)).length;
          if (n > 1) problems.push(`partida ${game}, mão ${G.handNo}: ${kind} ${n} vezes`);
        }
        if (w.clock.pending() === 0 && !G._ended && !humanHasFloor(G)) {
          problems.push(`partida ${game}, mão ${G.handNo}: parado (fase ${G.phase}, vez ${G.turn})`);
          break;
        }
        last = { ...G.score };
      }
      if (w.TT_G._ended) finished++;
      else problems.push(`partida ${game}: não terminou`);
      if (w.TT_P.games !== (w.TT_G._ended ? 1 : 0) || w.histories.length !== w.TT_P.games) problems.push(`partida ${game}: encerramento gravado ${w.TT_P.games} vezes`);
    }
    return { problems: [...new Set(problems)], finished };
  }

  it("500 partidas: cada mão termina uma vez, nenhum ponto depois de decidida, Envido e Flor uma vez, o jogo nunca para", () => {
    const { problems, finished } = playGames(500);
    expect(problems.slice(0, 15)).toEqual([]);
    expect(finished).toBe(500);
  }, 60_000);
});

describe("PR #57 rodada 2, P2-057-01: a meta é da partida inteira", () => {
  it("uma partida de 12 restaurada segue de 12 depois de uma nova mão; deal() não reatribui a meta", () => {
    const w = engineWorld(
      { char: gauchao(), target: 12, score: { hu: 4, ai: 3 }, mano: "hu", handMano: "ai", handNo: 3, replay: [], hist: [] },
      { random: seeded(57), deckSeed: 57 },
    );
    w.deal();
    expect(w.TT_G.handNo).toBe(4);
    expect(w.TT_G.target).toBe(12);
  });

  it("uma partida nova (startGame fixa 18) segue de 18 nas mãos seguintes", () => {
    const w = engineWorld(
      { char: gauchao(), target: 18, score: { hu: 0, ai: 0 }, mano: "hu", handNo: 0, replay: [], hist: [] },
      { random: seeded(58), deckSeed: 58 },
    );
    w.deal();
    w.deal();
    expect(w.TT_G.target).toBe(18);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Auditoria rodada 3 (PR #23), P2-23-11: uma desistência e uma recusa por mão. Com o motor
// inteiro (inclusive o fim da partida de verdade): cada caminho que encerra a mão ou paga uma
// recusa (correr, Truco recusado pelo jogador ou pela máquina, Envido e Flor não queridos) soma
// uma vez, distribui uma vez e encerra a partida uma vez, com clique repetido, Esc repetido,
// resposta da máquina repetida e os outros caminhos chamados logo depois.
// ─────────────────────────────────────────────────────────────────────────────────────────────
describe("auditoria rodada 3: uma desistência e uma recusa por mão (P2-23-11)", () => {
  const base = (extra: Record<string, unknown> = {}) => hand({ char: gauchao(), phase: "playing", turn: "hu", envChain: [], envBet: 0,
    envChal: null, lastEnvChal: null, score: { hu: 4, ai: 4 }, handNo: 3, pfirst: { ai: true, hu: false }, pHand: [card("h1", 5)], aiHand: [card("a1", 1)], _gen: Symbol("mao"), ...extra });
  /** Tudo o que o jogador e a máquina poderiam disparar de novo depois de a mão estar decidida. */
  const everythingAgain = (w: any) => {
    w.humanFold(); w.refuseTruco(); w.acceptTruco(); w.resolveEnvido(false); w.resolveEnvido(true);
    w.resolveFlor(false); w.resolveFlor(true); w.aiRespondTruco(); w.aiRespondEnvido(); w.aiRespondFlor();
  };

  it("correr repetido: 1 ponto, uma distribuição, e nenhum outro caminho soma antes da mão seguinte", () => {
    const w = engineWorld(base());
    w.humanFold(); w.humanFold(); w.humanFold();
    everythingAgain(w);
    expect(w.TT_G.score).toEqual({ hu: 4, ai: 5 });
    w.clock.advance(1_199);
    expect(w.TT_G.handNo).toBe(3);
    w.clock.advance(1);
    expect(w.TT_G.handNo).toBe(4);
    w.clock.advance(60); // só a animação da distribuição; depois disso não há outra distribuição marcada
    expect(w.TT_G.handNo).toBe(4);
    expect(w.TT_G.score).toEqual({ hu: 4, ai: 5 });
    expect(w.hist.filter(h => /correu/.test(h.msg))).toHaveLength(1);
  });

  it("correr com a máquina a um ponto da meta: o ponto, um fim de partida, um histórico e nenhuma distribuição", () => {
    const w = engineWorld(base({ score: { hu: 4, ai: 11 } }));
    w.humanFold(); w.humanFold();
    everythingAgain(w);
    w.clock.advance(10_000);
    expect(w.TT_G.score).toEqual({ hu: 4, ai: 12 });
    expect(w.TT_G.phase).toBe("game_over");
    expect(w.TT_G.handNo).toBe(3);
    expect(w.histories).toHaveLength(1);
    expect(w.TT_P.games).toBe(1);
    expect(w.TT_P.losses).toBe(1);
  });

  it("correr não vale se o jogador desiste na confirmação, nem se a mão mudou enquanto ela estava aberta", () => {
    const w = engineWorld(base());
    w.confirm = () => false;
    w.humanFold();
    expect(w.TT_G.score).toEqual({ hu: 4, ai: 4 });
    // A mão foi decidida por outro caminho com a confirmação na tela (callback atrasado).
    w.confirm = () => { w.TT_G._handEnding = true; return true; };
    w.humanFold();
    expect(w.TT_G.score).toEqual({ hu: 4, ai: 4 });
    expect(w.clock.pending()).toBe(0);
  });

  // A vez da máquina não é mais barreira para correr (P2-058-01: o pé corre antes de a mão jogar).
  it("correr numa negociação ou com a vaza em apuração não vale", () => {
    for (const extra of [{ phase: "truco_neg", truChal: "ai", truLvl: 2 }, { phase: "envido_neg" }, { phase: "flor_neg" },
      { table: [{ card: card("h9", 9), player: "hu" }, { card: card("a9", 3), player: "ai" }] }, { _ended: true }]) {
      const w = engineWorld(base(extra));
      w.humanFold();
      expect(w.TT_G.score, JSON.stringify(Object.keys(extra))).toEqual({ hu: 4, ai: 4 });
      expect(w.clock.pending()).toBe(0);
    }
  });

  it("Truco recusado pelo jogador (botão e Esc repetidos) e depois correr: só os pontos da recusa, uma distribuição", () => {
    const w = engineWorld(base({ phase: "truco_neg", truChal: "ai", lastTruChal: "ai", truLvl: 3, turn: "hu", _trucoAnswered: false }));
    w.refuseTruco(); w.refuseTruco();
    everythingAgain(w);
    expect(w.TT_G.score).toEqual({ hu: 4, ai: 6 }); // Retruco recusado: 2 pontos, uma vez
    w.clock.advance(5_000);
    expect(w.TT_G.handNo).toBe(4);
    expect(w.TT_G.score).toEqual({ hu: 4, ai: 6 });
  });

  it("Truco recusado pelo jogador com a máquina a um ponto da meta: um fim de partida só", () => {
    const w = engineWorld(base({ phase: "truco_neg", truChal: "ai", lastTruChal: "ai", truLvl: 2, turn: "hu", _trucoAnswered: false, score: { hu: 0, ai: 11 } }));
    w.refuseTruco(); w.refuseTruco();
    everythingAgain(w);
    w.clock.advance(10_000);
    expect(w.TT_G.score).toEqual({ hu: 0, ai: 12 });
    expect(w.histories).toHaveLength(1);
    expect(w.TT_G.handNo).toBe(3);
  });

  it("Truco recusado pela máquina, com a resposta dela disparada duas vezes: os pontos e a distribuição uma vez", () => {
    const w = engineWorld(base({ phase: "truco_neg", truChal: "hu", lastTruChal: "hu", truLvl: 2, turn: "ai" }), { random: () => 0.99 });
    w.aiRespondTruco(); w.aiRespondTruco();
    everythingAgain(w);
    expect(w.TT_G.score).toEqual({ hu: 5, ai: 4 });
    w.clock.advance(5_000);
    expect(w.TT_G.handNo).toBe(4);
    expect(w.TT_G.score).toEqual({ hu: 5, ai: 4 });
    expect(w.hist.filter(h => /disse Não quero/.test(h.msg))).toHaveLength(1);
  });

  it("Truco recusado pela máquina com o jogador a um ponto da meta: um fim de partida só", () => {
    const w = engineWorld(base({ phase: "truco_neg", truChal: "hu", lastTruChal: "hu", truLvl: 2, turn: "ai", score: { hu: 11, ai: 2 } }), { random: () => 0.99 });
    w.aiRespondTruco(); w.aiRespondTruco();
    everythingAgain(w);
    w.clock.advance(10_000);
    expect(w.TT_G.score).toEqual({ hu: 12, ai: 2 });
    expect(w.histories).toHaveLength(1);
    expect(w.TT_P.wins).toBe(1);
    expect(w.TT_G.handNo).toBe(3);
  });

  it("Envido não querido pelo jogador (Esc repetido): 1 ponto uma vez, e a mão segue sem distribuir", () => {
    const w = engineWorld(base({ phase: "envido_neg", envChain: ["envido"], envBet: 2, envChal: "ai", lastEnvChal: "ai", rw: [] }));
    w.resolveEnvido(false); w.resolveEnvido(false); w.resolveEnvido(true); w.aiRespondEnvido();
    w.clock.advance(5_000);
    expect(w.TT_G.score.ai).toBe(5);
    expect(w.TT_G.score.hu).toBe(4);
    expect(w.TT_G.handNo).toBe(3);
    expect(w.hist.filter(h => /Envido/.test(h.msg))).toHaveLength(1);
  });

  it("Envido não querido com a máquina a um ponto da meta: um fim de partida só", () => {
    const w = engineWorld(base({ phase: "envido_neg", envChain: ["envido"], envBet: 2, envChal: "ai", lastEnvChal: "ai", rw: [], score: { hu: 3, ai: 11 } }));
    w.resolveEnvido(false); w.resolveEnvido(false);
    everythingAgain(w);
    w.clock.advance(10_000);
    expect(w.TT_G.score).toEqual({ hu: 3, ai: 12 });
    expect(w.histories).toHaveLength(1);
  });

  it("Envido do jogador não querido pela máquina, com a resposta dela disparada duas vezes: 1 ponto uma vez", () => {
    const w = engineWorld(base({ phase: "envido_neg", turn: "ai", envChain: ["envido"], envBet: 2, envChal: "hu", lastEnvChal: "hu", envPts: { ai: 4, hu: 30 }, rw: [] }), { random: () => 0.99 });
    w.aiRespondEnvido(); w.aiRespondEnvido(); w.resolveEnvido(false);
    expect(w.TT_G.score.hu).toBe(5);
    expect(w.TT_G.score.ai).toBe(4);
  });

  it("Flor não querida pelo jogador (Esc repetido): os pontos da recusa uma vez; a um passo da meta, um fim só", () => {
    // Regra da casa de 06/12: a flor sozinha não se recusa. O jogador cantou Flor, a máquina foi direto ao Resto e o
    // jogador não quer: perde o que valia antes do Resto (a flor, 3).
    const flor = (score: { hu: number; ai: number }) => engineWorld(base({ phase: "flor_neg", florChain: ["flor", "contra_flor_resto"], flBet: -1, florChal: "ai", turn: "hu", rw: [], hFlor: { ai: true, hu: true }, score }));
    const w = flor({ hu: 4, ai: 4 });
    w.resolveFlor(false); w.resolveFlor(false); w.resolveFlor(true); w.aiRespondFlor();
    w.clock.advance(60);
    expect(w.TT_G.score.ai).toBe(7);
    expect(w.TT_G.score.hu).toBe(4);
    expect(w.TT_G.handNo).toBe(3);
    const end = flor({ hu: 4, ai: 9 });
    end.resolveFlor(false); end.resolveFlor(false);
    everythingAgain(end);
    end.clock.advance(10_000);
    expect(end.TT_G.score).toEqual({ hu: 4, ai: 12 });
    expect(end.histories).toHaveLength(1);
  });

  // Regra da casa de 06/12: a máquina sem flor não recusa a Flor; ela vale 3 direto para o jogador.
  it("Flor do jogador contra a máquina sem flor, com a resposta dela disparada duas vezes: os pontos uma vez", () => {
    const w = engineWorld(base({ phase: "flor_neg", florChain: ["flor"], flBet: 3, florChal: "hu", turn: "ai", rw: [], hFlor: { ai: false, hu: true } }));
    w.aiRespondFlor(); w.aiRespondFlor(); w.resolveFlor(false);
    expect(w.TT_G.score.hu).toBe(7);
    expect(w.TT_G.score.ai).toBe(4);
  });
});

describe("correr contra a máquina e a chance de Envido (Will, 2026-12-13)", () => {
  const world = (pfirst: { ai: boolean; hu: boolean }, extra: Record<string, unknown> = {}) => loadWorld(
    ["humanFold", "machineFoldPoints", "guardedTimeout", "markAction", "stepPending", "foldBlocked", "dealing"], {
      TT_G: hand({ phase: "playing", turn: "hu", score: { hu: 4, ai: 4 }, target: 12, handNo: 1, envChain: [], pfirst, _gen: Symbol("mao"), ...extra }),
      TT_P: player(), TT_TP: TRUCO_POINTS, confirm: () => true, stopTimer: () => {}, addHist: () => {}, toast: () => {}, renderScores: () => {},
      aiName: () => "Gauchão", aiNameHtml: () => "Gauchão", endGame: () => {}, deal: () => {},
    });

  it("ninguém jogou ainda: correr custa 2", () => {
    const w = world({ ai: false, hu: false });
    expect(w.machineFoldPoints()).toBe(2);
    w.humanFold();
    expect(w.TT_G.score).toEqual({ hu: 4, ai: 6 });
  });
  it("a máquina (mão) jogou sem pedir Envido: correr custa 1", () => {
    const w = world({ ai: true, hu: false });
    expect(w.machineFoldPoints()).toBe(1);
    w.humanFold();
    expect(w.TT_G.score).toEqual({ hu: 4, ai: 5 });
  });
  it("fora da vez, antes da primeira carta: a máquina (mão) ainda não jogou, e o Correr vale 2", () => {
    const w = world({ ai: false, hu: false }, { turn: "ai" });
    w.humanFold();
    expect(w.TT_G.score).toEqual({ hu: 4, ai: 6 });
  });
  it("Envido já resolvido: a chance passou, correr custa 1", () => {
    const w = world({ ai: false, hu: false }, { envRes: true, envChain: ["envido"] });
    expect(w.machineFoldPoints()).toBe(1);
  });
  it("não soma com o Truco aceito: Truco aceito antes da primeira carta continua 2, Retruco aceito 3", () => {
    expect(world({ ai: false, hu: false }, { truLvl: 2 }).machineFoldPoints()).toBe(2);
    expect(world({ ai: false, hu: false }, { truLvl: 3 }).machineFoldPoints()).toBe(3);
  });
});

// Rodada 3 do PR #58 (P2-058-01 e P2-058-03): o pé corre antes de a mão jogar, e o Envido segue o mesmo critério
// do servidor (isBeforeFirstCard: ninguém jogou carta na 1ª rodada).
describe("pé corre na vez da máquina e Envido só antes da primeira carta (P2-058-01, P2-058-03)", () => {
  const handWith = (extra: Record<string, unknown> = {}) => hand({
    char: gauchao(), phase: "playing", turn: "ai", mano: "ai", handMano: "ai", target: 18, score: { hu: 4, ai: 4 }, handNo: 1,
    envChain: [], envBet: 0, envChal: null, lastEnvChal: null, envRes: false, florChal: null, rw: [],
    pfirst: { ai: false, hu: false }, pHand: [card("h1", 9), card("h2", 2), card("h3", 4)],
    aiHand: [card("a1", 6), card("a2", 1), card("a3", 12)], table: [], _gen: Symbol("mao"),
    ...extra,
  });

  it("(a) o pé corre antes de a mão jogar: a máquina leva 2 (chance de Envido aberta)", () => {
    const w = engineWorld(handWith());
    w.humanFold();
    expect(w.TT_G.score).toEqual({ hu: 4, ai: 6 });
    expect(w.hist.filter(h => /Você correu/.test(h.msg))).toHaveLength(1);
  });

  it.each([[1, 1], [3, 3]])("(b) depois da primeira carta da máquina, sem Envido: correr vale o nível aceito (truLvl %i -> %i)", (truLvl, pts) => {
    const w = engineWorld(handWith({ turn: "hu", truLvl, pfirst: { ai: true, hu: false }, aiHand: [card("a1", 6), card("a2", 1)],
      table: [{ card: card("a3", 12), player: "ai" }] }));
    w.humanFold();
    expect(w.TT_G.score).toEqual({ hu: 4, ai: 4 + pts });
  });

  it("(c) a jogada da máquina já agendada não roda depois de o pé ter corrido; a mão seguinte é distribuída uma vez", () => {
    const w = engineWorld(handWith());
    w.aiTurn(); // a máquina vai jogar em 1,1 s
    w.humanFold(); // o pé corre antes
    w.clock.advance(1_150); // a jogada agendada venceria aqui, antes da distribuição (1,2 s)
    expect(w.TT_G.table).toEqual([]);
    expect(w.TT_G.aiHand).toHaveLength(3);
    expect(w.TT_G.score).toEqual({ hu: 4, ai: 6 });
    w.clock.advance(5_000);
    expect(w.TT_G.handNo).toBe(2);
    expect(w.TT_G.score).toEqual({ hu: 4, ai: 6 });
    expect(w.hist.filter(h => /Você correu/.test(h.msg))).toHaveLength(1);
  });

  // Pedido de 2026-12-14 ("funcionava até ontem"): o pé pede Envido depois da carta da máquina (mão), até a própria.
  it("(d) o Envido continua no botão quando a máquina jogou a primeira carta e o jogador ainda não", () => {
    const w = engineWorld(handWith({ turn: "hu", pfirst: { ai: true, hu: false }, aiHand: [card("a1", 6), card("a2", 1)],
      table: [{ card: card("a3", 12), player: "ai" }] }));
    expect(w.canHumanEnvido()).toBe(true);
    // Controle: depois da própria primeira carta, o Envido some.
    w.TT_G.pfirst = { ai: true, hu: true };
    expect(w.canHumanEnvido()).toBe(false);
  });

  // Pedido de 2026-12-14 (em todos os modos): a máquina como pé também pede Envido depois da carta do jogador (mão),
  // antes da própria carta. Resolvido o Envido, a vez volta para ela, que ainda precisa jogar.
  it("(e) a máquina (pé) pede Envido depois da primeira carta do jogador; resolvido, ela joga a carta", () => {
    const w = engineWorld(handWith({ turn: "ai", mano: "hu", handMano: "hu", envPts: { ai: 33, hu: 5 },
      pfirst: { ai: false, hu: true }, pHand: [card("h2", 2), card("h3", 4)], table: [{ card: card("h1", 9), player: "hu" }] }));
    w.aiTurn();
    w.clock.advance(1_200);
    expect(w.TT_G.phase).toBe("envido_neg");
    expect(w.TT_G.envChain).toEqual(["real_envido"]);
    expect(w.TT_G.turn).toBe("hu");
    expect(w.TT_G.aiHand).toHaveLength(3);
    w.resolveEnvido(false);
    expect(w.TT_G.envRes).toBe(true);
    expect(w.TT_G.turn).toBe("ai");
    w.clock.advance(5_000);
    expect(w.TT_G.aiHand).toHaveLength(2);
    // As duas cartas fecharam a 1ª vaza (o jogador não jogou de novo).
    expect(w.TT_G.rw).toHaveLength(1);
    expect(w.TT_G.pHand).toHaveLength(2);
  });

  it("(e2) a máquina (pé) com envido baixo não pede e joga a carta direto", () => {
    const w = engineWorld(handWith({ turn: "ai", mano: "hu", handMano: "hu", envPts: { ai: 4, hu: 5 },
      pfirst: { ai: false, hu: true }, pHand: [card("h2", 2), card("h3", 4)], table: [{ card: card("h1", 9), player: "hu" }] }));
    w.aiTurn();
    w.clock.advance(1_200);
    expect(w.TT_G.envChain).toEqual([]);
    expect(w.TT_G.aiHand).toHaveLength(2);
  });

  it("(e3) a máquina (pé) com flor canta a Flor depois da carta do jogador; vale 3 e a vez volta para ela", () => {
    const w = engineWorld(handWith({ turn: "ai", mano: "hu", handMano: "hu", envPts: { ai: 31, hu: 5 }, hFlor: { ai: true, hu: false },
      florChain: [], flBet: 0, pfirst: { ai: false, hu: true }, pHand: [card("h2", 2), card("h3", 4)],
      table: [{ card: card("h1", 9), player: "hu" }] }));
    w.aiTurn();
    w.clock.advance(1_200);
    expect(w.TT_G.envRes).toBe(true);
    expect(w.TT_G.score.ai).toBe(4 + 3);
    expect(w.TT_G.phase).toBe("playing");
    expect(w.TT_G.turn).toBe("ai");
    w.clock.advance(5_000);
    expect(w.TT_G.aiHand).toHaveLength(2);
  });

  it("(e4) depois da própria primeira carta a máquina não canta mais", () => {
    const w = engineWorld(handWith({ turn: "ai", envPts: { ai: 33, hu: 5 }, pfirst: { ai: true, hu: false }, table: [] }));
    w.aiTurn();
    w.clock.advance(1_200);
    expect(w.TT_G.envChain).toEqual([]);
  });
});

// PR #64, rodada 2 do GPT (P3-064-01 e P3-064-02): o fluxo completo contra a máquina com o Envido depois da carta
// adversária (aceito, recusado, aumentado e Falta Envido que fecha a partida), a comprovação com a mão original e as
// travas da Flor (abrir só antes da própria carta; a flor obrigatória de quem recebe o Envido vale mesmo depois dela,
// decisão do Will de 14/12). Cartas de verdade (naipe e valor de envido) para a comprovação.
describe("PR #64, rodada 2: contra a máquina, Envido e Flor depois da carta adversária", () => {
  const DECK = makeDeck();
  const K = (id: string) => ({ ...DECK.find(c => c.id === id)! });
  const ids = (cards: Array<{ id: string }> | undefined) => (cards ?? []).map(c => c.id).sort();
  const PROOF = ["cpuShowdownEntry", "cpuFullHand", "cpuProofCards", "cpuFaltaEnvidoValue", "cpuEnvidoBet"];
  /** A máquina é a mão e jogou o 7 de Copas (ficou com o 6 de Copas e o Ás de Ouros: 33); o jogador (pé) ainda não jogou. */
  const afterAiCard = (extra: Record<string, unknown> = {}) => hand({
    char: gauchao(), phase: "playing", turn: "hu", mano: "hu", handMano: "ai", target: 18, score: { hu: 4, ai: 4 }, handNo: 1,
    envChain: [], envBet: 0, envChal: null, lastEnvChal: null, envRes: false, florChain: [], flBet: 0, florChal: null, rw: [],
    pfirst: { ai: true, hu: false }, pHand: [K("5-Espadas"), K("4-Espadas"), K("12-Bastos")],
    aiHand: [K("6-Copas"), K("1-Ouros")], table: [{ card: K("7-Copas"), player: "ai" }],
    envPts: { ai: 33, hu: 29 }, hFlor: { ai: false, hu: false }, showdown: [], _gen: Symbol("mao"),
    ...extra,
  });

  it("Envido aceito: a máquina ganha com 33 e comprova com o 7 (na mesa) e o 6 de Copas; a vez volta ao jogador", () => {
    const w = engineWorld(afterAiCard(), { random: () => 0.99, extra: PROOF });
    expect(w.canHumanEnvido()).toBe(true);
    w.humanEnvido("envido");
    expect(w.TT_G).toMatchObject({ phase: "envido_neg", turn: "ai", envChain: ["envido"] });
    w.clock.advance(1_800); // resposta da máquina: Quero (33, sem subir com o sorteio alto)
    w.clock.advance(5_000); // revelação dos pontos
    expect(w.TT_G).toMatchObject({ envRes: true, phase: "playing", turn: "hu", score: { hu: 4, ai: 6 } });
    expect(w.TT_G.showdown).toHaveLength(1);
    expect(w.TT_G.showdown[0]).toMatchObject({ who: "ai", kind: "envido", points: 33 });
    expect(ids(w.TT_G.showdown[0].cards)).toEqual(["6-Copas", "7-Copas"]);
    // A carta do jogador fecha a 1ª vaza.
    w.humanPlay(0);
    w.clock.advance(3_000);
    expect(w.TT_G.rw).toHaveLength(1);
  });

  it("Envido recusado: 1 para o jogador e a vez volta a ele", () => {
    const w = engineWorld(afterAiCard({ envPts: { ai: 10, hu: 29 } }), { random: () => 0.99, extra: PROOF });
    w.humanEnvido("envido");
    w.clock.advance(1_800);
    expect(w.TT_G).toMatchObject({ envRes: true, phase: "playing", turn: "hu", score: { hu: 5, ai: 4 } });
    expect(w.TT_G.showdown).toEqual([]);
  });

  it("Envido aumentado pela máquina (Real Envido) e aceito pelo jogador: 5 para ela e a vez volta ao jogador", () => {
    const w = engineWorld(afterAiCard(), { random: () => 0, extra: PROOF });
    w.humanEnvido("envido");
    w.clock.advance(1_800);
    expect(w.TT_G).toMatchObject({ phase: "envido_neg", turn: "hu", envChain: ["envido", "real_envido"] });
    w.resolveEnvido(true);
    w.clock.advance(5_000);
    expect(w.TT_G).toMatchObject({ envRes: true, phase: "playing", turn: "hu", score: { hu: 4, ai: 9 } });
    expect(ids(w.TT_G.showdown[0].cards)).toEqual(["6-Copas", "7-Copas"]);
  });

  it("Falta Envido depois da carta da máquina fecha a partida: 16 + 2 = 18, uma vez só", () => {
    const w = engineWorld(afterAiCard({ score: { hu: 4, ai: 16 } }), { random: () => 0.99, extra: PROOF });
    w.humanEnvido("falta_envido");
    w.clock.advance(1_800);
    w.clock.advance(5_000);
    expect(w.TT_G.score).toEqual({ hu: 4, ai: 18 });
    expect(w.TT_G.phase).toBe("game_over");
    expect(w.histories).toHaveLength(1);
    expect(ids(w.TT_G.showdown[0].cards)).toEqual(["6-Copas", "7-Copas"]);
  });

  it("flor obrigatória da máquina que já jogou (decisão do Will): o Envido do jogador vira a Flor dela, 3 cartas na comprovação", () => {
    const w = engineWorld(afterAiCard({ aiHand: [K("6-Copas"), K("5-Copas")], hFlor: { ai: true, hu: false }, envPts: { ai: 38, hu: 29 } }),
      { random: () => 0.99, extra: PROOF });
    w.humanEnvido("envido");
    expect(w.TT_G).toMatchObject({ envRes: true, envChain: [], score: { hu: 4, ai: 7 }, phase: "playing", turn: "hu" });
    expect(w.TT_G.showdown[0]).toMatchObject({ who: "ai", kind: "flor", points: 38 });
    expect(ids(w.TT_G.showdown[0].cards)).toEqual(["5-Copas", "6-Copas", "7-Copas"]);
  });

  it("P3-064-01: a máquina não abre a Flor por conta própria depois da carta dela", () => {
    const w = engineWorld(afterAiCard({ turn: "ai", aiHand: [K("6-Copas"), K("5-Copas")], hFlor: { ai: true, hu: false } }), { extra: PROOF });
    w.aiCallFlor();
    expect(w.TT_G).toMatchObject({ florChain: [], florChal: null, score: { hu: 4, ai: 4 }, phase: "playing" });
  });

  /** O jogador é a mão e jogou o 7 de Copas (ficou com o 6 e o 5 de Copas: flor de 38); a máquina (pé) ainda não jogou. */
  const afterHumanCard = (extra: Record<string, unknown> = {}) => afterAiCard({
    turn: "ai", handMano: "hu", mano: "ai", pfirst: { ai: false, hu: true },
    pHand: [K("6-Copas"), K("5-Copas")], aiHand: [K("5-Espadas"), K("4-Espadas"), K("12-Bastos")],
    table: [{ card: K("7-Copas"), player: "hu" }], envPts: { ai: 29, hu: 38 }, hFlor: { ai: false, hu: true },
    ...extra,
  });

  it("P3-064-01: o jogador não abre a Flor depois da própria carta (execução direta), mas a obrigatória vale", () => {
    const w = engineWorld(afterHumanCard({ turn: "hu" }), { extra: PROOF });
    w.humanFlor("flor");
    expect(w.TT_G).toMatchObject({ florChain: [], florChal: null, score: { hu: 4, ai: 4 } });
    w.humanFlor("flor", true);                     // sem Envido da máquina pendente, a Flor não é resposta a nada
    expect(w.TT_G).toMatchObject({ florChain: [], florChal: null, score: { hu: 4, ai: 4 } });
    Object.assign(w.TT_G, { phase: "envido_neg", envChal: "ai", lastEnvChal: "ai", envChain: ["envido"], turn: "hu" });
    w.humanFlor("flor", true);                     // com o Envido da máquina pendente, é o clique que a responde
    expect(w.TT_G).toMatchObject({ envRes: true, score: { hu: 7, ai: 4 } });
  });

  it("flor do jogador que já jogou: a máquina (pé) pede Envido, que fica pendente; ao clicar na Flor ela vale 3 e a vez volta à máquina", () => {
    const w = engineWorld(afterHumanCard(), { random: () => 0.99, extra: PROOF });
    w.aiTurn();
    w.clock.advance(1_200); // a máquina (29 pontos, acima do limiar dela) pede Envido; nada sai sozinho
    expect(w.TT_G).toMatchObject({ phase: "envido_neg", envChain: ["envido"], florChain: [], score: { hu: 4, ai: 4 } });
    w.resolveEnvido(true);                         // o Quero não vale para quem tem Flor
    expect(w.TT_G).toMatchObject({ phase: "envido_neg", envRes: false, score: { hu: 4, ai: 4 } });
    w.humanCounter("real_envido");                 // nem subir
    expect(w.TT_G.envChain).toEqual(["envido"]);
    w.humanFlor("flor", true);                     // o clique no botão Flor
    expect(w.TT_G).toMatchObject({ envRes: true, envChain: [], score: { hu: 7, ai: 4 } });
    expect(w.TT_G.showdown[0]).toMatchObject({ who: "hu", kind: "flor", points: 38 });
    expect(ids(w.TT_G.showdown[0].cards)).toEqual(["5-Copas", "6-Copas", "7-Copas"]);
    expect(w.TT_G.turn).toBe("ai");
    w.clock.advance(5_000);
    expect(w.TT_G.aiHand).toHaveLength(2);
    expect(w.TT_G.rw).toHaveLength(1);
  });
});

describe("barra de ações contra a máquina na vez dela (P2-058-01)", () => {
  /** Barra da mesa (#sbtns) com as funções reais de renderSideBtns; o que a tela recebe fica em `html.sbtns`. */
  const sideBar = (state: Record<string, unknown>) => {
    const html: Record<string, string> = {};
    const sbtns = { set innerHTML(value: string) { html.sbtns = value; }, get innerHTML() { return html.sbtns ?? ""; } };
    const w = loadWorld(["renderSideBtns", "sideBtn", "trucoAnswerOpen", "canHumanEnvido", "canHumanOpenFlor", "canHumanAnswerEnvidoWithFlor", "cpuNextEnvido", "stepPending", "foldBlocked", "dealing", "hideTrucoCall", "machineFoldPoints"], {
      TT_G: hand({ char: gauchao(), target: 18, ...state }), TT_P: player(), TT_TN: TRUCO_NAMES, TT_TP: TRUCO_POINTS,
      document: { getElementById: (id: string) => (id === "sbtns" ? sbtns : null) },
    });
    w.renderSideBtns();
    return html.sbtns ?? "";
  };

  it("na vez da máquina, antes de a mão jogar, a barra oferece só Correr (vale 2)", () => {
    const html = sideBar({ phase: "playing", turn: "ai", pfirst: { ai: false, hu: false }, rw: [], table: [], pHand: [card("h1", 9)], aiHand: [card("a1", 6)] });
    expect(html).toContain("humanFold()");
    expect(html).toContain("perde 2");
    expect(html).not.toContain("humanTruco()");
    expect(html).not.toContain("openEnvidoPick()");
    expect(html.match(/class="sb /g)).toHaveLength(1);
  });

  it("P3-064-01: o botão Flor some depois da própria primeira carta (aparece antes dela)", () => {
    const base = { phase: "playing", turn: "hu", rw: [], envChain: [], envBet: 0, envChal: null, lastEnvChal: null, hFlor: { ai: false, hu: true },
      pHand: [card("h1", 9)], aiHand: [card("a1", 6)] };
    expect(sideBar({ ...base, pfirst: { ai: false, hu: false }, table: [] })).toContain("humanFlor('flor')");
    expect(sideBar({ ...base, pfirst: { ai: false, hu: true }, table: [{ card: card("h0", 4), player: "hu" }] })).not.toContain("humanFlor('flor')");
  });

  it("na minha vez, antes da primeira carta, a barra segue com Truco, Envido e Correr", () => {
    const html = sideBar({ phase: "playing", turn: "hu", pfirst: { ai: false, hu: false }, rw: [], table: [], envChain: [], envBet: 0, envChal: null, lastEnvChal: null, pHand: [card("h1", 9)], aiHand: [card("a1", 6)] });
    expect(html).toContain("humanTruco()");
    expect(html).toContain("openEnvidoPick()");
    expect(html).toContain("humanFold()");
  });
});

describe("vez depois de um Truco aceito contra a máquina (relato do Will, 18/12)", () => {
  it("perdi a 2ª, a máquina abre a 3ª e canta Truco, eu subo para Retruco e ela aceita: ela joga primeiro", () => {
    const w = engineWorld(hand({ char: gauchao(), phase: "playing", turn: "ai", score: { hu: 0, ai: 0 }, envChain: [], envBet: 0,
      envChal: null, lastEnvChal: null, envRes: true, rw: ["hu", "ai"], handMano: "hu", table: [], pfirst: { ai: false, hu: false },
      pHand: [card("h1", 9)], aiHand: [card("a1", 13)], _gen: Symbol("mao") }), { random: () => 0.99 });
    w.aiCallTruco();
    expect(w.TT_G).toMatchObject({ phase: "truco_neg", truChal: "ai", turn: "hu" });
    w.humanRaiseTruco(3);
    expect(w.TT_G).toMatchObject({ phase: "truco_neg", truLvl: 3, truChal: "hu", turn: "ai" });
    w.aiRespondTruco();
    w.clock.advance(3_000);
    expect(w.TT_G.phase).toBe("playing");
    // Quem ganhou a 2ª abre a 3ª: a máquina. Antes, a vez ia para quem subiu por último (eu).
    expect(w.TT_G.table.map((t: { player: string }) => t.player)[0]).toBe("ai");
  });

  it("eu abro a 3ª, canto Truco, a máquina sobe e eu aceito: eu jogo primeiro", () => {
    const w = engineWorld(hand({ char: gauchao(), phase: "playing", turn: "hu", score: { hu: 0, ai: 0 }, envChain: [], envBet: 0,
      envChal: null, lastEnvChal: null, envRes: true, rw: ["ai", "hu"], handMano: "ai", table: [], pfirst: { ai: false, hu: false },
      pHand: [card("h1", 9)], aiHand: [card("a1", 13)], _gen: Symbol("mao") }), { random: () => 0 });
    w.humanTruco();
    w.clock.advance(2_000);
    expect(w.TT_G).toMatchObject({ phase: "truco_neg", truChal: "ai", turn: "hu" });
    w.acceptTruco();
    expect(w.TT_G).toMatchObject({ phase: "playing", turn: "hu" });
  });
});
