import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { onlineVoiceText } from "../../../server/onlineVoice";

// Falas gravadas dos cantos (pedido do Will, 15/12): "Truco", "Quero e retruco", "Quero e vale quatro", "Quero",
// "Não quero", "Envido", "Real Envido" e "Falta Envido", em voz grossa e gauchesca, quando o jogador, a máquina ou
// alguém da mesa online canta ou responde. Tudo atrás do interruptor "Efeitos sonoros" (CFG.sfx).
// MOTOR_RUNTIME aponta outro arquivo do runtime (por exemplo, o do commit anterior à correção) para mostrar que o teste
// falha antes e passa depois. Sem ela, vale o runtime do repositório.
const runtime = readFileSync(
  process.env.MOTOR_RUNTIME ? resolvePath(process.env.MOTOR_RUNTIME) : new URL("../../public/game-runtime.js", import.meta.url),
  "utf8",
);

function slice(from: string, to: string, source = runtime) {
  const a = source.indexOf(from);
  const b = source.indexOf(to, a + from.length);
  expect(a, from).toBeGreaterThan(-1);
  expect(b, to).toBeGreaterThan(a);
  return source.slice(a, b);
}

const FX_SOURCE = slice("// Verso fixo da Flor", "// AI speed multiplier");
const ONLINE_SOURCE = slice("function playOnlineVoice(", "function openOnlineEnvidoPicker(");

const FILES: Record<string, string> = {
  truco: "/audio/voz-truco.mp3", quero_retruco: "/audio/voz-quero-retruco.mp3", quero_vale4: "/audio/voz-quero-vale-quatro.mp3",
  quero: "/audio/voz-quero.mp3", nao_quero: "/audio/voz-nao-quero.mp3", envido: "/audio/voz-envido.mp3",
  real_envido: "/audio/voz-real-envido.mp3", falta_envido: "/audio/voz-falta-envido.mp3",
};

type FakeAudio = Record<string, any>;
function world(cfg: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  let now = 1_000_000;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const advance = (ms: number) => {
    const target = now + ms;
    for (;;) {
      const due = [...timers].filter(([, t]) => t.at <= target).sort((x, y) => x[1].at - y[1].at)[0];
      if (!due) break;
      timers.delete(due[0]);
      now = Math.max(now, due[1].at);
      due[1].fn();
    }
    now = target;
  };
  const log = { audible: [] as string[], mutedPlays: 0, pauses: 0, spoken: [] as string[], cancels: 0, online: [] as string[] };
  const audios: FakeAudio[] = [];
  const mode = { play: "ok" };
  const pending: { res: () => void; rej: () => void }[] = [];
  const winListeners: Record<string, (() => void)[]> = {};
  const docListeners: Record<string, (() => void)[]> = {};
  const ctx: Record<string, unknown> = {
    CFG: cfg, Date: { now: () => now }, Math, Array, String, JSON, Number, Object, Promise,
    SFX: new Proxy({}, { get: () => () => {} }),
    setTimeout: (fn: () => void, ms = 0) => { const id = nextId++; timers.set(id, { at: now + Math.max(0, ms), fn }); return id; },
    clearTimeout: (id: number) => { timers.delete(id); },
    navigator: { vibrate: () => true },
    SpeechSynthesisUtterance: function (this: { text: string }, text: string) { this.text = text; },
    window: {
      matchMedia: () => ({ matches: false }),
      speechSynthesis: { cancel: () => { log.cancels++; }, speak: (u: { text: string }) => { log.spoken.push(u.text); }, getVoices: () => [] },
      addEventListener: (ev: string, fn: () => void) => { (winListeners[ev] ||= []).push(fn); },
      removeEventListener: (ev: string, fn: () => void) => { winListeners[ev] = (winListeners[ev] || []).filter(f => f !== fn); },
      Audio: function (this: FakeAudio, src: string) {
        this.src = src; this.paused = true; this.ended = false; this.error = null; this.currentTime = 0; this.muted = false;
        this.play = () => {
          this.paused = false; this.ended = false;
          if (this.muted) log.mutedPlays++; else log.audible.push(this.src);
          if (mode.play === "throw") throw new Error("sem áudio");
          if (mode.play === "reject") return Promise.reject(new Error("bloqueado"));
          if (mode.play === "pending") return new Promise<void>((res, rej) => { pending.push({ res, rej: () => rej(new Error("bloqueado")) }); });
          return Promise.resolve();
        };
        this.pause = () => { this.paused = true; log.pauses++; };
        audios.push(this);
      },
    },
    document: {
      body: { appendChild: () => {} },
      addEventListener: (ev: string, fn: () => void) => { (docListeners[ev] ||= []).push(fn); },
      removeEventListener: (ev: string, fn: () => void) => { docListeners[ev] = (docListeners[ev] || []).filter(f => f !== fn); },
      getElementById: () => null, querySelector: () => null, querySelectorAll: () => [],
      createElement: () => ({ setAttribute() {}, remove() {}, style: {} }),
    },
    ...extra,
  };
  vm.createContext(ctx);
  vm.runInContext(FX_SOURCE, ctx);
  const run = (code: string) => vm.runInContext(code, ctx);
  const voice = () => audios.find(a => String(a.src).startsWith("/audio/voz-"))!;
  const flor = () => audios.find(a => a.src === "/audio/flor-verso.mp3")!;
  const finish = (a: FakeAudio) => { a.ended = true; a.paused = true; a.onended(); };
  const flush = () => new Promise<void>(res => setTimeout(res, 0));
  const touch = (ev = "pointerup") => (winListeners[ev] || []).slice().forEach(f => f());
  return { ctx, log, audios, mode, pending, winListeners, docListeners, run, voice, flor, finish, flush, touch, advance, pendingTimers: () => timers.size };
}

describe("falas gravadas dos cantos: tocar", () => {
  it("cada canto tem a sua fala, e só esses oito (sem Retruco/Vale Quatro soltos, sem nomes herdados de objeto)", () => {
    const w = world({ sfx: true });
    expect(w.run("JSON.stringify(FX_VOICE_FILES)")).toBe(JSON.stringify(FILES));
    for (const [key, file] of Object.entries(FILES)) {
      expect(w.run(`fxCallVoice('${key}')`), key).toBe(true);
      expect(w.log.audible.at(-1), key).toBe(file);
    }
    const before = w.log.audible.length;
    for (const bad of ["retruco", "vale4", "flor", "", "constructor", "toString", "__proto__", "hasOwnProperty"]) {
      expect(w.run(`fxCallVoice(${JSON.stringify(bad)})`), bad).toBe(false);
    }
    expect(w.run("fxCallVoice(undefined)||fxCallVoice(null)||fxCallVoice(7)||fxCallVoice({})")).toBe(false);
    expect(w.log.audible.length).toBe(before);
  });

  it("efeitos sonoros desligados: nenhuma fala, nenhum elemento de áudio criado para ela", () => {
    const w = world({ sfx: false });
    expect(w.run("fxCallVoice('truco')")).toBe(false);
    expect(w.run("fxEnvidoVoice('real_envido')")).toBe(false);
    expect(w.log.audible).toEqual([]);
    expect(w.audios.length).toBe(0);
  });

  it("um elemento só: a fala nova corta a anterior e troca o arquivo", () => {
    const w = world({ sfx: true });
    w.run("fxCallVoice('truco')");
    w.run("fxCallVoice('quero_retruco')");
    expect(w.audios.filter(a => String(a.src).startsWith("/audio/voz-")).length).toBe(1);
    expect(w.log.audible).toEqual([FILES.truco, FILES.quero_retruco]);
    expect(w.log.pauses).toBe(1);
    expect(w.run("fxVoiceIsPlaying()")).toBe(true);
    w.finish(w.voice());
    expect(w.run("fxVoiceIsPlaying()")).toBe(false);
    expect(w.pendingTimers()).toBe(0);
  });

  it("Envido contra a máquina: cada canto na sua fala, Envido-Envido dito como Envido, canto desconhecido calado", () => {
    const w = world({ sfx: true });
    for (const [action, key] of [["envido", "envido"], ["envido2", "envido"], ["real_envido", "real_envido"], ["falta_envido", "falta_envido"]]) {
      expect(w.run(`fxEnvidoVoice('${action}')`)).toBe(true);
      expect(w.log.audible.at(-1)).toBe(FILES[key]);
    }
    const n = w.log.audible.length;
    expect(w.run("fxEnvidoVoice('flor')||fxEnvidoVoice('constructor')||fxEnvidoVoice(undefined)")).toBe(false);
    expect(w.log.audible.length).toBe(n);
  });

  it("teto de 5 s: a fala que não avisa o fim é cortada e deixa de contar como tocando", () => {
    const w = world({ sfx: true });
    w.run("fxCallVoice('falta_envido')");
    w.advance(4999);
    expect(w.run("fxVoiceIsPlaying()")).toBe(true);
    w.advance(1);
    expect(w.run("fxVoiceIsPlaying()")).toBe(false);
    expect(w.voice().paused).toBe(true);
  });

  it("navegador recusou tocar (promessa rejeitada ou play lançando): não fica como tocando nem prende a narração", async () => {
    const w = world({ sfx: true });
    w.mode.play = "reject";
    expect(w.run("fxCallVoice('quero')")).toBe(true);
    w.run("fxEnvidoResult(true)");
    expect(w.log.spoken).toEqual([]);
    await w.flush();
    expect(w.run("fxVoiceIsPlaying()")).toBe(false);
    expect(w.log.spoken).toEqual(["Você ganhou o Envido!"]);
    w.mode.play = "throw";
    expect(w.run("fxCallVoice('quero')")).toBe(false);
    expect(w.run("fxVoiceIsPlaying()")).toBe(false);
  });

  it("evento de fim atrasado de uma fala antiga não encerra a fala nova", () => {
    const w = world({ sfx: true });
    w.run("fxCallVoice('truco')");
    w.run("fxCallVoice('quero')");
    const a = w.voice();
    a.ended = false; a.onended(); // evento velho: o elemento não terminou de verdade
    expect(w.run("fxVoiceIsPlaying()")).toBe(true);
  });
});

