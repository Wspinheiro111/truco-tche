#!/usr/bin/env node
/*
 * Teste de navegador dos fluxos do segundo PR:
 *  1. Tutorial sem conta: abre o login, e não uma mesa vazia.
 *  2. Chave do Torneio entre Humanos: continua na tela depois de recarregar a página.
 *  3. Quem sai da mesa online vê o resultado, e o adversário também.
 *  4. Histórico único: partidas contra a máquina e online na mesma lista.
 *  5. Nome do personagem com escape nas mensagens da mesa (histórico em innerHTML).
 *
 * Uso: BASE_URL=http://localhost:3001 node scripts/e2e-fluxos-segundo-pr.cjs
 * Precisa do servidor com banco (cria contas de teste com e-mail aleatório).
 * Sai com código 1 se alguma verificação falhar.
 */
const { chromium } = require('playwright');

const BASE_URL = process.env.BASE_URL || 'http://localhost:3001';
const SO = process.env.SO ? process.env.SO.split(',') : null; // rodar só algumas verificações
const results = [];
const jsErrors = [];

function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASSOU' : 'FALHOU'}  ${name}${detail ? ' — ' + detail : ''}`);
}

async function newPage(browser, label) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  page.on('pageerror', e => jsErrors.push(`${label}: ${e.message}`));
  await page.goto(BASE_URL, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => typeof window.trpcMutation === 'function' && typeof window.saveLocalUser === 'function');
  return { context, page };
}

async function register(page, prefix) {
  const tag = Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  const user = await page.evaluate(async ({ prefix, tag }) => {
    const res = await window.trpcMutation('localAuth.register', {
      name: `${prefix} ${tag.slice(-4)}`,
      email: `${prefix.toLowerCase()}-${tag}@teste.local`,
      password: 'senha-de-teste-123',
    });
    window.saveLocalUser(res.user);
    return res.user;
  }, { prefix, tag });
  return user;
}

const modalOpen = (page, id) => page.evaluate(id => {
  const el = document.getElementById(id);
  return !!el && !el.classList.contains('hidden') && getComputedStyle(el).display !== 'none';
}, id);
const screenOn = (page, id) => page.evaluate(id => document.getElementById(id)?.classList.contains('on'), id);

async function tutorialSemConta(browser) {
  const { context, page } = await newPage(browser, 'tutorial');
  await page.evaluate(() => localStorage.removeItem('truco_local_user'));
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForFunction(() => typeof window.trpcMutation === 'function');
  const btn = page.locator('[onclick="startGame(CHARS[0])"], [onclick^="startGame(CHARS[0]);"]').first();
  const found = await btn.count();
  check('tutorial: botão encontrado', found > 0);
  if (found) {
    await page.evaluate(() => document.querySelector('[onclick^="startGame(CHARS[0])"]').click());
    await page.waitForTimeout(500);
    const auth = await modalOpen(page, 'm-auth');
    const game = await screenOn(page, 'game');
    check('tutorial sem conta: abre o login', auth);
    check('tutorial sem conta: não abre a mesa vazia', !game, `tela da mesa ${game ? 'aberta' : 'fechada'}`);
  }
  await context.close();
}

async function chaveRecarregada(browser) {
  const { context, page } = await newPage(browser, 'chave');
  await register(page, 'Chave');
  await page.evaluate(() => { show('tourney-scr'); switchTourneyTab('bracket'); });
  await page.waitForTimeout(800);
  await page.evaluate(() => {
    document.getElementById('bracket-name-input').value = 'Chave de Teste';
    for (let i = 1; i < 4; i++) { const el = document.getElementById('bp-name-' + i); if (el) el.value = 'Peão ' + i; }
    return createBracketTournament();
  });
  await page.waitForFunction(() => document.getElementById('bracket-view-inner').style.display === 'block', null, { timeout: 10000 }).catch(() => {});
  const before = await page.evaluate(() => ({ id: BRACKET.dbId, header: document.getElementById('bracket-header-inner').innerText, main: document.getElementById('bracket-main-inner').innerText }));
  check('chave: criada e salva no servidor', !!before.id && /salvo/.test(before.header), before.header.replace(/\s+/g, ' '));

  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForFunction(() => typeof window.trpcQuery === 'function');
  await page.evaluate(() => { show('tourney-scr'); switchTourneyTab('bracket'); });
  await page.waitForFunction(() => document.getElementById('bracket-view-inner').style.display === 'block', null, { timeout: 8000 }).catch(() => {});
  const after = await page.evaluate(() => ({ id: BRACKET.dbId, view: document.getElementById('bracket-view-inner').style.display, header: document.getElementById('bracket-header-inner').innerText, main: document.getElementById('bracket-main-inner').innerText }));
  check('chave: continua na tela depois de recarregar', after.view === 'block' && after.id === before.id,
    `id antes ${before.id}, depois ${after.id}; tela ${after.view}`);
  check('chave: mesmos nomes e confrontos', after.main === before.main && /Peão 3/.test(after.main) && /Chave de Teste/.test(after.header));

  // Outra conta no mesmo aparelho não vê a chave da anterior.
  await register(page, 'Outra');
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForFunction(() => typeof window.trpcQuery === 'function');
  await page.evaluate(() => { show('tourney-scr'); switchTourneyTab('bracket'); });
  await page.waitForTimeout(1500);
  const other = await page.evaluate(() => ({ view: document.getElementById('bracket-view-inner').style.display, rounds: BRACKET.rounds.length }));
  check('chave: conta sem chave ativa fica na montagem', other.view !== 'block' && other.rounds === 0, `tela ${other.view}`);
  await context.close();
}

