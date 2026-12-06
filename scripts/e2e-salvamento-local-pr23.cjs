/*
 * P3-23-22 (rodada 4 do PR #23): o salvamento local da partida contra a máquina, num navegador de
 * verdade (Chromium). NÃO corrige nada: documenta e prova, com o jogo completo carregado, que o
 * defeito é antigo (a função `saveGameState` é idêntica na main) e mostra o comportamento atual:
 *
 *   1. depois de começar uma partida e de jogar uma carta, `localStorage.truco_save` nunca existe;
 *   2. a causa é `{G,ts}` (a função salva um `G` que ninguém declara; o erro é engolido pelo
 *      try/catch); o jogo usa `TT_G`;
 *   3. ao recarregar a página, `checkSavedGame()` não acha nada e não pergunta "Continuar?".
 *
 * Decisão do Will (rodada 4): o salvamento fica para outra tarefa; este script só fixa o que existe
 * hoje, para a correção futura mudar a expectativa de propósito.
 *
 * Uso: BASE_URL=http://localhost:3001 node scripts/e2e-salvamento-local-pr23.cjs
 */
const { chromium } = require('playwright');

const BASE_URL = process.env.BASE_URL || 'http://localhost:3001';
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASSOU' : 'FALHOU'}  ${name}${detail ? ' — ' + detail : ''}`);
}

(async () => {
  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  const jsErrors = [];
  const dialogs = [];
  page.on('pageerror', e => jsErrors.push(e.message));
  page.on('dialog', d => { dialogs.push(d.message()); d.dismiss(); });
  await page.goto(BASE_URL, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => typeof window.trpcMutation === 'function' && typeof window.saveLocalUser === 'function');
  await page.evaluate(() => localStorage.setItem('truco_ob_done', '1'));
  const tag = Date.now().toString(36);
  await page.evaluate(async tag => {
    const res = await window.trpcMutation('localAuth.register', { name: `Salva ${tag.slice(-4)}`, email: `salva-${tag}@teste.local`, password: 'senha-de-teste-123' });
    window.saveLocalUser(res.user);
  }, tag);
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForFunction(() => typeof startGame === 'function' && !!window.localUser);

  // O jogo que o navegador carregou tem a função como na main.
  const fn = await page.evaluate(() => saveGameState.toString().replace(/\s+/g, ''));
  check('saveGameState no navegador é o texto de sempre (grava `{G,ts}`)', fn === "functionsaveGameState(){if(TT_G.phase==='game_over'||!TT_G.char)return;try{localStorage.setItem('truco_save',JSON.stringify({G,ts:Date.now()}));}catch(e){}}", fn.slice(0, 140));

  // Uma partida de verdade contra a máquina, com uma carta jogada pelo clique do jogador.
  await page.evaluate(() => { localStorage.removeItem('truco_save'); startGame(CHARS[1]); });
  await page.waitForFunction(() => TT_G && TT_G.pHand && TT_G.pHand.length === 3);
  await page.waitForTimeout(600); // o salvamento é agendado com setTimeout(saveGameState, 200) na partida e na mão
  const afterStart = await page.evaluate(() => ({ save: localStorage.getItem('truco_save'), phase: TT_G.phase, hand: TT_G.pHand.length }));
  check('partida começou e o salvamento agendado rodou, mas truco_save NÃO existe', afterStart.save === null && afterStart.phase === 'playing' && afterStart.hand === 3, JSON.stringify(afterStart));

  // A carta sai pela função que o clique na mão chama (humanPlay), na vez do jogador.
  await page.waitForFunction(() => TT_G.turn === 'hu' && TT_G.phase === 'playing' && TT_G.pHand.length === 3, null, { timeout: 15000 }).catch(() => {});
  const played = await page.evaluate(() => { if (TT_G.turn !== 'hu' || !TT_G.pHand.length) return false; humanPlay(0); return true; });
  await page.waitForTimeout(1500);
  const afterPlay = await page.evaluate(() => ({ save: localStorage.getItem('truco_save'), table: (TT_G.table || []).length, hand: TT_G.pHand.length }));
  check('depois de uma carta jogada o jogo andou e truco_save continua inexistente', played && afterPlay.save === null && afterPlay.hand <= 2, JSON.stringify(afterPlay));

  // A causa, medida no próprio navegador: `G` não é declarado; o erro fica no try/catch da função.
  const cause = await page.evaluate(() => {
    let typeofG = typeof G;
    let thrown = null;
    try { JSON.stringify({ G, ts: 1 }); } catch (e) { thrown = `${e.name}: ${e.message}`; }
    saveGameState();
    return { typeofG, thrown, save: localStorage.getItem('truco_save') };
  });
  check('causa: `G` não existe (ReferenceError engolido), então nada é gravado', cause.typeofG === 'undefined' && /ReferenceError: G is not defined/.test(cause.thrown || '') && cause.save === null, JSON.stringify(cause));

  // Recarregar a página: não há o que restaurar e a pergunta "Continuar?" não aparece.
  dialogs.length = 0;
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForFunction(() => typeof checkSavedGame === 'function');
  const restored = await page.evaluate(() => ({ found: checkSavedGame(), save: localStorage.getItem('truco_save') }));
  check('ao recarregar, checkSavedGame() não acha partida e não pergunta "Continuar?"', restored.found === false && restored.save === null && dialogs.every(text => !/Partida inacabada/.test(text)), JSON.stringify({ restored, dialogs }));

  check('nenhum erro de JavaScript não tratado durante o teste', jsErrors.length === 0, jsErrors.join(' | ') || undefined);
  await browser.close();
  const failed = results.filter(r => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} verificações passaram`);
  process.exit(failed.length ? 1 : 0);
})().catch(e => { console.error('ERRO NO TESTE', e); process.exit(1); });
