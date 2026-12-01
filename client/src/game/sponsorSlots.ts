// Espaços de patrocinador do Truco Tchê.
//
// Dois lugares, alimentados pelos patrocinadores ativos do painel
// (sponsor.listActive), com exibição e clique contados em sponsor.trackEvent:
//   1. Início da partida: "Partida patrocinada por …" com contagem 5, 4, 3, 2, 1.
//      No online o servidor segura o relógio da vez até o fim da contagem.
//   2. Computador: carrossel na lateral direita da mesa, trocando a cada 25s.
// Durante a partida não há outro anúncio além do carrossel lateral.
//
// Fica num módulo próprio (em vez de mexer no game-runtime.js e no
// legacyMarkup.ts) para não brigar com o layout novo da mesa: os elementos são
// criados aqui e o runtime legado só é "envolvido" pelas funções globais.

import "./sponsorSlots.css";

export type SlotSponsor = {
  id: number;
  name: string;
  mediaUrl: string;
  mediaType?: "image" | "video" | null;
  linkUrl?: string | null;
};

export const SIDE_CAROUSEL_MS = 25_000;
export const COUNTDOWN_SECONDS = 5;
export const SIDE_MIN_WIDTH = 1200;

type EventType = "impression" | "click";
type AnyFn = (...args: any[]) => any;

