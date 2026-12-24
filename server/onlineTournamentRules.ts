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
  /** Melhor de N partidas (3 por padrão nos torneios novos); ausente = partida única (chaves antigas). */
  bestOf?: number;
  /** Partidas já decididas da série, na ordem. A sala da partida em andamento fica em `roomCode`. */
  games?: Array<{ roomCode: string; winnerId: number }>;
  /** Como o confronto foi decidido: vitórias em partidas jogadas, ou ausência (W.O.). Só vale quando há `winnerId`. */
  decisionReason?: "played" | "walkover";
};

/** Torneios novos são melhor de 3 em todas as rodadas (regra do Will, 22/12/2026). */
export const TOURNAMENT_BEST_OF = 3;

/** Formato anunciado na lista: em inscrição, o que o sorteio aplica; já sorteado, o gravado na chave (chave antiga = partida única). */
export function readBestOf(status: string, bracketData: unknown): number {
  if (status === "registering") return TOURNAMENT_BEST_OF;
  try {
    const parsed = typeof bracketData === "string" ? JSON.parse(bracketData) : bracketData;
    const bestOf = Number((parsed as { bestOf?: unknown } | null)?.bestOf);
    return Number.isInteger(bestOf) && bestOf > 0 ? bestOf : 1;
  } catch { return 1; }
}

export function seriesWinsNeeded(bestOf: number | undefined): number {
  return Math.floor((bestOf ?? 1) / 2) + 1;
}

/** Vitórias de cada lado numa série (p1, p2), contando só as partidas já decididas. */
export function seriesScore(match: Pick<OnlineTournamentMatch, "p1UserId" | "p2UserId" | "games">): { p1: number; p2: number } {
  const games = match.games ?? [];
  return {
    p1: games.filter(g => g.winnerId === match.p1UserId).length,
    p2: games.filter(g => match.p2UserId !== null && g.winnerId === match.p2UserId).length,
  };
}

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
 * Quanto falta para o fim do prazo de inscrição. A referência é a MESMA do banco:
 * prazo = (horário marcado, ou a criação se não há horário) + janela. Editar nome ou prêmio
 * não reinicia a janela. Nunca negativo e limitado a MAX_REGISTRATION_DELAY_MS.
 */
export function tournamentRegistrationDelayMs(
  scheduledStartAt: Date | null,
  createdAt: Date,
  nowMs: number,
  windowMs: number,
): number {
  const refMs = (scheduledStartAt ?? createdAt).getTime();
  if (!Number.isFinite(refMs)) return windowMs;
  const deadline = refMs + windowMs;
  return Math.max(0, Math.min(deadline - nowMs, MAX_REGISTRATION_DELAY_MS));
}

/**
 * O horário previsto não pode passar de 13 dias à frente: o prazo de inscrição (horário + 30 min)
 * precisa caber nos 14 dias do temporizador, senão o torneio seria cancelado antes da hora anunciada.
 */
export const MAX_SCHEDULE_AHEAD_MS = 13 * 24 * 60 * 60 * 1000;

