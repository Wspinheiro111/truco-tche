/**
 * Truco Tchê — Game Engine (shared between server and client)
 * Server-authoritative: all game logic runs here.
 */

/**
 * Jogada recusada pelas regras do jogo (fora da vez, carta que não está na mão,
 * aposta inválida). A mensagem é para o jogador; qualquer outro erro é interno.
 */
export class GameRuleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GameRuleError";
  }
}

// ── Types ──
export interface Card {
  id: string;
  rank: number;
  suit: string;
  tv: number;   // truco value (strength)
  ev: number;   // envido value
}

export type Player = 'p1' | 'p2';

/**
 * Regra da casa (W9): no fim da mão, com vencedor, quem ganhou o envido mostra as cartas que dão os pontos;
 * na flor aceita, todos os que têm flor mostram as 3 cartas. Quem perdeu o envido e quem recusou não mostram.
 * Fica só no servidor até a mão acabar (getPlayerView / getTeamPlayerView).
 */
export interface ShowdownEntry<P extends string = Player> {
  player: P;
  kind: 'envido' | 'flor';
  points: number;
  cards: Card[];
}
export type Phase =
  | 'waiting' | 'playing' | 'truco_neg' | 'envido_neg'
  | 'flor_neg' | 'game_over' | 'between_hands';
export type RoundResult = 'p1' | 'p2' | 'draw';

export interface TableEntry {
  card: Card;
  player: Player;
}

export interface GameState {
  phase: Phase;
  turn: Player;
  mano: Player;          // who deals (alternates)
  handMano: Player;      // who is mano this hand
  score: { p1: number; p2: number };
  target: number;        // 12 for 1v1
  hands: { p1: Card[]; p2: Card[] };
  table: TableEntry[];
  roundWins: RoundResult[];
  trucoLevel: number;    // 1=normal, 2=truco, 3=retruco, 4=vale4
  trucoCaller: Player | null;
  trucoResumeTurn?: Player;
  lastTrucoCaller: Player | null;
  envidoChain: string[];
  envidoBet: number;
  envidoCaller: Player | null;
  envidoResolved: boolean;
  envidoPoints: { p1: number; p2: number };
  hasFlor: { p1: boolean; p2: boolean };
  florChain: string[];
  florBet: number;
  florCaller: Player | null;
  /** Cartas a mostrar no fim da mão (só o servidor tem até lá). Estados gravados antes não têm o campo. */
  showdown?: ShowdownEntry[];
  trucoPendingEnvido: boolean;
  playedFirst: { p1: boolean; p2: boolean };
  winner: Player | null;
  seed: number;
  vira: Card | null;   // carta virada para determinar manilha
  /** Timestamp (UTC milliseconds) at which the current turn started. */
  turnStartedAt: number;
  /** Maximum duration of the current turn in milliseconds. */
  turnTimeoutMs: number;
}

// ── Constants ──
export const SUITS = ['Ouros', 'Bastos', 'Espadas', 'Copas'] as const;
export const RANKS = [1, 2, 3, 4, 5, 6, 7, 10, 11, 12] as const;
export const TARGET_1V1 = 12;
export const TARGET_TEAM = 24;
export const TRUCO_POINTS: Record<number, number> = { 1: 1, 2: 2, 3: 3, 4: 4 };
export const TRUCO_NAMES: Record<number, string> = {
  1: 'Normal', 2: 'Truco', 3: 'Retruco', 4: 'Vale Quatro',
};
export const TURN_TIMEOUT_MS = 30_000;

// ── Card Value Functions ──
export function trucoValue(rank: number, suit: string): number {
  if (rank === 1 && suit === 'Espadas') return 14;
  if (rank === 1 && suit === 'Bastos') return 13;
  if (rank === 7 && suit === 'Espadas') return 12;
  if (rank === 7 && suit === 'Ouros') return 11;
  if (rank === 3) return 10;
  if (rank === 2) return 9;
  if (rank === 1) return 8;
  if (rank === 12) return 7;
  if (rank === 11) return 6;
  if (rank === 10) return 5;
  if (rank === 7) return 4;
  if (rank === 6) return 3;
  if (rank === 5) return 2;
  return 1;
}

export function envidoValue(rank: number): number {
  return rank >= 10 ? 0 : rank;
}

export function isManilha(rank: number, suit: string): boolean {
  return trucoValue(rank, suit) >= 11;
}

