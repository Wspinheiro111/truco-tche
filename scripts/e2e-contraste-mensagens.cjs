#!/usr/bin/env node
// Verificação no navegador do PR de contraste e mensagens:
//  - contraste de modais, telas de conta, chave de torneio e trilha dos Piquetes
//    (4,5:1 para texto comum, 3:1 só para texto grande; campos e placeholders a 4,5:1);
//  - erro de cadastro legível (sem JSON);
//  - nome do personagem nas mensagens da mesa, na confirmação de correr, na Flor,
//    no histórico e no replay (nenhum "bagual", sem diferenciar maiúsculas);
//  - avisos (toast) que não cobrem os botões de decisão do Truco (offline e online,
//    na barra de baixo) e das telas finais (offline e online);
//  - faixa do Truco e barra de resposta (offline e online) com os botões certos para
//    Truco, Retruco e Vale Quatro, e a faixa online cabendo com nome comprido;
//  - guia da primeira partida escondido com modal aberto e de volta depois.
// Roda nos temas claro e escuro e nas larguras 1280, 320, 390 e 430 px.
// Cria uma conta de teste descartável por tema (@teste.invalid).
//
// Uso:
//   BASE_URL=http://localhost:3001/ node scripts/e2e-contraste-mensagens.cjs
// Variáveis opcionais:
//   TEMAS=claro,escuro       temas a rodar (padrão: os dois)
//   LARGURAS=1280,320,390,430
//   SAIDA=arquivo.json       grava todas as verificações e problemas encontrados
//   COMPARAR=base.json       saída de uma rodada contra a versão base: um problema de
//                            contraste só é marcado como pré-existente se a base tem o
//                            mesmo texto, na mesma tela, tema e largura, com contraste
//                            igual ou pior. Ele continua listado, à parte. Qualquer outro
//                            problema, ou um contraste que piorou, conta como falha.
const fs = require('fs');
const { chromium } = require('playwright');
const { classify } = require('./lib/comparar-contraste.cjs');

const BASE = process.env.BASE_URL || 'http://localhost:3001/';
const THEMES = (process.env.TEMAS || 'claro,escuro').split(',').map(s => s.trim()).filter(Boolean);
const WIDTHS = (process.env.LARGURAS || '1280,320,390,430').split(',').map(Number).filter(Boolean);
const HEIGHT = { 1280: 800, 320: 640, 390: 844, 430: 932 };
const baseline = process.env.COMPARAR ? JSON.parse(fs.readFileSync(process.env.COMPARAR, 'utf8')) : null;

const results = [];   // { id, theme, width, ok, detail, problems: [{ ratio, min, text, kind }] }
let ctx = { theme: '', width: 0 };
function check(id, ok, detail = '', problems = []) {
  results.push({ id, theme: ctx.theme, width: ctx.width, ok: !!ok, detail, problems });
  const tag = `[${ctx.theme} ${ctx.width}px]`;
  console.log(`${ok ? 'OK   ' : 'FALHA'} ${tag} ${id}${detail ? ' — ' + detail : ''}`);
  for (const p of problems.slice(0, 6)) console.log(`        ${p.ratio.toFixed(2)} < ${p.min} ${p.kind} "${p.text.slice(0, 60)}" (${p.el})`);
}

