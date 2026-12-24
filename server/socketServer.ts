/**
 * Socket.io server for Truco Meu Galo multiplayer.
 * Server-authoritative: game state lives on the server.
 */
import { Server as HttpServer } from "http";
import { Server, Socket } from "socket.io";
import { randomInt, randomUUID } from "node:crypto";
import {
  createGameState, dealHand, playCard, callTruco, acceptTruco,
  refuseTruco, raiseTruco, callEnvido, acceptEnvido, refuseEnvido,
  callFlor, acceptFlor, refuseFlor, fold, foldReveal, getPlayerView, canSingBeforeOwnCard, trucoClosedEnvido, assertEnvidoIntent,
  GameState, Player, TRUCO_POINTS, TURN_TIMEOUT_MS as ENGINE_TURN_TIMEOUT_MS,
} from "../shared/gameEngine";
import { acceptTeamEnvido, acceptTeamFlor, bestTeamPoint, acceptTeamTruco, callTeamEnvido, callTeamFlor, callTeamTruco, createTeamGameState, dealTeamHand, getTeamPlayerView, playTeamCard, raiseTeamTruco, refuseTeamEnvido, refuseTeamFlor, refuseTeamTruco, teamFlorResponders, teamFold, teamFoldReveal, type Team, type TeamGameState, type TeamMode, type TeamPlayer } from "../shared/teamGameEngine";
import { storedStateProblem, type StoredKind } from "./snapshotValidation";
import { PRESENCE_KEY, returnCancelsWalkover, returnGenerationOf, returnSupersededBy, withReturnGeneration } from "./returnMark";
import { areFriends, claimFriendGameInvite, claimInPersonTableSeat, confirmInPersonTableGuest, createActiveOnlineGame, createFriendGameInvite, createInPersonInviteToken, createInPersonTable, createUserNotification, getActiveOnlineGameByRoom, getActiveOnlineGameForUser, getDb, getSessionVersions, isRetryableTransactionError, listActiveOnlineGamePlayers, listInPersonTablePlayers, redactRemovedPlayersInBracket, saveActiveOnlineGamePlayers, updateActiveOnlineGame, validateInPersonTableInvite } from "./db";
import { activeOnlineGames, onlineRooms, onlineMatches, onlineTournaments, onlineTournamentPlayers, users } from "../drizzle/schema";
import { eq, and, or, desc, gte, inArray, isNotNull, lt, lte, sql } from "drizzle-orm";
import { isSessionCurrent, sdk } from "./_core/sdk";
import { addChatMessage, CHAT_RULE_NOTICE, cleanExpiredChatMessages, listChatMessages, moderateChat } from "./roomChat";
import { onlineVoiceText } from "./onlineVoice";
import { getSessionCookieFromHeader } from "./_core/cookies";
import { isAllowedSocketOrigin, warnIfSocketOriginsUnset } from "./socketOrigin";
import { applyTournamentResult, TOURNAMENT_BEST_OF, readBestOf, buildOneVsOneOpeningRound, buildAutoOpeningRound, tournamentRegistrationDelayMs, validateTournamentSchedule, OnlineTournamentMatch, roundCountForCapacity, validateOneVsOneCapacity } from "./onlineTournamentRules";
import { createChampionCertificate } from "./tournamentCertificate";
import { championCertificateLink } from "./_core/storageProxy";
import { emptyRelaySeen, planTournamentRelay, TOURNAMENT_RELAY_COMPLETED_WINDOW_MS, TOURNAMENT_RELAY_INTERVAL_MS, type RelaySeen } from "./tournamentRelay";
import { canUseRoomScope, isLoopbackSocketAddress, parseLocalSocketAuthPayload } from "./socketSecurity";
import { asSocketError, currentSocketEvent, guardSocketHandlers, SESSION_REVOKED_MESSAGE, SESSION_UNVERIFIABLE_MESSAGE, SocketRequestError } from "./socketGuard";
import { roomTasks, type RoomTaskController } from "./roomTasks";
import { RoomBusyError, setRoomLockObserver, withRoomLock } from "./roomLock";
import { SocketBindings } from "./socketBindings";
import { gateUntilRelease, holdUntil, isReleasePending, pickOpeningSponsor, registerTimeSync, releaseInfo, settleRelease, type ReleaseStore, type SnapshotStatus } from "./sponsorCountdown";
import { blockMessage, formatBlockEnd, getActiveBlock } from "./onlineBlocks";
import { newOnlineResultObligation, ONLINE_RESULT_KEY, ONLINE_RESULT_SWEEP_MS, readOnlineResult, settleOnlineResult, sweepOnlineResults, type BracketApplier, type OnlineResultObligation, type ResultTx } from "./onlineResults";

// Lazy DB helper
async function db() {
  const d = await getDb();
  if (!d) throw new Error("Database not available");
  return d;
}

// ── Types ──
interface RoomData {
  code: string;
  hostSocket: string;
  guestSocket: string | null;
  hostUserId: number;
  guestUserId: number | null;
  hostName: string;
  guestName: string | null;
  mode: string;
  stakeTier: string;
  region: string;
  isPrivate: boolean;
  privateInviteeId: number | null;
  state: GameState | null;
  playerMap: { p1: string; p2: string }; // socket ids
  userMap: { p1: number; p2: number };   // user ids
  nameMap: { p1: string; p2: string };
  startTime: number;
  spectators: Set<string>;
  tournamentId: number | null;
  // Reconnection support
  disconnectedPlayers: Map<Player, { userId: number; userName: string; disconnectedAt: number; timer: ReturnType<typeof setTimeout>; extended?: boolean; deadline: number; knownReturn?: number }>;
  // Waiting timeout (auto-close if no guest joins)
  waitingTimer: ReturnType<typeof setTimeout> | null;
  waitingStartedAt: number;
  // Turn timeout (auto-fold if player takes too long)
  turnTimer: ReturnType<typeof setTimeout> | null;
  turnTimerPlayer: Player | null;
  /** Versão do snapshot no banco para controlar concorrência entre instâncias. */
  snapshotVersion: number | null;
  /**
   * false enquanto o início desta sala (com prazo a fechar ou adotado do banco) ainda
   * não foi anunciado aqui: o contador de jogadores em jogo só sobe no anúncio, então
   * um fim antes dele não desconta. undefined: como sempre foi (desconta no fim).
   */
  countedInGame?: boolean;
  /** Marca que o encerramento já foi anunciado e gravado nesta instância. */
  gameEnded?: boolean;
  /** O fim público já mandado a quem assistia (P2-063-R2-01): quem volta antes da limpeza o recebe na resposta. */
  spectatorFinish?: SpectatorFinish;
  /** O fim é por W.O. (tolerância de reconexão esgotada). Vai para a obrigação do resultado. */
  resultWalkover?: boolean;
  /**
   * Obrigação do resultado, gravada com o snapshot final (`onlineResults.ts`). Criada na
   * primeira gravação com a partida encerrada e repetida, igual, nas seguintes.
   */
  resultObligation?: OnlineResultObligation | null;
  /** A próxima mão marcada nesta instância (no máximo uma por sala). */
  nextHandTimer?: ReturnType<typeof setTimeout> | null;
  /** O fim gravado já foi entregue aos jogadores desta instância. */
  finishDelivered?: boolean;
  /** Uma entrega do fim gravado está em andamento nesta cópia (a segunda chamada espera a primeira). */
  finishDelivering?: boolean;
  /** O que a última gravação perdida para outra instância deixou na sala: versão e evento. */
  adopted?: { version: number; eventId: string | null } | null;
  /** Memória a reler do banco antes de qualquer uso (ver `reconcileWithStore`, P2-23-05). */
  storeDirty?: boolean;
  /**
   * P2-23-24. Quem voltou ao assento (o socket já está nele) mas cuja marca de retorno AINDA não está
   * confirmada no banco: papel -> a hora do retorno. A sincronização seguinte da mesma conexão
   * continua tentando gravar a marca, e uma tarefa em segundo plano também; só a confirmação limpa.
   */
  returnPending?: Map<Player, Date>;
  /** A hora (ms) da última marca de retorno que ESTA instância gravou e confirmou, por papel. */
  returnMarkedAt?: Map<Player, number>;
  /**
   * P2-23-30. A geração de retorno que a sala conhecia quando a volta PENDENTE (`returnPending`) começou.
   * Rodada 7: só uma volta cuja conexão já caiu (`returnDropped`) cede a uma geração maior gravada por outra
   * instância; a volta viva grava e confirma a própria (ver `returnSupersededBy` em server/returnMark.ts).
   */
  returnBase?: Map<Player, number>;
  /**
   * P2-23-30, resíduo (rodada 7). A volta pendente cuja conexão CAIU nesta instância (papel -> a hora dela, a
   * mesma chave de `returnPending`): é anterior à queda, e a ordem em que ela chega ao banco não muda isso.
   */
  returnDropped?: Map<Player, Date>;
  /** P2-23-30. As gerações de retorno que ESTA instância gravou (e confirmou), por papel. */
  ownReturnGens?: Map<Player, Set<number>>;
}

type TeamParticipant = { userId: number; userName: string; seat: number; team: Team; socketId: string | null };
interface TeamRoomData {
  code: string;
  mode: TeamMode;
  maxPlayers: number;
  hostUserId: number;
  participants: Map<TeamPlayer, TeamParticipant>;
  state: TeamGameState | null;
  waitingTimer: ReturnType<typeof setTimeout> | null;
  turnTimer: ReturnType<typeof setTimeout> | null;
  startTime: number;
  snapshotVersion: number | null;
  /**
   * false enquanto o início desta sala (com prazo a fechar ou adotado do banco) ainda
   * não foi anunciado aqui: o contador de jogadores em jogo só sobe no anúncio, então
   * um fim antes dele não desconta. undefined: como sempre foi (desconta no fim).
   */
  countedInGame?: boolean;
  endAnnounced?: boolean;
  resultObligation?: OnlineResultObligation | null;
  /** O fim gravado foi uma saída (`leave_match`): a entrega do fim recuperado repete a mesma marca. */
  leftMatch?: boolean;
  /** Memória a reler do banco antes de qualquer uso (ver `reconcileWithStore`, P2-23-05). */
  storeDirty?: boolean;
}

// ── In-memory state ──
const rooms = new Map<string, RoomData>();
/** Só para os testes de entrega do fim (a cópia da sala que esta instância guarda). */
export { rooms as __rooms };
const teamRooms = new Map<string, TeamRoomData>();
const matchmakingQueue: { socketId: string; userId: number; userName: string; mode: string }[] = [];
export { teamRooms as __teamRooms };
const socketToRoom = new SocketBindings(); // socketId -> roomCode, com a marca de cada vínculo (P2-23-03)
export { socketToRoom as __socketToRoom };

/**
 * Uma ação da sala por vez (ver roomLock.ts): a trava da sala do socket, tomada na entrada do
 * manipulador e solta quando a ação terminou, com a gravação e a emissão. O código da sala é
 * lido na chegada da ação; o estado da sala, só depois de a trava ser obtida.
 *
 * P2-23-15: o vínculo é conferido de novo DEPOIS da recuperação assíncrona da memória (a releitura
 * do banco espera, e trocar de mesa não toma esta trava), e a operação recebe a sala já
 * validada (`RoomActionContext`): nenhum manipulador consulta o vínculo do socket de novo.
 */
type RoomActionContext = { code: string | undefined; room: RoomData | null; teamRoom: TeamRoomData | null };

function inRoom<T>(socketId: string, cb: ((response: unknown) => void) | undefined, operation: (ctx: RoomActionContext) => Promise<T>): Promise<T | undefined> {
  // O vínculo da sala é lido na chegada (define a fila) e conferido de novo ao entrar na trava:
  // se o socket mudou de mesa enquanto esperava, a ação de outra mesa não roda sob esta trava.
  const code = socketToRoom.get(socketId);
  const mark = socketToRoom.mark(socketId);
  const label = currentSocketEvent() ?? "ação do jogador";
  // P2-23-26: a cota da fila é do USUÁRIO autenticado (várias conexões do mesmo usuário dividem a mesma).
  const owner = socketToUser.get(socketId)?.userId ?? `socket:${socketId}`;
  // Mesma mesa e mesmo vínculo: uma ida e volta (A→B→A) enquanto a ação esperava também cancela.
  const stillBound = () => socketToRoom.get(socketId) === code && socketToRoom.mark(socketId) === mark;
  const roomOf = () => (code ? rooms.get(code) ?? teamRooms.get(code) : undefined);
  const canceled = () => {
    cb?.({ error: "A mesa mudou antes desta ação; ela foi cancelada" });
    return undefined;
  };
  return admitted(cb, withRoomLock(code, async () => {
    if (!stillBound()) return canceled();
    const seen = roomOf();
    // Uma gravação anterior ficou sem confirmação e o banco ainda não respondeu: a ação não roda
    // sobre uma memória que pode ter uma jogada fantasma (ou não ter uma jogada gravada).
    if (!await trustRoomMemory(code)) {
      cb?.({ error: ROOM_STORE_UNCONFIRMED });
      return undefined;
    }
    // A releitura esperou o banco: o socket pode ter ido para outra mesa e voltado (A→B→A), ou a
    // cópia da sala pode ter sido trocada. A ação antiga não age sobre o vínculo novo.
    if (!stillBound() || roomOf() !== seen) return canceled();
    return operation({ code, room: code ? rooms.get(code) ?? null : null, teamRoom: code ? teamRooms.get(code) ?? null : null });
  }, { label, essential: false, owner }));
}

const ROOM_BUSY = "A mesa está com muitas ações na fila. Aguarde um instante e tente de novo.";

/** Ação de jogador recusada na entrada porque a fila da mesa está cheia (P3-23-09): responde e não roda. */
function admitted<T>(cb: ((response: unknown) => void) | undefined, queued: Promise<T>): Promise<T | undefined> {
  return queued.catch(error => {
    if (!(error instanceof RoomBusyError)) throw error;
    cb?.({ error: ROOM_BUSY, code: "room_busy", scope: error.scope });
    return undefined;
  });
}

const ROOM_STORE_UNCONFIRMED = "O servidor ainda não confirmou a última jogada desta mesa. Aguarde um instante e tente de novo.";

/**
 * P3-23-29. As salas a que os jogadores já disseram "partida pausada" (`room_unavailable`) e que
 * ainda não ouviram "partida retomada", com o motivo da pausa (trava presa por uma operação, ou
 * tarefas de fundo falhando). O aviso de retomada só sai quando todos os motivos acabaram E a
 * memória da sala está confirmada pelo banco (`storeDirty` falso).
 */
const pausedRooms = new Map<string, Set<string>>();

function announcePaused(io: Server, code: string, reason: string) {
  const reasons = pausedRooms.get(code) ?? new Set<string>();
  reasons.add(reason);
  pausedRooms.set(code, reasons);
  io.to(code).emit("game_error", { roomCode: code, code: "room_unavailable", message: ROOM_UNAVAILABLE });
}

/** O motivo `reason` da pausa acabou; avisa "retomada" se nenhum outro resta e o estado está confirmado. */
function announceRecoveredIfConfirmed(io: Server, room: RoomData | TeamRoomData, reason: string) {
  const reasons = pausedRooms.get(room.code);
  if (!reasons) return;
  reasons.delete(reason);
  settlePause(io, room);
}

function settlePause(io: Server, room: RoomData | TeamRoomData) {
  const reasons = pausedRooms.get(room.code);
  if (!reasons || reasons.size > 0 || room.storeDirty) return;
  pausedRooms.delete(room.code);
  io.to(room.code).emit("room_recovered", { roomCode: room.code, message: "Partida retomada." });
}

/**
 * P2-23-05. Antes de usar a memória de uma sala marcada (`storeDirty`, gravação sem
 * confirmação), relê o banco e reenvia aos jogadores o estado confirmado. Devolve false se o
 * banco ainda não respondeu: quem chamou não age sobre a memória e a marca continua.
 */
async function trustRoomMemory(code: string | undefined): Promise<boolean> {
  if (!code) return true;
  const room = rooms.get(code) ?? teamRooms.get(code);
  if (!room?.storeDirty) return true;
  let latest: Awaited<ReturnType<typeof reconcileWithStore>>;
  try {
    latest = await reconcileWithStore(room);
  } catch (error) {
    console.error(`[Snapshot] sala ${code}: o banco ainda não confirmou a última gravação`, error);
    return false;
  }
  await publishReconciled(room, latest?.lastEventId ?? null);
  // A releitura confirmou o estado: se a sala estava "pausada" só por falta de confirmação, volta a andar.
  if (socketIo) settlePause(socketIo, room);
  return true;
}

/** Os jogadores recebem o estado confirmado depois de uma releitura (P2-23-05). */
async function publishReconciled(room: RoomData | TeamRoomData, lastEventId: string | null) {
  const io = socketIo;
  if (!io || !room.state) return;
  if ("participants" in room) {
    const state = room.state as TeamGameState;
    if (state.phase === "game_over" && state.winner) teamFinishHook?.(room, state.winner, lastEventId === "leave_match");
    else {
      emitTeamGameState(io, room);
      if (state.phase === "between_hands") scheduleNextTeamHandFor(io, room, "next_hand:resume");
    }
    return;
  }
  if (room.state.phase === "game_over") return deliverPersistedFinish(io, room);
  emitGameState(io, room);
  if (room.state.phase === "between_hands") scheduleNextHand(io, room, "next_hand:resume");
}

/** O anúncio do fim da mesa por equipes (definido em `initSocketServer`, onde mora o contador). */
let teamFinishHook: ((room: TeamRoomData, winner: Team, left?: boolean) => void) | null = null;
const socketToUser = new Map<string, { userId: number; userName: string }>(); // socketId -> user info
/**
 * P2-043-01/P3-043-02 (rodada 2): salas que cada socket assiste. A saída tira o socket só dessas salas
 * (sem percorrer todas as salas da memória) e apaga a entrada.
 */
const socketToWatchedRooms = new Map<string, Set<string>>();
const userToRoom = new Map<number, string>(); // userId -> roomCode (for reconnection)
/** Só para os testes (o ponteiro de mesa de cada jogador nesta instância). */
export { userToRoom as __userToRoom };
/** Mesas 1×1 cujo fim gravado já foi entregue a cada conexão (socketId -> salas); some na desconexão. */
const finishSentToSocket = new Map<string, Set<string>>();

/**
 * Reserva a entrega do fim da mesa `code` a esta conexão: devolve true só na primeira vez.
 * É o único controle de entrega do `game_over` 1×1, comum aos três caminhos (quem encerrou a
 * partida, a cópia de outra instância e a sincronização de uma conexão) e síncrono, então
 * dois caminhos em paralelo nunca emitem o mesmo fim duas vezes à mesma conexão.
 */
function reserveFinishFor(socketId: string, code: string): boolean {
  const sent = finishSentToSocket.get(socketId) ?? new Set<string>();
  finishSentToSocket.set(socketId, sent);
  if (sent.has(code)) return false;
  sent.add(code);
  return true;
}

/**
 * Emite o fim da mesa 1×1 a cada conexão desta instância que está na sala e ainda não o
 * recebeu (jogadores e espectadores, como o `io.to(sala)` de antes). Quem já recebeu por
 * sincronização individual é pulado; quem recebe aqui não recebe de novo depois.
 */
function emitFinishToRoom(io: Server, code: string, finish: unknown) {
  for (const id of Array.from(io.sockets.adapter.rooms.get(code) ?? [])) {
    const target = io.sockets.sockets.get(id);
    if (target && reserveFinishFor(id, code)) target.emit("game_over", finish);
  }
}
let socketIo: Server | null = null;

export type RulesTestFailureAlert = {
  executionId: number;
  passed: number;
  total: number;
  failedChecks: { title: string; group: string; detail?: string }[];
  createdAt: string;
};

/** Emite um aviso apenas para os administradores conectados nesta instância. */
export function emitRulesTestFailureToAdmins(alert: RulesTestFailureAlert): boolean {
  if (!socketIo) return false;
  socketIo.to("admins").emit("rules_test_failure", alert);
  return true;
}

/** Sessão que autenticou o socket: o jogador e a versão gravada no cookie. */
type SocketSession = { userId: number; sessionVersion: number };

/**
 * De quanto em quanto tempo os sockets desta instância são conferidos no banco, para
 * que um socket parado (que só recebe transmissões) também saia quando a sessão é
 * encerrada em outra instância. É o maior atraso possível nesse caso.
 */
export const SESSION_SWEEP_INTERVAL_MS = 2_000;

export type SocketSessionStatus = "current" | "revoked" | "unverifiable";

/**
 * A sessão do socket ainda vale? A versão é lida no banco a cada evento, sem cache: um
 * "sair de todos os aparelhos" ou uma senha nova feitos em outra instância valem já
 * para o próximo evento. Conta apagada conta como sessão encerrada. Se o banco não
 * responde, a resposta é "unverifiable": o evento é recusado (não passa sem conferir),
 * mas o socket fica, porque a sessão pode continuar valendo.
 */
export async function isSocketSessionCurrent(
  session: SocketSession | undefined,
  readVersions: typeof getSessionVersions = getSessionVersions,
): Promise<SocketSessionStatus> {
  if (!session) return "current";
  let versions: Map<number, number> | null;
  try {
    versions = await readVersions([session.userId]);
  } catch (error) {
    console.error("[Socket] Não foi possível conferir a sessão no banco:", error instanceof Error ? error.message : error);
    return "unverifiable";
  }
  if (!versions) return "unverifiable";
  const version = versions.get(session.userId);
  if (version === undefined) return "revoked";
  return isSessionCurrent(session.sessionVersion, version) ? "current" : "revoked";
}

/**
 * Tira o socket de todas as salas na hora, inclusive da sala do próprio id (por onde
 * passam as mensagens privadas, como a mão de cartas): nenhuma transmissão, pública ou
 * privada, chega mais a ele. Depois avisa o jogador e fecha a conexão.
 */
function cutOffSocket(socket: Socket, event: "session_revoked" | "session_unverifiable", message: string) {
  if ((socket.data as { revoked?: boolean }).revoked) return;
  (socket.data as { revoked?: boolean }).revoked = true;
  for (const room of Array.from(socket.rooms)) void socket.leave(room);
  socket.emit(event, { message });
  // Um instante para o aviso chegar ao jogador antes de fechar a conexão.
  setTimeout(() => socket.disconnect(true), 50);
}

function dropRevokedSocket(socket: Socket) {
  cutOffSocket(socket, "session_revoked", SESSION_REVOKED_MESSAGE);
}

/**
 * Por quanto tempo seguido a varredura aceita não conseguir conferir as sessões no banco
 * antes de cortar os sockets desta instância. Sem banco, nenhum evento passa (é recusado
 * como "unverifiable"), mas as transmissões seguiriam chegando: depois deste prazo, os
 * sockets autenticados saem das salas e caem, e só voltam com o banco de pé.
 */
export const SESSION_UNVERIFIABLE_GRACE_MS = 3 * SESSION_SWEEP_INTERVAL_MS;
let unverifiableSince: number | null = null;

/** Confere de uma vez os sockets desta instância e derruba os de sessão encerrada. */
export async function sweepRevokedSockets(
  readVersions: typeof getSessionVersions = getSessionVersions,
  now: number = Date.now(),
): Promise<number> {
  if (!socketIo) return 0;
  const sockets = Array.from(socketIo.sockets.sockets.values())
    .filter(socket => (socket.data as { session?: SocketSession; revoked?: boolean }).session && !socket.data.revoked);
  if (sockets.length === 0) {
    unverifiableSince = null;
    return 0;
  }
  let versions: Map<number, number> | null;
  try {
    versions = await readVersions(sockets.map(socket => (socket.data.session as SocketSession).userId));
  } catch (error) {
    console.error("[Socket] Varredura de sessões sem banco:", error instanceof Error ? error.message : error);
    versions = null;
  }
  if (!versions) {
    unverifiableSince ??= now;
    if (now - unverifiableSince < SESSION_UNVERIFIABLE_GRACE_MS) return 0;
    for (const socket of sockets) cutOffSocket(socket, "session_unverifiable", SESSION_UNVERIFIABLE_MESSAGE);
    unverifiableSince = null;
    return sockets.length;
  }
  unverifiableSince = null;
  let dropped = 0;
  for (const socket of sockets) {
    const session = socket.data.session as SocketSession;
    const version = versions.get(session.userId);
    if (version !== undefined && isSessionCurrent(session.sessionVersion, version)) continue;
    dropRevokedSocket(socket);
    dropped++;
  }
  return dropped;
}

/**
 * Derruba na hora as conexões em tempo real de um jogador nesta instância, depois de
 * "sair de todos os aparelhos" ou de uma senha nova. Nas outras instâncias, o próximo
 * evento do socket já é recusado (a versão vem do banco, sem cache) e a varredura
 * derruba os sockets parados em até SESSION_SWEEP_INTERVAL_MS.
 */
export function disconnectUserSockets(userId: number): number {
  if (!socketIo) return 0;
  let count = 0;
  for (const socket of Array.from(socketIo.sockets.sockets.values())) {
    const sessionUser = (socket.data as { session?: SocketSession }).session?.userId;
    const mappedUser = socketToUser.get(socket.id)?.userId;
    if (sessionUser !== userId && mappedUser !== userId) continue;
    dropRevokedSocket(socket);
    count++;
  }
  return count;
}

// Atomic counter: tracks players currently in an active (playing) game.
// Updated in startGame (+2) and endOnlineGame (-2) to avoid the inaccurate rooms.size × 2 estimate.
let playersInGame = 0;

// Matchmaking lock: prevents race conditions when two sockets call find_match simultaneously.
// Node.js is single-threaded but async gaps between queue check and room creation can cause
// the same queued player to be matched twice. The lock serialises the critical section.
let matchmakingLocked = false;

export function getTotalOnlinePlayers(usersBySocket: Iterable<{ userId: number }>): number {
  return new Set(Array.from(usersBySocket, user => user.userId)).size;
}

export function isWaitingRoomExpired(createdAt: Date | string | number, now = Date.now()): boolean {
  const createdAtMs = new Date(createdAt).getTime();
  return Number.isFinite(createdAtMs) && now - createdAtMs >= ROOM_WAIT_TIMEOUT_MS;
}

export function canJoinPrivateRoom(isPrivate: boolean, privateInviteeId: number | null, userId: number): boolean {
  return !isPrivate || privateInviteeId === userId;
}

/**
 * P1-005: quem pode ver uma partida de fora (listar ao vivo e assistir). Sala pública: qualquer um, como antes.
 * Sala particular (convite de amigo, mesa presencial, confronto de campeonato): só quem é dela, isto é, o
 * anfitrião, o convidado e quem ocupa o lugar de convidado.
 */
export function canWatchRoom(
  room: Pick<RoomData, "isPrivate" | "hostUserId" | "guestUserId" | "privateInviteeId">,
  userId: number | null | undefined,
): boolean {
  if (!room.isPrivate) return true;
  if (!userId) return false;
  return room.hostUserId === userId || room.guestUserId === userId || room.privateInviteeId === userId;
}

/** Prazo para o jogador voltar antes do W.O. (60 s, pedido do Will em 2026-12-13). O cliente lê o valor pelo evento `opponent_disconnected_temp`. */
export const DEFAULT_RECONNECT_GRACE_MS = 60_000;
let RECONNECT_GRACE_MS = DEFAULT_RECONNECT_GRACE_MS;
let WALKOVER_RETRY_MS = 5_000; // nova tentativa do W.O. quando o fim não pôde ser gravado
/** Só para testes: encurta o prazo de reconexão e a nova tentativa do W.O. `null` volta ao normal. */
export function configureWalkoverForTests(options: { graceMs: number; retryMs: number } | null) {
  RECONNECT_GRACE_MS = options?.graceMs ?? DEFAULT_RECONNECT_GRACE_MS;
  WALKOVER_RETRY_MS = options?.retryMs ?? 5_000;
}
const ROOM_WAIT_TIMEOUT_MS = 15 * 60 * 1000; // 15 minutes waiting for opponent
const TOURNAMENT_REGISTER_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes max in registering state
const TURN_TIMEOUT_MS = ENGINE_TURN_TIMEOUT_MS; // shared 30-second AFK limit

export type WaitingRoomSummary = {
  code: string;
  hostName: string;
  mode: string;
  stakeTier: string;
  region: string;
  spectators: number;
};

export type RoomFilters = {
  mode?: string;
  stakeTier?: string;
  region?: string;
};

const ROOM_MODES = new Set(["1v1", "desafio", "torneio"]);
const STAKE_TIERS = new Set(["amistoso", "baixo", "medio", "alto"]);
const ROOM_REGIONS = new Set(["BR", "1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12", "13", "14", "15", "16", "17", "18", "19", "20", "21", "22", "23", "24", "25", "26", "27", "28", "29", "30", "40"]);

function normalizeRoomValue(value: unknown, allowed: Set<string>, fallback: string): string {
  const normalized = typeof value === "string" ? value.trim().toUpperCase() : "";
  const matched = Array.from(allowed).find(item => item.toUpperCase() === normalized);
  return matched ?? fallback;
}

export function normalizeRoomPreferences(input: RoomFilters = {}) {
  return {
    mode: normalizeRoomValue(input.mode, ROOM_MODES, "1v1"),
    stakeTier: normalizeRoomValue(input.stakeTier, STAKE_TIERS, "amistoso"),
    region: normalizeRoomValue(input.region, ROOM_REGIONS, "40"),
  };
}

export function getWaitingRoomSummaries(
  roomCollection: Iterable<Pick<RoomData, "code" | "hostName" | "mode" | "stakeTier" | "region" | "state" | "guestSocket" | "spectators">>,
  filters: RoomFilters = {},
): WaitingRoomSummary[] {
  const normalizedFilters = normalizeRoomPreferences({
    mode: filters.mode === "all" ? undefined : filters.mode,
    stakeTier: filters.stakeTier === "all" ? undefined : filters.stakeTier,
    region: filters.region === "all" ? undefined : filters.region,
  });
  const modeFilter = filters.mode && filters.mode !== "all" ? normalizedFilters.mode : null;
  const stakeFilter = filters.stakeTier && filters.stakeTier !== "all" ? normalizedFilters.stakeTier : null;
  const regionFilter = filters.region && filters.region !== "all" ? normalizedFilters.region : null;
  return Array.from(roomCollection)
    .filter(room => room.state === null && !room.guestSocket)
    .filter(room => (!modeFilter || room.mode === modeFilter) && (!stakeFilter || room.stakeTier === stakeFilter) && (!regionFilter || room.region === regionFilter))
    .map(room => ({
      code: room.code,
      hostName: room.hostName,
      mode: room.mode,
      stakeTier: room.stakeTier,
      region: room.region,
      spectators: room.spectators.size,
    }));
}

/**
 * Comandos únicos e condicionais sobre a mesma sala (a entrada do convidado e a limpeza de salas vencidas) podem
 * se cruzar na ordem das travas do InnoDB: a limpeza percorre o índice de status e depois a chave primária, a
 * entrada faz o contrário. O banco desfaz uma das duas por inteiro (ER_LOCK_DEADLOCK); como a condição está no
 * próprio UPDATE, refazer é seguro e o resultado é o mesmo que o da ordem inversa.
 */
export async function retryOnDeadlock<T>(run: () => Promise<T>, attempts = 3): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try { return await run(); }
    catch (error) {
      if (attempt >= attempts || !isRetryableTransactionError(error)) throw error;
    }
  }
}

const STALE_WAITING_MS = 10 * 60 * 1000; // 10 min without a guest

/**
 * Fecha salas 'waiting' vencidas. Em Autoscale, uma sala pode ter sido criada por outra instância; o Map
 * local não é critério de abandono. Somente a idade persistida decide, e a decisão é do próprio UPDATE:
 * só fecha quem AINDA está 'waiting' e sem convidado, e vencida. Se o convidado entrou no meio (a sala
 * virou 'playing'), a condição falha e nada é sobrescrito.
 */
export async function closeStaleWaitingRooms(now: Date): Promise<number> {
  const d = await db();
  const cutoff = new Date(now.getTime() - STALE_WAITING_MS);
  const closed = await retryOnDeadlock(() => d.update(onlineRooms)
    .set({ status: 'abandoned' })
    .where(and(
      eq(onlineRooms.status, 'waiting'),
      sql`${onlineRooms.guestId} IS NULL`,
      lt(onlineRooms.updatedAt, cutoff),
    )));
  const count = Number(closed[0].affectedRows ?? 0);
  if (count > 0) console.log(`[Cleanup] Closed ${count} stale waiting room(s)`);
  return count;
}

// Map of tournamentId -> registration timeout timer
const tournamentRegisterTimers = new Map<number, ReturnType<typeof setTimeout>>();

/**
 * Prazo de inscrição = (horário marcado, ou a criação, se não há horário) + 30 min. A decisão de cancelar
 * é sempre do banco: o UPDATE só casa se o prazo PERSISTIDO já venceu. Assim um temporizador antigo (de outra
 * instância, ou já em execução quando o horário foi editado) não cancela um torneio reagendado.
 */
