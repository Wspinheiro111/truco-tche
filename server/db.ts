import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, asc, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, lte, or, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/mysql2";
import { InsertUser, users, matches, InsertMatch, passwordResetTokens, emailVerificationTokens, onlineMatches, onlineRooms, onlineTournaments, onlineTournamentPlayers, sponsors, InsertSponsor, sponsorEvents, pilasBalance, pilasTransactions, pilasPackages, pixPayments, InsertPilasTransaction, userPurchases, activeOnlineGames, InsertActiveOnlineGame, pushSubscriptions, tournamentPushDeliveries, scheduledJobs, userNotifications, inPersonTables, inPersonTablePlayers, activeOnlineGamePlayers, friendships, friendGameInvites, whatsappOffers, roomChatMessages, passwordResetJobs, rulesTestExecutions, tournaments, birthdayProfiles, muralNotices, InsertMuralNotice, MuralNotice } from "../drizzle/schema";
import { ENV } from './_core/env';
import { championCertificateLink } from './_core/storageProxy';
import { brToday } from './sponsorRules';
import { resolveDatabaseConnection } from './dbSsl';
import { codigoSeguroDoErro } from './erroSeguro';
import { getActiveBlocks } from './onlineBlocks';

import mysql from 'mysql2/promise';

// @ts-ignore - Pool type mismatch between mysql2 versions
let _db: ReturnType<typeof drizzle> | null = null;
let _pool: mysql.Pool | null = null;

/**
 * Modo de registro de erros sem dados sensíveis. Desligado por padrão: o jogo e o painel de administrador registram
 * os erros como sempre. O comando de limpeza das contas de teste (scripts/limpar-contas-teste.ts) liga o modo
 * antes de qualquer coisa; ligado, os registros de erro do pool e de `deleteUserById` trazem só o código do erro
 * (ER_..., ECONNREFUSED...), nunca a mensagem, a consulta, os valores nem o objeto do erro.
 */
let _logsDeErroSanitizados = false;
export function sanitizarLogsDeErro(ligado: boolean = true): void {
  _logsDeErroSanitizados = ligado;
}
function erroParaLog(error: unknown, normal: unknown = error): unknown {
  return _logsDeErroSanitizados ? `(código ${codigoSeguroDoErro(error)})` : normal;
}

// Cria um pool MySQL com keepAlive e reconexão automática.
// O pool substitui a conexão única anterior que morria após ECONNRESET
// (MySQL encerra conexões ociosas no Manus após ~8h de inatividade).
function createPool(): mysql.Pool {
  const url = process.env.DATABASE_URL!;
  // Parseia a URL para extrair os parâmetros (mysql://user:pass@host:port/db)
  const parsed = new URL(url);
  const conn = resolveDatabaseConnection(parsed);
  const pool = mysql.createPool({
    host: parsed.hostname,
    port: parsed.port ? parseInt(parsed.port) : 3306,
    user: conn.user,
    password: conn.password,
    database: parsed.pathname.replace(/^\//, ''),
    // Pool de conexões — evita sobrecarga e permite reuso
    waitForConnections: true,
    connectionLimit: 10,
    maxIdle: 5,
    idleTimeout: 60000,      // descarta conexões ociosas após 60s
    // keepAlive previne ECONNRESET em conexões idle
    enableKeepAlive: true,
    keepAliveInitialDelay: 10000,
    // Reconecta automaticamente em caso de queda
    multipleStatements: false,
    // SSL obrigatório para TiDB Cloud. DATABASE_SSL=off só para MySQL em loopback (VPS); ver dbSsl.ts.
    ssl: conn.ssl,
  });

  // Testa a conexão ao criar e loga o resultado
  pool.getConnection()
    .then(conn => { conn.release(); console.log('[Database] Pool conectado com sucesso'); })
    .catch(err => console.warn('[Database] Pool criado mas teste de conexão falhou:', erroParaLog(err, err.message)));

  return pool;
}

// Lazily create the drizzle instance so local tooling can run without a DB.
export async function getDb() {
  // Unit tests use isolated in-memory expectations and must not create fixture
  // rows in the managed application database.
  if (process.env.VITEST || process.env.NODE_ENV === "test") return null;
  if (!process.env.DATABASE_URL) return null;

  // Se o pool existe e passou no health check, retorna
  if (_db && _pool) return _db;

  // Cria novo pool e instância drizzle
  try {
    _pool = createPool();
    _db = drizzle(_pool as any);
    return _db;
  } catch (error) {
    console.warn("[Database] Falha ao criar pool:", erroParaLog(error));
    _pool = null;
    _db = null;
    return null;
  }
}

export type ChampionTournamentHistory = {
  id: number;
  name: string;
  prize: string | null;
  completedAt: Date | null;
  certificateUrl: string;
};

/** Retorna somente títulos cujo campeão confirmado é o usuário informado. */
export async function getChampionTournamentHistory(userId: number): Promise<ChampionTournamentHistory[]> {
  const database = await getDb();
  if (!database) return [];
  const tournaments = await database.select().from(onlineTournaments);
  return tournaments.flatMap(tournament => {
    // P1-036-01: o endereço vem da chave e é o da rota protegida, nunca o endereço direto gravado.
    const certificateUrl = championCertificateLink(tournament.championCertificateKey);
    if (tournament.status !== "completed" || !certificateUrl || !tournament.bracketData) return [];
    try {
      const bracket = JSON.parse(tournament.bracketData) as { rounds?: Array<Array<{ winnerId?: number | null }>> };
      const winnerId = bracket.rounds?.at(-1)?.[0]?.winnerId;
      if (winnerId !== userId) return [];
      return [{
        id: tournament.id,
        name: tournament.name,
        prize: tournament.prize,
        completedAt: tournament.completedAt,
        certificateUrl,
      }];
    } catch {
      return [];
    }
  }).sort((a, b) => (b.completedAt?.getTime() ?? 0) - (a.completedAt?.getTime() ?? 0));
}

async function getRawPool() {
  await getDb();
  if (!_pool) throw new Error("Database not available");
  return _pool;
}

/**
 * Marca o último acesso de uma sessão já conferida (P1-17-02). Só atualiza, nunca insere:
 * a linha é procurada pelo id e precisa ainda ter a mesma identidade (openId) e a mesma
 * versão de sessão que foram conferidas. Devolve false se a conta mudou no meio (vínculo,
 * desvínculo, nova senha ou "sair de todos"): a sessão não vale mais.
 */
export async function touchSessionUser(userId: number, openId: string, sessionVersion: number, at: Date): Promise<boolean> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const same = and(eq(users.id, userId), eq(users.openId, openId), eq(users.sessionVersion, sessionVersion));
  const [result] = await db.update(users).set({ lastSignedIn: at }).where(same);
  if (result.affectedRows > 0) return true;
  // Sem linha alterada: ou a conta mudou, ou o horário gravado já era este. Confere qual.
  const [still] = await db.select({ id: users.id }).from(users).where(same).limit(1);
  return Boolean(still);
}

export async function upsertUser(user: InsertUser): Promise<void> {
  if (!user.openId) {
    throw new Error("User openId is required for upsert");
  }

  const db = await getDb();
  if (!db) {
    console.warn("[Database] Cannot upsert user: database not available");
    return;
  }

  try {
    const values: InsertUser = {
      openId: user.openId,
    };
    const updateSet: Record<string, unknown> = {};

    const textFields = ["name", "email", "loginMethod"] as const;
    type TextField = (typeof textFields)[number];

    const assignNullable = (field: TextField) => {
      const value = user[field];
      if (value === undefined) return;
      const normalized = value ?? null;
      values[field] = normalized;
      updateSet[field] = normalized;
    };

    textFields.forEach(assignNullable);

    if (user.lastSignedIn !== undefined) {
      values.lastSignedIn = user.lastSignedIn;
      updateSet.lastSignedIn = user.lastSignedIn;
    }
    if (user.role !== undefined) {
      values.role = user.role;
      updateSet.role = user.role;
    } else if (user.openId === ENV.ownerOpenId) {
      values.role = 'admin';
      updateSet.role = 'admin';
    }

    // Don't set lastSignedIn on creation — it will be set on actual login

    if (Object.keys(updateSet).length === 0) {
      updateSet.lastSignedIn = new Date();
    }

    await db.insert(users).values(values).onDuplicateKeyUpdate({
      set: updateSet,
    });
  } catch (error) {
    console.error("[Database] Failed to upsert user:", error);
    throw error;
  }
}

export async function getUserByOpenId(openId: string) {
  const db = await getDb();
  if (!db) {
    console.warn("[Database] Cannot get user: database not available");
    return undefined;
  }

  const result = await db.select().from(users).where(eq(users.openId, openId)).limit(1);

  return result.length > 0 ? result[0] : undefined;
}

// ─── Conta local (e-mail e senha) ───────────────────────────────────────

/**
 * Sugestão 9: Normaliza o nome da cidade (trim + title case) para garantir
 * consistência nas buscas do ranking.
 */
export function normalizeCityName(city: string): string {
  // Use locale-aware case conversion to handle accented characters (ã, é, etc.)
  return city
    .trim()
    .toLocaleLowerCase('pt-BR')
    .replace(/(?:^|\s)\S/g, (c) => c.toLocaleUpperCase('pt-BR'));
}

/**
 * A conta dona do e-mail. Um e-mail identifica no máximo uma conta: sem conta, ou com
 * mais de uma (duplicidade antiga, de antes da trava por e-mail), devolve undefined.
 * Assim login, recuperação de senha e vínculo nunca escolhem uma das contas ao acaso.
 */
export async function getUserByEmail(email: string) {
  const db = await getDb();
  if (!db) return undefined;
  const result = await db.select().from(users).where(eq(users.email, email.toLowerCase())).limit(2);
  if (result.length > 1) {
    console.warn(`[Auth] E-mail em mais de uma conta (ids ${result.map(row => row.id).join(', ')}): nada é feito por e-mail até o suporte resolver.`);
    return undefined;
  }
  return result[0];
}

export async function getUserById(id: number) {
  const db = await getDb();
  if (!db) return undefined;
  const result = await db.select().from(users).where(eq(users.id, id)).limit(1);
  return result.length > 0 ? result[0] : undefined;
}

// ─── Assinaturas Web Push ─────────────────────────────────────────────────────

export type PushSubscriptionInput = {
  endpoint: string;
  p256dh: string;
  auth: string;
  userAgent?: string | null;
};

/** Mantém o endpoint fora de índices e logs; somente seu SHA-256 o identifica. */
export function hashPushEndpoint(endpoint: string): string {
  return createHash("sha256").update(endpoint).digest("hex");
}

export async function upsertPushSubscription(userId: number, input: PushSubscriptionInput) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const endpointHash = hashPushEndpoint(input.endpoint);
  await db.insert(pushSubscriptions).values({
    userId,
    endpoint: input.endpoint,
    endpointHash,
    p256dh: input.p256dh,
    auth: input.auth,
    userAgent: input.userAgent ?? null,
  }).onDuplicateKeyUpdate({
    set: {
      userId,
      endpoint: input.endpoint,
      p256dh: input.p256dh,
      auth: input.auth,
      userAgent: input.userAgent ?? null,
      updatedAt: new Date(),
    },
  });
  const [subscription] = await db.select().from(pushSubscriptions)
    .where(eq(pushSubscriptions.endpointHash, endpointHash))
    .limit(1);
  return subscription;
}

export async function removePushSubscription(userId: number, endpoint: string): Promise<boolean> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const [result] = await db.delete(pushSubscriptions)
    .where(and(
      eq(pushSubscriptions.userId, userId),
      eq(pushSubscriptions.endpointHash, hashPushEndpoint(endpoint)),
    ));
  return result.affectedRows > 0;
}

export async function listPushSubscriptionsForUser(userId: number) {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(pushSubscriptions)
    .where(eq(pushSubscriptions.userId, userId));
}

export type TournamentPushTarget = {
  tournamentId: number;
  tournamentName: string;
  scheduledStartAt: Date;
  userId: number;
  subscriptionId: number;
  endpoint: string;
  p256dh: string;
  auth: string;
};

/** Busca somente inscrições com dispositivo autorizado em uma janela curta de lembretes. */
export async function listTournamentPushTargets(now: Date, minutesForward = 70): Promise<TournamentPushTarget[]> {
  const db = await getDb();
  if (!db) return [];
  const lowerBound = new Date(now.getTime() - 10 * 60 * 1000);
  const upperBound = new Date(now.getTime() + minutesForward * 60 * 1000);
  return db.select({
    tournamentId: onlineTournaments.id,
    tournamentName: onlineTournaments.name,
    scheduledStartAt: onlineTournaments.scheduledStartAt,
    userId: onlineTournamentPlayers.userId,
    subscriptionId: pushSubscriptions.id,
    endpoint: pushSubscriptions.endpoint,
    p256dh: pushSubscriptions.p256dh,
    auth: pushSubscriptions.auth,
  }).from(onlineTournaments)
    .innerJoin(onlineTournamentPlayers, eq(onlineTournamentPlayers.tournamentId, onlineTournaments.id))
    .innerJoin(pushSubscriptions, eq(pushSubscriptions.userId, onlineTournamentPlayers.userId))
    .where(and(
      eq(onlineTournaments.status, "registering"),
      isNotNull(onlineTournaments.scheduledStartAt),
      gt(onlineTournaments.scheduledStartAt, lowerBound),
      lt(onlineTournaments.scheduledStartAt, upperBound),
    ))
    .then(rows => rows.flatMap(row => row.scheduledStartAt ? [{ ...row, scheduledStartAt: row.scheduledStartAt }] : []));
}

/** Reserva uma entrega antes do envio para impedir duplicação entre retries ou instâncias. */
export async function claimTournamentPushDelivery(input: {
  tournamentId: number;
  userId: number;
  subscriptionId: number;
  reminderKind: "one_hour" | "fifteen_minutes";
}): Promise<boolean> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const [result] = await db.insert(tournamentPushDeliveries).values(input)
    .onDuplicateKeyUpdate({ set: { id: sql`${tournamentPushDeliveries.id}` } });
  return result.affectedRows === 1;
}

export async function removePushSubscriptionById(subscriptionId: number): Promise<void> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  await db.delete(pushSubscriptions).where(eq(pushSubscriptions.id, subscriptionId));
}

export async function recordScheduledJob(name: string, taskUid: string, cronExpression: string): Promise<void> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  await db.insert(scheduledJobs).values({ name, taskUid, cronExpression })
    .onDuplicateKeyUpdate({ set: { taskUid, cronExpression, updatedAt: new Date() } });
}

export async function isScheduledJobTask(name: string, taskUid: string): Promise<boolean> {
  const db = await getDb();
  if (!db) return false;
  const [job] = await db.select({ id: scheduledJobs.id }).from(scheduledJobs)
    .where(and(eq(scheduledJobs.name, name), eq(scheduledJobs.taskUid, taskUid)))
    .limit(1);
  return Boolean(job);
}

// ─── Central de notificações ──────────────────────────────────────────────────

export type UserNotificationInput = {
  userId: number;
  kind: "tournament_reminder" | "in_person_table";
  title: string;
  body: string;
  targetUrl?: string | null;
  metadata?: Record<string, unknown>;
};

export async function createUserNotification(input: UserNotificationInput): Promise<void> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  await db.insert(userNotifications).values({
    userId: input.userId,
    kind: input.kind,
    title: input.title,
    body: input.body,
    targetUrl: input.targetUrl ?? null,
    metadataJson: input.metadata ? JSON.stringify(input.metadata) : null,
  });
}

export async function listUserNotifications(userId: number, limit = 50) {
  const db = await getDb();
  if (!db) return [];
  const safeLimit = Math.min(Math.max(Math.floor(limit), 1), 100);
  return db.select().from(userNotifications)
    .where(eq(userNotifications.userId, userId))
    .orderBy(desc(userNotifications.createdAt), desc(userNotifications.id))
    .limit(safeLimit);
}

export async function markUserNotificationRead(userId: number, notificationId: number): Promise<boolean> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const [result] = await db.update(userNotifications)
    .set({ readAt: new Date() })
    .where(and(eq(userNotifications.id, notificationId), eq(userNotifications.userId, userId), sql`${userNotifications.readAt} IS NULL`));
  return result.affectedRows === 1;
}

export async function markAllUserNotificationsRead(userId: number): Promise<number> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const [result] = await db.update(userNotifications)
    .set({ readAt: new Date() })
    .where(and(eq(userNotifications.userId, userId), sql`${userNotifications.readAt} IS NULL`));
  return result.affectedRows;
}

// ─── Mesa Presencial ──────────────────────────────────────────────────────────

export function createInPersonInviteToken(): string {
  return randomBytes(24).toString("base64url");
}

export function hashInPersonInviteToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function isInPersonInviteExpired(expiresAt: Date | string, now = new Date()): boolean {
  return new Date(expiresAt).getTime() <= now.getTime();
}

export type InPersonMode = "1v1" | "2v2" | "3v3";

export function getInPersonModeConfig(mode: InPersonMode) {
  if (mode === "2v2") return { maxPlayers: 4, teamSize: 2 } as const;
  if (mode === "3v3") return { maxPlayers: 6, teamSize: 3 } as const;
  return { maxPlayers: 2, teamSize: 1 } as const;
}

export async function createInPersonTable(input: {
  roomCode: string;
  hostId: number;
  hostName: string;
  inviteToken: string;
  expiresAt: Date;
  mode?: InPersonMode;
}): Promise<{ id: number; maxPlayers: number }> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const mode = input.mode ?? "1v1";
  const { maxPlayers } = getInPersonModeConfig(mode);
  await db.insert(inPersonTables).values({
    roomCode: input.roomCode,
    hostId: input.hostId,
    inviteTokenHash: hashInPersonInviteToken(input.inviteToken),
    expiresAt: input.expiresAt,
    status: "waiting",
    mode,
    maxPlayers,
  });
  const [table] = await db.select({ id: inPersonTables.id }).from(inPersonTables)
    .where(eq(inPersonTables.roomCode, input.roomCode)).limit(1);
  if (!table) throw new Error("In-person table was not persisted");
  await db.insert(inPersonTablePlayers).values({ tableId: table.id, userId: input.hostId, userName: input.hostName, seat: 1, team: "A" });
  return { id: table.id, maxPlayers };
}

/** Confere o convite sem revelá-lo; a reserva da vaga ainda é atômica na sala on-line. */
export async function validateInPersonTableInvite(roomCode: string, inviteToken: string, userId: number): Promise<{ valid: boolean; reason?: string; mode?: InPersonMode; maxPlayers?: number }> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const [table] = await db.select().from(inPersonTables)
    .where(eq(inPersonTables.roomCode, roomCode))
    .limit(1);
  if (!table || table.status !== "waiting") return { valid: false, reason: "Mesa presencial indisponível" };
  if (isInPersonInviteExpired(table.expiresAt)) {
    await db.update(inPersonTables).set({ status: "expired" }).where(eq(inPersonTables.id, table.id));
    return { valid: false, reason: "Convite presencial expirado" };
  }
  if (table.hostId === userId) return { valid: false, reason: "Você já está nesta mesa" };
  if (table.inviteTokenHash !== hashInPersonInviteToken(inviteToken)) return { valid: false, reason: "QR Code inválido" };
  return { valid: true, mode: table.mode as InPersonMode, maxPlayers: table.maxPlayers };
}

export async function confirmInPersonTableGuest(roomCode: string, userId: number): Promise<void> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  await db.update(inPersonTables)
    .set({ guestId: userId, status: "playing", joinedAt: new Date() })
    .where(and(eq(inPersonTables.roomCode, roomCode), eq(inPersonTables.status, "waiting")));
}

export type InPersonTableClaim = {
  valid: boolean;
  reason?: string;
  tableId?: number;
  mode?: InPersonMode;
  maxPlayers?: number;
  seat?: number;
  team?: "A" | "B";
  ready?: boolean;
  participants?: Array<{ userId: number; userName: string; seat: number; team: "A" | "B" }>;
};

/** Reserva uma vaga em ordem de entrada sem deixar duas instâncias ocuparem o mesmo assento. */
export async function claimInPersonTableSeat(input: { roomCode: string; inviteToken: string; userId: number; userName: string }): Promise<InPersonTableClaim> {
  const pool = await getRawPool();
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [tableRows] = await connection.execute<mysql.RowDataPacket[]>("SELECT * FROM `inPersonTables` WHERE `roomCode` = ? FOR UPDATE", [input.roomCode]);
    const table = tableRows[0];
    if (!table || table.status !== "waiting") { await connection.rollback(); return { valid: false, reason: "Mesa presencial indisponível" }; }
    if (isInPersonInviteExpired(table.expiresAt)) {
      await connection.execute("UPDATE `inPersonTables` SET `status` = 'expired' WHERE `id` = ?", [table.id]);
      await connection.commit();
      return { valid: false, reason: "Convite presencial expirado" };
    }
    if (table.inviteTokenHash !== hashInPersonInviteToken(input.inviteToken)) { await connection.rollback(); return { valid: false, reason: "QR Code inválido" }; }
    const [existingRows] = await connection.execute<mysql.RowDataPacket[]>("SELECT `id` FROM `inPersonTablePlayers` WHERE `tableId` = ? AND `userId` = ?", [table.id, input.userId]);
    if (existingRows.length) { await connection.rollback(); return { valid: false, reason: "Você já está nesta mesa" }; }
    const [participantsRows] = await connection.execute<mysql.RowDataPacket[]>("SELECT `userId`, `userName`, `seat`, `team` FROM `inPersonTablePlayers` WHERE `tableId` = ? ORDER BY `seat` ASC FOR UPDATE", [table.id]);
    const maxPlayers = Number(table.maxPlayers);
    if (participantsRows.length >= maxPlayers) { await connection.rollback(); return { valid: false, reason: "Mesa presencial completa" }; }
    const seat = participantsRows.length + 1;
    const team = seat % 2 === 1 ? "A" : "B";
    await connection.execute("INSERT INTO `inPersonTablePlayers` (`tableId`, `userId`, `userName`, `seat`, `team`) VALUES (?, ?, ?, ?, ?)", [table.id, input.userId, input.userName, seat, team]);
    const ready = seat === maxPlayers;
    await connection.execute("UPDATE `inPersonTables` SET `guestId` = COALESCE(`guestId`, ?), `status` = ?, `joinedAt` = COALESCE(`joinedAt`, NOW()) WHERE `id` = ?", [input.userId, ready ? "playing" : "waiting", table.id]);
    const participants = [...participantsRows, { userId: input.userId, userName: input.userName, seat, team }]
      .map(row => ({ userId: Number(row.userId), userName: String(row.userName), seat: Number(row.seat), team: row.team as "A" | "B" }));
    await connection.commit();
    return { valid: true, tableId: Number(table.id), mode: table.mode as InPersonMode, maxPlayers, seat, team, ready, participants };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

export async function listInPersonTablePlayers(roomCode: string) {
  const db = await getDb();
  if (!db) return [];
  return db.select({ userId: inPersonTablePlayers.userId, userName: inPersonTablePlayers.userName, seat: inPersonTablePlayers.seat, team: inPersonTablePlayers.team })
    .from(inPersonTablePlayers)
    .innerJoin(inPersonTables, eq(inPersonTablePlayers.tableId, inPersonTables.id))
    .where(eq(inPersonTables.roomCode, roomCode))
    .orderBy(asc(inPersonTablePlayers.seat));
}

export async function saveActiveOnlineGamePlayers(roomCode: string, players: Array<{ userId: number; userName: string; seat: number; team: "A" | "B" }>): Promise<void> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  // Numa transação só: quem lê os assentos ao mesmo tempo (reconexão, partida ativa do
  // usuário) vê os assentos antigos ou os novos, nunca a sala sem assentos entre o
  // DELETE e o INSERT. Se o INSERT falhar, os assentos antigos ficam.
  // A trava na linha da partida põe em fila duas regravações da mesma sala (duas
  // instâncias ao mesmo tempo): sem ela, uma das duas cairia em deadlock.
  // Salas vizinhas no índice (roomCode, seat) ainda podem se travar no MySQL/MariaDB: o
  // DELETE trava também o intervalo até o próximo registro do índice, e a 1ª gravação de uma
  // sala nova que caia nesse intervalo, enquanto a vizinha é regravada, termina em deadlock.
  // O banco desfaz a transação inteira da sala escolhida (nada fica gravado pela metade e os
  // assentos antigos continuam), então ela é refeita do começo, até SEAT_SAVE_ATTEMPTS vezes.
  // Conflito de escrita do TiDB no modo otimista (9007) é tratado do mesmo jeito.
  for (let attempt = 1; ; attempt++) {
    try {
      await db.transaction(async tx => {
        await tx.select({ roomCode: activeOnlineGames.roomCode }).from(activeOnlineGames).where(eq(activeOnlineGames.roomCode, roomCode)).for("update");
        await tx.delete(activeOnlineGamePlayers).where(eq(activeOnlineGamePlayers.roomCode, roomCode));
        if (players.length) await tx.insert(activeOnlineGamePlayers).values(players.map(player => ({ roomCode, ...player })));
      });
      return;
    } catch (error) {
      if (attempt >= SEAT_SAVE_ATTEMPTS || !isRetryableTransactionError(error)) throw error;
      console.warn(`[Database] assentos da sala ${roomCode}: transação desfeita pelo banco (${transactionErrno(error)}), tentativa ${attempt + 1} de ${SEAT_SAVE_ATTEMPTS}`);
      await new Promise(resolve => setTimeout(resolve, 20 * attempt + Math.floor(Math.random() * 30)));
    }
  }
}

