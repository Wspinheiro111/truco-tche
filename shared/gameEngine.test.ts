import { describe, it, expect, vi } from "vitest";
import {
  createGameState, dealHand, playCard, callTruco, acceptTruco,
  refuseTruco, raiseTruco, callEnvido, acceptEnvido, refuseEnvido, callFlor, acceptFlor,
  fold, getPlayerView, TRUCO_POINTS, TURN_TIMEOUT_MS, isTurnExpired,
  makeDeck, makeDeckSecure, makeDeckSeeded, secureRandomInt, determineHandWinner,
} from "./gameEngine";

describe("Game Engine", () => {
  it("creates a valid initial game state", () => {
    const state = createGameState();
    expect(state.phase).toBe("waiting");
    expect(state.score.p1).toBe(0);
    expect(state.score.p2).toBe(0);
    expect(state.target).toBe(18);
    expect(state.trucoLevel).toBe(1);
  });

  it("deals 3 cards to each player (pure function returns new state)", () => {
    const state = createGameState();
    const dealt = dealHand(state);
    expect(dealt.hands.p1.length).toBe(3);
    expect(dealt.hands.p2.length).toBe(3);
    expect(dealt.phase).toBe("playing");
    // Original state should be unchanged
    expect(state.phase).toBe("waiting");
  });

  it("cards have valid properties", () => {
    const dealt = dealHand(createGameState());
    for (const card of [...dealt.hands.p1, ...dealt.hands.p2]) {
      expect(card).toHaveProperty("id");
      expect(card).toHaveProperty("rank");
      expect(card).toHaveProperty("suit");
      expect(card).toHaveProperty("tv");
      expect(card).toHaveProperty("ev");
      expect(["Espadas", "Bastos", "Copas", "Ouros"]).toContain(card.suit);
    }
  });

  it("devolve a vez a quem chamou Truco após o Retruco", () => {
    const initial = dealHand(createGameState());
    const afterCard = playCard(initial, "p1", initial.hands.p1[0].id).state;
    const request = callTruco(afterCard, "p2");
    const raised = raiseTruco(request, "p1");
    const accepted = acceptTruco(raised, "p2");

    expect(accepted.turn).toBe("p2");
    expect(accepted.trucoLevel).toBe(3);
    expect(playCard(accepted, "p2", accepted.hands.p2[0].id).completedTrick).toHaveLength(2);
    expect(refuseTruco(raised, "p2").state).toMatchObject({
      phase: "between_hands", score: { p1: 2, p2: 0 },
    });
  });

  it("allows playing a card when it is the player's turn", () => {
    const dealt = dealHand(createGameState());
    const currentPlayer = dealt.turn;
    const card = dealt.hands[currentPlayer][0];
    const result = playCard(dealt, currentPlayer, card.id);
    expect(result.state.hands[currentPlayer].length).toBe(2);
    expect(result.state.table.length).toBeGreaterThan(0);
  });

  it("keeps both cards of a resolved trick available for the visual result", () => {
    const dealt = dealHand(createGameState());
    const firstPlayer = dealt.turn;
    const secondPlayer = firstPlayer === "p1" ? "p2" : "p1";
    const afterFirst = playCard(dealt, firstPlayer, dealt.hands[firstPlayer][0].id).state;
    const resolved = playCard(afterFirst, secondPlayer, afterFirst.hands[secondPlayer][0].id);

    expect(resolved.roundResult).toBeDefined();
    expect(resolved.completedTrick).toHaveLength(2);
    expect(resolved.completedTrick?.map(entry => entry.player).sort()).toEqual(["p1", "p2"]);
  });

  it("rejects playing a card when it is not the player's turn", () => {
    const dealt = dealHand(createGameState());
    const otherPlayer = dealt.turn === "p1" ? "p2" : "p1";
    const card = dealt.hands[otherPlayer][0];
    expect(() => playCard(dealt, otherPlayer, card.id)).toThrow();
  });

  it("handles truco call correctly (returns new state)", () => {
    const dealt = dealHand(createGameState());
    const caller = dealt.turn;
    const trucoed = callTruco(dealt, caller);
    expect(trucoed.phase).toBe("truco_neg");
    expect(trucoed.trucoCaller).toBe(caller);
    expect(trucoed.trucoLevel).toBe(2);
  });

  it("handles truco accept correctly", () => {
    const dealt = dealHand(createGameState());
    const caller = dealt.turn;
    const trucoed = callTruco(dealt, caller);
    const accepted = acceptTruco(trucoed);
    expect(accepted.trucoLevel).toBe(2);
    expect(accepted.phase).toBe("playing");
  });

  it("rejects retries of card, Truco call and Truco acceptance", () => {
    const dealt = dealHand(createGameState());
    const player = dealt.turn;
    const card = dealt.hands[player][0];
    const played = playCard(dealt, player, card.id).state;
    expect(() => playCard(played, player, card.id)).toThrow();

    const freshHand = dealHand(createGameState());
    const caller = freshHand.turn;
    const trucoed = callTruco(freshHand, caller);
    expect(() => callTruco(trucoed, caller)).toThrow();
    const accepted = acceptTruco(trucoed);
    expect(() => acceptTruco(accepted)).toThrow();
  });

  it("handles truco refuse correctly", () => {
    const dealt = dealHand(createGameState());
    const caller = dealt.turn;
    const trucoed = callTruco(dealt, caller);
    const result = refuseTruco(trucoed);
    // Caller should get points
    expect(result.state.score[caller]).toBeGreaterThan(0);
    expect(result.handWinner).toBe(caller);
  });

  it("handles fold correctly", () => {
    const dealt = dealHand(createGameState());
    const folder = dealt.turn;
    const other = folder === "p1" ? "p2" : "p1";
    const result = fold(dealt, folder);
    expect(result.state.score[other]).toBeGreaterThan(0);
    expect(result.handWinner).toBe(other);
  });

  it("allows a player to fold their own hand outside the current turn", () => {
    const dealt = dealHand(createGameState());
    const player = dealt.turn === "p1" ? "p2" : "p1";
    const winner = player === "p1" ? "p2" : "p1";
    const result = fold(dealt, player);
    expect(result.handWinner).toBe(winner);
    // Antes da primeira carta a chance de Envido ainda está aberta: correr custa 2.
    expect(result.state.score[winner]).toBe(2);
  });

  it("getPlayerView hides opponent cards", () => {
    const dealt = dealHand(createGameState());
    const view = getPlayerView(dealt, "p1");
    expect(view.myHand).toBeDefined();
    expect(view.myHand.length).toBe(3);
    expect(view.opponentCardCount).toBe(3);
    // Should not expose opponent's actual hands
    expect(view).not.toHaveProperty("hands");
  });

  it("TRUCO_POINTS has correct values (1, 2, 3, 4)", () => {
    expect(TRUCO_POINTS[1]).toBe(1);
    expect(TRUCO_POINTS[2]).toBe(2);
    expect(TRUCO_POINTS[3]).toBe(3);
    expect(TRUCO_POINTS[4]).toBe(4);
  });

  it("plays a full hand (up to 3 rounds)", () => {
    let state = dealHand(createGameState());
    let moves = 0;
    while (state.phase === "playing" && moves < 10) {
      const p = state.turn;
      if (state.hands[p].length === 0) break;
      const card = state.hands[p][0];
      try {
        const r = playCard(state, p, card.id);
        state = r.state;
        moves++;
      } catch {
        break;
      }
    }
    // After playing, some score should have been awarded or game still going
    expect(moves).toBeGreaterThan(0);
  });

  it("não deixa a semente da partida prever as cartas da mão", () => {
    const deals = Array.from({ length: 8 }, () => dealHand(createGameState(42)));
    const hands = new Set(deals.map(state => JSON.stringify([state.hands.p1, state.hands.p2].map(hand => hand.map(c => c.id)))));
    expect(hands.size).toBeGreaterThan(1);
    expect(getPlayerView(deals[0], "p1")).not.toHaveProperty("seed");
  });

  it("embaralha com uma chamada segura por troca, sem semente", () => {
    const calls = vi.spyOn(globalThis.crypto, "getRandomValues");
    const deck = makeDeckSecure();
    expect(deck).toHaveLength(40);
    expect(new Set(deck.map(c => c.id)).size).toBe(40);
    // 39 trocas do Fisher-Yates; a rejeição pode pedir alguns valores a mais.
    expect(calls.mock.calls.length).toBeGreaterThanOrEqual(39);
    calls.mockRestore();
  });

  it("descarta valores que dariam viés no resto da divisão", () => {
    const values = [0xffff_ffff, 7];
    const calls = vi.spyOn(globalThis.crypto, "getRandomValues").mockImplementation((array: any) => { array[0] = values.shift()!; return array; });
    // 2^32 não é múltiplo de 10, então o maior valor é descartado e o seguinte é usado.
    expect(secureRandomInt(10)).toBe(7);
    expect(calls).toHaveBeenCalledTimes(2);
    calls.mockRestore();
    expect(() => secureRandomInt(0)).toThrow(RangeError);
  });

  it("distribui as cartas de forma uniforme", () => {
    const firstCard = new Map<string, number>();
    const runs = 20_000;
    for (let i = 0; i < runs; i++) {
      const id = makeDeckSecure()[0].id;
      firstCard.set(id, (firstCard.get(id) ?? 0) + 1);
    }
    expect(firstCard.size).toBe(40);
    // 500 esperados por carta; o desvio padrão é cerca de 22, então 350 a 650 só falha por viés real.
    for (const count of Array.from(firstCard.values())) {
      expect(count).toBeGreaterThan(350);
      expect(count).toBeLessThan(650);
    }
  });

  it("aceita uma distribuição controlada nos testes de regras", () => {
    const deck = makeDeckSeeded(7);
    const dealt = dealHand(createGameState(1), deck);
    expect(dealt.hands.p1.map(c => c.id)).toEqual(deck.slice(0, 3).map(c => c.id));
    expect(dealt.hands.p2.map(c => c.id)).toEqual(deck.slice(3, 6).map(c => c.id));
    expect(dealt.vira?.id).toBe(deck[6].id);
    expect(deck).toHaveLength(40);
  });

  it("não mostra a Flor nem o Envido do adversário antes da hora", () => {
    const flor = ["1-Copas", "2-Copas", "3-Copas"];
    const deck = makeDeck();
    const ordered = [...flor.map(id => deck.find(c => c.id === id)!), ...deck.filter(c => !flor.includes(c.id))];
    const dealt = dealHand(createGameState(1), ordered);
    expect(dealt.hasFlor.p1).toBe(true);
    const p2View = getPlayerView(dealt, "p2");
    expect(p2View.hasFlor).toEqual({ p2: dealt.hasFlor.p2, p1: false });
    expect(p2View.envidoPoints).toEqual({ p1: 0, p2: 0 });
    expect(p2View.myHand.map(c => c.id)).not.toContain("1-Copas");
    expect(p2View).not.toHaveProperty("hands");
    expect(getPlayerView(dealt, "p1").hasFlor?.p1).toBe(true);
  });

  it("rejects an AFK turn after the configured timeout", () => {
    const dealt = dealHand(createGameState());
    const expired = { ...dealt, turnStartedAt: Date.now() - TURN_TIMEOUT_MS - 1 };
    expect(isTurnExpired(expired)).toBe(true);
    expect(() => playCard(expired, expired.turn, expired.hands[expired.turn][0].id)).toThrow("Turn timed out");
  });

  // Pedido de 2026-12-14: o pé ainda pede Envido depois da carta do mão; quem já jogou, não.
  it("blocks Envido for the player who already played the first card, not for the other", () => {
    const dealt = { ...dealHand(createGameState()), hasFlor: { p1: false, p2: false } };
    const firstPlayer = dealt.turn;
    const played = playCard(dealt, firstPlayer, dealt.hands[firstPlayer][0].id).state;
    expect(() => callEnvido({ ...played, turn: firstPlayer }, firstPlayer, "envido")).toThrow("after the first card");
    expect(callEnvido(played, played.turn, "envido").phase).toBe("envido_neg");
  });

  it("keeps Envido and Flor unavailable when the next trick starts", () => {
    const dealt = dealHand(createGameState(29));
    const firstCard = playCard(dealt, "p1", dealt.hands.p1[0].id).state;
    const nextTrick = playCard(firstCard, "p2", firstCard.hands.p2[0].id).state;
    expect(nextTrick.roundWins).toHaveLength(1);
    expect(nextTrick.playedFirst).toEqual({ p1: false, p2: false });

    const noFlor = { ...nextTrick, hasFlor: { p1: false, p2: false } };
    const withFlor = { ...nextTrick, hasFlor: { ...noFlor.hasFlor, [nextTrick.turn]: true } };
    expect(() => callEnvido(noFlor, nextTrick.turn, "envido")).toThrow("after the first card");
    expect(() => callFlor(withFlor, nextTrick.turn, "flor")).toThrow("after the first card");
  });

  it("awards an Envido tie to the hand player", () => {
    const dealt = dealHand(createGameState());
    const noFlor = { ...dealt, hasFlor: { p1: false, p2: false } };
    const negotiation = callEnvido(noFlor, noFlor.turn, "envido");
    const tied = { ...negotiation, envidoPoints: { p1: 20, p2: 20 } };
    const result = acceptEnvido(tied, tied.turn);
    expect(result.envidoWinner).toBe(dealt.handMano);
  });

  it("ends the game when accepted Envido reaches the target", () => {
    // Baralho fixo e sem Flor (semente 1): com o baralho aleatório, uma mão com Flor fazia o aceite do Envido ser recusado
    // ("Flor has priority") e o teste falhava de vez em quando.
    const dealt = dealHand(createGameState(31, 12), makeDeckSeeded(1));
    expect(dealt.hasFlor).toEqual({ p1: false, p2: false });
    const pending = { ...dealt, phase: "envido_neg" as const, turn: "p2" as const, score: { p1: 11, p2: 0 }, envidoCaller: "p1" as const, envidoBet: 2, envidoPoints: { p1: 33, p2: 20 } };
    const result = acceptEnvido(pending, "p2");
    expect(result.gameWinner).toBe("p1");
    expect(result.state.phase).toBe("game_over");
  });

  it("allows and resolves a counter-flor sequence", () => {
    const dealt = dealHand(createGameState(32, 12));
    const first = { ...dealt, hasFlor: { p1: true, p2: true } };
    const flor = callFlor(first, first.turn, "flor");
    const raised = callFlor(flor, flor.turn, "contra_flor");
    expect(raised.florChain).toEqual(["flor", "contra_flor"]);
    const accepted = acceptFlor(raised, raised.turn);
    expect(accepted.points).toBeGreaterThan(0);
  });
});

describe("desempate da mão por preferência", () => {
  it("1x1: ganhou a 1ª, perdeu a 2ª, empatou a 3ª: vence quem ganhou a 1ª", () => {
    expect(determineHandWinner(['p1', 'p2', 'draw'])).toBe('p1');
    expect(determineHandWinner(['p2', 'p1', 'draw'])).toBe('p2');
  });
  it("1x1: tudo empatado segue indo para o mão (null)", () => {
    expect(determineHandWinner(['draw', 'draw', 'draw'])).toBeNull();
  });
  it("1x1: regras antigas intactas", () => {
    expect(determineHandWinner(['p1', 'p2', 'p2'])).toBe('p2');
    expect(determineHandWinner(['draw', 'p2'])).toBe('p2');
    expect(determineHandWinner(['p1', 'p2'])).toBeNull();
  });
});
