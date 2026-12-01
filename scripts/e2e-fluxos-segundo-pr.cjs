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

(async () => {
  const browser = await chromium.launch();
  const all = { tutorialSemConta, chaveRecarregada, saidaDaMesa, historicoSemConta, escapeDoNome };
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
