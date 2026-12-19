// Regras do mural de recados (PR 2): o que aparece na Home, o que vai para o jogo e como o texto é limpo.
import { describe, expect, it } from "vitest";
import { MURAL_PUBLIC_LIMIT, cleanMuralText, isValidMuralDate, muralRunningOn, publicMuralNotice } from "./muralRules";

const n = (extra: Record<string, unknown> = {}) => ({ id: 1, title: "t", body: "b", active: true, startDate: null as string | null, endDate: null as string | null, ...extra });

describe("muralRunningOn: o que vale hoje (Brasília)", () => {
  it("recado ligado e sem datas vale sempre; desligado nunca", () => {
    expect(muralRunningOn([n()], "2027-01-10")).toHaveLength(1);
    expect(muralRunningOn([n({ active: false })], "2027-01-10")).toHaveLength(0);
  });

  it("início e fim são inclusivos: vale no primeiro e no último dia, não no dia antes nem no depois", () => {
    const r = n({ startDate: "2027-01-10", endDate: "2027-01-12" });
    expect(muralRunningOn([r], "2027-01-09")).toHaveLength(0);
    expect(muralRunningOn([r], "2027-01-10")).toHaveLength(1);
    expect(muralRunningOn([r], "2027-01-12")).toHaveLength(1);
    expect(muralRunningOn([r], "2027-01-13")).toHaveLength(0);
  });

  it("só início (sem fim) e só fim (sem início)", () => {
    expect(muralRunningOn([n({ startDate: "2027-01-10" })], "2030-01-01")).toHaveLength(1);
    expect(muralRunningOn([n({ endDate: "2027-01-10" })], "2020-01-01")).toHaveLength(1);
    expect(muralRunningOn([n({ endDate: "2027-01-10" })], "2027-01-11")).toHaveLength(0);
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