async function saidaDaMesa(browser) {
  const a = await newPage(browser, 'quem sai');
  const b = await newPage(browser, 'adversário');
  const userA = await register(a.page, 'Sai');
  await register(b.page, 'Fica');
  for (const p of [a.page, b.page]) {
    await p.reload({ waitUntil: 'networkidle' });
    await p.waitForFunction(() => typeof window.openOnlineLobby === 'function' || typeof openOnlineLobby === 'function');
    await p.evaluate(() => openOnlineLobby());
    await p.waitForFunction(() => typeof sioAuthenticated !== 'undefined' && sioAuthenticated, null, { timeout: 15000 });
  }
  await a.page.evaluate(() => socketCreateRoom());
  await a.page.waitForFunction(() => !!sioRoom, null, { timeout: 10000 });
  const code = await a.page.evaluate(() => sioRoom);
  await b.page.evaluate(code => joinActiveRoom(code), code);
  await a.page.waitForFunction(() => sioGameActive, null, { timeout: 15000 });
  await b.page.waitForFunction(() => sioGameActive, null, { timeout: 15000 });
  check('saída: partida online começou', true, `sala ${code}`);

  await a.page.evaluate(() => confirmLeaveOnlineMatch());
  await a.page.waitForSelector('#m-leave-online');
  await a.page.click('#m-leave-online .mb-no');
  await a.page.waitForSelector('#m-online-gameover', { timeout: 8000 }).catch(() => {});
  const leaver = await a.page.evaluate(() => ({
    modal: document.getElementById('m-online-gameover')?.innerText || '',
    lobby: document.getElementById('online-lobby').classList.contains('on'),
  }));
  check('saída: quem sai vê o resultado', /Derrota/.test(leaver.modal) && /Você saiu da mesa/.test(leaver.modal), leaver.modal.replace(/\s+/g, ' '));
  check('saída: quem sai fica no lobby atrás do resultado', leaver.lobby);
  await b.page.waitForSelector('#m-online-gameover', { timeout: 8000 }).catch(() => {});
  const stayer = await b.page.evaluate(() => document.getElementById('m-online-gameover')?.innerText || '');
  check('saída: adversário vê a vitória', /Vitória/.test(stayer) && /saída da mesa/.test(stayer), stayer.replace(/\s+/g, ' '));

  // Histórico único de quem saiu: a partida online aparece, como derrota.
  await a.page.evaluate(() => {
    const h = loadLocalHistory();
    h.unshift({ ts: Date.now() - 3600e3, charAv: '🤠', charName: 'Partida local de teste', duration: '3min', score: '12×5', result: 'win' });
    localStorage.setItem('truco_hist', JSON.stringify(h));
  });
  let online = null;
  for (let i = 0; i < 10 && !online; i++) {
    await a.page.evaluate(() => { closeOnlineModal('m-online-gameover'); show('history-scr'); renderHistory(); });
    await a.page.waitForTimeout(800);
    online = await a.page.evaluate(() => {
      const el = document.querySelector('#history-body .hist-item[data-kind="online"]');
      return el ? el.innerText : null;
    });
  }
  const local = await a.page.evaluate(() => document.querySelector('#history-body .hist-item[data-kind="ai"]')?.innerText || null);
  check('histórico: partida online de quem saiu aparece', !!online && /Derrota/.test(online) && /Online/.test(online), (online || 'nenhuma').replace(/\s+/g, ' '));
  check('histórico: partidas contra a máquina na mesma lista', !!local && /Contra a máquina/.test(local), (local || 'nenhuma').replace(/\s+/g, ' '));
  const order = await a.page.evaluate(() => [...document.querySelectorAll('#history-body .hist-item')].map(e => e.dataset.kind).join(','));
  check('histórico: mais recente primeiro', order.startsWith('online'), order);
  // Troca de conta durante a busca: a resposta da conta anterior não aparece.
  const race = await a.page.evaluate(async () => {
    const saved = window.localUser;
    renderHistory();
    window.localUser = { ...saved, id: -1 };
    await new Promise(r => setTimeout(r, 1500));
    const n = document.querySelectorAll('#history-body .hist-item[data-kind="online"]').length;
    window.localUser = saved;
    return n;
  });
  check('histórico: resposta de outra conta é descartada', race === 0, `${race} partidas online na tela`);
  // Saída da conta com o Histórico aberto: as partidas online somem.
  await a.page.evaluate(() => { show('history-scr'); renderHistory(); });
  await a.page.waitForTimeout(1200);
  const afterLogout = await a.page.evaluate(() => {
    window.saveLocalUser(null);
    return { online: document.querySelectorAll('#history-body .hist-item[data-kind="online"]').length, text: document.getElementById('history-body').innerText };
  });
  check('histórico: ao sair da conta, as partidas online somem', afterLogout.online === 0 && /Entre na sua conta/.test(afterLogout.text), `${afterLogout.online} online`);
  void userA;
  await a.context.close();
  await b.context.close();
}

async function historicoSemConta(browser) {
  const { context, page } = await newPage(browser, 'histórico sem conta');
  await page.evaluate(() => { localStorage.removeItem('truco_local_user'); window.localUser = null; show('history-scr'); renderHistory(); });
  await page.waitForTimeout(300);
  const text = await page.evaluate(() => document.getElementById('history-body').innerText);
  check('histórico sem conta: convida a entrar para ver as online', /Entre na sua conta/.test(text), text.replace(/\s+/g, ' '));
  await context.close();
}

async function escapeDoNome(browser) {
  const { context, page } = await newPage(browser, 'escape');
  await register(page, 'Escape');
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForFunction(() => typeof window.trpcQuery === 'function');
  await page.evaluate(() => { startGame(CHARS[0]); });
  await page.waitForTimeout(500);
  const out = await page.evaluate(() => {
    window.aiTurn = () => {};
    TT_G.char = { ...TT_G.char, name: 'Teste <i>&</i>' };
    const runs = [
      ['aiCallTruco', () => aiCallTruco()],
      ['aiCallEnvido', () => aiCallEnvido()],
    ];
    const got = [];
    for (const [name, fn] of runs) {
      try { fn(); } catch (e) { got.push({ name, error: e.message }); continue; }
      const hist = document.getElementById('hist');
      got.push({ name, text: hist ? hist.innerText : '', italics: hist ? hist.querySelectorAll('i').length : -1 });
    }
    return got;
  });
  for (const r of out) {
    check(`escape: ${r.name} mostra o nome literal`, !r.error && r.italics === 0 && r.text.includes('Teste <i>&</i>'), r.error || r.text.split('\n')[0]);
  }
  await context.close();
}


