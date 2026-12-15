import { describe, expect, it } from "vitest";
import {
  acceptEnvido, acceptFlor, callEnvido, callFlor, createGameState, dealHand, envidoProofCards, getPlayerView, makeDeck,
  refuseEnvido, refuseFlor, type Card, type GameState, type Player,
} from "./gameEngine";
import {
  acceptTeamEnvido, acceptTeamFlor, callTeamEnvido, callTeamFlor, createTeamGameState, dealTeamHand, getTeamPlayerView,
  refuseTeamEnvido, type TeamGameState, type TeamMode, type TeamPlayer,
} from "./teamGameEngine";

// Regra da casa (W9, 06/12): pontos de envido e de flor, cartas não jogadas e o que é privado da mão só
// aparecem quando a mão acaba com vencedor. A visão de cada jogador (getPlayerView / getTeamPlayerView) é
// o que o servidor manda no estado, na sincronização e na reconexão; por isso é ela que se confere aqui,
// antes, durante e depois da aposta. No fim da mão: envido aceito, só quem ganhou mostra as cartas que dão os
// pontos; flor aceita (ou que vale 3 direto), quem tem flor mostra as 3; recusado, ninguém mostra. Quem recebe
// o envido com flor canta a flor (o envido cai), sem o Envido sumir por causa da flor do adversário.

const ids = (cards: Card[]) => cards.map(card => card.id).sort();
const stable = <T extends { turnStartedAt?: number }>(view: T) => ({ ...view, turnStartedAt: 0 });
const ended = <S extends { phase: string }>(s: S) => [{ ...s, phase: "between_hands" }, { ...s, phase: "game_over" }] as S[];

// Mão conhecida: p1 com 7 e 6 de Copas (33), p2 com 5 e 4 de Ouros (29). Com flor, três do mesmo naipe.
function deal1v1(p1: string[], p2: string[]): GameState {
  const base = makeDeck();
  const used = [...p1, ...p2];
  const deck = [...used.map(id => base.find(c => c.id === id)!), ...base.filter(c => !used.includes(c.id))];
  return { ...dealHand(createGameState(1), deck), turn: "p1", handMano: "p1", score: { p1: 0, p2: 0 } };
}
const PLAIN_P1 = ["7-Copas", "6-Copas", "1-Bastos"];
const PLAIN_P2 = ["5-Ouros", "4-Ouros", "12-Espadas"];
const FLOR_P1 = ["7-Copas", "6-Copas", "1-Copas"];
const FLOR_P2 = ["5-Ouros", "4-Ouros", "12-Ouros"];