export async function cancelExpiredRegistration(io: Server, tournamentId: number, nowMs = Date.now()): Promise<"cancelled" | "not_due" | "gone"> {
  const database = await db();
  const cutoff = new Date(nowMs - TOURNAMENT_REGISTER_TIMEOUT_MS);
  const [cancelled] = await database.update(onlineTournaments).set({ status: "cancelled" })
    .where(and(
      eq(onlineTournaments.id, tournamentId),
      eq(onlineTournaments.status, "registering"),
      sql`COALESCE(${onlineTournaments.scheduledStartAt}, ${onlineTournaments.createdAt}) <= ${cutoff}`,
    ));
  if (cancelled.affectedRows > 0) {
    io.to(`tournament_${tournamentId}`).emit("tournament_cancelled", { tournamentId, reason: "Tempo de inscrição esgotado" });
    console.log(`[Tournament] Tournament ${tournamentId} cancelled due to registration timeout`);
    return "cancelled";
  }
  const [still] = await database.select({ status: onlineTournaments.status, scheduledStartAt: onlineTournaments.scheduledStartAt, createdAt: onlineTournaments.createdAt })
    .from(onlineTournaments).where(eq(onlineTournaments.id, tournamentId));
  if (still?.status === "registering") {
    // Ainda em inscrição e o prazo persistido não venceu (horário editado): rearma pelo prazo atual.
    armTournamentRegistrationTimer(io, tournamentId, still.scheduledStartAt ?? null, still.createdAt);
    return "not_due";
  }
  return "gone";
}

/** (Re)arma o aviso do fim do prazo de inscrição; quem decide cancelar é cancelExpiredRegistration. */
function armTournamentRegistrationTimer(io: Server, tournamentId: number, scheduledStartAt: Date | null, createdAt: Date) {
  const previous = tournamentRegisterTimers.get(tournamentId);
  if (previous) clearTimeout(previous);
  const delay = tournamentRegistrationDelayMs(scheduledStartAt, createdAt, Date.now(), TOURNAMENT_REGISTER_TIMEOUT_MS);
  const timer = setTimeout(async () => {
    if (tournamentRegisterTimers.get(tournamentId) === timer) tournamentRegisterTimers.delete(tournamentId);
    try {
      await cancelExpiredRegistration(io, tournamentId);
    } catch (err) {
      console.error(`[Tournament] Error cancelling timed-out tournament ${tournamentId}:`, err);
    }
  }, delay);
  timer.unref?.();
  tournamentRegisterTimers.set(tournamentId, timer);
}

// ── Room code generator ──
function genCode(): string {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code: string;
  do {
    code = Array.from({ length: 4 }, () => chars[Math.floor(Math.random() * chars.length)]).join("");
  } while (rooms.has(code));
  return code;
}

function getTurnDeadline(state: GameState | TeamGameState): Date | null {
  if (["waiting", "between_hands", "game_over"].includes(state.phase)) return null;
  return new Date(state.turnStartedAt + state.turnTimeoutMs);
}

/** Privacidade de uma sala para quem assiste e lista partidas. */
export type RoomPrivacy = Pick<RoomData, "isPrivate" | "privateInviteeId">;

/** Sem a linha da sala no banco não se sabe se ela é particular: trata como particular (ninguém de fora assiste). */
export const UNKNOWN_ROOM_PRIVACY: RoomPrivacy = Object.freeze({ isPrivate: true, privateInviteeId: null });

/**
 * P1-038-01: a privacidade vem da linha autoritativa da sala (`onlineRooms`), gravada quando a sala foi
 * criada. Se a linha não existe ou o banco não responde, a sala volta como particular.
 */
export async function loadRoomPrivacy(roomCode: string): Promise<RoomPrivacy> {
  try {
    const [stored] = await (await db()).select({ isPrivate: onlineRooms.isPrivate, privateInviteeId: onlineRooms.privateInviteeId })
      .from(onlineRooms).where(eq(onlineRooms.code, roomCode)).limit(1);
    if (!stored) return { ...UNKNOWN_ROOM_PRIVACY };
    return { isPrivate: Boolean(stored.isPrivate), privateInviteeId: stored.privateInviteeId ?? null };
  } catch (error) {
    console.warn("[Socket] privacidade da sala indisponível; tratada como particular:", roomCode, error);
    return { ...UNKNOWN_ROOM_PRIVACY };
  }
}

function roomFromSnapshot(
  snapshot: NonNullable<Awaited<ReturnType<typeof getActiveOnlineGameByRoom>>>,
  privacy: RoomPrivacy = UNKNOWN_ROOM_PRIVACY,
): RoomData {
  const state = JSON.parse(snapshot.stateJson) as GameState;
  return {
    code: snapshot.roomCode,
    hostSocket: "",
    guestSocket: null,
    hostUserId: snapshot.player1Id,
    guestUserId: snapshot.player2Id,
    hostName: snapshot.player1Name,
    guestName: snapshot.player2Name,
    mode: "1v1",
    stakeTier: "amistoso",
    region: "BR",
    // P1-038-01: antes vinha sempre como pública (isPrivate: false), e a sala particular recuperada
    // de outra instância ou depois de um reinício passava a ser listada e assistida por qualquer um.
    isPrivate: privacy.isPrivate,
    privateInviteeId: privacy.privateInviteeId,
    state,
    playerMap: { p1: "", p2: "" },
    userMap: { p1: snapshot.player1Id, p2: snapshot.player2Id },
    nameMap: { p1: snapshot.player1Name, p2: snapshot.player2Name },
    startTime: new Date(snapshot.createdAt).getTime(),
    spectators: new Set(),
    tournamentId: null,
    disconnectedPlayers: new Map(),
    waitingTimer: null,
    waitingStartedAt: new Date(snapshot.createdAt).getTime(),
    turnTimer: null,
    turnTimerPlayer: null,
    snapshotVersion: snapshot.version,
  };
}

async function teamRoomFromSnapshot(snapshot: NonNullable<Awaited<ReturnType<typeof getActiveOnlineGameByRoom>>>): Promise<TeamRoomData | null> {
  const state = JSON.parse(snapshot.stateJson) as TeamGameState;
  if (state.kind !== "team") return null;
  const players = await listActiveOnlineGamePlayers(snapshot.roomCode);
  if (players.length !== state.playerOrder.length) return null;
  return {
    code: snapshot.roomCode,
    mode: state.mode,
    maxPlayers: state.playerOrder.length,
    hostUserId: players.find(player => player.seat === 1)?.userId ?? snapshot.player1Id,
    participants: new Map(players.map(player => [`p${player.seat}` as TeamPlayer, { userId: player.userId, userName: player.userName, seat: player.seat, team: player.team, socketId: null }])),
    state,
    waitingTimer: null,
    turnTimer: null,
    startTime: new Date(snapshot.createdAt).getTime(),
    snapshotVersion: snapshot.version,
  };
}

/**
 * O JSON do estado a gravar. Com a partida encerrada, leva junto uma obrigação nova do
 * resultado, no mesmo UPDATE que grava o fim: não há momento em que o fim esteja gravado
 * sem a obrigação. A obrigação só entra na memória da sala depois que a gravação deu
 * certo (`adoptWritten`); uma tentativa que falhou não deixa cópia nenhuma para trás.
 */
function stateJsonWithResult(
  state: GameState | TeamGameState,
  build: () => OnlineResultObligation,
): { json: string; obligation: OnlineResultObligation | null } {
  if (state.phase !== "game_over" || !state.winner) return { json: JSON.stringify(state), obligation: null };
  const obligation = build();
  return { json: JSON.stringify({ ...state, [ONLINE_RESULT_KEY]: obligation }), obligation };
}

/**
 * A gravação do fim não pegou porque a linha já está encerrada. Se o fim gravado é este
 * mesmo resultado (mesma fase, vencedor e placar, com obrigação), a sala adota o estado e a
 * obrigação gravados, que são a fonte de verdade, e não grava mais nada. Senão, nada é
 * adotado e a sala fica sem obrigação em memória.
 */
function adoptPersistedFinish(
  room: { state: GameState | TeamGameState | null; snapshotVersion: number | null; resultObligation?: OnlineResultObligation | null },
  latest: { status: string; stateJson: string; version: number } | null | undefined,
): boolean {
  const state = room.state;
  if (!latest || latest.status !== "finished" || !state || state.phase !== "game_over" || !state.winner) return false;
  const recorded = readOnlineResult(latest.stateJson);
  if (!recorded) return false;
  const persisted = recorded.state as { phase?: string; winner?: string; score?: Record<string, number> };
  const sameScore = JSON.stringify(persisted.score) === JSON.stringify(state.score);
  if (persisted.phase !== "game_over" || persisted.winner !== state.winner || !sameScore || recorded.obligation.winner !== state.winner) return false;
  const { [ONLINE_RESULT_KEY]: _obligation, ...persistedState } = recorded.state;
  room.state = persistedState as unknown as typeof state;
  room.resultObligation = recorded.obligation;
  room.snapshotVersion = latest.version;
  return true;
}

/** P2-23-30. Esta instância gravou a volta de geração `generation` do assento (e a confirmou). */
function noteOwnReturn(room: RoomData, role: Player, generation: number) {
  const own = room.ownReturnGens ?? (room.ownReturnGens = new Map());
  own.set(role, (own.get(role) ?? new Set<number>()).add(generation));
}

async function persistRoomState(room: RoomData, eventId: string): Promise<boolean> {
  if (!room.state || room.snapshotVersion === null) return true;
  // Memória sem confirmação (gravação anterior indeterminada): relê o banco, e a mudança
  // calculada sobre ela não é gravada. Lança se o banco ainda não responde.
  if (room.storeDirty) { await reconcileWithStore(room); return false; }
  const expectedVersion = room.snapshotVersion;
  // A marca vale pela hora em que o jogador VOLTOU, não pela da gravação: uma gravação tardia (o banco
  // voltou depois) não pode parecer uma volta posterior a uma nova queda do mesmo jogador (P2-23-24).
  const reconnectRole: Player | null = eventId === "reconnect:p1" ? "p1" : eventId === "reconnect:p2" ? "p2" : null;
  const reconnectAt = reconnectRole ? room.returnPending?.get(reconnectRole) ?? new Date() : undefined;
  // P2-23-30: cada volta gravada soma 1 à geração do assento, dentro do snapshot. A conta parte do que a sala
  // tem CONFIRMADO (a gravação é por versão: a mesma versão nunca recebe duas gerações); a memória só passa a
  // ter a geração nova depois que a gravação deu certo.
  const returnGeneration = reconnectRole ? (returnGenerationOf(room.state, reconnectRole) ?? 0) + 1 : undefined;
  // Rodada 7: cada gravação de volta leva uma identidade única no snapshot. A confirmação de uma resposta perdida
  // (`writeLandedDespiteError`) compara o snapshot inteiro: sem ela, a volta igual (mesma versão, mesmo estado,
  // mesma geração) gravada por OUTRA instância passaria por esta, e esta instância a contaria como sua.
  const written = reconnectRole && returnGeneration !== undefined ? withReturnGeneration(room.state, reconnectRole, returnGeneration, randomUUID()) : room.state;
  const final = stateJsonWithResult(written, () => newOnlineResultObligation({
      kind: "1v1",
      winner: room.state!.winner!,
      isWalkover: room.resultWalkover === true,
      startTime: room.startTime,
      mode: room.mode,
      tournamentId: room.tournamentId,
      score: room.state!.score,
  }));
  let persisted: boolean;
  try {
    persisted = await updateActiveOnlineGame(room.code, room.snapshotVersion, {
      stateJson: final.json,
      turnDeadline: getTurnDeadline(room.state),
      lastEventId: eventId,
      ...(eventId === "reconnect:p1" ? { player1ReconnectedAt: reconnectAt } : {}),
      ...(eventId === "reconnect:p2" ? { player2ReconnectedAt: reconnectAt } : {}),
      status: room.state.phase === "game_over" ? "finished" : "active",
    });
  } catch (error) {
    const mark = reconnectRole && reconnectAt ? { column: reconnectRole === "p1" ? "player1ReconnectedAt" as const : "player2ReconnectedAt" as const, since: reconnectAt } : undefined;
    if (await writeLandedDespiteError(room, expectedVersion, eventId, final.json, mark)) {
      if (reconnectRole && returnGeneration !== undefined) noteOwnReturn(room, reconnectRole, returnGeneration);
      return true;
    }
    throw error;
  }
  if (persisted) {
    room.snapshotVersion += 1;
    if (final.obligation) room.resultObligation = final.obligation;
    if (reconnectRole && returnGeneration !== undefined) {
      (room.state as unknown as Record<string, unknown>)[PRESENCE_KEY] = (written as unknown as Record<string, unknown>)[PRESENCE_KEY];
      noteOwnReturn(room, reconnectRole, returnGeneration);
    }
    return true;
  }
  // P2-23-25: a versão esperada não foi gravada. A memória fica com o que o banco CONFIRMA (a partida
  // em andamento ou o fim gravado, nunca com a mudança que não foi gravada, P2-17-18); sem leitura
  // confirmada a sala fica marcada e a chamada lança.
  const { latest, ownFinish } = await settleRejectedWrite(room);
  if (ownFinish) return true;
  if (latest.status === "active") room.adopted = { version: latest.version, eventId: latest.lastEventId };
  return false;
}

/** A versão e o evento que a última gravação perdida deixou na sala (ver persistRoomState). */
function adoptedByLostWrite(room: RoomData) {
  return room.adopted ?? null;
}

/** A sala passa a ter o estado final gravado, sem a obrigação do resultado. */
function adoptFinishedState(room: { state: unknown; snapshotVersion: number | null }, latest: { stateJson: string; version: number }) {
  const recorded = readOnlineResult(latest.stateJson);
  const persisted = (recorded?.state ?? JSON.parse(latest.stateJson)) as Record<string, unknown>;
  const { [ONLINE_RESULT_KEY]: _obligation, ...state } = persisted;
  room.state = state;
  room.snapshotVersion = latest.version;
}

/**
 * A releitura não confirmou a sala (P2-23-17): o banco não respondeu, a linha do snapshot não
 * existe ou o que está gravado não é um estado de partida. Em nenhum desses casos a memória
 * pode ser usada: a sala fica marcada (`storeDirty`) e nada joga, pontua, anuncia ou grava.
 */
export class SnapshotUnconfirmedError extends Error {
  constructor(readonly roomCode: string, readonly reason: "banco_indisponivel" | "ausente" | "invalido") {
    super(`snapshot da sala ${roomCode} não confirmado (${reason})`);
    this.name = "SnapshotUnconfirmedError";
  }
}

/**
 * O estado gravado da linha, ou lança `invalido`: JSON ilegível, ou um conteúdo que nenhuma versão do
 * servidor grava (P3-23-27: fase desconhecida, tipo de partida trocado, placar, mãos ou vencedor sem
 * sentido), não é uma partida e não confirma nada.
 */
function readStoredState(row: { roomCode: string; stateJson: string; status?: string }, expected?: StoredKind): Record<string, unknown> {
  let parsed: unknown;
  try { parsed = JSON.parse(row.stateJson); } catch { throw new SnapshotUnconfirmedError(row.roomCode, "invalido"); }
  const problem = storedStateProblem(parsed, expected, row.status);
  if (problem) {
    console.error(`[Snapshot] sala ${row.roomCode}: o que está gravado não é um estado de partida (${problem})`);
    throw new SnapshotUnconfirmedError(row.roomCode, "invalido");
  }
  return parsed as Record<string, unknown>;
}

/**
 * P2-23-05 e P2-23-17. A memória da sala passa a ser o que o banco guarda: a partida em
 * andamento, ou o fim gravado (com a obrigação do resultado, se é o mesmo fim que esta cópia
 * tentou gravar). A sala fica marcada (`storeDirty`) até a leitura CONFIRMAR um estado; se a
 * leitura lança, ou não devolve linha, ou devolve uma linha que não é um estado de partida, a
 * marca fica (`SnapshotUnconfirmedError`) e nada usa a memória (ações, sincronização,
 * reconexão, tarefas e gravações relêem antes). Ausência de exceção não é confirmação: o
 * leitor devolve null tanto sem banco quanto sem a linha, e uma sala que já gravou um snapshot
 * (`snapshotVersion`) não é liberada por uma linha que não aparece. Nunca desfaz às cegas: a
 * memória só muda para o que foi lido e validado. Devolve a linha crua lida (com o evento e a
 * versão da última gravação), ou null só se a sala nunca gravou nada.
 */
async function reconcileWithStore(room: RoomData | TeamRoomData) {
  return (await confirmFromStore(room))?.raw ?? null;
}

/**
 * A leitura confirmada de `reconcileWithStore` com o que a rodada 5 precisa saber dela: a linha
 * lida (`raw`), a linha com o prazo da liberação fechado (`latest`) e se o fim gravado é o fim que
 * ESTA cópia da sala tentou gravar (`ownFinish`: a sala adotou o estado e a obrigação gravados).
 */
async function confirmFromStore(room: RoomData | TeamRoomData) {
  const expected: StoredKind = "participants" in room ? "team" : "1v1";
  room.storeDirty = true;
  const raw = await getActiveOnlineGameByRoom(room.code);
  if (!raw) {
    if (!await getDb()) throw new SnapshotUnconfirmedError(room.code, "banco_indisponivel");
    if (room.snapshotVersion !== null) throw new SnapshotUnconfirmedError(room.code, "ausente");
    room.storeDirty = false; // a sala nunca gravou snapshot: não há o que confirmar
    return null;
  }
  readStoredState(raw, expected);
  const latest = await settledSnapshot(raw);
  // O fechamento do prazo da liberação relê a linha: se ela sumiu ou ficou ilegível nesse meio-tempo, não confirma.
  if (!latest) throw new SnapshotUnconfirmedError(room.code, "ausente");
  readStoredState(latest, expected);
  let ownFinish = false;
  if (latest.status === "active") {
    room.state = JSON.parse(latest.stateJson);
    room.snapshotVersion = latest.version;
  } else {
    // Encerrada (ou, sem ninguém que a grave hoje, abandonada): a sala fica com o estado gravado.
    ownFinish = adoptPersistedFinish(room, latest);
    if (!ownFinish) adoptFinishedState(room, latest);
  }
  if ("participants" in room && latest.status !== "active") room.leftMatch = latest.lastEventId === "leave_match";
  room.storeDirty = false;
  return { raw, latest, ownFinish };
}

/**
 * P2-23-25. A gravação foi RECUSADA (`updateActiveOnlineGame` devolveu false: outra gravação
 * ocupou a versão) e o que esta cópia calculou NÃO está no banco. A releitura é a recuperação
 * protegida de sempre (`confirmFromStore`): a sala continua marcada (`storeDirty`) até a leitura
 * confirmar um estado de partida; se a releitura lança, vem nula ou vem inválida, nada do que foi
 * calculado volta a ser usado, a recuperação segue sozinha em segundo plano e quem chamou recebe o
 * erro (a mesma saída de uma gravação indeterminada).
 */
async function settleRejectedWrite(room: RoomData | TeamRoomData) {
  let confirmed: Awaited<ReturnType<typeof confirmFromStore>>;
  try {
    confirmed = await confirmFromStore(room);
  } catch (error) {
    scheduleStoreRecovery(room);
    throw error;
  }
  if (!confirmed) {
    room.storeDirty = true;
    scheduleStoreRecovery(room);
    throw new SnapshotUnconfirmedError(room.code, "ausente");
  }
  return confirmed;
}

/**
 * A gravação lançou sem dizer se pegou (erro, banco fora, resposta perdida). Relê o banco e só
 * a reconhece como SUA se a linha é a que esta operação escreveria: a versão seguinte à esperada,
 * o mesmo evento e o MESMO estado gravado, byte a byte (P2-23-18). O evento sozinho descreve o
 * tipo da operação (`turn_timeout`, `call_truco`, `team_action:…`), não a operação: duas
 * instâncias que gravam o mesmo tipo de evento sobre a mesma versão produzem linhas iguais só se
 * o resultado for igual; nesse caso o que esta cópia anunciaria é exatamente o que está gravado.
 * Se a linha é de outra operação, a sala fica com o que o banco guarda e devolve false. Sem
 * leitura confirmada (banco fora, linha ausente ou ilegível), a sala fica marcada e devolve false.
 */
async function writeLandedDespiteError(
  room: RoomData | TeamRoomData, expectedVersion: number, eventId: string, attemptedJson: string,
  mark?: { column: "player1ReconnectedAt" | "player2ReconnectedAt"; since: Date },
): Promise<boolean> {
  try {
    const raw = await reconcileWithStore(room);
    if (!raw || raw.version !== expectedVersion + 1 || raw.lastEventId !== eventId || raw.stateJson !== attemptedJson) return false;
    // A marca de retorno mora numa coluna, fora do estado: um retorno igual (mesmo evento e mesmo estado)
    // gravado antes por outra instância só vale como o NOSSO se a marca dele é desta volta ou mais nova
    // (a coluna guarda segundos). Uma marca mais velha é de uma volta anterior: não prova esta.
    if (mark) {
      const at = raw[mark.column];
      if (!at || new Date(at).getTime() < Math.floor(mark.since.getTime() / 1_000) * 1_000) return false;
    }
    return true;
  } catch (readError) {
    console.error(`[Snapshot] sala ${room.code}: releitura depois de uma gravação sem confirmação falhou; a sala fica marcada`, readError);
    // P2-23-19: a gravação pode ter pegado (inclusive o FIM da partida) e nenhuma jogada nova está
    // a caminho: a recuperação segue sozinha, sem recarregar a página e sem nova ação.
    scheduleStoreRecovery(room);
    return false;
  }
}

/**
 * P2-23-19. Uma sala marcada (`storeDirty`) é relida em segundo plano, pelo controlador da sala
 * (nova tentativa, indisponibilidade, sondagem), até o banco confirmar. O que a releitura achar
 * é publicado: a partida em andamento (estado e próxima mão) ou o fim gravado (1×1, duplas e
 * trios), uma vez só. Repetir a chamada não duplica a tarefa.
 */
function scheduleStoreRecovery(room: RoomData | TeamRoomData) {
  const io = socketIo;
  if (!io) return;
  const tasks = "participants" in room ? teamRoomTasks(io, room) : oneVsOneTasks(io, room);
  tasks.run("store_recovery", () => withRoomLock(room.code, async () => {
    if (!room.storeDirty) return;
    if (!await trustRoomMemory(room.code)) throw new Error(`sala ${room.code}: o banco ainda não confirmou a última gravação`);
  }, { label: "store_recovery" }), { durable: true });
}

export { guardSocketHandlers };
/** Para os testes contra o banco (aplicação real da chave e gravação real do snapshot, sem socket). */
export { tournamentBracketApplier, persistRoomState, persistTeamRoomState, roomFromSnapshot };

// ── Initialize Socket.io ──
function voiceCue(roomCode: string, version: number, eventId: string | null, level: number) {
  const text = onlineVoiceText(eventId, level);
  return text ? { id: `${roomCode}:${version}`, roomCode, version, text } : undefined;
}

