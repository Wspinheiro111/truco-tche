const { chromium } = require('playwright');
(async () => {
  const b = await chromium.launch();
  for (const [w, h] of [[844, 519], [844, 520], [844, 521], [844, 900], [1280, 800], [1023, 700], [1024, 700]]) {
    const ctx = await b.newContext({ viewport: { width: w, height: h } });
    const p = await ctx.newPage();
    await p.route('**/api/trpc/localAuth.profile**', r => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ result: { data: { json: { id: 1, name: 'Jogador Teste' } } } }) }));
    await p.goto('http://localhost:3100/', { waitUntil: 'networkidle' });
    await p.waitForSelector('#home .hm-nav');
    const r = await p.evaluate(() => { const h = document.getElementById('home'); const cs = getComputedStyle(h); return { nav: getComputedStyle(h.querySelector('.hm-nav')).position, spb: cs.scrollPaddingBottom, spt: cs.scrollPaddingTop }; });
    console.log(w + 'x' + h, JSON.stringify(r));
    await ctx.close();
  }
  await b.close();
})();
