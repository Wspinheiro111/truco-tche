import { describe, expect, it } from "vitest";
import {
  acceptEnvido, acceptFlor, callEnvido, callFlor, createGameState, dealHand,
  getEnvidoBet, getEnvidoRefusalPoints, getFlorBet, getFlorRefusalPoints, nextEnvidoActions, nextFlorActions,
  refuseEnvido, refuseFlor, type GameState, type Player,
} from "./gameEngine";
import {
  acceptTeamEnvido, acceptTeamFlor, callTeamEnvido, callTeamFlor, canTeamPlayerAct, createTeamGameState, dealTeamHand,
  getTeamPlayerView,
  refuseTeamEnvido, refuseTeamFlor, type Team, type TeamGameState, type TeamMode,
} from "./teamGameEngine";

// Regras da casa (W9): envido 2; envido-envido 4; real envido direto 3; real envido depois de um ou dois
// envidos 5 (valor final); falta envido ganha a partida. Flor 3; contra flor 6; contra flor e o resto ganha
// a partida; flor de um lado só fica com quem tem flor. Não quero: quem recusa perde o que estava aceito
// antes do último aumento. "WIN" = quem vence a aposta fecha a partida exatamente na meta.

const WIN = "WIN" as const;
type Value = number | typeof WIN;

const ENVIDO: Array<[string[], Value, number]> = [
  [["envido"], 2, 1],
  [["envido", "envido2"], 4, 2],
  [["real_envido"], 3, 1],
  [["envido", "real_envido"], 5, 2],
  [["envido", "envido2", "real_envido"], 5, 4],
  [["falta_envido"], WIN, 1],
  [["envido", "falta_envido"], WIN, 2],
  [["envido", "envido2", "falta_envido"], WIN, 4],
  [["real_envido", "falta_envido"], WIN, 3],
  [["envido", "real_envido", "falta_envido"], WIN, 5],
  [["envido", "envido2", "real_envido", "falta_envido"], WIN, 5],
];

const FLOR: Array<[string[], Value, number]> = [
  [["flor"], 3, 3],
  [["flor", "contra_flor"], 6, 3],
  [["flor", "contra_flor", "contra_flor_resto"], WIN, 6],
];

const STARTS: Array<[number, number]> = [[0, 0], [8, 5], [3, 10]];

describe("regras da casa: tabelas", () => {
  it.each(ENVIDO)("envido %j: aceito %s, recusado %i", (chain, accepted, refused) => {
    expect(getEnvidoBet(chain)).toBe(accepted === WIN ? -1 : accepted);
    expect(getEnvidoRefusalPoints(chain)).toBe(refused);
  });

  it.each(FLOR)("flor %j: aceita %s, recusada %i", (chain, accepted, refused) => {
    expect(getFlorBet(chain)).toBe(accepted === WIN ? -1 : accepted);
    expect(getFlorRefusalPoints(chain)).toBe(refused);
  });

  it("ordem dos cantos", () => {
    expect(nextEnvidoActions([])).toEqual(["envido", "real_envido", "falta_envido"]);
    expect(nextEnvidoActions(["envido"])).toEqual(["envido2", "real_envido", "falta_envido"]);
    expect(nextEnvidoActions(["envido", "envido2"])).toEqual(["real_envido", "falta_envido"]);
    expect(nextEnvidoActions(["real_envido"])).toEqual(["falta_envido"]);
    expect(nextEnvidoActions(["falta_envido"])).toEqual([]);
    expect(nextFlorActions([])).toEqual(["flor"]);
    expect(nextFlorActions(["flor"])).toEqual(["contra_flor"]);
    expect(nextFlorActions(["flor", "contra_flor"])).toEqual(["contra_flor_resto"]);
    expect(nextFlorActions(["flor", "contra_flor", "contra_flor_resto"])).toEqual([]);
    expect(nextFlorActions(["contra_flor"])).toEqual([]);
  });
});

