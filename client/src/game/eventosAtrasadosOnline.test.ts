// P3-23-20 (rodada 4 do PR #23): início, espera e entrada de adversário são eventos da mesa que
// o cliente ocupa ou pediu. Um evento atrasado de outra mesa, ou de uma mesa que o cliente deixou,
// não abre a tela de jogo, não limpa a mesa ativa e não mexe na tela de espera. Os manipuladores
// rodam de verdade, extraídos do runtime clássico, com as dependências trocadas por espiões.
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
const startedSource = slice("sio.on('game_started'", "sio.on('in_person_players_updated'");
const waitingSource = slice("sio.on('guest_joined'", "sio.on('match_found'");

type Handler = (data?: Record<string, unknown>) => void;

function world(opts: { room?: string | null; gameActive?: boolean; state?: Record<string, unknown> | null; invite?: { code: string } | null } = {}) {
  const effects: string[] = [];
  const handlers = new Map<string, Handler>();
  const spy = (name: string) => () => { effects.push(name); };
  const element = () => ({ textContent: "", style: {}, innerHTML: "" });
  const ctx: Record<string, unknown> = {
    sio: { on: (event: string, fn: Handler) => { handlers.set(event, fn); } },
    sioRoom: opts.room ?? null,
    sioRole: opts.room ? "p1" : null,
    sioGameActive: opts.gameActive ?? false,
    sioGameState: opts.state ?? null,
    sioOpponentName: "",
    _inPersonTableInvite: opts.invite ?? null,
    document: { getElementById: (id: string) => { effects.push(`tela:${id}`); return element(); } },
    resetOnlineTrickHistory: spy("historico"),
    scheduleOnlineStateSync: spy("sincroniza"),
    stopRoomCountdown: spy("contagem"),
    show: (screen: string) => { effects.push(`mostra:${screen}`); },
    noteOnlineTableEntered: spy("entrou"),
    toast: (text: string) => { effects.push(`aviso:${text}`); },
    playTrucoChallengeSound: spy("som"),
    showChallengeNotification: spy("faixa"),
    SFX: { win: spy("sfx") },
  };
  vm.createContext(ctx);
  vm.runInContext(gateSource, ctx);
  vm.runInContext(startedSource, ctx);
  vm.runInContext(waitingSource, ctx);
  const read = (expression: string) => vm.runInContext(expression, ctx);
  return {
    effects,
    fire: (event: string, data?: Record<string, unknown>) => {
      const handler = handlers.get(event);
      expect(handler, `manipulador de ${event}`).toBeTypeOf("function");
      handler!(data);
    },
    expectTable: (code: string) => { read(`expectOnlineTable(${JSON.stringify(code)})`); },
    room: () => read("sioRoom") as string | null,
    role: () => read("sioRole") as string | null,
    active: () => read("sioGameActive") as boolean,
    invite: () => read("_inPersonTableInvite") as { code: string } | null,
  };
}

describe("P3-23-20: início da partida", () => {
  it("o início de outra mesa não abre a tela de jogo nem liga a sincronização", () => {
    const w = world({ room: "ATIVA1", gameActive: true });
    w.fire("game_started", { roomCode: "VELHA9", names: {}, mode: "1v1" });
    expect(w.effects).toEqual([]);
    expect(w.room()).toBe("ATIVA1");
  });

  it("o início da mesa ativa abre a tela de jogo", () => {
    const w = world({ room: "ATIVA1" });
    w.fire("game_started", { roomCode: "ATIVA1", names: {}, mode: "1v1" });
    expect(w.effects).toContain("mostra:online-game");
    expect(w.effects).toContain("historico");
    expect(w.active()).toBe(true);
    expect(w.room()).toBe("ATIVA1");
  });

  it("sem mesa ativa nem pedida, o início de uma mesa deixada não a revive", () => {
    const w = world({ room: null });
    w.fire("game_started", { roomCode: "VELHA9", names: {}, mode: "1v1" });
    expect(w.effects).toEqual([]);
    expect(w.room()).toBeNull();
    expect(w.active()).toBe(false);
  });

  it("sem código de mesa e sem mesa ativa (servidor antigo) o início não entra", () => {
    const w = world({ room: null });
    w.fire("game_started", { names: {}, mode: "1v1" });
    expect(w.effects).toEqual([]);
  });

  it("sem código de mesa, com mesa ativa (servidor antigo) o início funciona como antes", () => {
    const w = world({ room: "ATIVA1" });
    w.fire("game_started", { names: {}, mode: "1v1" });
    expect(w.effects).toContain("mostra:online-game");
  });

  it("a mesa presencial que o cliente criou ou aceitou entra pelo próprio início, e só uma vez", () => {
    const w = world({ room: null });
    w.expectTable("EQP123");
    w.fire("game_started", { roomCode: "EQP123", names: {}, mode: "2v2", teamGame: true });
    expect(w.room()).toBe("EQP123");
    expect(w.effects).toContain("mostra:online-game");
    expect(w.effects).toContain("entrou");
    expect(w.active()).toBe(true);
  });

  it("a mesa pedida não vale para outra: o início de um código diferente continua descartado", () => {
    const w = world({ room: null });
    w.expectTable("EQP123");
    w.fire("game_started", { roomCode: "OUTRA1", names: {}, mode: "2v2" });
    expect(w.effects).toEqual([]);
    expect(w.room()).toBeNull();
  });
});

