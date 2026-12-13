// Baralho 2 opcional (escolha em Ajustes). O Baralho 1 (client/public/cartas) segue intacto e é o padrão;
// o Baralho 2 (client/public/cartas2) só troca a arte, sem mexer em regras, naipes ou valores.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { CARD_DECKS, CARD_DECK_IDS, CARD_URLS_DECK2, DEFAULT_CARD_DECK } from "./cardsManifest";
import CARD_URLS from "./cardsManifest";

const root = process.cwd();
const runtime = readFileSync(resolve(root, "client/public/game-runtime.js"), "utf8");
const markup = readFileSync(resolve(root, "client/src/game/legacyMarkup.ts"), "utf8");
const css = readFileSync(resolve(root, "client/src/game/game.css"), "utf8");

const SUITS = ["Ouros", "Bastos", "Espadas", "Copas"] as const;
const RANKS = [1, 2, 3, 4, 5, 6, 7, 10, 11, 12];

describe("Baralho 2: arquivos e manifesto", () => {
  it("tem as 40 cartas em /cartas2, com os mesmos nomes do Baralho 1", () => {
    const urls = SUITS.flatMap((s) => RANKS.map((r) => CARD_URLS_DECK2[s][r]));
    expect(urls).toHaveLength(40);
    expect(urls.every((u) => /^\/cartas2\/(ouros|bastos|espadas|copas)-(1|2|3|4|5|6|7|10|11|12)\.jpg$/.test(u))).toBe(true);
    expect(urls.filter((u) => !existsSync(resolve(root, "client/public", u.slice(1))))).toEqual([]);
    const names = (dir: string) => readdirSync(resolve(root, "client/public", dir)).filter((n) => n !== "verso.jpg").sort();
    expect(names("cartas2")).toEqual(names("cartas"));
  });

  it("o Baralho 1 continua apontando para /cartas e é o padrão", () => {
    expect(DEFAULT_CARD_DECK).toBe("1");
    expect(CARD_DECK_IDS).toEqual(["1", "2"]);
    expect(CARD_DECKS["1"]).toBe(CARD_URLS);
    expect(SUITS.every((s) => RANKS.every((r) => CARD_URLS[s][r] === `/cartas/${s.toLowerCase()}-${r}.jpg`))).toBe(true);
  });

  it("não depende de endereço externo nem de Base64", () => {
    expect(SUITS.flatMap((s) => RANKS.map((r) => CARD_URLS_DECK2[s][r])).some((u) => /^(https?:|data:)/.test(u))).toBe(false);
  });
});

// Trecho do runtime que escolhe a imagem (cimg) e troca o baralho (setDeck, swapCardImages).
function load(cfg: Record<string, unknown>, imgs: Array<{ src: string; inPicker?: boolean; parent?: { classList: { remove: (c: string) => void } } }> = []) {
  const store: Record<string, string> = {};
  const picker = [
    { attrs: { "data-deck": "1", "aria-checked": "true" } as Record<string, string>, on: true, tabIndex: 0 },
    { attrs: { "data-deck": "2", "aria-checked": "false" } as Record<string, string>, on: false, tabIndex: -1 },
  ].map((b) => ({
    ...b,
    getAttribute(n: string) { return this.attrs[n]; },
    setAttribute(n: string, v: string) { this.attrs[n] = v; },
    classList: { toggle: (_c: string, on: boolean) => { b.on = on; } },
  }));
  const images = imgs.map((i) => ({
    ...i,
    getAttribute(n: string) { return n === "src" ? this.src : null; },
    setAttribute(n: string, v: string) { if (n === "src") this.src = v; },
    parentElement: i.parent || null,
    closest(sel: string) { return sel === "#cfg-deck" && i.inPicker ? {} : null; },
  }));
  const context: Record<string, unknown> = {
    window: {
      __TRUCO_CARD_DECKS: {
        "1": { Espadas: { 1: "https://x.test/cartas/espadas-1.jpg" } },
        "2": { Espadas: { 1: "https://x.test/cartas2/espadas-1.jpg" } },
      },
    },
    CFG: cfg,
    CARD_IMGS: { Espadas: { 1: "https://x.test/cartas/espadas-1.jpg" } },
    // saveCfg real grava CFG em truco_cfg; aqui só o efeito que importa (ele já foi conferido no PR do Ajustes).
    saveCfg: () => { store.truco_cfg = JSON.stringify(cfg); },
    document: {
      createElement: () => ({ src: "" }),
      querySelectorAll: (sel: string) => (sel === "img" ? images : sel === "#cfg-deck [data-deck]" ? picker : []),
      querySelector: () => null,
    },
  };
  vm.createContext(context);
  const from = runtime.indexOf("const CARD_DECKS = window.__TRUCO_CARD_DECKS");
  const to = runtime.indexOf("function onDeckKey(ev){");
  expect(from).toBeGreaterThan(-1);
  expect(to).toBeGreaterThan(from);
  // `const` e `let` não ficam no objeto do contexto: o trecho roda com CFG apontando para o objeto passado.
  vm.runInContext(runtime.slice(from, to), context);
  return { context, store, images, picker, cfg, run: (code: string) => vm.runInContext(code, context) };
}

