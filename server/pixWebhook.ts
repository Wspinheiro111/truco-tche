import type { Request, Response } from "express";
import { verifyMercadoPagoWebhookSignature } from "./mercadopago";
import type { RemotePixPayment } from "./db";

type WebhookDeps = {
  /** Recebe o sinal que cancela a consulta quando o prazo vence. */
  getPaymentStatus: (paymentId: string, options: { signal: AbortSignal; timeoutMs: number }) => Promise<RemotePixPayment>;
  updatePixPaymentStatus: (payment: RemotePixPayment) => Promise<boolean>;
  /** Tempo máximo da consulta ao Mercado Pago antes de responder 500. */
  timeoutMs?: number;
};

const defaultDeps: WebhookDeps = {
  getPaymentStatus: async (paymentId, options) => (await import("./mercadopago")).getPaymentStatus(paymentId, options),
  updatePixPaymentStatus: async payment => (await import("./db")).updatePixPaymentStatus(payment),
  timeoutMs: 10_000,
};

/**
 * Consulta com prazo. Quando o prazo vence, o sinal cancela a requisição HTTP e a
 * espera termina na hora, mesmo que a consulta não reaja ao cancelamento.
 */
async function fetchWithDeadline<T>(run: (signal: AbortSignal) => Promise<T>, ms: number): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort(new Error(`Mercado Pago não respondeu em ${ms} ms`));
      reject(new Error(`Mercado Pago não respondeu em ${ms} ms`));
    }, ms);
  });
  try {
    return await Promise.race([run(controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Identificador de pagamento aceitável: texto curto, só letras, números, - e _. */
const PAYMENT_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * O identificador do aviso. A assinatura cobre o `data.id` da URL; se o corpo também
 * trouxer um, os dois precisam ser iguais. Devolve o motivo quando falta, diverge ou tem formato inválido.
 */
export function canonicalPaymentId(query: unknown, body: unknown): { id: string } | { error: string } {
  const fromQuery = (query as Record<string, unknown> | undefined)?.["data.id"];
  const fromBody = (body as { data?: { id?: unknown } } | undefined)?.data?.id;
  const normalize = (value: unknown) => value === undefined || value === null || value === "" ? null : (typeof value === "string" || typeof value === "number") ? String(value) : undefined;
  const q = normalize(fromQuery);
  const b = normalize(fromBody);
  if (q === undefined || b === undefined) return { error: "identificador com tipo inválido" };
  if (q !== null && b !== null && q !== b) return { error: `identificador da URL (${q}) diferente do corpo (${b})` };
  const id = q ?? b;
  if (id === null) return { error: "sem identificador" };
  if (!PAYMENT_ID.test(id)) return { error: "identificador com formato inválido" };
  return { id };
}

/** Confere a resposta da API antes de usá-la: sem status ou identificador, não há o que gravar. */
function assertRemotePayment(payment: unknown): RemotePixPayment {
  const value = payment as Partial<RemotePixPayment> | null;
  if (!value || typeof value !== "object" || typeof value.status !== "string" || value.id === undefined || value.id === null || String(value.id) === "") {
    throw new Error("Resposta do Mercado Pago sem identificador ou status");
  }
  return { id: String(value.id), status: value.status, amount: typeof value.amount === "number" ? value.amount : null, currency: typeof value.currency === "string" ? value.currency : null };
}

/**
 * Aviso de pagamento do Mercado Pago. O aviso só diz que o pagamento mudou: o status,
 * o valor e a moeda vêm da API, porque o aviso também chega quando o Pix é gerado e
 * ainda não foi pago.
 *
 * Respostas: 401 para assinatura inválida, 503 sem o segredo do webhook em produção,
 * 500 quando a consulta ou o banco falham (o Mercado Pago reenvia o aviso mais tarde,
 * e o crédito é idempotente) e 200 nos demais casos.
 */
export function createMercadoPagoWebhookHandler(deps: WebhookDeps = defaultDeps) {
  return async (req: Request, res: Response) => {
    try {
      const mpSecret = process.env.MERCADO_PAGO_WEBHOOK_SECRET;
      const canonical = canonicalPaymentId(req.query, req.body);
      const hasValidSignature = "id" in canonical && verifyMercadoPagoWebhookSignature({
        signature: req.headers["x-signature"],
        requestId: req.headers["x-request-id"],
        dataId: canonical.id,
        secret: mpSecret,
      });
      if (mpSecret && !hasValidSignature) {
        console.warn(`[Webhook] Invalid Mercado Pago HMAC signature${"error" in canonical ? ` (${canonical.error})` : ""} — rejecting request`);
        return res.sendStatus(401);
      }
      if (!mpSecret) {
        if (process.env.NODE_ENV === "production") {
          console.error("[Webhook] MERCADO_PAGO_WEBHOOK_SECRET is required in production");
          return res.sendStatus(503);
        }
        console.warn("[Webhook] MERCADO_PAGO_WEBHOOK_SECRET not set — development-only bypass");
      }

      const { type } = req.body ?? {};
      if (type === "payment") {
        // Sem segredo (só fora de produção), o identificador ainda precisa ser coerente.
        if ("error" in canonical) {
          console.warn(`[Webhook] Aviso recusado: ${canonical.error}`);
          return res.sendStatus(400);
        }
        const timeoutMs = deps.timeoutMs ?? 10_000;
        const payment = assertRemotePayment(await fetchWithDeadline(signal => deps.getPaymentStatus(canonical.id, { signal, timeoutMs }), timeoutMs));
        // A resposta precisa ser exatamente do pagamento assinado e consultado.
        if (payment.id !== canonical.id) {
          throw new Error(`Mercado Pago devolveu o pagamento ${payment.id} para a consulta de ${canonical.id}`);
        }
        const credited = await deps.updatePixPaymentStatus(payment);
        if (credited) console.log(`[Webhook] Pilas credited for payment ${canonical.id}`);
      }
      res.sendStatus(200);
    } catch (error) {
      console.error("[Webhook] Error processing MP notification:", error);
      res.sendStatus(500);
    }
  };
}
