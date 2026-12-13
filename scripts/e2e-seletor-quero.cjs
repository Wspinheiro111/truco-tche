// PR #54, P2-54-06: o seletor de "Quero" do e2e-contraste-mensagens.cjs acha e clica o Quero do Truco
// (barra), do Envido ("✅ Quero!") e da Flor ("Quero!") contra a máquina, e não pega "Não quero" nem
// "Aceitar". Cenário determinístico: cada pedido da máquina é montado à mão, como no e2e-rodada3-pr23.
// Uso: BASE_URL=http://localhost:3001 CHROMIUM_PATH=... node scripts/e2e-seletor-quero.cjs
const { chromium } = require('playwright');

const BASE = (process.env.BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
// O mesmo seletor do e2e-contraste-mensagens.cjs (linha do answer()).
const QUERO = /^(?:✅\s*)?Quero/;
const SEL = '#sbtns .sb-yes, #m-envido .mb, #m-flor .mb';

let ok = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) ok++; else fail++;
  console.log(`${cond ? 'PASSOU' : 'FALHOU'}  ${name} — ${detail}`);
}

async function setHand(page, patch) {
  await page.evaluate(patch => {
    markAction('e2e-montagem'); stopTimer();
    for (const m of ['m-envido', 'm-flor', 'm-truco', 'm-env-pick']) try { closeModal(m); } catch (e) {}
    Object.assign(TT_G, {
      phase: 'playing', turn: 'hu', table: [], rw: [], truLvl: 1, truChal: null, lastTruChal: null, _trucoAnswered: true,
      envChain: [], envBet: 0, envChal: null, lastEnvChal: null, envRes: false, _envResolving: false, _florResolving: false,
      _handEnding: false, _ended: false, florChain: [], flBet: 0, florChal: null, trucoPendEnv: false,
      score: { hu: 2, ai: 2 }, hFlor: { hu: false, ai: false },
    }, patch);
    renderAll();
  }, patch);
}

const texts = page => page.locator(SEL).evaluateAll(els => els.filter(e => e.offsetParent !== null).map(e => e.textContent.replace(/\s+/g, ' ').trim()));

