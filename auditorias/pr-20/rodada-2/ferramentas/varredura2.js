// node varredura2.js <porta> <saida.json> [opções em JSON]
//   opções: { estados, tamanhos, temas, movimentos, larguras, fotos: {dir, estados, larguras, tamanhos} }
// Texto grande de verdade (Page.setFontSizes do Chromium, igual à preferência do navegador): rem e media query em em respondem.
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const { STATES, ROOMS } = require('./estados.js');

const [port = '3100', outFile = 'out/varredura2.json', optJson = '{}'] = process.argv.slice(2);
const opt = JSON.parse(optJson);
const estados = opt.estados || ['visitante-sem-historico', 'visitante-com-historico', 'jogador', 'jogador-novo', 'admin', 'extenso'];
const tamanhos = opt.tamanhos || [100, 125, 150, 200];
const temas = opt.temas || ['dark', 'light'];
const movimentos = opt.movimentos || ['normal', 'reduzido'];
const larguras = opt.larguras || [320, 360, 390, 412, 430, 768, 1024, 1200, 1366, 1480, 1600, 1700, 1800, 1920, 2560];
const fotos = opt.fotos || null;

const medir = () => {
  const home = document.getElementById('home');
  const vw = innerWidth;
  const visible = el => { for (let e = el; e && e !== document.body; e = e.parentElement) { const st = getComputedStyle(e); if (st.display === 'none' || st.visibility === 'hidden' || e.hidden) return false; } return true; };
  const nameOf = p => (p.id ? '#' + p.id : p.tagName.toLowerCase() + '.' + String(p.className).split(' ')[0]);
  // 1. palavra quebrada no meio
  const walker = document.createTreeWalker(home, NodeFilter.SHOW_TEXT);
  const quebradas = []; const range = document.createRange();
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.textContent;
    if (!text.trim() || !visible(node.parentElement) || node.parentElement.closest('.hm-sr')) continue;
    const re = /[^\s\-–—\/]+/g; let m; /* hífen e barra são pontos de quebra legítimos */
    while ((m = re.exec(text))) {
      range.setStart(node, m.index); range.setEnd(node, m.index + m[0].length);
      const tops = new Set([...range.getClientRects()].filter(q => q.width > 0).map(q => Math.round(q.top / 3)));
      if (tops.size > 1) quebradas.push(nameOf(node.parentElement) + ':' + m[0].slice(0, 24));
    }
  }
  // 2. sobra lateral da página e de cada elemento visível (menos arte decorativa escondida de propósito)
  const sobra = home.scrollWidth - home.clientWidth; const sobraDoc = document.documentElement.scrollWidth - vw;
  const foraLateral = [];
  for (const el of home.querySelectorAll('*')) {
    if (!visible(el) || el.closest('[aria-hidden="true"]') && !el.matches('.hm-mode-go')) continue;
    if (el.closest('.hm-flag, .hm-rays')) continue;
    const r = el.getBoundingClientRect(); if (r.width === 0 || r.height === 0) continue;
    if (r.right > vw + 1 || r.left < -1) foraLateral.push(nameOf(el) + '@' + Math.round(r.left) + '..' + Math.round(r.right));
  }
  // 3. texto cortado: palavra cuja caixa passa da borda de um ancestral com overflow oculto (arte decorativa não conta)
  const cortados = []; const truncados = [];
  {
    const w2 = document.createTreeWalker(home, NodeFilter.SHOW_TEXT); const rg = document.createRange();
    for (let node = w2.nextNode(); node; node = w2.nextNode()) {
      if (!node.textContent.trim()) continue; const pe = node.parentElement;
      if (!visible(pe) || pe.closest('.hm-sr, [aria-hidden="true"]') && !pe.closest('.hm-mode-go')) continue;
      rg.selectNodeContents(node); const rects = [...rg.getClientRects()].filter(q => q.width > 0 && q.height > 0); if (!rects.length) continue;
      for (let a = pe; a && a !== home; a = a.parentElement) {
        const st = getComputedStyle(a); const clips = v => v === 'hidden' || v === 'clip';
        if (!clips(st.overflowX) && !clips(st.overflowY)) continue;
        const ar = a.getBoundingClientRect();
        const lost = rects.some(q => (clips(st.overflowX) && (q.right > ar.right + 1 || q.left < ar.left - 1)) || (clips(st.overflowY) && (q.bottom > ar.bottom + 1 || q.top < ar.top - 1)));
        if (lost && st.webkitLineClamp && st.webkitLineClamp !== 'none') { truncados.push(nameOf(a) + ' cortado em ' + st.webkitLineClamp + ' linhas'); break; }
        if (lost) { cortados.push(nameOf(pe) + ' em ' + nameOf(a) + ':' + node.textContent.trim().slice(0, 16)); break; }
      }
      // reticências: o texto existe mas aparece pela metade
      for (let a = pe; a && a !== home; a = a.parentElement) { const st = getComputedStyle(a); if (st.textOverflow === 'ellipsis' && a.scrollWidth > a.clientWidth + 1) { cortados.push('reticências em ' + nameOf(a)); break; } }
    }
  }
  // 4. botão da barra de atalhos com rótulo maior que a caixa
  const navCortado = [...home.querySelectorAll('.hm-nav-it')].filter(b => b.scrollWidth > b.clientWidth + 1).map(b => b.textContent.trim().slice(0, 12));
  // 5. barra de baixo cobrindo o fim do conteúdo (celular): rola até o fim e compara
  const navItems = [...home.querySelectorAll('.hm-nav-it')]; const navLinhas = new Set(navItems.map(b => Math.round(b.getBoundingClientRect().top))).size;
  let barraCobre = 0; const nav = home.querySelector('.hm-nav'); const navStyle = getComputedStyle(nav);
  if (navStyle.position === 'sticky' || navStyle.position === 'fixed') {
    home.scrollTop = home.scrollHeight;
    const nr = nav.getBoundingClientRect();
    let fundo = 0;
    for (const el of home.querySelectorAll('.hm-body *')) { if (!visible(el)) continue; const r = el.getBoundingClientRect(); if (r.height > 0 && r.width > 0 && r.bottom > fundo && !el.closest('.hm-rays')) fundo = r.bottom; }
    barraCobre = Math.max(0, Math.round(fundo - nr.top));
    home.scrollTop = 0;
  }
  // 6. assento da mesa por cima do texto e botão sozinho
  const assentos = [];
  for (const mode of home.querySelectorAll('.hm-mode')) {
    const tx = mode.querySelector('.hm-mode-tx').getBoundingClientRect();
    for (const seat of mode.querySelectorAll('.hm-seat')) { const s = seat.getBoundingClientRect(); if (Math.min(s.right, tx.right) - Math.max(s.left, tx.left) > 0.2 && Math.min(s.bottom, tx.bottom) - Math.max(s.top, tx.top) > 0.2) assentos.push(1); }
  }
  // 7. selects com rótulo maior que a caixa
  const filtros = [...home.querySelectorAll('.hm-filters select')].map(s => { const c = document.createElement('canvas').getContext('2d'); const st = getComputedStyle(s); c.font = `${st.fontWeight} ${st.fontSize} ${st.fontFamily}`; return Math.round(s.clientWidth - parseFloat(st.paddingLeft) - parseFloat(st.paddingRight) - 20 - c.measureText(s.options[s.selectedIndex].text).width); });
  // 8. sobreposição: texto por cima de texto de outro elemento, texto por baixo de um botão/pílula que não é o dele, seta do perfil fora da linha
  const sobrepostos = [];
  {
    const caixas = []; const rg2 = document.createRange();
    const w3 = document.createTreeWalker(home, NodeFilter.SHOW_TEXT);
    for (let node = w3.nextNode(); node; node = w3.nextNode()) {
      if (!node.textContent.trim()) continue; const pe = node.parentElement;
      if (!visible(pe) || pe.closest('.hm-sr, [aria-hidden="true"], .hm-flag, .hm-rays')) continue;
      rg2.selectNodeContents(node);
      // Só a parte que se vê: o que passa da borda de um ancestral com overflow oculto (linhas de um nome cortado em 2) não aparece.
      const clip = q => {
        let r = { left: q.left, right: q.right, top: q.top, bottom: q.bottom };
        for (let a = pe; a && a !== home.parentElement; a = a.parentElement) {
          const st = getComputedStyle(a); const hid = v => v === 'hidden' || v === 'clip';
          if (!hid(st.overflowX) && !hid(st.overflowY)) continue;
          const ar = a.getBoundingClientRect();
          r = { left: hid(st.overflowX) ? Math.max(r.left, ar.left) : r.left, right: hid(st.overflowX) ? Math.min(r.right, ar.right) : r.right, top: hid(st.overflowY) ? Math.max(r.top, ar.top) : r.top, bottom: hid(st.overflowY) ? Math.min(r.bottom, ar.bottom) : r.bottom };
        }
        return r;
      };
      const rs = [...rg2.getClientRects()].map(clip).filter(q => q.right - q.left > 1 && q.bottom - q.top > 1);
      if (!rs.length) continue;
      caixas.push({ pe, texto: node.textContent.trim().slice(0, 14), rs });
    }
    // A barra de baixo é fixa: por cima do conteúdo que rola por baixo dela é o jeito dela; só conta o que está nela.
    const barraFixa = ['sticky', 'fixed'].includes(getComputedStyle(home.querySelector('.hm-nav')).position);
    const naBarra = e => !!e.closest('.hm-nav');
    const dentro = (a, b) => a.contains(b) || b.contains(a);
    const inter = (a, b) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 2 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 2;
    // Texto sobre texto: as caixas de linha se tocam por causa da altura de linha; só é sobreposição de verdade quando
    // mais de um quarto da menor caixa fica por cima da outra (e passa de 2px de largura).
    const interTexto = (a, b) => {
      const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      return w > 2 && h > 0.25 * Math.min(a.bottom - a.top, b.bottom - b.top);
    };
    for (let i = 0; i < caixas.length; i++) for (let j = i + 1; j < caixas.length; j++) {
      const a = caixas[i], b = caixas[j];
      if (a.pe === b.pe || dentro(a.pe, b.pe) && (a.pe.closest('button') === b.pe.closest('button')) && !a.pe.closest('button')) continue;
      if (barraFixa && naBarra(a.pe) !== naBarra(b.pe)) continue;
      if (a.rs.some(x => b.rs.some(y => interTexto(x, y)))) sobrepostos.push('texto ' + nameOf(a.pe) + ':' + a.texto + ' x ' + nameOf(b.pe) + ':' + b.texto);
    }
    const alvos = [...home.querySelectorAll('button, .hm-pill, select, [role="button"]')].filter(visible);
    for (const c of caixas) for (const alvo of alvos) {
      if (alvo.contains(c.pe)) continue;
      if (barraFixa && naBarra(c.pe) !== naBarra(alvo)) continue;
      const ar = alvo.getBoundingClientRect();
      if (ar.width < 2 || ar.height < 2) continue;
      if (c.rs.some(x => inter(x, ar))) sobrepostos.push('texto ' + nameOf(c.pe) + ':' + c.texto + ' sob ' + nameOf(alvo) + ':' + (alvo.textContent || '').trim().slice(0, 10));
    }
    for (const chev of home.querySelectorAll('.hm-chev')) {
      const cr = chev.getBoundingClientRect(); const id = chev.closest('.hm-prof-id'); if (!id || cr.width === 0) continue;
      const ir = id.getBoundingClientRect(); const tx = id.querySelector('.hm-prof-tx').getBoundingClientRect(); const av = id.querySelector('.hm-prof-av').getBoundingClientRect();
      if (cr.top < ir.top - 1 || cr.bottom > ir.bottom + 1 || cr.right > ir.right + 1) sobrepostos.push('seta fora do botão do perfil');
      if (cr.left < tx.right - 1 && cr.right > tx.left + 1 && Math.min(cr.bottom, tx.bottom) - Math.max(cr.top, tx.top) > 2) sobrepostos.push('seta sobre o texto do perfil');
      if (cr.top > Math.max(tx.bottom, av.bottom) - 2) sobrepostos.push('seta sozinha embaixo');
    }
  }
  // atalhos esticados: botão da barra de cima bem mais alto do que o conteúdo pede (sinal de que a faixa do topo foi espremida)
  const atalhosEsticados = (() => {
    const itens = [...home.querySelectorAll('.hm-nav-it')]; if (!itens.length || navSticky0()) return 0;
    const antes = itens.map(b => b.getBoundingClientRect().height);
    itens.forEach(b => { b.style.alignSelf = 'flex-start'; });
    const depois = itens.map(b => b.getBoundingClientRect().height);
    itens.forEach(b => { b.style.alignSelf = ''; });
    return Math.max(...antes.map((h, i) => h - depois[i]));
  })();
  function navSticky0() { return ['sticky', 'fixed'].includes(getComputedStyle(home.querySelector('.hm-nav')).position); }
  const topoBanda = (() => { const r = [...home.querySelectorAll('.hm-logo, .hm-pills, .hm-nav, .hm-hello')].map(e => e.getBoundingClientRect()); return Math.round(Math.max(...r.filter(x => x.top < 200).map(x => x.bottom))); })();
  const navAltura = Math.round(home.querySelector('.hm-nav').getBoundingClientRect().height); const navSticky = getComputedStyle(home.querySelector('.hm-nav')).position === 'sticky';
  return { atalhosEsticados: Math.round(atalhosEsticados), sobrepostos: [...new Set(sobrepostos)].slice(0, 6), topoBanda, truncados: [...new Set(truncados)], navAltura, navLinhas, navSticky, vh: innerHeight, quebradas: [...new Set(quebradas)], sobra, sobraDoc, foraLateral: [...new Set(foraLateral)].slice(0, 6), cortados: [...new Set(cortados)].slice(0, 6), navCortado, barraCobre, assentos: assentos.length, filtroMin: filtros.length ? Math.min(...filtros) : null, alturaHome: home.scrollHeight, rootPx: parseFloat(getComputedStyle(document.documentElement).fontSize) };
};