describe("falas gravadas dos cantos: convivência com as outras vozes", () => {
  it("a narração do resultado do Envido espera a fala acabar (o Quero não fica por baixo do 'Você ganhou')", () => {
    const w = world({ sfx: true });
    w.run("fxCallVoice('quero');fxEnvidoResult(false)");
    expect(w.log.spoken).toEqual([]);
    w.finish(w.voice());
    expect(w.log.spoken).toEqual(["Você perdeu o Envido."]);
  });

  it("narração que esperou demais (mais de 12 s) não é mais dita", () => {
    const w = world({ sfx: true });
    w.run("fxCallVoice('quero');fxEnvidoResult(true)");
    w.advance(4000);
    w.run("fxCallVoice('truco')"); // outra fala mantém o elemento ocupado
    w.advance(4000);
    w.run("fxCallVoice('truco')");
    w.advance(4500);
    w.finish(w.voice());
    expect(w.log.spoken).toEqual([]);
  });

  it("a fala corta a frase do personagem, mas nunca a narração em curso", () => {
    const w = world({ sfx: true });
    w.run("fxCallVoice('truco')");
    expect(w.log.cancels).toBe(1);
    w.finish(w.voice());
    w.run("fxEnvidoResult(true)");
    w.run("fxCallVoice('envido')");
    expect(w.log.cancels).toBe(1);
  });

  it("verso da Flor tem prioridade: tocando ou esperando, a fala não sai; ao começar, corta a fala em curso", () => {
    const w = world({ sfx: true });
    w.run("fxCallVoice('envido')");
    w.run("fxMyFlorVerse()");
    expect(w.run("fxVoiceIsPlaying()")).toBe(false);
    expect(w.voice().paused).toBe(true);
    expect(w.run("fxFlorAudioPlaying()")).toBe(true);
    expect(w.run("fxCallVoice('quero')")).toBe(false);
    expect(w.log.audible).toEqual([FILES.envido, "/audio/flor-verso.mp3"]);
    w.finish(w.flor());
    expect(w.run("fxCallVoice('quero')")).toBe(true);
  });

  it("verso da Flor esperando uma narração: a fala também não entra na frente", () => {
    const w = world({ sfx: true });
    w.run("fxEnvidoResult(true);fxMyFlorVerse()");
    expect(w.run("fxFlorAudioPlaying()")).toBe(false);
    expect(w.run("fxCallVoice('quero')")).toBe(false);
    expect(w.log.audible).toEqual([]);
  });

  it("desligar os efeitos sonoros corta a fala na hora e descarta a narração que esperava", () => {
    const w = world({ sfx: true }, { fxDealCancel: () => {} });
    w.run("fxCallVoice('nao_quero');fxEnvidoResult(true)");
    w.run("CFG.sfx=false;fxEffectsOff()");
    expect(w.voice().paused).toBe(true);
    expect(w.run("fxVoiceIsPlaying()")).toBe(false);
    w.advance(10_000);
    expect(w.log.spoken).toEqual([]);
    expect(w.pendingTimers()).toBe(0);
  });

  it("a frase do personagem e a voz do navegador do online ficam caladas enquanto a fala toca", () => {
    const speak = slice("function speak(text, charId = 'gauchao') {", "// Show voice indicator in bubble");
    expect(speak).toMatch(/fxVoiceIsPlaying\(\)\) return;[\s\S]*speechSynthesis\.cancel\(\)/);
    const online = slice("function playOnlineVoice(text) {", "function speakOnlineNegotiation(");
    expect(online).toMatch(/fxVoiceIsPlaying\(\)\) return;[\s\S]*new SpeechSynthesisUtterance/);
  });
});

describe("falas gravadas dos cantos: destravamento no iPhone (gesto do jogador)", () => {
  it("o primeiro toque destrava em mudo (nada audível), pausa e tira os ouvintes; a fala da máquina depois toca", async () => {
    const w = world({ sfx: true });
    expect(Object.keys(w.winListeners).sort()).toEqual(["mousedown", "pointerup"]);
    w.touch();
    expect(w.log.mutedPlays).toBe(1);
    expect(w.log.audible).toEqual([]);
    await w.flush();
    expect(w.voice().paused).toBe(true);
    expect(w.voice().muted).toBe(false);
    expect(w.winListeners.pointerup).toEqual([]);
    expect(w.winListeners.mousedown).toEqual([]);
    w.touch();
    expect(w.log.mutedPlays).toBe(1);
    expect(w.run("fxCallVoice('truco')")).toBe(true);
    expect(w.log.audible).toEqual([FILES.truco]);
  });

  it("os ouvintes da fala não se misturam com os do verso da Flor (documento) e vice-versa", () => {
    const w = world({ sfx: true });
    expect(Object.keys(w.docListeners).sort()).toEqual(["click", "keydown", "touchend"]);
    for (const ev of Object.keys(w.docListeners)) w.docListeners[ev].slice().forEach(f => f());
    expect(w.audios.every(a => a.src === "/audio/flor-verso.mp3")).toBe(true);
  });

  it("efeitos desligados: o toque não toca nada nem cria elemento; ligando depois, o próximo toque destrava", async () => {
    const cfg = { sfx: false };
    const w = world(cfg);
    w.touch();
    expect(w.audios.length).toBe(0);
    cfg.sfx = true;
    w.touch("mousedown");
    expect(w.log.mutedPlays).toBe(1);
    await w.flush();
    expect(w.run("fxVoiceUnlockState")).toBe("done");
  });

  it("destravamento recusado: os ouvintes ficam e o próximo toque tenta de novo", async () => {
    const w = world({ sfx: true });
    w.mode.play = "reject";
    w.touch();
    await w.flush();
    expect(w.run("fxVoiceUnlockState")).toBe("none");
    expect(w.voice().muted).toBe(false);
    expect(w.winListeners.pointerup.length).toBe(1);
    w.mode.play = "ok";
    w.touch();
    await w.flush();
    expect(w.run("fxVoiceUnlockState")).toBe("done");
  });

  it("destravamento pendente e uma fala de verdade começa: a resposta velha não pausa nem silencia a fala", async () => {
    const w = world({ sfx: true });
    w.mode.play = "pending";
    w.touch();
    w.touch(); // segundo toque com o primeiro pendente: não dispara outro play
    expect(w.log.mutedPlays).toBe(1);
    w.mode.play = "ok";
    w.run("fxCallVoice('quero')");
    expect(w.voice().muted).toBe(false);
    const pauses = w.log.pauses;
    w.pending[0].res();
    await w.flush();
    expect(w.log.pauses).toBe(pauses);
    expect(w.voice().muted).toBe(false);
    expect(w.run("fxVoiceIsPlaying()")).toBe(true);
    expect(w.run("fxVoiceUnlockState")).toBe("done"); // a fala de verdade confirmou
  });

  it("com uma fala tocando, o toque não mexe nela", () => {
    const w = world({ sfx: true });
    w.run("fxCallVoice('truco')");
    w.touch();
    expect(w.log.mutedPlays).toBe(0);
    expect(w.voice().muted).toBe(false);
    expect(w.voice().paused).toBe(false);
  });
});