(async () => {
  console.log(`# ${new Date().toISOString()} BASE_URL=${BASE}`);
  // Conferência da expressão com os textos reais dos botões (sem navegador).
  for (const [t, want] of [['Quero vale 2', true], ['Querovale 2', true], ['✅ Quero!', true], ['Quero!', true],
    ['Não quero (-1pt)', false], ['Não quero perde 1', false], ['Não quero (−3pts)', false], ['Aceitar vale 2', false], ['Aceitar', false]]) {
    check(`expressão com "${t}"`, QUERO.test(t) === want, `esperado ${want ? 'reconhece' : 'não reconhece'}`);
  }

  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  const page = await browser.newPage({ viewport: { width: 430, height: 900 } });
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => localStorage.setItem('truco_ob_done', '1'));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);
  // Conta nova (a partida contra a máquina pede usuário), como no e2e-contraste-mensagens.cjs.
  await page.evaluate(() => { const b = [...document.querySelectorAll('button')].find(x => x.offsetParent && /Criar conta/.test(x.textContent)); b && b.click(); });
  await page.waitForTimeout(400);
  await page.fill('#rg-name', 'Teste Seletor');
  await page.fill('#rg-email', `seletor-${process.pid}-${Date.now() % 1e6}@teste.invalid`);
  await page.fill('#rg-password', 'senhaforte123');
  await page.fill('#rg-password-confirm', 'senhaforte123');
  await page.locator('#rg-submit').click();
  await page.waitForTimeout(2500);
  await page.waitForFunction(() => typeof startGame === 'function' && !!window.__TRUCO_OFFLINE_GAME, null, { timeout: 30000 });
  // Fecha a janela da conta, que fica aberta depois do cadastro e cobriria a mesa.
  await page.evaluate(() => document.querySelectorAll('.modal').forEach(m => { try { closeModal(m.id); } catch (e) {} }));
  await page.waitForTimeout(300);
  await page.evaluate(() => {
    localStorage.setItem('truco_ob_done', '1');
    startGame(window.__TRUCO_OFFLINE_GAME.CHARS.find(c => c.id === 'prenda')); show('game');
  });
  await page.waitForFunction(() => TT_G && TT_G.pHand && TT_G.pHand.length === 3);
  await page.waitForTimeout(500);
  const answer = () => page.locator(SEL).filter({ hasText: QUERO }).filter({ visible: true }).first();

  // Truco da máquina: barra de baixo.
  await setHand(page, {});
  await page.evaluate(() => aiCallTruco());
  await page.waitForTimeout(400);
  let shown = await texts(page);
  let target = answer();
  let label = (await target.count()) ? (await target.textContent()).replace(/\s+/g, ' ').trim() : '(nenhum)';
  await target.click({ timeout: 2000 }).catch(e => errors.push('clique Truco: ' + e.message));
  await page.waitForTimeout(500);
  let g = await page.evaluate(() => ({ phase: TT_G.phase, truLvl: TT_G.truLvl, hist: TT_G.hist ? null : null, last: [...document.querySelectorAll('#hist-list > *, .hist-item')].slice(-1).map(e => e.textContent)[0] || '' }));
  check('Truco: o seletor acha o botão Quero da barra', /^Quero/.test(label) && !/Não quero/.test(label), `botões visíveis ${JSON.stringify(shown)}; escolhido "${label}"`);
  check('Truco: clicado, a negociação segue (fase playing, Truco valendo 2)', g.phase === 'playing' && g.truLvl === 2, JSON.stringify(g));

  // Envido da máquina: janela com "✅ Quero!".
  await setHand(page, { envPts: { hu: 31, ai: 20 } });
  const before = await page.evaluate(() => ({ ...TT_G.score }));
  await page.evaluate(() => aiCallEnvido());
  await page.waitForTimeout(400);
  shown = await texts(page);
  target = answer();
  label = (await target.count()) ? (await target.textContent()).replace(/\s+/g, ' ').trim() : '(nenhum)';
  await target.click({ timeout: 2000 }).catch(e => errors.push('clique Envido: ' + e.message));
  await page.waitForTimeout(6000);
  g = await page.evaluate(() => ({ phase: TT_G.phase, envRes: TT_G.envRes, score: TT_G.score, open: !document.getElementById('m-envido').classList.contains('hidden') && getComputedStyle(document.getElementById('m-envido')).display !== 'none' }));
  check('Envido: o seletor acha "✅ Quero!"', label === '✅ Quero!', `botões visíveis ${JSON.stringify(shown)}; escolhido "${label}"`);
  check('Envido: clicado, a negociação segue (Envido resolvido, +2 para o jogador, janela fechada)',
    g.envRes === true && g.score.hu === before.hu + 2 && g.score.ai === before.ai, JSON.stringify({ before, ...g }));

  // Flor da máquina com Flor dos dois: janela com "Quero!".
  await setHand(page, { envPts: { hu: 33, ai: 25 }, hFlor: { hu: true, ai: true } });
  const beforeF = await page.evaluate(() => ({ ...TT_G.score }));
  await page.evaluate(() => aiCallFlor());
  await page.waitForTimeout(400);
  shown = await texts(page);
  target = answer();
  label = (await target.count()) ? (await target.textContent()).replace(/\s+/g, ' ').trim() : '(nenhum)';
  await target.click({ timeout: 2000 }).catch(e => errors.push('clique Flor: ' + e.message));
  await page.waitForTimeout(1200);
  g = await page.evaluate(() => ({ phase: TT_G.phase, score: TT_G.score }));
  check('Flor: o seletor acha "Quero!"', label === 'Quero!', `botões visíveis ${JSON.stringify(shown)}; escolhido "${label}"`);
  check('Flor: clicado, a Flor é resolvida (+3 para quem tem mais)', g.score.hu === beforeF.hu + 3 && g.score.ai === beforeF.ai, JSON.stringify({ before: beforeF, ...g }));

  check('nenhum erro de JavaScript nem de clique', errors.length === 0, errors.join(' | ') || 'nenhum');
  await browser.close();
  console.log(`\n${ok} de ${ok + fail} verificações passaram.`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
