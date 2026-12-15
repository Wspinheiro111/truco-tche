/**
 * Database helpers for the Tournament system.
 * All tournament persistence lives here — keeps routers thin.
 */
import { and, desc, eq, like } from "drizzle-orm";
import { getDb, redactRemovedPlayersInBracket } from "./db";
import {
  users, tournaments, tournamentMatches,
  InsertTournament, InsertTournamentMatch,
  Tournament, TournamentMatch,
} from "../drizzle/schema";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface BracketPlayer {
  id: number;
  name: string;
  avatar: string;
  seed: number;
}

export interface BracketMatch {
  p1: BracketPlayer;
  p2: BracketPlayer;
  winner: BracketPlayer | null;
  score: string | null;
  /** Which player (by id) is the human user, if any */
  humanPlayerId?: number;
}

export interface BracketRound {
  name: string;
  matches: BracketMatch[];
}

export interface BracketData {
  players: BracketPlayer[];
  rounds: BracketRound[];
  currentRoundIdx: number;
  /** Identidade da tentativa de criação (startBracket), para reconhecer um reenvio. */
  requestId?: string;
  /** Aparelho (página) que pediu a criação e a ordem do pedido nele: uma criação mais
   *  antiga que outra já gravada do mesmo aparelho é recusada (ver startBracketAtomic). */
  clientId?: string;
  clientSeq?: number;
}

// ─── Tournaments CRUD ─────────────────────────────────────────────────────────

/**
 * Creates a new tournament and returns it.
 */
export async function createTournament(data: InsertTournament): Promise<Tournament | null> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  const [result] = await db.insert(tournaments).values(data).$returningId();
  if (!result?.id) return null;
  return getTournamentById(result.id);
}

/**
 * Fetches a tournament by its ID.
 */
export async function getTournamentById(id: number): Promise<Tournament | null> {
  const db = await getDb();
  if (!db) return null;
  const rows = await db.select().from(tournaments).where(eq(tournaments.id, id)).limit(1);
  return rows[0] ?? null;
}

/**
 * Returns the active tournament for a user, or null if none.
 */
export async function getActiveTournament(userId: number): Promise<Tournament | null> {
  const db = await getDb();
  if (!db) return null;
  const rows = await db.select().from(tournaments)
    .where(and(eq(tournaments.userId, userId), eq(tournaments.status, "active")))
    .orderBy(desc(tournaments.createdAt))
    .limit(1);
  return rows[0] ?? null;
}

/**
 * Returns the last N completed tournaments for a user (for history display).
 */
export async function getTournamentHistory(userId: number, limit = 10): Promise<Tournament[]> {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(tournaments)
    .where(and(eq(tournaments.userId, userId), eq(tournaments.status, "completed")))
    .orderBy(desc(tournaments.completedAt))
    .limit(limit);
}

function progressSet(update: {
  currentRound?: number; wins?: number; losses?: number;
  status?: "active" | "completed" | "abandoned"; coinsAwarded?: number; completedAt?: Date;
}): Record<string, unknown> {
  const set: Record<string, unknown> = { updatedAt: new Date() };
  if (update.currentRound !== undefined) set.currentRound = update.currentRound;
  if (update.wins !== undefined) set.wins = update.wins;
  if (update.losses !== undefined) set.losses = update.losses;
  if (update.status !== undefined) set.status = update.status;
  if (update.coinsAwarded !== undefined) set.coinsAwarded = update.coinsAwarded;
  if (update.completedAt !== undefined) set.completedAt = update.completedAt;
  return set;
}

/**
 * Updates tournament progress after a match is played.
 */
