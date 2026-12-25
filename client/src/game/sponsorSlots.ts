// Espaços de patrocinador do Truco Meu Galo.
//
// Dois lugares, alimentados pelos patrocinadores ativos do painel
// (sponsor.listActive), com exibição e clique contados em sponsor.trackEvent:
//   1. Início da partida: "Partida patrocinada por …" com contagem 5, 4, 3, 2, 1.
//      Contra o computador, as cartas só são dadas depois do 1. No online quem
//      manda é o servidor: ele escolhe o patrocinador, marca a hora de liberação e
//      recusa jogadas antes dela; aqui só se mostra a contagem até essa hora.
//   2. Computador: carrossel na lateral direita da mesa, trocando a cada 25s.
// Durante a partida não há outro anúncio além do carrossel lateral.
//
// Fica num módulo próprio (em vez de mexer no game-runtime.js e no
// legacyMarkup.ts) para não brigar com o layout novo da mesa: os elementos são
// criados aqui e o runtime legado só é "envolvido" pelas funções globais.

import "./sponsorSlots.css";
import { onSocketCreated } from "./socket";

export type SlotSponsor = {
  id: number;
  name: string;
  mediaUrl: string;
  mediaType?: "image" | "video" | null;
  linkUrl?: string | null;
  plan?: "ouro" | "prata" | "bronze" | null;
};

/** Quantas vezes cada plano aparece a cada volta do rodízio. */
export const PLAN_WEIGHT = { ouro: 3, prata: 2, bronze: 1 } as const;
const weightOf = (s: { plan?: string | null }) => PLAN_WEIGHT[(s.plan as keyof typeof PLAN_WEIGHT) ?? "bronze"] ?? 1;

/**
 * Rodízio com peso pelo plano, intercalado: ouro A, prata B, bronze C
 * vira A, B, C, A, B, A (A aparece 3x, B 2x, C 1x por volta).
 */
export function weightedOrder<T extends { plan?: string | null }>(list: T[]): T[] {
  const rounds = Math.max(0, ...list.map(weightOf));
  const out: T[] = [];
  for (let r = 0; r < rounds; r++) for (const s of list) if (weightOf(s) > r) out.push(s);
  return out;
}

/**
 * Sorteio ponderado: cada patrocinador tem chance proporcional ao plano (3/2/1),
 * em qualquer navegador e já na primeira partida. A ordem da lista não pesa.
 */
export function weightedPick<T extends { plan?: string | null }>(list: T[], random: () => number = Math.random): T | null {
  const total = list.reduce((acc, s) => acc + weightOf(s), 0);
  if (!total) return null;
  let r = random() * total;
  for (const s of list) {
    r -= weightOf(s);
    if (r < 0) return s;
  }
  return list[list.length - 1];
}

export const SIDE_CAROUSEL_MS = 25_000;
export const COUNTDOWN_SECONDS = 5;
export const SIDE_MIN_WIDTH = 1200;
/** Mesmo prazo do servidor: patrocinador desativado ou vencido sai em até 30s. */
export const SPONSOR_CACHE_MS = 30_000;

type EventType = "impression" | "click";
type AnyFn = (...args: any[]) => any;

declare global {
  interface Window {
    trackSponsorEvent?: (sponsorId: number, eventType: EventType) => void;
    show?: AnyFn;
    startGame?: AnyFn;
    deal?: AnyFn;
    renderOnlineGame?: AnyFn;
    renderSponsorBanner?: AnyFn;
    trpcMutation?: AnyFn;
    trpcQuery?: AnyFn;
    openSponsorForm?: AnyFn;
    loadAdminSponsors?: AnyFn;
    sioGameState?: unknown;
  }
}

/** Só aceita https (mesma regra do safeSponsorUrl do runtime). */
export function safeHttpsUrl(value: unknown): string {
  try {
    const parsed = new URL(String(value ?? ""));
    return parsed.protocol === "https:" ? parsed.href : "";
  } catch {
    return "";
  }
}

/** Mídia enviada pelo painel e guardada no próprio site (mesma regra do servidor, isSponsorMediaPath). */
const OWN_MEDIA_PATH = /^\/manus-storage\/sponsors\/[A-Za-z0-9_-]{6,32}\.(?:png|jpg|jpeg|webp|gif|mp4|webm)$/;

/** Imagem ou vídeo do patrocinador: arquivo do próprio site ou https de fora. */
export function safeMediaUrl(value: unknown): string {
  return typeof value === "string" && OWN_MEDIA_PATH.test(value) ? value : safeHttpsUrl(value);
}

/** Patrocinadores que dá para mostrar: com mídia válida. */
export function usableSponsors(list: unknown): SlotSponsor[] {
  if (!Array.isArray(list)) return [];
  return list.filter(
    (s): s is SlotSponsor => !!s && typeof s.id === "number" && !!safeMediaUrl(s.mediaUrl),
  );
}

type Timers = { setTimeout: (fn: () => void, ms: number) => unknown; clearTimeout: (id: any) => void; now: () => number };
const realTimers: Timers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: id => clearTimeout(id),
  now: () => Date.now(),
};

/** Cancela a contagem (sem chamar onDone) e, com retime, muda quanto falta. */
export type CountdownControl = (() => void) & { retime: (durationMs: number) => void };

/**
 * Contagem até um horário: chama onTick(5..1) conforme o relógio e onDone uma vez
 * quando chega a hora. Devolve um cancelador que NÃO chama onDone: cancelar não
 * começa partida nenhuma. `retime` acerta o fim (relógio do servidor medido depois).
 */
export function runCountdown(durationMs: number, onTick: (n: number) => void, onDone: () => void, timers: Timers = realTimers): CountdownControl {
  let endAt = timers.now() + Math.max(0, durationMs);
  let handle: unknown = null;
  let over = false;
  let shown = 0;
  const step = () => {
    if (over) return;
    const remaining = endAt - timers.now();
    if (remaining <= 0) {
      over = true;
      onDone();
      return;
    }
    const n = Math.ceil(remaining / 1000);
    if (n !== shown) {
      shown = n;
      onTick(n);
    }
    handle = timers.setTimeout(step, Math.max(16, remaining - (n - 1) * 1000));
  };
  step();
  const cancel = () => {
    over = true;
    if (handle !== null) timers.clearTimeout(handle);
  };
  return Object.assign(cancel, {
    retime(ms: number) {
      if (over) return;
      endAt = timers.now() + Math.max(0, ms);
      if (handle !== null) timers.clearTimeout(handle);
      handle = null;
      step();
    },
  });
}

