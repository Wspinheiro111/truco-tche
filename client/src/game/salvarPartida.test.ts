// Salvar e retomar a partida contra a máquina (PR #62, rodada 3), com o MOTOR DE VERDADE do runtime clássico
// (client/public/game-runtime.js): startGame, deal, humanPlay, aiTurn, aiPlay, pickCard, checkRound, cpuRoundWinner,
// handWinner, Truco, Envido e Flor (cantos, respostas, aumentos, apuração), markAction, guardedTimeout, stepPending,
// endGame (XP, moedas, ELO, histórico) e o bloco inteiro da partida salva (gravação, trava, sessão, validação,
// retomada). De mentira ficam a tela (document, sons, avisos), o servidor (sessão confirmada, histórico no servidor),
// o relógio (virtual, para avançar os temporizadores do jogo) e o navegador: localStorage e Web Locks de um aparelho.
// Cada "página" é um contexto separado; as páginas de um teste dividem o mesmo aparelho (localStorage e travas).
// Fechar ou recarregar uma página solta as travas dela, como o navegador faz.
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
const canto = /const CPU_CANTO=\{[^}]*\};/.exec(runtime)?.[0] ?? "";

const MOTOR = [
  "startGame", "deal", "humanPlay", "aiTurn", "aiPlay", "pickCard", "checkRound", "cpuRoundWinner", "handWinner", "aiAdaptiveAggression",
  "humanTruco", "aiCallTruco", "aiRespondTruco", "acceptTruco", "refuseTruco", "humanRaiseTruco", "trucoAnswerOpen", "cpuTurnAfterTruco", "humanFold", "machineFoldPoints",
  "canHumanEnvido", "humanEnvido", "humanCounter", "resolveEnvido", "afterEnvido", "aiCallEnvido", "aiRespondEnvido",
  "foldBlocked", "canHumanOpenFlor", "canHumanAnswerEnvidoWithFlor", "humanFlor", "resolveFlor", "aiCallFlor", "aiRespondFlor", "envRefusePts", "florRefusePts",
  "cpuEnvidoBet", "cpuNextEnvido", "cpuFlorBet", "cpuNextFlor", "cpuFaltaEnvidoValue", "cpuBetText",
  "showEnvidoReceived", "showEnvidoChallenge", "showFlorChallenge",
  "markAction", "guardedTimeout", "stepPending", "clearPtsReveal", "aiName", "aiNameHtml",
  "cpuFullHand", "cpuProofCards", "cpuShowdownEntry", "cpuReplayPublic",
  // P3-062-R2-03: o fim da partida de verdade (XP, moedas, vitórias, ELO, histórico, gravação e trava).
  "endGame", "addCharStat",
  // P2-062-R2-05: o replay na tela.
  "replayEsc", "replayNum",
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

type Store = {
  data: Record<string, string>; pages: Page[]; travas: Map<string, Page>; semTravas: boolean;
  falhaGravar: boolean; falhaLer: boolean; falhaApagar: boolean; gravacoes: number;
};
type Page = {
  run: (code: string) => any;
  advance: (ms: number) => void;
  now: () => number;
  stats: Array<[string, boolean]>;
  toasts: string[];
  shown: string[];
  hist: string[];
  salvos: any[];          // histórico de partidas (saveMatchHistory)
  servidor: any[];        // partidas enviadas ao servidor (saveMatchToServer)
  perfis: any[];          // perfil gravado (saveP), uma cópia por chamada
  erros: unknown[][];
  confirmar: boolean;
  perguntas: number;
  aoPerguntar: (() => void) | null;
  consultas: string[];    // pedidos ao servidor para saber quem é a conta da sessão (localAuth.profile)
  pendentes: Array<(r: { perfil?: unknown; erro?: unknown }) => void>; // respostas que o teste ainda vai entregar
};

function loja(): Store {
  return { data: {}, pages: [], travas: new Map(), semTravas: false, falhaGravar: false, falhaLer: false, falhaApagar: false, gravacoes: 0 };
}
function logar(store: Store, id: number | string | null) {
  if (id === null) delete store.data.truco_local_user;
  else store.data.truco_local_user = JSON.stringify({ id, name: "Ana" });
}
const chave = (dono: string | number) => `truco_save:${dono}`;
const salvo = (store: Store, dono: string | number = 7) => (store.data[chave(dono)] ? JSON.parse(store.data[chave(dono)]) : null);
const contaAtual = (store: Store): string | null => {
  try { const u = JSON.parse(store.data.truco_local_user ?? "null"); return u ? String(u.id) : null; } catch { return null; }
};
// Promessas (travas, retomada) andam fora do relógio virtual: espera a fila de microtarefas esvaziar.
const esperar = async () => { for (let i = 0; i < 4; i++) await new Promise(r => setImmediate(r)); };

function pagina(store: Store, opts: { inicio?: number; mao?: [string[], string[]]; sessao?: string | null; random?: () => number; baralho?: () => any[] } = {}): Page {
  let agora = opts.inicio ?? 1_000_000;
  let seq = 0;
  const timers: Array<{ at: number; seq: number; f: () => void }> = [];
  const [mh, ma] = opts.mao ?? [MAO_HU, MAO_AI];
  const p: Page = {
    run: () => undefined, advance: () => {}, now: () => agora, stats: [], toasts: [], shown: [], hist: [], salvos: [], servidor: [], perfis: [], erros: [],
    confirmar: true, perguntas: 0, aoPerguntar: null, consultas: [], pendentes: [],
  };
  const gravacao = (k: string) => k.startsWith("truco_save");
  const localStorage = {
    getItem: (k: string) => {
      if (gravacao(k) && store.falhaLer) throw new Error("SecurityError");
      return k in store.data ? store.data[k] : null;
    },
    setItem: (k: string, v: string) => {
      if (gravacao(k) && store.falhaGravar) throw new Error("QuotaExceededError");
      store.data[k] = String(v);
      if (gravacao(k)) store.gravacoes++;
    },
    removeItem: (k: string) => {
      if (gravacao(k) && store.falhaApagar) return; // o aparelho ignora (modo privado, extensão, cota)
      delete store.data[k];
    },
  };
  // Web Locks do aparelho: uma trava por nome; ifAvailable devolve null se outra página a tem. A trava fica com a
  // página até a promessa do callback resolver, ou até a página fechar.
  const locks = {
    request(nome: string, op: { ifAvailable?: boolean }, cb: (l: unknown) => unknown) {
      return (async () => {
        await Promise.resolve();
        const dona = store.travas.get(nome);
        if (dona && dona !== p) return await cb(null);
        if (dona === p) return await cb(null); // a mesma página pedindo de novo sem soltar: o navegador enfileira; ifAvailable não espera
        store.travas.set(nome, p);
        try { return await cb({ name: nome, mode: "exclusive" }); }
        finally { if (store.travas.get(nome) === p) store.travas.delete(nome); }
      })();
    },
  };
  class FakeDate extends Date { static now() { return agora; } }
  const noop = () => {};
  const node = (): any => ({
    style: {}, dataset: {}, children: [], textContent: "", innerHTML: "", className: "",
    classList: { add: noop, remove: noop, contains: () => false }, appendChild: noop, scrollIntoView: noop,
  });
  // Sorteio fixo (0,99): a máquina não canta Truco, não blefa e não sobe; o baralho vem na ordem de MAO_HU e MAO_AI.
  const random = Object.create(Math, { random: { value: opts.random ?? (() => 0.99) } });
  const TT_P = { games: 3, wins: 1, losses: 2, streak: 0, bestStreak: 1, xp: 500, coins: 100, lv: 1, unlocked: [] as string[], advStats: {} as Record<string, number>, charStats: {} };
  let elo = 1000;
  // window.saveLocalUser do runtime (a sessão é de verdade; a tela fica de fora): guarda a conta no aparelho e confirma a
  // sessão (resposta do servidor) ou só avisa (conta vinda de outra aba, evento do armazenamento).
  const window: Record<string, unknown> = {
    addEventListener: noop,
    saveLocalUser: (u: { id?: unknown } | null, origem?: string) => {
      if (u) store.data.truco_local_user = JSON.stringify(u); else delete store.data.truco_local_user;
      const id = u && u.id != null ? String(u.id) : null;
      p.run(`${origem === "outra-aba" ? "cpuSaveSessionLocal" : "cpuSaveSessionChecked"}(${JSON.stringify(id)})`);
    },
  };
  const ctx: Record<string, unknown> = {
    window,
    // O servidor da sessão: cada pedido fica aberto até o teste responder (responder). Sem resposta, a página espera.
    trpcQuery: (caminho: string) => {
      p.consultas.push(caminho);
      return new Promise((ok, falha) => { p.pendentes.push(r => (r.erro !== undefined ? falha(r.erro) : ok(r.perfil))); });
    },
    document: { getElementById: node, querySelector: node, createElement: node },
    navigator: store.semTravas ? {} : { locks },
    localStorage, Date: FakeDate, Math: random, crypto: { randomUUID },
    console: { ...console, error: (...a: unknown[]) => { p.erros.push(a); } },
    setTimeout: (f: () => void, ms?: number) => { timers.push({ at: agora + Math.max(0, Number(ms) || 0), seq: seq++, f }); return seq; },
    clearTimeout: noop, setInterval: noop, clearInterval: noop,
    confirm: () => { p.perguntas++; p.aoPerguntar?.(); return p.confirmar; },
    SFX: new Proxy({}, { get: () => noop }), CFG: {}, TT_P, _coachMode: false,
    CHARS, TARGET_1v1: TARGET_1V1, TT_TN: TRUCO_NAMES, TT_TP: TRUCO_POINTS, isMan: isManilha, calcEnvido,
    makeDeck: opts.baralho ?? (() => [...[...mh, ...ma].map(carta), ...BARALHO.filter(c => !mh.includes(c.id) && !ma.includes(c.id))].map(c => ({ ...c }))),
    BRACKET: { currentMatch: null },
    trackStat: (k: string) => { p.stats.push([k, Boolean(store.data[chave(contaAtual(store) ?? "x")])]); },
    toast: (m: string) => { p.toasts.push(String(m)); }, show: (id: string) => { p.shown.push(id); }, addHist: (m: string) => { p.hist.push(String(m)); },
    fxDealCancel: noop, setPh: noop, renderAll: noop, renderScores: noop, renderPips: noop, renderSideBtns: noop, updateManoIndicator: noop, bubbleSay: noop,
    slang: () => "", ctxSlang: () => "", showCoachTip: noop, startTimer: noop, stopTimer: noop, aiDelay: (n: number) => n,
    animateDeal: () => 0, analyzeAndCoach: noop, cpuShowdownSync: noop, cpuShowdownReveal: noop, cpuShowdownGameOver: noop, charAvatarHTML: () => "",
    escapeRoomText: (t: string) => String(t), openModal: noop, closeModal: noop, laShowScreen: noop, startOnboarding: noop, hideTrucoCall: noop,
    playMachineFoldReveal: () => 0, fxMyFlorVerse: noop, fxOpponentCall: noop, fxEnvidoResult: noop,
    // O fim da partida: perfil, ELO e histórico ficam registrados aqui para o teste conferir (uma vez só).
    initAdvStats: noop, lvlOf: () => 2, claimTourneyRound: () => null, getMyElo: () => elo, calcElo: (a: number, _b: number, w: boolean) => a + (w ? 16 : -16),
    setMyElo: (v: number) => { elo = v; }, updateLeaderboard: noop, checkAchievements: noop, sbSavePlayer: noop,
    saveP: () => { p.perfis.push(JSON.parse(JSON.stringify(TT_P))); },
    saveMatchHistory: (e: unknown) => { p.salvos.push(JSON.parse(JSON.stringify(e))); },
    saveMatchToServer: (...a: unknown[]) => { p.servidor.push(a); },
    TT_G: {},
  };
  vm.createContext(ctx);
  vm.runInContext(
    `var TT_G={};var _gameStart=0;\n${canto}\n${MOTOR.map(fn).join("\n")}\n${bloco()}\n` +
      // A janela do Truco só abre a resposta; o resto da tela não importa aqui.
      "function showTrucoModal(){TT_G._trucoAnswered=false;}\n",
    ctx,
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
  // A sessão conferida pelo servidor ao abrir (checkSession -> saveLocalUser): por padrão, a conta do aparelho.
  const sessao = opts.sessao === undefined ? contaAtual(store) : opts.sessao;
  p.run(`cpuSaveSessionChecked(${JSON.stringify(sessao)})`);
  store.pages.push(p);
  return p;
}
// Fechar a aba (ou recarregar): o navegador solta as travas dela.
function fechar(store: Store, p: Page) {
  store.pages.splice(store.pages.indexOf(p), 1);
  for (const [nome, dona] of [...store.travas]) if (dona === p) store.travas.delete(nome);
}
const G = (p: Page) => p.run("TT_G");
// Começa uma partida avulsa (personagem do catálogo), deixa a distribuição terminar e a trava chegar.
async function comecar(p: Page) {
  p.run(`startGame(CHARS.find(c=>c.id==='${CHAR.id}'))`);
  p.advance(0);
  await esperar();
}
// Recarregar a página: uma página nova no mesmo aparelho, com a sessão conferida, que tenta retomar.
async function recarregar(store: Store, a: Page, confirmar = true, sessao?: string | null): Promise<{ b: Page; retomou: boolean }> {
  fechar(store, a);
  const b = pagina(store, { inicio: a.now() + 5000, sessao });
  b.confirmar = confirmar;
  const retomou = (await b.run("checkSavedGame()")) as boolean;
  return { b, retomou };
}
// O servidor responde ao pedido de sessão mais antigo ainda aberto da página.
async function responder(p: Page, r: { perfil?: unknown; erro?: unknown }) {
  const f = p.pendentes.shift();
  if (!f) throw new Error("nenhum pedido de sessão aberto");
  f(r);
  await esperar();
}
const ids = (cs: Array<{ id: string }>) => cs.map(c => c.id);
const par = (o: any) => ({ hu: o?.hu, ai: o?.ai });
// O que define a partida (o que a retomada tem de devolver igual).
function essencia(g: any) {
  return {
    char: g.char.id, target: g.target, score: par(g.score), phase: g.phase, turn: g.turn, mano: g.mano, handMano: g.handMano, handNo: g.handNo,
    pHand: ids(g.pHand), aiHand: ids(g.aiHand), dealt: { hu: ids(g.dealt.hu), ai: ids(g.dealt.ai) },
    table: g.table.map((t: any) => [t.player, t.card.id]), rw: [...g.rw], done: g.done.map((d: any) => [d.hu.id, d.ai.id, d.w]),
    truLvl: g.truLvl, truChal: g.truChal, lastTruChal: g.lastTruChal, _trucoAnswered: g._trucoAnswered,
    envChain: [...g.envChain], envBet: g.envBet, envChal: g.envChal, lastEnvChal: g.lastEnvChal, envRes: g.envRes, envWinner: g.envWinner ?? null,
    florChain: [...g.florChain], flBet: g.flBet, florChal: g.florChal, florSung: par(g.florSung),
    envPts: par(g.envPts), hFlor: par(g.hFlor), trucoPendEnv: !!g.trucoPendEnv, pfirst: par(g.pfirst),
    showdown: (g.showdown || []).map((e: any) => [e.who, e.kind, e.points, ids(e.cards), !!e.shown]),
    owner: g._owner, gid: g._gid,
  };
}

describe("gravação: uma por conta, só em momento estável, apagada a cada decisão", () => {
  it("a partida nova grava em truco_save:<conta>, no formato v2, com a conta, a partida, a aba e o tempo de jogo", async () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    await comecar(a);
    const r = salvo(s);
    expect(r).toMatchObject({ v: 2, owner: "7", gid: G(a)._gid, tab: a.run("cpuSaveTab()"), elapsed: 0 });
    expect(r.G).toMatchObject({ phase: "playing", turn: "hu", handNo: 1, target: TARGET_1V1, char: { id: CHAR.id } });
    expect(r.G.pHand.map((c: any) => c.id)).toEqual(MAO_HU);
    expect(s.data.truco_save).toBeUndefined(); // a chave única das rodadas 1 e 2 não é mais usada
    // Só a lista fechada de campos: nada de texto do histórico (HTML), nada da tela.
    expect(r.G.hist).toBeUndefined();
    expect(Object.keys(r.G.pHand[0])).toEqual(["id"]);
    // A aba que joga segura a trava da conta.
    expect(s.travas.get("truco-cpu-save:7")).toBe(a);
  });

  it("depois de cada jogada sua e da máquina a gravação acompanha (não só no começo da mão)", async () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    await comecar(a);
    a.run("humanPlay(0)");
    a.advance(0);
    expect(salvo(s).G.table).toEqual([{ player: "hu", card: { id: MAO_HU[0] } }]);
    expect(salvo(s).G.turn).toBe("ai");
    a.advance(2000);
    expect(salvo(s)).toBeNull(); // duas cartas na mesa: a vaza está sendo apurada, não há gravação
    a.advance(1850);
    const r = salvo(s).G;
    expect(r.rw).toHaveLength(1);
    expect(r.table).toEqual([]);
    expect(r.done).toHaveLength(1);
  });

  it("toda decisão apaga a gravação ANTES do efeito: nenhuma estatística é contada com uma gravação de antes dela", async () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    await comecar(a);
    a.run("humanTruco()");
    a.advance(5000);
    a.run("humanPlay(0)");
    a.advance(5000);
    const contadas = a.stats.map(([k]) => k);
    expect(contadas).toContain("trucosCalled");
    expect(contadas).toContain("roundsPlayed");
    expect(a.stats.filter(([, havia]) => havia)).toEqual([]);
  });

  it("no meio de um pedido de Truco não há gravação; com o Quero da máquina volta a haver, já valendo Truco", async () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    await comecar(a);
    a.run("humanTruco()");
    expect(G(a).phase).toBe("truco_neg");
    a.advance(0);
    expect(salvo(s)).toBeNull();
    a.advance(1500);
    expect(G(a).phase).toBe("playing");
    a.advance(0);
    expect(salvo(s).G).toMatchObject({ phase: "playing", truLvl: 2, truChal: "hu", turn: "hu", _trucoAnswered: true });
  });

  it("uma gravação agendada por uma decisão anterior não grava o estado de outra (temporizador preso à geração)", async () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    await comecar(a);
    const antes = s.gravacoes;
    a.run("cpuSaveSchedule()");
    a.run("TT_G._gen=Symbol('outra')");
    a.advance(0);
    expect(s.gravacoes).toBe(antes);
  });

  it("se a gravação falhar (armazenamento cheio), não sobra a gravação velha", async () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    await comecar(a);
    expect(salvo(s)).not.toBeNull();
    s.falhaGravar = true;
    a.run("humanPlay(0)");
    a.advance(0);
    expect(salvo(s)).toBeNull();
  });

  it("navegador sem Web Locks: a partida não é salva (nunca duas abas com a mesma partida)", async () => {
    const s = loja(); logar(s, 7); s.semTravas = true;
    const a = pagina(s);
    await comecar(a);
    a.run("humanPlay(0)");
    a.advance(0);
    expect(salvo(s)).toBeNull();
    expect(a.run("saveGameState()")).toBe(false);
  });
});

