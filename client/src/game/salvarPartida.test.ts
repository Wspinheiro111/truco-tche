// Salvar e retomar a partida contra a máquina (PR #62, rodada 2), com o MOTOR DE VERDADE do runtime clássico
// (client/public/game-runtime.js): startGame, deal, humanPlay, aiTurn, aiPlay, pickCard, checkRound, handWinner,
// humanTruco, aiRespondTruco, acceptTruco, markAction, guardedTimeout, stepPending e o bloco inteiro da partida salva
// (gravação, validação, retomada, duas abas). De mentira ficam só a tela (document, sons, avisos), o perfil
// (trackStat conta, endGame registra) e o relógio (virtual, para avançar os temporizadores do jogo).
// Cada "página" é um contexto separado; as páginas de um teste dividem o mesmo localStorage, que avisa as outras
// páginas de cada gravação (evento storage), como o navegador faz entre abas.
// Decisão do Will (14/12): retomada restrita e validada: só a partida avulsa contra a máquina, da mesma conta, fora
// de pedido pendente de Truco, Envido ou Flor; torneio fora.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { calcEnvido, isManilha, makeDeck, TARGET_1V1, TRUCO_NAMES, TRUCO_POINTS } from "@shared/gameEngine";
import { CHARS } from "./characters";

const runtime = readFileSync(resolve(process.cwd(), process.env.SALVAR_RUNTIME || "client/public/game-runtime.js"), "utf8");

function fn(name: string): string {
  const start = runtime.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`função ${name} não está no runtime`);
  let depth = 0;
  for (let i = runtime.indexOf("{", start); i < runtime.length; i++) {
    if (runtime[i] === "{") depth++;
    else if (runtime[i] === "}" && --depth === 0) return runtime.slice(start, i + 1);
  }
  throw new Error(`função ${name} sem fim`);
}
// O bloco inteiro da partida salva, como está no runtime (da constante do prazo até o fim de checkSavedGame).
function bloco(): string {
  const a = runtime.indexOf("const CPU_SAVE_TTL=");
  if (a < 0) throw new Error("bloco da partida salva não encontrado");
  return runtime.slice(a, runtime.indexOf("\n// ══", a));
}

const MOTOR = [
  "startGame", "deal", "humanPlay", "aiTurn", "aiPlay", "pickCard", "checkRound", "handWinner", "aiAdaptiveAggression",
  "humanTruco", "aiCallTruco", "aiRespondTruco", "acceptTruco", "trucoAnswerOpen",
  "markAction", "guardedTimeout", "stepPending", "clearPtsReveal", "aiName", "aiNameHtml",
  "cpuFullHand", "cpuProofCards", "cpuShowdownEntry", "cpuReplayPublic",
];

// Mãos fixas: sem Flor e com pontos de Envido baixos (a máquina não canta Envido); a máquina tem manilha (1 de Espadas),
// então aceita o Truco. Com o sorteio em 0,99 a máquina nunca canta Truco nem blefa.
const MAO_HU = ["4-Copas", "5-Espadas", "6-Ouros"];
const MAO_AI = ["1-Espadas", "3-Copas", "2-Bastos"];
const BARALHO = makeDeck();
const carta = (id: string) => {
  const c = BARALHO.find(x => x.id === id);
  if (!c) throw new Error(`carta ${id} não existe`);
  return c;
};
const CHAR = CHARS.find(c => c.id === "gauchao")!;

type Store = { data: Record<string, string>; pages: Page[]; falhaGravar: boolean; gravacoes: number };
type Page = {
  run: (code: string) => any;
  advance: (ms: number) => void;
  now: () => number;
  stats: Array<[string, boolean]>;
  ended: string[];
  toasts: string[];
  shown: string[];
  hist: string[];
  confirmar: boolean;
  perguntas: number;
  deliver: (e: { key: string; newValue: string | null }) => void;
};

function loja(): Store {
  return { data: {}, pages: [], falhaGravar: false, gravacoes: 0 };
}
function logar(store: Store, id: number | string | null) {
  if (id === null) delete store.data.truco_local_user;
  else store.data.truco_local_user = JSON.stringify({ id, name: "Ana" });
}
const salvo = (store: Store) => (store.data.truco_save ? JSON.parse(store.data.truco_save) : null);

