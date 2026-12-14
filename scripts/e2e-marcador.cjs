/* Marcador de pontos (PR #61): confere no navegador, achado por achado (rodadas 2 e 3 do GPT).
 * Uso: BASE_URL=http://127.0.0.1:3001 [BROWSER=chromium|firefox|webkit] [PW=/caminho/do/playwright] node scripts/e2e-marcador.cjs
 * Servidor de dev sem banco basta (NODE_ENV=development). Login, cadastro, sessão e Google são simulados com page.route. */
const { chromium, firefox, webkit } = require(process.env.PW || 'playwright');
const BASE = process.env.BASE_URL || 'http://127.0.0.1:3001';
const kind = process.env.BROWSER || 'chromium';
const launcher = { chromium, firefox, webkit }[kind];
const results = [];
const check = (id, ok, detail = '') => { results.push({ id, ok: !!ok }); console.log(`${ok ? 'PASS' : 'FAIL'} ${id}${detail !== '' ? ' — ' + detail : ''}`); };
const USER = { id: 1, name: 'Ana', email: 'ana@example.com', role: 'user' };
const json = body => ({ status: 200, contentType: 'application/json', body: JSON.stringify({ result: { data: { json: body } } }) });

/** Um contexto = um navegador com abas que dividem o armazenamento. `estado.logado` decide o que a sessão responde. */
async function contexto(browser, { viewport = { width: 390, height: 844 }, logado = false, initScript } = {}) {
  const ctx = await browser.newContext({ viewport, serviceWorkers: 'block' });
  const estado = { logado };
  await ctx.route('**/api/trpc/localAuth.profile**', r => estado.logado ? r.fulfill(json(USER)) : r.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ error: { json: { message: 'UNAUTHORIZED', data: { code: 'UNAUTHORIZED', httpStatus: 401 } } } }) }));
  await ctx.route('**/api/trpc/localAuth.login**', r => { estado.logado = true; r.fulfill(json({ user: USER })); });
  await ctx.route('**/api/trpc/localAuth.register**', r => { estado.logado = true; r.fulfill(json({ user: USER, verificationEmail: 'sent' })); });
  await ctx.route('**/api/trpc/auth.loginUrl**', r => r.fulfill(json({ url: BASE + '/?voltou-do-google=1' })));
  await ctx.route('**/api/trpc/localAuth.logout**', r => { estado.logado = false; r.fulfill(json({ ok: true })); });
  if (logado) await ctx.addInitScript(u => { try { localStorage.setItem('truco_local_user', JSON.stringify(u)); } catch (e) {} }, USER);
  if (initScript) await ctx.addInitScript(initScript);
  return { ctx, estado };
}
async function aba(ctx) {
  const page = await ctx.newPage();
  await page.goto(BASE + '/');
  await pronta(page);
  return page;
}
const pronta = page => page.waitForFunction(() => typeof window.show === 'function' && typeof window.openMarcador === 'function' && document.querySelector('#home .hm-nav'), null, { timeout: 30000 });
const tela = page => page.evaluate(() => [...document.querySelectorAll('.scr.on')].map(e => e.id).join(','));
const pts = (page, l) => page.textContent(`[data-pts="${l}"]`);
const modalAberto = page => page.evaluate(() => !document.getElementById('m-auth').classList.contains('hidden'));
const esperaTela = (page, id, ms = 8000) => page.waitForFunction(i => document.querySelector('#' + i + '.on'), id, { timeout: ms }).catch(() => {});
async function entra(page) {
  // no código antigo o pedido pode não estar aberto: abre pelo caminho da Home para o teste seguir e medir o resto
  await page.evaluate(() => { if (document.getElementById('m-auth').classList.contains('hidden')) { openModal('m-auth'); laShowScreen('la-login'); } });
  await page.fill('#li-email', 'ana@example.com');
  await page.fill('#li-password', 'senha-segura-1');
  await page.click('#li-submit');
}
/** Placar guardado "na mão" (estado estranho, de outra versão): apaga o banco IndexedDB e põe o registro na chave do
 * localStorage, que é de onde o marcador parte quando o banco está vazio. */