// ─── Relógio do servidor ──────────────────────────────────────────────────
// O navegador pergunta a hora ao servidor (time_sync) e mede ida e volta, como o
// NTP: diferença = hora do servidor − meio do caminho. Com ela, "agora no servidor"
// sai do relógio deste aparelho, e o atraso de rede de cada evento não conta.

/** Uma medida: ida e volta e diferença de relógio (servidor − aparelho). */
export function clockSample(t0: number, serverNow: number, t1: number): { rtt: number; offset: number } {
  return { rtt: t1 - t0, offset: serverNow - (t0 + t1) / 2 };
}

let clockOffset: number | null = null;
let bestRtt = Infinity;
/** Rodada de medição atual: resposta de rodada ou conexão anterior é descartada. */
let clockGen = 0;
let clockSocket: unknown = null;

/** Hora do servidor agora, pela diferença medida; null se ainda não mediu. */
function serverTime(now: number, offset: number | null, floor: number): number | null {
  if (offset === null) return null;
  // Um evento nunca chega antes de sair: a hora de envio é o piso.
  return Math.max(floor, now + offset);
}

/**
 * Quanto falta para a liberação. Com o relógio acertado (offset), conta a partir
 * de agora no servidor, então evento atrasado na rede mostra só o que sobra. Sem
 * medida, usa a hora de envio do evento mais o tempo que passou neste aparelho
 * desde que ele chegou (`receivedAt`; sem ele, conta como recém-chegado). Assim o
 * que falta sempre diminui com o tempo, com ou sem medida do relógio.
 */
export function remainingUntilRelease(data: unknown, now: number, offset: number | null = null, receivedAt: number = now): number {
  const d = data as { sponsorReleaseAt?: unknown; serverNow?: unknown } | null;
  const releaseAt = Number(d?.sponsorReleaseAt);
  const serverNow = Number(d?.serverNow);
  if (!Number.isFinite(releaseAt) || !Number.isFinite(serverNow)) return 0;
  const at = serverTime(now, offset, serverNow) ?? serverNow + Math.max(0, now - receivedAt);
  return Math.max(0, Math.min(COUNTDOWN_SECONDS * 1000, releaseAt - at));
}

/**
 * Quanto resta da vez agora, pelo prazo do servidor (hora de envio + tempo que
 * restava). Na liberação isso dá 30s menos o atraso real, não 30s inventados.
 * Sem relógio acertado, desconta o tempo desde que o estado chegou.
 */
export function turnLeftAt(
  state: { turnTimeoutMs?: unknown; turnTimeLeftMs?: unknown; serverNow?: unknown },
  now: number,
  offset: number | null,
  receivedAt: number,
): number {
  const total = Number(state.turnTimeoutMs);
  const left = Number(state.turnTimeLeftMs);
  const sent = Number(state.serverNow);
  if (!Number.isFinite(total) || !Number.isFinite(left) || !Number.isFinite(sent)) return Number.isFinite(total) ? total : 0;
  const at = serverTime(now, offset, sent) ?? sent + (now - receivedAt);
  return Math.max(0, Math.min(total, sent + left - at));
}

type AckSocket = { emit: (event: string, data: unknown, ack: (r: unknown) => void) => unknown; connected?: boolean };

/**
 * Prazo de cada tentativa: sem resposta até lá, a próxima tentativa sai mesmo assim
 * (uma resposta perdida não trava a medição). A resposta que chegar depois ainda vale
 * se for a de menor ida e volta: numa rede lenta, é a melhor medida que existe.
 */
export const CLOCK_SAMPLE_TIMEOUT_MS = 2000;

/**
 * Mede o relógio na conexão `socket` (3 idas e voltas, fica a menor). Cada conexão
 * começa do zero: a diferença da conexão anterior deixa de valer e as respostas que
 * ainda chegarem dela (ou de uma rodada anterior desta) são descartadas. Cada medida
 * aceita chama onUpdate, que acerta a contagem que já estiver aberta. Cada tentativa
 * espera no máximo CLOCK_SAMPLE_TIMEOUT_MS; são `samples` tentativas no total, com
 * ou sem resposta, e nada fica esperando depois disso.
 */
export function syncClock(socket: AckSocket, samples = 3, onUpdate: () => void = onClockUpdate, timers: Timers = realTimers) {
  const gen = ++clockGen;
  clockSocket = socket;
  clockOffset = null;
  bestRtt = Infinity;
  let n = 0;
  const once = () => {
    if (gen !== clockGen) return;
    const t0 = timers.now();
    let settled = false;
    const next = () => {
      if (settled) return;
      settled = true;
      timers.clearTimeout(timeout);
      if (++n < samples && gen === clockGen) timers.setTimeout(once, 250);
    };
    const timeout = timers.setTimeout(next, CLOCK_SAMPLE_TIMEOUT_MS);
    socket.emit("time_sync", {}, (r: unknown) => {
      if (gen !== clockGen || clockSocket !== socket) return; // resposta velha
      const t1 = timers.now();
      next(); // se a tentativa já venceu, a seguinte já saiu: não sai outra
      const sn = Number((r as { serverNow?: unknown } | null)?.serverNow);
      if (Number.isFinite(sn)) {
        const s = clockSample(t0, sn, t1);
        // Fica a medida com menor ida e volta: é a mais precisa.
        if (s.rtt <= bestRtt) {
          bestRtt = s.rtt;
          clockOffset = s.offset;
          onUpdate();
        }
      }
    });
  };
  once();
}

/** Diferença de relógio aceita agora (servidor − aparelho); null = ainda sem medida. */
export function currentClockOffset(): number | null {
  return clockOffset;
}

/**
 * Chegou uma medida (a primeira de uma conexão nova, ou uma melhor): a contagem online
 * aberta e a barra da liberação passam a usar o relógio do servidor medido.
 */
function onClockUpdate() {
  const o = opening;
  if (o && o.screen === "online-game" && o.release && o.retime) {
    o.retime(remainingUntilRelease(o.release, Date.now(), clockOffset, o.releaseReceivedAt));
  }
  releaseRender?.reschedule();
}

// ─── Lista de patrocinadores (com prazo) ──────────────────────────────────

let sponsorCache: { at: number; list: SlotSponsor[] } | null = null;
let sponsorFetch: Promise<SlotSponsor[] | null> | null = null;

/** Painel salvou ou apagou: a próxima leitura busca de novo. */
export function invalidateSponsors(): void {
  sponsorCache = null;
}

/** Uma busca da lista que não responde é dada como falha depois disto. */
export const SPONSOR_FETCH_TIMEOUT_MS = 8_000;
/** Lista vencida: nova tentativa de busca no máximo a cada tanto (API fora do ar). */
const SPONSOR_RETRY_MS = 5_000;
let lastSponsorAttempt = 0;

