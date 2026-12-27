// Baralho 2 (escolha em Ajustes) é o padrão desde o PR #52; o Baralho 1 (client/public/cartas) segue intacto e
// escolhível. O Baralho 2 (client/public/cartas2) só troca a arte, sem mexer em regras, naipes ou valores.
// Rodada 2 do PR #52: P3-52-01 (inicialização real: DEFAULT_CFG e loadCfg) e P3-52-02 (ambiente simulado no padrão novo).
// Rodada 2 da auditoria do GPT (PR #50): P2-050-01 (texto de reserva a cada falha da imagem), P2-050-02
// (a troca só mexe nas imagens marcadas como carta), P3-050-03 (setas circulares e atalhos da partida),
// P3-050-04 (contraste do foco) e P3-050-05 (troca visual mesmo sem armazenamento).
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

  it("as 40 imagens do Baralho 2 são JPEG inteiros de 640x960", () => {
    const bad: string[] = [];
    for (const s of SUITS) for (const r of RANKS) {
      const buf = readFileSync(resolve(root, "client/public", CARD_URLS_DECK2[s][r].slice(1)));
      const dims = jpegSize(buf);
      const whole = buf[0] === 0xff && buf[1] === 0xd8 && buf[buf.length - 2] === 0xff && buf[buf.length - 1] === 0xd9;
      if (!whole || !dims || dims.width !== 640 || dims.height !== 960) bad.push(`${s}-${r}: ${JSON.stringify(dims)} inteiro=${whole}`);
    }
    expect(bad).toEqual([]);
  });

  it("o Baralho 1 continua apontando para /cartas; o padrão é o Baralho 2", () => {
    expect(DEFAULT_CARD_DECK).toBe("2");
    expect(CARD_DECK_IDS).toEqual(["1", "2"]);
    expect(CARD_DECKS["1"]).toBe(CARD_URLS);
    expect(SUITS.every((s) => RANKS.every((r) => CARD_URLS[s][r] === `/cartas/${s.toLowerCase()}-${r}.jpg`))).toBe(true);
  });

  it("não depende de endereço externo nem de Base64", () => {
    expect(SUITS.flatMap((s) => RANKS.map((r) => CARD_URLS_DECK2[s][r])).some((u) => /^(https?:|data:)/.test(u))).toBe(false);
  });
});

// Altura e largura do quadro (SOF0..SOF15, menos DHT/JPG/DAC) de um JPEG.
function jpegSize(buf: Buffer): { width: number; height: number } | null {
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) return null;
    const marker = buf[i + 1];
    const len = buf.readUInt16BE(i + 2);
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    }
    i += 2 + len;
  }
  return null;
}

// ── Um DOM pequeno, o bastante para os trechos do runtime ──
type Listener = { fn: (ev: unknown) => void; once: boolean };
class FakeEl {
  tag: string;
  attrs: Record<string, string> = {};
  children: FakeEl[] = [];
  parentElement: FakeEl | null = null;
  classes = new Set<string>();
  listeners: Record<string, Listener[]> = {};
  textContent = "";
  innerHTML = "";
  tabIndex = -1;
  checked = false;
  value = "";
  complete = false; // imagem ainda a caminho
  naturalWidth = 0;
  isConnected = true;
  constructor(tag: string, private doc: FakeDoc) { this.tag = tag.toUpperCase(); }
  get className() { return [...this.classes].join(" "); }
  set className(v: string) { this.classes = new Set(v.split(/\s+/).filter(Boolean)); }
  classList = {
    add: (...c: string[]) => c.forEach((x) => this.classes.add(x)),
    remove: (...c: string[]) => c.forEach((x) => this.classes.delete(x)),
    contains: (c: string) => this.classes.has(c),
    toggle: (c: string, on?: boolean) => { const want = on ?? !this.classes.has(c); if (want) this.classes.add(c); else this.classes.delete(c); return want; },
  };
  get src() { return this.attrs.src ?? ""; }
  set src(v: string) { this.setAttribute("src", v); }
  get alt() { return this.attrs.alt ?? ""; }
  set alt(v: string) { this.attrs.alt = v; }
  get id() { return this.attrs.id ?? ""; }
  set id(v: string) { this.attrs.id = v; }
  setAttribute(k: string, v: string) { this.attrs[k] = String(v); }
  getAttribute(k: string) { return k in this.attrs ? this.attrs[k] : null; }
  hasAttribute(k: string) { return k in this.attrs; }
  appendChild(c: FakeEl) { c.parentElement = this; this.children.push(c); return c; }
  addEventListener(type: string, fn: (ev: unknown) => void, opts?: { once?: boolean }) {
    (this.listeners[type] ||= []).push({ fn, once: !!opts?.once });
  }
  fire(type: "error" | "load") {
    const ls = this.listeners[type] || [];
    this.listeners[type] = ls.filter((l) => !l.once);
    ls.forEach((l) => l.fn({ type, target: this }));
  }
  focus() { this.doc.activeElement = this; }
  closest(sel: string): FakeEl | null {
    if (sel === ".readable-card") {
      for (let el: FakeEl | null = this; el; el = el.parentElement) if (el.classes.has("readable-card")) return el;
      return null;
    }
    const m = /^#([\w-]+)$/.exec(sel);
    if (!m) throw new Error(`closest não previsto: ${sel}`);
    for (let el: FakeEl | null = this; el; el = el.parentElement) if (el.id === m[1]) return el;
    return null;
  }
}
class FakeDoc {
  body = new FakeEl("body", this);
  activeElement: FakeEl | null = null;
  createElement(tag: string) { return new FakeEl(tag, this); }
  all(): FakeEl[] {
    const out: FakeEl[] = [];
    const walk = (el: FakeEl) => { out.push(el); el.children.forEach(walk); };
    walk(this.body);
    return out;
  }
  querySelectorAll(sel: string): FakeEl[] {
    if (sel === "img") return this.all().filter((e) => e.tag === "IMG");
    if (sel === "img[data-card-art]") return this.all().filter((e) => e.tag === "IMG" && e.hasAttribute("data-card-art"));
    if (sel === "#cfg-deck [data-deck]") return this.all().filter((e) => e.hasAttribute("data-deck") && e.closest("#cfg-deck"));
    throw new Error(`seletor não previsto: ${sel}`);
  }
  querySelector(sel: string): FakeEl | null {
    const m = /^#cfg-deck \[data-deck="(\w+)"\]$/.exec(sel);
    if (m) return this.querySelectorAll("#cfg-deck [data-deck]").find((b) => b.getAttribute("data-deck") === m[1]) || null;
    if (sel === ".replay-info") return this.all().find((e) => e.classes.has("replay-info")) || null;
    throw new Error(`seletor não previsto: ${sel}`);
  }
  getElementById(id: string) { return this.all().find((e) => e.id === id) || null; }
}

