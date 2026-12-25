/**
 * Bloqueio de jogo online.
 *
 * Regra automática (Will, 19/12): duas partidas 1x1 SEGUIDAS de 18-0 entre os mesmos dois
 * jogadores bloqueiam os dois por 48 horas, com aviso. "Seguidas" = as duas últimas partidas
 * gravadas entre essa dupla (qualquer outra partida de cada um com terceiros não interrompe).
 * Não contam: W.O. (desconexão) e partidas que não sejam 1x1. Torneio (na melhor de 3 a dupla se
 * repete por força da chave, e quem comparece contra um ausente vence as duas por 18-0; em 25/12/2026
 * isso deixou o vencedor de fora da semifinal):
 * - as partidas de torneio oficial (criado por administrador) não disparam nem entram na sequência;
 * - nos outros torneios, duas partidas do MESMO torneio não formam par, mas cada uma segue contando
 *   com as de fora dele (senão bastaria criar torneios de dois jogadores para fugir da regra).
 * Uma partida que já serviu de
 * gatilho de um bloqueio automático não conta de novo: depois do bloqueio, são necessárias
 * duas partidas 18-0 NOVAS para bloquear outra vez.
 *
 * Bloqueio manual (painel de administração): sem prazo, até alguém desbloquear.
 * Desbloquear (automático ou manual) grava `liftedAt`; a linha fica como histórico.
 * O bloqueio vale para criar sala, entrar em sala, achar partida e entrar em campeonato.
 */
import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { MySql2Database } from "drizzle-orm/mysql2";
import { onlineBlocks, onlineMatches, onlineTournaments, users } from "../drizzle/schema";

type Executor = Pick<MySql2Database<any>, "select" | "insert" | "update">;

/** Leitura com trava (`FOR UPDATE`): vê o que já foi gravado por outra transação, mesmo com o retrato antigo da transação. */
const LOCK = "update" as const;

export const AUTO_BLOCK_MS = 48 * 60 * 60 * 1000;
export const AUTO_BLOCK_SCORE = 18;
export const AUTO_BLOCK_REASON = "Duas partidas seguidas de 18-0 contra o mesmo adversário";

export type ActiveBlock = {
  id: number;
  userId: number;
  kind: "auto" | "manual";
  reason: string;
  blockedUntil: Date | null;
};

function isActive(row: { blockedUntil: Date | null; liftedAt: Date | null }, now: number) {
  if (row.liftedAt) return false;
  return row.blockedUntil === null || new Date(row.blockedUntil).getTime() > now;
}

/** O bloqueio em vigor do jogador (o que termina mais tarde; sem prazo vence qualquer prazo), ou null. */
export async function getActiveBlock(database: Executor, userId: number, now = Date.now(), locked = false): Promise<ActiveBlock | null> {
  const query = database.select().from(onlineBlocks)
    .where(and(eq(onlineBlocks.userId, userId), isNull(onlineBlocks.liftedAt)));
  // locked: leitura travada (a mais recente gravada), para decidir dentro de uma transação que já trava a conta.
  const rows = locked ? await query.for(LOCK) : await query;
  const active = rows.filter(row => isActive(row, now));
  if (active.length === 0) return null;
  active.sort((a, b) => {
    const ta = a.blockedUntil === null ? Infinity : new Date(a.blockedUntil).getTime();
    const tb = b.blockedUntil === null ? Infinity : new Date(b.blockedUntil).getTime();
    return tb - ta;
  });
  const top = active[0];
  return { id: top.id, userId: top.userId, kind: top.kind, reason: top.reason, blockedUntil: top.blockedUntil ? new Date(top.blockedUntil) : null };
}

/** Mapa userId -> bloqueio em vigor, para o painel. */
export async function getActiveBlocks(database: Executor, userIds: number[], now = Date.now()): Promise<Map<number, ActiveBlock>> {
  const result = new Map<number, ActiveBlock>();
  if (userIds.length === 0) return result;
  const rows = await database.select().from(onlineBlocks)
    .where(and(inArray(onlineBlocks.userId, userIds), isNull(onlineBlocks.liftedAt)));
  for (const row of rows) {
    if (!isActive(row, now)) continue;
    const current = result.get(row.userId);
    const until = row.blockedUntil ? new Date(row.blockedUntil) : null;
    const currentEnd = current ? (current.blockedUntil === null ? Infinity : current.blockedUntil.getTime()) : -1;
    const end = until === null ? Infinity : until.getTime();
    if (end > currentEnd) result.set(row.userId, { id: row.id, userId: row.userId, kind: row.kind, reason: row.reason, blockedUntil: until });
  }
  return result;
}

