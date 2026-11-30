import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ROOM_HEALTH_PROBE_MS, ROOM_HEALTH_PROBES, ROOM_TASK_MAX_FAILURES, ROOM_TASK_RETRY_MS, RoomTaskController, roomTasks } from "./roomTasks";

function hooks(overrides: Partial<ConstructorParameters<typeof RoomTaskController>[1]> = {}) {
  return {
    recover: vi.fn(async () => {}),
    resume: vi.fn(),
    onUnavailable: vi.fn(),
    onAvailable: vi.fn(),
    onGiveUp: vi.fn(),
    ...overrides,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("controlador das tarefas da sala", () => {
  it("banco fora de vez: para depois do orçamento, avisa e só sonda devagar", async () => {
    const h = hooks({ recover: vi.fn(async () => { throw new Error("banco fora"); }) });
    const room = new RoomTaskController("sala T", h);
    const task = vi.fn(async () => { throw new Error("banco fora"); });
    room.run("turn_timeout", task);
    await vi.advanceTimersByTimeAsync(ROOM_TASK_RETRY_MS * (ROOM_TASK_MAX_FAILURES - 1));
    // Sem conseguir restaurar o estado gravado, as novas tentativas só tentam restaurar.
    expect(task).toHaveBeenCalledTimes(1);
    expect(room.failures).toBe(ROOM_TASK_MAX_FAILURES);
    expect(room.unavailable).toBe(true);
    expect(h.onUnavailable).toHaveBeenCalledTimes(1);
    // Em indisponibilidade, só a sondagem lenta toca no banco.
    const recoverCalls = h.recover.mock.calls.length;
    await vi.advanceTimersByTimeAsync(ROOM_HEALTH_PROBE_MS - 1);
    expect(h.recover.mock.calls.length).toBe(recoverCalls);
    await vi.advanceTimersByTimeAsync(ROOM_HEALTH_PROBE_MS * ROOM_HEALTH_PROBES);
    expect(h.recover.mock.calls.length).toBe(recoverCalls + ROOM_HEALTH_PROBES);
    expect(task).toHaveBeenCalledTimes(1);
    expect(h.onGiveUp).toHaveBeenCalledTimes(1);
    expect(room.gaveUp).toBe(true);
    // Depois de desistir, nada mais roda nem fica marcado.
    await vi.advanceTimersByTimeAsync(ROOM_HEALTH_PROBE_MS * 10);
    expect(h.recover.mock.calls.length).toBe(recoverCalls + ROOM_HEALTH_PROBES);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cronômetro rearmado não renova o orçamento nem roda em paralelo à nova tentativa", async () => {
    const h = hooks();
    const room = new RoomTaskController("sala T", h);
    const task = vi.fn(async () => { throw new Error("banco fora"); });
    room.run("turn_timeout", task);
    await vi.advanceTimersByTimeAsync(0);
    expect(room.failures).toBe(1);
    // O cronômetro dispara de novo enquanto a nova tentativa está marcada: é descartado.
    room.run("turn_timeout", task);
    room.run("turn_timeout", task);
    await vi.advanceTimersByTimeAsync(0);
    expect(task).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(ROOM_TASK_RETRY_MS);
    expect(room.failures).toBe(2);
    expect(task).toHaveBeenCalledTimes(2);
  });

  it("o orçamento é um só para todas as tarefas da sala", async () => {
    const h = hooks();
    const room = new RoomTaskController("sala T", h);
    room.run("next_hand", async () => { throw new Error("1"); });
    room.run("turn_timeout", async () => { throw new Error("2"); });
    room.run("game_over", async () => { throw new Error("3"); });
    await vi.advanceTimersByTimeAsync(0);
    expect(room.failures).toBe(3);
    expect(room.unavailable).toBe(true);
    expect(room.pending().retries).toEqual([]);
  });

  it("falha passageira: tenta de novo, retoma e rearma os cronômetros uma vez", async () => {
    const h = hooks();
    const room = new RoomTaskController("sala T", h);
    let calls = 0;
    const task = vi.fn(async () => { if (++calls === 1) throw new Error("uma vez"); });
    room.run("next_hand", task);
    await vi.advanceTimersByTimeAsync(ROOM_TASK_RETRY_MS);
    expect(task).toHaveBeenCalledTimes(2);
    expect(h.recover).toHaveBeenCalledTimes(1);
    expect(h.resume).toHaveBeenCalledTimes(1);
    expect(room.failures).toBe(0);
    expect(room.unavailable).toBe(false);
  });

  it("descarta a nova tentativa quando a sala mudou e rearma pelo estado novo", async () => {
    let version = 1;
    const h = hooks({ version: () => version });
    const room = new RoomTaskController("sala T", h);
    const task = vi.fn(async () => { throw new Error("banco fora"); });
    room.run("turn_timeout", task);
    await vi.advanceTimersByTimeAsync(0);
    version = 2; // outra jogada foi gravada
    await vi.advanceTimersByTimeAsync(ROOM_TASK_RETRY_MS);
    expect(task).toHaveBeenCalledTimes(1);
    expect(room.failures).toBe(0);
    expect(h.resume).toHaveBeenCalledTimes(1);
  });

  it("banco volta durante a indisponibilidade: a sondagem refaz a tarefa e a sala retoma", async () => {
    let down = true;
    const h = hooks({ recover: vi.fn(async () => { if (down) throw new Error("banco fora"); }) });
    const room = new RoomTaskController("sala T", h);
    const task = vi.fn(async () => { if (down) throw new Error("banco fora"); });
    room.run("game_over", task);
    await vi.advanceTimersByTimeAsync(ROOM_TASK_RETRY_MS * 5);
    expect(room.unavailable).toBe(true);
    down = false;
    await vi.advanceTimersByTimeAsync(ROOM_HEALTH_PROBE_MS);
    expect(task).toHaveBeenCalledTimes(2);
    expect(room.unavailable).toBe(false);
    expect(room.failures).toBe(0);
    expect(h.onAvailable).toHaveBeenCalledTimes(1);
    expect(h.resume).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    // Novas tarefas voltam a rodar normalmente.
    const next = vi.fn(async () => {});
    room.run("next_hand", next);
    await vi.advanceTimersByTimeAsync(0);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("tarefa com desistência própria não entra em sondagem", async () => {
    const h = hooks();
    const room = new RoomTaskController("sala T", h);
    const onExhausted = vi.fn();
    const task = vi.fn(async () => { throw new Error("banco fora"); });
    room.run("start_game", task, { onExhausted });
    await vi.advanceTimersByTimeAsync(ROOM_TASK_RETRY_MS * 10);
    expect(task).toHaveBeenCalledTimes(ROOM_TASK_MAX_FAILURES);
    expect(onExhausted).toHaveBeenCalledTimes(1);
    expect(room.unavailable).toBe(false);
    expect(room.failures).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("nunca deixa promessa rejeitada sem tratamento", async () => {
    vi.useRealTimers();
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    const room = new RoomTaskController("sala T", hooks({
      recover: async () => { throw new Error("recuperação"); },
      resume: () => { throw new Error("resume"); },
      onUnavailable: () => { throw new Error("aviso"); },
    }));
    room.run("a", () => { throw new Error("síncrono"); });
    room.run("b", async () => { throw new Error("assíncrono"); });
    await new Promise(resolve => setTimeout(resolve, 20));
    process.off("unhandledRejection", unhandled);
    room.dispose();
    expect(unhandled).not.toHaveBeenCalled();
  });

  it("não refaz a tarefa sobre o estado em memória quando a restauração falhou", async () => {
    // Simula a próxima mão: a tarefa muda a fase antes de gravar e a gravação falha.
    const saved = { phase: "between_hands" };
    const room = { phase: "between_hands" };
    let dbUp = false;
    const h = hooks({ recover: vi.fn(async () => { if (!dbUp) throw new Error("banco fora"); room.phase = saved.phase; }) });
    const controller = new RoomTaskController("sala T", h);
    const persisted: string[] = [];
    const deal = vi.fn(async () => {
      if (room.phase !== "between_hands") return; // já distribuída
      room.phase = "playing";
      if (!dbUp) throw new Error("banco fora");
      saved.phase = "playing";
      persisted.push("deal");
    });
    controller.run("next_hand", deal);
    await vi.advanceTimersByTimeAsync(0);
    expect(room.phase).toBe("playing"); // memória mudou e não foi gravada
    await vi.advanceTimersByTimeAsync(ROOM_TASK_RETRY_MS);
    // A restauração falhou de novo: a tarefa não roda sobre a memória errada.
    expect(deal).toHaveBeenCalledTimes(1);
    expect(controller.failures).toBe(2);
    dbUp = true;
    await vi.advanceTimersByTimeAsync(ROOM_TASK_RETRY_MS);
    expect(deal).toHaveBeenCalledTimes(2);
    expect(persisted).toEqual(["deal"]);
    expect(saved.phase).toBe("playing");
    expect(controller.failures).toBe(0);
    expect(h.resume).toHaveBeenCalledTimes(1);
  });

  it("descarta na sondagem a tarefa antiga quando o estado gravado mudou", async () => {
    let version = 5;
    let down = true;
    const h = hooks({ version: () => version, recover: vi.fn(async () => { if (down) throw new Error("banco fora"); }) });
    const controller = new RoomTaskController("sala T", h);
    const timeout = vi.fn(async () => { if (down) throw new Error("banco fora"); });
    controller.run("turn_timeout", timeout);
    await vi.advanceTimersByTimeAsync(ROOM_TASK_RETRY_MS * 4);
    expect(controller.unavailable).toBe(true);
    const calls = timeout.mock.calls.length;
    // Outra instância seguiu a partida enquanto esta estava sem banco.
    down = false;
    version = 7;
    await vi.advanceTimersByTimeAsync(ROOM_HEALTH_PROBE_MS);
    expect(timeout).toHaveBeenCalledTimes(calls);
    expect(controller.unavailable).toBe(false);
    expect(h.onAvailable).toHaveBeenCalledTimes(1);
    expect(h.resume).toHaveBeenCalledTimes(1);
  });

  it("um controlador por sala, e um novo depois da desistência", () => {
    const sala = {};
    const first = roomTasks(sala, "sala", () => hooks());
    expect(roomTasks(sala, "sala", () => hooks())).toBe(first);
    first.dispose();
    expect(roomTasks(sala, "sala", () => hooks())).not.toBe(first);
  });
});
