import { readdirSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { Script } from "node:vm";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TARGET_1V1, TRUCO_POINTS } from "@shared/gameEngine";
import { CHARS } from "./characters";
import { legacyMarkup } from "./legacyMarkup";
import {
  dayLabel,
  homeModel,
  installHomeLive,
  isPossibleFinalScore,
  levelOf,
  msUntilNextDay,
  paint,
  parseLastMatch,
  parseProfile,
  winRate,
  xpProgress,
  type HomeInput,
  type HomeNodes,
  type Paintable,
  type StoredRead,
} from "./homeLive";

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

/** A conta de nível do jogo, copiada como está no runtime. */
function runtimeLevel(xp: number): number {
  let l = 1;
  while (300 * l * l <= xp) l++;
  return l;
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

function allNodes() {
  return {
    helloName: node("vivente"),
    xpBox: node(),
    xpFill: node(),
    xpText: node(),
    statsBox: node(),
    wins: node("0"),
    winsLabel: node("vitórias"),
    rate: node("—"),
    streak: node("0"),
    streakLabel: node("seguidas"),
    lastBox: node(),
    lastWhen: node("Última contra os gaudérios"),
    lastScore: node(),
    lastResult: node(),
    lastVersus: node(),
    lastAvatar: node(),
    guest: node(),
  } satisfies HomeNodes;
}

const NOON = new Date(2026, 10, 20, 12, 0, 0).getTime();

/** Leitura que deu certo; `null` é "nada guardado neste aparelho". */
const stored = (raw: string | null): StoredRead => ({ readable: true, raw });
/** O navegador não deixou ler. */
const UNREADABLE: StoredRead = { readable: false };

const PROFILE = JSON.stringify({ name: "Peão", xp: 750, wins: 7, games: 10, streak: 3 });
const HISTORY = JSON.stringify([
  { ts: NOON - 3_600_000, charName: "Gauchão", charAv: "🤠", score: "12×8", result: "win", duration: 300 },
]);

/**
 * `profileRaw` e `historyRaw` são só atalho dos testes para uma leitura que
 * deu certo; o módulo recebe `profile` e `history`.
 */
function input(over: Partial<HomeInput> & { profileRaw?: string | null; historyRaw?: string | null } = {}): HomeInput {
  const { profileRaw, historyRaw, ...rest } = over;
  return {
    logged: true,
    accountName: "Maria da Silva",
    levelText: "2",
    winsText: "7v",
    profile: stored(profileRaw === undefined ? PROFILE : profileRaw),
    history: stored(historyRaw === undefined ? HISTORY : historyRaw),
    now: NOON,
    ...rest,
  };
}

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

  it("dá o mesmo nível que o jogo nos limites", () => {
    expect(levelOf(0)).toBe(1);
    expect(levelOf(299)).toBe(1);
    expect(levelOf(300)).toBe(2);
    expect(levelOf(1199)).toBe(2);
    expect(levelOf(1200)).toBe(3);
  });

  it("dá o mesmo nível que o jogo em toda a faixa de XP plausível", () => {
    for (let xp = 0; xp <= 60_000; xp += 7) expect(levelOf(xp)).toBe(runtimeLevel(xp));
    for (let level = 1; level <= 400; level++) {
      const edge = 300 * level * level;
      expect(levelOf(edge - 1)).toBe(runtimeLevel(edge - 1));
      expect(levelOf(edge)).toBe(runtimeLevel(edge));
    }
  });

  it("não trava nem inventa nível com XP absurdo", () => {
    expect(levelOf(-5)).toBe(1);
    expect(levelOf(Number.NaN)).toBe(1);
    expect(levelOf(Number.POSITIVE_INFINITY)).toBe(1);
    expect(levelOf(1_000_000_000)).toBe(runtimeLevel(1_000_000_000));
  });

  it("calcula quanto do nível já foi andado", () => {
    expect(xpProgress(0)).toEqual({ level: 1, pct: 0, missing: 300 });
    expect(xpProgress(750)).toEqual({ level: 2, pct: 50, missing: 450 });
    expect(xpProgress(1199)).toEqual({ level: 2, pct: 100, missing: 1 });
    expect(xpProgress(1200)).toEqual({ level: 3, pct: 0, missing: 1500 });
  });

  it("a barra arredonda para o inteiro mais perto (nem sempre para cima, nem sempre para baixo)", () => {
    // 1/300 = 0,33% -> 0; 2/300 = 0,67% -> 1; 298/300 = 99,33% -> 99; 299/300 = 99,67% -> 100.
    expect(xpProgress(1).pct).toBe(0);
    expect(xpProgress(2).pct).toBe(1);
    expect(xpProgress(298).pct).toBe(99);
    expect(xpProgress(299).pct).toBe(100);
    // Em toda a faixa plausível, contra a conta feita à parte com o nível do jogo. Nunca dá metade exata
    // (a largura de cada nível é 300 vezes um número ímpar), então o arredondamento não tem empate.
    for (let xp = 0; xp <= 60_000; xp++) {
      const level = runtimeLevel(xp);
      const floor = 300 * (level - 1) * (level - 1);
      const ceil = 300 * level * level;
      expect(xpProgress(xp), `xp ${xp}`).toEqual({ level, pct: Math.round(((xp - floor) * 100) / (ceil - floor)), missing: ceil - xp });
    }
  });
});

describe("perfil guardado no aparelho", () => {
  it("sem nada guardado, vale o perfil inicial do jogo", () => {
    expect(parseProfile(null)).toEqual({ xp: 0, wins: 0, games: 0, streak: 0 });
    expect(parseProfile(undefined)).toEqual({ xp: 0, wins: 0, games: 0, streak: 0 });
    expect(parseProfile("")).toEqual({ xp: 0, wins: 0, games: 0, streak: 0 });
    expect(parseProfile("{}")).toEqual({ xp: 0, wins: 0, games: 0, streak: 0 });
  });

  it("lê os números que o jogo grava", () => {
    expect(parseProfile(JSON.stringify({ xp: 750, wins: 7, games: 10, streak: 3, coins: 99 }))).toEqual({
      xp: 750,
      wins: 7,
      games: 10,
      streak: 3,
    });
  });

  it("recusa qualquer coisa fora do esperado", () => {
    expect(parseProfile("{não é json")).toBeNull();
    expect(parseProfile("null")).toBeNull();
    expect(parseProfile("[1,2]")).toBeNull();
    expect(parseProfile('"texto"')).toBeNull();
    expect(parseProfile(JSON.stringify({ xp: -1 }))).toBeNull();
    expect(parseProfile(JSON.stringify({ xp: 1.5 }))).toBeNull();
    expect(parseProfile(JSON.stringify({ wins: "7" }))).toBeNull();
    expect(parseProfile(JSON.stringify({ games: null, wins: 0 }))).toEqual({ xp: 0, wins: 0, games: 0, streak: 0 });
    expect(parseProfile(JSON.stringify({ streak: 1e12 }))).toBeNull();
    // Um BOM na frente quebra o JSON (o jogo não grava assim): não se tenta consertar. É escrito com a escapada, não com o caractere solto.
    expect(parseProfile(`\uFEFF${JSON.stringify({ xp: 10, wins: 1, games: 1 })}`)).toBeNull();
    expect(parseProfile(JSON.stringify({ xp: 10, wins: 1, games: 1 }))).not.toBeNull();
  });

  it("campo que existe e não é número é recusado, mesmo quando 'vale falso' (texto vazio, false)", () => {
    // Só campo que falta (ou null) vale zero. Texto vazio e false são campos presentes e errados: o perfil inteiro é recusado,
    // em cada um dos cinco campos (um `||` no lugar do `??` aceitaria todos como zero).
    for (const field of ["xp", "wins", "games", "streak", "losses"]) {
      for (const odd of ["", false, "0", true, [], {}]) {
        expect(parseProfile(JSON.stringify({ [field]: odd })), `${field}: ${JSON.stringify(odd)}`).toBeNull();
      }
      expect(parseProfile(JSON.stringify({ [field]: 0 })), field).toEqual({ xp: 0, wins: 0, games: 0, streak: 0 });
      expect(parseProfile(JSON.stringify({ [field]: null })), field).toEqual({ xp: 0, wins: 0, games: 0, streak: 0 });
    }
  });

  it("o teto de 1 bilhão vale em cada campo: no limite passa, um acima não", () => {
    const BILLION = 1_000_000_000;
    // xp: sozinho, sem depender de outro campo.
    expect(parseProfile(JSON.stringify({ xp: BILLION }))).toEqual({ xp: BILLION, wins: 0, games: 0, streak: 0 });
    expect(parseProfile(JSON.stringify({ xp: BILLION + 1 }))).toBeNull();
    expect(parseProfile(JSON.stringify({ xp: 1e21 }))).toBeNull();
    expect(parseProfile(JSON.stringify({ xp: Number.MAX_SAFE_INTEGER }))).toBeNull();
    // games, wins, streak e losses no limite (as contas entre eles fecham) passam; um acima de qualquer um, não.
    const top = { xp: 0, wins: BILLION, games: BILLION, streak: BILLION, losses: 0 };
    expect(parseProfile(JSON.stringify(top))).toEqual({ xp: 0, wins: BILLION, games: BILLION, streak: BILLION });
    expect(parseProfile(JSON.stringify({ ...top, games: BILLION + 1 }))).toBeNull();
    expect(parseProfile(JSON.stringify({ ...top, games: BILLION + 1, wins: BILLION + 1, streak: BILLION + 1 }))).toBeNull();
    expect(parseProfile(JSON.stringify({ xp: 0, wins: 0, games: BILLION, streak: 0, losses: BILLION }))).toEqual({
      xp: 0,
      wins: 0,
      games: BILLION,
      streak: 0,
    });
    expect(parseProfile(JSON.stringify({ xp: 0, wins: 0, games: BILLION + 1, streak: 0, losses: BILLION + 1 }))).toBeNull();
    expect(parseProfile(JSON.stringify({ xp: 0, wins: 0, games: Number.MAX_SAFE_INTEGER, streak: 0, losses: 0 }))).toBeNull();
    // A contagem de vitórias e o aproveitamento também respeitam o mesmo teto.
    expect(winRate(BILLION, BILLION)).toBe(100);
    expect(winRate(BILLION + 1, BILLION + 1)).toBeNull();
  });

  it("recusa perfil que se contradiz: o jogo nunca grava assim", () => {
    // O exemplo do parecer: 50 vitórias seguidas sem nenhuma vitória.
    expect(parseProfile(JSON.stringify({ xp: 0, wins: 0, games: 2, streak: 50 }))).toBeNull();
    // Mais vitórias do que partidas.
    expect(parseProfile(JSON.stringify({ xp: 600, wins: 5, games: 4, streak: 0 }))).toBeNull();
    expect(parseProfile(JSON.stringify({ wins: 1 }))).toBeNull();
    expect(parseProfile(JSON.stringify({ xp: 120, wins: 1, games: 1, streak: 2 }))).toBeNull();
    // Sequência acima das vitórias.
    expect(parseProfile(JSON.stringify({ xp: 540, wins: 3, games: 5, streak: 4 }))).toBeNull();
    // Sequência positiva sem vitória, mesmo sem partida nenhuma.
    expect(parseProfile(JSON.stringify({ streak: 1 }))).toBeNull();
    expect(parseProfile(JSON.stringify({ xp: 30, wins: 0, games: 1, streak: 1 }))).toBeNull();
    // Vitórias mais derrotas acima das partidas, ou derrotas que não são número.
    expect(parseProfile(JSON.stringify({ xp: 300, wins: 2, losses: 3, games: 4, streak: 0 }))).toBeNull();
    expect(parseProfile(JSON.stringify({ wins: 0, losses: -1, games: 4 }))).toBeNull();
    expect(parseProfile(JSON.stringify({ wins: 0, losses: "2", games: 4 }))).toBeNull();
  });

  it("aceita todo perfil que o jogo grava, inclusive nos limites", () => {
    // Aparelho novo e perfil inicial gravado pelo jogo (com os campos extras dele).
    expect(parseProfile(JSON.stringify({ name: "Peão", wins: 0, losses: 0, games: 0, xp: 0, coins: 0, streak: 0, bestStreak: 0 }))).toEqual({
      xp: 0,
      wins: 0,
      games: 0,
      streak: 0,
    });
    // Só derrotas; só vitórias; vitórias e derrotas somando as partidas; sequência igual às vitórias.
    expect(parseProfile(JSON.stringify({ xp: 90, wins: 0, losses: 3, games: 3, streak: 0 }))).not.toBeNull();
    expect(parseProfile(JSON.stringify({ xp: 360, wins: 3, losses: 0, games: 3, streak: 3 }))).not.toBeNull();
    expect(parseProfile(JSON.stringify({ xp: 570, wins: 4, losses: 3, games: 7, streak: 1, bestStreak: 4 }))).not.toBeNull();
    // Perfil antigo, sem o campo de derrotas e sem o de melhor sequência.
    expect(parseProfile(JSON.stringify({ xp: 240, wins: 2, games: 2, streak: 2 }))).not.toBeNull();
  });

  it("todo perfil que a conta do jogo produz passa, em qualquer sequência de partidas", () => {
    // A mesma conta do endGame do jogo, repetida para sequências variadas de vitórias e derrotas.
    let seed = 12345;
    const next = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    for (let run = 0; run < 300; run++) {
      const profile = { xp: 0, wins: 0, losses: 0, games: 0, streak: 0, bestStreak: 0, coins: 0 };
      const hasPass = next() < 0.3;
      const rounds = Math.floor(next() * 120);
      for (let round = 0; round < rounds; round++) {
        const won = next() < 0.55;
        profile.games++;
        if (won) {
          profile.wins++;
          profile.streak++;
          profile.bestStreak = Math.max(profile.bestStreak, profile.streak);
        } else {
          profile.losses++;
          profile.streak = 0;
        }
        profile.xp += won ? 120 + (hasPass ? 60 : 0) : 30;
        const read = parseProfile(JSON.stringify(profile));
        expect(read, JSON.stringify(profile)).toEqual({
          xp: profile.xp,
          wins: profile.wins,
          games: profile.games,
          streak: profile.streak,
        });
      }
    }
  });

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

  it("aproveitamento só existe quando a conta fecha", () => {
    expect(winRate(7, 10)).toBe(70);
    expect(winRate(1, 3)).toBe(33);
    expect(winRate(0, 4)).toBe(0);
    expect(winRate(0, 0)).toBeNull();
    expect(winRate(5, 4)).toBeNull();
    expect(winRate(-1, 4)).toBeNull();
    expect(winRate(1.5, 4)).toBeNull();
  });
});