export async function updateTournamentProgress(
  tournamentId: number,
  update: {
    currentRound?: number;
    wins?: number;
    losses?: number;
    status?: "active" | "completed" | "abandoned";
    coinsAwarded?: number;
    bracketData?: BracketData;
    completedAt?: Date;
  }
): Promise<void> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  const set: Record<string, unknown> = { updatedAt: new Date() };
  if (update.bracketData !== undefined) {
    // A atualização das rodadas nunca muda a identidade da criação: requestId, clientId e
    // clientSeq vêm da linha atual, lida com trava na mesma transação da escrita, para que
    // um reenvio que acabou de registrar uma sequência maior não seja sobrescrito.
    const bd = update.bracketData;
    const rest = { ...update, bracketData: undefined };
    await db.transaction(async (tx) => {
      const [cur] = await tx.select({ bracketData: tournaments.bracketData, userId: tournaments.userId }).from(tournaments)
        .where(eq(tournaments.id, tournamentId)).limit(1).for("update");
      let curData: BracketData | null = null;
      try { curData = JSON.parse(cur?.bracketData ?? ""); } catch { /* ignore */ }
      const merged: BracketData = { ...bd };
      delete merged.requestId; delete merged.clientId; delete merged.clientSeq;
      if (curData?.requestId) merged.requestId = curData.requestId;
      if (curData?.clientId) merged.clientId = curData.clientId;
      if (typeof curData?.clientSeq === "number") merged.clientSeq = curData.clientSeq;
      const safeJson = await redactRemovedPlayersInBracket(tx, JSON.stringify(merged), { ownerUserId: cur?.userId }); // nome de conta removida (desativada ou apagada) não volta
      await tx.update(tournaments).set({ ...progressSet(rest), bracketData: safeJson })
        .where(eq(tournaments.id, tournamentId));
    });
    return;
  }
  if (update.currentRound !== undefined) set.currentRound = update.currentRound;
  if (update.wins !== undefined) set.wins = update.wins;
  if (update.losses !== undefined) set.losses = update.losses;
  if (update.status !== undefined) set.status = update.status;
  if (update.coinsAwarded !== undefined) set.coinsAwarded = update.coinsAwarded;
  if (update.completedAt !== undefined) set.completedAt = update.completedAt;

  await db.update(tournaments).set(set).where(eq(tournaments.id, tournamentId));
}

/**
 * Abandons all active tournaments for a user (called when starting a new one).
 */
export async function abandonActiveTournaments(userId: number): Promise<void> {
  const db = await getDb();
  if (!db) return;
  await db.update(tournaments)
    .set({ status: "abandoned", updatedAt: new Date() })
    .where(and(eq(tournaments.userId, userId), eq(tournaments.status, "active")));
}

// ─── Tournament Matches ───────────────────────────────────────────────────────

/**
 * Saves the result of a single match within a tournament.
 */
export async function saveTournamentMatch(data: InsertTournamentMatch): Promise<void> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  await db.insert(tournamentMatches).values(data);
}

/**
 * Returns all matches for a given tournament, ordered by round then match index.
 */
export async function getTournamentMatches(tournamentId: number): Promise<TournamentMatch[]> {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(tournamentMatches)
    .where(eq(tournamentMatches.tournamentId, tournamentId))
    .orderBy(tournamentMatches.roundIndex, tournamentMatches.matchIndex);
}

// ─── AI tournament: one atomic write per round ────────────────────────────────

export type AiRoundInput = {
  roundIndex: number;
  matchIndex?: number;
  result: "win" | "lose";
  score: string;
  scorePlayer?: number | null;
  scoreOpponent?: number | null;
  opponentName?: string | null;
  opponentAvatar?: string | null;
  durationSeconds?: number | null;
};

export type AiRoundOutcome = {
  status: "active" | "completed" | "abandoned";
  currentRound: number;
  wins: number;
  losses: number;
  totalRounds: number;
  coinsAwarded: number | null;
  isChampion: boolean;
  /** true quando a rodada já estava gravada com o mesmo resultado (reenvio). */
  duplicate: boolean;
};

export class AiRoundError extends Error {
  constructor(public code: "NOT_FOUND" | "FORBIDDEN" | "BAD_REQUEST" | "CONFLICT", message: string) {
    super(message);
  }
}

