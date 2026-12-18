/**
 * Descrição de um erro que é segura para registrar: só o CÓDIGO (ER_ACCESS_DENIED_ERROR, ECONNREFUSED,
 * ERR_INVALID_URL...), nunca a mensagem, a consulta, os valores nem o objeto do erro. A mensagem de um erro do banco
 * ou de uma URL inválida pode trazer usuário, servidor, porta, trecho da consulta ou o valor recusado (um e-mail, por
 * exemplo). Um erro do drizzle embrulha o do MySQL em `cause`; o código é procurado nos dois níveis.
 *
 * Usado pelo comando de limpeza das contas de teste (scripts/limpar-contas-teste.ts) e, quando ele liga o modo
 * `sanitizarLogsDeErro` de server/db.ts, pelos registros de erro que a rotina `deleteUserById` e o pool do banco
 * fazem enquanto esse comando roda.
 */
const CODIGO = /^[A-Z0-9_]{3,40}$/;

export function codigoSeguroDoErro(err: unknown): string {
  for (const e of [err, (err as { cause?: unknown } | null | undefined)?.cause]) {
    const c = (e as { code?: unknown } | null | undefined)?.code;
    if (typeof c === "string" && CODIGO.test(c)) return c;
  }
  return "erro inesperado";
}