export function initSocketServer(httpServer: HttpServer): Server {
  warnIfSocketOriginsUnset();
  const io = new Server(httpServer, {
    // P2-003: só o próprio site (ou SOCKET_ALLOWED_ORIGINS) abre o socket com o cookie do jogador. O
    // allowRequest recusa o handshake; o cabeçalho CORS só vai para as origens configuradas (o próprio site
    // não precisa de CORS).
    // P3-041-03: o CORS usa a mesma decisão do handshake, com os cabeçalhos do próprio pedido; a origem
    // aceita recebe o cabeçalho com credenciais (o polling de uma origem listada leva o cookie).
    cors: (req, callback) => {
      const allowed = isAllowedSocketOrigin(req);
      callback(null, { origin: allowed ? req.headers.origin ?? false : false, credentials: allowed, methods: ["GET", "POST"] });
    },
    allowRequest: (req, callback) => {
      const allowed = isAllowedSocketOrigin(req);
      if (!allowed) {
        const detail = req.headers.origin === undefined ? `sem Origin, Sec-Fetch-Site ${String(req.headers["sec-fetch-site"])}` : `origem ${String(req.headers.origin)}`;
        console.warn(`[Socket] Handshake recusado: ${detail} não é deste site`);
      }
      callback(allowed ? null : "origin_not_allowed", allowed);
    },
    path: "/api/socketio",
    transports: ["websocket", "polling"],
  });
  socketIo = io;
  // P3-23-21: uma operação que segura a sala por muito tempo (o banco não responde) não solta a
  // trava, mas os jogadores sabem que a partida está pausada, e voltam a saber quando ela anda.
  // P3-23-29: a operação terminar não prova que a partida se recuperou. "Partida retomada" só sai com o
  // estado da sala confirmado no banco: se a operação lançou, ou a sala ficou marcada (gravação sem
  // confirmação), a sala é relida em segundo plano e o aviso sai quando essa leitura confirma.
  setRoomLockObserver({
    onStuck: code => { announcePaused(io, code, "trava"); },
    onFree: (code, _label, _forMs, outcome) => {
      const room = rooms.get(code) ?? teamRooms.get(code);
      if (!room) { pausedRooms.delete(code); return; }
      if (outcome === "error") {
        // Terminou com erro, possivelmente porque o banco não respondeu: nada está provado até a releitura.
        pausedRooms.get(code)?.delete("trava");
        room.storeDirty = true;
        scheduleStoreRecovery(room);
        return;
      }
      announceRecoveredIfConfirmed(io, room, "trava");
    },
  });
  const cleanChat = () => cleanExpiredChatMessages().catch(err => console.error("[Chat] Cleanup failed:", err));
  void cleanChat();
  const chatCleanupTimer = setInterval(() => void cleanChat(), 60 * 60 * 1000);
  // Obrigações de resultado pendentes de qualquer instância (inclusive de uma que caiu).
  let sweeping = false;
  const sweepResults = async () => {
    if (sweeping) return;
    sweeping = true;
    try {
      const database = await getDb();
      if (database) await sweepOnlineResults(database, tournamentBracketApplier(io));
    } catch (error) {
      console.error("[OnlineResult] varredura falhou:", error);
    } finally {
      sweeping = false;
    }
  };
  void sweepResults();
  // Sorteio automático no horário marcado e W.O. de quem não apareceu em 10 minutos.
  let sweepingTournaments = false;
  const sweepTournaments = async () => {
    if (sweepingTournaments) return;
    sweepingTournaments = true;
    try {
      await sweepScheduledTournaments(io);
      await sweepExpiredRegistrations(io);
      await sweepTournamentWalkovers(io);
    } catch (error) {
      console.error("[Tournament] varredura falhou:", error);
    } finally {
      sweepingTournaments = false;
    }
  };
  void sweepTournaments();
  const tournamentSweepTimer = setInterval(() => void sweepTournaments(), 30_000);
  tournamentSweepTimer.unref?.();
  httpServer.once("close", () => clearInterval(tournamentSweepTimer));
  const resultSweepTimer = setInterval(() => void sweepResults(), ONLINE_RESULT_SWEEP_MS);
  resultSweepTimer.unref();
  httpServer.once("close", () => clearInterval(resultSweepTimer));
  chatCleanupTimer.unref();
  httpServer.once("close", () => clearInterval(chatCleanupTimer));
  console.log("[Socket.io] Multiplayer server initialized");

  // ── Startup cleanup: closes only abandoned waiting rooms ──
  // Partidas em andamento são recuperadas do snapshot persistido; nunca devem
  // ser invalidadas só porque esta instância não possui a sala no Map local.

  async function cleanupStaleRooms() {
    try {
      await closeStaleWaitingRooms(new Date());
    } catch (e) {
      console.error('[Cleanup] Error during stale room cleanup:', e);
    }
  }

  // Execute apenas na inicialização: Cloud Run pode suspender instâncias e
  // timers recorrentes não são fonte de verdade para limpeza ou recuperação.
  void cleanupStaleRooms();

  // Avisos do campeonato para os jogadores ligados a esta instância (P2-17-15): o
  // sorteio, a chave, o confronto pronto e o campeão podem ter saído de outra instância.
  const relayTimer = setInterval(() => {
    void relayTournamentNotices(io).catch(error => console.error('[Tournament] Repasse de avisos falhou:', error));
  }, TOURNAMENT_RELAY_INTERVAL_MS);
  relayTimer.unref?.();
  httpServer.once("close", () => clearInterval(relayTimer));

  // Sockets parados também saem quando a sessão é encerrada em outra instância.
  const sessionSweep = setInterval(() => {
    void sweepRevokedSockets().catch(error => console.error('[Socket] Falha ao conferir sessões:', error));
  }, SESSION_SWEEP_INTERVAL_MS);
  sessionSweep.unref?.();

  // ── Helper: broadcast online stats ──
  function broadcastOnlineStats() {
    const totalOnline = getTotalOnlinePlayers(socketToUser.values());
    const inQueue = matchmakingQueue.length;
    // Use the atomic counter instead of rooms.size × 2, which was inaccurate:
    // it counted waiting rooms, rooms with only 1 player, and tournament BYE slots.
    io.emit("online_stats", { totalOnline, inQueue, inGame: playersInGame });
  }

  function broadcastWaitingRooms() {
    // O Map de salas pertence apenas a esta instância. Em Autoscale, transferir
    // esse conteúdo faria outro cliente substituir a lista global por um recorte
    // local. O evento é somente uma invalidação: cada cliente consulta o banco.
    io.emit("rooms_invalidated", { at: Date.now() });
  }

  /**
   * Fim da partida por equipes, depois de o snapshot final ter sido gravado. O anúncio
   * e o contador acontecem uma vez só; a marca da sala como encerrada pode ser
   * repetida sem efeito, então uma nova tentativa não duplica nada.
   */
  async function endTeamGame(room: TeamRoomData, winner: Team, left = false) {
    if (!room.state) return;
    if (!room.endAnnounced) {
      room.endAnnounced = true;
      if (room.countedInGame !== false) playersInGame = Math.max(0, playersInGame - room.maxPlayers);
      emitFinishToRoom(io, room.code, { roomCode: room.code, winner, score: room.state.score, teamGame: true, left });
      room.participants.forEach(participant => userToRoom.delete(participant.userId));
      broadcastOnlineStats();
    }
    // A obrigação foi gravada com o snapshot final: marca a sala como encerrada (repetível).
    const outcome = await settleOnlineResult(await db(), room.code, tournamentBracketApplier(io));
    // Sem snapshot com obrigação (não deveria acontecer): marca a sala como antes.
    if (outcome.status === "none") await (await db()).update(onlineRooms).set({ status: "finished" }).where(eq(onlineRooms.code, room.code));
  }

  function finishTeamGame(room: TeamRoomData, winner: Team, left = false) {
    // Durável: o anúncio acontece uma vez e a marca da sala pode ser repetida.
    teamRoomTasks(io, room).run("game_over", () => withRoomLock(room.code, () => endTeamGame(room, winner, left), { label: "game_over" }), { durable: true });
  }

  // A releitura de uma sala por equipes que achou o fim gravado anuncia por aqui (P2-23-05).
  teamFinishHook = finishTeamGame;

  io.on("connection", (socket: Socket) => {
    console.log(`[Socket] Connected: ${socket.id}`);
    guardSocketHandlers(socket, {
      checkSession: async () => {
        if ((socket.data as { revoked?: boolean }).revoked) return "revoked";
        const status = await isSocketSessionCurrent((socket.data as { session?: SocketSession }).session);
        if (status === "revoked") dropRevokedSocket(socket);
        return status;
      },
    });
    // Contagem do patrocinador: nenhuma jogada antes da hora de liberação gravada na partida.
    gateUntilRelease(socket, () => {
      const code = socketToRoom.get(socket.id);
      if (!code) return null;
      return rooms.get(code)?.state ?? teamRooms.get(code)?.state ?? null;
    });
    registerTimeSync(socket);
    // Send current stats to new connection
    setTimeout(() => {
      const totalOnline = getTotalOnlinePlayers(socketToUser.values());
      const inQueue = matchmakingQueue.length;
      socket.emit("online_stats", { totalOnline, inQueue, inGame: playersInGame });
    }, 500);
    // ── Auth: identify user (JWT-validated) ──
    // Security: instead of trusting the userId sent by the client (which could be
    // spoofed), we extract and verify the JWT from the Socket.IO handshake cookie.
    // Only if the JWT is valid do we accept the userId from the session payload.
    // For local-auth users (openId starts with 'local:'), the userId is cross-checked
    // against the DB to prevent impersonation.
    socket.on("auth", async (data: { userId: number; userName: string }, cb?: (res: { success: boolean; error?: string }) => void) => {
      try {
        const cookieHeader = socket.handshake.headers.cookie;
        const sessionCookie = getSessionCookieFromHeader(cookieHeader);

        if (sessionCookie) {
          // Verify JWT — this validates signature and expiry
          const session = await sdk.verifySession(sessionCookie);
          if (!session) {
            console.warn(`[Socket] Auth rejected for socket ${socket.id}: invalid JWT`);
            cb?.({ success: false, error: 'Invalid session' });
            return;
          }
          // JWT is valid — use the verified openId to look up the real userId in DB
          // This prevents a malicious client from passing a different userId
          const d = await getDb();
          const dbRows = d ? await d.select({ id: users.id, name: users.name, role: users.role, sessionVersion: users.sessionVersion })
            .from(users)
            .where(eq(users.openId, session.openId))
            .limit(1)
            .catch(() => []) : [];
          const dbUser = dbRows[0] ?? null;

          if (dbUser && !isSessionCurrent(session.sessionVersion, dbUser.sessionVersion)) {
            console.warn(`[Socket] Auth rejected for socket ${socket.id}: session revoked`);
            cb?.({ success: false, error: 'Invalid session' });
            return;
          }

          if (dbUser) {
            // Use the DB-verified userId and name — ignore what the client sent.
            // A versão do cookie fica no socket: cada evento seguinte confere se ela ainda vale.
            socket.data.session = { userId: dbUser.id, sessionVersion: session.sessionVersion } satisfies SocketSession;
            socketToUser.set(socket.id, { userId: dbUser.id, userName: dbUser.name || "Jogador" });
            // Corrida com a revogação: se a sessão foi encerrada entre a leitura acima e
            // o registro do socket, o "sair de todos" desta instância pode não ter visto
            // este socket. Uma segunda leitura, já com o socket registrado, fecha a brecha.
            if (await isSocketSessionCurrent(socket.data.session as SocketSession) !== "current") {
              socketToUser.delete(socket.id);
              socket.data.session = undefined;
              console.warn(`[Socket] Auth rejected for socket ${socket.id}: session revoked during auth`);
              cb?.({ success: false, error: 'Invalid session' });
              return;
            }
            if (dbUser.role === 'admin') socket.join('admins');
            broadcastOnlineStats();
            cb?.({ success: true });
            // Conexão nova (recarga, outro aparelho, reconexão): o estado do campeonato vem já.
            scheduleTournamentRelay(io);
            return;
          }
          // A valid JWT without a local row cannot safely be mapped to a numeric player.
          // Keep the socket unauthenticated until the HTTP session is synchronized.
          console.warn(`[Socket] Auth rejected: JWT user is not synchronized (openId: ${session.openId})`);
          cb?.({ success: false, error: 'User session is not synchronized' });
          return;
        }
        // Sem cookie, somente o desenvolvimento em loopback pode autenticar uma conta local.
        const localPayload = parseLocalSocketAuthPayload(data);
        if (process.env.NODE_ENV !== 'development' || !isLoopbackSocketAddress(socket.handshake.address) || !localPayload) {
          console.warn(`[Socket] Auth rejected: missing JWT cookie for socket ${socket.id}`);
          cb?.({ success: false, error: 'Authentication required' });
          return;
        }
        const d = await getDb();
        const localRows = d ? await d.select({ id: users.id, name: users.name, openId: users.openId })
          .from(users)
          .where(eq(users.id, localPayload.userId))
          .limit(1)
          .catch(() => []) : [];
        const localUser = localRows[0];
        if (!localUser || !localUser.openId.startsWith('local:')) {
          console.warn(`[Socket] Auth rejected: unknown local user for socket ${socket.id}`);
          cb?.({ success: false, error: 'Authentication required' });
          return;
        }
        console.warn(`[Socket] Loopback development auth for socket ${socket.id}, userId: ${localUser.id}`);
        socketToUser.set(socket.id, { userId: localUser.id, userName: localUser.name || "Jogador" });
        broadcastOnlineStats();
        cb?.({ success: true });
        scheduleTournamentRelay(io);
      } catch (err) {
        console.error(`[Socket] Auth error for socket ${socket.id}:`, err);
        cb?.({ success: false, error: 'Authentication failed' });
      }
    });

    socket.on("friendship_event", (data: { targetUserId?: number; kind?: "request" | "accepted" | "declined" }) => {
      const sender = socketToUser.get(socket.id);
      const targetUserId = Number(data?.targetUserId);
      if (!sender || !Number.isInteger(targetUserId) || targetUserId <= 0 || targetUserId === sender.userId) return;
      const kind = data.kind === "accepted" || data.kind === "declined" ? data.kind : "request";
      socketToUser.forEach((target, targetSocketId) => {
        if (target.userId === targetUserId) io.to(targetSocketId).emit("friendship_updated", { kind, senderId: sender.userId, senderName: sender.userName });
      });
    });

    // ── Mesa Presencial: cria uma sala privada liberada por QR Code temporário ──
    socket.on("create_in_person_table", async (data: { mode?: "1v1" | "2v2" | "3v3" }, cb) => {
      const user = socketToUser.get(socket.id);
      if (!user) return cb?.({ error: "Autenticação necessária" });
      if (userToRoom.has(user.userId)) return cb?.({ error: "Você já está em uma mesa" });
      const inPersonMode = data?.mode === "2v2" || data?.mode === "3v3" ? data.mode : "1v1";

      const code = genCode();
      const inviteToken = createInPersonInviteToken();
      const expiresAt = new Date(Date.now() + ROOM_WAIT_TIMEOUT_MS);
      let tableCapacity = inPersonMode === "1v1" ? 2 : inPersonMode === "2v2" ? 4 : 6;
      const room: RoomData = {
        code,
        hostSocket: socket.id,
        guestSocket: null,
        hostUserId: user.userId,
        guestUserId: null,
        hostName: user.userName,
        guestName: null,
        mode: inPersonMode,
        stakeTier: "amistoso",
        region: "BR",
        isPrivate: true,
        privateInviteeId: null,
        state: null,
        playerMap: { p1: socket.id, p2: "" },
        userMap: { p1: user.userId, p2: 0 },
        nameMap: { p1: user.userName, p2: "" },
        startTime: 0,
        spectators: new Set(),
        tournamentId: null,
        disconnectedPlayers: new Map(),
        waitingTimer: null,
        waitingStartedAt: Date.now(),
        turnTimer: null,
        turnTimerPlayer: null,
        snapshotVersion: null,
      };

      try {
        const d = await db();
        await d.insert(onlineRooms).values({
          code,
          hostId: user.userId,
          hostName: user.userName,
          mode: inPersonMode,
          stakeTier: "amistoso",
          region: "BR",
          isPrivate: true,
          privateInviteeId: null,
          status: "waiting",
          tournamentId: null,
        });
        const table = await createInPersonTable({ roomCode: code, hostId: user.userId, hostName: user.userName, inviteToken, expiresAt, mode: inPersonMode });
        tableCapacity = table.maxPlayers;
        await createUserNotification({
          userId: user.userId,
          kind: "in_person_table",
          title: "Mesa Presencial criada",
          body: `Mostre o QR Code para completar a mesa ${inPersonMode === "1v1" ? "mano a mano" : inPersonMode === "2v2" ? "de duplas" : "de trios"}. A entrada fica disponível por 15 minutos.`,
          metadata: { roomCode: code, mode: inPersonMode, maxPlayers: table.maxPlayers },
        });
      } catch (error) {
        console.error("[In-person] Could not create table", error);
        return cb?.({ error: "Não foi possível criar a Mesa Presencial. Tente novamente." });
      }

      if (inPersonMode !== "1v1") {
        const teamRoom: TeamRoomData = {
          code,
          mode: inPersonMode,
          maxPlayers: tableCapacity,
          hostUserId: user.userId,
          participants: new Map([["p1", { userId: user.userId, userName: user.userName, seat: 1, team: "A", socketId: socket.id }]]),
          state: null,
          waitingTimer: null,
          turnTimer: null,
          startTime: 0,
          snapshotVersion: null,
        };
        teamRooms.set(code, teamRoom);
        socketToRoom.set(socket.id, code);
        userToRoom.set(user.userId, code);
        socket.join(code);
        teamRoom.waitingTimer = setTimeout(() => {
          const active = teamRooms.get(code);
          if (!active || active.participants.size >= active.maxPlayers) return;
          io.to(code).emit("room_timeout", { code });
          teamRooms.delete(code);
          active.participants.forEach(participant => {
            if (participant.socketId) socketToRoom.delete(participant.socketId);
            userToRoom.delete(participant.userId);
          });
          void db().then(d => d.update(onlineRooms).set({ status: "abandoned" }).where(eq(onlineRooms.code, code))).catch(() => {});
          broadcastWaitingRooms();
        }, ROOM_WAIT_TIMEOUT_MS);
        return cb?.({ success: true, code, inviteToken, mode: inPersonMode, maxPlayers: tableCapacity, expiresAt: expiresAt.toISOString() });
      }

      rooms.set(code, room);
      socketToRoom.set(socket.id, code);
      userToRoom.set(user.userId, code);
      socket.join(code);
      room.waitingTimer = setTimeout(() => {
        const active = rooms.get(code);
        if (!active || active.guestSocket) return;
        io.to(active.hostSocket).emit("room_timeout", { code });
        rooms.delete(code);
        socketToRoom.delete(active.hostSocket);
        userToRoom.delete(active.hostUserId);
        void db().then(d => d.update(onlineRooms).set({ status: "abandoned" }).where(eq(onlineRooms.code, code))).catch(() => {});
        broadcastWaitingRooms();
      }, ROOM_WAIT_TIMEOUT_MS);
      cb?.({ success: true, code, inviteToken, mode: inPersonMode, maxPlayers: inPersonMode === "1v1" ? 2 : inPersonMode === "2v2" ? 4 : 6, expiresAt: expiresAt.toISOString() });
    });

    // ── Create Room ──
    socket.on("create_room", async (data: { mode?: string; stakeTier?: string; region?: string; tournamentId?: number; privateInviteeId?: number }, cb) => {
      const user = socketToUser.get(socket.id);
      if (!user) return cb?.({ error: "Not authenticated" });
      const blockedMessage = await onlineBlockError(user.userId);
      if (blockedMessage) return cb?.({ error: blockedMessage });
      const privateInviteeId = Number.isInteger(data?.privateInviteeId) && Number(data.privateInviteeId) > 0 ? Number(data.privateInviteeId) : null;
      if (privateInviteeId && !await areFriends(user.userId, privateInviteeId)) return cb?.({ error: "Convites privados exigem amizade confirmada" });
      const preferences = normalizeRoomPreferences(data);

      const code = genCode();
      const room: RoomData = {
        code,
        hostSocket: socket.id,
        guestSocket: null,
        hostUserId: user.userId,
        guestUserId: null,
        hostName: user.userName,
        guestName: null,
        mode: preferences.mode,
        stakeTier: preferences.stakeTier,
        region: preferences.region,
        isPrivate: Boolean(privateInviteeId),
        privateInviteeId,
        state: null,
        playerMap: { p1: socket.id, p2: "" },
        userMap: { p1: user.userId, p2: 0 },
        nameMap: { p1: user.userName, p2: "" },
        startTime: 0,
        spectators: new Set(),
        tournamentId: data.tournamentId || null,
        disconnectedPlayers: new Map(),
        waitingTimer: null,
        waitingStartedAt: Date.now(),
        turnTimer: null,
        turnTimerPlayer: null,
        snapshotVersion: null,
      };
      rooms.set(code, room);
      socketToRoom.set(socket.id, code);
      userToRoom.set(user.userId, code);
      socket.join(code);

      // Start waiting timeout — close room if no guest joins in 15 minutes
      room.waitingTimer = setTimeout(() => void expireWaitingRoom(io, code, broadcastWaitingRooms), ROOM_WAIT_TIMEOUT_MS);

      // Persistir antes de anunciar a sala. O banco é a fonte compartilhada entre
      // instâncias Autoscale; uma sala que não foi salva não pode ser descoberta.
      if (typeof user.userId === 'number') {
        try {
          await (await db()).insert(onlineRooms).values({
            code,
            hostId: user.userId,
            hostName: user.userName,
            mode: preferences.mode,
            stakeTier: preferences.stakeTier,
            region: preferences.region,
            isPrivate: Boolean(privateInviteeId),
            privateInviteeId,
            status: "waiting",
            tournamentId: data.tournamentId || null,
          });
        } catch (e: unknown) {
          console.error("[Socket] DB room insert error:", e);
          if (room.waitingTimer) clearTimeout(room.waitingTimer);
          rooms.delete(code);
          socketToRoom.delete(socket.id);
          userToRoom.delete(user.userId);
          socket.leave(code);
          cb?.({ error: "Não foi possível abrir a sala. Tente novamente." });
          return;
        }
      }

      if (privateInviteeId) {
        await createFriendGameInvite(user.userId, privateInviteeId, code);
        socketToUser.forEach((target, targetSocketId) => {
          if (target.userId === privateInviteeId) io.to(targetSocketId).emit("friend_game_invite", { roomCode: code, senderId: user.userId, senderName: user.userName, mode: preferences.mode, stakeTier: preferences.stakeTier, region: preferences.region });
        });
      }
      cb?.({ success: true, code, isPrivate: Boolean(privateInviteeId) });
      broadcastWaitingRooms();
      console.log(`[Socket] Room ${code} created by ${user.userName}`);
    });

    // ── Recover waiting room after a refresh or an Autoscale handoff ──
    socket.on("recover_waiting_room", async (data: { code?: string } | undefined, cb) => {
      const user = socketToUser.get(socket.id);
      if (!user) return cb?.({ error: "Not authenticated" });
      const roomQuery = and(
        eq(onlineRooms.hostId, user.userId),
        sql`${onlineRooms.status} IN ('waiting', 'playing')`,
        data?.code ? eq(onlineRooms.code, data.code.toUpperCase()) : undefined,
      );
      const [storedRoom] = await (await db()).select().from(onlineRooms)
        .where(roomQuery)
        .orderBy(desc(onlineRooms.createdAt))
        .limit(1);
      if (!storedRoom) return cb?.({ found: false });

      const isWaiting = storedRoom.status === "waiting";
      const elapsedMs = Date.now() - new Date(storedRoom.createdAt).getTime();
      const remainingMs = ROOM_WAIT_TIMEOUT_MS - elapsedMs;
      if (isWaiting && isWaitingRoomExpired(storedRoom.createdAt)) {
        await (await db()).update(onlineRooms).set({ status: "abandoned" }).where(eq(onlineRooms.code, storedRoom.code));
        return cb?.({ found: false });
      }

      let room = rooms.get(storedRoom.code);
      if (!room) {
        room = {
          code: storedRoom.code,
          hostSocket: socket.id,
          guestSocket: null,
          hostUserId: storedRoom.hostId,
          guestUserId: storedRoom.guestId ?? null,
          hostName: storedRoom.hostName,
          guestName: storedRoom.guestName ?? null,
          mode: storedRoom.mode,
          stakeTier: storedRoom.stakeTier,
          region: storedRoom.region,
          isPrivate: Boolean(storedRoom.isPrivate),
          privateInviteeId: storedRoom.privateInviteeId ?? null,
          state: null,
          playerMap: { p1: socket.id, p2: "" },
          userMap: { p1: storedRoom.hostId, p2: storedRoom.guestId ?? 0 },
          nameMap: { p1: storedRoom.hostName, p2: storedRoom.guestName ?? "" },
          startTime: 0,
          spectators: new Set(),
          tournamentId: storedRoom.tournamentId,
          disconnectedPlayers: new Map(),
          waitingTimer: null,
          waitingStartedAt: new Date(storedRoom.createdAt).getTime(),
          turnTimer: null,
          turnTimerPlayer: null,
          snapshotVersion: null,
        };
        rooms.set(room.code, room);
      }
      if (room.waitingTimer) clearTimeout(room.waitingTimer);
      room.hostSocket = socket.id;
      room.playerMap.p1 = socket.id;
      socketToRoom.set(socket.id, room.code);
      userToRoom.set(user.userId, room.code);
      socket.join(room.code);
      if (isWaiting) {
        const code = room.code;
        room.waitingTimer = setTimeout(() => void expireWaitingRoom(io, code, broadcastWaitingRooms), remainingMs);
      }
      cb?.({ found: true, started: !isWaiting, code: room.code, mode: room.mode, stakeTier: room.stakeTier, region: room.region });
    });

    // ── Join Room ──
    socket.on("join_room", async (data: { code: string; inPersonToken?: string }, cb) => {
      const user = socketToUser.get(socket.id);
      if (!user) return cb?.({ error: "Not authenticated" });

      if (typeof data?.code !== "string") return cb?.({ error: "Informe o código da sala" });
      const blockedMessage = await onlineBlockError(user.userId);
      if (blockedMessage) return cb?.({ error: blockedMessage });
      const code = data.code.toUpperCase();
      if (!canUseRoomScope(userToRoom.get(user.userId), code)) return cb?.({ error: "Você já está vinculado a outra mesa" });
      const teamInvite = typeof data.inPersonToken === "string" && data.inPersonToken.length >= 20
        ? await validateInPersonTableInvite(code, data.inPersonToken, user.userId)
        : null;
      if (teamInvite?.valid && teamInvite.mode && teamInvite.mode !== "1v1") {
        const claim = await claimInPersonTableSeat({ roomCode: code, inviteToken: data.inPersonToken!, userId: user.userId, userName: user.userName });
        if (!claim.valid || !claim.mode || !claim.seat || !claim.team || !claim.participants) return cb?.({ error: claim.reason || "Não foi possível ocupar esta vaga" });
        let teamRoom = teamRooms.get(code);
        if (!teamRoom) {
          teamRoom = {
            code,
            mode: claim.mode as TeamMode,
            maxPlayers: claim.maxPlayers || claim.participants.length,
            hostUserId: claim.participants[0].userId,
            participants: new Map(),
          state: null,
          waitingTimer: null,
          turnTimer: null,
            startTime: 0,
            snapshotVersion: null,
          };
          teamRooms.set(code, teamRoom);
        }
        teamRoom.participants = new Map(claim.participants.map(participant => {
          const role = `p${participant.seat}` as TeamPlayer;
          return [role, { ...participant, socketId: participant.userId === user.userId ? socket.id : (teamRoom!.participants.get(role)?.socketId ?? null) }];
        }));
        socketToRoom.set(socket.id, code);
        userToRoom.set(user.userId, code);
        socket.join(code);
        io.to(code).emit("in_person_players_updated", { code, mode: claim.mode, maxPlayers: claim.maxPlayers, participants: claim.participants });
        if (!claim.ready) {
          return cb?.({ success: true, waiting: true, code, mode: claim.mode, team: claim.team, seat: claim.seat, maxPlayers: claim.maxPlayers, participants: claim.participants });
        }
        if (teamRoom.waitingTimer) { clearTimeout(teamRoom.waitingTimer); teamRoom.waitingTimer = null; }
        await (await db()).update(onlineRooms).set({ status: "playing" }).where(eq(onlineRooms.code, code));
        cb?.({ success: true, waiting: false, code, mode: claim.mode, team: claim.team, seat: claim.seat, maxPlayers: claim.maxPlayers, participants: claim.participants });
        setTimeout(() => startTeamGameTask(io, code), 800);
        return;
      }
      let room = rooms.get(code);
      if (!room) {
        const [storedRoom] = await (await db()).select().from(onlineRooms)
          .where(eq(onlineRooms.code, code))
          .limit(1);
        if (!storedRoom || storedRoom.status !== "waiting") return cb?.({ error: "Sala não encontrada" });
        room = {
          code: storedRoom.code,
          hostSocket: "",
          guestSocket: null,
          hostUserId: storedRoom.hostId,
          guestUserId: null,
          hostName: storedRoom.hostName,
          guestName: null,
          mode: storedRoom.mode,
          stakeTier: storedRoom.stakeTier,
          region: storedRoom.region,
          isPrivate: Boolean(storedRoom.isPrivate),
          privateInviteeId: storedRoom.privateInviteeId ?? null,
          state: null,
          playerMap: { p1: "", p2: "" },
          userMap: { p1: storedRoom.hostId, p2: 0 },
          nameMap: { p1: storedRoom.hostName, p2: "" },
          startTime: 0,
          spectators: new Set(),
          tournamentId: storedRoom.tournamentId,
          disconnectedPlayers: new Map(),
          waitingTimer: null,
          waitingStartedAt: new Date(storedRoom.createdAt).getTime(),
          turnTimer: null,
          turnTimerPlayer: null,
          snapshotVersion: null,
        };
        rooms.set(code, room);
      }
      if (room.guestSocket) return cb?.({ error: "Sala cheia" });
      if (room.hostUserId === user.userId) return cb?.({ error: "Não pode jogar contra si mesmo" });
      const inPersonInvite = typeof data.inPersonToken === "string" && data.inPersonToken.length >= 20
        ? await validateInPersonTableInvite(code, data.inPersonToken, user.userId)
        : null;
      const hasInPersonInvite = Boolean(inPersonInvite?.valid);
      if (!canJoinPrivateRoom(room.isPrivate, room.privateInviteeId, user.userId) && !hasInPersonInvite) {
        return cb?.({ error: inPersonInvite?.reason || "Esta sala privada não foi convidada para você" });
      }

      const reservationDb = await db();
      const reservation = await retryOnDeadlock(() => reservationDb.update(onlineRooms)
        .set({ guestId: user.userId, guestName: user.userName, status: "playing" })
        .where(and(
          eq(onlineRooms.code, code),
          eq(onlineRooms.status, "waiting"),
          sql`${onlineRooms.guestId} IS NULL`,
        )));
      if (reservation[0].affectedRows !== 1) return cb?.({ error: "Sala cheia ou indisponível" });
      if (room.isPrivate) await claimFriendGameInvite(user.userId, code);
      if (hasInPersonInvite) await confirmInPersonTableGuest(code, user.userId);

      // Cancel waiting timeout — opponent joined
      if (room.waitingTimer) { clearTimeout(room.waitingTimer); room.waitingTimer = null; }
      room.guestSocket = socket.id;
      room.guestUserId = user.userId;
      room.guestName = user.userName;
      room.playerMap.p2 = socket.id;
      room.userMap.p2 = user.userId;
      room.nameMap.p2 = user.userName;
      socketToRoom.set(socket.id, code);
      userToRoom.set(user.userId, code);  // ← Track user for reconnection
      socket.join(code);
      // Notify host
      io.to(room.hostSocket).emit("guest_joined", {
        roomCode: code,
        guestName: user.userName,
        guestId: user.userId,
      });

      cb?.({ success: true, hostName: room.hostName, showChat: true });
      broadcastWaitingRooms();
      console.log(`[Socket] ${user.userName} joined room ${code}`);
      console.log(`[Socket] Room ${code} now has 2 players - starting game...`);

      // Auto-start game after short delay
      setTimeout(() => startGameTask(io, code), 800);
    });

    // ── Matchmaking ──
    socket.on("find_match", async (data: { mode?: string }, cb) => {
      const user = socketToUser.get(socket.id);
      if (!user) return cb?.({ error: "Not authenticated" });
      const blockedMessage = await onlineBlockError(user.userId);
      if (blockedMessage) return cb?.({ error: blockedMessage });

      // Guard against race conditions: although Node.js is single-threaded, async gaps
      // between the queue check and room creation could allow two concurrent find_match
      // calls to pair the same queued player with two different newcomers. The lock
      // serialises the critical section so only one pairing happens at a time.
      if (matchmakingLocked) {
        // Retry after a short delay so the caller is not silently dropped
        setTimeout(() => {
          socket.emit("queue_retry");
        }, 50);
        return cb?.({ queued: true, retrying: true });
      }
      matchmakingLocked = true;

      const mode = data.mode || "1v1";
      // Check if already in queue
      const existing = matchmakingQueue.findIndex(q => q.userId === user.userId);
      if (existing >= 0) matchmakingQueue.splice(existing, 1);

      // Try to find a match
      const matchIdx = matchmakingQueue.findIndex(q => q.mode === mode && q.userId !== user.userId);
      if (matchIdx >= 0) {
        const opponent = matchmakingQueue.splice(matchIdx, 1)[0];
        matchmakingLocked = false; // release lock before async work
        // Create room and put both in
        const code = genCode();
        const room: RoomData = {
          code,
          hostSocket: opponent.socketId,
          guestSocket: socket.id,
          hostUserId: opponent.userId,
          guestUserId: user.userId,
          hostName: opponent.userName,
          guestName: user.userName,
          mode,
          stakeTier: "amistoso",
          region: "BR",
          isPrivate: false,
          privateInviteeId: null,
          state: null,
          playerMap: { p1: opponent.socketId, p2: socket.id },
          userMap: { p1: opponent.userId, p2: user.userId },
          nameMap: { p1: opponent.userName, p2: user.userName },
          startTime: 0,
          spectators: new Set(),
          tournamentId: null,
          disconnectedPlayers: new Map(),
          waitingTimer: null,
          waitingStartedAt: Date.now(),
          turnTimer: null,
          turnTimerPlayer: null,
          snapshotVersion: null,
        };
        rooms.set(code, room);
        socketToRoom.set(opponent.socketId, code);
        socketToRoom.set(socket.id, code);
        userToRoom.set(opponent.userId, code);  // ← Track opponent for reconnection
        userToRoom.set(user.userId, code);      // ← Track user for reconnection

        const opponentSocket = io.sockets.sockets.get(opponent.socketId);
        opponentSocket?.join(code);
        socket.join(code);

        // Persist
        db().then(d => d.insert(onlineRooms).values({
          code,
          hostId: opponent.userId,
          hostName: opponent.userName,
          guestId: user.userId,
          guestName: user.userName,
          mode,
          stakeTier: "amistoso",
          region: "BR",
          status: "playing",
        })).catch(e => console.error("[Socket] DB error:", e));

        io.to(opponent.socketId).emit("match_found", {
          code, opponentName: user.userName, role: "host",
        });
        socket.emit("match_found", {
          code, opponentName: opponent.userName, role: "guest",
        });

        cb?.({ matched: true, code });
        console.log(`[Socket] Match found: ${opponent.userName} vs ${user.userName} in ${code}`);

        setTimeout(() => startGameTask(io, code), 800);
      } else {
        // Add to queue
        matchmakingQueue.push({ socketId: socket.id, userId: user.userId, userName: user.userName, mode });
        matchmakingLocked = false; // release lock
        cb?.({ queued: true });
        socket.emit("queue_update", { position: matchmakingQueue.filter(q => q.mode === mode).length });
        console.log(`[Socket] ${user.userName} queued for ${mode}`);
        broadcastOnlineStats();
      }
    });

    socket.on("cancel_matchmaking", () => {
      const user = socketToUser.get(socket.id);
      if (!user) return;
      const idx = matchmakingQueue.findIndex(q => q.userId === user.userId);
      if (idx >= 0) matchmakingQueue.splice(idx, 1);
      broadcastOnlineStats();
    });

    // ── Cancel Waiting Room ──
    socket.on("cancel_room", (dataOrCallback?: unknown | ((res: { ok: boolean }) => void), callback?: (res: { ok: boolean }) => void) => {
      const cb = typeof dataOrCallback === "function" ? dataOrCallback : callback;
      const user = socketToUser.get(socket.id);
      if (!user) return cb?.({ ok: false });
      const roomCode = socketToRoom.get(socket.id);
      if (!roomCode) return cb?.({ ok: false });
      const room = rooms.get(roomCode);
      // Only allow cancellation if no game started yet (waiting state)
      if (!room || room.state) return cb?.({ ok: false });
      // Only the host can cancel a waiting room
      if (room.hostSocket !== socket.id) return cb?.({ ok: false });
      if (room.waitingTimer) { clearTimeout(room.waitingTimer); room.waitingTimer = null; }
      rooms.delete(roomCode);
      socketToRoom.delete(socket.id);
      userToRoom.delete(user.userId);
      socket.leave(roomCode);
      db().then(d => d.update(onlineRooms)
        .set({ status: 'abandoned' })
        .where(eq(onlineRooms.code, roomCode)))
        .catch(() => {});
      console.log(`[Socket] Room ${roomCode} cancelled by host ${user.userName}`);
      broadcastWaitingRooms();
      cb?.({ ok: true });
    });

    // ── Team Game Actions (Mesa Presencial 2×2 e 3×3) ──
    function scheduleNextTeamHand(room: TeamRoomData, eventId: string, delayMs = 1500) {
      scheduleNextTeamHandFor(io, room, eventId, delayMs);
    }

    socket.on("team_play_card", (data: { cardId: string }, cb) => inRoom(socket.id, cb, async ctx => {
      const room = ctx.teamRoom;
      const player = room ? teamRoleForSocket(room, socket.id) : null;
      if (!room || !room.state || !player) return cb?.({ error: "No team game" });
      try {
        const result = playTeamCard(room.state, player, data.cardId);
        const nextState = result.state;
        room.state = nextState;
        if (!await persistTeamRoomState(room, `team_play_card:${data.cardId}`)) return cb?.({ error: "Estado atualizado por outra instância. Tente novamente." });
        emitTeamGameState(io, room);
        if (result.roundResult) io.to(room.code).emit("round_result", { roomCode: room.code, result: result.roundResult, roundWins: nextState.roundWins, cards: result.completedTrick || [], teamGame: true });
        if (result.handWinner) {
          io.to(room.code).emit("hand_winner", { roomCode: room.code, winner: result.handWinner, winnerName: `Equipe ${result.handWinner}`, points: TRUCO_POINTS[nextState.trucoLevel] || 1, score: nextState.score, teamGame: true });
          if (result.gameWinner) finishTeamGame(room, result.gameWinner);
          else scheduleNextTeamHand(room, "next_hand:team_play_card");
        }
        cb?.({ ok: true });
      } catch (error) { throw asSocketError(error); }
    }));

    socket.on("team_action", (data: { type: string; action?: string; intent?: string }, cb) => inRoom(socket.id, cb, async ctx => {
      const room = ctx.teamRoom;
      const player = room ? teamRoleForSocket(room, socket.id) : null;
      if (!room || !room.state || !player) return cb?.({ error: "No team game" });
      try {
        let result: { state: TeamGameState; handWinner?: Team; gameWinner?: Team; envidoWinner?: Team; florWinner?: Team; points?: number } | null = null;
        // Os anúncios da negociação só saem depois que a transição foi gravada: se a gravação falhar
        // (outra instância venceu a versão, ou o banco falhou), nenhum jogador vê um Truco ou resultado
        // que não existe no estado persistido.
        let announce: () => void = () => {};
        // Quanto esperar antes da próxima mão: quem correu com Flor ou Envido ganho mostra as cartas (como no 1×1).
        let nextHandDelayMs = 1500;
        switch (data.type) {
          case "call_truco": room.state = callTeamTruco(room.state, player); break;
          case "raise_truco": room.state = raiseTeamTruco(room.state, player); break;
          case "accept_truco": room.state = acceptTeamTruco(room.state, player); { const st0 = room.state!; const r0 = result; announce = () => io.to(room.code).emit("truco_accepted", { roomCode: room.code, level: st0.trucoLevel }); } break;
          case "refuse_truco": result = refuseTeamTruco(room.state, player); room.state = result.state; { const st0 = room.state!; const r0 = result; announce = () => io.to(room.code).emit("truco_refused", { roomCode: room.code, winnerName: `Equipe ${r0!.handWinner}` }); } break;
          case "call_envido": { assertEnvidoIntent(room.state.phase, data.intent); room.state = callTeamEnvido(room.state, player, data.action || "envido"); const st0 = room.state!;
            // A Flor nunca sai sozinha: o Envido fica pendente e quem tem Flor responde clicando nela.
            announce = () => emitTeamToPlayer(io, room, st0.turn, "envido_called", { action: data.action, bet: st0.envidoBet, callerName: room.participants.get(player)?.userName }); } break;
          case "accept_envido": { const envidoPoints = { A: bestTeamPoint(room.state, "A"), B: bestTeamPoint(room.state, "B") }; result = acceptTeamEnvido(room.state, player); room.state = result.state; const r0 = result; announce = () => io.to(room.code).emit("envido_resolved", { roomCode: room.code, accepted: true, winnerName: `Equipe ${r0!.envidoWinner}`, points: r0!.points, envidoPoints, teamGame: true }); } break;
          case "refuse_envido": result = refuseTeamEnvido(room.state, player); room.state = result.state; { const st0 = room.state!; const r0 = result; announce = () => io.to(room.code).emit("envido_resolved", { roomCode: room.code, accepted: false, points: r0!.points, teamGame: true }); } break;
          case "call_flor": { const before = room.state.score; const answersEnvido = room.state.phase === "envido_neg"; room.state = callTeamFlor(room.state, player, data.action || "flor"); announce = announceTeamFlor(io, room, room.state!, before, answersEnvido); } break;
          case "accept_flor": result = acceptTeamFlor(room.state, player); room.state = result.state; { const st0 = room.state!; const r0 = result; announce = () => io.to(room.code).emit("flor_resolved", { roomCode: room.code, accepted: true, winnerName: `Equipe ${r0!.florWinner}`, points: r0!.points, teamGame: true }); } break;
          case "refuse_flor": result = refuseTeamFlor(room.state, player); room.state = result.state; { const st0 = room.state!; const r0 = result; announce = () => io.to(room.code).emit("flor_resolved", { roomCode: room.code, accepted: false, points: r0!.points, teamGame: true }); } break;
          // Correr: qualquer integrante, na vez dele ou não. Quem ganha é a outra equipe, pelo valor do motor (teamFoldPoints).
          case "fold": {
            result = teamFold(room.state, player); room.state = result.state;
            const r0 = result; const reveal = teamFoldReveal(room.state!, player); const folderTeam = room.state!.teams[player];
            nextHandDelayMs = foldRevealDelayMs(reveal);
            announce = () => io.to(room.code).emit("player_folded", { roomCode: room.code, folderName: room.participants.get(player)?.userName, winnerName: `Equipe ${r0.handWinner}`, folder: player, folderTeam, reveal, teamGame: true });
          } break;
          default: throw new SocketRequestError("Ação de equipe inválida");
        }
        const eventId = `team_action:${data.type}${data.action ? ":" + data.action : ""}`;
        if (!await persistTeamRoomState(room, eventId)) return cb?.({ error: "Estado atualizado por outra instância. Tente novamente." });
        emitTeamGameState(io, room);
        // P2-072-01: a fala do canto (Quero, Não quero...) sai ANTES do anúncio do resultado, na mesma ordem do 1×1
        // (persistAndEmitGameState): o cliente toca a fala e só então narra "Você ganhou o Envido".
        const cue = voiceCue(room.code, room.snapshotVersion ?? 0, eventId, room.state.trucoLevel);
        if (cue) io.to(room.code).emit("negotiation_voice", cue);
        announce();
        if (data.type === "call_truco" || data.type === "raise_truco") {
          emitTeamToPlayer(io, room, room.state.turn, "truco_called", {
            level: room.state.trucoLevel,
            callerName: room.participants.get(player)?.userName,
          });
        }
        if (result?.gameWinner) finishTeamGame(room, result.gameWinner);
        else if (result?.handWinner) scheduleNextTeamHand(room, `next_hand:${data.type}`, nextHandDelayMs);
        // A flor que vale 3 na hora (cantada, ou no lugar do envido) pode fechar a partida.
        else if (!result && room.state.phase === "game_over" && room.state.winner) finishTeamGame(room, room.state.winner);
        cb?.({ ok: true });
      } catch (error) { throw asSocketError(error); }
    }));

    // ── Game Actions ──
    socket.on("play_card", (data: { cardId: string }, cb) => inRoom(socket.id, cb, async ctx => {
      const room = ctx.room;
      if (!room || !room.state) return cb?.({ error: "No game" });
      const player = getPlayerRole(room, socket.id);
      if (!player) return cb?.({ error: "Not in game" });

      try {
        const result = playCard(room.state, player, data.cardId);
        room.state = result.state;

        if (!await persistAndEmitGameState(io, room, `play_card:${data.cardId}`)) {
          return cb?.({ error: "Estado atualizado por outra instância. Tente novamente." });
        }

        if (result.roundResult) {
          io.to(room.code).emit("round_result", { roomCode: room.code,
            result: result.roundResult,
            roundWins: room.state.roundWins,
            cards: result.completedTrick || [],
          });
          // P2-063-02: o estado já vem com a mesa limpa; as duas cartas da vaza vão a quem assiste neste aviso público.
          emitToSpectators(io, room, "spectator_trick", {
            roomCode: room.code,
            version: room.snapshotVersion,
            result: result.roundResult,
            roundWins: room.state.roundWins,
            cards: (result.completedTrick || []).map(({ card, player }) => ({ card, player })),
          });
        }
        if (result.handWinner) {
          io.to(room.code).emit("hand_winner", { roomCode: room.code,
            winner: result.handWinner,
            winnerName: room.nameMap[result.handWinner],
            points: TRUCO_POINTS[room.state.trucoLevel] || 1,
            score: room.state.score,
          });

          if (result.gameWinner) {
            finishOnlineGame(io, room, result.gameWinner);
          } else {
            scheduleNextHand(io, room, "next_hand:play_card");
          }
        }
        cb?.({ ok: true });
      } catch (e) {
        throw asSocketError(e);
      }
    }));

    socket.on("call_truco", (_data, cb) => inRoom(socket.id, cb, async ctx => {
      const room = ctx.room;
      if (!room || !room.state) return cb?.({ error: "No game" });
      const player = getPlayerRole(room, socket.id);
      if (!player) return cb?.({ error: "Not in game" });
      try {
        room.state = callTruco(room.state, player);
        if (!await persistAndEmitGameState(io, room, "call_truco")) return cb?.({ error: "Estado atualizado por outra instância. Tente novamente." });
        const other: Player = player === "p1" ? "p2" : "p1";
        io.to(room.playerMap[other]).emit("truco_called", { roomCode: room.code,
          level: room.state.trucoLevel,
          callerName: room.nameMap[player],
        });
        cb?.({ ok: true });
      } catch (e) { throw asSocketError(e); }
    }));

    socket.on("accept_truco", (_data, cb) => inRoom(socket.id, cb, async ctx => {
      const room = ctx.room;
      if (!room || !room.state) return cb?.({ error: "No game" });
      const player = getPlayerRole(room, socket.id);
      if (!player) return cb?.({ error: "Not in game" });
      try {
        room.state = acceptTruco(room.state, player);
        if (!await persistAndEmitGameState(io, room, "accept_truco")) return cb?.({ error: "Estado atualizado por outra instância. Tente novamente." });
        io.to(room.code).emit("truco_accepted", { roomCode: room.code, level: room.state.trucoLevel });
        cb?.({ ok: true });
      } catch (e) { throw asSocketError(e); }
    }));

    socket.on("refuse_truco", (_data, cb) => inRoom(socket.id, cb, async ctx => {
      const room = ctx.room;
      if (!room || !room.state) return cb?.({ error: "No game" });
      const player = getPlayerRole(room, socket.id);
      if (!player) return cb?.({ error: "Not in game" });
      try {
        const result = refuseTruco(room.state, player);
        const reveal = foldReveal(result.state, player);
        room.state = result.gameWinner ? result.state : { ...result.state, nextHandNotBefore: Date.now() + foldRevealDelayMs(reveal) };
        if (!await persistAndEmitGameState(io, room, "refuse_truco")) return cb?.({ error: "Estado atualizado por outra instância. Tente novamente." });
        io.to(room.code).emit("truco_refused", { roomCode: room.code,
          winnerName: room.nameMap[result.handWinner],
          folder: player,
          reveal,
        });
        if (result.gameWinner) {
          finishOnlineGame(io, room, result.gameWinner);
        } else {
          scheduleNextHand(io, room, "next_hand:refuse_truco");
        }
        cb?.({ ok: true });
      } catch (e) { throw asSocketError(e); }
    }));

    socket.on("raise_truco", (_data, cb) => inRoom(socket.id, cb, async ctx => {
      const room = ctx.room;
      if (!room || !room.state) return cb?.({ error: "No game" });
      const player = getPlayerRole(room, socket.id);
      if (!player) return cb?.({ error: "Not in game" });
      try {
        room.state = raiseTruco(room.state, player);
        if (!await persistAndEmitGameState(io, room, "raise_truco")) return cb?.({ error: "Estado atualizado por outra instância. Tente novamente." });
        const other: Player = player === "p1" ? "p2" : "p1";
        io.to(room.playerMap[other]).emit("truco_called", { roomCode: room.code,
          level: room.state.trucoLevel,
          callerName: room.nameMap[player],
        });
        cb?.({ ok: true });
      } catch (e) { throw asSocketError(e); }
    }));

    socket.on("call_envido", (data: { action: string; intent?: string }, cb) => inRoom(socket.id, cb, async ctx => {
      const room = ctx.room;
      if (!room || !room.state) return cb?.({ error: "No game" });
      const player = getPlayerRole(room, socket.id);
      if (!player) return cb?.({ error: "Not in game" });
      try {
        assertEnvidoIntent(room.state.phase, data.intent);
        room.state = callEnvido(room.state, player, data.action);
        if (!await persistAndEmitGameState(io, room, `call_envido:${data.action}`)) return cb?.({ error: "Estado atualizado por outra instância. Tente novamente." });
        const other: Player = player === "p1" ? "p2" : "p1";
        // A Flor nunca sai sozinha: o Envido fica pendente e quem tem Flor responde clicando nela.
        io.to(room.playerMap[other]).emit("envido_called", { roomCode: room.code,
          action: data.action, bet: room.state.envidoBet,
          callerName: room.nameMap[player],
        });
        cb?.({ ok: true });
      } catch (e) { throw asSocketError(e); }
    }));

    socket.on("accept_envido", (_data, cb) => inRoom(socket.id, cb, async ctx => {
      const room = ctx.room;
      if (!room || !room.state) return cb?.({ error: "No game" });
      const player = getPlayerRole(room, socket.id);
      if (!player) return cb?.({ error: "Not in game" });
      try {
        // Pedido do Will (07/12): no Quero, os pontos de envido dos dois aparecem (só os números; as cartas
        // seguem a regra da casa e só saem no fim da mão, de quem ganhou).
        const envidoPoints = { p1: room.state.envidoPoints.p1, p2: room.state.envidoPoints.p2 };
        const result = acceptEnvido(room.state, player);
        room.state = result.state;
        if (!await persistAndEmitGameState(io, room, "accept_envido")) return cb?.({ error: "Estado atualizado por outra instância. Tente novamente." });
        io.to(room.code).emit("envido_resolved", { roomCode: room.code,
          accepted: true,
          winnerName: room.nameMap[result.envidoWinner],
          points: result.points,
          envidoPoints,
          // Regra da casa (privacidade): as cartas de quem ganhou só saem quando o Envido fecha a partida
          // (vencedor confirmado); no meio da mão, o vencedor, os pontos ganhos e os pontos dos dois.
          ...(result.gameWinner && { showdown: room.state.showdown ?? [] }),
        });
        if (result.gameWinner) finishOnlineGame(io, room, result.gameWinner);
        cb?.({ ok: true });
      } catch (e) { throw asSocketError(e); }
    }));

    socket.on("refuse_envido", (_data, cb) => inRoom(socket.id, cb, async ctx => {
      const room = ctx.room;
      if (!room || !room.state) return cb?.({ error: "No game" });
      const player = getPlayerRole(room, socket.id);
      if (!player) return cb?.({ error: "Not in game" });
      try {
        const result = refuseEnvido(room.state, player);
        room.state = result.state;
        if (!await persistAndEmitGameState(io, room, "refuse_envido")) return cb?.({ error: "Estado atualizado por outra instância. Tente novamente." });
        io.to(room.code).emit("envido_resolved", { roomCode: room.code,
          accepted: false, points: result.points,
        });
        if (result.gameWinner) finishOnlineGame(io, room, result.gameWinner);
        cb?.({ ok: true });
      } catch (e) { throw asSocketError(e); }
    }));

    socket.on("call_flor", (data: { action: string }, cb) => inRoom(socket.id, cb, async ctx => {
      const room = ctx.room;
      if (!room || !room.state) return cb?.({ error: "No game" });
      const player = getPlayerRole(room, socket.id);
      if (!player) return cb?.({ error: "Not in game" });
      try {
        const before = room.state.score;
        const answersEnvido = room.state.phase === "envido_neg"; // a Flor encobre o Envido pendente
        room.state = callFlor(room.state, player, data.action);
        if (!await persistAndEmitGameState(io, room, `call_flor:${data.action}`)) return cb?.({ error: "Estado atualizado por outra instância. Tente novamente." });
        announceOneVsOneFlor(io, room, before, answersEnvido);
        cb?.({ ok: true });
      } catch (e) { throw asSocketError(e); }
    }));

    socket.on("accept_flor", (_data, cb) => inRoom(socket.id, cb, async ctx => {
      const room = ctx.room;
      if (!room || !room.state) return cb?.({ error: "No game" });
      const player = getPlayerRole(room, socket.id);
      if (!player) return cb?.({ error: "Not in game" });
      try {
        const result = acceptFlor(room.state, player);
        room.state = result.state;
        if (!await persistAndEmitGameState(io, room, "accept_flor")) return cb?.({ error: "Estado atualizado por outra instância. Tente novamente." });
        io.to(room.code).emit("flor_resolved", { roomCode: room.code,
          accepted: true,
          winnerName: room.nameMap[result.florWinner],
          points: result.points,
        });
        if (result.gameWinner) finishOnlineGame(io, room, result.gameWinner);
        cb?.({ ok: true });
      } catch (e) { throw asSocketError(e); }
    }));

    socket.on("refuse_flor", (_data, cb) => inRoom(socket.id, cb, async ctx => {
      const room = ctx.room;
      if (!room || !room.state) return cb?.({ error: "No game" });
      const player = getPlayerRole(room, socket.id);
      if (!player) return cb?.({ error: "Not in game" });
      try {
        const result = refuseFlor(room.state, player);
        room.state = result.state;
        if (!await persistAndEmitGameState(io, room, "refuse_flor")) return cb?.({ error: "Estado atualizado por outra instância. Tente novamente." });
        io.to(room.code).emit("flor_resolved", { roomCode: room.code, accepted: false, points: result.points });
        if (result.gameWinner) finishOnlineGame(io, room, result.gameWinner);
        cb?.({ ok: true });
      } catch (e) { throw asSocketError(e); }
    }));

    socket.on("fold_hand", (_data, cb) => inRoom(socket.id, cb, async ctx => {
      const room = ctx.room;
      if (!room || !room.state) return cb?.({ error: "No game" });
      const player = getPlayerRole(room, socket.id);
      if (!player) return cb?.({ error: "Not in game" });
      try {
        const result = fold(room.state, player);
        const reveal = foldReveal(result.state, player);
        room.state = handEndedByFold(result, reveal);
        if (!await persistAndEmitGameState(io, room, "fold_hand")) return cb?.({ error: "Estado atualizado por outra instância. Tente novamente." });
        io.to(room.code).emit("player_folded", { roomCode: room.code,
          folderName: room.nameMap[player],
          winnerName: room.nameMap[result.handWinner],
          folder: player,
          reveal,
        });
        if (result.gameWinner) {
          finishOnlineGame(io, room, result.gameWinner);
        } else {
          scheduleNextHand(io, room, "next_hand:fold_hand");
        }
        cb?.({ ok: true });
      } catch (e) { throw asSocketError(e); }
    }));

    socket.on("leave_match", (_data, cb) => inRoom(socket.id, cb, async ctx => {
      const code = ctx.code;
      const user = socketToUser.get(socket.id);
      if (!code || !user) return cb?.({ error: "Partida indisponível" });
      try {
        const teamRoom = ctx.teamRoom;
        const seat = teamRoom && teamRoleForSocket(teamRoom, socket.id);
        if (teamRoom?.state && seat && teamRoom.state.phase !== "game_over") {
          const winner = teamRoom.state.teams[seat] === "A" ? "B" : "A";
          teamRoom.state = { ...teamRoom.state, phase: "game_over", winner };
          if (!await persistTeamRoomState(teamRoom, "leave_match")) {
            return cb?.({ error: "A mesa foi atualizada. Tente novamente." });
          }
          finishTeamGame(teamRoom, winner, true);
        } else {
          const room = ctx.room;
          const role = room && getPlayerRole(room, socket.id);
          if (!room?.state || !role || room.state.phase === "game_over") return cb?.({ error: "Partida indisponível" });
          if (!await endOnlineGame(io, room, role === "p1" ? "p2" : "p1", false, true)) {
            return cb?.({ error: "A mesa foi atualizada. Tente novamente." });
          }
        }
        // Só desfaz o vínculo que esta ação validou: se o socket já está em outra mesa, não o apaga.
        if (socketToRoom.get(socket.id) === code) socketToRoom.delete(socket.id);
        if (userToRoom.get(user.userId) === code) userToRoom.delete(user.userId);
        await socket.leave(code);
        cb?.({ ok: true });
      } catch (error) {
        console.error("[Socket] Não foi possível sair da partida:", error);
        cb?.({ error: "Não foi possível sair. Tente novamente." });
      }
    }));

    let lastChatAt = 0;
    socket.on("chat_msg", async (data, cb) => {
      const roomCode = socketToRoom.get(socket.id);
      const user = socketToUser.get(socket.id);
      if (!roomCode || !user) return cb?.({ error: "Entre na mesa para conversar." });
      const message = moderateChat(data?.msg);
      if (!message) return cb?.({ error: "Escreva uma mensagem de até 160 caracteres." });
      const now = Date.now();
      if (now - lastChatAt < 1_000) return cb?.({ error: "Aguarde um instante antes de enviar outra mensagem." });
      lastChatAt = now;
      try {
        const entry = await addChatMessage(roomCode, message.blocked
          ? { senderId: null, senderName: null, text: CHAT_RULE_NOTICE }
          : { senderId: user.userId, senderName: user.userName.slice(0, 100), text: message.text });
        socketToRoom.forEach((code, id) => {
          if (code === roomCode && socketToUser.has(id)) io.to(id).emit("room_chat_notice", { roomCode });
        });
        cb?.({ ok: true, blocked: message.blocked, id: entry.id });
      } catch (error) {
        console.error("[Chat] Send failed:", error);
        cb?.({ error: "Não foi possível enviar a mensagem." });
      }
    });

    socket.on("chat_history", async (data, cb) => {
      const roomCode = socketToRoom.get(socket.id);
      if (!roomCode || !socketToUser.has(socket.id)) return cb?.({ messages: [] });
      const after = Number.isSafeInteger(data?.after) && data.after >= 0 ? data.after : 0;
      try {
        cb?.({ roomCode, messages: await listChatMessages(roomCode, after) });
      } catch (error) {
        console.error("[Chat] Read failed:", error);
        cb?.({ error: "Não foi possível carregar a conversa." });
      }
    });

    socket.on("quick_chat", (data: { phraseId: number }) => {
      const roomCode = socketToRoom.get(socket.id);
      const user = socketToUser.get(socket.id);
      if (!roomCode || !user || !Number.isInteger(data?.phraseId) || data.phraseId < 0 || data.phraseId > 4) return;
      socketToRoom.forEach((code, id) => {
        if (code === roomCode && socketToUser.has(id)) {
          io.to(id).emit("quick_chat", { name: user.userName, socketId: socket.id, phraseId: data.phraseId });
        }
      });
    });

    // ── Spectate ──
    socket.on("spectate", (data: { code: string }, cb) => {
      // P2-043-01: o pedido pode ter esperado a conferência da sessão enquanto a conexão caía; a saída já
      // limpou as salas deste socket, e um socket desconectado não volta a ser contado como espectador.
      if (!socket.connected) return cb?.({ error: "Conexão encerrada" });
      const room = rooms.get(String(data?.code ?? "").toUpperCase());
      if (!room) return cb?.({ error: "Sala não encontrada" });
      // P1-005: a sala particular só é vista por quem é dela; para os demais, a mesma resposta de sala inexistente.
      if (!canWatchRoom(room, socketToUser.get(socket.id)?.userId)) return cb?.({ error: "Sala não encontrada" });
      // P2-063-R2-01: sala sem partida começada é recusada; partida com o fim já ANUNCIADO (a sala só espera a
      // limpeza de 30 s) também, e quem volta nessa janela recebe o fim público na resposta, porque o
      // spectator_end já saiu antes de ele voltar. Fim ainda sendo gravado não é fim (P2-063-R3-02).
      const watchable = spectateAvailability(room);
      if (watchable === "not_started") return cb?.({ error: "A partida ainda não começou" });
      if (watchable === "ended") return cb?.({ error: "A partida terminou", ended: room.spectatorFinish ?? null });
      // P2-063-R2-02: um socket assiste uma mesa só. Aceitar esta substitui qualquer outra, no servidor e de uma vez:
      // nenhuma inscrição anterior sobra, nem se o cliente perder um stop_spectate.
      const watched = socketToWatchedRooms.get(socket.id) ?? new Set<string>();
      for (const other of Array.from(watched)) {
        if (other !== room.code) { rooms.get(other)?.spectators.delete(socket.id); watched.delete(other); }
      }
      room.spectators.add(socket.id);
      watched.add(room.code);
      socketToWatchedRooms.set(socket.id, watched);
      // P1-063-01: sem socket.join(room.code). O canal da sala leva os avisos dos jogadores (pontos de Envido,
      // cartas mostradas ao correr, voz da negociação, fim); quem assiste recebe só os eventos públicos
      // emitidos a ele um a um (spectator_state, spectator_trick, spectator_end).
      // A resposta sai antes do primeiro estado (mesma conexão, mesma ordem): o cliente confirma a mesa e então
      // aceita o estado dela.
      cb?.({ ok: true, code: room.code });
      socket.emit("spectator_state", spectatorView(room));
    });

    // Quem deixa de assistir sai da lista de espectadores; a partida segue. Repetir o pedido não muda nada.
    socket.on("stop_spectate", (data: { code: string }, cb) => {
      const code = String(data?.code ?? "").toUpperCase();
      const watched = socketToWatchedRooms.get(socket.id);
      if (!watched?.has(code)) return cb?.({ ok: true });
      rooms.get(code)?.spectators.delete(socket.id);
      watched.delete(code);
      if (watched.size === 0) socketToWatchedRooms.delete(socket.id);
      cb?.({ ok: true });
    });

    // ── List active rooms ──
    socket.on("list_rooms", async (filters: RoomFilters = {}, cb) => {
      const requester = socketToUser.get(socket.id);
      if (!requester) return cb?.({ rooms: [], error: "Not authenticated" });
      try {
        const normalized = normalizeRoomPreferences({
          mode: filters.mode === "all" ? undefined : filters.mode,
          stakeTier: filters.stakeTier === "all" ? undefined : filters.stakeTier,
          region: filters.region === "all" ? undefined : filters.region,
        });
        const clauses = [eq(onlineRooms.status, "waiting"), sql`(${onlineRooms.isPrivate} = false OR ${onlineRooms.privateInviteeId} = ${requester.userId})`];
        if (filters.mode && filters.mode !== "all") clauses.push(eq(onlineRooms.mode, normalized.mode));
        if (filters.stakeTier && filters.stakeTier !== "all") clauses.push(eq(onlineRooms.stakeTier, normalized.stakeTier));
        if (filters.region && filters.region !== "all") clauses.push(eq(onlineRooms.region, normalized.region));
        const storedRooms = await (await db()).select({
          code: onlineRooms.code,
          hostName: onlineRooms.hostName,
          mode: onlineRooms.mode,
          stakeTier: onlineRooms.stakeTier,
          region: onlineRooms.region,
          isPrivate: onlineRooms.isPrivate,
          createdAt: onlineRooms.createdAt,
        }).from(onlineRooms).where(and(...clauses));
        const expiredRooms = storedRooms.filter(room => isWaitingRoomExpired(room.createdAt));
        if (expiredRooms.length > 0) {
          const database = await db();
          await Promise.all(expiredRooms.map(room => database.update(onlineRooms)
            .set({ status: "abandoned" })
            .where(eq(onlineRooms.code, room.code))));
        }
        cb?.({ rooms: storedRooms
          .filter(room => !isWaitingRoomExpired(room.createdAt))
          .map(({ createdAt: _createdAt, ...room }) => ({ ...room, spectators: 0 })) });
      } catch (error) {
        console.error("[Socket] list_rooms failed:", error);
        cb?.({ rooms: [], error: "Não foi possível listar salas" });
      }
    });
    // ── List live rooms (partidas em andamento para espectadores) ──
    socket.on("list_live_rooms", (_data, cb) => {
      const viewerId = socketToUser.get(socket.id)?.userId;
      const liveRooms = Array.from(rooms.values())
        // Partidas em andamento: uma encerrada fica na memória até a limpeza, mas não é mais "ao vivo" (P3-063-01).
        .filter(r => r.state !== null && r.guestSocket && r.state.phase !== "game_over" && !r.gameEnded)
        .filter(r => canWatchRoom(r, viewerId)) // P1-005: sala particular só para quem é dela
        .map(r => ({
          code: r.code,
          hostName: r.hostName,
          guestName: r.guestName || '?',
          mode: r.mode,
          spectators: r.spectators.size,
          score: r.state ? { p1: r.state.score.p1, p2: r.state.score.p2 } : null,
        }));
      cb?.({ rooms: liveRooms });
    });

    // ── Online Tournament: create ──
    socket.on("create_tournament", async (data: { name: string; maxPlayers: number; prize?: string; scheduledStartAt?: string; autoStart?: boolean }, cb) => {
      const user = socketToUser.get(socket.id);
      if (!user) return cb?.({ error: "Not authenticated" });

      const maxP = Number(data.maxPlayers);
      const capacityError = validateOneVsOneCapacity(maxP);
      if (capacityError) return cb?.({ error: capacityError });
      const totalRounds = roundCountForCapacity(maxP);
      const scheduledStartAt = data.scheduledStartAt ? new Date(data.scheduledStartAt) : null;
      if (scheduledStartAt && Number.isNaN(scheduledStartAt.getTime())) {
        return cb?.({ error: "Horário de referência inválido" });
      }
      const scheduleError = validateTournamentSchedule(scheduledStartAt, Date.now());
      if (scheduleError) return cb?.({ error: scheduleError });
      const autoStart = data.autoStart === true;
      if (autoStart && (!scheduledStartAt || scheduledStartAt.getTime() < Date.now() + 60_000)) {
        return cb?.({ error: "O sorteio automático precisa de um horário no futuro" });
      }

      try {
        const [result] = await (await db()).insert(onlineTournaments).values({
          creatorId: user.userId,
          name: data.name || "Torneio Online",
          maxPlayers: maxP,
          totalRounds,
          prize: data.prize || null,
          scheduledStartAt,
          bracketData: autoStart ? AUTO_START_MARK : null,
          status: "registering",
        }).$returningId();

        // Creator auto-joins
        await (await db()).insert(onlineTournamentPlayers).values({
          tournamentId: result.id,
          userId: user.userId,
          userName: user.userName,
          seed: 1,
        });

        socket.join(`tournament_${result.id}`);
        cb?.({ tournamentId: result.id, maxPlayers: maxP, format: "1v1", scheduledStartAt, autoStart });
        io.emit("tournament_created", {
          id: result.id, name: data.name, maxPlayers: maxP, format: "1v1",
          creatorName: user.userName, currentPlayers: 1, prize: data.prize || null, scheduledStartAt,
        });

        // Registration timeout: cancel tournament if it never fills up
        armTournamentRegistrationTimer(io, result.id, scheduledStartAt, new Date());

      } catch (e) { throw asSocketError(e); }
    });

    // ── Online Tournament: join ──
    socket.on("join_tournament", async (data: { tournamentId: number }, cb) => {
      const user = socketToUser.get(socket.id);
      if (!user) return cb?.({ error: "Not authenticated" });
      const blockedMessage = await onlineBlockError(user.userId);
      if (blockedMessage) return cb?.({ error: blockedMessage });

      try {
        const d = await db();
        // Inscrição, saída, cancelamento, edição e início passam pela mesma trava do torneio:
        // quem recebe "ok" está na chave que o sorteio vai ler.
        const result = await registerTournamentPlayer(data.tournamentId, user);
        if ("error" in result) return cb?.({ error: result.error });
        const { count, maxPlayers, creatorId } = result;

        socket.join(`tournament_${data.tournamentId}`);
        io.to(`tournament_${data.tournamentId}`).emit("tournament_player_joined", {
          tournamentId: data.tournamentId,
          playerName: user.userName,
          currentPlayers: count,
          maxPlayers,
        });

        // Quando a chave completa, o organizador confirma manualmente o sorteio.
        if (count >= maxPlayers) {
          io.to(`tournament_${data.tournamentId}`).emit("tournament_ready_to_start", {
            tournamentId: data.tournamentId,
            creatorId,
            currentPlayers: count,
          });
        }

        cb?.({ ok: true, currentPlayers: count });
      } catch (e) { throw asSocketError(e); }
    });

    socket.on("start_tournament", async (data: { tournamentId: number }, cb) => {
      const user = socketToUser.get(socket.id);
      if (!user) return cb?.({ error: "Not authenticated" });
      try {
        const outcome = await startOnlineTournament(io, data.tournamentId, user.userId);
        if (outcome.error) return cb?.({ error: outcome.error });
        cb?.({ ok: true });
      } catch (error) {
        throw asSocketError(error);
      }
    });

    socket.on("update_tournament", async (data: { tournamentId: number; name?: string; prize?: string | null; maxPlayers?: number; scheduledStartAt?: string | null }, cb) => {
      const user = socketToUser.get(socket.id);
      if (!user) return cb?.({ error: "Not authenticated" });
      try {
        const d = await db();
        let refused: string | null = null;
        let payload: { tournamentId: number; name: string; prize: string | null; maxPlayers: number; scheduledStartAt: Date | null } | null = null;
        let createdAtSeen: Date | null = null;
        await d.transaction(async tx => {
          const [tournament] = await tx.select().from(onlineTournaments)
            .where(eq(onlineTournaments.id, data.tournamentId)).for("update");
          if (!tournament) { refused = "Torneio não encontrado"; return; }
          createdAtSeen = tournament.createdAt;
          if (tournament.creatorId !== user.userId) { refused = "Somente o organizador pode editar o torneio"; return; }
          if (tournament.status !== "registering") { refused = "A chave já foi sorteada e não pode mais ser alterada"; return; }

          const players = await tx.select({ id: onlineTournamentPlayers.id }).from(onlineTournamentPlayers)
            .where(eq(onlineTournamentPlayers.tournamentId, data.tournamentId));
          const maxPlayers = data.maxPlayers === undefined ? tournament.maxPlayers : Number(data.maxPlayers);
          const capacityError = validateOneVsOneCapacity(maxPlayers);
          if (capacityError) { refused = capacityError; return; }
          if (maxPlayers < players.length) { refused = `Existem ${players.length} inscritos; aumente ou mantenha as vagas`; return; }
          const scheduledStartAt = data.scheduledStartAt === undefined
            ? tournament.scheduledStartAt
            : data.scheduledStartAt ? new Date(data.scheduledStartAt) : null;
          const scheduleError = validateTournamentSchedule(scheduledStartAt, Date.now());
          if (scheduleError) { refused = scheduleError; return; }
          // Torneio com sorteio automático: a edição RECUSA tirar o horário (a marca autoStart não é removida)
          // e recusa mover o horário para o passado ou para menos de 1 min à frente, como na criação.
          if (readAutoStart(tournament.bracketData)) {
            if (!scheduledStartAt) { refused = "O sorteio automático precisa de um horário; cancele e crie de novo sem ele."; return; }
            const changed = scheduledStartAt.getTime() !== (tournament.scheduledStartAt?.getTime() ?? null);
            if (changed && scheduledStartAt.getTime() < Date.now() + 60_000) { refused = "O sorteio automático precisa de um horário no futuro"; return; }
          }
          const name = data.name === undefined ? tournament.name : data.name.trim();
          if (!name) { refused = "Informe o nome do torneio"; return; }
          const prize = data.prize === undefined ? tournament.prize : data.prize?.trim() || null;

          await tx.update(onlineTournaments).set({
            name,
            prize,
            maxPlayers,
            totalRounds: roundCountForCapacity(maxPlayers),
            scheduledStartAt,
          }).where(eq(onlineTournaments.id, data.tournamentId));
          payload = { tournamentId: data.tournamentId, name, prize, maxPlayers, scheduledStartAt };
        });
        if (refused || !payload) return cb?.({ error: refused ?? "Torneio não encontrado" });
        const saved = payload as { tournamentId: number; name: string; prize: string | null; maxPlayers: number; scheduledStartAt: Date | null };
        armTournamentRegistrationTimer(io, data.tournamentId, saved.scheduledStartAt, createdAtSeen ?? new Date());
        io.emit("tournament_updated", saved);
        cb?.({ ok: true, ...saved });
      } catch (error) {
        throw asSocketError(error);
      }
    });

    // ── Online Tournament: o organizador dá a vitória por ausência (W.O.) a quem compareceu ──
    // Só vale para o confronto da rodada atual cuja sala ainda está esperando (a partida não
    // começou). Num só commit: sala encerrada, vencedor gravado na chave e rodada seguinte
    // preparada, pelo mesmo caminho do resultado normal.
    socket.on("declare_tournament_walkover", async (data: { tournamentId: number; winnerUserId: number; expectedRoomCode: string }, cb) => {
      const user = socketToUser.get(socket.id);
      if (!user) return cb?.({ error: "Not authenticated" });
      try {
        const d = await db();
        const [tournament] = await d.select().from(onlineTournaments)
          .where(eq(onlineTournaments.id, Number(data?.tournamentId)));
        if (!tournament) return cb?.({ error: "Torneio não encontrado" });
        if (tournament.creatorId !== user.userId) return cb?.({ error: "Somente o organizador pode dar a vitória por ausência" });
        // O W.O. é sobre o confronto que o organizador via (a sala dele): sem a sala, não há como saber qual é.
        const expectedRoomCode = typeof data?.expectedRoomCode === "string" ? data.expectedRoomCode.trim() : "";
        if (!expectedRoomCode) return cb?.({ error: "Informe a sala do confronto; atualize a chave e tente de novo." });
        const result = await applyTournamentWalkover(io, tournament.id, Number(data?.winnerUserId), { expectedRoomCode });
        if ("error" in result) return cb?.({ error: result.error });
        cb?.({ ok: true, winnerId: result.winnerId, roomCode: result.roomCode });
      } catch (error) {
        throw asSocketError(error);
      }
    });

    socket.on("cancel_tournament", async (data: { tournamentId: number }, cb) => {
      const user = socketToUser.get(socket.id);
      if (!user) return cb?.({ error: "Not authenticated" });
      try {
        const d = await db();
        let refused: string | null = null;
        await d.transaction(async tx => {
          const [tournament] = await tx.select().from(onlineTournaments)
            .where(eq(onlineTournaments.id, data.tournamentId)).for("update");
          if (!tournament) { refused = "Torneio não encontrado"; return; }
          if (tournament.creatorId !== user.userId) { refused = "Somente o organizador pode cancelar o torneio"; return; }
          if (tournament.status !== "registering") { refused = "A chave já foi sorteada e não pode mais ser cancelada"; return; }
          await tx.update(onlineTournaments).set({ status: "cancelled" }).where(eq(onlineTournaments.id, data.tournamentId));
        });
        if (refused) return cb?.({ error: refused });
        const regTimer = tournamentRegisterTimers.get(data.tournamentId);
        if (regTimer) {
          clearTimeout(regTimer);
          tournamentRegisterTimers.delete(data.tournamentId);
        }
        const payload = { tournamentId: data.tournamentId, reason: "Cancelado pelo organizador" };
        io.emit("tournament_cancelled", payload);
        cb?.({ ok: true });
      } catch (error) {
        throw asSocketError(error);
      }
    });

    socket.on("duplicate_tournament", async (data: { tournamentId: number; name?: string; prize?: string | null; maxPlayers?: number; scheduledStartAt?: string | null; autoStart?: boolean }, cb) => {
      const user = socketToUser.get(socket.id);
      if (!user) return cb?.({ error: "Not authenticated" });
      try {
        const d = await db();
        const [source] = await d.select().from(onlineTournaments)
          .where(eq(onlineTournaments.id, data.tournamentId));
        if (!source) return cb?.({ error: "Torneio não encontrado" });
        if (source.creatorId !== user.userId) return cb?.({ error: "Somente o organizador pode duplicar o torneio" });
        if (source.status !== "completed") return cb?.({ error: "Apenas torneios encerrados podem ser duplicados" });
        const maxPlayers = data.maxPlayers === undefined ? source.maxPlayers : Number(data.maxPlayers);
        const capacityError = validateOneVsOneCapacity(maxPlayers);
        if (capacityError) return cb?.({ error: capacityError });
        const name = data.name === undefined ? `${source.name} — Nova edição` : data.name.trim();
        if (!name) return cb?.({ error: "Informe o nome do torneio" });
        const nextSchedule = data.scheduledStartAt === undefined
          ? (source.scheduledStartAt && source.scheduledStartAt.getTime() > Date.now() ? source.scheduledStartAt : null)
          : data.scheduledStartAt ? new Date(data.scheduledStartAt) : null;
        const nextScheduleError = validateTournamentSchedule(nextSchedule, Date.now());
        if (nextScheduleError) return cb?.({ error: nextScheduleError });
        const prize = data.prize === undefined ? source.prize : data.prize?.trim() || null;
        const autoStart = Boolean(nextSchedule && nextSchedule.getTime() > Date.now() + 60_000 && (data.autoStart ?? readAutoStart(source.bracketData)));
        const [result] = await d.insert(onlineTournaments).values({
          bracketData: autoStart ? AUTO_START_MARK : null,
          creatorId: user.userId,
          name,
          maxPlayers,
          totalRounds: roundCountForCapacity(maxPlayers),
          prize,
          scheduledStartAt: nextSchedule,
          status: "registering",
        }).$returningId();
        await d.insert(onlineTournamentPlayers).values({
          tournamentId: result.id,
          userId: user.userId,
          userName: user.userName,
          seed: 1,
        });
        socket.join(`tournament_${result.id}`);
        armTournamentRegistrationTimer(io, result.id, nextSchedule, new Date());
        const payload = { id: result.id, name, maxPlayers, format: "1v1", creatorName: user.userName, currentPlayers: 1, prize, scheduledStartAt: nextSchedule };
        io.emit("tournament_created", payload);
        cb?.({ ok: true, tournamentId: result.id });
      } catch (error) {
        throw asSocketError(error);
      }
    });

    // ── Tournament: recover a ready private match from persistent storage ──
    socket.on("get_tournament_match", async (_data, cb) => {
      const user = socketToUser.get(socket.id);
      if (!user) return cb?.({ error: "Not authenticated" });
      try {
        const [matchRoom] = await (await db()).select().from(onlineRooms)
          .where(and(
            sql`${onlineRooms.status} IN ('waiting', 'playing')`,
            sql`${onlineRooms.tournamentId} IS NOT NULL`,
            or(eq(onlineRooms.hostId, user.userId), eq(onlineRooms.privateInviteeId, user.userId)),
          ))
          .orderBy(desc(onlineRooms.createdAt))
          .limit(1);
        if (!matchRoom) return cb?.({ found: false });
        // Mesa já em jogo, mas a partida pode ter começado noutra instância e ainda não
        // ter o estado gravado: só dá para entrar (reconnect_game) quando ele existe.
        const snapshot = matchRoom.status === "playing" ? await getActiveOnlineGameByRoom(matchRoom.code) : null;
        cb?.({
          found: true,
          ready: matchRoom.status !== "playing" || snapshot?.status === "active",
          tournamentId: matchRoom.tournamentId,
          roomCode: matchRoom.code,
          status: matchRoom.status,
          opponentName: matchRoom.hostId === user.userId ? matchRoom.guestName : matchRoom.hostName,
          role: matchRoom.hostId === user.userId ? "host" : "guest",
        });
      } catch (error) {
        console.error("[Socket] get_tournament_match failed:", error);
        cb?.({ error: "Não foi possível recuperar o confronto do torneio" });
      }
    });

    socket.on("get_tournament_certificate", async (data: { tournamentId?: number }, cb) => {
      const user = socketToUser.get(socket.id);
      const tournamentId = Number(data?.tournamentId);
      if (!user) return cb?.({ error: "Not authenticated" });
      if (!Number.isInteger(tournamentId) || tournamentId <= 0) return cb?.({ error: "Torneio inválido" });
      try {
        const [tournament] = await (await db()).select().from(onlineTournaments)
          .where(eq(onlineTournaments.id, tournamentId));
        // P1-036-01: o endereço entregue é sempre o da rota protegida, montado da chave (linhas antigas
        // podem ter gravado o endereço direto do armazenamento em championCertificateUrl).
        const certificateUrl = championCertificateLink(tournament?.championCertificateKey);
        if (!tournament || tournament.status !== "completed" || !certificateUrl) {
          return cb?.({ error: "Certificado indisponível" });
        }
        const bracket = tournament.bracketData ? JSON.parse(tournament.bracketData) as { rounds?: OnlineTournamentMatch[][] } : null;
        const finalMatch = bracket?.rounds?.at(-1)?.[0];
        if (!finalMatch?.winnerId || finalMatch.winnerId !== user.userId) {
          return cb?.({ error: "Somente o campeão pode acessar este certificado" });
        }
        cb?.({ certificateUrl, tournamentName: tournament.name });
      } catch (error) {
        console.error("[Socket] get_tournament_certificate failed:", error);
        cb?.({ error: "Não foi possível recuperar o certificado" });
      }
    });

    // ── List tournaments ──
    socket.on("list_tournaments", async (_data, cb) => {
      try {
        const d2 = await db();
        const requester = socketToUser.get(socket.id);
        // P1-036-04: só os campos que a tela usa. Nunca a chave nem a URL do certificado (linhas antigas podem
        // ter gravado o endereço direto do armazenamento), nem a chave sorteada (bracketData).
        const tournaments = await d2.select({
          id: onlineTournaments.id,
          creatorId: onlineTournaments.creatorId,
          name: onlineTournaments.name,
          maxPlayers: onlineTournaments.maxPlayers,
          status: onlineTournaments.status,
          prize: onlineTournaments.prize,
          scheduledStartAt: onlineTournaments.scheduledStartAt,
          totalRounds: onlineTournaments.totalRounds,
          currentRound: onlineTournaments.currentRound,
          createdAt: onlineTournaments.createdAt,
          completedAt: onlineTournaments.completedAt,
          bracketData: onlineTournaments.bracketData,
        }).from(onlineTournaments)
          .where(requester
            ? sql`(${onlineTournaments.status} IN ('registering', 'active') OR (${onlineTournaments.creatorId} = ${requester.userId} AND ${onlineTournaments.status} = 'completed'))`
            : sql`${onlineTournaments.status} IN ('registering', 'active')`)
          .orderBy(onlineTournaments.createdAt);

        // "Oficial" = criado por conta administradora. É o que o botão da Home pode oferecer: um
        // torneio de qualquer jogador não pode ser anunciado como o da casa.
        const creatorIds = Array.from(new Set(tournaments.map(t => t.creatorId)));
        const adminRows = creatorIds.length
          ? await d2.select({ id: users.id }).from(users).where(and(inArray(users.id, creatorIds), eq(users.role, "admin")))
          : [];
        const adminIds = new Set(adminRows.map((row: { id: number }) => row.id));

        const result = [];
        for (const t of tournaments) {
          const players = await d2.select().from(onlineTournamentPlayers)
            .where(eq(onlineTournamentPlayers.tournamentId, t.id));
          const { bracketData: storedBracket, ...publicFields } = t;
          result.push({
            ...publicFields,
            official: adminIds.has(t.creatorId),
            autoStart: readAutoStart(storedBracket),
            // Formato que vale: antes do sorteio, o que o sorteio vai gravar; depois, o congelado na chave.
            bestOf: readBestOf(t.status, storedBracket),
            currentPlayers: players.length,
            // Só diz a quem pergunta se ELE está inscrito (a tela mostra "Me inscrever" ou "Sair"); os ids dos outros não saem.
            joined: !!requester && players.some((p: { userId: number }) => p.userId === requester.userId),
            players: players.map((p: { userName: string; seed: number; eliminated: boolean }) => ({ userName: p.userName, seed: p.seed, eliminated: p.eliminated })),
          });
        }
        cb?.({ tournaments: result });
      } catch (e) { throw asSocketError(e); }
    });

    // ── Leave Tournament (pre-start desistance) ──
    socket.on("leave_tournament", async (data: { tournamentId: number }, cb) => {
      const user = socketToUser.get(socket.id);
      if (!user) return cb?.({ error: "Not authenticated" });

      try {
        const d4 = await db();
        let refused: string | null = null;
        let info: { remaining: number; maxPlayers: number } | null = null;
        await d4.transaction(async tx => {
          const [tournament] = await tx.select().from(onlineTournaments)
            .where(eq(onlineTournaments.id, data.tournamentId)).for("update");
          if (!tournament) { refused = "Torneio não encontrado"; return; }
          if (tournament.status !== "registering") { refused = "Torneio já iniciado, não é possível sair"; return; }
          await tx.delete(onlineTournamentPlayers)
            .where(and(
              eq(onlineTournamentPlayers.tournamentId, data.tournamentId),
              eq(onlineTournamentPlayers.userId, user.userId)
            ));
          const remaining = await tx.select({ id: onlineTournamentPlayers.id }).from(onlineTournamentPlayers)
            .where(eq(onlineTournamentPlayers.tournamentId, data.tournamentId));
          info = { remaining: remaining.length, maxPlayers: tournament.maxPlayers };
        });
        if (refused || !info) return cb?.({ error: refused ?? "Torneio não encontrado" });
        const { remaining, maxPlayers } = info as { remaining: number; maxPlayers: number };

        socket.leave(`tournament_${data.tournamentId}`);
        io.to(`tournament_${data.tournamentId}`).emit("tournament_player_left", {
          tournamentId: data.tournamentId,
          playerName: user.userName,
          currentPlayers: remaining,
          maxPlayers,
        });

        cb?.({ ok: true });
        console.log(`[Tournament] ${user.userName} left tournament ${data.tournamentId} (${remaining}/${maxPlayers})`);
      } catch (e) { throw asSocketError(e); }
    });

    // ── Reconnect: rejoin active game ──
    socket.on("reconnect_game", async (data: { requestId?: string } | undefined, cb) => {
      const requestId = cleanRequestId(data);
      const authenticatedUser = socketToUser.get(socket.id);
      if (!authenticatedUser) return cb?.({ error: "Authentication required" });
      const { userId, userName } = authenticatedUser;

      // Uma ação da sala por vez (roomLock.ts). Em Autoscale a sala pode estar só no banco
      // (outra instância): a trava é a da sala do snapshot ativo do jogador.
      const knownCode = userToRoom.get(userId);
      // Quem tenta voltar não perde por W.O. só porque a reconexão foi recusada (fila cheia ou
      // memória sem confirmação): a primeira tentativa dentro do prazo o reinicia, uma vez só.
      const arrivalRoom = knownCode ? rooms.get(knownCode) : undefined;
      const arrivalRole: Player | null = arrivalRoom?.userMap.p1 === userId ? "p1" : arrivalRoom?.userMap.p2 === userId ? "p2" : null;
      const held = arrivalRoom && arrivalRole ? arrivalRoom.disconnectedPlayers.get(arrivalRole) : undefined;
      if (arrivalRoom && arrivalRole && held && !held.extended) {
        clearTimeout(held.timer);
        armWalkover(io, arrivalRoom, arrivalRole, held.userId, held.userName, held.disconnectedAt, RECONNECT_GRACE_MS, true, held.knownReturn);
      }
      const lockCode = knownCode && rooms.get(knownCode)?.state ? knownCode : (await snapshotForUser(userId))?.roomCode ?? knownCode;
      return admitted(cb, withRoomLock(lockCode, async () => {
        // Identidade da sala: a trava é a da mesa lida ao chegar. Se o jogador foi para outra mesa
        // enquanto esperava, a reconexão não age sobre a mesa nova com a trava da antiga.
        // Mesa aceita: a da trava ou a que o jogador tinha ao chegar (o ponteiro pode apontar para uma
        // sala em espera sem estado enquanto a partida ativa é a do instantâneo; a ramificação do
        // snapshot abaixo confere de novo a mesa da trava). Qualquer outra mesa é troca de verdade.
        const sameTable = (code: string | undefined) => code === undefined || code === lockCode || code === knownCode;
        if (!sameTable(userToRoom.get(userId))) return cb?.({ error: "A sua mesa mudou; tente reconectar de novo." });
        // Reconexão durante a recuperação de uma gravação sem confirmação: nada da memória sai.
        if (!await trustRoomMemory(lockCode)) return cb?.({ error: ROOM_STORE_UNCONFIRMED });
        // P2-23-15: a releitura esperou o banco; se o jogador foi para outra mesa nesse intervalo, a
        // reconexão não age sobre a mesa nova com a trava da antiga (sem ponteiro = a partida acabou
        // na releitura; o código abaixo responde isso).
        if (!sameTable(userToRoom.get(userId))) return cb?.({ error: "A sua mesa mudou; tente reconectar de novo." });

        let roomCode = userToRoom.get(userId);
        let room = roomCode ? rooms.get(roomCode) : undefined;
        let restoredFromSnapshot = false;

        // Em Autoscale, a nova conexão pode chegar a outra instância. Nesse caso,
        // a fonte de verdade é o snapshot ativo persistido, não o Map local.
        if (!room || !room.state) {
          const snapshot = await snapshotForUser(userId);
          if (!snapshot || snapshot.status !== "active") return cb?.({ error: "No active game found" });
          // A reconexão age só na mesa cuja trava tem: se a partida ativa do jogador é outra
          // (mudou enquanto esperava a vez), não age nela com a trava errada (P2-23-03).
          if (lockCode !== undefined && snapshot.roomCode !== lockCode) return cb?.({ error: "A sua mesa mudou; tente reconectar de novo." });
          if (JSON.parse(snapshot.stateJson).kind === "team") {
            const seat = await restoreTeamSeat(io, socket, userId, snapshot, "reconnected", requestId);
            if (!seat) return cb?.({ error: "Partida por equipes indisponível" });
            return cb?.({ success: true, roomCode: snapshot.roomCode, role: seat.role, teamGame: true, reconnected: true, version: seat.version });
          }
          roomCode = snapshot.roomCode;
          const alreadyHydrated = rooms.get(roomCode);
          if (alreadyHydrated) {
            room = alreadyHydrated;
            // Nunca volta a sala para uma versão mais antiga que a da memória.
            adoptSnapshot(room, { state: JSON.parse(snapshot.stateJson) as GameState, version: snapshot.version });
            restoredFromSnapshot = true;
          } else {
            const privacy = await loadRoomPrivacy(roomCode);
            const hydratedMeanwhile = rooms.get(roomCode);
            if (hydratedMeanwhile) {
              room = hydratedMeanwhile;
              adoptSnapshot(room, { state: JSON.parse(snapshot.stateJson) as GameState, version: snapshot.version });
            } else {
              room = roomFromSnapshot(snapshot, privacy);
              rooms.set(roomCode, room);
            }
            restoredFromSnapshot = true;
          }
        }

        // Validation 3: check game state is still active
        if (!room.state || room.state.phase === "game_over") {
          userToRoom.delete(userId);
          return cb?.({ error: "Game no longer active" });
        }

        // Validation 4: check userId actually belongs to this room
        const role: Player | null =
          room.userMap.p1 === userId ? "p1" :
          room.userMap.p2 === userId ? "p2" : null;
        if (!role) return cb?.({ error: "Not a player in this game" });

        // Validation 5: check the grace period timer is still active
        // If the player is in disconnectedPlayers, the timer hasn’t fired yet — OK.
        // If the player is NOT in disconnectedPlayers and their socket is already
        // mapped to this room, they are still connected — also OK (e.g. page refresh).
        // If neither condition holds, the walkover already happened.
        const pending = room.disconnectedPlayers.get(role);
        const currentSocketForRole = room.playerMap[role];
        const isStillConnected = currentSocketForRole && io.sockets.sockets.has(currentSocketForRole);

        if (!pending && !isStillConnected && !restoredFromSnapshot) {
          // Walkover timer already fired and the player was removed
          userToRoom.delete(userId);
          return cb?.({ error: "Reconnection grace period expired (W.O.)" });
        }

        // Cancela o prazo desta instância e reassenta o socket (o mesmo caminho da sincronização).
        const resolvedRoomCode = roomCode ?? room.code;
        if (!reseatReturningPlayer(socket, room, role, userId, userName)) return cb?.({ error: "Conexão encerrada" });

        // Registra a reconexão na fonte de verdade, com confirmação (P2-23-16). Uma instância
        // que ainda mantém o timer de abandono identifica essa retomada pela marca gravada.
        const returned = await recordReturnOrRetry(io, room, role);
        // A marca perdeu a versão para o fim gravado por outra instância: entrega o fim.
        if ((room.state?.phase as string | undefined) === "game_over") {
          await deliverPersistedFinish(io, room);
          return cb?.({ error: "Game no longer active" });
        }
        if (!returned) {
          console.warn(`[Socket] Could not persist reconnection marker for ${resolvedRoomCode}`);
          return cb?.({ error: ROOM_STORE_UNCONFIRMED });
        }
        // A gravação da marca esperou o banco: se o socket foi para outra mesa nesse intervalo, a
        // reconexão não responde nem emite estado da mesa antiga (a marca gravada é um fato e fica).
        if (socketToRoom.get(socket.id) !== room.code) return cb?.({ error: "A sua mesa mudou; tente reconectar de novo." });
        adoptStartedCopy(io, room);

        // Notify opponent
        const opponentRole: Player = role === "p1" ? "p2" : "p1";
        io.to(room.playerMap[opponentRole]).emit("opponent_reconnected", { roomCode: room.code,
          name: userName,
        });

        // Re-send the current private game state to the reconnected player.
        // The opponent's cards remain hidden by getPlayerView().
        const view = getPlayerView(room.state, role);
        const turnTimeLeftMs = Math.max(
          0,
          (room.state.turnStartedAt + TURN_TIMEOUT_MS) - Date.now(),
        );
        socket.emit("game_state", {
          ...view,
          currentPlayer: view.turn,
          myRole: role,
          myName: room.nameMap[role],
          opponentName: room.nameMap[opponentRole],
          ...computeCanActions(room.state, role),
          roomCode: resolvedRoomCode,
          turnTimeoutMs: TURN_TIMEOUT_MS,
          turnTimeLeftMs,
          ...releaseInfo(room.state),
          ...opponentAwayInfo(room, role),
          version: room.snapshotVersion,
          reconnected: true,
          ...(requestId && { requestId }),
        });
        startTurnTimer(io, room);

        console.log(`[Socket] ${userName} reconnected to room ${roomCode} as ${role}`);
        cb?.({ success: true, roomCode: resolvedRoomCode, role });
      }, { label: "reconnect_game", essential: false, owner: userId, lane: "recovery" }));
    });

    // ── Authoritative sync: refresh state from the persistent snapshot ──
    socket.on("sync_game_state", async (data: { roomCode?: string; requestId?: string } | undefined, cb) => {
      const requestId = cleanRequestId(data);
      const user = socketToUser.get(socket.id);
      if (!user) return cb?.({ error: "Authentication required" });

      const snapshot = await snapshotForUser(user.userId);
      // A mesa 1×1 que o cliente diz ocupar acabou, possivelmente noutra instância: o fim
      // gravado chega por aqui (P2-17-18). Só para quem jogou essa partida.
      const asked = typeof data?.roomCode === "string" ? data.roomCode.toUpperCase().slice(0, 12) : null;
      if (snapshot && snapshot.status === "active" && asked && asked !== snapshot.roomCode) {
        // Rodada 8: o jogador já tem outra partida ativa (a próxima do campeonato), mas pediu
        // a mesa anterior. O fim dela é entregue primeiro, e a sincronização segue com a ativa.
        await deliverTableFinishToSocket(io, socket, user.userId, asked);
      }
      if (!snapshot || snapshot.status !== "active") {
        const code = socketToRoom.get(socket.id);
        const finished = code && await getActiveOnlineGameByRoom(code);
        const tableCode = asked ?? code;
        if (await deliverTableFinishToSocket(io, socket, user.userId, tableCode, finished || null)) {
          return cb?.({ finished: true });
        }
        if (finished && finished.status === "finished" && finished.lastEventId === "leave_match") {
          const state = JSON.parse(finished.stateJson) as GameState | TeamGameState;
          socketToRoom.delete(socket.id);
          if (userToRoom.get(user.userId) === code) userToRoom.delete(user.userId);
          await socket.leave(finished.roomCode);
          socket.emit("game_over", { roomCode: finished.roomCode, winner: state.winner, score: state.score, teamGame: "kind" in state, left: true });
          return cb?.({ finished: true });
        }
        return cb?.({ error: "No active game found" });
      }
      // A partir daqui a sincronização mexe no estado da sala: entra na fila da sala, como as
      // jogadas, e nunca devolve a sala a uma versão mais antiga que a da memória (a leitura
      // do banco acima pode ter ficado velha enquanto uma jogada gravava).
      const lockedSnapshot = snapshot;
      return admitted(cb, withRoomLock(lockedSnapshot.roomCode, async () => {
      // Sincronização durante a recuperação de uma gravação sem confirmação: nada da memória sai.
      if (!await trustRoomMemory(lockedSnapshot.roomCode)) return cb?.({ error: ROOM_STORE_UNCONFIRMED });
      // P2-23-02/03: o estado usado é lido de novo com a trava, e tem de ser da mesma mesa da trava.
      // A leitura feita antes da fila pode estar velha (uma jogada gravou enquanto esperava) ou ser de
      // outra mesa (a partida ativa do jogador mudou): nenhuma das duas mexe na memória nem na tela.
      const snapshot = await snapshotForUser(user.userId);
      if (!snapshot || snapshot.status !== "active" || snapshot.roomCode !== lockedSnapshot.roomCode) {
        return cb?.({ error: "A sua mesa mudou; sincronize de novo." });
      }
      // O anúncio de negociação só sai para a versão que a sala adotou de fato, e depois da adoção:
      // uma leitura feita antes da trava, ou uma versão mais nova na memória, não produz voz antiga.
      const emitVoiceFor = (version: number | null, trucoLevel: number) => {
        if (version !== snapshot.version) return;
        const cue = voiceCue(snapshot.roomCode, snapshot.version, snapshot.lastEventId, trucoLevel);
        if (cue) socket.emit("negotiation_voice", cue);
      };

      if (JSON.parse(snapshot.stateJson).kind === "team") {
        const seat = await restoreTeamSeat(io, socket, user.userId, snapshot, "synchronized", requestId);
        if (seat) emitVoiceFor(seat.version, JSON.parse(snapshot.stateJson).trucoLevel);
        return cb?.(seat ? { ok: true, version: seat.version } : { error: "Partida por equipes indisponível" });
      }

      let room = rooms.get(snapshot.roomCode);
      if (!room) {
        const privacy = await loadRoomPrivacy(snapshot.roomCode);
        const alreadyHydrated = rooms.get(snapshot.roomCode);
        room = alreadyHydrated ?? roomFromSnapshot(snapshot, privacy);
        if (!alreadyHydrated) rooms.set(snapshot.roomCode, room);
        else adoptSnapshot(room, { state: JSON.parse(snapshot.stateJson) as GameState, version: snapshot.version });
      } else {
        adoptSnapshot(room, { state: JSON.parse(snapshot.stateJson) as GameState, version: snapshot.version });
      }
      adoptStartedCopy(io, room);

      const role: Player | null = room.userMap.p1 === user.userId ? "p1" : room.userMap.p2 === user.userId ? "p2" : null;
      if (!role || !room.state) return cb?.({ error: "Not a player in this game" });

      // P2-23-16: quem chega por sincronização volta pelo mesmo caminho da reconexão. Só uma conexão
      // nova no assento (ou um prazo pendente) grava a marca de retorno; a sincronização periódica
      // da mesma conexão não grava nada. Sem a marca, a instância que guarda o prazo de abandono
      // desta partida não sabe que o jogador voltou por aqui e o encerra por W.O.
      // P2-23-24: também grava quem já está no assento mas cuja marca ainda não foi confirmada no banco
      // (a sincronização seguinte de uma volta que falhou): o assento da memória não prova a presença.
      const returning = room.playerMap[role] !== socket.id || room.disconnectedPlayers.has(role) || room.returnPending?.has(role) === true;
      if (!reseatReturningPlayer(socket, room, role, user.userId, user.userName)) return cb?.({ error: "Conexão encerrada" });
      if (returning) {
        const returned = await recordReturnOrRetry(io, room, role);
        if ((room.state?.phase as string | undefined) === "game_over") {
          await deliverPersistedFinish(io, room);
          return cb?.({ finished: true });
        }
        if (!returned) return cb?.({ error: ROOM_STORE_UNCONFIRMED });
        // A gravação da marca esperou o banco: se o socket foi para outra mesa nesse intervalo, a
        // sincronização não responde nem emite estado da mesa antiga (a marca gravada é um fato e fica).
        if (socketToRoom.get(socket.id) !== room.code) return cb?.({ error: "A sua mesa mudou; sincronize de novo." });
      }
      emitVoiceFor(room.snapshotVersion, room.state!.trucoLevel);

      const opponentRole: Player = role === "p1" ? "p2" : "p1";
      const view = getPlayerView(room.state, role);
      socket.emit("game_state", {
        ...view,
        currentPlayer: view.turn,
        myRole: role,
        myName: room.nameMap[role],
        opponentName: room.nameMap[opponentRole],
        ...computeCanActions(room.state, role),
        roomCode: snapshot.roomCode,
        turnTimeoutMs: TURN_TIMEOUT_MS,
        turnTimeLeftMs: Math.max(0, (room.state.turnStartedAt + room.state.turnTimeoutMs) - Date.now()),
        ...releaseInfo(room.state),
        ...opponentAwayInfo(room, role),
        version: room.snapshotVersion,
        synchronized: true,
        ...(requestId && { requestId }),
      });
      startTurnTimer(io, room);
      cb?.({ ok: true, version: room.snapshotVersion ?? snapshot.version });
      }, { label: "sync_game_state", essential: false, owner: user.userId, lane: "recovery" }));
    });

    // ── Disconnect ──
    socket.on("disconnect", () => {
      finishSentToSocket.delete(socket.id);
      // P3-001: quem só assistiu não tem sala em socketToRoom; tira o socket das salas que ele assistia
      // (o índice por socket evita percorrer todas as salas a cada saída, P3-043-02).
      for (const code of Array.from(socketToWatchedRooms.get(socket.id) ?? [])) rooms.get(code)?.spectators.delete(socket.id);
      socketToWatchedRooms.delete(socket.id);
      const roomCode = socketToRoom.get(socket.id);
      if (roomCode) {
        const room = rooms.get(roomCode);
        if (room) {
          // Remove spectator
          room.spectators.delete(socket.id);

          // If a player disconnected during a game — start grace period
          if (room.state && room.state.phase !== "game_over") {
            const player = getPlayerRole(room, socket.id);
            if (player) {
              const userId = room.userMap[player];
              const userName = room.nameMap[player];

              // Notify opponent of temporary disconnection
              const opponentRole: Player = player === "p1" ? "p2" : "p1";
              io.to(room.playerMap[opponentRole]).emit("opponent_disconnected_temp", { roomCode: room.code,
                name: userName,
                gracePeriodMs: RECONNECT_GRACE_MS,
              });

              // P2-23-30, resíduo (rodada 7): uma volta deste assento ainda pendente aqui é ANTERIOR a esta queda,
              // chegue ela ao banco quando chegar. Ela continua tentando gravar (cancela prazos de quedas anteriores,
              // P2-23-24), mas cede a uma volta gravada depois por outra instância (`recordReturn`).
              const pendingReturn = room.returnPending?.get(player);
              if (pendingReturn) (room.returnDropped ?? (room.returnDropped = new Map())).set(player, pendingReturn);

              // Schedule walkover after grace period
              armWalkover(io, room, player, userId, userName, Date.now());
              userToRoom.set(userId, roomCode); // keep mapping for reconnection
            }
          }

          // Cleanup waiting rooms (no game started yet)
          if (!room.state && !room.guestSocket && room.hostSocket === socket.id) {
            rooms.delete(roomCode);
            userToRoom.delete(room.hostUserId);
            broadcastWaitingRooms();
            db().then(d => d.update(onlineRooms)
              .set({ status: "abandoned" })
              .where(eq(onlineRooms.code, roomCode)))
              .catch(() => {});
          }
        }
        socketToRoom.delete(socket.id);
      }

      // Remove from matchmaking queue
      const qIdx = matchmakingQueue.findIndex(q => q.socketId === socket.id);
      if (qIdx >= 0) matchmakingQueue.splice(qIdx, 1);

       socketToUser.delete(socket.id);
      console.log(`[Socket] Disconnected: ${socket.id} from room ${roomCode || 'none'}`);
      // Broadcast updated stats after disconnect
      setTimeout(broadcastOnlineStats, 200);
    });
  });
  return io;
}

