// Marcador de pontos para quem joga com baralho de verdade (mesa física).
// Não fala com o servidor e não mexe no placar do jogo: só conta pontos de "Nós" e "Eles" no aparelho e avisa quando
// alguém chega na meta. Só quem tem conta usa (regra do Will); a trava é no cliente, como as outras telas.
//
// Como o placar fica guardado (rodada 4, P2-061-05 e P2-061-06: nenhuma operação de uma aba pode apagar a de outra):
// - um registro só, { meta, epoca, nos, eles }; a "época" identifica a partida (muda na Nova partida e na troca de meta);
// - toda mudança (ponto, Nova partida, troca de meta) é ler → calcular → gravar dentro de UMA transação readwrite do
//   IndexedDB (banco BANCO_MARCADOR). O navegador executa em série as transações readwrite de todas as abas sobre o mesmo
//   registro e cada uma lê o que a anterior gravou: é a garantia de atomicidade, dada pelo próprio navegador.
//   Avaliamos a Web Locks API (pedido do GPT) com o placar no localStorage: medido no navegador, Firefox e WebKit ainda
//   perdiam ponto, porque o localStorage de uma aba pode demorar a enxergar o que outra gravou, mesmo depois de a trava
//   passar. Por isso a trava não guarda o placar; a transação do IndexedDB guarda;
// - cada operação leva a época que a pessoa estava vendo: se a partida mudou antes de ela rodar (Nova partida em outra
//   aba), o toque é descartado e a tela mostra a partida nova. Dois "Nova partida" juntos viram um só;
// - as outras abas ficam sabendo por BroadcastChannel (CANAL_MARCADOR), e só releem: a mensagem nunca traz valor, então
//   uma mensagem atrasada não volta o placar atrás;
// - compatibilidade: sem IndexedDB (ou se ele falhar), o placar fica no localStorage (chave CHAVE_MARCADOR, que também é
//   lida uma vez para trazer o placar das versões anteriores), sem garantia entre abas; sem localStorage, só na memória
//   desta aba. A memória sempre guarda o último placar lido ou gravado, para continuar dele se o armazenamento cair no
//   meio da partida (P3-061-07).
export type Lado = "nos" | "eles";
export interface EstadoMarcador { nos: number; eles: number; meta: number; }

export const METAS = [12, 18, 24, 30] as const;
export const META_PADRAO = 18;
export const CHAVE_MARCADOR = "truco_marcador_v1";
export const BANCO_MARCADOR = "truco_marcador";
const LOJA = "placar";
export const CANAL_MARCADOR = "truco_marcador";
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

// ── Armazenamento ──
export type Placar = EstadoMarcador & { epoca: string };
export const novaEpoca = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

/** Um placar guardado (texto ou objeto) passando pela política do leEstado; sem época, vale a época "v1". */
export function lePlacar(bruto: unknown): Placar {
  const texto = typeof bruto === "string" || bruto === null || bruto === undefined ? (bruto ?? null) : JSON.stringify(bruto);
  let o: { epoca?: unknown } | null = null;
  try { o = JSON.parse(texto ?? "null"); } catch { o = null; }
  const epoca = o && typeof o.epoca === "string" && o.epoca ? o.epoca : "v1";
  return { ...leEstado(texto), epoca };
}
const registro = (p: Placar) => ({ meta: p.meta, epoca: p.epoca, nos: p.nos, eles: p.eles });

export type Operacao =
  | { tipo: "ponto"; lado: Lado; delta: number; epoca?: string }
  | { tipo: "zera"; meta: number; epoca?: string; nova?: string };

/**
 * O cálculo de uma operação sobre o placar lido NA MESMA transação. `epoca` é a partida que a pessoa via: se já é outra,
 * nada muda (sem `epoca`, vale a de agora). Devolve null quando não há o que gravar.
 */
export function aplica(atual: Placar, op: Operacao): Placar | null {
  if (op.epoca !== undefined && op.epoca !== atual.epoca) return null;
  if (op.tipo === "zera") return { ...placarInicial(op.meta), epoca: op.nova ?? novaEpoca() };
  if (op.delta > 0 && vencedor(atual)) return null;
  const novo = { ...ajusta(atual, op.lado, op.delta), epoca: atual.epoca };
  return novo[op.lado] === atual[op.lado] ? null : novo;
}

