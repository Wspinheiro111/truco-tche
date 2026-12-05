// O Envido e o fim de partida na mesa online 1×1 (runtime clássico em client/public/game-runtime.js).
// Homologação de 2026-12-05: o pedido de Falta Envido cobria a mesa inteira e não dizia os pontos de quem
// responde; depois do Quero só aparecia um aviso rápido, e quando o Envido fechava a partida a tela de fim
// vinha por cima sem os pontos de cada um. E o "Voltar ao Lobby" reabria a espera da sala antiga.
// Só a tela muda: motor, servidor, regras e pontuação ficam iguais.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { calcEnvido } from "../../../shared/gameEngine";

const runtime = readFileSync(resolve(process.cwd(), "client/public/game-runtime.js"), "utf8");

type FakeNode = {
  id: string; html: string; dataset: Record<string, string>; removed: boolean;
  remove: () => void; addEventListener: (type: string, fn: (e: { target: unknown }) => void) => void;
  listeners: Record<string, ((e: { target: unknown }) => void)[]>;
  setAttribute?: (k: string, v: string) => void; append?: (...a: unknown[]) => void; appendChild?: (n: unknown) => void;
  className?: string; textContent?: string;
};

// Um trecho do runtime entre duas marcas (as funções ficam em lugares diferentes do arquivo).
function slice(from: string, to: string) {
  const start = runtime.indexOf(from);
  const end = runtime.indexOf(to, start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return runtime.slice(start, end);
}

function load(state: Record<string, unknown> | null, extra: Record<string, unknown> = {}) {
  const nodes = new Map<string, FakeNode>();
  const inserted: string[] = [];
  const makeNode = (id: string, html = ""): FakeNode => {
    const node: FakeNode = {
      id, html, dataset: {}, removed: false, listeners: {},
      remove: () => { node.removed = true; if (nodes.get(node.id) === node) nodes.delete(node.id); },
      addEventListener: (type, fn) => { (node.listeners[type] ||= []).push(fn); },
      setAttribute: () => {}, append: () => {}, appendChild: () => {},
    };
    return node;
  };
  const document = {
    body: {
      insertAdjacentHTML: (_where: string, html: string) => {
        inserted.push(html);
        const node = makeNode(/id="([^"]+)"/.exec(html)?.[1] ?? "", html);
        const action = /data-action="([^"]+)"/.exec(html)?.[1];
        const sig = /data-sig="([^"]+)"/.exec(html)?.[1];
        if (action) node.dataset.action = action;
        if (sig) node.dataset.sig = sig;
        nodes.set(node.id, node);
      },
      appendChild: (node: FakeNode) => { nodes.set(node.id, node); },
    },
    getElementById: (id: string) => nodes.get(id) ?? null,
    createElement: () => makeNode(""),
    querySelector: () => null,
  };
  const context: Record<string, unknown> = {
    document, sioGameState: state, sioRole: "p2", sioRoom: "SALA1", calcEnvido,
    escapeRoomText: (v: unknown) => String(v ?? "").replace(/[&<>'"]/g, c => `&#${c.charCodeAt(0)};`),
    renderOnlineGame: () => {},
    TT_TN: { 2: "Truco", 3: "Retruco", 4: "Vale Quatro" }, TT_TP: { 1: 1, 2: 2, 3: 3, 4: 4 },
    sessionStorage: { removeItem: () => {} }, stopOnlineStateSync: () => {}, sioGameActive: true,
    ...extra,
  };
  vm.createContext(context);
  vm.runInContext(slice("function showOnlineEnvidoModal(", "// ── Chat ──"), context);
  // A volta da negociação depois de recarregar ou reconectar.
  vm.runInContext(slice("function restorePendingOnlineNegotiation(state)", "// ── Socket.io Connection ──"), context);
  // O pedido de Truco recebido (faixa na mesa) e a liberação da mesa.
  vm.runInContext(slice("function showOnlineTrucoModal(data)", "// Botões da resposta ao Truco"), context);
  vm.runInContext(slice("function releaseOnlineTable()", "function confirmLeaveOnlineMatch"), context);
  const call = (fn: string, ...args: unknown[]) => (vm.runInContext(fn, context) as (...a: unknown[]) => unknown)(...args);
  return { call, nodes, inserted, context };
}

const card = (rank: number, suit: string) => ({ id: `${rank}-${suit}`, rank, suit, ev: rank >= 10 ? 0 : rank });
// Tu és p2 e tens 7 e 6 de Ouros na mão (envido 33) mais um 4 de Copas.
const myState = (extra: Record<string, unknown> = {}) => ({
  myRole: "p2", opponentName: "W9 <Distribuidora>", roomCode: "SALA1",
  myHand: [card(7, "Ouros"), card(6, "Ouros"), card(4, "Copas")], table: [], ...extra,
});

describe("pedido de Envido na mesa online", () => {
  it("mostra os teus pontos de envido e deixa a mesa aparecer em volta", () => {
    const { call, nodes } = load(myState());
    call("showOnlineEnvidoModal", { action: "falta_envido", bet: 12, callerName: "William" });
    const modal = nodes.get("m-online-envido");
    expect(modal).toBeTruthy();
    expect(modal!.html).toContain("Falta Envido");
    expect(modal!.html).toContain("Seus pontos de envido: <strong>33</strong>");
    expect(modal!.html).toContain("12 pontos</strong> em jogo");
    // Fundo translúcido no lugar do couro opaco de .modal, e o painel no meio da tela.
    expect(modal!.html).toMatch(/class="modal" id="m-online-envido"[^>]*style="background:rgba\(10,6,2,\.38\)[^"]*align-items:center/);
  });

  it("conta a tua carta já jogada na vaza (o envido é da mão inteira)", () => {
    const { call } = load(null);
    const state = myState({
      myHand: [card(6, "Ouros"), card(4, "Copas")],
      table: [{ player: "p1", card: card(3, "Espadas") }, { player: "p2", card: card(7, "Ouros") }],
    });
    expect(call("onlineMyEnvidoPoints", state)).toBe(33);
    expect(call("onlineMyEnvidoPoints", null)).toBeNull();
  });

  it("na volta depois de recarregar ou reconectar, os pontos saem do estado que acabou de chegar", () => {
    // O game_state chama restorePendingOnlineNegotiation antes de guardar o estado novo em
    // sioGameState: depois de recarregar ele é null; depois de reconectar, é o de antes.
    const incoming = myState({
      phase: "envido_neg", turn: "p2", envidoChain: ["envido"], envidoBet: 2, envidoCaller: "p1",
      names: { p1: "William", p2: "Will" },
    });
    const refreshed = load(null);
    refreshed.call("restorePendingOnlineNegotiation", incoming);
    expect(refreshed.nodes.get("m-online-envido")!.html).toContain("Seus pontos de envido: <strong>33</strong>");

    const previousHand = myState({ myHand: [card(1, "Espadas"), card(5, "Bastos"), card(3, "Copas")] });
    const reconnected = load(previousHand);
    expect(reconnected.call("onlineMyEnvidoPoints", previousHand)).not.toBe(33);
    reconnected.call("restorePendingOnlineNegotiation", incoming);
    const modal = reconnected.nodes.get("m-online-envido")!;
    expect(modal.html).toContain("Seus pontos de envido: <strong>33</strong>");
    expect(modal.html).toContain("William");
  });

  it("a Flor continua com o painel de antes (sem fundo novo nem pontos)", () => {
    const { call, nodes } = load(myState({ hasFlor: { p1: false, p2: false } }));
    call("showOnlineFlorModal", { action: "flor", bet: 3, callerName: "William" });
    const modal = nodes.get("m-online-flor")!;
    expect(modal.html).not.toContain("Seus pontos de envido");
    expect(modal.html).not.toContain("rgba(10,6,2,.38)");
  });
});

