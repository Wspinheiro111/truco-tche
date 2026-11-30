import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { localPixStatus, pixMismatch, type RemotePixPayment } from "./db";
import { canonicalPaymentId, createMercadoPagoWebhookHandler } from "./pixWebhook";

// API do Mercado Pago simulada: estes testes não são homologação com o Mercado Pago.

const SECRET = "segredo-de-teste";

function signedRequest(dataId: string, body: unknown = { type: "payment", data: { id: dataId } }, secret = SECRET, query: Record<string, unknown> = {}) {
  const ts = "1700000000";
  const requestId = "req-1";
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