// ── Helper: start game in room ──
/**
 * Fim da espera de uma sala sem convidado. O convidado pode ter entrado por outra
 * instância (a partida começou lá e esta só tem a cópia do anfitrião): quem decide é o
 * banco. A sala só fecha se ainda estiver esperando; uma sala em jogo segue (P2-17-18).
 */
async function expireWaitingRoom(io: Server, code: string, onClosed: () => void) {
  const room = rooms.get(code);
  if (!room) return;
  room.waitingTimer = null;
  if (room.guestSocket || room.state) return;
  try {
    const closed = await (await db()).update(onlineRooms).set({ status: "abandoned" })
      .where(and(eq(onlineRooms.code, code), eq(onlineRooms.status, "waiting")));
    if (closed[0].affectedRows !== 1) return;
  } catch (error) {
    console.error(`[Socket] Room ${code}: não foi possível fechar a sala sem convidado:`, error);
    return;
  }
  if (rooms.get(code) !== room) return;
  io.to(room.hostSocket).emit("room_timeout", { code });
  rooms.delete(code);
  socketToRoom.delete(room.hostSocket);
  if (userToRoom.get(room.hostUserId) === code) userToRoom.delete(room.hostUserId);
  onClosed();
  console.log(`[Socket] Room ${code} timed out (no opponent joined)`);
}