// Mede o contraste de todo texto visível, campo e placeholder dentro de `rootSelector`.
// Texto grande (>= 24px, ou >= 18,66px em negrito) usa 3:1; o resto, 4,5:1.
// Devolve quantos itens foram medidos, para o teste não passar com lista vazia.
function measureContrast(rootSelector) {
  const parse = s => { const m = String(s).match(/rgba?\(([^)]+)\)/); if (!m) return null; const p = m[1].split(',').map(Number); return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 }; };
  const lum = c => { const f = v => { v /= 255; return v <= .03928 ? v / 12.92 : Math.pow((v + .055) / 1.055, 2.4); }; return .2126 * f(c.r) + .7152 * f(c.g) + .0722 * f(c.b); };
  const blend = (t, b) => ({ r: t.r * t.a + b.r * (1 - t.a), g: t.g * t.a + b.g * (1 - t.a), b: t.b * t.a + b.b * (1 - t.a), a: 1 });
  const ratio = (fg, bg) => { const a = lum(fg), b = lum(bg); return (Math.max(a, b) + .05) / (Math.min(a, b) + .05); };
  // Fundo efetivo: empilha as camadas de cor dos ancestrais até uma opaca.
  // Gradientes contam pela primeira cor (a mais clara nos gradientes da folha).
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
  const opacityOf = el => { let op = 1; for (let e = el; e; e = e.parentElement) op *= parseFloat(getComputedStyle(e).opacity); return op; };
  const minFor = el => { const cs = getComputedStyle(el); const size = parseFloat(cs.fontSize); const bold = parseInt(cs.fontWeight, 10) >= 700; return (size >= 24 || (size >= 18.66 && bold)) ? 3 : 4.5; };
  const visible = el => { const r = el.getBoundingClientRect(); return r.width >= 2 && r.height >= 2 && getComputedStyle(el).visibility !== 'hidden'; };
  // Identidade estável do elemento: índice da área medida + caminho de filhos até ele.
  const pathOf = (el, root, ri) => { const parts = []; for (let e = el; e && e !== root; e = e.parentElement) parts.unshift(`${e.tagName.toLowerCase()}:${[...e.parentElement.children].indexOf(e) + 1}`); return [`r${ri}`, ...parts].join('>'); };
  let measured = 0; const problems = [];
  const roots = [...document.querySelectorAll(rootSelector)].filter(r => r.offsetParent || getComputedStyle(r).position === 'fixed');
  roots.forEach((root, ri) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const seen = new Set();
    while (walker.nextNode()) {
      const el = walker.currentNode.parentElement; const txt = walker.currentNode.textContent.trim();
      if (!el || txt.length < 2 || seen.has(el)) continue; seen.add(el);
      if (['OPTION', 'SCRIPT', 'STYLE'].includes(el.tagName) || !visible(el)) continue;
      const op = opacityOf(el); if (op < .3) continue; // elemento esmaecido de propósito (bloqueado)
      const bg = bgOf(el); const fg = blend({ ...parse(getComputedStyle(el).color), a: op }, bg);
      const v = ratio(fg, bg); const min = minFor(el); measured++;
      if (v < min) problems.push({ ratio: v, min, text: txt, kind: 'texto', el: pathOf(el, root, ri) });
    }
    root.querySelectorAll('input:not([type=checkbox]):not([type=radio]):not([type=hidden]),textarea').forEach(el => {
      if (!el.offsetParent || !visible(el)) return;
      const bg = bgOf(el); const label = el.id ? `#${el.id}` : el.name || el.type;
      const v = ratio(blend(parse(getComputedStyle(el).color), bg), bg); measured++;
      if (v < 4.5) problems.push({ ratio: v, min: 4.5, text: `campo ${label}`, kind: 'campo', el: pathOf(el, root, ri) });
      if (el.placeholder) {
        const ps = getComputedStyle(el, '::placeholder');
        const pc = parse(ps.color); const pop = parseFloat(ps.opacity || '1');
        const pv = ratio(blend({ ...pc, a: pc.a * pop }, bg), bg); measured++;
        if (pv < 4.5) problems.push({ ratio: pv, min: 4.5, text: `placeholder ${label}`, kind: 'placeholder', el: pathOf(el, root, ri) });
      }
    });
  });
  return { roots: roots.length, measured, problems };
}

async function contrastCheck(page, id, selector, modal) {
  if (modal) await settle(page, modal);
  const r = await page.evaluate(measureContrast, selector);
  check(id, r.roots > 0 && r.measured > 0 && r.problems.length === 0,
    `${r.roots} área(s), ${r.measured} itens medidos`, r.problems);
}

// Espera o modal terminar de aparecer (a animação começa com opacidade 0).
const settle = (page, sel) => page.waitForFunction(sel => {
  const m = document.querySelector(sel);
  return m && parseFloat(getComputedStyle(m).opacity) >= .99 && !m.getAnimations().some(a => a.playState === 'running');
}, sel, { timeout: 3000 }).then(() => true, () => false);

const hideAllModals = page => page.evaluate(() => document.querySelectorAll('.modal, .go-modal').forEach(m => m.classList.add('hidden')));

// O aviso aparece, não cobre nenhum botão visível do modal e fica acima da folha.
async function toastClear(page, id, modalSelector) {
  await settle(page, modalSelector);
  await page.evaluate(() => toast('Teste fez 1 ponto(s)', 'lose', 8000));
  await page.waitForTimeout(250);
  const r = await page.evaluate(sel => {
    const t = document.getElementById('toast').getBoundingClientRect();
    const sheet = document.querySelector(`${sel} .sheet`);
    const buttons = [...document.querySelectorAll(`${sel} button`)].filter(b => b.offsetParent).map(b => ({ text: b.textContent.trim().slice(0, 30), r: b.getBoundingClientRect() }));
    const hits = buttons.filter(b => t.left < b.r.right && t.right > b.r.left && t.top < b.r.bottom && t.bottom > b.r.top).map(b => b.text);
    return { toastVisible: t.width > 0 && t.height > 0 && t.top >= 0, toastBottom: t.bottom, sheetTop: sheet ? sheet.getBoundingClientRect().top : null, buttons: buttons.map(b => b.text), hits };
  }, modalSelector);
  check(id, r.toastVisible && r.buttons.length > 0 && r.hits.length === 0,
    `${r.buttons.length} botões (${r.buttons.join(', ')}); aviso termina em ${Math.round(r.toastBottom)}px, folha começa em ${Math.round(r.sheetTop)}px${r.hits.length ? '; cobre: ' + r.hits.join(', ') : ''}`);
}

