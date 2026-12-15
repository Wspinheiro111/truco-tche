/**
 * VPS (P2-073-06, P3-073-03): `DATABASE_SSL=off` só vale para MySQL na própria máquina (loopback). Com qualquer outro
 * destino o servidor recusa subir, em vez de tentar uma conexão sem TLS. Sem a variável o comportamento é o de
 * sempre (TLS, TiDB/Manus). No modo VPS, usuário e senha da URL são lidos já decodificados (percent-encoding),
 * então caracteres reservados na senha funcionam desde que escritos como %XX na URL.
 */
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

export function resolveDatabaseConnection(url: URL, env: NodeJS.ProcessEnv = process.env): {
  ssl: Record<string, never> | undefined;
  user: string;
  password: string;
} {
  if (env.DATABASE_SSL === "off") {
    if (!isLoopbackHost(url.hostname)) {
      throw new Error(`DATABASE_SSL=off só é permitido para MySQL em loopback (127.0.0.1, localhost, ::1), não para "${url.hostname}"`);
    }
    return { ssl: undefined, user: decodeURIComponent(url.username), password: decodeURIComponent(url.password) };
  }
  return { ssl: {}, user: url.username, password: url.password };
}
