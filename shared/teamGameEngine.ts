import {
  type Card,
  type ShowdownEntry,
  calcEnvido,
  envidoProofCards,
  originalHandForProof,
  envidoStake,
  faltaEnvidoValue,
  type FoldReveal,
  getEnvidoBet,
  getEnvidoRefusalPoints,
  getFlorBet,
  getFlorRefusalPoints,
  GameRuleError,
  handIsOver,
  makeDeckSecure,
  nextEnvidoActions,
  nextFlorActions,
  TRUCO_POINTS,
  TURN_TIMEOUT_MS,
  trucoClosedEnvido,
} from "./gameEngine";

export type Team = "A" | "B";
export type TeamPlayer = "p1" | "p2" | "p3" | "p4" | "p5" | "p6";
export type TeamMode = "2v2" | "3v3";
export type TeamPhase = "waiting" | "playing" | "truco_neg" | "envido_neg" | "flor_neg" | "game_over" | "between_hands";
export type TeamRoundResult = Team | "draw";

export type TeamTableEntry = { card: Card; player: TeamPlayer; team: Team };
export type TeamPlayResult = {
  state: TeamGameState;
  completedTrick?: TeamTableEntry[];
  roundResult?: TeamRoundResult;
  handWinner?: Team;
  gameWinner?: Team;
};

export interface TeamGameState {
  kind: "team";
  mode: TeamMode;
  teamSize: 2 | 3;
  playerOrder: TeamPlayer[];
  teams: Record<TeamPlayer, Team>;
  phase: TeamPhase;
  turn: TeamPlayer;
  mano: TeamPlayer;
  handMano: TeamPlayer;
  score: Record<Team, number>;
  target: number;
  hands: Record<TeamPlayer, Card[]>;
  table: TeamTableEntry[];
  roundWins: TeamRoundResult[];
  lastTrick?: { cards: TeamTableEntry[]; result: TeamRoundResult; winningPlayer: TeamPlayer | null };
  trucoLevel: number;
  trucoCaller: TeamPlayer | null;
  trucoResumeTurn?: TeamPlayer;
  /** O Envido foi pedido em resposta ao 1º Truco pendente: resolvido o Envido, volta a pergunta do Truco. */
  trucoPendingEnvido?: boolean;
  lastTrucoCaller: TeamPlayer | null;
  envidoChain: string[];
  envidoBet: number;
  envidoCaller: TeamPlayer | null;
  envidoResolved: boolean;
  envidoPoints: Record<TeamPlayer, number>;
  hasFlor: Record<TeamPlayer, boolean>;
  florChain: string[];
  florBet: number;
  florCaller: TeamPlayer | null;
  /** Assento que respondia ao Truco quando a Flor foi cantada: a Flor resolvida devolve a pergunta a ele. */
  florResumeTurn?: TeamPlayer | null;
  /** Cartas a mostrar no fim da mão (só o servidor tem até lá). Estados gravados antes não têm o campo. */
  showdown?: ShowdownEntry<TeamPlayer>[];
  playedFirst: Record<TeamPlayer, boolean>;
  winner: Team | null;
  seed: number;
  vira: Card | null;
  turnStartedAt: number;
  turnTimeoutMs: number;
}

export function getTeamModeConfig(mode: TeamMode) {
  return { teamSize: mode === "2v2" ? 2 : 3, playerCount: mode === "2v2" ? 4 : 6, target: 24 } as const;
}

export function teamForSeat(seat: number): Team {
  return seat % 2 === 1 ? "A" : "B";
}

function slotsFor(mode: TeamMode): TeamPlayer[] {
  const count = getTeamModeConfig(mode).playerCount;
  return Array.from({ length: count }, (_, index) => `p${index + 1}` as TeamPlayer);
}

function emptyRecord<T>(slots: TeamPlayer[], value: T): Record<TeamPlayer, T> {
  return Object.fromEntries(slots.map(slot => [slot, value])) as Record<TeamPlayer, T>;
}

function nextPlayer(state: TeamGameState, player: TeamPlayer): TeamPlayer {
  const index = state.playerOrder.indexOf(player);
  return state.playerOrder[(index + 1) % state.playerOrder.length];
}

function firstOpponent(state: TeamGameState, player: TeamPlayer): TeamPlayer {
  let candidate = nextPlayer(state, player);
  while (state.teams[candidate] === state.teams[player]) candidate = nextPlayer(state, candidate);
  return candidate;
}

