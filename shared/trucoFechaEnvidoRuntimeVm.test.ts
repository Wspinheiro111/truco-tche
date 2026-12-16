import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { assertEnvidoIntent, makeDeckSeeded } from './gameEngine';
import {
  acceptTeamTruco, callTeamTruco, createTeamGameState, dealTeamHand, getTeamPlayerView, playTeamCard, raiseTeamTruco,
  type TeamGameState, type TeamMode, type TeamPlayer,
} from './teamGameEngine';

// P2-076-R3-01 / P3-076-02: executa as funções REAIS do runtime (vm + DOM mínimo) para provar o ciclo de vida do seletor
// de Envido e a barra de resposta ao Truco com o botão Envido. Padrão dos outros testes de cliente do projeto.
const runtime = readFileSync(resolve(process.cwd(), 'client/public/game-runtime.js'), 'utf8');

function extractFunction(name: string): string {
  const start = runtime.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`Função ${name} não encontrada no runtime`);
  const open = runtime.indexOf('{', runtime.indexOf(')', start));
  let depth = 0;
  for (let i = open; i < runtime.length; i += 1) {
    if (runtime[i] === '{') depth += 1;
    else if (runtime[i] === '}') { depth -= 1; if (depth === 0) return runtime.slice(start, i + 1); }
  }
  throw new Error(`Função ${name} sem fechamento`);
}

type FakeEl = { id?: string; className?: string; textContent?: string; children: FakeEl[]; onclick?: () => void;
  append: (...c: FakeEl[]) => void; replaceChildren: (...c: FakeEl[]) => void; setAttribute: (k: string, v: string) => void;
  remove: () => void; type?: string };

function makeSandbox(initial?: Record<string, unknown>) {
  const registry = new Map<string, FakeEl>();
  const makeEl = (): FakeEl => {
    const el: FakeEl = {
      children: [],
      append(...c) { el.children.push(...c); },
      replaceChildren(...c) { el.children = [...c]; },
      setAttribute() {},
      remove() { if (el.id) registry.delete(el.id); },
    };
    return el;
  };
  const document = {
    createElement: () => makeEl(),
    getElementById: (id: string) => registry.get(id) ?? null,
    body: {
      insertAdjacentHTML: (_pos: string, html: string) => {
        const m = /id="([^"]+)"/.exec(html);
        if (m) { const el = makeEl(); el.id = m[1]; registry.set(m[1], el); }
      },
    },
  };
  const emitted: Array<{ type: string; payload: unknown; cb: (r: unknown) => void }> = [];
  const sandbox: Record<string, unknown> = {
    document, registry, emitted,
    onlineNavigationGen: 1,
    currentSocketUserId: () => 7,
    sioRoom: 'R1',
    sioGameState: initial ?? { roomCode: 'R1', handMano: 'p1', vira: { id: '4-oros' }, phase: 'truco_neg', trucoCaller: 'p1', trucoLevel: 2, envidoCaller: null, envidoChain: [], florCaller: null, florChain: [], canEnvido: true },
    toast: vi.fn(),
    syncOnlineStateNow: vi.fn(),
    renderOnlineGame: vi.fn(),
    emitOnlineGameplayAction: (type: string, payload: unknown, cb: (r: unknown) => void) => { emitted.push({ type, payload, cb }); },
    TT_TN: { 2: 'Truco', 3: 'Retruco', 4: 'Vale quatro' },
    TT_TP: { 1: 1, 2: 2, 3: 3, 4: 4 },
    respondToOnlineBid: vi.fn(),
    answerOnlineWithFlor: vi.fn(),
  };
  sandbox.window = sandbox;
  const ctx = vm.createContext(sandbox);
  const code = [
    'let ONLINE_ENVIDO_PICK = null;',
    ...['onlineHandRef', 'onlineNegotiationKey', 'onlineAnswerContext', 'onlineAnswerContextValid', 'onlineEnvidoPickStale',
      'closeStaleEnvidoPicker', 'openOnlineEnvidoPicker', 'requestOnlineEnvido', 'closeOnlineModal', 'setOnlineBtnLabel',
      'renderOnlineTrucoAnswer', 'onlineCanOpenEnvido', 'normalizeTeamStateForTable', 'onlineCanAnswerFlor'].map(extractFunction),
  ].join('\n');
  vm.runInContext(code, ctx);
  const run = (src: string) => vm.runInContext(src, ctx);
  const state = () => sandbox.sioGameState as Record<string, unknown>;
  return { sandbox, run, registry, emitted, state, toast: sandbox.toast as ReturnType<typeof vi.fn>, sync: sandbox.syncOnlineStateNow as ReturnType<typeof vi.fn> };
}

