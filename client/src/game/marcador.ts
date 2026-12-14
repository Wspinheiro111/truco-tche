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

/** Lê o placar guardado; qualquer coisa estranha volta ao placar zerado. */
export function leEstado(bruto: string | null): EstadoMarcador {
  try {
    const o = JSON.parse(bruto ?? "null");
    const meta = normalizaMeta(o?.meta);
    const pega = (n: unknown) => (Number.isInteger(n) ? Math.max(0, Math.min(meta, n as number)) : 0);
    return { nos: pega(o?.nos), eles: pega(o?.eles), meta };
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

/** O marcador é só para quem tem conta: sem conta, abre o mesmo pedido de entrada do Jogar Online. */
export function abreMarcador(): void {
  const w = window as unknown as Record<string, unknown>;
  const auth = w.AUTH as { user?: unknown } | undefined;
  if (!w.localUser && !auth?.user) {
    if (typeof w.showLoginRequiredModal === "function") (w.showLoginRequiredModal as () => void)();
    return;
  }
  if (typeof w.show === "function") (w.show as (id: string) => void)("marcador-scr");
}

export function installMarcador(root: HTMLElement): () => void {
  const el = root.querySelector<HTMLElement>("#marcador-scr");
  if (!el) return () => undefined;
  (window as unknown as Record<string, unknown>).openMarcador = abreMarcador;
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
    if (aviso) {
      aviso.hidden = !v;
      aviso.textContent = v ? `${v === "nos" ? "Nós ganhamos" : "Eles ganharam"}! Toque em “Nova partida” pra recomeçar.` : "";
    }
    el!.dataset.vencedor = v ?? "";
  }
  function onClick(ev: Event) {
    const alvo = (ev.target as HTMLElement).closest<HTMLElement>("[data-mc],[data-mc-novo]");
    if (!alvo || !el!.contains(alvo)) return;
    if (alvo.dataset.mcNovo !== undefined) {
      if ((estado.nos > 0 || estado.eles > 0) && !vencedor(estado) && !window.confirm("Zerar o placar e começar outra partida?")) return;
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
    estado = { ...placarInicial(Number(t.value)) };
    salva();
    pinta();
  }
  el.addEventListener("click", onClick);
  el.addEventListener("change", onMeta);
  pinta();
  return () => { delete (window as unknown as Record<string, unknown>).openMarcador; el.removeEventListener("click", onClick); el.removeEventListener("change", onMeta); };
}
