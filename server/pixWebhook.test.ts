import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { localPixStatus, pixMismatch, type RemotePixPayment } from "./db";
import { canonicalPaymentId, createMercadoPagoWebhookHandler, ProcessedNotifications } from "./pixWebhook";

// API do Mercado Pago simulada: estes testes não são homologação com o Mercado Pago.

const SECRET = "segredo-de-teste";

// O `ts` da assinatura é o horário atual em milissegundos (formato do Mercado Pago); a
// política de validade da assinatura (P3-017) recusa assinaturas antigas ou do futuro.
function signedRequest(dataId: string, body: unknown = { type: "payment", data: { id: dataId } }, secret = SECRET, query: Record<string, unknown> = {}, options: { ts?: string; requestId?: string } = {}) {
  const ts = options.ts ?? String(Date.now());
  const requestId = options.requestId ?? "req-1";
  const v1 = createHmac("sha256", secret).update(`id:${dataId};request-id:${requestId};ts:${ts};`).digest("hex");
  return { query, body, headers: { "x-signature": `ts=${ts},v1=${v1}`, "x-request-id": requestId } } as any;
}

function response() {
  const res: any = { statusCode: 0 };
  res.sendStatus = vi.fn((code: number) => { res.statusCode = code; return res; });
  return res;
}

const approved: RemotePixPayment = { id: "123", status: "approved", amount: 10, currency: "BRL" };

describe("localPixStatus", () => {
  it("mapeia os status do Mercado Pago", () => {
    expect(localPixStatus("approved")).toBe("approved");
    expect(localPixStatus("rejected")).toBe("rejected");
    expect(localPixStatus("cancelled")).toBe("cancelled");
    expect(localPixStatus("refunded")).toBe("refunded");
    expect(localPixStatus("charged_back")).toBe("refunded");
    for (const status of ["pending", "in_process", "in_mediation", "authorized", "qualquer"]) {
      expect(localPixStatus(status)).toBe("pending");
    }
  });
});

describe("pixMismatch", () => {
  const local = { mpPaymentId: "123", amountCents: 1000 };
  it("aceita o pagamento que confere", () => {
    expect(pixMismatch(local, approved)).toBeNull();
    expect(pixMismatch({ mpPaymentId: "123", amountCents: 1990 }, { ...approved, amount: 19.9 })).toBeNull();
  });
  it("recusa identificador, moeda e valor diferentes ou ausentes", () => {
    expect(pixMismatch(local, { ...approved, id: "999" })).toMatch(/identificador/);
    expect(pixMismatch(local, { ...approved, currency: "USD" })).toMatch(/moeda/);
    expect(pixMismatch(local, { ...approved, currency: null })).toMatch(/moeda/);
    expect(pixMismatch(local, { ...approved, amount: null })).toMatch(/valor ausente/);
    expect(pixMismatch(local, { ...approved, amount: Number.NaN })).toMatch(/valor ausente/);
    expect(pixMismatch(local, { ...approved, amount: 9.99 })).toMatch(/valor/);
  });
});

