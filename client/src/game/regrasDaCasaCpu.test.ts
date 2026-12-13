// Regras da casa no jogo contra o computador (runtime clássico em client/public/game-runtime.js).
// Roda as funções de verdade do runtime (canto, aumento, resposta da IA e resolução), com a tela de mentira,
// e confere a pontuação: envido 2; envido-envido 4; real envido direto 3; real depois de envido 5; falta envido
// vale o que falta ao placar mais alto para a meta, quem quer que ganhe (Will, 13/12). Flor 3; contra flor 6; contra flor e o resto ganha a partida; flor de um lado só é de quem
// tem flor. Não quero: quem recusa perde o que estava aceito antes do último aumento.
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

const NAMES = [
  "cpuFaltaEnvidoValue", "cpuEnvidoBet", "cpuNextEnvido", "cpuFlorBet", "cpuNextFlor", "cpuBetText", "envRefusePts", "florRefusePts",
  "openEnvidoPick", "humanEnvido", "canHumanEnvido", "humanCounter", "humanFlor", "showEnvidoReceived", "showEnvidoChallenge",
  "showFlorChallenge", "resolveEnvido", "resolveFlor", "afterEnvido", "aiCallEnvido", "aiRespondEnvido",
  "aiCallFlor", "aiRespondFlor", "guardedTimeout", "markAction", "stepPending", "trucoAnswerOpen",
  // Regra da casa de 06/12 (cartas no fim da mão): as cartas que provam os pontos e a revelação no fim da mão.
  "cpuFullHand", "cpuProofCards", "cpuShowdownEntry", "cpuCardName", "cpuShowdownReveal", "humanFold",
];
const canto = /const CPU_CANTO=\{[^}]*\};/.exec(runtime)?.[0] ?? "";

type Game = {
  TT_G: Record<string, any>; random: number; ended: string | null; html: Record<string, string>; hist: string[]; closed: string[];
  run: (code: string) => unknown; flush: () => void; drop: () => void;
};

function game(over: Record<string, unknown> = {}): Game {
  const timers: Array<() => void> = [];
  const html: Record<string, string> = {};
  const node = (id: string) => ({
    style: {}, classList: { add() {}, remove() {} },
    set textContent(v: string) { html[id] = String(v); }, get textContent() { return html[id] ?? ""; },
    set innerHTML(v: string) { html[id] = String(v); }, get innerHTML() { return html[id] ?? ""; },
  });
  const g: Game = { TT_G: {}, random: 0.99, ended: null, html, hist: [], closed: [], run: () => undefined, flush: () => {}, drop: () => {} };
  const noop = () => {};
  const ctx: Record<string, unknown> = {
    document: { getElementById: node },
    SFX: new Proxy({}, { get: () => noop }),
    TT_P: { advStats: null }, TT_TP: { 1: 1, 2: 2, 3: 3, 4: 4 }, _coachMode: false, CFG: {},
    trackStat: noop, addHist: (msg: string) => { g.hist.push(String(msg)); }, toast: noop, renderScores: noop, renderAll: noop, renderSideBtns: noop,
    setPh: noop, startTimer: noop, stopTimer: noop, aiTurn: noop, deal: noop, bubbleSay: noop, slang: () => "",
    aiName: () => "Bagual", aiNameHtml: () => "Bagual", escapeRoomText: (t: string) => t, closeModal: (id: string) => { g.closed.push(String(id)); },
    openModal: noop, showTrucoModal: noop, aiRespondTruco: noop, aiDelay: (n: number) => n, showCoachTip: noop,
    endGame: (w: string) => { g.ended = w; }, confirm: () => true, playMachineFoldReveal: () => 1200,
    setTimeout: (f: () => void) => { timers.push(f); return 0; },
  };
  ctx.Math = Object.create(Math, { random: { value: () => g.random } });
  vm.createContext(ctx);
  vm.runInContext(`${canto}\n${NAMES.map(fn).join("\n")}\nvar TT_G={};`, ctx);
  vm.runInContext("TT_G", ctx);
  g.run = code => vm.runInContext(code, ctx);
  g.TT_G = g.run(`TT_G=${JSON.stringify({
    phase: "playing", turn: "hu", handMano: "hu", target: 12, score: { hu: 0, ai: 0 },
    envChain: [], envBet: 0, envChal: null, lastEnvChal: null, envRes: false, envPts: { hu: 20, ai: 20 },
    florChain: [], flBet: 0, florChal: null, hFlor: { hu: false, ai: false }, trucoPendEnv: false,
    table: [], rw: [], handNo: 1, pfirst: { hu: false, ai: false }, truChal: null,
    char: { name: "Bagual", eThr: 25, bluff: 0.5 },
    ...over,
  })}`) as Record<string, any>;
  g.flush = () => { while (timers.length) timers.shift()!(); };
  // Tira a resposta agendada da IA: o teste responde no lugar dela.
  g.drop = () => { timers.length = 0; };
  return g;
}

// Marcadores (P3-055-04): "FALTA" = Falta Envido aceita (meta − maior placar; só fecha a partida se o vencedor
// chegar à meta). "WIN" = Contra-Flor e o Resto aceita (quem vence fecha a partida exatamente na meta).
const WIN = "WIN" as const;
const FALTA = "FALTA" as const;
const ENVIDO: Array<[string[], number | typeof FALTA, number]> = [
  [["envido"], 2, 1], [["envido", "envido2"], 4, 2], [["real_envido"], 3, 1], [["envido", "real_envido"], 5, 2],
  [["envido", "envido2", "real_envido"], 5, 4], [["falta_envido"], FALTA, 1], [["envido", "falta_envido"], FALTA, 2],
  [["envido", "envido2", "falta_envido"], FALTA, 4], [["real_envido", "falta_envido"], FALTA, 3],
  [["envido", "real_envido", "falta_envido"], FALTA, 5], [["envido", "envido2", "real_envido", "falta_envido"], FALTA, 5],
];
// Regra da casa de 06/12 (flor do jogo real): a flor sozinha não se recusa (null); a Contra-Flor recusada vale 3 e o
// Resto depois da Contra-Flor recusado vale 6 (o valor de antes do último aumento).
const FLOR: Array<[string[], number | typeof WIN, number | null]> = [
  [["flor"], 3, null], [["flor", "contra_flor"], 6, 3], [["flor", "contra_flor", "contra_flor_resto"], WIN, 6],
];

