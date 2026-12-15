import { readFileSync } from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { calcEnvido, callEnvido, callFlor, createGameState, dealHand, getPlayerView, makeDeck, TARGET_1V1, type GameState, type Player } from "@shared/gameEngine";
import { CHARS } from "./characters";
import { callTeamEnvido, callTeamFlor, createTeamGameState, dealTeamHand, getTeamPlayerView, type TeamGameState, type TeamMode, type TeamPlayer } from "@shared/teamGameEngine";

// PR de efeitos (14/12): som próprio para Correr, vibração, aviso de quem cantou, versos da Flor, voz narradora
// do resultado do Envido e distribuição das cartas devagar. Tudo atrás do interruptor "Efeitos sonoros" (CFG.sfx).
const runtime = readFileSync(new URL("../../public/game-runtime.js", import.meta.url), "utf8");

function slice(from: string, to: string) {
  const a = runtime.indexOf(from);
  const b = runtime.indexOf(to, a);
  expect(a, from).toBeGreaterThan(-1);
  expect(b, to).toBeGreaterThan(a);
  return runtime.slice(a, b);
}

const FX_SOURCE = slice("// Verso fixo da Flor", "// AI speed multiplier");
const ENGINE_SOURCE = slice("function makeSfxEngine(", "const SFX = window.SFX");

// Relógio simulado: setTimeout e Date.now são do teste, então o ritmo da distribuição é medido sem esperar.
function makeClock() {
  let now = 1_000_000;
  let next = 1;
  const pending = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => now,
    pending: () => pending.size,
    setTimeout: (fn: () => void, ms = 0) => { const id = next++; pending.set(id, { at: now + Math.max(0, ms), fn }); return id; },
    clearTimeout: (id: number) => { pending.delete(id); },
    advance(ms: number) {
      const target = now + ms;
      for (;;) {
        let best: [number, { at: number; fn: () => void }] | null = null;
        for (const entry of pending) if (entry[1].at <= target && (!best || entry[1].at < best[1].at || (entry[1].at === best[1].at && entry[0] < best[0]))) best = entry;
        if (!best) break;
        pending.delete(best[0]);
        now = Math.max(now, best[1].at);
        best[1].fn();
      }
      now = target;
    },
  };
}

type FakeEl = { cls: string; text: string; role: string | null; style: { visibility: string }; removed: boolean };
function world(cfg: Record<string, unknown>, reduce = false, source = FX_SOURCE, rnd: () => number = () => 0) {
  const clock = makeClock();
  const log = { sounds: [] as string[], vibrations: [] as unknown[], spoken: [] as string[], audio: [] as string[], mutedPlays: 0, pauses: 0, cancels: 0, hushes: 0, notices: [] as FakeEl[] };
  const live: Record<string, FakeEl> = {};
  const body = { appendChild: (el: FakeEl) => { log.notices.push(el); live[(el as any).id] = el; } };
  const sfx = new Proxy({}, { get: (_t, name: string) => name === "hush" ? () => { log.hushes++; } : () => { log.sounds.push(name); } });
  // Duas mãos de três cartas (id da mão do jogador e do adversário) e as telas, para a distribuição.
  const makeCard = () => ({ style: { visibility: "" }, getBoundingClientRect: () => ({ left: 0, top: 0, width: 10, height: 10 }), animate: undefined as unknown });
  const makeBox = () => ({ children: [0, 1, 2].map(makeCard) });
  const boxes: Record<string, { children: ReturnType<typeof makeCard>[] }> = {
    "p-hand": makeBox(), "ai-bks": makeBox(), "og-my-hand": makeBox(), "og-opp-hand": makeBox(),
  };
  // Duplas e trios: os versos de cada outro assento (.og-seat-backs dentro do assento)
  const seatBoxes: Record<string, ReturnType<typeof makeBox>> = { p2: makeBox(), p3: makeBox(), p4: makeBox() };
  const classes: Record<string, Set<string>> = { game: new Set(), "online-game": new Set() };
  const screens = Object.fromEntries(Object.keys(classes).map(id => [id, {
    classList: { add: (c: string) => classes[id].add(c), remove: (c: string) => classes[id].delete(c) },
  }]));
  const audios: Record<string, any>[] = [];
  const utterances: Record<string, any>[] = [];
  // Modo do play() do áudio: "ok", "reject" (o navegador bloqueou) ou "pending" (carregando; resolve quando o teste mandar)
  const audioMode = { play: "ok" };
  const pendingPlays: (() => void)[] = [];
  const pendingRejects: (() => void)[] = [];
  const listeners: Record<string, ((e?: unknown) => void)[]> = {};
  const M = Object.create(Math); M.random = rnd;
  const ctx: Record<string, unknown> = {
    CFG: cfg, SFX: sfx, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, Date: { now: clock.now }, Math: M, Array, String, JSON, Number,
    navigator: { vibrate: (p: unknown) => { log.vibrations.push(p); return true; } },
    window: {
      matchMedia: () => ({ matches: reduce }),
      speechSynthesis: { cancel: () => { log.cancels++; }, speak: (u: { text: string }) => { log.spoken.push(u.text); utterances.push(u as any); }, getVoices: () => [{ lang: "pt-BR" }] },
      Audio: function (this: Record<string, unknown>, src: string) {
        this.src = src; this.paused = true; this.ended = false; this.error = null; this.currentTime = 0; this.muted = false;
        this.play = () => {
          this.paused = false; this.ended = false;
          if (this.muted) log.mutedPlays++; else log.audio.push(src);
          if (audioMode.play === "reject") return Promise.reject(Object.assign(new Error("blocked"), { name: "NotAllowedError" }));
          if (audioMode.play === "pending") return new Promise<void>((res, rej) => { pendingPlays.push(res); pendingRejects.push(() => rej(Object.assign(new Error("blocked"), { name: "NotAllowedError" }))); });
          return Promise.resolve();
        };
        this.pause = () => { this.paused = true; log.pauses++; };
        audios.push(this);
      },
    },
    SpeechSynthesisUtterance: function (this: { text: string }, text: string) { this.text = text; },
    document: {
      body,
      addEventListener: (ev: string, fn: (e?: unknown) => void) => { (listeners[ev] ||= []).push(fn); },
      removeEventListener: (ev: string, fn: (e?: unknown) => void) => { listeners[ev] = (listeners[ev] || []).filter(f => f !== fn); },
      getElementById: (id: string) => (id === "fx-notice" ? (live["fx-notice"] && !live["fx-notice"].removed ? { className: live["fx-notice"].cls, remove() { live["fx-notice"].removed = true; } } : null) : (boxes[id] || screens[id] || null)),
      querySelector: (sel: string) => {
        const m = /data-seat="(p\d)"/.exec(sel);
        if (m) return seatBoxes[m[1]] || null;
        return sel === ".felt" ? { getBoundingClientRect: () => ({ left: 0, top: 0, width: 10, height: 10 }) } : null;
      },
      querySelectorAll: () => [],
      createElement: () => {
        const el: any = { cls: "", text: "", role: null, id: "", removed: false, style: { visibility: "" }, parentNode: {}, setAttribute(k: string, v: string) { if (k === "role") el.role = v; }, remove() { el.removed = true; } };
        Object.defineProperty(el, "textContent", { set(v: string) { el.text = v; }, get() { return el.text; } });
        Object.defineProperty(el, "className", { set(v: string) { el.cls = v; }, get() { return el.cls; } });
        return el;
      },
    },
  };
  vm.createContext(ctx);
  vm.runInContext(source, ctx);
  const visible = (id: string) => (boxes[id] || seatBoxes[id]).children.map(c => c.style.visibility !== "hidden");
  const fire = (ev: string) => (listeners[ev] || []).slice().forEach(f => f());
  const flush = () => new Promise<void>(res => setTimeout(res, 0));
  return { ctx, log, audios, utterances, audioMode, pendingPlays, pendingRejects, listeners, fire, flush, clock, boxes, seatBoxes, classes, visible, run: (code: string) => vm.runInContext(code, ctx) };
}