/**
 * Grava o resultado de uma rodada do torneio contra a IA numa transação:
 * trava a linha do torneio (SELECT ... FOR UPDATE), confere dono e rodada,
 * reconhece um reenvio idêntico da mesma rodada sem gravar nada de novo,
 * recusa um reenvio com placar diferente, e só então insere a partida e avança
 * o progresso. Dois envios simultâneos da mesma rodada ficam em fila na trava:
 * o primeiro grava, o segundo vê a rodada já gravada e volta como `duplicate`.
 */
export async function recordAiRound(userId: number, tournamentId: number, input: AiRoundInput): Promise<AiRoundOutcome> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  return db.transaction(async (tx) => {
    const [t] = await tx.select().from(tournaments).where(eq(tournaments.id, tournamentId)).limit(1).for("update");
    if (!t) throw new AiRoundError("NOT_FOUND", "Torneio não encontrado.");
    if (t.userId !== userId) throw new AiRoundError("FORBIDDEN", "Acesso negado.");
    if (t.type !== "ai") throw new AiRoundError("BAD_REQUEST", "Este torneio não é contra a IA.");

    const state = (src: typeof t, duplicate: boolean): AiRoundOutcome => ({
      status: src.status,
      currentRound: src.currentRound,
      wins: src.wins,
      losses: src.losses,
      totalRounds: src.totalRounds,
      coinsAwarded: src.status === "completed" ? src.coinsAwarded ?? 0 : null,
      isChampion: src.status === "completed" && src.wins === src.totalRounds,
      duplicate,
    });

    // Rodada já gravada: reenvio idêntico é reconhecido; placar diferente é conflito.
    if (input.roundIndex < t.currentRound) {
      const [prev] = await tx.select().from(tournamentMatches)
        .where(and(eq(tournamentMatches.tournamentId, t.id), eq(tournamentMatches.roundIndex, input.roundIndex)))
        .limit(1);
      if (prev && prev.result === input.result && prev.score === input.score) return state(t, true);
      throw new AiRoundError("CONFLICT", "Esta rodada do torneio já foi registrada com outro resultado.");
    }
    if (t.status !== "active") throw new AiRoundError("BAD_REQUEST", "Este torneio já foi encerrado.");
    if (input.roundIndex > t.currentRound) throw new AiRoundError("CONFLICT", "Rodada fora de ordem: a anterior ainda não foi registrada.");

    await tx.insert(tournamentMatches).values({
      tournamentId: t.id,
      userId,
      roundIndex: input.roundIndex,
      matchIndex: input.matchIndex ?? 0,
      result: input.result,
      score: input.score,
      scorePlayer: input.scorePlayer ?? null,
      scoreOpponent: input.scoreOpponent ?? null,
      opponentName: input.opponentName ?? null,
      opponentAvatar: input.opponentAvatar ?? null,
      durationSeconds: input.durationSeconds ?? null,
    });

    const isWin = input.result === "win";
    const wins = t.wins + (isWin ? 1 : 0);
    const losses = t.losses + (isWin ? 0 : 1);
    const currentRound = t.currentRound + 1;
    const isOver = currentRound >= t.totalRounds;
    const coinsAwarded = isOver ? Math.floor(t.prizeCoins * wins / t.totalRounds) : null;
    const update = isOver
      ? { currentRound, wins, losses, status: "completed" as const, coinsAwarded, completedAt: new Date(), updatedAt: new Date() }
      : { currentRound, wins, losses, updatedAt: new Date() };
    await tx.update(tournaments).set(update).where(eq(tournaments.id, t.id));
    return state({ ...t, ...update } as typeof t, false);
  });
}

// ─── Chave local: uma gravação atômica por partida ────────────────────────────

