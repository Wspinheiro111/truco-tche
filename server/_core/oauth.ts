import { COOKIE_NAME, ONE_YEAR_MS } from "@shared/const";
import type { Express, Request, Response } from "express";
import type { User } from "../../drizzle/schema";
import * as db from "../db";
import { getSessionCookieOptions } from "./cookies";
import { GOOGLE_LINK_COOKIE, readCookie, verifyGoogleLinkIntent, type GoogleLinkIntent } from "./googleLink";
import { decodeOAuthState, isGoogleProvider, isTrustedRedirectUri, OAUTH_STATE_COOKIE, OAUTH_STATE_TTL_MS, verifyOAuthStateCookie } from "./oauthState";
import { sdk } from "./sdk";

function getQueryParam(req: Request, key: string): string | undefined {
  const value = req.query[key];
  return typeof value === "string" ? value : undefined;
}

export type AccountLinkDecision = "none" | "link" | "refuse";

type ExistingAccount = Pick<User, "id" | "openId" | "email" | "loginMethod" | "googleLinked" | "emailVerifiedAt" | "sessionVersion">;

/**
 * O que fazer quando quem volta do login externo tem o e-mail de uma conta local.
 *
 * O OAuth da Manus não informa se o provedor conferiu o e-mail, e o nome do provedor
 * não prova nada. Por isso, ter o mesmo e-mail nunca basta:
 * - "link" só quando o próprio dono pediu o vínculo logado na conta local (pedido
 *   assinado em cookie) e a sessão aberta neste navegador ainda é a mesma conta, na
 *   mesma versão; e a conta local já tem o e-mail confirmado pelo link do Truco Meu Galo;
 * - "refuse" em qualquer outro caso com conta local do mesmo e-mail: não liga e não abre sessão;
 * - "none" quando não há conta local a ligar (conta nova ou o mesmo Google de sempre).
 */
export function decideAccountLink(
  existing: ExistingAccount | undefined,
  userInfo: { openId: string },
  intent: GoogleLinkIntent | null,
  sessionUser: Pick<User, "id" | "sessionVersion"> | null,
): AccountLinkDecision {
  if (!existing || existing.openId === userInfo.openId) return "none";
  if (existing.loginMethod !== "local" || existing.googleLinked) return "none";
  const authenticated = intent !== null
    && sessionUser !== null
    && intent.userId === existing.id
    && sessionUser.id === existing.id
    && intent.openId === existing.openId
    && intent.email === existing.email
    && intent.sessionVersion === existing.sessionVersion
    && sessionUser.sessionVersion === existing.sessionVersion;
  return authenticated && existing.emailVerifiedAt ? "link" : "refuse";
}

async function currentSessionUser(req: Request): Promise<User | null> {
  try {
    return await sdk.authenticateRequest(req);
  } catch {
    return null;
  }
}

/** Para onde vai quem volta sem um `state` válido para este navegador (ida vencida, de outro navegador ou repetida). */
export const OAUTH_EXPIRED_REDIRECT = "/?conta=login-expirado";

/** Para onde vai quem volta do login externo com um e-mail que já é de outra conta do Truco Meu Galo. */
export const EMAIL_IN_USE_REDIRECT = "/?conta=email-em-uso";

