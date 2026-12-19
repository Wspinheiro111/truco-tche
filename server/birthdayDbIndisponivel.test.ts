// Aniversariantes, camada de banco: sem conexão com o banco é FALHA, nunca "ninguém faz aniversário".
// Dentro do vitest getDb() devolve null (proteção do banco gerenciado), que é exatamente o caso "sem conexão".
import { describe, expect, it } from "vitest";
import * as db from "./db";
import { appRouter } from "./routers";

describe("aniversariantes: sem conexão com o banco as funções lançam em vez de devolver vazio", () => {
  it("getDb() está sem conexão neste ambiente (premissa do teste)", async () => {
    expect(await db.getDb()).toBeNull();
  });

  it("as cinco funções de banco rejeitam", async () => {
    await expect(db.getBirthdayProfile(1)).rejects.toThrow(/Database not available/);
    await expect(db.saveBirthdayProfile(1, "1990-01-01", true)).rejects.toThrow(/Database not available/);
    await expect(db.deleteBirthdayProfile(1)).rejects.toThrow(/Database not available/);
    await expect(db.listWeekBirthdayRows(["12-19"], "2008-12-19", 30)).rejects.toThrow(/Database not available/);
    await expect(db.countBirthdayProfiles()).rejects.toThrow(/Database not available/);
  });

  it("a Home esconde a faixa (lista vazia) e o painel do administrador mostra o erro de verdade", async () => {
    const ctx = (role: "user" | "admin") => ({
      user: { id: 1, openId: "x", email: "a@example.test", name: "A", loginMethod: "email", role, createdAt: new Date(), updatedAt: new Date(), lastSignedIn: new Date() },
      req: { protocol: "https", headers: {} },
      res: { clearCookie: () => {} },
    }) as never;
    expect(await appRouter.createCaller(ctx("user")).birthday.thisWeek()).toEqual([]);
    await expect(appRouter.createCaller(ctx("admin")).birthday.adminOverview()).rejects.toThrow(/Database not available/);
    await expect(appRouter.createCaller(ctx("user")).birthday.getMine()).rejects.toThrow(/Database not available/);
  });
});
