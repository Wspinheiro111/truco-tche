import { COOKIE_NAME, ONE_YEAR_MS } from "@shared/const";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { getSessionCookieOptions } from "./_core/cookies";
import type { TrpcContext } from "./_core/context";
import { sdk } from "./_core/sdk";
import { ENV } from "./_core/env";
import { GOOGLE_LINK_COOKIE, GOOGLE_LINK_TTL_MS, signGoogleLinkIntent } from "./_core/googleLink";
import { encodeOAuthState, isTrustedOAuthOrigin, newOAuthNonce, OAUTH_CALLBACK_PATH, OAUTH_STATE_COOKIE, OAUTH_STATE_TTL_MS, signOAuthStateCookie } from "./_core/oauthState";
import { systemRouter } from "./_core/systemRouter";
import { publicProcedure, protectedProcedure, router } from "./_core/trpc";
import { legalRouter } from "./legal";
import { localAuthRouter } from "./localAuth";
import { tournamentRouter } from "./tournamentRouter";
import { sponsorRouter } from "./sponsorRouter";
import { muralRouter } from "./muralRouter";
import { birthdayRouter } from "./birthdayRouter";
import { adminRouter } from "./adminRouter";
import { pilasRouter } from "./pilasRouter";
import { friendsRouter } from "./friendsRouter";
import { rulesTestRouter } from "./rulesTestRouter";
import { pushRouter } from "./pushRouter";
import { notificationsRouter } from "./notificationsRouter";
import { getOnlineMatchHistory, getTournamentBracket, unlinkGoogleAccount } from "./db";

/**
 * Endereço do login externo (OAuth da Manus), montado com as variáveis do servidor.
 * O index.html não lê import.meta.env, então pede este endereço por tRPC.
 *
 * Cada ida ganha um nonce de uso único: vai no `state` e fica num cookie httpOnly
 * deste navegador (veja oauthState.ts). A origem de retorno precisa ser uma das
 * configuradas no servidor; a que o navegador informa só é usada se estiver na lista.
 */
/**
 * O "Entrar com Google" de hoje passa pelo login da Manus: precisa de OAUTH_SERVER_URL e
 * VITE_APP_ID. Fora da Manus (VPS) os dois faltam, e o botão só levaria a um erro.
 */
export function isGoogleLoginConfigured(env: Pick<typeof ENV, "oAuthServerUrl" | "appId"> = ENV): boolean {
  return env.oAuthServerUrl.trim() !== "" && env.appId.trim() !== "";
}

async function startOAuthLogin(ctx: TrpcContext, origin: string): Promise<{ url: string; nonce: string }> {
  if (!isTrustedOAuthOrigin(origin)) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'Endereço de retorno não permitido para o login.' });
  }
  const nonce = newOAuthNonce();
  ctx.res.cookie(OAUTH_STATE_COOKIE, await signOAuthStateCookie(nonce), { ...getSessionCookieOptions(ctx.req), maxAge: OAUTH_STATE_TTL_MS });
  const oauthPortalUrl = process.env.VITE_OAUTH_PORTAL_URL ?? 'https://manus.im';
  const appId = process.env.VITE_APP_ID ?? '';
  const redirectUri = `${new URL(origin).origin}${OAUTH_CALLBACK_PATH}`;
  const url = new URL(`${oauthPortalUrl}/app-auth`);
  url.searchParams.set('appId', appId);
  url.searchParams.set('redirectUri', redirectUri);
  url.searchParams.set('state', encodeOAuthState(redirectUri, nonce));
  url.searchParams.set('type', 'signIn');
  return { url: url.toString(), nonce };
}

/**
 * O que `auth.me` devolve (P2-001; rodada 2, P2-039-01): lista explícita de campos, não "tudo menos o hash".
 * Uma coluna nova na tabela de contas não sai para o cliente sem entrar aqui. Ficam de fora o hash da senha,
 * as tentativas de login e o bloqueio (`failedLoginAttempts`, `lockedUntil`), a versão da sessão e o `openId`.
 * Quem usa: o hook `useAuth` (cliente React), que lê `name` e `email`; o jogo usa `localAuth.profile`.
 */
export type AuthMeUser = {
  id: number;
  name: string | null;
  email: string | null;
  role: string;
  loginMethod: string | null;
  emailVerified: boolean;
  createdAt: Date;
};

type SessionUser = {
  id: number;
  name: string | null;
  email: string | null;
  role: string;
  loginMethod: string | null;
  emailVerifiedAt?: Date | null;
  createdAt: Date;
};

export function toAuthMeUser(user: SessionUser | null): AuthMeUser | null {
  if (!user) return null;
  return {
    id: user.id,
    name: user.name ?? null,
    email: user.email ?? null,
    role: user.role,
    loginMethod: user.loginMethod ?? null,
    emailVerified: Boolean(user.emailVerifiedAt),
    createdAt: user.createdAt,
  };
}

