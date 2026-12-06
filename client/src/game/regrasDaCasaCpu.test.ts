// Regras da casa no jogo contra o computador (runtime clássico em client/public/game-runtime.js).
// Roda as funções de verdade do runtime (canto, aumento, resposta da IA e resolução), com a tela de mentira,
// e confere a pontuação: envido 2; envido-envido 4; real envido direto 3; real depois de envido 5; falta envido
// ganha a partida. Flor 3; contra flor 6; contra flor e o resto ganha a partida; flor de um lado só é de quem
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
  "cpuEnvidoBet", "cpuNextEnvido", "cpuFlorBet", "cpuNextFlor", "cpuBetText", "envRefusePts", "florRefusePts",
  "openEnvidoPick", "humanEnvido", "humanCounter", "humanFlor", "showEnvidoReceived", "showEnvidoChallenge",
  "showFlorChallenge", "resolveEnvido", "resolveFlor", "afterEnvido", "aiCallEnvido", "aiRespondEnvido",
  "aiCallFlor", "aiRespondFlor", "guardedTimeout", "markAction", "stepPending", "trucoAnswerOpen",
];
const canto = /const CPU_CANTO=\{[^}]*\};/.exec(runtime)?.[0] ?? "";

type Game = {
  TT_G: Record<string, any>; random: number; ended: string | null; html: Record<string, string>;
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
  const g: Game = { TT_G: {}, random: 0.99, ended: null, html, run: () => undefined, flush: () => {}, drop: () => {} };
  const noop = () => {};
  const ctx: Record<string, unknown> = {
    document: { getElementById: node },
    SFX: new Proxy({}, { get: () => noop }),
    TT_P: { advStats: null }, _coachMode: false, CFG: {},
    trackStat: noop, addHist: noop, toast: noop, renderScores: noop, renderAll: noop, renderSideBtns: noop,
    setPh: noop, startTimer: noop, stopTimer: noop, aiTurn: noop, deal: noop, bubbleSay: noop, slang: () => "",
    aiName: () => "Bagual", aiNameHtml: () => "Bagual", escapeRoomText: (t: string) => t, closeModal: noop,
    openModal: noop, showTrucoModal: noop, aiRespondTruco: noop, aiDelay: (n: number) => n, showCoachTip: noop,
    endGame: (w: string) => { g.ended = w; },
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

const WIN = "WIN" as const;
const ENVIDO: Array<[string[], number | typeof WIN, number]> = [
  [["envido"], 2, 1], [["envido", "envido2"], 4, 2], [["real_envido"], 3, 1], [["envido", "real_envido"], 5, 2],
  [["envido", "envido2", "real_envido"], 5, 4], [["falta_envido"], WIN, 1], [["envido", "falta_envido"], WIN, 2],
  [["envido", "envido2", "falta_envido"], WIN, 4], [["real_envido", "falta_envido"], WIN, 3],
  [["envido", "real_envido", "falta_envido"], WIN, 5], [["envido", "envido2", "real_envido", "falta_envido"], WIN, 5],
];
const FLOR: Array<[string[], number | typeof WIN, number]> = [
  [["flor"], 3, 3], [["flor", "contra_flor"], 6, 3], [["flor", "contra_flor", "contra_flor_resto"], WIN, 6],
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
          expect(g.TT_G.score[winner]).toBe(accepted === WIN ? 12 : before + accepted);
          if (accepted === WIN) expect(g.ended).toBe(winner);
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

  it("a falta envido do computador aparece como 'Vale a partida' e fecha a partida exatamente na meta", () => {
    const g = game({ score: { hu: 9, ai: 2 }, envPts: { hu: 33, ai: 30 }, envChain: ["real_envido"], envBet: 3, envChal: "hu", lastEnvChal: "hu", phase: "envido_neg", turn: "ai" });
    g.random = 0;
    g.run("aiRespondEnvido()");
    expect(g.TT_G.envChain).toEqual(["real_envido", "falta_envido"]);
    expect(g.html["me-stakes"]).toContain("Vale a partida");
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
    g.run("humanFlor('contra_flor_resto')");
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

  it("envido seu, real envido da IA, falta envido sua e a IA aceita: a partida fecha na meta", () => {
    const g = game({ score: { hu: 4, ai: 6 }, envPts: { hu: 33, ai: 29 } });
    g.random = 0;
    g.run("openEnvidoPick()"); press(g, "mep-btns", "humanEnvido('envido')"); g.flush();
    expect(g.TT_G).toMatchObject({ envChain: ["envido", "real_envido"], turn: "hu", lastEnvChal: "ai", envBet: 5 });
    expect(g.html["me-btns"]).not.toContain("humanCounter('envido2')");
    press(g, "me-btns", "humanCounter('falta_envido')"); g.flush();
    expect(g.TT_G.envChain).toEqual(["envido", "real_envido", "falta_envido"]);
    expect(g.TT_G.score.hu).toBe(12);
    expect(g.ended).toBe("hu");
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

  it("flor da IA e você sem flor: nenhum aumento no painel e a flor é da IA (3)", () => {
    const g = game({ hFlor: { hu: false, ai: true }, envPts: { hu: 33, ai: 21 } });
    g.run("aiCallFlor()");
    expect(g.html["mf-btns"]).not.toContain("humanFlor(");
    press(g, "mf-btns", "resolveFlor(true)"); g.flush();
    expect(g.TT_G.score).toEqual({ hu: 0, ai: 3 });
  });
});