// O melhor envido de uma equipe (o servidor manda os das duas equipes no Quero).
// Os pontos de flor nunca entram na apuração do Envido (P3-070-03): quem tem flor fica sempre de fora, sem exceção
// nem retorno ao "todos". Equipe sem ninguém sem flor não tem Envido (-1); aceitar nesse estado é recusado.
function envidoPlayers(state: TeamGameState, team: Team): TeamPlayer[] {
  return state.playerOrder.filter(player => state.teams[player] === team && !state.hasFlor[player]);
}

export function bestTeamPoint(state: TeamGameState, team: Team): number {
  const players = envidoPlayers(state, team);
  return players.length ? Math.max(...players.map(player => state.envidoPoints[player])) : -1;
}

function bestTeamFlorPoint(state: TeamGameState, team: Team): number {
  const withFlor = state.playerOrder.filter(player => state.teams[player] === team && state.hasFlor[player]);
  return withFlor.length ? Math.max(...withFlor.map(player => state.envidoPoints[player])) : -1;
}

// Quem da equipe tem os pontos que valem: o primeiro, na ordem da mesa, com o maior valor.
function bestPlayerOf(state: TeamGameState, team: Team): TeamPlayer | null {
  let best: TeamPlayer | null = null;
  const candidates = envidoPlayers(state, team);
  for (const player of state.playerOrder) {
    if (!candidates.includes(player)) continue;
    if (!best || state.envidoPoints[player] > state.envidoPoints[best]) best = player;
  }
  return best;
}

function showdownOf(state: TeamGameState, player: TeamPlayer, kind: "envido" | "flor"): ShowdownEntry<TeamPlayer> {
  // P2-064-01/02: a comprovação usa a mão original (as cartas que restam e a que o jogador já pôs na 1ª vaza).
  return { player, kind, points: state.envidoPoints[player], cards: envidoProofCards(originalHandForProof(state.hands[player], state.table, player)) };
}

function teamHasFlor(state: TeamGameState, team: Team): boolean {
  return state.playerOrder.some(player => state.teams[player] === team && state.hasFlor[player]);
}

function allPlayedFirst(state: TeamGameState): boolean {
  return state.playerOrder.some(player => state.playedFirst[player]);
}

/**
 * Envido e Flor de um jogador nas equipes (pedido de 2026-12-14, em todos os modos): na 1a rodada, até ele jogar a
 * PRÓPRIA primeira carta, mesmo que outros da mesa já tenham jogado.
 */
export function canTeamPlayerSing(state: TeamGameState, player: TeamPlayer): boolean {
  return state.roundWins.length === 0 && !state.playedFirst[player];
}

/** Envido resolvido: com o 1º Truco pendente por baixo, volta a pergunta do Truco; senão segue o jogo. */
function teamAfterEnvido(state: TeamGameState): Partial<TeamGameState> {
  if (state.trucoPendingEnvido && state.trucoCaller) {
    return { phase: "truco_neg", trucoPendingEnvido: false, turn: firstOpponent(state, state.trucoCaller) };
  }
  return { phase: "playing", turn: teamTurnAfterSong(state) };
}

/** Depois de resolvido um Envido ou uma Flor, joga o próximo depois da última carta da mesa (ou o mão, mesa vazia). */
function teamTurnAfterSong(state: TeamGameState): TeamPlayer {
  const last = state.table[state.table.length - 1];
  return last ? nextPlayer(state, last.player) : state.handMano;
}

function teamOfHandMano(state: TeamGameState): Team {
  return state.teams[state.handMano];
}

export function createTeamGameState(mode: TeamMode, seed = Date.now()): TeamGameState {
  const { teamSize, target } = getTeamModeConfig(mode);
  const playerOrder = slotsFor(mode);
  const teams = Object.fromEntries(playerOrder.map((player, index) => [player, teamForSeat(index + 1)])) as Record<TeamPlayer, Team>;
  return {
    kind: "team", mode, teamSize, playerOrder, teams,
    phase: "waiting", turn: "p1", mano: "p1", handMano: "p1",
    score: { A: 0, B: 0 }, target,
    hands: emptyRecord(playerOrder, []), table: [], roundWins: [],
    trucoLevel: 1, trucoCaller: null, lastTrucoCaller: null,
    envidoChain: [], envidoBet: 0, envidoCaller: null, envidoResolved: false, trucoPendingEnvido: false,
    envidoPoints: emptyRecord(playerOrder, 0), hasFlor: emptyRecord(playerOrder, false),
    florChain: [], florBet: 0, florCaller: null, showdown: [],
    playedFirst: emptyRecord(playerOrder, false), winner: null, seed, vira: null,
    turnStartedAt: Date.now(), turnTimeoutMs: TURN_TIMEOUT_MS,
  };
}

