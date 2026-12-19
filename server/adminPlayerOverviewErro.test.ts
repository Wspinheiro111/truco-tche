import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TrpcContext } from "./_core/context";

const overview = vi.hoisted(() => ({ fn: vi.fn() }));
vi.mock("./playerOverview", async importOriginal => ({
  ...(await importOriginal<typeof import("./playerOverview")>()),
  getPlayerOverview: overview.fn,
}));

import { appRouter } from "./routers";
import { getPlayerOverview } from "./playerOverview";

type U = NonNullable<TrpcContext["user"]>;
const user = (role: "admin" | "user"): U => ({
  id: role === "admin" ? 1 : 2,
  openId: `po-${role}`,
  email: `${role}@exemplo.test`,
  name: role,
  loginMethod: "email",
  role,
  createdAt: new Date(),
  updatedAt: new Date(),
  lastSignedIn: new Date(),
} as U);
const ctx = (u: U | null): TrpcContext => ({
  user: u,
  req: { protocol: "https", headers: {} } as TrpcContext["req"],
  res: { clearCookie: () => {} } as TrpcContext["res"],
});

describe("admin.playerOverview: erro não vira zero", () => {
  beforeEach(() => { overview.fn.mockClear(); });

  it("falha do banco chega como erro controlado, sem detalhe interno", async () => {
    overview.fn.mockImplementation(async () => { throw new Error("connect ECONNREFUSED 10.0.0.5:3306 senha=segredo"); });
    let recebido: { code?: string; message?: string } | null = null;
    try {
      await appRouter.createCaller(ctx(user("admin"))).admin.playerOverview();
    } catch (e) {
      recebido = { code: (e as { code?: string }).code, message: (e as Error).message };
    }
    expect(recebido).toEqual({ code: "INTERNAL_SERVER_ERROR", message: "Não foi possível consultar os jogadores agora." });
  });

  it("sem login e usuário comum são recusados antes de consultar o banco", async () => {
    await expect(appRouter.createCaller(ctx(null)).admin.playerOverview()).rejects.toThrow();
    await expect(appRouter.createCaller(ctx(user("user"))).admin.playerOverview()).rejects.toThrow();
    expect(getPlayerOverview).not.toHaveBeenCalled();
  });
});
