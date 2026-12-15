import type { RemotePixPayment } from "./db";

export type ReconcileDeps = {
  listOrphans: (olderThanMs: number, limit: number) => Promise<Array<{ id: number; intentKey: string | null }>>;
  find: (externalReference: string) => Promise<RemotePixPayment | null>;
  update: (remote: RemotePixPayment) => Promise<boolean>;
};

export type ReconcileSummary = {
  checked: number;
  /** Intenções ligadas a um pagamento que existia no Mercado Pago. */
  attached: number;
  /** Intenções em que as Pilas foram creditadas agora. */
  credited: number;
  /** Intenções sem pagamento no Mercado Pago (nada foi cobrado). */
  notFound: number;
  /** Consultas ou gravações que falharam; ficam para a próxima conciliação. */
  failed: number;
};

const defaultDeps: ReconcileDeps = {
  listOrphans: async (olderThanMs, limit) => (await import("./db")).listOrphanPixIntents(olderThanMs, limit),
  find: async ref => (await import("./mercadopago")).findPaymentByExternalReference(ref),
  update: async remote => (await import("./db")).updatePixPaymentStatus(remote),
};

/**
 * Conciliação de Pix órfãos: intenção registrada, pagamento possivelmente criado no
 * Mercado Pago, identificador nunca gravado (resposta perdida, queda do servidor). Cada
 * intenção sem pagamento há mais de `olderThanMs` é procurada pela referência externa; o
 * pagamento achado passa pelo mesmo caminho do aviso (`updatePixPaymentStatus`), que liga
 * à intenção, confere valor e moeda e credita uma vez só.
 */
export async function reconcileOrphanPixIntents(
  options: { olderThanMs?: number; limit?: number } = {},
  deps: ReconcileDeps = defaultDeps,
): Promise<ReconcileSummary> {
  const summary: ReconcileSummary = { checked: 0, attached: 0, credited: 0, notFound: 0, failed: 0 };
  const orphans = await deps.listOrphans(options.olderThanMs ?? 2 * 60_000, options.limit ?? 100);
  for (const orphan of orphans) {
    if (!orphan.intentKey) continue;
    summary.checked++;
    try {
      const remote = await deps.find(orphan.intentKey);
      if (!remote) { summary.notFound++; continue; }
      summary.attached++;
      if (await deps.update({ ...remote, externalReference: orphan.intentKey })) summary.credited++;
    } catch (error) {
      summary.failed++;
      console.error(`[Pix] Conciliação da intenção ${orphan.id} falhou:`, error);
    }
  }
  return summary;
}
