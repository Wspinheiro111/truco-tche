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
    expect(weekMonthDays("2027-03-02").flat()).toContain("02-29");
    expect(weekMonthDays("2028-03-01").flat()).toContain("02-29");
    expect(weekMonthDays("2026-12-19").flat()).not.toContain("02-29");
    const row = { name: "Maria Silva", birthDate: "1996-02-29" };
    expect(publicBirthday(row, "2027-03-02")).toMatchObject({ day: 28, month: 2 });
    expect(publicBirthday(row, "2028-03-01")).toMatchObject({ day: 29, month: 2 });
    // Em ano sem dia 29, a semana que não tem 28/02 não mostra a pessoa.
    expect(publicBirthday(row, "2027-03-09")).toBeNull();
  });

  it("com mais gente do que vagas: hoje primeiro, depois quem ainda vai fazer, por último quem já fez", () => {
    expect(weekMonthDays("2026-12-31")).toEqual([["12-31"], ["01-01"], ["01-02"], ["12-30"], ["12-29"], ["12-28"], ["12-27"]]);
    expect(weekMonthDays("2028-02-29")).toEqual([["02-29"], ["03-01"], ["03-02"], ["03-03"], ["03-04"], ["02-28"], ["02-27"]]);
  });

  it("28/02 e 29/02 têm a mesma vez nos anos sem dia 29 (hoje, por vir ou já passado); em ano bissexto são dois dias", () => {
    expect(weekMonthDays("2027-02-28")).toEqual([["02-28", "02-29"], ["03-01"], ["03-02"], ["03-03"], ["03-04"], ["03-05"], ["03-06"]]);
    // Em 2029, 28/02 cai numa quarta-feira: na segunda ainda vem, na sexta já passou.
    expect(weekMonthDays("2029-02-26")).toEqual([["02-26"], ["02-27"], ["02-28", "02-29"], ["03-01"], ["03-02"], ["03-03"], ["02-25"]]);
    expect(weekMonthDays("2029-03-02")).toEqual([["03-02"], ["03-03"], ["03-01"], ["02-28", "02-29"], ["02-27"], ["02-26"], ["02-25"]]);
    expect(weekMonthDays("2028-02-28")).toEqual([["02-28"], ["02-29"], ["03-01"], ["03-02"], ["03-03"], ["03-04"], ["02-27"]]);
  });

  it("a vez de cada data de nascimento é a do dia em que a pessoa aparece no mural, em anos bissextos e comuns", () => {
    const utc = (ano: number, mes: number, dia: number) => new Date(Date.UTC(ano, mes - 1, dia));
    const nascimentos = Array.from({ length: 60 }, (_, k) => utc(1992, 2, 1 + k).toISOString().slice(0, 10)); // 01/02 a 31/03, com 29/02
    // De 2023 a 2036, 28/02 cai em todos os dias da semana em anos sem dia 29; 2100 é múltiplo de 4 e não é bissexto.
    for (const ano of [...Array.from({ length: 14 }, (_, k) => 2023 + k), 2100]) {
      for (let dia = 19; dia <= 38; dia++) { // de 19/02 a 09 ou 10/03: antes, durante e depois da virada do mês
        const data = utc(ano, 2, dia);
        const hoje = data.toISOString().slice(0, 10);
        const grupos = weekMonthDays(hoje);
        const erradas = nascimentos.filter(birthDate => {
          const visto = publicBirthday({ name: "Ana", birthDate }, hoje);
          // Hoje é a vez 0, depois os próximos dias, depois os que já passaram, do mais recente para o mais antigo.
          const vez = !visto ? -1 : visto.weekday >= data.getUTCDay() ? visto.weekday - data.getUTCDay() : 6 - visto.weekday;
          return grupos.findIndex(g => g.includes(birthDate.slice(5))) !== vez;
        });
        expect(erradas, hoje).toEqual([]);
        expect(new Set(grupos.flat()).size, `${hoje}: nenhuma data repetida`).toBe(grupos.flat().length);
      }
    }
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
