// Relato de 26/12: "uma das cartas não virou, ficou sem ver a imagem". Enquanto a imagem da carta baixava, a carta
// ficava toda em branco, sem valor nem naipe. Agora o valor e o naipe aparecem até a arte chegar, a imagem que falha
// é pedida de novo e o baralho em uso é baixado antes da partida online.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { CARD_DECKS } from "./cardsManifest";

const runtime = readFileSync(resolve(process.cwd(), "client/public/game-runtime.js"), "utf8");
const css = readFileSync(resolve(process.cwd(), "client/src/game/game.css"), "utf8");
function slice(from: string, to: string) {
  const a = runtime.indexOf(from);
  const b = runtime.indexOf(to, a);
  if (a < 0 || b < 0) throw new Error(`trecho não achado: ${from}`);
  return runtime.slice(a, b);
}

class El {
  attrs: Record<string, string> = {};
  kids: El[] = [];
  classes = new Set<string>();
  handlers: Record<string, Array<() => void>> = {};
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  textContent = "";
  className = "";
  alt = "";
  isConnected = true;
  requests: string[] = [];
  constructor(public tag: string, public complete: boolean, public naturalWidth = 0) {}
  classList = { add: (c: string) => { this.classes.add(c); }, remove: (c: string) => { this.classes.delete(c); } };
  setAttribute(k: string, v: string) { this.attrs[k] = v; if (k === "src") this.requests.push(v); }
  getAttribute(k: string) { return this.attrs[k] ?? null; }
  hasAttribute(k: string) { return k in this.attrs; }
  set src(v: string) { this.setAttribute("src", v); }
  appendChild(c: El) { this.kids.push(c); return c; }
  addEventListener(t: string, fn: () => void) { (this.handlers[t] ||= []).push(fn); }
  fire(t: "load" | "error") { (this.handlers[t] || []).forEach(fn => fn()); (t === "load" ? this.onload : this.onerror)?.(); }
}

function load(opts: { cached?: boolean; broken?: boolean; saveData?: boolean } = {}) {
  const made: El[] = [];
  const timers: Array<{ fn: () => void; ms: number }> = [];
  const cfg: { deck?: string } = {};
  const context: Record<string, unknown> = {
    window: { __TRUCO_CARD_DECKS: CARD_DECKS }, CARD_IMGS: CARD_DECKS["1"], CFG: cfg,
    SUIT_SYMBOLS: { Copas: "♥" },
    navigator: opts.saveData ? { connection: { saveData: true } } : {},
    document: { createElement: (tag: string) => { const el = new El(tag, !!(opts.cached || opts.broken), opts.cached ? 640 : 0); made.push(el); return el; } },
    setTimeout: (fn: () => void, ms: number) => { timers.push({ fn, ms }); return timers.length; },
  };
  vm.createContext(context);
  vm.runInContext(slice("const CARD_DECKS = window.__TRUCO_CARD_DECKS", "//  PROFILE & STATS"), context);
  vm.runInContext(slice("function renderReadableCard(", "function renderTable("), context);
  const card = () => {
    const holder = new El("div", false);
    context.__h = holder;
    vm.runInContext("renderReadableCard(__h, { suit: 'Copas', rank: 11 })", context);
    return { holder, img: holder.kids[0], caption: holder.kids[1] };
  };
  const warm = () => vm.runInContext("warmDeck()", context);
  const tick = () => { const t = timers.shift(); t?.fn(); return t?.ms; };
  return { card, warm, tick, timers, made, cfg };
}