describe("privacidade 1x1", () => {
  for (const viewer of ["p1", "p2"] as Player[]) {
    it(`${viewer}: envido aceito — nada antes, durante nem depois do Quero; no fim, só as cartas de quem ganhou`, () => {
      const start = deal1v1(PLAIN_P1, PLAIN_P2);
      expect(start.envidoPoints).toEqual({ p1: 33, p2: 29 });
      const pending = callEnvido(start, "p1", "envido");
      const resolved = acceptEnvido(pending, "p2").state;
      expect(resolved.phase).toBe("playing");
      // Reconexão no meio da mão recebe a mesma visão: sem pontos, sem cartas alheias.
      for (const st of [start, pending, resolved]) {
        const view = getPlayerView(st, viewer);
        expect(view.envidoPoints).toEqual({ p1: 0, p2: 0 });
        expect(view.showdown).toEqual([]);
        expect(JSON.stringify(view)).not.toContain(JSON.stringify(st.hands[viewer === "p1" ? "p2" : "p1"]));
      }
      for (const end of ended(resolved)) {
        const view = getPlayerView(end, viewer);
        expect(view.envidoPoints).toEqual({ p1: 33, p2: 0 });
        expect(view.showdown).toHaveLength(1);
        expect(view.showdown![0]).toMatchObject({ player: "p1", kind: "envido", points: 33 });
        expect(ids(view.showdown![0].cards)).toEqual(["6-Copas", "7-Copas"]);
      }
    });

    it(`${viewer}: envido recusado — ninguém mostra nada, nem no fim`, () => {
      const resolved = refuseEnvido(callEnvido(deal1v1(PLAIN_P1, PLAIN_P2), "p1", "envido"), "p2").state;
      for (const st of [resolved, ...ended(resolved)]) {
        expect(getPlayerView(st, viewer).envidoPoints).toEqual({ p1: 0, p2: 0 });
        expect(getPlayerView(st, viewer).showdown).toEqual([]);
      }
    });

    it(`${viewer}: flor dos dois lados aceita — os dois mostram as 3 cartas, só no fim`, () => {
      const pending = callFlor(deal1v1(FLOR_P1, FLOR_P2), "p1", "flor");
      expect(pending.phase).toBe("flor_neg");
      const resolved = acceptFlor(pending, "p2").state;
      expect(getPlayerView(resolved, viewer).showdown).toEqual([]);
      for (const end of ended(resolved)) {
        const view = getPlayerView(end, viewer);
        expect(view.showdown!.map(e => [e.player, e.kind, ids(e.cards)])).toEqual([
          ["p1", "flor", ["1-Copas", "6-Copas", "7-Copas"]],
          ["p2", "flor", ["12-Ouros", "4-Ouros", "5-Ouros"]],
        ]);
      }
    });

    it(`${viewer}: flor que vale 3 direto — quem tem flor mostra as 3 cartas, só no fim`, () => {
      const direct = callFlor(deal1v1(FLOR_P1, PLAIN_P2), "p1", "flor");
      expect(direct.phase).toBe("playing");
      expect(getPlayerView(direct, viewer).showdown).toEqual([]);
      for (const end of ended(direct)) {
        expect(getPlayerView(end, viewer).showdown!.map(e => [e.player, ids(e.cards)])).toEqual([["p1", ["1-Copas", "6-Copas", "7-Copas"]]]);
      }
    });

    it(`${viewer}: contra-flor recusada — ninguém mostra nada`, () => {
      const contra = callFlor(callFlor(deal1v1(FLOR_P1, FLOR_P2), "p1", "flor"), "p2", "contra_flor");
      const resolved = refuseFlor(contra, "p1").state;
      for (const end of ended(resolved)) expect(getPlayerView(end, viewer).showdown).toEqual([]);
    });
  }

  it("Falta Envido que fecha a partida: as cartas de quem ganhou aparecem já no fim da partida", () => {
    const start = { ...deal1v1(PLAIN_P1, PLAIN_P2), score: { p1: 10, p2: 10 } };
    const result = acceptEnvido(callEnvido(start, "p1", "falta_envido"), "p2");
    expect(result.state.phase).toBe("game_over");
    expect(getPlayerView(result.state, "p2").showdown![0]).toMatchObject({ player: "p1", points: 33 });
  });

  it("a flor do adversário não muda nada do que se vê antes do canto", () => {
    expect(stable(getPlayerView(deal1v1(PLAIN_P1, FLOR_P2), "p1"))).toEqual(
      stable(getPlayerView(deal1v1(PLAIN_P1, PLAIN_P2.map((id, i) => (i === 2 ? "12-Ouros" : id)).map(id => id === "12-Ouros" ? "12-Espadas" : id)), "p1")),
    );
  });

  it("o envido contra quem tem flor fica pendente; só quando ele clica na flor ela vale 3 na hora", () => {
    for (const action of ["envido", "real_envido", "falta_envido"]) {
      const pending = callEnvido(deal1v1(PLAIN_P1, FLOR_P2), "p1", action);
      expect(pending).toMatchObject({ phase: "envido_neg", florChain: [], score: { p1: 0, p2: 0 } });
      // Quem pediu não fica sabendo da flor: a visão dele é a de um envido comum.
      expect(getPlayerView(pending, "p1").hasFlor.p2).toBe(false);
      const s = callFlor(pending, "p2", "flor");
      expect(s).toMatchObject({ phase: "playing", florCaller: "p2", florChain: ["flor"], envidoChain: [], envidoResolved: true, score: { p1: 0, p2: 3 } });
      expect(getPlayerView(s, "p1").envidoPoints).toEqual({ p1: 0, p2: 0 });
      expect(getPlayerView(s, "p1").showdown).toEqual([]);
      expect(getPlayerView({ ...s, phase: "between_hands" }, "p1").showdown!.map(e => e.player)).toEqual(["p2"]);
    }
  });

  it("quem tem flor canta a flor, não o envido; sem flor, o envido segue normal", () => {
    expect(() => callEnvido(deal1v1(FLOR_P1, PLAIN_P2), "p1", "envido")).toThrow();
    expect(callEnvido(deal1v1(PLAIN_P1, PLAIN_P2), "p1", "envido")).toMatchObject({ phase: "envido_neg", envidoCaller: "p1", turn: "p2" });
  });

  it("as cartas que provam os pontos", () => {
    const deck = makeDeck();
    const cards = (...list: string[]) => list.map(id => deck.find(c => c.id === id)!);
    expect(ids(envidoProofCards(cards("7-Copas", "6-Copas", "1-Bastos")))).toEqual(["6-Copas", "7-Copas"]);
    expect(ids(envidoProofCards(cards("7-Copas", "12-Espadas", "1-Bastos")))).toEqual(["7-Copas"]);
    expect(ids(envidoProofCards(cards("7-Copas", "6-Copas", "1-Copas")))).toEqual(["1-Copas", "6-Copas", "7-Copas"]);
  });
});

