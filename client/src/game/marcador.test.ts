// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { legacyMarkup } from "./legacyMarkup";
import {
  abreMarcador, ajusta, CHAVE_MARCADOR, CHAVE_PENDENTE, criaAba, criaGuarda, installMarcador, leEstado, palitos,
  placarAtual, placarInicial, PREFIXO_ABA, vencedor, type Guarda,
} from "./marcador";

const W = window as unknown as Record<string, unknown>;
const espera = (ms = 0) => new Promise(r => setTimeout(r, ms));
const agora = () => placarAtual(criaGuarda());

/** Duas abas de verdade não veem na hora o que a outra gravou: cada uma tem sua cópia, sincronizada quando o teste manda. */
function discoComAtraso() {
  const disco = new Map<string, string>();
  const aba = (): Guarda & { sincroniza(): void; publica(): void } => {
    const copia = new Map(disco);
    const pendentes = new Map<string, string | null>();
    return {
      get: k => copia.get(k) ?? null,
      set: (k, v) => { copia.set(k, v); pendentes.set(k, v); },
      remove: k => { copia.delete(k); pendentes.set(k, null); },
      keys: () => Array.from(copia.keys()),
      publica() { for (const [k, v] of pendentes) v === null ? disco.delete(k) : disco.set(k, v); pendentes.clear(); },
      sincroniza() { copia.clear(); for (const [k, v] of disco) copia.set(k, v); },
    };
  };
  return { disco, aba };
}

describe("lógica do marcador", () => {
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
    expect(leEstado('{"nos":"x","eles":2,"meta":12}')).toEqual({ nos: 0, eles: 2, meta: 12 });
    expect(leEstado(null)).toEqual(placarInicial());
    expect(leEstado("[]")).toEqual(placarInicial());
  });
  it("P3-061-05: meta inválida zera o placar na meta padrão, mesmo com pontos válidos", () => {
    expect(leEstado('{"nos":10,"eles":8,"meta":7}')).toEqual({ nos: 0, eles: 0, meta: 18 });
    expect(leEstado('{"nos":10,"eles":8}')).toEqual({ nos: 0, eles: 0, meta: 18 });
    expect(leEstado('{"nos":10,"eles":8,"meta":"24"}')).toEqual({ nos: 0, eles: 0, meta: 18 });
  });
  it("estado impossível (os dois na meta numa chave só) volta a zero, mantendo a meta", () => {
    expect(leEstado('{"nos":18,"eles":18,"meta":18}')).toEqual(placarInicial(18));
    expect(leEstado('{"nos":12,"eles":11,"meta":12}')).toEqual({ nos: 12, eles: 11, meta: 12 });
  });
  it("palitos em grupos de cinco", () => {
    expect(palitos(0)).toBe("");
    expect(palitos(3)).toBe("|||");
    expect(palitos(7)).toBe("𝍸 ||");
  });
});