const SEAT_SAVE_ATTEMPTS = 3;
// 1213 = ER_LOCK_DEADLOCK (MySQL, MariaDB e TiDB pessimista); 9007 = conflito de escrita do
// TiDB otimista. Nos dois o banco já desfez a transação inteira. Espera de trava esgotada
// (1205) não entra: no MySQL ela desfaz só o comando, e refazer esperaria de novo.
const RETRYABLE_TRANSACTION_ERRNOS = new Set([1213, 9007]);
function transactionErrno(error: unknown): number | undefined {
  // O drizzle embrulha o erro do mysql2 em `cause`.
  const e = error as any;
  return e?.cause?.errno ?? e?.errno;
}
export function isRetryableTransactionError(error: unknown): boolean {
  const errno = transactionErrno(error);
  return typeof errno === "number" && RETRYABLE_TRANSACTION_ERRNOS.has(errno);
}

export async function listActiveOnlineGamePlayers(roomCode: string) {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(activeOnlineGamePlayers).where(eq(activeOnlineGamePlayers.roomCode, roomCode)).orderBy(asc(activeOnlineGamePlayers.seat));
}

function localOpenIdForEmail(email: string) {
  const normalizedEmail = email.toLowerCase();
  const openId = `local:${normalizedEmail}`;
  return openId.length <= 64 ? openId : `local:sha256:${createHash("sha256").update(normalizedEmail).digest("base64url")}`;
}

/** O e-mail já é de outra conta: nada foi criado nem alterado. */
export class EmailInUseError extends Error {
  constructor() {
    super('E-mail já usado por outra conta');
    this.name = 'EmailInUseError';
  }
}

/**
 * Cria a conta local numa transação com a trava do e-mail: um cadastro e um login
 * externo simultâneos com o mesmo endereço entram um de cada vez, e o segundo recebe
 * EmailInUseError. Devolve a linha criada, lida na mesma transação (a versão das
 * sessões é a da criação, não uma lida depois).
 */
export async function createLocalUser(data: {
  name: string;
  email: string;
  phone?: string;
  state?: string;
  city?: string;
  passwordHash: string;
}) {
  const db = await getDb();
  if (!db) throw new Error('Database not available');
  const email = data.email.toLowerCase();
  const openId = localOpenIdForEmail(email);
  const normalizedCity = data.city ? normalizeCityName(data.city) : null;
  return db.transaction(async tx => {
    await lockEmail(tx, email);
    if (await emailOwnerIds(tx, email)) throw new EmailInUseError();
    const [inserted] = await tx.insert(users).values({
      openId,
      name: data.name,
      email,
      phone: data.phone ?? null,
      state: data.state ?? null,
      city: normalizedCity,
      passwordHash: data.passwordHash,
      loginMethod: 'local',
      // lastSignedIn left null — will be set on first real login
    });
    const [user] = await tx.select().from(users).where(eq(users.id, (inserted as unknown as { insertId: number }).insertId)).limit(1);
    return user;
  });
}

/**
 * Atualiza dados de perfil editáveis pelo jogador (nunca e-mail, senha ou papel). Confere e grava com a linha da conta
 * travada: a edição que já estava em curso quando a conta foi excluída não grava nada (`AccountInactiveError`).
 */
export async function updateUserProfile(userId: number, data: {
  name?: string;
  phone?: string | null;
  state?: string | null;
  city?: string | null;
}) {
  const db = await getDb();
  if (!db) throw new Error('Database not available');
  const set: Partial<InsertUser> = {};
  if (data.name !== undefined) set.name = data.name;
  if (data.phone !== undefined) set.phone = data.phone;
  if (data.state !== undefined) set.state = data.state;
  if (data.city !== undefined) set.city = data.city ? normalizeCityName(data.city) : null;
  if (Object.keys(set).length === 0) return;
  await db.transaction(async tx => {
    const user = await lockUserRow(tx, userId);
    if (!user || user.loginMethod === REMOVED_ACCOUNT_LOGIN_METHOD) throw new AccountInactiveError();
    await tx.update(users).set(set).where(eq(users.id, userId));
  });
}

/** O arquivo da foto nova sumiu antes de ser vinculado (a varredura de órfãs o recolheu): nada foi gravado. */
export class AvatarFileMissingError extends Error {
  constructor() {
    super('A foto enviada não está mais no armazenamento');
    this.name = 'AvatarFileMissingError';
  }
}

/** Id da conta escrito na chave da foto (`avatars/<id>-<16 hex>.jpg`), ou null. */
export function avatarOwnerId(key: string): number | null {
  const match = /^avatars\/(\d+)-[0-9a-f]{16}\.jpg$/.exec(key);
  return match ? Number(match[1]) : null;
}

/**
 * Troca a foto da conta e devolve a chave anterior. A linha da conta fica travada (SELECT ... FOR UPDATE) até o fim:
 * trocas, remoções, a varredura de órfãs e a reconciliação depois de erro, para a mesma conta, entram uma de cada vez,
 * em qualquer instância do servidor (a trava é do banco). Com `fileExists`, a foto nova só é vinculada se o arquivo
 * ainda existe, conferido com a linha travada: a varredura, que apaga com a mesma trava, não pode apagá-la depois.
 */
export async function replaceUserAvatar(
  userId: number,
  newKey: string | null,
  options: { fileExists?: (key: string) => Promise<boolean> } = {},
): Promise<string | null> {
  const db = await getDb();
  if (!db) throw new Error('Database not available');
  return db.transaction(async tx => {
    const [row] = await tx.select({ avatarKey: users.avatarKey, loginMethod: users.loginMethod }).from(users).where(eq(users.id, userId)).limit(1).for('update');
    // Conta desativada durante o envio vale como conta apagada: um pedido que já estava em curso não recoloca foto nela.
    if (!row || row.loginMethod === REMOVED_ACCOUNT_LOGIN_METHOD) throw new Error('Conta inexistente');
    if (newKey && options.fileExists && !(await options.fileExists(newKey))) throw new AvatarFileMissingError();
    await tx.update(users).set({ avatarKey: newKey }).where(eq(users.id, userId));
    return row.avatarKey ?? null;
  });
}

/**
 * Apaga o arquivo de uma foto só se ela não é a foto atual do dono, com a linha do dono travada durante a conferência
 * E a exclusão (a mesma trava de `replaceUserAvatar`). Devolve 'linked' (a foto está vinculada: nada é apagado) ou
 * 'unlinked' (não está; `remove` foi chamado). Uma conta apagada não tem linha para travar e não pode vincular nada.
 */
export async function deleteAvatarIfUnlinked(key: string, remove: (key: string) => Promise<unknown>): Promise<'linked' | 'unlinked'> {
  const ownerId = avatarOwnerId(key);
  if (ownerId === null) throw new Error(`Chave de foto inválida: ${key}`);
  const db = await getDb();
  if (!db) throw new Error('Database not available');
  return db.transaction(async tx => {
    const [row] = await tx.select({ avatarKey: users.avatarKey }).from(users).where(eq(users.id, ownerId)).limit(1).for('update');
    if (row?.avatarKey === key) return 'linked' as const;
    await remove(key);
    return 'unlinked' as const;
  });
}

/** A chave é a foto atual de alguma conta? (a rota pública só entrega fotos vinculadas) */
export async function isAvatarKeyLinked(key: string): Promise<boolean> {
  const db = await getDb();
  if (!db) return false;
  const rows = await db.select({ id: users.id }).from(users).where(eq(users.avatarKey, key)).limit(1);
  return rows.length > 0;
}

/** Todas as chaves de foto hoje vinculadas a contas (para o varredor de fotos órfãs). */
export async function listLinkedAvatarKeys(): Promise<Set<string>> {
  const db = await getDb();
  if (!db) throw new Error('Database not available');
  const rows = await db.select({ avatarKey: users.avatarKey }).from(users).where(isNotNull(users.avatarKey));
  return new Set(rows.map(row => row.avatarKey as string));
}

export async function updateUserLastSignedIn(userId: number) {
  const db = await getDb();
  if (!db) return;
  await db.update(users).set({
    lastSignedIn: new Date(),
    failedLoginAttempts: 0,
    lockedUntil: null,
  }).where(eq(users.id, userId));
}

// ─── Ordem das travas na conta ──────────────────────────────────────────────
//
// Toda transação que mexe na conta e nos seus links (nova senha, confirmação, vínculo
// Google) trava PRIMEIRO a linha do jogador e só depois os links. A mesma ordem em
// todo lugar evita impasse (deadlock) entre pedidos simultâneos da mesma conta.

type LockedUser = Pick<typeof users.$inferSelect, 'id' | 'openId' | 'name' | 'email' | 'emailVerifiedAt' | 'loginMethod' | 'googleLinked' | 'passwordHash' | 'sessionVersion'>;
type AuthTx = Parameters<Parameters<NonNullable<Awaited<ReturnType<typeof getDb>>>['transaction']>[0]>[0];

/** Trava a linha do jogador até o fim da transação e devolve o estado atual dela. */
async function lockUserRow(tx: AuthTx, userId: number): Promise<LockedUser | null> {
  const [row] = await tx.select({
    id: users.id,
    openId: users.openId,
    name: users.name,
    email: users.email,
    emailVerifiedAt: users.emailVerifiedAt,
    loginMethod: users.loginMethod,
    googleLinked: users.googleLinked,
    passwordHash: users.passwordHash,
    sessionVersion: users.sessionVersion,
  }).from(users).where(eq(users.id, userId)).limit(1).for('update');
  return row ?? null;
}

// ─── Um e-mail, uma conta ───────────────────────────────────────────────────
//
// users.email tem só um índice comum (pode haver duplicidade antiga; ver
// scripts/diagnostico-emails-duplicados.sql antes de pensar num índice único). Para não
// criar novas, toda gravação que dá um e-mail a uma conta (cadastro local, conta nova do
// login externo, troca de e-mail informada pelo provedor) trava antes a linha
// `email-lock:<sha256>` da tabela authRateLimits, cuja chave é primária: funciona igual
// no MySQL e no TiDB, entre instâncias, sem migração. Ordem das travas: e-mail, depois
// a linha do jogador.

export function emailLockKey(email: string): string {
  return `email-lock:${createHash('sha256').update(email.toLowerCase()).digest('hex')}`;
}

async function lockEmail(tx: AuthTx, email: string) {
  await tx.execute(sql`INSERT INTO authRateLimits (bucketKey, hits, resetAt)
    VALUES (${emailLockKey(email)}, 0, NOW(3) + INTERVAL 1 DAY)
    ON DUPLICATE KEY UPDATE resetAt = NOW(3) + INTERVAL 1 DAY`);
}

/** Ids das contas (até 2) com este e-mail, fora `exceptId`; null se não há nenhuma. */
async function emailOwnerIds(tx: AuthTx, email: string, exceptId?: number): Promise<number[] | null> {
  const rows = await tx.select({ id: users.id }).from(users).where(eq(users.email, email.toLowerCase())).limit(3);
  const ids = rows.map(row => row.id).filter(id => id !== exceptId).slice(0, 2);
  return ids.length ? ids : null;
}

/** Depois de uma troca de identidade, os links pendentes da conta deixam de valer. */
async function invalidatePendingAccountLinks(tx: AuthTx, userId: number, now: Date) {
  await tx.update(passwordResetTokens).set({ used: true })
    .where(and(eq(passwordResetTokens.userId, userId), eq(passwordResetTokens.used, false)));
  await tx.update(emailVerificationTokens).set({ usedAt: now })
    .where(and(eq(emailVerificationTokens.userId, userId), isNull(emailVerificationTokens.usedAt)));
}

// ─── Login externo (OAuth) ──────────────────────────────────────────────────

/**
 * Marca uma chave de uso único (por exemplo, o nonce de uma ida ao login externo).
 * Devolve true só na primeira vez, em qualquer instância: a linha fica na tabela de
 * limites até vencer e ser podada.
 */
export async function consumeOneTimeKey(key: string, ttlMs: number): Promise<boolean> {
  const db = await getDb();
  if (!db) throw new Error('Database not available');
  const pool = await getRawPool();
  const bucketKey = `once:${createHash('sha256').update(key).digest('hex')}`;
  const [result] = await pool.query(
    'INSERT IGNORE INTO authRateLimits (bucketKey, hits, resetAt) VALUES (?, 1, NOW(3) + INTERVAL ? MICROSECOND)',
    [bucketKey, ttlMs * 1000],
  ) as unknown as [{ affectedRows: number }];
  return result.affectedRows === 1;
}

export type OAuthUserInput = {
  openId: string;
  name: string | null;
  email: string | null;
  loginMethod: string;
  /**
   * Versão das sessões que esta volta do login deixou na conta (o vínculo que ela
   * acabou de fazer). Se a conta estiver em outra versão, outra operação mexeu nela no
   * meio: StaleSessionError, e nenhuma sessão é aberta.
   */
  expectedSessionVersion?: number;
};

/** A conta mudou (outra sessão saiu de todos, trocou a senha...) depois que esta operação começou. */
export class StaleSessionError extends Error {
  constructor() {
    super('A conta mudou durante a operação');
    this.name = 'StaleSessionError';
  }
}

/**
 * Grava (ou cria) o jogador que voltou do login externo, numa transação com a linha
 * travada. Se o e-mail informado pelo provedor for outro, é uma mudança de segurança:
 * a confirmação de e-mail anterior deixa de valer, os links pendentes caem e a versão
 * das sessões sobe. Devolve o id, a versão atual e se o e-mail mudou.
 */
export async function syncOAuthUser(input: OAuthUserInput): Promise<{ id: number; sessionVersion: number; emailChanged: boolean }> {
  const db = await getDb();
  if (!db) throw new Error('Database not available');
  return db.transaction(async tx => {
    const now = new Date();
    // O e-mail informado pelo provedor só vai para esta conta se nenhuma outra o usar.
    if (input.email !== null) await lockEmail(tx, input.email);
    const [found] = await tx.select({ id: users.id }).from(users).where(eq(users.openId, input.openId)).limit(1).for('update');
    if (!found) {
      if (input.expectedSessionVersion !== undefined) throw new StaleSessionError();
      if (input.email !== null && await emailOwnerIds(tx, input.email)) throw new EmailInUseError();
      await tx.insert(users).values({
        openId: input.openId,
        name: input.name,
        email: input.email,
        loginMethod: input.loginMethod,
        lastSignedIn: now,
        ...(input.openId === ENV.ownerOpenId ? { role: 'admin' as const } : {}),
      });
      const [created] = await tx.select({ id: users.id, sessionVersion: users.sessionVersion }).from(users)
        .where(eq(users.openId, input.openId)).limit(1);
      return { id: created.id, sessionVersion: created.sessionVersion ?? 0, emailChanged: false };
    }
    const user = await lockUserRow(tx, found.id);
    if (!user) throw new Error('Conta sumiu durante o login');
    if (input.expectedSessionVersion !== undefined && (user.sessionVersion ?? 0) !== input.expectedSessionVersion) {
      throw new StaleSessionError();
    }
    const emailChanged = input.email !== null && (user.email ?? '').toLowerCase() !== input.email;
    // Outra conta já tem o endereço novo: a troca não acontece e não há login (nenhuma
    // das duas contas é alterada; o suporte resolve).
    if (emailChanged && await emailOwnerIds(tx, input.email!, user.id)) throw new EmailInUseError();
    const sessionVersion = (user.sessionVersion ?? 0) + (emailChanged ? 1 : 0);
    await tx.update(users).set({
      name: input.name,
      loginMethod: input.loginMethod,
      lastSignedIn: now,
      ...(input.openId === ENV.ownerOpenId ? { role: 'admin' as const } : {}),
      ...(emailChanged ? { email: input.email, emailVerifiedAt: null, sessionVersion, updatedAt: now } : {}),
    }).where(eq(users.id, user.id));
    if (emailChanged) await invalidatePendingAccountLinks(tx, user.id, now);
    return { id: user.id, sessionVersion, emailChanged };
  });
}

// ─── Vinculação de Conta Google ─────────────────────────────────────────────

export type GoogleLinkExpectation = {
  /** openId, e-mail e versão de sessão da conta local quando o jogador pediu o vínculo. */
  openId: string;
  email: string;
  sessionVersion: number;
};

export type GoogleLinkResult = 'linked' | 'stale' | 'taken';

/**
 * Liga a conta Google a uma conta local, a pedido do próprio dono logado nela.
 *
 * Tudo é conferido de novo dentro da transação, com a linha do jogador travada: a
 * conta continua local, sem Google, com o mesmo openId, o mesmo e-mail confirmado e a
 * mesma versão de sessão do momento do pedido; e nenhuma outra conta usa esse Google.
 * Qualquer mudança no meio do caminho (senha nova, sair de todos, outro vínculo)
 * devolve 'stale' e nada muda. A senha local continua valendo. A linha `users` é a
 * mesma, então id, Pilas, partidas e histórico ficam. Os links pendentes de nova senha
 * e de confirmação deixam de valer, e a versão das sessões sobe, porque a identidade
 * da conta mudou.
 */
export async function linkGoogleAccount(localUserId: number, googleOpenId: string, expected: GoogleLinkExpectation): Promise<GoogleLinkResult> {
  const db = await getDb();
  if (!db) throw new Error('Database not available');

  return db.transaction(async tx => {
    const now = new Date();
    const user = await lockUserRow(tx, localUserId);
    if (!user
      || user.openId !== expected.openId
      || user.email !== expected.email
      || user.sessionVersion !== expected.sessionVersion
      || user.loginMethod !== 'local'
      || user.googleLinked
      || !user.emailVerifiedAt) {
      return 'stale';
    }
    const [other] = await tx.select({ id: users.id }).from(users).where(eq(users.openId, googleOpenId)).limit(1);
    if (other) return 'taken';

    await tx.update(users).set({
      openId: googleOpenId,
      loginMethod: 'google',
      googleLinked: true,
      lastSignedIn: now,
      updatedAt: now,
      // Mudança de identidade: as sessões anteriores (cookies e sockets) deixam de valer
      // e não voltam a valer se o openId local for restaurado depois.
      sessionVersion: sql`${users.sessionVersion} + 1`,
    }).where(eq(users.id, localUserId));
    await invalidatePendingAccountLinks(tx, localUserId, now);
    return 'linked';
  });
}

export type UnlinkResult =
  | { outcome: 'unlinked'; openId: string; sessionVersion: number }
  | { outcome: 'stale' }
  | { outcome: 'no_password' };

/**
 * Desliga o Google e volta ao openId local (local:e-mail). Só com senha local: sem ela o
 * jogador ficaria sem como entrar.
 *
 * `authorizedBy` é a sessão que pediu (openId e versão do cookie conferido). Com a
 * linha travada, a conta precisa estar ainda nesse openId e nessa versão: se outro
 * aparelho saiu de todos, trocou a senha ou mexeu no vínculo antes da trava, a sessão
 * que pediu já foi revogada e nada muda ('stale').
 *
 * Os links pendentes deixam de valer e a versão das sessões sobe exatamente um passo
 * (a identidade mudou): nenhum cookie anterior volta a valer. Devolve o openId local e
 * a versão gravada por esta transação, para a sessão nova deste aparelho.
 */
export async function unlinkGoogleAccount(userId: number, authorizedBy: { openId: string; sessionVersion: number }): Promise<UnlinkResult> {
  const db = await getDb();
  if (!db) throw new Error('Database not available');

  return db.transaction(async tx => {
    const now = new Date();
    const user = await lockUserRow(tx, userId);
    if (!user || user.openId !== authorizedBy.openId || (user.sessionVersion ?? 0) !== authorizedBy.sessionVersion) {
      return { outcome: 'stale' } as const;
    }
    if (!user.email || !user.passwordHash) return { outcome: 'no_password' } as const;
    const openId = localOpenIdForEmail(user.email);
    const sessionVersion = (user.sessionVersion ?? 0) + 1;
    await tx.update(users).set({
      openId,
      loginMethod: 'local',
      googleLinked: false,
      updatedAt: now,
      sessionVersion,
    }).where(eq(users.id, userId));
    await invalidatePendingAccountLinks(tx, userId, now);
    return { outcome: 'unlinked', openId, sessionVersion } as const;
  });
}

// ─── Limites de tentativas compartilhados entre instâncias ──────────────────

/**
 * Resultado de uma reserva. `windowId` identifica a janela em que a tentativa foi
 * contada: a devolução só desconta dessa mesma janela.
 */
export type RateLimitDecision = { allowed: boolean; retryAfterMs: number; windowId: string };

/**
 * Conta uma tentativa no balde `bucketKey` e diz se ela cabe no limite.
 *
 * O incremento e a leitura acontecem na mesma transação: o INSERT ... ON DUPLICATE
 * KEY UPDATE trava a linha até o COMMIT, então pedidos simultâneos, nesta ou em
 * outra instância, entram um de cada vez e cada um vê o próprio número.
 * Devolve null sem banco.
 */
