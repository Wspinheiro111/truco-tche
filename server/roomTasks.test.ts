import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ROOM_HEALTH_PROBE_MS, ROOM_HEALTH_PROBES, ROOM_TASK_MAX_FAILURES, ROOM_TASK_RETRY_MS, RoomTaskController, roomTasks } from "./roomTasks";

/** Promessa liberada à mão: a ordem dos eventos não depende de atrasos. */
function gate() {
  let open!: () => void;
  let fail!: (error: Error) => void;
  const promise = new Promise<void>((resolve, reject) => { open = resolve; fail = reject; });
  return { promise, open, fail };
}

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

describe("controlador: exclusão mútua e concorrência (rodada 4)", () => {
  it("a mesma tarefa não roda de novo enquanto a volta ao estado gravado está pendente", async () => {
    const restoring = gate();
    const h = hooks({ recover: vi.fn(() => restoring.promise) });
    const room = new RoomTaskController("sala T", h);
    let calls = 0;
    const task = vi.fn(async () => { if (++calls === 1) throw new Error("banco fora"); });
    room.run("next_hand", task);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.recover).toHaveBeenCalledTimes(1); // falhou e está restaurando
    expect(room.pending().busy).toEqual(["next_hand"]);
    expect(room.pending().retries).toEqual([]);
    // Outro evento pede a mesma tarefa no meio da restauração.
    room.run("next_hand", task);
    room.run("next_hand", task);
    await vi.advanceTimersByTimeAsync(ROOM_TASK_RETRY_MS * 2);
    expect(task).toHaveBeenCalledTimes(1);
    restoring.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(room.pending().retries).toEqual(["next_hand"]);
    room.run("next_hand", task); // durante a espera da nova tentativa
    await vi.advanceTimersByTimeAsync(ROOM_TASK_RETRY_MS);
    expect(task).toHaveBeenCalledTimes(2);
    expect(room.pending().busy).toEqual([]);
    expect(room.failures).toBe(0);
  });

  it("a mesma tarefa não roda de novo durante a restauração feita pela nova tentativa", async () => {
    let attempt = 0;
    const second = gate();
    const h = hooks({ recover: vi.fn(() => { attempt += 1; return attempt === 1 ? Promise.reject(new Error("fora")) : second.promise; }) });
    const room = new RoomTaskController("sala T", h);
    let calls = 0;
    const task = vi.fn(async () => { if (++calls === 1) throw new Error("banco fora"); });
    room.run("turn_timeout", task);
    await vi.advanceTimersByTimeAsync(ROOM_TASK_RETRY_MS); // primeira restauração falhou; a tentativa restaura de novo
    expect(h.recover).toHaveBeenCalledTimes(2);
    room.run("turn_timeout", task);
    await vi.advanceTimersByTimeAsync(ROOM_TASK_RETRY_MS);
    expect(task).toHaveBeenCalledTimes(1);
    second.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(task).toHaveBeenCalledTimes(2);
    expect(room.pending().busy).toEqual([]);
  });

  it("dispose invalida a restauração e a tarefa ainda em andamento", async () => {
    const restoring = gate();
    const running = gate();
    const h = hooks({ recover: vi.fn(() => restoring.promise) });
    const room = new RoomTaskController("sala T", h);
    const failing = vi.fn(async () => { throw new Error("banco fora"); });
    const slow = vi.fn(() => running.promise);
    room.run("a", failing);
    room.run("b", slow);
    await vi.advanceTimersByTimeAsync(0);
    room.dispose();
    restoring.open();
    running.fail(new Error("depois do dispose"));
    await vi.advanceTimersByTimeAsync(ROOM_HEALTH_PROBE_MS * 3);
    expect(failing).toHaveBeenCalledTimes(1);
    expect(room.failures).toBe(1); // a falha de b não foi contada
    expect(room.pending()).toMatchObject({ busy: [], retries: [], failing: [], probeScheduled: false });
    expect(h.resume).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("várias tarefas esgotando o orçamento juntas: uma indisponibilidade e um cronômetro de sondagem", async () => {
    const restoring = gate();
    let down = true;
    const h = hooks({ recover: vi.fn(() => (down ? restoring.promise.then(() => { if (down) throw new Error("fora"); }) : Promise.resolve())) });
    const room = new RoomTaskController("sala T", h);
    const fail = () => vi.fn(async () => { if (down) throw new Error("banco fora"); });
    const tasks = [fail(), fail(), fail(), fail()];
    tasks.forEach((task, i) => room.run(`t${i}`, task));
    await vi.advanceTimersByTimeAsync(0);
    expect(room.failures).toBe(4);
    expect(room.unavailable).toBe(false); // todas ainda restaurando
    restoring.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(room.unavailable).toBe(true);
    expect(h.onUnavailable).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);
    expect(room.pending().failing.sort()).toEqual(["t0", "t1", "t2", "t3"]);
    // Exatamente 40 sondagens e nada sobrando.
    const before = h.recover.mock.calls.length;
    await vi.advanceTimersByTimeAsync(ROOM_HEALTH_PROBE_MS * (ROOM_HEALTH_PROBES + 5));
    expect(h.recover.mock.calls.length - before).toBe(ROOM_HEALTH_PROBES);
    expect(room.probes).toBe(ROOM_HEALTH_PROBES);
    expect(h.onGiveUp).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    tasks.forEach(task => expect(task).toHaveBeenCalledTimes(1));
  });

  it("uma sondagem por vez: enquanto a sondagem espera o banco, nenhuma outra é marcada", async () => {
    let down = true;
    const hanging = gate();
    let probeRecover = false;
    const h = hooks({ recover: vi.fn(() => (probeRecover ? hanging.promise : down ? Promise.reject(new Error("fora")) : Promise.resolve())) });
    const room = new RoomTaskController("sala T", h);
    room.run("x", async () => { if (down) throw new Error("banco fora"); });
    await vi.advanceTimersByTimeAsync(ROOM_TASK_RETRY_MS * (ROOM_TASK_MAX_FAILURES - 1));
    expect(room.unavailable).toBe(true);
    probeRecover = true;
    const calls = h.recover.mock.calls.length;
    await vi.advanceTimersByTimeAsync(ROOM_HEALTH_PROBE_MS * 10);
    expect(h.recover.mock.calls.length).toBe(calls + 1);
    expect(room.pending()).toMatchObject({ probing: true, probeScheduled: false });
    expect(vi.getTimerCount()).toBe(0);
    down = false;
    probeRecover = false;
    hanging.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(room.unavailable).toBe(false);
    expect(room.probes).toBe(1);
  });

  it("a sala segue indisponível até a sondagem terminar; tarefa marcada no meio entra na fila", async () => {
    let down = true;
    const h = hooks({ recover: vi.fn(async () => { if (down) throw new Error("fora"); }) });
    const room = new RoomTaskController("sala T", h);
    const record = vi.fn(async () => {});
    const end = gate();
    let endCalls = 0;
    const gameOver = vi.fn(async () => {
      endCalls += 1;
      if (down) throw new Error("banco fora");
      await end.promise;
      room.run("record_result", record, { durable: true });
    });
    room.run("game_over", gameOver);
    await vi.advanceTimersByTimeAsync(ROOM_TASK_RETRY_MS * (ROOM_TASK_MAX_FAILURES - 1));
    expect(room.unavailable).toBe(true);
    down = false;
    await vi.advanceTimersByTimeAsync(ROOM_HEALTH_PROBE_MS);
    expect(endCalls).toBeGreaterThan(1);
    expect(room.unavailable).toBe(true); // a sondagem ainda está refazendo game_over
    room.run("game_over", gameOver); // pedido repetido durante a sondagem
    end.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(record).toHaveBeenCalledTimes(1);
    expect(room.unavailable).toBe(false);
    expect(h.onAvailable).toHaveBeenCalledTimes(1);
    expect(room.pending().busy).toEqual([]);
    // Uma execução antes da indisponibilidade e uma na sondagem; o pedido repetido foi ignorado.
    expect(endCalls).toBe(2);
  });
});

