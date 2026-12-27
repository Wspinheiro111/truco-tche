/**
 * Censo estrutural do código do jogo e do cliente, e o contrato da Home com o motor.
 *
 * Separado de homeLive.test.ts na rodada 5 (P3-20-07): aqui fica TUDO o que lê código-fonte (client/public/game-runtime.js,
 * os outros arquivos do cliente, o próprio homeLive.ts lido como texto). Estes testes travam o que o jogo é hoje e por isso
 * falham quando o motor muda de propósito (PR #23, por exemplo); quem muda o motor revê estas listas. O comportamento da
 * Home (o que ela mostra, recusa e grava) fica em homeLive.test.ts, que não lê código nenhum e não depende do motor.
 * Os testes foram copiados sem mudança de título nem de corpo, dentro de describes com o mesmo nome; o inventário está em
 * auditorias/pr-20/rodada-5/p3-20-07/.
 */
import { readdirSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { Script } from "node:vm";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { TARGET_1V1, TRUCO_POINTS } from "@shared/gameEngine";
import { legacyMarkup } from "./legacyMarkup";
import { parseLastMatch, type Paintable } from "./homeLive";


const runtime = readFileSync(resolve(process.cwd(), "client/public/game-runtime.js"), "utf8");

/**
 * O código do jogo lido como código: comentários (de linha e de bloco) saem, e texto entre aspas, texto de modelo
 * (crase) e expressão regular ficam intactos, mesmo que tragam `//` ou `/*` dentro. O resto perde o espaço em volta
 * de pontuação ("a = 1 ;" vira "a=1;"); entre duas palavras sobra um espaço ("let bet"). Reformatar o jogo não
 * quebra o que os testes leem, mas trocar uma conta ou uma condição quebra.
 */
function squash(source: string, keepText = true): string {
  return tokenize(source, keepText).code;
}

/**
 * O mesmo que `squash`, devolvendo também, em ordem, cada texto e cada expressão regular que ele deixou intactos.
 * Com `keepText` falso, cada um vira `""` no código devolvido: serve para procurar nomes no código sem cair em
 * mensagens como 'endGame stats error'.
 */
function tokenize(source: string, keepText = true): { code: string; literals: string[] } {
  const literals: string[] = [];
  const keep = (text: string): string => {
    literals.push(text);
    return `\u0000${literals.length - 1}\u0000`;
  };
  const n = source.length;
  // O JavaScript acaba um comentário de linha em qualquer um destes quatro (não só no \n).
  const endsLine = (ch: string | undefined): boolean => ch === "\n" || ch === "\r" || ch === "\u2028" || ch === "\u2029";
  const skipString = (from: number): number => {
    let j = from + 1;
    while (j < n && source[j] !== source[from]) j += source[j] === "\\" ? 2 : 1;
    return j + 1;
  };
  const skipRegex = (from: number): number => {
    let j = from + 1;
    let inClass = false;
    while (j < n && (inClass || source[j] !== "/")) {
      if (source[j] === "\\") j++;
      else if (source[j] === "[") inClass = true;
      else if (source[j] === "]") inClass = false;
      j++;
    }
    j++;
    while (j < n && /[a-z]/i.test(source[j])) j++;
    return j;
  };
  // Uma barra abre uma expressão regular depois de operador, de abre-parêntese ou de palavra como `return`; depois de
  // nome, número, texto ou fecha-parêntese ela divide. `x++ / 2` divide (o `++` fecha o operando).
  const startsRegex = (before: string, lastChar: string, beforeLast: string): boolean => {
    if (lastChar === "") return true;
    if ((lastChar === "+" || lastChar === "-") && beforeLast === lastChar) return false;
    if ("(,=:[!&|?{};+-*%<>~^".includes(lastChar)) return true;
    return /(?:^|[^\w$.])(?:return|typeof|case|delete|void|throw|new|else|do|in|of)\s*$/.test(` ${before.slice(-24)}`);
  };
  // Dentro de `${ ... }` de um texto de modelo há código de verdade, com os seus próprios textos, regex e comentários.
  const skipTemplate = (from: number): number => {
    let j = from + 1;
    while (j < n && source[j] !== "`") {
      if (source[j] === "\\") j += 2;
      else if (source[j] === "$" && source[j + 1] === "{") j = skipBraces(j + 1);
      else j++;
    }
    return j + 1;
  };
  const skipBraces = (from: number): number => {
    let depth = 0;
    let j = from;
    let lastChar = "{";
    let beforeLast = "";
    const note = (c: string): void => {
      beforeLast = lastChar;
      lastChar = c;
    };
    while (j < n) {
      const c = source[j];
      const d = source[j + 1];
      if (c === "/" && d === "/") {
        while (j < n && !endsLine(source[j])) j++;
      } else if (c === "/" && d === "*") {
        const end = source.indexOf("*/", j + 2);
        j = end < 0 ? n : end + 2;
      } else if (c === "'" || c === '"') {
        j = skipString(j);
        note("a");
      } else if (c === "`") {
        j = skipTemplate(j);
        note("a");
      } else if (c === "/" && startsRegex(source.slice(Math.max(0, j - 40), j), lastChar, beforeLast)) {
        j = skipRegex(j);
        note("a");
      } else {
        if (c === "{") depth++;
        else if (c === "}" && --depth === 0) return j + 1;
        if (!/\s/.test(c)) note(c);
        j++;
      }
    }
    return j;
  };
  let code = "";
  let last = ""; // o último caractere que não é espaço, para saber se a barra abre uma regex ou divide
  let previous = ""; // o penúltimo
  let i = 0;
  while (i < n) {
    const c = source[i];
    const d = source[i + 1];
    if (c === "/" && d === "/") {
      while (i < n && !endsLine(source[i])) i++;
    } else if (c === "/" && d === "*") {
      const end = source.indexOf("*/", i + 2);
      i = end < 0 ? n : end + 2;
    } else if (c === "'" || c === '"' || c === "`") {
      const end = c === "`" ? skipTemplate(i) : skipString(i);
      code += keep(source.slice(i, end));
      previous = last;
      last = "a";
      i = end;
    } else if (c === "/" && startsRegex(code, last, previous)) {
      const end = skipRegex(i);
      code += keep(source.slice(i, end));
      previous = last;
      last = "a";
      i = end;
    } else {
      code += c;
      if (!/\s/.test(c)) {
        previous = last;
        last = c;
      }
      i++;
    }
  }
  const squashed = code
    .replace(/\s+/g, " ")
    .replace(/ ?([^\w$ \u0000]) ?/g, "$1")
    .trim()
    .replace(/\u0000(\d+)\u0000/g, (_, index) => (keepText ? literals[Number(index)] : '""'));
  return { code: squashed, literals };
}

/** A expressão que começa em `start`: vai até `,` ou `;` no mesmo nível, ou até fechar o parêntese que a contém. */
function expressionAt(code: string, start: number): string {
  let depth = 0;
  let end = start;
  for (; end < code.length; end++) {
    const ch = code[end];
    if ("([{".includes(ch)) depth++;
    else if (")]}".includes(ch)) {
      if (depth === 0) break;
      depth--;
    } else if (depth === 0 && (ch === "," || ch === ";")) break;
  }
  return code.slice(start, end);
}

/** O que o jogo atribui em cada `lhs`, em ordem alfabética (mudar uma função de lugar no arquivo não muda a lista). */
function rightSides(code: string, lhs: RegExp): string[] {
  return [...code.matchAll(lhs)].map(match => expressionAt(code, (match.index ?? 0) + match[0].length)).sort();
}

/** Cada `alvo=` (e não `==`, `===` nem `=>`): um nome solto ("falta"), um campo (".envBet") ou "let bet". */
function writeTo(target: string): RegExp {
  const escaped = target.replaceAll(".", String.raw`\.`);
  const boundary = target.startsWith(".") ? "" : String.raw`(?<![\w$.])`;
  return new RegExp(`${boundary}${escaped}=(?![=>])`, "g");
}

/** O texto da função `name` inteira, da palavra `function` à chave que a fecha (o código já passou por `squash`). */
function functionBody(code: string, name: string): string {
  const start = code.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`função ${name} não encontrada`);
  let depth = 0;
  for (let i = code.indexOf("{", start); i < code.length; i++) {
    if (code[i] === "{") depth++;
    else if (code[i] === "}" && --depth === 0) return code.slice(start, i + 1);
  }
  throw new Error(`função ${name} sem fim`);
}

/**
 * Toda gravação em `TT_G.score`, por qualquer operador (`=`, `+=`, `-=`, `++`...), do campo até o fim da
 * expressão, escrito de qualquer forma (`.hu`, `[winner]`, `['hu']`, `[chaves[0]]`), em ordem alfabética.
 */
function scoreWrites(code: string): string[] {
  const operator = /^(?:(?:\*\*|<<|>>>|>>|&&|\|\||\?\?|[-+*/%&|^])?=(?![=>])|\+\+|--)/;
  const writes: string[] = [];
  for (const match of code.matchAll(/TT_G\.score(?=[.[])/g)) {
    const start = match.index ?? 0;
    let end = start + match[0].length;
    if (code[end] === ".") {
      const name = /^\.[\w$]+/.exec(code.slice(end));
      if (!name) continue;
      end += name[0].length;
    } else {
      let depth = 0; // o campo pode trazer colchetes dentro: `TT_G.score[chaves[0]]`
      for (; end < code.length; end++) {
        if (code[end] === "[") depth++;
        else if (code[end] === "]" && --depth === 0) {
          end++;
          break;
        }
      }
    }
    const member = code.slice(start, end);
    const op = operator.exec(code.slice(end));
    if (op) {
      const rest = op[0].endsWith("=") ? expressionAt(code, end + op[0].length) : "";
      writes.push(member + op[0] + rest);
    }
    const before = code.slice(Math.max(0, start - 2), start);
    if (before === "++" || before === "--") writes.push(before + member); // `++TT_G.score.hu`
  }
  return writes.sort();
}

/** As chaves do primeiro nível de um literal de objeto `{...}` que começa em `open`, com o valor de cada uma. */
function objectEntries(code: string, open: number): Array<[string, string]> {
  const entries: Array<[string, string]> = [];
  let i = open + 1;
  while (i < code.length && code[i] !== "}") {
    const colon = /^([\w$]+)(:|,|(?=\}))/.exec(code.slice(i));
    if (!colon) throw new Error(`literal de objeto ilegível: ${code.slice(i, i + 40)}`);
    const key = colon[1];
    i += colon[0].length;
    if (colon[2] === ":") {
      const value = expressionAt(code, i);
      entries.push([key, value]);
      i += value.length;
      if (code[i] === ",") i++;
    } else {
      entries.push([key, key]); // `{target}`
    }
  }
  return entries;
}

/** O código do jogo, já lido como código (sem comentários, sem espaço sobrando). */
const game = squash(runtime);

/**
 * O código lido pelo analisador do TypeScript (como JavaScript): ele vê o que o texto não vê, como nome escrito com
 * `\u…`, parênteses em volta de um alvo, expressão dentro de texto de modelo, desestruturação e laço.
 */
function parseScript(name: string, source: string, kind: ts.ScriptKind = ts.ScriptKind.JS): ts.SourceFile {
  return ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true, kind);
}

function walk(root: ts.Node, visit: (node: ts.Node) => void): void {
  const go = (node: ts.Node): void => {
    visit(node);
    ts.forEachChild(node, go);
  };
  go(root);
}

/** Tira parênteses e anotações de tipo em volta: `(a.b)`, `a!`, `a as T`. */
function unwrap(node: ts.Node): ts.Node {
  let current = node;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isTypeAssertionExpression(current) ||
    ts.isSatisfiesExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

/**
 * O caminho de um acesso, do jeito que o navegador o lê: `a["b"]`, `a['b']`, `(a).b` e `a.b` são `a.b`; uma
 * chave montada em tempo de execução é `[?]`. `null` quando o começo não é um nome (uma chamada, por exemplo).
 */
function accessPath(node: ts.Node): string | null {
  const current = unwrap(node);
  if (ts.isIdentifier(current)) return current.text;
  if (current.kind === ts.SyntaxKind.ThisKeyword) return "this";
  if (ts.isPropertyAccessExpression(current)) {
    const base = accessPath(current.expression);
    return base === null ? null : `${base}.${current.name.text}`;
  }
  if (ts.isElementAccessExpression(current)) {
    const base = accessPath(current.expression);
    if (base === null) return null;
    const key = unwrap(current.argumentExpression);
    return ts.isStringLiteral(key) || ts.isNoSubstitutionTemplateLiteral(key) ? `${base}.${key.text}` : `${base}[?]`;
  }
  return null;
}

/**
 * Tudo o que o código escreve: atribuição (`=`, `+=`, `||=`...), `++`/`--`, `delete`, laço `for (x of y)` e
 * desestruturação (aninhada, com valor padrão ou com `...`). `path` é o alvo (`TT_G.score.hu`); `via` diz como.
 */
function writeTargets(root: ts.Node): Array<{ path: string | null; via: string }> {
  const found: Array<{ path: string | null; via: string }> = [];
  const seen = new Set<ts.Node>(); // `[a = 1] = x` tem duas atribuições sobre o mesmo alvo: conta uma vez
  const target = (node: ts.Node, via: string): void => {
    const current = unwrap(node);
    if (ts.isArrayLiteralExpression(current)) {
      current.elements.forEach(item => target(item, via));
    } else if (ts.isObjectLiteralExpression(current)) {
      for (const property of current.properties) {
        if (ts.isPropertyAssignment(property)) target(property.initializer, via);
        else if (ts.isShorthandPropertyAssignment(property)) target(property.name, via);
        else if (ts.isSpreadAssignment(property)) target(property.expression, via);
      }
    } else if (ts.isSpreadElement(current)) {
      target(current.expression, via);
    } else if (ts.isBinaryExpression(current) && current.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      target(current.left, via); // valor padrão: `[a = 1] = ...`
    } else if (!seen.has(current)) {
      seen.add(current);
      found.push({ path: accessPath(current), via });
    }
  };
  walk(root, node => {
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
    ) {
      target(node.left, "assign");
    } else if (
      (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
      (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)
    ) {
      target(node.operand, "update");
    } else if (ts.isDeleteExpression(node)) {
      target(node.expression, "delete");
    } else if ((ts.isForOfStatement(node) || ts.isForInStatement(node)) && !ts.isVariableDeclarationList(node.initializer)) {
      target(node.initializer, "for");
    }
  });
  return found;
}

/**
 * Onde cada nome aparece, pelo tipo do que o cerca (o `TT_G` de `TT_G && x` é `BinaryExpression`; o de `TT_G.score` é
 * `.prop`, objeto de um acesso).
 */
function contextsOf(root: ts.SourceFile, names: readonly string[]): Record<string, Record<string, number>> {
  const table: Record<string, Record<string, number>> = {};
  walk(root, node => {
    if (!ts.isIdentifier(node) || !names.includes(node.text)) return;
    const parent = node.parent;
    let label: string = ts.SyntaxKind[parent.kind];
    if (ts.isPropertyAccessExpression(parent) && parent.expression === node) label = ".prop";
    else if (ts.isPropertyAccessExpression(parent) && parent.name === node) label = "nome de propriedade";
    else if (ts.isElementAccessExpression(parent) && parent.expression === node) label = "[chave]";
    else if (ts.isCallExpression(parent) && parent.expression === node) label = "chamada";
    else if (ts.isCallExpression(parent)) label = `argumento de ${parent.expression.getText(root)}`;
    const row = (table[node.text] ??= {});
    row[label] = (row[label] ?? 0) + 1;
  });
  return table;
}

/** O jogo, lido pelo analisador. */
const engine = parseScript("game-runtime.js", runtime);

/**
 * Um nome usado como valor (`G`, `G.x`, `{G}`): não o nome de uma propriedade (`a.G`, `{G: 1}`, `{G: x} = ...`), não o nome que se
 * declara (`function G`, `const G`, parâmetro `G`) e não um rótulo (`break G`).
 */
function isNameReference(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return false;
  if ((ts.isPropertyAssignment(parent) || ts.isMethodDeclaration(parent)) && parent.name === node) return false;
  if (ts.isBindingElement(parent) && parent.propertyName === node) return false;
  if ((ts.isFunctionDeclaration(parent) || ts.isFunctionExpression(parent) || ts.isVariableDeclaration(parent) || ts.isParameter(parent)) && parent.name === node) return false;
  if (ts.isBreakOrContinueStatement(parent) || ts.isLabeledStatement(parent)) return false;
  return true;
}

/**
 * A conta antiga (rodada 4), mantida só para os controles: junta todas as declarações do arquivo num conjunto e lista os nomes usados
 * que não estão nele. Ela não olha o escopo, então um `const G` dentro de uma função esconde um `G` solto em outra.
 */
function flatFreeNames(root: ts.SourceFile): string[] {
  const bindingNames = (name: ts.BindingName): string[] =>
    ts.isIdentifier(name) ? [name.text] : name.elements.flatMap(item => (ts.isOmittedExpression(item) ? [] : bindingNames(item.name)));
  const declared = new Set<string>();
  walk(root, node => {
    if ((ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isClassLike(node)) && node.name) declared.add(node.name.text);
    if (ts.isVariableDeclaration(node) || ts.isParameter(node)) bindingNames(node.name).forEach(name => declared.add(name));
  });
  const undeclared = new Set<string>();
  walk(root, node => {
    if (ts.isIdentifier(node) && isNameReference(node) && !declared.has(node.text)) undeclared.add(node.text);
  });
  return [...undeclared].sort();
}

/**
 * O código lido pelo verificador do TypeScript, que resolve cada nome pelo escopo, como o navegador: função, bloco (`let`/`const`),
 * `catch`, parâmetro, nome de função dentro dela mesma, `var` e `function` içados. Sem biblioteca padrão (`noLib`): `Array`,
 * `document` e `setTimeout` não resolvem para nada e por isso contam como nomes de fora do arquivo.
 */
function checkedScript(name: string, source: string): { file: ts.SourceFile; checker: ts.TypeChecker } {
  const file = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const options: ts.CompilerOptions = { allowJs: true, noLib: true, noResolve: true, types: [], target: ts.ScriptTarget.Latest };
  const host = ts.createCompilerHost(options);
  host.getSourceFile = fileName => (fileName === name ? file : undefined);
  host.fileExists = fileName => fileName === name;
  host.readFile = () => undefined;
  const checker = ts.createProgram({ rootNames: [name], options, host }).getTypeChecker();
  return { file, checker };
}

/** O que um nome usado resolve, pelo escopo: a declaração que o navegador acharia, ou nenhuma (nome de fora do arquivo ou erro). */
function declarationsOf(checker: ts.TypeChecker, node: ts.Identifier): readonly ts.Declaration[] {
  const symbol =
    ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node
      ? checker.getShorthandAssignmentValueSymbol(node.parent) // `{G}` lê a variável `G`, não a propriedade
      : checker.getSymbolAtLocation(node);
  if (node.text === "arguments" && symbol) return [node]; // `arguments` existe em toda função comum, sem declaração escrita
  // `undefined` resolve para um símbolo sem declaração: conta como de fora, como antes. Em JavaScript o verificador também toma
  // `window.algo = ...` por "declaração" de `window`; para o navegador só declaram as formas abaixo.
  return (symbol?.declarations ?? []).filter(
    declaration =>
      ts.isVariableDeclaration(declaration) ||
      ts.isParameter(declaration) ||
      ts.isBindingElement(declaration) ||
      ts.isFunctionDeclaration(declaration) ||
      ts.isFunctionExpression(declaration) ||
      ts.isClassDeclaration(declaration) ||
      ts.isClassExpression(declaration),
  );
}

/** A função declarada mais perto de um nó (`saveGameState`), ou `(topo)`. */
function enclosingFunction(node: ts.Node): string {
  for (let up = node.parent; up; up = up.parent) if (ts.isFunctionDeclaration(up) && up.name) return up.name.text;
  return "(topo)";
}

/** Nomes usados sem declaração visível de onde são usados, cada um com as funções em que aparece assim. */
function freeNames(name: string, source: string): Map<string, string[]> {
  const { file, checker } = checkedScript(name, source);
  const free = new Map<string, Set<string>>();
  walk(file, node => {
    if (!ts.isIdentifier(node) || !isNameReference(node) || declarationsOf(checker, node).length > 0) return;
    if (!free.has(node.text)) free.set(node.text, new Set());
    free.get(node.text)?.add(enclosingFunction(node));
  });
  return new Map([...free].map(([key, where]) => [key, [...where].sort()]));
}

/**
 * Gravações num nome solto que, pelo escopo, caem numa `function` declarada (`função: nome`): `f = ...`, `f += ...`, `f++`,
 * `[f] = ...`, `({f} = ...)`, `[f = 1] = ...` e `for (f of ...)`. Para o navegador, a função passa a ser o valor gravado.
 */
function functionReassignments(name: string, source: string): string[] {
  const { file, checker } = checkedScript(name, source);
  const targets = new Set<ts.Identifier>();
  const collect = (node: ts.Node): void => {
    const current = unwrap(node);
    if (ts.isIdentifier(current)) targets.add(current);
    else if (ts.isArrayLiteralExpression(current)) current.elements.forEach(collect);
    else if (ts.isObjectLiteralExpression(current)) {
      for (const property of current.properties) {
        if (ts.isPropertyAssignment(property)) collect(property.initializer);
        else if (ts.isShorthandPropertyAssignment(property)) collect(property.name);
        else if (ts.isSpreadAssignment(property)) collect(property.expression);
      }
    } else if (ts.isSpreadElement(current)) collect(current.expression);
    else if (ts.isBinaryExpression(current) && current.operatorToken.kind === ts.SyntaxKind.EqualsToken) collect(current.left);
  };
  walk(file, node => {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) collect(node.left);
    const step = (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) && (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken);
    if (step) collect(node.operand);
    if ((ts.isForOfStatement(node) || ts.isForInStatement(node)) && !ts.isVariableDeclarationList(node.initializer)) collect(node.initializer);
  });
  return [...targets]
    .filter(target => declarationsOf(checker, target).some(declaration => ts.isFunctionDeclaration(declaration)))
    .map(target => `${enclosingFunction(target)}: ${target.text}`)
    .sort();
}

