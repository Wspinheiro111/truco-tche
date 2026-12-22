import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { adminProcedure, protectedProcedure, router } from "./_core/trpc";
import { countBirthdayProfiles, deleteBirthdayProfile, getBirthdayProfile, listWeekBirthdayRows, saveBirthdayProfile } from "./db";
import { assertExpectedUser, expectedUserIdSchema, rethrowAccountInactive } from "./localAuth";
import {
  BIRTHDAY_MIN_AGE,
  BIRTHDAY_PUBLIC_LIMIT,
  brToday,
  isAdultOn,
  isValidBirthDate,
  latestAdultBirthDate,
  publicBirthday,
  sortBirthdays,
  weekMonthDays,
  type PublicBirthday,
} from "./birthdayRules";
import { createWarnThrottle } from "./muralRules";

const avisoSemana = createWarnThrottle(60_000);

/** A semana de hoje (Brasília): só quem autorizou e é maior de idade, só primeiro nome e dia. */
async function aniversariantesDaSemana(): Promise<PublicBirthday[]> {
  const today = brToday();
  const rows = await listWeekBirthdayRows(weekMonthDays(today), latestAdultBirthDate(today), BIRTHDAY_PUBLIC_LIMIT);
  const list: PublicBirthday[] = [];
  for (const row of rows) {
    // A mesma regra do filtro do banco, conferida de novo (duas barreiras para menor e para fora da semana).
    const item = publicBirthday({ name: row.name, birthDate: String(row.birthDate) }, today);
    if (item) list.push(item);
  }
  return sortBirthdays(list);
}

export const birthdayRouter = router({
  /**
   * O aniversário que o próprio jogador informou (nunca o de outra pessoa).
   * `expectedUserId` (aqui, ao salvar e ao remover) é a conta para a qual o cartão do perfil foi aberto, como na edição
   * do perfil: se a sessão do navegador já é de outra conta, CONFLICT e nada é lido nem alterado.
   */
  getMine: protectedProcedure
    .input(z.object({ expectedUserId: expectedUserIdSchema }))
    .query(async ({ input, ctx }) => {
      assertExpectedUser(ctx.user.id, input.expectedUserId);
      const row = await getBirthdayProfile(ctx.user.id);
      return row ? { birthDate: String(row.birthDate), showOnMural: row.showOnMural } : { birthDate: null, showOnMural: false };
    }),

  /** Grava a data e a autorização. Menor de 18 anos: nada é guardado. */
  saveMine: protectedProcedure
    .input(z.object({ birthDate: z.string(), showOnMural: z.boolean(), expectedUserId: expectedUserIdSchema }))
    .mutation(async ({ input, ctx }) => {
      assertExpectedUser(ctx.user.id, input.expectedUserId);
      const today = brToday();
      if (!isValidBirthDate(input.birthDate, today)) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Data de nascimento inválida (use AAAA-MM-DD)." });
      }
      if (!isAdultOn(input.birthDate, today)) {
        throw new TRPCError({ code: "BAD_REQUEST", message: `O mural de aniversariantes é só para maiores de ${BIRTHDAY_MIN_AGE} anos. Nada foi guardado.` });
      }
      await saveBirthdayProfile(ctx.user.id, input.birthDate, input.showOnMural).catch(rethrowAccountInactive);
      return { success: true };
    }),

  /** Apaga a data e a autorização do próprio jogador. */
  removeMine: protectedProcedure
    .input(z.object({ expectedUserId: expectedUserIdSchema }))
    .mutation(async ({ input, ctx }) => {
      assertExpectedUser(ctx.user.id, input.expectedUserId);
      await deleteBirthdayProfile(ctx.user.id);
      return { success: true };
    }),

  /** Home (só com login): aniversariantes da semana. Falha do banco = lista vazia, com aviso no log (no máximo um por minuto). */
  thisWeek: protectedProcedure.query(async () => {
    try {
      return await aniversariantesDaSemana();
    } catch (err) {
      if (avisoSemana(Date.now())) {
        console.warn("[aniversariantes] thisWeek indisponível:", err instanceof Error ? err.message : "erro");
      }
      return [];
    }
  }),

  /** Painel: números e a lista da semana (os mesmos dados que a Home mostra; erro de verdade aparece aqui). */
  adminOverview: adminProcedure.query(async () => {
    const [counts, week] = await Promise.all([countBirthdayProfiles(), aniversariantesDaSemana()]);
    return { ...counts, week };
  }),
});