async function loginAs(page, user) {
  await page.evaluate(async u => {
    const res = await window.trpcMutation('localAuth.login', { email: u.email, password: 'senha-de-teste-123' });
    window.saveLocalUser(res.user);
  }, user);
}

async function createBracketUI(page, name, prefix) {
  await page.evaluate(({ name, prefix }) => {
    show('tourney-scr'); switchTourneyTab('bracket');
    if (BRACKET.rounds.length) resetBracket();
    document.getElementById('bracket-name-input').value = name;
    for (let i = 0; i < 4; i++) { const el = document.getElementById('bp-name-' + i); if (el) el.value = `${prefix}${i}`; }
    return createBracketTournament();
  }, { name, prefix });
  await page.waitForFunction(() => document.getElementById('bracket-view-inner').style.display === 'block' && BRACKET.dbId, null, { timeout: 10000 }).catch(() => {});
}

const bracketState = page => page.evaluate(() => ({
  view: document.getElementById('bracket-view-inner').style.display,
  rounds: BRACKET.rounds.length,
  main: document.getElementById('bracket-main-inner').innerText,
  header: document.getElementById('bracket-header-inner').innerText,
}));

// P2-14-01: a chave de A sai ao trocar de conta sem recarregar; a de B aparece, mesmo com busca pendente.
async function chaveTrocaDeConta(browser) {
  const { context, page } = await newPage(browser, 'chave troca de conta');
  const userA = await register(page, 'ChaveA');
  await createBracketUI(page, 'Chave de A', 'Alfa');
  const a1 = await bracketState(page);
  check('troca de conta: chave de A criada', /Alfa1/.test(a1.main));
  const userB = await register(page, 'ChaveB');
  await page.waitForTimeout(1500);
  const b0 = await bracketState(page);
  check('troca de conta: a chave de A sai ao entrar B (sem recarregar)', !/Alfa/.test(b0.main) && b0.rounds === 0 && b0.view !== 'block', `tela ${b0.view}, rodadas ${b0.rounds}`);
  await createBracketUI(page, 'Chave de B', 'Beta');
  await loginAs(page, userA);
  await page.waitForTimeout(2000);
  const a2 = await bracketState(page);
  check('troca de conta: ao voltar para A, a chave de A volta', /Alfa1/.test(a2.main) && !/Beta/.test(a2.main) && a2.view === 'block', a2.header.replace(/\s+/g, ' '));

  // Busca de A pendente quando B entra: vale a chave de B.
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForFunction(() => typeof window.trpcQuery === 'function');
  await page.route('**/api/trpc/tournament.getActive**', async route => { await new Promise(r => setTimeout(r, 2500)); await route.continue(); });
  await page.evaluate(() => { show('tourney-scr'); switchTourneyTab('bracket'); });
  await page.waitForTimeout(200);
  await loginAs(page, userB);
  await page.waitForTimeout(6000);
  const b1 = await bracketState(page);
  check('troca de conta com busca pendente: aparece a chave de B, não a de A', /Beta1/.test(b1.main) && !/Alfa/.test(b1.main) && b1.view === 'block', `tela ${b1.view}; ${b1.header.replace(/\s+/g, ' ')}`);
  await page.unroute('**/api/trpc/tournament.getActive**');
  await context.close();
}

// P2-14-02: nomes da chave (criada e restaurada) aparecem literais.
async function chaveTextoLiteral(browser) {
  const { context, page } = await newPage(browser, 'chave texto');
  await register(page, 'Literal');
  await page.evaluate(() => {
    show('tourney-scr'); switchTourneyTab('bracket');
    document.getElementById('bracket-name-input').value = '<i>Copa</i> & cia';
    const names = ['<b>Tom</b> & Jerry', 'Peão "1"', "D'Ávila", '<img src=x onerror="window.__xss=1">'];
    for (let i = 0; i < 4; i++) { const el = document.getElementById('bp-name-' + i); if (el) el.value = names[i]; }
    return createBracketTournament();
  });
  await page.waitForFunction(() => document.getElementById('bracket-view-inner').style.display === 'block' && BRACKET.dbId, null, { timeout: 10000 }).catch(() => {});
  const look = () => page.evaluate(() => {
    const root = document.getElementById('bracket-view-inner');
    return { text: root.innerText, tags: root.querySelectorAll('b,i,img').length, xss: !!window.__xss };
  });
  const created = await look();
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForFunction(() => typeof window.trpcQuery === 'function');
  await page.evaluate(() => { show('tourney-scr'); switchTourneyTab('bracket'); });
  await page.waitForFunction(() => document.getElementById('bracket-view-inner').style.display === 'block', null, { timeout: 8000 }).catch(() => {});
  const restored = await look();
  for (const [label, r] of [['criada', created], ['restaurada', restored]]) {
    check(`chave ${label}: nomes como texto literal`, r.tags === 0 && !r.xss && r.text.includes('<b>Tom</b> & Jerry') && r.text.includes('<i>Copa</i> & cia') && r.text.includes('<img src=x'),
      `${r.tags} elementos criados pelos nomes`);
  }
  await context.close();
}

