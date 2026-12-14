import { readFileSync } from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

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

const FX_SOURCE = slice("const FX_FLOR_VERSES", "let fxOnlineDealt=null;");

function world(cfg: Record<string, unknown>, reduce = false) {
  const log = { sounds: [] as string[], vibrations: [] as unknown[], spoken: [] as string[], notices: [] as { cls: string; text: string; role: string | null }[] };
  const body = { appendChild: (el: { cls: string; text: string; role: string | null }) => { log.notices.push(el); } };
  const sfx = new Proxy({}, { get: (_t, name: string) => () => { log.sounds.push(name); } });
  const ctx: Record<string, unknown> = {
    CFG: cfg, SFX: sfx, setTimeout: () => 0, Date, Math, Array, String, JSON, Number,
    navigator: { vibrate: (p: unknown) => { log.vibrations.push(p); return true; } },
    window: {
      matchMedia: () => ({ matches: reduce }),
      speechSynthesis: { cancel: () => {}, speak: (u: { text: string }) => { log.spoken.push(u.text); }, getVoices: () => [{ lang: "pt-BR" }] },
    },
    SpeechSynthesisUtterance: function (this: { text: string }, text: string) { this.text = text; },
    document: {
      body,
      getElementById: () => null,
      createElement: () => {
        const el: any = { cls: "", text: "", role: null, className: "", id: "", setAttribute(k: string, v: string) { if (k === "role") el.role = v; }, remove() {} };
        Object.defineProperty(el, "textContent", { set(v: string) { el.text = v; }, get() { return el.text; } });
        Object.defineProperty(el, "className", { set(v: string) { el.cls = v; }, get() { return el.cls; } });
        return el;
      },
    },
  };
  vm.createContext(ctx);
  vm.runInContext(FX_SOURCE, ctx);
  return { ctx, log, run: (code: string) => vm.runInContext(code, ctx) };
}

