import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { adminProcedure, router } from "./_core/trpc";
import { getPlayerOverview } from "./playerOverview";
import { blockUserManually, unblockUser } from "./onlineBlocks";
import {
  listUsersWithStats,
  searchUserByEmail,
  deleteUserById,
  getMatchStats,
  getTopPlayers,
  getUserById,
  getAdminMonitoring,
  getDb,
} from "./db";

export const adminRouter = router({
  /**
   * Dashboard stats: match counts (daily/weekly/monthly) + chart data.
   */
  matchStats: adminProcedure.query(async () => {
    return getMatchStats();
  }),

  /**
   * Painel de jogadores: ativos/inativos há mais de 15 dias, partidas por
   * período, novos jogadores por semana e horários de pico.
   */
  playerOverview: adminProcedure.query(async () => {
    try {
      return await getPlayerOverview();
    } catch {
      // Falha de banco não vira "zero jogadores": o painel mostra indisponibilidade.
      throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Não foi possível consultar os jogadores agora." });
    }
  }),

  /**
   * Top players by number of matches played.
   */
  topPlayers: adminProcedure
    .input(z.object({ limit: z.number().min(1).max(50).default(10) }).optional())
    .query(async ({ input }) => {
      return getTopPlayers(input?.limit ?? 10);
    }),

  /**
   * List all users with stats (paginated).
   */
  listUsers: adminProcedure
    .input(
      z.object({
        limit: z.number().min(1).max(200).default(50),
        offset: z.number().min(0).default(0),
      }).optional()
    )
    .query(async ({ input }) => {
      return listUsersWithStats(input?.limit ?? 50, input?.offset ?? 0);
    }),

  /**
   * Search users by email/login.
   */
  searchUsers: adminProcedure
    .input(z.object({ query: z.string().min(1) }))
    .query(async ({ input }) => {
      return searchUserByEmail(input.query);
    }),

  /**
   * Bloqueia o jogo online de um jogador, sem prazo, até alguém desbloquear.
   */
  blockUser: adminProcedure
    .input(z.object({ userId: z.number().int().positive(), reason: z.string().max(200).optional() }))
    .mutation(async ({ input, ctx }) => {
      if (input.userId === ctx.user.id) throw new Error("Você não pode bloquear a sua própria conta.");
      const user = await getUserById(input.userId);
      if (!user) throw new Error("Usuário não encontrado.");
      if (user.role === "admin") throw new Error("Não é possível bloquear outro administrador.");
      const database = await getDb();
      if (!database) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Banco indisponível." });
      return blockUserManually(database, input.userId, ctx.user.id, input.reason);
    }),

  /**
   * Desbloqueia o jogo online do jogador (bloqueio automático de 48 h ou manual).
   */
  unblockUser: adminProcedure
    .input(z.object({ userId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const database = await getDb();
      if (!database) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Banco indisponível." });
      const lifted = await unblockUser(database, input.userId, ctx.user.id);
      return { lifted };
    }),

  /**
   * Delete a user by ID (with confirmation).
   */
  deleteUser: adminProcedure
    .input(z.object({ userId: z.number() }))
    .mutation(async ({ input, ctx }) => {
      // Prevent admin from deleting themselves
      if (input.userId === ctx.user.id) {
        throw new Error("Você não pode excluir sua própria conta.");
      }
      const user = await getUserById(input.userId);
      if (!user) throw new Error("Usuário não encontrado.");
      if (user.role === "admin") throw new Error("Não é possível excluir outro administrador.");
      const { mode } = await deleteUserById(input.userId);
      // `anonymized`: a conta tinha histórico financeiro, que é conservado; a conta é desativada com os dados pessoais removidos ou pseudonimizados (não é anonimização integral).
      return { success: true, deletedUser: user.name || user.email, mode };
    }),

  /**
   * Real-time monitoring: active rooms, online players, recent online matches,
   * active tournaments, and aggregate counters.
   */
  monitoring: adminProcedure.query(async () => {
    return getAdminMonitoring();
  }),
});
