import { TRPCError } from '@trpc/server';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { COOKIE_NAME, ONE_YEAR_MS } from '@shared/const';
import type { User } from '../drizzle/schema';
import { getSessionCookieOptions } from './_core/cookies';
import { publicProcedure, protectedProcedure, router } from './_core/trpc';
import { sdk } from './_core/sdk';
import { authRateLimiter, formatWait, rateLimitKeyForRequest, type RateLimitBucket } from './authRateLimit';
import * as db from './db';
import {
  canSendEmail,
  getPublicAppUrl,
  sendPasswordResetEmail,
  sendVerificationEmail,
  sendWelcomeEmail,
  type EmailResult,
} from './email';

const emailSchema = z.string({ error: 'Informe seu e-mail.' }).trim()
  .min(1, 'Informe seu e-mail.')
  .max(320, 'Este e-mail é longo demais.')
  .email('Confira o e-mail: ele precisa ter o formato nome@provedor.com.');
const passwordInput = z.string({ error: 'Informe sua senha.' })
  .min(1, 'Informe sua senha.')
  .max(72, 'A senha pode ter no máximo 72 caracteres.')
  .refine(value => !bcrypt.truncates(value), 'A senha pode ter no máximo 72 bytes (letras com acento contam em dobro).');
// Nomes e cidades aparecem para outros jogadores; < e > ficam de fora.
const NO_MARKUP = /^[^<>]*$/;
const displayText = (max: number) => z.string().trim().max(max, `Use no máximo ${max} caracteres.`)
  .regex(NO_MARKUP, 'Use apenas letras, números e pontuação simples.');
const newPassword = passwordInput.refine(value => value.length >= 8 && value.trim().length > 0,
  'Crie uma senha com pelo menos 8 caracteres.');
const tokenSchema = z.string().regex(/^[a-f0-9]{64}$/, 'Link inválido. Abra o link completo que chegou no seu e-mail.');

// A mesma mensagem para senha errada e para e-mail sem conta, sem contar tentativas
// restantes: nada na resposta diz se o e-mail tem cadastro.
const INVALID_CREDENTIALS = 'E-mail ou senha incorretos. Se sua conta é do tempo do PIN, crie uma senha em "Esqueci minha senha".';
const GENERIC_RESET_MESSAGE = 'Se este e-mail tiver uma conta, enviamos um link para criar uma nova senha. Confira também a caixa de spam.';
// Hash de uma senha qualquer: quando o e-mail não existe, comparar contra ele
// gasta o mesmo tempo de uma senha errada e não revela quais e-mails têm conta.
const DUMMY_PASSWORD_HASH = bcrypt.hashSync('senha-que-nao-existe', 10);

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

/** Token aleatório de 64 caracteres hexadecimais, para links de e-mail. */
function generateToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

/** E-mail confirmado pelo link, ou conta que entrou pelo Google (e-mail já verificado lá). */
export function isEmailVerified(user: Pick<User, 'emailVerifiedAt' | 'loginMethod'>): boolean {
  return Boolean(user.emailVerifiedAt) || (user.loginMethod !== null && user.loginMethod !== 'local');
}

function publicUser(user: User) {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    phone: user.phone,
    state: user.state,
    city: user.city,
    role: user.role,
    emailVerified: isEmailVerified(user),
  };
}

type EmailDelivery = 'sent' | 'not_configured' | 'failed';
function deliveryStatus(result: EmailResult): EmailDelivery {
  if (result.ok) return 'sent';
  return result.reason === 'not_configured' ? 'not_configured' : 'failed';
}

async function rateLimited(bucket: RateLimitBucket, id: string | null, message: (wait: string) => string) {
  if (id === null) return;
  const wait = await authRateLimiter.consume(bucket, id);
  if (wait > 0) throw new TRPCError({ code: 'TOO_MANY_REQUESTS', message: message(formatWait(wait)) });
}

/** Derruba as sessões em tempo real do jogador (nesta instância na hora; nas outras pelo banco). */
async function dropRealtimeSessions(userId: number) {
  const { disconnectUserSockets } = await import('./socketServer');
  disconnectUserSockets(userId);
}

/**
 * Gera e envia o link de nova senha, fora da resposta ao jogador: quem pede recebe a
 * mesma resposta, no mesmo tempo, tenha o e-mail conta ou não. Conta que só entrava
 * pelo Google recebe o mesmo link, para criar a primeira senha.
 */
async function deliverPasswordResetLink(email: string): Promise<void> {
  const user = await db.getUserByEmail(email);
  if (!user?.email) return;
  const token = generateToken();
  await db.createPasswordResetToken(user.id, hashToken(token));
  const result = await sendPasswordResetEmail(user.email, user.name ?? 'Jogador', token, getPublicAppUrl(), !user.passwordHash);
  if (!result.ok) console.error('[Auth] O e-mail de nova senha não foi enviado.');
}

