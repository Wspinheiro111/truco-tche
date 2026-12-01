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

/** Estado de partida com a hora de liberação do patrocínio (ms desde 1970). */
export type Releasable = { turnStartedAt: number; sponsorReleaseAt?: number; sponsorId?: number };

/** Segura a primeira vez até `releaseAt`: o relógio da vez começa a partir dela. */
export function holdUntil<T extends Releasable>(state: T, opening: { releaseAt: number; sponsor: { id: number } } | null): T {
  if (!opening) return state;
  return {
    ...state,
    sponsorReleaseAt: opening.releaseAt,
    sponsorId: opening.sponsor.id,
    turnStartedAt: Math.max(state.turnStartedAt, opening.releaseAt),
  };
}

/** A partida ainda está na contagem do patrocinador? */
export function isBeforeRelease(state: Partial<Releasable> | null | undefined, now = Date.now()): boolean {
  return !!state && typeof state.sponsorReleaseAt === "number" && now < state.sponsorReleaseAt;
}

/** Campos que o cliente usa para mostrar a contagem no ritmo do servidor. */
export function releaseInfo(state: Partial<Releasable> | null | undefined, now = Date.now()) {
  return isBeforeRelease(state, now)
    ? { sponsorReleaseAt: state!.sponsorReleaseAt!, sponsorId: state!.sponsorId, serverNow: now }
    : { serverNow: now };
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
 * patrocinador valendo hoje (aí não há contagem nem espera).
 */
export async function pickOpeningSponsor(now = Date.now()): Promise<{ sponsor: PublicSponsor; releaseAt: number } | null> {
  const sponsor = rotation(await runningSponsors(now));
  return sponsor ? { sponsor, releaseAt: now + SPONSOR_COUNTDOWN_MS } : null;
}

export function resetSponsorCountdownCache(): void {
  cached = null;
}