/** Promessa que falha se `p` não responder em `ms` (a busca pendurada não prende nada). */
export function withTimeout<T>(p: Promise<T>, ms: number, timers: Pick<Timers, "setTimeout" | "clearTimeout"> = realTimers): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = timers.setTimeout(() => reject(new Error("tempo esgotado")), ms);
    p.then(v => { timers.clearTimeout(t); resolve(v); }, e => { timers.clearTimeout(t); reject(e); });
  });
}

/** Busca a lista. null = não deu para buscar (diferente de lista vazia). */
function refreshSponsors(): Promise<SlotSponsor[] | null> {
  if (sponsorFetch) return sponsorFetch;
  lastSponsorAttempt = Date.now();
  sponsorFetch = (async () => {
    try {
      const raw = await withTimeout(Promise.resolve(window.trpcQuery?.("sponsor.listActive")), SPONSOR_FETCH_TIMEOUT_MS);
      if (!Array.isArray(raw)) throw new Error("lista inválida");
      const list = usableSponsors(raw);
      sponsorCache = { at: Date.now(), list };
      return list;
    } catch {
      return null;
    } finally {
      sponsorFetch = null;
      sponsorsSettled();
    }
  })();
  return sponsorFetch;
}

/** Lista dentro do prazo, sem esperar rede; null se estiver velha. */
function freshSponsors(): SlotSponsor[] | null {
  return sponsorCache && Date.now() - sponsorCache.at < SPONSOR_CACHE_MS ? sponsorCache.list : null;
}

/** Lista dentro do prazo; buscar falhou = nada (anúncio velho não aparece). */
function getSponsors(): Promise<SlotSponsor[]> {
  const fresh = freshSponsors();
  return fresh ? Promise.resolve(fresh) : refreshSponsors().then(list => list ?? []);
}

/** Tempo máximo que a primeira mão espera a lista chegar (cache frio). */
export const LIST_WAIT_MS = 1_500;

/**
 * Lista para a primeira mão: a do prazo, ou a que chegar em até `ms`. null = não
 * se sabe (demorou ou falhou): a partida começa sem anúncio em vez de travar.
 */
export function sponsorsWithin<T>(fetch: () => Promise<T | null>, ms: number, timers: Pick<Timers, "setTimeout" | "clearTimeout"> = realTimers): Promise<T | null> {
  return new Promise(resolve => {
    let done = false;
    const t = timers.setTimeout(() => {
      if (!done) {
        done = true;
        resolve(null);
      }
    }, ms);
    fetch().then(
      v => {
        if (done) return;
        done = true;
        timers.clearTimeout(t);
        resolve(v);
      },
      () => {
        if (done) return;
        done = true;
        timers.clearTimeout(t);
        resolve(null);
      },
    );
  });
}

/** Assinatura de tudo que o jogo mostra de um patrocinador: muda qualquer campo, muda a assinatura. */
export function sponsorSignature(list: Array<Partial<SlotSponsor>>): string {
  return JSON.stringify(list.map(s => [s.id, s.name, s.mediaUrl, s.mediaType ?? "image", s.linkUrl ?? null, s.plan ?? "bronze"]));
}

// ─── DOM ──────────────────────────────────────────────────────────────────

function track(id: number, type: EventType) {
  try {
    window.trackSponsorEvent?.(id, type);
  } catch {
    /* métrica não pode derrubar o jogo */
  }
}

/** Monta a peça do patrocinador (imagem/vídeo, com link em nova aba se houver). */
function sponsorMedia(s: SlotSponsor, className: string): HTMLElement {
  const link = safeHttpsUrl(s.linkUrl);
  const wrap: HTMLElement = link ? document.createElement("a") : document.createElement("div");
  wrap.className = className;
  if (link && wrap instanceof HTMLAnchorElement) {
    wrap.href = link;
    wrap.target = "_blank";
    wrap.rel = "noopener noreferrer sponsored";
    wrap.addEventListener("click", () => track(s.id, "click"));
  }
  const src = safeMediaUrl(s.mediaUrl);
  if (s.mediaType === "video") {
    const v = document.createElement("video");
    v.src = src;
    v.autoplay = true;
    v.muted = true;
    v.loop = true;
    v.playsInline = true;
    wrap.appendChild(v);
  } else {
    const img = document.createElement("img");
    img.src = src;
    img.alt = s.name;
    img.loading = "eager";
    wrap.appendChild(img);
  }
  wrap.setAttribute("aria-label", `Patrocinador: ${s.name}`);
  return wrap;
}

const activeScreen = () => document.querySelector<HTMLElement>("#game.on, #online-game.on");
const wide = () => window.matchMedia(`(min-width:${SIDE_MIN_WIDTH}px)`).matches;

// 1. Contagem no início da partida ────────────────────────────────────────

/** Abertura em curso: esperando a lista (pending) ou contando. */
type Opening = {
  id: number;
  screen: "game" | "online-game";
  cancel: () => void;
  pending?: boolean;
  /** Contagem online: dados da liberação, para acertar quando o relógio for medido. */
  release?: unknown;
  /** Quando o evento da liberação chegou a este aparelho. */
  releaseReceivedAt?: number;
  retime?: (durationMs: number) => void;
};
let opening: Opening | null = null;
let openingSeq = 0;

export function isCountdownOpen(): boolean {
  return !!opening;
}

/** Fecha a contagem aberta sem começar a partida. */
function cancelOpening() {
  if (!opening) return;
  opening.cancel();
  opening = null;
  document.getElementById("tt-sponsor-countdown")?.remove();
  refreshSide();
}

/**
 * Abre a tela "Partida patrocinada por …" até `durationMs`. `onDone` só roda se
 * esta abertura ainda for a atual quando a contagem terminar.
 */
function openCountdown(s: SlotSponsor | null, durationMs: number, screen: Opening["screen"], onDone: () => void, countImpression = true) {
  cancelOpening();
  const id = ++openingSeq;

  const ov = document.createElement("div");
  ov.id = "tt-sponsor-countdown";
  ov.className = "tt-sp-count";
  ov.setAttribute("role", "dialog");
  ov.setAttribute("aria-live", "polite");
  const box = document.createElement("div");
  box.className = "tt-sp-count-box";
  const ttl = document.createElement("div");
  ttl.className = "tt-sp-count-ttl";
  ttl.textContent = s ? `Partida patrocinada por ${s.name}` : "Partida patrocinada";
  const num = document.createElement("div");
  num.className = "tt-sp-count-num";
  const sub = document.createElement("div");
  sub.className = "tt-sp-count-sub";
  sub.textContent = "A partida começa em instantes";
  box.append(ttl);
  if (s) box.append(sponsorMedia(s, "tt-sp-count-card"));
  box.append(num, sub);
  ov.appendChild(box);
  document.body.appendChild(ov);
  if (s && countImpression && !document.hidden) track(s.id, "impression");

  const control = runCountdown(
    durationMs,
    n => {
      num.textContent = String(n);
      num.classList.remove("pop");
      void num.offsetWidth;
      num.classList.add("pop");
    },
    () => {
      if (opening?.id !== id) return; // abertura antiga: não faz nada
      opening = null;
      ov.remove();
      onDone();
      refreshSide();
    },
  );
  opening = { id, screen, cancel: control, retime: control.retime };
}