export function registerOAuthRoutes(app: Express) {
  app.get("/api/oauth/callback", async (req: Request, res: Response) => {
    const code = getQueryParam(req, "code");
    const state = getQueryParam(req, "state");

    if (!code || !state) {
      res.status(400).json({ error: "code and state are required" });
      return;
    }

    // O estado da ida e o pedido de vínculo valem para uma volta só.
    const cookieOptions = getSessionCookieOptions(req);
    const stateNonce = await verifyOAuthStateCookie(readCookie(req.headers.cookie, OAUTH_STATE_COOKIE));
    const intent = await verifyGoogleLinkIntent(readCookie(req.headers.cookie, GOOGLE_LINK_COOKIE));
    res.clearCookie(OAUTH_STATE_COOKIE, { ...cookieOptions, maxAge: -1 });
    res.clearCookie(GOOGLE_LINK_COOKIE, { ...cookieOptions, maxAge: -1 });

    // O endereço de retorno precisa ser o callback deste app numa origem configurada.
    const parsed = decodeOAuthState(state);
    if (!isTrustedRedirectUri(parsed.redirectUri)) {
      res.status(400).json({ error: "invalid state" });
      return;
    }
    // Login CSRF: a volta precisa ser da ida que começou neste navegador.
    if (!parsed.nonce || !stateNonce || parsed.nonce !== stateNonce) {
      res.redirect(302, intent ? "/?conta=vinculo-recusado" : OAUTH_EXPIRED_REDIRECT);
      return;
    }

    try {
      // Repetição: cada ida vale uma vez só, em qualquer instância.
      if (!await db.consumeOneTimeKey(`oauth-state:${stateNonce}`, OAUTH_STATE_TTL_MS)) {
        res.redirect(302, intent ? "/?conta=vinculo-recusado" : OAUTH_EXPIRED_REDIRECT);
        return;
      }
      // Um pedido de vínculo só vale para a ida que ele mesmo abriu.
      const linkIntent = intent && intent.nonce === stateNonce ? intent : null;
      if (intent && !linkIntent) {
        res.redirect(302, "/?conta=vinculo-recusado");
        return;
      }

      const tokenResponse = await sdk.exchangeCodeForToken(code, state);
      const userInfo = await sdk.getUserInfo(tokenResponse.accessToken);

      if (!userInfo.openId) {
        res.status(400).json({ error: "openId missing from user info" });
        return;
      }

      const email = userInfo.email ? userInfo.email.toLowerCase() : null;
      const existingLocalUser = email ? await db.getUserByEmail(email) : undefined;
      const sessionUser = linkIntent ? await currentSessionUser(req) : null;
      // O vínculo é com o Google: outro provedor da Manus nunca liga contas.
      const decision = linkIntent && !isGoogleProvider(userInfo)
        ? "refuse"
        : decideAccountLink(existingLocalUser, userInfo, linkIntent, sessionUser);

      // Quem pediu o vínculo volta sempre para a própria conta: se não deu para ligar
      // (outro e-mail ou outro provedor, sessão trocada, conta mudou no meio), não abre outra sessão.
      if (linkIntent && decision !== "link") {
        res.redirect(302, "/?conta=vinculo-recusado");
        return;
      }
      if (decision === "refuse") {
        res.redirect(302, "/?conta=entre-com-senha");
        return;
      }

      let accountLinked = false;
      if (decision === "link" && existingLocalUser && linkIntent) {
        const result = await db.linkGoogleAccount(existingLocalUser.id, userInfo.openId, {
          openId: linkIntent.openId,
          email: linkIntent.email,
          sessionVersion: linkIntent.sessionVersion,
        });
        if (result !== "linked") {
          console.warn(`[OAuth] Vínculo recusado para a conta id=${existingLocalUser.id} (${result})`);
          res.redirect(302, "/?conta=vinculo-recusado");
          return;
        }
        accountLinked = true;
        // As sessões e os sockets antigos desta conta caem (a versão subiu no vínculo).
        const { disconnectUserSockets } = await import("../socketServer");
        disconnectUserSockets(existingLocalUser.id);
        console.log(`[OAuth] Conta Google ligada à conta local id=${existingLocalUser.id}`);
      }

      // Grava o jogador do login externo. Se o e-mail informado mudou, a confirmação
      // anterior, os links pendentes e as sessões antigas deixam de valer.
      // Depois de um vínculo, a conta precisa estar exatamente na versão que ele gravou
      // (a do pedido + 1): se outra operação mexeu nela no meio, nenhuma sessão sai.
      // Um e-mail que já é de outra conta não vai para esta (nem abre sessão).
      let signedUser: Awaited<ReturnType<typeof db.syncOAuthUser>>;
      try {
        signedUser = await db.syncOAuthUser({
          openId: userInfo.openId,
          name: userInfo.name || null,
          email,
          loginMethod: userInfo.loginMethod ?? userInfo.platform ?? 'google',
          ...(accountLinked && linkIntent ? { expectedSessionVersion: linkIntent.sessionVersion + 1 } : {}),
        });
      } catch (error) {
        if (error instanceof db.EmailInUseError) {
          console.warn("[OAuth] Login externo recusado: o e-mail informado já é de outra conta.");
          res.redirect(302, EMAIL_IN_USE_REDIRECT);
          return;
        }
        if (error instanceof db.StaleSessionError) {
          res.redirect(302, OAUTH_EXPIRED_REDIRECT);
          return;
        }
        throw error;
      }
      if (signedUser.emailChanged) {
        const { disconnectUserSockets } = await import("../socketServer");
        disconnectUserSockets(signedUser.id);
      }
      const sessionToken = await sdk.createSessionToken(userInfo.openId, {
        name: userInfo.name || "",
        expiresInMs: ONE_YEAR_MS,
        sessionVersion: signedUser.sessionVersion,
      });

      res.cookie(COOKIE_NAME, sessionToken, { ...cookieOptions, maxAge: ONE_YEAR_MS });

      // Redirect with a flag so the frontend can show a "conta vinculada" toast
      res.redirect(302, accountLinked ? "/?linked=google" : "/");
    } catch (error) {
      console.error("[OAuth] Callback failed", error);
      res.status(500).json({ error: "OAuth callback failed" });
    }
  });
}