export async function consumeAuthRateLimit(bucketKey: string, limit: number, windowMs: number): Promise<RateLimitDecision | null> {
  const db = await getDb();
  if (!db) return null;
  const pool = await getRawPool();
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    await conn.query(
      `INSERT INTO authRateLimits (bucketKey, hits, resetAt) VALUES (?, 1, NOW(3) + INTERVAL ? MICROSECOND)
       ON DUPLICATE KEY UPDATE
         hits = IF(resetAt <= NOW(3), 1, hits + 1),
         resetAt = IF(resetAt <= NOW(3), VALUES(resetAt), resetAt)`,
      [bucketKey, windowMs * 1000],
    );
    const [rows] = await conn.query(
      `SELECT hits, TIMESTAMPDIFF(MICROSECOND, NOW(3), resetAt) DIV 1000 AS remainingMs,
              DATE_FORMAT(resetAt, '%Y-%m-%d %H:%i:%s.%f') AS windowId
         FROM authRateLimits WHERE bucketKey = ?`,
      [bucketKey],
    ) as unknown as [{ hits: number; remainingMs: number | string; windowId: string }[]];
    await conn.commit();
    const row = rows[0];
    if (!row) throw new Error('authRateLimits sem a linha recém-gravada');
    const hits = Number(row.hits);
    const remainingMs = Math.max(0, Number(row.remainingMs));
    return hits <= limit
      ? { allowed: true, retryAfterMs: 0, windowId: row.windowId }
      : { allowed: false, retryAfterMs: Math.max(1, remainingMs), windowId: row.windowId };
  } catch (error) {
    await conn.rollback().catch(() => undefined);
    throw error;
  } finally {
    conn.release();
  }
}

/**
 * Devolve uma tentativa reservada (login que deu certo). Só desconta se a janela da
 * reserva ainda for a atual: numa janela nova, a devolução não apaga tentativas alheias.
 */
export async function releaseAuthRateLimit(bucketKey: string, windowId: string): Promise<boolean> {
  const db = await getDb();
  if (!db) return false;
  const pool = await getRawPool();
  const [result] = await pool.query(
    'UPDATE authRateLimits SET hits = hits - 1 WHERE bucketKey = ? AND resetAt = ? AND hits > 0',
    [bucketKey, windowId],
  ) as unknown as [{ affectedRows: number }];
  return result.affectedRows === 1;
}

/** Apaga baldes vencidos há mais de um dia. */
export async function pruneAuthRateLimits(): Promise<void> {
  const db = await getDb();
  if (!db) return;
  const pool = await getRawPool();
  await pool.query('DELETE FROM authRateLimits WHERE resetAt < NOW(3) - INTERVAL 1 DAY LIMIT 500');
}

// ─── Links de nova senha ────────────────────────────────────────────────────

export const PASSWORD_RESET_TTL_MS = 15 * 60 * 1000;
/** Prazo do link de troca do PIN antigo, entregue na hora do login com o PIN. */
export const PIN_UPGRADE_TTL_MS = 10 * 60 * 1000;

type TokenTx = AuthTx;

/**
 * Grava um link novo para a conta travada. Os links ainda ativos dela deixam de valer,
 * com uma exceção (P3-17-19, decisão do Will): o link da troca do PIN antigo não derruba o
 * link de nova senha enviado por e-mail (`keepEmailLinks`). O link do e-mail tem
 * prioridade; os dois podem ficar ativos ao mesmo tempo, e usar qualquer um derruba o
 * outro (`resetLocalCredential`).
 */
async function insertResetToken(tx: TokenTx, user: LockedUser, tokenHash: string, ttlMs: number, jobId: number | null, keepEmailLinks = false) {
  await tx.update(passwordResetTokens)
    .set({ used: true })
    .where(and(
      eq(passwordResetTokens.userId, user.id),
      eq(passwordResetTokens.used, false),
      keepEmailLinks ? isNull(passwordResetTokens.jobId) : undefined,
    ));
  await tx.insert(passwordResetTokens).values({
    tokenHash,
    userId: user.id,
    email: user.email,
    openId: user.openId,
    expiresAt: new Date(Date.now() + ttlMs),
    used: false,
    jobId,
  });
}

/** O link ainda pode ser usado: não usado, não vencido e preso à identidade atual da conta. */
function isTokenActive(entry: Pick<typeof passwordResetTokens.$inferSelect, 'used' | 'expiresAt' | 'email' | 'openId'>, user: LockedUser, now: Date): boolean {
  return !entry.used && entry.expiresAt > now && entry.email !== null && entry.email === user.email && entry.openId === user.openId;
}

/**
 * Nível das transações que geram links de nova senha (P2-17-11). Em REPEATABLE READ, as
 * buscas e a atualização por userId em pinResetTokens travam intervalos do índice, e duas
 * contas diferentes emitindo ao mesmo tempo esperam uma pela outra para inserir
 * (ER_LOCK_DEADLOCK). Em READ COMMITTED o InnoDB não trava intervalos nas buscas. A ordem
 * continua garantida porque toda transação que grava links de uma conta trava antes a
 * linha da conta (lockUserRow), e o hash do link é único no índice.
 */
const LINK_ISSUE_TX = { isolationLevel: 'read committed' } as const;

/**
 * Guarda só o SHA-256 do link de nova senha, junto com o e-mail e o openId da conta
 * naquele momento. Os links anteriores do jogador deixam de valer.
 *
 * Se o mesmo hash já existe, nada muda: devolve true só se esse link ainda estiver
 * ativo (nunca reativa um link usado, substituído ou vencido). Devolve false se a conta
 * não existe, não tem e-mail ou o link existente já não vale.
 */
export async function createPasswordResetToken(userId: number, tokenHash: string, ttlMs = PASSWORD_RESET_TTL_MS): Promise<boolean> {
  const db = await getDb();
  if (!db) throw new Error('Database not available');

  return db.transaction(async tx => {
    const user = await lockUserRow(tx, userId);
    if (!user?.email) return false;
    const [existing] = await tx.select().from(passwordResetTokens)
      .where(eq(passwordResetTokens.tokenHash, tokenHash)).limit(1);
    if (existing) return existing.userId === user.id && isTokenActive(existing, user, new Date());
    await insertResetToken(tx, user, tokenHash, ttlMs, null);
    return true;
    // READ COMMITTED pelo mesmo motivo da fila (issuePasswordResetForJob): pedidos de
    // contas diferentes ao mesmo tempo davam ER_LOCK_DEADLOCK (15 de 30 no teste da rodada 6).
  }, LINK_ISSUE_TX);
}

/**
 * Link da troca do PIN antigo, emitido no login com o PIN. A conferência do PIN (bcrypt)
 * acontece antes, fora da transação; aqui, com a conta travada, o link só sai se a
 * credencial e a versão das sessões ainda forem exatamente as que foram conferidas.
 * Uma senha trocada no meio do caminho (por outro pedido) impede a emissão.
 */
export async function createPinUpgradeToken(
  userId: number,
  tokenHash: string,
  expected: { passwordHash: string; sessionVersion: number },
): Promise<boolean> {
  const db = await getDb();
  if (!db) throw new Error('Database not available');

  return db.transaction(async tx => {
    const user = await lockUserRow(tx, userId);
    if (!user?.email
      || user.passwordHash !== expected.passwordHash
      || (user.sessionVersion ?? 0) !== expected.sessionVersion) {
      return false;
    }
    // O link do e-mail, se houver, continua valendo (tem prioridade sobre este).
    await insertResetToken(tx, user, tokenHash, PIN_UPGRADE_TTL_MS, null, true);
    return true;
    // READ COMMITTED: ver createPasswordResetToken (14 impasses em 30 no teste da rodada 6).
  }, LINK_ISSUE_TX);
}

/** Folga mínima de prazo para reaproveitar o link de um pedido numa nova tentativa. */
export const PASSWORD_RESET_REUSE_MARGIN_MS = 2 * 60 * 1000;

export type JobResetIssue =
  | { outcome: 'send'; userId: number; to: string; name: string; firstPassword: boolean; generation: number }
  | { outcome: 'skip'; reason: 'no_account' | 'ambiguous_email' | 'email_changed' | 'consumed' | 'superseded' | 'newer_request' }
  /** Este worker não tem mais o pedido (prazo vencido ou retomado por outra instância): nada foi gravado. */
  | { outcome: 'lost' };

/**
 * Confere, com a linha do pedido travada até o fim da transação, que este worker ainda
 * tem o pedido: status 'processing', a mesma tentativa (o número da tentativa é o
 * identificador da posse; quem retoma o pedido soma um) e o prazo ainda correndo. Se
 * sim, renova o prazo por `leaseMs` e devolve true. Uma retomada por outra instância
 * espera esta transação terminar.
 */
async function holdJobLease(tx: AuthTx, jobId: number, attempts: number, leaseMs: number): Promise<boolean> {
  const [rows] = await tx.execute(sql`SELECT id FROM passwordResetJobs
    WHERE id = ${jobId} AND status = 'processing' AND attempts = ${attempts} AND lockedUntil > NOW(3)
    FOR UPDATE`) as unknown as [{ id: number }[]];
  if (rows.length !== 1) return false;
  await tx.execute(sql`UPDATE passwordResetJobs SET lockedUntil = NOW(3) + INTERVAL ${leaseMs * 1000} MICROSECOND WHERE id = ${jobId}`);
  return true;
}

/** Este worker ainda tem o pedido (mesma tentativa, prazo correndo)? Consulta só, sem trava. */
export async function holdsPasswordResetJob(jobId: number, attempts: number): Promise<boolean> {
  const pool = await getRawPool();
  const [rows] = await pool.query(
    "SELECT id FROM passwordResetJobs WHERE id = ? AND status = 'processing' AND attempts = ? AND lockedUntil > NOW(3)",
    [jobId, attempts],
  ) as unknown as [{ id: number }[]];
  return rows.length === 1;
}

/**
 * Prepara o envio de um pedido da fila, numa transação só com a conta travada:
 * - procura a conta pelo e-mail do pedido e confere, travada, que o e-mail continua o
 *   mesmo; o destinatário devolvido é esse e-mail, o mesmo gravado no link;
 * - o link do pedido é o da geração atual (hashForGeneration): se ainda está ativo,
 *   com folga de prazo, é reaproveitado (a mesma chave de idempotência evita e-mail
 *   duplicado); se venceu sem uso, sai uma geração nova; se foi usado ('consumed') ou
 *   substituído/invalidado ('superseded'), o pedido termina sem envio;
 * - se a conta já tem um link de um pedido mais recente, a retomada deste pedido antigo
 *   não mexe nele ('newer_request'); o link da troca do PIN não conta, porque o link do
 *   e-mail tem prioridade sobre ele (P3-17-19);
 * - e-mail em mais de uma conta (duplicidade antiga): nada sai ('ambiguous_email');
 * - antes de tudo, a posse do pedido (holdJobLease): um worker atrasado, cujo prazo
 *   venceu ou cujo pedido outra instância retomou, recebe 'lost' e não grava nada.
 */
export async function issuePasswordResetForJob(
  job: Pick<PasswordResetJob, 'id' | 'email' | 'createdAt' | 'attempts'>,
  hashForGeneration: (generation: number) => string,
  leaseMs: number,
): Promise<JobResetIssue> {
  const db = await getDb();
  if (!db) throw new Error('Database not available');

  const email = job.email.toLowerCase();
  const hints = await db.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(2);

  return db.transaction(async tx => {
    const now = new Date();
    if (!await holdJobLease(tx, job.id, job.attempts, leaseMs)) return { outcome: 'lost' } as const;
    if (hints.length === 0) return { outcome: 'skip', reason: 'no_account' } as const;
    if (hints.length > 1) return { outcome: 'skip', reason: 'ambiguous_email' } as const;
    const user = await lockUserRow(tx, hints[0].id);
    if (!user?.email) return { outcome: 'skip', reason: 'no_account' } as const;
    if (user.email.toLowerCase() !== email) return { outcome: 'skip', reason: 'email_changed' } as const;

    const tokens = await tx.select().from(passwordResetTokens)
      .where(eq(passwordResetTokens.userId, user.id))
      .orderBy(desc(passwordResetTokens.id))
      .for('update');
    const own = tokens.filter(token => token.jobId === job.id);
    const latest = own[0];
    // Só um pedido de e-mail mais novo vence este. O link da troca do PIN não conta: o
    // link do e-mail tem prioridade sobre ele (P3-17-19).
    const newer = tokens.some(token => token.id > (latest?.id ?? 0) && token.jobId !== null && token.jobId > job.id);
    if (newer) return { outcome: 'skip', reason: 'newer_request' } as const;

    const send = (generation: number) => ({
      outcome: 'send' as const,
      userId: user.id,
      to: user.email!,
      name: user.name ?? 'Jogador',
      firstPassword: !user.passwordHash,
      generation,
    });

    if (latest) {
      if (latest.consumedAt) return { outcome: 'skip', reason: 'consumed' } as const;
      if (latest.used) return { outcome: 'skip', reason: 'superseded' } as const;
      if (isTokenActive(latest, user, new Date(now.getTime() + PASSWORD_RESET_REUSE_MARGIN_MS))) {
        return send(own.length - 1);
      }
      if (latest.expiresAt > now && !isTokenActive(latest, user, now)) {
        return { outcome: 'skip', reason: 'superseded' } as const;
      }
    }
    // Primeira tentativa, ou o link anterior deste pedido venceu (ou está para vencer)
    // sem uso: sai uma geração nova, e a anterior deixa de valer.
    const generation = own.length;
    await insertResetToken(tx, user, hashForGeneration(generation), PASSWORD_RESET_TTL_MS, job.id);
    return send(generation);
    // READ COMMITTED: duas instâncias emitindo links de contas diferentes ao mesmo tempo
    // davam impasse no MySQL (ER_LOCK_DEADLOCK em ~metade das tentativas), porque as
    // buscas por userId em pinResetTokens travavam o mesmo intervalo do índice e cada uma
    // esperava a outra para inserir. Nesse nível o InnoDB não trava intervalos nas buscas.
    // A ordem continua garantida: o pedido e a linha da conta estão travados (FOR UPDATE),
    // e todo caminho que grava links da conta trava a linha da conta antes.
  }, LINK_ISSUE_TX);
}

/** Procura o link pelo SHA-256. Devolve null se for inválido, usado ou vencido. */
export async function getPasswordResetToken(tokenHash: string) {
  const db = await getDb();
  if (!db) return null;

  const result = await db.select()
    .from(passwordResetTokens)
    .where(and(
      eq(passwordResetTokens.tokenHash, tokenHash),
      eq(passwordResetTokens.used, false),
      gt(passwordResetTokens.expiresAt, new Date()),
    ))
    .limit(1);

  return result.length > 0 ? result[0] : null;
}

/**
 * Consome o link e grava a senha nova numa transação (trava a conta, depois o link).
 * O link só vale se a conta ainda tiver o mesmo e-mail e o mesmo openId de quando ele
 * foi emitido. Serve também para a primeira senha de quem só entrava pelo Google e para
 * trocar o PIN antigo. As sessões dos outros aparelhos caem. Devolve o id, o openId e
 * a versão das sessões gravados por esta transação.
 */
export type CredentialReset = { userId: number; openId: string; name: string | null; sessionVersion: number };

export async function resetLocalCredential(tokenHash: string, passwordHash: string): Promise<CredentialReset | null> {
  const db = await getDb();
  if (!db) throw new Error('Database not available');

  // Só para saber qual conta travar; tudo é conferido de novo dentro da transação.
  const [hint] = await db.select({ userId: passwordResetTokens.userId }).from(passwordResetTokens)
    .where(eq(passwordResetTokens.tokenHash, tokenHash)).limit(1);
  if (!hint) return null;

  return db.transaction(async tx => {
    const now = new Date();
    const user = await lockUserRow(tx, hint.userId);
    if (!user) return null;
    const [entry] = await tx.select().from(passwordResetTokens)
      .where(and(eq(passwordResetTokens.tokenHash, tokenHash), eq(passwordResetTokens.userId, user.id)))
      .limit(1).for('update');
    if (!entry || entry.used || entry.expiresAt <= now) return null;
    if (entry.email === null || entry.email !== user.email || entry.openId !== user.openId) {
      await tx.update(passwordResetTokens).set({ used: true }).where(eq(passwordResetTokens.id, entry.id));
      return null;
    }
    await tx.update(passwordResetTokens).set({ used: true, consumedAt: now }).where(eq(passwordResetTokens.id, entry.id));
    // A credencial muda: nenhum outro link da conta (do e-mail ou da troca do PIN) volta a
    // valer depois desta troca (P3-17-19).
    await tx.update(passwordResetTokens).set({ used: true })
      .where(and(eq(passwordResetTokens.userId, user.id), eq(passwordResetTokens.used, false)));

    // A versão nova é calculada com a linha travada: é exatamente a que esta troca
    // grava, nunca uma lida depois (que pode já ser de outra operação).
    const sessionVersion = (user.sessionVersion ?? 0) + 1;
    await tx.update(users).set({
      passwordHash,
      updatedAt: now,
      failedLoginAttempts: 0,
      lockedUntil: null,
      sessionVersion,
    }).where(eq(users.id, user.id));
    return { userId: user.id, openId: user.openId, name: user.name, sessionVersion };
  });
}

// ─── Pedidos de nova senha (fila persistente) ───────────────────────────────

export type PasswordResetJob = { id: number; email: string; attempts: number; createdAt: Date };

/** Grava o pedido. A resposta ao jogador não espera o envio. */
export async function enqueuePasswordResetJob(email: string): Promise<number> {
  const db = await getDb();
  if (!db) throw new Error('Database not available');
  const pool = await getRawPool();
  const [result] = await pool.query(
    "INSERT INTO passwordResetJobs (email, status, attempts, nextAttemptAt) VALUES (?, 'pending', 0, NOW(3))",
    [email],
  ) as unknown as [{ insertId: number }];
  return result.insertId;
}

const CLAIMABLE_JOB = "((status = 'pending' AND nextAttemptAt <= NOW(3)) OR (status = 'processing' AND lockedUntil < NOW(3)))";

/**
 * Pega o próximo pedido pronto, por um tempo (`leaseMs`). Um pedido largado no meio
 * (servidor reiniciado) volta a ficar disponível quando esse tempo acaba. Duas
 * instâncias nunca pegam o mesmo pedido ao mesmo tempo: a troca para 'processing'
 * só vale para quem a fez primeiro.
 */
export async function claimPasswordResetJob(leaseMs: number): Promise<PasswordResetJob | null> {
  const db = await getDb();
  if (!db) return null;
  const pool = await getRawPool();
  for (let tries = 0; tries < 5; tries++) {
    const [candidates] = await pool.query(
      `SELECT id FROM passwordResetJobs WHERE ${CLAIMABLE_JOB} ORDER BY id LIMIT 1`,
    ) as unknown as [{ id: number }[]];
    const candidate = candidates[0];
    if (!candidate) return null;
    // Pegar o pedido e ler a tentativa concedida numa transação só, com a linha travada
    // (P2-17-11): a tentativa devolvida é exatamente a que esta troca gravou, sem janela
    // para outra instância retomar o pedido entre a troca e a leitura.
    const conn = await pool.getConnection();
    let row: { id: number; email: string | null; attempts: number; createdAt: Date } | undefined;
    try {
      await conn.beginTransaction();
      const [locked] = await conn.query(
        `SELECT id FROM passwordResetJobs WHERE id = ? AND ${CLAIMABLE_JOB} FOR UPDATE`,
        [candidate.id],
      ) as unknown as [{ id: number }[]];
      if (locked.length === 1) {
        await conn.query(
          `UPDATE passwordResetJobs
              SET status = 'processing', attempts = attempts + 1, lockedUntil = NOW(3) + INTERVAL ? MICROSECOND
            WHERE id = ?`,
          [leaseMs * 1000, candidate.id],
        );
        const [rows] = await conn.query(
          'SELECT id, email, attempts, createdAt FROM passwordResetJobs WHERE id = ?',
          [candidate.id],
        ) as unknown as [{ id: number; email: string | null; attempts: number; createdAt: Date }[]];
        row = rows[0];
      }
      await conn.commit();
    } catch (error) {
      await conn.rollback().catch(() => undefined);
      throw error;
    } finally {
      conn.release();
    }
    if (!row) continue;
    if (row.email === null) {
      await finishPasswordResetJob(row.id, row.attempts, 'skipped');
      continue;
    }
    return { id: row.id, email: row.email, attempts: row.attempts, createdAt: new Date(row.createdAt) };
  }
  return null;
}

/**
 * Fecha o pedido e apaga o e-mail da linha. Só vale para quem ainda está com o pedido:
 * mesma tentativa e prazo correndo (P2-17-11). Com o prazo vencido, mesmo que ninguém
 * tenha retomado, não fecha: o pedido volta a ficar disponível e quem o pegar termina.
 */
export async function finishPasswordResetJob(id: number, attempts: number, status: 'sent' | 'skipped' | 'failed'): Promise<boolean> {
  const pool = await getRawPool();
  const [result] = await pool.query(
    "UPDATE passwordResetJobs SET status = ?, email = NULL, lockedUntil = NULL WHERE id = ? AND status = 'processing' AND attempts = ? AND lockedUntil > NOW(3)",
    [status, id, attempts],
  ) as unknown as [{ affectedRows: number }];
  return result.affectedRows === 1;
}

/** Devolve o pedido para a fila, para tentar de novo depois de `delayMs`. Mesmas condições de posse do fim. */
export async function retryPasswordResetJob(id: number, attempts: number, delayMs: number): Promise<boolean> {
  const pool = await getRawPool();
  const [result] = await pool.query(
    `UPDATE passwordResetJobs SET status = 'pending', lockedUntil = NULL, nextAttemptAt = NOW(3) + INTERVAL ? MICROSECOND
      WHERE id = ? AND status = 'processing' AND attempts = ? AND lockedUntil > NOW(3)`,
    [delayMs * 1000, id, attempts],
  ) as unknown as [{ affectedRows: number }];
  return result.affectedRows === 1;
}

/** Apaga pedidos terminados há mais de uma semana. */
export async function prunePasswordResetJobs(): Promise<void> {
  const db = await getDb();
  if (!db) return;
  const pool = await getRawPool();
  await pool.query("DELETE FROM passwordResetJobs WHERE status IN ('sent', 'skipped', 'failed') AND updatedAt < NOW() - INTERVAL 7 DAY LIMIT 500");
}

// ─── Confirmação de e-mail ───────────────────────────────────────────────────

export const EMAIL_VERIFICATION_TTL_MS = 24 * 60 * 60 * 1000;

/** Guarda só o SHA-256 do link; links anteriores do mesmo jogador deixam de valer. */
export async function createEmailVerificationToken(userId: number, email: string, tokenHash: string) {
  const db = await getDb();
  if (!db) throw new Error('Database not available');
  await db.transaction(async tx => {
    await lockUserRow(tx, userId);
    const now = new Date();
    await tx.update(emailVerificationTokens)
      .set({ usedAt: now })
      .where(and(eq(emailVerificationTokens.userId, userId), isNull(emailVerificationTokens.usedAt)));
    await tx.insert(emailVerificationTokens).values({
      tokenHash,
      userId,
      email: email.toLowerCase(),
      expiresAt: new Date(now.getTime() + EMAIL_VERIFICATION_TTL_MS),
    });
  });
}

/**
 * Consome o link e marca o e-mail como confirmado, numa transação (trava a conta,
 * depois o link). Só confirma se o e-mail da conta ainda for o mesmo para o qual o
 * link foi enviado. Devolve o id do jogador, ou null se o link for inválido, usado ou vencido.
 */
