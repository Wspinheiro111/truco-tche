import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { guardSocketHandlers, normalizeSocketArgs, SocketRequestError } from "./socketGuard";
import { ROOM_TASK_RETRY_MS, runRoomTask } from "./socketServer";

function fakeSocket() {
  const handlers = new Map<string, (...args: any[]) => unknown>();
  const socket = {
    on: (event: string, handler: (...args: any[]) => unknown) => { handlers.set(event, handler); return socket; },
    emit: vi.fn(),
  };
  guardSocketHandlers(socket as any);
  return { socket: socket as any, emit: socket.emit, fire: (event: string, ...args: unknown[]) => handlers.get(event)!(...args) };
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("dados dos eventos de socket", () => {
  const invalid: [string, unknown[]][] = [
    ["join_room sem dados", [undefined]],
    ["join_room com null", [null]],
    ["join_room com texto", ["ABC123"]],
    ["join_room com número no código", [{ code: 123 }]],
    ["join_room com código vazio", [{ code: "  " }]],
    ["spectate sem dados", [undefined]],
    ["play_card sem carta", [{}]],
    ["play_card com carta numérica", [{ cardId: 7 }]],
    ["join_tournament com id em texto", [{ tournamentId: "1" }]],
    ["join_tournament com id negativo", [{ tournamentId: -1 }]],
    ["create_tournament sem nome", [{ maxPlayers: 8 }]],
    ["auth sem usuário", [{ userName: "x" }]],
  ];

  for (const [name, args] of invalid) {
    it(`recusa ${name} como erro de validação`, () => {
      const event = name.split(" ")[0];
      expect(() => normalizeSocketArgs(event, args)).toThrow(SocketRequestError);
    });
  }

  it("dá a mensagem de cada evento", () => {
    expect(() => normalizeSocketArgs("join_room", [undefined])).toThrow("Informe o código da sala");
    expect(() => normalizeSocketArgs("spectate", [{ code: 1 }])).toThrow("Informe o código da sala");
    expect(() => normalizeSocketArgs("join_tournament", [{}])).toThrow("Torneio inválido");
  });

  it("aceita eventos opcionais sem dados e entrega um objeto vazio", () => {
    const cb = () => {};
    expect(normalizeSocketArgs("find_match", [undefined, cb])).toEqual([{}, cb]);
    expect(normalizeSocketArgs("list_rooms", [cb])).toEqual([{}, cb]);
    expect(normalizeSocketArgs("create_room", [null])).toEqual([{}]);
  });

  it("não mexe nos eventos sem regra", () => {
    const cb = () => {};
    expect(normalizeSocketArgs("cancel_room", [cb])).toEqual([cb]);
    expect(normalizeSocketArgs("call_truco", [undefined, cb])).toEqual([undefined, cb]);
  });

  it("aceita os dados que o jogo envia", () => {
    expect(() => normalizeSocketArgs("join_room", [{ code: "ABC123" }])).not.toThrow();
    expect(() => normalizeSocketArgs("join_room", [{ code: "ABC123", inPersonToken: "t" }])).not.toThrow();
    expect(() => normalizeSocketArgs("create_tournament", [{ name: "Copa", maxPlayers: 8, prize: "x" }])).not.toThrow();
    expect(() => normalizeSocketArgs("team_action", [{ type: "call_envido", action: "envido" }])).not.toThrow();
  });
});

describe("resposta aos eventos de socket", () => {
  it("responde pelo callback com o motivo da validação, sem chamar o handler", () => {
    const { socket, fire, emit } = fakeSocket();
    const handler = vi.fn();
    socket.on("join_room", handler);
    const cb = vi.fn();
    fire("join_room", undefined, cb);
    expect(handler).not.toHaveBeenCalled();
    expect(cb).toHaveBeenCalledWith({ error: "Informe o código da sala", code: "invalid_request" });
    expect(emit).not.toHaveBeenCalled();
  });

  it("emite request_error quando o evento inválido chega sem callback", () => {
    const { socket, fire, emit } = fakeSocket();
    socket.on("spectate", vi.fn());
    fire("spectate", null);
    expect(emit).toHaveBeenCalledWith("request_error", { event: "spectate", code: "invalid_request", message: "Informe o código da sala" });
  });

  it("separa erro interno de erro de validação e não expõe o erro interno", async () => {
    const { socket, fire, emit } = fakeSocket();
    socket.on("play_card", async () => { throw new Error("ECONNRESET no banco"); });
    const cb = vi.fn();
    fire("play_card", { cardId: "1-espadas" }, cb);
    await flush();
    expect(cb).toHaveBeenCalledWith({ error: "Não foi possível concluir. Tente de novo.", code: "internal_error" });
    expect(JSON.stringify(cb.mock.calls)).not.toContain("ECONNRESET");
    expect(emit).not.toHaveBeenCalled();
  });

  it("responde uma vez só, mesmo quando o handler responde e depois falha", async () => {
    const { socket, fire } = fakeSocket();
    socket.on("play_card", async (_data: unknown, cb: (value: unknown) => void) => {
      cb({ ok: true });
      cb({ ok: "de novo" });
      throw new Error("falha depois de responder");
    });
    const cb = vi.fn();
    fire("play_card", { cardId: "1-espadas" }, cb);
    await flush();
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledWith({ ok: true });
  });

  it("não derruba o processo quando o callback do cliente lança", () => {
    const { socket, fire } = fakeSocket();
    socket.on("join_room", vi.fn());
    expect(() => fire("join_room", undefined, () => { throw new Error("cliente quebrado"); })).not.toThrow();
  });

  it("entrega o objeto vazio ao handler de evento opcional", () => {
    const { socket, fire } = fakeSocket();
    const handler = vi.fn();
    socket.on("find_match", handler);
    const cb = vi.fn();
    fire("find_match", cb);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0][0]).toEqual({});
    handler.mock.calls[0][1]({ ok: true });
    expect(cb).toHaveBeenCalledWith({ ok: true });
  });
});

