import { describe, it, expect } from "vitest";
import {
  createGameState, dealHand, playCard, callTruco, acceptTruco, raiseTruco, refuseTruco, fold, foldPoints,
  type GameState, type Player,
} from "./gameEngine";

// Correr da mão: o último Truco aceito é o piso (Will, 2026-12-13).
// Truco aceito = 2; Retruco pedido e corrido = 2; Retruco aceito = 3; Vale Quatro pedido e corrido = 3.
const other = (p: Player): Player => (p === "p1" ? "p2" : "p1");

function hand(): GameState {
  return dealHand(createGameState());
}

function trucoAceito(): { state: GameState; caller: Player } {
  const s = hand();
  const caller = s.turn;
  return { state: acceptTruco(callTruco(s, caller), other(caller)), caller };
}

describe("correr respeita o Truco já aceito", () => {
  it("sem Truco, correr vale 1", () => {
    const s = hand();
    expect(foldPoints(s)).toBe(1);
    expect(fold(s, s.turn).state.score[other(s.turn)]).toBe(1);
  });

  it("Truco pedido e ainda sem resposta: correr vale 1 (igual a recusar)", () => {
    const s = hand();
    const pedido = callTruco(s, s.turn);
    const folder = pedido.turn;
    expect(fold(pedido, folder).state.score[other(folder)]).toBe(1);
    expect(refuseTruco(pedido, folder).state.score[other(folder)]).toBe(1);
  });

  it("Truco aceito: correr na jogada vale 2", () => {
    const { state } = trucoAceito();
    const folder = state.turn;
    expect(state.phase).toBe("playing");
    expect(fold(state, folder).state.score[other(folder)]).toBe(2);
  });

  it("Truco aceito e Retruco pedido: correr vale 2, não 1", () => {
    const { state, caller } = trucoAceito();
    // Depois do Truco aceito, a vez volta a quem pediu; ele joga e o outro pede o Retruco.
    const played = playCard(state, caller, state.hands[caller][0].id).state;
    const retrucador = other(caller);
    expect(played.turn).toBe(retrucador);
    const retruco = callTruco(played, retrucador);
    expect(retruco.trucoLevel).toBe(3);
    const folder = retruco.turn;
    expect(folder).toBe(caller);
    expect(fold(retruco, folder).state.score[retrucador]).toBe(2);
    expect(refuseTruco(retruco, folder).state.score[retrucador]).toBe(2);
  });

  it("Retruco como resposta ao Truco (sem aceitar antes): correr vale 2", () => {
    const s = hand();
    const caller = s.turn;
    const retruco = raiseTruco(callTruco(s, caller), other(caller));
    expect(fold(retruco, caller).state.score[other(caller)]).toBe(2);
  });

  it("Retruco aceito: correr vale 3", () => {
    const s = hand();
    const caller = s.turn;
    const aceito = acceptTruco(raiseTruco(callTruco(s, caller), other(caller)), caller);
    expect(aceito.phase).toBe("playing");
    expect(fold(aceito, aceito.turn).state.score[other(aceito.turn)]).toBe(3);
  });

  it("Vale Quatro pedido: correr vale 3", () => {
    const s = hand();
    const a = s.turn;
    const b = other(a);
    const vale4 = raiseTruco(raiseTruco(callTruco(s, a), b), a);
    expect(vale4.trucoLevel).toBe(4);
    expect(vale4.turn).toBe(b);
    expect(fold(vale4, b).state.score[a]).toBe(3);
    expect(refuseTruco(vale4, b).state.score[a]).toBe(3);
  });

  it("Vale Quatro aceito: correr vale 4", () => {
    const s = hand();
    const a = s.turn;
    const b = other(a);
    const aceito = acceptTruco(raiseTruco(raiseTruco(callTruco(s, a), b), a), b);
    expect(fold(aceito, aceito.turn).state.score[other(aceito.turn)]).toBe(4);
  });

  it("Flor cantada em resposta ao Retruco: o piso continua 2", () => {
    const { state, caller } = trucoAceito();
    const played = playCard(state, caller, state.hands[caller][0].id).state;
    const retruco = callTruco(played, other(caller));
    const comFlor: GameState = { ...retruco, phase: "flor_neg", florResumeTurn: caller };
    expect(foldPoints(comFlor)).toBe(2);
  });
});

describe("rótulo do Correr no online", () => {
  it("o botão Correr da jogada mostra o que a mão já vale, não um 1 fixo", async () => {
    const { readFileSync } = await import("node:fs");
    const runtime = readFileSync("client/public/game-runtime.js", "utf8");
    expect(runtime).toContain("setOnlineBtnLabel(foldBtn, 'Correr', 'perde ' + (TT_TP[state.trucoLevel || 1] || 1));");
    expect(runtime).not.toContain("setOnlineBtnLabel(foldBtn, 'Correr', 'perde 1');");
  });
});
