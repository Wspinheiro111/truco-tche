// Painel de Ajustes (runtime clássico em client/public/game-runtime.js e estilos em game.css).
// Auditoria do GPT no PR #24: as linhas "Backend Supabase" e "Motor do jogo" se repetiam a cada
// abertura, e os valores dos controles deslizantes e o botão "Testar" ficavam abaixo de 4,5:1 no
// modo escuro.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

const runtime = readFileSync(resolve(process.cwd(), "client/public/game-runtime.js"), "utf8");
const css = readFileSync(resolve(process.cwd(), "client/src/game/game.css"), "utf8");

function slice(start: string, end: string) {
  const from = runtime.indexOf(start);
  const to = runtime.indexOf(end, from);
  expect(from).toBeGreaterThan(-1);
  expect(to).toBeGreaterThan(from);
  return runtime.slice(from, to);
}

type FakeEl = { id: string; className: string; innerHTML: string };

// O painel com as linhas que o runtime acrescenta, e o caminho real de abrir os Ajustes
// (openSettings, que chama as duas funções depois de um instante).
function load() {
  const rows: FakeEl[] = [];
  const sheet = { appendChild: (el: FakeEl) => (rows.push(el), el) };
  const context: Record<string, unknown> = {
    SUPABASE_CFG: { url: "" },
    applyCfg: () => {},
    setTimeout: (fn: () => void) => fn(),
    document: {
      querySelector: (sel: string) => (sel === ".settings-sheet" ? sheet : null),
      getElementById: (id: string) =>
        id === "settings-overlay" ? { classList: { remove: () => {} } } : rows.find(r => r.id === id) || null,
      createElement: () => ({ id: "", className: "", innerHTML: "" }),
    },
  };
  vm.createContext(context);
  vm.runInContext(slice("function openSettings(){", "function saveMatchHistory("), context);
  vm.runInContext(slice("function addSupabaseConfig() {", "// ══"), context);
  vm.runInContext(slice("function addTestBtn() {", "const __baseOpenSettings"), context);
  const call = (fn: string) => vm.runInContext(`${fn}()`, context);
  const labels = () => rows.map(r => /class="set-lbl">([^<]*)</.exec(r.innerHTML)?.[1]);
  return { rows, call, labels, context };
}

describe("painel de Ajustes: sem linhas repetidas", () => {
  it("abrir os Ajustes 20 vezes deixa uma linha do Supabase e uma do Motor do jogo", () => {
    const h = load();
    h.call("addSupabaseConfig"); // a carga da página também chama
    for (let i = 0; i < 20; i++) h.call("openSettings");
    expect(h.labels()).toEqual(["Backend Supabase", "Motor do jogo"]);
  });

  it("abrir de novo atualiza o estado do Supabase na mesma linha", () => {
    const h = load();
    h.call("openSettings");
    const row = h.rows[0];
    expect(row.innerHTML).toContain("Não configurado");
    (h.context.SUPABASE_CFG as { url: string }).url = "https://exemplo.supabase.co";
    h.call("openSettings");
    expect(h.rows[0]).toBe(row);
    expect(row.innerHTML).toContain("✅ Conectado");
    expect(h.rows).toHaveLength(2);
  });

  it("o botão Testar usa a classe com as cores dos dois temas, sem estilo no próprio botão", () => {
    const h = load();
    h.call("openSettings");
    const test = h.rows.find(r => r.id === "set-test-row")!;
    expect(test.innerHTML).toContain('<button class="set-test-btn" onclick="show(\'test-scr\')">Testar</button>');
    expect(test.innerHTML).not.toContain("style=");
  });
});

// ── Contraste, com os tokens do próprio game.css ──
function tokens(block: string): Record<string, string> {
  const body = new RegExp(`(^|\\n)${block.replace(".", "\\.")}\\{([^}]*)\\}`).exec(css)?.[2] ?? "";
  // #fff vira #ffffff.
  const full = (hex: string) => (hex.length === 4 ? "#" + [...hex.slice(1)].map(c => c + c).join("") : hex);
  return Object.fromEntries([...body.matchAll(/--([\w-]+):\s*(#[0-9a-fA-F]{6}\b|#[0-9a-fA-F]{3}\b)/g)].map(m => [m[1], full(m[2])]));
}
const light = tokens(":root");
const dark = { ...light, ...tokens(".dark") };

function declaredColor(selector: string, prop: string): string | undefined {
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const decls = [...css.matchAll(new RegExp(`(^|\\n)${esc}\\{([^}]*)\\}`, "g"))].map(m => m[2]);
  for (const d of decls.reverse()) {
    const v = new RegExp(`(^|;)${prop}:([^;]+)`).exec(d)?.[2].trim();
    if (v) return v;
  }
  return undefined;
}
// A cor que vale no tema: no escuro, a regra `.dark <seletor>` vence a de base.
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

describe("painel de Ajustes: contraste de 4,5:1 nos dois temas", () => {
  for (const theme of ["claro", "escuro"] as const) {
    const t = theme === "escuro" ? dark : light;
    const panel = colorIn(theme, ".settings-sheet", "background");

    it(`${theme}: títulos, subtítulos e valores dos controles deslizantes`, () => {
      expect(ratio(colorIn(theme, ".settings-sheet", "color"), panel)).toBeGreaterThanOrEqual(4.5);
      expect(ratio(colorIn(theme, ".settings-sheet .set-sub", "color"), panel)).toBeGreaterThanOrEqual(4.5);
      const rangeVal = (theme === "escuro" && declaredColor(".dark .settings-sheet .range-val", "color"))
        || declaredColor(".range-val", "color");
      const value = rangeVal!.replace(/var\(--([\w-]+)\)/, (_m, name) => t[name]);
      expect(ratio(value, panel)).toBeGreaterThanOrEqual(4.5);
    });

    it(`${theme}: botão Testar`, () => {
      expect(ratio(colorIn(theme, ".set-test-btn", "color"), colorIn(theme, ".set-test-btn", "background")))
        .toBeGreaterThanOrEqual(4.5);
    });
  }

  it("o modo claro segue com as cores de antes (dourado nos valores, azul no Testar)", () => {
    expect(declaredColor(".range-val", "color")).toBe("var(--gold-d)");
    expect(declaredColor(".set-test-btn", "color")).toBe("var(--blue)");
    expect(declaredColor(".set-test-btn", "background")).toBe("var(--blue-bg)");
  });
});
