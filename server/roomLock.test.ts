import { afterEach, describe, expect, it, vi } from "vitest";
import { configureRoomLockForTests, RoomBusyError, roomLockMetrics, roomLockPending, roomLockStats, roomLockSummary, withRoomLock } from "./roomLock";

/** Uma operação que só termina quando o teste manda. */
function manual() {
  let finish!: (value?: unknown) => void;
  let fail!: (error: Error) => void;
  const done = new Promise((resolve, reject) => { finish = resolve; fail = reject; });
  return { done, finish, fail };
}
const tick = () => new Promise(resolve => setImmediate(resolve));

describe("withRoomLock: uma operação por vez em cada sala", () => {
  it("a segunda operação da mesma sala só começa quando a primeira termina, do começo ao fim", async () => {
    const log: string[] = [];
    const first = manual();
    const a = withRoomLock("SALA", async () => { log.push("a:início"); await first.done; log.push("a:fim"); return "a"; });
    const b = withRoomLock("SALA", async () => { log.push("b:início"); log.push("b:fim"); return "b"; });
    await tick();
    expect(log).toEqual(["a:início"]);
    first.finish();
    expect(await Promise.all([a, b])).toEqual(["a", "b"]);
    expect(log).toEqual(["a:início", "a:fim", "b:início", "b:fim"]);
  });

  it("executa na ordem de chegada, mesmo com muitas esperando", async () => {
    const order: number[] = [];
    const gate = manual();
    const runs = [0, 1, 2, 3, 4].map(n => withRoomLock("SALA", async () => { if (n === 0) await gate.done; order.push(n); }));
    gate.finish();
    await Promise.all(runs);
    expect(order).toEqual([0, 1, 2, 3, 4]);
  });

  it("salas diferentes não se esperam", async () => {
    const log: string[] = [];
    const blocked = manual();
    const a = withRoomLock("SALA-A", async () => { await blocked.done; log.push("A"); });
    const b = withRoomLock("SALA-B", async () => { log.push("B"); });
    await b;
    expect(log).toEqual(["B"]);
    blocked.finish();
    await a;
    expect(log).toEqual(["B", "A"]);
  });

  it("uma operação que falha libera a sala e o erro chega só a quem a pediu", async () => {
    const first = manual();
    const a = withRoomLock("SALA", async () => { await first.done; });
    const bad = withRoomLock("SALA", async () => { throw new Error("falhou"); });
    const c = withRoomLock("SALA", async () => "c");
    first.finish();
    await a;
    await expect(bad).rejects.toThrow("falhou");
    expect(await c).toBe("c");
  });

  it("uma operação síncrona também entra na fila e devolve o valor", async () => {
    const gate = manual();
    const a = withRoomLock("SALA", async () => { await gate.done; return 1; });
    const b = withRoomLock("SALA", () => 2);
    gate.finish();
    expect(await a).toBe(1);
    expect(await b).toBe(2);
  });

  it("sem código de sala não há fila: a operação só roda", async () => {
    const gate = manual();
    const a = withRoomLock(undefined, async () => { await gate.done; return "a"; });
    const b = withRoomLock(null, async () => "b");
    expect(await b).toBe("b");
    gate.finish();
    expect(await a).toBe("a");
  });

  it("limpa a fila da sala quando ela esvazia (sem vazar memória)", async () => {
    await withRoomLock("SALA-LIMPA", async () => undefined);
    await tick();
    expect(roomLockPending("SALA-LIMPA")).toBe(false);
    const gate = manual();
    const running = withRoomLock("SALA-LIMPA", async () => { await gate.done; });
    expect(roomLockPending("SALA-LIMPA")).toBe(true);
    gate.finish();
    await running;
    await tick();
    expect(roomLockPending("SALA-LIMPA")).toBe(false);
  });

  it("duas jogadas que partem da mesma versão não competem: a segunda lê o resultado da primeira", async () => {
    // O mesmo caminho do servidor: ler o estado, mudar, gravar com a versão lida.
    const store = { version: 1, value: 0 };
    const memory = { version: 1, value: 0 };
    const write = async (expected: number, value: number) => {
      await tick();
      if (store.version !== expected) return false;
      store.version += 1;
      store.value = value;
      return true;
    };
    const play = () => withRoomLock("SALA", async () => {
      const expected = memory.version;
      memory.value += 1;
      const saved = await write(expected, memory.value);
      if (saved) memory.version += 1;
      return saved;
    });
    expect(await Promise.all([play(), play(), play()])).toEqual([true, true, true]);
    expect(store).toEqual({ version: 4, value: 3 });

    // Sem a fila, as mesmas três jogadas se atropelam (é o defeito).
    const store2 = { version: 1, value: 0 };
    const memory2 = { version: 1, value: 0 };
    const write2 = async (expected: number, value: number) => { await tick(); if (store2.version !== expected) return false; store2.version += 1; store2.value = value; return true; };
    const bare = async () => { const expected = memory2.version; memory2.value += 1; const ok = await write2(expected, memory2.value); if (ok) memory2.version += 1; return ok; };
    const results = await Promise.all([bare(), bare(), bare()]);
    expect(results.filter(Boolean).length).toBeLessThan(3);
  });
});

