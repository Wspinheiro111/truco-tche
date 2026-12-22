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
import {
  authRateLimiter,
  formatWait,
  rateLimitKeyForRequest,
  RateLimitUnavailableError,
  type RateLimitBucket,
  type RateLimitReservation,
} from './authRateLimit';
import * as db from './db';
import { storageDelete, storagePut } from './storage';
import { AvatarImageError, processAvatarUpload, AVATAR_MAX_INPUT_BYTES } from './avatarImage';
import { avatarFileExists, deleteAvatarFile, maybeSweepOrphanAvatars } from './avatarStorage';
import { processPasswordResetJobs } from './passwordResetJobs';
import {
  canSendEmail,
  getPublicAppUrl,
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
/** A regra da senha atual. O PIN antigo (6 dígitos) nunca passa nela. */
export function meetsPasswordPolicy(value: string): boolean {
  return value.length >= 8 && value.trim().length > 0;
}
const newPassword = passwordInput.refine(meetsPasswordPolicy, 'Crie uma senha com pelo menos 8 caracteres.');
const tokenSchema = z.string().regex(/^[a-f0-9]{64}$/, 'Link inválido. Abra o link completo que chegou no seu e-mail.');

// A mesma mensagem para senha errada e para e-mail sem conta, sem contar tentativas
// restantes: nada na resposta diz se o e-mail tem cadastro.
const INVALID_CREDENTIALS = 'E-mail ou senha incorretos. Se sua conta é do tempo do PIN, entre com o PIN para criar a senha nova.';
const RATE_LIMIT_UNAVAILABLE = 'Não foi possível conferir o acesso agora. Tente de novo em instantes.';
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

/** "12×3", "12 × 3" ou "12x3" → [12, 3] (0 a 30); qualquer outra coisa → null. */
export function parseLocalMatchScore(score: string): [number, number] | null {
  const m = /^\s*(\d{1,2})\s*[×xX]\s*(\d{1,2})\s*$/.exec(score);
  if (!m) return null;
  const a = Number(m[1]);
  const b = Number(m[2]);
  return a <= 30 && b <= 30 ? [a, b] : null;
}

/**
 * Placar final de uma partida contra a máquina (P2-005 da auditoria geral de 2026-12-07):
 * o texto precisa ser legível; os números valem só se forem os mesmos do texto, um número
 * sozinho não é completado pelo texto, e o resultado precisa bater com o placar final. Devolve os números a gravar ou a
 * mensagem do erro.
 */
export function resolveLocalMatchScore(input: {
  result: 'win' | 'lose';
  score: string;
  scorePlayer?: number;
  scoreOpponent?: number;
}): { scorePlayer: number; scoreOpponent: number } | { error: string } {
  // O texto precisa ser legível sempre, venham ou não os números (P2-033-01 do parecer do GPT).
  const parsed = parseLocalMatchScore(input.score);
  if (!parsed) return { error: 'Placar inválido.' };
  const hasP = input.scorePlayer !== undefined;
  const hasO = input.scoreOpponent !== undefined;
  if (hasP !== hasO) return { error: 'Informe os dois números do placar.' };
  if (hasP && hasO && (parsed[0] !== input.scorePlayer || parsed[1] !== input.scoreOpponent)) {
    return { error: 'O placar em texto não corresponde aos números.' };
  }
  const [scorePlayer, scoreOpponent] = parsed;
  const validOutcome = input.result === 'win' ? scorePlayer > scoreOpponent : scorePlayer < scoreOpponent;
  if (!validOutcome) return { error: 'O resultado deve ser compatível com o placar.' };
  return { scorePlayer, scoreOpponent };
}

type StatsTotals = { wins: number; losses: number; scored: number; sumPlayer: number; sumOpponent: number };
const roundedAverage = (sum: number, count: number) => (count > 0 ? Math.round(sum / count) : null);

/**
 * Painel do perfil. A linha do tempo usa as listas (as mais recentes). Os indicadores usam
 * `totals`, calculados no banco sobre todas as partidas (P2-006); sem `totals`, saem das
 * próprias listas, como antes.
 */
export function buildProfileDashboard(
  userId: number,
  localMatches: LocalProfileMatch[],
  onlineMatches: OnlineProfileMatch[],
  totals?: { local: StatsTotals; online: StatsTotals },
) {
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
  if (totals) {
    const wins = totals.local.wins + totals.online.wins;
    const losses = totals.local.losses + totals.online.losses;
    const total = wins + losses;
    const scored = totals.local.scored + totals.online.scored;
    return {
      stats: {
        wins,
        losses,
        total,
        winRate: total ? Math.round((wins / total) * 100) : 0,
        onlineMatches: totals.online.wins + totals.online.losses,
        averageScore: roundedAverage(totals.local.sumPlayer + totals.online.sumPlayer, scored),
        averageOpponentScore: roundedAverage(totals.local.sumOpponent + totals.online.sumOpponent, scored),
      },
      recentMatches: matches.slice(0, 25),
    };
  }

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

/**
 * E-mail confirmado: só quando o jogador abriu o link de confirmação. A mesma regra vale
 * para todos os tipos de conta. O login externo (OAuth da Manus) não informa se o
 * provedor conferiu o e-mail, então entrar pelo Google não conta como confirmação.
 */
export function isEmailVerified(user: Pick<User, 'emailVerifiedAt'>): boolean {
  return Boolean(user.emailVerifiedAt);
}

/**
 * Depois de um erro ao vincular a foto nova, descobre o que de fato ficou no banco: 'linked' (a transação foi
 * efetivada), 'deleted' (não foi; o arquivo novo foi apagado com a linha travada) ou 'unknown' (o banco não
 * respondeu; o arquivo fica para a varredura).
 */
export async function reconcileAvatarAfterError(key: string): Promise<'linked' | 'deleted' | 'unknown'> {
  try {
    const outcome = await db.deleteAvatarIfUnlinked(key, storageDelete);
    return outcome === 'linked' ? 'linked' : 'deleted';
  } catch (error) {
    console.error('[Avatar] Não deu para conferir o vínculo depois do erro; o arquivo fica para a varredura:', error instanceof Error ? error.message : error);
    return 'unknown';
  }
}

/**
 * P2-89-R3-01: a janela de edição diz para qual conta foi aberta. Se a sessão deste navegador já é de outra conta
 * (login em outra aba), nada é feito: CONFLICT, antes do limite de envios e de qualquer gravação. O id esperado é só
 * uma precondição: a conta alterada é sempre a da sessão (ctx.user.id).
 */
export const expectedUserIdSchema = z.number().int().positive();
export function assertExpectedUser(ctxUserId: number, expectedUserId: number): void {
  if (ctxUserId !== expectedUserId) {
    throw new TRPCError({ code: 'CONFLICT', message: 'A conta deste navegador mudou. Feche e abra o perfil de novo.' });
  }
}

/**
 * A conta foi excluída (ou só desativada) com este pedido, já autenticado, em curso: nada foi gravado. A resposta é a de
 * quem não tem mais sessão, a mesma das compras (pilasRouter). Qualquer outro erro segue como veio.
 */
export function rethrowAccountInactive(error: unknown): never {
  if (error instanceof db.AccountInactiveError) {
    throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Sessão encerrada. Entre de novo para continuar.' });
  }
  throw error;
}

/** Endereço público da foto de perfil (rota do armazenamento), ou null sem foto. */
export function avatarUrlOf(user: Pick<User, 'avatarKey'>): string | null {
  return user.avatarKey ? `/manus-storage/${user.avatarKey}` : null;
}

/**
 * Telefone com DDD: vazio, ou 10 (fixo) / 11 (celular com 9) dígitos, DDD de 11 a 99. Devolve "(53) 99999-0000".
 * Aceita máscara, espaços e o prefixo +55; devolve null se não for um telefone brasileiro válido.
 */
export function normalizeBrazilPhone(raw: string): string | null {
  let digits = raw.replace(/\D/g, '');
  if ((digits.length === 12 || digits.length === 13) && digits.startsWith('55')) digits = digits.slice(2);
  if (digits.length !== 10 && digits.length !== 11) return null;
  if (Number(digits.slice(0, 2)) < 11) return null;
  if (digits.length === 11 && digits[2] !== '9') return null;
  if (digits.length === 10 && !/[2-5]/.test(digits[2])) return null; // fixo começa em 2 a 5
  const number = digits.slice(2);
  const cut = number.length - 4;
  return `(${digits.slice(0, 2)}) ${number.slice(0, cut)}-${number.slice(cut)}`;
}

/** As 27 unidades da federação. */
export const BRAZIL_UFS = ['AC', 'AL', 'AP', 'AM', 'BA', 'CE', 'DF', 'ES', 'GO', 'MA', 'MT', 'MS', 'MG', 'PA', 'PB', 'PR', 'PE', 'PI', 'RJ', 'RN', 'RS', 'RO', 'RR', 'SC', 'SP', 'SE', 'TO'] as const;
const ufSchema = z.enum(BRAZIL_UFS, { error: 'Escolha o estado na lista.' });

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
    avatarUrl: avatarUrlOf(user),
  };
}

