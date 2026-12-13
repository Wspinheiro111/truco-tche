import { describe, expect, it } from "vitest";

describe("prazo de reconexão do 1×1", () => {
  it("o padrão é de 60 segundos antes do W.O.", async () => {
    const { DEFAULT_RECONNECT_GRACE_MS } = await import("./socketServer");
    expect(DEFAULT_RECONNECT_GRACE_MS).toBe(60_000);
  });
});
