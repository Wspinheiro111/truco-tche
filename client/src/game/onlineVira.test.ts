// A vira na mesa online (runtime clássico em client/public/game-runtime.js).
// O truco gaúcho do jogo tem manilhas fixas: a carta que o motor separa no começo da mão
// não muda a força de nenhuma outra. O Will pediu (2026-12-05) que a mesa não mostre essa
// carta, só na tela: o motor continua separando a carta e o estado continua levando `vira`.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { createGameState, dealHand, trucoValue } from "../../../shared/gameEngine";

const runtime = readFileSync(resolve(process.cwd(), "client/public/game-runtime.js"), "utf8");

type FakeEl = { style: { display: string }; textContent: string; children: unknown[] };
const el = (display: string): FakeEl => ({ style: { display }, textContent: "", children: [] });

// Trecho da mesa 1×1: do comentário da vira até o selo do Truco.
function runViraSnippet(state: Record<string, unknown>, nodes: Record<string, FakeEl>) {
  const start = runtime.indexOf("// ── Vira ──");
  const end = runtime.indexOf("// ── Truco badge ──", start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const context: Record<string, unknown> = {
    state,
    document: {
      getElementById: (id: string) => nodes[id] || null,
      createElement: () => el(""),
    },
    cimg: () => "/cards/3-Espadas.png",
  };
  vm.createContext(context);
  vm.runInContext(runtime.slice(start, end), context);
}

describe("vira na mesa online", () => {
  it("1×1: com vira no estado, a carta do meio da mesa fica escondida", () => {
    const nodes = { "og-vira-wrap": el("none"), "og-vira-card": el(""), "og-felt-vs": el("none") };
    runViraSnippet({ vira: { id: "3-Espadas", rank: 3, suit: "Espadas" } }, nodes);
    expect(nodes["og-vira-wrap"].style.display).toBe("none");
    expect(nodes["og-vira-card"].children).toHaveLength(0);
    expect(nodes["og-vira-card"].textContent).toBe("");
    // O ⚔ do pano segue como estava no markup (escondido).
    expect(nodes["og-felt-vs"].style.display).toBe("none");
  });

  it("1×1: se a vira estava à vista (tela aberta antes da atualização), ela some", () => {
    const nodes = { "og-vira-wrap": el("flex"), "og-vira-card": el(""), "og-felt-vs": el("none") };
    runViraSnippet({ vira: { id: "12-Ouros", rank: 12, suit: "Ouros" } }, nodes);
    expect(nodes["og-vira-wrap"].style.display).toBe("none");
  });

  it("duplas: o resumo da mesa não escreve mais \"Vira: …\"", () => {
    expect(runtime).not.toMatch(/`Vira: \$\{/);
    expect(runtime).toContain("vira.textContent = '';");
  });

  it("o motor continua igual: separa a vira e ela não muda a força das cartas", () => {
    const state = dealHand(createGameState(42));
    expect(state.vira).not.toBeNull();
    // A força vem só da carta: a mesma carta vale o mesmo com qualquer vira.
    expect(trucoValue(1, "Espadas")).toBe(14);
    expect(trucoValue(7, "Ouros")).toBe(11);
    expect(trucoValue(3, "Copas")).toBe(10);
  });
});
