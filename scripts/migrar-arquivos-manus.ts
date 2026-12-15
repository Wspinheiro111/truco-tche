/**
 * Copia para o disco da VPS os arquivos que hoje estão no armazenamento da Manus (P2-073-05). SÓ LEITURA na Manus.
 *
 * Uso (na VPS, com o banco já restaurado e STORAGE_DIR apontando para a pasta de arquivos):
 *   pnpm exec tsx scripts/migrar-arquivos-manus.ts --origem https://novotrucotche.manus.space --simular
 *   pnpm exec tsx scripts/migrar-arquivos-manus.ts --origem https://novotrucotche.manus.space
 *   (opcional) --reescrever-patrocinadores: depois de copiar TUDO sem falha nem pulado, troca sponsors.mediaUrl para /manus-storage/<chave>.
 *       Só escreve no banco da VPS: DATABASE_URL precisa ser loopback e MIGRACAO_BANCO_DESTINO precisa repetir exatamente
 *       "<host>:<porta>/<banco>" (confirmação explícita do banco que será alterado). Roda em transação (tudo ou nada).
 *   (opcional) --substituir-invalidos: troca por cópia nova da origem o arquivo local vazio, truncado ou diferente da origem
 *   (opcional) --aceitar-pulados: não falhar por referências puladas (padrão: pulado = erro, exit 1)
 * Certificados de campeões são privados: só migram se BUILT_IN_FORGE_API_URL e BUILT_IN_FORGE_API_KEY (da Manus)
 * estiverem no ambiente DESTE comando; sem elas ficam "pulados" e listados no relatório. Nunca grave essas
 * variáveis em arquivo.
 * Sai com código 1 se algum arquivo referenciado falhar OU ficar pulado (ex.: certificado sem credencial da origem):
 * não apontar o DNS antes de zerar.
 */
import mysql from "mysql2/promise";
import { ENV } from "../server/_core/env";
import { resolveDatabaseConnection } from "../server/dbSsl";
import { collectClientKeys, keyFromSponsorUrl, migrateFiles } from "../server/migrarArquivos";

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const value = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };

const origin = value("--origem");
if (!origin || !ENV.storageDir || !process.env.DATABASE_URL) {
  console.error("Defina --origem <url da Manus>, STORAGE_DIR e DATABASE_URL.");
  process.exit(2);
}

const url = new URL(process.env.DATABASE_URL);
const conn = resolveDatabaseConnection(url);
const db = await mysql.createConnection({
  host: url.hostname, port: url.port ? Number(url.port) : 3306, user: conn.user, password: conn.password,
  database: url.pathname.replace(/^\//, ""), ssl: conn.ssl,
});

const keys = new Set<string>(await collectClientKeys(process.cwd()));
const [certs] = await db.query("SELECT championCertificateKey AS k FROM onlineTournaments WHERE championCertificateKey IS NOT NULL");
for (const row of certs as Array<{ k: string }>) keys.add(row.k);
const [sponsors] = await db.query("SELECT id, mediaUrl FROM sponsors");
const sponsorKeys = new Map<number, string>();
const semChave: number[] = [];
for (const row of sponsors as Array<{ id: number; mediaUrl: string }>) {
  const k = keyFromSponsorUrl(row.mediaUrl);
  if (k) { keys.add(k); sponsorKeys.set(row.id, k); } else semChave.push(row.id);
}

const forge = process.env.BUILT_IN_FORGE_API_URL && process.env.BUILT_IN_FORGE_API_KEY
  ? { url: process.env.BUILT_IN_FORGE_API_URL, apiKey: process.env.BUILT_IN_FORGE_API_KEY } : undefined;
const report = await migrateFiles({ keys: Array.from(keys), origin, dryRun: flag("--simular"), forge, replaceInvalid: flag("--substituir-invalidos") });
console.log(JSON.stringify({ ...report, patrocinadoresSemChave: semChave }, null, 2));

const incompleto = report.falhas > 0 || (report.puladas > 0 && !flag("--aceitar-pulados"));

if (flag("--reescrever-patrocinadores")) {
  if (flag("--simular")) { console.error("--reescrever-patrocinadores não vale com --simular."); process.exit(2); }
  const alvo = `${url.hostname}:${url.port || "3306"}${url.pathname}`;
  if (!["127.0.0.1", "localhost", "::1"].includes(url.hostname)) {
    console.error(`Recusado: --reescrever-patrocinadores só escreve no banco da VPS (loopback), mas DATABASE_URL aponta para ${url.hostname}.`);
    process.exit(2);
  }
  if (process.env.MIGRACAO_BANCO_DESTINO !== alvo) {
    console.error(`Recusado: defina MIGRACAO_BANCO_DESTINO=${alvo} para confirmar o banco que será alterado.`);
    process.exit(2);
  }
  if (incompleto) { console.error("Recusado: há arquivos com falha ou pulados; nada foi reescrito."); process.exit(1); }
  const ok = new Set(report.itens.filter(i => i.status === "copiado" || i.status === "ja_existe").map(i => i.key));
  await db.beginTransaction();
  try {
    for (const [id, key] of sponsorKeys) {
      if (ok.has(key)) await db.query("UPDATE sponsors SET mediaUrl = ? WHERE id = ?", [`/manus-storage/${key}`, id]);
    }
    await db.commit();
  } catch (err) {
    await db.rollback();
    throw err;
  }
}
await db.end();
if (incompleto) console.error(`Migração INCOMPLETA: ${report.falhas} falha(s), ${report.puladas} pulado(s). Não aponte o DNS.`);
process.exit(incompleto ? 1 : 0);
