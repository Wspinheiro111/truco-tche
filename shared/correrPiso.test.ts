import { describe, it, expect } from "vitest";
import {
  createGameState, dealHand, playCard, callTruco, acceptTruco, raiseTruco, refuseTruco, fold, foldPoints, envidoChanceOpen,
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
  it("sem Truco e com a chance de Envido já fechada, correr vale 1", () => {
    const s0 = hand();
    const s = playCard(s0, s0.turn, s0.hands[s0.turn][0].id).state;
    expect(foldPoints(s)).toBe(1);
    expect(fold(s, s.turn).state.score[other(s.turn)]).toBe(1);
  });

  it("Truco pedido e ainda sem resposta, chance de Envido fechada: correr vale 1 (igual a recusar)", () => {
    const s0 = hand();
    const s = playCard(s0, s0.turn, s0.hands[s0.turn][0].id).state;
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
    expect(runtime).toContain("setOnlineBtnLabel(foldBtn, 'Correr', 'perde ' + (state.foldPoints || TT_TP[state.trucoLevel || 1] || 1));");
    expect(runtime).not.toContain("setOnlineBtnLabel(foldBtn, 'Correr', 'perde 1');");
  });
});

// ── Rodada 2 (P3-49-01): negociações intermediárias pelas funções do motor, sem estado montado à mão ──
import { callFlor, acceptFlor, callEnvido, makeDeckSeeded, GameRuleError } from "./gameEngine";

/** Semente 286: os dois têm Flor (a Flor de um não resolve sozinha; fica a negociação). p1 começa. */
function maoComFlorDosDois(): GameState {
  const s = dealHand(createGameState(), makeDeckSeeded(286));
  expect(s.hasFlor).toEqual({ p1: true, p2: true });
  expect(s.turn).toBe("p1");
  return s;
}
/** Semente 1: ninguém tem Flor. p1 começa. */
function maoSemFlor(): GameState {
  const s = dealHand(createGameState(), makeDeckSeeded(1));
  expect(s.hasFlor).toEqual({ p1: false, p2: false });
  expect(s.turn).toBe("p1");
  return s;
}

describe("Flor de verdade suspendendo o Truco (callFlor em truco_neg)", () => {
  it("Truco pedido, respondido com Flor: correr na negociação da Flor vale 1", () => {
    const truco = callTruco(maoComFlorDosDois(), "p1");
    const flor = callFlor(truco, "p2", "flor");
    expect(flor).toMatchObject({ phase: "flor_neg", florResumeTurn: "p2", trucoLevel: 2, turn: "p1" });
    expect(foldPoints(flor)).toBe(1);
    expect(fold(flor, "p1").state.score).toEqual({ p1: 0, p2: 1 });
  });

  it("Retruco pedido, respondido com Flor: correr na negociação da Flor vale 2 (nos dois sentidos)", () => {
    const retruco = raiseTruco(callTruco(maoComFlorDosDois(), "p1"), "p2");
    const flor = callFlor(retruco, "p1", "flor");
    expect(flor).toMatchObject({ phase: "flor_neg", florResumeTurn: "p1", trucoLevel: 3, turn: "p2" });
    expect(fold(flor, "p2").state.score).toEqual({ p1: 2, p2: 0 });
    expect(fold(flor, "p1").state.score).toEqual({ p1: 0, p2: 2 });
  });

  it("Vale Quatro pedido, respondido com Flor: correr vale 3; resolvida a Flor, a recusa do Vale Quatro também vale 3", () => {
    const vale4 = raiseTruco(raiseTruco(callTruco(maoComFlorDosDois(), "p1"), "p2"), "p1");
    const flor = callFlor(vale4, "p2", "flor");
    expect(flor).toMatchObject({ phase: "flor_neg", florResumeTurn: "p2", trucoLevel: 4 });
    expect(fold(flor, "p1").state.score.p2).toBe(3);
    // Flor aceita: volta a pergunta do Vale Quatro para quem respondia; correr ou recusar ali dá 3 a quem pediu.
    const back = acceptFlor(flor, "p1").state;
    expect(back).toMatchObject({ phase: "truco_neg", trucoLevel: 4, turn: "p2" });
    const florPts = back.score;
    expect(fold(back, "p2").state.score.p1).toBe(florPts.p1 + 3);
    expect(refuseTruco(back, "p2").state.score.p1).toBe(florPts.p1 + 3);
  });
});

