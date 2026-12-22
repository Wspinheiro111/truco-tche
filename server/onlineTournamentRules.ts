import { GameRuleError } from "../shared/gameEngine";
export type TournamentEntrant = {
  userId: number;
  userName: string;
};

export type OnlineTournamentMatch = {
  round: number;
  matchIndex: number;
  p1UserId: number;
  p2UserId: number | null;
  p1Name: string;
  p2Name: string | null;
  roomCode?: string;
  winnerId?: number;
  winnerName?: string;
  isBye?: boolean;
};

export function validateOneVsOneCapacity(capacity: number): string | null {
  if (!Number.isInteger(capacity) || capacity < 2 || capacity > 64) {
    return "Escolha entre 2 e 64 jogadores.";
  }
  if (capacity % 2 !== 0) {
    return "Torneio mano a mano exige um número par de jogadores.";
  }
  return null;
}

/** Maior espera aceita para o prazo de inscrição (setTimeout não passa de ~24 dias). */
export const MAX_REGISTRATION_DELAY_MS = 14 * 24 * 60 * 60 * 1000;

/**
 * Quanto tempo a inscrição fica aberta. Sem horário marcado (ou já passado): a janela padrão
 * a partir de agora. Com horário marcado no futuro: até a hora marcada mais a janela padrão,
 * para dar para abrir a inscrição dias antes.
 */
export function tournamentRegistrationDelayMs(scheduledStartAt: Date | null, nowMs: number, windowMs: number): number {
  if (!scheduledStartAt) return windowMs;
  const startMs = scheduledStartAt.getTime();
  if (!Number.isFinite(startMs) || startMs <= nowMs) return windowMs;
  return Math.min(startMs - nowMs + windowMs, MAX_REGISTRATION_DELAY_MS);
}

export function roundCountForCapacity(capacity: number): number {
  return Math.ceil(Math.log2(capacity));
}

export function seededShuffle<T>(items: T[], random: () => number): T[] {
  const shuffled = [...items];
  for (let index = shuffled.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(random() * (index + 1));
    [shuffled[index], shuffled[swapIndex]] = [shuffled[swapIndex], shuffled[index]];
  }
  return shuffled;
}

/**
 * Builds the opening round from a fair player draw. For brackets that are not
 * powers of two, the final unmatched entrant receives a declared bye and is
 * automatically carried into the following round by the bracket processor.
 */
export function buildOneVsOneOpeningRound(
  entrants: TournamentEntrant[],
  random: () => number = Math.random,
): OnlineTournamentMatch[] {
  const capacityError = validateOneVsOneCapacity(entrants.length);
  if (capacityError) throw new GameRuleError(capacityError);

  const shuffled = seededShuffle(entrants, random);
  const matches: OnlineTournamentMatch[] = [];
  for (let index = 0; index < shuffled.length; index += 2) {
    const p1 = shuffled[index];
    const p2 = shuffled[index + 1] ?? null;
    matches.push({
      round: 0,
      matchIndex: matches.length,
      p1UserId: p1.userId,
      p1Name: p1.userName,
      p2UserId: p2?.userId ?? null,
      p2Name: p2?.userName ?? null,
      ...(p2 ? {} : { winnerId: p1.userId, winnerName: p1.userName, isBye: true }),
    });
  }
  return matches;
}

/**
 * O confronto de uma partida já jogada: pela sala. Só para chaves antigas, gravadas
 * antes de os confrontos guardarem a sala, procura pelo par de jogadores, e só entre os
 * confrontos sem sala (numa eliminatória simples, dois jogadores só se enfrentam uma
 * vez). Um confronto que tem outra sala nunca é escolhido pelo par.
 */