describe("tarefas de partida em segundo plano", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("registra a falha, restaura o estado e tenta de novo até duas vezes", async () => {
    const task = vi.fn(async () => { throw new Error("banco fora"); });
    const recover = vi.fn(async () => {});
    runRoomTask("teste", task, recover);
    await vi.advanceTimersByTimeAsync(0);
    expect(task).toHaveBeenCalledTimes(1);
    expect(recover).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(ROOM_TASK_RETRY_MS);
    await vi.advanceTimersByTimeAsync(ROOM_TASK_RETRY_MS);
    await vi.advanceTimersByTimeAsync(ROOM_TASK_RETRY_MS * 3);
    expect(task).toHaveBeenCalledTimes(3);
    expect(recover).toHaveBeenCalledTimes(3);
    expect(console.error).toHaveBeenCalled();
  });

  it("para de tentar quando a tarefa dá certo", async () => {
    let calls = 0;
    const task = vi.fn(async () => { if (++calls === 1) throw new Error("uma vez"); });
    const recover = vi.fn(async () => {});
    runRoomTask("teste", task, recover);
    await vi.advanceTimersByTimeAsync(ROOM_TASK_RETRY_MS * 5);
    expect(task).toHaveBeenCalledTimes(2);
    expect(recover).toHaveBeenCalledTimes(1);
  });

  it("não deixa promessa rejeitada sem tratamento, nem quando a recuperação falha", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    runRoomTask("teste", async () => { throw new Error("tarefa"); }, async () => { throw new Error("recuperação"); }, 0);
    runRoomTask("sem recuperação", () => { throw new Error("síncrono"); });
    await vi.advanceTimersByTimeAsync(10);
    vi.useRealTimers();
    await new Promise(resolve => setTimeout(resolve, 20));
    process.off("unhandledRejection", unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });
});
