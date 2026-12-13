/*
 * Rodada 3 da auditoria do PR #23 (P3-23-10 e P3-23-13): o runtime completo num navegador de
 * verdade (Chromium), com o servidor e o MySQL reais. Sem funções extraídas: a página carrega o
 * jogo inteiro, o teclado e os cliques passam pelo DOM, os temporizadores são os do navegador e,
 * no online, os dois jogadores usam a conexão em tempo real do próprio runtime.
 *
 * O teste só monta a situação de cada caso (o estado da mão, as cartas) e depois age como o
 * jogador: tecla, clique, troca de partida, queda de rede. Cada caso confere QUANTAS VEZES e EM
 * QUE MOMENTO as regras existentes foram aplicadas; nada aqui altera regra ou pontuação.
 *
 * Uso: BASE_URL=http://localhost:3001 MYSQL_CONTAINER=truco-mysql node scripts/e2e-rodada3-pr23.cjs
 *      SO=envido,flor (opcional) roda só alguns casos. Sai com código 1 se algum falhar.
 */
const { chromium } = require('playwright');
const { execFileSync } = require('node:child_process');

const BASE_URL = process.env.BASE_URL || 'http://localhost:3001';
const SO = process.env.SO ? process.env.SO.split(',') : null;
const MYSQL_CONTAINER = process.env.MYSQL_CONTAINER || 'truco-mysql';
const results = [];
const jsErrors = [];

function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASSOU' : 'FALHOU'}  ${name}${detail ? ' — ' + detail : ''}`);
}
const wait = ms => new Promise(r => setTimeout(r, ms));

function sql(query) {
  return execFileSync('docker', ['exec', MYSQL_CONTAINER, 'mysql', '-uroot', '-proot', '-N', '-B', 'truco', '-e', query], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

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
    const res = await window.trpcMutation('localAuth.register', {
      name: `${prefix} ${tag.slice(-4)}`,
      email: `${prefix.toLowerCase()}-${tag}@teste.local`,
      password: 'senha-de-teste-123',
    });
    window.saveLocalUser(res.user);
    return res.user;
  }, { prefix, tag });
}

/** Uma página com conta e uma partida contra a máquina já distribuída. */
async function aiGame(browser, label) {
  const { context, page } = await newPage(browser, label);
  await register(page, 'Mesa');
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForFunction(() => typeof startGame === 'function' && !!window.localUser);
  await page.evaluate(() => { localStorage.setItem('truco_ob_done', '1'); startGame(CHARS[1]); });
  await page.waitForFunction(() => TT_G && TT_G.pHand && TT_G.pHand.length === 3);
  await page.waitForTimeout(300);
  return { context, page };
}

/**
 * Monta a mão pedida a partir do estado atual: cancela o que a distribuição deixou marcado (nova
 * identidade de ação), fecha modais e redesenha. As cartas vêm do baralho do próprio runtime.
 */
async function setHand(page, spec) {
  await page.evaluate(spec => {
    const deck = makeDeck().sort((a, b) => a.tv - b.tv);
    const weak = deck.slice(0, 12), strong = deck.slice(-12).reverse();
    const pick = (list, n) => list.splice(0, n);
    markAction('e2e-montagem'); stopTimer();
    for (const m of ['m-envido', 'm-flor', 'm-truco', 'm-env-pick']) try { closeModal(m); } catch (e) {}
    const hu = spec.huStrong ? pick(strong, spec.hu ?? 3) : pick(weak, spec.hu ?? 3);
    const ai = spec.aiStrong ? pick(strong, spec.ai ?? 3) : pick(weak, spec.ai ?? 3);
    Object.assign(TT_G, {
      phase: 'playing', turn: 'hu', table: [], rw: [], truLvl: 1, truChal: null, lastTruChal: null, _trucoAnswered: true,
      envChain: [], envBet: 0, envChal: null, lastEnvChal: null, envRes: false, _envResolving: false, _florResolving: false,
      _handEnding: false, _ended: false, florChain: [], flBet: 0, florChal: null, trucoPendEnv: false,
      hFlor: { ai: false, hu: false }, pfirst: { ai: false, hu: false }, pHand: hu, aiHand: ai,
      // O blefe da máquina é sorteado na distribuição; aqui cada caso decide (sem blefe, por padrão).
      bluffing: false,
    }, spec.patch || {});
    if (spec.tableAi) { const c = pick(weak, 1)[0]; TT_G.table = [{ card: c, player: 'ai' }]; TT_G.pfirst.ai = true; }
    renderAll();
  }, spec);
}

