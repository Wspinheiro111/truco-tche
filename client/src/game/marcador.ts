// Marcador de pontos para quem joga com baralho de verdade (mesa física).
// Não fala com o servidor e não mexe no placar do jogo: só conta pontos de "Nós" e "Eles" no aparelho e avisa quando
// alguém chega na meta. Só quem tem conta usa (regra do Will); a trava é no cliente, como as outras telas.
//
// Como o placar fica guardado (rodada 3, P3-061-04: duas abas ao mesmo tempo não podem perder ponto):
// - chave principal `truco_marcador_v1` = { meta, epoca, nos, eles }: a meta e a "época" da partida, mais a base de pontos
//   (0 numa partida nova; o placar antigo de quem já usava a versão de uma chave só);
// - cada aba escreve SÓ na sua chave `truco_marcador_v1:aba:<id>` = { epoca, nos, eles }: o quanto ela somou ou tirou;
// - o placar é base + soma das abas da mesma época, limitado a 0..meta. Como nenhuma aba grava por cima da chave de outra,
//   dois cliques ao mesmo tempo em abas diferentes somam os dois, mesmo que o aviso entre abas (evento storage) atrase;
// - Nova partida e troca de meta abrem outra época (zera) e apagam as chaves das abas antigas.
// O evento storage nunca é usado como valor: ao chegar, a tela relê tudo do armazenamento (evento atrasado não volta atrás).
// Sem localStorage (modo privado, cota cheia), tudo continua funcionando só na memória desta aba.

export type Lado = "nos" | "eles";
export interface EstadoMarcador { nos: number; eles: number; meta: number; }

export const METAS = [12, 18, 24, 30] as const;
export const META_PADRAO = 18;
export const CHAVE_MARCADOR = "truco_marcador_v1";
export const PREFIXO_ABA = `${CHAVE_MARCADOR}:aba:`;
/** Pedido de abrir o marcador que precisa sobreviver a uma ida e volta inteira de página (login com Google). */
export const CHAVE_PENDENTE = "truco_marcador_pendente";

export const placarInicial = (meta: number = META_PADRAO): EstadoMarcador => ({ nos: 0, eles: 0, meta: normalizaMeta(meta) });

export const metaValida = (meta: unknown): meta is number => METAS.includes(meta as (typeof METAS)[number]);
export function normalizaMeta(meta: unknown): number {
  return metaValida(meta) ? meta : META_PADRAO;
}

/** Soma (delta > 0) ou tira (delta < 0) pontos de um lado; nunca passa de 0 nem da meta. */
export function ajusta(estado: EstadoMarcador, lado: Lado, delta: number): EstadoMarcador {
  const novo = Math.max(0, Math.min(estado.meta, estado[lado] + delta));
  return { ...estado, [lado]: novo };
}

/**
 * Quem ganhou. Os dois na meta ao mesmo tempo só acontece com dois cliques finais simultâneos em abas diferentes:
 * aí ninguém ganhou ainda, o + fica travado e o aviso pede para corrigir com o −.
 */
export const vencedor = (estado: EstadoMarcador): Lado | null => {
  const nos = estado.nos >= estado.meta, eles = estado.eles >= estado.meta;
  return nos && !eles ? "nos" : eles && !nos ? "eles" : null;
};
export const empateNaMeta = (e: EstadoMarcador): boolean => e.nos >= e.meta && e.eles >= e.meta;

/**
 * Lê um placar guardado numa chave só (a principal, ou a da primeira versão). Política para o que não faz sentido,
 * sempre aplicada como está escrita aqui (P3-061-05):
 * - JSON quebrado, sem objeto, ou meta fora da lista 12/18/24/30: placar ZERADO na meta padrão (18), mesmo que os pontos
 *   pareçam bons (não dá para saber a que jogo eles pertencem);
 * - ponto que não é inteiro: vira 0; ponto acima da meta: vira a meta;
 * - os dois lados na meta (o jogo nunca chega aí numa chave só): estado impossível, placar zerado na mesma meta.
 */
export function leEstado(bruto: string | null): EstadoMarcador {
  let o: { nos?: unknown; eles?: unknown; meta?: unknown } | null;
  try { o = JSON.parse(bruto ?? "null"); } catch { return placarInicial(); }
  if (!o || typeof o !== "object" || !metaValida(o.meta)) return placarInicial();
  const meta = o.meta;
  const pega = (n: unknown) => (Number.isInteger(n) ? Math.max(0, Math.min(meta, n as number)) : 0);
  const estado = { nos: pega(o.nos), eles: pega(o.eles), meta };
  return empateNaMeta(estado) ? placarInicial(meta) : estado;
}