export function findTournamentMatch(
  rounds: OnlineTournamentMatch[][],
  roomCode: string,
  winnerId: number,
  loserId: number,
): { roundIndex: number; match: OnlineTournamentMatch } | null {
  for (let roundIndex = 0; roundIndex < rounds.length; roundIndex++) {
    const match = rounds[roundIndex].find(candidate => candidate.roomCode === roomCode);
    if (match) return { roundIndex, match };
  }
  for (let roundIndex = 0; roundIndex < rounds.length; roundIndex++) {
    const match = rounds[roundIndex].find(candidate =>
      !candidate.roomCode &&
      candidate.p2UserId !== null &&
      ((candidate.p1UserId === winnerId && candidate.p2UserId === loserId) ||
        (candidate.p1UserId === loserId && candidate.p2UserId === winnerId)));
    if (match) return { roundIndex, match };
  }
  return null;
}

export type TournamentBracket = { rounds: OnlineTournamentMatch[][]; currentRound: number };

/**
 * O que acontece ao aplicar o resultado de uma partida à chave:
 * - `applied`: o vencedor foi marcado agora (e talvez a rodada fechou);
 * - `already_applied`: o confronto já tem este mesmo vencedor (nova tentativa legítima);
 * - `inconsistent`: a chave não permite aplicar com segurança. Quem chama não conclui o
 *   registro nem avisa sucesso.
 */
export type TournamentResultOutcome =
  | {
    kind: "applied";
    bracket: TournamentBracket;
    roundIndex: number;
    /** A rodada fechou: vencedores em ordem, e os confrontos com folga avisados agora. */
    roundClosed: null | { winners: TournamentEntrant[]; byes: OnlineTournamentMatch[] };
  }
  | { kind: "already_applied"; roundIndex: number }
  | { kind: "inconsistent"; reason: string };

function readBracket(raw: string | null | undefined): TournamentBracket | null {
  if (!raw) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return null; }
  const bracket = parsed as Partial<TournamentBracket> | null;
  if (!bracket || !Array.isArray(bracket.rounds) || !bracket.rounds.every(Array.isArray)) return null;
  if (!Number.isInteger(bracket.currentRound) || bracket.currentRound! < 0 || bracket.currentRound! >= bracket.rounds.length) return null;
  return bracket as TournamentBracket;
}

/**
 * Aplica o resultado de uma partida à chave (sem gravar nada). Puro: quem chama grava a
 * chave devolvida na mesma transação que trava a linha do torneio.
 */
export function applyTournamentResult(
  rawBracket: string | null | undefined,
  roomCode: string,
  winnerId: number,
  winnerName: string,
  loserId: number,
): TournamentResultOutcome {
  const bracket = readBracket(rawBracket);
  if (!bracket) return { kind: "inconsistent", reason: "chave ilegível" };
  const located = findTournamentMatch(bracket.rounds, roomCode, winnerId, loserId);
  if (!located) return { kind: "inconsistent", reason: `sala ${roomCode} não está na chave` };
  const { match, roundIndex } = located;
  const players = [match.p1UserId, match.p2UserId];
  if (!players.includes(winnerId) || !players.includes(loserId)) {
    return { kind: "inconsistent", reason: `jogadores da sala ${roomCode} não conferem com o confronto` };
  }
  if (match.winnerId) {
    if (match.winnerId === winnerId) return { kind: "already_applied", roundIndex };
    return { kind: "inconsistent", reason: `confronto da sala ${roomCode} já tem outro vencedor (${match.winnerId})` };
  }
  if (roundIndex !== bracket.currentRound) {
    return { kind: "inconsistent", reason: `sala ${roomCode} é da rodada ${roundIndex}, mas a chave está na ${bracket.currentRound}` };
  }
  match.winnerId = winnerId;
  match.winnerName = winnerName;
  const current = bracket.rounds[roundIndex];
  const closed = current.every(item => item.winnerId || item.p2UserId === null);
  if (!closed) return { kind: "applied", bracket, roundIndex, roundClosed: null };
  return {
    kind: "applied",
    bracket,
    roundIndex,
    roundClosed: {
      winners: current.map(item => ({ userId: item.winnerId || item.p1UserId, userName: item.winnerName || item.p1Name })),
      byes: current.filter(item => item.p2UserId === null && !item.winnerId),
    },
  };
}
