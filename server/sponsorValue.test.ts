import { describe, expect, it, vi } from "vitest";

vi.mock("./db", async importOriginal => ({
  ...(await importOriginal<typeof import("./db")>()),
  listActiveSponsors: async () => [
    { id: 1, name: "Erva-Mate Pampa", mediaUrl: "https://cdn/a.png", startDate: null, endDate: null, plan: "ouro", sponsorshipValueCents: 150000, document: "11222333000181", contactName: "Ana", contactPhone: "55999999999", contactEmail: "ana@exemplo.com.br", paymentStatus: "pago", notes: "x" },
  ],
}));

import { isValidCpfCnpj, sponsorRouter } from "./sponsorRouter";

describe("dados internos do patrocinador", () => {
  it("só o plano vai para o jogo; valor, documento, contato, pagamento e observações não", async () => {
    const caller = sponsorRouter.createCaller({ user: null, req: {} as never, res: {} as never });
    const list = await caller.listActive();
    expect(list).toHaveLength(1);
    for (const key of ["sponsorshipValueCents", "document", "contactName", "contactPhone", "contactEmail", "paymentStatus", "notes"]) {
      expect(list[0]).not.toHaveProperty(key);
    }
    expect(list[0]).toHaveProperty("plan", "ouro");
    expect(list[0].name).toBe("Erva-Mate Pampa");
  });

  it("confere CNPJ e CPF pelos dígitos", () => {
    expect(isValidCpfCnpj("11.222.333/0001-81")).toBe(true);
    expect(isValidCpfCnpj("529.982.247-25")).toBe(true);
    expect(isValidCpfCnpj("11.222.333/0001-82")).toBe(false);
    expect(isValidCpfCnpj("111.111.111-11")).toBe(false);
    expect(isValidCpfCnpj("123")).toBe(false);
  });

  it("painel recusa CNPJ errado ao salvar", async () => {
    const caller = sponsorRouter.createCaller({ user: { role: "admin" } as never, req: {} as never, res: {} as never });
    await expect(caller.create({ name: "X", mediaUrl: "https://cdn/a.png", document: "11.222.333/0001-82" })).rejects.toThrow(/CNPJ ou CPF/);
  });
});