describe("resultado do Envido na mesa online", () => {
  it("mostra os pontos dos dois, sem bloquear a mesa, e some sozinho", () => {
    const { call, nodes } = load(myState());
    call("showOnlineEnvidoResult", { accepted: true, winnerName: "W9", points: 12, envidoPoints: { p1: 27, p2: 33 } });
    const banner = nodes.get("m-online-envido-result")!;
    expect(banner.html).toContain("Tu: <strong>33</strong>");
    expect(banner.html).toContain("W9 &#60;Distribuidora&#62;: <strong>27</strong>");
    expect(banner.html).toContain("W9 ganhou 12 pontos");
    expect(banner.html).toContain('role="status"');
    expect(banner.html).toContain("pointer-events:none");
    expect(banner.html).toContain("animation:fadeIn .4s ease 6s reverse forwards");
    // A animação de um filho (o painel sobe) não tira o aviso; a do próprio aviso tira.
    banner.listeners.animationend.forEach(fn => fn({ target: {} }));
    expect(banner.removed).toBe(false);
    banner.listeners.animationend.forEach(fn => fn({ target: banner }));
    expect(banner.removed).toBe(true);
  });

  // O servidor manda o estado da mesa antes do envido_resolved: quando o Envido fecha a partida,
  // esse estado já é o fim (fase game_over, vencedor e placar finais).
  const resolved = { accepted: true, winnerName: "W9", points: 12, envidoPoints: { p1: 27, p2: 33 } };
  const endedByEnvido = (score: Record<string, number>, winner = "p1") => myState({ phase: "game_over", winner, score });
  // Ordem do runtime no game_over: libera a mesa e depois mostra a tela de fim.
  const gameOver = (h: ReturnType<typeof load>, isWin: boolean, data: Record<string, unknown>) => {
    h.call("releaseOnlineTable");
    h.call("showOnlineGameOver", isWin, data);
    return h.nodes.get("m-online-gameover")!.html;
  };

  it("Falta Envido que fecha a partida a 0 × 0: a tela de fim traz os pontos dos dois", () => {
    const h = load(endedByEnvido({ p1: 12, p2: 0 }));
    h.call("showOnlineEnvidoResult", resolved);
    const html = gameOver(h, false, { winner: "p1", score: { p1: 12, p2: 0 }, roomCode: "SALA1", isWalkover: false, left: false });
    expect(h.nodes.has("m-online-envido-result")).toBe(false);
    expect(html).toContain("12 × 0");
    expect(html).toContain("Envido: tu 33 × 27 W9 &#60;Distribuidora&#62;");
  });

  it("Envido comum que completa os 12: também traz os pontos", () => {
    const h = load(endedByEnvido({ p1: 3, p2: 12 }, "p2"));
    h.call("showOnlineEnvidoResult", { ...resolved, winnerName: "Will", points: 2 });
    expect(gameOver(h, true, { winner: "p2", score: { p1: 3, p2: 12 }, roomCode: "SALA1" })).toContain("Envido: tu 33 × 27");
  });

  it("Envido que não fecha a partida, seguido de Truco que fecha: sem a linha do Envido", () => {
    const h = load(myState({ phase: "playing", score: { p1: 3, p2: 5 } }));
    h.call("showOnlineEnvidoResult", { ...resolved, points: 2 });
    h.context.sioGameState = myState({ phase: "game_over", winner: "p2", score: { p1: 3, p2: 12 } });
    expect(gameOver(h, true, { winner: "p2", score: { p1: 3, p2: 12 }, roomCode: "SALA1" })).not.toContain("og-gameover-envido");
  });

  it("Envido seguido de saída da mesa ou de W.O.: sem a linha do Envido", () => {
    for (const end of [{ left: true }, { isWalkover: true }]) {
      const notDecisive = load(myState({ phase: "playing", score: { p1: 3, p2: 5 } }));
      notDecisive.call("showOnlineEnvidoResult", { ...resolved, points: 2 });
      expect(gameOver(notDecisive, false, { winner: "p1", score: { p1: 3, p2: 5 }, roomCode: "SALA1", ...end })).not.toContain("og-gameover-envido");
      // Mesmo com um Envido que fechou a partida guardado, um fim por saída ou W.O. não leva a linha.
      const decisive = load(endedByEnvido({ p1: 12, p2: 0 }));
      decisive.call("showOnlineEnvidoResult", resolved);
      expect(gameOver(decisive, false, { winner: "p1", score: { p1: 12, p2: 0 }, roomCode: "SALA1", ...end })).not.toContain("og-gameover-envido");
    }
    // Quem saiu não vê a linha.
    const youLeft = load(endedByEnvido({ p1: 12, p2: 0 }));
    youLeft.call("showOnlineEnvidoResult", resolved);
    youLeft.call("showOnlineGameOver", false, { winner: "p1", score: { p1: 12, p2: 0 }, roomCode: "SALA1" }, true);
    expect(youLeft.nodes.get("m-online-gameover")!.html).not.toContain("og-gameover-envido");
  });

  it("o fim que chega muito depois (reconexão sem recarregar) ainda traz a linha: não há prazo", () => {
    const h = load(endedByEnvido({ p1: 12, p2: 0 }));
    h.call("showOnlineEnvidoResult", resolved);
    // O relógio anda 10 minutos: a linha não depende dele.
    vm.runInContext("Date.now = () => 9e15", h.context);
    // Mesmo formato do fim gravado que o servidor entrega na reconexão (persistedFinishEvent).
    const html = gameOver(h, false, { roomCode: "SALA1", winner: "p1", winnerName: "W9", score: { p1: 12, p2: 0 }, isWalkover: false, left: false });
    expect(html).toContain("Envido: tu 33 × 27");
  });

  it("fim de outra sala, sem sala, com outro placar ou outro vencedor: sem a linha", () => {
    const ends = [
      { winner: "p1", score: { p1: 12, p2: 0 }, roomCode: "SALA2" },
      { winner: "p1", score: { p1: 12, p2: 0 } },
      { winner: "p1", score: { p1: 12, p2: 4 }, roomCode: "SALA1" },
      { winner: "p2", score: { p1: 12, p2: 0 }, roomCode: "SALA1" },
    ];
    for (const end of ends) {
      const h = load(endedByEnvido({ p1: 12, p2: 0 }));
      h.call("showOnlineEnvidoResult", resolved);
      expect(gameOver(h, false, end)).not.toContain("og-gameover-envido");
    }
  });

  it("o estado de fim de outra sala não marca o Envido como decisivo", () => {
    const h = load(myState({ phase: "game_over", winner: "p1", score: { p1: 12, p2: 0 }, roomCode: "SALA9" }));
    h.call("showOnlineEnvidoResult", resolved);
    expect(gameOver(h, false, { winner: "p1", score: { p1: 12, p2: 0 }, roomCode: "SALA9" })).not.toContain("og-gameover-envido");
  });

  it("sem Envido recente, a tela de fim fica como antes", () => {
    const { call, nodes } = load(myState());
    call("showOnlineGameOver", true, { winner: "p2", score: { p1: 5, p2: 12 } });
    expect(nodes.get("m-online-gameover")!.html).not.toContain("og-gameover-envido");
  });
});

