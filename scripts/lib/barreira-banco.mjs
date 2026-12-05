// Barreira de teste entre a gravação inicial da partida e o que vem depois dela.
//
// Só para o servidor de TESTE, carregado à parte (nunca importado pelo app):
//   E2E_BARREIRA_DIR=/tmp/barreira node --import ./scripts/lib/barreira-banco.mjs dist/index.js
//
// Sem E2E_BARREIRA_DIR não faz nada. Com ele, embrulha o pool do mysql2 e, quando
// existe o arquivo <dir>/ativa, a primeira gravação que casar com ele termina no banco
// normalmente, mas a resposta só volta ao servidor depois que o teste cria
// <dir>/liberar. Enquanto espera, existe <dir>/parado. Conteúdo de <dir>/ativa:
//   <tabela>  ou  insert:<tabela>     → SQL que começa por `insert into \`<tabela>\``
//   update:<tabela>:<valor>            → `update \`<tabela>\`` com <valor> entre os
//                                        parâmetros (ex.: update:activeOnlineGames:sponsor_release)
//   delete:<tabela>                    → SQL que começa por `delete from \`<tabela>\``
// Vale também dentro de uma transação (conexão do pool): insert/update param depois do
// COMMIT; delete para logo depois do DELETE, com a transação ainda aberta.
// Assim o teste age (outra instância, reconexão, saída) exatamente entre uma gravação
// e o que o servidor faz depois dela. Cada barreira vale uma vez: ao liberar, os três
// arquivos são apagados.
//
// Falha simulada numa leitura: <dir>/falhar com
//   <função>:<valor>:<vezes>[:vazio]     (vezes: número ou "sempre")
// Um SELECT com <valor> entre os parâmetros, feito de dentro de <função> (conferido
// pela pilha assíncrona depois da resposta do banco), lança erro no lugar da resposta
// (ou devolve nenhuma linha, com "vazio"). Só essa leitura: as outras da mesma sala
// seguem normais. Cada falha é anotada em <dir>/falhas (uma linha JSON por falha).
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const dir = process.env.E2E_BARREIRA_DIR;
const MAX_WAIT_MS = 60_000;

if (dir) {
  const require = createRequire(path.join(process.cwd(), "package.json"));
  const mysql = require("mysql2/promise");
  const file = name => path.join(dir, name);
  const sqlOf = arg => (typeof arg === "string" ? arg : arg?.sql) ?? "";
  const remove = name => { try { fs.unlinkSync(file(name)); } catch { /* já saiu */ } };

  function matches(spec, sql, params) {
    const [kind, table, value] = spec.includes(":") ? spec.split(":") : ["insert", spec];
    const text = sql.toLowerCase();
    if (kind === "insert") return text.startsWith(`insert into \`${table.toLowerCase()}\``);
    if (kind === "delete") return text.startsWith(`delete from \`${table.toLowerCase()}\``);
    if (kind === "update") {
      return text.startsWith(`update \`${table.toLowerCase()}\``) && JSON.stringify(params ?? []).includes(String(value));
    }
    return false;
  }

  function fault(sql, params) {
    let spec;
    try { spec = fs.readFileSync(file("falhar"), "utf8").trim(); } catch { return null; }
    const [fn, value, times, mode] = spec.split(":");
    if (!fn || !value || !sql.toLowerCase().startsWith("select")) return null;
    if (!JSON.stringify(params ?? []).includes(value)) return null;
    const stack = new Error().stack ?? "";
    if (!stack.includes(`async ${fn} `)) return null;
    if (times !== "sempre") {
      const left = Number(times) - 1;
      if (left > 0) fs.writeFileSync(file("falhar"), [fn, value, left, mode].filter(Boolean).join(":"));
      else remove("falhar");
    }
    fs.appendFileSync(file("falhas"), JSON.stringify({ em: Date.now(), funcao: fn, valor: value, modo: mode ?? "erro" }) + "\n");
    console.log(`[barreira de teste] falha simulada na leitura de ${fn} (${value}, ${mode ?? "erro"})`);
    return mode ?? "erro";
  }

  /** Consome a barreira armada se `sql` casar com ela; devolve a especificação. */
  function take(sql, params) {
    let spec;
    try { spec = fs.readFileSync(file("ativa"), "utf8").trim(); } catch { return null; }
    if (!spec || !matches(spec, sql, params)) return null;
    remove("ativa");
    return spec;
  }

  async function hold(sql, params) {
    const spec = take(sql, params);
    if (spec) await park(spec);
  }

  async function park(table) {
    const since = Date.now();
    fs.writeFileSync(file("parado"), String(since));
    console.log(`[barreira de teste] parado depois de ${table}`);
    const until = since + MAX_WAIT_MS;
    while (!fs.existsSync(file("liberar")) && Date.now() < until) await new Promise(r => setTimeout(r, 20));
    remove("liberar");
    remove("parado");
    console.log(`[barreira de teste] liberado depois de ${Date.now() - since}ms`);
  }

  const wrapped = Symbol("barreira");
  const wrap = (pool, inTransaction = false) => {
    if (pool[wrapped]) return pool;
    pool[wrapped] = true;
    // Transações usam uma conexão do pool: embrulha também essa conexão.
    if (typeof pool.getConnection === "function") {
      const getConnection = pool.getConnection.bind(pool);
      pool.getConnection = async (...args) => wrap(await getConnection(...args), true);
    }
    // Numa conexão de transação, insert/update só "terminam no banco" no COMMIT: a barreira
    // espera depois do COMMIT (a resposta do commit é que fica segura), para não parar com
    // a transação aberta e travas presas. delete: para logo depois do DELETE, ainda dentro
    // da transação (é o meio da regravação que o teste quer ver de fora).
    let pending = null;
    for (const method of ["query", "execute"]) {
      const original = pool[method].bind(pool);
      pool[method] = async (...args) => {
        const result = await original(...args);
        const sql = sqlOf(args[0]);
        const params = args[1] ?? args[0]?.values;
        const failed = fault(sql, params);
        if (failed === "vazio") return [[], result[1]];
        if (failed) throw new Error("[barreira de teste] falha simulada na leitura");
        if (!inTransaction) {
          await hold(sql, params);
          return result;
        }
        const head = sql.trim().toLowerCase();
        if (pending && (head.startsWith("commit") || head.startsWith("rollback"))) {
          const spec = pending;
          pending = null;
          await park(spec);
          return result;
        }
        const spec = take(sql, params);
        if (spec && spec.startsWith("delete:")) await park(spec);
        else if (spec) pending = spec;
        return result;
      };
    }
    return pool;
  };
  // A falha simulada confere a função na pilha assíncrona.
  Error.stackTraceLimit = 50;
  const createPool = mysql.createPool;
  mysql.createPool = (...args) => wrap(createPool(...args));
  console.log(`[barreira de teste] ativa em ${dir}`);
}