// ── 1x1 online ──
function hand1v1(score: [number, number], flor = { p1: false, p2: false }): GameState {
  const s = dealHand(createGameState(1));
  return { ...s, phase: "playing", turn: "p1", handMano: "p1", hasFlor: flor, score: { p1: score[0], p2: score[1] } };
}

const other = (p: Player): Player => (p === "p1" ? "p2" : "p1");

describe("regras da casa: 1x1 online", () => {
  for (const [chain, accepted, refused] of ENVIDO) {
    for (const start of STARTS) {
      for (const winner of ["p1", "p2"] as Player[]) {
        it(`envido ${chain.join("+")} aceito, ${winner} vence, placar ${start.join("x")}`, () => {
          let s = { ...hand1v1(start), envidoPoints: { p1: winner === "p1" ? 31 : 20, p2: winner === "p2" ? 31 : 20 } };
          for (const action of chain) s = callEnvido(s, s.turn, action);
          const result = acceptEnvido(s, s.turn);
          const before = s.score[winner];
          expect(result.envidoWinner).toBe(winner);
          if (accepted === WIN) {
            expect(result.state.score[winner]).toBe(s.target);
            expect(result.state.phase).toBe("game_over");
            expect(result.points).toBe(s.target - before);
          } else {
            expect(result.points).toBe(accepted);
            expect(result.state.score[winner]).toBe(before + accepted);
            expect(result.state.score[other(winner)]).toBe(s.score[other(winner)]);
          }
          expect(() => callEnvido(result.state, result.state.turn, "envido")).toThrow();
        });
      }
      it(`envido ${chain.join("+")} recusado, placar ${start.join("x")}`, () => {
        let s = hand1v1(start);
        for (const action of chain) s = callEnvido(s, s.turn, action);
        const caller = s.envidoCaller!;
        const result = refuseEnvido(s, s.turn);
        expect(result.points).toBe(refused);
        expect(result.state.score[caller]).toBe(s.score[caller] + refused);
        expect(result.state.score[other(caller)]).toBe(s.score[other(caller)]);
        expect(() => callEnvido(result.state, result.state.turn, "envido")).toThrow();
      });
    }
  }

  for (const [chain, accepted, refused] of FLOR) {
    for (const start of STARTS) {
      for (const winner of ["p1", "p2"] as Player[]) {
        it(`flor ${chain.join("+")} aceita, ${winner} vence, placar ${start.join("x")}`, () => {
          let s = { ...hand1v1(start, { p1: true, p2: true }), envidoPoints: { p1: winner === "p1" ? 35 : 25, p2: winner === "p2" ? 35 : 25 } };
          for (const action of chain) s = callFlor(s, s.turn, action);
          const before = s.score[winner];
          const result = acceptFlor(s, s.turn);
          expect(result.florWinner).toBe(winner);
          if (accepted === WIN) {
            expect(result.state.score[winner]).toBe(s.target);
            expect(result.state.phase).toBe("game_over");
          } else {
            expect(result.state.score[winner]).toBe(before + accepted);
          }
          expect(() => callFlor(result.state, result.state.turn, "flor")).toThrow();
        });
      }
      it(`flor ${chain.join("+")} recusada, placar ${start.join("x")}`, () => {
        let s = hand1v1(start, { p1: true, p2: true });
        for (const action of chain) s = callFlor(s, s.turn, action);
        const caller = s.florCaller!;
        const result = refuseFlor(s, s.turn);
        expect(result.state.score[caller]).toBe(s.score[caller] + refused);
        expect(() => callFlor(result.state, result.state.turn, "flor")).toThrow();
      });
    }
  }

  it("flor de um lado só fica com quem tem flor, mesmo com envido maior do outro lado", () => {
    let s: GameState = { ...hand1v1([0, 0], { p1: true, p2: false }), envidoPoints: { p1: 21, p2: 33 } };
    s = callFlor(s, "p1", "flor");
    const result = acceptFlor(s, "p2");
    expect(result.florWinner).toBe("p1");
    expect(result.points).toBe(3);
  });

  it("cantos fora de ordem são recusados", () => {
    const s = hand1v1([0, 0]);
    expect(() => callEnvido(s, "p1", "envido2")).toThrow();
    const env = callEnvido(s, "p1", "envido");
    expect(() => callEnvido(env, "p1", "envido2")).toThrow(); // quem cantou não sobe o próprio canto
    const real = callEnvido(env, "p2", "real_envido");
    expect(() => callEnvido(real, "p1", "envido2")).toThrow();
    expect(() => callEnvido(real, "p1", "real_envido")).toThrow();
    const falta = callEnvido(real, "p1", "falta_envido");
    expect(() => callEnvido(falta, "p2", "falta_envido")).toThrow();
    const f = hand1v1([0, 0], { p1: true, p2: true });
    expect(() => callFlor(f, "p1", "contra_flor")).toThrow();
    const flor = callFlor(f, "p1", "flor");
    expect(() => callFlor(flor, "p2", "flor")).toThrow();
    expect(() => callFlor(flor, "p2", "contra_flor_resto")).toThrow();
    const resto = callFlor(callFlor(flor, "p2", "contra_flor"), "p1", "contra_flor_resto");
    expect(() => callFlor(resto, "p2", "contra_flor")).toThrow();
  });
});

