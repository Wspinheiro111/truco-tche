// PR da Flor online (regras confirmadas pelo Will em 2026-12-05), lado do cliente (client/public/game-runtime.js):
//  1. a Flor vale como resposta ao Truco e ao Envido: botão "Flor" na faixa do Truco e no painel do Envido,
//     que no lugar do Quero deixa só Flor / Aumentar / Não quero;
//  2. ao correr, só mostra cartas quem cantou Flor (a Flor) ou ganhou o Envido (só as cartas do Envido);
//     nos outros casos as cartas vão ao baralho, viradas, numa animação curta;
//  3. contra a máquina a tecla F continua respondendo ao Truco com Flor (sem botão novo).
// Só a tela muda: cartas, pontuação, Pilas e prêmios ficam como estavam.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { calcEnvido } from "../../../shared/gameEngine";

const runtime = readFileSync(resolve(process.cwd(), "client/public/game-runtime.js"), "utf8");

function slice(from: string, to: string) {
  const start = runtime.indexOf(from);
  const end = runtime.indexOf(to, start);
  expect(start, from).toBeGreaterThan(-1);
  expect(end, to).toBeGreaterThan(start);
  return runtime.slice(start, end);
}

type El = {
  querySelectorAll?: () => El[];
  tag: string; id: string; className: string; textContent: string; style: Record<string, string>; dataset: Record<string, string>;
  children: El[]; attrs: Record<string, string>; classList: { add: (...c: string[]) => void }; src?: string; alt?: string; onclick?: () => void; disabled?: boolean; type?: string;
  appendChild: (c: El) => El; append: (...c: El[]) => void; remove: () => void; animate: () => { onfinish?: () => void };
  setAttribute: (k: string, v: string) => void; getBoundingClientRect: () => { left: number; top: number; width: number; height: number };
};

function makeDom() {
  const registry = new Map<string, El>();
  const timers: Array<{ fn: () => void; ms: number }> = [];
  const make = (tag: string): El => {
    const el: El = {
      tag, id: "", className: "", textContent: "", style: {}, dataset: {}, children: [], attrs: {},
      appendChild: c => { el.children.push(c); return c; },
      append: (...c) => { el.children.push(...c); },
      remove: () => { if (el.id && registry.get(el.id) === el) registry.delete(el.id); },
      animate: () => ({}),
      classList: { add: (...c: string[]) => { el.className = (el.className + " " + c.join(" ")).trim(); } },
      setAttribute: (k, v) => { el.attrs[k] = v; },
      getBoundingClientRect: () => ({ left: 100, top: 100, width: 200, height: 100 }),
    };
    return el;
  };
  const body = make("body");
  body.appendChild = c => { body.children.push(c); if (c.id) registry.set(c.id, c); return c; };
  const document = {
    body,
    createElement: make,
    getElementById: (id: string) => registry.get(id) ?? null,
    querySelector: () => make("div"),
    querySelectorAll: () => [] as El[],
  };
  return { document, registry, timers, make };
}

const card = (rank: number, suit: string) => ({ id: `${rank}-${suit}`, rank, suit, ev: rank >= 10 ? 0 : rank });

function loadHelpers(extra: Record<string, unknown> = {}) {
  const dom = makeDom();
  const toasts: string[] = [];
  const emitted: Array<{ event: string; data: unknown }> = [];
  const context: Record<string, unknown> = {
    document: dom.document, calcEnvido, CARD_BACK: "/cartas/verso.jpg",
    window: { matchMedia: () => ({ matches: false }) },
    setTimeout: (fn: () => void, ms: number) => { dom.timers.push({ fn, ms }); return dom.timers.length; },
    toast: (text: string) => { toasts.push(text); },
    sio: { connected: true },
    sioGameState: null, sioRole: "p2",
    syncOnlineStateNow: () => {},
    emitOnlineGameplayAction: (event: string, data: unknown, cb: (r: { ok: boolean }) => void) => { emitted.push({ event, data }); cb({ ok: true }); },
    renderReadableCard: (el: El, c: { rank: number; suit: string }) => { el.textContent = `${c.rank} de ${c.suit}`; },
    aiName: () => "Gauchão",
    TT_G: {},
    ...extra,
  };
  vm.createContext(context);
  vm.runInContext(slice("function renderOnlineTrucoAnswer(", "function respondToOnlineBid("), context);
  const call = (fn: string, ...args: unknown[]) => (vm.runInContext(fn, context) as (...a: unknown[]) => unknown)(...args);
  return { call, context, dom, toasts, emitted };
}