// Contra o computador: a partida (TT_G) é criada na hora, como sempre, e só a
// distribuição das cartas espera o fim da contagem. Quem confere TT_G logo
// depois de startGame (o torneio local, por exemplo) continua funcionando.
let openingArmed = false;

const gameScreenOn = () => !!document.getElementById("game")?.classList.contains("on");

function startGameWrapper(orig: AnyFn) {
  return function (this: unknown, ...args: unknown[]) {
    // Clique repetido na mesma largada (a tela da contagem ou a espera da lista
    // ainda abertas): ignora. Uma partida, uma abertura, uma exibição, uma mão.
    if (opening && opening.screen === "game") return undefined;
    cancelOpening(); // contagem online aberta não segura uma partida contra a máquina
    openingArmed = true;
    try {
      return orig.apply(this, args);
    } finally {
      openingArmed = false;
    }
  };
}

function dealWrapper(orig: AnyFn) {
  return function (this: unknown, ...args: unknown[]) {
    if (!openingArmed) return orig.apply(this, args);
    openingArmed = false; // só a primeira mão da partida
    const self = this;
    const begin = (list: SlotSponsor[]) => {
      const s = weightedPick(list);
      if (!s) return orig.apply(self, args); // lista vazia: sem patrocinador, sem espera
      openCountdown(s, COUNTDOWN_SECONDS * 1000, "game", () => {
        if (gameScreenOn()) orig.apply(self, args);
      });
    };
    const list = freshSponsors();
    if (list) return begin(list);

    // Lista ainda não conhecida (abriu agora, ou venceu o prazo): não é o mesmo que
    // "sem patrocinador". Espera até LIST_WAIT_MS; se não vier, começa sem anúncio.
    const id = ++openingSeq;
    opening = { id, screen: "game", cancel: () => {}, pending: true };
    refreshSide();
    void sponsorsWithin(refreshSponsors, LIST_WAIT_MS).then(got => {
      if (opening?.id !== id) return; // saiu da tela ou outra partida
      opening = null;
      if (!gameScreenOn()) return;
      if (got) begin(got);
      else orig.apply(self, args);
      refreshSide();
    });
  };
}

// Online: o servidor decide. Ouvinte posto na criação do socket, então o
// primeiro evento da conexão nunca se perde.
// O servidor manda a peça escolhida para a partida (também na reconexão), então
// a contagem mostra sempre o mesmo patrocinador, com ou sem lista no navegador.
function onlineOpening(data: unknown, countImpression: boolean) {
  const d = data as { sponsor?: unknown; sponsorId?: unknown } | null;
  const receivedAt = Date.now();
  const remaining = remainingUntilRelease(data, receivedAt, clockOffset, receivedAt);
  if (remaining < 300) return;
  const sent = usableSponsors(d?.sponsor ? [d.sponsor] : [])[0];
  const id = Number(d?.sponsorId);
  const s = sent ?? sponsorCache?.list.find(x => x.id === id) ?? null;
  openCountdown(s, remaining, "online-game", () => {}, countImpression && !!sent);
  if (opening) {
    opening.release = data;
    opening.releaseReceivedAt = receivedAt;
  }
}

function hookSocket(socket: { on: (event: string, cb: (...args: any[]) => void) => unknown; emit?: unknown; connected?: boolean }) {
  // Acerta o relógio a cada conexão (e já, se o socket chegou conectado).
  const ack = socket as unknown as AckSocket;
  if (typeof socket.emit === "function") {
    socket.on("connect", () => syncClock(ack));
    if (socket.connected) syncClock(ack);
  }
  // A exibição conta uma vez, no início da partida; reconexão não conta de novo.
  socket.on("game_started", (data: unknown) => onlineOpening(data, true));
  // Reconexão ou sincronização durante a contagem: mostra só o que falta.
  socket.on("game_state", (data: unknown) => {
    if (!opening && (data as { sponsorReleaseAt?: unknown } | null)?.sponsorReleaseAt) onlineOpening(data, false);
  });
}

/** Redesenho da barra marcado para a liberação (um só; o estado novo substitui o velho). */
let releaseRender: ReleaseRedraw | null = null;

export type ReleaseRedraw = { cancel: () => void; reschedule: () => void };

/**
 * Marca `onRelease` para quando `remaining()` chegar a ~0. Ao vencer o temporizador,
 * confere de novo (o relógio pode ter sido medido nesse meio-tempo) e remarca só se
 * ainda faltar algo; `reschedule` recalcula na hora (medida nova do relógio).
 * `remaining` precisa diminuir com o tempo (ver remainingUntilRelease com receivedAt).
 */
export function scheduleReleaseRedraw(remaining: () => number, onRelease: () => void, timers: Timers = realTimers): ReleaseRedraw {
  let timer: unknown = null;
  let over = false;
  const fire = () => {
    if (over) return;
    timers.clearTimeout(timer);
    const left = remaining();
    if (left > 20) {
      timer = timers.setTimeout(fire, left);
      return;
    }
    over = true;
    onRelease();
  };
  timer = timers.setTimeout(fire, Math.max(0, remaining()));
  return {
    cancel: () => { over = true; timers.clearTimeout(timer); },
    reschedule: fire,
  };
}

/** Quando cada estado da contagem chegou (o runtime redesenha o mesmo estado depois). */
const countdownStateReceivedAt = new WeakMap<object, number>();

/**
 * Barra de tempo online: durante a contagem ela fica escondida e, na liberação,
 * aparece com o que resta do prazo do servidor.
 */
