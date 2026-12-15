import type { PixPayment } from "../drizzle/schema";
import type { PixReconcileKind, PixUpdateOutcome, RemotePixPayment } from "./db";

export type ReconcileDeps = {
  list: (kind: PixReconcileKind, options: { olderThanMs: number; limit: number }) => Promise<PixPayment[]>;
  /** Pagamentos que o Mercado Pago devolve para a referência; cada um com a referência que ELE informou. */
  search: (externalReference: string) => Promise<RemotePixPayment[]>;
  /** Consulta direta de um pagamento pelo identificador. */
  get: (paymentId: string) => Promise<RemotePixPayment>;
  /** Liga o pagamento à intenção (referência, valor e moeda são conferidos lá). Devolve a intenção ligada. */
  adopt: (remote: RemotePixPayment) => Promise<PixPayment | undefined>;
  apply: (remote: RemotePixPayment) => Promise<{ outcome: PixUpdateOutcome; credited: boolean }>;
  flag: (intentId: number, note: string) => Promise<void>;
  schedule: (intentId: number, params: { attempts: number; delayMs: number | null }) => Promise<void>;
  backoffMs: (attempts: number) => number;
  recheckCreditedMs: number;
};

export type ReconcileSummary = {
  checked: number;
  /** Intenções efetivamente ligadas a um pagamento do Mercado Pago (gravado e conferido). */
  attached: number;
  /** Intenções em que as Pilas foram creditadas agora. */
  credited: number;
  /** Estornos que o aviso não trouxe e a conciliação gravou. */
  refunded: number;
  /** Sem pagamento encontrado agora. Não prova que nada foi cobrado: a intenção volta à fila mais tarde. */
  notFound: number;
  /** Mais de um pagamento para a mesma intenção, ou referência que não confere: anotado para o admin. */
  divergent: number;
  /** Consultas ou gravações que falharam; ficam para a próxima conciliação. */
  failed: number;
};

const defaultDeps = (): ReconcileDeps => ({
  list: async (kind, options) => (await import("./db")).listPixReconcileBatch(kind, options),
  search: async ref => (await import("./mercadopago")).searchPaymentsByExternalReference(ref),
  get: async id => (await import("./mercadopago")).getPaymentStatus(id),
  adopt: async remote => (await import("./db")).adoptOrphanPixPayment(remote),
  apply: async remote => (await import("./db")).applyPixPaymentUpdate(remote),
  flag: async (id, note) => (await import("./db")).flagPixReview(id, note),
  schedule: async (id, params) => (await import("./db")).scheduleNextPixReconcile(id, params),
  backoffMs: attempts => Math.min(10 * 60_000 * 2 ** Math.min(Math.max(attempts, 0), 6), 6 * 60 * 60_000),
  recheckCreditedMs: 24 * 60 * 60_000,
});

/**
 * Conciliação dos Pix com o Mercado Pago. Três conjuntos, cada um com a própria fila:
 *
 * - `orphan`: intenção sem identificador (resposta perdida, queda do servidor). Procura pela
 *   `external_reference`; só liga um pagamento cuja referência o Mercado Pago informou e é
 *   EXATAMENTE a da intenção, depois de consultá-lo pelo identificador. Zero resultados que
 *   conferem: nada é ligado (e a ausência não prova que nada foi cobrado: a intenção volta mais
 *   tarde). Mais de um: ambíguo, vira divergência para o admin, nada é ligado nem creditado.
 * - `linked-pending`: Pix com identificador ainda pendente (aviso perdido, aprovado sem crédito).
 * - `credited-recent`: Pix creditado nos últimos dias, reconferido uma vez por dia (estorno cujo aviso se perdeu).
 *
 * Cada intenção conferida sem resolução é adiada (`schedule`), então um lote de intenções sem
 * resposta nunca bloqueia as seguintes.
 */
