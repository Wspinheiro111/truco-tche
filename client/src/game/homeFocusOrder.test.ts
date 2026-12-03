import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DESKTOP_QUERY,
  detectReadingFlow,
  installHomeFocusOrder,
  navPlacement,
  tilesPlacement,
  type MediaListLike,
} from "./homeFocusOrder";

/** Uma árvore mínima: o bastante para ver quem vem antes de quem. */
class FakeEl {
  /** No navegador, mudar de lugar um nó que tem o foco tira o foco dele; os testes de foco ligam isto. */
  static onDetach: ((node: FakeEl) => void) | null = null;
  children: FakeEl[] = [];
  parentElement: FakeEl | null = null;
  constructor(readonly name: string) {}

  add(...nodes: FakeEl[]): this {
    for (const node of nodes) {
      node.parentElement = this;
      this.children.push(node);
    }
    return this;
  }
  get nextElementSibling(): FakeEl | null {
    const list = this.parentElement?.children ?? [];
    return list[list.indexOf(this) + 1] ?? null;
  }
  private detach(node: FakeEl): void {
    FakeEl.onDetach?.(node);
    const list = node.parentElement?.children;
    if (list) list.splice(list.indexOf(node), 1);
    node.parentElement = null;
  }
  insertBefore(node: FakeEl, ref: FakeEl): FakeEl {
    this.detach(node);
    this.children.splice(this.children.indexOf(ref), 0, node);
    node.parentElement = this;
    return node;
  }
  appendChild(node: FakeEl): FakeEl {
    this.detach(node);
    this.children.push(node);
    node.parentElement = this;
    return node;
  }
  contains(other: FakeEl | null): boolean {
    return !!other && (other === this || this.children.some(child => child.contains(other)));
  }
}

function fakeHome(options: { withBody?: boolean } = {}) {
  const withBody = options.withBody ?? true;
  const app = new FakeEl("app");
  const flag = new FakeEl("flag");
  const logo = new FakeEl("logo");
  const nav = new FakeEl("nav");
  const online = new FakeEl("nav-online");
  nav.add(online);
  const pills = new FakeEl("pills");
  const hello = new FakeEl("hello");
  const body = new FakeEl("body");
  // O corpo: perfil, mesas, torneio e "Mais do Pago", nessa ordem no HTML.
  const colA = new FakeEl("col-a");
  const colB = new FakeEl("col-b");
  const colC = new FakeEl("col-c");
  const colD = new FakeEl("col-d");
  const regras = new FakeEl("regras");
  colD.add(regras);
  body.add(colA, colB, colC, colD);
  // O HTML nasce na ordem do computador para a barra e na ordem do celular para o corpo.
  app.add(flag, logo, nav, pills, hello, body);
  const found: Record<string, FakeEl> = { "#home .hm-app > .hm-nav": nav, "#home .hm-app > .hm-pills": pills };
  if (withBody) {
    found["#home .hm-body > .hm-col-a"] = colA;
    found["#home .hm-body > .hm-col-d"] = colD;
  }
  const root = { querySelector: (selector: string) => found[selector] ?? null } as unknown as ParentNode;
  const order = () => app.children.map(child => child.name);
  const bodyOrder = () => body.children.map(child => child.name);
  return { app, nav, online, pills, root, order, body, colA, colD, regras, bodyOrder };
}

function fakeMedia(matches: boolean) {
  const listeners: Array<() => void> = [];
  const media: MediaListLike & { matches: boolean } = {
    matches,
    addEventListener: (_type, fn) => listeners.push(fn),
    removeEventListener: (_type, fn) => {
      const at = listeners.indexOf(fn);
      if (at >= 0) listeners.splice(at, 1);
    },
  };
  return {
    media,
    listeners,
    set(next: boolean) {
      media.matches = next;
      [...listeners].forEach(fn => fn());
    },
  };
}