function node(text = ""): Paintable & { attrs: Record<string, string> } {
  const attrs: Record<string, string> = {};
  return {
    textContent: text,
    hidden: true,
    style: { width: "" },
    attrs,
    setAttribute(name: string, value: string) {
      attrs[name] = value;
    },
  };
}

const NOON = new Date(2026, 10, 20, 12, 0, 0).getTime();

describe("o leitor do código do jogo (squash), de que dependem as travas abaixo", () => {
  it("tira os comentários, de linha e de bloco, e o que parecia código dentro deles", () => {
    expect(squash("a = 1; // b = 2;\nc = 3;")).toBe("a=1;c=3;");
    expect(squash("a = 1; /* b = 2;\n c = 3; */ d = 4;")).toBe("a=1;d=4;");
    expect(squash("// TT_G.score.hu += 9;\nx = 1;")).toBe("x=1;");
    expect(scoreWrites(squash("/* TT_G.score.hu += 9; */ x = 1;"))).toEqual([]);
  });

  it("não confunde `//` ou `/*` dentro de texto, de modelo ou de regex com comentário (o que vem depois continua valendo)", () => {
    const write = "TT_G.score.hu+=9;";
    for (const [name, source] of [
      ["texto com /* e */", "const q9='/*';TT_G.score.hu+=9;const r9='*/';"],
      ["texto com //", "const u='http://x';TT_G.score.hu+=9;"],
      ["texto de aspas duplas com /*", 'const q9="/*";TT_G.score.hu+=9;const r9="*/";'],
      ["regex com barras escapadas", "const r9=/\\//g;TT_G.score.hu+=9;"],
      ["regex com aspas", "const r9=/[&<>\"']/g;TT_G.score.hu+=9;"],
      ["regex com colchetes e barra", "const r9=/[/]/;TT_G.score.hu+=9;"],
      ["texto de modelo com // e /*", "const t=`a//${x}/*`;TT_G.score.hu+=9;const r9='*/';"],
      ["regex dentro de ${ } de um texto de modelo", "const t=`${s.replace(/[&<>\"']/g,'')}`;TT_G.score.hu+=9;"],
      ["texto de modelo dentro de ${ }", "const t=`a${`b${c}`}d`;TT_G.score.hu+=9;"],
      ["aspa solta num comentário", "const a=1; // it's here\nTT_G.score.hu+=9;"],
      ["regex depois de return", "function f(){return /'/.test(x);}TT_G.score.hu+=9;"],
    ] as const) {
      expect(scoreWrites(squash(source)), name).toEqual(["TT_G.score.hu+=9"]);
      expect(squash(source), name).toContain(write);
    }
  });

  it("divisão não abre regex, e o texto dentro de aspas fica como está", () => {
    expect(squash("x = a / b; y = c / d; // c")).toBe("x=a/b;y=c/d;");
    expect(squash("x = a++ / 2; y = b-- / 3;")).toBe("x=a++/2;y=b--/3;");
    expect(squash("x = (a + b) / 2; y = arr[0] / 4;")).toBe("x=(a+b)/2;y=arr[0]/4;");
    expect(squash("x = 'a  +  b //  c';")).toBe("x='a  +  b //  c';");
    expect(squash("let   bet  =  3 ;")).toBe("let bet=3;");
  });

  it("enxerga a gravação do placar escrita de qualquer forma, e não confunde leitura com gravação", () => {
    expect(scoreWrites(squash("TT_G.score[['hu'][0]]+=9;"))).toEqual(["TT_G.score[['hu'][0]]+=9"]);
    expect(scoreWrites(squash("TT_G.score [ keys[i] ] -= 2 ;"))).toEqual(["TT_G.score[keys[i]]-=2"]);
    expect(scoreWrites(squash("TT_G.score.hu++; ++TT_G.score.ai; TT_G.score.ai--;"))).toEqual([
      "++TT_G.score.ai",
      "TT_G.score.ai--",
      "TT_G.score.hu++",
    ]);
    expect(scoreWrites(squash("TT_G.score['hu'] = 1; TT_G.score.ai **= 2; TT_G.score.hu ||= 3; TT_G.score.ai ??= 4;"))).toEqual([
      "TT_G.score.ai**=2",
      "TT_G.score.ai??=4",
      "TT_G.score.hu||=3",
      "TT_G.score['hu']=1",
    ]);
    // Ler, comparar e passar adiante não gravam.
    expect(
      scoreWrites(squash("a = TT_G.score.hu == 3; b = TT_G.score.hu === 3; c = TT_G.score.hu >= 2; d = TT_G.score.ai <= 1; e = TT_G.score.ai != 0; f(TT_G.score.hu, TT_G.score.ai);")),
    ).toEqual([]);
  });

  it("o comentário de linha acaba em qualquer quebra de linha do JavaScript (\\n, \\r, U+2028, U+2029), não só no \\n", () => {
    for (const end of ["\n", "\r", "\r\n", "\u2028", "\u2029"]) {
      const after = `// não é código${end}TT_G.score.hu+=9;`;
      expect(scoreWrites(squash(`const a=1; ${after}`)), JSON.stringify(end)).toEqual(["TT_G.score.hu+=9"]);
      // O mesmo dentro de `${ }` de um texto de modelo.
      expect(scoreWrites(squash("const t=`a${x " + after.replace("TT_G.score.hu+=9;", "}b`;TT_G.score.hu+=9;"))), JSON.stringify(end)).toEqual([
        "TT_G.score.hu+=9",
      ]);
    }
    // O jogo, aliás, não usa nenhuma dessas quebras além do \n.
    expect(/[\r\u2028\u2029]/.test(runtime)).toBe(false);
  });

  it("o analisador acha o alvo de uma gravação escrita de qualquer forma (nome com \\u, parênteses, colchetes, desestruturação, laço, texto de modelo)", () => {
    const targets = (code: string): string[] =>
      writeTargets(parseScript("x.js", code))
        .map(item => `${item.path}:${item.via}`)
        .sort();
    for (const [name, code, expected] of [
      ["nome do jogo com \\u", String.raw`TT_G.score.hu+=9;`, ["TT_G.score.hu:assign"]],
      ["nome do campo com \\u", String.raw`TT_G.score.hu+=9;`, ["TT_G.score.hu:assign"]],
      ["nome do jogo com \\u{...}", String.raw`TT\u{5f}G.score.hu+=9;`, ["TT_G.score.hu:assign"]],
      ["alvo entre parênteses", "(TT_G.score.ai)+=9;", ["TT_G.score.ai:assign"]],
      ["colchetes com texto", "TT_G['score'][\"hu\"]++;", ["TT_G.score.hu:update"]],
      ["colchetes com chave montada", "TT_G.score[k]-=1;", ["TT_G.score[?]:assign"]],
      ["++ antes", "++TT_G.score.hu;", ["TT_G.score.hu:update"]],
      ["delete", "delete TT_G.score.hu;", ["TT_G.score.hu:delete"]],
      ["desestruturação de array", "[TT_G.score.hu]=[1];", ["TT_G.score.hu:assign"]],
      ["desestruturação de array aninhada", "[[TT_G.score.hu]]=[[1]];", ["TT_G.score.hu:assign"]],
      ["desestruturação de objeto aninhada", "({a:{b:TT_G.score.hu}}={a:{b:1}});", ["TT_G.score.hu:assign"]],
      ["desestruturação com valor padrão", "[TT_G.score.hu=5]=[];", ["TT_G.score.hu:assign"]],
      ["desestruturação com ...", "[...TT_G.score.list]=[1];", ["TT_G.score.list:assign"]],
      ["laço for-of", "for(TT_G.score.hu of [1]){}", ["TT_G.score.hu:for"]],
      ["laço for-of com desestruturação", "for([TT_G.score.hu] of [[1]]){}", ["TT_G.score.hu:for"]],
      ["laço for-in", "for(TT_G.score.hu in {a:1}){}", ["TT_G.score.hu:for"]],
      ["dentro de ${ } com espaços", "x=`a${ TT_G.score.hu += 9 }b`;", ["TT_G.score.hu:assign", "x:assign"]],
      ["meta com operador composto", "TT_G.target%=9;", ["TT_G.target:assign"]],
      ["tabela de pontos", "TT_TP[4]=9;", ["TT_TP[?]:assign"]],
      ["leitura, comparação e passagem não gravam", "a=TT_G.score.hu==3;f(TT_G.score.hu);if(TT_G.score.ai>=2){}", ["a:assign"]],
    ] as const) {
      expect(targets(code), name).toEqual(expected);
    }
    // Um alvo que começa numa chamada não tem caminho (e fica de fora das listas por prefixo).
    expect(writeTargets(parseScript("x.js", "f().score.hu+=1;")).map(item => item.path)).toEqual([null]);
  });

  it("concorda com o analisador do TypeScript sobre onde estão os textos e as expressões regulares do jogo", () => {
    const tree = engine;
    const expected: string[] = [];
    const visit = (node: ts.Node): void => {
      if (
        ts.isStringLiteral(node) ||
        ts.isNoSubstitutionTemplateLiteral(node) ||
        ts.isRegularExpressionLiteral(node) ||
        ts.isTemplateExpression(node)
      ) {
        expected.push(node.getText(tree));
        if (ts.isTemplateExpression(node)) return; // o que há dentro de ${ } já está no texto de modelo
      }
      ts.forEachChild(node, visit);
    };
    visit(tree);
    const { literals } = tokenize(runtime);
    expect(expected.length).toBeGreaterThan(4000);
    expect(literals).toEqual(expected);
  });
});

describe("nível e XP", () => {
  it("o jogo continua usando a conta de nível que este módulo espelha", () => {
    expect(game).toContain(squash("function lvlOf(xp){let l=1;while(300*l*l<=xp)l++;return l;}"));
  });

  it("o jogo continua escrevendo e guardando do jeito que este módulo lê", () => {
    // Quem entrou: o jogo liga o cartão com display "block".
    expect(game).toContain(squash("ctaLog.style.display = 'block'"));
    // Vitórias na tela: número seguido de "v".
    expect(game).toContain(squash("textContent=TT_P.wins+'v'"));
    // Perfil e histórico do aparelho.
    expect(game).toContain(squash("localStorage.getItem('truco_P5')"));
    expect(game).toContain(squash("localStorage.setItem('truco_P5'"));
    expect(game).toContain(squash("localStorage.setItem('truco_hist'"));
    // Formato de cada partida guardada: "12×8" e 'win' | 'lose'.
    expect(game).toContain(squash("score:TT_G.score.hu+'×'+TT_G.score.ai,result:winner==='hu'?'win':'lose'"));
  });
});

describe("perfil guardado no aparelho", () => {

  it("o jogo continua contando partidas, vitórias e sequência do jeito que estas regras supõem", () => {
    expect(game).toContain(squash("TT_P.games++;"));
    expect(game).toContain(squash("if(hw){TT_P.wins++;TT_P.streak++;TT_P.bestStreak=Math.max(TT_P.bestStreak||0,TT_P.streak);}"));
    expect(game).toContain(squash("else{TT_P.losses++;TT_P.streak=0;}"));
    // Nenhum outro lugar mexe nesses contadores, por qualquer forma de escrever (colchetes, desestruturação, laço...),
    // e ninguém guarda o perfil sob outro nome (`const p = TT_P; p.wins = 99`).
    const profileWrites = writeTargets(engine)
      .filter(item => item.path !== null && /^TT_P(?:\.(?:games|wins|losses|streak)|\[\?\])?$/.test(item.path))
      .map(item => `${item.path}:${item.via}`)
      .sort();
    expect(profileWrites).toEqual(["TT_P.games:update", "TT_P.losses:update", "TT_P.streak:assign", "TT_P.streak:update", "TT_P.wins:update", "TT_P:assign"]);
    const { ".prop": profileFields, ...profileBare } = contextsOf(engine, ["TT_P"]).TT_P;
    expect(profileFields).toBeGreaterThan(0);
    expect(profileBare).toEqual({ BinaryExpression: 1, SpreadAssignment: 1, VariableDeclaration: 1, "argumento de JSON.stringify": 2 });
    // Perfil gravado inteiro e lido por cima do inicial: campo que falta vale o do perfil inicial.
    expect(game).toContain(squash("TT_P={...DEFAULT_P,...JSON.parse(s)}"));
    expect(game).toContain(squash("const DEFAULT_P = {name:'Peão',wins:0,losses:0,games:0,xp:0,coins:0"));
  });
});

