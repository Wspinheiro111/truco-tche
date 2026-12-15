import { describe, expect, it } from "vitest";
import {
  acceptEnvido, callEnvido, callFlor, canSingBeforeOwnCard, createGameState, dealHand, foldPoints, playCard,
  refuseEnvido, type GameState, type Player,
} from "./gameEngine";
import {
  acceptTeamEnvido, callTeamEnvido, callTeamFlor, canTeamFlorAnswer, canTeamPlayerSing, createTeamGameState, dealTeamHand, playTeamCard,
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

  // A Flor nunca sai sozinha (Will, 15/12): quem recebe o Envido e tem flor responde CLICANDO nela, mesmo que já tenha
  // jogado a carta. A flor encobre o Envido; os pontos de flor nunca decidem um Envido.
  it("o mão tem flor e já jogou; o Envido do pé fica pendente e a flor só sai quando o mão a canta, e vale 3", () => {
    const { state, mano, pe } = afterManoCard();
    const manoFlor: GameState = { ...state, hasFlor: { ...state.hasFlor, [mano]: true } };
    const before = manoFlor.score[mano];
    const called = callEnvido(manoFlor, pe, "envido");
    expect(called.phase).toBe("envido_neg");        // nada saiu sozinho
    expect(called.florChain).toEqual([]);
    expect(called.score[mano]).toBe(before);
    expect(called.turn).toBe(mano);
    expect(() => acceptEnvido(called, mano)).toThrow("Flor has priority");
    const sung = callFlor(called, mano, "flor");     // o clique do mão
    expect(sung.phase).toBe("playing");
    expect(sung.envidoResolved).toBe(true);
    expect(sung.envidoChain).toEqual([]);
    expect(sung.score[mano]).toBe(before + 3);
    expect(sung.turn).toBe(pe);
  });

  it("flor dos dois: a flor obrigatória do mão abre a negociação com o pé (Contra-Flor), e a vez volta para o pé", () => {
    const { state, mano, pe } = afterManoCard();
    const bothFlor: GameState = { ...state, hasFlor: { p1: true, p2: true } };
    // O pé tem flor: não pede Envido, canta a Flor (vale antes da própria carta).
    expect(() => callEnvido(bothFlor, pe, "envido")).toThrow("Flor has priority");
    const sung = callFlor(bothFlor, pe, "flor");
    expect(sung.phase).toBe("flor_neg");
    expect(sung.turn).toBe(mano);
    // O mão (já jogou) responde com a Contra-Flor: a resposta segue aberta.
    const counter = callFlor(sung, mano, "contra_flor");
    expect(counter.florChain).toEqual(["flor", "contra_flor"]);
  });

  it("quem já jogou não abre a Flor por conta própria", () => {
    const { state, mano } = afterManoCard();
    const manoFlor: GameState = { ...state, hasFlor: { ...state.hasFlor, [mano]: true }, turn: mano };
    expect(() => callFlor(manoFlor, mano, "flor")).toThrow("after the first card");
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

  it("equipes: quem já jogou e tem flor responde ao Envido clicando nela; a vez volta para quem pediu", () => {
    const s0 = start("2v2");
    const first = s0.turn;
    const s1 = playTeamCard(s0, first, s0.hands[first][0].id).state;
    const second = s1.turn;
    const firstHasFlor: TeamGameState = { ...s1, hasFlor: { ...s1.hasFlor, [first]: true } };
    const team = firstHasFlor.teams[first];
    const before = firstHasFlor.score[team];
    const pending = callTeamEnvido(firstHasFlor, second, "envido");
    expect(pending.phase).toBe("envido_neg");        // nada saiu sozinho
    expect(pending.florChain).toEqual([]);
    expect(canTeamFlorAnswer(pending, first)).toBe(true);
    const called = callTeamFlor(pending, first, "flor");   // o clique de quem tem flor
    expect(called.envidoResolved).toBe(true);
    expect(called.envidoChain).toEqual([]);
    expect(called.score[team]).toBe(before + 3);
    expect(called.phase).toBe("playing");
    expect(called.turn).toBe(second);
  });

  it("flor nas equipes: ao Envido responde quem tem flor, tendo jogado ou não", () => {
    const s0 = start("2v2");
    const first = s0.turn;
    const s1 = playTeamCard(s0, first, s0.hands[first][0].id).state;
    const second = s1.turn;
    const third = playTeamCard(s1, second, s1.hands[second][0].id).state.turn;
    // O segundo pede Envido; o primeiro (adversário, já jogou) e o terceiro (parceiro do primeiro) respondem com a
    // flor, clicando, se a têm: ao Envido a flor vale mesmo depois da própria primeira carta.
    const called = callTeamEnvido(s1, second, "envido");
    expect(called.phase).toBe("envido_neg");
    expect(canTeamFlorAnswer({ ...called, hasFlor: { ...called.hasFlor, [first]: true } }, first)).toBe(true);
    expect(canTeamFlorAnswer({ ...called, hasFlor: { ...called.hasFlor, [third]: true } }, third)).toBe(true);
  });

  it("correr nas equipes não muda: alguém jogou sem Envido, vale 1", () => {
    const s0 = start("2v2");
    const s1 = playTeamCard(s0, s0.turn, s0.hands[s0.turn][0].id).state;
    expect(teamFoldPoints(s1)).toBe(1);
  });
});
