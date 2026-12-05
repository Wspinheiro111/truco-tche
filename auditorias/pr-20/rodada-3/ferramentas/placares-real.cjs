// node placares-real.cjs <porta> [saida.json]   (.cjs: o package.json do projeto é "type": "module"; precisa do pacote `playwright` visível, por exemplo NODE_PATH=$(npm root -g))
// Missão 1 / P3-20-02 num Chromium de verdade: a Home montada, lendo o histórico que está no aparelho, mostra a última
// partida quando o placar é um que o jogo consegue gravar e esconde quando não é (22×1, 12×14, 16×15, 99×98...).
// Quem entrou é simulado respondendo localAuth.profile (sem banco). Para cada caso: aparece ou não, e com qual texto.
const { chromium } = require('playwright');
const fs = require('fs');
const port = process.argv[2] || '3100';
const saida = process.argv[3];
const NOW = Date.now();
const P = { name: 'Peão', xp: 2150, wins: 23, losses: 14, games: 37, coins: 1250, streak: 4, bestStreak: 6, unlocked: ['gauchao', 'prenda'], charStats: {} };
const H = (score, result, extra = {}) => [{ ts: NOW - 3600000, charName: 'Gauchão', charAv: '🤠', score, result, duration: 412, ...extra }];
// aparece: o que a Home tem de fazer. "meus×dele" é o formato que o jogo grava; result diz quem ganhou.
const CASOS = [
  // o que o jogo grava de verdade: meta 12 (e passando da meta), meta 15
  ['12×0', 'win', true], ['12×8', 'win', true], ['12×11', 'win', true], ['13×11', 'win', true], ['17×11', 'win', true],
  ['0×12', 'lose', true], ['11×12', 'lose', true], ['11×17', 'lose', true],
  ['15×0', 'win', true], ['15×14', 'win', true], ['18×11', 'win', true] /* meta 15: vencedor de 15 a 20, perdedor de 0 a 14 */, ['20×14', 'win', true], ['14×15', 'lose', true], ['14×20', 'lose', true],
  // o que o jogo não consegue gravar: o parecer (16×15, 99×98), os dois defeitos do motor (22×1, 12×14) e vizinhos
  ['16×15', 'win', false], ['15×16', 'lose', false], ['99×98', 'win', false], ['98×99', 'lose', false],
  ['22×1', 'win', false], ['1×22', 'lose', false], ['12×14', 'lose', false], ['14×12', 'win', false],
  ['13×12', 'win', false], ['14×13', 'win', false], ['21×14', 'win', false], ['20×15', 'win', false],
  ['12×12', 'win', false], ['0×0', 'win', false], ['11×0', 'win', false], ['12×8', 'lose', false], ['8×12', 'win', false],
  ['12 × 8', 'win', false], ['012×8', 'win', false], ['12×08', 'win', false], ['12×8 ', 'win', false], ['12x8', 'win', false],
];
const ler = () => {
  const vis = id => { const e = document.getElementById(id); if (!e) return false; for (let x = e; x && x !== document.body; x = x.parentElement) { if (x.hidden || getComputedStyle(x).display === 'none' || getComputedStyle(x).visibility === 'hidden') return false; } return true; };
  const tx = id => (document.getElementById(id)?.textContent || '').trim().replace(/\s+/g, ' ');
  return { logado: getComputedStyle(document.getElementById('home-auth-logged')).display !== 'none', ultima: vis('hm-last'), placar: tx('hm-last-score'), resultado: tx('hm-last-res'), vitorias: tx('hm-wins') };
};
(async () => {
  const b = await chromium.launch();
  const out = [];
  let erros = 0;
  for (const [score, result, esperado] of CASOS) {
    const ctx = await b.newContext({ viewport: { width: 390, height: 844 } });
    await ctx.addInitScript(({ P, hist }) => { try { localStorage.setItem('truco_P5', JSON.stringify(P)); localStorage.setItem('truco_hist', JSON.stringify(hist)); } catch (e) {} }, { P, hist: H(score, result) });
    const p = await ctx.newPage();
    const pageErrors = [];
    p.on('pageerror', e => pageErrors.push(e.message.slice(0, 140)));
    await p.route('**/api/trpc/localAuth.profile**', r => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ result: { data: { json: { id: 1, name: 'Jogador Teste' } } } }) }));
    await p.goto(`http://localhost:${port}/`, { waitUntil: 'networkidle' });
    await p.waitForSelector('#home .hm-nav');
    await p.waitForTimeout(1500);
    const r = await p.evaluate(ler);
    // A Home escreve "12 × 8" (com espaços finos em volta do ×): compara sem espaço, e o texto do resultado tem de combinar com `result`.
    const sem = t => t.replace(/\s+/g, '');
    const rotulo = result === 'win' ? 'Vitória' : 'Derrota';
    const ok = r.logado && r.ultima === esperado && (!esperado || (sem(r.placar) === score && r.resultado.includes(rotulo)));
    if (!ok) erros++;
    out.push({ placar: score, resultado: result, esperado, ...r, ok, errosNaPagina: pageErrors.length });
    console.log(`${ok ? 'ok  ' : 'ERRO'} ${JSON.stringify(score).padEnd(10)} ${result.padEnd(4)} esperado=${esperado ? 'aparece' : 'some   '} | logado=${r.logado} última=${r.ultima ? 'aparece' : 'some'} "${r.placar}" ${r.resultado} | erros na página: ${pageErrors.length}`);
    await ctx.close();
  }
  await b.close();
  console.log(`\n${CASOS.length} casos, ${erros} fora do esperado`);
  if (saida) fs.writeFileSync(saida, JSON.stringify(out, null, 1));
  process.exit(erros ? 1 : 0);
})();
