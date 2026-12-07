/**
 * P2-036-02 (rodada 2): a rota pública do armazenamento só serve imagem e vídeo em sponsors/. O envio do
 * administrador recusa outro formato (antes gravava qualquer extensão, até .html ou .svg, e devolvia o endereço).
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("./storage", () => ({
  storagePut: vi.fn().mockImplementation(async (key: string) => ({ key, url: `/manus-storage/${key}` })),
}));

import { sponsorRouter } from "./sponsorRouter";
import { storagePut } from "./storage";
import { classifyStorageKey } from "./_core/storageProxy";

const admin = () => sponsorRouter.createCaller({ user: { role: "admin" } as never, req: {} as never, res: {} as never });
const data = Buffer.from("x").toString("base64");

describe("P2-036-02: envio de mídia de patrocinador", () => {
  it("recusa formatos que a rota pública não serve, sem gravar nada", async () => {
    vi.mocked(storagePut).mockClear();
    for (const fileName of ["pagina.html", "logo.svg", "contrato.pdf", "sem-extensao", "script.js"]) {
      await expect(admin().uploadMedia({ fileName, fileData: data, contentType: "application/octet-stream" }), fileName).rejects.toThrow();
    }
    expect(storagePut).not.toHaveBeenCalled();
  });

  it("aceita imagem e vídeo, e a chave gravada é servida como pública", async () => {
    for (const fileName of ["banner.PNG", "foto.jpeg", "anuncio.mp4", "anuncio.webm"]) {
      const { url } = await admin().uploadMedia({ fileName, fileData: data, contentType: "image/png" });
      const key = url.replace("/manus-storage/", "");
      expect(classifyStorageKey(key), fileName).toBe("public");
    }
  });
});
