#!/usr/bin/env node
// Verificação no navegador: contraste de formulários, modais e chave de torneio;
// erro de cadastro legível; nome do personagem nas mensagens da mesa; avisos que não
// cobrem os botões de decisão. Cria uma conta de teste descartável (@teste.invalid).
//
// Uso: BASE_URL=http://localhost:3001/ node scripts/e2e-contraste-mensagens.cjs
//      (TEMA=escuro para rodar com o modo escuro ligado)
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://localhost:3001/';
const failures = [];
const check = (ok, msg) => { console.log(`${ok ? 'OK  ' : 'FALHA'} ${msg}`); if (!ok) failures.push(msg); };

// Texto visível com contraste abaixo do mínimo, dentro de `root`.
// minText: texto comum. Campos de digitação usam 4,5:1.
function lowContrast({ rootSelector, minText }) {
  const parse = s => { const m = String(s).match(/rgba?\(([^)]+)\)/); if (!m) return null; const p = m[1].split(',').map(Number); return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 }; };
  const lum = c => { const f = v => { v /= 255; return v <= .03928 ? v / 12.92 : Math.pow((v + .055) / 1.055, 2.4); }; return .2126 * f(c.r) + .7152 * f(c.g) + .0722 * f(c.b); };
  const blend = (t, b) => ({ r: t.r * t.a + b.r * (1 - t.a), g: t.g * t.a + b.g * (1 - t.a), b: t.b * t.a + b.b * (1 - t.a), a: 1 });
  const bgOf = el => {
    const layers = [];
    for (let e = el; e; e = e.parentElement) {
      const cs = getComputedStyle(e);
      let c = parse(cs.backgroundColor);
      if ((!c || c.a === 0) && cs.backgroundImage.includes('gradient')) c = parse(cs.backgroundImage);
      if (c && c.a > 0) { layers.push(c); if (c.a >= .95) break; }
    }
    let base = { r: 26, g: 14, b: 6, a: 1 };
    for (let i = layers.length - 1; i >= 0; i--) base = blend(layers[i], base);
    return base;
  };
  const ratio = (fg, bg) => { const a = lum(fg), b = lum(bg); return (Math.max(a, b) + .05) / (Math.min(a, b) + .05); };
  const out = [];
  document.querySelectorAll(rootSelector).forEach(root => {
    if (!root.offsetParent && getComputedStyle(root).position !== 'fixed') return;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const seen = new Set();
    while (walker.nextNode()) {
      const el = walker.currentNode.parentElement; const txt = walker.currentNode.textContent.trim();
      if (!el || txt.length < 2 || seen.has(el)) continue; seen.add(el);
      const r = el.getBoundingClientRect(); if (r.width < 2 || r.height < 2) continue;
      if (['OPTION', 'SCRIPT', 'STYLE'].includes(el.tagName)) continue;
      let op = 1; for (let e = el; e; e = e.parentElement) op *= parseFloat(getComputedStyle(e).opacity); if (op < .3) continue;
      const bg = bgOf(el); const fg = blend({ ...parse(getComputedStyle(el).color), a: op }, bg);
      const v = ratio(fg, bg); if (v < minText) out.push(`${v.toFixed(2)} "${txt.slice(0, 30)}"`);
    }
    root.querySelectorAll('input,textarea').forEach(el => {
      if (!el.offsetParent) return; const bg = bgOf(el); const v = ratio(blend(parse(getComputedStyle(el).color), bg), bg);
      if (v < 4.5) out.push(`${v.toFixed(2)} [campo #${el.id}]`);
    });
  });
  return out;
}

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const pageErrors = [];
  page.on('pageerror', e => pageErrors.push(e.message));
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  // TEMA=escuro repete tudo com o modo escuro das configurações ligado.
  if (process.env.TEMA === 'escuro') {
    await page.evaluate(() => localStorage.setItem('truco_dark', '1'));
    await page.reload({ waitUntil: 'domcontentloaded' });
  }
  await page.waitForTimeout(2500);
  console.log(`Tema: ${process.env.TEMA === 'escuro' ? 'escuro' : 'claro'}`);

  // 1. Contraste de todos os modais estáticos e das telas de conta.
  const modalIds = await page.evaluate(() => [...document.querySelectorAll('.modal[id]')].map(m => m.id));
  for (const id of modalIds) {
    await page.evaluate(id => { document.querySelectorAll('.modal').forEach(m => m.classList.add('hidden')); document.getElementById(id).classList.remove('hidden'); }, id);
    const screens = id === 'm-auth' ? await page.evaluate(() => [...document.querySelectorAll('#m-auth .la-screen')].map(s => s.id)) : [null];
    for (const s of screens) {
      if (s) await page.evaluate(s => document.querySelectorAll('#m-auth .la-screen').forEach(x => x.classList.toggle('hidden', x.id !== s)), s);
      const bad = await page.evaluate(lowContrast, { rootSelector: `#${id} .sheet`, minText: 3 });
      check(bad.length === 0, `contraste do modal ${id}${s ? ' / ' + s : ''}${bad.length ? ': ' + bad.slice(0, 4).join('; ') : ''}`);
    }
  }
  await page.evaluate(() => document.querySelectorAll('.modal').forEach(m => m.classList.add('hidden')));

  // 2. Erro de validação do servidor aparece como frase, não como JSON.
  await page.locator('button:visible').filter({ hasText: 'Criar conta' }).first().click();
  await page.waitForTimeout(400);
  const tag = Date.now() % 1e6;
  await page.fill('#rg-name', 'Teste Contraste');
  await page.fill('#rg-email', `teste${tag}@semponto`);
  await page.fill('#rg-password', 'senhaforte123');
  await page.fill('#rg-password-confirm', 'senhaforte123');
  await page.locator('#rg-submit').click();
  await page.waitForTimeout(1500);
  const regError = (await page.locator('#rg-error').innerText()).trim();
  check(regError.length > 0 && !/^[\[{]/.test(regError) && !regError.includes('"code"'), `erro de cadastro legível: "${regError.slice(0, 80)}"`);

  // Cadastro válido para seguir logado.
  await page.fill('#rg-email', `contraste-${tag}@teste.invalid`);
  await page.locator('#rg-submit').click();
  await page.waitForTimeout(2200);
  await page.evaluate(() => document.querySelectorAll('.modal').forEach(m => m.classList.add('hidden')));

  // 3. Chave de torneio e trilha dos Piquetes.
  await page.getByText('Torneio dos Piquetes', { exact: true }).first().click();
  await page.waitForTimeout(1200);
  const iniciar = page.locator('button:visible').filter({ hasText: 'Iniciar Torneio' }).first();
  if (await iniciar.count()) { await iniciar.click(); await page.waitForTimeout(1200); }
  await page.evaluate(() => { document.querySelectorAll('.modal').forEach(m => m.classList.add('hidden')); if (typeof show === 'function') show('tournament-scr'); });
  await page.waitForTimeout(500);
  const piq = await page.evaluate(lowContrast, { rootSelector: '#tournament-scr', minText: 3 });
  check(piq.length <= 1, `contraste da trilha dos Piquetes (só o cartão bloqueado pode ficar esmaecido)${piq.length ? ': ' + piq.join('; ') : ''}`);
  await page.locator('button:visible').filter({ hasText: 'Bracket' }).first().click().catch(() => {});
  await page.waitForTimeout(600);
  await page.locator('button:visible').filter({ hasText: '4 jogadores' }).first().click().catch(() => {});
  await page.locator('button:visible').filter({ hasText: 'Criar Torneio' }).first().click().catch(() => {});
  await page.waitForTimeout(1500);
  const cards = await page.locator('.match-card:visible').count();
  const bk = await page.evaluate(lowContrast, { rootSelector: '.match-card', minText: 3 });
  check(cards > 0 && bk.length === 0, `contraste da chave (${cards} confrontos)${bk.length ? ': ' + bk.join('; ') : ''}`);

  // 4. Tela final online legível.
  await page.evaluate(() => showOnlineGameOver(false, { score: { p1: 8, p2: 12 } }));
  const fim = await page.evaluate(lowContrast, { rootSelector: '#m-online-gameover .sheet', minText: 3 });
  check(fim.length === 0, `contraste da tela final online${fim.length ? ': ' + fim.join('; ') : ''}`);
  await page.evaluate(() => closeOnlineModal('m-online-gameover'));

  // 5. Aviso rápido não cobre a folha do modal de Truco.
  await page.evaluate(() => { openModal('m-truco'); toast('Teste fez 1 ponto(s)', 'lose', 5000); });
  await page.waitForTimeout(300);
  const pos = await page.evaluate(() => ({ t: document.getElementById('toast').getBoundingClientRect().toJSON(), s: document.querySelector('#m-truco .sheet').getBoundingClientRect().toJSON() }));
  check(pos.t.bottom <= pos.s.top, `aviso acima da folha do Truco (aviso termina em ${Math.round(pos.t.bottom)}px, folha começa em ${Math.round(pos.s.top)}px)`);

  // 6. Guia da primeira partida some enquanto o modal está aberto e volta depois.
  await page.evaluate(() => { localStorage.removeItem('truco_ob_done'); startOnboarding(); });
  const obWithModal = await page.evaluate(() => getComputedStyle(document.getElementById('ob-overlay')).display);
  await page.evaluate(() => closeModal('m-truco'));
  const obAfter = await page.evaluate(() => getComputedStyle(document.getElementById('ob-overlay')).display);
  check(obWithModal === 'none' && obAfter !== 'none', `guia escondido com modal aberto (${obWithModal}) e de volta depois (${obAfter})`);
  await page.evaluate(() => skipOnboarding());
  const toastBottom = await page.evaluate(() => { toast('Teste', 'info'); return getComputedStyle(document.getElementById('toast')).bottom; });
  check(toastBottom !== 'auto', `aviso volta para baixo sem modal aberto (bottom=${toastBottom})`);

  // 7. Partida contra a Prenda: as mensagens usam o nome do personagem.
  const said = [];
  await page.exposeFunction('__said', s => said.push(String(s)));
  await page.evaluate(() => {
    for (const fn of ['setPh', 'toast', 'addHist']) {
      const orig = window[fn];
      window[fn] = function (...args) { try { window.__said(args[0]); } catch (_) {} return orig.apply(this, args); };
    }
    const prenda = window.__TRUCO_OFFLINE_GAME.CHARS.find(c => c.id === 'prenda');
    startGame(prenda); show('game');
  });
  const t0 = Date.now();
  while (Date.now() - t0 < 45000 && said.filter(s => /Prenda/.test(s)).length < 3) {
    await page.locator('#m-truco .mb, #m-envido .mb, #m-flor .mb').filter({ hasText: /Quero|Aceit/ }).first().click({ timeout: 300 }).catch(() => {});
    const card = page.locator('#p-hand .hc:visible').first();
    if (await card.count()) await card.click({ timeout: 500 }).catch(() => {});
    await page.waitForTimeout(700);
  }
  const prendaMsgs = said.filter(s => /Prenda/.test(s));
  check(!said.some(s => /Bagual/.test(s)), `nenhuma mensagem com "Bagual" (${said.length} mensagens)`);
  check(prendaMsgs.length > 0, `mensagens com o nome da Prenda: ${prendaMsgs.slice(0, 3).join(' | ')}`);

  check(pageErrors.length === 0, `sem erro de JavaScript${pageErrors.length ? ': ' + pageErrors.join('; ') : ''}`);
  await browser.close();
  console.log(failures.length ? `\n${failures.length} verificação(ões) falharam.` : '\nTodas as verificações passaram.');
  process.exit(failures.length ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
