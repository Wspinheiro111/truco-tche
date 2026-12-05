import { describe, expect, it } from "vitest";
import { roomLockPending, withRoomLock } from "./roomLock";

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
