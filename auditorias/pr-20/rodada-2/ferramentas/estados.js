// Estados da Home usados nas validações da rodada 2 (sem banco: o login é simulado na resposta de localAuth.profile).
const NOW = Date.now();
const P = { name: 'Peão', xp: 2150, wins: 23, losses: 14, games: 37, coins: 1250, streak: 4, bestStreak: 6, unlocked: ['gauchao', 'prenda'], charStats: {} };
const HIST = [{ ts: NOW - 3600e3, charName: 'Gauchão', charAv: '🤠', score: '12×8', result: 'win', duration: 412 }];
const LONG_P = { name: 'Peão', xp: 987654, wins: 12345, losses: 7655, games: 20000, coins: 9876543, streak: 1234, bestStreak: 2000, unlocked: ['gauchao', 'prenda'], charStats: {} };
const LONG_HIST = [{ ts: NOW - 5 * 86400e3, charName: 'Dona Bernardina da Fronteira Oeste', charAv: '👵', score: '11×12', result: 'lose', duration: 900 }];
const ROOMS = [
  { code: 'ABC123', hostName: 'Guilherme Souza', mode: '1v1', stakeTier: 'alto', region: 'RS' },
  { code: 'XYZ789', hostName: 'Ana', mode: 'desafio', stakeTier: 'amistoso', region: 'SC' },
];
module.exports.STATES = {
  'visitante-sem-historico': { user: null, P: null, hist: null },
  'visitante-com-historico': { user: null, P, hist: HIST },
  'jogador': { user: { id: 1, name: 'Jogador Teste' }, P, hist: HIST },
  'jogador-novo': { user: { id: 2, name: 'Ana' }, P: null, hist: null },
  'admin': { user: { id: 3, name: 'Jogador Teste', role: 'admin', email: 'admin@teste.local' }, P, hist: HIST },
  'extenso': { user: { id: 4, name: 'Maximiliano Albuquerque-Vasconcelos dos Santos Figueiredo Neto' }, P: LONG_P, hist: LONG_HIST },
};
module.exports.ROOMS = ROOMS;

/** Abre a Home no estado pedido. `opts`: { port, w, h, theme: 'dark'|'light', reduced: bool, rootPx, semReadingFlow } */
module.exports.openHome = async function openHome(browser, stateName, opts = {}) {
  const state = module.exports.STATES[stateName];
  const { port = 3100, w = 390, h = 844, theme = null, reduced = false, semReadingFlow = false, rooms = true, dsf = 1 } = opts;
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: dsf, reducedMotion: reduced ? 'reduce' : 'no-preference' });
  await ctx.addInitScript(s => {
    try {
      if (s.P) localStorage.setItem('truco_P5', JSON.stringify(s.P));
      if (s.hist) localStorage.setItem('truco_hist', JSON.stringify(s.hist));
      if (s.theme) localStorage.setItem('truco_dark', s.theme === 'dark' ? '1' : '0');
      if (s.P) { /* evita os avisos de conquista por cima */ }
    } catch (e) {}
    if (s.semReadingFlow) {
      const original = CSS.supports.bind(CSS);
      CSS.supports = function (a, b) { if (String(a).includes('reading-flow') || String(b || '').includes('reading-flow')) return false; return original.apply(CSS, arguments); };
    }
  }, { P: state.P, hist: state.hist, theme, semReadingFlow });
  const page = await ctx.newPage();
  const errs = [];
  page.on('pageerror', e => errs.push(e.message.slice(0, 160)));
  if (state.user) await page.route('**/api/trpc/localAuth.profile**', r => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ result: { data: { json: state.user } } }) }));
  await page.goto(`http://localhost:${port}/`, { waitUntil: 'networkidle', timeout: 60000 });
  await page.waitForFunction(() => typeof window.saveLocalUser === 'function' && document.getElementById('home'), null, { timeout: 30000 });
  if (state.P) await page.evaluate(() => { try { TT_P.unlockedAch = ACHIEVEMENTS.map(a => a.id); saveP(); } catch (e) {} });
  if (semReadingFlow) await page.addStyleTag({ content: '#home.hm .hm-app,#home.hm .hm-body{reading-flow:normal!important}' });
  await page.waitForTimeout(900);
  if (rooms && state.user) await page.evaluate(r => { try { renderHomeActiveRooms(r); } catch (e) { window.__roomErr = String(e); } }, ROOMS);
  return { ctx, page, errs };
};
