/**
 * SÓ PARA TESTE LOCAL (não é usado pelo servidor real): sobe o servidor de desenvolvimento e abre, em outra
 * porta, um gancho que dá Flor a um assento de uma mesa de equipes (2×2 ou 3×3) antes da primeira jogada.
 * Serve ao teste de navegador de scripts/e2e-flor-equipes-browser.py, que precisa de um companheiro com Flor
 * fora da vez e não pode esperar o sorteio.
 *
 *   PORT=3001 RIG_PORT=3098 ... npx tsx scripts/dev-server-flor-rig.mts
 *   GET http://127.0.0.1:3098/rig?code=ABCD&seat=p4   (todos os outros assentos ficam sem Flor)
 */
import { createServer } from "node:http";
import { calcEnvido } from "../shared/gameEngine";
import { __teamRooms } from "../server/socketServer";

const SEM_FLOR = [["4-Ouros", "5-Bastos", "6-Espadas"], ["4-Copas", "3-Ouros", "7-Bastos"], ["10-Ouros", "11-Bastos", "12-Espadas"], ["4-Bastos", "5-Copas", "3-Espadas"], ["10-Copas", "11-Ouros", "12-Bastos"], ["7-Copas", "6-Bastos", "5-Espadas"]];
const FLOR = ["7-Ouros", "6-Ouros", "5-Ouros"];
const SUITS: Record<string, string> = {};

function card(id: string) {
  const [rank, suit] = id.split("-");
  // Mesma carta do baralho real, para ter tv e ev corretos.
  return (globalThis as any).__deck.find((c: any) => c.id === `${rank}-${suit}`);
}

createServer(async (req, res) => {
  const url = new URL(req.url || "/", "http://x");
  if (url.pathname !== "/rig") { res.statusCode = 404; return res.end(); }
  const room = __teamRooms.get(url.searchParams.get("code") || "");
  const seat = url.searchParams.get("seat") || "";
  if (!room?.state || !room.state.playerOrder.includes(seat as any)) { res.statusCode = 400; return res.end("sem mesa"); }
  const { makeDeck } = await import("../shared/gameEngine");
  (globalThis as any).__deck = makeDeck();
  const state = room.state;
  // Distribuição válida: nenhuma carta repetida entre os assentos (P3-FLOR-09).
  const all = [...FLOR, ...SEM_FLOR.slice(0, state.playerOrder.length - 1).flat()];
  if (new Set(all).size !== all.length) { res.statusCode = 500; return res.end("cartas duplicadas no rig"); }
  const hands: any = {}; const envidoPoints: any = {}; const hasFlor: any = {};
  let n = 0;
  for (const player of state.playerOrder) {
    const ids = player === seat ? FLOR : SEM_FLOR[n++ % SEM_FLOR.length];
    hands[player] = ids.map(card);
    const values = calcEnvido(hands[player]);
    envidoPoints[player] = values.pts;
    hasFlor[player] = values.hasFlor;
  }
  room.state = { ...state, hands, envidoPoints, hasFlor };
  res.end(JSON.stringify({ ok: true, hasFlor }));
}).listen(Number(process.env.RIG_PORT || 3098), "127.0.0.1");

await import("../server/_core/index");
void SUITS;
