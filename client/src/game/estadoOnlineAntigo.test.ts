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

function world(initial: Record<string, unknown> | null) {
  const rendered: Array<Record<string, unknown>> = [];
  let handler: ((data: Record<string, unknown>) => void) | null = null;
  const ctx: Record<string, unknown> = {
    sio: { on: (_event: string, fn: (data: Record<string, unknown>) => void) => { handler = fn; } },
    sioRoom: null,
    sioGameState: initial,
    sioGameActive: false,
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
    renderOnlineGame: (data: Record<string, unknown>) => { rendered.push(data); },
  };
  vm.createContext(ctx);
  vm.runInContext(handlerSource, ctx);
  return {
    receive: (data: Record<string, unknown>) => handler!(data),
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
    const w = world(null);
    w.receive(state(9));
    w.receive(state(1, { roomCode: "NOVA99" }));
    expect(w.rendered.map(s => s.roomCode)).toEqual(["ABC123", "NOVA99"]);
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
