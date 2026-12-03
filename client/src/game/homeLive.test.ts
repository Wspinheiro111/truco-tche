import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TARGET_1V1 } from "@shared/gameEngine";
import {
  dayLabel,
  homeModel,
  installHomeLive,
  levelOf,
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
    expect(runtime).toContain("function lvlOf(xp){let l=1;while(300*l*l<=xp)l++;return l;}");
  });

  it("o jogo continua escrevendo e guardando do jeito que este módulo lê", () => {
    // Quem entrou: o jogo liga o cartão com display "block".
    expect(runtime).toContain("ctaLog.style.display = 'block'");
    // Vitórias na tela: número seguido de "v".
    expect(runtime).toContain("textContent=TT_P.wins+'v'");
    // Perfil e histórico do aparelho.
    expect(runtime).toContain("localStorage.getItem('truco_P5')");
    expect(runtime).toContain("localStorage.setItem('truco_P5'");
    expect(runtime).toContain("localStorage.setItem('truco_hist'");
    // Formato de cada partida guardada: "12×8" e 'win' | 'lose'.
    expect(runtime).toContain("score:TT_G.score.hu+'×'+TT_G.score.ai,result:winner==='hu'?'win':'lose'");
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
    expect(runtime).toContain("TT_P.games++;");
    expect(runtime).toContain("if(hw){TT_P.wins++;TT_P.streak++;TT_P.bestStreak=Math.max(TT_P.bestStreak||0,TT_P.streak);}");
    expect(runtime).toContain("else{TT_P.losses++;TT_P.streak=0;}");
    // Nenhum outro lugar mexe nesses contadores.
    expect(runtime.match(/TT_P\.(games|wins|losses|streak)\s*(\+\+|--|\+=|-=|=[^=])/g)).toEqual([
      "TT_P.games++",
      "TT_P.wins++",
      "TT_P.streak++",
      "TT_P.losses++",
      "TT_P.streak=0",
    ]);
    // Perfil gravado inteiro e lido por cima do inicial: campo que falta vale o do perfil inicial.
    expect(runtime).toContain("TT_P={...DEFAULT_P,...JSON.parse(s)}");
    expect(runtime).toContain("const DEFAULT_P = {name:'Peão',wins:0,losses:0,games:0,xp:0,coins:0");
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
    expect(runtime).toContain("const target=(CFG&&CFG.variant15)?15:TARGET_1v1;");
    expect(runtime).toContain("TT_G.score.ai=Math.min(TT_G.target,TT_G.score.ai+1);");
    expect(runtime).toContain("if(TT_G.score[hw]>=TT_G.target){endGame(hw);return;}");
    expect(runtime).toContain("if(TT_G.score.hu>=TT_G.target){endGame('hu');return;}");
    expect(runtime).toContain("if(TT_G.score.ai>=TT_G.target){endGame('ai');return;}");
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
  afterEach(() => vi.unstubAllGlobals());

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
      els["pb-lv"].textContent = "1";
      els["pb-wins"].textContent = "0v";
      els["home-auth-logged"].style.display = "block";
      expect(() => installHomeLive(root)).not.toThrow();
      expect(els["hm-xp"].hidden, String(odd)).toBe(true);
      expect(els["hm-stats"].hidden, String(odd)).toBe(true);
      browser.runFrames();
    }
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