/** `deck` só é passado por testes de regras; as partidas usam makeDeckSecure(). */
export function dealTeamHand(state: TeamGameState, deck: Card[] = makeDeckSecure()): TeamGameState {
  deck = [...deck];
  const hands = emptyRecord<Card[]>(state.playerOrder, []);
  const envidoPoints = emptyRecord(state.playerOrder, 0);
  const hasFlor = emptyRecord(state.playerOrder, false);
  for (const player of state.playerOrder) {
    const hand = deck.splice(0, 3);
    hands[player] = hand;
    const values = calcEnvido(hand);
    envidoPoints[player] = values.pts;
    hasFlor[player] = values.hasFlor;
  }
  const vira = deck.shift() ?? null;
  const handMano = state.mano;
  return {
    ...state, phase: "playing", hands, envidoPoints, hasFlor, vira,
    handMano, mano: nextPlayer(state, handMano), turn: handMano,
    table: [], roundWins: [], trucoLevel: 1, trucoCaller: null, lastTrucoCaller: null,
    envidoChain: [], envidoBet: 0, envidoCaller: null, envidoResolved: false, trucoPendingEnvido: false,
    florChain: [], florBet: 0, florCaller: null, florResumeTurn: null, showdown: [], playedFirst: emptyRecord(state.playerOrder, false),
    turnStartedAt: Date.now(),
  };
}

export function resolveTeamRound(table: TeamTableEntry[]): { result: TeamRoundResult; winningPlayer: TeamPlayer | null } {
  if (!table.length) throw new GameRuleError("No cards on table");
  const strongest = Math.max(...table.map(entry => entry.card.tv));
  const strongestEntries = table.filter(entry => entry.card.tv === strongest);
  const teams = new Set(strongestEntries.map(entry => entry.team));
  if (teams.size !== 1) return { result: "draw", winningPlayer: null };
  return { result: strongestEntries[0].team, winningPlayer: strongestEntries[0].player };
}

export function determineTeamHandWinner(roundWins: TeamRoundResult[], manoTeam: Team): Team | null {
  const aWins = roundWins.filter(result => result === "A").length;
  const bWins = roundWins.filter(result => result === "B").length;
  if (aWins >= 2) return "A";
  if (bWins >= 2) return "B";
  if (roundWins.length >= 3) {
    if (aWins !== bWins) return aWins > bWins ? "A" : "B";
    // 1 a 1 com a 3ª empatada: vence quem ganhou a 1ª; tudo empatado: mano
    const first = roundWins[0];
    return first === "A" || first === "B" ? first : manoTeam;
  }
  if (roundWins.length === 2 && roundWins.includes("draw")) {
    if (roundWins.includes("A")) return "A";
    if (roundWins.includes("B")) return "B";
  }
  return null;
}

export function playTeamCard(state: TeamGameState, player: TeamPlayer, cardId: string): TeamPlayResult {
  if (state.phase !== "playing" || state.turn !== player) throw new GameRuleError(`Not ${player}'s turn`);
  const index = state.hands[player].findIndex(card => card.id === cardId);
  if (index < 0) throw new GameRuleError("Card not in hand");
  if (state.table.some(entry => entry.player === player)) throw new GameRuleError("Player already played this trick");
  const card = state.hands[player][index];
  const hands = { ...state.hands, [player]: state.hands[player].filter((_, cardIndex) => cardIndex !== index) };
  const table = [...state.table, { card, player, team: state.teams[player] }];
  const next = { ...state, hands, table, playedFirst: { ...state.playedFirst, [player]: true }, turnStartedAt: Date.now() };
  if (table.length < state.playerOrder.length) return { state: { ...next, turn: nextPlayer(state, player) } };

  const resolved = resolveTeamRound(table);
  const roundWins = [...state.roundWins, resolved.result];
  const lastTrick = { cards: table, ...resolved };
  const handWinner = determineTeamHandWinner(roundWins, teamOfHandMano(state));
  if (handWinner) {
    const score = { ...state.score, [handWinner]: state.score[handWinner] + TRUCO_POINTS[state.trucoLevel] };
    const gameWinner = score[handWinner] >= state.target ? handWinner : undefined;
    return {
      state: { ...next, score, roundWins, lastTrick, phase: gameWinner ? "game_over" : "between_hands", winner: gameWinner ?? null },
      completedTrick: table, roundResult: resolved.result, handWinner, gameWinner,
    };
  }
  const leader = resolved.winningPlayer ?? state.handMano;
  return {
    state: { ...next, table: [], roundWins, lastTrick, turn: leader, playedFirst: emptyRecord(state.playerOrder, false) },
    completedTrick: table, roundResult: resolved.result,
  };
}

