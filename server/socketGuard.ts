import type { Socket } from "socket.io";
import { GameRuleError } from "../shared/gameEngine";

/**
 * Erro de dados enviados pelo jogador. A mensagem vai para a tela; os demais erros
 * são internos e o jogador vê só uma mensagem genérica.
 */
export class SocketRequestError extends Error {
  constructor(message: string, readonly code = "invalid_request") {
    super(message);
    this.name = "SocketRequestError";
  }
}

/**
 * Para usar no `catch` dos handlers: a recusa por regra do jogo segue para o jogador
 * com o código `game_rule`; qualquer outro erro segue como interno, e o guard responde
 * com a mensagem genérica.
 */
export function asSocketError(error: unknown): unknown {
  return error instanceof GameRuleError ? new SocketRequestError(error.message, "game_rule") : error;
}

export type SocketErrorPayload = { event: string; code: string; message: string };

type Validator = (data: Record<string, unknown>) => string | null;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (field: string, message: string): Validator => data => typeof data[field] === "string" && (data[field] as string).trim() !== "" ? null : message;
const integer = (field: string, message: string): Validator => data => Number.isSafeInteger(data[field]) && (data[field] as number) > 0 ? null : message;
const optionalText = (field: string): Validator => data => data[field] === undefined || data[field] === null || typeof data[field] === "string" ? null : `Campo ${field} inválido`;
const phrase: Validator = data => Number.isInteger(data.phraseId) && (data.phraseId as number) >= 0 && (data.phraseId as number) <= 4 ? null : "Frase inválida";
const chatText: Validator = data => typeof data.msg === "string" && data.msg.trim() !== "" ? null : "Escreva uma mensagem de até 160 caracteres.";
const optionalCursor: Validator = data => data.after === undefined || data.after === null || (Number.isSafeInteger(data.after) && (data.after as number) >= 0) ? null : "Campo after inválido";
const all = (...validators: Validator[]): Validator => data => {
  for (const validate of validators) {
    const error = validate(data);
    if (error) return error;
  }
  return null;
};

const ROOM_CODE = "Informe o código da sala";
const TOURNAMENT = "Torneio inválido";

/**
 * Formato do primeiro argumento de cada evento. `required` exige um objeto; `optional`
 * aceita nada, e então o handler recebe `{}`. Eventos fora da lista não são conferidos
 * aqui (por exemplo `cancel_room`, que aceita só o callback).
 */
const PAYLOADS: Record<string, { required: boolean; validate?: Validator }> = {
  auth: { required: true, validate: integer("userId", "Sessão inválida") },
  friendship_event: { required: true, validate: integer("targetUserId", "Jogador inválido") },
  create_in_person_table: { required: false, validate: optionalText("mode") },
  create_room: { required: false, validate: all(optionalText("mode"), optionalText("stakeTier"), optionalText("region")) },
  recover_waiting_room: { required: false, validate: optionalText("code") },
  join_room: { required: true, validate: all(text("code", ROOM_CODE), optionalText("inPersonToken")) },
  find_match: { required: false, validate: optionalText("mode") },
  team_play_card: { required: true, validate: text("cardId", "Carta inválida") },
  team_action: { required: true, validate: all(text("type", "Ação inválida"), optionalText("action"), optionalText("intent")) },
  play_card: { required: true, validate: text("cardId", "Carta inválida") },
  call_envido: { required: true, validate: all(text("action", "Ação inválida"), optionalText("intent")) },
  call_flor: { required: true, validate: text("action", "Ação inválida") },
  chat_msg: { required: true, validate: chatText },
  chat_history: { required: false, validate: optionalCursor },
  quick_chat: { required: true, validate: phrase },
  spectate: { required: true, validate: text("code", ROOM_CODE) },
  stop_spectate: { required: true, validate: text("code", ROOM_CODE) },
  list_rooms: { required: false },
  create_tournament: { required: true, validate: all(text("name", "Informe o nome do torneio"), integer("maxPlayers", "Número de jogadores inválido")) },
  join_tournament: { required: true, validate: integer("tournamentId", TOURNAMENT) },
  start_tournament: { required: true, validate: integer("tournamentId", TOURNAMENT) },
  update_tournament: { required: true, validate: integer("tournamentId", TOURNAMENT) },
  cancel_tournament: { required: true, validate: integer("tournamentId", TOURNAMENT) },
  duplicate_tournament: { required: true, validate: integer("tournamentId", TOURNAMENT) },
  get_tournament_certificate: { required: false },
  leave_tournament: { required: true, validate: integer("tournamentId", TOURNAMENT) },
};