describe('seletor de Envido: ciclo de vida (P2-076-R3-01)', () => {
  it('abre preso à negociação e envia quando nada mudou', () => {
    const t = makeSandbox();
    t.run('openOnlineEnvidoPicker()');
    expect(t.registry.has('m-online-envido-pick')).toBe(true);
    t.run("requestOnlineEnvido('envido')");
    expect(t.emitted).toHaveLength(1);
    expect(t.emitted[0]).toMatchObject({ type: 'call_envido', payload: { action: 'envido', intent: 'open' } });
    expect(t.registry.has('m-online-envido-pick')).toBe(false);
  });

  it('P3-076-02: a elegibilidade atual vale: sem canEnvido (vez passou, Truco aceito...) o seletor fecha e o clique não envia', () => {
    const t = makeSandbox();
    t.run('openOnlineEnvidoPicker()');
    // mesma fase e mesma cadeia, mas o servidor já não libera o Envido
    Object.assign(t.state(), { canEnvido: false });
    t.run('closeStaleEnvidoPicker(sioGameState)');
    expect(t.registry.has('m-online-envido-pick')).toBe(false);
    t.run('openOnlineEnvidoPicker()');
    t.run("requestOnlineEnvido('envido')");
    expect(t.emitted).toHaveLength(0);
    expect(t.toast).toHaveBeenCalledWith('A negociação mudou. Escolha de novo.', 'warn');
  });

  it('P2-076-R4-01: corrida com estado atrasado: o clique sai do cliente defasado e o servidor (já em envido_neg) o recusa', () => {
    const t = makeSandbox();
    t.run('openOnlineEnvidoPicker()');
    t.run("requestOnlineEnvido('real_envido')");
    expect(t.emitted).toHaveLength(1);
    const { intent } = t.emitted[0].payload as { intent: string };
    // no servidor a negociação já avançou (o parceiro abriu): a mesma ação, vista como aumento, seria aceita sem a intenção
    let serverError: string | null = null;
    try { assertEnvidoIntent('envido_neg', intent); } catch (e) { serverError = (e as Error).message; }
    expect(serverError).toBe('A negociação mudou. Escolha de novo.');
    // o ACK de erro chega com o cliente ainda na negociação de origem: avisa e não envia nada além
    t.emitted[0].cb({ error: serverError });
    expect(t.toast).toHaveBeenCalledWith('A negociação mudou. Escolha de novo.', 'warn');
    expect(t.emitted).toHaveLength(1);
  });

  it('P2-076-R4-01: o pedido para abrir sempre leva a intenção open, nunca um pedido neutro', () => {
    const t = makeSandbox();
    for (const action of ['envido', 'real_envido', 'falta_envido']) {
      t.run('openOnlineEnvidoPicker()');
      t.run(`requestOnlineEnvido('${action}')`);
    }
    expect(t.emitted.map(e => e.payload)).toEqual([
      { action: 'envido', intent: 'open' }, { action: 'real_envido', intent: 'open' }, { action: 'falta_envido', intent: 'open' },
    ]);
  });

  it('corrida entre parceiros: B1 pede Envido e A sobe; o seletor antigo de B2 fecha e nada é transmitido', () => {
    const t = makeSandbox();
    t.run('openOnlineEnvidoPicker()');
    // B1 pediu Envido, A subiu: a negociação mudou
    Object.assign(t.state(), { phase: 'envido_neg', envidoCaller: 'p1', envidoChain: ['envido', 'envido2'] });
    t.run('closeStaleEnvidoPicker(sioGameState)');
    expect(t.registry.has('m-online-envido-pick')).toBe(false);
    // mesmo que o clique chegue antes do fechamento automático: não envia
    t.run('openOnlineEnvidoPicker()');
    Object.assign(t.state(), { envidoChain: ['envido', 'envido2', 'real_envido'] });
    t.run("requestOnlineEnvido('real_envido')");
    expect(t.emitted).toHaveLength(0);
    expect(t.toast).toHaveBeenCalled();
  });

  it('seletor aberto durante a mudança de mão fecha e não envia', () => {
    const t = makeSandbox();
    t.run('openOnlineEnvidoPicker()');
    Object.assign(t.state(), { handMano: 'p2', vira: { id: '7-copas' }, phase: 'truco_neg', envidoChain: [] });
    t.run('closeStaleEnvidoPicker(sioGameState)');
    expect(t.registry.has('m-online-envido-pick')).toBe(false);
    t.run('openOnlineEnvidoPicker()');
    t.sandbox.sioRoom = 'OUTRA';
    t.run("requestOnlineEnvido('envido')");
    expect(t.emitted).toHaveLength(0);
  });

  it('sem mudança, o fechamento automático mantém o seletor aberto', () => {
    const t = makeSandbox();
    t.run('openOnlineEnvidoPicker()');
    t.run('closeStaleEnvidoPicker(sioGameState)');
    expect(t.registry.has('m-online-envido-pick')).toBe(true);
  });

  it('ACK de erro de negociação antiga é descartado; o da negociação de origem fala; o sucesso vale após avançar', () => {
    const t = makeSandbox();
    t.run('openOnlineEnvidoPicker()');
    t.run("requestOnlineEnvido('envido')");
    // a negociação avança antes do ACK de erro: sem aviso
    Object.assign(t.state(), { phase: 'envido_neg', envidoCaller: 'p2', envidoChain: ['envido'] });
    t.emitted[0].cb({ error: 'Envido unavailable' });
    expect(t.toast).not.toHaveBeenCalled();

    const u = makeSandbox();
    u.run('openOnlineEnvidoPicker()');
    u.run("requestOnlineEnvido('envido')");
    u.emitted[0].cb({ error: 'Envido unavailable' }); // mesma negociação
    expect(u.toast).toHaveBeenCalledWith('Envido unavailable', 'warn');

    const v = makeSandbox();
    v.run('openOnlineEnvidoPicker()');
    v.run("requestOnlineEnvido('envido')");
    Object.assign(v.state(), { phase: 'envido_neg', envidoCaller: 'p2', envidoChain: ['envido'] });
    v.emitted[0].cb({ ok: true }); // sucesso legítimo após o estado avançar
    expect(v.sync).toHaveBeenCalledTimes(1);

    const w = makeSandbox();
    w.run('openOnlineEnvidoPicker()');
    w.run("requestOnlineEnvido('envido')");
    w.state().handMano = 'p2'; // outra mão: o ACK antigo some
    w.state().vira = { id: '1-espadas' };
    w.emitted[0].cb({ ok: true });
    expect(w.sync).not.toHaveBeenCalled();
  });
});