export type BracketRoundInput = {
  roundIndex?: number;
  matchIndex?: number;
  result: "win" | "lose";
  score: string;
  scorePlayer?: number | null;
  scoreOpponent?: number | null;
  opponentName?: string | null;
  opponentAvatar?: string | null;
  durationSeconds?: number | null;
  /** Vencedor indicado pelo cliente: só o id é usado, para achar o jogador na chave. */
  winnerPlayer?: { id: number } | null;
};

export type BracketRoundOutcome = {
  status: "active" | "completed" | "abandoned";
  bracketData: BracketData;
  champion: BracketPlayer | null;
  wins: number;
  losses: number;
  coinsAwarded: number | undefined;
  /** true quando a partida já estava gravada com o mesmo vencedor e placar (reenvio). */
  duplicate: boolean;
};

export class BracketRoundError extends Error {
  constructor(public code: "NOT_FOUND" | "FORBIDDEN" | "BAD_REQUEST" | "CONFLICT" | "INTERNAL_SERVER_ERROR", message: string) {
    super(message);
  }
}

/** "12×3" ou "12x3" → [12, 3]; qualquer outra coisa → null. */
export function parseBracketScore(score: string): [number, number] | null {
  const m = /^\s*(\d{1,2})\s*[×xX]\s*(\d{1,2})\s*$/.exec(score);
  if (!m) return null;
  const a = Number(m[1]);
  const b = Number(m[2]);
  return a <= 30 && b <= 30 ? [a, b] : null;
}

/**
 * Lado da partida que o aparelho joga (o "humano"): o jogador de id 0 quando ele está na
 * partida, senão o segundo jogador. É a mesma regra do cliente (game-runtime.js), que manda
 * `result` do ponto de vista desse lado.
 */
export function bracketHumanSide(match: BracketMatch): BracketPlayer {
  return match.p1.id === 0 ? match.p1 : match.p2;
}

/**
 * Vitórias do jogador (id 0) contadas nos vencedores gravados na própria chave: partidas em
 * que ele joga e vence. É a base do prêmio (decisão do Will, 07/12), e não depende do
 * contador `wins` gravado antes, que em chaves antigas soma partidas sem o jogador.
 */
export function bracketHumanWins(bd: BracketData): number {
  let n = 0;
  for (const round of bd.rounds ?? []) {
    for (const m of round?.matches ?? []) {
      if (m?.winner && m.winner.id === 0 && (m.p1?.id === 0 || m.p2?.id === 0)) n++;
    }
  }
  return n;
}

/**
 * Grava o resultado de uma partida da chave local numa transação só (P1-004 e P2-004 da
 * auditoria geral de 2026-12-07):
 * 1. trava a linha do torneio (SELECT ... FOR UPDATE) e confere dono e tipo;
 * 2. lê a chave já travada e confere rodada, partida, vencedor (precisa ser um dos dois
 *    jogadores da partida, e vale o jogador como está na chave, não o objeto do cliente),
 *    resultado (coerente com o vencedor) e placar (texto e números coerentes entre si e
 *    com o resultado), tudo ANTES de gravar qualquer coisa;
 * 3. partida já decidida: o mesmo vencedor e placar é reenvio (`duplicate`, nada gravado);
 *    outro vencedor ou placar é CONFLICT;
 * 4. só então insere a partida, marca o vencedor, gera a rodada seguinte ou o campeão e
 *    grava o progresso sobre o estado travado. Dois envios simultâneos ficam em fila na
 *    trava, e o segundo trabalha sobre a chave que o primeiro acabou de gravar.
 * Rodada e partida são obrigatórias (P2-032-01). Vitórias contam só as do jogador (id 0) nas
 * partidas dele (decisão do Will, 07/12); derrotas e a fórmula do prêmio são as de antes.
 */
