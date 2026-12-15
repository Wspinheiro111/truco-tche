// Regra da casa de 06/12 (rodada 6, P2-028-R5-02/03): privacidade no jogo contra o computador.
// Roda as funções de verdade de client/public/game-runtime.js com uma tela de mentira e confere:
// - o replay não abre com a partida em andamento;
// - o replay e o histórico (truco_hist) guardam só o público (cartas jogadas, placar) e as cartas mostradas no fim
//   da mão: nenhuma carta da máquina que não foi jogada, nem as mãos inteiras dos replays antigos;
// - a tela de fim (m-go) traz dentro dela as cartas mostradas da última mão (falta envido, contra-flor e o resto),
//   e nada quando a aposta foi recusada;
// - a IA decide sem olhar o que é privado do jogador.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

const runtime = readFileSync(resolve(process.cwd(), "client/public/game-runtime.js"), "utf8");

function fn(name: string): string {
  const start = runtime.indexOf(`function ${name}(`);
  expect(start, name).toBeGreaterThan(-1);
  let depth = 0;
  for (let i = runtime.indexOf("{", start); i < runtime.length; i++) {
    if (runtime[i] === "{") depth++;
    else if (runtime[i] === "}" && --depth === 0) return runtime.slice(start, i + 1);
  }
  throw new Error(`função ${name} sem fim`);
}

const canto = /const CPU_CANTO=\{[^}]*\};/.exec(runtime)?.[0] ?? "";
const NAMES = [
  "cpuFaltaEnvidoValue", "cpuEnvidoBet", "cpuNextEnvido", "cpuFlorBet", "cpuNextFlor", "cpuBetText", "envRefusePts", "florRefusePts",
  "humanEnvido", "canHumanEnvido", "humanCounter", "humanFlor", "canHumanOpenFlor", "canHumanAnswerEnvidoWithFlor", "showEnvidoReceived", "showEnvidoChallenge", "showFlorChallenge",
  "clearPtsReveal", "resolveEnvido", "resolveFlor", "afterEnvido", "aiCallEnvido", "aiRespondEnvido", "aiCallFlor", "aiRespondFlor",
  "guardedTimeout", "markAction", "stepPending", "trucoAnswerOpen", "cpuFullHand", "cpuProofCards", "cpuShowdownEntry",
  "cpuCardName", "cpuShowdownReveal", "humanFold", "machineFoldPoints", "aiPlay", "humanPlay", "checkRound", "handWinner", "pickCard",
  "cpuReplayPublic", "cpuReplayTable", "saveMatchHistory", "loadLocalHistory", "openReplayFromGO",
  "openReplayFromHistory", "renderReplayFrame", "cpuShowdownGameOver",
  // PR #50: o replay marca cada miniatura como arte de carta (para a troca de baralho).
  "attachCardArt",
  // PR #62 (rodada 3): vencedor da vaza (cpuRoundWinner) e o replay com texto escapado e placar só numérico.
  "cpuRoundWinner", "replayEsc", "replayNum",
];

// Uma tela mínima: elementos criados na hora, com filhos, classes, atributos e texto.
type El = {
  id: string; className: string; textContent: string; html: string; children: El[]; parentNode: El | null;
  dataset: Record<string, string>; attrs: Record<string, string>; hidden: boolean; src?: string; alt?: string; style: Record<string, string>;
  classList: { add(c: string): void; remove(c: string): void; contains(c: string): boolean };
  appendChild(e: El): El; insertBefore(e: El, ref: El | null): El; removeChild(e: El): El;
  setAttribute(k: string, v: string): void; addEventListener(): void; innerHTML: string; readonly nextSibling: El | null;
};
function el(id = ""): El {
  const e: El = {
    id, className: "", textContent: "", html: "", children: [], parentNode: null, dataset: {}, attrs: {}, hidden: false, style: {},
    classList: {
      add: c => { if (c === "hidden") e.hidden = true; },
      remove: c => { if (c === "hidden") e.hidden = false; },
      contains: c => c === "hidden" && e.hidden,
    },
    appendChild: k => { k.parentNode = e; e.children.push(k); return k; },
    insertBefore: (k, ref) => {
      k.parentNode = e; const i = ref ? e.children.indexOf(ref) : -1;
      if (i < 0) e.children.push(k); else e.children.splice(i, 0, k);
      return k;
    },
    removeChild: k => { e.children = e.children.filter(x => x !== k); k.parentNode = null; return k; },
    setAttribute: (k, v) => { e.attrs[k] = v; },
    addEventListener: () => {},
    set innerHTML(v: string) { e.children = []; e.html = String(v); }, get innerHTML() { return e.html; },
    get nextSibling() { const p = e.parentNode; return p ? p.children[p.children.indexOf(e) + 1] ?? null : null; },
  };
  return e;
}
const text = (e: El): string => [e.textContent, ...e.children.map(text)].filter(Boolean).join(" ");
const alts = (e: El): string[] => e.children.flatMap(k => [...(k.alt ? [k.alt] : []), ...alts(k)]);