export async function consumeEmailVerificationToken(tokenHash: string): Promise<number | null> {
  const db = await getDb();
  if (!db) throw new Error('Database not available');

  const [hint] = await db.select({ userId: emailVerificationTokens.userId }).from(emailVerificationTokens)
    .where(eq(emailVerificationTokens.tokenHash, tokenHash)).limit(1);
  if (!hint) return null;

  return db.transaction(async tx => {
    const now = new Date();
    const user = await lockUserRow(tx, hint.userId);
    if (!user) return null;
    const [entry] = await tx.select().from(emailVerificationTokens)
      .where(and(eq(emailVerificationTokens.tokenHash, tokenHash), eq(emailVerificationTokens.userId, user.id)))
      .limit(1).for('update');
    if (!entry || entry.usedAt !== null || entry.expiresAt <= now) return null;
    await tx.update(emailVerificationTokens).set({ usedAt: now }).where(eq(emailVerificationTokens.id, entry.id));
    if (user.email !== entry.email) return null;
    await tx.update(users).set({ emailVerifiedAt: now, updatedAt: now }).where(eq(users.id, user.id));
    return user.id;
  });
}

// ─── Sessões ──────────────────────────────────────────────────────────────────

/** Invalida todas as sessões do jogador e devolve a nova versão. */
export async function bumpSessionVersion(userId: number): Promise<number> {
  const db = await getDb();
  if (!db) throw new Error('Database not available');
  await db.update(users)
    .set({ sessionVersion: sql`${users.sessionVersion} + 1`, updatedAt: new Date() })
    .where(eq(users.id, userId));
  const user = await getUserById(userId);
  return user?.sessionVersion ?? 0;
}

/**
 * Versão atual das sessões de vários jogadores, numa consulta só. Conta apagada fica
 * fora do mapa. Sem banco, devolve null (quem chama não tem como decidir).
 */
export async function getSessionVersions(userIds: number[]): Promise<Map<number, number> | null> {
  const result = new Map<number, number>();
  if (userIds.length === 0) return result;
  const db = await getDb();
  if (!db) return null;
  const rows = await db.select({ id: users.id, sessionVersion: users.sessionVersion })
    .from(users)
    .where(inArray(users.id, Array.from(new Set(userIds))));
  for (const row of rows) result.set(row.id, row.sessionVersion);
  return result;
}

// ─── Match History ────────────────────────────────────────────────────────────

/**
 * Sugestão 5: Insere partida com scorePlayer e scoreOpponent como inteiros.
 * O campo score (string) é mantido por compatibilidade com dados existentes.
 */
export async function insertMatch(data: InsertMatch) {
  const db = await getDb();
  if (!db) throw new Error('Database not available');

  // Auto-parse score string into integers if not provided
  let scorePlayer = data.scorePlayer ?? null;
  let scoreOpponent = data.scoreOpponent ?? null;

  if ((scorePlayer === null || scoreOpponent === null) && data.score) {
    const parts = data.score.replace('×', 'x').split('x');
    if (parts.length === 2) {
      const p = parseInt(parts[0]);
      const o = parseInt(parts[1]);
      if (!isNaN(p)) scorePlayer = p;
      if (!isNaN(o)) scoreOpponent = o;
    }
  }

  await db.insert(matches).values({ ...data, scorePlayer, scoreOpponent });
}

export type MatchPeriod = 'day' | 'week' | 'month' | 'year' | 'all';

/** Início do período do histórico (hora local do servidor, como sempre foi); `all` não tem início. */
export function matchPeriodStart(period: MatchPeriod, now: Date = new Date()): Date | null {
  if (period === 'day') return new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (period === 'week') {
    const since = new Date(now);
    since.setDate(now.getDate() - now.getDay());
    since.setHours(0, 0, 0, 0);
    return since;
  }
  if (period === 'month') return new Date(now.getFullYear(), now.getMonth(), 1);
  if (period === 'year') return new Date(now.getFullYear(), 0, 1);
  return null;
}

type MatchReader = Pick<NonNullable<Awaited<ReturnType<typeof getDb>>>, "select">;

function localMatchConditions(userId: number, since: Date | null) {
  const conditions = [eq(matches.userId, userId)];
  if (since) conditions.push(gte(matches.playedAt, since));
  return and(...conditions);
}

function selectMatchList(reader: MatchReader, userId: number, since: Date | null) {
  return reader
    .select()
    .from(matches)
    .where(localMatchConditions(userId, since))
    .orderBy(desc(matches.playedAt))
    .limit(200);
}

/** Lista do histórico: as 200 partidas mais recentes do período (só para mostrar). */
export async function getMatchHistory(userId: number, period: MatchPeriod) {
  const db = await getDb();
  if (!db) return [];
  return selectMatchList(db, userId, matchPeriodStart(period));
}

/**
 * Totais de um conjunto de partidas, calculados no banco sobre TODAS as linhas (P2-006 da
 * auditoria geral de 2026-12-07): a lista do histórico é limitada, os totais não.
 * `scored` conta as partidas com os dois números do placar; as somas são só delas.
 */
export type MatchTotals = { wins: number; losses: number; scored: number; sumPlayer: number; sumOpponent: number };
const EMPTY_TOTALS: MatchTotals = { wins: 0, losses: 0, scored: 0, sumPlayer: 0, sumOpponent: 0 };
function toTotals(row: Record<string, unknown> | undefined): MatchTotals {
  if (!row) return { ...EMPTY_TOTALS };
  const n = (v: unknown) => Number(v ?? 0) || 0;
  return { wins: n(row.wins), losses: n(row.losses), scored: n(row.scored), sumPlayer: n(row.sumPlayer), sumOpponent: n(row.sumOpponent) };
}

/** Totais das partidas contra a máquina do período, sem limite de linhas. */
async function selectMatchTotals(reader: MatchReader, userId: number, since: Date | null): Promise<MatchTotals> {
  const both = sql`${matches.scorePlayer} IS NOT NULL AND ${matches.scoreOpponent} IS NOT NULL`;
  const [row] = await reader.select({
    wins: sql`COALESCE(SUM(CASE WHEN ${matches.result} = 'win' THEN 1 ELSE 0 END), 0)`,
    losses: sql`COALESCE(SUM(CASE WHEN ${matches.result} = 'lose' THEN 1 ELSE 0 END), 0)`,
    scored: sql`COALESCE(SUM(CASE WHEN ${both} THEN 1 ELSE 0 END), 0)`,
    sumPlayer: sql`COALESCE(SUM(CASE WHEN ${both} THEN ${matches.scorePlayer} ELSE 0 END), 0)`,
    sumOpponent: sql`COALESCE(SUM(CASE WHEN ${both} THEN ${matches.scoreOpponent} ELSE 0 END), 0)`,
  }).from(matches).where(localMatchConditions(userId, since));
  return toTotals(row as Record<string, unknown>);
}

export async function getMatchTotals(userId: number, period: MatchPeriod): Promise<MatchTotals> {
  const db = await getDb();
  if (!db) return { ...EMPTY_TOTALS };
  return selectMatchTotals(db, userId, matchPeriodStart(period));
}

/**
 * Histórico com lista e totais do MESMO período (P3-033-02 do parecer do GPT): o início do
 * período é calculado uma vez só, e as duas consultas correm na mesma transação de leitura
 * (InnoDB, REPEATABLE READ: as duas leem a mesma foto do banco). Na virada do dia, semana,
 * mês ou ano, ou com uma partida gravada no meio, lista e totais não divergem.
 */
export async function getMatchHistoryWithTotals(
  userId: number,
  period: MatchPeriod,
  now: Date = new Date(),
  opts: SnapshotReadOptions = {},
) {
  const db = await getDb();
  if (!db) return { matches: [] as Awaited<ReturnType<typeof selectMatchList>>, totals: { ...EMPTY_TOTALS }, since: null as Date | null };
  const since = matchPeriodStart(period, now);
  return db.transaction(async tx => {
    const list = await selectMatchList(tx, userId, since);
    await opts.betweenReads?.();
    const totals = await selectMatchTotals(tx, userId, since);
    return { matches: list, totals, since };
  }, SNAPSHOT_READ);
}

/**
 * Leitura consistente (P3-033-02 e P3-033-03 do parecer do GPT): REPEATABLE READ explícito,
 * sem depender da configuração do servidor, e a foto do banco tirada no início da transação
 * (WITH CONSISTENT SNAPSHOT). Uma partida gravada no meio das consultas não aparece em
 * nenhuma delas.
 */
const SNAPSHOT_READ = { isolationLevel: "repeatable read", withConsistentSnapshot: true } as const;

/** Só para testes: roda entre a primeira e as demais consultas, dentro da transação. */
export type SnapshotReadOptions = { betweenReads?: () => Promise<void> };

/** Totais de todas as partidas online do usuário (como jogador 1 ou 2), sem limite de linhas. */
export async function getOnlineMatchTotals(userId: number): Promise<MatchTotals> {
  const db = await getDb();
  if (!db) return { ...EMPTY_TOTALS };
  return selectOnlineTotals(db, userId);
}

async function selectOnlineTotals(reader: MatchReader, userId: number): Promise<MatchTotals> {
  const isP1 = sql`${onlineMatches.player1Id} = ${userId}`;
  const [row] = await reader.select({
    wins: sql`COALESCE(SUM(CASE WHEN ${onlineMatches.winnerId} = ${userId} THEN 1 ELSE 0 END), 0)`,
    losses: sql`COALESCE(SUM(CASE WHEN ${onlineMatches.winnerId} = ${userId} THEN 0 ELSE 1 END), 0)`,
    scored: sql`COUNT(*)`,
    sumPlayer: sql`COALESCE(SUM(CASE WHEN ${isP1} THEN ${onlineMatches.scoreP1} ELSE ${onlineMatches.scoreP2} END), 0)`,
    sumOpponent: sql`COALESCE(SUM(CASE WHEN ${isP1} THEN ${onlineMatches.scoreP2} ELSE ${onlineMatches.scoreP1} END), 0)`,
  }).from(onlineMatches)
    .where(or(eq(onlineMatches.player1Id, userId), eq(onlineMatches.player2Id, userId)));
  return toTotals(row as Record<string, unknown>);
}

// ── Online Match History ──
/**
 * Busca as últimas partidas online do usuário (como P1 ou P2).
 */
export async function getOnlineMatchHistory(userId: number, limit = 30) {
  const db = await getDb();
  if (!db) return [];
  return selectOnlineList(db, userId, limit);
}

function selectOnlineList(reader: MatchReader, userId: number, limit: number) {
  return reader
    .select()
    .from(onlineMatches)
    .where(or(eq(onlineMatches.player1Id, userId), eq(onlineMatches.player2Id, userId)))
    .orderBy(desc(onlineMatches.playedAt))
    .limit(limit);
}

/**
 * Perfil: linha do tempo (listas) e indicadores (totais) lidos na mesma foto do banco
 * (P3-033-03 do parecer do GPT), com a mesma leitura consistente do histórico.
 */
export async function getProfileMatchSnapshot(userId: number, opts: SnapshotReadOptions = {}) {
  const db = await getDb();
  if (!db) {
    return {
      localMatches: [] as Awaited<ReturnType<typeof selectMatchList>>,
      onlineMatches: [] as Awaited<ReturnType<typeof selectOnlineList>>,
      localTotals: { ...EMPTY_TOTALS },
      onlineTotals: { ...EMPTY_TOTALS },
    };
  }
  return db.transaction(async tx => {
    const localMatches = await selectMatchList(tx, userId, null);
    await opts.betweenReads?.();
    const onlineList = await selectOnlineList(tx, userId, 100);
    const localTotals = await selectMatchTotals(tx, userId, null);
    const onlineTotals = await selectOnlineTotals(tx, userId);
    return { localMatches, onlineMatches: onlineList, localTotals, onlineTotals };
  }, SNAPSHOT_READ);
}

// ── Active online game snapshots ─────────────────────────────────────────────

export type ActiveGameSnapshotInput = Omit<InsertActiveOnlineGame, "id" | "createdAt" | "updatedAt">;

export async function createActiveOnlineGame(snapshot: ActiveGameSnapshotInput) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  await db.insert(activeOnlineGames).values(snapshot);
  return getActiveOnlineGameByRoom(snapshot.roomCode);
}

export async function getActiveOnlineGameByRoom(roomCode: string) {
  const db = await getDb();
  if (!db) return null;
  const rows = await db.select().from(activeOnlineGames)
    .where(eq(activeOnlineGames.roomCode, roomCode))
    .limit(1);
  return rows[0] ?? null;
}

export async function getActiveOnlineGameForUser(userId: number) {
  const db = await getDb();
  if (!db) return null;
  const directRows = await db.select().from(activeOnlineGames)
    .where(and(
      eq(activeOnlineGames.status, "active"),
      or(eq(activeOnlineGames.player1Id, userId), eq(activeOnlineGames.player2Id, userId)),
    ))
    .orderBy(desc(activeOnlineGames.updatedAt))
    .limit(1);
  if (directRows[0]) return directRows[0];
  const teamRows = await db.select({ game: activeOnlineGames }).from(activeOnlineGamePlayers)
    .innerJoin(activeOnlineGames, eq(activeOnlineGamePlayers.roomCode, activeOnlineGames.roomCode))
    .where(and(eq(activeOnlineGamePlayers.userId, userId), eq(activeOnlineGames.status, "active")))
    .orderBy(desc(activeOnlineGames.updatedAt))
    .limit(1);
  return teamRows[0]?.game ?? null;
}

/** Atualiza o snapshot apenas se a versão ainda corresponder ao estado lido. */
export async function updateActiveOnlineGame(
  roomCode: string,
  expectedVersion: number,
  update: Pick<ActiveGameSnapshotInput, "stateJson" | "turnDeadline" | "lastEventId" | "player1ReconnectedAt" | "player2ReconnectedAt"> & { status?: "active" | "finished" | "abandoned" },
): Promise<boolean> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const result = await db.update(activeOnlineGames)
    .set({ ...update, version: expectedVersion + 1, updatedAt: new Date() })
    // Só partidas em andamento: o snapshot final (com a obrigação do resultado) é imutável
    // para as gravações do motor do jogo; quem mexe nele depois é só o registro do resultado.
    .where(and(eq(activeOnlineGames.roomCode, roomCode), eq(activeOnlineGames.version, expectedVersion), eq(activeOnlineGames.status, "active")));
  return result[0].affectedRows === 1;
}

/**
 * Extrai as linhas do resultado de `db.execute` de um SELECT.
 *
 * Contrato (driver deste projeto: drizzle-orm/mysql2):
 * - `[linhas, campos]`: o formato do mysql2. É reconhecido quando o resultado é um
 *   array de 2 posições cuja primeira posição é um array. Devolve `linhas`.
 * - `{ rows: [...] }`: formato de outros drivers. Devolve `rows`.
 * - Um array de objetos (linhas já soltas). Devolve o próprio array.
 * - Qualquer outra coisa (null, undefined, número, string, objeto sem `rows`,
 *   ResultSetHeader de um comando que não é SELECT): devolve `[]`.
 * Itens de linha que não são objetos (null, números, arrays) são descartados,
 * para que quem consome sempre receba uma lista de objetos.
 */
export function executedRows<T = Record<string, unknown>>(result: unknown): T[] {
  let rows: unknown;
  if (Array.isArray(result)) {
    rows = result.length === 2 && Array.isArray(result[0]) ? result[0] : result;
  } else if (result && typeof result === 'object' && Array.isArray((result as { rows?: unknown }).rows)) {
    rows = (result as { rows: unknown[] }).rows;
  } else {
    return [];
  }
  return (rows as unknown[]).filter(
    (r): r is T => !!r && typeof r === 'object' && !Array.isArray(r),
  );
}

/** Banco configurado, mas a conexão não abriu: é indisponibilidade, não um ranking vazio. */
function rankingDbUnavailable(): never[] {
  // Sem DATABASE_URL (ferramentas locais) ou dentro dos testes, segue vazio.
  if (process.env.DATABASE_URL && !process.env.VITEST && process.env.NODE_ENV !== "test") {
    throw new Error("Não foi possível carregar o ranking agora.");
  }
  return [];
}

/** Filtros de estado e cidade (Sugestão 9: cidade sem diferenciar maiúsculas). */
function rankingFilters(filters?: { state?: string; city?: string }) {
  let where = sql``;
  if (filters?.state) where = sql`${where} AND u.state = ${filters.state}`;
  if (filters?.city) where = sql`${where} AND LOWER(u.city) = LOWER(${filters.city.trim()})`;
  return where;
}

/**
 * Ranking global oficial (decisão do Will em 2026-12-07, P1-001 da auditoria geral): conta
 * só as partidas online que o próprio servidor gravou ao fim da partida (`onlineMatches`,
 * hoje as de 1×1, inclusive campeonatos online e W.O.). Resultados enviados pelo navegador
 * não entram aqui; eles ficam no ranking contra a máquina (`getMachineRanking`).
 * Mesmas colunas e mesma ordem de antes: vitórias, depois % de vitórias. Empate nos dois
 * critérios: menor id primeiro, só para a ordem não mudar entre consultas (P3-035-01); não é
 * uma regra esportiva de desempate.
 */
export async function getRanking(filters?: { state?: string; city?: string }) {
  const db = await getDb();
  if (!db) return rankingDbUnavailable();

  try {
    const rawSql = sql`
      SELECT
        u.id, u.name, u.state, u.city,
        SUM(CASE WHEN om.winnerId = u.id THEN 1 ELSE 0 END) as wins,
        SUM(CASE WHEN om.winnerId = u.id THEN 0 ELSE 1 END) as losses,
        COUNT(om.id) as total,
        ROUND(SUM(CASE WHEN om.winnerId = u.id THEN 1 ELSE 0 END) * 100.0 / NULLIF(COUNT(om.id), 0), 0) as winRate,
        AVG(CASE WHEN om.player1Id = u.id THEN om.scoreP1 ELSE om.scoreP2 END) as avgScorePlayer,
        AVG(CASE WHEN om.player1Id = u.id THEN om.scoreP2 ELSE om.scoreP1 END) as avgScoreOpponent
      FROM users u
      JOIN onlineMatches om ON (om.player1Id = u.id OR om.player2Id = u.id)
      WHERE u.name IS NOT NULL ${rankingFilters(filters)}
      GROUP BY u.id HAVING total > 0 ORDER BY wins DESC, winRate DESC, u.id ASC LIMIT 100
    `;
    const result = await db.execute(rawSql);
    return executedRows(result);
  } catch (error) {
    // Falha de consulta vira erro para o cliente (que mostra "tentar de novo"),
    // em vez de uma lista vazia que pareceria "ninguém jogou ainda".
    console.error('[Database] getRanking error:', error);
    throw new Error('Não foi possível carregar o ranking agora.');
  }
}

/**
 * Ranking contra a máquina (antigo ranking global): partidas locais contra o Gauchão e
 * os outros personagens, cujo resultado é informado pelo navegador (`localAuth.saveMatch`).
 * Não é verificado pelo servidor e por isso fica separado do ranking oficial.
 * Sugestão 6: inclui todos os usuários (local + OAuth).
 */
export async function getMachineRanking(filters?: { state?: string; city?: string }) {
  const db = await getDb();
  if (!db) return rankingDbUnavailable();

  try {
    // COUNT(m.id) e não COUNT(*): com o LEFT JOIN, quem não tem partidas gera uma linha
    // com m.* nulo, que COUNT(*) contaria como 1 partida (e o HAVING deixaria passar).
    const rawSql = sql`
      SELECT 
        u.id, u.name, u.state, u.city,
        COUNT(CASE WHEN m.result = 'win' THEN 1 END) as wins,
        COUNT(CASE WHEN m.result = 'lose' THEN 1 END) as losses,
        COUNT(m.id) as total,
        ROUND(COUNT(CASE WHEN m.result = 'win' THEN 1 END) * 100.0 / NULLIF(COUNT(m.id), 0), 0) as winRate,
        AVG(m.scorePlayer) as avgScorePlayer,
        AVG(m.scoreOpponent) as avgScoreOpponent
      FROM users u
      LEFT JOIN matches m ON u.id = m.userId
      WHERE u.name IS NOT NULL ${rankingFilters(filters)}
      GROUP BY u.id HAVING total > 0 ORDER BY wins DESC, winRate DESC LIMIT 100
    `;
    const result = await db.execute(rawSql);
    return executedRows(result);
  } catch (error) {
    console.error('[Database] getMachineRanking error:', error);
    throw new Error('Não foi possível carregar o ranking agora.');
  }
}

// ─── Admin: User Management & Reports ─────────────────────────────────────────────

/**
 * List all users with match stats (admin).
 */
export async function listUsersWithStats(limit = 100, offset = 0) {
  const db = await getDb();
  if (!db) return { users: [], total: 0 };
  try {
    const countResult = await db.execute(sql`SELECT COUNT(*) as cnt FROM users`);
    const total = Number((countResult as any)[0]?.cnt || 0);
    const result = await db.execute(sql`
      SELECT 
        u.id, u.name, u.email, u.phone, u.state, u.city, u.role, u.loginMethod,
        u.createdAt, u.lastSignedIn,
        COUNT(m.id) as totalMatches,
        COUNT(CASE WHEN m.result = 'win' THEN 1 END) as wins,
        COUNT(CASE WHEN m.result = 'lose' THEN 1 END) as losses
      FROM users u
      LEFT JOIN matches m ON u.id = m.userId
      GROUP BY u.id
      ORDER BY totalMatches DESC
      LIMIT ${limit} OFFSET ${offset}
    `);
    const rows: any[] = Array.isArray(result) ? result : (result as any).rows || [];
    await attachBlocks(db, rows);
    return { users: rows, total };
  } catch (error) {
    console.error('[Admin] listUsersWithStats error:', error);
    return { users: [], total: 0 };
  }
}

/** Acrescenta `blockKind` e `blockedUntil` (bloqueio de jogo online em vigor) a cada jogador da lista do painel. */
async function attachBlocks(database: any, rows: any[]) {
  let blocks: Awaited<ReturnType<typeof getActiveBlocks>>;
  try {
    blocks = await getActiveBlocks(database, rows.map(row => Number(row.id)));
  } catch (error) {
    // Tabela ainda não criada (SQL manual por aplicar): a lista do painel continua abrindo, sem a coluna de bloqueio.
    console.error('[Admin] bloqueios indisponíveis:', error);
    blocks = new Map();
  }
  for (const row of rows) {
    const block = blocks.get(Number(row.id));
    row.blockKind = block ? block.kind : null;
    row.blockedUntil = block ? (block.blockedUntil ? block.blockedUntil.toISOString() : "sem-prazo") : null;
  }
}

/**
 * Search user by email (admin).
 */
export async function searchUserByEmail(email: string) {
  const db = await getDb();
  if (!db) return [];
  // N-01 (auditoria geral, rodada 2): projeção explícita, os mesmos campos da lista do painel
  // (listUsersWithStats). Antes era select() de todas as colunas, com o hash da senha, as tentativas de
  // login, o bloqueio e a versão da sessão de cada conta encontrada.
  const result = await db.select({
    id: users.id,
    name: users.name,
    email: users.email,
    phone: users.phone,
    state: users.state,
    city: users.city,
    role: users.role,
    loginMethod: users.loginMethod,
    createdAt: users.createdAt,
    lastSignedIn: users.lastSignedIn,
  }).from(users)
    .where(sql`LOWER(${users.email}) LIKE LOWER(${`%${email}%`})`)
    .limit(20);
  await attachBlocks(db, result as any[]);
  return result;
}

/**
 * Resultado da exclusão de uma conta: `deleted` quando a conta e seus dados foram
 * apagados; `anonymized` quando a conta tem histórico financeiro (Pix, extrato, saldo
 * ou compras), que precisa ser conservado para conciliação e comprovação. Nesse caso o
 * procedimento é a DESATIVAÇÃO com pseudonimização: dados pessoais apagados ou trocados por
 * "Conta removida", mas a linha da conta e os registros ligados a ela continuam existindo.
 */