export async function recordBracketRound(userId: number, tournamentId: number, input: BracketRoundInput): Promise<BracketRoundOutcome> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  return db.transaction(async (tx) => {
    const [t] = await tx.select().from(tournaments).where(eq(tournaments.id, tournamentId)).limit(1).for("update");
    if (!t) throw new BracketRoundError("NOT_FOUND", "Torneio não encontrado.");
    if (t.userId !== userId) throw new BracketRoundError("FORBIDDEN", "Acesso negado.");
    if (t.type !== "bracket") throw new BracketRoundError("BAD_REQUEST", "Este torneio não é uma chave.");
    if (!t.bracketData) throw new BracketRoundError("BAD_REQUEST", "Dados do bracket não encontrados.");

    let bd: BracketData;
    try { bd = JSON.parse(t.bracketData); }
    catch { throw new BracketRoundError("INTERNAL_SERVER_ERROR", "Erro ao ler bracket."); }
    if (!Array.isArray(bd?.rounds)) throw new BracketRoundError("INTERNAL_SERVER_ERROR", "Erro ao ler bracket.");

    // A partida é identificada pelo próprio envio, nunca pelo estado atual da chave
    // (P2-032-01 do parecer do GPT): sem os dois índices, um reenvio depois de a rodada
    // avançar cairia em outra partida. O jogo sempre manda os dois.
    if (input.roundIndex == null || input.matchIndex == null) {
      throw new BracketRoundError("BAD_REQUEST", "Informe a rodada e a partida da chave.");
    }
    const roundIdx = input.roundIndex;
    const matchIdx = input.matchIndex;
    const round = bd.rounds[roundIdx];
    const match = round?.matches?.[matchIdx];
    if (!round || !match) throw new BracketRoundError("BAD_REQUEST", "Partida não encontrada no bracket.");

    if (!input.winnerPlayer) throw new BracketRoundError("BAD_REQUEST", "Informe o vencedor da partida.");
    const winner = [match.p1, match.p2].find(p => p.id === input.winnerPlayer!.id);
    if (!winner) throw new BracketRoundError("BAD_REQUEST", "O vencedor informado não joga esta partida.");

    const human = bracketHumanSide(match);
    if ((input.result === "win") !== (winner.id === human.id)) {
      throw new BracketRoundError("BAD_REQUEST", "O resultado não corresponde ao vencedor informado.");
    }

    const parsed = parseBracketScore(input.score);
    if (!parsed) throw new BracketRoundError("BAD_REQUEST", "Placar inválido.");
    const hasNumbers = input.scorePlayer != null || input.scoreOpponent != null;
    if (hasNumbers && (input.scorePlayer !== parsed[0] || input.scoreOpponent !== parsed[1])) {
      throw new BracketRoundError("BAD_REQUEST", "O placar em texto não corresponde aos números.");
    }
    if (input.result === "win" ? parsed[0] <= parsed[1] : parsed[0] >= parsed[1]) {
      throw new BracketRoundError("BAD_REQUEST", "O resultado deve ser compatível com o placar.");
    }

    const outcome = (src: { status: BracketRoundOutcome["status"]; wins: number; losses: number; coinsAwarded: number | null }, data: BracketData, duplicate: boolean): BracketRoundOutcome => ({
      status: src.status,
      bracketData: data,
      champion: src.status === "completed" ? getBracketChampion(data) : null,
      wins: src.wins,
      losses: src.losses,
      coinsAwarded: src.status === "completed" ? src.coinsAwarded ?? undefined : undefined,
      duplicate,
    });

    // Partida já decidida: reenvio idêntico é reconhecido; outro vencedor ou placar é conflito.
    if (match.winner) {
      if (match.winner.id === winner.id && match.score === input.score) return outcome(t, bd, true);
      throw new BracketRoundError("CONFLICT", "Esta partida da chave já foi registrada com outro resultado.");
    }
    if (t.status !== "active") throw new BracketRoundError("BAD_REQUEST", "Este torneio já foi encerrado.");
    if (roundIdx !== bd.currentRoundIdx) throw new BracketRoundError("CONFLICT", "Esta partida não é da rodada atual da chave.");

    await tx.insert(tournamentMatches).values({
      tournamentId: t.id,
      userId,
      roundIndex: roundIdx,
      matchIndex: matchIdx,
      result: input.result,
      score: input.score,
      scorePlayer: parsed[0],
      scoreOpponent: parsed[1],
      opponentName: input.opponentName ?? null,
      opponentAvatar: input.opponentAvatar ?? null,
      durationSeconds: input.durationSeconds ?? null,
    });

    match.winner = { ...winner };
    match.score = input.score;

    const isWin = input.result === "win";
    // Decisão do Will (card de 2026-12-07): o prêmio conta só as vitórias do jogador (id 0)
    // nas partidas que ele joga. As partidas da chave sem ele não somam vitória, então o
    // campeão leva exatamente prizeCoins. As derrotas seguem a regra de antes.
    // As vitórias são recontadas na própria chave travada, não somadas a t.wins: uma chave
    // começada antes desta correção pode ter t.wins inflado (P2-032-02 do parecer do GPT).
    const wins = bracketHumanWins(bd);
    const losses = t.losses + (isWin ? 0 : 1);
    let status: "active" | "completed" = "active";
    if (isRoundComplete(round)) {
      if (getBracketChampion(bd)) {
        status = "completed";
      } else {
        const next = generateNextRound(round);
        if (next) {
          bd.rounds.push(next);
          bd.currentRoundIdx = bd.rounds.length - 1;
        }
      }
    }
    const coinsAwarded = status === "completed"
      ? Math.floor(t.prizeCoins * wins / Math.max(1, t.totalRounds))
      : null;

    const now = new Date();
    await tx.update(tournaments).set({
      currentRound: bd.currentRoundIdx,
      wins,
      losses,
      status,
      bracketData: JSON.stringify(bd),
      updatedAt: now,
      ...(status === "completed" ? { coinsAwarded, completedAt: now } : {}),
    }).where(eq(tournaments.id, t.id));

    return outcome({ status, wins, losses, coinsAwarded }, bd, false);
  });
}

