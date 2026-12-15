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
  "openEnvidoPick", "humanEnvido", "canHumanEnvido", "humanCounter", "humanFlor", "canHumanOpenFlor", "canHumanAnswerEnvidoWithFlor", "showEnvidoReceived", "showEnvidoChallenge",
  "showFlorChallenge", "resolveEnvido", "resolveFlor", "afterEnvido", "aiCallEnvido", "aiRespondEnvido",
  "aiCallFlor", "aiRespondFlor", "guardedTimeout", "markAction", "stepPending", "foldBlocked", "dealing", "trucoAnswerOpen",
  // Regra da casa de 06/12 (cartas no fim da mão): as cartas que provam os pontos e a revelação no fim da mão.
  "cpuFullHand", "cpuProofCards", "cpuShowdownEntry", "cpuCardName", "cpuShowdownReveal", "humanFold", "machineFoldPoints",
  // P3-51-02: a limpeza do painel dos pontos do Envido e a partida nova (startGame), que a chama.
  "clearPtsReveal", "startGame",
  // PR #62: startGame marca a conta e a identidade da partida (partida salva).
  "cpuSaveUser", "cpuSaveNewId",
];
const canto = /const CPU_CANTO=\{[^}]*\};/.exec(runtime)?.[0] ?? "";

type Game = {
  TT_G: Record<string, any>; random: number; ended: string | null; html: Record<string, string>; hist: string[]; closed: string[];
  run: (code: string) => unknown; flush: () => void; drop: () => void; step: () => void;
  /** O elemento está visível (sem a classe hidden). O painel dos pontos começa escondido, como na página. */
  visible: (id: string) => boolean;
  /** O elemento tem a classe. */
  has: (id: string, cls: string) => boolean;
  /** Os atrasos (ms) pedidos a cada setTimeout, na ordem em que foram agendados. */
  delays: number[];
};

