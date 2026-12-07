import { PDFDocument } from "pdf-lib";
import { describe, expect, it, vi } from "vitest";

vi.mock("./storage", () => ({
  // O envio devolve o endereço direto do armazenamento; ele nunca pode sair de createChampionCertificate.
  storagePut: vi.fn().mockImplementation(async (key: string) => ({
    key,
    url: `https://storage.example/${key}`,
  })),
}));

import { buildChampionCertificatePdf, createChampionCertificate } from "./tournamentCertificate";
import { storagePut } from "./storage";

describe("champion tournament certificate", () => {
  it("generates a valid one-page PDF with champion and tournament fields", async () => {
    const bytes = await buildChampionCertificatePdf({
      tournamentId: 42,
      tournamentName: "Copa do Pago",
      championName: "Will Pinheiro",
      completedAt: new Date("2026-08-16T12:00:00.000Z"),
    });
    expect(Buffer.from(bytes).subarray(0, 4).toString()).toBe("%PDF");
    const pdf = await PDFDocument.load(bytes);
    expect(pdf.getPageCount()).toBe(1);
    expect(pdf.getTitle()).toContain("Copa do Pago");
  });

  it("stores the champion certificate under the tournament key with an unguessable part, and returns only the protected link", async () => {
    const saved = await createChampionCertificate({
      tournamentId: 42,
      tournamentName: "Copa do Pago",
      championName: "Will Pinheiro",
      completedAt: new Date("2026-08-16T12:00:00.000Z"),
    });
    expect(storagePut).toHaveBeenCalledWith(
      expect.stringMatching(/^certificates\/tournament-42-champion-[0-9a-f]{32}\.pdf$/),
      expect.any(Buffer),
      "application/pdf",
    );
    expect(saved.key).toMatch(/^certificates\/tournament-42-champion-[0-9a-f]{32}\.pdf$/);
    // P1-036-01: o endereço devolvido (e gravado em championCertificateUrl) é o da rota protegida.
    expect(saved.url).toBe(`/manus-storage/${saved.key}`);
    expect(saved.url).not.toContain("storage.example");
  });
});
