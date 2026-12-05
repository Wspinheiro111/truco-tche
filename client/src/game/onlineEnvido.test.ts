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
};

function load(state: Record<string, unknown> | null, extra: Record<string, unknown> = {}) {
  const start = runtime.indexOf("function showOnlineEnvidoModal(");
  const end = runtime.indexOf("// ── Chat ──", start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const nodes = new Map<string, FakeNode>();
  const inserted: string[] = [];
  const document = {
    body: {
      insertAdjacentHTML: (_where: string, html: string) => {
        inserted.push(html);
        const id = /id="([^"]+)"/.exec(html)?.[1] ?? "";
        const action = /data-action="([^"]+)"/.exec(html)?.[1];
        const node: FakeNode = {
          id, html, dataset: action ? { action } : {}, removed: false, listeners: {},
          remove: () => { node.removed = true; nodes.delete(id); },
          addEventListener: (type, fn) => { (node.listeners[type] ||= []).push(fn); },
        };
        nodes.set(id, node);
      },
    },
    getElementById: (id: string) => nodes.get(id) ?? null,
  };
  const context: Record<string, unknown> = {
    document, sioGameState: state, sioRole: "p2", sioRoom: "SALA1", calcEnvido,
    escapeRoomText: (v: unknown) => String(v ?? "").replace(/[&<>'"]/g, c => `&#${c.charCodeAt(0)};`),
    renderOnlineGame: () => {},
    ...extra,
  };
  vm.createContext(context);
  vm.runInContext(runtime.slice(start, end), context);
  // A volta da negociação depois de recarregar ou reconectar (fica em outro trecho do runtime).
  const restoreStart = runtime.indexOf("function restorePendingOnlineNegotiation(state)");
  const restoreEnd = runtime.indexOf("// ── Socket.io Connection ──", restoreStart);
  expect(restoreStart).toBeGreaterThan(-1);
  expect(restoreEnd).toBeGreaterThan(restoreStart);
  vm.runInContext(runtime.slice(restoreStart, restoreEnd), context);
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

  it("quando o Envido fecha a partida, a tela de fim traz os pontos dos dois", () => {
    const { call, nodes } = load(myState());
    call("showOnlineEnvidoResult", { accepted: true, winnerName: "W9", points: 12, envidoPoints: { p1: 27, p2: 33 } });
    call("showOnlineGameOver", false, { winner: "p1", score: { p1: 12, p2: 3 }, roomCode: "SALA1" });
    expect(nodes.has("m-online-envido-result")).toBe(false);
    const over = nodes.get("m-online-gameover")!;
    expect(over.html).toContain("12 × 3");
    expect(over.html).toContain("Envido: tu 33 × 27 W9 &#60;Distribuidora&#62;");
  });

  it("sem Envido recente, a tela de fim fica como antes", () => {
    const { call, nodes } = load(myState());
    call("showOnlineGameOver", true, { winner: "p2", score: { p1: 5, p2: 12 } });
    expect(nodes.get("m-online-gameover")!.html).not.toContain("og-gameover-envido");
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