describe("duplas e trios ficam com o painel de Envido de antes", () => {
  // Estado de mesa por equipes, como o servidor manda (emitTeamGameState): isTeamGame e a mão de quem joga.
  const teamState = (myRole: string, extra: Record<string, unknown> = {}) => myState({
    isTeamGame: true, myRole, turn: myRole, phase: "envido_neg", envidoChain: ["envido"], envidoBet: 2,
    envidoCaller: "p1", names: { p1: "William" }, ...extra,
  });
  const expectOldPanel = (html: string) => {
    expect(html).toContain('id="m-online-envido"');
    expect(html).toContain("2 pontos</strong> em jogo");
    expect(html).not.toContain("Seus pontos de envido");
    expect(html).not.toContain("rgba(10,6,2,.38)");
    expect(html).not.toContain("data-sig");
  };

  for (const [mode, role] of [["2×2", "p2"], ["3×3", "p4"]]) {
    it(`${mode}: pedido recebido`, () => {
      const h = load(teamState(role));
      h.call("showOnlineEnvidoModal", { action: "envido", bet: 2, callerName: "William" });
      expectOldPanel(h.nodes.get("m-online-envido")!.html);
    });

    it(`${mode}: volta da negociação depois de recarregar ou reconectar`, () => {
      const h = load(null);
      h.call("restorePendingOnlineNegotiation", teamState(role));
      expectOldPanel(h.nodes.get("m-online-envido")!.html);
      // Painel já aberto nas duplas/trios: fica como antes (não é trocado).
      const open = h.nodes.get("m-online-envido")!;
      h.call("restorePendingOnlineNegotiation", teamState(role, { envidoBet: 5, envidoChain: ["real_envido"] }));
      expect(h.nodes.get("m-online-envido")).toBe(open);
    });
  }
});