function renderOnlineWrapper(orig: AnyFn) {
  return function (this: unknown, ...args: unknown[]) {
    const state = args[0] as { sponsorReleaseAt?: number; turnTimeoutMs?: number; turnTimeLeftMs?: number; serverNow?: number } | null;
    if (!state || typeof state !== "object" || !state.sponsorReleaseAt) return orig.apply(this, args);
    if (!countdownStateReceivedAt.has(state)) countdownStateReceivedAt.set(state, Date.now());
    const receivedAt = countdownStateReceivedAt.get(state)!;
    const remaining = remainingUntilRelease(state, Date.now(), clockOffset, receivedAt);
    if (remaining <= 0) {
      // Estado da contagem redesenhado depois da liberação: a barra segue o prazo do servidor.
      return orig.apply(this, [{ ...state, turnTimeLeftMs: turnLeftAt(state, Date.now(), clockOffset, receivedAt) }, ...args.slice(1)]);
    }
    const r = orig.apply(this, [{ ...state, turnTimeoutMs: 0 }, ...args.slice(1)]);
    const self = this;
    const rest = args.slice(1);
    // Na liberação, a barra mostra o que resta de verdade do prazo do servidor. Se o
    // relógio for medido (ou remedido) antes disso, a hora do redesenho é recalculada.
    // Sem medida do relógio, desconta o tempo desde a chegada: o que falta sempre
    // diminui, então o redesenho acontece (não se remarca para sempre).
    releaseRender?.cancel();
    const entry = scheduleReleaseRedraw(
      () => remainingUntilRelease(state, Date.now(), clockOffset, receivedAt),
      () => {
        if (releaseRender === entry) releaseRender = null;
        if (window.sioGameState === state) {
          orig.apply(self, [{ ...state, turnTimeLeftMs: turnLeftAt(state, Date.now(), clockOffset, receivedAt) }, ...rest]);
        }
      },
    );
    releaseRender = entry;
    return r;
  };
}

// 2. Carrossel lateral (computador) ───────────────────────────────────────

/** Peças da mesa que o carrossel nunca pode cobrir. */
const TABLE_PARTS =
  ".hc,.tc,.sb,button,img,video,.opp-av,.g2-felt,.felt,.og-mesa,.og-action-bar,.og-seat,.player-area .hand,#p-hand";

/**
 * Só mostra o carrossel se sobrar espaço livre à direita da mesa. No layout
 * em que a mão do jogador ocupa a lateral, ele fica escondido em vez de
 * tapar carta ou botão.
 */
export function sideHasRoom(
  panel: { left: number; top: number; right: number; bottom: number },
  parts: Array<{ left: number; top: number; right: number; bottom: number; width: number; height: number }>,
): boolean {
  return !parts.some(
    r => r.width > 0 && r.height > 0 && r.left < panel.right && r.right > panel.left && r.top < panel.bottom && r.bottom > panel.top,
  );
}

type Side = {
  gen: number;
  el: HTMLElement;
  /** Tela (mesa) que o carrossel acompanha; trocou de mesa, monta de novo. */
  screen: HTMLElement;
  list: SlotSponsor[];
  unique: SlotSponsor[];
  sig: string;
  idx: number;
  timer: ReturnType<typeof setInterval> | null;
  geometryTimer: ReturnType<typeof setInterval> | null;
  observer: MutationObserver | null;
  resizeObserver: ResizeObserver | null;
  visible: boolean;
};

/** Conferência de espaço de garantia, para mudanças de tamanho sem mutação na mesa (CSS, fonte, animação). */
export const SIDE_GEOMETRY_CHECK_MS = 1_000;

let side: Side | null = null;
let sideGen = 0;
let sideStarting = false;

function sideEl(): HTMLElement {
  let el = document.getElementById("tt-sponsor-side");
  if (!el) {
    el = document.createElement("aside");
    el.id = "tt-sponsor-side";
    el.className = "tt-sp-side";
    el.setAttribute("aria-label", "Patrocinadores");
    el.innerHTML = '<div class="tt-sp-side-ttl">Patrocinadores</div><div class="tt-sp-side-slot"></div><div class="tt-sp-dots"></div>';
    document.body.appendChild(el);
  }
  return el;
}

/** O painel pode aparecer agora? Mede no lugar, invisível, sem mexer no layout. */
function sideCanShow(el: HTMLElement): boolean {
  const screen = activeScreen();
  if (!screen || !wide() || opening || document.hidden) return false;
  // Lista vencida (busca pendente, falhando ou pendurada): anúncio velho não aparece.
  if (!freshSponsors()) return false;
  const panel = el.getBoundingClientRect();
  const parts = Array.from(screen.querySelectorAll<HTMLElement>(TABLE_PARTS))
    .filter(p => !el.contains(p))
    .map(p => p.getBoundingClientRect());
  return sideHasRoom(panel, parts);
}

function renderSlide(st: Side) {
  const s = st.list[st.idx];
  st.el.querySelector(".tt-sp-side-slot")!.replaceChildren(sponsorMedia(s, "tt-sp-side-card"));
  st.el.querySelector(".tt-sp-dots")!.replaceChildren(
    ...st.unique.map(u => {
      const d = document.createElement("span");
      if (u.id === s.id) d.className = "on";
      return d;
    }),
  );
}

/** Mostra ou esconde conforme o espaço; conta exibição só quando aparece de fato. */
function evaluateSide(countIfVisible: boolean) {
  const st = side;
  if (!st) return;
  const can = sideCanShow(st.el);
  st.el.classList.toggle("blocked", !can);
  if (can && (!st.visible || countIfVisible)) track(st.list[st.idx].id, "impression");
  // Voltou a aparecer (aba, peça da mesa): o patrocinador da vez ganha os 25s inteiros.
  if (can && !st.visible && !countIfVisible) armSideTimer(st);
  st.visible = can;
}

/** O relógio único do carrossel: (re)arma a troca de slide a cada 25s. */
function armSideTimer(st: Side) {
  if (st.timer) clearInterval(st.timer);
  st.timer = setInterval(() => {
    if (side !== st) return;
    if (!activeScreen() || !wide()) return stopSide();
    const fresh = freshSponsors();
    if (!fresh) {
      // Lista vencida: não mostra o que pode estar velho; volta quando renovar.
      stopSide();
      void refreshSponsors().then(() => refreshSide());
      return;
    }
    if (sponsorSignature(fresh) !== st.sig) return restartSide(); // painel mudou algo
    st.idx = (st.idx + 1) % st.list.length;
    renderSlide(st);
    evaluateSide(true);
  }, SIDE_CAROUSEL_MS);
}

function stopSide() {
  sideGen++;
  if (side) {
    if (side.timer) clearInterval(side.timer);
    if (side.geometryTimer) clearInterval(side.geometryTimer);
    side.observer?.disconnect();
    side.resizeObserver?.disconnect();
    side.el.classList.remove("on", "blocked");
  }
  side = null;
}

function restartSide() {
  stopSide();
  void startSide();
}