describe("webhook do Mercado Pago", () => {
  const env = { ...process.env };
  beforeEach(() => {
    process.env.MERCADO_PAGO_WEBHOOK_SECRET = SECRET;
    process.env.NODE_ENV = "test";
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    process.env = { ...env };
    vi.restoreAllMocks();
  });

  function handler(overrides: Partial<Parameters<typeof createMercadoPagoWebhookHandler>[0]> = {}) {
    const deps = {
      getPaymentStatus: vi.fn(async () => approved),
      updatePixPaymentStatus: vi.fn(async () => true),
      timeoutMs: 50,
      ...overrides,
    };
    return { deps, run: createMercadoPagoWebhookHandler(deps as any) };
  }

  it("consulta a API e grava o pagamento com assinatura válida", async () => {
    const { deps, run } = handler();
    const res = response();
    await run(signedRequest("123"), res);
    expect(res.statusCode).toBe(200);
    expect(deps.getPaymentStatus).toHaveBeenCalledWith("123", expect.objectContaining({ signal: expect.any(AbortSignal), timeoutMs: 50 }));
    expect(deps.updatePixPaymentStatus).toHaveBeenCalledWith(approved);
  });

  it("dois avisos idênticos simultâneos consultam o Mercado Pago uma vez só", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const { deps, run } = handler({
      getPaymentStatus: vi.fn(async () => { await gate; return approved; }),
      applyPixPaymentUpdate: vi.fn(async () => ({ outcome: "credited" as const, credited: true })),
      timeoutMs: 2000,
    } as any);
    const req = signedRequest("123");
    const a = response(); const b = response();
    const p1 = run(req, a); const p2 = run(req, b);
    await new Promise((r) => setTimeout(r, 5));
    release();
    await Promise.all([p1, p2]);
    expect(deps.getPaymentStatus).toHaveBeenCalledTimes(1);
    expect(a.statusCode).toBe(200); expect(b.statusCode).toBe(200);
  });

  it("só lembra aviso liquidado: pendente/desconhecido/divergente é processado de novo", async () => {
    for (const outcome of ["pending", "unknown-payment", "mismatch", "blocked-state"] as const) {
      const apply = vi.fn(async () => ({ outcome, credited: false }));
      const { deps, run } = handler({ applyPixPaymentUpdate: apply } as any);
      const req = signedRequest("123");
      await run(req, response()); await run(req, response());
      expect(apply, outcome).toHaveBeenCalledTimes(2);
      expect(deps.getPaymentStatus).toHaveBeenCalledTimes(2);
    }
    const apply = vi.fn(async () => ({ outcome: "credited" as const, credited: true }));
    const { run } = handler({ applyPixPaymentUpdate: apply } as any);
    const req = signedRequest("123");
    await run(req, response()); await run(req, response());
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it("responde 401 para assinatura inválida e não consulta a API", async () => {
    const { deps, run } = handler();
    const res = response();
    await run(signedRequest("123", undefined, "outro-segredo"), res);
    expect(res.statusCode).toBe(401);
    expect(deps.getPaymentStatus).not.toHaveBeenCalled();
  });

  it("responde 401 sem cabeçalho de assinatura", async () => {
    const { deps, run } = handler();
    const res = response();
    await run({ query: {}, body: { type: "payment", data: { id: "123" } }, headers: {} } as any, res);
    expect(res.statusCode).toBe(401);
    expect(deps.updatePixPaymentStatus).not.toHaveBeenCalled();
  });

  it("responde 503 em produção sem o segredo do webhook", async () => {
    delete process.env.MERCADO_PAGO_WEBHOOK_SECRET;
    process.env.NODE_ENV = "production";
    const { deps, run } = handler();
    const res = response();
    await run(signedRequest("123"), res);
    expect(res.statusCode).toBe(503);
    expect(deps.getPaymentStatus).not.toHaveBeenCalled();
  });

  it("responde 500 sem o token de acesso, para o Mercado Pago reenviar", async () => {
    const { deps, run } = handler({ getPaymentStatus: vi.fn(async () => { throw new Error("MERCADO_PAGO_ACCESS_TOKEN not configured"); }) });
    const res = response();
    await run(signedRequest("123"), res);
    expect(res.statusCode).toBe(500);
    expect(deps.updatePixPaymentStatus).not.toHaveBeenCalled();
  });

  it("responde 500 quando a API falha", async () => {
    const { deps, run } = handler({ getPaymentStatus: vi.fn(async () => { throw Object.assign(new Error("Bad Gateway"), { status: 502 }); }) });
    const res = response();
    await run(signedRequest("123"), res);
    expect(res.statusCode).toBe(500);
    expect(deps.updatePixPaymentStatus).not.toHaveBeenCalled();
  });

  it("responde 500 quando a API não responde a tempo e cancela a consulta", async () => {
    let signal: AbortSignal | undefined;
    let resolveLate: (value: RemotePixPayment) => void = () => {};
    const { deps, run } = handler({ getPaymentStatus: vi.fn((_id: string, options: { signal: AbortSignal }) => {
      signal = options.signal;
      return new Promise<RemotePixPayment>(resolve => { resolveLate = resolve; });
    }) });
    const res = response();
    await run(signedRequest("123"), res);
    expect(res.statusCode).toBe(500);
    expect(signal?.aborted).toBe(true);
    // A resposta que chega depois do prazo não tem efeito.
    resolveLate(approved);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(deps.updatePixPaymentStatus).not.toHaveBeenCalled();
  });

  it("não cancela a consulta que responde dentro do prazo", async () => {
    let signal: AbortSignal | undefined;
    const { run } = handler({ getPaymentStatus: vi.fn(async (_id: string, options: { signal: AbortSignal }) => { signal = options.signal; return approved; }) });
    const res = response();
    await run(signedRequest("123"), res);
    await new Promise(resolve => setTimeout(resolve, 80));
    expect(res.statusCode).toBe(200);
    expect(signal?.aborted).toBe(false);
  });

  it("usa o identificador da URL, que é o assinado, quando o corpo não traz outro", async () => {
    const { deps, run } = handler();
    const res = response();
    await run(signedRequest("123", { type: "payment" }, SECRET, { "data.id": "123" }), res);
    expect(res.statusCode).toBe(200);
    expect(deps.getPaymentStatus).toHaveBeenCalledWith("123", expect.anything());
  });

  it("recusa URL e corpo com identificadores diferentes, sem consultar nem gravar", async () => {
    for (const signedId of ["123", "999"]) {
      const { deps, run } = handler();
      const res = response();
      await run(signedRequest(signedId, { type: "payment", data: { id: "999" } }, SECRET, { "data.id": "123" }), res);
      expect(res.statusCode).toBe(401);
      expect(deps.getPaymentStatus).not.toHaveBeenCalled();
      expect(deps.updatePixPaymentStatus).not.toHaveBeenCalled();
    }
  });

  it("sem segredo fora de produção, ainda recusa identificadores divergentes ou inválidos", async () => {
    delete process.env.MERCADO_PAGO_WEBHOOK_SECRET;
    for (const req of [
      { query: { "data.id": "123" }, body: { type: "payment", data: { id: "999" } }, headers: {} },
      { query: {}, body: { type: "payment", data: { id: "../users/1" } }, headers: {} },
      { query: {}, body: { type: "payment", data: { id: { nested: true } } }, headers: {} },
      { query: {}, body: { type: "payment" }, headers: {} },
    ]) {
      const { deps, run } = handler();
      const res = response();
      await run(req as any, res);
      expect(res.statusCode).toBe(400);
      expect(deps.getPaymentStatus).not.toHaveBeenCalled();
      expect(deps.updatePixPaymentStatus).not.toHaveBeenCalled();
    }
  });

  it("responde 500 e não grava quando a API devolve outro pagamento", async () => {
    const { deps, run } = handler({ getPaymentStatus: vi.fn(async () => ({ ...approved, id: "124" })) });
    const res = response();
    await run(signedRequest("123"), res);
    expect(res.statusCode).toBe(500);
    expect(deps.updatePixPaymentStatus).not.toHaveBeenCalled();
  });

  it("responde 500 para resposta inválida da API", async () => {
    for (const invalid of [null, {}, { id: "123" }, { status: "approved" }, { id: "", status: "approved" }]) {
      const { deps, run } = handler({ getPaymentStatus: vi.fn(async () => invalid as any) });
      const res = response();
      await run(signedRequest("123"), res);
      expect(res.statusCode).toBe(500);
      expect(deps.updatePixPaymentStatus).not.toHaveBeenCalled();
    }
  });

  it("responde 500 quando o banco falha, para o aviso voltar", async () => {
    const { run } = handler({ updatePixPaymentStatus: vi.fn(async () => { throw new Error("deadlock"); }) });
    const res = response();
    await run(signedRequest("123"), res);
    expect(res.statusCode).toBe(500);
  });

  it("ignora avisos que não são de pagamento", async () => {
    const { deps, run } = handler();
    const res = response();
    await run(signedRequest("123", { type: "merchant_order", data: { id: "123" } }), res);
    expect(res.statusCode).toBe(200);
    expect(deps.getPaymentStatus).not.toHaveBeenCalled();
  });

  it("repassa valor e moeda divergentes para a conferência, sem creditar aqui", async () => {
    const divergent = { ...approved, amount: 1, currency: "USD" };
    const { deps, run } = handler({ getPaymentStatus: vi.fn(async () => divergent), updatePixPaymentStatus: vi.fn(async () => false) });
    const res = response();
    await run(signedRequest("123"), res);
    expect(res.statusCode).toBe(200);
    expect(deps.updatePixPaymentStatus).toHaveBeenCalledWith(divergent);
  });
});

describe("webhook do Mercado Pago: validade da assinatura e repetição (P3-017)", () => {
  const env = { ...process.env };
  beforeEach(() => { process.env.MERCADO_PAGO_WEBHOOK_SECRET = SECRET; });
  afterEach(() => { process.env = { ...env }; });
  const DAY = 24 * 60 * 60 * 1000;

  function handler(overrides: Record<string, unknown> = {}) {
    const deps = {
      getPaymentStatus: vi.fn(async () => approved),
      updatePixPaymentStatus: vi.fn(async () => true),
      timeoutMs: 50,
      ...overrides,
    };
    return { deps, run: createMercadoPagoWebhookHandler(deps as any) };
  }

  it("recusa assinatura correta mas velha demais, sem consultar a API", async () => {
    const { deps, run } = handler();
    const res = response();
    await run(signedRequest("123", undefined, SECRET, {}, { ts: String(Date.now() - 16 * DAY) }), res);
    expect(res.statusCode).toBe(401);
    expect(deps.getPaymentStatus).not.toHaveBeenCalled();
  });

  it("recusa assinatura do futuro, e o ts em segundos antigo também", async () => {
    for (const ts of [String(Date.now() + 60 * 60_000), "1700000000"]) {
      const { deps, run } = handler();
      const res = response();
      await run(signedRequest("123", undefined, SECRET, {}, { ts }), res);
      expect(res.statusCode).toBe(401);
      expect(deps.getPaymentStatus).not.toHaveBeenCalled();
    }
  });

  it("aceita o reenvio mais tardio da política do Mercado Pago (cerca de 14 dias)", async () => {
    const { deps, run } = handler();
    const res = response();
    await run(signedRequest("123", undefined, SECRET, {}, { ts: String(Date.now() - 14.4 * DAY) }), res);
    expect(res.statusCode).toBe(200);
    expect(deps.updatePixPaymentStatus).toHaveBeenCalled();
  });

  it("aceita ts em segundos recente e respeita a janela configurada", async () => {
    const { deps, run } = handler({ maxAgeMs: 60_000 });
    const ok = response();
    await run(signedRequest("123", undefined, SECRET, {}, { ts: String(Math.floor(Date.now() / 1000)) }), ok);
    expect(ok.statusCode).toBe(200);
    const old = response();
    await run(signedRequest("124", undefined, SECRET, {}, { ts: String(Date.now() - 5 * 60_000) }), old);
    expect(old.statusCode).toBe(401);
    expect(deps.getPaymentStatus).toHaveBeenCalledTimes(1);
  });

  it("o mesmo aviso repetido não consulta o Mercado Pago de novo", async () => {
    const { deps, run } = handler();
    const request = signedRequest("123");
    const first = response();
    const second = response();
    await run(request, first);
    await run(request, second);
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(deps.getPaymentStatus).toHaveBeenCalledTimes(1);
    expect(deps.updatePixPaymentStatus).toHaveBeenCalledTimes(1);
  });

  it("aviso novo do mesmo pagamento (outro request-id) é processado, como o estorno", async () => {
    const { deps, run } = handler();
    await run(signedRequest("123", undefined, SECRET, {}, { requestId: "req-A" }), response());
    await run(signedRequest("123", undefined, SECRET, {}, { requestId: "req-B" }), response());
    expect(deps.getPaymentStatus).toHaveBeenCalledTimes(2);
  });

  it("aviso que falhou volta a ser processado quando reenviado", async () => {
    const update = vi.fn().mockRejectedValueOnce(new Error("deadlock")).mockResolvedValue(true);
    const { deps, run } = handler({ updatePixPaymentStatus: update });
    const request = signedRequest("123");
    const first = response();
    const second = response();
    await run(request, first);
    await run(request, second);
    expect(first.statusCode).toBe(500);
    expect(second.statusCode).toBe(200);
    expect(deps.getPaymentStatus).toHaveBeenCalledTimes(2);
  });

  it("a memória de avisos vence pelo prazo e é limitada", () => {
    const seen = new ProcessedNotifications(1000, 3);
    seen.add("a", 0);
    expect(seen.has("a", 500)).toBe(true);
    expect(seen.has("a", 1001)).toBe(false);
    for (const k of ["b", "c", "d", "e"]) seen.add(k, 0);
    expect(["b", "c", "d", "e"].filter(k => seen.has(k, 1))).toEqual(["c", "d", "e"]);
  });
});

describe("canonicalPaymentId", () => {
  it("aceita URL, corpo ou os dois iguais", () => {
    expect(canonicalPaymentId({ "data.id": "123" }, {})).toEqual({ id: "123" });
    expect(canonicalPaymentId({}, { data: { id: 123 } })).toEqual({ id: "123" });
    expect(canonicalPaymentId({ "data.id": "123" }, { data: { id: 123 } })).toEqual({ id: "123" });
  });
  it("recusa divergência, ausência, tipo e formato inválidos", () => {
    expect(canonicalPaymentId({ "data.id": "123" }, { data: { id: "124" } })).toHaveProperty("error");
    expect(canonicalPaymentId({}, {})).toHaveProperty("error");
    expect(canonicalPaymentId({ "data.id": ["1", "2"] }, {})).toHaveProperty("error");
    expect(canonicalPaymentId({}, { data: { id: "1/../2" } })).toHaveProperty("error");
    expect(canonicalPaymentId({}, { data: { id: "x".repeat(65) } })).toHaveProperty("error");
  });
});
