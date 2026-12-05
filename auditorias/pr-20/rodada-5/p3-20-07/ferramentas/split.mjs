// Separa client/src/game/homeLive.test.ts em dois arquivos sem reescrever nenhum teste:
//   homeLive.test.ts          comportamento da Home (não lê código-fonte nenhum)
//   homeEngineCensus.test.ts  o que lê o código do jogo e do cliente (censo estrutural e contrato com o motor)
// Cada `it` e cada declaração é copiado como texto, com os comentários que vêm antes dele.
import ts from "/home/claude/truco-tche/node_modules/typescript/lib/typescript.js";
import { readFileSync, writeFileSync } from "node:fs";
const [, , inFile, outBehavior, outCensus, listFile] = process.argv;
const src = readFileSync(inFile, "utf8");
const sf = ts.createSourceFile(inFile, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const CENSUS_DESCRIBES = [
  '"o leitor do código do jogo (squash), de que dependem as travas abaixo"',
  '"o jogo lido pela árvore do analisador: as portas que o texto não enxerga"',
  '"o resto do cliente e o que ele serve ao navegador: portas que mexeriam no jogo, no armazenamento ou no histórico"',
];
const CENSUS_TESTS = new Set(readFileSync(listFile, "utf8").split("\n").map(s => s.trim()).filter(Boolean)); // títulos de `it` (texto do literal)
const isCall = (n, name) => ts.isExpressionStatement(n) && ts.isCallExpression(n.expression) && ts.isIdentifier(n.expression.expression) && n.expression.expression.text === name;
const title = n => n.expression.arguments[0].getText(sf);
const body = n => n.expression.arguments[1].body; // bloco da função do describe
const full = n => src.slice(n.getFullStart(), n.getEnd());
const idsIn = n => { const s = new Set(); const v = x => { if (ts.isIdentifier(x)) s.add(x.text); ts.forEachChild(x, v); }; v(n); return s; };
const declNames = st => {
  if (ts.isFunctionDeclaration(st) && st.name) return [st.name.text];
  if (ts.isVariableStatement(st)) return st.declarationList.declarations.flatMap(d => ts.isIdentifier(d.name) ? [d.name.text] : d.name.elements.flatMap(e => ts.isBindingElement(e) && ts.isIdentifier(e.name) ? [e.name.text] : []));
  if (ts.isImportDeclaration(st)) { const c = st.importClause; const r = []; if (c?.name) r.push(c.name.text); const nb = c?.namedBindings; if (nb && ts.isNamedImports(nb)) nb.elements.forEach(e => r.push(e.name.text)); if (nb && ts.isNamespaceImport(nb)) r.push(nb.name.text); return r; }
  if (ts.isTypeAliasDeclaration(st) || ts.isInterfaceDeclaration(st)) return [st.name.text];
  return [];
};
// fecho: dado um conjunto de nós usados e a lista de declarações disponíveis (em ordem), quais declarações são precisas
const closure = (usedNodes, available) => {
  const byName = new Map(); available.forEach(st => declNames(st).forEach(n => byName.set(n, st)));
  const need = new Set(); const queue = [...usedNodes];
  while (queue.length) { const n = queue.pop(); for (const id of idsIn(n)) { const st = byName.get(id); if (st && !need.has(st)) { need.add(st); queue.push(st); } } }
  return available.filter(st => need.has(st));
};
const moved = []; // títulos movidos (para conferir)
// --- percorre: separa o que vai e o que fica, descrevendo a árvore de describes
function splitBlock(statements, path) {
  // devolve { keep: texto do bloco para o arquivo de comportamento, census: lista de { kind, node | describe } }
  const keepParts = []; const censusItems = [];
  for (const st of statements) {
    if (isCall(st, "describe")) {
      const t = title(st);
      if (path.length === 0 && CENSUS_DESCRIBES.includes(t)) { censusItems.push({ kind: "whole", node: st }); moved.push(`describe ${t}`); continue; }
      const inner = splitBlock(body(st).statements, [...path, t]);
      if (inner.census.length) censusItems.push({ kind: "describe", node: st, items: inner.census, locals: body(st).statements.filter(s => !isCall(s, "it") && !isCall(s, "describe") && !isCall(s, "test")) });
      // reconstrói o describe sem os testes movidos
      keepParts.push({ node: st, removed: inner.removedNodes });
      continue;
    }
    if ((isCall(st, "it") || isCall(st, "test")) && CENSUS_TESTS.has(title(st))) { censusItems.push({ kind: "it", node: st }); moved.push(`it ${[...path, title(st)].join(" > ")}`); continue; }
  }
  const removedNodes = statements.filter(st => (isCall(st, "it") || isCall(st, "test")) && CENSUS_TESTS.has(title(st)));
  return { census: censusItems, removedNodes, keepParts };
}
const top = splitBlock(sf.statements, []);
// --- arquivo de comportamento: o original sem os describes de censo e sem os `it` movidos
const cuts = []; // [início, fim) a remover
const collectCuts = items => { for (const it of items) { if (it.kind === "whole" || it.kind === "it") cuts.push([it.node.getFullStart(), it.node.getEnd()]); if (it.kind === "describe") collectCuts(it.items); } };
collectCuts(top.census);
cuts.sort((a, b) => b[0] - a[0]);
let behavior = src;
for (const [a, b] of cuts) behavior = behavior.slice(0, a) + behavior.slice(b);
// --- arquivo de censo
const topDecls = sf.statements.filter(st => !isCall(st, "describe") && !isCall(st, "it") && !ts.isImportDeclaration(st));
const imports = sf.statements.filter(st => ts.isImportDeclaration(st));
const censusNodes = []; const walkItems = items => items.forEach(it => { censusNodes.push(it.node); });
walkItems(top.census);
function renderCensus(items, indent) {
  return items.map(it => {
    if (it.kind === "whole" || it.kind === "it") return full(it.node);
    const usedLocals = closure(it.items.map(x => x.node), it.locals);
    const inner = usedLocals.map(full).join("") + renderCensus(it.items, indent + "  ");
    return `\n\n${indent}describe(${title(it.node)}, () => {${inner}\n${indent}});`;
  }).join("");
}
const censusBody = renderCensus(top.census, "");
const censusParsed = ts.createSourceFile("x.ts", censusBody, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const neededTop = closure([censusParsed], topDecls);
const usedIds = idsIn(censusParsed); neededTop.forEach(st => idsIn(st).forEach(i => usedIds.add(i)));
const importText = imports.map(st => {
  const c = st.importClause; const nb = c?.namedBindings;
  if (nb && ts.isNamedImports(nb)) {
    const keep = nb.elements.filter(e => usedIds.has(e.name.text)).map(e => e.getText(sf));
    if (!keep.length && !(c.name && usedIds.has(c.name.text))) return null;
    return `import ${c.name && usedIds.has(c.name.text) ? c.name.text + (keep.length ? ", " : "") : ""}${keep.length ? `{ ${keep.join(", ")} }` : ""} from ${st.moduleSpecifier.getText(sf)};`;
  }
  if (c?.name && !usedIds.has(c.name.text)) return null;
  return st.getText(sf);
}).filter(Boolean).join("\n");
const header = `/**
 * Censo estrutural do código do jogo e do cliente, e o contrato da Home com o motor.
 *
 * Separado de homeLive.test.ts na rodada 5 (P3-20-07): aqui fica TUDO o que lê código-fonte (client/public/game-runtime.js,
 * os outros arquivos do cliente, o próprio homeLive.ts lido como texto). Estes testes travam o que o jogo é hoje e por isso
 * falham quando o motor muda de propósito (PR #23, por exemplo); quem muda o motor revê estas listas. O comportamento da
 * Home (o que ela mostra, recusa e grava) fica em homeLive.test.ts, que não lê código nenhum e não depende do motor.
 * Os testes foram copiados sem mudança de título nem de corpo, dentro de describes com o mesmo nome; o inventário está em
 * auditorias/pr-20/rodada-5/p3-20-07/.
 */
`;
const census = header + importText + "\n" + neededTop.map(full).join("") + censusBody + "\n";
writeFileSync(outBehavior, behavior);
writeFileSync(outCensus, census);
console.log(moved.join("\n"));
