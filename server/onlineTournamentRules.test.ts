import { describe, expect, it } from "vitest";
import {
  buildOneVsOneOpeningRound,
  applyTournamentResult,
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

describe("findTournamentMatch: busca pelo par só em confrontos antigos (rodada 5)", () => {
  it("não escolhe pelo par um confronto que tem outra sala", () => {
    const rounds = [[{ round: 0, matchIndex: 0, p1UserId: 1, p2UserId: 2, p1Name: "A", p2Name: "B", roomCode: "R1" }]];
    expect(findTournamentMatch(rounds, "XX", 1, 2)).toBeNull();
  });
});

describe("applyTournamentResult: aplicado, já aplicado ou inconsistente (rodada 5)", () => {
  const fresh = () => JSON.stringify({
    currentRound: 0,
    rounds: [[
      { round: 0, matchIndex: 0, p1UserId: 1, p2UserId: 2, p1Name: "A", p2Name: "B", roomCode: "R1" },
      { round: 0, matchIndex: 1, p1UserId: 3, p2UserId: 4, p1Name: "C", p2Name: "D", roomCode: "R2" },
    ]],
  });

  it("aplica o vencedor e só fecha a rodada quando todos os confrontos terminaram", () => {
    const first = applyTournamentResult(fresh(), "R1", 1, "A", 2);
    expect(first).toMatchObject({ kind: "applied", roundIndex: 0, roundClosed: null });
    const second = applyTournamentResult(JSON.stringify(first.kind === "applied" && first.bracket), "R2", 4, "D", 3);
    expect(second).toMatchObject({ kind: "applied", roundClosed: { winners: [{ userId: 1 }, { userId: 4 }], byes: [] } });
  });

  it("nova tentativa legítima, com o mesmo vencedor: já aplicado, sem mudar nada", () => {
    const applied = applyTournamentResult(fresh(), "R1", 1, "A", 2);
    const raw = JSON.stringify(applied.kind === "applied" && applied.bracket);
    expect(applyTournamentResult(raw, "R1", 1, "A", 2)).toEqual({ kind: "already_applied", roundIndex: 0 });
  });

  it("vencedor diferente do já gravado: inconsistente", () => {
    const applied = applyTournamentResult(fresh(), "R1", 1, "A", 2);
    const raw = JSON.stringify(applied.kind === "applied" && applied.bracket);
    expect(applyTournamentResult(raw, "R1", 2, "B", 1)).toMatchObject({ kind: "inconsistent", reason: expect.stringContaining("outro vencedor") });
  });

  it("chave ilegível ou malformada: inconsistente", () => {
    expect(applyTournamentResult("{nao e json", "R1", 1, "A", 2)).toMatchObject({ kind: "inconsistent", reason: "chave ilegível" });
    expect(applyTournamentResult(null, "R1", 1, "A", 2)).toMatchObject({ kind: "inconsistent" });
    expect(applyTournamentResult(JSON.stringify({ rounds: [[]], currentRound: 3 }), "R1", 1, "A", 2)).toMatchObject({ kind: "inconsistent", reason: "chave ilegível" });
    expect(applyTournamentResult(JSON.stringify({ rounds: "x", currentRound: 0 }), "R1", 1, "A", 2)).toMatchObject({ kind: "inconsistent" });
  });

  it("sala que não existe na chave: inconsistente", () => {
    expect(applyTournamentResult(fresh(), "ZZ", 1, "A", 2)).toMatchObject({ kind: "inconsistent", reason: expect.stringContaining("não está na chave") });
  });

  it("jogadores que não são os do confronto da sala: inconsistente", () => {
    expect(applyTournamentResult(fresh(), "R1", 1, "A", 3)).toMatchObject({ kind: "inconsistent", reason: expect.stringContaining("não conferem") });
  });

  it("confronto de outra rodada, ainda sem vencedor: inconsistente", () => {
    const raw = JSON.stringify({
      currentRound: 1,
      rounds: [
        [{ round: 0, matchIndex: 0, p1UserId: 1, p2UserId: 2, p1Name: "A", p2Name: "B", roomCode: "R1" }],
        [{ round: 1, matchIndex: 0, p1UserId: 5, p2UserId: 6, p1Name: "E", p2Name: "F", roomCode: "R5" }],
      ],
    });
    expect(applyTournamentResult(raw, "R1", 1, "A", 2)).toMatchObject({ kind: "inconsistent", reason: expect.stringContaining("rodada 0") });
  });

  it("folga ainda sem vencedor é avisada quando a rodada fecha", () => {
    const raw = JSON.stringify({
      currentRound: 0,
      rounds: [[
        { round: 0, matchIndex: 0, p1UserId: 1, p2UserId: 2, p1Name: "A", p2Name: "B", roomCode: "R1" },
        { round: 0, matchIndex: 1, p1UserId: 3, p2UserId: null, p1Name: "C", p2Name: null },
      ]],
    });
    const outcome = applyTournamentResult(raw, "R1", 2, "B", 1);
    expect(outcome).toMatchObject({ kind: "applied", roundClosed: { winners: [{ userId: 2 }, { userId: 3 }], byes: [{ p1UserId: 3 }] } });
  });
});


import { tournamentRegistrationDelayMs, MAX_REGISTRATION_DELAY_MS } from "./onlineTournamentRules";

describe("prazo de inscrição do torneio marcado", () => {
  const WINDOW = 30 * 60 * 1000;
  const NOW = Date.parse("2026-12-22T03:00:00Z");
  const MIN = 60 * 1000;
  it("sem horário, o prazo é a criação + 30 min", () => {
    expect(tournamentRegistrationDelayMs(null, new Date(NOW), NOW, WINDOW)).toBe(WINDOW);
  });
  it("sem horário, editar aos 25 min não reinicia a janela: faltam 5 min", () => {
    const createdAt = new Date(NOW - 25 * MIN);
    expect(tournamentRegistrationDelayMs(null, createdAt, NOW, WINDOW)).toBe(5 * MIN);
  });
  it("sem horário e já vencido, o atraso é 0 (nunca negativo)", () => {
    expect(tournamentRegistrationDelayMs(null, new Date(NOW - 31 * MIN), NOW, WINDOW)).toBe(0);
  });
  it("horário já passado há mais de 30 min, atraso 0", () => {
    expect(tournamentRegistrationDelayMs(new Date(NOW - 40 * MIN), new Date(NOW - 99 * MIN), NOW, WINDOW)).toBe(0);
  });
  it("horário passado há pouco: o que sobra da janela a partir do horário", () => {
    expect(tournamentRegistrationDelayMs(new Date(NOW - 10 * MIN), new Date(NOW - 99 * MIN), NOW, WINDOW)).toBe(20 * MIN);
  });
  it("torneio de 25/12 às 18h (21:00Z) aberto dias antes não se cancela em 30 minutos", () => {
    const start = new Date("2026-12-25T21:00:00Z");
    expect(tournamentRegistrationDelayMs(start, new Date(NOW), NOW, WINDOW)).toBe(start.getTime() - NOW + WINDOW);
  });
  it("com horário, a criação não conta", () => {
    const start = new Date("2026-12-25T21:00:00Z");
    expect(tournamentRegistrationDelayMs(start, new Date(NOW - 20 * MIN), NOW, WINDOW)).toBe(start.getTime() - NOW + WINDOW);
  });
  it("nunca passa do máximo aceito por setTimeout", () => {
    expect(tournamentRegistrationDelayMs(new Date("2027-12-25T21:00:00Z"), new Date(NOW), NOW, WINDOW)).toBe(MAX_REGISTRATION_DELAY_MS);
  });
  it("data inválida cai na janela padrão", () => {
    expect(tournamentRegistrationDelayMs(new Date("x"), new Date(NOW), NOW, WINDOW)).toBe(WINDOW);
  });
});

import { buildAutoOpeningRound } from "./onlineTournamentRules";

describe("sorteio automático: folgas só na primeira rodada", () => {
  const players = (n: number) => Array.from({ length: n }, (_, i) => ({ userId: i + 1, userName: `J${i + 1}` }));
  const counts = (n: number) => {
    const round = buildAutoOpeningRound(players(n), () => 0.5);
    const byes = round.filter(m => m.p2UserId === null);
    const fights = round.filter(m => m.p2UserId !== null);
    const ids = round.flatMap(m => [m.p1UserId, m.p2UserId]).filter((x): x is number => x !== null);
    return { round, byes, fights, ids };
  };
  it.each([[2, 0, 1], [3, 1, 1], [4, 0, 2], [5, 3, 1], [6, 2, 2], [7, 1, 3], [8, 0, 4], [9, 7, 1], [13, 3, 5], [16, 0, 8]])(
    "%i inscritos: %i folgas e %i confrontos, e o total que avança é potência de 2", (n, byes, fights) => {
      const r = counts(n);
      expect(r.byes).toHaveLength(byes);
      expect(r.fights).toHaveLength(fights);
      const advancing = byes + fights;
      expect(Math.log2(advancing) % 1).toBe(0);
      expect(new Set(r.ids).size).toBe(n);
      expect(r.round.map(m => m.matchIndex)).toEqual(r.round.map((_, i) => i));
      for (const bye of r.byes) expect(bye.winnerId).toBe(bye.p1UserId);
      for (const fight of r.fights) expect(fight.winnerId).toBeUndefined();
    });
  it("recusa menos de 2 jogadores", () => {
    expect(() => buildAutoOpeningRound(players(1))).toThrow();
  });
  it("com 13 inscritos as folgas não ficam todas juntas", () => {
    const r = counts(13).round;
    expect(r[0].p2UserId).toBeNull();
    expect(r[1].p2UserId).not.toBeNull();
  });
});

import { validateTournamentSchedule, MAX_SCHEDULE_AHEAD_MS } from "./onlineTournamentRules";
describe("horário previsto do torneio", () => {
  const NOW = Date.parse("2026-12-22T00:00:00Z");
  it("aceita sem horário, passado e até 13 dias", () => {
    expect(validateTournamentSchedule(null, NOW)).toBeNull();
    expect(validateTournamentSchedule(new Date(NOW - 1000), NOW)).toBeNull();
    expect(validateTournamentSchedule(new Date(NOW + MAX_SCHEDULE_AHEAD_MS), NOW)).toBeNull();
  });
  it("recusa data inválida e além de 13 dias (o prazo de inscrição precisa caber nos 14 do temporizador)", () => {
    expect(validateTournamentSchedule(new Date("x"), NOW)).toContain("inválido");
    expect(validateTournamentSchedule(new Date(NOW + MAX_SCHEDULE_AHEAD_MS + 1), NOW)).toContain("13 dias");
    expect(validateTournamentSchedule(new Date(NOW + 20 * 24 * 3600 * 1000), NOW)).toContain("13 dias");
  });
});
