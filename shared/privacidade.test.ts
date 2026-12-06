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

  it("flor obrigatória: o envido contra quem tem flor vira a flor dele, que vale 3 na hora", () => {
    for (const action of ["envido", "real_envido", "falta_envido"]) {
      const s = callEnvido(deal1v1(PLAIN_P1, FLOR_P2), "p1", action);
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

  it("envido: pontos dos adversários escondidos antes, durante e depois; no fim, só quem ganhou mostra", () => {
    const start = table();
    const pending = callTeamEnvido(start, "p1", "envido");
    const accepted = acceptTeamEnvido(pending, pending.turn).state;
    const refused = refuseTeamEnvido(pending, pending.turn).state;
    for (const st of [start, pending, accepted, refused]) {
      for (const viewer of st.playerOrder) {
        const view = getTeamPlayerView(st, viewer);
        expect(view.showdown).toEqual([]);
        for (const p of st.playerOrder) expect(view.envidoPoints[p]).toBe(st.teams[p] === st.teams[viewer] ? st.envidoPoints[p] : 0);
      }
    }
    // O maior envido da mesa é o do último jogador (pontos crescentes na ordem).
    const best = start.playerOrder[start.playerOrder.length - 1];
    for (const end of ended(accepted)) {
      for (const viewer of end.playerOrder) {
        const view = getTeamPlayerView(end, viewer);
        expect(view.showdown!.map(e => [e.player, e.kind, e.points])).toEqual([[best, "envido", end.envidoPoints[best]]]);
        for (const p of end.playerOrder) {
          expect(view.envidoPoints[p]).toBe(p === best || end.teams[p] === end.teams[viewer] ? end.envidoPoints[p] : 0);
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

  it("flor obrigatória: o envido contra uma equipe com flor vira a flor do primeiro adversário que a tem, que vale 3 na hora", () => {
    const base = table();
    const last = base.playerOrder.filter(p => base.teams[p] === "B").at(-1)!;
    const s = callTeamEnvido(table([last]), "p1", "envido");
    expect(s).toMatchObject({ phase: "playing", florCaller: last, florChain: ["flor"], envidoChain: [], score: { A: 0, B: 3 } });
    expect(getTeamPlayerView({ ...s, phase: "between_hands" }, "p1").showdown!.map(e => e.player)).toEqual([last]);
  });

  it("equipe com flor canta a flor, não o envido", () => {
    expect(() => callTeamEnvido(table(["p1"]), "p1", "envido")).toThrow();
    expect(() => callTeamEnvido(table(["p3"]), "p1", "envido")).toThrow();
  });
});
