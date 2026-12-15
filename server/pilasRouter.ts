import { z } from "zod";
import { pilasPriceFor } from "@shared/shopCatalog";
import { publicProcedure, protectedProcedure, adminProcedure, router } from "./_core/trpc";
import {
  getPilasBalance,
  getPilasTransactions,
  listPilasPackages,
  getPilasPackageById,
  openPixIntent,
  attachPixPayment,
  completePixPaymentData,
  getPixPaymentById,
  listPixReviewItems,
  AccountInactiveError,
  getPendingPixPayments,
  getPixPaymentByMpId,
  updatePixPaymentStatus,
  listAllPilasPackages,
  createPilasPackage,
  updatePilasPackage,
  deletePilasPackage,
  getUserPurchases,
  userOwnsItem,
  purchaseShopItem,
} from "./db";
import { createPixPayment, getPaymentStatus } from "./mercadopago";
import { TRPCError } from "@trpc/server";
import { createPackageInput, deletePackageInput, updatePackageInput } from "./pilasPackageSchemas";
import { reconcilePixPayments, recoverOrphanIntent } from "./pixReconcile";

/** Quanto uma segunda requisição espera a primeira concluir o Pix antes de tentar ela mesma. */
const PIX_WAIT_MS = 3000;
const PIX_POLL_MS = 150;
/** Uma intenção registrada há menos que isto ainda pode estar sendo criada por outra requisição. */
const PIX_FRESH_MS = 10_000;

type PixRow = NonNullable<Awaited<ReturnType<typeof getPixPaymentById>>>;

/** A resposta ao jogador, montada sempre a partir do registro gravado. */
function pixView(row: PixRow) {
  return {
    paymentId: row.mpPaymentId as string,
    qrCode: row.qrCode,
    qrCodeBase64: row.qrCodeBase64,
    ticketUrl: row.ticketUrl,
    amountBRL: row.amountCents / 100,
    pilas: row.pilasToCredit,
    expiresAt: (row.expiresAt ?? new Date()).toISOString(),
  };
}

/**
 * Pix já ligado ao pagamento externo, mas sem QR Code nem página de pagamento (um aviso ou a
 * conciliação ligou o pagamento antes da resposta da criação): recupera os dados no Mercado Pago
 * e completa só o que falta. Falha de rede não impede a resposta: devolve o que está gravado.
 */
async function withPaymentData(row: PixRow): Promise<PixRow> {
  if (!row.mpPaymentId || row.status !== 'pending' || row.qrCode || row.qrCodeBase64) return row;
  try {
    const remote = await getPaymentStatus(row.mpPaymentId);
    if (remote.id !== row.mpPaymentId) return row;
    return (await completePixPaymentData(row.id, row.mpPaymentId, remote)) ?? row;
  } catch (error) {
    console.error('[Pilas] Não foi possível recuperar o QR Code do pagamento', row.mpPaymentId, error);
    return row;
  }
}

const accountInactive = () => new TRPCError({ code: "UNAUTHORIZED", message: "Sessão encerrada. Entre de novo para continuar." });

