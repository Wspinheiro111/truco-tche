/* Marcador de pontos (PR #61, rodada 2): confere no navegador, achado por achado.
 * Uso: BASE_URL=http://127.0.0.1:3001 [BROWSER=chromium|firefox|webkit] [PW=/caminho/do/playwright] node scripts/e2e-marcador.cjs
 * Servidor de dev sem banco basta (NODE_ENV=development). O login é simulado com page.route (localAuth.login). */
const { chromium, firefox, webkit } = require(process.env.PW || 'playwright');
const BASE = process.env.BASE_URL || 'http://127.0.0.1:3001';
const kind = process.env.BROWSER || 'chromium';
const launcher = { chromium, firefox, webkit }[kind];
const results = [];
const check = (id, ok, detail = '') => { results.push({ id, ok: !!ok }); console.log(`${ok ? 'PASS' : 'FAIL'} ${id}${detail ? ' — ' + detail : ''}`); };
const USER = { id: 1, name: 'Ana', email: 'ana@example.com', role: 'user' };

async function novaPagina(browser, opts = {}) {
  const ctx = opts.ctx || await browser.newContext({ viewport: opts.viewport || { width: 390, height: 844 }, serviceWorkers: 'block' });
  const page = await ctx.newPage();
  await page.route('**/api/trpc/localAuth.login**', r => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ result: { data: { json: { user: USER } } } }) }));
  if (opts.logado) await page.route('**/api/trpc/localAuth.profile**', r => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ result: { data: { json: USER } } }) }));
  if (opts.logado) await ctx.addInitScript(u => { try { localStorage.setItem('truco_local_user', JSON.stringify(u)); } catch (e) {} }, USER);
  await page.goto(BASE + '/');
  await page.waitForSelector('#home .hm-nav', { timeout: 30000 });
  await page.waitForFunction(() => typeof window.show === 'function' && typeof window.openMarcador === 'function', null, { timeout: 30000 });
  return { page, ctx };
}
const telaAtiva = page => page.evaluate(() => [...document.querySelectorAll('.scr.on')].map(e => e.id).join(','));
const abre = page => page.evaluate(() => window.openMarcador());
const pts = (page, l) => page.textContent(`[data-pts="${l}"]`);