describe("efeitos: interruptor de Efeitos sonoros", () => {
  it("desligado, nada acontece: sem som, vibração, voz nem aviso", () => {
    const w = world({ sfx: false });
    w.run("fxOpponentCall('truco','Bagual');fxFold(false,'Bagual');fxMyFlorVerse();fxEnvidoResult(true);");
    expect(w.log).toEqual({ sounds: [], vibrations: [], spoken: [], notices: [] });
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
    expect(w.log.notices[0].text).toMatch(/^Bagual: (Três da mesma cor: é flor, tchê!|Flor na mesa, tchê, o jardim chegou!|Bah, tá florido o baralho!)$/);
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

  it("os três versos da Flor: um é sorteado, aparece na tela e a voz narradora o diz", () => {
    const versos = ["Três da mesma cor: é flor, tchê!", "Flor na mesa, tchê, o jardim chegou!", "Bah, tá florido o baralho!"];
    const vistos = new Set<string>();
    for (let i = 0; i < 80; i++) {
      const w = world({ sfx: true });
      const verso = w.run("fxMyFlorVerse()") as string;
      expect(versos).toContain(verso);
      expect(w.log.notices.map(n => n.text)).toEqual([verso]);
      expect(w.log.spoken).toEqual([verso]);
      vistos.add(verso);
    }
    expect(vistos.size).toBe(3);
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

  it("sem suporte a vibração ou a voz, nada quebra", () => {
    const w = world({ sfx: true });
    w.run("navigator.vibrate=undefined;window.speechSynthesis=undefined;fxOpponentCall('truco','X');fxMyFlorVerse();fxEnvidoResult(true);");
    expect(w.log.notices).toHaveLength(2);
  });

  it("o resultado do Envido por equipes é lido do ponto de vista da minha equipe", () => {
    const w = world({ sfx: true });
    w.run("var sioGameState={team:'A'};" + slice("function fxTeamEnvidoResult", "// Distribuição das cartas"));
    w.run("fxTeamEnvidoResult({winnerName:'Equipe A'});fxTeamEnvidoResult({winnerName:'Equipe B'});fxTeamEnvidoResult({});");
    expect(w.log.spoken).toEqual(["Você ganhou o Envido!", "Você perdeu o Envido."]);
  });
});

describe("efeitos: distribuição das cartas e reduzir movimento", () => {
  it("a distribuição é mais lenta que a de antes (280 ms de voo + 80 ms de pausa por carta) e uma carta de cada vez", () => {
    const step = Number(/const FX_DEAL_STEP_MS=(\d+);/.exec(runtime)?.[1]);
    expect(step).toBeGreaterThanOrEqual(500);
    // 6 cartas, intercaladas: adversário, eu, adversário, eu...
    expect(runtime).toContain("fxDealTime(side,i){return FX_DEAL.t0+150+(side==='opp'?2*i:2*i+1)*FX_DEAL_STEP_MS;}");
  });

  it("todas as modalidades distribuem devagar: contra a máquina, 1×1 e equipes online", () => {
    expect(slice("function animateDeal", "// ═══")).toContain("fxDealBegin({me:'p-hand', opp:'ai-bks'}");
    expect(runtime).toContain("fxDealBegin({me:'og-my-hand',opp:'og-opp-hand'}");
    // o online é o mesmo desenho para 1×1 e equipes: a mão nova dispara a distribuição uma vez
    expect(slice("function renderOnlineGame", "// ── Table cards")).toContain("fxOnlineDealCheck(state)");
  });

  it("a vez da máquina e o relógio do jogador esperam a última carta chegar", () => {
    const deal = slice("const dealMs=", "// Save state + coach");
    expect(deal).toContain("guardedTimeout(startTimer,dealMs)");
    expect(deal).toContain("guardedTimeout(aiTurn,dealMs+aiDelay(900))");
  });

  it("com reduzir movimento, as cartas não voam (continuam aparecendo uma a uma) e o CSS corta as animações", () => {
    expect(slice("function fxDealReveal", "// ids:")).toContain("if(fxReduceMotion()||typeof el.animate!=='function')return;");
    const css = readFileSync(new URL("./game.css", import.meta.url), "utf8");
    expect(css).toMatch(/@media \(prefers-reduced-motion:reduce\)\{[^@]*\.fx-notice\{animation:none\}/);
    expect(css).toContain("#game *,#online-game *,.modal *{animation-duration:.01ms!important");
    expect(world({ sfx: true }, true).run("fxReduceMotion()")).toBe(true);
    expect(world({ sfx: true }, false).run("fxReduceMotion()")).toBe(false);
  });
});

describe("efeitos: onde cada um é chamado", () => {
  it("o adversário que canta Truco, Envido ou Flor dispara o efeito online e contra a máquina", () => {
    for (const evento of ["truco_called", "envido_called", "flor_called"]) {
      const kind = evento.split("_")[0];
      expect(slice(`sio.on('${evento}'`, "});")).toContain(`fxOpponentCall('${kind}', data && data.callerName)`);
    }
    expect(slice("function showTrucoModal", "const lvl")).toContain("fxOpponentCall('truco',aiName(),{sound:false})");
    expect(slice("function showEnvidoChallenge", "document.getElementById('me-ttl')")).toContain("fxOpponentCall('envido',aiName(),{sound:false})");
    expect(slice("function showFlorChallenge", "const chain")).toContain("fxOpponentCall('flor',aiName(),{sound:false})");
  });

  it("os versos da Flor entram quando o jogador canta, nos três botões online e contra a máquina", () => {
    expect(runtime.match(/fxMyFlorVerse\(\)/g)!.length).toBeGreaterThanOrEqual(5);
    expect(slice("function humanFlor", "function humanFold")).toContain("if(action==='flor')typeof fxMyFlorVerse==='function'&&fxMyFlorVerse()");
  });

  it("o Envido tem o resultado dito em voz alta contra a máquina, no 1×1 e em equipes", () => {
    expect(runtime).toContain("fxEnvidoResult(winner==='hu')");
    expect(slice("function showOnlineEnvidoResult", "const proof")).toContain("fxEnvidoResult(iWon)");
    expect(slice("sio.on('envido_resolved'", "});")).toContain("fxTeamEnvidoResult(data)");
  });

  it("Correr toca o som próprio contra a máquina e online", () => {
    expect(slice("function humanFold", "TT_G.score.ai=")).toContain("SFX.fold()");
    expect(slice("sio.on('player_folded'", "});")).toContain("fxFold(");
  });
});
