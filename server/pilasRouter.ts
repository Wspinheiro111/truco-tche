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
  getPixPaymentById,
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
import { reconcileOrphanPixIntents } from "./pixReconcile";

/** Quanto uma segunda requisição espera a primeira concluir o Pix antes de tentar ela mesma. */
const PIX_WAIT_MS = 3000;
const PIX_POLL_MS = 150;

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
      // mesmo Pix. A chave da intenção é a chave de idempotência e a referência externa.
      const { payment: intent, created } = await openPixIntent({
        userId: ctx.user.id,
        packageId: pkg.id,
        amountCents: pkg.priceCents,
        pilasToCredit: totalPilas,
      });
      if (intent.mpPaymentId) return pixView(intent);

      if (!created) {
        // Outra requisição está criando este Pix: espera um pouco antes de tentar também.
        const until = Date.now() + PIX_WAIT_MS;
        while (Date.now() < until) {
          await new Promise(resolve => setTimeout(resolve, PIX_POLL_MS));
          const current = await getPixPaymentById(intent.id);
          if (current?.mpPaymentId) return pixView(current);
        }
      }

      const userEmail = ctx.user.email || `user${ctx.user.id}@trucomeugalo.com.br`;
      try {
        const mpResult = await createPixPayment({
          amountBRL: intent.amountCents / 100,
          description: `Truco Meu Galo - ${pkg.name} (${totalPilas} pilas)`,
          payerEmail: userEmail,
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

      // Já creditado: devolve o estado gravado.
      if (payment.status === 'approved' && payment.credited) {
        return { status: 'approved', credited: true, externalStatus: 'approved', needsReconciliation: false, balance: await getPilasBalance(ctx.user.id) };
      }

      // Consulta o Mercado Pago, tenta gravar e responde com o que ficou GRAVADO: um
      // pagamento aprovado lá fora que a conferência local recusou (valor, moeda ou estado
      // anterior) não aparece como aprovado nem como creditado.
      try {
        const mpStatus = await getPaymentStatus(input.paymentId);
        // A resposta precisa ser do pagamento consultado; senão, nada é gravado.
        if (mpStatus.id !== input.paymentId) {
          console.error(`[Pix] Mercado Pago devolveu o pagamento ${mpStatus.id} para a consulta de ${input.paymentId}; nada gravado.`);
          return { status: payment.status, credited: payment.credited, externalStatus: null, needsReconciliation: false };
        }
        await updatePixPaymentStatus(mpStatus);
        const persisted = (await getPixPaymentByMpId(input.paymentId)) ?? payment;
        const externallyApproved = mpStatus.status === 'approved';
        return {
          status: persisted.status,
          credited: persisted.credited,
          externalStatus: mpStatus.status,
          // Aprovado no Mercado Pago, mas as Pilas não foram creditadas aqui: precisa de conferência.
          needsReconciliation: externallyApproved && !persisted.credited,
          balance: persisted.status === 'approved' && persisted.credited ? await getPilasBalance(ctx.user.id) : undefined,
        };
      } catch (error: any) {
        console.error("[Pilas] checkPaymentStatus error:", error);
        return { status: payment.status, credited: payment.credited, externalStatus: null, needsReconciliation: false };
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
        );
        return { success: true, balance: newBalance };
      } catch (error: any) {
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
   * Concilia Pix criados no Mercado Pago cuja resposta se perdeu antes de gravar o
   * identificador (admin). Procura cada intenção sem pagamento pela referência externa,
   * liga o pagamento achado e credita se estiver aprovado e conferir.
   */
  adminReconcilePix: adminProcedure.mutation(async () => reconcileOrphanPixIntents()),
});