function slice(start: string, end: string) {
  const from = runtime.indexOf(start);
  const to = runtime.indexOf(end, from);
  expect(from, start).toBeGreaterThan(-1);
  expect(to, end).toBeGreaterThan(from);
  return runtime.slice(from, to);
}

type Harness = ReturnType<typeof load>;
// Carrega cimg/setDeck/swapCardImages/onDeckKey, renderReadableCard, o saveCfg real e o quadro do replay,
// com o painel de Ajustes montado (seletor com as miniaturas e os controles que saveCfg lê).
// Com opts.real, não injeta CFG: roda o DEFAULT_CFG e o loadCfg reais do runtime sobre o armazenamento simulado
// (opts.stored = conteúdo inicial de truco_cfg, texto cru) e deixa o seletor como o loadCfg + renderDeckPicker o deixam.
// Com opts.noManifest, o manifesto do Baralho 2 não chega (window.__TRUCO_CARD_DECKS ausente).
function load(cfg: Record<string, unknown> = {}, opts: { storageFails?: boolean; real?: boolean; stored?: string | null; noManifest?: boolean; store?: Record<string, string> } = {}) {
  const doc = new FakeDoc();
  const store: Record<string, string> = opts.store ?? {};
  if (opts.stored != null) store.truco_cfg = opts.stored;
  const add = (parent: FakeEl, tag: string, attrs: Record<string, string> = {}) => {
    const el = doc.createElement(tag);
    Object.entries(attrs).forEach(([k, v]) => (k === "class" ? (el.className = v) : el.setAttribute(k, v)));
    return parent.appendChild(el);
  };
  // Painel de Ajustes
  const sheet = add(doc.body, "div", { class: "settings-sheet" });
  const inputs: Record<string, Partial<FakeEl>> = {
    "cfg-sfx": { checked: true }, "cfg-amb": { checked: false }, "cfg-timer": { value: "45" },
    "cfg-vals": { checked: true }, "cfg-speed": { value: "3" }, "cfg-kbd": { checked: true },
  };
  Object.entries(inputs).forEach(([id, props]) => Object.assign(add(sheet, "input", { id }), props));
  const picker = add(sheet, "div", { id: "cfg-deck", role: "radiogroup" });
  // Como o markup real: o Baralho 2 (padrão) abre marcado, com tabindex 0; o 1 fora da sequência de Tab.
  const b1 = add(picker, "button", { class: "deck-opt", role: "radio", "data-deck": "1", "aria-checked": "false", tabindex: "-1" });
  const b2 = add(picker, "button", { class: "deck-opt on", role: "radio", "data-deck": "2", "aria-checked": "true" });
  b1.tabIndex = -1;
  b2.tabIndex = 0;
  add(b1, "img", { src: "/cartas/ouros-12.jpg" });
  add(b2, "img", { src: "/cartas2/ouros-12.jpg" });
  // Replay
  add(doc.body, "div", { id: "rp-ai-cards" });
  add(doc.body, "div", { id: "rp-hu-cards" });
  add(doc.body, "div", { class: "replay-info" });
  const table = add(doc.body, "div", { id: "mesa" });

  const timers: Array<{ fn: () => void; ms: number }> = [];
  const context: Record<string, unknown> = {
    window: opts.noManifest ? {} : { __TRUCO_CARD_DECKS: CARD_DECKS },
    CARD_IMGS: CARD_DECKS["1"],
    ...(opts.real ? {} : { CFG: cfg }),
    SUIT_SYMBOLS: { Espadas: "E", Bastos: "B", Copas: "C", Ouros: "O" },
    document: doc,
    localStorage: {
      getItem: (k: string) => (k in store ? store[k] : null),
      setItem: (k: string, v: string) => { if (opts.storageFails) throw new Error("QuotaExceededError"); store[k] = v; },
    },
    setTimeout: (fn: () => void, ms: number) => timers.push({ fn, ms }), // a nova tentativa da imagem só roda com h.tick()
    _replayData: null,
    timerMax: 30,
    cpuReplayTable: () => ({ ai: [{ suit: "Copas", rank: 3 }], hu: [{ suit: "Bastos", rank: 1 }] }),
  };
  vm.createContext(context);
  vm.runInContext(slice("const CARD_DECKS = window.__TRUCO_CARD_DECKS", "//  PROFILE & STATS"), context);
  vm.runInContext(slice("function renderReadableCard(", "function renderTable("), context);
  if (opts.real) vm.runInContext(slice("const DEFAULT_CFG=", "function saveCfg(){"), context);
  vm.runInContext(slice("function saveCfg(){", "function applyCfg(){"), context);
  vm.runInContext(slice("function renderReplayFrame(idx) {", "function replayStep("), context);
  const run = (code: string) => vm.runInContext(code, context);
  if (opts.real) { run("loadCfg()"); run("renderDeckPicker()"); }
  const cfgNow = () => (opts.real ? (run("JSON.parse(JSON.stringify(CFG))") as Record<string, unknown>) : cfg);
  // Uma carta da mesa desenhada pelo caminho real (renderReadableCard), dentro da mesa.
  const card = (suit: string, rank: number) => {
    const holder = add(table, "div", { class: "tc" });
    (context as { __h?: FakeEl }).__h = holder;
    run(`renderReadableCard(__h, { suit: ${JSON.stringify(suit)}, rank: ${rank} }, true)`);
    return { holder, img: holder.children.find((c) => c.tag === "IMG")!, caption: holder.children.find((c) => c.tag === "SPAN")! };
  };
  const key = (k: string, target: FakeEl = doc.activeElement || b1) => {
    const ev = { key: k, target, prevented: false, stopped: false, preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; } };
    (context as { __ev?: unknown }).__ev = ev;
    run("onDeckKey(__ev)");
    return ev;
  };
  const checked = () => [b1, b2].map((b) => b.getAttribute("aria-checked"));
  const tick = () => { const t = timers.shift(); t?.fn(); return t?.ms; };
  return { doc, store, run, card, key, timers, tick, checked, b1, b2, add, table, get cfg() { return cfgNow(); }, context };
}