// ── Seeded Random (deterministic deck) ──
function seededRandom(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s * 16807 + 0) % 2147483647;
    return (s - 1) / 2147483646;
  };
}

// ── Deck Creation ──
export function makeDeck(): Card[] {
  const deck: Card[] = [];
  for (const suit of SUITS) {
    for (const rank of RANKS) {
      deck.push({
        id: `${rank}-${suit}`,
        rank,
        suit,
        tv: trucoValue(rank, suit),
        ev: envidoValue(rank),
      });
    }
  }
  return deck;
}

/**
 * Inteiro uniforme em [0, maxExclusive) tirado de crypto.getRandomValues. Valores
 * acima do maior múltiplo de maxExclusive são descartados para evitar o viés do
 * resto da divisão.
 */
export function secureRandomInt(maxExclusive: number): number {
  if (!Number.isInteger(maxExclusive) || maxExclusive < 1 || maxExclusive > 0x1_0000_0000) {
    throw new RangeError("maxExclusive must be an integer between 1 and 2^32");
  }
  const limit = Math.floor(0x1_0000_0000 / maxExclusive) * maxExclusive;
  const value = new Uint32Array(1);
  do {
    globalThis.crypto.getRandomValues(value);
  } while (value[0] >= limit);
  return value[0] % maxExclusive;
}

/**
 * Baralho das partidas on-line. Cada troca do Fisher-Yates usa um número novo de
 * crypto.getRandomValues, então não existe semente que um jogador possa deduzir a
 * partir das cartas que vê. As mãos dadas ficam no estado persistido, e é dele que
 * a reconexão recupera a mesa.
 */
