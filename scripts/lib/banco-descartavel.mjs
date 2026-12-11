// Trava dos scripts de teste de ponta a ponta (patrocínio).
//
// Os scripts criam usuários, patrocinadores e partidas, e tornam admin um usuário
// criado por eles. Só rodam quando TUDO abaixo confere:
//   1. TT_E2E_AUTORIZO=apagar-dados-de-teste (autorização explícita de quem roda);
//   2. BASE_URL e DATABASE_URL apontam para esta máquina (127.0.0.1/localhost);
//   3. o nome do banco diz que é de teste (teste, test, e2e ou descartavel);
//   4. o banco tem a tabela-marca tt_banco_descartavel com o texto exato abaixo
//      (criada à mão com scripts/e2e-banco-descartavel.sql, só num banco jogável fora);
//   5. o servidor em BASE_URL usa este mesmo banco: a sonda é gravada aqui e o
//      servidor só a lê (login); o servidor não grava nada antes dessa confirmação.
// Um host local sozinho não basta: pode ser túnel ou proxy para um banco real.
// Os scripts só apagam o que eles mesmos criaram nesta execução.

import bcrypt from "bcryptjs";

export const MARKER_TABLE = "tt_banco_descartavel";
export const MARKER_TEXT = "banco descartável de teste do Truco Meu Galo: pode apagar";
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

export const NOT_SAME_DATABASE = "o servidor em BASE_URL não usa este banco (não achou o usuário-sonda gravado aqui)";

/**
 * Confere que o servidor usa ESTE banco sem fazer o servidor gravar nada antes:
 * o teste grava um usuário-sonda direto aqui (banco já conferido pela marca) e pede
 * login dele ao servidor. Num banco diferente o login não acha ninguém e nada é
 * gravado lá (login sem usuário só lê). Devolve o id da sonda para a limpeza final.
 */
export async function probeSameDatabase(conn, { baseUrl, runId, runDomain, label = "", fetchImpl = fetch }) {
  // `label` separa as sondas quando há mais de um servidor (cada um tem a sua).
  const email = `sonda-banco${label}@${runDomain}`;
  // Senha de verdade (8 ou mais caracteres, com letras): um número de 6 dígitos seria tratado
  // como o PIN antigo e o login pediria a troca em vez de abrir a conta (PR #17).
  const password = `Sonda-${100000 + Math.floor(Math.random() * 900000)}-x`;
  // A coluna segue com o nome antigo (pinHash), mas guarda o hash da senha.
  const pinHash = await bcrypt.hash(password, 4);
  const [res] = await conn.query(
    "INSERT INTO `users` (`openId`, `name`, `email`, `pinHash`, `loginMethod`) VALUES (?, ?, ?, ?, 'local')",
    [`local:${email}`, `Sonda Banco ${runId}`, email, pinHash],
  );
  const userId = res.insertId;
  let loggedId = null;
  try {
    const r = await fetchImpl(`${baseUrl}/api/trpc/localAuth.login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ json: { email, password } }),
    });
    loggedId = (await r.json())?.result?.data?.json?.user?.id ?? null;
  } catch {
    loggedId = null;
  }
  return { userId, problems: loggedId === userId ? [] : [NOT_SAME_DATABASE] };
}

export function refuse(problems) {
  console.error("Teste recusado: o ambiente não está marcado como descartável.");
  for (const p of problems) console.error(" -", p);
  process.exit(2);
}
