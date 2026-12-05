import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createContext, runInContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { CHARS } from "./characters";
import { charIconFor } from "./homeLive";
import { legacyMarkup } from "./legacyMarkup";

const ROOT = join(__dirname, "..", "..");
const ICONES = join(ROOT, "public", "icones");
const RUNTIME = readFileSync(join(ROOT, "public", "game-runtime.js"), "utf8");

// Carrega só o trecho do runtime com escapeRoomText e o ajudante dos ícones,
// junto com os personagens de verdade, num contexto isolado.
function helperContext() {
  const start = RUNTIME.indexOf("function escapeRoomText");
  const end = RUNTIME.indexOf("var activeRoomFilters");
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const ctx = createContext({ CHARS });
  runInContext(RUNTIME.slice(start, end), ctx);
  return ctx as unknown as { charAvatarHTML: (v: unknown, fallback?: string) => string };
}

describe("ícones gaúchos", () => {
  it("cada personagem tem um ícone SVG que existe em /icones", () => {
    expect(CHARS.map((c) => c.ico)).toEqual([
      "gauderio", "prenda", "peao", "missioneiro", "farroupilha", "serrana", "pampeano", "pescador",
    ]);
    for (const ch of CHARS) {
      const file = join(ICONES, `${ch.ico}.svg`);
      expect(existsSync(file), file).toBe(true);
      expect(readFileSync(file, "utf8")).toMatch(/^<svg [^>]*viewBox="0 0 64 64"/);
    }
    for (const extra of ["cuia", "trofeu"]) expect(existsSync(join(ICONES, `${extra}.svg`))).toBe(true);
  });

  it("aplica os nomes e a cidade combinados com o W9", () => {
    const byId = Object.fromEntries(CHARS.map((c) => [c.id, c]));
    expect(byId.peao.name).toBe("Peão Campeiro");
    expect(byId.missioneiro.loc).toBe("Santo Ângelo");
    // o id fica "curupira" para não perder vitórias e desbloqueios já salvos
    expect(byId.curupira.name).toBe("Pescador");
    expect(byId.curupira.loc).toBe("Litoral Gaúcho");
    expect(new Set(CHARS.map((c) => c.av)).size).toBe(CHARS.length);
  });

  it("desenha o ícone pelo personagem, pelo emoji salvo e pelo emoji antigo do Curupira", () => {
    const { charAvatarHTML } = helperContext();
    expect(charAvatarHTML(CHARS[0])).toContain('src="/icones/gauderio.svg"');
    expect(charAvatarHTML({ id: "curupira", av: "🌿", name: "Curupira" })).toContain("/icones/pescador.svg");
    expect(charAvatarHTML("🌿")).toContain("/icones/pescador.svg");
    expect(charAvatarHTML("🤠")).toContain("/icones/gauderio.svg");
    expect(charAvatarHTML("🧓")).toContain("/icones/missioneiro.svg");
  });

  it("mantém o que não é personagem como texto escapado", () => {
    const { charAvatarHTML } = helperContext();
    expect(charAvatarHTML("🌐")).toBe("🌐");
    expect(charAvatarHTML("<b>x</b>")).toBe("&lt;b&gt;x&lt;/b&gt;");
    expect(charAvatarHTML(null, "🤠")).toBe("🤠");
    expect(charAvatarHTML(undefined)).toBe("");
  });

  it("tira o 🤠 do login e dos lugares do adversário na mesa", () => {
    expect(legacyMarkup).not.toContain('<span class="la-ico" aria-hidden="true">🤠</span>');
    expect(legacyMarkup.split('<span class="la-ico" aria-hidden="true"><img class="tt-av-ico" src="/icones/gauderio.svg"').length - 1).toBe(2);
    expect(legacyMarkup).toMatch(/id="opp-av"><img class="tt-av-ico" src="\/icones\/gauderio\.svg"/);
    expect(legacyMarkup).toMatch(/id="opp-av-hdr" hidden><img class="tt-av-ico" src="\/icones\/gauderio\.svg"/);
  });

  it("a última partida da home nova marca o ícone do adversário", () => {
    expect(charIconFor("🤠")).toBe("gauderio");
    expect(charIconFor("🎣")).toBe("pescador");
    expect(charIconFor("🌿")).toBe("pescador");
    expect(charIconFor("🌐")).toBe("");
    for (const ch of CHARS) expect(charIconFor(ch.av), ch.id).toBe(ch.ico);
    expect(charIconFor("constructor")).toBe("");
    const css = readFileSync(join(ROOT, "src", "game", "game.css"), "utf8");
    for (const ch of CHARS) {
      expect(css).toContain(`.hm-last-av[data-ico="${ch.ico}"]{background-image:url('/icones/${ch.ico}.svg')}`);
    }
  });

  it("o avatar do adversário na mesa não volta a ser texto", () => {
    expect(RUNTIME).not.toMatch(/getElementById\('opp-av'\)\.textContent\s*=\s*ch\.av/);
    expect(RUNTIME).not.toMatch(/av\.textContent\s*=\s*TT_G\.char\.av/);
    expect(RUNTIME).not.toContain('<span class="cc-av">${ch.av}</span>');
  });
});
