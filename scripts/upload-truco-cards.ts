// As 40 cartas do Truco Meu Galo ficam no próprio site, em client/public/cartas, e o
// manifesto (client/src/game/cardsManifest.ts) aponta para /cartas/{naipe}-{número}.jpg.
// Este script antes enviava as cartas para o armazenamento externo e reescrevia o
// manifesto com endereços do CloudFront. Isso não é mais feito: agora ele só confere
// que as 40 cartas existem e que o manifesto aponta para elas. Não envia nem grava nada.
//
// Para trocar uma carta: substitua o arquivo em client/public/cartas com o mesmo nome
// e rode este script (pnpm tsx scripts/upload-truco-cards.ts).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();
const cardsDir = join(root, "client/public/cartas");
const manifest = readFileSync(join(root, "client/src/game/cardsManifest.ts"), "utf8");
const suits = ["ouros", "bastos", "espadas", "copas"];
const ranks = [1, 2, 3, 4, 5, 6, 7, 10, 11, 12];
const missing: string[] = [];
for (const suit of suits) for (const rank of ranks) {
  if (!existsSync(join(cardsDir, `${suit}-${rank}.jpg`))) missing.push(`${suit}-${rank}.jpg`);
}
if (missing.length) throw new Error(`Faltam cartas em client/public/cartas: ${missing.join(", ")}`);
// Baralho 2 (opcional, escolhido em Ajustes): as mesmas 40 cartas, com a mesma nomenclatura, em client/public/cartas2.
const cards2Dir = join(root, "client/public/cartas2");
const missing2: string[] = [];
for (const suit of suits) for (const rank of ranks) {
  if (!existsSync(join(cards2Dir, `${suit}-${rank}.jpg`))) missing2.push(`${suit}-${rank}.jpg`);
}
if (missing2.length) throw new Error(`Faltam cartas em client/public/cartas2: ${missing2.join(", ")}`);
if (/cloudfront|https?:\/\//i.test(manifest)) throw new Error("O manifesto das cartas aponta para fora do site; ele deve usar /cartas/...");
console.log(JSON.stringify({ cardCount: suits.length * ranks.length, cardsDir, manifest: "ok" }));
