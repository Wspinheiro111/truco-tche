// @vitest-environment jsdom
// Rodada 4 do GPT na PR #61: corridas entre abas e falhas tardias, com intercalações DETERMINÍSTICAS (nada de esperar a
// sorte de dois cliques baterem).
//
// O "disco" é o registro guardado, visto igual por todas as abas. Dois modelos de banco sobre ele:
// - transacional: como o IndexedDB, cada mudança (ler → calcular → gravar) é uma transação, e as transações de todas as
//   abas rodam em fila, uma de cada vez (o navegador faz isso com transações readwrite sobre o mesmo objeto);
// - sem transação: ler e gravar separados, e a outra aba pode agir no meio (o que a rodada 3 fazia, e o que o
//   localStorage faz entre abas). Serve de CONTROLE: o mesmo cenário perde ponto, prova de que o teste enxerga a corrida.
// A "outra aba" age exatamente no ponto escolhido por um gancho: `meio` (depois de ler, antes de gravar) ou `depois`
// (logo depois de gravar).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { legacyMarkup } from "./legacyMarkup";
import * as M from "./marcador";

type Placar = M.Placar;
type Muda = (f: (a: Placar) => Placar | null) => Placar | Promise<Placar>;
const espera = (ms = 0) => new Promise(r => setTimeout(r, ms));

function disco() {
  let guardado: unknown = undefined;
  const fila = { cauda: Promise.resolve() as Promise<unknown> };
  return {
    le: () => M.lePlacar(guardado ?? null),
    grava: (p: Placar) => { guardado = { meta: p.meta, epoca: p.epoca, nos: p.nos, eles: p.eles }; },
    fila,
    txt: () => { const p = M.lePlacar(guardado ?? null); return `${p.nos}x${p.eles}`; },
  };
}
type Disco = ReturnType<typeof disco>;
type Ganchos = { meio?: () => void; depois?: () => void };

function umaVez(g: Ganchos, k: keyof Ganchos) { const f = g[k]; g[k] = undefined; f?.(); }

/** Como o IndexedDB: transação inteira, em fila com as das outras abas. */
function bancoTransacional(d: Disco): M.Banco & { ganchos: Ganchos } {
  const ganchos: Ganchos = {};
  const muda: Muda = f => {
    const r = d.fila.cauda.then(() => {
      const atual = d.le();
      umaVez(ganchos, "meio");
      const novo = f(atual);
      if (novo) { d.grava(novo); umaVez(ganchos, "depois"); }
      return novo ?? atual;
    });
    d.fila.cauda = r.catch(() => undefined);
    return r;
  };
  return { ganchos, le: () => d.le(), muda, ouve: () => () => undefined, emMemoria: () => false };
}
/** Sem transação: a outra aba pode gravar entre a leitura e a gravação desta (CONTROLE). */
function bancoSemTransacao(d: Disco): M.Banco & { ganchos: Ganchos } {
  const ganchos: Ganchos = {};
  const muda: Muda = f => {
    const atual = d.le();
    umaVez(ganchos, "meio");
    const novo = f(atual);
    if (novo) { d.grava(novo); umaVez(ganchos, "depois"); }
    return novo ?? atual;
  };
  return { ganchos, le: () => d.le(), muda, ouve: () => () => undefined, emMemoria: () => false };
}
const modelos = [["transação (IndexedDB)", bancoTransacional]] as const;
async function ate(n: number, f: () => unknown) { for (let i = 0; i < n; i++) await f(); }

/** Duas abas A e B sobre o mesmo disco; A com ganchos. */
function duasAbas(modelo: typeof bancoTransacional) {
  const d = disco();
  const bA = modelo(d), bB = modelo(d);
  return { d, ganchos: bA.ganchos, a: M.criaAba(bA), b: M.criaAba(bB) };
}

beforeEach(() => { localStorage.clear(); sessionStorage.clear(); });
afterEach(() => { vi.restoreAllMocks(); });

