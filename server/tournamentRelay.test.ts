import { describe, expect, it } from "vitest";
import { emptyRelaySeen, planTournamentRelay, TOURNAMENT_RELAY_COMPLETED_WINDOW_MS, type RelayTournamentRow } from "./tournamentRelay";

const now = Date.parse("2026-12-02T12:00:00Z");
const semis = [
  { round: 0, matchIndex: 0, p1UserId: 1, p2UserId: 2, p1Name: "Um", p2Name: "Dois", roomCode: "AAAA" },
  { round: 0, matchIndex: 1, p1UserId: 3, p2UserId: 4, p1Name: "Três", p2Name: "Quatro", roomCode: "BBBB" },
];

function row(bracket: unknown, status = "active", completedAt: Date | null = null): RelayTournamentRow {
  return { id: 7, status, bracketData: JSON.stringify(bracket), completedAt, championCertificateUrl: null };
}

describe("repasse dos avisos do campeonato entre instâncias (P2-17-15)", () => {
  it("campeonato que começou noutra instância: início e confronto pronto, uma vez só", () => {
    const tournament = row({ rounds: [semis], currentRound: 0 });
    const first = planTournamentRelay(tournament, 3, emptyRelaySeen(), now);
    expect(first.events.map(e => e.event)).toEqual(["tournament_started", "tournament_match_ready"]);
    expect(first.events[1].payload).toMatchObject({ tournamentId: 7, roomCode: "BBBB", role: "host", opponentName: "Quatro" });
    const again = planTournamentRelay(tournament, 3, first.seen, now);
    expect(again.events).toEqual([]);
    const guest = planTournamentRelay(tournament, 4, emptyRelaySeen(), now);
    expect(guest.events[1].payload).toMatchObject({ roomCode: "BBBB", role: "guest", opponentName: "Três" });
  });

  it("nova rodada: chave atualizada e o confronto da final, só para quem está nela", () => {
    const start = planTournamentRelay(row({ rounds: [semis], currentRound: 0 }), 3, emptyRelaySeen(), now);
    const done = [{ ...semis[0], winnerId: 1, winnerName: "Um" }, { ...semis[1], winnerId: 3, winnerName: "Três" }];
    const final = [{ round: 1, matchIndex: 0, p1UserId: 1, p2UserId: 3, p1Name: "Um", p2Name: "Três", roomCode: "CCCC" }];
    const advanced = row({ rounds: [done, final], currentRound: 1 });
    const finalist = planTournamentRelay(advanced, 3, start.seen, now);
    expect(finalist.events.map(e => e.event)).toEqual(["tournament_bracket_updated", "tournament_match_ready"]);
    expect(finalist.events[1].payload).toMatchObject({ roomCode: "CCCC", role: "guest", round: 1 });
    const eliminated = planTournamentRelay(advanced, 4, planTournamentRelay(row({ rounds: [semis], currentRound: 0 }), 4, emptyRelaySeen(), now).seen, now);
    expect(eliminated.events.map(e => e.event)).toEqual(["tournament_bracket_updated"]);
  });

  it("fim do campeonato: campeão certo para os quatro; fim antigo não é repetido", () => {
    const done = [{ ...semis[0], winnerId: 1, winnerName: "Um" }, { ...semis[1], winnerId: 3, winnerName: "Três" }];
    const final = [{ round: 1, matchIndex: 0, p1UserId: 1, p2UserId: 3, p1Name: "Um", p2Name: "Três", roomCode: "CCCC", winnerId: 3, winnerName: "Três" }];
    const completed = row({ rounds: [done, final], currentRound: 1 }, "completed", new Date(now - 5_000));
    for (const userId of [1, 2, 3, 4]) {
      const plan = planTournamentRelay(completed, userId, emptyRelaySeen(), now);
      expect(plan.events[0]).toEqual({ event: "tournament_completed", payload: { tournamentId: 7, championId: 3, championName: "Três", certificateReady: false } });
      expect(planTournamentRelay(completed, userId, plan.seen, now).events).toEqual([]);
    }
    const old = row({ rounds: [done, final], currentRound: 1 }, "completed", new Date(now - TOURNAMENT_RELAY_COMPLETED_WINDOW_MS - 1));
    expect(planTournamentRelay(old, 1, emptyRelaySeen(), now).events).toEqual([]);
  });

  it("não inventa nada: sem chave legível, em inscrição ou cancelado, nenhum aviso", () => {
    expect(planTournamentRelay({ id: 7, status: "active", bracketData: "{", completedAt: null, championCertificateUrl: null }, 1, emptyRelaySeen(), now).events).toEqual([]);
    expect(planTournamentRelay(row({ rounds: [semis] }, "registering"), 1, emptyRelaySeen(), now).events).toEqual([]);
    expect(planTournamentRelay(row({ rounds: [semis] }, "cancelled"), 1, emptyRelaySeen(), now).events).toEqual([]);
  });
});
