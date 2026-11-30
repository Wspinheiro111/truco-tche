import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GameRuleError } from "../shared/gameEngine";
import { asSocketError, guardSocketHandlers, normalizeSocketArgs, SocketRequestError } from "./socketGuard";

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
    ["chat_msg sem texto", [{}]],
    ["chat_msg com texto numérico", [{ msg: 5 }]],
    ["chat_msg com texto vazio", [{ msg: "   " }]],
    ["quick_chat com null", [null]],
    ["quick_chat sem frase", [{}]],
    ["quick_chat com frase fora da lista", [{ phraseId: 9 }]],
    ["quick_chat com frase em texto", [{ phraseId: "1" }]],
    ["chat_history com cursor negativo", [{ after: -1 }]],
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

describe("erros dos handlers", () => {
  it("leva a recusa por regra do jogo ao jogador, com o código game_rule", async () => {
    const { socket, fire } = fakeSocket();
    socket.on("play_card", async () => {
      try { throw new GameRuleError("Não é sua vez"); } catch (error) { throw asSocketError(error); }
    });
    const cb = vi.fn();
    fire("play_card", { cardId: "1-espadas" }, cb);
    await flush();
    expect(cb).toHaveBeenCalledWith({ error: "Não é sua vez", code: "game_rule" });
  });

  it("emite request_error para a recusa por regra quando não há callback", async () => {
    const { socket, fire, emit } = fakeSocket();
    socket.on("call_truco", async () => { throw asSocketError(new GameRuleError("Truco já foi pedido")); });
    fire("call_truco");
    await flush();
    expect(emit).toHaveBeenCalledWith("request_error", { event: "call_truco", code: "game_rule", message: "Truco já foi pedido" });
  });

  it("trata como interno o erro do banco relançado pelo handler, com e sem callback", async () => {
    const dbError = Object.assign(new Error("ER_LOCK_DEADLOCK: Deadlock found"), { code: "ER_LOCK_DEADLOCK", errno: 1213 });
    const { socket, fire, emit } = fakeSocket();
    socket.on("play_card", async () => { throw asSocketError(dbError); });
    const cb = vi.fn();
    fire("play_card", { cardId: "1-espadas" }, cb);
    await flush();
    expect(cb).toHaveBeenCalledWith({ error: "Não foi possível concluir. Tente de novo.", code: "internal_error" });
    expect(JSON.stringify(cb.mock.calls)).not.toContain("Deadlock");
    fire("play_card", { cardId: "1-espadas" });
    await flush();
    expect(emit).toHaveBeenCalledWith("request_error", { event: "play_card", code: "internal_error", message: "Não foi possível concluir. Tente de novo." });
  });

  it("não confunde um Error comum com recusa de regra", () => {
    expect(asSocketError(new Error("Database not available"))).toBeInstanceOf(Error);
    expect(asSocketError(new Error("Database not available"))).not.toBeInstanceOf(SocketRequestError);
    expect(asSocketError(new TypeError("x is undefined"))).not.toBeInstanceOf(SocketRequestError);
  });
});

describe("handlers do servidor de sockets", () => {
  it("não devolvem mais a mensagem crua de uma exceção ao jogador", async () => {
    const { readFile } = await import("node:fs/promises");
    const source = await readFile(new URL("./socketServer.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/error:\s*(e|err|error)\??\.message/);
    expect(source).toMatch(/throw asSocketError\(/);
  });
});

describe("recusas funcionais sem callback (rodada 4)", () => {
  it("a recusa respondida pelo handler vira request_error quando o cliente não mandou callback", async () => {
    const { socket, fire, emit } = fakeSocket();
    socket.on("fold_hand", async (_data: unknown, cb?: (value: unknown) => void) => cb?.({ error: "No game" }));
    fire("fold_hand");
    await flush();
    expect(emit).toHaveBeenCalledWith("request_error", { event: "fold_hand", code: "rejected", message: "No game" });
    expect(emit).toHaveBeenCalledTimes(1);
  });

  it("mantém o código mandado pelo handler e a mesma resposta pelo callback quando ele existe", async () => {
    const { socket, fire, emit } = fakeSocket();
    socket.on("join_room", async (_data: unknown, cb?: (value: unknown) => void) => cb?.({ error: "Sala cheia", code: "room_full" }));
    fire("join_room", { code: "ABC123" });
    await flush();
    expect(emit).toHaveBeenCalledWith("request_error", { event: "join_room", code: "room_full", message: "Sala cheia" });
    const cb = vi.fn();
    emit.mockClear();
    fire("join_room", { code: "ABC123" }, cb);
    await flush();
    expect(cb).toHaveBeenCalledWith({ error: "Sala cheia", code: "room_full" });
    expect(emit).not.toHaveBeenCalled();
  });

  it("sucesso sem callback não emite nada", async () => {
    const { socket, fire, emit } = fakeSocket();
    socket.on("play_card", async (_data: unknown, cb?: (value: unknown) => void) => cb?.({ ok: true }));
    fire("play_card", { cardId: "1-espadas" });
    await flush();
    expect(emit).not.toHaveBeenCalled();
  });

  it("nunca responde duas vezes: recusa seguida de exceção, ou duas recusas", async () => {
    const { socket, fire, emit } = fakeSocket();
    socket.on("fold_hand", async (_data: unknown, cb?: (value: unknown) => void) => {
      cb?.({ error: "No game" });
      cb?.({ error: "de novo" });
      throw new Error("depois da resposta");
    });
    fire("fold_hand");
    await flush();
    expect(emit).toHaveBeenCalledTimes(1);
    const cb = vi.fn();
    fire("fold_hand", cb);
    await flush();
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledWith({ error: "No game" });
  });

  it("handler que só recebe o callback, sem dados", async () => {
    const { socket, fire, emit } = fakeSocket();
    socket.on("cancel_room", async (cb?: (value: unknown) => void) => cb?.({ error: "Nenhuma sala" }));
    fire("cancel_room");
    await flush();
    expect(emit).toHaveBeenCalledWith("request_error", { event: "cancel_room", code: "rejected", message: "Nenhuma sala" });
  });

  it("não troca o primeiro argumento de eventos que não usam callback", async () => {
    const { socket, fire, emit } = fakeSocket();
    const seen: unknown[] = [];
    socket.on("disconnect", (reason: unknown) => { seen.push(reason); });
    fire("disconnect", "transport close");
    await flush();
    expect(seen).toEqual(["transport close"]);
    expect(emit).not.toHaveBeenCalled();
  });
});