describe("falhas do aparelho ao ler e apagar não são silenciosas (P3-062-R2-01)", () => {
  it("o aparelho não deixa apagar: a gravação vira uma gravação morta, que a retomada descarta sem perguntar", async () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    await comecar(a);
    s.falhaApagar = true;
    a.run("humanTruco()"); // decisão: apaga a gravação antes do efeito
    expect(salvo(s)).toEqual({ v: 2, dead: true });
    const { b, retomou } = await recarregar(s, a);
    expect(retomou).toBe(false);
    expect(b.perguntas).toBe(0);
  });

  // P2-062-R3-01: com a gravação válida que não pode ser invalidada, a decisão é bloqueada ANTES de qualquer efeito.
  // A partida para sem contar a jogada; a gravação continua sendo a do momento antes da decisão, e retoma dali.
  it("nem apagar nem invalidar: a jogada não acontece, a partida para e a gravação de antes continua retomável", async () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    await comecar(a);
    const velha = s.data[chave(7)];
    const antes = essencia(G(a));
    s.falhaApagar = true; s.falhaGravar = true;
    a.run("humanPlay(0)");
    // Nada da jogada aconteceu: a carta segue na mão, a mesa vazia, nenhum ponto, nenhuma estatística.
    expect(ids(G(a).pHand)).toEqual(antes.pHand);
    expect(G(a).table).toEqual([]);
    expect(a.stats).toEqual([]);
    expect(par(G(a).score)).toEqual(antes.score);
    expect(G(a)._ended).toBe(true);
    expect(a.toasts).toContain(a.run("CPU_SAVE_MSG_DEVICE"));
    expect(a.shown).toContain("home");
    expect(a.erros.flat().join(" ")).toMatch(/não deixou apagar/);
    expect(s.data[chave(7)]).toBe(velha);
    await esperar(); // o navegador solta a trava logo depois (a promessa da trava termina)
    expect(s.travas.size).toBe(0); // a trava foi solta na hora
    // O relógio anda: a máquina não joga, nada termina, nada é gravado nem enviado.
    a.advance(20000);
    expect(G(a).table).toEqual([]);
    expect(a.salvos).toEqual([]);
    expect(a.servidor).toEqual([]);
    expect(a.run("stepPending()")).toBe(true);
    expect(s.data[chave(7)]).toBe(velha);
    // A página fecha logo em seguida; o aparelho volta a deixar gravar e apagar; a retomada devolve o estado de antes.
    s.falhaApagar = false; s.falhaGravar = false;
    const { b, retomou } = await recarregar(s, a);
    expect(retomou).toBe(true);
    expect(essencia(G(b))).toEqual({ ...antes });
    expect(b.stats).toEqual([]);
    // E segue a partir dali, uma vez só: a jogada conta uma vez.
    b.run("humanPlay(0)");
    b.advance(0);
    expect(G(b).table.filter((t: any) => t.player === "hu")).toHaveLength(1);
    expect(salvo(s).G.table).toHaveLength(1);
  });

  it("nem apagar nem invalidar numa decisão da máquina: a máquina não joga e a partida para", async () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    await comecar(a);
    a.run("humanPlay(0)");
    a.advance(0);
    const velha = s.data[chave(7)];
    const mesa = G(a).table.length;
    s.falhaApagar = true; s.falhaGravar = true;
    a.advance(5000); // a vez da máquina
    expect(G(a).table).toHaveLength(mesa);
    expect(G(a)._ended).toBe(true);
    expect(s.data[chave(7)]).toBe(velha);
    await esperar(); // o navegador solta a trava logo depois (a promessa da trava termina)
    expect(s.travas.size).toBe(0);
  });

  it("controle: só apagar falha, mas invalidar funciona: a jogada acontece (sem bloqueio indevido)", async () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    await comecar(a);
    s.falhaApagar = true;
    a.run("humanPlay(0)");
    expect(G(a).table).toHaveLength(1);
    expect(G(a)._ended).toBeFalsy();
    expect(a.toasts).not.toContain(a.run("CPU_SAVE_MSG_DEVICE"));
  });

  it("o aparelho não deixa ler: não grava, não oferece e não apaga (nem 'não há', nem 'há')", async () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    await comecar(a);
    a.run("humanPlay(0)");
    a.advance(0);
    const antes = s.data[chave(7)];
    s.falhaLer = true;
    expect(a.run("saveGameState()")).toBe(false);
    fechar(s, a);
    const b = pagina(s, { inicio: a.now() + 1000 });
    expect(await b.run("checkSavedGame()")).toBe(false);
    expect(b.perguntas).toBe(0);
    expect(s.data[chave(7)]).toBe(antes);
    s.falhaLer = false;
    expect(await b.run("checkSavedGame()")).toBe(true); // voltou a ler: a partida estava lá
  });
});

