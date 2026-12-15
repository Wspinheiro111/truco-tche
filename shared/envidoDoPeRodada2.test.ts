import { describe, expect, it } from "vitest";
import {
  acceptEnvido, acceptFlor, callEnvido, callFlor, createGameState, dealHand, makeDeck, playCard, refuseEnvido, refuseFlor,
  type Card, type GameState,
} from "./gameEngine";
import {
  acceptTeamEnvido, acceptTeamFlor, callTeamEnvido, callTeamFlor, createTeamGameState, dealTeamHand, playTeamCard,
  refuseTeamEnvido, refuseTeamFlor, type TeamGameState,
} from "./teamGameEngine";

// PR #64, rodada 2 do GPT (P2-064-01, P2-064-02, P2-064-03 e P3-064-02). Com o Envido até a PRÓPRIA primeira carta
// (decisão do Will, 14/12), o Envido e a Flor podem se resolver com cartas na mesa. A comprovação usa a mão original
// (o que resta mais o que o jogador já pôs na 1ª vaza), a vez volta para quem ainda tem de jogar e a mesma regra de
// abrir e subir vale no 1×1 e nas equipes. As mãos são montadas carta a carta (baralho conhecido).

const deck = makeDeck();
const C = (id: string): Card => {
  const card = deck.find(c => c.id === id);
  if (!card) throw new Error(`carta ${id}`);
  return card;
};
const ids = (cards: Card[] | undefined) => (cards ?? []).map(c => c.id).sort();
const deckFor = (hands: string[][]) => {
  const used = hands.flat();
  return [...used.map(C), ...deck.filter(c => !used.includes(c.id))];
};

// 1×1. p1 é a mão (createGameState), p2 o pé.
const MANO_33 = ["7-Copas", "6-Copas", "1-Ouros"]; // 20 + 7 + 6 = 33
const MANO_FLOR = ["7-Copas", "6-Copas", "5-Copas"]; // flor: 20 + 7 + 6 + 5 = 38
const PE_29 = ["5-Espadas", "4-Espadas", "12-Bastos"]; // 20 + 5 + 4 = 29
const PE_FLOR = ["5-Espadas", "4-Espadas", "3-Espadas"]; // flor: 20 + 5 + 4 + 3 = 32

/** A mão (p1) joga o 7 de Copas; a vez é do pé (p2), que ainda não jogou. */
function oneVsOne(mano: string[], pe: string[], score = { p1: 0, p2: 0 }): GameState {
  const dealt = { ...dealHand(createGameState(3), deckFor([mano, pe])), score };
  expect(dealt.turn).toBe("p1");
  const state = playCard(dealt, "p1", "7-Copas").state;
  expect(state.turn).toBe("p2");
  expect(state.table.map(t => t.card.id)).toEqual(["7-Copas"]);
  return state;
}

describe("P2-064-01: comprovação do Envido com a mão original (1×1)", () => {
  it("a mão joga o 7 de Copas, o pé pede Envido, a mão ganha com 33 e comprova com o 7 e o 6 de Copas", () => {
    const called = callEnvido(oneVsOne(MANO_33, PE_29), "p2", "envido");
    const { state, envidoWinner } = acceptEnvido(called, "p1");
    expect(envidoWinner).toBe("p1");
    expect(state.showdown).toHaveLength(1);
    expect(state.showdown![0]).toMatchObject({ player: "p1", kind: "envido", points: 33 });
    // Os pontos anunciados batem com as cartas comprovadas: 20 + 7 + 6.
    expect(ids(state.showdown![0].cards)).toEqual(["6-Copas", "7-Copas"]);
    expect(20 + state.showdown![0].cards.reduce((sum, c) => sum + c.ev, 0)).toBe(33);
    // Não antecipa: a vista do pé durante a mão não traz cartas nem pontos.
    expect(state.phase).toBe("playing");
  });

  it("o pé ganha o Envido (pontos dele, cartas dele) quando a mão tem menos", () => {
    const called = callEnvido(oneVsOne(["7-Copas", "1-Ouros", "2-Bastos"], PE_29), "p2", "envido");
    const { state, envidoWinner } = acceptEnvido(called, "p1");
    expect(envidoWinner).toBe("p2");
    expect(ids(state.showdown![0].cards)).toEqual(["4-Espadas", "5-Espadas"]);
  });
});