describe("Baralho 2: qual baralho vale", () => {
  const url = (h: Harness) => h.card("Espadas", 1).img.getAttribute("src");

  it("sem escolha guardada usa o Baralho 2 (padrão)", () => {
    expect(url(load({}))).toBe("/cartas2/espadas-1.jpg");
  });

  it("só o deck '1' escolhido usa o Baralho 1; qualquer outro valor cai no padrão (Baralho 2)", () => {
    expect(url(load({ deck: "1" }))).toBe("/cartas/espadas-1.jpg");
    for (const bad of ["2", "3", 1, 2, null, undefined, "", "<img>", {}, ["1"]]) {
      expect(url(load({ deck: bad })), JSON.stringify(bad)).toBe("/cartas2/espadas-1.jpg");
    }
  });
});

describe("P2-050-01: a carta continua legível a cada falha da imagem", () => {
  it("a imagem desenhada fica marcada com a carta que ela mostra", () => {
    const { img } = load({}).card("Ouros", 7);
    expect([img.getAttribute("data-card-art"), img.getAttribute("data-card-suit"), img.getAttribute("data-card-rank")]).toEqual(["", "Ouros", "7"]);
  });

  it("falha, troca de baralho, nova falha e recuperação: o valor e o naipe aparecem sempre que a imagem falha", () => {
    const h = load({ deck: "2" });
    const { holder, img, caption } = h.card("Espadas", 7);
    expect(caption.textContent).toBe("7 E");
    expect(holder.getAttribute("aria-label")).toBe("7 de Espadas");

    img.fire("error"); // 1ª falha (Baralho 2)
    expect(holder.classList.contains("card-img-failed")).toBe(true);

    h.run("setDeck('1')"); // troca: a reserva fica até a nova imagem carregar
    expect(img.getAttribute("src")).toBe("/cartas/espadas-7.jpg");
    expect(holder.classList.contains("card-img-failed")).toBe(true);
    img.fire("load"); // Baralho 1 carregou: a arte volta
    expect(holder.classList.contains("card-img-failed")).toBe(false);

    h.run("setDeck('2')");
    img.fire("error"); // 2ª falha no mesmo elemento
    expect(holder.classList.contains("card-img-failed")).toBe(true);
    img.fire("error"); // 3ª, ainda tratada
    expect(holder.classList.contains("card-img-failed")).toBe(true);
    img.fire("load"); // a rede voltou
    expect(holder.classList.contains("card-img-failed")).toBe(false);
    expect(caption.textContent).toBe("7 E");
  });

  // Rodada 1 do GPT no PR #99 (P2): a arte nova que demora não pode deixar a carta sem identificação.
  it("trocar de baralho mostra o valor e o naipe até a arte nova chegar", () => {
    const h = load({ deck: "2" });
    const { holder, img } = h.card("Espadas", 7);
    img.fire("load");
    expect(holder.classList.contains("card-img-loading")).toBe(false);
    let marked: boolean | null = null;
    const set = img.setAttribute.bind(img);
    img.setAttribute = (k, v) => { if (k === "src") marked = holder.classList.contains("card-img-loading"); set(k, v); };
    h.run("setDeck('1')");
    expect(marked).toBe(true); // a marca vem antes do endereço
    expect(holder.classList.contains("card-img-loading")).toBe(true);
    img.fire("load");
    expect(holder.classList.contains("card-img-loading")).toBe(false);
    h.run("setDeck('2')");
    img.fire("error"); // a nova falhou: vale a marca de falha
    expect([holder.classList.contains("card-img-loading"), holder.classList.contains("card-img-failed")]).toEqual([false, true]);
  });

  it("trocar para um baralho já baixado, ou escolher o mesmo, não pisca o texto", () => {
    const h = load({ deck: "2" });
    const { holder, img } = h.card("Espadas", 7);
    img.fire("load");
    h.run("setDeck('2')");
    expect(holder.classList.contains("card-img-loading")).toBe(false);
    img.complete = true;
    img.naturalWidth = 640;
    h.run("setDeck('1')");
    expect(holder.classList.contains("card-img-loading")).toBe(false);
  });

  // Rodada 2 do GPT no PR #99 (P3-099-R2-02): complete também é verdadeiro para a imagem que falhou.
  it("imagem completa mas quebrada mantém o valor e o naipe à vista na troca", () => {
    const h = load({ deck: "2" });
    const { holder, img } = h.card("Espadas", 7);
    img.fire("load");
    img.complete = true;
    h.run("setDeck('1')");
    expect(holder.classList.contains("card-img-loading")).toBe(true);
  });

  // Rodada 2 do GPT no PR #99 (P3-099-R2-01): Baralho 2, 1 e 2 de novo, com uma tentativa ainda marcada.
  it("ir e voltar de baralho descarta a tentativa de antes da troca", () => {
    const h = load({ deck: "2" });
    const { img } = h.card("Espadas", 7);
    img.fire("error");
    h.run("setDeck('1')");
    h.run("setDeck('2')");
    const src = img.getAttribute("src");
    expect(src).toBe("/cartas2/espadas-7.jpg");
    expect(h.tick()).toBe(1000); // a de antes da troca vence e não pede nada
    expect(img.getAttribute("src")).toBe(src);
    img.fire("error"); // a arte atual falhou: tem as próprias tentativas, desde o começo
    expect(h.timers.map((t) => t.ms)).toEqual([1000]);
    h.tick();
    expect(img.getAttribute("src")).toBe("/cartas2/espadas-7.jpg?r=1");
  });

  // Rodada 1 do GPT no PR #99 (P3): as tentativas de uma arte não gastam as da outra.
  it("esgotar as tentativas de um baralho não tira as do outro", () => {
    const h = load({ deck: "2" });
    const { img } = h.card("Espadas", 7);
    img.fire("error");
    for (let i = 0; i < 6; i++) { h.tick(); img.fire("error"); }
    expect(h.timers).toHaveLength(0); // esgotou
    h.run("setDeck('1')");
    const waits: Array<number | undefined> = [];
    img.fire("error");
    while (h.timers.length) { waits.push(h.tick()); expect(img.getAttribute("src")).toMatch(/^\/cartas\/espadas-7\.jpg\?r=\d+$/); img.fire("error"); }
    expect(waits).toEqual([1000, 2000, 4000, 8000, 8000, 8000]);
  });

  it("o tratamento de erro não é descartável (sem { once: true })", () => {
    const fn = slice("function renderReadableCard(", "function renderTable(");
    expect(fn).not.toContain("once: true");
    expect(fn).toContain("attachCardArt(art, card, element);");
    // Os ouvintes vêm antes do endereço, para não perder uma falha imediata.
    expect(fn.indexOf("attachCardArt(art, card, element);")).toBeLessThan(fn.indexOf("art.src = src;"));
  });
});

