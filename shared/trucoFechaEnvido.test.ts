import { describe, it, expect } from 'vitest';
import {
  createGameState, dealHand, makeDeckSeeded, callTruco, acceptTruco, raiseTruco, callEnvido, callFlor, acceptEnvido, refuseEnvido, playCard,
  foldPoints, envidoChanceOpen, trucoClosedEnvido, GameRuleError, type GameState, type Player,
} from './gameEngine';
import {
  createTeamGameState, dealTeamHand, callTeamTruco, acceptTeamTruco, callTeamEnvido, callTeamFlor, acceptTeamEnvido, refuseTeamEnvido,
  playTeamCard, raiseTeamTruco, type TeamGameState,
} from './teamGameEngine';

// Regra do Will (16/12): Truco aceito fecha o Envido da mão para todos; com o 1º Truco pendente, quem responde pode pedir
// Envido e ir até o fim dele, e só depois volta a pergunta do Truco; quem já jogou a própria carta abriu mão de pedir.
const other = (p: Player): Player => (p === 'p1' ? 'p2' : 'p1');
const CLOSED = /closed|Envido/;

// Baralhos conhecidos: makeDeckSeeded(seed) é determinístico (a 1ª semente que serve é sempre a mesma).
function maoDoMotor(ok: (s: GameState) => boolean): GameState {
  for (let seed = 1; seed < 2000; seed++) {
    const s = dealHand(createGameState(seed), makeDeckSeeded(seed));
    if (ok(s)) return s;
  }
  throw new Error('nenhuma mão serve');
}
const semFlor = () => maoDoMotor(s => !s.hasFlor.p1 && !s.hasFlor.p2);
function equipesMao(mode: '2v2' | '3v3', ok: (s: TeamGameState) => boolean): TeamGameState {
  for (let seed = 1; seed < 4000; seed++) {
    const s = dealTeamHand(createTeamGameState(mode, seed), makeDeckSeeded(seed));
    if (ok(s)) return s;
  }
  throw new Error('nenhuma mão serve');
}
const equipesSemFlor = (mode: '2v2' | '3v3') => equipesMao(mode, s => s.playerOrder.every(p => !s.hasFlor[p]));

describe('1x1: Truco aceito fecha o Envido', () => {
  it('Truco direto aceito: nem quem pediu nem quem aceitou pedem Envido (nem o pé depois da carta do mão)', () => {
    const s0 = semFlor();
    const mano = s0.turn, pe = other(mano);
    const aceito = acceptTruco(callTruco(s0, mano), pe);
    expect(aceito.phase).toBe('playing');
    expect(() => callEnvido(aceito, mano, 'envido')).toThrow(GameRuleError);
    // o mão joga a carta; a vez passa ao pé, que também não pode pedir Envido
    const depois = playCard(aceito, mano, aceito.hands[mano][0].id).state;
    expect(depois.turn).toBe(pe);
    expect(() => callEnvido(depois, pe, 'envido')).toThrow('Envido is closed: truco was accepted first');
    expect(envidoChanceOpen(aceito)).toBe(false);
    expect(foldPoints(aceito)).toBe(2);
  });

  it('Retruco pendente (Truco já aceito): quem responde não pede Envido', () => {
    const s0 = semFlor();
    const mano = s0.turn, pe = other(mano);
    const retruco = raiseTruco(callTruco(s0, mano), pe);
    expect(retruco).toMatchObject({ phase: 'truco_neg', trucoLevel: 3 });
    expect(() => callEnvido(retruco, retruco.turn, 'envido')).toThrow('Envido is closed: truco was accepted first');
    expect(trucoClosedEnvido('truco_neg', 3)).toBe(true);
  });
});