type Card = { id: string; rank: number; suit: string; ev: number; tv: number };
const cc = (rank: number, suit: string, ev: number, tv: number): Card => ({ id: `${rank}-${suit}`, rank, suit, ev, tv });

// A máquina: 7 e 6 de Copas (33 de envido) e um 4 de Ouros. Você: dois ases fortes e um 5 de Ouros (5 de envido).
const AI = [cc(7, "Copas", 7, 4), cc(4, "Ouros", 4, 1), cc(6, "Copas", 6, 3)];
const HU = [cc(1, "Espadas", 1, 14), cc(1, "Bastos", 1, 13), cc(5, "Ouros", 5, 2)];
// Flores: a da máquina 7, 6 e 5 de Ouros (38); a sua 3, 2 e 1 de Copas (26).
const AI_FLOR = [cc(7, "Ouros", 7, 4), cc(6, "Ouros", 6, 3), cc(5, "Ouros", 5, 2)];
const HU_FLOR = [cc(3, "Copas", 3, 10), cc(2, "Copas", 2, 9), cc(1, "Copas", 1, 8)];

function partida(over: Record<string, unknown> = {}) {
  const timers: Array<() => void> = [];
  const store: Record<string, string> = {};
  const toasts: string[] = [];
  const shown: string[] = [];
  const hist: string[] = [];
  const st = { random: 0.99, ended: null as string | null };
  // A tela de fim: o cartão com o placar, como no markup (go-score dentro de go-score-wrap, dentro de go-card).
  const goCard = el("go-card");
  const scoreWrap = goCard.appendChild(el("go-score-wrap"));
  scoreWrap.appendChild(el("go-score"));
  goCard.appendChild(el("go-rws"));
  const loose: Record<string, El> = {};
  const find = (e: El, id: string): El | null => (e.id === id ? e : e.children.map(k => find(k, id)).find(Boolean) ?? null);
  const byId = (id: string): El => find(goCard, id) ?? (loose[id] ??= el(id));
  const noop = () => {};
  const ctx: Record<string, unknown> = {
    document: { getElementById: byId, createElement: () => el(), querySelector: (sel: string) => byId(sel) },
    localStorage: { getItem: (k: string) => store[k] ?? null, setItem: (k: string, v: string) => { store[k] = String(v); } },
    SFX: new Proxy({}, { get: () => noop }), TT_P: { advStats: null }, _coachMode: false, CFG: {}, conn: null,
    TT_TP: [0, 1, 2, 3, 4],
    trackStat: noop, addHist: (m: string) => { hist.push(String(m)); }, toast: (m: string) => { toasts.push(String(m)); },
    renderScores: noop, renderAll: noop, renderSideBtns: noop, renderPips: noop, setPh: noop, startTimer: noop,
    stopTimer: noop, aiTurn: noop, deal: noop, dealOnline: noop, bubbleSay: noop, slang: () => "", ctxSlang: () => "",
    isMan: () => false, aiName: () => "Bagual", aiNameHtml: () => "Bagual", escapeRoomText: (t: string) => t,
    closeModal: noop, openModal: noop, showTrucoModal: noop, aiRespondTruco: noop, aiDelay: (n: number) => n,
    showCoachTip: noop, saveGameState: noop, analyzeAndCoach: noop, renderReplay: noop, confirm: () => true,
    // partida salva: testes próprios em salvarPartida.test.ts; cpuSaveDrop diz se a gravação anterior deixou de valer (rodada 4)
    cpuSaveDrop: () => true, cpuSaveSchedule: noop, cpuSaveHalt: noop, cpuSaveOwnerStill: () => true,
    show: (id: string) => { shown.push(id); }, cimg: (c: Card) => `/cartas/${c.rank}-${c.suit}.png`,
    renderReadableCard: (d: El, c: Card) => { d.textContent = `${c.rank} ${c.suit}`; },
    endGame: (w: string) => { st.ended = w; },
    setTimeout: (f: () => void) => { timers.push(f); return 0; },
  };
  ctx.Math = Object.create(Math, { random: { value: () => st.random } });
  vm.createContext(ctx);
  vm.runInContext(`${canto}\n${NAMES.map(fn).join("\n")}\nvar TT_G={};var _replayData=null,_replayCursor=0;`, ctx);
  const run = (code: string) => vm.runInContext(code, ctx);
  run(`TT_G=${JSON.stringify({
    phase: "playing", turn: "hu", handMano: "hu", target: 12, score: { hu: 0, ai: 0 }, truLvl: 1,
    envChain: [], envBet: 0, envChal: null, lastEnvChal: null, envRes: false, envPts: { hu: 5, ai: 33 },
    florChain: [], flBet: 0, florChal: null, hFlor: { hu: false, ai: false }, trucoPendEnv: false,
    table: [], rw: [], done: [], handNo: 1, pfirst: { hu: false, ai: false }, truChal: null, lastTruChal: null,
    char: { name: "Bagual", av: "🐴", eThr: 25, tThr: 9, bluff: 0.5 }, showdown: [], replay: [], hist: [],
    aiHand: AI, pHand: HU,
    ...over,
  })}`);
  const flush = () => { while (timers.length) timers.shift()!(); };
  const G = () => run("TT_G") as Record<string, any>;
  return { run, flush, G, st, store, toasts, shown, hist, goCard, scoreWrap, byId };
}

