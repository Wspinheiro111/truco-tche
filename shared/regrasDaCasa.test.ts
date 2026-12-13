import { describe, expect, it } from "vitest";
import {
  acceptEnvido, acceptFlor, callEnvido, callFlor, createGameState, dealHand, makeDeck,
  faltaEnvidoValue, getEnvidoBet, getEnvidoRefusalPoints, getFlorBet, getFlorRefusalPoints, nextEnvidoActions, nextFlorActions,
  getPlayerView, playCard, refuseEnvido, refuseFlor, type GameState, type Player,
} from "./gameEngine";
import {
  acceptTeamEnvido, acceptTeamFlor, callTeamEnvido, callTeamFlor, canTeamPlayerAct, createTeamGameState, dealTeamHand,
  getTeamPlayerView, playTeamCard, teamFlorResponders, type TeamPlayer,
  refuseTeamEnvido, refuseTeamFlor, type Team, type TeamGameState, type TeamMode,
} from "./teamGameEngine";

// Regras da casa (W9): envido 2; envido-envido 4; real envido direto 3; real envido depois de um ou dois
// envidos 5 (valor final); falta envido vale o que falta ao placar mais alto para a meta, quem quer que ganhe
// (Will, 13/12: 8 a 7 até 15 = 7; 10 a 5 = 5). Flor 3; contra flor 6; contra flor e o resto ganha a partida;
// flor de um lado só vale 3 na hora (sem Quero nem Não quero); com flor dos dois lados, a flor não se recusa:
// Quero, Contra-Flor ou Contra-Flor e o Resto direto (W9, 06/12). Não quero: quem recusa perde o que valia
// antes do último aumento.
// Marcadores das tabelas (P3-055-04): "FALTA" = a Falta Envido aceita, que vale meta − maior placar e só fecha a
// partida se o vencedor chegar à meta; "WIN" = a Contra-Flor e o Resto aceita, em que quem vence fecha a partida
// exatamente na meta. Recusada "null": não se pode recusar.

const WIN = "WIN" as const;
const FALTA = "FALTA" as const;
type Value = number | typeof WIN;

const ENVIDO: Array<[string[], number | typeof FALTA, number]> = [
  [["envido"], 2, 1],
  [["envido", "envido2"], 4, 2],
  [["real_envido"], 3, 1],
  [["envido", "real_envido"], 5, 2],
  [["envido", "envido2", "real_envido"], 5, 4],
  [["falta_envido"], FALTA, 1],
  [["envido", "falta_envido"], FALTA, 2],
  [["envido", "envido2", "falta_envido"], FALTA, 4],
  [["real_envido", "falta_envido"], FALTA, 3],
  [["envido", "real_envido", "falta_envido"], FALTA, 5],
  [["envido", "envido2", "real_envido", "falta_envido"], FALTA, 5],
];

const FLOR: Array<[string[], Value, number | null]> = [
  [["flor"], 3, null],
  [["flor", "contra_flor"], 6, 3],
  [["flor", "contra_flor_resto"], WIN, 3],
  [["flor", "contra_flor", "contra_flor_resto"], WIN, 6],
];

const STARTS: Array<[number, number]> = [[0, 0], [8, 5], [3, 10]];