describe("última partida", () => {
  const ok = { ts: NOON, charName: "Gauchão", charAv: "🤠", score: "12×8", result: "win" };

  it("aceita toda partida que o jogo grava: meta de 18 (ou de 12 e 15, das partidas antigas), com ou sem passar da meta", () => {
    const entry = (score: string, result: string) => JSON.stringify([{ ...ok, score, result }]);
    expect(TARGET_1V1).toBe(18);
    for (const [score, result] of [
      ["12×0", "win"],
      ["12×11", "win"],
      ["14×10", "win"],
      ["15×13", "win"],
      ["15×0", "win"],
      ["0×12", "lose"],
      ["11×12", "lose"],
      ["10×14", "lose"],
      ["13×15", "lose"],
      ["0×15", "lose"],
      ["18×0", "win"],
      ["18×17", "win"],
      ["23×17", "win"],
      ["17×18", "lose"],
      ["0×18", "lose"],
    ] as const) {
      expect(parseLastMatch(entry(score, result)), `${score} ${result}`).not.toBeNull();
    }
    // O jogo só fecha quando alguém chega à meta e o recuo (correr da mão) nunca passa dela.
    expect(game).not.toContain("const target=TARGET_1v1;");
    expect(game).toContain("TT_G.score.ai=Math.min(TT_G.target,TT_G.score.ai+pts);");
    expect(game).toContain("if(TT_G.score[hw]>=TT_G.target){endGame(hw);return;}");
    expect(game).toContain("if(TT_G.score.hu>=TT_G.target){endGame('hu');return;}");
    expect(game).toContain("if(TT_G.score.ai>=TT_G.target){endGame('ai');return;}");
  });

  describe("placar que o jogo não consegue produzir (parecer da rodada 2: 16×15 e 99×98)", () => {
    /** As listas do jogo vêm em ordem alfabética: mudar uma função de lugar no arquivo não pode quebrar o teste. */
    const sorted = (list: string[]): string[] => [...list].sort();

    it("alarme de mudança: o texto do jogo em que o modelo do placar se apoia (onde se soma, quanto cada jogada soma, a meta)", () => {
      // ALARME, NÃO PROVA. Estes testes leem o texto do jogo (sem comentários e sem espaços sobrando) e travam o
      // texto em que a conta se apoia. Se o jogo mudar, eles quebram de propósito, para alguém rever a constante
      // MAX_AWARD de homeLive.ts e esta lista. Quem quiser esconder uma gravação de propósito (nome montado em
      // dado, código buscado em tempo de execução, módulo de fora do repositório) passa por eles; o que o código
      // do jogo faz de fato é o que o "modelo de todas as partidas" acima e a leitura pela árvore, abaixo, olham.
      const code = game;

      // 1) Toda gravação em TT_G.score, por qualquer operador ou forma de escrever o campo. Uma décima (um
      //    bônus, por exemplo) exige rever MAX_AWARD.
      expect(scoreWrites(code)).toEqual(
        sorted([
          "TT_G.score.hu+=pts", // aceitou-se o recuo de um truco (rede antiga)
          "TT_G.score[winner]+=TT_G.envBet", // envido aceito
          "TT_G.score[winner]+=pts", // envido recusado
          "TT_G.score[hw]+=pts", // ganhou a mão
          "TT_G.score.ai=Math.min(TT_G.target,TT_G.score.ai+pts)", // correr da mão: o maior entre o último Truco aceito e a chance de Envido (nunca passa da meta)
          "TT_G.score[winner]+=pts", // truco recusado
          "TT_G.score[winner]+=TT_G.flBet", // flor aceita
          "TT_G.score[winner]+=pts", // flor recusada
          "TT_G.score.hu+=pts", // IA recusou o truco
        ]),
      );
      // Nada guarda o placar sob outro nome (um apelido que gravasse sem passar por aqui): fora as cópias
      // `{...TT_G.score}` do replay, todo uso do objeto lê um jogador.
      expect(code.replaceAll("...TT_G.score", "").match(/TT_G\.score(?![.[])/g)).toBeNull();

      // 2) Quanto vale cada ponto somado. Truco: a tabela do jogo (a do servidor) e a leitura dela.
      const truco = Object.values(TRUCO_POINTS);
      expect(truco).toEqual([1, 2, 3, 4]);
      expect(code).toContain("const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;");
      expect(code.split("const pts=TT_G.truLvl===2?1:TT_TP[TT_G.truLvl-1];TT_G.score.hu+=pts;")).toHaveLength(3);
      expect(code).toContain("const winner=TT_G.truChal,pts=TT_G.truLvl===2?1:TT_TP[TT_G.truLvl-1];TT_G.score[winner]+=pts;");
      expect(code).toContain("const winner=TT_G.envChal,pts=envRefusePts();TT_G.score[winner]+=pts;");
      expect(code).toContain("const winner=TT_G.florChal,pts=florRefusePts();TT_G.score[winner]+=pts;");
      // A tabela do jogo é a do servidor, e a meta de 18 também.
      const bridge = squash(readFileSync(resolve(process.cwd(), "client/src/game/GameApp.tsx"), "utf8"));
      expect(bridge).toContain("TARGET_1v1:TARGET_1V1,");
      expect(bridge).toContain("TT_TP:TRUCO_POINTS,");
      expect(TARGET_1V1).toBe(18);

      // 3) Envido aceito: o que se soma é TT_G.envBet, e só estes lugares o escrevem.
      expect(rightSides(code, writeTo(".envBet"))).toEqual(
        sorted(["bet", "bet", "newBet", "newBet", "newBet", "cpuEnvidoBet(TT_G.envChain)", "cpuFaltaEnvidoValue()"]),
      ); // a última: Falta Envido aceito vale o que falta ao placar mais alto para a meta (Will, 13/12). A correção da
      // Falta pendente de um jogo salvo pela versão anterior (P2-055-01) saiu no PR #62: nenhuma gravação no meio de um
      // pedido de Envido é retomada, e a gravação antiga ({G, ts}) é descartada.
      expect(code).toContain("const{action:act,bet}=data;TT_G.envChain.push(act);TT_G.envBet=bet;"); // rede antiga: valor de fora
      // `let bet` aparece numa conta só: a abertura do envido pela IA (2 ou 3). A flor sai de cpuFlorBet.
      expect(rightSides(code, writeTo("let bet"))).toEqual(["action==='real_envido'?3:2"]);
      // Ninguém soma nem diminui a aposta aos poucos (`+=`, `++`): ela só é trocada pelo valor novo.
      expect(code).not.toMatch(/\.(?:envBet|flBet)(?:\+\+|--|[-+*/%&|^]=)/);
      // Todo valor aceito de envido sai de cpuEnvidoBet (regras da casa), nunca de uma soma.
      expect(rightSides(code, writeTo("newBet"))).toEqual(Array(3).fill("cpuEnvidoBet(TT_G.envChain)"));
      // Quem sobe, e de onde (regras da casa, mesma ordem do jogo online): envido → envido-envido → real envido →
      // falta envido, nunca dois cantos seguidos do mesmo lado. A IA sobe de Envido (ou Envido-Envido) para Real
      // Envido e de Real Envido para Falta Envido; o valor sai sempre de cpuEnvidoBet.
      expect(code).toMatch(
        /if\(TT_G\.lastEnvChal==='hu'&&\(last==='envido'\|\|last==='envido2'\)&&[^{]*\)\{TT_G\.envChain\.push\('real_envido'\);const newBet=cpuEnvidoBet\(TT_G\.envChain\);TT_G\.envBet=newBet;/,
      );
      expect(code).toMatch(
        /if\(TT_G\.lastEnvChal==='hu'&&last==='real_envido'&&[^{]*\)\{TT_G\.envChain\.push\('falta_envido'\);TT_G\.envBet=cpuEnvidoBet\(TT_G\.envChain\);/,
      );
      // PR #23 (rodada 3, P2-23-12): humanEnvido e humanCounter validam onde o Envido é oferecido antes de qualquer
      // efeito; o canto em si segue a ordem das regras da casa (cpuNextEnvido).
      expect(code).toContain(
        "function humanEnvido(action){if(!canHumanEnvido()||!cpuNextEnvido(TT_G.envChain).includes(action))return;",
      ); // regra da casa (flor obrigatória): quem tem flor canta a flor, não o envido
      // P2-028-R6-01: botão, atalho E, painel e canto usam a mesma regra, inclusive a própria flor.
      expect(functionBody(code, "canHumanEnvido")).toBe(
        "function canHumanEnvido(){const canSing=(TT_G.phase==='playing'&&TT_G.turn==='hu')||trucoAnswerOpen();" +
          "return!!canSing&&!stepPending()&&TT_G.rw.length===0&&!TT_G.pfirst.hu&&!TT_G.envRes&&!TT_G.hFlor.hu" +
          "&&TT_G.florChal===null&&TT_G.lastEnvChal!=='hu'&&cpuNextEnvido(TT_G.envChain).length>0;}",
      );
      expect(code).toContain(
        "function humanCounter(action){if(TT_G.phase!=='envido_neg'||TT_G.turn!=='hu'||TT_G.lastEnvChal!=='ai'||TT_G.envRes||TT_G._envResolving||stepPending())return;if(!cpuNextEnvido(TT_G.envChain).includes(action))return;",
      );
      expect(functionBody(code, "cpuNextEnvido")).toBe(
        "function cpuNextEnvido(chain){const last=chain[chain.length-1];if(!last)return['envido','real_envido','falta_envido'];" +
          "if(last==='envido')return['envido2','real_envido','falta_envido'];if(last==='envido2')return['real_envido','falta_envido'];" +
          "if(last==='real_envido')return['falta_envido'];return[];}",
      );
      // Falta Envido (Will, 13/12): vale "meta menos o maior placar", numa função só (cpuFaltaEnvidoValue), nunca
      // menos de 1 nem mais que a meta. O Resto da Contra-Flor segue valendo a partida.
      expect(code).not.toMatch(/\bmaxSc\b/);
      expect(code).not.toMatch(/(?<![\w$.])(?:falta|resto)=/);
      // O que a meta é: o deal() a lê da opção, a abertura a fixa em 18, e ninguém mais a escreve.
      expect(code).not.toContain("const target=TARGET_1v1;");
      expect(code).toContain("char:ch,target:TARGET_1v1,");
      expect(code).toContain("Object.assign(TT_G,{pHand:ph,");
      expect(rightSides(code, writeTo("TT_G.target"))).toEqual([]);
      // Recusas do envido (1 a 5) e da flor (3 a 6): o texto inteiro das contas. No envido, quem recusa perde o que
      // já estava aceito antes do último aumento (regras da casa).
      expect(functionBody(code, "cpuFaltaEnvidoValue")).toBe(
        "function cpuFaltaEnvidoValue(){return Math.max(1,TT_G.target-Math.max(TT_G.score.hu,TT_G.score.ai));}",
      );
      expect(functionBody(code, "cpuEnvidoBet")).toBe(
        "function cpuEnvidoBet(chain){if(chain.includes('falta_envido'))return cpuFaltaEnvidoValue();" +
          "const envidos=chain.filter(a=>a==='envido'||a==='envido2'||a==='envido_envido').length;" +
          "if(chain.includes('real_envido'))return envidos>0?5:3;return envidos*2;}",
      );
      expect(functionBody(code, "envRefusePts")).toBe(
        "function envRefusePts(){const chain=TT_G.envChain;if(!chain||!chain.length)return 1;" +
          "return Math.max(1,cpuEnvidoBet(chain.slice(0,-1)));}",
      );
      // Regra da casa de 06/12 (flor do jogo real): quem recusa perde o valor antes do último aumento (a flor 3, a
      // Contra-Flor 6), como getFlorRefusalPoints do motor online; o Resto direto depois da flor recusado vale 3.
      expect(functionBody(code, "florRefusePts")).toBe(
        "function florRefusePts(){const chain=TT_G.florChain||[];if(chain.length<=1)return 3;" +
          "return cpuFlorBet(chain.slice(0,-1));}",
      );

      // 4) Flor aceita: 3, Contra-Flor 6, Contra-Flor e o Resto (o que falta ao vencedor). Só estes lugares escrevem
      // TT_G.flBet, e o valor sai de cpuFlorBet, na ordem flor → contra flor → contra flor e o resto.
      expect(rightSides(code, writeTo(".flBet"))).toEqual(
        sorted(["cpuFlorBet(TT_G.florChain)", "cpuFlorBet(TT_G.florChain)", "cpuFlorBet(TT_G.florChain)", "Math.max(0,TT_G.target-TT_G.score[winner])"]),
      );
      expect(functionBody(code, "cpuFlorBet")).toBe(
        "function cpuFlorBet(chain){const last=chain[chain.length-1];" +
          "return last==='contra_flor_resto'?-1:last==='contra_flor'?6:last==='flor'?3:0;}",
      );
      // Regra da casa de 06/12 (flor do jogo real): à flor responde-se com Contra-Flor ou com a Contra-Flor e o Resto direto.
      expect(functionBody(code, "cpuNextFlor")).toBe(
        "function cpuNextFlor(chain){if(!chain.length)return['flor'];if(chain.length===1&&chain[0]==='flor')return['contra_flor','contra_flor_resto'];" +
          "if(chain.length===2&&chain[1]==='contra_flor')return['contra_flor_resto'];return[];}",
      );
    });

    it("alarme de mudança: formas de mexer no placar fora das gravações listadas (colchetes, apelido, desestruturação, nova mão com placar)", () => {
      // ALARME, NÃO PROVA. Procura, no texto, as portas por onde o placar poderia mudar sem passar pelas gravações
      // listadas acima. Como o outro, trava o texto, e quem mudar o jogo precisa rever MAX_AWARD e estas listas. As
      // portas que o texto não enxerga (nome montado, referência passada a outra função) ficam com a leitura pela
      // árvore do analisador, no bloco seguinte.
      const noText = squash(runtime, false);

      // Ninguém chega a "score" por um nome montado, e ninguém executa texto como código.
      expect(game.match(/TT_G\[/g)).toBeNull();
      expect(noText.match(/(?<![\w$.])(?:eval|Function)\(|\bwith\(/g)).toBeNull();

      // O jogo inteiro (TT_G sem ponto) só aparece nestas formas, e nesta quantidade. Qualquer apelido
      // (`const g = TT_G`), desestruturação (`const {score} = TT_G`) ou passagem a outra função cai fora da lista.
      const known: Array<[string, number]> = [
        ["TT_G={char:ch,target:TARGET_1v1,score:{ai:0,hu:0},phase:'playing',", 1], // a partida abre com 0×0 e meta 12
        ["let TT_G={};", 1],
        ["Object.assign(TT_G,", 2], // nova mão e quem assiste (abaixo); a retomada da partida salva não usa mais Object.assign (PR #62)
        ["TT_G&&TT_G.", 4], // aiName, trucoAnswerOpen, a ligação do torneio e cpuSaveBusy (PR #62, rodada 3: só lê)
        ["!TT_G)", 2],
        ["const prevGame=TT_G;", 1],
        ["if(TT_G!==prevGame)", 1],
        // PR #23 (24ead04): `guardedTimeout` guarda a partida em que o temporizador foi marcado e só age se ainda for a mesma partida, a
        // mesma mão e a mesma geração (`_gen`). O apelido local `G` só é lido para `G.handNo` e `G._gen`; nada grava por ele (o texto
        // inteiro da função é conferido no teste dos temporizadores).
        ["const G=TT_G,hand=G.handNo,gen=G._gen;", 1],
        ["if(TT_G!==G||", 3], // e (PR #62) cpuSaveClaim, duas vezes: o jogo ainda é o que pediu a trava? (rodada 5: antes de pedir e quando a trava chega, que solta)
        // Partida salva (PR #62, rodada 2). Os apelidos `G` só leem (a gravação escreve um retrato com lista fechada de campos,
        // cpuSaveSnapshot); a geração confere a partida e a decisão; a aba que perdeu a partida para; e a retomada troca o jogo
        // inteiro por um estado NOVO montado e conferido por cpuSaveValidate (placar inteiro de 0 a meta−1, cartas do baralho).
        // Rodada 4: também cpuSaveHalt (para a partida desta aba), cpuSaveLeft (saiu da tela do jogo),
        // cpuSaveIdentityGuard e cpuSaveSessionChecked (conta mudou?) e startGame (guarda o jogo novo para pedir a trava
        // numa microtarefa, depois de o torneio marcar a partida). Todos só leem e comparam.
        ["const G=TT_G;", 7], // saveGameState, cpuSaveDrop, cpuSaveHalt, cpuSaveLeft, cpuSaveIdentityGuard, cpuSaveSessionChecked, startGame
        ["const G=TT_G,gen=G&&G._gen;", 1], // cpuSaveSchedule
        ["if(TT_G===G&&TT_G._gen===gen)", 1],
        // cpuSaveSuperseded (rodada 4) chama cpuSaveHalt, que lê o jogo por `const G=TT_G;` (acima).
        ["TT_G=st2.G;", 1], // checkSavedGame
        // Rodada 3 (P2-062-R2-01): a partida nova pede a trava da conta; a trava só serve se o jogo ainda for o mesmo.
        // O aviso do navegador entre abas (evento storage) saiu: a exclusão é a trava, não o aviso.
        // Rodada 4: startGame guarda o jogo em `const G=TT_G;` (acima) e pede a trava numa microtarefa.
        // cpuSaveClaim (rodada 5): `if(!G)return;` e depois `if(TT_G!==G||...)` (contado acima); só lê.
        ["()=>TT_G===G&&!G._ended&&", 1], // cpuSaveClaim: ainda é para ficar com a trava?
        // saveMatchToServer (rodada 4, P2-062-R3-02): o resultado só vai para a conta dona da partida. Só lê.
        ["if(TT_G&&typeof TT_G._owner==='string'&&String(localUser.id)!==TT_G._owner)return;", 1],
        ["cpuSaveOwnerStill(TT_G)", 1], // markAction (rodada 4, P2-062-R3-02; o fim passa por ele): a conta ainda é a dona? Só lê.
      ];
      let rest = game;
      for (const [needle, times] of known) {
        expect(rest.split(needle).length - 1, needle).toBe(times);
        rest = rest.replaceAll(needle, "§");
      }
      expect(rest.match(/(?<![\w$.])TT_G(?!\.)/g), "TT_G solto").toBeNull();

      // Só estes dois Object.assign mexem no jogo de uma vez: a nova mão (um objeto escrito ali, sem `score`) e o estado de
      // quem assiste (`data.state`, que não joga). A partida salva (PR #62) não entra mais por Object.assign: a retomada monta
      // um estado novo, campo a campo, com o placar conferido (inteiro, de 0 a meta−1) por cpuSaveValidate.
      const assigned = rightSides(game, /Object\.assign\(TT_G,/g);
      expect(assigned.filter(text => !text.startsWith("{"))).toEqual(["data.state"]);
      const deal = assigned.filter(text => text.startsWith("{"));
      expect(deal).toHaveLength(1);
      const dealKeys = objectEntries(deal[0], 0).map(([key]) => key);
      expect(dealKeys).not.toContain("score");
      expect(dealKeys).toEqual([
        "pHand", "aiHand", "dealt", "envWinner", "florSung", "table", "rw", "done", "handNo", "_trucoAnswered", "turn", "phase", "truLvl",
        "truChal", "lastTruChal", "envChain", "envBet", "envChal", "lastEnvChal", "envRes", "_envResolving", "_florResolving", "_handEnding", "_dealUntil", "_gen", "envPts", "hFlor",
        "florChain", "flBet", "florChal", "showdown", "trucoPendEnv", "pfirst", "bluffing", "replay",
      ]); // `dealt`, `envWinner` e `florSung` vêm do PR da Flor online (as cartas dadas, quem ganhou o Envido e quem cantou Flor, só para mostrar ao correr; não mexem no placar).
      // `showdown`: regra da casa de 06/12 (cartas no fim da mão), as cartas que provam os pontos, zeradas a cada mão; não é o placar.
      // `_envResolving`, `_florResolving`, `_handEnding` e `_gen` vêm do PR #23 (envido e flor valem uma vez; uma desistência por mão; geração da mão); não são o placar.
      // `_dealUntil` (PR de efeitos): até quando as cartas ainda estão chegando à mesa (distribuição lenta); stepPending a lê para não aceitar jogada nem canto; não é o placar.

      // Gravação por desestruturação ou por laço (`[TT_G.score.hu] = ...`, `{x: TT_G.score.hu} = ...`, `for (TT_G.score.hu of ...)`).
      expect(game.match(/\[[^\]]*TT_G\.score[^\]]*\]=(?![=>])/g)).toBeNull();
      expect(game.match(/\{[^{}]*:TT_G\.score[^{}]*\}=(?![=>])/g)).toBeNull();
      expect(game.match(/for\((?:(?:const|let|var) )?TT_G\.score/g)).toBeNull();
      // `delete` e `Object.defineProperty` não existem sobre o placar.
      expect(game.match(/delete TT_G\.score|defineProperty\(TT_G|Object\.(?:freeze|seal|setPrototypeOf)\(TT_G/g)).toBeNull();
    });
  });

  it("o jogo só chama o fim de partida depois de alguém chegar à meta, e só ali grava o histórico", () => {
    const noText = squash(runtime, false);
    // Cada chamada de endGame vem logo depois do teste "a pontuação chegou à meta".
    const call = /if\(TT_G\.score(?:\.[a-z]+|\[[a-zA-Z]+\])>=TT_G\.target\)\{endGame\(/g;
    // Hoje são nove pontos. Um décimo (um W.O. local, por exemplo) gravaria placar parcial e a Home o esconderia:
    // quem criar esse caminho precisa mexer aqui de propósito.
    expect(noText.match(call)).toHaveLength(9);
    // Nenhum outro uso do nome: nem chamada solta, nem `endGame.call(...)`, nem apelido que a guarde. A definição e
    // o apelido `__baseEndGame` (que ninguém chama) são os únicos.
    const rest = noText
      .replace(call, "§")
      .replace("function endGame(", "§")
      .replace('const __baseEndGame=typeof endGame===""?endGame:null;', "§");
    expect(rest.match(/\bendGame\b/g)).toBeNull();
    expect(noText.split("__baseEndGame").length - 1).toBe(1);
    // O histórico: a definição, um apelido que ninguém chama e a única chamada, dentro de endGame; e o aparelho só
    // guarda "truco_hist" ali (gravar) e em loadLocalHistory (ler).
    expect(noText.match(/\bsaveMatchHistory\b/g)).toHaveLength(3);
    expect(noText.split("_baseSaveMatchHist").length - 1).toBe(1);
    expect(functionBody(noText, "endGame")).toContain("saveMatchHistory({ts:");
    expect(game.match(/truco_hist/g)).toHaveLength(2);
    expect(functionBody(noText, "saveMatchHistory")).toContain("localStorage.setItem(\"\",JSON.stringify(h))");
    expect(game).toContain(squash("localStorage.setItem('truco_hist',JSON.stringify(h))"));
  });
});

describe("o jogo lido pela árvore do analisador: as portas que o texto não enxerga", () => {
  // Estes testes fecham, sobre a árvore do jogo, o que os de texto não fecham sozinhos: nome escrito com \u…, alvo entre
  // parênteses, expressão dentro de ${ }, desestruturação, laço, nome montado e texto executado como código. Como os
  // de texto, não provam o jogo: travam o que ele é hoje, e quem o mudar precisa rever MAX_AWARD e estas listas.
  // O que fica de fora, e é dito: (1) código que o jogo buscasse de fora depois de carregado; (2) quem trocasse o
  // jogo inteiro por outro (o teste dos outros arquivos do cliente, no fim, cobre só o que está neste repositório);
  // (3) módulos de fora do texto lido que mexessem nas tabelas compartilhadas já em execução; (4) o nome de função
  // passado a um temporizador por dado (a lista fechada de nomes, abaixo, é um alarme: quem escondesse o nome num
  // dado a contornaria). O que prova a regra é o modelo de todas as partidas e a Home montada, não a leitura do texto.
  const writes = writeTargets(engine);
  const rooted = (prefix: string): string[] =>
    writes
      .filter(item => item.path !== null && (item.path === prefix || item.path.startsWith(`${prefix}.`) || item.path.startsWith(`${prefix}[`)))
      .map(item => `${item.path}:${item.via}`)
      .sort();
  const inside = (node: ts.Node, kind: (candidate: ts.Node) => boolean): ts.Node | undefined => {
    for (let parent: ts.Node | undefined = node.parent; parent && !ts.isSourceFile(parent); parent = parent.parent) {
      if (kind(parent)) return parent;
    }
    return undefined;
  };

  it("só nove gravações chegam ao placar, e ninguém grava a meta, a tabela de pontos ou o jogo inteiro (de qualquer forma)", () => {
    expect(rooted("TT_G.score")).toEqual([
      "TT_G.score.ai:assign",
      "TT_G.score.hu:assign",
      "TT_G.score.hu:assign",
      ...Array<string>(6).fill("TT_G.score[?]:assign"),
    ]);
    expect(scoreWrites(game)).toHaveLength(9); // o teste de texto enxerga as mesmas nove
    expect(rooted("TT_G.target")).toEqual([]);
    expect(rooted("TT_TP")).toEqual([]);
    expect(rooted("TARGET_1v1")).toEqual([]);
    // A abertura da partida e (PR #62) a retomada da partida salva, que troca o jogo por um estado novo conferido por cpuSaveValidate.
    expect(writes.filter(item => item.path === "TT_G").map(item => item.via)).toEqual(["assign", "assign"]);
    // O adversário que a linha "Última contra os gaudérios" mostra é `TT_G.char` no instante em que a partida acaba: só é
    // trocado ao escolher o gaudério da partida e para o modo espectador. Uma terceira troca (por exemplo, ao encerrar a
    // partida) faria a Home mostrar contra quem o jogador não jogou, e um valor possível não tem como ser flagrado pela regra do placar.
    // PR #62: a retomada não troca mais `TT_G.char` depois de entrar; o personagem vem do catálogo (CHARS) dentro do estado novo.
    expect(rooted("TT_G.char")).toEqual(["TT_G.char:assign"]);
    // E o que chega de fora para o jogo (estado de quem assiste) não é reescrito antes de entrar. A partida salva não entra mais como chegou.
    expect(rooted("savedG")).toEqual([]);
    expect(rooted("data.state")).toEqual([]);
  });

  it("ninguém guarda o jogo, o placar, a meta ou a tabela de pontos sob outro nome", () => {
    const contexts = contextsOf(engine, ["TT_G", "TT_TP", "TARGET_1v1"]);
    const { ".prop": fields, ...bare } = contexts.TT_G;
    expect(fields).toBeGreaterThan(0); // `TT_G.algo` (ler ou gravar um campo) pode aparecer à vontade
    expect(bare).toEqual({
      // `TT_G = {...}` na abertura, três `TT_G && ...`, `TT_G !== prevGame`, (PR #23) `TT_G !== G` em guardedTimeout e (PR #62)
      // `TT_G === G` na gravação agendada e `TT_G = st2.G` na retomada (estado novo conferido por cpuSaveValidate).
      // Rodada 3 (P2-062-R2-01): `TT_G && ...` em cpuSaveBusy (há partida em andamento?) e, em cpuSaveClaim, `TT_G === G`
      // e `TT_G !== G` (a trava da conta só vale se o jogo ainda for o da partida que a pediu). Todas só comparam.
      // Rodada 4: cpuSaveClaim confere `TT_G !== G` também antes de pedir a trava (P2-062-R3-02: identidade antes de trava e
      // remoção), e saveMatchToServer faz `TT_G && ...` para mandar o resultado só para a conta dona da partida. Só comparam.
      BinaryExpression: 13,
      // `!TT_G`; PR #62: a aba que perdeu a partida (cpuSaveSuperseded). Rodada 3: o aviso de outra aba (evento storage)
      // saiu; a exclusão entre abas é a trava da conta.
      // Rodada 4: cpuSaveSuperseded passou a chamar cpuSaveHalt (o `!TT_G` dela saiu; a leitura é `const G = TT_G`).
      PrefixUnaryExpression: 2,
      // `let TT_G = {}`, `const prevGame = TT_G`, (PR #23) `const G = TT_G` em guardedTimeout e (PR #62) os apelidos de leitura
      // `const G = TT_G` em saveGameState, cpuSaveSchedule e cpuSaveDrop. O `{G: TT_G, ts}` do salvamento saiu: a gravação é um
      // retrato com lista fechada de campos (cpuSaveSnapshot), nunca o jogo inteiro.
      // Rodada 4: mais cinco apelidos de leitura: cpuSaveHalt, cpuSaveLeft, cpuSaveIdentityGuard, cpuSaveSessionChecked e
      // startGame (guarda a partida nova para pedir a trava numa microtarefa). Nenhum grava pelo apelido o placar ou a meta.
      VariableDeclaration: 11,
      "argumento de Object.assign": 2, // nova mão e quem assiste (a partida salva não entra mais por Object.assign)
      // PR #62 (rodada 3): a partida nova pede a trava da conta (cpuSaveClaim só lê o jogo: conta, identidade, fim).
      // A gravação imediata do aviso de outra aba saiu com o aviso.
      // Rodada 4: startGame passa o apelido (não TT_G) para cpuSaveClaim; markAction (e por ele endGame) pergunta a cpuSaveOwnerStill se a conta
      // ainda é a dona da partida antes de qualquer efeito (P2-062-R3-02). cpuSaveOwnerStill só lê `_owner`.
      "argumento de cpuSaveOwnerStill": 1, // markAction (o fim da partida também passa por ele)
    });
    expect(contexts.TT_TP).toEqual({ BindingElement: 1, "[chave]": 19 }); // uma desestruturação e dezenove leituras (o correr da mão usa machineFoldPoints)
    // startGame e o preview; deal() não a lê mais. PR #62: a retomada só aceita a partida com a meta do 1×1 (`S.target !== TARGET_1v1`).
    expect(contexts.TARGET_1v1).toEqual({ BindingElement: 1, BinaryExpression: 1, PropertyAssignment: 2 });

    // O objeto do placar, ele mesmo, só é lido por um jogador ou copiado para o replay (`{...TT_G.score}`).
    const scoreUses: Record<string, number> = {};
    const gameBrackets: string[] = [];
    walk(engine, node => {
      if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && accessPath(node) === "TT_G.score") {
        const parent = node.parent;
        const label =
          ts.isPropertyAccessExpression(parent) && parent.expression === node
            ? "membro"
            : ts.isElementAccessExpression(parent) && parent.expression === node
              ? "membro[]"
              : ts.SyntaxKind[parent.kind];
        scoreUses[label] = (scoreUses[label] ?? 0) + 1;
      }
      if (ts.isElementAccessExpression(node) && accessPath(node.expression) === "TT_G") gameBrackets.push(node.getText(engine));
    });
    // 32 leituras por campo: as 16 da conta "meta menos o maior placar" saíram com as regras da casa (falta e resto
    // valem a partida e a tela diz "Vale a partida"). 16 leituras por colchete: as duas a mais são a Falta Envido e a Contra-Flor e o Resto aceitas, que leem o placar
    // do vencedor para fechar a partida (regras da casa).
    // regra da casa 06/12 (rodada 6, P2-028-R5-02/03): uma cópia a mais (9), a do placar no evento "cartas mostradas" do replay.
    // 13/12 (PR #51, visual da revelação do Envido): só leitura, para a tela dizer quantos pontos vão para quem e como
    // fica o placar: duas leituras por campo (placar do Você e da máquina, na linha "Placar: ..."). Quem aplica o
    // placar segue sendo o passo protegido, que não mudou. Com isso: 34 por campo e 17 por colchete.
    // Falta Envido (Will, 13/12): cpuFaltaEnvidoValue lê os dois placares (+2 por campo, 36); a Falta aceita e a tela
    // do #51 não leem mais o placar de quem ganhou, e sim o maior dos dois (−2 por colchete, 15).
    expect(scoreUses).toEqual({ membro: 36, "membro[]": 15, SpreadAssignment: 9 });
    expect(gameBrackets).toEqual([]);

    // O jogo é montado de uma vez, só com campos comuns (sem `get`, `set`, método nem `...`), e o placar nasce 0×0.
    const inits: ts.ObjectLiteralExpression[] = [];
    walk(engine, node => {
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && accessPath(node.left) === "TT_G") {
        const right = unwrap(node.right);
        if (ts.isObjectLiteralExpression(right)) inits.push(right);
      }
    });
    expect(inits).toHaveLength(1);
    expect(inits[0].properties.every(ts.isPropertyAssignment)).toBe(true);
    expect(inits[0].properties.map(property => property.name?.getText(engine))).toEqual([
      "char", "target", "score", "phase", "turn", "mano", "handMano", "pHand", "aiHand", "table", "rw", "truLvl",
      "truChal", "lastTruChal", "envChain", "envBet", "envChal", "lastEnvChal", "envRes", "envPts", "florChain", "flBet",
      "florChal", "trucoPendEnv", "hFlor", "pfirst", "bluffing", "hist", "replay", "isOnline",
      "_owner", "_gid", // PR #62: a conta que começou a partida e a identidade dela (partida salva); não são o placar
    ]);
    const initScore = inits[0].properties.find(property => property.name?.getText(engine) === "score") as ts.PropertyAssignment;
    expect(squash(initScore.initializer.getText(engine))).toBe("{ai:0,hu:0}");
  });

  it("nada executa texto como código, nada chega ao jogo por um nome montado, e todo temporizador recebe uma função", () => {
    // Nomes que só servem para executar texto ou trocar o que o jogo é por baixo dos panos: nenhum aparece.
    expect(
      contextsOf(engine, [
        "eval", "Function", "globalThis", "Reflect", "Proxy", "Storage", "defineProperty", "defineProperties",
        "setPrototypeOf", "__proto__", "__defineGetter__", "__defineSetter__", "execScript", "importScripts",
      ]),
    ).toEqual({});
    // Acesso por colchetes: nenhum na janela, no documento, em `this`, nos armazenamentos nem direto no jogo.
    const brackets: string[] = [];
    const objectCalls: Record<string, number> = {};
    const timerKinds: Record<string, number> = {};
    const timerFunctions = new Set<string>();
    let guardWrapperTimers = 0;
    const mentions: string[] = [];
    walk(engine, node => {
      if (ts.isElementAccessExpression(node)) {
        const base = accessPath(node.expression);
        if (base !== null && (/^(?:window|globalThis|self|top|parent|frames|this|document|Object|Reflect|localStorage|sessionStorage)(?:\.|$)/.test(base) || base === "TT_G")) {
          brackets.push(node.getText(engine));
        }
      }
      if (ts.isCallExpression(node)) {
        const callee = accessPath(node.expression);
        if (callee !== null && /^Object\.(?:assign|defineProperty|defineProperties|setPrototypeOf|freeze|seal|preventExtensions)$/.test(callee)) {
          const first = node.arguments[0] ? (accessPath(node.arguments[0]) ?? ts.SyntaxKind[node.arguments[0].kind]) : "";
          objectCalls[`${callee}(${first})`] = (objectCalls[`${callee}(${first})`] ?? 0) + 1;
        }
        // PR #23: `guardedTimeout(fn, ms)` marca o temporizador preso à partida e à mão. Os temporizadores do jogo passam por ele e valem
        // como `setTimeout(fn, ms)` na conta; o `setTimeout` de dentro dele (um só) não entra, porque só chama `fn` depois de conferir.
        const insideGuard = (() => { for (let up = node.parent; up; up = up.parent) if (ts.isFunctionDeclaration(up) && up.name?.text === "guardedTimeout") return true; return false; })();
        if (insideGuard && callee === "setTimeout") guardWrapperTimers++;
        else if (callee === "guardedTimeout" || callee === "setTimeout" || callee === "setInterval" || callee === "window.setTimeout" || callee === "window.setInterval") {
          const first = node.arguments[0] ? unwrap(node.arguments[0]) : undefined;
          const kind = first ? ts.SyntaxKind[first.kind] : "nenhum";
          timerKinds[kind] = (timerKinds[kind] ?? 0) + 1;
          if (first && ts.isIdentifier(first)) timerFunctions.add(first.text);
          if (first && ts.isConditionalExpression(first)) timerFunctions.add(first.getText(engine).replace(/\s+/g, ""));
        }
      }
      if ((ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) && /endGame|saveMatchHistory|truco_hist|truco_save|TT_G|applyNetMove|loadLocalHistory/.test(node.text)) {
        mentions.push(node.text);
      }
    });
    expect(brackets).toEqual([]);
    // Só o jogo (`TT_G`) recebe `Object.assign`, e nenhum outro `Object.*` muda a forma de um objeto, com uma exceção conferida
    // abaixo: `tournamentEntry`, o estado local da entrada no confronto do campeonato (vem da main, PR #17: 98b55dc e a505aae, P2-17-15 e
    // P2-17-18; não é o jogo, o placar, o histórico nem o perfil). A exceção é exata (1 chamada) e o objeto é fixado pelo texto de sua declaração.
    expect(objectCalls).toEqual({ "Object.assign(TT_G)": 2, "Object.assign(tournamentEntry)": 1 }); // PR #62: a retomada não usa mais Object.assign
    expect(game).toContain(squash("const tournamentEntry = { room: null, step: null, busy: false, warned: false };"));
    // Temporizador com texto (`setTimeout("endGame('hu')", 0)`) executaria código: aqui todos recebem função ou o nome de uma.
    // Os seis a mais que na base do PR vêm da main (PR #17): quatro avisos de erro do vínculo com o Google (`setTimeout(() => toast(…), 300)`,
    // 75a2c05, e35462a, 7350319 e 5adf813), a volta a `enterTournamentMatch` (`() => enterTournamentMatch(data)`) e o prazo de 4 s da entrada no confronto
    // (`setTimeout(proceed, 4000)`, a505aae, P2-17-18). Nenhum recebe texto e nenhum toca no jogo.
    // O 61º ArrowFunction é o fechamento do painel dos pontos do Envido contra a máquina (resolveEnvido, P3-51-02, PR #51): esconde e
    // esvazia o painel daquela revelação; recebe função, não texto, e não toca no jogo (TT_G).
    // Defeito B1 (correr na distribuição): +1 Identifier, `guardedTimeout(renderSideBtns, dealMs + 30)` em deal(): refaz a barra ao fim da distribuição;
    // recebe função, não texto, e não toca no jogo (TT_G).
    // PR #62: -2 Identifier (os `setTimeout(saveGameState, …)` de deal e humanPlay saíram) e +1 ArrowFunction (a gravação agendada de
    // cpuSaveSchedule, presa à partida e à decisão); recebe função, não texto. Somado ao que veio da main (68 e 48).
    // PR #69 (verso fixo da Flor): +2 ArrowFunction, os dois temporizadores do áudio do verso: o teto de 9 s (`() => { if (token === fxFlorToken) fxFlorCut(); }`, que
    // pausa o áudio e libera as vozes) e a espera de até 4 s por uma narração em curso. Recebem função, nunca texto, e não tocam no jogo (TT_G).
    // PR #71 (rodada 2, tela do Pix): a primeira checagem em 5 s passou a usar a mesma função `checkOnce` da repetição de 30 s
    // (`setTimeout(checkOnce, 5000)`, -1 ArrowFunction e +1 Identifier) e o fechamento do modal de Pix agora confere a rodada
    // (`setTimeout(() => { if (run === _pixPollRun) closePixModal(); }, 2000)`, que continua sendo ArrowFunction; saiu uma ArrowFunction da
    // checagem antiga em linha). Todos recebem função, nunca texto, e não tocam no jogo (TT_G).
    // Falas gravadas dos cantos (Truco, Quero, Envido...): +1 ArrowFunction, o teto de 5 s da fala em fxCallVoice (pausa o áudio e libera a
    // narração que esperava). Recebe função, nunca texto, e não toca no jogo (TT_G).
    // PR #72 (rodada 2, P3-072-02): +1 ArrowFunction, o prazo de 3 s do destravamento do áudio da fala (um play() mudo que nunca
    // responde volta a "não feito"). Recebe função, nunca texto, e não toca no jogo (TT_G).
    // Ressalvas do PR #94 (lista de campeonatos): +2 ArrowFunction, o limite de 10 s da espera pela lista e o relógio que fecha a inscrição na
    // hora do sorteio, e +1 Identifier, `setTimeout(retryOnlineTournaments, 0)` na troca de conta. Recebem função, nunca texto, e não tocam no jogo (TT_G).
    expect(timerKinds).toEqual({ ArrowFunction: 74, ConditionalExpression: 2, FunctionExpression: 2, Identifier: 48 });
    // PR de efeitos (14/12): +4 ArrowFunction e -1 Identifier. Os sons do motor de som (passos agendados por `later`, que guarda o número do temporizador para o interruptor poder cancelar), a distribuição
    // das cartas (`fxDealBegin`: `() => fxDealReveal(…)` e `() => pile.remove()`) e o fim do aviso de quem cantou (`fxNotice`) recebem função, nunca texto, e não tocam no jogo (TT_G); o `setTimeout(dealNext, …)` da animação antiga saiu.
    // O 48º Identifier é a espera entre reenvios do resultado da chave local (`new Promise(r => setTimeout(r, waitMs(attempt)))` em
    // sendBracketResult, prêmio da chave no saldo, decisão do Will de 07/12); recebe a função `r`, não texto, e não toca no jogo.
    // O 60º Arrow é a espera da tela de fim online pela mostra das cartas (`setTimeout(() => showOnlineGameOver(...), 200)`, rodada 2 do PR da Flor, P3-FLOR-06); não recebe texto nem toca no jogo.
    // Os três a mais que o PR #23 vêm da mostra das cartas de quem corre (`setTimeout(done, …)` em playFoldReveal: três saídas do mesmo remover da tela); nenhum recebe texto nem toca no jogo.
    // O 74º Arrow é a nova tentativa da imagem da carta que falhou (retryCardArt); recebe função e só mexe no endereço da imagem, não no jogo.
    // Com o PR #23 a conta é a mesma de antes (os mesmos 107 temporizadores, as mesmas funções): passaram a ser marcados por guardedTimeout.
    expect(guardWrapperTimers).toBe(1);
    expect(game).toContain("function guardedTimeout(fn,ms){const G=TT_G,hand=G.handNo,gen=G._gen;return setTimeout(()=>{if(TT_G!==G||TT_G.handNo!==hand||TT_G._gen!==gen)return;fn();},ms);}");
    expect([...timerFunctions].sort()).toEqual([
      "TT_G.isOnline?dealOnline:deal", "aiRespondEnvido", "aiRespondFlor", "aiRespondTruco", "aiTurn", "analyzeAndCoach",
      "bird", "checkAchievements", "checkAdminAccess", "checkOnce", "deal", "done", "ensureSocket", "loadAdminMonitoring",
      "monitorTournamentMatch", "openPublicTournamentFromUrl", "pollRulesTestFailures", "proceed", "r", "refreshActiveRooms",
      "refreshHomeActiveRooms", "renderSideBtns", "retryOnlineTournaments", "showOnlineLayoutPreview", "startOnboarding", "startTimer", "sync", "tick",
    ]); // PR #62: "saveGameState" saiu desta lista (a gravação agendada passa por cpuSaveSchedule, uma função com a trava da geração)
    // Os únicos textos do jogo que citam o fim da partida, o histórico ou o jogo salvo: mensagens de erro e as chaves do
    // armazenamento. Um botão com `onclick="endGame('ai')"` dentro de um texto de modelo apareceria aqui.
    expect(mentions.sort()).toEqual([
      "endGame initAdvStats error", "endGame stats error", "endGame: modal m-go not found!",
      // PR #62 (rodada 3, P2-062-R2-02): uma gravação por conta, com o prefixo da chave numa constante só (CPU_SAVE_KEY,
      // "truco_save:" + id da conta); a chave única das rodadas 1 e 2 ("truco_save") só é conferida e apagada ao abrir.
      // O aviso do navegador de que outra aba gravou (evento storage) saiu: a exclusão entre abas é a trava da conta.
      "truco_hist", "truco_hist", "truco_save", "truco_save", "truco_save:",
    ]);
  });

  it("o fim da partida e o histórico seguem um só caminho: nove chamadas, uma gravação, sempre com o mesmo registro", () => {
    expect(
      contextsOf(engine, ["endGame", "saveMatchHistory", "__baseEndGame", "_baseSaveMatchHist", "applyNetMove", "saveGameState", "checkSavedGame"]),
    ).toEqual({
      __baseEndGame: { VariableDeclaration: 1 }, // um apelido que ninguém usa
      _baseSaveMatchHist: { VariableDeclaration: 1 },
      applyNetMove: { FunctionDeclaration: 1 }, // a rede antiga: definida e nunca chamada (pesa na conta de MAX_AWARD)
      checkSavedGame: { FunctionDeclaration: 1, chamada: 1 },
      endGame: { ConditionalExpression: 1, FunctionDeclaration: 1, TypeOfExpression: 1, chamada: 9 },
      // PR #62: a gravação agendada (cpuSaveSchedule) e, na rodada 3, a primeira gravação quando a trava da conta chega (cpuSaveClaim)
      saveGameState: { FunctionDeclaration: 1, chamada: 2 },
      saveMatchHistory: { FunctionDeclaration: 1, VariableDeclaration: 1, chamada: 1 },
    });
    // Nenhuma função destas é declarada duas vezes (o navegador ficaria com a última, o teste de texto leria a primeira):
    // a única repetida no jogo é a lista de salas ao vivo.
    const declared: Record<string, number> = {};
    walk(engine, node => {
      if (ts.isFunctionDeclaration(node) && node.name) declared[node.name.text] = (declared[node.name.text] ?? 0) + 1;
    });
    expect(Object.entries(declared).filter(([, times]) => times > 1)).toEqual([["loadLiveRooms", 2]]);

    // A única chamada que grava o histórico: uma instrução solta, no fim do bloco `try` de endGame (sem laço, sem `if`, sem `&&`).
    const historyCalls: ts.CallExpression[] = [];
    walk(engine, node => {
      if (ts.isCallExpression(node) && accessPath(node.expression) === "saveMatchHistory") historyCalls.push(node);
    });
    expect(historyCalls).toHaveLength(1);
    const chain: string[] = [];
    for (let parent: ts.Node | undefined = historyCalls[0].parent; parent && !ts.isSourceFile(parent); parent = parent.parent) {
      chain.push(ts.SyntaxKind[parent.kind] + (ts.isFunctionDeclaration(parent) ? `:${parent.name?.text}` : ""));
    }
    expect(chain.join(" < ")).toBe("ExpressionStatement < Block < TryStatement < Block < FunctionDeclaration:endGame");
    // O registro: cada chave uma só vez (a última valeria), e quem ganhou sai de `winner`, que endGame não reescreve.
    const entry = historyCalls[0].arguments[0];
    expect(ts.isObjectLiteralExpression(entry)).toBe(true);
    const fields = (entry as ts.ObjectLiteralExpression).properties.map(property =>
      ts.isPropertyAssignment(property) ? `${property.name.getText(engine)}=${property.initializer.getText(engine).replace(/\s+/g, "")}` : `${property.name?.getText(engine)}=(atalho)`,
    );
    expect(fields).toEqual([
      "ts=Date.now()",
      "charName=TT_G.char.name",
      "charAv=TT_G.char.av",
      "score=TT_G.score.hu+'×'+TT_G.score.ai",
      "result=winner==='hu'?'win':'lose'",
      "duration=(atalho)",
      "replay=TT_G.replay?{events:TT_G.replay.slice(-100),char:TT_G.char,finalScore:{...TT_G.score},hist:[...(TT_G.hist||[])].slice(0,20)}:null",
    ]);
    const endGameFunction = inside(historyCalls[0], candidate => ts.isFunctionDeclaration(candidate)) as ts.FunctionDeclaration;
    expect(writeTargets(endGameFunction).filter(item => item.path === "winner" || item.path === "duration")).toEqual([]);
    expect(functionBody(game, "endGame")).toContain("const duration=_gameStart?Math.round((Date.now()-_gameStart)/1000)+'s':'--';saveMatchHistory({ts:");
    // E o texto de saveMatchHistory inteiro: o placar entra no histórico como chegou, sem ser reescrito.
    // regra da casa 06/12 (rodada 6, P2-028-R5-02/03): o replay gravado (e o das entradas antigas) passa por
    // cpuReplayPublic, que deixa só o público e as cartas mostradas; o placar e o resto do registro não mudam.
    expect(functionBody(game, "saveMatchHistory")).toBe(
      "function saveMatchHistory(entry){if(!entry.replay&&TT_G.replay){entry.replay={events:TT_G.replay.slice(-100),char:TT_G.char," +
        "finalScore:{...TT_G.score},hist:[...(TT_G.hist||[])].slice(0,20)};}" +
        "if(entry.replay&&typeof entry.replay==='object')entry.replay={...entry.replay,events:cpuReplayPublic(entry.replay.events)};" +
        "const h=loadLocalHistory();h.forEach(e=>{if(e.replay&&typeof e.replay==='object')e.replay.events=cpuReplayPublic(e.replay.events);});h.unshift(entry);" +
        "if(h.length>30)h.splice(30);localStorage.setItem('truco_hist',JSON.stringify(h));}",
    );

    // Armazenamento: "truco_hist" só é gravado ali; nenhuma chave é montada (`'truco_'+'hist'`); só leitura, gravação
    // e remoção existem (nada de `clear`), e ninguém troca o `setItem` do navegador.
    const storage: Array<{ callee: string; key: string; owner: string }> = [];
    const members = new Set<string>();
    walk(engine, node => {
      if (ts.isPropertyAccessExpression(node)) {
        const base = accessPath(node.expression);
        if (base !== null && /^(?:window\.)?(?:local|session)Storage$/.test(base)) members.add(`${base}.${node.name.text}`);
      }
      if (!ts.isCallExpression(node)) return;
      const callee = accessPath(node.expression);
      if (callee === null || !/^(?:window\.)?(?:local|session)Storage\.(?:setItem|removeItem|clear)$/.test(callee)) return;
      const first = node.arguments[0] ? unwrap(node.arguments[0]) : undefined;
      const owner = (inside(node, candidate => ts.isFunctionDeclaration(candidate)) as ts.FunctionDeclaration | undefined)?.name?.text ?? "";
      storage.push({ callee, key: first && ts.isStringLiteralLike(first) ? first.text : first ? `(${ts.SyntaxKind[first.kind]}) ${first.getText(engine)}` : "", owner });
    });
    expect(storage.filter(call => call.key === "truco_hist")).toEqual([{ callee: "localStorage.setItem", key: "truco_hist", owner: "saveMatchHistory" }]);
    // Chaves em variável: os prêmios do torneio, a falha de regras já vista e, vinda da main (P2-17-15), a lista de avisos de
    // campeonato que esta aba já mostrou (c8e042c, P2-17-15; `const TOURNAMENT_NOTICE_KEY = 'tt_tournament_notices'`, fixada no teste das chaves).
    expect(storage.filter(call => !/^[\w-]+$/.test(call.key)).map(call => call.key).sort()).toEqual([
      "(CallExpression) cpuSaveKey(G._owner)",
      "(Identifier) BRACKET_QUEUE_KEY", "(Identifier) BRACKET_STATE_KEY", "(Identifier) BRACKET_TITLES_KEY", "(Identifier) TOURNAMENT_NOTICE_KEY", "(Identifier) TOURNEY_PRIZES_KEY",
      "(Identifier) k", "(Identifier) k", "(Identifier) key",
    ]);
    // PR #62 (rodada 3, P2-062-R2-02): a partida salva é uma por conta, na chave cpuSaveKey(conta) = "truco_save:" + id da conta
    // (fixada no teste das chaves, abaixo). `k` é essa chave em cpuSaveRemove (apagar e, se o aparelho não deixar, a gravação morta).

    // BRACKET_QUEUE_KEY: fila dos resultados da chave local que esperam o servidor (PR #46, prêmio da chave no saldo).
    // BRACKET_STATE_KEY: último estado da chave confirmado pelo servidor, lido pelas outras abas (PR #46, rodada 3, P2-046-07).
    // BRACKET_TITLES_KEY: títulos de campeão da chave confirmados e ainda não contados no perfil (PR #46, rodada 5, P3-046-15).
    expect([...members].sort()).toEqual([
      "localStorage.getItem", "localStorage.removeItem", "localStorage.setItem", "sessionStorage.getItem", "sessionStorage.removeItem", "sessionStorage.setItem",
    ]);
  });

  it("a partida salva e o estado de quem assiste continuam fora da conta do placar", () => {
    // O salvamento grava o estado de verdade (TT_G, no formato {G, ts} que checkSavedGame lê). Antes, ele lia um `G`
    // que ninguém declarava: o erro era engolido e "truco_save" nunca existia. Agora a partida salva é retomada ao
    // recarregar, e o placar restaurado volta por Object.assign(TT_G, savedG), sem passar pela regra do Home. Este teste
    // quebra de propósito para alguém olhar essa passagem (decisão do Will no PR do salvamento).
    // PR #62 (rodada 2): grava só a partida avulsa da conta, num momento estável, e só se a partida ainda for desta aba.
    // Rodada 3: a gravação é a da conta da partida (cpuSaveRead(G._owner)); se o aparelho não deixar ler, não grava (P3-062-R2-01);
    // o tempo de jogo sai do começo da partida (_gameStart). Quem pode gravar (conta, sessão confirmada, trava) está em cpuSaveEligible.
    expect(functionBody(game, "saveGameState")).toBe(
      "function saveGameState(){const G=TT_G;if(!cpuSaveEligible(G)||!cpuSaveStable(G))return false;const cur=cpuSaveRead(G._owner);" +
        "if(cur===CPU_SAVE_UNREADABLE)return false;" +
        "if(cur&&cur.gid===G._gid&&cur.tab!==cpuSaveTab()){cpuSaveSuperseded();return false;}return cpuSaveWrite(G,_gameStart);}",
    );
    const savedContexts = contextsOf(engine, ["G", "savedG"]);
    // `{...G}` num autoteste de administrador; (PR #23) o apelido local de guardedTimeout (`const G = TT_G`, `TT_G !== G`, `G.handNo`,
    // `G._gen`); e (PR #62) o `G` local da partida salva: o parâmetro de cpuSaveEligible, cpuSaveStable, cpuSaveSnapshot e cpuSaveWrite,
    // os apelidos `const G = TT_G` de saveGameState, cpuSaveSchedule e cpuSaveDrop, as leituras dos campos (`.prop`), `G:` como chave do
    // registro gravado e do estado conferido (`G: cpuSaveSnapshot(G)`, `{elapsed, G: {...}}`; "nome de propriedade" são `st2.G`,
    // `rec.G` e `st.G`). Esta conta junta todo `G` do arquivo; quem resolve pelo escopo é a lista de nomes sem declaração, que continua
    // com o `G` solto só em simHand.
    // Rodada 3 (P2-062-R2-01 a R2-03): mais dois parâmetros `G` (cpuSaveHolds: esta aba segura a trava desta partida?; cpuSaveClaim:
    // a partida nova pede a trava), as comparações `TT_G === G`/`TT_G !== G` e `G && ...`/`!G` desses dois (só leem), as leituras
    // dos campos da conta e da identidade (`G._owner`, `G._gid`, `.prop`), `cpuSaveHolds(G)` em cpuSaveEligible e cpuSaveDrop, e
    // `st.G`/`st2.G` na retomada (a pergunta usa o nome do adversário; a gravação em nome desta aba antes de pôr em jogo).
    // Rodada 4 (P2-062-R3-01 a P3-062-R3-02): mais dois parâmetros `G` (cpuSaveMode: partida avulsa, fora de torneio e chave?;
    // cpuSaveOwnerStill: a conta ainda é a dona?); mais cinco apelidos `const G = TT_G` (cpuSaveHalt, cpuSaveLeft,
    // cpuSaveIdentityGuard, cpuSaveSessionChecked e startGame); `cpuSaveClaim(G)` em startGame (microtarefa) e em
    // cpuSaveSessionChecked (a partida que esperava a sessão); `cpuSaveMode(G)` em cpuSaveEligible e duas vezes em cpuSaveClaim;
    // `cpuSaveHolds(G)` também em cpuSaveClaim (solta a trava que chegou tarde) e em cpuSaveLeft; `cpuSaveOwnerStill(G)` em
    // cpuSaveIdentityGuard; as comparações e negações desses (`G && ...`, `!G`, `G._owner === ...`) e as leituras dos campos.
    // Todos só leem: o único que muda o jogo é cpuSaveHalt/cpuSaveLeft, que marcam `_ended` e `_gen` (parar sem efeito).
    // Rodada 5 (P3-062-R4-01): +10 `.prop` (as marcas `_claiming` e `_claimWait`: startGame 1, cpuSaveClaim 5, cpuSaveLeft 4),
    // +1 `cpuSaveHolds(G)` e +1 `cpuSaveMode(G)` em cpuSaveLeft (a partida que ainda espera a trava também é abandonada).
    // Nenhuma delas toca o placar, as cartas ou os pontos.
    expect(savedContexts.G).toEqual({
      ".prop": 126, BinaryExpression: 12, Parameter: 8, PrefixUnaryExpression: 5, PropertyAssignment: 2, SpreadAssignment: 1, VariableDeclaration: 9,
      "argumento de cpuSaveClaim": 2, "argumento de cpuSaveEligible": 1, "argumento de cpuSaveHolds": 5, "argumento de cpuSaveMode": 4,
      "argumento de cpuSaveOwnerStill": 1, "argumento de cpuSaveSnapshot": 1, "argumento de cpuSaveStable": 1,
      "argumento de cpuSaveWrite": 1, "nome de propriedade": 5,
    });
    // `savedG` (o jogo gravado que entrava por Object.assign) só resta no autoteste de administrador.
    expect(savedContexts.savedG).toEqual({ ".prop": 2, VariableDeclaration: 1 });
    // O estado de quem assiste entra como chegou: `data.state` aparece uma só vez, direto no `Object.assign`.
    const dataState: ts.Node[] = [];
    walk(engine, node => {
      if (ts.isPropertyAccessExpression(node) && accessPath(node) === "data.state") dataState.push(node);
    });
    expect(dataState).toHaveLength(1);
    expect(dataState[0].parent.getText(engine).replace(/\s+/g, "")).toBe("Object.assign(TT_G,data.state)");
  });

  it("nenhum outro arquivo do cliente chama, troca ou imita o fim da partida, o histórico, o jogo ou a tabela de pontos", () => {
    const sourceRoot = resolve(process.cwd(), "client/src");
    const files: string[] = [];
    const collect = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = resolve(dir, entry.name);
        if (entry.isDirectory()) collect(full);
        else if (/\.[cm]?[jt]sx?$/.test(entry.name) && !/\.test\.[cm]?[jt]sx?$/.test(entry.name)) files.push(full);
      }
    };
    collect(sourceRoot);
    expect(files.length).toBeGreaterThan(20);
    const watched = new Set([
      "endGame", "saveMatchHistory", "saveGameState", "checkSavedGame", "applyNetMove", "TT_G", "TT_P", "TT_TP", "TARGET_1v1",
      "__baseEndGame", "_baseSaveMatchHist", "loadLocalHistory", "Storage", "eval",
    ]);
    const hits: string[] = [];
    const tableWrites: string[] = [];
    const counts: Record<string, number> = {};
    for (const file of files) {
      const name = relative(process.cwd(), file);
      const source = parseScript(file, readFileSync(file, "utf8"), /\.tsx$/.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
      walk(source, node => {
        if (ts.isIdentifier(node) && watched.has(node.text)) hits.push(`${name}: ${node.text}`);
        if (ts.isIdentifier(node) && /^(?:TRUCO_POINTS|TARGET_1V1)$/.test(node.text)) counts[node.text] = (counts[node.text] ?? 0) + 1;
        if ((ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) && /truco_hist|truco_save|truco_P5|endGame|saveMatchHistory|TT_G|TT_TP/.test(node.text)) {
          hits.push(`${name}: "${node.text}"`);
        }
      });
      for (const write of writeTargets(source)) {
        if (write.path !== null && /^(?:TRUCO_POINTS|TARGET_1V1)(?:[.[]|$)/.test(write.path)) tableWrites.push(`${name}: ${write.path}`);
      }
    }
    // A ponte entre o servidor e o jogo (as duas chaves do objeto em GameApp.tsx) e a leitura do aparelho pela Home.
    expect(hits.sort()).toEqual([
      'client/src/game/GameApp.tsx: TARGET_1v1',
      'client/src/game/GameApp.tsx: TT_TP',
      'client/src/game/homeLive.ts: "truco_P5"',
      'client/src/game/homeLive.ts: "truco_hist"',
    ]);
    expect(tableWrites).toEqual([]);
    expect(counts).toEqual({ TARGET_1V1: 4, TRUCO_POINTS: 2 }); // GameApp (importa e passa) e homeLive (importa e usa)
    const appPath = resolve(sourceRoot, "game/GameApp.tsx");
    const app = parseScript(appPath, readFileSync(appPath, "utf8"), ts.ScriptKind.TSX);
    const bridges: ts.ObjectLiteralExpression[] = [];
    walk(app, node => {
      if (ts.isObjectLiteralExpression(node) && node.properties.some(property => property.name?.getText(app) === "TT_TP")) bridges.push(node);
    });
    expect(bridges).toHaveLength(1);
    const keys = bridges[0].properties.map(property => property.name?.getText(app));
    expect(new Set(keys).size).toBe(keys.length); // nenhuma chave repetida: a última valeria
    expect(bridges[0].properties.every(property => ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property))).toBe(true); // sem `...` nem método
    expect(
      bridges[0].properties
        .filter(ts.isPropertyAssignment)
        .filter(property => /^(?:TT_TP|TARGET_1v1)$/.test(property.name.getText(app)))
        .map(property => `${property.name.getText(app)}:${property.initializer.getText(app)}`),
    ).toEqual(["TARGET_1v1:TARGET_1V1", "TT_TP:TRUCO_POINTS"]);
    expect(game.match(/__TRUCO_OFFLINE_GAME/g)).toHaveLength(1);
    expect(game).toContain("const{CHARS,SUITS,RANKS,TARGET_1v1,TT_TN,TT_TP,tv,ev,isMan,makeDeck,calcEnvido}=window.__TRUCO_OFFLINE_GAME;");

    // Fora de client/src: a página, o service worker e o que mais houver em public/ não tocam nisso.
    const loose: string[] = [];
    const publicRoot = resolve(process.cwd(), "client/public");
    const scan = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = resolve(dir, entry.name);
        if (entry.isDirectory()) scan(full);
        else if (/\.(?:[cm]?js|html?|json|webmanifest)$/.test(entry.name) && full !== resolve(publicRoot, "game-runtime.js")) loose.push(full);
      }
    };
    scan(publicRoot);
    loose.push(resolve(process.cwd(), "client/index.html"));
    expect(loose.length).toBeGreaterThanOrEqual(3);
    for (const file of loose) {
      expect(readFileSync(file, "utf8"), relative(process.cwd(), file)).not.toMatch(/endGame|saveMatchHistory|truco_hist|truco_save|\bTT_G\b|TT_TP|applyNetMove/);
    }
  });

  it("o jogo não tem porta para trocar valor ou comportamento por baixo: reflexão, acessores, funções reatribuídas e embutidos", () => {
    // Cada nome de propriedade que o jogo usa (acesso `a.b`, `a['b']`, chave de objeto, método), contado. Os que servem para
    // reescrever um objeto por baixo (`.constructor`, `valueOf`, `toJSON`) ou chamar por referência (`.call`) quase não existem:
    // os que existem são os usos de verdade, e eles são conferidos um a um logo abaixo.
    const names = new Map<string, number>();
    const note = (name: string | undefined): void => {
      if (name !== undefined) names.set(name, (names.get(name) ?? 0) + 1);
    };
    const shape = { accessors: 0, classes: 0, computedNames: 0, taggedTemplates: 0, withStatements: 0 };
    const callees: string[] = [];
    walk(engine, node => {
      if (ts.isPropertyAccessExpression(node)) note(node.name.text);
      if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(unwrap(node.argumentExpression))) note((unwrap(node.argumentExpression) as ts.StringLiteralLike).text);
      if (ts.isPropertyAssignment(node) || ts.isMethodDeclaration(node)) {
        const name = node.name;
        note(ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name) ? name.text : undefined);
      }
      if (ts.isShorthandPropertyAssignment(node)) note(node.name.text);
      if (ts.isGetAccessor(node) || ts.isSetAccessor(node)) shape.accessors++;
      if (ts.isClassLike(node)) shape.classes++;
      if (ts.isComputedPropertyName(node)) shape.computedNames++;
      if (ts.isTaggedTemplateExpression(node)) shape.taggedTemplates++;
      if (ts.isWithStatement(node)) shape.withStatements++;
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && /^(?:call|toJSON|valueOf)$/.test(node.expression.name.text)) {
        callees.push(node.expression.getText(engine));
      }
    });
    const doors = [
      "constructor", "__proto__", "prototype", "valueOf", "toJSON", "call", "apply", "bind", "getPrototypeOf", "setPrototypeOf",
      "defineProperty", "defineProperties", "getOwnPropertyDescriptor", "getOwnPropertyDescriptors", "__defineGetter__",
      "__defineSetter__", "__lookupGetter__", "__lookupSetter__", "create", "fromEntries", "freeze", "seal", "preventExtensions", "raw",
    ];
    expect(Object.fromEntries(doors.map(name => [name, names.get(name) ?? 0]))).toEqual({
      ...Object.fromEntries(doors.map(name => [name, 0])),
      prototype: 2, // `Object.prototype.hasOwnProperty.call(...)`, duas vezes, nos filtros das salas
      call: 2, // essas mesmas duas
      toJSON: 1, // a inscrição de notificações do navegador (`subscription.toJSON()`), que nada tem a ver com o jogo
    });
    expect(callees.sort()).toEqual(["Object.prototype.hasOwnProperty.call", "Object.prototype.hasOwnProperty.call", "subscription.toJSON"]);
    // Sem acessor (`get x(){}`), classe, nome calculado, modelo etiquetado nem `with`: nada muda de valor só por ser lido.
    expect(shape).toEqual({ accessors: 0, classes: 0, computedNames: 0, taggedTemplates: 0, withStatements: 0 });

    // Os dois leitores precisam concordar: o do navegador (script clássico) e o do analisador. E `<!--`/`-->` fora de texto:
    // o navegador trata o resto da linha como comentário, o analisador não (a forma mais comum de enganar um dos dois leitores).
    expect(() => new Script(runtime)).not.toThrow();
    expect((engine as unknown as { parseDiagnostics: unknown[] }).parseDiagnostics).toEqual([]);
    expect(tokenize(runtime, false).code).not.toMatch(/<!--|-->/);

    // Nenhuma função declarada é reatribuída por um nome solto (`envRefusePts = function () { return 9; }`): para o navegador
    // vale a última. Nomes que também são variável ou parâmetro em algum lugar ficam de fora (`t` serve para as duas coisas).
    const bindingNames = (name: ts.BindingName): string[] =>
      ts.isIdentifier(name) ? [name.text] : name.elements.flatMap(item => (ts.isOmittedExpression(item) ? [] : bindingNames(item.name)));
    const functionNames = new Set<string>();
    const otherNames = new Set<string>();
    walk(engine, node => {
      if (ts.isFunctionDeclaration(node) && node.name) functionNames.add(node.name.text);
      if (ts.isVariableDeclaration(node) || ts.isParameter(node)) bindingNames(node.name).forEach(name => otherNames.add(name));
      if (ts.isFunctionExpression(node) && node.name) otherNames.add(node.name.text);
    });
    const reassigned = writes.filter(item => item.path !== null && functionNames.has(item.path) && !otherNames.has(item.path)).map(item => item.path);
    expect(reassigned).toEqual([]);
    // Rodada 5: a mesma pergunta pelo escopo, sem a exceção dos nomes repetidos (controle no teste da lista de nomes sem declaração).
    expect(functionReassignments("game-runtime.js", runtime)).toEqual([]);
    expect(functionNames.size).toBeGreaterThan(400);
    // Os embutidos (`Object.assign = ...`, `Math.floor = ...`, `localStorage.setItem = ...`) também não são trocados, nem por `window.`.
    expect(
      writes.filter(item => item.path !== null && /^(?:window\.)?(?:Object|JSON|Math|Date|Array|Number|String|Boolean|Promise|Symbol|Reflect|Intl|localStorage|sessionStorage|Storage)(?:[.[]|$)/.test(item.path)),
    ).toEqual([]);
    // `Object` só aparece chamando (`Object.assign(...)`, `Object.keys(...)`): ninguém guarda `Object.assign` num apelido.
    const objectNotCalled: string[] = [];
    walk(engine, node => {
      if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "Object") {
        const called = ts.isCallExpression(node.parent) && node.parent.expression === node;
        if (!called) objectNotCalled.push(node.getText(engine));
      }
    });
    expect(objectNotCalled).toEqual(["Object.prototype", "Object.prototype"]);
  });

  it("as nove condições que encerram a partida, uma a uma, e a lista fechada de nomes usados sem declaração (uma letra trocada vira erro engolido)", () => {
    // Cada chamada de endGame vem logo depois de `if (placar de quem acabou de pontuar >= meta)`, no lado de quem pontuou.
    // Trocar `hu` por `ai` na condição (ou a meta por outra coisa) mudaria quando a partida acaba e qual placar fica gravado.
    const guards = [...game.matchAll(/if\((TT_G\.score(?:\.[a-z]+|\[[a-z]+\])>=TT_G\.target)\)\{endGame\(([^()]*)\);return;\}/g)].map(match => `${match[1]} -> ${match[2]}`).sort();
    expect(guards).toEqual([
      "TT_G.score.ai>=TT_G.target -> 'ai'",
      "TT_G.score.hu>=TT_G.target -> 'hu'",
      "TT_G.score.hu>=TT_G.target -> 'hu'",
      "TT_G.score[hw]>=TT_G.target -> hw",
      "TT_G.score[winner]>=TT_G.target -> winner",
      "TT_G.score[winner]>=TT_G.target -> winner",
      "TT_G.score[winner]>=TT_G.target -> winner",
      "TT_G.score[winner]>=TT_G.target -> winner",
      "TT_G.score[winner]>=TT_G.target -> winner",
    ]);

    // Nomes que o jogo usa sem declaração visível de onde são usados: só os do navegador, das bibliotecas que a página carrega e
    // alguns restos antigos que ninguém executa (`G`, `conn`, `peer`... o próprio salvamento da partida usa `G`, ver abaixo).
    // Um nome novo aqui (`getMyElo2` no lugar de `getMyElo`) é um ReferenceError: dentro de `endGame` ele é engolido por um
    // `try/catch` e o histórico deixa de ser gravado sem ninguém ver.
    // Rodada 5 (P3-20-07): a conta resolve cada nome pelo escopo (`freeNames`), não mais pelo arquivo inteiro: um `const G` dentro de
    // uma função não esconde o `G` solto de outra. Toda lista achatada cabe na lista por escopo (um nome que não se declara em lugar
    // nenhum também não se declara onde é usado). A lista ganhou quatro nomes que a conta achatada escondia (marcados abaixo); nenhum
    // saiu.
    const free = freeNames("game-runtime.js", runtime);
    const undeclared = new Set(free.keys());
    expect(flatFreeNames(engine).filter(name => !undeclared.has(name))).toEqual([]);
    expect([...undeclared].sort()).toEqual([
      // do navegador e da linguagem
      // BroadcastChannel: aviso da fila da chave entre abas (PR #46, rodada 4)
      "Array", "Blob", "Boolean", "BroadcastChannel", "Date", "Error", "FileReader", "JSON", "Map", "Math", "Notification", "Number", "Object", "Promise", "Set",
      "SpeechSynthesisUtterance", "String", "Symbol", "SyntaxError", "TextEncoder", "TypeError", "URL", "URLSearchParams", "Uint8Array", "btoa", "clearInterval",
      "clearTimeout", "confirm", "console", "crypto", "document", "encodeURIComponent", "fetch", "innerHeight", "innerWidth", "localStorage",
      "navigator", "parseFloat", "parseInt", "prompt", "queueMicrotask", "requestAnimationFrame", "sessionStorage", "setInterval", "setTimeout", "undefined", "window",
      // do navegador, escondidos pela conta achatada por um `const` de mesmo nome em outra função (rodada 5): `alert` em
      // showCapacitorSetup (há um `const alert` em loadRulesTestReport), `history` e `location` em initLocalAuth e
      // openPublicTournamentFromUrl (há `const history` e `const location` em renderProfile e loadTourneyHistory)
      "alert", "history", "location",
      // de bibliotecas que a página carrega (gráficos, QR, sala por rede)
      "Chart", "Html5Qrcode", "QRCode", "io",
      // publicado por `window.` dentro de um bloco `(function(){...})` e chamado pelo nome solto de fora dele (rodada 5, também
      // escondido pela conta achatada): o botão de regras de checkAdminAccess chama `loadRulesTestReport()`, que só existe para ele
      // como `window.loadRulesTestReport` (gravado duas vezes, ver abaixo)
      "loadRulesTestReport",
      // definido fora do runtime, por marcador.ts (window.openMarcador): login e cadastro o chamam quando o destino pendente é o marcador
      "openMarcador",
      // restos antigos, sem declaração e sem quem os execute hoje (definidos fora deste arquivo ou nunca)
      "G", "conn", "dealOnline", "laShowScreen", "loadHistory", "peer", "renderTournamentBracketFromSocket", "saveMatchToServer",
    ].sort());
    expect(free.get("alert")).toEqual(["showCapacitorSetup"]);
    expect(free.get("history")).toEqual(["initLocalAuth"]);
    expect(free.get("location")).toEqual(["initLocalAuth", "openPublicTournamentFromUrl"]);
    expect(free.get("loadRulesTestReport")).toEqual(["checkAdminAccess"]);
    expect(game.match(/window\.loadRulesTestReport=loadRulesTestReport;/g)).toHaveLength(2);
    // Onde o `G` solto é lido: o autoteste de administrador (`{...G}`, em simHand, dentro de
    // runTests). Um `G` declarado dentro de outra função (um apelido local, por exemplo) não entra aqui nem tira estes dois daqui.
    expect(free.get("G")).toEqual(["simHand"]);
    // `Symbol` entra na lista de globais da linguagem porque o PR #23 dá a cada mão uma geração (`_gen: Symbol('mao')` em deal e
    // `Symbol('restaurada')` na partida salva). O `G` solto continua listado, só em simHand: o `const G` de guardedTimeout
    // é local e não o esconde (era o defeito da conta achatada, P3-20-07).
    // Rodada 3 do #23 (P2-23-06): `markAction` renova a geração a cada decisão aceita dentro da mão (`Symbol(kind)`).
    // PR #62: a geração da partida retomada nasce no estado novo (cpuSaveValidate) e a aba que perdeu a partida para outra aba
    // recebe uma geração nova (cpuSaveSuperseded), que anula os temporizadores dela.
    // Rodada 4: quem para a partida sem efeito é cpuSaveHalt (outra aba, aparelho que não deixa invalidar, conta trocada) e
    // cpuSaveLeft (saiu da tela do jogo); cpuSaveSuperseded passou a chamar cpuSaveHalt.
    expect(free.get("Symbol")).toEqual(["cpuSaveHalt", "cpuSaveLeft", "cpuSaveValidate", "deal", "markAction"]);
  });

  it("controle da lista de nomes sem declaração: ela olha o escopo, e a conta achatada da rodada 4 deixava passar o G solto", () => {
    // Cada trecho e os nomes que ficam sem declaração visível de onde são usados (o que o navegador acusaria como ReferenceError).
    const cases: Array<[string, string[]]> = [
      ["function a(){const G=1;return G} function b(){return G.x}", ["G"]], // o caso do PR #23: `const G` local não declara o `G` de b
      ["function a(G){return G} function b(){return G}", ["G"]], // parâmetro
      ["{let G=1;G} G", ["G"]], // bloco
      ["try{}catch(G){G} G", ["G"]], // `catch`
      ["const f=function G(){return G}; f(); G", ["G"]], // nome de função que só vale dentro dela
      ["function a(){function G(){} G()} function b(){G()}", ["G"]], // função declarada dentro de outra
      ["function a(){const G=1;return G} function b(){return {G,ts:1}}", ["G"]], // `{G}` lê a variável, como em saveGameState
      ["function a(){G=1;var G} function b(){var G;return G}", []], // `var` içado: os dois `G` são locais
      ["function b(){return G} var G=1", []], // `var` do arquivo, declarado depois do uso
      ["function b(){return G()} function G(){}", []], // `function` do arquivo
      ["function a(){return arguments.length+undefined}", ["undefined"]], // `arguments` existe; `undefined` conta como de fora
    ];
    for (const [source, expected] of cases) {
      expect([...freeNames("controle.js", source).keys()].sort(), source).toEqual(expected);
      // A conta por escopo nunca lista menos que a achatada (fora `arguments`, que a achatada tomava por solto).
      const scoped = new Set(freeNames("controle.js", source).keys());
      expect(flatFreeNames(parseScript("controle.js", source)).filter(name => !scoped.has(name) && name !== "arguments"), source).toEqual([]);
    }
    // A conta antiga, nos mesmos trechos: os sete primeiros têm um `G` solto e ela não vê nenhum (todos os `G` declarados em
    // algum lugar do arquivo somem da lista). Era este o defeito: no PR #23, o `const G` de guardedTimeout tirava da lista o `G`
    // de saveGameState.
    expect(cases.slice(0, 7).map(([source]) => flatFreeNames(parseScript("controle.js", source)))).toEqual([[], [], [], [], [], [], []]);
    expect(flatFreeNames(parseScript("controle.js", cases[10][0]))).toEqual(["arguments", "undefined"]);

    // O mesmo defeito na conta das funções reatribuídas (`deal = function () {...}`): a de cima deixa de fora os nomes que também são
    // variável ou parâmetro em algum lugar; a por escopo resolve cada gravação para a declaração que o navegador acharia.
    expect(functionReassignments("controle.js", "function f(){} function g(){f=1} function h(f){return f}")).toEqual(["g: f"]); // a de cima não via
    expect(functionReassignments("controle.js", "function f(){} function g(f){f=1;f++;[f]=[2];for(f of [3]);}")).toEqual([]); // `f` é o parâmetro
    expect(functionReassignments("controle.js", "function f(){} function g(){({f}={f:1});[f=2]=[];f+=1}")).toEqual(["g: f", "g: f", "g: f"]);
  });

  it("o armazenamento do aparelho só é usado chamando, e as chaves gravadas e apagadas são exatamente estas", () => {
    // Nunca por referência (`localStorage.setItem.call(...)`, `const s = localStorage.setItem`): sempre o acesso é a própria chamada.
    const notCalled: string[] = [];
    const used: Record<string, number> = {};
    const owners: Record<string, string> = {};
    walk(engine, node => {
      if (!ts.isPropertyAccessExpression(node)) return;
      const base = accessPath(node.expression);
      if (base === null || !/^(?:window\.)?(?:local|session)Storage$/.test(base)) return;
      const call = node.parent;
      if (!ts.isCallExpression(call) || call.expression !== node) {
        notCalled.push(node.getText(engine));
        return;
      }
      if (!/^(?:setItem|removeItem)$/.test(node.name.text)) return;
      const first = call.arguments[0] ? unwrap(call.arguments[0]) : undefined;
      const key = first && ts.isStringLiteralLike(first) ? first.text : `(${first ? ts.SyntaxKind[first.kind] : "nada"}) ${first?.getText(engine)}`;
      const label = `${base.replace(/^window\./, "")}.${node.name.text} ${key}`;
      used[label] = (used[label] ?? 0) + 1;
      if (!(first && ts.isStringLiteralLike(first))) owners[label] = (inside(node, candidate => ts.isFunctionDeclaration(candidate)) as ts.FunctionDeclaration | undefined)?.name?.text ?? "";
    });
    expect(notCalled).toEqual([]);
    // Uma chave nova (ou trocada, como `truco_P6` no lugar de `truco_P5`) quebra aqui para alguém conferir o que a Home lê.
    expect(Object.fromEntries(Object.entries(used).sort(([a], [b]) => a.localeCompare(b)))).toEqual({
      "localStorage.removeItem (Identifier) k": 1, // PR #62 (rodada 3): cpuSaveRemove apaga a gravação da conta
      "localStorage.removeItem truco_local_user": 1,
      "localStorage.removeItem truco_save": 1, // a chave única das rodadas 1 e 2, apagada ao abrir (checkSavedGame)
      "localStorage.setItem (CallExpression) cpuSaveKey(G._owner)": 1, // cpuSaveWrite: a gravação, na chave da conta da partida
      "localStorage.setItem (Identifier) BRACKET_QUEUE_KEY": 1,
      "localStorage.setItem (Identifier) BRACKET_STATE_KEY": 1,
      "localStorage.setItem (Identifier) BRACKET_TITLES_KEY": 1,
      "localStorage.setItem (Identifier) TOURNEY_PRIZES_KEY": 1,
      "localStorage.setItem (Identifier) k": 1, // cpuSaveRemove: a gravação morta, quando o aparelho não deixa apagar (P3-062-R2-01)
      "localStorage.setItem (Identifier) key": 1,
      "localStorage.setItem sb_key": 1,
      "localStorage.setItem sb_url": 1,
      "localStorage.setItem truco_P5": 2,
      "localStorage.setItem truco_auth": 1,
      "localStorage.setItem truco_cfg": 1,
      "localStorage.setItem truco_dark": 1,
      "localStorage.setItem truco_elo": 1,
      "localStorage.setItem truco_hist": 1,
      "localStorage.setItem truco_lang": 1,
      "localStorage.setItem truco_leaderboard": 1,
      "localStorage.setItem truco_local_user": 1,
      "localStorage.setItem truco_ob_done": 1,
      "localStorage.setItem truco_region": 1,
      "localStorage.setItem truco_tips_done": 2,
      "sessionStorage.removeItem truco_active_room": 2,
      "sessionStorage.setItem (Identifier) TOURNAMENT_NOTICE_KEY": 1,
      "sessionStorage.setItem truco_active_room": 4,
    });
    // As três gravações com chave em variável vêm de funções conhecidas, que não têm como chegar a "truco_hist" ou "truco_P5".
    expect(owners).toEqual({
      "localStorage.setItem (Identifier) BRACKET_QUEUE_KEY": "mutateBracketQueue", // `const BRACKET_QUEUE_KEY = 'truco_bracket_pending'` (rodada 3: toda alteração da fila passa por ela)
      "localStorage.setItem (Identifier) BRACKET_STATE_KEY": "saveBracketState", // `const BRACKET_STATE_KEY = 'truco_bracket_state'` (rodada 3)
      "localStorage.setItem (Identifier) BRACKET_TITLES_KEY": "writePendingBracketTitles", // `const BRACKET_TITLES_KEY = 'truco_bracket_titles'` (rodada 5)
      "localStorage.setItem (Identifier) TOURNEY_PRIZES_KEY": "writeTourneyPrizes", // `const TOURNEY_PRIZES_KEY = 'truco_tourney_prizes'`
      "localStorage.setItem (Identifier) key": "markRulesFailureSeen", // marca a falha de regras já vista (o painel do administrador)
      // PR #62 (rodada 3): a partida salva, só na chave da conta (`truco_save:` + id), nunca em "truco_hist" ou "truco_P5".
      "localStorage.removeItem (Identifier) k": "cpuSaveRemove",
      "localStorage.setItem (Identifier) k": "cpuSaveRemove",
      "localStorage.setItem (CallExpression) cpuSaveKey(G._owner)": "cpuSaveWrite",
      "sessionStorage.setItem (Identifier) TOURNAMENT_NOTICE_KEY": "ensureSocket", // avisos de campeonato já mostrados nesta aba (c8e042c, P2-17-15, da main)
    });
    expect(game).toContain(squash("const TOURNEY_PRIZES_KEY = 'truco_tourney_prizes';"));
    // A chave da partida salva: prefixo fixo e id de conta só com letras, números, _ e - (até 64), sem como chegar a outra chave.
    expect(game).toContain(squash("const CPU_SAVE_KEY='truco_save:';"));
    expect(functionBody(game, "cpuSaveKey")).toBe("function cpuSaveKey(owner){return CPU_SAVE_KEY+owner;}");
    expect(functionBody(game, "cpuSaveOwnerOk")).toBe("function cpuSaveOwnerOk(id){return typeof id==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(id);}");
    expect(functionBody(game, "cpuSaveRemove")).toContain("const k=cpuSaveKey(owner);");
    expect(game).toContain(squash("const BRACKET_QUEUE_KEY = 'truco_bracket_pending';"));
    expect(game).toContain(squash("const BRACKET_TITLES_KEY = 'truco_bracket_titles';"));
    expect(game).toContain(squash("const BRACKET_STATE_KEY = 'truco_bracket_state';"));
    expect(game).toContain(squash("const TOURNAMENT_NOTICE_KEY = 'tt_tournament_notices';"));
    expect(game).toContain(squash("return user && user.id ? 'truco_rules_failure_seen_' + user.id : null;")); // a chave de `markRulesFailureSeen`
    // A sala ativa da aba (`truco_active_room`) é gravada em quatro lugares, e todos fazem a mesma coisa: depois de sentar numa mesa,
    // guardar o código dela para a recarga reconectar. Três já existiam na base do PR (recuperar sala em espera, entrar numa sala,
    // criar uma sala); o quarto vem da main (308e3e8, PR #17): sentar na mesa do confronto do campeonato, em `enterTournamentMatch`. Nenhum
    // toca no jogo, no placar, no histórico nem no perfil. A conta por função fixa quem grava, e não só quantos.
    const activeRoomWriters: string[] = [];
    walk(engine, node => {
      if (!ts.isCallExpression(node) || accessPath(node.expression) !== "sessionStorage.setItem") return;
      const first = node.arguments[0] ? unwrap(node.arguments[0]) : undefined;
      if (!(first && ts.isStringLiteralLike(first) && first.text === "truco_active_room")) return;
      activeRoomWriters.push((inside(node, candidate => ts.isFunctionDeclaration(candidate)) as ts.FunctionDeclaration | undefined)?.name?.text ?? "");
    });
    expect(activeRoomWriters.sort()).toEqual(["enterTournamentMatch", "finishRoomJoin", "recoverWaitingRoom", "socketCreateRoom"]);
  });
});

describe("o resto do cliente e o que ele serve ao navegador: portas que mexeriam no jogo, no armazenamento ou no histórico", () => {
  // Segunda caça adversarial da rodada 3. Estes testes leem os OUTROS arquivos do cliente (o jogo está nos de cima) e travam o que
  // eles são hoje: quem mexer aqui precisa rever MAX_AWARD e estas listas. O que não fecham, e é dito: um arquivo novo escrito
  // para esconder uma gravação (nome montado em outra variável, por exemplo) não é visto por nenhum teste de texto; o que protege
  // a Home disso é a regra do placar, que não depende do jogo (126 finais possíveis), e a revisão do PR.
  const root = process.cwd();
  const codeFiles: string[] = [];
  const collectFiles = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = resolve(dir, entry.name);
      if (entry.isDirectory()) collectFiles(full);
      else if (/\.test\.[cm]?[jt]sx?$/.test(entry.name) || full === resolve(root, "client/public/game-runtime.js")) continue;
      else if (/\.[cm]?[jt]sx?$/.test(entry.name)) codeFiles.push(full);
    }
  };
  for (const dir of ["client/src", "client/public", "shared"]) collectFiles(resolve(root, dir));
  codeFiles.push(resolve(root, "vite.config.ts"));
  const sources = new Map<string, ts.SourceFile>();
  for (const file of codeFiles) {
    const kind = /\.tsx$/.test(file) ? ts.ScriptKind.TSX : /\.[cm]?js$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
    sources.set(relative(root, file), parseScript(file, readFileSync(file, "utf8"), kind));
  }
  const each = (visit: (node: ts.Node, file: string, source: ts.SourceFile) => void): void => {
    for (const [file, source] of sources) walk(source, node => visit(node, file, source));
  };
  const sortedObject = (table: Record<string, number>): Record<string, number> =>
    Object.fromEntries(Object.entries(table).sort(([a], [b]) => a.localeCompare(b)));

  it("o armazenamento do aparelho só é tocado por estes arquivos, cada um com a mesma quantidade de menções de hoje", () => {
    expect(sources.size).toBeGreaterThan(80);
    const mentions: Record<string, number> = {};
    each((node, file, source) => {
      if (ts.isIdentifier(node) && /^(?:localStorage|sessionStorage|indexedDB|caches|openDatabase)$/.test(node.text)) mentions[file] = (mentions[file] ?? 0) + 1;
      if (ts.isPropertyAccessExpression(node) && node.name.text === "cookie" && /^(?:window\.)?document$/.test(node.expression.getText(source))) mentions[file] = (mentions[file] ?? 0) + 1;
    });
    expect(sortedObject(mentions)).toEqual({
      "client/src/_core/hooks/useAuth.ts": 1,
      "client/src/components/DashboardLayout.tsx": 2,
      "client/src/components/ui/sidebar.tsx": 1,
      "client/src/contexts/ThemeContext.tsx": 2,
      "client/src/game/cards.ts": 1,
      "client/src/game/marcador.ts": 10, // marcador de pontos das cartas reais: só o placar (banco IndexedDB truco_marcador, transação readwrite; sem ele, a chave truco_marcador_v1 do localStorage, que também traz o placar das versões anteriores) e o pedido pendente do login (truco_marcador_pendente, sessionStorage); não toca no jogo
      "client/src/game/homeLive.ts": 1, // o único `window.localStorage.getItem(key)` da Home: só lê
      "client/src/pwa/installPrompt.ts": 1, // só a chave truco_pwa_install_snooze_until (convite de instalar fechado)
    });
  });

  it("nenhum arquivo do cliente usa reflexão, código como texto ou troca de protótipo; os poucos usos legítimos estão listados", () => {
    const banned = new Set([
      "Reflect", "Function", "eval", "constructor", "__proto__", "getPrototypeOf", "setPrototypeOf", "defineProperty", "defineProperties",
      "getOwnPropertyDescriptor", "getOwnPropertyDescriptors", "Proxy", "respondWith", "valueOf", "importScripts", "execScript", "Storage",
      "__defineGetter__", "__defineSetter__", "__lookupGetter__", "__lookupSetter__", "globalThis", "prototype",
    ]);
    const found: Record<string, number> = {};
    each((node, file) => {
      if (ts.isIdentifier(node) && banned.has(node.text)) found[`${file}: ${node.text}`] = (found[`${file}: ${node.text}`] ?? 0) + 1;
    });
    expect(sortedObject(found)).toEqual({
      "client/public/__manus__/debug-collector.js: prototype": 6, // o coletor de depuração do Manus (fora do jogo)
      "client/src/main.tsx: globalThis": 1, // `globalThis.fetch(...)` do cliente de rede
      "shared/gameEngine.ts: globalThis": 1, // `globalThis.crypto.getRandomValues` do baralho
      "shared/shopCatalog.ts: prototype": 1, // `Object.prototype.hasOwnProperty`
    });
  });

  it("nenhum arquivo do cliente monta um nome em tempo de execução para chegar a outro objeto, campo ou função", () => {
    const hits: string[] = [];
    each((node, file, source) => {
      const note = (what: ts.Node): void => void hits.push(`${file}: ${what.getText(source).slice(0, 80)}`);
      if (ts.isElementAccessExpression(node)) {
        const key = unwrap(node.argumentExpression);
        // Chave feita de texto somado, de modelo com expressão, de `join`/`concat`, de `fromCharCode`, ou um nome vigiado entre aspas.
        const built =
          (ts.isBinaryExpression(key) && key.operatorToken.kind === ts.SyntaxKind.PlusToken && (ts.isStringLiteralLike(unwrap(key.left)) || ts.isStringLiteralLike(unwrap(key.right)))) ||
          ts.isTemplateExpression(key) ||
          (ts.isCallExpression(key) && /(?:join|concat|fromCharCode|replace|toLowerCase|toUpperCase)$/.test(key.expression.getText(source))) ||
          (ts.isStringLiteralLike(key) && /^(?:constructor|__proto__|prototype|Storage|TT_[A-Za-z]+|endGame|saveMatchHistory|truco_hist|truco_P5)$/.test(key.text));
        if (built) note(node);
      }
      // Nome de campo calculado em literal de objeto (`{ ["TT_" + "TP"]: ... }`) e nome montado por `join` de uma lista de pedaços.
      // (Um nome calculado só a partir de uma variável, `{ [player]: x }`, é comum nos motores e não é montagem aqui.)
      if (ts.isComputedPropertyName(node)) {
        const expression = unwrap(node.expression);
        if (ts.isBinaryExpression(expression) || ts.isTemplateExpression(expression) || ts.isCallExpression(expression) || ts.isConditionalExpression(expression)) note(node);
      }
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "join") {
        const list = unwrap(node.expression.expression);
        if (ts.isArrayLiteralExpression(list) && list.elements.length > 1 && list.elements.every(item => ts.isStringLiteralLike(item))) note(node);
      }
      if (ts.isCallExpression(node) && /(?:^|\.)fromCharCode$|(?:^|\.)fromCodePoint$/.test(node.expression.getText(source))) note(node);
    });
    expect(hits).toEqual([]);
  });

  it("o Vale Quatro, a meta e o carregador do jogo: nada muda o que o motor compartilhado calcula, só de acordo com o navegador", () => {
    // A tabela de pontos do truco, pelas chaves e pelos valores (uma lista de valores sozinha não vê chaves deslocadas).
    expect(TRUCO_POINTS).toEqual({ 1: 1, 2: 2, 3: 3, 4: 4 });
    expect(Object.keys(TRUCO_POINTS)).toEqual(["1", "2", "3", "4"]);
    expect(Object.getOwnPropertyNames(TRUCO_POINTS)).toEqual(["1", "2", "3", "4"]);
    expect(TARGET_1V1).toBe(18);
    // O motor compartilhado dá o mesmo resultado em qualquer ambiente: não consulta janela, documento, navegador nem armazenamento.
    const engineFile = sources.get("shared/gameEngine.ts") as ts.SourceFile;
    const environment: string[] = [];
    walk(engineFile, node => {
      if (ts.isIdentifier(node) && /^(?:window|document|navigator|localStorage|sessionStorage|location|process|self)$/.test(node.text)) environment.push(node.text);
    });
    expect(environment).toEqual([]);
    // Ninguém escreve nessas tabelas de dentro do próprio arquivo, por nome ou por colchetes (`TRUCO_POINTS[4] = 9`).
    expect(writeTargets(engineFile).filter(item => item.path !== null && /^(?:TRUCO_POINTS|TARGET_1V1|TT_TP|TT_TN)(?:[.[]|$)/.test(item.path))).toEqual([]);

    // O carregador põe o jogo na página por `script.src` e só: não busca o texto para reescrevê-lo nem executa texto.
    const loader = sources.get("client/src/game/legacyRuntime.ts") as ts.SourceFile;
    const loaderNames: string[] = [];
    walk(loader, node => {
      if (ts.isIdentifier(node) && /^(?:fetch|eval|Function|Blob|createObjectURL|innerHTML|outerHTML|insertAdjacentHTML|text|textContent|innerText|split|replace|join|XMLHttpRequest)$/.test(node.text)) loaderNames.push(node.text);
    });
    expect(loaderNames).toEqual([]);
    expect(loader.getText()).toContain('script.src = "/game-runtime.js";');
    // A configuração de build não mexe no jogo depois de copiado: os ganchos são só estes dois e o jogo nem aparece no arquivo.
    const hooks: string[] = [];
    walk(sources.get("vite.config.ts") as ts.SourceFile, node => {
      if (ts.isIdentifier(node) && /^(?:closeBundle|writeBundle|generateBundle|renderChunk|transform|load|resolveId|buildStart|buildEnd|handleHotUpdate|configResolved|configurePreviewServer|transformIndexHtml|configureServer)$/.test(node.text)) hooks.push(node.text);
    });
    expect(hooks.sort()).toEqual(["configureServer", "transformIndexHtml"]);
    expect(readFileSync(resolve(root, "vite.config.ts"), "utf8")).not.toMatch(/game-runtime/);
  });

  it("a Home só lê o aparelho e só escreve na tela: toda gravação do módulo, listada", () => {
    const home = sources.get("client/src/game/homeLive.ts") as ts.SourceFile;
    const written: Record<string, number> = {};
    for (const item of writeTargets(home)) {
      const label = `${item.path ?? "(sem caminho)"}:${item.via}`;
      written[label] = (written[label] ?? 0) + 1;
    }
    // Só variáveis do próprio módulo (`frame`, `stopped`, `midnight`, `parsed`, `level`), o modelo que ele mesmo monta (`model.*`) e os
    // três campos da tela que ele escreve (`textContent`, `hidden`, a largura da barra). Nada em `window`, `document`, `localStorage`,
    // nem em campo com nome do jogo: uma gravação nova (ou um apelido do armazenamento com `area.truco_hist = ...`) quebra aqui.
    expect(sortedObject(written)).toEqual({
      "frame:assign": 2,
      "level:update": 2,
      "midnight:assign": 2,
      "model.guest:assign": 1,
      "model.helloName:assign": 1,
      "model.last:assign": 1,
      "model.stats:assign": 1,
      "model.xp:assign": 1,
      "node.hidden:assign": 1,
      "node.textContent:assign": 1,
      "nodes.xpFill.style.width:assign": 1,
      "parsed:assign": 2,
      "stopped:assign": 1,
    });
    // E as chamadas que mudariam a página, o armazenamento ou a rede: só os atributos `data-res` e `data-ico` dos próprios nós da última partida.
    const effects: string[] = [];
    walk(home, node => {
      if (ts.isCallExpression(node) && /(?:^|\.)(?:setAttribute|setItem|removeItem|clear|dispatchEvent|postMessage|appendChild|insertAdjacentHTML|replaceChildren|remove|append|prepend|fetch|sendBeacon|open|write)$/.test(node.expression.getText(home))) {
        effects.push(`${node.expression.getText(home)}(${node.arguments[0]?.getText(home) ?? ""})`);
      }
    });
    // `data-ico` (PR #21): o ícone gaúcho do adversário no próprio nó do avatar da última partida.
    expect(effects).toEqual(['nodes.lastResult.setAttribute("data-res")', 'nodes.lastAvatar?.setAttribute("data-ico")']);
    // O armazenamento aparece uma só vez, como leitura direta, sem apelido: `window.localStorage.getItem(key)`.
    const uses: string[] = [];
    walk(home, node => {
      if (ts.isIdentifier(node) && node.text === "localStorage") uses.push(node.parent.parent.parent.getText(home));
    });
    expect(uses).toEqual(["window.localStorage.getItem(key)"]);
  });

  it("o service worker só cuida de notificações: não intercepta nem reescreve nenhuma resposta, o jogo chega como está", () => {
    const worker = sources.get("client/public/sw.js") as ts.SourceFile;
    const events: string[] = [];
    const names = new Set<string>();
    walk(worker, node => {
      if (ts.isCallExpression(node) && accessPath(node.expression) === "self.addEventListener" && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) events.push(node.arguments[0].text);
      if (ts.isIdentifier(node)) names.add(node.text);
    });
    expect(events).toEqual(["install", "activate", "push", "notificationclick"]);
    for (const forbidden of ["fetch", "respondWith", "caches", "importScripts", "Response", "XMLHttpRequest", "eval", "Function"]) expect(names.has(forbidden), forbidden).toBe(false);
  });

  it("a página e a marcação do jogo não têm script de fora nem botão que chame o jogo por baixo: o texto dos onclick, já decodificado", () => {
    // A página: só o script que carrega o aplicativo, por arquivo (nada embutido no texto da página).
    const page = readFileSync(resolve(root, "client/index.html"), "utf8");
    expect([...page.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)].map(match => [match[1].trim(), match[2].trim()])).toEqual([['type="module" src="/src/main.tsx"', ""]]);
    expect(page).not.toMatch(/\son[a-z]+\s*=/i);
    // A marcação: nenhum `<script`, `javascript:`, `<iframe`, `srcdoc`...; e nenhum manipulador (onclick, oninput...) mexe no placar, no perfil, no
    // armazenamento ou no fim da partida, nem escreve o nome por entidade (`end&#71;ame`), que o navegador decodifica antes de executar.
    expect(legacyMarkup).not.toMatch(/<script|javascript:|<iframe|<object|<embed|srcdoc|<base\b|http-equiv=/i);
    const decode = (text: string): string =>
      text
        .replace(/&#x([0-9a-f]+);?/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
        .replace(/&#(\d+);?/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&amp;/g, "&");
    const handlers = [...legacyMarkup.matchAll(/\son([a-z]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)].map(match => ({ event: match[1], raw: match[2] ?? match[3], code: decode(match[2] ?? match[3]) }));
    expect(handlers.length).toBeGreaterThan(100);
    expect(handlers.filter(item => item.raw !== item.code).map(item => item.raw)).toEqual([]); // nenhum com entidade: o que está escrito é o que roda
    const wanted = /TT_[A-Za-z]+|endGame|saveMatchHistory|saveGameState|checkSavedGame|applyNetMove|loadLocalHistory|\bsaveP\b|truco_|localStorage|sessionStorage|\beval\b|Function|constructor|__proto__|\.score\b|\bscore\b/;
    expect(handlers.filter(item => wanted.test(item.code)).map(item => item.code)).toEqual([]);
  });
});

describe("ligar na Home montada", () => {

  it("o código do módulo, lido pela árvore, só importa as constantes do jogo e só lê o armazenamento", () => {
    const file = resolve(process.cwd(), "client/src/game/homeLive.ts");
    const tree = parseScript(file, readFileSync(file, "utf8"), ts.ScriptKind.TS);
    // Uma só importação: nada de módulo auxiliar que grave por ele (a leitura seguinte só vale para este arquivo).
    expect(tree.statements.filter(ts.isImportDeclaration).map(item => item.moduleSpecifier.getText(tree))).toEqual(['"@shared/gameEngine"']);
    const names: string[] = [];
    const texts: string[] = [];
    const brackets: string[] = [];
    const dynamic: string[] = [];
    const windowMembers = new Set<string>();
    walk(tree, node => {
      if (ts.isIdentifier(node)) names.push(node.text);
      if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) texts.push(node.text);
      if (ts.isElementAccessExpression(node) && !ts.isNumericLiteral(node.argumentExpression)) brackets.push(node.getText(tree));
      if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
        dynamic.push(node.getText(tree));
      }
      if (ts.isPropertyAccessExpression(node) && accessPath(node.expression) === "window") windowMembers.add(node.name.text);
    });
    // Nada que grave, apague, fale com a rede ou execute texto: nem como nome, nem como texto, nem montado por colchetes.
    const forbidden = /^(?:setItem|removeItem|clear|sessionStorage|indexedDB|cookie|fetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon|navigator|eval|Function|postMessage|importScripts|Worker|SharedWorker|globalThis|Reflect|Proxy|require|open|write|writeln|execCommand|location)$/;
    expect(names.filter(name => forbidden.test(name))).toEqual([]);
    expect(texts.filter(text => forbidden.test(text) || /localStorage|cookie/i.test(text))).toEqual([]);
    expect(brackets).toEqual([]); // `window["local" + "Storage"]` e parentes: só se indexa com número (`points[1]`)
    expect(dynamic).toEqual([]);
    // O armazenamento do aparelho é lido num só lugar, por `getItem`; a janela só serve a ele e aos quadros de desenho.
    expect(names.filter(name => name === "localStorage")).toHaveLength(1);
    expect(names.filter(name => name === "getItem")).toHaveLength(1);
    expect([...windowMembers].sort()).toEqual(["cancelAnimationFrame", "localStorage", "requestAnimationFrame"]);
  });
});
