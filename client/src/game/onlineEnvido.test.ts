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
  const handlers: Record<string, unknown> = {};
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
        // Como no navegador: o atributo volta com as entidades decodificadas.
        const sig = /data-sig="([^"]+)"/.exec(html)?.[1]?.replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)));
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
    // O que resetSocketSession e o aviso de sessão encerrada usam.
    sio: { disconnect: () => {}, on: (event: string, fn: unknown) => { handlers[event] = fn; } },
    sioReconnectTimer: null, dropRetiredSocket: () => {}, _sioAuthCallbacks: [], toast: () => {},
    window: { saveLocalUser: () => {} },
    // Rodada 4 do PR #23: liberar a mesa e encerrar a sessão também limpam as mesas esperadas e os pedidos de mesa.
    forgetExpectedOnlineTable: () => {}, expectedOnlineTables: new Map(), onlineTableRequests: new Set(),
    // Rodada 5 do PR #23: liberar a mesa e encerrar a sessão também avisam a navegação (P3-23-28); aqui só o aviso importa.
    trackOnlineNavigation: () => {},
    // PR #67: encerrar a mesa ou a sessão também limpa a mão online (trava, organização); aqui só a chamada importa.
    onlineHandClear: () => {},
    // Rodada 3 do PR da Flor (P2-FLOR-07): a tela de fim atrasada é presa à navegação e à conta.
    onlineNavigationGen: 0, currentSocketUserId: () => 1,
    // PR #72: encerrar a sessão também para a fala gravada e a narração; aqui só a chamada importa.
    fxVoiceStop: () => {}, fxFlorDropNarration: () => {}, fxVoiceCtxKey: null,
    ...extra,
  };
  vm.createContext(context);
  vm.runInContext(slice("function showOnlineEnvidoModal(", "// ── Chat ──"), context);
  // A Flor como resposta ao Truco e ao Envido (PR da Flor online): quem pode responder com Flor e o botão.
  vm.runInContext(slice("function onlineCanAnswerFlor(state)", "function respondToOnlineBid("), context);
  // A volta da negociação depois de recarregar ou reconectar.
  vm.runInContext(slice("function restorePendingOnlineNegotiation(state)", "// ── Socket.io Connection ──"), context);
  // O pedido de Truco recebido (faixa na mesa) e a liberação da mesa.
  vm.runInContext(slice("function showOnlineTrucoModal(data)", "// Botões da resposta ao Truco"), context);
  vm.runInContext(slice("function releaseOnlineTable(", "function confirmLeaveOnlineMatch"), context);
  // Fim da sessão: sair da conta, entrar com outra (resetSocketSession) e sessão encerrada em outro aparelho.
  vm.runInContext(slice("function resetSocketSession()", "function ensureSocket()"), context);
  vm.runInContext(slice("sio.on('session_revoked'", "sio.on('game_error'"), context);
  const call = (fn: string, ...args: unknown[]) => (vm.runInContext(fn, context) as (...a: unknown[]) => unknown)(...args);
  return { call, nodes, inserted, context, handlers };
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
    call("showOnlineEnvidoModal", { action: "falta_envido", bet: 7, callerName: "William" });
    const modal = nodes.get("m-online-envido");
    expect(modal).toBeTruthy();
    expect(modal!.html).toContain("Falta Envido");
    expect(modal!.html).toContain("Seus pontos de envido: <strong>33</strong>");
    // Falta envido (Will, 13/12): vale o que falta ao placar mais alto para a meta; o servidor manda esse valor.
    expect(modal!.html).toContain("<strong>7 pontos</strong> em jogo");
    expect(modal!.html).not.toContain("Vale a partida");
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

  it("P3-070-01: o botão Flor diz os pontos da mão inteira, também depois da própria 1ª carta", () => {
    const { call, nodes } = load(null);
    // 20 + 7 + 6 = 33 com a carta jogada; só com as duas que sobram seriam outros pontos.
    const state = myState({
      canFlorAnswer: true,
      myHand: [card(6, "Ouros"), card(4, "Copas")],
      table: [{ player: "p1", card: card(3, "Espadas") }, { player: "p2", card: card(7, "Ouros") }],
    });
    call("showOnlineEnvidoModal", { action: "envido", bet: 2, callerName: "William" }, state);
    const html = nodes.get("m-online-envido")!.html;
    expect(html).toContain("Flor<span class=\"mb-note\">tens 33</span>");
    expect(html).not.toContain("tens 6<");
  });

  it("na volta depois de recarregar ou reconectar, os pontos saem do estado que acabou de chegar", () => {
    // O game_state chama restorePendingOnlineNegotiation antes de guardar o estado novo em
    // sioGameState: depois de recarregar ele é null; depois de reconectar, é o de antes.
    // O game_state do 1×1 não traz `names`: o nome de quem pediu é o opponentName.
    const incoming = myState({
      phase: "envido_neg", turn: "p2", envidoChain: ["envido"], envidoBet: 2, envidoCaller: "p1",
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
    expect(modal.html).toContain("W9 &#60;Distribuidora&#62; fez o pedido");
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
  it("sem os pontos dos dois (servidor antigo), mostra só o vencedor e os pontos ganhos, sem bloquear a mesa, e some sozinho", () => {
    const { call, nodes } = load(myState({ phase: "playing" }));
    // Tu (p2) ganhas o Envido de 2; o evento não traz envidoPoints.
    call("showOnlineEnvidoResult", { accepted: true, winnerName: "Will", points: 2 });
    const banner = nodes.get("m-online-envido-result")!;
    expect(banner.html).not.toContain("<strong>27</strong>");
    expect(banner.html).not.toContain("Tu:");
    expect(banner.html).toContain("Will ganhou 2 pontos");
    expect(banner.html).toContain('role="status"');
    expect(banner.html).toContain("pointer-events:none");
    expect(banner.html).toContain("animation:fadeIn .4s ease 6s reverse forwards");
    // A animação de um filho (o painel sobe) não tira o aviso; a do próprio aviso tira.
    banner.listeners.animationend.forEach(fn => fn({ target: {} }));
    expect(banner.removed).toBe(false);
    banner.listeners.animationend.forEach(fn => fn({ target: banner }));
    expect(banner.removed).toBe(true);
  });

  it("no Quero, no meio da mão, aparecem os pontos dos dois (os teus primeiro), sem as cartas", () => {
    const { call, nodes } = load(myState({ phase: "playing" }));
    call("showOnlineEnvidoResult", { accepted: true, winnerName: "Will", points: 2, envidoPoints: { p1: 27, p2: 33 } });
    const html = nodes.get("m-online-envido-result")!.html;
    // O nome do adversário entra escapado.
    expect(html).toContain("Tu: <strong>33</strong> · W9 &#60;Distribuidora&#62;: <strong>27</strong>");
    expect(html).toContain("Will ganhou 2 pontos");
    expect(html).not.toContain("og-show-cards");
  });

  // Pedido de 13/12 (usuários não entendiam se ganharam ou perderam o Envido): o aviso diz "Você ganhou" ou
  // "Você perdeu" do ponto de vista de quem joga, sem mudar o que já aparecia (pontos dos dois, vencedor e pontos ganhos).
  it("o aviso diz se você ganhou ou perdeu o Envido (pelos pontos; no empate, pelo nome do vencedor)", () => {
    const state = myState({ phase: "playing", myName: "Will" });
    const result = (data: Record<string, unknown>, s: Record<string, unknown> = state) => {
      const h = load(s);
      h.call("showOnlineEnvidoResult", { accepted: true, points: 2, ...data });
      return h.nodes.get("m-online-envido-result")!.html;
    };
    // Tu és p2 (33 contra 27): ganhas.
    const won = result({ winnerName: "Will", envidoPoints: { p1: 27, p2: 33 } });
    expect(won).toContain("🎯 Você ganhou o Envido!");
    expect(won).toContain("pts-head win");
    expect(won).toContain("Will ganhou 2 pontos");
    expect(won).toContain("Tu: <strong>33</strong>");
    // 27 contra 33: perdes.
    const lost = result({ winnerName: "W9 <Distribuidora>", envidoPoints: { p1: 33, p2: 27 } });
    expect(lost).toContain("😕 Você perdeu o Envido");
    expect(lost).toContain("pts-head lose");
    expect(lost).not.toContain("Você ganhou");
    // Empate (ganha quem é mão): vale o nome que o servidor mandou.
    expect(result({ winnerName: "Will", envidoPoints: { p1: 30, p2: 30 } })).toContain("Você ganhou o Envido!");
    expect(result({ winnerName: "W9 <Distribuidora>", envidoPoints: { p1: 30, p2: 30 } })).toContain("Você perdeu o Envido");
    // Servidor antigo (sem os pontos): vale o nome.
    expect(result({ winnerName: "Will" })).toContain("Você ganhou o Envido!");
    expect(result({ winnerName: "W9 <Distribuidora>" })).toContain("Você perdeu o Envido");
  });

  it("sem como saber quem ganhou (nomes iguais ou desconhecidos), o aviso fica como era, sem 'Você ganhou/perdeu'", () => {
    for (const s of [myState({ phase: "playing" }), myState({ phase: "playing", myName: "W9 <Distribuidora>" }), myState({ phase: "playing", myName: "Will" })]) {
      const h = load(s);
      h.call("showOnlineEnvidoResult", { accepted: true, winnerName: "Outro", points: 2 });
      const html = h.nodes.get("m-online-envido-result")!.html;
      expect(html).not.toContain("Você ganhou");
      expect(html).not.toContain("Você perdeu");
      expect(html).toContain("Outro ganhou 2 pontos");
    }
  });

  // P3-51-05 (rodada 5): no empate ganha quem é mão (o motor usa handMano). O estado que o servidor manda já traz
  // handMano e myRole: vale mesmo com dois jogadores de nomes iguais. O nome fica como reserva.
  describe("empate no Envido online: quem é mão ganha (P3-51-05)", () => {
    const tie = { p1: 30, p2: 30 };
    const verdict = (state: Record<string, unknown>, data: Record<string, unknown> = {}) => {
      const h = load(state);
      h.call("showOnlineEnvidoResult", { accepted: true, points: 2, winnerName: "Will", envidoPoints: tie, ...data });
      const html = h.nodes.get("m-online-envido-result")!.html;
      return html.includes("Você ganhou o Envido!") ? "ganhou" : html.includes("Você perdeu o Envido") ? "perdeu" : "nada";
    };
    const same = { myName: "Will", opponentName: "Will" };

    it("nomes iguais: p2 e p1 ganham quando são mão e perdem quando não são", () => {
      expect(verdict(myState({ ...same, myRole: "p2", handMano: "p2" }))).toBe("ganhou");
      expect(verdict(myState({ ...same, myRole: "p2", handMano: "p1" }))).toBe("perdeu");
      expect(verdict(myState({ ...same, myRole: "p1", handMano: "p1" }))).toBe("ganhou");
      expect(verdict(myState({ ...same, myRole: "p1", handMano: "p2" }))).toBe("perdeu");
    });

    it("nomes diferentes: o papel de quem é mão decide (e o nome concorda)", () => {
      const names = { myName: "Will", opponentName: "Fulano" };
      expect(verdict(myState({ ...names, myRole: "p2", handMano: "p2" }), { winnerName: "Will" })).toBe("ganhou");
      expect(verdict(myState({ ...names, myRole: "p2", handMano: "p1" }), { winnerName: "Fulano" })).toBe("perdeu");
      expect(verdict(myState({ ...names, myRole: "p1", handMano: "p1" }), { winnerName: "Will" })).toBe("ganhou");
      expect(verdict(myState({ ...names, myRole: "p1", handMano: "p2" }), { winnerName: "Fulano" })).toBe("perdeu");
    });

    it("com papéis válidos, o papel vale mais que o nome (o motor decide o empate pelo handMano)", () => {
      expect(verdict(myState({ myName: "Will", opponentName: "Fulano", myRole: "p2", handMano: "p2" }), { winnerName: "Fulano" })).toBe("ganhou");
    });

    it("sem handMano, ou com handMano que não é p1 nem p2, vale o nome do vencedor (estado antigo ou incompleto)", () => {
      const names = { myName: "Will", opponentName: "Fulano" };
      for (const handMano of [undefined, null, "p3", "", 2, true]) {
        expect(verdict(myState({ ...names, handMano }), { winnerName: "Will" })).toBe("ganhou");
        expect(verdict(myState({ ...names, handMano }), { winnerName: "Fulano" })).toBe("perdeu");
      }
    });

    it("estado incompleto e nomes iguais: nada de manchete (não adivinha)", () => {
      expect(verdict(myState({ ...same }))).toBe("nada");
      expect(verdict(myState({ ...same, handMano: "p3" }))).toBe("nada");
      expect(verdict(myState({ myName: "Will", opponentName: undefined }))).toBe("nada"); // sem o nome do adversário
    });

    it("myRole que não é p1 nem p2: não há pontos do seu lado, e o aviso fica como era", () => {
      const h = load(myState({ ...same, myRole: "p3", handMano: "p1" }));
      h.call("showOnlineEnvidoResult", { accepted: true, points: 2, winnerName: "Will", envidoPoints: tie });
      const html = h.nodes.get("m-online-envido-result")!.html;
      expect(html).not.toContain("Você ganhou");
      expect(html).not.toContain("Você perdeu");
      expect(html).not.toContain("Tu:");
    });

    it("sem os pontos dos dois não dá para saber que foi empate: vale o nome", () => {
      const names = { myName: "Will", opponentName: "Fulano" };
      expect(verdict(myState({ ...names, myRole: "p2", handMano: "p1" }), { winnerName: "Will", envidoPoints: undefined })).toBe("ganhou");
    });

    it("sem empate, os pontos decidem, e o handMano não muda o resultado", () => {
      expect(verdict(myState({ ...same, myRole: "p2", handMano: "p1" }), { envidoPoints: { p1: 27, p2: 33 } })).toBe("ganhou");
      expect(verdict(myState({ ...same, myRole: "p2", handMano: "p2" }), { envidoPoints: { p1: 33, p2: 27 } })).toBe("perdeu");
    });
  });

  it("quem é p1 vê os próprios pontos primeiro; números inválidos não aparecem", () => {
    const p1 = load(myState({ phase: "playing", myRole: "p1" }));
    p1.call("showOnlineEnvidoResult", { accepted: true, winnerName: "Fulano", points: 2, envidoPoints: { p1: 27, p2: 33 } });
    expect(p1.nodes.get("m-online-envido-result")!.html).toContain("Tu: <strong>27</strong> · W9 &#60;Distribuidora&#62;: <strong>33</strong>");
    // P3-031-01: só inteiros de 0 a 33 valem (booleano, texto vazio, lista, negativo, fração e 99 não).
    const invalid = [{ p1: 27 }, { p1: "x", p2: 33 }, null, "33", 5, { p1: false, p2: 33 }, { p1: true, p2: 33 }, { p1: "", p2: 33 },
      { p1: [], p2: 33 }, { p1: -1, p2: 33 }, { p1: 2.5, p2: 33 }, { p1: 27, p2: 99 }, { p1: 27, p2: 34 }, { p1: 27, p2: NaN },
      { p1: 27, p2: Infinity }, { p1: 27, p2: null }, { p1: "27", p2: "33" }];
    for (const envidoPoints of invalid) {
      const h = load(myState({ phase: "playing" }));
      h.call("showOnlineEnvidoResult", { accepted: true, winnerName: "Will", points: 2, envidoPoints });
      expect(h.nodes.get("m-online-envido-result")!.html).not.toContain("Tu:");
    }
  });

  it("Envido que fecha a partida com os pontos dos dois: a tela de fim traz os dois", () => {
    const h = load(myState({ phase: "game_over", winner: "p2", score: { p1: 0, p2: 12 } }));
    h.call("showOnlineEnvidoResult", { accepted: true, winnerName: "Will", points: 12, envidoPoints: { p1: 27, p2: 33 },
      showdown: [{ player: "p2", kind: "envido", points: 33, cards: [{ id: "7-Copas", rank: 7, suit: "Copas", tv: 0, ev: 7 }, { id: "6-Copas", rank: 6, suit: "Copas", tv: 0, ev: 6 }] }] });
    expect(h.nodes.get("m-online-envido-result")!.html).toContain("Tu: <strong>33</strong>");
    h.call("releaseOnlineTable");
    h.call("showOnlineGameOver", true, { winner: "p2", score: { p1: 0, p2: 12 }, roomCode: "SALA1" });
    expect(h.nodes.get("m-online-gameover")!.html).toContain("Envido: Tu 33 × W9 &#60;Distribuidora&#62; 27");
  });

  it("Envido que fecha a partida: o aviso traz os pontos de quem ganhou, e só os dele (vencedor confirmado)", () => {
    const { call, nodes } = load(myState({ phase: "game_over", winner: "p2", score: { p1: 0, p2: 12 } }));
    // Regra da casa (06/12): quem ganhou o envido prova; quem perdeu não mostra.
    call("showOnlineEnvidoResult", { accepted: true, winnerName: "Will", points: 12, showdown: [{ player: "p2", kind: "envido", points: 33, cards: [{ id: "7-Copas", rank: 7, suit: "Copas", tv: 0, ev: 7 }, { id: "6-Copas", rank: 6, suit: "Copas", tv: 0, ev: 6 }] }] });
    const html = nodes.get("m-online-envido-result")!.html;
    expect(html).toContain("Will: <strong>33</strong>");
    expect(html).not.toContain("27");
  });

  // O servidor manda o estado da mesa antes do envido_resolved: quando o Envido fecha a partida,
  // esse estado já é o fim (fase game_over, vencedor e placar finais). Tu (p2) tens 33 e o
  // adversário 27, então quem ganha o Envido, e a partida quando ele fecha, és tu.
  const resolved = { accepted: true, winnerName: "Will", points: 12, showdown: [{ player: "p2", kind: "envido", points: 33, cards: [{ id: "7-Copas", rank: 7, suit: "Copas", tv: 0, ev: 7 }, { id: "6-Copas", rank: 6, suit: "Copas", tv: 0, ev: 6 }] }] };
  const endedByEnvido = (score: Record<string, number>) => myState({ phase: "game_over", winner: "p2", score });
  const decisiveEnd = { winner: "p2", score: { p1: 0, p2: 12 }, roomCode: "SALA1" };
  // Ordem do runtime no game_over: libera a mesa e depois mostra a tela de fim.
  const gameOver = (h: ReturnType<typeof load>, isWin: boolean, data: Record<string, unknown>) => {
    h.call("releaseOnlineTable");
    h.call("showOnlineGameOver", isWin, data);
    return h.nodes.get("m-online-gameover")!.html;
  };

  it("Falta Envido que fecha a partida a 0 × 0: a tela de fim traz os pontos de quem ganhou", () => {
    const h = load(endedByEnvido({ p1: 0, p2: 12 }));
    h.call("showOnlineEnvidoResult", resolved);
    const html = gameOver(h, true, { ...decisiveEnd, isWalkover: false, left: false });
    expect(h.nodes.has("m-online-envido-result")).toBe(false);
    expect(html).toContain("0 × 12");
    expect(html).toContain("Envido: Will tinha 33");
  });

  it("Envido comum que completa os 12: também traz os pontos", () => {
    // Estavas com 10; o Envido de 2 completa os 12.
    const h = load(endedByEnvido({ p1: 3, p2: 12 }));
    h.call("showOnlineEnvidoResult", { ...resolved, points: 2 });
    expect(gameOver(h, true, { winner: "p2", score: { p1: 3, p2: 12 }, roomCode: "SALA1" })).toContain("Envido: Will tinha 33");
  });

  it("Envido que não fecha a partida, seguido de Truco que fecha: sem a linha do Envido", () => {
    const h = load(myState({ phase: "playing", score: { p1: 3, p2: 5 } }));
    h.call("showOnlineEnvidoResult", { ...resolved, points: 2 });
    h.context.sioGameState = myState({ phase: "game_over", winner: "p2", score: { p1: 3, p2: 12 } });
    expect(gameOver(h, true, { winner: "p2", score: { p1: 3, p2: 12 }, roomCode: "SALA1" })).not.toContain("og-gameover-envido");
  });

  it("Envido seguido de saída da mesa ou de W.O.: sem a linha do Envido", () => {
    for (const end of [{ left: true }, { isWalkover: true }]) {
      // Tu ganhas o Envido de 2 (5 × 3) e depois sais ou cais: a vitória fica com o adversário.
      const notDecisive = load(myState({ phase: "playing", score: { p1: 3, p2: 5 } }));
      notDecisive.call("showOnlineEnvidoResult", { ...resolved, points: 2 });
      expect(gameOver(notDecisive, false, { winner: "p1", score: { p1: 3, p2: 5 }, roomCode: "SALA1", ...end })).not.toContain("og-gameover-envido");
      // Trava de segurança (combinação que o servidor não manda): mesmo com um Envido que fechou a
      // partida guardado, um fim marcado como saída ou W.O. não leva a linha.
      const decisive = load(endedByEnvido({ p1: 0, p2: 12 }));
      decisive.call("showOnlineEnvidoResult", resolved);
      expect(gameOver(decisive, true, { ...decisiveEnd, ...end })).not.toContain("og-gameover-envido");
    }
    // Trava de segurança: a tela de "você saiu" não leva a linha.
    const youLeft = load(endedByEnvido({ p1: 0, p2: 12 }));
    youLeft.call("showOnlineEnvidoResult", resolved);
    youLeft.call("showOnlineGameOver", false, decisiveEnd, true);
    expect(youLeft.nodes.get("m-online-gameover")!.html).not.toContain("og-gameover-envido");
  });

  it("o fim que chega muito depois (reconexão sem recarregar) ainda traz a linha: não há prazo", () => {
    const h = load(endedByEnvido({ p1: 0, p2: 12 }));
    h.call("showOnlineEnvidoResult", resolved);
    // O relógio anda: a linha não depende dele.
    vm.runInContext("Date.now = () => 9e15", h.context);
    // Mesmo formato do fim gravado que o servidor entrega na reconexão (persistedFinishEvent).
    const html = gameOver(h, true, { ...decisiveEnd, winnerName: "Will", isWalkover: false, left: false });
    expect(html).toContain("Envido: Will tinha 33");
  });

  it("fim de outra sala, sem sala, com outro placar ou outro vencedor: sem a linha", () => {
    // Fins de outras partidas (a do Envido terminou 0 × 12 para ti na SALA1).
    const ends = [
      { winner: "p2", score: { p1: 0, p2: 12 }, roomCode: "SALA2" },
      { winner: "p2", score: { p1: 0, p2: 12 } },
      { winner: "p2", score: { p1: 4, p2: 12 }, roomCode: "SALA1" },
      { winner: "p1", score: { p1: 12, p2: 0 }, roomCode: "SALA1" },
    ];
    for (const end of ends) {
      const h = load(endedByEnvido({ p1: 0, p2: 12 }));
      h.call("showOnlineEnvidoResult", resolved);
      expect(gameOver(h, false, end)).not.toContain("og-gameover-envido");
    }
  });

  it("o estado de fim de outra sala não marca o Envido como decisivo", () => {
    const h = load(myState({ phase: "game_over", winner: "p2", score: { p1: 0, p2: 12 }, roomCode: "SALA9" }));
    h.call("showOnlineEnvidoResult", resolved);
    expect(gameOver(h, true, { ...decisiveEnd, roomCode: "SALA9" })).not.toContain("og-gameover-envido");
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
  // Estado do 1×1 com Envido pendente, como o servidor manda: quem pediu é p1 (o adversário), e o
  // nome exibido é o opponentName.
  const pending = (extra: Record<string, unknown> = {}) => myState({
    phase: "envido_neg", turn: "p2", envidoChain: ["envido"], envidoBet: 2, envidoCaller: "p1", ...extra,
  });
  const ask = { action: "envido", bet: 2, callerName: "W9 <Distribuidora>" };
  // O painel aberto ao receber o pedido ao vivo (envido_called), com o estado de então.
  const opened = (state: Record<string, unknown>, data = ask) => {
    const h = load(state);
    h.call("showOnlineEnvidoModal", data);
    return h;
  };
  const panels = (h: ReturnType<typeof load>) => h.inserted.filter(item => item.includes('id="m-online-envido"')).length;

  it("painel antigo, mesma ação e outros pontos: dá lugar ao atual, sem duplicar", () => {
    const h = opened(pending({ myHand: [card(1, "Espadas"), card(5, "Bastos"), card(3, "Copas")] }));
    expect(h.nodes.get("m-online-envido")!.html).not.toContain("<strong>33</strong>");
    h.call("restorePendingOnlineNegotiation", pending());
    const html = h.nodes.get("m-online-envido")!.html;
    expect(html).toContain("Seus pontos de envido: <strong>33</strong>");
    expect(panels(h)).toBe(2);
  });

  it("painel antigo, mesma ação e outro valor: dá lugar ao atual", () => {
    const h = opened(pending({ envidoChain: ["real_envido"], envidoBet: 3 }), { ...ask, action: "real_envido", bet: 3 });
    h.call("restorePendingOnlineNegotiation", pending({ envidoChain: ["real_envido"], envidoBet: 5 }));
    expect(h.nodes.get("m-online-envido")!.html).toContain("5 pontos</strong> em jogo");
  });

  it("painel que já mostra o atual: fica o mesmo, sem recriar", () => {
    const h = opened(pending());
    const open = h.nodes.get("m-online-envido");
    h.call("restorePendingOnlineNegotiation", pending());
    expect(h.nodes.get("m-online-envido")).toBe(open);
    expect(h.inserted).toHaveLength(1);
  });

  it("mesmo pedido, valor e pontos, mas de outra sala: dá lugar ao atual", () => {
    const h = opened(pending({ roomCode: "SALA0" }));
    h.call("restorePendingOnlineNegotiation", pending());
    expect(h.nodes.get("m-online-envido")!.dataset.sig).toContain('"SALA1"');
    expect(panels(h)).toBe(2);
  });

  it("mesmo pedido, valor e pontos, mas de outro solicitante: dá lugar ao atual", () => {
    const h = opened(pending({ envidoCaller: "p2" }));
    h.call("restorePendingOnlineNegotiation", pending());
    expect(panels(h)).toBe(2);
    expect(h.nodes.get("m-online-envido")!.dataset.sig).toContain('"p1"');
  });

  it("nome exibido de quem pediu diferente: dá lugar ao atual, com o nome escapado", () => {
    const h = opened(pending(), { ...ask, callerName: "Nome antigo" });
    h.call("restorePendingOnlineNegotiation", pending());
    const html = h.nodes.get("m-online-envido")!.html;
    expect(panels(h)).toBe(2);
    expect(html).toContain("W9 &#60;Distribuidora&#62; fez o pedido");
    expect(html).not.toContain("Nome antigo");
  });

  it("nome com aspas e sinais, sem mudança: o painel fica (a assinatura volta igual do atributo)", () => {
    const name = `Tchê "Bagual" <&> 'Gaúcho'`;
    const h = opened(pending({ opponentName: name }), { ...ask, callerName: name });
    const open = h.nodes.get("m-online-envido")!;
    // O atributo foi escrito escapado: nenhum sinal cru dentro do HTML.
    expect(/data-sig="[^"]*"/.exec(open.html)?.[0]).not.toMatch(/[<>']/);
    h.call("restorePendingOnlineNegotiation", pending({ opponentName: name }));
    expect(h.nodes.get("m-online-envido")).toBe(open);
    expect(panels(h)).toBe(1);
  });
});

describe("aviso do resultado do Envido: não atrapalha a mesa e sai na hora certa", () => {
  // Tu (p2) tens 33 e o adversário 27: tu ganhas o Envido de 2.
  const resolved = { accepted: true, winnerName: "Will", points: 2, envidoPoints: { p1: 27, p2: 33 } };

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

describe("fim da sessão: o aviso e o fim guardado do Envido não passam para a próxima", () => {
  const resolved = { accepted: true, winnerName: "Will", points: 12, showdown: [{ player: "p2", kind: "envido", points: 33, cards: [{ id: "7-Copas", rank: 7, suit: "Copas", tv: 0, ev: 7 }, { id: "6-Copas", rank: 6, suit: "Copas", tv: 0, ev: 6 }] }] };
  const decisive = () => {
    const h = load(myState({ phase: "game_over", winner: "p2", score: { p1: 0, p2: 12 } }));
    h.call("showOnlineEnvidoResult", resolved);
    expect(h.nodes.has("m-online-envido-result")).toBe(true);
    expect(vm.runInContext("lastOnlineEnvidoReveal", h.context)).not.toBeNull();
    return h;
  };
  const end = { winner: "p2", score: { p1: 0, p2: 12 }, roomCode: "SALA1" };

  it("sair da conta, entrar com outra ou trocar de conta em outra aba (resetSocketSession)", () => {
    const h = decisive();
    h.call("resetSocketSession");
    expect(h.nodes.has("m-online-envido-result")).toBe(false);
    expect(vm.runInContext("lastOnlineEnvidoReveal", h.context)).toBeNull();
    // Um fim que chegasse depois, na sessão nova, não leva a linha da anterior.
    h.call("showOnlineGameOver", true, end);
    expect(h.nodes.get("m-online-gameover")!.html).not.toContain("og-gameover-envido");
  });

  it("sessão encerrada em outro aparelho (session_revoked)", () => {
    const h = decisive();
    (h.handlers.session_revoked as (d: unknown) => void)({ message: "Sua sessão foi encerrada." });
    expect(h.nodes.has("m-online-envido-result")).toBe(false);
    expect(vm.runInContext("lastOnlineEnvidoReveal", h.context)).toBeNull();
  });

  it("o fim normal da partida não apaga antes da hora: a tela de fim ainda traz a linha", () => {
    const h = decisive();
    h.call("releaseOnlineTable");
    h.call("showOnlineGameOver", true, end);
    expect(h.nodes.get("m-online-gameover")!.html).toContain("Envido: Will tinha 33");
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

// PR #28, rodada 3 (P2-028-05 e P2-028-06): o painel da Flor online mostra a Contra-Flor a quem tem flor, e
// na volta da negociação usa o estado que acabou de chegar (o sioGameState ainda é o de antes da queda).
describe("painel da Flor online: aumento de quem tem flor e volta da negociação", () => {
  const florState = (myRole: string, extra: Record<string, unknown> = {}) => myState({
    myRole, turn: myRole, phase: "flor_neg", florChain: ["flor"], florBet: 3, florCaller: "p1",
    names: { p1: "William" }, hasFlor: { [myRole]: true }, ...extra,
  });
  const buttons = (html: string) => [...html.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map(m => m[1].trim());

  for (const [mode, role, extra] of [["2×2", "p4", { isTeamGame: true }], ["3×3", "p6", { isTeamGame: true }], ["1×1", "p2", {}]] as const) {
    it(`${mode}: quem tem flor recebe a Flor com a Contra-Flor e o Resto direto; quem não tem, sem aumento; sem Não quero`, () => {
      const withFlor = load(florState(role, extra));
      withFlor.call("showOnlineFlorModal", { action: "flor", bet: 3, callerName: "William" });
      expect(buttons(withFlor.nodes.get("m-online-flor")!.html)).toEqual(["Quero", "Contra-Flor", "Contra-Flor e o Resto"]);
      const without = load(florState(role, { ...extra, hasFlor: {} }));
      without.call("showOnlineFlorModal", { action: "flor", bet: 3, callerName: "William" });
      // À flor não se diz Não quero (regras da casa, 06/12); sem flor, só o Quero.
      expect(buttons(without.nodes.get("m-online-flor")!.html)).toEqual(["Quero"]);
    });

    it(`${mode}: na volta da negociação, a Contra-Flor sai do estado que chegou, não do antigo`, () => {
      // Estado antigo na página (outra mão, sem flor) e o estado novo, com flor, chegando agora.
      const h = load(florState(role, { ...extra, hasFlor: {}, phase: "playing" }));
      h.call("restorePendingOnlineNegotiation", florState(role, extra));
      expect(buttons(h.nodes.get("m-online-flor")!.html)).toContain("Contra-Flor");
    });

    it(`${mode}: painel velho aberto sem a Contra-Flor dá lugar ao atual, sem duplicar`, () => {
      const h = load(florState(role, { ...extra, hasFlor: {} }));
      h.call("showOnlineFlorModal", { action: "flor", bet: 3, callerName: "William" });
      const stale = h.nodes.get("m-online-flor")!;
      expect(buttons(stale.html)).not.toContain("Contra-Flor");
      h.call("restorePendingOnlineNegotiation", florState(role, extra));
      const now = h.nodes.get("m-online-flor")!;
      expect(stale.removed).toBe(true);
      expect(now).not.toBe(stale);
      expect(buttons(now.html)).toContain("Contra-Flor");
      expect(h.inserted.filter(html => html.includes('id="m-online-flor"'))).toHaveLength(2);
    });

    it(`${mode}: painel que já mostra o aumento certo fica o mesmo`, () => {
      const h = load(florState(role, extra));
      h.call("restorePendingOnlineNegotiation", florState(role, extra));
      const open = h.nodes.get("m-online-flor")!;
      h.call("restorePendingOnlineNegotiation", florState(role, extra));
      expect(h.nodes.get("m-online-flor")).toBe(open);
      expect(open.removed).toBe(false);
    });
  }

  it("Contra-Flor recebida por quem tem flor: só a Contra-Flor e o Resto, e nada depois do resto", () => {
    const h = load(florState("p1", { isTeamGame: true, florChain: ["flor", "contra_flor"], florBet: 6, florCaller: "p4" }));
    h.call("showOnlineFlorModal", { action: "contra_flor", bet: 6, callerName: "Peão" });
    expect(buttons(h.nodes.get("m-online-flor")!.html)).toEqual(["Quero", "Contra-Flor e o Resto", "Não quero"]);
    const resto = load(florState("p4", { isTeamGame: true, florChain: ["flor", "contra_flor", "contra_flor_resto"], florBet: 24 }));
    resto.call("showOnlineFlorModal", { action: "contra_flor_resto", bet: 24, callerName: "William" });
    const html = resto.nodes.get("m-online-flor")!.html;
    expect(buttons(html)).toEqual(["Quero", "Não quero"]);
    expect(html).toContain("Vale a partida");
  });

  it("1×1, vez do outro jogador: a volta da negociação não abre o painel", () => {
    const h = load(null);
    h.call("restorePendingOnlineNegotiation", florState("p2", { turn: "p1" }));
    expect(h.nodes.get("m-online-flor")).toBeUndefined();
  });

  // P2-028-07: nas duplas e trios a vez pública fica com o primeiro adversário (p2); a Flor é pedida a
  // toda a equipe adversária, e quem tem flor (p4) responde sem a vez pública.
  const teams2 = { p1: "A", p2: "B", p3: "A", p4: "B" };
  const teamFlor = (myRole: string, extra: Record<string, unknown> = {}) => florState(myRole, {
    isTeamGame: true, turn: "p2", teams: teams2, team: teams2[myRole as keyof typeof teams2], ...extra,
  });

  it("2×2: a equipe adversária toda pode responder; a equipe de quem cantou, não", () => {
    const h = load(null);
    const can = (role: string) => vm.runInContext(`onlineCanAnswer('flor', ${JSON.stringify(teamFlor(role))})`, h.context);
    expect([can("p2"), can("p4"), can("p1"), can("p3")]).toEqual([true, true, false, false]);
  });

  it("2×2: quem tem flor fora da vez pública recupera o painel com a Contra-Flor na volta da negociação", () => {
    const h = load(null);
    h.call("restorePendingOnlineNegotiation", teamFlor("p4"));
    expect(buttons(h.nodes.get("m-online-flor")!.html)).toEqual(["Quero", "Contra-Flor", "Contra-Flor e o Resto"]);
    // O parceiro sem flor, na vez pública, recebe o painel sem aumento.
    const partner = load(null);
    partner.call("restorePendingOnlineNegotiation", teamFlor("p2", { hasFlor: {} }));
    expect(buttons(partner.nodes.get("m-online-flor")!.html)).toEqual(["Quero"]);
    // A equipe de quem cantou não recebe painel.
    const caller = load(null);
    caller.call("restorePendingOnlineNegotiation", teamFlor("p3", { hasFlor: {} }));
    expect(caller.nodes.get("m-online-flor")).toBeUndefined();
  });

  // P3-028-05: assinatura do painel da Flor, como a do Envido.
  const pendingFlor = (extra: Record<string, unknown> = {}) => teamFlor("p4", extra);
  const open = (extra: Record<string, unknown> = {}) => {
    const h = load(null);
    h.call("restorePendingOnlineNegotiation", pendingFlor(extra));
    return h;
  };
  for (const [what, changed] of [
    ["outra sala", { roomCode: "SALA2" }],
    ["outro solicitante", { florCaller: "p3" }],
    ["outro nome exibido", { names: { p1: "Outro <Nome>" } }],
    ["outro valor", { florBet: 6 }],
    ["outro canto", { florChain: ["flor", "contra_flor"], florBet: 6 }],
    ["outros aumentos", { hasFlor: {} }],
  ] as const) {
    it(`painel da Flor aberto com ${what}: dá lugar ao atual, sem duplicar`, () => {
      const h = open(changed);
      const stale = h.nodes.get("m-online-flor")!;
      h.call("restorePendingOnlineNegotiation", pendingFlor());
      const now = h.nodes.get("m-online-flor")!;
      expect(stale.removed).toBe(true);
      expect(now).not.toBe(stale);
      expect(buttons(now.html)).toEqual(["Quero", "Contra-Flor", "Contra-Flor e o Resto"]);
      expect(now.html).toContain("William fez o pedido");
    });
  }

  it("painel da Flor da mesma negociação, com nome com aspas e sinais: fica o mesmo", () => {
    const name = `Peão "Bagual" & <Cia>`;
    const h = open({ names: { p1: name } });
    const kept = h.nodes.get("m-online-flor")!;
    h.call("restorePendingOnlineNegotiation", pendingFlor({ names: { p1: name } }));
    expect(h.nodes.get("m-online-flor")).toBe(kept);
    expect(kept.removed).toBe(false);
  });
});

// Rodada 6 do PR #28 (P2-028-R5-03 e P3-028-R5-01): as cartas que provam a aposta que fechou a partida vão
// dentro da tela de fim (nada as cobre); o painel e a identidade da revelação somem ao deixar a mesa ou a sessão.
describe("cartas mostradas na tela de fim e o ciclo de vida do painel", () => {
  const proof = [{ player: "p2", kind: "envido", points: 33, cards: [card(7, "Ouros"), card(6, "Ouros")] }];
  const ended = (extra: Record<string, unknown> = {}) => myState({ phase: "game_over", winner: "p2", score: { p1: 0, p2: 12 }, showdown: proof, ...extra });
  const shown: string[] = [];
  const withCards = { renderReadableCard: (_el: unknown, c: { id: string }) => { shown.push(c.id); } };
  const end = { winner: "p2", score: { p1: 0, p2: 12 }, roomCode: "SALA1" };

  it("falta envido que fecha a partida: as cartas de quem ganhou ficam dentro da tela de fim, e o painel separado sai", () => {
    shown.length = 0;
    const h = load(ended(), withCards);
    // O DOM de mentira só guarda o id de fora de cada HTML inserido: a caixa de dentro vem por aqui.
    const doc = h.context.document as { getElementById: (id: string) => unknown };
    const byId = doc.getElementById;
    const box = { append: () => {}, appendChild: () => {} };
    doc.getElementById = (id: string) => (id === "og-gameover-showdown" && h.nodes.get("m-online-gameover")?.html.includes(id) ? box : byId(id));
    h.call("releaseOnlineTable");
    h.call("showOnlineGameOver", true, end);
    expect(h.nodes.get("m-online-gameover")!.html).toContain('id="og-gameover-showdown"');
    expect(shown).toEqual(["7-Ouros", "6-Ouros"]);
    expect(h.nodes.has("m-online-showdown")).toBe(false);
  });

  it("fim de outra sala, com outro placar, por saída ou W.O.: sem cartas", () => {
    for (const [state, data, youLeft] of [
      [ended({ roomCode: "SALA2" }), end, false],
      [ended(), { ...end, score: { p1: 0, p2: 13 } }, false],
      [ended(), { ...end, left: true }, false],
      [ended(), { ...end, isWalkover: true }, false],
      // P3-028-R6-01: mesma sala e mesmo placar, outro vencedor (ou sem vencedor): não é este fim.
      [ended(), { ...end, winner: "p1" }, false],
      [ended(), { roomCode: "SALA1", score: { p1: 0, p2: 12 } }, false],
      [ended(), end, true],
      [ended({ showdown: [] }), end, false],
    ] as const) {
      shown.length = 0;
      const h = load(state as Record<string, unknown>, withCards);
      h.call("showOnlineGameOver", true, data, youLeft);
      expect(h.nodes.get("m-online-gameover")!.html).not.toContain("og-gameover-showdown");
      expect(shown).toEqual([]);
    }
  });

  it("deixar a mesa e encerrar a sessão tiram o painel e zeram a identidade da revelação", () => {
    for (const leave of ["releaseOnlineTable", "resetSocketSession"]) {
      const h = load(ended(), withCards);
      h.context.document.body.insertAdjacentHTML("beforeend", '<div id="m-online-showdown"></div>');
      vm.runInContext("lastOnlineShowdownKey = 'chave-antiga'", h.context);
      h.call(leave);
      expect(h.nodes.has("m-online-showdown")).toBe(false);
      expect(vm.runInContext("lastOnlineShowdownKey", h.context)).toBeNull();
    }
  });

  // P3-028-R6-02: encerrar a sessão também tira as cartas que a tela de fim da conta anterior mostrava;
  // deixar a mesa no fim normal da partida não as tira.
  it("encerrar a sessão tira as cartas da tela de fim; deixar a mesa no fim normal não tira", () => {
    for (const [leave, removed] of [["resetSocketSession", true], ["releaseOnlineTable", false]] as const) {
      const h = load(ended(), withCards);
      const doc = h.context.document as { getElementById: (id: string) => unknown };
      const byId = doc.getElementById;
      const box = { removed: false, append: () => {}, appendChild: () => {}, remove() { this.removed = true; } };
      doc.getElementById = (id: string) => (id === "og-gameover-showdown" && h.nodes.get("m-online-gameover")?.html.includes(id) ? box : byId(id));
      h.call("showOnlineGameOver", true, end);
      expect(h.nodes.get("m-online-gameover")!.html).toContain('id="og-gameover-showdown"');
      h.call(leave);
      expect(box.removed).toBe(removed);
    }
  });
});


describe("resultado do Envido em duplas e trios", () => {
  const handler = slice("sio.on('envido_resolved'", "sio.on('flor_called'");
  const helpers = slice("function onlineEnvidoPointValue(", "// Os pontos de envido dos dois no 1×1,");
  const run = (data: Record<string, unknown>) => {
    const toasts: string[] = [];
    const context: Record<string, unknown> = {
      sio: { on: (_e: string, fn: (d: unknown) => void) => { context.fire = fn; } },
      sioGameActive: true, sioRoom: "SALA1", // P3-072-R3-01: o resultado só narra com a mesa viva
      fromOtherOnlineTable: () => false, closeOnlineModal: () => {}, showOnlineEnvidoResult: () => { toasts.push("1x1"); },
      toast: (text: string) => { toasts.push(text); },
    };
    vm.createContext(context);
    vm.runInContext(helpers, context);
    vm.runInContext(handler, context);
    (context.fire as (d: unknown) => void)(data);
    return toasts;
  };

  it("no Quero, o aviso traz o melhor envido de cada equipe", () => {
    expect(run({ accepted: true, teamGame: true, winnerName: "Equipe B", points: 2, envidoPoints: { A: 28, B: 31 } }))
      .toEqual(["Envido: Equipe A 28 × Equipe B 31. Equipe B ganhou 2 pts"]);
  });

  it("P3-031-01: números inválidos nas equipes (e limites 0 e 33) seguem o mesmo contrato do 1×1", () => {
    for (const envidoPoints of [{ A: false, B: 31 }, { A: true, B: 31 }, { A: "", B: 31 }, { A: [], B: 31 }, { A: -1, B: 31 }, { A: 2.5, B: 31 },
      { A: 28, B: 99 }, { A: 28, B: 34 }, { A: 28 }, { A: "28", B: "31" }, { A: NaN, B: 31 }, null, "x"]) {
      expect(run({ accepted: true, teamGame: true, winnerName: "Equipe B", points: 2, envidoPoints }), JSON.stringify(envidoPoints))
        .toEqual(["Envido resolvido! Equipe B ganhou 2 pts"]);
    }
    expect(run({ accepted: true, teamGame: true, winnerName: "Equipe A", points: 2, envidoPoints: { A: 33, B: 0 } }))
      .toEqual(["Envido: Equipe A 33 × Equipe B 0. Equipe A ganhou 2 pts"]);
  });

  it("sem os pontos (servidor antigo) ou recusado, fica como antes", () => {
    expect(run({ accepted: true, teamGame: true, winnerName: "Equipe A", points: 2 })).toEqual(["Envido resolvido! Equipe A ganhou 2 pts"]);
    expect(run({ accepted: false, teamGame: true, points: 1 })).toEqual(["Não quero ao Envido. +1 pts"]);
  });
});