function pagina(store: Store, opts: { inicio?: number; mao?: [string[], string[]] } = {}): Page {
  let agora = opts.inicio ?? 1_000_000;
  let seq = 0;
  const timers: Array<{ at: number; seq: number; f: () => void }> = [];
  const listeners: Array<(e: unknown) => void> = [];
  const [mh, ma] = opts.mao ?? [MAO_HU, MAO_AI];
  const p: Page = {
    run: () => undefined, advance: () => {}, now: () => agora, stats: [], ended: [], toasts: [], shown: [], hist: [], confirmar: true, perguntas: 0,
    deliver: e => { timers.push({ at: agora, seq: seq++, f: () => listeners.forEach(l => l(e)) }); },
  };
  const avisar = (key: string, newValue: string | null) => store.pages.filter(o => o !== p).forEach(o => o.deliver({ key, newValue }));
  const localStorage = {
    getItem: (k: string) => (k in store.data ? store.data[k] : null),
    setItem: (k: string, v: string) => {
      if (k === "truco_save" && store.falhaGravar) throw new Error("QuotaExceededError");
      store.data[k] = String(v);
      if (k === "truco_save") store.gravacoes++;
      avisar(k, String(v));
    },
    removeItem: (k: string) => { if (k in store.data) { delete store.data[k]; avisar(k, null); } },
  };
  class FakeDate extends Date { static now() { return agora; } }
  const noop = () => {};
  const node = () => ({
    style: {}, dataset: {}, children: [], textContent: "", innerHTML: "", className: "",
    classList: { add: noop, remove: noop, contains: () => false },
  });
  // Sorteio fixo (0,99): a máquina não canta Truco, não blefa e não sobe; o baralho vem na ordem de MAO_HU e MAO_AI.
  const random = Object.create(Math, { random: { value: () => 0.99 } });
  const ctx: Record<string, unknown> = {
    window: { addEventListener: (t: string, f: (e: unknown) => void) => { if (t === "storage") listeners.push(f); } },
    document: { getElementById: node },
    localStorage, console, Date: FakeDate, Math: random, crypto: { randomUUID },
    setTimeout: (f: () => void, ms?: number) => { timers.push({ at: agora + Math.max(0, Number(ms) || 0), seq: seq++, f }); return seq; },
    clearTimeout: noop, setInterval: noop, clearInterval: noop,
    confirm: () => { p.perguntas++; return p.confirmar; },
    SFX: new Proxy({}, { get: () => noop }), CFG: {}, TT_P: { games: 3, advStats: {} },
    CHARS, TARGET_1v1: TARGET_1V1, TT_TN: TRUCO_NAMES, TT_TP: TRUCO_POINTS, isMan: isManilha, calcEnvido,
    makeDeck: () => [...[...mh, ...ma].map(carta), ...BARALHO.filter(c => !mh.includes(c.id) && !ma.includes(c.id))].map(c => ({ ...c })),
    BRACKET: { currentMatch: null },
    trackStat: (k: string) => { p.stats.push([k, "truco_save" in store.data]); },
    toast: (m: string) => { p.toasts.push(String(m)); }, show: (id: string) => { p.shown.push(id); }, addHist: (m: string) => { p.hist.push(String(m)); },
    setPh: noop, renderAll: noop, renderScores: noop, renderPips: noop, renderSideBtns: noop, updateManoIndicator: noop, bubbleSay: noop,
    slang: () => "", ctxSlang: () => "", showCoachTip: noop, startTimer: noop, stopTimer: noop, aiDelay: (n: number) => n,
    animateDeal: () => 0, analyzeAndCoach: noop, cpuShowdownSync: noop, cpuShowdownReveal: noop, charAvatarHTML: () => "",
    escapeRoomText: (t: string) => String(t), openModal: noop, closeModal: noop, laShowScreen: noop, startOnboarding: noop, hideTrucoCall: noop, playMachineFoldReveal: () => 0,
    TT_G: {},
  };
  vm.createContext(ctx);
  vm.runInContext(
    `var TT_G={};var _gameStart=0;\n${MOTOR.map(fn).join("\n")}\n${bloco()}\n` +
      // O fim da partida de verdade grava XP, moedas, histórico e ELO; aqui registra quem ganhou, com a mesma trava do
      // começo do endGame do runtime (uma vez só; fase e _ended) e a mesma limpeza da gravação.
      "function endGame(w){if(TT_G.phase==='game_over'||TT_G._ended)return;TT_G._ended=true;markAction('fim');TT_G.phase='game_over';__ended(w);cpuSaveDrop();}\n" +
      "function showTrucoModal(){TT_G._trucoAnswered=false;}\n",
    Object.assign(ctx, { __ended: (w: string) => p.ended.push(w) }),
  );
  p.run = code => vm.runInContext(code, ctx);
  p.advance = ms => {
    const fim = agora + ms;
    for (;;) {
      timers.sort((a, b) => a.at - b.at || a.seq - b.seq);
      const t = timers[0];
      if (!t || t.at > fim) break;
      timers.shift();
      agora = Math.max(agora, t.at);
      t.f();
    }
    agora = fim;
  };
  store.pages.push(p);
  return p;
}
const G = (p: Page) => p.run("TT_G");
// Começa uma partida avulsa (personagem do catálogo) e deixa a distribuição terminar.
function comecar(p: Page) {
  p.run(`startGame(CHARS.find(c=>c.id==='${CHAR.id}'))`);
  p.advance(0);
}
// Recarregar a página: uma página nova no mesmo aparelho (mesmo localStorage), que tenta retomar ao abrir.
function recarregar(store: Store, a: Page, confirmar = true): { b: Page; retomou: boolean } {
  store.pages.splice(store.pages.indexOf(a), 1);
  const b = pagina(store, { inicio: a.now() + 5000 });
  b.confirmar = confirmar;
  const retomou = b.run("checkSavedGame()") as boolean;
  return { b, retomou };
}
const ids = (cs: Array<{ id: string }>) => cs.map(c => c.id);
// O que define a partida (o que a retomada tem de devolver igual).
function essencia(g: any) {
  return {
    char: g.char.id, target: g.target, score: { ...g.score }, phase: g.phase, turn: g.turn, mano: g.mano, handMano: g.handMano, handNo: g.handNo,
    pHand: ids(g.pHand), aiHand: ids(g.aiHand), dealt: { hu: ids(g.dealt.hu), ai: ids(g.dealt.ai) },
    table: g.table.map((t: any) => [t.player, t.card.id]), rw: [...g.rw], done: g.done.map((d: any) => [d.hu.id, d.ai.id, d.w]),
    truLvl: g.truLvl, truChal: g.truChal, lastTruChal: g.lastTruChal, envRes: g.envRes, envPts: { ...g.envPts }, hFlor: { ...g.hFlor },
    pfirst: { ...g.pfirst }, owner: g._owner, gid: g._gid,
  };
}