// A mão inteira: você canta envido; depois joga os dois ases e a máquina joga as duas cartas que escolhemos.
// Você ganha as duas vazas e a mão acaba sem a máquina jogar `sobra`.
function maoInteira(p: ReturnType<typeof partida>, jogadas: [Card, Card]) {
  p.run("humanEnvido('envido')"); p.flush();
  for (const card of jogadas) {
    p.run("humanPlay(0)");
    p.run(`aiPlay(TT_G.aiHand.find(c=>c.id===${JSON.stringify(card.id)}))`);
    p.flush();
  }
}
const eventos = (p: ReturnType<typeof partida>) => p.G().replay as Array<{ type: string; data: Record<string, any> }>;

describe("P2-028-R5-02: o replay não abre com a partida em andamento", () => {
  it("com a partida rolando, Ver Replay só avisa; terminada, abre só com o público", () => {
    const p = partida();
    maoInteira(p, [AI[1], AI[0]]);
    p.run("TT_G.phase='playing';openReplayFromGO()");
    expect(p.shown).toEqual([]);
    expect(p.run("_replayData")).toBeNull();
    expect(p.toasts.at(-1)).toBe("O replay abre quando a partida termina");
    p.run("TT_G.phase='game_over';openReplayFromGO()");
    expect(p.shown).toEqual(["replay-scr"]);
    const data = p.run("_replayData") as { events: unknown[] };
    expect(JSON.stringify(data.events)).not.toMatch(/aiCards|huCards/);
  });

  it("o replay de uma partida antiga do histórico também sai limpo, mesmo gravado com as mãos inteiras", () => {
    const p = partida();
    const legacy = [{ ts: 1, replay: { events: [
      { type: "card_played", data: { player: "hu", card: HU[0], huCards: HU.slice(1), aiCards: AI }, score: { hu: 0, ai: 0 }, rw: [] },
    ], char: { name: "Bagual" }, finalScore: { hu: 12, ai: 3 } } }];
    p.store.truco_hist = JSON.stringify(legacy);
    p.run("openReplayFromHistory(0);renderReplayFrame(0)");
    expect(p.shown).toEqual(["replay-scr"]);
    expect(alts(p.byId("rp-ai-cards"))).toEqual([]);
    expect(alts(p.byId("rp-hu-cards"))).toEqual(["1 Espadas"]);
    expect(JSON.stringify(p.run("_replayData"))).not.toMatch(/aiCards|huCards|7-Copas/);
  });
});