function assertCallTurn(state: TeamGameState, player: TeamPlayer) {
  if (state.phase !== "playing" || state.turn !== player) throw new GameRuleError(`Not ${player}'s turn`);
}

function scoreTeam(state: TeamGameState, team: Team, points: number, patch: Partial<TeamGameState> = {}) {
  const score = { ...state.score, [team]: state.score[team] + points };
  const gameWinner = score[team] >= state.target ? team : undefined;
  const phase: TeamPhase = gameWinner ? "game_over" : (patch.phase ?? state.phase);
  return { state: { ...state, ...patch, score, phase, winner: gameWinner ?? null, turnStartedAt: Date.now() }, gameWinner };
}

function requestTeamTruco(state: TeamGameState, caller: TeamPlayer): TeamGameState {
  if (state.trucoLevel >= 4 || (state.lastTrucoCaller && state.teams[state.lastTrucoCaller] === state.teams[caller])) {
    throw new GameRuleError("Invalid truco raise");
  }
  return {
    ...state,
    phase: "truco_neg",
    trucoLevel: state.trucoLevel + 1,
    trucoCaller: caller,
    lastTrucoCaller: caller,
    turn: firstOpponent(state, caller),
    turnStartedAt: Date.now(),
  };
}

export function callTeamTruco(state: TeamGameState, caller: TeamPlayer): TeamGameState {
  assertCallTurn(state, caller);
  return requestTeamTruco({ ...state, trucoResumeTurn: state.turn }, caller);
}

export function raiseTeamTruco(state: TeamGameState, responder: TeamPlayer): TeamGameState {
  if (state.phase !== "truco_neg" || state.turn !== responder) throw new GameRuleError("No truco to raise on this turn");
  return requestTeamTruco(state, responder);
}

export function acceptTeamTruco(state: TeamGameState, responder: TeamPlayer): TeamGameState {
  if (state.phase !== "truco_neg" || !state.trucoCaller || state.teams[responder] === state.teams[state.trucoCaller]) throw new GameRuleError("No opposing truco to accept");
  return { ...state, phase: "playing", turn: state.trucoResumeTurn ?? state.trucoCaller, turnStartedAt: Date.now() };
}

/**
 * "Não quero" ao Truco pendente. Em duplas e trios paga exatamente o que o Correr pagaria na mesma situação
 * (`teamFoldPoints`): o maior entre o último Truco aceito e 2 enquanto a chance de Envido está aberta, nunca a soma.
 *
 * Alteração pontual da recusa histórica (PR #59, P2-059-03, pedida na rodada de encerramento do GPT de 14/12): só muda o
 * primeiro Truco pendente antes da primeira carta, com o Envido ainda possível. Ali "Não quero" valia 1 e agora vale
 * 2, como o Correr; com o Envido já resolvido, depois da primeira carta, com Retruco ou com Vale Quatro pendentes,
 * os valores são os de sempre (1, 2 e 3). O 1×1 não passa por aqui e fica como estava.
 */
export function refuseTeamTruco(state: TeamGameState, responder: TeamPlayer) {
  if (state.phase !== "truco_neg" || !state.trucoCaller || state.teams[responder] === state.teams[state.trucoCaller]) throw new GameRuleError("No opposing truco to refuse");
  const winner = state.teams[state.trucoCaller];
  const points = teamFoldPoints(state);
  return { ...scoreTeam(state, winner, points, { phase: "between_hands" }), handWinner: winner, points };
}