describe("P2-061-05: duas abas pontuando, com a outra aba agindo entre a leitura e a gravação", () => {
  for (const [nome, modelo] of modelos) {
    it(`${nome}: 10×5; A lê, B soma Nós no meio, A grava Nós → 12×5`, async () => {
      const { d, ganchos, a, b } = duasAbas(modelo);
      await a.zera(18);
      await ate(10, () => a.pontua("nos", 1)); await ate(5, () => a.pontua("eles", 1));
      expect(d.txt()).toBe("10x5");
      let deB: unknown;
      ganchos.meio = () => { deB = b.pontua("nos", 1); };
      await a.pontua("nos", 1); await deB;
      expect(d.txt()).toBe("12x5");
    });
    it(`${nome}: mesma intercalação, lados diferentes → 11×6`, async () => {
      const { d, ganchos, a, b } = duasAbas(modelo);
      await a.zera(18);
      await ate(10, () => a.pontua("nos", 1)); await ate(5, () => a.pontua("eles", 1));
      let deB: unknown;
      ganchos.meio = () => { deB = b.pontua("eles", 1); };
      await a.pontua("nos", 1); await deB;
      expect(d.txt()).toBe("11x6");
    });
    it(`${nome}: intercalação em 12 toques seguidos → 12×12, nenhum perdido`, async () => {
      const { d, ganchos, a, b } = duasAbas(modelo);
      await a.zera(30);
      for (let i = 0; i < 12; i++) { let deB: unknown; ganchos.meio = () => { deB = b.pontua("nos", 1); }; await a.pontua("eles", 1); await deB; }
      expect(d.txt()).toBe("12x12");
    });
    it(`${nome}: limite zero — dois − intercalados em 1 ficam em 0, e o + seguinte conta`, async () => {
      const { d, ganchos, a, b } = duasAbas(modelo);
      await a.zera(18); await a.pontua("nos", 1);
      let deB: unknown;
      ganchos.meio = () => { deB = b.pontua("nos", -1); };
      await a.pontua("nos", -1); await deB;
      expect(d.txt()).toBe("0x0");
      await b.pontua("nos", 1);
      expect(d.txt()).toBe("1x0");
    });
    it(`${nome}: limite meta — dois + finais intercalados: um ganha, o outro não passa nem empata`, async () => {
      const { d, ganchos, a, b } = duasAbas(modelo);
      await a.zera(12);
      await ate(11, () => a.pontua("nos", 1)); await ate(11, () => a.pontua("eles", 1));
      let deB: unknown;
      ganchos.meio = () => { deB = b.pontua("eles", 1); };
      await a.pontua("nos", 1); await deB;
      expect(M.vencedor(d.le())).toBe("nos");
      expect(d.txt()).toBe("12x11");
    });
  }
  it("CONTROLE sem transação: o mesmo cenário perde o ponto de B (o teste enxerga a corrida)", async () => {
    const { d, ganchos, a, b } = duasAbas(bancoSemTransacao);
    await a.zera(18);
    await ate(10, () => a.pontua("nos", 1)); await ate(5, () => a.pontua("eles", 1));
    let deB: unknown;
    ganchos.meio = () => { deB = b.pontua("nos", 1); };
    await a.pontua("nos", 1); await deB;
    expect(d.txt()).toBe("11x5");
  });
});