async function startSession(ctx: { req: Request; res: Response }, user: User) {
  const token = await sdk.createSessionToken(user.openId, {
    name: user.name || '',
    sessionVersion: user.sessionVersion ?? 0,
  });
  ctx.res.cookie(COOKIE_NAME, token, { ...getSessionCookieOptions(ctx.req), maxAge: ONE_YEAR_MS });
}

async function sendVerificationLink(user: User): Promise<EmailDelivery> {
  if (!user.email) return 'failed';
  const token = generateToken();
  await db.createEmailVerificationToken(user.id, user.email, hashToken(token));
  return deliveryStatus(await sendVerificationEmail(user.email, user.name ?? 'Jogador', token, getPublicAppUrl()));
}

export const localAuthRouter = router({
  register: publicProcedure
    .input(z.object({
      name: displayText(100).pipe(z.string().min(2, 'Informe seu nome com pelo menos 2 letras.')),
      email: emailSchema,
      phone: z.string().max(20, 'Confira o telefone: use no máximo 20 caracteres.').optional(),
      state: z.string().length(2, 'Escolha o estado na lista.').regex(NO_MARKUP).optional(),
      city: displayText(100).optional(),
      password: newPassword,
    }))
    .mutation(async ({ input, ctx }) => {
      await rateLimited('registerPerIp', rateLimitKeyForRequest(ctx.req), wait =>
        `Muitos cadastros saíram desta rede em pouco tempo. Tente de novo em ${wait}.`);
      const email = input.email.toLowerCase();
      const duplicate = () => new TRPCError({
        code: 'CONFLICT',
        message: 'Este e-mail já tem conta. Entre com sua senha ou use "Esqueci minha senha".',
      });

      if (await db.getUserByEmail(email)) throw duplicate();

      const passwordHash = await bcrypt.hash(input.password, 10);
      const user = await db.createLocalUser({
        name: input.name,
        email,
        phone: input.phone,
        state: input.state,
        city: input.city,
        passwordHash,
      }).catch(error => {
        if ((error.cause ?? error).code === 'ER_DUP_ENTRY') throw duplicate();
        throw error;
      });

      if (!user) {
        throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Não foi possível criar a conta agora. Tente de novo em instantes.' });
      }

      const verificationEmail = await sendVerificationLink(user).catch(error => {
        console.error('[Auth] Falha ao preparar a confirmação de e-mail:', error);
        return 'failed' as const;
      });

      await startSession(ctx, user);
      return { success: true, user: publicUser(user), verificationEmail };
    }),

  login: publicProcedure
    .input(z.object({ email: emailSchema, password: passwordInput }))
    .mutation(async ({ input, ctx }) => {
      const ip = rateLimitKeyForRequest(ctx.req);
      const email = input.email.toLowerCase();

      // Cada tentativa é reservada antes do bcrypt, de forma atômica e no banco: pedidos
      // simultâneos (nesta ou em outra instância) não passam juntos pelo limite. Quem
      // acerta a senha devolve a reserva.
      if (ip !== null) {
        const ipWait = await authRateLimiter.consume('loginFailuresPerIp', ip);
        if (ipWait > 0) {
          throw new TRPCError({
            code: 'TOO_MANY_REQUESTS',
            message: `Muitas tentativas erradas a partir desta rede. Aguarde ${formatWait(ipWait)} e tente de novo.`,
          });
        }
      }
      // O bloqueio por e-mail vale igual para e-mail com ou sem conta.
      const emailWait = await authRateLimiter.consume('loginFailuresPerEmail', email);
      if (emailWait > 0) {
        if (ip !== null) await authRateLimiter.release('loginFailuresPerIp', ip);
        throw new TRPCError({
          code: 'TOO_MANY_REQUESTS',
          message: `Muitas tentativas erradas com este e-mail. Aguarde ${formatWait(emailWait)} ou crie uma nova senha em "Esqueci minha senha".`,
        });
      }

      const user = await db.getUserByEmail(email);
      // Sem conta (ou conta sem senha), compara contra um hash qualquer: o mesmo tempo de uma senha errada.
      const passwordOk = user?.passwordHash
        ? await bcrypt.compare(input.password, user.passwordHash)
        : (await bcrypt.compare(input.password, DUMMY_PASSWORD_HASH), false);
      if (!user || !passwordOk) {
        throw new TRPCError({ code: 'UNAUTHORIZED', message: INVALID_CREDENTIALS });
      }

      await Promise.all([
        ip !== null ? authRateLimiter.release('loginFailuresPerIp', ip) : undefined,
        authRateLimiter.clear('loginFailuresPerEmail', email),
      ]);
      await db.updateUserLastSignedIn(user.id);
      await startSession(ctx, user);
      return { success: true, user: publicUser(user) };
    }),

  /**
   * Envia o link de nova senha (ou da primeira senha, para quem só entrava pelo Google).
   * A resposta sai antes de procurar a conta e não espera o Resend: é a mesma, no mesmo
   * tempo, com ou sem cadastro.
   */
  requestPasswordReset: publicProcedure
    .input(z.object({ email: emailSchema }))
    .mutation(async ({ input, ctx }) => {
      const email = input.email.toLowerCase();
      await rateLimited('passwordResetPerIp', rateLimitKeyForRequest(ctx.req), wait =>
        `Muitos pedidos de nova senha a partir desta rede. Tente de novo em ${wait}.`);
      await rateLimited('passwordResetPerEmail', email, wait =>
        `Já enviamos alguns links para este e-mail. Confira a caixa de entrada e o spam, ou peça de novo em ${wait}.`);

      // Falta de configuração vale para qualquer e-mail: avisar antes de procurar a conta
      // não revela quem tem cadastro.
      if (!canSendEmail()) {
        throw new TRPCError({
          code: 'SERVICE_UNAVAILABLE',
          message: 'O envio de e-mails ainda não está ativo no Truco Tchê. Fale com o suporte para recuperar o acesso.',
        });
      }

      void deliverPasswordResetLink(email).catch(error => {
        console.error('[Auth] Falha ao preparar o link de nova senha:', error instanceof Error ? error.message : error);
      });
      return { success: true, message: GENERIC_RESET_MESSAGE };
    }),

  resetPassword: publicProcedure
    .input(z.object({ resetToken: tokenSchema, newPassword }))
    .mutation(async ({ input, ctx }) => {
      await rateLimited('tokenChecksPerIp', rateLimitKeyForRequest(ctx.req), wait =>
        `Muitas tentativas com links de e-mail. Tente de novo em ${wait}.`);
      const invalidToken = () => new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Este link de nova senha venceu ou já foi usado. Peça um novo em "Esqueci minha senha".',
      });
      const tokenHash = hashToken(input.resetToken);
      const entry = await db.getPasswordResetToken(tokenHash);
      if (!entry) throw invalidToken();

      const passwordHash = await bcrypt.hash(input.newPassword, 10);
      if (!await db.resetLocalCredential(entry.userId, tokenHash, passwordHash)) throw invalidToken();

      const user = await db.getUserById(entry.userId);
      if (!user) throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Conta não encontrada.' });

      // A troca de senha subiu a versão das sessões: os outros aparelhos saem (HTTP e tempo
      // real), o bloqueio por senhas erradas some, e este aparelho entra de novo.
      await dropRealtimeSessions(user.id);
      if (user.email) await authRateLimiter.clear('loginFailuresPerEmail', user.email);
      await startSession(ctx, user);
      return { success: true, user: publicUser(user) };
    }),

  /** Confirma o e-mail pelo link recebido e manda as boas-vindas. Não exige estar logado. */
  verifyEmail: publicProcedure
    .input(z.object({ token: tokenSchema }))
    .mutation(async ({ input, ctx }) => {
      await rateLimited('tokenChecksPerIp', rateLimitKeyForRequest(ctx.req), wait =>
        `Muitas tentativas com links de e-mail. Tente de novo em ${wait}.`);
      const userId = await db.consumeEmailVerificationToken(hashToken(input.token));
      if (!userId) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Este link de confirmação venceu ou já foi usado. Entre na sua conta e peça um novo.',
        });
      }
      const user = await db.getUserById(userId);
      let welcomeEmail: EmailDelivery = 'failed';
      if (user?.email) {
        welcomeEmail = deliveryStatus(await sendWelcomeEmail(user.email, user.name ?? 'Jogador', user.id, getPublicAppUrl()));
      }
      return { success: true, welcomeEmail, sameAccount: ctx.user?.id === userId };
    }),

  resendVerification: protectedProcedure.mutation(async ({ ctx }) => {
    if (isEmailVerified(ctx.user)) return { alreadyVerified: true, verificationEmail: 'sent' as EmailDelivery };
    await rateLimited('verificationResendPerUser', String(ctx.user.id), wait =>
      `Já reenviamos a confirmação algumas vezes. Confira o spam ou peça de novo em ${wait}.`);
    const verificationEmail = await sendVerificationLink(ctx.user);
    return { alreadyVerified: false, verificationEmail };
  }),

  /** Encerra a sessão em todos os aparelhos, inclusive neste. */
  logoutAllDevices: protectedProcedure.mutation(async ({ ctx }) => {
    await db.bumpSessionVersion(ctx.user.id);
    await dropRealtimeSessions(ctx.user.id);
    ctx.res.clearCookie(COOKIE_NAME, { ...getSessionCookieOptions(ctx.req), maxAge: -1 });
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
      emailVerified: isEmailVerified(ctx.user),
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