describe("efeitos: interruptor de Efeitos sonoros", () => {
  it("desligado, nada acontece: sem som, vibração, voz nem aviso", () => {
    const w = world({ sfx: false });
    w.run("fxOpponentCall('truco','Bagual');fxFold(false,'Bagual');fxMyFlorVerse();fxEnvidoResult(true);");
    expect(w.log).toEqual({ sounds: [], vibrations: [], spoken: [], audio: [], mutedPlays: 0, pauses: 0, notices: [], cancels: 0, hushes: 0 });
  });

  it("o adversário cantou: som do canto, vibração e o nome de quem cantou", () => {
    const w = world({ sfx: true });
    w.run("fxOpponentCall('truco','Bagual')");
    expect(w.log.sounds).toEqual(["truco"]);
    expect(w.log.vibrations).toEqual([[70, 40, 70]]);
    expect(w.log.notices.map(n => n.text)).toEqual(["Bagual cantou Truco!"]);
    expect(w.log.notices[0].role).toBe("status");
  });

  it("contra a máquina o som do canto já toca no ponto de chamada: sound=false não repete", () => {
    const w = world({ sfx: true });
    w.run("fxOpponentCall('envido','Bagual',{sound:false})");
    expect(w.log.sounds).toEqual([]);
    expect(w.log.vibrations).toEqual([[60]]);
    expect(w.log.notices.map(n => n.text)).toEqual(["Bagual cantou Envido!"]);
  });

  it("Flor do adversário usa outro som e outro tom de aviso", () => {
    const w = world({ sfx: true });
    w.run("fxOpponentCall('flor','Bagual')");
    expect(w.log.sounds).toEqual(["florRival"]);
    expect(w.log.notices[0].cls).toContain("fx-flor-rival");
    expect(w.log.notices[0].text).toBe("Bagual: Yo venía de Buenos Aires num barquito a vapor, casi, casi caigo n'água para agarrar una flor");
    // sem nome, o aviso não inventa um
    const semNome = world({ sfx: true });
    semNome.run("fxOpponentCall('truco','')");
    expect(semNome.log.notices[0].text).toBe("O adversário cantou Truco!");
  });

  it("correr tem som próprio; o aviso e a vibração só aparecem quando foi o adversário", () => {
    const meu = world({ sfx: true });
    meu.run("fxFold(true,'Eu')");
    expect(meu.log).toMatchObject({ sounds: ["fold"], vibrations: [], notices: [] });
    const dele = world({ sfx: true });
    dele.run("fxFold(false,'Bagual')");
    expect(dele.log.sounds).toEqual(["fold"]);
    expect(dele.log.vibrations).toEqual([[120]]);
    expect(dele.log.notices.map(n => n.text)).toEqual(["Bagual correu!"]);
  });

  it("o verso da Flor é fixo (sem sorteio): o mesmo texto na tela e o mesmo áudio, de quem canta e do adversário", () => {
    [0, 0.4, 0.99].forEach(r => {
      const w = world({ sfx: true }, false, FX_SOURCE, () => r);
      expect(w.run("fxMyFlorVerse()")).toBe(VERSO);
      expect(w.log.notices.map(n => n.text)).toEqual([VERSO]);
      expect(w.log.audio).toEqual(["/audio/flor-verso.mp3"]);
      expect(w.log.spoken).toEqual([]); // não é mais a voz do navegador
    });
    const rival = world({ sfx: true }, false, FX_SOURCE, () => 0.5);
    rival.run("fxOpponentCall('flor','Bagual')");
    expect(rival.log.notices[0].text).toBe(`Bagual: ${VERSO}`);
    expect(rival.log.audio).toEqual(["/audio/flor-verso.mp3"]);
  });

  it("o áudio da Flor não reinicia enquanto toca, volta a tocar depois que acaba e é cortado ao desligar os efeitos", () => {
    const w = world({ sfx: true });
    w.run("fxMyFlorVerse();fxMyFlorVerse()");
    expect(w.log.audio).toHaveLength(1);
    w.audios[0].paused = true; w.audios[0].ended = true; w.audios[0].onended(); // o áudio acabou
    w.run("fxMyFlorVerse()");
    expect(w.log.audio).toHaveLength(2);
    w.run("fxEffectsOff()");
    expect(w.log.pauses).toBe(1);
    // Flor de outro tipo de canto não toca o verso
    const truco = world({ sfx: true });
    truco.run("fxOpponentCall('truco','Bagual')");
    expect(truco.log.audio).toEqual([]);
  });

  // ── Rodada 2 do GPT (P2-069-01, P2-069-02, P3-069-01/02/03) ──
  it("Safari/iOS: um toque do jogador destrava o áudio (play mudo e pausa), e a Flor da máquina depois toca sem gesto", async () => {
    const w = world({ sfx: true });
    expect(Object.keys(w.listeners).sort()).toEqual(["click", "keydown", "touchend"]);
    w.fire("touchend");
    await w.flush();
    expect(w.log.mutedPlays).toBe(1);
    expect(w.log.audio).toEqual([]);                  // o destravamento é mudo: nenhum verso toca
    expect(w.audios[0].paused).toBe(true);
    expect(w.audios[0].muted).toBe(false);
    expect(w.listeners.click).toHaveLength(0);        // destravou: os ouvintes saem
    w.run("fxOpponentCall('flor','Bagual')");         // sem gesto: o elemento já está liberado
    expect(w.log.audio).toEqual(["/audio/flor-verso.mp3"]);
    expect(w.audios).toHaveLength(1);                 // o mesmo elemento é reaproveitado
  });

  it("o mesmo toque que destrava e canta a Flor: o destravamento mudo não corta o verso de verdade", async () => {
    const w = world({ sfx: true });
    w.fire("click");                                  // destravamento começa (play mudo pendente)
    w.run("fxMyFlorVerse()");                         // o botão Flor, no mesmo toque
    await w.flush();
    expect(w.log.audio).toEqual(["/audio/flor-verso.mp3"]);
    expect(w.audios[0].paused).toBe(false);           // seguiu tocando
    expect(w.audios[0].muted).toBe(false);
  });

  it("play() recusado pelo navegador: sem erro, o verso fica só no texto, não prende as outras vozes nem toca depois", async () => {
    const w = world({ sfx: true });
    w.audioMode.play = "reject";
    expect(() => w.run("fxMyFlorVerse()")).not.toThrow();
    await w.flush();
    expect(w.log.notices.map(n => n.text)).toEqual([VERSO]);
    expect(w.run("fxFlorAudioPlaying()")).toBe(false);
    w.run("fxEnvidoResult(true)");
    expect(w.log.spoken).toEqual(["Você ganhou o Envido!"]); // a narração não ficou esperando
    expect(w.log.audio).toEqual(["/audio/flor-verso.mp3"]);   // só a tentativa; nada tocou depois, fora de hora
    // sem suporte a Audio, nada quebra
    const sem = world({ sfx: true });
    sem.run("window.Audio=undefined;fxMyFlorVerse();fxOpponentCall('flor','X')");
    expect(sem.log.audio).toEqual([]);
  });

  it("carregamento pendente: se o jogador sai da mesa antes, o áudio que chega depois é pausado, não toca fora de hora", async () => {
    const w = world({ sfx: true });
    w.audioMode.play = "pending";
    w.run("fxMyFlorVerse()");
    w.run("fxFlorAudioStop()");                       // saiu da mesa
    w.pendingPlays.forEach(r => r());                 // o navegador termina de carregar e "toca"
    await w.flush();
    expect(w.audios[0].paused).toBe(true);
    expect(w.run("fxFlorAudioPlaying()")).toBe(false);
  });

  it("áudio que falha no meio (evento de erro) libera as vozes; o teto de 9 s libera se o navegador não avisa o fim", () => {
    const w = world({ sfx: true });
    w.run("fxMyFlorVerse()");
    expect(w.run("fxFlorAudioPlaying()")).toBe(true);
    w.audios[0].error = { code: 4 }; w.audios[0].onerror();
    expect(w.run("fxFlorAudioPlaying()")).toBe(false);
    const mudo = world({ sfx: true });
    mudo.run("fxMyFlorVerse()");
    mudo.clock.advance(9001);
    expect(mudo.run("fxFlorAudioPlaying()")).toBe(false);
    expect(mudo.audios[0].paused).toBe(true);                 // o teto encerra de verdade (pausa), não só muda a consulta
    expect(mudo.clock.pending()).toBe(0);                     // nenhum temporizador sobrou (o do teto e o do aviso já correram)
  });

  it("as vozes não falam por cima do verso: a narração espera e fala quando ele acaba, só a última; nada atrasa o jogo", () => {
    const w = world({ sfx: true });
    w.run("fxMyFlorVerse()");
    w.run("fxEnvidoResult(true);fxEnvidoResult(false)");
    expect(w.log.spoken).toEqual([]);                 // esperando o verso
    w.audios[0].ended = true; w.audios[0].onended();
    expect(w.log.spoken).toEqual(["Você perdeu o Envido."]);
    // desligar os efeitos com narração esperando: ela não fala depois
    const off = world({ sfx: true });
    off.run("fxMyFlorVerse();fxEnvidoResult(true)");
    off.ctx.CFG = { sfx: false };
    off.run("fxEffectsOff()");
    off.audios[0].ended = true; off.audios[0].onended();
    expect(off.log.spoken).toEqual([]);
  });

  it("a voz dos personagens (speak) e a voz online (playOnlineVoice) se calam enquanto o verso toca", () => {
    const speakSrc = slice("function speak(text, charId", "// Override bubbleSay");
    expect(speakSrc).toContain("fxFlorAudioPlaying()) return;");
    expect(speakSrc.indexOf("fxFlorAudioPlaying()")).toBeLessThan(speakSrc.indexOf("window.speechSynthesis.cancel()"));
    expect(slice("function playOnlineVoice(", "function speakOnlineNegotiation")).toContain("fxFlorAudioPlaying()) return;");
    // o verso corta a fala de personagem que já estava falando, mas não a narração dos efeitos
    const w = world({ sfx: true });
    w.run("fxMyFlorVerse()");
    expect(w.log.cancels).toBe(1);
    const narrando = world({ sfx: true });
    narrando.run("fxEnvidoResult(true);fxMyFlorVerse()");
    expect(narrando.log.cancels).toBe(0);              // a narração em curso não é cortada (o verso espera, ver abaixo)
  });

  it("Contra-Flor e Contra-Flor e o Resto: aviso comum, sem o verso nem o áudio (máquina e online)", () => {
    const w = world({ sfx: true });
    w.run("fxOpponentCall('flor','Bagual',{sound:false,raise:'Contra-Flor'})");
    expect(w.log.notices.map(n => [n.text, n.cls])).toEqual([["Bagual cantou Contra-Flor!", "fx-notice fx-call"]]);
    expect(w.log.audio).toEqual([]);
    expect(w.log.vibrations).toEqual([[40, 30, 40, 30, 90]]);   // a vibração da Flor continua
    // contra a máquina: a abertura da Flor traz o verso; aumentos (cadeia com mais de um canto) trazem o aviso comum
    const maquina = slice("function showFlorChallenge()", "document.getElementById('mf-ttl')");
    expect(maquina).toContain("chain.length>1?{sound:false,raise:CPU_CANTO[last]}:{sound:false}");
    // online: só 'contra_flor' e 'contra_flor_resto' são aumentos
    const online = slice("sio.on('flor_called'", "sio.on('flor_resolved'");
    expect(online).toContain("data.action === 'contra_flor' ? 'Contra-Flor'");
    expect(online).toContain("'contra_flor_resto' ? 'Contra-Flor e o Resto'");
  });

  it("sair da mesa para o verso e tira o aviso dele; sair com o verso parado não mexe em nada", () => {
    expect(slice("function show(id){", "if(id==='home')renderHome()")).toContain("id!=='game'&&id!=='online-game'&&typeof fxFlorAudioStop==='function')fxFlorAudioStop()");
    const w = world({ sfx: true });
    w.run("fxMyFlorVerse()");
    w.run("fxFlorAudioStop()");
    expect(w.audios[0].paused).toBe(true);
    expect(w.log.notices[0].removed).toBe(true);
    expect(w.run("fxFlorAudioPlaying()")).toBe(false);
    const outro = world({ sfx: true });
    outro.run("fxOpponentCall('truco','Bagual');fxFlorAudioStop()");
    expect(outro.log.notices[0].removed).toBe(false);   // aviso que não é da Flor continua
    expect(outro.log.pauses).toBe(0);
  });

  it("desligar e ligar os efeitos: o áudio corta ao desligar e o verso volta a tocar quando religa", () => {
    const w = world({ sfx: true });
    w.run("fxMyFlorVerse()");
    w.ctx.CFG = { sfx: false };
    w.run("fxEffectsOff()");
    expect(w.audios[0].paused).toBe(true);
    w.run("fxMyFlorVerse()");
    expect(w.log.audio).toHaveLength(1);              // desligado: não toca
    w.ctx.CFG = { sfx: true };
    w.run("fxMyFlorVerse()");
    expect(w.log.audio).toHaveLength(2);
  });

  // ── Rodada 3 do GPT (P2-069-R2-01/02, P3-069-R2-03/04) ──
  it("destravamento recusado: os ouvintes ficam e o próximo toque tenta de novo; só some depois da confirmação", async () => {
    const w = world({ sfx: true });
    w.audioMode.play = "reject";
    w.fire("click");
    await w.flush();
    expect(w.log.mutedPlays).toBe(1);
    expect(w.listeners.click).toHaveLength(1);        // não removeu: ainda dá para tentar
    w.audioMode.play = "ok";
    w.fire("touchend");
    await w.flush();
    expect(w.log.mutedPlays).toBe(2);
    expect(w.listeners.click).toHaveLength(0);        // confirmado: agora sim
    expect(w.listeners.touchend).toHaveLength(0);
    expect(w.listeners.keydown).toHaveLength(0);
    expect(w.log.audio).toEqual([]);                  // nenhum verso audível no destravamento
  });

  it("destravamento pendente (navegador ainda respondendo): outros toques não disparam outro play, e o play() de verdade também confirma", async () => {
    const w = world({ sfx: true });
    w.audioMode.play = "pending";
    w.fire("click"); w.fire("touchend"); w.fire("keydown");
    expect(w.log.mutedPlays).toBe(1);
    expect(w.listeners.click).toHaveLength(1);        // ainda pendente: não é "destravado"
    w.audioMode.play = "ok";
    w.run("fxMyFlorVerse()");                         // o verso toca de verdade e o navegador deixa
    await w.flush();
    expect(w.listeners.click).toHaveLength(0);
  });

  it("exclusão mútua: com a narração falando, o verso espera ela acabar e só então toca; o jogo não espera por nada", () => {
    const w = world({ sfx: true });
    w.run("fxEnvidoResult(true)");                    // narração falando
    w.run("fxMyFlorVerse()");
    expect(w.log.notices.map(n => n.text)).toEqual([VERSO]);   // o aviso na tela é na hora
    expect(w.log.audio).toEqual([]);                  // o áudio espera
    expect(w.log.cancels).toBe(0);
    w.run("fxMyFlorVerse()");                         // repetido enquanto espera: não empilha
    w.utterances[0].onend();                          // a narração acabou
    expect(w.log.audio).toEqual(["/audio/flor-verso.mp3"]);
    expect(w.run("fxFlorAudioPlaying()")).toBe(true);
  });

  it("verso que esperou demais (mais de 4 s), parado, ou com os efeitos desligados no meio: não toca depois, fora de hora", () => {
    const longa = world({ sfx: true });
    longa.run("fxEnvidoResult(true);fxMyFlorVerse()");
    longa.clock.advance(4001);                        // a espera estourou: fica só o texto
    longa.utterances[0].onend();
    expect(longa.log.audio).toEqual([]);
    const saiu = world({ sfx: true });
    saiu.run("fxEnvidoResult(true);fxMyFlorVerse();fxFlorAudioStop()");  // saiu da mesa esperando
    saiu.utterances[0].onend();
    expect(saiu.log.audio).toEqual([]);
    const desligou = world({ sfx: true });
    desligou.run("fxEnvidoResult(true);fxMyFlorVerse()");
    desligou.ctx.CFG = { sfx: false };                // desligou sem passar por fxEffectsOff
    desligou.utterances[0].onend();
    expect(desligou.log.audio).toEqual([]);
    // duas narrações em fila: o verso só começa quando a última acabar
    const fila = world({ sfx: true });
    fila.run("fxEnvidoResult(true);fxMyFlorVerse();fxEnvidoResult(false)");
    fila.utterances[0].onend();
    expect(fila.log.audio).toEqual([]);
    fila.utterances[1].onend();
    expect(fila.log.audio).toEqual(["/audio/flor-verso.mp3"]);
  });

  it("resposta velha de play() não pausa o verso novo; e sem verso novo ela é pausada", async () => {
    const w = world({ sfx: true });
    w.audioMode.play = "pending";
    w.run("fxMyFlorVerse()");                         // A (carregando)
    w.run("fxFlorAudioStop()");                       // saiu: A fica velha
    w.run("fxMyFlorVerse()");                         // B começa no mesmo elemento
    expect(w.pendingPlays).toHaveLength(2);
    w.pendingPlays[0]();                              // a resposta de A chega tarde
    await w.flush();
    expect(w.audios[0].paused).toBe(false);           // B segue tocando
    expect(w.run("fxFlorAudioPlaying()")).toBe(true);
    w.run("fxFlorAudioStop()");
    w.pendingPlays[1]();                              // e a de B chega depois da saída: pausa
    await w.flush();
    expect(w.audios[0].paused).toBe(true);
  });

  it("teto de 9 s com play() ainda carregando: corta, libera as vozes, e o play que chega depois não toca", async () => {
    const w = world({ sfx: true });
    w.audioMode.play = "pending";
    w.run("fxMyFlorVerse()");
    w.run("fxEnvidoResult(true)");                    // narração esperando o verso
    expect(w.log.spoken).toEqual([]);
    w.clock.advance(9001);
    expect(w.run("fxFlorAudioPlaying()")).toBe(false);
    expect(w.audios[0].paused).toBe(true);
    expect(w.log.spoken).toEqual(["Você ganhou o Envido!"]);   // liberada pelo teto, ainda dentro do prazo
    w.pendingPlays[0]();                              // o carregamento termina tarde
    await w.flush();
    expect(w.audios[0].paused).toBe(true);            // não toca fora de hora
    expect(w.log.audio).toHaveLength(1);
  });

  it("resposta do servidor depois da saída da mesa não toca o verso; na mesma mesa toca", () => {
    const w = world({ sfx: true });
    w.run("var onlineNavigationGen=3,sioRoom='ABCD',sioGameActive=true;");
    const ctxAntes = w.run("fxFlorCtxNow()");
    w.run("sioRoom='';sioGameActive=false;");          // saiu da mesa antes da resposta
    expect(w.run(`fxMyFlorVerse(${JSON.stringify(ctxAntes)})`)).toBeNull();
    expect(w.log.audio).toEqual([]);
    expect(w.log.notices).toEqual([]);
    w.run("sioRoom='ABCD';sioGameActive=true;onlineNavigationGen=4;"); // outra mesa/volta: também não vale
    expect(w.run(`fxMyFlorVerse(${JSON.stringify(ctxAntes)})`)).toBeNull();
    const ctxAgora = w.run("fxFlorCtxNow()");
    expect(w.run(`fxMyFlorVerse(${JSON.stringify(ctxAgora)})`)).toBe(VERSO);
    expect(w.log.audio).toEqual(["/audio/flor-verso.mp3"]);
    // os três botões online capturam o contexto antes de emitir e passam na resposta
    expect(runtime.match(/const florCtx = typeof fxFlorCtxNow==='function' \? fxFlorCtxNow\(\) : undefined;/g)).toHaveLength(3);
    expect(runtime.match(/fxMyFlorVerse\(florCtx\)/g)).toHaveLength(3);
  });

  // ── Rodada 4 do GPT (P2-069-R3-01, P3-069-R3-02, P3-069-R3-03) ──
  it("propriedade do elemento: toque com um verso legítimo pendente não silencia, não pausa nem o invalida", async () => {
    const w = world({ sfx: true });
    w.audioMode.play = "pending";
    w.run("fxOpponentCall('flor','Bagual')");         // a Flor do adversário: play() de verdade, ainda carregando
    expect(w.log.audio).toEqual(["/audio/flor-verso.mp3"]);
    w.fire("click");                                  // o jogador toca na tela
    expect(w.log.mutedPlays).toBe(0);                 // o destravamento nem começa
    expect(w.audios[0].muted).toBe(false);
    expect(w.audios[0].paused).toBe(false);
    w.pendingPlays[0]();                              // o navegador deixa
    await w.flush();
    expect(w.audios[0].paused).toBe(false);           // o verso segue
    expect(w.run("fxFlorAudioPlaying()")).toBe(true);
    expect(w.listeners.click).toHaveLength(0);        // e o play() de verdade confirmou o destravamento
  });

  it("destravamento pendente, depois um verso de verdade: a resposta velha do destravamento não pausa nada nem desfaz o confirmado", async () => {
    const w = world({ sfx: true });
    w.audioMode.play = "pending";
    w.fire("click");                                  // destravamento pendente (play mudo #0)
    w.run("fxMyFlorVerse()");                         // o verso toma o elemento (play #1)
    expect(w.audios[0].muted).toBe(false);
    w.pendingPlays[1]();                              // o verso confirma: destravado
    await w.flush();
    expect(w.listeners.click).toHaveLength(0);
    w.pendingPlays[0]();                              // a resposta velha do destravamento chega depois: sucesso
    await w.flush();
    expect(w.audios[0].paused).toBe(false);           // não pausou o verso
    expect(w.audios[0].muted).toBe(false);
    expect(w.run("fxFlorUnlockState")).toBe("done");
  });

  it("rejeição tardia VERDADEIRA do destravamento depois que o verso novo confirmou: não pausa, não silencia, não invalida", async () => {
    const w = world({ sfx: true });
    w.audioMode.play = "pending";
    w.fire("click");                                  // destravamento pendente (play mudo #0)
    w.run("fxMyFlorVerse()");                         // verso novo (play #1)
    w.pendingPlays[1]();                              // o verso confirma
    await w.flush();
    expect(w.run("fxFlorUnlockState")).toBe("done");  // confirmado pelo play real, sem atribuição manual
    w.pendingRejects[0]();                            // a promessa do destravamento REJEITA agora, de verdade
    await w.flush();
    expect(w.audios[0].paused).toBe(false);           // o verso segue tocando
    expect(w.audios[0].muted).toBe(false);
    expect(w.run("fxFlorAudioPlaying()")).toBe(true);
    expect(w.run("fxFlorUnlockState")).toBe("done");  // a rejeição velha não desfez a confirmação
  });

  it("nenhum caminho do destravamento produz áudio audível: o play do destravamento é sempre mudo e o elemento volta sem mudo e pausado", async () => {
    const w = world({ sfx: true });
    w.fire("keydown");
    await w.flush();
    expect(w.log.mutedPlays).toBe(1);
    expect(w.log.audio).toEqual([]);
    expect(w.audios[0].muted).toBe(false);
    expect(w.audios[0].paused).toBe(true);
    // parada com destravamento pendente: o estado volta a "nenhum" e a resposta velha não mexe em nada
    const p = world({ sfx: true });
    p.audioMode.play = "pending";
    p.fire("click");
    expect(p.audios[0].muted).toBe(true);             // enquanto pendente, o play do destravamento é mudo
    p.run("fxFlorAudioStop()");
    expect(p.run("fxFlorUnlockState")).toBe("none");
    expect(p.audios[0].muted).toBe(false);            // cancelar já limpa o mudo, sem esperar a promessa
    expect(p.audios[0].paused).toBe(true);
    p.pendingRejects[0]();                            // rejeição antiga depois do cancelamento
    await p.flush();
    expect(p.run("fxFlorUnlockState")).toBe("none");
    expect(p.audios[0].muted).toBe(false);
    expect(p.listeners.click).toHaveLength(1);        // ainda dá para destravar no próximo toque
    // e a resposta de sucesso antiga, em outra mesa, também não muda nada
    const q = world({ sfx: true });
    q.audioMode.play = "pending";
    q.fire("click");
    q.run("fxFlorAudioStop()");
    q.pendingPlays[0]();
    await q.flush();
    expect(q.run("fxFlorUnlockState")).toBe("none");
    expect(q.audios[0].muted).toBe(false);
  });

  it("evento de mídia antigo (ended/error) entregue com um verso novo tocando não libera as vozes nem cancela o temporizador", () => {
    const w = world({ sfx: true });
    w.run("fxMyFlorVerse()");
    w.audios[0].ended = true; w.audios[0].onended();  // verso 1 acabou
    expect(w.run("fxFlorAudioPlaying()")).toBe(false);
    w.run("fxMyFlorVerse()");                         // verso 2 (ended volta a false)
    expect(w.run("fxFlorAudioPlaying()")).toBe(true);
    w.audios[0].ended = false;
    w.audios[0].onended();                            // 'ended' atrasado do verso 1
    expect(w.run("fxFlorAudioPlaying()")).toBe(true);
    w.audios[0].onerror();                            // 'error' atrasado, sem erro no elemento
    expect(w.run("fxFlorAudioPlaying()")).toBe(true);
    w.run("fxEnvidoResult(true)");
    expect(w.log.spoken).toEqual([]);                 // a narração continua esperando
    expect(w.clock.pending()).toBeGreaterThan(0);     // o temporizador do teto segue ativo
    w.clock.advance(9001);                            // o teto de verdade ainda corta o verso 2
    expect(w.run("fxFlorAudioPlaying()")).toBe(false);
  });

  it("evento tardio do adversário depois da saída da mesa não toca o verso nem mostra o aviso; na mesa certa, sim", () => {
    const w = world({ sfx: true });
    w.run("var sioGameActive=true,sioRoom='ABCD';");
    expect(w.run("fxFlorOnlineLive({roomCode:'ABCD'})")).toBe(true);
    expect(w.run("fxFlorOnlineLive({})")).toBe(true);
    expect(w.run("fxFlorOnlineLive({roomCode:'ZZZZ'})")).toBe(false);   // de outra mesa
    w.run("sioGameActive=false;sioRoom='';");                           // saiu da mesa
    expect(w.run("fxFlorOnlineLive({roomCode:'ABCD'})")).toBe(false);
    expect(w.run("fxFlorOnlineLive({})")).toBe(false);
    // flor_called: o handler só chama fxOpponentCall com a mesa ativa; flor_resolved direta, idem
    const handler = slice("sio.on('flor_called'", "sio.on('flor_resolved'");
    expect(handler).toContain("fxFlorOnlineLive(data))&&fxOpponentCall('flor'");
    expect(slice("function fxOnlineDirectFlor", "const caller=state.florCaller")).toContain("if(!fxFlorOnlineLive(data))return false");
    const direto = world({ sfx: true });
    direto.run("var sioGameActive=false,sioRoom='';");
    expect(direto.run("fxOnlineDirectFlor({direct:true,teamGame:false},{isTeamGame:false,florCaller:'p2',florChain:['flor'],myRole:'p1',opponentName:'Bagual'})")).toBe(false);
    expect(direto.log.audio).toEqual([]);
    expect(direto.log.notices).toEqual([]);
    direto.run("sioGameActive=true;sioRoom='ABCD';");
    expect(direto.run("fxOnlineDirectFlor({direct:true,teamGame:false},{isTeamGame:false,florCaller:'p2',florChain:['flor'],myRole:'p1',opponentName:'Bagual'})")).toBe(true);
    expect(direto.log.audio).toEqual(["/audio/flor-verso.mp3"]);
  });

  it("a voz narradora diz se ganhou ou perdeu o Envido", () => {
    const ganhou = world({ sfx: true });
    ganhou.run("fxEnvidoResult(true)");
    expect(ganhou.log.spoken).toEqual(["Você ganhou o Envido!"]);
    const perdeu = world({ sfx: true });
    perdeu.run("fxEnvidoResult(false)");
    expect(perdeu.log.spoken).toEqual(["Você perdeu o Envido."]);
    const indefinido = world({ sfx: true });
    indefinido.run("fxEnvidoResult(null)");
    expect(indefinido.log.spoken).toEqual([]);
  });

  it("a narração não corta a fala dos personagens; só ao desligar os efeitos, e só com fala dela na fila", () => {
    const w = world({ sfx: true });
    w.run("fxEnvidoResult(true);fxMyFlorVerse()");
    expect(w.log.cancels).toBe(0);                 // entra na fila, não interrompe ninguém
    const semFala = world({ sfx: true });
    semFala.run("fxEffectsOff()");
    expect(semFala.log.cancels).toBe(0);           // nada dela para cortar: a voz dos personagens segue
    w.run("fxEffectsOff()");
    expect(w.log.cancels).toBe(1);
  });

  it("sem suporte a vibração ou a voz, nada quebra", () => {
    const w = world({ sfx: true });
    w.run("navigator.vibrate=undefined;window.speechSynthesis=undefined;fxOpponentCall('truco','X');fxMyFlorVerse();fxEnvidoResult(true);");
    expect(w.log.notices).toHaveLength(2);
  });

  it("o resultado do Envido por equipes é lido do ponto de vista da minha equipe, sem adivinhar", () => {
    const w = world({ sfx: true });
    w.run("var sioGameState={team:'A'};");
    w.run("fxTeamEnvidoResult({winnerName:'Equipe A'});fxTeamEnvidoResult({winnerName:'Equipe B'});");
    expect(w.log.spoken).toEqual(["Você ganhou o Envido!", "Você perdeu o Envido."]);
    // nome inesperado, vazio, sem dados ou minha equipe desconhecida: não narra (não vira "perdeu")
    const semNarracao = world({ sfx: true });
    semNarracao.run("var sioGameState={team:'A'};fxTeamEnvidoResult({winnerName:'Equipe C'});fxTeamEnvidoResult({winnerName:'Bagual'});fxTeamEnvidoResult({winnerName:''});fxTeamEnvidoResult({});fxTeamEnvidoResult(null);");
    semNarracao.run("sioGameState={team:undefined};fxTeamEnvidoResult({winnerName:'Equipe A'});sioGameState={team:'Z'};fxTeamEnvidoResult({winnerName:'Equipe B'});sioGameState=null;fxTeamEnvidoResult({winnerName:'Equipe A'});");
    expect(semNarracao.log.spoken).toEqual([]);
  });

  it("desligar o interruptor corta o que estava em andamento: voz, vibração, aviso, sons agendados e distribuição", () => {
    const w = world({ sfx: true });
    w.run("fxEnvidoResult(true);fxMyFlorVerse()");  // aviso na tela, áudio do verso e voz narradora falando
    w.run("fxDealBegin({me:'p-hand',opp:'ai-bks'},'.felt',3,()=>true,{screen:'game'})");
    expect(w.visible("p-hand")).toEqual([true, true, true]); // ainda nada escondido antes de redesenhar
    w.run("fxDealApply('me');fxDealApply('opp')");
    expect(w.visible("p-hand")).toEqual([false, false, false]);
    w.ctx.CFG = { sfx: false };
    const cancelsAntes = w.log.cancels;
    w.run("fxEffectsOff()");
    expect(w.log.hushes).toBe(1);
    expect(w.log.cancels).toBe(cancelsAntes + 1);   // a voz narradora foi cortada
    expect(w.log.vibrations.at(-1)).toBe(0);        // vibração em andamento cancelada
    expect(w.log.notices[0].removed).toBe(true);    // aviso some na hora
    expect(w.visible("p-hand")).toEqual([true, true, true]); // cartas todas visíveis de volta
    expect(w.classes.game.has("fx-dealing")).toBe(false);
    const cartasAntes = w.log.sounds.filter(n => n === "card").length;
    w.clock.advance(7000);                          // nenhum passo da distribuição sobrou para tocar depois
    expect(w.log.sounds.filter(n => n === "card").length).toBe(cartasAntes);
    expect(w.clock.pending()).toBe(0);
    expect(w.run("fxDealLocked()")).toBe(false);
  });
});

