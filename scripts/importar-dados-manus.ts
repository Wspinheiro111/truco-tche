/**
 * Leva para o MySQL da VPS os dados que a Manus entregou num ARQUIVO (mysqldump só de dados). Não conecta na Manus.
 * A lógica (e os códigos de saída) fica em server/importarDadosCli.ts, testada em server/importarDadosCli.test.ts e,
 * com MySQL de verdade, em scripts/vps-importar-smoke.sh.
 *
 * Uso (na VPS, com o esquema já criado pelo serviço `esquema` e o jogo PARADO para importar):
 *   node dist/scripts/importar-dados-manus.mjs conferir --arquivo /importacao/<arquivo>.sql
 *   node dist/scripts/importar-dados-manus.mjs importar --arquivo /importacao/<arquivo>.sql --sha256 <64 hex>
 *   node dist/scripts/importar-dados-manus.mjs importar --arquivo ... --sha256 ... --substituir --apagar-linhas <N>
 *     conferir  : só lê. Valida o arquivo contra as tabelas do banco e mostra o SHA-256 e as contagens. Nada é alterado.
 *     importar  : exige o SHA-256 que o conferir mostrou, o jogo parado (nenhuma conexão do truco_app) e o banco sem
 *                 linhas. Enquanto roda, uma barreira (init_connect) recusa conexões novas do truco_app; ela só vale
 *                 enquanto o importador estiver conectado. Carrega tudo numa transação só, com as tabelas travadas,
 *                 lê de volta e compara com o arquivo antes de confirmar. Qualquer recusa desfaz as linhas (ROLLBACK);
 *                 os contadores AUTO_INCREMENT podem avançar mesmo assim.
 *     --substituir --apagar-linhas <N> : apaga as linhas atuais (N = o total exato que o conferir mostrou) e carrega
 *                 o arquivo, na MESMA transação: se a carga for recusada, as linhas antigas continuam lá.
 * Variáveis: MYSQL_ROOT_PASSWORD, MYSQL_HOST (padrão 127.0.0.1, só loopback), MYSQL_PORT (38502), MYSQL_DATABASE (truco).
 * A saída nunca traz valor de linha: só nomes de tabela, coluna e índice, contagens e códigos de erro.
 * Códigos de saída: 0 = conferido (ou importado e conferido); 1 = recusado, linhas do banco como antes;
 * 2 = uso/configuração inválidos; 3 = resultado INDETERMINADO (o COMMIT ou o ROLLBACK ficou sem resposta: a conexão é
 * fechada à força e é preciso rodar conferir e repetir o importar antes de ligar o jogo).
 */
import fs from "node:fs/promises";
import mysql from "mysql2/promise";
import { runImportarDadosCli, type BancoDeImportacao } from "../server/importarDadosCli";

const host = process.env.MYSQL_HOST ?? "127.0.0.1";
const port = Number(process.env.MYSQL_PORT ?? 38502);
const rootPassword = process.env.MYSQL_ROOT_PASSWORD ?? "";

function fail(message: string): never {
  console.error(`[importar-dados] ${message}`);
  process.exit(2);
}
if (!["127.0.0.1", "localhost", "::1"].includes(host)) fail("MYSQL_HOST precisa ser loopback.");
if (!rootPassword) fail("Defina MYSQL_ROOT_PASSWORD.");

// A conexão só é aberta quando o comando precisa do banco: argumento errado sai com 2 sem tocar em nada.
let conn: mysql.Connection | null = null;
let encerrada = false;
const conexao = async () => {
  // Depois de encerrar() nenhuma conexão nova é aberta: um comando a mais cairia numa sessão sem as travas da importação.
  if (encerrada) throw new Error("conexão encerrada");
  return (conn ??= await mysql.createConnection({ host, port, user: "root", password: rootPassword, charset: "UTF8MB4_UNICODE_CI" }));
};
const db: BancoDeImportacao = {
  async consultar(sql, params) {
    const [rows] = await (await conexao()).query(sql, params);
    return Array.isArray(rows) ? (rows as Array<Record<string, unknown>>) : [];
  },
  async executar(sql, valores) {
    await (await conexao()).execute(sql, valores);
  },
  async lerTexto(sql) {
    // typeCast: cada campo sai como o texto que o MySQL mandou (ou null), sem conversão para número ou data.
    const [rows] = await (await conexao()).query({ sql, rowsAsArray: true, typeCast: field => field.string() });
    return rows as Array<Array<string | null>>;
  },
  async encerrar() {
    // destroy() fecha o soquete sem mandar mais nada (nem o "adeus" do protocolo): o MySQL desfaz a transação aberta e
    // solta as travas da sessão.
    encerrada = true;
    const atual = conn;
    conn = null;
    atual?.destroy();
  },
};

let code = 1;
try {
  ({ code } = await runImportarDadosCli({
    args: process.argv.slice(2), database: process.env.MYSQL_DATABASE ?? "truco", db, lerArquivo: caminho => fs.readFile(caminho),
  }));
} finally {
  await (conn as mysql.Connection | null)?.end().catch(() => undefined);
}
process.exit(code);