describe("painel de Envido já aberto na volta da negociação (1×1)", () => {
  const pending = (extra: Record<string, unknown> = {}) => myState({
    phase: "envido_neg", turn: "p2", envidoChain: ["envido"], envidoBet: 2, envidoCaller: "p1", names: { p1: "William" }, ...extra,
  });

  it("painel antigo, mesma ação e outros pontos: dá lugar ao atual, sem duplicar", () => {
    const h = load(myState({ myHand: [card(1, "Espadas"), card(5, "Bastos"), card(3, "Copas")] }));
    h.call("showOnlineEnvidoModal", { action: "envido", bet: 2, callerName: "William" });
    expect(h.nodes.get("m-online-envido")!.html).not.toContain("<strong>33</strong>");
    h.call("restorePendingOnlineNegotiation", pending());
    const html = h.nodes.get("m-online-envido")!.html;
    expect(html).toContain("Seus pontos de envido: <strong>33</strong>");
    expect(h.inserted.filter(item => item.includes('id="m-online-envido"'))).toHaveLength(2);
  });

  it("painel antigo, mesma ação e outro valor: dá lugar ao atual", () => {
    const h = load(myState());
    h.call("showOnlineEnvidoModal", { action: "falta_envido", bet: 12, callerName: "William" });
    h.call("restorePendingOnlineNegotiation", pending({ envidoChain: ["falta_envido"], envidoBet: 9 }));
    expect(h.nodes.get("m-online-envido")!.html).toContain("9 pontos</strong> em jogo");
  });

  it("painel que já mostra o atual: fica o mesmo, sem recriar", () => {
    const h = load(myState());
    h.call("showOnlineEnvidoModal", { action: "envido", bet: 2, callerName: "William" });
    const open = h.nodes.get("m-online-envido");
    h.call("restorePendingOnlineNegotiation", pending());
    expect(h.nodes.get("m-online-envido")).toBe(open);
    expect(h.inserted).toHaveLength(1);
  });
});

