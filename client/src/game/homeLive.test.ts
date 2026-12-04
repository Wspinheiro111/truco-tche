import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TARGET_1V1, TRUCO_POINTS } from "@shared/gameEngine";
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
        while (j < n && source[j] !== "\n") j++;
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
      while (i < n && source[i] !== "\n") i++;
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

  it("concorda com o analisador do TypeScript sobre onde estão os textos e as expressões regulares do jogo", () => {
    const tree = ts.createSourceFile("game-runtime.js", runtime, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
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
    // Nenhum outro lugar mexe nesses contadores.
    expect([...(game.match(/TT_P\.(games|wins|losses|streak)(\+\+|--|\+=|-=|=[^=])/g) ?? [])].sort()).toEqual(
      ["TT_P.games++", "TT_P.wins++", "TT_P.streak++", "TT_P.losses++", "TT_P.streak=0"].sort(),
    );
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
      for (let mine = 0; mine <= 40; mine++) {
        for (let theirs = 0; theirs <= 40; theirs++) {
          const canWin = finals.has(`hu:${mine}×${theirs}`);
          const canLose = finals.has(`ai:${mine}×${theirs}`);
          expect(parseLastMatch(entry(`${mine}×${theirs}`, "win")) !== null, `${mine}×${theirs} vitória`).toBe(canWin);
          expect(parseLastMatch(entry(`${mine}×${theirs}`, "lose")) !== null, `${mine}×${theirs} derrota`).toBe(canLose);
          if (canWin) accepted++;
        }
      }
      expect(accepted).toBe(126);
    });

    it("o modelo parte do que o jogo faz: onde ele soma placar, e quanto cada jogada soma, no máximo", () => {
      // Estes testes leem o texto do jogo (sem comentários e sem espaços sobrando). Não provam o jogo: travam o
      // texto em que a conta se apoia. Se o jogo mudar, eles quebram de propósito, para alguém rever a
      // constante MAX_AWARD de homeLive.ts e esta lista.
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

    it("nenhuma outra porta muda o placar: sem acesso por colchetes ao jogo, sem apelido, sem desestruturar, sem nova mão com placar", () => {
      // Este teste fecha as portas por onde o placar poderia mudar sem passar pelas gravações listadas acima. Como
      // o outro, não prova o jogo: trava o texto, e quem mudar o jogo precisa rever MAX_AWARD e estas listas.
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
    const root = { querySelector: (selector: string) => els[selector.slice(1)] ?? null };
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

  it("o código do módulo não tem nenhuma chamada que grave ou apague no armazenamento", () => {
    const source = readFileSync(resolve(process.cwd(), "client/src/game/homeLive.ts"), "utf8")
      .split("\n")
      .filter(line => !line.trimStart().startsWith("//") && !line.trimStart().startsWith("*") && !line.trimStart().startsWith("/*"))
      .join("\n");
    expect(source).not.toMatch(/setItem|removeItem|\.clear\s*\(|sessionStorage|indexedDB|document\.cookie/);
    expect(source.match(/localStorage/g)).toHaveLength(1);
    expect(source).toContain("window.localStorage.getItem(key)");
  });
});
