import { createHash } from "node:crypto";

/**
 * Lógica do comando `importar-dados-manus`: leva para o MySQL da VPS os dados que a Manus entregou num ARQUIVO
 * (mysqldump só de dados: --no-create-info --complete-insert). Não há conexão com o banco da Manus.
 *
 * Garantias (cada uma tem teste em server/importarDadosCli.test.ts e em scripts/vps-importar-smoke.sh):
 *  - Nada do arquivo é executado como SQL. O arquivo é LIDO por uma gramática fechada (comentários, os SET/LOCK/ALTER
 *    ... KEYS que o mysqldump escreve e INSERT com NULL, número e texto); qualquer outra coisa recusa o arquivo inteiro.
 *    Os valores vão para o banco como PARÂMETROS de um INSERT montado aqui, com tabela e colunas conferidas no banco.
 *  - Tudo ou nada: tabelas travadas (LOCK TABLES ... WRITE), uma transação só; qualquer recusa desfaz tudo (ROLLBACK).
 *    O que o ROLLBACK não devolve são os contadores AUTO_INCREMENT (o InnoDB não os desfaz); as LINHAS voltam todas.
 *  - Enquanto importa, o jogo não conecta: uma barreira (init_connect) recusa conexões novas do truco_app só enquanto
 *    a sessão do importador segura a trava nomeada dela; se o importador cair, a trava some e a barreira fica inerte.
 *  - Antes de confirmar, cada tabela é lida de volta e comparada, valor por valor, com o arquivo.
 *  - O importador só diz o que conseguiu CONFIRMAR: "nada foi alterado" antes de qualquer escrita, "carga desfeita"
 *    com o ROLLBACK respondido, "importado" com o COMMIT respondido. Sem resposta do ROLLBACK ou do COMMIT, a conexão é
 *    fechada à força (nunca UNLOCK TABLES, que confirmaria a transação) e o resultado sai como INDETERMINADO.
 *  - A saída nunca traz valor de linha (dados pessoais): só nomes de tabela/coluna/índice, contagens e códigos de erro.
 *
 * Devolve o CÓDIGO DE SAÍDA: 0 = conferido (ou importado e conferido); 1 = recusado, linhas do banco como antes;
 * 2 = uso inválido; 3 = resultado indeterminado (não deu para confirmar nem o COMMIT nem o ROLLBACK).
 */
export class ErroDeImportacao extends Error {}

export type Valor = null | { tipo: "numero" | "texto"; valor: string };
export type SecaoDoArquivo = { tabela: string; colunas: string[] | null; linhas: Valor[][] };
export type ArquivoDeDados = { secoes: SecaoDoArquivo[]; concluidoEm: string };

const NOME = "[A-Za-z0-9_$]{1,64}";
// Ajustes de sessão que o mysqldump escreve no começo e no fim, entre "/*!NNNNN" e o fecho do comentário. São só conferidos, nunca executados.
const AJUSTES_DO_DUMP = new Set([
  "40101 SET @OLD_CHARACTER_SET_CLIENT=@@CHARACTER_SET_CLIENT",
  "40101 SET @OLD_CHARACTER_SET_RESULTS=@@CHARACTER_SET_RESULTS",
  "40101 SET @OLD_COLLATION_CONNECTION=@@COLLATION_CONNECTION",
  "50503 SET NAMES utf8mb4",
  "40103 SET @OLD_TIME_ZONE=@@TIME_ZONE",
  "40103 SET TIME_ZONE='+00:00'",
  "40014 SET @OLD_UNIQUE_CHECKS=@@UNIQUE_CHECKS, UNIQUE_CHECKS=0",
  "40014 SET @OLD_FOREIGN_KEY_CHECKS=@@FOREIGN_KEY_CHECKS, FOREIGN_KEY_CHECKS=0",
  "40101 SET @OLD_SQL_MODE=@@SQL_MODE, SQL_MODE='NO_AUTO_VALUE_ON_ZERO'",
  "40111 SET @OLD_SQL_NOTES=@@SQL_NOTES, SQL_NOTES=0",
  "40103 SET TIME_ZONE=@OLD_TIME_ZONE",
  "40101 SET SQL_MODE=@OLD_SQL_MODE",
  "40014 SET FOREIGN_KEY_CHECKS=@OLD_FOREIGN_KEY_CHECKS",
  "40014 SET UNIQUE_CHECKS=@OLD_UNIQUE_CHECKS",
  "40101 SET CHARACTER_SET_CLIENT=@OLD_CHARACTER_SET_CLIENT",
  "40101 SET CHARACTER_SET_RESULTS=@OLD_CHARACTER_SET_RESULTS",
  "40101 SET COLLATION_CONNECTION=@OLD_COLLATION_CONNECTION",
  "40111 SET SQL_NOTES=@OLD_SQL_NOTES",
]);
const CHAVES = new RegExp(`^40000 ALTER TABLE \`(${NOME})\` (?:DISABLE|ENABLE) KEYS$`);
const FIM_DO_DUMP = /^-- Dump completed on (\d{4}-\d\d-\d\d +\d\d?:\d\d:\d\d)$/;
/** Escapes de texto com significado fixo no MySQL (o mysqldump usa \0 \n \r \\ \' \" \Z). Outro escape recusa o arquivo. */
const ESCAPES: Record<string, string> = { "0": "\0", "'": "'", '"': '"', b: "\b", n: "\n", r: "\r", t: "\t", Z: "\x1a", "\\": "\\" };

/**
 * Lê o arquivo inteiro pela gramática fechada. Não consulta banco nenhum. As mensagens de erro trazem só o número da
 * linha do arquivo e o motivo, nunca o conteúdo.
 */