describe("Baralho 2: escolha no runtime", () => {
  const card = "cimg({suit:'Espadas',rank:1})";

  it("sem escolha guardada usa o Baralho 1", () => {
    expect(load({}).run(card)).toBe("https://x.test/cartas/espadas-1.jpg");
  });

  it("com deck '2' usa o Baralho 2; valor estranho cai no Baralho 1", () => {
    expect(load({ deck: "2" }).run(card)).toBe("https://x.test/cartas2/espadas-1.jpg");
    for (const bad of ["3", 2, null, undefined, "", "<img>"]) {
      expect(load({ deck: bad }).run(card)).toBe("https://x.test/cartas/espadas-1.jpg");
    }
  });

  it("setDeck('2') guarda a escolha, marca o cartão certo e troca as imagens que já estão na tela", () => {
    const failedParent = { classList: { remove: (c: string) => { removed.push(c); } } };
    const removed: string[] = [];
    const h = load({ sfx: true, timer: 30, deck: "1" }, [
      { src: "https://x.test/cartas/espadas-1.jpg", parent: failedParent },
      { src: "/cartas/ouros-7.jpg" },
      { src: "/cartas/verso.jpg" },
      { src: "/icons/outra.png" },
      { src: "/cartas/ouros-12.jpg", inPicker: true },
      { src: "/cartas2/ouros-12.jpg", inPicker: true },
    ]);
    h.run("setDeck('2')");
    expect(JSON.parse(h.store.truco_cfg)).toEqual({ sfx: true, timer: 30, deck: "2" });
    expect(h.images.map((i) => i.src)).toEqual([
      "https://x.test/cartas2/espadas-1.jpg",
      "/cartas2/ouros-7.jpg",
      "/cartas/verso.jpg", // o verso é o mesmo nos dois baralhos
      "/icons/outra.png",
      "/cartas/ouros-12.jpg", // miniaturas do seletor: cada uma segue com o próprio baralho
      "/cartas2/ouros-12.jpg",
    ]);
    expect(removed).toEqual(["card-img-failed"]);
    expect(h.picker.map((b) => b.attrs["aria-checked"])).toEqual(["false", "true"]);
    expect(h.picker.map((b) => b.tabIndex)).toEqual([-1, 0]);
    h.run("setDeck('1')");
    expect(h.images.map((i) => i.src)).toEqual(["https://x.test/cartas/espadas-1.jpg", "/cartas/ouros-7.jpg", "/cartas/verso.jpg", "/icons/outra.png", "/cartas/ouros-12.jpg", "/cartas2/ouros-12.jpg"]);
    expect(JSON.parse(h.store.truco_cfg).deck).toBe("1");
  });

  it("setDeck com valor inválido volta ao Baralho 1", () => {
    const h = load({ deck: "2" });
    h.run("setDeck('9')");
    expect(JSON.parse(h.store.truco_cfg).deck).toBe("1");
  });
});

describe("Baralho 2: Ajustes", () => {
  it("o painel tem o grupo de escolha com Baralho 1 (Atual) e Baralho 2 (Novo), acessível", () => {
    expect(markup).toContain('id=\\"cfg-deck\\"');
    expect(markup).toContain('role=\\"radiogroup\\"');
    expect(markup).toContain('data-deck=\\"1\\"');
    expect(markup).toContain('data-deck=\\"2\\"');
    expect(markup).toContain("Baralho 1");
    expect(markup).toContain("Baralho 2");
    expect(markup).toContain("setDeck('2')");
    expect((markup.match(/role=\\"radio\\"/g) || []).length).toBe(2);
  });

  it("a escolha é lida ao abrir os Ajustes e o padrão salvo é o Baralho 1", () => {
    expect(runtime).toContain("deck:'1'}");
    expect(runtime).toMatch(/set\('cfg-voice',CFG\.voice\|\|false\);\s*renderDeckPicker\(\);/);
  });

  it("os estilos do seletor existem, com foco visível", () => {
    expect(css).toContain(".deck-pick");
    expect(css).toContain(".deck-opt:focus-visible");
  });
});