/**
 * A cópia desta instância recebeu a partida gravada (o jogo pode ter começado noutra
 * instância): a espera da sala acabou, e uma mão encerrada no banco tem a próxima mão
 * marcada também aqui; a versão do snapshot deixa só uma instância distribuir (P2-17-18).
 */
function adoptStartedCopy(io: Server, room: RoomData) {
  if (room.waitingTimer) { clearTimeout(room.waitingTimer); room.waitingTimer = null; }
  if (room.state?.phase === "between_hands") scheduleNextHand(io, room, "next_hand:resume");
}

async function startGame(io: Server, code: string) {
  const room = rooms.get(code);
  console.log(`[startGame] code=${code}, room exists=${!!room}, guestSocket=${room?.guestSocket}`);
  if (!room || !room.guestSocket) {
    console.log(`[startGame] SKIPPED: room=${!!room}, guestSocket=${room?.guestSocket}`);
    return;
  }
  // Já começou e foi anunciada (nesta tentativa ou numa anterior). Estado gravado
  // ainda sem anúncio (countedInGame === false: a conferência falhou) não conta como
  // começado: a nova tentativa adota o snapshot e anuncia.
  if (room.state && room.snapshotVersion !== null && room.countedInGame !== false) return;
  const persisted = room.state !== null && room.snapshotVersion !== null;
  // Até o anúncio, esta sala não conta jogadores em jogo (ver countedInGame).
  room.countedInGame = false;

  // Uma tentativa anterior pode ter gravado o snapshot e falhado depois: a partida
  // gravada é adotada, sem distribuir outras cartas nem criar outro registro.
  const existing = await snapshotByRoom(room.code);
  // A sala já tem a partida gravada: sem o snapshot no banco, não distribui outra.
  if (!existing && persisted) return missingSnapshot(io, room, START_FAILED_1V1);
  if (existing?.status === "active" && existing.player1Id === room.userMap.p1 && existing.player2Id === room.userMap.p2) {
    adoptSnapshot(room, { state: JSON.parse(existing.stateJson) as GameState, version: existing.version });
    room.startTime = existing.createdAt ? new Date(existing.createdAt).getTime() : Date.now();
    if (await confirmStart(io, room, rooms, START_FAILED_1V1)) announceGameStarted(io, room);
    return;
  }
  // O código da sala é único e o snapshot nunca é apagado: um snapshot encerrado desta
  // dupla é esta partida, terminada (alguém saiu) antes de o início fechar. Não reabre.
  if (existing && existing.status !== "active" && existing.player1Id === room.userMap.p1 && existing.player2Id === room.userMap.p2) {
    return endedBeforeStart(io, room);
  }

  // Use cryptographically random seed — avoids timestamp collisions when
  // multiple games start simultaneously. crypto.randomInt is Node 14.10+.
  const seed = randomInt(2147483646) + 1; // range [1, 2^31-2]
  let state = createGameState(seed);
  // Com patrocinador valendo, a primeira vez só é liberada depois da contagem de 5s.
  const opening = await pickOpeningSponsor();
  state = holdUntil(dealHand(state), opening);
  // Com patrocinador o prazo nasce provisório: a sala só recebe o estado depois de o
  // prazo ser fechado no banco (settleRelease), então nada provisório é publicado.
  const provisional = isReleasePending(state);
  room.state = provisional ? null : state;
  // Sem patrocinador, o início segue como sempre foi (sem conferência antes do anúncio).
  if (!provisional) room.countedInGame = undefined;
  room.startTime = Date.now();

  try {
    const snapshot = await createActiveOnlineGame({
      roomCode: room.code,
      player1Id: room.userMap.p1,
      player1Name: room.nameMap.p1,
      player2Id: room.userMap.p2,
      player2Name: room.nameMap.p2,
      stateJson: JSON.stringify(state),
      version: 1,
      status: "active",
      turnDeadline: getTurnDeadline(state),
      lastEventId: "game_started",
    });
    if (!provisional) room.snapshotVersion = snapshot?.version ?? 1;
    else {
      const settled = await settleRelease(room.code, { state, version: 1, status: "active" }, releaseStore<GameState>());
      if (settled.status !== "active") return endedBeforeStart(io, room);
      adoptSnapshot(room, settled);
    }
  } catch (error) {
    // O controlador da sala registra, tenta de novo e avisa os jogadores se desistir.
    room.state = null;
    room.snapshotVersion = null;
    throw error;
  }
  if (provisional && !await confirmStart(io, room, rooms, START_FAILED_1V1)) return;
  announceGameStarted(io, room);
}