const fresh = (over: Record<string, unknown> = {}) => ({
  roomCode: "ABC", phase: "playing", myHand: [{ id: "a" }, { id: "b" }, { id: "c" }], table: [], roundWins: [], score: { p1: 0, p2: 0 },
  handMano: "p1", turnTimeoutMs: 30000, turnTimeLeftMs: 29900, trucoLevel: 1, envidoChain: [], florChain: [], opponentCardCount: 3, ...over,
});
// O estado de uma dupla como o servidor o manda: placar A/B, assentos, contagem de cartas e quem jogou primeiro.
const teamFresh = (over: Record<string, unknown> = {}) => ({
  isTeamGame: true, roomCode: "EQ1", phase: "playing", myRole: "p1", team: "A", myHand: [{ id: "a" }, { id: "b" }, { id: "c" }],
  table: [], roundWins: [], score: { A: 0, B: 0 }, handMano: "p1", turnTimeoutMs: 30000, turnTimeLeftMs: 29950, trucoLevel: 1,
  envidoChain: [], florChain: [], playedFirst: { p1: false, p2: false, p3: false, p4: false },
  participants: [1, 2, 3, 4].map(n => ({ role: `p${n}`, seat: n, team: n % 2 ? "A" : "B" })),
  cardCounts: { p1: 3, p2: 3, p3: 3, p4: 3 }, ...over,
});