const G = page => page.evaluate(() => ({
  score: { ...TT_G.score }, phase: TT_G.phase, turn: TT_G.turn, handNo: TT_G.handNo, truLvl: TT_G.truLvl, envBet: TT_G.envBet, flBet: TT_G.flBet,
  hist: TT_G.hist ? TT_G.hist.map(h => typeof h === 'string' ? h : (h && (h.msg || h.text)) || '').map(s => String(s).replace(/<[^>]+>/g, '')) : [],
  histText: (document.getElementById('hist') || { innerText: '' }).innerText,
  games: TT_P.games, xp: TT_P.xp, coins: TT_P.coins, wins: TT_P.wins, losses: TT_P.losses, saved: loadLocalHistory().length,
  char: TT_G.char && TT_G.char.id, ended: !!TT_G._ended,
}));
const count = (text, re) => (String(text).match(new RegExp(re, 'g')) || []).length;

// ── Partida contra a máquina ─────────────────────────────────────────────────────────────────

async function envidoEnterRepetido(browser) {
  const { context, page } = await aiGame(browser, 'envido');
  await setHand(page, { patch: { score: { hu: 2, ai: 2 }, envPts: { ai: 20, hu: 31 } } });
  const before = await G(page);
  await page.evaluate(() => aiCallEnvido());
  for (let i = 0; i < 6; i++) await page.keyboard.press('Enter');
  await page.waitForTimeout(400);
  const mid = await G(page);
  for (let i = 0; i < 4; i++) await page.keyboard.press('Enter');
  await page.waitForTimeout(3500);
  const after = await G(page);
  check('Envido: Enter repetido durante a revelação soma o Envido uma vez', after.score.hu === before.score.hu + 2 && after.score.ai === before.score.ai,
    `placar ${JSON.stringify(before.score)} → ${JSON.stringify(after.score)}, aposta ${mid.envBet}`);
  check('Envido: o resultado aparece uma vez no histórico da mesa', count(after.histText, 'ganhou o envido') === 1, `${count(after.histText, 'ganhou o envido')} linhas`);
  check('Envido: a mão continua (sem distribuir de novo)', after.handNo === before.handNo && after.phase === 'playing', `mão ${before.handNo} → ${after.handNo}, fase ${after.phase}`);
  await context.close();
}

async function florTresCaminhos(browser) {
  const { context, page } = await aiGame(browser, 'flor');
  // Aceita: clique repetido em "Quero!" e Enter depois.
  await setHand(page, { patch: { score: { hu: 2, ai: 2 }, envPts: { ai: 25, hu: 33 }, hFlor: { ai: true, hu: true } } });
  let before = await G(page);
  await page.evaluate(() => aiCallFlor());
  await page.evaluate(() => { const b = [...document.querySelectorAll('#mf-btns button')].find(x => /Quero!/.test(x.textContent)); b.click(); b.click(); });
  await page.keyboard.press('Enter');
  await page.waitForTimeout(800);
  let after = await G(page);
  check('Flor aceita (clique repetido + Enter): +3 uma vez para quem tem mais', after.score.hu === before.score.hu + 3 && after.score.ai === before.score.ai,
    `${JSON.stringify(before.score)} → ${JSON.stringify(after.score)}`);
  // Recusada: Esc repetido.
  await setHand(page, { patch: { score: { hu: 2, ai: 2 }, envPts: { ai: 25, hu: 33 }, hFlor: { ai: true, hu: true } } });
  before = await G(page);
  await page.evaluate(() => aiCallFlor());
  for (let i = 0; i < 4; i++) await page.keyboard.press('Escape');
  await page.waitForTimeout(800);
  after = await G(page);
  check('Não quero à Flor (Esc repetido): +3 uma vez para a máquina', after.score.ai === before.score.ai + 3 && after.score.hu === before.score.hu,
    `${JSON.stringify(before.score)} → ${JSON.stringify(after.score)}`);
  // Aumentada: Contra-Flor do jogador; a máquina responde uma vez.
  await setHand(page, { patch: { score: { hu: 2, ai: 2 }, envPts: { ai: 25, hu: 33 }, hFlor: { ai: true, hu: true } } });
  before = await G(page);
  await page.evaluate(() => { Math.random = () => 0.99; aiCallFlor(); });
  await page.evaluate(() => { const b = [...document.querySelectorAll('#mf-btns button')].find(x => /^Contra-Flor!/.test(x.textContent.trim())); b.click(); });
  await page.keyboard.press('f'); await page.keyboard.press('F');
  await page.waitForTimeout(3000);
  after = await G(page);
  check('Flor aumentada (Contra-Flor, F repetido): a máquina responde uma vez e a aposta de 6 vale uma vez', after.score.hu === before.score.hu + 6 && after.score.ai === before.score.ai,
    `${JSON.stringify(before.score)} → ${JSON.stringify(after.score)}`);
  check('Flor: a mão segue depois de cada resolução', after.phase === 'playing', `fase ${after.phase}`);
  await context.close();
}