describe("regras da casa contra o computador: cantos de verdade, do canto à resolução", () => {
  for (const [chain, accepted, refused] of ENVIDO) {
    for (const start of [[0, 0], [8, 5]] as const) {
      for (const winner of ["hu", "ai"] as const) {
        it(`envido ${chain.join("+")} cantado por você e aceito; ${winner} vence; placar ${start.join("x")}`, () => {
          // Você canta tudo (o computador só aceita): primeiro humanEnvido, depois os aumentos.
          const g = game({ score: { hu: start[0], ai: start[1] }, envPts: { hu: winner === "hu" ? 31 : 20, ai: winner === "ai" ? 31 : 20 } });
          g.run(`humanEnvido(${JSON.stringify(chain[0])})`);
          for (const action of chain.slice(1)) g.run(`TT_G.lastEnvChal='ai';TT_G.turn='hu';humanCounter(${JSON.stringify(action)})`);
          expect(g.TT_G.envChain).toEqual(chain);
          g.drop();
          g.run("resolveEnvido(true)"); g.flush();
          const before = start[winner === "hu" ? 0 : 1];
          // Falta envido: o que falta ao placar mais alto para a meta (12), não importa quem ganhe.
          const falta = 12 - Math.max(start[0], start[1]);
          expect(g.TT_G.score[winner]).toBe(accepted === FALTA ? before + falta : before + accepted);
          if (accepted === FALTA) expect(g.ended).toBe(before + falta >= 12 ? winner : null);
        });
      }
      it(`envido ${chain.join("+")} recusado; placar ${start.join("x")}`, () => {
        const g = game({ score: { hu: start[0], ai: start[1] } });
        g.run(`humanEnvido(${JSON.stringify(chain[0])})`);
        for (const action of chain.slice(1)) g.run(`TT_G.lastEnvChal='ai';TT_G.turn='hu';humanCounter(${JSON.stringify(action)})`);
        g.drop();
        g.run("resolveEnvido(false)"); g.flush();
        expect(g.TT_G.score.hu).toBe(start[0] + refused);
        expect(g.TT_G.score.ai).toBe(start[1]);
      });
    }
  }

  it("o computador canta envido, você sobe para envido-envido e ele aceita: 4", () => {
    const g = game({ envPts: { hu: 20, ai: 27 } });
    g.run("aiCallEnvido()");
    expect(g.html["me-btns"]).toContain("humanCounter('envido2')");
    g.run("humanCounter('envido2')"); g.flush();
    expect(g.TT_G.envChain).toEqual(["envido", "envido2"]);
    expect(g.TT_G.score.ai).toBe(4);
  });

  it("envido, envido-envido e o computador sobe para real envido: vale 5, não 7", () => {
    const g = game({ envPts: { hu: 31, ai: 28 } });
    g.random = 0;
    g.run("aiCallEnvido()");
    g.run("humanCounter('envido2')"); g.flush();
    expect(g.TT_G.envChain).toEqual(["envido", "envido2", "real_envido"]);
    expect(g.TT_G.envBet).toBe(5);
    g.run("resolveEnvido(true)"); g.flush();
    expect(g.TT_G.score.hu).toBe(5);
  });

  it("a falta envido do computador mostra o valor (12 - 9 = 3) e, com você ganhando, fecha a partida na meta", () => {
    const g = game({ score: { hu: 9, ai: 2 }, envPts: { hu: 33, ai: 30 }, envChain: ["real_envido"], envBet: 3, envChal: "hu", lastEnvChal: "hu", phase: "envido_neg", turn: "ai" });
    g.random = 0;
    g.run("aiRespondEnvido()");
    expect(g.TT_G.envChain).toEqual(["real_envido", "falta_envido"]);
    expect(g.TT_G.envBet).toBe(3);
    expect(g.html["me-stakes"]).toContain("<strong>3pts</strong> em jogo");
    expect(g.html["me-stakes"]).not.toContain("Vale a partida");
    g.run("resolveEnvido(true)"); g.flush();
    expect(g.TT_G.score.hu).toBe(12);
    expect(g.ended).toBe("hu");
  });

  it("aumento fora de ordem é ignorado", () => {
    const g = game();
    g.run("humanEnvido('envido2')");
    expect(g.TT_G.envChain).toEqual([]);
    g.run("humanEnvido('real_envido')");
    g.run("TT_G.lastEnvChal='ai';TT_G.turn='hu';humanCounter('envido2')");
    expect(g.TT_G.envChain).toEqual(["real_envido"]);
    g.run("TT_G.lastEnvChal='hu';TT_G.turn='hu';humanCounter('falta_envido')"); // não é a vez de quem cantou
    expect(g.TT_G.envChain).toEqual(["real_envido"]);
  });

  // A cadeia sai do jogo de verdade: o computador canta flor, você sobe para contra flor e, na terceira, o
  // computador sobe para contra flor e o resto. Cada lado só sobe o canto do outro.
  function florChain(g: Game, chain: string[]) {
    g.run("aiCallFlor()");
    if (chain.length > 1) g.run("humanFlor('contra_flor')");
    if (chain.length > 2) { g.random = 0; g.flush(); g.random = 0.99; } else g.drop();
    expect(g.TT_G.florChain).toEqual(chain);
  }
  for (const [chain, accepted, refused] of FLOR) {
    for (const winner of ["hu", "ai"] as const) {
      it(`flor ${chain.join("+")} aceita; ${winner} vence`, () => {
        const g = game({ score: { hu: 8, ai: 5 }, hFlor: { hu: true, ai: true }, envPts: { hu: winner === "hu" ? 37 : 35, ai: winner === "ai" ? 37 : 35 } });
        florChain(g, chain);
        g.run("resolveFlor(true)");
        const before = winner === "hu" ? 8 : 5;
        expect(g.TT_G.score[winner]).toBe(accepted === WIN ? 12 : before + accepted);
      });
    }
    if (refused === null) {
      it(`flor ${chain.join("+")} não se recusa: sem Não quero no painel e resolveFlor(false) não faz nada`, () => {
        const g = game({ hFlor: { hu: true, ai: true }, envPts: { hu: 30, ai: 36 } });
        florChain(g, chain);
        expect(g.html["mf-btns"]).not.toContain("resolveFlor(false)");
        g.run("resolveFlor(false)");
        expect(g.TT_G).toMatchObject({ phase: "flor_neg", envRes: false, score: { hu: 0, ai: 0 } });
      });
      continue;
    }
    it(`flor ${chain.join("+")} recusada`, () => {
      const g = game({ hFlor: { hu: true, ai: true }, envPts: { hu: 30, ai: 36 } });
      florChain(g, chain);
      const caller = g.TT_G.florChal as "hu" | "ai";
      expect(caller).toBe(chain.length === 2 ? "hu" : "ai");
      g.run("resolveFlor(false)");
      expect(g.TT_G.score[caller]).toBe(refused);
    });
  }

  it("a cadeia da flor é mantida e a IA nunca sobe depois da contra flor e o resto", () => {
    const g = game({ score: { hu: 2, ai: 7 }, hFlor: { hu: true, ai: true }, envPts: { hu: 26, ai: 36 } });
    g.random = 0;
    g.run("humanFlor('flor')"); g.flush();
    expect(g.TT_G.florChain).toEqual(["flor", "contra_flor"]); // a IA subiu
    expect(g.html["mf-btns"]).toContain("humanFlor('contra_flor_resto')");
    expect(g.html["mf-btns"]).not.toContain("humanFlor('contra_flor')");
    g.run("humanFlor('contra_flor_resto')"); g.flush();
    expect(g.TT_G.florChain).toEqual(["flor", "contra_flor", "contra_flor_resto"]);
    expect(g.TT_G.score.ai).toBe(12); // a IA aceitou e venceu: fecha exatamente na meta
    expect(g.ended).toBe("ai");
  });

  it("flor de um lado só é de quem tem flor, mesmo com envido maior do outro lado", () => {
    const g = game({ hFlor: { hu: false, ai: true }, envPts: { hu: 33, ai: 21 } });
    g.run("aiCallFlor()");
    g.run("resolveFlor(true)");
    expect(g.TT_G.score).toEqual({ hu: 0, ai: 3 });
  });

  it("flor não volta a ser cantada nem pontua duas vezes na mesma mão", () => {
    const g = game({ hFlor: { hu: true, ai: false } });
    g.run("humanFlor('flor')"); g.flush();
    expect(g.TT_G.score.hu).toBe(3);
    g.run("humanFlor('flor')"); g.run("aiCallFlor()"); g.flush();
    expect(g.TT_G.score.hu).toBe(3);
    expect(g.TT_G.florChain).toEqual(["flor"]);
  });

  it("canto de flor fora de ordem é ignorado", () => {
    const g = game({ hFlor: { hu: true, ai: true } });
    g.run("humanFlor('contra_flor')");
    expect(g.TT_G.florChain).toEqual([]);
    g.drop();
    g.run("aiCallFlor()");
    g.run("humanFlor('flor')"); // a flor já foi cantada: só a Contra-Flor ou o Resto respondem a ela
    expect(g.TT_G.florChain).toEqual(["flor"]);
    g.run("humanFlor('contra_flor')");
    g.drop();
    g.run("humanFlor('contra_flor_resto')"); // o mesmo lado não sobe o próprio canto
    expect(g.TT_G.florChain).toEqual(["flor", "contra_flor"]);
  });
});