describe("controlador: tarefas duráveis (rodada 4)", () => {
  it("o registro do resultado não é descartado quando a versão muda", async () => {
    let version = 1;
    let calls = 0;
    const h = hooks({ version: () => version });
    const room = new RoomTaskController("sala T", h);
    const record = vi.fn(async () => { if (++calls === 1) throw new Error("banco fora"); });
    room.run("record_result", record, { durable: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.recover).not.toHaveBeenCalled(); // não depende do snapshot da mão
    version = 2; // reconexão gravou uma versão nova
    await vi.advanceTimersByTimeAsync(ROOM_TASK_RETRY_MS);
    expect(record).toHaveBeenCalledTimes(2);
    expect(room.failures).toBe(0);
  });

  it("depois da desistência, a tarefa durável sai da memória e fica com a varredura persistente", async () => {
    const h = hooks({ version: () => 1, recover: vi.fn(async () => { throw new Error("fora"); }) });
    const room = new RoomTaskController("sala T", h);
    const record = vi.fn(async () => { throw new Error("banco fora"); });
    room.run("record_result", record, { durable: true });
    room.run("turn_timeout", async () => { throw new Error("banco fora"); });
    await vi.advanceTimersByTimeAsync(ROOM_TASK_RETRY_MS * 3 + ROOM_HEALTH_PROBE_MS * ROOM_HEALTH_PROBES);
    expect(room.gaveUp).toBe(true);
    expect(room.pending()).toMatchObject({ busy: [], failing: [], retries: [], probeScheduled: false });
    expect(vi.getTimerCount()).toBe(0);
    const calls = record.mock.calls.length;
    await vi.advanceTimersByTimeAsync(ROOM_HEALTH_PROBE_MS * 10);
    expect(record.mock.calls.length).toBe(calls);
    expect(vi.mocked(console.error).mock.calls.some(args => String(args[0]).includes("record_result ficam com a varredura persistente"))).toBe(true);
  });
});

describe("controlador: dono único da tarefa com falha (rodada 5)", () => {
  it("nova tentativa esperando a restauração não refaz a tarefa que a sondagem já concluiu", async () => {
    // Sequência do achado P2-08-R4-02: a nova tentativa espera a restauração, outras
    // tarefas esgotam o orçamento, a sondagem executa e remove a tarefa, a sala volta,
    // e só então a restauração da nova tentativa termina.
    const restoreGate = gate();
    let recoverCalls = 0;
    const h = hooks({
      recover: vi.fn(async () => {
        recoverCalls += 1;
        // 1ª: restauração do failed() falha (força a nova tentativa a restaurar).
        if (recoverCalls === 1) throw new Error("fora");
        // 2ª: restauração da nova tentativa, presa até liberarmos.
        if (recoverCalls === 2) return restoreGate.promise;
      }),
    });
    const room = new RoomTaskController("sala T", h);
    let nextHandRuns = 0;
    let nextHandFails = 1;
    const nextHand = vi.fn(async () => { nextHandRuns += 1; if (nextHandFails-- > 0) throw new Error("banco fora"); });
    room.run("next_hand", nextHand);
    await vi.advanceTimersByTimeAsync(0);
    expect(room.failures).toBe(1);
    await vi.advanceTimersByTimeAsync(ROOM_TASK_RETRY_MS); // nova tentativa acorda e espera a restauração
    expect(recoverCalls).toBe(2);
    expect(nextHandRuns).toBe(1);

    // Outras tarefas esgotam o orçamento compartilhado.
    let down = true;
    const other = vi.fn(async () => { if (down) throw new Error("banco fora"); });
    room.run("turn_timeout", other);
    await vi.advanceTimersByTimeAsync(0);
    room.run("reconnect_timeout", other);
    await vi.advanceTimersByTimeAsync(0);
    expect(room.unavailable).toBe(true);
    down = false;

    // A sondagem roda: next_hand é refeita e removida; as outras também saem.
    await vi.advanceTimersByTimeAsync(ROOM_HEALTH_PROBE_MS);
    expect(nextHandRuns).toBe(2);
    expect(room.pending().failing).not.toContain("next_hand");
    expect(room.pending().busy).not.toContain("next_hand");
    expect(room.unavailable).toBe(false); // a sala voltou

    // A restauração antiga termina: a nova tentativa perdeu a ficha e não refaz nada.
    restoreGate.open();
    await vi.advanceTimersByTimeAsync(ROOM_TASK_RETRY_MS * 5);
    expect(nextHandRuns).toBe(2);
    expect(room.probes).toBeLessThanOrEqual(ROOM_HEALTH_PROBES);
  });

  it("a sondagem cancela a nova tentativa marcada ao assumir a tarefa", async () => {
    const h = hooks();
    const room = new RoomTaskController("sala T", h);
    let runs = 0;
    const flaky = vi.fn(async () => { runs += 1; if (runs === 1) throw new Error("banco fora"); });
    room.run("next_hand", flaky);
    await vi.advanceTimersByTimeAsync(0);
    expect(room.pending().retries).toEqual(["next_hand"]);
    // Duas outras falhas esgotam o orçamento antes do cronômetro da nova tentativa.
    room.run("a", async () => { throw new Error("x"); });
    room.run("b", async () => { throw new Error("x"); });
    await vi.advanceTimersByTimeAsync(0);
    expect(room.unavailable).toBe(true);
    expect(room.pending().retries).toEqual([]);
    await vi.advanceTimersByTimeAsync(ROOM_HEALTH_PROBE_MS);
    expect(runs).toBe(2);
    await vi.advanceTimersByTimeAsync(ROOM_TASK_RETRY_MS * 3);
    expect(runs).toBe(2);
  });

  it("a sondagem não executa ao mesmo tempo uma tarefa que a nova tentativa já está executando", async () => {
    const running = gate();
    let runs = 0;
    const h = hooks();
    const room = new RoomTaskController("sala T", h);
    const task = vi.fn(async () => {
      runs += 1;
      if (runs === 1) throw new Error("banco fora");
      if (runs === 2) return running.promise; // nova tentativa em execução
    });
    room.run("next_hand", task);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(ROOM_TASK_RETRY_MS);
    expect(runs).toBe(2);
    room.run("a", async () => { throw new Error("x"); });
    room.run("b", async () => { throw new Error("x"); });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(ROOM_HEALTH_PROBE_MS);
    expect(runs).toBe(2); // a sondagem deixou next_hand com a nova tentativa
    running.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(room.pending().busy).not.toContain("next_hand");
    expect(runs).toBe(2);
  });
});

describe("controlador: tarefa de início com as opções de startGameTask (rodada 8)", () => {
  /** As opções que startGameTask/startTeamGameTask passam ao controlador. */
  const startOptions = (onExhausted: () => void) => ({ recover: async () => {}, onExhausted, durable: true as const });

  it("a versão muda na espera da nova tentativa (reconexão gravada): a tarefa não é descartada", async () => {
    let version: number | null = 2;
    const h = hooks({ version: () => version });
    const room = new RoomTaskController("sala T", h);
    const onExhausted = vi.fn();
    let calls = 0;
    const start = vi.fn(async () => { if (++calls === 1) throw new Error("leitura da conferência falhou"); });
    room.run("start_game", start, startOptions(onExhausted));
    await vi.advanceTimersByTimeAsync(0);
    expect(start).toHaveBeenCalledTimes(1);
    expect(h.recover).not.toHaveBeenCalled(); // a recuperação da sala não roda para o início
    version = 3; // reconnect_game gravou a marca de retorno
    await vi.advanceTimersByTimeAsync(ROOM_TASK_RETRY_MS);
    expect(start).toHaveBeenCalledTimes(2);
    expect(room.failures).toBe(0);
    expect(room.pending()).toMatchObject({ busy: [], failing: [], retries: [] });
    expect(onExhausted).not.toHaveBeenCalled();
    expect(vi.mocked(console.log).mock.calls.some(args => String(args[0]).includes("descartada"))).toBe(false);
  });

  it("sem a marca durável (como no afe6bfb), a mesma mudança de versão descarta o início", async () => {
    let version: number | null = 2;
    const h = hooks({ version: () => version });
    const room = new RoomTaskController("sala T", h);
    let calls = 0;
    const start = vi.fn(async () => { if (++calls === 1) throw new Error("leitura da conferência falhou"); });
    room.run("start_game", start, { recover: async () => {}, onExhausted: vi.fn() });
    await vi.advanceTimersByTimeAsync(0);
    version = 3;
    await vi.advanceTimersByTimeAsync(ROOM_TASK_RETRY_MS);
    expect(start).toHaveBeenCalledTimes(1);
    expect(vi.mocked(console.log).mock.calls.some(args => String(args[0]).includes("start_game descartada"))).toBe(true);
  });

  it("falha permanente: o orçamento continua valendo, avisa uma vez e para (mesmo com a versão mudando)", async () => {
    let version = 2;
    const h = hooks({ version: () => version });
    const room = new RoomTaskController("sala T", h);
    const onExhausted = vi.fn();
    const start = vi.fn(async () => { version += 1; throw new Error("leitura da conferência falhou"); });
    room.run("start_game", start, startOptions(onExhausted));
    await vi.advanceTimersByTimeAsync(ROOM_TASK_RETRY_MS * (ROOM_TASK_MAX_FAILURES + 2));
    expect(start).toHaveBeenCalledTimes(ROOM_TASK_MAX_FAILURES);
    expect(onExhausted).toHaveBeenCalledTimes(1);
    expect(room.unavailable).toBe(false);
    expect(room.pending()).toMatchObject({ busy: [], failing: [], retries: [] });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("pedido repetido de início durante a espera não roda outra vez em paralelo", async () => {
    const h = hooks({ version: () => 2 });
    const room = new RoomTaskController("sala T", h);
    let calls = 0;
    const start = vi.fn(async () => { if (++calls === 1) throw new Error("leitura da conferência falhou"); });
    room.run("start_game", start, startOptions(vi.fn()));
    await vi.advanceTimersByTimeAsync(0);
    room.run("start_game", start, startOptions(vi.fn())); // outro join_room no meio
    await vi.advanceTimersByTimeAsync(ROOM_TASK_RETRY_MS);
    expect(start).toHaveBeenCalledTimes(2);
  });
});