/** A criação chegou depois de outra mais recente do mesmo aparelho: nada foi alterado. */
export class BracketSupersededError extends Error {
  constructor(message = "Esta criação de chave foi substituída por uma mais recente.") { super(message); }
}

type Tx = Parameters<Parameters<NonNullable<Awaited<ReturnType<typeof getDb>>>["transaction"]>[0]>[0];

/**
 * Ordem do aparelho, comum à criação de chave e à do Torneio dos Piquetes: as duas
 * abandonam o torneio ativo da conta, então andam na mesma numeração (`clientSeq`) do
 * aparelho (`clientId`). Se a conta já tem um torneio, de qualquer tipo, gravado por este
 * aparelho com número maior, esta criação é mais antiga e chegou depois: é recusada sem
 * abandonar nada. Roda dentro da transação, com a linha da conta já travada.
 */
async function assertLatestFromClient(tx: Tx, userId: number, clientId: string | undefined, clientSeq: number | undefined, message?: string) {
  if (!clientId || typeof clientSeq !== "number") return;
  const sameClient = await tx.select({ bracketData: tournaments.bracketData }).from(tournaments)
    .where(and(
      eq(tournaments.userId, userId),
      like(tournaments.bracketData, `%"clientId":"${clientId}"%`),
    ))
    .for("update");
  for (const c of sameClient) {
    let data: { clientId?: string; clientSeq?: number } | null = null;
    try { data = JSON.parse(c.bracketData ?? ""); } catch { /* ignore */ }
    if (data && data.clientId === clientId && typeof data.clientSeq === "number" && data.clientSeq > clientSeq) {
      throw new BracketSupersededError(message);
    }
  }
}