/** Os palitos: grupos de 5 (quatro riscos e um cortando), como se conta no papel. */
export function palitos(pontos: number): string {
  const grupos = Math.floor(pontos / 5);
  const resto = pontos % 5;
  return [...Array(grupos).fill("𝍸"), resto ? "|".repeat(resto) : ""].filter(Boolean).join(" ");
}

// ── Armazenamento: localStorage quando dá; se ele falhar, a memória desta aba ──
export interface Guarda {
  get(k: string): string | null;
  set(k: string, v: string): void;
  remove(k: string): void;
  keys(): string[];
}
export function criaGuarda(): Guarda {
  const mem = new Map<string, string>();
  let usaMemoria = false;
  const tenta = <T>(f: () => T, g: () => T): T => {
    if (usaMemoria) return g();
    try { return f(); } catch { usaMemoria = true; return g(); }
  };
  return {
    get: k => tenta(() => localStorage.getItem(k), () => mem.get(k) ?? null),
    set: (k, v) => tenta(() => { localStorage.setItem(k, v); mem.set(k, v); }, () => { mem.set(k, v); }),
    remove: k => tenta(() => { localStorage.removeItem(k); mem.delete(k); }, () => { mem.delete(k); }),
    keys: () => tenta(() => Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i) ?? ""), () => Array.from(mem.keys())),
  };
}

interface Principal { meta: number; epoca: string; nos: number; eles: number; }
interface DaAba { epoca: string; nos: number; eles: number; }
const novaEpoca = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

/** A chave principal; a da primeira versão ({nos, eles, meta}, sem época) vira a base da época "v1". */
function lePrincipal(g: Guarda): Principal {
  const bruto = g.get(CHAVE_MARCADOR);
  let o: Partial<Principal> | null = null;
  try { o = JSON.parse(bruto ?? "null"); } catch { o = null; }
  const base = leEstado(bruto);
  const epoca = o && typeof o.epoca === "string" && o.epoca ? o.epoca : "v1";
  return { ...base, epoca };
}
function leAba(bruto: string | null): DaAba | null {
  try {
    const o = JSON.parse(bruto ?? "null");
    if (!o || typeof o.epoca !== "string" || !Number.isInteger(o.nos) || !Number.isInteger(o.eles)) return null;
    return { epoca: o.epoca, nos: o.nos, eles: o.eles };
  } catch { return null; }
}

/** O placar de agora: base + o que cada aba da mesma época somou, limitado a 0..meta. */
export function placarAtual(g: Guarda): EstadoMarcador & { epoca: string } {
  const p = lePrincipal(g);
  const bruto = somaBruta(g, p);
  const lim = (n: number) => Math.max(0, Math.min(p.meta, n));
  return { nos: lim(bruto.nos), eles: lim(bruto.eles), meta: p.meta, epoca: p.epoca };
}
/** Base + abas da mesma época, sem limite (pode sair de 0..meta com cliques simultâneos). */
function somaBruta(g: Guarda, p: Principal = lePrincipal(g)): { nos: number; eles: number } {
  let nos = p.nos, eles = p.eles;
  for (const k of g.keys()) {
    if (!k.startsWith(PREFIXO_ABA)) continue;
    const a = leAba(g.get(k));
    if (a && a.epoca === p.epoca) { nos += a.nos; eles += a.eles; }
  }
  return { nos, eles };
}

/** Uma aba do marcador: só escreve na própria chave (e na principal quando abre partida nova). */
export function criaAba(g: Guarda, id: string = novaEpoca()) {
  const chave = PREFIXO_ABA + id;
  return {
    chave,
    /** Soma/tira um ponto a partir do placar de agora (relido na hora); devolve o placar novo. */
    pontua(lado: Lado, delta: number): EstadoMarcador {
      const atual = placarAtual(g);
      if (delta > 0 && (vencedor(atual) || empateNaMeta(atual))) return atual;
      const alvo = ajusta(atual, lado, delta);
      const passo = alvo[lado] - atual[lado];
      if (passo === 0) return atual;
      const minha = leAba(g.get(chave));
      const base = minha && minha.epoca === atual.epoca ? minha : { epoca: atual.epoca, nos: 0, eles: 0 };
      // O que esta aba já somou pode estar "para fora" do limite (cliques simultâneos): o passo é aplicado sobre o
      // número que aparece na tela, então desconta antes o que sobrou fora de 0..meta.
      const bruto = somaBruta(g)[lado];
      const sobra = bruto - atual[lado];
      g.set(chave, JSON.stringify({ ...base, [lado]: base[lado] - sobra + passo }));
      return placarAtual(g);
    },
    /** Partida nova (ou meta nova): outra época, base zero; as chaves das abas antigas saem. */
    zera(meta: number): EstadoMarcador {
      const epoca = novaEpoca();
      g.set(CHAVE_MARCADOR, JSON.stringify({ meta: normalizaMeta(meta), epoca, nos: 0, eles: 0 }));
      for (const k of g.keys()) if (k.startsWith(PREFIXO_ABA)) g.remove(k);
      return placarAtual(g);
    },
  };
}
// ── Conta ──
type W = Record<string, unknown>;
const w = () => window as unknown as W;

