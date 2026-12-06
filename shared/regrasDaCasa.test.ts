import { describe, expect, it } from "vitest";
import {
  acceptEnvido, acceptFlor, callEnvido, callFlor, createGameState, dealHand,
  getEnvidoBet, getEnvidoRefusalPoints, getFlorBet, getFlorRefusalPoints, refuseEnvido,
  type GameState,
} from "./gameEngine";
import {
  acceptTeamEnvido, acceptTeamFlor, callTeamEnvido, callTeamFlor, createTeamGameState, dealTeamHand,
  refuseTeamEnvido, type TeamGameState, type TeamMode,
} from "./teamGameEngine";

// Regras da casa (W9): envido 2; envido-envido 4; real envido depois de envido 5 (valor
// final); real envido direto 3; falta envido ganha a partida. Flor 3; contra flor 6;
// contra flor e o resto ganha a partida. Não quero: quem recusa perde o que já estava
// aceito antes do último aumento.

function hand1v1(): GameState {
  const s = dealHand(createGameState(1));
  return { ...s, phase: "playing", hasFlor: { p1: false, p2: false }, score: { p1: 0, p2: 0 } };
}

function envido1v1(chain: string[]): GameState {
  let s = hand1v1();
  for (const action of chain) s = callEnvido(s, s.turn, action);
  return s;
}

describe("regras da casa: valores", () => {
  it.each([
    [["envido"], 2], [["envido", "envido2"], 4], [["real_envido"], 3],
    [["envido", "real_envido"], 5], [["envido", "envido2", "real_envido"], 5],
    [["envido", "falta_envido"], -1],
  ])("envido aceito %j vale %i", (chain, value) => {
    expect(getEnvidoBet(chain)).toBe(value);
  });

  it.each([
    [["envido"], 1], [["envido", "envido2"], 2], [["envido", "real_envido"], 2],
    [["envido", "envido2", "real_envido"], 4], [["real_envido"], 1],
    [["envido", "falta_envido"], 2], [["real_envido", "falta_envido"], 3],
    [["envido", "real_envido", "falta_envido"], 5], [["envido", "envido2", "real_envido", "falta_envido"], 5],
  ])("envido recusado %j dá %i", (chain, value) => {
    expect(getEnvidoRefusalPoints(chain)).toBe(value);
  });

  it("flor 3, contra flor 6, contra flor e o resto ganha a partida", () => {
    expect(getFlorBet(["flor"])).toBe(3);
    expect(getFlorBet(["flor", "contra_flor"])).toBe(6);
    expect(getFlorBet(["flor", "contra_flor", "contra_flor_resto"])).toBe(-1);
    expect(getFlorRefusalPoints(["flor"])).toBe(3);
    expect(getFlorRefusalPoints(["flor", "contra_flor"])).toBe(3);
    expect(getFlorRefusalPoints(["flor", "contra_flor", "contra_flor_resto"])).toBe(6);
  });
});

describe("regras da casa: 1x1 online", () => {
  it("quem responde pode subir o envido, e quem cantou não sobe o próprio canto", () => {
    const first = envido1v1(["envido"]);
    expect(() => callEnvido(first, first.envidoCaller!, "envido2")).toThrow();
    const raised = callEnvido(first, first.turn, "envido2");
    expect(raised.envidoChain).toEqual(["envido", "envido2"]);
    expect(raised.envidoBet).toBe(4);
    expect(raised.turn).toBe(first.envidoCaller);
    const real = callEnvido(raised, raised.turn, "real_envido");
    expect(real.envidoBet).toBe(5);
    expect(acceptEnvido(real).points).toBe(5);
    expect(refuseEnvido(real).points).toBe(4);
  });

  it("não aceita aumento fora de ordem", () => {
    const real = envido1v1(["real_envido"]);
    expect(() => callEnvido(real, real.turn, "envido")).toThrow();
    expect(() => callEnvido(hand1v1(), hand1v1().turn, "envido2")).toThrow();
  });

  it("contra flor aceita vale 6", () => {
    let s: GameState = { ...hand1v1(), hasFlor: { p1: true, p2: true } };
    s = callFlor(s, s.turn, "flor");
    s = callFlor(s, s.turn, "contra_flor");
    expect(acceptFlor(s).points).toBe(6);
  });

  it("flor de um lado só fica com quem tem flor, mesmo com envido maior do outro lado", () => {
    let s: GameState = { ...hand1v1(), turn: "p1", hasFlor: { p1: true, p2: false }, envidoPoints: { p1: 21, p2: 33 } };
    s = callFlor(s, "p1", "flor");
    const result = acceptFlor(s);
    expect(result.florWinner).toBe("p1");
    expect(result.points).toBe(3);
  });
});

describe.each(["2v2", "3v3"] as TeamMode[])("regras da casa: %s", mode => {
  const table = (): TeamGameState => {
    const s = dealTeamHand(createTeamGameState(mode, 1));
    for (const player of s.playerOrder) s.hasFlor[player] = false;
    return s;
  };

  it("a equipe que responde pode subir o envido", () => {
    let s = table();
    s = callTeamEnvido(s, s.turn, "envido");
    expect(() => callTeamEnvido(s, s.envidoCaller!, "envido2")).toThrow();
    s = callTeamEnvido(s, s.turn, "envido2");
    expect(s.envidoBet).toBe(4);
    s = callTeamEnvido(s, s.turn, "real_envido");
    expect(s.envidoBet).toBe(5);
    expect(acceptTeamEnvido(s, s.turn).points).toBe(5);
    expect(refuseTeamEnvido(s, s.turn).points).toBe(4);
  });

  it("contra flor aceita vale 6", () => {
    let s = table();
    const caller = s.turn;
    const rival = s.playerOrder.find(p => s.teams[p] !== s.teams[caller])!;
    s.hasFlor[caller] = true; s.hasFlor[rival] = true;
    s = callTeamFlor(s, caller, "flor");
    s = callTeamFlor(s, rival, "contra_flor");
    expect(acceptTeamFlor(s, caller).points).toBe(6);
  });

  it("flor de uma equipe só fica com ela, mesmo com envido maior do outro lado", () => {
    let s = table();
    const caller = s.turn;
    s.hasFlor[caller] = true;
    for (const p of s.playerOrder) s.envidoPoints[p] = s.teams[p] === s.teams[caller] ? (p === caller ? 21 : 33) : 33;
    s = callTeamFlor(s, caller, "flor");
    const result = acceptTeamFlor(s, s.turn);
    expect(result.florWinner).toBe(s.teams[caller]);
    expect(result.points).toBe(3);
  });
});
