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
    expect(me).toMatchObject({ id: 7, name: "Prenda", email: "prenda@example.com", role: "user", loginMethod: "local" });
  });

  it("sem sessão continua null", async () => {
    expect(await appRouter.createCaller(ctxWith(null)).auth.me()).toBeNull();
  });

  // Rodada 2 (P2-039-01): lista explícita de campos.
  it("só os campos da lista saem: sem tentativas de login, bloqueio, versão da sessão nem openId", async () => {
    const now = new Date();
    const user = {
      id: 9, openId: "local-9", name: "Peão", email: "peao@example.com", phone: "51999999999", state: "RS", city: "Bagé",
      loginMethod: "local", role: "user", passwordHash: BCRYPT, googleLinked: true, failedLoginAttempts: 4,
      lockedUntil: new Date(now.getTime() + 60_000), emailVerifiedAt: now, sessionVersion: 3, createdAt: now, updatedAt: now,
      lastSignedIn: now, colunaNovaQualquer: "segredo-interno",
    } as unknown as NonNullable<TrpcContext["user"]>;
    const me = await appRouter.createCaller(ctxWith(user)).auth.me();
    expect(Object.keys(me!).sort()).toEqual(["createdAt", "email", "emailVerified", "id", "loginMethod", "name", "role"]);
    expect(me).toMatchObject({ id: 9, name: "Peão", email: "peao@example.com", role: "user", loginMethod: "local", emailVerified: true });
    expect(JSON.stringify(me)).not.toContain("segredo-interno");
  });
});
