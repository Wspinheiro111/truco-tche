import ts from "/home/claude/truco-tche/node_modules/typescript/lib/typescript.js";
import { readFileSync } from "node:fs";
const file = process.argv[2];
const src = readFileSync(file, "utf8");
const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const idsIn = n => { const s = new Set(); const v = x => { if (ts.isIdentifier(x)) s.add(x.text); ts.forEachChild(x, v); }; v(n); return s; };
// top-level declarations
const decls = new Map(); // name -> node
const order = [];
for (const st of sf.statements) {
  let names = [];
  if (ts.isFunctionDeclaration(st) && st.name) names = [st.name.text];
  else if (ts.isVariableStatement(st)) names = st.declarationList.declarations.flatMap(d => ts.isIdentifier(d.name) ? [d.name.text] : []);
  else if (ts.isImportDeclaration(st)) { const c = st.importClause; if (c) { if (c.name) names.push(c.name.text); const nb = c.namedBindings; if (nb && ts.isNamedImports(nb)) nb.elements.forEach(e => names.push(e.name.text)); if (nb && ts.isNamespaceImport(nb)) names.push(nb.name.text); } }
  else if (ts.isTypeAliasDeclaration(st) || ts.isInterfaceDeclaration(st)) names = [st.name.text];
  for (const n of names) decls.set(n, st);
  order.push({ st, names });
}
// declarações dentro do corpo dos describe (escopo de bloco do describe) também contam
const collisions = [];
const collectDescribe = node => {
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "describe" && node.arguments.length >= 2) {
    const body = node.arguments[1].body;
    if (body && ts.isBlock(body)) for (const st of body.statements) {
      let names = [];
      if (ts.isFunctionDeclaration(st) && st.name) names = [st.name.text];
      else if (ts.isVariableStatement(st)) names = st.declarationList.declarations.flatMap(d => ts.isIdentifier(d.name) ? [d.name.text] : (ts.isObjectBindingPattern(d.name)||ts.isArrayBindingPattern(d.name)) ? d.name.elements.flatMap(e => ts.isBindingElement(e) && ts.isIdentifier(e.name) ? [e.name.text] : []) : []);
      for (const n of names) { if (decls.has(n)) collisions.push(n); decls.set(n, st); }
    }
  }
  ts.forEachChild(node, collectDescribe);
};
collectDescribe(sf);
const ROOTS = new Set(["readFileSync", "readdirSync"]);
const memo = new Map();
const dependsOnSource = (name, seen = new Set()) => {
  if (ROOTS.has(name)) return true;
  if (memo.has(name)) return memo.get(name);
  if (seen.has(name)) return false; seen.add(name);
  const st = decls.get(name); if (!st || ts.isImportDeclaration(st)) return false;
  const r = [...idsIn(st)].some(i => i !== name && decls.has(i) || ROOTS.has(i) ? (ROOTS.has(i) || dependsOnSource(i, seen)) : false);
  memo.set(name, r); return r;
};
const why = n => [...idsIn(n)].filter(i => (decls.has(i) || ROOTS.has(i)) && (ROOTS.has(i) || dependsOnSource(i)));
const out = [];
const visit = (node, path) => {
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && ["describe", "it", "test"].includes(node.expression.text) && node.arguments.length >= 2) {
    const title = node.arguments[0].getText(sf);
    if (node.expression.text === "describe") { ts.forEachChild(node.arguments[1], c => visit(c, [...path, title])); return; }
    const w = why(node.arguments[1]);
    out.push({ path: path.join(" > "), title, line: sf.getLineAndCharacterOfPosition(node.getStart()).line + 1, src: w.length > 0, why: w });
    return;
  }
  ts.forEachChild(node, c => visit(c, path));
};
visit(sf, []);
const topSrc = order.filter(o => o.names.some(n => dependsOnSource(n))).map(o => o.names.join(","));
console.log(JSON.stringify({ tests: out, topLevelReadingSource: topSrc, collisions }, null, 1));
