// P3-23-08 (rodada 3 do PR #23): a mesa ativa do cliente é a autoridade para todos os eventos
// da partida. Um evento com o código de outra mesa (uma mesa deixada, o jogo anterior do
// campeonato, um atraso da rede) não mexe na tela, nos modais, nos avisos nem na voz; o mesmo
// evento da mesa ativa funciona; sem código (servidor antigo) passa como antes. Os manipuladores
// rodam de verdade, extraídos do runtime clássico, com as dependências trocadas por espiões.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

const runtime = readFileSync(resolve(process.cwd(), "client/public/game-runtime.js"), "utf8");
const slice = (from: string, to: string) => {
  const start = runtime.indexOf(from);
  const end = runtime.indexOf(to, start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return runtime.slice(start, end);
};
const gateSource = slice("function fromOtherOnlineTable(", "var sioRole = '';");
const eventsSource = slice("sio.on('round_result'", "// ── Online Stats ──");
const spectatorSource = slice("sio.on('spectator_state'", "// Tournament events");
const voiceSource = slice("function speakOnlineNegotiation(", "function openOnlineEnvidoPicker(");
// Candidato 28: o pedido de assistir roda de verdade, com um servidor falso que manda o estado ANTES da resposta (como o real).
const spectateSource = slice("var _spectatorPending = null;", "var _currentBracketTournamentId = null;");
// A tela do espectador roda de verdade (P3-063: nada de espião no lugar do desenho).
const spectatorScreenSource = slice("// ── Tela do espectador ──", "// ── Live Rooms ──");
// P3-23-23: o aviso de ausência do adversário e o estado usam a mesma função da faixa; ela roda de verdade aqui.
const awayBannerSource = slice("function showOpponentAwayBanner(", "function restorePendingOnlineNegotiation(");

type Handler = (data: Record<string, unknown>) => void;

function world(active: string | null, spectating: string | null = null, overrides: Record<string, unknown> = {}) {
  const effects: string[] = [];
  const handlers = new Map<string, Handler>();
  const spy = (name: string) => () => { effects.push(name); };
  const element = () => ({ textContent: "", style: {}, innerHTML: "", className: "", classList: { contains: () => true }, appendChild: () => {} });
  // A conexão atual: o fim da partida só vale pela conexão em uso (a aposentada tem outro caminho).
  const socket = {
    on: (event: string, fn: Handler) => { handlers.set(event, fn); },
    // O servidor responde ao pedido de assistir com o ack e só então manda o spectator_state, pela mesma conexão
    // e nessa ordem (socketServer.ts, "spectate", P2-063-R2-02).
    emit: (event: string, data: { code: string }, cb: (res: { ok?: boolean; error?: string }) => void) => {
      emitted.push(`${event}:${data?.code ?? ""}`);
      if (event !== "spectate") return;
      const refused = spectateRefusals.get(String(data.code));
      if (refused) { cb({ error: refused }); return; }
      cb({ ok: true });
      handlers.get("spectator_state")?.({ roomCode: String(data.code).toUpperCase(), score: { p1: 1, p2: 2 }, names: { p1: "A", p2: "B" } });
    },
  };
  const spectateRefusals = new Map<string, string>();
  const emitted: string[] = [];
  const ctx: Record<string, unknown> = {
    sio: socket,
    // A mostra das cartas de quem corre é só tela (testada em floresOnlineCliente.test.ts).
    showOnlineFoldReveal: () => {},
    sioConnected: true,
    show: spy("mostra-tela"),
    renderReadableCard: () => {},
    clearTimeout: () => {},
    sioRoom: active,
    sioSpectating: spectating,
    sioRole: "p1",
    sioGameActive: true,
    sioGameState: { roomCode: active, team: "A", isTeamGame: false },
    sioOpponentGracePeriod: null,
    leavingOnlineMatch: false,
    onlineVoiceEnabled: true,
    onlineVoiceVersions: new Map(),
    thisSock: socket,
    awaitingLeftResult: null,
    window: {},
    // Toda leitura de um elemento da tela conta como efeito: um evento de outra mesa não chega nela.
    // O lobby está na tela quando o pedido de assistir é respondido (a lista ao vivo fica nele).
    document: { getElementById: (id: string) => { if (id === "online-lobby") return { classList: { contains: (c: string) => c === "on" } }; effects.push(`tela:${id}`); return element(); }, createElement: () => element() },
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: () => 0,
    TT_TN: { 2: "Truco" },
    TT_TP: { 2: 2 },
    toast: spy("toast"),
    showOnlineTrucoModal: spy("modal-truco"),
    showOnlineEnvidoModal: spy("modal-envido"),
    showOnlineFlorModal: spy("modal-flor"),
    showOnlineEnvidoResult: spy("resultado-envido"),
    closeOnlineModal: spy("fecha-modal"),
    renderOnlineGame: spy("render"),
    renderOnlineDoneTricks: spy("vazas"),
    rememberOnlineTrick: spy("historico"),
    showOnlineResolvedTrick: spy("vaza-resolvida"),
    showConnectionBanner: spy("faixa"),
    releaseOnlineTable: spy("libera-mesa"),
    showOnlineGameOver: spy("fim"),
    dropRetiredSocket: () => {},
    playOnlineVoice: spy("voz"),
    onlineTableRoles: new Map(),
    ...overrides,
  };
  vm.createContext(ctx);
  vm.runInContext(gateSource, ctx);
  vm.runInContext(awayBannerSource, ctx);
  vm.runInContext(`const thisSockRef = null;\n${eventsSource}`, ctx);
  vm.runInContext(spectatorScreenSource, ctx);
  vm.runInContext(spectatorSource, ctx);
  vm.runInContext(voiceSource, ctx);
  vm.runInContext(spectateSource, ctx);
  return {
    effects,
    emitted,
    refuse: (code: string, message: string) => { spectateRefusals.set(code, message); },
    spectate: (code: string) => (vm.runInContext("spectateRoom", ctx) as (code: string) => void)(code),
    grace: () => vm.runInContext("sioOpponentGracePeriod", ctx) as number | null,
    watching: () => vm.runInContext("sioSpectating", ctx) as string | null,
    fire: (event: string, data: Record<string, unknown>) => {
      const handler = handlers.get(event);
      expect(handler, `manipulador de ${event}`).toBeTypeOf("function");
      handler!(data);
    },
    speak: (cue: Record<string, unknown>) => (vm.runInContext("speakOnlineNegotiation", ctx) as Handler)(cue),
  };
}

const EVENTS: Array<[string, Record<string, unknown>]> = [
  ["round_result", { result: "p2", roundWins: ["p2"], cards: [] }],
  ["hand_winner", { winner: "p2", winnerName: "Fulano", points: 1 }],
  ["truco_called", { level: 2, callerName: "Fulano" }],
  ["truco_accepted", { level: 2 }],
  ["truco_refused", { winnerName: "Fulano" }],
  ["envido_called", { action: "envido", bet: 2 }],
  ["envido_resolved", { accepted: true, winnerName: "Fulano", points: 2 }],
  ["flor_called", { action: "flor", bet: 3 }],
  ["flor_resolved", { accepted: false, points: 3 }],
  ["player_folded", { folderName: "Fulano", winnerName: "Beltrano" }],
  ["turn_timeout", { player: "p1" }],
  ["game_error", { code: "room_unavailable", message: "pausada" }],
  ["room_recovered", { message: "retomada" }],
  ["opponent_disconnected_temp", { name: "Fulano", gracePeriodMs: 30000 }],
  ["opponent_reconnected", { name: "Fulano" }],
  ["opponent_disconnected", { winnerName: "Você" }],
  ["game_over", { winner: "p1", score: { p1: 30, p2: 10 } }],
];

describe("P3-23-08: a mesa ativa decide o que entra na tela", () => {
  it.each(EVENTS)("%s de outra mesa não tem efeito nenhum", (event, payload) => {
    const w = world("ATIVA1");
    w.fire(event, { ...payload, roomCode: "VELHA9" });
    expect(w.effects).toEqual([]);
  });

  it.each(EVENTS)("%s da mesa ativa funciona", (event, payload) => {
    const w = world("ATIVA1");
    w.fire(event, { ...payload, roomCode: "ATIVA1" });
    expect(w.effects.length).toBeGreaterThan(0);
  });

  it.each(EVENTS)("%s sem código de mesa (servidor antigo) passa como antes", (event, payload) => {
    const w = world("ATIVA1");
    w.fire(event, { ...payload });
    expect(w.effects.length).toBeGreaterThan(0);
  });

  it("a voz da negociação de outra mesa não toca; a da mesa ativa toca uma vez por versão, e a fora de ordem não", () => {
    const w = world("ATIVA1");
    w.speak({ id: "VELHA9:7", roomCode: "VELHA9", version: 7, text: "Truco!" });
    expect(w.effects).toEqual([]);
    w.speak({ id: "ATIVA1:4", roomCode: "ATIVA1", version: 4, text: "Truco!" });
    w.speak({ id: "ATIVA1:3", roomCode: "ATIVA1", version: 3, text: "Envido!" });
    w.speak({ id: "ATIVA1:4", roomCode: "ATIVA1", version: 4, text: "Truco!" });
    expect(w.effects).toEqual(["voz"]);
  });

  it("espectador: só a mesa assistida agora aparece; a assistida antes não volta", () => {
    const w = world(null, "VIVA22");
    w.fire("spectator_state", { roomCode: "ANTIGA", score: { p1: 1, p2: 2 }, names: { p1: "A", p2: "B" } });
    expect(w.effects).toEqual([]);
    w.fire("spectator_state", { roomCode: "VIVA22", score: { p1: 1, p2: 2 }, names: { p1: "A", p2: "B" } });
    expect(w.effects).toContain("tela:sp-score-p1");
  });

  it("candidato 28: ao trocar de mesa assistida, o primeiro estado da nova aparece (logo depois do ack)", () => {
    const w = world(null, "VELHA9");
    w.spectate("NOVA55");
    expect(w.watching()).toBe("NOVA55");
    // O estado inicial da mesa nova chegou antes da resposta e entrou na tela.
    expect(w.effects).toContain("tela:sp-score-p1");
    // A mesa assistida antes continua barrada.
    w.effects.length = 0;
    w.fire("spectator_state", { roomCode: "VELHA9", score: { p1: 9, p2: 9 }, names: { p1: "A", p2: "B" } });
    expect(w.effects).toEqual([]);
    // P2-063-03: a inscrição da mesa anterior é encerrada no servidor depois que a nova foi aceita.
    expect(w.emitted).toEqual(["spectate:NOVA55", "stop_spectate:VELHA9"]);
  });

  it("candidato 28: o primeiro pedido de assistir da sessão também mostra o estado inicial", () => {
    const w = world(null, null);
    w.spectate("NOVA55");
    expect(w.watching()).toBe("NOVA55");
    expect(w.effects).toContain("tela:sp-score-p1");
  });

  it("candidato 28: se o servidor recusa o pedido, a mesa assistida antes continua valendo", () => {
    const w = world(null, "VELHA9");
    w.refuse("NOVA55", "Sala não encontrada");
    w.spectate("NOVA55");
    expect(w.watching()).toBe("VELHA9");
    // Recusada a nova, a anterior continua inscrita.
    expect(w.emitted).toEqual(["spectate:NOVA55"]);
    expect(w.effects).not.toContain("tela:sp-score-p1");
    w.fire("spectator_state", { roomCode: "VELHA9", score: { p1: 1, p2: 2 }, names: { p1: "A", p2: "B" } });
    expect(w.effects).toContain("tela:sp-score-p1");
  });
});

// P3-053-02 (PR #53): o prazo de reconexão passou a 60 s. O cliente só segue o que o servidor manda
// (`gracePeriodMs`); aqui o relógio da faixa roda de verdade, tique a tique, sem esperar 60 s.
describe("P3-053-02: contador de 60 s da faixa de ausência do adversário", () => {
  function clockWorld() {
    const shown: string[] = [];
    let tick: (() => void) | null = null;
    let cleared = 0;
    const w = world("ATIVA1", null, {
      showConnectionBanner: (_kind: string, text: string) => { shown.push(text); },
      setInterval: (fn: () => void) => { tick = fn; return 9; },
      clearInterval: () => { cleared += 1; },
    });
    return { w, shown, tick: (n = 1) => { for (let i = 0; i < n; i += 1) tick!(); }, cleared: () => cleared };
  }

  it("começa em 60 s, passa pelos 30 s sem encerrar e só termina aos 60 s", () => {
    const { w, shown, tick, cleared } = clockWorld();
    w.fire("opponent_disconnected_temp", { name: "Fulano", gracePeriodMs: 60_000, roomCode: "ATIVA1" });
    expect(shown.at(-1)).toBe("⏳ Fulano desconectou. Aguardando reconexão... 60s");
    tick(30);
    expect(shown.at(-1)).toBe("⏳ Fulano desconectou. Aguardando reconexão... 30s");
    expect(w.grace()).toBe(9); // aos 30 s a contagem continua
    expect(cleared()).toBe(0);
    tick(29);
    expect(shown.at(-1)).toBe("⏳ Fulano desconectou. Aguardando reconexão... 1s");
    expect(w.grace()).toBe(9);
    tick();
    expect(w.grace()).toBeNull(); // aos 60 s o relógio para (o servidor decide o fim)
    expect(cleared()).toBe(1);
  });

  it("a reconexão aos 30 s cancela a contagem", () => {
    const { w, shown, tick, cleared } = clockWorld();
    w.fire("opponent_disconnected_temp", { name: "Fulano", gracePeriodMs: 60_000, roomCode: "ATIVA1" });
    tick(30);
    w.fire("opponent_reconnected", { name: "Fulano", roomCode: "ATIVA1" });
    expect(w.grace()).toBeNull();
    expect(cleared()).toBe(1);
    expect(shown.at(-1)).toBe("✅ Fulano reconectou!");
  });
});
