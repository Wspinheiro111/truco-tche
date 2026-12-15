// Flor no online (regra confirmada pelo Will em 2026-12-05) e cartas de quem corre.
//  1. A Flor vale como resposta ao Truco e ao Envido; resolvida a Flor, volta a pergunta do Truco.
//  2. Quem canta Flor contra um adversário SEM Flor leva os pontos sozinho (sem Quero / Não quero).
//  3. Quem corre só mostra cartas se cantou Flor (mostra a Flor) ou ganhou o Envido (só as cartas do
//     Envido); senão as cartas vão viradas ao baralho.
import { describe, expect, it } from "vitest";
import {
  acceptEnvido, acceptFlor, acceptTruco, callEnvido, callFlor, callTruco, createGameState, dealHand,
  envidoCards, fold, foldReveal, getPlayerView, makeDeck, playCard, raiseTruco, refuseEnvido, refuseFlor,
  refuseTruco, type GameState,
} from "./gameEngine";
import {
  acceptTeamEnvido, acceptTeamFlor, acceptTeamTruco, callTeamEnvido, callTeamFlor, callTeamTruco,
  canTeamFlorAnswer, createTeamGameState, dealTeamHand, getTeamPlayerView, refuseTeamFlor, type TeamGameState,
} from "./teamGameEngine";

const FLOR_P1 = ["1-Copas", "2-Copas", "3-Copas"]; // Flor de 26
const SEM_FLOR_P2 = ["4-Ouros", "5-Bastos", "6-Espadas"]; // sem par: só a maior carta, 6
const FLOR_P2 = ["7-Ouros", "6-Ouros", "5-Ouros"]; // Flor de 38
const PAR_P1 = ["7-Espadas", "6-Espadas", "10-Ouros"]; // par de Envido: 33
const SEM_FLOR_P1 = ["4-Ouros", "5-Bastos", "6-Espadas"];

function deckWith(hands: string[][]) {
  const base = makeDeck();
  const used = hands.flat();
  const take = (id: string) => {
    const card = base.find(c => c.id === id);
    if (!card) throw new Error(`carta ${id} não existe`);
    return card;
  };
  return [...hands.flat().map(take), ...base.filter(c => !used.includes(c.id))];
}

/** Mão dada com cartas conhecidas. p1 é o mano e joga primeiro. */
function dealt(p1: string[], p2: string[]): GameState {
  return dealHand(createGameState(1), deckWith([p1, p2]));
}

describe("Flor online 1×1: pontos automáticos contra quem não tem Flor", () => {
  it("quem canta Flor contra adversário sem Flor leva 3 pontos na hora, sem Quero / Não quero", () => {
    const state = dealt(FLOR_P1, SEM_FLOR_P2);
    expect(state.hasFlor).toEqual({ p1: true, p2: false });
    const after = callFlor(state, "p1", "flor");
    expect(after.score).toEqual({ p1: 3, p2: 0 });
    // Nada a responder: a mão segue, o Envido fica encoberto e quem era mano joga.
    expect(after.phase).toBe("playing");
    expect(after.turn).toBe("p1");
    expect(after.envidoResolved).toBe(true);
    expect(after.florSungBy).toEqual(["p1"]);
    expect(() => callEnvido(after, "p1", "envido")).toThrow();
  });

  it("a Flor automática pode fechar a partida", () => {
    const state = { ...dealt(FLOR_P1, SEM_FLOR_P2), score: { p1: 16, p2: 0 } };
    const after = callFlor(state, "p1", "flor");
    expect(after.phase).toBe("game_over");
    expect(after.winner).toBe("p1");
    expect(after.score.p1).toBe(19);
  });

  it("com Flor dos dois, a Flor continua pedindo resposta (Quero ou Contra-Flor; à flor não se diz Não quero, regra do PR #28)", () => {
    const state = dealt(FLOR_P1, FLOR_P2);
    const asked = callFlor(state, "p1", "flor");
    expect(asked.phase).toBe("flor_neg");
    expect(asked.turn).toBe("p2");
    expect(asked.score).toEqual({ p1: 0, p2: 0 });
    // Flor de 38 contra 26: quem tem mais ganha.
    const accepted = acceptFlor(asked, "p2");
    expect(accepted.florWinner).toBe("p2");
    expect(accepted.state.score).toEqual({ p1: 0, p2: 3 });
    expect(accepted.state.phase).toBe("playing");
    expect(() => refuseFlor(asked, "p2")).toThrow("Flor cannot be refused");
  });

  it("a Contra-Flor ainda depende de resposta (quem a sobe tem Flor)", () => {
    const asked = callFlor(dealt(FLOR_P1, FLOR_P2), "p1", "flor");
    const raised = callFlor(asked, "p2", "contra_flor");
    expect(raised.phase).toBe("flor_neg");
    expect(raised.turn).toBe("p1");
    expect(raised.florBet).toBe(6); // Contra-Flor vale 6 (regra da casa do PR #28)
  });

  it("só quem tem Flor canta Flor, e só antes da primeira carta", () => {
    const state = dealt(SEM_FLOR_P1, FLOR_P2);
    expect(() => callFlor(state, "p1", "flor")).toThrow("does not have flor");
    const comFlor = dealt(FLOR_P1, SEM_FLOR_P2);
    const jogada = playCard(comFlor, "p1", comFlor.hands.p1[0].id).state;
    expect(() => callFlor(jogada, "p2", "flor")).toThrow();
  });
});

