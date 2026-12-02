// "Partida patrocinada por…" no início da partida online.
//
// Com patrocinador valendo, o servidor escolhe quem aparece (rodízio ponderado
// por plano) e marca no estado da partida a hora de liberação: até ela, nenhuma
// jogada é aceita (cartas, Truco, Envido, Flor, correr), e o relógio de 30s da
// primeira vez só começa a correr a partir dela. A hora fica gravada no estado,
// então vale também depois de reconexão ou de outra instância assumir a sala.

import { listActiveSponsors } from "./db";
import { brToday, createWeightedRotation, publicSponsor, sponsorsRunningOn, type PublicSponsor } from "./sponsorRules";
import { SocketRequestError } from "./socketGuard";

export const SPONSOR_COUNTDOWN_MS = 5_000;
/** Mesmo prazo do cache do jogo: patrocinador desativado sai em até 30s. */
export const SPONSOR_CACHE_MS = 30_000;

/**
 * Estado de partida com a hora de liberação do patrocínio (ms desde 1970) e a peça
 * pública escolhida para ela (só os 6 campos do DTO: nunca dados internos). A peça
 * fica no estado para a reconexão mostrar o mesmo patrocinador, mesmo que o painel
 * mude ou o navegador não tenha a lista.
 */
export type Releasable = {
  turnStartedAt: number;
  sponsorReleaseAt?: number;
  sponsorId?: number;
  sponsorAd?: PublicSponsor;
  /**
   * Prazo ainda provisório: gravado na criação do snapshot e só fechado (e então
   * imutável) por settleRelease. Ninguém publica um estado com esta marca.
   */
  sponsorReleasePending?: true;
};

/** Segura a primeira vez até `releaseAt`: o relógio da vez começa a partir dela. */
export function holdUntil<T extends Releasable>(state: T, opening: { releaseAt: number; sponsor: PublicSponsor } | null): T {
  if (!opening) return state;
  return {
    ...state,
    sponsorReleaseAt: opening.releaseAt,
    sponsorId: opening.sponsor.id,
    sponsorAd: publicSponsor(opening.sponsor),
    turnStartedAt: Math.max(state.turnStartedAt, opening.releaseAt),
    sponsorReleasePending: true,
  };
}

/** O prazo deste estado ainda é provisório (início não fechado)? */
export function isReleasePending(state: Partial<Releasable> | null | undefined): boolean {
  return !!state && state.sponsorReleasePending === true;
}

/** Fecha o prazo: empurra a liberação se a gravação demorou e tira a marca de provisório. */
export function finalizeRelease<T extends Releasable>(state: T, now = Date.now()): T {
  const { sponsorReleasePending: _pending, ...rest } = restampAfterPersist(state, now);
  return rest as T;
}

/**
 * Depois de gravar a partida: se a gravação demorou e sobraria menos que a contagem
 * inteira, a liberação (e o começo da vez) passa para agora + contagem. Assim o banco
 * lento não come o tempo do anúncio. Só empurra para frente, nunca adianta.
 */
export function restampAfterPersist<T extends Releasable>(state: T, now = Date.now()): T {
  if (typeof state.sponsorReleaseAt !== "number") return state;
  const releaseAt = now + SPONSOR_COUNTDOWN_MS;
  if (state.sponsorReleaseAt >= releaseAt - RESTAMP_TOLERANCE_MS) return state;
  return { ...state, sponsorReleaseAt: releaseAt, turnStartedAt: Math.max(state.turnStartedAt, releaseAt) };
}

/** Diferença tolerada antes de empurrar a liberação (gravação rápida não mexe em nada). */
export const RESTAMP_TOLERANCE_MS = 150;

export type SnapshotStatus = "active" | "finished" | "abandoned";
export type ReleaseSnapshot<S> = { state: S; version: number; status: SnapshotStatus };

/** O que o fechamento do prazo precisa do banco (o socketServer liga no snapshot). */
export type ReleaseStore<S> = {
  /** Grava o estado se a versão no banco ainda for `expectedVersion` e a partida estiver ativa. */
  update: (code: string, expectedVersion: number, state: S) => Promise<boolean>;
  /** Snapshot que está no banco agora, com o status. */
  latest: (code: string) => Promise<ReleaseSnapshot<S> | null>;
};

/** Tentativas de fechar o prazo (a 2ª só depois de alguém ter mexido no snapshot). */
export const SETTLE_ATTEMPTS = 2;

/**
 * Fecha o prazo provisório de um snapshot antes de qualquer publicação. Quem lê um
 * snapshot com a marca (a instância que criou a partida ou outra que a recupera)
 * grava o prazo final com o controle de versão; quem perde a corrida relê o banco e
 * fica com o prazo de quem ganhou. Depois de fechado, o prazo não muda mais.
 * - Devolve o snapshot fechado (ativo) ou o que estiver no banco se a partida já
 *   terminou ou foi abandonada (status preservado: o chamador não anuncia).
 * - No máximo SETTLE_ATTEMPTS gravações; sem laço de regravação.
 * - Erro ao gravar ou reler sobe: nada é publicado.
 */