describe("P2-050-02: a troca só mexe nas imagens que são cartas do jogo", () => {
  it("imagens externas, de patrocinador, verso, miniaturas, valores inválidos e query string ficam intocadas", () => {
    const h = load({});
    const others: Record<string, string> = {
      patrocinador: "https://patrocinador.example/cartas/ouros-12.jpg",
      externa: "https://cdn.example.com/x/cartas2/copas-3.jpg",
      invalida: "/cartas/ouros-8.jpg",
      verso: "/cartas/verso.jpg",
      icone: "/icons/outra.png",
      comQuery: "/cartas/ouros-7.jpg?v=3",
    };
    const imgs = Object.fromEntries(Object.entries(others).map(([k, src]) => [k, h.add(h.table, "img", { src })]));
    // Imagem marcada, mas com número que o baralho não tem: o manifesto não acha, não mexe.
    const marcadaInvalida = h.add(h.table, "img", { src: "/cartas/ouros-1.jpg", "data-card-art": "", "data-card-suit": "Ouros", "data-card-rank": "8" });
    const marcadaNaipeEstranho = h.add(h.table, "img", { src: "/cartas/ouros-1.jpg", "data-card-art": "", "data-card-suit": "constructor", "data-card-rank": "1" });
    const { img } = h.card("Ouros", 7);

    h.run("setDeck('2')");
    h.run("setDeck('1')");
    h.run("setDeck('2')");

    expect(Object.fromEntries(Object.entries(imgs).map(([k, el]) => [k, el.getAttribute("src")]))).toEqual(others);
    expect(marcadaInvalida.getAttribute("src")).toBe("/cartas/ouros-1.jpg");
    expect(marcadaNaipeEstranho.getAttribute("src")).toBe("/cartas/ouros-1.jpg");
    expect(h.doc.querySelectorAll("#cfg-deck [data-deck]").map((b) => b.children[0].getAttribute("src")))
      .toEqual(["/cartas/ouros-12.jpg", "/cartas2/ouros-12.jpg"]);
    // A carta de verdade troca, com o endereço do manifesto.
    expect(img.getAttribute("src")).toBe(CARD_URLS_DECK2.Ouros[7]);
  });

  it("as cartas do replay também são marcadas e trocam", () => {
    const h = load({});
    h.context._replayData = { events: [{ type: "card_played", data: { player: "hu" }, score: { hu: 0, ai: 0 } }] };
    h.run("renderReplayFrame(0)");
    const replay = () => h.doc.all().filter((e) => e.tag === "IMG" && e.parentElement?.className === "replay-mini-card");
    expect(replay().map((i) => [i.getAttribute("src"), i.hasAttribute("data-card-art")])).toEqual([
      ["/cartas2/copas-3.jpg", true], ["/cartas2/bastos-1.jpg", true],
    ]);
    h.run("setDeck('1')");
    expect(replay().map((i) => i.getAttribute("src"))).toEqual(["/cartas/copas-3.jpg", "/cartas/bastos-1.jpg"]);
  });

  it("toda carta desenhada com cimg passa pela marcação (mão, mesa, histórico, online e replay)", () => {
    // renderReadableCard é o caminho de mão, mesa, histórico e online; o replay usa a miniatura própria.
    const uses = [...runtime.matchAll(/cimg\(/g)].map((m) => runtime.slice(Math.max(0, runtime.lastIndexOf("\n", m.index!) + 1), runtime.indexOf("\n", m.index!)));
    const outside = uses.filter((l) => !/function cimg\(|const u = cimg\(|const urls = DECK_SUITS\.flatMap\(.*cimg\(|const next = cimg\(|const src = cimg\(card\);|attachCardArt\(img, c\); img\.src = cimg\(c\)/.test(l));
    expect(outside).toEqual([]);
  });
});

describe("P3-050-03: setas circulares e atalhos da partida", () => {
  for (const start of ["1", "2"] as const) {
    for (const k of ["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp"]) {
      it(`a partir do Baralho ${start}, ${k} vai para o outro e leva o foco`, () => {
        const h = load({ deck: start });
        h.run("renderDeckPicker()");
        const from = start === "1" ? h.b1 : h.b2;
        from.focus();
        const ev = h.key(k, from);
        const other = start === "1" ? "2" : "1";
        expect(h.cfg.deck).toBe(other);
        expect(h.checked()).toEqual(other === "1" ? ["true", "false"] : ["false", "true"]);
        expect(h.doc.activeElement?.getAttribute("data-deck")).toBe(other);
        expect([h.b1.tabIndex, h.b2.tabIndex]).toEqual(other === "1" ? [0, -1] : [-1, 0]);
        expect([ev.prevented, ev.stopped]).toEqual([true, true]);
      });
    }
  }

  it("duas setas seguidas voltam ao começo (Baralho 2, o padrão, e o seletor abre nele)", () => {
    const h = load({});
    expect(h.checked()).toEqual(["false", "true"]);
    expect([h.b1.tabIndex, h.b2.tabIndex]).toEqual([-1, 0]);
    h.b2.focus();
    h.key("ArrowRight");
    expect(h.cfg.deck).toBe("1");
    expect(h.doc.activeElement).toBe(h.b1);
    h.key("ArrowRight");
    expect(h.cfg.deck).toBe("2");
    expect(h.doc.activeElement).toBe(h.b2);
  });

  it("nenhuma tecla do seletor chega aos atalhos da partida; Enter, Espaço e Tab mantêm o comportamento nativo", () => {
    for (const k of ["Enter", " ", "1", "2", "3", "t", "T", "e", "f", "?", "Escape", "Tab"]) {
      const h = load({ deck: "2" });
      const ev = h.key(k, h.b2);
      // stopPropagation: o atalho do document (1/2/3, T, E, F, Enter, Esc) não roda; sem preventDefault,
      // Enter e Espaço seguem ativando o botão (clique nativo, que chama setDeck) e Tab segue movendo o foco.
      expect([k, ev.stopped, ev.prevented]).toEqual([k, true, false]);
      expect(h.cfg.deck).toBe("2");
    }
  });

  it("o atalho da partida fica no document, em bolha: o stopPropagation do seletor o alcança", () => {
    // Se um dia o atalho passar a escutar na captura (true / { capture: true }), este teste avisa.
    expect(runtime).toMatch(/document\.addEventListener\('keydown',e=>\{\n  if\(!CFG\.kbd\)return;/);
    expect((runtime.match(/addEventListener\('keydown'/g) || []).length).toBe(1);
    expect(markup).toContain('onkeydown=\\"onDeckKey(event)\\"');
  });
});

describe("P3-050-05: a troca não depende de o armazenamento funcionar", () => {
  it("com o armazenamento recusando, seletor, CFG e cartas ficam coerentes e nada estoura", () => {
    const h = load({ sfx: true, timer: 30 }, { storageFails: true });
    const { img } = h.card("Copas", 12);
    expect(() => h.run("setDeck('2')")).not.toThrow();
    expect(h.cfg.deck).toBe("2");
    expect(h.checked()).toEqual(["false", "true"]);
    expect(img.getAttribute("src")).toBe("/cartas2/copas-12.jpg");
    expect(h.run("cimg({ suit: 'Ouros', rank: 1 })")).toBe("/cartas2/ouros-1.jpg");
    expect(h.store).toEqual({});
    // Pelas setas também.
    h.b2.focus();
    expect(() => h.key("ArrowLeft", h.b2)).not.toThrow();
    expect([h.cfg.deck, img.getAttribute("src"), h.doc.activeElement?.getAttribute("data-deck")]).toEqual(["1", "/cartas/copas-12.jpg", "1"]);
  });

  it("com o armazenamento funcionando, o saveCfg real grava o deck junto com os outros ajustes, na mesma chave", () => {
    const h = load({ sfx: false, timer: 30, deck: "1" });
    h.run("setDeck('2')");
    expect(Object.keys(h.store)).toEqual(["truco_cfg"]);
    expect(JSON.parse(h.store.truco_cfg)).toEqual({ sfx: true, timer: 45, deck: "2", ambient: false, showVals: true, speed: 3, kbd: true });
    h.run("setDeck('9')");
    expect(JSON.parse(h.store.truco_cfg).deck).toBe("1");
  });

  it("setDeck não cria chave nem chamada de gravação própria", () => {
    const fn = slice("function setDeck(id){", "function onDeckKey(ev){");
    expect(fn).not.toContain("localStorage");
    expect(fn).toMatch(/try\s*\{\s*saveCfg\(\);\s*\}\s*catch/);
  });
});

// P3-52-01: a inicialização real. Aqui o CFG não é injetado: roda o DEFAULT_CFG e o loadCfg do runtime sobre
// um armazenamento simulado, e o seletor fica como renderDeckPicker o deixa depois do loadCfg.
describe("P3-52-01: inicialização real (DEFAULT_CFG e loadCfg)", () => {
  const art = (h: Harness) => h.card("Espadas", 1).img.getAttribute("src");
  const stateOf = (h: Harness) => [h.checked(), [h.b1.tabIndex, h.b2.tabIndex], h.b1.classes.has("on"), h.b2.classes.has("on")];
  const DECK2 = [["false", "true"], [-1, 0], false, true];
  const DECK1 = [["true", "false"], [0, -1], true, false];

  it("o DEFAULT_CFG real traz deck '2' e os demais ajustes de antes", () => {
    const h = load({}, { real: true });
    expect(h.run("DEFAULT_CFG")).toMatchObject({ sfx: true, ambient: false, dark: false, timer: 30, showVals: true, speed: 2, kbd: true, deck: "2" });
  });

  it("armazenamento vazio: Baralho 2, cartas de /cartas2 e seletor marcando o 2", () => {
    const h = load({}, { real: true });
    expect(h.store).toEqual({});
    expect(h.cfg.deck).toBe("2");
    expect(art(h)).toBe("/cartas2/espadas-1.jpg");
    expect(stateOf(h)).toEqual(DECK2);
  });

  it("JSON corrompido: o catch do loadCfg mantém o padrão (Baralho 2) e nada estoura", () => {
    for (const bad of ["{", "não é json", "[1,", "undefined"]) {
      const h = load({}, { real: true, stored: bad });
      expect(h.cfg.deck, bad).toBe("2");
      expect(art(h), bad).toBe("/cartas2/espadas-1.jpg");
      expect(stateOf(h), bad).toEqual(DECK2);
    }
  });

  it("configuração antiga, sem deck: o ajuste antigo é preservado e o baralho é o padrão (2)", () => {
    const h = load({}, { real: true, stored: JSON.stringify({ sfx: false, timer: 60, speed: 3 }) });
    expect(h.cfg).toMatchObject({ sfx: false, timer: 60, speed: 3, deck: "2" });
    expect(art(h)).toBe("/cartas2/espadas-1.jpg");
    expect(stateOf(h)).toEqual(DECK2);
  });

  it("preferência gravada: '1' fica no Baralho 1, '2' no Baralho 2", () => {
    const one = load({}, { real: true, stored: JSON.stringify({ deck: "1", sfx: false }) });
    expect(one.cfg).toMatchObject({ deck: "1", sfx: false });
    expect(art(one)).toBe("/cartas/espadas-1.jpg");
    expect(stateOf(one)).toEqual(DECK1);
    const two = load({}, { real: true, stored: JSON.stringify({ deck: "2" }) });
    expect(art(two)).toBe("/cartas2/espadas-1.jpg");
    expect(stateOf(two)).toEqual(DECK2);
  });

  it("valor desconhecido gravado cai no padrão (Baralho 2)", () => {
    for (const bad of ["9", 1, 2, null, "", "<img>", ["1"], {}]) {
      const h = load({}, { real: true, stored: JSON.stringify({ deck: bad }) });
      expect(art(h), JSON.stringify(bad)).toBe("/cartas2/espadas-1.jpg");
      expect(stateOf(h), JSON.stringify(bad)).toEqual(DECK2);
    }
  });

  it("manifesto do Baralho 2 indisponível: cai no Baralho 1, com padrão, com '2' gravado e com valor estranho", () => {
    for (const stored of [null, JSON.stringify({ deck: "2" }), JSON.stringify({ deck: "9" }), JSON.stringify({ deck: "1" })]) {
      const h = load({}, { real: true, noManifest: true, stored });
      expect(h.run("cardDeckId()"), String(stored)).toBe("1");
      expect(art(h), String(stored)).toBe("/cartas/espadas-1.jpg");
    }
  });

  it("persistência após reinicializar: a escolha gravada volta igual, nos dois sentidos", () => {
    const first = load({}, { real: true });
    first.run("setDeck('1')");
    expect(JSON.parse(first.store.truco_cfg).deck).toBe("1");
    const second = load({}, { real: true, store: first.store });
    expect(second.cfg.deck).toBe("1");
    expect(art(second)).toBe("/cartas/espadas-1.jpg");
    expect(stateOf(second)).toEqual(DECK1);
    second.run("setDeck('2')");
    const third = load({}, { real: true, store: second.store });
    expect(third.cfg.deck).toBe("2");
    expect(art(third)).toBe("/cartas2/espadas-1.jpg");
    expect(stateOf(third)).toEqual(DECK2);
  });

  it("mexer em outro ajuste sem escolher baralho grava o padrão novo (2), sem trocar a preferência de ninguém", () => {
    const h = load({}, { real: true });
    h.run("saveCfg()");
    expect(JSON.parse(h.store.truco_cfg).deck).toBe("2");
    const old = load({}, { real: true, stored: JSON.stringify({ deck: "1" }) });
    old.run("saveCfg()");
    expect(JSON.parse(old.store.truco_cfg).deck).toBe("1");
  });
});

// ── Contraste, com os tokens do próprio game.css ──
function tokens(block: string): Record<string, string> {
  const body = new RegExp(`(^|\\n)${block.replace(".", "\\.")}\\{([^}]*)\\}`).exec(css)?.[2] ?? "";
  const full = (hex: string) => (hex.length === 4 ? "#" + [...hex.slice(1)].map((c) => c + c).join("") : hex);
  return Object.fromEntries([...body.matchAll(/--([\w-]+):\s*(#[0-9a-fA-F]{6}\b|#[0-9a-fA-F]{3}\b)/g)].map((m) => [m[1], full(m[2])]));
}
const light = tokens(":root");
const dark = { ...light, ...tokens(".dark") };
function declared(selector: string, prop: string): string | undefined {
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const decls = [...css.matchAll(new RegExp(`(^|\\n)${esc}\\{([^}]*)\\}`, "g"))].map((m) => m[2]);
  for (const d of decls.reverse()) {
    const v = new RegExp(`(^|;)${prop}:([^;]+)`).exec(d)?.[2].trim();
    if (v) return v;
  }
  return undefined;
}
const varOf = (raw: string | undefined, t: Record<string, string>) => {
  const name = /var\(--([\w-]+)\)/.exec(raw || "")?.[1];
  expect(name, raw).toBeDefined();
  return t[name!];
};
function lum(hex: string) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const ratio = (a: string, b: string) => {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
};

describe("P3-050-04: contraste do seletor de baralho", () => {
  it("o foco tem pelo menos 3:1 contra o painel nos dois temas", () => {
    // O contorno fica 2px para fora do botão, sobre o painel (--surf); ao lado dele estão o botão
    // desmarcado (--surf2) e o marcado (--surf3).
    const lightOutline = varOf(declared(".deck-opt:focus-visible", "outline"), light);
    const darkOutline = varOf(declared(".dark .deck-opt:focus-visible", "outline-color") || declared(".deck-opt:focus-visible", "outline"), dark);
    const report = (o: string, t: Record<string, string>) => ["surf", "surf2", "surf3"].map((k) => Math.round(ratio(o, t[k]) * 100) / 100);
    for (const r of [...report(lightOutline, light), ...report(darkOutline, dark)]) expect(r).toBeGreaterThanOrEqual(3);
    // Valores medidos com as cores reais (antes, com --gold-l no claro: 2,38 / 2,00 / 1,81).
    expect({ claro: [lightOutline, report(lightOutline, light)], escuro: [darkOutline, report(darkOutline, dark)] })
      .toEqual({ claro: ["#8b6508", [5.3, 4.46, 4.04]], escuro: ["#d4a018", [7.17, 7.62, 6.89]] });
  });

  it("nome e subtítulo do cartão marcado têm 4,5:1 nos dois temas", () => {
    for (const t of [light, dark]) {
      expect(ratio(t.txt, t.surf3)).toBeGreaterThanOrEqual(4.5);
      expect(ratio(varOf(declared(".deck-opt .deck-sub", "color"), t), t.surf3)).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe("Baralho 2: Ajustes", () => {
  it("o painel tem o grupo de escolha com Baralho 1 (Anterior) e Baralho 2 (Padrão), acessível", () => {
    expect(markup).toContain('id=\\"cfg-deck\\"');
    expect(markup).toContain('role=\\"radiogroup\\"');
    expect(markup).toContain('data-deck=\\"1\\"');
    expect(markup).toContain('data-deck=\\"2\\"');
    expect(markup).toContain("Baralho 1");
    expect(markup).toContain("Baralho 2");
    expect(markup).toContain("setDeck('2')");
    expect(markup).toContain('onkeydown=\\"onDeckKey(event)\\"');
    expect((markup.match(/role=\\"radio\\"/g) || []).length).toBe(2);
    // As miniaturas não são marcadas como carta do jogo.
    const picker = markup.slice(markup.indexOf('id=\\"cfg-deck\\"'), markup.indexOf("Velocidade da IA"));
    expect(picker).not.toContain("data-card-art");
  });

  it("P3-52-02: o markup real abre com o Baralho 2 marcado (classe on, aria-checked, tabindex) e as legendas Anterior/Padrão", () => {
    const picker = markup.slice(markup.indexOf('id=\\"cfg-deck\\"'), markup.indexOf("Velocidade da IA")).replace(/\\"/g, '"');
    const buttons = picker.split("<button").slice(1);
    expect(buttons).toHaveLength(2);
    const [one, two] = buttons;
    expect(one).toContain('data-deck="1"');
    expect(one).toContain('class="deck-opt"');
    expect(one).toContain('aria-checked="false"');
    expect(one).toContain('tabindex="-1"');
    expect(one).toContain('<span class="deck-name">Baralho 1</span><span class="deck-sub">Anterior</span>');
    expect(two).toContain('data-deck="2"');
    expect(two).toContain('class="deck-opt on"');
    expect(two).toContain('aria-checked="true"');
    expect(two).not.toContain("tabindex");
    expect(two).toContain('<span class="deck-name">Baralho 2</span><span class="deck-sub">Padrão</span>');
    expect(picker).not.toContain(">Atual<");
    expect(picker).not.toContain(">Novo<");
  });

  it("a escolha é lida ao abrir os Ajustes e o padrão salvo é o Baralho 2", () => {
    expect(runtime).toContain("deck:'2'}");
    expect(runtime).toMatch(/set\('cfg-voice',CFG\.voice\|\|false\);\s*renderDeckPicker\(\);/);
  });
});
