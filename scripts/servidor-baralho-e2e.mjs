// Servidor só para testes de navegador com mãos combinadas (PR #28, rodada 3). Gera dist/index-e2e.js
// com o mesmo comando de build do servidor, trocando apenas makeDeckSecure por uma versão que, com
// E2E_DECK_ORDER (lista de ids de carta, em JSON), põe essas cartas no topo do baralho, na ordem dada,
// e o resto embaralhado. Sem a variável, o baralho é o de sempre. Nada disso entra no build normal.
// Uso: node scripts/servidor-baralho-e2e.mjs && E2E_DECK_ORDER='["1-Espadas",...]' node dist/index-e2e.js
import { build } from "esbuild";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const engine = resolve("shared/gameEngine.ts");
const original = "export function makeDeckSecure(): Card[] {";
const rigged = `export function makeDeckSecure(): Card[] {
  const order: string[] = process.env.E2E_DECK_ORDER ? JSON.parse(process.env.E2E_DECK_ORDER) : [];
  if (order.length) {
    const deck = makeDeckSecureOriginal();
    const top = order.map(id => deck.find(card => card.id === id)!);
    if (top.some(card => !card)) throw new Error("E2E_DECK_ORDER com carta inexistente");
    return [...top, ...deck.filter(card => !order.includes(card.id))];
  }
  return makeDeckSecureOriginal();
}
function makeDeckSecureOriginal(): Card[] {`;

await build({
  entryPoints: ["server/_core/index.ts"], platform: "node", packages: "external", bundle: true, format: "esm",
  outfile: "dist/index-e2e.js",
  plugins: [{
    name: "baralho-e2e",
    setup(b) {
      b.onLoad({ filter: /shared[\\/]gameEngine\.ts$/ }, () => {
        const source = readFileSync(engine, "utf8");
        if (!source.includes(original)) throw new Error("makeDeckSecure não encontrado");
        return { contents: source.replace(original, rigged), loader: "ts" };
      });
    },
  }],
});
console.log("dist/index-e2e.js pronto");
