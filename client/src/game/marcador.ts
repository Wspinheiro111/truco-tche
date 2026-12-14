// Marcador de pontos para quem joga com baralho de verdade (mesa física).
// Não fala com o servidor, não usa conta e não mexe no placar do jogo: só conta pontos de "Nós" e "Eles",
// guarda o placar no aparelho (localStorage) e avisa quando alguém chega na meta.

export type Lado = "nos" | "eles";
export interface EstadoMarcador { nos: number; eles: number; meta: number; }

export const METAS = [12, 18, 24, 30] as const;
export const META_PADRAO = 18;
export const CHAVE_MARCADOR = "truco_marcador_v1";

export const placarInicial = (meta: number = META_PADRAO): EstadoMarcador => ({ nos: 0, eles: 0, meta: normalizaMeta(meta) });

export function normalizaMeta(meta: unknown): number {
  return METAS.includes(meta as (typeof METAS)[number]) ? (meta as number) : META_PADRAO;
}

/** Soma (delta > 0) ou tira (delta < 0) pontos de um lado; nunca passa de 0 nem da meta. */
export function ajusta(estado: EstadoMarcador, lado: Lado, delta: number): EstadoMarcador {
  const novo = Math.max(0, Math.min(estado.meta, estado[lado] + delta));
  return { ...estado, [lado]: novo };
}

export const vencedor = (estado: EstadoMarcador): Lado | null =>
  estado.nos >= estado.meta ? "nos" : estado.eles >= estado.meta ? "eles" : null;

/**
 * Lê o placar guardado. Política para o que não faz sentido:
 * - JSON quebrado ou meta fora da lista: placar zerado na meta padrão;
 * - ponto que não é inteiro: vira 0; ponto acima da meta: vira a meta;
 * - os dois lados na meta ao mesmo tempo (o jogo nunca chega aí): estado impossível, placar zerado na mesma meta.
 */
export function leEstado(bruto: string | null): EstadoMarcador {
  try {
    const o = JSON.parse(bruto ?? "null");
    const meta = normalizaMeta(o?.meta);
    const pega = (n: unknown) => (Number.isInteger(n) ? Math.max(0, Math.min(meta, n as number)) : 0);
    const estado = { nos: pega(o?.nos), eles: pega(o?.eles), meta };
    return estado.nos >= meta && estado.eles >= meta ? placarInicial(meta) : estado;
  } catch {
    return placarInicial();
  }
}

/** Os palitos: grupos de 5 (quatro riscos e um cortando), como se conta no papel. */
export function palitos(pontos: number): string {
  const grupos = Math.floor(pontos / 5);
  const resto = pontos % 5;
  return [...Array(grupos).fill("𝍸"), resto ? "|".repeat(resto) : ""].filter(Boolean).join(" ");
}

type W = Record<string, unknown>;
const w = () => window as unknown as W;

/** O marcador é só para quem tem conta: sem conta, abre o pedido de entrada e, depois do login ou cadastro, volta aqui. */
export function abreMarcador(): void {
  const auth = w().AUTH as { user?: unknown } | undefined;
  if (!w().localUser && !auth?.user) {
    w()._pendingGameChar = "marcador";
    if (typeof w().openModal === "function") (w().openModal as (id: string) => void)("m-auth");
    else document.getElementById("m-auth")?.classList.remove("hidden");
    if (typeof w().laShowScreen === "function") (w().laShowScreen as (id: string) => void)("la-login");
    const info = document.getElementById("la-login-info");
    if (info) {
      info.textContent = "Faça login ou crie sua conta para usar o marcador de pontos!";
      info.classList.remove("hidden");
    }
    return;
  }
  if (typeof w().show === "function") (w().show as (id: string) => void)("marcador-scr");
  document.getElementById("marcador-titulo")?.focus();
}

export function installMarcador(root: HTMLElement): () => void {
  const el = root.querySelector<HTMLElement>("#marcador-scr");
  if (!el) return () => undefined;
  w().openMarcador = abreMarcador;
  const por = <T extends HTMLElement>(sel: string) => el.querySelector<T>(sel);
  let estado = leEstado(safeGet());

  function safeGet(): string | null {
    try { return localStorage.getItem(CHAVE_MARCADOR); } catch { return null; }
  }
  function salva() {
    try { localStorage.setItem(CHAVE_MARCADOR, JSON.stringify(estado)); } catch { /* sem armazenamento: segue só na tela */ }
  }
  function pinta() {
    for (const lado of ["nos", "eles"] as const) {
      const n = por<HTMLElement>(`[data-pts="${lado}"]`);
      if (n) n.textContent = String(estado[lado]);
      const p = por<HTMLElement>(`[data-palitos="${lado}"]`);
      if (p) p.textContent = palitos(estado[lado]);
      por<HTMLButtonElement>(`[data-mc="${lado}:-1"]`)?.toggleAttribute("disabled", estado[lado] === 0);
      por<HTMLButtonElement>(`[data-mc="${lado}:1"]`)?.toggleAttribute("disabled", estado[lado] >= estado.meta || vencedor(estado) !== null);
    }
    const sel = por<HTMLSelectElement>("[data-mc-meta]");
    if (sel) sel.value = String(estado.meta);
    const v = vencedor(estado);
    const aviso = por<HTMLElement>("[data-mc-aviso]");
    // A região fica sempre na página (role=status): só o texto muda, e é isso que o leitor de tela anuncia.
    if (aviso) aviso.textContent = v ? `${v === "nos" ? "Nós ganhamos" : "Eles ganharam"}! Toque em “Nova partida” pra recomeçar.` : "";
    el!.dataset.vencedor = v ?? "";
  }
  const emAndamento = () => (estado.nos > 0 || estado.eles > 0) && !vencedor(estado);
  function onClick(ev: Event) {
    const alvo = (ev.target as HTMLElement).closest<HTMLElement>("[data-mc],[data-mc-novo]");
    if (!alvo || !el!.contains(alvo)) return;
    if (alvo.dataset.mcNovo !== undefined) {
      if (emAndamento() && !window.confirm("Zerar o placar e começar outra partida?")) return;
      estado = placarInicial(estado.meta);
    } else {
      const [lado, delta] = (alvo.dataset.mc ?? "").split(":");
      if ((lado !== "nos" && lado !== "eles") || (vencedor(estado) && Number(delta) > 0)) return;
      estado = ajusta(estado, lado, Number(delta));
    }
    salva();
    pinta();
  }
  function onMeta(ev: Event) {
    const t = ev.target as HTMLSelectElement;
    if (!t.matches("[data-mc-meta]")) return;
    // Trocar a meta zera o placar: com partida em andamento pede confirmação; se cancelar, nada muda (nem o armazenamento).
    if (emAndamento() && !window.confirm("Trocar a meta zera o placar. Continuar?")) {
      t.value = String(estado.meta);
      return;
    }
    estado = placarInicial(Number(t.value));
    salva();
    pinta();
  }
  // Outra aba (ou janela) mexeu no placar: esta tela acompanha em vez de sobrescrever depois.
  function onStorage(ev: StorageEvent) {
    if (ev.key !== CHAVE_MARCADOR && ev.key !== null) return;
    estado = leEstado(ev.key === null ? null : ev.newValue);
    pinta();
  }
  el.addEventListener("click", onClick);
  el.addEventListener("change", onMeta);
  window.addEventListener("storage", onStorage);
  pinta();
  return () => {
    delete w().openMarcador;
    el.removeEventListener("click", onClick);
    el.removeEventListener("change", onMeta);
    window.removeEventListener("storage", onStorage);
  };
}
