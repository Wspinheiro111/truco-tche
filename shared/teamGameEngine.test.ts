import { describe, expect, it } from "vitest";
import { GameRuleError, makeDeck } from "./gameEngine";
import { acceptTeamEnvido, acceptTeamTruco, callTeamEnvido, callTeamTruco, createTeamGameState, dealTeamHand, getTeamModeConfig, getTeamPlayerView, playTeamCard, raiseTeamTruco, refuseTeamEnvido, refuseTeamTruco, teamEnvidoChanceOpen, teamFold, teamFoldPoints, teamFoldReveal, teamForSeat } from "./teamGameEngine";

describe("team game engine", () => {
  it("creates alternating team seats and deals three unique cards to each player", () => {
    const state = dealTeamHand(createTeamGameState("2v2", 42));
    expect(state.playerOrder).toEqual(["p1", "p2", "p3", "p4"]);
    expect(state.teams).toMatchObject({ p1: "A", p2: "B", p3: "A", p4: "B" });
    expect(state.playerOrder.flatMap(player => state.hands[player])).toHaveLength(12);
    expect(new Set(state.playerOrder.flatMap(player => state.hands[player].map(card => card.id))).size).toBe(12);
  });

  it("requires every seat to play before resolving a trick in trios", () => {
    let state = dealTeamHand(createTeamGameState("3v3", 99));
    for (let index = 0; index < 5; index += 1) {
      const player = state.turn;
      state = playTeamCard(state, player, state.hands[player][0].id).state;
      expect(state.table).toHaveLength(index + 1);
    }
    const player = state.turn;
    const result = playTeamCard(state, player, state.hands[player][0].id);
    expect(result.completedTrick).toHaveLength(6);
    expect(result.state.lastTrick).toMatchObject({ cards: result.completedTrick, result: result.roundResult });
    expect(dealTeamHand(result.state).lastTrick).toEqual(result.state.lastTrick);
  });

  it.each(["2v2", "3v3"] as const)("retoma a mesma vaza após Vale Quatro em %s", mode => {
    const initial = dealTeamHand(createTeamGameState(mode, 99));
    const afterCard = playTeamCard(initial, "p1", initial.hands.p1[0].id).state;
    const requested = callTeamTruco(afterCard, "p2");
    const raised = raiseTeamTruco(requested, requested.turn);
    const finalOffer = raiseTeamTruco(raised, raised.turn);

    expect(finalOffer.trucoLevel).toBe(4);
    expect(() => raiseTeamTruco(finalOffer, finalOffer.turn)).toThrow();
    expect(refuseTeamTruco(finalOffer, finalOffer.turn).points).toBe(3);
    const accepted = acceptTeamTruco(finalOffer, finalOffer.turn);
    expect(accepted.turn).toBe("p2");
    expect(playTeamCard(accepted, "p2", accepted.hands.p2[0].id).state.table).toHaveLength(2);
  });

  it("defines capacities and alternating teams for every supported mode", () => {
    expect(getTeamModeConfig("2v2").playerCount).toBe(4);
    expect(getTeamModeConfig("3v3").playerCount).toBe(6);
    expect([1, 2, 3, 4, 5, 6].map(teamForSeat)).toEqual(["A", "B", "A", "B", "A", "B"]);
  });

  it("não envia a semente do embaralhamento aos jogadores", () => {
    const state = dealTeamHand(createTeamGameState("3v3", 99));
    expect(getTeamPlayerView(state, "p2")).not.toHaveProperty("seed");
  });

  it("mostra só a Flor e o Envido da própria equipe, e nenhuma carta alheia", () => {
    // p1 (equipe A) recebe Flor de Copas numa distribuição controlada.
    const flor = ["1-Copas", "2-Copas", "3-Copas"];
    const base = makeDeck();
    const deck = [...flor.map(id => base.find(card => card.id === id)!), ...base.filter(card => !flor.includes(card.id))];
    for (const mode of ["2v2", "3v3"] as const) {
      const state = dealTeamHand(createTeamGameState(mode, 1), deck);
      expect(state.hasFlor.p1).toBe(true);
      for (const viewer of state.playerOrder) {
        const view = getTeamPlayerView(state, viewer);
        for (const slot of state.playerOrder) {
          // W9, 06/12: cada um só vê a própria flor e os próprios pontos, nem os do parceiro.
          const self = slot === viewer;
          expect(view.hasFlor[slot]).toBe(self ? state.hasFlor[slot] : false);
          expect(view.envidoPoints[slot]).toBe(self ? state.envidoPoints[slot] : 0);
          if (slot !== viewer) {
            expect(view.hands[slot]).toEqual([]);
            for (const card of state.hands[slot]) expect(view.myHand.map(own => own.id)).not.toContain(card.id);
          }
        }
      }
      // Regra da casa (privacidade): resolvido no meio da mão, os pontos e as cartas dos adversários seguem
      // escondidos; com a mão encerrada (entre mãos ou fim de partida), aparecem só os de quem mostra.
      const shown = { player: "p1" as const, kind: "flor" as const, points: state.envidoPoints.p1, cards: state.hands.p1 };
      const midHand = getTeamPlayerView({ ...state, envidoResolved: true, showdown: [shown] }, "p2");
      expect(midHand.envidoPoints.p1).toBe(0);
      expect(midHand.envidoPoints.p2).toBe(state.envidoPoints.p2);
      expect(midHand.showdown).toEqual([]);
      for (const phase of ["between_hands", "game_over"] as const) {
        const resolved = getTeamPlayerView({ ...state, envidoResolved: true, showdown: [shown], phase }, "p2");
        expect(resolved.envidoPoints.p1).toBe(state.envidoPoints.p1);
        expect(resolved.showdown).toEqual([shown]);
        for (const slot of state.playerOrder.filter(slot => slot !== "p1" && state.teams[slot] === "A")) expect(resolved.envidoPoints[slot]).toBe(0);
      }
    }
  });

  it("allows the turn player to call a team truco and an opponent team member to accept envido", () => {
    const dealt = dealTeamHand(createTeamGameState("2v2", 17));
    // A distribuição é aleatória; sem Flor na mesa o Envido fica disponível.
    const state = { ...dealt, hasFlor: Object.fromEntries(dealt.playerOrder.map(player => [player, false])) as typeof dealt.hasFlor };
    const truco = callTeamTruco(state, "p1");
    expect(truco.phase).toBe("truco_neg");
    expect(truco.turn).toBe("p2");
    const envido = callTeamEnvido(state, "p1", "envido");
    const accepted = acceptTeamEnvido(envido, "p2");
    expect(accepted.state.envidoResolved).toBe(true);
    expect(["A", "B"]).toContain(accepted.envidoWinner);
  });

  describe("correr nas equipes (fold)", () => {
    const modes = ["2v2", "3v3"] as const;
    const otherTeam = (team: "A" | "B") => (team === "A" ? "B" : "A");
    const freshHand = (mode: "2v2" | "3v3") => dealTeamHand(createTeamGameState(mode, 7));
    // Primeira carta jogada pelo jogador da vez: a chance de Envido acaba e a vez passa ao próximo.
    const afterFirstCard = (mode: "2v2" | "3v3") => {
      const state = freshHand(mode);
      return playTeamCard(state, state.turn, state.hands[state.turn][0].id).state;
    };

    it.each(modes)("%s: correr antes de qualquer carta vale 2 para a outra equipe", mode => {
      const state = freshHand(mode);
      const result = teamFold(state, "p1");
      expect(result.handWinner).toBe("B");
      expect(result.points).toBe(2);
      expect(result.state.score).toEqual({ A: 0, B: 2 });
      expect(result.state.phase).toBe("between_hands");
      expect(result.gameWinner).toBeUndefined();
    });

    it.each(modes)("%s: correr depois da primeira carta vale 1", mode => {
      const state = afterFirstCard(mode);
      expect(teamEnvidoChanceOpen(state)).toBe(false);
      const result = teamFold(state, state.turn);
      expect(result.points).toBe(1);
      expect(result.state.score[otherTeam(state.teams[state.turn])]).toBe(1);
    });

    it.each(modes)("%s: Truco aceito vale 2 (e Retruco aceito, 3; Vale Quatro aceito, 4)", mode => {
      const base = afterFirstCard(mode);
      const truco = callTeamTruco(base, base.turn);
      const accepted2 = acceptTeamTruco(truco, truco.turn);
      expect(teamFoldPoints(accepted2)).toBe(2);

      const retruco = raiseTeamTruco(truco, truco.turn);
      // Retruco pedido e sem resposta não conta: vale o Truco aceito antes (2).
      expect(teamFoldPoints(retruco)).toBe(2);
      const accepted3 = acceptTeamTruco(retruco, retruco.turn);
      expect(teamFoldPoints(accepted3)).toBe(3);

      const valeQuatro = raiseTeamTruco(retruco, retruco.turn);
      const accepted4 = acceptTeamTruco(valeQuatro, valeQuatro.turn);
      expect(teamFoldPoints(valeQuatro)).toBe(3);
      expect(teamFoldPoints(accepted4)).toBe(4);
      expect(teamFold(accepted4, accepted4.turn).points).toBe(4);
    });

    it.each(modes)("%s: Truco pedido e sem resposta não conta; vale o nível anterior", mode => {
      const base = afterFirstCard(mode);
      const pending = callTeamTruco(base, base.turn);
      expect(pending.phase).toBe("truco_neg");
      expect(teamFoldPoints(pending)).toBe(1);
      // Quem corre é o da vez (a equipe que não pediu); a outra equipe leva 1.
      expect(teamFold(pending, pending.turn).state.score[otherTeam(pending.teams[pending.turn])]).toBe(1);
    });

    it.each(modes)("%s: com a chance de Envido aberta e Truco pedido, vale 2 (o maior dos dois)", mode => {
      const pending = callTeamTruco(freshHand(mode), "p1");
      expect(teamEnvidoChanceOpen(pending)).toBe(true);
      expect(teamFoldPoints(pending)).toBe(2);
    });

    it.each(modes)("%s: Envido resolvido na primeira rodada deixa só o valor do Truco", mode => {
      const dealt = freshHand(mode);
      // Sem Flor na mesa, o Envido fica disponível (mesma montagem do teste de Envido acima).
      const state = { ...dealt, hasFlor: Object.fromEntries(dealt.playerOrder.map(player => [player, false])) as typeof dealt.hasFlor };
      const resolved = acceptTeamEnvido(callTeamEnvido(state, "p1", "envido"), "p2").state;
      expect(resolved.envidoResolved).toBe(true);
      expect(teamEnvidoChanceOpen(resolved)).toBe(false);
      expect(teamFoldPoints(resolved)).toBe(1);
      expect(teamFold(resolved, "p1").points).toBe(1);
    });

    it.each(modes)("%s: quem não está na vez também pode correr, pelos dois lados", mode => {
      const state = freshHand(mode);
      expect(state.turn).toBe("p1");
      // p3 é da equipe A, como p1, mas não está na vez; p2 é da equipe B.
      expect(teamFold(state, "p3").handWinner).toBe("B");
      expect(teamFold(state, "p2").handWinner).toBe("A");
    });

    it.each(modes)("%s: correr que fecha a partida termina o jogo", mode => {
      const state = { ...freshHand(mode), score: { A: 0, B: 23 } };
      const result = teamFold(state, "p1");
      expect(result.gameWinner).toBe("B");
      expect(result.state.phase).toBe("game_over");
      expect(result.state.winner).toBe("B");
      expect(result.state.score.B).toBe(25);
    });

    it.each(modes)("%s: correr fora de uma mão em jogo lança erro, e a segunda correr não pontua de novo", mode => {
      const state = freshHand(mode);
      const once = teamFold(state, "p1").state;
      expect(() => teamFold(once, "p2")).toThrow(GameRuleError);
      expect(() => teamFold(once, "p3")).toThrow(GameRuleError);
      expect(once.score).toEqual({ A: 0, B: 2 });
      expect(() => teamFold(createTeamGameState(mode, 3), "p1")).toThrow(GameRuleError);
    });

    it.each(modes)("%s: com Truco pendente, qualquer integrante das duas equipes corre (não só quem responde)", mode => {
      const pending = callTeamTruco(afterFirstCard(mode), afterFirstCard(mode).turn);
      expect(pending.phase).toBe("truco_neg");
      const responder = pending.turn;
      const responderTeam = pending.teams[responder];
      // Um parceiro de quem responde (não é a vez dele) e alguém da equipe que pediu o Truco.
      const partner = pending.playerOrder.find(player => player !== responder && pending.teams[player] === responderTeam)!;
      const caller = pending.trucoCaller!;
      for (const player of [partner, caller]) {
        expect(getTeamPlayerView(pending, player).canFold).toBe(true);
        const result = teamFold(pending, player);
        expect(result.points).toBe(1);
        expect(result.handWinner).toBe(otherTeam(pending.teams[player]));
      }
    });

    // P2-059-03 (GPT, rodada 2): "Não quero" (recusa do Truco, regra histórica) e Correr (teamFoldPoints) são duas ações
    // com valores próprios. Só diferem quando o primeiro Truco está pendente com a chance de Envido aberta: Não quero
    // vale 1, Correr vale 2. Aqui cada ação é conferida pelo valor que a tela mostra e pelo que o motor concede.
    describe("Não quero x Correr com Truco pendente (P2-059-03)", () => {
      const noEnvido = (mode: "2v2" | "3v3") => {
        const dealt = freshHand(mode);
        return { ...dealt, hasFlor: Object.fromEntries(dealt.playerOrder.map(player => [player, false])) as typeof dealt.hasFlor };
      };
      /** Truco (nível 2), Retruco (3) e Vale Quatro (4) pendentes, a partir de uma mão em jogo. */
      const pendings = (base: ReturnType<typeof freshHand>) => {
        const truco = callTeamTruco(base, base.turn);
        const retruco = raiseTeamTruco(truco, truco.turn);
        const valeQuatro = raiseTeamTruco(retruco, retruco.turn);
        return { truco, retruco, valeQuatro };
      };
      type Context = { label: string; start: (mode: "2v2" | "3v3") => ReturnType<typeof freshHand>; envidoOpen: boolean };
      const contexts: Context[] = [
        { label: "antes da primeira carta, Envido aberto", start: freshHand, envidoOpen: true },
        { label: "antes da primeira carta, Envido resolvido", start: mode => { const s = noEnvido(mode); return acceptTeamEnvido(callTeamEnvido(s, "p1", "envido"), "p2").state; }, envidoOpen: false },
        { label: "depois da primeira carta", start: afterFirstCard, envidoOpen: false },
      ];
      // Nível pendente -> o que "Não quero" concede (regra histórica: 1, 2, 3) e o piso do Truco para correr (1, 2, 3).
      const refuseTable = { truco: 1, retruco: 2, valeQuatro: 3 } as const;

      for (const context of contexts) {
        it.each(modes)(`%s, ${context.label}: valor de Não quero e de Correr, de cada lado, com Truco, Retruco e Vale Quatro pendentes`, mode => {
          const base = context.start(mode);
          expect(teamEnvidoChanceOpen(base)).toBe(context.envidoOpen);
          const sets = pendings(base);
          for (const [name, pending] of Object.entries(sets) as Array<[keyof typeof refuseTable, typeof sets.truco]>) {
            const caller = pending.trucoCaller!;
            const callerTeam = pending.teams[caller];
            const responderTeam = otherTeam(callerTeam);
            const responders = pending.playerOrder.filter(player => pending.teams[player] === responderTeam);
            const callers = pending.playerOrder.filter(player => pending.teams[player] === callerTeam);
            // O valor que a tela mostra no Correr é o do motor; o do Não quero é o da recusa.
            const refuse = refuseTable[name];
            const foldValue = context.envidoOpen ? Math.max(refuse, 2) : refuse;
            for (const player of pending.playerOrder) expect(getTeamPlayerView(pending, player).foldPoints).toBe(foldValue);
            // Não quero: qualquer integrante da equipe que responde recusa; a equipe que pediu leva o valor da recusa.
            for (const responder of responders) {
              const refused = refuseTeamTruco(pending, responder);
              expect(refused.handWinner).toBe(callerTeam);
              expect(refused.points).toBe(refuse);
              expect(refused.state.score[callerTeam]).toBe(pending.score[callerTeam] + refuse);
              // Correr da mesma equipe que responde: o valor é o do motor, que pode passar o da recusa só no primeiro Truco.
              const folded = teamFold(pending, responder);
              expect(folded.handWinner).toBe(callerTeam);
              expect(folded.points).toBe(foldValue);
              expect(folded.state.score[callerTeam]).toBe(pending.score[callerTeam] + foldValue);
              expect(folded.points >= refused.points).toBe(true);
              expect(folded.points > refused.points).toBe(name === "truco" && context.envidoOpen);
            }
            // Quem pediu o Truco também corre pelo mesmo valor do motor (a equipe que responde leva).
            for (const player of callers) {
              const folded = teamFold(pending, player);
              expect(folded.handWinner).toBe(responderTeam);
              expect(folded.points).toBe(foldValue);
              expect(folded.state.score[responderTeam]).toBe(pending.score[responderTeam] + foldValue);
            }
          }
        });
      }

      it.each(modes)("%s: controle negativo — se Correr usasse o valor da recusa, o primeiro Truco com Envido aberto daria 1 e não 2", mode => {
        // Reproduz a inconsistência original do GPT: quem responde por "Não quero" perde 1, o parceiro que corre perde 2.
        const pending = callTeamTruco(freshHand(mode), "p1");
        const responder = pending.turn;
        const partner = pending.playerOrder.find(player => player !== responder && pending.teams[player] === pending.teams[responder])!;
        expect(refuseTeamTruco(pending, responder).points).toBe(1);
        expect(teamFold(pending, partner).points).toBe(2);
        // Os dois valores têm de estar à vista na tela (cada botão com o seu): a vista traz o valor do Correr.
        expect(getTeamPlayerView(pending, partner).foldPoints).toBe(2);
      });
    });

    it.each(modes)("%s: com Envido esperando resposta, ninguém corre antes de responder (o Envido não some por 1 ponto)", mode => {
      const dealt = freshHand(mode);
      const state = { ...dealt, hasFlor: Object.fromEntries(dealt.playerOrder.map(player => [player, false])) as typeof dealt.hasFlor };
      const pending = callTeamEnvido(state, "p1", "real_envido");
      expect(pending.phase).toBe("envido_neg");
      for (const player of pending.playerOrder) {
        expect(() => teamFold(pending, player)).toThrow("Answer the pending envido or flor before folding");
        expect(getTeamPlayerView(pending, player).canFold).toBe(false);
      }
      // Respondido o Envido (não quero), a mão volta e correr vale de novo.
      const refused = refuseTeamEnvido(pending, pending.turn).state;
      expect(refused.phase).toBe("playing");
      expect(getTeamPlayerView(refused, "p2").canFold).toBe(true);
      expect(teamFold(refused, "p2").points).toBe(1);
    });

    it.each(modes)("%s: com Flor esperando resposta, ninguém corre antes de responder", mode => {
      const dealt = freshHand(mode);
      const pending = { ...dealt, phase: "flor_neg" as const, florChain: ["flor"], florBet: 3, florCaller: "p1" as const, turn: "p2" as const };
      for (const player of pending.playerOrder) {
        expect(() => teamFold(pending, player)).toThrow("Answer the pending envido or flor before folding");
        expect(getTeamPlayerView(pending, player).canFold).toBe(false);
      }
    });

    it("a view do jogador traz foldPoints e canFold, e canFold cai com a mão encerrada", () => {
      const state = freshHand("2v2");
      const view = getTeamPlayerView(state, "p4");
      expect(view.foldPoints).toBe(2);
      expect(view.canFold).toBe(true);
      const ended = teamFold(state, "p1").state;
      expect(getTeamPlayerView(ended, "p4").canFold).toBe(false);
    });

    it("um estado gravado sem os campos opcionais (showdown, florResumeTurn) ainda corre e pontua", () => {
      const { showdown: _showdown, florResumeTurn: _florResume, ...legacy } = freshHand("3v3");
      const result = teamFold(legacy, "p1");
      expect(result.points).toBe(2);
      expect(result.state.score).toEqual({ A: 0, B: 2 });
    });

    it("mostra as cartas de quem correu só quando a mão já as tornou públicas; o resto vai face para baixo", () => {
      const state = freshHand("2v2");
      const withShow = { ...state, showdown: [{ player: "p3" as const, kind: "flor" as const, points: 31, cards: state.hands.p3 }] };
      expect(teamFoldReveal(withShow, "p3")).toEqual({ kind: "flor", points: 31, cards: state.hands.p3 });
      expect(teamFoldReveal(withShow, "p1")).toEqual({ kind: "deck", count: 3 });
    });
  });
});
