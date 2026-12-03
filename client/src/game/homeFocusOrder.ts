// Ordem do Tab da Home nos navegadores que ainda não entendem `reading-flow`.
//
// Dois blocos aparecem em lugares diferentes conforme a largura da tela, mas o
// HTML só tem um lugar para cada um. Onde o CSS `reading-flow` existe (veja
// home.css), o Tab e o leitor de tela já seguem o que se vê. Onde não existe,
// eles seguem a ordem do HTML. Aqui o MESMO nó muda de lugar no HTML conforme a
// largura da tela, para as duas ordens coincidirem:
//
//   1. A barra de atalhos (.hm-nav)
//      computador (>= 1024px): logo, atalhos, Pilas e moedas, saudação, corpo
//      celular    (<  1024px): logo, Pilas e moedas, saudação, corpo, atalhos
//      Limite conhecido: só em tela larga de verdade (>= 100em, 1600px com a letra padrão) o CSS desenha a
//      saudação entre o logo e os atalhos. Ela é só texto, não recebe foco, então o Tab não muda; sem
//      reading-flow, um leitor de tela ainda a lê depois dos atalhos e das moedas.
//
//   2. "Mais do Pago" (.hm-col-d), dentro do corpo
//      computador (>= 1024px): fica na coluna da esquerda, embaixo do perfil
//                              (.hm-col-a), antes das mesas e do torneio
//      celular    (<  1024px): fica no fim, depois do torneio
//
// Não cria cópia de botão, id, manipulador nem tabindex: só reposiciona o nó.
// Onde `reading-flow` funciona, não faz nada. Nunca lança erro; se algo faltar
// na Home, a ordem do HTML continua valendo.

/** Mesma largura em que home.css passa para o desenho de computador. */
export const DESKTOP_QUERY = "(min-width: 1024px)";

/** Só o que este módulo usa de uma lista de media query. */
export interface MediaListLike {
  matches: boolean;
  addEventListener?: (type: "change", listener: () => void) => void;
  removeEventListener?: (type: "change", listener: () => void) => void;
  addListener?: (listener: () => void) => void;
  removeListener?: (listener: () => void) => void;
}

export interface FocusOrderEnv {
  /** O navegador entende `reading-flow`? Padrão: pergunta a `CSS.supports`. */
  supportsReadingFlow?: () => boolean;
  /** Padrão: `window.matchMedia`. */
  matchMedia?: (query: string) => MediaListLike | null | undefined;
}

const noop = (): void => {};

export function detectReadingFlow(): boolean {
  try {
    return typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("reading-flow", "grid-rows");
  } catch {
    return false;
  }
}

/** Onde a barra de atalhos fica no HTML para uma tela de computador ou de celular. */
export function navPlacement(desktop: boolean): "before-pills" | "after-body" {
  return desktop ? "before-pills" : "after-body";
}

/** Onde o "Mais do Pago" fica no HTML para uma tela de computador ou de celular. */
export function tilesPlacement(desktop: boolean): "after-profile" | "last" {
  return desktop ? "after-profile" : "last";
}

/** Move `node` e, se o foco estava dentro dele, devolve o foco (mudar de lugar o tira). */
function moveKeepingFocus(node: HTMLElement, move: () => void): void {
  const active = typeof document === "undefined" ? null : (document.activeElement as HTMLElement | null);
  const hadFocus = !!active && node.contains(active);
  move();
  if (hadFocus) active?.focus?.({ preventScroll: true });
}

/**
 * Liga o módulo à Home já montada. Devolve a função que desliga e devolve os
 * blocos ao lugar de origem no HTML.
 */
export function installHomeFocusOrder(root: ParentNode | null | undefined, env: FocusOrderEnv = {}): () => void {
  try {
    if (!root) return noop;
    if ((env.supportsReadingFlow ?? detectReadingFlow)()) return noop;
    const matchMedia = env.matchMedia ?? (typeof window === "undefined" ? undefined : window.matchMedia?.bind(window));
    const media = matchMedia?.(DESKTOP_QUERY);
    if (!media) return noop;

    const nav = root.querySelector<HTMLElement>("#home .hm-app > .hm-nav");
    const app = nav?.parentElement;
    const pills = root.querySelector<HTMLElement>("#home .hm-app > .hm-pills");
    if (!nav || !app || !pills || pills.parentElement !== app) return noop;

    // O "Mais do Pago" é opcional: sem ele, só a barra de atalhos muda de lugar.
    const profile = root.querySelector<HTMLElement>("#home .hm-body > .hm-col-a");
    const tiles = root.querySelector<HTMLElement>("#home .hm-body > .hm-col-d");
    const body = tiles?.parentElement;
    const tilesMovable = !!profile && !!tiles && !!body && profile.parentElement === body;

    const placeNav = (desktop: boolean): void => {
      const toTop = navPlacement(desktop) === "before-pills";
      const inPlace = toTop ? nav.nextElementSibling === pills : nav.nextElementSibling === null;
      if (inPlace) return;
      moveKeepingFocus(nav, () => (toTop ? app.insertBefore(nav, pills) : app.appendChild(nav)));
    };

    const placeTiles = (desktop: boolean): void => {
      if (!tilesMovable || !profile || !tiles || !body) return;
      const besideProfile = tilesPlacement(desktop) === "after-profile";
      const inPlace = besideProfile ? profile.nextElementSibling === tiles : tiles.nextElementSibling === null;
      if (inPlace) return;
      moveKeepingFocus(tiles, () => {
        if (besideProfile) body.insertBefore(tiles, profile.nextElementSibling);
        else body.appendChild(tiles);
      });
    };

    const place = (desktop: boolean): void => {
      // Um bloco com problema não impede o outro.
      for (const step of [placeNav, placeTiles]) {
        try {
          step(desktop);
        } catch (error) {
          console.warn("[Início]", error);
        }
      }
    };
    const onChange = (): void => place(media.matches);

    place(media.matches);
    if (media.addEventListener) media.addEventListener("change", onChange);
    else media.addListener?.(onChange);

    return () => {
      if (media.removeEventListener) media.removeEventListener("change", onChange);
      else media.removeListener?.(onChange);
      // Ordem do HTML de origem: barra no lugar do computador, "Mais do Pago" no fim.
      try {
        placeNav(true);
      } catch (error) {
        console.warn("[Início]", error);
      }
      try {
        placeTiles(false);
      } catch (error) {
        console.warn("[Início]", error);
      }
    };
  } catch (error) {
    console.warn("[Início]", error);
    return noop;
  }
}