export type DeleteUserResult = { mode: 'deleted' | 'anonymized' };

/** Conta como a transação de `deleteUserById` a leu, já travada (`FOR UPDATE`). */
export type DeleteUserLockedAccount = { id: number; email: string | null; role: string; openId: string };

export interface DeleteUserOptions {
  /**
   * Chamada DENTRO da transação, com a conta travada e antes de qualquer escrita. `null` = a conta não existe mais.
   * Devolver `false` recusa a exclusão (`UserDeletionRefusedError`) e nada é alterado. Sem esta opção, nada muda.
   */
  confirmar?: (conta: DeleteUserLockedAccount | null) => boolean;
}

/** `deleteUserById` recusou porque `confirmar` devolveu `false`: a conta mudou de condição desde que foi aprovada. */
export class UserDeletionRefusedError extends Error {
  constructor() {
    super('A conta mudou de condição e não foi excluída.');
    this.name = 'UserDeletionRefusedError';
  }
}

/** Nome que substitui o do titular nos registros que precisam continuar existindo. */
export const REMOVED_ACCOUNT_NAME = 'Conta removida';

/**
 * Troca o nome do titular por "Conta removida" num JSON de chave de torneio (`bracketData`),
 * olhando só para os campos que ligam nome e identificador (`p1UserId`/`p1Name`, `p2UserId`/
 * `p2Name`, `winnerId`/`winnerName`, `userId`/`userName`). Devolve o JSON novo, ou null se o
 * texto não tem o titular (ou não é JSON): o resto da chave e os outros jogadores ficam intactos.
 */
export function pseudonymizeBracketJson(json: string | null, userId: number, label = REMOVED_ACCOUNT_NAME): string | null {
  if (!json) return null;
  let root: unknown;
  try { root = JSON.parse(json); } catch { return null; }
  let changed = false;
  const pairs: Array<[string, string]> = [['p1UserId', 'p1Name'], ['p2UserId', 'p2Name'], ['winnerId', 'winnerName'], ['userId', 'userName']];
  const walk = (node: unknown) => {
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (!node || typeof node !== 'object') return;
    const obj = node as Record<string, unknown>;
    for (const [idKey, nameKey] of pairs) {
      if (obj[idKey] === userId && nameKey in obj && obj[nameKey] !== label) { obj[nameKey] = label; changed = true; }
    }
    Object.values(obj).forEach(walk);
  };
  walk(root);
  return changed ? JSON.stringify(root) : null;
}

/**
 * Troca o nome do titular por "Conta removida" nos registros que continuam existindo.
 * As chaves de torneio são relidas COM TRAVA (`FOR UPDATE`): uma atualização concorrente da chave
 * espera a transação e é lida já atualizada, em vez de ser sobrescrita pela cópia antiga.
 */
async function pseudonymizeUserRecords(tx: any, userId: number) {
    // Nome do titular nos registros que continuam existindo.
    const label = REMOVED_ACCOUNT_NAME;
    await tx.update(onlineRooms).set({ hostName: label }).where(eq(onlineRooms.hostId, userId));
    await tx.update(onlineRooms).set({ guestName: label }).where(eq(onlineRooms.guestId, userId));
    await tx.update(activeOnlineGames).set({ player1Name: label }).where(eq(activeOnlineGames.player1Id, userId));
    await tx.update(activeOnlineGames).set({ player2Name: label }).where(eq(activeOnlineGames.player2Id, userId));
    await tx.update(activeOnlineGamePlayers).set({ userName: label }).where(eq(activeOnlineGamePlayers.userId, userId));
    await tx.update(onlineMatches).set({ player1Name: label }).where(eq(onlineMatches.player1Id, userId));
    await tx.update(onlineMatches).set({ player2Name: label }).where(eq(onlineMatches.player2Id, userId));
    await tx.update(onlineTournamentPlayers).set({ userName: label }).where(eq(onlineTournamentPlayers.userId, userId));
    await tx.update(inPersonTablePlayers).set({ userName: label }).where(eq(inPersonTablePlayers.userId, userId));
    await tx.update(rulesTestExecutions).set({ executedByName: label }).where(eq(rulesTestExecutions.executedById, userId));
    const marker = `%${userId}%`;
    for (const table of [onlineTournaments, tournaments] as const) {
      const candidates = await tx.select({ id: table.id, bracketData: table.bracketData }).from(table)
        .where(sql`${table.bracketData} LIKE ${marker}`).for('update');
      for (const row of candidates) {
        const updated = pseudonymizeBracketJson(row.bracketData, userId, label);
        if (updated !== null) await tx.update(table).set({ bracketData: updated }).where(eq(table.id, row.id));
      }
    }
    // Chaves locais do titular (formato `players`/`rounds`): o jogador humano da chave leva o nome.
    const owned = await tx.select({ id: tournaments.id, bracketData: tournaments.bracketData }).from(tournaments)
      .where(eq(tournaments.userId, userId)).for('update');
    for (const row of owned) {
      const updated = pseudonymizeBracketOwner(row.bracketData, label);
      if (updated !== null) await tx.update(tournaments).set({ bracketData: updated }).where(eq(tournaments.id, row.id));
    }

}

/**
 * Troca, numa chave de campeonato local (`BracketData`: `players`, `rounds[].matches[].p1/p2/winner`),
 * o nome do jogador humano (o primeiro de `players`, que é o dono da chave) por "Conta removida".
 * Os identificadores de jogador da chave são locais (também há personagens da máquina): só o
 * jogador humano é tocado, e ids, placares, vencedores e rodadas ficam como estão.
 * Devolve o JSON novo, ou null se nada mudou (ou não é uma chave nesse formato).
 */
export function pseudonymizeBracketOwner(json: string | null, label = REMOVED_ACCOUNT_NAME): string | null {
  if (!json) return null;
  let root: any;
  try { root = JSON.parse(json); } catch { return null; }
  const humanId = Array.isArray(root?.players) ? root.players[0]?.id : undefined;
  if (typeof humanId !== 'number') return null;
  let changed = false;
  const walk = (node: unknown) => {
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (!node || typeof node !== 'object') return;
    const obj = node as Record<string, unknown>;
    if (obj.id === humanId && typeof obj.name === 'string' && 'avatar' in obj && obj.name !== label) { obj.name = label; changed = true; }
    Object.values(obj).forEach(walk);
  };
  walk(root);
  return changed ? JSON.stringify(root) : null;
}

/**
 * Chave de torneio pronta para gravar, sem o nome de contas que já saíram. Quem grava a chave a
 * partir de um JSON carregado ANTES de uma exclusão de conta passa por aqui, dentro da própria
 * transação: o nome pseudonimizado já persistido não volta. Uma conta "saiu" nos dois casos:
 * desativada (com histórico financeiro, `loginMethod = removida`) ou fisicamente apagada (sem
 * histórico: a linha não existe mais; os ids nunca são reaproveitados). Para chaves locais
 * (`tournaments`), `ownerUserId` é o dono da chave: se ele saiu, o jogador humano da chave também.
 * Só mexe em nomes; resultados, pontos e a estrutura da chave ficam como estão.
 */
export async function redactRemovedPlayersInBracket(tx: any, bracketJson: string, opts: { ownerUserId?: number } = {}): Promise<string> {
  const ids = new Set<number>();
  for (const m of Array.from(bracketJson.matchAll(/"(?:p1UserId|p2UserId|winnerId|userId)":\s*(\d+)/g))) {
    const id = Number(m[1]);
    if (id > 0) ids.add(id);
  }
  if (opts.ownerUserId) ids.add(opts.ownerUserId);
  if (ids.size === 0) return bracketJson;
  // Leitura sem trava de propósito: travar a conta aqui, com a chave já travada, inverteria a
  // ordem de trava da exclusão (conta, depois chave) e abriria um deadlock.
  const found: Array<{ id: number; loginMethod: string | null }> = await tx.select({ id: users.id, loginMethod: users.loginMethod })
    .from(users).where(inArray(users.id, Array.from(ids)));
  const alive = new Map(found.map(u => [u.id, u.loginMethod]));
  const gone = (id: number) => !alive.has(id) || alive.get(id) === REMOVED_ACCOUNT_LOGIN_METHOD;
  let out = bracketJson;
  for (const id of Array.from(ids)) {
    if (!gone(id)) continue;
    out = pseudonymizeBracketJson(out, id, REMOVED_ACCOUNT_NAME) ?? out;
  }
  if (opts.ownerUserId && gone(opts.ownerUserId)) out = pseudonymizeBracketOwner(out) ?? out;
  return out;
}

/**
 * Exclui a conta de um usuário (admin), numa transação só: ou tudo é feito, ou nada.
 *
 * - Sem histórico financeiro: apaga a conta e os dados dela.
 * - Com histórico financeiro: NÃO apaga. A conta é desativada (sem e-mail, senha, telefone,
 *   login nem sessões) e os dados pessoais são apagados ou trocados por "Conta removida" em
 *   todas as tabelas que guardam o nome ou o e-mail do titular. Pix, extrato, saldo e compras
 *   ficam, ligados à conta desativada. As chaves estrangeiras desses registros têm
 *   `ON DELETE CASCADE`, então um DELETE da conta os levaria junto.
 *
 * Inventário dos dados pessoais no caso com histórico financeiro:
 *   apagados: partidas do titular, tokens de e-mail e de senha, pedidos de recuperação de senha
 *   (pelo e-mail), inscrições push, notificações, consentimento de WhatsApp, data de nascimento,
 *   foto de perfil (aqui, o vínculo; o arquivo, no disco da VPS, pela varredura de avatarStorage.ts),
 *   amizades, convites e mensagens de chat que ele enviou;
 *   pseudonimizados (nome → "Conta removida", o resultado continua para os outros jogadores):
 *   salas online, partidas online, jogadores de partidas e torneios online, mesas presenciais,
 *   chaves de torneio (`bracketData`) e o nome de quem rodou a autoverificação de regras;
 *   conservados, com justificativa: histórico financeiro (comprovação e conciliação), resultados
 *   de partidas e torneios de outros jogadores (já sem o nome) e o estado de partida em andamento
 *   (`activeOnlineGames.stateJson`, descartado pelo ciclo de vida da própria partida).
 *   Enquanto a linha da conta existir, é desativação com pseudonimização, não anonimização integral.
 *
 * A linha da conta fica travada (`FOR UPDATE`) durante a decisão: um crédito Pix que
 * chegue ao mesmo tempo espera o fim da transação e, se a conta foi apagada, falha na
 * chave estrangeira em vez de deixar um registro financeiro órfão. Operações financeiras novas e a
 * data de nascimento conferem a conta com trava compartilhada na própria transação
 * (`assertAccountActiveInTx`); a edição do perfil e a troca de foto, com a linha travada.
 */
export async function deleteUserById(userId: number, options: DeleteUserOptions = {}): Promise<DeleteUserResult> {
  const db = await getDb();
  if (!db) throw new Error('Database not available');

  const result = await db.transaction(async tx => {
    const [locked] = await tx.select({ id: users.id, email: users.email, role: users.role, openId: users.openId }).from(users)
      .where(eq(users.id, userId)).limit(1).for('update');
    // Só quem passa `confirmar` (a limpeza de contas de teste) vê isto: com a conta já travada e antes de qualquer
    // escrita, ela confere se a conta ainda é a que foi aprovada. Recusa = nada é alterado. O painel de
    // administrador chama sem opções e segue exatamente como antes.
    if (options.confirmar && !options.confirmar(locked ?? null)) throw new UserDeletionRefusedError();
    if (!locked) return { mode: 'deleted' as const };

    const exists = async (table: any, where: any) =>
      (await tx.select({ one: sql<number>`1` }).from(table).where(where).limit(1)).length > 0;
    const hasFinancialHistory =
      (await exists(pixPayments, eq(pixPayments.userId, userId)))
      || (await exists(pilasTransactions, eq(pilasTransactions.userId, userId)))
      || (await exists(userPurchases, eq(userPurchases.userId, userId)))
      || (await exists(pilasBalance, and(
        eq(pilasBalance.userId, userId),
        or(sql`${pilasBalance.balance} <> 0`, sql`${pilasBalance.totalPurchased} <> 0`, sql`${pilasBalance.totalSpent} <> 0`),
      )));

    // Dados pessoais e de uso que não são registro financeiro.
    await tx.delete(matches).where(eq(matches.userId, userId));
    await tx.delete(emailVerificationTokens).where(eq(emailVerificationTokens.userId, userId));
    await tx.delete(passwordResetTokens).where(eq(passwordResetTokens.userId, userId));
    if (locked.email) await tx.delete(passwordResetJobs).where(eq(passwordResetJobs.email, locked.email));

    // Mensagens de chat e nomes em registros de outros jogadores valem nos dois caminhos: o chat
    // não tem chave estrangeira em cascata e os nomes ficam em tabelas que sobrevivem à conta.
    await tx.delete(roomChatMessages).where(eq(roomChatMessages.senderId, userId));
    // A data de nascimento é dado pessoal: some nos dois caminhos (no de conta apagada a cascata também levaria).
    await tx.delete(birthdayProfiles).where(eq(birthdayProfiles.userId, userId));
    await pseudonymizeUserRecords(tx, userId);

    if (!hasFinancialHistory) {
      await tx.delete(users).where(eq(users.id, userId));
      return { mode: 'deleted' as const };
    }

    await tx.delete(pushSubscriptions).where(eq(pushSubscriptions.userId, userId));
    await tx.delete(userNotifications).where(eq(userNotifications.userId, userId));
    await tx.delete(whatsappOffers).where(eq(whatsappOffers.userId, userId));
    await tx.delete(friendships).where(or(eq(friendships.requesterId, userId), eq(friendships.addresseeId, userId)));
    await tx.delete(friendGameInvites).where(or(eq(friendGameInvites.senderId, userId), eq(friendGameInvites.receiverId, userId)));

    await tx.update(users).set({
      name: REMOVED_ACCOUNT_NAME,
      email: null,
      phone: null,
      state: null,
      city: null,
      // Desvinculada, a foto deixa de ser servida na hora; no disco da VPS, a varredura de órfãs apaga o arquivo (avatarStorage.ts).
      avatarKey: null,
      passwordHash: null,
      openId: `removida-${userId}`,
      loginMethod: REMOVED_ACCOUNT_LOGIN_METHOD,
      googleLinked: false,
      failedLoginAttempts: 0,
      lockedUntil: null,
      emailVerifiedAt: null,
      role: 'user',
      sessionVersion: sql`${users.sessionVersion} + 1`,
    }).where(eq(users.id, userId));
    return { mode: 'anonymized' as const };
  });

  // O e-mail do pagador congelado nos Pix pendentes também é dado pessoal. Fica FORA da transação
  // de propósito: um crédito Pix em andamento segura a linha do pagamento e espera a linha da
  // conta; tocar nos pagamentos aqui, com a conta travada, faria os dois esperarem um pelo outro
  // (deadlock). A conta já está desativada e não aceita Pix novo, então nada recoloca o e-mail.
  if (result.mode === 'anonymized') {
    await scrubRemovedAccountPayerEmails().catch(error =>
      console.error('[Admin] Limpeza do e-mail do pagador adiada para a próxima conciliação:', erroParaLog(error)));
  }
  return result;
}

/**
 * Get match statistics (daily/weekly/monthly counts) for admin dashboard.
 */
export async function getMatchStats() {
  const db = await getDb();
  if (!db) return { daily: 0, weekly: 0, monthly: 0, total: 0, dailyChart: [] };
  try {
    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const weekStart = new Date(todayStart);
    weekStart.setDate(todayStart.getDate() - todayStart.getDay());
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);

    const result = await db.execute(sql`
      SELECT
        COUNT(*) as total,
        COUNT(CASE WHEN playedAt >= ${todayStart} THEN 1 END) as daily,
        COUNT(CASE WHEN playedAt >= ${weekStart} THEN 1 END) as weekly,
        COUNT(CASE WHEN playedAt >= ${monthStart} THEN 1 END) as monthly
      FROM matches
    `);
    const row = (Array.isArray(result) ? result[0] : (result as any).rows?.[0]) || {};

    // Last 14 days chart
    const chartResult = await db.execute(sql`
      SELECT DATE(playedAt) as day, COUNT(*) as cnt
      FROM matches
      WHERE playedAt >= DATE_SUB(CURDATE(), INTERVAL 14 DAY)
      GROUP BY DATE(playedAt)
      ORDER BY day ASC
    `);
    const dailyChart = Array.isArray(chartResult) ? chartResult : (chartResult as any).rows || [];

    return {
      daily: Number(row.daily || 0),
      weekly: Number(row.weekly || 0),
      monthly: Number(row.monthly || 0),
      total: Number(row.total || 0),
      dailyChart: dailyChart.map((r: any) => ({ day: String(r.day), count: Number(r.cnt) })),
    };
  } catch (error) {
    console.error('[Admin] getMatchStats error:', error);
    return { daily: 0, weekly: 0, monthly: 0, total: 0, dailyChart: [] };
  }
}

/** Conexão dedicada do pool, para consultas administrativas que precisam de sessão própria (fuso, retrato do banco). */
export async function getAdminConnection(): Promise<mysql.PoolConnection | null> {
  const database = await getDb();
  if (!database || !_pool) return null;
  return _pool.getConnection();
}

/**
 * Get top players by number of matches played (admin).
 */
export async function getTopPlayers(limit = 10) {
  const db = await getDb();
  if (!db) return [];
  try {
    const result = await db.execute(sql`
      SELECT 
        u.id, u.name, u.email, u.city, u.state,
        COUNT(m.id) as totalMatches,
        COUNT(CASE WHEN m.result = 'win' THEN 1 END) as wins,
        COUNT(CASE WHEN m.result = 'lose' THEN 1 END) as losses,
        ROUND(COUNT(CASE WHEN m.result = 'win' THEN 1 END) * 100.0 / NULLIF(COUNT(m.id), 0), 1) as winRate,
        MAX(m.playedAt) as lastPlayed
      FROM users u
      INNER JOIN matches m ON u.id = m.userId
      GROUP BY u.id
      ORDER BY totalMatches DESC
      LIMIT ${limit}
    `);
    return Array.isArray(result) ? result : (result as any).rows || [];
  } catch (error) {
    console.error('[Admin] getTopPlayers error:', error);
    return [];
  }
}

// ─── Sponsors CRUD ───────────────────────────────────────────────────────────

/**
 * List all sponsors (admin view — includes inactive).
 */
export async function listAllSponsors() {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(sponsors).orderBy(asc(sponsors.displayOrder), desc(sponsors.createdAt));
}

/**
 * List active sponsors only (public — for game banners).
 */
export async function listActiveSponsors() {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(sponsors).where(eq(sponsors.active, true)).orderBy(asc(sponsors.displayOrder));
}

/**
 * Get a single sponsor by ID.
 */
export async function getSponsorById(id: number) {
  const db = await getDb();
  if (!db) return undefined;
  const result = await db.select().from(sponsors).where(eq(sponsors.id, id)).limit(1);
  return result.length > 0 ? result[0] : undefined;
}

/**
 * Create a new sponsor.
 */
export async function createSponsor(data: Omit<InsertSponsor, 'id' | 'createdAt' | 'updatedAt'>) {
  const db = await getDb();
  if (!db) throw new Error('Database not available');
  const result = await db.insert(sponsors).values(data);
  return result;
}

/**
 * Update an existing sponsor.
 */
export async function updateSponsor(id: number, data: Partial<Omit<InsertSponsor, 'id' | 'createdAt' | 'updatedAt'>>) {
  const db = await getDb();
  if (!db) throw new Error('Database not available');
  await db.update(sponsors).set({ ...data, updatedAt: new Date() }).where(eq(sponsors.id, id));
}

/**
 * Delete a sponsor.
 */
export async function deleteSponsor(id: number) {
  const db = await getDb();
  if (!db) throw new Error('Database not available');
  await db.delete(sponsors).where(eq(sponsors.id, id));
}

// ─── Mural de recados ────────────────────────────────────────────────────────

/** Sem conexão com o banco é FALHA (lança), nunca "lista vazia": quem chama decide se esconde ou mostra o erro. */
async function muralDb() {
  const db = await getDb();
  if (!db) throw new Error('Database not available');
  return db;
}

/** Painel: todos os recados, do mais novo para o mais antigo (inclui desligados e vencidos). */
export async function listAllMuralNotices() {
  const db = await muralDb();
  return db.select().from(muralNotices).orderBy(desc(muralNotices.createdAt), desc(muralNotices.id));
}

/**
 * Home: os recados que valem em `today` (AAAA-MM-DD de Brasília; início e fim inclusivos), no máximo `limit`,
 * do mais novo para o mais antigo (desempate pelo id). Filtro e limite são feitos no banco, com o índice (active, endDate).
 */
export async function listPublicMuralNotices(today: string, limit: number) {
  const db = await muralDb();
  return db.select().from(muralNotices)
    .where(and(
      eq(muralNotices.active, true),
      or(isNull(muralNotices.startDate), lte(muralNotices.startDate, today)),
      or(isNull(muralNotices.endDate), gte(muralNotices.endDate, today)),
    ))
    .orderBy(desc(muralNotices.createdAt), desc(muralNotices.id))
    .limit(limit);
}

export async function createMuralNotice(data: Omit<InsertMuralNotice, 'id' | 'createdAt' | 'updatedAt'>) {
  const db = await muralDb();
  await db.insert(muralNotices).values(data);
}

/**
 * Edita um recado de forma atômica: dentro de uma transação, trava a linha (SELECT ... FOR UPDATE), entrega o estado
 * ATUAL a `buildPatch` (que valida e devolve o que mudar; pode lançar para recusar) e grava. Duas edições ao mesmo tempo
 * no mesmo recado passam uma de cada vez, e a segunda já enxerga o que a primeira gravou.
 * Devolve false se o recado não existe.
 */
export async function updateMuralNoticeAtomic(
  id: number,
  buildPatch: (current: MuralNotice) => Partial<Omit<InsertMuralNotice, 'id' | 'createdAt' | 'updatedAt' | 'authorId'>> | Promise<Partial<Omit<InsertMuralNotice, 'id' | 'createdAt' | 'updatedAt' | 'authorId'>>>,
): Promise<boolean> {
  const db = await muralDb();
  return db.transaction(async tx => {
    const [current] = await tx.select().from(muralNotices).where(eq(muralNotices.id, id)).limit(1).for('update');
    if (!current) return false;
    const patch = await buildPatch(current);
    await tx.update(muralNotices).set({ ...patch, updatedAt: new Date() }).where(eq(muralNotices.id, id));
    return true;
  });
}

export async function deleteMuralNotice(id: number) {
  const db = await muralDb();
  const [result] = await db.delete(muralNotices).where(eq(muralNotices.id, id));
  return (result as { affectedRows?: number }).affectedRows ?? 0;
}

// ─── Aniversariantes ─────────────────────────────────────────────────────────

/** Sem conexão com o banco é FALHA (lança), nunca "ninguém faz aniversário". */
async function birthdayDb() {
  const db = await getDb();
  if (!db) throw new Error('Database not available');
  return db;
}

export async function getBirthdayProfile(userId: number) {
  const db = await birthdayDb();
  const [row] = await db.select().from(birthdayProfiles).where(eq(birthdayProfiles.userId, userId)).limit(1);
  return row ?? null;
}

