import { describe, expect, it } from "vitest";
import {
  acceptEnvido, callEnvido, callFlor, canSingBeforeOwnCard, createGameState, dealHand, foldPoints, playCard,
  refuseEnvido, type GameState, type Player,
} from "./gameEngine";
import {
  acceptTeamEnvido, callTeamEnvido, canTeamFlorAnswer, canTeamPlayerSing, createTeamGameState, dealTeamHand, playTeamCard,
  refuseTeamEnvido, teamFoldPoints, type TeamGameState,
} from "./teamGameEngine";

// Pedido de 2026-12-14 ("funcionava até ontem", "Sim, em todos os modos"): quando o jogador A (mão) joga a primeira
// carta, o jogador B (pé) ainda pode pedir Envido antes da própria carta. Depois de resolvido, a vez volta para o pé,
// que ainda precisa jogar. O valor de correr não muda (regra de 2026-12-13: o mão jogou sem Envido, correr vale 1).

const other = (p: Player): Player => (p === "p1" ? "p2" : "p1");

function afterManoCard(seed = 7): { state: GameState; mano: Player; pe: Player } {
  const dealt: GameState = { ...dealHand(createGameState(seed)), hasFlor: { p1: false, p2: false } };
  const mano = dealt.turn;
  const state = playCard(dealt, mano, dealt.hands[mano][0].id).state;
  return { state, mano, pe: other(mano) };
}

describe("1x1: Envido do pé depois da carta do mão", () => {
  it("o pé pede Envido; o mão não pode mais abrir canto", () => {
    const { state, mano, pe } = afterManoCard();
    expect(state.turn).toBe(pe);
    expect(canSingBeforeOwnCard(state, pe)).toBe(true);
    expect(canSingBeforeOwnCard(state, mano)).toBe(false);
    const called = callEnvido(state, pe, "envido");
    expect(called.phase).toBe("envido_neg");
    expect(called.turn).toBe(mano);
  });

  it("o mão responde (e pode subir) mesmo já tendo jogado", () => {
    const { state, pe } = afterManoCard();
    const called = callEnvido(state, pe, "envido");
    const raised = callEnvido(called, called.turn, "real_envido");
    expect(raised.envidoChain).toEqual(["envido", "real_envido"]);
    expect(raised.turn).toBe(pe);
  });

  it.each(["aceito", "recusado"])("Envido %s: a vez volta para o pé, que joga a carta e fecha a vaza", (how) => {
    const { state, pe } = afterManoCard();
    const called = callEnvido(state, pe, "envido");
    const resolved = how === "aceito" ? acceptEnvido(called, called.turn).state : refuseEnvido(called, called.turn).state;
    expect(resolved.phase).toBe("playing");
    expect(resolved.turn).toBe(pe);
    expect(resolved.envidoResolved).toBe(true);
    const done = playCard(resolved, pe, resolved.hands[pe][0].id);
    expect(done.state.roundWins).toHaveLength(1);
  });

  it("depois da própria carta (ou na 2ª rodada) o Envido fecha", () => {
    const { state, pe } = afterManoCard();
    const both = playCard(state, pe, state.hands[pe][0].id).state;
    expect(both.roundWins).toHaveLength(1);
    expect(() => callEnvido(both, both.turn, "envido")).toThrow("after the first card");
  });

  it("Flor do pé depois da carta do mão: vale 3 direto e a vez volta para o pé", () => {
    const { state, pe } = afterManoCard();
    const withFlor: GameState = { ...state, hasFlor: { ...state.hasFlor, [pe]: true } };
    const before = withFlor.score[pe];
    const sung = callFlor(withFlor, pe, "flor");
    expect(sung.phase).toBe("playing");
    expect(sung.score[pe]).toBe(before + 3);
    expect(sung.turn).toBe(pe);
  });

  it("flor obrigatória: se o mão tem flor mas já jogou, não canta mais; o Envido segue normal", () => {
    const { state, mano, pe } = afterManoCard();
    const manoFlor: GameState = { ...state, hasFlor: { ...state.hasFlor, [mano]: true } };
    const called = callEnvido(manoFlor, pe, "envido");
    expect(called.phase).toBe("envido_neg");
    expect(called.florChain).toEqual([]);
  });

  it("correr não muda: o mão jogou sem Envido, correr vale 1", () => {
    const { state } = afterManoCard();
    expect(foldPoints(state)).toBe(1);
  });
});

describe("equipes: Envido até a própria primeira carta", () => {
  const start = (mode: "2v2" | "3v3"): TeamGameState => {
    const dealt = dealTeamHand(createTeamGameState(mode, 11));
    return { ...dealt, hasFlor: Object.fromEntries(dealt.playerOrder.map(p => [p, false])) as TeamGameState["hasFlor"] };
  };

  it.each(["2v2", "3v3"] as const)("%s: o segundo a jogar pede Envido; resolvido, a vez volta para ele", (mode) => {
    const s0 = start(mode);
    const first = s0.turn;
    const s1 = playTeamCard(s0, first, s0.hands[first][0].id).state;
    const second = s1.turn;
    expect(canTeamPlayerSing(s1, first)).toBe(false);
    expect(canTeamPlayerSing(s1, second)).toBe(true);
    const called = callTeamEnvido(s1, second, "envido");
    expect(called.phase).toBe("envido_neg");
    const responder = called.turn;
    for (const resolve of [acceptTeamEnvido, refuseTeamEnvido]) {
      const resolved = resolve(called, responder).state;
      expect(resolved.phase).toBe("playing");
      expect(resolved.turn).toBe(second);
      const next = playTeamCard(resolved, second, resolved.hands[second][0].id).state;
      expect(next.table).toHaveLength(2);
    }
  });

  it("quem já jogou não abre Envido; na 2ª rodada ninguém abre", () => {
    let s = start("2v2");
    const first = s.turn;
    s = playTeamCard(s, first, s.hands[first][0].id).state;
    expect(() => callTeamEnvido({ ...s, turn: first }, first, "envido")).toThrow("Envido unavailable");
    while (s.roundWins.length === 0) s = playTeamCard(s, s.turn, s.hands[s.turn][0].id).state;
    if (s.phase === "playing") expect(() => callTeamEnvido(s, s.turn, "envido")).toThrow("Envido unavailable");
  });

  it("Flor como resposta ao Envido: só quem ainda não jogou", () => {
    const s0 = start("2v2");
    const first = s0.turn;
    const s1 = playTeamCard(s0, first, s0.hands[first][0].id).state;
    const second = s1.turn;
    const firstHasFlor: TeamGameState = { ...s1, hasFlor: { ...s1.hasFlor, [first]: true } };
    // O primeiro (adversário de quem pede) tem flor mas já jogou: não canta, o Envido segue.
    const called = callTeamEnvido(firstHasFlor, second, "envido");
    expect(called.phase).toBe("envido_neg");
    expect(canTeamFlorAnswer(called, first)).toBe(false);
  });

  it("correr nas equipes não muda: alguém jogou sem Envido, vale 1", () => {
    const s0 = start("2v2");
    const s1 = playTeamCard(s0, s0.turn, s0.hands[s0.turn][0].id).state;
    expect(teamFoldPoints(s1)).toBe(1);
  });
});