describe("P3-23-20: sala fechada por falta de adversário", () => {
  it("o fechamento de outra sala não limpa a mesa ativa", () => {
    const w = world({ room: "ATIVA1", gameActive: true, state: { roomCode: "ATIVA1", phase: "playing" } });
    w.fire("room_timeout", { code: "VELHA9" });
    expect(w.effects).toEqual([]);
    expect(w.room()).toBe("ATIVA1");
    expect(w.role()).toBe("p1");
  });

  it("o fechamento da sala que o cliente espera limpa a espera", () => {
    const w = world({ room: "ESPERA" });
    w.fire("room_timeout", { code: "ESPERA" });
    expect(w.room()).toBeNull();
    expect(w.role()).toBeNull();
    expect(w.effects.some(effect => effect.startsWith("aviso:⏰ Nenhum adversário entrou em 15 minutos. A sala foi fechada."))).toBe(true);
  });

  it("o fechamento atrasado da mesma sala depois de a partida começar não derruba a partida", () => {
    const w = world({ room: "JOGO11", gameActive: true, state: { roomCode: "JOGO11", phase: "playing" } });
    w.fire("room_timeout", { code: "JOGO11" });
    expect(w.effects).toEqual([]);
    expect(w.room()).toBe("JOGO11");
    expect(w.active()).toBe(true);
  });

  it("sem mesa ativa nem pedida, o fechamento de uma sala qualquer não tem efeito", () => {
    const w = world({ room: null });
    w.fire("room_timeout", { code: "QUALQ1" });
    w.fire("room_timeout", {});
    w.fire("room_timeout");
    expect(w.effects).toEqual([]);
  });

  it("o fechamento da mesa presencial pedida apaga o convite e avisa, sem mexer na mesa ativa de outra sala", () => {
    const w = world({ room: "ATIVA1", gameActive: true, state: { roomCode: "ATIVA1", phase: "playing" }, invite: { code: "PRES01" } });
    w.expectTable("PRES01");
    w.fire("room_timeout", { code: "PRES01" });
    expect(w.invite()).toBeNull();
    expect(w.room()).toBe("ATIVA1");
    expect(w.active()).toBe(true);
    expect(w.effects).toEqual(["aviso:⏰ Nenhum adversário entrou em 15 minutos. A sala foi fechada."]);
  });
});

describe("P3-23-20: entrada de adversário", () => {
  it("o aviso de outra sala não mexe na tela de espera", () => {
    const w = world({ room: "ESPERA" });
    w.fire("guest_joined", { roomCode: "VELHA9", guestName: "Fulano", guestId: 7 });
    expect(w.effects).toEqual([]);
  });

  it("o aviso da sala esperada atualiza a tela de espera", () => {
    const w = world({ room: "ESPERA" });
    w.fire("guest_joined", { roomCode: "ESPERA", guestName: "Fulano", guestId: 7 });
    expect(w.effects).toContain("tela:ow-name-opp");
    expect(w.effects).toContain("faixa");
  });

  it("depois de a partida começar, um aviso atrasado da mesma sala não volta para a espera", () => {
    const w = world({ room: "JOGO11", gameActive: true });
    w.fire("guest_joined", { roomCode: "JOGO11", guestName: "Fulano", guestId: 7 });
    expect(w.effects).toEqual([]);
  });

  it("sem mesa ativa nem pedida o aviso não tem efeito; a mesa presencial pedida recebe o aviso", () => {
    const w = world({ room: null });
    w.fire("guest_joined", { roomCode: "PRES01", guestName: "Fulano", guestId: 7 });
    expect(w.effects).toEqual([]);
    w.expectTable("PRES01");
    w.fire("guest_joined", { roomCode: "PRES01", guestName: "Fulano", guestId: 7 });
    expect(w.effects).toContain("faixa");
  });
});