export async function settleRelease<S extends Releasable>(
  code: string,
  snapshot: ReleaseSnapshot<S>,
  store: ReleaseStore<S>,
  now: () => number = Date.now,
): Promise<ReleaseSnapshot<S>> {
  let current = snapshot;
  for (let attempt = 0; attempt < SETTLE_ATTEMPTS; attempt++) {
    if (current.status !== "active" || !isReleasePending(current.state)) return current;
    const final = finalizeRelease(current.state, now());
    if (await store.update(code, current.version, final)) return { state: final, version: current.version + 1, status: "active" };
    const latest = await store.latest(code);
    if (!latest) throw new Error(`snapshot da sala ${code} sumiu ao fechar a liberação`);
    current = latest;
  }
  if (current.status === "active" && isReleasePending(current.state)) {
    throw new Error(`liberação da sala ${code} continua provisória depois de ${SETTLE_ATTEMPTS} tentativas`);
  }
  return current;
}

/** A partida ainda está na contagem do patrocinador? */
export function isBeforeRelease(state: Partial<Releasable> | null | undefined, now = Date.now()): boolean {
  return !!state && typeof state.sponsorReleaseAt === "number" && now < state.sponsorReleaseAt;
}

/** Campos que o cliente usa para mostrar a contagem no ritmo do servidor. */
export function releaseInfo(state: Partial<Releasable> | null | undefined, now = Date.now()) {
  if (!isBeforeRelease(state, now)) return { serverNow: now };
  return {
    sponsorReleaseAt: state!.sponsorReleaseAt!,
    sponsorId: state!.sponsorId,
    ...(state!.sponsorAd ? { sponsor: publicSponsor(state!.sponsorAd) } : {}),
    serverNow: now,
  };
}

/**
 * Hora do servidor para o navegador acertar o relógio (estilo NTP: o cliente mede
 * ida e volta e desconta metade). Sem dados de entrada; responde só a hora.
 */
export function registerTimeSync(socket: { on: (event: string, handler: (...args: any[]) => unknown) => unknown }) {
  socket.on("time_sync", (...args: unknown[]) => {
    const cb = args.at(-1);
    if (typeof cb === "function") cb({ serverNow: Date.now() });
  });
}

/** Eventos de jogo bloqueados durante a contagem. Sair da partida continua livre. */
export const GAME_ACTION_EVENTS = new Set([
  "play_card",
  "call_truco",
  "raise_truco",
  "accept_truco",
  "refuse_truco",
  "call_envido",
  "accept_envido",
  "refuse_envido",
  "call_flor",
  "accept_flor",
  "refuse_flor",
  "fold_hand",
  "team_play_card",
  "team_action",
]);

export const BEFORE_RELEASE_MESSAGE = "A partida começa quando a contagem do patrocinador terminar.";

/**
 * Coloca a trava na frente dos handlers de jogo de um socket. Chamar depois de
 * guardSocketHandlers: a recusa volta pelo callback, com o código "match_not_started".
 */
export function gateUntilRelease(
  socket: { on: (event: string, handler: (...args: any[]) => unknown) => unknown },
  stateFor: () => Partial<Releasable> | null | undefined,
  now: () => number = Date.now,
) {
  const on = socket.on.bind(socket);
  socket.on = ((event: string, handler: (...args: any[]) => unknown) => {
    if (!GAME_ACTION_EVENTS.has(event)) return on(event, handler);
    const gated = function (this: unknown, ...args: unknown[]) {
      if (isBeforeRelease(stateFor(), now())) throw new SocketRequestError(BEFORE_RELEASE_MESSAGE, "match_not_started");
      return handler.apply(this, args);
    };
    // O guard confere quantos argumentos o handler espera.
    Object.defineProperty(gated, "length", { value: handler.length });
    return on(event, gated);
  }) as typeof socket.on;
}

// ─── Quem aparece ─────────────────────────────────────────────────────────

let cached: { at: number; list: PublicSponsor[] } | null = null;
const rotation = createWeightedRotation();

async function runningSponsors(now: number): Promise<PublicSponsor[]> {
  if (cached && now - cached.at < SPONSOR_CACHE_MS) return cached.list;
  let list: PublicSponsor[] = [];
  try {
    list = sponsorsRunningOn(await listActiveSponsors(), brToday(now)).map(publicSponsor);
  } catch {
    list = []; // sem banco, a partida começa na hora
  }
  cached = { at: now, list };
  return list;
}

/**
 * Patrocinador desta partida e hora de liberação, ou nada se não houver
 * patrocinador valendo hoje (aí não há contagem nem espera). A hora de liberação
 * é marcada depois da consulta ao banco: consulta lenta não come os 5 segundos.
 * `clock` existe para os testes.
 *
 * Limite conhecido: o rodízio fica na memória de cada instância do servidor e
 * recomeça quando ela reinicia. A proporção 3/2/1 vale por instância, não é uma
 * contagem global persistida, e não deve ser prometida em contrato como tal.
 */
export async function pickOpeningSponsor(clock: () => number = Date.now): Promise<{ sponsor: PublicSponsor; releaseAt: number } | null> {
  const sponsor = rotation(await runningSponsors(clock()));
  return sponsor ? { sponsor, releaseAt: clock() + SPONSOR_COUNTDOWN_MS } : null;
}

export function resetSponsorCountdownCache(): void {
  cached = null;
}