/** Tem conta nesta aba? Igual às outras telas: a conta local (window.localUser) ou a sessão AUTH.user. */
export function temConta(): boolean {
  const auth = w().AUTH as { user?: unknown } | undefined;
  return !!(w().localUser || auth?.user);
}

function guardaPendente(sim: boolean) {
  try {
    if (sim) sessionStorage.setItem(CHAVE_PENDENTE, "1");
    else sessionStorage.removeItem(CHAVE_PENDENTE);
  } catch { /* sem sessionStorage: o pedido vale só nesta página */ }
}
function temPendente(): boolean {
  try { return sessionStorage.getItem(CHAVE_PENDENTE) === "1"; } catch { return false; }
}

/** Sem conta: o pedido de entrada do marcador, com o destino guardado para depois do login, do cadastro ou do Google. */
function pedeConta(): void {
  w()._pendingGameChar = "marcador";
  guardaPendente(true);
  if (typeof w().openModal === "function") (w().openModal as (id: string) => void)("m-auth");
  else document.getElementById("m-auth")?.classList.remove("hidden");
  if (typeof w().laShowScreen === "function") (w().laShowScreen as (id: string) => void)("la-login");
  const info = document.getElementById("la-login-info");
  if (info) {
    info.textContent = "Faça login ou crie sua conta para usar o marcador de pontos!";
    info.classList.remove("hidden");
  }
}

/** O marcador é só para quem tem conta: sem conta, abre o pedido de entrada e, depois de entrar, volta aqui. */
export function abreMarcador(): void {
  if (!temConta()) { pedeConta(); return; }
  if (w()._pendingGameChar === "marcador") w()._pendingGameChar = null;
  guardaPendente(false);
  if (typeof w().show === "function") (w().show as (id: string) => void)("marcador-scr");
  document.getElementById("marcador-titulo")?.focus();
}

export interface OpcoesMarcador { guarda?: Guarda; idAba?: string; intervaloConta?: number; esperaGoogle?: number; }

