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
  plan?: "ouro" | "prata" | "bronze" | null;
};

/** Quantas vezes cada plano aparece a cada volta do rodízio. */
export const PLAN_WEIGHT = { ouro: 3, prata: 2, bronze: 1 } as const;

/**
 * Rodízio com peso pelo plano, intercalado: ouro A, prata B, bronze C
 * vira A, B, C, A, B, A (A aparece 3x, B 2x, C 1x por volta).
 */
export function weightedOrder<T extends { plan?: string | null }>(list: T[]): T[] {
  const w = (s: T) => PLAN_WEIGHT[(s.plan as keyof typeof PLAN_WEIGHT) ?? "bronze"] ?? 1;
  const rounds = Math.max(0, ...list.map(w));
  const out: T[] = [];
  for (let r = 0; r < rounds; r++) for (const s of list) if (w(s) > r) out.push(s);
  return out;
}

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
    trpcQuery?: AnyFn;
    openSponsorForm?: AnyFn;
    loadAdminSponsors?: AnyFn;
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
  const unique = await loadSponsors();
  const list = weightedOrder(unique);
  if (!list.length || !isGameScreenOn() || !wide()) return stopSide();
  const el = sideEl();
  const slot = el.querySelector<HTMLElement>(".tt-sp-side-slot")!;
  const dots = el.querySelector<HTMLElement>(".tt-sp-dots")!;
  const showAt = (i: number) => {
    sideIdx = i;
    const s = list[i];
    slot.replaceChildren(sponsorMedia(s, "tt-sp-side-card"));
    dots.replaceChildren(
      ...unique.map(u => {
        const d = document.createElement("span");
        if (u.id === s.id) d.className = "on";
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
  const list = weightedOrder(await loadSponsors());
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
  name: "show" | "startGame" | "renderSponsorBanner" | "trpcMutation" | "trpcQuery" | "openSponsorForm" | "loadAdminSponsors",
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

  installPanelFields();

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
  const d = String(value ?? "").replace(/\D/g, "");
  if (d.length === 14) return d.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, "$1.$2.$3/$4-$5");
  if (d.length === 11) return d.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, "$1.$2.$3-$4");
  return d;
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
      field("CNPJ ou CPF", textInput("sf-document", { placeholder: "Para nota ou recibo", max: 18, mode: "numeric" })),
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
  const doc = get("sf-document").replace(/\D/g, "");
  if (doc && doc.length !== 11 && doc.length !== 14) return { error: "CNPJ ou CPF incompleto" };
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

let lastAdminList: PanelSponsor[] = [];

function brDate(iso: string) {
  const [y, m, d] = iso.split("-");
  return `${d}/${m}/${y}`;
}

async function annotateAdminList() {
  const list = document.getElementById("admin-sponsor-list");
  if (!list) return;
  const today = new Date().toISOString().slice(0, 10);

  // Cliques de sempre, por patrocinador (a aba Métricas já soma por período).
  const clicks = new Map<number, number>();
  try {
    const rows = (await window.trpcQuery?.("sponsor.metrics")) as Array<{ sponsorId: number; eventType: string; total: number }> | undefined;
    for (const r of rows ?? []) if (r.eventType === "click") clicks.set(r.sponsorId, Number(r.total) || 0);
  } catch {
    /* sem métricas, segue sem o número */
  }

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
      `${(clicks.get(s.id) ?? 0).toLocaleString("pt-BR")} cliques`,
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
    if ((path === "sponsor.create" || path === "sponsor.update") && payload && document.getElementById("tt-sp-extra")) {
      const { data, error } = readPanelFields(val);
      if (error) return Promise.reject(new Error(error));
      args = [path, { ...payload, ...data }, ...args.slice(2)];
    }
    return orig.apply(this, args);
  });

  // Lista do painel: guarda o que veio e completa cada linha.
  wrapGlobal("trpcQuery", orig => function (this: unknown, ...args: unknown[]) {
    const r = orig.apply(this, args);
    if (args[0] === "sponsor.listAll" && r && typeof (r as Promise<unknown>).then === "function") {
      (r as Promise<PanelSponsor[]>).then(list => {
        if (Array.isArray(list)) lastAdminList = list;
      }, () => {});
    }
    return r;
  });
  wrapGlobal("loadAdminSponsors", orig => function (this: unknown, ...args: unknown[]) {
    const r = Promise.resolve(orig.apply(this, args));
    return r.then(v => {
      void annotateAdminList();
      return v;
    });
  });
}
