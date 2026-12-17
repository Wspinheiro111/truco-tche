import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  compararLinhas, descreverErroDoBanco, ErroDeImportacao, lerArquivoDeDados, montarPlano, ordemDeCarga, runImportarDadosCli,
  type BancoDeImportacao, type Esquema,
} from "./importarDadosCli";

/**
 * Importador dos dados da Manus (arquivo do mysqldump). Tudo aqui é fictício e o banco é falso; a carga num MySQL de
 * verdade é conferida em scripts/vps-importar-smoke.sh. O que estes testes travam: a gramática fechada do arquivo,
 * as recusas (código e mensagem), a ordem dos comandos no banco, o desfazer em qualquer recusa, a barreira de
 * manutenção, o que o importador afirma quando COMMIT ou ROLLBACK ficam sem resposta e a saída sem dados.
 */
const CABECALHO = [
  "-- MySQL dump 10.13  Distrib 8.0.46, for Linux (aarch64)",
  "--",
  "-- Host: exemplo    Database: ficticio",
  "-- ------------------------------------------------------",
  "-- Server version\t8.0.11-TiDB-v8.5.3-serverless",
  "",
  "/*!40101 SET @OLD_CHARACTER_SET_CLIENT=@@CHARACTER_SET_CLIENT */;",
  "/*!40101 SET @OLD_CHARACTER_SET_RESULTS=@@CHARACTER_SET_RESULTS */;",
  "/*!40101 SET @OLD_COLLATION_CONNECTION=@@COLLATION_CONNECTION */;",
  "/*!50503 SET NAMES utf8mb4 */;",
  "/*!40103 SET @OLD_TIME_ZONE=@@TIME_ZONE */;",
  "/*!40103 SET TIME_ZONE='+00:00' */;",
  "/*!40014 SET @OLD_UNIQUE_CHECKS=@@UNIQUE_CHECKS, UNIQUE_CHECKS=0 */;",
  "/*!40014 SET @OLD_FOREIGN_KEY_CHECKS=@@FOREIGN_KEY_CHECKS, FOREIGN_KEY_CHECKS=0 */;",
  "/*!40101 SET @OLD_SQL_MODE=@@SQL_MODE, SQL_MODE='NO_AUTO_VALUE_ON_ZERO' */;",
  "/*!40111 SET @OLD_SQL_NOTES=@@SQL_NOTES, SQL_NOTES=0 */;",
  "",
];
const RODAPE = [
  "/*!40103 SET TIME_ZONE=@OLD_TIME_ZONE */;",
  "",
  "/*!40101 SET SQL_MODE=@OLD_SQL_MODE */;",
  "/*!40014 SET FOREIGN_KEY_CHECKS=@OLD_FOREIGN_KEY_CHECKS */;",
  "/*!40014 SET UNIQUE_CHECKS=@OLD_UNIQUE_CHECKS */;",
  "/*!40101 SET CHARACTER_SET_CLIENT=@OLD_CHARACTER_SET_CLIENT */;",
  "/*!40101 SET CHARACTER_SET_RESULTS=@OLD_CHARACTER_SET_RESULTS */;",
  "/*!40101 SET COLLATION_CONNECTION=@OLD_COLLATION_CONNECTION */;",
  "/*!40111 SET SQL_NOTES=@OLD_SQL_NOTES */;",
  "",
  "-- Dump completed on 2026-12-16 19:45:21",
  "",
];
function secao(tabela: string, ...inserts: string[]): string {
  return [
    "--", `-- Dumping data for table \`${tabela}\``, "--", "",
    `LOCK TABLES \`${tabela}\` WRITE;`,
    `/*!40000 ALTER TABLE \`${tabela}\` DISABLE KEYS */;`,
    ...inserts,
    `/*!40000 ALTER TABLE \`${tabela}\` ENABLE KEYS */;`,
    "UNLOCK TABLES;", "",
  ].join("\n");
}
const dump = (...secoes: string[]) => [...CABECALHO, ...secoes, ...RODAPE].join("\n");
const bytes = (texto: string) => new TextEncoder().encode(texto);
const ler = (texto: string) => lerArquivoDeDados(bytes(texto));
const recusa = (texto: string): string => {
  try { ler(texto); } catch (erro) { expect(erro).toBeInstanceOf(ErroDeImportacao); return (erro as Error).message; }
  throw new Error("o arquivo foi aceito");
};

const SEGREDO = "fulana.de.tal@exemplo.invalid";
const USERS = "INSERT INTO `users` (`id`, `openId`, `name`, `createdAt`) VALUES " +
  `(1,'a1','Ana','2026-01-02 03:04:05'),(2,'b2',NULL,'2026-01-02 03:04:06'),(3,'${SEGREDO}','Zé \\'O Galo\\'','2026-01-02 03:04:07');`;
const MATCHES = "INSERT INTO `matches` (`id`, `userId`, `mode`) VALUES (10,1,'cpu'),(11,3,'online');";
const VALIDO = dump(secao("__drizzle_migrations", "INSERT INTO `__drizzle_migrations` (`id`, `hash`, `created_at`) VALUES (1,'abc',1700000000000);"),
  secao("matches", MATCHES), secao("sponsors"), secao("users", USERS));

const ESQUEMA: Esquema = {
  tabelas: new Map([
    ["matches", [{ nome: "id", tipo: "int" }, { nome: "userId", tipo: "int" }, { nome: "mode", tipo: "enum" }]],
    ["sponsors", [{ nome: "id", tipo: "int" }, { nome: "name", tipo: "varchar" }]],
    ["users", [{ nome: "id", tipo: "int" }, { nome: "openId", tipo: "varchar" }, { nome: "name", tipo: "text" }, { nome: "createdAt", tipo: "timestamp" }]],
  ]),
  dependencias: [{ filha: "matches", mae: "users" }],
};