export function callTeamEnvido(state: TeamGameState, caller: TeamPlayer, action: string): TeamGameState {
  // A equipe que responde ao envido também pode subir (envido-envido, real envido, falta envido).
  const raising = state.phase === "envido_neg";
  if (raising) {
    if (!state.envidoCaller || state.teams[caller] === state.teams[state.envidoCaller]) throw new GameRuleError("No opposing envido to raise");
  } else if (state.phase === "truco_neg" && state.trucoCaller) {
    // Will (16/12): quem responde ao 1º Truco pode pedir Envido antes de responder; a equipe que pediu o Truco não.
    if (state.teams[caller] === state.teams[state.trucoCaller]) throw new GameRuleError("Only the team answering the truco can call envido");
  } else assertCallTurn(state, caller);
  // Quem tem flor canta a flor, não o envido. Só a flor de quem pede conta aqui: nem a dos adversários nem a
  // do parceiro (W9, 06/12: privacidade também entre parceiros) pode tornar o Envido indisponível.
  // Quem tem flor também não sobe o envido do adversário: responde com a flor, clicando nela.
  if (!raising && trucoClosedEnvido(state.phase, state.trucoLevel)) throw new GameRuleError("Envido is closed: truco was accepted first");
  if (state.envidoResolved || (raising ? state.roundWins.length > 0 : !canTeamPlayerSing(state, caller)) || state.hasFlor[caller]) throw new GameRuleError("Envido unavailable");
  if (!nextEnvidoActions(raising ? state.envidoChain : []).includes(action)) throw new GameRuleError("Invalid envido action");
  // A Flor nunca sai sozinha (Will, 15/12): o Envido fica pendente e quem tem flor na equipe que responde a canta clicando.
  const chain = [...state.envidoChain, action];
  const bet = getEnvidoBet(chain);
  return { ...state, phase: "envido_neg", trucoPendingEnvido: state.phase === "truco_neg" ? true : state.trucoPendingEnvido, envidoChain: chain, envidoBet: bet === -1 ? faltaEnvidoValue(state.score.A, state.score.B, state.target) : bet, envidoCaller: caller, turn: firstOpponent(state, caller), turnStartedAt: Date.now() };
}

export function acceptTeamEnvido(state: TeamGameState, responder: TeamPlayer) {
  if (state.phase !== "envido_neg" || !state.envidoCaller || state.teams[responder] === state.teams[state.envidoCaller]) throw new GameRuleError("No opposing envido to accept");
  // Regra individual (Will): quem tem flor não aceita o envido (responde com a flor, que o encobre, ou recusa). Vale só
  // para quem tem a flor: o aceite de um companheiro sem flor é dele e não revela nada sobre a mão dos outros (P2-070-01).
  if (state.hasFlor[responder]) throw new GameRuleError("Flor has priority over envido: answer with flor");
  // Os pontos de flor jamais entram no Envido: sem ninguém sem flor numa das equipes não há Envido a apurar.
  if (envidoPlayers(state, "A").length === 0 || envidoPlayers(state, "B").length === 0) throw new GameRuleError("Envido unavailable");
  const aPoints = bestTeamPoint(state, "A"); const bPoints = bestTeamPoint(state, "B");
  const winner: Team = aPoints === bPoints ? teamOfHandMano(state) : aPoints > bPoints ? "A" : "B";
  // Falta envido: vale o que falta ao placar mais alto para a meta, não importa qual equipe ganhe.
  const points = envidoStake(state.envidoChain, state.envidoBet, state.score.A, state.score.B, state.target);
  // Só quem ganhou mostra as cartas: o jogador da equipe vencedora com os pontos que valeram.
  const shown = bestPlayerOf(state, winner)!;
  // P3-055-05: o valor aceito fica guardado; depois de resolvido, a vista mostra esse valor, não um recálculo.
  const result = scoreTeam(state, winner, points, { envidoBet: points, envidoResolved: true, showdown: [showdownOf(state, shown, "envido")], ...teamAfterEnvido(state) });
  return { ...result, envidoWinner: winner, points };
}

export function refuseTeamEnvido(state: TeamGameState, responder: TeamPlayer) {
  if (state.phase !== "envido_neg" || !state.envidoCaller || state.teams[responder] === state.teams[state.envidoCaller]) throw new GameRuleError("No opposing envido to refuse");
  const winner = state.teams[state.envidoCaller]; const points = getEnvidoRefusalPoints(state.envidoChain);
  return { ...scoreTeam(state, winner, points, { envidoResolved: true, ...teamAfterEnvido(state) }), points };
}

/**
 * Flor nas equipes, como no 1×1: vale como resposta ao Truco e ao Envido (qualquer um da equipe que
 * responde e tem Flor), e contra uma equipe SEM Flor os pontos vão sozinhos para quem cantou.
 */
/**
 * Quem pode responder ao Truco ou ao Envido com Flor (rodada 2, P2-FLOR-01). Uma só regra, usada pelo
 * motor e mandada pronta ao jogador (`canFlorAnswer`): com o Truco ou o Envido da equipe adversária na mesa,
 * QUALQUER integrante da equipe que responde e tem Flor pode cantá-la (como qualquer integrante dela já
 * pode aceitar ou recusar). Quem tem Flor não aceita nem sobe o Envido, só canta a Flor ou recusa; o companheiro sem Flor
 * decide por si (aceitar ou subir encerra o Envido e a Flor do outro fica sem uso, sem nada a revelar). Não vale com o Envido resolvido, com a primeira
 * carta jogada ou com uma Flor já cantada na mão.
 */