function game(over: Record<string, unknown> = {}): Game {
  const timers: Array<() => void> = [];
  const html: Record<string, string> = {};
  // Classes e data-* de cada elemento guardadas por id (cada getElementById devolve o mesmo estado).
  const classes: Record<string, Set<string>> = { "pts-reveal": new Set(["hidden"]) };
  const data: Record<string, Record<string, string>> = {};
  const node = (id: string) => ({
    style: {}, dataset: (data[id] ??= {}), remove() {},
    classList: {
      add(c: string) { (classes[id] ??= new Set()).add(c); },
      remove(c: string) { (classes[id] ??= new Set()).delete(c); },
      contains(c: string) { return Boolean(classes[id]?.has(c)); },
    },
    set textContent(v: string) { html[id] = String(v); }, get textContent() { return html[id] ?? ""; },
    set innerHTML(v: string) { html[id] = String(v); }, get innerHTML() { return html[id] ?? ""; },
  });
  const g: Game = { TT_G: {}, random: 0.99, ended: null, html, hist: [], closed: [], run: () => undefined, flush: () => {}, drop: () => {}, step: () => {},
    visible: id => !classes[id]?.has("hidden"), has: (id, cls) => Boolean(classes[id]?.has(cls)), delays: [] };
  const noop = () => {};
  const ctx: Record<string, unknown> = {
    document: { getElementById: node },
    SFX: new Proxy({}, { get: () => noop }),
    TT_P: { advStats: null }, TT_TP: { 1: 1, 2: 2, 3: 3, 4: 4 }, _coachMode: false, CFG: {},
    // A partida salva (markAction apaga e agenda a gravação) tem testes próprios em salvarPartida.test.ts.
    // Rodada 4 (P2-062-R3-01): cpuSaveDrop diz se a gravação anterior deixou de valer; aqui não há gravação (true).
    cpuSaveDrop: () => true, cpuSaveSchedule: noop, cpuSaveHalt: noop, cpuSaveOwnerStill: () => true,
    // Rodada 3: a partida nova pede a trava da conta (cpuSaveClaim); aqui não há gravação.
    cpuSaveClaim: noop, cpuSaveRelease: noop,
    trackStat: noop, addHist: (msg: string) => { g.hist.push(String(msg)); }, toast: noop, renderScores: noop, renderAll: noop, renderSideBtns: noop,
    setPh: noop, startTimer: noop, stopTimer: noop, aiTurn: noop, deal: noop, bubbleSay: noop, slang: () => "",
    aiName: () => "Bagual", aiNameHtml: () => "Bagual", escapeRoomText: (t: string) => t, closeModal: (id: string) => { g.closed.push(String(id)); },
    openModal: noop, showTrucoModal: noop, aiRespondTruco: noop, aiDelay: (n: number) => n, showCoachTip: noop,
    endGame: (w: string) => { g.ended = w; }, confirm: () => true, playMachineFoldReveal: () => 1200, fxDealCancel: noop,
    setTimeout: (f: () => void, ms?: number) => { timers.push(f); g.delays.push(Number(ms)); return 0; },
    // Para startGame (partida nova): conta local no aparelho, onboarding feito; a distribuição (deal) não roda.
    window: {}, TARGET_1v1: 12, clearGameSave: noop, laShowScreen: noop, show: noop, charAvatarHTML: () => "",
    localStorage: { getItem: (k: string) => (k === "truco_local_user" ? JSON.stringify({ id: 1, name: "Teste" }) : k === "truco_ob_done" ? "1" : null) },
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
  // Só o próximo passo agendado (a resposta da IA, sem a revelação que ela agenda).
  g.step = () => { timers.shift()?.(); };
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

  it("Quero no envido: os pontos dos dois aparecem, nos dois sentidos (pedido de 13/12)", () => {
    // Você canta e a IA aceita; você ganha.
    const a = game({ envPts: { hu: 31, ai: 27 } });
    a.random = 0.99;
    a.run("openEnvidoPick()"); press(a, "mep-btns", "humanEnvido('envido')"); a.step(); // a IA responde (Quero)
    expect([a.html["pr-hu"], a.html["pr-ai"], a.html["pr-hu-w"], a.html["pr-ai-w"]]).toEqual(["31", "27", "✓ Ganhou", "✗ Perdeu"]);
    a.flush();
    expect(a.TT_G.score).toEqual({ hu: 2, ai: 0 });
    // A IA canta e você aceita; a IA ganha.
    const b = game({ envPts: { hu: 20, ai: 29 } });
    b.random = 0.99;
    b.run("aiCallEnvido()"); press(b, "me-btns", "resolveEnvido(true)");
    expect([b.html["pr-hu"], b.html["pr-ai"], b.html["pr-hu-w"], b.html["pr-ai-w"]]).toEqual(["20", "29", "✗ Perdeu", "✓ Ganhou"]);
    b.flush();
    expect(b.TT_G.score).toEqual({ hu: 0, ai: 2 });
    expect(b.hist.some(h => /mostrou|Copas/.test(h))).toBe(false); // as cartas, só no fim da mão
  });

  it("Não quero no envido: nenhum ponto aparece", () => {
    const g = game({ envPts: { hu: 20, ai: 29 } });
    g.random = 0.99;
    g.run("aiCallEnvido()"); press(g, "me-btns", "resolveEnvido(false)"); g.flush();
    expect(g.html["pr-ai"]).toBeUndefined();
    expect(g.html["pr-hu"]).toBeUndefined();
  });
});

