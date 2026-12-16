import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// Ganchos do cliente para a regra "Envido primeiro" (Will, 16/12), P2-076-R2-01 e P2-076-R2-02. O runtime não tem
// testes de navegador na CI; estes testes de texto fixam os ganchos e quebram se alguém os remover.
const runtime = readFileSync(resolve(__dirname, '../client/public/game-runtime.js'), 'utf8');

describe('cliente: Envido sob o Truco pendente', () => {
  it('P2-076-R2-01: a pergunta do Truco volta ao receber truco_neg depois de envido_neg (e de flor_neg)', () => {
    expect(runtime).toMatch(/sioGameState\.phase === 'flor_neg' \|\| sioGameState\.phase === 'envido_neg'\) && data\s*\n\s*&& sioGameState\.roomCode === data\.roomCode && data\.phase === 'truco_neg'/);
    expect(runtime).toMatch(/if \(backFromFlor && !document\.getElementById\('m-online-truco'\)\)/);
  });

  it('P2-076-R2-02: parceiro elegível fora da vez recebe o botão Envido (envidoOnly), com chave de barra própria', () => {
    expect(runtime).toContain("const envidoOnly = !trucoCall && !document.getElementById('m-online-envido') && Boolean(state.isTeamGame)");
    expect(runtime).toContain("(envidoOnly ? 'e' : '')");
    expect(runtime).toContain("envidoBtn.id = 'og-envido-only'");
  });

  it('ACK do pedido de Envido preso ao contexto do clique', () => {
    expect(runtime).toMatch(/const clickCtx = onlineAnswerContext\(\);[^\n]*\n\s*emitOnlineGameplayAction\('call_envido', \{ action \}, result => \{\n\s*if \(!onlineAnswerContextValid\(clickCtx\)\) return;/);
  });

  it('máquina: Truco aceito fecha o Envido do humano e da IA, e o piso de correr', () => {
    expect(runtime).toContain('function trucoClosedEnvidoMachine()');
    expect(runtime).toMatch(/!stepPending\(\)&&!trucoClosedEnvidoMachine\(\)&&TT_G\.rw\.length===0/);
    expect(runtime).toMatch(/if\(!trucoClosedEnvidoMachine\(\)&&!TT_G\.envRes/);
    expect(runtime).toMatch(/TT_G\.phase==='playing'&&!trucoClosedEnvidoMachine\(\)&&TT_G\.rw\.length===0/);
  });
});
