import type { IncomingMessage } from "node:http";

/**
 * P2-003: o handshake do Socket.IO só aceita navegador do próprio site. O cookie de sessão em HTTPS é
 * SameSite=None, então o navegador o manda também quando uma página de outro site abre um WebSocket para o
 * jogo; sem esta regra, essa página entrava no socket como o jogador.
 *
 *   - sem cabeçalho Origin (cliente que não é navegador): aceito, como antes;
 *   - Origin com o mesmo host do pedido (Host, ou o primeiro X-Forwarded-Host atrás de um proxy): aceito;
 *   - Origin listado em SOCKET_ALLOWED_ORIGINS (separado por vírgula, ex.: https://novotrucotche.manus.space): aceito;
 *   - qualquer outro, inclusive "null": recusado.
 */
function firstHeader(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw?.split(",")[0]?.trim().toLowerCase() || undefined;
}

function configuredOrigins(): Set<string> {
  return new Set((process.env.SOCKET_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map(origin => origin.trim().replace(/\/+$/, "").toLowerCase())
    .filter(Boolean));
}

export function isAllowedSocketOrigin(req: Pick<IncomingMessage, "headers">): boolean {
  const origin = firstHeader(req.headers.origin);
  if (origin === undefined) return true;
  if (configuredOrigins().has(origin.replace(/\/+$/, ""))) return true;
  let originHost: string;
  try {
    originHost = new URL(origin).host.toLowerCase();
  } catch {
    return false; // "null" e valores que não são URL
  }
  const hosts = [firstHeader(req.headers.host), firstHeader(req.headers["x-forwarded-host"])].filter(Boolean);
  return hosts.includes(originHost);
}