describe('barra de resposta ao Truco com Envido (P2-076-R2-02)', () => {
  const labels = (actions: FakeEl) => actions.children.map(b => b.children.map(c => c.textContent).join(' '));
  function render(envidoPoints: number | null) {
    const t = makeSandbox();
    const actions = { children: [] as FakeEl[], append(...c: FakeEl[]) { this.children.push(...c); } } as unknown as FakeEl;
    (t.sandbox as Record<string, unknown>).__actions = actions;
    t.run(`renderOnlineTrucoAnswer(__actions, 2, null, null, ${envidoPoints === null ? 'null' : envidoPoints})`);
    return { t, actions };
  }

  it('mostra o botão Envido quando o servidor libera, e abre o seletor ao clicar', () => {
    const { t, actions } = render(27);
    const text = labels(actions);
    expect(text.some(s => s.startsWith('Envido'))).toBe(true);
    const btn = actions.children.find(b => b.className?.includes('sb-envido'))!;
    btn.onclick!();
    expect(t.registry.has('m-online-envido-pick')).toBe(true);
  });

  it('sem liberação do servidor (Flor própria, já jogou, Truco aceito) não há botão Envido', () => {
    const { actions } = render(null);
    expect(labels(actions).some(s => s.startsWith('Envido'))).toBe(false);
  });
});

