// Inventário dos testes: para cada it/test, o caminho de describes, o título e o texto exato da chamada (corpo inteiro).
// Uso: node inventario.mjs <antes.ts> -- <depois1.ts> <depois2.ts> ...  → compara os dois conjuntos.
import ts from "/home/claude/truco-tche/node_modules/typescript/lib/typescript.js";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
const args = process.argv.slice(2); const sep = args.indexOf("--");
const before = args.slice(0, sep), after = args.slice(sep + 1);
const tests = files => {
  const out = [];
  for (const f of files) {
    const src = readFileSync(f, "utf8"); const sf = ts.createSourceFile(f, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const visit = (n, path) => {
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && ["describe", "it", "test"].includes(n.expression.text) && n.arguments.length >= 2) {
        const t = n.arguments[0].getText(sf);
        if (n.expression.text === "describe") { ts.forEachChild(n.arguments[1], c => visit(c, [...path, t])); return; }
        out.push({ file: f.split("/").pop(), name: [...path, t].join(" > "), hash: createHash("sha256").update(n.getText(sf)).digest("hex").slice(0, 16) });
        return;
      }
      ts.forEachChild(n, c => visit(c, path));
    };
    visit(sf, []);
  }
  return out;
};
const a = tests(before), b = tests(after);
const key = x => `${x.name}#${x.hash}`;
const bk = new Map(); b.forEach(x => bk.set(key(x), (bk.get(key(x)) || 0) + 1));
const ak = new Map(); a.forEach(x => ak.set(key(x), (ak.get(key(x)) || 0) + 1));
const missing = a.filter(x => !bk.has(key(x)));
const added = b.filter(x => !ak.has(key(x)));
console.log(`antes: ${a.length} testes em ${before.length} arquivo(s); depois: ${b.length} em ${after.length}`);
const byFile = {}; b.forEach(x => byFile[x.file] = (byFile[x.file] || 0) + 1); console.log("depois, por arquivo:", JSON.stringify(byFile));
const dupA = [...ak.values()].filter(v => v > 1).length, dupB = [...bk.values()].filter(v => v > 1).length;
console.log(`títulos+corpos repetidos: antes ${dupA}, depois ${dupB}`);
console.log(`iguais (mesmo caminho, título e corpo): ${a.length - missing.length}`);
console.log(`sumiram ou mudaram: ${missing.length}`); missing.forEach(x => console.log("  - " + x.name + "  [" + x.hash + "]"));
console.log(`novos ou mudados: ${added.length}`); added.forEach(x => console.log("  + " + x.file + ": " + x.name + "  [" + x.hash + "]"));