describe("Envido pendente", () => {
  it("alcançável: Envido sem Truco, correr na negociação do Envido vale 1", () => {
    const envido = callEnvido(maoSemFlor(), "p1", "envido");
    expect(envido.phase).toBe("envido_neg");
    expect(fold(envido, "p2").state.score.p1).toBe(1);
  });

  it("Truco aceito antes da 1ª carta fecha o Envido (Will, 16/12): ninguém mais o pede, correr vale o Truco", () => {
    const aceito = acceptTruco(callTruco(maoSemFlor(), "p1"), "p2");
    expect(aceito).toMatchObject({ phase: "playing", turn: "p1", trucoLevel: 2 });
    expect(() => callEnvido(aceito, "p1", "envido")).toThrow(GameRuleError);
    expect(envidoChanceOpen(aceito)).toBe(false);
    expect(fold(aceito, "p2").state.score.p1).toBe(2);
  });

  it("Envido primeiro (Will, 16/12): quem responde ao 1º Truco pede Envido; correr nessa negociação vale o Truco pendente (1) ou 2 com o Envido aberto", () => {
    const truco = callTruco(maoSemFlor(), "p1");
    const envido = callEnvido(truco, "p2", "envido");
    expect(envido).toMatchObject({ phase: "envido_neg", trucoPendingEnvido: true });
    expect(foldPoints(envido)).toBe(1);
    expect(() => callEnvido(truco, "p1", "envido")).toThrow(GameRuleError); // quem pediu o Truco espera
  });

  it("defensivo (inalcançável hoje no 1×1): estado com Envido pendurado num Retruco vale o nível anterior, 2", () => {
    const retruco = raiseTruco(callTruco(maoSemFlor(), "p1"), "p2");
    const defensivo: GameState = { ...retruco, phase: "envido_neg", trucoPendingEnvido: true };
    expect(foldPoints(defensivo)).toBe(2);
  });
});

describe("fim da partida ao correr", () => {
  it("chegar à meta correndo encerra a partida uma vez; correr de novo é recusado e não soma", () => {
    const s = hand();
    const caller = s.turn;
    const aceito = acceptTruco(raiseTruco(callTruco({ ...s, score: { p1: 16, p2: 16 } }, caller), other(caller)), caller);
    const folder = aceito.turn;
    const result = fold(aceito, folder);
    expect(result.gameWinner).toBe(other(folder));
    expect(result.state.phase).toBe("game_over");
    expect(result.state.score[other(folder)]).toBe(19); // a última pontuação entra inteira, como nas outras jogadas
    expect(() => fold(result.state, folder)).toThrow(GameRuleError);
    expect(() => fold(result.state, other(folder))).toThrow(GameRuleError);
  });

  it("abaixo da meta, a mão acaba e ninguém ganha a partida", () => {
    const { state } = trucoAceito();
    const result = fold({ ...state, score: { p1: 15, p2: 15 } }, state.turn);
    expect(result.gameWinner).toBeUndefined();
    expect(result.state.score[other(state.turn)]).toBe(17);
  });
});

describe("texto do treinador (P3-49-02)", () => {
  it("a dica ai_fold_truco não diz mais que correr sempre custa 1 ponto", async () => {
    const { readFileSync } = await import("node:fs");
    const runtime = readFileSync("client/public/game-runtime.js", "utf8");
    const line = runtime.split("\n").find(l => l.includes("ai_fold_truco:"))!;
    expect(line).not.toContain("ceder 1 ponto");
    expect(line).toContain("2 no Retruco, 3 no Vale Quatro");
  });
});

// ── Chance de Envido (Will, 2026-12-13) ──
// A é o mão e não jogou ainda e B corre: B perde 2. Se A joga sem pedir nada e B corre: 1.
describe("correr com a chance de Envido aberta", () => {
  it("o mão não jogou ainda: correr vale 2 (de quem corre, seja qual for)", () => {
    const s = hand();
    expect(envidoChanceOpen(s)).toBe(true);
    expect(foldPoints(s)).toBe(2);
    const b = other(s.turn);
    expect(fold(s, b).state.score[s.turn]).toBe(2); // B (pé) corre antes de o mão jogar
    expect(fold(s, s.turn).state.score[b]).toBe(2); // o mão corre antes de jogar (vice-versa)
  });

  it("o mão joga sem pedir nada e o outro corre: vale 1", () => {
    const s0 = hand();
    const a = s0.turn;
    const s = playCard(s0, a, s0.hands[a][0].id).state;
    expect(envidoChanceOpen(s)).toBe(false);
    expect(fold(s, other(a)).state.score[a]).toBe(1);
  });

  it("Envido já resolvido: a chance passou, correr vale 1", () => {
    const s = { ...hand(), envidoResolved: true };
    expect(envidoChanceOpen(s)).toBe(false);
    expect(foldPoints(s)).toBe(1);
  });

  it("não soma com o Truco: Truco aceito antes da primeira carta continua 2; Retruco aceito, 3", () => {
    const { state } = trucoAceito();
    expect(envidoChanceOpen(state)).toBe(false); // Truco aceito fechou o Envido; o 2 vem do Truco
    expect(foldPoints(state)).toBe(2);
    const s = hand();
    const caller = s.turn;
    const aceito = acceptTruco(raiseTruco(callTruco(s, caller), other(caller)), caller);
    expect(foldPoints(aceito)).toBe(3);
  });

  it("Truco pedido antes da primeira carta: correr vale 2, recusar continua 1", () => {
    const s = hand();
    const pedido = callTruco(s, s.turn);
    const folder = pedido.turn;
    expect(fold(pedido, folder).state.score[other(folder)]).toBe(2);
    expect(refuseTruco(pedido, folder).state.score[other(folder)]).toBe(1);
  });

  it("a vista do jogador traz o que o Correr custa agora (foldPoints)", async () => {
    const { getPlayerView } = await import("./gameEngine");
    const s0 = hand();
    expect((getPlayerView(s0, "p1") as { foldPoints?: number }).foldPoints).toBe(2);
    const s = playCard(s0, s0.turn, s0.hands[s0.turn][0].id).state;
    expect((getPlayerView(s, "p1") as { foldPoints?: number }).foldPoints).toBe(1);
  });
});
