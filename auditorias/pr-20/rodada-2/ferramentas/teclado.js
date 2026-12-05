// node teclado.js <porta> <saida.json> [estados] [tamanhos%] [modos]
// Percorre a Home só com Tab/Shift+Tab em Chromium e confere: ordem lógica por grupo, todo controle visitado uma vez,
// foco dentro da tela e não escondido pela barra de baixo, sem tabindex positivo, sem id repetido.
const { chromium } = require('playwright');
const fs = require('fs');
const { STATES, ROOMS } = require('./estados.js');

const [port = '3100', outFile = 'out/teclado.json', statesArg, sizesArg = '100,125,150,200', modesArg = 'nativo,sem'] = process.argv.slice(2);
const stateNames = statesArg ? statesArg.split(',') : ['visitante-sem-historico', 'jogador', 'admin', 'extenso'];
const sizes = sizesArg.split(',').map(Number);
const modes = modesArg.split(',');
// LARGURAS='[[largura,altura],...]' no ambiente troca a lista (ex.: celular deitado e as alturas de 519 a 521px).
const WIDTHS = process.env.LARGURAS ? JSON.parse(process.env.LARGURAS) : [[320, 568], [390, 844], [768, 1024], [1023, 800], [1024, 768], [1280, 800], [1366, 768], [1600, 900], [1920, 1080], [390, 844], [1366, 768]];

const RANK_MOBILE = { pilas: 0, auth: 1, modes: 2, rooms: 3, copa: 4, last: 5, train: 6, tiles: 7, nav: 8 };
const RANK_DESKTOP = { nav: 0, pilas: 1, auth: 2, tiles: 3, modes: 4, rooms: 5, copa: 6, last: 7, train: 8 };

const probe = () => {
  const home = document.getElementById('home');
  const pathOf = el => { const parts = []; for (let e = el; e && e.id !== 'home'; e = e.parentElement) { const i = e.parentElement ? [...e.parentElement.children].indexOf(e) : 0; parts.unshift(e.tagName.toLowerCase() + (e.id ? '#' + e.id : '') + ':' + i); } return parts.join('>'); };
  const groupOf = el => {
    if (el.closest('.hm-nav')) return 'nav';
    if (el.closest('.hm-pills')) return 'pilas';
    if (el.closest('#home-auth-cta, #home-auth-logged')) return 'auth';
    if (el.closest('.hm-modes')) return 'modes';
    if (el.closest('#home-active-rooms')) return 'rooms';
    if (el.closest('.hm-copa')) return 'copa';
    if (el.closest('#hm-last')) return 'last';
    if (el.closest('.hm-train')) return 'train';
    if (el.closest('.hm-more')) return 'tiles';
    return 'outro';
  };
  const visible = el => {
    for (let e = el; e && e !== document.documentElement; e = e.parentElement) {
      const st = getComputedStyle(e);
      if (st.display === 'none' || st.visibility === 'hidden') return false;
    }
    return el.getClientRects().length > 0;
  };
  const all = [...home.querySelectorAll('button, select, a[href], input, textarea, [tabindex]')].filter(el => !el.disabled && el.getAttribute('tabindex') !== '-1' && visible(el));
  const label = el => (el.id ? '#' + el.id : (el.getAttribute('aria-label') || el.textContent || el.tagName).trim().replace(/\s+/g, ' ').slice(0, 24));
  return { all: all.map(el => ({ g: groupOf(el), t: label(el), k: pathOf(el) })), groupOf: null };
};

async function focusInfo(page) {
  return page.evaluate(() => {
    const a = document.activeElement;
    if (!a || a === document.body || !a.closest('#home')) return { out: true };
    const r = a.getBoundingClientRect();
    const nav = document.querySelector('#home .hm-nav');
    const nr = nav.getBoundingClientRect();
    const navShown = nr.height > 0 && getComputedStyle(nav).position !== 'static';
    const inNav = !!a.closest('.hm-nav');
    const overlapX = Math.min(r.right, nr.right) - Math.max(r.left, nr.left);
    const overlapY = Math.min(r.bottom, nr.bottom) - Math.max(r.top, nr.top);
    const g = a.closest('.hm-nav') ? 'nav' : a.closest('.hm-pills') ? 'pilas' : a.closest('#home-auth-cta, #home-auth-logged') ? 'auth' : a.closest('.hm-modes') ? 'modes' : a.closest('#home-active-rooms') ? 'rooms' : a.closest('.hm-copa') ? 'copa' : a.closest('#hm-last') ? 'last' : a.closest('.hm-train') ? 'train' : a.closest('.hm-more') ? 'tiles' : 'outro';
    const cs = getComputedStyle(a);
    const hm = document.getElementById('home');
    const pathOf = el => { const parts = []; for (let e = el; e && e.id !== 'home'; e = e.parentElement) { const i = e.parentElement ? [...e.parentElement.children].indexOf(e) : 0; parts.unshift(e.tagName.toLowerCase() + (e.id ? '#' + e.id : '') + ':' + i); } return parts.join('>'); };
    return {
      k: pathOf(a), cy: Math.round(r.top + hm.scrollTop), cx: Math.round(r.left), g, t: (a.id ? '#' + a.id : (a.getAttribute('aria-label') || a.textContent || a.tagName).trim().replace(/\s+/g, ' ').slice(0, 24)),
      top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), right: Math.round(r.right),
      offscreen: r.top < -1 || r.bottom > innerHeight + 1 || r.left < -1 || r.right > innerWidth + 1,
      obscured: navShown && !inNav && overlapX > 1 && overlapY > 1 ? Math.round(overlapY) : 0,
      outline: cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) >= 2,
    };
  });
}