export function lerArquivoDeDados(bytes: Uint8Array): ArquivoDeDados {
  let s: string;
  try {
    // ignoreBOM: o BOM NÃO é descartado em silêncio; ele sobra no texto e a gramática o recusa.
    s = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new ErroDeImportacao("o arquivo não é UTF-8 válido");
  }
  let i = 0;
  const falha = (motivo: string, pos = i): never => {
    let linha = 1;
    for (let k = s.indexOf("\n"); k !== -1 && k < pos; k = s.indexOf("\n", k + 1)) linha++;
    throw new ErroDeImportacao(`linha ${linha} do arquivo: ${motivo}`);
  };
  const casa = (re: RegExp): RegExpExecArray | null => {
    re.lastIndex = i;
    const m = re.exec(s);
    if (m) i = re.lastIndex;
    return m;
  };
  const espacos = () => { while (s[i] === " " || s[i] === "\n" || s[i] === "\t") i++; };
  const exige = (texto: string, oQue: string) => {
    espacos();
    if (!s.startsWith(texto, i)) falha(`esperava ${oQue}`);
    i += texto.length;
  };

  const reLock = new RegExp(`LOCK TABLES \`(${NOME})\` WRITE;`, "y");
  const reInsert = new RegExp(`INSERT INTO \`(${NOME})\` \\(`, "y");
  const reColuna = new RegExp(`\`(${NOME})\``, "y");
  const reNumero = new RegExp("-?\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?", "y");

  const secoes: SecaoDoArquivo[] = [];
  const vistas = new Set<string>();
  let atual: SecaoDoArquivo | null = null;
  let nomesUtf8 = false;
  let fusoUtc = false;
  let concluidoEm: string | null = null;

  const texto = (): string => {
    const inicio = i;
    i++;
    let saida = "";
    let trecho = i;
    for (;;) {
      if (i >= s.length) falha("texto entre aspas sem fim", inicio);
      const c = s[i];
      if (c === "\\") {
        const real = ESCAPES[s[i + 1] ?? ""];
        if (real === undefined) falha("sequência de escape não esperada num texto");
        saida += s.slice(trecho, i) + real;
        i += 2;
        trecho = i;
      } else if (c === "'") {
        saida += s.slice(trecho, i);
        if (s[i + 1] === "'") { saida += "'"; i += 2; trecho = i; continue; }
        i++;
        return saida;
      } else {
        i++;
      }
    }
  };
  const valor = (): Valor => {
    espacos();
    if (s[i] === "'") return { tipo: "texto", valor: texto() };
    if (s.startsWith("NULL", i)) { i += 4; return null; }
    // "0x..." (binário em hexadecimal) começa com dígito: recusado aqui, antes de virar o número 0.
    if (s[i] === "0" && (s[i + 1] === "x" || s[i + 1] === "X")) falha("valor não suportado (só NULL, número e texto entre aspas)");
    const m = casa(reNumero);
    if (!m) falha("valor não suportado (só NULL, número e texto entre aspas)");
    return { tipo: "numero", valor: m![0] };
  };
  const insert = (tabela: string) => {
    if (!atual || atual.tabela !== tabela) falha("INSERT fora da seção (LOCK TABLES) da própria tabela");
    if (!nomesUtf8 || !fusoUtc) falha("dados antes de o arquivo declarar SET NAMES utf8mb4 e TIME_ZONE='+00:00'");
    const colunas: string[] = [];
    for (;;) {
      espacos();
      const m = casa(reColuna);
      if (!m) falha("esperava o nome de uma coluna entre crases");
      if (colunas.includes(m![1])) falha(`coluna ${m![1]} repetida no INSERT da tabela ${tabela}`);
      colunas.push(m![1]);
      espacos();
      if (s[i] === ",") { i++; continue; }
      break;
    }
    exige(")", "o fim da lista de colunas");
    exige("VALUES", "VALUES");
    if (atual!.colunas && atual!.colunas.join(",") !== colunas.join(",")) falha(`os INSERT da tabela ${tabela} não têm a mesma lista de colunas`);
    atual!.colunas = colunas;
    for (;;) {
      exige("(", "o começo de uma linha de valores");
      const linha: Valor[] = [];
      for (;;) {
        linha.push(valor());
        espacos();
        if (s[i] === ",") { i++; continue; }
        break;
      }
      exige(")", "o fim de uma linha de valores");
      if (linha.length !== colunas.length) falha(`linha com ${linha.length} valor(es) para ${colunas.length} coluna(s) na tabela ${tabela}`);
      atual!.linhas.push(linha);
      espacos();
      if (s[i] === ",") { i++; continue; }
      break;
    }
    exige(";", "o fim do INSERT");
  };

  for (;;) {
    espacos();
    if (i >= s.length) break;
    const inicio = i;
    if (s.startsWith("--", i)) {
      const fim = s.indexOf("\n", i);
      const comentario = s.slice(i, fim === -1 ? s.length : fim);
      i = fim === -1 ? s.length : fim;
      if (concluidoEm !== null) falha("conteúdo depois da linha final do dump", inicio);
      const m = FIM_DO_DUMP.exec(comentario);
      if (m) concluidoEm = m[1];
      continue;
    }
    if (concluidoEm !== null) falha("conteúdo depois da linha final do dump");
    if (s.startsWith("/*!", i)) {
      const fim = s.indexOf("*/", i);
      if (fim === -1 || s[fim + 2] !== ";") falha("instrução não reconhecida");
      const ajuste = s.slice(i + 3, fim).trim();
      i = fim + 3;
      const chaves = CHAVES.exec(ajuste);
      if (chaves) {
        if (!atual || atual.tabela !== chaves[1]) falha("ALTER TABLE ... KEYS fora da seção da própria tabela", inicio);
        continue;
      }
      if (!AJUSTES_DO_DUMP.has(ajuste) || atual) falha("instrução não reconhecida", inicio);
      if (ajuste === "50503 SET NAMES utf8mb4") nomesUtf8 = true;
      if (ajuste === "40103 SET TIME_ZONE='+00:00'") fusoUtc = true;
      continue;
    }
    let m = casa(reLock);
    if (m) {
      if (atual) falha("LOCK TABLES dentro de outra seção", inicio);
      if (vistas.has(m[1])) falha(`a tabela ${m[1]} aparece em duas seções do arquivo`, inicio);
      vistas.add(m[1]);
      atual = { tabela: m[1], colunas: null, linhas: [] };
      continue;
    }
    if (s.startsWith("UNLOCK TABLES;", i)) {
      if (!atual) falha("UNLOCK TABLES sem seção aberta");
      i += "UNLOCK TABLES;".length;
      secoes.push(atual!);
      atual = null;
      continue;
    }
    m = casa(reInsert);
    if (m) { insert(m[1]); continue; }
    falha("instrução não reconhecida");
  }
  if (atual) falha("o arquivo termina no meio de uma seção");
  if (concluidoEm === null) throw new ErroDeImportacao("arquivo incompleto: falta a linha final \"-- Dump completed on ...\"");
  return { secoes, concluidoEm };
}

