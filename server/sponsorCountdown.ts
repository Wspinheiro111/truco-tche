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
export type Releasable = { turnStartedAt: number; sponsorReleaseAt?: number; sponsorId?: number; sponsorAd?: PublicSponsor };

/** Segura a primeira vez até `releaseAt`: o relógio da vez começa a partir dela. */
export function holdUntil<T extends Releasable>(state: T, opening: { releaseAt: number; sponsor: PublicSponsor } | null): T {
  if (!opening) return state;
  return {
    ...state,
    sponsorReleaseAt: opening.releaseAt,
    sponsorId: opening.sponsor.id,
    sponsorAd: publicSponsor(opening.sponsor),
    turnStartedAt: Math.max(state.turnStartedAt, opening.releaseAt),
  };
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

/** O que a partida precisa para gravar a liberação empurrada (o socketServer liga no banco). */
export type ReleaseStore<S> = {
  /** Grava o estado se a versão no banco ainda for `expectedVersion` (true = gravou). */
  update: (code: string, expectedVersion: number, state: S) => Promise<boolean>;
  /** Snapshot que está no banco agora. */
  latest: (code: string) => Promise<{ state: S; version: number } | null>;
};

/**
 * Depois de criar o snapshot: se a gravação demorou, a liberação empurrada é GRAVADA
 * antes de qualquer anúncio, com o controle de versão do snapshot. Uma regravação só
 * (a liberação nova já conta a partir de agora; não há laço). Ao terminar, a memória
 * é igual ao banco:
 * - gravou: estado empurrado, versão + 1;
 * - outra gravação passou na frente: fica o que está no banco;
 * - falhou (erro ou nada no banco): estado e versão zerados e o erro sobe, para a
 *   tentativa seguinte adotar o snapshot gravado. Nada é anunciado nesse caso.
 */
export async function persistReleaseRestamp<S extends Releasable>(
  room: { code: string; state: S | null; snapshotVersion: number | null },
  store: ReleaseStore<S>,
  now = Date.now(),
): Promise<"unchanged" | "saved" | "adopted"> {
  const current = room.state;
  const expected = room.snapshotVersion;
  if (!current || expected === null) return "unchanged";
  const restamped = restampAfterPersist(current, now);
  if (restamped === current) return "unchanged";
  try {
    if (await store.update(room.code, expected, restamped)) {
      room.state = restamped;
      room.snapshotVersion = expected + 1;
      return "saved";
    }
    const latest = await store.latest(room.code);
    if (!latest) throw new Error(`snapshot da sala ${room.code} sumiu ao gravar a liberação`);
    room.state = latest.state;
    room.snapshotVersion = latest.version;
    return "adopted";
  } catch (error) {
    room.state = null;
    room.snapshotVersion = null;
    throw error;
  }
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