describe("P2-028-R5-02: o replay e o histórico guardam só o público e as cartas mostradas", () => {
  it("envido aceito que a máquina ganhou: a carta dela que não foi jogada só aparece nas cartas mostradas, no fim da mão", () => {
    const p = partida();
    // A máquina joga 4 de Ouros e 7 de Copas; o 6 de Copas (que prova o envido) nunca é jogado.
    maoInteira(p, [AI[1], AI[0]]);
    expect(p.G().score).toEqual({ hu: 1, ai: 2 });
    const evs = eventos(p);
    expect(evs.map(e => e.type)).toEqual(["card_played", "card_played", "round_end", "card_played", "card_played", "round_end", "hand_end", "showdown"]);
    const at = evs.findIndex(e => e.type === "showdown");
    // Antes das cartas mostradas: nada do 6 de Copas (nem do 5 de Ouros, seu, que você não jogou).
    expect(JSON.stringify(evs.slice(0, at))).not.toMatch(/6-Copas|5-Ouros|aiCards|huCards/);
    expect(evs[at].data).toMatchObject({ who: "ai", kind: "envido", points: 33, hand: 1 });
    expect(evs[at].data.cards.map((k: Card) => k.id)).toEqual(["7-Copas", "6-Copas"]);
    // As jogadas guardam a carta jogada, de quem e de que mão. Mais nada.
    expect(evs.filter(e => e.type === "card_played").map(e => [e.data.player, e.data.card.id])).toEqual([
      ["hu", "1-Espadas"], ["ai", "4-Ouros"], ["hu", "1-Bastos"], ["ai", "7-Copas"],
    ]);
    for (const e of evs.filter(k => k.type === "card_played")) expect(Object.keys(e.data).sort()).toEqual(["card", "hand", "player"]);

    // O quadro do replay: no meio da mão só as jogadas; o 6 de Copas aparece só no evento das cartas mostradas.
    p.run("_replayData={events:cpuReplayPublic(TT_G.replay),char:TT_G.char,finalScore:{...TT_G.score}}");
    for (let i = 0; i < evs.length; i++) {
      p.run(`renderReplayFrame(${i})`);
      const ai = alts(p.byId("rp-ai-cards"));
      if (i < at) expect(ai, `evento ${i}`).not.toContain("6 Copas");
      else expect(ai).toEqual(["4 Ouros", "7 Copas", "6 Copas"]);
      expect(alts(p.byId("rp-hu-cards")), `evento ${i}`).not.toContain("5 Ouros");
    }

    // O histórico gravado (e o das entradas antigas) também.
    p.store.truco_hist = JSON.stringify([{ ts: 0, replay: { events: [
      { type: "card_played", data: { player: "ai", card: cc(3, "Espadas", 3, 10), aiCards: [cc(2, "Espadas", 2, 9)], huCards: [] } },
    ] } }]);
    p.run("saveMatchHistory({ts:1,charName:'Bagual',score:'1×2',result:'lose',duration:'--',replay:{events:TT_G.replay.slice(-100),char:TT_G.char,finalScore:{...TT_G.score},hist:[]}})");
    const saved = p.store.truco_hist;
    expect(saved).not.toMatch(/aiCards|huCards|2-Espadas|5-Ouros/);
    const novos = JSON.parse(saved)[0].replay.events as Array<{ type: string }>;
    expect(JSON.stringify(novos.filter(e => e.type !== "showdown"))).not.toContain("6-Copas");
    expect(JSON.parse(saved)[1].replay.events[0].data).toEqual({ player: "ai", card: { id: "3-Espadas", rank: 3, suit: "Espadas" } });
  });

  it("envido recusado: ninguém mostra, e a carta que a máquina não jogou não aparece em lugar nenhum", () => {
    const p = partida({ envPts: { hu: 5, ai: 20 } });
    maoInteira(p, [AI[1], AI[0]]);
    expect(p.G().score).toEqual({ hu: 2, ai: 0 }); // 1 do envido recusado e 1 da mão
    const evs = eventos(p);
    expect(evs.some(e => e.type === "showdown")).toBe(false);
    expect(JSON.stringify(evs)).not.toMatch(/6-Copas|aiCards|huCards/);
    p.run("saveMatchHistory({ts:1,replay:{events:TT_G.replay,char:TT_G.char,finalScore:{...TT_G.score},hist:[]}})");
    expect(p.store.truco_hist).not.toMatch(/6-Copas/);
  });

  it("o replay gravado na hora da jogada já sai sem as mãos (não só ao salvar)", () => {
    for (const name of ["aiPlay", "humanPlay"]) {
      const body = fn(name);
      expect(body, name).toContain("type:'card_played',data:{player:");
      expect(body, name).not.toMatch(/huCards|aiCards|\[\.\.\.TT_G\.(?:pHand|aiHand)\]|TT_G\.aiHand\.map/);
    }
    // As cartas mostradas entram no replay só quando aparecem (fim da mão ou da partida).
    expect(fn("cpuShowdownReveal")).toContain("TT_G.replay.push({type:'showdown'");
  });
});

