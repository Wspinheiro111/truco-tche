/**
 * Preparação do MySQL da VPS (P2-073-01). Passo manual, com credencial de ADMINISTRADOR do banco; o jogo, ao subir,
 * usa só o usuário `truco_app`, que não tem permissão de alterar a estrutura (SELECT, INSERT, UPDATE, DELETE).
 *
 *   esquema  : banco VAZIO -> cria as tabelas (drizzle-kit push) e o usuário truco_app. RECUSA se o banco já tem tabelas.
 *   usuario  : banco com dados (ex.: depois de restaurar o dump da Manus) -> só cria/atualiza o usuário truco_app. Não altera tabelas.
 *
 * Variáveis: MYSQL_ROOT_PASSWORD, MYSQL_APP_PASSWORD (só letras e números, 24+), INICIALIZAR_BANCO_VAZIO=sim (só para `esquema`),
 * MYSQL_HOST (padrão 127.0.0.1), MYSQL_PORT (padrão 38502), MYSQL_DATABASE (padrão truco).
 * Nada é executado na subida do jogo; este comando nunca roda sozinho.
 */
import { spawnSync } from "node:child_process";
import mysql from "mysql2/promise";

const modo = process.argv[2];
const host = process.env.MYSQL_HOST ?? "127.0.0.1";
const port = Number(process.env.MYSQL_PORT ?? 38502);
const database = process.env.MYSQL_DATABASE ?? "truco";
const rootPassword = process.env.MYSQL_ROOT_PASSWORD ?? "";
const appPassword = process.env.MYSQL_APP_PASSWORD ?? "";

function fail(message: string, code = 1): never {
  console.error(`[vps-banco] ${message}`);
  process.exit(code);
}

if (modo !== "esquema" && modo !== "usuario") fail("Uso: vps-banco.js esquema|usuario", 2);
if (!["127.0.0.1", "localhost", "::1"].includes(host)) fail("MYSQL_HOST precisa ser loopback.", 2);
if (!/^[A-Za-z0-9_]{1,64}$/.test(database)) fail("MYSQL_DATABASE inválido.", 2);
if (!rootPassword) fail("Defina MYSQL_ROOT_PASSWORD.", 2);
if (!/^[A-Za-z0-9]{24,}$/.test(appPassword)) fail("MYSQL_APP_PASSWORD precisa ter 24+ caracteres, só letras e números (ex.: openssl rand -hex 24).", 2);
if (modo === "esquema" && process.env.INICIALIZAR_BANCO_VAZIO !== "sim") fail("Para criar o esquema defina INICIALIZAR_BANCO_VAZIO=sim (só em banco vazio).", 2);

const conn = await mysql.createConnection({ host, port, user: "root", password: rootPassword });
async function tabelas(): Promise<number> {
  const [rows] = await conn.query("SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = ?", [database]);
  return Number((rows as Array<{ n: number }>)[0].n);
}

/**
 * R2-01: bloqueio administrativo do MySQL (GET_LOCK) mantido nesta conexão DURANTE todo o provisionamento do esquema.
 * Uma segunda inicialização simultânea não consegue o bloqueio (espera 0 s) e sai com erro; a checagem de banco vazio
 * é feita DENTRO do bloqueio. O bloqueio some sozinho se este processo morrer (a conexão cai).
 */
const nomeBloqueio = `truco_esquema_${database}`;
async function pegarBloqueio(): Promise<void> {
  const [rows] = await conn.query("SELECT GET_LOCK(?, 0) AS ok", [nomeBloqueio]);
  if (Number((rows as Array<{ ok: number | null }>)[0].ok) !== 1) {
    fail(`Outra inicialização do banco "${database}" já está em andamento (bloqueio ${nomeBloqueio}). Recusado.`);
  }
}

if (modo === "esquema") {
  await pegarBloqueio();
  await conn.query(`CREATE DATABASE IF NOT EXISTS \`${database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  const existentes = await tabelas();
  if (existentes > 0) fail(`O banco "${database}" já tem ${existentes} tabela(s). Recusado: o esquema só é criado em banco vazio.`);
  const url = `mysql://root:${encodeURIComponent(rootPassword)}@${host}:${port}/${database}`;
  const push = spawnSync("node_modules/.bin/drizzle-kit", ["push", "--force"], { stdio: "inherit", env: { ...process.env, DATABASE_URL: url } });
  if (push.status !== 0) fail("drizzle-kit push falhou.");
  const criadas = await tabelas();
  if (criadas === 0) fail("drizzle-kit terminou sem criar tabelas.");
  console.log(`[vps-banco] esquema criado: ${criadas} tabelas.`);
}

await conn.query("CREATE USER IF NOT EXISTS 'truco_app'@'%' IDENTIFIED BY ?", [appPassword]);
await conn.query("ALTER USER 'truco_app'@'%' IDENTIFIED BY ?", [appPassword]);
await conn.query("REVOKE ALL PRIVILEGES, GRANT OPTION FROM 'truco_app'@'%'");
await conn.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON \`${database}\`.* TO 'truco_app'@'%'`);
await conn.query("FLUSH PRIVILEGES");
console.log("[vps-banco] usuário truco_app com SELECT, INSERT, UPDATE, DELETE em", database);
if (modo === "esquema") await conn.query("SELECT RELEASE_LOCK(?)", [nomeBloqueio]);
await conn.end();