// P2-14-03: login em outra aba atualiza o Histórico desta; só partidas da conta aparecem.
async function historicoOutraAba(browser) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const p1 = await context.newPage();
  p1.on('pageerror', e => jsErrors.push(`aba 1: ${e.message}`));
  await p1.goto(BASE_URL, { waitUntil: 'networkidle' });
  await p1.waitForFunction(() => typeof window.saveLocalUser === 'function');
  const userA = await register(p1, 'AbaA');
  await p1.evaluate(a => {
    const fixed = [
      { player1Id: a.id, player2Id: 900001, player1Name: a.name, player2Name: 'Adversário de A', scoreP1: 12, scoreP2: 4, winnerId: a.id, playedAt: new Date().toISOString(), mode: '1v1', durationSeconds: 300 },
      { player1Id: 900002, player2Id: 900003, player1Name: 'Fulano', player2Name: 'Partida alheia', scoreP1: 3, scoreP2: 12, winnerId: 900003, playedAt: new Date().toISOString(), mode: '1v1', durationSeconds: 200 },
    ];
    const real = window.trpcQuery;
    window.trpcQuery = (path, input) => path === 'online.matchHistory' ? Promise.resolve(fixed) : real(path, input);
    show('history-scr'); renderHistory();
  }, userA);
  await p1.waitForTimeout(800);
  const before = await p1.evaluate(() => document.getElementById('history-body').innerText);
  check('histórico: partida da conta aparece', /Adversário de A/.test(before));
  check('histórico: partida de que a conta não participou não aparece', !/Partida alheia|Fulano/.test(before), before.replace(/\s+/g, ' ').slice(0, 160));
  // Esta aba já tem a conexão em tempo real autenticada como A.
  await p1.evaluate(() => { ensureSocket(); });
  await p1.waitForFunction(() => typeof sioAuthenticated !== 'undefined' && sioAuthenticated, null, { timeout: 15000 }).catch(() => {});
  const p2 = await context.newPage();
  await p2.goto(BASE_URL, { waitUntil: 'networkidle' });
  await p2.waitForFunction(() => typeof window.saveLocalUser === 'function');
  const userB = await register(p2, 'AbaB');
  await p1.waitForTimeout(1500);
  const after = await p1.evaluate(() => ({ id: window.localUser && window.localUser.id, text: document.getElementById('history-body').innerText }));
  check('histórico: login em outra aba troca a conta desta aba', after.id === userB.id, `conta ${after.id}, esperada ${userB.id}`);
  check('histórico: login em outra aba tira as partidas da conta anterior', !/Adversário de A/.test(after.text) && !/Partida alheia/.test(after.text), after.text.replace(/\s+/g, ' ').slice(0, 120));
  // A conexão em tempo real desta aba passa a ser da conta B.
  await p1.evaluate(() => { ensureSocket(); });
  await p1.waitForFunction(() => sioAuthenticated, null, { timeout: 15000 }).catch(() => {});
  const sockName = await p1.evaluate(() => sioMyName);
  check('outra aba: a conexão em tempo real desta aba passa para a conta nova', sockName === userB.name, `conexão como "${sockName}", esperado "${userB.name}"`);
  await p2.evaluate(() => window.saveLocalUser(null));
  await p1.waitForTimeout(1000);
  const out = await p1.evaluate(() => ({ id: window.localUser, text: document.getElementById('history-body').innerText }));
  check('histórico: saída em outra aba deixa esta aba sem conta', out.id === null && /Entre na sua conta/.test(out.text));
  await context.close();
}

async function onlinePair(browser, tagA, tagB) {
  const a = await newPage(browser, tagA);
  const b = await newPage(browser, tagB);
  await register(a.page, tagA);
  await register(b.page, tagB);
  for (const p of [a.page, b.page]) {
    await p.reload({ waitUntil: 'networkidle' });
    await p.waitForFunction(() => typeof openOnlineLobby === 'function');
    await p.evaluate(() => openOnlineLobby());
    await p.waitForFunction(() => typeof sioAuthenticated !== 'undefined' && sioAuthenticated, null, { timeout: 15000 });
  }
  await a.page.evaluate(() => socketCreateRoom());
  await a.page.waitForFunction(() => !!sioRoom, null, { timeout: 10000 });
  const code = await a.page.evaluate(() => sioRoom);
  await b.page.evaluate(code => joinActiveRoom(code), code);
  await a.page.waitForFunction(() => sioGameActive, null, { timeout: 15000 });
  await b.page.waitForFunction(() => sioGameActive, null, { timeout: 15000 });
  return { a, b, code };
}
const gameOverText = page => page.evaluate(() => document.getElementById('m-online-gameover')?.innerText.replace(/\s+/g, ' ') || '');

// P2-14-04: os dois saem ao mesmo tempo; cada um vê o motivo oficial, sem contradição.
async function saidaConcorrente(browser) {
  // "lenta": as respostas dos pedidos demoram (rede lenta), e o aviso de fim chega antes delas,
  // inclusive para quem teve a saída recusada porque a partida já tinha acabado.
  for (const mode of ['simultânea', 'lenta']) {
  const { a, b } = await onlinePair(browser, 'Sai' + mode[0].toUpperCase() + 'A', 'Sai' + mode[0].toUpperCase() + 'B');
  for (const [p, slow] of [[a.page, mode === 'lenta'], [b.page, mode === 'lenta']]) {
    await p.evaluate(slow => {
      window.__leaveSent = 0;
      window.__toasts = [];
      const t = window.toast;
      window.toast = function(msg) { window.__toasts.push(String(msg)); return t.apply(this, arguments); };
      const emit = sio.emit;
      sio.emit = function(ev, ...rest) {
        if (ev === 'leave_match') {
          window.__leaveSent++;
          const cb = rest[rest.length - 1];
          if (slow && typeof cb === 'function') rest[rest.length - 1] = (...args) => setTimeout(() => cb(...args), 2000);
        }
        return emit.call(this, ev, ...rest);
      };
      confirmLeaveOnlineMatch();
    }, slow);
    await p.waitForSelector('#m-leave-online');
  }
  // Os dois pedidos saem juntos, antes que o aviso de fim de um feche o diálogo do outro.
  await Promise.all([a.page, b.page].map(p => p.evaluate(() => document.querySelector('#m-leave-online .mb-no').click())));
  await Promise.all([a.page, b.page].map(p => p.waitForSelector('#m-online-gameover', { timeout: 8000 }).catch(() => {})));
  await a.page.waitForTimeout(500);
  const ta = await gameOverText(a.page), tb = await gameOverText(b.page);
  const win = /Vitória/.test(ta) ? ta : tb, lose = /Vitória/.test(ta) ? tb : ta;
  const sent = await Promise.all([a.page, b.page].map(p => p.evaluate(() => window.__leaveSent)));
  check(`saídas (${mode}): os dois pedidos de saída foram enviados`, sent[0] === 1 && sent[1] === 1, `A ${sent[0]}, B ${sent[1]}`);
  check(`saídas (${mode}): um vê vitória e o outro derrota`, /Vitória/.test(win) && /Derrota/.test(lose), `A: ${ta} | B: ${tb}`);
  check(`saídas (${mode}): quem venceu não lê "Você saiu"`, /Vitória/.test(win) && !/Você saiu/.test(win) && /saída da mesa/.test(win), win);
  check(`saídas (${mode}): quem perdeu lê que saiu`, /Derrota/.test(lose) && /Você saiu/.test(lose), lose);
  await a.page.waitForTimeout(2500);
  const toasts = (await Promise.all([a.page, b.page].map(p => p.evaluate(() => window.__toasts)))).flat();
  check(`saídas (${mode}): nenhum aviso de falha na saída depois do fim`, !toasts.some(m => /indisponível|Não foi possível|Tente novamente/.test(m)), toasts.join(' | ').slice(0, 160));
  await a.context.close(); await b.context.close();
  }
}

