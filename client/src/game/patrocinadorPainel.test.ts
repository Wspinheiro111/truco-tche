/** Painel de patrocinador (código legado): endereço da mídia guardada no próprio site e link digitado sem https://. */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { safeMediaUrl } from "./sponsorSlots";

const runtime = readFileSync(path.resolve(__dirname, "../../public/game-runtime.js"), "utf8");

function functionSource(name: string): string {
  const start = runtime.search(new RegExp(`^(?:async )?function ${name}\\(`, "m"));
  expect(start, name).toBeGreaterThanOrEqual(0);
  return runtime.slice(start, runtime.indexOf("\n}\n", start) + 2);
}

const OWN = "/manus-storage/sponsors/kPCPzCPBgVQ3.jpeg";

/** Preenche o formulário, salva e devolve o que foi para o servidor e o erro mostrado. */
async function save(link: string) {
  const el = (value = "") => ({ value, textContent: "", style: { display: "none" }, dataset: {} as Record<string, string>, checked: true, disabled: false, files: [] as unknown[] });
  const els: Record<string, ReturnType<typeof el>> = {};
  const get = (id: string) => (els[id] ??= el());
  get("sf-name").value = "Tchê Vendas";
  get("sf-link").value = link;
  get("sf-media-file").files = [{}];
  const trpcMutation = vi.fn(async (..._args: unknown[]) => ({ success: true }));
  const uploadSponsorMedia = vi.fn(async () => OWN);
  const run = new Function(
    "document", "trpcMutation", "uploadSponsorMedia", "toast", "closeModal", "loadAdminSponsors", "_editingSponsorId",
    `${functionSource("safeSponsorUrl")}\n${functionSource("saveSponsor")}\nreturn saveSponsor();`,
  );
  await run({ getElementById: get }, trpcMutation, uploadSponsorMedia, () => {}, () => {}, () => {}, null);
  return { trpcMutation, uploadSponsorMedia, error: get("sf-error").textContent };
}

describe("painel de patrocinador", () => {
  it("aceita as mesmas mídias que o jogo mostra", () => {
    const legacy = new Function(`${functionSource("safeSponsorUrl")}\n${functionSource("safeSponsorMediaUrl")}\nreturn safeSponsorMediaUrl;`)() as (v: unknown, blob?: boolean) => string;
    expect(legacy(OWN)).toBe(OWN);
    for (const value of [OWN, "https://cdn/a.png", "http://cdn/a.png", "/manus-storage/avatars/1-0123456789abcdef.jpg", "/manus-storage/sponsors/../x.png",
      "/manus-storage/sponsors/abc123XY.svg", "//cdn/a.png", "javascript:alert(1)", "", null]) {
      expect(legacy(value), String(value)).toBe(safeMediaUrl(value));
    }
    expect(legacy("blob:https://site/1")).toBe("");
    expect(legacy("blob:https://site/1", true)).toBe("blob:https://site/1");
  });

  it("completa o link digitado sem https:// e deixa vazio como sem link", async () => {
    for (const [typed, sent] of [["tchevendas.com.br", "https://tchevendas.com.br/"], [" https://tchevendas.com.br/x ", "https://tchevendas.com.br/x"], ["", null]] as const) {
      const { trpcMutation } = await save(typed);
      expect(trpcMutation.mock.calls[0][0]).toBe("sponsor.create");
      expect(trpcMutation.mock.calls[0][1], typed).toMatchObject({ mediaUrl: OWN, linkUrl: sent });
    }
  });

  it("link que não é https: avisa em português e não envia a imagem", async () => {
    for (const typed of ["http://tchevendas.com.br", "javascript:alert(1)", "tche vendas"]) {
      const { trpcMutation, uploadSponsorMedia, error } = await save(typed);
      expect(error, typed).toContain("Link inválido");
      expect(uploadSponsorMedia).not.toHaveBeenCalled();
      expect(trpcMutation).not.toHaveBeenCalled();
    }
  });
});