export function canTeamFlorAnswer(state: TeamGameState, player: TeamPlayer): boolean {
  const caller = state.phase === "truco_neg" ? state.trucoCaller : state.phase === "envido_neg" ? state.envidoCaller : null;
  if (!caller || state.teams[caller] === state.teams[player]) return false;
  // Ao Envido responde-se com a flor mesmo depois da própria primeira carta (o pé pede o envido depois da carta do mão).
  const canSing = state.phase === "envido_neg" ? state.roundWins.length === 0 : canTeamPlayerSing(state, player);
  return Boolean(state.hasFlor[player]) && canSing && !state.envidoResolved && state.florChain.length === 0;
}

/**
 * Flor nas equipes, como no 1×1: vale como resposta ao Truco e ao Envido (ver canTeamFlorAnswer), e contra
 * uma equipe SEM Flor os pontos vão sozinhos para quem cantou.
 */
export function callTeamFlor(state: TeamGameState, caller: TeamPlayer, action: string): TeamGameState {
  return singTeamFlor(state, caller, action);
}

/** A flor nunca sai sozinha (Will, 15/12). Como resposta ao Envido vale mesmo depois da própria primeira carta. */
function singTeamFlor(state: TeamGameState, caller: TeamPlayer, action: string): TeamGameState {
  const initial = state.phase === "playing"; const counter = state.phase === "flor_neg";
  const trucoAnswer = state.phase === "truco_neg"; const envidoAnswer = state.phase === "envido_neg";
  if (!initial && !counter && !trucoAnswer && !envidoAnswer) throw new GameRuleError("Flor unavailable");
  if (initial && state.turn !== caller) throw new GameRuleError("Flor unavailable");
  if ((trucoAnswer || envidoAnswer) && !canTeamFlorAnswer(state, caller)) throw new GameRuleError("Flor unavailable");
  // Flor já resolvida nesta mão não volta a ser cantada.
  if (!state.hasFlor[caller] || (counter || envidoAnswer ? state.roundWins.length > 0 : !canTeamPlayerSing(state, caller)) || state.envidoResolved) throw new GameRuleError("Flor unavailable");
  if (counter && (!state.florCaller || state.teams[state.florCaller] === state.teams[caller])) throw new GameRuleError("Invalid flor action");
  // Mesma ordem do 1x1: flor, contra flor, contra flor e o resto, e nada depois.
  if (!nextFlorActions(counter ? state.florChain : []).includes(action) || (!counter && state.florChain.length > 0)) throw new GameRuleError("Invalid flor action");
  const chain = [...state.florChain, action]; const bet = getFlorBet(chain);
  const next: TeamGameState = { ...state, ...(envidoAnswer && { envidoChain: [], envidoBet: 0, envidoCaller: null, trucoPendingEnvido: false }), phase: "flor_neg", florChain: chain, florBet: bet === -1 ? state.target : bet, florCaller: caller, florResumeTurn: trucoAnswer ? state.turn : envidoAnswer && state.trucoPendingEnvido && state.trucoCaller ? firstOpponent(state, state.trucoCaller) : state.florResumeTurn ?? null, turn: firstOpponent(state, caller), turnStartedAt: Date.now() };
  // Flor contra uma equipe sem flor vale 3 na hora, sem Quero nem Não quero (jogo real, W9). Vale também como resposta
  // ao Truco: acceptTeamFlor devolve a pergunta do Truco (florResumeTurn).
  if (!counter && !teamHasFlor(state, state.teams[caller] === "A" ? "B" : "A")) return acceptTeamFlor(next, next.turn).state;
  return next;
}

// Quem recebe o pedido de Flor: toda a equipe adversária de quem cantou. A vez pública fica com o
// primeiro adversário (como sempre), para a outra equipe não deduzir pela vez quem tem flor; qualquer
// adversário pode responder (canTeamPlayerAct) e só quem tem flor pode subir (callTeamFlor).
export function teamFlorResponders(state: TeamGameState): TeamPlayer[] {
  if (state.phase !== "flor_neg" || !state.florCaller) return [];
  return state.playerOrder.filter(player => state.teams[player] !== state.teams[state.florCaller!]);
}