describe("fim de partida com o endGame de verdade (P3-062-R2-03)", () => {
  it("XP, moedas, vitórias, ELO e histórico contados uma vez; a gravação some e a trava solta", async () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    await comecar(a);
    a.run(`TT_G.score.ai=${TARGET_1V1 - 1};saveGameState()`);
    expect(salvo(s).G.score.ai).toBe(TARGET_1V1 - 1);
    const perfil0 = a.run("JSON.parse(JSON.stringify(TT_P))");
    for (let i = 0; i < 3 && G(a).phase === "playing"; i++) {
      if (G(a).turn === "hu") a.run("humanPlay(0)");
      a.advance(5000);
    }
    expect(G(a).phase).toBe("game_over");
    expect(a.perfis).toHaveLength(1);
    expect(a.perfis[0]).toMatchObject({ games: perfil0.games + 1, losses: perfil0.losses + 1, wins: perfil0.wins, xp: perfil0.xp + 30, coins: perfil0.coins + 10, streak: 0 });
    expect(a.salvos).toHaveLength(1);
    expect(a.salvos[0]).toMatchObject({ charName: CHAR.name, result: "lose", score: `0×${TARGET_1V1}` });
    expect(a.servidor).toHaveLength(1);
    expect(a.run("getMyElo()")).toBe(1000 - 16);
    expect(salvo(s)).toBeNull();
    await esperar();
    expect(s.travas.has("truco-cpu-save:7")).toBe(false);
    a.run(`endGame('hu')`); // chamada repetida: nada conta de novo
    a.advance(60_000);
    expect(a.perfis).toHaveLength(1);
    expect(salvo(s)).toBeNull();
    expect((await recarregar(s, a)).retomou).toBe(false);
  });

  it("partida retomada até o fim: conta uma vez, com a duração de antes de recarregar e o replay reconstruído", async () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    await comecar(a);
    a.advance(60_000);
    a.run(`TT_G.score.ai=${TARGET_1V1 - 1}`); // a máquina leva esta mão (manilha, 3 e 2 contra 4, 5 e 6) e a partida
    a.run("humanPlay(0)");
    a.advance(0);
    const { b, retomou } = await recarregar(s, a);
    expect(retomou).toBe(true);
    for (let i = 0; i < 6 && G(b).phase === "playing"; i++) {
      if (G(b).turn === "hu") b.run("humanPlay(0)");
      b.advance(5000);
    }
    expect(G(b).phase).toBe("game_over");
    expect([...a.perfis, ...b.perfis]).toHaveLength(1);
    expect([...a.salvos, ...b.salvos]).toHaveLength(1);
    const dur = Number(String(b.salvos[0].duration).replace("s", ""));
    expect(dur).toBeGreaterThanOrEqual(65); // 60 s antes de recarregar + o que se jogou depois
    // O replay que vai para o histórico é o reconstruído: só os tipos conhecidos, cartas só com o que o jogo usa.
    for (const ev of b.salvos[0].replay.events) {
      expect(["card_played", "round_end", "hand_end", "showdown"]).toContain(ev.type);
      expect(Object.keys(ev).sort()).toEqual(["data", "rw", "score", "ts", "type"]);
    }
    await esperar();
    expect(s.travas.size).toBe(0);
  });
});

describe("retomada: a partida volta igual, só num momento estável", () => {
  it("recarregar com a vez da máquina: a partida volta igual e a máquina joga", async () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    await comecar(a);
    a.run("humanPlay(0)");
    a.advance(0);
    const antes = essencia(G(a));
    const { b, retomou } = await recarregar(s, a);
    expect(retomou).toBe(true);
    expect(b.perguntas).toBe(1);
    expect(essencia(G(b))).toEqual(antes);
    expect(G(b)).toMatchObject({ _ended: false, _handEnding: false, _dealUntil: 0 });
    // A gravação já é da aba nova, antes de a partida andar.
    expect(salvo(s).tab).toBe(b.run("cpuSaveTab()"));
    expect(s.travas.get("truco-cpu-save:7")).toBe(b);
    b.advance(1100 + 1100 + 1850);
    expect(G(b).rw).toHaveLength(1);
    expect(G(b).table).toEqual([]);
  });

  it("recarregar com a sua vez: a partida volta igual e espera a sua jogada", async () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    await comecar(a);
    const antes = essencia(G(a));
    const { b, retomou } = await recarregar(s, a);
    expect(retomou).toBe(true);
    expect(essencia(G(b))).toEqual(antes);
    b.advance(10_000);
    expect(G(b).pHand).toHaveLength(3);
    b.run("humanPlay(1)");
    expect(G(b).table.map((t: any) => t.card.id)).toEqual([MAO_HU[1]]);
  });

  it("recarregar no meio de um pedido de Truco: nada para retomar", async () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    await comecar(a);
    a.run("humanTruco()");
    a.advance(0);
    const { b, retomou } = await recarregar(s, a);
    expect(retomou).toBe(false);
    expect(b.perguntas).toBe(0);
  });

  it("recarregar durante a apuração da vaza não conta a vaza duas vezes (nem a estatística)", async () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    await comecar(a);
    a.run("humanPlay(0)");
    a.advance(2000);
    expect(G(a).table).toHaveLength(2);
    const { b, retomou } = await recarregar(s, a);
    b.advance(20_000);
    const rodadas = [...a.stats, ...b.stats].filter(([k]) => k === "roundsPlayed").length;
    expect(retomou).toBe(false);
    expect(rodadas).toBe(1);
  });

  it("a duração da partida conta o tempo jogado antes de recarregar", async () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    await comecar(a);
    a.advance(60_000);
    a.run("humanPlay(0)");
    a.advance(0);
    expect(salvo(s).elapsed).toBe(60_000);
    const { b } = await recarregar(s, a);
    expect(b.now() - (b.run("_gameStart") as number)).toBe(60_000);
  });

  it("recusar a retomada apaga a gravação e solta a trava; a próxima abertura não pergunta de novo", async () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    await comecar(a);
    const r1 = await recarregar(s, a, false);
    expect(r1.retomou).toBe(false);
    expect(r1.b.perguntas).toBe(1);
    expect(salvo(s)).toBeNull();
    expect(s.travas.size).toBe(0);
    const r2 = await recarregar(s, r1.b);
    expect(r2.b.perguntas).toBe(0);
  });

  it("gravação com mais de 1 hora, ou com data no futuro, é descartada sem perguntar", async () => {
    for (const desvio of [3_600_001, -120_000]) {
      const s = loja(); logar(s, 7);
      const a = pagina(s);
      await comecar(a);
      const r = salvo(s); r.ts = a.now() + 5000 - desvio; s.data[chave(7)] = JSON.stringify(r);
      const { b, retomou } = await recarregar(s, a);
      expect(retomou).toBe(false);
      expect(b.perguntas).toBe(0);
      expect(salvo(s)).toBeNull();
    }
  });
});

describe("sessão confirmada pelo servidor antes de oferecer (P2-062-R2-03)", () => {
  // Como a página abre: o evento load marca CPU_SAVE_LOADED e chama cpuSaveMaybeOffer; checkSession chama
  // saveLocalUser, que chama cpuSaveSessionChecked. A oferta só sai com os dois, em qualquer ordem, uma vez.
  async function preparar() {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    await comecar(a);
    fechar(s, a);
    return { s, at: a.now() + 5000 };
  }

  it("abre antes da sessão: nada é oferecido até o servidor confirmar a conta; depois, uma pergunta só", async () => {
    const { s, at } = await preparar();
    const b = pagina(s, { inicio: at, sessao: undefined as any });
    b.run("CPU_SAVE_SESSION=undefined;CPU_SAVE_OFFERED=false;CPU_SAVE_LOADED=true;cpuSaveMaybeOffer()");
    await esperar();
    expect(b.perguntas).toBe(0);
    b.run("cpuSaveSessionChecked('7')");
    await esperar();
    expect(b.perguntas).toBe(1);
    expect(G(b)._owner).toBe("7");
    b.run("cpuSaveSessionChecked('7')"); // a sessão conferida de novo (login, outra aba): não pergunta outra vez
    await esperar();
    expect(b.perguntas).toBe(1);
  });

  it("sessão confirmada antes de a página terminar de abrir: a oferta espera o load", async () => {
    const { s, at } = await preparar();
    const b = pagina(s, { inicio: at });
    await esperar();
    expect(b.perguntas).toBe(0);
    b.run("CPU_SAVE_LOADED=true;cpuSaveMaybeOffer()");
    await esperar();
    expect(b.perguntas).toBe(1);
  });

  it("sessão expirada (o servidor não reconhece mais a conta): não oferece e não apaga; a dona entra de novo e retoma", async () => {
    const { s, at } = await preparar();
    const b = pagina(s, { inicio: at, sessao: null }); // checkSession falhou: saveLocalUser(null)
    b.run("CPU_SAVE_LOADED=true;cpuSaveMaybeOffer()");
    await esperar();
    expect(await b.run("checkSavedGame()")).toBe(false);
    expect(b.perguntas).toBe(0);
    expect(salvo(s)).not.toBeNull();
    b.run("cpuSaveSessionChecked('7')"); // entrou de novo
    await esperar();
    expect(b.perguntas).toBe(1);
  });

  it("o aparelho diz conta 7, o servidor confirma a 8: a partida da 7 não é oferecida nem apagada", async () => {
    const { s, at } = await preparar();
    const b = pagina(s, { inicio: at, sessao: "8" });
    expect(await b.run("checkSavedGame()")).toBe(false);
    expect(b.perguntas).toBe(0);
    expect(salvo(s, 7)).not.toBeNull();
  });

  // P2-062-R3-02: a partida da conta anterior para na hora, sem pontuar, e a gravação dela fica para ela.
  it("a sessão muda no meio da partida: a partida para sem pontuar, solta a trava e a gravação fica para a dona", async () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    await comecar(a);
    a.run("humanPlay(0)");
    a.advance(0);
    const velha = s.data[chave(7)];
    a.run("cpuSaveSessionChecked(null)"); // saiu (nesta aba ou em outra)
    expect(G(a)._ended).toBe(true);
    expect(a.toasts).toContain(a.run("CPU_SAVE_MSG_ACCOUNT"));
    await esperar(); // o navegador solta a trava logo depois (a promessa da trava termina)
    expect(s.travas.size).toBe(0);
    a.advance(20000);
    expect(a.salvos).toEqual([]);
    expect(a.servidor).toEqual([]);
    expect(a.perfis).toEqual([]);
    expect(s.data[chave(7)]).toBe(velha);
    // A dona volta (nesta ou noutra aba) e retoma de onde parou.
    const { b, retomou } = await recarregar(s, a);
    expect(retomou).toBe(true);
    expect(G(b).table).toHaveLength(1);
  });

  it("outra conta é confirmada no meio da partida: nada vai para a conta nova, nem a gravação da 7 é tocada", async () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    await comecar(a);
    const velha = s.data[chave(7)];
    logar(s, 8);
    a.run("cpuSaveSessionChecked('8')");
    expect(G(a)._ended).toBe(true);
    a.run("humanPlay(0)"); // a tela antiga ainda recebe um toque: não faz nada
    a.advance(20000);
    expect(G(a).table).toEqual([]);
    expect(a.stats).toEqual([]);
    expect(a.servidor).toEqual([]);
    expect(s.data[chave(7)]).toBe(velha);
    expect(salvo(s, 8)).toBeNull();
  });

  it("a conta do aparelho muda sem o servidor saber ainda: o fim de partida não dá resultado à outra conta", async () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    await comecar(a);
    logar(s, 8); // trocou em outra aba; esta página ainda não ouviu nada
    a.run(`TT_G.score.hu=${TARGET_1V1}`);
    a.run("endGame()");
    expect(G(a).phase).not.toBe("game_over");
    expect(G(a)._ended).toBe(true);
    expect(a.salvos).toEqual([]);
    expect(a.servidor).toEqual([]);
    expect(a.perfis).toEqual([]);
    expect(a.toasts).toContain(a.run("CPU_SAVE_MSG_ACCOUNT"));
    await esperar(); // o navegador solta a trava logo depois (a promessa da trava termina)
    expect(s.travas.size).toBe(0);
  });

  it("a conta do aparelho muda sem aviso a esta aba: a próxima decisão não acontece e a partida para", async () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    await comecar(a);
    const velha = s.data[chave(7)];
    logar(s, 8);
    a.run("humanPlay(0)");
    expect(G(a).table).toEqual([]);
    expect(G(a)._ended).toBe(true);
    expect(a.stats).toEqual([]);
    expect(a.toasts).toContain(a.run("CPU_SAVE_MSG_ACCOUNT"));
    expect(s.data[chave(7)]).toBe(velha); // a gravação da 7 fica para ela
    await esperar();
    expect(s.travas.size).toBe(0);
  });

  it("aviso de outra aba (evento do armazenamento) não confirma a conta: sem trava e sem retomada até o servidor responder", async () => {
    const { s, at } = await preparar();
    const b = pagina(s, { inicio: at, sessao: undefined as any });
    b.run("CPU_SAVE_SESSION=undefined;CPU_SAVE_OFFERED=false;CPU_SAVE_LOADED=true");
    b.run("window.saveLocalUser({id:7,name:'Ana'},'outra-aba')");
    await esperar();
    expect(b.run("CPU_SAVE_SESSION")).toBeUndefined(); // por conferir: a identidade do armazenamento não é confirmação
    expect(b.consultas).toEqual(["localAuth.profile"]); // e a página pergunta ao servidor, uma vez
    expect(b.perguntas).toBe(0);
    expect(s.travas.size).toBe(0);
    await responder(b, { perfil: { id: 7, name: "Ana" } }); // quem confirma é o servidor
    expect(b.run("CPU_SAVE_SESSION")).toBe("7");
    expect(b.perguntas).toBe(1);
  });

  it("aviso de outra aba com a MESMA conta já confirmada: a partida segue (sem parada falsa)", async () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    await comecar(a);
    a.run("cpuSaveSessionLocal('7')");
    expect(G(a)._ended).toBeFalsy();
    a.run("humanPlay(0)");
    a.advance(0);
    expect(salvo(s).G.table).toHaveLength(1);
  });

  it("aviso de outra aba com outra conta: a partida para e solta a trava", async () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    await comecar(a);
    logar(s, 8);
    a.run("cpuSaveSessionLocal('8')");
    expect(G(a)._ended).toBe(true);
    await esperar(); // o navegador solta a trava logo depois (a promessa da trava termina)
    expect(s.travas.size).toBe(0);
    expect(salvo(s, 7)).not.toBeNull();
  });

  it("partida começada antes de o servidor confirmar a conta: não pega a trava nem apaga nada até a confirmação", async () => {
    const s = loja(); logar(s, 7);
    s.data[chave(7)] = JSON.stringify({ v: 2, dead: true });
    const a = pagina(s, { sessao: undefined as any });
    a.run("CPU_SAVE_SESSION=undefined");
    await comecar(a);
    expect(s.travas.size).toBe(0);
    expect(salvo(s)).toEqual({ v: 2, dead: true });
    expect(G(a)._claimWait).toBe(true);
    a.run("cpuSaveSessionChecked('7')");
    await esperar();
    expect(s.travas.get("truco-cpu-save:7")).toBe(a);
    expect(salvo(s).gid).toBe(G(a)._gid);
  });

  it("partida começada antes da confirmação e o servidor confirma outra conta: nada é tocado e a partida para", async () => {
    const s = loja(); logar(s, 7);
    const dela = JSON.stringify({ v: 2, dead: true });
    s.data[chave(7)] = dela;
    const a = pagina(s, { sessao: undefined as any });
    a.run("CPU_SAVE_SESSION=undefined");
    await comecar(a);
    a.run("cpuSaveSessionChecked('8')");
    await esperar();
    expect(s.travas.size).toBe(0);
    expect(s.data[chave(7)]).toBe(dela);
    expect(G(a)._ended).toBe(true);
  });

  it("a sessão muda enquanto a pergunta está aberta: não retoma e solta a trava", async () => {
    const { s, at } = await preparar();
    const b = pagina(s, { inicio: at });
    b.aoPerguntar = () => { b.run("cpuSaveSessionChecked(null)"); };
    expect(await b.run("checkSavedGame()")).toBe(false);
    expect(b.toasts).toContain("A partida mudou e não pôde ser retomada.");
    expect(G(b).char).toBeUndefined();
    expect(s.travas.size).toBe(0);
  });
});