describe("falas gravadas dos cantos: mesa online (aviso de voz do servidor)", () => {
  function online(cfg: Record<string, unknown>, voiceOn: boolean, room = "ATIVA1") {
    const w = world(cfg);
    vm.runInContext(`let onlineVoiceEnabled=${voiceOn},sioGameActive=true,sioRoom=${JSON.stringify(room)};const onlineVoiceVersions=new Map();`, w.ctx as vm.Context);
    // P3-072-01: a implementação REAL de playOnlineVoice (com as proteções do verso da Flor e da fala gravada), não um
    // espião. O que o navegador falou é o que chegou em speechSynthesis.speak().
    vm.runInContext(ONLINE_SOURCE, w.ctx as vm.Context);
    const played = w.log.spoken;
    let v = 0;
    const cue = (text: string, code = room, version = ++v) => w.run(`speakOnlineNegotiation(${JSON.stringify({ id: `${code}:${version}`, roomCode: code, version, text })})`);
    return { w, played, cue };
  }

  it("todo texto que o servidor manda para Truco, Envido, Quero e Não quero tem fala gravada", () => {
    const o = online({ sfx: true }, false);
    const cases: Array<[string, number, string]> = [
      ["call_truco", 2, "truco"], ["raise_truco", 3, "quero_retruco"], ["raise_truco", 4, "quero_vale4"],
      ["call_envido:envido", 1, "envido"], ["call_envido:envido2", 1, "envido"], ["call_envido:real_envido", 1, "real_envido"],
      ["call_envido:falta_envido", 1, "falta_envido"], ["accept_truco", 2, "quero"], ["accept_envido", 1, "quero"],
      ["refuse_truco", 2, "nao_quero"], ["refuse_envido", 1, "nao_quero"], ["team_action:accept_truco", 2, "quero"],
    ];
    for (const [event, level, key] of cases) {
      const text = onlineVoiceText(event, level)!;
      expect(text, event).toBeTypeOf("string");
      o.cue(text);
      expect(o.w.log.audible.at(-1), `${event} -> ${text}`).toBe(FILES[key]);
    }
    expect(o.played).toEqual([]); // com a fala gravada, a voz do navegador não repete o canto
  });

  it("efeitos ligados e voz do navegador desativada: a fala toca; o que não tem fala gravada fica calado", () => {
    const o = online({ sfx: true }, false);
    o.cue("Truco");
    o.cue(onlineVoiceText("call_truco", 3)!); // "Retruco" sem o Quero
    o.cue(onlineVoiceText("call_flor:flor", 1)!);
    expect(o.w.log.audible).toEqual([FILES.truco]);
    expect(o.played).toEqual([]);
  });

  it("voz do navegador ativada: o que não tem fala gravada segue nela; o que tem não é dito duas vezes", () => {
    const o = online({ sfx: true }, true);
    o.cue("Quero");
    o.w.finish(o.w.voice()); // a fala acabou: a voz do navegador pode falar o canto seguinte
    o.cue("Retruco");
    expect(o.w.log.audible).toEqual([FILES.quero]);
    expect(o.played).toEqual(["Retruco"]);
  });

  it("efeitos desligados: nenhuma fala gravada; a voz do navegador, se ativada, segue como era", () => {
    const off = online({ sfx: false }, false);
    off.cue("Truco");
    expect(off.w.log.audible).toEqual([]);
    expect(off.played).toEqual([]);
    const tts = online({ sfx: false }, true);
    tts.cue("Truco");
    expect(tts.w.log.audible).toEqual([]);
    expect(tts.played).toEqual(["Truco"]);
  });

  it("uma vez por versão, só da mesa ativa, e nada fora de ordem ou sem partida", () => {
    const o = online({ sfx: true }, false);
    o.cue("Truco", "VELHA9", 7);
    o.cue("Truco", "ATIVA1", 4);
    o.cue("Envido", "ATIVA1", 3);
    o.cue("Truco", "ATIVA1", 4);
    expect(o.w.log.audible).toEqual([FILES.truco]);
    o.w.run("sioGameActive=false");
    o.cue("Quero", "ATIVA1", 9);
    expect(o.w.log.audible).toEqual([FILES.truco]);
  });

  it("texto que só parece um canto (nome herdado de objeto, outro tipo) não toca nada", () => {
    const o = online({ sfx: true }, false);
    for (const text of ["constructor", "toString", "__proto__", "truco", "Truco!"]) o.cue(text);
    o.w.run("speakOnlineNegotiation({id:'ATIVA1:99',roomCode:'ATIVA1',version:99,text:{toString(){return 'Truco';}}})");
    expect(o.w.log.audible).toEqual([]);
    expect(o.played).toEqual([]);
  });

  it("verso da Flor tocando: nem a fala gravada nem a voz do navegador (real) falam o canto por cima dele", () => {
    const o = online({ sfx: true }, true);
    o.w.run("fxMyFlorVerse()");
    o.cue("Quero");
    expect(o.w.log.audible).toEqual(["/audio/flor-verso.mp3"]);
    expect(o.played).toEqual([]);
    // Terminado o verso, o canto seguinte volta a ser dito.
    o.w.finish(o.w.flor());
    o.cue("Não quero");
    expect(o.w.log.audible.at(-1)).toBe(FILES.nao_quero);
  });

  it("fala gravada tocando: a voz do navegador (real) de um canto sem gravação espera, não fala por cima", () => {
    const o = online({ sfx: true }, true);
    o.cue("Quero");
    expect(o.w.log.audible).toEqual([FILES.quero]);
    o.cue("Retruco"); // sem fala gravada: iria para a voz do navegador, mas a fala em curso tem a vez
    expect(o.played).toEqual([]);
    o.w.finish(o.w.voice());
    o.cue("Vale Quatro");
    expect(o.played).toEqual(["Vale Quatro"]);
  });
});

describe("falas gravadas dos cantos: onde cada uma é chamada contra a máquina", () => {
  const body = (name: string) => slice(`function ${name}(`, "\n}\n");
  const CALL = "typeof fxCallVoice==='function'&&fxCallVoice";
  const ENV = "typeof fxEnvidoVoice==='function'&&fxEnvidoVoice(action)";

  it("Truco: quem canta (jogador ou máquina) diz Truco só no primeiro canto; Retruco e Vale Quatro soltos não têm fala", () => {
    expect(body("humanTruco")).toContain(`if(lvl===2)${CALL}('truco');`);
    expect(body("aiCallTruco")).toContain(`if(lvl===2)${CALL}('truco');`);
    // Só depois da validação e do registro da decisão (markAction): canto recusado pelo jogo não fala.
    for (const name of ["humanTruco", "aiCallTruco"]) {
      const b = body(name);
      expect(b.indexOf("markAction("), name).toBeGreaterThan(-1);
      expect(b.indexOf("fxCallVoice"), name).toBeGreaterThan(b.indexOf("markAction("));
    }
    // showTrucoModal também reabre depois de um Envido: a fala não mora nele, para não repetir o Truco.
    expect(body("showTrucoModal")).not.toContain("fxCallVoice");
  });

  it("resposta ao Truco: Quero, Não quero e o aumento (Quero e retruco / Quero e vale quatro), dos dois lados", () => {
    expect(body("acceptTruco")).toContain(`${CALL}('quero');`);
    expect(body("refuseTruco")).toContain(`${CALL}('nao_quero');`);
    expect(body("humanRaiseTruco")).toContain(`${CALL}(lvl===3?'quero_retruco':'quero_vale4');`);
    const ai = body("aiRespondTruco");
    expect(ai).toContain(`showTrucoModal();${CALL}(lvl===3?'quero_retruco':'quero_vale4');return;`);
    expect(ai).toContain(`SFX.click();${CALL}('quero');`);
    expect(ai).toContain(`SFX.win();${CALL}('nao_quero');`);
    for (const name of ["acceptTruco", "refuseTruco", "humanRaiseTruco", "aiRespondTruco"]) {
      const b = body(name);
      expect(b.indexOf("fxCallVoice"), name).toBeGreaterThan(b.indexOf("markAction("));
    }
  });

  it("Envido: o canto e os aumentos do jogador e da máquina, e o Quero / Não quero de quem responde", () => {
    const he = body("humanEnvido");
    expect(he).toContain(ENV);
    // Flor obrigatória da máquina: o Envido cai e o verso da Flor toca; a fala do Envido não entra nesse ramo.
    expect(he.indexOf(ENV)).toBeGreaterThan(he.indexOf("aiCallFlor(true)"));
    expect(body("humanCounter")).toContain(`SFX.envido();${ENV};`);
    expect(body("showEnvidoChallenge")).toContain(ENV);
    const res = body("resolveEnvido");
    expect(res).toContain(`${CALL}(accept?'quero':'nao_quero');`);
    expect(res.indexOf("fxCallVoice")).toBeGreaterThan(res.indexOf("markAction('envido-resolvido')"));
    // O Quero é chamado antes da narração do resultado: a narração espera a fala (fxNarrate).
    expect(res.indexOf("fxCallVoice")).toBeLessThan(res.indexOf("fxEnvidoResult"));
  });

  it("showEnvidoChallenge só é chamado quando a máquina (ou o adversário) canta ou sobe: a fala não repete em reabertura", () => {
    const calls = runtime.split("showEnvidoChallenge(").length - 1;
    expect(calls).toBe(5); // a definição + applyNetMove + aiCallEnvido + os dois aumentos de aiRespondEnvido
  });
});