describe("P3-23-20: o cliente registra o que pede ao servidor", () => {
  it("os pedidos em que o servidor escolhe a mesa são registrados e terminam com a resposta", () => {
    const sync = slice("function syncOnlineStateNow()", "// O papel do jogador em cada mesa 1×1");
    expect(sync).toContain("beginOnlineTableRequest('sync', sioRoom || null)");
    expect(sync).toContain("endOnlineTableRequest(request)");
    const rejoin = slice("function tryRejoinGame()", "function recoverWaitingRoom()");
    expect(rejoin).toContain("beginOnlineTableRequest('reconnect')");
    expect(rejoin.indexOf("endOnlineTableRequest(request)")).toBeLessThan(rejoin.indexOf("if (res && res.success)"));
    const enter = slice("function enterTournamentMatch(data) {", "function stopTournamentMatchMonitor()");
    expect(enter.match(/beginOnlineTableRequest\(/g)?.length).toBe(3);
    const disconnect = slice("sio.on('disconnect'", "function refreshRoomsAfterInvalidation");
    expect(disconnect).toContain("onlineTableRequests.clear();");
  });

  it("as mesas presenciais criadas e aceitas ficam registradas como pedidas", () => {
    const create = slice("function createInPersonTableClient()", "async function copyInPersonInvite()");
    expect(create).toContain("expectOnlineTable(res.code);");
    const join = slice("function joinInPersonInvite(rawInvite)", "function socketJoinRoom()");
    expect(join).toContain("expectOnlineTable(invite.roomCode);");
  });
});

// Candidato 10 da revisão da rodada 3 (introduzido pelo PR): a sondagem de estado (1,2 s) dividia as
// 32 vagas da fila da mesa com as jogadas. Com a sala lenta, 5 sondagens por segundo (6 jogadores)
// enchiam a fila e a jogada de quem joga voltava com "mesa ocupada". A sondagem passou a esperar a
// resposta da anterior (pedido 'sync' aberto); as sincronizações que seguem uma jogada não esperam.
describe("candidato 10: a sondagem de estado não empilha pedidos na fila da mesa", () => {
  const pollSource = slice("const ONLINE_STATE_SYNC_WAITING_MS", "function stopOnlineStateSync()");

  function pollWorld() {
    const timers: Array<() => void> = [];
    const acks: Array<() => void> = [];
    const emitted: Array<{ event: string; data: unknown }> = [];
    let clock = 1_000_000;
    const ctx: Record<string, unknown> = {
      sio: { emit: (event: string, data: unknown, ack: () => void) => { emitted.push({ event, data }); acks.push(ack); } },
      sioConnected: true,
      sioAuthenticated: true,
      sioGameActive: true,
      sioRoom: "MESA01",
      sioStateSyncTimer: null,
      Date: { now: () => clock },
      setTimeout: (fn: () => void) => { timers.push(fn); return timers.length; },
      clearTimeout: () => {},
      document: { getElementById: () => ({ classList: { contains: () => false } }) },
      loadOnlineChat: () => {},
    };
    vm.createContext(ctx);
    vm.runInContext(gateSource, ctx);
    vm.runInContext(pollSource, ctx);
    vm.runInContext("scheduleOnlineStateSync();", ctx);
    return {
      emitted,
      /** O relógio da sondagem dispara uma vez (e ela se reagenda sozinha). */
      tick: () => { const next = timers.shift(); expect(next, "sondagem agendada").toBeTypeOf("function"); next!(); },
      scheduled: () => timers.length,
      answer: () => { const ack = acks.shift(); expect(ack, "resposta pendente").toBeTypeOf("function"); ack!(); },
      advance: (ms: number) => { clock += ms; },
      nowSync: () => vm.runInContext("syncOnlineStateNow();", ctx),
      dropConnection: () => vm.runInContext("onlineTableRequests.clear();", ctx),
    };
  }

  it("sem resposta da anterior, a sondagem seguinte não pede de novo (e continua agendada)", () => {
    const w = pollWorld();
    w.tick();
    expect(w.emitted).toHaveLength(1);
    for (let i = 0; i < 6; i++) { w.advance(1200); w.tick(); }
    expect(w.emitted).toHaveLength(1);
    // Em 24 s sem nenhuma resposta: um pedido a cada 8 s (4 no total), não 21 (um por sondagem).
    for (let i = 0; i < 14; i++) { w.advance(1200); w.tick(); }
    expect(w.emitted.length).toBeLessThanOrEqual(4);
    expect(w.scheduled()).toBe(1);
  });

  it("com a resposta da anterior, a próxima sondagem pede normalmente", () => {
    const w = pollWorld();
    w.tick();
    w.answer();
    w.advance(1200);
    w.tick();
    expect(w.emitted).toHaveLength(2);
    // P3-23-28: o pedido leva o número, e o número é novo em cada pedido.
    expect(w.emitted[1]).toEqual({ event: "sync_game_state", data: { roomCode: "MESA01", requestId: expect.stringMatching(/^r\d+-[a-z0-9]+$/) } });
    expect((w.emitted[1] as { data: { requestId: string } }).data.requestId).not.toBe((w.emitted[0] as { data: { requestId: string } }).data.requestId);
  });

  it("resposta que nunca chega: depois de 8 s a sondagem pede de novo", () => {
    const w = pollWorld();
    w.tick();
    w.advance(7900);
    w.tick();
    expect(w.emitted).toHaveLength(1);
    w.advance(200);
    w.tick();
    expect(w.emitted).toHaveLength(2);
  });

  it("a conexão que cai descarta o pedido pendente: a sondagem da conexão nova não espera uma resposta que não virá", () => {
    const w = pollWorld();
    w.tick();
    w.dropConnection();
    w.advance(1200);
    w.tick();
    expect(w.emitted).toHaveLength(2);
  });

  it("a sincronização que segue uma jogada não espera a sondagem pendente", () => {
    const w = pollWorld();
    w.tick();
    expect(w.emitted).toHaveLength(1);
    w.nowSync();
    expect(w.emitted).toHaveLength(2);
  });
});
