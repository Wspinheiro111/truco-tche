/**
 * Tournament tRPC router
 * Handles all tournament lifecycle: creation, match results, bracket advancement, history.
 */
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { protectedProcedure, router } from "./_core/trpc";
import {
  getTournamentById, getActiveTournament,
  getTournamentHistory, updateTournamentProgress, abandonActiveTournaments, startBracketAtomic,
  saveTournamentMatch, getTournamentMatches,
  generateFirstRound, generateNextRound, isRoundComplete, getBracketChampion,
  BracketData, BracketPlayer, recordAiRound, AiRoundError, BracketSupersededError, startAIAtomic,
} from "./tournamentDb";

// ─── Shared schemas ───────────────────────────────────────────────────────────

const bracketPlayerSchema = z.object({
  id: z.number(),
  name: z.string(),
  avatar: z.string(),
  seed: z.number(),
});

export const tournamentRouter = router({

  /**
   * Start a new AI tournament (Torneio dos Piquetes).
   * Abandons any existing active tournament first.
   * opponentIds: ordered array of AI character IDs to face.
   */
  startAI: protectedProcedure
    .input(z.object({
      name: z.string().min(1).max(100).default("Torneio dos Piquetes"),
      opponentIds: z.array(z.string()).min(1).max(20),
      prizeCoins: z.number().int().min(0).default(0),
      /** Aparelho e ordem do pedido nele, na mesma numeração da criação de chave: uma
       *  criação mais antiga que outra já gravada do mesmo aparelho é recusada com CONFLICT. */
      clientId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).optional(),
      clientSeq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      // Abandono do anterior e inserção numa transação só, serializada por conta e na
      // ordem do aparelho (ver startAIAtomic).
      let tournament;
      try {
        tournament = await startAIAtomic(ctx.user.id, {
          name: input.name,
          type: "ai",
          status: "active",
          totalRounds: input.opponentIds.length,
          currentRound: 0,
          wins: 0,
          losses: 0,
          prizeCoins: input.prizeCoins,
          opponentIds: JSON.stringify(input.opponentIds),
        }, { clientId: input.clientId, clientSeq: input.clientSeq });
      } catch (e) {
        if (e instanceof BracketSupersededError) {
          throw new TRPCError({ code: "CONFLICT", message: e.message, cause: { superseded: true } });
        }
        console.error("[tournament.startAI]", e);
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Erro ao criar torneio." });
      }

      return { tournamentId: tournament.id, tournament };
    }),

  /**
   * Start a new bracket tournament (human players).
   * Players list must include the current user as player[0].
   */
  startBracket: protectedProcedure
    .input(z.object({
      name: z.string().min(1).max(100).default("Torneio Gaúcho"),
      players: z.array(bracketPlayerSchema).min(2).max(16),
      /** Identidade desta tentativa de criação, gerada pelo cliente. Um reenvio com a mesma
       *  identidade devolve a chave já criada em vez de criar outra. */
      requestId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).optional(),
      /** Aparelho (página) e ordem do pedido nele. Uma criação mais antiga que outra já
       *  gravada do mesmo aparelho é recusada com CONFLICT, sem abandonar nada. */
      clientId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).optional(),
      clientSeq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const firstRound = generateFirstRound(input.players);
      const bracketData: BracketData = {
        players: input.players,
        rounds: [firstRound],
        currentRoundIdx: 0,
        ...(input.requestId ? { requestId: input.requestId } : {}),
        ...(input.clientId && input.clientSeq !== undefined ? { clientId: input.clientId, clientSeq: input.clientSeq } : {}),
      };

      // Total rounds = log2(players.length) for power-of-2 brackets
      const totalRounds = Math.ceil(Math.log2(input.players.length));

      // Busca da identidade, abandono do anterior e inserção numa transação só,
      // serializada por conta (ver startBracketAtomic).
      let out;
      try {
        out = await startBracketAtomic(ctx.user.id, {
          values: {
            name: input.name,
            type: "bracket",
            status: "active",
            totalRounds,
            currentRound: 0,
            wins: 0,
            losses: 0,
            prizeCoins: input.players.length * 50,
          },
          bracketData,
        });
      } catch (e) {
        if (e instanceof BracketSupersededError) {
          throw new TRPCError({ code: "CONFLICT", message: e.message, cause: { superseded: true } });
        }
        console.error("[tournament.startBracket]", e);
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Erro ao criar torneio." });
      }

      return { tournamentId: out.tournament.id, tournament: out.tournament, bracketData: out.bracketData, duplicate: out.duplicate };
    }),

  /**
   * Get the current active tournament for the logged-in user.
   * Returns null if no active tournament exists.
   */
  getActive: protectedProcedure.query(async ({ ctx }) => {
    const tournament = await getActiveTournament(ctx.user.id);
    if (!tournament) return null;

    const tournamentMatches = await getTournamentMatches(tournament.id);

    let bracketData: BracketData | null = null;
    if (tournament.type === "bracket" && tournament.bracketData) {
      try { bracketData = JSON.parse(tournament.bracketData); } catch { /* ignore */ }
    }

    let opponentIds: string[] = [];
    if (tournament.type === "ai" && tournament.opponentIds) {
      try { opponentIds = JSON.parse(tournament.opponentIds); } catch { /* ignore */ }
    }

    return { tournament, matches: tournamentMatches, bracketData, opponentIds };
  }),

  /**
   * Record the result of a match in the active tournament.
   * For AI tournaments: advances to next round automatically.
   * For bracket tournaments: updates the bracket state.
   */
  recordMatchResult: protectedProcedure
    .input(z.object({
      tournamentId: z.number().int(),
      result: z.enum(["win", "lose"]),
      score: z.string().max(20),
      scorePlayer: z.number().int().min(0).max(30).optional(),
      scoreOpponent: z.number().int().min(0).max(30).optional(),
      opponentName: z.string().max(100).optional(),
      opponentAvatar: z.string().max(10).optional(),
      durationSeconds: z.number().int().optional(),
      /** For bracket: roundIndex and matchIndex to update */
      roundIndex: z.number().int().min(0).optional(),
      matchIndex: z.number().int().min(0).optional(),
      /** For bracket: the winner player object */
      winnerPlayer: bracketPlayerSchema.optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const tournament = await getTournamentById(input.tournamentId);
      if (!tournament) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Torneio não encontrado." });
      }
      if (tournament.userId !== ctx.user.id) {
        throw new TRPCError({ code: "FORBIDDEN", message: "Acesso negado." });
      }

      // ── AI Tournament: uma gravação atômica por rodada (ver recordAiRound) ──
      if (tournament.type === "ai") {
        if (input.roundIndex === undefined) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Informe a rodada do torneio." });
        }
        try {
          return await recordAiRound(ctx.user.id, tournament.id, {
            roundIndex: input.roundIndex,
            matchIndex: input.matchIndex,
            result: input.result,
            score: input.score,
            scorePlayer: input.scorePlayer,
            scoreOpponent: input.scoreOpponent,
            opponentName: input.opponentName,
            opponentAvatar: input.opponentAvatar,
            durationSeconds: input.durationSeconds,
          });
        } catch (e) {
          if (e instanceof AiRoundError) throw new TRPCError({ code: e.code, message: e.message });
          throw e;
        }
      }

      if (tournament.status !== "active") {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Este torneio já foi encerrado." });
      }

      // Save the match record
      await saveTournamentMatch({
        tournamentId: tournament.id,
        userId: ctx.user.id,
        roundIndex: input.roundIndex ?? tournament.currentRound,
        matchIndex: input.matchIndex ?? 0,
        result: input.result,
        score: input.score,
        scorePlayer: input.scorePlayer ?? null,
        scoreOpponent: input.scoreOpponent ?? null,
        opponentName: input.opponentName ?? null,
        opponentAvatar: input.opponentAvatar ?? null,
        durationSeconds: input.durationSeconds ?? null,
      });

      const isWin = input.result === "win";
      const newWins = tournament.wins + (isWin ? 1 : 0);
      const newLosses = tournament.losses + (isWin ? 0 : 1);

      // ── Bracket Tournament ──
      if (tournament.type === "bracket") {
        if (!tournament.bracketData) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Dados do bracket não encontrados." });
        }

        let bracketData: BracketData;
        try { bracketData = JSON.parse(tournament.bracketData); }
        catch { throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Erro ao ler bracket." }); }

        const roundIdx = input.roundIndex ?? bracketData.currentRoundIdx;
        const matchIdx = input.matchIndex ?? 0;
        const round = bracketData.rounds[roundIdx];

        if (!round || !round.matches[matchIdx]) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Partida não encontrada no bracket." });
        }

        // Update the match winner
        if (input.winnerPlayer) {
          round.matches[matchIdx].winner = input.winnerPlayer;
          round.matches[matchIdx].score = input.score;
        }

        // Check if round is complete → generate next round
        let newStatus: "active" | "completed" = "active";
        let champion: BracketPlayer | null = null;

        if (isRoundComplete(round)) {
          champion = getBracketChampion(bracketData);
          if (champion) {
            newStatus = "completed";
          } else {
            const nextRound = generateNextRound(round);
            if (nextRound) {
              bracketData.rounds.push(nextRound);
              bracketData.currentRoundIdx = bracketData.rounds.length - 1;
            }
          }
        }

        const coinsAwarded = newStatus === "completed"
          ? Math.floor(tournament.prizeCoins * newWins / Math.max(1, tournament.totalRounds))
          : undefined;

        await updateTournamentProgress(tournament.id, {
          currentRound: bracketData.currentRoundIdx,
          wins: newWins,
          losses: newLosses,
          status: newStatus,
          bracketData,
          ...(newStatus === "completed" ? { coinsAwarded, completedAt: new Date() } : {}),
        });

        return {
          status: newStatus,
          bracketData,
          champion,
          wins: newWins,
          losses: newLosses,
          coinsAwarded,
        };
      }

      return { status: "active" };
    }),

  /**
   * Abandon the current active tournament.
   */
  abandon: protectedProcedure.mutation(async ({ ctx }) => {
    await abandonActiveTournaments(ctx.user.id);
    return { success: true };
  }),

  /**
   * Get tournament history for the logged-in user.
   */
  history: protectedProcedure
    .input(z.object({ limit: z.number().int().min(1).max(50).default(10) }))
    .query(async ({ input, ctx }) => {
      const history = await getTournamentHistory(ctx.user.id, input.limit);
      return history.map(t => ({
        id: t.id,
        name: t.name,
        type: t.type,
        totalRounds: t.totalRounds,
        wins: t.wins,
        losses: t.losses,
        coinsAwarded: t.coinsAwarded,
        isChampion: t.wins === t.totalRounds,
        completedAt: t.completedAt,
      }));
    }),

  /**
   * Get detailed matches for a specific tournament.
   */
  getMatches: protectedProcedure
    .input(z.object({ tournamentId: z.number().int() }))
    .query(async ({ input, ctx }) => {
      const tournament = await getTournamentById(input.tournamentId);
      if (!tournament || tournament.userId !== ctx.user.id) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Torneio não encontrado." });
      }
      return getTournamentMatches(input.tournamentId);
    }),
});
