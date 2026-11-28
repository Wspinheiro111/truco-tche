/**
 * Preços em Pilas dos itens da loja. O servidor cobra estes valores; o preço que o
 * navegador envia é ignorado. Mantenha igual aos itens premium de SHOP_ITEMS em
 * client/public/game-runtime.js.
 */
export const PILAS_SHOP_PRICES: Record<"skins" | "themes" | "avatars", Record<string, number>> = {
  skins: { farroupilha: 15, chimarrao: 10, gaucho_real: 25 },
  themes: {},
  avatars: {},
};

export function pilasPriceFor(category: keyof typeof PILAS_SHOP_PRICES, itemId: string): number | null {
  return Object.prototype.hasOwnProperty.call(PILAS_SHOP_PRICES[category], itemId) ? PILAS_SHOP_PRICES[category][itemId] : null;
}