export type Esquema = {
  /** tabela -> colunas na ordem do banco, com o tipo (DATA_TYPE) */
  tabelas: Map<string, Array<{ nome: string; tipo: string }>>;
  /** pares filha -> mãe das chaves estrangeiras (as duas tabelas são deste banco: chave para fora dele é recusada antes) */
  dependencias: Array<{ filha: string; mae: string }>;
};

/** Tabelas que podem vir no arquivo e não fazem parte do jogo: são contadas no relatório e não entram no banco. */
export const TABELAS_IGNORADAS = ["__drizzle_migrations"];

const INTEIROS = new Set(["tinyint", "smallint", "mediumint", "int", "bigint"]);
const TEXTOS = new Set(["varchar", "tinytext", "text", "mediumtext", "longtext", "enum"]);
/** Os únicos tipos de coluna (DATA_TYPE) que o importador carrega e sabe ler de volta. */
const TIPOS_SUPORTADOS = new Set([...Array.from(INTEIROS), ...Array.from(TEXTOS), "timestamp", "datetime", "date"]);
const INTEIRO = /^(?:0|-?[1-9]\d*)$/;
const DATA_HORA = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d{1,6})?$/;
const DATA = /^\d{4}-\d\d-\d\d$/;

function valorCabe(tipo: string, v: Valor): boolean {
  if (v === null) return true;
  if (INTEIROS.has(tipo)) return v.tipo === "numero" && INTEIRO.test(v.valor);
  if (TEXTOS.has(tipo)) return v.tipo === "texto";
  if (tipo === "timestamp" || tipo === "datetime") return v.tipo === "texto" && DATA_HORA.test(v.valor);
  if (tipo === "date") return v.tipo === "texto" && DATA.test(v.valor);
  return false;
}

export type Plano = {
  /** tabelas do banco, mães antes das filhas */
  ordem: string[];
  /** por tabela do banco: colunas na ordem do arquivo e as linhas como texto (ou null) */
  tabelas: Map<string, { colunas: string[]; linhas: Array<Array<string | null>> }>;
  ignoradas: Array<{ tabela: string; linhas: number }>;
  totalLinhas: number;
};

/** Confere o arquivo contra o esquema do banco e monta a ordem de carga. Não toca no banco. */
export function montarPlano(arquivo: ArquivoDeDados, esquema: Esquema): Plano {
  // Os tipos são conferidos no ESQUEMA, coluna por coluna, haja ou não linha para a tabela: uma coluna de tipo que o
  // importador não conhece não passa só porque o arquivo a traz vazia ou com NULL em todas as linhas.
  for (const [tabela, colunas] of Array.from(esquema.tabelas)) {
    for (const coluna of colunas) {
      if (!TIPOS_SUPORTADOS.has(coluna.tipo)) {
        throw new ErroDeImportacao(`a coluna ${coluna.nome} da tabela ${tabela} do banco é do tipo ${/^[a-z0-9 ]{1,32}$/.test(coluna.tipo) ? coluna.tipo : "(desconhecido)"}, que o importador não carrega`);
      }
    }
  }
  const porNome = new Map(arquivo.secoes.map(secao => [secao.tabela, secao]));
  const ignoradas: Plano["ignoradas"] = [];
  for (const secao of arquivo.secoes) {
    if (esquema.tabelas.has(secao.tabela)) continue;
    if (!TABELAS_IGNORADAS.includes(secao.tabela)) throw new ErroDeImportacao(`a tabela ${secao.tabela} do arquivo não existe no banco`);
    ignoradas.push({ tabela: secao.tabela, linhas: secao.linhas.length });
  }
  const tabelas: Plano["tabelas"] = new Map();
  let totalLinhas = 0;
  for (const [tabela, colunasDoBanco] of Array.from(esquema.tabelas)) {
    const secao = porNome.get(tabela);
    if (!secao) throw new ErroDeImportacao(`o arquivo não tem a seção da tabela ${tabela} (arquivo incompleto ou de outra versão do jogo)`);
    if (!secao.colunas) { tabelas.set(tabela, { colunas: [], linhas: [] }); continue; }
    const noBanco = new Map(colunasDoBanco.map(coluna => [coluna.nome, coluna.tipo]));
    const sobram = secao.colunas.filter(coluna => !noBanco.has(coluna));
    const faltam = colunasDoBanco.map(coluna => coluna.nome).filter(coluna => !secao.colunas!.includes(coluna));
    if (sobram.length || faltam.length) {
      throw new ErroDeImportacao(`as colunas da tabela ${tabela} não são as do banco` +
        (sobram.length ? `; só no arquivo: ${sobram.join(", ")}` : "") + (faltam.length ? `; só no banco: ${faltam.join(", ")}` : ""));
    }
    const tipos = secao.colunas.map(coluna => noBanco.get(coluna)!);
    const linhas = secao.linhas.map((linha, n) => linha.map((v, c) => {
      if (!valorCabe(tipos[c], v)) {
        throw new ErroDeImportacao(`tabela ${tabela}, linha ${n + 1}, coluna ${secao.colunas![c]}: o valor do arquivo não serve para o tipo ${tipos[c]}`);
      }
      return v === null ? null : v.valor;
    }));
    tabelas.set(tabela, { colunas: secao.colunas, linhas });
    totalLinhas += linhas.length;
  }
  return { ordem: ordemDeCarga(esquema), tabelas, ignoradas, totalLinhas };
}