describe("Flor online 1×1: Flor como resposta ao Truco", () => {
  it("adversário sem Flor: a Flor de quem responde vale na hora e volta a pergunta do Truco", () => {
    const state = dealt(SEM_FLOR_P1, FLOR_P2);
    const truco = callTruco(state, "p1");
    expect(truco.phase).toBe("truco_neg");
    expect(truco.turn).toBe("p2");
    const answered = callFlor(truco, "p2", "flor");
    expect(answered.score).toEqual({ p1: 0, p2: 3 });
    // A pergunta do Truco continua com quem respondia; o Truco segue valendo 2.
    expect(answered.phase).toBe("truco_neg");
    expect(answered.turn).toBe("p2");
    expect(answered.trucoLevel).toBe(2);
    expect(answered.trucoCaller).toBe("p1");
    // Agora responde normalmente: aceitar devolve a vez a quem pediu o Truco.
    const accepted = acceptTruco(answered, "p2");
    expect(accepted.phase).toBe("playing");
    expect(accepted.trucoLevel).toBe(2);
    // Ou correr entrega o Truco, e a Flor já está no placar.
    const refused = refuseTruco(answered, "p2");
    expect(refused.state.score).toEqual({ p1: 1, p2: 3 });
  });

  it("a pergunta do Truco volta mesmo quando a Flor foi cantada sobre um Retruco", () => {
    const truco = callTruco(dealt(FLOR_P1, SEM_FLOR_P2), "p1");
    // p2 sobe para Retruco; agora quem responde é p1, que tem Flor.
    const retruco = raiseTruco(truco, "p2");
    expect(retruco.turn).toBe("p1");
    const answered = callFlor(retruco, "p1", "flor");
    expect(answered.score.p1).toBe(3);
    expect(answered.phase).toBe("truco_neg");
    expect(answered.turn).toBe("p1");
    expect(answered.trucoLevel).toBe(3);
  });

  it("com Flor dos dois: a Flor pede resposta ao Truco-caller e depois volta a pergunta do Truco", () => {
    const truco = callTruco(dealt(FLOR_P1, FLOR_P2), "p1");
    const asked = callFlor(truco, "p2", "flor");
    expect(asked.phase).toBe("flor_neg");
    expect(asked.turn).toBe("p1");
    expect(asked.florResumeTurn).toBe("p2");
    const resolved = acceptFlor(asked, "p1");
    expect(resolved.state.score).toEqual({ p1: 0, p2: 3 }); // 38 x 26
    expect(resolved.state.phase).toBe("truco_neg");
    expect(resolved.state.turn).toBe("p2");
    expect(resolved.state.florResumeTurn).toBeNull();
    // A Contra-Flor recusada (única recusa que existe) também devolve a pergunta do Truco.
    expect(() => refuseFlor(asked, "p1")).toThrow("Flor cannot be refused");
    const raised = callFlor(asked, "p1", "contra_flor");
    expect(raised.florResumeTurn).toBe("p2");
    const refused = refuseFlor(raised, "p2");
    expect(refused.state.score).toEqual({ p1: 3, p2: 0 });
    expect(refused.state.phase).toBe("truco_neg");
    expect(refused.state.turn).toBe("p2");
  });

  it("quem não tem Flor, fora da vez ou depois da primeira carta não responde com Flor", () => {
    const truco = callTruco(dealt(FLOR_P1, SEM_FLOR_P2), "p1");
    expect(() => callFlor(truco, "p2", "flor")).toThrow("does not have flor");
    // p1 (que pediu o Truco) não responde ao próprio Truco.
    expect(() => callFlor(truco, "p1", "flor")).toThrow();
    const comFlor = dealt(SEM_FLOR_P1, FLOR_P2);
    const jogada = playCard(comFlor, "p1", comFlor.hands.p1[0].id).state;
    const trucoTarde = callTruco(playCard(jogada, "p2", jogada.hands.p2[0].id).state, jogada.turn === "p1" ? "p1" : "p2");
    expect(() => callFlor(trucoTarde, trucoTarde.turn, "flor")).toThrow();
  });
});

