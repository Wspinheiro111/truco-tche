export type CardSuit = "Ouros" | "Bastos" | "Espadas" | "Copas";

// Baralho gaúcho do Truco Meu Galo, servido de client/public/cartas.
// 10 = prenda, 11 = gaúcho a cavalo, 12 = patrão.
const CARD_PATHS: Record<CardSuit, Record<number, string>> = {
  "Ouros": {
    "1": "/cartas/ouros-1.jpg",
    "2": "/cartas/ouros-2.jpg",
    "3": "/cartas/ouros-3.jpg",
    "4": "/cartas/ouros-4.jpg",
    "5": "/cartas/ouros-5.jpg",
    "6": "/cartas/ouros-6.jpg",
    "7": "/cartas/ouros-7.jpg",
    "10": "/cartas/ouros-10.jpg",
    "11": "/cartas/ouros-11.jpg",
    "12": "/cartas/ouros-12.jpg"
  },
  "Bastos": {
    "1": "/cartas/bastos-1.jpg",
    "2": "/cartas/bastos-2.jpg",
    "3": "/cartas/bastos-3.jpg",
    "4": "/cartas/bastos-4.jpg",
    "5": "/cartas/bastos-5.jpg",
    "6": "/cartas/bastos-6.jpg",
    "7": "/cartas/bastos-7.jpg",
    "10": "/cartas/bastos-10.jpg",
    "11": "/cartas/bastos-11.jpg",
    "12": "/cartas/bastos-12.jpg"
  },
  "Espadas": {
    "1": "/cartas/espadas-1.jpg",
    "2": "/cartas/espadas-2.jpg",
    "3": "/cartas/espadas-3.jpg",
    "4": "/cartas/espadas-4.jpg",
    "5": "/cartas/espadas-5.jpg",
    "6": "/cartas/espadas-6.jpg",
    "7": "/cartas/espadas-7.jpg",
    "10": "/cartas/espadas-10.jpg",
    "11": "/cartas/espadas-11.jpg",
    "12": "/cartas/espadas-12.jpg"
  },
  "Copas": {
    "1": "/cartas/copas-1.jpg",
    "2": "/cartas/copas-2.jpg",
    "3": "/cartas/copas-3.jpg",
    "4": "/cartas/copas-4.jpg",
    "5": "/cartas/copas-5.jpg",
    "6": "/cartas/copas-6.jpg",
    "7": "/cartas/copas-7.jpg",
    "10": "/cartas/copas-10.jpg",
    "11": "/cartas/copas-11.jpg",
    "12": "/cartas/copas-12.jpg"
  }
};

export const CARD_URLS: Record<CardSuit, Record<number, string>> = Object.fromEntries(
  Object.entries(CARD_PATHS).map(([suit, ranks]) => [suit, Object.fromEntries(Object.entries(ranks).map(([rank, path]) => [Number(rank), typeof window === "undefined" ? path : new URL(path, window.location.origin).href]))])
) as Record<CardSuit, Record<number, string>>;

export default CARD_URLS;

// Baralho 2 (opcional, escolhido em Ajustes): só outra arte para as mesmas 40 cartas, servida de
// client/public/cartas2. O Baralho 1 (acima) segue intacto e continua escolhível em Ajustes; o padrão agora é o Baralho 2. Naipes, números e regras
// não mudam: a troca é só de imagem.
export type CardDeckId = "1" | "2";
export const DEFAULT_CARD_DECK: CardDeckId = "2";
export const CARD_DECK_IDS: CardDeckId[] = ["1", "2"];

const DECK2_RANKS = [1, 2, 3, 4, 5, 6, 7, 10, 11, 12];
const DECK2_SUITS: Array<[CardSuit, string]> = [["Ouros", "ouros"], ["Bastos", "bastos"], ["Espadas", "espadas"], ["Copas", "copas"]];

export const CARD_URLS_DECK2: Record<CardSuit, Record<number, string>> = Object.fromEntries(
  DECK2_SUITS.map(([suit, slug]) => [suit, Object.fromEntries(DECK2_RANKS.map((rank) => {
    const path = `/cartas2/${slug}-${rank}.jpg`;
    return [rank, typeof window === "undefined" ? path : new URL(path, window.location.origin).href];
  }))])
) as Record<CardSuit, Record<number, string>>;

export const CARD_DECKS: Record<CardDeckId, Record<CardSuit, Record<number, string>>> = {
  "1": CARD_URLS,
  "2": CARD_URLS_DECK2
};
