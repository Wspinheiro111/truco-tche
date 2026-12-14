import { describe, expect, it } from "vitest";
import { createGameState, dealHand, playCard, TRUCO_POINTS, type Card, type GameState, type Player, type RoundResult } from "./gameEngine";
import { createTeamGameState, dealTeamHand, playTeamCard, type Team, type TeamGameState, type TeamPlayer, type TeamRoundResult } from "./teamGameEngine";

// Testes integrados: a mão é decidida por playCard / playTeamCard, não só pela função pura.
// Cada vaza é descrita pelo resultado desejado; as cartas recebem força (tv) para produzi-lo.
let seq = 0;
const card = (tv: number): Card => ({ id: `t${++seq}`, rank: tv, suit: "x", tv, ev: 0 });
const other = (p: Player): Player => (p === "p1" ? "p2" : "p1");

function jogar1x1(mano: Player, vazas: RoundResult[], trucoLevel = 1) {
  let state: GameState = dealHand({ ...createGameState(1), mano }, undefined);
  state = { ...state, trucoLevel, turnTimeoutMs: 10 ** 9 } as GameState;
  const hands = { p1: [] as Card[], p2: [] as Card[] };
  for (const v of vazas) {
    hands.p1.push(card(v === "p1" ? 10 : v === "p2" ? 1 : 5));
    hands.p2.push(card(v === "p2" ? 10 : v === "p1" ? 1 : 5));
  }
  state = { ...state, hands };
  let last: ReturnType<typeof playCard> = { state };
  for (let i = 0; i < vazas.length; i++) {
    const first = state.turn;
    last = playCard(state, first, state.hands[first][0].id);
    state = last.state;
    last = playCard(state, other(first), state.hands[other(first)][0].id);
    state = last.state;
  }
  return { state, last };
}

function jogarTime(mode: "2v2" | "3v3", mano: TeamPlayer, vazas: TeamRoundResult[], trucoLevel = 1) {
  let state: TeamGameState = dealTeamHand({ ...createTeamGameState(mode, 1), mano });
  state = { ...state, trucoLevel, turnTimeoutMs: 10 ** 9 };
  const hands = { ...state.hands };
  for (const p of state.playerOrder) hands[p] = [];
  vazas.forEach(v => {
    const winner = v === "draw" ? null : state.playerOrder.find(p => state.teams[p] === v)!;
    for (const p of state.playerOrder) hands[p].push(card(v === "draw" ? 5 : p === winner ? 10 : 1));
  });
  state = { ...state, hands };
  let last: ReturnType<typeof playTeamCard> = { state } as ReturnType<typeof playTeamCard>;
  for (let i = 0; i < vazas.length; i++) {
    const total = state.playerOrder.length;
    for (let k = 0; k < total; k++) {
      const p = state.turn;
      last = playTeamCard(state, p, state.hands[p][0].id);
      state = last.state;
    }
  }
  return { state, last };
}

