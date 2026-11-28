import { eq } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { whatsappOffers } from "../drizzle/schema";
import { publicProcedure, protectedProcedure, router } from "./_core/trpc";
import { getDb } from "./db";

const CONSENT_TEXT_VERSION = "whatsapp-comunicados-e-ofertas-v1";

export const legalRouter = router({
  contact: publicProcedure.query(() => {
    const contact = z.string().email().safeParse(process.env.LEGAL_CONTACT_EMAIL);
    const controller = process.env.LEGAL_CONTROLLER_NAME?.trim().slice(0, 150) || null;
    return { email: contact.success ? contact.data : null, controller };
  }),
  whatsapp: protectedProcedure.query(async ({ ctx }) => {
    const db = await getDb();
    if (!db) throw new TRPCError({ code: "SERVICE_UNAVAILABLE" });
    const [preference] = await db.select().from(whatsappOffers).where(eq(whatsappOffers.userId, ctx.user.id)).limit(1);
    return { authorized: Boolean(preference?.phone && preference.acceptedAt && !preference.revokedAt), phone: preference?.phone ?? null };
  }),
  authorizeWhatsapp: protectedProcedure
    .input(z.object({
      phone: z.string().max(24).transform(value => value.replace(/[\s()+-]/g, ""))
        .refine(value => /^[1-9][0-9]{9,14}$/.test(value), "Informe o número com DDD e código do país"),
    }))
    .mutation(async ({ ctx, input }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "SERVICE_UNAVAILABLE" });
      const choice = { phone: input.phone, acceptedAt: new Date(), revokedAt: null, textVersion: CONSENT_TEXT_VERSION };
      await db.insert(whatsappOffers).values({ userId: ctx.user.id, ...choice }).onDuplicateKeyUpdate({ set: choice });
      return { authorized: true };
    }),
  revokeWhatsapp: protectedProcedure.mutation(async ({ ctx }) => {
    const db = await getDb();
    if (!db) throw new TRPCError({ code: "SERVICE_UNAVAILABLE" });
    await db.update(whatsappOffers).set({ phone: null, revokedAt: new Date() }).where(eq(whatsappOffers.userId, ctx.user.id));
    return { authorized: false };
  }),
});
