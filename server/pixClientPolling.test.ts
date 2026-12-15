// Lógica do cliente do Pix (client/public/game-runtime.js): carrega o trecho real do arquivo
// e roda com relógio falso, sem navegador. Cobre P2-071-07.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const src = readFileSync(resolve(__dirname, "../client/public/game-runtime.js"), "utf8");
const start = src.indexOf("let _pixPollRun = 0;");
const end = src.indexOf("function closePixModal()");
const endBlock = src.indexOf("\n}\n", end) + 3;
const chunk = src.slice(start, endBlock);

type Res = Record<string, unknown>;

function load(opts: { responses: Array<(paymentId: string) => Promise<Res>>; user?: () => { id: number } }) {
  const status = { innerHTML: "" };
  const toast = vi.fn();
  let call = 0;
  const trpcMutation = vi.fn(async (_p: string, input: { paymentId: string }) =>
    opts.responses[Math.min(call++, opts.responses.length - 1)](input.paymentId),
  );
  const body = `
    let _currentPixPayment = { paymentId: "A" }; let _pixPollInterval = null; let _pilasBalance = 0; let _shopTab = "x"; const AUTH = { user: null };
    ${chunk}
    return { pixStatusView, startPixPolling, stopPixPolling, closePixModal,
      setCurrent(v){ _currentPixPayment = v; }, get balance(){ return _pilasBalance; } };`;
  const api = new Function(
    "trpcMutation", "toast", "document", "window", "SFX", "setTimeout", "clearTimeout", "setInterval", "clearInterval", "renderPilasShop",
    body,
  )(
    trpcMutation,
    toast,
    { getElementById: (id: string) => (id === "pix-status" ? status : null), querySelectorAll: () => [] },
    { get localUser() { return (opts.user ?? (() => ({ id: 1 })))(); } },
    { unlock() {} },
    (fn: any, ms: number) => setTimeout(fn, ms),
    (t: any) => clearTimeout(t),
    (fn: any, ms: number) => setInterval(fn, ms),
    (t: any) => clearInterval(t),
    () => {},
  );
  return { api, status, toast, trpcMutation };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("pixStatusView", () => {
  const exp = { paymentId: "A", userId: 1, currentUserId: 1 };
  it("só creditedNow confirma; credited histórico (pós-estorno) não", () => {
    const { api } = load({ responses: [async () => ({})] });
    expect(api.pixStatusView({ paymentId: "A", credited: true, creditedNow: false, status: "refunded" }, exp).kind).toBe("refunded");
    expect(api.pixStatusView({ paymentId: "A", credited: true, creditedNow: true, status: "approved" }, exp).kind).toBe("credited");
    expect(api.pixStatusView({ paymentId: "A", credited: true, status: "approved" }, exp).kind).not.toBe("credited");
  });
  it("divergência tem precedência sobre recusado/cancelado", () => {
    const { api } = load({ responses: [async () => ({})] });
    expect(api.pixStatusView({ paymentId: "A", status: "rejected", needsReconciliation: true }, exp).kind).toBe("reconcile");
    expect(api.pixStatusView({ paymentId: "A", status: "cancelled", needsReconciliation: true }, exp).kind).toBe("reconcile");
  });
  it("ignora outro pagamento e outra conta", () => {
    const { api } = load({ responses: [async () => ({})] });
    expect(api.pixStatusView({ paymentId: "B", creditedNow: true }, exp).kind).toBe("ignore");
    expect(api.pixStatusView({ paymentId: "A", creditedNow: true }, { ...exp, currentUserId: 2 }).kind).toBe("ignore");
  });
});

describe("startPixPolling", () => {
  it("o aviso de divergência aparece já na primeira checagem de 5 s", async () => {
    const { api, status } = load({ responses: [async () => ({ paymentId: "A", status: "approved", needsReconciliation: true })] });
    api.startPixPolling("A");
    await vi.advanceTimersByTimeAsync(5000);
    expect(status.innerHTML).toContain("ainda não foram creditadas");
  });
  it("fechar o modal cancela a checagem inicial", async () => {
    const { api, trpcMutation } = load({ responses: [async () => ({ paymentId: "A", creditedNow: true })] });
    api.startPixPolling("A");
    api.closePixModal();
    await vi.advanceTimersByTimeAsync(60000);
    expect(trpcMutation).not.toHaveBeenCalled();
  });
  it("resposta atrasada da compra A é descartada quando a compra B já começou", async () => {
    let release!: (r: Res) => void;
    const slowA = () => new Promise<Res>((r) => { release = r; });
    const { api, status } = load({ responses: [slowA, async () => ({ paymentId: "B", status: "pending" })] });
    api.startPixPolling("A");
    await vi.advanceTimersByTimeAsync(5000);
    api.closePixModal();
    api.setCurrent({ paymentId: "B" });
    api.startPixPolling("B");
    release({ paymentId: "A", creditedNow: true, balance: 999 });
    await vi.advanceTimersByTimeAsync(0);
    expect(status.innerHTML).toBe("");
    expect(api.balance).not.toBe(999);
  });
  it("resposta de outra conta (troca durante a consulta) é descartada", async () => {
    let uid = 1;
    let release!: (r: Res) => void;
    const { api, status } = load({ user: () => ({ id: uid }), responses: [() => new Promise<Res>((r) => { release = r; })] });
    api.startPixPolling("A");
    await vi.advanceTimersByTimeAsync(5000);
    uid = 2;
    release({ paymentId: "A", creditedNow: true, balance: 50 });
    await vi.advanceTimersByTimeAsync(0);
    expect(status.innerHTML).toBe("");
  });
  it("creditado: mostra confirmação e atualiza o saldo", async () => {
    const { api, status, toast } = load({ responses: [async () => ({ paymentId: "A", creditedNow: true, balance: 77 })] });
    api.startPixPolling("A");
    await vi.advanceTimersByTimeAsync(5000);
    expect(status.innerHTML).toContain("confirmado");
    expect(api.balance).toBe(77);
    expect(toast).toHaveBeenCalled();
  });

  it("duas consultas da mesma rodada não se sobrepõem: a segunda espera a primeira", async () => {
    let release!: (r: Res) => void;
    const { api, trpcMutation, status } = load({ responses: [() => new Promise<Res>((r) => { release = r; })] });
    api.startPixPolling("A");
    await vi.advanceTimersByTimeAsync(5000); // 1ª consulta em voo
    await vi.advanceTimersByTimeAsync(30000); // o intervalo dispara, mas a 1ª ainda não voltou
    expect(trpcMutation).toHaveBeenCalledTimes(1);
    release({ paymentId: "A", creditedNow: true, balance: 10 });
    await vi.advanceTimersByTimeAsync(0);
    expect(status.innerHTML).toContain("confirmado");
  });

  it("resposta pendente depois de a rodada terminar é descartada", async () => {
    let release!: (r: Res) => void;
    const { api, status } = load({ responses: [() => new Promise<Res>((r) => { release = r; })] });
    api.startPixPolling("A");
    await vi.advanceTimersByTimeAsync(5000);
    api.stopPixPolling(); // a rodada terminou por outro caminho
    release({ paymentId: "A", creditedNow: true, balance: 99 });
    await vi.advanceTimersByTimeAsync(0);
    expect(status.innerHTML).toBe("");
    expect(api.balance).not.toBe(99);
  });

  it("logout durante a consulta: a resposta é descartada e a rodada para", async () => {
    let user: { id: number } | undefined = { id: 1 };
    let release!: (r: Res) => void;
    const { api, status, trpcMutation } = load({ user: () => user as any, responses: [() => new Promise<Res>((r) => { release = r; })] });
    api.startPixPolling("A");
    await vi.advanceTimersByTimeAsync(5000);
    user = undefined; // saiu da conta
    release({ paymentId: "A", creditedNow: true, balance: 5 });
    await vi.advanceTimersByTimeAsync(0);
    expect(status.innerHTML).toBe("");
    await vi.advanceTimersByTimeAsync(120000);
    expect(trpcMutation).toHaveBeenCalledTimes(1); // parou de consultar
  });

  it("pixStatusView: sem identidade atual (logout) a resposta é ignorada", () => {
    const { api } = load({ responses: [async () => ({})] });
    expect(api.pixStatusView({ paymentId: "A", creditedNow: true }, { paymentId: "A", userId: 1, currentUserId: undefined }).kind).toBe("ignore");
  });
});
