import { describe, expect, it, vi } from "vitest";

vi.mock("./db", async importOriginal => ({
  ...(await importOriginal<typeof import("./db")>()),
  listActiveSponsors: async () => [
    { id: 1, name: "Erva-Mate Pampa", mediaUrl: "https://cdn/a.png", startDate: null, endDate: null, sponsorshipValueCents: 150000 },
  ],
}));

import { sponsorRouter } from "./sponsorRouter";

describe("valor do patrocínio", () => {
  it("não vai para o jogo (lista pública)", async () => {
    const caller = sponsorRouter.createCaller({ user: null, req: {} as never, res: {} as never });
    const list = await caller.listActive();
    expect(list).toHaveLength(1);
    expect(list[0]).not.toHaveProperty("sponsorshipValueCents");
    expect(list[0].name).toBe("Erva-Mate Pampa");
  });
});
