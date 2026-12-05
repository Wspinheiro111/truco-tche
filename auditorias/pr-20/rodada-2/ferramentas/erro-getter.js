// node erro-getter.js <porta> [rótulo]: com window.localStorage lançando SecurityError, quantos erros não tratados a página tem e de quem vêm.
const { chromium } = require('playwright');
(async () => {
  const b = await chromium.launch();
  const ctx = await b.newContext({ viewport: { width: 390, height: 844 } });
  await ctx.addInitScript(() => { Object.defineProperty(window, 'localStorage', { configurable: true, get() { throw new DOMException('bloqueado', 'SecurityError'); } }); });
  const p = await ctx.newPage(); const erros = [];
  p.on('pageerror', e => erros.push((e.stack || e.message).split('\n').slice(0, 3).join(' | ').slice(0, 260)));
  await p.goto(`http://localhost:${process.argv[2]}/`, { waitUntil: 'networkidle' });
  await p.waitForTimeout(2500);
  console.log(`${process.argv[3] || process.argv[2]}: ${erros.length} erro(s) não tratado(s)`);
  for (const e of erros) console.log('  ' + e);
  await b.close();
})();