// P3-028-04: negociações inteiras como na mesa, sem mexer na vez nem em quem cantou por último e sem
// descartar a resposta da IA. Você aperta os botões que a tela mostra (o onclick de verdade de cada
// botão) e a IA responde pelo próprio temporizador.
function press(g: Game, box: string, call: string) {
  const html = g.html[box] ?? "";
  const clicks = [...html.matchAll(/onclick="([^"]*)"/g)].map(m => m[1]);
  const hit = clicks.find(c => c.startsWith(call));
  expect(hit, `${box} sem o botão ${call}: ${clicks.join(" | ")}`).toBeTruthy();
  g.run(hit!);
}

describe("P3-028-04: negociação completa contra o computador, alternando de verdade", () => {
  it("você canta envido pelo painel; a IA com pontos aceita: 2 para quem tem mais", () => {
    const g = game({ envPts: { hu: 20, ai: 31 } });
    g.run("openEnvidoPick()"); press(g, "mep-btns", "humanEnvido('envido')"); g.flush();
    expect(g.TT_G.envChain).toEqual(["envido"]);
    expect(g.TT_G.score).toEqual({ hu: 0, ai: 2 });
  });

  it("você canta envido; a IA sem pontos recusa: 1 para você", () => {
    const g = game({ envPts: { hu: 20, ai: 20 } });
    g.run("openEnvidoPick()"); press(g, "mep-btns", "humanEnvido('envido')"); g.flush();
    expect(g.TT_G.score).toEqual({ hu: 1, ai: 0 });
  });

  it("envido seu, real envido da IA, falta envido sua e a IA aceita: vale 6 (o que falta aos 6 da IA), você vai a 10", () => {
    const g = game({ score: { hu: 4, ai: 6 }, envPts: { hu: 33, ai: 29 } });
    g.random = 0;
    g.run("openEnvidoPick()"); press(g, "mep-btns", "humanEnvido('envido')"); g.flush();
    expect(g.TT_G).toMatchObject({ envChain: ["envido", "real_envido"], turn: "hu", lastEnvChal: "ai", envBet: 5 });
    expect(g.html["me-btns"]).not.toContain("humanCounter('envido2')");
    press(g, "me-btns", "humanCounter('falta_envido')"); g.flush();
    expect(g.TT_G.envChain).toEqual(["envido", "real_envido", "falta_envido"]);
    expect(g.TT_G.score).toEqual({ hu: 10, ai: 6 });
    expect(g.ended).toBe(null);
  });

  it("envido seu, real envido da IA e você corre: 2 para a IA (o envido já aceito)", () => {
    const g = game({ envPts: { hu: 20, ai: 29 } });
    g.random = 0;
    g.run("openEnvidoPick()"); press(g, "mep-btns", "humanEnvido('envido')"); g.flush();
    press(g, "me-btns", "resolveEnvido(false)"); g.flush();
    expect(g.TT_G.score).toEqual({ hu: 0, ai: 2 });
  });

  it("a IA canta envido, você sobe para envido-envido e ela aceita: 4", () => {
    const g = game({ envPts: { hu: 31, ai: 27 } });
    g.run("aiCallEnvido()"); press(g, "me-btns", "humanCounter('envido2')"); g.flush();
    expect(g.TT_G.envChain).toEqual(["envido", "envido2"]);
    expect(g.TT_G.score).toEqual({ hu: 4, ai: 0 });
  });

  it("envido da IA, envido-envido seu, real da IA, falta sua: a IA aceita e perde a partida", () => {
    const g = game({ score: { hu: 7, ai: 3 }, envPts: { hu: 31, ai: 29 } });
    g.random = 0;
    g.run("aiCallEnvido()"); press(g, "me-btns", "humanCounter('envido2')"); g.flush();
    expect(g.TT_G).toMatchObject({ envChain: ["envido", "envido2", "real_envido"], turn: "hu", envBet: 5 });
    press(g, "me-btns", "humanCounter('falta_envido')"); g.flush();
    expect(g.TT_G.envChain).toEqual(["envido", "envido2", "real_envido", "falta_envido"]);
    expect(g.TT_G.score).toEqual({ hu: 12, ai: 3 });
    expect(g.ended).toBe("hu");
  });

  it("envido da IA, envido-envido seu, real da IA e você corre: 4 para a IA", () => {
    const g = game({ envPts: { hu: 20, ai: 29 } });
    g.random = 0;
    g.run("aiCallEnvido()"); press(g, "me-btns", "humanCounter('envido2')"); g.flush();
    press(g, "me-btns", "resolveEnvido(false)"); g.flush();
    expect(g.TT_G.score).toEqual({ hu: 0, ai: 4 });
  });

  it("flor sua, contra flor da IA, contra flor e o resto sua: a IA aceita e a partida fecha na meta", () => {
    const g = game({ score: { hu: 2, ai: 9 }, hFlor: { hu: true, ai: true }, envPts: { hu: 37, ai: 36 } });
    g.random = 0;
    g.run("humanFlor('flor')"); g.flush();
    expect(g.TT_G).toMatchObject({ florChain: ["flor", "contra_flor"], florChal: "ai", turn: "hu", flBet: 6 });
    expect(g.html["mf-btns"]).not.toContain("humanFlor('contra_flor')");
    press(g, "mf-btns", "humanFlor('contra_flor_resto')"); g.flush();
    expect(g.TT_G.florChain).toEqual(["flor", "contra_flor", "contra_flor_resto"]);
    expect(g.TT_G.score).toEqual({ hu: 12, ai: 9 });
    expect(g.ended).toBe("hu");
  });

  it("flor da IA, contra flor sua, contra flor e o resto da IA e você não quer: 6 para a IA", () => {
    const g = game({ hFlor: { hu: true, ai: true }, envPts: { hu: 30, ai: 36 } });
    g.run("aiCallFlor()");
    g.random = 0;
    press(g, "mf-btns", "humanFlor('contra_flor')"); g.flush();
    expect(g.TT_G).toMatchObject({ florChain: ["flor", "contra_flor", "contra_flor_resto"], florChal: "ai", turn: "hu" });
    expect(g.html["mf-btns"]).not.toContain("humanFlor(");
    press(g, "mf-btns", "resolveFlor(false)"); g.flush();
    expect(g.TT_G.score).toEqual({ hu: 0, ai: 6 });
  });

  // Regra da casa de 06/12 (flor do jogo real): contra quem não tem flor, a flor vale 3 na hora, sem painel.
  it("flor da IA e você sem flor: nenhum painel, a flor é da IA (3) na hora", () => {
    const g = game({ hFlor: { hu: false, ai: true }, envPts: { hu: 33, ai: 21 } });
    g.run("aiCallFlor()");
    expect(g.html["mf-btns"]).toBeUndefined();
    expect(g.TT_G).toMatchObject({ score: { hu: 0, ai: 3 }, envRes: true, phase: "playing" });
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Regra da casa de 06/12 (flor do jogo real e cartas no fim da mão), mesma regra do motor online
// (callFlor, refuseFlor, nextFlorActions, getFlorRefusalPoints, envidoProofCards e ShowdownEntry).
// ─────────────────────────────────────────────────────────────────────────────────────────────
const c = (rank: number, suit: string, ev: number) => ({ id: `${rank}-${suit}`, rank, suit, ev, tv: 0 });
// Máquina: 7 e 6 de Copas (33) e o Ás de Espadas. Você: 5 de Ouros, 4 de Bastos e 12 de Espadas (5).
const AI_ENVIDO = [c(7, "Copas", 7), c(1, "Espadas", 1), c(6, "Copas", 6)];
const HU_SEM = [c(5, "Ouros", 5), c(4, "Bastos", 4), c(12, "Espadas", 0)];
// Flores: a da máquina 7, 6 e 5 de Ouros (38); a sua 3, 2 e 1 de Copas (26).
const AI_FLOR = [c(7, "Ouros", 7), c(6, "Ouros", 6), c(5, "Ouros", 5)];
const HU_FLOR = [c(3, "Copas", 3), c(2, "Copas", 2), c(1, "Copas", 1)];
const names = (cards: Array<{ rank: number; suit: string }>) => cards.map(k => `${k.rank} ${k.suit}`);

describe("regra da casa de 06/12: flor contra quem não tem flor vale 3 na hora", () => {
  it("a IA canta flor e você não tem: 3 para ela, sem painel e sem resposta", () => {
    const g = game({ hFlor: { hu: false, ai: true }, envPts: { hu: 31, ai: 25 } });
    g.run("aiCallFlor()");
    expect(g.html["mf-btns"]).toBeUndefined();
    expect(g.TT_G).toMatchObject({ score: { hu: 0, ai: 3 }, envRes: true, phase: "playing", florChain: ["flor"] });
    g.flush();
    expect(g.TT_G.score).toEqual({ hu: 0, ai: 3 });
    expect(g.hist.filter(h => /Flor/.test(h))).toEqual(["Bagual cantou Flor!", "Bagual ganhou a Flor! +3pts"]);
  });

  it("você canta flor e a IA não tem: 3 para você na hora, sem esperar resposta dela", () => {
    const g = game({ hFlor: { hu: true, ai: false }, envPts: { hu: 26, ai: 33 } });
    g.run("humanFlor('flor')");
    expect(g.TT_G).toMatchObject({ score: { hu: 3, ai: 0 }, envRes: true, phase: "playing" });
    g.flush();
    expect(g.TT_G.score).toEqual({ hu: 3, ai: 0 });
    expect(g.hist.filter(h => /Flor/.test(h))).toEqual(["Você cantou Flor!", "Você ganhou a Flor! +3pts"]);
  });

  it("você canta envido e a IA tem flor: o envido cai e a flor dela vale 3 na hora", () => {
    const g = game({ hFlor: { hu: false, ai: true }, envPts: { hu: 31, ai: 25 } });
    g.run("humanEnvido('envido')");
    expect(g.html["mf-btns"]).toBeUndefined();
    expect(g.TT_G).toMatchObject({ score: { hu: 0, ai: 3 }, envChain: [], envRes: true, phase: "playing" });
    expect(g.hist).toEqual(["Você cantou Envido! Bagual tem flor: o envido caiu.", "Bagual cantou Flor!", "Bagual ganhou a Flor! +3pts"]);
  });

  it("a IA canta envido e você tem flor: o envido cai e a sua flor vale 3 na hora", () => {
    const g = game({ hFlor: { hu: true, ai: false }, envPts: { hu: 26, ai: 27 } });
    g.run("aiCallEnvido()");
    expect(g.TT_G).toMatchObject({ score: { hu: 3, ai: 0 }, envChain: [], envRes: true, phase: "playing" });
    expect(g.hist).toEqual(["Bagual cantou envido! Você tem flor: o envido caiu.", "Você cantou Flor!", "Você ganhou a Flor! +3pts"]);
  });

  it("envido na resposta ao Truco da IA, e a IA tem flor: 3 para ela e a pergunta do Truco volta para você", () => {
    const g = game({ phase: "truco_neg", truChal: "ai", turn: "hu", _trucoAnswered: false, hFlor: { hu: false, ai: true }, envPts: { hu: 31, ai: 25 } });
    g.run("humanEnvido('envido')");
    expect(g.TT_G).toMatchObject({ score: { hu: 0, ai: 3 }, envRes: true, phase: "truco_neg", turn: "hu", trucoPendEnv: true });
  });
});

describe("regra da casa de 06/12: flor dos dois lados (Quero, Contra-Flor ou Resto; nada de Não quero à flor)", () => {
  it("a IA canta flor: o painel tem Quero, Contra-Flor e Contra-Flor e o Resto, e nenhum Não quero", () => {
    const g = game({ hFlor: { hu: true, ai: true }, envPts: { hu: 30, ai: 36 } });
    g.run("aiCallFlor()");
    const btns = g.html["mf-btns"];
    expect(btns).toContain("resolveFlor(true)");
    expect(btns).toContain("humanFlor('contra_flor')");
    expect(btns).toContain("humanFlor('contra_flor_resto')");
    expect(btns).not.toContain("resolveFlor(false)");
    expect(g.html["mf-stakes"]).not.toContain("Recusar");
    // Recusado = o valor de antes do aumento: a flor, 3, para a Contra-Flor e para o Resto direto.
    expect(btns.match(/recusado = (\d+)pts/g)).toEqual(["recusado = 3pts", "recusado = 3pts"]);
    g.run("resolveFlor(false)"); // nem por fora da tela
    expect(g.TT_G).toMatchObject({ phase: "flor_neg", envRes: false, score: { hu: 0, ai: 0 } });
  });

  it("você canta flor e a IA tem flor fraca: ela não recusa, aceita", () => {
    const g = game({ hFlor: { hu: true, ai: true }, envPts: { hu: 33, ai: 21 } });
    g.random = 0;
    g.run("humanFlor('flor')"); g.flush();
    expect(g.TT_G.florChain).toEqual(["flor"]);
    expect(g.TT_G.score).toEqual({ hu: 3, ai: 0 });
    expect(g.hist.some(h => /não-querida/.test(h))).toBe(false);
  });

  it("Resto direto da flor: a IA canta flor, você vai ao Resto e ela aceita: a partida é de quem tem mais", () => {
    const g = game({ score: { hu: 4, ai: 7 }, hFlor: { hu: true, ai: true }, envPts: { hu: 37, ai: 30 } });
    g.run("aiCallFlor()");
    press(g, "mf-btns", "humanFlor('contra_flor_resto')");
    expect(g.TT_G).toMatchObject({ florChain: ["flor", "contra_flor_resto"], florChal: "hu", flBet: -1 });
    g.flush();
    expect(g.TT_G.score).toEqual({ hu: 12, ai: 7 });
    expect(g.ended).toBe("hu");
  });

  it("Resto direto da flor recusado: 3 para quem foi ao Resto (a flor de antes)", () => {
    // Você canta flor; a IA, com 38, vai direto ao Resto; você não quer.
    const g = game({ hFlor: { hu: true, ai: true }, envPts: { hu: 26, ai: 38 } });
    g.random = 0;
    g.run("humanFlor('flor')"); g.flush();
    expect(g.TT_G).toMatchObject({ florChain: ["flor", "contra_flor_resto"], florChal: "ai", turn: "hu" });
    expect(g.html["mf-btns"]).not.toContain("humanFlor(");
    expect(g.html["mf-btns"]).toContain("Não quero (−3pts)");
    press(g, "mf-btns", "resolveFlor(false)"); g.flush();
    expect(g.TT_G.score).toEqual({ hu: 0, ai: 3 });
  });

  it("Contra-Flor recusada: 3 para quem cantou a Contra-Flor", () => {
    // Você canta flor; a IA, com 36, sobe para a Contra-Flor; você não quer.
    const g = game({ hFlor: { hu: true, ai: true }, envPts: { hu: 26, ai: 36 } });
    g.random = 0;
    g.run("humanFlor('flor')"); g.flush();
    expect(g.TT_G).toMatchObject({ florChain: ["flor", "contra_flor"], florChal: "ai", turn: "hu", flBet: 6 });
    expect(g.html["mf-stakes"]).toContain("Recusar = 3pts");
    // Só resta o Resto para subir, e recusá-lo custaria 6 (a Contra-Flor de antes).
    expect(g.html["mf-btns"]).toContain("recusado = 6pts");
    press(g, "mf-btns", "resolveFlor(false)"); g.flush();
    expect(g.TT_G.score).toEqual({ hu: 0, ai: 3 });
  });
});

describe("regra da casa de 06/12: cartas no fim da mão (só quem prova pontos, e só quando a mão acaba)", () => {
  it("envido aceito: só o vencedor guarda as cartas dos pontos (as 2 do mesmo naipe)", () => {
    const g = game({ aiHand: AI_ENVIDO, pHand: HU_SEM, envPts: { hu: 5, ai: 33 } });
    g.run("humanEnvido('envido')"); g.flush();
    expect(g.TT_G.score).toEqual({ hu: 0, ai: 2 });
    expect(g.TT_G.showdown).toHaveLength(1);
    expect(g.TT_G.showdown[0]).toMatchObject({ who: "ai", kind: "envido", points: 33 });
    expect(names(g.TT_G.showdown[0].cards)).toEqual(["7 Copas", "6 Copas"]);
  });

  it("envido aceito que você ganha: só as suas cartas; sem par de naipe, a carta mais alta", () => {
    const g = game({ aiHand: [c(4, "Ouros", 4), c(2, "Bastos", 2), c(10, "Copas", 0)], pHand: HU_SEM, envPts: { hu: 5, ai: 4 } });
    g.run("aiCallEnvido()"); // a IA não cantaria com 4, mas o teste força o canto: o envido vale do mesmo jeito
    press(g, "me-btns", "resolveEnvido(true)"); g.flush();
    expect(g.TT_G.showdown).toHaveLength(1);
    expect(g.TT_G.showdown[0]).toMatchObject({ who: "hu", kind: "envido", points: 5 });
    expect(names(g.TT_G.showdown[0].cards)).toEqual(["5 Ouros"]);
  });

  it("envido recusado: ninguém mostra", () => {
    const g = game({ aiHand: AI_ENVIDO, pHand: HU_SEM, envPts: { hu: 5, ai: 20 } });
    g.run("humanEnvido('envido')"); g.flush();
    expect(g.TT_G.score).toEqual({ hu: 1, ai: 0 });
    expect(g.TT_G.showdown ?? []).toEqual([]);
  });

  it("flor dos dois lados aceita: os dois mostram as 3 cartas", () => {
    const g = game({ aiHand: AI_FLOR, pHand: HU_FLOR, hFlor: { hu: true, ai: true }, envPts: { hu: 26, ai: 38 } });
    g.run("aiCallFlor()"); press(g, "mf-btns", "resolveFlor(true)");
    expect(g.TT_G.score).toEqual({ hu: 0, ai: 3 });
    expect(g.TT_G.showdown.map((e: any) => [e.who, e.kind, e.points, names(e.cards)])).toEqual([
      ["hu", "flor", 26, ["3 Copas", "2 Copas", "1 Copas"]],
      ["ai", "flor", 38, ["7 Ouros", "6 Ouros", "5 Ouros"]],
    ]);
  });

  it("flor que vale direto: só quem tem flor mostra, mesmo depois de jogar a 1ª carta", () => {
    // A IA (mão) já jogou a 1ª carta quando você canta flor. Ela não tem flor: só você mostra, as 3.
    const g = game({ aiHand: AI_ENVIDO.slice(1), table: [{ card: AI_ENVIDO[0], player: "ai" }], pHand: HU_FLOR,
      hFlor: { hu: true, ai: false }, envPts: { hu: 26, ai: 33 } });
    g.run("humanFlor('flor')");
    expect(g.TT_G.showdown.map((e: any) => [e.who, e.kind, names(e.cards)])).toEqual([["hu", "flor", ["3 Copas", "2 Copas", "1 Copas"]]]);
  });

  it("a carta já jogada na mesa entra nas cartas que provam os pontos", () => {
    const g = game({ aiHand: AI_FLOR.slice(1), table: [{ card: AI_FLOR[0], player: "ai" }], pHand: HU_SEM,
      hFlor: { hu: false, ai: true }, envPts: { hu: 5, ai: 38 } });
    g.run("humanEnvido('envido')"); // a IA tem flor: a flor dela vale 3 na hora
    expect(g.TT_G.showdown.map((e: any) => [e.who, names(e.cards)])).toEqual([["ai", ["6 Ouros", "5 Ouros", "7 Ouros"]]]);
  });

  it("flor recusada (Contra-Flor ou Resto não querido): ninguém mostra", () => {
    const g = game({ aiHand: AI_FLOR, pHand: HU_FLOR, hFlor: { hu: true, ai: true }, envPts: { hu: 26, ai: 38 } });
    g.random = 0;
    g.run("humanFlor('flor')"); g.flush();
    press(g, "mf-btns", "resolveFlor(false)"); g.flush();
    expect(g.TT_G.score).toEqual({ hu: 0, ai: 3 });
    expect(g.TT_G.showdown ?? []).toEqual([]);
  });

  it("durante a mão nada aparece: nem pontos da IA (?) nem cartas; no fim da mão, as cartas, uma vez", () => {
    const g = game({ aiHand: AI_ENVIDO, pHand: HU_SEM, envPts: { hu: 5, ai: 33 } });
    g.run("humanEnvido('envido')"); g.flush();
    expect(g.html["pr-ai"]).toBe("?");
    expect(g.hist.some(h => /mostrou|Copas/.test(h))).toBe(false);
    // A mão acaba (você corre): agora a IA mostra o envido que ganhou.
    g.run("TT_G.phase='playing';TT_G.turn='hu';humanFold()");
    expect(g.TT_G.score).toEqual({ hu: 0, ai: 3 });
    expect(g.hist.filter(h => /mostrou/.test(h))).toEqual(["Bagual mostrou o envido (33): 7 de Copas, 6 de Copas"]);
    g.run("cpuShowdownReveal()"); // de novo (fim da partida logo depois): não repete
    expect(g.hist.filter(h => /mostrou/.test(h))).toHaveLength(1);
  });

  it("as cartas só são reveladas onde a mão acaba (mão decidida, correr, Truco recusado) e no fim da partida", () => {
    const callers = [...runtime.matchAll(/(?<!function )cpuShowdownReveal\(\)/g)].map(m => {
      const before = runtime.slice(0, m.index);
      return before.slice(before.lastIndexOf("\nfunction ") + 10).split("(")[0];
    });
    expect(callers.sort()).toEqual(
      ["aiRespondTruco", "checkRound", "endGame", "humanFold", "refuseTruco"],
    );
    // A distribuição zera as cartas guardadas da mão anterior.
    expect(fn("deal")).toContain("showdown:[]");
  });
});

describe("regra da casa: a IA decide só com o que é dela", () => {
  it("as decisões da IA não leem seus pontos, sua flor nem suas cartas", () => {
    for (const name of ["aiTurn", "pickCard", "aiRespondTruco", "aiRespondEnvido", "aiRespondFlor", "aiAdaptiveAggression", "aiCallTruco"]) {
      expect(fn(name), name).not.toMatch(/envPts\.hu|envPts\[|hFlor\.hu|pHand|huHand/);
    }
  });
});

describe("regra da casa de 06/12: o quadro das cartas na mesa", () => {
  // Um DOM mínimo: o bastante para o quadro (criar, inserir depois da faixa do canto, classes e dataset).
  type El = { id: string; className: string; textContent: string; children: El[]; parentNode: El | null; dataset: Record<string, string>;
    attrs: Record<string, string>; hidden: boolean; classList: { add(c: string): void; remove(c: string): void };
    appendChild(e: El): El; insertBefore(e: El, ref: El | null): El; setAttribute(k: string, v: string): void; innerHTML: string;
    readonly nextSibling: El | null };
  function el(id = ""): El {
    const e: El = {
      id, className: "", textContent: "", children: [], parentNode: null, dataset: {}, attrs: {}, hidden: false,
      classList: { add: c => { if (c === "hidden") e.hidden = true; }, remove: c => { if (c === "hidden") e.hidden = false; } },
      appendChild: k => { k.parentNode = e; e.children.push(k); return k; },
      insertBefore: (k, ref) => { k.parentNode = e; const i = ref ? e.children.indexOf(ref) : -1; if (i < 0) e.children.push(k); else e.children.splice(i, 0, k); return k; },
      setAttribute: (k, v) => { e.attrs[k] = v; },
      set innerHTML(_v: string) { e.children = []; }, get innerHTML() { return ""; },
      get nextSibling() { const p = e.parentNode; return p ? p.children[p.children.indexOf(e) + 1] ?? null : null; },
    };
    return e;
  }
  const text = (e: El): string => [e.textContent, ...e.children.map(text)].filter(Boolean).join(" ");

  function mesa() {
    const felt = el("felt");
    const call = felt.appendChild(el("g2-call"));
    const play = felt.appendChild(el("g2-play"));
    const byId = (id: string): El | null => {
      const find = (e: El): El | null => (e.id === id ? e : e.children.map(find).find(Boolean) ?? null);
      return find(felt);
    };
    const hist: string[] = [];
    const ctx: Record<string, unknown> = {
      document: { getElementById: byId, createElement: () => el() },
      addHist: (m: string) => hist.push(m), aiName: () => "Bagual", aiNameHtml: () => "Bagual",
      renderReadableCard: (d: El, card: { rank: number; suit: string }) => { d.textContent = `${card.rank} ${card.suit}`; },
    };
    vm.createContext(ctx);
    vm.runInContext(`${["cpuCardName", "cpuShowdownReveal", "cpuShowdownSync"].map(fn).join("\n")}\nvar TT_G={};`, ctx);
    return { felt, call, play, byId, hist, run: (code: string) => vm.runInContext(code, ctx) };
  }

  it("aparece depois da faixa do canto, com quem mostrou, o que, os pontos e as cartas; some duas mãos depois", () => {
    const m = mesa();
    m.run(`TT_G={handNo:4,showdown:[{who:'ai',kind:'envido',points:33,cards:${JSON.stringify(AI_ENVIDO.filter(k => k.suit === "Copas"))}}]}`);
    m.run("cpuShowdownReveal()");
    const box = m.byId("g2-show")!;
    expect(m.felt.children.map(k => k.id)).toEqual(["g2-call", "g2-show", "g2-play"]);
    expect(box.hidden).toBe(false);
    expect(box.attrs).toMatchObject({ role: "status", "aria-live": "polite" });
    expect(text(box)).toBe("Cartas mostradas · mão 4 Bagual · Envido 33 7 Copas 6 Copas");
    expect(m.hist).toEqual(["Bagual mostrou o envido (33): 7 de Copas, 6 de Copas"]);
    // Na mão seguinte o quadro continua; na outra (ou numa partida nova) sai da mesa.
    m.run("TT_G={handNo:5,showdown:[]};cpuShowdownSync()");
    expect(box.hidden).toBe(false);
    m.run("TT_G={handNo:6,showdown:[]};cpuShowdownSync()");
    expect(box.hidden).toBe(true);
  });

  it("sem cartas guardadas (envido ou flor recusados, ou nada cantado), nada aparece", () => {
    const m = mesa();
    m.run("TT_G={handNo:2,showdown:[]};cpuShowdownReveal()");
    expect(m.byId("g2-show")).toBeNull();
    expect(m.hist).toEqual([]);
  });
});

// Codex P2 (07/12): com o atalho de teclado, Esc diante da flor sozinha não pode fechar o painel, porque
// a flor não se recusa e o painel é o único jeito de responder.
describe("teclado na flor contra o computador", () => {
  const start = runtime.indexOf("document.addEventListener('keydown',e=>{");
  const end = runtime.indexOf("\nfunction toggleKbdHint", start);
  function keys(g: Game): (key: string) => void {
    expect(start).toBeGreaterThan(-1);
    g.run(`var __kbd=[];var CFG={kbd:true};document.addEventListener=(t,f)=>__kbd.push(f);document.activeElement={tagName:'BODY'};document.querySelector=()=>({id:'game'});`);
    g.run(runtime.slice(start, end));
    return key => { g.run(`__kbd[0]({key:${JSON.stringify(key)}})`); };
  }

  it("Esc na flor sozinha do computador deixa a negociação e o painel abertos", () => {
    const g = game({ hFlor: { hu: true, ai: true }, envPts: { hu: 30, ai: 36 } });
    const press = keys(g);
    g.run("aiCallFlor()"); g.drop();
    expect(g.TT_G.florChain).toEqual(["flor"]);
    g.closed.length = 0;
    press("Escape");
    expect(g.TT_G).toMatchObject({ phase: "flor_neg", envRes: false, score: { hu: 0, ai: 0 } });
    expect(g.closed).not.toContain("m-flor");
    press("Enter"); // e o painel segue respondendo
    expect(g.TT_G.envRes).toBe(true);
    expect(g.closed).toContain("m-flor");
  });

  it("Esc na Contra-Flor recusa e fecha o painel", () => {
    const g = game({ hFlor: { hu: true, ai: true }, envPts: { hu: 30, ai: 36 } });
    const press = keys(g);
    g.run("aiCallFlor()"); g.run("humanFlor('contra_flor')"); g.random = 0; g.flush(); g.random = 0.99;
    expect(g.TT_G.florChain).toEqual(["flor", "contra_flor", "contra_flor_resto"]);
    g.closed.length = 0;
    press("Escape");
    expect(g.TT_G.envRes).toBe(true);
    expect(g.closed).toContain("m-flor");
  });
});

// P2-028-R6-01 (rodada 7): o atalho E segue a mesma regra do botão (a própria flor tira o Envido) antes de qualquer
// efeito, e fechar o painel sem cantar devolve o relógio de onde parou.
describe("atalho E e o relógio da jogada contra o computador", () => {
  const start = runtime.indexOf("document.addEventListener('keydown',e=>{");
  const end = runtime.indexOf("\nfunction toggleKbdHint", start);
  function setup(over: Record<string, unknown>) {
    const g = game(over);
    g.run(`var __log=[];var __kbd=[];var CFG={kbd:true};document.addEventListener=(t,f)=>__kbd.push(f);
      document.activeElement={tagName:'BODY'};document.querySelector=()=>({id:'game'});
      stopTimer=()=>__log.push('stop');openModal=id=>__log.push('open:'+id);closeModal=id=>__log.push('close:'+id);
      var timerSec=12,timerInt=null,timerMax=30;updateTimer=()=>{};var autoPlay=()=>{};
      startTimer=()=>{timerSec=timerMax;__log.push('start');};setInterval=()=>{__log.push('run:'+timerSec);return 1;};clearInterval=()=>{};`);
    g.run(`${fn("runTimer")}\n${fn("resumeTimer")}\n${fn("cancelEnvidoPick")}`);
    g.run(runtime.slice(start, end));
    const log = () => g.run("__log.slice()") as string[];
    const press = (key: string) => { g.run(`__kbd[0]({key:${JSON.stringify(key)}})`); };
    return { g, log, press };
  }

  it("com a própria flor, E não abre o painel nem para o relógio", () => {
    const { g, log, press } = setup({ hFlor: { hu: true, ai: false } });
    press("e");
    expect(log()).toEqual([]);
    expect(g.TT_G).toMatchObject({ phase: "playing", envChain: [], envRes: false });
  });

  it("sem flor, E abre o painel; Cancelar fecha e o relógio volta de onde parou (12 s), sem recomeçar", () => {
    const { g, log, press } = setup({});
    press("e");
    expect(log()).toEqual(["stop", "open:m-env-pick"]);
    g.run("cancelEnvidoPick()");
    expect(log()).toEqual(["stop", "open:m-env-pick", "close:m-env-pick", "run:12"]);
    expect(g.TT_G).toMatchObject({ phase: "playing", envChain: [], envRes: false });
  });

  it("depois da 1ª rodada ou da própria 1ª carta, E não abre o painel", () => {
    for (const over of [{ rw: ["hu"] }, { pfirst: { hu: true, ai: false } }, { envRes: true }]) {
      const { log, press } = setup(over);
      press("E");
      expect(log()).toEqual([]);
    }
  });
});

describe("falta envido contra o computador: vale o que falta ao placar mais alto (Will, 13/12)", () => {
  // P3-055-03: metas 12 e 15 (a variante de 15 pontos é a dos exemplos do Will). Quem lidera ganha, quem está atrás
  // ganha, empate, placar inicial e o limite de 1 ponto. O valor anunciado no painel é o mesmo que entra no placar.
  type Case = [label: string, hu: number, ai: number];
  const cases = (target: number): Case[] => [
    ["exemplo do Will, você lidera", 8, 7], ["exemplo do Will, a IA lidera", 7, 8],
    ["exemplo do Will, você lidera por 5", 10, 5], ["exemplo do Will, a IA lidera por 5", 5, 10],
    ["empate", 6, 6], ["placar inicial", 0, 0],
    ["limite de 1 ponto, você lidera", target - 1, target - 2], ["limite de 1 ponto, a IA lidera", target - 2, target - 1],
    ["limite de 1 ponto, empate", target - 1, target - 1],
  ];
  for (const target of [12, 15]) {
    for (const [label, hu, ai] of cases(target)) {
      const value = target - Math.max(hu, ai);
      for (const winner of ["hu", "ai"] as const) {
        it(`meta ${target}, ${label} (${hu}x${ai}): vale ${value}; ${winner} ganha`, () => {
          const g = game({ target, score: { hu, ai }, envPts: { hu: winner === "hu" ? 31 : 20, ai: winner === "ai" ? 31 : 20 } });
          g.run("humanEnvido('falta_envido')");
          expect(g.TT_G.envBet).toBe(value);
          expect(g.html["me-stakes"]).toContain(`<strong>${value}pts</strong> em jogo`);
          g.drop();
          g.run("resolveEnvido(true)"); g.flush();
          const before = winner === "hu" ? hu : ai;
          const loser = winner === "hu" ? "ai" : "hu";
          expect(g.TT_G.score[winner]).toBe(before + value);
          expect(g.TT_G.score[loser]).toBe(winner === "hu" ? ai : hu);
          if (before + value >= target) {
            expect(g.ended).toBe(winner);
          } else {
            // Quem estava atrás ganhou e a partida segue: sem fim, de volta ao jogo, envido resolvido.
            expect(g.ended).toBeNull();
            expect(g.TT_G.phase).toBe("playing");
            expect(g.TT_G.envRes).toBe(true);
          }
        });
      }
    }

    it(`meta ${target}: a Falta da IA (Real Envido seu, Falta dela) mostra ${target - 9} com 9x2 e o aceite concede o mesmo`, () => {
      const g = game({ target, score: { hu: 9, ai: 2 }, envPts: { hu: 33, ai: 30 }, envChain: ["real_envido"], envBet: 3, envChal: "hu", lastEnvChal: "hu", phase: "envido_neg", turn: "ai" });
      g.random = 0;
      g.run("aiRespondEnvido()");
      expect(g.TT_G.envChain).toEqual(["real_envido", "falta_envido"]);
      expect(g.html["me-stakes"]).toContain(`<strong>${target - 9}pts</strong> em jogo`);
      g.run("resolveEnvido(true)"); g.flush();
      expect(g.TT_G.score).toEqual({ hu: target, ai: 2 });
      expect(g.ended).toBe("hu");
    });
  }
});

describe("P2-055-01: Falta Envido pendente salva no aparelho pela versão anterior", () => {
  // A versão anterior guardava envBet = -1 ("vale a partida") na Falta pendente. Ao retomar a partida salva
  // (checkSavedGame), o valor passa a ser o do placar salvo, o mesmo que o aceite concede.
  function restore(saved: Record<string, unknown>) {
    const store: Record<string, string> = { truco_save: JSON.stringify({ G: saved, ts: Date.now() }) };
    const noop = () => {};
    const node = () => ({ textContent: "", innerHTML: "", style: {}, classList: { add() {}, remove() {} } });
    const ctx: Record<string, unknown> = {
      localStorage: { getItem: (k: string) => store[k] ?? null, setItem: (k: string, v: string) => { store[k] = v; }, removeItem: (k: string) => { delete store[k]; } },
      confirm: () => true, CHARS: [], charAvatarHTML: () => "", document: { getElementById: node },
      show: noop, renderAll: noop, updateManoIndicator: noop, setPh: noop, startTimer: noop, checkRound: noop, guardedTimeout: noop,
      aiTurn: noop, aiDelay: (n: number) => n, aiName: () => "Bagual",
    };
    vm.createContext(ctx);
    vm.runInContext(`${fn("cpuFaltaEnvidoValue")}\n${fn("clearGameSave")}\n${fn("checkSavedGame")}\nvar TT_G={};`, ctx);
    expect(vm.runInContext("checkSavedGame()", ctx)).toBe(true);
    return vm.runInContext("TT_G", ctx) as Record<string, any>;
  }
  const base = { char: { id: "x", name: "Bagual", loc: "", style: "" }, phase: "envido_neg", turn: "hu", table: [], envRes: false };

  for (const [target, hu, ai, value] of [[12, 8, 7, 4], [15, 8, 7, 7], [15, 10, 5, 5], [15, 5, 10, 5]] as const) {
    it(`meta ${target}, ${hu}x${ai}: a Falta salva com -1 volta valendo ${value}`, () => {
      const g = restore({ ...base, target, score: { hu, ai }, envChain: ["envido", "falta_envido"], envBet: -1 });
      expect(g.envBet).toBe(value);
    });
  }

  it("sem Falta na cadeia, ou com o envido já resolvido, o valor salvo fica como está", () => {
    expect(restore({ ...base, target: 15, score: { hu: 8, ai: 7 }, envChain: ["envido", "real_envido"], envBet: 5 }).envBet).toBe(5);
    expect(restore({ ...base, target: 15, score: { hu: 8, ai: 7 }, envChain: ["falta_envido"], envBet: 7, envRes: true }).envBet).toBe(7);
  });
});