/**
 * Lista nova chegou (ou não deu para buscar): o carrossel acompanha na hora.
 * Mudou qualquer campo público (nome, mídia, tipo, link, plano), monta de novo.
 * Lista vencida e sem como renovar: some, para não mostrar link velho.
 */
function sponsorsSettled() {
  const st = side;
  if (!st) {
    // Carrossel parado (lista tinha vencido ou falhado): lista boa de novo, volta.
    if (!sideStarting && freshSponsors()?.length) refreshSide();
    return;
  }
  const fresh = freshSponsors();
  if (!fresh) return stopSide();
  if (sponsorSignature(fresh) !== st.sig) restartSide();
}

async function startSide() {
  if (side || sideStarting) return; // um carrossel só, nunca dois relógios
  if (!activeScreen() || !wide()) return;
  sideStarting = true;
  const gen = ++sideGen;
  let unique: SlotSponsor[] = [];
  try {
    unique = await getSponsors();
  } finally {
    sideStarting = false;
  }
  // Outro pedido (troca de mesa, lista nova) chegou durante a busca: atende o mais novo.
  if (gen !== sideGen) {
    if (!side) void startSide();
    return;
  }
  const screen = activeScreen();
  if (side || !unique.length || !screen || !wide()) return;

  const list = weightedOrder(unique);
  const el = sideEl();
  // Começa num ponto sorteado: nenhum patrocinador sai sempre na frente.
  const st: Side = {
    gen, el, screen, list, unique, sig: sponsorSignature(unique), idx: Math.floor(Math.random() * list.length),
    timer: null, geometryTimer: null, observer: null, resizeObserver: null, visible: false,
  };
  side = st;
  renderSlide(st);
  el.classList.add("on", "blocked");
  armSideTimer(st);
  evaluateSide(false);

  // A mesa muda o tempo todo (cartas, vazas, botões, Truco/Envido/Flor):
  // confere o espaço a cada mudança, uma vez por quadro.
  let queued = false;
  st.observer = new MutationObserver(() => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      if (side === st) evaluateSide(false);
    });
  });
  st.observer.observe(screen, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["class", "style"] });
  // Mudança de tamanho sem mutação (a mesa encolhe, fonte carrega, CSS muda):
  // ResizeObserver na mesa e, de garantia, uma conferência por segundo.
  if (typeof ResizeObserver === "function") {
    st.resizeObserver = new ResizeObserver(() => {
      if (side === st) evaluateSide(false);
    });
    st.resizeObserver.observe(screen);
  }
  st.geometryTimer = setInterval(() => {
    if (side !== st) return;
    // Na mesma conferência de 1s: lista vencida esconde já e pede outra (com folga).
    if (!freshSponsors() && !sponsorFetch && !document.hidden && Date.now() - lastSponsorAttempt >= SPONSOR_RETRY_MS) void refreshSponsors();
    evaluateSide(false);
  }, SIDE_GEOMETRY_CHECK_MS);
}

function refreshSide() {
  const screen = activeScreen();
  if (!screen || !wide()) return stopSide();
  // Passou direto de uma mesa para outra: o observador vai para a mesa nova.
  if (side && side.screen !== screen) return restartSide();
  if (side) evaluateSide(false);
  else void startSide();
}

let resizeTimer: ReturnType<typeof setTimeout> | null = null;
function onResize() {
  if (resizeTimer) clearTimeout(resizeTimer);
  resizeTimer = setTimeout(refreshSide, 150);
}

// ─── Ganchos no runtime legado ────────────────────────────────────────────

function wrapGlobal(
  name: "show" | "startGame" | "deal" | "renderOnlineGame" | "renderSponsorBanner" | "trpcMutation" | "openSponsorForm" | "loadAdminSponsors",
  make: (orig: AnyFn) => AnyFn,
) {
  const orig = window[name];
  if (typeof orig !== "function" || (orig as any).__ttSponsor) return;
  const wrapped = make(orig) as AnyFn & { __ttSponsor?: boolean };
  wrapped.__ttSponsor = true;
  window[name] = wrapped;
}

let installed = false;

export function installSponsorSlots(): void {
  if (installed) return;
  installed = true;

  wrapGlobal("show", orig => function (this: unknown, ...args: unknown[]) {
    const r = orig.apply(this, args);
    // Saiu da tela da partida durante a contagem: fecha sem começar nada.
    if (opening && args[0] !== opening.screen) cancelOpening();
    refreshSide();
    return r;
  });
  wrapGlobal("startGame", startGameWrapper);
  wrapGlobal("deal", dealWrapper);
  wrapGlobal("renderOnlineGame", renderOnlineWrapper);

  // Faixas antigas da mesa (topo, rodapé e lateral do online): saíram (W9).
  // Durante a partida só fica o carrossel lateral; nada é desenhado nem contado.
  wrapGlobal("renderSponsorBanner", () => function (...args: unknown[]) {
    const el = document.getElementById(String(args[0] ?? ""));
    if (el) {
      el.style.display = "none";
      el.replaceChildren();
    }
  });

  // Teclado não joga por baixo da contagem (1/2/3, T, E, F, Enter, Esc).
  window.addEventListener(
    "keydown",
    e => {
      if (opening && opening.screen === "game") {
        e.stopImmediatePropagation();
        e.preventDefault();
      }
    },
    true,
  );

  installPanelFields();
  onSocketCreated(hookSocket);
  void refreshSponsors();
  setInterval(() => {
    if (!document.hidden) void refreshSponsors();
  }, SPONSOR_CACHE_MS - 5_000);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) void refreshSponsors();
    refreshSide();
  });
  window.addEventListener("resize", onResize);
  addPanelHint();
  refreshSide();
}

/** Aviso no formulário do painel: onde o patrocinador vai aparecer. */
function addPanelHint() {
  // "Posição" e "Duração" só serviam às faixas antigas, que saíram.
  for (const id of ["sf-position", "sf-duration"]) {
    const label = document.getElementById(id)?.closest("label");
    if (label) label.style.display = "none";
  }
  const form = document.querySelector("#m-sponsor-form .sh-ttl");
  if (!form || document.getElementById("tt-sp-form-hint")) return;
  const hint = document.createElement("p");
  hint.id = "tt-sp-form-hint";
  hint.className = "tt-sp-form-hint";
  hint.textContent =
    "Basta a imagem e o link. Todo patrocinador ativo aparece na contagem do início da partida (\"Partida patrocinada por…\") e no carrossel lateral do computador; o clique abre o link numa aba nova. O plano define quantas vezes aparece: ouro 3x, prata 2x, bronze 1x. Valor, CNPJ/CPF, contato, pagamento e observações ficam só no painel.";
  form.insertAdjacentElement("afterend", hint);
}

