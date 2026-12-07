/**
 * P1-003: destinos permitidos para o Web Push. O servidor manda POST (com TLS) para o endpoint que o navegador
 * entregou; sem esta regra, um jogador logado podia gravar um endereço interno ou qualquer site e fazer o
 * servidor se conectar a ele. Só serviços de push dos navegadores, por https, na porta padrão, sem usuário.
 *
 *   Chrome, Edge Android, Opera, Samsung: fcm.googleapis.com
 *   Firefox: *.push.services.mozilla.com
 *   Safari (macOS e iOS 16.4+): *.push.apple.com
 *   Edge no Windows: *.notify.windows.com
 */
const EXACT_HOSTS = new Set(["fcm.googleapis.com", "web.push.apple.com"]);
const HOST_SUFFIXES = [".push.services.mozilla.com", ".push.apple.com", ".notify.windows.com"];

export function isAllowedPushEndpoint(endpoint: string): boolean {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  if (url.username || url.password) return false;
  if (url.port !== "" && url.port !== "443") return false;
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (EXACT_HOSTS.has(host)) return true;
  return HOST_SUFFIXES.some(suffix => host.endsWith(suffix) && host.length > suffix.length);
}

export const PUSH_ENDPOINT_REFUSED = "Endereço de notificação não reconhecido.";