describe("uma gravação por conta: contas diferentes no mesmo aparelho (P2-062-R2-02)", () => {
  it("a conta B começa e termina uma partida: a gravação de A fica intacta, e A volta e retoma", async () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    await comecar(a);
    a.run("humanPlay(0)");
    a.advance(0);
    const gravA = s.data[chave(7)];
    fechar(s, a);
    logar(s, 8);
    const b = pagina(s, { inicio: a.now() + 1000 });
    expect(await b.run("checkSavedGame()")).toBe(false); // nada da 8; a da 7 nem é lida
    expect(b.perguntas).toBe(0);
    await comecar(b);
    expect(salvo(s, 8).owner).toBe("8");
    expect(s.data[chave(7)]).toBe(gravA);
    b.run(`TT_G.score.ai=${TARGET_1V1 - 1}`);
    for (let i = 0; i < 3 && G(b).phase === "playing"; i++) {
      if (G(b).turn === "hu") b.run("humanPlay(0)");
      b.advance(5000);
    }
    expect(G(b).phase).toBe("game_over");
    expect(salvo(s, 8)).toBeNull();
    expect(s.data[chave(7)]).toBe(gravA);
    fechar(s, b);
    logar(s, 7);
    const c = pagina(s, { inicio: b.now() + 1000 });
    expect(await c.run("checkSavedGame()")).toBe(true);
    expect(essencia(G(c)).gid).toBe(JSON.parse(gravA).gid);
  });

  it("sem conta e com outra conta: não oferece nem apaga; a dona volta e retoma", async () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    await comecar(a);
    logar(s, 8);
    const r1 = await recarregar(s, a);
    expect(r1.retomou).toBe(false);
    expect(r1.b.perguntas).toBe(0);
    expect(salvo(s)).not.toBeNull();
    logar(s, null);
    const r2 = await recarregar(s, r1.b);
    expect(r2.retomou).toBe(false);
    expect(salvo(s)).not.toBeNull();
    logar(s, 7);
    const r3 = await recarregar(s, r2.b);
    expect(r3.retomou).toBe(true);
    expect(G(r3.b)._owner).toBe("7");
  });

  it("a gravação de uma conta posta na chave de outra não é retomada (o dono gravado tem de ser a conta da chave)", async () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    await comecar(a);
    s.data[chave(8)] = s.data[chave(7)];
    delete s.data[chave(7)];
    logar(s, 8);
    const { b, retomou } = await recarregar(s, a);
    expect(retomou).toBe(false);
    expect(b.perguntas).toBe(0);
    expect(salvo(s, 8)).toBeNull(); // inválida para a 8: descartada
  });

  it("a chave única antiga (truco_save, rodadas 1 e 2) é apagada sem ser lida", async () => {
    const s = loja(); logar(s, 7);
    s.data.truco_save = JSON.stringify({ v: 2, owner: "7", gid: "g", tab: "t", ts: 1_000_000, elapsed: 0, G: {} });
    const a = pagina(s);
    expect(await a.run("checkSavedGame()")).toBe(false);
    expect(a.perguntas).toBe(0);
    expect(s.data.truco_save).toBeUndefined();
  });

  it("sem conta a partida nem começa (startGame pede login), e nada é gravado", async () => {
    const s = loja();
    const a = pagina(s);
    a.run(`startGame(CHARS[0])`);
    a.advance(0);
    await esperar();
    expect(Object.keys(s.data).filter(k => k.startsWith("truco_save"))).toEqual([]);
    expect(G(a).char).toBeUndefined();
  });
});

describe("abas: exclusão mútua pela trava da conta (P2-062-R2-01)", () => {
  it("com a partida aberta na aba A, a aba B não retoma, não pergunta e não mexe na gravação; A segue gravando", async () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    await comecar(a);
    a.run("humanPlay(0)");
    a.advance(0);
    const b = pagina(s, { inicio: a.now() });
    expect(await b.run("checkSavedGame()")).toBe(false);
    expect(b.perguntas).toBe(0);
    expect(b.toasts).toContain("Sua partida inacabada está aberta em outra aba.");
    expect(G(b).char).toBeUndefined();
    expect(salvo(s).tab).toBe(a.run("cpuSaveTab()"));
    a.advance(1100 + 1100 + 1850);
    expect(salvo(s).G.rw).toHaveLength(1); // A continua dona e gravando
    expect(salvo(s).tab).toBe(a.run("cpuSaveTab()"));
  });

  it("duas abas abrem ao mesmo tempo e as duas pedem a retomada: só uma retoma, a outra é avisada", async () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    await comecar(a);
    a.run("humanPlay(0)");
    a.advance(0);
    fechar(s, a);
    const b = pagina(s, { inicio: a.now() + 1000 });
    const c = pagina(s, { inicio: a.now() + 1000 });
    const [rb, rc] = await Promise.all([b.run("checkSavedGame()"), c.run("checkSavedGame()")]);
    expect([rb, rc].filter(Boolean)).toHaveLength(1);
    const [dona, outra] = rb ? [b, c] : [c, b];
    expect(outra.toasts).toContain("Sua partida inacabada está aberta em outra aba.");
    expect(outra.perguntas).toBe(0);
    expect(G(outra).char).toBeUndefined();
    expect(salvo(s).tab).toBe(dona.run("cpuSaveTab()"));
    expect(s.travas.get("truco-cpu-save:7")).toBe(dona);
    // A dona joga normalmente; a outra não tem partida.
    dona.advance(1100 + 1100 + 1850);
    expect(G(dona).rw).toHaveLength(1);
  });

  it("a trava, não o aviso do navegador: sem nenhum evento storage entre as abas, a partida nunca fica em duas", async () => {
    // Este aparelho de teste não entrega evento storage nenhum (como um aviso atrasado ou perdido).
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    await comecar(a);
    const b = pagina(s, { inicio: a.now() });
    for (let i = 0; i < 3; i++) {
      expect(await b.run("checkSavedGame()")).toBe(false);
      if (G(a).turn === "hu" && G(a).phase === "playing") a.run("humanPlay(0)");
      a.advance(4000);
    }
    expect(G(b).char).toBeUndefined();
    expect(salvo(s)?.tab ?? a.run("cpuSaveTab()")).toBe(a.run("cpuSaveTab()"));
    // A fecha: a trava solta e B retoma de onde A parou.
    const antes = salvo(s);
    fechar(s, a);
    if (antes) {
      expect(await b.run("checkSavedGame()")).toBe(true);
      expect(G(b)._gid).toBe(antes.gid);
    }
  });

  it("a trava chega depois de outra aba ter começado uma partida nova: a retomada não acontece", async () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    await comecar(a);
    fechar(s, a);
    const c = pagina(s, { inicio: a.now() + 1000 });
    const b = pagina(s, { inicio: a.now() + 1000 });
    c.run(`startGame(CHARS.find(x=>x.id==='${CHAR.id}'))`); // C pede a trava primeiro
    c.advance(0);
    // P3-062-R3-01: o pedido da trava sai numa microtarefa, logo depois de startGame (antes de qualquer outro evento
    // do navegador; o torneio marca a partida nesse meio-tempo). Aqui, a microtarefa de C roda antes do pedido de B.
    await Promise.resolve();
    const rb = b.run("checkSavedGame()");                    // B pede logo depois
    expect(await rb).toBe(false);
    await esperar();
    expect(b.toasts).toContain("Sua partida inacabada está aberta em outra aba.");
    expect(s.travas.get("truco-cpu-save:7")).toBe(c);
    expect(salvo(s).gid).toBe(G(c)._gid); // a partida nova de C deu lugar à abandonada (uma por conta)
  });

  it("uma partida nova numa segunda aba, com a partida salva aberta na primeira: a nova não é gravada e não apaga a outra", async () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    await comecar(a);
    const gidA = G(a)._gid;
    const b = pagina(s, { inicio: a.now() });
    await comecar(b);
    expect(salvo(s).gid).toBe(gidA);
    b.run("humanPlay(0)");
    b.advance(0);
    expect(salvo(s).gid).toBe(gidA);
    a.run("humanPlay(0)");
    a.advance(0);
    expect(salvo(s).gid).toBe(gidA);
    expect(G(b)._ended).toBeFalsy(); // B joga sem salvar
  });

  it("depois que a aba A termina a partida, a trava fica livre para a próxima partida da conta", async () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    await comecar(a);
    a.run(`TT_G.score.ai=${TARGET_1V1 - 1}`);
    for (let i = 0; i < 3 && G(a).phase === "playing"; i++) {
      if (G(a).turn === "hu") a.run("humanPlay(0)");
      a.advance(5000);
    }
    await esperar();
    expect(s.travas.size).toBe(0);
    const b = pagina(s, { inicio: a.now() });
    await comecar(b);
    expect(salvo(s).gid).toBe(G(b)._gid);
  });

  it("defesa além da trava: se a gravação desta partida aparecer em nome de outra aba, esta para sem pontuar", async () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    await comecar(a);
    const r = salvo(s); r.tab = "outra-aba"; s.data[chave(7)] = JSON.stringify(r);
    expect(a.run("saveGameState()")).toBe(false);
    expect(G(a)._ended).toBe(true);
    expect(a.toasts).toContain("Esta partida continuou em outra aba.");
    expect(a.run("stepPending()")).toBe(true);
  });
});