describe("gravação: só em momento estável, apagada a cada decisão (P2-062-01, P2-062-03)", () => {
  it("a partida nova grava no formato v2, com a conta, a partida, a aba e o tempo de jogo", () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    comecar(a);
    const r = salvo(s);
    expect(r).toMatchObject({ v: 2, owner: "7", gid: G(a)._gid, tab: a.run("cpuSaveTab()"), elapsed: 0 });
    expect(r.G).toMatchObject({ phase: "playing", turn: "hu", handNo: 1, target: TARGET_1V1, char: { id: CHAR.id } });
    expect(r.G.pHand.map((c: any) => c.id)).toEqual(MAO_HU);
    // Só a lista fechada de campos: nada de texto do histórico (HTML), nada da tela.
    expect(r.G.hist).toBeUndefined();
    expect(Object.keys(r.G.pHand[0])).toEqual(["id"]);
  });

  it("depois de cada jogada sua e da máquina a gravação acompanha (não só no começo da mão)", () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    comecar(a);
    a.run("humanPlay(0)");
    a.advance(0);
    expect(salvo(s).G.table).toEqual([{ player: "hu", card: { id: MAO_HU[0] } }]);
    expect(salvo(s).G.turn).toBe("ai");
    // A máquina joga (900 ms para pensar e 1100 ms para decidir) e a vaza é apurada (1850 ms).
    a.advance(2000);
    expect(salvo(s)).toBeNull(); // duas cartas na mesa: a vaza está sendo apurada, não há gravação
    a.advance(1850);
    const r = salvo(s).G;
    expect(r.rw).toHaveLength(1);
    expect(r.table).toEqual([]);
    expect(r.done).toHaveLength(1);
  });

  it("toda decisão apaga a gravação ANTES do efeito: nenhuma estatística é contada com uma gravação de antes dela", () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    comecar(a);
    a.run("humanTruco()");
    a.advance(5000);
    a.run("humanPlay(0)");
    a.advance(5000);
    const contadas = a.stats.map(([k]) => k);
    expect(contadas).toContain("trucosCalled");
    expect(contadas).toContain("roundsPlayed");
    // [nome, havia gravação no instante em que a estatística foi contada]
    expect(a.stats.filter(([, havia]) => havia)).toEqual([]);
  });

  it("no meio de um pedido de Truco não há gravação; com o Quero da máquina volta a haver, já valendo Truco", () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    comecar(a);
    a.run("humanTruco()");
    expect(G(a).phase).toBe("truco_neg");
    a.advance(0);
    expect(salvo(s)).toBeNull();
    a.advance(1500); // a máquina responde (tem manilha: Quero)
    expect(G(a).phase).toBe("playing");
    a.advance(0);
    expect(salvo(s).G).toMatchObject({ phase: "playing", truLvl: 2, truChal: "hu", turn: "hu" });
  });

  it("uma gravação agendada por uma decisão anterior não grava o estado de outra (temporizador preso à geração)", () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    comecar(a);
    const antes = s.gravacoes;
    a.run("cpuSaveSchedule()");           // agendada nesta geração
    a.run("TT_G._gen=Symbol('outra')");   // outra decisão foi aceita antes de o agendamento vencer
    a.advance(0);
    expect(s.gravacoes).toBe(antes);
  });

  it("se a gravação falhar (armazenamento cheio), não sobra a gravação velha", () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    comecar(a);
    expect(salvo(s)).not.toBeNull();
    s.falhaGravar = true;
    a.run("humanPlay(0)");
    a.advance(0);
    expect(salvo(s)).toBeNull();
  });

  it("fim de partida: a gravação some e não volta", () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    comecar(a);
    // A máquina está a 1 ponto da meta e tem 1 de Espadas, 3 e 2 contra 4, 5 e 6: ganha a mão e a partida.
    a.run(`TT_G.score.ai=${TARGET_1V1 - 1};saveGameState()`);
    expect(salvo(s).G.score.ai).toBe(TARGET_1V1 - 1);
    for (let i = 0; i < 3 && G(a).phase === "playing"; i++) {
      if (G(a).turn === "hu") a.run("humanPlay(0)");
      a.advance(5000);
    }
    expect(a.ended).toEqual(["ai"]);
    expect(G(a).phase).toBe("game_over");
    expect(salvo(s)).toBeNull();
    a.advance(60_000);
    expect(salvo(s)).toBeNull();
    expect(recarregar(s, a).retomou).toBe(false);
  });
});

