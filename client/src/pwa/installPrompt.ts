// Convite para instalar o Truco Tchê como app (PWA).
// Android/Chrome: guarda o evento beforeinstallprompt e mostra um botão próprio
// que abre a instalação na hora. iPhone/iPad: o Safari não tem esse evento, então
// mostra o passo a passo (Compartilhar > Adicionar à Tela de Início).
// Não aparece se o app já está instalado, e se a pessoa fechar, só volta depois
// de alguns dias.

export const INSTALL_SNOOZE_KEY = "truco_pwa_install_snooze_until";
export const INSTALL_SNOOZE_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;
const BANNER_ID = "tt-install";
const SHOW_DELAY_MS = 2500;

export type InstallPlatform = "ios" | "other";

interface BeforeInstallPromptEvent extends Event {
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
    // armazenamento bloqueado (aba privada): só não lembra.
  }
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

const SHARE_ICON = `<svg aria-hidden="true" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><path d="M8 7l4-4 4 4"/><path d="M5 11v8a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-8"/></svg>`;
const ADD_ICON = `<svg aria-hidden="true" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="3" y="3" width="18" height="18" rx="4"/><path d="M12 8v8M8 12h8"/></svg>`;

const STYLE = `
#${BANNER_ID}{position:fixed;left:50%;bottom:calc(.75rem + env(safe-area-inset-bottom,0px));transform:translateX(-50%);
  width:min(26rem,calc(100% - 1.5rem));z-index:280;box-sizing:border-box;
  background:linear-gradient(160deg,#1b4a24,#123919);color:#f6ecd2;border:1px solid rgba(218,165,32,.65);
  border-radius:14px;box-shadow:0 10px 30px rgba(0,0,0,.45);padding:.85rem .95rem .9rem;
  font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;animation:ttInstallIn .28s ease-out}
#${BANNER_ID}[hidden]{display:none}
#${BANNER_ID} .tti-head{display:flex;align-items:flex-start;gap:.6rem;padding-right:1.6rem}
#${BANNER_ID} .tti-title{font-family:Cinzel,Georgia,serif;font-weight:900;font-size:1rem;color:#f0c040;margin:0 0 .15rem}
#${BANNER_ID} .tti-text{font-size:.82rem;line-height:1.35;margin:0;color:#efe3c4}
#${BANNER_ID} .tti-close{position:absolute;top:.35rem;right:.4rem;width:2rem;height:2rem;border:0;background:transparent;
  color:#efe3c4;font-size:1.15rem;line-height:1;cursor:pointer;border-radius:50%}
#${BANNER_ID} .tti-close:focus-visible,#${BANNER_ID} .tti-btn:focus-visible{outline:2px solid #f0c040;outline-offset:2px}
#${BANNER_ID} .tti-btn{display:block;width:100%;margin-top:.7rem;padding:.7rem 1rem;border:0;border-radius:10px;cursor:pointer;
  background:linear-gradient(180deg,#f0c040,#b8860b);color:#1a1208;font-weight:800;font-size:.95rem;letter-spacing:.01em}
#${BANNER_ID} .tti-btn.tti-soft{background:rgba(255,255,255,.12);color:#f6ecd2;border:1px solid rgba(255,255,255,.25)}
#${BANNER_ID} ol{margin:.55rem 0 0;padding:0;list-style:none;display:grid;gap:.4rem}
#${BANNER_ID} li{display:flex;align-items:center;gap:.45rem;font-size:.84rem;line-height:1.3}
#${BANNER_ID} li b{color:#f0c040}
#${BANNER_ID} .tti-num{flex:0 0 1.35rem;height:1.35rem;border-radius:50%;background:#f0c040;color:#1a1208;font-weight:800;
  font-size:.75rem;display:inline-flex;align-items:center;justify-content:center}
#${BANNER_ID} .tti-ico{display:inline-flex;vertical-align:middle;color:#7fb2ff}
@keyframes ttInstallIn{from{opacity:0;transform:translate(-50%,12px)}to{opacity:1;transform:translate(-50%,0)}}
`;

let deferredPrompt: BeforeInstallPromptEvent | null = null;
let banner: HTMLDivElement | null = null;
let started = false;

function injectStyle(): void {
  if (document.getElementById(`${BANNER_ID}-style`)) return;
  const style = document.createElement("style");
  style.id = `${BANNER_ID}-style`;
  style.textContent = STYLE;
  document.head.appendChild(style);
}

function removeBanner(): void {
  banner?.remove();
  banner = null;
}

function dismiss(): void {
  snoozeInstall(safeStorage());
  removeBanner();
}