// P2-14-05: a mesa é liberada logo após a confirmação, com o resultado atrasado ou sem ele.
async function saidaSemAviso(browser) {
  for (const mode of ['atrasa', 'não chega']) {
    const { a, b } = await onlinePair(browser, 'Lib' + (mode === 'atrasa' ? 'A' : 'N'), 'Fica' + (mode === 'atrasa' ? 'A' : 'N'));
    await a.page.evaluate(mode => {
      const fns = sio.listeners('game_over');
      sio.off('game_over');
      if (mode === 'atrasa') sio.on('game_over', d => setTimeout(() => fns.forEach(f => f(d)), 4000));
    }, mode);
    await a.page.evaluate(() => confirmLeaveOnlineMatch());
    await a.page.waitForSelector('#m-leave-online');
    await a.page.click('#m-leave-online .mb-no');
    await a.page.waitForFunction(() => !document.getElementById('m-leave-online'), null, { timeout: 8000 }).catch(() => {});
    await a.page.waitForTimeout(300);
    const st = await a.page.evaluate(() => ({ active: sioGameActive, room: sioRoom, saved: sessionStorage.getItem('truco_active_room'), lobby: document.getElementById('online-lobby').classList.contains('on') }));
    check(`saída com resultado que ${mode}: mesa liberada logo após a confirmação`, st.active === false && !st.room && !st.saved && st.lobby, JSON.stringify(st));
    await a.page.waitForTimeout(mode === 'atrasa' ? 5000 : 3500);
    if (mode === 'atrasa') {
      const t = await gameOverText(a.page);
      check('saída com resultado que atrasa: o resultado aparece quando chega', /Derrota/.test(t) && /Você saiu/.test(t), t);
    } else {
      const toastText = await a.page.evaluate(() => [...document.querySelectorAll('.toast, #toast, [class*="toast"]')].map(e => e.innerText).join(' | '));
      check('saída sem resultado: aviso de que saiu', /Você saiu da mesa/.test(toastText), toastText.slice(0, 120));
    }
    await a.context.close(); await b.context.close();
  }
}

// P3-14-01: o botão do Perfil reflete o Histórico unificado.
async function rotuloPerfil(browser) {
  const { context, page } = await newPage(browser, 'perfil');
  await register(page, 'Perfil');
  const labels = await page.evaluate(() => {
    show('profile-scr');
    if (typeof renderLegacyProfile === 'function') renderLegacyProfile();
    return [...document.querySelectorAll('button[onclick*="history-scr"]')].map(b => b.innerText.trim());
  });
  check('perfil: botão do Histórico diz "Histórico", não "Hist. vs IA"', labels.length > 0 && labels.every(l => !/vs IA/.test(l)) && labels.some(l => /📋 Histórico/.test(l)), labels.join(' / '));
  await context.close();
}