describe("efeitos: distribuição das cartas e reduzir movimento", () => {
  it("contra a máquina: uma carta de cada vez no ritmo de 600 ms (adversário, eu, adversário...) e termina 400 ms depois da última", () => {
    const w = world({ sfx: true });
    const ms = w.run("fxDealBegin({me:'p-hand',opp:'ai-bks'},'.felt',3,()=>true,{screen:'game'})");
    expect(ms).toBe(150 + 5 * 600 + 400);
    w.run("fxDealApply('me');fxDealApply('opp')");
    expect([w.visible("ai-bks"), w.visible("p-hand")]).toEqual([[false, false, false], [false, false, false]]);
    // cada carta chega no seu tempo: a do adversário em 150, a minha em 750, a do adversário em 1350, a minha em 1950...
    const chegadas: [number, string, number][] = [[150, "ai-bks", 0], [750, "p-hand", 0], [1350, "ai-bks", 1], [1950, "p-hand", 1], [2550, "ai-bks", 2], [3150, "p-hand", 2]];
    let t = 0;
    for (const [at, box, i] of chegadas) {
      w.clock.advance(at - 1 - t); t = at - 1;
      expect(w.visible(box)[i], `${box}[${i}] antes de ${at}`).toBe(false);
      w.clock.advance(1); t = at;
      expect(w.visible(box)[i], `${box}[${i}] em ${at}`).toBe(true);
    }
    expect(w.log.sounds.filter(n => n === "card")).toHaveLength(6);
    expect(w.run("fxDealLocked()")).toBe(true);
    w.clock.advance(3550 - t - 1);
    expect(w.run("fxDealLocked()")).toBe(true);
    w.clock.advance(1);
    expect(w.run("fxDealLocked()")).toBe(false);
    expect(w.classes.game.has("fx-dealing")).toBe(false);
    expect(w.clock.pending()).toBe(0);
  });

  it("com o interruptor desligado, as cartas aparecem de uma vez: nada fica escondido e nada trava", () => {
    const w = world({ sfx: false });
    expect(w.run("fxDealBegin({me:'p-hand',opp:'ai-bks'},'.felt',3,()=>true,{screen:'game'})")).toBe(0);
    w.run("fxDealApply('me');fxDealApply('opp')");
    expect(w.visible("p-hand")).toEqual([true, true, true]);
    expect(w.run("fxDealLocked()")).toBe(false);
    expect(w.clock.pending()).toBe(0);
  });

  it("uma tela redesenhada no meio da distribuição esconde só as cartas que faltam e mostra as que já chegaram", () => {
    const w = world({ sfx: true });
    w.run("fxDealBegin({me:'p-hand',opp:'ai-bks'},'.felt',3,()=>true,{screen:'game'})");
    w.clock.advance(1000); // chegaram: adversário 0 (150) e eu 0 (750)
    for (const box of ["p-hand", "ai-bks"]) w.boxes[box].children.forEach(c => { c.style.visibility = "hidden"; }); // o redesenho recria tudo escondido
    w.run("fxDealApply('me');fxDealApply('opp')");
    expect(w.visible("ai-bks")).toEqual([true, false, false]);
    expect(w.visible("p-hand")).toEqual([true, false, false]);
  });

  it("o número da distribuição só cresce e uma nova apaga os passos da anterior: nada atrasado age na mão seguinte", () => {
    const w = world({ sfx: true });
    w.run("fxDealBegin({me:'p-hand',opp:'ai-bks'},'.felt',3,()=>true,{screen:'game'})");
    expect(w.run("FX_DEAL.token")).toBe(1);
    w.clock.advance(2000);
    w.run("fxDealBegin({me:'p-hand',opp:'ai-bks'},'.felt',3,()=>true,{screen:'game'})"); // mão nova com a anterior pela metade
    expect(w.run("FX_DEAL.token")).toBe(2);
    w.run("fxDealCancel()");
    w.run("fxDealBegin({me:'p-hand',opp:'ai-bks'},'.felt',3,()=>true,{screen:'game'})");
    expect(w.run("FX_DEAL.token")).toBe(3);   // nunca volta a 1 depois de uma limpeza
    expect(w.clock.pending()).toBe(7);        // só os 6 passos e o fim da distribuição nova
  });

  it("trocar de partida ou de mão cancela a distribuição: cartas de volta, travas soltas, nenhum passo restante", () => {
    const w = world({ sfx: true });
    w.run("var mesma=true;fxDealBegin({me:'p-hand',opp:'ai-bks'},'.felt',3,()=>mesma,{screen:'game'});fxDealApply('me');fxDealApply('opp');");
    w.clock.advance(800);
    w.run("mesma=false");
    expect(w.run("fxDealLocked()")).toBe(false);
    w.clock.advance(600); // o próximo passo (em 1350 ms) percebe a troca e limpa tudo
    expect(w.visible("p-hand")).toEqual([true, true, true]);
    expect(w.visible("ai-bks")).toEqual([true, true, true]);
    expect(w.clock.pending()).toBe(0);
    expect(w.classes.game.has("fx-dealing")).toBe(false);
  });

  it("online, o ritmo é 400 ms por carta e a mão nova dispara a distribuição uma vez", () => {
    const w = world({ sfx: true });
    w.run("var sioGameState=null;");
    const ms = (state: unknown) => { w.ctx.__s = state; w.run("sioGameState=__s;fxOnlineDealCheck(__s);return_=FX_DEAL&&FX_DEAL.token"); return w.run("FX_DEAL&&FX_DEAL.token"); };
    expect(ms(fresh())).toBe(1);
    expect(w.run("FX_DEAL.step")).toBe(400);
    expect(w.run("fxDealEnd()-FX_DEAL.t0")).toBe(150 + 5 * 400 + 400);
    expect(ms(fresh())).toBe(1);                               // o mesmo estado repetido não refaz
    expect(ms(fresh({ turnTimeLeftMs: 29000 }))).toBe(1);      // nem uma atualização do relógio
    // duas mãos seguidas com as MESMAS três cartas: o placar e o mão mudam, e a distribuição acontece de novo
    expect(ms(fresh({ score: { p1: 0, p2: 1 }, handMano: "p2" }))).toBe(2);
  });

  it("online, voltar à mesa com a mão já começada (reconexão) mostra a situação de agora, sem refazer a distribuição", () => {
    for (const estado of [fresh({ turnTimeLeftMs: 20000 }), fresh({ turnTimeLeftMs: 28900 }), fresh({ trucoLevel: 2 }), fresh({ envidoChain: ["envido"] }),
      fresh({ roundWins: ["p1"] }), fresh({ table: [{ player: "p1" }, { player: "p2" }] }), fresh({ phase: "truco_neg" }), fresh({ myHand: [{ id: "a" }] }),
      // uma carta já na mesa com o relógio recém-reiniciado (o adversário jogou e a mesa voltou agora)
      fresh({ table: [{ player: "p2", card: { id: "z" } }], turnTimeLeftMs: 29900 }), fresh({ playedFirst: { p1: false, p2: true } }),
      // dados do relógio ausentes ou inválidos: sem dado confiável, sem distribuição
      fresh({ turnTimeLeftMs: undefined }), fresh({ turnTimeoutMs: undefined }), fresh({ turnTimeLeftMs: 31000 }), fresh({ turnTimeLeftMs: -5 }), fresh({ turnTimeLeftMs: "x" }),
      fresh({ table: undefined }), fresh({ opponentCardCount: 2 })]) {
      const w = world({ sfx: true });
      w.run("var sioGameState=null;");
      w.ctx.__s = estado;
      w.run("sioGameState=__s;fxOnlineDealCheck(__s)");
      expect(w.run("FX_DEAL"), JSON.stringify(estado)).toBeNull();
    }
  });

  it("online, uma mesa ou mão diferente cancela a distribuição em andamento", () => {
    const w = world({ sfx: true });
    w.run("var sioGameState=null;");
    w.ctx.__a = fresh(); w.ctx.__b = fresh({ roomCode: "OUTRA" });
    w.run("sioGameState=__a;fxOnlineDealCheck(__a);fxDealApply('me');fxDealApply('opp')");
    expect(w.run("fxDealLocked()")).toBe(true);
    w.run("sioGameState=__b"); // troca de mesa
    expect(w.run("fxDealLocked()")).toBe(false);
    w.run("fxDealApply('me')");
    expect(w.run("FX_DEAL")).toBeNull();
    expect(w.visible("og-my-hand")).toEqual([true, true, true]);
  });

  it("enquanto as cartas chegam, jogar e cantar online esperam; responder a um canto e o fim da distribuição liberam", () => {
    const emitidos: string[] = [];
    const w = world({ sfx: true });
    w.ctx.sio = { emit: (t: string) => { emitidos.push(t); } };
    w.run("var sioGameState=null;");
    w.run(slice("const FX_DEAL_LOCKED_ACTIONS", "function renderTeamSeats"));
    w.ctx.__s = fresh();
    w.run("sioGameState=__s;fxOnlineDealCheck(__s)");
    const erros: unknown[] = [];
    const tenta = (type: string) => w.run(`emitOnlineGameplayAction('${type}',{},r=>__r.push(r))`);
    w.ctx.__r = erros;
    for (const t of ["play_card", "call_truco", "call_envido", "call_flor"]) tenta(t);
    expect(emitidos).toEqual([]);
    expect(erros).toEqual(Array(4).fill({ error: "Espere as cartas chegarem à mesa." }));
    tenta("accept_truco");                                    // responder não trava
    expect(emitidos).toEqual(["accept_truco"]);
    w.run("sioGameState={...__s,canFlorAnswer:true}");        // Flor como resposta a um canto também não
    tenta("call_flor");
    expect(emitidos).toEqual(["accept_truco", "call_flor"]);
    tenta("play_card");                                       // mas com Flor para responder, as outras jogadas continuam travadas
    tenta("call_truco");
    expect(emitidos).toEqual(["accept_truco", "call_flor"]);
    tenta("fold");                                            // Correr das equipes (PR #59) nunca espera
    expect(emitidos).toEqual(["accept_truco", "call_flor", "fold"]);
    w.run("sioGameState=__s");
    w.clock.advance(150 + 5 * 400 + 400);                     // a distribuição acabou
    tenta("play_card");
    expect(emitidos.at(-1)).toBe("play_card");
  });

  it("duplas e trios: o estado real (placar A/B) não cancela a distribuição e cada assento recebe uma carta por vez", () => {
    const w = world({ sfx: true });
    w.run("var sioGameState=null;");
    w.ctx.__t = teamFresh();
    w.run("sioGameState=__t;fxOnlineDealCheck(__t)");
    expect(w.run("FX_DEAL&&FX_DEAL.token")).toBe(1);
    expect(w.run("FX_DEAL.order.length")).toBe(12);                       // 4 jogadores x 3 cartas
    expect(w.run("FX_DEAL.step")).toBe(166);                              // cabe em cerca de 2 s
    w.run("fxDealApply()");
    expect(w.run("fxDealLocked()")).toBe(true);
    for (const seat of ["p2", "p3", "p4"]) expect(w.visible(seat)).toEqual([false, false, false]);
    expect(w.visible("og-my-hand")).toEqual([false, false, false]);
    // a primeira rodada de cartas chega assento por assento: p1 (eu), p2, p3, p4
    w.clock.advance(150 + 166 * 3 + 1);
    expect([w.visible("og-my-hand")[0], w.visible("p2")[0], w.visible("p3")[0], w.visible("p4")[0]]).toEqual([true, true, true, true]);
    expect([w.visible("p2")[1], w.visible("p3")[1]]).toEqual([false, false]);
    w.clock.advance(3000);
    expect(["og-my-hand", "p2", "p3", "p4"].map(id => w.visible(id).every(Boolean))).toEqual([true, true, true, true]);
    expect(w.run("fxDealLocked()")).toBe(false);
    expect(w.clock.pending()).toBe(0);
  });

  it("controle negativo: a chave calculada do estado já adaptado para a tela (placar p1/p2) cancelaria a distribuição das equipes", () => {
    const w = world({ sfx: true });
    w.ctx.__t = teamFresh();
    w.run("var sioGameState=__t;fxOnlineDealCheck(__t)");
    expect(w.run("fxDealLocked()")).toBe(true);
    w.run("sioGameState={...__t,score:{p1:0,p2:0}}");   // o estado adaptado tem outro placar
    expect(w.run("fxDealLocked()")).toBe(false);
  });

  it("duplas: com a mão já começada ou sem dados do relógio, não há distribuição", () => {
    for (const over of [{ table: [{ player: "p2" }] }, { playedFirst: { p1: false, p2: true, p3: false, p4: false } }, { turnTimeLeftMs: 28000 },
      { turnTimeLeftMs: undefined }, { cardCounts: { p1: 3, p2: 3, p3: 2, p4: 3 } }, { roundWins: ["A"] }, { lastTrick: { result: "A" } }]) {
      const w = world({ sfx: true });
      w.ctx.__t = teamFresh(over);
      w.run("var sioGameState=__t;fxOnlineDealCheck(__t)");
      expect(w.run("FX_DEAL"), JSON.stringify(over)).toBeNull();
    }
  });

  it("um canto que pede resposta cancela a distribuição: as cartas aparecem e responder fica livre", () => {
    const w = world({ sfx: true });
    w.ctx.sio = { emit: () => {} };
    w.run("var sioGameState=null;");
    w.ctx.__s = fresh(); w.ctx.__c = fresh({ phase: "truco_neg", trucoLevel: 2 });
    w.run("sioGameState=__s;fxOnlineDealCheck(__s);fxDealApply()");
    expect(w.run("fxDealLocked()")).toBe(true);
    w.run("sioGameState=__c;fxDealApply()");        // chega o Truco do adversário: a tela redesenha
    expect(w.run("fxDealLocked()")).toBe(false);
    expect(w.visible("og-my-hand")).toEqual([true, true, true]);
    expect(w.classes["online-game"].has("fx-dealing")).toBe(false);
    expect(w.clock.pending()).toBe(0);
  });

  it("o CSS trava só as jogadas e os cantos: respostas e o Correr (1×1, duplas e trios) ficam livres", () => {
    const css = readFileSync(new URL("./game.css", import.meta.url), "utf8");
    const regra = /#online-game\.fx-dealing #og-actions \.sb-truco[^{]*\{[^}]*\}/.exec(css)![0];
    expect(regra).not.toContain(".sb-fold"); // Correr nunca espera a distribuição (decisão do Will, 14/12)
    expect(regra).toContain(".sb-flor:not(#og-flor-only)"); // a Flor como resposta (botão só da Flor) não espera
    expect(css).not.toMatch(/#online-game\.fx-dealing #og-actions\{/);
    expect(css).not.toMatch(/fx-dealing #og-actions,/);
  });

  it("uma carta já voando para quando a distribuição é cancelada", () => {
    const w = world({ sfx: true });
    let canceladas = 0;
    w.boxes["p-hand"].children.forEach(c => { c.animate = () => ({ cancel: () => { canceladas++; } }); });
    w.run("fxDealBegin({me:'p-hand',opp:'ai-bks'},'.felt',3,()=>true,{screen:'game'})");
    w.clock.advance(800);                       // chegaram a do adversário e a minha primeira (voando)
    expect(canceladas).toBe(0);
    w.run("fxEffectsOff()");
    expect(canceladas).toBe(1);
  });

  it("restaurar uma partida salva no meio da distribuição solta a trava e agenda a vez da máquina", async () => {
    // PR #62 (rodada 2): a gravação não guarda o instante da distribuição (_dealUntil); a retomada monta o estado
    // novo com a trava solta e, com a vez da máquina, agenda a jogada dela. Usa o bloco da partida salva de verdade.
    // Rodada 3: gravação por conta (truco_save:<conta>), retomada assíncrona, só com a sessão conferida e a trava da
    // conta (Web Locks) nesta aba.
    const agendados: string[] = [];
    const w = world({ sfx: true });
    const baralho = makeDeck();
    const hu = baralho.filter(c => ["4-Copas", "5-Espadas", "6-Ouros"].includes(c.id)).map(c => ({ id: c.id }));
    const ai = baralho.filter(c => ["1-Espadas", "3-Copas", "2-Bastos"].includes(c.id)).map(c => ({ id: c.id }));
    const G = {
      char: { id: CHARS[0].id }, target: TARGET_1V1, score: { hu: 2, ai: 1 }, phase: "playing", turn: "ai", mano: "hu", handMano: "ai", handNo: 2,
      pHand: hu, aiHand: ai, dealt: { hu, ai }, table: [], rw: [], done: [], truLvl: 1, truChal: null, lastTruChal: null, _trucoAnswered: true,
      envChain: [], envBet: 0, envChal: null, lastEnvChal: null, envRes: false, envWinner: null, _envResolving: false, _florResolving: false,
      florChain: [], flBet: 0, florChal: null, florSung: { hu: false, ai: false }, trucoPendEnv: false, pfirst: { hu: false, ai: false },
      bluffing: false, showdown: [], replay: [], _dealUntil: 1_000_000 + 5000,
    };
    const store: Record<string, string> = {
      truco_local_user: JSON.stringify({ id: 5 }),
      "truco_save:5": JSON.stringify({ v: 2, owner: "5", gid: "g1", tab: "outra", ts: 1_000_000, elapsed: 0, G }),
    };
    w.ctx.navigator = { locks: { request: (_n: string, _o: unknown, cb: (l: unknown) => unknown) => Promise.resolve().then(() => cb({})) } };
    w.ctx.localStorage = { getItem: (k: string) => store[k] ?? null, setItem: (k: string, v: string) => { store[k] = v; }, removeItem: (k: string) => { delete store[k]; } };
    (w.ctx.window as any).addEventListener = () => {};
    Object.assign(w.ctx, {
      confirm: () => true, CHARS, TARGET_1v1: TARGET_1V1, makeDeck, calcEnvido, charAvatarHTML: () => "", show: () => {}, renderAll: () => {},
      updateManoIndicator: () => {}, setPh: () => {}, aiName: () => "Bagual", startTimer: () => {}, stopTimer: () => {}, aiTurn: () => {},
      aiDelay: (n: number) => n, addHist: () => {}, toast: () => {}, clearPtsReveal: () => "", BRACKET: { currentMatch: null },
      guardedTimeout: (fn: { name: string }) => { agendados.push(fn.name); },
    });
    const el = () => ({ textContent: "", innerHTML: "" });
    (w.ctx.document as any).getElementById = () => el();
    w.run("var TT_G={table:[]};var _gameStart=0;");
    w.run(slice("function stepPending(){", "// P3-51-02"));
    w.run(slice("function cpuReplayPublic(", "// A mesa de um momento do replay"));
    w.run(slice("const CPU_SAVE_TTL=", "\n// ══"));
    // A validação usa as regras do jogo (rodada 3): quem leva a vaza, se a mão acabou, a ordem e o valor dos cantos.
    w.run(slice("function handWinner(", "\nfunction ").replace(/\n$/, ""));
    w.run(slice("function cpuRoundWinner(", "\nfunction "));
    w.run(slice("function cpuEnvidoBet(", "// O valor em jogo como texto."));
    w.run(slice("function cpuFaltaEnvidoValue(", "\nfunction cpuBetText"));
    w.run("cpuSaveSessionChecked('5')");
    expect(await w.run("checkSavedGame()")).toBe(true);
    expect(w.run("TT_G._dealUntil")).toBe(0);
    expect(w.run("stepPending()")).toBe(false);
    expect(agendados).toEqual(["aiTurn"]);
  });

  it("contra a máquina, a mão não aceita jogada nem canto enquanto as cartas chegam (stepPending)", () => {
    const w = world({ sfx: true });
    w.run("var TT_G={table:[],_dealUntil:0};");
    w.run(slice("function stepPending(){", "// P3-51-02"));
    expect(w.run("stepPending()")).toBe(false);
    w.run("TT_G._dealUntil=Date.now()+3550");
    expect(w.run("stepPending()")).toBe(true);
    w.clock.advance(3549);
    expect(w.run("stepPending()")).toBe(true);
    w.clock.advance(1);
    expect(w.run("stepPending()")).toBe(false);
    // as jogadas, os cantos, a desistência e a vez da máquina consultam stepPending
    for (const fn of ["humanPlay", "humanTruco", "aiTurn"]) {
      expect(slice(`function ${fn}(`, "\nfunction ").slice(0, 400), fn).toContain("stepPending()");
    }
    // B1: só Correr é permitido durante a distribuição; o resto do que segura a mão (foldBlocked) continua valendo
    expect(slice("function humanFold(", "\nfunction ").slice(0, 700)).toContain("foldBlocked()");
    // P3-066-02: a distribuição em curso é cancelada ao confirmar, depois de markAction e antes da mostra das cartas
    const fold = slice("function humanFold(", "\nfunction ");
    expect(fold.indexOf("markAction('correu')")).toBeGreaterThan(-1);
    expect(fold.indexOf("fxDealCancel()")).toBeGreaterThan(fold.indexOf("markAction('correu')"));
    expect(fold.indexOf("fxDealCancel()")).toBeLessThan(fold.indexOf("playMachineFoldReveal('hu')"));
    // P2-066-01: só o Correr recebe toque na barra durante a distribuição (CSS), o resto da barra e a mão seguem travados
    const css = readFileSync(new URL("./game.css", import.meta.url), "utf8");
    expect(css).toMatch(/#game\.fx-dealing #p-hand,#game\.fx-dealing #sbtns,#online-game\.fx-dealing #og-my-hand\{pointer-events:none\}/);
    expect(css).toMatch(/#game\.fx-dealing #sbtns \.sb-fold\{pointer-events:auto\}/);
    expect(css).not.toMatch(/#game\.fx-dealing #sbtns\{opacity/);
    w.run("TT_G._dealUntil=Date.now()+3550");
    expect(w.run("dealing()")).toBe(true);
    expect(w.run("foldBlocked()")).toBe(false);
    w.run("TT_G._handEnding=true");
    expect(w.run("foldBlocked()")).toBe(true);
  });

  it("todas as modalidades distribuem devagar: contra a máquina, 1×1 e equipes online (mesmo desenho online)", () => {
    expect(slice("function animateDeal", "// ═══")).toContain("fxDealBegin({me:'p-hand', opp:'ai-bks'}");
    expect(slice("function renderOnlineGame", "// ── Table cards")).toContain("fxOnlineDealCheck(serverState)");
    expect(runtime).toContain("fxDealBegin({me:'og-my-hand',opp:'og-opp-hand'}");
  });

  it("a vez da máquina e o relógio do jogador esperam o fim da distribuição", () => {
    const deal = slice("const dealMs=", "// Partida salva (PR #62): início de mão");
    expect(deal).toContain("TT_G._dealUntil=dealMs>0?Date.now()+dealMs:0");
    expect(deal).toContain("guardedTimeout(startTimer,dealMs)");
    expect(deal).toContain("guardedTimeout(aiTurn,dealMs+aiDelay(900))");
  });

  it("com reduzir movimento, as cartas não voam (continuam aparecendo uma a uma) e o CSS corta as animações", () => {
    const w = world({ sfx: true }, true);
    w.boxes["p-hand"].children.forEach((c: any) => { c.animate = () => { throw new Error("voou com reduzir movimento"); }; });
    w.run("fxDealBegin({me:'p-hand',opp:'ai-bks'},'.felt',3,()=>true,{screen:'game'});fxDealApply('me');");
    w.clock.advance(4000);
    expect(w.log.sounds.filter(n => n === "card")).toHaveLength(6);
    const css = readFileSync(new URL("./game.css", import.meta.url), "utf8");
    expect(css).toMatch(/@media \(prefers-reduced-motion:reduce\)\{[^@]*\.fx-notice\{animation:none\}/);
    expect(css).toContain("#game *,#online-game *,.modal *{animation-duration:.01ms!important");
    expect(world({ sfx: true }, true).run("fxReduceMotion()")).toBe(true);
    expect(world({ sfx: true }, false).run("fxReduceMotion()")).toBe(false);
  });

  it("controle negativo: sem a trava e sem a limpeza, os testes acima falhariam", () => {
    // sem a trava: fxDealLocked sempre falso
    const semTrava = FX_SOURCE.replace("function fxDealLocked(){return !!FX_DEAL&&Date.now()<fxDealEnd()&&fxDealAlive();}", "function fxDealLocked(){return false;}");
    expect(semTrava).not.toBe(FX_SOURCE);
    const w = world({ sfx: true }, false, semTrava);
    w.run("fxDealBegin({me:'p-hand',opp:'ai-bks'},'.felt',3,()=>true,{screen:'game'})");
    expect(w.run("fxDealLocked()")).toBe(false);
    // sem o contador monotônico (token volta a 1 depois da limpeza), o número se repetiria
    const semContador = FX_SOURCE.replace("const token=++FX_DEAL_SEQ;", "const token=(FX_DEAL&&FX_DEAL.token||0)+1;");
    expect(semContador).not.toBe(FX_SOURCE);
    const x = world({ sfx: true }, false, semContador);
    x.run("fxDealBegin({me:'p-hand',opp:'ai-bks'},'.felt',3,()=>true,{screen:'game'});");
    x.run("fxDealCancel();");
    x.run("fxDealBegin({me:'p-hand',opp:'ai-bks'},'.felt',3,()=>true,{screen:'game'});");
    expect(x.run("FX_DEAL.token")).toBe(1);
  });
});

describe("efeitos: motor de sons e interruptor", () => {
  function engineWorld(isOn: (() => boolean) | null) {
    const clock = makeClock();
    const out = { oscillators: 0, suspended: 0, stops: 0, disconnects: 0 };
    class FakeCtx {
      state = "running"; currentTime = 0; destination = {}; sampleRate = 100;
      createOscillator() { return { connect() {}, disconnect() { out.disconnects++; }, type: "", frequency: { value: 0 }, start() { out.oscillators++; }, stop() { out.stops++; }, onended: null }; }
      createGain() { return { connect() {}, gain: { setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} } }; }
      createBuffer() { return { getChannelData: () => new Float32Array(4) }; }
      createBufferSource() { return { connect() {}, start() { out.oscillators++; } }; }
      suspend() { this.state = "suspended"; out.suspended++; }
      resume() { this.state = "running"; }
    }
    const ctx: Record<string, unknown> = { window: { AudioContext: FakeCtx }, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, Math, Float32Array };
    vm.createContext(ctx);
    vm.runInContext(ENGINE_SOURCE, ctx);
    ctx.__on = isOn;
    const engine = vm.runInContext("makeSfxEngine(__on||undefined)", ctx) as Record<string, () => void>;
    return { engine, clock, out };
  }

  it("uma sequência já agendada se cala quando o interruptor é desligado no meio", () => {
    const on = { v: true };
    const { engine, clock, out } = engineWorld(() => on.v);
    engine.truco();                  // três notas, 0, 120 e 240 ms
    clock.advance(10);
    expect(out.oscillators).toBe(1);
    on.v = false;
    clock.advance(500);
    expect(out.oscillators).toBe(1); // as outras duas não tocaram
    on.v = true;
    engine.click();
    expect(out.oscillators).toBe(2);
  });

  it("hush cancela o que estava agendado e suspende o áudio", () => {
    const { engine, clock, out } = engineWorld(() => true);
    engine.fold();
    clock.advance(10);
    const antes = out.oscillators;
    (engine as any).hush();
    clock.advance(2000);
    expect(out.oscillators).toBe(antes);
    expect(out.suspended).toBe(1);
    expect(Object.keys(engine)).toEqual(expect.arrayContaining(["card", "fold", "florRival", "truco"]));
  });

  it("hush encerra os osciladores que já estavam tocando (não só suspende o áudio)", () => {
    const { engine, out } = engineWorld(() => true);
    engine.click();
    const antes = out.stops;
    (engine as any).hush();
    expect(out.stops).toBe(antes + 1);
    expect(out.disconnects).toBe(1);
  });

  it("controle negativo: sem o interruptor no motor, a sequência tocaria inteira", () => {
    const { engine, clock, out } = engineWorld(null);
    engine.truco();
    clock.advance(500);
    expect(out.oscillators).toBe(3);
  });
});

describe("efeitos: contraste dos avisos (WCAG AA, texto normal 4,5:1)", () => {
  const css = readFileSync(new URL("./game.css", import.meta.url), "utf8");
  const luminance = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(c => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = (a: string, b: string) => { const [x, y] = [luminance(a), luminance(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };
  const rules = [...css.matchAll(/\.fx-notice(?:\.fx-[a-z-]+)?\{[^}]*\}/g)].map(m => m[0]);

  it("o texto claro contra os dois extremos de cada fundo (Truco/Envido, Flor, Flor do adversário, Correr)", () => {
    const text = /color:(#[0-9a-f]{6})/i.exec(rules[0])![1];
    const fundos = rules.map(r => [...r.matchAll(/linear-gradient\(135deg,(#[0-9a-f]{6}),(#[0-9a-f]{6})\)/gi)].flatMap(m => [m[1], m[2]])).filter(l => l.length);
    expect(fundos).toHaveLength(4);
    for (const stops of fundos) for (const stop of stops) expect(contrast(text, stop), stop).toBeGreaterThanOrEqual(4.5);
  });

  it("controle negativo: as cores da rodada anterior não passavam", () => {
    expect(contrast("#fff3d6", "#b8860b")).toBeLessThan(4.5);
    expect(contrast("#fff3d6", "#db2777")).toBeLessThan(4.5);
    expect(contrast("#fff3d6", "#6b7280")).toBeLessThan(4.5);
  });
});

describe("efeitos: onde cada um é chamado", () => {
  it("o adversário que canta Truco, Envido ou Flor dispara o efeito online e contra a máquina", () => {
    for (const evento of ["truco_called", "envido_called"]) {
      const kind = evento.split("_")[0];
      expect(slice(`sio.on('${evento}'`, "});")).toContain(`fxOpponentCall('${kind}', data && data.callerName)`);
    }
    // a Flor leva o aviso de aumento junto (Contra-Flor não repete o verso)
    expect(slice("sio.on('flor_called'", "});")).toContain("fxOpponentCall('flor', data && data.callerName, florRaise ? { raise: florRaise } : undefined)");
    expect(slice("function showTrucoModal", "const lvl")).toContain("fxOpponentCall('truco',aiName(),{sound:false})");
    expect(slice("function showEnvidoChallenge", "document.getElementById('me-ttl')")).toContain("fxOpponentCall('envido',aiName(),{sound:false})");
    expect(slice("function showFlorChallenge", "document.getElementById('mf-ttl')")).toContain("fxOpponentCall('flor',aiName(),chain.length>1?");
  });

  it("os versos da Flor entram quando o jogador canta, nos três botões online e contra a máquina", () => {
    expect(runtime.match(/fxMyFlorVerse\(/g)!.length).toBeGreaterThanOrEqual(5);
    expect(slice("function humanFlor", "function humanFold")).toContain("if(action==='flor')typeof fxMyFlorVerse==='function'&&fxMyFlorVerse()");
  });

  it("o Envido tem o resultado dito em voz alta contra a máquina, no 1×1 e em equipes", () => {
    expect(runtime).toContain("fxEnvidoResult(winner==='hu')");
    expect(slice("function showOnlineEnvidoResult", "const proof")).toContain("fxEnvidoResult(iWon)");
    expect(slice("sio.on('envido_resolved'", "});")).toContain("fxTeamEnvidoResult(data)");
  });

  it("no 1×1 online, o Correr vai direto ao servidor, sem esperar a distribuição (decisão do Will)", () => {
    const botao = slice("const foldBtn = document.createElement('button');", "actionsEl.appendChild(foldBtn);");
    expect(botao).toContain("sio.emit('fold_hand'");
    expect(botao).not.toContain("fxDealLocked");
    expect(slice("const FX_DEAL_LOCKED_ACTIONS", ";")).not.toContain("fold");
  });

  it("Correr toca o som próprio contra a máquina e online", () => {
    expect(slice("function humanFold", "TT_G.score.ai=")).toContain("SFX.fold()");
    expect(slice("sio.on('player_folded'", "});")).toContain("fxFold(");
  });
});

// ── Rodada 3 do GPT ──
// P2-060-18: a Flor que vale na hora online (o outro lado não tem flor) chega só como flor_resolved com direct, sem
// flor_called. Estados e eventos montados como o servidor os manda: motor de verdade (callFlor, callEnvido,
// callTeamFlor, callTeamEnvido) + o envelope de game_state e o corpo de flor_resolved de server/socketServer.ts.
const VERSO = "Yo venía de Buenos Aires num barquito a vapor, casi, casi caigo n'água para agarrar una flor";
const NOMES = ["Ana", "Beto", "Caio", "Duda", "Edu", "Fabi"];
function deal1v1(p1: string[], p2: string[]): GameState {
  const base = makeDeck();
  const used = [...p1, ...p2];
  const deck = [...used.map(id => base.find(c => c.id === id)!), ...base.filter(c => !used.includes(c.id))];
  return { ...dealHand(createGameState(1), deck), turn: "p1", handMano: "p1", score: { p1: 0, p2: 0 } };
}
const COMUM_P1 = ["7-Copas", "6-Copas", "1-Bastos"], COMUM_P2 = ["5-Ouros", "4-Ouros", "12-Espadas"];
const FLOR_P1 = ["7-Copas", "6-Copas", "1-Copas"], FLOR_P2 = ["5-Ouros", "4-Ouros", "12-Ouros"];
const nome1v1 = { p1: "Ana", p2: "Bagual" } as const;
// emitGameState (1×1): visão do jogador + myRole, roomCode e os nomes.
function estado1v1(s: GameState, eu: Player) {
  const outro = eu === "p1" ? "p2" : "p1";
  return { ...getPlayerView(s, eu), myRole: eu, currentPlayer: s.turn, roomCode: "UM1", myName: nome1v1[eu], opponentName: nome1v1[outro] };
}
// announceOneVsOneFlor: flor que valeu na hora.
function florDireta1v1(s: GameState, antes: { p1: number; p2: number }, envidoCancelled = false) {
  const quem = s.florCaller!;
  return { roomCode: "UM1", accepted: true, direct: true, winnerName: nome1v1[quem], points: s.score[quem] - antes[quem], ...(envidoCancelled && { envidoCancelled: true }) };
}
function mesa(mode: TeamMode, comFlor: TeamPlayer[]): TeamGameState {
  const s = dealTeamHand(createTeamGameState(mode, 1), makeDeck());
  for (const p of s.playerOrder) { s.hasFlor[p] = comFlor.includes(p); s.envidoPoints[p] = 20 + s.playerOrder.indexOf(p); }
  return { ...s, phase: "playing", turn: "p1", handMano: "p1", score: { A: 0, B: 0 } };
}
// emitTeamGameState: visão do jogador + o envelope (nomes por papel e participantes).
function estadoEquipe(s: TeamGameState, eu: TeamPlayer, semNomes = false) {
  const participants = s.playerOrder.map((r, i) => ({ role: r, userId: i + 1, userName: NOMES[i], seat: i + 1, team: s.teams[r] }));
  return { ...getTeamPlayerView(s, eu), isTeamGame: true, version: 1, myRole: eu, currentPlayer: s.turn, myName: NOMES[s.playerOrder.indexOf(eu)],
    ...(!semNomes && { names: Object.fromEntries(participants.map(p => [p.role, p.userName])) }), participants, roomCode: "EQ1" };
}
// announceTeamFlor: flor que valeu na hora (o nome que vem no evento é o da equipe).
function florDiretaEquipe(s: TeamGameState, antes: Record<"A" | "B", number>, envidoCancelled = false) {
  const time = s.teams[s.florCaller!];
  return { roomCode: "EQ1", accepted: true, direct: true, winnerName: `Equipe ${time}`, points: s.score[time] - antes[time], teamGame: true,
    ...(envidoCancelled && { envidoCancelled: true, callerName: NOMES[s.playerOrder.indexOf(s.florCaller!)] }) };
}
// O handler de flor_resolved do runtime, de verdade, com o resto do socket de mentira.
const FLOR_RESOLVED = slice("sio.on('flor_resolved'", "sio.on('player_folded'");
function receber(estado: unknown, evento: unknown, opts: { sfx?: boolean; handler?: string } = {}) {
  const w = world({ sfx: opts.sfx ?? true }, false, FX_SOURCE + `
    var toasts=[];function toast(t){toasts.push(t);}function closeOnlineModal(){}function fromOtherOnlineTable(){return false;}
    var H={};var sio={on:(e,f)=>{H[e]=f;}};var sioGameState=null;
    ${opts.handler ?? FLOR_RESOLVED}`, () => 0.4);
  w.ctx.sioGameState = estado;
  w.run(`H.flor_resolved(${JSON.stringify(evento)})`);
  return w;
}
const efeitoDaFlorRival = (w: ReturnType<typeof world>, nome: string) => {
  expect(w.log.sounds).toEqual(["florRival"]);
  expect(w.log.vibrations).toEqual([[40, 30, 40, 30, 90]]);
  expect(w.log.notices.map(n => [n.text, n.cls])).toEqual([[`${nome}: ${VERSO}`, "fx-notice fx-flor-rival"]]);
  expect(w.log.audio).toEqual(["/audio/flor-verso.mp3"]);
};
const nadaDeEfeito = (w: ReturnType<typeof world>) => expect([w.log.sounds, w.log.vibrations, w.log.notices, w.log.spoken, w.log.audio]).toEqual([[], [], [], [], []]);

describe("efeitos: Flor direta online (P2-060-18)", () => {
  it("1×1: quem canta a Flor contra quem não tem flor; o adversário recebe som, vibração e 'Nome: verso', uma vez só", () => {
    const antes = { p1: 0, p2: 0 };
    const s = callFlor(deal1v1(FLOR_P1, COMUM_P2), "p1", "flor");
    expect(s).toMatchObject({ phase: "playing", florCaller: "p1", score: { p1: 3, p2: 0 } }); // valeu na hora, sem Quero
    const ev = florDireta1v1(s, antes);
    const adversario = receber(estado1v1(s, "p2"), ev);
    efeitoDaFlorRival(adversario, "Ana");
    expect(adversario.ctx.toasts).toEqual(["Ana: flor! +3"]); // o aviso escrito que já existia segue igual
    // Quem cantou: o handler não toca nada; o verso dele vem da resposta do servidor ao botão (fxMyFlorVerse).
    const quemCantou = receber(estado1v1(s, "p1"), ev);
    nadaDeEfeito(quemCantou);
    quemCantou.run("fxMyFlorVerse()");
    expect(quemCantou.log.notices.map(n => n.text)).toEqual([VERSO]);
    expect(quemCantou.log.audio).toEqual(["/audio/flor-verso.mp3"]);
  });

  it("1×1: a Flor que substitui o Envido (o envido caiu) dispara a Flor do adversário para quem pediu o Envido", () => {
    const antes = { p1: 0, p2: 0 };
    const pendente = callEnvido(deal1v1(COMUM_P1, FLOR_P2), "p1", "envido");
    expect(pendente.phase).toBe("envido_neg");          // a flor não sai sozinha: p2 a canta clicando
    const s = callFlor(pendente, "p2", "flor");
    expect(s).toMatchObject({ phase: "playing", florCaller: "p2", envidoChain: [], score: { p1: 0, p2: 3 } });
    const ev = florDireta1v1(s, antes, true);
    const pediuEnvido = receber(estado1v1(s, "p1"), ev);
    efeitoDaFlorRival(pediuEnvido, "Bagual");
    expect(pediuEnvido.ctx.toasts).toEqual(["Bagual: flor! +3 (o envido caiu)"]);
    nadaDeEfeito(receber(estado1v1(s, "p2"), ev)); // é a flor de quem recebe o evento: nada de "adversário"
  });

  for (const mode of ["2v2", "3v3"] as TeamMode[]) {
    it(`${mode}: Flor direta (cantada e no lugar do Envido) — cada adversário vê o nome de quem cantou, nunca o da equipe; parceiros e quem cantou não`, () => {
      const base = mesa(mode, []);
      const ultimoB = base.playerOrder.filter(p => base.teams[p] === "B").at(-1)!;
      const casos = [
        { s: callTeamFlor(mesa(mode, ["p1"]), "p1", "flor"), envido: false },                // p1 canta, a equipe B não tem flor
        { s: callTeamFlor(callTeamEnvido(mesa(mode, [ultimoB]), "p1", "envido"), ultimoB, "flor"), envido: true }, // o último de B clica na flor e encobre o envido de p1
      ];
      for (const { s, envido } of casos) {
        expect(s.phase).toBe("playing");
        const quem = s.florCaller!;
        const nome = NOMES[s.playerOrder.indexOf(quem)];
        const ev = florDiretaEquipe(s, { A: 0, B: 0 }, envido);
        expect(ev.winnerName).toMatch(/^Equipe [AB]$/);
        for (const eu of s.playerOrder) {
          const w = receber(estadoEquipe(s, eu), ev);
          if (s.teams[eu] !== s.teams[quem]) efeitoDaFlorRival(w, nome);
          else nadaDeEfeito(w);
        }
      }
      // Sem o mapa de nomes, vale o participante; sem nenhum dos dois, "O adversário" (nunca "Equipe A").
      const s = callTeamFlor(mesa(mode, ["p1"]), "p1", "flor");
      efeitoDaFlorRival(receber(estadoEquipe(s, "p2", true), florDiretaEquipe(s, { A: 0, B: 0 })), "Ana");
      const anonimo = { ...estadoEquipe(s, "p2", true), participants: [] };
      efeitoDaFlorRival(receber(anonimo, florDiretaEquipe(s, { A: 0, B: 0 })), "O adversário");
    });
  }

  it("interruptor desligado, Flor negociada, estado de outra mesa ou de outro modo: nada", () => {
    const s = callFlor(deal1v1(FLOR_P1, COMUM_P2), "p1", "flor");
    const ev = florDireta1v1(s, { p1: 0, p2: 0 });
    nadaDeEfeito(receber(estado1v1(s, "p2"), ev, { sfx: false }));
    nadaDeEfeito(receber(estado1v1(s, "p2"), { roomCode: "UM1", accepted: true, points: 3 }));  // Quero na Flor negociada
    nadaDeEfeito(receber(estado1v1(s, "p2"), { roomCode: "UM1", accepted: false, points: 3 })); // Não quero
    nadaDeEfeito(receber({ ...estado1v1(s, "p2"), roomCode: "OUTRA" }, ev));
    nadaDeEfeito(receber({ ...estado1v1(s, "p2"), florCaller: null, florChain: [] }, ev));
    nadaDeEfeito(receber(estado1v1(s, "p2"), { ...ev, teamGame: true }));
    nadaDeEfeito(receber(null, ev));
  });

  it("controle negativo: o handler da rodada 3 (só o aviso escrito) não dava efeito nenhum ao adversário", () => {
    const antigo = FLOR_RESOLVED.replace(/\n\s*\/\/ Sem flor_called nesse caso[^\n]*\n\s*typeof fxOnlineDirectFlor[^\n]*/, "");
    expect(antigo).not.toContain("fxOnlineDirectFlor");
    const s = callFlor(deal1v1(FLOR_P1, COMUM_P2), "p1", "flor");
    nadaDeEfeito(receber(estado1v1(s, "p2"), florDireta1v1(s, { p1: 0, p2: 0 }), { handler: antigo }));
  });
});

// P3-060-16 (resto): a voz do personagem (speak) esvaziava a fila e podia cortar a narração do resultado do Envido.
const SPEAK = slice("function speak(text, charId = 'gauchao') {", "// Override bubbleSay");
function vozes(speakSource = SPEAK) {
  const w = world({ sfx: true, voice: true }, false, FX_SOURCE + `
    var _voiceEnabled=true;var VOICE_PITCH={},VOICE_RATE={};function getBestVoice(){return null;}
    var falas=[];var _sp=window.speechSynthesis.speak;window.speechSynthesis.speak=(u)=>{falas.push(u);_sp(u);};
    ${speakSource}`);
  return w;
}

describe("efeitos: a narração do Envido tem prioridade sobre a voz do personagem (P3-060-16)", () => {
  it("aiRespondEnvido: o resultado é narrado na hora e a frase do personagem, 200 ms depois, entra atrás dela sem cortar", () => {
    const w = vozes();
    w.run("fxEnvidoResult(true);setTimeout(()=>speak('Bah, tchê!','gauchao'),200);"); // o mesmo atraso de bubbleSay
    w.clock.advance(200);
    expect(w.log.cancels).toBe(0);
    expect(w.log.spoken).toEqual(["Você ganhou o Envido!", "Bah, tchê!"]);
  });

  it("depois que a narração termina, a voz do personagem volta a cortar a frase anterior dela, como sempre", () => {
    const w = vozes();
    w.run("fxEnvidoResult(false);falas[0].onend();speak('Truco, marreco!','gauchao');");
    expect(w.log.cancels).toBe(1);
    expect(w.log.spoken).toEqual(["Você perdeu o Envido.", "Truco, marreco!"]);
  });

  it("um navegador que não avisa o fim da narração não prende a voz do personagem por mais de 8 s", () => {
    const w = vozes();
    w.run("fxEnvidoResult(true);");
    w.clock.advance(7999);
    w.run("speak('Ainda narrando','gauchao')");
    expect(w.log.cancels).toBe(0);
    w.clock.advance(2);
    w.run("speak('Agora corta','gauchao')");
    expect(w.log.cancels).toBe(1);
  });

  it("desligar os efeitos segue esvaziando a fila só com a narração nela (política documentada)", () => {
    const w = vozes();
    w.run("fxEnvidoResult(true);setTimeout(()=>speak('Bah!','gauchao'),200);");
    w.clock.advance(200);
    w.run("fxEffectsOff()");
    expect(w.log.cancels).toBe(1);
  });

  it("controle negativo: com o speak() da rodada 3 (cancel sempre), a frase do personagem cortava a narração", () => {
    const antigo = SPEAK.replace(/  \/\/ A narração dos efeitos[\s\S]*?window\.speechSynthesis\.cancel\(\);\n/, "  window.speechSynthesis.cancel();\n");
    expect(antigo).not.toContain("fxNarrating");
    const w = vozes(antigo);
    w.run("fxEnvidoResult(true);setTimeout(()=>speak('Bah, tchê!','gauchao'),200);");
    w.clock.advance(200);
    expect(w.log.cancels).toBe(1);
  });

  it("aiRespondEnvido segue chamando bubbleSay (fala em 200 ms) antes de resolver o Envido", () => {
    const resposta = slice("// IA aceita ou recusa baseado nos pontos", "function aiCallFlor");
    expect(resposta).toContain("bubbleSay(slang());closeModal('m-envido');");
    expect(slice("function bubbleSay(", "function humanTruco")).toContain("setTimeout(()=>speak(");
  });
});
