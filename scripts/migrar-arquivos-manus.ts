/**
 * Copia para o disco da VPS os arquivos que hoje estão no armazenamento da Manus (P2-073-05). SÓ LEITURA na Manus.
 * A lógica (e os códigos de saída) fica em server/migrarArquivosCli.ts, testada em server/migrarArquivosCli.test.ts.
 *
 * Uso (na VPS, com o banco já restaurado e STORAGE_DIR apontando para a pasta de arquivos):
 *   node dist/scripts/migrar-arquivos-manus.mjs --origem https://novotrucotche.manus.space --simular
 *   node dist/scripts/migrar-arquivos-manus.mjs --origem https://novotrucotche.manus.space
 * Opções:
 *   --substituir-invalidos     troca por cópia nova da origem o arquivo local vazio, truncado ou diferente da origem
 *   --aceitar-pulados          sai com 0 mesmo com itens pulados ou não comparados com a origem (falhas e patrocinadores
 *                              sem chave continuam dando 1). NUNCA libera --reescrever-patrocinadores.
 *   --reescrever-patrocinadores troca sponsors.mediaUrl para /manus-storage/<chave>. Só com: DATABASE_URL em loopback
 *                              (banco da VPS), MIGRACAO_BANCO_DESTINO=<host>:<porta>/<banco> igual ao destino, e TUDO
 *                              resolvido e verificado (zero falhas, pulados, não verificados e patrocinadores sem chave).
 *                              Uma transação só.
 * Certificados de campeões são privados: só são copiados ou comparados se BUILT_IN_FORGE_API_URL e
 * BUILT_IN_FORGE_API_KEY (da Manus) estiverem no ambiente DESTE comando. Nunca grave essas variáveis em arquivo.
 * Códigos de saída: 0 = completa e verificada; 1 = incompleta ou recusada; 2 = uso/configuração inválidos.
 */
import mysql from "mysql2/promise";
import { ENV } from "../server/_core/env";
import { resolveDatabaseConnection } from "../server/dbSsl";
import { runMigrationCli } from "../server/migrarArquivosCli";

if (!process.env.DATABASE_URL) {
  console.error("Defina --origem <url da Manus>, STORAGE_DIR e DATABASE_URL.");
  process.exit(2);
}
const url = new URL(process.env.DATABASE_URL);
const conn = resolveDatabaseConnection(url);
const db = await mysql.createConnection({
  host: url.hostname, port: url.port ? Number(url.port) : 3306, user: conn.user, password: conn.password,
  database: url.pathname.replace(/^\//, ""), ssl: conn.ssl,
});
let code = 1;
try {
  ({ code } = await runMigrationCli({
    args: process.argv.slice(2), env: process.env, databaseUrl: url, db, storageDir: ENV.storageDir, repoRoot: process.cwd(),
  }));
} finally {
  await db.end();
}
process.exit(code);