describe("lerArquivoDeDados: gramática fechada do arquivo", () => {
  it("lê as seções, as colunas e os valores (NULL, número, texto) de um dump como o do mysqldump", () => {
    const arquivo = ler(VALIDO);
    expect(arquivo.concluidoEm).toBe("2026-12-16 19:45:21");
    expect(arquivo.secoes.map(s => [s.tabela, s.colunas?.length ?? null, s.linhas.length])).toEqual([
      ["__drizzle_migrations", 3, 1], ["matches", 3, 2], ["sponsors", null, 0], ["users", 4, 3],
    ]);
    const users = arquivo.secoes[3];
    expect(users.linhas[1]).toEqual([{ tipo: "numero", valor: "2" }, { tipo: "texto", valor: "b2" }, null, { tipo: "texto", valor: "2026-01-02 03:04:06" }]);
    expect(users.linhas[2][2]).toEqual({ tipo: "texto", valor: "Zé 'O Galo'" });
  });

  it("desfaz os escapes do mysqldump e não se confunde com SQL escrito dentro de um texto", () => {
    const armadilha = "a'); DROP TABLE `users`; -- */ /*!40101 SET x */ INSERT INTO `users` VALUES (1),(2";
    const escapado = armadilha.replace(/'/g, "\\'");
    const arquivo = ler(dump(secao("t",
      `INSERT INTO \`t\` (\`a\`, \`b\`) VALUES ('${escapado}','linha1\\nlinha2\\r\\\\barra\\0nulo\\Zfim\\"aspas'),('it''s','🐓 ação'),('',-12);`,
      "INSERT INTO `t` (`a`, `b`) VALUES ('segundo insert',7);")));
    expect(arquivo.secoes[0].linhas).toEqual([
      [{ tipo: "texto", valor: armadilha }, { tipo: "texto", valor: "linha1\nlinha2\r\\barra\0nulo\x1afim\"aspas" }],
      [{ tipo: "texto", valor: "it's" }, { tipo: "texto", valor: "🐓 ação" }],
      [{ tipo: "texto", valor: "" }, { tipo: "numero", valor: "-12" }],
      [{ tipo: "texto", valor: "segundo insert" }, { tipo: "numero", valor: "7" }],
    ]);
  });

  it.each([
    ["DROP TABLE", "DROP TABLE `users`;"],
    ["CREATE TABLE", "CREATE TABLE `x` (`id` int);"],
    ["DELETE", "DELETE FROM `users`;"],
    ["UPDATE", "UPDATE `users` SET `name`='x';"],
    ["SET solto", "SET FOREIGN_KEY_CHECKS=0;"],
    ["ajuste fora da lista", "/*!40101 SET SQL_MODE='' */;"],
    ["comentário executável com outra instrução", "/*!50000 DROP TABLE `users` */;"],
    ["GRANT", "GRANT ALL ON *.* TO 'x'@'%';"],
    ["INSERT sem lista de colunas", "LOCK TABLES `t` WRITE;\nINSERT INTO `t` VALUES (1);\nUNLOCK TABLES;"],
    ["REPLACE", "LOCK TABLES `t` WRITE;\nREPLACE INTO `t` (`a`) VALUES (1);\nUNLOCK TABLES;"],
    ["fim de linha do Windows", "LOCK TABLES `t` WRITE;\r\nUNLOCK TABLES;\r"],
  ])("recusa instrução fora da gramática: %s", (_nome, instrucao) => {
    expect(recusa(dump(instrucao + "\n"))).toMatch(/^linha \d+ do arquivo: instrução não reconhecida$/);
  });

  it.each([
    ["segunda instrução depois de um INSERT", "INSERT INTO `t` (`a`) VALUES ('a'); DROP TABLE `users`;", "instrução não reconhecida"],
    ["INSERT ... SELECT", "INSERT INTO `t` (`a`) SELECT 1;", "esperava VALUES"],
    ["função como valor", "INSERT INTO `t` (`a`) VALUES (NOW());", "valor não suportado (só NULL, número e texto entre aspas)"],
    ["subconsulta como valor", "INSERT INTO `t` (`a`) VALUES ((SELECT 1));", "valor não suportado (só NULL, número e texto entre aspas)"],
    ["binário em hexadecimal", "INSERT INTO `t` (`a`) VALUES (0x414243);", "valor não suportado (só NULL, número e texto entre aspas)"],
    ["prefixo _binary", "INSERT INTO `t` (`a`) VALUES (_binary 'x');", "valor não suportado (só NULL, número e texto entre aspas)"],
    ["variável como valor", "INSERT INTO `t` (`a`) VALUES (@@version);", "valor não suportado (só NULL, número e texto entre aspas)"],
    ["expressão depois de um número", "INSERT INTO `t` (`a`) VALUES (1+1);", "esperava o fim de uma linha de valores"],
    ["escape fora da lista", `INSERT INTO \`t\` (\`a\`) VALUES ('${SEGREDO}\\x41');`, "sequência de escape não esperada num texto"],
    ["texto sem fim", `INSERT INTO \`t\` (\`a\`) VALUES ('${SEGREDO});`, "texto entre aspas sem fim"],
    ["quantidade de valores diferente da de colunas", "INSERT INTO `t` (`a`, `b`) VALUES (1,2),(3);", "linha com 1 valor(es) para 2 coluna(s) na tabela t"],
    ["coluna repetida", "INSERT INTO `t` (`a`, `a`) VALUES (1,2);", "coluna a repetida no INSERT da tabela t"],
    ["nome de coluna fora do padrão", "INSERT INTO `t` (`a b`) VALUES (1);", "esperava o nome de uma coluna entre crases"],
    ["ON DUPLICATE KEY", "INSERT INTO `t` (`a`) VALUES (1) ON DUPLICATE KEY UPDATE `a`=2;", "esperava o fim do INSERT"],
    ["INSERT de outra tabela dentro da seção", "INSERT INTO `users` (`a`) VALUES (1);", "INSERT fora da seção (LOCK TABLES) da própria tabela"],
  ])("recusa INSERT fora da gramática: %s", (_nome, insert, motivo) => {
    const mensagem = recusa(dump(secao("t", insert)));
    expect(mensagem).toMatch(/^linha \d+ do arquivo: /);
    expect(mensagem.replace(/^linha \d+ do arquivo: /, "")).toBe(motivo);
    expect(mensagem).not.toContain(SEGREDO);
  });

  it("recusa colunas diferentes entre dois INSERT da mesma tabela", () => {
    expect(recusa(dump(secao("t", "INSERT INTO `t` (`a`, `b`) VALUES (1,2);", "INSERT INTO `t` (`b`, `a`) VALUES (1,2);"))))
      .toMatch(/os INSERT da tabela t não têm a mesma lista de colunas$/);
  });

  it("recusa arquivo fora de UTF-8, com BOM, truncado, com seção repetida ou com conteúdo depois do fim", () => {
    expect(() => lerArquivoDeDados(new Uint8Array([0x2d, 0x2d, 0x20, 0xff, 0xfe]))).toThrow("o arquivo não é UTF-8 válido");
    expect(recusa("﻿" + VALIDO)).toBe("linha 1 do arquivo: instrução não reconhecida");
    expect(recusa(VALIDO.slice(0, VALIDO.indexOf("-- Dump completed")))).toBe("arquivo incompleto: falta a linha final \"-- Dump completed on ...\"");
    expect(recusa(VALIDO.slice(0, VALIDO.indexOf("UNLOCK TABLES;")))).toMatch(/o arquivo termina no meio de uma seção$/);
    expect(recusa(VALIDO.slice(0, VALIDO.indexOf("(2,'b2'")))).toMatch(/esperava o começo de uma linha de valores$/);
    expect(recusa(dump(secao("t"), secao("t")))).toMatch(/a tabela t aparece em duas seções do arquivo$/);
    expect(recusa(VALIDO + "DROP TABLE `users`;\n")).toMatch(/conteúdo depois da linha final do dump$/);
    expect(recusa(VALIDO + "-- outro comentário\n")).toMatch(/conteúdo depois da linha final do dump$/);
    expect(recusa(dump("LOCK TABLES `a` WRITE;\nLOCK TABLES `b` WRITE;\nUNLOCK TABLES;\n"))).toMatch(/LOCK TABLES dentro de outra seção$/);
    expect(recusa(dump("UNLOCK TABLES;\n"))).toMatch(/UNLOCK TABLES sem seção aberta$/);
    expect(recusa(dump("/*!40000 ALTER TABLE `t` DISABLE KEYS */;\n"))).toMatch(/ALTER TABLE \.\.\. KEYS fora da seção da própria tabela$/);
  });

  it("recusa dados antes de o arquivo declarar utf8mb4 e fuso +00:00", () => {
    for (const falta of ["/*!50503 SET NAMES utf8mb4 */;", "/*!40103 SET TIME_ZONE='+00:00' */;"]) {
      const semAjuste = [...CABECALHO.filter(linha => linha !== falta), secao("t", "INSERT INTO `t` (`a`) VALUES (1);"), ...RODAPE].join("\n");
      expect(recusa(semAjuste)).toMatch(/dados antes de o arquivo declarar SET NAMES utf8mb4 e TIME_ZONE='\+00:00'$/);
    }
    // Sem INSERT nenhum, a falta do ajuste não importa: não há dado para interpretar.
    expect(ler([...CABECALHO.slice(0, 6), secao("t"), ...RODAPE].join("\n")).secoes).toHaveLength(1);
  });
});

describe("montarPlano: o arquivo contra as tabelas do banco", () => {
  it("aceita o arquivo, deixa de fora a tabela ignorada e carrega as mães antes das filhas", () => {
    const plano = montarPlano(ler(VALIDO), ESQUEMA);
    expect(plano.ordem).toEqual(["sponsors", "users", "matches"]);
    expect(plano.ignoradas).toEqual([{ tabela: "__drizzle_migrations", linhas: 1 }]);
    expect(plano.totalLinhas).toBe(5);
    expect(plano.tabelas.get("users")!.linhas[2]).toEqual(["3", SEGREDO, "Zé 'O Galo'", "2026-01-02 03:04:07"]);
    expect(plano.tabelas.get("sponsors")).toEqual({ colunas: [], linhas: [] });
  });

  it("recusa tabela desconhecida, seção ausente e colunas diferentes das do banco", () => {
    expect(() => montarPlano(ler(dump(secao("matches"), secao("sponsors"), secao("users"), secao("outra"))), ESQUEMA))
      .toThrow("a tabela outra do arquivo não existe no banco");
    expect(() => montarPlano(ler(dump(secao("matches"), secao("users"))), ESQUEMA))
      .toThrow("o arquivo não tem a seção da tabela sponsors (arquivo incompleto ou de outra versão do jogo)");
    expect(() => montarPlano(ler(dump(secao("matches"), secao("sponsors", "INSERT INTO `sponsors` (`id`, `logo`) VALUES (1,'x');"), secao("users"))), ESQUEMA))
      .toThrow("as colunas da tabela sponsors não são as do banco; só no arquivo: logo; só no banco: name");
  });

  it.each([
    ["texto numa coluna int", "('um','a','n','2026-01-02 03:04:05')", "id", "int"],
    ["número com casas numa coluna int", "(1.5,'a','n','2026-01-02 03:04:05')", "id", "int"],
    ["número com zero à esquerda numa coluna int", "(01,'a','n','2026-01-02 03:04:05')", "id", "int"],
    ["número numa coluna varchar", "(1,22,'n','2026-01-02 03:04:05')", "openId", "varchar"],
    ["data e hora fora do formato", `(1,'a','n','${SEGREDO}')`, "createdAt", "timestamp"],
  ])("recusa valor que não serve para o tipo da coluna: %s", (_nome, valores, coluna, tipo) => {
    const arquivo = ler(dump(secao("matches"), secao("sponsors"), secao("users", `INSERT INTO \`users\` (\`id\`, \`openId\`, \`name\`, \`createdAt\`) VALUES (9,'z',NULL,NULL),${valores};`)));
    expect(() => montarPlano(arquivo, ESQUEMA)).toThrow(`tabela users, linha 2, coluna ${coluna}: o valor do arquivo não serve para o tipo ${tipo}`);
  });

  it("confere os tipos no ESQUEMA: coluna de tipo que o importador não carrega recusa com valor, só com NULL e em tabela vazia", () => {
    const com = (tipo: string): Esquema => ({ tabelas: new Map([["t", [{ nome: "id", tipo: "int" }, { nome: "a", tipo }]]]), dependencias: [] });
    const recusado = (tipo: string) => `a coluna a da tabela t do banco é do tipo ${tipo}, que o importador não carrega`;
    const soNulos = dump(secao("t", "INSERT INTO `t` (`id`, `a`) VALUES (1,NULL),(2,NULL);"));
    expect(() => montarPlano(ler(dump(secao("t", "INSERT INTO `t` (`id`, `a`) VALUES (1,'x');"))), com("blob"))).toThrow(recusado("blob"));
    // Coluna BLOB e coluna DECIMAL só com NULL: antes passavam, porque NULL "servia" para qualquer tipo.
    expect(() => montarPlano(ler(soNulos), com("blob"))).toThrow(recusado("blob"));
    expect(() => montarPlano(ler(soNulos), com("decimal"))).toThrow(recusado("decimal"));
    // Tabela sem nenhuma linha no arquivo: antes nem os tipos dela eram olhados.
    expect(() => montarPlano(ler(dump(secao("t"))), com("json"))).toThrow(recusado("json"));
    for (const tipo of ["blob", "tinyblob", "decimal", "json", "char", "float", "double", "bit", "binary", "varbinary", "time", "year", "set", "geometry"]) {
      expect(() => montarPlano(ler(soNulos), com(tipo))).toThrow(recusado(tipo));
      expect(() => montarPlano(ler(dump(secao("t"))), com(tipo))).toThrow(recusado(tipo));
    }
    // Um "tipo" fora do formato do MySQL não é repetido na mensagem.
    expect(() => montarPlano(ler(dump(secao("t"))), com(SEGREDO))).toThrow(recusado("(desconhecido)"));
    // Os tipos que o importador carrega continuam aceitando NULL e tabela vazia.
    for (const tipo of ["tinyint", "smallint", "mediumint", "int", "bigint", "varchar", "tinytext", "text", "mediumtext", "longtext", "enum", "timestamp", "datetime", "date"]) {
      expect(montarPlano(ler(soNulos), com(tipo)).totalLinhas).toBe(2);
      expect(montarPlano(ler(dump(secao("t"))), com(tipo)).totalLinhas).toBe(0);
    }
  });

  it("ordemDeCarga recusa ciclo, auto-referência e chave para fora do banco", () => {
    const tabelas = new Map([["a", []], ["b", []], ["c", []]]);
    expect(ordemDeCarga({ tabelas, dependencias: [{ filha: "c", mae: "b" }, { filha: "b", mae: "a" }] })).toEqual(["a", "b", "c"]);
    expect(() => ordemDeCarga({ tabelas, dependencias: [{ filha: "a", mae: "b" }, { filha: "b", mae: "a" }] })).toThrow("chaves estrangeiras em ciclo entre: a, b");
    expect(() => ordemDeCarga({ tabelas, dependencias: [{ filha: "a", mae: "a" }] })).toThrow("chaves estrangeiras em ciclo entre: a");
    expect(() => ordemDeCarga({ tabelas, dependencias: [{ filha: "a", mae: "x" }] })).toThrow("chave estrangeira entre a e x aponta para fora do banco");
  });
});

describe("compararLinhas e descreverErroDoBanco", () => {
  it("compara sem depender da ordem e aponta só o nome das colunas diferentes", () => {
    const colunas = ["id", "nome"];
    expect(compararLinhas(colunas, [["1", "a"], ["2", null]], [["2", null], ["1", "a"]])).toEqual({ diferentes: 0, colunas: [] });
    expect(compararLinhas(colunas, [["1", "a"], ["2", null]], [["1", "A"], ["2", null]])).toEqual({ diferentes: 1, colunas: ["nome"] });
    expect(compararLinhas(colunas, [["1", "a"]], [["1", "a"], ["2", "b"]]).diferentes).toBe(1);
    expect(compararLinhas(colunas, [["1", ""]], [["1", null]])).toEqual({ diferentes: 1, colunas: ["nome"] });
  });

  it("nunca repete a mensagem do MySQL (que traz o valor recusado): só código e nomes do esquema", () => {
    const duplicado = { code: "ER_DUP_ENTRY", errno: 1062, sqlMessage: `Duplicate entry '${SEGREDO}' for key 'users.users_openId_unique'`, message: SEGREDO, sql: SEGREDO };
    expect(descreverErroDoBanco(duplicado)).toBe("ER_DUP_ENTRY (1062), índice users.users_openId_unique");
    // Um valor que imita o fim da mensagem não vira "nome de índice": vale só o que está no FINAL de verdade.
    const imitacao = { code: "ER_DUP_ENTRY", errno: 1062, sqlMessage: `Duplicate entry 'x' for key '${SEGREDO}' for key 'users.PRIMARY'` };
    expect(descreverErroDoBanco(imitacao)).toBe("ER_DUP_ENTRY (1062), índice users.PRIMARY");
    expect(descreverErroDoBanco({ code: "ER_DATA_TOO_LONG", errno: 1406, sqlMessage: "Data too long for column 'name' at row 1" })).toBe("ER_DATA_TOO_LONG (1406), coluna name");
    expect(descreverErroDoBanco({ code: "ER_TRUNCATED_WRONG_VALUE", errno: 1292, sqlMessage: `Incorrect datetime value: '${SEGREDO}' for column 'createdAt' at row 1` }))
      .toBe("ER_TRUNCATED_WRONG_VALUE (1292), coluna createdAt");
    expect(descreverErroDoBanco({ code: "ER_BAD_NULL_ERROR", errno: 1048, sqlMessage: "Column 'openId' cannot be null" })).toBe("ER_BAD_NULL_ERROR (1048), coluna openId");
    expect(descreverErroDoBanco({ code: "ER_NO_REFERENCED_ROW_2", errno: 1452,
      sqlMessage: "Cannot add or update a child row: a foreign key constraint fails (`truco`.`matches`, CONSTRAINT `matches_userId_users_id_fk` FOREIGN KEY (`userId`) REFERENCES `users` (`id`))" }))
      .toBe("ER_NO_REFERENCED_ROW_2 (1452), chave estrangeira matches_userId_users_id_fk");
    expect(descreverErroDoBanco(new Error(SEGREDO))).toBe("erro sem código");
    expect(descreverErroDoBanco({ code: SEGREDO, sqlMessage: SEGREDO })).toBe("erro sem código");
    expect(descreverErroDoBanco({ code: "ECONNREFUSED" })).toBe("ECONNREFUSED");
    expect(descreverErroDoBanco(undefined)).toBe("erro sem código");
  });
});

type Falso = BancoDeImportacao & {
  comandos: string[];
  dados: Map<string, Array<Array<string | null>>>;
  /** Valor de @@GLOBAL.init_connect no banco falso. */
  initConnect: () => string;
};
type Ajustes = {
  linhas?: Record<string, Array<Array<string | null>>>;
  /** Usuários no SHOW PROCESSLIST; como função, recebe a vez (1 = antes de travar, 2 = com as tabelas já travadas). */
  processos?: string[] | ((vez: number) => string[]);
  bloqueioOcupado?: boolean;
  barreiraOcupada?: boolean;
  semTabelas?: boolean;
  /** init_connect que o servidor já tem quando o importador chega. */
  initConnect?: string;
  /** Quantas contas truco_app têm SUPER ou CONNECTION_ADMIN. */
  privilegiadas?: number;
  /** Quantos papéis (roles) estão atribuídos ao truco_app em mysql.role_edges. */
  papeis?: number;
  /** Valor de @@GLOBAL.mandatory_roles. */
  obrigatorios?: string;
  /** Linhas a mais de information_schema.key_column_usage (chaves que cruzam a fronteira do banco). */
  chaves?: Array<Record<string, string>>;
  /** Colunas a mais em information_schema.columns. */
  colunas?: Array<{ tabela: string; coluna: string; tipo: string }>;
  aoInserir?: (sql: string, valores: Array<string | null>) => void;
  aoTravar?: () => void;
  aoLer?: (tabela: string, linhas: Array<Array<string | null>>) => Array<Array<string | null>>;
  /** Chamado ANTES de o comando valer no banco falso: lançar aqui é o comando falhar. */
  antes?: (sql: string) => void;
  /** Chamado DEPOIS de o comando valer: lançar aqui é o comando ter valido e a resposta ter se perdido. */
  depois?: (sql: string) => void;
};
const BARREIRA = "SET @truco_manutencao = 18446744073709551615 + (SUBSTRING_INDEX(USER(), '@', 1) = 'truco_app' AND IS_FREE_LOCK('truco_importacao_instancia') = 0)";
const FECHADA = "(conexão fechada à força)";
/** Banco falso com as tabelas de ESQUEMA: guarda as linhas, desfaz no ROLLBACK (e quando a conexão é fechada) e anota cada comando recebido. */
function bancoFalso(ajustes: Ajustes = {}): Falso {
  const comandos: string[] = [];
  const dados = new Map<string, Array<Array<string | null>>>();
  for (const tabela of Array.from(ESQUEMA.tabelas.keys())) dados.set(tabela, (ajustes.linhas?.[tabela] ?? []).map(linha => [...linha]));
  let confirmado = new Map(Array.from(dados, ([tabela, linhas]) => [tabela, linhas.map(linha => [...linha])]));
  let initConnect = ajustes.initConnect ?? "";
  let vez = 0;
  let fechada = false;
  const aberta = () => { if (fechada) throw new Error("comando enviado depois de a conexão ser fechada"); };
  const desfazer = () => { for (const [tabela, linhas] of Array.from(confirmado)) dados.set(tabela, linhas.map(linha => [...linha])); };
  const tabelaDe = (sql: string) => /`truco`\.`([A-Za-z0-9_$]+)`/.exec(sql)![1];
  const colunasDe = (tabela: string) => ESQUEMA.tabelas.get(tabela)!.map(coluna => coluna.nome);
  const valer = (sql: string, params?: unknown[]): Array<Record<string, unknown>> => {
    if (sql.startsWith("SELECT GET_LOCK")) return [{ ok: (params?.[0] === "truco_importacao_instancia" ? ajustes.barreiraOcupada : ajustes.bloqueioOcupado) ? 0 : 1 }];
    if (sql.includes("information_schema.tables")) return ajustes.semTabelas ? [] : Array.from(ESQUEMA.tabelas.keys()).map(tabela => ({ tabela, classe: "BASE TABLE", motor: "InnoDB" }));
    if (sql.includes("information_schema.columns")) {
      return ajustes.semTabelas ? [] : [...Array.from(ESQUEMA.tabelas).flatMap(([tabela, colunas]) => colunas.map(coluna => ({ tabela, coluna: coluna.nome, tipo: coluna.tipo }))), ...(ajustes.colunas ?? [])];
    }
    if (sql.includes("information_schema.key_column_usage")) {
      return ajustes.semTabelas ? [] : [...ESQUEMA.dependencias.map(d => ({ bancoDaFilha: "truco", filha: d.filha, bancoDaMae: "truco", mae: d.mae })), ...(ajustes.chaves ?? [])];
    }
    if (sql.includes("information_schema.user_privileges")) return [{ n: ajustes.privilegiadas ?? 0 }];
    if (sql.includes("mysql.role_edges")) return [{ n: ajustes.papeis ?? 0 }];
    if (sql === "SELECT @@GLOBAL.mandatory_roles AS m") return [{ m: ajustes.obrigatorios ?? "" }];
    if (sql === "SELECT @@GLOBAL.init_connect AS atual") return [{ atual: initConnect }];
    if (sql === "SET GLOBAL init_connect = ?") initConnect = String(params?.[0]);
    if (sql === "SET GLOBAL init_connect = ''") initConnect = "";
    if (sql === "SHOW PROCESSLIST") {
      vez++;
      const outros = typeof ajustes.processos === "function" ? ajustes.processos(vez) : ajustes.processos ?? [];
      return ["root", ...outros].map(User => ({ User }));
    }
    if (sql.startsWith("LOCK TABLES")) ajustes.aoTravar?.();
    if (sql.startsWith("SELECT COUNT(*)")) return [{ n: dados.get(tabelaDe(sql))!.length }];
    if (sql.startsWith("DELETE FROM")) dados.set(tabelaDe(sql), []);
    if (sql === "COMMIT") confirmado = new Map(Array.from(dados, ([tabela, linhas]) => [tabela, linhas.map(linha => [...linha])]));
    if (sql === "ROLLBACK") desfazer();
    return [];
  };
  return {
    comandos, dados,
    initConnect: () => initConnect,
    async consultar(sql, params) {
      aberta();
      comandos.push(sql + (params ? ` -- ${JSON.stringify(params)}` : ""));
      ajustes.antes?.(sql);
      const linhas = valer(sql, params);
      ajustes.depois?.(sql);
      return linhas;
    },
    async executar(sql, valores) {
      aberta();
      comandos.push(sql);
      ajustes.aoInserir?.(sql, valores);
      const tabela = tabelaDe(sql);
      const doInsert = Array.from(sql.slice(sql.indexOf("(")).matchAll(/`([A-Za-z0-9_$]+)`/g), m => m[1]);
      dados.get(tabela)!.push(colunasDe(tabela).map(coluna => valores[doInsert.indexOf(coluna)]));
    },
    async lerTexto(sql) {
      aberta();
      comandos.push(sql);
      const tabela = tabelaDe(sql);
      const pedidas = Array.from(sql.slice(0, sql.indexOf(" FROM ")).matchAll(/`([A-Za-z0-9_$]+)`/g), m => m[1]);
      const linhas = dados.get(tabela)!.map(linha => pedidas.map(coluna => linha[colunasDe(tabela).indexOf(coluna)]));
      return ajustes.aoLer ? ajustes.aoLer(tabela, linhas) : linhas;
    },
    async encerrar() {
      // Como no MySQL: sessão perdida desfaz a transação aberta. Um segundo fechamento seria erro do importador.
      aberta();
      comandos.push(FECHADA);
      fechada = true;
      desfazer();
    },
  };
}
const SHA = createHash("sha256").update(bytes(VALIDO)).digest("hex");
async function rodar(args: string[], db: Falso = bancoFalso(), opcoes: { arquivo?: string; database?: string } = {}) {
  const saida: string[] = [];
  const erros: string[] = [];
  const { code } = await runImportarDadosCli({
    args, database: opcoes.database ?? "truco", db,
    lerArquivo: async caminho => { if (caminho !== "/importacao/dados.sql") throw new Error("ENOENT"); return bytes(opcoes.arquivo ?? VALIDO); },
    out: texto => saida.push(texto), err: texto => erros.push(texto),
  });
  return { code, saida, erros, db, tudo: [...saida, ...erros].join("\n") };
}
const CONFERIR = ["conferir", "--arquivo", "/importacao/dados.sql"];
const IMPORTAR = ["importar", "--arquivo", "/importacao/dados.sql", "--sha256", SHA];
const ANTIGAS = { users: [["7", "antigo", null, "2025-01-01 00:00:00"]], matches: [["70", "7", "cpu"]] };
const escritas = (db: Falso) => db.comandos.filter(sql => /^(INSERT|DELETE|COMMIT|LOCK|UPDATE)/.test(sql));
/** Fim normal, com a transação já encerrada: solta as tabelas, tira a barreira e solta as duas travas nomeadas, nesta ordem. */
const SO_TRAVAS = ['SELECT RELEASE_LOCK(?) -- ["truco_importacao_instancia"]', 'SELECT RELEASE_LOCK(?) -- ["truco_esquema_truco"]'];
const SOLTA = ["UNLOCK TABLES", "SET GLOBAL init_connect = ''", 'SELECT RELEASE_LOCK(?) -- ["truco_importacao_instancia"]', 'SELECT RELEASE_LOCK(?) -- ["truco_esquema_truco"]'];
const DESFEITA = "A carga foi desfeita (ROLLBACK confirmado): as linhas do banco são as de antes; os contadores AUTO_INCREMENT podem ter avançado.";
const ORIENTACAO = "Não ligue o jogo: rode conferir e repita o importar com o comando que ele mostrar, até terminar com código 0.";
const SOBROU = (codigo: string) => `A limpeza das travas falhou (${codigo}) e a conexão foi fechada à força, o que solta as travas e deixa a barreira sem efeito.`;
const perdida = () => Object.assign(new Error(SEGREDO), { code: "PROTOCOL_CONNECTION_LOST", sqlMessage: SEGREDO });
const duplicada = () => Object.assign(new Error(`Duplicate entry '${SEGREDO}'`), { code: "ER_DUP_ENTRY", errno: 1062, sqlMessage: `Duplicate entry '${SEGREDO}' for key 'users.users_openId_unique'`, sql: SEGREDO });
/** Faz a terceira linha de users ser recusada pelo banco (a carga já apagou e inseriu linhas quando isso acontece). */
const terceiraLinhaRecusada = () => { let n = 0; return (sql: string) => { if (sql.includes("`users`") && ++n === 3) throw duplicada(); }; };
const LINHA_3 = "a linha 3 da tabela users não entrou no banco: ER_DUP_ENTRY (1062), índice users.users_openId_unique";

describe("runImportarDadosCli: uso", () => {
  it.each([
    [[], "Modo inválido."],
    [["apagar"], "Modo inválido."],
    [["conferir"], "Falta --arquivo."],
    [["conferir", "--arquivo"], "Opção inválida ou repetida: --arquivo."],
    [["conferir", "--arquivo", "/importacao/dados.sql", "--sha256", SHA], "Opção inválida ou repetida: --sha256."],
    [["conferir", "--arquivo", "/importacao/dados.sql", "--substituir"], "Opção inválida ou repetida: --substituir."],
    [["importar", "--arquivo", "/importacao/dados.sql"], "Falta --sha256 com os 64 caracteres que o modo conferir mostrou."],
    [["importar", "--arquivo", "/importacao/dados.sql", "--sha256", "abc"], "Falta --sha256 com os 64 caracteres que o modo conferir mostrou."],
    [[...IMPORTAR, "--arquivo", "/outro"], "Opção inválida ou repetida: --arquivo."],
    [[...IMPORTAR, "--substituir"], "--substituir e --apagar-linhas <N> só valem juntos."],
    [[...IMPORTAR, "--apagar-linhas", "3"], "--substituir e --apagar-linhas <N> só valem juntos."],
    [[...IMPORTAR, "--substituir", "--apagar-linhas", "tudo"], "--apagar-linhas precisa ser um número inteiro."],
    [[...IMPORTAR, "--substituir", "--substituir", "--apagar-linhas", "3"], "Opção inválida ou repetida: --substituir."],
    [[...IMPORTAR, "--forcar", "sim"], "Opção inválida ou repetida: --forcar."],
    [[...IMPORTAR, `--${SEGREDO}`, "x"], "Opção inválida ou repetida: (argumento)."],
  ])("argumentos %j saem com 2 sem tocar no banco", async (args, motivo) => {
    const r = await rodar(args as string[]);
    expect(r.code).toBe(2);
    expect(r.erros).toHaveLength(1);
    expect(r.erros[0].startsWith(`[importar-dados] ${motivo} Uso: importar-dados-manus conferir`)).toBe(true);
    expect(r.db.comandos).toEqual([]);
    expect(r.tudo).not.toContain(SEGREDO);
  });

  it("nome de banco inválido ou arquivo que não abre saem com 2 sem tocar no banco", async () => {
    const banco = await rodar(IMPORTAR, bancoFalso(), { database: "truco`; DROP" });
    expect([banco.code, banco.db.comandos.length]).toEqual([2, 0]);
    expect(banco.erros[0]).toContain("MYSQL_DATABASE inválido.");
    const arquivo = await rodar(["conferir", "--arquivo", "/importacao/outro.sql"]);
    expect([arquivo.code, arquivo.db.comandos.length]).toEqual([2, 0]);
    expect(arquivo.erros).toEqual(["[importar-dados] Não deu para ler o arquivo indicado em --arquivo."]);
  });
});

describe("runImportarDadosCli: conferir", () => {
  it("só lê: mostra o SHA-256, as contagens e o comando de importar; nenhum comando de escrita vai ao banco", async () => {
    const r = await rodar(CONFERIR);
    expect(r.code).toBe(0);
    expect(r.erros).toEqual([]);
    expect(r.saida[0]).toBe(`[importar-dados] arquivo: ${bytes(VALIDO).length} bytes, sha256 ${SHA}, dump concluído em 2026-12-16 19:45:21`);
    expect(r.saida).toContain("[importar-dados] o arquivo cobre as 3 tabelas do banco: 5 linha(s) em 2 tabela(s)");
    expect(r.saida).toContain("[importar-dados] fora do jogo, não entra no banco: __drizzle_migrations (1 linha(s) no arquivo)");
    expect(r.saida).toContain("[importar-dados] CONFERIDO: o arquivo serve para este banco. Nada foi alterado. O banco tem hoje 0 linha(s).");
    expect(r.saida.at(-1)).toBe(`[importar-dados] Para importar: importar --arquivo <caminho> --sha256 ${SHA}`);
    expect(r.db.comandos.every(sql => sql.startsWith("SELECT "))).toBe(true);
    expect(r.db.comandos.some(sql => sql.includes("GET_LOCK"))).toBe(false);
    // O conferir não põe barreira nem olha o init_connect: quem só lê não mexe em nada do servidor.
    expect(r.db.comandos.join("\n")).not.toContain("init_connect");
    expect(r.tudo).not.toContain(SEGREDO);
  });

  it("com linhas no banco, mostra o total e o comando com --substituir --apagar-linhas <total>", async () => {
    const r = await rodar(CONFERIR, bancoFalso({ linhas: ANTIGAS }));
    expect(r.code).toBe(0);
    expect(r.saida.at(-1)).toBe(`[importar-dados] Para trocar as 2 linha(s) do banco pelas do arquivo: importar --arquivo <caminho> --sha256 ${SHA} --substituir --apagar-linhas 2`);
  });

  it("recusa (1) arquivo fora da gramática, tabela desconhecida e banco sem tabelas, sem escrever nada", async () => {
    const ruim = await rodar(CONFERIR, bancoFalso(), { arquivo: VALIDO.replace("UNLOCK TABLES;", "DROP TABLE `users`;") });
    expect(ruim.code).toBe(1);
    expect(ruim.erros).toEqual([expect.stringMatching(/^\[importar-dados\] RECUSADO: linha \d+ do arquivo: instrução não reconhecida\. Nada foi alterado\.$/)]);
    expect(ruim.db.comandos).toEqual([]);
    const vazio = await rodar(CONFERIR, bancoFalso({ semTabelas: true }));
    expect(vazio.code).toBe(1);
    expect(vazio.erros).toEqual(['[importar-dados] RECUSADO: o banco "truco" não tem tabelas: crie o esquema antes (serviço esquema). Nada foi alterado.']);
    const outra = await rodar(CONFERIR, bancoFalso(), { arquivo: dump(secao("matches"), secao("sponsors"), secao("users"), secao("extra")) });
    expect(outra.code).toBe(1);
    expect(outra.erros).toEqual(["[importar-dados] RECUSADO: a tabela extra do arquivo não existe no banco. Nada foi alterado."]);
  });
});

describe("runImportarDadosCli: o esquema do banco (tipos e chaves estrangeiras)", () => {
  it("recusa, no conferir e no importar, tabela VAZIA no arquivo com coluna de tipo que o importador não carrega", async () => {
    // sponsors não tem linha nenhuma no arquivo; a coluna blob dela é recusada pelo esquema, não pelos valores.
    for (const args of [CONFERIR, IMPORTAR]) {
      const r = await rodar(args, bancoFalso({ colunas: [{ tabela: "sponsors", coluna: "logo", tipo: "blob" }] }));
      expect(r.code).toBe(1);
      expect(r.erros).toEqual(["[importar-dados] RECUSADO: a coluna logo da tabela sponsors do banco é do tipo blob, que o importador não carrega. Nada foi alterado."]);
      expect(r.db.comandos.some(sql => /^(LOCK|SET GLOBAL|INSERT|DELETE)/.test(sql))).toBe(false);
    }
  });

  it.each([
    ["para uma tabela de OUTRO banco com o mesmo nome de uma daqui", { bancoDaFilha: "truco", filha: "matches", bancoDaMae: SEGREDO, mae: "users" },
      "a tabela matches tem chave estrangeira para uma tabela de OUTRO banco: o importador só carrega banco sem dependência externa"],
    ["que vem de uma tabela de OUTRO banco", { bancoDaFilha: SEGREDO, filha: "matches", bancoDaMae: "truco", mae: "users" },
      "uma tabela de OUTRO banco tem chave estrangeira para a tabela users deste: o importador só carrega banco sem dependência externa"],
    ["que vem de outro banco com nome de tabela que não é daqui", { bancoDaFilha: SEGREDO, filha: SEGREDO, bancoDaMae: "truco", mae: SEGREDO },
      "uma tabela de OUTRO banco tem chave estrangeira para a tabela (desconhecida) deste: o importador só carrega banco sem dependência externa"],
  ])("recusa chave estrangeira %s, no conferir e no importar, sem tocar em nada", async (_nome, chave, motivo) => {
    for (const args of [CONFERIR, IMPORTAR]) {
      const r = await rodar(args, bancoFalso({ chaves: [chave] }));
      expect(r.code).toBe(1);
      expect(r.erros).toEqual([`[importar-dados] RECUSADO: ${motivo}. Nada foi alterado.`]);
      expect(r.db.comandos.some(sql => /^(LOCK|SET GLOBAL|INSERT|DELETE)/.test(sql))).toBe(false);
      // O banco é conferido dos DOIS lados da chave; o nome do outro banco não vai para a saída.
      const consulta = r.db.comandos.find(sql => sql.includes("information_schema.key_column_usage"))!;
      expect(consulta).toContain("REFERENCED_TABLE_SCHEMA AS bancoDaMae");
      expect(consulta).toContain("WHERE (TABLE_SCHEMA = ? OR REFERENCED_TABLE_SCHEMA = ?) AND REFERENCED_TABLE_NAME IS NOT NULL");
      expect(consulta.endsWith('-- ["truco","truco"]')).toBe(true);
      expect(r.tudo).not.toContain(SEGREDO);
    }
  });
});

describe("runImportarDadosCli: importar", () => {
  it("carrega numa transação só, mães antes das filhas, lê de volta, confirma e solta as travas, nesta ordem", async () => {
    const r = await rodar(IMPORTAR);
    expect(r.code).toBe(0);
    expect(r.erros).toEqual([]);
    const c = r.db.comandos;
    const pos = (inicio: string) => c.findIndex(sql => sql.startsWith(inicio));
    expect(c[0]).toBe('SELECT GET_LOCK(?, 0) AS ok -- ["truco_esquema_truco"]');
    expect(c[1]).toBe("SET SESSION time_zone = '+00:00', sql_mode = 'ONLY_FULL_GROUP_BY,STRICT_TRANS_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION,NO_AUTO_VALUE_ON_ZERO', foreign_key_checks = 1, unique_checks = 1, lock_wait_timeout = 30, autocommit = 0");
    // A barreira entra ANTES da primeira verificação; a segunda verificação é feita com as tabelas já travadas.
    const barreira = pos('SELECT GET_LOCK(?, 0) AS ok -- ["truco_importacao_instancia"]');
    expect(c.slice(barreira, barreira + 9)).toEqual([
      'SELECT GET_LOCK(?, 0) AS ok -- ["truco_importacao_instancia"]',
      "SELECT @@GLOBAL.init_connect AS atual",
      `SELECT COUNT(*) AS n FROM information_schema.user_privileges WHERE GRANTEE LIKE ? AND PRIVILEGE_TYPE IN ('SUPER', 'CONNECTION_ADMIN') -- ${JSON.stringify(["'truco\\_app'@%"])}`,
      'SELECT COUNT(*) AS n FROM mysql.role_edges WHERE TO_USER = ? -- ["truco_app"]',
      "SELECT @@GLOBAL.mandatory_roles AS m",
      `SET GLOBAL init_connect = ? -- ${JSON.stringify([BARREIRA])}`,
      "SHOW PROCESSLIST",
      "LOCK TABLES `truco`.`sponsors` WRITE, `truco`.`users` WRITE, `truco`.`matches` WRITE",
      "SHOW PROCESSLIST",
    ]);
    expect(c.filter(sql => sql === "SHOW PROCESSLIST")).toHaveLength(2);
    const inserts = c.filter(sql => sql.startsWith("INSERT"));
    expect(inserts).toEqual([
      ...Array(3).fill("INSERT INTO `truco`.`users` (`id`, `openId`, `name`, `createdAt`) VALUES (?, ?, ?, ?)"),
      ...Array(2).fill("INSERT INTO `truco`.`matches` (`id`, `userId`, `mode`) VALUES (?, ?, ?)"),
    ]);
    expect(c.lastIndexOf("SHOW PROCESSLIST")).toBeLessThan(pos("INSERT"));
    expect(c.lastIndexOf(inserts[4])).toBeLessThan(pos("SELECT `id`, `openId`, `name`, `createdAt` FROM `truco`.`users`"));
    expect(pos("SELECT `id`, `userId`, `mode` FROM `truco`.`matches`")).toBeLessThan(pos("COMMIT"));
    expect(c.slice(pos("COMMIT"))).toEqual(["COMMIT", ...SOLTA]);
    expect(c.some(sql => sql === "ROLLBACK" || sql.startsWith("DELETE") || sql === FECHADA)).toBe(false);
    expect(r.db.initConnect()).toBe("");
    expect(r.db.dados.get("users")).toEqual([["1", "a1", "Ana", "2026-01-02 03:04:05"], ["2", "b2", null, "2026-01-02 03:04:06"], ["3", SEGREDO, "Zé 'O Galo'", "2026-01-02 03:04:07"]]);
    expect(r.db.dados.get("matches")).toEqual([["10", "1", "cpu"], ["11", "3", "online"]]);
    expect(r.saida.at(-1)).toBe("[importar-dados] IMPORTADO E CONFERIDO: 5 linha(s) em 2 tabela(s), lidas de volta do banco e iguais às do arquivo.");
    // Nenhum texto do arquivo vai para o banco dentro de SQL: só como parâmetro. E nada dele vai para a saída.
    expect(c.join("\n")).not.toContain(SEGREDO);
    expect(c.join("\n")).not.toContain("Galo");
    expect(r.tudo).not.toContain(SEGREDO);
    expect(r.tudo).not.toContain("Galo");
  });

  it("recusa SHA-256 diferente antes de qualquer comando no banco", async () => {
    const r = await rodar(["importar", "--arquivo", "/importacao/dados.sql", "--sha256", "0".repeat(64)]);
    expect(r.code).toBe(1);
    expect(r.erros).toEqual(["[importar-dados] RECUSADO: o SHA-256 do arquivo não é o de --sha256: este não é o arquivo que foi conferido. Nada foi alterado."]);
    expect(r.db.comandos).toEqual([]);
  });

  it("aceita o SHA-256 em maiúsculas", async () => {
    expect((await rodar(["importar", "--arquivo", "/importacao/dados.sql", "--sha256", SHA.toUpperCase()])).code).toBe(0);
  });

  it("recusa com outra preparação do banco em andamento (bloqueio ocupado), sem travar tabela", async () => {
    const r = await rodar(IMPORTAR, bancoFalso({ bloqueioOcupado: true }));
    expect(r.code).toBe(1);
    expect(r.erros).toEqual(['[importar-dados] RECUSADO: outra preparação do banco "truco" está em andamento (bloqueio truco_esquema_truco). Nada foi alterado.']);
    expect(r.db.comandos).toEqual(['SELECT GET_LOCK(?, 0) AS ok -- ["truco_esquema_truco"]']);
  });

  it("recusa com o jogo ligado (conexão do truco_app), sem travar tabela, e tira a barreira e solta os bloqueios", async () => {
    const r = await rodar(IMPORTAR, bancoFalso({ processos: ["truco_app", "truco_app"] }));
    expect(r.code).toBe(1);
    expect(r.erros).toEqual(["[importar-dados] RECUSADO: o jogo está ligado (2 conexão(ões) do truco_app): pare o serviço app antes de importar. Nada foi alterado."]);
    expect(escritas(r.db)).toEqual([]);
    expect(r.db.comandos.slice(-4)).toEqual(["SHOW PROCESSLIST", ...SOLTA.slice(1)]);
    expect(r.db.initConnect()).toBe("");
  });

  it("recusa quando não consegue travar as tabelas (banco em uso), sem repetir a mensagem do MySQL", async () => {
    const r = await rodar(IMPORTAR, bancoFalso({ aoTravar: () => { throw Object.assign(new Error(SEGREDO), { code: "ER_LOCK_WAIT_TIMEOUT", errno: 1205, sqlMessage: SEGREDO }); } }));
    expect(r.code).toBe(1);
    expect(r.erros).toEqual(["[importar-dados] RECUSADO: não deu para travar as tabelas, o banco está em uso (ER_LOCK_WAIT_TIMEOUT (1205)). Nada foi alterado."]);
    expect(r.db.comandos.some(sql => sql.startsWith("INSERT") || sql === "UNLOCK TABLES" || sql === "ROLLBACK")).toBe(false);
    expect(r.db.comandos.slice(-3)).toEqual(SOLTA.slice(1));
    expect(r.db.initConnect()).toBe("");
  });

  it("recusa banco que já tem linhas sem --substituir: nada é apagado nem inserido", async () => {
    const r = await rodar(IMPORTAR, bancoFalso({ linhas: ANTIGAS }));
    expect(r.code).toBe(1);
    expect(r.erros).toEqual(["[importar-dados] RECUSADO: o banco já tem 2 linha(s). Para trocá-las pelas do arquivo: --substituir --apagar-linhas 2. Nada foi alterado."]);
    expect(escritas(r.db)).toEqual(["LOCK TABLES `truco`.`sponsors` WRITE, `truco`.`users` WRITE, `truco`.`matches` WRITE"]);
    expect(r.db.comandos.slice(-5)).toEqual(["ROLLBACK", ...SOLTA]);
    expect(r.db.dados.get("users")).toEqual(ANTIGAS.users);
  });

  it("--substituir exige o total exato de linhas a apagar; com outro número nada é apagado", async () => {
    for (const n of ["0", "1", "3"]) {
      const r = await rodar([...IMPORTAR, "--substituir", "--apagar-linhas", n], bancoFalso({ linhas: ANTIGAS }));
      expect(r.code).toBe(1);
      expect(r.erros).toEqual([`[importar-dados] RECUSADO: --apagar-linhas ${n} não confere: o banco tem 2 linha(s). Rode conferir de novo. Nada foi alterado.`]);
      expect(r.db.comandos.some(sql => sql.startsWith("DELETE") || sql.startsWith("INSERT") || sql === "COMMIT")).toBe(false);
      expect(r.db.dados.get("users")).toEqual(ANTIGAS.users);
    }
  });

  it("--substituir com o total certo apaga as filhas antes das mães e carrega o arquivo na mesma transação", async () => {
    const r = await rodar([...IMPORTAR, "--substituir", "--apagar-linhas", "2"], bancoFalso({ linhas: ANTIGAS }));
    expect(r.code).toBe(0);
    const c = r.db.comandos;
    expect(c.filter(sql => sql.startsWith("DELETE"))).toEqual(["DELETE FROM `truco`.`matches`", "DELETE FROM `truco`.`users`", "DELETE FROM `truco`.`sponsors`"]);
    expect(c.findIndex(sql => sql.startsWith("LOCK TABLES"))).toBeLessThan(c.findIndex(sql => sql.startsWith("DELETE")));
    expect(c.lastIndexOf("DELETE FROM `truco`.`sponsors`")).toBeLessThan(c.findIndex(sql => sql.startsWith("INSERT")));
    expect(c.filter(sql => sql === "COMMIT")).toHaveLength(1);
    expect(r.db.dados.get("users")!.map(linha => linha[0])).toEqual(["1", "2", "3"]);
    expect(r.saida.at(-1)).toBe("[importar-dados] IMPORTADO E CONFERIDO: 5 linha(s) em 2 tabela(s), lidas de volta do banco e iguais às do arquivo; 2 linha(s) anteriores apagadas.");
  });

  it("linha recusada pelo banco desfaz a carga (inclusive o que --substituir apagou), avisa dos contadores e a saída não traz o valor", async () => {
    const db = bancoFalso({ linhas: ANTIGAS, aoInserir: terceiraLinhaRecusada() });
    const r = await rodar([...IMPORTAR, "--substituir", "--apagar-linhas", "2"], db);
    expect(r.code).toBe(1);
    // Depois de uma escrita o importador não diz mais "nada foi alterado": diz o que o ROLLBACK devolve (as linhas) e
    // o que ele não devolve (os contadores AUTO_INCREMENT).
    expect(r.erros).toEqual([`[importar-dados] RECUSADO: ${LINHA_3}. ${DESFEITA}`]);
    expect(r.tudo).not.toContain("Nada foi alterado");
    expect(db.comandos.slice(-5)).toEqual(["ROLLBACK", ...SOLTA]);
    expect(db.comandos).not.toContain("COMMIT");
    expect(db.dados.get("users")).toEqual(ANTIGAS.users);
    expect(db.dados.get("matches")).toEqual(ANTIGAS.matches);
    expect(db.initConnect()).toBe("");
    expect(r.tudo).not.toContain(SEGREDO);
  });

  it.each([
    ["um valor diferente", (tabela: string, linhas: Array<Array<string | null>>) => tabela === "users" ? linhas.map((l, n) => n === 2 ? [l[0], l[1], "Ze 'O Galo'", l[3]] : l) : linhas,
      "conferência da tabela users: 3 linha(s) no arquivo, 3 lida(s) do banco, 1 diferente(s) nas colunas name"],
    ["texto vazio no lugar de NULL", (tabela: string, linhas: Array<Array<string | null>>) => tabela === "users" ? linhas.map(l => [l[0], l[1], l[2] ?? "", l[3]]) : linhas,
      "conferência da tabela users: 3 linha(s) no arquivo, 3 lida(s) do banco, 1 diferente(s) nas colunas name"],
    ["uma linha a menos", (tabela: string, linhas: Array<Array<string | null>>) => tabela === "matches" ? linhas.slice(1) : linhas,
      "conferência da tabela matches: 2 linha(s) no arquivo, 1 lida(s) do banco, 1 diferente(s)"],
    ["uma linha a mais", (tabela: string, linhas: Array<Array<string | null>>) => tabela === "matches" ? [...linhas, ["12", "1", "cpu"]] : linhas,
      "conferência da tabela matches: 2 linha(s) no arquivo, 3 lida(s) do banco, 1 diferente(s)"],
  ])("leitura de volta com %s recusa antes de confirmar e desfaz tudo", async (_nome, aoLer, motivo) => {
    const db = bancoFalso({ aoLer });
    const r = await rodar(IMPORTAR, db);
    expect(r.code).toBe(1);
    expect(r.erros).toEqual([`[importar-dados] RECUSADO: ${motivo}. ${DESFEITA}`]);
    expect(db.comandos).not.toContain("COMMIT");
    expect(db.comandos.slice(-5)).toEqual(["ROLLBACK", ...SOLTA]);
    expect(Array.from(db.dados.values()).every(linhas => linhas.length === 0)).toBe(true);
    expect(r.tudo).not.toContain("Galo");
  });

  it("tabela sem linhas no arquivo precisa ficar sem linhas no banco", async () => {
    // sponsors não tem INSERT no arquivo: uma linha que apareça lá depois da carga recusa a importação.
    const db = bancoFalso();
    const original = db.consultar.bind(db);
    let cargaFeita = false;
    db.consultar = async (sql, params) => {
      if (cargaFeita && sql === "SELECT COUNT(*) AS n FROM `truco`.`sponsors`") return [{ n: 1 }];
      return original(sql, params);
    };
    const executar = db.executar.bind(db);
    db.executar = async (sql, valores) => { cargaFeita = true; return executar(sql, valores); };
    const r = await rodar(IMPORTAR, db);
    expect(r.code).toBe(1);
    expect(r.erros).toEqual([`[importar-dados] RECUSADO: conferência da tabela sponsors: 0 linha(s) no arquivo, 1 lida(s) do banco, 1 diferente(s). ${DESFEITA}`]);
    expect(db.comandos).not.toContain("COMMIT");
  });

  it("erro inesperado do banco no meio da carga, com o ROLLBACK respondido: sai com 1, carga desfeita, sem repetir a mensagem", async () => {
    const db = bancoFalso({ aoLer: () => { throw perdida(); } });
    const r = await rodar(IMPORTAR, db);
    expect(r.code).toBe(1);
    expect(r.erros).toEqual([`[importar-dados] RECUSADO: erro do banco: PROTOCOL_CONNECTION_LOST. ${DESFEITA}`]);
    expect(db.comandos).not.toContain("COMMIT");
    expect(db.comandos.slice(-5)).toEqual(["ROLLBACK", ...SOLTA]);
    expect(r.tudo).not.toContain(SEGREDO);
  });
});

describe("runImportarDadosCli: barreira de manutenção (o jogo não conecta durante a importação)", () => {
  it("o jogo aparecendo só na SEGUNDA verificação (tabelas já travadas) recusa sem escrever nada e tira a barreira", async () => {
    const r = await rodar(IMPORTAR, bancoFalso({ processos: vez => (vez === 2 ? ["truco_app"] : []) }));
    expect(r.code).toBe(1);
    expect(r.erros).toEqual(["[importar-dados] RECUSADO: o jogo conectou durante a preparação (1 conexão(ões) do truco_app com as tabelas já travadas): pare o serviço app antes de importar. Nada foi alterado."]);
    expect(r.db.comandos.some(sql => /^(INSERT|DELETE|COMMIT|SELECT COUNT\(\*\) AS n FROM `truco`)/.test(sql))).toBe(false);
    expect(r.db.comandos.slice(-6)).toEqual(["SHOW PROCESSLIST", "ROLLBACK", ...SOLTA]);
    expect(r.db.initConnect()).toBe("");
  });

  it("não substitui um init_connect que o servidor já tenha e não seja a barreira: recusa sem tocar nele", async () => {
    const r = await rodar(IMPORTAR, bancoFalso({ initConnect: "SET @de_outra_ferramenta = 1" }));
    expect(r.code).toBe(1);
    expect(r.erros).toEqual(["[importar-dados] RECUSADO: o MySQL já tem um init_connect que não é a barreira deste importador, e ele não é substituído: importe com o init_connect vazio. Nada foi alterado."]);
    expect(r.db.comandos.some(sql => sql.startsWith("SET GLOBAL") || sql.startsWith("LOCK"))).toBe(false);
    expect(r.db.initConnect()).toBe("SET @de_outra_ferramenta = 1");
    expect(r.db.comandos.slice(-2)).toEqual(SO_TRAVAS);
    // O texto do init_connect alheio não vai para a saída.
    expect(r.tudo).not.toContain("de_outra_ferramenta");
  });

  it("a barreira que sobrou de um importador derrubado é reconhecida, reposta e tirada no fim", async () => {
    const r = await rodar(IMPORTAR, bancoFalso({ initConnect: BARREIRA }));
    expect(r.code).toBe(0);
    expect(r.db.comandos).toContain(`SET GLOBAL init_connect = ? -- ${JSON.stringify([BARREIRA])}`);
    expect(r.db.initConnect()).toBe("");
  });

  it("recusa quando a conta do jogo tem privilégio que pula o init_connect (a barreira não valeria)", async () => {
    const r = await rodar(IMPORTAR, bancoFalso({ privilegiadas: 1 }));
    expect(r.code).toBe(1);
    expect(r.erros).toEqual(["[importar-dados] RECUSADO: a conta truco_app tem privilégio administrativo de conexão (SUPER ou CONNECTION_ADMIN): a barreira de manutenção não vale para ela. Nada foi alterado."]);
    expect(r.db.comandos.some(sql => sql.startsWith("SET GLOBAL") || sql.startsWith("LOCK"))).toBe(false);
    expect(r.db.comandos.slice(-2)).toEqual(SO_TRAVAS);
  });

  it("recusa quando a conta do jogo tem um papel (role) atribuído: o papel pode trazer privilégio que pula a barreira", async () => {
    const r = await rodar(IMPORTAR, bancoFalso({ papeis: 1 }));
    expect(r.code).toBe(1);
    expect(r.erros).toEqual(["[importar-dados] RECUSADO: a conta truco_app tem papel (role) atribuído: um papel pode trazer privilégio que pula a barreira de manutenção, e o jogo não usa papéis. Nada foi alterado."]);
    expect(r.db.comandos.some(sql => sql.startsWith("SET GLOBAL") || sql.startsWith("LOCK") || sql.startsWith("INSERT") || sql.startsWith("DELETE"))).toBe(false);
    expect(r.db.comandos.slice(-2)).toEqual(SO_TRAVAS);
    expect(r.db.initConnect()).toBe("");
  });

  it("recusa quando o MySQL tem papéis obrigatórios (mandatory_roles): valem para todas as contas", async () => {
    const r = await rodar(IMPORTAR, bancoFalso({ obrigatorios: "`administrador`@`%`" }));
    expect(r.code).toBe(1);
    expect(r.erros).toEqual(["[importar-dados] RECUSADO: o MySQL tem papéis obrigatórios (mandatory_roles) que valem para todas as contas, inclusive a do jogo, e podem pular a barreira de manutenção. Nada foi alterado."]);
    expect(r.db.comandos.some(sql => sql.startsWith("SET GLOBAL") || sql.startsWith("LOCK") || sql.startsWith("INSERT") || sql.startsWith("DELETE"))).toBe(false);
    expect(r.db.comandos.slice(-2)).toEqual(SO_TRAVAS);
    expect(r.tudo).not.toContain("administrador");
  });

  it("a trava da barreira é da instância: vale para qualquer banco e é pega antes de ler o init_connect", async () => {
    const r = await rodar(IMPORTAR, bancoFalso({ barreiraOcupada: true, initConnect: BARREIRA }));
    expect(r.code).toBe(1);
    expect(r.db.comandos.some(sql => sql.includes("init_connect"))).toBe(false);
    expect(r.db.initConnect()).toBe(BARREIRA);
  });

  it("recusa com a trava da barreira presa por outra sessão, sem mexer no init_connect", async () => {
    const r = await rodar(IMPORTAR, bancoFalso({ barreiraOcupada: true }));
    expect(r.code).toBe(1);
    expect(r.erros).toEqual(['[importar-dados] RECUSADO: outra importação está em andamento nesta instância do MySQL (bloqueio truco_importacao_instancia). Nada foi alterado.']);
    expect(r.db.comandos.some(sql => sql.startsWith("SET GLOBAL") || sql.startsWith("LOCK") || sql.includes("RELEASE_LOCK(?) -- [\"truco_importacao_instancia\"]"))).toBe(false);
    expect(r.db.comandos.at(-1)).toBe('SELECT RELEASE_LOCK(?) -- ["truco_esquema_truco"]');
  });

  it("falha ao tirar a barreira numa recusa sem tabela travada: fecha a conexão à força (é o que deixa a barreira sem efeito)", async () => {
    const r = await rodar(IMPORTAR, bancoFalso({ processos: ["truco_app"], antes: sql => { if (sql === "SET GLOBAL init_connect = ''") throw perdida(); } }));
    expect(r.code).toBe(1);
    expect(r.erros).toEqual([`[importar-dados] RECUSADO: o jogo está ligado (1 conexão(ões) do truco_app): pare o serviço app antes de importar. Nada foi alterado. ${SOBROU("PROTOCOL_CONNECTION_LOST")}`]);
    expect(r.db.comandos.slice(-2)).toEqual(["SET GLOBAL init_connect = ''", FECHADA]);
    expect(r.tudo).not.toContain(SEGREDO);
  });
});

describe("runImportarDadosCli: só afirma o que o banco confirmou (COMMIT, ROLLBACK e o que vem depois)", () => {
  it("ROLLBACK sem resposta depois de escrita: NÃO manda UNLOCK TABLES, fecha a conexão à força e sai com 3 (indeterminado)", async () => {
    const db = bancoFalso({ linhas: ANTIGAS, aoInserir: terceiraLinhaRecusada(), antes: sql => { if (sql === "ROLLBACK") throw perdida(); } });
    const r = await rodar([...IMPORTAR, "--substituir", "--apagar-linhas", "2"], db);
    expect(r.code).toBe(3);
    expect(r.erros).toEqual([`[importar-dados] RESULTADO INDETERMINADO: ${LINHA_3}; e o ROLLBACK não foi confirmado (PROTOCOL_CONNECTION_LOST). ` +
      `A conexão foi fechada à força, sem UNLOCK TABLES: o MySQL desfaz a transação aberta quando a sessão acaba, mas o importador não conseguiu conferir. ${ORIENTACAO}`]);
    // Depois do ROLLBACK sem resposta, NENHUM comando: nem UNLOCK TABLES (confirmaria a transação), nem barreira, nem travas.
    expect(db.comandos.slice(-2)).toEqual(["ROLLBACK", FECHADA]);
    expect(db.comandos.some(sql => sql === "UNLOCK TABLES" || sql === "SET GLOBAL init_connect = ''" || sql.includes("RELEASE_LOCK") || sql === "COMMIT")).toBe(false);
    expect(r.tudo).not.toContain("Nada foi alterado");
    expect(r.tudo).not.toContain("RECUSADO");
    expect(r.tudo).not.toContain(SEGREDO);
  });

  it("ROLLBACK sem resposta ANTES de qualquer escrita: também sem UNLOCK TABLES e com a conexão fechada à força; sai com 1 porque nada tinha sido escrito", async () => {
    const db = bancoFalso({ linhas: ANTIGAS, antes: sql => { if (sql === "ROLLBACK") throw perdida(); } });
    const r = await rodar([...IMPORTAR, "--substituir", "--apagar-linhas", "1"], db);
    expect(r.code).toBe(1);
    expect(r.erros).toEqual(["[importar-dados] RECUSADO: --apagar-linhas 1 não confere: o banco tem 2 linha(s). Rode conferir de novo. Nada foi alterado: nenhuma escrita tinha sido enviada. " +
      "O ROLLBACK não respondeu (PROTOCOL_CONNECTION_LOST) e a conexão foi fechada à força, o que solta as travas e deixa a barreira sem efeito."]);
    expect(db.comandos.slice(-2)).toEqual(["ROLLBACK", FECHADA]);
    expect(db.comandos.some(sql => sql === "UNLOCK TABLES" || sql.startsWith("DELETE") || sql.startsWith("INSERT"))).toBe(false);
    expect(db.dados.get("users")).toEqual(ANTIGAS.users);
  });

  it("COMMIT executado e resposta PERDIDA: sai com 3, sem ROLLBACK nem UNLOCK TABLES, e não diz que nada foi alterado", async () => {
    const db = bancoFalso({ linhas: ANTIGAS, depois: sql => { if (sql === "COMMIT") throw perdida(); } });
    const r = await rodar([...IMPORTAR, "--substituir", "--apagar-linhas", "2"], db);
    expect(r.code).toBe(3);
    expect(r.erros).toEqual(["[importar-dados] RESULTADO INDETERMINADO: o COMMIT foi enviado e a confirmação não chegou (erro do banco: PROTOCOL_CONNECTION_LOST). " +
      `O banco pode estar com as linhas do arquivo ou com as de antes. A conexão foi fechada à força. ${ORIENTACAO}`]);
    expect(db.comandos.slice(-2)).toEqual(["COMMIT", FECHADA]);
    expect(db.comandos.some(sql => sql === "ROLLBACK" || sql === "UNLOCK TABLES" || sql.includes("RELEASE_LOCK"))).toBe(false);
    // Neste caso o banco FICOU com as linhas do arquivo: dizer "recusado, nada foi alterado" seria falso.
    expect(db.dados.get("users")!.map(linha => linha[0])).toEqual(["1", "2", "3"]);
    expect(r.tudo).not.toContain("Nada foi alterado");
    expect(r.tudo).not.toContain("RECUSADO");
    expect(r.tudo).not.toContain("IMPORTADO E CONFERIDO");
    expect(r.tudo).not.toContain(SEGREDO);
  });

  it("COMMIT que falha sem ter valido: o importador não tem como saber, então também é indeterminado (3) e nada mais é enviado", async () => {
    const db = bancoFalso({ linhas: ANTIGAS, antes: sql => { if (sql === "COMMIT") throw perdida(); } });
    const r = await rodar([...IMPORTAR, "--substituir", "--apagar-linhas", "2"], db);
    expect(r.code).toBe(3);
    expect(r.erros[0]).toContain("RESULTADO INDETERMINADO: o COMMIT foi enviado e a confirmação não chegou");
    expect(db.comandos.slice(-2)).toEqual(["COMMIT", FECHADA]);
    // Aqui o banco ficou com as linhas de antes (a sessão perdida desfaz a transação): os dois desfechos têm o mesmo aviso.
    expect(db.dados.get("users")).toEqual(ANTIGAS.users);
  });

  it.each([
    ["UNLOCK TABLES"],
    ["SET GLOBAL init_connect = ''"],
    ["SELECT RELEASE_LOCK(?)"],
  ])("falha DEPOIS do COMMIT confirmado (%s) não vira recusa: código 0, aviso e conexão fechada à força", async alvo => {
    const db = bancoFalso({ linhas: ANTIGAS, antes: sql => { if (sql === alvo) throw perdida(); } });
    const r = await rodar([...IMPORTAR, "--substituir", "--apagar-linhas", "2"], db);
    expect(r.code).toBe(0);
    expect(r.saida.at(-1)).toBe("[importar-dados] IMPORTADO E CONFERIDO: 5 linha(s) em 2 tabela(s), lidas de volta do banco e iguais às do arquivo; 2 linha(s) anteriores apagadas.");
    expect(r.erros).toEqual([`[importar-dados] AVISO: a importação está CONFIRMADA no banco. ${SOBROU("PROTOCOL_CONNECTION_LOST")}`]);
    expect(db.comandos.at(-1)).toBe(FECHADA);
    expect(db.comandos.at(-2)!.startsWith(alvo)).toBe(true);
    expect(db.comandos).not.toContain("ROLLBACK");
    expect(db.dados.get("users")!.map(linha => linha[0])).toEqual(["1", "2", "3"]);
    expect(r.tudo).not.toContain("RECUSADO");
    expect(r.tudo).not.toContain("INDETERMINADO");
    expect(r.tudo).not.toContain(SEGREDO);
  });

  it("falha ao soltar as travas DEPOIS de um ROLLBACK confirmado: continua recusa (1) com a carga desfeita, e a conexão é fechada à força", async () => {
    const db = bancoFalso({ linhas: ANTIGAS, aoInserir: terceiraLinhaRecusada(), antes: sql => { if (sql === "UNLOCK TABLES") throw perdida(); } });
    const r = await rodar([...IMPORTAR, "--substituir", "--apagar-linhas", "2"], db);
    expect(r.code).toBe(1);
    expect(r.erros).toEqual([`[importar-dados] RECUSADO: ${LINHA_3}. ${DESFEITA} ${SOBROU("PROTOCOL_CONNECTION_LOST")}`]);
    expect(db.comandos.slice(-3)).toEqual(["ROLLBACK", "UNLOCK TABLES", FECHADA]);
    expect(db.dados.get("users")).toEqual(ANTIGAS.users);
  });

  it("a conexão nunca é fechada à força quando tudo responde (sucesso e recusas comuns)", async () => {
    for (const db of [bancoFalso(), bancoFalso({ linhas: ANTIGAS }), bancoFalso({ processos: ["truco_app"] }), bancoFalso({ aoInserir: terceiraLinhaRecusada() })]) {
      const r = await rodar(IMPORTAR, db);
      expect([0, 1]).toContain(r.code);
      expect(db.comandos).not.toContain(FECHADA);
      expect(db.initConnect()).toBe("");
    }
  });
});
