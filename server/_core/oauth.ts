import { COOKIE_NAME, ONE_YEAR_MS } from "@shared/const";
import type { Express, Request, Response } from "express";
import type { User } from "../../drizzle/schema";
import * as db from "../db";
import { getSessionCookieOptions } from "./cookies";
import { GOOGLE_LINK_COOKIE, readCookie, verifyGoogleLinkIntent, type GoogleLinkIntent } from "./googleLink";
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
 *   mesma versão; e a conta local já tem o e-mail confirmado pelo link do Truco Tchê;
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

export function registerOAuthRoutes(app: Express) {
  app.get("/api/oauth/callback", async (req: Request, res: Response) => {
    const code = getQueryParam(req, "code");
    const state = getQueryParam(req, "state");

    if (!code || !state) {
      res.status(400).json({ error: "code and state are required" });
      return;
    }

    // O pedido de vínculo vale para uma volta só.
    const intent = await verifyGoogleLinkIntent(readCookie(req.headers.cookie, GOOGLE_LINK_COOKIE));
    res.clearCookie(GOOGLE_LINK_COOKIE, { ...getSessionCookieOptions(req), maxAge: -1 });

    try {
      const tokenResponse = await sdk.exchangeCodeForToken(code, state);
      const userInfo = await sdk.getUserInfo(tokenResponse.accessToken);

      if (!userInfo.openId) {
        res.status(400).json({ error: "openId missing from user info" });
        return;
      }

      const email = userInfo.email ? userInfo.email.toLowerCase() : null;
      const existingLocalUser = email ? await db.getUserByEmail(email) : undefined;
      const sessionUser = intent ? await currentSessionUser(req) : null;
      const decision = decideAccountLink(existingLocalUser, userInfo, intent, sessionUser);

      // Quem pediu o vínculo volta sempre para a própria conta: se não deu para ligar
      // (outro e-mail no Google, sessão trocada, conta mudou no meio), não abre outra sessão.
      if (intent && decision !== "link") {
        res.redirect(302, "/?conta=vinculo-recusado");
        return;
      }
      if (decision === "refuse") {
        res.redirect(302, "/?conta=entre-com-senha");
        return;
      }

      let accountLinked = false;
      if (decision === "link" && existingLocalUser && intent) {
        const result = await db.linkGoogleAccount(existingLocalUser.id, userInfo.openId, {
          openId: intent.openId,
          email: intent.email,
          sessionVersion: intent.sessionVersion,
        });
        if (result !== "linked") {
          console.warn(`[OAuth] Vínculo recusado para a conta id=${existingLocalUser.id} (${result})`);
          res.redirect(302, "/?conta=vinculo-recusado");
          return;
        }
        accountLinked = true;
        console.log(`[OAuth] Conta Google ligada à conta local id=${existingLocalUser.id}`);
      }

      await db.upsertUser({
        openId: userInfo.openId,
        name: userInfo.name || null,
        email: userInfo.email ?? null,
        loginMethod: userInfo.loginMethod ?? userInfo.platform ?? 'google',
        lastSignedIn: new Date(),
      });

      const signedUser = await db.getUserByOpenId(userInfo.openId);
      const sessionToken = await sdk.createSessionToken(userInfo.openId, {
        name: userInfo.name || "",
        expiresInMs: ONE_YEAR_MS,
        sessionVersion: signedUser?.sessionVersion ?? 0,
      });

      const cookieOptions = getSessionCookieOptions(req);
      res.cookie(COOKIE_NAME, sessionToken, { ...cookieOptions, maxAge: ONE_YEAR_MS });

      // Redirect with a flag so the frontend can show a "conta vinculada" toast
      res.redirect(302, accountLinked ? "/?linked=google" : "/");
    } catch (error) {
      console.error("[OAuth] Callback failed", error);
      res.status(500).json({ error: "OAuth callback failed" });
    }
  });
}
