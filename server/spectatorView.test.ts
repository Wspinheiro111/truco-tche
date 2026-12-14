// Modo espectador: quem assiste vê nomes, placar e as cartas já jogadas na mesa, nunca as mãos.
import { describe, expect, it } from "vitest";
import { createGameState, dealHand } from "../shared/gameEngine";
import { spectateAvailability, spectatorView } from "./socketServer";

describe("spectatorView", () => {
  it("não leva as mãos nem os pontos de envido/flor, só o que está na mesa", () => {
    const state = dealHand(createGameState(7));
    const room = {
      code: "ABC123",
      state,
      nameMap: { p1: "Will", p2: "Gaudério" },
      spectators: new Set(["a", "b"]),
    } as never;
    const view = spectatorView(room) as Record<string, unknown>;
    expect(view.names).toEqual({ p1: "Will", p2: "Gaudério" });
    expect(view.spectators).toBe(2);
    expect(view.roomCode).toBe("ABC123");
    const text = JSON.stringify(view);
    for (const hand of [state.hands.p1, state.hands.p2]) {
      for (const card of hand) {
        // Uma carta da mão só poderia aparecer se a mão fosse enviada; a mesa começa vazia.
        expect(text).not.toContain(JSON.stringify(card));
      }
    }
    expect(Object.keys(view)).not.toContain("hands");
    expect(Object.keys(view)).not.toContain("envidoPoints");
    expect(Object.keys(view)).not.toContain("hasFlor");
    expect(state.hands.p1.length).toBe(3);
    expect(view.table).toEqual([]);
  });
});

describe("spectateAvailability (P2-063-R3-02)", () => {
  const state = dealHand(createGameState(7));
  it("sem partida ainda: not_started", () => {
    expect(spectateAvailability({ state: null } as never)).toBe("not_started");
  });
  it("fim sendo gravado (gameEnded já marcado, sem fim anunciado) segue ao vivo", () => {
    expect(spectateAvailability({ state, gameEnded: true } as never)).toBe("live");
  });
  it("só o fim anunciado ao espectador conta como encerrada", () => {
    const finish = { roomCode: "ABC123", winner: "p1", left: false, isWalkover: false };
    expect(spectateAvailability({ state, gameEnded: true, spectatorFinish: finish } as never)).toBe("ended");
  });
});
