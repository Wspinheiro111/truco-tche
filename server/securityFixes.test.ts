import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { PILAS_SHOP_PRICES, pilasPriceFor } from "../shared/shopCatalog";
import { appRouter } from "./routers";
import { guardSocketHandlers } from "./socketServer";
import type { TrpcContext } from "./_core/context";

const runtime = readFileSync(resolve(process.cwd(), "client/public/game-runtime.js"), "utf8");

function authContext(): TrpcContext {
  return {
    user: { id: 1, openId: "test-user-1", email: "t@example.com", name: "T", loginMethod: "local", role: "user", createdAt: new Date(), updatedAt: new Date(), lastSignedIn: new Date() } as NonNullable<TrpcContext["user"]>,
    req: { protocol: "https", headers: {} } as TrpcContext["req"],
    res: { clearCookie: () => {} } as unknown as TrpcContext["res"],
  };
}

describe("preço da loja", () => {
  it("usa o preço do servidor para cada item premium do cliente", () => {
    for (const [id, price] of Object.entries(PILAS_SHOP_PRICES.skins)) {
      expect(runtime).toMatch(new RegExp(`id: '${id}',[^\\n]*pricePilas: ${price},`));
    }
    expect(pilasPriceFor("skins", "farroupilha")).toBe(15);
    expect(pilasPriceFor("skins", "constructor")).toBeNull();
  });

  it("recusa item que não está à venda, mesmo com preço enviado pelo navegador", async () => {
    const caller = appRouter.createCaller(authContext());
    await expect(caller.pilas.buyShopItem({ category: "skins", itemId: "classic", pricePilas: 1 })).rejects.toThrow("Item indisponível");
  });
});

describe("eventos de socket", () => {
  it("responde com erro em vez de lançar quando o evento chega sem dados", async () => {
    const handlers = new Map<string, (...args: any[]) => unknown>();
    const socket = { on: (event: string, handler: (...args: any[]) => unknown) => { handlers.set(event, handler); return socket; }, emit: vi.fn() };
    guardSocketHandlers(socket as any);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    (socket as any).on("sync", (data: { code: string }, cb: (v: unknown) => void) => { cb(data.code.toUpperCase()); });
    (socket as any).on("async", async (data: { code: string }) => data.code.toUpperCase());
    const cb = vi.fn();
    expect(() => handlers.get("sync")!(undefined, cb)).not.toThrow();
    expect(cb).toHaveBeenCalledWith({ error: "Não foi possível concluir. Tente de novo.", code: "internal_error" });
    await handlers.get("async")!(undefined);
    await new Promise(r => setTimeout(r, 0));
    expect(error).toHaveBeenCalled();
    expect(socket.emit).toHaveBeenCalledWith("request_error", { event: "async", code: "internal_error", message: "Não foi possível concluir. Tente de novo." });
    error.mockRestore();
  });
});

describe("nomes exibidos para outros jogadores", () => {
  it("recusa marcação no nome do cadastro", async () => {
    const caller = appRouter.createCaller({ user: null, req: { protocol: "https", headers: {} } as TrpcContext["req"], res: { clearCookie: () => {}, cookie: () => {} } as unknown as TrpcContext["res"] });
    await expect(caller.localAuth.register({ name: "<img src=x onerror=alert(1)>", email: "xss@test.local", password: "senha-forte-123" })).rejects.toThrow("pontuação simples");
  });

  it("escapa nomes de outros jogadores nas telas do jogo", () => {
    for (const snippet of [
      "${escapeRoomText(r.name || 'Anônimo')}",
      "${escapeRoomText(data.opponentName)}",
      // Partidas ao vivo (PR #63): um nome de cada lado da mesa, os dois escapados.
      "aria-label=\"Assistir ${escapeRoomText(r.hostName)} contra ${escapeRoomText(r.guestName)}\"",
      "<div style=\"${nm}\">${escapeRoomText(r.hostName)}</div>",
      "<div style=\"${nm}\">${escapeRoomText(r.guestName)}</div>",
      "${escapeRoomText(match.p1Name)}",
      "${escapeRoomText(t.name)}",
      "${escapeRoomText(u.name || 'Sem nome')}",
      "onclick=\"promptDeleteUser(${Number(u.id)}, this.dataset.name, this.dataset.email)\"",
      "<span style=\"font-weight:700\">${escapeRoomText(msg)}</span>",
    ]) expect(runtime).toContain(snippet);
  });
});