export function makeDeckSecure(): Card[] {
  const deck = makeDeck();
  for (let i = deck.length - 1; i > 0; i--) {
    const j = secureRandomInt(i + 1);
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

/** Embaralhamento determinístico, só para testes e reprodução de regras. */
export function makeDeckSeeded(seed: number): Card[] {
  const deck = makeDeck();
  const rng = seededRandom(seed);
  // Fisher-Yates shuffle
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

export function shuffleDeck(deck: Card[]): Card[] {
  const d = [...deck];
  for (let i = d.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [d[i], d[j]] = [d[j], d[i]];
  }
  return d;
}

// ── Envido Calculation ──
export function calcEnvido(hand: Card[]): { pts: number; hasFlor: boolean } {
  const bySuit: Record<string, Card[]> = {};
  for (const c of hand) {
    if (!bySuit[c.suit]) bySuit[c.suit] = [];
    bySuit[c.suit].push(c);
  }
  let max = 0;
  let florPts = 0;
  let hasFlor = false;
  for (const cards of Object.values(bySuit)) {
    if (cards.length === 3) {
      hasFlor = true;
      florPts = 20 + cards[0].ev + cards[1].ev + cards[2].ev;
    } else if (cards.length === 2) {
      const v = 20 + cards[0].ev + cards[1].ev;
      if (v > max) max = v;
    }
  }
  if (!max && hand.length) max = Math.max(...hand.map(c => c.ev));
  return { pts: hasFlor ? florPts : max, hasFlor };
}

/** As cartas que provam os pontos: as 3 da flor, as 2 do mesmo naipe que somam mais, ou a carta de maior valor. */
export function envidoProofCards(hand: Card[]): Card[] {
  const bySuit: Record<string, Card[]> = {};
  for (const c of hand) (bySuit[c.suit] ??= []).push(c);
  const flor = Object.values(bySuit).find(cards => cards.length === 3);
  if (flor) return [...flor];
  let best: Card[] = [];
  let bestValue = -1;
  for (const cards of Object.values(bySuit)) {
    if (cards.length === 2 && cards[0].ev + cards[1].ev > bestValue) {
      best = [...cards];
      bestValue = cards[0].ev + cards[1].ev;
    }
  }
  if (best.length) return best;
  const top = [...hand].sort((a, b) => b.ev - a.ev)[0];
  return top ? [top] : [];
}

// ── Hand Winner Logic (best of 3 rounds) ──
export function determineHandWinner(roundWins: RoundResult[]): Player | null {
  const len = roundWins.length;
  if (len === 0) return null;

  const p1w = roundWins.filter(r => r === 'p1').length;
  const p2w = roundWins.filter(r => r === 'p2').length;

  // 2 wins = winner
  if (p1w >= 2) return 'p1';
  if (p2w >= 2) return 'p2';

  // After 3 rounds
  if (len >= 3) {
    if (p1w > p2w) return 'p1';
    if (p2w > p1w) return 'p2';
    // All draws or tied: mano wins
    return null; // caller should use handMano
  }

  // After 2 rounds with a draw
  if (len === 2) {
    const hasP1 = roundWins.includes('p1');
    const hasP2 = roundWins.includes('p2');
    const hasDraw = roundWins.includes('draw');
    if (hasDraw && hasP1) return 'p1';
    if (hasDraw && hasP2) return 'p2';
  }

  return null; // not decided yet
}

// ── Round Resolution ──
export function resolveRound(table: TableEntry[]): RoundResult {
  const p1Card = table.find(t => t.player === 'p1');
  const p2Card = table.find(t => t.player === 'p2');
  if (!p1Card || !p2Card) throw new GameRuleError('Both players must play a card');
  if (p1Card.card.tv > p2Card.card.tv) return 'p1';
  if (p2Card.card.tv > p1Card.card.tv) return 'p2';
  return 'draw';
}

// ── Envido Bet Calculation ──
// Regras da casa: envido 2; envido-envido 4; real envido direto 3; real envido depois
// de envido (ou de envido-envido) vale 5, valor final; falta envido ganha a partida.
export function getEnvidoBet(chain: string[]): number {
  if (chain.includes('falta_envido')) return -1; // special: wins the match
  const envidos = chain.filter(a => a === 'envido' || a === 'envido2').length;
  if (chain.includes('real_envido')) return envidos > 0 ? 5 : 3;
  return envidos * 2;
}

// Cantos que ainda podem vir depois da cadeia atual (o primeiro canto e os aumentos).
export function nextEnvidoActions(chain: string[]): string[] {
  const last = chain[chain.length - 1];
  if (!last) return ['envido', 'real_envido', 'falta_envido'];
  if (last === 'envido') return ['envido2', 'real_envido', 'falta_envido'];
  if (last === 'envido2') return ['real_envido', 'falta_envido'];
  if (last === 'real_envido') return ['falta_envido'];
  return [];
}

// Não quero: quem recusa perde o que já estava aceito antes do último aumento
// (1 ponto quando não havia nada aceito).
export function getEnvidoRefusalPoints(chain: string[]): number {
  if (chain.length === 0) return 0;
  return getEnvidoBet(chain.slice(0, -1)) || 1;
}

// ── Flor Bet Calculation ──
// Flor 3; contra flor 6; contra flor e o resto ganha a partida. Vale o último canto.
export function getFlorBet(chain: string[]): number {
  const last = chain[chain.length - 1];
  if (last === 'contra_flor_resto') return -1; // special: wins the match
  if (last === 'contra_flor') return 6;
  return last === 'flor' ? 3 : 0;
}

// Cantos de flor que ainda podem vir: flor, depois contra flor, depois contra flor e o resto.
// À flor, a Contra-Flor ou a Contra-Flor e o Resto direto (W9); à Contra-Flor, a Contra-Flor e o Resto.
export function nextFlorActions(chain: string[]): string[] {
  if (chain.length === 0) return ['flor'];
  if (chain.length === 1 && chain[0] === 'flor') return ['contra_flor', 'contra_flor_resto'];
  if (chain.length === 2 && chain[1] === 'contra_flor') return ['contra_flor_resto'];
  return [];
}

// Não quero: quem recusa perde o que valia antes do último aumento (a flor 3, a Contra-Flor 6). A flor
// sozinha não se recusa.
export function getFlorRefusalPoints(chain: string[]): number {
  if (chain.length <= 1) return 3;
  return getFlorBet(chain.slice(0, -1));
}

// ── Create Initial Game State ──
export function createGameState(seed?: number, target?: number): GameState {
  const s = seed ?? Date.now();
  return {
    phase: 'waiting',
    turn: 'p1',
    mano: 'p1',
    handMano: 'p1',
    score: { p1: 0, p2: 0 },
    target: target ?? TARGET_1V1,
    hands: { p1: [], p2: [] },
    table: [],
    roundWins: [],
    trucoLevel: 1,
    trucoCaller: null,
    lastTrucoCaller: null,
    envidoChain: [],
    envidoBet: 0,
    envidoCaller: null,
    envidoResolved: false,
    envidoPoints: { p1: 0, p2: 0 },
    hasFlor: { p1: false, p2: false },
    florChain: [],
    florBet: 0,
    florCaller: null,
    showdown: [],
    trucoPendingEnvido: false,
    playedFirst: { p1: false, p2: false },
    winner: null,
    seed: s,
    vira: null,
    turnStartedAt: Date.now(),
    turnTimeoutMs: TURN_TIMEOUT_MS,
  };
}

// ── Deal a New Hand ──
/**
 * `deck` permite que testes de regras usem uma distribuição conhecida. As partidas
 * reais não passam o parâmetro e recebem um baralho de makeDeckSecure().
 */
export function dealHand(state: GameState, deck: Card[] = makeDeckSecure()): GameState {
  deck = [...deck];
  const p1Hand = deck.splice(0, 3);
  const p2Hand = deck.splice(0, 3);
  const vira = deck.splice(0, 1)[0] ?? null; // carta virada para manilha
  const p1Env = calcEnvido(p1Hand);
  const p2Env = calcEnvido(p2Hand);
  const thisMano = state.mano;
  const nextMano: Player = thisMano === 'p1' ? 'p2' : 'p1';

  return {
    ...state,
    phase: 'playing',
    hands: { p1: p1Hand, p2: p2Hand },
    table: [],
    roundWins: [],
    turn: thisMano,
    handMano: thisMano,
    mano: nextMano,
    trucoLevel: 1,
    trucoCaller: null,
    lastTrucoCaller: null,
    envidoChain: [],
    envidoBet: 0,
    envidoCaller: null,
    envidoResolved: false,
    envidoPoints: { p1: p1Env.pts, p2: p2Env.pts },
    hasFlor: { p1: p1Env.hasFlor, p2: p2Env.hasFlor },
    florChain: [],
    florBet: 0,
    florCaller: null,
    showdown: [],
    trucoPendingEnvido: false,
    playedFirst: { p1: false, p2: false },
    vira,
    turnStartedAt: Date.now(),
    turnTimeoutMs: state.turnTimeoutMs || TURN_TIMEOUT_MS,
  };
}

// ── Turn timeout ──
export function isTurnExpired(state: GameState, now = Date.now()): boolean {
  if (state.phase !== 'playing') return false;
  const timeoutMs = state.turnTimeoutMs || TURN_TIMEOUT_MS;
  return Number.isFinite(state.turnStartedAt) && now - state.turnStartedAt >= timeoutMs;
}

// ── Play a Card ──
export function playCard(
  state: GameState,
  player: Player,
  cardId: string
): { state: GameState; roundResult?: RoundResult; completedTrick?: TableEntry[]; handWinner?: Player; gameWinner?: Player } {
  if (state.phase !== 'playing' || state.turn !== player) {
    throw new GameRuleError(`Not ${player}'s turn`);
  }
  if (isTurnExpired(state)) {
    throw new GameRuleError('Turn timed out');
  }
  // Already played this round?
  if (state.table.some(t => t.player === player)) {
    throw new GameRuleError(`${player} already played this round`);
  }
  const hand = state.hands[player];
  const cardIdx = hand.findIndex(c => c.id === cardId);
  if (cardIdx === -1) throw new GameRuleError('Card not in hand');

  const card = hand[cardIdx];
  const newHand = [...hand];
  newHand.splice(cardIdx, 1);

  const newTable = [...state.table, { card, player }];
  const newState: GameState = {
    ...state,
    hands: { ...state.hands, [player]: newHand },
    table: newTable,
    playedFirst: { ...state.playedFirst, [player]: true },
    turnStartedAt: Date.now(),
  };

  // Both played?
  const otherPlayer: Player = player === 'p1' ? 'p2' : 'p1';
  if (newTable.some(t => t.player === otherPlayer)) {
    // Resolve round
    const roundResult = resolveRound(newTable);
    const newRoundWins = [...state.roundWins, roundResult];
    const handWinner = determineHandWinner(newRoundWins);

    // If hand is tied after 3 rounds, mano wins
    const actualHandWinner = handWinner ?? (newRoundWins.length >= 3 ? state.handMano : null);

    if (actualHandWinner) {
      const pts = TRUCO_POINTS[state.trucoLevel];
      const newScore = { ...state.score };
      newScore[actualHandWinner] += pts;

      if (newScore[actualHandWinner] >= state.target) {
        return {
          state: {
            ...newState,
            score: newScore,
            roundWins: newRoundWins,
            table: newTable,
            phase: 'game_over',
            winner: actualHandWinner,
          },
          roundResult,
          completedTrick: newTable,
          handWinner: actualHandWinner,
          gameWinner: actualHandWinner,
        };
      }

      return {
        state: {
          ...newState,
          score: newScore,
          roundWins: newRoundWins,
          table: newTable,
          phase: 'between_hands', // estado transitório antes de dealHand
          turnStartedAt: Date.now(),
        },
        roundResult,
        completedTrick: newTable,
        handWinner: actualHandWinner,
      };
    }

    // Next round: winner leads (or mano if draw)
    const nextTurn = roundResult === 'draw' ? state.handMano : roundResult;
    return {
      state: {
        ...newState,
        roundWins: newRoundWins,
        table: [],
        turn: nextTurn,
        playedFirst: { p1: false, p2: false },
        turnStartedAt: Date.now(),
      },
      roundResult,
      completedTrick: newTable,
    };
  }

  // Waiting for other player
  return {
    state: {
      ...newState,
      turn: otherPlayer,
      turnStartedAt: Date.now(),
    },
  };
}

// ── Truco Actions ──
export function callTruco(state: GameState, caller: Player): GameState {
  if (state.phase !== 'playing' || state.turn !== caller) {
    throw new GameRuleError(`Not ${caller}'s turn`);
  }
  const level = state.trucoLevel + 1;
  if (level > 4) throw new GameRuleError('Already at max truco level');
  if (state.lastTrucoCaller === caller) throw new GameRuleError('Cannot raise own truco');
  return {
    ...state,
    phase: 'truco_neg',
    trucoLevel: level,
    trucoCaller: caller,
    trucoResumeTurn: state.turn,
    lastTrucoCaller: caller,
    turn: caller === 'p1' ? 'p2' : 'p1',
    turnStartedAt: Date.now(),
  };
}

export function acceptTruco(state: GameState, responder?: Player): GameState {
  if (state.phase !== 'truco_neg' || !state.trucoCaller) {
    throw new GameRuleError('No truco pending');
  }
  if (responder && state.turn !== responder) {
    throw new GameRuleError(`Not ${responder}'s turn`);
  }
  return {
    ...state,
    phase: 'playing',
    turn: state.trucoResumeTurn ?? state.trucoCaller,
    turnStartedAt: Date.now(),
  };
}

export function refuseTruco(
  state: GameState,
  responder?: Player,
): { state: GameState; handWinner: Player; gameWinner?: Player } {
  if (state.phase !== 'truco_neg' || !state.trucoCaller) {
    throw new GameRuleError('No truco pending');
  }
  if (responder && state.turn !== responder) {
    throw new GameRuleError(`Not ${responder}'s turn`);
  }
  const winner = state.trucoCaller;
  const pts = state.trucoLevel === 2 ? 1 : TRUCO_POINTS[state.trucoLevel - 1];
  const newScore = { ...state.score };
  newScore[winner] += pts;

  if (newScore[winner] >= state.target) {
    return {
      state: { ...state, score: newScore, phase: 'game_over', winner, turnStartedAt: Date.now() },
      handWinner: winner,
      gameWinner: winner,
    };
  }

  return {
    state: { ...state, score: newScore, phase: 'between_hands', turnStartedAt: Date.now() },
    handWinner: winner,
  };
}

export function raiseTruco(state: GameState, raiser: Player): GameState {
  if (state.phase !== 'truco_neg' || state.turn !== raiser) {
    throw new GameRuleError(`Not ${raiser}'s turn to raise truco`);
  }
  const level = state.trucoLevel + 1;
  if (level > 4) throw new GameRuleError('Already at max truco level');
  if (state.lastTrucoCaller === raiser) throw new GameRuleError('Cannot raise own truco');
  return {
    ...state,
    trucoLevel: level,
    trucoCaller: raiser,
    lastTrucoCaller: raiser,
    turn: raiser === 'p1' ? 'p2' : 'p1',
    turnStartedAt: Date.now(),
  };
}

// ── Envido Actions ──
export function isBeforeFirstCard(state: GameState): boolean {
  return state.roundWins.length === 0 && !state.playedFirst.p1 && !state.playedFirst.p2;
}

export function callEnvido(
  state: GameState,
  caller: Player,
  action: string
): GameState {
  // Quem responde ao envido também pode subir (envido-envido, real envido, falta envido).
  const raising = state.phase === 'envido_neg';
  if ((state.phase !== 'playing' && !raising) || state.turn !== caller) {
    throw new GameRuleError(`Not ${caller}'s turn`);
  }
  if (raising && caller === state.envidoCaller) {
    throw new GameRuleError('Caller cannot raise own envido');
  }
  if (state.envidoResolved || !isBeforeFirstCard(state)) {
    throw new GameRuleError('Envido is no longer available after the first card');
  }
  // Quem tem flor canta a flor, não o envido. Só a própria flor conta aqui: o botão de Envido não
  // pode sumir por causa da flor do adversário (regra da casa: privacidade).
  if (state.hasFlor[caller]) {
    throw new GameRuleError('Flor has priority over envido');
  }
  if (!nextEnvidoActions(raising ? state.envidoChain : []).includes(action)) {
    throw new GameRuleError('Invalid envido action');
  }
  // Regra da casa (W9, flor obrigatória): quem recebe o envido e tem flor canta a flor na hora; o
  // envido cai e começa a negociação da flor, com a vez de quem pediu o envido.
  const responder: Player = caller === 'p1' ? 'p2' : 'p1';
  if (!raising && state.hasFlor[responder]) {
    return callFlor({ ...state, turn: responder }, responder, 'flor');
  }
  const newChain = [...state.envidoChain, action];
  const bet = getEnvidoBet(newChain);
  return {
    ...state,
    phase: 'envido_neg',
    envidoChain: newChain,
    envidoBet: bet === -1 ? state.target : bet,
    envidoCaller: caller,
    turn: caller === 'p1' ? 'p2' : 'p1',
    turnStartedAt: Date.now(),
  };
}

export function acceptEnvido(
  state: GameState,
  responder?: Player,
): { state: GameState; envidoWinner: Player; points: number; gameWinner?: Player } {
  if (state.phase !== 'envido_neg' || !state.envidoCaller) {
    throw new GameRuleError('No envido pending');
  }
  if (responder && state.turn !== responder) {
    throw new GameRuleError(`Not ${responder}'s turn`);
  }
  const bet = state.envidoBet;
  const winner: Player = state.envidoPoints.p1 > state.envidoPoints.p2
    ? 'p1'
    : state.envidoPoints.p2 > state.envidoPoints.p1
      ? 'p2'
      : state.handMano;
  // Falta envido ganha a partida: o vencedor leva só o que falta para a meta.
  const actualBet = getEnvidoBet(state.envidoChain) === -1
    ? Math.max(0, state.target - state.score[winner])
    : bet;
  const newScore = { ...state.score };
  newScore[winner] += actualBet;
  // Só quem ganhou mostra as cartas do envido, e só no fim da mão.
  const showdown: ShowdownEntry[] = [{ player: winner, kind: 'envido', points: state.envidoPoints[winner], cards: envidoProofCards(state.hands[winner]) }];

  if (newScore[winner] >= state.target) {
    return {
      state: { ...state, score: newScore, envidoResolved: true, showdown, phase: 'game_over', winner, turnStartedAt: Date.now() },
      envidoWinner: winner,
      points: actualBet,
      gameWinner: winner,
    };
  }

  return {
    state: {
      ...state,
      score: newScore,
      envidoResolved: true,
      showdown,
      phase: state.trucoPendingEnvido ? 'truco_neg' : 'playing',
      turn: state.handMano,
      turnStartedAt: Date.now(),
    },
    envidoWinner: winner,
    points: actualBet,
  };
}

export function refuseEnvido(
  state: GameState,
  responder?: Player,
): { state: GameState; points: number; gameWinner?: Player } {
  if (state.phase !== 'envido_neg' || !state.envidoCaller) {
    throw new GameRuleError('No envido pending');
  }
  if (responder && state.turn !== responder) {
    throw new GameRuleError(`Not ${responder}'s turn`);
  }
  const pts = getEnvidoRefusalPoints(state.envidoChain);
  const winner = state.envidoCaller;
  const newScore = { ...state.score };
  newScore[winner] += pts;

  if (newScore[winner] >= state.target) {
    return {
      state: { ...state, score: newScore, envidoResolved: true, phase: 'game_over', winner, turnStartedAt: Date.now() },
      points: pts,
      gameWinner: winner,
    };
  }

  return {
    state: {
      ...state,
      score: newScore,
      envidoResolved: true,
      phase: state.trucoPendingEnvido ? 'truco_neg' : 'playing',
      turn: state.handMano,
      turnStartedAt: Date.now(),
    },
    points: pts,
  };
}

// ── Flor Actions ──
export function callFlor(state: GameState, caller: Player, action: string): GameState {
  const isInitialCall = state.phase === 'playing';
  const isCounterCall = state.phase === 'flor_neg';
  if ((!isInitialCall && !isCounterCall) || state.turn !== caller) {
    throw new GameRuleError(`Not ${caller}'s turn`);
  }
  if (!state.hasFlor[caller]) throw new GameRuleError('Player does not have flor');
  if (state.envidoResolved || !isBeforeFirstCard(state)) {
    throw new GameRuleError('Flor is no longer available after the first card');
  }
  if (isInitialCall) {
    if (state.florChain.length > 0 || action !== 'flor') throw new GameRuleError('Flor is already pending');
  } else {
    if (caller === state.florCaller) throw new GameRuleError('Caller cannot raise own flor');
    // Regras da casa (W9): à flor responde-se com Contra-Flor ou com a Contra-Flor e o Resto direto;
    // à Contra-Flor, com a Contra-Flor e o Resto.
    if (!nextFlorActions(state.florChain).includes(action)) throw new GameRuleError('Invalid flor raise');
  }
  const newChain = [...state.florChain, action];
  const bet = getFlorBet(newChain);
  const opponent: Player = caller === 'p1' ? 'p2' : 'p1';
  const next: GameState = {
    ...state,
    phase: 'flor_neg',
    florChain: newChain,
    florBet: bet === -1 ? state.target : bet,
    florCaller: caller,
    turn: opponent,
    turnStartedAt: Date.now(),
  };
  // Flor contra quem não tem flor vale 3 na hora, sem Quero nem Não quero (jogo real, W9).
  if (isInitialCall && !state.hasFlor[opponent]) return acceptFlor(next).state;
  return next;
}

export function acceptFlor(
  state: GameState,
  responder?: Player,
): { state: GameState; florWinner: Player; points: number; gameWinner?: Player } {
  if (state.phase !== 'flor_neg' || !state.florCaller) {
    throw new GameRuleError('No flor pending');
  }
  if (responder && state.turn !== responder) {
    throw new GameRuleError(`Not ${responder}'s turn`);
  }
  const bet = state.florBet;
  // Flor de um lado só: quem tem flor leva. Com flor dos dois lados, vencem os pontos da flor.
  const winner: Player = state.hasFlor.p1 !== state.hasFlor.p2
    ? (state.hasFlor.p1 ? 'p1' : 'p2')
    : state.envidoPoints.p1 > state.envidoPoints.p2
    ? 'p1'
    : state.envidoPoints.p2 > state.envidoPoints.p1
      ? 'p2'
      : state.handMano;
  // Contra flor e o resto ganha a partida: o vencedor leva só o que falta para a meta.
  const actualBet = getFlorBet(state.florChain) === -1
    ? Math.max(0, state.target - state.score[winner])
    : bet;
  const newScore = { ...state.score };
  newScore[winner] += actualBet;
  // Flor aceita (ou que vale direto): todos os que têm flor mostram as 3 cartas no fim da mão.
  const showdown: ShowdownEntry[] = (['p1', 'p2'] as Player[]).filter(p => state.hasFlor[p])
    .map(p => ({ player: p, kind: 'flor' as const, points: state.envidoPoints[p], cards: envidoProofCards(state.hands[p]) }));

  if (newScore[winner] >= state.target) {
    return {
      state: { ...state, score: newScore, envidoResolved: true, showdown, phase: 'game_over', winner, turnStartedAt: Date.now() },
      florWinner: winner,
      points: actualBet,
      gameWinner: winner,
    };
  }

  return {
    state: {
      ...state,
      score: newScore,
      envidoResolved: true,
      showdown,
      phase: 'playing',
      turn: state.handMano,
      turnStartedAt: Date.now(),
    },
    florWinner: winner,
    points: actualBet,
  };
}

export function refuseFlor(
  state: GameState,
  responder?: Player,
): { state: GameState; points: number; gameWinner?: Player } {
  if (state.phase !== 'flor_neg' || !state.florCaller) {
    throw new GameRuleError('No flor pending');
  }
  if (responder && state.turn !== responder) {
    throw new GameRuleError(`Not ${responder}'s turn`);
  }
  // À flor não se diz Não quero: quem tem flor quer, ou sobe (W9).
  if (state.florChain.length < 2) throw new GameRuleError('Flor cannot be refused');
  const pts = getFlorRefusalPoints(state.florChain);
  const winner = state.florCaller;
  const newScore = { ...state.score };
  newScore[winner] += pts;

  if (newScore[winner] >= state.target) {
    return {
      state: { ...state, score: newScore, envidoResolved: true, phase: 'game_over', winner, turnStartedAt: Date.now() },
      points: pts,
      gameWinner: winner,
    };
  }

  return {
    state: {
      ...state,
      score: newScore,
      envidoResolved: true,
      phase: 'playing',
      turn: state.handMano,
      turnStartedAt: Date.now(),
    },
    points: pts,
  };
}

// ── Fold (correr) ──
export function fold(
  state: GameState,
  player: Player
): { state: GameState; handWinner: Player; gameWinner?: Player } {
  if (!['playing', 'truco_neg', 'envido_neg', 'flor_neg'].includes(state.phase)) {
    throw new GameRuleError('Cannot fold outside an active hand');
  }
  const winner: Player = player === 'p1' ? 'p2' : 'p1';
  const newScore = { ...state.score };
  newScore[winner] += 1;

  if (newScore[winner] >= state.target) {
    return {
      state: { ...state, score: newScore, phase: 'game_over', winner, turnStartedAt: Date.now() },
      handWinner: winner,
      gameWinner: winner,
    };
  }

  return {
    state: { ...state, score: newScore, turnStartedAt: Date.now() },
    handWinner: winner,
  };
}

function shownPoints(showdown: ShowdownEntry[] | undefined): { p1: number; p2: number } {
  const points = { p1: 0, p2: 0 };
  for (const entry of showdown ?? []) points[entry.player] = entry.points;
  return points;
}

/** A mão de truco acabou e tem vencedor: entre mãos ou fim de partida. Só então se revela o que era privado. */
export function handIsOver(state: { phase: string }): boolean {
  return state.phase === 'between_hands' || state.phase === 'game_over';
}

// ── Utility: get player view (hide opponent's cards) ──
export function getPlayerView(state: GameState, player: Player): Partial<GameState> & { myHand: Card[]; opponentCardCount: number } {
  const other: Player = player === 'p1' ? 'p2' : 'p1';
  return {
    phase: state.phase,
    turn: state.turn,
    mano: state.mano,
    handMano: state.handMano,
    score: state.score,
    target: state.target,
    myHand: state.hands[player],
    opponentCardCount: state.hands[other].length,
    table: state.table,
    roundWins: state.roundWins,
    trucoLevel: state.trucoLevel,
    trucoCaller: state.trucoCaller,
    lastTrucoCaller: state.lastTrucoCaller,
    envidoChain: state.envidoChain,
    envidoBet: state.envidoBet,
    envidoCaller: state.envidoCaller,
    envidoResolved: state.envidoResolved,
    // Regra da casa (privacidade): os pontos de envido/flor só aparecem com a mão encerrada e vencedor
    // definido (entre mãos ou fim de partida). Durante a mão, nem depois do Quero.
    // Com a mão encerrada, só os pontos de quem mostra as cartas (quem ganhou o envido; quem tem flor).
    envidoPoints: handIsOver(state) ? shownPoints(state.showdown) : { p1: 0, p2: 0 },
    showdown: handIsOver(state) ? (state.showdown ?? []) : [],
    // A Flor do adversário só aparece quando ele a canta.
    hasFlor: { [player]: state.hasFlor[player], [other]: false } as GameState['hasFlor'],
    florChain: state.florChain,
    florBet: state.florBet,
    florCaller: state.florCaller,
    trucoPendingEnvido: state.trucoPendingEnvido,
    playedFirst: state.playedFirst,
    winner: state.winner,
    vira: state.vira,
    turnStartedAt: state.turnStartedAt,
    turnTimeoutMs: state.turnTimeoutMs,
  };
}
