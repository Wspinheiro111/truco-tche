import { describe, expect, it } from "vitest";
import {
  ageOn,
  firstNameOf,
  isAdultOn,
  isValidBirthDate,
  latestAdultBirthDate,
  publicBirthday,
  sortBirthdays,
  weekDates,
  weekMonthDays,
} from "./birthdayRules";

describe("aniversariantes: datas e idade", () => {
  it("recusa data que não existe, antes de 1900 ou no futuro", () => {
    expect(isValidBirthDate("1990-02-30", "2026-12-19")).toBe(false);
    expect(isValidBirthDate("1899-12-31", "2026-12-19")).toBe(false);
    expect(isValidBirthDate("2027-01-01", "2026-12-19")).toBe(false);
    expect(isValidBirthDate("1990-1-1", "2026-12-19")).toBe(false);
    expect(isValidBirthDate("1990-05-17", "2026-12-19")).toBe(true);
    expect(isValidBirthDate("2026-12-19", "2026-12-19")).toBe(true);
  });

  it("a idade muda no dia do aniversário, não antes", () => {
    expect(ageOn("2008-12-19", "2026-12-18")).toBe(17);
    expect(ageOn("2008-12-19", "2026-12-19")).toBe(18);
    expect(isAdultOn("2008-12-20", "2026-12-19")).toBe(false);
    expect(isAdultOn("2008-12-19", "2026-12-19")).toBe(true);
  });

  it("o corte de maioridade do banco concorda com a regra de idade, inclusive em 29/02", () => {
    const hojes = ["2026-12-19", "2028-02-29", "2027-02-28", "2027-03-01", "2026-01-01"];
    for (const hoje of hojes) {
      const corte = latestAdultBirthDate(hoje);
      const [y] = hoje.split("-").map(Number);
      for (let delta = -400; delta <= 400; delta++) {
        const base = Date.parse(`${y - 18}-${hoje.slice(5)}T00:00:00Z`.replace("-02-29T", "-02-28T"));
        const nasc = new Date(base + delta * 86400000).toISOString().slice(0, 10);
        expect(nasc <= corte, `${nasc} em ${hoje}`).toBe(isAdultOn(nasc, hoje));
      }
    }
  });
});

describe("aniversariantes: semana", () => {
  it("a semana vai de domingo a sábado e contém hoje", () => {
    expect(weekDates("2026-12-19")).toEqual([
      "2026-12-13", "2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17", "2026-12-18", "2026-12-19",
    ]);
    expect(weekDates("2026-12-20")[0]).toBe("2026-12-20");
    expect(weekDates("2026-12-31")).toContain("2027-01-02");
  });

  it("quem nasceu em 29/02 comemora em 28/02 nos anos sem dia 29", () => {
    // 2027 não é bissexto: a semana de domingo 28/02 inclui quem nasceu em 29/02. Em 2028 (bissexto) o dia 29 existe.
    expect(weekMonthDays("2027-03-02")).toContain("02-29");
    expect(weekMonthDays("2028-03-01")).toContain("02-29");
    expect(weekMonthDays("2026-12-19")).not.toContain("02-29");
    const row = { name: "Maria Silva", birthDate: "1996-02-29" };
    expect(publicBirthday(row, "2027-03-02")).toMatchObject({ day: 28, month: 2 });
    expect(publicBirthday(row, "2028-03-01")).toMatchObject({ day: 29, month: 2 });
    // Em ano sem dia 29, a semana que não tem 28/02 não mostra a pessoa.
    expect(publicBirthday(row, "2027-03-09")).toBeNull();
  });

  it("com mais gente do que vagas: hoje primeiro, depois quem ainda vai fazer, por último quem já fez", () => {
    expect(weekMonthDays("2026-12-31")).toEqual(["12-31", "01-01", "01-02", "12-30", "12-29", "12-28", "12-27"]);
    // Nos anos sem dia 29, quem nasceu em 29/02 fica com a vez do 28/02.
    expect(weekMonthDays("2027-02-28")).toEqual(["02-28", "02-29", "03-01", "03-02", "03-03", "03-04", "03-05", "03-06"]);
    expect(weekMonthDays("2028-02-29")).toEqual(["02-29", "03-01", "03-02", "03-03", "03-04", "02-28", "02-27"]);
  });

  it("só entra quem comemora na semana, e a virada de ano funciona", () => {
    expect(publicBirthday({ name: "Ana Souza", birthDate: "1990-12-19" }, "2026-12-19")).toEqual({
      firstName: "Ana", day: 19, month: 12, weekday: 6, isToday: true,
    });
    expect(publicBirthday({ name: "Beto", birthDate: "1990-12-13" }, "2026-12-19")).toMatchObject({ day: 13, isToday: false });
    expect(publicBirthday({ name: "Caio", birthDate: "1990-12-12" }, "2026-12-19")).toBeNull();
    expect(publicBirthday({ name: "Dani", birthDate: "1990-01-02" }, "2026-12-31")).toMatchObject({ day: 2, month: 1 });
  });

  it("menor de 18 anos nunca aparece, mesmo com a data na semana", () => {
    expect(publicBirthday({ name: "Júnior", birthDate: "2010-12-19" }, "2026-12-19")).toBeNull();
    expect(publicBirthday({ name: "Lia", birthDate: "2008-12-19" }, "2026-12-19")).not.toBeNull();
  });

  it("o que vai para o jogo não tem ano, idade, e-mail nem id", () => {
    const item = publicBirthday({ name: "Ana Souza", birthDate: "1990-12-19" }, "2026-12-19")!;
    expect(Object.keys(item).sort()).toEqual(["day", "firstName", "isToday", "month", "weekday"]);
    expect(JSON.stringify(item)).not.toMatch(/1990|Souza/);
  });

  it("ordena por dia da semana e depois por nome", () => {
    const lista = sortBirthdays([
      { firstName: "Zeca", day: 14, month: 12, weekday: 1, isToday: false },
      { firstName: "Ana", day: 19, month: 12, weekday: 6, isToday: true },
      { firstName: "Bia", day: 14, month: 12, weekday: 1, isToday: false },
    ]);
    expect(lista.map(x => x.firstName)).toEqual(["Bia", "Zeca", "Ana"]);
  });
});

describe("aniversariantes: primeiro nome", () => {
  it("usa só a primeira palavra, limpa controle e limita o tamanho", () => {
    expect(firstNameOf("  Ana   Souza ")).toBe("Ana");
    expect(firstNameOf("Jo\u0000ão")).toBe("Jo");
    expect(firstNameOf("")).toBe("Jogador");
    expect(firstNameOf(null)).toBe("Jogador");
    expect(Array.from(firstNameOf("A".repeat(80))).length).toBe(30);
    expect(firstNameOf("<b>Ana</b> x")).toBe("<b>Ana</b>");
  });

  it("e-mail ou telefone digitado no campo do nome não vai para a Home", () => {
    expect(firstNameOf("ana.souza@example.test")).toBe("Jogador");
    expect(firstNameOf("ana@example.test Souza")).toBe("Jogador");
    expect(firstNameOf("51999990000")).toBe("Jogador");
    expect(firstNameOf("51-99999-0000 Ana")).toBe("Jogador");
    // Apelido com poucos números continua como a pessoa escreveu.
    expect(firstNameOf("Ana1990 Souza")).toBe("Ana1990");
  });
});