// P2-076-R5-01 / P3-076-02: o estado que o cliente recebe nas duplas e trios é o de getTeamPlayerView + os campos do
// emitTeamGameState, SEM canEnvido (a mesa o calcula em normalizeTeamStateForTable). Estes testes usam esse estado real.
function wire(st: TeamGameState, role: TeamPlayer): Record<string, unknown> {
  const v = getTeamPlayerView(st, role);
  return { ...v, isTeamGame: true, myRole: role, currentPlayer: v.turn, roomCode: 'R1' };
}
function semFlor(mode: TeamMode): TeamGameState {
  for (let seed = 1; seed < 4000; seed += 1) {
    const s = dealTeamHand(createTeamGameState(mode, seed), makeDeckSeeded(seed));
    if (s.playerOrder.every(p => !s.hasFlor[p])) return s;
  }
  throw new Error('nenhuma mão serve');
}
const pickerStale = (t: ReturnType<typeof makeSandbox>) => {
  t.run('openOnlineEnvidoPicker()');
  t.run('closeStaleEnvidoPicker(sioGameState)');
  return !t.registry.has('m-online-envido-pick');
};

describe.each(['2v2', '3v3'] as const)('seletor de Envido com o estado real das equipes (%s) (P2-076-R5-01)', mode => {
  it('o estado de rede das equipes não traz canEnvido (a fixture é fiel)', () => {
    const st = semFlor(mode);
    expect('canEnvido' in wire(st, st.turn)).toBe(false);
  });

  it('pedido normal: quem está na vez abre o seletor, ele fica aberto e o pedido sai com a intenção open', () => {
    const st = semFlor(mode);
    const t = makeSandbox(wire(st, st.turn));
    expect(pickerStale(t)).toBe(false);
    t.run("requestOnlineEnvido('envido')");
    expect(t.emitted).toHaveLength(1);
    expect(t.emitted[0].payload).toEqual({ action: 'envido', intent: 'open' });
  });

  it('1º Truco pendente: quem responde, e o parceiro dele fora da vez pública, pedem Envido', () => {
    const st0 = semFlor(mode);
    const caller = st0.turn;
    const st = callTeamTruco(st0, caller);
    expect(st.phase).toBe('truco_neg');
    const answering = st.playerOrder.filter(p => st.teams[p] !== st.teams[caller]);
    expect(answering.length).toBeGreaterThan(1);
    for (const role of answering) {
      const t = makeSandbox(wire(st, role));
      expect(pickerStale(t)).toBe(false);
    }
    // a equipe que pediu o Truco não pede Envido
    const t = makeSandbox(wire(st, caller));
    expect(pickerStale(t)).toBe(true);
  });

  it('bloqueios: Truco aceito, Retruco pendente e quem já jogou a própria carta não abrem o seletor', () => {
    const st0 = semFlor(mode);
    const caller = st0.turn;
    const answering = callTeamTruco(st0, caller);
    const responder = answering.turn;
    const aceito = acceptTeamTruco(answering, responder);
    expect(pickerStale(makeSandbox(wire(aceito, aceito.turn)))).toBe(true);
    const retruco = raiseTeamTruco(callTeamTruco(st0, caller), st0.playerOrder.find(p => callTeamTruco(st0, caller).teams[p] !== st0.teams[caller])!);
    expect(retruco.trucoLevel).toBe(3);
    expect(pickerStale(makeSandbox(wire(retruco, retruco.turn)))).toBe(true);
    // quem já jogou a própria carta abre mão do Envido
    const jogou = playTeamCard(st0, caller, st0.hands[caller][0].id).state;
    expect(pickerStale(makeSandbox(wire(jogou, caller)))).toBe(true);
  });
});
