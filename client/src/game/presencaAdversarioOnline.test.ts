// P3-23-23 (rodada 4 do PR #23): o aviso "o adversário desconectou, aguardando reconexão" e a
// presença do adversário não podem depender de um evento ao vivo que quem volta à mesa (ou recebe
// o estado de novo) nunca viu. O servidor diz no estado quanto falta do prazo; o cliente reconstrói
// a faixa e a presença a partir dele. Os manipuladores rodam de verdade, extraídos do runtime
// clássico, com as dependências trocadas por espiões.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

const runtime = readFileSync(resolve(process.cwd(), "client/public/game-runtime.js"), "utf8");
const slice = (from: string, to: string) => {
  const start = runtime.indexOf(from);
  const end = runtime.indexOf(to, start);
  expect(start, from).toBeGreaterThan(-1);
  expect(end, to).toBeGreaterThan(start);
  return runtime.slice(start, end);
};
const gateSource = slice("function fromOtherOnlineTable(", "var sioRole = '';");
const stateSource = slice("sio.on('game_state'", "sio.on('round_result'");
const helperSource = slice("function showOpponentAwayBanner(", "// ── Socket.io Connection ──");

type Data = Record<string, unknown>;

function stateWorld() {
  const banners: Array<{ name: string; ms: number }> = [];
  const hidden: string[] = [];
  let cleared = 0;
  let handler: ((data: Data) => void) | null = null;
  const ctx: Record<string, unknown> = {
    sio: { on: (_event: string, fn: (data: Data) => void) => { if (_event === "game_state") handler = fn; } },
    sioRoom: "ABC123",
    sioGameState: null,
    sioGameActive: false,
    sioOpponentGracePeriod: null,
    window: {} as Data,
    document: { getElementById: () => null },
    noteOnlineTableEntered: () => {},
    show: () => {},
    scheduleOnlineStateSync: () => {},
    restorePendingOnlineNegotiation: () => {},
    rememberOnlineTableRole: () => {},
    syncOnlineTrickHistory: () => {},
    clearOnlineResolvedTrick: () => {},
    closeOnlineModal: () => {},
    onlinePlayLockReconcile: () => {},
    renderOnlineGame: () => {},
    // O verdadeiro showOpponentAwayBanner liga o relógio da faixa; aqui só registra e marca "contando".
    showOpponentAwayBanner: (name: string, ms: number) => { banners.push({ name, ms }); (ctx as Data).sioOpponentGracePeriod = 1; },
    showConnectionBanner: (kind: string) => { hidden.push(kind); },
    clearInterval: () => { cleared += 1; },
  };
  vm.createContext(ctx);
  vm.runInContext(gateSource, ctx);
  vm.runInContext(stateSource, ctx);
  return {
    banners,
    hidden,
    cleared: () => cleared,
    timer: () => ctx.sioOpponentGracePeriod,
    receive: (data: Data) => handler!(data),
    presence: () => (ctx.window as Data)._ogOpponentPresence,
    counting: (on: boolean) => { ctx.sioOpponentGracePeriod = on ? 1 : null; },
  };
}

const state = (extra: Data = {}) => ({ roomCode: "ABC123", version: 4, phase: "playing", turn: "p1", myRole: "p1", roundWins: [1], opponentName: "Maria", ...extra });

describe("P3-23-23: presença do adversário vem no estado", () => {
  it("o estado recebido enquanto o adversário está dentro do prazo mostra a faixa com o tempo que falta", () => {
    const w = stateWorld();
    w.receive(state({ synchronized: true, opponentAwayMs: 12_000 }));
    expect(w.presence()).toBe("reconnecting");
    expect(w.banners).toEqual([{ name: "Maria", ms: 12_000 }]);
  });

  it("o estado da reconexão (quem volta à mesa) também reconstrói a faixa", () => {
    const w = stateWorld();
    w.receive(state({ reconnected: true, opponentAwayMs: 25_000, opponentName: "João" }));
    expect(w.presence()).toBe("reconnecting");
    expect(w.banners).toEqual([{ name: "João", ms: 25_000 }]);
  });

  it("o estado periódico não apaga a presença enquanto o adversário segue dentro do prazo", () => {
    const w = stateWorld();
    w.receive(state({ opponentAwayMs: 20_000 }));
    // A faixa já está contando: os estados seguintes mantêm a presença e não reiniciam a contagem.
    w.receive(state({ version: 5, opponentAwayMs: 18_000 }));
    w.receive(state({ version: 6, opponentAwayMs: 16_000 }));
    expect(w.presence()).toBe("reconnecting");
    expect(w.banners).toHaveLength(1);
  });

  it("sem aviso de ausência no estado o adversário está presente e nada é desenhado", () => {
    const w = stateWorld();
    w.receive(state());
    expect(w.presence()).toBe("online");
    expect(w.banners).toEqual([]);
  });

  it("depois de o adversário voltar, o estado sem ausência volta a mostrá-lo presente", () => {
    const w = stateWorld();
    w.receive(state({ opponentAwayMs: 5_000 }));
    expect(w.presence()).toBe("reconnecting");
    w.counting(false);
    w.receive(state({ version: 5 }));
    expect(w.presence()).toBe("online");
  });

  it("o adversário voltou e o aviso ao vivo se perdeu: o estado sem ausência encerra a contagem e esconde a faixa", () => {
    const w = stateWorld();
    w.receive(state({ opponentAwayMs: 20_000 }));
    expect(w.timer()).toBe(1);
    // O estado seguinte não leva ausência: a contagem não pode seguir até zerar com o adversário presente.
    w.receive(state({ version: 5 }));
    expect(w.presence()).toBe("online");
    expect(w.timer()).toBeNull();
    expect(w.cleared()).toBe(1);
    expect(w.hidden).toEqual(["hidden"]);
    // Sem contagem em andamento, o estado normal não mexe na faixa.
    w.receive(state({ version: 6 }));
    expect(w.cleared()).toBe(1);
    expect(w.hidden).toEqual(["hidden"]);
  });

  it("o prazo vencido (0 ms) ainda é ausência: a faixa mostra 0 e o servidor decide o fim", () => {
    const w = stateWorld();
    w.receive(state({ opponentAwayMs: 0 }));
    expect(w.presence()).toBe("reconnecting");
    expect(w.banners).toEqual([{ name: "Maria", ms: 0 }]);
  });
});