// ─── Painel: dados do patrocinador ────────────────────────────────────────
// Campos internos (valor, CNPJ/CPF, plano, contato, pagamento, observações).
// Ficam só no painel; o servidor nunca manda para o jogo.

/** "1.500,00", "1500", "R$ 1.500,5" → centavos. Vazio → null. Inválido → NaN. */
export function parseBrlToCents(text: string): number | null {
  const raw = String(text ?? "").replace(/R\$|\s/g, "");
  if (!raw) return null;
  // Formato brasileiro: ponto = milhar, vírgula = centavos.
  const normalized = raw.includes(",") ? raw.replace(/\./g, "").replace(",", ".") : raw.replace(/\.(?=\d{3}(\D|$))/g, "");
  if (!/^\d+(\.\d{1,2})?$/.test(normalized)) return NaN;
  return Math.round(Number(normalized) * 100);
}

export function formatCentsBrl(cents: number | null | undefined): string {
  if (cents === null || cents === undefined || !Number.isFinite(cents)) return "";
  return (cents / 100).toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** CNPJ 00.000.000/0000-00 ou CPF 000.000.000-00 a partir dos dígitos. */
export function formatDocument(value: string | null | undefined): string {
  const d = normalizeDocument(String(value ?? ""));
  // CNPJ, também o alfanumérico (letras nas 12 primeiras posições).
  if (/^[0-9A-Z]{12}\d{2}$/.test(d)) return d.replace(/^(.{2})(.{3})(.{3})(.{4})(.{2})$/, "$1.$2.$3/$4-$5");
  if (/^\d{11}$/.test(d)) return d.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, "$1.$2.$3-$4");
  return d;
}

/** Tira pontuação e passa letras para maiúsculas (mesma regra do servidor). */
export function normalizeDocument(value: string): string {
  return value.replace(/[^0-9a-zA-Z]/g, "").toUpperCase();
}

/** Data de hoje (AAAA-MM-DD) no horário de Brasília, mesmo critério do servidor. */
export function brToday(now: number | Date = Date.now()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" })
    .format(typeof now === "number" ? new Date(now) : now);
}

/** Dias até a data de fim (AAAA-MM-DD), contando de hoje. */
export function daysUntil(endDate: string | null | undefined, today: string): number | null {
  if (!endDate) return null;
  const end = Date.parse(`${endDate}T00:00:00Z`);
  const now = Date.parse(`${today}T00:00:00Z`);
  if (!Number.isFinite(end) || !Number.isFinite(now)) return null;
  return Math.round((end - now) / 86_400_000);
}

export const EXPIRY_WARNING_DAYS = 7;

type PanelSponsor = SlotSponsor & {
  active?: boolean | number;
  endDate?: string | null;
  sponsorshipValueCents?: number | null;
  document?: string | null;
  contactName?: string | null;
  contactPhone?: string | null;
  contactEmail?: string | null;
  paymentStatus?: "pendente" | "pago" | null;
  notes?: string | null;
};

function field(labelText: string, input: HTMLElement): HTMLLabelElement {
  const label = document.createElement("label");
  label.append(`${labelText} `, input);
  return label;
}

function textInput(id: string, opts: { type?: string; placeholder?: string; max?: number; mode?: string } = {}) {
  const input = document.createElement("input");
  input.id = id;
  input.className = "la-input";
  input.type = opts.type ?? "text";
  if (opts.placeholder) input.placeholder = opts.placeholder;
  if (opts.max) input.maxLength = opts.max;
  if (opts.mode) input.inputMode = opts.mode;
  return input;
}

function select(id: string, options: Array<[string, string]>) {
  const el = document.createElement("select");
  el.id = id;
  el.className = "la-input la-select";
  for (const [value, text] of options) {
    const o = document.createElement("option");
    o.value = value;
    o.textContent = text;
    el.appendChild(o);
  }
  return el;
}

function addPanelFields() {
  const link = document.getElementById("sf-link")?.closest("label");
  if (!link || document.getElementById("tt-sp-extra")) return;
  const box = document.createElement("div");
  box.id = "tt-sp-extra";
  box.className = "tt-sp-extra";

  const notes = document.createElement("textarea");
  notes.id = "sf-notes";
  notes.className = "la-input";
  notes.rows = 2;
  notes.maxLength = 2000;
  notes.placeholder = "Anotações internas";

  const grid = (...items: HTMLElement[]) => {
    const g = document.createElement("div");
    g.className = "tt-sp-grid";
    g.append(...items);
    return g;
  };

  box.append(
    grid(
      field("Valor do patrocínio (R$)", textInput("sf-value", { placeholder: "Ex.: 1.500,00", max: 20, mode: "decimal" })),
      field("Plano", select("sf-plan", [["bronze", "Bronze (1x)"], ["prata", "Prata (2x)"], ["ouro", "Ouro (3x)"]])),
    ),
    grid(
      field("CNPJ ou CPF", textInput("sf-document", { placeholder: "Para nota ou recibo", max: 18 })),
      field("Pagamento", select("sf-payment", [["pendente", "Pendente"], ["pago", "Pago"]])),
    ),
    field("Contato (nome)", textInput("sf-contact-name", { max: 200 })),
    grid(
      field("Telefone", textInput("sf-contact-phone", { type: "tel", max: 40, placeholder: "(55) 99999-9999" })),
      field("E-mail", textInput("sf-contact-email", { type: "email", max: 200 })),
    ),
    field("Observações", notes),
  );
  link.insertAdjacentElement("afterend", box);
}

const val = (id: string) => (document.getElementById(id) as HTMLInputElement | null)?.value.trim() ?? "";
const setVal = (id: string, v: string) => {
  const el = document.getElementById(id) as HTMLInputElement | null;
  if (el) el.value = v;
};

function fillPanelFields(s: PanelSponsor | undefined) {
  setVal("sf-value", formatCentsBrl(s?.sponsorshipValueCents ?? null));
  setVal("sf-plan", s?.plan ?? "bronze");
  setVal("sf-document", formatDocument(s?.document));
  setVal("sf-payment", s?.paymentStatus ?? "pendente");
  setVal("sf-contact-name", s?.contactName ?? "");
  setVal("sf-contact-phone", s?.contactPhone ?? "");
  setVal("sf-contact-email", s?.contactEmail ?? "");
  setVal("sf-notes", s?.notes ?? "");
}