/**
 * Estado lido do banco para o início (prazo fechado ou snapshot adotado): a sala fica
 * com ele, a não ser que uma reconexão nesta instância já tenha posto na sala uma
 * versão igual ou mais nova (ela também vem do banco, já fechada): essa fica.
 */
function adoptSnapshot<S extends GameState | TeamGameState>(room: { state: S | null; snapshotVersion: number | null }, read: { state: S; version: number }) {
  if (room.snapshotVersion !== null && room.state && room.snapshotVersion >= read.version) return;
  room.state = read.state;
  room.snapshotVersion = read.version;
}

/**
 * A partida terminou (alguém saiu por outra instância) antes de o início fechar: não
 * é anunciada nem conta jogadores; quem ainda está nesta instância recebe o aviso.
 * Se o fim aconteceu nesta instância (a sala já tem o estado encerrado), ela mesma já
 * avisou os jogadores e cuida do resultado: nada a fazer aqui.
 */
function endedBeforeStart(io: Server, room: { code: string; state: GameState | TeamGameState | null; snapshotVersion: number | null }) {
  if (room.state?.phase === "game_over") return;
  room.state = null;
  room.snapshotVersion = null;
  io.to(room.code).emit("game_error", { roomCode: room.code, code: "match_ended", message: "A partida foi encerrada antes de começar." });
}

/**
 * Conferência logo antes de anunciar o início (fechamento do prazo ou adoção do
 * snapshot), porque cada espera no banco abre uma janela para reconexão e saída:
 * - a sala tem de ser ainda a registrada (não removida nem trocada);
 * - o snapshot no banco tem de estar ativo; encerrado, não anuncia nem reabre;
 * - fica a versão mais nova (a da sala, se uma reconexão já a trouxe, ou a do banco);
 * - o estado efetivo não pode estar encerrado.
 * Nada é gravado aqui. Depois da última espera, o anúncio é síncrono.
 */
async function confirmStart<R extends RoomData | TeamRoomData>(io: Server, room: R, registry: Map<string, R>, failMessage: string): Promise<boolean> {
  if (registry.get(room.code) !== room) return false;
  // Erro na leitura sobe: o controlador tenta de novo, e a nova tentativa anuncia
  // (o estado gravado sem anúncio não conta como começado; ver startGame).
  const latest = await getActiveOnlineGameByRoom(room.code);
  if (registry.get(room.code) !== room) return false;
  if (!latest) {
    await missingSnapshot(io, room, failMessage);
    return false;
  }
  if (latest.status !== "active") {
    endedBeforeStart(io, room);
    return false;
  }
  adoptSnapshot(room as { state: GameState | TeamGameState | null; snapshotVersion: number | null }, { state: JSON.parse(latest.stateJson) as GameState | TeamGameState, version: latest.version });
  return !!room.state && room.state.phase !== "game_over";
}

const START_FAILED_1V1 = "Não foi possível preparar a partida on-line. Tente novamente.";
const START_FAILED_TEAM = "Não foi possível preparar a partida por equipes.";

/**
 * O snapshot de uma partida já gravada não veio na leitura antes do anúncio.
 * - Sem banco (`getDb()` nulo, a leitura devolve null): indisponibilidade temporária;
 *   lança, e o controlador tenta de novo (esgotado o orçamento, avisa os jogadores).
 * - Com banco: o snapshot não existe mais (o código não apaga snapshots, então não
 *   é esperado). Não anuncia, não distribui outra partida e avisa os jogadores; a
 *   tarefa termina aqui, sem nova tentativa.
 */
async function missingSnapshot(io: Server, room: { code: string }, failMessage: string): Promise<void> {
  if (!await getDb()) throw new Error(`banco indisponível ao conferir o início da sala ${room.code}`);
  console.error(`[startGame] snapshot da sala ${room.code} não existe mais; o início não é anunciado`);
  io.to(room.code).emit("game_error", { roomCode: room.code, code: "start_failed", message: failMessage });
}

/** Snapshot do banco com o prazo da liberação já fechado (nunca o provisório). */
async function settledSnapshot<T extends { roomCode: string; stateJson: string; version: number; status: string } | null | undefined>(row: T): Promise<T> {
  if (!row || row.status !== "active" || !isReleasePending(JSON.parse(row.stateJson))) return row;
  const state = JSON.parse(row.stateJson) as GameState | TeamGameState;
  await settleRelease(row.roomCode, { state, version: row.version, status: "active" }, releaseStore<GameState | TeamGameState>());
  return (await getActiveOnlineGameByRoom(row.roomCode)) as T;
}

/** Leituras do snapshot para publicar ou hidratar: sempre com o prazo fechado. */
const snapshotByRoom = async (code: string) => settledSnapshot(await getActiveOnlineGameByRoom(code));
const snapshotForUser = async (userId: number) => settledSnapshot(await getActiveOnlineGameForUser(userId));

/** Liga o fechamento do prazo ao snapshot (mesma checagem de versão das jogadas). */
function releaseStore<S extends GameState | TeamGameState>(): ReleaseStore<S> {
  return {
    update: (code, expectedVersion, state) => updateActiveOnlineGame(code, expectedVersion, {
      stateJson: JSON.stringify(state),
      turnDeadline: getTurnDeadline(state),
      lastEventId: "sponsor_release",
      player1ReconnectedAt: undefined,
      player2ReconnectedAt: undefined,
      status: "active",
    }),
    latest: async code => {
      const row = await getActiveOnlineGameByRoom(code);
      return row ? { state: JSON.parse(row.stateJson) as S, version: row.version, status: row.status as SnapshotStatus } : null;
    },
  };
}

/**
 * Patrocinador e hora de liberação que vão no game_started, tirados do estado da
 * partida (também quando outra instância adota a partida gravada). Nada sem contagem.
 */
function openingPayload(state: GameState | TeamGameState | null) {
  const info = releaseInfo(state);
  return "sponsorReleaseAt" in info ? info : {};
}

function announceGameStarted(io: Server, room: RoomData) {
  const code = room.code;
  playersInGame += 2; // Atomic counter: 2 players entered an active game
  room.countedInGame = true;

  console.log(`[startGame] Starting game in room ${code}`);
  // IMPORTANTE: emitir game_started PRIMEIRO para o cliente mostrar a tela
  // de jogo antes de receber o game_state com as cartas. Se game_state chegar
  // antes, o renderOnlineGame() acontece numa tela invisível e o jogo aparece em branco.
  // P3-23-20: o início leva o código da mesa; o cliente só aceita o início da mesa que ocupa.
  io.to(code).emit("game_started", {
    roomCode: code,
    names: room.nameMap,
    mode: room.mode,
    ...openingPayload(room.state),
  });
  // Pequeno delay para garantir que o cliente processou o game_started e
  // mostrou a tela antes de receber o estado do jogo.
  setTimeout(() => {
    emitGameState(io, room);
  }, 150);
}

function teamRoleForSocket(room: TeamRoomData, socketId: string): TeamPlayer | null {
  for (const [role, participant] of Array.from(room.participants.entries())) if (participant.socketId === socketId) return role;
  return null;
}

function teamNames(room: TeamRoomData): Record<TeamPlayer, string> {
  return Object.fromEntries(Array.from(room.participants.entries()).map(([role, participant]) => [role, participant.userName])) as Record<TeamPlayer, string>;
}

async function persistTeamRoomState(room: TeamRoomData, eventId: string): Promise<boolean> {
  if (!room.state || room.snapshotVersion === null) return true;
  // Memória sem confirmação: relê o banco, e a mudança calculada sobre ela não é gravada.
  if (room.storeDirty) { await reconcileWithStore(room); return false; }
  const expectedVersion = room.snapshotVersion;
  const final = stateJsonWithResult(room.state, () => newOnlineResultObligation({
      kind: "team",
      winner: room.state!.winner!,
      isWalkover: eventId === "leave_match",
      startTime: room.startTime,
      mode: room.mode,
      tournamentId: null,
      score: room.state!.score,
  }));
  let persisted: boolean;
  try {
    persisted = await updateActiveOnlineGame(room.code, expectedVersion, {
      stateJson: final.json,
      turnDeadline: getTurnDeadline(room.state),
      lastEventId: eventId,
      player1ReconnectedAt: undefined,
      player2ReconnectedAt: undefined,
      status: room.state.phase === "game_over" ? "finished" : "active",
    });
  } catch (error) {
    // Resultado indeterminado (erro ou resposta perdida): a memória fica com o que o banco
    // guarda; se a gravação pegou, segue como gravada (P2-23-05).
    if (await writeLandedDespiteError(room, expectedVersion, eventId, final.json)) return true;
    throw error;
  }
  if (persisted) {
    room.snapshotVersion = Math.max(room.snapshotVersion, expectedVersion + 1);
    if (final.obligation) room.resultObligation = final.obligation;
    return true;
  }
  // P2-23-25: igual ao 1×1 (ver persistRoomState). O que o banco confirma é entregue a quem joga: a
  // partida em andamento ou o fim gravado (uma vez só, aos assentos da mesa).
  const { raw, ownFinish } = await settleRejectedWrite(room);
  if (ownFinish) return true;
  await publishReconciled(room, raw.lastEventId ?? null);
  return false;
}

async function restoreTeamSeat(io: Server, socket: Socket, userId: number,
  snapshot: NonNullable<Awaited<ReturnType<typeof getActiveOnlineGameByRoom>>>,
  event: "reconnected" | "synchronized", requestId?: string): Promise<{ role: TeamPlayer; version: number | null } | null> {
  let room = teamRooms.get(snapshot.roomCode);
  if (!room) {
    const restored = await teamRoomFromSnapshot(snapshot);
    if (!restored) return null;
    room = teamRooms.get(snapshot.roomCode) ?? restored;
    teamRooms.set(room.code, room);
  }
  // Adoção monotônica: a memória só recebe o snapshot se ele for mais novo (nunca regride).
  adoptSnapshot(room, { state: JSON.parse(snapshot.stateJson) as TeamGameState, version: snapshot.version });
  const seat = Array.from(room.participants).find(([, participant]) => participant.userId === userId);
  if (!seat || !room.state || room.state.phase === "game_over" || !socket.connected) return null;
  const [role, participant] = seat;
  participant.socketId = socket.id;
  socketToRoom.set(socket.id, room.code);
  userToRoom.set(userId, room.code);
  socket.join(room.code);
  // Emite o estado autoritativo da memória e a versão efetivamente enviada (nunca a do snapshot
  // lido, que pode ser mais antiga que a da sala).
  emitTeamGameState(io, room, { role, event, requestId });
  return { role, version: room.snapshotVersion };
}

function emitTeamGameState(io: Server, room: TeamRoomData,
  recovery?: { role: TeamPlayer; event: "reconnected" | "synchronized"; requestId?: string }) {
  if (!room.state) return;
  const names = teamNames(room);
  const participants = Array.from(room.participants.entries()).map(([role, participant]) => ({ role, userId: participant.userId, userName: participant.userName, seat: participant.seat, team: participant.team }));
  const turnTimeLeftMs = Math.max(0, (room.state.turnStartedAt + room.state.turnTimeoutMs) - Date.now());
  for (const [role, participant] of Array.from(room.participants.entries())) {
    if (!participant.socketId || (recovery?.event === "synchronized" && role !== recovery.role)) continue;
    const view = getTeamPlayerView(room.state, role);
    io.to(participant.socketId).emit("game_state", {
      ...view,
      ...(recovery?.role === role && { [recovery.event]: true, ...(recovery.requestId && { requestId: recovery.requestId }) }),
      isTeamGame: true,
      version: room.snapshotVersion,
      myRole: role,
      currentPlayer: view.turn,
      myName: participant.userName,
      opponentName: participants.filter(item => item.team !== participant.team).map(item => item.userName).join(" · "),
      names,
      participants,
      roomCode: room.code,
      turnTimeoutMs: room.state.turnTimeoutMs,
      turnTimeLeftMs,
      ...releaseInfo(room.state),
    });
  }
}

function emitTeamToPlayer(io: Server, room: TeamRoomData, player: TeamPlayer, event: string, payload: Record<string, unknown>) {
  const socketId = room.participants.get(player)?.socketId;
  if (socketId) io.to(socketId).emit(event, { ...payload, roomCode: room.code });
}

async function startTeamGame(io: Server, code: string) {
  const room = teamRooms.get(code);
  // Já anunciada; estado gravado sem anúncio (countedInGame === false) segue (ver startGame).
  if (!room || room.participants.size !== room.maxPlayers || (room.state && room.snapshotVersion !== null && room.countedInGame !== false)) return;
  const first = room.participants.get("p1");
  const second = room.participants.get("p2");
  if (!first || !second) return;
  const players = Array.from(room.participants.values()).map(participant => ({ userId: participant.userId, userName: participant.userName, seat: participant.seat, team: participant.team }));
  // Snapshot gravado por uma tentativa anterior: adota a partida e grava os assentos
  // de novo (a gravação dos assentos substitui a anterior, então repetir não duplica).
  const persisted = room.state !== null && room.snapshotVersion !== null;
  // Até o anúncio, esta mesa não conta jogadores em jogo (ver countedInGame).
  room.countedInGame = false;
  const existing = await snapshotByRoom(room.code);
  if (!existing && persisted) return missingSnapshot(io, room, START_FAILED_TEAM);
  if (existing?.status === "active" && existing.player1Id === first.userId && existing.player2Id === second.userId) {
    await saveActiveOnlineGamePlayers(room.code, players);
    adoptSnapshot(room, { state: JSON.parse(existing.stateJson) as TeamGameState, version: existing.version });
    room.startTime = existing.createdAt ? new Date(existing.createdAt).getTime() : Date.now();
    if (await confirmStart(io, room, teamRooms, START_FAILED_TEAM)) announceTeamGameStarted(io, room);
    return;
  }
  // Snapshot encerrado desta mesa: a partida terminou antes de o início fechar (ver startGame).
  if (existing && existing.status !== "active" && existing.player1Id === first.userId && existing.player2Id === second.userId) {
    return endedBeforeStart(io, room);
  }
  const seed = randomInt(2147483646) + 1;
  const opening = await pickOpeningSponsor();
  const state = holdUntil(dealTeamHand(createTeamGameState(room.mode, seed)), opening);
  // Prazo provisório: a mesa só recebe o estado depois de fechado (ver startGame).
  const provisional = isReleasePending(state);
  room.state = provisional ? null : state;
  if (!provisional) room.countedInGame = undefined;
  room.startTime = Date.now();
  try {
    const snapshot = await createActiveOnlineGame({
      roomCode: room.code,
      player1Id: first.userId,
      player1Name: first.userName,
      player2Id: second.userId,
      player2Name: second.userName,
      stateJson: JSON.stringify(state),
      version: 1,
      status: "active",
      turnDeadline: getTurnDeadline(state),
      lastEventId: "team_game_started",
    });
    await saveActiveOnlineGamePlayers(room.code, players);
    if (!provisional) room.snapshotVersion = snapshot?.version ?? 1;
    else {
      const settled = await settleRelease(room.code, { state, version: 1, status: "active" }, releaseStore<TeamGameState>());
      if (settled.status !== "active") return endedBeforeStart(io, room);
      adoptSnapshot(room, settled);
    }
  } catch (error) {
    room.state = null;
    room.snapshotVersion = null;
    throw error;
  }
  if (provisional && !await confirmStart(io, room, teamRooms, START_FAILED_TEAM)) return;
  announceTeamGameStarted(io, room);
}

function announceTeamGameStarted(io: Server, room: TeamRoomData) {
  const code = room.code;
  playersInGame += room.maxPlayers;
  room.countedInGame = true;
  io.to(code).emit("game_started", { roomCode: code, names: teamNames(room), mode: room.mode, teamGame: true, participants: Array.from(room.participants.values()), ...openingPayload(room.state) });
  setTimeout(() => emitTeamGameState(io, room), 150);
}

// ── Flor cantada (1×1) ──
// A flor que ficou pendente vai para o adversário. A que valeu na hora (o outro lado não tem flor) já está no
// placar: todos recebem o resultado, e a partida acaba se ela fechou a meta.
function announceOneVsOneFlor(io: Server, room: RoomData, before: { p1: number; p2: number }, envidoCancelled: boolean) {
  const state = room.state!;
  const caller = state.florCaller!;
  if (state.phase === "flor_neg") {
    io.to(room.playerMap[state.turn]).emit("flor_called", { roomCode: room.code,
      action: state.florChain[state.florChain.length - 1], bet: state.florBet, callerName: room.nameMap[caller],
      ...(envidoCancelled && { envidoCancelled: true }),
    });
    return;
  }
  io.to(room.code).emit("flor_resolved", { roomCode: room.code, accepted: true, direct: true,
    winnerName: room.nameMap[caller], points: state.score[caller] - before[caller],
    ...(envidoCancelled && { envidoCancelled: true }),
  });
  if (state.phase === "game_over" && state.winner) finishOnlineGame(io, room, state.winner);
}

// ── Flor cantada (equipes) ──
function announceTeamFlor(io: Server, room: TeamRoomData, state: TeamGameState, before: Record<Team, number>, envidoCancelled: boolean): () => void {
  const caller = state.florCaller!;
  const callerName = room.participants.get(caller)?.userName;
  if (state.phase === "flor_neg") {
    return () => { for (const responder of teamFlorResponders(state)) emitTeamToPlayer(io, room, responder, "flor_called", { action: state.florChain[state.florChain.length - 1], bet: state.florBet, callerName, ...(envidoCancelled && { envidoCancelled: true }) }); };
  }
  const team = state.teams[caller];
  return () => io.to(room.code).emit("flor_resolved", { roomCode: room.code, accepted: true, direct: true, winnerName: `Equipe ${team}`, points: state.score[team] - before[team], teamGame: true, ...(envidoCancelled && { envidoCancelled: true, callerName }) });
}

// ── Helper: compute which actions a player can take ──
function computeCanActions(state: GameState, player: Player) {
  const isPlaying = state.phase === 'playing';
  const isMyTurn = state.turn === player;
  const canTruco = isPlaying && isMyTurn &&
    state.trucoLevel < 4 &&
    state.lastTrucoCaller !== player;
  // Até a própria primeira carta (pedido de 2026-12-14): o pé ainda canta depois de o mão ter jogado.
  const canBidBeforeFirstCard = isPlaying && isMyTurn &&
    !state.envidoResolved && canSingBeforeOwnCard(state, player);
  // Quem tem Flor canta Flor, não Envido. Só a própria flor tira o Envido: a flor do adversário não pode aparecer
  // pelo botão (privacidade); se só o adversário tem Flor, o Envido pode ser pedido.
  // Will (16/12): quem responde ao 1º Truco pode pedir Envido antes de responder (a pergunta do Truco volta depois).
  const canEnvidoAnsweringTruco = state.phase === 'truco_neg' && isMyTurn && !state.envidoResolved
    && canSingBeforeOwnCard(state, player) && !state.hasFlor[player] && !trucoClosedEnvido(state.phase, state.trucoLevel);
  const canEnvido = (canBidBeforeFirstCard && !state.hasFlor[player] && !trucoClosedEnvido(state.phase, state.trucoLevel))
    || canEnvidoAnsweringTruco;
  const canFlor = canBidBeforeFirstCard && state.hasFlor[player] && state.florChain.length === 0;
  // A Flor vale como resposta ao Truco e ao Envido do adversário (a vez é de quem responde).
  // Ao Envido responde-se com a Flor mesmo depois da própria primeira carta (o pé pede o Envido depois da carta do mão);
  // ao Truco, só antes dela. A Flor nunca sai sozinha: é sempre um clique de quem a tem.
  const canFlorAnswer = (state.phase === 'truco_neg' || state.phase === 'envido_neg') && isMyTurn &&
    !state.envidoResolved && (state.phase === 'envido_neg' ? state.roundWins.length === 0 : canSingBeforeOwnCard(state, player))
    && state.hasFlor[player] && state.florChain.length === 0;
  return { canTruco, canEnvido, canFlor, canFlorAnswer };
}

// ── Helper: clear turn timer ──
function clearTurnTimer(room: RoomData) {
  if (room.turnTimer) {
    clearTimeout(room.turnTimer);
    room.turnTimer = null;
    room.turnTimerPlayer = null;
  }
}

// ── Helper: start turn timer (auto-fold after 30s) ──
function startTurnTimer(io: Server, room: RoomData) {
  clearTurnTimer(room);
  if (!room.state || ['waiting', 'between_hands', 'game_over'].includes(room.state.phase)) return;

  const currentPlayer = room.state.turn;
  room.turnTimerPlayer = currentPlayer;
  const remainingMs = Math.max(1, (room.state.turnStartedAt + TURN_TIMEOUT_MS) - Date.now());

  room.turnTimer = setTimeout(() => oneVsOneTasks(io, room).run("turn_timeout", () => withRoomLock(room.code, async () => {
    // Guard: game may have ended, entered a transition, or changed turn.
    if (!room.state
      || ['waiting', 'between_hands', 'game_over'].includes(room.state.phase)
      || room.state.turn !== currentPlayer) return;
    // Uma tarefa refeita depois de uma falha pode encontrar uma vez nova do mesmo
    // jogador: só encerra se o prazo dessa vez também venceu.
    if (Date.now() < room.state.turnStartedAt + TURN_TIMEOUT_MS - 250) return;

    // Auto-fold the timed-out player. Esta cópia da sala pode estar atrasada em relação ao
    // banco (a jogada pode ter chegado por outra instância): o tempo esgotado só vale, e só
    // é avisado, depois de gravado sobre a versão que esta cópia leu (P2-17-18).
    const result = fold(room.state!, currentPlayer);
    const timeoutReveal = foldReveal(result.state, currentPlayer);
    const versionRead = room.snapshotVersion;
    room.adopted = null;
    room.state = handEndedByFold(result, timeoutReveal);
    const announceTimeout = () => {
      // Notify both players about the timeout
      io.to(room.code).emit("turn_timeout", { roomCode: room.code,
        player: currentPlayer,
        playerName: room.nameMap[currentPlayer],
      });
      io.to(room.code).emit("player_folded", { roomCode: room.code,
        folderName: room.nameMap[currentPlayer],
        winnerName: room.nameMap[result.handWinner],
        reason: "timeout",
        folder: currentPlayer,
        reveal: timeoutReveal,
      });
    };
    if (!await persistAndEmitGameState(io, room, "turn_timeout")) {
      // A gravação perdeu a versão e a sala ficou com o que está gravado. Se o gravado é o
      // mesmo tempo esgotado deste jogador, na versão seguinte à que esta cópia leu (as duas
      // instâncias venceram o prazo juntas e a outra gravou primeiro), os jogadores daqui
      // recebem só o aviso: o estado já foi enviado. Qualquer outra versão descarta o tempo.
      const adopted = adoptedByLostWrite(room);
      if (adopted?.eventId === "turn_timeout" && versionRead !== null && adopted.version === versionRead + 1) {
        console.log(`[TurnTimeout] Room ${room.code}: o tempo de ${currentPlayer} já foi gravado por outra instância; só o aviso.`);
        announceTimeout();
      } else {
        console.log(`[TurnTimeout] Room ${room.code}: tempo de ${currentPlayer} descartado; o banco já tinha outra versão.`);
      }
      return;
    }
    console.log(`[TurnTimeout] Player ${currentPlayer} (${room.nameMap[currentPlayer]}) timed out in room ${room.code}`);
    announceTimeout();
    if (result.gameWinner) {
      finishOnlineGame(io, room, result.gameWinner);
    } else {
      scheduleNextHand(io, room, "next_hand:turn_timeout");
    }
  }, { label: "turn_timeout" })), remainingMs);
}

async function persistAndEmitGameState(io: Server, room: RoomData, eventId: string): Promise<boolean> {
  const saved = await persistRoomState(room, eventId);
  if (!saved) {
    // A sala ficou com o que está gravado: a partida em andamento ou o fim gravado.
    if (room.state?.phase === "game_over") await deliverPersistedFinish(io, room);
    else {
      emitGameState(io, room);
      if (room.state?.phase === "between_hands") scheduleNextHand(io, room, "next_hand:resume");
    }
    return false;
  }
  emitGameState(io, room);
  const cue = voiceCue(room.code, room.snapshotVersion ?? 0, eventId, room.state?.trucoLevel ?? 1);
  if (cue) io.to(room.code).emit("negotiation_voice", cue);
  return true;
}

/**
 * O motor devolve a fase da mão em jogo depois de uma desistência (o jogo local
 * distribui a mão seguinte sozinho). On-line, a mão encerrada fica entre mãos, como
 * depois da última carta ou do truco recusado, para a próxima mão ser distribuída uma
 * vez só, pela tarefa `next_hand`.
 */
function handEndedByFold(result: { state: GameState; gameWinner?: Player }, reveal?: { kind: string }): GameState {
  if (result.gameWinner) return result.state;
  // O prazo para a mostra das cartas vai no snapshot (nextHandNotBefore): qualquer instância ou
  // recuperação que distribua a próxima mão respeita o mesmo horário absoluto (rodada 2, P2-FLOR-03).
  const notBefore = reveal ? Date.now() + foldRevealDelayMs(reveal) : null;
  return { ...result.state, phase: "between_hands", nextHandNotBefore: notBefore };
}

async function dealNextHand(io: Server, room: RoomData, eventId: string) {
  // Só distribui depois de uma mão encerrada. Uma nova tentativa, depois de outra
  // instância já ter distribuído, não troca as cartas de ninguém. Se a gravação perdeu a
  // versão para outra gravação que manteve a mão encerrada (por exemplo, a marca de retorno
  // de um jogador gravada por outra instância), a sala adotou essa versão e distribui de
  // novo sobre ela; sem isso a partida ficava parada entre as mãos (P2-17-18).
  for (let attempt = 0; attempt < NEXT_HAND_ATTEMPTS; attempt++) {
    if (!room.state || room.state.phase !== "between_hands" || room.gameEnded) return;
    // Um caminho que chegou antes do prazo gravado (recuperação, outra cópia da sala, tarefa refeita)
    // espera o horário absoluto em vez de distribuir já.
    const early = (typeof room.state.nextHandNotBefore === "number" ? room.state.nextHandNotBefore : 0) - Date.now();
    if (early > 0) return scheduleNextHand(io, room, eventId, early);
    room.state = dealHand(room.state);
    const saved = await persistRoomState(room, eventId);
    if (room.state?.phase === "game_over") return deliverPersistedFinish(io, room);
    emitGameState(io, room);
    if (saved) {
      const cue = voiceCue(room.code, room.snapshotVersion ?? 0, eventId, room.state?.trucoLevel ?? 1);
      if (cue) io.to(room.code).emit("negotiation_voice", cue);
      return;
    }
  }
  // Versões perdidas seguidas: o controlador da sala volta ao estado gravado e retoma.
  throw new Error(`sala ${room.code}: a próxima mão perdeu a versão ${NEXT_HAND_ATTEMPTS} vezes seguidas`);
}

const NEXT_HAND_ATTEMPTS = 3;

/** Cancela a próxima mão marcada nesta instância. */
function cancelNextHand(room: RoomData) {
  if (room.nextHandTimer) clearTimeout(room.nextHandTimer);
  room.nextHandTimer = null;
}

/**
 * O fim gravado chega aos jogadores desta instância, uma vez (P2-17-18). Sem adaptador
 * entre instâncias, o game_over de quem encerrou a partida só alcança os sockets de lá;
 * a cópia desta instância adota o fim gravado, para os cronômetros e entrega o mesmo
 * resultado. O registro do resultado fica com a obrigação gravada no snapshot final (a
 * instância que encerrou ou a varredura), então nada é gravado aqui.
 */
export async function deliverPersistedFinish(io: Server, room: RoomData) {
  clearTurnTimer(room);
  cancelNextHand(room);
  // A entrega é reservada antes de qualquer await: duas chamadas concorrentes (cronômetro,
  // sincronização, retorno do jogador) passavam juntas pela conferência de `finishDelivered`
  // e entregavam o mesmo fim duas vezes. A segunda sai; se a primeira não achar fim gravado,
  // a reserva é solta e uma chamada seguinte ainda pode entregar.
  if (room.finishDelivered || room.finishDelivering) return;
  room.finishDelivering = true;
  try {
    const row = await getActiveOnlineGameByRoom(room.code);
    if (!row || row.status !== "finished") return;
    const finish = persistedFinishEvent(row);
    if (!finish) return;
    adoptFinishedState(room, row);
    room.finishDelivered = true;
    room.gameEnded = true;
    emitFinishToRoom(io, room.code, finish);
    emitSpectatorEnd(io, room, finish);
    for (const id of [room.userMap.p1, room.userMap.p2]) {
      if (userToRoom.get(id) === room.code) userToRoom.delete(id);
    }
    setTimeout(() => { if (rooms.get(room.code) === room) rooms.delete(room.code); }, 30000);
  } finally {
    room.finishDelivering = false;
  }
}

/**
 * Entrega a esta conexão o fim gravado da mesa 1×1 `tableCode`, se ela acabou e o jogador
 * jogou nela (P2-17-18, rodada 8). Vale para a mesa pedida pelo cliente mesmo quando ele já
 * tem outra partida ativa: o cliente fecha a mesa anterior antes de sentar na próxima. Quem
 * não jogou a partida não recebe nada. A mesma conexão não recebe o mesmo fim duas vezes (as
 * sincronizações chegam em sequência e em paralelo); uma conexão nova, depois de uma
 * reconexão, recebe de novo. Devolve se há fim gravado dessa mesa para esse jogador.
 */