describe("falas gravadas dos cantos: a Flor interrompe a fala sem perder a narração (P2-072-02)", () => {
  it("fala + resultado do Envido esperando + Flor começa: a fala é cortada e o resultado é narrado depois do verso", () => {
    const w = world({ sfx: true });
    w.run("fxCallVoice('quero');fxEnvidoResult(true)");
    expect(w.log.spoken).toEqual([]);
    w.run("fxMyFlorVerse()");
    expect(w.voice().paused).toBe(true);
    expect(w.run("fxVoiceIsPlaying()")).toBe(false);
    expect(w.log.spoken).toEqual([]); // o verso toca; a narração espera
    w.finish(w.flor());
    expect(w.log.spoken).toEqual(["Você ganhou o Envido!"]);
  });

  it("o verso termina pelo teto de 9 s: a narração que esperou ainda é dita", () => {
    const w = world({ sfx: true });
    w.run("fxCallVoice('nao_quero');fxEnvidoResult(false)");
    w.run("fxMyFlorVerse()");
    w.advance(9000);
    expect(w.log.spoken).toEqual(["Você perdeu o Envido."]);
  });

  it("a data original da narração vale: passado o prazo de validade (12 s), ela não é mais dita", () => {
    const w = world({ sfx: true });
    w.run("fxCallVoice('quero');fxEnvidoResult(true)");
    w.advance(4000);
    w.run("fxMyFlorVerse()"); // a fala ainda tocava; o verso corta e fica com a narração (4 s de idade)
    w.advance(9000);          // o verso chega ao teto: a narração tem 13 s
    expect(w.log.spoken).toEqual([]);
  });

  it("a narração mais nova, dita durante o verso, vale no lugar da que veio da fala (fica só a última)", () => {
    const w = world({ sfx: true });
    w.run("fxCallVoice('quero');fxEnvidoResult(true)");
    w.run("fxMyFlorVerse()");
    w.run("fxEnvidoResult(false)");
    w.finish(w.flor());
    expect(w.log.spoken).toEqual(["Você perdeu o Envido."]);
  });

  it("cancelamento definitivo continua descartando: desligar os efeitos ou sair da mesa não deixa narração para depois", () => {
    const w = world({ sfx: true }, { fxDealCancel: () => {} });
    w.run("fxCallVoice('quero');fxEnvidoResult(true);fxMyFlorVerse()");
    w.run("CFG.sfx=false;fxEffectsOff()");
    w.advance(10_000);
    expect(w.log.spoken).toEqual([]);
  });
});

describe("falas gravadas dos cantos: ciclo de vida da partida (P2-072-03)", () => {
  const SHOW = slice("function show(id){", "function openAISelection(");
  const RELEASE = slice("function releaseOnlineTable(", "function confirmLeaveOnlineMatch(");
  const ENTERED = slice("function noteOnlineTableEntered() {", "// Aposenta a conexão da mesa deixada");

  /** O mundo das falas com as funções reais de show, releaseOnlineTable e noteOnlineTableEntered, e o resto mudo. */
  function lifecycle() {
    const w = world({ sfx: true }, { fxDealCancel: () => {} });
    const el = { style: { removeProperty() {} }, classList: { add() {}, remove() {} }, remove() {} };
    Object.assign((w.ctx as any).document, { getElementById: () => el, querySelectorAll: () => [] });
    vm.runInContext(`
      let sioGameActive = true, sioRoom = 'ATIVA1', sioSpectating = null, awaitingLeftResult = null, awaitingLeftTimer = null;
      const TT_P = { name: 'Will' }, sessionStorage = { removeItem() {} }, console = { warn() {}, error() {}, log() {} };
      function cpuSaveLeft() {} function renderHome() {} function renderProfile() {}
      function currentSocketUserId() { return 1; }
      var onlineNavigationGen = 0, onlineNavigationRoom = null;
      function trackOnlineNavigation() { const c = sioRoom ? String(sioRoom) : null; if (c === onlineNavigationRoom) return; onlineNavigationRoom = c; onlineNavigationGen += 1; }
      function onlineHandClear() {} function forgetExpectedOnlineTable() {} function stopOnlineStateSync() {}
      function closeOnlineModal() {} function forgetOnlineShowdown() {} function cancelPendingSpectate() {}
      function dropRetiredSocket() {}
    `, w.ctx as vm.Context);
    vm.runInContext(`${SHOW}\n${RELEASE}\n${ENTERED}`, w.ctx as vm.Context);
    // Uma fala em curso e uma narração esperando por ela.
    const start = () => { w.run("fxCallVoice('quero');fxEnvidoResult(true)"); expect(w.run("fxVoiceIsPlaying()")).toBe(true); };
    return { w, start };
  }
  const silent = (w: ReturnType<typeof world>) => {
    expect(w.run("fxVoiceIsPlaying()")).toBe(false);
    expect(w.voice().paused).toBe(true);
    expect(w.pendingTimers()).toBe(0);
    w.advance(20_000);
    expect(w.log.spoken).toEqual([]);
  };

  it.each(["home", "online-lobby", "ai-selection", "profile-scr"])("sair da mesa para a tela %s corta a fala e descarta a narração, sem temporizador sobrando", screen => {
    const { w, start } = lifecycle();
    start();
    w.run(`show(${JSON.stringify(screen)})`);
    silent(w);
  });

  it.each(["game", "online-game"])("ficar na tela da partida (%s), como na tela de resultado, NÃO corta a última fala legítima", screen => {
    const { w, start } = lifecycle();
    start();
    w.run(`show(${JSON.stringify(screen)})`);
    expect(w.run("fxVoiceIsPlaying()")).toBe(true);
    expect(w.voice().paused).toBe(false);
    w.finish(w.voice());
    expect(w.log.spoken).toEqual(["Você ganhou o Envido!"]);
  });

  it("liberar a mesa online (releaseOnlineTable) corta a fala e a narração da mesa que saiu", () => {
    const { w, start } = lifecycle();
    start();
    w.run("releaseOnlineTable()");
    silent(w);
  });

  it("entrar noutra mesa (noteOnlineTableEntered com outra sala) não deixa nada da anterior falar nela", () => {
    const { w, start } = lifecycle();
    w.run("noteOnlineTableEntered()"); // entra na ATIVA1
    start();
    w.run("sioRoom = 'OUTRA2'; noteOnlineTableEntered()");
    silent(w);
  });

  it("um aviso de voz que chega tarde, depois da saída da mesa, não toca nada", () => {
    const { w, start } = lifecycle();
    start();
    w.run("releaseOnlineTable()");
    vm.runInContext(ONLINE_SOURCE, w.ctx as vm.Context);
    vm.runInContext("const onlineVoiceVersions=new Map(); let onlineVoiceEnabled=true;", w.ctx as vm.Context);
    w.run("speakOnlineNegotiation({id:'ATIVA1:5',roomCode:'ATIVA1',version:5,text:'Quero'})");
    expect(w.log.audible).toEqual([FILES.quero]); // só a fala de antes da saída; nenhuma nova
    expect(w.log.spoken).toEqual([]);
  });

  it("uma partida nova contra a máquina (startGame) começa parando a fala da anterior, antes de o estado ser trocado", () => {
    const start = slice("function startGame(ch){", "TT_G={");
    expect(start).toContain("fxVoiceStop()");
  });
});

