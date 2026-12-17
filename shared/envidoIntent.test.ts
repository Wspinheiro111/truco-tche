import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { assertEnvidoIntent, callEnvido, createGameState, dealHand, GameRuleError, makeDeckSeeded } from './gameEngine';
import { callTeamEnvido, createTeamGameState, dealTeamHand } from './teamGameEngine';

// P2-076-R4-01: um pedido de Envido para ABRIR que chega depois de a negociação já ter avançado no servidor (o cliente
// ainda não recebeu o novo estado) não pode ser lido como AUMENTO. O cliente envia a intenção e o servidor a valida na
// fase atual da sala, dentro do processamento protegido.
const read = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8');

describe('intenção do pedido de Envido (P2-076-R4-01)', () => {
  it('abrir só vale fora da negociação; subir só vale dentro dela; sem intenção segue como antes', () => {
    expect(() => assertEnvidoIntent('playing', 'open')).not.toThrow();
    expect(() => assertEnvidoIntent('truco_neg', 'open')).not.toThrow();
    expect(() => assertEnvidoIntent('envido_neg', 'raise')).not.toThrow();
    expect(() => assertEnvidoIntent('envido_neg', 'open')).toThrow(GameRuleError);
    expect(() => assertEnvidoIntent('playing', 'raise')).toThrow(GameRuleError);
    expect(() => assertEnvidoIntent('envido_neg', undefined)).not.toThrow();
    expect(() => assertEnvidoIntent('playing', null)).not.toThrow();
    expect(() => assertEnvidoIntent('playing', 'qualquer')).toThrow(/Invalid envido intent/);
  });

  it('1x1: o pedido obsoleto de abrir, com o estado já em envido_neg, é recusado e o estado fica igual', () => {
    let st = dealHand(createGameState(), makeDeckSeeded(5));
    const opener = st.turn;
    const other = opener === 'p1' ? 'p2' : 'p1';
    st = callEnvido(st, opener, 'envido');
    expect(st.phase).toBe('envido_neg');
    const before = JSON.stringify(st);
    // o outro jogador (cliente atrasado) ainda acha que pode abrir: Real Envido com intenção 'open'
    expect(() => assertEnvidoIntent(st.phase, 'open')).toThrow('A negociação mudou');
    expect(JSON.stringify(st)).toBe(before);
    // sem a intenção (o defeito antigo), a mesma ação viraria um aumento
    if (!st.hasFlor[other]) {
      const raised = callEnvido(st, other, 'real_envido');
      expect(raised.envidoChain).toEqual(['envido', 'real_envido']);
    }
    // o aumento legítimo, com intenção 'raise', continua passando
    expect(() => assertEnvidoIntent(st.phase, 'raise')).not.toThrow();
  });

  it('duplas: o mesmo para o pedido de equipe', () => {
    let st = dealTeamHand(createTeamGameState('2v2' as never), makeDeckSeeded(9) as never);
    const asker = st.turn;
    st = callTeamEnvido(st, asker, 'envido');
    expect(st.phase).toBe('envido_neg');
    expect(() => assertEnvidoIntent(st.phase, 'open')).toThrow('A negociação mudou');
    expect(() => assertEnvidoIntent(st.phase, 'raise')).not.toThrow();
  });

  it('o servidor valida a intenção nos dois caminhos e o cliente a envia (abrir e subir)', () => {
    const server = read('server/socketServer.ts');
    expect(server).toMatch(/assertEnvidoIntent\(room\.state\.phase, data\.intent\);\s*room\.state = callEnvido\(/);
    expect(server).toMatch(/case "call_envido": \{ assertEnvidoIntent\(room\.state\.phase, data\.intent\); room\.state = callTeamEnvido\(/);
    const guard = read('server/socketGuard.ts');
    expect(guard).toMatch(/call_envido: \{ required: true, validate: all\(text\("action"[^)]*\), optionalText\("intent"\)\) \}/);
    expect(guard).toMatch(/team_action: \{[^\n]*optionalText\("intent"\)/);
    const client = read(['client', 'public', 'game-runtime.js'].join('/'));
    expect(client).toContain("emitOnlineGameplayAction('call_envido', { action, intent: 'open' }");
    expect(client).toContain(`raise.event === 'call_envido' ? ",intent:'raise'" : ''`);
  });
});