// P1-14-06: login e logout reais em outra aba; a conexão em tempo real desta aba nunca age
// como a conta anterior.
async function socketOutraAba(browser) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const open = async label => {
    const p = await context.newPage();
    p.on('pageerror', e => jsErrors.push(`${label}: ${e.message}`));
    await p.goto(BASE_URL, { waitUntil: 'networkidle' });
    await p.waitForFunction(() => typeof window.saveLocalUser === 'function' && typeof ensureSocket === 'function');
    return p;
  };
  const p1 = await open('aba 1');
  const userA = await register(p1, 'SockA');
  await p1.evaluate(() => { ensureSocket(); });
  await p1.waitForFunction(() => sioAuthenticated, null, { timeout: 15000 });
  const p2 = await open('aba 2');
  // Conta B existe e entra na aba 2 pelo login real do servidor.
  const userB = await register(p2, 'SockB');
  await loginAs(p2, userA);
  await loginAs(p2, userB);
  await p1.waitForTimeout(1000);
  // Próxima operação da aba 1: criar uma sala. O servidor registra o dono da sala.
  await p1.evaluate(() => { openOnlineLobby(); socketCreateRoom(); });
  await p1.waitForFunction(() => !!sioRoom, null, { timeout: 15000 }).catch(() => {});
  const code = await p1.evaluate(() => sioRoom);
  // Uma terceira conta lista as salas e lê o nome do dono que o servidor gravou.
  const p3ctx = await browser.newContext();
  const p3 = await p3ctx.newPage();
  await p3.goto(BASE_URL, { waitUntil: 'networkidle' });
  await p3.waitForFunction(() => typeof window.saveLocalUser === 'function');
  await register(p3, 'Olheiro');
  await p3.evaluate(() => { ensureSocket(); });
  await p3.waitForFunction(() => sioAuthenticated, null, { timeout: 15000 });
  const host = await p3.evaluate(code => new Promise(res => sio.emit('list_rooms', { mode: 'all', stakeTier: 'all', region: 'all' }, r => {
    const room = (r && r.rooms || []).find(x => x.code === code);
    res(room ? room.hostName : null);
  })), code);
  check('outra aba (login real): a sala criada na aba 1 fica em nome da conta nova', !!code && host === userB.name, `sala ${code}, dono no servidor "${host}", esperado "${userB.name}"`);
  await p3ctx.close();
  // Logout real (encerra a sessão no servidor) na aba 2.
  await p2.evaluate(() => window.localLogout());
  await p1.waitForTimeout(1000);
  const after = await p1.evaluate(() => ({ user: window.localUser, auth: sioAuthenticated, sock: !!sio, room: sioRoom }));
  check('outra aba (logout real): a aba 1 fica sem conta e sem conexão autenticada', after.user === null && !after.auth && !after.room, JSON.stringify(after));
  await p1.evaluate(() => socketCreateRoom());
  await p1.waitForTimeout(3000);
  const tried = await p1.evaluate(() => ({ room: sioRoom, auth: sioAuthenticated }));
  check('outra aba (logout real): a aba 1 não cria sala em nome de ninguém', !tried.room && !tried.auth, JSON.stringify(tried));
  await context.close();
}

// P2-14-01 residual: a resposta atrasada da rodada de A não muda a chave de B, e o timer
// não leva a tela de B para a chave. O título digitado por A não fica na montagem de outra conta.
async function chaveRespostaAtrasada(browser) {
  const { context, page } = await newPage(browser, 'chave resposta atrasada');
  const userA = await register(page, 'RodA');
  await createBracketUI(page, 'Chave de A', 'Alfa');
  const userB = await register(page, 'RodB');
  await createBracketUI(page, 'Chave de B', 'Beta');
  const idB = await page.evaluate(() => BRACKET.dbId);
  await loginAs(page, userA);
  await page.waitForFunction(() => /Alfa1/.test(document.getElementById('bracket-main-inner').innerText), null, { timeout: 8000 }).catch(() => {});
  // A termina uma partida da chave; a resposta do servidor fica retida 6 s.
  // A gravação chega ao servidor na hora, com a sessão de A; só a resposta fica retida.
  let gravouA = null;
  await page.route('**/api/trpc/tournament.recordMatchResult**', async route => {
    const response = await route.fetch();
    gravouA = await response.text();
    await new Promise(r => setTimeout(r, 6000));
    await route.fulfill({ response });
  });
  await page.evaluate(() => { playBracketMatch(0, 0); });
  await page.waitForTimeout(400);
  await page.evaluate(() => { window.aiTurn = () => {}; endGame('hu'); });
  await page.waitForTimeout(300);
  // B entra e a chave de B é restaurada antes da resposta de A.
  await loginAs(page, userB);
  await page.evaluate(() => { switchTourneyTab('bracket'); });
  await page.waitForFunction(() => /Beta1/.test(document.getElementById('bracket-main-inner').innerText), null, { timeout: 8000 }).catch(() => {});
  await page.evaluate(() => show('home'));
  await page.waitForTimeout(8000);
  const st = await page.evaluate(() => ({
    id: BRACKET.dbId, owner: BRACKET.ownerId,
    names: BRACKET.rounds.flatMap(r => r.matches.flatMap(m => [m.p1.name, m.p2.name])).join(','),
    header: document.getElementById('bracket-header-inner').innerText.replace(/\s+/g, ' '),
    tourneyOn: document.getElementById('tournament-scr')?.classList.contains('on'),
    homeOn: document.getElementById('home')?.classList.contains('on'),
  }));
  check('resposta atrasada de A: o servidor gravou a rodada de A e devolveu a chave de A', !!gravouA && /Alfa/.test(gravouA) && /bracketData/.test(gravouA), (gravouA || 'sem resposta').slice(0, 160));
  check('resposta atrasada de A: a chave continua sendo a de B (id, dona e confrontos)', st.id === idB && st.owner === userB.id && /Beta/.test(st.names) && !/Alfa/.test(st.names) && /Chave de B/.test(st.header), JSON.stringify(st));
  check('resposta atrasada de A: o timer de A não muda a tela de B', st.homeOn && !st.tourneyOn, `início ${st.homeOn}, chave ${st.tourneyOn}`);
  await page.unroute('**/api/trpc/tournament.recordMatchResult**');
  // Título digitado por B na montagem não fica para outra conta.
  await page.evaluate(() => { show('tournament-scr'); switchTourneyTab('bracket'); resetBracket(); document.getElementById('bracket-name-input').value = 'Título de B'; document.getElementById('bp-name-1').value = 'Digitado por B'; });
  await register(page, 'RodC');
  await page.waitForTimeout(1500);
  const form = await page.evaluate(() => ({ title: document.getElementById('bracket-name-input').value, p1: document.getElementById('bp-name-1')?.value || '' }));
  check('troca de conta: a montagem não guarda o título e os nomes da conta anterior', form.title === '' && form.p1 === '', JSON.stringify(form));
  await context.close();
}

