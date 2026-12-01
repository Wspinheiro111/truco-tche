import { describe, expect, it, vi } from "vitest";

const createSponsor = vi.fn(async (_data: unknown) => {});
const updateSponsor = vi.fn(async (_id: number, _data: unknown) => {});

vi.mock("./db", async importOriginal => ({
  ...(await importOriginal<typeof import("./db")>()),
  createSponsor: (data: unknown) => createSponsor(data),
  updateSponsor: (id: number, data: unknown) => updateSponsor(id, data),
  listActiveSponsors: async () => [
    {
      id: 1, name: "Erva-Mate Pampa", mediaUrl: "https://cdn/a.png", mediaType: "image", linkUrl: "https://pampa.example",
      position: "bottom", active: true, displayOrder: 0, slideDuration: 8, dailyImpressionGoal: 500,
      startDate: null, endDate: "2099-12-31", plan: "ouro", sponsorshipValueCents: 150000, document: "11222333000181",
      contactName: "Ana", contactPhone: "55999999999", contactEmail: "ana@exemplo.com.br", paymentStatus: "pago", notes: "x",
      createdAt: new Date(), updatedAt: new Date(),
    },
  ],
}));

import { sponsorRouter } from "./sponsorRouter";
import { brToday, isValidCpfCnpj, normalizeDocument } from "./sponsorRules";

describe("dados do patrocinador", () => {
  it("a lista pública leva só nome, mídia, link e plano", async () => {
    const caller = sponsorRouter.createCaller({ user: null, req: {} as never, res: {} as never });
    const list = await caller.listActive();
    expect(list).toEqual([{ id: 1, name: "Erva-Mate Pampa", mediaUrl: "https://cdn/a.png", mediaType: "image", linkUrl: "https://pampa.example", plan: "ouro" }]);
  });

  it("confere CPF e CNPJ pelos dígitos, inclusive o CNPJ alfanumérico", () => {
    expect(isValidCpfCnpj("11.222.333/0001-81")).toBe(true);
    expect(isValidCpfCnpj("529.982.247-25")).toBe(true);
    expect(isValidCpfCnpj("12.ABC.345/01DE-35")).toBe(true); // exemplo da Receita
    expect(isValidCpfCnpj("12.abc.345/01de-35")).toBe(true);
    expect(isValidCpfCnpj("12.ABC.345/01DE-36")).toBe(false);
    expect(isValidCpfCnpj("11.222.333/0001-82")).toBe(false);
    expect(isValidCpfCnpj("111.111.111-11")).toBe(false);
    expect(isValidCpfCnpj("123")).toBe(false);
    expect(normalizeDocument("12.abc.345/01de-35")).toBe("12ABC34501DE35");
  });

  it("painel recusa documento errado e grava o alfanumérico normalizado", async () => {
    const caller = sponsorRouter.createCaller({ user: { role: "admin" } as never, req: {} as never, res: {} as never });
    await expect(caller.create({ name: "X", mediaUrl: "https://cdn/a.png", document: "11.222.333/0001-82" })).rejects.toThrow(/CNPJ ou CPF/);
  });

  it("formulário do painel salva com Ativo vindo como 1/0", async () => {
    const caller = sponsorRouter.createCaller({ user: { role: "admin" } as never, req: {} as never, res: {} as never });
    await caller.update({ id: 9, active: 1 as never, document: "12.abc.345/01de-35", contactEmail: "" });
    expect(updateSponsor).toHaveBeenLastCalledWith(9, expect.objectContaining({ active: true, document: "12ABC34501DE35", contactEmail: null }));
    await caller.update({ id: 9, active: 0 as never });
    expect(updateSponsor).toHaveBeenLastCalledWith(9, expect.objectContaining({ active: false }));
    await caller.create({ name: "Novo", mediaUrl: "https://cdn/a.png", active: 1 as never });
    expect(createSponsor).toHaveBeenLastCalledWith(expect.objectContaining({ active: true }));
    await expect(caller.update({ id: 9, active: 2 as never })).rejects.toThrow();
  });

  it("rotas do painel exigem administrador", async () => {
    const anon = sponsorRouter.createCaller({ user: null, req: {} as never, res: {} as never });
    const user = sponsorRouter.createCaller({ user: { role: "user" } as never, req: {} as never, res: {} as never });
    for (const caller of [anon, user]) {
      await expect(caller.listAll()).rejects.toThrow();
      await expect(caller.getById({ id: 1 })).rejects.toThrow();
      await expect(caller.create({ name: "X", mediaUrl: "https://cdn/a.png" })).rejects.toThrow();
      await expect(caller.update({ id: 1, name: "Y" })).rejects.toThrow();
      await expect(caller.delete({ id: 1 })).rejects.toThrow();
      await expect(caller.metrics()).rejects.toThrow();
    }
  });

  it("data de hoje no horário de Brasília", () => {
    expect(brToday(Date.parse("2026-12-02T01:00:00Z"))).toBe("2026-12-01");
    expect(brToday(Date.parse("2026-12-02T03:00:00Z"))).toBe("2026-12-02");
  });
});
