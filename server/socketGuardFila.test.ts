/**
 * P2-002 (auditoria geral de 2026-12-07, main 9a209da): cada evento do socket espera a conferência da sessão
 * (uma consulta ao banco) numa fila por socket, ANTES das proteções por sala e por jogador. A fila não tinha
 * limite: com o banco lento, um cliente que dispara eventos acumulava promessas sem fim na memória do servidor,
 * e nenhum desses eventos recebia resposta.
 *
 * Agora a fila de um socket guarda no máximo MAX_PENDING_SESSION_CHECKS eventos; o que passa disso é recusado
 * na hora com o código `too_many_pending` (pelo callback ou por `request_error`), sem entrar na fila.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as guard from "./socketGuard";

const flush = () => new Promise(resolve => setTimeout(resolve, 0));
const LIMIT = (guard as { MAX_PENDING_SESSION_CHECKS?: number }).MAX_PENDING_SESSION_CHECKS ?? 64;

function slowDbSocket() {
  const handlers = new Map<string, (...args: any[]) => unknown>();
  let release: () => void = () => undefined;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const checks = { started: 0 };
  const socket = {
    on: (event: string, handler: (...args: any[]) => unknown) => { handlers.set(event, handler); return socket; },
    emit: vi.fn(),
  };
  guard.guardSocketHandlers(socket as any, {
    // Banco lento: a primeira conferência só termina quando o teste liberar.
    checkSession: async () => { checks.started += 1; await gate; return "current" as const; },
  });
  return { socket: socket as any, checks, release, fire: (event: string, ...args: unknown[]) => handlers.get(event)!(...args) };
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("P2-002: a fila de conferência de sessão de um socket tem limite", () => {
  it("com o banco lento, o excesso de eventos é recusado na hora, e o que entrou na fila roda depois", async () => {
    const s = slowDbSocket();
    const ran: number[] = [];
    s.socket.on("quick_chat", (data: { phraseId: number }) => { ran.push(data.phraseId); });
    const replies: unknown[] = [];
    const total = LIMIT + 500;
    for (let i = 0; i < total; i++) s.fire("quick_chat", { phraseId: i % 5 }, (value: unknown) => replies.push(value));
    await flush();
    // Os eventos acima do limite já têm resposta, sem esperar o banco.
    expect(replies.length).toBeGreaterThanOrEqual(total - LIMIT);
    expect(replies.every(r => (r as { code?: string }).code === "too_many_pending")).toBe(true);
    expect(ran).toHaveLength(0);
    // O banco volta: os eventos que estavam na fila rodam, na ordem, e nada mais.
    s.release();
    for (let i = 0; i < 20; i++) await flush();
    expect(ran).toHaveLength(LIMIT);
    expect(s.checks.started).toBe(LIMIT);
  });

  it("sem callback, a recusa chega como request_error", async () => {
    const s = slowDbSocket();
    s.socket.on("quick_chat", () => undefined);
    for (let i = 0; i < LIMIT + 3; i++) s.fire("quick_chat", { phraseId: 1 });
    await flush();
    const errors = s.socket.emit.mock.calls.filter((c: unknown[]) => c[0] === "request_error");
    expect(errors).toHaveLength(3);
    expect(errors[0][1]).toMatchObject({ event: "quick_chat", code: "too_many_pending" });
  });

  it("depois que a fila esvazia, o socket volta a ser atendido normalmente", async () => {
    const s = slowDbSocket();
    const ran: number[] = [];
    s.socket.on("quick_chat", (d: { phraseId: number }) => { ran.push(d.phraseId); });
    for (let i = 0; i < LIMIT + 10; i++) s.fire("quick_chat", { phraseId: 2 });
    s.release();
    for (let i = 0; i < 20; i++) await flush();
    const before = ran.length;
    s.fire("quick_chat", { phraseId: 4 });
    for (let i = 0; i < 5; i++) await flush();
    expect(ran.length).toBe(before + 1);
    expect(ran.at(-1)).toBe(4);
  });

  it("eventos isentos (auth, disconnect) não contam nem são recusados", async () => {
    const s = slowDbSocket();
    const auths: number[] = [];
    s.socket.on("quick_chat", () => undefined);
    s.socket.on("auth", (d: { userId: number }) => { auths.push(d.userId); });
    for (let i = 0; i < LIMIT + 5; i++) s.fire("quick_chat", { phraseId: 1 });
    s.fire("auth", { userId: 9 });
    await flush();
    expect(auths).toEqual([9]);
  });
});