// P2-14-05, rodada 5: a mesa seguinte termina antes de o resultado de A chegar. O resultado
// de B fica intacto (aberto ou já fechado) e nada de A aparece. Cobre criar a mesa B e entrar
// numa mesa que já existe.
async function saidaMesaSeguinteTerminada(browser) {
  const cases = [
    { name: 'mesa criada, resultado de B aberto', tag: 'CA', join: false, closeB: false },
    { name: 'mesa criada, resultado de B fechado', tag: 'CF', join: false, closeB: true },
    { name: 'mesa existente, resultado de B aberto', tag: 'JA', join: true, closeB: false },
    { name: 'mesa existente, resultado de B fechado', tag: 'JF', join: true, closeB: true },
  ];
  const DELAY = 12000; // dentro dos 15 s em que a conexão de A fica aberta
  for (const k of cases) {
    const { a, b } = await onlinePair(browser, 'Fim' + k.tag + 'A', 'Fim' + k.tag + 'B');
    // O terceiro jogador já está no lobby, autenticado.
    const c = await newPage(browser, 'terceiro');
    await register(c.page, 'FimTerc');
    await c.page.reload({ waitUntil: 'networkidle' });
    await c.page.waitForFunction(() => typeof openOnlineLobby === 'function');
    await c.page.evaluate(() => openOnlineLobby());
    await c.page.waitForFunction(() => sioAuthenticated, null, { timeout: 15000 });
    let codeB = null;
    if (k.join) {
      await c.page.evaluate(() => socketCreateRoom());
      await c.page.waitForFunction(() => !!sioRoom, null, { timeout: 8000 });
      codeB = await c.page.evaluate(() => sioRoom);
    }
    await a.page.evaluate((delay) => {
      const fns = sio.listeners('game_over');
      sio.off('game_over');
      window.__aDelivered = false;
      sio.on('game_over', d => setTimeout(() => { fns.forEach(f => f(d)); window.__aDelivered = true; }, delay));
      window.__toasts = [];
      const t = window.toast;
      window.toast = function(msg) { window.__toasts.push(String(msg)); return t.apply(this, arguments); };
    }, DELAY);
    const t0 = Date.now();
    await a.page.evaluate(() => confirmLeaveOnlineMatch());
    await a.page.waitForSelector('#m-leave-online');
    await a.page.click('#m-leave-online .mb-no');
    await a.page.waitForFunction(() => !document.getElementById('m-leave-online'), null, { timeout: 8000 }).catch(() => {});
    if (k.join) {
      await a.page.evaluate(code => joinActiveRoom(code), codeB);
    } else {
      await a.page.evaluate(() => socketCreateRoom());
      await a.page.waitForFunction(() => !!sioRoom, null, { timeout: 8000 }).catch(() => {});
      codeB = await a.page.evaluate(() => sioRoom);
      await c.page.evaluate(code => joinActiveRoom(code), codeB);
    }
    await a.page.waitForFunction(() => sioGameActive, null, { timeout: 15000 }).catch(() => {});
    // O terceiro sai de B antes de o resultado de A ser entregue.
    await c.page.evaluate(() => confirmLeaveOnlineMatch());
    await c.page.waitForSelector('#m-leave-online');
    await c.page.click('#m-leave-online .mb-no');
    await a.page.waitForFunction(() => /Vitória/.test(document.getElementById('m-online-gameover')?.innerText || ''), null, { timeout: 8000 }).catch(() => {});
    const bResult = await a.page.evaluate(() => document.getElementById('m-online-gameover')?.innerText.replace(/\s+/g, ' ') || '');
    const beforeDelivery = await a.page.evaluate(() => window.__aDelivered);
    if (k.closeB) await a.page.evaluate(() => closeOnlineModal('m-online-gameover'));
    // Espera a entrega do resultado de A.
    await a.page.waitForFunction(() => window.__aDelivered, null, { timeout: DELAY + 5000 }).catch(() => {});
    await a.page.waitForTimeout(1200);
    const st = await a.page.evaluate(() => ({ delivered: window.__aDelivered, text: document.getElementById('m-online-gameover')?.innerText.replace(/\s+/g, ' ') || '', toasts: window.__toasts.filter(m => /Você saiu/.test(m)).length }));
    check(`B termina antes do resultado de A (${k.name}): B terminou com a vitória antes da entrega`, /Vitória/.test(bResult) && beforeDelivery === false && Date.now() - t0 < 15000 + DELAY, `B: "${bResult}", entregue antes: ${beforeDelivery}`);
    const ok = k.closeB ? st.text === '' : (/Vitória/.test(st.text) && !/Derrota|Você saiu/.test(st.text));
    check(`B termina antes do resultado de A (${k.name}): depois da entrega de A, ${k.closeB ? 'nenhum resultado reaparece' : 'o resultado de B continua'} e não há aviso de A`, st.delivered && ok && st.toasts === 0, JSON.stringify(st));
    await c.context.close(); await a.context.close(); await b.context.close();
  }
}

// P3 da rodada 3: título e nomes digitados na montagem, sem chave criada, somem no logout real.
async function rascunhoLogout(browser) {
  const { context, page } = await newPage(browser, 'rascunho logout');
  await register(page, 'Rasc');
  await page.evaluate(() => {
    show('tournament-scr'); switchTourneyTab('bracket');
    document.getElementById('bracket-name-input').value = 'Título do rascunho';
    const n = document.getElementById('bp-name-1'); if (n) n.value = 'Nome do rascunho';
  });
  const before = await page.evaluate(() => ({ owner: BRACKET.ownerId ?? null, rounds: BRACKET.rounds.length }));
  await page.evaluate(() => window.localLogout());
  await page.waitForFunction(() => !window.localUser, null, { timeout: 8000 }).catch(() => {});
  await page.waitForTimeout(800);
  const form = await page.evaluate(() => ({ user: window.localUser || null, title: document.getElementById('bracket-name-input').value, p1: document.getElementById('bp-name-1')?.value || '' }));
  check('logout com rascunho da chave: título e nomes digitados somem, ainda sem conta', form.user === null && form.title === '' && form.p1 === '', JSON.stringify({ before, ...form }));
  await context.close();
}