type EmailDelivery = 'sent' | 'not_configured' | 'failed';
function deliveryStatus(result: EmailResult): EmailDelivery {
  if (result.ok) return 'sent';
  return result.reason === 'not_configured' ? 'not_configured' : 'failed';
}

/** Reserva uma tentativa. Sem o contador compartilhado, em produção, o pedido é recusado. */
async function reserveAttempt(bucket: RateLimitBucket, id: string): Promise<RateLimitReservation> {
  try {
    return await authRateLimiter.reserve(bucket, id);
  } catch (error) {
    if (error instanceof RateLimitUnavailableError) {
      throw new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: RATE_LIMIT_UNAVAILABLE });
    }
    throw error;
  }
}

async function rateLimited(bucket: RateLimitBucket, id: string | null, message: (wait: string) => string) {
  if (id === null) return;
  const { wait } = await reserveAttempt(bucket, id);
  if (wait > 0) throw new TRPCError({ code: 'TOO_MANY_REQUESTS', message: message(formatWait(wait)) });
}

/** Derruba as sessões em tempo real do jogador (nesta instância na hora; nas outras pelo banco). */
async function dropRealtimeSessions(userId: number) {
  const { disconnectUserSockets } = await import('./socketServer');
  disconnectUserSockets(userId);
}