// ── Duplas e trios ──
describe.each(["2v2", "3v3"] as TeamMode[])("regras da casa: %s", mode => {
  const table = (score: [number, number], florFor: Team[] = []): TeamGameState => {
    const s = dealTeamHand(createTeamGameState(mode, 1));
    for (const p of s.playerOrder) s.hasFlor[p] = false;
    for (const team of florFor) s.hasFlor[s.playerOrder.find(p => s.teams[p] === team)!] = true;
    return { ...s, score: { A: score[0], B: score[1] } };
  };
  const setPoints = (s: TeamGameState, winner: Team, high: number, low: number) => {
    for (const p of s.playerOrder) s.envidoPoints[p] = s.teams[p] === winner ? high : low;
    return s;
  };
  const otherTeam = (t: Team): Team => (t === "A" ? "B" : "A");

  for (const [chain, accepted, refused] of ENVIDO) {
    for (const start of STARTS) {
      for (const winner of ["A", "B"] as Team[]) {
        it(`envido ${chain.join("+")} aceito, equipe ${winner} vence, placar ${start.join("x")}`, () => {
          let s = setPoints(table(start), winner, 31, 20);
          for (const action of chain) s = callTeamEnvido(s, s.turn, action);
          const before = s.score[winner];
          const result = acceptTeamEnvido(s, s.turn);
          expect(result.envidoWinner).toBe(winner);
          if (accepted === WIN) {
            expect(result.state.score[winner]).toBe(s.target);
            expect(result.state.phase).toBe("game_over");
          } else {
            expect(result.state.score[winner]).toBe(before + accepted);
            expect(result.state.score[otherTeam(winner)]).toBe(s.score[otherTeam(winner)]);
          }
          expect(() => callTeamEnvido(result.state, result.state.turn, "envido")).toThrow();
        });
      }
      it(`envido ${chain.join("+")} recusado, placar ${start.join("x")}`, () => {
        let s = table(start);
        for (const action of chain) s = callTeamEnvido(s, s.turn, action);
        const team = s.teams[s.envidoCaller!];
        const result = refuseTeamEnvido(s, s.turn);
        expect(result.state.score[team]).toBe(s.score[team] + refused);
        expect(() => callTeamEnvido(result.state, result.state.turn, "envido")).toThrow();
      });
    }
  }

  for (const [chain, accepted, refused] of FLOR) {
    for (const start of STARTS) {
      for (const winner of ["A", "B"] as Team[]) {
        it(`flor ${chain.join("+")} aceita, equipe ${winner} vence, placar ${start.join("x")}`, () => {
          let s = table(start, ["A", "B"]);
          for (const p of s.playerOrder) s.envidoPoints[p] = s.hasFlor[p] ? (s.teams[p] === winner ? 35 : 25) : 33;
          s = playFlor(s, chain);
          const before = s.score[winner];
          const result = acceptTeamFlor(s, s.turn);
          expect(result.florWinner).toBe(winner);
          if (accepted === WIN) {
            expect(result.state.score[winner]).toBe(s.target);
            expect(result.state.phase).toBe("game_over");
          } else {
            expect(result.state.score[winner]).toBe(before + accepted);
            expect(result.state.envidoResolved).toBe(true);
            expect(() => callTeamFlor(result.state, result.state.turn, "flor")).toThrow();
          }
        });
      }
      it(`flor ${chain.join("+")} recusada, placar ${start.join("x")}`, () => {
        let s = playFlor(table(start, ["A", "B"]), chain);
        const team = s.teams[s.florCaller!];
        const result = refuseTeamFlor(s, s.turn);
        expect(result.state.score[team]).toBe(s.score[team] + refused);
        expect(result.state.envidoResolved).toBe(true);
        expect(() => callTeamFlor(result.state, result.state.turn, "flor")).toThrow();
      });
    }
  }

  // Cada canto sai de quem tem flor na equipe da vez (o primeiro, na vez; os aumentos, da equipe que responde).
  function playFlor(s: TeamGameState, chain: string[]): TeamGameState {
    let state = s;
    chain.forEach((action, i) => {
      const team: Team = i === 0 ? state.teams[state.turn] : otherTeam(state.teams[state.florCaller!]);
      const singer = i === 0 && state.hasFlor[state.turn] ? state.turn : state.playerOrder.find(p => state.teams[p] === team && state.hasFlor[p])!;
      if (i === 0) state = { ...state, turn: singer };
      state = callTeamFlor(state, singer, action);
    });
    return state;
  }

  it("flor de uma equipe só fica com ela, mesmo com envido maior do outro lado", () => {
    let s = table([0, 0], ["A"]);
    const singer = s.playerOrder.find(p => s.hasFlor[p])!;
    for (const p of s.playerOrder) s.envidoPoints[p] = p === singer ? 21 : 33;
    s = callTeamFlor({ ...s, turn: singer }, singer, "flor");
    const result = acceptTeamFlor(s, s.turn);
    expect(result.florWinner).toBe("A");
    expect(result.points).toBe(3);
  });

  it("flor não pontua duas vezes na mesma mão", () => {
    let s = table([0, 0], ["A"]);
    const singer = s.playerOrder.find(p => s.hasFlor[p])!;
    s = callTeamFlor({ ...s, turn: singer }, singer, "flor");
    const accepted = acceptTeamFlor(s, s.turn).state;
    expect(() => callTeamFlor({ ...accepted, turn: singer }, singer, "flor")).toThrow();
    const refused = refuseTeamFlor(s, s.turn).state;
    expect(() => callTeamFlor({ ...refused, turn: singer }, singer, "flor")).toThrow();
  });

  it("cantos de flor fora de ordem são recusados", () => {
    const s = table([0, 0], ["A", "B"]);
    const a = s.playerOrder.find(p => s.hasFlor[p] && s.teams[p] === "A")!;
    const b = s.playerOrder.find(p => s.hasFlor[p] && s.teams[p] === "B")!;
    const start = { ...s, turn: a };
    expect(() => callTeamFlor(start, a, "contra_flor")).toThrow();
    expect(() => callTeamFlor(start, a, "inventado")).toThrow();
    const flor = callTeamFlor(start, a, "flor");
    expect(() => callTeamFlor(flor, b, "flor")).toThrow();
    expect(() => callTeamFlor(flor, b, "contra_flor_resto")).toThrow();
    expect(() => callTeamFlor(flor, b, "inventado")).toThrow();
    const contra = callTeamFlor(flor, b, "contra_flor");
    expect(() => callTeamFlor(contra, a, "contra_flor")).toThrow();
    expect(() => callTeamFlor(contra, a, "flor")).toThrow();
    const resto = callTeamFlor(contra, a, "contra_flor_resto");
    expect(() => callTeamFlor(resto, b, "contra_flor")).toThrow();
    expect(() => callTeamFlor(resto, b, "contra_flor_resto")).toThrow();
  });

  // P2-028-05: a vez da flor vai para quem pode subir. P1 (A) tem flor; P2 (B) não; o último de B tem.
  const lastOf = (s: TeamGameState, team: Team) => [...s.playerOrder].reverse().find(p => s.teams[p] === team)!;
  const florTable = () => {
    const s = table([0, 0]);
    s.hasFlor.p1 = true; s.hasFlor[lastOf(s, "B")] = true;
    return { ...s, turn: "p1" as const };
  };

  it("a resposta da flor vai para o adversário que tem flor, não para o primeiro adversário", () => {
    const s = florTable();
    const holder = lastOf(s, "B");
    expect(holder).not.toBe("p2");
    const flor = callTeamFlor(s, "p1", "flor");
    expect(flor.turn).toBe(holder);
    expect(canTeamPlayerAct(flor, holder)).toBe(true);
    // O primeiro adversário (sem flor) não pode subir; quem tem flor pode, na vez dele.
    expect(() => callTeamFlor(flor, "p2", "contra_flor")).toThrow();
    const contra = callTeamFlor(flor, flor.turn, "contra_flor");
    // A volta também vai para quem tem flor do outro lado: P1.
    expect(contra.turn).toBe("p1");
    const resto = callTeamFlor(contra, contra.turn, "contra_flor_resto");
    expect(resto.turn).toBe(holder);
    for (const p of s.playerOrder) resto.envidoPoints[p] = p === holder ? 37 : 30;
    const result = acceptTeamFlor(resto, resto.turn);
    expect(result.florWinner).toBe("B");
    expect(result.state.score.B).toBe(s.target);
  });

  it("sem flor do outro lado, a resposta continua com o primeiro adversário", () => {
    const s = table([0, 0]);
    s.hasFlor.p1 = true;
    const flor = callTeamFlor({ ...s, turn: "p1" }, "p1", "flor");
    expect(flor.turn).toBe("p2");
    const result = acceptTeamFlor(flor, flor.turn);
    expect(result).toMatchObject({ florWinner: "A", points: 3 });
  });

  it("a vez de quem tem flor não abre a flor nem os pontos dele para a outra equipe", () => {
    const s = florTable();
    const flor = callTeamFlor(s, "p1", "flor");
    const view = getTeamPlayerView(flor, "p1");
    expect(view.hasFlor[lastOf(s, "B")]).toBe(false);
    expect(view.envidoPoints[lastOf(s, "B")]).toBe(0);
    expect(view.hands[lastOf(s, "B")]).toEqual([]);
  });

  it("cantos de envido fora de ordem são recusados", () => {
    const s = table([0, 0]);
    expect(() => callTeamEnvido(s, s.turn, "envido2")).toThrow();
    const env = callTeamEnvido(s, s.turn, "envido");
    expect(() => callTeamEnvido(env, env.envidoCaller!, "envido2")).toThrow();
    const real = callTeamEnvido(env, env.turn, "real_envido");
    expect(() => callTeamEnvido(real, real.turn, "envido2")).toThrow();
    const falta = callTeamEnvido(real, real.turn, "falta_envido");
    expect(() => callTeamEnvido(falta, falta.turn, "falta_envido")).toThrow();
  });
});
