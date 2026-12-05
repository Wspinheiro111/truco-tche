// Tira do arquivo de comportamento as declarações (do topo e do corpo dos describe) que ninguém mais usa, e os imports soltos.
import ts from "/home/claude/truco-tche/node_modules/typescript/lib/typescript.js";
import { readFileSync, writeFileSync } from "node:fs";
const f = process.argv[2];
let src = readFileSync(f, "utf8");
const removed = [];
const declNames = st => {
  if (ts.isFunctionDeclaration(st) && st.name) return [st.name.text];
  if (ts.isVariableStatement(st)) return st.declarationList.declarations.flatMap(d => ts.isIdentifier(d.name) ? [d.name.text] : d.name.elements.flatMap(e => ts.isBindingElement(e) && ts.isIdentifier(e.name) ? [e.name.text] : []));
  if (ts.isTypeAliasDeclaration(st) || ts.isInterfaceDeclaration(st)) return [st.name.text];
  return [];
};
for (let round = 0; round < 50; round++) {
  const sf = ts.createSourceFile(f, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const candidates = [];
  const collect = (statements) => { for (const st of statements) { if (declNames(st).length) candidates.push(st); if (ts.isExpressionStatement(st) && ts.isCallExpression(st.expression) && ts.isIdentifier(st.expression.expression) && st.expression.expression.text === "describe") { const b = st.expression.arguments[1].body; if (b && ts.isBlock(b)) collect(b.statements); } } };
  collect(sf.statements);
  // contagem de usos de cada nome fora da própria declaração
  const uses = new Map();
  const v = (n, owner) => { if (ts.isIdentifier(n)) { const k = n.text; if (!uses.has(k)) uses.set(k, []); uses.get(k).push(owner); } ts.forEachChild(n, c => v(c, candidates.includes(c) ? c : owner)); };
  v(sf, null);
  const dead = candidates.find(st => declNames(st).every(name => (uses.get(name) || []).every(o => o === st)));
  if (!dead) {
    // imports
    const imps = sf.statements.filter(ts.isImportDeclaration);
    let changed = false;
    for (const st of [...imps].reverse()) {
      const c = st.importClause; const nb = c?.namedBindings; if (!c) continue;
      const used = name => (uses.get(name) || []).length > 1;
      let text = null;
      if (nb && ts.isNamedImports(nb)) {
        const keep = nb.elements.filter(e => used(e.name.text));
        const def = c.name && used(c.name.text) ? c.name.text : null;
        if (keep.length === nb.elements.length && (!c.name || def)) continue;
        const parts = [def, keep.length ? `{ ${keep.map(e => e.getText(sf)).join(", ")} }` : null].filter(Boolean);
        text = parts.length ? `import ${parts.join(", ")} from ${st.moduleSpecifier.getText(sf)};` : "";
        removed.push(`import: ${nb.elements.filter(e => !used(e.name.text)).map(e => e.name.text).join(", ")}${c.name && !def ? " " + c.name.text : ""}`);
      } else if (c.name && !used(c.name.text)) { text = ""; removed.push(`import: ${c.name.text}`); }
      if (text !== null) { src = src.slice(0, st.getStart(sf)) + text + src.slice(st.getEnd()); changed = true; }
    }
    if (!changed) break; else continue;
  }
  removed.push(`declaração: ${declNames(dead).join(", ")}`);
  src = src.slice(0, dead.getFullStart()) + src.slice(dead.getEnd());
}
// (sem colapsar linhas em branco: poderia mexer em texto de modelo dentro de um teste)
writeFileSync(f, src);
console.log(removed.join("\n"));