describe("P2-028-R5-03: as cartas que fecharam a partida aparecem dentro da tela de fim", () => {
  const goShow = (p: ReturnType<typeof partida>) => p.goCard.children.find(k => k.id === "go-show") ?? null;

  it("falta envido aceita que fecha a partida: as cartas de quem ganhou, logo abaixo do placar", () => {
    const p = partida({
      score: { hu: 9, ai: 2 }, envPts: { hu: 33, ai: 30 }, envChain: ["real_envido"], envBet: 3, envChal: "hu",
      lastEnvChal: "hu", phase: "envido_neg", turn: "ai",
      pHand: [cc(7, "Espadas", 7, 6), cc(6, "Espadas", 6, 5), cc(4, "Copas", 4, 1)],
      aiHand: [cc(7, "Bastos", 7, 4), cc(3, "Bastos", 3, 10), cc(12, "Ouros", 0, 7)],
    });
    p.st.random = 0;
    p.run("aiRespondEnvido()");
    expect(p.G().envChain).toEqual(["real_envido", "falta_envido"]);
    p.run("resolveEnvido(true)"); p.flush();
    expect(p.st.ended).toBe("hu");
    // O que endGame faz com as cartas: mostra (histórico e replay) e põe na tela de fim.
    p.run("cpuShowdownReveal();cpuShowdownGameOver()");
    const box = goShow(p)!;
    expect(p.goCard.children.map(k => k.id)).toEqual(["go-score-wrap", "go-show", "go-rws"]);
    expect(text(box)).toBe("Cartas mostradas Tu · Envido 33 7 Espadas 6 Espadas");
    expect(box.children[1].dataset.showdown).toBe("hu");
    // Nada da máquina (ela perdeu o envido).
    expect(text(box)).not.toMatch(/Bastos|Ouros/);
  });

  it("contra-flor e o resto aceita que fecha a partida: os dois mostram as 3 cartas da flor", () => {
    const p = partida({ score: { hu: 8, ai: 5 }, hFlor: { hu: true, ai: true }, envPts: { hu: 26, ai: 38 }, aiHand: AI_FLOR, pHand: HU_FLOR });
    p.run("aiCallFlor()"); p.run("humanFlor('contra_flor')");
    p.st.random = 0; p.flush(); p.st.random = 0.99;
    expect(p.G().florChain).toEqual(["flor", "contra_flor", "contra_flor_resto"]);
    p.run("resolveFlor(true)");
    expect(p.st.ended).toBe("ai");
    p.run("cpuShowdownReveal();cpuShowdownGameOver()");
    const box = goShow(p)!;
    expect(text(box)).toBe(
      "Cartas mostradas Tu · Flor 26 3 Copas 2 Copas 1 Copas Bagual · Flor 38 7 Ouros 6 Ouros 5 Ouros",
    );
  });

  it("aposta recusada que fecha a partida: ninguém mostra, e o quadro de uma partida anterior sai", () => {
    const p = partida({ score: { hu: 0, ai: 11 }, hFlor: { hu: true, ai: true }, envPts: { hu: 26, ai: 38 }, aiHand: AI_FLOR, pHand: HU_FLOR });
    const old = p.goCard.insertBefore(el("go-show"), p.scoreWrap.nextSibling);
    old.textContent = "Cartas mostradas de outra partida";
    p.st.random = 0;
    p.run("humanFlor('flor')"); p.flush();
    expect(p.G().florChain).toEqual(["flor", "contra_flor_resto"]);
    p.run("resolveFlor(false)"); p.flush();
    expect(p.st.ended).toBe("ai");
    p.run("cpuShowdownReveal();cpuShowdownGameOver()");
    expect(goShow(p)).toBeNull();
    expect(p.hist.some(h => /mostrou/.test(h))).toBe(false);
  });

  it("endGame mostra as cartas e as põe na tela de fim antes de abri-la (nada as cobre)", () => {
    const body = fn("endGame");
    const reveal = body.indexOf("cpuShowdownReveal()");
    const inModal = body.indexOf("cpuShowdownGameOver()");
    const open = body.indexOf("modal.classList.remove('hidden')");
    expect(reveal).toBeGreaterThan(-1);
    expect(inModal).toBeGreaterThan(body.indexOf("score.textContent=TT_G.score.hu"));
    expect(inModal).toBeLessThan(open);
    // Os nomes vão por textContent; nada de innerHTML com o nome de quem mostrou.
    expect(fn("cpuShowdownGameOver")).not.toMatch(/innerHTML/);
  });
});