/** Onde o placar mora. Síncrono (localStorage/memória) ou assíncrono (IndexedDB): quem usa aceita os dois. */
export interface Banco {
  le(): Placar | Promise<Placar>;
  /** Lê, calcula e grava como uma coisa só; devolve o placar que ficou. */
  muda(f: (atual: Placar) => Placar | null): Placar | Promise<Placar>;
  /** Outra aba mudou o placar: chama f (só para reler). Devolve o desligar. */
  ouve(f: () => void): () => void;
  emMemoria(): boolean;
}

function legado(): string | null {
  try { return localStorage.getItem(CHAVE_MARCADOR); } catch { return null; }
}

/**
 * localStorage (sem IndexedDB). Ler e gravar acontecem no mesmo trecho síncrono, mas entre abas não há garantia.
 * Tudo o que é lido ou gravado com sucesso fica também na memória: se o localStorage falhar depois, segue dali.
 */
export function criaBancoLocal(): Banco {
  let ultimo: Placar | null = null;
  let memoria = false;
  const le = (): Placar => {
    if (!memoria) {
      try { ultimo = lePlacar(localStorage.getItem(CHAVE_MARCADOR)); return ultimo; } catch { memoria = true; }
    }
    return ultimo ?? lePlacar(null);
  };
  return {
    le,
    muda(f) {
      const atual = le();
      const novo = f(atual);
      if (!novo) return atual;
      ultimo = novo;
      if (!memoria) {
        try { localStorage.setItem(CHAVE_MARCADOR, JSON.stringify(registro(novo))); } catch { memoria = true; }
      }
      return novo;
    },
    ouve(f) {
      const h = (ev: StorageEvent) => { if (!memoria && (ev.key === null || ev.key === CHAVE_MARCADOR)) f(); };
      window.addEventListener("storage", h);
      return () => window.removeEventListener("storage", h);
    },
    emMemoria: () => memoria,
  };
}

/**
 * IndexedDB: cada mudança numa transação readwrite (o navegador põe em fila as de todas as abas).
 * - Se o IndexedDB NÃO ABRIR (nunca funcionou nesta página: modo privado antigo, bloqueado, erro de abertura), o placar
 *   passa para o localStorage de verdade (criaBancoLocal), que guarda entre recarregamentos; se o localStorage também
 *   falhar, aí sim a memória (P3-061-09).
 * - Se ele FALHAR DEPOIS de ter funcionado, o placar continua na memória desta aba a partir do último que ela conhecia
 *   (P3-061-07): o localStorage pode estar velho em relação ao IndexedDB, e gravar nele faria outra aba voltar atrás.
 */
export function criaBancoIDB(fabrica: IDBFactory = indexedDB): Banco {
  let ultimo: Placar | null = null;
  let memoria = false;
  let abrindo: Promise<IDBDatabase> | null = null;
  let abriu = false;
  let reserva: Banco | null = null;
  const ouvintes = new Set<() => void>();
  const canal = typeof BroadcastChannel === "function" ? new BroadcastChannel(CANAL_MARCADOR) : null;
  const abre = () => abrindo ??= new Promise<IDBDatabase>((ok, erro) => {
    const r = fabrica.open(BANCO_MARCADOR, 1);
    r.onupgradeneeded = () => { r.result.createObjectStore(LOJA); };
    r.onsuccess = () => {
      const d = r.result;
      d.onversionchange = () => { d.close(); abrindo = null; };
      abriu = true;
      ok(d);
    };
    r.onerror = () => erro(r.error);
    r.onblocked = () => erro(new Error("IndexedDB bloqueado"));
  });
  const naMemoria = (f: (atual: Placar) => Placar | null): Placar => {
    const atual = ultimo ?? lePlacar(legado());
    ultimo = f(atual) ?? atual;
    return ultimo;
  };
  /** Abertura falhou: daqui em diante tudo vai para o localStorage (com os ouvintes de outras abas passados para ele). */
  function usaReserva(): Banco {
    if (!reserva) {
      reserva = criaBancoLocal();
      canal?.close();
      ouvintes.forEach(f => reserva!.ouve(f));
    }
    return reserva;
  }
  function transacao(modo: IDBTransactionMode, f: (atual: Placar) => Placar | null): Promise<Placar> {
    if (reserva) return Promise.resolve(modo === "readonly" ? reserva.le() : reserva.muda(f));
    if (memoria) return Promise.resolve(naMemoria(f));
    return abre().then(d => new Promise<Placar>((ok, erro) => {
      const tx = d.transaction(LOJA, modo);
      const loja = tx.objectStore(LOJA);
      let fica: Placar | null = null, gravou = false;
      const pedido = loja.get(CHAVE_MARCADOR);
      pedido.onsuccess = () => {
        // Registro ainda não existe: começa do placar das versões anteriores (localStorage), se houver.
        const atual = pedido.result === undefined ? lePlacar(legado()) : lePlacar(pedido.result);
        const novo = f(atual);
        fica = novo ?? atual;
        if (novo && modo === "readwrite") { loja.put(registro(novo), CHAVE_MARCADOR); gravou = true; }
      };
      tx.oncomplete = () => {
        ultimo = fica;
        if (gravou) canal?.postMessage("mudou");
        ok(fica!);
      };
      tx.onerror = tx.onabort = () => erro(tx.error ?? new Error("transação abortada"));
    })).catch(() => {
      if (!abriu) { const b = usaReserva(); return modo === "readonly" ? b.le() : b.muda(f); }
      memoria = true; canal?.close();
      return naMemoria(f);
    });
  }
  return {
    le: () => transacao("readonly", () => null),
    muda: f => transacao("readwrite", f),
    ouve(f) {
      if (reserva) return reserva.ouve(f);
      ouvintes.add(f);
      const h = () => { if (!memoria && !reserva) f(); };
      canal?.addEventListener("message", h);
      return () => { ouvintes.delete(f); canal?.removeEventListener("message", h); };
    },
    emMemoria: () => (reserva ? reserva.emMemoria() : memoria),
  };
}