describe("aviso do resultado do Envido: não atrapalha a mesa e sai na hora certa", () => {
  const resolved = { accepted: true, winnerName: "W9", points: 2, envidoPoints: { p1: 27, p2: 33 } };

  it("só o Ok recebe toque; o resto do aviso deixa passar para a mesa", () => {
    const h = load(myState({ phase: "playing" }));
    h.call("showOnlineEnvidoResult", resolved);
    const html = h.nodes.get("m-online-envido-result")!.html;
    expect(html).not.toContain("pointer-events:auto\">");
    expect(html).toMatch(/class="sheet" style="[^"]*pointer-events:none"/);
    expect(html).toMatch(/<button[^>]*style="pointer-events:auto"[^>]*>Ok<\/button>/);
  });

  it("um pedido novo (Truco, Envido, Flor) tira o aviso da frente", () => {
    const truco = load(myState({ phase: "playing" }));
    truco.call("showOnlineEnvidoResult", resolved);
    truco.call("showOnlineTrucoModal", { level: 2, callerName: "William" });
    expect(truco.nodes.has("m-online-envido-result")).toBe(false);
    expect(truco.nodes.has("m-online-truco")).toBe(true);

    const flor = load(myState({ phase: "playing", hasFlor: { p1: false, p2: false } }));
    flor.call("showOnlineEnvidoResult", resolved);
    flor.call("showOnlineFlorModal", { action: "flor", bet: 3, callerName: "William" });
    expect(flor.nodes.has("m-online-envido-result")).toBe(false);
  });

  it("sai ao liberar a mesa e quando a animação é interrompida", () => {
    const released = load(myState({ phase: "playing" }));
    released.call("showOnlineEnvidoResult", resolved);
    released.call("releaseOnlineTable");
    expect(released.nodes.has("m-online-envido-result")).toBe(false);

    const cancelled = load(myState({ phase: "playing" }));
    cancelled.call("showOnlineEnvidoResult", resolved);
    const banner = cancelled.nodes.get("m-online-envido-result")!;
    banner.listeners.animationcancel.forEach(fn => fn({ target: {} }));
    expect(banner.removed).toBe(false);
    banner.listeners.animationcancel.forEach(fn => fn({ target: banner }));
    expect(banner.removed).toBe(true);
  });
});

describe("Voltar ao Lobby", () => {
  it("abre o lobby pelo mesmo caminho do atalho Online (lista de salas, sem a espera antiga)", () => {
    const { call, nodes } = load(myState());
    call("showOnlineGameOver", true, { winner: "p2", score: { p1: 5, p2: 12 } });
    const html = nodes.get("m-online-gameover")!.html;
    expect(html).toContain("closeOnlineModal('m-online-gameover');openOnlineLobby()");
    expect(html).not.toContain("show('online-lobby')");
  });
});