describe("quem pode responder com Flor (online)", () => {
  const { call } = loadHelpers();
  it("o servidor decide (1×1 e equipes: mesma regra do motor); o cliente só lê canFlorAnswer", () => {
    expect(call("onlineCanAnswerFlor", { canFlorAnswer: true })).toBe(true);
    expect(call("onlineCanAnswerFlor", { isTeamGame: true, canFlorAnswer: true })).toBe(true);
    expect(call("onlineCanAnswerFlor", { isTeamGame: true, canFlorAnswer: false, myRole: "p1", turn: "p1", hasFlor: { p1: true } })).toBe(false);
    expect(call("onlineCanAnswerFlor", { canFlorAnswer: false })).toBe(false);
    expect(call("onlineCanAnswerFlor", {})).toBe(false);
    expect(call("onlineCanAnswerFlor", null)).toBe(false);
  });
  it("a mesa de equipes mantém canFlorAnswer ao normalizar o assento para p1 (P2-FLOR-01)", () => {
    expect(runtime).toContain("canFlorAnswer: onlineCanAnswerFlor(state),");
    expect(runtime).not.toMatch(/state\.turn === state\.myRole\s*\n\s*&& Boolean\(state\.hasFlor/);
  });
});

describe("botão Flor na resposta ao Truco e ao Envido", () => {
  it("a faixa do Truco ganha o botão Flor (com os pontos) entre o aumento e o Correr, só quando pode", () => {
    const { call, dom } = loadHelpers({ TT_TN: { 2: "Truco", 3: "Retruco", 4: "Vale Quatro" }, TT_TP: { 1: 1, 2: 2, 3: 3, 4: 4 }, setOnlineBtnLabel: (b: El, title: string, sub: string) => { b.textContent = `${title}|${sub}`; } });
    const bar = dom.make("div");
    call("renderOnlineTrucoAnswer", bar, 2, 33);
    expect(bar.children.map(b => b.textContent)).toEqual(["Quero|vale 2", "Retruco|vale 3", "Flor|tens 33", "Não quero|perde 1"]);
    const noFlor = dom.make("div");
    call("renderOnlineTrucoAnswer", noFlor, 2);
    expect(noFlor.children.map(b => b.textContent)).toEqual(["Quero|vale 2", "Retruco|vale 3", "Não quero|perde 1"]);
  });

  it("o botão Flor canta a Flor (call_flor) e não fecha a faixa do Truco: a pergunta volta depois", () => {
    const { call, dom, emitted } = loadHelpers({ TT_TN: { 2: "Truco", 3: "Retruco" }, TT_TP: { 1: 1, 2: 2, 3: 3 }, setOnlineBtnLabel: (b: El, title: string) => { b.textContent = title; } });
    const bar = dom.make("div");
    const modal = dom.make("div"); modal.id = "m-online-truco"; modal.querySelectorAll = () => []; dom.registry.set(modal.id, modal);
    call("renderOnlineTrucoAnswer", bar, 2, 31);
    const flor = bar.children.find(b => b.textContent === "Flor")!;
    flor.onclick?.();
    expect(emitted).toEqual([{ event: "call_flor", data: { action: "flor" } }]);
  });

  it("o painel do Envido de quem tem Flor troca o Quero pelo botão Flor (e mantém Não quero)", () => {
    const html = (florAnswer: { points: number } | null) => {
      const inserted: string[] = [];
      const doc = {
        body: { insertAdjacentHTML: (_w: string, h: string) => { inserted.push(h); }, appendChild: () => {} },
        getElementById: () => null, querySelector: () => null, createElement: () => ({}),
      };
      const ctx: Record<string, unknown> = {
        document: doc, escapeRoomText: (v: unknown) => String(v ?? ""), sioGameState: { roomCode: "SALA1", myRole: "p2" }, calcEnvido,
        TT_TN: {}, TT_TP: {}, toast: () => {}, window: {}, sio: { connected: true }, renderOnlineGame: () => {},
      };
      vm.createContext(ctx);
      vm.runInContext(slice("function showOnlineSideBid(", "function showOnlineGameOver("), ctx);
      (vm.runInContext("showOnlineSideBid", ctx) as (...a: unknown[]) => void)("envido", "Envido", { action: "envido", callerName: "W", bet: 2 }, null, null, florAnswer);
      return inserted.join("");
    };
    const withFlor = html({ points: 33 });
    expect(withFlor).toContain("answerOnlineWithFlor('m-online-envido')");
    expect(withFlor).toContain("tens 33");
    expect(withFlor).not.toContain("accept_envido");
    expect(withFlor).toContain("refuse_envido");
    const without = html(null);
    expect(without).toContain("accept_envido");
    expect(without).not.toContain("answerOnlineWithFlor");
  });
});

describe("as cartas do Envido (as que valem os pontos)", () => {
  it("duas do mesmo naipe: só as duas; sem par de naipe: só a mais alta; com Flor ficaria às três (o servidor manda a Flor)", () => {
    const { call } = loadHelpers();
    const ids = (hand: unknown[]) => (call("envidoCards", hand) as Array<{ id: string }>).map(c => c.id).sort();
    expect(ids([card(7, "Ouros"), card(6, "Ouros"), card(4, "Copas")])).toEqual(["6-Ouros", "7-Ouros"]);
    expect(ids([card(7, "Ouros"), card(5, "Espadas"), card(4, "Copas")])).toEqual(["7-Ouros"]);
  });
});

describe("mostra das cartas de quem corre", () => {
  it("sem 'reveal' do servidor (servidor antigo) nada aparece", () => {
    const { call, dom } = loadHelpers();
    expect(call("playFoldReveal", { reveal: null, who: "X", fromId: "a", mesaSel: ".m" })).toBeNull();
    expect(dom.registry.has("fold-reveal")).toBe(false);
  });

  it("Flor: mostra as três cartas viradas para cima com o rótulo e depois as manda ao baralho", () => {
    const { call, dom } = loadHelpers();
    dom.registry.set("og-opp-hand", dom.make("div"));
    const cards = [card(7, "Ouros"), card(6, "Ouros"), card(4, "Ouros")];
    const host = call("playFoldReveal", { reveal: { kind: "flor", points: 37, cards }, who: "Beltrano", fromId: "og-opp-hand", mesaSel: ".og-mesa" }) as El;
    expect(host.dataset.kind).toBe("flor");
    expect(host.children.filter(c => c.className.includes("fr-face"))).toHaveLength(3);
    expect(host.children.find(c => c.className === "fr-label")?.textContent).toBe("Beltrano cantou Flor: 37 pontos");
    expect(host.attrs.role).toBe("status");
  });

  it("Envido ganho: só as cartas do Envido e o rótulo do Envido", () => {
    const { call, dom } = loadHelpers();
    dom.registry.set("og-my-hand", dom.make("div"));
    const host = call("playFoldReveal", { reveal: { kind: "envido", points: 33, cards: [card(7, "Ouros"), card(6, "Ouros")] }, who: "Você", fromId: "og-my-hand", mesaSel: ".og-mesa" }) as El;
    expect(host.children.filter(c => c.className.includes("fr-face"))).toHaveLength(2);
    expect(host.children.find(c => c.className === "fr-label")?.textContent).toBe("Você ganhou o Envido: 33 pontos");
  });

  it("nada a mostrar: as cartas restantes vão viradas ao baralho, sem rótulo e sem mostrar valores", () => {
    const { call, dom } = loadHelpers();
    dom.registry.set("og-opp-hand", dom.make("div"));
    const host = call("playFoldReveal", { reveal: { kind: "deck", count: 3 }, who: "Beltrano", fromId: "og-opp-hand", mesaSel: ".og-mesa" }) as El;
    expect(host.dataset.kind).toBe("deck");
    expect(host.children.filter(c => c.className.includes("fr-face"))).toHaveLength(0);
    expect(host.children.filter(c => c.className.includes("fr-back")).length).toBe(4); // o monte + as 3 cartas
    expect(host.children.some(c => c.className === "fr-label")).toBe(false);
  });

  it("sai da tela sozinha (nada fica preso na mesa)", () => {
    const { call, dom } = loadHelpers();
    dom.registry.set("og-opp-hand", dom.make("div"));
    call("playFoldReveal", { reveal: { kind: "deck", count: 3 }, who: "X", fromId: "og-opp-hand", mesaSel: ".m" });
    expect(dom.registry.has("fold-reveal")).toBe(true);
    for (const t of dom.timers) t.fn();
    expect(dom.registry.has("fold-reveal")).toBe(false);
  });

  it("a mão seguinte espera a mostra: 1,2 s para baralho; mais para Flor e Envido", () => {
    const { call } = loadHelpers();
    expect(call("foldRevealMs", null)).toBe(0);
    expect(call("foldRevealMs", { kind: "deck" })).toBe(900);
    expect(call("foldRevealMs", { kind: "flor" })).toBeGreaterThan(2500);
    expect(call("foldRevealMs", { kind: "envido" })).toBeGreaterThan(2500);
  });
});

describe("contra a máquina: quem corre mostra só o que cantou", () => {
  const dealt = [card(7, "Ouros"), card(6, "Ouros"), card(4, "Copas")];
  const world = (g: Record<string, unknown>) => loadHelpers({ TT_G: { dealt: { hu: dealt, ai: dealt }, pHand: [dealt[0]], aiHand: [dealt[0], dealt[1]], hFlor: { hu: false, ai: false }, florChal: null, envWinner: null, ...g } });
  it("cantou Flor: mostra as três cartas", () => {
    const { call } = world({ hFlor: { hu: true, ai: false }, florChal: "hu" });
    const reveal = call("machineFoldReveal", "hu") as { kind: string; cards: unknown[] };
    expect(reveal.kind).toBe("flor");
    expect(reveal.cards).toHaveLength(3);
  });
  it("ganhou o Envido: só as cartas do Envido", () => {
    const { call } = world({ envWinner: "ai" });
    const reveal = call("machineFoldReveal", "ai") as { kind: string; cards: unknown[]; points: number };
    expect(reveal.kind).toBe("envido");
    expect(reveal.cards).toHaveLength(2);
    expect(reveal.points).toBe(33);
  });
  it("perdeu o Envido ou não cantou nada: cartas restantes ao baralho, viradas", () => {
    const { call } = world({ envWinner: "ai" });
    expect(call("machineFoldReveal", "hu")).toEqual({ kind: "deck", count: 1 });
    expect(call("machineFoldReveal", "ai")).toMatchObject({ kind: "envido" });
    const none = world({});
    expect(none.call("machineFoldReveal", "ai")).toEqual({ kind: "deck", count: 2 });
  });
  // P2-FLOR-02: quem cantou Flor ou Contra-Flor na mão mostra a Flor, mesmo que florChal já tenha passado para o outro lado.
  it("Flor do jogador e Contra-Flor da máquina (florChal = ai): os DOIS mostram a Flor ao correr", () => {
    const { call } = world({ hFlor: { hu: true, ai: true }, florChal: "ai", florSung: { hu: true, ai: true } });
    expect(call("machineFoldReveal", "hu")).toMatchObject({ kind: "flor" });
    expect(call("machineFoldReveal", "ai")).toMatchObject({ kind: "flor" });
  });
  it("Flor da máquina e Contra-Flor do jogador (florChal = hu): os DOIS mostram a Flor ao correr", () => {
    const { call } = world({ hFlor: { hu: true, ai: true }, florChal: "hu", florSung: { hu: true, ai: true } });
    expect(call("machineFoldReveal", "ai")).toMatchObject({ kind: "flor" });
    expect(call("machineFoldReveal", "hu")).toMatchObject({ kind: "flor" });
  });
  it("tem Flor mas não cantou (florSung falso, florChal nulo): vai ao baralho; quem cantou só ele mostra", () => {
    const { call } = world({ hFlor: { hu: true, ai: true }, florChal: null, florSung: { hu: false, ai: false } });
    expect(call("machineFoldReveal", "hu")).toMatchObject({ kind: "deck" });
    const one = world({ hFlor: { hu: true, ai: true }, florChal: null, florSung: { hu: false, ai: true } });
    expect(one.call("machineFoldReveal", "ai")).toMatchObject({ kind: "flor" });
    expect(one.call("machineFoldReveal", "hu")).toMatchObject({ kind: "deck" });
  });
  it("a mão nova zera florSung (não vaza de uma mão para a outra)", () => {
    expect(runtime).toMatch(/florSung:\{hu:false,ai:false\}/);
  });
  // P3-FLOR-06: o tempo devolvido por playMachineFoldReveal cobre a mostra (fim de partida espera por ele).
  it("playMachineFoldReveal devolve pelo menos a duração da mostra (Flor > 1,2 s) e nunca menos de 1,2 s", () => {
    const { call, dom } = loadHelpers({ TT_G: { dealt: { hu: dealt, ai: dealt }, pHand: [], aiHand: [], hFlor: { hu: true, ai: false }, florChal: "hu", florSung: { hu: true, ai: false }, envWinner: null } });
    void dom;
    const flor = call("playMachineFoldReveal", "hu") as number;
    expect(flor).toBeGreaterThan(2500);
    const deck = loadHelpers({ TT_G: { dealt: { hu: dealt, ai: dealt }, pHand: [dealt[0]], aiHand: [], hFlor: { hu: false, ai: false }, florChal: null, florSung: { hu: false, ai: false }, envWinner: null } });
    expect(deck.call("playMachineFoldReveal", "hu") as number).toBeGreaterThanOrEqual(1200);
  });
});

describe("ligações no jogo (texto do runtime)", () => {
  it("online: a Flor é aceita como resposta, a faixa do Truco volta e os eventos de correr mostram as cartas", () => {
    // O quarto argumento é o valor do Não quero em equipes: o servidor manda o foldPoints (igual ao Correr; P2-059-03).
    expect(runtime).toContain("renderOnlineTrucoAnswer(actionsEl, Number(trucoCall.dataset.level), onlineCanAnswerFlor(state) ? myHandPts : null,\n      state.isTeamGame ? state.foldPoints : null);");
    expect(runtime).toMatch(/backFromFlor[\s\S]{0,400}showOnlineTrucoModal\(/);
    expect(runtime.match(/showOnlineFoldReveal\(data\);/g)?.length).toBe(2); // player_folded e truco_refused
    expect(runtime).toContain("if (data.direct || data.auto) closeOnlineModal('m-online-envido');"); // flor_resolved direta (PR #28: `direct`)
  });
  it("contra a máquina: a tecla F segue respondendo ao Truco com Flor (sem botão novo) e correr usa a mostra", () => {
    // atalho F: vale na vez do jogador e também com a pergunta do Truco aberta
    // P3-064-01: a tecla, o botão e a execução usam a mesma condição (canHumanOpenFlor), que inclui a resposta ao Truco.
    expect(runtime).toContain("if(canHumanOpenFlor())humanFlor('flor');break;");
    expect(runtime).toContain("const canSing=(TT_G.phase==='playing'&&TT_G.turn==='hu')||trucoAnswerOpen();\n  return !!canSing&&!stepPending()&&TT_G.rw.length===0&&!TT_G.pfirst.hu&&!!TT_G.hFlor.hu&&!TT_G.envRes&&TT_G.florChal===null;");
    expect(runtime).not.toMatch(/sideBtn\('sb-flor'[^\n]*trucoAnswer/);
    expect(runtime.match(/const revealWait=playMachineFoldReveal\('(hu|ai)'\);TT_G\._revealWait=revealWait;/g)?.length).toBe(3);
    // última mão: a tela de fim (m-go) espera a mostra; o resultado e a premiação não mudam
    expect(runtime).toContain("setTimeout(()=>modal.classList.remove('hidden'),500+(Number(TT_G._revealWait)||0));");
    // online: o fim de partida por correr espera a mostra (#fold-reveal) antes de abrir a tela final
    expect(runtime).toMatch(/function showOnlineGameOver\(isWin, data, youLeft = false, waited = 0, ctx = null\)[\s\S]{0,1200}fold-reveal/);
  });
});

// Rodada 3, P2-FLOR-07: a tela de fim que espera a mostra das cartas não aparece em outra partida.
describe("showOnlineGameOver atrasado (fim por correr) é preso à navegação, à conta e à mesa", () => {
  function gameOverWorld() {
    const dom = makeDom();
    const modals: string[] = [];
    const context: Record<string, unknown> = {
      document: dom.document,
      setTimeout: (fn: () => void, ms: number) => { dom.timers.push({ fn, ms }); return dom.timers.length; },
      onlineNavigationGen: 1, sioRoom: null, sioGameActive: false, sioGameState: null, uid: 7,
      currentSocketUserId: () => (context as { uid: number }).uid,
      closeOnlineModal: () => {}, onlineEnvidoLineFor: () => "", lastOnlineEnvidoReveal: null,
    };
    (dom.document.body as unknown as { insertAdjacentHTML: (w: string, h: string) => void }).insertAdjacentHTML = (_w, html) => { modals.push(html); };
    vm.createContext(context);
    vm.runInContext(slice("function showOnlineGameOver(", "// ── Chat ──"), context);
    const show = () => (vm.runInContext("showOnlineGameOver", context) as (...a: unknown[]) => void)(true, { roomCode: "ABCD", score: { p1: 3, p2: 0 } });
    const reveal = () => dom.registry.set("fold-reveal", dom.make("div"));
    const runTimers = () => { const pending = dom.timers.splice(0); for (const t of pending) t.fn(); };
    return { context, dom, modals, show, reveal, runTimers };
  }
  it("sem mostra na tela, abre direto", () => {
    const w = gameOverWorld();
    w.show();
    expect(w.modals).toHaveLength(1);
  });
  it("com a mostra na tela espera; some a mostra e o resultado da mesma navegação aparece", () => {
    const w = gameOverWorld();
    w.reveal(); w.show();
    expect(w.modals).toHaveLength(0);
    w.dom.registry.delete("fold-reveal");
    w.runTimers();
    expect(w.modals).toHaveLength(1);
  });
  it("entrou em outra mesa durante a espera: o resultado antigo é descartado", () => {
    const w = gameOverWorld();
    w.reveal(); w.show();
    w.context.onlineNavigationGen = 2; w.context.sioRoom = "ZZZZ"; w.context.sioGameActive = true;
    w.dom.registry.delete("fold-reveal");
    w.runTimers();
    expect(w.modals).toHaveLength(0);
  });
  it("trocou de conta durante a espera: o resultado antigo é descartado", () => {
    const w = gameOverWorld();
    w.reveal(); w.show();
    w.context.uid = 8;
    w.dom.registry.delete("fold-reveal");
    w.runTimers();
    expect(w.modals).toHaveLength(0);
  });
  it("a navegação mudou sem sala nova (saiu e voltou): também descarta", () => {
    const w = gameOverWorld();
    w.reveal(); w.show();
    w.context.onlineNavigationGen = 3;
    w.dom.registry.delete("fold-reveal");
    w.runTimers();
    expect(w.modals).toHaveLength(0);
  });
});

// Rodada 3, P3-FLOR-06 residual: a espera de uma desistência intermediária não atrasa o fim de uma mão posterior.
describe("TT_G._revealWait vale só para a mão em que alguém correu", () => {
  it("deal() zera a espera e o fim consome o valor", () => {
    expect(runtime).toMatch(/TT_G\._revealWait=0; \/\/ a espera da mostra de quem correu vale só para o fim da mesma mão\s*\n\s*Object\.assign\(TT_G,\{/);
    expect(runtime).toContain("500+(Number(TT_G._revealWait)||0));TT_G._revealWait=0;");
  });
});

// Rodada 3, P2-FLOR-01: o botão Flor de quem responde fora da vez (equipes) nasce do estado.
describe("equipes: botão Flor de quem responde fora da vez", () => {
  it("é desenhado a partir de canFlorAnswer, sem depender do painel do Truco/Envido nem do assento da vez", () => {
    expect(runtime).toMatch(/const florOnly = !trucoCall && !document\.getElementById\('m-online-envido'\) && onlineCanAnswerFlor\(state\)\s*\n\s*&& \(state\.phase === 'truco_neg' \|\| state\.phase === 'envido_neg'\);/);
    expect(runtime).toContain("flor.id = 'og-flor-only';");
    expect(runtime).toContain("emitOnlineGameplayAction('call_flor', { action: 'flor' }");
  });
});