describe("P2-064-02: comprovação das três cartas da Flor com cartas na mesa (1×1)", () => {
  it("flor da mão que já jogou, cantada por clique ao Envido do pé: vale 3 e comprova as três cartas, com a da mesa", () => {
    const pending = callEnvido(oneVsOne(MANO_FLOR, PE_29), "p2", "envido");
    expect(pending.phase).toBe("envido_neg");        // a flor não sai sozinha
    const state = callFlor(pending, "p1", "flor");
    expect(state.phase).toBe("playing");
    expect(state.score).toEqual({ p1: 3, p2: 0 });
    expect(state.showdown).toHaveLength(1);
    expect(state.showdown![0]).toMatchObject({ player: "p1", kind: "flor", points: 38 });
    expect(ids(state.showdown![0].cards)).toEqual(["5-Copas", "6-Copas", "7-Copas"]);
    expect(state.turn).toBe("p2");
  });

  it("Flor e Contra-Flor com a carta da mão na mesa: os dois comprovam as três cartas e a vez volta para o pé", () => {
    const sung = callFlor(oneVsOne(MANO_FLOR, PE_FLOR), "p2", "flor");
    expect(sung).toMatchObject({ phase: "flor_neg", turn: "p1" });
    const counter = callFlor(sung, "p1", "contra_flor");
    expect(counter).toMatchObject({ phase: "flor_neg", turn: "p2", florChain: ["flor", "contra_flor"] });
    const { state, florWinner, points } = acceptFlor(counter, "p2");
    expect(florWinner).toBe("p1");
    expect(points).toBe(6);
    const byPlayer = Object.fromEntries(state.showdown!.map(e => [e.player, ids(e.cards)]));
    expect(byPlayer.p1).toEqual(["5-Copas", "6-Copas", "7-Copas"]);
    expect(byPlayer.p2).toEqual(["3-Espadas", "4-Espadas", "5-Espadas"]);
    expect(state.turn).toBe("p2");
    expect(state.phase).toBe("playing");
  });

  it("Contra-Flor recusada: 3 para quem subiu, ninguém comprova e a vez volta para o pé", () => {
    const counter = callFlor(callFlor(oneVsOne(MANO_FLOR, PE_FLOR), "p2", "flor"), "p1", "contra_flor");
    const { state, points } = refuseFlor(counter, "p2");
    expect(points).toBe(3);
    expect(state.score).toEqual({ p1: 3, p2: 0 });
    expect(state.showdown ?? []).toEqual([]);
    expect(state.turn).toBe("p2");
  });
});

describe("P2-064-03: abrir x subir o Envido, a mesma regra no 1×1 e nas equipes", () => {
  it("1×1: quem tem Flor não abre nem sobe o Envido: responde com a Flor (15/12)", () => {
    const state = oneVsOne(MANO_33, PE_29);
    const called = callEnvido(state, "p2", "envido");
    // O mão já jogou; com a Flor marcada (estado montado só para a regra), ele não sobe: canta a Flor, clicando.
    const withFlor = { ...called, hasFlor: { p1: true, p2: false } };
    expect(() => callEnvido(withFlor, "p1", "real_envido")).toThrow("Flor has priority");
    expect(() => acceptEnvido(withFlor, "p1")).toThrow("Flor has priority");
    expect(callFlor(withFlor, "p1", "flor").phase).toBe("playing");
    // Sem Flor, sobe como sempre.
    expect(callEnvido(called, "p1", "real_envido")).toMatchObject({ phase: "envido_neg", envidoChain: ["envido", "real_envido"], turn: "p2" });
    // Abrir com a própria Flor continua proibido.
    expect(() => callEnvido({ ...state, hasFlor: { p1: false, p2: true } }, "p2", "envido")).toThrow("Flor has priority");
  });

  it("equipes: a mesma regra (abrir e subir não, a flor responde)", () => {
    const s = teamAfter("2v2", 3);
    const called = callTeamEnvido(s, "p4", "envido");
    expect(called.turn).toBe("p1");
    const withFlor = { ...called, hasFlor: { ...called.hasFlor, p1: true } };
    expect(() => callTeamEnvido(withFlor, "p1", "real_envido")).toThrow("Envido unavailable");
    expect(callTeamEnvido(called, "p1", "real_envido").envidoChain).toEqual(["envido", "real_envido"]);
    expect(() => callTeamEnvido({ ...s, hasFlor: { ...s.hasFlor, p4: true } }, "p4", "envido")).toThrow("Envido unavailable");
  });
});

