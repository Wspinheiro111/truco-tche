// P2-058-01 (lado online, 1×1): o botão Correr fica disponível na vez do adversário, enquanto a mão está na fase de
// jogada (o pé pode correr antes de a mão jogar). Truco, Envido e Flor continuam só na vez de quem joga, e equipes
// ficam como estavam. Roda a função real renderOnlineGame do runtime; só a barra de ações tem DOM de verdade.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { calcEnvido } from "@shared/gameEngine";

const runtime = readFileSync(resolve(process.cwd(), "client/public/game-runtime.js"), "utf8");

/** O texto de uma função de nível superior (do `function nome(` até a chave na coluna 0). */
function topLevelFunction(name: string): string {
  const match = new RegExp(`^(?:async )?function ${name}\\(`, "m").exec(runtime);
  if (!match) throw new Error(`função ${name} não encontrada`);
  const end = runtime.indexOf("\n}\n", match.index);
  return runtime.slice(match.index, end + 2);
}

/** Qualquer leitura, chamada ou atribuição devolve outro objeto desses (o DOM e as telas que não importam aqui). */
function mute(): any {
  const target = function () {};
  return new Proxy(target, {
    get: (_t, key) => (key === Symbol.toPrimitive ? () => "" : key === "then" ? undefined : mute()),
    apply: () => mute(),
    construct: () => mute(),
    set: () => true,
  });
}

type Button = { textContent: string; className: string; onclick: unknown; type: string };

/** Elemento novo: guarda o que a tela escreve (texto, classe, clique) e aceita qualquer outra chamada. */
function element(): any {
  const own: Record<string, unknown> = { textContent: "", className: "", onclick: null, type: "", disabled: false };
  return new Proxy(own, {
    get: (target, key) => (key in target ? target[key as string] : typeof key === "symbol" ? undefined : mute()),
    set: (target, key, value) => { target[key as string] = value; return true; },
  });
}

/** `real`: funções do runtime carregadas de verdade junto do renderOnlineGame (por exemplo as respostas do Truco). */
function loadBar(extra: Record<string, unknown> = {}, real: string[] = []) {
  const actions = {
    dataset: {} as Record<string, string>,
    children: [] as Button[],
    replaceChildren() { this.children = []; },
    append(...nodes: Button[]) { this.children.push(...nodes); },
    appendChild(node: Button) { this.children.push(node); },
  };
  const store: Record<string, any> = {
    Math, Date, JSON, Object, Array, String, Number, Boolean,
    setInterval: () => 0, clearInterval: () => undefined, setTimeout: () => 0, clearTimeout: () => undefined,
    document: {
      // As telas de resposta (m-online-truco, m-online-envido) não existem nesta mesa: null, como no navegador.
      getElementById: (id: string) => (id === "og-actions" ? actions : id.startsWith("m-online-") ? null : mute()),
      createElement: () => element(),
      querySelector: () => mute(),
    },
    window: { _ogResolvedTrick: null },
    calcEnvido,
    TT_TN: { 2: "Truco", 3: "Retruco", 4: "Vale Quatro" },
    TT_TP: { 1: 1, 2: 2, 3: 3, 4: 4 },
    onlineCanAnswerFlor: () => false,
    // Pontos da mão inteira (P3-070-01): aqui a mão não tem carta na mesa, então é o envido da própria mão.
    onlineMyEnvidoPoints: (s: { myHand?: unknown[] }) => (s.myHand?.length ? calcEnvido(s.myHand as never).pts : null),
    // Equipes: a mesa normalizada é a própria (o teste só confere a barra).
    normalizeTeamStateForTable: (s: unknown) => s,
    // Rótulo do botão: "título|subtítulo", para a asserção ler o que a tela mostra.
    setOnlineBtnLabel: (btn: Button, title: string, sub: string) => { btn.textContent = `${title}|${sub}`; },
    ...extra,
  };
  const local = new Set(["renderOnlineGame", ...real]);
  const world = new Proxy(store, {
    has: (_t, key) => typeof key === "string" && !local.has(key),
    get: (target, key) => (key in target ? target[key as string] : typeof key === "symbol" ? undefined : mute()),
    set: (target, key, value) => { target[key as string] = value; return true; },
  });
  const realSource = real.map(name => topLevelFunction(name)).join("\n");
  const factory = new Function("__world", `with (__world) { ${realSource}\n${topLevelFunction("renderOnlineGame")}\nreturn { renderOnlineGame }; }`);
  const { renderOnlineGame } = factory(world) as { renderOnlineGame: (state: unknown) => void };
  const labels = () => actions.children.map(btn => btn.textContent);
  return { render: renderOnlineGame, labels, actions, store };
}

