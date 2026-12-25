import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { publicProcedure, adminProcedure, router } from "./_core/trpc";
import {
  listAllSponsors,
  listActiveSponsors,
  getSponsorById,
  createSponsor,
  updateSponsor,
  deleteSponsor,
  recordSponsorEvent,
  getSponsorMetrics,
  getSponsorDailyMetrics,
  getTodayImpressions,
} from "./db";
import { storagePut } from "./storage";
import { SPONSOR_MEDIA_EXTENSIONS, SPONSOR_MEDIA_PATH } from "@shared/sponsorMedia";
import { nanoid } from "nanoid";
import { notifyOwner } from "./_core/notification";
import { brToday, isValidCpfCnpj, normalizeDocument, publicSponsor, sponsorsRunningOn } from "./sponsorRules";

// Dados internos do patrocínio: só o painel vê, nunca vão para o jogo.
const privateFields = {
  sponsorshipValueCents: z.number().int().min(0).max(1_000_000_000).nullable().optional(),
  contactName: z.string().trim().max(200).nullable().optional(),
  contactPhone: z.string().trim().max(40).nullable().optional(),
  contactEmail: z.union([z.string().trim().email().max(200), z.literal("")]).nullable().optional()
    .transform(v => (v === "" ? null : v)),
  paymentStatus: z.enum(["pendente", "pago"]).optional(),
  notes: z.string().max(2000).nullable().optional(),
  document: z.union([z.string().refine(isValidCpfCnpj, "CNPJ ou CPF inválido"), z.literal("")])
    .nullable().optional()
    .transform(v => (v ? normalizeDocument(v) : v === "" ? null : v)),
  plan: z.enum(["ouro", "prata", "bronze"]).optional(),
};

// O formulário do painel (runtime legado) manda "Ativo" como 1/0; a coluna é booleana.
// Sem aceitar 1/0, salvar pelo painel falhava com "expected boolean".
const activeFlag = z.union([z.boolean(), z.literal(0), z.literal(1)]).transform(v => v === true || v === 1);

function isHttpsUrl(value: string): boolean {
  // URL.canParse antes de new URL: no Zod 4 o refine roda mesmo se a checagem anterior falhou, e o TypeError de
  // new URL chegava ao painel como "Invalid URL".
  return URL.canParse(value) && new URL(value).protocol === "https:";
}

const sponsorLink = z.string().refine(isHttpsUrl, "Link inválido: use um endereço completo com https://");

// Na VPS o envio devolve o endereço do próprio site (/manus-storage/sponsors/<id>.<ext>); mídia de fora, só https.
const sponsorMedia = z.string()
  .refine(value => SPONSOR_MEDIA_PATH.test(value) || isHttpsUrl(value), "Imagem ou vídeo com endereço inválido");

