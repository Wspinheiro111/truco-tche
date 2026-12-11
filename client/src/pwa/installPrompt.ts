// Convite para instalar o Truco Meu Galo como app (PWA).
// Android/Chrome: guarda o evento beforeinstallprompt e mostra um botão próprio
// que abre a instalação na hora. iPhone/iPad: o Safari não tem esse evento, então
// mostra o passo a passo (Compartilhar > Adicionar à Tela de Início); dentro de
// apps como Instagram ou Facebook, primeiro pede para abrir no Safari.
// Não aparece se o app já está instalado, e se a pessoa fechar, só volta depois
// de alguns dias (em todas as abas).
//
// A regra de quando mostrar fica em createInstallController (sem DOM, testável);
// o desenho do convite fica em createDomInstallView.

export const INSTALL_SNOOZE_KEY = "truco_pwa_install_snooze_until";
export const INSTALL_SNOOZE_DAYS = 7;
export const SHOW_DELAY_MS = 2500;
const DAY_MS = 24 * 60 * 60 * 1000;
const BANNER_ID = "tt-install";

export type InstallPlatform = "ios" | "other";
/**
 * safari: Safari do iOS; other-browser: Chrome/Firefox/Edge no iOS; in-app: navegador embutido conhecido;
 * unknown: não dá pra afirmar que é o Safari (WebView de app não catalogado).
 */
export type IosBrowser = "safari" | "other-browser" | "in-app" | "unknown";
export type InstallBannerKind = "android" | "ios-safari" | "ios-other-browser" | "ios-in-app" | "ios-unknown";

/** Menor altura em que o convite ainda é usável; abaixo disso ele espera escondido. */
export const MIN_BANNER_HEIGHT = 96;