// Respostas esperadas na barra quando o adversário canta: Quero, a subida (se houver)
// e Não quero, com o valor de cada uma. O Não quero do Truco dá 1; do Retruco e do Vale Quatro,
// o nível anterior.
const TRUCO_BAR = {
  2: ['Quero vale 2', 'Retruco vale 3', 'Não quero perde 1'],
  3: ['Quero vale 3', 'Vale Quatro vale 4', 'Não quero perde 2'],
  4: ['Quero vale 4', 'Não quero perde 3'],
};
const barLabels = (page, sel) => page.evaluate(sel => [...document.querySelectorAll(sel)].filter(b => b.offsetParent)
  .map(b => [b.querySelector('.sb-t'), b.querySelector('.sb-s')].map(x => (x ? x.textContent : '').trim()).filter(Boolean).join(' ')), sel);
const sameList = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Estado online coerente de negociação do Truco: o adversário (p2) cantou no nível
// pedido e a resposta é minha (p1). Fica em sioGameState, como numa partida real.
const ONLINE_TRUCO_STATE = (level, opponentName) => ({
  phase: 'truco_neg', turn: 'p1', currentPlayer: 'p1', myRole: 'p1', roomCode: 'E2E1',
  myName: 'Teste', opponentName, myHand: [
    { id: 'e2e-7', rank: 7, suit: 'Espadas', tv: 12, ev: 7 }, { id: 'e2e-4', rank: 4, suit: 'Copas', tv: 1, ev: 4 }],
  opponentCardCount: 2, table: [], roundWins: ['p2'], score: { p1: 4, p2: 3 }, target: 12,
  mano: 'p1', handMano: 'p2', trucoLevel: level, trucoCaller: 'p2', lastTrucoCaller: 'p2',
  envidoChain: [], envidoBet: 0, envidoCaller: null, envidoResolved: true, envidoPoints: { p1: 0, p2: 0 },
  hasFlor: { p1: false, p2: false }, florChain: [], florBet: 0, florCaller: null, playedFirst: { p1: true, p2: true },
  canTruco: false, canEnvido: false, canFlor: false, turnStartedAt: Date.now(), turnTimeoutMs: 30000, turnTimeLeftMs: 25000,
});

async function openOnlineTruco(page, level, opponentName = 'Adversário') {
  await page.evaluate(({ st, level }) => {
    document.getElementById('m-online-truco')?.remove();
    show('online-game');
    sioGameState = st; renderOnlineGame(st);
    showOnlineTrucoModal({ level, callerName: st.opponentName });
  }, { st: ONLINE_TRUCO_STATE(level, opponentName), level });
  await page.waitForTimeout(250);
}

async function closeOnlineTruco(page) {
  await page.evaluate(() => { closeOnlineModal('m-online-truco'); sioGameState = null; });
}