describe("P3-51-02: o painel dos pontos do Envido (pts-reveal) aparece só no Quero e não fica para trás", () => {
  const points = (g: Game) => [g.html["pr-hu"] ?? "", g.html["pr-ai"] ?? "", g.html["pr-hu-w"] ?? "", g.html["pr-ai-w"] ?? ""];
  // Você canta; a resposta agendada da IA é tirada e o teste responde no lugar dela.
  const youCall = (g: Game, accept: boolean) => { g.run("humanEnvido('envido')"); g.drop(); g.run(`resolveEnvido(${accept})`); };
  // A IA canta e você responde pelo painel.
  const aiCalls = (g: Game, accept: boolean) => { g.run("aiCallEnvido()"); press(g, "me-btns", `resolveEnvido(${accept})`); };

  for (const [who, call] of [["você canta", youCall], ["a IA canta", aiCalls]] as const) {
    it(`Quero (${who}): o painel abre com os dois pontos, fecha depois da revelação e fica vazio`, () => {
      const g = game({ envPts: { hu: 24, ai: 30 }, replay: [] });
      expect(g.visible("pts-reveal")).toBe(false);
      call(g, true);
      expect(g.visible("pts-reveal")).toBe(true);
      expect(points(g)).toEqual(["24", "30", "✗ Perdeu", "✓ Ganhou"]);
      g.flush();
      expect(g.visible("pts-reveal")).toBe(false);
      expect(points(g)).toEqual(["", "", "", ""]);
      expect(g.TT_G.score).toEqual({ hu: 0, ai: g.TT_G.envBet }); // a IA ganha o que foi cantado
      expect(g.TT_G.envBet).toBeGreaterThan(0);
      // Nenhuma carta antes do fim da mão: nem no histórico, nem no replay (a prova fica guardada para o fim).
      expect(g.hist.some(h => /mostrou|Copas|Espadas|Ouros|Bastos/.test(h))).toBe(false);
      expect((g.TT_G.replay as Array<{ type: string }>).some(e => e.type === "showdown")).toBe(false);
    });

    it(`Não quero (${who}): o painel não abre e nenhum ponto é escrito`, () => {
      const g = game({ envPts: { hu: 24, ai: 30 }, replay: [] });
      call(g, false);
      expect(g.visible("pts-reveal")).toBe(false);
      g.flush();
      expect(g.visible("pts-reveal")).toBe(false);
      expect(points(g)).toEqual(["", "", "", ""]);
      expect(g.TT_G.replay).toEqual([]);
    });
  }

  it("Envido aceito numa mão e recusado na seguinte: na recusa, nem painel nem os pontos da mão anterior", () => {
    const g = game({ envPts: { hu: 31, ai: 27 } });
    aiCalls(g, true); g.flush();
    expect(g.TT_G.score).toEqual({ hu: 2, ai: 0 });
    // Mão seguinte (o que o deal() troca para o Envido): outra mão, outros pontos, Envido livre de novo.
    g.run(`Object.assign(TT_G,{handNo:2,_gen:Symbol('mao'),phase:'playing',turn:'hu',handMano:'ai',envChain:[],envBet:0,
      envChal:null,lastEnvChal:null,envRes:false,_envResolving:false,envPts:{hu:6,ai:33},showdown:[]})`);
    aiCalls(g, false); g.flush();
    expect(g.TT_G.score).toEqual({ hu: 2, ai: 1 });
    expect(g.visible("pts-reveal")).toBe(false);
    expect(points(g)).toEqual(["", "", "", ""]);
  });

  it("troca de partida durante a revelação: o painel fecha e esvazia na hora, antes dos temporizadores", () => {
    const g = game({ envPts: { hu: 20, ai: 29 } });
    aiCalls(g, true);
    expect(g.visible("pts-reveal")).toBe(true);
    expect(points(g)).toEqual(["20", "29", "✗ Perdeu", "✓ Ganhou"]);
    // Antes dos 4,9 s, outra partida começa pela função de verdade (startGame), contra outro adversário.
    g.run("var OLD = TT_G; var OLD_REPLAY = JSON.stringify(OLD.replay || []); var OLD_HIST = " + g.hist.length);
    g.run("startGame({ name: 'Tropeiro', style: 'calmo', bluff: 0.2, eThr: 25 })");
    // Na hora, sem rodar nenhum temporizador pendente: painel escondido e vazio (P3-51-02, rodada 3).
    expect(g.visible("pts-reveal")).toBe(false);
    expect(points(g)).toEqual(["", "", "", ""]);
    expect(g.html["pr-ai-lbl"]).toBe("Tropeiro");
    // Os passos pendentes da revelação antiga não mexem na partida nova nem reabrem o painel.
    g.flush();
    expect(g.visible("pts-reveal")).toBe(false);
    expect(points(g)).toEqual(["", "", "", ""]);
    expect(g.run("TT_G.score")).toEqual({ hu: 0, ai: 0 });
    expect(g.run("TT_G.envRes")).toBe(false);
    // A partida antiga também fica como estava na troca: sem pontos do envido, sem cartas de prova, replay igual.
    expect(g.run("OLD.score")).toEqual({ hu: 0, ai: 0 });
    expect(g.run("OLD.envRes")).toBe(false);
    expect(g.run("(OLD.showdown || []).length")).toBe(0);
    expect(g.run("JSON.stringify(OLD.replay || [])")).toBe(g.run("OLD_REPLAY"));
    // Nenhuma carta aparece: nada novo no histórico depois da troca, e a partida nova não tem cartas de prova.
    expect(g.hist.length).toBe(g.run("OLD_HIST"));
    expect(g.run("(TT_G.showdown || []).length")).toBe(0);
  });

  it("o fechamento agendado de uma revelação antiga não apaga uma revelação nova", () => {
    const g = game({ envPts: { hu: 20, ai: 29 } });
    aiCalls(g, true); // revelação 1: fechamento e passo protegido agendados (ainda não rodaram)
    g.run("startGame({ name: 'Tropeiro', style: 'calmo', bluff: 0.2, eThr: 25 })");
    // Na partida nova, a primeira mão (o deal de verdade não roda aqui; a mão é posta direto).
    g.run(`Object.assign(TT_G,{handNo:1,_gen:Symbol('mao'),phase:'playing',turn:'hu',handMano:'hu',envPts:{hu:7,ai:31},
      table:[],rw:[],showdown:[]})`);
    aiCalls(g, true); // revelação 2, antes de o fechamento da 1 rodar
    expect(points(g)).toEqual(["7", "31", "✗ Perdeu", "✓ Ganhou"]);
    g.step(); // o fechamento da revelação 1
    expect(g.visible("pts-reveal")).toBe(true);
    expect(points(g)).toEqual(["7", "31", "✗ Perdeu", "✓ Ganhou"]);
    g.step(); // o passo protegido da revelação 1: é de outra partida, não faz nada
    expect(g.run("TT_G.score")).toEqual({ hu: 0, ai: 0 });
    expect(g.visible("pts-reveal")).toBe(true);
    g.flush(); // a revelação 2 termina: painel fechado e vazio; a máquina leva o que cantou, na partida nova
    expect(g.visible("pts-reveal")).toBe(false);
    expect(points(g)).toEqual(["", "", "", ""]);
    expect(g.run("TT_G.score")).toEqual({ hu: 0, ai: g.run("TT_G.envBet") });
    expect(g.run("TT_G.envBet")).toBeGreaterThan(0);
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

  it("a IA canta envido e você tem flor: o envido fica pendente e a flor só sai quando você clica nela (vale 3 na hora)", () => {
    const g = game({ hFlor: { hu: true, ai: false }, envPts: { hu: 26, ai: 27 } });
    g.run("aiCallEnvido()");
    // Nada saiu sozinho (Will, 15/12): o envido espera, sem Quero nem aumento, só com o botão Flor e o Não quero.
    expect(g.TT_G).toMatchObject({ score: { hu: 0, ai: 0 }, envChain: ["envido"], envRes: false, phase: "envido_neg", turn: "hu", florChain: [] });
    const painel = g.html["me-btns"];
    expect(painel).toContain("humanFlor('flor',true)");
    expect(painel).not.toContain("resolveEnvido(true)");
    expect(painel).not.toContain("humanCounter");
    expect(painel).toContain("resolveEnvido(false)");
    g.run("resolveEnvido(true)");                          // o Enter não aceita o envido de quem tem flor
    expect(g.TT_G.phase).toBe("envido_neg");
    g.run("humanFlor('flor',true)");                       // o clique
    expect(g.TT_G).toMatchObject({ score: { hu: 3, ai: 0 }, envChain: [], envRes: true, phase: "playing" });
    expect(g.hist).toEqual(["Bagual cantou envido! (2pts)", "Você cantou Flor!", "Você ganhou a Flor! +3pts"]);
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
    expect(g.html["mf-stakes"]).not.toContain("Não quero =");
    // Recusado = o valor de antes do aumento: a flor, 3, para a Contra-Flor e para o Resto direto.
    expect(btns.match(/Não quero = (\d+)pts/g)).toEqual(["Não quero = 3pts", "Não quero = 3pts"]);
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
    expect(g.html["mf-stakes"]).toContain("Não quero = 3pts");
    // Só resta o Resto para subir, e recusá-lo custaria 6 (a Contra-Flor de antes).
    expect(g.html["mf-btns"]).toContain("Não quero = 6pts");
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

  it("durante a mão aparecem só os pontos dos dois (não as cartas); no fim da mão, as cartas, uma vez", () => {
    const g = game({ aiHand: AI_ENVIDO, pHand: HU_SEM, envPts: { hu: 5, ai: 33 } });
    g.run("humanEnvido('envido')"); g.step(); // a IA aceita: o painel abre com os pontos
    // Pedido de 13/12: no Quero, os pontos de envido dos dois aparecem (antes a IA ficava com "?").
    expect(g.html["pr-ai"]).toBe("33");
    expect(g.html["pr-hu"]).toBe("5");
    g.flush();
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

describe("P2-055-01 (revisto no PR #62): Falta Envido pendente salva no aparelho pela versão anterior", () => {
  // A versão anterior guardava envBet = -1 ("vale a partida") na Falta pendente, e a retomada corrigia o valor. Desde o
  // PR #62 (decisão do Will, 14/12: retomada restrita e validada) a gravação antiga ({G, ts}) é descartada, e nenhuma
  // gravação no meio de um pedido de Envido é retomada: o -1 nunca volta ao jogo. A retomada inteira está em
  // salvarPartida.test.ts; aqui, a gravação da Falta pendente, no formato antigo e no novo, com o bloco de verdade.
  // Rodada 3 do #62: a gravação é por conta (truco_save:<conta>); a chave única antiga (truco_save) é apagada sem ser
  // lida. A retomada é assíncrona, com a sessão conferida e a trava da conta (Web Locks).
  async function abrir(rec: unknown, chave = "truco_save:1") {
    const store: Record<string, string> = { [chave]: JSON.stringify(rec), truco_local_user: JSON.stringify({ id: 1 }) };
    let perguntou = false;
    const noop = () => {};
    const ctx: Record<string, unknown> = {
      localStorage: { getItem: (k: string) => store[k] ?? null, setItem: (k: string, v: string) => { store[k] = v; }, removeItem: (k: string) => { delete store[k]; } },
      confirm: () => { perguntou = true; return true; }, CHARS: [{ id: "x", name: "Bagual" }], TARGET_1v1: 12, makeDeck: () => [], calcEnvido: () => ({ pts: 0, hasFlor: false }),
      window: { addEventListener: noop }, console, toast: noop, show: noop, cpuReplayPublic: () => [], BRACKET: { currentMatch: null },
      navigator: { locks: { request: (_n: string, _o: unknown, cb: (l: unknown) => unknown) => Promise.resolve().then(() => cb({})) } },
    };
    vm.createContext(ctx);
    vm.runInContext(`var TT_G={};var _gameStart=0;\n${runtime.slice(runtime.indexOf("const CPU_SAVE_TTL="), runtime.indexOf("\n// ══", runtime.indexOf("const CPU_SAVE_TTL=")))}`, ctx);
    // A validação usa as regras do jogo (quem leva a vaza, se a mão acabou, ordem e valor dos cantos).
    vm.runInContext(["cpuRoundWinner", "handWinner", "cpuEnvidoBet", "cpuNextEnvido", "cpuFlorBet", "cpuNextFlor", "cpuFaltaEnvidoValue"].map(fn).join("\n"), ctx);
    vm.runInContext("cpuSaveSessionChecked('1')", ctx);
    const retomou = await vm.runInContext("checkSavedGame()", ctx);
    return { retomou, perguntou, sobrou: chave in store, TT_G: vm.runInContext("TT_G", ctx) as Record<string, any> };
  }
  const G = { char: { id: "x", name: "Bagual" }, phase: "envido_neg", turn: "hu", table: [], target: 12, score: { hu: 8, ai: 7 }, envChain: ["envido", "falta_envido"], envBet: -1, envRes: false };

  it("a gravação antiga ({G, ts}) com a Falta valendo -1 é descartada sem perguntar (na chave antiga e na da conta)", async () => {
    for (const chave of ["truco_save", "truco_save:1"]) {
      const r = await abrir({ G, ts: Date.now() }, chave);
      expect(r).toMatchObject({ retomou: false, perguntou: false, sobrou: false });
      expect(r.TT_G.envBet).toBeUndefined();
    }
    const r = await abrir({ G, ts: Date.now() });
    expect(r).toMatchObject({ retomou: false, perguntou: false, sobrou: false });
    expect(r.TT_G.envBet).toBeUndefined();
  });

  it("no formato novo, uma gravação no meio do Envido também é descartada (só se retoma momento estável)", async () => {
    const r = await abrir({ v: 2, owner: "1", gid: "g", tab: "t", ts: Date.now(), elapsed: 0, G });
    expect(r).toMatchObject({ retomou: false, perguntou: false, sobrou: false });
    expect(r.TT_G.envBet).toBeUndefined();
  });
});

// Pedido de 13/12 (usuários não entendiam quem ganhou ou perdeu o Envido): a revelação mostra, do ponto de vista de
// quem joga, o resultado (manchete), Ganhou/Perdeu em cada quadro, quantos pontos vão para quem e como fica o placar,
// e fica mais uns 2 s na tela (4,9 s, eram 2,9 s). A pontuação em si não muda.
describe("revelação do Envido contra a máquina: visual de 13/12 (quem ganhou, quem perdeu, quantos pontos)", () => {
  const panel = (g: Game) => ({
    head: g.html["pr-head"] ?? "", sub: g.html["pr-sub"] ?? "", tab: g.html["pr-tab"] ?? "", note: g.html["pr-note"] ?? "",
    win: [g.html["pr-hu-w"] ?? "", g.html["pr-ai-w"] ?? ""],
  });
  const marks = (g: Game) => ({
    head: g.has("pr-head", "win") ? "win" : g.has("pr-head", "lose") ? "lose" : "",
    hu: g.has("pr-hu-box", "win") ? "win" : g.has("pr-hu-box", "lose") ? "lose" : "",
    ai: g.has("pr-ai-box", "win") ? "win" : g.has("pr-ai-box", "lose") ? "lose" : "",
  });
  const aiCalls = (g: Game) => { g.run("aiCallEnvido()"); press(g, "me-btns", "resolveEnvido(true)"); };
  const empty = { head: "", sub: "", tab: "", note: "", win: ["", ""] };

  it("você ganha: manchete de vitória, Ganhou em você e Perdeu na máquina, +2 para você e o placar novo", () => {
    const g = game({ score: { hu: 3, ai: 5 }, envPts: { hu: 31, ai: 27 } });
    aiCalls(g);
    expect(g.TT_G.envBet).toBe(2);
    expect(panel(g)).toEqual({
      head: "🎯 Você ganhou o Envido!", sub: "+2 pontos para você", tab: "Placar: Você 5 × 5 Bagual", note: "",
      win: ["✓ Ganhou", "✗ Perdeu"],
    });
    expect(marks(g)).toEqual({ head: "win", hu: "win", ai: "lose" });
    g.flush();
    expect(g.TT_G.score).toEqual({ hu: 5, ai: 5 }); // o que a tela anunciou é o que o placar recebeu
  });

  it("você perde: manchete de derrota, Perdeu em você e Ganhou na máquina, +2 para a máquina e o placar novo", () => {
    const g = game({ score: { hu: 3, ai: 5 }, envPts: { hu: 20, ai: 29 } });
    aiCalls(g);
    expect(panel(g)).toEqual({
      head: "😕 Você perdeu o Envido", sub: "+2 pontos para Bagual", tab: "Placar: Você 3 × 7 Bagual", note: "",
      win: ["✗ Perdeu", "✓ Ganhou"],
    });
    expect(marks(g)).toEqual({ head: "lose", hu: "lose", ai: "win" });
    g.flush();
    expect(g.TT_G.score).toEqual({ hu: 3, ai: 7 });
  });

  it("empate nos pontos: ganha quem é mão, e a tela diz isso", () => {
    for (const [mano, head] of [["hu", "🎯 Você ganhou o Envido!"], ["ai", "😕 Você perdeu o Envido"]] as const) {
      const g = game({ handMano: mano, envPts: { hu: 27, ai: 27 } });
      aiCalls(g);
      expect(panel(g).head).toBe(head);
      expect(panel(g).note).toBe("Empate nos pontos: ganha quem é mão.");
      g.flush();
      expect(g.TT_G.envWinner).toBe(mano);
    }
  });

  it("falta envido: quem lidera ganha, a tela anuncia o que falta ao placar mais alto e o placar recebe exatamente isso", () => {
    const g = game({ score: { hu: 9, ai: 2 }, envPts: { hu: 33, ai: 30 }, envChain: ["real_envido", "falta_envido"], envBet: 3, envChal: "ai", lastEnvChal: "ai", phase: "envido_neg", turn: "hu" });
    g.run("resolveEnvido(true)");
    expect(panel(g)).toMatchObject({ sub: "+3 pontos para você", tab: "Placar: Você 12 × 2 Bagual" });
    g.flush();
    expect(g.TT_G.score).toEqual({ hu: 12, ai: 2 });
    expect(g.ended).toBe("hu");
  });

  // Falta Envido (Will, 13/12) na tela do #51: vale o que falta ao placar MAIS ALTO, quem quer que ganhe. Com quem
  // está atrás ganhando, a conta antiga (o que falta a quem ganhou) anunciava mais do que o placar recebia.
  for (const target of [12, 15]) {
    for (const [hu, ai, winner] of [[5, 10, "hu"], [10, 5, "ai"], [7, 8, "hu"], [8, 7, "ai"], [6, 6, "hu"], [6, 6, "ai"]] as const) {
      const value = target - Math.max(hu, ai);
      const after = { hu: hu + (winner === "hu" ? value : 0), ai: ai + (winner === "ai" ? value : 0) };
      it(`falta envido, meta ${target}, ${hu}x${ai}, ${winner === "hu" ? "você ganha" : "a máquina ganha"}: a tela anuncia +${value} e o placar recebe o mesmo`, () => {
        const g = game({ target, score: { hu, ai }, handMano: winner, envPts: { hu: winner === "hu" ? 31 : 20, ai: winner === "ai" ? 31 : 20 }, envChain: ["real_envido", "falta_envido"], envBet: value, envChal: "ai", lastEnvChal: "ai", phase: "envido_neg", turn: "hu" });
        g.run("resolveEnvido(true)");
        expect(panel(g)).toMatchObject({
          sub: `+${value} pontos para ${winner === "hu" ? "você" : "Bagual"}`,
          tab: `Placar: Você ${after.hu} × ${after.ai} Bagual`,
        });
        g.flush();
        expect(g.TT_G.score).toEqual(after);
        expect(g.ended).toBe(Math.max(after.hu, after.ai) >= target ? winner : null);
      });
    }
  }

  it("1 ponto no singular", () => {
    // Um Envido valendo 1 (o que sobra de uma cadeia já aceita): "ponto", não "pontos".
    const h = game({ envPts: { hu: 20, ai: 29 }, envChain: ["envido"], envBet: 1, envChal: "ai", lastEnvChal: "ai", phase: "envido_neg", turn: "hu" });
    h.run("resolveEnvido(true)");
    expect(panel(h).sub).toBe("+1 ponto para Bagual");
  });

  it("fica 4,9 s na tela (eram 2,9 s): o fechamento do painel e a volta ao jogo esperam o mesmo tempo", () => {
    const g = game({ envPts: { hu: 20, ai: 29 } });
    aiCalls(g);
    const reveal = g.delays.slice(-2);
    expect(reveal).toEqual([4900, 4900]);
  });

  it("ao fechar (e na troca de partida) o painel volta ao começo: sem manchete, textos nem marcas de quem ganhou", () => {
    const g = game({ envPts: { hu: 20, ai: 29 } });
    aiCalls(g);
    g.flush();
    expect(panel(g)).toEqual(empty);
    expect(marks(g)).toEqual({ head: "", hu: "", ai: "" });
    const h = game({ envPts: { hu: 20, ai: 29 } });
    aiCalls(h);
    h.run("startGame({ name: 'Tropeiro', style: 'calmo', bluff: 0.2, eThr: 25 })");
    expect(panel(h)).toEqual(empty);
    expect(marks(h)).toEqual({ head: "", hu: "", ai: "" });
  });

  it("Não quero: nada disso aparece (a tela de pontos é só do Quero)", () => {
    const g = game({ envPts: { hu: 20, ai: 29 } });
    g.run("aiCallEnvido()"); press(g, "me-btns", "resolveEnvido(false)"); g.flush();
    expect(g.visible("pts-reveal")).toBe(false);
    expect(panel(g)).toEqual(empty);
    expect(marks(g)).toEqual({ head: "", hu: "", ai: "" });
  });
});