async function florNaRespostaAoTruco(browser) {
  // Regra existente (main): com Flor na mão, a tecla F canta a Flor em resposta ao Truco da máquina; a
  // Flor se resolve e a pergunta do Truco volta. O fechamento da rodada 3 a tinha tirado sem querer.
  const { context, page } = await aiGame(browser, 'flor-truco');
  await setHand(page, { patch: { score: { hu: 2, ai: 2 }, envPts: { ai: 20, hu: 33 }, hFlor: { ai: false, hu: true } } });
  const before = await G(page);
  await page.evaluate(() => aiCallTruco());
  const asked = await page.evaluate(() => ({ phase: TT_G.phase, turn: TT_G.turn, call: !document.getElementById('g2-call').classList.contains('hidden') }));
  check('Flor no Truco: a máquina canta Truco e a resposta é do jogador', asked.phase === 'truco_neg' && asked.turn === 'hu' && asked.call, JSON.stringify(asked));
  await page.keyboard.press('f'); await page.keyboard.press('F'); // repetida: vale uma vez
  await page.waitForTimeout(3500);
  const mid = await G(page);
  check('Flor no Truco: F canta a Flor, ela se resolve uma vez (pontos da Flor para o jogador)', mid.score.hu > before.score.hu && mid.score.ai === before.score.ai && mid.score.hu - before.score.hu === 3,
    `${JSON.stringify(before.score)} → ${JSON.stringify(mid.score)}`);
  const back = await page.evaluate(() => ({ call: !document.getElementById('g2-call').classList.contains('hidden'), answer: trucoAnswerOpen() }));
  check('Flor no Truco: volta à resposta do Truco (mesmo nível, vez do jogador, pergunta de novo na tela)', mid.phase === 'truco_neg' && mid.turn === 'hu' && mid.truLvl === before.truLvl + 1 && back.call && back.answer,
    `fase ${mid.phase}, vez ${mid.turn}, nível ${before.truLvl} → ${mid.truLvl}, ${JSON.stringify(back)}`);
  await page.keyboard.press('Enter'); // aceita o Truco
  await page.waitForTimeout(600);
  const after = await G(page);
  check('Flor no Truco: aceitar o Truco depois segue a mão sem somar de novo', after.phase === 'playing' && after.score.hu === mid.score.hu && after.score.ai === mid.score.ai, `fase ${after.phase}, ${JSON.stringify(after.score)}`);
  await context.close();
}

async function correrRepetido(browser) {
  const { context, page } = await aiGame(browser, 'correr');
  await setHand(page, { patch: { score: { hu: 4, ai: 4 }, rw: ['hu'], pfirst: { ai: true, hu: true } }, hu: 2, ai: 2 });
  const before = await G(page);
  await page.evaluate(() => { for (let i = 0; i < 3; i++) document.querySelector('#sbtns .sb-fold')?.click(); });
  await page.evaluate(() => humanFold());
  await page.waitForTimeout(400);
  const mid = await G(page);
  await page.waitForTimeout(2500);
  const after = await G(page);
  check('Correr repetido (3 cliques + chamada atrasada): 1 ponto para a máquina', mid.score.ai === before.score.ai + 1 && after.score.ai === before.score.ai + 1,
    `${JSON.stringify(before.score)} → ${JSON.stringify(after.score)}`);
  check('Correr repetido: a mão seguinte é distribuída uma vez', after.handNo === before.handNo + 1, `mão ${before.handNo} → ${after.handNo}`);
  check('Correr repetido: uma linha "correu" no histórico', count(after.histText, 'Você correu') === 1, `${count(after.histText, 'Você correu')} linhas`);
  await context.close();
}