/** Mães antes das filhas (chaves estrangeiras), em ordem alfabética entre as que não dependem uma da outra. */
export function ordemDeCarga(esquema: Esquema): string[] {
  const faltam = new Map<string, Set<string>>();
  for (const tabela of Array.from(esquema.tabelas.keys())) faltam.set(tabela, new Set());
  for (const { filha, mae } of esquema.dependencias) {
    if (!faltam.has(filha) || !faltam.has(mae)) throw new ErroDeImportacao(`chave estrangeira entre ${filha} e ${mae} aponta para fora do banco`);
    faltam.get(filha)!.add(mae);
  }
  const ordem: string[] = [];
  while (faltam.size) {
    const livres = Array.from(faltam.keys()).filter(tabela => faltam.get(tabela)!.size === 0).sort();
    if (!livres.length) throw new ErroDeImportacao(`chaves estrangeiras em ciclo entre: ${Array.from(faltam.keys()).sort().join(", ")}`);
    for (const tabela of livres) {
      ordem.push(tabela);
      faltam.delete(tabela);
      faltam.forEach(maes => maes.delete(tabela));
    }
  }
  return ordem;
}

/**
 * Compara o que foi lido de volta do banco com o arquivo, sem depender da ordem das linhas: `diferentes` é quantas
 * linhas de um lado não têm linha igual do outro. Os nomes das colunas só saem quando sobra a mesma quantidade dos
 * dois lados (valor trocado, não linha a mais ou a menos).
 */
export function compararLinhas(colunas: string[], esperadas: Array<Array<string | null>>, lidas: Array<Array<string | null>>): { diferentes: number; colunas: string[] } {
  const saldo = new Map<string, number>();
  for (const linha of esperadas) { const chave = JSON.stringify(linha); saldo.set(chave, (saldo.get(chave) ?? 0) + 1); }
  for (const linha of lidas) { const chave = JSON.stringify(linha); saldo.set(chave, (saldo.get(chave) ?? 0) - 1); }
  const soNoArquivo: string[] = [];
  const soNoBanco: string[] = [];
  saldo.forEach((n, chave) => { for (let k = 0; k < Math.abs(n); k++) (n > 0 ? soNoArquivo : soNoBanco).push(chave); });
  const colunasDiferentes = new Set<string>();
  if (soNoArquivo.length === soNoBanco.length) {
    soNoArquivo.sort();
    soNoBanco.sort();
    soNoArquivo.forEach((chave, n) => {
      const x = JSON.parse(chave) as Array<string | null>;
      const y = JSON.parse(soNoBanco[n]) as Array<string | null>;
      colunas.forEach((coluna, c) => { if (x[c] !== y[c]) colunasDiferentes.add(coluna); });
    });
  }
  return { diferentes: Math.max(soNoArquivo.length, soNoBanco.length), colunas: Array.from(colunasDiferentes) };
}

/**
 * Erro do MySQL sem o texto dele: a mensagem do servidor pode trazer o valor recusado (um e-mail, por exemplo).
 * Sai só o código e, quando o FINAL da mensagem tem a forma fixa do MySQL, o nome do índice, da coluna ou da chave.
 */
export function descreverErroDoBanco(erro: unknown): string {
  const e = (erro ?? {}) as { code?: unknown; errno?: unknown; sqlMessage?: unknown };
  const codigo = typeof e.code === "string" && /^[A-Z0-9_]{1,64}$/.test(e.code) ? e.code : "erro sem código";
  const numero = typeof e.errno === "number" ? ` (${e.errno})` : "";
  const mensagem = typeof e.sqlMessage === "string" ? e.sqlMessage : "";
  let detalhe = "";
  if (e.errno === 1062) {
    const m = /for key '([A-Za-z0-9_$.]{1,130})'$/.exec(mensagem);
    if (m) detalhe = `, índice ${m[1]}`;
  } else if (e.errno === 1452) {
    const m = /CONSTRAINT `([A-Za-z0-9_$]{1,64})` FOREIGN KEY/.exec(mensagem);
    if (m) detalhe = `, chave estrangeira ${m[1]}`;
  } else {
    const m = /for column '([A-Za-z0-9_$]{1,64})' at row \d+$/.exec(mensagem) ?? /^Column '([A-Za-z0-9_$]{1,64})' cannot be null$/.exec(mensagem);
    if (m) detalhe = `, coluna ${m[1]}`;
  }
  return `${codigo}${numero}${detalhe}`;
}