describe("P3-061-04: duas abas ao mesmo tempo", () => {
  it("10×5: A soma Nós e B soma Eles sem ver uma à outra; depois de sincronizar, as duas mostram 11×6", () => {
    const { aba } = discoComAtraso();
    const ga = aba(), gb = aba();
    const A = criaAba(ga, "A"), B = criaAba(gb, "B");
    A.zera(18); ga.publica(); gb.sincroniza();
    for (let i = 0; i < 10; i++) A.pontua("nos", 1);
    for (let i = 0; i < 5; i++) A.pontua("eles", 1);
    ga.publica(); gb.sincroniza();
    expect(placarAtual(gb)).toMatchObject({ nos: 10, eles: 5 });
    // ao mesmo tempo: nenhuma vê o clique da outra
    expect(A.pontua("nos", 1)).toMatchObject({ nos: 11, eles: 5 });
    expect(B.pontua("eles", 1)).toMatchObject({ nos: 10, eles: 6 });
    ga.publica(); gb.publica(); ga.sincroniza(); gb.sincroniza();
    expect(placarAtual(ga)).toMatchObject({ nos: 11, eles: 6 });
    expect(placarAtual(gb)).toMatchObject({ nos: 11, eles: 6 });
  });
  it("muitos cliques intercalados nas duas abas: nenhum se perde", () => {
    const { aba } = discoComAtraso();
    const ga = aba(), gb = aba();
    const A = criaAba(ga, "A"), B = criaAba(gb, "B");
    A.zera(30); ga.publica(); gb.sincroniza();
    for (let i = 0; i < 7; i++) { A.pontua("nos", 1); B.pontua("nos", 1); if (i % 3 === 0) { ga.publica(); gb.publica(); ga.sincroniza(); gb.sincroniza(); } }
    ga.publica(); gb.publica(); ga.sincroniza(); gb.sincroniza();
    expect(placarAtual(ga).nos).toBe(14);
  });
  it("Nova partida numa aba zera também o que a outra tinha somado (época nova)", () => {
    const { aba } = discoComAtraso();
    const ga = aba(), gb = aba();
    const A = criaAba(ga, "A"), B = criaAba(gb, "B");
    A.zera(18); ga.publica(); gb.sincroniza();
    B.pontua("eles", 1); B.pontua("eles", 1); gb.publica(); ga.sincroniza();
    A.zera(24); ga.publica(); gb.sincroniza();
    expect(placarAtual(gb)).toMatchObject({ nos: 0, eles: 0, meta: 24 });
  });
  it("o − simultâneo nas duas abas não deixa o placar negativo e o próximo + conta", () => {
    const { aba } = discoComAtraso();
    const ga = aba(), gb = aba();
    const A = criaAba(ga, "A"), B = criaAba(gb, "B");
    A.zera(18); A.pontua("nos", 1); ga.publica(); gb.sincroniza();
    A.pontua("nos", -1); B.pontua("nos", -1);
    ga.publica(); gb.publica(); ga.sincroniza(); gb.sincroniza();
    expect(placarAtual(ga).nos).toBe(0);
    expect(A.pontua("nos", 1).nos).toBe(1);
  });
  it("os dois chegam na meta ao mesmo tempo: ninguém ganha, o + trava e o − corrige", () => {
    const { aba } = discoComAtraso();
    const ga = aba(), gb = aba();
    const A = criaAba(ga, "A"), B = criaAba(gb, "B");
    A.zera(12);
    for (let i = 0; i < 11; i++) { A.pontua("nos", 1); A.pontua("eles", 1); }
    ga.publica(); gb.sincroniza();
    A.pontua("nos", 1); B.pontua("eles", 1);
    ga.publica(); gb.publica(); ga.sincroniza();
    const e = placarAtual(ga);
    expect(e).toMatchObject({ nos: 12, eles: 12 });
    expect(vencedor(e)).toBeNull();
    expect(A.pontua("nos", 1)).toMatchObject({ nos: 12, eles: 12 });
    expect(vencedor(A.pontua("eles", -1))).toBe("nos");
  });
  it("lê o placar da primeira versão (uma chave só) e continua dele", () => {
    localStorage.clear();
    localStorage.setItem(CHAVE_MARCADOR, JSON.stringify({ nos: 7, eles: 3, meta: 24 }));
    const A = criaAba(criaGuarda(), "A");
    expect(A.pontua("nos", 1)).toMatchObject({ nos: 8, eles: 3, meta: 24 });
  });
});