describe("Flor online 1×1: Flor como resposta ao Envido", () => {
  it("o Envido pode ser pedido quando só o adversário tem Flor: fica pendente e a Flor só sai quando ele a clica", () => {
    const state = dealt(SEM_FLOR_P1, FLOR_P2);
    const pending = callEnvido(state, "p1", "envido");
    // Nada saiu sozinho (Will, 15/12): o Envido espera a resposta de quem tem Flor.
    expect(pending.phase).toBe("envido_neg");
    expect(pending.score).toEqual({ p1: 0, p2: 0 });
    expect(pending.florChain).toEqual([]);
    expect(pending.turn).toBe("p2");
    const answered = callFlor(pending, "p2", "flor");   // o clique no botão Flor
    expect(answered.score).toEqual({ p1: 0, p2: 3 });
    expect(answered.phase).toBe("playing");
    expect(answered.turn).toBe("p1");
    expect(answered.envidoResolved).toBe(true);
    // O Envido não volta: já não há o que aceitar.
    expect(() => acceptEnvido(answered, "p2")).toThrow("No envido pending");
  });

  it("com Flor dos dois não há Envido de quem tem Flor, mas a resposta com Flor pede Quero / Não quero", () => {
    const state = dealt(FLOR_P1, FLOR_P2);
    expect(() => callEnvido(state, "p1", "envido")).toThrow("Flor has priority over envido");
    // Quem tem a vez e tem Flor não pede Envido; na vez do outro nem se chega a isso.
    expect(() => callEnvido(state, "p2", "envido")).toThrow();
  });

  it("quem tem Flor não aceita o Envido como Envido: responde com a Flor (ou recusa)", () => {
    const envido = callEnvido(dealt(SEM_FLOR_P1, FLOR_P2), "p1", "envido");
    expect(envido.phase).toBe("envido_neg");
    expect(() => acceptEnvido(envido, "p2")).toThrow("Flor has priority");
    expect(() => callEnvido(envido, "p2", "real_envido")).toThrow("Flor has priority");   // nem sobe
    expect(refuseEnvido(envido, "p2").points).toBe(1);
  });

  it("sem Flor em nenhuma mão o Envido segue como sempre", () => {
    const envido = callEnvido(dealt(PAR_P1, SEM_FLOR_P2), "p1", "envido");
    const accepted = acceptEnvido(envido, "p2");
    expect(accepted.envidoWinner).toBe("p1");
    expect(accepted.state.envidoWinner).toBe("p1");
    expect(accepted.state.score.p1).toBe(2);
  });
});