async function fimUnicoComFEDesistencia(browser) {
  const { context, page } = await aiGame(browser, 'fim');
  const p0 = await G(page);
  await setHand(page, { patch: { score: { hu: 3, ai: 11 }, hFlor: { ai: false, hu: true } } });
  await page.evaluate(() => { for (let i = 0; i < 3; i++) document.querySelector('#sbtns .sb-fold')?.click(); });
  await page.waitForTimeout(600);
  const end = await G(page);
  // Depois do fim: F, Enter, Esc, T, 1 e uma desistência atrasada.
  for (const key of ['f', 'F', 'Enter', 'Escape', 't', '1']) await page.keyboard.press(key);
  await page.evaluate(() => { try { humanFold(); humanFlor('flor'); refuseTruco(); resolveEnvido(false); resolveFlor(false); } catch (e) {} });
  await page.waitForTimeout(3000);
  const after = await G(page);
  check('Fim da partida: o placar fica com o ponto da desistência (12) e não muda depois', end.score.ai === 12 && after.score.ai === 12 && after.score.hu === 3, `${JSON.stringify(end.score)} → ${JSON.stringify(after.score)}`);
  check('Fim da partida: uma partida contada (jogos, derrotas) e um histórico local', after.games === p0.games + 1 && after.losses === p0.losses + 1 && after.saved === p0.saved + 1,
    `jogos ${p0.games}→${after.games}, derrotas ${p0.losses}→${after.losses}, histórico ${p0.saved}→${after.saved}`);
  check('Fim da partida: XP e moedas somados uma vez (nada depois das teclas)', after.xp === end.xp && after.coins === end.coins && end.xp > p0.xp,
    `xp ${p0.xp}→${end.xp}→${after.xp}, moedas ${p0.coins}→${end.coins}→${after.coins}`);
  check('F depois do fim: nenhuma Flor cantada', count(after.histText, 'cantou Flor') === 0, `${count(after.histText, 'cantou Flor')} linhas`);
  await context.close();
}

async function trocaDePartidaComIaPensando(browser) {
  const { context, page } = await aiGame(browser, 'troca');
  await setHand(page, { patch: { score: { hu: 5, ai: 5 }, turn: 'ai' } });
  // A máquina começa a pensar (jogada marcada) e o jogador abre outra partida antes.
  await page.evaluate(() => { guardedTimeout(aiTurn, 900); });
  await page.waitForTimeout(200);
  await page.evaluate(() => { startGame(CHARS[2]); });
  await page.waitForTimeout(3500);
  const st = await page.evaluate(() => {
    const ai = TT_G.aiHand.length + TT_G.table.filter(t => t.player === 'ai').length + (TT_G.done || []).flat().filter(t => t && t.player === 'ai').length;
    const hu = TT_G.pHand.length + TT_G.table.filter(t => t.player === 'hu').length + (TT_G.done || []).flat().filter(t => t && t.player === 'hu').length;
    return { char: TT_G.char.id, want: CHARS[2].id, score: TT_G.score, ai, hu, rw: TT_G.rw.length };
  });
  check('Troca de partida com a máquina pensando: a partida nova começa 0×0 com o adversário novo', st.char === st.want && st.score.hu + st.score.ai <= 1, JSON.stringify(st));
  check('Troca de partida: a jogada marcada na partida anterior não entra na nova (3 cartas por jogador, no máximo uma vaza andando)',
    st.ai <= 3 && st.hu <= 3 && st.rw <= 1, JSON.stringify(st));
  await context.close();
}