export function acceptTeamFlor(state: TeamGameState, responder: TeamPlayer) {
  if (state.phase !== "flor_neg" || !state.florCaller || state.teams[responder] === state.teams[state.florCaller]) throw new GameRuleError("No opposing flor to accept");
  // Só conta quem tem flor: equipe sem flor perde a flor, e o envido de um parceiro sem flor não entra.
  const a = bestTeamFlorPoint(state, "A"); const b = bestTeamFlorPoint(state, "B"); const winner: Team = a === b ? teamOfHandMano(state) : a > b ? "A" : "B";
  // Contra flor e o resto ganha a partida: a equipe vencedora leva só o que falta para a meta.
  const points = getFlorBet(state.florChain) === -1 ? Math.max(0, state.target - state.score[winner]) : state.florBet;
  // Flor aceita (ou que vale direto): todos os que têm flor mostram as 3 cartas (P2-028-R5-01), na ordem da
  // mesa. O vencedor e os pontos seguem pela melhor flor de cada equipe (bestTeamFlorPoint).
  // A Flor encobre o Envido da mão (envidoResolved) e, se respondia ao Truco, devolve a pergunta (florResumeTurn).
  const showdown = state.playerOrder.filter(p => state.hasFlor[p]).map(p => showdownOf(state, p, "flor"));
  return { ...scoreTeam(state, winner, points, { envidoResolved: true, showdown, phase: state.florResumeTurn ? "truco_neg" : "playing", turn: state.florResumeTurn ?? teamTurnAfterSong(state), florResumeTurn: null }), florWinner: winner, points };
}

export function refuseTeamFlor(state: TeamGameState, responder: TeamPlayer) {
  if (state.phase !== "flor_neg" || !state.florCaller || state.teams[responder] === state.teams[state.florCaller]) throw new GameRuleError("No opposing flor to refuse");
  // À flor não se diz Não quero: quem tem flor quer, ou sobe (W9).
  if (state.florChain.length < 2) throw new GameRuleError("Flor cannot be refused");
  const winner = state.teams[state.florCaller]; const points = getFlorRefusalPoints(state.florChain);
  return { ...scoreTeam(state, winner, points, { envidoResolved: true, phase: state.florResumeTurn ? "truco_neg" : "playing", turn: state.florResumeTurn ?? teamTurnAfterSong(state), florResumeTurn: null }), points };
}

// ── Correr (fold) nas equipes ──
// Mesma regra do 1x1 (foldPoints do motor): o último Truco aceito é o piso; enquanto a chance de Envido está
// aberta (ninguém jogou carta na primeira rodada e o Envido não foi resolvido), correr vale 2. O maior dos dois
// manda, nunca a soma. Qualquer integrante da equipe pode correr a qualquer momento da mão, mesmo fora da vez,
// com a mão em jogo ou com um Truco esperando resposta. Com um Envido ou uma Flor esperando resposta, primeiro se
// responde: correr ali entregaria só o valor da mão e apagaria o Envido ou a Flor pendente (PR #59, achado do Codex).
const FOLD_PHASES: TeamPhase[] = ["playing", "truco_neg"];
const SONG_PENDING_PHASES: TeamPhase[] = ["envido_neg", "flor_neg"];

/** Antes da primeira carta da mão: nenhuma rodada ganha e ninguém jogou na rodada em curso. */
function isBeforeFirstTeamCard(state: TeamGameState): boolean {
  return state.roundWins.length === 0 && !allPlayedFirst(state);
}

export function teamEnvidoChanceOpen(state: TeamGameState): boolean {
  return (state.phase === "playing" || state.phase === "truco_neg") && !state.envidoResolved
    && !trucoClosedEnvido(state.phase, state.trucoLevel) && isBeforeFirstTeamCard(state);
}

/**
 * Quanto vale correr: o último Truco aceito (1 sem Truco). Um pedido de Truco ainda sem resposta não conta: vale
 * o nível anterior. Com a chance de Envido aberta, vale pelo menos 2. Nunca a soma das duas coisas.
 */
export function teamFoldPoints(state: TeamGameState): number {
  const trucoPending = state.phase === "truco_neg" || (state.phase === "flor_neg" && state.florResumeTurn != null);
  const accepted = trucoPending ? state.trucoLevel - 1 : state.trucoLevel;
  const byTruco = TRUCO_POINTS[Math.max(1, accepted)];
  return teamEnvidoChanceOpen(state) ? Math.max(byTruco, 2) : byTruco;
}

