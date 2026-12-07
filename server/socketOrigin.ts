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
 *   - rodada 4 (P2-041-05): a lista é conferida no texto original, antes da normalização do leitor de URL;
 *   - rodada 4 (P3-041-06): sem cabeçalho Origin, decide o Sec-Fetch-Site (ver isAllowedSocketOrigin);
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
  /** Para cada entrada inválida, o motivo (vai para o diagnóstico de arranque). */
  reasons: Record<string, string>;
  /** A variável existe e tem algum texto. */
  present: boolean;
};

/**
 * Rodada 4 (P2-041-05): a FORMA da entrada é conferida no texto original, antes de qualquer normalização do
 * leitor de URL (que transformava `https://x/a/..`, `https://x/%2e`, `https://x/?`, `https://x/#` e
 * `https:x` em `https://x`). Só passa: esquema http ou https, "://", um host e, se houver, ":porta" e uma
 * única "/" no fim. Host: nome de domínio em ASCII (rótulos de letras, dígitos e hífen; nome
 * internacional em punycode, xn--), IPv4 ou IPv6 entre colchetes. Nada de credenciais, caminho, consulta,
 * fragmento (nem vazios), barra invertida, barra a mais, espaço ou caractere de controle. Porta: 1 a 65535,
 * sem zero à esquerda; a porta padrão escrita (:443 em https, :80 em http) é a mesma origem.
 */
const ORIGIN_SHAPE = /^(https?):\/\/(\[[0-9a-f:.]+\]|[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*)(?::([1-9][0-9]{0,4}))?\/?$/i;

/** A origem que a entrada representa, ou o motivo de ela não ser uma origem pura. */
export function parseConfiguredOrigin(entry: string): { origin: string } | { reason: string } {
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0020\u007f-\u009f]/.test(entry)) return { reason: "tem espaço ou caractere de controle" };
  if (entry.includes("\\")) return { reason: "tem barra invertida" };
  if (entry.includes("@")) return { reason: "tem credenciais (usuário@)" };
  const shape = ORIGIN_SHAPE.exec(entry);
  if (!shape) {
    if (!/^https?:\/\//i.test(entry)) return { reason: "não começa com http:// ou https://" };
    return { reason: "não é só a origem (tem caminho, consulta, fragmento, barra a mais ou host inválido)" };
  }
  const scheme = shape[1].toLowerCase();
  const host = shape[2].toLowerCase();
  const port = shape[3];
  let url: URL;
  try { url = new URL(entry); } catch { return { reason: "host ou porta inválidos" }; }
  const defaultPort = scheme === "https" ? "443" : "80";
  const origin = url.origin.toLowerCase();
  if (host.startsWith("[")) {
    // IPv6: o leitor só reescreve o endereço (zeros, maiúsculas); esquema e porta têm de bater.
    const expectedPort = port && port !== defaultPort ? port : "";
    if (url.protocol !== `${scheme}:` || url.port !== expectedPort) {
      return { reason: "endereço IPv6 inválido" };
    }
    return { origin };
  }
  // Domínio e IPv4: a origem lida tem de ser exatamente a escrita. Assim, IPv4 em forma abreviada ou
  // octal/hexadecimal (127.1, 0x7f.0.0.1), que o leitor convertia em outro endereço, é recusado.
  const expected = `${scheme}://${host}${port && port !== defaultPort ? `:${port}` : ""}`;
  if (origin !== expected) return { reason: `o leitor de URL a transformaria em ${origin}; escreva a origem exata` };
  return { origin };
}

/**
 * Lê SOCKET_ALLOWED_ORIGINS: entradas separadas por vírgula, com espaços em volta permitidos. Uma entrada
 * vale só se for uma origem pura (ver parseConfiguredOrigin); a inválida nunca vira a origem dela.
 */
export function readSocketOriginConfig(raw = process.env.SOCKET_ALLOWED_ORIGINS): SocketOriginConfig {
  const entries = (raw ?? "").split(",").map(entry => entry.replace(/^ +| +$/g, "")).filter(Boolean);
  const origins = new Set<string>();
  const invalid: string[] = [];
  const reasons: Record<string, string> = {};
  for (const entry of entries) {
    const parsed = parseConfiguredOrigin(entry);
    if ("origin" in parsed) origins.add(parsed.origin);
    else { invalid.push(entry); reasons[entry] = parsed.reason; }
  }
  return { origins, invalid, reasons, present: entries.length > 0 };
}

