/**
 * "Entrar com Google" só onde o servidor tem o login externo da Manus configurado.
 *
 * Fora da Manus (VPS), o botão levaria a um erro: quem tocasse nele não entraria. Lá, os dois
 * botões do Google (Entrar e Criar conta) somem junto com o divisor "ou com e-mail", e no lugar
 * entra um aviso para quem entrava pelo Google: criar a senha por "Esqueci minha senha", com o
 * mesmo e-mail. Onde o login externo existe (Manus), nada muda.
 *
 * A pergunta ao servidor (auth.googleLoginEnabled) é feita uma vez. Se ela falhar, a tela fica
 * como sempre foi: nada some por causa de uma falha de rede.
 */
import { legacyTrpcQuery } from "./trpcClient";

export const AVISO_GOOGLE_ENTRAR =
  "Entrava com Google? Toque em “Esqueci minha senha” aqui embaixo e use o mesmo e-mail para criar a sua senha.";
export const AVISO_GOOGLE_CADASTRO =
  "Já tinha conta com Google? Não crie outra: volte para “Entrar”, toque em “Esqueci minha senha” e use o mesmo e-mail.";

const BOTOES: ReadonlyArray<readonly [id: string, aviso: string]> = [
  ["btn-google-login", AVISO_GOOGLE_ENTRAR],
  ["btn-google-register", AVISO_GOOGLE_CADASTRO],
];

/** Troca os botões do Google pelo aviso. Pode ser chamada mais de uma vez: só age uma. */
export function aplicaAvisoGoogle(root: ParentNode): void {
  for (const [id, aviso] of BOTOES) {
    const botao = root.querySelector<HTMLElement>(`#${id}`);
    if (!botao || botao.dataset.googleDesligado === "1") continue;
    botao.dataset.googleDesligado = "1";
    // O tema do modal põe display:flex no botão, que venceria o atributo hidden.
    botao.style.display = "none";
    botao.setAttribute("aria-hidden", "true");
    const divisor = botao.nextElementSibling as HTMLElement | null;
    if (divisor?.classList.contains("la-divider")) divisor.style.display = "none";
    const nota = document.createElement("p");
    nota.className = "la-info-box la-aviso-google";
    nota.textContent = aviso;
    botao.insertAdjacentElement("beforebegin", nota);
  }
}

/** true quando o servidor diz que o login com Google funciona; também true se a pergunta falhar. */
export async function consultaGoogleLigado(consulta: (path: string) => Promise<unknown> = legacyTrpcQuery): Promise<boolean> {
  try {
    const resposta = await consulta("auth.googleLoginEnabled");
    return !(resposta && typeof resposta === "object" && (resposta as { enabled?: unknown }).enabled === false);
  } catch {
    return true;
  }
}

export function installAvisoGoogle(root: HTMLElement, consulta: () => Promise<boolean> = consultaGoogleLigado): () => void {
  let ativo = true;
  void consulta().then(ligado => {
    if (ativo && !ligado) aplicaAvisoGoogle(root);
  });
  return () => { ativo = false; };
}