// P2-072-R2-01 e P2-072-R2-02: o tratamento REAL de game_state, de game_over e das funções de navegação
// (trackOnlineNavigation, noteOnlineTableEntered, releaseOnlineTable, show); só o resto da tela é mudo.
describe("falas gravadas dos cantos: mesma mesa, fim natural e troca de mesa (P2-072-R2-01, P2-072-R2-02)", () => {
  const SHOW = slice("function show(id){", "function openAISelection(");
  const NAV = slice("var onlineNavigationGen = 0;", "function beginOnlineTableRequest(");
  const UID = slice("function currentSocketUserId() {", "function waitForAuth(");
  const RELEASE = slice("function releaseOnlineTable(", "function confirmLeaveOnlineMatch(");
  const ENTERED = slice("function noteOnlineTableEntered() {", "// Aposenta a conexão da mesa deixada");
  const GAME_STATE = slice("sio.on('game_state', (data) => {", "sio.on('round_result'");
  const GAME_OVER = slice("const onGameOver = (data) => {", "sio.on('game_over', onGameOver);");
  const FROM_OTHER = slice("function fromOtherOnlineTable(data) {", "/**\n * P3-23-20.");
  const SAVE_USER = slice("window.saveLocalUser = function(u, origem) {", "\n  };\n\n})();");
  const SESSION_REVOKED = slice("sio.on('session_revoked', (data) => {", "sio.on('game_error'");
  const RESET = slice("function resetSocketSession() {", "function ensureSocket() {");
  const WAIT_AUTH = slice("function waitForAuth(cb) {", "function resetSocketSession() {");
  const STORAGE = slice("window.addEventListener('storage',e=>{", "function onHistoryAccountChanged(");
  const ENVIDO_RESOLVED = slice("sio.on('envido_resolved', (data) => {", "sio.on('flor_called'");
  const ENVIDO_UI = slice("function onlineEnvidoPointValue(", "var lastOnlineShowdownKey");
  const FORGET_REVEAL = slice("function forgetOnlineEnvidoReveal() {", "// Um ponto de envido válido");

  function table(uid: number | null = 1) {
    const w = world({ sfx: true }, { fxDealCancel: () => {} });
    const el = { style: { removeProperty() {} }, classList: { add() {}, remove() {}, contains: () => true }, remove() {}, hidden: false, setAttribute() {}, addEventListener() {} };
    Object.assign((w.ctx as any).document, { getElementById: () => el, querySelectorAll: () => [], body: { appendChild() {}, insertAdjacentHTML() {} } });
    let stored: unknown = uid === null ? null : { id: uid };
    (w.ctx as any).localStorage = { getItem: () => JSON.stringify(stored), setItem() {}, removeItem() {} };
    (w.ctx as any).window.localUser = uid === null ? null : { id: uid };
    vm.runInContext(`
      var UID0 = ${JSON.stringify(uid)};
      var sioGameActive = false, sioRoom = null, sioSpectating = null, awaitingLeftResult = null, awaitingLeftTimer = null;
      var leavingOnlineMatch = false, leftOnlineResult = null, sioGameState = null, sioRole = 'p1', sioOpponentGracePeriod = null;
      var onlineTableRoles = new Map(), gameOverShown = [], handlers = {};
      var sio = { on(name, fn) { handlers[name] = fn; }, disconnect() {} }; const thisSock = sio;
      var sioReconnectTimer = null, sioConnected = true, sioAuthenticated = true, sioAuthUserId = UID0, _sioAuthCallbacks = [];
      var onlineTableRequests = new Map(), expectedOnlineTables = new Map(), lastOnlineEnvidoReveal = null, ensured = 0;
      const ONLINE_ENVIDO_BACKDROP = '', ONLINE_ENVIDO_SHEET = '';
      function toast() {} function cpuSaveSessionLocal() {} function cpuSaveSessionChecked() {} function updateHomeCTA() {} function updateLoggedScreen() {} function escapeRoomText(t) { return String(t); } function ensureSocket() { ensured++; }
      const TT_P = { name: 'Will' }, sessionStorage = { removeItem() {} }, console = { warn() {}, error() {}, log() {} };
      function cpuSaveLeft() {} function renderHome() {} function renderProfile() {}
      function onlineHandClear() {} function forgetExpectedOnlineTable() {} function stopOnlineStateSync() {}
      function closeOnlineModal() {} function forgetOnlineShowdown() {} function cancelPendingSpectate() {}
      function dropRetiredSocket() {} function isMyOnlineTable() { return true; } function mayChooseOnlineTable() { return true; }
      function noteOnlineRequestAnswered() {} function scheduleOnlineStateSync() {} function restorePendingOnlineNegotiation() {}
      function showOpponentAwayBanner() {} function showConnectionBanner() {} function rememberOnlineTableRole() {}
      function syncOnlineTrickHistory() {} function showOnlineTrucoModal() {} function clearOnlineResolvedTrick() {}
      function onlinePlayLockReconcile() {} function renderOnlineGame() {}
      function showOnlineGameOver(isMe, data) { gameOverShown.push(data.winner); }
    `, w.ctx as vm.Context);
    vm.runInContext(`${NAV}\n${UID}\n${SHOW}\n${RELEASE}\n${ENTERED}\n${FROM_OTHER}\n${GAME_STATE}\n${GAME_OVER}\nsio.on('game_over', onGameOver);\n${RESET}\n${WAIT_AUTH}\n${ENVIDO_UI}\n${FORGET_REVEAL}\n${ENVIDO_RESOLVED}\n${STORAGE}\n${SESSION_REVOKED}\nvar localUser = window.localUser; ${SAVE_USER}\n};`, w.ctx as vm.Context);
    vm.runInContext(ONLINE_SOURCE, w.ctx as vm.Context);
    vm.runInContext("const onlineVoiceVersions = new Map(); let onlineVoiceEnabled = false;", w.ctx as vm.Context);
    const state = (room: string, version: number, extra: Record<string, unknown> = {}) =>
      (w.ctx as any).handlers.game_state({ roomCode: room, version, phase: 'play', myRole: 'p1', turn: 'p1', ...extra });
    const over = (room = 'A1') => (w.ctx as any).handlers.game_over({ roomCode: room, winner: 'p1', score: { p1: 30, p2: 10 } });
    const resolved = (extra: Record<string, unknown> = {}) => (w.ctx as any).handlers.envido_resolved({ roomCode: 'A1', accepted: true, winnerName: 'Will', envidoPoints: { p1: 30, p2: 20 }, points: 2, ...extra });
    const setStored = (u: unknown) => { stored = u; };
    const sit = (room = 'A1') => { state(room, 1, { synchronized: true }); expect(w.run("sioRoom")).toBe(room); };
    const talk = () => { w.run("fxCallVoice('quero');fxEnvidoResult(true)"); expect(w.run("fxVoiceIsPlaying()")).toBe(true); };
    const playing = () => w.run("fxVoiceIsPlaying()") === true && w.voice().paused === false;
    return { w, state, over, sit, talk, playing, resolved, setStored };
  }
  const silent = (w: ReturnType<typeof world>) => {
    expect(w.run("fxVoiceIsPlaying()")).toBe(false);
    expect(w.voice().paused).toBe(true);
    expect(w.pendingTimers()).toBe(0);
    w.advance(20_000);
    expect(w.log.spoken).toEqual([]);
  };

  describe("P2-072-R2-01: sincronização da mesma mesa", () => {
    it("mesma mesa, mesma versão: a fala segue e a narração pendente é preservada", () => {
      const t = table(); t.sit(); t.talk();
      t.state("A1", 1, { synchronized: true });
      expect(t.playing()).toBe(true);
      t.w.finish(t.w.voice());
      expect(t.w.log.spoken).toEqual(["Você ganhou o Envido!"]);
    });
    it("mesma mesa, versão superior (estado novo): a fala segue e a narração é dita no fim dela", () => {
      const t = table(); t.sit(); t.talk();
      t.state("A1", 2);
      expect(t.playing()).toBe(true);
      t.w.finish(t.w.voice());
      expect(t.w.log.spoken).toEqual(["Você ganhou o Envido!"]);
    });
    it("sincronização periódica (a cada 1,2 s) durante a fala: nenhuma a corta", () => {
      const t = table(); t.sit(); t.talk();
      for (let v = 2; v < 6; v++) { t.w.advance(1200); t.state("A1", v, { synchronized: true }); expect(t.playing()).toBe(true); }
      t.w.finish(t.w.voice());
      expect(t.w.log.spoken).toEqual(["Você ganhou o Envido!"]);
    });
    it("reconexão à mesma mesa (reconnected): a fala segue", () => {
      const t = table(); t.sit(); t.talk();
      t.state("A1", 3, { reconnected: true });
      expect(t.playing()).toBe(true);
      t.w.finish(t.w.voice());
      expect(t.w.log.spoken).toEqual(["Você ganhou o Envido!"]);
    });
    it("a narração que já foi para a espera da Flor também sobrevive à sincronização da mesma mesa", () => {
      const t = table(); t.sit(); t.talk();
      t.w.run("fxMyFlorVerse()");
      t.state("A1", 2, { synchronized: true });
      t.w.finish(t.w.flor());
      expect(t.w.log.spoken).toEqual(["Você ganhou o Envido!"]);
    });
    it("a sincronização não cancela o destravamento pendente do iPhone", () => {
      const t = table(); t.sit();
      t.w.mode.play = "pending"; t.w.touch();
      expect(t.w.run("fxVoiceUnlockState")).toBe("pending");
      t.state("A1", 2, { synchronized: true });
      expect(t.w.run("fxVoiceUnlockState")).toBe("pending");
    });
    it("entrada efetiva noutra mesa: a fala da anterior e a narração são cortadas", () => {
      const t = table(); t.sit("A1"); t.talk();
      t.state("B2", 1, { synchronized: true });
      expect(t.w.run("sioRoom")).toBe("B2");
      silent(t.w);
    });
    it("outra mesa com a narração já na espera da Flor: ela também é descartada", () => {
      const t = table(); t.sit("A1"); t.talk();
      t.w.run("fxMyFlorVerse()");
      t.state("B2", 1, { synchronized: true });
      t.w.finish(t.w.flor());
      t.w.advance(20_000);
      expect(t.w.log.spoken).toEqual([]);
    });
    it("troca de conta (mesma sala, outro usuário): a fala da conta anterior é cortada", () => {
      const t = table(1); t.sit(); t.talk();
      (t.w.ctx as any).window.localUser = { id: 2 };
      t.state("A1", 2, { synchronized: true });
      silent(t.w);
    });
  });

  describe("P2-072-R2-02: fim natural, saída voluntária e substituição da mesa", () => {
    const begin = () => { const t = table(); t.sit(); return t; };
    it("Falta Envido que encerra uma partida 1x1: o game_over não corta o Quero nem o resultado do Envido", () => {
      const t = begin();
      t.w.run("fxCallVoice('quero');fxEnvidoResult(true)");
      t.over();
      expect(t.w.run("gameOverShown")).toEqual(["p1"]);
      expect(t.playing()).toBe(true);
      t.w.finish(t.w.voice());
      expect(t.w.log.spoken).toEqual(["Você ganhou o Envido!"]);
    });
    it("Envido que encerra uma partida por equipes: a fala e a narração valem até o fim", () => {
      const t = begin();
      t.w.run("fxCallVoice('envido');fxEnvidoResult(false)");
      (t.w.ctx as any).handlers.game_over({ roomCode: "A1", winner: "A", teamGame: true, score: { A: 30, B: 12 } });
      expect(t.playing()).toBe(true);
      t.w.finish(t.w.voice());
      expect(t.w.log.spoken).toEqual(["Você perdeu o Envido."]);
    });
    it("Não quero que entrega a vitória: a fala 'Não quero' termina de tocar com o resultado na tela", () => {
      const t = begin();
      t.w.run("fxCallVoice('nao_quero')");
      t.over();
      expect(t.playing()).toBe(true);
      expect(t.w.voice().src).toBe(FILES.nao_quero);
      expect(t.w.run("sioGameActive")).toBe(false); // a mesa foi liberada de verdade
    });
    it("a narração que estava na espera da Flor também sobrevive ao fim natural", () => {
      const t = begin();
      t.w.run("fxCallVoice('quero');fxEnvidoResult(true);fxMyFlorVerse()");
      t.over();
      t.w.finish(t.w.flor());
      expect(t.w.log.spoken).toEqual(["Você ganhou o Envido!"]);
    });
    it("eventos tardios da mesa encerrada não iniciam fala nova (aviso de voz e estado)", () => {
      const t = begin();
      t.over();
      t.w.run("speakOnlineNegotiation({id:'A1:9',roomCode:'A1',version:9,text:'Truco'})");
      t.state("A1", 9);
      expect(t.w.log.audible).toEqual([]);
      expect(t.w.run("sioGameActive")).toBe(false);
    });
    it("saída voluntária (leave_match confirmado) interrompe a fala e descarta a narração", () => {
      const t = begin();
      t.talk();
      t.w.run("leavingOnlineMatch = true");
      t.over(); // o fim chega durante a saída: vale como saída, não como fim natural
      silent(t.w);
    });
    it("saída voluntária pela liberação direta da mesa (releaseOnlineTable sem keepVoice) interrompe tudo", () => {
      const t = begin();
      t.talk();
      t.w.run("releaseOnlineTable()");
      silent(t.w);
    });
    it("voltar ao lobby depois do fim natural corta o que restava (inclusive a narração da espera da Flor)", () => {
      const t = begin();
      t.w.run("fxCallVoice('quero');fxEnvidoResult(true);fxMyFlorVerse()");
      t.over();
      t.w.run("show('online-lobby')");
      t.w.advance(20_000);
      expect(t.w.log.spoken).toEqual([]);
      expect(t.w.run("fxVoiceIsPlaying()")).toBe(false);
      expect(t.w.flor().paused).toBe(true);
    });
    it("voltar ao lobby depois do fim natural, com a fala ainda tocando: ela é cortada e nada fala depois", () => {
      const t = begin();
      t.talk();
      t.over();
      t.w.run("show('online-lobby')");
      silent(t.w);
    });
    it("entrar noutra partida depois do fim natural descarta todo o áudio anterior, mesmo na mesma sala (revanche)", () => {
      const t = begin();
      t.talk();
      t.over();
      t.state("A1", 1, { synchronized: true }); // chega estado da sala sem o jogo estar ativo? ele é aceito como nova entrada
      silent(t.w);
    });
    it("entrar noutra partida (outra sala) depois do fim natural descarta a fala e a narração da Flor", () => {
      const t = begin();
      t.w.run("fxCallVoice('quero');fxEnvidoResult(true);fxMyFlorVerse()");
      t.over();
      t.state("C3", 1, { synchronized: true });
      t.w.finish(t.w.flor());
      t.w.advance(20_000);
      expect(t.w.log.spoken).toEqual([]);
      expect(t.w.voice().paused).toBe(true);
    });
  });

  describe("P2-072-R3-01: troca real de conta e fim da sessão cortam a fala na hora (sem novo game_state)", () => {
    const quiet = (t: ReturnType<typeof table>) => {
      expect(t.w.run("sioRoom")).toBe(null);
      expect(t.w.run("fxVoiceCtxKey")).toBe(null);
      silent(t.w);
    };
    it("logout durante uma fala: resetSocketSession corta a fala e a narração pendente", () => {
      const t = table(); t.sit(); t.talk();
      t.w.run("resetSocketSession()");
      quiet(t);
    });
    it("troca de conta na mesma aba (waitForAuth acha a conta da conexão diferente da atual)", () => {
      const t = table(1); t.sit(); t.talk();
      (t.w.ctx as any).window.localUser = { id: 2 };
      t.w.run("waitForAuth(() => {})");
      quiet(t);
    });
    it("troca de conta em outra aba (evento storage real)", () => {
      const t = table(1); t.sit(); t.talk();
      t.setStored({ id: 2 });
      ((t.w.winListeners as any).storage || []).forEach((f: (e: unknown) => void) => f({ key: "truco_local_user" }));
      quiet(t);
    });
    it("login em outra aba (de visitante para uma conta) também corta", () => {
      const t = table(null); t.sit(); t.talk();
      t.setStored({ id: 5 });
      ((t.w.winListeners as any).storage || []).forEach((f: (e: unknown) => void) => f({ key: null }));
      quiet(t);
    });
    it("a narração que já estava na espera da Flor também é descartada no fim da sessão", () => {
      const t = table(); t.sit(); t.talk();
      t.w.run("fxMyFlorVerse()");
      t.w.run("resetSocketSession()");
      t.w.finish(t.w.flor());
      t.w.advance(20_000);
      expect(t.w.log.spoken).toEqual([]);
    });
    it("destravamento pendente durante a troca de conta: cancelado, sem temporizador sobrando", () => {
      const t = table(); t.sit();
      t.w.mode.play = "pending"; t.w.touch();
      expect(t.w.run("fxVoiceUnlockState")).toBe("pending");
      t.w.run("resetSocketSession()");
      expect(t.w.run("fxVoiceUnlockState")).toBe("none");
      expect(t.w.pendingTimers()).toBe(0);
    });
    it("a conta nova entrando na mesma sala depois da troca começa limpa (a chave foi invalidada)", () => {
      const t = table(1); t.sit("A1"); t.talk();
      t.w.run("resetSocketSession()");
      (t.w.ctx as any).window.localUser = { id: 2 };
      t.w.run("sioGameActive = true");
      t.state("A1", 1, { synchronized: true });
      silent(t.w);
    });
    it("reconexão legítima (mesma conta, mesma mesa): nada é resetado e a fala segue", () => {
      const t = table(1); t.sit(); t.talk();
      t.w.run("waitForAuth(() => {})"); // a conexão é da conta atual: sem reset
      t.state("A1", 4, { reconnected: true });
      ((t.w.winListeners as any).storage || []).forEach((f: (e: unknown) => void) => f({ key: "truco_local_user" })); // mesma conta: ignorado
      expect(t.w.run("sioRoom")).toBe("A1");
      expect(t.playing()).toBe(true);
      t.w.finish(t.w.voice());
      expect(t.w.log.spoken).toEqual(["Você ganhou o Envido!"]);
    });
  });

  describe("P3-072-R4-01: revogação remota da sessão e mudança efetiva de identidade em saveLocalUser", () => {
    const save = (t: ReturnType<typeof table>, u: unknown) => t.w.run(`window.saveLocalUser(${JSON.stringify(u)})`);
    it("session_revoked (evento real) durante uma fala: a fala e a narração pendente são cortadas", () => {
      const t = table(1); t.sit(); t.talk();
      (t.w.ctx as any).handlers.session_revoked({ message: "Sessão encerrada" });
      expect(t.w.run("window.localUser")).toBe(null);
      silent(t.w);
    });
    it("saveLocalUser(null) (saída) e login com outra conta cortam a fala", () => {
      const a = table(1); a.sit(); a.talk(); save(a, null); silent(a.w);
      const b = table(1); b.sit(); b.talk(); save(b, { id: 2 }); silent(b.w);
    });
    it("a narração na espera da Flor também é descartada na mudança de identidade", () => {
      const t = table(1); t.sit(); t.talk();
      t.w.run("fxMyFlorVerse()");
      save(t, null);
      t.w.finish(t.w.flor());
      t.w.advance(20_000);
      expect(t.w.log.spoken).toEqual([]);
    });
    it("atualizar os dados da MESMA conta (mesmo id) não corta a fala nem a narração", () => {
      const t = table(1); t.sit(); t.talk();
      save(t, { id: 1, name: "Outro nome", coins: 10 });
      expect(t.playing()).toBe(true);
      t.w.finish(t.w.voice());
      expect(t.w.log.spoken).toEqual(["Você ganhou o Envido!"]);
    });
    it("a revogação durante o prazo de rotação de sessão (troca normal de cookie) é ignorada e a fala segue", () => {
      const t = table(1); t.sit(); t.talk();
      (t.w.ctx as any).window.__sessionRotationUntil = Date.now() + 10_000;
      (t.w.ctx as any).handlers.session_revoked({});
      expect(t.playing()).toBe(true);
    });
  });

  describe("P3-072-R3-01: envido_resolved tardio não inicia narração de mesa encerrada", () => {
    const team = { isTeamGame: true, team: "A" };
    it("mesa viva: o resultado do Envido segue narrado (1×1)", () => {
      const t = table(); t.sit();
      t.resolved();
      expect(t.w.log.spoken).toEqual(["Você ganhou o Envido!"]);
    });
    it("mesa viva: o resultado do Envido segue narrado (equipes)", () => {
      const t = table(); t.state("A1", 1, { synchronized: true, ...team });
      t.resolved({ teamGame: true, winnerName: "Equipe B", envidoPoints: undefined });
      expect(t.w.log.spoken).toEqual(["Você perdeu o Envido."]);
    });
    it("depois do fim natural (game_over), um resultado 1×1 tardio não narra", () => {
      const t = table(); t.sit();
      t.over();
      t.resolved();
      t.w.advance(20_000);
      expect(t.w.log.spoken).toEqual([]);
    });
    it("depois do fim natural, um resultado de equipes tardio não narra", () => {
      const t = table(); t.state("A1", 1, { synchronized: true, ...team });
      t.over();
      t.resolved({ teamGame: true, winnerName: "Equipe A", envidoPoints: undefined });
      expect(t.w.log.spoken).toEqual([]);
    });
    it("depois da saída voluntária da mesa, um resultado tardio não narra", () => {
      const t = table(); t.sit();
      t.w.run("releaseOnlineTable()");
      t.resolved();
      expect(t.w.log.spoken).toEqual([]);
    });
    it("depois do fim da sessão (logout), um resultado tardio não narra", () => {
      const t = table(); t.sit();
      t.w.run("resetSocketSession()");
      t.resolved();
      expect(t.w.log.spoken).toEqual([]);
    });
    it("a narração legítima já agendada antes do game_over é preservada, e o resultado tardio não a duplica", () => {
      const t = table(); t.sit();
      t.w.run("fxCallVoice('quero');fxEnvidoResult(true)");
      t.over();
      t.resolved(); // tardio
      t.w.finish(t.w.voice());
      expect(t.w.log.spoken).toEqual(["Você ganhou o Envido!"]); // uma vez só: a agendada
    });
    it("o aviso na tela do resultado tardio não quebra (só a narração é suprimida)", () => {
      const t = table(); t.sit();
      t.over();
      expect(() => t.resolved()).not.toThrow();
    });
  });

  describe("P3-072-R2-01: o prazo de 3 s do destravamento é guardado e cancelado", () => {
    it("começa guardado: um temporizador de destravamento pendente existe e é o guardado", () => {
      const w = world({ sfx: true });
      w.mode.play = "pending"; w.touch();
      expect(w.run("fxVoiceUnlockTimer !== null")).toBe(true);
      expect(w.pendingTimers()).toBe(1);
    });
    it("sucesso: nenhum temporizador de destravamento sobra", async () => {
      const w = world({ sfx: true });
      w.mode.play = "pending"; w.touch();
      w.pending[0].res(); await w.flush();
      expect(w.run("fxVoiceUnlockState")).toBe("done");
      expect(w.run("fxVoiceUnlockTimer")).toBe(null);
      expect(w.pendingTimers()).toBe(0);
    });
    it("rejeição: nenhum temporizador sobra e o próximo toque tenta de novo", async () => {
      const w = world({ sfx: true });
      w.mode.play = "pending"; w.touch();
      w.pending[0].rej(); await w.flush();
      expect(w.run("fxVoiceUnlockState")).toBe("none");
      expect(w.run("fxVoiceUnlockTimer")).toBe(null);
      expect(w.pendingTimers()).toBe(0);
      w.touch();
      expect(w.log.mutedPlays).toBe(2);
    });
    it("play() síncrono (sem promessa) e play() que lança: nada sobra", () => {
      const a = world({ sfx: true });
      a.mode.play = "throw"; a.touch();
      expect(a.pendingTimers()).toBe(0);
      expect(a.run("fxVoiceUnlockTimer")).toBe(null);
    });
    it("saída da mesa (fxVoiceStop) com destravamento pendente: o temporizador é cancelado na hora", () => {
      const w = world({ sfx: true });
      w.mode.play = "pending"; w.touch();
      w.run("fxVoiceStop()");
      expect(w.pendingTimers()).toBe(0);
      expect(w.run("fxVoiceUnlockTimer")).toBe(null);
    });
    it("efeitos desligados com destravamento pendente: o temporizador é cancelado", () => {
      const w = world({ sfx: true }, { fxDealCancel: () => {} });
      w.mode.play = "pending"; w.touch();
      w.run("CFG.sfx=false;fxEffectsOff()");
      expect(w.pendingTimers()).toBe(0);
      expect(w.run("fxVoiceUnlockTimer")).toBe(null);
    });
    it("substituição por uma fala legítima: o prazo do destravamento é cancelado (resta só o teto de 5 s da fala)", () => {
      const w = world({ sfx: true });
      w.mode.play = "pending"; w.touch();
      expect(w.pendingTimers()).toBe(1);
      w.run("fxCallVoice('quero')");
      expect(w.run("fxVoiceUnlockTimer")).toBe(null);
      expect(w.pendingTimers()).toBe(1); // só o teto da fala
    });
    it("a recuperação por prazo continua valendo e limpa o guardado (3 s)", () => {
      const w = world({ sfx: true });
      w.mode.play = "pending"; w.touch();
      w.advance(3000);
      expect(w.run("fxVoiceUnlockState")).toBe("none");
      expect(w.run("fxVoiceUnlockTimer")).toBe(null);
      expect(w.pendingTimers()).toBe(0);
    });
    it("a sincronização da mesa não mexe no destravamento, e a saída de verdade o cancela", () => {
      const t = table(); t.sit();
      t.w.mode.play = "pending"; t.w.touch();
      t.state("A1", 2, { synchronized: true });
      expect(t.w.pendingTimers()).toBe(1);
      t.w.run("show('home')");
      expect(t.w.pendingTimers()).toBe(0);
    });
  });
});