export function configuredSocketOrigins(): Set<string> {
  return readSocketOriginConfig().origins;
}

/**
 * Rodada 3 (P2-041-04): em produção a lista é obrigatória para navegador. Ausente, vazia ou sem nenhuma
 * entrada válida: nenhum navegador entra (a barreira não cai para a regra do Host). Entradas inválidas
 * nunca liberam nada; as válidas continuam valendo. Em desenvolvimento, sem lista válida, vale a mesma
 * origem do pedido (Host ou primeiro X-Forwarded-Host), como antes.
 *
 * Rodada 4 (P3-041-06): pedido SEM Origin (tabela completa em SOCKET-ORIGENS.md). O navegador não manda Origin em todo pedido: o GET de mesma
 * origem (o primeiro pedido do polling) e os pedidos "sem CORS" de outra página (<img>, <script>, link)
 * chegam sem ele. Esses navegadores mandam Sec-Fetch-Site, que a página não consegue escrever nem apagar.
 * Regra (ver socketClientWithoutOrigin):
 *   - Sec-Fetch-Site "same-origin": é uma página do próprio servidor. Rodada 5 (P2-041-07): entra só se a
 *     origem pública efetiva do pedido (effectivePublicOrigin) estiver na lista; em produção sem lista
 *     válida, não entra; em desenvolvimento sem lista, entra;
 *   - qualquer outro Sec-Fetch-Site (cross-site, same-site, none) ou valor estranho: recusado;
 *   - sem Origin e sem Sec-Fetch-Site: cliente que não é navegador (app, script, servidor, testes) ou
 *     navegador antigo sem Sec-Fetch-Site. Entra, como antes. Isso não é autenticação: o jogador ainda
 *     precisa da sessão no evento auth. Um cliente assim pode mandar qualquer cabeçalho, mas não carrega
 *     o cookie de outra pessoa; quem carrega é o navegador, e o navegador moderno sempre se identifica.
 */
export function isAllowedSocketOrigin(req: SocketRequest): boolean {
  const rawOrigin = firstHeader(req.headers.origin);
  const production = process.env.NODE_ENV === "production";
  const { origins } = readSocketOriginConfig();
  if (rawOrigin === undefined) return socketClientWithoutOrigin(req, origins, production) !== "refused";
  const origin = normalizeOrigin(rawOrigin);
  if (origin === null) return false; // "null" e valores que não são origem http(s)

  if (origins.size > 0) return origins.has(origin);
  if (production) return false;

  const hosts = [firstHeader(req.headers.host), firstHeader(req.headers["x-forwarded-host"])].filter((h): h is string => Boolean(h));
  return hosts.some(host => ["https:", "http:"].some(scheme => normalizeOrigin(`${scheme}//${host}`) === origin));
}

/**
 * O pedido como o handshake o vê: cabeçalhos e, se houver, o soquete (TLS direto no servidor).
 * Fechamento (P3-041-08): rawHeaders/headersDistinct são as linhas como chegaram no fio. O Node, em
 * req.headers, DESCARTA as repetições de alguns cabeçalhos (o Host fica só com o primeiro) e junta as de
 * outros com ", "; só a lista bruta mostra que a linha veio duas vezes.
 */
export type SocketRequest = Pick<IncomingMessage, "headers"> & {
  socket?: object | null;
  rawHeaders?: string[];
  headersDistinct?: Record<string, string[] | undefined>;
};

/** Quantas linhas com esse nome chegaram de fato (rawHeaders; na falta, headersDistinct; na falta, req.headers). */
export function headerOccurrences(req: SocketRequest, name: string): number {
  const wanted = name.toLowerCase();
  if (Array.isArray(req.rawHeaders)) {
    let count = 0;
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      if (String(req.rawHeaders[i]).toLowerCase() === wanted) count++;
    }
    return count;
  }
  const distinct = req.headersDistinct?.[wanted];
  if (Array.isArray(distinct)) return distinct.length;
  const value = req.headers[wanted];
  if (value === undefined) return 0;
  return Array.isArray(value) ? value.length : 1;
}

/**
 * Um único valor no cabeçalho: uma só linha no pedido bruto (fechamento P3-041-08) e sem lista separada
 * por vírgula. Qualquer outra forma dá undefined, e quem chama recusa.
 */