async function maoMudaDuranteAnimacao(browser) {
  const { context, page } = await aiGame(browser, 'animacao');
  // 2ª vaza: o jogador ganhou a 1ª; a máquina jogou carta fraca; a carta forte do jogador decide a mão.
  await setHand(page, { huStrong: true, hu: 2, ai: 1, tableAi: true, patch: { score: { hu: 3, ai: 3 }, rw: ['hu'], handMano: 'hu', envRes: true } });
  const before = await G(page);
  await page.keyboard.press('1');
  await page.waitForTimeout(250);
  // Durante a apuração e a animação: Truco, correr, outra carta, Enter, Esc.
  for (const key of ['t', '2', 'Enter', 'Escape']) await page.keyboard.press(key);
  await page.evaluate(() => { document.querySelector('#sbtns .sb-fold')?.click(); humanFold(); humanTruco(); });
  // A vaza é apurada 1,85 s depois da carta; a mão seguinte, 1,9 s depois disso: "mid" fica entre os dois.
  await page.waitForTimeout(2100);
  const mid = await G(page);
  await page.waitForTimeout(3000);
  const after = await G(page);
  check('Mão decidida durante a animação: entre a apuração e a mão seguinte, ainda a mesma mão', mid.handNo === before.handNo, `mão ${mid.handNo}`);
  check('Mão decidida durante a animação: +1 para o jogador, nada mais', mid.score.hu === before.score.hu + 1 && after.score.hu === before.score.hu + 1 && after.score.ai === before.score.ai,
    `${JSON.stringify(before.score)} → ${JSON.stringify(mid.score)} → ${JSON.stringify(after.score)}`);
  check('Mão decidida durante a animação: a próxima mão é distribuída uma vez', after.handNo === before.handNo + 1, `mão ${before.handNo} → ${after.handNo}`);
  await context.close();
}

async function restaurar(browser) {
  const { context, page } = await aiGame(browser, 'restaurar');
  await setHand(page, { huStrong: true, hu: 2, ai: 1, tableAi: true, patch: { score: { hu: 6, ai: 2 }, rw: ['hu'], handMano: 'hu', envRes: true } });
  // Guarda a mão com as duas cartas na mesa (a vaza ainda não foi apurada) e deixa uma jogada da
  // máquina marcada antes de restaurar.
  const before = await page.evaluate(() => {
    const c = TT_G.pHand.shift();
    TT_G.table.push({ card: c, player: 'hu' }); TT_G.pfirst.hu = true;
    const saved = JSON.parse(JSON.stringify({ ...TT_G, char: { id: TT_G.char.id, name: TT_G.char.name } }));
    localStorage.setItem('truco_save', JSON.stringify({ G: saved, ts: Date.now() }));
    guardedTimeout(aiTurn, 400);
    return { score: { ...TT_G.score }, handNo: TT_G.handNo };
  });
  const restored = await page.evaluate(() => checkSavedGame());
  // A retomada apura a vaza (1,85 s); a mão seguinte vem 1,9 s depois: "mid" fica entre os dois.
  await page.waitForTimeout(2600);
  const mid = await G(page);
  await page.waitForTimeout(3000);
  const after = await G(page);
  check('Restaurar: a partida guardada volta', restored === true, String(restored));
  check('Restaurar com a vaza pendente: apurada uma vez (+1 para o jogador), e a jogada marcada antes não age',
    mid.score.hu === before.score.hu + 1 && after.score.hu === before.score.hu + 1 && after.score.ai === before.score.ai,
    `${JSON.stringify(before.score)} → ${JSON.stringify(mid.score)} → ${JSON.stringify(after.score)}`);
  check('Restaurar: a mão seguinte é distribuída uma vez', after.handNo === before.handNo + 1, `mão ${before.handNo} → ${after.handNo}`);
  await context.close();
}

async function negociacaoMudaNaMesmaMao(browser) {
  const { context, page } = await aiGame(browser, 'negociacao');
  await setHand(page, { aiStrong: true, hu: 2, ai: 2, patch: { score: { hu: 1, ai: 1 }, rw: ['hu'], pfirst: { ai: true, hu: true }, envRes: true } });
  // Truco do jogador (resposta marcada); antes de ela vencer, uma resposta duplicada sobe para
  // Retruco; o jogador sobe para Vale Quatro. A resposta marcada do primeiro Truco não vale para o
  // Vale Quatro: só a resposta dele responde, uma vez.
  await page.evaluate(() => { Math.random = () => 0; humanTruco(); });
  await page.waitForTimeout(200);
  const raised = await page.evaluate(() => { aiRespondTruco(); return { lvl: TT_G.truLvl, chal: TT_G.truChal }; });
  await page.evaluate(() => { Math.random = () => 0.99; humanRaiseTruco(4); });
  await page.waitForTimeout(5000);
  const after = await G(page);
  check('Negociação na mesma mão: a máquina sobe para Retruco uma vez', raised.lvl === 3 && raised.chal === 'ai', JSON.stringify(raised));
  check('Negociação na mesma mão: o Vale Quatro recebe uma resposta só, e vale 4', after.truLvl === 4 && count(after.histText, 'disse (Quero|Não quero)|correu') === 1,
    `nível ${after.truLvl}, respostas ${count(after.histText, 'disse (Quero|Não quero)|correu')}, fase ${after.phase}`);
  await context.close();
}