export async function deliverTableFinishToSocket(io: Server, socket: Socket, userId: number, tableCode: string | null | undefined, known?: Awaited<ReturnType<typeof getActiveOnlineGameByRoom>> | null): Promise<boolean> {
  if (!tableCode) return false;
  const table = known && known.roomCode === tableCode ? known : await getActiveOnlineGameByRoom(tableCode);
  if (!table || table.status !== "finished") return false;
  // P2-23-19: o fim de duplas e trios chega a quem jogou a partida (os 4 ou 6 assentos), pela mesma reserva.
  const teamFinish = persistedTeamFinishEvent(table);
  if (teamFinish) {
    if (!(await listActiveOnlineGamePlayers(table.roomCode)).some(player => player.userId === userId)) return false;
    const firstDelivery = reserveFinishFor(socket.id, table.roomCode);
    if (socketToRoom.get(socket.id) === table.roomCode) socketToRoom.delete(socket.id);
    if (userToRoom.get(userId) === table.roomCode) userToRoom.delete(userId);
    await socket.leave(table.roomCode);
    if (firstDelivery) socket.emit("game_over", teamFinish);
    return true;
  }
  if (table.player1Id !== userId && table.player2Id !== userId) return false;
  const finish = persistedFinishEvent(table);
  if (!finish) return false;
  // Reserva antes de qualquer await: duas sincronizações em paralelo não emitem as duas.
  const firstDelivery = reserveFinishFor(socket.id, table.roomCode);
  const local = rooms.get(table.roomCode);
  if (local) {
    adoptFinishedState(local, table);
    clearTurnTimer(local);
    cancelNextHand(local);
    // Só esta conexão recebe aqui: `finishDelivered` (a entrega coletiva aos demais da sala) não é marcado.
    local.gameEnded = true;
  }
  if (socketToRoom.get(socket.id) === table.roomCode) socketToRoom.delete(socket.id);
  if (userToRoom.get(userId) === table.roomCode) userToRoom.delete(userId);
  await socket.leave(table.roomCode);
  if (firstDelivery) socket.emit("game_over", finish);
  // A cópia desta instância ainda não entregou o fim aos outros da sala (o outro jogador, espectadores):
  // entrega agora, só a quem ainda não recebeu. Não grava nada.
  if (local && !local.finishDelivered) await deliverPersistedFinish(io, local);
  return true;
}

/** O game_over de uma mesa de duplas ou trios encerrada, lido do snapshot final gravado. */
function persistedTeamFinishEvent(row: { roomCode: string; stateJson: string; lastEventId: string | null }) {
  let state: Partial<TeamGameState> & { kind?: string };
  try {
    const recorded = readOnlineResult(row.stateJson);
    state = (recorded?.state ?? JSON.parse(row.stateJson)) as typeof state;
  } catch { return null; }
  if (state.kind !== "team" || state.phase !== "game_over" || (state.winner !== "A" && state.winner !== "B")) return null;
  return { roomCode: row.roomCode, winner: state.winner, score: state.score, teamGame: true, left: row.lastEventId === "leave_match" };
}

/** O game_over de uma partida 1×1 encerrada, lido do snapshot final gravado. */
function persistedFinishEvent(row: { roomCode: string; stateJson: string; lastEventId: string | null; player1Name: string; player2Name: string }) {
  const recorded = readOnlineResult(row.stateJson);
  const state = (recorded?.state ?? JSON.parse(row.stateJson)) as Partial<GameState> & { kind?: string };
  if (state.kind === "team" || state.phase !== "game_over" || (state.winner !== "p1" && state.winner !== "p2")) return null;
  return {
    roomCode: row.roomCode,
    winner: state.winner,
    winnerName: state.winner === "p1" ? row.player1Name : row.player2Name,
    score: state.score,
    isWalkover: recorded?.obligation.isWalkover === true,
    left: row.lastEventId === "leave_match",
  };
}

const ROOM_UNAVAILABLE = "A partida está pausada por instabilidade no servidor. Vamos retomar sozinhos assim que possível.";
const ROOM_GAVE_UP = "Não foi possível retomar a partida agora. Ela continua salva: entre de novo daqui a pouco para continuar.";

/** O controlador das tarefas de fundo da sala 1×1 (ver `roomTasks.ts`). */
function oneVsOneTasks(io: Server, room: RoomData): RoomTaskController {
  return roomTasks(room, `sala ${room.code}`, () => ({
    recover: () => withRoomLock(room.code, () => recoverRoomFromSnapshot(io, room), { label: "recover" }),
    // Retoma o que a fase gravada pede: a vez em andamento ou a próxima mão. Uma
    // tentativa descartada (por exemplo, porque a reconexão gravou uma versão nova)
    // não pode deixar a sala parada entre duas mãos.
    resume: () => {
      if (room.gameEnded || !room.state) return;
      if (room.state.phase === "between_hands") scheduleNextHand(io, room, "next_hand:resume");
      else if (room.state.phase === "game_over" && room.state.winner) finishOnlineGame(io, room, room.state.winner);
      else startTurnTimer(io, room);
    },
    version: () => room.snapshotVersion,
    onUnavailable: () => {
      clearTurnTimer(room);
      announcePaused(io, room.code, "tarefas");
    },
    onAvailable: () => announceRecoveredIfConfirmed(io, room, "tarefas"),
    onGiveUp: () => {
      clearTurnTimer(room);
      io.to(room.code).emit("game_error", { roomCode: room.code, code: "room_gave_up", message: ROOM_GAVE_UP });
    },
  }));
}

/** O controlador das tarefas de fundo da mesa por equipes. */
function teamRoomTasks(io: Server, room: TeamRoomData): RoomTaskController {
  return roomTasks(room, `mesa ${room.code}`, () => ({
    recover: () => withRoomLock(room.code, () => recoverTeamRoomFromSnapshot(io, room), { label: "recover" }),
    // Uma tentativa descartada não pode deixar a mesa parada entre duas mãos.
    resume: () => {
      if (room.state?.phase === "between_hands") scheduleNextTeamHandFor(io, room, "next_hand:resume");
      // O fim gravado achado na recuperação é entregue (repetível: o anúncio sai uma vez só).
      else if (room.state?.phase === "game_over" && room.state.winner) teamFinishHook?.(room, room.state.winner, room.leftMatch === true);
    },
    version: () => room.snapshotVersion,
    onUnavailable: () => announcePaused(io, room.code, "tarefas"),
    onAvailable: () => announceRecoveredIfConfirmed(io, room, "tarefas"),
    onGiveUp: () => io.to(room.code).emit("game_error", { roomCode: room.code, code: "room_gave_up", message: ROOM_GAVE_UP }),
  }));
}

/**
 * Volta a sala 1×1 ao snapshot gravado e reenvia o estado aos jogadores. Lança se o
 * banco não responder. Não deixa cronômetro armado: quem rearma é o controlador,
 * depois que a sala se recupera.
 */
async function recoverRoomFromSnapshot(io: Server, room: RoomData) {
  // Memória sem confirmação: primeiro a releitura completa (andamento ou fim gravado). O fim
  // gravado é retomado pelo `resume` do controlador (finishOnlineGame), que anuncia uma vez.
  if (room.storeDirty) await reconcileWithStore(room);
  const latest = await snapshotByRoom(room.code);
  if (!latest || latest.status !== "active") return;
  // Leitura atrasada (de uma restauração que perdeu a vez): não volta a sala para trás.
  if (room.snapshotVersion !== null && latest.version < room.snapshotVersion) return;
  // O fim da partida não foi gravado: a próxima tentativa pode anunciá-lo.
  room.gameEnded = false;
  room.state = JSON.parse(latest.stateJson) as GameState;
  room.snapshotVersion = latest.version;
  emitGameState(io, room);
  clearTurnTimer(room);
}

/** Volta a sala por equipes ao snapshot gravado e reenvia o estado aos jogadores. */
async function recoverTeamRoomFromSnapshot(io: Server, room: TeamRoomData) {
  if (room.storeDirty) await reconcileWithStore(room);
  const latest = await snapshotByRoom(room.code);
  if (!latest || latest.status !== "active") return;
  if (room.snapshotVersion !== null && latest.version < room.snapshotVersion) return;
  room.state = JSON.parse(latest.stateJson) as TeamGameState;
  room.snapshotVersion = latest.version;
  emitTeamGameState(io, room);
}

async function dealNextTeamHand(io: Server, room: TeamRoomData, eventId: string) {
  if (!room.state || room.state.phase !== "between_hands") return;
  room.state = dealTeamHand(room.state);
  await persistTeamRoomState(room, eventId);
  emitTeamGameState(io, room);
}

function scheduleNextTeamHandFor(io: Server, room: TeamRoomData, eventId: string, delayMs = 1500) {
  setTimeout(() => teamRoomTasks(io, room).run("next_hand", () => withRoomLock(room.code, () => dealNextTeamHand(io, room, eventId), { label: "next_hand" })), delayMs);
}

/** Quem corre com Flor ou Envido ganho mostra as cartas: a próxima mão espera a mostra terminar. */
const FOLD_REVEAL_DELAY_MS = 3200;
function foldRevealDelayMs(reveal: { kind: string }): number {
  return reveal.kind === "deck" ? 1500 : FOLD_REVEAL_DELAY_MS;
}

/** Quanto falta para a próxima mão: o prazo absoluto do snapshot (mostra das cartas) vale em todo caminho. */
function nextHandDelayMs(state: GameState | null | undefined, delayMs = 1500): number {
  const notBefore = state?.nextHandNotBefore;
  return typeof notBefore === "number" ? Math.max(delayMs, notBefore - Date.now()) : delayMs;
}

function scheduleNextHand(io: Server, room: RoomData, eventId: string, delayMs = 1500) {
  // Uma próxima mão marcada por sala nesta instância. Outra instância pode marcar a dela
  // (as duas cópias veem a mão encerrada): a versão do snapshot deixa só uma distribuir.
  if (room.nextHandTimer || room.gameEnded) return;
  const wait = nextHandDelayMs(room.state, delayMs);
  room.nextHandTimer = setTimeout(() => {
    room.nextHandTimer = null;
    oneVsOneTasks(io, room).run("next_hand", () => withRoomLock(room.code, () => dealNextHand(io, room, eventId), { label: "next_hand" }));
  }, wait);
}

/** Fim da partida 1×1: grava o snapshot final, anuncia e grava o resultado. */
function finishOnlineGame(io: Server, room: RoomData, winner: Player, isWalkover = false) {
  oneVsOneTasks(io, room).run("game_over", () => withRoomLock(room.code, async () => {
    await endOnlineGame(io, room, winner, isWalkover);
  }, { label: "game_over" }));
}

function startGameTask(io: Server, code: string) {
  const room = rooms.get(code);
  if (!room) return;
  oneVsOneTasks(io, room).run("start_game", () => startGame(io, code), {
    // A nova tentativa é que adota um snapshot já gravado; a sala não é restaurada antes.
    recover: async () => {},
    // A versão da sala pode mudar na espera da nova tentativa por motivo legítimo (a
    // reconexão grava a marca de retorno, uma jogada depois do prazo grava a jogada):
    // isso não torna o anúncio desnecessário. Repetir startGame é seguro: sai se a
    // partida já foi anunciada, adota o snapshot gravado (versão mais nova) sem gravar
    // outro, não reabre partida encerrada e confere a sala antes de anunciar. Por isso
    // a tarefa não é descartada por mudança de versão; o orçamento de falhas e o aviso
    // ao esgotar continuam valendo.
    durable: true,
    onExhausted: () => io.to(code).emit("game_error", { roomCode: code, message: "Não foi possível preparar a partida on-line. Tente novamente." }),
  });
}

function startTeamGameTask(io: Server, code: string) {
  const room = teamRooms.get(code);
  if (!room) return;
  teamRoomTasks(io, room).run("start_game", () => startTeamGame(io, code), {
    // A nova tentativa é que adota um snapshot já gravado; a sala não é restaurada antes.
    recover: async () => {},
    // Não descartada por mudança de versão (ver startGameTask).
    durable: true,
    onExhausted: () => io.to(code).emit("game_error", { roomCode: code, message: "Não foi possível preparar a partida por equipes." }),
  });
}

/**
 * O que quem só assiste vê: nomes de cada lado, placar, vazas, vez e valor do Truco, e as cartas já jogadas na
 * mesa. Nunca as mãos (as cartas que ainda não foram jogadas) nem os pontos de Envido/Flor, que seguem a regra
 * da casa de só aparecer ao fim da mão para quem joga.
 */
export function spectatorView(room: RoomData) {
  const state = room.state!;
  return {
    roomCode: room.code,
    score: state.score,
    target: state.target,
    roundWins: state.roundWins,
    phase: state.phase,
    turn: state.turn,
    trucoLevel: state.trucoLevel,
    trucoCaller: state.trucoCaller,
    table: state.table,
    names: room.nameMap,
    spectators: room.spectators.size,
    version: room.snapshotVersion,
  };
}

export type SpectatorFinish = { roomCode: string; winner: Player; winnerName: string; score: unknown; names: RoomData["nameMap"]; isWalkover: boolean; left: boolean };

/**
 * P2-063-R2-01 / P2-063-R3-02. Se dá para assistir a sala agora: "not_started" sem partida (só o anfitrião
 * esperando), "ended" só depois do fim ANUNCIADO a quem assiste (spectatorFinish, gravado por emitSpectatorEnd),
 * "live" no resto.
 *
 * `gameEnded` não serve aqui: endOnlineGame o marca ANTES de gravar o fim (é a trava contra fim duplicado) e o
 * desfaz se a gravação falha. Durante essa gravação o pedido é aceito: se o fim for gravado, quem entrou está na
 * lista e recebe o spectator_end; se falhar, a partida segue e ele continua assistindo.
 */
export function spectateAvailability(room: Pick<RoomData, "state" | "spectatorFinish">): "live" | "not_started" | "ended" {
  if (room.spectatorFinish) return "ended";
  if (!room.state) return "not_started";
  return "live";
}

/** Emite um aviso público só aos espectadores da sala, um a um (eles não estão no canal dos jogadores). */
function emitToSpectators(io: Server, room: RoomData, event: string, payload: unknown) {
  for (const specId of Array.from(room.spectators)) io.to(specId).emit(event, payload);
}

/**
 * P2-063-06. O fim gravado da partida, para quem assiste: vencedor, nomes e placar, os mesmos dados públicos do
 * game_over (sem cartas). Depois do aviso o espectador sai da lista: a sala vai ser limpa.
 */
function emitSpectatorEnd(io: Server, room: RoomData, finish: { winner: Player; winnerName: string; score: unknown; isWalkover: boolean; left: boolean }) {
  const payload: SpectatorFinish = {
    roomCode: room.code,
    winner: finish.winner,
    winnerName: finish.winnerName,
    score: finish.score,
    names: room.nameMap,
    isWalkover: finish.isWalkover,
    left: finish.left,
  };
  room.spectatorFinish = payload;
  emitToSpectators(io, room, "spectator_end", payload);
  for (const specId of Array.from(room.spectators)) {
    const watched = socketToWatchedRooms.get(specId);
    watched?.delete(room.code);
    if (watched && watched.size === 0) socketToWatchedRooms.delete(specId);
  }
  room.spectators.clear();
}

// ── Helper: emit game state to each player (hiding opponent cards) ──
function emitGameState(io: Server, room: RoomData) {
  if (!room.state) return;
  const p1View = getPlayerView(room.state, "p1");
  const p2View = getPlayerView(room.state, "p2");
  const p1Actions = computeCanActions(room.state, "p1");
  const p2Actions = computeCanActions(room.state, "p2");

  // Include turn timer info so frontend can show countdown
  const turnTimeLeft = Math.max(
    0,
    (room.state.turnStartedAt + TURN_TIMEOUT_MS) - Date.now(),
  );

  io.to(room.playerMap.p1).emit("game_state", {
    ...p1View,
    roomCode: room.code,
    currentPlayer: p1View.turn,
    myRole: "p1",
    opponentName: room.nameMap.p2,
    myName: room.nameMap.p1,
    ...p1Actions,
    turnTimeoutMs: TURN_TIMEOUT_MS,
    turnTimeLeftMs: turnTimeLeft,
    ...releaseInfo(room.state),
    ...opponentAwayInfo(room, "p1"),
    version: room.snapshotVersion,
  });
  io.to(room.playerMap.p2).emit("game_state", {
    ...p2View,
    roomCode: room.code,
    currentPlayer: p2View.turn,
    myRole: "p2",
    opponentName: room.nameMap.p1,
    myName: room.nameMap.p2,
    ...p2Actions,
    turnTimeoutMs: TURN_TIMEOUT_MS,
    turnTimeLeftMs: turnTimeLeft,
    ...releaseInfo(room.state),
    ...opponentAwayInfo(room, "p2"),
    version: room.snapshotVersion,
  });

  // Spectators get limited view
  emitToSpectators(io, room, "spectator_state", spectatorView(room));

  // Start turn timer for the current player
  startTurnTimer(io, room);
}

/**
 * P2-23-16. Quem volta ao assento do 1×1 (reconexão ou sincronização) passa pelo mesmo
 * caminho: cancela o prazo de abandono desta instância e reassenta o socket. Chamada sempre sob
 * a trava da sala.
 */
function reseatReturningPlayer(socket: Socket, room: RoomData, role: Player, userId: number, userName: string): boolean {
  // A conexão pode ter caído enquanto o pedido esperava a fila ou a releitura do banco. O 'disconnect'
  // dela não achou vínculo e não armou nada; assentar um socket morto cancelaria o prazo de abandono
  // sem ninguém no assento (o jogador que sumiu nunca perderia por W.O.). Nada muda nesse caso.
  if (!socket.connected) return false;
  const pending = room.disconnectedPlayers.get(role);
  if (pending) {
    clearTimeout(pending.timer);
    room.disconnectedPlayers.delete(role);
  }
  const previous = room.playerMap[role];
  if (previous && previous !== socket.id) socketToRoom.delete(previous);
  room.playerMap[role] = socket.id;
  if (role === "p1") room.hostSocket = socket.id;
  else room.guestSocket = socket.id;
  socketToRoom.set(socket.id, room.code);
  socketToUser.set(socket.id, { userId, userName });
  userToRoom.set(userId, room.code);
  socket.join(room.code);
  return true;
}

/**
 * P3-23-23. O adversário está fora, dentro do prazo de reconexão desta instância: quanto falta.
 * Vai no estado que o jogador recebe, para a faixa "aguardando reconexão" voltar sozinha para
 * quem volta à mesa ou a recebe de novo (o aviso ao vivo não se repete). Só quem guarda o prazo
 * sabe; em outra instância o campo não vai, e a mesa mostra o adversário como presente.
 */
function opponentAwayInfo(room: RoomData, role: Player): { opponentAwayMs: number } | Record<string, never> {
  const held = room.disconnectedPlayers.get(role === "p1" ? "p2" : "p1");
  if (!held) return {};
  return { opponentAwayMs: Math.max(0, held.deadline - Date.now()) };
}

/**
 * P3-23-28. O número do pedido do cliente (texto curto, sem outra forma) volta no estado enviado como
 * resposta à reconexão ou à sincronização: o cliente só deixa a resposta trocar a mesa se ela traz o
 * número de um pedido da navegação atual. Qualquer outra coisa vira "sem número" (cliente antigo).
 */
function cleanRequestId(data: unknown): string | undefined {
  const value = data && typeof data === "object" ? (data as { requestId?: unknown }).requestId : undefined;
  return typeof value === "string" && value.length <= 64 && /^[A-Za-z0-9_-]+$/.test(value) ? value : undefined;
}

const RETURN_MARK_ATTEMPTS = 5;

/**
 * P2-23-16 e P2-23-24. Grava a marca de retorno do jogador (`player1ReconnectedAt`/`player2ReconnectedAt`),
 * com confirmação, e a regrava por cima de uma versão mais nova se outra gravação a ultrapassou
 * (cada tentativa perdida adota o estado do banco, nunca desfaz às cegas): a marca é a prova
 * que a instância dona do prazo lê, então não vale tentar uma vez só. Devolve false se a partida
 * terminou (a sala já tem o fim gravado) ou se não conseguiu gravar. Lança se o banco falhar.
 *
 * O retorno fica PENDENTE (`room.returnPending`) desde o começo e só sai dele quando a marca está
 * confirmada no banco, ou quando a partida acaba: o assento já tem a conexão nova, mas o assento
 * não prova a presença para a instância dona do prazo. Enquanto houver pendência, a próxima
 * sincronização ou reconexão grava de novo, e `scheduleReturnMark` insiste em segundo plano.
 * `returnAt`: a hora do retorno (a de uma tentativa anterior, nas repetições).
 */
async function recordReturn(room: RoomData, role: Player, returnAt?: Date): Promise<boolean> {
  const pending = room.returnPending ?? (room.returnPending = new Map());
  const base = room.returnBase ?? (room.returnBase = new Map());
  // Uma volta NOVA (sem hora dada) parte da geração que a sala conhece agora; a repetição de uma volta
  // pendente (`returnAt` dado) mantém a geração em que ela começou.
  const at = returnAt ?? new Date();
  pending.set(role, at);
  if (returnAt === undefined || !base.has(role)) base.set(role, returnGenerationOf(room.state, role) ?? 0);
  // Uma volta nova é de uma conexão viva: a marca de "conexão caída" de uma volta anterior não vale para ela.
  if (returnAt === undefined) room.returnDropped?.delete(role);
  const settle = () => {
    if (pending.get(role) === at) { pending.delete(role); base.delete(role); }
    if (room.returnDropped?.get(role) === at) room.returnDropped.delete(role);
  };
  for (let attempt = 0; attempt < RETURN_MARK_ATTEMPTS; attempt++) {
    if (!room.state || (room.state.phase as string) === "game_over") { settle(); return false; }
    // P2-23-30, resíduo (rodada 7): o banco já tem uma geração maior que a que esta volta conhecia ao começar.
    // A ordem de gravação não diz qual volta é a mais nova; a conexão diz. Só a volta cuja conexão já caiu aqui
    // (anterior à queda) cede à volta gravada pela outra instância. A volta VIVA segue e grava a PRÓPRIA geração:
    // a geração maior pode ser a volta antiga de quem guarda o prazo, que ele não conta como volta depois da queda.
    if (returnSupersededBy({ dropped: room.returnDropped?.get(role) === at, base: base.get(role) ?? 0, stored: returnGenerationOf(room.state, role) ?? 0 })) { settle(); return true; }
    if (await persistRoomState(room, `reconnect:${role}`)) {
      settle();
      (room.returnMarkedAt ?? (room.returnMarkedAt = new Map())).set(role, at.getTime());
      return true;
    }
  }
  return false;
}

/**
 * P2-23-24. A marca de retorno não foi confirmada (banco fora, versões perdidas): a tarefa da sala
 * repete a gravação até o banco confirmar, sem esperar o jogador sincronizar de novo. Não depende
 * de o socket ainda estar vivo: o retorno aconteceu, e a marca é o que cancela o W.O. da instância
 * que guarda o prazo (uma nova queda é de outro prazo, armado pela instância dela).
 */
function scheduleReturnMark(io: Server, room: RoomData, role: Player) {
  oneVsOneTasks(io, room).run(`return_mark:${role}`, () => withRoomLock(room.code, async () => {
    const at = room.returnPending?.get(role);
    if (!at) return;
    if (!await trustRoomMemory(room.code)) throw new Error(`sala ${room.code}: o banco ainda não confirmou a última gravação`);
    if (!room.returnPending?.has(role)) return;
    if (!await recordReturn(room, role, at) && room.returnPending?.has(role)) throw new Error(`sala ${room.code}: a marca de retorno de ${role} não foi confirmada`);
  }, { label: "return_mark" }), { durable: true });
}

/**
 * Registra o retorno (`recordReturn`) e, se a marca não ficou confirmada (falsa ou lançou), deixa a
 * tarefa de fundo insistindo. Devolve o mesmo que `recordReturn`; repassa o erro do banco.
 */
async function recordReturnOrRetry(io: Server, room: RoomData, role: Player): Promise<boolean> {
  let returned = false;
  try {
    returned = await recordReturn(room, role);
  } finally {
    if (!returned && room.returnPending?.has(role)) scheduleReturnMark(io, room, role);
  }
  return returned;
}

// ── Helper: end game and persist ──
/**
 * Fim da partida 1×1. Grava o snapshot final e anuncia uma vez só; depois grava o
 * resultado pelo controlador da sala, que tenta de novo se o banco falhar. Lança se o
 * snapshot final não puder ser gravado; devolve false se outra instância mudou a sala.
 */
/**
 * Prazo de reconexão do 1x1 (rodada 3). Passado o prazo com o jogador fora, a partida acaba por
 * W.O. Voltar (reconnect_game ou sincronização) cancela o W.O.; quem já tem socket vivo no
 * assento não perde. O W.O. só é anunciado depois de gravado; se a gravação não for confirmada,
 * nada é anunciado e uma nova tentativa é marcada.
 */
function armWalkover(
  io: Server, room: RoomData, player: Player, userId: number, userName: string,
  disconnectedAt: number, delayMs = RECONNECT_GRACE_MS, extended = false,
  // P2-23-30: a geração de retorno que a sala conhecia quando o jogador caiu. As repetições do mesmo prazo
  // (tentativa nova, reinício na reconexão recusada) levam a geração da queda original.
  knownReturn: number = returnGenerationOf(room.state, player) ?? 0,
) {
  const roomCode = room.code;
  // As gerações que esta instância gravou até a queda já estão contadas em `knownReturn`.
  const ownGens = room.ownReturnGens?.get(player);
  if (ownGens) ownGens.forEach(generation => { if (generation <= knownReturn) ownGens.delete(generation); });
  const timer: ReturnType<typeof setTimeout> = setTimeout(() => oneVsOneTasks(io, room).run(`reconnect_grace:${player}`, () => withRoomLock(roomCode, async () => {
    const pending = room.disconnectedPlayers.get(player);
    // Prazo trocado ou cancelado enquanto esperava a vez na fila: este não vale mais.
    if (!pending || pending.timer !== timer) return;
    if (!room.state || room.state.phase === "game_over") return;
    // O jogador já voltou (reconexão ou sincronização): o assento tem um socket vivo.
    const seated = room.playerMap[player];
    if (seated && io.sockets.sockets.has(seated)) {
      room.disconnectedPlayers.delete(player);
      return;
    }
    const persisted = await getActiveOnlineGameByRoom(roomCode);
    const reconnectedAt = player === "p1" ? persisted?.player1ReconnectedAt : persisted?.player2ReconnectedAt;
    const markMs = reconnectedAt ? new Date(reconnectedAt).getTime() : 0;
    // P2-23-30: a decisão é pela IDENTIDADE da volta (a geração gravada no snapshot), não pela proximidade
    // de instantes: a coluna guarda segundos e o MySQL arredonda, e duas voltas no mesmo segundo não se
    // distinguem por ela. Sem identidade no snapshot (gravado por uma versão anterior), vale a regra do
    // tempo (marca em segundos, tolerância de 1 s). Tudo em server/returnMark.ts.
    let storedReturn: number | undefined;
    try { storedReturn = persisted ? returnGenerationOf(JSON.parse(persisted.stateJson), player) : undefined; } catch { storedReturn = undefined; }
    const reconnectedElsewhere = returnCancelsWalkover({
      active: persisted?.status === "active",
      markMs,
      disconnectedAt,
      ownMark: room.returnMarkedAt?.get(player),
      known: knownReturn,
      stored: storedReturn,
      own: room.ownReturnGens?.get(player),
    });
    if (reconnectedElsewhere) {
      room.state = JSON.parse(persisted!.stateJson) as GameState;
      room.snapshotVersion = persisted!.version;
      room.disconnectedPlayers.delete(player);
      return;
    }
    const winner: Player = player === "p1" ? "p2" : "p1";
    const ended = await endOnlineGame(io, room, winner, true);
    if (!ended) {
      // Fim não gravado (banco fora ou outra instância): nada foi anunciado. Se a partida
      // segue ativa, tenta de novo em instantes; senão a mesa já recebeu o fim gravado.
      if (room.state && (room.state.phase as string) !== "game_over" && room.disconnectedPlayers.get(player)?.timer === timer) {
        armWalkover(io, room, player, userId, userName, disconnectedAt, WALKOVER_RETRY_MS, true, knownReturn);
      } else {
        room.disconnectedPlayers.delete(player);
      }
      return;
    }
    io.to(roomCode).emit("opponent_disconnected", { roomCode,
      winnerName: room.nameMap[winner],
    });
    room.disconnectedPlayers.delete(player);
    userToRoom.delete(userId);
    socketToRoom.delete(room.playerMap[player]);  // ← Clean up socket mapping
  }, { label: "reconnect_grace" })), delayMs);
  room.disconnectedPlayers.set(player, { userId, userName, disconnectedAt, timer, extended, deadline: Date.now() + delayMs, knownReturn });
}

async function endOnlineGame(io: Server, room: RoomData, winner: Player, isWalkover = false, left = false) {
  // Guard: prevent double-call if game already ended. O motor já devolve a fase
  // game_over quando a última jogada fecha a partida, então a fase sozinha não
  // indica que o resultado foi anunciado e gravado.
  if (!room.state || room.gameEnded) return room.gameEnded === true;
  room.gameEnded = true;
  clearTurnTimer(room); // Stop turn timer when game ends
  room.state.phase = "game_over";
  room.state.winner = winner;
  // Se a obrigação ainda não foi gravada (fim por W.O. ou saída), ela sai com este snapshot.
  if (!room.resultObligation) room.resultWalkover = isWalkover;
  let persisted = false;
  try {
    persisted = await persistRoomState(room, left ? "leave_match" : `game_over:${winner}`);
  } catch (error) {
    // Gravação sem confirmação (P2-23-05): persistRoomState já deixou a sala com o que o banco
    // guarda, ou marcada para reler antes de qualquer outra coisa. Nada é desfeito às cegas: se o
    // fim foi gravado, a nova tentativa o encontra e o anuncia uma vez só.
    room.gameEnded = false;
    if (left && !room.storeDirty && room.state && room.state.phase !== "game_over") startTurnTimer(io, room);
    throw error;
  }
  if (!persisted) {
    room.gameEnded = false;
    // Outra instância gravou outro fim: os jogadores daqui recebem o fim gravado.
    if (room.state?.phase === "game_over") await deliverPersistedFinish(io, room);
    return false;
  }
  if (room.countedInGame !== false) playersInGame = Math.max(0, playersInGame - 2); // Atomic counter: 2 players left the game
  cancelNextHand(room);
  room.finishDelivered = true;

  const finish = {
    roomCode: room.code,
    winner,
    winnerName: room.nameMap[winner],
    score: room.state.score,
    isWalkover,
    left,
  };
  emitFinishToRoom(io, room.code, finish);
  // P2-063-06: quem assiste recebe o fim gravado (fim normal, W.O. ou saída), fora do canal dos jogadores.
  emitSpectatorEnd(io, room, finish);

  // A obrigação já está gravada com o snapshot final. Esta instância tenta cumprir logo;
  // se não conseguir, a varredura de qualquer instância cumpre. Durável: nunca é
  // descartado porque a versão mudou.
  oneVsOneTasks(io, room).run("record_result", () => recordOnlineResult(io, room), { durable: true });

  // A partida acabou: os dois ficam livres para outra mesa (a próxima rodada do
  // campeonato, a sala de um amigo). Antes isso só acontecia quando alguém saía.
  for (const id of [room.userMap.p1, room.userMap.p2]) {
    if (userToRoom.get(id) === room.code) userToRoom.delete(id);
  }

  // Cleanup after delay
  setTimeout(() => {
    rooms.delete(room.code);
  }, 30000);
  return true;
}

/** Mensagem de bloqueio do jogador (ou null se pode jogar). Falha de banco recusa com aviso genérico. */
async function onlineBlockError(userId: number): Promise<string | null> {
  try {
    const block = await getActiveBlock(await db(), userId);
    return block ? blockMessage(block) : null;
  } catch (error) {
    console.error("[OnlineBlock] falha ao consultar o bloqueio:", error);
    return "Não foi possível verificar o seu acesso agora. Tente de novo em instantes.";
  }
}

/** Aviso na hora, para quem está conectado, de que o bloqueio automático de 48 h foi aplicado. */
export function notifyAutoBlock(io: Server, blocked: Array<{ userId: number; blockedUntil: Date }>) {
  for (const { userId, blockedUntil } of blocked) {
    const message = `Duas partidas seguidas de 18-0 contra o mesmo adversário: você ficará bloqueado de jogar online por 48 horas, ${formatBlockEnd(blockedUntil)}.`;
    for (const [socketId, user] of Array.from(socketToUser.entries())) {
      if (user.userId === userId) io.to(socketId).emit("online_blocked", { message, blockedUntil: blockedUntil.toISOString() });
    }
  }
}

