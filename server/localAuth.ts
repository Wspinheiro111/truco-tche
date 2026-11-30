import { TRPCError } from '@trpc/server';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { z } from 'zod';
import { COOKIE_NAME, ONE_YEAR_MS } from '@shared/const';
import { getSessionCookieOptions } from './_core/cookies';
import { publicProcedure, protectedProcedure, router } from './_core/trpc';
import { sdk } from './_core/sdk';
import * as db from './db';
import { sendPasswordResetEmail } from './email';

const PIN_REGEX = /^\d{6}$/;
const RESET_APP_ORIGIN = process.env.PUBLIC_APP_URL || 'https://novotrucotche.manus.space';
const emailSchema = z.string().trim().max(320).email('Informe um e-mail válido');
const pinSchema = z.string().regex(PIN_REGEX, 'Informe um PIN de 6 dígitos');
const passwordInput = z.string().min(1, 'Informe a senha ou o PIN').max(72)
  .refine(value => !bcrypt.truncates(value), 'A senha deve ter até 72 bytes');
// Nomes e cidades aparecem para outros jogadores; < e > ficam de fora.
const NO_MARKUP = /^[^<>]*$/;
const displayText = (max: number) => z.string().trim().max(max).regex(NO_MARKUP, 'Use apenas letras, números e pontuação simples');
const newPassword = passwordInput.refine(value => value.length >= 8 && value.trim().length > 0,
  'Crie uma senha com pelo menos 8 caracteres');

type LocalProfileMatch = {
  id: number;
  result: 'win' | 'lose';
  score: string | null;
  scorePlayer: number | null;
  scoreOpponent: number | null;
  characterName: string | null;
  characterAvatar: string | null;
  durationSeconds: number | null;
  playedAt: Date;
};

type OnlineProfileMatch = {
  id: number;
  player1Id: number;
  player1Name: string;
  player2Id: number;
  player2Name: string;
  winnerId: number;
  scoreP1: number;
  scoreP2: number;
  mode: string;
  durationSeconds: number | null;
  isWalkover: boolean;
  playedAt: Date;
};

export function buildProfileDashboard(userId: number, localMatches: LocalProfileMatch[], onlineMatches: OnlineProfileMatch[]) {
  const localTimeline = localMatches.map(match => ({
    id: `local-${match.id}`,
    source: 'ia' as const,
    result: match.result,
    opponent: match.characterName || 'Desafio contra IA',
    opponentAvatar: match.characterAvatar || '🤠',
    scorePlayer: match.scorePlayer,
    scoreOpponent: match.scoreOpponent,
    scoreLabel: match.score || (match.scorePlayer !== null && match.scoreOpponent !== null ? `${match.scorePlayer} × ${match.scoreOpponent}` : '—'),
    durationSeconds: match.durationSeconds,
    isWalkover: false,
    playedAt: match.playedAt,
  }));

  const onlineTimeline = onlineMatches.map(match => {
    const isPlayer1 = match.player1Id === userId;
    return {
      id: `online-${match.id}`,
      source: 'online' as const,
      result: match.winnerId === userId ? 'win' as const : 'lose' as const,
      opponent: isPlayer1 ? match.player2Name : match.player1Name,
      opponentAvatar: '🌐',
      scorePlayer: isPlayer1 ? match.scoreP1 : match.scoreP2,
      scoreOpponent: isPlayer1 ? match.scoreP2 : match.scoreP1,
      scoreLabel: `${isPlayer1 ? match.scoreP1 : match.scoreP2} × ${isPlayer1 ? match.scoreP2 : match.scoreP1}`,
      durationSeconds: match.durationSeconds,
      isWalkover: match.isWalkover,
      mode: match.mode,
      playedAt: match.playedAt,
    };
  });

  const matches = [...localTimeline, ...onlineTimeline]
    .sort((a, b) => b.playedAt.getTime() - a.playedAt.getTime());
  const wins = matches.filter(match => match.result === 'win').length;
  const losses = matches.filter(match => match.result === 'lose').length;
  const scored = matches.filter(match => match.scorePlayer !== null && match.scoreOpponent !== null);

  return {
    stats: {
      wins,
      losses,
      total: matches.length,
      winRate: matches.length ? Math.round((wins / matches.length) * 100) : 0,
      onlineMatches: onlineTimeline.length,
      averageScore: scored.length ? Math.round(scored.reduce((sum, match) => sum + (match.scorePlayer ?? 0), 0) / scored.length) : null,
      averageOpponentScore: scored.length ? Math.round(scored.reduce((sum, match) => sum + (match.scoreOpponent ?? 0), 0) / scored.length) : null,
    },
    recentMatches: matches.slice(0, 25),
  };
}