export async function reconcilePixPayments(
  options: { olderThanMs?: number; limit?: number; kinds?: PixReconcileKind[] } = {},
  overrides: Partial<ReconcileDeps> = {},
): Promise<ReconcileSummary> {
  const deps = { ...defaultDeps(), ...overrides };
  const summary: ReconcileSummary = { checked: 0, attached: 0, credited: 0, refunded: 0, notFound: 0, divergent: 0, failed: 0 };
  const olderThanMs = options.olderThanMs ?? 2 * 60_000;
  const limit = options.limit ?? 100;

  for (const kind of options.kinds ?? ['orphan', 'linked-pending', 'credited-recent']) {
    const batch = await deps.list(kind, { olderThanMs, limit });
    for (const row of batch) {
      summary.checked++;
      const attempts = row.reconcileAttempts + 1;
      try {
        const delayMs = kind === 'credited-recent' ? deps.recheckCreditedMs : deps.backoffMs(attempts);
        if (kind === 'orphan') {
          const linked = await reconcileOrphan(row, deps, summary);
          await deps.schedule(row.id, { attempts, delayMs: linked ? null : delayMs });
        } else {
          const remote = await deps.get(row.mpPaymentId as string);
          if (remote.id !== row.mpPaymentId) throw new Error(`Mercado Pago devolveu o pagamento ${remote.id} para a consulta de ${row.mpPaymentId}`);
          const { outcome, credited } = await deps.apply(remote);
          if (credited) summary.credited++;
          if (outcome === 'refunded' && row.status === 'approved') summary.refunded++;
          if (outcome === 'mismatch') summary.divergent++;
          await deps.schedule(row.id, { attempts, delayMs });
        }
      } catch (error) {
        summary.failed++;
        console.error(`[Pix] Conciliação da intenção ${row.id} (${kind}) falhou:`, error);
        await deps.schedule(row.id, { attempts, delayMs: deps.backoffMs(attempts) }).catch(() => undefined);
      }
    }
  }
  return summary;
}

/** Devolve true quando a intenção ficou ligada a um pagamento. */
async function reconcileOrphan(row: PixPayment, deps: ReconcileDeps, summary: ReconcileSummary): Promise<boolean> {
  const intentKey = row.intentKey as string;
  const results = await deps.search(intentKey);
  // Só conta o que o Mercado Pago disse ter a referência da intenção: nada é completado por nós.
  const matches = results.filter(result => result.externalReference === intentKey);
  if (matches.length === 0) {
    if (results.length > 0) {
      summary.divergent++;
      await deps.flag(row.id, `A busca por esta intenção devolveu ${results.length} pagamento(s) sem a referência dela; nada foi ligado`);
    } else {
      summary.notFound++;
    }
    return false;
  }
  if (matches.length > 1) {
    summary.divergent++;
    await deps.flag(row.id, `Mais de um pagamento (${matches.map(m => m.id).join(', ')}) com a referência desta intenção; nada foi ligado`);
    return false;
  }
  // Confirma o pagamento pelo identificador antes de ligar.
  const remote = await deps.get(matches[0].id);
  if (remote.id !== matches[0].id || remote.externalReference !== intentKey) {
    summary.divergent++;
    await deps.flag(row.id, `A consulta do pagamento ${matches[0].id} não confirmou a referência desta intenção; nada foi ligado`);
    return false;
  }
  const linked = await deps.adopt(remote);
  if (!linked || linked.mpPaymentId !== remote.id) {
    summary.divergent++;
    return false;
  }
  summary.attached++;
  const { credited } = await deps.apply(remote);
  if (credited) summary.credited++;
  return true;
}

/** Compatibilidade: conciliação só das intenções sem identificador. */
export async function reconcileOrphanPixIntents(
  options: { olderThanMs?: number; limit?: number } = {},
  overrides: Partial<ReconcileDeps> = {},
) {
  return reconcilePixPayments({ ...options, kinds: ['orphan'] }, overrides);
}

/**
 * Procura, para UMA intenção sem identificador, o pagamento que já pode ter sido criado no
 * Mercado Pago, e liga se ele confere. Usada antes de pedir um segundo pagamento com a mesma
 * chave. Devolve true se a intenção ficou ligada.
 */
export async function recoverOrphanIntent(row: PixPayment, overrides: Partial<ReconcileDeps> = {}): Promise<boolean> {
  const deps = { ...defaultDeps(), ...overrides };
  const summary: ReconcileSummary = { checked: 0, attached: 0, credited: 0, refunded: 0, notFound: 0, divergent: 0, failed: 0 };
  if (!row.intentKey) return false;
  return reconcileOrphan(row, deps, summary);
}