/**
 * Cumpre a obrigação do resultado gravada com o snapshot final (partida em
 * `onlineMatches`, sala encerrada, chave do torneio). Repetível e seguro entre
 * instâncias: cada passo trava a linha da partida e anota o que fez na mesma transação.
 * Lança se o banco falhar. Chave inconsistente: nada é gravado, a obrigação continua
 * pendente (a varredura tenta de novo, com espera crescente) e nenhum sucesso é avisado.
 */
async function recordOnlineResult(io: Server, room: RoomData) {
  const outcome = await settleOnlineResult(await db(), room.code, tournamentBracketApplier(io));
  if (outcome.status === "inconsistent") {
    console.error(`[OnlineResult] sala ${room.code}: chave inconsistente, resultado segue pendente: ${outcome.reason}`);
  }
  if (outcome.status === "done" && outcome.blocked?.length) notifyAutoBlock(io, outcome.blocked);
}

// ── Helper: get player role ──
function getPlayerRole(room: RoomData, socketId: string): Player | null {
  if (room.playerMap.p1 === socketId) return "p1";
  if (room.playerMap.p2 === socketId) return "p2";
  return null;
}

// ── Online Tournament: start bracket ──
export async function startOnlineTournament(io: Server, tournamentId: number, requesterId: number): Promise<{ error?: string }> {
  const d3 = await db();
  let refused: string | null = null;
  let bracket: OnlineTournamentMatch[] = [];
  // Mesma trava do sorteio automático, da inscrição e do cancelamento: ou este início vence
  // (e os outros veem "active"), ou perde e não grava nada.
  await d3.transaction(async tx => {
    const [tournament] = await tx.select().from(onlineTournaments)
      .where(eq(onlineTournaments.id, tournamentId)).for("update");
    if (!tournament) { refused = "Torneio não encontrado"; return; }
    if (tournament.creatorId !== requesterId) { refused = "Somente o organizador pode iniciar a chave"; return; }
    if (tournament.status !== "registering") { refused = "Torneio já foi iniciado"; return; }
    const players = await tx.select().from(onlineTournamentPlayers)
      .where(eq(onlineTournamentPlayers.tournamentId, tournamentId));
    if (players.length !== tournament.maxPlayers) {
      refused = `Aguardando ${tournament.maxPlayers - players.length} inscrição(ões) para completar a chave`; return;
    }
    bracket = buildOneVsOneOpeningRound(players.map((player) => ({
      userId: player.userId,
      userName: player.userName,
    })));
    const drawnOrder = bracket.flatMap((match) => [match.p1UserId, match.p2UserId].filter((id): id is number => id !== null));
    for (let index = 0; index < drawnOrder.length; index += 1) {
      await tx.update(onlineTournamentPlayers)
        .set({ seed: index + 1 })
        .where(and(eq(onlineTournamentPlayers.tournamentId, tournamentId), eq(onlineTournamentPlayers.userId, drawnOrder[index])));
    }
    await prepareTournamentRound(tx, tournamentId, bracket, TOURNAMENT_BEST_OF);
    await tx.update(onlineTournaments)
      .set({
        status: "active",
        bracketData: JSON.stringify({ format: "1v1", bestOf: TOURNAMENT_BEST_OF, autoStart: readAutoStart(tournament.bracketData), drawCompletedAt: new Date().toISOString(), rounds: [bracket], currentRound: 0 }),
      })
      .where(eq(onlineTournaments.id, tournamentId));
  });
  if (refused) return { error: refused };

  const regTimer = tournamentRegisterTimers.get(tournamentId);
  if (regTimer) { clearTimeout(regTimer); tournamentRegisterTimers.delete(tournamentId); }

  io.to(`tournament_${tournamentId}`).emit("tournament_started", {
    tournamentId,
    bracket,
    round: 0,
  });

  // Create rooms for first round matches
  for (const match of bracket) {
    notifyTournamentMatchReady(io, tournamentId, match);
  }
  return {};
}

/** Creates the private 1×1 room that belongs to each playable bracket match. */
async function prepareTournamentRound(
  database: Pick<Awaited<ReturnType<typeof db>>, "insert">,
  tournamentId: number,
  matches: OnlineTournamentMatch[],
  /** Formato do torneio, congelado no sorteio (`bracketData.bestOf`); ausente em chaves antigas = partida única. */
  bestOf: number,
) {
  for (const match of matches) {
    if (match.p2UserId === null || match.roomCode) continue;
    // Melhor de N: o formato é do torneio, não da versão do servidor. A primeira sala marca o confronto; as seguintes mantêm.
    if (match.bestOf === undefined && bestOf > 1) { match.bestOf = bestOf; match.games = []; }
    const roomCode = genCode();
    await database.insert(onlineRooms).values({
      code: roomCode,
      hostId: match.p1UserId,
      hostName: match.p1Name,
      guestId: null,
      guestName: null,
      mode: "1v1",
      stakeTier: "amistoso",
      region: "BR",
      isPrivate: true,
      privateInviteeId: match.p2UserId,
      status: "waiting",
      tournamentId,
    });
    match.roomCode = roomCode;
  }
}

/**
 * O que esta instância já repassou a cada conexão: socket → campeonato → avisos (P2-17-15).
 * A entrega é por conexão, não por jogador: uma página recarregada, um segundo aparelho ou
 * um socket que caiu e voltou é uma conexão nova e recebe o estado completo do campeonato
 * (início, chave, confronto aberto e, se acabou há pouco, o campeão).
 */
const tournamentRelaySeen = new Map<string, Map<number, RelaySeen>>();
let tournamentRelayRunning = false;
let tournamentRelayAgain = false;

/** Repasse logo depois de uma autenticação, sem esperar a próxima volta do intervalo. */
function scheduleTournamentRelay(io: Server) {
  if (tournamentRelayRunning) { tournamentRelayAgain = true; return; }
  void relayTournamentNotices(io).catch(error => console.error('[Tournament] Repasse de avisos falhou:', error));
}

/**
 * Repasse dos avisos do campeonato entre instâncias (ver tournamentRelay.ts): para cada
 * conexão autenticada nesta instância cujo jogador está num campeonato em andamento (ou
 * que acabou há pouco), manda o que essa conexão ainda não recebeu, lido do banco.
 */
async function relayTournamentNotices(io: Server) {
  if (tournamentRelayRunning) { tournamentRelayAgain = true; return; }
  tournamentRelayRunning = true;
  try {
    do {
      tournamentRelayAgain = false;
      await relayTournamentNoticesOnce(io);
    } while (tournamentRelayAgain);
  } finally {
    tournamentRelayRunning = false;
  }
}

async function relayTournamentNoticesOnce(io: Server) {
  const socketsByUser = new Map<number, string[]>();
  socketToUser.forEach((user, socketId) => {
    const list = socketsByUser.get(user.userId) ?? [];
    list.push(socketId);
    socketsByUser.set(user.userId, list);
  });
  // Conexões que saíram (ou perderam a sessão) deixam de ser acompanhadas.
  tournamentRelaySeen.forEach((_seen, socketId) => { if (!socketToUser.has(socketId)) tournamentRelaySeen.delete(socketId); });
  if (socketsByUser.size === 0) return;
  const database = await getDb();
  if (!database) return;
  const rows = await database.select({
    id: onlineTournaments.id,
    status: onlineTournaments.status,
    bracketData: onlineTournaments.bracketData,
    completedAt: onlineTournaments.completedAt,
    championCertificateUrl: onlineTournaments.championCertificateUrl,
    userId: onlineTournamentPlayers.userId,
  }).from(onlineTournamentPlayers)
    .innerJoin(onlineTournaments, eq(onlineTournaments.id, onlineTournamentPlayers.tournamentId))
    .where(and(
      inArray(onlineTournamentPlayers.userId, Array.from(socketsByUser.keys())),
      or(
        eq(onlineTournaments.status, "active"),
        and(eq(onlineTournaments.status, "completed"), gte(onlineTournaments.completedAt, new Date(Date.now() - TOURNAMENT_RELAY_COMPLETED_WINDOW_MS))),
      ),
    ));
  const now = Date.now();
  for (const row of rows) {
    for (const socketId of socketsByUser.get(row.userId) ?? []) {
      // Ainda é a mesma conexão do mesmo jogador? (o socket pode ter saído durante a consulta)
      if (socketToUser.get(socketId)?.userId !== row.userId) continue;
      const perSocket = tournamentRelaySeen.get(socketId) ?? new Map<number, RelaySeen>();
      const { events, seen } = planTournamentRelay(row, row.userId, perSocket.get(row.id) ?? emptyRelaySeen(), now);
      perSocket.set(row.id, seen);
      tournamentRelaySeen.set(socketId, perSocket);
      for (const { event, payload } of events) io.to(socketId).emit(event, payload);
    }
  }
}

/** Delivers a private match code only to the two players assigned to it. */
function notifyTournamentMatchReady(io: Server, tournamentId: number, match: OnlineTournamentMatch) {
  if (!match.roomCode || match.p2UserId === null) return;
  socketToUser.forEach((connectedUser, socketId) => {
    if (connectedUser.userId !== match.p1UserId && connectedUser.userId !== match.p2UserId) return;
    io.to(socketId).emit("tournament_match_ready", {
      tournamentId,
      roomCode: match.roomCode,
      opponentName: connectedUser.userId === match.p1UserId ? match.p2Name : match.p1Name,
      role: connectedUser.userId === match.p1UserId ? "host" : "guest",
      round: match.round,
      matchIndex: match.matchIndex,
    });
  });
}

// ── Online Tournament: advance bracket after a match ──
/**
 * Aplica o resultado de uma partida à chave do torneio, dentro da transação de quem
 * cumpre a obrigação do resultado (que já trava a linha da partida). Trava a linha do
 * torneio com FOR UPDATE. Distingue três casos:
 * - aplicado agora: grava a chave (e a rodada seguinte, ou o campeão);
 * - já aplicado com o mesmo vencedor: não grava nada;
 * - inconsistente (torneio ausente, chave ilegível, sala fora da chave, jogadores que
 *   não conferem, outro vencedor já gravado, rodada errada): não grava nada e devolve o
 *   motivo; quem chama não conclui a obrigação nem avisa sucesso.
 * Os avisos e o certificado (opcional, como antes) ficam para depois do commit.
 */

/**
 * Vitória por ausência (W.O.) de um confronto da rodada atual cuja partida não começou.
 * Serve ao organizador (manual) e à varredura (automática). Num só commit: a sala é
 * encerrada (só se ainda não há partida), o vencedor entra na chave e a rodada seguinte
 * é preparada, pelo mesmo caminho do resultado normal.
 */
export async function applyTournamentWalkover(
  io: Server,
  tournamentId: number,
  winnerId: number,
  /**
   * `expectedRoomCode`: a sala que quem decidiu viu (a varredura, ou o organizador na tela). O W.O. só vale sobre
   * ela: se o jogador já está em outra sala (rodada seguinte), nada é alterado.
   * `minAgeMs`/`now`: W.O. automático; a idade da sala é conferida de novo dentro da transação, com a sala travada.
   */
  options: { expectedRoomCode: string; minAgeMs?: number; now?: number },
): Promise<{ winnerId: number; roomCode: string } | { error: string }> {
  // A sala é obrigatória (manual e automático): sem ela o W.O. seguiria o jogador até o confronto seguinte.
  if (typeof options?.expectedRoomCode !== "string" || !options.expectedRoomCode) return { error: "Informe a sala do confronto." };
  const d = await db();
  const [tournament] = await d.select().from(onlineTournaments).where(eq(onlineTournaments.id, tournamentId));
  if (!tournament) return { error: "Torneio não encontrado" };
  if (tournament.status !== "active") return { error: "O torneio não está em andamento" };
  let bracket: { rounds?: OnlineTournamentMatch[][]; currentRound?: number } | null = null;
  try { bracket = JSON.parse(tournament.bracketData ?? "null"); } catch { bracket = null; }
  const round = bracket?.rounds?.[bracket.currentRound ?? -1];
  const match = round?.find(m => m.p2UserId !== null && !m.winnerId && (m.p1UserId === winnerId || m.p2UserId === winnerId));
  if (!match || !match.roomCode) return { error: "Esse jogador não tem confronto em aberto nesta rodada" };
  if (match.roomCode !== options.expectedRoomCode) {
    return { error: "O confronto já mudou de sala ou de rodada; o W.O. foi descartado." };
  }
  const winnerIsP1 = match.p1UserId === winnerId;
  const loserId = winnerIsP1 ? match.p2UserId! : match.p1UserId;
  const winnerName = (winnerIsP1 ? match.p1Name : match.p2Name) ?? "";
  const roomCode = match.roomCode;
  const obligation = newOnlineResultObligation({
    kind: "1v1", winner: winnerIsP1 ? "p1" : "p2", isWalkover: true, startTime: Date.now(),
    mode: "1v1", tournamentId: tournament.id, score: { p1: 0, p2: 0 },
  });
  const applier = tournamentBracketApplier(io);
  let after: (() => Promise<void> | void) | undefined;
  let refused: string | null = null;
  await d.transaction(async tx => {
    // Partida que já existe (mesmo terminada, com resultado ainda por gravar) não perde para um W.O.
    const [game] = await tx.select({ id: activeOnlineGames.id }).from(activeOnlineGames)
      .where(eq(activeOnlineGames.roomCode, roomCode)).limit(1);
    if (game) { refused = "A partida desse confronto já começou ou terminou."; return; }
    // A sala observada é travada: nada muda nela enquanto conferimos a idade e a encerramos.
    const [observed] = await tx.select({ status: onlineRooms.status, createdAt: onlineRooms.createdAt })
      .from(onlineRooms).where(eq(onlineRooms.code, roomCode)).limit(1).for("update");
    if (!observed) { refused = "A sala desse confronto não existe mais."; return; }
    if (options.minAgeMs !== undefined
      && (options.now ?? Date.now()) - new Date(observed.createdAt).getTime() < options.minAgeMs) {
      refused = "A sala desse confronto ainda está dentro do prazo."; return;
    }
    // A sala só é encerrada se ninguém começou a partida: a condição e o UPDATE são um só passo.
    const closed = await tx.update(onlineRooms).set({ status: "abandoned" })
      .where(and(eq(onlineRooms.code, roomCode), sql`${onlineRooms.status} IN ('waiting', 'abandoned')`));
    if (closed[0].affectedRows < 1) { refused = "A partida desse confronto já começou ou terminou."; return; }
    const outcome = await applier(tx, { tournamentId: tournament.id, roomCode, winnerId, winnerName, loserId, obligation, seriesWalkover: true });
    if (outcome.kind !== "applied") {
      refused = outcome.kind === "inconsistent" ? `Não foi possível aplicar: ${outcome.reason}` : "Esse confronto já tem vencedor.";
      throw new Error(refused);
    }
    after = outcome.after;
  }).catch(error => { if (!refused) throw error; });
  if (refused) return { error: refused };
  // Sala em memória (anfitrião esperando): fecha e avisa.
  const live = rooms.get(roomCode);
  if (live && !live.state) {
    if (live.waitingTimer) { clearTimeout(live.waitingTimer); live.waitingTimer = null; }
    io.to(live.hostSocket).emit("room_timeout", { code: roomCode });
    rooms.delete(roomCode);
    socketToRoom.delete(live.hostSocket);
    if (userToRoom.get(live.hostUserId) === roomCode) userToRoom.delete(live.hostUserId);
  }
  await after?.();
  return { winnerId, roomCode };
}

/** Marca, no `bracketData` de um torneio ainda em inscrição, que o sorteio é automático no horário marcado. */
const AUTO_START_MARK = JSON.stringify({ autoStart: true });

/**
 * Inscrição: trava o torneio (a mesma trava do sorteio, do cancelamento e da edição), confere status e
 * prazo dentro da transação e só então insere. Quem recebe sucesso está na chave que o sorteio vai ler.
 */
export async function registerTournamentPlayer(
  tournamentId: number,
  user: { userId: number; userName: string },
): Promise<{ error: string } | { count: number; maxPlayers: number; creatorId: number }> {
  const d = await db();
  let refused: string | null = null;
  let joined: { count: number; maxPlayers: number; creatorId: number } | null = null;
  await d.transaction(async tx => {
    const [tournament] = await tx.select().from(onlineTournaments)
      .where(eq(onlineTournaments.id, tournamentId)).for("update");
    if (!tournament) { refused = "Torneio não encontrado"; return; }
    if (tournament.status !== "registering") { refused = "Torneio já iniciado"; return; }
    if (readAutoStart(tournament.bracketData) && tournament.scheduledStartAt && tournament.scheduledStartAt.getTime() <= Date.now()) {
      refused = "Inscrições encerradas: o sorteio é no horário marcado"; return;
    }
    const players = await tx.select().from(onlineTournamentPlayers)
      .where(eq(onlineTournamentPlayers.tournamentId, tournamentId));
    if (players.length >= tournament.maxPlayers) { refused = "Torneio lotado"; return; }
    if (players.some(p => p.userId === user.userId)) { refused = "Já inscrito"; return; }
    await tx.insert(onlineTournamentPlayers).values({
      tournamentId,
      userId: user.userId,
      userName: user.userName,
      seed: players.length + 1,
    });
    joined = { count: players.length + 1, maxPlayers: tournament.maxPlayers, creatorId: tournament.creatorId };
  });
  if (refused || !joined) return { error: refused ?? "Torneio não encontrado" };
  return joined;
}
function readAutoStart(raw: string | null | undefined): boolean {
  if (!raw) return false;
  try { return (JSON.parse(raw) as { autoStart?: unknown })?.autoStart === true; } catch { return false; }
}

/**
 * Sorteio automático: no horário marcado, o servidor monta a chave com quem se inscreveu
 * (folgas só na primeira rodada), abre as salas e anuncia. Tudo numa transação que trava o
 * torneio; se já não está em inscrição (início manual, cancelamento, outra instância), não faz nada.
 */
export async function startScheduledTournament(io: Server, tournamentId: number): Promise<"started" | "cancelled" | "skipped"> {
  const d = await db();
  let result = "skipped" as "started" | "cancelled" | "skipped";
  let bracket: OnlineTournamentMatch[] = [];
  await d.transaction(async tx => {
    const [tournament] = await tx.select().from(onlineTournaments).where(eq(onlineTournaments.id, tournamentId)).for("update");
    if (!tournament || tournament.status !== "registering" || !readAutoStart(tournament.bracketData)) return;
    if (!tournament.scheduledStartAt || tournament.scheduledStartAt.getTime() > Date.now()) return;
    const players = await tx.select().from(onlineTournamentPlayers).where(eq(onlineTournamentPlayers.tournamentId, tournamentId));
    if (players.length < 2) {
      await tx.update(onlineTournaments).set({ status: "cancelled" }).where(eq(onlineTournaments.id, tournamentId));
      result = "cancelled";
      return;
    }
    bracket = buildAutoOpeningRound(players.map(player => ({ userId: player.userId, userName: player.userName })));
    const drawnOrder = bracket.flatMap(match => [match.p1UserId, match.p2UserId].filter((id): id is number => id !== null));
    for (let index = 0; index < drawnOrder.length; index += 1) {
      await tx.update(onlineTournamentPlayers).set({ seed: index + 1 })
        .where(and(eq(onlineTournamentPlayers.tournamentId, tournamentId), eq(onlineTournamentPlayers.userId, drawnOrder[index])));
    }
    await prepareTournamentRound(tx, tournamentId, bracket, TOURNAMENT_BEST_OF);
    await tx.update(onlineTournaments).set({
      status: "active",
      totalRounds: roundCountForCapacity(Math.max(2, players.length)),
      bracketData: JSON.stringify({ format: "1v1", bestOf: TOURNAMENT_BEST_OF, autoStart: true, drawCompletedAt: new Date().toISOString(), rounds: [bracket], currentRound: 0 }),
    }).where(eq(onlineTournaments.id, tournamentId));
    result = "started";
  });
  const timer = tournamentRegisterTimers.get(tournamentId);
  if (timer) { clearTimeout(timer); tournamentRegisterTimers.delete(tournamentId); }
  if (result === "cancelled") {
    io.to(`tournament_${tournamentId}`).emit("tournament_cancelled", { tournamentId, reason: "Menos de 2 inscritos no horário do sorteio" });
  } else if (result === "started") {
    io.to(`tournament_${tournamentId}`).emit("tournament_started", { tournamentId, bracket, round: 0 });
    for (const match of bracket) notifyTournamentMatchReady(io, tournamentId, match);
  }
  return result;
}

/**
 * Recuperação após reinício e rede de segurança do temporizador: cancela os torneios em inscrição cujo prazo
 * persistido ((horário ou criação) + 30 min) já venceu. Quem decide é o UPDATE atômico de cancelExpiredRegistration,
 * então rodar junto com o temporizador (ou em duas instâncias) é seguro. Falha em um torneio não impede os demais.
 */
export async function sweepExpiredRegistrations(
  io: Server,
  nowMs = Date.now(),
  /** Só para teste: roda depois de a varredura listar os vencidos (recebe os ids) e antes de cancelar o primeiro. */
  hooks: { afterSelect?: (selectedIds: number[]) => Promise<void> } = {},
): Promise<number> {
  const d = await db();
  const cutoff = new Date(nowMs - TOURNAMENT_REGISTER_TIMEOUT_MS);
  const due = await d.select({ id: onlineTournaments.id }).from(onlineTournaments)
    .where(and(
      eq(onlineTournaments.status, "registering"),
      sql`COALESCE(${onlineTournaments.scheduledStartAt}, ${onlineTournaments.createdAt}) <= ${cutoff}`,
    ));
  let cancelled = 0;
  await hooks.afterSelect?.(due.map(r => r.id));
  for (const row of due) {
    try {
      if ((await cancelExpiredRegistration(io, row.id, nowMs)) === "cancelled") cancelled++;
    } catch (error) {
      console.error(`[Tournament] Cancelamento por prazo ${row.id} falhou:`, error);
    }
  }
  return cancelled;
}

/** Procura torneios com sorteio automático vencido e os inicia. */
export async function sweepScheduledTournaments(io: Server, now = new Date()) {
  const d = await db();
  const due = await d.select({ id: onlineTournaments.id, bracketData: onlineTournaments.bracketData }).from(onlineTournaments)
    .where(and(eq(onlineTournaments.status, "registering"), isNotNull(onlineTournaments.scheduledStartAt), lte(onlineTournaments.scheduledStartAt, now)));
  for (const row of due) {
    if (!readAutoStart(row.bracketData)) continue;
    try { await startScheduledTournament(io, row.id); }
    catch (error) { console.error(`[Tournament] Sorteio automático ${row.id} falhou:`, error); }
  }
}

/** Quanto o confronto espera por alguém antes do W.O. automático. */
export const TOURNAMENT_WALKOVER_AFTER_MS = 10 * 60 * 1000;

/**
 * Varredura do W.O. automático: confronto da rodada atual, sem vencedor, cuja sala não virou
 * partida e tem mais de 10 minutos. Avança o primeiro sorteado do confronto (o anfitrião da sala).
 */
export async function sweepTournamentWalkovers(
  io: Server,
  now = Date.now(),
  /** Só para teste: roda depois de a varredura escolher o confronto e antes de ela decidir o W.O. */
  hooks: { afterObserve?: (observed: { tournamentId: number; roomCode: string; winnerId: number }) => Promise<void> } = {},
) {
  const d = await db();
  const active = await d.select().from(onlineTournaments).where(eq(onlineTournaments.status, "active"));
  for (const tournament of active) {
    let bracket: { rounds?: OnlineTournamentMatch[][]; currentRound?: number } | null = null;
    try { bracket = JSON.parse(tournament.bracketData ?? "null"); } catch { continue; }
    const round = bracket?.rounds?.[bracket.currentRound ?? -1] ?? [];
    for (const match of round) {
      if (match.p2UserId === null || match.winnerId || !match.roomCode) continue;
      const [room] = await d.select({ status: onlineRooms.status, createdAt: onlineRooms.createdAt })
        .from(onlineRooms).where(eq(onlineRooms.code, match.roomCode)).limit(1);
      if (!room || room.status === "playing" || room.status === "finished") continue;
      if (now - new Date(room.createdAt).getTime() < TOURNAMENT_WALKOVER_AFTER_MS) continue;
      // O anfitrião da sala é sempre o primeiro sorteado. Quem chega como convidado já começa a
      // partida (e então a sala está "playing"), por isso uma sala que nunca virou partida só pode
      // ter, no máximo, o anfitrião esperando: ele avança, e se ninguém veio, o primeiro sorteado também.
      const winnerId = match.p1UserId;
      await hooks.afterObserve?.({ tournamentId: tournament.id, roomCode: match.roomCode, winnerId });
      const outcome = await applyTournamentWalkover(io, tournament.id, winnerId, {
        expectedRoomCode: match.roomCode, minAgeMs: TOURNAMENT_WALKOVER_AFTER_MS, now,
      });
      if ("error" in outcome) console.log(`[Tournament] W.O. automático ${tournament.id}/${match.roomCode} não aplicado: ${outcome.error}`);
      else console.log(`[Tournament] W.O. automático ${tournament.id}/${match.roomCode}: venceu ${winnerId}`);
    }
  }
}

function tournamentBracketApplier(io: Server): BracketApplier {
  return async (tx: ResultTx, input) => {
    const { tournamentId, roomCode, winnerId, winnerName, loserId, obligation } = input;
    const [tournament] = await tx.select().from(onlineTournaments)
      .where(eq(onlineTournaments.id, tournamentId))
      .for("update");
    if (!tournament) return { kind: "inconsistent", reason: `torneio ${tournamentId} não existe` };
    const outcome = applyTournamentResult(tournament.bracketData, roomCode, winnerId, winnerName, loserId, { walkover: input.seriesWalkover === true });
    if (outcome.kind === "series_continues") {
      // Melhor de N: a partida terminou, a série não. Cria a sala da próxima partida (mesmo anfitrião, mesmo
      // convidado) na mesma transação, grava a chave e avisa os dois jogadores depois do commit.
      await prepareTournamentRound(tx, tournamentId, [outcome.match], outcome.match.bestOf ?? 1);
      const seriesJson = await redactRemovedPlayersInBracket(tx, JSON.stringify(outcome.bracket));
      const seriesSaved = JSON.parse(seriesJson);
      await tx.update(onlineTournaments).set({ bracketData: seriesJson }).where(eq(onlineTournaments.id, tournamentId));
      const nextMatch = (seriesSaved.rounds?.[outcome.roundIndex] ?? []).find((m: OnlineTournamentMatch) => m.roomCode === outcome.match.roomCode) ?? outcome.match;
      return {
        kind: "applied",
        after: () => {
          io.to(`tournament_${tournamentId}`).emit("tournament_bracket_updated", { tournamentId, bracketData: seriesSaved });
          io.to(`tournament_${tournamentId}`).emit("tournament_match_result", {
            tournamentId,
            winnerId,
            winnerName,
            scoreP1: obligation.scoreP1,
            scoreP2: obligation.scoreP2,
            roomCode,
            seriesContinues: true,
            seriesScore: outcome.score,
            nextRoomCode: nextMatch.roomCode ?? null,
            round: nextMatch.round,
            matchIndex: nextMatch.matchIndex,
          });
          notifyTournamentMatchReady(io, tournamentId, nextMatch);
        },
      };
    }
    if (outcome.kind !== "applied") return outcome;

    const bracketData = outcome.bracket;
    const notices: Array<() => void> = [];
    // Chave como foi gravada (sem o nome de contas que saíram): é ela que vai nos avisos e no campeão.
    let savedBracket: any = bracketData;
    const nameOf = (userId: number | null | undefined, fallback: string | null | undefined) => {
      for (const round of (savedBracket?.rounds ?? []) as any[][]) {
        for (const m of round) {
          if (m.p1UserId === userId && m.p1Name) return m.p1Name;
          if (m.p2UserId === userId && m.p2Name) return m.p2Name;
        }
      }
      return fallback ?? null;
    };
    const saveBracket = async (): Promise<string> => {
      const json = await redactRemovedPlayersInBracket(tx, JSON.stringify(bracketData));
      savedBracket = JSON.parse(json);
      return json;
    };
    let champion: { userId: number; userName: string; tournamentName: string; bracketData: unknown } | null = null;
    const closed = outcome.roundClosed;
    if (closed) {
      for (const match of closed.byes) {
        // Folga: p1 avança automaticamente.
        notices.push(() => io.to(`tournament_${tournamentId}`).emit("tournament_match_result", {
          tournamentId,
          winnerId: match.p1UserId,
          winnerName: nameOf(match.p1UserId, match.p1Name),
          reason: "bye",
          scoreP1: 3,
          scoreP2: 0,
          roomCode: null,
        }));
      }
    }
    if (closed && closed.winners.length === 1) {
      // Fim do torneio. O certificado é gerado depois da gravação.
      await tx.update(onlineTournaments)
        .set({ status: "completed", bracketData: await saveBracket(), completedAt: new Date() })
        .where(eq(onlineTournaments.id, tournamentId));
      champion = { ...closed.winners[0], userName: nameOf(closed.winners[0].userId, closed.winners[0].userName) ?? closed.winners[0].userName, tournamentName: tournament.name, bracketData: savedBracket };
    } else if (closed) {
      // Próxima rodada: espaços vazios são null, nunca 0.
      const nextRoundIndex = outcome.roundIndex + 1;
      const nextRound: OnlineTournamentMatch[] = [];
      for (let i = 0; i < closed.winners.length; i += 2) {
        nextRound.push({
          round: nextRoundIndex,
          matchIndex: Math.floor(i / 2),
          p1UserId: closed.winners[i].userId,
          p2UserId: closed.winners[i + 1]?.userId ?? null,
          p1Name: closed.winners[i].userName,
          p2Name: closed.winners[i + 1]?.userName ?? null,
        });
      }
      bracketData.rounds.push(nextRound);
      bracketData.currentRound = nextRoundIndex;
      await prepareTournamentRound(tx, tournamentId, nextRound, (bracketData as { bestOf?: number }).bestOf ?? 1);
      await tx.update(onlineTournaments)
        .set({ bracketData: await saveBracket(), currentRound: nextRoundIndex })
        .where(eq(onlineTournaments.id, tournamentId));
      notices.push(() => {
        io.to(`tournament_${tournamentId}`).emit("tournament_round_advanced", { tournamentId, round: nextRoundIndex, matches: savedBracket.rounds[nextRoundIndex] ?? nextRound });
        (savedBracket.rounds[nextRoundIndex] ?? nextRound).forEach((match: any) => notifyTournamentMatchReady(io, tournamentId, match));
      });
    } else {
      await tx.update(onlineTournaments)
        .set({ bracketData: await saveBracket() })
        .where(eq(onlineTournaments.id, tournamentId));
    }
    // A chave inteira vai no aviso, para o cliente não precisar buscar de novo.
    notices.push(() => io.to(`tournament_${tournamentId}`).emit("tournament_bracket_updated", { tournamentId, bracketData: savedBracket }));
    notices.push(() => io.to(`tournament_${tournamentId}`).emit("tournament_match_result", {
      tournamentId,
      winnerId,
      winnerName: nameOf(winnerId, winnerName),
      scoreP1: obligation.scoreP1,
      scoreP2: obligation.scoreP2,
      roomCode,
    }));
    return {
      kind: "applied",
      after: async () => {
        for (const notice of notices) notice();
        if (champion) await announceTournamentChampion(io, tournamentId, champion);
      },
    };
  };
}

/** Fim do torneio, já gravado: certificado (se der) e avisos. */
async function announceTournamentChampion(
  io: Server,
  tournamentId: number,
  champion: { userId: number; userName: string; tournamentName: string; bracketData: unknown },
) {
  let certificate: { key: string; url: string } | null = null;
  try {
    certificate = await createChampionCertificate({
      tournamentId,
      tournamentName: champion.tournamentName,
      championName: champion.userName,
      completedAt: new Date(),
    });
    await (await db()).update(onlineTournaments)
      .set({ championCertificateKey: certificate.key, championCertificateUrl: certificate.url })
      .where(eq(onlineTournaments.id, tournamentId));
  } catch (certificateError) {
    // Como antes, o certificado é opcional: o campeão e a chave já estão gravados.
    console.error(`[Tournament] Certificate generation failed for ${tournamentId}:`, certificateError);
    certificate = null;
  }

  io.to(`tournament_${tournamentId}`).emit("tournament_completed", {
    tournamentId,
    championId: champion.userId,
    championName: champion.userName,
    certificateReady: Boolean(certificate),
  });
  if (certificate) {
    socketToUser.forEach((connectedUser, socketId) => {
      if (connectedUser.userId === champion.userId) {
        io.to(socketId).emit("tournament_certificate_ready", {
          tournamentId,
          tournamentName: champion.tournamentName,
          certificateUrl: certificate!.url,
        });
      }
    });
  }
  // Carry full bracket in payload so clients do not need an extra fetch
  io.to(`tournament_${tournamentId}`).emit("tournament_bracket_updated", {
    tournamentId,
    bracketData: champion.bracketData,
  });
}