/**
 * Abre a sessão deste aparelho. `user` precisa trazer o openId e a versão das sessões
 * que a própria operação viu ou gravou (nunca uma leitura feita depois, que pode já ser
 * de outra operação): se a conta mudou no meio, o cookie nasce vencido, nunca o contrário.
 */
async function startSession(ctx: { req: Request; res: Response }, user: Pick<User, 'openId' | 'name' | 'sessionVersion'>) {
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
        if (error instanceof db.EmailInUseError || (error.cause ?? error).code === 'ER_DUP_ENTRY') throw duplicate();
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
      // acerta a senha devolve as reservas, só na janela em que elas foram contadas.
      const reservations: RateLimitReservation[] = [];
      const releaseAll = () => Promise.all(reservations.map(reservation => authRateLimiter.release(reservation)));
      if (ip !== null) {
        const ipReservation = await reserveAttempt('loginFailuresPerIp', ip);
        if (ipReservation.wait > 0) {
          throw new TRPCError({
            code: 'TOO_MANY_REQUESTS',
            message: `Muitas tentativas erradas a partir desta rede. Aguarde ${formatWait(ipReservation.wait)} e tente de novo.`,
          });
        }
        reservations.push(ipReservation);
      }
      // O bloqueio por e-mail vale igual para e-mail com ou sem conta.
      const emailReservation = await reserveAttempt('loginFailuresPerEmail', email).catch(async error => {
        await releaseAll();
        throw error;
      });
      if (emailReservation.wait > 0) {
        await releaseAll();
        throw new TRPCError({
          code: 'TOO_MANY_REQUESTS',
          message: `Muitas tentativas erradas com este e-mail. Aguarde ${formatWait(emailReservation.wait)} ou crie uma nova senha em "Esqueci minha senha".`,
        });
      }
      reservations.push(emailReservation);

      const user = await db.getUserByEmail(email);
      // Sem conta (ou conta sem senha), compara contra um hash qualquer: o mesmo tempo de uma senha errada.
      const passwordOk = user?.passwordHash
        ? await bcrypt.compare(input.password, user.passwordHash)
        : (await bcrypt.compare(input.password, DUMMY_PASSWORD_HASH), false);
      if (!user || !passwordOk) {
        throw new TRPCError({ code: 'UNAUTHORIZED', message: INVALID_CREDENTIALS });
      }

      await releaseAll();

      // Credencial do tempo do PIN (ou qualquer uma fora da regra atual): o hash continua
      // valendo para provar quem é, uma vez, mas não abre sessão. O jogador recebe aqui
      // um link de uso único, preso a esta conta, para criar a senha nova na hora. Não
      // depende de e-mail, então funciona também com o Resend fora do ar.
      if (!meetsPasswordPolicy(input.password)) {
        const upgradeToken = generateToken();
        // O link só sai se a credencial conferida acima ainda for a da conta (e a versão
        // das sessões a mesma): uma senha trocada no meio do caminho vence o PIN.
        const issued = await db.createPinUpgradeToken(user.id, hashToken(upgradeToken), {
          passwordHash: user.passwordHash!,
          sessionVersion: user.sessionVersion ?? 0,
        });
        if (!issued) {
          throw new TRPCError({ code: 'UNAUTHORIZED', message: INVALID_CREDENTIALS });
        }
        return {
          success: false as const,
          requiresPasswordUpgrade: true as const,
          upgradeToken,
          message: 'Seu PIN antigo ainda vale só para esta troca. Crie agora uma senha com pelo menos 8 caracteres.',
        };
      }

      await db.updateUserLastSignedIn(user.id);
      await startSession(ctx, user);
      return { success: true as const, user: publicUser(user) };
    }),

  /**
   * Envia o link de nova senha (ou da primeira senha, para quem só entrava pelo Google).
   * A resposta sai depois de gravar o pedido, antes de procurar a conta, e não espera o
   * Resend: é a mesma, no mesmo tempo, com ou sem cadastro.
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
          message: 'O envio de e-mails ainda não está ativo no Truco Meu Galo. Fale com o suporte para recuperar o acesso.',
        });
      }

      // O pedido fica gravado antes da resposta, para qualquer e-mail; a busca da conta, o
      // link e o Resend acontecem depois, e são retomados se o servidor cair no meio.
      await db.enqueuePasswordResetJob(email);
      void processPasswordResetJobs().catch(error => {
        console.error('[Auth] Falha ao processar pedidos de nova senha:', error instanceof Error ? error.message : error);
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
      if (!await db.getPasswordResetToken(tokenHash)) throw invalidToken();

      const passwordHash = await bcrypt.hash(input.newPassword, 10);
      const reset = await db.resetLocalCredential(tokenHash, passwordHash);
      if (reset === null) throw invalidToken();

      // A troca de senha subiu a versão das sessões: os outros aparelhos saem (HTTP e tempo
      // real) e este aparelho entra de novo, com o openId e a versão que a própria troca
      // gravou. Se outra operação mexeu na conta depois, este cookie já nasce vencido.
      // O contador de senhas erradas segue a própria janela: zerá-lo apagaria também
      // tentativas de outros pedidos em andamento.
      await dropRealtimeSessions(reset.userId);
      await startSession(ctx, reset);
      const user = await db.getUserById(reset.userId);
      if (!user) throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Conta não encontrada.' });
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
        // P2-005: texto e números do placar coerentes entre si e com o resultado.
        const resolved = resolveLocalMatchScore(value);
        if ('error' in resolved) {
          ctx.addIssue({ code: 'custom', message: resolved.error, path: ['score'] });
        }
      })
    )
    .mutation(async ({ input, ctx }) => {
      const resolved = resolveLocalMatchScore(input);
      if ('error' in resolved) throw new TRPCError({ code: 'BAD_REQUEST', message: resolved.error });
      await db.insertMatch({
        userId: ctx.user.id,
        result: input.result,
        score: input.score,
        scorePlayer: resolved.scorePlayer,
        scoreOpponent: resolved.scoreOpponent,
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
      // A lista mostra as 200 mais recentes; os totais contam todas as partidas do período (P2-006).
      // Lista e totais usam o mesmo início de período e a mesma leitura (P3-033-02).
      const { matches: matchList, totals } = await db.getMatchHistoryWithTotals(ctx.user.id, input.period);

      const wins = totals.wins;
      const losses = totals.losses;
      const total = wins + losses;
      const winRate = total > 0 ? Math.round((wins / total) * 100) : 0;
      const avgScorePlayer = roundedAverage(totals.sumPlayer, totals.scored);
      const avgScoreOpponent = roundedAverage(totals.sumOpponent, totals.scored);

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
      avatarUrl: avatarUrlOf(ctx.user),
      createdAt: ctx.user.createdAt,
    };
  }),

  /** Edita nome, telefone, estado e cidade da própria conta. E-mail e senha têm fluxos próprios. */
  updateProfile: protectedProcedure
    .input(z.object({
      name: displayText(100).pipe(z.string().min(2, 'Informe seu nome com pelo menos 2 letras.')),
      phone: z.string().trim().max(30, 'Confira o telefone.').optional(),
      state: ufSchema.nullable().optional(),
      city: displayText(100).nullable().optional(),
      expectedUserId: expectedUserIdSchema,
    }))
    .mutation(async ({ input, ctx }) => {
      assertExpectedUser(ctx.user.id, input.expectedUserId);
      let phone: string | null | undefined;
      if (input.phone !== undefined) {
        phone = input.phone === '' ? null : normalizeBrazilPhone(input.phone);
        if (phone === null && input.phone !== '') {
          throw new TRPCError({ code: 'BAD_REQUEST', message: 'Confira o telefone: informe o DDD e o número (celular com 9 dígitos).' });
        }
      }
      await db.updateUserProfile(ctx.user.id, {
        name: input.name,
        phone,
        state: input.state === undefined ? undefined : (input.state || null),
        city: input.city === undefined ? undefined : (input.city || null),
      }).catch(rethrowAccountInactive);
      const fresh = await db.getUserById(ctx.user.id);
      return { success: true, user: publicUser(fresh ?? ctx.user) };
    }),

  /**
   * Troca a foto de perfil. Recebe um JPEG em base64 (o app reduz para ~256 px, mas o servidor não confia nisso):
   * o limite de envios é reservado ANTES de decodificar e gravar; a imagem é decodificada, recortada, reduzida e
   * recodificada aqui (sem EXIF); a troca no banco trava a linha da conta, então envios e remoções simultâneos
   * entram um de cada vez; depois de um erro do banco, o vínculo é reconciliado antes de apagar qualquer arquivo; a
   * foto anterior é apagada depois.
   */
  uploadAvatar: protectedProcedure
    .input(z.object({
      imageBase64: z.string().min(100).max(Math.ceil(AVATAR_MAX_INPUT_BYTES * 4 / 3) + 8),
      expectedUserId: expectedUserIdSchema,
    }))
    .mutation(async ({ input, ctx }) => {
      assertExpectedUser(ctx.user.id, input.expectedUserId);
      await rateLimited('avatarUploadPerUser', String(ctx.user.id), wait =>
        `Você trocou a foto muitas vezes em pouco tempo. Tente de novo em ${wait}.`);
      await rateLimited('avatarUploadPerIp', rateLimitKeyForRequest(ctx.req), wait =>
        `Muitas fotos enviadas desta rede em pouco tempo. Tente de novo em ${wait}.`);
      let jpeg: Buffer;
      try {
        jpeg = processAvatarUpload(input.imageBase64);
      } catch (error) {
        if (error instanceof AvatarImageError) throw new TRPCError({ code: 'BAD_REQUEST', message: error.message });
        throw error;
      }
      const key = `avatars/${ctx.user.id}-${crypto.randomBytes(8).toString('hex')}.jpg`;
      await storagePut(key, jpeg, 'image/jpeg');
      let previousKey: string | null;
      try {
        previousKey = await db.replaceUserAvatar(ctx.user.id, key, { fileExists: avatarFileExists });
      } catch (error) {
        // P2-89-R2-03: um erro aqui não prova que a transação não foi efetivada (a conexão pode cair depois do
        // COMMIT e antes da resposta). Reconcilia com a linha travada, que espera a transação anterior terminar:
        // se a foto nova ficou vinculada, o envio deu certo; se não, o arquivo é apagado com a mesma trava; se nem
        // isso for possível, o arquivo fica para a varredura, que também confere o vínculo com trava.
        const outcome = await reconcileAvatarAfterError(key);
        if (outcome === 'linked') {
          // A foto anterior não é conhecida aqui; desvinculada, ela é recolhida pela varredura.
          maybeSweepOrphanAvatars();
          return { success: true, avatarUrl: `/manus-storage/${key}` };
        }
        if (error instanceof db.AvatarFileMissingError) {
          throw new TRPCError({ code: 'CONFLICT', message: 'Não foi possível salvar a foto. Envie de novo.' });
        }
        throw error;
      }
      if (previousKey !== key) await deleteAvatarFile(previousKey);
      maybeSweepOrphanAvatars();
      return { success: true, avatarUrl: `/manus-storage/${key}` };
    }),

  /** Tira a foto: a conta deixa de apontar para ela (o endereço antigo passa a dar 404) e o arquivo é apagado. */
  removeAvatar: protectedProcedure
    .input(z.object({ expectedUserId: expectedUserIdSchema }))
    .mutation(async ({ input, ctx }) => {
      assertExpectedUser(ctx.user.id, input.expectedUserId);
      const previousKey = await db.replaceUserAvatar(ctx.user.id, null);
      await deleteAvatarFile(previousKey);
      maybeSweepOrphanAvatars();
      return { success: true };
    }),

  /** Perfil completo com indicadores persistidos e linha do tempo de partidas. */
  profileDashboard: protectedProcedure.query(async ({ ctx }) => {
    // Listas e totais na mesma foto do banco (P3-033-03); os certificados de campeão ficam à parte.
    const [snapshot, championTournaments] = await Promise.all([
      db.getProfileMatchSnapshot(ctx.user.id),
      db.getChampionTournamentHistory(ctx.user.id),
    ]);
    const { localMatches, onlineMatches, localTotals, onlineTotals } = snapshot;
    const dashboard = buildProfileDashboard(ctx.user.id, localMatches, onlineMatches, { local: localTotals, online: onlineTotals });
    return {
      profile: {
        id: ctx.user.id,
        name: ctx.user.name,
        email: ctx.user.email,
        state: ctx.user.state,
        city: ctx.user.city,
        phone: ctx.user.phone,
        avatarUrl: avatarUrlOf(ctx.user),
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
      // Ranking oficial: só partidas online gravadas pelo servidor (P1-001).
      const ranking = await db.getRanking(input);
      return ranking;
    }),

  /**
   * Ranking contra a máquina: partidas locais informadas pelo navegador, não verificadas
   * pelo servidor. Separado do ranking oficial (decisão do Will, 2026-12-07).
   */
  machineRanking: publicProcedure
    .input(
      z.object({
        state: z.string().length(2).regex(NO_MARKUP).optional(),
        city: displayText(100).optional(),
      })
    )
    .query(async ({ input }) => db.getMachineRanking(input)),
});