describe("Cartas de quem corre", () => {
  it("quem cantou Flor mostra a Flor (as três cartas)", () => {
    const flor = callFlor(dealt(FLOR_P1, SEM_FLOR_P2), "p1", "flor");
    const reveal = foldReveal(fold(flor, "p1").state, "p1");
    expect(reveal).toMatchObject({ kind: "flor", points: 26 });
    expect(reveal.kind === "flor" && reveal.cards.map(c => c.id).sort()).toEqual([...FLOR_P1].sort());
  });

  it("quem ganhou o Envido mostra só as cartas do Envido, não a mão toda", () => {
    const envido = callEnvido(dealt(PAR_P1, SEM_FLOR_P2), "p1", "envido");
    const state = acceptEnvido(envido, "p2").state;
    const reveal = foldReveal(fold(state, "p1").state, "p1");
    expect(reveal).toMatchObject({ kind: "envido", points: 33 });
    expect(reveal.kind === "envido" && reveal.cards.map(c => c.id).sort()).toEqual(["6-Espadas", "7-Espadas"]);
  });

  it("quem perdeu o Envido, ou não cantou Flor, manda as cartas viradas ao baralho", () => {
    const envido = callEnvido(dealt(PAR_P1, SEM_FLOR_P2), "p1", "envido");
    const state = acceptEnvido(envido, "p2").state;
    // p2 perdeu o Envido: nada a mostrar, só as cartas que ainda tinha.
    expect(foldReveal(fold(state, "p2").state, "p2")).toEqual({ kind: "deck", count: 3 });
    // Mão sem Flor nem Envido: três cartas ao baralho.
    const limpa = dealt(SEM_FLOR_P1, SEM_FLOR_P2);
    expect(foldReveal(fold(limpa, "p1").state, "p1")).toEqual({ kind: "deck", count: 3 });
  });

  it("quem tinha Flor, mas não a cantou, também não mostra (a adversária cantou)", () => {
    const asked = callFlor(dealt(FLOR_P1, FLOR_P2), "p1", "flor");
    const accepted = acceptFlor(asked, "p2").state;
    // p2 só respondeu: não cantou Flor, não mostra. p1 cantou, então mostra.
    expect(foldReveal(fold(accepted, "p2").state, "p2").kind).toBe("deck");
    expect(foldReveal(fold(accepted, "p1").state, "p1").kind).toBe("flor");
  });

  it("depois de jogar uma carta, a mostra usa as cartas dadas na mão, não só as que sobraram", () => {
    const envido = callEnvido(dealt(PAR_P1, SEM_FLOR_P2), "p1", "envido");
    const state = acceptEnvido(envido, "p2").state;
    const jogada = playCard(state, "p1", "6-Espadas").state;
    const reveal = foldReveal(fold(jogada, "p1").state, "p1");
    expect(reveal.kind === "envido" && reveal.cards.map(c => c.id).sort()).toEqual(["6-Espadas", "7-Espadas"]);
  });

  it("recusar o Truco também é correr: mesma regra", () => {
    // Sem Flor cantada: as cartas vão viradas ao baralho.
    const truco = callTruco(dealt(SEM_FLOR_P1, SEM_FLOR_P2), "p1");
    expect(foldReveal(refuseTruco(truco, "p2").state, "p2")).toEqual({ kind: "deck", count: 3 });
    // Quem cantou Flor (respondendo ao Truco) e depois corre do Truco mostra a Flor.
    const comFlor = callFlor(callTruco(dealt(SEM_FLOR_P1, FLOR_P2), "p1"), "p2", "flor");
    expect(comFlor.phase).toBe("truco_neg");
    const reveal = foldReveal(refuseTruco(comFlor, "p2").state, "p2");
    expect(reveal).toMatchObject({ kind: "flor", points: 38 });
  });

  it("envidoCards: o par de maior valor (ou as três da Flor); sem par, a maior carta", () => {
    const base = makeDeck();
    const pick = (ids: string[]) => ids.map(id => base.find(c => c.id === id)!);
    expect(envidoCards(pick(PAR_P1)).map(c => c.id).sort()).toEqual(["6-Espadas", "7-Espadas"]);
    expect(envidoCards(pick(FLOR_P1)).map(c => c.id).sort()).toEqual([...FLOR_P1].sort());
    expect(envidoCards(pick(SEM_FLOR_P2)).map(c => c.id)).toEqual(["6-Espadas"]);
  });

  it("o que é só do servidor não vai ao jogador", () => {
    const state = callFlor(dealt(FLOR_P1, FLOR_P2), "p1", "flor");
    for (const role of ["p1", "p2"] as const) {
      const view = getPlayerView(state, role) as Record<string, unknown>;
      expect(view).not.toHaveProperty("dealtHands");
      expect(view).not.toHaveProperty("florSungBy");
      expect(view).not.toHaveProperty("envidoWinner");
    }
  });
});