describe("regras da casa: tabelas", () => {
  it.each(ENVIDO)("envido %j: aceito %s, recusado %i", (chain, accepted, refused) => {
    expect(getEnvidoBet(chain)).toBe(accepted === FALTA ? -1 : accepted);
    expect(getEnvidoRefusalPoints(chain)).toBe(refused);
  });

  it.each(FLOR)("flor %j: aceita %s, recusada %i", (chain, accepted, refused) => {
    expect(getFlorBet(chain)).toBe(accepted === WIN ? -1 : accepted);
    if (refused !== null) expect(getFlorRefusalPoints(chain)).toBe(refused);
  });

  it("ordem dos cantos", () => {
    expect(nextEnvidoActions([])).toEqual(["envido", "real_envido", "falta_envido"]);
    expect(nextEnvidoActions(["envido"])).toEqual(["envido2", "real_envido", "falta_envido"]);
    expect(nextEnvidoActions(["envido", "envido2"])).toEqual(["real_envido", "falta_envido"]);
    expect(nextEnvidoActions(["real_envido"])).toEqual(["falta_envido"]);
    expect(nextEnvidoActions(["falta_envido"])).toEqual([]);
    expect(nextFlorActions([])).toEqual(["flor"]);
    expect(nextFlorActions(["flor"])).toEqual(["contra_flor", "contra_flor_resto"]);
    expect(nextFlorActions(["flor", "contra_flor_resto"])).toEqual([]);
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

// Depois de um envido aceito (P3-055-02): ou a partida acabou com o vencedor na meta, ou ela segue com fase,
// vencedor, vez e próxima carta explícitos (nada de comparar a fase com ela mesma).
function expectEnvidoOutcome1v1(result: ReturnType<typeof acceptEnvido>, winner: Player, ends: boolean) {
  if (ends) {
    expect(result.state.phase).toBe("game_over");
    expect(result.gameWinner).toBe(winner);
    expect(result.state.winner).toBe(winner);
    return;
  }
  expect(result.state.phase).toBe("playing");
  expect(result.gameWinner).toBeUndefined();
  expect(result.state.winner).toBeNull();
  expect(result.state.turn).toBe(result.state.handMano);
  const next = playCard(result.state, result.state.turn, result.state.hands[result.state.turn][0].id);
  expect(next.state.table).toHaveLength(1);
}

function expectEnvidoOutcomeTeam(result: ReturnType<typeof acceptTeamEnvido>, winner: Team, ends: boolean) {
  if (ends) {
    expect(result.state.phase).toBe("game_over");
    expect(result.gameWinner).toBe(winner);
    expect(result.state.winner).toBe(winner);
    return;
  }
  expect(result.state.phase).toBe("playing");
  expect(result.gameWinner).toBeUndefined();
  expect(result.state.winner).toBeNull();
  expect(result.state.turn).toBe(result.state.handMano);
  const next = playTeamCard(result.state, result.state.turn, result.state.hands[result.state.turn][0].id);
  expect(next.state.table).toHaveLength(1);
}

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
          // Falta: meta − maior placar, para quem ganhar (Will, 13/12).
          const value = accepted === FALTA ? s.target - Math.max(start[0], start[1]) : accepted;
          expect(result.points).toBe(value);
          expect(result.state.score[winner]).toBe(before + value);
          expect(result.state.score[other(winner)]).toBe(s.score[other(winner)]);
          expectEnvidoOutcome1v1(result, winner, before + value >= s.target);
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
        if (refused === null) {
          expect(() => refuseFlor(s, s.turn)).toThrow();
          return;
        }
        const result = refuseFlor(s, s.turn);
        expect(result.state.score[caller]).toBe(s.score[caller] + refused);
        expect(() => callFlor(result.state, result.state.turn, "flor")).toThrow();
      });
    }
  }

  it("flor de um lado só vale 3 na hora, sem resposta, mesmo com envido maior do outro lado", () => {
    for (const start of STARTS) {
      const s: GameState = { ...hand1v1(start, { p1: true, p2: false }), envidoPoints: { p1: 21, p2: 33 } };
      const flor = callFlor(s, "p1", "flor");
      expect(flor.phase).toBe("playing");
      expect(flor.envidoResolved).toBe(true);
      expect(flor.score).toEqual({ p1: start[0] + 3, p2: start[1] });
      expect(flor.turn).toBe(flor.handMano);
      expect(() => acceptFlor(flor, "p2")).toThrow();
      expect(() => refuseFlor(flor, "p2")).toThrow();
    }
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
    expect(() => callFlor(flor, "p1", "contra_flor")).toThrow(); // quem cantou não sobe a própria flor
    const resto = callFlor(callFlor(flor, "p2", "contra_flor"), "p1", "contra_flor_resto");
    expect(() => callFlor(resto, "p2", "contra_flor")).toThrow();
    // A Contra-Flor e o Resto pode vir direto, em resposta à flor; depois dela, nada.
    const direct = callFlor(flor, "p2", "contra_flor_resto");
    expect(direct).toMatchObject({ phase: "flor_neg", florCaller: "p2", turn: "p1", florBet: direct.target });
    expect(() => callFlor(direct, "p1", "contra_flor")).toThrow();
    expect(() => callFlor(direct, "p1", "contra_flor_resto")).toThrow();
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
          // Falta: meta − maior placar, para a equipe que ganhar (Will, 13/12).
          const value = accepted === FALTA ? s.target - Math.max(start[0], start[1]) : accepted;
          expect(result.points).toBe(value);
          expect(result.state.score[winner]).toBe(before + value);
          expect(result.state.score[otherTeam(winner)]).toBe(s.score[otherTeam(winner)]);
          expectEnvidoOutcomeTeam(result, winner, before + value >= s.target);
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
        if (refused === null) {
          expect(() => refuseTeamFlor(s, s.turn)).toThrow();
          return;
        }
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

  it("flor de uma equipe só vale 3 na hora, sem resposta, mesmo com envido maior do outro lado", () => {
    for (const start of STARTS) {
      const s = table(start, ["A"]);
      const singer = s.playerOrder.find(p => s.hasFlor[p])!;
      for (const p of s.playerOrder) s.envidoPoints[p] = p === singer ? 21 : 33;
      const flor = callTeamFlor({ ...s, turn: singer }, singer, "flor");
      expect(flor.phase).toBe("playing");
      expect(flor.score).toEqual({ A: start[0] + 3, B: start[1] });
      for (const p of s.playerOrder.filter(p => s.teams[p] === "B")) {
        expect(() => acceptTeamFlor(flor, p)).toThrow();
        expect(() => refuseTeamFlor(flor, p)).toThrow();
      }
    }
  });

  it("flor não pontua duas vezes na mesma mão", () => {
    const s = table([0, 0], ["A"]);
    const singer = s.playerOrder.find(p => s.hasFlor[p])!;
    const direct = callTeamFlor({ ...s, turn: singer }, singer, "flor");
    expect(() => callTeamFlor({ ...direct, turn: singer }, singer, "flor")).toThrow();
    const both = table([0, 0], ["A", "B"]);
    const a = both.playerOrder.find(p => both.hasFlor[p] && both.teams[p] === "A")!;
    const pending = callTeamFlor({ ...both, turn: a }, a, "flor");
    const accepted = acceptTeamFlor(pending, pending.turn).state;
    expect(() => callTeamFlor({ ...accepted, turn: a }, a, "flor")).toThrow();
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
    expect(() => callTeamFlor(flor, b, "inventado")).toThrow();
    // A Contra-Flor e o Resto pode vir direto, em resposta à flor; depois dela, nada.
    const direct = callTeamFlor(flor, b, "contra_flor_resto");
    expect(() => callTeamFlor(direct, a, "contra_flor")).toThrow();
    expect(() => callTeamFlor(direct, a, "contra_flor_resto")).toThrow();
    const contra = callTeamFlor(flor, b, "contra_flor");
    expect(() => callTeamFlor(contra, a, "contra_flor")).toThrow();
    expect(() => callTeamFlor(contra, a, "flor")).toThrow();
    const resto = callTeamFlor(contra, a, "contra_flor_resto");
    expect(() => callTeamFlor(resto, b, "contra_flor")).toThrow();
    expect(() => callTeamFlor(resto, b, "contra_flor_resto")).toThrow();
  });

  // P2-028-05 e P2-028-07: a Flor é pedida a toda a equipe adversária; a vez pública fica com o primeiro
  // adversário, para a outra equipe não deduzir quem tem flor. P1 (A) tem flor; P2 (B) não; o último de B tem.
  const lastOf = (s: TeamGameState, team: Team) => [...s.playerOrder].reverse().find(p => s.teams[p] === team)!;
  const florTable = () => {
    const s = table([0, 0]);
    s.hasFlor.p1 = true; s.hasFlor[lastOf(s, "B")] = true;
    return { ...s, turn: "p1" as const };
  };

  it("a Flor vai para toda a equipe adversária, com a vez pública no primeiro adversário", () => {
    const s = florTable();
    const holder = lastOf(s, "B");
    expect(holder).not.toBe("p2");
    const flor = callTeamFlor(s, "p1", "flor");
    expect(flor.turn).toBe("p2");
    expect(teamFlorResponders(flor)).toEqual(s.playerOrder.filter(p => s.teams[p] === "B"));
    expect(canTeamPlayerAct(flor, holder)).toBe(true);
    // O primeiro adversário (sem flor) não pode subir; quem tem flor pode, mesmo sem a vez pública.
    expect(() => callTeamFlor(flor, "p2", "contra_flor")).toThrow();
    const contra = callTeamFlor(flor, holder, "contra_flor");
    // A Contra-Flor é pedida a toda a equipe A; quem tem flor nela (P1) sobe para o resto.
    expect(teamFlorResponders(contra)).toEqual(s.playerOrder.filter(p => s.teams[p] === "A"));
    const resto = callTeamFlor(contra, "p1", "contra_flor_resto");
    for (const p of s.playerOrder) resto.envidoPoints[p] = p === holder ? 37 : 30;
    // Qualquer adversário de quem cantou responde: aqui, o primeiro adversário, que não tem flor.
    const result = acceptTeamFlor(resto, resto.turn);
    expect(result.florWinner).toBe("B");
    expect(result.state.score.B).toBe(s.target);
    expect(teamFlorResponders(result.state)).toEqual([]);
  });

  it("sem flor do outro lado, ninguém responde: a flor vale 3 e a vez volta ao mão", () => {
    const s = table([0, 0]);
    s.hasFlor.p1 = true;
    const flor = callTeamFlor({ ...s, turn: "p1" }, "p1", "flor");
    expect(flor).toMatchObject({ phase: "playing", score: { A: 3, B: 0 }, turn: flor.handMano });
    expect(teamFlorResponders(flor)).toEqual([]);
  });

  it("a equipe de quem cantou vê exatamente o mesmo, tenha a flor o primeiro adversário ou o parceiro dele", () => {
    // Mãos reais: A com as mesmas cartas; em B, a flor de Copas está com P2 numa mesa e com o último de B
    // na outra (as mãos de B trocam de lugar). Para a equipe A, as duas mesas são iguais.
    const n = mode === "2v2" ? 4 : 6;
    const plain = [["4-Ouros", "5-Bastos", "6-Ouros"], ["7-Ouros", "10-Bastos", "11-Ouros"], ["1-Ouros", "2-Bastos", "3-Ouros"],
      ["4-Bastos", "5-Ouros", "6-Bastos"], ["12-Ouros", "1-Bastos", "2-Ouros"]];
    const deal = (florSeat: number) => {
      // A: P1 com flor de Espadas e as mesmas mãos sem flor nas duas mesas. B: a flor de Copas no
      // assento pedido e as mãos sem flor de B, na ordem, nos outros assentos de B.
      const hands: string[][] = [];
      let a = 0; let b = 2;
      for (let seat = 1; seat <= n; seat++) {
        if (seat === 1) hands.push(["1-Espadas", "2-Espadas", "3-Espadas"]);
        else if (seat % 2 === 1) hands.push(plain[a++]);
        else if (seat === florSeat) hands.push(["5-Copas", "6-Copas", "7-Copas"]);
        else hands.push(plain[b++]);
      }
      const used = hands.flat();
      const rest = makeDeck().filter(c => !used.includes(c.id));
      const deck = [...used.map(id => makeDeck().find(c => c.id === id)!), ...rest];
      return dealTeamHand(createTeamGameState(mode, 1), deck);
    };
    const bSeats = Array.from({ length: n }, (_, i) => i + 1).filter(seat => seat % 2 === 0);
    // Mesma distribuição de mãos sem flor nos assentos de A; só a flor de B muda de assento.
    const x = deal(2); const y = deal(bSeats[bSeats.length - 1]);
    for (const seat of [1, 3, 5].filter(seat => seat <= n)) expect(x.hands[`p${seat}` as TeamPlayer]).toEqual(y.hands[`p${seat}` as TeamPlayer]);
    expect(x.hasFlor.p2).toBe(true); expect(y.hasFlor.p2).toBe(false);
    const fx = callTeamFlor({ ...x, turn: "p1" }, "p1", "flor");
    const fy = callTeamFlor({ ...y, turn: "p1" }, "p1", "flor");
    for (const seat of [1, 3, 5].filter(seat => seat <= n)) {
      const role = `p${seat}` as TeamPlayer;
      const vx = { ...getTeamPlayerView(fx, role), turnStartedAt: 0 };
      const vy = { ...getTeamPlayerView(fy, role), turnStartedAt: 0 };
      expect(vx).toEqual(vy);
      expect(vx.turn).toBe("p2");
    }
    expect(teamFlorResponders(fx)).toEqual(teamFlorResponders(fy));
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

describe("falta envido: vale o que falta ao placar mais alto (Will, 13/12)", () => {
  it.each([
    [8, 7, 15, 7], [7, 8, 15, 7], [10, 5, 15, 5], [5, 10, 15, 5], [0, 0, 15, 15], [14, 14, 15, 1], [3, 10, 12, 2],
  ])("placar %i a %i até %i vale %i", (a, b, target, value) => {
    expect(faltaEnvidoValue(a, b, target)).toBe(value);
  });

  it("1x1: com quem lidera ou quem está atrás ganhando, o valor é o mesmo (meta do jogo - maior placar)", () => {
    for (const winner of ["p1", "p2"] as Player[]) {
      let s = { ...hand1v1([8, 7]), envidoPoints: { p1: winner === "p1" ? 31 : 20, p2: winner === "p2" ? 31 : 20 } };
      const falta = s.target - 8;
      s = callEnvido(s, s.turn, "falta_envido");
      expect(s.envidoBet).toBe(falta);
      const r = acceptEnvido(s, s.turn);
      expect(r.points).toBe(falta);
      expect(r.state.score[winner]).toBe(s.score[winner] + falta);
    }
  });

  it("1x1: quem está atrás ganha e leva o que falta ao líder, sem fechar a partida por conta própria", () => {
    let s = { ...hand1v1([10, 5]), envidoPoints: { p1: 20, p2: 31 } };
    const falta = s.target - 10;
    s = callEnvido(s, s.turn, "falta_envido");
    const r = acceptEnvido(s, s.turn);
    expect(r.points).toBe(falta);
    expect(r.state.score).toEqual({ p1: 10, p2: 5 + falta });
    expect(r.state.phase).not.toBe("game_over");
  });

  it("1x1: quem lidera ganha a falta e fecha a partida", () => {
    let s = { ...hand1v1([10, 5]), envidoPoints: { p1: 31, p2: 20 } };
    s = callEnvido(s, s.turn, "falta_envido");
    const r = acceptEnvido(s, s.turn);
    expect(r.state.score.p1).toBe(s.target);
    expect(r.state.phase).toBe("game_over");
  });

  it("falta recusada continua valendo o que estava aceito antes (1 ponto direta)", () => {
    const s = callEnvido(hand1v1([10, 5]), "p1", "falta_envido");
    expect(refuseEnvido(s, s.turn).points).toBe(1);
  });

  it("equipes: 5 a 10, vale a meta menos 10 para quem ganhar, nos dois modos", () => {
    for (const [mode, winner] of [["2v2", "A"], ["2v2", "B"], ["3v3", "A"], ["3v3", "B"]] as Array<[TeamMode, Team]>) {
      let s = dealTeamHand(createTeamGameState(mode, 1));
      for (const p of s.playerOrder) s.hasFlor[p] = false;
      s = { ...s, score: { A: 5, B: 10 } };
      for (const p of s.playerOrder) s.envidoPoints[p] = s.teams[p] === winner ? 31 : 20;
      const falta = s.target - 10;
      s = callTeamEnvido(s, s.turn, "falta_envido");
      expect(s.envidoBet).toBe(falta);
      const r = acceptTeamEnvido(s, s.turn);
      expect(r.points).toBe(falta);
      expect(r.state.score[winner]).toBe(s.score[winner] + falta);
    }
  });
});

// P3-055-05 (GPT, rodada 2 do #55): depois do Envido resolvido, a vista mostra o valor que o aceite concedeu, não um
// recálculo com o placar novo. Antes: 8x7 até 12, Falta 4, quem estava atrás ganha (8x11) e a vista dizia 1.
describe("P3-055-05: depois da Falta aceita, a vista mostra o valor concedido", () => {
  it("1x1: quem está atrás ganha; a vista dos dois mostra o valor aceito, não a meta menos o placar novo", () => {
    let s = { ...hand1v1([8, 7]), envidoPoints: { p1: 20, p2: 31 } };
    const falta = s.target - 8;
    s = callEnvido(s, s.turn, "falta_envido");
    const r = acceptEnvido(s, s.turn);
    expect(r.state.score).toEqual({ p1: 8, p2: 7 + falta });
    expect(r.state.phase).toBe("playing");
    expect(r.state.envidoBet).toBe(falta);
    expect([getPlayerView(r.state, "p1").envidoBet, getPlayerView(r.state, "p2").envidoBet]).toEqual([falta, falta]);
  });

  it("1x1: Falta pendente gravada pela versão anterior (com a meta inteira); depois do aceite a vista mostra o concedido", () => {
    let s = { ...hand1v1([8, 7]), envidoPoints: { p1: 20, p2: 31 } };
    const falta = s.target - 8;
    s = { ...callEnvido(s, s.turn, "falta_envido"), envidoBet: s.target };
    expect(getPlayerView(s, "p1").envidoBet).toBe(falta); // pendente: do placar atual (P2-055-01)
    const r = acceptEnvido(s, s.turn);
    expect(r.points).toBe(falta);
    expect([r.state.envidoBet, getPlayerView(r.state, "p1").envidoBet, getPlayerView(r.state, "p2").envidoBet]).toEqual([falta, falta, falta]);
  });

  it("1x1: um Envido comum aceito continua com o valor de sempre na vista", () => {
    let s = { ...hand1v1([8, 7]), envidoPoints: { p1: 20, p2: 31 } };
    s = callEnvido(s, s.turn, "real_envido");
    const r = acceptEnvido(s, s.turn);
    expect([r.state.envidoBet, getPlayerView(r.state, "p1").envidoBet]).toEqual([3, 3]);
  });

  it("equipes: 5 a 10, a equipe de trás ganha; a vista de todos mostra o valor aceito, nos dois modos", () => {
    for (const mode of ["2v2", "3v3"] as TeamMode[]) {
      let s = dealTeamHand(createTeamGameState(mode, 1));
      for (const p of s.playerOrder) s.hasFlor[p] = false;
      s = { ...s, score: { A: 5, B: 10 } };
      for (const p of s.playerOrder) s.envidoPoints[p] = s.teams[p] === "A" ? 31 : 20;
      const falta = s.target - 10;
      s = callTeamEnvido(s, s.turn, "falta_envido");
      const r = acceptTeamEnvido(s, s.turn);
      expect(r.state.score).toEqual({ A: 5 + falta, B: 10 });
      expect(r.state.phase).toBe("playing");
      expect(r.state.envidoBet).toBe(falta);
      expect(s.playerOrder.map(p => getTeamPlayerView(r.state, p).envidoBet)).toEqual(s.playerOrder.map(() => falta));
    }
  });
});
