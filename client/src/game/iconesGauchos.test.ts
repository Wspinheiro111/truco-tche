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

  describe("rodada 3: o nome do ícone sai só do catálogo", () => {
    const IMG = /^<img class="tt-av-ico" src="\/icones\/([a-z]+)\.svg" alt="" aria-hidden="true" draggable="false">$/;
    const icoOf = (html: string) => html.match(IMG)?.[1];

    it("os 8 personagens resolvem pelo objeto, pelo id e pelo emoji", () => {
      const { charAvatarHTML } = helperContext();
      for (const ch of CHARS) {
        expect(icoOf(charAvatarHTML(ch)), ch.id).toBe(ch.ico);
        expect(icoOf(charAvatarHTML({ id: ch.id })), ch.id).toBe(ch.ico);
        expect(icoOf(charAvatarHTML(ch.av)), ch.id).toBe(ch.ico);
      }
    });

    it("o Curupira antigo vira Pescador pelo id e pelo emoji", () => {
      const { charAvatarHTML } = helperContext();
      expect(icoOf(charAvatarHTML({ id: "curupira", av: "🌿" }))).toBe("pescador");
      expect(icoOf(charAvatarHTML({ id: "curupira" }))).toBe("pescador");
      expect(icoOf(charAvatarHTML({ av: "🌿" }))).toBe("pescador");
      expect(icoOf(charAvatarHTML("🌿"))).toBe("pescador");
    });

    it("id desconhecido com ico arbitrário não injeta nada", () => {
      const { charAvatarHTML } = helperContext();
      const evil = 'x" onerror="alert(1)';
      expect(charAvatarHTML({ id: "nao-existe", ico: evil })).toBe("");
      expect(charAvatarHTML({ id: "nao-existe", ico: evil, av: "<i>" })).toBe("&lt;i&gt;");
      expect(charAvatarHTML({ id: "nao-existe", ico: "gauderio" })).toBe("");
      for (const html of [
        charAvatarHTML({ id: "nao-existe", ico: evil }),
        charAvatarHTML({ ico: evil, av: "🤠" }),
        charAvatarHTML({ id: "gaucho", ico: evil }),
      ]) {
        expect(html).not.toContain("onerror");
        expect(html).not.toContain("alert");
      }
      // id do catálogo manda: o ico de fora é ignorado
      expect(icoOf(charAvatarHTML({ id: CHARS[0].id, ico: evil }))).toBe(CHARS[0].ico);
    });

    it("objeto desconhecido com emoji válido resolve pelo emoji", () => {
      const { charAvatarHTML } = helperContext();
      expect(icoOf(charAvatarHTML({ id: "nao-existe", av: "🧓", ico: "x" }))).toBe("missioneiro");
      expect(icoOf(charAvatarHTML({ av: "🏇" }))).toBe("pampeano");
    });

    it("nomes de propriedades do protótipo ficam como texto", () => {
      const { charAvatarHTML } = helperContext();
      for (const name of ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf"]) {
        expect(charAvatarHTML(name)).toBe(name);
        expect(charAvatarHTML({ id: name, av: name })).toBe(name);
      }
    });

    it("HTML desconhecido segue escapado", () => {
      const { charAvatarHTML } = helperContext();
      expect(charAvatarHTML('<img src=x onerror="alert(1)">')).toBe("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
      expect(charAvatarHTML({ id: "?", av: "<script>x</script>" })).toBe("&lt;script&gt;x&lt;/script&gt;");
      expect(charAvatarHTML(null, "<b>")).toBe("&lt;b&gt;");
    });

    it("histórico, replay e retomada seguem desenhando o ícone", () => {
      const { charAvatarHTML } = helperContext();
      // histórico salvo guarda só o emoji (charAv), inclusive o antigo do Curupira
      expect(icoOf(charAvatarHTML("🤠"))).toBe("gauderio");
      expect(icoOf(charAvatarHTML("🌿"))).toBe("pescador");
      expect(charAvatarHTML("🌐")).toBe("🌐"); // partida online
      // replay e retomada guardam o personagem serializado, sem o campo ico
      const salvo = JSON.parse(JSON.stringify({ ...CHARS[3], ico: undefined }));
      expect(salvo.ico).toBeUndefined();
      expect(icoOf(charAvatarHTML(salvo))).toBe("missioneiro");
      const curupiraSalvo = { id: "curupira", name: "Curupira", av: "🌿", loc: "Litoral Gaúcho" };
      expect(icoOf(charAvatarHTML(curupiraSalvo))).toBe("pescador");
      // o caminho de retomada (validação da partida salva, PR #62) usa sempre o personagem do CHARS pelo id; personagem
      // fora do catálogo não é retomado (antes, caía no personagem gravado)
      expect(RUNTIME).toContain("const ch=S.char&&typeof S.char==='object'?CHARS.find(c=>c.id===S.char.id):null;");
      expect(RUNTIME).toContain("_replayData.char ? charAvatarHTML(_replayData.char) : ''");
      expect(RUNTIME).toContain("${charAvatarHTML(e.charAv)}");
    });

    it("o runtime não consulta mais tabela de alias por colchete nem confia em .ico de fora", () => {
      expect(RUNTIME).not.toContain("TT_AV_LEGADO");
      expect(RUNTIME).not.toMatch(/chOrAv\.ico/);
    });
  });
});
