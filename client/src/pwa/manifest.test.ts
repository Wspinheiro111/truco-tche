import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// O manifest que o navegador lê para oferecer "Instalar". Os ícones ficam no próprio projeto (client/public),
// não no armazenamento do Manus, e cada um tem que ser de fato o PNG do tamanho que o manifest diz.
const publicRoot = resolve(process.cwd(), "client/public");
const manifest = JSON.parse(readFileSync(resolve(publicRoot, "manifest.webmanifest"), "utf8")) as {
  icons: Array<{ src: string; sizes: string; type: string; purpose?: string }>;
};

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Lê a assinatura e o cabeçalho IHDR do PNG: largura, altura e tipo de cor. */
function readPngHeader(file: string): { width: number; height: number; colorType: number } {
  const bytes = readFileSync(file);
  expect(bytes.subarray(0, 8).equals(PNG_SIGNATURE), `${file} não é PNG`).toBe(true);
  expect(bytes.subarray(12, 16).toString("ascii")).toBe("IHDR");
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20), colorType: bytes[25] };
}

describe("manifest do PWA", () => {
  it("declara ícone comum e maskable em 192 e 512", () => {
    const pairs = manifest.icons.map(icon => `${icon.sizes} ${icon.purpose ?? "any"}`).sort();
    expect(pairs).toEqual(["192x192 any", "192x192 maskable", "512x512 any", "512x512 maskable"]);
  });

  it("cada ícone está no projeto, é PNG de verdade e tem o tamanho declarado", () => {
    for (const icon of manifest.icons) {
      expect(icon.src, "ícone fora do projeto").toMatch(/^\/icons\/[a-z0-9-]+\.png$/);
      expect(icon.type).toBe("image/png");
      const file = resolve(publicRoot, `.${icon.src}`);
      expect(existsSync(file), `${icon.src} não existe em client/public`).toBe(true);
      const { width, height, colorType } = readPngHeader(file);
      expect(`${width}x${height}`, icon.src).toBe(icon.sizes);
      // 2 = RGB, 6 = RGBA (o roteiro pede RGB ou RGBA; sem paleta nem tons de cinza).
      expect([2, 6], icon.src).toContain(colorType);
    }
  });

  it("não depende mais do armazenamento do Manus", () => {
    expect(JSON.stringify(manifest)).not.toContain("manus-storage");
  });
});