describe("a tela do marcador, de verdade", () => {
  let root: HTMLElement;
  let stop: () => void;
  const q = (s: string) => root.querySelector<HTMLElement>(s)!;
  const clica = (s: string) => q(s).click();
  const texto = (s: string) => q(s).textContent;
  const muda = (meta: string) => {
    const sel = q("[data-mc-meta]") as HTMLSelectElement;
    sel.value = meta;
    sel.dispatchEvent(new Event("change", { bubbles: true }));
    return sel;
  };
  const monta = (opcoes = {}) => {
    document.body.innerHTML = "";
    root = document.createElement("div");
    root.innerHTML = legacyMarkup;
    document.body.appendChild(root);
    stop = installMarcador(root, { intervaloConta: 20, esperaGoogle: 300, ...opcoes });
  };
  const show = vi.fn((id: string) => {
    document.querySelectorAll(".scr").forEach(s => s.classList.remove("on"));
    document.getElementById(id)?.classList.add("on");
  });
  const openModal = vi.fn((id: string) => document.getElementById(id)?.classList.remove("hidden"));
  const laShowScreen = vi.fn();

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    show.mockClear(); openModal.mockClear(); laShowScreen.mockClear();
    Object.assign(W, { show, openModal, laShowScreen, localUser: { id: 1 } });
    monta();
  });
  afterEach(() => {
    stop();
    vi.restoreAllMocks();
    for (const k of ["localUser", "AUTH", "show", "openModal", "laShowScreen", "_pendingGameChar"]) delete W[k];
  });

  it("conta, guarda no aparelho e volta igual depois de recarregar", () => {
    abreMarcador();
    clica('[data-mc="nos:1"]'); clica('[data-mc="nos:1"]'); clica('[data-mc="eles:1"]');
    expect(texto('[data-pts="nos"]')).toBe("2");
    expect(agora()).toMatchObject({ nos: 2, eles: 1, meta: 18 });
    stop(); monta();
    expect(texto('[data-pts="nos"]')).toBe("2");
    expect(texto('[data-pts="eles"]')).toBe("1");
  });

  it("corrige pontos e não passa de zero", () => {
    abreMarcador();
    clica('[data-mc="nos:1"]'); clica('[data-mc="nos:-1"]'); clica('[data-mc="nos:-1"]');
    expect(texto('[data-pts="nos"]')).toBe("0");
    expect(q('[data-mc="nos:-1"]').hasAttribute("disabled")).toBe(true);
  });

  it("P3-061-03: a região de anúncio existe antes da vitória, vazia e sem hidden; a vitória é anunciada nela", () => {
    abreMarcador();
    const anuncio = q("[data-mc-anuncio]");
    expect(anuncio.getAttribute("role")).toBe("status");
    expect(anuncio.getAttribute("aria-live")).toBe("polite");
    expect(anuncio.hasAttribute("hidden")).toBe(false);
    expect(anuncio.textContent).toBe("");
    const css = readFileSync(resolve(process.cwd(), "client/src/game/game.css"), "utf8");
    const regra = css.match(/#marcador-scr \.mc-sr\{[^}]*\}/)?.[0] ?? "";
    expect(regra).not.toMatch(/display:\s*none|visibility:\s*hidden/);
    expect(css).not.toMatch(/\.mc-sr:empty/);
    muda("12");
    for (let i = 0; i < 14; i++) clica('[data-mc="nos:1"]');
    expect(anuncio).toBe(q("[data-mc-anuncio]")); // o mesmo nó, não um novo
    expect(anuncio.textContent).toContain("Nós ganhamos");
    expect(q('[data-mc="nos:1"]').hasAttribute("disabled")).toBe(true);
    clica('[data-mc="nos:-1"]');
    expect(anuncio.textContent).toBe("");
  });

  it("Nova partida pede confirmação com jogo em andamento e respeita o cancelamento", () => {
    abreMarcador();
    clica('[data-mc="nos:1"]');
    const ask = vi.spyOn(window, "confirm").mockReturnValue(false);
    clica("[data-mc-novo]");
    expect(texto('[data-pts="nos"]')).toBe("1");
    ask.mockReturnValue(true);
    clica("[data-mc-novo]");
    expect(texto('[data-pts="nos"]')).toBe("0");
  });

  it("trocar a meta com placar em andamento pede confirmação; cancelar não muda nada", () => {
    abreMarcador();
    for (let i = 0; i < 15; i++) clica('[data-mc="nos:1"]');
    for (let i = 0; i < 13; i++) clica('[data-mc="eles:1"]');
    const antes = JSON.stringify(Object.entries({ ...localStorage }).sort());
    const ask = vi.spyOn(window, "confirm").mockReturnValue(false);
    const sel = muda("24");
    expect(ask).toHaveBeenCalledTimes(1);
    expect(sel.value).toBe("18");
    expect(texto('[data-pts="nos"]')).toBe("15");
    expect(JSON.stringify(Object.entries({ ...localStorage }).sort())).toBe(antes);
    ask.mockReturnValue(true);
    muda("24");
    expect(agora()).toMatchObject({ nos: 0, eles: 0, meta: 24 });
  });

  it("evento storage atrasado (com valor velho) não faz o placar voltar atrás", () => {
    abreMarcador();
    clica('[data-mc="nos:1"]');
    const velho = localStorage.getItem(CHAVE_MARCADOR);
    clica('[data-mc="nos:1"]'); clica('[data-mc="nos:1"]');
    window.dispatchEvent(new StorageEvent("storage", { key: CHAVE_MARCADOR, newValue: velho }));
    expect(texto('[data-pts="nos"]')).toBe("3");
  });

  it("outra aba (chave própria) somou: esta tela acompanha pelo evento storage", () => {
    abreMarcador();
    clica('[data-mc="nos:1"]');
    const outra = criaAba(criaGuarda(), "outra");
    outra.pontua("eles", 1); outra.pontua("eles", 1);
    window.dispatchEvent(new StorageEvent("storage", { key: PREFIXO_ABA + "outra" }));
    expect(texto('[data-pts="eles"]')).toBe("2");
    clica('[data-mc="nos:1"]');
    expect(agora()).toMatchObject({ nos: 2, eles: 2 });
  });

  it("P2-061-04: saída da conta em outra aba tira o marcador da tela e pede a conta; o placar fica guardado", async () => {
    abreMarcador();
    clica('[data-mc="nos:1"]'); clica('[data-mc="eles:1"]');
    show.mockClear(); openModal.mockClear();
    W.localUser = null; // o que o runtime faz no mesmo evento
    window.dispatchEvent(new StorageEvent("storage", { key: "truco_local_user", newValue: null }));
    await espera(5);
    expect(show).toHaveBeenCalledWith("home");
    expect(openModal).toHaveBeenCalledWith("m-auth");
    expect(W._pendingGameChar).toBe("marcador");
    expect(agora()).toMatchObject({ nos: 1, eles: 1 });
  });

  it("P2-061-04: depois de perder a sessão, tentar pontuar não conta e pede a conta", () => {
    abreMarcador();
    clica('[data-mc="nos:1"]');
    W.localUser = null;
    clica('[data-mc="nos:1"]');
    expect(agora().nos).toBe(1);
    expect(show).toHaveBeenLastCalledWith("home");
    W._pendingGameChar = null;
    muda("24"); // trocar a meta também não passa
    expect(agora()).toMatchObject({ nos: 1, meta: 18 });
    clica("[data-mc-novo]");
    expect(agora().nos).toBe(1);
  });

  it("P2-061-04: saída nesta mesma aba (sem evento) é percebida enquanto o marcador está aberto", async () => {
    abreMarcador();
    show.mockClear();
    W.localUser = null;
    await espera(80);
    expect(show).toHaveBeenCalledWith("home");
  });

  it("P2-061-04: entrar de novo devolve o mesmo placar", async () => {
    abreMarcador();
    clica('[data-mc="nos:1"]'); clica('[data-mc="nos:1"]');
    W.localUser = null;
    await espera(80);
    W.localUser = { id: 1 };
    abreMarcador();
    expect(show).toHaveBeenLastCalledWith("marcador-scr");
    expect(texto('[data-pts="nos"]')).toBe("2");
  });

  it("visitante: pedido de entrada do marcador, destino guardado (também para o Google) e a tela não abre", () => {
    W.localUser = null;
    document.getElementById("la-login-info")!.className = "hidden";
    abreMarcador();
    expect(show).not.toHaveBeenCalled();
    expect(openModal).toHaveBeenCalledWith("m-auth");
    expect(laShowScreen).toHaveBeenCalledWith("la-login");
    expect(W._pendingGameChar).toBe("marcador");
    expect(sessionStorage.getItem(CHAVE_PENDENTE)).toBe("1");
    const info = document.getElementById("la-login-info")!;
    expect(info.textContent).toContain("marcador");
    expect(info.textContent).not.toMatch(/online/i);
  });

  it("P3-061-06: fechar o pedido de entrada sem entrar esquece o destino do marcador", async () => {
    W.localUser = null;
    abreMarcador();
    document.getElementById("m-auth")!.classList.add("hidden");
    await espera(0);
    expect(W._pendingGameChar).toBeNull();
    expect(sessionStorage.getItem(CHAVE_PENDENTE)).toBeNull();
  });

  it("P3-061-06: fechar o modal não mexe no destino de outra função (online, personagem...)", async () => {
    W.localUser = null;
    openModal("m-auth");
    W._pendingGameChar = "online";
    document.getElementById("m-auth")!.classList.add("hidden");
    await espera(0);
    expect(W._pendingGameChar).toBe("online");
  });

  it("P3-061-06: volta do Google (página nova) com o pedido guardado abre o marcador quando a sessão chega", async () => {
    stop();
    W.localUser = null;
    sessionStorage.setItem(CHAVE_PENDENTE, "1");
    monta();
    await espera(250);
    expect(show).not.toHaveBeenCalledWith("marcador-scr");
    W.localUser = { id: 7 }; // checkSession do runtime
    await espera(250);
    expect(show).toHaveBeenCalledWith("marcador-scr");
    expect(sessionStorage.getItem(CHAVE_PENDENTE)).toBeNull();
  });

  it("P3-061-06: volta do Google sem sessão: o pedido é esquecido depois do limite", async () => {
    stop();
    W.localUser = null;
    sessionStorage.setItem(CHAVE_PENDENTE, "1");
    monta();
    await espera(600);
    expect(sessionStorage.getItem(CHAVE_PENDENTE)).toBeNull();
    W.localUser = { id: 7 };
    await espera(250);
    expect(show).not.toHaveBeenCalledWith("marcador-scr");
  });

  it("sem localStorage (modo privado/cota): o marcador continua contando na memória", () => {
    stop();
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("SecurityError"); });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("QuotaExceededError"); });
    monta();
    abreMarcador();
    clica('[data-mc="nos:1"]'); clica('[data-mc="nos:1"]'); clica('[data-mc="eles:1"]');
    expect(texto('[data-pts="nos"]')).toBe("2");
    expect(texto('[data-pts="eles"]')).toBe("1");
    vi.spyOn(window, "confirm").mockReturnValue(true);
    muda("12");
    expect(texto('[data-pts="nos"]')).toBe("0");
    expect((q("[data-mc-meta]") as HTMLSelectElement).value).toBe("12");
  });

  it("com conta: abre a tela, leva o foco ao título; AUTH.user também vale", () => {
    abreMarcador();
    expect(show).toHaveBeenCalledWith("marcador-scr");
    expect(document.activeElement?.id).toBe("marcador-titulo");
    W.localUser = null; W.AUTH = { user: { id: 2 } };
    show.mockClear();
    abreMarcador();
    expect(show).toHaveBeenCalledWith("marcador-scr");
  });

  it("desmontar tira ouvintes, vigias e o atalho", async () => {
    abreMarcador();
    stop();
    expect(W.openMarcador).toBeUndefined();
    clica('[data-mc="nos:1"]');
    expect(texto('[data-pts="nos"]')).toBe("0");
    show.mockClear();
    W.localUser = null;
    await espera(80);
    expect(show).not.toHaveBeenCalled();
    monta();
  });
});

