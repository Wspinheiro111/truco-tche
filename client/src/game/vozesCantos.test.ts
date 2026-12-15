import { existsSync, readFileSync, statSync } from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { onlineVoiceText } from "../../../server/onlineVoice";

// Falas gravadas dos cantos (pedido do Will, 15/12): "Truco", "Quero e retruco", "Quero e vale quatro", "Quero",
// "Não quero", "Envido", "Real Envido" e "Falta Envido", em voz grossa e gauchesca, quando o jogador, a máquina ou
// alguém da mesa online canta ou responde. Tudo atrás do interruptor "Efeitos sonoros" (CFG.sfx).
const runtime = readFileSync(new URL("../../public/game-runtime.js", import.meta.url), "utf8");

function slice(from: string, to: string, source = runtime) {
  const a = source.indexOf(from);
  const b = source.indexOf(to, a + from.length);
  expect(a, from).toBeGreaterThan(-1);
  expect(b, to).toBeGreaterThan(a);
  return source.slice(a, b);
}

const FX_SOURCE = slice("// Verso fixo da Flor", "// AI speed multiplier");
const ONLINE_SOURCE = slice("function speakOnlineNegotiation(", "function openOnlineEnvidoPicker(");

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
    const played: string[] = [];
    const w = world(cfg);
    vm.runInContext(`let onlineVoiceEnabled=${voiceOn},sioGameActive=true,sioRoom=${JSON.stringify(room)};const onlineVoiceVersions=new Map();`, w.ctx as vm.Context);
    (w.ctx as any).playOnlineVoice = (t: string) => { played.push(t); };
    vm.runInContext(ONLINE_SOURCE, w.ctx as vm.Context);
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

  it("fala recusada por causa do verso da Flor: com a voz do navegador ativada, o canto ainda é dito por ela", () => {
    const o = online({ sfx: true }, true);
    o.w.run("fxMyFlorVerse()");
    o.cue("Quero");
    expect(o.w.log.audible).toEqual(["/audio/flor-verso.mp3"]);
    expect(o.played).toEqual(["Quero"]);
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

describe("falas gravadas dos cantos: os arquivos", () => {
  it("os oito mp3 existem em client/public/audio, são mp3 de verdade e leves (até 60 KB cada)", () => {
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
});