describe('1x1: Envido primeiro, depois o Truco', () => {
  it('quem responde ao 1º Truco pede Envido, vai até o fim e a pergunta do Truco volta', () => {
    const s0 = semFlor();
    const mano = s0.turn, pe = other(mano);
    const truco = callTruco(s0, mano);
    expect(truco).toMatchObject({ phase: 'truco_neg', turn: pe });
    // quem pediu o Truco não pede Envido enquanto espera
    expect(() => callEnvido(truco, mano, 'envido')).toThrow(GameRuleError);
    const envido = callEnvido(truco, pe, 'envido');
    expect(envido).toMatchObject({ phase: 'envido_neg', trucoPendingEnvido: true, turn: mano, envidoCaller: pe });
    // quem pediu o Truco pode subir o Envido (envido-envido) e o outro responde
    const subiu = callEnvido(envido, mano, 'envido2');
    expect(subiu).toMatchObject({ phase: 'envido_neg', turn: pe, envidoBet: 4 });
    const { state: resolvido } = acceptEnvido(subiu, pe);
    expect(resolvido).toMatchObject({ phase: 'truco_neg', turn: pe, trucoPendingEnvido: false, envidoResolved: true });
    // volta a pergunta do Truco; aceitar devolve a vez a quem pediu, e o Envido não volta
    const aceito = acceptTruco(resolvido, pe);
    expect(aceito).toMatchObject({ phase: 'playing', turn: mano, trucoLevel: 2 });
    expect(() => callEnvido(aceito, mano, 'envido')).toThrow(GameRuleError);
  });

  it('Envido recusado durante o Truco pendente: pontos para quem pediu e volta o Truco', () => {
    const s0 = semFlor();
    const mano = s0.turn, pe = other(mano);
    const envido = callEnvido(callTruco(s0, mano), pe, 'real_envido');
    const { state, points } = refuseEnvido(envido, mano);
    expect(points).toBe(1);
    expect(state).toMatchObject({ phase: 'truco_neg', turn: pe, trucoPendingEnvido: false });
    expect(state.score[pe]).toBe(1);
  });

  it('quem já jogou a carta abriu mão: A joga sem pedir nada, B pede Truco, A não pede Envido', () => {
    const s0 = semFlor();
    const a = s0.turn, b = other(a);
    const jogou = playCard(s0, a, s0.hands[a][0].id).state;
    const truco = callTruco(jogou, b);
    expect(truco).toMatchObject({ phase: 'truco_neg', turn: a });
    expect(() => callEnvido(truco, a, 'envido')).toThrow('Envido is no longer available after the first card');
  });
});

describe.each(['2v2', '3v3'] as const)('equipes %s', mode => {
  it('Truco aceito fecha o Envido para todos os jogadores', () => {
    const s0 = equipesSemFlor(mode);
    const caller = s0.turn;
    const pedido = callTeamTruco(s0, caller);
    const aceito = acceptTeamTruco(pedido, pedido.turn);
    expect(aceito.phase).toBe('playing');
    for (const p of aceito.playerOrder) {
      expect(() => callTeamEnvido({ ...aceito, turn: p }, p, 'envido')).toThrow(GameRuleError);
    }
  });

  it('Retruco pendente: Envido fechado para quem responde', () => {
    const s0 = equipesSemFlor(mode);
    const pedido = callTeamTruco(s0, s0.turn);
    const retruco = raiseTeamTruco(pedido, pedido.turn);
    expect(() => callTeamEnvido(retruco, retruco.turn, 'envido')).toThrow(GameRuleError);
  });

  it('quem responde ao 1º Truco pede Envido, e depois volta o Truco', () => {
    const s0 = equipesSemFlor(mode);
    const caller = s0.turn;
    const pedido = callTeamTruco(s0, caller);
    const responder = pedido.turn;
    expect(() => callTeamEnvido(pedido, caller, 'envido')).toThrow(GameRuleError); // equipe que pediu o Truco
    const envido = callTeamEnvido(pedido, responder, 'envido');
    expect(envido).toMatchObject({ phase: 'envido_neg', trucoPendingEnvido: true });
    const refusal = refuseTeamEnvido(envido, envido.turn);
    expect(refusal.state).toMatchObject({ phase: 'truco_neg', trucoPendingEnvido: false, envidoResolved: true });
    expect(refusal.state.turn).toBe(responder);
    const aceito = acceptTeamTruco(refusal.state, refusal.state.turn);
    expect(aceito).toMatchObject({ phase: 'playing', trucoLevel: 2 });
    expect(() => callTeamEnvido({ ...aceito, turn: aceito.turn }, aceito.turn, 'envido')).toThrow(GameRuleError);
  });

  it('quem já jogou a própria carta não pede Envido ao responder ao Truco', () => {
    const s0 = equipesSemFlor(mode);
    const a = s0.turn;
    const jogou = playTeamCard(s0, a, s0.hands[a][0].id).state;
    const pedido = callTeamTruco(jogou, jogou.turn);
    // um adversário do que pediu, mas que já jogou, não consegue: procura quem da equipe que responde já jogou
    const jaJogou = pedido.playerOrder.filter(p => pedido.teams[p] !== pedido.teams[pedido.trucoCaller!] && pedido.playedFirst[p]);
    for (const p of jaJogou) expect(() => callTeamEnvido(pedido, p, 'envido')).toThrow(GameRuleError);
  });
});

