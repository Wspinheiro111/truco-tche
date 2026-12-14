// P2-23-31 (rodada 6 do PR #23): o CALLBACK atrasado de um pedido (reconexão, sala recuperada, entrada no
// confronto do campeonato) não pode trocar a mesa, o papel, a partida ativa nem a tela depois que a
// navegação mudou. Antes, o callback da reconexão (`tryRejoinGame`) e o do campeonato (`takeSeat`) agiam
// sem conferir nada: o estado atrasado era descartado, mas o callback logo depois punha a mesa antiga de
// volta. A conferência não pode recusar a volta legítima, em que o estado de resposta chega ANTES do
// callback e já mudou a navegação. Os trechos rodam de verdade, extraídos do runtime clássico, com as
// dependências trocadas por espiões.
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
const stateHandlerSource = slice("sio.on('game_state', (data) => {", "sio.on('round_result'");
const enteredSource = slice("function noteOnlineTableEntered() {", "// Aposenta a conexão da mesa deixada");
const releaseSource = slice("function releaseOnlineTable() {", "function confirmLeaveOnlineMatch()");
const rejoinSource = slice("function tryRejoinGame() {", "const ONLINE_STATE_SYNC_WAITING_MS");
const recoverSource = slice("function recoverWaitingRoom() {", "// A faixa \"aguardando reconexão\"");
const tournamentSource = slice("const tournamentEntry = {", "function stopTournamentMatchMonitor() {");

type State = Record<string, unknown>;
type Pending = { event: string; payload: State; cb?: (res: State) => void };

function world(opts: { room?: string | null; role?: string } = {}) {
  const effects: string[] = [];
  const pending: Pending[] = [];
  let handler: ((data: State) => void) | null = null;
  const spy = (name: string) => () => { effects.push(name); };
  const ctx: Record<string, unknown> = {
    sio: {
      on: (event: string, fn: (data: State) => void) => { if (event === "game_state") handler = fn; },
      emit: (event: string, payload: State, cb?: (res: State) => void) => { pending.push({ event, payload, cb }); },
    },
    sioConnected: true,
    sioAuthenticated: true,
    sioRoom: opts.room ?? null,
    sioRole: opts.room ? (opts.role ?? "p1") : null,
    sioGameActive: !!opts.room,
    sioGameState: null,
    sioOpponentName: "",
    sioOpponentGracePeriod: null,
    awaitingLeftResult: null,
    awaitingLeftTimer: null,
    window: { localUser: { id: 7, name: "Ana" } },
    sessionStorage: { removeItem: () => {}, setItem: (key: string, value: string) => { effects.push(`guarda:${key}=${value}`); } },
    document: { getElementById: () => ({ classList: { contains: () => false } }) },
    setTimeout: () => 0,
    clearTimeout: () => {},
    dropRetiredSocket: () => {},
    scheduleOnlineStateSync: spy("sincroniza"),
    restorePendingOnlineNegotiation: spy("negociacao"),
    showOpponentAwayBanner: spy("faixa-ausente"),
    showConnectionBanner: (kind: string) => { effects.push(`faixa-conexao:${kind}`); },
    rememberOnlineTableRole: spy("papel"),
    syncOnlineTrickHistory: spy("vazas"),
    clearOnlineResolvedTrick: spy("limpa-vaza"),
    closeOnlineModal: () => {},
    stopOnlineStateSync: spy("para-sondagem"),
    // Rodada 6 do PR #28 (P3-028-R5-01): liberar a mesa também tira o painel das cartas mostradas.
    forgetOnlineShowdown: () => {},
    onlineHandClear: () => {},
    startTournamentMatchMonitor: () => {},
    stopTournamentMatchMonitor: () => {},
    toast: (text: string) => { effects.push(`aviso:${text}`); },
    show: (screen: string) => { effects.push(`mostra:${screen}`); },
    onlinePlayLockReconcile: () => {},
    renderOnlineGame: (state: State) => { effects.push(`desenha:${String(state.roomCode)}`); },
  };
  vm.createContext(ctx);
  vm.runInContext(gateSource, ctx);
  vm.runInContext(enteredSource, ctx);
  vm.runInContext(releaseSource, ctx);
  vm.runInContext(stateHandlerSource, ctx);
  vm.runInContext(rejoinSource, ctx);
  vm.runInContext(recoverSource, ctx);
  vm.runInContext(`${tournamentSource}; globalThis.__enterTournament = enterTournamentMatch;`, ctx);
  if (opts.room) vm.runInContext("trackOnlineNavigation();", ctx);
  expect(handler, "manipulador de game_state").toBeTypeOf("function");
  const read = (expression: string) => vm.runInContext(expression, ctx);
  const take = (event: string) => {
    const index = pending.findIndex(item => item.event === event);
    expect(index, `pedido ${event}`).toBeGreaterThan(-1);
    return pending.splice(index, 1)[0];
  };
  return {
    effects,
    /** O cliente pede a reconexão (como depois de a conexão voltar). Devolve o pedido em aberto. */
    rejoin: () => { read("tryRejoinGame()"); return take("reconnect_game"); },
    recover: () => { read("recoverWaitingRoom()"); return take("recover_waiting_room"); },
    tournament: (data: State) => { (ctx.__enterTournament as (d: State) => void)(data); },
    take,
    /** O estado que o servidor manda como resposta a um pedido (chega antes do callback). */
    answer: (roomCode: string, requestId: unknown, extra: State = {}) => handler!({ roomCode, requestId, reconnected: true, myRole: "p1", version: 1, phase: "playing", ...extra }),
    leave: () => { read("releaseOnlineTable()"); },
    enter: (code: string, role = "p2") => { read(`sioRoom = ${JSON.stringify(code)}; sioRole = ${JSON.stringify(role)}; sioGameActive = true; noteOnlineTableEntered();`); },
    room: () => read("sioRoom") as string | null,
    role: () => read("sioRole") as string | null,
    active: () => read("sioGameActive") as boolean,
    mark: () => effects.length,
    since: (at: number) => effects.slice(at),
  };
}