async function campeonatoUmResultado(browser) {
  const { context, page } = await newPage(browser, 'campeonato');
  await register(page, 'Chave');
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForFunction(() => !!window.localUser && typeof createBracketTournament === 'function');
  let posts = 0;
  page.on('request', r => { if (r.url().includes('tournament.recordMatchResult')) posts += 1; });
  await page.evaluate(() => {
    localStorage.setItem('truco_ob_done', '1');
    show('tourney-scr'); switchTourneyTab('bracket');
    if (BRACKET.rounds.length) resetBracket();
    document.getElementById('bracket-name-input').value = 'Chave E2E';
    for (let i = 0; i < 4; i++) { const el = document.getElementById('bp-name-' + i); if (el) el.value = `Rival${i}`; }
    return createBracketTournament();
  });
  await page.waitForFunction(() => document.getElementById('bracket-view-inner').style.display === 'block' && BRACKET.dbId, null, { timeout: 10000 }).catch(() => {});
  await page.evaluate(() => playBracketMatch(0, 0));
  await page.waitForFunction(() => TT_G && TT_G.pHand && TT_G.pHand.length === 3, null, { timeout: 8000 });
  await page.waitForTimeout(300);
  const p0 = await G(page);
  // O jogador vence pela recusa da máquina ao Truco (a resposta dela é chamada duas vezes) e ainda tenta correr.
  await setHand(page, { patch: { score: { hu: 11, ai: 4 }, phase: 'truco_neg', truLvl: 2, truChal: 'hu', lastTruChal: 'hu', turn: 'ai' } });
  await page.evaluate(() => { Math.random = () => 0.99; TT_G.bluffing = false; aiRespondTruco(); aiRespondTruco(); humanFold(); });
  await page.waitForTimeout(4000);
  const after = await G(page);
  check('Campeonato: a partida termina uma vez (jogos, vitórias, histórico)', after.games === p0.games + 1 && after.wins === p0.wins + 1 && after.saved === p0.saved + 1,
    `jogos ${p0.games}→${after.games}, vitórias ${p0.wins}→${after.wins}, histórico ${p0.saved}→${after.saved}`);
  check('Campeonato: o resultado da rodada é enviado ao servidor uma vez', posts === 1, `${posts} envios`);
  await context.close();
}

async function fluxoPositivo(browser) {
  // Partida jogada pelo próprio runtime do começo ao fim: o jogador joga sempre a 1ª carta e aceita
  // tudo pelo teclado; a máquina joga sozinha.
  const { context, page } = await aiGame(browser, 'positivo');
  const p0 = await G(page);
  const deadline = Date.now() + 240000;
  let presses = 0;
  while (Date.now() < deadline) {
    const st = await page.evaluate(() => ({ phase: TT_G.phase, turn: TT_G.turn, ended: !!TT_G._ended }));
    if (st.ended || st.phase === 'game_over') break;
    if (st.turn === 'hu') { await page.keyboard.press(st.phase === 'playing' ? '1' : 'Enter'); presses += 1; }
    await page.waitForTimeout(250);
  }
  await page.waitForTimeout(1500);
  const after = await G(page);
  check('Fluxo positivo: uma partida inteira contra a máquina chega ao fim', after.phase === 'game_over' && Math.max(after.score.hu, after.score.ai) >= 12,
    `placar ${JSON.stringify(after.score)}, ${presses} teclas, ${after.handNo} mãos`);
  check('Fluxo positivo: o fim conta uma partida e grava um histórico', after.games === p0.games + 1 && after.saved === p0.saved + 1, `jogos ${p0.games}→${after.games}, histórico ${p0.saved}→${after.saved}`);
  await context.close();
}

