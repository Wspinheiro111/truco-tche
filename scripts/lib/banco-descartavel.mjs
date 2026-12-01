// Trava dos scripts de teste de ponta a ponta (patrocínio).
//
// Os scripts criam usuários, patrocinadores e partidas, e tornam admin um usuário
// criado por eles. Só rodam quando TUDO abaixo confere:
//   1. TT_E2E_AUTORIZO=apagar-dados-de-teste (autorização explícita de quem roda);
//   2. BASE_URL e DATABASE_URL apontam para esta máquina (127.0.0.1/localhost);
//   3. o nome do banco diz que é de teste (teste, test, e2e ou descartavel);
//   4. o banco tem a tabela-marca tt_banco_descartavel com o texto exato abaixo
//      (criada à mão com scripts/e2e-banco-descartavel.sql, só num banco jogável fora);
//   5. o servidor em BASE_URL grava neste mesmo banco (confere um cadastro do teste).
// Um host local sozinho não basta: pode ser túnel ou proxy para um banco real.
// Os scripts só apagam o que eles mesmos criaram nesta execução.

export const MARKER_TABLE = "tt_banco_descartavel";
export const MARKER_TEXT = "banco descartável de teste do Truco Tchê: pode apagar";
export const AUTH_VALUE = "apagar-dados-de-teste";
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const TEST_DB_NAME = /(^|_)(teste|test|e2e|descartavel)(_|$)/i;

/** Confere autorização, endereços e nome do banco. Devolve a lista de problemas (vazia = pode). */
export function checkTargets({ baseUrl, dbUrl, auth }) {
  const problems = [];
  if (auth !== AUTH_VALUE) problems.push(`falta autorização explícita: TT_E2E_AUTORIZO=${AUTH_VALUE}`);
  let base = null;
  try { base = new URL(baseUrl ?? ""); } catch { /* inválida */ }
  if (!base || base.protocol !== "http:" || !LOCAL_HOSTS.has(base.hostname)) problems.push(`BASE_URL precisa ser http://127.0.0.1:PORTA (veio ${baseUrl || "vazio"})`);
  let db = null;
  try { db = new URL(dbUrl ?? ""); } catch { /* inválida */ }
  if (!db || db.protocol !== "mysql:" || !LOCAL_HOSTS.has(db.hostname)) problems.push("DATABASE_URL precisa ser mysql:// em 127.0.0.1/localhost");
  const name = db ? db.pathname.replace(/^\//, "") : "";
  if (!TEST_DB_NAME.test(name)) problems.push(`o nome do banco precisa dizer que é de teste (teste/test/e2e/descartavel); veio "${name || "vazio"}"`);
  return problems;
}

/** Confere a tabela-marca dentro do banco. */
export async function checkMarker(conn) {
  try {
    const [rows] = await conn.query(`SELECT texto FROM \`${MARKER_TABLE}\``);
    if (rows.length === 1 && rows[0].texto === MARKER_TEXT) return [];
    return [`a tabela ${MARKER_TABLE} existe mas não tem exatamente o texto de confirmação`];
  } catch {
    return [`o banco não tem a tabela-marca ${MARKER_TABLE} (crie com scripts/e2e-banco-descartavel.sql, só em banco de teste)`];
  }
}

/** Confere que o servidor grava neste banco: o cadastro feito pelo teste tem que estar aqui. */
export async function checkSameDatabase(conn, email) {
  const [rows] = await conn.query("SELECT id FROM `users` WHERE `email` = ?", [email]);
  return rows.length === 1 ? [] : ["o servidor em BASE_URL não grava neste banco (o cadastro do teste não apareceu aqui)"];
}

export function refuse(problems) {
  console.error("Teste recusado: o ambiente não está marcado como descartável.");
  for (const p of problems) console.error(" -", p);
  process.exit(2);
}