const cards = [{ id: "c1", rank: 4, suit: "Copas", tv: 1, ev: 4 }, { id: "c2", rank: 10, suit: "Bastos", tv: 5, ev: 0 }, { id: "c3", rank: 7, suit: "Espadas", tv: 12, ev: 7 }];

// Mesa 1×1 em que eu sou o pé (p2). `turn` diz de quem é a vez; `currentPlayer` é o que a tela lê.
const state = (extra: Record<string, unknown> = {}) => ({
  phase: "playing", turn: "p1", currentPlayer: "p1", myRole: "p2", myName: "Você", opponentName: "Gaudério",
  myHand: cards, opponentCardCount: 3, table: [], roundWins: [], score: { p1: 4, p2: 4 }, target: 18,
  mano: "p1", handMano: "p1", trucoLevel: 1, trucoCaller: null, lastTrucoCaller: null,
  envidoChain: [], envidoBet: 0, envidoCaller: null, envidoResolved: false, envidoPoints: { p1: 0, p2: 0 },
  hasFlor: { p1: false, p2: false }, florChain: [], florBet: 0, florCaller: null,
  canTruco: false, canEnvido: false, canFlor: false, foldPoints: 2, isTeamGame: false,
  ...extra,
});

describe("Correr na vez do adversário (1×1, P2-058-01)", () => {
  it("o pé vê só Correr enquanto o mão ainda não jogou (a chance de Envido vale 2)", () => {
    const bar = loadBar();
    bar.render(state({ currentPlayer: "p1", foldPoints: 2 }));
    expect(bar.labels()).toEqual(["Correr|perde 2"]);
  });

  it("depois da primeira carta do mão, o pé continua podendo correr, com o valor que a mão tem", () => {
    const bar = loadBar();
    bar.render(state({ currentPlayer: "p1", foldPoints: 1, trucoLevel: 1 }));
    expect(bar.labels()).toEqual(["Correr|perde 1"]);
  });

  it("na minha vez, Truco, Envido e Correr continuam aparecendo como antes", () => {
    const bar = loadBar();
    bar.render(state({ currentPlayer: "p2", canTruco: true, canEnvido: true, foldPoints: 2 }));
    expect(bar.labels()).toEqual(["Truco|vale 2", "Envido|tens 7", "Correr|perde 2"]);
  });

  it("o valor atualizado redesenha a barra mesmo com a mesma vez (foldPoints entra na chave)", () => {
    const bar = loadBar();
    bar.render(state({ currentPlayer: "p1", foldPoints: 2 }));
    bar.render(state({ currentPlayer: "p1", foldPoints: 1 }));
    expect(bar.labels()).toEqual(["Correr|perde 1"]);
  });

  it("em equipes (2×2/3×3) quem não está na vez também ganha o Correr da equipe (decisão do Will, 14/12)", () => {
    const bar = loadBar();
    bar.render(state({ currentPlayer: "p1", isTeamGame: true, participants: [] }));
    expect(bar.labels()).toEqual(["Correr|perde 2"]);
  });

  it("em equipes, com Truco pendente, quem não responde também vê Correr (canFold do servidor; achado do Codex no #59)", () => {
    const bar = loadBar();
    bar.render(state({ phase: "truco_neg", currentPlayer: "p2", isTeamGame: true, participants: [], canFold: true, foldPoints: 1, trucoLevel: 2 }));
    expect(bar.labels()).toEqual(["Correr|perde 1"]);
  });

  // P2-059-03 (GPT, rodada de encerramento): em equipes quem responde ao Truco usa só o Não quero, que paga o mesmo
  // que o Correr pagaria (foldPoints): 2 no primeiro Truco antes da primeira carta com o Envido aberto, 1 depois, e
  // 2 e 3 com Retruco e Vale Quatro pendentes. Não há segundo botão de Correr para ele.
  const answerBar = (level: number, foldPoints: number, isTeamGame = true) => {
    const bar = loadBar({}, ["renderOnlineTrucoAnswer"]);
    const trucoCall = { dataset: { level: String(level) } };
    const realGet = bar.store.document.getElementById;
    bar.store.document.getElementById = (id: string) => (id === "m-online-truco" ? trucoCall : realGet(id));
    bar.render(state({ phase: "truco_neg", currentPlayer: "p2", isTeamGame, participants: [], canFold: true, foldPoints, trucoLevel: level }));
    return bar;
  };

  it("em equipes, quem responde ao primeiro Truco vê só Quero, Retruco e Não quero, com o valor do Correr (P2-059-03)", () => {
    // Antes da primeira carta, Envido aberto: Não quero perde 2 (igual ao Correr dos outros), sem botão de Correr.
    expect(answerBar(2, 2).labels()).toEqual(["Quero|vale 2", "Retruco|vale 3", "Não quero|perde 2"]);
    // Depois da primeira carta (ou com o Envido resolvido): Não quero perde 1.
    expect(answerBar(2, 1).labels()).toEqual(["Quero|vale 2", "Retruco|vale 3", "Não quero|perde 1"]);
  });

  it("em equipes, com Retruco e Vale Quatro pendentes, o Não quero perde 2 e 3 e não há Correr para quem responde", () => {
    expect(answerBar(3, 2).labels()).toEqual(["Quero|vale 3", "Vale Quatro|vale 4", "Não quero|perde 2"]);
    expect(answerBar(4, 3).labels()).toEqual(["Quero|vale 4", "Não quero|perde 3"]);
  });

  it("em equipes, o valor do Não quero redesenha a barra quando muda (foldPoints na chave)", () => {
    const bar = answerBar(2, 2);
    bar.render(state({ phase: "truco_neg", currentPlayer: "p2", isTeamGame: true, participants: [], canFold: true, foldPoints: 1, trucoLevel: 2 }));
    expect(bar.labels().at(-1)).toBe("Não quero|perde 1");
  });

  it("no 1×1 o Não quero ao Truco continua perdendo 1, mesmo com o foldPoints em 2 (a recusa histórica fica como estava)", () => {
    expect(answerBar(2, 2, false).labels()).toEqual(["Quero|vale 2", "Retruco|vale 3", "Não quero|perde 1"]);
    expect(answerBar(3, 2, false).labels()).toEqual(["Quero|vale 3", "Vale Quatro|vale 4", "Não quero|perde 2"]);
  });

  it("P3-070-R2-01: em equipes, o botão Flor fora da vez usa as cartas do próprio assento (p2 a p6), nunca a carta de p1", () => {
    const own = [{ id: "7-Ouros", rank: 7, suit: "Ouros", tv: 12, ev: 7 }, { id: "6-Ouros", rank: 6, suit: "Ouros", tv: 3, ev: 6 }, { id: "5-Ouros", rank: 5, suit: "Ouros", tv: 2, ev: 5 }];
    const wrong = { id: "7-Copas", rank: 7, suit: "Copas", tv: 11, ev: 7 }; // carta de outro jogador (a de p1 antes da normalização)
    const expected = calcEnvido(own as never).pts;
    for (const seat of ["p2", "p3", "p4", "p5", "p6"]) {
      const bar = loadBar({ sioGameState: null }, ["onlineMyEnvidoPoints", "onlineNegotiationKey", "onlineHandRef", "onlineAnswerContext", "onlineAnswerContextValid", "normalizeTeamStateForTable", "onlineCanAnswerFlor"]);
      bar.render(state({
        phase: "envido_neg", isTeamGame: true, participants: [], myRole: seat, team: Number(seat.slice(1)) % 2 ? "A" : "B",
        turn: "p1", currentPlayer: "p1", canFlorAnswer: true, canFold: false, hasFlor: { [seat]: true },
        myHand: own.slice(1), roundWins: [],
        // A carta de p1 é de outro jogador e vem primeiro; a minha (7 de Ouros) já está na mesa.
        table: [{ player: "p1", card: wrong }, { player: seat, card: own[0] }],
        envidoCaller: "p1", envidoChain: ["envido"], envidoBet: 2, trucoLevel: 1, roomCode: "SALA1", handMano: "p1",
      }));
      expect(bar.labels()).toEqual([`Flor|tens ${expected}`, "Não quero|"]);
    }
  });

  describe("P3-070-R2-02: Flor e Não quero fora da vez travam juntos e o retorno atrasado não mexe em outra negociação", () => {
    const REAL = ["onlineMyEnvidoPoints", "onlineNegotiationKey", "onlineHandRef", "onlineAnswerContext", "onlineAnswerContextValid", "normalizeTeamStateForTable", "onlineCanAnswerFlor"];
    const raw = (chain: string[], caller: string, hand = "p1") => state({
      phase: "envido_neg", isTeamGame: true, participants: [], myRole: "p4", team: "B", turn: "p2", currentPlayer: "p2", canFlorAnswer: true,
      canFold: false, hasFlor: { p4: true }, myHand: cards, roundWins: [], table: [], envidoCaller: caller, envidoChain: chain,
      envidoBet: 2, trucoLevel: 1, roomCode: "SALA1", handMano: hand,
    });
    function open() {
      const calls: Array<{ type: string; cb: (r: { ok?: boolean; error?: string }) => void }> = [];
      const toasts: string[] = [];
      const first = raw(["envido"], "p1");
      const verses: unknown[] = [];
      const syncs: number[] = [];
      const bar = loadBar({
        sioGameState: first, toast: (m: string) => toasts.push(m), syncOnlineStateNow: () => syncs.push(1),
        // Navegação, conta e sala do clique (P3-070-R3-01): o retorno só vale se continuarem os mesmos.
        onlineNavigationGen: 1, sioRoom: "SALA1", currentSocketUserId: () => 7,
        fxFlorCtxNow: () => ({ ctx: "da-flor" }), fxMyFlorVerse: (c: unknown) => verses.push(c),
        emitOnlineGameplayAction: (type: string, _p: unknown, cb: (r: { ok?: boolean; error?: string }) => void) => calls.push({ type, cb }),
      }, REAL);
      bar.render(first);
      const [flor, refuse] = bar.actions.children as unknown as Array<{ onclick: () => void; disabled: boolean }>;
      return { bar, calls, toasts, flor, refuse, verses, syncs };
    }

    it("clicar em Flor trava Flor e Não quero; um segundo clique em qualquer um não manda nada", () => {
      const { calls, flor, refuse } = open();
      flor.onclick();
      expect(flor.disabled).toBe(true); expect(refuse.disabled).toBe(true);
      flor.onclick(); refuse.onclick();
      expect(calls.map(c => c.type)).toEqual(["call_flor"]);
    });

    it("clicar em Não quero trava os dois; erro da MESMA negociação libera e avisa", () => {
      const { calls, toasts, flor, refuse } = open();
      refuse.onclick();
      expect(flor.disabled).toBe(true); expect(refuse.disabled).toBe(true);
      calls[0].cb({ error: "falhou" });
      expect(flor.disabled).toBe(false); expect(refuse.disabled).toBe(false);
      expect(toasts).toEqual(["falhou"]);
    });

    it("ACK atrasado com erro, depois de a negociação mudar (Envido subido), não reabilita nem mostra erro", () => {
      for (const which of ["flor", "refuse"] as const) {
        const { bar, calls, toasts, flor, refuse } = open();
        (which === "flor" ? flor : refuse).onclick();
        // A negociação seguiu: o adversário subiu o Envido (cadeia e quem pediu mudaram).
        bar.store.sioGameState = raw(["envido", "real_envido"], "p2");
        calls[0].cb({ error: "Flor unavailable" });
        expect(flor.disabled).toBe(true); expect(refuse.disabled).toBe(true);
        expect(toasts).toEqual([]);
      }
    });

    describe("P3-070-R3-01: o retorno carrega navegação, conta, sala, mão e negociação do clique", () => {
      it("ACK de sucesso legítimo (nada mudou) narra a Flor e sincroniza uma vez", () => {
        const { calls, flor, verses, syncs } = open();
        flor.onclick();
        calls[0].cb({ ok: true });
        expect(verses).toEqual([{ ctx: "da-flor" }]); expect(syncs).toEqual([1]);
      });

      it("o servidor já avançou a negociação antes do ACK de sucesso (mesma mão): a narração legítima é preservada", () => {
        const { bar, calls, flor, verses, syncs } = open();
        flor.onclick();
        bar.store.sioGameState = { ...raw(["envido"], "p1"), phase: "flor_neg", florCaller: "p4", florChain: ["flor"] };
        calls[0].cb({ ok: true });
        expect(verses).toEqual([{ ctx: "da-flor" }]); expect(syncs).toEqual([1]);
      });

      it("ACK de sucesso atrasado, já em OUTRA mão: sem narração e sem sincronização", () => {
        for (const which of ["flor", "refuse"] as const) {
          const { bar, calls, flor, refuse, verses, syncs } = open();
          (which === "flor" ? flor : refuse).onclick();
          bar.store.sioGameState = raw(["envido"], "p1", "p2");
          calls[0].cb({ ok: true });
          expect(verses).toEqual([]); expect(syncs).toEqual([]);
        }
      });

      it("ACK depois de sair ou trocar de mesa (sala, navegação ou conta): sem narração, sem sincronização, sem erro", () => {
        const changes: Array<[string, (b: { store: Record<string, any> }) => void]> = [
          ["sala", b => { b.store.sioRoom = "SALA2"; }],
          ["navegação", b => { b.store.onlineNavigationGen = 2; }],
          ["conta", b => { b.store.currentSocketUserId = () => 8; }],
        ];
        for (const [, change] of changes) for (const ok of [true, false]) for (const which of ["flor", "refuse"] as const) {
          const { bar, calls, toasts, flor, refuse, verses, syncs } = open();
          (which === "flor" ? flor : refuse).onclick();
          change(bar);
          calls[0].cb(ok ? { ok: true } : { error: "mesa antiga" });
          expect(verses).toEqual([]); expect(syncs).toEqual([]); expect(toasts).toEqual([]);
          expect(flor.disabled).toBe(true); expect(refuse.disabled).toBe(true);
        }
      });

      it("erro depois de reconectar em outra mão: não mostra erro nem reabilita (mesma fase e mesmos pontos)", () => {
        const { bar, calls, toasts, flor, refuse } = open();
        flor.onclick();
        bar.store.sioGameState = raw(["envido"], "p1", "p2"); // reconexão: mesma fase, mesmo Envido, mão seguinte
        calls[0].cb({ error: "Flor unavailable" });
        expect(toasts).toEqual([]); expect(flor.disabled).toBe(true); expect(refuse.disabled).toBe(true);
      });

      it("P3-070-R4-01: a barra reaproveitada depois de mudar navegação, conta ou sala é refeita; novo clique e ACK legítimo narram", () => {
        const changes: Array<(b: { store: Record<string, any> }) => void> = [
          b => { b.store.onlineNavigationGen = 2; }, b => { b.store.currentSocketUserId = () => 8; }, b => { b.store.sioRoom = "SALA2"; },
        ];
        for (const change of changes) {
          const { bar, calls, flor, verses, syncs } = open();
          const before = bar.actions.children.slice();
          change(bar);
          // O mesmo estado (mesma negociação) volta a ser desenhado: a barra antiga não pode ser reaproveitada.
          const same = raw(["envido"], "p1");
          bar.store.sioGameState = same;
          if (bar.store.sioRoom === "SALA2") same.roomCode = "SALA2";
          bar.render(same);
          expect(bar.actions.children.every((btn, i) => btn !== before[i])).toBe(true);
          const [newFlor] = bar.actions.children as unknown as Array<{ onclick: () => void }>;
          newFlor.onclick();
          calls[0].cb({ ok: true });
          expect(verses).toEqual([{ ctx: "da-flor" }]); expect(syncs).toEqual([1]);
          void flor;
        }
      });

      it("P3-070-R4-01: o contexto é lido no clique, não na renderização (barra velha clicada depois da troca, ACK legítimo vale)", () => {
        const { bar, calls, flor, verses, syncs } = open();
        bar.store.onlineNavigationGen = 2; // mudou depois de desenhar, sem redesenhar
        flor.onclick();
        calls[0].cb({ ok: true });
        expect(verses).toEqual([{ ctx: "da-flor" }]); expect(syncs).toEqual([1]);
      });

      it("negociação nova com a mesma fase e os mesmos pontos redesenha a barra: botões novos, callbacks antigos inertes", () => {
        const { bar, calls, toasts, flor } = open();
        const before = bar.actions.children.slice();
        bar.render(raw(["envido"], "p1")); // mesma negociação: a barra é preservada (foco)
        expect(bar.actions.children).toEqual(before);
        flor.onclick();
        const next = raw(["envido", "real_envido"], "p2"); // mesma fase envido_neg e mesmos pontos, outra negociação
        bar.store.sioGameState = next;
        bar.render(next);
        expect(bar.actions.children).toHaveLength(2);
        expect(bar.actions.children.every((btn, i) => btn !== before[i])).toBe(true);
        const [newFlor, newRefuse] = bar.actions.children as unknown as Array<{ disabled: boolean }>;
        expect(newFlor.disabled).toBe(false); expect(newRefuse.disabled).toBe(false);
        calls[0].cb({ error: "Flor unavailable" }); // erro do clique antigo
        expect(toasts).toEqual([]); expect(newFlor.disabled).toBe(false); expect(newRefuse.disabled).toBe(false);
      });
    });
  });

  it("em equipes, com Envido ou Flor esperando resposta, ninguém vê Correr (o servidor manda canFold falso)", () => {
    for (const phase of ["envido_neg", "flor_neg"]) {
      const bar = loadBar();
      bar.render(state({ phase, currentPlayer: "p2", isTeamGame: true, participants: [], canFold: false, foldPoints: 2 }));
      expect(bar.labels().some(label => label.startsWith("Correr"))).toBe(false);
    }
  });

  it("fora da fase de jogada não aparece Correr na vez do adversário", () => {
    const bar = loadBar();
    bar.render(state({ phase: "truco_neg", currentPlayer: "p1", truChal: "p1", trucoLevel: 2 }));
    expect(bar.labels().some(label => label.startsWith("Correr"))).toBe(false);
  });
});
