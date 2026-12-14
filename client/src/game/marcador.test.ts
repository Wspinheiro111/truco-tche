import { describe, expect, it } from "vitest";
import { legacyMarkup } from "./legacyMarkup";
import { ajusta, leEstado, palitos, placarInicial, vencedor } from "./marcador";

describe("marcador de pontos (cartas reais)", () => {
  it("soma e tira pontos sem passar de 0 nem da meta", () => {
    let e = placarInicial(12);
    expect(ajusta(e, "nos", -1).nos).toBe(0);
    for (let i = 0; i < 20; i++) e = ajusta(e, "eles", 1);
    expect(e.eles).toBe(12);
    expect(vencedor(e)).toBe("eles");
    expect(vencedor(placarInicial())).toBeNull();
  });
  it("lê placar guardado e ignora lixo", () => {
    expect(leEstado('{"nos":5,"eles":99,"meta":24}')).toEqual({ nos: 5, eles: 24, meta: 24 });
    expect(leEstado("lixo")).toEqual(placarInicial());
    expect(leEstado('{"nos":"x","meta":7}')).toEqual(placarInicial());
  });
  it("palitos em grupos de cinco", () => {
    expect(palitos(0)).toBe("");
    expect(palitos(3)).toBe("|||");
    expect(palitos(7)).toBe("𝍸 ||");
  });
  it("a Home tem o atalho para o marcador", () => {
    expect(legacyMarkup).toContain("show('marcador-scr')");
    expect(legacyMarkup).toContain('id="marcador-scr"');
  });
});
