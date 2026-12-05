import { SignJWT, jwtVerify } from "jose";
import type { User } from "../../drizzle/schema";
import { ENV } from "./env";

/**
 * Pedido de vínculo com o Google, feito pelo dono logado na conta local.
 *
 * O OAuth da Manus não informa se o provedor conferiu o e-mail, então ter o mesmo
 * e-mail não basta para ligar duas contas. O vínculo só acontece quando o próprio dono,
 * logado com a senha, aperta "Vincular com Google": o servidor grava este pedido num
 * cookie assinado (httpOnly, 10 minutos), preso à conta, ao openId, ao e-mail e à
 * versão da sessão daquele momento, e ao nonce da ida ao login externo (veja
 * oauthState.ts). Na volta do Google, o pedido precisa bater com a
 * sessão que continua aberta no mesmo navegador.
 */
export const GOOGLE_LINK_COOKIE = "tt_google_link";
export const GOOGLE_LINK_TTL_MS = 10 * 60 * 1000;

export type GoogleLinkIntent = {
  userId: number;
  openId: string;
  email: string;
  sessionVersion: number;
  /** O nonce da ida ao login externo que este pedido abriu (o mesmo do `state`). */
  nonce: string;
};

function linkSecret(secret: string) {
  return new TextEncoder().encode(`google-link:${secret}`);
}

export async function signGoogleLinkIntent(user: Pick<User, "id" | "openId" | "email" | "sessionVersion">, nonce: string, secret = ENV.cookieSecret): Promise<string> {
  if (!user.email) throw new Error("Conta sem e-mail");
  return new SignJWT({
    purpose: "google-link",
    uid: user.id,
    oid: user.openId,
    email: user.email,
    sv: user.sessionVersion ?? 0,
    n: nonce,
  })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setExpirationTime(Math.floor((Date.now() + GOOGLE_LINK_TTL_MS) / 1000))
    .sign(linkSecret(secret));
}

export async function verifyGoogleLinkIntent(token: string | undefined, secret = ENV.cookieSecret): Promise<GoogleLinkIntent | null> {
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, linkSecret(secret), { algorithms: ["HS256"] });
    const { purpose, uid, oid, email, sv, n } = payload as Record<string, unknown>;
    if (purpose !== "google-link" || !Number.isSafeInteger(uid) || typeof oid !== "string"
      || typeof email !== "string" || !Number.isInteger(sv) || typeof n !== "string") return null;
    return { userId: uid as number, openId: oid, email, sessionVersion: sv as number, nonce: n };
  } catch {
    return null;
  }
}

/** Lê um cookie do cabeçalho, sem depender de cookie-parser. */
export function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    if (part.slice(0, index).trim() === name) return decodeURIComponent(part.slice(index + 1).trim());
  }
  return undefined;
}
