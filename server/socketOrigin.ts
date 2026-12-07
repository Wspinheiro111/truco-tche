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
 *   - rodada 3 (P2-041-04): em produção, sem lista válida, nenhum navegador entra; em desenvolvimento,
 *     sem lista, vale a mesma origem do pedido (Host, ou o primeiro X-Forwarded-Host atrás do proxy);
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

export type SocketOriginConfig = {
  /** Origens válidas da lista, já normalizadas. */
  origins: Set<string>;
  /** Entradas que não são uma origem http(s) pura (com caminho, consulta, "null", texto solto...). */
  invalid: string[];
  /** A variável existe e tem algum texto. */
  present: boolean;
};

/**
 * Lê SOCKET_ALLOWED_ORIGINS. Uma entrada vale só se for uma origem: http(s), host, porta opcional, e no
 * máximo uma barra no fim. Entrada com caminho, consulta ou fragmento é inválida (não vira a origem dela).
 */
export function readSocketOriginConfig(raw = process.env.SOCKET_ALLOWED_ORIGINS): SocketOriginConfig {
  const entries = (raw ?? "").split(",").map(entry => entry.trim()).filter(Boolean);
  const origins = new Set<string>();
  const invalid: string[] = [];
  for (const entry of entries) {
    const origin = normalizeOrigin(entry);
    let pure = false;
    if (origin) {
      try {
        const url = new URL(entry);
        pure = (url.pathname === "/" || url.pathname === "") && !url.search && !url.hash && !url.username && !url.password;
      } catch { pure = false; }
    }
    if (origin && pure) origins.add(origin); else invalid.push(entry);
  }
  return { origins, invalid, present: entries.length > 0 };
}

export function configuredSocketOrigins(): Set<string> {
  return readSocketOriginConfig().origins;
}

/**
 * Rodada 3 (P2-041-04): em produção a lista é obrigatória para navegador. Ausente, vazia ou sem nenhuma
 * entrada válida: nenhum navegador entra (a barreira não cai para a regra do Host). Entradas inválidas
 * nunca liberam nada; as válidas continuam valendo. Em desenvolvimento, sem lista válida, vale a mesma
 * origem do pedido (Host ou primeiro X-Forwarded-Host), como antes.
 */
export function isAllowedSocketOrigin(req: Pick<IncomingMessage, "headers">): boolean {
  const rawOrigin = firstHeader(req.headers.origin);
  if (rawOrigin === undefined) return true;
  const origin = normalizeOrigin(rawOrigin);
  if (origin === null) return false; // "null" e valores que não são origem http(s)

  const { origins } = readSocketOriginConfig();
  if (origins.size > 0) return origins.has(origin);
  if (process.env.NODE_ENV === "production") return false;

  const hosts = [firstHeader(req.headers.host), firstHeader(req.headers["x-forwarded-host"])].filter((h): h is string => Boolean(h));
  return hosts.some(host => ["https:", "http:"].some(scheme => normalizeOrigin(`${scheme}//${host}`) === origin));
}

/** Diagnóstico de inicialização: diz o que está errado na lista, sem esconder nada. */
export function socketOriginDiagnostics(config = readSocketOriginConfig(), production = process.env.NODE_ENV === "production"): string[] {
  const messages: string[] = [];
  if (config.invalid.length > 0) {
    messages.push(`[Socket] SOCKET_ALLOWED_ORIGINS tem entradas inválidas, ignoradas: ${config.invalid.map(e => JSON.stringify(e)).join(", ")}. Use só a origem, por exemplo https://novotrucotche.manus.space`);
  }
  if (production && config.origins.size === 0) {
    messages.push(config.present
      ? "[Socket] SOCKET_ALLOWED_ORIGINS não tem nenhuma origem válida: em produção, nenhum navegador consegue abrir o socket (o jogo online fica fora). Corrija a variável."
      : "[Socket] SOCKET_ALLOWED_ORIGINS não configurada: em produção, nenhum navegador consegue abrir o socket (o jogo online fica fora). Configure com o endereço do site, por exemplo https://novotrucotche.manus.space");
  }
  return messages;
}

/** Registra o diagnóstico no arranque (erro em produção, aviso em desenvolvimento). */
export function warnIfSocketOriginsUnset() {
  const production = process.env.NODE_ENV === "production";
  for (const message of socketOriginDiagnostics(readSocketOriginConfig(), production)) {
    if (production) console.error(message); else console.warn(message);
  }
}
