/** Painel de patrocinador (código legado): endereço da mídia guardada no próprio site e link digitado sem https://. */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { SPONSOR_MEDIA_EXTENSIONS, SPONSOR_MEDIA_PATH } from "@shared/sponsorMedia";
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

/** Abre o formulário com um arquivo que ficou escolhido da vez anterior; como no navegador, value = "" o descarta. */
function reopen(sponsor: Record<string, unknown> | null) {
  const el = () => ({ value: "", textContent: "", innerHTML: "", style: {} as Record<string, string>, dataset: {} as Record<string, string>, checked: false, appendChild() {} });
  const els: Record<string, ReturnType<typeof el>> = {};
  const get = (id: string) => (els[id] ??= el());
  let files: unknown[] = [{ name: "outro.jpeg" }];
  Object.defineProperty(get("sf-media-file"), "value", { set: (v: string) => { if (v === "") files = []; } });
  const run = new Function(
    "document", "openModal", "updateBannerPreview", "_editingSponsorId", "sponsor",
    `${functionSource("safeSponsorUrl")}\n${functionSource("safeSponsorMediaUrl")}\n${functionSource("openSponsorForm")}\nopenSponsorForm(sponsor);`,
  );
  run({ getElementById: get, createElement: el }, () => {}, () => {}, null, sponsor);
  return { files, mediaUrl: get("sf-media-preview").dataset.url };
}

describe("painel de patrocinador", () => {
  it("a cópia da regra no painel é igual à do servidor e do jogo", () => {
    const copy = /if \(\/(\^.+\$)\/\.test/.exec(functionSource("safeSponsorMediaUrl"));
    expect(copy?.[1]).toBe(SPONSOR_MEDIA_PATH.source);
  });

  it("jogo e painel aceitam todas as extensões e recusam caractere de controle", () => {
    const legacy = new Function(`${functionSource("safeSponsorUrl")}\n${functionSource("safeSponsorMediaUrl")}\nreturn safeSponsorMediaUrl;`)() as (v: unknown) => string;
    for (const show of [legacy, safeMediaUrl]) {
      for (const ext of SPONSOR_MEDIA_EXTENSIONS) expect(show(`/manus-storage/sponsors/abc123.${ext}`)).toBe(`/manus-storage/sponsors/abc123.${ext}`);
      for (const c of ["\n", "\r", "\t", "\0", "\u2028"]) expect(show(OWN + c), JSON.stringify(c)).toBe("");
    }
  });

  it("reabrir o formulário descarta o arquivo escolhido antes", () => {
    expect(reopen(null)).toEqual({ files: [], mediaUrl: "" });
    expect(reopen({ id: 2, name: "B", mediaUrl: OWN, mediaType: "image" })).toEqual({ files: [], mediaUrl: OWN });
  });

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
