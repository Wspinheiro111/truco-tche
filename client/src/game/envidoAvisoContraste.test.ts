// PR #51, rodada 5 (P2-51-04): o aviso do resultado do Envido online (m-online-envido-result) tinha os números dos
// dois (`.sh-stakes strong`) em dourado (#8b6508): 4,46:1 no tema claro e 3,42:1 no escuro sobre o fundo da caixa.
// Aqui, com os tokens do próprio game.css, cada número do aviso tem de ficar em 4,5:1 ou mais nos dois temas
// (o navegador de verdade mede o mesmo em scripts/e2e-envido-aviso-online-pr51.py), e as outras caixas não mudam.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(resolve(process.cwd(), "client/src/game/game.css"), "utf8");

function tokens(block: string): Record<string, string> {
  const body = new RegExp(`(^|\\n)${block.replace(".", "\\.")}\\{([^}]*)\\}`).exec(css)?.[2] ?? "";
  const full = (hex: string) => (hex.length === 4 ? "#" + [...hex.slice(1)].map(c => c + c).join("") : hex);
  return Object.fromEntries([...body.matchAll(/--([\w-]+):\s*(#[0-9a-fA-F]{6}\b|#[0-9a-fA-F]{3}\b)/g)].map(m => [m[1], full(m[2])]));
}
const light = tokens(":root");
const dark = { ...light, ...tokens(".dark") };

function declaredColor(selector: string, prop: string): string | undefined {
  const esc = selector.replace(/[.*+?^${}()|[\]\\#]/g, "\\$&");
  const decls = [...css.matchAll(new RegExp(`(^|\\n)${esc}\\{([^}]*)\\}`, "g"))].map(m => m[2]);
  for (const d of decls.reverse()) {
    const v = new RegExp(`(^|;)${prop}:([^;]+)`).exec(d)?.[2].trim();
    if (v) return v;
  }
  return undefined;
}
function colorIn(theme: "claro" | "escuro", selector: string, prop: "color" | "background") {
  const raw = (theme === "escuro" && declaredColor(`.dark ${selector}`, prop)) || declaredColor(selector, prop);
  expect(raw, `${prop} de ${selector}`).toBeDefined();
  const t = theme === "escuro" ? dark : light;
  return raw!.replace(/var\(--([\w-]+)\)/, (_m, name) => t[name]);
}
function lum(hex: string) {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const ratio = (a: string, b: string) => {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
};

const STRONG = "#m-online-envido-result .sh-stakes strong";

describe("aviso do resultado do Envido online: contraste dos números (P2-51-04)", () => {
  for (const theme of ["claro", "escuro"] as const) {
    const box = colorIn(theme, ".sh-stakes", "background");

    it(`${theme}: os números dos dois (strong) ficam em 4,5:1 ou mais sobre a caixa`, () => {
      expect(ratio(colorIn(theme, STRONG, "color"), box)).toBeGreaterThanOrEqual(4.5);
    });

    it(`${theme}: o texto da caixa (Tu:, nome do adversário) também`, () => {
      expect(ratio(colorIn(theme, ".sh-stakes", "color"), box)).toBeGreaterThanOrEqual(4.5);
    });
  }

  it("o dourado de antes não passava: é o que a regra nova troca, só neste aviso", () => {
    const gold = declaredColor(".sh-stakes strong", "color");
    expect(gold).toBe("var(--gold-d)"); // as outras caixas .sh-stakes (pedido de Envido, Flor...) seguem como eram
    expect(ratio(light["gold-d"], light["surf2"])).toBeLessThan(4.5);
    expect(ratio(dark["gold-d"], dark["surf2"])).toBeLessThan(4.5);
    expect(declaredColor(STRONG, "color")).toBe("var(--txt)");
  });

  it("a regra nova vale só para o aviso (id do aviso na frente) e vem depois da regra geral", () => {
    expect(css.indexOf(STRONG + "{")).toBeGreaterThan(css.indexOf(".sh-stakes strong{"));
    // Nenhuma outra regra .sh-stakes strong foi trocada.
    expect([...css.matchAll(/(^|\n)[^\n{]*\.sh-stakes strong\{/g)].length).toBe(2);
  });
});
