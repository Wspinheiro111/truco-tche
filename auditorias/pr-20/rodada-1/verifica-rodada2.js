const { chromium } = require('playwright');
const NOW = Date.now();
(async () => {
  const browser = await chromium.launch();
  const out = {};
  // 1) singular nas contas
  {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const P = { name: 'Peão', xp: 120, wins: 1, losses: 0, games: 1, coins: 5, streak: 1, bestStreak: 1, unlocked: [], charStats: {} };
    await ctx.addInitScript(s => { localStorage.setItem('truco_P5', JSON.stringify(s.P)); localStorage.setItem('truco_hist', JSON.stringify(s.h)); }, { P, h: [{ ts: NOW - 3600e3, charName: 'Gauchão', charAv: '🤠', score: '12×8', result: 'win' }] });
    const page = await ctx.newPage();
    await page.route('**/api/trpc/localAuth.profile**', r => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ result: { data: { json: { id: 1, name: 'Ana' } } } }) }));
    await page.goto('http://localhost:3100/', { waitUntil: 'networkidle' });
    await page.waitForFunction(() => typeof window.saveLocalUser === 'function');
    await page.waitForTimeout(1200);
    out.singular = await page.evaluate(() => document.getElementById('hm-stats').innerText.replace(/\n/g, ' | '));
    // virou o dia: simula volta a aparecer
    await page.evaluate(() => { const real = Date.now; Date.now = () => real() + 26 * 3600e3; document.dispatchEvent(new Event('visibilitychange')); });
    await page.waitForTimeout(300);
    out.diaSeguinte = await page.evaluate(() => document.getElementById('hm-last-when').textContent);
    await ctx.close();
  }
  // 2) nav no desktop com letra grande
  for (const [root, widths] of [[16, [1024, 1100, 1152, 1280]], [20, [1024, 1060, 1100, 1152, 1280]], [24, [1024, 1100, 1152, 1199, 1280]]]) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await ctx.newPage();
    await page.goto('http://localhost:3100/', { waitUntil: 'networkidle' });
    await page.waitForFunction(() => typeof window.saveLocalUser === 'function');
    await page.addStyleTag({ content: `html{font-size:${root}px!important}` });
    await page.waitForTimeout(500);
    for (const w of widths) {
      await page.setViewportSize({ width: w, height: 900 });
      await page.waitForTimeout(80);
      const r = await page.evaluate(() => {
        const h1 = document.querySelector('#home .hm-logo h1').getBoundingClientRect();
        const items = [...document.querySelectorAll('#home .hm-nav-it')].map(e => e.getBoundingClientRect());
        const pills = document.querySelector('#home .hm-pills').getBoundingClientRect();
        const hello = document.querySelector('#home .hm-hello').getBoundingClientRect();
        const overH1 = items.some(b => b.left < h1.right + 1 && b.right > h1.left && b.top < h1.bottom && b.bottom > h1.top);
        const navBottom = Math.max(...items.map(b => b.bottom));
        const rows = new Set(items.map(b => Math.round(b.top))).size;
        const overPills = items.some(b => b.right > pills.left + 1 && b.left < pills.right && b.top < pills.bottom && b.bottom > pills.top && pills.width > 0 && getComputedStyle(document.querySelector('#home .hm-pills')).display !== 'none' && false);
        return { overH1, rows, navBottom: Math.round(navBottom), helloTop: Math.round(hello.top), over: document.getElementById('home').scrollWidth - document.getElementById('home').clientWidth };
      });
      out[`nav-${root}px-${w}`] = r;
    }
    await ctx.close();
  }
  // 3) celular 320 com 24px
  for (const [w, root] of [[320, 24], [336, 24], [320, 16], [360, 24]]) {
    const ctx = await browser.newContext({ viewport: { width: w, height: 800 } });
    const page = await ctx.newPage();
    await page.goto('http://localhost:3100/', { waitUntil: 'networkidle' });
    await page.waitForFunction(() => typeof window.saveLocalUser === 'function');
    await page.addStyleTag({ content: `html{font-size:${root}px!important}` });
    await page.waitForTimeout(500);
    const r = await page.evaluate(() => {
      const items = [...document.querySelectorAll('#home .hm-nav-it')];
      const boxes = items.map(e => { const s = e.querySelector('span:last-child'); const r = s.getBoundingClientRect(); return [r.left, r.right]; });
      let overlap = 0; for (let i = 1; i < boxes.length; i++) overlap = Math.min(overlap, boxes[i][0] - boxes[i - 1][1]);
      const tx = document.querySelector('#home .hm-copa-tx b').getBoundingClientRect();
      const go = document.querySelector('#home .hm-copa .hm-btn').getBoundingClientRect();
      const sideBySide = go.left < tx.right + 1 && go.right > tx.left && go.top < tx.bottom && go.bottom > tx.top;
      return { menorFolgaDock: Math.round(overlap * 10) / 10, tituloSobBotao: sideBySide, botaoAbaixo: go.top >= tx.bottom - 1 };
    });
    out[`celular-${w}-${root}px`] = r;
    await ctx.close();
  }
  // 4) ordem do Tab
  for (const [w, h] of [[1280, 900], [1024, 900], [390, 844]]) {
    const ctx = await browser.newContext({ viewport: { width: w, height: h } });
    const page = await ctx.newPage();
    await page.route('**/api/trpc/localAuth.profile**', r => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ result: { data: { json: { id: 1, name: 'Ana' } } } }) }));
    await page.goto('http://localhost:3100/', { waitUntil: 'networkidle' });
    await page.waitForFunction(() => typeof window.saveLocalUser === 'function');
    await page.waitForTimeout(1000);
    await page.evaluate(() => { document.activeElement && document.activeElement.blur(); window.scrollTo(0, 0); });
    const seq = [];
    for (let i = 0; i < 9; i++) {
      await page.keyboard.press('Tab');
      seq.push(await page.evaluate(() => { const a = document.activeElement; const r = a.getBoundingClientRect(); return (a.innerText || a.getAttribute('aria-label') || a.id || a.tagName).trim().split('\n')[0].slice(0, 16) + '@' + Math.round(r.left) + ',' + Math.round(r.top + window.scrollY); }));
    }
    out[`tab-${w}`] = seq.join(' > ');
    await ctx.close();
  }
  await browser.close();
  console.log(JSON.stringify(out, null, 1));
})();