describe("validação: só estados que o jogo produz, com as regras do próprio jogo (P2-062-R2-04)", () => {
  // Uma gravação de verdade, com a vez da máquina e 1 carta sua na mesa, para adulterar.
  async function base() {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    await comecar(a);
    a.run("humanPlay(0)");
    a.advance(0);
    return { s, a, r: salvo(s) };
  }
  async function tenta(adulterar: (r: any) => void, quebrar = false) {
    const { s, a, r } = await base();
    adulterar(r);
    s.data[chave(7)] = quebrar ? "{isto não é json" : JSON.stringify(r);
    const { b, retomou } = await recarregar(s, a);
    return { s, b, retomou };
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
    ["carta duplicada", r => { r.G.aiHand[0] = { ...r.G.pHand[0] }; }],
    ["mão que não fecha com as cartas recebidas", r => { r.G.pHand.pop(); }],
    ["mão trocada por cartas melhores", r => { r.G.pHand[0] = { id: "7-Ouros" }; }],
    ["distribuição com carta repetida", r => { r.G.dealt.ai[0] = { ...r.G.dealt.hu[0] }; }],
    ["mão já decidida (duas vazas ganhas)", r => { r.G.rw = ["hu", "hu"]; }],
    ["vazas sem as cartas", r => { r.G.rw = ["hu"]; }],
    ["nível de Truco impossível", r => { r.G.truLvl = 9; }],
    ["canto de Envido desconhecido", r => { r.G.envChain = ["mega_envido"]; }],
    ["campo de controle com outro tipo", r => { r.G.envRes = "sim"; }],
    ["sem dono", r => { delete r.owner; }],
    // P3-062-R2-02: metadados e limites conferidos antes de qualquer outro processamento.
    ["aba vazia", r => { r.tab = ""; }],
    ["aba com texto enorme", r => { r.tab = "x".repeat(65); }],
    ["tempo de jogo negativo", r => { r.elapsed = -1; }],
    ["tempo de jogo quebrado", r => { r.elapsed = 1.5; }],
    ["tempo de jogo de mais de 7 dias", r => { r.elapsed = 7 * 24 * 3600000 + 1; }],
    ["tempo de jogo em texto", r => { r.elapsed = "60000"; }],
    ["identidade da partida enorme", r => { r.gid = "g".repeat(65); }],
    ["replay acima do limite", r => { r.G.replay = Array.from({ length: 301 }, () => r.G.replay[0]); }],
    ["mostra de cartas acima do limite", r => { r.G.showdown = Array.from({ length: 5 }, () => ({ who: "hu", kind: "envido", shown: false, cards: [r.G.dealt.hu[0]] })); }],
    ["gravação gigante (mais de 200 mil caracteres)", r => { r.G.lixo = "x".repeat(200_001); }],
    // P2-062-R2-04: o que só o jogo sabe.
    ["Truco do jogador sem resposta registrada em jogo", r => { r.G._trucoAnswered = false; }],
    ["nível de Truco sem quem cantou", r => { r.G.truLvl = 2; }],
    ["quem cantou Truco sem nível", r => { r.G.truChal = "hu"; r.G.lastTruChal = "hu"; }],
    ["último a cantar Truco diferente de quem cantou", r => { r.G.truLvl = 2; r.G.truChal = "hu"; r.G.lastTruChal = "ai"; }],
    ["Envido fora de ordem (Real Envido e depois Envido)", r => { Object.assign(r.G, { envChain: ["real_envido", "envido"], envBet: 5, envChal: "hu", lastEnvChal: "hu", envRes: true }); }],
    ["Envido-Envido sem Envido antes", r => { Object.assign(r.G, { envChain: ["envido2"], envBet: 2, envChal: "hu", lastEnvChal: "hu", envRes: true }); }],
    ["Envido com valor que o jogo não dá", r => { Object.assign(r.G, { envChain: ["envido"], envBet: 7, envChal: "hu", lastEnvChal: "hu", envRes: true }); }],
    ["Envido cantado e não resolvido em jogo", r => { Object.assign(r.G, { envChain: ["envido"], envBet: 2, envChal: "hu", lastEnvChal: "hu", envRes: false }); }],
    ["Envido sem quem cantou", r => { Object.assign(r.G, { envChain: ["envido"], envBet: 2, envChal: null, lastEnvChal: null, envRes: true }); }],
    ["quem cantou Envido diferente do último a cantar", r => { Object.assign(r.G, { envChain: ["envido"], envBet: 2, envChal: "hu", lastEnvChal: "ai", envRes: true }); }],
    ["Flor fora de ordem (Contra-Flor antes da Flor)", r => { Object.assign(r.G, { florChain: ["contra_flor"], flBet: 6, florChal: "ai", envRes: true }); }],
    ["Flor com valor que o jogo não dá", r => { Object.assign(r.G, { florChain: ["flor"], flBet: 5, florChal: "ai", envRes: true }); }],
    ["Flor cantada e não resolvida em jogo", r => { Object.assign(r.G, { florChain: ["flor"], flBet: 3, florChal: "ai", envRes: false }); }],
    ["quem jogou carta marcado como quem não jogou (pfirst)", r => { r.G.pfirst.hu = false; }],
    ["quem não jogou marcado como quem jogou (pfirst)", r => { r.G.pfirst.ai = true; }],
  ];
  for (const [nome, adulterar] of casos) {
    it(`recusa e apaga: ${nome}`, async () => {
      const { s, b, retomou } = await tenta(adulterar);
      expect(retomou).toBe(false);
      expect(b.perguntas).toBe(0);
      expect(salvo(s)).toBeNull();
      expect(G(b).char).toBeUndefined();
    });
  }
  it("recusa e apaga: JSON quebrado", async () => {
    const { s, b, retomou } = await tenta(() => {}, true);
    expect(retomou).toBe(false);
    expect(b.perguntas).toBe(0);
    expect(salvo(s)).toBeNull();
  });

  // Vazas com as cartas certas: monta a mão a partir de cartas escolhidas (quem leva cada vaza é a regra do jogo).
  function mao(r: any, hu: string[], ai: string[], vazas: Array<[string, string, string]>, mesa: Array<[string, string]>, turn: string) {
    const c = (id: string) => ({ id });
    const usadas = (who: "hu" | "ai") => [...vazas.map(v => (who === "hu" ? v[0] : v[1])), ...mesa.filter(m => m[0] === who).map(m => m[1])];
    Object.assign(r.G, {
      dealt: { hu: hu.map(c), ai: ai.map(c) },
      pHand: hu.filter(x => !usadas("hu").includes(x)).map(c), aiHand: ai.filter(x => !usadas("ai").includes(x)).map(c),
      done: vazas.map(([h, a, w]) => ({ hu: c(h), ai: c(a), w })), rw: vazas.map(v => v[2]),
      table: mesa.map(([p, id]) => ({ player: p, card: c(id) })), turn,
      pfirst: { hu: vazas.length > 0 || mesa.some(m => m[0] === "hu"), ai: vazas.length > 0 || mesa.some(m => m[0] === "ai") },
    });
  }
  const HU = ["3-Copas", "4-Copas", "5-Espadas"], AI = ["3-Ouros", "6-Copas", "4-Bastos"];

  it("vaza empatada e depois uma ganha: a mão já está decidida, recusa; só a empatada, retoma (controle)", async () => {
    const decidida = await tenta(r => mao(r, HU, AI, [["3-Copas", "3-Ouros", "draw"], ["5-Espadas", "4-Bastos", "hu"]], [], "hu"));
    expect(decidida.retomou).toBe(false);
    const aberta = await tenta(r => { mao(r, HU, AI, [["3-Copas", "3-Ouros", "draw"]], [], "hu"); r.G.handMano = "hu"; r.G.mano = "ai"; });
    expect(aberta.retomou).toBe(true);
    expect(G(aberta.b).rw).toEqual(["draw"]);
  });

  it("vencedor da vaza que não bate com as cartas: recusa; com o vencedor certo, retoma (controle)", async () => {
    const errado = await tenta(r => mao(r, HU, AI, [["4-Copas", "3-Ouros", "hu"]], [], "ai"));
    expect(errado.retomou).toBe(false);
    const certo = await tenta(r => mao(r, HU, AI, [["4-Copas", "3-Ouros", "ai"]], [], "ai"));
    expect(certo.retomou).toBe(true);
  });

  it("empate marcado onde uma carta ganha, e vitória marcada num empate: recusa", async () => {
    expect((await tenta(r => mao(r, HU, AI, [["4-Copas", "3-Ouros", "draw"]], [], "ai"))).retomou).toBe(false);
    expect((await tenta(r => mao(r, HU, AI, [["3-Copas", "3-Ouros", "ai"]], [], "ai"))).retomou).toBe(false);
  });

  // Envido aceito: o vencedor é o dos pontos das cartas (empate, quem é mão), e só ele mostra as cartas no fim.
  const PTS = { hu: calcEnvido(MAO_HU.map(carta)).pts, ai: calcEnvido(MAO_AI.map(carta)).pts };
  const ganhaEnvido = (r: any) => (PTS.hu > PTS.ai ? "hu" : PTS.ai > PTS.hu ? "ai" : r.G.handMano);
  const perdeEnvido = (r: any) => (ganhaEnvido(r) === "hu" ? "ai" : "hu");
  const envidoAceito = (r: any, quem = ganhaEnvido(r), mostra = [quem]) => Object.assign(r.G, {
    envChain: ["envido", "real_envido"], envBet: 5, envChal: "ai", lastEnvChal: "ai", envRes: true, envWinner: quem,
    showdown: mostra.map(w => ({ who: w, kind: "envido", shown: false, cards: r.G.dealt[w].slice(0, 2) })),
  });
  // Flor: mãos com Flor dos dois lados (três cartas do mesmo naipe), sem vaza jogada, vez de quem é mão.
  const FLOR_HU = ["4-Copas", "5-Copas", "6-Copas"], FLOR_AI = ["4-Ouros", "5-Ouros", "6-Ouros"];
  const SEM_FLOR_AI = ["4-Ouros", "5-Ouros", "6-Espadas"];
  const comFlor = (r: any, ai = FLOR_AI) => mao(r, FLOR_HU, ai, [], [], r.G.handMano);
  const flor = (r: any, campos: Record<string, unknown>, ai = FLOR_AI) => { comFlor(r, ai); Object.assign(r.G, { envRes: true, ...campos }); };

  it("as mãos de teste da Flor são o que dizem ser (Flor dos dois lados; sem Flor na terceira)", () => {
    expect(calcEnvido(FLOR_HU.map(carta)).hasFlor).toBe(true);
    expect(calcEnvido(FLOR_AI.map(carta)).hasFlor).toBe(true);
    expect(calcEnvido(SEM_FLOR_AI.map(carta)).hasFlor).toBe(false);
    expect(PTS.hu).not.toBe(PTS.ai); // o Envido de teste tem vencedor pelos pontos, não pelo empate
  });

  it("cantos na ordem das regras da casa e com o valor do jogo: retoma (controles de Envido e Flor)", async () => {
    const env = await tenta(r => envidoAceito(r));
    expect(env.retomou).toBe(true);
    const recusado = await tenta(r => Object.assign(r.G, { envChain: ["envido"], envBet: 2, envChal: "hu", lastEnvChal: "hu", envRes: true, envWinner: null }));
    expect(recusado.retomou).toBe(true);
    const fl = await tenta(r => flor(r, { florChain: ["flor", "contra_flor"], flBet: 6, florChal: "ai", florSung: { hu: true, ai: true } }));
    expect(fl.retomou).toBe(true);
    const so = await tenta(r => flor(r, { florChain: ["flor"], flBet: 3, florChal: "hu", florSung: { hu: true, ai: false },
      showdown: [{ who: "hu", kind: "flor", shown: false, cards: FLOR_HU.map(id => ({ id })) }] }, SEM_FLOR_AI));
    expect(so.retomou).toBe(true);
  });

  it("Contra-Flor e o Resto recusada (flBet -1, o valor que o jogo deixa): retoma, sem rejeição falsa", async () => {
    const r1 = await tenta(r => flor(r, { florChain: ["flor", "contra_flor_resto"], flBet: -1, florChal: "ai", florSung: { hu: true, ai: true } }));
    expect(r1.retomou).toBe(true);
    expect(G(r1.b).flBet).toBe(-1);
    const r2 = await tenta(r => flor(r, { florChain: ["flor", "contra_flor", "contra_flor_resto"], flBet: -1, florChal: "hu", florSung: { hu: true, ai: true } }));
    expect(r2.retomou).toBe(true);
    expect((await tenta(r => flor(r, { florChain: ["flor", "contra_flor_resto"], flBet: -2, florChal: "ai", florSung: { hu: true, ai: true } }))).retomou).toBe(false);
  });

  // P2-062-R3-03: o que o jogo nunca produz numa partida em andamento. Cada caso tem o seu controle acima.
  const florImpossivel: Array<[string, (r: any) => void]> = [
    // Aceita, a Contra-Flor e o Resto leva quem ganhou à meta: a partida acaba, não fica gravada em andamento.
    ["Contra-Flor e o Resto ACEITA em partida em andamento (o que faltava a quem ganhou)", r => flor(r, { florChain: ["flor", "contra_flor", "contra_flor_resto"], flBet: 4, florChal: "hu", florSung: { hu: true, ai: true } })],
    ["Contra-Flor e o Resto aceita com valor 0", r => flor(r, { florChain: ["flor", "contra_flor_resto"], flBet: 0, florChal: "ai", florSung: { hu: true, ai: true } })],
    ["Flor cantada por quem não tem Flor", r => flor(r, { florChain: ["flor"], flBet: 3, florChal: "ai", florSung: { hu: false, ai: true } }, SEM_FLOR_AI)],
    ["Contra-Flor de quem não tem Flor", r => flor(r, { florChain: ["flor", "contra_flor"], flBet: 6, florChal: "ai", florSung: { hu: true, ai: true } }, SEM_FLOR_AI)],
    ["Flor cantada sem ninguém marcado como cantor", r => flor(r, { florChain: ["flor"], flBet: 3, florChal: "hu", florSung: { hu: false, ai: false } })],
    ["Contra-Flor com só um cantor marcado", r => flor(r, { florChain: ["flor", "contra_flor"], flBet: 6, florChal: "ai", florSung: { hu: false, ai: true } })],
    ["cantor da Flor marcado sem Flor cantada", r => flor(r, { florChain: [], flBet: 0, florChal: null, florSung: { hu: true, ai: false } })],
    ["último canto da Flor de quem não cantou", r => flor(r, { florChain: ["flor"], flBet: 3, florChal: "ai", florSung: { hu: true, ai: false } })],
    ["quem cantou a Flor sem canto nenhum", r => flor(r, { florChain: [], flBet: 0, florChal: "hu", florSung: { hu: false, ai: false } })],
    ["Flor mostrada no fim sem Flor cantada", r => flor(r, { florChain: [], flBet: 0, florChal: null, florSung: { hu: false, ai: false },
      showdown: [{ who: "hu", kind: "flor", shown: false, cards: FLOR_HU.map(id => ({ id })) }] })],
    ["Flor mostrada de quem não tem Flor", r => flor(r, { florChain: ["flor"], flBet: 3, florChal: "hu", florSung: { hu: true, ai: false },
      showdown: [{ who: "ai", kind: "flor", shown: false, cards: SEM_FLOR_AI.map(id => ({ id })) }] }, SEM_FLOR_AI)],
    ["vencedor do Envido que perde nos pontos", r => envidoAceito(r, perdeEnvido(r))],
    ["vencedor do Envido sem Envido cantado", r => { r.G.envWinner = "hu"; }],
    ["Envido aceito sem as cartas do vencedor mostradas", r => envidoAceito(r, ganhaEnvido(r), [])],
    ["Envido mostrado de quem perdeu", r => envidoAceito(r, ganhaEnvido(r), [perdeEnvido(r)])],
    ["Envido mostrado duas vezes", r => envidoAceito(r, ganhaEnvido(r), [ganhaEnvido(r), ganhaEnvido(r)])],
    ["Envido mostrado sem Envido aceito", r => { r.G.showdown = [{ who: "hu", kind: "envido", shown: false, cards: r.G.dealt.hu.slice(0, 2) }]; }],
  ];
  for (const [nome, adulterar] of florImpossivel) {
    it(`recusa e apaga (R3-03): ${nome}`, async () => {
      const { s, b, retomou } = await tenta(adulterar);
      expect(retomou).toBe(false);
      expect(b.perguntas).toBe(0);
      expect(salvo(s)).toBeNull();
      expect(G(b).char).toBeUndefined();
    });
  }

  it("o que é calculado não vem da gravação: pontos de Envido e Flor são refeitos das cartas", async () => {
    const { s, a, r } = await base();
    r.G.envPts = { hu: 33, ai: 0 }; r.G.hFlor = { hu: true, ai: false };
    s.data[chave(7)] = JSON.stringify(r);
    const { b, retomou } = await recarregar(s, a);
    expect(retomou).toBe(true);
    expect(G(b).envPts).toEqual({ hu: calcEnvido(MAO_HU.map(carta)).pts, ai: calcEnvido(MAO_AI.map(carta)).pts });
    expect(G(b).hFlor).toEqual({ hu: false, ai: false });
  });

  it("campos fora da lista não entram no jogo", async () => {
    const { s, a, r } = await base();
    r.G.hist = ["<img src=x onerror=alert(1)>"];
    r.G.isOnline = true; r.G.tourney = { uid: 1, round: 0 }; r.G._ended = true; r.G.__proto_hack = 1;
    s.data[chave(7)] = JSON.stringify(r);
    const { b, retomou } = await recarregar(s, a);
    expect(retomou).toBe(true);
    const g = G(b);
    expect(g.hist).toEqual([]);
    expect(b.hist).toEqual(["Partida retomada."]);
    expect(g.isOnline).toBe(false);
    expect(g.tourney).toBeUndefined();
    expect(g._ended).toBe(false);
    expect(g.__proto_hack).toBeUndefined();
    expect(g.char).toBe(b.run(`CHARS.find(c=>c.id==='${CHAR.id}')`));
  });
});