/**
 * Correr da mão por um integrante de qualquer equipe, na vez dele ou não. A equipe adversária leva
 * `teamFoldPoints`. Com Envido ou Flor esperando resposta, ou fora de uma mão em jogo, lança GameRuleError (uma
 * correr repetida ou atrasada não pontua de novo).
 */
export function teamFold(state: TeamGameState, player: TeamPlayer): { state: TeamGameState; handWinner: Team; gameWinner?: Team; points: number } {
  if (SONG_PENDING_PHASES.includes(state.phase)) throw new GameRuleError("Answer the pending envido or flor before folding");
  if (!FOLD_PHASES.includes(state.phase)) throw new GameRuleError("Cannot fold outside an active hand");
  const handWinner: Team = state.teams[player] === "A" ? "B" : "A";
  const points = teamFoldPoints(state);
  const result = scoreTeam(state, handWinner, points, { phase: "between_hands" });
  return { state: result.state, handWinner, gameWinner: result.gameWinner, points };
}

/**
 * O que quem correu mostra. Só o que a mão já tornou público no próprio estado: a mostra do Envido ou da Flor
 * (`showdown`) quando o próprio jogador é quem mostra; no resto, as cartas vão ao baralho viradas. O motor não
 * guarda quem cantou Flor recusada nem as três cartas de quem ganhou o Envido com outro integrante da equipe:
 * esses casos saem viradas (ver o relatório).
 */
export function teamFoldReveal(state: TeamGameState, player: TeamPlayer): FoldReveal {
  const shown = state.showdown?.find(entry => entry.player === player);
  if (shown && shown.cards.length) return { kind: shown.kind, points: shown.points, cards: shown.cards };
  return { kind: "deck", count: state.hands[player].length };
}

export function getTeamPlayerView(state: TeamGameState, player: TeamPlayer) {
  const hands = Object.fromEntries(state.playerOrder.map(slot => [slot, slot === player ? state.hands[slot] : []]));
  const cardCounts = Object.fromEntries(state.playerOrder.map(slot => [slot, state.hands[slot].length]));
  // A semente fica só no servidor. Flor e pontos de Envido dos adversários dizem
  // algo sobre as cartas deles, então só aparecem os da própria equipe até a mão
  // terminar com vencedor (regra da casa de privacidade).
  const { seed: _seed, showdown: _showdown, ...visible } = state;
  const myTeam = state.teams[player];
  // W9, 06/12: a flor e os pontos de envido são de cada jogador; nem o parceiro os vê durante a mão.
  const hasFlor = Object.fromEntries(state.playerOrder.map(slot => [slot, slot === player ? state.hasFlor[slot] : false])) as Record<TeamPlayer, boolean>;
  // Regra da casa (privacidade): os pontos dos adversários só aparecem com a mão encerrada e vencedor
  // definido; durante a mão, nem depois de o Envido ou a Flor serem resolvidos.
  // Com a mão encerrada, aparecem as cartas e os pontos de quem mostra (quem ganhou o envido; quem tem flor).
  const showdown = handIsOver(state) ? (state.showdown ?? []) : [];
  const shown = new Set(showdown.map(entry => entry.player));
  const envidoPoints = Object.fromEntries(state.playerOrder.map(slot => [slot, shown.has(slot) || slot === player ? state.envidoPoints[slot] : 0])) as Record<TeamPlayer, number>;
  // O valor do envido na tela é o mesmo que o aceite concede (Falta: do placar atual, P2-055-01). Só enquanto a
  // negociação está pendente: depois de resolvido, vale o que ficou guardado no aceite (P3-055-05).
  const envidoBet = state.envidoResolved ? state.envidoBet : envidoStake(state.envidoChain, state.envidoBet, state.score.A, state.score.B, state.target);
  return {
    ...visible, envidoBet, hands, cardCounts, hasFlor, envidoPoints, showdown, myHand: state.hands[player], team: myTeam,
    canFlorAnswer: canTeamFlorAnswer(state, player),
    // Correr vale para qualquer integrante, na vez dele ou não, com a mão em jogo ou com Truco pendente (não com
    // Envido ou Flor esperando resposta). A tela usa este campo para mostrar o botão.
    canFold: FOLD_PHASES.includes(state.phase),
    foldPoints: teamFoldPoints(state),
  };
}

export function canTeamPlayerAct(state: TeamGameState, player: TeamPlayer) {
  if (state.phase === "playing") return state.turn === player;
  const caller = state.trucoCaller ?? state.envidoCaller ?? state.florCaller;
  return Boolean(caller && state.teams[caller] !== state.teams[player]);
}
