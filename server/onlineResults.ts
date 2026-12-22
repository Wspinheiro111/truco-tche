/**
 * Obrigação persistente do resultado de uma partida on-line.
 *
 * O snapshot final da partida (linha de `activeOnlineGames`, status `finished`) leva, no
 * mesmo UPDATE que grava o fim, a obrigação `onlineResult` dentro do `stateJson`: quem
 * venceu, placar, W.O., duração, modo e torneio. Sem migração: a coluna já existe.
 *
 * A obrigação é cumprida em duas transações, cada uma travando a linha da partida
 * (`SELECT … FOR UPDATE`), o que serializa todas as instâncias sobre a mesma partida:
 * 1. grava a partida em `onlineMatches` (se ainda não gravou), marca a sala como
 *    encerrada e anota o id da partida na obrigação, tudo na mesma transação;
 * 2. num torneio, aplica o resultado à chave (travando também a linha do torneio) e
 *    anota na obrigação que a chave foi aplicada, na mesma transação.
 * Como a anotação e a escrita estão na mesma transação, repetir depois de uma queda em
 * qualquer ponto não duplica nada: ou a transação gravou tudo, ou nada.
 *
 * Quem cumpre: a instância que encerrou a partida, logo em seguida, e a varredura
 * (`sweepOnlineResults`), que roda em todas as instâncias ao iniciar e a cada minuto e
 * pega qualquer obrigação pendente, inclusive de uma instância que caiu. Não depende de
 * reconexão de jogador e não tem limite de tentativas: entre uma tentativa e outra, a
 * espera cresce até uma hora, e cada falha fica anotada na obrigação e no log.
 *
 * A identidade da partida é a linha de `activeOnlineGames` (código da sala único). Uma
 * nova partida não pode reaproveitar o código enquanto essa linha existir (o INSERT do
 * snapshot falha pela chave única), então uma obrigação pendente nunca é sobrescrita.
 */
import { and, asc, eq, lt, sql } from "drizzle-orm";
import type { MySql2Database } from "drizzle-orm/mysql2";
import { activeOnlineGames, onlineMatches, onlineRooms } from "../drizzle/schema";
import { applyAutoBlockForMatch, lockPairUsers } from "./onlineBlocks";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ResultDb = MySql2Database<any>;
export type ResultTx = Parameters<Parameters<ResultDb["transaction"]>[0]>[0];

export const ONLINE_RESULT_KEY = "onlineResult";
export const ONLINE_RESULT_SWEEP_MS = Number(process.env.ONLINE_RESULT_SWEEP_MS) || 60_000;
/** A varredura deixa a instância que encerrou a partida tentar primeiro. */
export const ONLINE_RESULT_GRACE_MS = Number(process.env.ONLINE_RESULT_GRACE_MS ?? 10_000);
export const ONLINE_RESULT_MAX_BACKOFF_MS = 60 * 60_000;

export type OnlineResultObligation = {
  v: 1;
  /** Ainda há algo a cumprir. A varredura procura por este campo. */
  pending: boolean;
  kind: "1v1" | "team";
  /** "p1"/"p2" (1×1) ou "A"/"B" (equipes). */
  winner: string;
  isWalkover: boolean;
  durationSeconds: number;
  endedAt: number;
  mode: string;
  tournamentId: number | null;
  scoreP1: number | null;
  scoreP2: number | null;
  /** Id em `onlineMatches`, depois de gravada (só 1×1). */
  matchId: number | null;
  roomFinished: boolean;
  bracket: "none" | "pending" | "applied";
  attempts: number;
  nextAttemptAt: number;
  lastError: string | null;
};