const DESKTOP_ORDER = ["flag", "logo", "nav", "pills", "hello", "body"];
const MOBILE_ORDER = ["flag", "logo", "pills", "hello", "body", "nav"];
// Corpo: no celular a ordem do HTML; no computador o "Mais do Pago" sobe para baixo do perfil.
const BODY_MOBILE = ["col-a", "col-b", "col-c", "col-d"];
const BODY_DESKTOP = ["col-a", "col-d", "col-b", "col-c"];
const unsupported = () => false;

/** Um `document` em que o foco some quando o nó que o tem muda de lugar, como no navegador. */
function stubFocus(initial: FakeEl) {
  const doc = { activeElement: initial as FakeEl | null };
  FakeEl.onDetach = node => {
    if (node.contains(doc.activeElement)) doc.activeElement = null;
  };
  vi.stubGlobal("document", doc);
  return doc;
}

describe("ordem do Tab sem reading-flow", () => {
  afterEach(() => {
    FakeEl.onDetach = null;
    vi.unstubAllGlobals();
  });

  it("onde reading-flow funciona, não mexe em nada nem escuta nada", () => {
    const { root, order } = fakeHome();
    const { media, listeners } = fakeMedia(false);
    const matchMedia = vi.fn(() => media);
    const stop = installHomeFocusOrder(root, { supportsReadingFlow: () => true, matchMedia });
    expect(order()).toEqual(DESKTOP_ORDER);
    expect(matchMedia).not.toHaveBeenCalled();
    expect(listeners).toHaveLength(0);
    stop();
    expect(order()).toEqual(DESKTOP_ORDER);
  });

  it("no celular, a barra vai para depois do corpo, como se vê na tela", () => {
    const { root, order } = fakeHome();
    installHomeFocusOrder(root, { supportsReadingFlow: unsupported, matchMedia: () => fakeMedia(false).media });
    expect(order()).toEqual(MOBILE_ORDER);
  });

  it("no computador, a barra fica antes do Pilas, como se vê na tela", () => {
    const { root, order } = fakeHome();
    installHomeFocusOrder(root, { supportsReadingFlow: unsupported, matchMedia: () => fakeMedia(true).media });
    expect(order()).toEqual(DESKTOP_ORDER);
  });

  it("acompanha a largura da tela, sem copiar nem perder nada", () => {
    const { root, order, nav, online, app } = fakeHome();
    const { media, set } = fakeMedia(true);
    installHomeFocusOrder(root, { supportsReadingFlow: unsupported, matchMedia: () => media });
    for (const desktop of [false, true, false, false, true, true, false]) {
      set(desktop);
      expect(order()).toEqual(desktop ? DESKTOP_ORDER : MOBILE_ORDER);
      expect(app.children).toHaveLength(6);
      expect(new Set(app.children).size).toBe(6);
      expect(nav.children).toEqual([online]);
      expect(nav.parentElement).toBe(app);
    }
  });

  it("ao desligar, tira o ouvinte e devolve a barra ao lugar do HTML", () => {
    const { root, order } = fakeHome();
    const { media, listeners, set } = fakeMedia(false);
    const stop = installHomeFocusOrder(root, { supportsReadingFlow: unsupported, matchMedia: () => media });
    expect(order()).toEqual(MOBILE_ORDER);
    expect(listeners).toHaveLength(1);
    stop();
    expect(listeners).toHaveLength(0);
    expect(order()).toEqual(DESKTOP_ORDER);
    set(false);
    expect(order()).toEqual(DESKTOP_ORDER);
  });

  it("quem estava com o foco na barra continua com ele depois da mudança de lugar", () => {
    const { root, nav, online } = fakeHome();
    const doc = stubFocus(online);
    const focus = vi.fn(() => {
      doc.activeElement = online;
    });
    (online as unknown as { focus: unknown }).focus = focus;
    const { media, set } = fakeMedia(true);
    installHomeFocusOrder(root, { supportsReadingFlow: unsupported, matchMedia: () => media });
    expect(focus).not.toHaveBeenCalled();
    expect(doc.activeElement).toBe(online);
    // Mudar a barra de lugar tira o foco dela (como no navegador); o módulo o devolve.
    set(false);
    expect(focus).toHaveBeenCalledTimes(1);
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(doc.activeElement).toBe(online);
    // Foco fora da barra: ninguém é mexido.
    doc.activeElement = nav.parentElement;
    set(true);
    expect(focus).toHaveBeenCalledTimes(1);
    expect(doc.activeElement).toBe(nav.parentElement);
  });

  it("navegadores antigos, que só têm addListener, também funcionam", () => {
    const { root, order } = fakeHome();
    const fns: Array<() => void> = [];
    const media: MediaListLike = {
      matches: false,
      addListener: fn => fns.push(fn),
      removeListener: fn => fns.splice(fns.indexOf(fn), 1),
    };
    const stop = installHomeFocusOrder(root, { supportsReadingFlow: unsupported, matchMedia: () => media });
    expect(order()).toEqual(MOBILE_ORDER);
    expect(fns).toHaveLength(1);
    media.matches = true;
    fns[0]();
    expect(order()).toEqual(DESKTOP_ORDER);
    stop();
    expect(fns).toHaveLength(0);
  });

  it("não lança erro sem raiz, sem matchMedia, sem a Home ou com a Home pela metade", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const media = fakeMedia(false).media;
    expect(() => installHomeFocusOrder(null)()).not.toThrow();
    expect(() => installHomeFocusOrder(undefined, { supportsReadingFlow: unsupported })()).not.toThrow();
    const home = fakeHome();
    expect(() => installHomeFocusOrder(home.root, { supportsReadingFlow: unsupported, matchMedia: () => null })()).not.toThrow();
    expect(home.order()).toEqual(DESKTOP_ORDER);
    const empty = { querySelector: () => null } as unknown as ParentNode;
    expect(() => installHomeFocusOrder(empty, { supportsReadingFlow: unsupported, matchMedia: () => media })()).not.toThrow();
    const throwing = () => {
      throw new Error("sem matchMedia");
    };
    expect(() => installHomeFocusOrder(home.root, { supportsReadingFlow: unsupported, matchMedia: throwing })()).not.toThrow();
    expect(() => installHomeFocusOrder(home.root, { supportsReadingFlow: throwing })()).not.toThrow();
    expect(home.order()).toEqual(DESKTOP_ORDER);
    warn.mockRestore();
  });

  it("detecta reading-flow pelo CSS.supports e trata falha como sem suporte", () => {
    const supports = vi.fn((property: string, value: string) => property === "reading-flow" && value === "grid-rows");
    vi.stubGlobal("CSS", { supports });
    expect(detectReadingFlow()).toBe(true);
    expect(supports).toHaveBeenCalledWith("reading-flow", "grid-rows");
    vi.stubGlobal("CSS", { supports: () => false });
    expect(detectReadingFlow()).toBe(false);
    vi.stubGlobal("CSS", {
      supports: () => {
        throw new Error("não suporta");
      },
    });
    expect(detectReadingFlow()).toBe(false);
    vi.stubGlobal("CSS", undefined);
    expect(detectReadingFlow()).toBe(false);
  });

  it("a largura de corte é a mesma do CSS do computador", () => {
    const css = readFileSync(resolve(process.cwd(), "client/src/game/home.css"), "utf8");
    const px = /\(min-width:\s*(\d+)px\)/.exec(DESKTOP_QUERY)?.[1];
    expect(px).toBe("1024");
    // A barra vai para o topo (grid "logo nav pills") exatamente nesse corte.
    expect(css).toContain(`@media (min-width:${px}px){`);
    expect(css).toMatch(/@media \(min-width:1024px\)\{[\s\S]*grid-template-areas:"logo nav pills" "hello hello hello" "body body body"/);
    expect(navPlacement(true)).toBe("before-pills");
    expect(navPlacement(false)).toBe("after-body");
  });

  it("a ordem esperada pelos testes é a das áreas do CSS, no celular, no celular estreito, no computador e na tela larga", () => {
    const css = readFileSync(resolve(process.cwd(), "client/src/game/home.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    /** Nomes das áreas na ordem em que a grade as lê (linha a linha), sem repetir. */
    const areas = (text: string): string[] => {
      const list = /#home\.hm \.hm-app\{[^}]*?grid-template-areas:([^;}]+)/.exec(text)?.[1] ?? "";
      return [...new Set(list.match(/[a-z]+/g) ?? [])];
    };
    /** O texto do bloco @media que começa em `opening`, até a chave que o fecha. */
    const block = (opening: string): string => {
      const start = css.indexOf(opening);
      expect(start, opening).toBeGreaterThan(-1);
      let depth = 0;
      for (let index = start + opening.length - 1; index < css.length; index++) {
        if (css[index] === "{") depth++;
        if (css[index] === "}" && --depth === 0) return css.slice(start, index + 1);
      }
      throw new Error(`bloco sem fim: ${opening}`);
    };
    const withoutFlag = (order: string[]) => order.filter(name => name !== "flag");
    // Celular: a regra da própria Home, antes de qualquer @media.
    expect(areas(css.slice(0, css.indexOf("@media")))).toEqual(withoutFlag(MOBILE_ORDER));
    // Celular estreito (empilha logo e moedas): a mesma ordem de leitura.
    expect(areas(block("@media (max-width:22.4375em){"))).toEqual(withoutFlag(MOBILE_ORDER));
    // Computador.
    expect(areas(block("@media (min-width:1024px){"))).toEqual(withoutFlag(DESKTOP_ORDER));
    // Tela larga: a saudação sobe para entre o logo e os atalhos (único ponto fora da ordem do HTML; veja o módulo).
    expect(areas(block("@media (min-width:100em){"))).toEqual(["logo", "hello", "nav", "pills", "body"]);
  });

  it('o "Mais do Pago" sobe para baixo do perfil no computador e volta ao fim no celular', () => {
    const { root, bodyOrder } = fakeHome();
    const { media, set } = fakeMedia(true);
    installHomeFocusOrder(root, { supportsReadingFlow: unsupported, matchMedia: () => media });
    expect(bodyOrder()).toEqual(BODY_DESKTOP);
    set(false);
    expect(bodyOrder()).toEqual(BODY_MOBILE);
    set(true);
    expect(bodyOrder()).toEqual(BODY_DESKTOP);
  });

  it("no celular o corpo fica como no HTML e a barra vai para o fim", () => {
    const { root, order, bodyOrder } = fakeHome();
    installHomeFocusOrder(root, { supportsReadingFlow: unsupported, matchMedia: () => fakeMedia(false).media });
    expect(order()).toEqual(MOBILE_ORDER);
    expect(bodyOrder()).toEqual(BODY_MOBILE);
  });

  it("cruzar 1024px várias vezes não copia nem perde nenhum nó", () => {
    const { root, body, colD, regras, app, nav } = fakeHome();
    const { media, set } = fakeMedia(false);
    installHomeFocusOrder(root, { supportsReadingFlow: unsupported, matchMedia: () => media });
    for (const desktop of [true, false, false, true, true, false, true, false]) {
      set(desktop);
      expect(body.children).toHaveLength(4);
      expect(new Set(body.children).size).toBe(4);
      expect(colD.children).toEqual([regras]);
      expect(colD.parentElement).toBe(body);
      expect(nav.parentElement).toBe(app);
      expect(app.children).toHaveLength(6);
    }
  });

  it("onde reading-flow funciona o corpo também fica como está", () => {
    const { root, bodyOrder } = fakeHome();
    const { media, listeners } = fakeMedia(true);
    installHomeFocusOrder(root, { supportsReadingFlow: () => true, matchMedia: () => media });
    expect(bodyOrder()).toEqual(BODY_MOBILE);
    expect(listeners).toHaveLength(0);
  });

  it("ao desligar, o corpo volta à ordem do HTML e a barra ao lugar do computador", () => {
    const { root, order, bodyOrder } = fakeHome();
    const { media, set } = fakeMedia(true);
    const stop = installHomeFocusOrder(root, { supportsReadingFlow: unsupported, matchMedia: () => media });
    expect(bodyOrder()).toEqual(BODY_DESKTOP);
    stop();
    expect(bodyOrder()).toEqual(BODY_MOBILE);
    expect(order()).toEqual(DESKTOP_ORDER);
    set(false);
    expect(bodyOrder()).toEqual(BODY_MOBILE);
  });

  it('quem estava com o foco no "Mais do Pago" continua com ele depois da mudança de lugar', () => {
    const { root, regras } = fakeHome();
    const doc = stubFocus(regras);
    const focus = vi.fn(() => {
      doc.activeElement = regras;
    });
    (regras as unknown as { focus: unknown }).focus = focus;
    // O corpo nasce na ordem do celular: começar nela não move nada.
    const { media, set } = fakeMedia(false);
    installHomeFocusOrder(root, { supportsReadingFlow: unsupported, matchMedia: () => media });
    expect(focus).not.toHaveBeenCalled();
    set(true);
    expect(focus).toHaveBeenCalledTimes(1);
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(doc.activeElement).toBe(regras);
    set(false);
    expect(focus).toHaveBeenCalledTimes(2);
    expect(doc.activeElement).toBe(regras);
  });

  it('sem o "Mais do Pago" na Home, só a barra de atalhos muda de lugar', () => {
    const { root, order, bodyOrder } = fakeHome({ withBody: false });
    const { media, set } = fakeMedia(false);
    installHomeFocusOrder(root, { supportsReadingFlow: unsupported, matchMedia: () => media });
    expect(order()).toEqual(MOBILE_ORDER);
    set(true);
    expect(order()).toEqual(DESKTOP_ORDER);
    expect(bodyOrder()).toEqual(BODY_MOBILE);
  });

  it("um bloco que falha não impede o outro de ser reposicionado", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { root, order, body } = fakeHome();
    body.insertBefore = () => {
      throw new Error("falhou");
    };
    const { media, set } = fakeMedia(false);
    installHomeFocusOrder(root, { supportsReadingFlow: unsupported, matchMedia: () => media });
    set(true);
    expect(order()).toEqual(DESKTOP_ORDER);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("o CSS do computador lê o corpo por colunas, como o módulo reposiciona", () => {
    const css = readFileSync(resolve(process.cwd(), "client/src/game/home.css"), "utf8");
    const desktop = css.slice(css.indexOf("@media (min-width:1024px){"));
    expect(desktop).toMatch(/#home\.hm \.hm-body\{reading-flow:grid-columns;display:grid;/);
    // O perfil e o "Mais do Pago" dividem a coluna 1 nos dois cortes de largura (2 e 3 colunas).
    expect(css).toMatch(/\.hm-col-a\{grid-column:1;grid-row:1\}/);
    expect(css).toMatch(/\.hm-col-d\{grid-column:1;grid-row:2 \/ span 2\}/);
    expect(tilesPlacement(true)).toBe("after-profile");
    expect(tilesPlacement(false)).toBe("last");
  });

  it("o módulo não usa tabindex nem cria elemento", () => {
    const source = readFileSync(resolve(process.cwd(), "client/src/game/homeFocusOrder.ts"), "utf8")
      .split("\n")
      .filter(line => !line.trimStart().startsWith("//"))
      .join("\n");
    expect(source).not.toMatch(/tabindex|tabIndex|createElement|cloneNode|innerHTML|outerHTML|insertAdjacent/i);
  });
});