describe("P2-061-06: Nova partida e troca de meta concorrentes", () => {
  it("A abre partida nova; B, já na partida nova, pontua logo depois da gravação de A: o ponto fica", async () => {
    const { d, ganchos, a, b } = duasAbas(bancoTransacional);
    await a.zera(18); await ate(3, () => a.pontua("nos", 1));
    let deB: unknown;
    ganchos.depois = () => { deB = b.pontua("eles", 1); };
    await a.zera(18); await deB;
    expect(d.txt()).toBe("0x1");
  });
  it("ponto de B entre a leitura e a gravação da Nova partida de A: entra depois, na partida nova", async () => {
    const { d, ganchos, a, b } = duasAbas(bancoTransacional);
    await a.zera(18); await ate(3, () => a.pontua("nos", 1));
    let deB: unknown;
    ganchos.meio = () => { deB = b.pontua("eles", 1); };
    await a.zera(18); await deB;
    expect(d.txt()).toBe("0x1");
  });
  it("troca de meta com ponto da outra aba no meio: o ponto da partida nova fica, na meta nova", async () => {
    const { d, ganchos, a, b } = duasAbas(bancoTransacional);
    await a.zera(18); await ate(4, () => a.pontua("eles", 1));
    let deB: unknown;
    ganchos.meio = () => { deB = b.pontua("nos", 1); };
    await a.zera(24); await deB;
    expect(d.le()).toMatchObject({ nos: 1, eles: 0, meta: 24 });
  });
  it("ponto tocado na partida velha, que chega depois da Nova partida, é descartado (a pessoa via outro jogo)", async () => {
    const { d, ganchos, a, b } = duasAbas(bancoTransacional);
    await a.zera(18); await ate(5, () => a.pontua("nos", 1));
    const velha = d.le().epoca;
    let deB: unknown;
    ganchos.meio = () => { deB = b.pontua("nos", 1, velha); };
    await a.zera(18, velha); await deB;
    expect(d.txt()).toBe("0x0");
  });
  it("troca de meta e ponto da partida velha: o ponto é descartado e a meta nova fica", async () => {
    const { d, ganchos, a, b } = duasAbas(bancoTransacional);
    await a.zera(18); await ate(2, () => a.pontua("eles", 1));
    const velha = d.le().epoca;
    let deB: unknown;
    ganchos.meio = () => { deB = b.pontua("eles", 1, velha); };
    await a.zera(30, velha); await deB;
    expect(d.le()).toMatchObject({ nos: 0, eles: 0, meta: 30 });
  });
  it("dois Nova partida concorrentes viram um só, e o ponto seguinte não some", async () => {
    const { d, ganchos, a, b } = duasAbas(bancoTransacional);
    await a.zera(18); await ate(6, () => a.pontua("nos", 1));
    const vista = d.le().epoca;
    let deB: unknown;
    ganchos.meio = () => { deB = b.zera(18, vista); };
    await a.zera(18, vista); await deB;
    const depoisDosDois = d.le().epoca;
    await b.pontua("eles", 1, depoisDosDois);
    expect(d.txt()).toBe("0x1");
    expect(d.le().epoca).toBe(depoisDosDois);
  });
  it("CONTROLE sem época: um ponto da partida velha cairia na partida nova", async () => {
    const { d, a, b } = duasAbas(bancoTransacional);
    await a.zera(18); await ate(5, () => a.pontua("nos", 1));
    await a.zera(18);
    await b.pontua("nos", 1); // sem dizer qual partida via
    expect(d.txt()).toBe("1x0");
  });
});

describe("P3-061-07: o armazenamento falha no meio da partida", () => {
  const CHAVE = M.CHAVE_MARCADOR;
  it("localStorage: o placar veio de outra aba, depois leitura e gravação falham → continua do último (8×3)", () => {
    const banco = M.criaBancoLocal();
    localStorage.setItem(CHAVE, JSON.stringify({ meta: 18, epoca: "x1", nos: 7, eles: 3 }));
    expect(banco.le()).toMatchObject({ nos: 7, eles: 3 });
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("SecurityError"); });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("QuotaExceededError"); });
    expect(M.criaAba(banco).pontua("nos", 1)).toMatchObject({ nos: 8, eles: 3, meta: 18 });
    expect(banco.emMemoria()).toBe(true);
  });
  it("localStorage: só a gravação falha (cota cheia) no meio → o ponto conta e os seguintes também", () => {
    const banco = M.criaBancoLocal(); const a = M.criaAba(banco);
    a.zera(24); for (let i = 0; i < 4; i++) a.pontua("eles", 1);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("QuotaExceededError"); });
    a.pontua("eles", 1);
    expect(a.pontua("nos", 1)).toMatchObject({ nos: 1, eles: 5, meta: 24 });
  });
});

