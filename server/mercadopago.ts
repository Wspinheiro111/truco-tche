import { createHmac, timingSafeEqual } from "node:crypto";
import { MercadoPagoConfig, Payment } from "mercadopago";

const ACCESS_TOKEN = process.env.MERCADO_PAGO_ACCESS_TOKEN ?? "";

let _client: MercadoPagoConfig | null = null;

function getClient(): MercadoPagoConfig {
  if (!_client) {
    if (!ACCESS_TOKEN) {
      throw new Error("MERCADO_PAGO_ACCESS_TOKEN not configured");
    }
    _client = new MercadoPagoConfig({ accessToken: ACCESS_TOKEN });
  }
  return _client;
}

/**
 * Política de validade da assinatura do aviso. O Mercado Pago reenvia o aviso que não
 * recebeu 200 em até 8 tentativas, a última cerca de 14 dias depois da primeira (atrasos
 * de 0 min, 15 min, 30 min, 6 h, 48 h, 96 h, 96 h e 96 h), e a documentação não diz se o
 * reenvio mantém o `ts` original. Por isso o padrão é de 15 dias: assinatura mais velha
 * que isso não é aceita, e uma assinatura do futuro além de 10 minutos de relógio
 * dessincronizado também não. Ajustável por `MERCADO_PAGO_WEBHOOK_MAX_AGE_SECONDS`.
 */
export const WEBHOOK_DEFAULT_MAX_AGE_MS = 15 * 24 * 60 * 60 * 1000;
export const WEBHOOK_FUTURE_SKEW_MS = 10 * 60 * 1000;

export function webhookMaxAgeMs(env: string | undefined = process.env.MERCADO_PAGO_WEBHOOK_MAX_AGE_SECONDS): number {
  const seconds = Number(env);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : WEBHOOK_DEFAULT_MAX_AGE_MS;
}

/** Lê `ts` e `v1` do cabeçalho `x-signature`. O `ts` é em milissegundos (aceita segundos também). */
export function parseWebhookSignature(header: string | string[] | undefined): { tsMs: number; ts: string; v1: string } | null {
  const value = Array.isArray(header) ? header[0] : header;
  if (!value) return null;
  const parts = new Map<string, string>();
  for (const part of value.split(",")) {
    const separator = part.indexOf("=");
    if (separator <= 0) continue;
    parts.set(part.slice(0, separator).trim(), part.slice(separator + 1).trim());
  }
  const ts = parts.get("ts");
  const v1 = parts.get("v1");
  if (!ts || !v1 || !/^\d{1,16}$/.test(ts)) return null;
  const raw = Number(ts);
  return { tsMs: raw < 1e11 ? raw * 1000 : raw, ts, v1 };
}

/** Confere se o `ts` da assinatura está dentro da janela de validade. */
export function checkWebhookTimestamp(header: string | string[] | undefined, options: { now?: number; maxAgeMs?: number } = {}): "ok" | "expired" | "future" | "invalid" {
  const parsed = parseWebhookSignature(header);
  if (!parsed) return "invalid";
  const now = options.now ?? Date.now();
  const maxAgeMs = options.maxAgeMs ?? webhookMaxAgeMs();
  if (parsed.tsMs > now + WEBHOOK_FUTURE_SKEW_MS) return "future";
  if (now - parsed.tsMs > maxAgeMs) return "expired";
  return "ok";
}

/**
 * Validate Mercado Pago's x-signature header.
 *
 * Mercado Pago signs the manifest `id:<data.id>;request-id:<x-request-id>;ts:<ts>;`
 * with the webhook secret using HMAC-SHA256 and sends the result as `v1`.
 */
export function verifyMercadoPagoWebhookSignature(params: {
  signature: string | string[] | undefined;
  requestId: string | string[] | undefined;
  dataId: string | number | null | undefined;
  secret?: string;
}): boolean {
  const signatureHeader = Array.isArray(params.signature)
    ? params.signature[0]
    : params.signature;
  const requestId = Array.isArray(params.requestId)
    ? params.requestId[0]
    : params.requestId;
  const secret = params.secret ?? process.env.MERCADO_PAGO_WEBHOOK_SECRET ?? "";

  if (!secret || !signatureHeader || !requestId || params.dataId === undefined || params.dataId === null) {
    return false;
  }

  const parts = new Map<string, string>();
  for (const part of signatureHeader.split(",")) {
    const separator = part.indexOf("=");
    if (separator <= 0) continue;
    parts.set(part.slice(0, separator).trim(), part.slice(separator + 1).trim());
  }

  const ts = parts.get("ts");
  const receivedHash = parts.get("v1");
  if (!ts || !receivedHash || !/^[a-f0-9]{64}$/i.test(receivedHash)) {
    return false;
  }

  const manifest = `id:${String(params.dataId)};request-id:${requestId};ts:${ts};`;
  const expectedHash = createHmac("sha256", secret).update(manifest).digest("hex");
  const expectedBuffer = Buffer.from(expectedHash, "hex");
  const receivedBuffer = Buffer.from(receivedHash, "hex");

  return expectedBuffer.length === receivedBuffer.length
    && timingSafeEqual(expectedBuffer, receivedBuffer);
}

