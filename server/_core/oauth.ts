import { COOKIE_NAME, ONE_YEAR_MS } from "@shared/const";
import type { Express, Request, Response } from "express";
import type { User } from "../../drizzle/schema";
import * as db from "../db";
import { getSessionCookieOptions } from "./cookies";
import { sdk } from "./sdk";

function getQueryParam(req: Request, key: string): string | undefined {
  const value = req.query[key];
  return typeof value === "string" ? value : undefined;
}

/** Provedores que só entregam e-mail confirmado pelo próprio provedor. */
const EMAIL_VERIFYING_PROVIDERS = ["google"];

export function providerVerifiesEmail(loginMethod: string | null | undefined): boolean {
  const method = (loginMethod ?? "").toLowerCase();
  return EMAIL_VERIFYING_PROVIDERS.some(provider => method.includes(provider));
}

export type AccountLinkDecision = "none" | "link" | "link_takeover" | "refuse";

/**
 * O que fazer quando quem entra pelo OAuth tem o e-mail de uma conta local com senha.
 * - Conta local com e-mail confirmado: liga e mantém a senha (o dono provou o e-mail dos dois lados).
 * - Conta local sem e-mail confirmado: liga, mas a senha local é apagada (pode ter sido
 *   cadastrada por outra pessoa para tomar a conta depois). Quem entrou pelo Google provou o e-mail.
 * - Provedor que não garante o e-mail: não liga e não abre sessão.
 */
export function decideAccountLink(
  existing: Pick<User, "openId" | "loginMethod" | "googleLinked" | "emailVerifiedAt"> | undefined,
  userInfo: { openId: string; loginMethod?: string | null; platform?: string | null },
): AccountLinkDecision {
  if (!existing || existing.openId === userInfo.openId) return "none";
  if (existing.loginMethod !== "local" || existing.googleLinked) return "none";
  if (!providerVerifiesEmail(userInfo.loginMethod ?? userInfo.platform)) return "refuse";
  return existing.emailVerifiedAt ? "link" : "link_takeover";
}

export function registerOAuthRoutes(app: Express) {
  app.get("/api/oauth/callback", async (req: Request, res: Response) => {
    const code = getQueryParam(req, "code");
    const state = getQueryParam(req, "state");

    if (!code || !state) {
      res.status(400).json({ error: "code and state are required" });
      return;
    }

    try {
      const tokenResponse = await sdk.exchangeCodeForToken(code, state);
      const userInfo = await sdk.getUserInfo(tokenResponse.accessToken);

      if (!userInfo.openId) {
        res.status(400).json({ error: "openId missing from user info" });
        return;
      }

      // ─── Vinculação com conta local do mesmo e-mail ───────────────────────────
      let finalOpenId = userInfo.openId;
      let accountLinked = false;

      const existingLocalUser = userInfo.email ? await db.getUserByEmail(userInfo.email.toLowerCase()) : undefined;
      const decision = decideAccountLink(existingLocalUser, userInfo);
      if (decision === "refuse") {
        // O provedor não garante que o e-mail é de quem entrou: não liga nem abre sessão.
        res.redirect(302, "/?conta=entre-com-senha");
        return;
      }
      if (existingLocalUser && (decision === "link" || decision === "link_takeover")) {
        await db.linkGoogleAccount(existingLocalUser.id, userInfo.openId, {
          localEmailVerified: decision === "link",
        });
        if (decision === "link_takeover") {
          // A senha local não confirmada foi apagada; quem estava conectado com ela sai.
          const { disconnectUserSockets } = await import("../socketServer");
          disconnectUserSockets(existingLocalUser.id);
        }
        accountLinked = true;
        console.log(`[OAuth] Conta Google ligada à conta local id=${existingLocalUser.id} (${decision})`);
      }

      // Upsert the OAuth user (creates new or updates existing linked account)
      await db.upsertUser({
        openId: finalOpenId,
        name: userInfo.name || null,
        email: userInfo.email ?? null,
        loginMethod: userInfo.loginMethod ?? userInfo.platform ?? 'google',
        lastSignedIn: new Date(),
      });

      const signedUser = await db.getUserByOpenId(finalOpenId);
      const sessionToken = await sdk.createSessionToken(finalOpenId, {
        name: userInfo.name || "",
        expiresInMs: ONE_YEAR_MS,
        sessionVersion: signedUser?.sessionVersion ?? 0,
      });

      const cookieOptions = getSessionCookieOptions(req);
      res.cookie(COOKIE_NAME, sessionToken, { ...cookieOptions, maxAge: ONE_YEAR_MS });

      // Redirect with a flag so the frontend can show a "conta vinculada" toast
      const redirectPath = accountLinked ? "/?linked=google" : "/";
      res.redirect(302, redirectPath);
    } catch (error) {
      console.error("[OAuth] Callback failed", error);
      res.status(500).json({ error: "OAuth callback failed" });
    }
  });
}
