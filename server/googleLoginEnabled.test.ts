/**
 * auth.googleLoginEnabled: o "Entrar com Google" de hoje só funciona com o login da Manus
 * (OAUTH_SERVER_URL e VITE_APP_ID). Fora dela (VPS), o cliente troca o botão por um aviso.
 */
import { afterEach, describe, expect, it } from "vitest";
import type { TrpcContext } from "./_core/context";
import { ENV } from "./_core/env";
import { appRouter, isGoogleLoginConfigured } from "./routers";

const saved = { oAuthServerUrl: ENV.oAuthServerUrl, appId: ENV.appId };
afterEach(() => {
  ENV.oAuthServerUrl = saved.oAuthServerUrl;
  ENV.appId = saved.appId;
});

const visitante = () => appRouter.createCaller({
  user: null,
  req: { protocol: "https", headers: {} } as TrpcContext["req"],
  res: {} as TrpcContext["res"],
});

describe("isGoogleLoginConfigured", () => {
  it.each([
    [{ oAuthServerUrl: "https://api.manus.im", appId: "app-123" }, true],
    [{ oAuthServerUrl: "", appId: "" }, false],
    [{ oAuthServerUrl: "https://api.manus.im", appId: "" }, false],
    [{ oAuthServerUrl: "", appId: "app-123" }, false],
    [{ oAuthServerUrl: "   ", appId: "app-123" }, false],
  ])("%o -> %s", (env, esperado) => {
    expect(isGoogleLoginConfigured(env)).toBe(esperado);
  });
});

describe("auth.googleLoginEnabled (sem login, como na tela de entrar)", () => {
  it("VPS (sem OAUTH_SERVER_URL nem VITE_APP_ID): desligado", async () => {
    ENV.oAuthServerUrl = "";
    ENV.appId = "";
    await expect(visitante().auth.googleLoginEnabled()).resolves.toEqual({ enabled: false });
  });

  it("Manus (com os dois): ligado", async () => {
    ENV.oAuthServerUrl = "https://api.manus.im";
    ENV.appId = "app-123";
    await expect(visitante().auth.googleLoginEnabled()).resolves.toEqual({ enabled: true });
  });
});
