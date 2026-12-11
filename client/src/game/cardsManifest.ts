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
