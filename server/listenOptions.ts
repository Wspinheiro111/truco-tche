/**
 * VPS (P1-073-01): BIND_HOST fixa a interface em que o servidor escuta (ex.: 127.0.0.1, para só o Traefik alcançar) e
 * STRICT_PORT=1 faz o servidor falhar, em vez de trocar de porta, se a porta pedida estiver ocupada (o Traefik
 * continuaria apontando para a porta original). Sem as variáveis, nada muda (comportamento da Manus).
 */
export function listenOptions(env: NodeJS.ProcessEnv = process.env): { host: string | undefined; strictPort: boolean } {
  const host = env.BIND_HOST?.trim() || undefined;
  const strict = env.STRICT_PORT;
  return { host, strictPort: strict === "1" || strict === "true" };
}