export const sponsorRouter = router({
  /**
   * Public: list active sponsors for game banners.
   */
  listActive: publicProcedure.query(async () => {
    // Mesmo critério do início da partida online: datas no horário de Brasília
    // e só os campos que o jogo precisa.
    return sponsorsRunningOn(await listActiveSponsors(), brToday()).map(publicSponsor);
  }),

  /**
   * Admin: list all sponsors (including inactive).
   */
  listAll: adminProcedure.query(async () => {
    return listAllSponsors();
  }),

  /**
   * Admin: get a single sponsor by ID.
   */
  getById: adminProcedure
    .input(z.object({ id: z.number() }))
    .query(async ({ input }) => {
      return getSponsorById(input.id);
    }),

  /**
   * Admin: upload sponsor media (image or video) to S3.
   * Accepts base64-encoded file data.
   */
  uploadMedia: adminProcedure
    .input(
      z.object({
        fileName: z.string(),
        fileData: z.string(), // base64
        contentType: z.string(),
      })
    )
    .mutation(async ({ input }) => {
      const buffer = Buffer.from(input.fileData, "base64");
      const ext = (input.fileName.split(".").pop() || "").toLowerCase();
      // P2-036-02: a rota pública do armazenamento só serve estes formatos em sponsors/; outro formato
      // ficaria gravado e sem acesso.
      if (!(SPONSOR_MEDIA_EXTENSIONS as readonly string[]).includes(ext)) {
        throw new TRPCError({ code: "BAD_REQUEST", message: `Formato não aceito. Use: ${SPONSOR_MEDIA_EXTENSIONS.join(", ")}` });
      }
      const key = `sponsors/${nanoid(12)}.${ext}`;
      const { url } = await storagePut(key, buffer, input.contentType);
      return { url };
    }),

  /**
   * Admin: create a new sponsor.
   */
  create: adminProcedure
    .input(
      z.object({
        name: z.string().min(1).max(200),
        mediaUrl: sponsorMedia,
        mediaType: z.enum(["image", "video"]).default("image"),
        linkUrl: sponsorLink.nullable().optional(),
        position: z.enum(["top", "bottom"]).default("bottom"),
        active: activeFlag.default(true),
        displayOrder: z.number().min(0).default(0),
        slideDuration: z.number().min(3).max(60).default(8),
        dailyImpressionGoal: z.number().min(0).default(0),
        ...privateFields,
        startDate: z.string().nullable().optional(),
        endDate: z.string().nullable().optional(),
      })
    )
    .mutation(async ({ input }) => {
      await createSponsor(input);
      return { success: true };
    }),

  /**
   * Admin: update an existing sponsor.
   */
  update: adminProcedure
    .input(
      z.object({
        id: z.number(),
        name: z.string().min(1).max(200).optional(),
        mediaUrl: sponsorMedia.optional(),
        mediaType: z.enum(["image", "video"]).optional(),
        linkUrl: sponsorLink.nullable().optional(),
        position: z.enum(["top", "bottom"]).optional(),
        active: activeFlag.optional(),
        displayOrder: z.number().min(0).optional(),
        slideDuration: z.number().min(3).max(60).optional(),
        dailyImpressionGoal: z.number().min(0).optional(),
        ...privateFields,
        startDate: z.string().nullable().optional(),
        endDate: z.string().nullable().optional(),
      })
    )
    .mutation(async ({ input }) => {
      const { id, ...data } = input;
      await updateSponsor(id, data);
      return { success: true };
    }),

  /**
   * Admin: delete a sponsor.
   */
  delete: adminProcedure
    .input(z.object({ id: z.number() }))
    .mutation(async ({ input }) => {
      await deleteSponsor(input.id);
      return { success: true };
    }),

  /**
   * Public: track a sponsor event (impression or click).
   * Called from the frontend when a banner is shown or clicked.
   */
  trackEvent: publicProcedure
    .input(
      z.object({
        sponsorId: z.number(),
        eventType: z.enum(["impression", "click"]),
      })
    )
    .mutation(async ({ input }) => {
      await recordSponsorEvent(input.sponsorId, input.eventType);
      // Check daily impression goal and notify admin
      if (input.eventType === 'impression') {
        try {
          const sponsor = await getSponsorById(input.sponsorId);
          if (sponsor && sponsor.dailyImpressionGoal > 0) {
            const todayCount = await getTodayImpressions(input.sponsorId);
            if (todayCount === sponsor.dailyImpressionGoal) {
              await notifyOwner({
                title: `Meta atingida: ${sponsor.name}`,
                content: `O patrocinador "${sponsor.name}" atingiu a meta de ${sponsor.dailyImpressionGoal} impress\u00f5es di\u00e1rias hoje!`,
              });
            }
          }
        } catch (_) { /* non-critical */ }
      }
      return { success: true };
    }),

  /**
   * Admin: get aggregated metrics for all sponsors.
   */
  metrics: adminProcedure
    .input(
      z.object({
        fromDate: z.string().optional(),
        toDate: z.string().optional(),
      }).optional()
    )
    .query(async ({ input }) => {
      const rows = await getSponsorMetrics(input?.fromDate, input?.toDate);
      return rows;
    }),

  /**
   * Admin: get daily breakdown for a specific sponsor.
   */
  dailyMetrics: adminProcedure
    .input(
      z.object({
        sponsorId: z.number(),
        fromDate: z.string().optional(),
        toDate: z.string().optional(),
      })
    )
    .query(async ({ input }) => {
      const rows = await getSponsorDailyMetrics(input.sponsorId, input.fromDate, input.toDate);
      return rows;
    }),

  /**
   * Admin: reorder sponsors (batch update displayOrder).
   */
  reorder: adminProcedure
    .input(
      z.object({
        items: z.array(
          z.object({
            id: z.number(),
            displayOrder: z.number(),
          })
        ),
      })
    )
    .mutation(async ({ input }) => {
      for (const item of input.items) {
        await updateSponsor(item.id, { displayOrder: item.displayOrder });
      }
      return { success: true };
    }),
});
