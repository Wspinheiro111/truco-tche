import { afterEach, describe, expect, it, vi } from "vitest";
import { configureRoomLockForTests, RoomBusyError, roomLockMetrics, roomLockOwnerPending, roomLockPending, roomLockStats, roomLockSummary, setRoomLockObserver, withRoomLock } from "./roomLock";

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

  it("uma operação que lança de forma SÍNCRONA (sem promessa) também libera a sala, e a seguinte roda", async () => {
    const gate = manual();
    const a = withRoomLock("SALA-SYNC", async () => { await gate.done; return "a"; });
    const bad = withRoomLock("SALA-SYNC", () => { throw new Error("falhou sem promessa"); });
    const c = withRoomLock("SALA-SYNC", () => "c");
    expect(roomLockStats("SALA-SYNC")?.depth).toBe(3);
    gate.finish();
    expect(await a).toBe("a");
    await expect(bad).rejects.toThrow("falhou sem promessa");
    expect(await c).toBe("c");
    await Promise.resolve();
    await Promise.resolve();
    // Profundidade devolvida e fila limpa: nada ficou preso pela exceção.
    expect(roomLockStats("SALA-SYNC")).toBeNull();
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

describe("withRoomLock: operação que nunca termina e teto das internas (P3-23-21)", () => {
  let undo: (() => void) | null = null;
  afterEach(() => { undo?.(); undo = null; setRoomLockObserver({}); });

  it("operação travada: a sala é dada como travada e avisada UMA vez, a trava NÃO é solta, e ao terminar tudo roda uma vez, na ordem", async () => {
    undo = configureRoomLockForTests({ stuckMs: 30, slowMs: 10, warn: () => {} });
    const events: string[] = [];
    setRoomLockObserver({
      onStuck: (code, label, _forMs, waiting) => events.push(`travou:${code}:${label}:${waiting}`),
      onFree: (code, label) => events.push(`livre:${code}:${label}`),
    });
    const gate = manual();
    const ran: string[] = [];
    const stuck = withRoomLock("TRAVA", async () => { ran.push("travada:início"); await gate.done; ran.push("travada:fim"); }, { label: "play_card", essential: false });
    const waiting = [1, 2].map(n => withRoomLock("TRAVA", async () => { ran.push(`espera-${n}`); }, { label: "call_truco", essential: false }));
    // Dez vezes o tempo de aviso: nenhuma das que esperam roda, e o aviso saiu uma vez só.
    await new Promise(resolve => setTimeout(resolve, 320));
    expect(ran).toEqual(["travada:início"]);
    expect(events).toEqual(["travou:TRAVA:play_card:2"]);
    expect(roomLockStats("TRAVA")!.stuck).toBe(true);
    expect(roomLockSummary().stuck).toBe(1);
    expect(roomLockMetrics().totals.stuck).toBeGreaterThanOrEqual(1);
    gate.finish();
    await Promise.all([stuck, ...waiting]);
    expect(ran).toEqual(["travada:início", "travada:fim", "espera-1", "espera-2"]);
    expect(events).toEqual(["travou:TRAVA:play_card:2", "livre:TRAVA:play_card"]);
    await tick();
    expect(roomLockPending("TRAVA")).toBe(false);
    expect(roomLockSummary().stuck).toBe(0);
  });

  it("operação travada que termina com erro: o aviso de sala livre sai, a próxima roda uma vez e o erro só chega a quem a pediu", async () => {
    undo = configureRoomLockForTests({ stuckMs: 20, warn: () => {} });
    const events: string[] = [];
    setRoomLockObserver({ onStuck: code => events.push(`travou:${code}`), onFree: code => events.push(`livre:${code}`) });
    const gate = manual();
    const ran: string[] = [];
    const stuck = withRoomLock("TRAVAERRO", async () => { await gate.done; }, { label: "game_over" });
    const next = withRoomLock("TRAVAERRO", async () => { ran.push("seguinte"); }, { label: "play_card" });
    await new Promise(resolve => setTimeout(resolve, 80));
    gate.fail(new Error("o banco respondeu com erro"));
    await expect(stuck).rejects.toThrow("o banco respondeu com erro");
    await next;
    expect(ran).toEqual(["seguinte"]);
    expect(events).toEqual(["travou:TRAVAERRO", "livre:TRAVAERRO"]);
  });

  it("um observador que lança não solta a trava nem derruba a operação", async () => {
    undo = configureRoomLockForTests({ stuckMs: 15, warn: () => {} });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    setRoomLockObserver({ onStuck: () => { throw new Error("observador quebrado"); }, onFree: () => { throw new Error("observador quebrado"); } });
    const gate = manual();
    const op = withRoomLock("OBSQUEBRA", async () => { await gate.done; return "ok"; }, { label: "next_hand" });
    await new Promise(resolve => setTimeout(resolve, 60));
    gate.finish();
    expect(await op).toBe("ok");
    errors.mockRestore();
  });

  it("operação rápida: nada de travada, nenhum aviso", async () => {
    undo = configureRoomLockForTests({ stuckMs: 40, warn: () => {} });
    const events: string[] = [];
    setRoomLockObserver({ onStuck: code => events.push(`travou:${code}`), onFree: code => events.push(`livre:${code}`) });
    await withRoomLock("RAPIDA", async () => { await tick(); });
    await new Promise(resolve => setTimeout(resolve, 80));
    expect(events).toEqual([]);
  });

  it("teto das internas: além dele a operação é recusada sem rodar; a ação de jogador continua recusada pelo limite dela; outra sala não sente", async () => {
    undo = configureRoomLockForTests({ maxQueue: 2, maxInternal: 4, warn: () => {} });
    const gate = manual();
    const ran: string[] = [];
    const held = withRoomLock("TETO", async () => { await gate.done; ran.push("segura"); }, { label: "game_over" });
    const internals = [1, 2, 3].map(n => withRoomLock("TETO", async () => { ran.push(`interna-${n}`); }, { label: "turn_timeout" }));
    expect(roomLockStats("TETO")!.depth).toBe(4);
    const refusedInternal = withRoomLock("TETO", async () => { ran.push("interna-recusada"); }, { label: "next_hand" });
    await expect(refusedInternal).rejects.toBeInstanceOf(RoomBusyError);
    await expect(refusedInternal).rejects.toThrow(/teto de operações internas|fila cheia \(4 operações\); "next_hand" recusada/);
    const refusedPlayer = withRoomLock("TETO", async () => { ran.push("jogada-recusada"); }, { label: "play_card", essential: false });
    await expect(refusedPlayer).rejects.toBeInstanceOf(RoomBusyError);
    expect(roomLockStats("TETO")!.depth).toBe(4);
    expect(roomLockMetrics().totals.rejectedInternal).toBeGreaterThanOrEqual(1);
    expect(await withRoomLock("OUTRATETO", async () => "livre")).toBe("livre");
    gate.finish();
    await Promise.all([held, ...internals]);
    expect(ran).toEqual(["segura", "interna-1", "interna-2", "interna-3"]);
    await tick();
    expect(roomLockPending("TETO")).toBe(false);
  });
});

describe("withRoomLock: cota por usuário autenticado, não só por sala (P2-23-26)", () => {
  let undo: (() => void) | null = null;
  afterEach(() => { undo?.(); undo = null; setRoomLockObserver({}); });
  const player = (code: string, owner: string | number, run: () => Promise<unknown> | unknown, extra: { lane?: "action" | "recovery"; label?: string } = {}) =>
    withRoomLock(code, async () => { await run(); }, { label: extra.label ?? "play_card", essential: false, owner, lane: extra.lane });

  it("o usuário que enche a própria cota é recusado com scope \"user\", e a fila da sala continua aberta para os outros", async () => {
    undo = configureRoomLockForTests({ maxQueue: 32, ownerActions: 3, ownerRecoveries: 2, warn: () => {} });
    const gate = manual();
    const ran: string[] = [];
    const first = player("COTA", "ana", async () => { await gate.done; ran.push("ana-1"); });
    const second = player("COTA", "ana", () => { ran.push("ana-2"); });
    const third = player("COTA", "ana", () => { ran.push("ana-3"); });
    expect(roomLockOwnerPending("COTA", "ana")).toEqual({ action: 3, recovery: 0 });
    const refused = player("COTA", "ana", () => { ran.push("ana-4-nao-pode-rodar"); });
    await expect(refused).rejects.toBeInstanceOf(RoomBusyError);
    await expect(refused).rejects.toMatchObject({ scope: "user", code: "COTA" });
    // Outro usuário na mesma sala entra normalmente: a cota é dele, não da sala.
    const other = player("COTA", "bia", () => { ran.push("bia-1"); });
    expect(roomLockOwnerPending("COTA", "bia")).toEqual({ action: 1, recovery: 0 });
    gate.finish();
    await Promise.all([first, second, third, other]);
    expect(ran).toEqual(["ana-1", "ana-2", "ana-3", "bia-1"]);
    expect(roomLockMetrics().totals.rejectedOwner).toBeGreaterThanOrEqual(1);
    await tick();
    expect(roomLockPending("COTA")).toBe(false);
    expect(roomLockOwnerPending("COTA", "ana")).toEqual({ action: 0, recovery: 0 });
  });

  it("a cota é por usuário, não por conexão: o mesmo dono vale para qualquer socket; a recusa por sala continua com scope \"room\"", async () => {
    undo = configureRoomLockForTests({ maxQueue: 3, ownerActions: 2, ownerRecoveries: 1, warn: () => {} });
    const gate = manual();
    const held = [player("MULTI", 7, () => gate.done), player("MULTI", 7, () => undefined)];
    const refusedUser = player("MULTI", 7, () => undefined);
    await expect(refusedUser).rejects.toMatchObject({ scope: "user" });
    // Outro usuário ocupa a última vaga da sala; o seguinte esbarra na fila cheia (scope "room").
    const third = player("MULTI", 8, () => undefined);
    const refusedRoom = player("MULTI", 9, () => undefined);
    await expect(refusedRoom).rejects.toMatchObject({ scope: "room" });
    gate.finish();
    await Promise.all([...held, third]);
  });

  it("a cota volta quando a operação termina bem, com erro ou lançando de forma síncrona (nada fica preso)", async () => {
    undo = configureRoomLockForTests({ ownerActions: 1, warn: () => {} });
    const gate = manual();
    const holder = withRoomLock("LIBERA", async () => { await gate.done; }, { label: "game_over" });
    const ok = player("LIBERA", "ana", () => "ok");
    expect(roomLockOwnerPending("LIBERA", "ana").action).toBe(1);
    gate.finish();
    await Promise.all([holder, ok]);
    await tick();
    expect(roomLockOwnerPending("LIBERA", "ana")).toEqual({ action: 0, recovery: 0 });
    // com erro
    const failing = player("LIBERA", "ana", async () => { throw new Error("falhou"); });
    await expect(failing).rejects.toThrow("falhou");
    await tick();
    expect(roomLockOwnerPending("LIBERA", "ana").action).toBe(0);
    // síncrona
    const sync = withRoomLock("LIBERA", () => { throw new Error("sincrono"); }, { label: "play_card", essential: false, owner: "ana" });
    await expect(sync).rejects.toThrow("sincrono");
    await tick();
    expect(roomLockOwnerPending("LIBERA", "ana").action).toBe(0);
    // depois de tudo isso, ela ainda pode jogar de novo
    await expect(player("LIBERA", "ana", () => "de novo")).resolves.toBeUndefined();
  });

  it("a ação que retorna cedo (cancelada pela própria regra) também devolve a cota", async () => {
    undo = configureRoomLockForTests({ ownerActions: 2, warn: () => {} });
    const gate = manual();
    const holder = withRoomLock("CANCELA", async () => { await gate.done; }, { label: "turn_timeout" });
    const a = withRoomLock("CANCELA", async () => { if (true) return "cancelada: o estado mudou"; }, { label: "play_card", essential: false, owner: "ana" });
    const b = withRoomLock("CANCELA", async () => "cancelada", { label: "play_card", essential: false, owner: "ana" });
    expect(roomLockOwnerPending("CANCELA", "ana").action).toBe(2);
    gate.finish();
    await Promise.all([holder, a, b]);
    await tick();
    expect(roomLockOwnerPending("CANCELA", "ana")).toEqual({ action: 0, recovery: 0 });
  });

  it("as duas faixas são separadas: sincronizar não gasta a cota de jogadas, e a de recuperação tem o próprio limite", async () => {
    undo = configureRoomLockForTests({ ownerActions: 1, ownerRecoveries: 2, warn: () => {} });
    const gate = manual();
    const ran: string[] = [];
    const move = player("FAIXAS", "ana", async () => { await gate.done; ran.push("jogada"); });
    // A faixa de ações está cheia; a de recuperação ainda aceita 2.
    await expect(player("FAIXAS", "ana", () => undefined)).rejects.toMatchObject({ scope: "user" });
    const sync1 = player("FAIXAS", "ana", () => { ran.push("sync-1"); }, { lane: "recovery", label: "sync_game_state" });
    const sync2 = player("FAIXAS", "ana", () => { ran.push("sync-2"); }, { lane: "recovery", label: "reconnect_game" });
    expect(roomLockOwnerPending("FAIXAS", "ana")).toEqual({ action: 1, recovery: 2 });
    await expect(player("FAIXAS", "ana", () => undefined, { lane: "recovery", label: "sync_game_state" })).rejects.toMatchObject({ scope: "user" });
    gate.finish();
    await Promise.all([move, sync1, sync2]);
    expect(ran).toEqual(["jogada", "sync-1", "sync-2"]);
  });

  it("operação interna e essencial ignora a cota (e nunca é contada contra ninguém), mesmo com o dono na fila cheio", async () => {
    undo = configureRoomLockForTests({ ownerActions: 1, warn: () => {} });
    const gate = manual();
    const ran: string[] = [];
    const move = player("INTERNA", "ana", async () => { await gate.done; ran.push("jogada"); });
    // `owner` informado numa operação essencial (padrão) não conta nem é recusado.
    const timeout = withRoomLock("INTERNA", async () => { ran.push("timeout"); }, { label: "turn_timeout", owner: "ana" });
    const nextHand = withRoomLock("INTERNA", async () => { ran.push("proxima-mao"); }, { label: "next_hand" });
    expect(roomLockOwnerPending("INTERNA", "ana")).toEqual({ action: 1, recovery: 0 });
    await expect(player("INTERNA", "ana", () => undefined)).rejects.toMatchObject({ scope: "user" });
    gate.finish();
    await Promise.all([move, timeout, nextHand]);
    expect(ran).toEqual(["jogada", "timeout", "proxima-mao"]);
  });

  it("sem dono, vale só a fila da sala (compatível com quem ainda não informa o usuário)", async () => {
    undo = configureRoomLockForTests({ maxQueue: 4, ownerActions: 1, warn: () => {} });
    const gate = manual();
    const runs = [0, 1, 2].map(n => withRoomLock("SEMDONO", async () => { if (n === 0) await gate.done; }, { label: "play_card", essential: false }));
    expect(roomLockStats("SEMDONO")!.depth).toBe(3);
    gate.finish();
    await Promise.all(runs);
  });

  it("o observador de sala travada recebe o desfecho: \"ok\" quando a operação terminou, \"error\" quando lançou", async () => {
    undo = configureRoomLockForTests({ stuckMs: 30, warn: () => {} });
    const frees: string[] = [];
    setRoomLockObserver({ onFree: (code, label, _forMs, outcome) => frees.push(`${code}:${label}:${outcome}`) });
    await withRoomLock("DESFECHO-A", async () => { await new Promise(resolve => setTimeout(resolve, 80)); }, { label: "lenta-ok" });
    await expect(withRoomLock("DESFECHO-B", async () => { await new Promise(resolve => setTimeout(resolve, 80)); throw new Error("quebrou"); }, { label: "lenta-erro" })).rejects.toThrow("quebrou");
    expect(frees).toEqual(["DESFECHO-A:lenta-ok:ok", "DESFECHO-B:lenta-erro:error"]);
  });
});
