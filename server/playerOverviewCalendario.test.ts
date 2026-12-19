import { describe, expect, it } from "vitest";
import { brtDay, brtMidnightMs, lastMonths, lastWeeks, mondayOf, utcText } from "./playerOverview";

const at = (iso: string) => Date.parse(iso);

describe("calendário de Brasília do painel de jogadores", () => {
  it("o dia civil muda às 03:00 UTC", () => {
    expect(brtDay(at("2027-01-01T02:59:59Z"))).toBe("2026-12-31");
    expect(brtDay(at("2027-01-01T03:00:00Z"))).toBe("2027-01-01");
  });

  it("a semana vai de segunda a domingo, e o domingo à noite de Brasília ainda é da semana anterior", () => {
    expect(mondayOf("2027-01-03")).toBe("2026-12-28"); // domingo
    expect(mondayOf("2027-01-04")).toBe("2027-01-04"); // segunda
    expect(mondayOf(brtDay(at("2027-01-04T02:59:59Z")))).toBe("2026-12-28"); // domingo 23:59:59 em Brasília
    expect(mondayOf(brtDay(at("2027-01-04T03:00:00Z")))).toBe("2027-01-04"); // segunda 00:00 em Brasília
  });

  it("as oito semanas são a corrente mais as sete anteriores, atravessando a virada do ano", () => {
    const w = lastWeeks(at("2027-01-04T02:30:00Z"));
    expect(w).toHaveLength(8);
    expect(w[7]).toBe("2026-12-28");
    expect(w[0]).toBe("2026-11-09");
    expect(new Set(w).size).toBe(8);
  });

  it("os seis meses são o corrente mais os cinco anteriores, atravessando a virada do ano", () => {
    expect(lastMonths(at("2027-01-04T02:30:00Z"))).toEqual(["2026-08", "2026-09", "2026-10", "2026-11", "2026-12", "2027-01"]);
    // 02:30 UTC de 1º de janeiro ainda é 31 de dezembro em Brasília.
    expect(lastMonths(at("2027-01-01T02:30:00Z")).at(-1)).toBe("2026-12");
    expect(lastMonths(at("2027-01-01T03:00:00Z")).at(-1)).toBe("2027-01");
  });

  it("a meia-noite de Brasília vira 03:00 UTC e o texto enviado ao MySQL é UTC", () => {
    expect(brtMidnightMs("2026-12-28")).toBe(at("2026-12-28T03:00:00Z"));
    expect(utcText(at("2026-12-28T03:00:00Z"))).toBe("2026-12-28 03:00:00");
  });
});