/** Confere e normaliza os argumentos de um evento. Lança SocketRequestError quando são inválidos. */
export function normalizeSocketArgs(event: string, args: unknown[]): unknown[] {
  const rule = PAYLOADS[event];
  if (!rule) return args;
  // Um evento emitido só com o callback chega com a função no lugar dos dados.
  const normalized = typeof args[0] === "function" ? [undefined, ...args] : [...args];
  const data = normalized[0];
  if (data === undefined || data === null) {
    if (rule.required) throw new SocketRequestError(rule.validate?.({}) ?? "Requisição inválida");
    normalized[0] = {};
    return normalized;
  }
  if (!isObject(data)) throw new SocketRequestError("Requisição inválida");
  const error = rule.validate?.(data);
  if (error) throw new SocketRequestError(error);
  return normalized;
}

/** A recusa funcional que um handler manda pelo callback: `{ error: "...", code? }`. */
function refusalOf(value: unknown): { code: string; message: string } | null {
  if (!isObject(value) || typeof value.error !== "string" || value.error === "") return null;
  return { code: typeof value.code === "string" && value.code !== "" ? value.code : "rejected", message: value.error };
}

/**
 * Nenhum evento com dados inesperados derruba o processo, e o jogador sempre recebe
 * uma resposta: pelo callback, uma vez só, ou pelo evento `request_error` quando o
 * cliente não mandou callback. Isso vale para os erros lançados e também para as
 * recusas que o handler responde pelo callback (`cb?.({ error })`): sem callback do
 * cliente, o guard entrega ao handler um callback que transforma a recusa em
 * `request_error`. Nunca há duas respostas para a mesma chamada.
 */
/** Eventos que não passam pela checagem de sessão: o próprio login do socket e a saída. */
const SESSION_CHECK_EXEMPT = new Set(["auth", "disconnect", "disconnecting"]);

export type SessionCheckResult = boolean | "current" | "revoked" | "unverifiable";

export type GuardOptions = {
  /**
   * Confere, antes de cada evento, se a sessão que autenticou o socket ainda vale.
   * Os eventos do mesmo socket começam na ordem em que chegaram, mesmo quando a
   * checagem consulta o banco. `false` ou "revoked" recusa o evento com o código
   * `session_revoked`; "unverifiable" (banco sem resposta) recusa com
   * `session_unverifiable`. Um handler que já começou antes da revogação termina.
   */
  checkSession?: (event: string) => SessionCheckResult | Promise<SessionCheckResult>;
};

/**
 * P2-002: no máximo esta quantidade de eventos de um mesmo socket esperando a conferência da sessão. Um
 * cliente normal tem poucos eventos em voo; o excesso (banco lento e cliente disparando) é recusado na hora
 * com `too_many_pending`, sem acumular promessas na memória do servidor.
 */
export const MAX_PENDING_SESSION_CHECKS = 64;
export const TOO_MANY_PENDING_MESSAGE = "Muitas ações seguidas. Espere um instante e tente de novo.";

export const SESSION_REVOKED_MESSAGE = "Sua sessão foi encerrada. Entre de novo para continuar.";
export const SESSION_UNVERIFIABLE_MESSAGE = "Não foi possível conferir sua sessão agora. Tente de novo em instantes.";

