import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { publicProcedure, adminProcedure, router } from "./_core/trpc";
import {
  listAllMuralNotices,
  listActiveMuralNotices,
  getMuralNoticeById,
  createMuralNotice,
  updateMuralNotice,
  deleteMuralNotice,
} from "./db";
import {
  MURAL_BODY_MAX,
  MURAL_PUBLIC_LIMIT,
  MURAL_TITLE_MAX,
  brToday,
  cleanMuralText,
  isValidMuralDate,
  muralRunningOn,
  publicMuralNotice,
} from "./muralRules";

// O formulário do painel (runtime legado) manda "Ligado" como 1/0; a coluna é booleana.
const activeFlag = z.union([z.boolean(), z.literal(0), z.literal(1)]).transform(v => v === true || v === 1);

const text = (max: number, label: string) =>
  z.string().transform(cleanMuralText).pipe(
    z.string().min(1, `${label} é obrigatório`).max(max, `${label} aceita até ${max} caracteres`),
  );

const optionalDate = z
  .union([z.string(), z.null()])
  .optional()
  .transform(v => (v === "" ? null : v))
  .refine(v => v == null || isValidMuralDate(v), "Data inválida (use AAAA-MM-DD)");

function checkRange(startDate: string | null | undefined, endDate: string | null | undefined) {
  if (startDate && endDate && endDate < startDate) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "A data final não pode ser antes da inicial." });
  }
}

let ultimoAvisoMural = 0;

export const muralRouter = router({
  /** Público: os recados que valem hoje (horário de Brasília), só título e texto. */
  listActive: publicProcedure.query(async () => {
    try {
      const rows = muralRunningOn(await listActiveMuralNotices(), brToday());
      return rows.slice(0, MURAL_PUBLIC_LIMIT).map(publicMuralNotice);
    } catch (err) {
      // O mural é enfeite da Home: se a tabela ainda não existe (SQL manual pendente na VPS) ou o banco oscilou,
      // a Home abre sem mural em vez de dar erro. O painel (listAll) continua mostrando o erro de verdade.
      // No máximo um aviso por minuto: a Home consulta a cada abertura e um banco fora do ar não pode encher o log.
      // Para o monitoramento: procure "[mural] listActive indisponível" nos logs; lista vazia sem esse aviso = sem recados.
      const agora = Date.now();
      if (agora - ultimoAvisoMural >= 60_000) {
        ultimoAvisoMural = agora;
        console.warn("[mural] listActive indisponível:", err instanceof Error ? err.message : "erro");
      }
      return [];
    }
  }),

  /** Painel: todos os recados, com ligado, datas e situação de hoje. */
  listAll: adminProcedure.query(async () => {
    const today = brToday();
    const rows = await listAllMuralNotices();
    return rows.map(n => ({
      id: n.id,
      title: n.title,
      body: n.body,
      active: n.active,
      startDate: n.startDate ?? null,
      endDate: n.endDate ?? null,
      createdAt: n.createdAt,
      updatedAt: n.updatedAt,
      status: !n.active
        ? ("desligado" as const)
        : n.startDate && n.startDate > today
          ? ("agendado" as const)
          : n.endDate && n.endDate < today
            ? ("vencido" as const)
            : ("no_ar" as const),
    }));
  }),

  create: adminProcedure
    .input(
      z.object({
        title: text(MURAL_TITLE_MAX, "O título"),
        body: text(MURAL_BODY_MAX, "O recado"),
        active: activeFlag.default(true),
        startDate: optionalDate,
        endDate: optionalDate,
      }),
    )
    .mutation(async ({ input, ctx }) => {
      checkRange(input.startDate, input.endDate);
      await createMuralNotice({
        title: input.title,
        body: input.body,
        active: input.active,
        startDate: input.startDate ?? null,
        endDate: input.endDate ?? null,
        authorId: ctx.user?.id ?? null,
      });
      return { success: true };
    }),

  update: adminProcedure
    .input(
      z.object({
        id: z.number().int().positive(),
        title: text(MURAL_TITLE_MAX, "O título").optional(),
        body: text(MURAL_BODY_MAX, "O recado").optional(),
        active: activeFlag.optional(),
        startDate: optionalDate,
        endDate: optionalDate,
      }),
    )
    .mutation(async ({ input }) => {
      const { id, ...rest } = input;
      const current = await getMuralNoticeById(id);
      if (!current) throw new TRPCError({ code: "NOT_FOUND", message: "Recado não encontrado." });
      const patch: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(rest)) if (value !== undefined) patch[key] = value;
      checkRange(
        "startDate" in patch ? (patch.startDate as string | null) : current.startDate,
        "endDate" in patch ? (patch.endDate as string | null) : current.endDate,
      );
      await updateMuralNotice(id, patch);
      return { success: true };
    }),

  delete: adminProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(async ({ input }) => {
      const removed = await deleteMuralNotice(input.id);
      if (!removed) throw new TRPCError({ code: "NOT_FOUND", message: "Recado não encontrado." });
      return { success: true };
    }),
});