describe("retomada: a partida volta igual, só num momento estável (P2-062-02, P2-062-03)", () => {
  it("recarregar com a vez da máquina: a partida volta igual e a máquina joga", () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    comecar(a);
    a.run("humanPlay(0)");
    a.advance(0);
    const antes = essencia(G(a));
    const { b, retomou } = recarregar(s, a);
    expect(retomou).toBe(true);
    expect(b.perguntas).toBe(1);
    expect(essencia(G(b))).toEqual(antes);
    expect(G(b)).toMatchObject({ _ended: false, _handEnding: false, _dealUntil: 0 });
    b.advance(1100 + 1100 + 1850);
    expect(G(b).rw).toHaveLength(1);
    expect(G(b).table).toEqual([]);
  });

  it("recarregar com a sua vez: a partida volta igual e espera a sua jogada", () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    comecar(a);
    const antes = essencia(G(a));
    const { b, retomou } = recarregar(s, a);
    expect(retomou).toBe(true);
    expect(essencia(G(b))).toEqual(antes);
    b.advance(10_000);
    expect(G(b).pHand).toHaveLength(3); // ninguém jogou por você
    b.run("humanPlay(1)");
    expect(G(b).table.map((t: any) => t.card.id)).toEqual([MAO_HU[1]]);
  });

  it("recarregar no meio de um pedido de Truco: nada para retomar (a partida não volta no meio do pedido)", () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    comecar(a);
    a.run("humanTruco()");
    a.advance(0);
    const { b, retomou } = recarregar(s, a);
    expect(retomou).toBe(false);
    expect(b.perguntas).toBe(0);
  });

  it("recarregar durante a apuração da vaza não conta a vaza duas vezes (nem a estatística)", () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    comecar(a);
    a.run("humanPlay(0)");
    a.advance(2000); // a máquina jogou; a vaza está sendo apurada (1850 ms)
    expect(G(a).table).toHaveLength(2);
    const { b, retomou } = recarregar(s, a);
    b.advance(20_000);
    const rodadas = [...a.stats, ...b.stats].filter(([k]) => k === "roundsPlayed").length;
    expect(retomou).toBe(false);
    expect(rodadas).toBe(1);
  });

  it("a duração da partida conta o tempo jogado antes de recarregar (P3)", () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    comecar(a);
    a.advance(60_000);
    a.run("humanPlay(0)");
    a.advance(0);
    expect(salvo(s).elapsed).toBe(60_000);
    const { b } = recarregar(s, a);
    expect(b.now() - (b.run("_gameStart") as number)).toBe(60_000);
  });

  it("recusar a retomada apaga a gravação; a próxima abertura não pergunta de novo", () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    comecar(a);
    const { b, retomou } = recarregar(s, a, false);
    expect(retomou).toBe(false);
    expect(b.perguntas).toBe(1);
    expect(salvo(s)).toBeNull();
  });

  it("gravação com mais de 1 hora, ou com data no futuro, é descartada sem perguntar", () => {
    for (const desvio of [3_600_001, -120_000]) {
      const s = loja(); logar(s, 7);
      const a = pagina(s);
      comecar(a);
      const r = salvo(s); r.ts = a.now() + 5000 - desvio; s.data.truco_save = JSON.stringify(r);
      const { b, retomou } = recarregar(s, a);
      expect(retomou).toBe(false);
      expect(b.perguntas).toBe(0);
      expect(salvo(s)).toBeNull();
    }
  });
});