export interface InstallPromptEventLike {
  preventDefault(): void;
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

type StorageLike = { getItem(key: string): string | null; setItem(key: string, value: string): void };

export function detectInstallPlatform(userAgent: string, maxTouchPoints = 0): InstallPlatform {
  if (/iPad|iPhone|iPod/i.test(userAgent)) return "ios";
  // iPadOS se apresenta como Mac, mas tem tela de toque.
  if (/Macintosh/i.test(userAgent) && maxTouchPoints > 1) return "ios";
  return "other";
}

export function detectIosBrowser(userAgent: string): IosBrowser {
  // Navegadores embutidos (Instagram, Facebook, Messenger, TikTok, LINE, Snapchat, app do Google,
  // Pinterest, LinkedIn) não oferecem "Adicionar à Tela de Início".
  if (/Instagram|FBAN|FBAV|FB_IAB|FBIOS|Messenger|musical_ly|BytedanceWebview|TikTok|Line\/|Snapchat|GSA\/|Pinterest|LinkedInApp/i.test(userAgent)) {
    return "in-app";
  }
  if (/CriOS|FxiOS|EdgiOS|OPiOS|OPT\//i.test(userAgent)) return "other-browser";
  // O Safari sempre traz "Version/x" e "Safari/x"; WebViews de apps não catalogados costumam não trazer.
  if (/Version\/[\d.]+.*Safari\//.test(userAgent)) return "safari";
  return "unknown";
}

export interface BannerBox {
  /** Distância do fundo da tela em px; 0 = posição padrão do CSS. */
  bottom: number;
  /** Altura máxima em px: exatamente o espaço que sobra, sem mínimo artificial. */
  maxHeight: number;
  /** false quando o espaço é menor que MIN_BANNER_HEIGHT: o convite espera escondido. */
  fits: boolean;
}

/** Onde o convite cabe, dada a altura da janela e o topo da barra de baixo da Home (null se não houver). */
export function computeBannerBox(viewportHeight: number, navTop: number | null): BannerBox {
  const covers = navTop !== null && navTop < viewportHeight;
  const bottom = covers ? Math.round(viewportHeight - navTop + 10) : 0;
  const maxHeight = Math.max(0, Math.floor(covers ? viewportHeight - bottom - 12 : viewportHeight - 24));
  return { bottom, maxHeight, fits: maxHeight >= MIN_BANNER_HEIGHT };
}

export function iosDeviceLabel(userAgent: string): "iPad" | "iPhone" {
  return /iPad|Macintosh/i.test(userAgent) ? "iPad" : "iPhone";
}

export function isRunningStandalone(win: Pick<Window, "matchMedia" | "navigator">): boolean {
  const nav = win.navigator as Navigator & { standalone?: boolean };
  if (nav.standalone === true) return true;
  try {
    return win.matchMedia("(display-mode: standalone)").matches
      || win.matchMedia("(display-mode: fullscreen)").matches;
  } catch {
    return false;
  }
}

export function isInstallSnoozed(storage: StorageLike | null, now = Date.now()): boolean {
  if (!storage) return false;
  try {
    const until = Number(storage.getItem(INSTALL_SNOOZE_KEY) || 0);
    return Number.isFinite(until) && until > now;
  } catch {
    return false;
  }
}

export function snoozeInstall(storage: StorageLike | null, now = Date.now(), days = INSTALL_SNOOZE_DAYS): void {
  if (!storage) return;
  try {
    storage.setItem(INSTALL_SNOOZE_KEY, String(now + days * DAY_MS));
  } catch {
    // armazenamento bloqueado (aba privada): o controlador lembra em memória.
  }
}

// ── Regra de quando mostrar (sem DOM) ─────────────────────────────────────────

export interface InstallView {
  show(kind: InstallBannerKind, actions: { install(): void; dismiss(): void }): void;
  setHidden(hidden: boolean): void;
  remove(): void;
  isShown(): boolean;
}

export interface InstallEnv {
  platform: InstallPlatform;
  iosBrowser: IosBrowser;
  isTouch: boolean;
  isStandalone(): boolean;
  storage: StorageLike | null;
  now(): number;
  homeVisible(): boolean;
  schedule(fn: () => void, ms: number): void;
  view: InstallView;
}

export interface InstallController {
  /** Liga o convite. Devolve false quando não se aplica (já instalado, computador). */
  start(): boolean;
  onBeforeInstallPrompt(event: InstallPromptEventLike): void;
  onAppInstalled(): void;
  /** A Home apareceu, sumiu, foi trocada ou a tela mudou de tamanho. */
  onHomeChange(): void;
  /** Outra aba mexeu no armazenamento. */
  onStorageChange(key: string | null): void;
}

export function createInstallController(env: InstallEnv): InstallController {
  let active = false;
  let deferred: InstallPromptEventLike | null = null;
  let memorySnoozeUntil = 0;
  let installed = false;
  /** Convite que já devia estar na tela, mas espera a pessoa sair da tela cheia. */
  let pending: InstallBannerKind | null = null;

  const snoozed = (): boolean => memorySnoozeUntil > env.now() || isInstallSnoozed(env.storage, env.now());

  const snooze = (): void => {
    const now = env.now();
    memorySnoozeUntil = now + INSTALL_SNOOZE_DAYS * DAY_MS;
    snoozeInstall(env.storage, now);
  };

  // Remoção definitiva (instalou, recusou ou descanso ativo). A tela cheia só esconde.
  const removeForGood = (): void => {
    pending = null;
    env.view.remove();
  };

  const sync = (): void => {
    if (!env.view.isShown()) {
      // Saiu da tela cheia: mostra o convite que ficou esperando.
      if (pending && !env.isStandalone()) show(pending);
      return;
    }
    if (installed || snoozed()) {
      removeForGood();
      return;
    }
    // Só na tela inicial, nunca por cima de uma partida, e escondido (não removido) na tela cheia.
    env.view.setHidden(env.isStandalone() || !env.homeVisible());
  };

  const dismiss = (): void => {
    snooze();
    removeForGood();
  };

  const install = (): void => {
    const promptEvent = deferred;
    deferred = null; // o evento só pode ser usado uma vez
    removeForGood();
    if (!promptEvent) return;
    promptEvent.prompt()
      .then(() => promptEvent.userChoice)
      .then(choice => { if (choice.outcome !== "accepted") snooze(); })
      .catch(() => { /* navegador recusou abrir de novo: tenta numa próxima visita */ });
  };

  function show(kind: InstallBannerKind): void {
    if (!active || installed || env.view.isShown() || snoozed()) return;
    if (kind === "android" && !deferred) return;
    if (env.isStandalone()) {
      pending = kind; // tela cheia agora: guarda para quando sair
      return;
    }
    pending = null;
    env.view.show(kind, { install, dismiss });
    sync();
  }

  const iosKind = (): InstallBannerKind => {
    switch (env.iosBrowser) {
      case "in-app": return "ios-in-app";
      case "other-browser": return "ios-other-browser";
      case "unknown": return "ios-unknown";
      default: return "ios-safari";
    }
  };

  return {
    start() {
      // Convite só no celular/tablet; no computador o Chrome mantém o ícone dele na barra.
      // Aberto já como app (standalone/tela cheia desde o início): não liga.
      if (active || env.isStandalone() || !env.isTouch) return false;
      active = true;
      if (env.platform === "ios") env.schedule(() => show(iosKind()), SHOW_DELAY_MS);
      return true;
    },
    onBeforeInstallPrompt(event) {
      if (!active || installed || snoozed()) return; // deixa o navegador seguir o padrão dele
      event.preventDefault();
      deferred = event;
      env.schedule(() => show("android"), SHOW_DELAY_MS);
    },
    onAppInstalled() {
      installed = true;
      deferred = null;
      removeForGood();
    },
    onHomeChange: sync,
    onStorageChange(key) {
      if (key === null || key === INSTALL_SNOOZE_KEY) sync();
    },
  };
}

// ── Desenho do convite (DOM) ──────────────────────────────────────────────────

const SHARE_ICON = `<svg aria-hidden="true" focusable="false" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><path d="M8 7l4-4 4 4"/><path d="M5 11v8a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-8"/></svg>`;
const ADD_ICON = `<svg aria-hidden="true" focusable="false" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="3" y="3" width="18" height="18" rx="4"/><path d="M12 8v8M8 12h8"/></svg>`;
const MORE_ICON = `<svg aria-hidden="true" focusable="false" viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></svg>`;

const STYLE = `
#${BANNER_ID}{position:fixed;left:50%;bottom:calc(.75rem + env(safe-area-inset-bottom,0px));transform:translateX(-50%);
  width:min(26rem,calc(100% - 1.5rem));max-height:calc(100dvh - 1.5rem);overflow-y:auto;overscroll-behavior:contain;
  z-index:280;box-sizing:border-box;
  background:linear-gradient(160deg,#1b4a24,#123919);color:#f6ecd2;border:1px solid rgba(218,165,32,.65);
  border-radius:14px;box-shadow:0 10px 30px rgba(0,0,0,.45);padding:.85rem .95rem .9rem;
  font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;animation:ttInstallIn .28s ease-out}
#${BANNER_ID}[hidden]{display:none}
#${BANNER_ID} .tti-title{font-family:Cinzel,Georgia,serif;font-weight:900;font-size:1rem;color:#f0c040;margin:0 0 .15rem;padding-right:2.2rem}
#${BANNER_ID} .tti-text{font-size:.82rem;line-height:1.35;margin:0;color:#efe3c4}
#${BANNER_ID} .tti-close{position:absolute;top:.35rem;right:.4rem;width:2.25rem;height:2.25rem;border:0;background:transparent;
  color:#efe3c4;font-size:1.15rem;line-height:1;cursor:pointer;border-radius:50%}
#${BANNER_ID} .tti-close:focus-visible,#${BANNER_ID} .tti-btn:focus-visible{outline:2px solid #f0c040;outline-offset:2px}
#${BANNER_ID} .tti-btn{display:block;width:100%;margin-top:.7rem;padding:.7rem 1rem;border:0;border-radius:10px;cursor:pointer;
  background:linear-gradient(180deg,#f0c040,#b8860b);color:#1a1208;font-weight:800;font-size:.95rem;letter-spacing:.01em}
#${BANNER_ID} .tti-btn.tti-soft{background:rgba(255,255,255,.12);color:#f6ecd2;border:1px solid rgba(255,255,255,.25)}
#${BANNER_ID} ol{margin:.55rem 0 0;padding:0;list-style:none;display:grid;gap:.4rem}
#${BANNER_ID} li{display:flex;align-items:flex-start;gap:.45rem;font-size:.84rem;line-height:1.3}
#${BANNER_ID} li b{color:#f0c040}
#${BANNER_ID} .tti-num{flex:0 0 1.35rem;height:1.35rem;border-radius:50%;background:#f0c040;color:#1a1208;font-weight:800;
  font-size:.75rem;display:inline-flex;align-items:center;justify-content:center}
#${BANNER_ID} .tti-ico{display:inline-flex;vertical-align:middle;color:#7fb2ff}
@keyframes ttInstallIn{from{opacity:0;transform:translate(-50%,12px)}to{opacity:1;transform:translate(-50%,0)}}
@media (prefers-reduced-motion: reduce){#${BANNER_ID}{animation:none}}
`;

const step = (n: number, html: string): string =>
  `<li><span class="tti-num" aria-hidden="true">${n}</span><span>${html}</span></li>`;

function bannerHtml(kind: InstallBannerKind, device: "iPhone" | "iPad"): string {
  const close = `<button type="button" class="tti-close" aria-label="Fechar o convite de instalar">✕</button>`;
  if (kind === "android") {
    return `${close}
      <p class="tti-title" id="${BANNER_ID}-title">Instala o Truco Meu Galo</p>
      <p class="tti-text">Fica na tela do celular e abre direto, igual a um app. Sem procurar nos três pontinhos.</p>
      <button type="button" class="tti-btn" data-tti="install">Instalar o Truco Meu Galo</button>`;
  }
  if (kind === "ios-in-app") {
    return `${close}
      <p class="tti-title" id="${BANNER_ID}-title">Instala o Truco Meu Galo no ${device}</p>
      <p class="tti-text">Aqui dentro deste app não dá pra instalar. Abre o jogo no Safari:</p>
      <ol>
        ${step(1, `Toca no menu <span class="tti-ico">${MORE_ICON}</span> deste app (em cima ou embaixo)`)}
        ${step(2, `Escolhe <b>Abrir no Safari</b> (ou Abrir no navegador)`)}
        ${step(3, `No Safari, este convite mostra o resto do passo a passo`)}
      </ol>
      <button type="button" class="tti-btn tti-soft" data-tti="ok">Entendi</button>`;
  }
  if (kind === "ios-unknown") {
    return `${close}
      <p class="tti-title" id="${BANNER_ID}-title">Instala o Truco Meu Galo no ${device}</p>
      <p class="tti-text">A instalação funciona pelo Safari. Se não estiveres nele:</p>
      <ol>
        ${step(1, `Se este jogo abriu dentro de outro app, toca no menu <span class="tti-ico">${MORE_ICON}</span> desse app e escolhe <b>Abrir no Safari</b>`)}
        ${step(2, `No Safari, toca em <b>Compartilhar</b> <span class="tti-ico">${SHARE_ICON}</span> (ou antes no menu ao lado do endereço)`)}
        ${step(3, `Toca em <b>Adicionar à Tela de Início</b> <span class="tti-ico">${ADD_ICON}</span>`)}
      </ol>
      <button type="button" class="tti-btn tti-soft" data-tti="ok">Entendi</button>`;
  }
  if (kind === "ios-other-browser") {
    return `${close}
      <p class="tti-title" id="${BANNER_ID}-title">Instala o Truco Meu Galo no ${device}</p>
      <p class="tti-text">Fica na tela de início e abre direto, igual a um app.</p>
      <ol>
        ${step(1, `Toca em <b>Compartilhar</b> <span class="tti-ico">${SHARE_ICON}</span> (perto da barra de endereço)`)}
        ${step(2, `Escolhe <b>Adicionar à Tela de Início</b> <span class="tti-ico">${ADD_ICON}</span>`)}
        ${step(3, `Se não aparecer, abre o jogo no <b>Safari</b> e faz por lá`)}
      </ol>
      <button type="button" class="tti-btn tti-soft" data-tti="ok">Entendi</button>`;
  }
  return `${close}
      <p class="tti-title" id="${BANNER_ID}-title">Instala o Truco Meu Galo no ${device}</p>
      <p class="tti-text">Fica na tela de início e abre direto, igual a um app.</p>
      <ol>
        ${step(1, `Toca em <b>Compartilhar</b> <span class="tti-ico">${SHARE_ICON}</span>. Se não vir, toca antes no menu <span class="tti-ico">${MORE_ICON}</span> ao lado do endereço`)}
        ${step(2, `Rola a lista e toca em <b>Adicionar à Tela de Início</b> <span class="tti-ico">${ADD_ICON}</span>`)}
        ${step(3, `Se aparecer <b>Abrir como App Web</b>, deixa ligado e toca em <b>Adicionar</b>`)}
      </ol>
      <button type="button" class="tti-btn tti-soft" data-tti="ok">Entendi</button>`;
}

function injectStyle(): void {
  if (document.getElementById(`${BANNER_ID}-style`)) return;
  const style = document.createElement("style");
  style.id = `${BANNER_ID}-style`;
  style.textContent = STYLE;
  document.head.appendChild(style);
}

function homeElement(): HTMLElement | null {
  return document.getElementById("home");
}

function isFocusable(el: Element | null): el is HTMLElement {
  return !!el && el instanceof HTMLElement && el.isConnected && el.getClientRects().length > 0;
}

export function createDomInstallView(onLayoutChange: () => void, device: "iPhone" | "iPad"): InstallView {
  let el: HTMLDivElement | null = null;
  let focusBefore: Element | null = null;
  let observer: MutationObserver | null = null;
  let frame = 0;

  // A Home é montada depois (carregamento lento) e pode ser desmontada e trocada:
  // observa o documento enquanto o convite existe, sem limite de tempo.
  const scheduleCheck = (): void => {
    if (frame) return;
    frame = window.requestAnimationFrame(() => { frame = 0; onLayoutChange(); });
  };

  // Fica logo acima da barra de baixo da Home (Início, Online...), sem cobrir ela,
  // e nunca mais alto que o espaço que sobra (rola por dentro).
  // Se não sobra espaço usável, espera escondido até sobrar.
  const place = (): void => {
    if (!el) return;
    const nav = document.querySelector<HTMLElement>("#home .hm-nav");
    const rect = nav?.getBoundingClientRect();
    const box = computeBannerBox(window.innerHeight, rect && rect.height > 0 ? rect.top : null);
    el.style.bottom = box.bottom ? `${box.bottom}px` : "";
    el.style.maxHeight = `${box.maxHeight}px`;
    el.hidden = !box.fits;
  };

  const remove = (): void => {
    if (!el) return;
    const hadFocus = el.contains(document.activeElement);
    observer?.disconnect();
    observer = null;
    if (frame) { window.cancelAnimationFrame(frame); frame = 0; }
    el.remove();
    el = null;
    if (hadFocus) {
      // Devolve o foco para onde estava, ou para o primeiro botão da barra da Home.
      const back = isFocusable(focusBefore) ? focusBefore : document.querySelector("#home .hm-nav button, #home .hm-nav a");
      if (isFocusable(back)) back.focus();
    }
    focusBefore = null;
  };

  return {
    show(kind, actions) {
      if (el) return;
      injectStyle();
      el = document.createElement("div");
      el.id = BANNER_ID;
      // Faixa que não trava a tela: região com nome, não diálogo.
      el.setAttribute("role", "region");
      el.setAttribute("aria-labelledby", `${BANNER_ID}-title`);
      el.innerHTML = bannerHtml(kind, device); // texto fixo do próprio código, nada vindo de fora
      el.addEventListener("focusin", event => {
        const from = (event as FocusEvent).relatedTarget as Element | null;
        if (from && el && !el.contains(from)) focusBefore = from;
      });
      el.addEventListener("keydown", event => { if (event.key === "Escape") actions.dismiss(); });
      el.querySelector(".tti-close")?.addEventListener("click", actions.dismiss);
      el.querySelector('[data-tti="ok"]')?.addEventListener("click", actions.dismiss);
      el.querySelector('[data-tti="install"]')?.addEventListener("click", actions.install);
      document.body.appendChild(el);
      observer = new MutationObserver(scheduleCheck);
      observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
    },
    setHidden(hidden) {
      if (!el) return;
      if (hidden) el.hidden = true;
      else place();
    },
    remove,
    isShown: () => el !== null,
  };
}

function safeStorage(): StorageLike | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function isTouchDevice(): boolean {
  try {
    return window.matchMedia("(pointer: coarse)").matches || navigator.maxTouchPoints > 0;
  } catch {
    return false;
  }
}

let started = false;

export function setupInstallPrompt(): void {
  if (started || typeof window === "undefined" || typeof document === "undefined") return;
  started = true;

  const ua = navigator.userAgent;
  const platform = detectInstallPlatform(ua, navigator.maxTouchPoints || 0);
  let controller: InstallController | null = null;
  const view = createDomInstallView(() => controller?.onHomeChange(), iosDeviceLabel(ua));
  controller = createInstallController({
    platform,
    iosBrowser: detectIosBrowser(ua),
    isTouch: isTouchDevice(),
    isStandalone: () => isRunningStandalone(window),
    storage: safeStorage(),
    now: () => Date.now(),
    homeVisible: () => homeElement()?.classList.contains("on") ?? false,
    schedule: (fn, ms) => { window.setTimeout(fn, ms); },
    view,
  });
  if (!controller.start()) return;

  const ctrl = controller;
  window.addEventListener("beforeinstallprompt", event => ctrl.onBeforeInstallPrompt(event as unknown as InstallPromptEventLike));
  window.addEventListener("appinstalled", () => ctrl.onAppInstalled());
  window.addEventListener("resize", () => ctrl.onHomeChange());
  document.addEventListener("fullscreenchange", () => ctrl.onHomeChange());
  window.addEventListener("storage", event => ctrl.onStorageChange(event.key));
}