describe("P2-028-R5-02: a IA decide sem olhar o que é privado do jogador", () => {
  it("a resposta da IA ao envido é a mesma, tenha você 5 ou 33 pontos, e qualquer mão", () => {
    const resposta = (hu: number, pHand: Card[]) => {
      const p = partida({ envPts: { hu, ai: 29 }, pHand });
      p.st.random = 0.2;
      p.run("TT_G.envChain=['envido'];TT_G.envBet=2;TT_G.envChal='hu';TT_G.lastEnvChal='hu';TT_G.phase='envido_neg';TT_G.turn='ai'");
      p.run("aiRespondEnvido()");
      return JSON.stringify([p.G().envChain, p.G().envBet, p.G().phase, p.G().turn]);
    };
    expect(resposta(5, HU)).toBe(resposta(33, HU_FLOR));
  });

  it("a carta que a IA escolhe não depende da sua mão", () => {
    const escolha = (pHand: Card[]) => {
      const p = partida({ pHand, table: [{ card: cc(4, "Bastos", 4, 1), player: "hu" }] });
      return (p.run("pickCard()") as Card).id;
    };
    expect(escolha(HU)).toBe(escolha(HU_FLOR));
  });

  it("nenhuma função de decisão da IA lê os seus pontos, a sua flor ou as suas cartas", () => {
    for (const name of ["aiTurn", "pickCard", "aiRespondTruco", "aiRespondEnvido", "aiRespondFlor", "aiAdaptiveAggression", "aiCallTruco"]) {
      expect(fn(name), name).not.toMatch(/envPts\.hu|envPts\[|hFlor\.hu|hFlor\[|pHand|huHand|showdown/);
    }
    // aiCallEnvido e aiCallFlor só olham a sua flor depois de a máquina decidir, para aplicar a regra (flor obrigatória).
    for (const name of ["aiCallEnvido", "aiCallFlor"]) expect(fn(name), name).not.toMatch(/envPts\.hu|envPts\[|pHand|huHand/);
  });
});

describe("P2-028-R5-02: nenhuma tela mostra a mão da máquina antes do fim da mão", () => {
  it("na mesa a mão da máquina só aparece de costas", () => {
    const body = fn("renderAICards");
    expect(body).toContain("img.src=CARD_BACK");
    expect(body).not.toMatch(/cimg\(|renderReadableCard|\.rank|\.suit/);
  });

  it("fora o motor da IA, a mesa de costas e as cartas mostradas, ninguém lê a mão da máquina", () => {
    // O arquivo inteiro: quem usa `aiHand` é a IA (decidir e jogar), a distribuição, a mesa (só costas), a rede antiga
    // (applyNetMove, nunca chamada) e as cartas mostradas no fim da mão (cpuFullHand) e ao correr (machineFoldReveal: só a contagem de cartas, ou as cartas de quem cantou Flor / ganhou o Envido). Um leitor novo tem de entrar aqui.
    const readers = new Set<string>();
    for (const m of runtime.matchAll(/aiHand/g)) {
      const before = runtime.slice(0, m.index);
      readers.add(before.slice(before.lastIndexOf("\nfunction ") + 10).split("(")[0]);
    }
    expect([...readers].sort()).toEqual(
      // cpuSaveSnapshot e cpuSaveValidate (PR #62): a partida salva no aparelho guarda e confere a mão da máquina para
      // retomar (a limitação de nascença do jogo contra o computador, descrita no runtime); não mostram nada na tela.
      ["aiPlay", "aiRespondTruco", "aiTurn", "animateDeal", "applyNetMove", "cpuFullHand", "cpuSaveSnapshot", "cpuSaveValidate", "deal", "machineFoldReveal", "pickCard", "renderAICards", "startGame"].sort(),
    );
  });
});
