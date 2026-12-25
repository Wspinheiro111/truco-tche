/**
 * Cadastro de patrocinador na VPS (25/12/2026): com STORAGE_DIR o envio da mídia devolve um endereço do próprio site
 * (`/manus-storage/sponsors/<id>.jpeg`), e o cadastro só aceitava endereço completo com https. Salvar pelo painel
 * falhava com "Invalid URL" para qualquer imagem.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./db", () => ({
  createSponsor: vi.fn().mockResolvedValue(undefined),
  updateSponsor: vi.fn().mockResolvedValue(undefined),
}));

import { ENV } from "./_core/env";
import { createSponsor, updateSponsor } from "./db";
import { sponsorRouter } from "./sponsorRouter";

const admin = () => sponsorRouter.createCaller({ user: { role: "admin" } as never, req: {} as never, res: {} as never });
const image = Buffer.from("imagem").toString("base64");
const CDN = "https://cdn.example/a.png";
const storageDirAntes = ENV.storageDir;
let dir = "";

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "patrocinador-"));
  ENV.storageDir = dir;
});
afterAll(async () => {
  ENV.storageDir = storageDirAntes;
  await fs.rm(dir, { recursive: true, force: true });
});
beforeEach(() => vi.clearAllMocks());

describe("cadastro de patrocinador com a mídia no disco da VPS", () => {
  it("salva com o endereço que o próprio envio devolveu, ao criar e ao editar", async () => {
    const { url } = await admin().uploadMedia({ fileName: "IMG_2768.jpeg", fileData: image, contentType: "image/jpeg" });
    expect(url).toMatch(/^\/manus-storage\/sponsors\/[A-Za-z0-9_-]{12}\.jpeg$/);
    await admin().create({ name: "Tchê Vendas", mediaUrl: url, linkUrl: "https://tchevendas.com.br" });
    expect(vi.mocked(createSponsor).mock.calls[0][0]).toMatchObject({ mediaUrl: url, linkUrl: "https://tchevendas.com.br" });
    await admin().update({ id: 1, mediaUrl: url });
    expect(updateSponsor).toHaveBeenCalledWith(1, { mediaUrl: url });
  });

  it("continua aceitando mídia https de fora", async () => {
    await admin().create({ name: "A", mediaUrl: CDN });
    expect(createSponsor).toHaveBeenCalledTimes(1);
  });

  it("recusa outro endereço de mídia, com mensagem em português", async () => {
    for (const mediaUrl of [
      "", "/", "/manus-storage/", "/manus-storage/avatars/1-0123456789abcdef.jpg", "/manus-storage/sponsors/../x.png",
      "/manus-storage/sponsors/abc123XY.svg", "/manus-storage/sponsors/abc123XY.png?x=1", "//cdn.example/sponsors/abc123XY.png",
      "http://cdn.example/a.png", "javascript:alert(1)",
    ]) {
      await expect(admin().create({ name: "A", mediaUrl }), mediaUrl).rejects.toThrow("Imagem ou vídeo com endereço inválido");
    }
    expect(createSponsor).not.toHaveBeenCalled();
  });

  it("o link do patrocinador continua exigindo https, com mensagem em português", async () => {
    for (const linkUrl of ["tchevendas.com.br", "http://tchevendas.com.br", "/manus-storage/sponsors/abc123XY.png", "javascript:alert(1)"]) {
      await expect(admin().create({ name: "A", mediaUrl: CDN, linkUrl }), linkUrl).rejects.toThrow("Link inválido");
    }
    expect(createSponsor).not.toHaveBeenCalled();
  });
});