describe.each(["2v2", "3v3"] as TeamMode[])("privacidade %s", mode => {
  const table = (florSeats: TeamPlayer[] = []): TeamGameState => {
    const s = dealTeamHand(createTeamGameState(mode, 1), makeDeck());
    for (const p of s.playerOrder) {
      s.hasFlor[p] = florSeats.includes(p);
      s.envidoPoints[p] = 20 + s.playerOrder.indexOf(p);
    }
    return { ...s, phase: "playing", turn: "p1", handMano: "p1", score: { A: 0, B: 0 } };
  };

  it("envido: pontos de todos os outros (adversários e parceiros, W9 06/12) escondidos antes, durante e depois; no fim, só quem ganhou mostra", () => {
    const start = table();
    const pending = callTeamEnvido(start, "p1", "envido");
    const accepted = acceptTeamEnvido(pending, pending.turn).state;
    const refused = refuseTeamEnvido(pending, pending.turn).state;
    for (const st of [start, pending, accepted, refused]) {
      for (const viewer of st.playerOrder) {
        const view = getTeamPlayerView(st, viewer);
        expect(view.showdown).toEqual([]);
        for (const p of st.playerOrder) expect(view.envidoPoints[p]).toBe(p === viewer ? st.envidoPoints[p] : 0);
      }
    }
    // O maior envido da mesa é o do último jogador (pontos crescentes na ordem).
    const best = start.playerOrder[start.playerOrder.length - 1];
    for (const end of ended(accepted)) {
      for (const viewer of end.playerOrder) {
        const view = getTeamPlayerView(end, viewer);
        expect(view.showdown!.map(e => [e.player, e.kind, e.points])).toEqual([[best, "envido", end.envidoPoints[best]]]);
        for (const p of end.playerOrder) {
          expect(view.envidoPoints[p]).toBe(p === best || p === viewer ? end.envidoPoints[p] : 0);
        }
      }
    }
    for (const end of ended(refused)) for (const viewer of end.playerOrder) expect(getTeamPlayerView(end, viewer).showdown).toEqual([]);
  });

  it("flor dos dois lados aceita: de cada equipe, quem tem a flor que vale mostra as 3 cartas, só no fim", () => {
    const s = table(["p1", "p2"]);
    const resolved = acceptTeamFlor(callTeamFlor(s, "p1", "flor"), "p2").state;
    for (const viewer of s.playerOrder) expect(getTeamPlayerView(resolved, viewer).showdown).toEqual([]);
    for (const end of ended(resolved)) expect(getTeamPlayerView(end, "p3").showdown!.map(e => e.player).sort()).toEqual(["p1", "p2"]);
  });

  it("a flor de um adversário não muda o que a outra equipe vê antes do canto", () => {
    const plain = table();
    const withFlor = table(["p2"]);
    for (const viewer of plain.playerOrder.filter(p => plain.teams[p] === "A")) {
      expect(stable(getTeamPlayerView(withFlor, viewer))).toEqual(stable(getTeamPlayerView(plain, viewer)));
    }
  });

  it("o envido contra uma equipe com flor fica pendente; a flor só sai no clique de quem a tem e vale 3 na hora", () => {
    const base = table();
    const last = base.playerOrder.filter(p => base.teams[p] === "B").at(-1)!;
    const pending = callTeamEnvido(table([last]), "p1", "envido");
    expect(pending).toMatchObject({ phase: "envido_neg", florChain: [], score: { A: 0, B: 0 } });
    const s = callTeamFlor(pending, last, "flor");
    expect(s).toMatchObject({ phase: "playing", florCaller: last, florChain: ["flor"], envidoChain: [], score: { A: 0, B: 3 } });
    expect(getTeamPlayerView({ ...s, phase: "between_hands" }, "p1").showdown!.map(e => e.player)).toEqual([last]);
  });

  it("quem tem flor canta a flor, não o envido; a flor do parceiro ou do adversário nunca sai sozinha no envido", () => {
    expect(() => callTeamEnvido(table(["p1"]), "p1", "envido")).toThrow();
    // Flor só do parceiro de quem pede: o envido segue normal (a flor dele só sai se ele a clicar na vez dele).
    const s = callTeamEnvido(table(["p3"]), "p1", "envido");
    expect(s).toMatchObject({ phase: "envido_neg", florChain: [], envidoChain: ["envido"], score: { A: 0, B: 0 } });
    // Parceiro e adversário com flor: o envido fica pendente; o adversário com flor responde com a flor, clicando,
    // e a flor do parceiro (p3) abre a negociação.
    const both = callTeamEnvido(table(["p2", "p3"]), "p1", "envido");
    expect(both).toMatchObject({ phase: "envido_neg", florChain: [], envidoChain: ["envido"] });
    expect(callTeamFlor(both, "p2", "flor")).toMatchObject({ phase: "flor_neg", florCaller: "p2", florChain: ["flor"], envidoChain: [] });
  });

  it("parceiros não veem a flor nem os pontos um do outro durante a mão", () => {
    const s = table(["p3"]);
    const view = getTeamPlayerView(s, "p1");
    expect(view.hasFlor.p3).toBe(false);
    expect(view.envidoPoints.p3).toBe(0);
    expect(getTeamPlayerView(s, "p3").hasFlor.p3).toBe(true);
    expect(stable(getTeamPlayerView(s, "p1"))).toEqual(stable(getTeamPlayerView(table(), "p1")));
  });
});