/**
 * Cria um Torneio dos Piquetes numa transação só, serializada por conta, na mesma ordem
 * do aparelho que a criação de chave (ver assertLatestFromClient): trava a linha do
 * usuário, recusa uma criação mais antiga que outra já gravada deste aparelho, abandona o
 * torneio ativo e insere o novo. O aparelho e o número ficam guardados na coluna
 * `bracketData` do torneio (que o Piquetes não usa para mais nada), para que uma criação
 * de chave mais antiga que chegue depois seja recusada em vez de abandonar este torneio.
 */
export async function startAIAtomic(
  userId: number,
  values: Omit<InsertTournament, "userId" | "bracketData">,
  client?: { clientId?: string; clientSeq?: number }
): Promise<Tournament> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  return db.transaction(async (tx) => {
    const [owner] = await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).limit(1).for("update");
    if (!owner) throw new Error("Usuário não encontrado.");
    const clientId = client?.clientId;
    const clientSeq = client?.clientSeq;
    await assertLatestFromClient(tx, userId, clientId, clientSeq, "Este torneio foi substituído por uma criação mais recente.");
    await tx.update(tournaments)
      .set({ status: "abandoned", updatedAt: new Date() })
      .where(and(eq(tournaments.userId, userId), eq(tournaments.status, "active")));
    const order = clientId && typeof clientSeq === "number" ? JSON.stringify({ clientId, clientSeq }) : null;
    const [res] = await tx.insert(tournaments).values({ ...values, userId, bracketData: order }).$returningId();
    const [created] = res?.id
      ? await tx.select().from(tournaments).where(eq(tournaments.id, res.id)).limit(1)
      : [];
    if (!created) throw new Error("Erro ao criar torneio.");
    return created;
  });
}

export interface StartBracketOutcome {
  tournament: Tournament;
  bracketData: BracketData;
  duplicate: boolean;
}

/**
 * Cria uma chave numa transação só, serializada por conta:
 * 1. trava a linha do usuário (SELECT ... FOR UPDATE), para que duas criações da mesma
 *    conta não corram ao mesmo tempo;
 * 2. procura a identidade (`requestId`) entre todas as chaves da conta, ativas ou já
 *    substituídas; se achar, devolve essa chave como `duplicate` sem mexer em nada,
 *    nem na chave que está ativa agora;
 * 3. ordem do aparelho: se a conta já tem uma chave ou um Piquetes gravado do mesmo `clientId` com
 *    `clientSeq` maior, esta criação é mais antiga que aquela e chegou depois (por exemplo,
 *    um envio cuja resposta se perdeu). Ela é recusada (BracketSupersededError) sem
 *    abandonar nada, para que um pedido antigo nunca substitua um mais novo;
 * 4. só então abandona o torneio ativo e insere a chave nova. Se a inserção falhar,
 *    o rollback devolve o torneio anterior ao estado ativo.
 * `hooks.afterAbandon` existe só para o teste de falha entre o abandono e a inserção.
 */