// ── Equipes ──
const DUPLAS_FLOR_A = ["1-Copas", "2-Copas", "3-Copas"];
const SEM_FLOR_1 = ["4-Ouros", "5-Bastos", "6-Espadas"];
const SEM_FLOR_2 = ["4-Copas", "5-Ouros", "7-Bastos"];
const SEM_FLOR_3 = ["10-Ouros", "11-Bastos", "12-Espadas"];
const FLOR_B = ["7-Ouros", "6-Ouros", "5-Ouros"];

/** 2v2: p1 e p3 são a equipe A; p2 e p4, a B. p1 é o mano e joga primeiro. */
function duplas(hands: string[][]): TeamGameState {
  return dealTeamHand(createTeamGameState("2v2", 5), deckWith(hands));
}

describe("Flor online nas equipes", () => {
  it("equipe adversária sem Flor: os pontos da Flor vão direto para quem cantou", () => {
    const state = duplas([DUPLAS_FLOR_A, SEM_FLOR_1, SEM_FLOR_2, SEM_FLOR_3]);
    expect(state.teams.p1).toBe("A");
    const after = callTeamFlor(state, "p1", "flor");
    expect(after.score).toEqual({ A: 3, B: 0 });
    expect(after.phase).toBe("playing");
    expect(after.turn).toBe(state.handMano);
    expect(after.envidoResolved).toBe(true);
  });

  it("equipe adversária com Flor: pede resposta, como antes", () => {
    const state = duplas([DUPLAS_FLOR_A, FLOR_B, SEM_FLOR_2, SEM_FLOR_3]);
    const asked = callTeamFlor(state, "p1", "flor");
    expect(asked.phase).toBe("flor_neg");
    expect(asked.score).toEqual({ A: 0, B: 0 });
    expect(acceptTeamFlor(asked, "p2").state.score).toEqual({ A: 0, B: 3 });
    // À flor não se diz Não quero (regra do PR #28): só a Contra-Flor se recusa.
    expect(() => refuseTeamFlor(asked, "p2")).toThrow("Flor cannot be refused");
    const raised = callTeamFlor(asked, "p2", "contra_flor");
    expect(refuseTeamFlor(raised, "p1").state.score).toEqual({ A: 0, B: 3 });
  });

  it("Flor como resposta ao Truco: vale na hora contra equipe sem Flor e volta a pergunta do Truco", () => {
    const state = duplas([SEM_FLOR_1, FLOR_B, SEM_FLOR_2, SEM_FLOR_3]);
    const truco = callTeamTruco(state, "p1");
    expect(truco.phase).toBe("truco_neg");
    const responder = truco.turn;
    expect(state.teams[responder]).toBe("B");
    const answered = callTeamFlor(truco, "p2", "flor");
    expect(answered.score).toEqual({ A: 0, B: 3 });
    expect(answered.phase).toBe("truco_neg");
    expect(answered.turn).toBe(responder);
    expect(acceptTeamTruco(answered, "p2").phase).toBe("playing");
  });

  it("Flor como resposta ao Truco com Flor dos dois lados: resolve e volta a pergunta do Truco", () => {
    const state = duplas([FLOR_B.map(id => id.replace("Ouros", "Bastos")), FLOR_B, SEM_FLOR_2, SEM_FLOR_3]);
    const truco = callTeamTruco(state, "p1");
    const asked = callTeamFlor(truco, "p2", "flor");
    expect(asked.phase).toBe("flor_neg");
    expect(asked.florResumeTurn).toBe(truco.turn);
    const resolved = acceptTeamFlor(asked, "p1");
    expect(resolved.state.phase).toBe("truco_neg");
    expect(resolved.state.turn).toBe(truco.turn);
    expect(resolved.state.florResumeTurn).toBeNull();
  });

  it("O Envido pedido com Flor só no outro lado fica pendente; a Flor sai só quando é clicada e encobre o Envido", () => {
    const state = duplas([SEM_FLOR_1, FLOR_B, SEM_FLOR_2, SEM_FLOR_3]);
    const pending = callTeamEnvido(state, "p1", "envido");
    expect(pending.phase).toBe("envido_neg");           // nada saiu sozinho
    expect(pending.score).toEqual({ A: 0, B: 0 });
    expect(() => acceptTeamEnvido(pending, "p2")).toThrow("Flor has priority");   // a equipe tem Flor: não aceita
    const answered = callTeamFlor(pending, "p2", "flor");
    expect(answered.score).toEqual({ A: 0, B: 3 });
    expect(answered.phase).toBe("playing");
    expect(answered.envidoResolved).toBe(true);
    // A equipe que tem Flor não pede Envido.
    expect(() => callTeamEnvido(duplas([DUPLAS_FLOR_A, SEM_FLOR_1, SEM_FLOR_2, SEM_FLOR_3]), "p1", "envido")).toThrow();
  });

  it("quem não tem Flor, ou é da equipe que pediu o Truco, não responde com Flor", () => {
    const state = duplas([SEM_FLOR_1, FLOR_B, SEM_FLOR_2, SEM_FLOR_3]);
    const truco = callTeamTruco(state, "p1");
    expect(() => callTeamFlor(truco, "p4", "flor")).toThrow();
    expect(() => callTeamFlor(truco, "p1", "flor")).toThrow();
  });
});