export const appRouter = router({
  system: systemRouter,
  auth: router({
    // P2-001 (auditoria geral 2026-12-07): o hash da senha nunca sai do servidor, nem para o titular; só os
    // campos listados em toAuthMeUser saem (P2-039-01).
    me: publicProcedure.query(opts => toAuthMeUser(opts.ctx.user)),
    logout: publicProcedure.mutation(({ ctx }) => {
      const cookieOptions = getSessionCookieOptions(ctx.req);
      ctx.res.clearCookie(COOKIE_NAME, { ...cookieOptions, maxAge: -1 });
      return { success: true } as const;
    }),
    /**
     * Returns the Manus OAuth login URL built from server env vars.
     * Used by index.html (which cannot access import.meta.env) to render
     * the "Entrar com Google" and "Entrar com Manus" social login buttons.
     * The client passes its own origin so the redirect URI is always correct.
     */
    /** Se o "Entrar com Google" funciona neste servidor (o cliente troca o botão por um aviso se não). */
    googleLoginEnabled: publicProcedure.query(() => ({ enabled: isGoogleLoginConfigured() })),

    loginUrl: publicProcedure
      .input(z.object({ origin: z.string().url() }))
      .query(async ({ ctx, input }) => ({
        url: (await startOAuthLogin(ctx, input.origin)).url,
      })),

    /**
     * Começa o vínculo com o Google a pedido do dono logado na conta local: grava o
     * pedido assinado num cookie httpOnly de 10 minutos e devolve o endereço do login
     * externo. Sem esse pedido, a volta do Google nunca liga contas pelo e-mail.
     */
    startGoogleLink: protectedProcedure
      .input(z.object({ origin: z.string().url() }))
      .mutation(async ({ ctx, input }) => {
        if (ctx.user.googleLinked || ctx.user.loginMethod !== 'local') {
          throw new TRPCError({ code: 'BAD_REQUEST', message: 'Esta conta já está ligada a um login externo.' });
        }
        if (!ctx.user.email || !ctx.user.emailVerifiedAt) {
          throw new TRPCError({ code: 'BAD_REQUEST', message: 'Confirme seu e-mail pelo link que enviamos antes de vincular o Google.' });
        }
        const { url, nonce } = await startOAuthLogin(ctx, input.origin);
        const intent = await signGoogleLinkIntent(ctx.user, nonce);
        ctx.res.cookie(GOOGLE_LINK_COOKIE, intent, { ...getSessionCookieOptions(ctx.req), maxAge: GOOGLE_LINK_TTL_MS });
        return { url };
      }),

    /**
     * Returns whether the current user has a Google account linked.
     * Used by the Conta screen to show the link/unlink button.
     */
    linkStatus: protectedProcedure.query(({ ctx }) => ({
      googleLinked: ctx.user.googleLinked ?? false,
      loginMethod: ctx.user.loginMethod,
      email: ctx.user.email,
    })),

    /**
     * Unlinks Google from the current user's account.
     * Restores the local:email openId format and clears googleLinked.
     * Only available if the user has a password (so they can still log in).
     */
    unlinkGoogle: protectedProcedure.mutation(async ({ ctx }) => {
      if (!ctx.user.passwordHash) {
        throw new Error('Não é possível desvincular: sua conta não tem senha. Crie uma senha em "Esqueci minha senha" antes de desvincular o Google.');
      }
      // A sessão que pede é conferida de novo dentro da transação: openId e versão do
      // cookie (ctx.user acabou de ser conferido contra ele). Se ela foi revogada antes
      // da trava, nada muda e nenhuma sessão nova sai.
      const unlinked = await unlinkGoogleAccount(ctx.user.id, {
        openId: ctx.user.openId,
        sessionVersion: ctx.user.sessionVersion ?? 0,
      });
      if (unlinked.outcome === 'stale') {
        throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Sua sessão mudou enquanto o pedido era feito. Entre de novo e tente outra vez.' });
      }
      if (unlinked.outcome !== 'unlinked') {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Não foi possível desvincular agora. Crie uma senha em "Esqueci minha senha" e tente de novo.' });
      }
      // A identidade mudou e a versão das sessões subiu: as sessões e os sockets antigos
      // (inclusive de outros aparelhos) caem. Este aparelho continua logado com uma
      // sessão nova, já na conta local.
      const { disconnectUserSockets } = await import('./socketServer');
      disconnectUserSockets(ctx.user.id);
      const sessionToken = await sdk.createSessionToken(unlinked.openId, {
        name: ctx.user.name || '',
        expiresInMs: ONE_YEAR_MS,
        sessionVersion: unlinked.sessionVersion,
      });
      ctx.res.cookie(COOKIE_NAME, sessionToken, { ...getSessionCookieOptions(ctx.req), maxAge: ONE_YEAR_MS });
      return { success: true };
    }),
  }),
  localAuth: localAuthRouter,
  legal: legalRouter,
  tournament: tournamentRouter,
  sponsor: sponsorRouter,
  mural: muralRouter,
  birthday: birthdayRouter,
  admin: adminRouter,
  pilas: pilasRouter,
  friends: friendsRouter,
  rulesTests: rulesTestRouter,
  push: pushRouter,
  notifications: notificationsRouter,
  online: router({
    matchHistory: protectedProcedure.query(async ({ ctx }) => {
      return getOnlineMatchHistory(ctx.user.id, 30);
    }),
    tournamentBracket: publicProcedure
      .input(z.object({ tournamentId: z.number().int().positive() }))
      .query(async ({ input }) => {
        return getTournamentBracket(input.tournamentId);
      }),
  }),
});

export type AppRouter = typeof appRouter;
