// PR #72, P3-072-04: o comportamento (não o texto) dos cantos contra a máquina que NÃO podem falar: ação recusada pelo
// jogo, fora da vez, duplicada, sem efeito. A fala gravada só sai quando a ação é aceita de fato.
//
// As funções do canto (humanTruco, acceptTruco, refuseTruco, humanRaiseTruco, humanEnvido, humanCounter e resolveEnvido)
// e as condições delas (trucoAnswerOpen, canHumanEnvido, cpuNextEnvido, stepPending, markAction...) são as do próprio
// runtime, lidas do arquivo e executadas num mundo mínimo (como em motorDefeitos.test.ts). O que o teste espia é
// fxCallVoice / fxEnvidoVoice, as duas portas pelas quais a fala sai. MOTOR_RUNTIME aponta outro arquivo do runtime.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const runtime = readFileSync(
  process.env.MOTOR_RUNTIME ? resolve(process.env.MOTOR_RUNTIME) : resolve(process.cwd(), "client/public/game-runtime.js"),
  "utf8",
);

function topLevelFunction(name: string): string | null {
  const match = new RegExp(`^(?:async )?function ${name}\\(`, "m").exec(runtime);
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

const FUNCTIONS = [
  "humanTruco", "acceptTruco", "refuseTruco", "humanRaiseTruco", "humanEnvido", "humanCounter", "resolveEnvido",
  "trucoAnswerOpen", "canHumanEnvido", "canHumanAnswerEnvidoWithFlor", "cpuNextEnvido", "cpuEnvidoBet", "stepPending",
  "markAction", "guardedTimeout", "afterEnvido", "aiDelay",
];

type Voice = { key?: string; action?: string };

function load(state: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const voices: Voice[] = [];
  const delays: number[] = [];
  let timers = 0;
  const sources = FUNCTIONS.map(name => ({ name, source: topLevelFunction(name) })).filter((entry): entry is { name: string; source: string } => Boolean(entry.source));
  const local = new Set(sources.map(entry => entry.name));
  const store: Record<string, any> = {
    setTimeout: (_fn: unknown, ms: number) => { delays.push(ms); return ++timers; }, clearTimeout: () => {},
    Date, Math, JSON, Object, Array, String, Number, Boolean, Error, console: { error() {}, warn() {}, log() {} },
    TT_G: state, TT_P: { advStats: {} }, CFG: {}, BRACKET: { currentMatch: null }, CHARS: [], _gameStart: 0,
    TT_TN: ["", "", "Truco", "Retruco", "Vale Quatro"], TT_TP: [0, 1, 2, 3, 4],
    CPU_CANTO: { envido: "Envido", envido2: "Envido-Envido", real_envido: "Real Envido", falta_envido: "Falta Envido" },
    cpuBetText: (bet: number) => `${bet}pts`, envRefusePts: () => 1, aiName: () => "Gauchão", aiNameHtml: () => "Gauchão",
    escapeRoomText: (text: string) => text, slang: () => "",
    fxCallVoice: (key: string) => { voices.push({ key }); return true; },
    fxEnvidoVoice: (action: string) => { voices.push({ action }); return true; },
    ...extra,
  };
  const world = new Proxy(store, {
    has: (_t, key) => typeof key === "string" && !local.has(key),
    get: (target, key) => (key in target ? target[key as string] : typeof key === "symbol" ? undefined : mute()),
    set: (target, key, value) => { target[key as string] = value; return true; },
  });
  const exported = `return { ${sources.map(entry => entry.name).join(", ")} };`;
  const fns = new Function("__world", `with (__world) { ${sources.map(entry => entry.source).join("\n")}\n${exported} }`)(world);
  return { ...fns, voices, delays, store, timers: () => timers } as Record<string, any> & { voices: Voice[]; delays: number[]; store: Record<string, any>; timers: () => number };
}

const base = (extra: Record<string, unknown> = {}) => ({
  char: { id: "gauchao", name: "Gauchão", av: "🤠", diff: 1 }, target: 12, score: { hu: 0, ai: 0 },
  phase: "playing", turn: "hu", mano: "hu", handMano: "hu", handNo: 1, pHand: [], aiHand: [], table: [], rw: [],
  truLvl: 1, truChal: null, lastTruChal: null, envChain: [], envBet: 0, envChal: null, lastEnvChal: null, envRes: false,
  envPts: { ai: 20, hu: 30 }, florChain: [], flBet: 0, florChal: null, trucoPendEnv: false,
  hFlor: { ai: false, hu: false }, pfirst: { ai: false, hu: false }, replay: [], hist: [], ...extra,
});

/** O Truco da máquina esperando a resposta do jogador. */
const trucoPending = (extra: Record<string, unknown> = {}) => base({ phase: "truco_neg", turn: "hu", truLvl: 2, truChal: "ai", lastTruChal: "ai", ...extra });
/** O Envido da máquina esperando a resposta do jogador. */
const envidoPending = (extra: Record<string, unknown> = {}) => base({ phase: "envido_neg", turn: "hu", envChain: ["envido"], envBet: 2, envChal: "ai", lastEnvChal: "ai", ...extra });
const bothPlayed = [{ player: "hu", card: {} }, { player: "ai", card: {} }];

describe("falas dos cantos contra a máquina: Truco que o jogador canta", () => {
  it("o Truco aceito pelo jogo fala uma vez; repetido (já na negociação) não fala de novo", () => {
    const w = load(base());
    w.humanTruco();
    expect(w.voices).toEqual([{ key: "truco" }]);
    expect(w.store.TT_G.phase).toBe("truco_neg");
    w.humanTruco();
    w.humanTruco();
    expect(w.voices).toEqual([{ key: "truco" }]);
  });

  it.each([
    ["fora da vez do jogador", base({ turn: "ai" })],
    ["fora da fase de jogo (Envido pendente)", base({ phase: "envido_neg" })],
    ["com um passo automático pendente (vaza sendo apurada)", base({ table: bothPlayed })],
    ["com a mão encerrada à espera da próxima", base({ _handEnding: true })],
    ["depois do fim da partida", base({ _ended: true })],
    ["quando o próprio jogador foi o último a cantar", base({ lastTruChal: "hu" })],
    ["no Vale Quatro (nível máximo)", base({ truLvl: 4 })],
  ])("recusado pelo jogo, %s: nada fala e o estado não muda", (_name, state) => {
    const w = load(state);
    const before = JSON.stringify(state);
    w.humanTruco();
    expect(w.voices).toEqual([]);
    expect(JSON.stringify(w.store.TT_G)).toBe(before);
  });

  it("decisão que o aparelho não deixa gravar (markAction recusa): nada fala", () => {
    const w = load(base(), { cpuSaveOwnerStill: () => false, cpuSaveHalt: () => {} });
    w.humanTruco();
    expect(w.voices).toEqual([]);
    expect(w.store.TT_G.phase).toBe("playing");
  });

  it("Retruco cantado direto (nível 3, sem o Quero) não tem fala gravada", () => {
    const w = load(base({ truLvl: 2, lastTruChal: "ai" }));
    w.humanTruco();
    expect(w.store.TT_G.truLvl).toBe(3);
    expect(w.voices).toEqual([]);
  });
});

describe("falas dos cantos contra a máquina: resposta do jogador ao Truco da máquina", () => {
  it("Quero fala uma vez; o clique repetido não fala de novo", () => {
    const w = load(trucoPending());
    w.acceptTruco();
    w.acceptTruco();
    expect(w.voices).toEqual([{ key: "quero" }]);
  });

  it("Não quero fala uma vez; o clique repetido não fala de novo", () => {
    const w = load(trucoPending());
    w.refuseTruco();
    w.refuseTruco();
    expect(w.voices).toEqual([{ key: "nao_quero" }]);
    expect(w.store.TT_G.score.ai).toBe(1);
  });

  it("Quero e retruco (nível 3) e Quero e vale quatro (nível 4): cada um com a sua fala, uma vez", () => {
    const retruco = load(trucoPending());
    retruco.humanRaiseTruco(3);
    retruco.humanRaiseTruco(3);
    expect(retruco.voices).toEqual([{ key: "quero_retruco" }]);
    const vale4 = load(trucoPending({ truLvl: 3 }));
    vale4.humanRaiseTruco(4);
    vale4.humanRaiseTruco(4);
    expect(vale4.voices).toEqual([{ key: "quero_vale4" }]);
  });

  it.each([
    ["sem Truco da máquina pendente", base()],
    ["Truco que já foi respondido", trucoPending({ _trucoAnswered: true })],
    ["fora da vez do jogador", trucoPending({ turn: "ai" })],
    ["com um passo automático pendente", trucoPending({ table: bothPlayed })],
    ["depois do fim da partida", trucoPending({ _ended: true })],
  ])("resposta recusada pelo jogo, %s: Quero, Não quero e aumento ficam calados", (_name, state) => {
    const w = load(state);
    w.acceptTruco();
    w.refuseTruco();
    w.humanRaiseTruco(3);
    expect(w.voices).toEqual([]);
  });

  it("aumento para um nível que não é o próximo (ou acima de Vale Quatro) fica calado", () => {
    const w = load(trucoPending());
    w.humanRaiseTruco(4); // de Truco só se sobe para Retruco
    w.humanRaiseTruco(2);
    const high = load(trucoPending({ truLvl: 4 }));
    high.humanRaiseTruco(5);
    expect(w.voices).toEqual([]);
    expect(high.voices).toEqual([]);
  });

  it("decisão que o aparelho não deixa gravar: Quero, Não quero e aumento ficam calados", () => {
    const w = load(trucoPending(), { cpuSaveOwnerStill: () => false, cpuSaveHalt: () => {} });
    w.acceptTruco();
    w.refuseTruco();
    w.humanRaiseTruco(3);
    expect(w.voices).toEqual([]);
    expect(w.store.TT_G.phase).toBe("truco_neg");
  });
});

describe("falas dos cantos contra a máquina: Envido", () => {
  it("o canto aceito fala uma vez com o nome do canto; repetido (já na negociação) não fala de novo", () => {
    const w = load(base());
    w.humanEnvido("real_envido");
    w.humanEnvido("real_envido");
    w.humanEnvido("envido");
    expect(w.voices).toEqual([{ action: "real_envido" }]);
    expect(w.store.TT_G.phase).toBe("envido_neg");
  });

  it.each([
    ["fora da vez do jogador", base({ turn: "ai" })],
    ["depois da própria primeira carta", base({ pfirst: { ai: false, hu: true } })],
    ["com Envido já resolvido", base({ envRes: true })],
    ["com um passo automático pendente", base({ table: bothPlayed })],
    ["depois do fim da partida", base({ _ended: true })],
    ["com o jogador com Flor (a Flor não sai sozinha, mas o Envido dele não vale)", base({ hFlor: { ai: false, hu: true } })],
  ])("recusado pelo jogo, %s: nada fala", (_name, state) => {
    const w = load(state);
    w.humanEnvido("envido");
    expect(w.voices).toEqual([]);
    expect(w.store.TT_G.envChain).toEqual([]);
  });

  it("canto fora da ordem das regras da casa (Envido-Envido sem Envido antes) fica calado", () => {
    const w = load(base());
    w.humanEnvido("envido2");
    w.humanEnvido("canto_que_nao_existe");
    w.humanEnvido(undefined);
    expect(w.voices).toEqual([]);
    expect(w.store.TT_G.envChain).toEqual([]);
  });

  it("flor obrigatória da máquina: o Envido cai e a fala do Envido NÃO sai (o verso da Flor é quem fala)", () => {
    const w = load(base({ hFlor: { ai: true, hu: false } }), { aiCallFlor: () => {} });
    w.humanEnvido("envido");
    expect(w.voices).toEqual([]);
    expect(w.store.TT_G.envChain).toEqual([]);
  });

  it("decisão que o aparelho não deixa gravar: nada fala", () => {
    const w = load(base(), { cpuSaveOwnerStill: () => false, cpuSaveHalt: () => {} });
    w.humanEnvido("envido");
    expect(w.voices).toEqual([]);
  });

  it("aumento do Envido da máquina: fala uma vez; repetido, fora da ordem ou com Flor, fica calado", () => {
    const w = load(envidoPending());
    w.humanCounter("real_envido");
    w.humanCounter("real_envido");
    expect(w.voices).toEqual([{ action: "real_envido" }]);
    const blocked = [
      load(envidoPending({ turn: "ai" })),
      load(envidoPending({ lastEnvChal: "hu" })),
      load(envidoPending({ envRes: true })),
      load(envidoPending({ _envResolving: true })),
      load(envidoPending({ table: bothPlayed })),
      load(envidoPending({ hFlor: { ai: false, hu: true } })), // com Flor responde-se com a Flor, não se sobe
      load(base()),
    ];
    for (const other of blocked) other.humanCounter("real_envido");
    for (const other of blocked) expect(other.voices).toEqual([]);
    const outOfOrder = load(envidoPending({ envChain: ["real_envido"] }));
    outOfOrder.humanCounter("real_envido"); // depois do Real Envido só a Falta Envido
    outOfOrder.humanCounter("envido");
    expect(outOfOrder.voices).toEqual([]);
  });

  it("Quero e Não quero do Envido: uma vez cada; repetido, já resolvido, sem negociação ou com Flor, fica calado", () => {
    const yes = load(envidoPending());
    yes.resolveEnvido(true);
    yes.resolveEnvido(true);
    expect(yes.voices).toEqual([{ key: "quero" }]);
    const no = load(envidoPending({ envChal: "hu" }));
    no.resolveEnvido(false);
    no.resolveEnvido(false);
    expect(no.voices).toEqual([{ key: "nao_quero" }]);
    const blocked = [
      load(envidoPending({ envRes: true })),
      load(envidoPending({ _envResolving: true })),
      load(envidoPending({ _ended: true })),
      load(envidoPending({ table: bothPlayed })),
      load(base()), // sem negociação de Envido
    ];
    for (const other of blocked) { other.resolveEnvido(true); other.resolveEnvido(false); }
    for (const other of blocked) expect(other.voices).toEqual([]);
    // Quem tem Flor não aceita o Envido (responde com a Flor), mas pode dizer Não quero.
    const flor = load(envidoPending({ hFlor: { ai: false, hu: true } }));
    flor.resolveEnvido(true);
    expect(flor.voices).toEqual([]);
    flor.resolveEnvido(false);
    expect(flor.voices).toEqual([{ key: "nao_quero" }]);
  });

  it("decisão que o aparelho não deixa gravar: Quero e Não quero do Envido ficam calados", () => {
    const w = load(envidoPending(), { cpuSaveOwnerStill: () => false, cpuSaveHalt: () => {} });
    w.resolveEnvido(true);
    w.resolveEnvido(false);
    expect(w.voices).toEqual([]);
    expect(w.store.TT_G._envResolving).toBeFalsy();
  });
});

// P3-072-05: negociações rápidas. Quanto de cada fala o jogador ainda ouve quando a resposta da máquina chega? A máquina
// responde num prazo do motor (aiDelay, na velocidade mais rápida, ou um prazo fixo), e a fala nova corta a anterior.
// Os fins de fala abaixo são medidos nos mp3 (ffmpeg silencedetect, -40 dB; docs/falas-gravadas/MEDICAO.md). Nada aqui
// muda o motor nem a velocidade: o teste fixa os prazos reais e o quanto cada fala perde, para uma mudança nos prazos
// ou nas gravações não passar sem ser vista.
const SPEECH_END_S = { truco: 0.596, quero_retruco: 1.518, quero_vale4: 1.668, envido: 0.807, real_envido: 1.332, falta_envido: 1.218 };
const lost = (speechEndS: number, delayMs: number) => Math.max(0, Math.round((speechEndS - delayMs / 1000) * 1000) / 1000);

describe("falas dos cantos contra a máquina: negociações rápidas (medição do truncamento)", () => {
  const fastest = { CFG: { speed: 1 } };

  it("Truco do jogador: a máquina responde em 750 ms na velocidade mais rápida e a fala (0,60 s) já terminou: nada perdido", () => {
    const w = load(base(), fastest);
    w.humanTruco();
    expect(w.delays).toEqual([750]);
    expect(lost(SPEECH_END_S.truco, w.delays[0])).toBe(0);
  });

  it("Quero e retruco / Quero e vale quatro do jogador: a resposta da máquina vem em prazo fixo de 1,5 s, em qualquer velocidade", () => {
    const retruco = load(trucoPending(), fastest);
    retruco.humanRaiseTruco(3);
    const vale4 = load(trucoPending({ truLvl: 3 }), fastest);
    vale4.humanRaiseTruco(4);
    expect(retruco.delays).toEqual([1500]);
    expect(vale4.delays).toEqual([1500]);
    // Retruco: 0,02 s do fim (silêncio e respiração). Vale quatro: 0,17 s do fim da última palavra ("quatro"), a resposta da
    // máquina entra por cima. Medido, relatado e deixado como está (decisão de produto: fila de falas ou prazo maior).
    expect(lost(SPEECH_END_S.quero_retruco, retruco.delays[0])).toBe(0.018);
    expect(lost(SPEECH_END_S.quero_vale4, vale4.delays[0])).toBe(0.168);
  });

  it("Envido, Real Envido e Falta Envido do jogador: a máquina responde em prazo fixo de 1,7 s, depois do fim de qualquer fala", () => {
    for (const [action, end] of [["envido", SPEECH_END_S.envido], ["real_envido", SPEECH_END_S.real_envido], ["falta_envido", SPEECH_END_S.falta_envido]] as const) {
      const w = load(base(), fastest);
      w.humanEnvido(action);
      expect(w.delays, action).toEqual([1700]);
      expect(lost(end, w.delays[0]), action).toBe(0);
    }
    const counter = load(envidoPending(), fastest);
    counter.humanCounter("falta_envido");
    expect(counter.delays).toEqual([1700]);
  });

  it("a velocidade lenta só alonga o prazo do Truco (2,4 s), nunca o encurta", () => {
    const slow = load(base(), { CFG: { speed: 3 } });
    slow.humanTruco();
    expect(slow.delays).toEqual([2400]);
  });
});
