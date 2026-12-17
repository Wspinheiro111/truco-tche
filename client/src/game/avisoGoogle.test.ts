// @vitest-environment jsdom
/**
 * Fora da Manus (VPS), os botões do Google das telas Entrar e Criar conta somem e entra um
 * aviso para quem entrava pelo Google. Testado sobre o markup real do jogo.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { legacyMarkup } from "./legacyMarkup";
import {
  AVISO_GOOGLE_CADASTRO, AVISO_GOOGLE_ENTRAR, aplicaAvisoGoogle, consultaGoogleLigado, installAvisoGoogle,
} from "./avisoGoogle";

let root: HTMLElement;
const q = <T extends HTMLElement = HTMLElement>(s: string) => root.querySelector<T>(s)!;
const espera = () => new Promise(r => setTimeout(r, 0));

beforeEach(() => {
  root = document.createElement("div");
  root.innerHTML = legacyMarkup;
  document.body.appendChild(root);
});

afterEach(() => {
  root.remove();
  vi.restoreAllMocks();
});

function estadoDaTela(tela: "la-login" | "la-register", botao: string) {
  const b = q(`#${botao}`);
  const divisor = b.nextElementSibling as HTMLElement;
  const avisos = Array.from(q(`#${tela}`).querySelectorAll<HTMLElement>(".la-aviso-google"));
  return { b, divisor, avisos };
}

describe("aplicaAvisoGoogle sobre o markup real", () => {
  it("antes: os dois botões estão lá, cada um seguido do divisor \"ou com e-mail\"", () => {
    for (const [tela, botao] of [["la-login", "btn-google-login"], ["la-register", "btn-google-register"]] as const) {
      const { b, divisor, avisos } = estadoDaTela(tela, botao);
      expect(b.style.display).toBe("");
      expect(divisor.classList.contains("la-divider")).toBe(true);
      expect(divisor.textContent).toContain("ou com e-mail");
      expect(avisos).toHaveLength(0);
    }
  });

  it("Entrar: some o botão e o divisor; o aviso fica no lugar; e-mail, senha e \"Esqueci minha senha\" continuam", () => {
    aplicaAvisoGoogle(root);
    const { b, divisor, avisos } = estadoDaTela("la-login", "btn-google-login");
    expect(b.style.display).toBe("none");
    expect(b.getAttribute("aria-hidden")).toBe("true");
    expect(divisor.style.display).toBe("none");
    expect(avisos.map(a => a.textContent)).toEqual([AVISO_GOOGLE_ENTRAR]);
    expect(avisos[0].nextElementSibling).toBe(b);
    const form = q("#la-login form");
    expect(form.contains(avisos[0])).toBe(true);
    expect(form.querySelector("input[type=email], input#li-email")).not.toBeNull();
    expect(Array.from(form.querySelectorAll(".la-link")).map(l => l.textContent)).toContain("Esqueci minha senha");
  });

  it("Criar conta: o mesmo, com o aviso de não criar outra conta", () => {
    aplicaAvisoGoogle(root);
    const { b, divisor, avisos } = estadoDaTela("la-register", "btn-google-register");
    expect(b.style.display).toBe("none");
    expect(divisor.style.display).toBe("none");
    expect(avisos.map(a => a.textContent)).toEqual([AVISO_GOOGLE_CADASTRO]);
  });

  it("chamar de novo não duplica o aviso", () => {
    aplicaAvisoGoogle(root);
    aplicaAvisoGoogle(root);
    expect(root.querySelectorAll(".la-aviso-google")).toHaveLength(2);
  });
});

describe("consultaGoogleLigado", () => {
  it("só desliga com { enabled: false } do servidor", async () => {
    await expect(consultaGoogleLigado(async () => ({ enabled: false }))).resolves.toBe(false);
    await expect(consultaGoogleLigado(async () => ({ enabled: true }))).resolves.toBe(true);
  });

  it("falha ou resposta estranha: a tela fica como sempre foi", async () => {
    await expect(consultaGoogleLigado(async () => { throw new Error("rede"); })).resolves.toBe(true);
    await expect(consultaGoogleLigado(async () => null)).resolves.toBe(true);
    await expect(consultaGoogleLigado(async () => ({}))).resolves.toBe(true);
    await expect(consultaGoogleLigado(async () => ({ enabled: "false" }))).resolves.toBe(true);
  });

  it("pergunta a rota auth.googleLoginEnabled", async () => {
    const consulta = vi.fn(async () => ({ enabled: true }));
    await consultaGoogleLigado(consulta);
    expect(consulta).toHaveBeenCalledWith("auth.googleLoginEnabled");
  });
});

describe("installAvisoGoogle", () => {
  it("servidor com Google (Manus): nada muda", async () => {
    installAvisoGoogle(root, async () => true);
    await espera();
    expect(root.querySelectorAll(".la-aviso-google")).toHaveLength(0);
    expect(q("#btn-google-login").style.display).toBe("");
  });

  it("servidor sem Google (VPS): troca os dois botões pelo aviso", async () => {
    installAvisoGoogle(root, async () => false);
    await espera();
    expect(root.querySelectorAll(".la-aviso-google")).toHaveLength(2);
    expect(q("#btn-google-register").style.display).toBe("none");
  });

  it("a tela saiu antes da resposta: não mexe em nada", async () => {
    let responde!: (v: boolean) => void;
    const parar = installAvisoGoogle(root, () => new Promise<boolean>(r => { responde = r; }));
    parar();
    responde(false);
    await espera();
    expect(root.querySelectorAll(".la-aviso-google")).toHaveLength(0);
  });
});
