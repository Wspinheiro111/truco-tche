// Regra da casa (W9, 06/12): no fim da mão, com vencedor, aparecem as cartas que provam os pontos — quem
// ganhou o envido; quem tem flor na flor aceita ou que valeu direto. O servidor só manda as cartas
// (showdown) com a mão encerrada; a tela as mostra uma vez por mão, sem bloquear a mesa.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

const runtime = readFileSync(resolve(process.cwd(), "client/public/game-runtime.js"), "utf8");
const start = runtime.indexOf("var lastOnlineShowdownKey");
const end = runtime.indexOf("// A tela de fim traz os pontos do Envido", start);

type El = { tag: string; id?: string; className?: string; textContent?: string; children: El[]; dataset: Record<string, string>;
  style: Record<string, string>; card?: string; append: (...c: El[]) => void; appendChild: (c: El) => void;
  setAttribute: (k: string, v: string) => void; addEventListener: () => void; remove: () => void };

function load() {
  const body: El[] = [];
  const make = (tag: string): El => {
    const el: El = { tag, children: [], dataset: {}, style: {},
      append: (...c) => el.children.push(...c), appendChild: c => { el.children.push(c); },
      setAttribute: () => {}, addEventListener: () => {}, remove: () => { body.splice(body.indexOf(el), 1); } };
    return el;
  };
  const context: Record<string, unknown> = {
    document: {
      createElement: make,
      getElementById: (id: string) => body.find(el => el.id === id) ?? null,
      body: { appendChild: (el: El) => body.push(el) },
    },
    ONLINE_ENVIDO_BACKDROP: "", ONLINE_ENVIDO_SHEET: "",
    renderReadableCard: (el: El, card: { id: string }) => { el.card = card.id; },
    closeOnlineModal: () => {},
  };
  vm.createContext(context);
  vm.runInContext(runtime.slice(start, end), context);
  const show = (state: unknown) => vm.runInContext("showOnlineShowdown", context)(state);
  const text = (el: El): string[] => [el.textContent ?? "", ...el.children.flatMap(text)].filter(Boolean);
  const cards = (el: El): string[] => [...(el.card ? [el.card] : []), ...el.children.flatMap(cards)];
  return { body, show, text, cards };
}

const card = (id: string) => ({ id, rank: Number(id.split("-")[0]), suit: id.split("-")[1], tv: 0, ev: 0 });
const duo = (extra: Record<string, unknown>) => ({
  roomCode: "SALA1", myRole: "p2", opponentName: "Peão <b>", handMano: "p1", score: { p1: 2, p2: 0 },
  phase: "between_hands", showdown: [{ player: "p1", kind: "envido", points: 33, cards: [card("7-Copas"), card("6-Copas")] }],
  ...extra,
});

describe("cartas na mesa no fim da mão (online)", () => {
  it("durante a mão, nada aparece, mesmo que chegue algo", () => {
    for (const phase of ["playing", "envido_neg", "flor_neg", "truco_neg"]) {
      const h = load();
      h.show(duo({ phase }));
      expect(h.body).toHaveLength(0);
    }
  });

  it("1×1, mão encerrada: as cartas e os pontos de quem ganhou o envido, com o nome como texto", () => {
    const h = load();
    h.show(duo({}));
    expect(h.body).toHaveLength(1);
    expect(h.text(h.body[0])).toContain("Peão <b>: Envido 33");
    expect(h.cards(h.body[0])).toEqual(["7-Copas", "6-Copas"]);
  });

  it("aparece uma vez por mão: o mesmo estado de novo não redesenha", () => {
    const h = load();
    h.show(duo({}));
    const first = h.body[0];
    h.show(duo({}));
    expect(h.body).toEqual([first]);
  });

  it("sem cartas a mostrar (recusado), nada aparece", () => {
    const h = load();
    h.show(duo({ showdown: [] }));
    h.show(duo({ showdown: undefined }));
    expect(h.body).toHaveLength(0);
  });

  it("equipes: os nomes vêm dos participantes; na flor, cada lado com as 3 cartas", () => {
    const h = load();
    h.show({
      isTeamGame: true, roomCode: "SALA2", phase: "game_over", handMano: "p1", score: { A: 24, B: 3 },
      participants: [{ role: "p1", userName: "William" }, { role: "p2", userName: "Peão" }],
      showdown: [
        { player: "p1", kind: "flor", points: 35, cards: [card("7-Copas"), card("6-Copas"), card("1-Copas")] },
        { player: "p2", kind: "flor", points: 29, cards: [card("5-Ouros"), card("4-Ouros"), card("12-Ouros")] },
      ],
    });
    expect(h.text(h.body[0])).toEqual(expect.arrayContaining(["William: Flor 35", "Peão: Flor 29"]));
    expect(h.cards(h.body[0])).toHaveLength(6);
  });
});