// ── Online (servidor e MySQL reais, dois navegadores) ──────────────────────────────────────

async function onlinePair(browser) {
  const a = await newPage(browser, 'online A');
  const b = await newPage(browser, 'online B');
  const ua = await register(a.page, 'OnA');
  const ub = await register(b.page, 'OnB');
  for (const p of [a.page, b.page]) {
    await p.evaluate(() => { ensureSocket(); });
    await p.waitForFunction(() => sioAuthenticated, null, { timeout: 15000 });
  }
  await a.page.evaluate(() => { openOnlineLobby(); socketCreateRoom(); });
  await a.page.waitForFunction(() => !!sioRoom, null, { timeout: 15000 });
  const code = await a.page.evaluate(() => sioRoom);
  await b.page.evaluate(code => { openOnlineLobby(); document.getElementById('sio-join-code').value = code; socketJoinRoom(); }, code);
  for (const p of [a.page, b.page]) await p.waitForFunction(() => sioGameState && sioGameState.myHand && sioGameState.myHand.length === 3, null, { timeout: 15000 });
  return { a, b, ua, ub, code };
}

const online = page => page.evaluate(() => ({ room: sioRoom, active: sioGameActive, version: sioGameState && sioGameState.version, phase: sioGameState && sioGameState.phase,
  score: sioGameState && sioGameState.score, hand: sioGameState && sioGameState.myHand && sioGameState.myHand.length, turn: sioGameState && sioGameState.turn, role: sioGameState && sioGameState.myRole }));