/** Data e hora de Brasília (UTC-03:00 fixo, o mesmo contrato do painel de jogadores). */
export function formatBlockEnd(until: Date | null): string {
  if (until === null) return "até um administrador desbloquear";
  const t = new Date(until.getTime() - 3 * 3600000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `até ${pad(t.getUTCDate())}/${pad(t.getUTCMonth() + 1)} às ${pad(t.getUTCHours())}:${pad(t.getUTCMinutes())} (horário de Brasília)`;
}

/**
 * Duas salas da mesma dupla resolvidas ao mesmo tempo (ex.: duas instâncias) passam uma de cada vez: trava as
 * duas contas em ordem de id. Tem de rodar ANTES de gravar a partida (a chave estrangeira da partida já pega
 * trava compartilhada nas contas; pedir a trava exclusiva depois disso gera impasse entre as duas transações).
 */
export async function lockPairUsers(tx: Executor, userIds: number[]) {
  await tx.select({ id: users.id }).from(users).where(inArray(users.id, userIds)).orderBy(users.id).for(LOCK);
}

export function blockMessage(block: Pick<ActiveBlock, "kind" | "reason" | "blockedUntil">): string {
  const why = block.kind === "auto"
    ? "porque as suas duas últimas partidas contra o mesmo adversário terminaram 18-0"
    : "por decisão da administração";
  return `Você está bloqueado de jogar online ${why}, ${formatBlockEnd(block.blockedUntil)}.`;
}

/**
 * Chamada na MESMA transação que grava a partida. Se esta partida e a anterior da dupla
 * foram 18-0 (1x1, sem W.O.), bloqueia os dois por 48 h. Devolve os jogadores bloqueados agora.
 */
export async function applyAutoBlockForMatch(
  tx: Executor,
  match: { id: number; player1Id: number; player2Id: number; scoreP1: number; scoreP2: number; mode: string; isWalkover: boolean },
  now = Date.now(),
): Promise<Array<{ userId: number; blockedUntil: Date }>> {
  if (!isBlowout(match)) return [];
  const pair = and(
    or(
      and(eq(onlineMatches.player1Id, match.player1Id), eq(onlineMatches.player2Id, match.player2Id)),
      and(eq(onlineMatches.player1Id, match.player2Id), eq(onlineMatches.player2Id, match.player1Id)),
    ),
    eq(onlineMatches.mode, "1v1"),
    // Subconsulta, e não junção: a leitura travada não prende a linha do torneio nem a conta do organizador.
    sql`NOT EXISTS (SELECT 1 FROM ${onlineTournaments} JOIN ${users} ON ${users.id} = ${onlineTournaments.creatorId} WHERE ${onlineTournaments.id} = ${onlineMatches.tournamentId} AND ${users.role} = 'admin')`,
  );
  // As contas já devem estar travadas por lockPairUsers (antes de gravar a partida); aqui a releitura é travada.
  const recent = await tx.select().from(onlineMatches).where(pair).orderBy(desc(onlineMatches.id)).limit(2).for(LOCK);
  if (recent.length < 2 || recent[0].id !== match.id) return [];
  const previous = recent[1];
  if (!isBlowout(previous)) return [];
  if (previous.tournamentId !== null && previous.tournamentId === recent[0].tournamentId) return [];

  // A partida anterior já ter servido de gatilho de um bloqueio automático não conta de novo.
  const used = await tx.select({ triggerMatchId: onlineBlocks.triggerMatchId }).from(onlineBlocks)
    .where(and(eq(onlineBlocks.kind, "auto"), inArray(onlineBlocks.userId, [match.player1Id, match.player2Id]))).for(LOCK);
  const lastTrigger = used.reduce((max, row) => Math.max(max, row.triggerMatchId ?? 0), 0);
  if (previous.id <= lastTrigger) return [];

  const until = new Date(now + AUTO_BLOCK_MS);
  const blocked: Array<{ userId: number; blockedUntil: Date }> = [];
  for (const userId of [match.player1Id, match.player2Id]) {
    const current = await getActiveBlock(tx, userId, now, true);
    if (current && (current.blockedUntil === null || current.blockedUntil.getTime() >= until.getTime())) continue;
    await tx.insert(onlineBlocks).values({
      userId, kind: "auto", reason: AUTO_BLOCK_REASON, blockedUntil: until, triggerMatchId: match.id,
    });
    blocked.push({ userId, blockedUntil: until });
  }
  return blocked;
}

function isBlowout(m: { scoreP1: number; scoreP2: number; mode: string; isWalkover: boolean }) {
  if (m.isWalkover || m.mode !== "1v1") return false;
  return (m.scoreP1 === AUTO_BLOCK_SCORE && m.scoreP2 === 0) || (m.scoreP2 === AUTO_BLOCK_SCORE && m.scoreP1 === 0);
}

/**
 * As operações do painel travam a conta do jogador (a mesma trava da gravação da partida) e leem os bloqueios com
 * leitura travada: manual, desbloqueio e bloqueio automático do mesmo jogador passam uma de cada vez.
 */
type TxRunner = { transaction: <T>(fn: (tx: any) => Promise<T>) => Promise<T> };

/** Bloqueio manual do painel: sem prazo. Já bloqueado sem prazo = não duplica. */
export async function blockUserManually(database: TxRunner, userId: number, adminId: number, reason?: string) {
  return database.transaction(async (tx: Executor) => {
    await lockPairUsers(tx, [userId]);
    const current = await getActiveBlock(tx, userId, Date.now(), true);
    if (current && current.blockedUntil === null) return { alreadyBlocked: true as const };
    await tx.insert(onlineBlocks).values({
      userId, kind: "manual", reason: (reason?.trim() || "Bloqueio manual da administração").slice(0, 255),
      blockedUntil: null, createdBy: adminId,
    });
    return { alreadyBlocked: false as const };
  });
}

/** Desbloqueia o jogador (automático ou manual). Devolve quantos bloqueios foram encerrados. */
export async function unblockUser(database: TxRunner, userId: number, adminId: number): Promise<number> {
  return database.transaction(async (tx: Executor) => {
    await lockPairUsers(tx, [userId]);
    const rows = await tx.select().from(onlineBlocks)
      .where(and(eq(onlineBlocks.userId, userId), isNull(onlineBlocks.liftedAt))).for(LOCK);
    const ids = rows.filter(row => isActive(row, Date.now())).map(row => row.id);
    if (ids.length === 0) return 0;
    await tx.update(onlineBlocks).set({ liftedAt: new Date(), liftedBy: adminId }).where(inArray(onlineBlocks.id, ids));
    return ids.length;
  });
}
