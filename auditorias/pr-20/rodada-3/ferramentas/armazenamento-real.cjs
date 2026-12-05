// node armazenamento-real.cjs <porta>   (.cjs: o package.json do projeto é "type": "module"; NODE_PATH=$(npm root -g) para achar o `playwright`)
// P2-20-01 e P3-20-02 num Chromium de verdade: o que a Home mostra (e esconde) quando o armazenamento do aparelho
// está ilegível, quebrado, incoerente ou com data futura. Quem entrou é simulado respondendo localAuth.profile.
const { chromium } = require('playwright');
const port = process.argv[2] || '3100';
const NOW = Date.now();
const P = { name: 'Peão', xp: 2150, wins: 23, losses: 14, games: 37, coins: 1250, streak: 4, bestStreak: 6, unlocked: ['gauchao', 'prenda'], charStats: {} };
const H = (extra = {}) => [{ ts: NOW - 3600000, charName: 'Gauchão', charAv: '🤠', score: '12×8', result: 'win', duration: 412, ...extra }];
const CASOS = [
  { nome: 'normal (perfil e histórico coerentes)', P, hist: H() },
  { nome: 'aparelho novo (nada guardado)', P: null, hist: null },
  { nome: 'getItem lança erro (armazenamento bloqueado)', bloqueio: 'getItem', P, hist: H() },
  { nome: 'window.localStorage lança SecurityError', bloqueio: 'getter', P, hist: H() },
  { nome: 'JSON do perfil quebrado', Praw: '{"wins":', hist: H() },
  { nome: 'perfil incoerente (vitórias 5 > partidas 3)', P: { ...P, wins: 5, games: 3, losses: 0, streak: 1 }, hist: H() },
  { nome: 'perfil incoerente (seguidas 9 > vitórias 4)', P: { ...P, wins: 4, games: 10, losses: 6, streak: 9 }, hist: H() },
  { nome: 'placar e resultado discordam (5×12 mas "win")', P, hist: H({ score: '5×12' }) },
  { nome: 'placar sem vencedor no alvo (7×3)', P, hist: H({ score: '7×3' }) },
  { nome: 'data da última partida no futuro (amanhã)', P, hist: H({ ts: NOW + 86400000 }) },
  { nome: 'data da última partida 40 dias atrás', P, hist: H({ ts: NOW - 40 * 86400000 }) },
  { nome: 'histórico com lixo (array de números)', P, hist: [1, 2, 3] },
];
const ler = () => {
  const vis = id => { const e = document.getElementById(id); if (!e) return 'AUSENTE'; for (let x = e; x && x !== document.body; x = x.parentElement) { if (x.hidden || getComputedStyle(x).display === 'none') return 'escondido'; } return 'visível'; };
  const tx = id => (document.getElementById(id)?.textContent || '').trim().replace(/\s+/g, ' ');
  return { logado: getComputedStyle(document.getElementById('home-auth-logged')).display !== 'none',
    xp: vis('hm-xp'), numeros: vis('hm-stats'), vitorias: tx('hm-wins'), aproveitamento: tx('hm-rate'), seguidas: tx('hm-streak'),
    ultima: vis('hm-last'), quando: tx('hm-last-when'), placar: tx('hm-last-score'), resultado: tx('hm-last-res'),
    // O que o próprio jogo deixou guardado depois de iniciar (ele reescreve um perfil que não consegue ler).
    guardadoDepois: (() => { try { const v = localStorage.getItem('truco_P5'); return v === null ? 'nada' : v.slice(0, 60); } catch (e) { return 'ilegível'; } })() };
};
(async () => {
  const b = await chromium.launch();
  const out = [];
  for (const c of CASOS) {
    const ctx = await b.newContext({ viewport: { width: 390, height: 844 } });
    const erros = [];
    await ctx.addInitScript(({ c }) => {
      try {
        if (c.Praw) localStorage.setItem('truco_P5', c.Praw);
        else if (c.P) localStorage.setItem('truco_P5', JSON.stringify(c.P));
        if (c.hist) localStorage.setItem('truco_hist', JSON.stringify(c.hist));
      } catch (e) {}
      if (c.bloqueio === 'getItem') { const orig = Storage.prototype.getItem; Storage.prototype.getItem = function (k) { if (String(k).startsWith('truco_P5') || String(k).startsWith('truco_hist')) throw new DOMException('bloqueado', 'SecurityError'); return orig.call(this, k); }; }
      if (c.bloqueio === 'getter') { Object.defineProperty(window, 'localStorage', { configurable: true, get() { throw new DOMException('bloqueado', 'SecurityError'); } }); }
    }, { c });
    const p = await ctx.newPage();
    p.on('pageerror', e => erros.push(e.message.slice(0, 140)));
    await p.route('**/api/trpc/localAuth.profile**', r => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ result: { data: { json: { id: 1, name: 'Jogador Teste' } } } }) }));
    await p.goto(`http://localhost:${port}/`, { waitUntil: 'networkidle' });
    await p.waitForSelector('#home .hm-nav');
    await p.waitForTimeout(2500);
    const r = await p.evaluate(ler);
    out.push({ caso: c.nome, ...r, errosNaPagina: erros.length });
    console.log(`${c.nome}\n   logado=${r.logado} | perfil: xp=${r.xp} números=${r.numeros} (${r.vitorias}; ${r.aproveitamento}; ${r.seguidas}) | última: ${r.ultima} "${r.quando}" ${r.placar} ${r.resultado} | perfil guardado depois do jogo iniciar: ${r.guardadoDepois} | erros de página: ${erros.length}${erros.length ? ' ' + erros.join(' / ') : ''}`);
    await ctx.close();
  }
  await b.close();
})();