describe("replay com tipos e limites, e escapado na tela (P2-062-R2-05)", () => {
  it("a retomada reconstrói o replay evento a evento: tipos conhecidos, cartas do baralho, placar e dados só numéricos", async () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    await comecar(a);
    a.run("humanPlay(0)");
    a.advance(0);
    const r = salvo(s);
    const bom = r.G.replay[0];
    expect(bom.type).toBe("card_played");
    r.G.replay.push(
      { type: "script", data: { html: "<b>" }, ts: 1, score: { hu: 0, ai: 0 }, rw: [] },
      { ...bom, score: { hu: "<img src=x onerror=alert(1)>", ai: 0 } },
      { ...bom, data: { ...bom.data, card: { id: "99-Nada" } } },
      { ...bom, data: { ...bom.data, player: "<svg onload=1>" } },
      { ...bom, data: { ...bom.data, html: "<script>", huCards: r.G.pHand, aiCards: r.G.aiHand } },
      { ...bom, rw: ["<b>"] },
      { type: "hand_end", data: { winner: "ai", pts: "<i>", hand: 1 }, ts: 2, score: { hu: 0, ai: 0 }, rw: [] },
      { type: "round_end", data: { winner: "hu", rw: ["hu"], hand: 1 }, ts: 3, score: { hu: 0, ai: 0 }, rw: ["hu"] },
    );
    s.data[chave(7)] = JSON.stringify(r);
    const { b, retomou } = await recarregar(s, a);
    expect(retomou).toBe(true);
    const rep = G(b).replay;
    expect(rep.map((e: any) => e.type)).toEqual(["card_played", "card_played", "round_end"]);
    expect(JSON.stringify(rep)).not.toMatch(/<|huCards|aiCards|html/);
    // A carta é a do baralho (com os campos do jogo), não o que veio do aparelho.
    expect(rep[1].data).toEqual({ player: "hu", card: { ...carta(MAO_HU[0]) }, hand: 1 });
  });

  it("o que vai para o aparelho também passa pela mesma reconstrução (nada além dos 4 tipos)", async () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    await comecar(a);
    a.run("TT_G.replay.push({type:'x',data:{a:'<b>'},ts:1,score:{hu:0,ai:0},rw:[]});saveGameState()");
    expect(salvo(s).G.replay.map((e: any) => e.type)).not.toContain("x");
  });

  it("na tela, o texto do replay entra escapado e o placar só como número", () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    expect(a.run("replayEsc('<img src=x onerror=\"a\">&\\'')")).toBe("&lt;img src=x onerror=&quot;a&quot;&gt;&amp;&#39;");
    expect(a.run("replayNum('<b>')")).toBe(0);
    expect(a.run("replayNum(12)")).toBe(12);
    expect(a.run("replayNum(2.5)")).toBe(0);
    expect(a.run("replayNum(-1)")).toBe(0);
  });
});