function buildBanner(platform: InstallPlatform): HTMLDivElement {
  const el = document.createElement("div");
  el.id = BANNER_ID;
  el.setAttribute("role", "dialog");
  el.setAttribute("aria-live", "polite");
  el.setAttribute("aria-label", "Instalar o Truco Tchê");

  if (platform === "ios") {
    el.innerHTML = `
      <button type="button" class="tti-close" aria-label="Agora não">✕</button>
      <p class="tti-title">Instala o Truco Tchê no iPhone</p>
      <p class="tti-text">Fica na tela de início e abre direto, igual a um app.</p>
      <ol>
        <li><span class="tti-num">1</span><span>Toca em <b>Compartilhar</b> <span class="tti-ico">${SHARE_ICON}</span> na barra do navegador</span></li>
        <li><span class="tti-num">2</span><span>Escolhe <b>Adicionar à Tela de Início</b> <span class="tti-ico">${ADD_ICON}</span></span></li>
      </ol>
      <button type="button" class="tti-btn tti-soft" data-tti="ok">Entendi</button>`;
  } else {
    el.innerHTML = `
      <button type="button" class="tti-close" aria-label="Agora não">✕</button>
      <p class="tti-title">Instala o Truco Tchê</p>
      <p class="tti-text">Fica na tela do celular e abre direto, igual a um app. Sem procurar nos três pontinhos.</p>
      <button type="button" class="tti-btn" data-tti="install">Instalar o Truco Tchê</button>`;
  }

  el.querySelector(".tti-close")?.addEventListener("click", dismiss);
  el.querySelector('[data-tti="ok"]')?.addEventListener("click", dismiss);
  el.querySelector('[data-tti="install"]')?.addEventListener("click", () => { void runInstall(); });
  return el;
}

async function runInstall(): Promise<void> {
  const promptEvent = deferredPrompt;
  if (!promptEvent) { removeBanner(); return; }
  deferredPrompt = null; // o evento só pode ser usado uma vez
  removeBanner();
  try {
    await promptEvent.prompt();
    const choice = await promptEvent.userChoice;
    if (choice.outcome !== "accepted") snoozeInstall(safeStorage());
  } catch {
    // navegador recusou abrir de novo: tenta numa próxima visita.
  }
}

function homeIsVisible(): boolean {
  const home = document.getElementById("home");
  // Sem a tela inicial montada (outra rota), não atrapalha nada.
  return !!home && home.classList.contains("on");
}

// Fica logo acima da barra de baixo da Home (Início, Online...), sem cobrir ela.
function placeAboveNav(): void {
  if (!banner) return;
  const nav = document.querySelector<HTMLElement>("#home .hm-nav");
  const rect = nav?.getBoundingClientRect();
  const covers = !!rect && rect.height > 0 && rect.top < window.innerHeight;
  banner.style.bottom = covers
    ? `${Math.round(window.innerHeight - rect.top + 10)}px`
    : "";
}

// Só aparece na tela inicial, nunca por cima de uma partida.
function syncVisibility(): void {
  if (!banner) return;
  banner.hidden = !homeIsVisible();
  if (!banner.hidden) placeAboveNav();
}

function watchHome(): void {
  let tries = 0;
  const attach = () => {
    const home = document.getElementById("home");
    if (!home) {
      if (++tries < 40) window.setTimeout(attach, 500);
      return;
    }
    new MutationObserver(syncVisibility).observe(home, { attributes: true, attributeFilter: ["class"] });
    syncVisibility();
  };
  attach();
}

function showBanner(platform: InstallPlatform): void {
  if (banner || isRunningStandalone(window) || isInstallSnoozed(safeStorage())) return;
  if (platform === "other" && !deferredPrompt) return;
  injectStyle();
  banner = buildBanner(platform);
  document.body.appendChild(banner);
  syncVisibility();
}

export function setupInstallPrompt(): void {
  if (started || typeof window === "undefined" || typeof document === "undefined") return;
  started = true;
  if (isRunningStandalone(window)) return;

  const platform = detectInstallPlatform(navigator.userAgent, navigator.maxTouchPoints || 0);
  // Convite só no celular/tablet; no computador o Chrome mantém o ícone dele na barra.
  if (!isTouchDevice()) return;

  window.addEventListener("beforeinstallprompt", event => {
    if (isInstallSnoozed(safeStorage())) return; // deixa o navegador seguir o padrão dele
    event.preventDefault();
    deferredPrompt = event as BeforeInstallPromptEvent;
    window.setTimeout(() => showBanner("other"), SHOW_DELAY_MS);
  });

  window.addEventListener("appinstalled", () => {
    deferredPrompt = null;
    removeBanner();
  });

  window.addEventListener("resize", syncVisibility);
  watchHome();
  if (platform === "ios") window.setTimeout(() => showBanner("ios"), SHOW_DELAY_MS);
}