/**
 * Grava (ou troca) a data e a autorização do próprio jogador. A autorização só vale com a data; `consentAt` marca quando foi dada.
 * Conta excluída com o pedido já em curso: nada é gravado (`AccountInactiveError`).
 */
export async function saveBirthdayProfile(userId: number, birthDate: string, showOnMural: boolean) {
  const db = await birthdayDb();
  const consentAt = showOnMural ? new Date() : null;
  await db.transaction(async tx => {
    // A conta primeiro, a data depois: a mesma ordem de travas da exclusão.
    await assertAccountActiveInTx(tx, userId);
    await tx.insert(birthdayProfiles).values({ userId, birthDate, showOnMural, consentAt })
      .onDuplicateKeyUpdate({ set: { birthDate, showOnMural, consentAt, updatedAt: new Date() } });
  });
}

export async function deleteBirthdayProfile(userId: number) {
  const db = await birthdayDb();
  const [result] = await db.delete(birthdayProfiles).where(eq(birthdayProfiles.userId, userId));
  return (result as { affectedRows?: number }).affectedRows ?? 0;
}

/**
 * Quem autorizou, é maior de idade em `adultCutoff` (data de nascimento no máximo igual a ela) e comemora em um dos
 * `days`. Cada dia é a lista dos MM-DD de quem comemora nele (nos anos sem dia 29, 02-28 e 02-29 juntos). A ordem de
 * `days` é a preferência quando há mais gente do que `limit`; no mesmo dia todos têm a mesma vez, e o desempate é só a
 * conta mais antiga. Devolve só o nome da conta e a data (o primeiro nome é tirado depois, em birthdayRules).
 */
export async function listWeekBirthdayRows(days: string[][], adultCutoff: string, limit: number) {
  const monthDays = days.flat();
  if (!monthDays.length) return [];
  const db = await birthdayDb();
  const monthDay = sql<string>`DATE_FORMAT(${birthdayProfiles.birthDate}, '%m-%d')`;
  const turns = days.flatMap((group, turn) => group.map(md => sql`WHEN ${md} THEN ${turn}`));
  return db.select({ name: users.name, birthDate: birthdayProfiles.birthDate })
    .from(birthdayProfiles)
    .innerJoin(users, eq(users.id, birthdayProfiles.userId))
    .where(and(
      eq(birthdayProfiles.showOnMural, true),
      lte(birthdayProfiles.birthDate, adultCutoff),
      inArray(monthDay, monthDays),
    ))
    .orderBy(sql`CASE ${monthDay} ${sql.join(turns, sql` `)} END`, asc(birthdayProfiles.userId))
    .limit(limit);
}

/** Painel: quantas pessoas informaram a data e quantas autorizaram aparecer. Só números. */
export async function countBirthdayProfiles() {
  const db = await birthdayDb();
  const [row] = await db.select({
    registered: sql<number>`COUNT(*)`,
    visible: sql<number>`COALESCE(SUM(${birthdayProfiles.showOnMural}), 0)`,
  }).from(birthdayProfiles);
  return { registered: Number(row?.registered ?? 0), visible: Number(row?.visible ?? 0) };
}

/**
 * Record a sponsor event (impression or click).
 * Upserts a daily aggregate row per sponsor+eventType.
 */
export async function recordSponsorEvent(sponsorId: number, eventType: 'impression' | 'click') {
  const db = await getDb();
  if (!db) throw new Error('Database not available');
  // Dia de Brasília, o mesmo da vigência das campanhas (P3-002 da auditoria de 2026-12-07).
  const today = brToday();
  // Try to increment existing row
  const existing = await db.select().from(sponsorEvents)
    .where(and(
      eq(sponsorEvents.sponsorId, sponsorId),
      eq(sponsorEvents.eventType, eventType),
      eq(sponsorEvents.eventDate, today)
    )).limit(1);
  if (existing.length > 0) {
    await db.update(sponsorEvents)
      .set({ count: sql`${sponsorEvents.count} + 1` })
      .where(eq(sponsorEvents.id, existing[0].id));
  } else {
    await db.insert(sponsorEvents).values({ sponsorId, eventType, eventDate: today, count: 1 });
  }
}

/**
 * Get sponsor metrics (impressions, clicks, CTR) for all sponsors.
 * Optionally filter by date range.
 */
export async function getSponsorMetrics(fromDate?: string, toDate?: string) {
  const db = await getDb();
  if (!db) throw new Error('Database not available');
  const conditions = [];
  if (fromDate) conditions.push(sql`${sponsorEvents.eventDate} >= ${fromDate}`);
  if (toDate) conditions.push(sql`${sponsorEvents.eventDate} <= ${toDate}`);
  const whereClause = conditions.length > 0 ? and(...conditions) : undefined;
  const rows = await db.select({
    sponsorId: sponsorEvents.sponsorId,
    eventType: sponsorEvents.eventType,
    total: sql<number>`SUM(${sponsorEvents.count})`.as('total'),
  }).from(sponsorEvents)
    .where(whereClause)
    .groupBy(sponsorEvents.sponsorId, sponsorEvents.eventType);
  return rows;
}

/**
 * Get daily breakdown of sponsor events for a specific sponsor.
 */
export async function getSponsorDailyMetrics(sponsorId: number, fromDate?: string, toDate?: string) {
  const db = await getDb();
  if (!db) throw new Error('Database not available');
  const conditions = [eq(sponsorEvents.sponsorId, sponsorId)];
  if (fromDate) conditions.push(sql`${sponsorEvents.eventDate} >= ${fromDate}`);
  if (toDate) conditions.push(sql`${sponsorEvents.eventDate} <= ${toDate}`);
  const rows = await db.select().from(sponsorEvents)
    .where(and(...conditions))
    .orderBy(sponsorEvents.eventDate);
  return rows;
}

/**
 * Get today's impression count for a specific sponsor.
 */
export async function getTodayImpressions(sponsorId: number): Promise<number> {
  const db = await getDb();
  if (!db) return 0;
  const today = brToday(); // dia de Brasília, como em recordSponsorEvent
  const rows = await db.select({ count: sponsorEvents.count })
    .from(sponsorEvents)
    .where(and(
      eq(sponsorEvents.sponsorId, sponsorId),
      eq(sponsorEvents.eventType, 'impression'),
      eq(sponsorEvents.eventDate, today)
    ));
  return rows.length > 0 ? rows[0].count : 0;
}

// ─── Histórico administrativo das regras ─────────────────────────────────────

export type RulesTestFailureRecord = {
  title: string;
  group: string;
  detail?: string;
};

export type RulesTestExecutionInput = {
  status: 'passed' | 'failed';
  passedChecks: number;
  totalChecks: number;
  failedChecks: RulesTestFailureRecord[];
  executedById?: number;
  executedByName?: string | null;
};

export type RulesTestExecutionHistoryRow = mysql.RowDataPacket & {
  id: number;
  status: 'passed' | 'failed';
  passedChecks: number;
  totalChecks: number;
  failedChecksJson: string;
  executedById: number | null;
  executedByName: string | null;
  ownerNotified: number | boolean;
  createdAt: Date | string;
};

