import { describe, expect, it } from "vitest";
import { listenOptions } from "./listenOptions";

describe("listenOptions (VPS)", () => {
  it("sem as variáveis mantém o comportamento da Manus", () => {
    expect(listenOptions({})).toEqual({ host: undefined, strictPort: false });
    expect(listenOptions({ BIND_HOST: "  ", STRICT_PORT: "0" })).toEqual({ host: undefined, strictPort: false });
  });
  it("na VPS fixa 127.0.0.1 e porta estrita", () => {
    expect(listenOptions({ BIND_HOST: "127.0.0.1", STRICT_PORT: "1" })).toEqual({ host: "127.0.0.1", strictPort: true });
    expect(listenOptions({ STRICT_PORT: "true" }).strictPort).toBe(true);
  });
});
