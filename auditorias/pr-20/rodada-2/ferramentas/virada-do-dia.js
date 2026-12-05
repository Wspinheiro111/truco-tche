// node virada-do-dia.js <porta>
// P3-20-02 num Chromium de verdade, com o relógio da página controlado (page.clock): a Home aberta e parada na virada do dia
// troca "hoje" por "ontem" sozinha, e uma partida com data de amanhã nunca aparece como "hoje".
const { chromium } = require('playwright');
const port = process.argv[2] || '3100';
const rotulo = p => p.evaluate(() => (document.getElementById('hm-last-when')?.textContent || '').trim().replace(/\s+/g, ' '));
(async () => {
  const b = await chromium.launch();
  const ctx = await b.newContext({ viewport: { width: 390, height: 844 }, timezoneId: 'America/Sao_Paulo' });
  const p = await ctx.newPage();
  const inicio = new Date('2026-12-04T02:59:50Z'); // 23:59:50 em São Paulo (UTC-3), 10 s antes da meia-noite
  await ctx.addInitScript(({ ts }) => {
    localStorage.setItem('truco_P5', JSON.stringify({ name: 'Peão', xp: 2150, wins: 23, losses: 14, games: 37, coins: 1250, streak: 4, bestStreak: 6, unlocked: [], charStats: {} }));
    localStorage.setItem('truco_hist', JSON.stringify([{ ts, charName: 'Gauchão', charAv: '🤠', score: '12×8', result: 'win', duration: 412 }]));
  }, { ts: inicio.getTime() - 3600_000 });
  await p.clock.install({ time: inicio });
  await p.route('**/api/trpc/localAuth.profile**', r => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ result: { data: { json: { id: 1, name: 'Jogador Teste' } } } }) }));
  await p.goto(`http://localhost:${port}/`, { waitUntil: 'domcontentloaded' });
  await p.waitForSelector('#home .hm-nav');
  await p.clock.runFor(3000);
  console.log('23:59:53 (São Paulo):', JSON.stringify(await rotulo(p)));
  await p.clock.runFor(10_000); // passa da meia-noite (+1 s de folga do temporizador)
  await p.clock.runFor(1000);
  console.log('00:00:04 do dia seguinte:', JSON.stringify(await rotulo(p)), '(sem tocar em nada)');
  await p.clock.runFor(24 * 3600_000); // e na noite seguinte
  console.log('00:00:04 do dia depois:', JSON.stringify(await rotulo(p)));
  await b.close();
})();