describe("a carta nunca fica em branco enquanto a imagem baixa", () => {
  it("imagem a caminho: valor e naipe à vista; imagem pronta: só a arte", () => {
    const { holder, img, caption } = load().card();
    expect(caption.textContent).toBe("11 Copas");
    expect(holder.classes.has("card-img-loading")).toBe(true);
    img.fire("load");
    expect(holder.classes.has("card-img-loading")).toBe(false);
    expect(holder.classes.has("card-img-failed")).toBe(false);
  });

  it("imagem que já estava no aparelho: a arte aparece direto, sem piscar o texto", () => {
    expect(load({ cached: true }).card().holder.classes.has("card-img-loading")).toBe(false);
  });

  it("imagem completa mas quebrada: valor e naipe à vista", () => {
    expect(load({ broken: true }).card().holder.classes.has("card-img-loading")).toBe(true);
  });

  it("o CSS só esconde o valor e o naipe quando a imagem não está carregando nem falhou", () => {
    expect(css).toContain(".readable-card:has(img):not(.card-img-failed,.card-img-loading) .card-caption{display:none}");
  });
});

describe("a imagem que falhou é pedida de novo", () => {
  it("falha, espera, pede outra vez e a arte volta", () => {
    const h = load();
    const { holder, img } = h.card();
    img.fire("error");
    expect(holder.classes.has("card-img-failed")).toBe(true);
    expect(holder.classes.has("card-img-loading")).toBe(false);
    expect(img.requests).toHaveLength(1);
    expect(h.tick()).toBe(1000);
    // Endereço diferente do que falhou: o Safari não pede de novo o mesmo endereço no mesmo elemento.
    expect(img.requests[1]).toBe(`${img.requests[0]}?r=1`);
    img.fire("load");
    expect(holder.classes.has("card-img-failed")).toBe(false);
    expect(h.timers).toHaveLength(0);
  });

  it("a rede que não volta não gera pedidos sem fim", () => {
    const h = load();
    const { img } = h.card();
    const waits: Array<number | undefined> = [];
    img.fire("error");
    while (h.timers.length) { waits.push(h.tick()); img.fire("error"); }
    expect(waits).toEqual([1000, 2000, 4000, 8000, 8000, 8000]);
    expect(img.requests.at(-1)).toBe(`${img.requests[0]}?r=6`);
  });

  it("carta que saiu da tela ou trocou de baralho não pede a imagem antiga", () => {
    const h = load();
    const gone = h.card().img;
    gone.fire("error"); gone.isConnected = false; h.tick();
    expect(gone.requests).toHaveLength(1);
    const swapped = h.card().img;
    swapped.fire("error"); swapped.setAttribute("src", "/cartas/copas-11.jpg"); h.tick();
    expect(swapped.requests).toHaveLength(2);
  });
});

describe("o baralho em uso é baixado antes da partida", () => {
  const drain = (h: ReturnType<typeof load>, fail = -1) => { for (let i = 0; i < h.made.length; i++) h.made[i].fire(i === fail ? "error" : "load"); };

  it("três por vez, as 40 do Baralho 2, uma vez só", () => {
    const h = load();
    h.warm();
    expect(h.made).toHaveLength(3);
    drain(h);
    const urls = h.made.map(e => e.getAttribute("src"));
    expect(new Set(urls).size).toBe(40);
    expect(urls.every(u => u!.includes("/cartas2/"))).toBe(true);
    h.warm();
    expect(h.made).toHaveLength(40);
  });

  it("quem escolheu o Baralho 1 baixa o Baralho 1", () => {
    const h = load();
    h.cfg.deck = "1";
    h.warm(); drain(h);
    expect(h.made.every(e => e.getAttribute("src")!.includes("/cartas/"))).toBe(true);
  });

  it("se alguma falhou, a próxima abertura tenta de novo", () => {
    const h = load();
    h.warm(); drain(h, 5);
    expect(h.made).toHaveLength(40);
    h.warm();
    expect(h.made.length).toBeGreaterThan(40);
  });

  it("economia de dados ligada: nada é baixado antes da hora", () => {
    const h = load({ saveData: true });
    h.warm();
    expect(h.made).toHaveLength(0);
  });

  it("abrir o lobby online e as mesas chama o preparo", () => {
    expect(slice("function show(id){", "\n}\n")).toContain("if(id==='online-lobby'||id==='online-game'||id==='game')typeof warmDeck==='function'&&warmDeck();");
  });
});