export function newOnlineResultObligation(input: {
  kind: "1v1" | "team";
  winner: string;
  isWalkover: boolean;
  startTime: number;
  mode: string;
  tournamentId: number | null;
  score: Record<string, number>;
  now?: number;
}): OnlineResultObligation {
  const now = input.now ?? Date.now();
  return {
    v: 1,
    pending: true,
    kind: input.kind,
    winner: input.winner,
    isWalkover: input.isWalkover,
    durationSeconds: Math.max(0, Math.floor((now - input.startTime) / 1000)),
    endedAt: now,
    mode: input.mode,
    tournamentId: input.tournamentId,
    scoreP1: input.kind === "1v1" ? input.score.p1 ?? 0 : null,
    scoreP2: input.kind === "1v1" ? input.score.p2 ?? 0 : null,
    matchId: null,
    roomFinished: false,
    bracket: "none",
    attempts: 0,
    nextAttemptAt: 0,
    lastError: null,
  };
}

/** O estado gravado com a obrigação, se houver. Linhas antigas, sem obrigação, são ignoradas. */
export function readOnlineResult(stateJson: string): { state: Record<string, unknown>; obligation: OnlineResultObligation } | null {
  let state: Record<string, unknown>;
  try { state = JSON.parse(stateJson); } catch { return null; }
  const obligation = state?.[ONLINE_RESULT_KEY] as OnlineResultObligation | undefined;
  if (!obligation || obligation.v !== 1) return null;
  return { state, obligation };
}

export function backoffMs(attempts: number) {
  return Math.min(ONLINE_RESULT_MAX_BACKOFF_MS, 5_000 * 2 ** Math.min(attempts, 20));
}

export type BracketInput = {
  tournamentId: number;
  roomCode: string;
  winnerId: number;
  winnerName: string;
  loserId: number;
  obligation: OnlineResultObligation;
  /** W.O. de confronto (ausência): decide a série inteira. Abandono dentro de uma partida decide só a partida. */
  seriesWalkover?: boolean;
};

/**
 * Aplica o resultado à chave dentro da transação recebida. `inconsistent` não pode
 * gravar nada. `after` roda depois do commit (avisos e certificado).
 */
export type BracketApplier = (tx: ResultTx, input: BracketInput) => Promise<
  | { kind: "applied" | "already_applied"; after?: () => Promise<void> | void }
  | { kind: "inconsistent"; reason: string }
>;

export type SettleOutcome =
  | { status: "none" }
  | { status: "done"; obligation: OnlineResultObligation; blocked?: Array<{ userId: number; blockedUntil: Date }> }
  | { status: "inconsistent"; reason: string };

type GameRow = typeof activeOnlineGames.$inferSelect;

async function lockGame(tx: ResultTx, roomCode: string) {
  const [row] = await tx.select().from(activeOnlineGames)
    .where(eq(activeOnlineGames.roomCode, roomCode))
    .for("update");
  return row as GameRow | undefined;
}

/** Grava a obrigação atualizada. A versão sobe: um estado antigo em memória não sobrescreve o fim. */
async function writeObligation(tx: ResultTx, row: GameRow, state: Record<string, unknown>, obligation: OnlineResultObligation) {
  const result = await tx.update(activeOnlineGames)
    .set({ stateJson: JSON.stringify({ ...state, [ONLINE_RESULT_KEY]: obligation }), version: row.version + 1 })
    .where(and(eq(activeOnlineGames.roomCode, row.roomCode), eq(activeOnlineGames.version, row.version)));
  if (result[0].affectedRows !== 1) throw new Error(`obrigação da sala ${row.roomCode} mudou durante a transação`);
}

/**
 * Cumpre a obrigação da partida, do ponto em que estiver. Pode ser chamada quantas vezes
 * for preciso, por qualquer instância. Lança se o banco falhar (a obrigação continua
 * pendente). Devolve `inconsistent` sem lançar quando a chave não permite aplicar: nada
 * é gravado, a obrigação continua pendente e nenhum sucesso é anunciado.
 */