// P3-028-R5-03: nas duplas e trios, os botões de Envido e Flor seguem as condições do motor (callTeamEnvido e
// callTeamFlor): ninguém jogou a 1ª carta, nada resolvido, envido sem flor na própria equipe, flor uma vez.
describe("botões de Envido e Flor nas equipes", () => {
  const from = runtime.indexOf("function normalizeTeamStateForTable(");
  const to = runtime.indexOf("\n}\n", from) + 3;
  // `canFlorAnswer` (PR da Flor online) vem de onlineCanAnswerFlor: o corpo é lido do runtime, não redefinido aqui.
  const answerFrom = runtime.indexOf("function onlineCanAnswerFlor(");
  const answerTo = runtime.indexOf("\n}\n", answerFrom) + 3;
  const context: Record<string, unknown> = {};
  vm.createContext(context);
  vm.runInContext(runtime.slice(answerFrom, answerTo) + "\n" + runtime.slice(from, to), context);
  const normalize = vm.runInContext("normalizeTeamStateForTable", context) as (s: unknown) => { canEnvido: boolean; canFlor: boolean };
  const teams = { p1: "A", p2: "B", p3: "A", p4: "B" };
  const base = (extra: Record<string, unknown> = {}) => ({
    team: "A", myRole: "p3", turn: "p3", phase: "playing", teams, score: { A: 0, B: 0 }, roundWins: [], trucoLevel: 1,
    envidoResolved: false, florChain: [], hasFlor: { p1: false, p3: false }, playedFirst: { p1: false, p2: false, p3: false, p4: false }, ...extra,
  });

  it("na vez, antes de qualquer carta: Envido sim; Flor só com flor", () => {
    expect(normalize(base())).toMatchObject({ canEnvido: true, canFlor: false });
    expect(normalize(base({ hasFlor: { p1: false, p3: true } }))).toMatchObject({ canEnvido: false, canFlor: true });
  });

  // Pedido de 2026-12-14 (em todos os modos): Envido e Flor até a PRÓPRIA primeira carta.
  it("outros jogaram a 1ª carta e eu ainda não: Envido e Flor seguem; depois da minha carta ou da 1ª rodada, não", () => {
    for (const who of ["p1", "p2", "p4"]) {
      const played = { p1: false, p2: false, p3: false, p4: false, [who]: true };
      expect(normalize(base({ playedFirst: played }))).toMatchObject({ canEnvido: true });
      expect(normalize(base({ playedFirst: played, hasFlor: { p3: true } }))).toMatchObject({ canFlor: true });
    }
    const mine = { p1: true, p2: true, p3: true, p4: false };
    expect(normalize(base({ playedFirst: mine }))).toMatchObject({ canEnvido: false });
    expect(normalize(base({ playedFirst: mine, hasFlor: { p3: true } }))).toMatchObject({ canFlor: false });
    expect(normalize(base({ roundWins: ["A"] }))).toMatchObject({ canEnvido: false });
  });

  it("só a própria flor tira o Envido (a do parceiro nem chega, W9 06/12); flor já cantada ou resolvida tira a Flor", () => {
    expect(normalize(base({ hasFlor: { p1: true, p3: false } })).canEnvido).toBe(true);
    expect(normalize(base({ hasFlor: { p3: true } })).canEnvido).toBe(false);
    expect(normalize(base({ hasFlor: { p3: true }, florChain: ["flor"] })).canFlor).toBe(false);
    expect(normalize(base({ hasFlor: { p3: true }, envidoResolved: true })).canFlor).toBe(false);
  });
});