// ── Rodada 2 (P2-FLOR-01 e P3-FLOR-05): quem responde com Flor nas equipes, e o encerramento da Flor disputada ──
function trios(hands: string[][]): TeamGameState {
  return dealTeamHand(createTeamGameState("3v3", 5), deckWith(hands));
}

describe("Flor nas equipes: autorização única (servidor e jogador)", () => {
  // 2×2: equipe A = p1 e p3; equipe B = p2 e p4. O Truco de p1 pergunta a p2, mas só o companheiro p4 tem Flor.
  const state2 = () => duplas([SEM_FLOR_1, SEM_FLOR_2, SEM_FLOR_3, FLOR_B]);

  it("2×2: com Flor só no companheiro, é ele quem responde; quem está na vez (sem Flor) não, nem a equipe de quem pediu", () => {
    const truco = callTeamTruco(state2(), "p1");
    expect(truco.turn).toBe("p2");
    expect(canTeamFlorAnswer(truco, "p4")).toBe(true);
    for (const outro of ["p1", "p2", "p3"] as const) expect(canTeamFlorAnswer(truco, outro)).toBe(false);
    expect(() => callTeamFlor(truco, "p2", "flor")).toThrow("Flor unavailable");
    expect(() => callTeamFlor(truco, "p3", "flor")).toThrow("Flor unavailable");
    const answered = callTeamFlor(truco, "p4", "flor");
    expect(answered.score).toEqual({ A: 0, B: 3 });
    expect(answered.phase).toBe("truco_neg");
    expect(answered.turn).toBe("p2"); // a pergunta do Truco volta a quem estava na vez
  });

  it("2×2: o jogador recebe o canFlorAnswer pronto (sem refazer a conta com o assento, que a mesa normaliza para p1)", () => {
    const truco = callTeamTruco(state2(), "p1");
    expect(getTeamPlayerView(truco, "p4").canFlorAnswer).toBe(true);
    expect(getTeamPlayerView(truco, "p2").canFlorAnswer).toBe(false);
    expect(getTeamPlayerView(truco, "p1").canFlorAnswer).toBe(false);
    // Envido com Flor só no companheiro p4: o Envido fica pendente e p4 vê o botão Flor (a vez é de p2, sem Flor).
    const envido = callTeamEnvido(state2(), "p1", "envido");
    expect(envido.score).toEqual({ A: 0, B: 0 });
    expect(getTeamPlayerView(envido, "p4").canFlorAnswer).toBe(true);
    expect(getTeamPlayerView(envido, "p2").canFlorAnswer).toBe(false);
    expect(getTeamPlayerView(envido, "p1").canFlorAnswer).toBe(false);
    expect(getTeamPlayerView(state2(), "p4").canFlorAnswer).toBe(false); // fora de negociação
  });

  it("2×2: Flor fora da vez e sem negociação continua recusada", () => {
    const state = duplas([DUPLAS_FLOR_A, SEM_FLOR_1, FLOR_B.map(id => id.replace("Ouros", "Bastos")), SEM_FLOR_3]);
    expect(state.turn).toBe("p1");
    expect(() => callTeamFlor(state, "p3", "flor")).toThrow("Flor unavailable"); // p3 tem Flor mas não está na vez
    expect(callTeamFlor(state, "p1", "flor").score).toEqual({ A: 3, B: 0 }); // B sem Flor: pontos direto
  });

  it("3×3: com Flor só em p6 (companheiro), p6 responde ao Truco de p1; p2 e p4 não", () => {
    const state = trios([SEM_FLOR_1, SEM_FLOR_2, SEM_FLOR_3, ["4-Bastos", "5-Copas", "6-Ouros"], ["10-Copas", "11-Ouros", "12-Bastos"], FLOR_B]);
    const truco = callTeamTruco(state, "p1");
    expect(state.teams.p6).toBe("B");
    expect(canTeamFlorAnswer(truco, "p6")).toBe(true);
    for (const outro of ["p1", "p2", "p3", "p4", "p5"] as const) expect(canTeamFlorAnswer(truco, outro)).toBe(false);
    expect(getTeamPlayerView(truco, "p6").canFlorAnswer).toBe(true);
    expect(() => callTeamFlor(truco, "p2", "flor")).toThrow("Flor unavailable");
    const answered = callTeamFlor(truco, "p6", "flor");
    expect(answered.score).toEqual({ A: 0, B: 3 });
    expect(answered.phase).toBe("truco_neg");
  });

  it("depois de cantada a Flor ninguém mais responde com Flor (uma só na mão)", () => {
    const truco = callTeamTruco(state2(), "p1");
    const answered = callTeamFlor(truco, "p4", "flor");
    expect(canTeamFlorAnswer(answered, "p4")).toBe(false);
    expect(() => callTeamFlor(answered, "p4", "flor")).toThrow();
  });
});