/**
 * Create a Pix payment via Mercado Pago API.
 * Returns the payment ID, QR code, and ticket URL.
 */
export async function createPixPayment(params: {
  amountBRL: number;
  description: string;
  payerEmail: string;
  idempotencyKey: string;
  expirationMinutes?: number;
  /** Vencimento fixo (da intenção já registrada); tem precedência sobre `expirationMinutes`. */
  expiresAt?: Date;
  /** Chave da intenção de compra: volta no pagamento como `external_reference`. */
  externalReference?: string;
}) {
  const client = getClient();
  const payment = new Payment(client);

  const expirationDate = params.expiresAt ? new Date(params.expiresAt) : new Date();
  if (!params.expiresAt) {
    expirationDate.setMinutes(
      expirationDate.getMinutes() + (params.expirationMinutes ?? 30)
    );
  }

  const result = await payment.create({
    body: {
      transaction_amount: params.amountBRL,
      payment_method_id: "pix",
      description: params.description,
      payer: {
        email: params.payerEmail,
      },
      date_of_expiration: expirationDate.toISOString(),
      ...(params.externalReference ? { external_reference: params.externalReference } : {}),
    },
    requestOptions: {
      idempotencyKey: params.idempotencyKey,
    },
  });

  if (!result.id) {
    throw new Error("Failed to create Pix payment");
  }

  const txData = result.point_of_interaction?.transaction_data;

  return {
    paymentId: String(result.id),
    status: result.status ?? "pending",
    qrCode: txData?.qr_code ?? null,
    qrCodeBase64: txData?.qr_code_base64 ?? null,
    ticketUrl: txData?.ticket_url ?? null,
    expiresAt: expirationDate,
  };
}

/**
 * Consulta um pagamento. Com `signal`, a consulta usa uma configuração própria, faz uma
 * tentativa só e é cancelada de verdade quando o sinal dispara (o SDK grava as opções
 * da chamada na configuração compartilhada, então o sinal não pode ir para ela).
 */
export async function getPaymentStatus(paymentId: string, options: { signal?: AbortSignal; timeoutMs?: number } = {}) {
  const isolated = Boolean(options.signal || options.timeoutMs);
  if (isolated && !ACCESS_TOKEN) throw new Error("MERCADO_PAGO_ACCESS_TOKEN not configured");
  const client = isolated ? new MercadoPagoConfig({ accessToken: ACCESS_TOKEN! }) : getClient();
  const payment = new Payment(client);

  const requestOptions = isolated
    ? { ...(options.timeoutMs ? { timeout: options.timeoutMs } : {}), ...(options.signal ? { signal: options.signal } : {}), retries: 1 }
    : undefined;
  const result = await payment.get({ id: paymentId, ...(requestOptions ? { requestOptions: requestOptions as never } : {}) });

  if (result.id === undefined || result.id === null) {
    throw new Error("Mercado Pago returned a payment without id");
  }

  return toRemotePayment(result);
}

/** Dados do pagamento como o Mercado Pago os devolve, sem completar nada que a resposta não traga. */
function toRemotePayment(result: any) {
  const txData = result.point_of_interaction?.transaction_data;
  const expires = result.date_of_expiration ? new Date(result.date_of_expiration) : null;
  return {
    id: String(result.id),
    status: result.status ?? "pending",
    statusDetail: result.status_detail ?? "",
    amount: typeof result.transaction_amount === "number" ? result.transaction_amount : null,
    currency: result.currency_id ?? null,
    externalReference: typeof result.external_reference === "string" && result.external_reference ? result.external_reference : null,
    qrCode: typeof txData?.qr_code === "string" && txData.qr_code ? txData.qr_code : null,
    qrCodeBase64: typeof txData?.qr_code_base64 === "string" && txData.qr_code_base64 ? txData.qr_code_base64 : null,
    ticketUrl: typeof txData?.ticket_url === "string" && txData.ticket_url ? txData.ticket_url : null,
    expiresAt: expires && !Number.isNaN(expires.getTime()) ? expires : null,
  };
}

/**
 * Procura no Mercado Pago os pagamentos de uma `external_reference` (a chave da intenção).
 * Devolve TODOS os resultados da página (até 10), cada um com a referência que o Mercado Pago
 * realmente informou — ou null, se não informou. Nada é completado nem presumido: quem chama
 * confere a referência, e mais de um resultado é uma ambiguidade a tratar, não a escolher.
 */
export async function searchPaymentsByExternalReference(externalReference: string, options: { signal?: AbortSignal; timeoutMs?: number } = {}) {
  if (!ACCESS_TOKEN) throw new Error("MERCADO_PAGO_ACCESS_TOKEN not configured");
  const client = new MercadoPagoConfig({ accessToken: ACCESS_TOKEN });
  const payment = new Payment(client);
  const requestOptions = { timeout: options.timeoutMs ?? 10_000, ...(options.signal ? { signal: options.signal } : {}), retries: 1 };
  const found = await payment.search({
    options: { external_reference: externalReference, sort: "date_created", criteria: "desc", limit: 10 } as never,
    requestOptions: requestOptions as never,
  } as never);
  return (found.results ?? [])
    .filter((result: any) => result && result.id !== undefined && result.id !== null)
    .map(toRemotePayment);
}
