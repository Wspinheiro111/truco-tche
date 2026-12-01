import { beforeEach, describe, expect, it, vi } from "vitest";

const listActiveSponsors = vi.fn();
vi.mock("./db", () => ({ listActiveSponsors: () => listActiveSponsors() }));

import { holdFirstTurn, resetSponsorCountdownCache, SPONSOR_COUNTDOWN_MS, sponsorCountdownMs, sponsorsRunningOn } from "./sponsorCountdown";

describe("contagem do patrocinador no início da partida online", () => {
  beforeEach(() => {
    resetSponsorCountdownCache();
    listActiveSponsors.mockReset();
  });

  it("segura a primeira vez por 5 segundos", () => {
    const state = { turnStartedAt: 1_000, phase: "playing" };
    expect(holdFirstTurn(state, SPONSOR_COUNTDOWN_MS)).toEqual({ turnStartedAt: 6_000, phase: "playing" });
    expect(holdFirstTurn(state, 0)).toBe(state);
  });

  it("conta 5s só quando há patrocinador valendo hoje", async () => {
    listActiveSponsors.mockResolvedValue([{ startDate: "2026-12-10", endDate: null }]);
    expect(await sponsorCountdownMs(Date.parse("2026-12-01T12:00:00Z"))).toBe(0);
    resetSponsorCountdownCache();
    listActiveSponsors.mockResolvedValue([{ startDate: null, endDate: "2026-12-31" }]);
    expect(await sponsorCountdownMs(Date.parse("2026-12-01T12:00:00Z"))).toBe(5_000);
  });

  it("sem banco a partida começa na hora", async () => {
    listActiveSponsors.mockRejectedValue(new Error("Database not available"));
    expect(await sponsorCountdownMs()).toBe(0);
  });

  it("respeita início e fim da campanha", () => {
    const list = [{ startDate: "2026-11-01", endDate: "2026-11-30" }, { startDate: "2026-12-01", endDate: null }];
    expect(sponsorsRunningOn(list, "2026-12-01")).toEqual([list[1]]);
  });
});