describe("P3-064-02: a vez volta para o pé em todas as resoluções (1×1)", () => {
  const cases: Array<[string, (s: GameState) => GameState]> = [
    ["Envido aceito", s => acceptEnvido(callEnvido(s, "p2", "envido"), "p1").state],
    ["Envido recusado", s => refuseEnvido(callEnvido(s, "p2", "envido"), "p1").state],
    ["Real Envido da mão (subida) aceito pelo pé", s => acceptEnvido(callEnvido(callEnvido(s, "p2", "envido"), "p1", "real_envido"), "p2").state],
    ["Real Envido da mão (subida) recusado pelo pé", s => refuseEnvido(callEnvido(callEnvido(s, "p2", "envido"), "p1", "real_envido"), "p2").state],
  ];
  it.each(cases)("%s: fase de jogo, vez do pé, e a carta dele fecha a 1ª vaza", (_name, resolve) => {
    const state = resolve(oneVsOne(MANO_33, PE_29));
    expect(state.phase).toBe("playing");
    expect(state.turn).toBe("p2");
    const done = playCard(state, "p2", state.hands.p2[0].id).state;
    expect(done.roundWins).toHaveLength(1);
  });
});

describe("P3-064-02: Falta Envido depois da carta da mão encerra a partida", () => {
  it("1×1: 16 a 10, meta 18, o pé pede Falta Envido, a mão aceita e ganha com 33: 18, fim, cartas da mão original", () => {
    const state = oneVsOne(MANO_33, PE_29, { p1: 16, p2: 10 });
    expect(state.target).toBe(18);
    const result = acceptEnvido(callEnvido(state, "p2", "falta_envido"), "p1");
    expect(result.gameWinner).toBe("p1");
    expect(result.points).toBe(2);
    expect(result.state).toMatchObject({ phase: "game_over", winner: "p1", score: { p1: 18, p2: 10 } });
    expect(ids(result.state.showdown![0].cards)).toEqual(["6-Copas", "7-Copas"]);
  });

  it("2v2: a equipe A a 2 da meta, o último da vaza pede Falta Envido, a A aceita e ganha a partida", () => {
    const s = teamAfter("2v2", 3);
    const near: TeamGameState = { ...s, score: { A: s.target - 2, B: 0 } };
    const result = acceptTeamEnvido(callTeamEnvido(near, "p4", "falta_envido"), "p1");
    expect(result.gameWinner).toBe("A");
    expect(result.state.phase).toBe("game_over");
    expect(result.state.score.A).toBe(s.target);
    expect(ids(result.state.showdown![0].cards)).toEqual(["6-Copas", "7-Copas"]);
  });
});

// Equipes. Assentos ímpares são a equipe A, pares a B; p1 é a mão e joga o 7 de Copas.
const TEAM_HANDS = [
  MANO_33, // p1 (A): 33
  PE_29, // p2 (B): 29
  ["2-Ouros", "3-Bastos", "10-Espadas"], // p3 (A): 3
  ["6-Ouros", "7-Bastos", "11-Copas"], // p4 (B): 7
  ["4-Copas", "5-Bastos", "11-Espadas"], // p5 (A): 5
  ["10-Ouros", "11-Bastos", "12-Copas"], // p6 (B): 0
];

/** Mesa de equipes em que `played` assentos já jogaram (o primeiro, p1, joga o 7 de Copas). */
function teamAfter(mode: "2v2" | "3v3", played: number, hands = TEAM_HANDS): TeamGameState {
  const count = mode === "2v2" ? 4 : 6;
  let s = dealTeamHand(createTeamGameState(mode, 5), deckFor(hands.slice(0, count)));
  expect(s.turn).toBe("p1");
  for (let i = 0; i < played; i++) {
    const seat = s.turn;
    const cardId = seat === "p1" ? "7-Copas" : s.hands[seat][s.hands[seat].length - 1].id;
    s = playTeamCard(s, seat, cardId).state;
  }
  expect(s.table).toHaveLength(played);
  return s;
}

