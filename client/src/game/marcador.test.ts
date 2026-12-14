// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { legacyMarkup } from "./legacyMarkup";
import { abreMarcador, ajusta, CHAVE_MARCADOR, installMarcador, leEstado, palitos, placarInicial, vencedor } from "./marcador";

const W = window as unknown as Record<string, unknown>;
const guardado = () => JSON.parse(localStorage.getItem(CHAVE_MARCADOR) ?? "null");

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
    expect(leEstado('{"nos":"x","meta":7}')).toEqual(placarInicial());
    expect(leEstado(null)).toEqual(placarInicial());
  });
  it("estado impossível (os dois na meta) volta a zero, mantendo a meta", () => {
    expect(leEstado('{"nos":18,"eles":18,"meta":18}')).toEqual(placarInicial(18));
    expect(leEstado('{"nos":99,"eles":99,"meta":24}')).toEqual(placarInicial(24));
    // Um lado na meta e o outro não é um jogo acabado válido e continua.
    expect(leEstado('{"nos":12,"eles":11,"meta":12}')).toEqual({ nos: 12, eles: 11, meta: 12 });
  });
  it("palitos em grupos de cinco", () => {
    expect(palitos(0)).toBe("");
    expect(palitos(3)).toBe("|||");
    expect(palitos(7)).toBe("𝍸 ||");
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

  beforeEach(() => {
    localStorage.clear();
    document.body.innerHTML = "";
    root = document.createElement("div");
    root.innerHTML = legacyMarkup;
    document.body.appendChild(root);
    stop = installMarcador(root);
  });
  afterEach(() => {
    stop();
    vi.restoreAllMocks();
    for (const k of ["localUser", "AUTH", "show", "openModal", "laShowScreen", "_pendingGameChar"]) delete W[k];
  });

  it("conta, guarda no aparelho e volta a placar igual depois de recarregar", () => {
    clica('[data-mc="nos:1"]'); clica('[data-mc="nos:1"]'); clica('[data-mc="eles:1"]');
    expect(texto('[data-pts="nos"]')).toBe("2");
    expect(texto('[data-pts="eles"]')).toBe("1");
    expect(guardado()).toEqual({ nos: 2, eles: 1, meta: 18 });
    stop();
    document.body.innerHTML = "";
    root = document.createElement("div");
    root.innerHTML = legacyMarkup;
    document.body.appendChild(root);
    stop = installMarcador(root);
    expect(texto('[data-pts="nos"]')).toBe("2");
    expect(texto('[data-pts="eles"]')).toBe("1");
  });

  it("corrige pontos e não passa de zero", () => {
    clica('[data-mc="nos:1"]'); clica('[data-mc="nos:-1"]'); clica('[data-mc="nos:-1"]');
    expect(texto('[data-pts="nos"]')).toBe("0");
    expect(q('[data-mc="nos:-1"]').hasAttribute("disabled")).toBe(true);
  });

  it("vitória: trava o +, anuncia numa região de status e o − continua corrigindo", () => {
    muda("12");
    for (let i = 0; i < 14; i++) clica('[data-mc="nos:1"]');
    expect(texto('[data-pts="nos"]')).toBe("12");
    expect(q('[data-mc="nos:1"]').hasAttribute("disabled")).toBe(true);
    expect(q('[data-mc="eles:1"]').hasAttribute("disabled")).toBe(true);
    expect(q("[data-mc-aviso]").getAttribute("role")).toBe("status");
    expect(texto("[data-mc-aviso]")).toContain("Nós ganhamos");
    clica('[data-mc="nos:-1"]');
    expect(texto('[data-pts="nos"]')).toBe("11");
    expect(texto("[data-mc-aviso]")).toBe("");
    expect(q('[data-mc="eles:1"]').hasAttribute("disabled")).toBe(false);
  });

  it("Nova partida pede confirmação com jogo em andamento e respeita o cancelamento", () => {
    clica('[data-mc="nos:1"]');
    const ask = vi.spyOn(window, "confirm").mockReturnValue(false);
    clica("[data-mc-novo]");
    expect(ask).toHaveBeenCalledTimes(1);
    expect(texto('[data-pts="nos"]')).toBe("1");
    ask.mockReturnValue(true);
    clica("[data-mc-novo]");
    expect(texto('[data-pts="nos"]')).toBe("0");
  });

  it("trocar a meta com placar em andamento pede confirmação; cancelar não muda nada", () => {
    for (let i = 0; i < 15; i++) clica('[data-mc="nos:1"]');
    for (let i = 0; i < 13; i++) clica('[data-mc="eles:1"]');
    const antes = localStorage.getItem(CHAVE_MARCADOR);
    const ask = vi.spyOn(window, "confirm").mockReturnValue(false);
    const sel = muda("24");
    expect(ask).toHaveBeenCalledTimes(1);
    expect(sel.value).toBe("18");
    expect(texto('[data-pts="nos"]')).toBe("15");
    expect(texto('[data-pts="eles"]')).toBe("13");
    expect(localStorage.getItem(CHAVE_MARCADOR)).toBe(antes);
    ask.mockReturnValue(true);
    muda("24");
    expect(texto('[data-pts="nos"]')).toBe("0");
    expect(guardado()).toEqual({ nos: 0, eles: 0, meta: 24 });
  });

  it("trocar a meta com placar zerado não pergunta nada", () => {
    const ask = vi.spyOn(window, "confirm");
    muda("30");
    expect(ask).not.toHaveBeenCalled();
    expect(guardado().meta).toBe(30);
  });

  it("outra aba mexeu no placar: esta tela acompanha e não sobrescreve com o estado velho", () => {
    clica('[data-mc="nos:1"]');
    localStorage.setItem(CHAVE_MARCADOR, JSON.stringify({ nos: 10, eles: 3, meta: 18 }));
    window.dispatchEvent(new StorageEvent("storage", { key: CHAVE_MARCADOR, newValue: localStorage.getItem(CHAVE_MARCADOR) }));
    expect(texto('[data-pts="nos"]')).toBe("10");
    clica('[data-mc="eles:1"]');
    expect(guardado()).toEqual({ nos: 10, eles: 4, meta: 18 });
    // Limpar o armazenamento em outra aba (key nula) zera esta tela.
    window.dispatchEvent(new StorageEvent("storage", { key: null }));
    expect(texto('[data-pts="nos"]')).toBe("0");
  });

  it("desmontar tira os ouvintes e o atalho", () => {
    expect(typeof W.openMarcador).toBe("function");
    stop();
    expect(W.openMarcador).toBeUndefined();
    clica('[data-mc="nos:1"]');
    window.dispatchEvent(new StorageEvent("storage", { key: CHAVE_MARCADOR, newValue: JSON.stringify({ nos: 9, eles: 9, meta: 24 }) }));
    expect(texto('[data-pts="nos"]')).toBe("0");
    stop = installMarcador(root);
  });

  it("visitante: abre o pedido de entrada, marca o destino marcador e não abre a tela", () => {
    const show = vi.fn(); const openModal = vi.fn(); const laShowScreen = vi.fn();
    Object.assign(W, { show, openModal, laShowScreen });
    document.body.insertAdjacentHTML("beforeend", '<div id="la-login-info" class="hidden"></div>');
    abreMarcador();
    expect(show).not.toHaveBeenCalled();
    expect(openModal).toHaveBeenCalledWith("m-auth");
    expect(laShowScreen).toHaveBeenCalledWith("la-login");
    expect(W._pendingGameChar).toBe("marcador");
    const info = document.getElementById("la-login-info")!;
    expect(info.textContent).toContain("marcador");
    expect(info.textContent).not.toMatch(/online/i);
    expect(info.classList.contains("hidden")).toBe(false);
  });

  it("com conta: abre a tela e leva o foco para o título", () => {
    const show = vi.fn(); Object.assign(W, { show, localUser: { id: 1 } });
    abreMarcador();
    expect(show).toHaveBeenCalledWith("marcador-scr");
    expect(document.activeElement?.id).toBe("marcador-titulo");
    expect(W._pendingGameChar).toBeUndefined();
  });

  it("também vale a sessão AUTH.user", () => {
    const show = vi.fn(); Object.assign(W, { show, AUTH: { user: { id: 2 } } });
    abreMarcador();
    expect(show).toHaveBeenCalledWith("marcador-scr");
  });
});

describe("integração com o jogo", () => {
  it("o menu chama openMarcador() e a tela tem título focável e região de status", () => {
    expect(legacyMarkup).toContain('onclick="openMarcador()"');
    expect(legacyMarkup).toContain('id="marcador-scr"');
    expect(legacyMarkup).toContain('id="marcador-titulo" tabindex="-1"');
    expect(legacyMarkup).toContain('role="status" aria-live="polite"></p>');
  });
  it("login e cadastro do jogo levam o destino 'marcador' de volta ao marcador", () => {
    const runtime = readFileSync(resolve(process.cwd(), "client/public/game-runtime.js"), "utf8");
    expect(runtime.match(/if \(pendingChar === 'marcador'\) \{\s*openMarcador\(\);/g)?.length).toBe(2);
  });
});