export async function settleOnlineResult(database: ResultDb, roomCode: string, applyBracket: BracketApplier): Promise<SettleOutcome> {
  // Passo 1: partida gravada e sala encerrada.
  let blockedNow: Array<{ userId: number; blockedUntil: Date }> = [];
  const first = await database.transaction(async tx => {
    const row = await lockGame(tx, roomCode);
    if (!row || row.status !== "finished") return null;
    const parsed = readOnlineResult(row.stateJson);
    if (!parsed) return null;
    const { state, obligation } = parsed;
    if (!obligation.pending) return { row, obligation, done: true };
    const needsMatch = obligation.kind === "1v1" && obligation.matchId === null;
    if (!needsMatch && obligation.roomFinished) return { row, obligation, done: false };
    if (needsMatch) {
      if (obligation.tournamentId === null) {
        // Sala restaurada do snapshot não sabe o torneio: a sala gravada sabe.
        const [stored] = await tx.select({ tournamentId: onlineRooms.tournamentId }).from(onlineRooms)
          .where(eq(onlineRooms.code, roomCode)).limit(1);
        obligation.tournamentId = stored?.tournamentId ?? null;
      }
      const winnerId = obligation.winner === "p1" ? row.player1Id : row.player2Id;
      if (obligation.kind === "1v1") await lockPairUsers(tx, [row.player1Id, row.player2Id]);
      const [inserted] = await tx.insert(onlineMatches).values({
        roomCode,
        player1Id: row.player1Id,
        player1Name: row.player1Name,
        player2Id: row.player2Id,
        player2Name: row.player2Name,
        winnerId,
        scoreP1: obligation.scoreP1 ?? 0,
        scoreP2: obligation.scoreP2 ?? 0,
        mode: obligation.mode,
        durationSeconds: obligation.durationSeconds,
        tournamentId: obligation.tournamentId,
        isWalkover: obligation.isWalkover,
      });
      obligation.matchId = inserted.insertId;
      // Duas partidas 1x1 seguidas de 18-0 entre os mesmos jogadores: bloqueio de 48 h, na mesma transação.
      blockedNow = await applyAutoBlockForMatch(tx, {
        id: inserted.insertId, player1Id: row.player1Id, player2Id: row.player2Id,
        scoreP1: obligation.scoreP1 ?? 0, scoreP2: obligation.scoreP2 ?? 0,
        mode: obligation.mode, isWalkover: obligation.isWalkover,
      });
    }
    await tx.update(onlineRooms).set({ status: "finished" }).where(eq(onlineRooms.code, roomCode));
    obligation.roomFinished = true;
    obligation.bracket = obligation.kind === "1v1" && obligation.tournamentId ? "pending" : "none";
    obligation.pending = obligation.bracket === "pending";
    if (!obligation.pending) obligation.lastError = null;
    await writeObligation(tx, row, state, obligation);
    return { row, obligation, done: !obligation.pending };
  });
  if (!first) return { status: "none" };
  if (first.done) return { status: "done", obligation: first.obligation, blocked: blockedNow };

  // Passo 2: chave do torneio.
  let after: (() => Promise<void> | void) | undefined;
  const second = await database.transaction(async tx => {
    const row = await lockGame(tx, roomCode);
    if (!row || row.status !== "finished") return { kind: "none" as const };
    const parsed = readOnlineResult(row.stateJson);
    if (!parsed) return { kind: "none" as const };
    const { state, obligation } = parsed;
    if (!obligation.pending || obligation.bracket !== "pending" || !obligation.tournamentId) {
      return { kind: "settled" as const, obligation };
    }
    const winnerIsP1 = obligation.winner === "p1";
    const applied = await applyBracket(tx, {
      tournamentId: obligation.tournamentId,
      roomCode,
      winnerId: winnerIsP1 ? row.player1Id : row.player2Id,
      winnerName: winnerIsP1 ? row.player1Name : row.player2Name,
      loserId: winnerIsP1 ? row.player2Id : row.player1Id,
      obligation,
    });
    if (applied.kind === "inconsistent") return applied;
    obligation.bracket = "applied";
    obligation.pending = false;
    obligation.lastError = null;
    await writeObligation(tx, row, state, obligation);
    if (applied.kind === "applied") after = applied.after;
    return { kind: "settled" as const, obligation };
  });
  if (second.kind === "none") return { status: "none" };
  if (second.kind === "inconsistent") {
    await noteFailure(database, roomCode, `chave inconsistente: ${second.reason}`);
    return { status: "inconsistent", reason: second.reason };
  }
  if (after) {
    try { await after(); } catch (error) { console.error(`[OnlineResult] sala ${roomCode}: aviso depois da chave falhou:`, error); }
  }
  return { status: "done", obligation: second.obligation, blocked: blockedNow };
}