(async () => {
  const browser = await chromium.launch();
  const report = [];
  for (const stateName of stateNames) for (const mode of modes) for (const size of sizes) {
    const px = Math.round(16 * size / 100);
    const state = STATES[stateName];
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    await ctx.addInitScript(s => {
      try { if (s.P) localStorage.setItem('truco_P5', JSON.stringify(s.P)); if (s.hist) localStorage.setItem('truco_hist', JSON.stringify(s.hist)); } catch (e) {}
      if (s.sem) { const original = CSS.supports.bind(CSS); CSS.supports = function (a, b) { if (String(a).includes('reading-flow') || String(b || '').includes('reading-flow')) return false; return original.apply(CSS, arguments); }; }
    }, { P: state.P, hist: state.hist, sem: mode === 'sem' });
    const page = await ctx.newPage();
    const cdp = await ctx.newCDPSession(page);
    await cdp.send('Page.setFontSizes', { fontSizes: { standard: px, fixed: Math.round(px * 13 / 16) } });
    const errs = [];
    page.on('pageerror', e => errs.push(e.message.slice(0, 160)));
    if (state.user) await page.route('**/api/trpc/localAuth.profile**', r => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ result: { data: { json: state.user } } }) }));
    await page.goto(`http://localhost:${port}/`, { waitUntil: 'networkidle', timeout: 60000 });
    await page.waitForFunction(() => typeof window.saveLocalUser === 'function' && document.getElementById('home'), null, { timeout: 30000 });
    if (state.P) await page.evaluate(() => { try { TT_P.unlockedAch = ACHIEVEMENTS.map(a => a.id); saveP(); } catch (e) {} });
    if (mode === 'sem') await page.addStyleTag({ content: '#home.hm .hm-app,#home.hm .hm-body{reading-flow:normal!important}' });
    await page.waitForTimeout(700);
    if (state.user) await page.evaluate(r => renderHomeActiveRooms(r), ROOMS);
    await page.waitForTimeout(200);
    const combo = { estado: stateName, modo: mode, texto: size + '%', rootPx: px, larguras: [] };
    for (const [w, h] of WIDTHS) {
      await page.setViewportSize({ width: w, height: h });
      await page.waitForTimeout(150);
      const desktop = w >= 1024;
      const rank = desktop ? RANK_DESKTOP : RANK_MOBILE;
      const { all } = await page.evaluate(probe).then(r => r);
      await page.evaluate(() => {
        document.getElementById('__start')?.remove();
        const b = document.createElement('button'); b.id = '__start'; b.textContent = 'start'; b.style.cssText = 'position:fixed;left:-9999px;top:0';
        document.body.prepend(b);
        document.getElementById('home').scrollTop = 0; window.scrollTo(0, 0); b.focus();
      });
      const stops = [];
      for (let i = 0; i < all.length + 3; i++) {
        await page.keyboard.press('Tab');
        const f = await focusInfo(page);
        if (f.out) break;
        stops.push(f);
      }
      const problems = [];
      let colunas = 0;
      const ranks = stops.map(s => rank[s.g]);
      for (let i = 1; i < ranks.length; i++) if (ranks[i] < ranks[i - 1]) { problems.push(`ordem: ${stops[i - 1].g}:${stops[i - 1].t} -> ${stops[i].g}:${stops[i].t}`); break; }
      if (stops.some(s => s.g === 'outro')) problems.push('grupo desconhecido: ' + stops.filter(s => s.g === 'outro').map(s => s.t).join(','));
      const seen = stops.map(s => s.k);
      const want = all.map(s => s.k);
      const nameOf = k => { const x = all.find(a => a.k === k); return x ? x.g + ':' + x.t : k; };
      if (seen.length !== want.length || new Set(seen).size !== new Set(want).size) problems.push(`cobertura: visitou ${seen.length}, existem ${want.length}`);
      const missing = want.filter(x => !seen.includes(x));
      if (missing.length) problems.push('não visitou: ' + missing.slice(0, 4).map(nameOf).join(' | '));
      const dup = seen.filter((x, i) => seen.indexOf(x) !== i);
      if (dup.length) problems.push('visitou duas vezes: ' + dup.slice(0, 3).map(nameOf).join(' | '));
      // Leitura da tela: sem a barra, cada parada não pode estar acima da anterior (tolerância de 6px na mesma fileira).
      const flow = stops.filter(x => x.g !== 'nav');
      const jumps = [];
      for (let i = 1; i < flow.length; i++) if (flow[i].cy < flow[i - 1].cy - 6) jumps.push({ de: `${flow[i - 1].t}@${flow[i - 1].cx},${flow[i - 1].cy}`, para: `${flow[i].t}@${flow[i].cx},${flow[i].cy}`, direita: flow[i].cx > flow[i - 1].cx + 40 });
      if (jumps.some(j => !j.direita) || jumps.length > (desktop ? 2 : 0)) problems.push('contra a leitura da tela: ' + jumps.map(j => `${j.de} -> ${j.para}`).join(' | '));
      colunas = jumps.length;
      const off = stops.filter(s => s.offscreen); if (off.length) problems.push('fora da tela: ' + off.slice(0, 3).map(s => `${s.t}@${s.top}-${s.bottom}`).join(' | '));
      const obs = stops.filter(s => s.obscured); if (obs.length) problems.push('escondido pela barra: ' + obs.slice(0, 3).map(s => `${s.t}(${s.obscured}px)`).join(' | '));
      const noOutline = stops.filter(s => !s.outline); if (noOutline.length) problems.push('sem contorno de foco: ' + noOutline.slice(0, 3).map(s => s.t).join(' | '));
      // Shift+Tab desfaz o caminho (do último para o primeiro).
      const back = [];
      await page.evaluate(k => {
        const hm = document.getElementById('home');
        const pathOf = el => { const parts = []; for (let e = el; e && e.id !== 'home'; e = e.parentElement) { const i = e.parentElement ? [...e.parentElement.children].indexOf(e) : 0; parts.unshift(e.tagName.toLowerCase() + (e.id ? '#' + e.id : '') + ':' + i); } return parts.join('>'); };
        const el = [...hm.querySelectorAll('button, select, a[href], input, textarea, [tabindex]')].find(e => pathOf(e) === k);
        if (el) el.focus();
      }, stops[stops.length - 1].k);
      for (let i = 0; i < stops.length - 1; i++) { await page.keyboard.press('Shift+Tab'); const f = await focusInfo(page); if (f.out) break; back.push(f.k); }
      const expectBack = seen.slice(0, -1).reverse();
      if (back.join('>') !== expectBack.join('>')) problems.push('Shift+Tab não é o inverso do Tab');
      await page.evaluate(() => document.getElementById('__start')?.remove());
      const doc = await page.evaluate(() => ({
        posTab: [...document.querySelectorAll('[tabindex]')].filter(e => Number(e.getAttribute('tabindex')) > 0).length,
        dupIds: (() => { const ids = [...document.querySelectorAll('[id]')].map(e => e.id); return ids.filter((x, i) => ids.indexOf(x) !== i).length; })(),
        navs: document.querySelectorAll('.hm-nav').length,
        navBtns: document.querySelectorAll('.hm-nav button').length,
        navPos: (() => { const n = document.querySelector('#home .hm-nav'); const app = n.parentElement; const k = [...app.children].indexOf(n); return `${k + 1}/${app.children.length}`; })(),
      }));
      if (doc.posTab) problems.push('tabindex positivo: ' + doc.posTab);
      if (doc.dupIds) problems.push('ids repetidos: ' + doc.dupIds);
      if (doc.navs !== 1 || doc.navBtns !== 4) problems.push(`barra duplicada ou incompleta: ${doc.navs} barras, ${doc.navBtns} botões`);
      combo.larguras.push({ w, h, paradas: stops.length, mudancasDeColuna: colunas, seq: stops.map(x => x.g + ':' + x.t), atalhosNoHtml: doc.navPos, problemas: problems });
    }
    combo.erros = errs.slice(0, 3);
    const bad = combo.larguras.filter(l => l.problemas.length);
    console.log(`${stateName} | ${mode} | ${size}% | ${combo.larguras.length} larguras | ${bad.length ? 'PROBLEMAS: ' + bad.map(l => l.w + 'px: ' + l.problemas.join('; ')).join(' || ') : 'ok'}${errs.length ? ' | erros: ' + errs.join(';') : ''}`);
    report.push(combo);
    await ctx.close();
  }
  await browser.close();
  fs.writeFileSync(outFile, JSON.stringify(report, null, 1));
  const total = report.reduce((n, c) => n + c.larguras.length, 0);
  const falhas = report.reduce((n, c) => n + c.larguras.filter(l => l.problemas.length).length, 0);
  console.log(`\nRESUMO: ${report.length} combinações, ${total} medições, ${falhas} com problema`);
})();