// P3-028-R5-02: mãos reais (baralho fixo), várias flores na mesma equipe: naipes, valores, quantidade e quem mostra.
describe.each(["2v2", "3v3"] as TeamMode[])("cartas mostradas com mãos reais, %s", mode => {
  const SEATS: Record<TeamMode, string[][]> = {
    // A: p1 flor de Espadas (26), p3 flor de Copas (38), p5 sem flor. B: p2 flor de Ouros (20), p4 e p6 sem flor.
    "2v2": [["1-Espadas", "2-Espadas", "3-Espadas"], ["10-Ouros", "11-Ouros", "12-Ouros"], ["5-Copas", "6-Copas", "7-Copas"], ["4-Bastos", "5-Bastos", "1-Ouros"]],
    "3v3": [["1-Espadas", "2-Espadas", "3-Espadas"], ["10-Ouros", "11-Ouros", "12-Ouros"], ["5-Copas", "6-Copas", "7-Copas"], ["4-Bastos", "5-Bastos", "1-Ouros"],
      ["6-Bastos", "7-Espadas", "2-Ouros"], ["3-Bastos", "4-Copas", "10-Espadas"]],
  };
  const dealTeam = (hands: string[][]) => {
    const base = makeDeck();
    const used = hands.flat();
    const deck = [...used.map(id => base.find(c => c.id === id)!), ...base.filter(c => !used.includes(c.id))];
    return { ...dealTeamHand(createTeamGameState(mode, 1), deck), turn: "p1" as TeamPlayer, handMano: "p1" as TeamPlayer };
  };
  const shownOf = (s: TeamGameState, viewer: TeamPlayer) =>
    getTeamPlayerView({ ...s, phase: "between_hands" }, viewer).showdown!.map(e => [e.player, e.kind, e.points, ids(e.cards)]);

  it("flor dos dois lados aceita: todos os que têm flor mostram as 3 cartas, com os pontos certos; o vencedor segue a melhor flor", () => {
    const s = dealTeam(SEATS[mode]);
    expect(s.hasFlor).toMatchObject({ p1: true, p2: true, p3: true, p4: false });
    expect(s.envidoPoints).toMatchObject({ p1: 26, p2: 20, p3: 38 });
    const result = acceptTeamFlor(callTeamFlor(s, "p1", "flor"), "p2");
    expect(result).toMatchObject({ florWinner: "A", points: 3 });
    const expected = [
      ["p1", "flor", 26, ["1-Espadas", "2-Espadas", "3-Espadas"]],
      ["p2", "flor", 20, ["10-Ouros", "11-Ouros", "12-Ouros"]],
      ["p3", "flor", 38, ["5-Copas", "6-Copas", "7-Copas"]],
    ];
    for (const viewer of s.playerOrder) expect(shownOf(result.state, viewer)).toEqual(expected);
    // Durante a mão, nada.
    for (const viewer of s.playerOrder) expect(getTeamPlayerView(result.state, viewer).showdown).toEqual([]);
  });

  it("flor direta com duas flores na mesma equipe: as duas mostram; ninguém de fora", () => {
    const hands = SEATS[mode].map(hand => [...hand]);
    hands[1] = ["10-Ouros", "11-Bastos", "12-Espadas"]; // B sem flor
    const s = dealTeam(hands);
    const direct = callTeamFlor(s, "p1", "flor");
    expect(direct).toMatchObject({ phase: "playing", score: { A: 3, B: 0 } });
    expect(shownOf(direct, "p2")).toEqual([
      ["p1", "flor", 26, ["1-Espadas", "2-Espadas", "3-Espadas"]],
      ["p3", "flor", 38, ["5-Copas", "6-Copas", "7-Copas"]],
    ]);
  });

  it("envido com mãos reais: só o jogador que ganhou mostra as 2 cartas do mesmo naipe, com os pontos", () => {
    // Ninguém com flor: p1 com 7 e 6 de Copas (33) é o maior envido da mesa.
    const hands = SEATS[mode].map((hand, i) => (i === 0 ? ["7-Copas", "6-Copas", "1-Bastos"] : i === 2 ? ["5-Ouros", "4-Ouros", "12-Espadas"] : i === 1 ? ["10-Ouros", "11-Bastos", "12-Copas"] : hand));
    const s = dealTeam(hands);
    expect(Object.values(s.hasFlor).some(Boolean)).toBe(false);
    const pending = callTeamEnvido(s, "p1", "envido");
    const result = acceptTeamEnvido(pending, pending.turn);
    expect(result.envidoWinner).toBe("A");
    for (const viewer of s.playerOrder) expect(shownOf(result.state, viewer)).toEqual([["p1", "envido", 33, ["6-Copas", "7-Copas"]]]);
  });
});