export type BancoDeImportacao = {
  /** Consulta ou comando com parâmetros; devolve as linhas como objetos (vazio para comandos). */
  consultar(sql: string, params?: unknown[]): Promise<Array<Record<string, unknown>>>;
  /** Instrução preparada só com texto e NULL como parâmetros. */
  executar(sql: string, valores: Array<string | null>): Promise<void>;
  /** Lê linhas com TODOS os campos como texto (ou null), na ordem das colunas do SELECT. */
  lerTexto(sql: string): Promise<Array<Array<string | null>>>;
  /**
   * Fecha a conexão À FORÇA, sem mandar mais nenhum comando. Ao perder a sessão, o MySQL desfaz a transação que
   * estiver aberta e solta as travas de tabela e as travas nomeadas dela. Depois disso nenhum outro método é chamado.
   */
  encerrar(): Promise<void>;
};

export type ImportarDadosOptions = {
  args: string[];
  /** Nome do banco de destino (MYSQL_DATABASE). */
  database: string;
  db: BancoDeImportacao;
  lerArquivo: (caminho: string) => Promise<Uint8Array>;
  out?: (text: string) => void;
  err?: (text: string) => void;
};

const USUARIO_DO_JOGO = "truco_app";
const MODO_SQL = "ONLY_FULL_GROUP_BY,STRICT_TRANS_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION,NO_AUTO_VALUE_ON_ZERO";
const USO = "Uso: importar-dados-manus conferir --arquivo <caminho> | importar --arquivo <caminho> --sha256 <64 hex> [--substituir --apagar-linhas <N>]";

async function lerEsquema(db: BancoDeImportacao, database: string): Promise<Esquema> {
  const tabelas: Esquema["tabelas"] = new Map();
  for (const linha of await db.consultar(
    "SELECT TABLE_NAME AS tabela, TABLE_TYPE AS classe, ENGINE AS motor FROM information_schema.tables WHERE table_schema = ? ORDER BY TABLE_NAME", [database])) {
    const tabela = String(linha.tabela);
    if (!new RegExp(`^${NOME}$`).test(tabela)) throw new ErroDeImportacao("o banco tem tabela com nome fora de letras, números, _ e $");
    if (String(linha.classe) !== "BASE TABLE" || String(linha.motor) !== "InnoDB") throw new ErroDeImportacao(`a tabela ${tabela} do banco não é uma tabela InnoDB comum`);
    tabelas.set(tabela, []);
  }
  for (const linha of await db.consultar(
    "SELECT TABLE_NAME AS tabela, COLUMN_NAME AS coluna, DATA_TYPE AS tipo FROM information_schema.columns WHERE table_schema = ? ORDER BY TABLE_NAME, ORDINAL_POSITION", [database])) {
    const coluna = String(linha.coluna);
    if (!new RegExp(`^${NOME}$`).test(coluna)) throw new ErroDeImportacao(`a tabela ${String(linha.tabela)} tem coluna com nome fora de letras, números, _ e $`);
    tabelas.get(String(linha.tabela))?.push({ nome: coluna, tipo: String(linha.tipo).toLowerCase() });
  }
  // Chave estrangeira que cruza a fronteira do banco é recusada, nos dois sentidos: o NOME da tabela do outro lado pode
  // coincidir com o de uma tabela daqui, então o que vale é o banco (TABLE_SCHEMA / REFERENCED_TABLE_SCHEMA) de cada lado.
  const dependencias: Esquema["dependencias"] = [];
  for (const linha of await db.consultar(
    "SELECT DISTINCT TABLE_SCHEMA AS bancoDaFilha, TABLE_NAME AS filha, REFERENCED_TABLE_SCHEMA AS bancoDaMae, REFERENCED_TABLE_NAME AS mae FROM information_schema.key_column_usage " +
    "WHERE (TABLE_SCHEMA = ? OR REFERENCED_TABLE_SCHEMA = ?) AND REFERENCED_TABLE_NAME IS NOT NULL", [database, database])) {
    if (String(linha.bancoDaFilha) !== database) {
      throw new ErroDeImportacao(`uma tabela de OUTRO banco tem chave estrangeira para a tabela ${tabelas.has(String(linha.mae)) ? String(linha.mae) : "(desconhecida)"} deste: o importador só carrega banco sem dependência externa`);
    }
    if (String(linha.bancoDaMae) !== database) {
      throw new ErroDeImportacao(`a tabela ${tabelas.has(String(linha.filha)) ? String(linha.filha) : "(desconhecida)"} tem chave estrangeira para uma tabela de OUTRO banco: o importador só carrega banco sem dependência externa`);
    }
    dependencias.push({ filha: String(linha.filha), mae: String(linha.mae) });
  }
  return { tabelas, dependencias };
}

