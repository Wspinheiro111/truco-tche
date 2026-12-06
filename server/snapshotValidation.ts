/**
 * P3-23-27 (rodada 5 do PR #23). O que o servidor aceita como "estado de partida" ao confirmar uma
 * sala marcada (`storeDirty`) com o que o banco guarda.
 *
 * Uma propriedade `phase` do tipo texto não prova que a linha é um estado de partida: a releitura
 * só pode liberar a memória (e anunciar jogadas) se o conteúdo tem os campos e as invariantes
 * mínimos que o motor sempre grava. Não é uma validação completa do motor, e de propósito aceita
 * qualquer valor que um snapshot antigo VÁLIDO já teve (campos opcionais, placar além da meta,
 * qualquer fase do motor): só recusa o que nenhuma versão do servidor grava.
 *
 * P3-23-32 (rodada 6). Mais duas invariantes que toda versão do servidor sempre gravou:
 *  - o relógio da vez: `turnStartedAt` e `turnTimeoutMs` existem desde o primeiro snapshot (motor 1×1 e de
 *    equipes, desde a migração de 2026-08-13) e são números positivos. Numa fase em que a vez corre
 *    (jogo, negociações, entre mãos) eles são obrigatórios: sem eles o prazo da vez não tem como ser
 *    calculado. Na espera e no fim, se vierem, têm de ser válidos;
 *  - a situação da linha e a fase concordam nos DOIS sentidos: linha encerrada só com a partida
 *    encerrada, e linha ATIVA nunca com a partida encerrada (toda gravação deriva a situação da fase).
 *
 * Devolve o motivo (texto, para o log e os testes) ou `null` quando o conteúdo é aceito.
 */

export type StoredKind = "1v1" | "team";

const PHASES = new Set(["waiting", "playing", "truco_neg", "envido_neg", "flor_neg", "game_over", "between_hands"]);
/** As fases em que a vez corre: o relógio da vez é obrigatório. */
const CLOCKED_PHASES = new Set(["playing", "truco_neg", "envido_neg", "flor_neg", "between_hands"]);
const MAX_HAND = 3;
const MAX_SCORE = 999;
const TEAM_MODES: Record<string, number> = { "2v2": 4, "3v3": 6 };

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const isScore = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_SCORE;
const isCard = (value: unknown) => isObject(value) && typeof value.id === "string" && typeof value.rank === "number" && typeof value.suit === "string";

function handsProblem(hands: unknown, seats: string[]): string | null {
  if (!isObject(hands)) return "mãos ausentes";
  for (const seat of seats) {
    const hand = hands[seat];
    if (!Array.isArray(hand)) return `mão de ${seat} ausente`;
    if (hand.length > MAX_HAND) return `mão de ${seat} com ${hand.length} cartas`;
    if (!hand.every(isCard)) return `mão de ${seat} com carta inválida`;
  }
  return null;
}

export function storedStateProblem(value: unknown, expected?: StoredKind, status?: string): string | null {
  if (!isObject(value)) return "não é um objeto";
  const kind: StoredKind = value.kind === "team" ? "team" : "1v1";
  if (value.kind !== undefined && value.kind !== "team") return "tipo de partida desconhecido";
  if (expected && kind !== expected) return `tipo de partida ${kind} numa sala ${expected}`;
  if (typeof value.phase !== "string" || !PHASES.has(value.phase)) return "fase desconhecida";
  const over = value.phase === "game_over";

  let seats: string[];
  let sides: string[];
  if (kind === "team") {
    const count = typeof value.mode === "string" ? TEAM_MODES[value.mode] : undefined;
    if (!count) return "modo de equipes desconhecido";
    if (!Array.isArray(value.playerOrder) || value.playerOrder.length !== count || new Set(value.playerOrder).size !== count) return "ordem de jogadores inválida";
    if (!value.playerOrder.every(seat => typeof seat === "string" && /^p[1-6]$/.test(seat))) return "assento inválido";
    seats = value.playerOrder as string[];
    sides = ["A", "B"];
    if (!isObject(value.teams) || !seats.every(seat => (value.teams as Record<string, unknown>)[seat] === "A" || (value.teams as Record<string, unknown>)[seat] === "B")) return "equipes inválidas";
  } else {
    seats = ["p1", "p2"];
    sides = ["p1", "p2"];
  }

  if (typeof value.turn !== "string" || !seats.includes(value.turn)) return "vez de um assento inexistente";
  if (!isObject(value.score) || !sides.every(side => isScore((value.score as Record<string, unknown>)[side]))) return "placar inválido";
  const handsIssue = handsProblem(value.hands, seats);
  if (handsIssue) return handsIssue;
  if (!Array.isArray(value.table)) return "mesa ausente";
  if (!value.table.every(entry => isObject(entry) && isCard(entry.card) && typeof entry.player === "string" && seats.includes(entry.player))) return "mesa com jogada inválida";
  if (!Array.isArray(value.roundWins)) return "vazas ausentes";
  if (!value.roundWins.every(result => typeof result === "string" && (result === "draw" || sides.includes(result)))) return "vaza inválida";
  if (typeof value.trucoLevel !== "number" || !Number.isInteger(value.trucoLevel) || value.trucoLevel < 1 || value.trucoLevel > 4) return "nível do Truco inválido";
  for (const field of ["turnStartedAt", "turnTimeoutMs"] as const) {
    if (value[field] === undefined || value[field] === null) {
      if (CLOCKED_PHASES.has(value.phase)) return `${field} ausente numa partida em andamento`;
      // P3-23-33 (rodada 7): fora da vez (espera e fim), só a AUSÊNCIA do campo é opcional (snapshots antigos sem
      // o relógio). Nenhuma versão do motor grava o relógio como null: null explícito é recusado.
      if (value[field] === null) return `${field} inválido`;
      continue;
    }
    if (typeof value[field] !== "number" || !Number.isFinite(value[field] as number) || (value[field] as number) <= 0) return `${field} inválido`;
  }

  // Encerramento: com a partida encerrada há um vencedor do lado certo; sem ela, não há.
  if (over) {
    if (typeof value.winner !== "string" || !sides.includes(value.winner)) return "partida encerrada sem vencedor";
  } else if (value.winner !== null && value.winner !== undefined) {
    return "vencedor numa partida em andamento";
  }
  if (status === "finished" && !over) return "linha encerrada com a partida em andamento";
  if (status === "active" && over) return "linha ativa com a partida encerrada";
  return null;
}