describe("desempate por preferência: playCard (1x1 / máquina)", () => {
  for (const mano of ["p1", "p2"] as Player[]) {
    for (const primeiro of ["p1", "p2"] as Player[]) {
      const segundo = other(primeiro);
      it(`mão ${mano}: ${primeiro} ganha a 1ª, ${segundo} a 2ª, 3ª empata => vence ${primeiro}`, () => {
        const { state, last } = jogar1x1(mano, [primeiro, segundo, "draw"]);
        expect(last.handWinner).toBe(primeiro);
        expect(state.score[primeiro]).toBe(TRUCO_POINTS[1]);
        expect(state.score[segundo]).toBe(0);
        expect(state.phase).toBe("between_hands");
        expect(state.roundWins).toEqual([primeiro, segundo, "draw"]);
      });
    }
    it(`mão ${mano}: três empates => vence o mão`, () => {
      const { state, last } = jogar1x1(mano, ["draw", "draw", "draw"]);
      expect(last.handWinner).toBe(mano);
      expect(state.score[mano]).toBe(TRUCO_POINTS[1]);
      expect(state.score[other(mano)]).toBe(0);
      expect(state.phase).toBe("between_hands");
    });
  }
  it("vale os pontos do Truco e encerra o jogo quando o vencedor da 1ª chega ao alvo", () => {
    const { state, last } = jogar1x1("p1", ["p2", "p1", "draw"], 2);
    expect(last.handWinner).toBe("p2");
    expect(state.score.p2).toBe(TRUCO_POINTS[2]);
    const base = dealHand({ ...createGameState(1), mano: "p2" }, undefined);
    const quase: GameState = { ...base, score: { p1: 0, p2: base.target - 1 }, trucoLevel: 1 };
    const hands = { p1: [card(10), card(1), card(5)], p2: [card(1), card(10), card(5)] };
    let s: GameState = { ...quase, hands, turnTimeoutMs: 10 ** 9 } as GameState;
    let r: ReturnType<typeof playCard> = { state: s };
    for (let i = 0; i < 3; i++) {
      const f = s.turn;
      r = playCard(s, f, s.hands[f][0].id); s = r.state;
      r = playCard(s, other(f), s.hands[other(f)][0].id); s = r.state;
    }
    // mão é p2, a 1 ponto do alvo; p1 ganhou a 1ª, p2 a 2ª, 3ª empata => p1 leva a mão e o jogo NÃO acaba
    expect(r.handWinner).toBe("p1");
    expect(r.gameWinner).toBeUndefined();
    expect(s.phase).toBe("between_hands");
  });
  it("[A,B] continua indecisa", () => {
    const { state, last } = jogar1x1("p1", ["p1", "p2"]);
    expect(last.handWinner).toBeUndefined();
    expect(state.phase).toBe("playing");
    expect(state.score).toEqual({ p1: 0, p2: 0 });
    expect(state.roundWins).toEqual(["p1", "p2"]);
  });
});

describe("desempate por preferência: playTeamCard (duplas e trios)", () => {
  for (const mode of ["2v2", "3v3"] as const) {
    for (const mano of ["p1", "p2"] as TeamPlayer[]) {
      for (const primeiro of ["A", "B"] as Team[]) {
        const segundo: Team = primeiro === "A" ? "B" : "A";
        it(`${mode}, mão ${mano}: ${primeiro} ganha a 1ª, ${segundo} a 2ª, 3ª empata => vence ${primeiro}`, () => {
          const { state, last } = jogarTime(mode, mano, [primeiro, segundo, "draw"]);
          expect(last.handWinner).toBe(primeiro);
          expect(state.score[primeiro]).toBe(TRUCO_POINTS[1]);
          expect(state.score[segundo]).toBe(0);
          expect(state.phase).toBe("between_hands");
          expect(state.roundWins).toEqual([primeiro, segundo, "draw"]);
        });
      }
      it(`${mode}, mão ${mano}: três empates => vence o time do mão`, () => {
        const { state, last } = jogarTime(mode, mano, ["draw", "draw", "draw"]);
        const timeDoMao = state.teams[mano];
        expect(last.handWinner).toBe(timeDoMao);
        expect(state.score[timeDoMao]).toBe(TRUCO_POINTS[1]);
        expect(state.phase).toBe("between_hands");
      });
    }
    it(`${mode}: vale os pontos do Truco para o vencedor da 1ª`, () => {
      const { state, last } = jogarTime(mode, "p2", ["A", "B", "draw"], 3);
      expect(last.handWinner).toBe("A");
      expect(state.score.A).toBe(TRUCO_POINTS[3]);
      expect(state.score.B).toBe(0);
    });
    it(`${mode}: [A,B] continua indecisa`, () => {
      const { state, last } = jogarTime(mode, "p1", ["A", "B"]);
      expect(last.handWinner).toBeUndefined();
      expect(state.phase).toBe("playing");
      expect(state.score).toEqual({ A: 0, B: 0 });
      expect(state.roundWins).toEqual(["A", "B"]);
    });
  }
});