/** Generates a cryptographically secure reset token */
function generateResetToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

export const localAuthRouter = router({
  register: publicProcedure
    .input(z.object({
      name: displayText(100).pipe(z.string().min(2)),
      email: emailSchema,
      phone: z.string().max(20).optional(),
      state: z.string().length(2).regex(NO_MARKUP).optional(),
      city: displayText(100).optional(),
    }).and(z.union([z.object({ password: newPassword }), z.object({ pin: pinSchema })])))
    .mutation(async ({ input, ctx }) => {
      const email = input.email.toLowerCase();

      // Check if email already exists
      const existing = await db.getUserByEmail(email);
      if (existing) {
        throw new TRPCError({
          code: 'CONFLICT',
          message: 'Este e-mail já está cadastrado. Entre ou recupere seu acesso.',
        });
      }

      const pinHash = await bcrypt.hash('password' in input ? input.password : input.pin, 10);
      const user = await db.createLocalUser({
        name: input.name,
        email,
        phone: input.phone,
        state: input.state,
        city: input.city,
        pinHash,
      }).catch(error => {
        if ((error.cause ?? error).code === 'ER_DUP_ENTRY') {
          throw new TRPCError({ code: 'CONFLICT', message: 'Este e-mail já está cadastrado. Entre ou recupere seu acesso.' });
        }
        throw error;
      });

      if (!user) {
        throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Erro ao criar conta.' });
      }

      // Create session
      const token = await sdk.createSessionToken(user.openId, { name: user.name || '' });
      const cookieOptions = getSessionCookieOptions(ctx.req);
      ctx.res.cookie(COOKIE_NAME, token, {
        ...cookieOptions,
        maxAge: ONE_YEAR_MS,
      });

      return {
        success: true,
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          phone: user.phone,
          state: user.state,
          city: user.city,
          role: user.role,
        },
      };
    }),

  login: publicProcedure
    .input(z.object({ email: emailSchema }).and(
      z.union([z.object({ password: passwordInput }), z.object({ pin: pinSchema })])
    ))
    .mutation(async ({ input, ctx }) => {
      const email = input.email.toLowerCase();
      const user = await db.getUserByEmail(email);

      if (!user || !user.pinHash) {
        // Return generic message to avoid user enumeration
        throw new TRPCError({
          code: 'UNAUTHORIZED',
          message: 'E-mail, senha ou PIN incorretos.',
        });
      }

      // Sugestão 2: Check if account is locked
      const lockStatus = db.checkAccountLocked(user);
      if (lockStatus.locked && lockStatus.until) {
        const minutesLeft = Math.ceil((lockStatus.until.getTime() - Date.now()) / 60000);
        throw new TRPCError({
          code: 'TOO_MANY_REQUESTS',
          message: `Conta temporariamente bloqueada por muitas tentativas incorretas. Tente novamente em ${minutesLeft} minuto${minutesLeft > 1 ? 's' : ''}.`,
        });
      }

      const valid = await bcrypt.compare('password' in input ? input.password : input.pin, user.pinHash);
      if (!valid) {
        // Sugestão 2: Record failed attempt
        const result = await db.recordFailedLogin(user.id);
        const attemptsLeft = Math.max(0, 5 - (result?.attempts ?? 1));
        const lockMsg = attemptsLeft === 0
          ? ' Conta bloqueada por 15 minutos.'
          : ` ${attemptsLeft} tentativa${attemptsLeft !== 1 ? 's' : ''} restante${attemptsLeft !== 1 ? 's' : ''}.`;

        throw new TRPCError({
          code: 'UNAUTHORIZED',
          message: `E-mail, senha ou PIN incorretos.${lockMsg}`,
        });
      }

      // Successful login: reset failed attempts counter
      await db.updateUserLastSignedIn(user.id);

      // Create session
      const token = await sdk.createSessionToken(user.openId, { name: user.name || '' });
      const cookieOptions = getSessionCookieOptions(ctx.req);
      ctx.res.cookie(COOKIE_NAME, token, {
        ...cookieOptions,
        maxAge: ONE_YEAR_MS,
      });

      return {
        success: true,
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          phone: user.phone,
          state: user.state,
          city: user.city,
          role: user.role,
        },
      };
    }),

  /**
   * Request PIN reset
   * Sugestão 1: Token is sent via email, NOT returned in the response body
   * Sugestão 3: Token is persisted in the database (not in-memory Map)
   */
  forgotPin: publicProcedure
    .input(z.object({
      email: emailSchema,
    }))
    .mutation(async ({ input }) => {
      const email = input.email.toLowerCase();
      const user = await db.getUserByEmail(email);

      // Always return success to avoid user enumeration
      if (!user?.pinHash) {
        return {
          success: true,
          message: 'Se o e-mail estiver cadastrado, você receberá as instruções em breve.',
        };
      }

      // Sugestão 3: Generate token and persist in database
      const token = generateResetToken();
      await db.createPinResetToken(user.id, token);

      // Sugestão 1: Send token via email (not in response body)
      const emailSent = await sendPasswordResetEmail(
        user.email!,
        user.name ?? 'Jogador',
        token,
        RESET_APP_ORIGIN,
      );

      if (!emailSent) {
        console.error('[Auth] Não foi possível enviar o e-mail de recuperação.');
      }

      return {
        success: true,
        message: 'Se o e-mail estiver cadastrado, você receberá as instruções em breve.',
        // Token is NOT returned here — only sent via email
      };
    }),

  resetPin: publicProcedure
    .input(z.object({ resetToken: z.string().regex(/^[a-f0-9]{64}$/) }).and(
      z.union([z.object({ newPassword }), z.object({ newPin: pinSchema })])
    ))
    .mutation(async ({ input, ctx }) => {
      const entry = await db.getPinResetToken(input.resetToken);
      const invalidToken = () => new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Link inválido ou expirado. Solicite um novo.',
      });
      if (!entry) throw invalidToken();

      const pinHash = await bcrypt.hash('newPassword' in input ? input.newPassword : input.newPin, 10);
      if (!await db.resetLocalCredential(entry.userId, input.resetToken, pinHash)) throw invalidToken();

      const user = await db.getUserById(entry.userId);
      if (!user) {
        throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Usuário não encontrado.' });
      }

      // Auto-login after reset
      const token = await sdk.createSessionToken(user.openId, { name: user.name || '' });
      const cookieOptions = getSessionCookieOptions(ctx.req);
      ctx.res.cookie(COOKIE_NAME, token, {
        ...cookieOptions,
        maxAge: ONE_YEAR_MS,
      });

      return { success: true };
    }),

  /**
   * Save a match result for the logged-in user
   * Sugestão 5: Accepts scorePlayer and scoreOpponent as integers
   */
  saveMatch: protectedProcedure
    .input(
      z.object({
        result: z.enum(['win', 'lose']),
        score: z.string().max(20),
        scorePlayer: z.number().int().min(0).max(30).optional(),
        scoreOpponent: z.number().int().min(0).max(30).optional(),
        characterName: z.string().max(100).optional(),
        characterAvatar: z.string().max(10).optional(),
        durationSeconds: z.number().int().min(0).max(86_400).optional(),
      }).superRefine((value, ctx) => {
        if (value.scorePlayer === undefined || value.scoreOpponent === undefined) return;
        const validOutcome = value.result === 'win'
          ? value.scorePlayer > value.scoreOpponent
          : value.scorePlayer < value.scoreOpponent;
        if (!validOutcome) {
          ctx.addIssue({ code: 'custom', message: 'O resultado deve ser compatível com o placar.', path: ['result'] });
        }
      })
    )
    .mutation(async ({ input, ctx }) => {
      await db.insertMatch({
        userId: ctx.user.id,
        result: input.result,
        score: input.score,
        scorePlayer: input.scorePlayer ?? null,
        scoreOpponent: input.scoreOpponent ?? null,
        characterName: input.characterName ?? null,
        characterAvatar: input.characterAvatar ?? null,
        durationSeconds: input.durationSeconds ?? null,
      });
      return { success: true };
    }),

  /**
   * Get match history for the logged-in user
   */
  history: protectedProcedure
    .input(
      z.object({
        period: z.enum(['day', 'week', 'month', 'year', 'all']).default('all'),
      })
    )
    .query(async ({ input, ctx }) => {
      const matchList = await db.getMatchHistory(ctx.user.id, input.period);

      const wins = matchList.filter(m => m.result === 'win').length;
      const losses = matchList.filter(m => m.result === 'lose').length;
      const total = matchList.length;
      const winRate = total > 0 ? Math.round((wins / total) * 100) : 0;

      // Sugestão 5: Calculate average scores from integer fields
      const matchesWithScores = matchList.filter(m => m.scorePlayer !== null && m.scoreOpponent !== null);
      const avgScorePlayer = matchesWithScores.length > 0
        ? Math.round(matchesWithScores.reduce((s, m) => s + (m.scorePlayer ?? 0), 0) / matchesWithScores.length)
        : null;
      const avgScoreOpponent = matchesWithScores.length > 0
        ? Math.round(matchesWithScores.reduce((s, m) => s + (m.scoreOpponent ?? 0), 0) / matchesWithScores.length)
        : null;

      return {
        matches: matchList,
        stats: { wins, losses, total, winRate, avgScorePlayer, avgScoreOpponent },
      };
    }),

  /**
   * Get current user profile (for local auth users)
   */
  profile: protectedProcedure.query(async ({ ctx }) => {
    return {
      id: ctx.user.id,
      name: ctx.user.name,
      email: ctx.user.email,
      phone: ctx.user.phone,
      state: ctx.user.state,
      city: ctx.user.city,
      role: ctx.user.role,
      loginMethod: ctx.user.loginMethod,
      googleLinked: ctx.user.googleLinked ?? false,
      createdAt: ctx.user.createdAt,
    };
  }),

  /** Perfil completo com indicadores persistidos e linha do tempo de partidas. */
  profileDashboard: protectedProcedure.query(async ({ ctx }) => {
    const [localMatches, onlineMatches, championTournaments] = await Promise.all([
      db.getMatchHistory(ctx.user.id, 'all'),
      db.getOnlineMatchHistory(ctx.user.id, 100),
      db.getChampionTournamentHistory(ctx.user.id),
    ]);
    const dashboard = buildProfileDashboard(ctx.user.id, localMatches, onlineMatches);
    return {
      profile: {
        id: ctx.user.id,
        name: ctx.user.name,
        email: ctx.user.email,
        state: ctx.user.state,
        city: ctx.user.city,
        createdAt: ctx.user.createdAt,
      },
      ...dashboard,
      championTournaments,
    };
  }),

  /**
   * Get global ranking with optional filters
   * Sugestão 6: Includes all users (local + OAuth)
   * Sugestão 9: City filter uses case-insensitive comparison
   */
  ranking: publicProcedure
    .input(
      z.object({
        state: z.string().length(2).regex(NO_MARKUP).optional(),
        city: displayText(100).optional(),
      })
    )
    .query(async ({ input }) => {
      const ranking = await db.getRanking(input);
      return ranking;
    }),
});