describe("torneio, chave e online ficam fora", () => {
  it("partida de torneio (contexto TT_G.tourney, posto depois do startGame) não é gravada", async () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    a.run(`startGame(CHARS[0]);TT_G.tourney={uid:'t1',round:0};`);
    a.advance(0);
    await esperar();
    a.run("humanPlay(0)");
    a.advance(0);
    expect(salvo(s)).toBeNull();
  });

  it("partida da chave local (BRACKET.currentMatch) não é gravada", async () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    a.run(`BRACKET.currentMatch={roundIdx:0,matchIdx:0};startGame(CHARS[0]);`);
    a.advance(0);
    await esperar();
    expect(salvo(s)).toBeNull();
  });

  it("estado sem identidade de partida avulsa (online antigo, quem assiste) não é gravado", async () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    await comecar(a);
    a.run("cpuSaveRemove('7');TT_G.isOnline=true;saveGameState()");
    expect(salvo(s)).toBeNull();
    a.run("TT_G.isOnline=false;TT_G.spectating=true;saveGameState()");
    expect(salvo(s)).toBeNull();
    a.run("delete TT_G.spectating;TT_G._gid=undefined;saveGameState()");
    expect(salvo(s)).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Sem rejeição falsa (P2-062-R2-04): partidas inteiras do motor de verdade, com sorteio e escolhas variadas
// (Truco, Retruco, Vale Quatro, Envido em todas as ordens, Flor e Contra-Flor, Quero, Não quero, correr). Em todo
// momento estável, a foto que seria gravada passa pela validação e volta igual.
// ─────────────────────────────────────────────────────────────────────────────────────────────
function seeded(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("o motor de verdade só produz estados estáveis que a validação aceita", () => {
  it("120 partidas com Truco, Envido e Flor: toda foto estável valida e volta igual", async () => {
    let fotos = 0;
    const falhas: string[] = [];
    const vistos = new Set<string>();
    for (let seed = 1; seed <= 120 && falhas.length < 3; seed++) {
      const rnd = seeded(seed);
      const escolha = seeded(seed * 7919);
      // Baralho embaralhado pela semente; Flor aparece de vez em quando (mesmo naipe nas 3 cartas).
      const baralho = () => {
        const d = BARALHO.map(c => ({ ...c }));
        for (let i = d.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [d[i], d[j]] = [d[j], d[i]]; }
        const sorte = rnd();
        if (sorte < 0.2) { // Flor dos dois lados: Contra-Flor, Contra-Flor e o Resto, Quero e Não quero
          // Metade das vezes a máquina tem a Flor mais alta (7, 6 e 5 de Copas, 38 pontos): ela sobe até o Resto.
          const alta = rnd() < 0.5;
          const [n1, n2] = alta ? ["Bastos", "Copas"] : [d[0].suit, d.find(c => c.suit !== d[0].suit)!.suit];
          const f1 = d.filter(c => c.suit === n1).slice(0, 3);
          const f2 = alta ? ["7-Copas", "6-Copas", "5-Copas"].map(id => d.find(c => c.id === id)!) : d.filter(c => c.suit === n2).slice(0, 3);
          return [...f1, ...f2, ...d.filter(c => !f1.includes(c) && !f2.includes(c))];
        }
        if (sorte < 0.45) {
          const naipe = d[0].suit; const mesmos = d.filter(c => c.suit === naipe).slice(0, 3);
          const resto = d.filter(c => !mesmos.includes(c));
          return rnd() < 0.5 ? [...mesmos, ...resto] : [...resto.slice(0, 3), ...mesmos, ...resto.slice(3)];
        }
        return d;
      };
      const s = loja(); logar(s, 7);
      const p = pagina(s, { random: rnd, baralho });
      p.run(`startGame(CHARS[${seed % CHARS.length}])`);
      await esperar();
      for (let passo = 0; passo < 4000 && falhas.length < 3; passo++) {
        const g = G(p);
        if (g.phase === "game_over" || g._ended) break;
        // A foto deste momento, se estável, tem de validar e voltar igual.
        if (p.run("cpuSaveStable(TT_G)&&!stepPending()")) {
          const res = p.run(`(()=>{const now=Date.now();const rec=JSON.parse(JSON.stringify({v:2,owner:'7',gid:TT_G._gid,tab:'t',ts:now,elapsed:0,G:cpuSaveSnapshot(TT_G)}));const st=cpuSaveValidate(rec,now,'7');return st?st.G:null;})()`);
          fotos++;
          const chaveEstado = JSON.stringify([g.envChain, g.florChain, g.truLvl, g.rw, g.flBet, g.envRes]);
          vistos.add(chaveEstado);
          if (!res) falhas.push(`seed ${seed}: rejeitou ${JSON.stringify(p.run("cpuSaveSnapshot(TT_G)"))}`);
          else {
            const e1 = essencia(g), e2 = essencia(res);
            if (JSON.stringify(e1) !== JSON.stringify(e2)) falhas.push(`seed ${seed}: voltou diferente\n${JSON.stringify(e1)}\n${JSON.stringify(e2)}`);
          }
        }
        // O jogador decide quando a decisão é dele; senão, o tempo anda.
        const x = escolha();
        const pode = (code: string) => p.run(code) as boolean;
        if (pode("trucoAnswerOpen()&&!stepPending()")) {
          const ops = ["acceptTruco()", "acceptTruco()", "refuseTruco()"];
          if (g.truLvl < 4) ops.push(`humanRaiseTruco(${g.truLvl + 1})`);
          if (pode("canHumanEnvido()")) for (const a of p.run("cpuNextEnvido(TT_G.envChain)")) ops.push(`humanEnvido('${a}')`);
          if (g.hFlor.hu && !g.envRes && g.florChal === null && g.rw.length === 0) ops.push("humanFlor('flor')");
          p.run(ops[Math.floor(x * ops.length)]);
        } else if (g.phase === "envido_neg" && g.turn === "hu" && g.lastEnvChal === "ai" && pode("!stepPending()&&!TT_G._envResolving")) {
          const ops = ["resolveEnvido(true)", "resolveEnvido(false)"];
          for (const a of p.run("cpuNextEnvido(TT_G.envChain)")) ops.push(`humanCounter('${a}')`);
          p.run(ops[Math.floor(x * ops.length)]);
        } else if (g.phase === "flor_neg" && g.turn === "hu" && g.florChal === "ai" && pode("!stepPending()&&!TT_G._florResolving")) {
          const ops = ["resolveFlor(true)"];
          if (g.florChain.length >= 2) ops.push("resolveFlor(false)");
          if (g.hFlor.hu) for (const a of p.run("cpuNextFlor(TT_G.florChain)")) ops.push(`humanFlor('${a}')`);
          p.run(ops[Math.floor(x * ops.length)]);
        } else if (g.phase === "playing" && g.turn === "hu" && pode("!stepPending()")) {
          const ops: string[] = [];
          for (let i = 0; i < g.pHand.length; i++) ops.push(`humanPlay(${i})`, `humanPlay(${i})`);
          if (g.lastTruChal !== "hu" && g.truLvl < 4) ops.push("humanTruco()");
          if (pode("canHumanEnvido()")) for (const a of p.run("cpuNextEnvido(TT_G.envChain)")) ops.push(`humanEnvido('${a}')`);
          if (g.hFlor.hu && !g.envRes && g.florChal === null && g.rw.length === 0) ops.push("humanFlor('flor')", "humanFlor('flor')");
          if (x < 0.02) ops.splice(0, ops.length, "humanFold()");
          p.run(ops[Math.floor(escolha() * ops.length)]);
          p.advance(0);
        } else {
          p.advance(100);
        }
      }
      if (!falhas.length) expect(G(p).phase).toBe("game_over");
    }
    expect(falhas.slice(0, 1)).toEqual([]);
    expect(fotos).toBeGreaterThan(2000);
    // A cobertura inclui cantos de Envido e Flor resolvidos (não só partidas sem canto).
    const lista = [...vistos].map(v => JSON.parse(v));
    console.info(`[fuzz] ${fotos} fotos estáveis validadas; ${lista.length} combinações de cantos; ` +
      `Envido com 2+ cantos: ${lista.filter(v => v[0].length >= 2).length}; Flor: ${lista.filter(v => v[1].length >= 1).length}; ` +
      `Contra-Flor e o Resto recusada (flBet -1): ${lista.filter(v => v[4] === -1).length}; vaza empatada: ${lista.filter(v => v[3].includes("draw")).length}; ` +
      `Retruco ou mais: ${lista.filter(v => v[2] >= 3).length}`);
    expect(lista.some(v => v[0].length >= 2)).toBe(true);
    expect(lista.some(v => v[1].length >= 1)).toBe(true);
    expect(lista.some(v => v[2] >= 3)).toBe(true);
    expect(lista.some(v => v[4] === -1)).toBe(true);           // Contra-Flor e o Resto recusada: flBet -1 em jogo
    expect(lista.some(v => v[3].includes("draw"))).toBe(true); // vaza empatada
  }, 120_000);
});

describe("torneio, chave e a trava da conta (P3-062-R3-01, P3-062-R3-02)", () => {
  // A partida salva (abandonada) de uma partida avulsa anterior: o torneio nunca a toca.
  async function comSalva() {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    await comecar(a);
    fechar(s, a);
    const b = pagina(s, { inicio: a.now() + 1000 });
    return { s, b, velha: s.data[chave(7)] };
  }

  it("partida do torneio (marcada logo depois de startGame, como em playTourneyRound): nem trava nem apaga a avulsa", async () => {
    const { s, b, velha } = await comSalva();
    b.run(`startGame(CHARS.find(c=>c.id==='${CHAR.id}'));TT_G.tourney={uid:1,round:0}`);
    b.advance(0);
    await esperar();
    expect(s.travas.size).toBe(0);
    expect(s.data[chave(7)]).toBe(velha);
    b.run("humanPlay(0)");
    b.advance(5000);
    expect(s.data[chave(7)]).toBe(velha);
    expect(s.travas.size).toBe(0);
  });

  it("partida da chave (BRACKET.currentMatch): nem trava nem apaga a avulsa", async () => {
    const { s, b, velha } = await comSalva();
    b.run("BRACKET.currentMatch={id:1}");
    await comecar(b);
    expect(s.travas.size).toBe(0);
    expect(s.data[chave(7)]).toBe(velha);
    b.run("humanPlay(0)");
    b.advance(5000);
    expect(s.data[chave(7)]).toBe(velha);
  });

  it("controle: a partida avulsa, sim, pega a trava e dá lugar à abandonada", async () => {
    const { s, b, velha } = await comSalva();
    await comecar(b);
    expect(s.travas.get("truco-cpu-save:7")).toBe(b);
    expect(s.data[chave(7)]).not.toBe(velha);
    expect(salvo(s).gid).toBe(G(b)._gid);
  });

  it("um torneio começado depois de uma partida avulsa nesta aba solta a trava dela (startGame), sem apagar a gravação", async () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    await comecar(a);
    const velha = s.data[chave(7)];
    a.run(`startGame(CHARS.find(c=>c.id==='${CHAR.id}'));TT_G.tourney={uid:1,round:0}`);
    a.advance(0);
    await esperar();
    expect(s.travas.size).toBe(0);
    expect(s.data[chave(7)]).toBe(velha);
    // Outra aba pode retomar a avulsa enquanto esta joga o torneio.
    const b = pagina(s, { inicio: a.now() + 1000 });
    expect(await b.run("checkSavedGame()")).toBe(true);
  });

  it("sair da tela do jogo no meio da partida avulsa: a partida para aqui, a trava é solta e outra aba retoma", async () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    await comecar(a);
    a.run("humanPlay(0)");
    a.advance(0);
    const velha = s.data[chave(7)];
    a.run("cpuSaveLeft()"); // show('home') chama cpuSaveLeft (conferido no fonte abaixo)
    expect(G(a)._ended).toBe(true);
    await esperar(); // o navegador solta a trava logo depois (a promessa da trava termina)
    expect(s.travas.size).toBe(0);
    a.advance(20000);
    expect(s.data[chave(7)]).toBe(velha);
    expect(a.salvos).toEqual([]);
    const b = pagina(s, { inicio: a.now() + 1000 });
    expect(await b.run("checkSavedGame()")).toBe(true);
    expect(G(b).table).toHaveLength(1);
  });

  it("cpuSaveLeft não mexe no que esta aba não segura (torneio em andamento, partida já terminada)", async () => {
    const { s, b } = await comSalva();
    b.run(`startGame(CHARS.find(c=>c.id==='${CHAR.id}'));TT_G.tourney={uid:1,round:0}`);
    b.advance(0);
    await esperar();
    b.run("cpuSaveLeft()");
    expect(G(b)._ended).toBeFalsy();
    expect(s.travas.size).toBe(0);
  });

  it("no fonte: show() chama cpuSaveLeft ao sair da tela do jogo; saveMatchToServer confere a dona da partida", () => {
    const show = runtime.slice(runtime.indexOf("function show(id){"), runtime.indexOf("function openAISelection("));
    expect(show).toContain("if(id!=='game')cpuSaveLeft();");
    const envio = runtime.slice(runtime.indexOf("window.saveMatchToServer = async function("));
    expect(envio.slice(0, 600)).toMatch(/TT_G\._owner === 'string' && String\(localUser\.id\) !== TT_G\._owner\) return;/);
  });

  it("partida nova na mesma aba: a trava passa para a partida nova (a anterior não fica presa)", async () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    await comecar(a);
    const g1 = G(a)._gid;
    await comecar(a);
    const g2 = G(a)._gid;
    expect(g2).not.toBe(g1);
    expect(a.run("CPU_SAVE_LOCK.gid")).toBe(g2);
    expect(s.travas.get("truco-cpu-save:7")).toBe(a);
    expect(salvo(s).gid).toBe(g2);
  });
});