export async function runImportarDadosCli(options: ImportarDadosOptions): Promise<{ code: number }> {
  const { db, database } = options;
  const out = (texto: string) => (options.out ?? (t => console.log(t)))(`[importar-dados] ${texto}`);
  const err = (texto: string) => (options.err ?? (t => console.error(t)))(`[importar-dados] ${texto}`);
  const uso = (motivo: string) => { err(`${motivo} ${USO}`); return { code: 2 }; };

  const [modo, ...resto] = options.args;
  if (modo !== "conferir" && modo !== "importar") return uso("Modo inválido.");
  const opcoes = new Map<string, string>();
  let substituir = false;
  for (let n = 0; n < resto.length; n++) {
    const nome = resto[n];
    if (nome === "--substituir" && modo === "importar" && !substituir) { substituir = true; continue; }
    const aceitas = modo === "importar" ? ["--arquivo", "--sha256", "--apagar-linhas"] : ["--arquivo"];
    if (!aceitas.includes(nome) || opcoes.has(nome) || resto[n + 1] === undefined) return uso(`Opção inválida ou repetida: ${/^--[a-z0-9-]{1,30}$/.test(nome) ? nome : "(argumento)"}.`);
    opcoes.set(nome, resto[++n]);
  }
  const arquivo = opcoes.get("--arquivo");
  if (!arquivo) return uso("Falta --arquivo.");
  if (!new RegExp(`^${NOME}$`).test(database)) return uso("MYSQL_DATABASE inválido.");
  const sha256Esperado = opcoes.get("--sha256")?.toLowerCase();
  const apagarLinhas = opcoes.get("--apagar-linhas");
  if (modo === "importar") {
    if (!sha256Esperado || !/^[0-9a-f]{64}$/.test(sha256Esperado)) return uso("Falta --sha256 com os 64 caracteres que o modo conferir mostrou.");
    if (substituir !== (apagarLinhas !== undefined)) return uso("--substituir e --apagar-linhas <N> só valem juntos.");
    if (apagarLinhas !== undefined && !/^(?:0|[1-9]\d{0,14})$/.test(apagarLinhas)) return uso("--apagar-linhas precisa ser um número inteiro.");
  }

  let bytes: Uint8Array;
  try {
    bytes = await options.lerArquivo(arquivo);
  } catch {
    err("Não deu para ler o arquivo indicado em --arquivo.");
    return { code: 2 };
  }
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const q = (nome: string) => `\`${database}\`.\`${nome}\``;
  const nomeBloqueio = `truco_esquema_${database}`;
  // Barreira de manutenção: enquanto ESTA sessão segurar a trava nomeada, toda conexão nova do usuário do jogo falha no
  // init_connect (a soma estoura de propósito, erro 1690) e o MySQL a derruba antes do primeiro comando. A trava é da
  // sessão: se o importador cair, ela some sozinha e a mesma linha de init_connect deixa de recusar quem quer que seja.
  const nomeBarreira = "truco_importacao_instancia";
  const barreira = `SET @truco_manutencao = 18446744073709551615 + (SUBSTRING_INDEX(USER(), '@', 1) = '${USUARIO_DO_JOGO}' AND IS_FREE_LOCK('${nomeBarreira}') = 0)`;
  // Até onde a importação foi. As marcas de escrita, de COMMIT e da barreira são postas ANTES de o comando ser enviado
  // (na dúvida, vale o lado seguro); as das travas, DEPOIS da resposta (só conta o que o banco confirmou).
  let bloqueio = false;
  let travaDaBarreira = false;
  let barreiraPosta = false;
  let travadas = false;
  let escritaEnviada = false;
  let commitEnviado = false;
  let confirmado = false;
  let motivo = "erro inesperado";
  try {
    if (modo === "importar" && sha256 !== sha256Esperado) {
      throw new ErroDeImportacao("o SHA-256 do arquivo não é o de --sha256: este não é o arquivo que foi conferido");
    }
    const dados = lerArquivoDeDados(bytes);
    out(`arquivo: ${bytes.length} bytes, sha256 ${sha256}, dump concluído em ${dados.concluidoEm}`);

    if (modo === "importar") {
      const [linha] = await db.consultar("SELECT GET_LOCK(?, 0) AS ok", [nomeBloqueio]);
      if (Number(linha?.ok) !== 1) throw new ErroDeImportacao(`outra preparação do banco "${database}" está em andamento (bloqueio ${nomeBloqueio})`);
      bloqueio = true;
      await db.consultar(`SET SESSION time_zone = '+00:00', sql_mode = '${MODO_SQL}', foreign_key_checks = 1, unique_checks = 1, lock_wait_timeout = 30, autocommit = 0`);
    }
    const esquema = await lerEsquema(db, database);
    if (!esquema.tabelas.size) throw new ErroDeImportacao(`o banco "${database}" não tem tabelas: crie o esquema antes (serviço esquema)`);
    const plano = montarPlano(dados, esquema);
    const contar = async () => {
      const contagem = new Map<string, number>();
      for (const tabela of plano.ordem) contagem.set(tabela, Number((await db.consultar(`SELECT COUNT(*) AS n FROM ${q(tabela)}`))[0].n));
      return contagem;
    };
    const tabela = (titulo: string, no: (nome: string) => number) => {
      out(`${"tabela".padEnd(28)} ${"arquivo".padStart(8)} ${titulo.padStart(8)}`);
      for (const nome of [...plano.ordem].sort()) out(`${nome.padEnd(28)} ${String(plano.tabelas.get(nome)!.linhas.length).padStart(8)} ${String(no(nome)).padStart(8)}`);
    };
    const comLinhas = plano.ordem.filter(nome => plano.tabelas.get(nome)!.linhas.length > 0).length;
    out(`o arquivo cobre as ${plano.ordem.length} tabelas do banco: ${plano.totalLinhas} linha(s) em ${comLinhas} tabela(s)`);
    for (const ignorada of plano.ignoradas) out(`fora do jogo, não entra no banco: ${ignorada.tabela} (${ignorada.linhas} linha(s) no arquivo)`);

    if (modo === "conferir") {
      const agora = await contar();
      const total = Array.from(agora.values()).reduce((a, b) => a + b, 0);
      tabela("banco", nome => agora.get(nome)!);
      out(`CONFERIDO: o arquivo serve para este banco. Nada foi alterado. O banco tem hoje ${total} linha(s).`);
      out(total === 0
        ? `Para importar: importar --arquivo <caminho> --sha256 ${sha256}`
        : `Para trocar as ${total} linha(s) do banco pelas do arquivo: importar --arquivo <caminho> --sha256 ${sha256} --substituir --apagar-linhas ${total}`);
      return { code: 0 };
    }

    // A barreira entra ANTES da primeira verificação: daqui até o fim nenhuma conexão nova do jogo se completa, então não
    // sobra intervalo entre "ninguém do jogo conectado" e "tabelas travadas". Um init_connect que não seja o deste
    // importador não é substituído, e uma conta do jogo com privilégio que pula o init_connect é recusada.
    // A trava da barreira é da INSTÂNCIA do MySQL, como o init_connect: vale para todos os bancos e é pega ANTES de ler ou
    // mexer no init_connect. Uma execução que não a consegue (ou que recusa depois dela) nunca toca na barreira de outra.
    const [trava] = await db.consultar("SELECT GET_LOCK(?, 0) AS ok", [nomeBarreira]);
    if (Number(trava?.ok) !== 1) throw new ErroDeImportacao(`outra importação está em andamento nesta instância do MySQL (bloqueio ${nomeBarreira})`);
    travaDaBarreira = true;
    const atual = String((await db.consultar("SELECT @@GLOBAL.init_connect AS atual"))[0]?.atual ?? "");
    if (atual !== "" && atual !== barreira) {
      throw new ErroDeImportacao("o MySQL já tem um init_connect que não é a barreira deste importador, e ele não é substituído: importe com o init_connect vazio");
    }
    const privilegiadas = Number((await db.consultar(
      "SELECT COUNT(*) AS n FROM information_schema.user_privileges WHERE GRANTEE LIKE ? AND PRIVILEGE_TYPE IN ('SUPER', 'CONNECTION_ADMIN')",
      [`'${USUARIO_DO_JOGO.replace(/_/g, "\\_")}'@%`]))[0]?.n);
    if (privilegiadas !== 0) {
      throw new ErroDeImportacao(`a conta ${USUARIO_DO_JOGO} tem privilégio administrativo de conexão (SUPER ou CONNECTION_ADMIN): a barreira de manutenção não vale para ela`);
    }
    // Papéis podem trazer SUPER/CONNECTION_ADMIN no login e pular o init_connect, e os privilégios deles não aparecem na
    // consulta acima. O jogo não usa papéis: qualquer papel dado à conta, ou obrigatório para todas, é recusado (nada é revogado).
    const papeis = Number((await db.consultar("SELECT COUNT(*) AS n FROM mysql.role_edges WHERE TO_USER = ?", [USUARIO_DO_JOGO]))[0]?.n);
    if (papeis !== 0) {
      throw new ErroDeImportacao(`a conta ${USUARIO_DO_JOGO} tem papel (role) atribuído: um papel pode trazer privilégio que pula a barreira de manutenção, e o jogo não usa papéis`);
    }
    const obrigatorios = String((await db.consultar("SELECT @@GLOBAL.mandatory_roles AS m"))[0]?.m ?? "");
    if (obrigatorios !== "") {
      throw new ErroDeImportacao("o MySQL tem papéis obrigatórios (mandatory_roles) que valem para todas as contas, inclusive a do jogo, e podem pular a barreira de manutenção");
    }
    barreiraPosta = true;
    await db.consultar("SET GLOBAL init_connect = ?", [barreira]);
    const conexoesDoJogo = async () => (await db.consultar("SHOW PROCESSLIST")).filter(linha => String(linha.User) === USUARIO_DO_JOGO).length;
    const doJogo = await conexoesDoJogo();
    if (doJogo > 0) throw new ErroDeImportacao(`o jogo está ligado (${doJogo} conexão(ões) do ${USUARIO_DO_JOGO}): pare o serviço app antes de importar`);
    try {
      await db.consultar(`LOCK TABLES ${plano.ordem.map(nome => `${q(nome)} WRITE`).join(", ")}`);
    } catch (erro) {
      throw new ErroDeImportacao(`não deu para travar as tabelas, o banco está em uso (${descreverErroDoBanco(erro)})`);
    }
    travadas = true;
    // Segunda verificação, já com as tabelas travadas: defesa a mais, para o caso de a barreira não ter valido.
    const depoisDasTravas = await conexoesDoJogo();
    if (depoisDasTravas > 0) {
      throw new ErroDeImportacao(`o jogo conectou durante a preparação (${depoisDasTravas} conexão(ões) do ${USUARIO_DO_JOGO} com as tabelas já travadas): pare o serviço app antes de importar`);
    }
    const antes = await contar();
    const totalAntes = Array.from(antes.values()).reduce((a, b) => a + b, 0);
    if (!substituir && totalAntes > 0) {
      tabela("banco", nome => antes.get(nome)!);
      throw new ErroDeImportacao(`o banco já tem ${totalAntes} linha(s). Para trocá-las pelas do arquivo: --substituir --apagar-linhas ${totalAntes}`);
    }
    if (substituir && String(totalAntes) !== apagarLinhas) {
      throw new ErroDeImportacao(`--apagar-linhas ${apagarLinhas} não confere: o banco tem ${totalAntes} linha(s). Rode conferir de novo`);
    }
    escritaEnviada = true;
    if (substituir) {
      for (const nome of [...plano.ordem].reverse()) await db.consultar(`DELETE FROM ${q(nome)}`);
    }
    for (const nome of plano.ordem) {
      const { colunas, linhas } = plano.tabelas.get(nome)!;
      if (!linhas.length) continue;
      const sql = `INSERT INTO ${q(nome)} (${colunas.map(coluna => `\`${coluna}\``).join(", ")}) VALUES (${colunas.map(() => "?").join(", ")})`;
      for (let n = 0; n < linhas.length; n++) {
        try {
          await db.executar(sql, linhas[n]);
        } catch (erro) {
          throw new ErroDeImportacao(`a linha ${n + 1} da tabela ${nome} não entrou no banco: ${descreverErroDoBanco(erro)}`);
        }
      }
    }
    for (const nome of plano.ordem) {
      const { colunas, linhas } = plano.tabelas.get(nome)!;
      const lidas = colunas.length
        ? await db.lerTexto(`SELECT ${colunas.map(coluna => `\`${coluna}\``).join(", ")} FROM ${q(nome)}`)
        : new Array<Array<string | null>>(Number((await db.consultar(`SELECT COUNT(*) AS n FROM ${q(nome)}`))[0].n)).fill([]);
      const resultado = compararLinhas(colunas, linhas, lidas);
      if (lidas.length !== linhas.length || resultado.diferentes) {
        throw new ErroDeImportacao(`conferência da tabela ${nome}: ${linhas.length} linha(s) no arquivo, ${lidas.length} lida(s) do banco, ${resultado.diferentes} diferente(s)` +
          (resultado.colunas.length ? ` nas colunas ${resultado.colunas.join(", ")}` : ""));
      }
    }
    commitEnviado = true;
    await db.consultar("COMMIT");
    confirmado = true;
    tabela("banco", nome => plano.tabelas.get(nome)!.linhas.length);
    out(`IMPORTADO E CONFERIDO: ${plano.totalLinhas} linha(s) em ${comLinhas} tabela(s), lidas de volta do banco e iguais às do arquivo` +
      (substituir ? `; ${totalAntes} linha(s) anteriores apagadas.` : "."));
  } catch (erro) {
    motivo = erro instanceof ErroDeImportacao ? erro.message : `erro do banco: ${descreverErroDoBanco(erro)}`;
  }

  // Desfecho: só é afirmado o que o banco CONFIRMOU.
  const fechar = () => db.encerrar().catch(() => undefined);
  // Solta as travas e tira a barreira, nesta ordem. Só é chamada com a transação já encerrada (COMMIT ou ROLLBACK
  // respondido) ou sem tabela travada. Se um passo falhar, fecha a conexão à força: é o que solta o que tiver sobrado.
  const soltar = async (): Promise<string | null> => {
    try {
      if (travadas) await db.consultar("UNLOCK TABLES");
      if (barreiraPosta) await db.consultar("SET GLOBAL init_connect = ''");
      if (travaDaBarreira) await db.consultar("SELECT RELEASE_LOCK(?)", [nomeBarreira]);
      if (bloqueio) await db.consultar("SELECT RELEASE_LOCK(?)", [nomeBloqueio]);
      return null;
    } catch (erro) {
      await fechar();
      return descreverErroDoBanco(erro);
    }
  };
  const sobrou = (codigo: string) => ` A limpeza das travas falhou (${codigo}) e a conexão foi fechada à força, o que solta as travas e deixa a barreira sem efeito.`;
  const ORIENTACAO = "Não ligue o jogo: rode conferir e repita o importar com o comando que ele mostrar, até terminar com código 0.";

  if (confirmado) {
    // COMMIT respondido: os dados estão no banco. Uma falha daqui em diante não muda isso e não vira recusa.
    const sobra = await soltar();
    if (sobra !== null) err(`AVISO: a importação está CONFIRMADA no banco.${sobrou(sobra)}`);
    return { code: 0 };
  }
  if (commitEnviado) {
    // O COMMIT saiu daqui e a resposta não chegou: o banco pode ter confirmado ou não. Nada mais é enviado.
    await fechar();
    err(`RESULTADO INDETERMINADO: o COMMIT foi enviado e a confirmação não chegou (${motivo}). O banco pode estar com as linhas do arquivo ou com as de antes. A conexão foi fechada à força. ${ORIENTACAO}`);
    return { code: 3 };
  }
  if (travadas) {
    let semResposta: string | null = null;
    try {
      await db.consultar("ROLLBACK");
    } catch (erro) {
      semResposta = descreverErroDoBanco(erro);
    }
    if (semResposta !== null) {
      // Sem a resposta do ROLLBACK, NADA mais é enviado: com LOCK TABLES, um UNLOCK TABLES confirmaria (COMMIT implícito)
      // a transação que ainda estivesse aberta. Fechar a conexão é o que faz o MySQL desfazê-la.
      await fechar();
      if (escritaEnviada) {
        err(`RESULTADO INDETERMINADO: ${motivo}; e o ROLLBACK não foi confirmado (${semResposta}). A conexão foi fechada à força, sem UNLOCK TABLES: o MySQL desfaz a transação aberta quando a sessão acaba, mas o importador não conseguiu conferir. ${ORIENTACAO}`);
        return { code: 3 };
      }
      err(`RECUSADO: ${motivo}. Nada foi alterado: nenhuma escrita tinha sido enviada. O ROLLBACK não respondeu (${semResposta}) e a conexão foi fechada à força, o que solta as travas e deixa a barreira sem efeito.`);
      return { code: 1 };
    }
    const sobra = await soltar();
    err(`RECUSADO: ${motivo}. ` +
      (escritaEnviada ? "A carga foi desfeita (ROLLBACK confirmado): as linhas do banco são as de antes; os contadores AUTO_INCREMENT podem ter avançado." : "Nada foi alterado.") +
      (sobra === null ? "" : sobrou(sobra)));
    return { code: 1 };
  }
  const sobra = await soltar();
  err(`RECUSADO: ${motivo}. Nada foi alterado.${sobra === null ? "" : sobrou(sobra)}`);
  return { code: 1 };
}
