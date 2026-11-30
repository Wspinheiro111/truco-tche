import { createServer, type IncomingMessage, type Server } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// Servidor local no lugar da API do Mercado Pago: não é homologação. Prova que a
// consulta feita pelo SDK é cancelada de verdade quando o prazo vence.

const require = createRequire(import.meta.url);
const sdkConfig = require("mercadopago/dist/utils/config").AppConfig as { BASE_URL: string };
const originalBaseUrl = sdkConfig.BASE_URL;

let server: Server;
const requests: { url: string; closedAt: number | null }[] = [];
let respond: "hang" | "ok" = "hang";

beforeAll(async () => {
  server = createServer((req: IncomingMessage, res) => {
    const entry = { url: req.url ?? "", closedAt: null as number | null };
    requests.push(entry);
    res.on("close", () => { entry.closedAt = Date.now(); });
    if (respond === "ok") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: 123, status: "approved", transaction_amount: 10, currency_id: "BRL" }));
    }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  sdkConfig.BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.MERCADO_PAGO_ACCESS_TOKEN = "TEST-token-local";
  vi.resetModules();
});

afterAll(async () => {
  sdkConfig.BASE_URL = originalBaseUrl;
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
});

describe("consulta ao Mercado Pago com prazo", () => {
  it("cancela a requisição HTTP quando o sinal dispara, sem nova tentativa", async () => {
    respond = "hang";
    requests.length = 0;
    const { getPaymentStatus } = await import("./mercadopago");
    const controller = new AbortController();
    const started = Date.now();
    const pending = getPaymentStatus("123", { signal: controller.signal, timeoutMs: 5_000 });
    setTimeout(() => controller.abort(), 100);
    await expect(pending).rejects.toBeDefined();
    const failedAfter = Date.now() - started;
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(failedAfter).toBeLessThan(2_000);
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe("/v1/payments/123");
    expect(requests[0].closedAt).not.toBeNull();
    expect(requests[0].closedAt! - started).toBeLessThan(2_000);
    // Uma tentativa só, mesmo depois do cancelamento.
    await new Promise(resolve => setTimeout(resolve, 2_500));
    expect(requests).toHaveLength(1);
  });

  it("o sinal de uma consulta não contamina as seguintes", async () => {
    const { getPaymentStatus } = await import("./mercadopago");
    const controller = new AbortController();
    controller.abort();
    await expect(getPaymentStatus("123", { signal: controller.signal, timeoutMs: 1_000 })).rejects.toBeDefined();
    respond = "ok";
    await expect(getPaymentStatus("123", { signal: new AbortController().signal, timeoutMs: 1_000 })).resolves.toMatchObject({ id: "123", status: "approved" });
  });
});