// ── Rodada 5 (encerramento): a conta mudou em outra aba, e a saída antes da trava ─────────────────────────────────
describe("troca de conta em outra aba: o servidor é consultado de verdade, uma vez (P2-062-R4-01)", () => {
  const perfil = (id: number) => ({ id, name: "Ana" });
  // O aviso de outra aba, do jeito do runtime: o ouvinte do armazenamento chama window.saveLocalUser(u, 'outra-aba').
  const outraAba = (s: Store, p: Page, id: number | null) => {
    logar(s, id);
    p.run(`window.saveLocalUser(${id === null ? "null" : `{id:${id},name:'Ana'}`},'outra-aba')`);
  };

  it("A em duas abas, B entra em uma: a outra aba pergunta ao servidor sozinha, e a partida nova de B grava depois da resposta", async () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    await comecar(a);
    expect(a.consultas).toEqual([]); // jogar não consulta o servidor
    outraAba(s, a, 8);
    expect(G(a)._ended).toBe(true); // a partida de A para: a aba agora é de B
    await esperar();
    expect(a.consultas).toEqual(["localAuth.profile"]); // pediu a confirmação sem ninguém chamar cpuSaveSessionChecked
    expect(a.run("CPU_SAVE_SESSION")).toBeUndefined();
    // B começa uma partida nesta aba enquanto o servidor não respondeu: a primeira decisão NÃO a interrompe.
    const avisos = a.toasts.length; // o aviso da partida de A, que parou
    await comecar(a);
    expect(G(a)._owner).toBe("8");
    a.run("humanPlay(0)");
    a.advance(0);
    expect(G(a)._ended).toBeFalsy();
    expect(G(a).table).toHaveLength(1);
    expect(a.toasts).toHaveLength(avisos);
    expect(s.travas.size).toBe(0); // sem confirmação do servidor, nada é travado nem gravado
    expect(salvo(s, 8)).toBeNull();
    // O servidor responde: a conta é confirmada, a trava vem e a partida passa a ser gravada.
    await responder(a, { perfil: perfil(8) });
    expect(a.run("CPU_SAVE_SESSION")).toBe("8");
    expect(s.travas.get("truco-cpu-save:8")).toBe(a);
    expect(salvo(s, 8).gid).toBe(G(a)._gid);
    expect(a.consultas).toHaveLength(1); // uma pergunta só, não uma por jogada
    a.run("humanPlay(1)");
    a.advance(0);
    expect(a.consultas).toHaveLength(1);
  });

  it("o aviso repetido da mesma conta enquanto a pergunta está aberta não faz outra pergunta", async () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    outraAba(s, a, 8);
    outraAba(s, a, 8);
    a.run("cpuSaveSessionLocal('8')");
    await esperar();
    expect(a.consultas).toHaveLength(1);
  });

  it("a mesma conta já confirmada nesta aba: nenhuma pergunta", async () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    await comecar(a);
    a.run("cpuSaveSessionLocal('7')");
    await esperar();
    expect(a.consultas).toEqual([]);
    expect(G(a)._ended).toBeFalsy();
  });

  it("resposta velha depois de outra troca de conta é descartada: vale só a da última conta", async () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    outraAba(s, a, 8);
    outraAba(s, a, 9);
    await esperar();
    expect(a.consultas).toHaveLength(2);
    await responder(a, { perfil: perfil(8) }); // a da primeira pergunta chega tarde
    expect(a.run("CPU_SAVE_SESSION")).toBeUndefined();
    expect(contaAtual(s)).toBe("9");
    await responder(a, { perfil: perfil(9) });
    expect(a.run("CPU_SAVE_SESSION")).toBe("9");
    expect(contaAtual(s)).toBe("9");
  });

  it("resposta velha depois de uma confirmação mais nova (login nesta aba) é descartada", async () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    outraAba(s, a, 8);
    await esperar();
    // O jogador entra como 9 nesta aba, e o servidor confirma 9 antes de a resposta da pergunta antiga chegar.
    a.run("window.saveLocalUser({id:9,name:'Ana'})");
    expect(a.run("CPU_SAVE_SESSION")).toBe("9");
    await responder(a, { perfil: perfil(8) });
    expect(a.run("CPU_SAVE_SESSION")).toBe("9");
    expect(contaAtual(s)).toBe("9");
  });

  it("a abertura da página (checkSession) usa o mesmo número: a resposta de antes de uma troca de conta não vale", () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    const req = a.run("cpuSaveCheckBegin()");
    expect(a.run(`cpuSaveCheckCurrent(${req})`)).toBe(true);
    a.run("cpuSaveSessionLocal('8')");
    expect(a.run(`cpuSaveCheckCurrent(${req})`)).toBe(false);
    const req2 = a.run("cpuSaveCheckBegin()");
    a.run("cpuSaveSessionChecked('8')");
    expect(a.run(`cpuSaveCheckCurrent(${req2})`)).toBe(false);
  });

  it("o servidor diz que não há sessão (UNAUTHORIZED): a aba sai da conta e a partida para; o erro de rede só deixa por conferir", async () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    outraAba(s, a, 8);
    await responder(a, { erro: new Error("sem rede") });
    expect(a.run("CPU_SAVE_SESSION")).toBeUndefined();
    expect(contaAtual(s)).toBe("8"); // um erro de rede não desconecta ninguém
    logar(s, 7);
    const b = pagina(s);
    outraAba(s, b, 8);
    await responder(b, { erro: Object.assign(new Error("Faça login"), { code: "UNAUTHORIZED", httpStatus: 401 }) });
    expect(b.run("CPU_SAVE_SESSION")).toBeNull();
    expect(contaAtual(s)).toBeNull();
    logar(s, 7);
    const c = pagina(s);
    outraAba(s, c, 8);
    await responder(c, { perfil: null }); // resposta vazia também é sem sessão
    expect(c.run("CPU_SAVE_SESSION")).toBeNull();
  });

  it("a conta saiu em outra aba: a partida para, sem perguntar ao servidor", async () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    await comecar(a);
    outraAba(s, a, null);
    expect(G(a)._ended).toBe(true);
    expect(a.run("CPU_SAVE_SESSION")).toBeNull();
    await esperar();
    expect(a.consultas).toEqual([]);
    expect(s.travas.size).toBe(0);
  });

  it("a conta do servidor é outra da que o aviso trouxe: a aba segue o servidor", async () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    outraAba(s, a, 8);
    await responder(a, { perfil: perfil(7) });
    expect(a.run("CPU_SAVE_SESSION")).toBe("7");
    expect(contaAtual(s)).toBe("7");
  });

  it("no fonte: o ouvinte do armazenamento e saveLocalUser levam o aviso de outra aba a cpuSaveSessionLocal, que pergunta ao servidor", () => {
    const ouvinte = runtime.slice(runtime.indexOf("window.addEventListener('storage',e=>{"), runtime.indexOf("function onHistoryAccountChanged()"));
    expect(ouvinte).toContain("window.saveLocalUser(u,'outra-aba')");
    const salvar = runtime.slice(runtime.indexOf("window.saveLocalUser = function(u, origem)"));
    expect(salvar.slice(0, 1500)).toContain("if (origem === 'outra-aba') cpuSaveSessionLocal(id); else cpuSaveSessionChecked(id);");
    expect(fn("cpuSaveSessionLocal")).toContain("cpuSaveRevalidate()");
    const check = runtime.slice(runtime.indexOf("async function checkSession()"), runtime.indexOf("function initLocalAuth()"));
    expect(check).toContain("const req = cpuSaveCheckBegin();");
    expect(check.match(/if \(!cpuSaveCheckCurrent\(req\)\) return;/g)).toHaveLength(2);
  });
});

describe("sair da tela antes de a trava chegar cancela o pedido (P3-062-R4-01)", () => {
  it("antes de o pedido sair (a conta é conferida na hora): a partida abandonada não pega a trava nem grava", async () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    a.run(`startGame(CHARS.find(c=>c.id==='${CHAR.id}'))`);
    a.run("cpuSaveLeft()"); // o jogador sai antes de qualquer microtarefa
    a.advance(0);
    await esperar();
    expect(G(a)._ended).toBe(true);
    expect(s.travas.size).toBe(0);
    expect(salvo(s)).toBeNull();
    expect(s.gravacoes).toBe(0);
  });

  it("com a trava pedida e ainda não concedida: nenhum retorno posterior a pega nem grava", async () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    a.run(`startGame(CHARS.find(c=>c.id==='${CHAR.id}'))`);
    a.advance(0);
    await Promise.resolve(); // o pedido saiu (cpuSaveClaim), a trava ainda não chegou
    expect(G(a)._claiming).toBe(true);
    expect(a.run("CPU_SAVE_LOCK.release")).toBeNull();
    a.run("cpuSaveLeft()");
    await esperar();
    expect(G(a)._ended).toBe(true);
    expect(s.travas.size).toBe(0);
    expect(salvo(s)).toBeNull();
    expect(s.gravacoes).toBe(0);
    expect(a.run("CPU_SAVE_LOCK.release")).toBeNull();
  });

  it("sem conta confirmada ainda (_claimWait): sair cancela, e a confirmação que chega depois não pega a trava", async () => {
    const s = loja(); logar(s, 7);
    s.data[chave(7)] = JSON.stringify({ v: 2, dead: true });
    const a = pagina(s, { sessao: undefined as any });
    a.run("CPU_SAVE_SESSION=undefined");
    await comecar(a);
    expect(G(a)._claimWait).toBe(true);
    a.run("cpuSaveLeft()");
    expect(G(a)._ended).toBe(true);
    expect(G(a)._claimWait).toBe(false);
    a.run("cpuSaveSessionChecked('7')");
    await esperar();
    expect(s.travas.size).toBe(0);
    expect(salvo(s)).toEqual({ v: 2, dead: true }); // a gravação velha da conta nem foi tocada
    expect(s.gravacoes).toBe(0);
  });

  it("a trava concedida no mesmo instante em que o jogador sai é solta: nada fica preso", async () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    a.run(`startGame(CHARS.find(c=>c.id==='${CHAR.id}'))`);
    a.advance(0);
    // Deixa a trava chegar mas sai antes de o retorno do pedido rodar: a conta fica livre.
    for (let i = 0; i < 40 && !a.run("CPU_SAVE_LOCK.release"); i++) await Promise.resolve();
    a.run("cpuSaveLeft()");
    await esperar();
    expect(s.travas.size).toBe(0);
    expect(a.run("CPU_SAVE_LOCK.release")).toBeNull();
  });

  it("a partida que sai e uma partida nova na mesma aba: só a nova trava e grava", async () => {
    const s = loja(); logar(s, 7);
    const a = pagina(s);
    a.run(`startGame(CHARS.find(c=>c.id==='${CHAR.id}'))`);
    a.run("cpuSaveLeft()");
    const velha = G(a)._gid;
    await comecar(a);
    expect(G(a)._gid).not.toBe(velha);
    expect(s.travas.get("truco-cpu-save:7")).toBe(a);
    expect(salvo(s).gid).toBe(G(a)._gid);
  });
});
