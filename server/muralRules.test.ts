// Regras do mural de recados (PR 2): o que aparece na Home, o que vai para o jogo e como o texto é limpo.
import { describe, expect, it } from "vitest";
import { MURAL_PUBLIC_LIMIT, cleanMuralText, createWarnThrottle, isValidMuralDate, muralStatus, publicMuralNotice } from "./muralRules";

const n = (extra: Record<string, unknown> = {}) => ({ id: 1, title: "t", body: "b", active: true, startDate: null as string | null, endDate: null as string | null, ...extra });

describe("muralStatus: a situação no dia (Brasília)", () => {
  it("ligado e sem datas está no ar sempre; desligado nunca, mesmo dentro do período", () => {
    expect(muralStatus(n(), "2027-01-10")).toBe("no_ar");
    expect(muralStatus(n({ active: false }), "2027-01-10")).toBe("desligado");
    expect(muralStatus(n({ active: false, startDate: "2027-01-01", endDate: "2027-12-31" }), "2027-01-10")).toBe("desligado");
  });

  it("início e fim são inclusivos: no ar no primeiro e no último dia; agendado antes e vencido depois", () => {
    const r = n({ startDate: "2027-01-10", endDate: "2027-01-12" });
    expect(muralStatus(r, "2027-01-09")).toBe("agendado");
    expect(muralStatus(r, "2027-01-10")).toBe("no_ar");
    expect(muralStatus(r, "2027-01-12")).toBe("no_ar");
    expect(muralStatus(r, "2027-01-13")).toBe("vencido");
  });

  it("só início (sem fim) e só fim (sem início)", () => {
    expect(muralStatus(n({ startDate: "2027-01-10" }), "2030-01-01")).toBe("no_ar");
    expect(muralStatus(n({ endDate: "2027-01-10" }), "2020-01-01")).toBe("no_ar");
    expect(muralStatus(n({ endDate: "2027-01-10" }), "2027-01-11")).toBe("vencido");
  });
});

describe("createWarnThrottle: um aviso por intervalo, por processo (relógio controlado)", () => {
  it("avisa na primeira falha, cala dentro do intervalo e avisa de novo quando ele passa", () => {
    const pode = createWarnThrottle(60_000);
    expect(pode(1_000_000)).toBe(true);
    expect(pode(1_000_001)).toBe(false);
    expect(pode(1_059_999)).toBe(false);
    expect(pode(1_060_000)).toBe(true); // exatamente 60 s depois já avisa
    expect(pode(1_060_001)).toBe(false);
  });

  it("cada processo tem o seu limite (duas instâncias avisam de forma independente)", () => {
    const a = createWarnThrottle(60_000);
    const b = createWarnThrottle(60_000);
    expect(a(5_000)).toBe(true);
    expect(b(5_000)).toBe(true);
    expect(a(5_001)).toBe(false);
    expect(b(5_001)).toBe(false);
  });
});

describe("publicMuralNotice: só o que a Home precisa", () => {
  it("não deixa passar autor, datas nem ligado, mesmo que a linha traga", () => {
    const publico = publicMuralNotice({ id: 3, title: "Oi", body: "Texto", authorId: 9, active: true, startDate: "2027-01-01", endDate: null } as never);
    expect(Object.keys(publico).sort()).toEqual(["body", "id", "title"]);
  });

  it("o limite público é 5", () => {
    expect(MURAL_PUBLIC_LIMIT).toBe(5);
  });
});

describe("cleanMuralText", () => {
  it("tira espaços das pontas e caracteres de controle, mantém quebra de linha, acentos e emoji", () => {
    expect(cleanMuralText("  Olá\u0000, mundo\u0007!\r\nLinha 2 🐓\u007f  ")).toBe("Olá, mundo!\nLinha 2 🐓");
  });

  it("não mexe em < e >: o texto é puro e quem mostra usa textContent", () => {
    expect(cleanMuralText("<b>oi</b>")).toBe("<b>oi</b>");
  });
});

describe("isValidMuralDate", () => {
  it("aceita data real e recusa formato errado e dia que não existe", () => {
    expect(isValidMuralDate("2028-02-29")).toBe(true);
    expect(isValidMuralDate("2027-02-29")).toBe(false);
    expect(isValidMuralDate("2027-02-31")).toBe(false);
    expect(isValidMuralDate("27-01-10")).toBe(false);
    expect(isValidMuralDate("2027-1-1")).toBe(false);
    expect(isValidMuralDate("")).toBe(false);
  });
});