describe("falas gravadas dos cantos: destravamento no iPhone, promessas pendentes e tardias (P3-072-02)", () => {
  it("destravamento que nunca responde: passados 3 s volta a 'não feito', solta o elemento e o próximo toque tenta de novo", async () => {
    const w = world({ sfx: true });
    w.mode.play = "pending";
    w.touch();
    expect(w.run("fxVoiceUnlockState")).toBe("pending");
    w.touch(); // com um destravamento pendente, outro toque não dispara mais um play()
    expect(w.log.mutedPlays).toBe(1);
    w.advance(2999);
    expect(w.run("fxVoiceUnlockState")).toBe("pending");
    w.advance(1);
    expect(w.run("fxVoiceUnlockState")).toBe("none");
    expect(w.voice().muted).toBe(false);
    expect(w.voice().paused).toBe(true);
    w.touch();
    expect(w.log.mutedPlays).toBe(2);
    expect(w.winListeners.pointerup.length).toBe(1); // os ouvintes ficam até um destravamento de verdade
  });

  it("sucesso tardio (depois do prazo) não marca como destravado nem mexe no destravamento seguinte", async () => {
    const w = world({ sfx: true });
    w.mode.play = "pending";
    w.touch();
    w.advance(3000);
    w.touch();
    expect(w.pending.length).toBe(2);
    w.pending[0].res(); // a resposta velha chega com um destravamento novo pendente
    await w.flush();
    expect(w.run("fxVoiceUnlockState")).toBe("pending");
    expect(w.winListeners.pointerup.length).toBe(1);
    w.pending[1].res();
    await w.flush();
    expect(w.run("fxVoiceUnlockState")).toBe("done");
    expect(w.winListeners.pointerup).toEqual([]);
  });

  it("rejeição tardia não derruba o destravamento seguinte nem o devolve a 'não feito'", async () => {
    const w = world({ sfx: true });
    w.mode.play = "pending";
    w.touch();
    w.advance(3000);
    w.touch();
    w.pending[0].rej();
    await w.flush();
    expect(w.run("fxVoiceUnlockState")).toBe("pending");
    w.pending[1].res();
    await w.flush();
    expect(w.run("fxVoiceUnlockState")).toBe("done");
  });

  it("cancelamento (fxVoiceStop, saída da mesa, efeitos desligados) invalida o destravamento pendente: a resposta tardia não vale", async () => {
    const w = world({ sfx: true });
    w.mode.play = "pending";
    w.touch();
    w.run("fxVoiceStop()");
    expect(w.run("fxVoiceUnlockState")).toBe("none");
    w.pending[0].res();
    await w.flush();
    expect(w.run("fxVoiceUnlockState")).toBe("none");
    expect(w.winListeners.pointerup.length).toBe(1);
  });

  it("teto de 5 s: o play() que responde depois do teto não marca destravamento nem mexe na fala seguinte", async () => {
    const w = world({ sfx: true });
    w.mode.play = "pending";
    w.run("fxCallVoice('truco')");
    w.advance(5000); // o teto corta a fala e invalida o play() que ainda não respondeu
    expect(w.run("fxVoiceIsPlaying()")).toBe(false);
    w.run("fxCallVoice('quero')"); // fala nova, com o play() dela também pendente
    expect(w.run("fxVoiceIsPlaying()")).toBe(true);
    w.pending[0].res();
    await w.flush();
    expect(w.run("fxVoiceUnlockState")).toBe("none");   // a confirmação velha não destravou nada
    expect(w.run("fxVoiceIsPlaying()")).toBe(true);     // e não mexeu na fala nova
    w.pending[1].res();
    await w.flush();
    expect(w.run("fxVoiceUnlockState")).toBe("done");   // só a confirmação da fala nova vale
  });

  it("teto de 5 s sem fala nova: o play() que só responde depois do teto não marca o áudio como destravado", async () => {
    const w = world({ sfx: true });
    w.mode.play = "pending";
    w.run("fxCallVoice('truco')");
    w.advance(5000);
    expect(w.run("fxVoiceIsPlaying()")).toBe(false);
    w.pending[0].res(); // confirmação tardia de uma fala que já foi cortada pelo teto
    await w.flush();
    expect(w.run("fxVoiceUnlockState")).toBe("none");
    expect(w.winListeners.pointerup.length).toBe(1); // o destravamento por toque continua valendo
  });

  it("teto de 5 s: a rejeição tardia do play() velho não encerra a fala nova", async () => {
    const w = world({ sfx: true });
    w.mode.play = "pending";
    w.run("fxCallVoice('truco')");
    w.advance(5000);
    w.run("fxCallVoice('quero')");
    w.pending[0].rej();
    await w.flush();
    expect(w.run("fxVoiceIsPlaying()")).toBe(true);
    expect(w.voice().paused).toBe(false);
  });

  it("uma fala de verdade que começa durante o destravamento pendente: a resposta velha do mudo não pausa a fala", async () => {
    const w = world({ sfx: true });
    w.mode.play = "pending";
    w.touch();
    w.run("fxCallVoice('quero')");
    const pauses = w.log.pauses;
    w.pending[0].res(); // a resposta do play() mudo, já invalidada
    await w.flush();
    expect(w.log.pauses).toBe(pauses);
    expect(w.run("fxVoiceIsPlaying()")).toBe(true);
    expect(w.voice().muted).toBe(false);
  });
});

