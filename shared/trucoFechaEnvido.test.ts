import { describe, it, expect } from 'vitest';
import { createGameState, dealHand, callTruco, acceptTruco, callEnvido, foldPoints, trucoClosedEnvido } from './gameEngine';

describe('Truco aceito antes do Envido fecha o Envido (Will, 16/12)', () => {
  it('Truco direto aceito: ninguém mais pede Envido, nem o pé', () => {
    let s: any;
    s = dealHand(createGameState()); const mano = s.turn as 'p1' | 'p2';
    const pe = mano === 'p1' ? 'p2' : 'p1';
    s = callTruco(s, mano);
    s = acceptTruco(s, pe);
    expect(() => callEnvido({ ...s, turn: mano }, mano, 'envido')).toThrow(/closed|Envido/);
    expect(() => callEnvido({ ...s, turn: pe }, pe, 'envido')).toThrow(/closed|Envido/);
    expect(foldPoints(s)).toBe(2); // piso do Truco aceito, sem chance de Envido
  });
  it('Truco ainda sem resposta não fecha; Retruco pedido sim', () => {
    expect(trucoClosedEnvido('truco_neg', 2)).toBe(false);
    expect(trucoClosedEnvido('truco_neg', 3)).toBe(true);
    expect(trucoClosedEnvido('playing', 1)).toBe(false);
    expect(trucoClosedEnvido('playing', 2)).toBe(true);
    expect(trucoClosedEnvido('envido_neg', 2)).toBe(false);
  });
});