export function installMarcador(root: HTMLElement, opcoes: OpcoesMarcador = {}): () => void {
  const el = root.querySelector<HTMLElement>("#marcador-scr");
  if (!el) return () => undefined;
  w().openMarcador = abreMarcador;
  const g = opcoes.guarda ?? criaGuarda();
  const aba = criaAba(g, opcoes.idAba);
  const por = <T extends HTMLElement>(sel: string) => el.querySelector<T>(sel);
  let estado: EstadoMarcador = placarAtual(g);
  const aberto = () => el.classList.contains("on");

  function pinta() {
    const v = vencedor(estado), empate = empateNaMeta(estado);
    for (const lado of ["nos", "eles"] as const) {
      const n = por<HTMLElement>(`[data-pts="${lado}"]`);
      if (n) n.textContent = String(estado[lado]);
      const p = por<HTMLElement>(`[data-palitos="${lado}"]`);
      if (p) p.textContent = palitos(estado[lado]);
      por<HTMLButtonElement>(`[data-mc="${lado}:-1"]`)?.toggleAttribute("disabled", estado[lado] === 0);
      por<HTMLButtonElement>(`[data-mc="${lado}:1"]`)?.toggleAttribute("disabled", estado[lado] >= estado.meta || v !== null || empate);
    }
    const sel = por<HTMLSelectElement>("[data-mc-meta]");
    if (sel) sel.value = String(estado.meta);
    const frase = v
      ? `${v === "nos" ? "Nós ganhamos" : "Eles ganharam"}! Toque em “Nova partida” pra recomeçar.`
      : empate ? "Os dois lados chegaram na meta ao mesmo tempo: corrija com o −." : "";
    // Aviso visual (some quando vazio) e região de anúncio separada, sempre presente e nunca oculta (P3-061-03).
    const aviso = por<HTMLElement>("[data-mc-aviso]");
    if (aviso && aviso.textContent !== frase) aviso.textContent = frase;
    const anuncio = por<HTMLElement>("[data-mc-anuncio]");
    if (anuncio && anuncio.textContent !== frase) anuncio.textContent = frase;
    el!.dataset.vencedor = v ?? "";
  }
  const relê = () => { estado = placarAtual(g); pinta(); };
  const emAndamento = () => (estado.nos > 0 || estado.eles > 0) && !vencedor(estado);

  /** Sessão caiu (saída nesta aba ou em outra): sai do marcador e pede a conta de novo; o placar fica guardado. */
  function semConta(): boolean {
    if (temConta()) return false;
    if (aberto() && typeof w().show === "function") (w().show as (id: string) => void)("home");
    pedeConta();
    return true;
  }

  function onClick(ev: Event) {
    const alvo = (ev.target as HTMLElement).closest<HTMLElement>("[data-mc],[data-mc-novo]");
    if (!alvo || !el!.contains(alvo)) return;
    if (semConta()) return;
    relêSilencioso();
    if (alvo.dataset.mcNovo !== undefined) {
      if (emAndamento() && !window.confirm("Zerar o placar e começar outra partida?")) return;
      if (semConta()) return;
      estado = aba.zera(estado.meta);
    } else {
      const [lado, delta] = (alvo.dataset.mc ?? "").split(":");
      if (lado !== "nos" && lado !== "eles") return;
      estado = aba.pontua(lado, Number(delta));
    }
    pinta();
  }
  function onMeta(ev: Event) {
    const t = ev.target as HTMLSelectElement;
    if (!t.matches("[data-mc-meta]")) return;
    if (semConta()) { t.value = String(estado.meta); return; }
    relêSilencioso();
    // Trocar a meta zera o placar: com partida em andamento pede confirmação; se cancelar, nada muda (nem o armazenamento).
    if (emAndamento() && !window.confirm("Trocar a meta zera o placar. Continuar?")) {
      t.value = String(estado.meta);
      return;
    }
    if (semConta()) { t.value = String(estado.meta); return; }
    estado = aba.zera(Number(t.value));
    pinta();
  }
  function relêSilencioso() { estado = placarAtual(g); }

  // Outra aba mexeu: relê tudo (o valor do evento não é usado, então um evento atrasado não desfaz nada).
  // A conta saiu em outra aba: o runtime atualiza a conta desta aba no mesmo evento; confere logo depois.
  function onStorage(ev: StorageEvent) {
    if (ev.key === null || ev.key === CHAVE_MARCADOR || ev.key.startsWith(PREFIXO_ABA)) relê();
    if (ev.key === null || ev.key === "truco_local_user") setTimeout(() => { if (aberto()) semConta(); }, 0);
  }
  // Saída nesta mesma aba (sessão expirada pelo servidor, botão Sair) não gera evento: confere de tempos em tempos,
  // só enquanto o marcador está na tela.
  const vigia = window.setInterval(() => { if (aberto()) semConta(); }, opcoes.intervaloConta ?? 1000);

  // Pedido de entrada fechado sem entrar: o destino "marcador" é esquecido (um login depois, por outro motivo, não cai
  // aqui). O login e o cadastro bem-sucedidos limpam o destino ANTES de fechar o modal, então não passam por aqui.
  const modal = document.getElementById("m-auth");
  const obs = modal ? new MutationObserver(() => {
    if (!modal.classList.contains("hidden")) return;
    if (w()._pendingGameChar === "marcador") w()._pendingGameChar = null;
    if (!temConta()) guardaPendente(false);
  }) : null;
  obs?.observe(modal!, { attributes: true, attributeFilter: ["class"] });

  // Volta do login com Google (a página recarrega inteira): se o pedido do marcador ficou guardado nesta aba, espera a
  // conferência da sessão do runtime e abre o marcador. Sem conta até o limite, o pedido é esquecido.
  let esperaGoogle = 0;
  if (temPendente()) {
    const limite = Date.now() + (opcoes.esperaGoogle ?? 15000);
    esperaGoogle = window.setInterval(() => {
      if (temConta() && typeof w().show === "function") {
        window.clearInterval(esperaGoogle);
        abreMarcador();
      } else if (Date.now() > limite) {
        window.clearInterval(esperaGoogle);
        guardaPendente(false);
      }
    }, 200);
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
    window.clearInterval(vigia);
    window.clearInterval(esperaGoogle);
    obs?.disconnect();
  };
}