describe("integração com o jogo", () => {
  it("menu, título focável, aviso visual e região de anúncio separada", () => {
    expect(legacyMarkup).toContain('onclick="openMarcador()"');
    expect(legacyMarkup).toContain('id="marcador-titulo" tabindex="-1"');
    expect(legacyMarkup).toContain('<p class="mc-aviso" data-mc-aviso aria-hidden="true"></p>');
    expect(legacyMarkup).toContain('<p class="mc-sr" data-mc-anuncio role="status" aria-live="polite" aria-atomic="true"></p>');
  });
  it("login e cadastro do jogo levam o destino 'marcador' de volta ao marcador; os outros destinos seguem iguais", () => {
    const runtime = readFileSync(resolve(process.cwd(), "client/public/game-runtime.js"), "utf8");
    const ramos = runtime.match(/if \(pendingChar === 'marcador'\) \{\s*openMarcador\(\);\s*\} else if \(pendingChar === 'online'\) \{\s*openOnlineLobby\(\);\s*\} else if \(pendingChar === 'ai-section'\) \{\s*openAISelection\(\);\s*\} else if \(pendingChar === 'tournament'\) \{\s*startTournament\(\);\s*\} else \{\s*startGame\(pendingChar\); show\('game'\);/g);
    expect(ramos?.length).toBe(2);
  });
});