describe("P3-061-09: IndexedDB que não abre usa o localStorage de verdade", () => {
  const CHAVE = M.CHAVE_MARCADOR;
  const naoAbre = { open: () => { throw new Error("InvalidStateError"); } } as unknown as IDBFactory;
  /** Abertura que falha do jeito assíncrono (onerror), como no navegador. */
  const abreComErro = { open: () => {
    const r: Record<string, unknown> = { error: new Error("UnknownError") };
    setTimeout(() => (r.onerror as () => void)?.(), 0);
    return r;
  } } as unknown as IDBFactory;
  for (const [nome, fabrica] of [["exceção ao abrir", naoAbre], ["erro assíncrono ao abrir", abreComErro]] as const) {
    it(`${nome}: os pontos vão para o localStorage e voltam depois de recarregar`, async () => {
      const banco = M.criaBancoIDB(fabrica); const a = M.criaAba(banco);
      await a.zera(24);
      for (let i = 0; i < 3; i++) await a.pontua("nos", 1);
      await a.pontua("eles", 1);
      expect(banco.emMemoria()).toBe(false);
      expect(JSON.parse(localStorage.getItem(CHAVE)!)).toMatchObject({ nos: 3, eles: 1, meta: 24 });
      const depoisDeRecarregar = M.criaBancoIDB(fabrica);
      expect(await depoisDeRecarregar.le()).toMatchObject({ nos: 3, eles: 1, meta: 24 });
    });
  }
  it("parte do placar que já estava no localStorage (versão anterior ou outra aba sem IndexedDB)", async () => {
    localStorage.setItem(CHAVE, JSON.stringify({ nos: 7, eles: 3, meta: 24 }));
    expect(await M.criaAba(M.criaBancoIDB(naoAbre)).pontua("nos", 1)).toMatchObject({ nos: 8, eles: 3, meta: 24 });
  });
  it("os dois armazenamentos falham: conta na memória da aba, sem quebrar", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("SecurityError"); });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("QuotaExceededError"); });
    const banco = M.criaBancoIDB(naoAbre); const a = M.criaAba(banco);
    await a.pontua("nos", 1); await a.pontua("nos", 1);
    expect(await a.pontua("eles", 1)).toMatchObject({ nos: 2, eles: 1 });
    expect(banco.emMemoria()).toBe(true);
  });
});