describe("dono da partida: login, troca de conta e sem conta (P2-062-04)", () => {
  it("outra conta no aparelho: não oferece nem apaga; a dona volta e retoma", () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    comecar(a);
    logar(s, 8);
    const r1 = recarregar(s, a);
    expect(r1.retomou).toBe(false);
    expect(r1.b.perguntas).toBe(0);
    expect(salvo(s)).not.toBeNull();
    logar(s, null);
    const r2 = recarregar(s, r1.b);
    expect(r2.retomou).toBe(false);
    expect(r2.b.perguntas).toBe(0);
    expect(salvo(s)).not.toBeNull();
    logar(s, 7);
    const r3 = recarregar(s, r2.b);
    expect(r3.retomou).toBe(true);
    expect(G(r3.b)._owner).toBe("7");
  });

  it("a conta muda no meio da partida: a partida deixa de ser gravada (nada fica salvo em nome de quem não joga)", () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    comecar(a);
    logar(s, 8);
    a.run("humanPlay(0)");
    a.advance(0);
    expect(salvo(s)).toBeNull();
  });

  it("sem conta a partida nem começa (startGame pede login), e nada é gravado", () => {
    const s = loja();
    const a = pagina(s);
    a.run(`startGame(CHARS[0])`);
    a.advance(0);
    expect(salvo(s)).toBeNull();
    expect(G(a).char).toBeUndefined();
  });
});