/** O banco deste navegador: IndexedDB quando existe; senão localStorage (e memória). */
export function criaBanco(): Banco {
  return typeof indexedDB !== "undefined" && indexedDB ? criaBancoIDB(indexedDB) : criaBancoLocal();
}

/** As operações desta aba sobre um banco. */
export function criaAba(banco: Banco) {
  const executa = (op: Operacao) => banco.muda(atual => aplica(atual, op));
  return {
    executa,
    pontua: (lado: Lado, delta: number, epoca?: string) => executa({ tipo: "ponto", lado, delta, epoca }),
    zera: (meta: number, epoca?: string) => executa({ tipo: "zera", meta, epoca }),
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

export interface OpcoesMarcador { banco?: Banco; intervaloConta?: number; esperaGoogle?: number; }

export function installMarcador(root: HTMLElement, opcoes: OpcoesMarcador = {}): () => void {
  const el = root.querySelector<HTMLElement>("#marcador-scr");
  if (!el) return () => undefined;
  w().openMarcador = abreMarcador;
  const banco = opcoes.banco ?? criaBanco();
  const aba = criaAba(banco);
  const por = <T extends HTMLElement>(sel: string) => el.querySelector<T>(sel);
  // Até a primeira leitura chegar (IndexedDB é assíncrono), a tela mostra 0×0 e o toque vale na partida que estiver lá.
  let estado: Placar = { ...placarInicial(), epoca: "" };
  let carregado = false;
  let lendo = 0;
  // Nova partida e troca de meta apagam o placar: só valem sobre um placar que a pessoa está VENDO de verdade. Enquanto a
  // primeira leitura não chegou, uma releitura está a caminho ou um toque desta aba está na fila, elas ficam travadas
  // (P2-061-07): a confirmação nunca é pedida sobre um 0×0 provisório nem sobre um número que ainda vai mudar.
  const ocupado = () => !carregado || naFila > 0 || lendo > 0;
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
    if (sel) { sel.value = String(estado.meta); sel.toggleAttribute("disabled", ocupado()); }
    por<HTMLButtonElement>("[data-mc-novo]")?.toggleAttribute("disabled", ocupado());
    el!.setAttribute("aria-busy", String(ocupado()));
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
  /** Lê o banco e pinta (na hora ou quando a leitura chegar). */
  function relê() {
    const r = banco.le();
    const fim = (p: Placar) => { if (naFila === 0) { estado = p; carregado = true; } pinta(); };
    if (r instanceof Promise) {
      lendo++; pinta();
      r.then(p => { lendo--; fim(p); }, () => { lendo--; pinta(); });
    } else fim(r);
  }
  const emAndamento = () => (estado.nos > 0 || estado.eles > 0) && !vencedor(estado);

  /** Sessão caiu (saída nesta aba ou em outra): sai do marcador e pede a conta de novo; o placar fica guardado. */
  function semConta(): boolean {
    if (temConta()) return false;
    if (aberto() && typeof w().show === "function") (w().show as (id: string) => void)("home");
    pedeConta();
    return true;
  }

  // A partida em que o próximo toque desta aba vale. Com operações desta aba ainda na fila, é a que elas vão deixar:
  // a Nova partida já nasce com a época escolhida aqui, então um toque logo depois dela (antes de a fila andar) vale
  // na partida nova; se aquela Nova partida for descartada (outra aba zerou antes), o toque seguinte também é.
  let naFila = 0;
  let epocaSeguinte: string | undefined;
  /** Manda a operação (com a partida que está na tela) e pinta o resultado quando ela terminar, na hora ou na fila. */
  function faz(op: Operacao) {
    const epoca = naFila > 0 ? epocaSeguinte : carregado ? estado.epoca : undefined;
    const envio: Operacao = op.tipo === "zera" ? { ...op, epoca, nova: novaEpoca() } : { ...op, epoca };
    epocaSeguinte = envio.tipo === "zera" ? envio.nova : epoca;
    naFila++;
    const r = aba.executa(envio);
    if (r instanceof Promise) pinta();
    const fim = (p: Placar) => { naFila--; estado = p; carregado = true; pinta(); };
    if (r instanceof Promise) r.then(fim, () => { naFila--; relê(); });
    else fim(r);
  }

  function onClick(ev: Event) {
    const alvo = (ev.target as HTMLElement).closest<HTMLElement>("[data-mc],[data-mc-novo]");
    if (!alvo || !el!.contains(alvo)) return;
    if (semConta()) return;
    relêSilencioso();
    if (alvo.dataset.mcNovo !== undefined) {
      if (ocupado()) return;
      if (emAndamento() && !window.confirm("Zerar o placar e começar outra partida?")) return;
      if (semConta()) return;
      faz({ tipo: "zera", meta: estado.meta });
    } else {
      const [lado, delta] = (alvo.dataset.mc ?? "").split(":");
      if (lado !== "nos" && lado !== "eles") return;
      faz({ tipo: "ponto", lado, delta: Number(delta) });
    }
  }
  function onMeta(ev: Event) {
    const t = ev.target as HTMLSelectElement;
    if (!t.matches("[data-mc-meta]")) return;
    if (semConta()) { t.value = String(estado.meta); return; }
    relêSilencioso();
    if (ocupado()) { t.value = String(estado.meta); return; }
    // Trocar a meta zera o placar: com partida em andamento pede confirmação; se cancelar, nada muda (nem o armazenamento).
    if (emAndamento() && !window.confirm("Trocar a meta zera o placar. Continuar?")) {
      t.value = String(estado.meta);
      return;
    }
    if (semConta()) { t.value = String(estado.meta); return; }
    faz({ tipo: "zera", meta: Number(t.value) });
  }
  /** Com banco síncrono, confere o armazenamento antes de decidir (o assíncrono já vem atualizado pelo aviso). */
  function relêSilencioso() {
    if (naFila > 0) return;
    const r = banco.le();
    if (!(r instanceof Promise)) { estado = r; carregado = true; }
  }

  // Outra aba mexeu: relê tudo (o valor do evento não é usado, então um evento atrasado não desfaz nada).
  // A conta saiu em outra aba: o runtime atualiza a conta desta aba no mesmo evento; confere logo depois.
  function onStorage(ev: StorageEvent) {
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
    if (!temConta()) { guardaPendente(false); paraEsperaGoogle(); }
  }) : null;
  obs?.observe(modal!, { attributes: true, attributeFilter: ["class"] });

  // Volta do login com Google (a página recarrega inteira): se o pedido do marcador ficou guardado nesta aba, espera a
  // conferência da sessão do runtime e abre o marcador. Sem conta até o limite, o pedido é esquecido.
  // O pedido fechado (ou apagado) durante a espera cancela a espera, e cada volta confere de novo se ele ainda vale
  // antes de abrir (P3-061-08): um login depois, por outro motivo, não cai no marcador.
  let esperaGoogle = 0;
  function paraEsperaGoogle() { window.clearInterval(esperaGoogle); esperaGoogle = 0; }
  if (temPendente()) {
    const limite = Date.now() + (opcoes.esperaGoogle ?? 15000);
    esperaGoogle = window.setInterval(() => {
      if (!temPendente()) paraEsperaGoogle();
      else if (temConta() && typeof w().show === "function") {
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
  const paraDeOuvir = banco.ouve(relê);
  pinta();
  relê();
  return () => {
    delete w().openMarcador;
    el.removeEventListener("click", onClick);
    el.removeEventListener("change", onMeta);
    window.removeEventListener("storage", onStorage);
    paraDeOuvir();
    window.clearInterval(vigia);
    window.clearInterval(esperaGoogle);
    obs?.disconnect();
  };
}