/** Lê o formulário. Devolve erro em texto se algo estiver fora do formato. */
export function readPanelFields(get: (id: string) => string): { data?: Record<string, unknown>; error?: string } {
  const cents = parseBrlToCents(get("sf-value"));
  if (Number.isNaN(cents)) return { error: "Valor do patrocínio inválido. Use, por exemplo, 1.500,00" };
  const doc = normalizeDocument(get("sf-document"));
  if (doc && !/^\d{11}$/.test(doc) && !/^[0-9A-Z]{12}\d{2}$/.test(doc)) return { error: "CNPJ ou CPF incompleto" };
  const email = get("sf-contact-email");
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { error: "E-mail do contato inválido" };
  const plan = get("sf-plan");
  const payment = get("sf-payment");
  return {
    data: {
      sponsorshipValueCents: cents,
      document: doc || null,
      plan: plan === "ouro" || plan === "prata" ? plan : "bronze",
      paymentStatus: payment === "pago" ? "pago" : "pendente",
      contactName: get("sf-contact-name") || null,
      contactPhone: get("sf-contact-phone") || null,
      contactEmail: email || null,
      notes: get("sf-notes") || null,
    },
  };
}

/** Patrocinadores ativos que vencem em até 7 dias (inclusive hoje). */
export function expiringSoon<T extends { endDate?: string | null; active?: boolean | number }>(list: T[], today: string): T[] {
  return list.filter(s => {
    if (!s.active) return false;
    const d = daysUntil(s.endDate, today);
    return d !== null && d >= 0 && d <= EXPIRY_WARNING_DAYS;
  });
}


/** Total de cliques por patrocinador; null quando as métricas não vieram. */
export function clicksFromMetrics(rows: unknown): Map<number, number> | null {
  if (!Array.isArray(rows)) return null;
  const clicks = new Map<number, number>();
  for (const r of rows as Array<{ sponsorId: number; eventType: string; total: number }>) {
    if (r?.eventType === "click") clicks.set(r.sponsorId, Number(r.total) || 0);
  }
  return clicks;
}

function brDate(iso: string) {
  const [y, m, d] = iso.split("-");
  return `${d}/${m}/${y}`;
}

async function annotateAdminList() {
  const list = document.getElementById("admin-sponsor-list");
  if (!list) return;
  const today = brToday();
  let lastAdminList: PanelSponsor[] = [];
  try {
    lastAdminList = ((await window.trpcQuery?.("sponsor.listAll")) as PanelSponsor[] | undefined) ?? [];
  } catch {
    return;
  }

  // Cliques de sempre, por patrocinador (a aba Métricas já soma por período).
  // Se a consulta falhar, a linha diz "indisponível", e não zero.
  const clicks = clicksFromMetrics(await window.trpcQuery?.("sponsor.metrics").then((r: unknown) => r, () => null));

  for (const s of lastAdminList) {
    const btn = list.querySelector(`button[onclick="editSponsor(${s.id})"]`);
    const row = btn?.closest<HTMLElement>("div[style*='border-radius:10px']");
    const meta = row?.querySelector<HTMLElement>("div[style*='flex:1'] > div:nth-child(2)");
    if (!row || !meta || row.querySelector(".tt-sp-row-extra")) continue;
    // "Topo/Rodapé" e "8s" eram das faixas antigas.
    meta.textContent = (meta.textContent ?? "").replace(/^(Topo|Rodapé) • /, "").replace(/ • \d+s/, "");
    const extra = document.createElement("div");
    extra.className = "tt-sp-row-extra";
    const plan = { ouro: "Ouro", prata: "Prata", bronze: "Bronze" }[s.plan ?? "bronze"] ?? "Bronze";
    const parts = [
      plan,
      s.sponsorshipValueCents != null ? `R$ ${formatCentsBrl(s.sponsorshipValueCents)}` : "",
      s.paymentStatus === "pago" ? "Pago" : "Pagamento pendente",
      clicks ? `${(clicks.get(s.id) ?? 0).toLocaleString("pt-BR")} cliques` : "cliques indisponíveis",
      s.contactName ? `Contato: ${s.contactName}` : "",
    ].filter(Boolean);
    extra.textContent = parts.join(" • ");
    if (s.paymentStatus !== "pago") extra.classList.add("pendente");
    meta.insertAdjacentElement("afterend", extra);
  }

  // Aviso no topo: patrocínios que vencem em até 7 dias.
  document.getElementById("tt-sp-expiring")?.remove();
  const soon = expiringSoon(lastAdminList, today);
  if (soon.length) {
    const warn = document.createElement("div");
    warn.id = "tt-sp-expiring";
    warn.className = "tt-sp-expiring";
    warn.setAttribute("role", "status");
    const items = soon
      .map(s => {
        const d = daysUntil(s.endDate, today)!;
        return `${s.name} (${d === 0 ? "vence hoje" : `vence em ${d} ${d === 1 ? "dia" : "dias"}`}, ${brDate(s.endDate!)})`;
      })
      .join("; ");
    warn.textContent = `⚠️ Renovar: ${items}.`;
    list.insertAdjacentElement("beforebegin", warn);
  }
}

function installPanelFields() {
  addPanelFields();
  // "Posição" e "Duração" só serviam às faixas antigas, que saíram.
  for (const id of ["sf-position", "sf-duration"]) {
    const label = document.getElementById(id)?.closest("label");
    if (label) label.style.display = "none";
  }

  // Abrir o formulário: preenche (editar) ou limpa (novo).
  wrapGlobal("openSponsorForm", orig => function (this: unknown, ...args: unknown[]) {
    const r = orig.apply(this, args);
    fillPanelFields(args[0] as PanelSponsor | undefined);
    return r;
  });

  // Salvar: manda os dados internos junto com o resto do cadastro.
  wrapGlobal("trpcMutation", orig => function (this: unknown, ...args: unknown[]) {
    const [path, payload] = args as [string, Record<string, unknown> | undefined];
    const formOpen = !!document.getElementById("tt-sp-extra") && !document.getElementById("m-sponsor-form")?.classList.contains("hidden");
    if ((path === "sponsor.create" || path === "sponsor.update") && payload && formOpen) {
      const { data, error } = readPanelFields(val);
      if (error) return Promise.reject(new Error(error));
      args = [path, { ...payload, ...data }, ...args.slice(2)];
    }
    const r = orig.apply(this, args);
    // Mudou patrocinador: o jogo deste aparelho busca a lista de novo.
    if (typeof path === "string" && path.startsWith("sponsor.") && path !== "sponsor.trackEvent") {
      Promise.resolve(r).then(invalidateSponsors, () => {});
    }
    return r;
  });

  // Lista do painel: completa cada linha e avisa o que vence.
  wrapGlobal("loadAdminSponsors", orig => function (this: unknown, ...args: unknown[]) {
    const r = Promise.resolve(orig.apply(this, args));
    return r.then(v => {
      void annotateAdminList();
      return v;
    });
  });
}