declare global {
  interface Window {
    loadSponsorsForGame?: () => Promise<SlotSponsor[]>;
    trackSponsorEvent?: (sponsorId: number, eventType: EventType) => void;
    show?: AnyFn;
    startGame?: AnyFn;
    renderSponsorBanner?: AnyFn;
    trpcMutation?: AnyFn;
    openSponsorForm?: AnyFn;
    sio?: { on: (event: string, cb: AnyFn) => void } | null;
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

/** Patrocinadores que dá para mostrar: com mídia https válida. */
export function usableSponsors(list: unknown): SlotSponsor[] {
  if (!Array.isArray(list)) return [];
  return list.filter(
    (s): s is SlotSponsor => !!s && typeof s.id === "number" && !!safeHttpsUrl(s.mediaUrl),
  );
}

/** Rodízio: devolve o próximo índice depois de `last` (começa no 0). */
export function nextIndex(length: number, last: number | null): number {
  if (length <= 0) return -1;
  if (last === null || last < 0) return 0;
  return (last + 1) % length;
}

/**
 * Contagem regressiva com relógio injetável (para teste).
 * Chama onTick(5..1) e depois onDone uma única vez. Devolve um cancelador.
 */
export function runCountdown(
  seconds: number,
  onTick: (n: number) => void,
  onDone: () => void,
  timers: { setTimeout: (fn: () => void, ms: number) => unknown; clearTimeout: (id: any) => void } = {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: id => clearTimeout(id),
  },
): () => void {
  let left = Math.max(0, Math.floor(seconds));
  let handle: unknown = null;
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    onDone();
  };
  const step = () => {
    if (finished) return;
    if (left <= 0) return finish();
    onTick(left);
    left -= 1;
    handle = timers.setTimeout(step, 1000);
  };
  step();
  return () => {
    if (handle !== null) timers.clearTimeout(handle);
    finish();
  };
}

// ─── DOM ──────────────────────────────────────────────────────────────────

function track(id: number, type: EventType) {
  try {
    window.trackSponsorEvent?.(id, type);
  } catch {
    /* métrica não pode derrubar o jogo */
  }
}

async function loadSponsors(): Promise<SlotSponsor[]> {
  try {
    return usableSponsors(await window.loadSponsorsForGame?.());
  } catch {
    return [];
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
  const src = safeHttpsUrl(s.mediaUrl);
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

function isGameScreenOn(): boolean {
  return !!document.querySelector("#game.on, #online-game.on");
}

function wide(): boolean {
  return window.matchMedia(`(min-width:${SIDE_MIN_WIDTH}px)`).matches;
}

// 1. Carrossel lateral (computador) ───────────────────────────────────────

let sideTimer: ReturnType<typeof setInterval> | null = null;
let sideIdx: number | null = null;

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

function sideFits(el: HTMLElement): boolean {
  const screen = document.querySelector<HTMLElement>("#game.on, #online-game.on");
  if (!screen) return false;
  const panel = el.getBoundingClientRect();
  const parts = Array.from(screen.querySelectorAll<HTMLElement>(TABLE_PARTS))
    .filter(p => !el.contains(p))
    .map(p => p.getBoundingClientRect());
  return sideHasRoom(panel, parts);
}

function stopSide() {
  if (sideTimer) clearInterval(sideTimer);
  sideTimer = null;
  document.getElementById("tt-sponsor-side")?.classList.remove("on");
}

async function startSide() {
  if (!isGameScreenOn() || !wide()) return stopSide();
  if (sideTimer) return; // já rodando
  const list = await loadSponsors();
  if (!list.length || !isGameScreenOn() || !wide()) return stopSide();
  const el = sideEl();
  const slot = el.querySelector<HTMLElement>(".tt-sp-side-slot")!;
  const dots = el.querySelector<HTMLElement>(".tt-sp-dots")!;
  const showAt = (i: number) => {
    sideIdx = i;
    const s = list[i];
    slot.replaceChildren(sponsorMedia(s, "tt-sp-side-card"));
    dots.replaceChildren(
      ...list.map((_, j) => {
        const d = document.createElement("span");
        if (j === i) d.className = "on";
        return d;
      }),
    );
    track(s.id, "impression");
  };
  // Mede com o painel no lugar (invisível) antes de mostrar.
  el.classList.add("on", "measuring");
  const fits = sideFits(el);
  el.classList.remove("measuring");
  if (!fits) return stopSide();
  showAt(nextIndex(list.length, sideIdx));
  sideTimer = setInterval(() => {
    if (!isGameScreenOn() || !wide()) return stopSide();
    el.classList.add("measuring");
    const stillFits = sideFits(el);
    el.classList.remove("measuring");
    if (!stillFits) return stopSide();
    if (list.length > 1) showAt(nextIndex(list.length, sideIdx));
  }, SIDE_CAROUSEL_MS);
}

function refreshSide() {
  if (isGameScreenOn() && wide()) void startSide();
  else stopSide();
}

let resizeTimer: ReturnType<typeof setTimeout> | null = null;
function onResize() {
  if (resizeTimer) clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    stopSide();
    refreshSide();
  }, 300);
}

// 2. Contagem na abertura da mesa ─────────────────────────────────────────

let openingIdx: number | null = null;
let cancelCountdown: (() => void) | null = null;

async function showOpeningCountdown(after: () => void, seconds = COUNTDOWN_SECONDS): Promise<void> {
  const list = await loadSponsors();
  if (!list.length) return after();
  cancelCountdown?.();
  openingIdx = nextIndex(list.length, openingIdx);
  const s = list[openingIdx];

  const ov = document.createElement("div");
  ov.id = "tt-sponsor-countdown";
  ov.className = "tt-sp-count";
  ov.setAttribute("role", "dialog");
  ov.setAttribute("aria-live", "polite");
  const box = document.createElement("div");
  box.className = "tt-sp-count-box";
  const ttl = document.createElement("div");
  ttl.className = "tt-sp-count-ttl";
  ttl.textContent = `Partida patrocinada por ${s.name}`;
  const num = document.createElement("div");
  num.className = "tt-sp-count-num";
  const sub = document.createElement("div");
  sub.className = "tt-sp-count-sub";
  sub.textContent = "A partida começa em instantes";
  box.append(ttl, sponsorMedia(s, "tt-sp-count-card"), num, sub);
  ov.appendChild(box);
  document.body.appendChild(ov);
  track(s.id, "impression");

  cancelCountdown = runCountdown(
    seconds,
    n => {
      num.textContent = String(n);
      num.classList.remove("pop");
      void num.offsetWidth;
      num.classList.add("pop");
    },
    () => {
      cancelCountdown = null;
      ov.remove();
      after();
    },
  );
}

// ─── Ganchos no runtime legado ────────────────────────────────────────────

function wrapGlobal(
  name: "show" | "startGame" | "renderSponsorBanner" | "trpcMutation" | "openSponsorForm",
  make: (orig: AnyFn) => AnyFn) {
  const orig = window[name];
  if (typeof orig !== "function" || (orig as any).__ttSponsor) return;
  const wrapped = make(orig) as AnyFn & { __ttSponsor?: boolean };
  wrapped.__ttSponsor = true;
  window[name] = wrapped;
}

const hookedSockets = new WeakSet<object>();

/** Segundos da contagem mandados pelo servidor (0 = sem patrocinador). */
export function countdownSecondsFrom(data: unknown): number {
  const ms = Number((data as { sponsorCountdownMs?: unknown } | null)?.sponsorCountdownMs);
  return Number.isFinite(ms) && ms > 0 ? Math.round(ms / 1000) : 0;
}

function hookSocket() {
  const sio = window.sio;
  if (!sio || typeof sio.on !== "function" || hookedSockets.has(sio)) return;
  hookedSockets.add(sio);
  // Mesa online abriu: o servidor diz quanto tempo segura a primeira vez.
  sio.on("game_started", (data: unknown) => {
    const seconds = countdownSecondsFrom(data);
    if (seconds > 0) void showOpeningCountdown(() => {}, seconds);
  });
}

let installed = false;

export function installSponsorSlots(): void {
  if (installed) return;
  installed = true;

  wrapGlobal("show", orig => function (this: unknown, ...args: unknown[]) {
    const r = orig.apply(this, args);
    refreshSide();
    return r;
  });

  // Mesa contra o computador: a contagem vem antes, depois começa a partida.
  wrapGlobal("startGame", orig => function (this: unknown, ...args: unknown[]) {
    let logged = false;
    try {
      logged = !!JSON.parse(localStorage.getItem("truco_local_user") || "null");
    } catch {
      logged = false;
    }
    if (!logged) return orig.apply(this, args); // o runtime pede login
    void showOpeningCountdown(() => orig.apply(this, args));
  });

  // Faixas antigas da mesa (topo, rodapé e lateral do online): saíram (W9).
  // Durante a partida só fica o carrossel lateral; nada é desenhado nem contado.
  wrapGlobal("renderSponsorBanner", () => function (...args: unknown[]) {
    const el = document.getElementById(String(args[0] ?? ""));
    if (el) {
      el.style.display = "none";
      el.replaceChildren();
    }
  });

  installSponsorValueField();

  hookSocket();
  setInterval(hookSocket, 2000);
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
    "Basta a imagem e o link. Todo patrocinador ativo aparece na contagem do início da partida (\"Partida patrocinada por…\") e no carrossel lateral do computador. O clique abre o link numa aba nova.";
  form.insertAdjacentElement("afterend", hint);
}

// ─── Valor do patrocínio (painel) ─────────────────────────────────────────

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

function installSponsorValueField() {
  const link = document.getElementById("sf-link")?.closest("label");
  if (link && !document.getElementById("sf-value")) {
    const label = document.createElement("label");
    label.textContent = "Valor do patrocínio (R$) ";
    const input = document.createElement("input");
    input.id = "sf-value";
    input.className = "la-input";
    input.type = "text";
    input.inputMode = "decimal";
    input.placeholder = "Ex.: 1.500,00";
    input.maxLength = 20;
    label.appendChild(input);
    link.insertAdjacentElement("afterend", label);
  }

  // Abrir o formulário: preenche (editar) ou limpa (novo).
  wrapGlobal("openSponsorForm", orig => function (this: unknown, ...args: unknown[]) {
    const r = orig.apply(this, args);
    const input = document.getElementById("sf-value") as HTMLInputElement | null;
    const sponsor = args[0] as { sponsorshipValueCents?: number | null } | undefined;
    if (input) input.value = formatCentsBrl(sponsor?.sponsorshipValueCents ?? null);
    return r;
  });

  // Salvar: manda o valor junto com o resto do cadastro.
  wrapGlobal("trpcMutation", orig => function (this: unknown, ...args: unknown[]) {
    const [path, payload] = args as [string, Record<string, unknown> | undefined];
    if ((path === "sponsor.create" || path === "sponsor.update") && payload) {
      const input = document.getElementById("sf-value") as HTMLInputElement | null;
      if (input) {
        const cents = parseBrlToCents(input.value);
        if (Number.isNaN(cents)) {
          return Promise.reject(new Error("Valor do patrocínio inválido. Use, por exemplo, 1.500,00"));
        }
        args = [path, { ...payload, sponsorshipValueCents: cents }, ...args.slice(2)];
      }
    }
    return orig.apply(this, args);
  });
}