describe("Flor disputada nas equipes: o Envido da mão fica resolvido (P3-FLOR-05)", () => {
  const setup = (mode: "2v2" | "3v3") => {
    const hands = mode === "2v2"
      ? [DUPLAS_FLOR_A, FLOR_B, SEM_FLOR_2, SEM_FLOR_3]
      : [DUPLAS_FLOR_A, FLOR_B, SEM_FLOR_2, SEM_FLOR_3, ["10-Copas", "11-Ouros", "12-Bastos"], ["4-Bastos", "5-Copas", "6-Ouros"]];
    return mode === "2v2" ? duplas(hands) : trios(hands);
  };
  it.each(["2v2", "3v3"] as const)("%s: aceitar e recusar a Flor encerram o Envido, e nada de Envido sobra para oferecer", mode => {
    const asked = callTeamFlor(setup(mode), "p1", "flor");
    expect(asked.phase).toBe("flor_neg");
    const accepted = acceptTeamFlor(asked, "p2").state;
    expect(accepted.envidoResolved).toBe(true);
    expect(accepted.phase).toBe("playing");
    expect(() => callTeamEnvido(accepted, accepted.turn, "envido")).toThrow();
    const refused = refuseTeamFlor(callTeamFlor(asked, "p2", "contra_flor"), "p1").state;
    expect(refused.envidoResolved).toBe(true);
    expect(() => callTeamEnvido(refused, refused.turn, "envido")).toThrow();
  });
  it("Flor disputada em resposta ao Truco: o Envido fica resolvido e volta a pergunta do Truco", () => {
    const truco = callTeamTruco(setup("2v2"), "p1");
    const asked = callTeamFlor(truco, "p2", "flor");
    const accepted = acceptTeamFlor(asked, "p1").state;
    expect(accepted.envidoResolved).toBe(true);
    expect(accepted.phase).toBe("truco_neg");
    expect(refuseTeamFlor(callTeamFlor(asked, "p1", "contra_flor"), "p2").state.envidoResolved).toBe(true);
  });
});