describe("withRoomLock: observação, limite de admissão e limpeza (P3-23-09)", () => {
  let undo: (() => void) | null = null;
  afterEach(() => { undo?.(); undo = null; vi.useRealTimers(); });

  it("mostra a profundidade, a operação em andamento (rótulo e há quanto tempo), a espera e a duração", async () => {
    const gate = manual();
    const a = withRoomLock("OBS", async () => { await gate.done; }, { label: "play_card" });
    const b = withRoomLock("OBS", async () => undefined, { label: "call_truco" });
    await tick();
    const during = roomLockStats("OBS")!;
    expect(during.depth).toBe(2);
    expect(during.waiting).toBe(1);
    expect(during.running?.label).toBe("play_card");
    expect(during.running!.forMs).toBeGreaterThanOrEqual(0);
    expect(roomLockMetrics().rooms.find(room => room.code === "OBS")?.depth).toBe(2);
    await new Promise(resolve => setTimeout(resolve, 30));
    gate.finish();
    await Promise.all([a, b]);
    // A operação que esperou registra a espera; a que segurou, a duração.
    expect(roomLockMetrics().totals.maxWaitMs).toBeGreaterThanOrEqual(25);
    expect(roomLockMetrics().totals.maxDurationMs).toBeGreaterThanOrEqual(25);
    await tick();
    // Fila vazia: nada da sala fica na memória.
    expect(roomLockStats("OBS")).toBeNull();
    expect(roomLockPending("OBS")).toBe(false);
    expect(roomLockSummary().rooms).toBe(roomLockMetrics().rooms.length);
  });

  it("fila cheia: a ação do jogador é recusada na hora e nunca roda; a operação interna entra; outra sala não sente", async () => {
    const warnings: string[] = [];
    undo = configureRoomLockForTests({ maxQueue: 3, warn: message => warnings.push(message) });
    const gate = manual();
    const ran: string[] = [];
    const held = withRoomLock("CHEIA", async () => { await gate.done; ran.push("segura"); }, { label: "play_card", essential: false });
    const queued = [1, 2].map(n => withRoomLock("CHEIA", async () => { ran.push(`fila-${n}`); }, { label: "call_truco", essential: false }));
    const refused = withRoomLock("CHEIA", async () => { ran.push("recusada"); }, { label: "call_envido", essential: false });
    await expect(refused).rejects.toBeInstanceOf(RoomBusyError);
    await expect(refused).rejects.toThrow(/fila cheia \(3 operações\); "call_envido" recusada/);
    // Operação interna (tempo esgotado, próxima mão, fim): essencial, entra mesmo com a fila cheia.
    const internal = withRoomLock("CHEIA", async () => { ran.push("interna"); }, { label: "turn_timeout" });
    expect(roomLockStats("CHEIA")!.depth).toBe(4);
    expect(roomLockStats("CHEIA")!.rejected).toBe(1);
    // Outra sala não espera nem é recusada.
    expect(await withRoomLock("OUTRA", async () => "livre", { essential: false })).toBe("livre");
    gate.finish();
    await Promise.all([held, ...queued, internal]);
    expect(ran).toEqual(["segura", "fila-1", "fila-2", "interna"]);
    expect(warnings.some(message => message.includes("CHEIA") && message.includes("call_envido"))).toBe(true);
    await tick();
    expect(roomLockPending("CHEIA")).toBe(false);
  });

  it("operação lenta é avisada no log, mas a trava NÃO é solta antes de ela terminar", async () => {
    const warnings: string[] = [];
    undo = configureRoomLockForTests({ slowMs: 20, warn: message => warnings.push(message) });
    const gate = manual();
    const log: string[] = [];
    const slow = withRoomLock("LENTA", async () => { log.push("lenta:início"); await gate.done; log.push("lenta:fim"); }, { label: "next_hand" });
    const next = withRoomLock("LENTA", async () => { log.push("seguinte"); }, { label: "play_card" });
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/sala LENTA: "next_hand" segura a sala há mais de 20 ms \(1 esperando\)/);
    expect(log).toEqual(["lenta:início"]);
    expect(roomLockStats("LENTA")!.running?.label).toBe("next_hand");
    gate.finish();
    await Promise.all([slow, next]);
    expect(log).toEqual(["lenta:início", "lenta:fim", "seguinte"]);
  });

  it("depois de um erro a sala é liberada, a falha é contada e o aviso de lentidão é cancelado", async () => {
    const warnings: string[] = [];
    undo = configureRoomLockForTests({ slowMs: 20, warn: message => warnings.push(message) });
    const before = roomLockMetrics().totals.failed;
    await expect(withRoomLock("ERRO", async () => { throw new Error("falhou"); }, { label: "play_card" })).rejects.toThrow("falhou");
    expect(await withRoomLock("ERRO", async () => "depois")).toBe("depois");
    expect(roomLockMetrics().totals.failed).toBe(before + 1);
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(warnings).toHaveLength(0);
    expect(roomLockPending("ERRO")).toBe(false);
  });

  it("muitas salas: cada uma limpa a própria fila e nenhuma fica na memória", async () => {
    const codes = Array.from({ length: 50 }, (_, n) => `MUITAS-${n}`);
    await Promise.all(codes.flatMap(code => [1, 2, 3].map(() => withRoomLock(code, async () => { await tick(); }))));
    await tick();
    expect(codes.filter(code => roomLockPending(code))).toEqual([]);
  });
});