// P2-14-05 residual: o resultado atrasado da mesa A não encerra a mesa B, seja qual for o atraso
// e mesmo com a sincronização do servidor falhando. B termina depois com o próprio resultado.
async function saidaMesaSeguinte(browser) {
  const cases = [
    { stage: 'sala de espera', tag: 'E', delay: 5000, started: false, syncFails: false },
    { stage: 'partida iniciada', tag: 'P', delay: 5000, started: true, syncFails: false },
    { stage: 'partida iniciada, aviso após 16 s', tag: 'T', delay: 16000, started: true, syncFails: false },
    { stage: 'partida iniciada, sincronização com erro', tag: 'S', delay: 5000, started: true, syncFails: true },
  ];
  for (const k of cases) {
    const { a, b } = await onlinePair(browser, 'Seg' + k.tag + 'A', 'Seg' + k.tag + 'B');
    await a.page.evaluate(({ delay, syncFails }) => {
      const fns = sio.listeners('game_over');
      sio.off('game_over');
      sio.on('game_over', d => setTimeout(() => fns.forEach(f => f(d)), delay));
      window.__toasts = [];
      const t = window.toast;
      window.toast = function(msg) { window.__toasts.push(String(msg)); return t.apply(this, arguments); };
      // Toda consulta sync_game_state, desta conexão ou das próximas, responde com o erro de
      // mesa por equipes que o servidor pode dar.
      window.__syncCalls = 0;
      if (syncFails) {
        const proto = Object.getPrototypeOf(sio);
        const emit = proto.emit;
        proto.emit = function(ev, ...args) {
          if (ev === 'sync_game_state') {
            window.__syncCalls++;
            const cb = args[args.length - 1];
            if (typeof cb === 'function') setTimeout(() => cb({ error: 'Partida por equipes indisponível' }), 10);
            return this;
          }
          return emit.call(this, ev, ...args);
        };
      }
    }, { delay: k.delay, syncFails: k.syncFails });
    await a.page.evaluate(() => confirmLeaveOnlineMatch());
    await a.page.waitForSelector('#m-leave-online');
    await a.page.click('#m-leave-online .mb-no');
    await a.page.waitForFunction(() => !document.getElementById('m-leave-online'), null, { timeout: 8000 }).catch(() => {});
    // Antes do resultado de A chegar, o jogador cria a mesa B.
    await a.page.evaluate(() => socketCreateRoom());
    await a.page.waitForFunction(() => !!sioRoom, null, { timeout: 8000 }).catch(() => {});
    const codeB = await a.page.evaluate(() => sioRoom);
    let c = null;
    if (k.started) {
      c = await newPage(browser, 'terceiro');
      await register(c.page, 'SegTerc');
      await c.page.reload({ waitUntil: 'networkidle' });
      await c.page.waitForFunction(() => typeof openOnlineLobby === 'function');
      await c.page.evaluate(() => openOnlineLobby());
      await c.page.waitForFunction(() => sioAuthenticated, null, { timeout: 15000 });
      await c.page.evaluate(code => joinActiveRoom(code), codeB);
      await a.page.waitForFunction(() => sioGameActive, null, { timeout: 15000 }).catch(() => {});
    }
    // Espera o aviso atrasado de A ser entregue (o atraso conta a partir da saída).
    await a.page.waitForTimeout(k.delay + 1500);
    const st = await a.page.evaluate(() => ({ room: sioRoom, active: sioGameActive, saved: sessionStorage.getItem('truco_active_room'), toasts: window.__toasts.filter(m => /Você saiu/.test(m)).length, resultOver: !!document.getElementById('m-online-gameover'), syncCalls: window.__syncCalls }));
    const okRoom = st.room === codeB && st.saved === codeB && (k.started ? st.active : !st.active);
    check(`resultado atrasado de A com a mesa B em ${k.stage}: B continua (sala, estado)`, okRoom, JSON.stringify({ ...st, codeB }));
    check(`resultado atrasado de A com a mesa B em ${k.stage}: nenhum aviso nem resultado de A por cima de B`, st.toasts === 0 && !st.resultOver, `${st.toasts} avisos, resultado aberto: ${st.resultOver}`);
    if (c) {
      // B termina com o próprio resultado: o terceiro sai e o jogador vence B.
      await c.page.evaluate(() => confirmLeaveOnlineMatch());
      await c.page.waitForSelector('#m-leave-online');
      await c.page.click('#m-leave-online .mb-no');
      await a.page.waitForFunction(() => !!document.getElementById('m-online-gameover'), null, { timeout: 10000 }).catch(() => {});
      await a.page.waitForTimeout(800);
      const end = await a.page.evaluate(() => ({ text: document.getElementById('m-online-gameover')?.innerText.replace(/\s+/g, ' ') || '', active: sioGameActive, room: sioRoom }));
      check(`mesa B (${k.stage}) termina com o próprio resultado: vitória do jogador, sem "Você saiu"`, /Vitória/.test(end.text) && !/Você saiu/.test(end.text) && !end.active && !end.room, JSON.stringify(end));
      await c.context.close();
    }
    await a.context.close(); await b.context.close();
  }
}

(async () => {
  const browser = await chromium.launch();
  const all = { tutorialSemConta, chaveRecarregada, saidaDaMesa, historicoSemConta, escapeDoNome,
    chaveTrocaDeConta, chaveTextoLiteral, historicoOutraAba, saidaConcorrente, saidaSemAviso, rotuloPerfil,
    socketOutraAba, chaveRespostaAtrasada, rascunhoLogout, saidaMesaSeguinte, saidaMesaSeguinteTerminada };
  for (const [name, fn] of Object.entries(all)) {
    if (SO && !SO.includes(name)) continue;
    try { await fn(browser); } catch (e) { check(`${name}: erro no teste`, false, e.message.split('\n')[0]); }
  }
  await browser.close();
  check('sem erros de JavaScript', jsErrors.length === 0, jsErrors.slice(0, 5).join(' | '));
  const failed = results.filter(r => !r.ok);
  console.log(`\n${results.length - failed.length} de ${results.length} verificações passaram.`);
  process.exit(failed.length ? 1 : 0);
})();
