import { describe, expect, it } from "vitest";
import {
  buildOneVsOneOpeningRound,
  findTournamentMatch,
  roundCountForCapacity,
  validateOneVsOneCapacity,
} from "./onlineTournamentRules";

const entrants = Array.from({ length: 6 }, (_, index) => ({
  userId: index + 1,
  userName: `Jogador ${index + 1}`,
}));

describe("onlineTournamentRules", () => {
  it("accepts only even 1×1 capacities from 2 through 64", () => {
    expect(validateOneVsOneCapacity(2)).toBeNull();
    expect(validateOneVsOneCapacity(30)).toBeNull();
    expect(validateOneVsOneCapacity(3)).toContain("par");
    expect(validateOneVsOneCapacity(66)).toContain("64");
  });

  it("calculates enough rounds for non-power-of-two capacities", () => {
    expect(roundCountForCapacity(2)).toBe(1);
    expect(roundCountForCapacity(6)).toBe(3);
    expect(roundCountForCapacity(30)).toBe(5);
  });

  it("draws every enrolled player exactly once in the opening matches", () => {
    const openingRound = buildOneVsOneOpeningRound(entrants, () => 0.25);
    const drawnIds = openingRound.flatMap((match) => [match.p1UserId, match.p2UserId].filter(Boolean));
    expect(openingRound).toHaveLength(3);
    expect(new Set(drawnIds)).toEqual(new Set(entrants.map((entrant) => entrant.userId)));
  });
});

describe("findTournamentMatch: confronto de uma partida já jogada", () => {
  const rounds = [
    [
      { round: 0, matchIndex: 0, p1UserId: 1, p2UserId: 2, p1Name: "A", p2Name: "B", roomCode: "R1", winnerId: 1, winnerName: "A" },
      { round: 0, matchIndex: 1, p1UserId: 3, p2UserId: 4, p1Name: "C", p2Name: "D", roomCode: "R2", winnerId: 3, winnerName: "C" },
    ],
    [{ round: 1, matchIndex: 0, p1UserId: 1, p2UserId: 3, p1Name: "A", p2Name: "C", roomCode: "R3" }],
  ];

  it("acha pela sala, mesmo depois de a rodada ter avançado", () => {
    // Nova tentativa do resultado da sala R1: o confronto já tem vencedor, e o da
    // rodada seguinte (que o vencedor também joga) não é tocado.
    expect(findTournamentMatch(rounds, "R1", 1, 2)).toEqual({ roundIndex: 0, match: rounds[0][0] });
  });

  it("sem sala gravada, acha pelo par de jogadores, não só pelo vencedor", () => {
    const legacy = rounds.map(round => round.map(({ roomCode: _ignored, ...match }) => match));
    expect(findTournamentMatch(legacy, "R9", 1, 2)?.roundIndex).toBe(0);
    expect(findTournamentMatch(legacy, "R9", 1, 3)?.roundIndex).toBe(1);
    expect(findTournamentMatch(legacy, "R9", 1, 4)).toBeNull();
  });
});
