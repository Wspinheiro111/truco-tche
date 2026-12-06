import { describe, expect, it } from "vitest";
import {
  computeBannerBox,
  createInstallController,
  detectInstallPlatform,
  detectIosBrowser,
  INSTALL_SNOOZE_KEY,
  iosDeviceLabel,
  isInstallSnoozed,
  isRunningStandalone,
  MIN_BANNER_HEIGHT,
  SHOW_DELAY_MS,
  snoozeInstall,
  type InstallBannerKind,
  type InstallEnv,
  type InstallPromptEventLike,
} from "./installPrompt";

const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";
const IPAD_DESKTOP_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15";
const ANDROID = "Mozilla/5.0 (Linux; Android 14; SM-A546E) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
const IOS_INSTAGRAM = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 330.0.0.0 (iPhone14,5; iOS 17_5)";
const IOS_FACEBOOK = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [FBAN/FBIOS;FBAV/460.0.0.0]";
const IOS_UNKNOWN_WEBVIEW = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";
const IOS_CHROME = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.0.0 Mobile/15E148 Safari/604.1";

function memoryStorage() {
  const map = new Map<string, string>();
  return { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => { map.set(k, v); } };
}

function blockedStorage() {
  return {
    getItem: (): string | null => { throw new Error("SecurityError"); },
    setItem: (): void => { throw new Error("QuotaExceededError"); },
  };
}

function fakeWindow(standaloneQuery: boolean, navStandalone?: boolean, mode = "standalone") {
  return {
    navigator: { standalone: navStandalone } as unknown as Navigator,
    matchMedia: (q: string) => ({ matches: standaloneQuery && q.includes(mode) }) as MediaQueryList,
  };
}

/** Ambiente falso: relógio, tarefas agendadas, Home e convite, sem navegador. */
function harness(over: Partial<InstallEnv> = {}) {
  const tasks: Array<() => void> = [];
  const state = {
    now: Date.UTC(2026, 11, 6),
    home: true,
    standalone: false,
    shown: null as InstallBannerKind | null,
    hidden: false,
    shows: 0,
    actions: null as null | { install(): void; dismiss(): void },
  };
  const env: InstallEnv = {
    platform: "other",
    iosBrowser: "safari",
    isTouch: true,
    isStandalone: () => state.standalone,
    storage: memoryStorage(),
    now: () => state.now,
    homeVisible: () => state.home,
    schedule: fn => { tasks.push(fn); },
    view: {
      show(kind, actions) { state.shown = kind; state.hidden = false; state.shows++; state.actions = actions; },
      setHidden(hidden) { state.hidden = hidden; },
      remove() { state.shown = null; state.actions = null; },
      isShown: () => state.shown !== null,
    },
    ...over,
  };
  const controller = createInstallController(env);
  const runTimers = () => { while (tasks.length) tasks.shift()!(); };
  return { env, state, controller, runTimers, tasks };
}