const guardaBruto = (page, obj) => page.evaluate(o => new Promise(ok => {
  localStorage.setItem('truco_marcador_v1', JSON.stringify(o));
  if (typeof indexedDB === 'undefined') return ok();
  const q = indexedDB.deleteDatabase('truco_marcador'); q.onsuccess = q.onerror = q.onblocked = () => ok();
}), obj);
/** Prende uma transação readwrite no banco do marcador nesta aba (até window.__solta()); false se não houver banco. */
const seguraIDB = p => p.evaluate(() => new Promise(ok => {
  const r = indexedDB.open('truco_marcador');
  r.onerror = () => { window.__solta = () => {}; ok(false); };
  r.onsuccess = () => {
    let tx, loja; const d = r.result;
    try { tx = d.transaction('placar', 'readwrite'); loja = tx.objectStore('placar'); } catch (e) { d.close(); window.__solta = () => {}; return ok(false); }
    window.__soltar = false;
    const gira = () => { if (!window.__soltar) loja.get('nada').onsuccess = gira; };
    tx.oncomplete = () => d.close();
    gira(); window.__solta = () => { window.__soltar = true; }; ok(true);
  };
}));
const placar = page => page.evaluate(() => [document.querySelector('[data-pts="nos"]').textContent, document.querySelector('[data-pts="eles"]').textContent].join('x'));