// P3-072-03: os oito mp3 de verdade (decodificados), com a duração e o volume. O teste usa ffprobe/ffmpeg quando existem
// (ambiente de desenvolvimento e CI com ffmpeg); sem eles, só a conferência de estrutura abaixo roda.
const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0 && spawnSync("ffprobe", ["-version"]).status === 0;
// Duração do arquivo e fim da fala (medidos com ffprobe e silencedetect): a fala termina antes do fim do arquivo.
const SPEECH: Record<string, { duration: [number, number]; speechEnd: [number, number] }> = {
  truco: { duration: [0.8, 1.1], speechEnd: [0.45, 0.8] },
  quero_retruco: { duration: [1.7, 2.1], speechEnd: [1.3, 1.8] },
  quero_vale4: { duration: [1.7, 2.1], speechEnd: [1.4, 1.9] },
  quero: { duration: [0.6, 0.9], speechEnd: [0.4, 0.75] },
  nao_quero: { duration: [0.85, 1.15], speechEnd: [0.65, 1.0] },
  envido: { duration: [1.0, 1.3], speechEnd: [0.65, 1.05] },
  real_envido: { duration: [1.5, 1.8], speechEnd: [1.1, 1.6] },
  falta_envido: { duration: [1.35, 1.65], speechEnd: [1.0, 1.45] },
};