async function onlineReconexaoETrocaDeMesa(browser) {
  const { a, b, ua, ub, code } = await onlinePair(browser);
  const stored = () => Number(sql(`select version from activeOnlineGames where roomCode='${code}'`));
  // Reconexão: B perde a rede e volta; o estado dele é o do banco, e o jogo segue.
  await b.context.setOffline(true);
  await wait(2500);
  await b.context.setOffline(false);
  await b.page.waitForFunction(() => sio && sio.connected && sioAuthenticated, null, { timeout: 20000 });
  await wait(2500);
  const sa = await online(a.page), sb = await online(b.page);
  check('Online, reconexão: B volta para a mesma mesa, com a versão do banco e 3 cartas', sb.room === code && sb.version === stored() && sb.hand === 3,
    `B ${JSON.stringify(sb)}, banco v${stored()}`);
  // O jogo segue: quem está na vez joga, pela conexão do runtime.
  const mover = sa.turn === sa.role ? a.page : b.page;
  const ack = await mover.evaluate(() => new Promise(res => sio.emit('play_card', { cardId: sioGameState.myHand[0].id }, res)));
  await wait(1200);
  const after = await online(a.page);
  check('Online, reconexão: a jogada depois da volta é aceita e gravada', ack && ack.ok === true && after.version === stored(), `${JSON.stringify(ack)}, A v${after.version}, banco v${stored()}`);

  // Eventos atrasados de outra mesa chegam pela conexão real de A: nada muda na tela nem no estado.
  const late = await a.page.evaluate(() => {
    const seen = [];
    const realToast = window.toast;
    window.toast = (...args) => { seen.push(String(args[0])); };
    const before = JSON.stringify({ v: sioGameState.version, score: sioGameState.score, room: sioRoom, table: sioGameState.table });
    const fake = { roomCode: 'ZZZZ99' };
    const events = {
      game_state: { ...fake, version: 999, phase: 'playing', myHand: [], score: { p1: 9, p2: 9 } },
      round_result: { ...fake, result: 'p2', roundWins: ['p2'], cards: [] }, hand_winner: { ...fake, winner: 'p2', winnerName: 'X', points: 1 },
      truco_called: { ...fake, level: 2, callerName: 'X' }, envido_resolved: { ...fake, accepted: true, winnerName: 'X', points: 2 },
      flor_resolved: { ...fake, accepted: false, points: 3 }, player_folded: { ...fake, folderName: 'X', winnerName: 'Y' },
      negotiation_voice: { ...fake, id: 'ZZZZ99:7', version: 7, text: 'Truco!' }, game_over: { ...fake, winner: 'p2', score: { p1: 0, p2: 12 } },
    };
    for (const [event, payload] of Object.entries(events)) for (const fn of sio.listeners(event)) fn(payload);
    const after = JSON.stringify({ v: sioGameState.version, score: sioGameState.score, room: sioRoom, table: sioGameState.table });
    window.toast = realToast;
    return { same: before === after, toasts: seen, gameOverOpen: !!document.querySelector('#m-online-over:not(.hidden), .online-over:not(.hidden)') , active: sioGameActive };
  });
  check('Online, eventos atrasados de outra mesa: estado, placar e mesa ativa não mudam; nenhum aviso; nenhum fim de jogo', late.same && late.toasts.length === 0 && late.active,
    JSON.stringify(late));

  // Troca de mesa: A sai (B vence por W.O.), cria a mesa C e B entra nela; um estado atrasado da mesa
  // anterior chega depois e não volta.
  const overB = await b.page.evaluate(() => { window.__overs = 0; const real = showOnlineGameOver; window.showOnlineGameOver = (...args) => { window.__overs += 1; return real(...args); }; return true; });
  await a.page.evaluate(() => new Promise(res => sio.emit('leave_match', {}, res)));
  await wait(2500);
  const overs = await b.page.evaluate(() => window.__overs);
  const rows = Number(sql(`select count(*) from onlineMatches where roomCode='${code}'`));
  check('Online, fim por saída: B recebe um fim de jogo só', overB && overs === 1, `${overs} fins`);
  check('Online, fim por saída: um resultado gravado no banco', rows === 1, `${rows} linhas em onlineMatches`);
  await a.page.evaluate(() => { releaseOnlineTable(); socketCreateRoom(); });
  await a.page.waitForFunction(old => !!sioRoom && sioRoom !== old, code, { timeout: 15000 });
  const code2 = await a.page.evaluate(() => sioRoom);
  await b.page.evaluate(code => { releaseOnlineTable(); show('online-lobby'); document.getElementById('sio-join-code').value = code; socketJoinRoom(); }, code2);
  for (const p of [a.page, b.page]) await p.waitForFunction(c => sioRoom === c && sioGameState && sioGameState.roomCode === c && sioGameState.myHand && sioGameState.myHand.length === 3, code2, { timeout: 15000 });
  const stale = await b.page.evaluate(oldCode => {
    const before = { room: sioRoom, v: sioGameState.version, rc: sioGameState.roomCode };
    for (const fn of sio.listeners('game_state')) fn({ roomCode: oldCode, version: 50, phase: 'game_over', myHand: [], score: { p1: 0, p2: 12 } });
    for (const fn of sio.listeners('game_over')) fn({ roomCode: oldCode, winner: 'p1', score: { p1: 12, p2: 0 } });
    return { before, after: { room: sioRoom, v: sioGameState.version, rc: sioGameState.roomCode, active: sioGameActive }, overs: window.__overs };
  }, code);
  check('Online, troca de mesa: o estado e o fim atrasados da mesa anterior não voltam para a mesa nova',
    stale.after.room === code2 && stale.after.rc === code2 && stale.after.v === stale.before.v && stale.after.active && stale.overs === 1, JSON.stringify(stale));
  void ua; void ub;
  await a.context.close(); await b.context.close();
}

(async () => {
  const browser = await chromium.launch();
  const cases = [
    ['envido', envidoEnterRepetido], ['flor', florTresCaminhos], ['flor-truco', florNaRespostaAoTruco], ['correr', correrRepetido], ['fim', fimUnicoComFEDesistencia],
    ['troca', trocaDePartidaComIaPensando], ['animacao', maoMudaDuranteAnimacao], ['restaurar', restaurar],
    ['negociacao', negociacaoMudaNaMesmaMao], ['campeonato', campeonatoUmResultado], ['online', onlineReconexaoETrocaDeMesa],
    ['positivo', fluxoPositivo],
  ];
  for (const [name, fn] of cases) {
    if (SO && !SO.includes(name)) continue;
    try { await fn(browser); } catch (e) { check(`${name}: o caso rodou até o fim`, false, e.message.split('\n')[0]); }
  }
  await browser.close();
  check('nenhum erro de JavaScript na página', jsErrors.length === 0, jsErrors.slice(0, 5).join(' | '));
  const failed = results.filter(r => !r.ok).length;
  console.log(`\n${results.length - failed} de ${results.length} verificações passaram.`);
  process.exit(failed ? 1 : 0);
})();