(async () => {
  const browser = await launcher.launch();

  // ── P2-061-01 e P3-061-03a: login local volta ao marcador, com foco no título
  { const { ctx } = await contexto(browser); const page = await aba(ctx);
    await page.click('.hm-nav [onclick*="openMarcador"]'); await page.waitForTimeout(300);
    const info = (await page.textContent('#la-login-info')) || '';
    check('P2-061-01a visitante vê o pedido de entrada do marcador (sem falar de online)', /marcador/i.test(info) && !/online/i.test(info), info);
    check('P2-061-01b a tela do marcador não abre sem conta', (await tela(page)) !== 'marcador-scr');
    await entra(page); await esperaTela(page, 'marcador-scr');
    check('P2-061-01c login local leva ao marcador', (await tela(page)) === 'marcador-scr', await tela(page));
    check('P3-061-03a o foco vai para o título ao abrir', await page.evaluate(() => document.activeElement && document.activeElement.id) === 'marcador-titulo');
    await ctx.close(); }

  // ── cadastro real (formulário do jogo, resposta simulada) volta ao marcador
  { const { ctx } = await contexto(browser); const page = await aba(ctx);
    await page.click('.hm-nav [onclick*="openMarcador"]'); await page.waitForTimeout(200);
    await page.evaluate(() => laShowScreen('la-register'));
    await page.fill('#rg-name', 'Ana Teste'); await page.fill('#rg-email', 'ana@example.com');
    await page.fill('#rg-password', 'SenhaForte123!'); await page.fill('#rg-password-confirm', 'SenhaForte123!');
    await page.click('#rg-submit'); await esperaTela(page, 'marcador-scr');
    check('P3-061-06a cadastro pelo formulário leva ao marcador', (await tela(page)) === 'marcador-scr', await tela(page));
    await ctx.close(); }

  // ── P3-061-06: cancelar e entrar por outro caminho
  { const { ctx } = await contexto(browser); const page = await aba(ctx);
    await page.click('.hm-nav [onclick*="openMarcador"]'); await page.waitForTimeout(200);
    await page.evaluate(() => closeModal('m-auth')); await page.waitForTimeout(100);
    const pend = await page.evaluate(() => [window._pendingGameChar ?? null, sessionStorage.getItem('truco_marcador_pendente')]);
    check('P3-061-06b fechar o pedido esquece o destino do marcador', pend[0] === null && pend[1] === null, JSON.stringify(pend));
    await page.evaluate(() => { openModal('m-auth'); laShowScreen('la-login'); }); // "Entrar" da Home
    await entra(page); await page.waitForTimeout(800);
    check('P3-061-06c login depois, por outro caminho, não cai no marcador', (await tela(page)) !== 'marcador-scr', await tela(page));
    await ctx.close(); }

  // ── P3-061-06: volta do Google (navegação inteira)
  { const { ctx, estado } = await contexto(browser); const page = await aba(ctx);
    await page.click('.hm-nav [onclick*="openMarcador"]'); await page.waitForTimeout(200);
    estado.logado = true; // o Google devolve com a sessão aberta
    await Promise.all([page.waitForURL(/voltou-do-google/, { timeout: 15000 }), page.evaluate(() => loginWithGoogle())]);
    await pronta(page); await esperaTela(page, 'marcador-scr', 10000);
    check('P3-061-06d volta do Google abre o marcador', (await tela(page)) === 'marcador-scr', await tela(page));
    check('P3-061-06e o pedido guardado é apagado depois de usado', (await page.evaluate(() => sessionStorage.getItem('truco_marcador_pendente'))) === null);
    await ctx.close(); }

  // ── regressão dos outros destinos depois do login
  for (const [nome, chamada, esperado] of [
    ['online', 'openOnlineLobby()', 'online-lobby'],
    ['ai-section', 'openAISelection()', 'ai-selection'],
    ['personagem', 'startGame(Object.keys(window.__TRUCO_OFFLINE_GAME.CHARS)[0] || 0)', 'game'],
    ['tournament', 'startTournament()', null],
  ]) {
    const { ctx } = await contexto(browser); const page = await aba(ctx);
    await page.evaluate(c => { try { (0, eval)(c); } catch (e) {} }, chamada); await page.waitForTimeout(300);
    const pedido = await page.evaluate(() => window._pendingGameChar);
    await entra(page); await page.waitForTimeout(1200);
    const t = await tela(page);
    check(`regressão destino ${nome}: depois do login vai para ${esperado || 'o torneio'} e não para o marcador`, t !== 'marcador-scr' && (esperado ? t === esperado : t !== 'home'), `pedido=${pedido} tela=${t}`);
    await ctx.close();
  }

  // ── P2-061-04: saída em outra aba, tentativa de pontuar, volta com o mesmo placar
  { const { ctx, estado } = await contexto(browser, { logado: true }); estado.logado = true;
    const a = await aba(ctx); const b = await aba(ctx);
    await a.evaluate(() => openMarcador());
    for (let i = 0; i < 3; i++) await a.click('[data-mc="nos:1"]');
    await a.click('[data-mc="eles:1"]');
    estado.logado = false;
    await b.evaluate(() => window.saveLocalUser(null));
    await a.waitForTimeout(600);
    check('P2-061-04a saída em outra aba tira o marcador da tela da primeira', (await tela(a)) !== 'marcador-scr', await tela(a));
    check('P2-061-04b e abre o pedido de entrada', await modalAberto(a));
    await a.evaluate(() => document.querySelector('[data-mc="nos:1"]').click());
    await a.waitForTimeout(150);
    const guardado = await a.evaluate(() => [document.querySelector('[data-pts="nos"]').textContent, document.querySelector('[data-pts="eles"]').textContent].join('x'));
    check('P2-061-04c tentar pontuar sem sessão não conta', guardado === '3x1', guardado);
    await entra(a); await esperaTela(a, 'marcador-scr');
    check('P2-061-04d entrar de novo volta ao marcador com o mesmo placar', (await tela(a)) === 'marcador-scr' && (await placar(a)) === '3x1', `${await tela(a)} ${await placar(a)}`);
    // saída nesta mesma aba, sem evento (sessão encerrada pelo servidor)
    await a.evaluate(() => { window.localUser = null; });
    await a.waitForTimeout(1500);
    check('P2-061-04e saída na mesma aba (sem evento) também é percebida', (await tela(a)) !== 'marcador-scr', await tela(a));
    await ctx.close(); }

  // ── P3-061-04: cliques simultâneos em duas abas
  { const { ctx } = await contexto(browser, { logado: true }); const a = await aba(ctx); const b = await aba(ctx);
    await a.evaluate(() => openMarcador()); await b.evaluate(() => openMarcador());
    a.on('dialog', d => d.accept()); b.on('dialog', d => d.accept());
    await a.selectOption('#mc-meta', '30'); await b.waitForTimeout(300);
    for (let i = 0; i < 10; i++) await a.click('[data-mc="nos:1"]');
    for (let i = 0; i < 5; i++) await a.click('[data-mc="eles:1"]');
    await b.waitForTimeout(300);
    // 10x5; agora as duas ao mesmo tempo, sem esperar o aviso da outra
    await Promise.all([a.evaluate(() => document.querySelector('[data-mc="nos:1"]').click()), b.evaluate(() => document.querySelector('[data-mc="eles:1"]').click())]);
    await a.waitForTimeout(500);
    check('P3-061-04a 10×5 + Nós (aba A) + Eles (aba B) ao mesmo tempo = 11×6 nas duas', (await placar(a)) === '11x6' && (await placar(b)) === '11x6', `${await placar(a)} / ${await placar(b)}`);
    const rajada = (p, lado, n) => p.evaluate(([l, n]) => { for (let i = 0; i < n; i++) document.querySelector(`[data-mc="${l}:1"]`).click(); }, [lado, n]);
    await Promise.all([rajada(a, 'nos', 8), rajada(b, 'nos', 7), rajada(b, 'eles', 4), rajada(a, 'eles', 3)]);
    await a.waitForTimeout(600);
    check('P3-061-04b rajadas nas duas abas ao mesmo tempo: nenhum ponto perdido (26×13)', (await placar(a)) === '26x13' && (await placar(b)) === '26x13', `${await placar(a)} / ${await placar(b)}`);
    await ctx.close(); }

  // ── Rodada 4 (P2-061-05/06): uma transação readwrite do IndexedDB presa de propósito na aba A põe em fila as mudanças
  // das duas abas (o navegador só roda uma transação readwrite por vez sobre o mesmo registro); soltando, todas entram.
  { const { ctx } = await contexto(browser, { logado: true }); const a = await aba(ctx); const b = await aba(ctx);
    a.on('dialog', d => d.accept()); b.on('dialog', d => d.accept());
    await a.evaluate(() => openMarcador()); await b.evaluate(() => openMarcador());
    check('R4 o navegador tem IndexedDB e BroadcastChannel', await a.evaluate(() => typeof indexedDB !== 'undefined' && typeof BroadcastChannel === 'function'));
    const segura = p => p.evaluate(() => new Promise((ok, erro) => {
      const r = indexedDB.open('truco_marcador');
      r.onerror = () => ok(false);
      r.onsuccess = () => {
        // sem o banco do marcador (código anterior, que não usa IndexedDB) não há o que prender: segue sem fila
        let tx, loja; const d = r.result;
        try { tx = d.transaction('placar', 'readwrite'); loja = tx.objectStore('placar'); } catch (e) { d.close(); window.__solta = () => {}; return ok(false); }
        window.__soltar = false;
        const gira = () => { if (!window.__soltar) loja.get('nada').onsuccess = gira; };
        tx.oncomplete = () => d.close();
        gira(); window.__solta = () => { window.__soltar = true; }; ok(true);
      };
    }));
    const solta = async p => { await p.evaluate(() => window.__solta()); await a.waitForTimeout(600); };
    for (let i = 0; i < 10; i++) await a.click('[data-mc="nos:1"]');
    for (let i = 0; i < 5; i++) await a.click('[data-mc="eles:1"]');
    await b.waitForTimeout(400);
    // P2-061-05: 3 toques em Nós na aba A e 4 na aba B entram na fila enquanto a transação está presa
    await segura(a);
    for (let i = 0; i < 3; i++) await a.evaluate(() => document.querySelector('[data-mc="nos:1"]').click());
    for (let i = 0; i < 4; i++) await b.evaluate(() => document.querySelector('[data-mc="nos:1"]').click());
    await a.waitForTimeout(300);
    const preso = `${await placar(a)} / ${await placar(b)}`;
    await solta(a);
    check('P2-061-05a com a transação presa, os toques das duas abas esperam (nada muda no meio)', preso === '10x5 / 10x5', preso);
    check('P2-061-05b solta: 10×5 + 3 (A) + 4 (B), mesmo lado = 17×5 nas duas abas', (await placar(a)) === '17x5' && (await placar(b)) === '17x5', `${await placar(a)} / ${await placar(b)}`);
    // P2-061-06: Nova partida (A) na fila antes de um ponto tocado em B com a partida velha na tela
    await segura(a);
    await a.evaluate(() => document.querySelector('[data-mc-novo]').click());
    await b.evaluate(() => document.querySelector('[data-mc="eles:1"]').click());
    await solta(a);
    check('P2-061-06a ponto tocado na partida velha, que chega depois da Nova partida, é descartado: 0×0 nas duas', (await placar(a)) === '0x0' && (await placar(b)) === '0x0', `${await placar(a)} / ${await placar(b)}`);
    await b.click('[data-mc="eles:1"]'); await a.waitForTimeout(500);
    check('P2-061-06b ponto já na partida nova fica: 0×1 nas duas', (await placar(a)) === '0x1' && (await placar(b)) === '0x1', `${await placar(a)} / ${await placar(b)}`);
    // dois Nova partida concorrentes e depois um ponto
    await segura(a);
    await a.evaluate(() => document.querySelector('[data-mc-novo]').click());
    await b.evaluate(() => document.querySelector('[data-mc-novo]').click());
    await solta(a);
    await a.click('[data-mc="nos:1"]'); await b.waitForTimeout(500);
    check('P2-061-06c dois Nova partida juntos viram um só e o ponto seguinte fica: 1×0', (await placar(a)) === '1x0' && (await placar(b)) === '1x0', `${await placar(a)} / ${await placar(b)}`);
    // troca de meta concorrente com ponto da outra aba
    await segura(a);
    await a.selectOption('#mc-meta', '24');
    await b.evaluate(() => document.querySelector('[data-mc="eles:1"]').click());
    await solta(a);
    const metas = [await a.inputValue('#mc-meta'), await b.inputValue('#mc-meta')].join('/');
    check('P2-061-06d troca de meta (A) com ponto da partida velha (B) na fila: 0×0 na meta 24 nas duas', (await placar(a)) === '0x0' && (await placar(b)) === '0x0' && metas === '24/24', `${await placar(a)} / ${await placar(b)} metas ${metas}`);
    // rajadas sem trava presa, 5 rodadas seguidas: nenhuma perda
    let falhas = [];
    for (let r = 0; r < 5; r++) {
      await a.evaluate(() => document.querySelector('[data-mc-novo]').click()); await a.waitForTimeout(400);
      await Promise.all([a.evaluate(() => { for (let i = 0; i < 9; i++) document.querySelector('[data-mc="nos:1"]').click(); }), b.evaluate(() => { for (let i = 0; i < 8; i++) document.querySelector('[data-mc="nos:1"]').click(); for (let i = 0; i < 6; i++) document.querySelector('[data-mc="eles:1"]').click(); })]);
      await a.waitForTimeout(700);
      const x = `${await placar(a)} / ${await placar(b)}`; if (x !== '17x6 / 17x6') falhas.push(x);
    }
    check('P2-061-05c rajadas nas duas abas ao mesmo tempo, 5 rodadas (meta 24): sempre 17×6', falhas.length === 0, falhas.join('; '));
    await ctx.close(); }

  // ── Rodada 5, P2-061-07: placar 10×8 guardado; a primeira leitura da aba A fica presa atrás de uma transação da aba B
  { const { ctx } = await contexto(browser, { logado: true }); const a = await aba(ctx); const b = await aba(ctx);
    a.on('dialog', d => d.accept()); b.on('dialog', d => d.accept());
    let confirmou = 0; a.on('dialog', () => { confirmou++; });
    await a.evaluate(() => openMarcador()); await b.evaluate(() => openMarcador());
    for (let i = 0; i < 10; i++) await a.click('[data-mc="nos:1"]');
    for (let i = 0; i < 8; i++) await a.click('[data-mc="eles:1"]');
    await b.waitForTimeout(500);
    await seguraIDB(b);
    await a.reload(); await pronta(a); await a.evaluate(() => openMarcador()); await a.waitForTimeout(300);
    const travado = await a.evaluate(() => [document.querySelector('[data-mc-novo]').disabled, document.querySelector('#mc-meta').disabled, document.getElementById('marcador-scr').getAttribute('aria-busy')].join(','));
    // tentativas "por baixo" da trava visual: clique programático e troca de meta por evento
    await a.evaluate(() => { document.querySelector('[data-mc-novo]').click(); const s = document.querySelector('#mc-meta'); s.value = '24'; s.dispatchEvent(new Event('change', { bubbles: true })); });
    await b.evaluate(() => window.__solta()); await a.waitForTimeout(700);
    check('P2-061-07a enquanto o placar carrega, Nova partida e meta ficam desativadas (aria-busy)', travado === 'true,true,true', travado);
    check('P2-061-07b Nova partida e troca de meta antes de carregar não apagam: 10×8 na meta 18 nas duas', (await placar(a)) === '10x8' && (await placar(b)) === '10x8' && (await a.inputValue('#mc-meta')) === '18' && confirmou === 0, `${await placar(a)} / ${await placar(b)} meta ${await a.inputValue('#mc-meta')} confirmações ${confirmou}`);
    // toque desta aba ainda na fila + Nova partida/troca de meta: travadas
    await seguraIDB(b);
    await a.evaluate(() => { document.querySelector('[data-mc="eles:1"]').click(); document.querySelector('[data-mc-novo]').click(); const s = document.querySelector('#mc-meta'); s.value = '30'; s.dispatchEvent(new Event('change', { bubbles: true })); });
    await a.waitForTimeout(200);
    await b.evaluate(() => window.__solta()); await a.waitForTimeout(700);
    check('P2-061-07c com um toque na fila, Nova partida e troca de meta não apagam: 10×9 na meta 18', (await placar(a)) === '10x9' && (await placar(b)) === '10x9' && (await a.inputValue('#mc-meta')) === '18' && confirmou === 0, `${await placar(a)} / ${await placar(b)} meta ${await a.inputValue('#mc-meta')} confirmações ${confirmou}`);
    await a.click('[data-mc-novo]'); await a.waitForTimeout(500);
    check('P2-061-07d com o placar à vista, Nova partida pede confirmação e zera', confirmou === 1 && (await placar(a)) === '0x0', `confirmações ${confirmou}, ${await placar(a)}`);
    await ctx.close(); }

  // ── Rodada 5, P3-061-09: IndexedDB que não abre, localStorage funcionando: os pontos sobrevivem ao recarregar
  { const { ctx } = await contexto(browser, { logado: true, initScript: () => {
      if (typeof IDBFactory !== 'undefined') IDBFactory.prototype.open = function () { throw new DOMException('bloqueado', 'SecurityError'); };
    } });
    const page = await aba(ctx); await page.evaluate(() => openMarcador());
    for (let i = 0; i < 3; i++) await page.click('[data-mc="nos:1"]');
    await page.click('[data-mc="eles:1"]'); await page.waitForTimeout(300);
    await page.reload(); await pronta(page); await page.evaluate(() => openMarcador()); await page.waitForTimeout(400);
    const guardado = await page.evaluate(() => localStorage.getItem('truco_marcador_v1'));
    check('P3-061-09 sem IndexedDB (não abre) e com localStorage: 3×1 continua depois de recarregar', (await placar(page)) === '3x1', `${await placar(page)} guardado=${guardado}`);
    await ctx.close(); }

  // ── P3-061-07: o placar veio da outra aba e o armazenamento desta cai no meio da partida
  { const { ctx } = await contexto(browser, { logado: true }); const a = await aba(ctx); const b = await aba(ctx);
    await a.evaluate(() => openMarcador()); await b.evaluate(() => openMarcador());
    for (let i = 0; i < 5; i++) await b.click('[data-mc="nos:1"]');
    for (let i = 0; i < 2; i++) await b.click('[data-mc="eles:1"]');
    await a.waitForTimeout(600);
    const visto = await placar(a);
    await a.evaluate(() => {
      const s = Storage.prototype.setItem, g = Storage.prototype.getItem;
      Storage.prototype.setItem = function (k, v) { if (String(k).startsWith('truco_marcador_v1')) throw new DOMException('cota', 'QuotaExceededError'); return s.call(this, k, v); };
      Storage.prototype.getItem = function (k) { if (String(k).startsWith('truco_marcador_v1')) throw new DOMException('bloqueado', 'SecurityError'); return g.call(this, k); };
      if (typeof IDBDatabase !== 'undefined') IDBDatabase.prototype.transaction = function () { throw new DOMException('caiu', 'InvalidStateError'); };
    });
    await a.click('[data-mc="nos:1"]'); await a.click('[data-mc="eles:1"]'); await a.waitForTimeout(400);
    check('P3-061-07 placar 5×2 feito na outra aba; o armazenamento desta cai: continua do último (6×3), não do zero', visto === '5x2' && (await placar(a)) === '6x3', `visto ${visto}, depois ${await placar(a)}`);
    await ctx.close(); }

  // ── P3-061-08: voltou do Google sem sessão, fechou o pedido e entrou depois por outro motivo
  { const { ctx } = await contexto(browser); const page = await aba(ctx);
    await page.evaluate(() => sessionStorage.setItem('truco_marcador_pendente', '1'));
    await page.reload(); await pronta(page); await page.waitForTimeout(300);
    await page.evaluate(() => { openModal('m-auth'); laShowScreen('la-login'); });
    await page.waitForTimeout(100);
    await page.evaluate(() => closeModal('m-auth')); await page.waitForTimeout(100);
    await page.evaluate(() => { openModal('m-auth'); laShowScreen('la-login'); }); // "Entrar" da Home
    await entra(page); await page.waitForTimeout(1500);
    check('P3-061-08 pedido cancelado durante a espera do Google: login depois não abre o marcador', (await tela(page)) !== 'marcador-scr', await tela(page));
    await ctx.close(); }

  // ── P3-061-03, P3-061-05, P3-061-01, armazenamento indisponível
  { const { ctx } = await contexto(browser, { logado: true }); const page = await aba(ctx);
    await page.evaluate(() => openMarcador());
    const sr = await page.evaluate(() => { const e = document.querySelector('[data-mc-anuncio]'); if (!e) return { existe: false }; const s = getComputedStyle(e); return { existe: !!e, display: s.display, vis: s.visibility, role: e.getAttribute('role'), hidden: e.hidden || e.getAttribute('aria-hidden') === 'true', texto: e.textContent }; });
    check('P3-061-03b antes da vitória a região de anúncio existe, vazia, visível para leitor de tela', sr.existe && sr.display !== 'none' && sr.vis !== 'hidden' && sr.role === 'status' && !sr.hidden && sr.texto === '', JSON.stringify(sr));
    page.on('dialog', d => d.accept());
    await page.selectOption('#mc-meta', '12');
    for (let i = 0; i < 12; i++) await page.click('[data-mc="nos:1"]');
    await page.waitForTimeout(300); // a última operação sai da fila da trava logo depois do clique
    const depois = await page.evaluate(() => (document.querySelector('[data-mc-anuncio]') || {}).textContent || '');
    check('P3-061-03c a vitória é escrita na mesma região de anúncio', /Nós ganhamos/.test(depois), depois);
    await guardaBruto(page, { nos: 10, eles: 8, meta: 7 });
    await page.reload(); await pronta(page); await page.evaluate(() => openMarcador());
    check('P3-061-05 meta inválida com pontos válidos zera na meta padrão', (await placar(page)) === '0x0' && (await page.inputValue('#mc-meta')) === '18', `${await placar(page)} meta ${await page.inputValue('#mc-meta')}`);
    await guardaBruto(page, { nos: 18, eles: 18, meta: 18 });
    await page.reload(); await pronta(page); await page.evaluate(() => openMarcador());
    check('P3-061-01 estado com dois vencedores volta a zero', (await placar(page)) === '0x0');
    await ctx.close(); }
  { const { ctx } = await contexto(browser, { logado: true, initScript: () => {
      const s = Storage.prototype.setItem, g = Storage.prototype.getItem;
      Storage.prototype.setItem = function (k, v) { if (String(k).startsWith('truco_marcador')) throw new DOMException('cota', 'QuotaExceededError'); return s.call(this, k, v); };
      Storage.prototype.getItem = function (k) { if (String(k).startsWith('truco_marcador')) throw new DOMException('bloqueado', 'SecurityError'); return g.call(this, k); };
      if (typeof IDBFactory !== 'undefined') IDBFactory.prototype.open = function () { throw new DOMException('bloqueado', 'SecurityError'); };
    } });
    const page = await aba(ctx); await page.evaluate(() => openMarcador());
    for (let i = 0; i < 3; i++) await page.click('[data-mc="nos:1"]');
    await page.click('[data-mc="eles:1"]');
    check('armazenamento indisponível: o marcador conta na memória', (await placar(page)) === '3x1', await placar(page));
    await ctx.close(); }

  // ── P2-061-03: telas baixas, paisagem, letra 200%
  for (const [nome, w, h] of [['320x568', 320, 568], ['360x640', 360, 640], ['390x844', 390, 844], ['paisagem 844x390', 844, 390], ['paisagem 568x320', 568, 320]]) for (const escala of [1, 2]) {
    const { ctx } = await contexto(browser, { logado: true, viewport: { width: w, height: h } }); const page = await aba(ctx);
    if (escala === 2) await page.addStyleTag({ content: 'html{font-size:200% !important}' });
    await page.evaluate(() => openMarcador()); await page.waitForTimeout(200);
    const falhas = [];
    for (const s of ['[data-mc-meta]', '[data-mc="nos:-1"]', '[data-mc="nos:1"]', '[data-mc="eles:-1"]', '[data-mc="eles:1"]', '[data-mc-novo]', '.mc-cta-btn:nth-child(1)', '.mc-cta-btn:nth-child(2)', '.back-btn']) {
      const el = page.locator(`#marcador-scr ${s}`).first();
      await el.scrollIntoViewIfNeeded().catch(() => {});
      const r = await el.evaluate(e => { const b = e.getBoundingClientRect(); const top = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2); return { dentro: b.top >= 0 && b.bottom <= innerHeight + 1 && b.left >= 0 && b.right <= innerWidth + 1, livre: !!top && (top === e || e.contains(top) || top.contains(e)) }; }).catch(() => ({ dentro: false, livre: false }));
      if (!r.dentro || !r.livre) falhas.push(s + (r.dentro ? ' coberto' : ' fora da tela'));
    }
    if (!(await page.evaluate(() => { const s = document.getElementById('marcador-scr'); return s.scrollWidth <= s.clientWidth + 1; }))) falhas.push('rolagem horizontal');
    check(`P2-061-03 ${nome} letra ${escala * 100}%: controles alcançáveis e livres`, falhas.length === 0, falhas.join('; '));
    await ctx.close();
  }

  await browser.close();
  const ruins = results.filter(r => !r.ok).length;
  console.log(`\n${kind}: ${results.length - ruins}/${results.length} passaram`);
  process.exit(ruins ? 1 : 0);
})().catch(e => { console.error('ERRO', e); process.exit(2); });
