import type { Request, Response } from "express";
import { verifyMercadoPagoWebhookSignature } from "./mercadopago";
import type { RemotePixPayment } from "./db";

type WebhookDeps = {
  getPaymentStatus: (paymentId: string) => Promise<RemotePixPayment>;
  updatePixPaymentStatus: (payment: RemotePixPayment) => Promise<boolean>;
  /** Tempo máximo da consulta ao Mercado Pago antes de responder 500. */
  timeoutMs?: number;
};

const defaultDeps: WebhookDeps = {
  getPaymentStatus: async paymentId => (await import("./mercadopago")).getPaymentStatus(paymentId),
  updatePixPaymentStatus: async payment => (await import("./db")).updatePixPaymentStatus(payment),
  timeoutMs: 10_000,
};

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Mercado Pago não respondeu em ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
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
      const dataId = (req.query as Record<string, unknown>)["data.id"] ?? req.body?.data?.id;
      const hasValidSignature = verifyMercadoPagoWebhookSignature({
        signature: req.headers["x-signature"],
        requestId: req.headers["x-request-id"],
        dataId: dataId as string | number | null | undefined,
        secret: mpSecret,
      });
      if (mpSecret && !hasValidSignature) {
        console.warn("[Webhook] Invalid Mercado Pago HMAC signature — rejecting request");
        return res.sendStatus(401);
      }
      if (!mpSecret) {
        if (process.env.NODE_ENV === "production") {
          console.error("[Webhook] MERCADO_PAGO_WEBHOOK_SECRET is required in production");
          return res.sendStatus(503);
        }
        console.warn("[Webhook] MERCADO_PAGO_WEBHOOK_SECRET not set — development-only bypass");
      }

      const { type, data } = req.body ?? {};
      if (type === "payment" && data?.id) {
        const payment = assertRemotePayment(await withTimeout(deps.getPaymentStatus(String(data.id)), deps.timeoutMs ?? 10_000));
        const credited = await deps.updatePixPaymentStatus(payment);
        if (credited) console.log(`[Webhook] Pilas credited for payment ${data.id}`);
      }
      res.sendStatus(200);
    } catch (error) {
      console.error("[Webhook] Error processing MP notification:", error);
      res.sendStatus(500);
    }
  };
}
