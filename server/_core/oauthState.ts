import crypto from "crypto";
import { SignJWT, jwtVerify } from "jose";
import { getPublicAppUrl } from "../email";
import { ENV } from "./env";

/**
 * Estado de cada ida ao login externo (OAuth da Manus).
 *
 * O contrato da Manus é: o `state` vai e volta sem mudança, e o servidor decodifica
 * dele (Base64) o endereço de retorno usado na troca do código. Para prender a volta à
 * ida, cada ida ganha um número aleatório de uso único (nonce):
 * - ele vai dentro do `state`, como fragmento do endereço de retorno
 *   (`…/api/oauth/callback#tt=<nonce>`), que continua sendo um endereço válido em
 *   Base64; o fragmento é tirado antes da troca do código;
 * - e fica num cookie httpOnly assinado deste navegador (`tt_oauth_state`, 10 minutos).
 *
 * Na volta, o callback só aceita se o nonce do `state` for o do cookie (protege contra
 * login CSRF: um código obtido por outra pessoa não entra neste navegador) e se o nonce
 * ainda não tiver sido usado (protege contra repetição; o registro fica no banco,
 * compartilhado entre as instâncias).
 */
export const OAUTH_STATE_COOKIE = "tt_oauth_state";
export const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
export const OAUTH_CALLBACK_PATH = "/api/oauth/callback";
const NONCE_MARK = "#tt=";

export function newOAuthNonce(): string {
  return crypto.randomBytes(24).toString("base64url");
}

export function encodeOAuthState(redirectUri: string, nonce: string): string {
  return Buffer.from(`${redirectUri}${NONCE_MARK}${nonce}`).toString("base64");
}

/** Lê o `state`: o endereço de retorno (sem o fragmento) e o nonce, se houver. */
export function decodeOAuthState(state: string): { redirectUri: string; nonce: string | null } {
  let decoded: string;
  try {
    decoded = Buffer.from(state, "base64").toString("utf8");
  } catch {
    return { redirectUri: "", nonce: null };
  }
  const index = decoded.indexOf(NONCE_MARK);
  if (index < 0) return { redirectUri: decoded, nonce: null };
  const nonce = decoded.slice(index + NONCE_MARK.length);
  return { redirectUri: decoded.slice(0, index), nonce: /^[A-Za-z0-9_-]{16,64}$/.test(nonce) ? nonce : null };
}

function stateSecret(secret: string) {
  return new TextEncoder().encode(`oauth-state:${secret}`);
}

export async function signOAuthStateCookie(nonce: string, secret = ENV.cookieSecret): Promise<string> {
  return new SignJWT({ purpose: "oauth-state", n: nonce })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setExpirationTime(Math.floor((Date.now() + OAUTH_STATE_TTL_MS) / 1000))
    .sign(stateSecret(secret));
}

export async function verifyOAuthStateCookie(token: string | undefined, secret = ENV.cookieSecret): Promise<string | null> {
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, stateSecret(secret), { algorithms: ["HS256"] });
    return payload.purpose === "oauth-state" && typeof payload.n === "string" ? payload.n : null;
  } catch {
    return null;
  }
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Origens que podem receber a volta do login externo, pela configuração do servidor:
 * a de PUBLIC_APP_URL e as de OAUTH_ALLOWED_ORIGINS (lista separada por vírgulas, só
 * https). Fora da produção, http://localhost e http://127.0.0.1 em qualquer porta.
 * A origem que o navegador informa nunca é aceita só porque ele a informou.
 */
export function isTrustedOAuthOrigin(origin: string, env: NodeJS.ProcessEnv = process.env): boolean {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.origin !== origin.replace(/\/$/, "")) return false;
  if (env.NODE_ENV !== "production" && url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname)) return true;
  const allowed = new Set<string>([getPublicAppUrl(env)]);
  for (const raw of (env.OAUTH_ALLOWED_ORIGINS ?? "").split(",")) {
    try {
      const extra = new URL(raw.trim());
      if (extra.protocol === "https:") allowed.add(extra.origin);
    } catch {
      // entrada inválida: ignorada
    }
  }
  return allowed.has(url.origin);
}

/** O endereço de retorno do `state` é o callback deste app, numa origem confiável? */
export function isTrustedRedirectUri(redirectUri: string, env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    const url = new URL(redirectUri);
    return url.pathname === OAUTH_CALLBACK_PATH && !url.search && !url.username && !url.password
      && isTrustedOAuthOrigin(url.origin, env);
  } catch {
    return false;
  }
}

/** O login externo foi mesmo pelo Google? A Manus informa o provedor em `platform`. */
export function isGoogleProvider(userInfo: { platform?: string | null; loginMethod?: string | null }): boolean {
  const values = [userInfo.platform, userInfo.loginMethod].filter((v): v is string => typeof v === "string");
  return values.length > 0 && values.every(v => ["google", "registered_platform_google"].includes(v.toLowerCase()));
}