export async function startBracketAtomic(
  userId: number,
  input: { values: Omit<InsertTournament, "userId" | "bracketData">; bracketData: BracketData },
  hooks?: { afterAbandon?: () => void | Promise<void> }
): Promise<StartBracketOutcome> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const requestId = input.bracketData.requestId;

  return db.transaction(async (tx) => {
    const [owner] = await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).limit(1).for("update");
    if (!owner) throw new Error("Usuário não encontrado.");

    if (requestId) {
      const candidates = await tx.select().from(tournaments)
        .where(and(
          eq(tournaments.userId, userId),
          eq(tournaments.type, "bracket"),
          like(tournaments.bracketData, `%"requestId":"${requestId}"%`),
        ))
        .orderBy(desc(tournaments.id))
        .for("update"); // leitura com trava: vê o que outra criação acabou de confirmar
      for (const c of candidates) {
        let data: BracketData | null = null;
        try { data = JSON.parse(c.bracketData ?? ""); } catch { /* ignore */ }
        if (data && data.requestId === requestId) {
          // Reenvio confirmado por identidade: registra nesta chave a sequência mais recente
          // do aparelho, na mesma transação (a linha está travada). Assim um pedido de
          // sequência intermediária que ainda esteja no caminho é recusado ao chegar.
          const { clientId: inId, clientSeq: inSeq } = input.bracketData;
          if (inId && typeof inSeq === "number" && (!data.clientId || data.clientId === inId)
              && (typeof data.clientSeq !== "number" || inSeq > data.clientSeq)) {
            data = { ...data, clientId: inId, clientSeq: inSeq };
            await tx.update(tournaments)
              .set({ bracketData: JSON.stringify(data), updatedAt: new Date() })
              .where(eq(tournaments.id, c.id));
            const [fresh] = await tx.select().from(tournaments).where(eq(tournaments.id, c.id)).limit(1);
            return { tournament: fresh ?? c, bracketData: data, duplicate: true };
          }
          return { tournament: c, bracketData: data, duplicate: true };
        }
      }
    }

    // Ordem do aparelho, contando também os Piquetes criados por ele (ver assertLatestFromClient).
    await assertLatestFromClient(tx, userId, input.bracketData.clientId, input.bracketData.clientSeq);

    await tx.update(tournaments)
      .set({ status: "abandoned", updatedAt: new Date() })
      .where(and(eq(tournaments.userId, userId), eq(tournaments.status, "active")));
    if (hooks?.afterAbandon) await hooks.afterAbandon();

    const [res] = await tx.insert(tournaments)
      .values({ ...input.values, userId, bracketData: JSON.stringify(input.bracketData) })
      .$returningId();
    const [created] = res?.id
      ? await tx.select().from(tournaments).where(eq(tournaments.id, res.id)).limit(1)
      : [];
    if (!created) throw new Error("Erro ao criar torneio.");
    return { tournament: created, bracketData: input.bracketData, duplicate: false };
  });
}

// ─── Bracket helpers ──────────────────────────────────────────────────────────

const ROUND_NAMES: Record<number, string> = {
  2: "Final",
  4: "Semifinal",
  8: "Quartas de Final",
  16: "Oitavas de Final",
};

export function getRoundName(playerCount: number): string {
  return ROUND_NAMES[playerCount] ?? `Rodada (${playerCount} jogadores)`;
}

/**
 * Generates the first round of a bracket from a list of players.
 * Players are seeded: 1 vs last, 2 vs second-to-last, etc.
 */
export function generateFirstRound(players: BracketPlayer[]): BracketRound {
  const matches: BracketMatch[] = [];
  const n = players.length;
  for (let i = 0; i < Math.floor(n / 2); i++) {
    matches.push({
      p1: players[i],
      p2: players[n - 1 - i],
      winner: null,
      score: null,
    });
  }
  return { name: getRoundName(n), matches };
}

/**
 * Generates the next round from the winners of the previous round.
 */
export function generateNextRound(prevRound: BracketRound): BracketRound | null {
  const winners = prevRound.matches.map(m => m.winner).filter(Boolean) as BracketPlayer[];
  if (winners.length < 2) return null;
  const matches: BracketMatch[] = [];
  for (let i = 0; i < winners.length; i += 2) {
    if (winners[i + 1]) {
      matches.push({ p1: winners[i], p2: winners[i + 1], winner: null, score: null });
    }
  }
  return { name: getRoundName(winners.length), matches };
}

/**
 * Checks if all matches in a round are complete.
 */
export function isRoundComplete(round: BracketRound): boolean {
  return round.matches.every(m => m.winner !== null);
}

/**
 * Returns the overall champion if the tournament is over.
 */
export function getBracketChampion(bracketData: BracketData): BracketPlayer | null {
  const lastRound = bracketData.rounds[bracketData.rounds.length - 1];
  if (!lastRound || !isRoundComplete(lastRound)) return null;
  if (lastRound.matches.length === 1) return lastRound.matches[0].winner;
  return null;
}