export function validateTournamentSchedule(scheduledStartAt: Date | null, nowMs: number): string | null {
  if (!scheduledStartAt) return null;
  if (Number.isNaN(scheduledStartAt.getTime())) return "Horário de referência inválido";
  if (scheduledStartAt.getTime() - nowMs > MAX_SCHEDULE_AHEAD_MS) {
    return "O horário previsto pode ser, no máximo, 13 dias à frente.";
  }
  return null;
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
 * Primeira rodada de um sorteio automático, com qualquer número de inscritos (2 ou mais).
 * As folgas existem só aqui: o número de jogadores que sobra é o que falta para a próxima
 * potência de 2, e essas pessoas avançam direto. Dali em diante a conta fecha sozinha
 * (13 inscritos: 3 folgas, 5 confrontos, depois 8, 4 e 2). As folgas ficam intercaladas
 * com os confrontos para não se enfrentarem na rodada seguinte quando houver como evitar.
 */
export function buildAutoOpeningRound(
  entrants: TournamentEntrant[],
  random: () => number = Math.random,
): OnlineTournamentMatch[] {
  if (!Number.isInteger(entrants.length) || entrants.length < 2) throw new GameRuleError("São precisos ao menos 2 jogadores.");
  let target = 1;
  while (target < entrants.length) target *= 2;
  const byeCount = target - entrants.length;
  const shuffled = seededShuffle(entrants, random);
  const byePlayers = shuffled.slice(0, byeCount);
  const rest = shuffled.slice(byeCount);
  const byes: OnlineTournamentMatch[] = byePlayers.map(p => ({
    round: 0, matchIndex: 0, p1UserId: p.userId, p1Name: p.userName, p2UserId: null, p2Name: null,
    winnerId: p.userId, winnerName: p.userName, isBye: true,
  }));
  const fights: OnlineTournamentMatch[] = [];
  for (let index = 0; index < rest.length; index += 2) {
    fights.push({
      round: 0, matchIndex: 0, p1UserId: rest[index].userId, p1Name: rest[index].userName,
      p2UserId: rest[index + 1].userId, p2Name: rest[index + 1].userName,
    });
  }
  const ordered: OnlineTournamentMatch[] = [];
  const total = byes.length + fights.length;
  for (let i = 0, b = 0, f = 0; i < total; i += 1) {
    const takeBye = b < byes.length && (f >= fights.length || i % 2 === 0);
    ordered.push(takeBye ? byes[b++] : fights[f++]);
  }
  return ordered.map((match, matchIndex) => ({ ...match, matchIndex }));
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
    const match = rounds[roundIndex].find(candidate => candidate.roomCode === roomCode
      || (candidate.games ?? []).some(game => game.roomCode === roomCode));
    if (match) return { roundIndex, match };
  }
  for (let roundIndex = 0; roundIndex < rounds.length; roundIndex++) {
    const match = rounds[roundIndex].find(candidate =>
      !candidate.roomCode &&
      // Só confrontos de chaves antigas (sem série): um confronto moderno sem sala está entre duas partidas.
      candidate.bestOf === undefined &&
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
  | {
    /** Uma partida da série terminou, mas a série continua: o chamador cria a sala da próxima. */
    kind: "series_continues";
    bracket: TournamentBracket;
    roundIndex: number;
    match: OnlineTournamentMatch;
    gameWinnerId: number;
    score: { p1: number; p2: number };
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
  options: { walkover?: boolean } = {},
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
  // W.O. só vale sobre a sala que o confronto tem agora: uma decisão tomada sobre sala antiga não atinge a seguinte.
  if (options.walkover && match.roomCode !== roomCode && !match.winnerId) {
    return { kind: "inconsistent", reason: `sala ${roomCode} não é mais a sala atual do confronto` };
  }
  // Partida já registrada de uma série (sala que não é a atual): nova tentativa legítima ou conflito.
  const finishedGame = (match.games ?? []).find(game => game.roomCode === roomCode);
  if (finishedGame && match.roomCode !== roomCode) {
    return finishedGame.winnerId === winnerId
      ? { kind: "already_applied", roundIndex }
      : { kind: "inconsistent", reason: `partida ${roomCode} já tem outro vencedor (${finishedGame.winnerId})` };
  }
  if (match.winnerId) {
    if (finishedGame && finishedGame.winnerId !== winnerId) {
      return { kind: "inconsistent", reason: `partida ${roomCode} já tem outro vencedor (${finishedGame.winnerId})` };
    }
    if (match.winnerId === winnerId) return { kind: "already_applied", roundIndex };
    return { kind: "inconsistent", reason: `confronto da sala ${roomCode} já tem outro vencedor (${match.winnerId})` };
  }
  if (roundIndex !== bracket.currentRound) {
    return { kind: "inconsistent", reason: `sala ${roomCode} é da rodada ${roundIndex}, mas a chave está na ${bracket.currentRound}` };
  }
  // Melhor de N: o resultado de uma partida só decide o confronto quando alguém chega às vitórias necessárias.
  // W.O. decide a série inteira (quem falta perde). Uma partida é registrada uma única vez, pela sala.
  if ((match.bestOf ?? 1) > 1 && !options.walkover) {
    if (match.roomCode !== roomCode) {
      return { kind: "inconsistent", reason: `sala ${roomCode} não é a partida em andamento do confronto` };
    }
    match.games = [...(match.games ?? []), { roomCode, winnerId }];
    const score = seriesScore(match);
    const wins = winnerId === match.p1UserId ? score.p1 : score.p2;
    if (wins < seriesWinsNeeded(match.bestOf)) {
      match.roomCode = undefined; // a sala da próxima partida é criada por quem grava a chave
      return { kind: "series_continues", bracket, roundIndex, match, gameWinnerId: winnerId, score };
    }
  }
  // W.O. não é vitória em partida: o histórico `games` guarda só as partidas disputadas.
  match.decisionReason = options.walkover ? "walkover" : "played";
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