describe("P2-23-31: o callback atrasado respeita a geração da navegação", () => {
  it("1: o estado atrasado é descartado e o callback antigo, logo depois, também não traz a mesa de volta", () => {
    const w = world({ room: "MESAA1" });
    const old = w.rejoin();
    w.leave();
    w.enter("MESAB1", "p2");
    const at = w.mark();
    w.answer("MESAA1", old.payload.requestId, { version: 9 });
    old.cb!({ success: true, roomCode: "MESAA1", role: "p1" });
    expect(w.room()).toBe("MESAB1");
    expect(w.role()).toBe("p2");
    expect(w.since(at)).toEqual([]);
  });

  it("2: dois pedidos de reconexão com os callbacks invertidos: o mais novo entra; o antigo (outra mesa) não age", () => {
    const w = world({ room: null });
    const first = w.rejoin();
    const second = w.rejoin();
    w.answer("MESAB1", second.payload.requestId);
    second.cb!({ success: true, roomCode: "MESAB1", role: "p2" });
    expect(w.room()).toBe("MESAB1");
    expect(w.role()).toBe("p2");
    const at = w.mark();
    w.answer("MESAA1", first.payload.requestId, { version: 5 });
    first.cb!({ success: true, roomCode: "MESAA1", role: "p1" });
    expect(w.room()).toBe("MESAB1");
    expect(w.role()).toBe("p2");
    expect(w.since(at)).toEqual([]);
  });

  it("3: A → B → A: o callback de um pedido feito na primeira passagem por A não age na volta a A", () => {
    const w = world({ room: "MESAA1", role: "p1" });
    const old = w.rejoin();
    w.leave();
    w.enter("MESAB1", "p1");
    w.leave();
    w.enter("MESAA1", "p2");
    const at = w.mark();
    // O estado da mesa A (a ativa de novo) entra pela mesa, mas não é a resposta de um pedido desta navegação.
    w.answer("MESAA1", old.payload.requestId, { version: 2 });
    old.cb!({ success: true, roomCode: "MESAA1", role: "p1" });
    expect(w.room()).toBe("MESAA1");
    expect(w.role(), "o papel da navegação atual fica").toBe("p2");
    expect(w.since(at)).not.toContain("faixa-conexao:connected");
  });

  it("4: saída definitiva antes do callback: a mesa deixada não volta, nem a tela de jogo", () => {
    const w = world({ room: "MESAA1" });
    const old = w.rejoin();
    w.leave();
    const at = w.mark();
    w.answer("MESAA1", old.payload.requestId);
    old.cb!({ success: true, roomCode: "MESAA1", role: "p1" });
    expect(w.room()).toBeNull();
    expect(w.active()).toBe(false);
    expect(w.since(at)).toEqual([]);
  });

  it("4b: saída definitiva e resposta de falha atrasada: a sala de espera não é recuperada por ela", () => {
    const w = world({ room: "MESAA1" });
    const old = w.rejoin();
    w.leave();
    old.cb!({ error: "No active game found" });
    expect(() => w.take("recover_waiting_room")).toThrow();
    expect(w.room()).toBeNull();
  });

  it("5: partida nova começada enquanto a volta anterior esperava: o callback antigo não troca a mesa nova", () => {
    const w = world({ room: "MESAA1" });
    const old = w.rejoin();
    w.enter("NOVA01", "p1");
    const at = w.mark();
    old.cb!({ success: true, roomCode: "MESAA1", role: "p2" });
    expect(w.room()).toBe("NOVA01");
    expect(w.role()).toBe("p1");
    expect(w.since(at)).toEqual([]);
  });

  it("5b: a sala de espera recuperada chega depois de o jogador entrar noutra mesa: não age", () => {
    const w = world({ room: null });
    const recovering = w.recover();
    w.enter("NOVA01", "p2");
    recovering.cb!({ found: true, code: "ESPERA" });
    expect(w.room()).toBe("NOVA01");
    expect(w.role()).toBe("p2");
  });

  it("6: campeonato, reconexão com resposta atrasada: depois de outra mesa, o callback não senta o jogador no confronto", () => {
    const w = world({ room: null });
    w.tournament({ roomCode: "TORN01", status: "playing", role: "host" });
    const joining = w.take("reconnect_game");
    w.enter("OUTRA1", "p2");
    const at = w.mark();
    joining.cb!({ success: true, roomCode: "TORN01", role: "p1" });
    expect(w.room()).toBe("OUTRA1");
    expect(w.role()).toBe("p2");
    expect(w.since(at).filter(effect => effect.startsWith("guarda:"))).toEqual([]);
  });

  it("6b: campeonato, resposta de OUTRA mesa: não senta no confronto", () => {
    const w = world({ room: null });
    w.tournament({ roomCode: "TORN01", status: "playing", role: "host" });
    const joining = w.take("reconnect_game");
    joining.cb!({ success: true, roomCode: "OUTRA9", role: "p1" });
    expect(w.room()).toBeNull();
  });

  it("6c: campeonato, volta legítima: o estado do confronto chega antes do callback e o callback senta o jogador", () => {
    const w = world({ room: null });
    w.tournament({ roomCode: "TORN01", status: "playing", role: "guest" });
    const joining = w.take("reconnect_game");
    w.answer("TORN01", joining.payload.requestId);
    joining.cb!({ success: true, roomCode: "TORN01", role: "p1" });
    expect(w.room()).toBe("TORN01");
    expect(w.role()).toBe("p1");
    expect(w.effects).toContain("guarda:truco_active_room=TORN01");
  });

  it("7: volta legítima com o game_state ANTES do callback (a navegação já mudou pela própria resposta): o callback vale", () => {
    const w = world({ room: null });
    const request = w.rejoin();
    w.answer("MESAA1", request.payload.requestId);
    expect(w.room()).toBe("MESAA1");
    request.cb!({ success: true, roomCode: "MESAA1", role: "p2" });
    expect(w.room()).toBe("MESAA1");
    expect(w.role()).toBe("p2");
    expect(w.active()).toBe(true);
    expect(w.effects).toContain("faixa-conexao:connected");
    expect(w.effects).toContain("mostra:online-game");
  });

  it("7b: servidor antigo (o estado não traz o número do pedido): a volta legítima ainda vale", () => {
    const w = world({ room: null });
    const request = w.rejoin();
    w.answer("MESAA1", undefined);
    request.cb!({ success: true, roomCode: "MESAA1", role: "p2" });
    expect(w.role()).toBe("p2");
    expect(w.effects).toContain("faixa-conexao:connected");
  });

  it("7c: a resposta legítima de uma mesa e um callback que fala de OUTRA mesa: não vale", () => {
    const w = world({ room: null });
    const request = w.rejoin();
    w.answer("MESAA1", request.payload.requestId);
    request.cb!({ success: true, roomCode: "MESAZ9", role: "p2" });
    expect(w.room()).toBe("MESAA1");
    expect(w.effects).not.toContain("faixa-conexao:connected");
  });

  it("8: volta legítima à MESMA mesa (a navegação não muda): o callback vale", () => {
    const w = world({ room: "MESAA1", role: "p1" });
    const request = w.rejoin();
    w.answer("MESAA1", request.payload.requestId);
    request.cb!({ success: true, roomCode: "MESAA1", role: "p2" });
    expect(w.room()).toBe("MESAA1");
    expect(w.role()).toBe("p2");
    expect(w.active()).toBe(true);
    expect(w.effects).toContain("mostra:online-game");
  });
});
