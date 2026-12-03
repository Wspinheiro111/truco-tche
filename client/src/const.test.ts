import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { getLoginUrl, LOGIN_PATH } from "./const";

describe("getLoginUrl (P3-17-17)", () => {
  it("leva para a tela de entrar do app, sem montar no navegador um state do login externo", () => {
    expect(getLoginUrl()).toBe(LOGIN_PATH);
    expect(getLoginUrl()).toBe("/?conta=entrar");
    expect(getLoginUrl()).not.toMatch(/state=|app-auth|redirectUri/);
  });

  it("nenhuma parte do cliente monta mais a ida do login externo sozinha", () => {
    const source = readFileSync(path.resolve(__dirname, "const.ts"), "utf8");
    expect(source).not.toMatch(/btoa\(|app-auth|VITE_OAUTH_PORTAL_URL/);
  });

  it("o app trata o pedido de entrar abrindo a própria tela de login", () => {
    const runtime = readFileSync(path.resolve(__dirname, "../public/game-runtime.js"), "utf8");
    expect(runtime).toMatch(/get\('conta'\) === 'entrar'[\s\S]{0,200}openModal\('m-auth'\)/);
  });
});
