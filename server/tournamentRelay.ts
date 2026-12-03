/**
 * Avisos do campeonato entre instâncias (P2-17-15).
 *
 * Os avisos do campeonato (início, chave, confronto pronto, campeão) saem pelo socket da
 * instância que sorteou ou que gravou o resultado, e só alcançam os sockets dela: não há
 * adaptador entre instâncias. Um jogador ligado a outra instância ficava sem saber que o
 * campeonato começou, que o confronto dele estava pronto ou quem foi o campeão.
 *
 * Cada instância confere, a cada poucos segundos, os campeonatos dos jogadores ligados a
 * ela (a fonte de verdade é o banco: status, chave e fim) e repassa a cada um o que ele
 * ainda não recebeu desta instância. Nada aqui grava no banco nem muda regras, pontuação,
 * pagamentos ou premiação: só repete os mesmos avisos, com os mesmos dados. O cliente
 * ignora o aviso repetido (o jogador da instância que sorteou recebe o original e, uma
 * vez, a repetição).
 */
import type { OnlineTournamentMatch } from "./onlineTournamentRules";

export const TOURNAMENT_RELAY_INTERVAL_MS = 2000;
/** Fins de campeonato mais antigos que isto não são repetidos (ex.: depois de reiniciar o servidor). */
export const TOURNAMENT_RELAY_COMPLETED_WINDOW_MS = 10 * 60 * 1000;

export type RelayTournamentRow = {
  id: number;
  status: string;
  bracketData: string | null;
  completedAt: Date | null;
  championCertificateUrl: string | null;
};

/** O que esta instância já repassou a um jogador sobre um campeonato. */
export type RelaySeen = { started: boolean; bracket: string | null; matchRoom: string | null; completed: boolean };

export type RelayEvent = { event: string; payload: Record<string, unknown> };

type Bracket = { rounds?: OnlineTournamentMatch[][]; currentRound?: number };

function parseBracket(raw: string | null): Bracket | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Bracket;
    return parsed && Array.isArray(parsed.rounds) ? parsed : null;
  } catch {
    return null;
  }
}

export const emptyRelaySeen = (): RelaySeen => ({ started: false, bracket: null, matchRoom: null, completed: false });

/**
 * Decide os avisos que faltam para `userId` sobre `tournament`. Puro: recebe o que já foi
 * repassado e devolve os avisos e o novo estado.
 */
export function planTournamentRelay(tournament: RelayTournamentRow, userId: number, seen: RelaySeen, now: number): { events: RelayEvent[]; seen: RelaySeen } {
  const events: RelayEvent[] = [];
  const next = { ...seen };
  const bracket = parseBracket(tournament.bracketData);
  if (!bracket) return { events, seen: next };
  const rounds = bracket.rounds ?? [];
  const tournamentId = tournament.id;

  if (tournament.status === "completed") {
    const recent = tournament.completedAt !== null && now - tournament.completedAt.getTime() <= TOURNAMENT_RELAY_COMPLETED_WINDOW_MS;
    if (!next.completed && recent) {
      const final = rounds[rounds.length - 1]?.[0];
      if (final?.winnerId) {
        events.push({ event: "tournament_completed", payload: {
          tournamentId,
          championId: final.winnerId,
          championName: final.winnerName ?? "",
          certificateReady: Boolean(tournament.championCertificateUrl),
        } });
      }
    }
    if (recent && next.bracket !== tournament.bracketData) {
      events.push({ event: "tournament_bracket_updated", payload: { tournamentId, bracketData: bracket } });
    }
    return { events, seen: { ...next, started: true, completed: true, bracket: tournament.bracketData } };
  }

  if (tournament.status !== "active") return { events, seen: next };

  if (!next.started) {
    events.push({ event: "tournament_started", payload: { tournamentId, bracket: rounds[0] ?? [], round: 0 } });
    next.started = true;
  } else if (next.bracket !== tournament.bracketData) {
    events.push({ event: "tournament_bracket_updated", payload: { tournamentId, bracketData: bracket } });
  }
  next.bracket = tournament.bracketData;

  // O confronto aberto deste jogador na rodada atual (com mesa e ainda sem vencedor).
  const current = rounds[bracket.currentRound ?? rounds.length - 1] ?? [];
  const match = current.find(m => (m.p1UserId === userId || m.p2UserId === userId) && m.roomCode && !m.winnerId && m.p2UserId !== null);
  if (match && next.matchRoom !== match.roomCode) {
    events.push({ event: "tournament_match_ready", payload: {
      tournamentId,
      roomCode: match.roomCode,
      opponentName: match.p1UserId === userId ? match.p2Name : match.p1Name,
      role: match.p1UserId === userId ? "host" : "guest",
      round: match.round,
      matchIndex: match.matchIndex,
    } });
    next.matchRoom = match.roomCode!;
  }
  return { events, seen: next };
}