describe("P3-064-02: equipes, o último jogador da 1ª vaza pede Envido", () => {
  it.each([["2v2", "p4"], ["3v3", "p6"]] as const)("%s: %s (último) pede; a A ganha com 33 e comprova com a carta da mesa; a vez volta para ele", (mode, last) => {
    const s = teamAfter(mode, mode === "2v2" ? 3 : 5);
    expect(s.turn).toBe(last);
    const called = callTeamEnvido(s, last, "envido");
    expect(called.phase).toBe("envido_neg");
    expect(called.turn).toBe("p1");
    const result = acceptTeamEnvido(called, "p1");
    expect(result.envidoWinner).toBe("A");
    expect(result.state.showdown).toHaveLength(1);
    expect(result.state.showdown![0]).toMatchObject({ player: "p1", kind: "envido", points: 33 });
    expect(ids(result.state.showdown![0].cards)).toEqual(["6-Copas", "7-Copas"]);
    expect(result.state.turn).toBe(last);
    // A carta do último fecha a vaza.
    const closed = playTeamCard(result.state, last, result.state.hands[last][0].id).state;
    expect(closed.roundWins).toHaveLength(1);
  });

  it.each([["2v2", "p4"], ["3v3", "p6"]] as const)("%s: Envido do último recusado, a vez volta para ele", (mode, last) => {
    const s = teamAfter(mode, mode === "2v2" ? 3 : 5);
    const result = refuseTeamEnvido(callTeamEnvido(s, last, "envido"), "p1");
    expect(result.state.phase).toBe("playing");
    expect(result.state.turn).toBe(last);
    expect(result.state.score.B).toBe(1);
  });
});

describe("P2-064-02 e P3-064-02: Flor e Contra-Flor com cartas na mesa (equipes)", () => {
  const FLOR_HANDS = [MANO_FLOR, PE_FLOR, ...TEAM_HANDS.slice(2)];

  it("2v2: a mão (A) tem flor e jogou; p2 (B) canta Flor; p1 sobe a Contra-Flor; B quer: os dois comprovam 3 cartas e a vez volta a p2", () => {
    const s = teamAfter("2v2", 1, FLOR_HANDS);
    expect(s.turn).toBe("p2");
    const sung = callTeamFlor(s, "p2", "flor");
    expect(sung.phase).toBe("flor_neg");
    const counter = callTeamFlor(sung, "p1", "contra_flor");
    expect(counter.florChain).toEqual(["flor", "contra_flor"]);
    const result = acceptTeamFlor(counter, "p2");
    expect(result.florWinner).toBe("A");
    expect(result.points).toBe(6);
    const byPlayer = Object.fromEntries(result.state.showdown!.map(e => [e.player, ids(e.cards)]));
    expect(byPlayer.p1).toEqual(["5-Copas", "6-Copas", "7-Copas"]);
    expect(byPlayer.p2).toEqual(["3-Espadas", "4-Espadas", "5-Espadas"]);
    expect(result.state.turn).toBe("p2");
    expect(result.state.phase).toBe("playing");
  });

  it("2v2: Contra-Flor recusada: 3 para a A, nada a comprovar, a vez volta a p2", () => {
    const s = teamAfter("2v2", 1, FLOR_HANDS);
    const counter = callTeamFlor(callTeamFlor(s, "p2", "flor"), "p1", "contra_flor");
    const result = refuseTeamFlor(counter, "p2");
    expect(result.points).toBe(3);
    expect(result.state.score.A).toBe(3);
    expect(result.state.turn).toBe("p2");
  });

  it("2v2: flor de quem já jogou, cantada por clique ao Envido do último: 3 cartas na comprovação, vez volta a ele", () => {
    const s = teamAfter("2v2", 3, [MANO_FLOR, ...TEAM_HANDS.slice(1)]);
    const pending = callTeamEnvido(s, "p4", "envido");
    expect(pending.phase).toBe("envido_neg");        // a flor não sai sozinha
    const result = callTeamFlor(pending, "p1", "flor");
    expect(result.phase).toBe("playing");
    expect(result.score.A).toBe(3);
    expect(result.showdown![0]).toMatchObject({ player: "p1", kind: "flor", points: 38 });
    expect(ids(result.showdown![0].cards)).toEqual(["5-Copas", "6-Copas", "7-Copas"]);
    expect(result.turn).toBe("p4");
  });
});
