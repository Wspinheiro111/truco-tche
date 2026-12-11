import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CARD_IMGS, cimg, preloadCard, preloadCards } from "./cards";

describe("adaptador modular de cartas", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("aponta as quarenta cartas para os arquivos do baralho em /cartas, sem Base64", () => {
    const urls = Object.values(CARD_IMGS).flatMap((suit) => Object.values(suit));
    expect(urls).toHaveLength(40);
    expect(urls.every((url) => /^\/cartas\/(ouros|bastos|espadas|copas)-(1|2|3|4|5|6|7|10|11|12)\.jpg$/.test(url))).toBe(true);
  });

  it("resolve a carta e salva a URL gerenciada no cache local", () => {
    const setItem = vi.fn();
    vi.stubGlobal("localStorage", { setItem });

    const url = cimg({ suit: "Espadas", rank: 1 });

    expect(url).toBe("/cartas/espadas-1.jpg");
    expect(setItem).toHaveBeenCalledWith("truco-meu-galo:card-url:Espadas:1", url);
    expect(cimg({ suit: "Espadas", rank: 8 })).toBe("");
  });

  it("faz preload somente para cartas resolvidas", () => {
    const created: Array<{ src: string }> = [];
    vi.stubGlobal("Image", class {
      src = "";
      constructor() { created.push(this); }
    });

    preloadCards([{ suit: "Ouros", rank: 7 }, { suit: "Copas", rank: 12 }]);
    preloadCard({ suit: "Bastos", rank: 8 });

    expect(created).toHaveLength(2);
    expect(created.map((image) => image.src)).toEqual(["/cartas/ouros-7.jpg", "/cartas/copas-12.jpg"]);
  });

  it("tem o arquivo de cada carta em client/public", () => {
    const urls = Object.values(CARD_IMGS).flatMap((suit) => Object.values(suit));
    const missing = urls.filter((url) => !existsSync(join(__dirname, "../../public", url)));
    expect(missing).toEqual([]);
  });
});
