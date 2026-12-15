import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PILAS_SHOP_PRICES } from "../shared/shopCatalog";
import type { TrpcContext } from "./_core/context";

const purchaseShopItem = vi.fn(async (_userId: number, _category: string, _itemId: string, price: number) => 100 - price);
vi.mock("./db", async importOriginal => ({ ...(await importOriginal<typeof import("./db")>()), purchaseShopItem }));

const { appRouter } = await import("./routers");

type ClientItem = { id: string; pricePilas?: number; premium?: boolean };

/** Lê o SHOP_ITEMS do cliente como ele é publicado, sem depender de texto solto. */
function clientShopItems(): Record<"skins" | "themes" | "avatars", ClientItem[]> {
  const runtime = readFileSync(resolve(process.cwd(), "client/public/game-runtime.js"), "utf8");
  const start = runtime.indexOf("const SHOP_ITEMS = {");
  const end = runtime.indexOf("\n};", start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const literal = runtime.slice(start + "const SHOP_ITEMS = ".length, end + 2);
  // O literal vem do próprio repositório; roda num contexto vazio, sem acesso ao processo.
  return runInNewContext(`(${literal})`, Object.create(null), { timeout: 1000 });
}

function premiumPrices(items: ClientItem[]) {
  return Object.fromEntries(items.filter(item => item.premium || item.pricePilas !== undefined).map(item => [item.id, item.pricePilas]));
}

function caller() {
  return appRouter.createCaller({
    user: { id: 7, openId: "test-user-7", email: "t@example.com", name: "T", loginMethod: "local", role: "user", createdAt: new Date(), updatedAt: new Date(), lastSignedIn: new Date() } as NonNullable<TrpcContext["user"]>,
    req: { protocol: "https", headers: {} } as TrpcContext["req"],
    res: { clearCookie: () => {} } as unknown as TrpcContext["res"],
  });
}

describe("catálogo de Pilas", () => {
  beforeEach(() => purchaseShopItem.mockClear());

  for (const category of ["skins", "themes", "avatars"] as const) {
    it(`cliente e servidor têm os mesmos itens premium e preços em ${category}`, () => {
      const client = premiumPrices(clientShopItems()[category]);
      // Cada item premium do cliente tem preço no servidor, e o mesmo preço.
      expect(client).toEqual(PILAS_SHOP_PRICES[category]);
      // E nenhum item do servidor falta no cliente.
      for (const id of Object.keys(PILAS_SHOP_PRICES[category])) expect(client).toHaveProperty(id);
    });
  }

  it("todo item premium do cliente está marcado como premium e tem preço inteiro positivo", () => {
    for (const items of Object.values(clientShopItems())) {
      for (const item of items.filter(entry => entry.premium || entry.pricePilas !== undefined)) {
        expect(item.premium).toBe(true);
        expect(Number.isInteger(item.pricePilas) && item.pricePilas! > 0).toBe(true);
      }
    }
  });

  for (const tampered of [0, 1, -15, 999, 14.5]) {
    it(`cobra o preço do servidor mesmo com preço adulterado (${tampered})`, async () => {
      await caller().pilas.buyShopItem({ category: "skins", itemId: "farroupilha", pricePilas: tampered });
      expect(purchaseShopItem).toHaveBeenCalledWith(7, "skins", "farroupilha", 15, undefined);
    });
  }

  it("cobra o preço do servidor quando o navegador não manda preço", async () => {
    await caller().pilas.buyShopItem({ category: "skins", itemId: "gaucho_real" });
    expect(purchaseShopItem).toHaveBeenCalledWith(7, "skins", "gaucho_real", 25, undefined);
  });

  it("recusa item gratuito, de moedas ou inexistente sem tocar no saldo", async () => {
    for (const [category, itemId] of [["skins", "classic"], ["skins", "vintage"], ["themes", "dark"], ["avatars", "caudilho"], ["skins", "__proto__"], ["skins", "inexistente"]] as const) {
      await expect(caller().pilas.buyShopItem({ category, itemId, pricePilas: 1 })).rejects.toThrow("Item indisponível");
    }
    expect(purchaseShopItem).not.toHaveBeenCalled();
  });
});
