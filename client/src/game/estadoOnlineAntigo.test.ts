// Defeito 3 (auditoria PR 20, rodada 3): um estado online antigo, recebido depois de um mais
// novo da mesma mesa, redesenhava a mesa com dados velhos. O manipulador de `game_state` do
// runtime clássico agora descarta o estado de versão menor, em qualquer mesa (1×1 e equipes).
// O teste roda o manipulador de verdade (extraído do runtime) com as dependências trocadas
// por espiões.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

const runtime = readFileSync(resolve(process.cwd(), "client/public/game-runtime.js"), "utf8");
const start = runtime.indexOf("sio.on('game_state'");
const end = runtime.indexOf("sio.on('round_result'");
const handlerSource = runtime.slice(start, end);
// P3-23-08: a conferência da mesa ativa, a mesma função do runtime.
const tableGateSource = runtime.slice(runtime.indexOf("function fromOtherOnlineTable("), runtime.indexOf("var sioRole = '';"));

function world(initial: Record<string, unknown> | null) {
  const rendered: Array<Record<string, unknown>> = [];
  let handler: ((data: Record<string, unknown>) => void) | null = null;
  const ctx: Record<string, unknown> = {
    sio: { on: (_event: string, fn: (data: Record<string, unknown>) => void) => { handler = fn; } },
    // P3-23-20: o cliente já está na mesa em que os estados chegam (sioRoom vazio não aceita estado
    // por acaso; entrar numa mesa pedida ou pela resposta a um pedido tem os testes próprios abaixo).
    sioRoom: "ABC123",
    sioGameState: initial,
    sioGameActive: false,
    // P3-23-23: o estado diz se o adversário está fora; sem ausência no estado, nada é desenhado nem apagado.
    sioOpponentGracePeriod: null,
    showOpponentAwayBanner: () => {},
    showConnectionBanner: () => {},
    window: {},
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
    renderOnlineGame: (data: Record<string, unknown>) => { rendered.push(data); },
  };
  vm.createContext(ctx);
  vm.runInContext(tableGateSource, ctx);
  vm.runInContext(handlerSource, ctx);
  return {
    receive: (data: Record<string, unknown>) => handler!(data),
    /** O cliente troca de mesa como na entrada (join, partida encontrada, campeonato, reconexão). */
    enterTable: (code: string) => vm.runInContext(`sioRoom = ${JSON.stringify(code)}`, ctx),
    /** O cliente fica sem mesa ativa (saiu dela ou o fim da partida a liberou). */
    leaveTable: () => vm.runInContext("sioRoom = null", ctx),
    /** Um pedido deste cliente ao servidor (reconexão, ou sincronização com ou sem mesa nomeada). */
    request: (kind: "reconnect" | "sync", room: string | null = null) => vm.runInContext(`beginOnlineTableRequest(${JSON.stringify(kind)}, ${JSON.stringify(room)})`, ctx),
    answer: (token: unknown) => { (ctx as Record<string, unknown>).__token = token; vm.runInContext("endOnlineTableRequest(__token)", ctx); },
    expire: () => vm.runInContext("onlineTableRequests.forEach(token => { token.at -= 20000; })", ctx),
    dropConnection: () => vm.runInContext("onlineTableRequests.clear()", ctx),
    expectTable: (code: string) => vm.runInContext(`expectOnlineTable(${JSON.stringify(code)})`, ctx),
    activeTable: () => vm.runInContext("sioRoom", ctx) as string | null,
    rendered,
    current: () => vm.runInContext("sioGameState", ctx) as Record<string, unknown> | null,
  };
}

const state = (version: unknown, extra: Record<string, unknown> = {}) => ({
  roomCode: "ABC123", version, phase: "playing", turn: "p1", myRole: "p1", roundWins: [1], ...extra,
});