/** Persiste cada execução para auditoria; devolve null em testes sem banco. */
export async function recordRulesTestExecution(input: RulesTestExecutionInput): Promise<number | null> {
  const db = await getDb();
  if (!db || !_pool) return null;
  const [result] = await _pool.execute<mysql.ResultSetHeader>(
    `INSERT INTO rulesTestExecutions
      (status, passedChecks, totalChecks, failedChecksJson, executedById, executedByName)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      input.status,
      input.passedChecks,
      input.totalChecks,
      JSON.stringify(input.failedChecks),
      input.executedById ?? null,
      input.executedByName ?? null,
    ],
  );
  return Number(result.insertId || 0) || null;
}

/** Registra se o alerta enviado ao proprietário do projeto foi aceito pelo serviço. */
export async function setRulesTestExecutionOwnerNotification(executionId: number, delivered: boolean): Promise<void> {
  const db = await getDb();
  if (!db || !_pool) return;
  await _pool.execute(
    `UPDATE rulesTestExecutions SET ownerNotified = ? WHERE id = ?`,
    [delivered, executionId],
  );
}

/** Retorna as execuções administrativas mais recentes, primeiro as mais novas. */
export async function listRecentRulesTestExecutions(limit = 15): Promise<RulesTestExecutionHistoryRow[]> {
  const db = await getDb();
  if (!db || !_pool) return [];
  const safeLimit = Math.min(Math.max(Math.floor(limit), 1), 50);
  const [rows] = await _pool.query<RulesTestExecutionHistoryRow[]>(
    `SELECT id, status, passedChecks, totalChecks, failedChecksJson, executedById,
            executedByName, ownerNotified, createdAt
       FROM rulesTestExecutions
      ORDER BY createdAt DESC, id DESC
      LIMIT ?`,
    [safeLimit],
  );
  return rows;
}

/** Obtém uma execução específica para a exportação do diagnóstico administrativo. */
export async function getRulesTestExecution(executionId: number): Promise<RulesTestExecutionHistoryRow | null> {
  const db = await getDb();
  if (!db || !_pool) return null;
  const [rows] = await _pool.query<RulesTestExecutionHistoryRow[]>(
    `SELECT id, status, passedChecks, totalChecks, failedChecksJson, executedById,
            executedByName, ownerNotified, createdAt
       FROM rulesTestExecutions
      WHERE id = ?
      LIMIT 1`,
    [executionId],
  );
  return rows[0] ?? null;
}

// ─── Pilas (Moeda Virtual) ──────────────────────────────────────────────────

/**
 * Get or create a user's pilas balance.
 */
export async function getPilasBalance(userId: number): Promise<number> {
  const db = await getDb();
  if (!db) return 0;
  const rows = await db.select({ balance: pilasBalance.balance })
    .from(pilasBalance)
    .where(eq(pilasBalance.userId, userId))
    .limit(1);
  if (rows.length > 0) return rows[0].balance;
  // Create initial balance
  await db.insert(pilasBalance).values({ userId, balance: 0, totalPurchased: 0, totalSpent: 0 });
  return 0;
}

/**
 * Credit pilas to a user (purchase or reward).
 * Returns the new balance.
 */
export async function creditPilas(userId: number, amount: number, description: string, referenceId?: string): Promise<number> {
  const db = await getDb();
  if (!db) throw new Error('Database not available');
  if (amount <= 0) throw new Error('Credit amount must be positive');

  // Ensure balance row exists
  await getPilasBalance(userId);

  // Update balance
  await db.update(pilasBalance)
    .set({
      balance: sql`${pilasBalance.balance} + ${amount}`,
      totalPurchased: sql`${pilasBalance.totalPurchased} + ${amount}`,
    })
    .where(eq(pilasBalance.userId, userId));

  // Get new balance
  const rows = await db.select({ balance: pilasBalance.balance })
    .from(pilasBalance)
    .where(eq(pilasBalance.userId, userId))
    .limit(1);
  const newBalance = rows[0]?.balance ?? amount;

  // Record transaction
  await db.insert(pilasTransactions).values({
    userId,
    type: 'purchase',
    amount,
    description,
    referenceId: referenceId ?? null,
    balanceAfter: newBalance,
  });

  return newBalance;
}

type PilasTx = Parameters<Parameters<NonNullable<Awaited<ReturnType<typeof getDb>>>["transaction"]>[0]>[0];

/**
 * Débito dentro de uma transação já aberta. A linha do saldo fica travada
 * (`FOR UPDATE`) e o débito só acontece se o saldo cobrir o valor: duas compras ao
 * mesmo tempo são tratadas uma de cada vez, e nenhuma compra deixa o saldo negativo.
 * Saldo negativo só existe por estorno (a dívida), e ele também recusa a compra.
 */
async function debitPilasInTx(tx: PilasTx, userId: number, amount: number, description: string, referenceId?: string) {
  const [locked] = await tx.select({ balance: pilasBalance.balance })
    .from(pilasBalance)
    .where(eq(pilasBalance.userId, userId))
    .limit(1)
    .for('update');
  const currentBalance = locked?.balance ?? 0;
  if (!locked || currentBalance < amount) {
    throw new Error(`Saldo insuficiente: ${currentBalance} pilas disponíveis, ${amount} necessárias`);
  }
  const [updated] = await tx.update(pilasBalance)
    .set({
      balance: sql`${pilasBalance.balance} - ${amount}`,
      totalSpent: sql`${pilasBalance.totalSpent} + ${amount}`,
    })
    .where(and(eq(pilasBalance.userId, userId), gte(pilasBalance.balance, amount)));
  if ((updated as unknown as { affectedRows?: number }).affectedRows !== 1) {
    throw new Error(`Saldo insuficiente: ${currentBalance} pilas disponíveis, ${amount} necessárias`);
  }
  const newBalance = currentBalance - amount;
  const [inserted] = await tx.insert(pilasTransactions).values({
    userId,
    type: 'spend',
    amount: -amount,
    description,
    referenceId: referenceId ?? null,
    balanceAfter: newBalance,
  });
  return { newBalance, transactionId: (inserted as unknown as { insertId?: number }).insertId ?? null };
}

/**
 * Debit pilas from a user (spend).
 * Returns the new balance or throws if insufficient funds. Saldo, travamento e extrato
 * ficam numa transação só.
 */
export async function debitPilas(userId: number, amount: number, description: string, referenceId?: string): Promise<number> {
  const db = await getDb();
  if (!db) throw new Error('Database not available');
  if (amount <= 0) throw new Error('Debit amount must be positive');
  // Garante a linha do saldo antes de travá-la.
  await getPilasBalance(userId);
  return db.transaction(async tx => (await debitPilasInTx(tx, userId, amount, description, referenceId)).newBalance);
}

/**
 * Get transaction history for a user.
 */
export async function getPilasTransactions(userId: number, limit = 50) {
  const db = await getDb();
  if (!db) return [];
  return db.select()
    .from(pilasTransactions)
    .where(eq(pilasTransactions.userId, userId))
    .orderBy(desc(pilasTransactions.createdAt))
    .limit(limit);
}

/**
 * List active pilas packages.
 */
export async function listPilasPackages() {
  const db = await getDb();
  if (!db) return [];
  return db.select()
    .from(pilasPackages)
    .where(eq(pilasPackages.active, true))
    .orderBy(asc(pilasPackages.displayOrder));
}

/**
 * Get a pilas package by ID.
 */
export async function getPilasPackageById(id: number) {
  const db = await getDb();
  if (!db) return undefined;
  const rows = await db.select().from(pilasPackages).where(eq(pilasPackages.id, id)).limit(1);
  return rows[0];
}

/**
 * Create a Pix payment record.
 */
export async function createPixPaymentRecord(data: {
  userId: number;
  packageId: number;
  mpPaymentId: string;
  amountCents: number;
  pilasToCredit: number;
  qrCode: string | null;
  qrCodeBase64: string | null;
  ticketUrl: string | null;
  expiresAt: Date;
}) {
  const db = await getDb();
  if (!db) throw new Error('Database not available');
  await db.insert(pixPayments).values({
    userId: data.userId,
    packageId: data.packageId,
    mpPaymentId: data.mpPaymentId,
    status: 'pending',
    amountCents: data.amountCents,
    pilasToCredit: data.pilasToCredit,
    credited: false,
    qrCode: data.qrCode,
    qrCodeBase64: data.qrCodeBase64,
    ticketUrl: data.ticketUrl,
    expiresAt: data.expiresAt,
  });
}

/** Pix em aberto por jogador e pacote: o valor que vai em `pixPayments.openSlot`. */
export const pixOpenSlot = (userId: number, packageId: number) => `${userId}:${packageId}`;

/** Duração de um Pix, do registro da intenção ao vencimento. */
export const PIX_EXPIRATION_MINUTES = 30;

function isDuplicateKeyError(error: unknown): boolean {
  const e = error as { code?: string; errno?: number; cause?: { code?: string; errno?: number } } | undefined;
  return e?.code === 'ER_DUP_ENTRY' || e?.errno === 1062 || e?.cause?.code === 'ER_DUP_ENTRY' || e?.cause?.errno === 1062;
}

/** A conta foi excluída (apagada ou só desativada), ou a sessão que fez o pedido deixou de valer, antes da gravação. */
export class AccountInactiveError extends Error {
  constructor() {
    super('Conta removida ou sessão encerrada');
    this.name = 'AccountInactiveError';
  }
}

/** Marca deixada em `users.loginMethod` por `deleteUserById` quando a conta é desativada com pseudonimização. */
export const REMOVED_ACCOUNT_LOGIN_METHOD = 'removida';

/**
 * Confere, DENTRO da transação que vai registrar uma operação financeira nova (ou a data de nascimento), que a
 * conta existe, não foi desativada e (quando informado) ainda está na mesma versão de sessão do pedido
 * autenticado. A linha da conta é lida com trava compartilhada: a desativação (`FOR UPDATE`)
 * espera esta transação terminar, e um pedido que já vinha em andamento depois dela vê a conta
 * removida (ou a versão da sessão mudada) e é recusado.
 */
async function assertAccountActiveInTx(tx: any, userId: number, expectedSessionVersion?: number) {
  const [row] = await tx.select({
    loginMethod: users.loginMethod,
    sessionVersion: users.sessionVersion,
  }).from(users).where(eq(users.id, userId)).limit(1).for('share');
  if (!row || row.loginMethod === REMOVED_ACCOUNT_LOGIN_METHOD) throw new AccountInactiveError();
  if (expectedSessionVersion !== undefined && (row.sessionVersion ?? 0) !== expectedSessionVersion) throw new AccountInactiveError();
}

/**
 * Registra a intenção de compra de um Pix ANTES de falar com o Mercado Pago, e a reutiliza
 * enquanto o Pix estiver em aberto: no máximo um Pix aberto por jogador e pacote (índice
 * único em `openSlot`). Duplo clique, nova tentativa depois de uma resposta perdida e
 * pedidos simultâneos recebem a mesma intenção, que carrega a chave de idempotência
 * estável (`intentKey`) e o corpo da solicitação congelado (descrição e e-mail do pagador).
 * Devolve `created: true` só para quem registrou a intenção.
 *
 * Um Pix aberto já vencido, ou de um pacote cujo preço ou quantidade mudou depois, é
 * liberado (o registro continua, e ainda pode ser creditado se for pago) e uma intenção
 * nova é aberta. Um Pix pendente criado antes desta versão (sem `openSlot`) e ainda dentro do
 * prazo é reaproveitado, para não gerar um segundo Pix do mesmo pacote durante a transição.
 *
 * Conta removida, ou sessão que não vale mais, não registra intenção nova (`AccountInactiveError`).
 */
export async function openPixIntent(params: {
  userId: number;
  packageId: number;
  amountCents: number;
  pilasToCredit: number;
  description?: string;
  payerEmail?: string;
  /** Versão da sessão que fez o pedido; recusa o pedido se a conta já está em outra. */
  sessionVersion?: number;
}) {
  const db = await getDb();
  if (!db) throw new Error('Database not available');
  const slot = pixOpenSlot(params.userId, params.packageId);

  for (let attempt = 0; attempt < 4; attempt++) {
    // Pix pendente de antes desta versão (sem openSlot) e ainda válido: ocupa a vaga e é devolvido.
    const legacy = await claimLegacyPendingPix(params, slot);
    if (legacy) return { payment: legacy, created: false };
    const expiresAt = new Date(Date.now() + PIX_EXPIRATION_MINUTES * 60_000);
    expiresAt.setMilliseconds(0); // a coluna guarda segundos: o que vai ao Mercado Pago é o que fica gravado
    try {
      const created = await db.transaction(async tx => {
        await assertAccountActiveInTx(tx, params.userId, params.sessionVersion);
        const [res] = await tx.insert(pixPayments).values({
          userId: params.userId,
          packageId: params.packageId,
          mpPaymentId: null,
          intentKey: randomUUID(),
          openSlot: slot,
          status: 'pending',
          amountCents: params.amountCents,
          pilasToCredit: params.pilasToCredit,
          credited: false,
          expiresAt,
          requestDescription: params.description?.slice(0, 255) ?? null,
          payerEmail: params.payerEmail?.slice(0, 320) ?? null,
        });
        const [row] = await tx.select().from(pixPayments).where(eq(pixPayments.id, Number(res.insertId))).limit(1);
        return row;
      });
      return { payment: created, created: true };
    } catch (error) {
      if (!isDuplicateKeyError(error)) throw error;
    }
    const [existing] = await db.select().from(pixPayments).where(eq(pixPayments.openSlot, slot)).limit(1);
    if (!existing) continue; // liberado entre a tentativa e a leitura
    const stale = (existing.expiresAt !== null && existing.expiresAt.getTime() <= Date.now())
      || existing.amountCents !== params.amountCents
      || existing.pilasToCredit !== params.pilasToCredit;
    if (!stale) return { payment: existing, created: false };
    await db.update(pixPayments).set({ openSlot: null })
      .where(and(eq(pixPayments.id, existing.id), eq(pixPayments.openSlot, slot)));
  }
  throw new Error('Não foi possível registrar a intenção de pagamento');
}

/**
 * Pix pendente de antes da intenção persistida (sem `intentKey`/`openSlot`) ainda válido: ocupa a vaga e é devolvido.
 * Tudo numa transação: confere conta ativa e versão da sessão (como a criação), trava a linha e só adota se ela
 * continua pendente e sem vaga no momento da atualização; devolve a linha efetivamente gravada.
 */
async function claimLegacyPendingPix(params: { userId: number; packageId: number; amountCents: number; pilasToCredit: number; sessionVersion?: number }, slot: string) {
  const db = await getDb();
  if (!db) return undefined;
  try {
    return await db.transaction(async tx => {
      await assertAccountActiveInTx(tx, params.userId, params.sessionVersion);
      const [legacy] = await tx.select().from(pixPayments).where(and(
        eq(pixPayments.userId, params.userId),
        eq(pixPayments.packageId, params.packageId),
        eq(pixPayments.status, 'pending'),
        isNotNull(pixPayments.mpPaymentId),
        isNull(pixPayments.intentKey),
        isNull(pixPayments.openSlot),
        eq(pixPayments.amountCents, params.amountCents),
        eq(pixPayments.pilasToCredit, params.pilasToCredit),
        gt(pixPayments.expiresAt, new Date()),
      )).orderBy(desc(pixPayments.id)).limit(1).for('update');
      if (!legacy) return undefined;
      const [res] = await tx.update(pixPayments).set({ openSlot: slot }).where(and(
        eq(pixPayments.id, legacy.id),
        eq(pixPayments.status, 'pending'),
        isNull(pixPayments.openSlot),
        isNull(pixPayments.intentKey),
      ));
      if (!res || (res as any).affectedRows !== 1) return undefined;
      const [saved] = await tx.select().from(pixPayments).where(eq(pixPayments.id, legacy.id)).limit(1);
      return saved?.status === 'pending' && saved.openSlot === slot ? saved : undefined;
    });
  } catch (error) {
    if (!isDuplicateKeyError(error)) throw error;
    return undefined;
  }
}

/** Dados do pagamento externo que a intenção ainda não tem (QR Code, copia e cola, página de pagamento). */
type PixPaymentData = {
  qrCode?: string | null;
  qrCodeBase64?: string | null;
  ticketUrl?: string | null;
};

/**
 * Completa os dados de pagamento que faltam numa intenção JÁ ligada a este pagamento externo:
 * só preenche o que está vazio (nunca sobrescreve um dado válido) e não mexe em status, crédito
 * nem vaga. Apaga o e-mail do pagador congelado na intenção, que só servia para a solicitação.
 * Devolve a linha, ou undefined se a intenção não está ligada a este pagamento.
 */
export async function completePixPaymentData(intentId: number, mpPaymentId: string, data: PixPaymentData) {
  const db = await getDb();
  if (!db) throw new Error('Database not available');
  const fill = (column: any, value: string | null | undefined) =>
    value ? sql`COALESCE(NULLIF(${column}, ''), ${value})` : undefined;
  const set: Record<string, unknown> = { payerEmail: null };
  const qrCode = fill(pixPayments.qrCode, data.qrCode);
  const qrCodeBase64 = fill(pixPayments.qrCodeBase64, data.qrCodeBase64);
  const ticketUrl = fill(pixPayments.ticketUrl, data.ticketUrl);
  if (qrCode) set.qrCode = qrCode;
  if (qrCodeBase64) set.qrCodeBase64 = qrCodeBase64;
  if (ticketUrl) set.ticketUrl = ticketUrl;
  await db.update(pixPayments).set(set).where(and(eq(pixPayments.id, intentId), eq(pixPayments.mpPaymentId, mpPaymentId)));
  const [row] = await db.select().from(pixPayments).where(eq(pixPayments.id, intentId)).limit(1);
  return row && row.mpPaymentId === mpPaymentId ? row : undefined;
}

/**
 * Grava o pagamento criado no Mercado Pago na intenção registrada. Liga o identificador uma
 * vez só; se a intenção já tem ESTE pagamento (um aviso ou a conciliação chegou antes da
 * resposta da criação) completa os dados que faltam, sem sobrescrever nem mexer em status; com
 * outro pagamento, recusa.
 */
export async function attachPixPayment(intentId: number, mp: {
  paymentId: string;
  qrCode: string | null;
  qrCodeBase64: string | null;
  ticketUrl: string | null;
  expiresAt?: Date;
}) {
  const db = await getDb();
  if (!db) throw new Error('Database not available');
  await db.update(pixPayments).set({ mpPaymentId: mp.paymentId })
    .where(and(eq(pixPayments.id, intentId), isNull(pixPayments.mpPaymentId)));
  const [row] = await db.select().from(pixPayments).where(eq(pixPayments.id, intentId)).limit(1);
  if (!row) throw new Error('Intenção de pagamento não encontrada');
  if (row.mpPaymentId !== mp.paymentId) {
    throw new Error(`Intenção ${intentId} já está ligada ao pagamento ${row.mpPaymentId}, não ao ${mp.paymentId}`);
  }
  return (await completePixPaymentData(intentId, mp.paymentId, mp)) ?? row;
}

/** Relê uma intenção (usado por quem espera outra requisição concluir o pagamento). */
export async function getPixPaymentById(id: number) {
  const db = await getDb();
  if (!db) return undefined;
  const [row] = await db.select().from(pixPayments).where(eq(pixPayments.id, id)).limit(1);
  return row;
}

/** Anota numa intenção uma divergência que a conciliação não resolve sozinha (para o admin tratar). */
export async function flagPixReview(intentId: number, note: string) {
  const db = await getDb();
  if (!db) throw new Error('Database not available');
  await db.update(pixPayments).set({ needsReview: true, reviewNote: note.slice(0, 255) }).where(eq(pixPayments.id, intentId));
}

/** Intenções com divergência anotada, para o painel do admin. */
export async function listPixReviewItems(limit = 100) {
  const db = await getDb();
  if (!db) return [];
  return db.select({
    id: pixPayments.id,
    userId: pixPayments.userId,
    mpPaymentId: pixPayments.mpPaymentId,
    intentKey: pixPayments.intentKey,
    status: pixPayments.status,
    credited: pixPayments.credited,
    amountCents: pixPayments.amountCents,
    reviewNote: pixPayments.reviewNote,
    createdAt: pixPayments.createdAt,
  }).from(pixPayments).where(eq(pixPayments.needsReview, true)).orderBy(desc(pixPayments.id)).limit(limit);
}

/** Dados do pagamento como o Mercado Pago informa, conferidos antes de creditar. */
export type RemotePixPayment = {
  id: string;
  status: string;
  /** Valor em reais, como `transaction_amount`. */
  amount: number | null;
  currency: string | null;
  /** `external_reference` do pagamento: a chave da intenção de compra que o criou. Só o que o Mercado Pago informou. */
  externalReference?: string | null;
  qrCode?: string | null;
  qrCodeBase64?: string | null;
  ticketUrl?: string | null;
};

/** Valor e moeda do pagamento externo conferem com a intenção? Devolve o motivo da recusa, ou null. */
export function pixAmountMismatch(local: { amountCents: number }, remote: Pick<RemotePixPayment, 'amount' | 'currency'>): string | null {
  if (remote.currency !== 'BRL') return `moeda ${remote.currency ?? 'ausente'}`;
  if (remote.amount === null || remote.amount === undefined || !Number.isFinite(remote.amount)) return 'valor ausente';
  if (Math.round(remote.amount * 100) !== local.amountCents) return `valor ${remote.amount} diferente de ${local.amountCents / 100}`;
  return null;
}

/**
 * Pagamento órfão: o Mercado Pago criou o pagamento, mas o identificador não chegou a ser
 * gravado. Liga o pagamento à intenção SÓ se o Mercado Pago informou a `external_reference`
 * e ela é exatamente a chave de uma intenção ainda sem pagamento, e se valor e moeda conferem.
 * Nada é presumido: referência ausente ou diferente, valor errado, intenção que já tem outro
 * pagamento ou pagamento já ligado a outra intenção não ligam nada (e as duas últimas
 * anotam divergência). Devolve a intenção ligada, ou undefined.
 */
export async function adoptOrphanPixPayment(remote: RemotePixPayment) {
  const db = await getDb();
  if (!db) throw new Error('Database not available');
  const reference = remote.externalReference;
  if (!reference) return undefined;
  const mpPaymentId = String(remote.id);
  const [intent] = await db.select().from(pixPayments).where(eq(pixPayments.intentKey, reference)).limit(1);
  if (!intent) return undefined;
  if (intent.mpPaymentId === mpPaymentId) return intent;
  if (intent.mpPaymentId) {
    await flagPixReview(intent.id, `Segundo pagamento ${mpPaymentId} com a referência da intenção, que já tem o ${intent.mpPaymentId}`);
    return undefined;
  }
  const mismatch = pixAmountMismatch(intent, remote);
  if (mismatch) {
    await flagPixReview(intent.id, `Pagamento ${mpPaymentId} com a referência da intenção, mas ${mismatch}`);
    return undefined;
  }
  try {
    await db.update(pixPayments).set({ mpPaymentId }).where(and(eq(pixPayments.id, intent.id), isNull(pixPayments.mpPaymentId)));
  } catch (error) {
    if (!isDuplicateKeyError(error)) throw error;
    await flagPixReview(intent.id, `Pagamento ${mpPaymentId} já está ligado a outra intenção`);
    return undefined;
  }
  const linked = await completePixPaymentData(intent.id, mpPaymentId, remote);
  return linked;
}

/**
 * Get a Pix payment by Mercado Pago payment ID.
 */
export async function getPixPaymentByMpId(mpPaymentId: string) {
  const db = await getDb();
  if (!db) return undefined;
  const rows = await db.select().from(pixPayments)
    .where(eq(pixPayments.mpPaymentId, mpPaymentId))
    .limit(1);
  return rows[0];
}

/**
 * Estado local que o status do Mercado Pago produz. `charged_back` (contestação) é
 * tratado como estorno; estados intermediários (`in_process`, `in_mediation`,
 * `authorized`) continuam pendentes.
 */
export function localPixStatus(status: string): 'pending' | 'approved' | 'rejected' | 'cancelled' | 'refunded' {
  if (status === 'approved') return 'approved';
  if (status === 'rejected') return 'rejected';
  if (status === 'cancelled') return 'cancelled';
  if (status === 'refunded' || status === 'charged_back') return 'refunded';
  return 'pending';
}

/**
 * Estados de onde cada status pode ser gravado. Estorno, recusa e cancelamento são
 * finais: uma aprovação que chegue atrasada não os desfaz nem credita Pilas.
 */
const PIX_ALLOWED_FROM = {
  approved: ['pending', 'approved'],
  refunded: ['pending', 'approved'],
  rejected: ['pending'],
  cancelled: ['pending'],
} as const;

/** Motivo para não creditar um pagamento aprovado, ou null se ele confere com o registro local. */
export function pixMismatch(local: { mpPaymentId: string; amountCents: number; intentKey?: string | null }, remote: RemotePixPayment): string | null {
  if (String(remote.id) !== local.mpPaymentId) return `identificador ${remote.id} diferente de ${local.mpPaymentId}`;
  if (local.intentKey && remote.externalReference && remote.externalReference !== local.intentKey) {
    return `referência externa ${remote.externalReference} diferente da intenção ${local.intentKey}`;
  }
  return pixAmountMismatch(local, remote);
}

/**
 * O que a gravação de um status do Mercado Pago produziu:
 * - `credited`: as Pilas foram creditadas agora;
 * - `already-credited`: já tinham sido creditadas (aviso repetido);
 * - `refunded`: o estorno foi gravado (e as Pilas debitadas, se tinham sido creditadas);
 * - `closed`: recusa ou cancelamento gravados;
 * - `pending`: o pagamento continua pendente, nada a fazer;
 * - `unknown-payment`: nenhuma intenção local corresponde a este pagamento;
 * - `mismatch`: aprovado, mas não confere com a intenção (anotado para revisão, nada creditado);
 * - `blocked-state`: aprovação que chegou depois de o pagamento ficar estornado, recusado ou cancelado.
 */
export type PixUpdateOutcome = 'credited' | 'already-credited' | 'refunded' | 'closed' | 'pending' | 'unknown-payment' | 'mismatch' | 'blocked-state';


/**
 * Grava o status que o Mercado Pago informou e, se o pagamento foi aprovado e confere
 * com o registro local, credita as Pilas uma vez só. Também completa QR Code e demais dados de
 * pagamento que a intenção ainda não tinha.
 */
export async function applyPixPaymentUpdate(remote: RemotePixPayment): Promise<{ outcome: PixUpdateOutcome; credited: boolean; changed: boolean }> {
  const db = await getDb();
  if (!db) throw new Error('Database not available');

  const mpPaymentId = String(remote.id);
  let payment = await getPixPaymentByMpId(mpPaymentId);
  if (!payment && remote.externalReference) {
    // Pagamento criado no Mercado Pago cuja resposta se perdeu (ou ainda não chegou) antes de
    // gravar o identificador: a intenção é achada pela referência que o Mercado Pago informou.
    payment = await adoptOrphanPixPayment(remote);
  }
  if (!payment) return { outcome: 'unknown-payment', credited: false, changed: false };

  if (remote.qrCode || remote.qrCodeBase64 || remote.ticketUrl) {
    payment = (await completePixPaymentData(payment.id, mpPaymentId, remote)) ?? payment;
  }

  const newStatus = localPixStatus(remote.status);
  if (newStatus === 'pending') return { outcome: 'pending', credited: false, changed: false };

  if (newStatus === 'refunded') {
    // O resultado só diz `refunded` se o registro ficou estornado de fato. Recusado ou cancelado
    // localmente não vira estorno: fica anotado para o admin, sem mudar nada sozinho.
    const refund = await refundPixPaymentDetailed(mpPaymentId);
    const current = await getPixPaymentByMpId(mpPaymentId);
    if (current?.status === 'refunded') return { outcome: 'refunded', credited: false, changed: refund.changed };
    await flagPixReview(payment.id, `Estornado no Mercado Pago, mas o registro local está ${current?.status ?? 'ausente'}; nada foi alterado`);
    return { outcome: 'blocked-state', credited: false, changed: false };
  }

  if (newStatus !== 'approved') {
    // Recusa e cancelamento só valem para pagamentos ainda pendentes.
    const allowed = PIX_ALLOWED_FROM[newStatus];
    const [closedRes] = await db.update(pixPayments).set({ status: newStatus, openSlot: null }).where(and(
      eq(pixPayments.mpPaymentId, mpPaymentId),
      inArray(pixPayments.status, [...allowed]),
      eq(pixPayments.credited, false),
    ));
    const changed = (closedRes as any).affectedRows === 1;
    const current = await getPixPaymentByMpId(mpPaymentId);
    if (current?.status === newStatus) return { outcome: 'closed', credited: false, changed };
    await flagPixReview(payment.id, `Mercado Pago informa ${remote.status}, mas o registro local está ${current?.status ?? 'ausente'}${current?.credited ? ' e já creditado' : ''}; nada foi alterado`);
    return { outcome: 'blocked-state', credited: false, changed: false };
  }

  const mismatch = pixMismatch({ mpPaymentId, amountCents: payment.amountCents, intentKey: payment.intentKey }, remote);
  if (mismatch) {
    console.error(`[Pix] Pagamento ${mpPaymentId} aprovado não confere com o registro local (${mismatch}); Pilas não creditadas.`);
    await flagPixReview(payment.id, `Aprovado no Mercado Pago, mas ${mismatch}; Pilas não creditadas`);
    return { outcome: 'mismatch', credited: false, changed: false };
  }

  // Marca o crédito, soma o saldo e grava o extrato numa transação só. Um aviso do
  // Mercado Pago e a consulta do jogador chegando juntos creditam uma vez só, e uma
  // queda no meio desfaz tudo, deixando o pagamento pronto para ser creditado de novo.
  // A condição de status impede que uma aprovação atrasada credite um pagamento já
  // estornado, recusado ou cancelado.
  const credited = await db.transaction(async tx => {
    const [claimed] = await tx.update(pixPayments)
      .set({ status: 'approved', credited: true, openSlot: null })
      .where(and(
        eq(pixPayments.mpPaymentId, mpPaymentId),
        eq(pixPayments.credited, false),
        inArray(pixPayments.status, [...PIX_ALLOWED_FROM.approved]),
      ));
    if (claimed.affectedRows !== 1) return false;

    const amount = payment!.pilasToCredit;
    await tx.insert(pilasBalance)
      .values({ userId: payment!.userId, balance: 0, totalPurchased: 0, totalSpent: 0 })
      .onDuplicateKeyUpdate({ set: { userId: payment!.userId } });
    await tx.update(pilasBalance)
      .set({
        balance: sql`${pilasBalance.balance} + ${amount}`,
        totalPurchased: sql`${pilasBalance.totalPurchased} + ${amount}`,
      })
      .where(eq(pilasBalance.userId, payment!.userId));
    const rows = await tx.select({ balance: pilasBalance.balance })
      .from(pilasBalance)
      .where(eq(pilasBalance.userId, payment!.userId))
      .limit(1);
    await tx.insert(pilasTransactions).values({
      userId: payment!.userId,
      type: 'purchase',
      amount,
      description: `Compra de ${amount} pilas via Pix`,
      referenceId: mpPaymentId,
      balanceAfter: rows[0]?.balance ?? amount,
    });
    return true; // pilas credited
  });
  if (credited) return { outcome: 'credited', credited: true, changed: true };
  const current = await getPixPaymentByMpId(mpPaymentId);
  if (current?.status === 'approved' && current.credited) return { outcome: 'already-credited', credited: false, changed: false };
  await flagPixReview(payment.id, `Aprovado no Mercado Pago, mas o registro local está ${current?.status ?? 'ausente'}; Pilas não creditadas`);
  return { outcome: 'blocked-state', credited: false, changed: false };
}

/** Compatível com quem só quer saber se creditou agora. */
export async function updatePixPaymentStatus(remote: RemotePixPayment): Promise<boolean> {
  return (await applyPixPaymentUpdate(remote)).credited;
}

// ─── Fila da conciliação ─────────────────────────────────────────────────────────────────────

/** Tipos de intenção que a conciliação confere. */
export type PixReconcileKind = 'orphan' | 'linked-pending' | 'credited-recent' | 'credited-historic' | 'inconsistent';

/** Janela, em que a conciliação ainda procura um pagamento de uma intenção sem identificador. */
export const PIX_RECONCILE_WINDOW_MS = 30 * 24 * 60 * 60_000;

/**
 * Próxima conferência de uma intenção: espera de 10 min dobrando a cada tentativa, no máximo 6 h
 * (cada tentativa sem resultado adia a intenção e libera a fila para as seguintes).
 */
export function pixReconcileBackoffMs(attempts: number): number {
  return Math.min(10 * 60_000 * 2 ** Math.min(Math.max(attempts, 0), 6), 6 * 60 * 60_000);
}

/** Pagamentos aprovados e creditados são reconferidos uma vez por dia (estorno cujo aviso se perdeu). */
export const PIX_CREDITED_RECHECK_MS = 24 * 60 * 60_000;

/**
 * Conciliação histórica: o mecanismo de recuperação de estorno não acaba aos 30 dias. Pagamentos
 * creditados mais antigos que a janela são reconferidos devagar (uma vez a cada 7 dias) até o teto
 * de `PIX_HISTORIC_WINDOW_MS` (365 dias, ajustável depois da homologação comercial), em lotes
 * pequenos: cada execução paga só o lote vencido, sem varrer todo o histórico.
 */
export const PIX_HISTORIC_RECHECK_MS = 7 * 24 * 60 * 60_000;
export const PIX_HISTORIC_WINDOW_MS = 365 * 24 * 60 * 60_000;

/**
 * Lote da conciliação. Só entram as intenções cuja próxima conferência já chegou (ou que nunca
 * foram conferidas), das mais atrasadas para as mais novas: uma intenção sem resposta é adiada
 * por `scheduleNextPixReconcile` e deixa de ocupar o começo da fila.
 */
export async function listPixReconcileBatch(kind: PixReconcileKind, options: { olderThanMs: number; limit: number; now?: number }) {
  const db = await getDb();
  if (!db) return [];
  const now = options.now ?? Date.now();
  const due = or(isNull(pixPayments.nextReconcileAt), lt(pixPayments.nextReconcileAt, new Date(now + 1)));
  const old = lt(pixPayments.createdAt, new Date(now - options.olderThanMs));
  const recent = kind === 'credited-historic'
    ? and(lt(pixPayments.createdAt, new Date(now - PIX_RECONCILE_WINDOW_MS)), gt(pixPayments.createdAt, new Date(now - PIX_HISTORIC_WINDOW_MS)))
    : gt(pixPayments.createdAt, new Date(now - PIX_RECONCILE_WINDOW_MS));
  const shape = kind === 'orphan'
    ? and(isNull(pixPayments.mpPaymentId), isNotNull(pixPayments.intentKey))
    : kind === 'linked-pending'
      ? and(isNotNull(pixPayments.mpPaymentId), eq(pixPayments.status, 'pending'))
      : kind === 'credited-recent' || kind === 'credited-historic'
        ? and(isNotNull(pixPayments.mpPaymentId), eq(pixPayments.status, 'approved'), eq(pixPayments.credited, true))
        // Estados que não deveriam existir sozinhos: aprovado sem crédito, ou encerrado (recusado,
        // cancelado) que o Mercado Pago pode contradizer depois. Só conferidos, nunca mudados por regra nova.
        : and(isNotNull(pixPayments.mpPaymentId), or(
          and(eq(pixPayments.status, 'approved'), eq(pixPayments.credited, false)),
          inArray(pixPayments.status, ['rejected', 'cancelled']),
        ));
  return db.select().from(pixPayments)
    .where(and(shape, old, recent, due))
    .orderBy(asc(pixPayments.nextReconcileAt), asc(pixPayments.id))
    .limit(options.limit);
}

/**
 * Intenções que a conciliação automática deixou de acompanhar por terem passado da janela
 * (`PIX_RECONCILE_WINDOW_MS`) sem resolução: sem pagamento ligado, ainda pendentes ou aprovadas
 * sem crédito. Em vez de sumirem da fila em silêncio, ganham a marca de revisão do admin.
 * Devolve quantas foram marcadas agora. Não altera estado financeiro.
 */
export async function flagStalePixIntents(now = Date.now()): Promise<number> {
  const db = await getDb();
  if (!db) return 0;
  const cutoff = new Date(now - PIX_RECONCILE_WINDOW_MS);
  const [res] = await db.update(pixPayments).set({
    needsReview: true,
    reviewNote: 'Sem resolução há mais de 30 dias: a conciliação automática parou de acompanhar; confira no Mercado Pago',
  }).where(and(
    eq(pixPayments.needsReview, false),
    lt(pixPayments.createdAt, cutoff),
    or(
      and(isNull(pixPayments.mpPaymentId), isNotNull(pixPayments.intentKey), eq(pixPayments.status, 'pending')),
      and(isNotNull(pixPayments.mpPaymentId), eq(pixPayments.status, 'pending')),
      and(eq(pixPayments.status, 'approved'), eq(pixPayments.credited, false)),
    ),
  ));
  return Number((res as any).affectedRows ?? 0);
}

/**
 * Limpeza recuperável dos dados pessoais que a exclusão de conta não alcança dentro da própria
 * transação: o e-mail do pagador congelado nos Pix de contas desativadas. Idempotente; roda após
 * a exclusão e de novo a cada conciliação, então uma queda entre as duas não deixa o e-mail guardado.
 * Devolve quantas linhas foram limpas.
 */
export async function scrubRemovedAccountPayerEmails(): Promise<number> {
  const db = await getDb();
  if (!db) return 0;
  const [res] = await db.update(pixPayments)
    .set({ payerEmail: null })
    .where(and(
      isNotNull(pixPayments.payerEmail),
      inArray(pixPayments.userId, db.select({ id: users.id }).from(users).where(eq(users.loginMethod, REMOVED_ACCOUNT_LOGIN_METHOD))),
    ));
  return Number((res as any).affectedRows ?? 0);
}

/** Adia a próxima conferência de uma intenção (e conta a tentativa). `at: null` devolve a intenção à fila já. */
export async function scheduleNextPixReconcile(intentId: number, params: { attempts: number; delayMs: number | null }) {
  const db = await getDb();
  if (!db) throw new Error('Database not available');
  await db.update(pixPayments).set({
    reconcileAttempts: params.attempts,
    nextReconcileAt: params.delayMs === null ? null : new Date(Date.now() + params.delayMs),
  }).where(eq(pixPayments.id, intentId));
}

/** Referência do lançamento de compensação de um estorno no extrato. */
export const pixRefundReference = (mpPaymentId: string) => `${mpPaymentId}:estorno`;

/**
 * Estorno de um Pix (política aprovada pelo dono em 2026-11-30: debitar e registrar
 * dívida). Marca o pagamento como estornado e, se as Pilas já tinham sido creditadas,
 * debita o mesmo valor num único lançamento de compensação. Se as Pilas já foram
 * gastas, o saldo fica negativo: esse saldo negativo é a dívida, e o `debitPilas`
 * recusa qualquer compra enquanto o saldo não cobrir o preço. O próximo crédito
 * abate a dívida primeiro.
 *
 * O registro do pagamento fica travado (`FOR UPDATE`) durante a transação, então
 * estornos repetidos ou simultâneos, e uma aprovação chegando junto, são tratados um
 * de cada vez. Devolve true quando debitou.
 */
export async function refundPixPayment(mpPaymentId: string): Promise<boolean> {
  return (await refundPixPaymentDetailed(mpPaymentId)).debited;
}

/** Como `refundPixPayment`, dizendo também se ESTA chamada mudou o registro para estornado (`changed`). */
export async function refundPixPaymentDetailed(mpPaymentId: string): Promise<{ debited: boolean; changed: boolean }> {
  const db = await getDb();
  if (!db) throw new Error('Database not available');

  return db.transaction(async tx => {
    let changed = false;
    const [locked] = await tx.select().from(pixPayments)
      .where(eq(pixPayments.mpPaymentId, mpPaymentId))
      .limit(1)
      .for('update');
    if (!locked) return { debited: false, changed };
    // Recusado e cancelado são finais e nunca creditaram: nada a estornar.
    if (locked.status !== 'pending' && locked.status !== 'approved' && locked.status !== 'refunded') return { debited: false, changed };
    if (locked.status !== 'refunded') {
      await tx.update(pixPayments).set({ status: 'refunded', openSlot: null }).where(eq(pixPayments.id, locked.id));
      changed = true;
    }
    if (!locked.credited) return { debited: false, changed };

    const reference = pixRefundReference(mpPaymentId);
    const existing = await tx.select({ id: pilasTransactions.id })
      .from(pilasTransactions)
      .where(and(eq(pilasTransactions.userId, locked.userId), eq(pilasTransactions.referenceId, reference)))
      .limit(1);
    if (existing.length > 0) return { debited: false, changed };

    const amount = locked.pilasToCredit;
    await tx.update(pilasBalance)
      .set({ balance: sql`${pilasBalance.balance} - ${amount}` })
      .where(eq(pilasBalance.userId, locked.userId));
    const rows = await tx.select({ balance: pilasBalance.balance })
      .from(pilasBalance)
      .where(eq(pilasBalance.userId, locked.userId))
      .limit(1);
    const balanceAfter = rows[0]?.balance ?? -amount;
    await tx.insert(pilasTransactions).values({
      userId: locked.userId,
      type: 'refund',
      amount: -amount,
      description: balanceAfter < 0
        ? `Estorno do Pix ${mpPaymentId}: ${amount} pilas debitadas, dívida de ${-balanceAfter} pilas`
        : `Estorno do Pix ${mpPaymentId}: ${amount} pilas debitadas`,
      referenceId: reference,
      balanceAfter,
    });
    if (balanceAfter < 0) {
      console.warn(`[Pix] Estorno de ${mpPaymentId} deixou o usuário ${locked.userId} com dívida de ${-balanceAfter} pilas; compras com Pilas bloqueadas até quitar.`);
    }
    return { debited: true, changed };
  });
}

/**
 * Get pending Pix payments for a user.
 */
export async function getPendingPixPayments(userId: number) {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(pixPayments)
    .where(and(
      eq(pixPayments.userId, userId),
      eq(pixPayments.status, 'pending'),
      isNotNull(pixPayments.mpPaymentId),
    ))
    .orderBy(desc(pixPayments.createdAt))
    .limit(5);
}

// ─── Pilas Packages Admin ───────────────────────────────────────────────────

/**
 * List all pilas packages (admin view — includes inactive).
 */
export async function listAllPilasPackages() {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(pilasPackages).orderBy(asc(pilasPackages.displayOrder));
}

/**
 * Create a pilas package.
 */
export async function createPilasPackage(data: { name: string; pilas: number; priceCents: number; bonusPilas?: number; badge?: string; displayOrder?: number }) {
  const db = await getDb();
  if (!db) throw new Error('Database not available');
  await db.insert(pilasPackages).values(data);
}

/**
 * Update a pilas package.
 */
export async function updatePilasPackage(id: number, data: Partial<{ name: string; pilas: number; priceCents: number; bonusPilas: number; badge: string; active: boolean; displayOrder: number }>) {
  const db = await getDb();
  if (!db) throw new Error('Database not available');
  await db.update(pilasPackages).set(data).where(eq(pilasPackages.id, id));
}

/**
 * Delete a pilas package.
 */
export async function deletePilasPackage(id: number) {
  const db = await getDb();
  if (!db) throw new Error('Database not available');
  await db.delete(pilasPackages).where(eq(pilasPackages.id, id));
}

// ─── User Purchases (Shop Items bought with Pilas) ──────────────────────────

/**
 * Get all purchases for a user.
 */
export async function getUserPurchases(userId: number) {
  const db = await getDb();
  if (!db) return [];
  return db.select()
    .from(userPurchases)
    .where(eq(userPurchases.userId, userId))
    .orderBy(desc(userPurchases.createdAt));
}

/**
 * Check if a user owns a specific shop item.
 */
export async function userOwnsItem(userId: number, category: string, itemId: string): Promise<boolean> {
  const db = await getDb();
  if (!db) return false;
  const rows = await db.select({ id: userPurchases.id })
    .from(userPurchases)
    .where(and(
      eq(userPurchases.userId, userId),
      eq(userPurchases.category, category),
      eq(userPurchases.itemId, itemId),
    ))
    .limit(1);
  return rows.length > 0;
}

/**
 * Record a shop item purchase with Pilas.
 * Debits pilas and records the purchase.
 * Returns the new pilas balance.
 */
export async function purchaseShopItem(userId: number, category: string, itemId: string, pricePilas: number, sessionVersion?: number): Promise<number> {
  const db = await getDb();
  if (!db) throw new Error('Database not available');
  if (pricePilas <= 0) throw new Error('Debit amount must be positive');
  // Garante a linha do saldo antes de travá-la.
  await getPilasBalance(userId);

  // Saldo, extrato e item numa transação só. A linha do saldo é travada primeiro, então
  // duas compras do mesmo jogador (do mesmo item ou de itens diferentes) são tratadas
  // uma de cada vez. Se qualquer gravação falhar, nada fica: nem débito, nem extrato,
  // nem item.
  return db.transaction(async tx => {
    // Conta removida (ou sessão que não vale mais) não compra: confere dentro da transação.
    await assertAccountActiveInTx(tx, userId, sessionVersion);
    const [locked] = await tx.select({ balance: pilasBalance.balance })
      .from(pilasBalance)
      .where(eq(pilasBalance.userId, userId))
      .limit(1)
      .for('update');
    if (!locked) throw new Error('Database not available');

    const owned = await tx.select({ id: userPurchases.id })
      .from(userPurchases)
      .where(and(
        eq(userPurchases.userId, userId),
        eq(userPurchases.category, category),
        eq(userPurchases.itemId, itemId),
      ))
      .limit(1);
    if (owned.length > 0) throw new Error('Você já possui este item');

    const { newBalance, transactionId } = await debitPilasInTx(tx, userId, pricePilas, `Compra: ${category}/${itemId}`, `shop:${category}:${itemId}`);
    await tx.insert(userPurchases).values({
      userId,
      category,
      itemId,
      pricePilas,
      transactionId,
    });
    return newBalance;
  });
}

// ─── Admin Monitoring ─────────────────────────────────────────────────────────

/**
 * Returns a real-time snapshot for the admin monitoring panel:
 * - Active rooms (waiting + playing) with player names and status
 * - Online players count (unique users in active rooms)
 * - Recent online matches (last 20)
 * - Active tournaments with player counts
 * - Aggregate counters (total online matches today, total tournaments)
 */
export async function getAdminMonitoring() {
  const db = await getDb();
  if (!db) {
    return {
      activeRooms: [],
      onlinePlayersCount: 0,
      recentOnlineMatches: [],
      activeTournaments: [],
      todayOnlineMatches: 0,
      totalOnlineMatches: 0,
    };
  }

  try {
    // 1. Active rooms (waiting or playing)
    const activeRooms = await db
      .select({
        id: onlineRooms.id,
        code: onlineRooms.code,
        hostName: onlineRooms.hostName,
        guestName: onlineRooms.guestName,
        mode: onlineRooms.mode,
        status: onlineRooms.status,
        tournamentId: onlineRooms.tournamentId,
        createdAt: onlineRooms.createdAt,
        updatedAt: onlineRooms.updatedAt,
      })
      .from(onlineRooms)
      .where(sql`${onlineRooms.status} IN ('waiting', 'playing')`)
      .orderBy(desc(onlineRooms.createdAt))
      .limit(50);

    // 2. Count unique online players from active rooms
    const onlinePlayerIds = new Set<number>();
    const roomsWithIds = await db
      .select({ hostId: onlineRooms.hostId, guestId: onlineRooms.guestId })
      .from(onlineRooms)
      .where(sql`${onlineRooms.status} IN ('waiting', 'playing')`);
    for (const r of roomsWithIds) {
      if (r.hostId) onlinePlayerIds.add(r.hostId);
      if (r.guestId) onlinePlayerIds.add(r.guestId);
    }
    const onlinePlayersCount = onlinePlayerIds.size;

    // 3. Recent online matches (last 20)
    const recentOnlineMatches = await db
      .select({
        id: onlineMatches.id,
        roomCode: onlineMatches.roomCode,
        player1Name: onlineMatches.player1Name,
        player2Name: onlineMatches.player2Name,
        scoreP1: onlineMatches.scoreP1,
        scoreP2: onlineMatches.scoreP2,
        mode: onlineMatches.mode,
        durationSeconds: onlineMatches.durationSeconds,
        isWalkover: onlineMatches.isWalkover,
        tournamentId: onlineMatches.tournamentId,
        playedAt: onlineMatches.playedAt,
        // winner name via join
        winnerId: onlineMatches.winnerId,
      })
      .from(onlineMatches)
      .orderBy(desc(onlineMatches.playedAt))
      .limit(20);

    // 4. Active tournaments (registering + active) with player counts
    const activeTournaments = await db
      .select({
        id: onlineTournaments.id,
        name: onlineTournaments.name,
        status: onlineTournaments.status,
        maxPlayers: onlineTournaments.maxPlayers,
        currentRound: onlineTournaments.currentRound,
        totalRounds: onlineTournaments.totalRounds,
        prize: onlineTournaments.prize,
        createdAt: onlineTournaments.createdAt,
      })
      .from(onlineTournaments)
      .where(sql`${onlineTournaments.status} IN ('registering', 'active')`)
      .orderBy(desc(onlineTournaments.createdAt))
      .limit(20);

    // Enrich tournaments with player counts
    const tournamentsWithPlayers = await Promise.all(
      activeTournaments.map(async (t) => {
        const players = await db
          .select({ userId: onlineTournamentPlayers.userId, userName: onlineTournamentPlayers.userName, eliminated: onlineTournamentPlayers.eliminated })
          .from(onlineTournamentPlayers)
          .where(eq(onlineTournamentPlayers.tournamentId, t.id));
        return { ...t, currentPlayers: players.length, players };
      })
    );

    // 5. Aggregate counters
    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());

    const todayResult = await db.execute(sql`
      SELECT COUNT(*) as cnt FROM onlineMatches WHERE playedAt >= ${todayStart}
    `);
    const todayOnlineMatches = Number((Array.isArray(todayResult) ? todayResult[0] : (todayResult as any).rows?.[0])?.cnt || 0);

    const totalResult = await db.execute(sql`SELECT COUNT(*) as cnt FROM onlineMatches`);
    const totalOnlineMatches = Number((Array.isArray(totalResult) ? totalResult[0] : (totalResult as any).rows?.[0])?.cnt || 0);

    return {
      activeRooms,
      onlinePlayersCount,
      recentOnlineMatches,
      activeTournaments: tournamentsWithPlayers,
      todayOnlineMatches,
      totalOnlineMatches,
    };
  } catch (error) {
    console.error('[Admin] getAdminMonitoring error:', error);
    return {
      activeRooms: [],
      onlinePlayersCount: 0,
      recentOnlineMatches: [],
      activeTournaments: [],
      todayOnlineMatches: 0,
      totalOnlineMatches: 0,
    };
  }
}

// ─── Online Tournament Bracket ────────────────────────────────────────────────

/**
 * Bracket match shape (stored in bracketData JSON).
 */
export interface BracketMatch {
  round: number;
  matchIndex: number;
  p1UserId: number;
  p2UserId: number;
  p1Name: string;
  p2Name: string;
  winnerId?: number;
  winnerName?: string;
  scoreP1?: number;
  scoreP2?: number;
  /** Série (melhor de N) e como o confronto foi decidido: gravados na chave (onlineTournamentRules.ts). */
  bestOf?: number;
  games?: Array<{ roomCode: string; winnerId: number }>;
  roomCode?: string;
  decisionReason?: "played" | "walkover";
  status?: "pending" | "playing" | "done" | "bye";
}

export interface BracketData {
  rounds: BracketMatch[][];
  currentRound: number;
}

/**
 * Returns full bracket data for a tournament, enriched with match results
 * from the onlineMatches table.
 */
export async function getTournamentBracket(tournamentId: number) {
  const db = await getDb();
  if (!db) return null;

  const [tournament] = await db
    .select()
    .from(onlineTournaments)
    .where(eq(onlineTournaments.id, tournamentId))
    .limit(1);

  if (!tournament) return null;

  const players = await db
    .select()
    .from(onlineTournamentPlayers)
    .where(eq(onlineTournamentPlayers.tournamentId, tournamentId));

  // Parse stored bracket
  let bracketData: BracketData | null = null;
  if (tournament.bracketData) {
    try {
      bracketData = JSON.parse(tournament.bracketData) as BracketData;
    } catch {
      bracketData = null;
    }
  }

  // Fetch all match results for this tournament
  const matchResults = await db
    .select()
    .from(onlineMatches)
    .where(eq(onlineMatches.tournamentId, tournamentId))
    .orderBy(asc(onlineMatches.playedAt));

  // Build a map: "p1UserId-p2UserId" → match result
  const resultMap = new Map<string, typeof matchResults[0]>();
  for (const m of matchResults) {
    const key1 = `${m.player1Id}-${m.player2Id}`;
    const key2 = `${m.player2Id}-${m.player1Id}`;
    resultMap.set(key1, m);
    resultMap.set(key2, m);
  }

  // Enrich bracket rounds with results
  let enrichedRounds: BracketMatch[][] = [];
  if (bracketData?.rounds) {
    enrichedRounds = bracketData.rounds.map((round) =>
      round.map((match) => {
        // BYE match: p2UserId is null (empty slot — never 0 to avoid ID collision)
        if (match.p2UserId === null || match.p2UserId === undefined) {
          return { ...match, status: "bye" as const, winnerName: match.p1Name };
        }
        // Série (melhor de N): quem decide o confronto é a chave. Uma partida gravada é só uma partida da série, e
        // tomá-la como resultado marcava o confronto como encerrado já na 1ª e escondia o W.O. do organizador.
        if ((match.bestOf ?? 1) > 1) {
          return { ...match, status: match.winnerId ? ("done" as const) : ("pending" as const) };
        }
        const key = `${match.p1UserId}-${match.p2UserId}`;
        const result = resultMap.get(key);
        if (result) {
          const winnerName =
            result.winnerId === match.p1UserId ? match.p1Name : match.p2Name;
          return {
            ...match,
            winnerId: result.winnerId,
            winnerName,
            scoreP1: result.player1Id === match.p1UserId ? result.scoreP1 : result.scoreP2,
            scoreP2: result.player1Id === match.p1UserId ? result.scoreP2 : result.scoreP1,
            status: "done" as const,
          };
        }
        // Check if this is the current round and match is pending/playing
        const isCurrentRound = match.round === (bracketData?.currentRound ?? 0);
        return {
          ...match,
          status: isCurrentRound ? ("pending" as const) : ("pending" as const),
        };
      })
    );
  }

  return {
    id: tournament.id,
    creatorId: tournament.creatorId,
    name: tournament.name,
    status: tournament.status,
    maxPlayers: tournament.maxPlayers,
    currentRound: tournament.currentRound,
    totalRounds: tournament.totalRounds,
    prize: tournament.prize,
    scheduledStartAt: tournament.scheduledStartAt,
    createdAt: tournament.createdAt,
    completedAt: tournament.completedAt,
    players: players.map((p) => ({
      userId: p.userId,
      userName: p.userName,
      seed: p.seed,
      eliminated: p.eliminated,
    })),
    rounds: enrichedRounds,
    currentRoundIndex: bracketData?.currentRound ?? 0,
  };
}

// ─── Friends and private invitation data ─────────────────────────────────────

export type FriendListItem = {
  id: number;
  name: string;
  city: string | null;
  state: string | null;
  friendshipId: number;
  since: Date;
};

export async function searchFriendCandidates(userId: number, search: string) {
  const pool = await getRawPool();
  const [rows] = await pool.execute<mysql.RowDataPacket[]>(
    `SELECT id, name, city, state FROM users WHERE id <> ? AND name LIKE ? ORDER BY name ASC LIMIT 12`,
    [userId, `%${search.trim()}%`],
  );
  return rows.map(row => ({ id: Number(row.id), name: String(row.name ?? "Jogador"), city: row.city ? String(row.city) : null, state: row.state ? String(row.state) : null }));
}

export async function listFriends(userId: number): Promise<FriendListItem[]> {
  const pool = await getRawPool();
  const [rows] = await pool.execute<mysql.RowDataPacket[]>(
    `SELECT f.id AS friendshipId, f.createdAt AS sinceDate,
      CASE WHEN f.requesterId = ? THEN u2.id ELSE u1.id END AS id,
      CASE WHEN f.requesterId = ? THEN u2.name ELSE u1.name END AS name,
      CASE WHEN f.requesterId = ? THEN u2.city ELSE u1.city END AS city,
      CASE WHEN f.requesterId = ? THEN u2.state ELSE u1.state END AS state
     FROM friendships f JOIN users u1 ON u1.id = f.requesterId JOIN users u2 ON u2.id = f.addresseeId
     WHERE (f.requesterId = ? OR f.addresseeId = ?) AND f.status = 'accepted' ORDER BY name ASC`,
    [userId, userId, userId, userId, userId, userId],
  );
  return rows.map(row => ({ id: Number(row.id), name: String(row.name ?? "Jogador"), city: row.city ? String(row.city) : null, state: row.state ? String(row.state) : null, friendshipId: Number(row.friendshipId), since: new Date(row.sinceDate) }));
}

export async function listIncomingFriendRequests(userId: number) {
  const pool = await getRawPool();
  const [rows] = await pool.execute<mysql.RowDataPacket[]>(
    `SELECT f.id, f.createdAt, u.id AS requesterId, u.name AS requesterName, u.city, u.state
     FROM friendships f JOIN users u ON u.id = f.requesterId
     WHERE f.addresseeId = ? AND f.status = 'pending' ORDER BY f.createdAt DESC`,
    [userId],
  );
  return rows.map(row => ({ id: Number(row.id), requesterId: Number(row.requesterId), requesterName: String(row.requesterName ?? "Jogador"), city: row.city ? String(row.city) : null, state: row.state ? String(row.state) : null, createdAt: new Date(row.createdAt) }));
}

export async function sendFriendRequest(requesterId: number, addresseeId: number) {
  if (requesterId === addresseeId) throw new Error("Não é possível adicionar a si mesmo");
  const pool = await getRawPool();
  const [existing] = await pool.execute<mysql.RowDataPacket[]>(
    `SELECT id, requesterId, addresseeId, status FROM friendships WHERE (requesterId = ? AND addresseeId = ?) OR (requesterId = ? AND addresseeId = ?) LIMIT 1`,
    [requesterId, addresseeId, addresseeId, requesterId],
  );
  const relation = existing[0];
  if (relation?.status === "accepted") return { status: "accepted" as const, autoAccepted: false };
  if (relation?.status === "pending" && Number(relation.requesterId) === addresseeId) {
    await pool.execute(`UPDATE friendships SET status = 'accepted', respondedAt = NOW() WHERE id = ?`, [relation.id]);
    return { status: "accepted" as const, autoAccepted: true };
  }
  if (relation?.status === "pending") return { status: "pending" as const, existing: true };
  if (relation) await pool.execute(`UPDATE friendships SET requesterId = ?, addresseeId = ?, status = 'pending', createdAt = NOW(), respondedAt = NULL WHERE id = ?`, [requesterId, addresseeId, relation.id]);
  else await pool.execute(`INSERT INTO friendships (requesterId, addresseeId, status) VALUES (?, ?, 'pending')`, [requesterId, addresseeId]);
  return { status: "pending" as const, existing: false };
}

export async function respondToFriendRequest(addresseeId: number, friendshipId: number, accept: boolean) {
  const pool = await getRawPool();
  const [result] = await pool.execute<mysql.ResultSetHeader>(
    `UPDATE friendships SET status = ?, respondedAt = NOW() WHERE id = ? AND addresseeId = ? AND status = 'pending'`,
    [accept ? "accepted" : "declined", friendshipId, addresseeId],
  );
  return result.affectedRows === 1;
}

export async function removeFriend(userId: number, friendId: number) {
  const pool = await getRawPool();
  const [result] = await pool.execute<mysql.ResultSetHeader>(
    `DELETE FROM friendships WHERE (requesterId = ? AND addresseeId = ?) OR (requesterId = ? AND addresseeId = ?)`,
    [userId, friendId, friendId, userId],
  );
  return result.affectedRows === 1;
}

export async function areFriends(userId: number, friendId: number) {
  const pool = await getRawPool();
  const [rows] = await pool.execute<mysql.RowDataPacket[]>(
    `SELECT id FROM friendships WHERE ((requesterId = ? AND addresseeId = ?) OR (requesterId = ? AND addresseeId = ?)) AND status = 'accepted' LIMIT 1`,
    [userId, friendId, friendId, userId],
  );
  return rows.length > 0;
}

export async function createFriendGameInvite(senderId: number, receiverId: number, roomCode: string) {
  const pool = await getRawPool();
  const [result] = await pool.execute<mysql.ResultSetHeader>(
    `INSERT INTO friendGameInvites (senderId, receiverId, roomCode, status, expiresAt)
     VALUES (?, ?, ?, 'pending', DATE_ADD(NOW(), INTERVAL 10 MINUTE))
     ON DUPLICATE KEY UPDATE receiverId = VALUES(receiverId), status = 'pending', expiresAt = DATE_ADD(NOW(), INTERVAL 10 MINUTE), respondedAt = NULL`,
    [senderId, receiverId, roomCode],
  );
  return Number(result.insertId || 0);
}

export async function listPendingFriendGameInvites(receiverId: number) {
  const pool = await getRawPool();
  await pool.execute(`UPDATE friendGameInvites SET status = 'expired' WHERE receiverId = ? AND status = 'pending' AND expiresAt <= NOW()`, [receiverId]);
  const [rows] = await pool.execute<mysql.RowDataPacket[]>(
    `SELECT i.id, i.roomCode, i.expiresAt, u.id AS senderId, u.name AS senderName, r.mode, r.stakeTier, r.region
     FROM friendGameInvites i JOIN users u ON u.id = i.senderId JOIN onlineRooms r ON r.code = i.roomCode
     WHERE i.receiverId = ? AND i.status = 'pending' AND r.status = 'waiting' ORDER BY i.createdAt DESC`,
    [receiverId],
  );
  return rows.map(row => ({ id: Number(row.id), roomCode: String(row.roomCode), senderId: Number(row.senderId), senderName: String(row.senderName ?? "Amigo"), mode: String(row.mode), stakeTier: String(row.stakeTier), region: String(row.region), expiresAt: new Date(row.expiresAt) }));
}

export async function claimFriendGameInvite(receiverId: number, roomCode: string) {
  const pool = await getRawPool();
  const [result] = await pool.execute<mysql.ResultSetHeader>(
    `UPDATE friendGameInvites SET status = 'accepted', respondedAt = NOW()
     WHERE receiverId = ? AND roomCode = ? AND status = 'pending' AND expiresAt > NOW()`,
    [receiverId, roomCode],
  );
  return result.affectedRows === 1;
}
