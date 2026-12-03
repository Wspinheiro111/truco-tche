import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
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

function input(over: Partial<HomeInput> = {}): HomeInput {
  return {
    logged: true,
    accountName: "Maria da Silva",
    levelText: "2",
    winsText: "7v",
    profileRaw: JSON.stringify({ name: "Peão", xp: 750, wins: 7, games: 10, streak: 3 }),
    historyRaw: JSON.stringify([
      { ts: NOON - 3_600_000, charName: "Gauchão", charAv: "🤠", score: "12×8", result: "win", duration: 300 },
    ]),
    now: NOON,
    ...over,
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
    expect(parseProfile(JSON.stringify({ games: null, wins: 1 }))).toEqual({ xp: 0, wins: 1, games: 0, streak: 0 });
    expect(parseProfile(JSON.stringify({ streak: 1e12 }))).toBeNull();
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

  it("diz há quantos dias foi, pelo calendário", () => {
    expect(dayLabel(NOON - 60_000, NOON)).toBe("hoje");
    expect(dayLabel(new Date(2026, 10, 19, 23, 59).getTime(), new Date(2026, 10, 20, 0, 1).getTime())).toBe("ontem");
    expect(dayLabel(new Date(2026, 10, 15, 9, 0).getTime(), NOON)).toBe("há 5 dias");
    expect(dayLabel(new Date(2026, 9, 1, 9, 0).getTime(), NOON)).toBe("");
    expect(dayLabel(NOON + 3 * 86_400_000, NOON)).toBe("");
    expect(dayLabel(Number.NaN, NOON)).toBe("");
    expect(dayLabel(1e16, NOON)).toBe("");
    expect(dayLabel(NOON, 1e16)).toBe("");
    expect(dayLabel(8.64e15, NOON)).toBe("");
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

  it("segue de pé quando o navegador bloqueia o armazenamento", () => {
    const browser = fakeBrowser({});
    (window as unknown as { localStorage: unknown }).localStorage = {
      getItem: () => {
        throw new Error("bloqueado");
      },
    };
    const { els, root } = fakeHome();
    els["home-auth-logged"].style.display = "block";
    els["hcl-name"].textContent = "Maria";
    expect(() => installHomeLive(root)).not.toThrow();
    expect(browser.observers).toHaveLength(1);
    // Sem leitura, vale o perfil inicial, que bate com o que o jogo mostra (nível 1, 0v).
    expect(els["hm-stats"].hidden).toBe(false);
    expect(els["hm-wins"].textContent).toBe("0");
    expect(els["hm-last"].hidden).toBe(true);
  });
});