describe("validação: a retomada monta um estado novo, só com o que confere (P2-062-05)", () => {
  // Grava uma partida de verdade com a vez da máquina e 1 carta sua na mesa, e devolve a gravação para adulterar.
  function base() {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    comecar(a);
    a.run("humanPlay(0)");
    a.advance(0);
    return { s, a, r: salvo(s) };
  }
  const casos: Array<[string, (r: any) => void]> = [
    ["formato antigo {G, ts}", r => { for (const k of Object.keys(r)) if (k !== "G" && k !== "ts") delete r[k]; }],
    ["versão desconhecida", r => { r.v = 3; }],
    ["personagem fora do catálogo", r => { r.G.char = { id: "hacker", name: "<img src=x onerror=alert(1)>" }; }],
    ["meta diferente da do 1×1", r => { r.G.target = 99; }],
    ["placar na meta (venceria sem jogar)", r => { r.G.score.hu = TARGET_1V1; }],
    ["placar negativo", r => { r.G.score.ai = -3; }],
    ["placar quebrado", r => { r.G.score.hu = 2.5; }],
    ["pedido de Truco pendente", r => { r.G.phase = "truco_neg"; }],
    ["Envido pendente", r => { r.G.phase = "envido_neg"; }],
    ["fim de partida", r => { r.G.phase = "game_over"; }],
    ["vez de ninguém", r => { r.G.turn = "x"; }],
    ["vez de quem já jogou nesta vaza", r => { r.G.turn = "hu"; }],
    ["duas cartas na mesa (vaza sendo apurada)", r => { r.G.table.push({ player: "ai", card: r.G.aiHand.pop() }); }],
    ["carta que não existe no baralho", r => { r.G.pHand[0] = { id: "13-Copas" }; }],
    ["carta duplicada (a mesma na sua mão e na da máquina)", r => { r.G.aiHand[0] = { ...r.G.pHand[0] }; }],
    ["mão que não fecha com as cartas recebidas", r => { r.G.pHand.pop(); }],
    ["mão trocada por cartas melhores", r => { r.G.pHand[0] = { id: "7-Ouros" }; }],
    ["distribuição com carta repetida", r => { r.G.dealt.ai[0] = { ...r.G.dealt.hu[0] }; }],
    ["mão já decidida (duas vazas ganhas)", r => { r.G.rw = ["hu", "hu"]; }],
    ["vazas sem as cartas", r => { r.G.rw = ["hu"]; }],
    ["nível de Truco impossível", r => { r.G.truLvl = 9; }],
    ["canto de Envido desconhecido", r => { r.G.envChain = ["mega_envido"]; }],
    ["campo de controle com outro tipo", r => { r.G.envRes = "sim"; }],
    ["sem dono", r => { delete r.owner; }],
    ["JSON quebrado", r => { r.__quebrar = true; }],
  ];
  for (const [nome, adulterar] of casos) {
    it(`recusa e apaga: ${nome}`, () => {
      const { s, a, r } = base();
      adulterar(r);
      s.data.truco_save = r.__quebrar ? "{isto não é json" : JSON.stringify(r);
      const { b, retomou } = recarregar(s, a);
      expect(retomou).toBe(false);
      expect(b.perguntas).toBe(0);
      expect(salvo(s)).toBeNull();
      expect(G(b).char).toBeUndefined();
    });
  }

  it("o que é calculado não vem da gravação: pontos de Envido e Flor são refeitos das cartas", () => {
    const { s, a, r } = base();
    r.G.envPts = { hu: 33, ai: 0 }; r.G.hFlor = { hu: true, ai: false };
    s.data.truco_save = JSON.stringify(r);
    const { b, retomou } = recarregar(s, a);
    expect(retomou).toBe(true);
    expect(G(b).envPts).toEqual({ hu: calcEnvido(MAO_HU.map(carta)).pts, ai: calcEnvido(MAO_AI.map(carta)).pts });
    expect(G(b).hFlor).toEqual({ hu: false, ai: false });
  });

  it("campos fora da lista não entram no jogo (o histórico em HTML e qualquer outro campo ficam de fora)", () => {
    const { s, a, r } = base();
    r.G.hist = ["<img src=x onerror=alert(1)>"];
    r.G.isOnline = true; r.G.tourney = { uid: 1, round: 0 }; r.G._ended = true; r.G.__proto_hack = 1;
    r.G.replay.push({ type: "script", data: { html: "<b>" } }, { type: "card_played", data: { player: "hu", card: { id: "99-Nada" } } });
    s.data.truco_save = JSON.stringify(r);
    const { b, retomou } = recarregar(s, a);
    expect(retomou).toBe(true);
    const g = G(b);
    expect(g.hist).toEqual([]);
    expect(b.hist).toEqual(["Partida retomada."]);
    expect(g.isOnline).toBe(false);
    expect(g.tourney).toBeUndefined();
    expect(g._ended).toBe(false);
    expect(g.__proto_hack).toBeUndefined();
    expect(g.replay.map((e: any) => e.type)).toEqual(["card_played"]);
    expect(g.char).toBe(b.run(`CHARS.find(c=>c.id==='${CHAR.id}')`)); // o personagem é o do catálogo, não o gravado
  });
});

