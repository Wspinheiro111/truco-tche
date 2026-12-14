/**
 * Comportamento da Home: o que ela mostra, recusa e grava, a partir do que está guardado no aparelho e do que o jogo
 * escreveu na tela. Este arquivo não lê código-fonte nenhum (nem o do jogo, nem o do cliente): os testes que leem o
 * código do motor e do resto do cliente (censo estrutural e contrato com o motor) estão em homeEngineCensus.test.ts
 * desde a rodada 5 (P3-20-07), e só eles precisam ser revistos quando o motor muda.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHARS } from "./characters";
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

  it("devolve o placar inteiro e o lado certo para cada um dos 189 finais, nas duas orientações", () => {
    // Feito à parte da regra do módulo: a meta 12 (vencedor 12 a 17, perdedor 0 a 11) e a meta 15 (vencedor 15 a 20, perdedor 0 a 14), as duas de partidas antigas, e a meta 18 de hoje (vencedor 18 a 23, perdedor 0 a 17).
    const finals = new Set<string>();
    for (let w = 12; w <= 17; w++) for (let l = 0; l <= 11; l++) finals.add(`${w}:${l}`);
    for (let w = 15; w <= 20; w++) for (let l = 0; l <= 14; l++) finals.add(`${w}:${l}`);
    for (let w = 18; w <= 23; w++) for (let l = 0; l <= 17; l++) finals.add(`${w}:${l}`);
    expect(finals.size).toBe(189);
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

    it("recusa o que o parecer apontou, nos dois sentidos", () => {
      for (const [winner, loser] of [
        [16, 15], // o perdedor teria chegado à meta de 15 antes do fim
        [99, 98],
        [17, 15],
        [17, 16],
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
        [18, 0, "meta 18, a menor vitória"],
        [18, 17, "meta 18, perdedor no teto"],
        [19, 16, "meta 18, 16 + 3"],
        [23, 17, "17 + Contra-Flor (6) na meta 18, o maior placar possível"],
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
        [17, 17, "empate"],
        [18, 18, "empate"],
        [23, 18, "o perdedor teria chegado a 18"],
        [24, 0, "acima de 17 + 6"],
        [24, 17, "acima de 17 + 6"],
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

    it("confere com o modelo de todas as partidas possíveis (meta fixa de 12, de 15 ou de 18), placar por placar", () => {
      const withTwelve = finalScoresWithTarget(12);
      const withFifteen = finalScoresWithTarget(15);
      const withEighteen = finalScoresWithTarget(18);
      const finals = new Set([...withTwelve, ...withFifteen, ...withEighteen]);
      const pairs = new Set<string>();
      for (const key of finals) {
        const [, a, b] = /^(?:hu|ai):(\d+)×(\d+)$/.exec(key) as RegExpExecArray & string[];
        pairs.add(`${Math.max(Number(a), Number(b))}×${Math.min(Number(a), Number(b))}`);
      }
      // Meta 12: vencedor de 12 a 17 e perdedor de 0 a 11 (72). Meta 15: vencedor de 15 a 20 e perdedor de
      // 0 a 14 (90). Meta 18: vencedor de 18 a 23 e perdedor de 0 a 17 (108). Uniao das tres: 189 placares.
      expect(pairs.size).toBe(189);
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
      expect(accepted).toBe(189);
      // Direto na regra, além do que cabe no texto: placares grandes, negativos e extremos nunca valem.
      let direct = 0;
      for (let winner = -5; winner <= 300; winner++) {
        for (let loser = -5; loser <= 300; loser++) {
          if (isPossibleFinalScore(winner, loser)) direct++;
        }
      }
      expect(direct).toBe(189);
      for (const huge of [1e9, Number.MAX_SAFE_INTEGER, Number.MAX_VALUE, -1e9]) {
        expect(isPossibleFinalScore(huge, 0), String(huge)).toBe(false);
        expect(isPossibleFinalScore(12, huge), String(huge)).toBe(false);
        expect(isPossibleFinalScore(huge, huge), String(huge)).toBe(false);
      }
      expect(isPossibleFinalScore(12, -0)).toBe(true); // -0 é zero: o jogo nunca grava -0, mas a regra não o recusa por isso
    });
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
      ["24×0", "win"],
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
    expect(nodes.lastAvatar.attrs["data-ico"]).toBe("gauderio");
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