function singleHeader(req: SocketRequest, name: string): string | undefined {
  if (headerOccurrences(req, name) !== 1) return undefined;
  const value = req.headers[name];
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed && !trimmed.includes(",") ? trimmed : undefined;
}

/** O proxy da frente sobrescreve X-Forwarded-Host e X-Forwarded-Proto? (SOCKET_TRUST_FORWARDED_HEADERS=1) */
export function trustsForwardedHeaders(raw = process.env.SOCKET_TRUST_FORWARDED_HEADERS): boolean {
  return raw === "1" || raw?.toLowerCase() === "true";
}

/**
 * Rodada 5 (P2-041-07): a origem pública EFETIVA do pedido, isto é, o endereço que o navegador abriu.
 * O GET de mesma origem do polling não traz Origin; Sec-Fetch-Site "same-origin" prova só que a página e o
 * destino são da mesma origem, não que esse destino está na lista. Então o destino precisa ser lido de uma
 * fonte confiável:
 *   - sem proxy (padrão): o Host, que o navegador escreve com o endereço aberto e a página não muda, e o
 *     protocolo do próprio soquete (TLS no servidor = https; senão http). X-Forwarded-* são ignorados;
 *   - atrás de proxy, só com SOCKET_TRUST_FORWARDED_HEADERS=1, que o operador liga quando o proxy da frente
 *     SOBRESCREVE X-Forwarded-Host e X-Forwarded-Proto: valem esses dois, e cada um tem de ter um único
 *     valor (um proxy que acrescenta ao valor do cliente gera lista, e a lista é recusada). O Host, que o
 *     proxy troca pelo endereço interno, deixa de contar. Ligar só se o servidor NÃO for alcançável sem
 *     passar por esse proxy (ver "Fronteira do proxy" em SOCKET-ORIGENS.md).
 * Fechamento (P3-041-08): "um único valor" é uma linha só no pedido bruto, contada em rawHeaders.
 * O texto vira origem pelo mesmo parseConfiguredOrigin da lista; o que não for origem pura dá null.
 */
export function effectivePublicOrigin(req: SocketRequest, trustForwarded = trustsForwardedHeaders()): string | null {
  let scheme: string | undefined;
  let host: string | undefined;
  if (trustForwarded) {
    scheme = singleHeader(req, "x-forwarded-proto")?.toLowerCase();
    host = singleHeader(req, "x-forwarded-host");
  } else {
    scheme = (req.socket as { encrypted?: boolean } | null | undefined)?.encrypted ? "https" : "http";
    host = singleHeader(req, "host");
  }
  if (!host || (scheme !== "http" && scheme !== "https")) return null;
  const parsed = parseConfiguredOrigin(`${scheme}://${host}`);
  return "origin" in parsed ? parsed.origin : null;
}

/**
 * Decisão para o pedido sem Origin, com o nome do caso (vai para o log quando recusa).
 * Rodada 5 (P2-041-07): "same-origin" só entra se a origem pública efetiva do pedido estiver NA LISTA. Sem
 * lista válida: em produção, recusado; em desenvolvimento, entra (como antes).
 */
export function socketClientWithoutOrigin(req: SocketRequest, origins: Set<string>, production: boolean): "same-origin" | "not-a-browser" | "refused" {
  const raw = req.headers["sec-fetch-site"];
  if (raw === undefined && headerOccurrences(req, "sec-fetch-site") === 0) return "not-a-browser";
  if (headerOccurrences(req, "sec-fetch-site") > 1) return "refused"; // linha repetida no pedido bruto
  if (raw !== "same-origin") return "refused"; // cross-site, same-site, none, repetido ou valor estranho
  if (origins.size === 0) return production ? "refused" : "same-origin";
  const effective = effectivePublicOrigin(req);
  return effective !== null && origins.has(effective) ? "same-origin" : "refused";
}

/** Diagnóstico de inicialização: diz o que está errado na lista, sem esconder nada. */
export function socketOriginDiagnostics(config = readSocketOriginConfig(), production = process.env.NODE_ENV === "production"): string[] {
  const messages: string[] = [];
  if (config.invalid.length > 0) {
    const listed = config.invalid.map(e => `${JSON.stringify(e)} (${config.reasons[e] ?? "inválida"})`).join(", ");
    messages.push(`[Socket] SOCKET_ALLOWED_ORIGINS tem entradas inválidas, ignoradas: ${listed}. Use só a origem, por exemplo https://novotrucotche.manus.space`);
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
