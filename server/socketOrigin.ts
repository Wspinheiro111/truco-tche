import type { IncomingMessage } from "node:http";

/**
 * P2-003: o handshake do Socket.IO só aceita navegador do próprio site. O cookie de sessão em HTTPS é
 * SameSite=None, então o navegador o manda também quando uma página de outro site abre um WebSocket para o
 * jogo; sem esta regra, essa página entrava no socket como o jogador.
 *
 * Rodada 2 (reauditoria do GPT):
 *   - compara a ORIGEM completa (protocolo, host e porta), não só o host (P2-041-01);
 *   - com SOCKET_ALLOWED_ORIGINS configurada, só as origens listadas entram: a lista manda, e Host e
 *     X-Forwarded-Host não contam (P2-041-02);
 *   - sem a lista (desenvolvimento, ou produção ainda não configurada): vale a mesma origem do pedido
 *     (Host, ou o primeiro X-Forwarded-Host atrás do proxy); em produção, só com https;
 *   - sem cabeçalho Origin (cliente que não é navegador): aceito, como antes;
 *   - "null" e o que não é URL http(s): recusado.
 * O CORS do transporte polling usa esta mesma decisão, com os cabeçalhos do pedido (P3-041-03).
 */
function firstHeader(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw?.split(",")[0]?.trim() || undefined;
}

/** `https://Host:443/` → `https://host`; null se não é uma origem http(s). */
export function normalizeOrigin(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    return url.origin.toLowerCase();
  } catch {
    return null;
  }
}

export function configuredSocketOrigins(): Set<string> {
  return new Set((process.env.SOCKET_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map(origin => normalizeOrigin(origin.trim()))
    .filter((origin): origin is string => origin !== null));
}

export function isAllowedSocketOrigin(req: Pick<IncomingMessage, "headers">): boolean {
  const rawOrigin = firstHeader(req.headers.origin);
  if (rawOrigin === undefined) return true;
  const origin = normalizeOrigin(rawOrigin);
  if (origin === null) return false; // "null" e valores que não são origem http(s)

  const configured = configuredSocketOrigins();
  if (configured.size > 0) return configured.has(origin);

  const production = process.env.NODE_ENV === "production";
  const schemes = production ? ["https:"] : ["https:", "http:"];
  const hosts = [firstHeader(req.headers.host), firstHeader(req.headers["x-forwarded-host"])].filter((h): h is string => Boolean(h));
  return hosts.some(host => schemes.some(scheme => normalizeOrigin(`${scheme}//${host}`) === origin));
}

/** Aviso de inicialização: em produção a lista deveria estar configurada. */
export function warnIfSocketOriginsUnset() {
  if (process.env.NODE_ENV === "production" && configuredSocketOrigins().size === 0) {
    console.warn("[Socket] SOCKET_ALLOWED_ORIGINS não configurada: o handshake aceita a origem https igual ao Host ou ao X-Forwarded-Host. Configure a lista com o endereço do site.");
  }
}