describe("torneio, chave e online ficam fora (P2-062-06)", () => {
  it("partida de torneio (contexto TT_G.tourney, posto depois do startGame) não é gravada", () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    a.run(`startGame(CHARS[0]);TT_G.tourney={uid:'t1',round:0};`); // como playTourneyRound faz
    a.advance(0);
    a.run("humanPlay(0)");
    a.advance(0);
    expect(salvo(s)).toBeNull();
  });

  it("partida da chave local (BRACKET.currentMatch) não é gravada", () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    a.run(`BRACKET.currentMatch={roundIdx:0,matchIdx:0};startGame(CHARS[0]);`);
    a.advance(0);
    expect(salvo(s)).toBeNull();
  });

  it("estado sem identidade de partida avulsa (online antigo, quem assiste) não é gravado", () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    comecar(a);
    a.run("clearGameSave();TT_G.isOnline=true;saveGameState()");
    expect(salvo(s)).toBeNull();
    a.run("TT_G.isOnline=false;TT_G.spectating=true;saveGameState()");
    expect(salvo(s)).toBeNull();
    a.run("delete TT_G.spectating;TT_G._gid=undefined;saveGameState()");
    expect(salvo(s)).toBeNull();
  });
});

describe("duas abas com a mesma partida", () => {
  it("a aba que retoma fica com a partida; a outra para sem pontuar e não sobrescreve a gravação", () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    comecar(a);
    a.run("humanPlay(0)");
    a.advance(0);
    const b = pagina(s, { inicio: a.now() });
    expect(b.run("checkSavedGame()")).toBe(true);
    a.advance(0); // o aviso do navegador chega à aba A
    expect(G(a)._ended).toBe(true);
    expect(a.run("stepPending()")).toBe(true);
    expect(a.toasts).toContain("Esta partida continuou em outra aba.");
    expect(a.shown).toContain("home");
    const gravacao = s.data.truco_save;
    a.run("saveGameState()");
    a.advance(60_000);
    expect(s.data.truco_save).toBe(gravacao); // A não grava mais
    // B joga a partida até o fim da mão normalmente
    b.advance(1100 + 1100 + 1850);
    expect(G(b).rw).toHaveLength(1);
    expect(salvo(s).tab).toBe(b.run("cpuSaveTab()"));
  });

  it("se a aba A gravar sem ter recebido o aviso, ela percebe que a partida é da outra aba e para", () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    comecar(a);
    const b = pagina(s, { inicio: a.now() });
    expect(b.run("checkSavedGame()")).toBe(true);
    // A ainda não processou o aviso (timers não avançaram) e tenta gravar
    expect(a.run("saveGameState()")).toBe(false);
    expect(G(a)._ended).toBe(true);
    expect(salvo(s).tab).toBe(b.run("cpuSaveTab()"));
  });

  it("a outra aba jogou enquanto a pergunta estava aberta: a retomada não usa a foto velha", () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    comecar(a);
    const b = pagina(s, { inicio: a.now() });
    // enquanto B pergunta, A joga (a gravação some com a decisão)
    b.run("confirm=function(){__jogarEmA();return true;}");
    Object.assign(b.run("this"), { __jogarEmA: () => { a.run("humanPlay(0)"); } });
    expect(b.run("checkSavedGame()")).toBe(false);
    expect(b.toasts).toContain("A partida mudou em outra aba e não pôde ser retomada aqui.");
    expect(G(a)._ended).toBeFalsy();
  });

  it("partidas diferentes em abas diferentes não se derrubam: apagar é só da própria partida", () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    comecar(a);
    const gidA = G(a)._gid;
    const b = pagina(s, { inicio: a.now() });
    comecar(b); // B começa outra partida (startGame limpa a gravação de A e grava a sua)
    a.advance(0);
    expect(G(a)._ended).toBeFalsy();
    const gidB = G(b)._gid;
    expect(salvo(s).gid).toBe(gidB);
    a.run("humanPlay(0)"); // decisão em A: não apaga a gravação de B
    expect(salvo(s).gid).toBe(gidB);
    a.advance(0);
    expect(salvo(s).gid).toBe(gidA); // e a de A, estável, passa a ser a última
  });
});