(async () => {
  const browser = await chromium.launch();
  const relatorio = []; let medicoes = 0; let comProblema = 0;
  for (const estado of estados) for (const tema of temas) for (const mov of movimentos) for (const tam of tamanhos) {
    const st = STATES[estado]; const px = Math.round(16 * tam / 100);
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: mov === 'reduzido' ? 'reduce' : 'no-preference', colorScheme: tema === 'dark' ? 'dark' : 'light' });
    await ctx.addInitScript(s => { try { if (s.P) localStorage.setItem('truco_P5', JSON.stringify(s.P)); if (s.hist) localStorage.setItem('truco_hist', JSON.stringify(s.hist)); localStorage.setItem('truco_dark', s.tema === 'dark' ? '1' : '0'); } catch (e) {} }, { P: st.P, hist: st.hist, tema });
    const page = await ctx.newPage(); const cdp = await ctx.newCDPSession(page);
    await cdp.send('Page.setFontSizes', { fontSizes: { standard: px, fixed: Math.round(px * 13 / 16) } });
    const errs = []; page.on('pageerror', e => errs.push(e.message.slice(0, 160)));
    if (st.user) await page.route('**/api/trpc/localAuth.profile**', r => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ result: { data: { json: st.user } } }) }));
    await page.goto(`http://localhost:${port}/`, { waitUntil: 'networkidle', timeout: 60000 });
    await page.waitForFunction(() => typeof window.saveLocalUser === 'function' && document.getElementById('home'), null, { timeout: 30000 });
    if (st.P) await page.evaluate(() => { try { TT_P.unlockedAch = ACHIEVEMENTS.map(a => a.id); saveP(); } catch (e) {} });
    await page.waitForTimeout(900);
    if (st.user) await page.evaluate(r => { try { renderHomeActiveRooms(r); } catch (e) {} }, ROOMS);
    const querFoto = !!fotos && (fotos.estados || []).includes(estado) && (fotos.tamanhos || [100]).includes(tam) && (fotos.temas || ['dark']).includes(tema) && (fotos.movimentos || ['normal']).includes(mov);
    // O jogo mostra avisos de conquista por cima do topo por alguns segundos: espera sumirem antes de fotografar.
    await page.waitForTimeout(querFoto ? 7000 : 150);
    const temaReal = await page.evaluate(() => document.body.classList.contains('dark') ? 'dark' : 'light');
    const combo = { estado, tema, temaNoCorpo: temaReal, movimento: mov, texto: tam + '%', rootPx: px, larguras: {} };
    for (const w of larguras) {
      const hv = { 320: 640, 360: 740, 390: 844, 430: 932 }[w] || 900;
      await page.setViewportSize({ width: w, height: hv }); await page.waitForTimeout(80);
      const r = await page.evaluate(medir);
      const ruins = [];
      if (r.quebradas.length) ruins.push('palavra quebrada: ' + r.quebradas.slice(0, 4).join(','));
      if (r.sobra > 0 || r.sobraDoc > 0) ruins.push(`sobra lateral ${r.sobra}/${r.sobraDoc}`);
      if (r.foraLateral.length) ruins.push('fora da tela: ' + r.foraLateral.join(','));
      if (r.cortados.length) ruins.push('texto cortado: ' + r.cortados.join(','));
      if (r.navCortado.length) ruins.push('atalho cortado: ' + r.navCortado.join(','));
      if (r.navSticky && r.navAltura > r.vh * 0.4) ruins.push(`barra ocupa ${Math.round(100 * r.navAltura / r.vh)}% da tela (${r.navAltura}px de ${r.vh}px, ${r.navLinhas} linhas)`);
      if (r.barraCobre > 0) ruins.push('barra cobre o fim: ' + r.barraCobre + 'px');
      if (r.assentos) ruins.push('assento sobre o texto: ' + r.assentos);
      if (r.sobrepostos.length) ruins.push('sobreposição: ' + r.sobrepostos.join(' | '));
      if (r.atalhosEsticados > 24) ruins.push('atalhos esticados: +' + r.atalhosEsticados + 'px');
      if (r.filtroMin !== null && r.filtroMin < 0) ruins.push('filtro cortado: ' + r.filtroMin);
      combo.larguras[w] = { ok: ruins.length === 0, ruins, topoBanda: r.topoBanda, alturaHome: r.alturaHome, navAltura: r.navAltura, navLinhas: r.navLinhas, navSticky: r.navSticky, truncados: r.truncados };
      medicoes++; if (ruins.length) comProblema++;
      if (fotos && (fotos.estados || []).includes(estado) && (fotos.larguras || []).includes(w) && (fotos.tamanhos || [100]).includes(tam) && (fotos.temas || ['dark']).includes(tema) && (fotos.movimentos || ['normal']).includes(mov)) {
        const h = Math.min(Math.max(r.alturaHome, 600), 6000);
        await page.setViewportSize({ width: w, height: h }); await page.waitForTimeout(250);
        fs.mkdirSync(fotos.dir, { recursive: true });
        await page.screenshot({ path: path.join(fotos.dir, `${estado}_${w}px_texto${tam}_${tema}.png`) });
        await page.setViewportSize({ width: w, height: hv });
      }
    }
    combo.erros = errs.slice(0, 3);
    const ruinsTodos = Object.entries(combo.larguras).filter(([, v]) => !v.ok);
    console.log(`${estado} | ${tema}(corpo:${temaReal}) | ${mov} | ${tam}% | ${ruinsTodos.length ? 'PROBLEMAS ' + ruinsTodos.map(([w, v]) => w + 'px: ' + v.ruins.join('; ')).join(' || ') : 'ok'}${errs.length ? ' | erros: ' + errs.join(';') : ''}`);
    relatorio.push(combo); await ctx.close();
  }
  await browser.close();
  fs.writeFileSync(outFile, JSON.stringify(relatorio, null, 1));
  console.log(`\nRESUMO: ${relatorio.length} combinações, ${medicoes} medições, ${comProblema} com problema`);
})();