describe("última partida", () => {
  const ok = { ts: NOON, charName: "Gauchão", charAv: "🤠", score: "12×8", result: "win" };

  it("lê a entrada mais nova do histórico", () => {
    expect(parseLastMatch(JSON.stringify([ok, { ...ok, charName: "Prenda" }]))).toEqual({
      ts: NOON,
      charName: "Gauchão",
      charAv: "🤠",
      mine: 12,
      theirs: 8,
      won: true,
    });
    expect(parseLastMatch(JSON.stringify([{ ...ok, result: "lose", score: "3×12" }]))?.won).toBe(false);
  });

  it("usa o avatar padrão quando o guardado não serve", () => {
    expect(parseLastMatch(JSON.stringify([{ ...ok, charAv: 7 }]))?.charAv).toBe("🤠");
    expect(parseLastMatch(JSON.stringify([{ ...ok, charAv: "<img src=x onerror=alert(1)>" }]))?.charAv).toBe("🤠");
  });

  it("recusa histórico vazio, quebrado ou adulterado", () => {
    expect(parseLastMatch(null)).toBeNull();
    expect(parseLastMatch("")).toBeNull();
    expect(parseLastMatch("[]")).toBeNull();
    expect(parseLastMatch("{}")).toBeNull();
    expect(parseLastMatch("[quebrado")).toBeNull();
    expect(parseLastMatch(JSON.stringify([{ ...ok, score: "12x8" }]))).toBeNull();
    expect(parseLastMatch(JSON.stringify([{ ...ok, score: "123×8" }]))).toBeNull();
    expect(parseLastMatch(JSON.stringify([{ ...ok, result: "draw" }]))).toBeNull();
    expect(parseLastMatch(JSON.stringify([{ ...ok, ts: "ontem" }]))).toBeNull();
    expect(parseLastMatch(JSON.stringify([{ ...ok, charName: "" }]))).toBeNull();
    expect(parseLastMatch(JSON.stringify([{ ...ok, charName: "x".repeat(41) }]))).toBeNull();
    // Instante que nenhuma data aceita: melhor não mostrar a partida.
    expect(parseLastMatch(JSON.stringify([{ ...ok, ts: 1e16 }]))).toBeNull();
    expect(parseLastMatch(JSON.stringify([{ ...ok, ts: 8.64e15 }]))).not.toBeNull();
  });

  it("recusa placar e resultado que se contradizem", () => {
    const entry = (score: string, result: string) => JSON.stringify([{ ...ok, score, result }]);
    // O exemplo do parecer: 0×12 gravado como vitória.
    expect(parseLastMatch(entry("0×12", "win"))).toBeNull();
    expect(parseLastMatch(entry("12×0", "lose"))).toBeNull();
    // Quem venceu precisa ter mais pontos que o outro.
    expect(parseLastMatch(entry("8×12", "win"))).toBeNull();
    expect(parseLastMatch(entry("12×8", "lose"))).toBeNull();
    expect(parseLastMatch(entry("12×12", "win"))).toBeNull();
    expect(parseLastMatch(entry("12×12", "lose"))).toBeNull();
    // E a meta do jogo é 12: abaixo disso ninguém ganha.
    expect(parseLastMatch(entry("11×4", "win"))).toBeNull();
    expect(parseLastMatch(entry("4×11", "lose"))).toBeNull();
    expect(parseLastMatch(entry("0×0", "win"))).toBeNull();
  });

  it("nome, avatar e horário: cada limite, de um lado e do outro", () => {
    const one = (over: Record<string, unknown>) => parseLastMatch(JSON.stringify([{ ...ok, ...over }]));
    // Nome: de 1 a 40 unidades de texto, medidas ANTES de tirar os espaços das pontas; só espaço (de qualquer tipo) não vale.
    expect(one({ charName: "a" })?.charName).toBe("a");
    expect(one({ charName: "a".repeat(40) })?.charName).toHaveLength(40);
    expect(one({ charName: "a".repeat(41) })).toBeNull();
    expect(one({ charName: ` ${"a".repeat(38)} ` })?.charName).toBe("a".repeat(38)); // 40 no total
    expect(one({ charName: ` ${"a".repeat(39)} ` })).toBeNull(); // 41 no total, mesmo que 39 depois de aparar
    for (const blank of [" ", "   ", "\t", "\n", "\r\n", " ", "　", "﻿", " \t\n "]) {
      expect(one({ charName: blank }), JSON.stringify(blank)).toBeNull();
    }
    for (const bad of [1, 0, true, false, null, ["a"], { a: 1 }]) {
      expect(() => one({ charName: bad }), JSON.stringify(bad)).not.toThrow();
      expect(one({ charName: bad }), JSON.stringify(bad)).toBeNull();
    }
    expect(parseLastMatch(JSON.stringify([{ ...ok, charName: undefined }]))).toBeNull();
    // Avatar: de 1 a 12 unidades de texto (o jogo grava emoji, de 2 a 7); fora disso, ou sem ser texto, vale o padrão.
    for (const good of ["🤠", "x".repeat(5), "🧑🏿‍🌾", "x".repeat(12)]) {
      expect(one({ charAv: good })?.charAv, JSON.stringify(good)).toBe(good);
    }
    for (const bad of ["", "x".repeat(13), "x".repeat(40), 7, null, true, ["🤠"], { length: 2 }, { 0: "a", length: 1 }]) {
      expect(() => one({ charAv: bad }), JSON.stringify(bad)).not.toThrow();
      expect(one({ charAv: bad })?.charAv, JSON.stringify(bad)).toBe("🤠");
    }
    const { charAv: _omitted, ...withoutAvatar } = ok;
    expect(parseLastMatch(JSON.stringify([withoutAvatar]))?.charAv).toBe("🤠");
    // Horário: número finito, maior que zero e que um Date aceite (até 8,64e15); outro tipo, ou fora disso, não vale.
    expect(one({ ts: 1 })?.ts).toBe(1);
    expect(one({ ts: 0.5 })?.ts).toBe(0.5); // o limite é "maior que zero", não "pelo menos 1"
    expect(one({ ts: Number.MIN_VALUE })?.ts).toBe(Number.MIN_VALUE);
    expect(one({ ts: 8.64e15 })?.ts).toBe(8.64e15);
    expect(one({ ts: 8.64e15 + 2 })).toBeNull();
    for (const bad of [0, -0, -1, -1e15, "1700000000000", "NaN", "", true, false, null, [], {}, [NOON], { valueOf: 1 }]) {
      expect(one({ ts: bad }), JSON.stringify(bad)).toBeNull();
    }
    expect(parseLastMatch('[{"ts":1e999,"charName":"Gauchão","charAv":"🤠","score":"12×8","result":"win"}]')).toBeNull(); // Infinity
    expect(parseLastMatch('[{"ts":-1e999,"charName":"Gauchão","charAv":"🤠","score":"12×8","result":"win"}]')).toBeNull();
    // Um BOM na frente quebra o JSON (o jogo não grava assim): não se tenta consertar.
    expect(parseLastMatch(`\uFEFF${JSON.stringify([ok])}`)).toBeNull();
    expect(parseLastMatch(JSON.stringify([ok]))).not.toBeNull();
  });

  it("recusa horário que não é um instante de verdade e aceita o primeiro registro bom depois de lixo", () => {
    const entry = (extra: object) => JSON.stringify([{ ...ok, ...extra }]);
    expect(parseLastMatch(entry({ ts: 0 }))).toBeNull();
    expect(parseLastMatch(entry({ ts: -1 }))).toBeNull();
    expect(parseLastMatch(entry({ ts: 1 }))).not.toBeNull();
    // O jogo ignora o que não é registro ao ler o histórico; este módulo também.
    expect(parseLastMatch(JSON.stringify([null, ok]))?.charName).toBe("Gauchão");
    expect(parseLastMatch(JSON.stringify([7, "x", [1], ok]))?.charName).toBe("Gauchão");
    // O primeiro registro de verdade é quem manda: se ele não serve, a Home não procura um melhor mais atrás.
    expect(parseLastMatch(JSON.stringify([{}, ok]))).toBeNull();
  });

  it("nome só com espaços não vale, e os espaços das pontas saem do nome", () => {
    expect(parseLastMatch(JSON.stringify([{ ...ok, charName: "   " }]))).toBeNull();
    expect(parseLastMatch(JSON.stringify([{ ...ok, charName: "  Dona Bernardina  " }]))?.charName).toBe("Dona Bernardina");
  });

  it("aceita toda partida que o jogo grava: meta de 12 ou de 15, com ou sem passar da meta", () => {
    const entry = (score: string, result: string) => JSON.stringify([{ ...ok, score, result }]);
    expect(TARGET_1V1).toBe(12);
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
    ] as const) {
      expect(parseLastMatch(entry(score, result)), `${score} ${result}`).not.toBeNull();
    }
    // O jogo só fecha quando alguém chega à meta e o recuo (correr da mão) nunca passa dela.
    expect(game).toContain("const target=(CFG&&CFG.variant15)?15:TARGET_1v1;");
    expect(game).toContain("TT_G.score.ai=Math.min(TT_G.target,TT_G.score.ai+1);");
    expect(game).toContain("if(TT_G.score[hw]>=TT_G.target){endGame(hw);return;}");
    expect(game).toContain("if(TT_G.score.hu>=TT_G.target){endGame('hu');return;}");
    expect(game).toContain("if(TT_G.score.ai>=TT_G.target){endGame('ai');return;}");
  });

  it("devolve o placar inteiro e o lado certo para cada um dos 126 finais, nas duas orientações", () => {
    // Feito à parte da regra do módulo: a meta 12 (vencedor 12 a 17, perdedor 0 a 11) e a meta 15 (vencedor 15 a 20, perdedor 0 a 14).
    const finals = new Set<string>();
    for (let w = 12; w <= 17; w++) for (let l = 0; l <= 11; l++) finals.add(`${w}:${l}`);
    for (let w = 15; w <= 20; w++) for (let l = 0; l <= 14; l++) finals.add(`${w}:${l}`);
    expect(finals.size).toBe(126);
    const entry = (score: string, result: string) => JSON.stringify([{ ts: NOON, charName: "Gauchão", charAv: "🤠", score, result }]);
    const base = { ts: NOON, charName: "Gauchão", charAv: "🤠" };
    for (const key of finals) {
      const [w, l] = key.split(":").map(Number);
      expect(parseLastMatch(entry(`${w}×${l}`, "win")), key).toEqual({ ...base, mine: w, theirs: l, won: true });
      expect(parseLastMatch(entry(`${l}×${w}`, "lose")), key).toEqual({ ...base, mine: l, theirs: w, won: false });
      // O que a tela escreve é o mesmo placar, na ordem do jogo ("meus × dele").
      expect(homeModel(input({ historyRaw: entry(`${w}×${l}`, "win") })).last?.score, key).toBe(`${w} × ${l}`);
      expect(homeModel(input({ historyRaw: entry(`${l}×${w}`, "lose") })).last?.score, key).toBe(`${l} × ${w}`);
    }
  });

  it("os personagens do jogo cabem na regra: nome de 1 a 40 unidades e avatar de 1 a 12 unidades chegam à tela sem troca", () => {
    // O jogo grava `TT_G.char.name` e `TT_G.char.av` na partida. Nome comprido demais esconderia toda partida contra ele;
    // avatar comprido demais seria trocado pelo padrão sem ninguém ver.
    expect(CHARS.length).toBeGreaterThan(5);
    for (const char of CHARS) {
      expect(char.name.trim().length, char.id).toBeGreaterThan(0);
      expect(char.name.length, char.id).toBeLessThanOrEqual(40);
      expect(char.av.length, char.id).toBeGreaterThan(0);
      expect(char.av.length, char.id).toBeLessThanOrEqual(12);
      const raw = JSON.stringify([{ ts: NOON, charName: char.name, charAv: char.av, score: "12×7", result: "win" }]);
      expect(parseLastMatch(raw), char.id).toEqual({ ts: NOON, charName: char.name.trim(), charAv: char.av, mine: 12, theirs: 7, won: true });
    }
  });

  describe("placar que o jogo não consegue produzir (parecer da rodada 2: 16×15 e 99×98)", () => {
    const entry = (score: unknown, result = "win") => JSON.stringify([{ ...ok, score, result }]);
    /** Mostra o placar na ordem em que o jogador o vê ("meus×dele"), venha de vitória ou de derrota. */
    const shown = (winner: number, loser: number, won: boolean) =>
      parseLastMatch(entry(won ? `${winner}×${loser}` : `${loser}×${winner}`, won ? "win" : "lose"));
    /** As listas do jogo vêm em ordem alfabética: mudar uma função de lugar no arquivo não pode quebrar o teste. */
    const sorted = (list: string[]): string[] => [...list].sort();

    it("recusa o que o parecer apontou, nos dois sentidos", () => {
      for (const [winner, loser] of [
        [16, 15], // o perdedor teria chegado à meta de 15 antes do fim
        [99, 98],
        [17, 15],
        [20, 15],
      ] as const) {
        expect(shown(winner, loser, true), `${winner}×${loser} vitória`).toBeNull();
        expect(shown(winner, loser, false), `${loser}×${winner} derrota`).toBeNull();
        expect(isPossibleFinalScore(winner, loser)).toBe(false);
      }
    });

    it("aceita o que o jogo grava de verdade, com excesso sobre a meta, em cada ponta de cada meta", () => {
      for (const [winner, loser, why] of [
        [12, 0, "meta 12, a menor vitória"],
        [12, 11, "meta 12, perdedor no teto"],
        [13, 10, "11 + truco (2)"],
        [14, 11, "11 + retruco (3)"],
        [15, 11, "11 + vale quatro (4)"],
        [16, 11, "11 + envido e real envido (5)"],
        [17, 11, "11 + Contra-Flor aceita (6), o maior excesso na meta 12"],
        [15, 12, "meta 15, perdedor passou de 11"],
        [15, 14, "meta 15, perdedor no teto"],
        [16, 14, "14 + 2 na meta 15"],
        [20, 14, "14 + Contra-Flor (6) na meta 15, o maior placar possível"],
        [18, 0, "meta 15, vencedor acima de 17 com o perdedor longe"],
        [20, 0, "meta 15, o maior vencedor com o menor perdedor"],
      ] as const) {
        expect(shown(winner, loser, true), `${winner}×${loser} vitória (${why})`).not.toBeNull();
        expect(shown(winner, loser, false), `${loser}×${winner} derrota (${why})`).not.toBeNull();
        expect(isPossibleFinalScore(winner, loser), `${winner}×${loser}`).toBe(true);
      }
    });

    it("recusa o que cai logo fora de cada ponta, e o que mistura as duas metas", () => {
      for (const [winner, loser, why] of [
        [11, 0, "menos que a meta 12"],
        [11, 10, "menos que a meta 12"],
        [12, 12, "empate"],
        [12, 13, "quem venceu com menos pontos"],
        [12, 14, "quem venceu com menos pontos"],
        [13, 12, "perdedor passou de 11 (meta 12) e vencedor não chegou a 15 (meta 15)"],
        [14, 12, "idem"],
        [14, 13, "idem"],
        [14, 14, "empate"],
        [15, 15, "o perdedor teria chegado a 15"],
        [18, 15, "o perdedor teria chegado a 15"],
        [21, 0, "acima de 14 + 6"],
        [21, 14, "acima de 14 + 6"],
        [0, 0, "ninguém chegou à meta"],
        [-1, 0, "negativo"],
        [12, -1, "negativo"],
      ] as const) {
        expect(shown(winner, loser, true), `${winner}×${loser} vitória (${why})`).toBeNull();
        expect(isPossibleFinalScore(winner, loser), `${winner}×${loser} (${why})`).toBe(false);
      }
    });

    it("recusa o que não é número inteiro", () => {
      expect(isPossibleFinalScore(12.5, 3)).toBe(false);
      expect(isPossibleFinalScore(13, 2.5)).toBe(false);
      expect(isPossibleFinalScore(Number.NaN, 3)).toBe(false);
      expect(isPossibleFinalScore(13, Number.NaN)).toBe(false);
      expect(isPossibleFinalScore(Number.POSITIVE_INFINITY, 3)).toBe(false);
      expect(isPossibleFinalScore(13, -1)).toBe(false);
    });

    it("lê só o formato que o jogo grava: dois inteiros sem zero à esquerda, ligados por ×, sem nada em volta", () => {
      expect(parseLastMatch(entry("12×3"))).toMatchObject({ mine: 12, theirs: 3, won: true });
      expect(parseLastMatch(entry("0×12", "lose"))).toMatchObject({ mine: 0, theirs: 12, won: false });
      for (const bad of [
        "012×3", // zero à esquerda
        "12×03",
        "00×12",
        "12×3 ", // espaço depois
        " 12×3", // espaço antes
        "12×3\n", // quebra de linha depois
        "\n12×3",
        "12 × 3",
        "12x3", // o "x" das letras
        "12-3",
        "12:3",
        "12×",
        "×3",
        "×",
        "",
        "12×3×1",
        "12×3abc",
        "abc12×3",
        "abc",
        "123×3", // três algarismos
        "12×345",
        "12×-3",
        "12×−3", // o sinal de menos tipográfico
        "+12×3",
        "12.0×3",
        "1e1×3",
        "１２×３", // algarismos de largura total
        "12×3\n13×4", // duas linhas
        "05×12", // zero à esquerda no primeiro número (vale como derrota por 5×12 se fosse lido)
        "09×12",
        "12×03", // zero à esquerda no segundo (vale como vitória por 12×3 se fosse lido)
        "12×00", // dois zeros
        "0×00",
        "00×0",
        "00×00",
        "12✕3", // outros "vezes" que parecem o ×: ✕
        "12✖3", // ✖
        "12⨯3", // ⨯
        "12⨉3", // ⨉
        "12*3",
        "12X3",
        "12х3", // "х" cirílico
        "12·3", // ponto do meio
        "12××3", // dois × seguidos
        "12×+3", // sinal de mais antes do segundo número
        "12×3.", // ponto no fim
        "12×3,",
        "12×​3", // espaço de largura zero depois do ×
        "123", // sem separador (leria 12 e 3)
        "1234",
      ]) {
        // Nos dois sentidos: o zero à esquerda só muda o resultado quando o placar lido seria possível.
        expect(parseLastMatch(entry(bad, "win")), `${JSON.stringify(bad)} vitória`).toBeNull();
        expect(parseLastMatch(entry(bad, "lose")), `${JSON.stringify(bad)} derrota`).toBeNull();
      }
      // O que não é texto também não vale (o jogo grava texto).
      for (const bad of [12, 12.3, null, true, ["12×3"], { s: "12×3" }]) {
        expect(parseLastMatch(entry(bad)), JSON.stringify(bad)).toBeNull();
      }
      // E sem o campo.
      expect(parseLastMatch(JSON.stringify([{ ...ok, score: undefined }]))).toBeNull();
    });

    it("só aceita o resultado que o jogo grava ('win' ou 'lose'), qualquer que seja o placar", () => {
      for (const result of [undefined, null, "", "draw", "WIN", "Win", "LOSE", " win", "win ", "won", "victory", "w", 1, 0, true, false, ["win"], { r: "win" }]) {
        for (const score of ["12×3", "3×12", "0×12", "12×0", "15×13", "13×15"]) {
          const raw = JSON.stringify([{ ...ok, score, result }]);
          expect(parseLastMatch(raw), `${score} ${JSON.stringify(result)}`).toBeNull();
        }
      }
      expect(parseLastMatch(entry("12×3", "win"))?.won).toBe(true);
      expect(parseLastMatch(entry("3×12", "lose"))?.won).toBe(false);
    });

    it("devolve só o que a Home usa: nenhum outro campo guardado vaza (duração, replay, extras)", () => {
      const raw = JSON.stringify([{ ...ok, duration: "12s", replay: { events: [1, 2] }, extra: 1, charAv: "🤠" }]);
      const match = parseLastMatch(raw);
      expect(Object.keys(match as object).sort()).toEqual(["charAv", "charName", "mine", "theirs", "ts", "won"]);
      expect(match).toEqual({ ts: ok.ts, charName: "Gauchão", charAv: "🤠", mine: 12, theirs: 8, won: true });
    });

    /**
     * Modelo próprio do teste (não usa as constantes do código): joga o placar jogada a jogada com a meta
     * FIXA da partida (12 ou 15), cada jogada somando de 1 a 6 ou a falta (o que falta ao líder para a
     * meta). A partida fecha no instante em que quem pontuou chega à meta. É um limite de cima: aceita
     * qualquer sequência de jogadas, mesmo as que o jogo, por regra de canto, nunca encadeia; por isso o
     * teste só exige que a Home não esconda nada que ele produza e não aceite nada que ele não produza.
     */
    function finalScoresWithTarget(target: number): Set<string> {
      const finals = new Set<string>();
      const seen = new Set<string>(["0,0"]);
      const stack: Array<[number, number]> = [[0, 0]];
      while (stack.length > 0) {
        const [hu, ai] = stack.pop() as [number, number];
        for (const side of ["hu", "ai"] as const) {
          const falta = Math.max(1, target - Math.max(hu, ai));
          for (const gain of [1, 2, 3, 4, 5, 6, falta]) {
            const nextHu = side === "hu" ? hu + gain : hu;
            const nextAi = side === "ai" ? ai + gain : ai;
            if ((side === "hu" ? nextHu : nextAi) >= target) {
              finals.add(`${side}:${nextHu}×${nextAi}`);
            } else if (!seen.has(`${nextHu},${nextAi}`)) {
              seen.add(`${nextHu},${nextAi}`);
              stack.push([nextHu, nextAi]);
            }
          }
        }
      }
      return finals;
    }

    it("confere com o modelo de todas as partidas possíveis (meta fixa de 12 ou de 15), placar por placar", () => {
      const withTwelve = finalScoresWithTarget(12);
      const withFifteen = finalScoresWithTarget(15);
      const finals = new Set([...withTwelve, ...withFifteen]);
      const pairs = new Set<string>();
      for (const key of finals) {
        const [, a, b] = /^(?:hu|ai):(\d+)×(\d+)$/.exec(key) as RegExpExecArray & string[];
        pairs.add(`${Math.max(Number(a), Number(b))}×${Math.min(Number(a), Number(b))}`);
      }
      // Meta 12: vencedor de 12 a 17 e perdedor de 0 a 11 (72). Meta 15: vencedor de 15 a 20 e perdedor de
      // 0 a 14 (90). Os dois têm em comum vencedor de 15 a 17 com perdedor de 0 a 11 (36): 72 + 90 − 36.
      expect(pairs.size).toBe(126);
      let accepted = 0;
      // Todo placar que o formato do jogo deixa escrever (dois algarismos): a regra não pode ceder em lugar nenhum dele.
      for (let mine = 0; mine <= 99; mine++) {
        for (let theirs = 0; theirs <= 99; theirs++) {
          const canWin = finals.has(`hu:${mine}×${theirs}`);
          const canLose = finals.has(`ai:${mine}×${theirs}`);
          expect(parseLastMatch(entry(`${mine}×${theirs}`, "win")) !== null, `${mine}×${theirs} vitória`).toBe(canWin);
          expect(parseLastMatch(entry(`${mine}×${theirs}`, "lose")) !== null, `${mine}×${theirs} derrota`).toBe(canLose);
          if (canWin) accepted++;
        }
      }
      expect(accepted).toBe(126);
      // Direto na regra, além do que cabe no texto: placares grandes, negativos e extremos nunca valem.
      let direct = 0;
      for (let winner = -5; winner <= 300; winner++) {
        for (let loser = -5; loser <= 300; loser++) {
          if (isPossibleFinalScore(winner, loser)) direct++;
        }
      }
      expect(direct).toBe(126);
      for (const huge of [1e9, Number.MAX_SAFE_INTEGER, Number.MAX_VALUE, -1e9]) {
        expect(isPossibleFinalScore(huge, 0), String(huge)).toBe(false);
        expect(isPossibleFinalScore(12, huge), String(huge)).toBe(false);
        expect(isPossibleFinalScore(huge, huge), String(huge)).toBe(false);
      }
      expect(isPossibleFinalScore(12, -0)).toBe(true); // -0 é zero: o jogo nunca grava -0, mas a regra não o recusa por isso
    });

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
          "TT_G.score.ai=Math.min(TT_G.target,TT_G.score.ai+1)", // correr da mão (nunca passa da meta)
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
      // A tabela do jogo é a do servidor, e a meta de 12 também.
      const bridge = squash(readFileSync(resolve(process.cwd(), "client/src/game/GameApp.tsx"), "utf8"));
      expect(bridge).toContain("TARGET_1v1:TARGET_1V1,");
      expect(bridge).toContain("TT_TP:TRUCO_POINTS,");
      expect(TARGET_1V1).toBe(12);

      // 3) Envido aceito: o que se soma é TT_G.envBet, e só estes lugares o escrevem.
      expect(rightSides(code, writeTo(".envBet"))).toEqual(sorted(["bet", "bet", "newBet", "newBet", "newBet", "falta"]));
      expect(code).toContain("const{action:act,bet}=data;TT_G.envChain.push(act);TT_G.envBet=bet;"); // rede antiga: valor de fora
      // `let bet` aparece em duas contas: a abertura do envido pela IA (2 ou 3) e a flor do jogador (3, 6 ou o resto).
      expect(rightSides(code, writeTo("let bet"))).toEqual(
        sorted([
          "action==='real_envido'?3:2",
          "action==='flor'?3:action==='contra_flor'?6:Math.max(1,target-maxSc)",
        ]),
      );
      // Ninguém soma nem diminui a aposta aos poucos (`+=`, `++`): ela só é trocada pelo valor novo.
      expect(code).not.toMatch(/\.(?:envBet|flBet)(?:\+\+|--|[-+*/%&|^]=)/);
      expect(rightSides(code, writeTo("newBet"))).toEqual(
        sorted([
          "action==='envido'?(prev===0?2:prev+2):action==='real_envido'?(prev===0?3:prev+3):Math.max(1,target-maxSc)",
          "action==='real_envido'?TT_G.envBet+3:action==='falta_envido'?falta:TT_G.envBet+2",
          "TT_G.envBet+3",
        ]),
      );
      // Quem sobe, e de onde: a IA só passa de Envido para Real Envido e de Real Envido para Falta Envido; o
      // jogador só oferece o que a tela lista e nunca duas vezes seguidas. Por isso a conta chega a 5 (2 + 3).
      expect(code).toMatch(
        /if\(TT_G\.lastEnvChal==='hu'&&last==='envido'&&[^{]*\)\{const newBet=TT_G\.envBet\+3;TT_G\.envChain\.push\('real_envido'\);TT_G\.envBet=newBet;/,
      );
      expect(code).toMatch(
        /if\(TT_G\.lastEnvChal==='hu'&&last==='real_envido'&&[^{]*\)\{TT_G\.envChain\.push\('falta_envido'\);TT_G\.envBet=falta;/,
      );
      expect(code).toContain("function humanEnvido(action){if(TT_G.lastEnvChal==='hu')return;");
      expect(code).toContain("if(TT_G.lastEnvChal==='ai'){if(lastCall==='envido'){");
      expect(code).toContain("}else if(lastCall==='real_envido'){");
      expect([...code.matchAll(/humanCounter\('(\w+)'\)/g)].map(match => match[1])).toEqual([
        "real_envido",
        "falta_envido",
        "falta_envido",
      ]);
      expect([...functionBody(code, "openEnvidoPick").matchAll(/btn\('(\w+)'/g)].map(match => match[1])).toEqual([
        "envido",
        "real_envido",
        "falta_envido",
        "real_envido",
        "falta_envido",
        "falta_envido",
      ]);
      // Falta e resto: sempre "meta menos o maior placar" (nunca menos que 1), em todos os lugares onde se calcula.
      expect(rightSides(code, writeTo("maxSc"))).toEqual(Array(8).fill("Math.max(TT_G.score.ai,TT_G.score.hu)"));
      expect(rightSides(code, writeTo("falta"))).toEqual(Array(4).fill("Math.max(1,target-maxSc)"));
      expect(rightSides(code, writeTo("resto"))).toEqual(Array(2).fill("Math.max(1,target-maxSc)"));
      expect(code.split("Math.max(1,target-maxSc)")).toHaveLength(9); // as 6 acima e as 2 apostas
      // O que a meta é: o deal() a lê da opção, a abertura a fixa em 12, e ninguém mais a escreve.
      expect(code).toContain("const target=(CFG&&CFG.variant15)?15:TARGET_1v1;");
      expect(code).toContain("char:ch,target:TARGET_1v1,");
      expect(code).toContain("Object.assign(TT_G,{target,pHand:ph,");
      expect(rightSides(code, writeTo("TT_G.target"))).toEqual([]);
      // Recusas do envido (1 a 5) e da flor (3 a 6): o texto inteiro das duas contas.
      expect(functionBody(code, "envRefusePts")).toBe(
        "function envRefusePts(){const chain=TT_G.envChain;if(!chain||!chain.length)return 1;const last=chain[chain.length-1];" +
          "if(last==='falta_envido')return chain.length>=2?5:1;if(last==='real_envido')return chain.length>=2?2:1;" +
          "if(last==='envido_envido')return 2;return 1;}",
      );
      expect(functionBody(code, "florRefusePts")).toBe(
        "function florRefusePts(){const last=TT_G.florChain[TT_G.florChain.length-1];" +
          "if(last==='contra_flor_resto')return 6;if(last==='contra_flor')return 3;return 3;}",
      );

      // 4) Flor aceita: 3, Contra-Flor 6, Contra-Flor e o Resto (o que falta). Só estes lugares escrevem TT_G.flBet.
      expect(rightSides(code, writeTo(".flBet"))).toEqual(sorted(["bet", "3", "6"]));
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
        ["Object.assign(TT_G,", 3], // nova mão, jogo salvo, quem assiste (abaixo)
        ["TT_G&&TT_G.", 3],
        ["!TT_G)", 2],
        ["const prevGame=TT_G;", 1],
        ["if(TT_G!==prevGame)", 1],
      ];
      let rest = game;
      for (const [needle, times] of known) {
        expect(rest.split(needle).length - 1, needle).toBe(times);
        rest = rest.replaceAll(needle, "§");
      }
      expect(rest.match(/(?<![\w$.])TT_G(?!\.)/g), "TT_G solto").toBeNull();

      // Só estes três Object.assign mexem no jogo de uma vez: a nova mão (um objeto escrito ali, sem `score`), o
      // jogo salvo (`savedG`) e o estado de quem assiste (`data.state`). Os dois últimos dependem de dados de fora do
      // jogo: o salvamento hoje não grava nada (a função usa um nome que não existe e o erro é engolido), e quem
      // assiste não joga. Se algum dia o jogo passar a restaurar partida, o placar restaurado teria de passar pela
      // mesma regra: este teste quebra de propósito para alguém olhar.
      const assigned = rightSides(game, /Object\.assign\(TT_G,/g);
      expect(assigned.filter(text => !text.startsWith("{"))).toEqual(["data.state", "savedG"]);
      const deal = assigned.filter(text => text.startsWith("{"));
      expect(deal).toHaveLength(1);
      const dealKeys = objectEntries(deal[0], 0).map(([key]) => key);
      expect(dealKeys).not.toContain("score");
      expect(dealKeys).toEqual([
        "target", "pHand", "aiHand", "table", "rw", "done", "handNo", "_trucoAnswered", "turn", "phase", "truLvl",
        "truChal", "lastTruChal", "envChain", "envBet", "envChal", "lastEnvChal", "envRes", "envPts", "hFlor",
        "florChain", "flBet", "florChal", "trucoPendEnv", "pfirst", "bluffing", "replay",
      ]);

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

  it("diz há quantos dias foi, pelo calendário", () => {
    expect(dayLabel(NOON - 60_000, NOON)).toBe("hoje");
    expect(dayLabel(new Date(2026, 10, 19, 23, 59).getTime(), new Date(2026, 10, 20, 0, 1).getTime())).toBe("ontem");
    expect(dayLabel(new Date(2026, 10, 15, 9, 0).getTime(), NOON)).toBe("há 5 dias");
    expect(dayLabel(new Date(2026, 9, 1, 9, 0).getTime(), NOON)).toBe("");
    expect(dayLabel(NOON + 3 * 86_400_000, NOON)).toBe("");
    expect(dayLabel(NOON, NOON)).toBe("hoje");
    expect(dayLabel(Number.NaN, NOON)).toBe("");
    expect(dayLabel(1e16, NOON)).toBe("");
    expect(dayLabel(NOON, 1e16)).toBe("");
    expect(dayLabel(8.64e15, NOON)).toBe("");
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
    expect(writes.filter(item => item.path === "TT_G").map(item => item.via)).toEqual(["assign"]); // a abertura da partida
    // O adversário que a linha "Última contra os gaudérios" mostra é `TT_G.char` no instante em que a partida acaba: só é
    // trocado ao escolher o gaudério da partida e para o modo espectador. Uma terceira troca (por exemplo, ao encerrar a
    // partida) faria a Home mostrar contra quem o jogador não jogou, e um valor possível não tem como ser flagrado pela regra do placar.
    expect(rooted("TT_G.char")).toEqual(["TT_G.char:assign", "TT_G.char:assign"]);
    // E o que chega de fora para o jogo (partida salva, estado de quem assiste) não é reescrito antes de entrar.
    expect(rooted("savedG")).toEqual([]);
    expect(rooted("data.state")).toEqual([]);
  });

  it("ninguém guarda o jogo, o placar, a meta ou a tabela de pontos sob outro nome", () => {
    const contexts = contextsOf(engine, ["TT_G", "TT_TP", "TARGET_1v1"]);
    const { ".prop": fields, ...bare } = contexts.TT_G;
    expect(fields).toBeGreaterThan(0); // `TT_G.algo` (ler ou gravar um campo) pode aparecer à vontade
    expect(bare).toEqual({
      BinaryExpression: 5, // `TT_G = {...}` na abertura, três `TT_G && ...` e `TT_G !== prevGame`
      PrefixUnaryExpression: 2, // `!TT_G`
      VariableDeclaration: 2, // `let TT_G = {}` e `const prevGame = TT_G`
      "argumento de Object.assign": 3, // nova mão, partida salva e quem assiste
    });
    expect(contexts.TT_TP).toEqual({ BindingElement: 1, "[chave]": 17 }); // uma desestruturação e dezessete leituras
    expect(contexts.TARGET_1v1).toEqual({ BindingElement: 1, ConditionalExpression: 1, PropertyAssignment: 1 });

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
    expect(scoreUses).toEqual({ membro: 48, "membro[]": 14, SpreadAssignment: 8 });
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
        if (callee === "setTimeout" || callee === "setInterval" || callee === "window.setTimeout" || callee === "window.setInterval") {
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
    expect(objectCalls).toEqual({ "Object.assign(TT_G)": 3, "Object.assign(tournamentEntry)": 1 });
    expect(game).toContain(squash("const tournamentEntry = { room: null, step: null, busy: false, warned: false };"));
    // Temporizador com texto (`setTimeout("endGame('hu')", 0)`) executaria código: aqui todos recebem função ou o nome de uma.
    // Os seis a mais que na base do PR vêm da main (PR #17): quatro avisos de erro do vínculo com o Google (`setTimeout(() => toast(…), 300)`,
    // 75a2c05, e35462a, 7350319 e 5adf813), a volta a `enterTournamentMatch` (`() => enterTournamentMatch(data)`) e o prazo de 4 s da entrada no confronto
    // (`setTimeout(proceed, 4000)`, a505aae, P2-17-18). Nenhum recebe texto e nenhum toca no jogo.
    expect(timerKinds).toEqual({ ArrowFunction: 59, ConditionalExpression: 2, FunctionExpression: 2, Identifier: 44 });
    expect([...timerFunctions].sort()).toEqual([
      "TT_G.isOnline?dealOnline:deal", "aiRespondEnvido", "aiRespondFlor", "aiRespondTruco", "aiTurn", "analyzeAndCoach",
      "bird", "checkAchievements", "checkAdminAccess", "deal", "dealNext", "ensureSocket", "loadAdminMonitoring",
      "monitorTournamentMatch", "openPublicTournamentFromUrl", "pollRulesTestFailures", "proceed", "r", "refreshActiveRooms",
      "refreshHomeActiveRooms", "saveGameState", "showOnlineLayoutPreview", "startOnboarding", "sync", "tick",
    ]);
    // Os únicos textos do jogo que citam o fim da partida, o histórico ou o jogo salvo: mensagens de erro e as chaves do
    // armazenamento. Um botão com `onclick="endGame('ai')"` dentro de um texto de modelo apareceria aqui.
    expect(mentions.sort()).toEqual([
      "endGame initAdvStats error", "endGame stats error", "endGame: modal m-go not found!",
      "truco_hist", "truco_hist", "truco_save", "truco_save", "truco_save",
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
      saveGameState: { FunctionDeclaration: 1, "argumento de setTimeout": 2 },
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
    expect(functionBody(game, "saveMatchHistory")).toBe(
      "function saveMatchHistory(entry){if(!entry.replay&&TT_G.replay){entry.replay={events:TT_G.replay.slice(-100),char:TT_G.char," +
        "finalScore:{...TT_G.score},hist:[...(TT_G.hist||[])].slice(0,20)};}const h=loadLocalHistory();h.unshift(entry);" +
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
      "(Identifier) TOURNAMENT_NOTICE_KEY", "(Identifier) TOURNEY_PRIZES_KEY", "(Identifier) key",
    ]);
    expect([...members].sort()).toEqual([
      "localStorage.getItem", "localStorage.removeItem", "localStorage.setItem", "sessionStorage.getItem", "sessionStorage.removeItem", "sessionStorage.setItem",
    ]);
  });

  it("a partida salva e o estado de quem assiste continuam fora da conta do placar", () => {
    // Hoje o salvamento grava um `G` que ninguém declara (o erro é engolido), então "truco_save" nunca existe e
    // `Object.assign(TT_G, savedG)` nunca devolve placar nenhum. Se o salvamento passar a funcionar, o placar
    // restaurado entraria sem passar pela regra: este teste quebra de propósito para alguém olhar.
    expect(functionBody(game, "saveGameState")).toBe(
      "function saveGameState(){if(TT_G.phase==='game_over'||!TT_G.char)return;try{localStorage.setItem('truco_save',JSON.stringify({G,ts:Date.now()}));}catch(e){}}",
    );
    const savedContexts = contextsOf(engine, ["G", "savedG"]);
    expect(savedContexts.G).toEqual({ BindingElement: 1, ShorthandPropertyAssignment: 1, SpreadAssignment: 1 }); // a leitura em `{G:savedG}`, o `{G,ts}` do salvamento e `{...G}` num autoteste de administrador
    expect(savedContexts.savedG).toEqual({ ".prop": 3, BindingElement: 1, VariableDeclaration: 1, "argumento de Object.assign": 1 }); // `{G: savedG}` e o `Object.assign`, mais um `savedG` do mesmo autoteste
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

    // Nomes que o jogo usa sem declarar em lugar nenhum do arquivo: só os do navegador, das bibliotecas que a página carrega e
    // alguns restos antigos que ninguém executa (`G`, `conn`, `peer`... o próprio salvamento da partida usa `G`, ver abaixo).
    // Um nome novo aqui (`getMyElo2` no lugar de `getMyElo`) é um ReferenceError: dentro de `endGame` ele é engolido por um
    // `try/catch` e o histórico deixa de ser gravado sem ninguém ver.
    const bindingNames = (name: ts.BindingName): string[] =>
      ts.isIdentifier(name) ? [name.text] : name.elements.flatMap(item => (ts.isOmittedExpression(item) ? [] : bindingNames(item.name)));
    const declared = new Set<string>();
    walk(engine, node => {
      if ((ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isClassLike(node)) && node.name) declared.add(node.name.text);
      if (ts.isVariableDeclaration(node) || ts.isParameter(node)) bindingNames(node.name).forEach(name => declared.add(name));
    });
    const isReference = (node: ts.Identifier): boolean => {
      const parent = node.parent;
      if (ts.isPropertyAccessExpression(parent) && parent.name === node) return false;
      if ((ts.isPropertyAssignment(parent) || ts.isMethodDeclaration(parent)) && parent.name === node) return false;
      if (ts.isBindingElement(parent) && parent.propertyName === node) return false;
      if ((ts.isFunctionDeclaration(parent) || ts.isFunctionExpression(parent) || ts.isVariableDeclaration(parent) || ts.isParameter(parent)) && parent.name === node) return false;
      if (ts.isBreakOrContinueStatement(parent) || ts.isLabeledStatement(parent)) return false;
      return true;
    };
    const undeclared = new Set<string>();
    walk(engine, node => {
      if (ts.isIdentifier(node) && isReference(node) && !declared.has(node.text)) undeclared.add(node.text);
    });
    expect([...undeclared].sort()).toEqual([
      // do navegador e da linguagem
      "Array", "Blob", "Boolean", "Date", "Error", "FileReader", "JSON", "Map", "Math", "Notification", "Number", "Object", "Promise", "Set",
      "SpeechSynthesisUtterance", "String", "SyntaxError", "TextEncoder", "TypeError", "URL", "URLSearchParams", "Uint8Array", "btoa", "clearInterval",
      "clearTimeout", "confirm", "console", "crypto", "document", "encodeURIComponent", "fetch", "innerHeight", "innerWidth", "localStorage",
      "navigator", "parseInt", "prompt", "queueMicrotask", "requestAnimationFrame", "sessionStorage", "setInterval", "setTimeout", "undefined", "window",
      // de bibliotecas que a página carrega (gráficos, QR, sala por rede)
      "Chart", "Html5Qrcode", "QRCode", "io",
      // restos antigos, sem declaração e sem quem os execute hoje (definidos fora deste arquivo ou nunca)
      "G", "conn", "dealOnline", "laShowScreen", "loadHistory", "peer", "renderTournamentBracketFromSocket", "saveMatchToServer",
    ].sort());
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
      "localStorage.removeItem truco_local_user": 2,
      "localStorage.removeItem truco_save": 1,
      "localStorage.setItem (Identifier) TOURNEY_PRIZES_KEY": 1,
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
      "localStorage.setItem truco_local_user": 2,
      "localStorage.setItem truco_ob_done": 1,
      "localStorage.setItem truco_region": 1,
      "localStorage.setItem truco_save": 1,
      "localStorage.setItem truco_tips_done": 2,
      "sessionStorage.removeItem truco_active_room": 2,
      "sessionStorage.setItem (Identifier) TOURNAMENT_NOTICE_KEY": 1,
      "sessionStorage.setItem truco_active_room": 4,
    });
    // As três gravações com chave em variável vêm de funções conhecidas, que não têm como chegar a "truco_hist" ou "truco_P5".
    expect(owners).toEqual({
      "localStorage.setItem (Identifier) TOURNEY_PRIZES_KEY": "writeTourneyPrizes", // `const TOURNEY_PRIZES_KEY = 'truco_tourney_prizes'`
      "localStorage.setItem (Identifier) key": "markRulesFailureSeen", // marca a falha de regras já vista (o painel do administrador)
      "sessionStorage.setItem (Identifier) TOURNAMENT_NOTICE_KEY": "ensureSocket", // avisos de campeonato já mostrados nesta aba (c8e042c, P2-17-15, da main)
    });
    expect(game).toContain(squash("const TOURNEY_PRIZES_KEY = 'truco_tourney_prizes';"));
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
      "client/src/game/homeLive.ts": 1, // o único `window.localStorage.getItem(key)` da Home: só lê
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
    expect(TARGET_1V1).toBe(12);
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
    // E as chamadas que mudariam a página, o armazenamento ou a rede: só o atributo `data-res` do próprio nó do resultado.
    const effects: string[] = [];
    walk(home, node => {
      if (ts.isCallExpression(node) && /(?:^|\.)(?:setAttribute|setItem|removeItem|clear|dispatchEvent|postMessage|appendChild|insertAdjacentHTML|replaceChildren|remove|append|prepend|fetch|sendBeacon|open|write)$/.test(node.expression.getText(home))) {
        effects.push(`${node.expression.getText(home)}(${node.arguments[0]?.getText(home) ?? ""})`);
      }
    });
    expect(effects).toEqual(['nodes.lastResult.setAttribute("data-res")']);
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

describe("data da última partida", () => {
  it("até 30 dias atrás ainda conta; com 31 a data some", () => {
    const at = (month: number, day: number) => new Date(2026, month, day, 9, 0).getTime();
    expect(dayLabel(at(9, 21), NOON)).toBe("há 30 dias");
    expect(dayLabel(at(9, 20), NOON)).toBe("");
    expect(dayLabel(at(9, 22), NOON)).toBe("há 29 dias");
  });

  it("conta por dias do calendário também nos dias de 23 e de 25 horas do horário de verão", () => {
    const before = process.env.TZ;
    try {
      process.env.TZ = "America/New_York";
      // Garante que o fuso valeu: sem isso o teste não provaria nada.
      expect(new Date(2026, 2, 8, 12).getTimezoneOffset()).toBe(240);
      expect(new Date(2026, 2, 7, 12).getTimezoneOffset()).toBe(300);
      // 8 de março: o dia tem 23 horas. 00h30 de domingo vista do 00h30 de segunda continua sendo "ontem".
      const sunday = new Date(2026, 2, 8, 0, 30).getTime();
      const monday = new Date(2026, 2, 9, 0, 30).getTime();
      expect(monday - sunday).toBe(23 * 3_600_000);
      expect(dayLabel(sunday, monday)).toBe("ontem");
      // 1º de novembro: o dia tem 25 horas.
      const sunNov = new Date(2026, 10, 1, 0, 30).getTime();
      const monNov = new Date(2026, 10, 2, 0, 30).getTime();
      expect(monNov - sunNov).toBe(25 * 3_600_000);
      expect(dayLabel(sunNov, monNov)).toBe("ontem");
      // E a meia-noite local de depois, com o relógio andando, também é calculada pelo calendário.
      expect(msUntilNextDay(sunday)).toBe(new Date(2026, 2, 9, 0, 0, 0).getTime() - sunday + 1000);
      expect(msUntilNextDay(sunNov)).toBe(new Date(2026, 10, 2, 0, 0, 0).getTime() - sunNov + 1000);
    } finally {
      if (before === undefined) delete process.env.TZ;
      else process.env.TZ = before;
    }
  });

  it("o dia é o do calendário local do aparelho, não o de Greenwich (fusos a oeste e a leste)", () => {
    const before = process.env.TZ;
    try {
      // A oeste (UTC−3): 23h00 de sexta é 02h00 de sábado em UTC; 00h30 de sábado é 03h30 em UTC.
      // Em UTC os dois cairiam no mesmo dia; no calendário do aparelho são dois dias seguidos.
      process.env.TZ = "America/Sao_Paulo";
      expect(new Date(2026, 10, 20, 12).getTimezoneOffset()).toBe(180);
      const lateFriday = new Date(2026, 10, 20, 23, 0).getTime();
      const earlySaturday = new Date(2026, 10, 21, 0, 30).getTime();
      expect(new Date(lateFriday).getUTCDate()).toBe(new Date(earlySaturday).getUTCDate());
      expect(dayLabel(lateFriday, earlySaturday)).toBe("ontem");
      expect(homeModel(input({ now: earlySaturday, historyRaw: JSON.stringify([{ ts: lateFriday, charName: "Prenda", charAv: "👩", score: "12×5", result: "win" }]) })).last?.when).toBe(
        "Última contra os gaudérios · ontem",
      );
      // A leste (UTC+9): 08h00 de sábado é 23h00 de sexta em UTC; 10h00 de sábado é 01h00 de sábado em UTC.
      // Em UTC seriam dias diferentes; no calendário do aparelho é o mesmo dia.
      process.env.TZ = "Asia/Tokyo";
      expect(new Date(2026, 10, 20, 12).getTimezoneOffset()).toBe(-540);
      const morning = new Date(2026, 10, 21, 8, 0).getTime();
      const midMorning = new Date(2026, 10, 21, 10, 0).getTime();
      expect(new Date(morning).getUTCDate()).not.toBe(new Date(midMorning).getUTCDate());
      expect(dayLabel(morning, midMorning)).toBe("hoje");
      // E na meia-noite do aparelho, a virada é a dele.
      expect(msUntilNextDay(midMorning)).toBe(new Date(2026, 10, 22, 0, 0, 0).getTime() - midMorning + 1000);
    } finally {
      if (before === undefined) delete process.env.TZ;
      else process.env.TZ = before;
    }
  });

  it("diz quanto falta para a virada do dia, nunca menos de um segundo", () => {
    const late = new Date(2026, 10, 20, 23, 59, 30).getTime();
    expect(msUntilNextDay(late)).toBe(31_000);
    expect(msUntilNextDay(new Date(2026, 10, 21, 0, 0, 0).getTime())).toBe(86_400_000 + 1000);
    expect(msUntilNextDay(NOON)).toBe(12 * 3_600_000 + 1000);
    expect(msUntilNextDay(Number.NaN)).toBe(1000);
  });

  it("se o calendário devolver uma meia-noite que já passou (fuso que volta o relógio), o prazo é de 1 s e nunca negativo", () => {
    // `setTimeout` com prazo negativo dispara na hora; como o temporizador rearma a si mesmo, viraria um laço quente.
    const RealDate = Date;
    class BackDate extends RealDate {
      setHours(): number {
        return this.setTime(this.getTime() - 3_600_000);
      }
    }
    vi.stubGlobal("Date", BackDate);
    try {
      expect(msUntilNextDay(NOON)).toBe(1000);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("horário que ainda não chegou, mesmo no mesmo dia, não vira 'hoje'", () => {
    expect(dayLabel(NOON + 1, NOON)).toBe("");
    expect(dayLabel(NOON + 60_000, NOON)).toBe("");
    expect(dayLabel(NOON + 6 * 3_600_000, NOON)).toBe("");
    // No dia seguinte ou mais adiante também não.
    expect(dayLabel(NOON + 86_400_000, NOON)).toBe("");
    // O que já passou, do mesmo dia, continua "hoje".
    expect(dayLabel(NOON - 1, NOON)).toBe("hoje");
    expect(dayLabel(new Date(2026, 10, 20, 0, 0, 1).getTime(), NOON)).toBe("hoje");
  });

  it("a virada do dia muda 'hoje' para 'ontem' e nada fica no futuro", () => {
    const late = new Date(2026, 10, 20, 23, 59, 30).getTime();
    expect(dayLabel(late, late + 20_000)).toBe("hoje");
    expect(dayLabel(late, late + 60_000)).toBe("ontem");
    expect(dayLabel(late, late + 86_400_000 + 60_000)).toBe("há 2 dias");
    // Meia-noite em ponto: o que foi gravado um segundo antes já é de ontem.
    const midnight = new Date(2026, 10, 21, 0, 0, 0).getTime();
    expect(dayLabel(midnight - 1000, midnight)).toBe("ontem");
    expect(dayLabel(midnight, midnight)).toBe("hoje");
  });

  it("partida com horário no futuro aparece, mas sem 'hoje' nem outro dia inventado", () => {
    const future = JSON.stringify([{ ts: NOON + 3_600_000, charName: "Prenda", charAv: "👩", score: "12×5", result: "win" }]);
    expect(homeModel(input({ historyRaw: future })).last).toEqual({
      when: "Última contra os gaudérios",
      score: "12 × 5",
      won: true,
      versus: "contra Prenda, neste aparelho",
      avatar: "👩",
    });
  });
});

describe("o que a Home pode mostrar", () => {
  it("visitante vê só o resumo do aparelho, sem cartão de perfil nem partida", () => {
    expect(homeModel(input({ logged: false }))).toEqual({
      helloName: "vivente",
      xp: null,
      stats: null,
      last: null,
      guest: "Neste aparelho: nível 2 · 7 vitórias contra os gaudérios.",
    });
    const one = JSON.stringify({ xp: 180, wins: 1, games: 1, streak: 1 });
    expect(homeModel(input({ logged: false, levelText: "1", winsText: "1v", profileRaw: one })).guest).toBe(
      "Neste aparelho: nível 1 · 1 vitória contra os gaudérios.",
    );
    const lost = JSON.stringify({ xp: 30, wins: 0, games: 1, streak: 0 });
    expect(homeModel(input({ logged: false, levelText: "1", winsText: "0v", profileRaw: lost })).guest).toBe(
      "Neste aparelho: nível 1 · 0 vitórias contra os gaudérios.",
    );
  });

  it("visitante em aparelho sem partida, ou com perfil que não bate, não vê resumo", () => {
    expect(homeModel(input({ logged: false, levelText: "1", winsText: "0v", profileRaw: null })).guest).toBe("");
    expect(homeModel(input({ logged: false, levelText: "3" })).guest).toBe("");
    expect(homeModel(input({ logged: false, winsText: "8v" })).guest).toBe("");
    expect(homeModel(input({ logged: false, profileRaw: "{quebrado" })).guest).toBe("");
  });

  it("quem entrou não vê o resumo de visitante", () => {
    expect(homeModel(input()).guest).toBe("");
  });

  it("quem entrou vê os números reais do aparelho", () => {
    expect(homeModel(input())).toEqual({
      helloName: "Maria",
      xp: { pct: 50, text: "Faltam 450 pontos pro nível 3" },
      stats: { wins: "7", winsLabel: "vitórias", rate: "70%", streak: "3", streakLabel: "seguidas" },
      last: {
        when: "Última contra os gaudérios · hoje",
        score: "12 × 8",
        won: true,
        versus: "contra Gauchão, neste aparelho",
        avatar: "🤠",
      },
      guest: "",
    });
  });

  it("conta nova mostra zeros, sem partida inventada", () => {
    const model = homeModel(input({ levelText: "1", winsText: "0v", profileRaw: null, historyRaw: null }));
    expect(model.xp).toEqual({ pct: 0, text: "Faltam 300 pontos pro nível 2" });
    expect(model.stats).toEqual({ wins: "0", winsLabel: "vitórias", rate: "—", streak: "0", streakLabel: "seguidas" });
    expect(model.last).toBeNull();
  });

  it("sem poder ler o aparelho, nada do perfil aparece, nem com o jogo mostrando nível 1 e 0v", () => {
    // O jogo, sem conseguir ler, pinta o perfil inicial: nível 1 e 0v. Isso não prova nada sobre o aparelho.
    const zeroed = { levelText: "1", winsText: "0v" };
    const blocked = homeModel(input({ ...zeroed, profile: UNREADABLE }));
    expect(blocked).toEqual({ helloName: "Maria", xp: null, stats: null, last: null, guest: "" });
    const blockedGuest = homeModel(input({ ...zeroed, logged: false, profile: UNREADABLE }));
    expect(blockedGuest).toEqual({ helloName: "vivente", xp: null, stats: null, last: null, guest: "" });
    // Perfil legível mas histórico não: os números ficam, a última partida não.
    const noHistory = homeModel(input({ history: UNREADABLE }));
    expect(noHistory.stats).not.toBeNull();
    expect(noHistory.xp).not.toBeNull();
    expect(noHistory.last).toBeNull();
    // Histórico legível mas perfil não: nada.
    const noProfile = homeModel(input({ profile: UNREADABLE, history: stored(HISTORY) }));
    expect(noProfile.stats).toBeNull();
    expect(noProfile.last).toBeNull();
  });

  it("aparelho novo (nada guardado, e o navegador deixa ler) continua mostrando o perfil inicial", () => {
    const fresh = homeModel(input({ levelText: "1", winsText: "0v", profileRaw: null, historyRaw: null }));
    expect(fresh.xp).toEqual({ pct: 0, text: "Faltam 300 pontos pro nível 2" });
    expect(fresh.stats).toEqual({ wins: "0", winsLabel: "vitórias", rate: "—", streak: "0", streakLabel: "seguidas" });
    expect(fresh.last).toBeNull();
    // Visitante em aparelho novo: sem partida, sem linha de resumo.
    expect(homeModel(input({ logged: false, levelText: "1", winsText: "0v", profileRaw: null })).guest).toBe("");
  });

  it("esconde tudo quando o perfil guardado se contradiz, mesmo batendo com a tela", () => {
    // 2 partidas, 0 vitórias e 50 de sequência: a tela do jogo mostraria nível 1 e 0v, e o perfil "bateria".
    const impossible = JSON.stringify({ xp: 0, wins: 0, games: 2, streak: 50 });
    for (const logged of [true, false]) {
      const model = homeModel(input({ logged, levelText: "1", winsText: "0v", profileRaw: impossible }));
      expect(model.xp).toBeNull();
      expect(model.stats).toBeNull();
      expect(model.last).toBeNull();
      expect(model.guest).toBe("");
    }
    const tooManyWins = JSON.stringify({ xp: 1500, wins: 9, games: 5, streak: 0 });
    const model = homeModel(input({ levelText: String(levelOf(1500)), winsText: "9v", profileRaw: tooManyWins }));
    expect(model.stats).toBeNull();
    expect(model.xp).toBeNull();
  });

  it("esconde tudo quando o guardado não bate com o que o jogo escreveu na tela", () => {
    for (const over of [{ levelText: "3" }, { winsText: "8v" }, { levelText: "" }, { profileRaw: "{quebrado" }]) {
      const model = homeModel(input(over));
      expect(model.xp).toBeNull();
      expect(model.stats).toBeNull();
      expect(model.last).toBeNull();
      expect(model.helloName).toBe("Maria");
    }
  });

  it("espaço em volta do que o jogo escreveu na tela não muda nada, e texto diferente esconde", () => {
    const exact = homeModel(input());
    expect(exact.stats).not.toBeNull();
    for (const [levelText, winsText] of [
      [" 2", "7v"],
      ["2 ", "7v"],
      ["\n 2\n", "7v"],
      ["2", " 7v"],
      ["2", "7v\n"],
      [" 2 ", "\t7v "],
    ]) {
      expect(homeModel(input({ levelText, winsText })), JSON.stringify([levelText, winsText])).toEqual(exact);
    }
    for (const [levelText, winsText] of [
      ["3", "7v"],
      ["2", "8v"],
      ["02", "7v"],
      ["2", "07v"],
      ["2", "7"],
      ["", "7v"],
      ["2", ""],
      ["2 2", "7v"],
    ]) {
      expect(homeModel(input({ levelText, winsText })).stats, JSON.stringify([levelText, winsText])).toBeNull();
    }
  });

  it("escreve os números grandes com ponto e o singular certo", () => {
    const big = homeModel(
      input({
        levelText: String(levelOf(2_000_000)),
        winsText: "12345v",
        profileRaw: JSON.stringify({ xp: 2_000_000, wins: 12345, games: 20000, streak: 1000 }),
      }),
    );
    expect(big.stats).toEqual({ wins: "12.345", winsLabel: "vitórias", rate: "62%", streak: "1.000", streakLabel: "seguidas" });
    expect(big.xp?.text).toMatch(/^Faltam \d{1,3}(\.\d{3})* pontos pro nível \d+$/);
    const one = homeModel(
      input({ levelText: "2", winsText: "0v", profileRaw: JSON.stringify({ xp: 1199, wins: 0, games: 0, streak: 0 }) }),
    );
    expect(one.xp).toEqual({ pct: 100, text: "Falta 1 ponto pro nível 3" });
  });

  it("o ponto de milhar entra de três em três, em todos os grupos (999, 1.000, 12.345, 1.234.567)", () => {
    const show = (wins: number, streak: number) =>
      homeModel(
        input({
          levelText: String(levelOf(0)),
          winsText: `${wins}v`,
          profileRaw: JSON.stringify({ xp: 0, wins, games: wins + 5, streak }),
        }),
      ).stats;
    expect(show(999, 0)?.wins).toBe("999");
    expect(show(1000, 1000)).toMatchObject({ wins: "1.000", streak: "1.000" });
    expect(show(123456, 100000)).toMatchObject({ wins: "123.456", streak: "100.000" });
    expect(show(1234567, 1234567)).toMatchObject({ wins: "1.234.567", streak: "1.234.567" });
    expect(show(123456789, 23456789)).toMatchObject({ wins: "123.456.789", streak: "23.456.789" });
    // Os pontos que faltam e o nível, no cartão e no resumo do aparelho, usam a mesma regra.
    const big = homeModel(
      input({ levelText: String(levelOf(1_000_000)), winsText: "0v", profileRaw: JSON.stringify({ xp: 1_000_000, wins: 0, games: 1 }) }),
    );
    const dots = (n: number) => {
      const digits = String(n);
      let out = "";
      for (let i = 0; i < digits.length; i++) out += (i > 0 && (digits.length - i) % 3 === 0 ? "." : "") + digits[i];
      return out;
    };
    expect(big.xp?.text).toBe(`Faltam ${dots(300 * levelOf(1_000_000) ** 2 - 1_000_000)} pontos pro nível ${levelOf(1_000_000) + 1}`);
    const guest = homeModel(
      input({ logged: false, levelText: "1", winsText: "1234567v", profileRaw: JSON.stringify({ xp: 100, wins: 1234567, games: 2000000 }) }),
    );
    expect(guest.guest).toBe("Neste aparelho: nível 1 · 1.234.567 vitórias contra os gaudérios.");
  });

  it("concorda no singular: 1 vitória e 1 seguida", () => {
    const one = homeModel(
      input({
        levelText: "1",
        winsText: "1v",
        profileRaw: JSON.stringify({ xp: 120, wins: 1, games: 1, streak: 1 }),
      }),
    );
    expect(one.stats).toEqual({ wins: "1", winsLabel: "vitória", rate: "100%", streak: "1", streakLabel: "seguida" });
    const two = homeModel(
      input({
        levelText: "1",
        winsText: "2v",
        profileRaw: JSON.stringify({ xp: 240, wins: 2, games: 3, streak: 2 }),
      }),
    );
    expect(two.stats?.winsLabel).toBe("vitórias");
    expect(two.stats?.streakLabel).toBe("seguidas");
    const none = homeModel(
      input({
        levelText: "1",
        winsText: "1v",
        profileRaw: JSON.stringify({ xp: 120, wins: 1, games: 2, streak: 0 }),
      }),
    );
    expect(none.stats?.streakLabel).toBe("seguidas");
  });

  it("cumprimenta pelo primeiro nome e não quebra com nome estranho", () => {
    expect(homeModel(input({ accountName: "  José   Carlos " })).helloName).toBe("José");
    expect(homeModel(input({ accountName: "" })).helloName).toBe("vivente");
    expect(homeModel(input({ accountName: "—" })).helloName).toBe("vivente");
    expect(homeModel(input({ accountName: "Abcdefghijklmnopqrstuvwxyz" })).helloName).toBe("Abcdefghijklmnopqr…");
  });

  it("não corta um emoji pela metade ao encurtar o nome", () => {
    // O emoji ocupa as unidades 17 e 18: o corte recua uma para não sobrar meia letra.
    const straddle = homeModel(input({ accountName: "Abcdefghijklmnopq😀xyz Silva" })).helloName;
    expect(straddle).toBe("Abcdefghijklmnopq…");
    // O emoji termina exatamente no limite: fica inteiro.
    expect(homeModel(input({ accountName: "Abcdefghijklmnop😀xyz" })).helloName).toBe("Abcdefghijklmnop😀…");
    for (const name of ["Abcdefghijklmnopq😀xyz Silva", "Maria𝓢𝓲𝓵𝓿𝓪𝓢𝓲𝓵 Souza", "𝓖𝓪𝓾𝓬𝓱𝓸𝓖𝓪𝓾𝓬𝓱𝓸𝓖 X"]) {
      const hello = homeModel(input({ accountName: name })).helloName;
      expect(hello, name).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    }
  });

  it("partida antiga aparece sem a data", () => {
    const old = JSON.stringify([{ ts: NOON - 90 * 86_400_000, charName: "Prenda", charAv: "👩", score: "5×12", result: "lose" }]);
    expect(homeModel(input({ historyRaw: old })).last).toEqual({
      when: "Última contra os gaudérios",
      score: "5 × 12",
      won: false,
      versus: "contra Prenda, neste aparelho",
      avatar: "👩",
    });
  });

  it("uma última partida que o jogo não consegue produzir não aparece, e o resto do resumo continua (pelo modelo inteiro)", () => {
    const withMatch = (score: string, result: "win" | "lose") =>
      homeModel(input({ historyRaw: JSON.stringify([{ ts: NOON - 3_600_000, charName: "Prenda", charAv: "👩", score, result }]) }));
    for (const [score, result] of [
      ["99×98", "win"],
      ["98×99", "lose"],
      ["16×15", "win"],
      ["15×16", "lose"],
      ["0×12", "win"],
      ["12×0", "lose"],
      ["12×12", "win"],
      ["21×0", "win"],
    ] as const) {
      const model = withMatch(score, result);
      expect(model.last, `${score} ${result}`).toBeNull();
      expect(model.stats, `${score} ${result}`).not.toBeNull();
      expect(model.xp, `${score} ${result}`).not.toBeNull();
    }
    // O que o modelo mostra é exatamente o que a regra aceita, placar por placar.
    for (const result of ["win", "lose"] as const) {
      for (let mine = 0; mine <= 30; mine++) {
        for (let theirs = 0; theirs <= 30; theirs++) {
          const won = result === "win";
          const shown = withMatch(`${mine}×${theirs}`, result).last !== null;
          expect(shown, `${mine}×${theirs} ${result}`).toBe(isPossibleFinalScore(won ? mine : theirs, won ? theirs : mine));
        }
      }
    }
    expect(withMatch("16×11", "win").last).toMatchObject({ score: "16 × 11", won: true });
    expect(withMatch("14×15", "lose").last).toMatchObject({ score: "14 × 15", won: false });
  });

  it("partida com data impossível não aparece", () => {
    const odd = JSON.stringify([{ ts: 1e16, charName: "Prenda", charAv: "👩", score: "5×12", result: "lose" }]);
    const model = homeModel(input({ historyRaw: odd }));
    expect(model.last).toBeNull();
    expect(model.stats).not.toBeNull();
  });
});

describe("escrever na tela", () => {
  it("mostra os blocos de quem entrou", () => {
    const nodes = allNodes();
    paint(homeModel(input()), nodes);
    expect(nodes.helloName.textContent).toBe("Maria");
    expect(nodes.xpBox.hidden).toBe(false);
    expect(nodes.xpFill.style.width).toBe("50%");
    expect(nodes.xpText.textContent).toBe("Faltam 450 pontos pro nível 3");
    expect(nodes.statsBox.hidden).toBe(false);
    expect(nodes.wins.textContent).toBe("7");
    expect(nodes.winsLabel.textContent).toBe("vitórias");
    expect(nodes.rate.textContent).toBe("70%");
    expect(nodes.streak.textContent).toBe("3");
    expect(nodes.streakLabel.textContent).toBe("seguidas");
    expect(nodes.lastBox.hidden).toBe(false);
    expect(nodes.lastScore.textContent).toBe("12 × 8");
    expect(nodes.lastResult.textContent).toBe("Vitória");
    expect(nodes.lastResult.attrs["data-res"]).toBe("win");
    expect(nodes.lastWhen.textContent).toBe("Última contra os gaudérios · hoje");
    expect(nodes.lastVersus.textContent).toBe("contra Gauchão, neste aparelho");
    expect(nodes.lastAvatar.textContent).toBe("🤠");
    expect(nodes.guest.hidden).toBe(true);
  });

  it("esconde de novo quando a pessoa sai da conta", () => {
    const nodes = allNodes();
    paint(homeModel(input()), nodes);
    paint(homeModel(input({ logged: false })), nodes);
    expect(nodes.helloName.textContent).toBe("vivente");
    expect(nodes.xpBox.hidden).toBe(true);
    expect(nodes.statsBox.hidden).toBe(true);
    expect(nodes.lastBox.hidden).toBe(true);
    // Quem saiu passa a ver só a linha do aparelho.
    expect(nodes.guest.hidden).toBe(false);
    expect(nodes.guest.textContent).toBe("Neste aparelho: nível 2 · 7 vitórias contra os gaudérios.");
    // Entrou de novo: a linha some.
    paint(homeModel(input()), nodes);
    expect(nodes.guest.hidden).toBe(true);
  });

  it("marca a derrota", () => {
    const nodes = allNodes();
    const lost = JSON.stringify([{ ts: NOON, charName: "Prenda", charAv: "👩", score: "5×12", result: "lose" }]);
    paint(homeModel(input({ historyRaw: lost })), nodes);
    expect(nodes.lastResult.textContent).toBe("Derrota");
    expect(nodes.lastResult.attrs["data-res"]).toBe("lose");
  });

  it("não mostra bloco pela metade nem quebra quando falta nó", () => {
    const nodes = allNodes();
    const partial: HomeNodes = { ...nodes, xpFill: null, wins: undefined, lastScore: null };
    expect(() => paint(homeModel(input()), partial)).not.toThrow();
    expect(nodes.xpBox.hidden).toBe(true);
    expect(nodes.statsBox.hidden).toBe(true);
    expect(nodes.lastBox.hidden).toBe(true);
    expect(() => paint(homeModel(input()), {})).not.toThrow();
  });

  it("falta qualquer nó que o bloco precisa: o bloco inteiro some e nada dele é escrito pela metade", () => {
    // Cada bloco só aparece quando TODOS os nós de que depende existem; o resto (rótulos, caixa) é opcional.
    const needs = {
      xpBox: ["xpFill", "xpText"],
      statsBox: ["wins", "rate", "streak"],
      lastBox: ["lastScore", "lastResult", "lastVersus"],
    } as const;
    const watched = ["xpFill", "xpText", "wins", "rate", "streak", "winsLabel", "streakLabel", "lastWhen", "lastScore", "lastResult", "lastVersus", "lastAvatar"] as const;
    for (const [box, required] of Object.entries(needs)) {
      for (const gone of required) {
        for (const how of [null, undefined]) {
          const nodes = allNodes();
          // Já estava na tela: se o módulo não esconder, o teste vê.
          (nodes as unknown as Record<string, Paintable>)[box].hidden = false;
          const before = Object.fromEntries(watched.map(key => [key, nodes[key].textContent]));
          const partial = { ...nodes, [gone]: how } as HomeNodes;
          paint(homeModel(input()), partial);
          expect((nodes as unknown as Record<string, Paintable>)[box].hidden, `${box} sem ${gone} (${how})`).toBe(true);
          // Nenhum dos outros nós do bloco foi escrito pela metade.
          for (const key of watched) {
            if (key === gone) continue;
            const inBlock = (box === "xpBox" && key.startsWith("xp")) || (box === "statsBox" && ["wins", "rate", "streak", "winsLabel", "streakLabel"].includes(key)) || (box === "lastBox" && key.startsWith("last"));
            if (inBlock) expect(nodes[key].textContent, `${box} sem ${gone}: ${key}`).toBe(before[key]);
          }
        }
      }
    }
    // O que é opcional pode faltar sem esconder o bloco nem lançar erro.
    const optional = { xpBox: [], statsBox: ["winsLabel", "streakLabel"], lastBox: ["lastWhen", "lastAvatar"] } as const;
    for (const [box, list] of Object.entries(optional)) {
      for (const gone of list) {
        const nodes = allNodes();
        const partial = { ...nodes, [gone]: null } as HomeNodes;
        expect(() => paint(homeModel(input()), partial)).not.toThrow();
        expect((nodes as unknown as Record<string, Paintable>)[box].hidden, `${box} sem ${gone}`).toBe(false);
      }
    }
    // Sem a caixa do bloco, os números ainda são escritos nos nós que existem e nada lança erro.
    const noBoxes = allNodes();
    expect(() => paint(homeModel(input()), { ...noBoxes, xpBox: null, statsBox: undefined, lastBox: null })).not.toThrow();
    expect(noBoxes.wins.textContent).toBe("7");
    expect(noBoxes.lastScore.textContent).toBe("12 × 8");
  });
});

describe("ligar na Home montada", () => {
  // O módulo arma um relógio para a virada do dia; aqui ele só anda quando o teste manda.
  beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function el(text = "", display = "") {
    return { ...node(text), style: { width: "", display } };
  }

  function fakeHome() {
    const els: Record<string, ReturnType<typeof el>> = {
      "home-auth-logged": el("", "none"),
      "home-auth-cta": el("", "none"),
      "pb-lv": el("1"),
      "pb-wins": el("0v"),
      "hcl-name": el("—"),
      "hm-hello-name": el("vivente"),
      "hm-xp": el(),
      "hm-xp-fill": el(),
      "hm-xp-txt": el(),
      "hm-stats": el(),
      "hm-wins": el("0"),
      "hm-wins-lb": el("vitórias"),
      "hm-rate": el("—"),
      "hm-streak": el("0"),
      "hm-streak-lb": el("seguidas"),
      "hm-last": el(),
      "hm-last-when": el("Última contra os gaudérios"),
      "hm-last-score": el(),
      "hm-last-res": el(),
      "hm-last-vs": el(),
      "hm-last-av": el(),
      "hm-guest-prof": el(),
    };
    // Só acha por id (`#id`): um seletor de classe (`.id`), de tag ou sem prefixo não acha nada, como no navegador.
    const root = { querySelector: (selector: string) => (/^#[a-z0-9-]+$/i.test(selector) ? els[selector.slice(1)] ?? null : null) };
    return { els, root: root as unknown as ParentNode };
  }

  function fakeBrowser(storage: Record<string, string>) {
    const observers: Array<{ fire: () => void; targets: unknown[]; options: unknown[]; disconnected: boolean }> = [];
    class FakeObserver {
      private record = { fire: () => this.callback(), targets: [] as unknown[], options: [] as unknown[], disconnected: false };
      constructor(private callback: () => void) {
        observers.push(this.record);
      }
      observe(target: unknown, options?: unknown) {
        this.record.targets.push(target);
        this.record.options.push(options);
      }
      disconnect() {
        this.record.disconnected = true;
      }
    }
    let frames: Array<() => void> = [];
    const cancelled: number[] = [];
    const listeners: Array<{ type: string; fn: () => void }> = [];
    const doc = {
      visibilityState: "visible" as string,
      addEventListener: (type: string, fn: () => void) => listeners.push({ type, fn }),
      removeEventListener: (type: string, fn: () => void) => {
        const at = listeners.findIndex(item => item.type === type && item.fn === fn);
        if (at >= 0) listeners.splice(at, 1);
      },
    };
    vi.stubGlobal("MutationObserver", FakeObserver);
    vi.stubGlobal("document", doc);
    vi.stubGlobal("window", {
      localStorage: { getItem: (key: string) => storage[key] ?? null },
      requestAnimationFrame: (fn: () => void) => frames.push(fn),
      cancelAnimationFrame: (id: number) => cancelled.push(id),
    });
    return {
      observers,
      cancelled,
      doc,
      listeners,
      runFrames() {
        const due = frames;
        frames = [];
        due.forEach(fn => fn());
      },
      pendingFrames: () => frames.length,
    };
  }

  it("não lança erro sem raiz, sem navegador ou sem a Home", () => {
    expect(() => installHomeLive(null)()).not.toThrow();
    expect(() => installHomeLive(undefined)()).not.toThrow();
    const { root } = fakeHome();
    expect(() => installHomeLive(root)()).not.toThrow();
    fakeBrowser({});
    const empty = { querySelector: () => null } as unknown as ParentNode;
    expect(() => installHomeLive(empty)()).not.toThrow();
    const broken = { querySelector: () => { throw new Error("quebrou"); } } as unknown as ParentNode;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(() => installHomeLive(broken)()).not.toThrow();
    warn.mockRestore();
  });

  it("começa como visitante e mostra os números quando o jogo marca que alguém entrou", () => {
    const browser = fakeBrowser({
      truco_P5: JSON.stringify({ xp: 750, wins: 7, games: 10, streak: 3 }),
      truco_hist: JSON.stringify([{ ts: Date.now(), charName: "Gauchão", charAv: "🤠", score: "12×8", result: "win" }]),
    });
    const { els, root } = fakeHome();
    const stop = installHomeLive(root);
    expect(els["hm-xp"].hidden).toBe(true);
    expect(els["hm-hello-name"].textContent).toBe("vivente");
    // O jogo ainda não escreveu o nível e as vitórias: nada de resumo por enquanto.
    expect(els["hm-guest-prof"].hidden).toBe(true);
    expect(browser.observers).toHaveLength(1);
    expect(browser.observers[0].targets).toEqual([
      els["pb-wins"],
      els["pb-lv"],
      els["hcl-name"],
      els["home-auth-logged"],
      els["home-auth-cta"],
    ]);
    // O que acorda o módulo: texto reescrito (nível, vitórias, nome) e troca de style (entrar e sair).
    const text = { childList: true, characterData: true, subtree: true };
    const style = { attributes: true, attributeFilter: ["style"] };
    expect(browser.observers[0].options).toEqual([text, text, text, style, style]);

    // O jogo escreve várias coisas seguidas: vira um desenho só.
    els["pb-lv"].textContent = "2";
    els["pb-wins"].textContent = "7v";
    els["hcl-name"].textContent = "Maria da Silva";
    els["home-auth-logged"].style.display = "block";
    browser.observers[0].fire();
    browser.observers[0].fire();
    browser.observers[0].fire();
    expect(browser.pendingFrames()).toBe(1);
    browser.runFrames();
    expect(els["hm-hello-name"].textContent).toBe("Maria");
    expect(els["hm-xp"].hidden).toBe(false);
    expect(els["hm-xp-fill"].style.width).toBe("50%");
    expect(els["hm-stats"].hidden).toBe(false);
    expect(els["hm-rate"].textContent).toBe("70%");
    expect(els["hm-last"].hidden).toBe(false);
    expect(els["hm-last-when"].textContent).toBe("Última contra os gaudérios · hoje");
    expect(els["hm-guest-prof"].hidden).toBe(true);

    // Saiu da conta: some de novo.
    els["home-auth-logged"].style.display = "none";
    browser.observers[0].fire();
    browser.runFrames();
    expect(els["hm-xp"].hidden).toBe(true);
    expect(els["hm-stats"].hidden).toBe(true);
    expect(els["hm-last"].hidden).toBe(true);
    expect(els["hm-hello-name"].textContent).toBe("vivente");
    expect(els["hm-guest-prof"].hidden).toBe(false);
    expect(els["hm-guest-prof"].textContent).toBe("Neste aparelho: nível 2 · 7 vitórias contra os gaudérios.");
    stop();
  });

  it("cada número vai para o seu próprio elemento, com valores todos diferentes", () => {
    fakeBrowser({
      truco_P5: JSON.stringify({ xp: 750, wins: 7, games: 10, streak: 3 }),
      truco_hist: JSON.stringify([{ ts: Date.now() - 600_000, charName: "Gauchão", charAv: "🤠", score: "12×8", result: "win" }]),
    });
    const { els, root } = fakeHome();
    els["pb-lv"].textContent = "2";
    els["pb-wins"].textContent = "7v";
    els["hcl-name"].textContent = "Maria da Silva";
    els["home-auth-logged"].style.display = "block";
    const stop = installHomeLive(root);
    const shown = (id: string) => ({ text: els[id].textContent, hidden: els[id].hidden });
    // Tudo o que a Home escreve, elemento por elemento: um nó ligado ao id errado muda este quadro.
    expect(Object.fromEntries(Object.keys(els).map(id => [id, shown(id)]))).toEqual({
      "home-auth-logged": { text: "", hidden: true },
      "home-auth-cta": { text: "", hidden: true },
      "pb-lv": { text: "2", hidden: true },
      "pb-wins": { text: "7v", hidden: true },
      "hcl-name": { text: "Maria da Silva", hidden: true },
      "hm-hello-name": { text: "Maria", hidden: true },
      "hm-xp": { text: "", hidden: false },
      "hm-xp-fill": { text: "", hidden: true },
      "hm-xp-txt": { text: "Faltam 450 pontos pro nível 3", hidden: true },
      "hm-stats": { text: "", hidden: false },
      "hm-wins": { text: "7", hidden: true },
      "hm-wins-lb": { text: "vitórias", hidden: true },
      "hm-rate": { text: "70%", hidden: true },
      "hm-streak": { text: "3", hidden: true },
      "hm-streak-lb": { text: "seguidas", hidden: true },
      "hm-last": { text: "", hidden: false },
      "hm-last-when": { text: "Última contra os gaudérios · hoje", hidden: true },
      "hm-last-score": { text: "12 × 8", hidden: true },
      "hm-last-res": { text: "Vitória", hidden: true },
      "hm-last-vs": { text: "contra Gauchão, neste aparelho", hidden: true },
      "hm-last-av": { text: "🤠", hidden: true },
      "hm-guest-prof": { text: "", hidden: true },
    });
    expect(els["hm-xp-fill"].style.width).toBe("50%");
    expect(els["hm-last-res"].attrs["data-res"]).toBe("win");
    // Os elementos que o jogo é dono não ganham atributo nem largura da Home.
    for (const id of ["pb-lv", "pb-wins", "hcl-name", "home-auth-logged", "home-auth-cta"]) expect(els[id].attrs, id).toEqual({});
    stop();
  });

  it("lê o aparelho de novo a cada desenho: a última partida e o perfil de agora, não os da instalação", () => {
    const storage: Record<string, string> = {
      truco_P5: JSON.stringify({ xp: 750, wins: 7, games: 10, streak: 3 }),
      truco_hist: JSON.stringify([{ ts: Date.now() - 600_000, charName: "Gauchão", charAv: "🤠", score: "12×8", result: "win" }]),
    };
    const browser = fakeBrowser(storage);
    const { els, root } = fakeHome();
    els["pb-lv"].textContent = "2";
    els["pb-wins"].textContent = "7v";
    els["home-auth-logged"].style.display = "block";
    const stop = installHomeLive(root);
    expect(els["hm-last-score"].textContent).toBe("12 × 8");
    expect(els["hm-last-res"].textContent).toBe("Vitória");
    // O jogo grava uma derrota: o perfil e o histórico do aparelho mudam, e o jogo reescreve nível e vitórias.
    storage.truco_P5 = JSON.stringify({ xp: 780, wins: 7, games: 11, streak: 0, losses: 1 });
    storage.truco_hist = JSON.stringify([{ ts: Date.now(), charName: "Prenda", charAv: "👩", score: "10×12", result: "lose" }]);
    els["pb-wins"].textContent = "7v ";
    browser.observers[0].fire();
    browser.runFrames();
    expect(els["hm-last-score"].textContent).toBe("10 × 12");
    expect(els["hm-last-res"].textContent).toBe("Derrota");
    expect(els["hm-last-vs"].textContent).toBe("contra Prenda, neste aparelho");
    expect(els["hm-last-av"].textContent).toBe("👩");
    expect(els["hm-rate"].textContent).toBe("64%");
    expect(els["hm-streak"].textContent).toBe("0");
    expect(els["hm-xp-txt"].textContent).toBe("Faltam 420 pontos pro nível 3");
    // E quando o histórico some do aparelho, a partida some da tela.
    delete storage.truco_hist;
    browser.observers[0].fire();
    browser.runFrames();
    expect(els["hm-last"].hidden).toBe(true);
    stop();
  });

  it("ao voltar a aparecer, redesenha para o dia da última partida não ficar velho", () => {
    const browser = fakeBrowser({
      truco_P5: JSON.stringify({ xp: 750, wins: 7, games: 10, streak: 3 }),
      truco_hist: JSON.stringify([{ ts: Date.now(), charName: "Gauchão", charAv: "🤠", score: "12×8", result: "win" }]),
    });
    const { els, root } = fakeHome();
    els["pb-lv"].textContent = "2";
    els["pb-wins"].textContent = "7v";
    els["home-auth-logged"].style.display = "block";
    const stop = installHomeLive(root);
    expect(els["hm-last-when"].textContent).toBe("Última contra os gaudérios · hoje");
    expect(browser.listeners.map(item => item.type)).toEqual(["visibilitychange"]);

    // Escondida: nada. Voltou a aparecer: um desenho, com o dia de agora.
    const dayAfter = Date.now() + 26 * 3600e3;
    const clock = vi.spyOn(Date, "now").mockReturnValue(dayAfter);
    browser.doc.visibilityState = "hidden";
    browser.listeners[0].fn();
    expect(browser.pendingFrames()).toBe(0);
    browser.doc.visibilityState = "visible";
    browser.listeners[0].fn();
    expect(browser.pendingFrames()).toBe(1);
    browser.runFrames();
    expect(els["hm-last-when"].textContent).not.toBe("Última contra os gaudérios · hoje");
    clock.mockRestore();

    stop();
    expect(browser.listeners).toHaveLength(0);
  });

  it("na virada do dia redesenha sozinha, mesmo sem ninguém mexer na tela, e para quando desligada", () => {
    // Relógio inteiro de mentira (inclusive a data), começando um minuto antes da meia-noite.
    vi.useRealTimers();
    vi.useFakeTimers({ now: new Date(2026, 10, 20, 23, 59, 0) });
    const browser = fakeBrowser({
      truco_P5: JSON.stringify({ xp: 750, wins: 7, games: 10, streak: 3 }),
      truco_hist: JSON.stringify([{ ts: Date.now() - 600_000, charName: "Gauchão", charAv: "🤠", score: "12×8", result: "win" }]),
    });
    const { els, root } = fakeHome();
    els["pb-lv"].textContent = "2";
    els["pb-wins"].textContent = "7v";
    els["home-auth-logged"].style.display = "block";
    const stop = installHomeLive(root);
    expect(els["hm-last-when"].textContent).toBe("Última contra os gaudérios · hoje");

    // Falta 1 minuto e 1 segundo de folga: antes disso, nada.
    vi.advanceTimersByTime(60_000);
    expect(browser.pendingFrames()).toBe(0);
    vi.advanceTimersByTime(1_000);
    expect(browser.pendingFrames()).toBe(1);
    browser.runFrames();
    expect(els["hm-last-when"].textContent).toBe("Última contra os gaudérios · ontem");

    // Ele se arma de novo para a noite seguinte.
    vi.advanceTimersByTime(24 * 3_600_000);
    expect(browser.pendingFrames()).toBe(1);
    browser.runFrames();
    expect(els["hm-last-when"].textContent).toBe("Última contra os gaudérios · há 2 dias");

    stop();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(3 * 24 * 3_600_000);
    expect(browser.pendingFrames()).toBe(0);
  });

  it("o temporizador se rearma pela meia-noite local: dias de 23 h e de 25 h não deslocam o disparo", () => {
    const before = process.env.TZ;
    try {
      process.env.TZ = "America/New_York";
      // Garante que o fuso valeu: sem isso o teste não provaria nada.
      expect(new Date(2026, 2, 8, 12).getTimezoneOffset()).toBe(240);
      expect(new Date(2026, 2, 7, 12).getTimezoneOffset()).toBe(300);
      const HOUR = 3_600_000;
      const run = (startsAt: Date, dayHours: number) => {
        vi.useRealTimers();
        vi.useFakeTimers({ now: startsAt });
        const browser = fakeBrowser({
          truco_P5: JSON.stringify({ xp: 750, wins: 7, games: 10, streak: 3 }),
          truco_hist: JSON.stringify([{ ts: Date.now() - 600_000, charName: "Gauchão", charAv: "🤠", score: "12×8", result: "win" }]),
        });
        const { els, root } = fakeHome();
        els["home-auth-logged"].style.display = "block";
        const stop = installHomeLive(root);
        // Primeiro disparo: 00:00:01 do dia seguinte (falta 1 minuto e 1 segundo).
        vi.advanceTimersByTime(61_000);
        expect(browser.pendingFrames()).toBe(1);
        browser.runFrames();
        // O dia que começou agora tem `dayHours` horas: o segundo disparo cai na meia-noite local seguinte (+1 s), nem antes nem depois.
        vi.advanceTimersByTime(dayHours * HOUR - 1);
        expect(browser.pendingFrames(), "disparou antes da meia-noite local").toBe(0);
        vi.advanceTimersByTime(1);
        expect(browser.pendingFrames(), "não disparou na meia-noite local").toBe(1);
        browser.runFrames();
        stop();
        expect(vi.getTimerCount()).toBe(0);
      };
      // 8 de março: começa o horário de verão, o dia tem 23 horas (24 horas fixas passariam da meia-noite em 1 hora).
      run(new Date(2026, 2, 7, 23, 59, 0), 23);
      // 1º de novembro: acaba o horário de verão, o dia tem 25 horas (24 horas fixas disparariam 1 hora antes da meia-noite).
      run(new Date(2026, 9, 31, 23, 59, 0), 25);
    } finally {
      if (before === undefined) delete process.env.TZ;
      else process.env.TZ = before;
    }
  });

  it("depois de desligado não desenha mais nada", () => {
    const browser = fakeBrowser({});
    const { els, root } = fakeHome();
    const stop = installHomeLive(root);
    els["home-auth-logged"].style.display = "block";
    browser.observers[0].fire();
    expect(browser.pendingFrames()).toBe(1);
    stop();
    expect(browser.observers[0].disconnected).toBe(true);
    expect(browser.cancelled).toHaveLength(1);
    browser.runFrames();
    browser.observers[0].fire();
    expect(browser.pendingFrames()).toBe(0);
    expect(els["hm-xp"].hidden).toBe(true);
  });

  /** Põe um armazenamento próprio na janela falsa. */
  function setStorage(storage: unknown) {
    (window as unknown as { localStorage: unknown }).localStorage = storage;
  }

  it("segue de pé e não mostra número quando o navegador bloqueia o armazenamento", () => {
    const browser = fakeBrowser({});
    setStorage({
      getItem: () => {
        throw new Error("bloqueado");
      },
    });
    const { els, root } = fakeHome();
    // O jogo, sem conseguir ler, pintou o perfil inicial: nível 1 e 0v.
    els["pb-lv"].textContent = "1";
    els["pb-wins"].textContent = "0v";
    els["home-auth-logged"].style.display = "block";
    els["hcl-name"].textContent = "Maria";
    expect(() => installHomeLive(root)).not.toThrow();
    expect(browser.observers).toHaveLength(1);
    // O nome vem do jogo e continua; zero vitórias "bonitas" não são mostradas como se fossem do aparelho.
    expect(els["hm-hello-name"].textContent).toBe("Maria");
    expect(els["hm-xp"].hidden).toBe(true);
    expect(els["hm-stats"].hidden).toBe(true);
    expect(els["hm-last"].hidden).toBe(true);
    expect(els["hm-guest-prof"].hidden).toBe(true);
  });

  it("armazenamento que não existe ou que devolve coisa estranha também conta como bloqueado", () => {
    for (const odd of [null, undefined, {}, { getItem: () => undefined }, { getItem: () => 7 }, { getItem: () => ({}) }]) {
      const browser = fakeBrowser({});
      setStorage(odd);
      const { els, root } = fakeHome();
      // Os blocos já estavam na tela: o teste só passa se o módulo de fato os esconde.
      for (const id of ["hm-xp", "hm-stats", "hm-last", "hm-guest-prof"]) els[id].hidden = false;
      els["pb-lv"].textContent = "1";
      els["pb-wins"].textContent = "0v";
      els["home-auth-logged"].style.display = "block";
      expect(() => installHomeLive(root)).not.toThrow();
      for (const id of ["hm-xp", "hm-stats", "hm-last", "hm-guest-prof"]) expect(els[id].hidden, `${String(odd)} ${id}`).toBe(true);
      browser.runFrames();
    }
  });

  it("o próprio acesso a window.localStorage lançando (como o Chrome faz com cookies bloqueados) também esconde tudo", () => {
    const browser = fakeBrowser({});
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() {
        throw new Error("SecurityError: bloqueado");
      },
    });
    const { els, root } = fakeHome();
    for (const id of ["hm-xp", "hm-stats", "hm-last", "hm-guest-prof"]) els[id].hidden = false;
    els["pb-lv"].textContent = "1";
    els["pb-wins"].textContent = "0v";
    els["home-auth-logged"].style.display = "block";
    els["hcl-name"].textContent = "Maria";
    expect(() => installHomeLive(root)).not.toThrow();
    for (const id of ["hm-xp", "hm-stats", "hm-last", "hm-guest-prof"]) expect(els[id].hidden, id).toBe(true);
    expect(els["hm-hello-name"].textContent).toBe("Maria");
    browser.runFrames();
  });

  it("nada guardado, com o navegador deixando ler, mostra o perfil inicial", () => {
    fakeBrowser({});
    const { els, root } = fakeHome();
    els["pb-lv"].textContent = "1";
    els["pb-wins"].textContent = "0v";
    els["home-auth-logged"].style.display = "block";
    installHomeLive(root);
    expect(els["hm-xp"].hidden).toBe(false);
    expect(els["hm-xp-txt"].textContent).toBe("Faltam 300 pontos pro nível 2");
    expect(els["hm-stats"].hidden).toBe(false);
    expect(els["hm-wins"].textContent).toBe("0");
    expect(els["hm-last"].hidden).toBe(true);
  });

  it("leitura que passa a falhar depois esconde de novo o que estava na tela", () => {
    const browser = fakeBrowser({ truco_P5: JSON.stringify({ xp: 750, wins: 7, games: 10, streak: 3 }) });
    const { els, root } = fakeHome();
    els["pb-lv"].textContent = "2";
    els["pb-wins"].textContent = "7v";
    els["home-auth-logged"].style.display = "block";
    const stop = installHomeLive(root);
    expect(els["hm-stats"].hidden).toBe(false);
    setStorage({
      getItem: () => {
        throw new Error("bloqueado depois");
      },
    });
    browser.observers[0].fire();
    browser.runFrames();
    expect(els["hm-xp"].hidden).toBe(true);
    expect(els["hm-stats"].hidden).toBe(true);
    stop();
  });

  it("só lê o armazenamento: nenhuma gravação, nem remoção, em nenhum caminho", () => {
    const calls: string[] = [];
    const data: Record<string, string> = {
      truco_P5: JSON.stringify({ xp: 750, wins: 7, games: 10, streak: 3 }),
      truco_hist: JSON.stringify([{ ts: Date.now(), charName: "Gauchão", charAv: "🤠", score: "12×8", result: "win" }]),
    };
    const browser = fakeBrowser({});
    setStorage(
      new Proxy(
        {},
        {
          get: (_target, name) => {
            if (name === "getItem") return (key: string) => (calls.push(`getItem:${key}`), data[key] ?? null);
            return (...args: unknown[]) => {
              calls.push(`${String(name)}:${args.join(",")}`);
            };
          },
          set: (_target, name) => {
            calls.push(`set:${String(name)}`);
            return true;
          },
          deleteProperty: (_target, name) => {
            calls.push(`delete:${String(name)}`);
            return true;
          },
        },
      ),
    );
    const { els, root } = fakeHome();
    els["pb-lv"].textContent = "2";
    els["pb-wins"].textContent = "7v";
    els["home-auth-logged"].style.display = "block";
    const stop = installHomeLive(root);
    els["home-auth-logged"].style.display = "none";
    browser.observers[0].fire();
    browser.runFrames();
    els["home-auth-logged"].style.display = "block";
    browser.listeners[0].fn();
    browser.runFrames();
    stop();
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.filter(call => !call.startsWith("getItem:"))).toEqual([]);
    expect(new Set(calls)).toEqual(new Set(["getItem:truco_P5", "getItem:truco_hist"]));
  });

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

  it("não grava, não fala com a rede e não mexe no navegador em caminho nenhum, nem quando a última partida é escondida", () => {
    const events: string[] = [];
    const windowReads = new Set<string>();
    const documentReads = new Set<string>();
    const network = vi.fn();
    for (const name of ["fetch", "XMLHttpRequest", "WebSocket", "EventSource"]) vi.stubGlobal(name, network);
    vi.stubGlobal("navigator", { sendBeacon: network });
    const histories: Array<string | null> = [
      null,
      JSON.stringify([{ ts: Date.now(), charName: "Gauchão", charAv: "🤠", score: "12×8", result: "win" }]),
      JSON.stringify([{ ts: Date.now(), charName: "Gauchão", charAv: "🤠", score: "99×98", result: "win" }]),
      JSON.stringify([{ ts: Date.now(), charName: "Gauchão", charAv: "🤠", score: "16×15", result: "lose" }]),
      JSON.stringify([{ ts: Date.now(), charName: "Gauchão", charAv: "🤠", score: "0×12", result: "win" }]),
      JSON.stringify([{ ts: Date.now(), charName: "Gauchão", charAv: "🤠", score: "12x8", result: "win" }]),
      JSON.stringify([{ ts: Date.now(), charName: "Gauchão", charAv: "🤠", score: "12×8", result: "draw" }]),
      JSON.stringify([{ ts: 0, charName: " ", score: "12×8", result: "win" }]),
      "{não é json",
      "[]",
      "{}",
    ];
    const profiles: Array<string | null> = [
      null,
      JSON.stringify({ xp: 750, wins: 7, games: 10, streak: 3 }),
      JSON.stringify({ xp: 9, wins: 99, games: 1, streak: 0 }), // não bate com a tela
      "{não é json",
    ];
    for (const history of histories) {
      for (const profile of profiles) {
        for (const logged of [true, false]) {
          const data: Record<string, string> = {};
          if (history !== null) data.truco_hist = history;
          if (profile !== null) data.truco_P5 = profile;
          const browser = fakeBrowser({});
          const record = (kind: string) => (...args: unknown[]) => events.push(`${kind}:${args.map(String).join(",")}`);
          const storage = new Proxy(
            {},
            {
              get: (_target, name) => (name === "getItem" ? (key: string) => (events.push(`getItem:${key}`), data[key] ?? null) : record(String(name))),
              set: (_target, name) => (events.push(`set:${String(name)}`), true),
              deleteProperty: (_target, name) => (events.push(`delete:${String(name)}`), true),
            },
          );
          const base = window as unknown as Record<string, unknown>;
          base.localStorage = storage;
          vi.stubGlobal(
            "window",
            new Proxy(base, {
              get: (target, name) => (windowReads.add(String(name)), target[name as string]),
              set: (_target, name) => (events.push(`window.set:${String(name)}`), true),
            }),
          );
          vi.stubGlobal(
            "document",
            new Proxy(browser.doc as unknown as Record<string, unknown>, {
              get: (target, name) => (documentReads.add(String(name)), target[name as string]),
              set: (_target, name) => (events.push(`document.set:${String(name)}`), true),
            }),
          );
          const { els, root } = fakeHome();
          els["pb-lv"].textContent = "2";
          els["pb-wins"].textContent = "7v";
          els["hcl-name"].textContent = "Maria da Silva";
          els["home-auth-logged"].style.display = logged ? "block" : "none";
          const stop = installHomeLive(root);
          browser.observers[0].fire();
          browser.runFrames();
          els["home-auth-logged"].style.display = logged ? "none" : "block";
          browser.observers[0].fire();
          browser.runFrames();
          browser.listeners[0].fn();
          browser.runFrames();
          vi.advanceTimersByTime(26 * 3_600_000); // passa uma virada do dia
          browser.runFrames();
          stop();
        }
      }
    }
    // Só leu, e só estas duas chaves.
    expect(new Set(events)).toEqual(new Set(["getItem:truco_P5", "getItem:truco_hist"]));
    expect(network).not.toHaveBeenCalled();
    // E o que tocou na janela e no documento é só o que o módulo declara usar.
    expect([...windowReads].filter(name => !["cancelAnimationFrame", "localStorage", "requestAnimationFrame"].includes(name))).toEqual([]);
    expect(windowReads.has("localStorage") && windowReads.has("requestAnimationFrame")).toBe(true);
    expect([...documentReads].filter(name => !["addEventListener", "removeEventListener", "visibilityState"].includes(name))).toEqual([]);
    expect(documentReads.has("visibilityState")).toBe(true);
  });
});