(async () => {
  const browser = await launcher.launch();
  // ── P2-061-01: login e cadastro voltam ao marcador
  {
    const { page, ctx } = await novaPagina(browser);
    await page.click('.hm-nav [onclick*="openMarcador"]');
    await page.waitForTimeout(300);
    const info = (await page.textContent('#la-login-info')) || '';
    check('P2-061-01a visitante vê o pedido de entrada do marcador (sem falar de jogar online)', /marcador/i.test(info) && !/online/i.test(info), info);
    check('P2-061-01b a tela do marcador não abre sem conta', (await telaAtiva(page)) !== 'marcador-scr');
    await page.fill('#li-email', 'ana@example.com');
    await page.fill('#li-password', 'senha-segura-1');
    await page.click('#li-submit');
    await page.waitForFunction(() => document.querySelector('#marcador-scr.on'), null, { timeout: 8000 }).catch(() => {});
    check('P2-061-01c depois do login o jogador cai no marcador, não no lobby online', (await telaAtiva(page)) === 'marcador-scr', await telaAtiva(page));
    check('P3-061-03a o foco vai para o título ao abrir', await page.evaluate(() => document.activeElement && document.activeElement.id) === 'marcador-titulo');
    await ctx.close();
  }
  // ── P2-061-02, P3-061-04, P3-061-03b: meta, abas, anúncio
  {
    const { page, ctx } = await novaPagina(browser, { logado: true });
    await abre(page);
    for (let i = 0; i < 15; i++) await page.click('[data-mc="nos:1"]');
    for (let i = 0; i < 13; i++) await page.click('[data-mc="eles:1"]');
    const antes = await page.evaluate(() => localStorage.getItem('truco_marcador_v1'));
    let dialogos = 0;
    page.once('dialog', d => { dialogos++; d.dismiss(); });
    await page.selectOption('#mc-meta', '24');
    await page.waitForTimeout(150);
    check('P2-061-02a trocar a meta com jogo em andamento pergunta antes', dialogos === 1);
    check('P2-061-02b cancelar mantém placar, meta exibida e armazenamento', (await pts(page, 'nos')) === '15' && (await pts(page, 'eles')) === '13' && (await page.inputValue('#mc-meta')) === '18' && (await page.evaluate(() => localStorage.getItem('truco_marcador_v1'))) === antes);
    page.once('dialog', d => d.accept());
    await page.selectOption('#mc-meta', '24');
    await page.waitForTimeout(150);
    check('P2-061-02c confirmar zera e grava a nova meta', (await pts(page, 'nos')) === '0' && (await page.evaluate(() => JSON.parse(localStorage.getItem('truco_marcador_v1')).meta)) === 24);
    // outra aba
    const p2 = await ctx.newPage();
    await p2.route('**/api/trpc/localAuth.profile**', r => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ result: { data: { json: USER } } }) }));
    await p2.goto(BASE + '/');
    await p2.waitForFunction(() => typeof window.show === 'function' && typeof window.openMarcador === 'function', null, { timeout: 30000 });
    await p2.evaluate(() => window.openMarcador());
    for (let i = 0; i < 4; i++) await p2.click('[data-mc="nos:1"]');
    await page.waitForTimeout(300);
    check('P3-061-04a a primeira aba acompanha a segunda', (await pts(page, 'nos')) === '4', await pts(page, 'nos'));
    await page.click('[data-mc="eles:1"]');
    const g = await page.evaluate(() => JSON.parse(localStorage.getItem('truco_marcador_v1')));
    check('P3-061-04b mexer na primeira aba não apaga o que a segunda fez', g.nos === 4 && g.eles === 1, JSON.stringify(g));
    await p2.close();
    // vitória anunciada
    page.on('dialog', d => d.accept());
    await page.selectOption('#mc-meta', '12');
    for (let i = 0; i < 12; i++) if (await page.isEnabled('[data-mc="nos:1"]')) await page.click('[data-mc="nos:1"]');
    check('P3-061-03b a vitória é anunciada numa região role=status', (await page.getAttribute('[data-mc-aviso]', 'role')) === 'status' && /Nós ganhamos/.test(await page.textContent('[data-mc-aviso]')));
    // P3-061-01: estado impossível
    await page.evaluate(() => localStorage.setItem('truco_marcador_v1', JSON.stringify({ nos: 18, eles: 18, meta: 18 })));
    await page.reload();
    await page.waitForFunction(() => typeof window.show === 'function' && typeof window.openMarcador === 'function', null, { timeout: 30000 });
    await page.evaluate(() => window.openMarcador());
    check('P3-061-01 estado com dois vencedores volta a zero', (await pts(page, 'nos')) === '0' && (await pts(page, 'eles')) === '0');
    await ctx.close();
  }
  // ── P2-061-03: telas baixas, paisagem, letra 200%
  const telas = [['320x568', 320, 568], ['360x640', 360, 640], ['390x844', 390, 844], ['paisagem 844x390', 844, 390], ['paisagem 568x320', 568, 320]];
  for (const [nome, w, h] of telas) for (const escala of [1, 2]) {
    const { page, ctx } = await novaPagina(browser, { logado: true, viewport: { width: w, height: h } });
    if (escala === 2) await page.addStyleTag({ content: 'html{font-size:200% !important}' });
    await abre(page);
    await page.waitForTimeout(200);
    const sels = ['[data-mc-meta]', '[data-mc="nos:-1"]', '[data-mc="nos:1"]', '[data-mc="eles:-1"]', '[data-mc="eles:1"]', '[data-mc-novo]', '.mc-cta-btn:nth-child(1)', '.mc-cta-btn:nth-child(2)', '#marcador-scr .back-btn'];
    let falhas = [];
    for (const s of sels) {
      const el = page.locator(`#marcador-scr ${s}`.replace('#marcador-scr #marcador-scr', '#marcador-scr')).first();
      await el.scrollIntoViewIfNeeded().catch(() => {});
      const r = await el.evaluate(e => { const b = e.getBoundingClientRect(); const cx = b.left + b.width / 2, cy = b.top + b.height / 2; const top = document.elementFromPoint(cx, cy); return { dentro: b.top >= 0 && b.bottom <= innerHeight + 1 && b.left >= 0 && b.right <= innerWidth + 1, livre: !!top && (top === e || e.contains(top) || top.contains(e)) }; }).catch(() => ({ dentro: false, livre: false }));
      if (!r.dentro || !r.livre) falhas.push(s + (r.dentro ? ' coberto' : ' fora da tela'));
    }
    const horiz = await page.evaluate(() => { const s = document.getElementById('marcador-scr'); return s.scrollWidth <= s.clientWidth + 1; });
    if (!horiz) falhas.push('rolagem horizontal');
    check(`P2-061-03 ${nome} letra ${escala * 100}%: todos os controles alcançáveis e livres`, falhas.length === 0, falhas.join('; '));
    await ctx.close();
  }
  await browser.close();
  const ruins = results.filter(r => !r.ok).length;
  console.log(`\n${kind}: ${results.length - ruins}/${results.length} passaram`);
  process.exit(ruins ? 1 : 0);
})().catch(e => { console.error('ERRO', e); process.exit(2); });