describe("P2-061-07: nada destrutivo antes de o placar de verdade aparecer", () => {
  const W = window as unknown as Record<string, unknown>;
  let stop = () => undefined as void;
  let root: HTMLElement;
  const q = (s: string) => root.querySelector<HTMLElement>(s)!;
  /** Banco assíncrono com o placar 10×8 guardado; leituras e mudanças só andam quando `solta()` é chamado. */
  function bancoPreso() {
    const d = disco();
    d.grava({ nos: 10, eles: 8, meta: 18, epoca: "e1" });
    let solta!: () => void;
    const portao = new Promise<void>(r => { solta = r; });
    const t = bancoTransacional(d);
    const banco: M.Banco = {
      le: () => portao.then(() => d.le()),
      muda: f => portao.then(() => t.muda(f)),
      ouve: () => () => undefined,
      emMemoria: () => false,
    };
    return { d, banco, solta };
  }
  function monta(banco: M.Banco) {
    document.body.innerHTML = "";
    root = document.createElement("div");
    root.innerHTML = legacyMarkup;
    document.body.appendChild(root);
    stop = M.installMarcador(root, { banco, intervaloConta: 50 });
    M.abreMarcador();
  }
  beforeEach(() => {
    Object.assign(W, { show: (id: string) => { document.querySelectorAll(".scr").forEach(s => s.classList.remove("on")); document.getElementById(id)?.classList.add("on"); }, localUser: { id: 1 } });
  });
  afterEach(() => { stop(); for (const k of ["localUser", "show"]) delete W[k]; });

  it("10×8 guardado e leitura presa: Nova partida e troca de meta não fazem nada; ao chegar, 10×8 intacto", async () => {
    const { d, banco, solta } = bancoPreso();
    const confirma = vi.spyOn(window, "confirm").mockReturnValue(true);
    monta(banco);
    q("[data-mc-novo]").click(); // clique "por baixo" do disabled
    const sel = q("[data-mc-meta]") as HTMLSelectElement;
    sel.value = "24"; sel.dispatchEvent(new Event("change", { bubbles: true }));
    solta(); await espera(10);
    expect(d.le()).toMatchObject({ nos: 10, eles: 8, meta: 18 });
    expect(q('[data-pts="nos"]').textContent).toBe("10");
    expect(sel.value).toBe("18");
    expect(confirma).not.toHaveBeenCalled();
    // agora, com o placar à vista, a Nova partida pede confirmação e zera
    q("[data-mc-novo]").click(); await espera(10);
    expect(confirma).toHaveBeenCalledTimes(1);
    expect(d.txt()).toBe("0x0");
  });

  it("enquanto carrega, Nova partida e meta aparecem desativadas e a tela avisa que está ocupada (aria-busy)", async () => {
    const { banco, solta } = bancoPreso();
    monta(banco);
    expect(q("[data-mc-novo]").hasAttribute("disabled")).toBe(true);
    expect(q("[data-mc-meta]").hasAttribute("disabled")).toBe(true);
    expect(q("#marcador-scr").getAttribute("aria-busy")).toBe("true");
    solta(); await espera(10);
    expect(q("[data-mc-novo]").hasAttribute("disabled")).toBe(false);
    expect(q("[data-mc-meta]").hasAttribute("disabled")).toBe(false);
    expect(q("#marcador-scr").getAttribute("aria-busy")).toBe("false");
  });

  it("toque antes do carregamento conta sobre o placar real (10×8 → 11×8), não sobre o 0×0 provisório", async () => {
    const { d, banco, solta } = bancoPreso();
    monta(banco);
    q('[data-mc="nos:1"]').click();
    solta(); await espera(10);
    expect(d.txt()).toBe("11x8");
  });

  it("com um toque ainda na fila, a Nova partida fica travada (não apaga o ponto que a pessoa não viu)", async () => {
    const d = disco(); d.grava({ nos: 10, eles: 8, meta: 18, epoca: "e1" });
    const t = bancoTransacional(d);
    let solta!: () => void;
    let portao: Promise<void> = Promise.resolve();
    const banco: M.Banco = { le: () => t.le(), muda: f => portao.then(() => t.muda(f)), ouve: () => () => undefined, emMemoria: () => false };
    const confirma = vi.spyOn(window, "confirm").mockReturnValue(true);
    monta(banco); await espera(5);
    portao = new Promise<void>(r => { solta = r; });
    q('[data-mc="eles:1"]').click(); // fica na fila
    q("[data-mc-novo]").click();
    const sel = q("[data-mc-meta]") as HTMLSelectElement;
    sel.value = "30"; sel.dispatchEvent(new Event("change", { bubbles: true }));
    solta(); await espera(10);
    expect(d.le()).toMatchObject({ nos: 10, eles: 9, meta: 18 });
    expect(confirma).not.toHaveBeenCalled();
  });

  it("com banco síncrono (localStorage) nada fica travado: a tela já nasce com o placar real", () => {
    localStorage.setItem(M.CHAVE_MARCADOR, JSON.stringify({ meta: 18, epoca: "e1", nos: 10, eles: 8 }));
    monta(M.criaBancoLocal());
    expect(q('[data-pts="nos"]').textContent).toBe("10");
    expect(q("[data-mc-novo]").hasAttribute("disabled")).toBe(false);
  });
});

describe("P3-061-08: pedido do Google cancelado durante a espera", () => {
  const W = window as unknown as Record<string, unknown>;
  let stop = () => undefined as void;
  const show = vi.fn((id: string) => {
    document.querySelectorAll(".scr").forEach(s => s.classList.remove("on"));
    document.getElementById(id)?.classList.add("on");
  });
  function monta() {
    document.body.innerHTML = "";
    const root = document.createElement("div");
    root.innerHTML = legacyMarkup;
    document.body.appendChild(root);
    stop = M.installMarcador(root, { intervaloConta: 20, esperaGoogle: 2000 });
  }
  beforeEach(() => {
    show.mockClear();
    Object.assign(W, { show, openModal: (id: string) => document.getElementById(id)?.classList.remove("hidden"), laShowScreen: () => undefined, localUser: null });
  });
  afterEach(() => { stop(); for (const k of ["localUser", "show", "openModal", "laShowScreen", "_pendingGameChar"]) delete W[k]; });

  it("voltou do Google sem sessão, fechou o pedido, entrou depois por outro motivo: o marcador NÃO abre", async () => {
    sessionStorage.setItem("truco_marcador_pendente", "1");
    monta();
    const modal = document.getElementById("m-auth")!;
    modal.classList.remove("hidden"); await espera(10);
    modal.classList.add("hidden"); await espera(10); // cancelou
    W.localUser = { id: 9 }; // entrou depois, por outro caminho, ainda dentro da espera
    await espera(500);
    expect(show).not.toHaveBeenCalledWith("marcador-scr");
  });
  it("o pedido apagado por outro caminho durante a espera também cancela", async () => {
    sessionStorage.setItem("truco_marcador_pendente", "1");
    monta();
    await espera(250);
    sessionStorage.removeItem("truco_marcador_pendente");
    W.localUser = { id: 9 };
    await espera(500);
    expect(show).not.toHaveBeenCalledWith("marcador-scr");
  });
  it("sem cancelar, a volta do Google continua abrindo o marcador", async () => {
    sessionStorage.setItem("truco_marcador_pendente", "1");
    monta();
    await espera(250);
    W.localUser = { id: 9 };
    await espera(500);
    expect(show).toHaveBeenCalledWith("marcador-scr");
  });
});