describe("falas gravadas dos cantos: os arquivos", () => {
  it("os oito mp3 existem em client/public/audio, são mp3 e leves (até 60 KB cada)", () => {
    for (const [key, file] of Object.entries(FILES)) {
      const url = new URL(`../../public${file}`, import.meta.url);
      expect(existsSync(url), `${key}: ${file}`).toBe(true);
      const size = statSync(url).size;
      expect(size, file).toBeGreaterThan(2000);
      expect(size, file).toBeLessThan(60_000);
      const head = readFileSync(url).subarray(0, 3);
      const id3 = head.toString("latin1") === "ID3";
      const frame = head[0] === 0xff && (head[1] & 0xe0) === 0xe0;
      expect(id3 || frame, `${file} começa como mp3`).toBe(true);
    }
  });

  it.skipIf(!hasFfmpeg).each(Object.entries(FILES))("%s (%s): decodifica por inteiro, sem erro, com a duração esperada e com fala (não é silêncio)", (key, file) => {
    const path = resolvePath(process.cwd(), `client/public${file}`);
    const decode = spawnSync("ffmpeg", ["-v", "error", "-xerror", "-i", path, "-f", "null", "-"], { encoding: "utf8" });
    expect(decode.status, `${file}: ffmpeg\n${decode.stderr}`).toBe(0);
    expect(decode.stderr.trim(), `${file}: nenhum erro de decodificação`).toBe("");
    const probe = spawnSync("ffprobe", ["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=codec_name,channels:format=duration", "-of", "json", path], { encoding: "utf8" });
    const info = JSON.parse(probe.stdout);
    expect(info.streams[0].codec_name, file).toBe("mp3");
    const duration = Number(info.format.duration);
    expect(duration, `${file}: duração ${duration}`).toBeGreaterThanOrEqual(SPEECH[key].duration[0]);
    expect(duration, `${file}: duração ${duration}`).toBeLessThanOrEqual(SPEECH[key].duration[1]);
    // Fala presente: volume médio audível e o fim da fala (começo do silêncio final) dentro do esperado.
    const volume = spawnSync("ffmpeg", ["-hide_banner", "-nostats", "-i", path, "-af", "volumedetect", "-f", "null", "-"], { encoding: "utf8" });
    const mean = Number(/mean_volume: (-?[\d.]+) dB/.exec(volume.stderr)?.[1]);
    expect(mean, `${file}: volume médio ${mean} dB`).toBeGreaterThan(-45);
    const silence = spawnSync("ffmpeg", ["-hide_banner", "-nostats", "-i", path, "-af", "silencedetect=noise=-40dB:d=0.1", "-f", "null", "-"], { encoding: "utf8" });
    const starts = [...silence.stderr.matchAll(/silence_start: ([\d.]+)/g)].map(match => Number(match[1]));
    const end = starts.length ? starts[starts.length - 1] : duration;
    expect(end, `${file}: fim da fala em ${end}`).toBeGreaterThanOrEqual(SPEECH[key].speechEnd[0]);
    expect(end, `${file}: fim da fala em ${end}`).toBeLessThanOrEqual(SPEECH[key].speechEnd[1]);
    // Sem silêncio inicial longo (a fala começa logo): nenhum trecho mudo começando antes de 0,05 s.
    const first = [...silence.stderr.matchAll(/silence_start: ([\d.-]+)/g)].map(match => Number(match[1]))[0];
    if (first !== undefined && first < duration - 0.5) expect(first, `${file}: silêncio no começo`).toBeGreaterThan(0.05);
  });
});