export const pilasRouter = router({
  /**
   * Get the current user's pilas balance.
   */
  balance: protectedProcedure.query(async ({ ctx }) => {
    const balance = await getPilasBalance(ctx.user.id);
    return { balance };
  }),

  /**
   * Get the current user's pilas transaction history.
   */
  transactions: protectedProcedure
    .input(z.object({ limit: z.number().min(1).max(100).optional() }).optional())
    .query(async ({ ctx, input }) => {
      return getPilasTransactions(ctx.user.id, input?.limit ?? 50);
    }),

  /**
   * List available pilas packages for purchase.
   */
  packages: publicProcedure.query(async () => {
    return listPilasPackages();
  }),

  /**
   * Create a Pix payment to purchase a pilas package.
   * Returns QR code data for the user to scan/copy.
   */
  createPixPayment: protectedProcedure
    .input(z.object({ packageId: z.number() }))
    .mutation(async ({ ctx, input }) => {
      const pkg = await getPilasPackageById(input.packageId);
      if (!pkg) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Pacote não encontrado" });
      }
      if (!pkg.active) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Pacote indisponível" });
      }

      const totalPilas = pkg.pilas + pkg.bonusPilas;

      // A intenção é registrada ANTES de falar com o Mercado Pago e reutilizada enquanto o
      // Pix estiver em aberto: duplo clique, nova tentativa e pedidos simultâneos chegam ao
      // mesmo Pix. A chave da intenção é a chave de idempotência e a referência externa, e o
      // corpo da solicitação (descrição e e-mail do pagador) fica congelado nela.
      let opened;
      try {
        opened = await openPixIntent({
          userId: ctx.user.id,
          packageId: pkg.id,
          amountCents: pkg.priceCents,
          pilasToCredit: totalPilas,
          description: `Truco Meu Galo - ${pkg.name} (${totalPilas} pilas)`,
          payerEmail: ctx.user.email || `user${ctx.user.id}@trucomeugalo.com.br`,
          sessionVersion: ctx.user.sessionVersion,
        });
      } catch (error) {
        if (error instanceof AccountInactiveError) throw accountInactive();
        throw error;
      }
      const { payment: intent, created } = opened;
      if (intent.mpPaymentId) return pixView(await withPaymentData(intent));

      if (!created) {
        // Outra requisição pode estar criando este Pix agora (intenção recém-registrada): espera
        // um pouco antes de tentar também. Intenção mais antiga é resposta perdida, sem espera.
        const fresh = Date.now() - intent.createdAt.getTime() < PIX_FRESH_MS;
        const until = Date.now() + (fresh ? PIX_WAIT_MS : 0);
        while (Date.now() < until) {
          await new Promise(resolve => setTimeout(resolve, PIX_POLL_MS));
          const current = await getPixPaymentById(intent.id);
          if (current?.mpPaymentId) return pixView(await withPaymentData(current));
        }
        // Resposta perdida de uma tentativa anterior: antes de pedir outro pagamento, procura o
        // que já pode ter sido criado no Mercado Pago (a conciliação tem prioridade sobre criar).
        const recovery = await recoverOrphanIntent(intent);
        if (recovery === 'recovered') {
          const recovered = await getPixPaymentById(intent.id);
          if (recovered?.mpPaymentId) return pixView(await withPaymentData(recovered));
        } else if (recovery !== 'not-found') {
          // Divergência ou ambiguidade já anotadas para o admin, ou busca que falhou: ainda não se
          // sabe se há cobrança. Não pede outro pagamento; a intenção e a chave de idempotência ficam.
          throw new TRPCError({
            code: "CONFLICT",
            message: recovery === 'temporary-failure'
              ? "Não foi possível confirmar o Pix anterior agora. Tente de novo em instantes."
              : "Seu Pix anterior está em análise. Aguarde ou fale com o suporte antes de gerar outro.",
          });
        }
      }

      try {
        const mpResult = await createPixPayment({
          amountBRL: intent.amountCents / 100,
          description: intent.requestDescription ?? `Truco Meu Galo - ${pkg.name} (${totalPilas} pilas)`,
          payerEmail: intent.payerEmail ?? (ctx.user.email || `user${ctx.user.id}@trucomeugalo.com.br`),
          idempotencyKey: intent.intentKey as string,
          externalReference: intent.intentKey as string,
          expiresAt: intent.expiresAt ?? undefined,
          expirationMinutes: 30,
        });
        return pixView(await attachPixPayment(intent.id, mpResult));
      } catch (error: any) {
        console.error("[Pilas] createPixPayment error:", error);
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Erro ao criar pagamento Pix. Tente novamente.",
        });
      }
    }),

  /**
   * Check the status of a pending Pix payment.
   * Polls Mercado Pago for updates and credits pilas if approved.
   */
  checkPaymentStatus: protectedProcedure
    .input(z.object({ paymentId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const payment = await getPixPaymentByMpId(input.paymentId);
      if (!payment) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Pagamento não encontrado" });
      }
      if (payment.userId !== ctx.user.id) {
        throw new TRPCError({ code: "FORBIDDEN", message: "Acesso negado" });
      }

      // `credited` guarda o crédito HISTÓRICO e continua verdadeiro depois de um estorno;
      // `creditedNow` é a situação atual: aprovado e creditado, sem estorno.
      // `paymentId` volta em toda resposta, para o cliente descartar respostas de outro pagamento.
      const view = (row: typeof payment, externalStatus: string | null, extra: { balance?: number } = {}) => {
        const creditedNow = row.status === 'approved' && row.credited;
        return {
          paymentId: input.paymentId,
          status: row.status,
          credited: row.credited,
          creditedNow,
          externalStatus,
          // Aprovado no Mercado Pago, mas as Pilas não estão creditadas aqui: precisa de conferência,
          // qualquer que seja o estado local (inclusive recusado ou cancelado).
          needsReconciliation: externalStatus === 'approved' && !creditedNow,
          ...extra,
        };
      };

      // Já creditado: devolve o estado gravado.
      if (payment.status === 'approved' && payment.credited) {
        return view(payment, 'approved', { balance: await getPilasBalance(ctx.user.id) });
      }

      // Consulta o Mercado Pago, tenta gravar e responde com o que ficou GRAVADO: um
      // pagamento aprovado lá fora que a conferência local recusou (valor, moeda ou estado
      // anterior) não aparece como aprovado nem como creditado.
      try {
        const mpStatus = await getPaymentStatus(input.paymentId);
        // A resposta precisa ser do pagamento consultado; senão, nada é gravado.
        if (mpStatus.id !== input.paymentId) {
          console.error(`[Pix] Mercado Pago devolveu o pagamento ${mpStatus.id} para a consulta de ${input.paymentId}; nada gravado.`);
          return view(payment, null);
        }
        await updatePixPaymentStatus(mpStatus);
        const persisted = (await getPixPaymentByMpId(input.paymentId)) ?? payment;
        const creditedNow = persisted.status === 'approved' && persisted.credited;
        return view(persisted, mpStatus.status, creditedNow ? { balance: await getPilasBalance(ctx.user.id) } : {});
      } catch (error: any) {
        console.error("[Pilas] checkPaymentStatus error:", error);
        return view(payment, null);
      }
    }),

  /**
   * Get pending payments for the current user.
   */
  pendingPayments: protectedProcedure.query(async ({ ctx }) => {
    return getPendingPixPayments(ctx.user.id);
  }),

  // ─── Shop Item Purchases ─────────────────────────────────────────────────

  /**
   * Get all shop items the current user has purchased with Pilas.
   */
  myPurchases: protectedProcedure.query(async ({ ctx }) => {
    return getUserPurchases(ctx.user.id);
  }),

  /**
   * Check if the current user owns a specific shop item.
   */
  ownsItem: protectedProcedure
    .input(z.object({ category: z.string(), itemId: z.string() }))
    .query(async ({ ctx, input }) => {
      const owns = await userOwnsItem(ctx.user.id, input.category, input.itemId);
      return { owns };
    }),

  /**
   * Purchase a shop item (skin, theme, avatar) using Pilas.
   * Debits pilas and records the purchase.
   */
  buyShopItem: protectedProcedure
    .input(z.object({
      category: z.enum(['skins', 'themes', 'avatars']),
      itemId: z.string().min(1),
      // Aceito por compatibilidade com clientes antigos e ignorado: o preço vem do servidor.
      pricePilas: z.number().optional(),
    }))
    .mutation(async ({ ctx, input }) => {
      const price = pilasPriceFor(input.category, input.itemId);
      if (price === null) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Item indisponível na loja" });
      }
      try {
        const newBalance = await purchaseShopItem(
          ctx.user.id,
          input.category,
          input.itemId,
          price,
          ctx.user.sessionVersion,
        );
        return { success: true, balance: newBalance };
      } catch (error: any) {
        if (error instanceof AccountInactiveError) throw accountInactive();
        if (error.message.includes('já possui')) {
          throw new TRPCError({ code: 'CONFLICT', message: error.message });
        }
        if (error.message.includes('insuficiente')) {
          throw new TRPCError({ code: 'BAD_REQUEST', message: error.message });
        }
        throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Erro ao processar compra' });
      }
    }),

  // ─── Admin endpoints ─────────────────────────────────────────────────────

  /**
   * List all packages (admin only).
   */
  adminListPackages: adminProcedure.query(async () => {
    return listAllPilasPackages();
  }),

  /**
   * Create a package (admin only).
   */
  adminCreatePackage: adminProcedure
    .input(createPackageInput)
    .mutation(async ({ input }) => {
      await createPilasPackage(input);
      return { success: true };
    }),

  /**
   * Update a package (admin only).
   */
  adminUpdatePackage: adminProcedure
    .input(updatePackageInput)
    .mutation(async ({ input }) => {
      const { id, ...data } = input;
      const changes = Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined));
      await updatePilasPackage(id, changes as any);
      return { success: true };
    }),

  /**
   * Delete a package (admin only).
   */
  adminDeletePackage: adminProcedure
    .input(deletePackageInput)
    .mutation(async ({ input }) => {
      await deletePilasPackage(input.id);
      return { success: true };
    }),

  /**
   * Concilia os Pix com o Mercado Pago (admin): intenções sem identificador (resposta perdida),
   * Pix pendentes com aviso perdido e Pix creditados recentes (estorno cujo aviso se perdeu).
   * Liga e credita só o que confere; o que diverge fica anotado em `adminPixDivergences`.
   */
  adminReconcilePix: adminProcedure.mutation(async () => reconcilePixPayments()),

  /** Pix com divergência que a conciliação não resolve sozinha (admin). */
  adminPixDivergences: adminProcedure.query(async () => listPixReviewItems()),
});