describe('1x1: casos de borda do Envido sob o Truco pendente', () => {
  it('Flor que encobre o Envido (mão com Flor, pé sem): volta a pergunta do Truco ao pé, sem Envido', () => {
    const s0 = maoDoMotor(s => s.hasFlor[s.turn] && !s.hasFlor[other(s.turn)]);
    const mano = s0.turn, pe = other(mano);
    const envido = callEnvido(callTruco(s0, mano), pe, 'envido');
    const flor = callFlor(envido, mano, 'flor'); // direta: o pé não tem Flor, os 3 pontos saem na hora
    expect(flor).toMatchObject({ phase: 'truco_neg', turn: pe, envidoResolved: true, trucoPendingEnvido: false });
    expect(flor.envidoChain).toEqual([]);
    const aceito = acceptTruco(flor, pe);
    expect(aceito).toMatchObject({ phase: 'playing', turn: mano });
  });

  it('Envido recusado que fecha a partida não restaura o Truco', () => {
    const s0 = semFlor();
    const mano = s0.turn, pe = other(mano);
    const quase: GameState = { ...s0, score: { ...s0.score, [pe]: s0.target - 1 } };
    const envido = callEnvido(callTruco(quase, mano), pe, 'envido');
    const { state, gameWinner } = refuseEnvido(envido, mano);
    expect(gameWinner).toBe(pe);
    expect(state.phase).toBe('game_over');
  });

  it('reset: a mão nova começa sem Envido pendente sob Truco', () => {
    const s0 = semFlor();
    const envido = callEnvido(callTruco(s0, s0.turn), other(s0.turn), 'envido');
    expect(envido.trucoPendingEnvido).toBe(true);
    expect(dealHand(envido, makeDeckSeeded(7)).trucoPendingEnvido).toBe(false);
  });
});

describe.each(['2v2', '3v3'] as const)('equipes %s: Envido sob o Truco pendente', mode => {
  it('aceite do Envido devolve a pergunta do Truco, e subir o Envido continua permitido', () => {
    const s0 = equipesSemFlor(mode);
    const pedido = callTeamTruco(s0, s0.turn);
    const responder = pedido.turn;
    const envido = callTeamEnvido(pedido, responder, 'envido');
    const subiu = callTeamEnvido(envido, envido.turn, 'real_envido'); // quem pediu o Truco sobe
    expect(subiu).toMatchObject({ phase: 'envido_neg', trucoPendingEnvido: true });
    const res = acceptTeamEnvido(subiu, subiu.turn);
    expect(res.state).toMatchObject({ phase: 'truco_neg', trucoPendingEnvido: false, envidoResolved: true });
    expect(res.state.turn).toBe(pedido.turn);
    expect(acceptTeamTruco(res.state, res.state.turn)).toMatchObject({ phase: 'playing', trucoLevel: 2 });
  });

  it('a mão nova das equipes começa com trucoPendingEnvido falso', () => {
    const s0 = equipesSemFlor(mode);
    const envido = callTeamEnvido(callTeamTruco(s0, s0.turn), callTeamTruco(s0, s0.turn).turn, 'envido');
    expect(envido.trucoPendingEnvido).toBe(true);
    expect(dealTeamHand(envido, makeDeckSeeded(9)).trucoPendingEnvido).toBe(false);
    expect(createTeamGameState(mode, 1).trucoPendingEnvido).toBe(false);
  });

  it('Flor de quem pediu o Truco encobre o Envido do parceiro adversário e a pergunta do Truco volta', () => {
    // quem pediu o Truco tem Flor; a equipe que responde não tem nenhuma
    let achou = false;
    for (let seed = 1; seed < 6000 && !achou; seed++) {
      const s0 = dealTeamHand(createTeamGameState(mode, seed), makeDeckSeeded(seed));
      const caller = s0.turn;
      const pedido = callTeamTruco(s0, caller);
      const resp = pedido.playerOrder.filter(p => pedido.teams[p] !== pedido.teams[caller]);
      if (!s0.hasFlor[caller] || resp.some(p => s0.hasFlor[p])) continue;
      const envido = callTeamEnvido(pedido, pedido.turn, 'envido');
      const flor = callTeamFlor(envido, caller, 'flor');
      expect(flor.phase).toBe('truco_neg');
      expect(flor.envidoResolved).toBe(true);
      expect(flor.trucoPendingEnvido).toBe(false);
      achou = true;
    }
    expect(achou).toBe(true);
  });
});