/** Anota a falha na obrigação (tentativas, próxima tentativa e motivo). */
export async function noteFailure(database: ResultDb, roomCode: string, reason: string, now = Date.now()) {
  try {
    await database.transaction(async tx => {
      const row = await lockGame(tx, roomCode);
      const parsed = row && readOnlineResult(row.stateJson);
      if (!row || !parsed || !parsed.obligation.pending) return;
      const { state, obligation } = parsed;
      obligation.attempts += 1;
      obligation.nextAttemptAt = now + backoffMs(obligation.attempts);
      obligation.lastError = reason.slice(0, 300);
      await writeObligation(tx, row, state, obligation);
      console.error(`[OnlineResult] sala ${roomCode}: resultado ainda pendente (tentativa ${obligation.attempts}; próxima em ${Math.round(backoffMs(obligation.attempts) / 1000)} s): ${obligation.lastError}`);
    });
  } catch (error) {
    console.error(`[OnlineResult] sala ${roomCode}: não foi possível anotar a falha (${reason}):`, error);
  }
}

/**
 * Procura obrigações pendentes de qualquer instância e tenta cumpri-las. Devolve quantas
 * foram concluídas. Uma falha numa sala não impede as outras.
 */
export async function sweepOnlineResults(
  database: ResultDb,
  applyBracket: BracketApplier,
  options: { now?: number; graceMs?: number; limit?: number } = {},
) {
  const now = options.now ?? Date.now();
  const graceMs = options.graceMs ?? ONLINE_RESULT_GRACE_MS;
  // O JSON só é lido quando é válido; linhas antigas, sem obrigação, ficam de fora.
  const json = sql`CASE WHEN JSON_VALID(${activeOnlineGames.stateJson}) THEN ${activeOnlineGames.stateJson} END`;
  const nextAttemptAt = sql`CAST(COALESCE(JSON_EXTRACT(${json}, '$.onlineResult.nextAttemptAt'), 0) AS UNSIGNED)`;
  // A espera de cada obrigação é filtrada aqui, antes do LIMIT: obrigações esperando a
  // próxima tentativa não ocupam o lote. Ordem fixa: a que está pronta há mais tempo
  // primeiro, e o id desempata.
  const rows = await database.select({ roomCode: activeOnlineGames.roomCode, stateJson: activeOnlineGames.stateJson })
    .from(activeOnlineGames)
    .where(and(
      eq(activeOnlineGames.status, "finished"),
      lt(activeOnlineGames.updatedAt, new Date(now - graceMs)),
      sql`JSON_UNQUOTE(JSON_EXTRACT(${json}, '$.onlineResult.pending')) = 'true'`,
      sql`${nextAttemptAt} <= ${now}`,
    ))
    .orderBy(nextAttemptAt, asc(activeOnlineGames.id))
    .limit(options.limit ?? 50);
  let settled = 0;
  for (const row of rows) {
    const obligation = readOnlineResult(row.stateJson)?.obligation;
    if (!obligation?.pending || obligation.nextAttemptAt > now) continue;
    try {
      const outcome = await settleOnlineResult(database, row.roomCode, applyBracket);
      if (outcome.status === "done") {
        settled += 1;
        console.log(`[OnlineResult] sala ${row.roomCode}: resultado concluído pela varredura.`);
      } else if (outcome.status === "inconsistent") {
        console.error(`[OnlineResult] sala ${row.roomCode}: chave inconsistente, resultado segue pendente: ${outcome.reason}`);
      }
    } catch (error) {
      await noteFailure(database, row.roomCode, error instanceof Error ? error.message : String(error));
    }
  }
  return { found: rows.length, settled };
}