describe("a tela com banco assíncrono (como o IndexedDB): toques em sequência na mesma aba", () => {
  const W = window as unknown as Record<string, unknown>;
  let stop = () => undefined as void;
  let root: HTMLElement;
  let d: Disco;
  const q = (s: string) => root.querySelector<HTMLElement>(s)!;
  beforeEach(() => {
    Object.assign(W, { show: (id: string) => { document.querySelectorAll(".scr").forEach(s => s.classList.remove("on")); document.getElementById(id)?.classList.add("on"); }, localUser: { id: 1 } });
    document.body.innerHTML = "";
    root = document.createElement("div");
    root.innerHTML = legacyMarkup;
    document.body.appendChild(root);
    d = disco();
    stop = M.installMarcador(root, { banco: bancoTransacional(d), intervaloConta: 50 });
    M.abreMarcador();
  });
  afterEach(() => { stop(); for (const k of ["localUser", "show"]) delete W[k]; });

  it("trocar a meta e tocar + três vezes antes de a fila andar: os três contam na meta nova", async () => {
    await espera(5);
    const sel = q("[data-mc-meta]") as HTMLSelectElement;
    sel.value = "12"; sel.dispatchEvent(new Event("change", { bubbles: true }));
    for (let i = 0; i < 3; i++) q('[data-mc="nos:1"]').click();
    await espera(20);
    expect(d.le()).toMatchObject({ nos: 3, eles: 0, meta: 12 });
    expect(q('[data-pts="nos"]').textContent).toBe("3");
  });
  it("Nova partida e um toque logo em seguida: o toque vale na partida nova", async () => {
    await espera(5);
    vi.spyOn(window, "confirm").mockReturnValue(true);
    for (let i = 0; i < 4; i++) q('[data-mc="eles:1"]').click();
    await espera(20);
    q("[data-mc-novo]").click(); q('[data-mc="nos:1"]').click();
    await espera(20);
    expect(d.txt()).toBe("1x0");
  });
  it("toque antes da primeira leitura chegar não é descartado", async () => {
    stop();
    const d2 = disco();
    stop = M.installMarcador(root, { banco: bancoTransacional(d2) });
    M.abreMarcador();
    q('[data-mc="eles:1"]').click(); q('[data-mc="eles:1"]').click();
    await espera(20);
    expect(d2.txt()).toBe("0x2");
  });
});

describe("qual banco", () => {
  it("sem IndexedDB (jsdom, navegador antigo) usa o localStorage, que responde na hora", () => {
    expect(typeof indexedDB).toBe("undefined");
    const r = M.criaBanco().le();
    expect(r).not.toBeInstanceOf(Promise);
  });
  it("com IndexedDB, usa o IndexedDB (assíncrono)", () => {
    const abriu = vi.fn(() => ({}) as IDBOpenDBRequest);
    vi.stubGlobal("indexedDB", { open: abriu });
    const r = M.criaBanco().le();
    expect(r).toBeInstanceOf(Promise);
    expect(abriu).toHaveBeenCalledWith(M.BANCO_MARCADOR, 1);
    vi.unstubAllGlobals();
  });
});
