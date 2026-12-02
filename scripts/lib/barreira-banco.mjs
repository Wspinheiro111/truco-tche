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
// Assim o teste age (outra instância, reconexão, saída) exatamente entre uma gravação
// e o que o servidor faz depois dela. Cada barreira vale uma vez: ao liberar, os três
// arquivos são apagados.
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
    if (kind === "update") {
      return text.startsWith(`update \`${table.toLowerCase()}\``) && JSON.stringify(params ?? []).includes(String(value));
    }
    return false;
  }

  async function hold(sql, params) {
    let spec;
    try { spec = fs.readFileSync(file("ativa"), "utf8").trim(); } catch { return; }
    if (!spec || !matches(spec, sql, params)) return;
    const table = spec;
    remove("ativa");
    const since = Date.now();
    fs.writeFileSync(file("parado"), String(since));
    console.log(`[barreira de teste] parado depois de ${table}`);
    const until = since + MAX_WAIT_MS;
    while (!fs.existsSync(file("liberar")) && Date.now() < until) await new Promise(r => setTimeout(r, 20));
    remove("liberar");
    remove("parado");
    console.log(`[barreira de teste] liberado depois de ${Date.now() - since}ms`);
  }

  const wrap = pool => {
    for (const method of ["query", "execute"]) {
      const original = pool[method].bind(pool);
      pool[method] = async (...args) => {
        const result = await original(...args);
        await hold(sqlOf(args[0]), args[1] ?? args[0]?.values);
        return result;
      };
    }
    return pool;
  };
  const createPool = mysql.createPool;
  mysql.createPool = (...args) => wrap(createPool(...args));
  console.log(`[barreira de teste] ativa em ${dir}`);
}
