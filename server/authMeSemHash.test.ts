/**
 * P2-001 (auditoria geral de 2026-12-07, main 9a209da): `auth.me` devolvia o `ctx.user` inteiro, e a
 * autenticação lê todas as colunas da conta, inclusive `passwordHash` (coluna `pinHash`). O hash nunca
 * deve sair do servidor, nem para o próprio titular. Os demais campos continuam como antes.
 */
import { describe, expect, it } from "vitest";
import { appRouter } from "./routers";
import type { TrpcContext } from "./_core/context";

const BCRYPT = "$2b$12$abcdefghijklmnopqrstuuJ0r3cZ1n5wQ1yY0b9mKpQ7m2T6l8dEe";

function ctxWith(user: TrpcContext["user"]): TrpcContext {
  return {
    user,
    req: { protocol: "https", headers: {} } as TrpcContext["req"],
    res: { clearCookie: () => undefined } as unknown as TrpcContext["res"],
  };
}

describe("P2-001: auth.me não devolve o hash da senha", () => {
  it("conta local com senha: a resposta não tem passwordHash nem o valor do hash", async () => {
    const now = new Date();
    const user = {
      id: 7, openId: "local-7", name: "Prenda", email: "prenda@example.com", loginMethod: "local", role: "user",
      passwordHash: BCRYPT, sessionVersion: 3, googleLinked: false, createdAt: now, updatedAt: now, lastSignedIn: now,
    } as unknown as NonNullable<TrpcContext["user"]>;
    const me = await appRouter.createCaller(ctxWith(user)).auth.me();
    expect(me).not.toBeNull();
    expect(Object.keys(me!)).not.toContain("passwordHash");
    expect(JSON.stringify(me)).not.toContain(BCRYPT);
    // O que o cliente usa continua igual.
    expect(me).toMatchObject({ id: 7, openId: "local-7", name: "Prenda", email: "prenda@example.com", role: "user", loginMethod: "local" });
  });

  it("sem sessão continua null", async () => {
    expect(await appRouter.createCaller(ctxWith(null)).auth.me()).toBeNull();
  });
});
