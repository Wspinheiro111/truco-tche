import { describe, expect, it } from "vitest";
import {
  detectInstallPlatform,
  INSTALL_SNOOZE_KEY,
  isInstallSnoozed,
  isRunningStandalone,
  snoozeInstall,
} from "./installPrompt";

const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";
const IPAD_DESKTOP_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15";
const ANDROID = "Mozilla/5.0 (Linux; Android 14; SM-A546E) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";

function memoryStorage() {
  const map = new Map<string, string>();
  return { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => { map.set(k, v); } };
}

function fakeWindow(standaloneQuery: boolean, navStandalone?: boolean) {
  return {
    navigator: { standalone: navStandalone } as unknown as Navigator,
    matchMedia: (q: string) => ({ matches: standaloneQuery && q.includes("standalone") }) as MediaQueryList,
  };
}

describe("convite de instalação do PWA", () => {
  it("reconhece iPhone e iPad (que se diz Mac) como iOS", () => {
    expect(detectInstallPlatform(IPHONE)).toBe("ios");
    expect(detectInstallPlatform(IPAD_DESKTOP_UA, 5)).toBe("ios");
    expect(detectInstallPlatform(IPAD_DESKTOP_UA, 0)).toBe("other");
    expect(detectInstallPlatform(ANDROID, 5)).toBe("other");
  });

  it("não convida quando já está aberto como app", () => {
    expect(isRunningStandalone(fakeWindow(true))).toBe(true);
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

  it("sem armazenamento não quebra", () => {
    expect(isInstallSnoozed(null)).toBe(false);
    expect(() => snoozeInstall(null)).not.toThrow();
  });
});