describe("P3-23-23: a faixa de contagem", () => {
  function helperWorld() {
    const shown: string[] = [];
    let tick: (() => void) | null = null;
    let cleared = 0;
    const ctx: Record<string, unknown> = {
      sioOpponentGracePeriod: null,
      showConnectionBanner: (_kind: string, text: string) => { shown.push(text); },
      setInterval: (fn: () => void) => { tick = fn; return 7; },
      clearInterval: () => { cleared += 1; },
    };
    vm.createContext(ctx);
    vm.runInContext(helperSource, ctx);
    return {
      shown,
      start: (name: string, ms: number) => vm.runInContext(`showOpponentAwayBanner(${JSON.stringify(name)}, ${ms})`, ctx),
      tick: () => tick!(),
      timer: () => ctx.sioOpponentGracePeriod,
      cleared: () => cleared,
    };
  }

  it("mostra o que falta do prazo e conta até o fim, parando o relógio", () => {
    const w = helperWorld();
    w.start("Maria", 3_000);
    expect(w.shown).toEqual(["⏳ Maria desconectou. Aguardando reconexão... 3s"]);
    expect(w.timer()).toBe(7);
    w.tick();
    w.tick();
    expect(w.shown).toEqual([
      "⏳ Maria desconectou. Aguardando reconexão... 3s",
      "⏳ Maria desconectou. Aguardando reconexão... 2s",
      "⏳ Maria desconectou. Aguardando reconexão... 1s",
    ]);
    w.tick();
    expect(w.timer()).toBeNull();
    expect(w.cleared()).toBe(1);
  });

  it("o aviso ao vivo e o estado usam a mesma função: um novo início troca o relógio, sem deixar dois", () => {
    const w = helperWorld();
    w.start("Maria", 10_000);
    w.start("Maria", 4_000);
    // O segundo início apagou o relógio do primeiro (clearInterval) e ficou só com o seu.
    expect(w.cleared()).toBe(1);
    expect(w.shown.at(-1)).toBe("⏳ Maria desconectou. Aguardando reconexão... 4s");
  });
});

describe("P3-23-23: janela de negociação restaurada é idempotente", () => {
  function negotiationWorld(open: Set<string>) {
    const opened: string[] = [];
    const ctx: Record<string, unknown> = {
      // O painel do Envido aberto leva a assinatura da negociação (dataset.sig), como no navegador (PR #25).
      document: { getElementById: (id: string) => (open.has(id) ? { id, dataset: { sig: "mesma-negociacao" }, remove: () => { open.delete(id); } } : null) },
      onlineEnvidoSignature: () => "mesma-negociacao",
      // O painel da Flor aberto é o da mesma negociação (PR #28, rodada 3: mesmo canto e mesmos aumentos).
      onlineFlorPanelCurrent: () => true,
      showOnlineTrucoModal: () => { opened.push("truco"); open.add("m-online-truco"); },
      showOnlineEnvidoModal: () => { opened.push("envido"); open.add("m-online-envido"); },
      showOnlineFlorModal: () => { opened.push("flor"); open.add("m-online-flor"); },
    };
    vm.createContext(ctx);
    vm.runInContext(helperSource, ctx);
    return {
      opened,
      restore: (stateData: Data) => { (ctx as Data).__s = stateData; vm.runInContext("restorePendingOnlineNegotiation(__s)", ctx); },
    };
  }

  it("a mesma negociação recebida duas vezes abre uma única janela", () => {
    const w = negotiationWorld(new Set());
    const pending = { phase: "truco_neg", turn: "p1", myRole: "p1", trucoLevel: 2, trucoCaller: "p2", names: { p1: "Eu", p2: "Maria" } };
    w.restore(pending);
    w.restore(pending);
    w.restore(pending);
    expect(w.opened).toEqual(["truco"]);
  });

  it("envido e flor também: só abrem quando a janela ainda não está na tela", () => {
    const w = negotiationWorld(new Set());
    const envido = { phase: "envido_neg", turn: "p1", myRole: "p1", envidoChain: ["envido"], envidoBet: 2, envidoCaller: "p2", names: { p1: "Eu", p2: "Maria" } };
    const flor = { phase: "flor_neg", turn: "p1", myRole: "p1", florChain: ["flor"], florBet: 3, florCaller: "p2", names: { p1: "Eu", p2: "Maria" } };
    w.restore(envido);
    w.restore(envido);
    w.restore(flor);
    w.restore(flor);
    expect(w.opened).toEqual(["envido", "flor"]);
  });

  it("não é a vez de quem recebe: nada abre", () => {
    const w = negotiationWorld(new Set());
    w.restore({ phase: "truco_neg", turn: "p2", myRole: "p1", trucoLevel: 2, trucoCaller: "p1", names: {} });
    expect(w.opened).toEqual([]);
  });
});