function fakePrompt(outcome: "accepted" | "dismissed" = "accepted") {
  const calls = { prevented: 0, prompted: 0 };
  const event: InstallPromptEventLike = {
    preventDefault: () => { calls.prevented++; },
    prompt: () => { calls.prompted++; return Promise.resolve(); },
    userChoice: Promise.resolve({ outcome }),
  };
  return { event, calls };
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

describe("convite de instalação do PWA — funções de apoio", () => {
  it("reconhece iPhone e iPad (que se diz Mac) como iOS", () => {
    expect(detectInstallPlatform(IPHONE)).toBe("ios");
    expect(detectInstallPlatform(IPAD_DESKTOP_UA, 5)).toBe("ios");
    expect(detectInstallPlatform(IPAD_DESKTOP_UA, 0)).toBe("other");
    expect(detectInstallPlatform(ANDROID, 5)).toBe("other");
    expect(iosDeviceLabel(IPHONE)).toBe("iPhone");
    expect(iosDeviceLabel(IPAD_DESKTOP_UA)).toBe("iPad");
  });

  it("separa Safari, outro navegador e navegador embutido de app no iOS", () => {
    expect(detectIosBrowser(IPHONE)).toBe("safari");
    expect(detectIosBrowser(IOS_CHROME)).toBe("other-browser");
    expect(detectIosBrowser(IOS_INSTAGRAM)).toBe("in-app");
    expect(detectIosBrowser(IOS_FACEBOOK)).toBe("in-app");
    expect(detectIosBrowser(IPAD_DESKTOP_UA)).toBe("safari");
  });

  it("WebView de app não catalogado não é tratado como Safari (P3-027-09)", () => {
    expect(detectIosBrowser(IOS_UNKNOWN_WEBVIEW)).toBe("unknown");
  });

  it("altura do convite respeita o espaço real, sem mínimo artificial (P3-027-05)", () => {
    // Exemplo da auditoria: janela de 250 px e barra de baixo começando em 90 px do topo.
    const tight = computeBannerBox(250, 90);
    expect(tight.bottom).toBe(170);
    expect(tight.maxHeight).toBe(68);
    expect(tight.bottom + tight.maxHeight).toBeLessThanOrEqual(250);
    expect(tight.fits).toBe(false); // espera escondido em vez de vazar da tela
    const normal = computeBannerBox(844, 777);
    expect(normal.bottom).toBe(77);
    expect(normal.maxHeight).toBe(844 - 77 - 12);
    expect(normal.fits).toBe(true);
    const noNav = computeBannerBox(390, null);
    expect(noNav.bottom).toBe(0);
    expect(noNav.maxHeight).toBe(366);
    expect(computeBannerBox(100, 20).maxHeight).toBe(0); // nunca negativo
    expect(computeBannerBox(MIN_BANNER_HEIGHT + 24, null).fits).toBe(true);
    expect(computeBannerBox(MIN_BANNER_HEIGHT + 23, null).fits).toBe(false);
  });

  it("não convida quando já está aberto como app, em standalone ou tela cheia", () => {
    expect(isRunningStandalone(fakeWindow(true))).toBe(true);
    expect(isRunningStandalone(fakeWindow(true, undefined, "fullscreen"))).toBe(true);
    expect(isRunningStandalone(fakeWindow(false, true))).toBe(true);
    expect(isRunningStandalone(fakeWindow(false))).toBe(false);
  });

  it("depois de fechar, só volta passados os dias de descanso", () => {
    const storage = memoryStorage();
    const now = Date.UTC(2026, 11, 1);
    expect(isInstallSnoozed(storage, now)).toBe(false);
    snoozeInstall(storage, now, 7);
    expect(storage.getItem(INSTALL_SNOOZE_KEY)).toBeTruthy();
    expect(isInstallSnoozed(storage, now + 6 * 86400000)).toBe(true);
    expect(isInstallSnoozed(storage, now + 7 * 86400000 + 1)).toBe(false);
  });

  it("sem armazenamento, ou com ele bloqueado, não quebra", () => {
    expect(isInstallSnoozed(null)).toBe(false);
    expect(() => snoozeInstall(null)).not.toThrow();
    expect(isInstallSnoozed(blockedStorage())).toBe(false);
    expect(() => snoozeInstall(blockedStorage())).not.toThrow();
  });
});

describe("convite de instalação do PWA — ciclo completo", () => {
  it("Android: segura o aviso do navegador, mostra o botão e instala (aceito)", async () => {
    const h = harness();
    expect(h.controller.start()).toBe(true);
    const { event, calls } = fakePrompt("accepted");
    h.controller.onBeforeInstallPrompt(event);
    expect(calls.prevented).toBe(1);
    expect(h.state.shown).toBeNull(); // espera um pouco antes de aparecer
    h.runTimers();
    expect(h.state.shown).toBe("android");
    expect(h.state.hidden).toBe(false);
    h.state.actions!.install();
    expect(h.state.shown).toBeNull();
    await flush();
    expect(calls.prompted).toBe(1);
    expect(h.env.storage!.getItem(INSTALL_SNOOZE_KEY)).toBeNull(); // aceitou: sem descanso
  });

  it("Android: recusar no aviso do navegador descansa 7 dias", async () => {
    const h = harness();
    h.controller.start();
    const first = fakePrompt("dismissed");
    h.controller.onBeforeInstallPrompt(first.event);
    h.runTimers();
    h.state.actions!.install();
    await flush();
    expect(h.env.storage!.getItem(INSTALL_SNOOZE_KEY)).toBeTruthy();
    const again = fakePrompt();
    h.controller.onBeforeInstallPrompt(again.event);
    h.runTimers();
    expect(again.calls.prevented).toBe(0); // deixa o navegador seguir o padrão dele
    expect(h.state.shown).toBeNull();
    h.state.now += 7 * 86400000 + 1;
    h.controller.onBeforeInstallPrompt(again.event);
    h.runTimers();
    expect(h.state.shown).toBe("android");
  });

  it("Android: o evento de instalação só é usado uma vez e não duplica o convite", async () => {
    const h = harness();
    h.controller.start();
    const p = fakePrompt();
    h.controller.onBeforeInstallPrompt(p.event);
    h.controller.onBeforeInstallPrompt(p.event);
    h.runTimers();
    expect(h.state.shows).toBe(1);
    h.state.actions!.install();
    await flush();
    expect(p.calls.prompted).toBe(1);
  });

  it("appinstalled: some o convite e o botão não abre nada depois", async () => {
    const h = harness();
    h.controller.start();
    const p = fakePrompt();
    h.controller.onBeforeInstallPrompt(p.event);
    h.runTimers();
    const actions = h.state.actions!;
    h.controller.onAppInstalled();
    expect(h.state.shown).toBeNull();
    actions.install();
    await flush();
    expect(p.calls.prompted).toBe(0);
  });

  it("Android sem o evento do navegador não mostra nada", () => {
    const h = harness();
    h.controller.start();
    h.runTimers();
    expect(h.state.shown).toBeNull();
  });

  it("navegação: some ao sair da Home (mesa) e volta ao voltar", () => {
    const h = harness();
    h.controller.start();
    h.controller.onBeforeInstallPrompt(fakePrompt().event);
    h.runTimers();
    h.state.home = false;
    h.controller.onHomeChange();
    expect(h.state.hidden).toBe(true);
    h.state.home = true;
    h.controller.onHomeChange();
    expect(h.state.hidden).toBe(false);
  });

  it("montagem tardia: Home que aparece muito depois (sem limite de tempo) ainda recebe o convite", () => {
    const h = harness();
    h.state.home = false; // a Home ainda não existe
    h.controller.start();
    h.controller.onBeforeInstallPrompt(fakePrompt().event);
    h.runTimers();
    expect(h.state.shown).toBe("android");
    expect(h.state.hidden).toBe(true);
    h.state.now += 60 * 60 * 1000; // uma hora depois
    h.state.home = true;
    h.controller.onHomeChange();
    expect(h.state.hidden).toBe(false);
  });

  it("remontagem: Home desmontada e montada de novo continua controlando o convite", () => {
    const h = harness();
    h.controller.start();
    h.controller.onBeforeInstallPrompt(fakePrompt().event);
    h.runTimers();
    for (let i = 0; i < 3; i++) {
      h.state.home = false;
      h.controller.onHomeChange();
      expect(h.state.hidden).toBe(true);
      h.state.home = true;
      h.controller.onHomeChange();
      expect(h.state.hidden).toBe(false);
    }
  });

  it("armazenamento bloqueado: fechar descansa em memória na mesma sessão", () => {
    const h = harness({ storage: blockedStorage() });
    h.controller.start();
    h.controller.onBeforeInstallPrompt(fakePrompt().event);
    h.runTimers();
    h.state.actions!.dismiss();
    expect(h.state.shown).toBeNull();
    const again = fakePrompt();
    h.controller.onBeforeInstallPrompt(again.event);
    h.runTimers();
    expect(again.calls.prevented).toBe(0);
    expect(h.state.shown).toBeNull();
  });

  it("sem armazenamento nenhum, também descansa em memória", () => {
    const h = harness({ storage: null });
    h.controller.start();
    h.controller.onBeforeInstallPrompt(fakePrompt().event);
    h.runTimers();
    h.state.actions!.dismiss();
    h.controller.onBeforeInstallPrompt(fakePrompt().event);
    h.runTimers();
    expect(h.state.shown).toBeNull();
  });

  it("outra aba fechou o convite: esta aba também tira", () => {
    const h = harness();
    h.controller.start();
    h.controller.onBeforeInstallPrompt(fakePrompt().event);
    h.runTimers();
    snoozeInstall(h.env.storage, h.state.now); // feito pela outra aba
    h.controller.onStorageChange("outra_chave");
    expect(h.state.shown).toBe("android");
    h.controller.onStorageChange(INSTALL_SNOOZE_KEY);
    expect(h.state.shown).toBeNull();
  });

  it("standalone ou tela cheia: não liga e não segura o aviso do navegador", () => {
    const h = harness();
    h.state.standalone = true;
    expect(h.controller.start()).toBe(false);
    const p = fakePrompt();
    h.controller.onBeforeInstallPrompt(p.event);
    h.runTimers();
    expect(p.calls.prevented).toBe(0);
    expect(h.state.shown).toBeNull();
  });

  it("tela cheia com o convite aberto só esconde; ao sair, ele volta (P3-027-08)", () => {
    const h = harness();
    h.controller.start();
    h.controller.onBeforeInstallPrompt(fakePrompt().event);
    h.runTimers();
    h.state.standalone = true; // entrou em tela cheia
    h.controller.onHomeChange();
    expect(h.state.shown).toBe("android");
    expect(h.state.hidden).toBe(true);
    h.state.standalone = false; // saiu
    h.controller.onHomeChange();
    expect(h.state.shown).toBe("android");
    expect(h.state.hidden).toBe(false);
    expect(h.state.shows).toBe(1);
  });

  it("Android: convite que chegaria durante a tela cheia aparece ao sair (P3-027-08)", async () => {
    const h = harness();
    h.controller.start();
    const p = fakePrompt();
    h.controller.onBeforeInstallPrompt(p.event);
    h.state.standalone = true;
    h.runTimers();
    expect(h.state.shown).toBeNull();
    h.state.standalone = false;
    h.controller.onHomeChange();
    expect(h.state.shown).toBe("android");
    h.state.actions!.install();
    await flush();
    expect(p.calls.prompted).toBe(1); // o evento guardado ainda vale
  });

  it("iOS: passo a passo agendado durante a tela cheia aparece ao sair (P3-027-08)", () => {
    const h = harness({ platform: "ios" });
    h.controller.start();
    h.state.standalone = true;
    h.runTimers();
    expect(h.state.shown).toBeNull();
    h.state.standalone = false;
    h.controller.onHomeChange();
    expect(h.state.shown).toBe("ios-safari");
  });

  it("tela cheia não ressuscita convite recusado, em descanso ou instalado (P3-027-08)", () => {
    const fechado = harness();
    fechado.controller.start();
    fechado.controller.onBeforeInstallPrompt(fakePrompt().event);
    fechado.runTimers();
    fechado.state.standalone = true;
    fechado.controller.onHomeChange();
    fechado.state.actions!.dismiss();
    fechado.state.standalone = false;
    fechado.controller.onHomeChange();
    expect(fechado.state.shown).toBeNull();

    const instalado = harness();
    instalado.controller.start();
    instalado.controller.onBeforeInstallPrompt(fakePrompt().event);
    instalado.state.standalone = true;
    instalado.runTimers(); // ficou esperando a tela cheia acabar
    instalado.controller.onAppInstalled();
    instalado.state.standalone = false;
    instalado.controller.onHomeChange();
    expect(instalado.state.shown).toBeNull();

    const descanso = harness({ platform: "ios" });
    descanso.controller.start();
    descanso.state.standalone = true;
    descanso.runTimers();
    snoozeInstall(descanso.env.storage, descanso.state.now); // outra aba fechou
    descanso.state.standalone = false;
    descanso.controller.onHomeChange();
    expect(descanso.state.shown).toBeNull();
  });

  it("computador (sem toque): não liga", () => {
    const h = harness({ isTouch: false });
    expect(h.controller.start()).toBe(false);
    const p = fakePrompt();
    h.controller.onBeforeInstallPrompt(p.event);
    expect(p.calls.prevented).toBe(0);
  });

  it("iOS: escolhe o passo a passo certo para Safari, outro navegador, app embutido e navegador desconhecido", () => {
    for (const [iosBrowser, kind] of [["safari", "ios-safari"], ["other-browser", "ios-other-browser"], ["in-app", "ios-in-app"], ["unknown", "ios-unknown"]] as const) {
      const h = harness({ platform: "ios", iosBrowser });
      h.controller.start();
      expect(h.state.shown).toBeNull();
      h.runTimers();
      expect(h.state.shown).toBe(kind);
      h.state.actions!.dismiss(); // "Entendi"
      expect(h.state.shown).toBeNull();
      expect(isInstallSnoozed(h.env.storage, h.state.now)).toBe(true);
    }
  });

  it("start é chamado uma vez só", () => {
    const h = harness({ platform: "ios" });
    expect(h.controller.start()).toBe(true);
    expect(h.controller.start()).toBe(false);
    expect(h.tasks.length).toBe(1);
  });

  it("espera curta antes de aparecer", () => {
    expect(SHOW_DELAY_MS).toBeGreaterThan(0);
    expect(SHOW_DELAY_MS).toBeLessThanOrEqual(5000);
  });
});