async function register(page, tag) {
  await hideAllModals(page);
  await page.evaluate(() => { const b = [...document.querySelectorAll('button')].find(x => x.offsetParent && /Criar conta/.test(x.textContent)); b && b.click(); });
  await page.waitForTimeout(400);
  await page.fill('#rg-name', 'Teste Contraste');
  await page.fill('#rg-email', `teste${tag}@semponto`);
  await page.fill('#rg-password', 'senhaforte123');
  await page.fill('#rg-password-confirm', 'senhaforte123');
  await page.locator('#rg-submit').click();
  await page.waitForTimeout(1500);
  const regError = (await page.locator('#rg-error').innerText()).trim();
  check('erro de cadastro legível', regError.length > 0 && !/^[\[{]/.test(regError) && !regError.includes('"code"'), `"${regError.slice(0, 80)}"`);
  await page.fill('#rg-email', `contraste-${tag}@teste.invalid`);
  await page.locator('#rg-submit').click();
  await page.waitForTimeout(2200);
  await hideAllModals(page);
}

// Modais preenchidos pela partida (Truco, Envido, Flor e tela final) são medidos
// depois, com o conteúdo real, em decisionModals().
const GAME_FILLED = ['m-truco', 'm-env-pick', 'm-envido', 'm-flor', 'm-go'];
// Não medido, e listado como tal na saída: mora dentro do lobby online, que só aparece
// com a conexão em tempo real ativa. O PR não mexe nele.
const NOT_REACHABLE = { 'm-create-tournament': 'fica dentro do lobby online conectado; o PR não altera esse modal' };
const notMeasured = [];
async function scanModals(page) {
  const modalIds = await page.evaluate(ex => [...document.querySelectorAll('.modal[id], .go-modal[id]')].map(m => m.id).filter(id => !ex.includes(id)), GAME_FILLED);
  check('há modais estáticos para medir', modalIds.length > 0, modalIds.join(', '));
  for (const id of modalIds) {
    if (NOT_REACHABLE[id]) {
      console.log(`NÃO MEDIDO [${ctx.theme} ${ctx.width}px] ${id} — ${NOT_REACHABLE[id]}`);
      notMeasured.push({ id, theme: ctx.theme, width: ctx.width, reason: NOT_REACHABLE[id] });
      continue;
    }
    await page.evaluate(id => {
      document.querySelectorAll('.modal, .go-modal').forEach(m => m.classList.add('hidden'));
      const m = document.getElementById(id); m.classList.remove('hidden');
      const scr = m.closest('.scr'); // modal que mora dentro de uma tela: abre a tela também
      if (scr && !scr.classList.contains('on')) show(scr.id);
    }, id);
    const screens = id === 'm-auth' ? await page.evaluate(() => [...document.querySelectorAll('#m-auth .la-screen')].map(s => s.id)) : [null];
    for (const s of screens) {
      if (s) await page.evaluate(s => document.querySelectorAll('#m-auth .la-screen').forEach(x => x.classList.toggle('hidden', x.id !== s)), s);
      const sheet = await page.evaluate(id => document.querySelector(`#${id} .sheet`) ? `#${id} .sheet` : document.querySelector(`#${id} .go-card`) ? `#${id} .go-card` : `#${id}`, id);
      await contrastCheck(page, `contraste do modal ${id}${s ? ' / ' + s : ''}`, sheet, `#${id}`);
    }
    if (id === 'm-sponsor-form') {
      // Borda dourada de foco nos campos do formulário de patrocinador.
      const gold = await page.evaluate(() => { const d = document.createElement('div'); d.style.color = 'var(--tg-gold)'; document.body.appendChild(d); const c = getComputedStyle(d).color; d.remove(); return c; });
      const ids = await page.evaluate(() => [...document.querySelectorAll('#m-sponsor-form .la-input')].filter(el => el.offsetParent && el.id).map(el => el.id));
      const focus = { gold, out: [] };
      for (const fid of ids) {
        await page.focus(`#${fid}`); await page.waitForTimeout(300); // a borda tem transição de .2s
        focus.out.push({ id: fid, c: await page.evaluate(fid => getComputedStyle(document.getElementById(fid)).borderTopColor, fid) });
      }
      await page.evaluate(() => document.activeElement && document.activeElement.blur());
      const wrong = focus.out.filter(f => f.c !== focus.gold);
      check('borda de foco dourada no formulário de patrocinador', focus.out.length > 0 && wrong.length === 0,
        `${focus.out.length} campos, dourado=${focus.gold}${wrong.length ? '; diferentes: ' + wrong.map(f => `#${f.id} ${f.c}`).join(', ') : ''}`);
    }
  }
  await hideAllModals(page);
  await page.evaluate(() => show('home')).catch(() => {});
}

// Avisos e guia sobre os modais online, em cada largura.
async function overlays(page) {
  await hideAllModals(page);
  // Truco online: faixa na mesa e resposta na barra de jogadas (o mesmo caminho que o jogo usa ao receber o pedido).
  for (const level of [2, 3, 4]) {
    await openOnlineTruco(page, level);
    const labels = await barLabels(page, '#og-actions button');
    const ok = sameList(labels, TRUCO_BAR[level]);
    check(`barra do Truco online, nível ${level}: ${TRUCO_BAR[level].join(', ')}`, ok, labels.join(' | ') || 'nenhum botão');
    // Só mede o contraste com os botões certos na tela.
    if (ok && level === 2) {
      await contrastCheck(page, 'contraste do Truco online', '#m-online-truco', '#m-online-truco');
      await contrastCheck(page, 'contraste dos botões do Truco online', '#og-action-bar', '#og-action-bar');
      await toastClear(page, 'aviso não cobre os botões do Truco (online)', '#og-action-bar');
    }
    await closeOnlineTruco(page);
  }
  // Nome comprido: a faixa quebra a linha e fica dentro da mesa, sem cobrir a barra.
  await openOnlineTruco(page, 3, 'Gaudério Fulano de Tal dos Pampas de Cima da Serra');
  const fit = await page.evaluate(() => {
    const b = document.getElementById('m-online-truco').getBoundingClientRect();
    const m = document.querySelector('#online-game .og-mesa').getBoundingClientRect();
    const bar = document.getElementById('og-action-bar').getBoundingClientRect();
    return { inside: b.left >= m.left - 1 && b.right <= m.right + 1 && b.top >= m.top - 1 && b.bottom <= m.bottom + 1, overBar: b.bottom > bar.top + 1, w: Math.round(b.width), mw: Math.round(m.width) };
  });
  check('faixa do Truco online com nome comprido cabe na mesa', fit.inside && !fit.overBar, `faixa ${fit.w}px, mesa ${fit.mw}px`);
  await closeOnlineTruco(page);
  // Guia da primeira partida: some com o modal aberto e volta ao fechar.
  await page.evaluate(() => showOnlineEnvidoModal({ action: 'envido', bet: 2, callerName: 'Adversário' }));
  await page.evaluate(() => { localStorage.removeItem('truco_ob_done'); startOnboarding(); });
  await page.waitForTimeout(200);
  const obWith = await page.evaluate(() => { const o = document.getElementById('ob-overlay'); return o ? getComputedStyle(o).display : 'ausente'; });
  await page.evaluate(() => closeOnlineModal('m-online-envido'));
  await page.waitForTimeout(200);
  const obAfter = await page.evaluate(() => { const o = document.getElementById('ob-overlay'); return o ? getComputedStyle(o).display : 'ausente'; });
  check('guia escondido com modal aberto e de volta ao fechar', obWith === 'none' && obAfter !== 'none' && obAfter !== 'ausente', `com modal: ${obWith}; depois: ${obAfter}`);
  await page.evaluate(() => skipOnboarding());
  const toastNoModal = await page.evaluate(() => { toast('Teste', 'info'); return getComputedStyle(document.getElementById('toast')).bottom; });
  check('aviso volta para baixo sem modal aberto', toastNoModal !== 'auto', `bottom=${toastNoModal}`);

  // Tela final online.
  await page.evaluate(() => showOnlineGameOver(false, { score: { p1: 8, p2: 12 } }));
  await contrastCheck(page, 'contraste da tela final online', '#m-online-gameover .sheet', '#m-online-gameover');
  await toastClear(page, 'aviso não cobre "Voltar ao Lobby" (tela final online)', '#m-online-gameover');
  await page.evaluate(() => closeOnlineModal('m-online-gameover'));
  await hideAllModals(page);
}

// Partida contra a Prenda: mensagens, confirmação de correr, Flor, histórico.
async function prendaGame(page) {
  const said = [];
  const dialogs = [];
  page.on('dialog', d => { dialogs.push(d.message()); d.accept().catch(() => {}); });
  await page.exposeFunction('__said', s => said.push(String(s)));
  await page.evaluate(() => {
    for (const fn of ['setPh', 'toast', 'addHist']) {
      const orig = window[fn];
      window[fn] = function (...args) { try { window.__said(args[0]); } catch (_) {} return orig.apply(this, args); };
    }
    const prenda = window.__TRUCO_OFFLINE_GAME.CHARS.find(c => c.id === 'prenda');
    startGame(prenda); show('game');
  });
  // O Truco agora se responde na barra de baixo (Quero); Envido e Flor seguem em janela.
  const answer = () => page.locator('#sbtns .sb-yes, #m-envido .mb, #m-flor .mb').filter({ hasText: /^(?:✅\s*)?Quero/ }).filter({ visible: true }).first().click({ timeout: 300 }).catch(() => {});
  const t0 = Date.now();
  while (Date.now() - t0 < 45000 && said.filter(s => /Prenda/.test(s)).length < 4) {
    await answer();
    const card = page.locator('#p-hand .hc:visible').first();
    if (await card.count()) await card.click({ timeout: 500 }).catch(() => {});
    await page.waitForTimeout(700);
  }
  // Correr da mão na vez do jogador: a confirmação usa o nome do personagem.
  const t1 = Date.now();
  while (Date.now() - t1 < 20000) {
    if (await page.evaluate(() => TT_G.phase === 'playing' && TT_G.turn === 'hu' && !document.querySelector('.modal:not(.hidden)'))) break;
    await answer(); await page.waitForTimeout(400);
  }
  await page.evaluate(() => humanFold());
  await page.waitForTimeout(600);
  check('confirmação de correr usa o nome do personagem', dialogs.length > 0 && dialogs.every(m => /Prenda/.test(m) && !/bagual/i.test(m)), dialogs.map(m => `"${m}"`).join(' | ') || 'nenhuma confirmação apareceu');

  // Flor: a recusa mostra o nome, e o nome vai escapado para o HTML.
  const flor = await page.evaluate(() => {
    const saved = { flBet: TT_G.flBet, hFlor: TT_G.hFlor, char: TT_G.char };
    TT_G.flBet = TT_G.flBet || 3; TT_G.hFlor = TT_G.hFlor || { hu: false, ai: true };
    showFlorChallenge();
    const normal = document.getElementById('mf-stakes').textContent;
    closeModal('m-flor');
    TT_G.char = { ...saved.char, name: 'Teste <i>&</i>' };
    showFlorChallenge();
    const stakes = document.getElementById('mf-stakes');
    const escaped = { text: stakes.textContent, injected: stakes.querySelector('i') !== null };
    closeModal('m-flor');
    Object.assign(TT_G, saved);
    return { normal, escaped };
  });
  check('Flor: recusa usa o nome do personagem', /para Prenda/.test(flor.normal) && !/bagual/i.test(flor.normal), `"${flor.normal}"`);
  check('Flor: nome escapado no HTML', flor.escaped.text.includes('Teste <i>&</i>') && !flor.escaped.injected, `"${flor.escaped.text}"`);

  const fallback = await page.evaluate(() => { if (typeof aiName !== 'function') return 'aiName() não existe nesta versão'; const c = TT_G.char; TT_G.char = null; const n = aiName(); TT_G.char = c; return n; });
  check('sem personagem, o nome é "Adversário"', fallback === 'Adversário', fallback);

  const prendaMsgs = said.filter(s => /Prenda/.test(s));
  const bagual = said.filter(s => /bagual/i.test(s));
  check('nenhuma mensagem da mesa com "bagual"', said.length > 0 && bagual.length === 0, `${said.length} mensagens${bagual.length ? '; ' + bagual.slice(0, 3).join(' | ') : ''}`);
  check('mensagens com o nome da Prenda', prendaMsgs.length > 0, prendaMsgs.slice(0, 3).join(' | '));
  const hist = await page.evaluate(() => document.getElementById('hist').textContent);
  check('histórico da partida sem "bagual" e com "Prenda"', hist.length > 0 && !/bagual/i.test(hist) && /Prenda/.test(hist), `"${hist.slice(0, 120)}"`);

  // Congela a partida para medir os modais de decisão sem a máquina jogar por cima.
  await page.evaluate(() => { TT_G.phase = 'teste'; window.aiTurn = function () {}; if (typeof stopTimer === 'function') stopTimer(); });
  await page.waitForTimeout(3000); // deixa terminar o que a máquina já tinha agendado
  await hideAllModals(page);
}

// Estado fixo antes de abrir cada modal, para base e PR mostrarem os mesmos textos.
const FIXED_STATE = () => {
  TT_G.phase = 'teste'; TT_G.score = { hu: 0, ai: 0 }; TT_G.target = 12;
  TT_G.rw = []; TT_G.envRes = null; TT_G.pfirst = { hu: false, ai: false };
  TT_G.hFlor = { hu: false, ai: true }; TT_G.florChal = null; TT_G.flBet = 3;
  TT_G.truLvl = 2; TT_G.truChal = 'ai';
};

// Nome com caracteres de HTML: rodada vencida pela máquina (caminho real do jogo,
// checkRound) e rótulo do replay mostram o texto literal, sem criar elementos.
// Avisos (toast) e fase (setPh) continuam recebendo o nome puro, por textContent.
async function escapeChecks(page) {
  const NAME = 'Teste <i>&</i>';
  const r = await page.evaluate(async NAME => {
    const saved = { char: TT_G.char, table: TT_G.table, rw: TT_G.rw, hist: TT_G.hist, replay: TT_G.replay };
    TT_G.char = { ...saved.char, name: NAME };
    TT_G.hist = []; TT_G.rw = [];
    TT_G.table = [{ player: 'ai', card: { rank: '7', suit: 'ouros', tv: 13 } }, { player: 'hu', card: { rank: '4', suit: 'copas', tv: 1 } }];
    checkRound();
    await new Promise(res => setTimeout(res, 2300)); // checkRound resolve a rodada depois de 1,85 s
    const hist = document.getElementById('hist');
    const ph = document.getElementById('g-ph').textContent;
    const out = { histText: hist.textContent, histInjected: hist.querySelector('i') !== null, ph, rw: [...TT_G.rw] };
    const events = [{ type: 'card_played', data: { player: 'ai', aiCards: [], huCards: [] }, score: { hu: 0, ai: 0 } }];
    _replayData = { events, char: TT_G.char, finalScore: { hu: 0, ai: 0 }, hist: [] };
    renderReplayFrame(0);
    const info = document.querySelector('.replay-info');
    out.replayText = info.textContent; out.replayInjected = info.querySelector('i') !== null;
    Object.assign(TT_G, saved);
    return out;
  }, NAME);
  check('rodada vencida pela máquina: nome literal no histórico, sem criar HTML',
    r.rw[0] === 'ai' && r.histText.includes(`${NAME} ganhou a rodada.`) && !r.histInjected, `rodadas=${JSON.stringify(r.rw)}; histórico="${r.histText.slice(0, 80)}"`);
  check('replay: nome literal no rótulo da jogada, sem criar HTML',
    r.replayText.includes(`${NAME} jogou`) && !r.replayInjected, `"${r.replayText}"`);
  check('fase da mesa recebe o nome puro (textContent)', r.ph.includes(NAME), `"${r.ph}"`);
}

// Modais de decisão da partida, abertos pelas funções do jogo, em cada largura.
async function decisionModals(page) {
  await hideAllModals(page);
  // Truco contra a máquina: faixa na mesa e resposta na barra, sem janela.
  for (const level of [2, 3, 4]) {
    await page.evaluate(`(${FIXED_STATE})(); TT_G.phase = 'truco_neg'; TT_G.turn = 'hu'; TT_G.truLvl = ${level}; TT_G.truChal = 'ai'; show('game'); showTrucoModal();`);
    await page.waitForTimeout(250);
    const labels = await barLabels(page, '#sbtns button');
    const ok = sameList(labels, TRUCO_BAR[level]);
    const call = await page.evaluate(() => { const c = document.getElementById('g2-call'); return c && !c.classList.contains('hidden') ? c.textContent.replace(/\s+/g, ' ').trim() : ''; });
    check(`barra do Truco (offline), nível ${level}: ${TRUCO_BAR[level].join(', ')}`, ok && /cantou/.test(call), `${labels.join(' | ') || 'nenhum botão'}; faixa: "${call}"`);
    if (ok && level === 2) {
      await contrastCheck(page, 'contraste do Truco (offline)', '#g2-call');
      await contrastCheck(page, 'contraste dos botões do Truco (offline)', '#sbtns');
      await toastClear(page, 'aviso não cobre os botões do Truco (offline)', '#sbtns');
    }
    await page.evaluate(() => { TT_G._trucoAnswered = true; hideTrucoCall(); TT_G.phase = 'teste'; renderSideBtns(); });
  }
  await page.evaluate(`(${FIXED_STATE})(); TT_G.envChain = []; TT_G.envBet = 0; TT_G.envPts = { hu: 27, ai: 20 }; openEnvidoPick();`);
  await contrastCheck(page, 'contraste do Cantar Envido (offline)', '#m-env-pick .sheet', '#m-env-pick');
  await toastClear(page, 'aviso não cobre os botões do Cantar Envido (offline)', '#m-env-pick');
  await page.evaluate(() => closeModal('m-env-pick'));
  await page.evaluate(`(${FIXED_STATE})(); showEnvidoReceived('envido', 2);`);
  await contrastCheck(page, 'contraste do Envido (offline)', '#m-envido .sheet', '#m-envido');
  await page.evaluate(() => closeModal('m-envido'));
  await page.evaluate(`(${FIXED_STATE})(); showFlorChallenge();`);
  await contrastCheck(page, 'contraste da Flor (offline)', '#m-flor .sheet', '#m-flor');
  await toastClear(page, 'aviso não cobre os botões da Flor (offline)', '#m-flor');
  await page.evaluate(() => closeModal('m-flor'));
  await hideAllModals(page);
}

// Tela final contra a máquina, com o conteúdo de uma partida encerrada.
async function offlineGameOver(page) {
  await hideAllModals(page);
  await page.evaluate(() => { document.getElementById('m-go').classList.remove('hidden'); });
  await contrastCheck(page, 'contraste da tela final (offline)', '#m-go .go-card', '#m-go');
  await toastClear(page, 'aviso não cobre os botões da tela final (offline)', '#m-go');
  await hideAllModals(page);
}

// Replay da partida: rótulo de uma carta jogada pela máquina.
async function replayLabel(page) {
  const rp = await page.evaluate(() => {
    if (!TT_G.replay || !TT_G.replay.length) return { ok: false, label: 'sem eventos de replay' };
    _replayData = { events: TT_G.replay, char: TT_G.char, finalScore: { ...TT_G.score }, hist: [...(TT_G.hist || [])] };
    _replayCursor = 0; show('replay-scr'); renderReplay();
    const i = TT_G.replay.findIndex(e => e.type === 'card_played' && e.data && e.data.player !== 'hu');
    if (i < 0) return { ok: false, label: 'nenhuma carta da máquina no replay' };
    renderReplayFrame(i);
    return { ok: true, label: document.querySelector('.replay-info').textContent };
  });
  check('replay usa o nome do personagem', rp.ok && /Prenda jogou/.test(rp.label) && !/bagual/i.test(rp.label), `"${rp.label}"`);
}

(async () => {
  const browser = await chromium.launch();
  const pageErrors = [];
  for (const theme of THEMES) {
    ctx = { theme, width: WIDTHS[0] };
    const context = await browser.newContext({ viewport: { width: WIDTHS[0], height: HEIGHT[WIDTHS[0]] || 800 } });
    const page = await context.newPage();
    page.on('pageerror', e => pageErrors.push(`[${theme}] ${e.message}`));
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await page.evaluate(t => { localStorage.setItem('truco_ob_done', '1'); if (t === 'escuro') localStorage.setItem('truco_dark', '1'); else localStorage.removeItem('truco_dark'); }, theme);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2500);
    const dark = await page.evaluate(() => document.body.classList.contains('dark'));
    check('tema aplicado', dark === (theme === 'escuro'), `body.dark=${dark}`);

    // Modais antes do login (telas de conta incluídas).
    for (const w of WIDTHS) { ctx.width = w; await page.setViewportSize({ width: w, height: HEIGHT[w] || 800 }); await scanModals(page); }
    ctx.width = WIDTHS[0]; await page.setViewportSize({ width: WIDTHS[0], height: HEIGHT[WIDTHS[0]] || 800 });

    await register(page, `${theme[0]}${Date.now() % 1e6}`);

    // Trilha dos Piquetes e chave de torneio (criadas uma vez, medidas em cada largura).
    await page.getByText('Torneio dos Piquetes', { exact: true }).first().click();
    await page.waitForTimeout(1200);
    const iniciar = page.locator('button:visible').filter({ hasText: 'Iniciar Torneio' }).first();
    if (await iniciar.count()) { await iniciar.click(); await page.waitForTimeout(1200); }
    await page.evaluate(() => { document.querySelectorAll('.modal').forEach(m => m.classList.add('hidden')); show('tournament-scr'); });
    await page.waitForTimeout(500);
    for (const w of WIDTHS) { ctx.width = w; await page.setViewportSize({ width: w, height: HEIGHT[w] || 800 }); await page.waitForTimeout(200); await contrastCheck(page, 'contraste da trilha dos Piquetes', '#tournament-scr'); }
    ctx.width = WIDTHS[0]; await page.setViewportSize({ width: WIDTHS[0], height: HEIGHT[WIDTHS[0]] || 800 });
    await page.locator('button:visible').filter({ hasText: 'Bracket' }).first().click().catch(() => {});
    await page.waitForTimeout(600);
    await page.locator('button:visible').filter({ hasText: '4 jogadores' }).first().click().catch(() => {});
    await page.locator('button:visible').filter({ hasText: 'Criar Torneio' }).first().click().catch(() => {});
    await page.waitForTimeout(1500);
    for (const w of WIDTHS) { ctx.width = w; await page.setViewportSize({ width: w, height: HEIGHT[w] || 800 }); await page.waitForTimeout(200); await contrastCheck(page, 'contraste da chave de torneio', '.match-card'); }

    // Partida contra a Prenda (uma vez por tema, na menor largura testada).
    ctx.width = Math.min(...WIDTHS); await page.setViewportSize({ width: ctx.width, height: HEIGHT[ctx.width] || 800 });
    await prendaGame(page);
    await escapeChecks(page);

    // Modais de decisão, tela final e avisos, em cada largura.
    for (const w of WIDTHS) {
      ctx.width = w; await page.setViewportSize({ width: w, height: HEIGHT[w] || 800 });
      await decisionModals(page);
    }
    await page.evaluate(() => { TT_G.phase = 'playing'; endGame('hu'); });
    await page.waitForTimeout(1500);
    for (const w of WIDTHS) {
      ctx.width = w; await page.setViewportSize({ width: w, height: HEIGHT[w] || 800 });
      await offlineGameOver(page);
      await overlays(page);
    }
    ctx.width = Math.min(...WIDTHS);
    await replayLabel(page);
    await context.close();
  }
  ctx = { theme: 'todos', width: 0 };
  check('sem erro de JavaScript', pageErrors.length === 0, pageErrors.slice(0, 3).join('; '));
  await browser.close();

  // Comparação com a base, elemento por elemento (scripts/lib/comparar-contraste.cjs).
  let regressions = 0; let preexisting = [];
  if (baseline) {
    const c = classify(baseline.results, results);
    preexisting = c.preexisting;
    const reg = new Set(c.regressions.map(r => `${r.id}|${r.theme}|${r.width}`));
    for (const r of results) if (!r.ok) r.regression = reg.has(`${r.id}|${r.theme}|${r.width}`);
    regressions = c.regressions.length;
    for (const r of c.regressions) {
      console.log(`REGRESSÃO [${r.theme} ${r.width}px] ${r.id}${r.detail ? ' — ' + r.detail : ''}`);
      for (const p of r.own) console.log(`        ${p.ratio.toFixed(2)} (base ${p.baseRatio == null ? 'sem problema' : p.baseRatio.toFixed(2)}) ${p.kind} "${p.text.slice(0, 60)}" (${p.el})`);
    }
  } else {
    regressions = results.filter(r => !r.ok).length;
  }
  if (process.env.SAIDA) fs.writeFileSync(process.env.SAIDA, JSON.stringify({ base: BASE, themes: THEMES, widths: WIDTHS, results, notMeasured }, null, 2));

  const total = results.length; const failed = results.filter(r => !r.ok).length;
  console.log(`\n${total} verificações, ${total - failed} passaram, ${failed} com problema.`);
  if (notMeasured.length) console.log(`Não medidos (listados acima, com o motivo): ${[...new Set(notMeasured.map(n => n.id))].join(', ')} em ${notMeasured.length} combinações de tema e largura.`);
  if (baseline) {
    console.log(`Pré-existentes (mesmo elemento e texto, contraste igual ou pior na base): ${preexisting.length}`);
    for (const p of preexisting) console.log(`   [${p.theme} ${p.width}px] ${p.id}: ${p.ratio.toFixed(2)} (base ${p.baseRatio.toFixed(2)}) "${p.text.slice(0, 60)}" (${p.el})`);
    console.log(`Falhas novas ou que pioraram: ${regressions}`);
  }
  process.exit(regressions ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
