/*
 * P3-23-23 (rodada 4 do PR #23) num navegador de verdade (Chromium), servidor e MySQL reais: o
 * aviso "o adversário desconectou, aguardando reconexão" não depende de o jogador ter visto o
 * evento ao vivo. O jogador B perde a conexão; A vê a faixa pelo evento ao vivo; A RECARREGA a
 * página (perde o evento) e a faixa volta sozinha, a partir do estado que o servidor manda, com o
 * tempo que falta; a contagem não reinicia a cada estado; quando B volta, a faixa some.
 *
 * Uso: BASE_URL=http://localhost:3001 node scripts/e2e-presenca-pr23.cjs
 */
const { chromium } = require('playwright');

const BASE_URL = process.env.BASE_URL || 'http://localhost:3001';
const results = [];
const jsErrors = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASSOU' : 'FALHOU'}  ${name}${detail ? ' — ' + detail : ''}`);
}
const wait = ms => new Promise(r => setTimeout(r, ms));

async function newPage(browser, label) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  page.on('pageerror', e => jsErrors.push(`${label}: ${e.message}`));
  page.on('dialog', d => d.accept());
  await page.goto(BASE_URL, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => typeof window.trpcMutation === 'function' && typeof window.saveLocalUser === 'function');
  await page.evaluate(() => localStorage.setItem('truco_ob_done', '1'));
  return { context, page };
}

async function register(page, prefix) {
  const tag = Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  return page.evaluate(async ({ prefix, tag }) => {
    const res = await window.trpcMutation('localAuth.register', { name: `${prefix} ${tag.slice(-4)}`, email: `${prefix.toLowerCase()}-${tag}@teste.local`, password: 'senha-de-teste-123' });
    window.saveLocalUser(res.user);
    return res.user;
  }, { prefix, tag });
}

const banner = page => page.evaluate(() => {
  const el = document.getElementById('sio-conn-banner');
  return { shown: !!el && el.style.display !== 'none', text: el ? el.textContent : '', presence: window._ogOpponentPresence };
});
const seconds = text => { const m = /(\d+)s/.exec(text || ''); return m ? Number(m[1]) : null; };

(async () => {
  const browser = await chromium.launch();
  const a = await newPage(browser, 'A');
  const b = await newPage(browser, 'B');
  await register(a.page, 'PresA');
  const ub = await register(b.page, 'PresB');
  for (const p of [a.page, b.page]) {
    await p.evaluate(() => { ensureSocket(); });
    await p.waitForFunction(() => sioAuthenticated, null, { timeout: 15000 });
  }
  await a.page.evaluate(() => { openOnlineLobby(); socketCreateRoom(); });
  await a.page.waitForFunction(() => !!sioRoom, null, { timeout: 15000 });
  const code = await a.page.evaluate(() => sioRoom);
  await b.page.evaluate(code => { openOnlineLobby(); document.getElementById('sio-join-code').value = code; socketJoinRoom(); }, code);
  for (const p of [a.page, b.page]) await p.waitForFunction(() => sioGameState && sioGameState.myHand && sioGameState.myHand.length === 3, null, { timeout: 15000 });

  const calm = await banner(a.page);
  check('os dois presentes: sem faixa de ausência e presença "online"', !/Aguardando reconexão/.test(calm.text) && calm.presence === 'online', JSON.stringify(calm));

  // B perde a conexão (como quem fecha a aba): o servidor arma o prazo de 30 s.
  await b.page.evaluate(() => { sio.disconnect(); });
  await a.page.waitForFunction(() => window._ogOpponentPresence === 'reconnecting', null, { timeout: 15000 });
  const live = await banner(a.page);
  check('aviso ao vivo: A vê "desconectou. Aguardando reconexão" com a contagem', live.shown && /desconectou\. Aguardando reconexão\.\.\. \d+s/.test(live.text) && seconds(live.text) <= 30, JSON.stringify(live));

  // A recarrega a página: perde o evento ao vivo. A volta à mesa traz o estado com o prazo que falta.
  await a.page.reload({ waitUntil: 'networkidle' });
  await a.page.waitForFunction(() => sioRoom && sioGameState && sioGameState.myHand && sioGameState.myHand.length === 3, null, { timeout: 20000 });
  await a.page.waitForFunction(() => window._ogOpponentPresence === 'reconnecting', null, { timeout: 15000 }).catch(() => {});
  // O aviso "Reconectado!" da própria volta à mesa ocupa a mesma faixa por até 1 s; o relógio da contagem a retoma.
  await a.page.waitForFunction(() => { const el = document.getElementById('sio-conn-banner'); return !!el && el.style.display !== 'none' && /Aguardando reconexão/.test(el.textContent); }, null, { timeout: 8000 }).catch(() => {});
  const rebuilt = await banner(a.page);
  check('A recarregou (perdeu o evento ao vivo): a faixa e a presença voltam pelo estado, com o tempo que falta',
    rebuilt.shown && rebuilt.presence === 'reconnecting' && /Aguardando reconexão\.\.\. \d+s/.test(rebuilt.text) && seconds(rebuilt.text) <= 30, JSON.stringify(rebuilt));

  // Os estados seguintes (sincronização a cada 1,2 s) não reiniciam a contagem: o tempo só diminui.
  await wait(2600);
  const later = await banner(a.page);
  check('a contagem anda (não reinicia a cada estado) e a presença segue "reconectando"', later.presence === 'reconnecting' && seconds(later.text) < seconds(rebuilt.text), `${seconds(rebuilt.text)}s → ${seconds(later.text)}s`);

  // B volta (conexão nova do mesmo jogador): a faixa some e a presença volta a "online".
  await b.page.evaluate(() => { ensureSocket(); });
  await b.page.waitForFunction(() => sio && sio.connected && sioAuthenticated, null, { timeout: 20000 });
  await b.page.evaluate(() => { tryRejoinGame(); });
  await a.page.waitForFunction(() => window._ogOpponentPresence === 'online', null, { timeout: 15000 }).catch(() => {});
  await wait(1500);
  const back = await banner(a.page);
  check('B voltou: a faixa de ausência some e a presença volta a "online"', back.presence === 'online' && !/Aguardando reconexão/.test(back.text.replace(/reconectou/, '')) || (back.presence === 'online' && !back.shown), JSON.stringify(back));
  const bState = await banner(b.page);
  check('B (quem voltou) não vê faixa de ausência do adversário', !/Aguardando reconexão/.test(bState.text) && bState.presence === 'online', JSON.stringify(bState));

  check('a partida segue ativa nos dois (sem W.O.)', await a.page.evaluate(() => sioGameActive && sioGameState.phase !== 'game_over') && await b.page.evaluate(() => sioGameActive), '');
  check('nenhum erro de JavaScript não tratado durante o teste', jsErrors.length === 0, jsErrors.join(' | ') || undefined);
  await browser.close();
  const failed = results.filter(r => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} verificações passaram`);
  process.exit(failed.length ? 1 : 0);
})().catch(e => { console.error('ERRO NO TESTE', e); process.exit(1); });