let activeEvent: string | null = null;
/**
 * O evento cujo handler está rodando agora, só durante a parte síncrona da chamada (antes do
 * primeiro await). Serve de rótulo para o log e as métricas da fila da sala (P3-23-09).
 */
export function currentSocketEvent(): string | null {
  return activeEvent;
}

export function guardSocketHandlers(socket: Pick<Socket, "on" | "emit">, options: GuardOptions = {}) {
  const on = socket.on.bind(socket);
  let queue: Promise<unknown> = Promise.resolve();
  let pendingChecks = 0;
  socket.on = ((event: string, handler: (...args: any[]) => unknown) => on(event, (...rawArgs: any[]) => {
    const callback = typeof rawArgs.at(-1) === "function" ? rawArgs.at(-1) as (value: unknown) => void : null;
    let replied = false;
    const reply = (value: unknown) => {
      if (replied) return;
      replied = true;
      try { callback?.(value); } catch (error) { console.error(`[Socket] Callback de ${event} falhou:`, error); }
    };
    const fail = (error: unknown) => {
      const payload: SocketErrorPayload = error instanceof SocketRequestError
        ? { event, code: error.code, message: error.message }
        : { event, code: "internal_error", message: "Não foi possível concluir. Tente de novo." };
      if (payload.code === "internal_error") console.error(`[Socket] Erro interno no evento ${event}:`, error);
      else console.warn(`[Socket] Requisição inválida em ${event}: ${payload.message}`);
      if (replied) return;
      if (callback) reply({ error: payload.message, code: payload.code });
      else {
        replied = true;
        socket.emit("request_error", payload);
      }
    };
    const run = () => {
      try {
        const args = normalizeSocketArgs(event, rawArgs);
        if (callback) {
          args[args.length - 1] = reply;
          // Só o callback, num handler `(dados, cb)`: o callback vai para o lugar dele.
          while (args.length < handler.length) args.splice(args.length - 1, 0, undefined);
        } else if (args.length < handler.length) {
          // Sem callback do cliente: o handler recebe um no lugar do que ele espera. Uma
          // recusa (`{ error }`) vira `request_error`, com a mesma mensagem e o código
          // que o handler mandou; respostas de sucesso não precisam de aviso.
          while (args.length < handler.length - 1) args.push(undefined);
          args.push((value: unknown) => {
            if (replied) return;
            replied = true;
            const refusal = refusalOf(value);
            if (refusal) socket.emit("request_error", { event, ...refusal } satisfies SocketErrorPayload);
          });
        }
        const previousEvent = activeEvent;
        activeEvent = event;
        let result: unknown;
        try { result = handler(...args); } finally { activeEvent = previousEvent; }
        if (result && typeof (result as Promise<unknown>).catch === "function") (result as Promise<unknown>).catch(fail);
      } catch (error) {
        fail(error);
      }
    };
    const checkSession = options.checkSession;
    if (!checkSession || SESSION_CHECK_EXEMPT.has(event)) {
      run();
      return;
    }
    if (pendingChecks >= MAX_PENDING_SESSION_CHECKS) {
      fail(new SocketRequestError(TOO_MANY_PENDING_MESSAGE, "too_many_pending"));
      return;
    }
    pendingChecks += 1;
    queue = queue
      .then(() => checkSession(event))
      .then(status => {
        pendingChecks -= 1;
        if (status === true || status === "current") run();
        else if (status === "unverifiable") fail(new SocketRequestError(SESSION_UNVERIFIABLE_MESSAGE, "session_unverifiable"));
        else fail(new SocketRequestError(SESSION_REVOKED_MESSAGE, "session_revoked"));
      }, () => {
        pendingChecks -= 1;
        fail(new SocketRequestError(SESSION_UNVERIFIABLE_MESSAGE, "session_unverifiable"));
      });
  })) as Socket["on"];
}