describe("estado online antigo depois de um mais novo", () => {
  it("1×1: o estado de versão menor da mesma mesa é descartado", () => {
    const w = world(null);
    w.receive(state(5));
    w.receive(state(4));
    expect(w.rendered.map(s => s.version)).toEqual([5]);
    expect(w.current()?.version).toBe(5);
  });

  it("equipes: continua descartando o estado antigo", () => {
    const w = world(null);
    w.receive(state(7, { isTeamGame: true }));
    w.receive(state(6, { isTeamGame: true }));
    expect(w.rendered.map(s => s.version)).toEqual([7]);
  });

  it("versão igual ou maior é aplicada (a mesma versão repete sem prejuízo)", () => {
    const w = world(null);
    w.receive(state(5));
    w.receive(state(5));
    w.receive(state(6));
    expect(w.rendered.map(s => s.version)).toEqual([5, 5, 6]);
  });

  it("outra mesa começa do zero: a versão menor de uma mesa nova é aplicada", () => {
    // P3-23-08: versões de mesas diferentes não se comparam. A mesa nova entra como o cliente
    // entra nela (join, partida encontrada, campeonato); a versão 1 dela vale depois da 9 da antiga.
    const w = world(null);
    w.receive(state(9));
    w.enterTable("NOVA99");
    w.receive(state(1, { roomCode: "NOVA99" }));
    expect(w.rendered.map(s => s.roomCode)).toEqual(["ABC123", "NOVA99"]);
    expect(w.current()?.version).toBe(1);
  });

  it("P3-23-08: estado de outra mesa sem a troca de mesa (atrasado, de uma mesa deixada) não troca a mesa nem a tela", () => {
    const w = world(null);
    w.receive(state(3));
    w.receive(state(50, { roomCode: "VELHA1" }));
    expect(w.rendered.map(s => s.roomCode)).toEqual(["ABC123"]);
    expect(w.activeTable()).toBe("ABC123");
    expect(w.current()?.roomCode).toBe("ABC123");
  });

  it("P3-23-08/P3-23-20: a resposta do servidor a um pedido deste cliente em que ele escolhe a mesa troca a mesa", () => {
    const w = world(null);
    w.receive(state(3));
    // A reconexão deixa o servidor escolher a mesa; a resposta (o estado vem antes da confirmação) troca.
    const reconnect = w.request("reconnect");
    w.receive(state(2, { roomCode: "PROX01", reconnected: true }));
    expect(w.activeTable()).toBe("PROX01");
    w.answer(reconnect);
    // A sincronização sem mesa nomeada também deixa o servidor escolher.
    w.request("sync", null);
    w.receive(state(1, { roomCode: "OUTRA2", synchronized: true }));
    expect(w.activeTable()).toBe("OUTRA2");
    expect(w.rendered.map(s => s.roomCode)).toEqual(["ABC123", "PROX01", "OUTRA2"]);
  });

  it("P3-23-20: estado marcado como sincronizado ou reconectado que ninguém pediu não troca a mesa", () => {
    const w = world(null);
    w.receive(state(3));
    w.receive(state(9, { roomCode: "PROX01", synchronized: true }));
    w.receive(state(9, { roomCode: "OUTRA2", reconnected: true }));
    expect(w.rendered.map(s => s.roomCode)).toEqual(["ABC123"]);
    expect(w.activeTable()).toBe("ABC123");
  });

  it("P3-23-20: a resposta atrasada de uma sincronização que nomeava a mesa antiga não faz a mesa antiga voltar", () => {
    const w = world(null);
    w.receive(state(3));
    // A sincronização periódica nomeia a mesa de agora; antes de a resposta chegar, o jogador muda de mesa.
    const periodic = w.request("sync", "ABC123");
    w.enterTable("NOVA99");
    w.receive(state(1, { roomCode: "NOVA99" }));
    w.receive(state(4, { roomCode: "ABC123", synchronized: true }));
    expect(w.activeTable()).toBe("NOVA99");
    expect(w.rendered.map(s => s.roomCode)).toEqual(["ABC123", "NOVA99"]);
    w.answer(periodic);
  });

  it("P3-23-20: o pedido respondido, expirado ou perdido com a conexão não autoriza mais a troca", () => {
    const w = world(null);
    w.receive(state(3));
    const answered = w.request("reconnect");
    w.answer(answered);
    w.receive(state(2, { roomCode: "PROX01", reconnected: true }));
    expect(w.activeTable()).toBe("ABC123");
    w.request("reconnect");
    w.expire();
    w.receive(state(2, { roomCode: "PROX01", reconnected: true }));
    expect(w.activeTable()).toBe("ABC123");
    // A conexão caiu: os pedidos sem resposta morrem com ela.
    w.request("reconnect");
    w.dropConnection();
    w.receive(state(2, { roomCode: "PROX01", reconnected: true }));
    expect(w.activeTable()).toBe("ABC123");
  });

  it("P3-23-20: sem mesa ativa, um estado atrasado de uma mesa deixada não a revive; a mesa pedida e a resposta a um pedido entram", () => {
    const w = world(null);
    w.receive(state(3));
    w.leaveTable();
    // A mesa deixada manda mais um estado: com sioRoom vazio, nada entra por acaso.
    w.receive(state(4));
    expect(w.activeTable()).toBeNull();
    expect(w.rendered.map(s => s.version)).toEqual([3]);
    // A mesa presencial que o cliente criou ou aceitou entra pelo próprio estado.
    w.expectTable("presen");
    w.receive(state(1, { roomCode: "PRESEN" }));
    expect(w.activeTable()).toBe("PRESEN");
    // A reconexão depois de recarregar a página (sem mesa) entra pela resposta ao pedido.
    w.leaveTable();
    w.request("reconnect");
    w.receive(state(7, { roomCode: "VOLTA7", reconnected: true }));
    expect(w.activeTable()).toBe("VOLTA7");
  });

  it("P3-23-08: depois de entrar numa mesa nova, um estado atrasado da mesa anterior (de versão maior) não volta", () => {
    const w = world(null);
    w.receive(state(40));
    w.enterTable("NOVA99");
    w.receive(state(1, { roomCode: "NOVA99" }));
    w.receive(state(41));
    expect(w.rendered.map(s => [s.roomCode, s.version])).toEqual([["ABC123", 40], ["NOVA99", 1]]);
    expect(w.activeTable()).toBe("NOVA99");
  });

  it("sem versão (servidor antigo ou estado sem número) nada é descartado", () => {
    const w = world(null);
    w.receive(state(5));
    w.receive(state(undefined));
    w.receive(state(null));
    expect(w.rendered).toHaveLength(3);
  });

  it("o estado descartado não vira o estado atual do cliente", () => {
    const w = world(null);
    w.receive(state(8, { phase: "playing" }));
    w.receive(state(3, { phase: "truco_neg" }));
    expect(w.current()?.phase).toBe("playing");
  });

  it("o descarte vem antes de mexer no histórico das vazas", () => {
    expect(handlerSource.indexOf("data.version < sioGameState.version) return;")).toBeGreaterThan(-1);
    expect(handlerSource.indexOf("data.version < sioGameState.version) return;")).toBeLessThan(handlerSource.indexOf("syncOnlineTrickHistory(data)"));
  });
});
