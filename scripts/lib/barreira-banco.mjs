// Barreira de teste entre a gravação inicial da partida e o que vem depois dela.
//
// Só para o servidor de TESTE, carregado à parte (nunca importado pelo app):
//   E2E_BARREIRA_DIR=/tmp/barreira node --import ./scripts/lib/barreira-banco.mjs dist/index.js
//
// Sem E2E_BARREIRA_DIR não faz nada. Com ele, embrulha o pool do mysql2 e, quando
// existe o arquivo <dir>/ativa, a gravação cujo SQL começa por
// `insert into \`<tabela>\`` (a tabela é o conteúdo de <dir>/ativa) termina no banco
// normalmente, mas a resposta só volta ao servidor depois que o teste cria
// <dir>/liberar. Enquanto espera, existe <dir>/parado. Assim o teste age (outra
// instância, saída da partida) exatamente entre a gravação inicial e o resto.
// Cada barreira vale uma vez: ao liberar, os três arquivos são apagados.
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

  async function hold(sql) {
    let table;
    try { table = fs.readFileSync(file("ativa"), "utf8").trim(); } catch { return; }
    if (!table || !sql.toLowerCase().startsWith(`insert into \`${table.toLowerCase()}\``)) return;
    remove("ativa");
    const since = Date.now();
    fs.writeFileSync(file("parado"), String(since));
    console.log(`[barreira de teste] parado depois de insert into ${table}`);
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
        await hold(sqlOf(args[0]));
        return result;
      };
    }
    return pool;
  };
  const createPool = mysql.createPool;
  mysql.createPool = (...args) => wrap(createPool(...args));
  console.log(`[barreira de teste] ativa em ${dir}`);
}
