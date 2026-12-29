// Motor de sons (Web Audio, sem arquivos). O interruptor "Efeitos sonoros" de Ajustes (CFG.sfx) liga e desliga tudo
// mais abaixo (o proxy que embrulha cada som). Uma janela que já traga o seu SFX continua valendo.
function makeSfxEngine(isOn){
  const on=typeof isOn==='function'?isOn:()=>true;
  let ctx=null;
  const timers=new Set();
  const live=new Set(); // osciladores e fontes tocando agora (hush os encerra)
  const get=()=>{
    if(!ctx)ctx=new (window.AudioContext||window.webkitAudioContext)();
    if(ctx.state==='suspended'&&ctx.resume)ctx.resume();
    return ctx;
  };
  // Toda nota confere o interruptor na hora de tocar: uma sequência já agendada se cala quando ele é desligado.
  const tone=(freq,dur,type='sine',vol=.18,attack=.01,decay=.1)=>{
    if(!on())return;
    try{
      const c=get(),o=c.createOscillator(),g=c.createGain();
      o.connect(g);g.connect(c.destination);
      o.type=type;o.frequency.value=freq;
      const t=c.currentTime;
      g.gain.setValueAtTime(0,t);
      g.gain.linearRampToValueAtTime(vol,t+attack);
      g.gain.exponentialRampToValueAtTime(.001,t+attack+decay+dur);
      live.add(o);o.onended=()=>live.delete(o);
      o.start(t);o.stop(t+attack+decay+dur+.05);
    }catch(e){}
  };
  const noise=(dur,vol=.08)=>{
    if(!on())return;
    try{
      const c=get(),buf=c.createBuffer(1,c.sampleRate*dur,c.sampleRate);
      const d=buf.getChannelData(0);
      for(let i=0;i<d.length;i++)d[i]=Math.random()*2-1;
      const src=c.createBufferSource(),g=c.createGain();
      src.buffer=buf;src.connect(g);g.connect(c.destination);
      g.gain.setValueAtTime(vol,c.currentTime);
      g.gain.exponentialRampToValueAtTime(.001,c.currentTime+dur);
      live.add(src);src.onended=()=>live.delete(src);
      src.start();
    }catch(e){}
  };
  // Passos agendados ficam anotados, para o interruptor poder cancelar todos de uma vez (hush).
  const later=(fn,ms)=>{const id=setTimeout(()=>{timers.delete(id);fn();},ms);timers.add(id);};
  const seq=(notes,gap,type,vol,dur)=>notes.forEach((f,i)=>later(()=>tone(f,dur,type,vol),i*gap));
  const api={
    card:()=>{noise(.08,.12);tone(440,.04,'square',.06);},
    truco:()=>seq([523,659,784],120,'sawtooth',.2,.08),
    envido:()=>{tone(392,.06,'triangle',.18);later(()=>tone(523,.1,'triangle',.2),100);},
    flor:()=>seq([523,659,784,1047],80,'sine',.18,.1),
    // Flor do adversário: outro tom (menor, mais grave), para não confundir com a tua.
    florRival:()=>seq([392,466,587,523],110,'triangle',.2,.12),
    // Correr: um "uuuh" descendente com um tapa de baralho no fim.
    fold:()=>{seq([330,294,262,196],110,'triangle',.2,.12);later(()=>noise(.1,.1),460);},
    win:()=>seq([523,659,784,1047,1319],70,'sine',.2,.15),
    lose:()=>seq([392,349,311,277],90,'sawtooth',.12,.12),
    click:()=>tone(880,.03,'sine',.08),
    deal:()=>{tone(600,.04,'sine',.1);later(()=>tone(700,.04,'sine',.1),60);later(()=>tone(800,.04,'sine',.1),120);},
    reveal:()=>{tone(440,.06,'sine',.12);later(()=>tone(660,.1,'sine',.16),80);},
    unlock:()=>seq([523,659,784,880,1047],60,'triangle',.22,.12),
  };
  // Cala já: cancela o que estava agendado e suspende o áudio (o próximo som, com o interruptor ligado, retoma).
  // Não é um som: o proxy do interruptor (mais abaixo) a deixa de fora, para ela rodar também com os efeitos desligados.
  api.hush=()=>{
    timers.forEach(id=>clearTimeout(id));timers.clear();
    live.forEach(n=>{try{n.stop();}catch(e){}try{n.disconnect();}catch(e){}});live.clear();
    try{if(ctx&&ctx.state==='running'&&typeof ctx.suspend==='function')ctx.suspend();}catch(e){}
  };
  return api;
}
const SFX = window.SFX || makeSfxEngine(()=>{try{return !(CFG&&CFG.sfx===false);}catch(e){return true;}});
window.SFX = SFX;
['fold','florRival'].forEach(k=>{if(typeof SFX[k]!=='function')SFX[k]=()=>{};});

// ═══════════════════════════════════════════════════════════════════════════════
// CONSOLIDATED SCRIPT - All game logic in one place to avoid redeclaration errors
// ═══════════════════════════════════════════════════════════════════════════════
// ── Variáveis globais (declaradas aqui para evitar ReferenceError entre scripts)
var sio = null;
var AUTH = { user: null, session: null }; // global auth state
var localUser = null; // será sobrescrito pela IIFE de auth
try { localUser = JSON.parse(localStorage.getItem('truco_local_user') || 'null'); } catch(e) {}
window.localUser = localUser;
var trpcMutation = async function(path, input) {
  const body = input !== undefined ? JSON.stringify({ json: input }) : JSON.stringify({ json: {} });
  const res = await fetch('/api/trpc/' + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include',
    body
  });
  const data = await res.json();
  if (data.error) throw new Error(data.error.message || 'tRPC error');
  return data.result?.data?.json ?? data.result?.data;
};
var trpcQuery = async function(path, input) {
  const q = input !== undefined ? '?input=' + encodeURIComponent(JSON.stringify({ json: input })) : '';
  const res = await fetch('/api/trpc/' + path + q, { credentials: 'include' });
  const data = await res.json();
  if (data.error) throw new Error(data.error.message || 'tRPC error');
  return data.result?.data?.json ?? data.result?.data;
};
var sioConnected = false;
var sioRoom = '';
/** A mesa que este cliente assiste como espectador (P3-23-08). */
var sioSpectating = null;
/**
 * P3-23-08. A mesa ativa (sioRoom) é a autoridade para tudo o que chega da partida: um evento
 * com o código de outra mesa (uma mesa deixada, o jogo anterior do campeonato, um atraso da
 * rede) não mexe na tela, no estado, nos modais nem na voz. Versões só se comparam dentro da
 * mesma mesa. Sem roomCode no evento (servidor antigo) ou sem mesa ativa, passa como antes.
 */
function fromOtherOnlineTable(data) {
  const eventRoom = data && data.roomCode ? String(data.roomCode) : null;
  // Quem só assiste (sem mesa própria) vê tudo pela tela do espectador: os avisos da mesa não valem para ele.
  if (!sioRoom && sioSpectating) return true;
  return !!(eventRoom && sioRoom && eventRoom !== String(sioRoom));
}
/**
 * P3-23-20. Os eventos de início, de espera e de entrada de adversário só valem para uma mesa
 * deste cliente: a ativa (sioRoom) ou uma que ele pediu e ainda não recebeu estado (a mesa
 * presencial que criou ou cujo convite aceitou). Com sioRoom vazio nada entra por acaso: um
 * atraso de uma mesa deixada não a revive nem troca a tela.
 */
var expectedOnlineTables = new Map();
var EXPECTED_TABLE_TTL_MS = 20 * 60 * 1000;
function expectOnlineTable(code) {
  if (!code) return;
  const key = String(code).toUpperCase();
  expectedOnlineTables.delete(key);
  expectedOnlineTables.set(key, Date.now());
  while (expectedOnlineTables.size > 4) expectedOnlineTables.delete(expectedOnlineTables.keys().next().value);
}
function forgetExpectedOnlineTable(code) {
  if (code) expectedOnlineTables.delete(String(code).toUpperCase());
}
function isExpectedOnlineTable(code) {
  const key = String(code).toUpperCase();
  const at = expectedOnlineTables.get(key);
  if (at === undefined) return false;
  if (Date.now() - at > EXPECTED_TABLE_TTL_MS) { expectedOnlineTables.delete(key); return false; }
  return true;
}
/** O código é o da mesa ativa ou o de uma pedida. Sem código (servidor antigo) só vale com mesa ativa. */
function isMyOnlineTable(code) {
  if (!code) return !!sioRoom;
  const eventRoom = String(code);
  return (!!sioRoom && eventRoom === String(sioRoom)) || isExpectedOnlineTable(eventRoom);
}
/**
 * Pedidos deste cliente em que o servidor decide a mesa (reconexão, ou sincronização sem mesa
 * nomeada): só a resposta a um deles pode trocar a mesa ativa. Uma sincronização que nomeia a
 * mesa (a periódica) nunca troca; a resposta atrasada dela, depois de o cliente mudar de mesa,
 * não faz a mesa antiga voltar. O pedido termina quando o servidor responde (o estado sempre
 * chega antes da resposta), quando a conexão cai ou depois de 15 s.
 */
var onlineTableRequests = new Set();
var TABLE_REQUEST_TTL_MS = 15 * 1000;
/**
 * P3-23-28. Cada pedido tem um número (`id`, que vai ao servidor e volta no estado de resposta) e a
 * geração da navegação em que nasceu. A geração sobe quando a mesa ativa muda de verdade (entrou em
 * outra, saiu, nova partida): um pedido de uma navegação anterior não autoriza mais nenhuma troca de
 * mesa, e uma resposta atrasada não é aceita só porque OUTRO pedido, mais novo, ainda está aberto:
 * a resposta tem de trazer o número de um pedido que ainda vale.
 */
var onlineNavigationGen = 0;
var onlineNavigationRoom = null;
var onlineRequestSeq = 0;
function trackOnlineNavigation() {
  const current = sioRoom ? String(sioRoom) : null;
  if (current === onlineNavigationRoom) return;
  onlineNavigationRoom = current;
  onlineNavigationGen += 1;
}
function beginOnlineTableRequest(kind, room) {
  onlineRequestSeq += 1;
  const token = { id: 'r' + onlineRequestSeq + '-' + Date.now().toString(36), kind, room: room ? String(room) : null, at: Date.now(), gen: onlineNavigationGen };
  onlineTableRequests.add(token);
  return token;
}
function endOnlineTableRequest(token) {
  onlineTableRequests.delete(token);
}
/**
 * P2-23-31. O estado de resposta chega ANTES do callback do mesmo pedido e, se o servidor pôs o jogador
 * noutra mesa, já mudou a navegação (geração nova). Isso não pode invalidar o próprio pedido: a mudança
 * foi a resposta dele. O pedido guarda a geração e a mesa em que a resposta dele o deixou.
 * `genBefore` é a geração de antes dessa mudança: só os pedidos daquela navegação contam (um pedido de
 * uma navegação anterior, A→B→A, nunca é dado como respondido). Sem número no estado (servidor antigo),
 * vale para os pedidos daquela navegação.
 */
function noteOnlineRequestAnswered(requestId, room, genBefore) {
  if (!room) return;
  for (const token of onlineTableRequests) {
    if (token.gen !== genBefore) continue;
    if (requestId && token.id !== String(requestId)) continue;
    token.answeredGen = onlineNavigationGen;
    token.answeredRoom = String(room);
  }
}
/**
 * P2-23-31. O callback de um pedido pode mexer na mesa, no papel, na partida ativa ou na tela? Só se a
 * navegação não mudou desde o pedido, ou se a única mudança foi a resposta dele para esta mesma mesa.
 * Uma saída definitiva, outra mesa, uma partida nova ou um pedido mais novo que já trocou a mesa
 * deixam o callback antigo sem efeito.
 */
function onlineRequestStillValid(token, room) {
  if (!token) return false;
  if (token.gen === onlineNavigationGen) return true;
  return token.answeredGen === onlineNavigationGen && !!room && token.answeredRoom === String(room);
}
/**
 * A resposta (`requestId`, o que o servidor devolveu no estado) pode trocar a mesa ativa? Só se
 * for a resposta a um pedido DESTA navegação em que o servidor escolhe a mesa. Sem `requestId`
 * (servidor antigo, que não o devolve) vale qualquer pedido assim desta navegação.
 */
function mayChooseOnlineTable(requestId) {
  const now = Date.now();
  for (const token of Array.from(onlineTableRequests)) {
    if (now - token.at > TABLE_REQUEST_TTL_MS) { onlineTableRequests.delete(token); continue; }
    if (token.gen !== onlineNavigationGen) continue;
    if (requestId && token.id !== String(requestId)) continue;
    if (token.kind === 'reconnect' || !token.room) return true;
  }
  return false;
}
var sioRole = '';
var sioOpponentName = '';
var sioMyName = '';
var sioInQueue = false;
var sioGameState = null;
var sioGameActive = false;
// ══════════ CARD IMAGES ══════════
const CARD_IMGS = window.__TRUCO_CARD_IMGS || { Ouros: {}, Bastos: {}, Espadas: {}, Copas: {} };
const CARD_BACK = '/cartas/verso.jpg';
const { CHARS, SUITS, RANKS, TARGET_1v1, TT_TN, TT_TP, tv, ev, isMan, makeDeck, calcEnvido } = window.__TRUCO_OFFLINE_GAME;
const TT_C = CARD_IMGS;
// Baralho escolhido em Ajustes (CFG.deck: '1' = anterior, '2' = novo e padrão). Só troca a imagem; regras e
// valores das cartas não dependem disso. Se o valor guardado for desconhecido, cai no padrão (Baralho 2).
const CARD_DECKS = window.__TRUCO_CARD_DECKS || { '1': CARD_IMGS };
const DECK_SUITS = ['Ouros','Bastos','Espadas','Copas'];
const DECK_RANKS = [1,2,3,4,5,6,7,10,11,12];
// Padrão = Baralho 2. Só quem escolheu o 1 em Ajustes (CFG.deck === '1') fica no 1; valor ausente ou
// desconhecido cai no padrão. Sem o manifesto do Baralho 2 carregado, usa o 1.
function cardDeckId(){ return (typeof CFG !== 'undefined' && CFG && CFG.deck === '1') || !CARD_DECKS['2'] ? '1' : '2'; }
function cimg(c){ return (CARD_DECKS[cardDeckId()] || CARD_IMGS)[c.suit]?.[c.rank] || ''; }
// Marca a imagem como arte de uma carta do jogo (naipe e número que ela mostra). Só as marcadas entram
// na troca de baralho; miniaturas do seletor, verso, patrocinadores e qualquer outra imagem ficam de fora.
// Com holder (a carta legível), a falha da imagem mostra o valor e o naipe em texto a cada vez que
// acontecer, e a carga bem-sucedida devolve a arte: os ouvintes ficam no elemento, sem { once }.
function attachCardArt(img, card, holder){
  img.setAttribute('data-card-art', '');
  img.setAttribute('data-card-suit', String(card.suit));
  img.setAttribute('data-card-rank', String(card.rank));
  if (holder) {
    img.addEventListener('error', () => holder.classList.add('card-img-failed'));
    img.addEventListener('load', () => holder.classList.remove('card-img-failed'));
    // Carta que não virou (26/12): enquanto a imagem baixa, a carta mostra o valor e o naipe (card-img-loading).
    img.addEventListener('error', () => holder.classList.remove('card-img-loading'));
    img.addEventListener('load', () => holder.classList.remove('card-img-loading'));
    retryCardArt(img);
  }
}
// A imagem que falhou é pedida de novo enquanto a carta estiver na tela, com espera crescente e número limitado
// de tentativas; antes, a mão podia ficar sem a arte até a carta sair.
const CARD_ART_RETRY_MS = [1000, 2000, 4000, 8000, 8000, 8000];
function retryCardArt(img){
  let tries = 0;
  let swap = img.artSwap;
  let asked = 0;
  img.addEventListener('load', () => { tries = 0; });
  img.addEventListener('error', () => {
    const failed = img.getAttribute('src');
    // Cada troca de baralho (img.artSwap, contada em swapCardImages) começa a contagem de novo.
    if (swap !== img.artSwap) { swap = img.artSwap; tries = 0; }
    if (tries >= CARD_ART_RETRY_MS.length) return;
    const at = swap;
    setTimeout(() => {
      // Trocou de baralho nesse meio tempo, mesmo que já tenha voltado: esta tentativa é de antes da troca e não vale.
      if (img.artSwap !== at) return;
      // Carta que já saiu da tela não pede a imagem de novo.
      // O ?r= muda o endereço: o Safari (WebKit) não pede de novo um endereço que acabou de falhar no mesmo elemento.
      if (img.isConnected && img.getAttribute('src') === failed) img.setAttribute('src', `${failed.split('?')[0]}?r=${++asked}`);
    }, CARD_ART_RETRY_MS[tries++]);
  });
}
// Baixa antes da hora as 40 cartas do baralho em uso, poucas por vez para não atrapalhar a partida. Chamada ao abrir
// o lobby online e as mesas. As imagens ficam guardadas aqui para a carta aparecer pronta; quem ligou a economia de
// dados do aparelho fica sem isso (as cartas baixam quando aparecem).
const DECK_WARM_AT_ONCE = 3;
const DECK_WARM = {};
function warmDeck(){
  const id = cardDeckId();
  if (DECK_WARM[id] || (navigator.connection && navigator.connection.saveData)) return;
  const kept = DECK_WARM[id] = [];
  const urls = DECK_SUITS.flatMap(suit => DECK_RANKS.map(rank => cimg({ suit, rank }))).filter(Boolean);
  let failed = false;
  let open = 0;
  const next = () => {
    const url = urls.shift();
    if (!url) {
      // Faltou alguma: a próxima abertura do lobby ou da mesa tenta de novo.
      if (!open && failed) delete DECK_WARM[id];
      return;
    }
    open++;
    const img = document.createElement('img');
    img.setAttribute('fetchpriority', 'low');
    img.onload = () => { open--; next(); };
    img.onerror = () => { open--; failed = true; next(); };
    img.src = url;
    kept.push(img);
  };
  for (let i = 0; i < DECK_WARM_AT_ONCE; i++) next();
}
// Troca a arte das cartas que já estão na tela (mão, mesa, histórico, online, replay), sem refazer a
// partida. O endereço novo vem do manifesto, para naipe e número válidos; o resto não é tocado.
function swapCardImages(){
  document.querySelectorAll('img[data-card-art]').forEach(img => {
    const suit = img.getAttribute('data-card-suit');
    const rank = Number(img.getAttribute('data-card-rank'));
    if (!DECK_SUITS.includes(suit) || !DECK_RANKS.includes(rank)) return;
    const next = cimg({ suit, rank });
    // A marca de falha só sai quando a nova imagem carregar (ouvinte de load); até lá o texto fica.
    if (typeof next !== 'string' || !next || img.getAttribute('src') === next) return;
    // A arte nova pode demorar: o valor e o naipe ficam à vista até ela chegar. Marca antes de trocar o endereço,
    // para o load ou o error da imagem nova sempre achar a marca; imagem já baixada não pisca o texto.
    const holder = img.closest('.readable-card');
    if (holder) holder.classList.add('card-img-loading');
    img.artSwap = (img.artSwap || 0) + 1;
    img.setAttribute('src', next);
    // complete também vale para a imagem que falhou; naturalWidth confirma que há arte para mostrar.
    if (holder && img.complete && img.naturalWidth > 0) holder.classList.remove('card-img-loading');
  });
}
function renderDeckPicker(){
  const id = cardDeckId();
  document.querySelectorAll('#cfg-deck [data-deck]').forEach(btn => {
    const on = btn.getAttribute('data-deck') === id;
    btn.setAttribute('aria-checked', on ? 'true' : 'false');
    btn.classList.toggle('on', on);
    btn.tabIndex = on ? 0 : -1;
  });
}
function setDeck(id){
  CFG.deck = id === '2' ? '2' : '1';
  // Primeiro o que o jogador vê: seletor e cartas na tela mudam mesmo que gravar falhe depois.
  renderDeckPicker();
  swapCardImages();
  if (CFG.deck === '2') {
    // Aquece o cache do navegador com o baralho novo para a troca não piscar.
    DECK_SUITS.forEach(s => DECK_RANKS.forEach(r => { const u = cimg({suit:s, rank:r}); if (u) document.createElement('img').src = u; }));
  }
  // Grava CFG (inclui o deck) em truco_cfg, o mesmo lugar dos outros ajustes. Sem armazenamento
  // (modo privado, cota cheia), a escolha vale só para esta visita e nada quebra.
  try { saveCfg(); } catch (e) {}
}
const DECK_IDS = ['1','2'];
function onDeckKey(ev){
  // Dentro do seletor, nenhuma tecla chega aos atalhos da partida no document (1/2/3, T, E, F, Enter,
  // Esc...). Sem preventDefault aqui: Tab segue movendo o foco e Enter e Espaço seguem ativando o botão.
  ev.stopPropagation();
  const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[ev.key];
  if (!step) return;
  ev.preventDefault();
  // Setas em círculo (padrão de radiogroup): a partir do botão com foco, as quatro andam para o outro.
  const from = (ev.target && ev.target.getAttribute && ev.target.getAttribute('data-deck')) || cardDeckId();
  const at = DECK_IDS.indexOf(from);
  const id = DECK_IDS[((at < 0 ? 0 : at) + step + DECK_IDS.length) % DECK_IDS.length];
  setDeck(id);
  const target = document.querySelector('#cfg-deck [data-deck="' + id + '"]');
  if (target) target.focus();
}

// ══════════════════════════════════════════════════════════════
//  PROFILE & STATS
// ══════════════════════════════════════════════════════════════
const DEFAULT_P = {name:'Peão',wins:0,losses:0,games:0,xp:0,coins:0,unlocked:['gauchao','prenda'],streak:0,bestStreak:0,charStats:{}};
let TT_P = {...DEFAULT_P};
function loadP(){try{const s=localStorage.getItem('truco_P5');if(s)TT_P={...DEFAULT_P,...JSON.parse(s)};}catch(e){}}
function saveP(){try{localStorage.setItem('truco_P5',JSON.stringify(TT_P));}catch(e){}}
function lvlOf(xp){let l=1;while(300*l*l<=xp)l++;return l;}
function xpFor(l){return 300*l*l}
function addCharStat(charId, won){
  if(!TT_P.charStats[charId])TT_P.charStats[charId]={wins:0,losses:0};
  if(won)TT_P.charStats[charId].wins++;else TT_P.charStats[charId].losses++;
}

// ══════════════════════════════════════════════════════════════
//  THEME
// ══════════════════════════════════════════════════════════════
let darkMode = localStorage.getItem('truco_dark')==='1';
function applyTheme(){document.body.classList.toggle('dark',darkMode);}
function toggleTheme(){darkMode=!darkMode;localStorage.setItem('truco_dark',darkMode?'1':'0');applyTheme();SFX.click();}

// ══════════════════════════════════════════════════════════════
//  TIMER
// ══════════════════════════════════════════════════════════════
let timerInt=null, timerSec=0, timerMax=30;
function startTimer(){
  timerSec=timerMax;
  runTimer();
}
// O relógio corre a partir do tempo que resta (startTimer começa cheio; resumeTimer continua de onde parou).
function runTimer(){
  clearInterval(timerInt);
  updateTimer();
  timerInt=setInterval(()=>{
    timerSec--;
    updateTimer();
    if(timerSec<=0){clearInterval(timerInt);autoPlay();}
  },1000);
}
// Retoma o relógio da jogada de onde parou (cancelar o painel do Envido sem cantar não zera nem congela o tempo).
function resumeTimer(){
  if(TT_G._ended||TT_G.phase!=='playing'||TT_G.turn!=='hu')return;
  if(timerSec<=0){startTimer();return;}
  runTimer();
}
function stopTimer(){clearInterval(timerInt);document.getElementById('timer-fill').style.width='100%';document.getElementById('timer-fill').className='timer-fill';}
function updateTimer(){
  const pct=timerSec/timerMax*100;
  const el=document.getElementById('timer-fill');
  el.style.width=pct+'%';
  if(pct<20)el.className='timer-fill danger';
  else if(pct<45)el.className='timer-fill warn';
  else el.className='timer-fill';
}
function autoPlay(){
  // Auto-fold or play weakest card if timer runs out
  if(TT_G.phase==='playing'&&TT_G.turn==='hu'&&TT_G.pHand.length){
    toast('Tempo esgotado! Carta automática.','lose');
    humanPlay(0);
  }
}

// ══════════════════════════════════════════════════════════════
//  ONLINE (PeerJS)
// ══════════════════════════════════════════════════════════════

const QUICK_MSGS=['Boa mão!','Truco mesmo!','Bah!','Sorte!','Vai custar!','Mão boa!','😂','🤠','🎯'];

function applyNetMove(data){
  // Apply opponent's move in online game
  if(data.action==='play_card'){
    const card=TT_G.aiHand.find(c=>c.id===data.cardId)||TT_G.aiHand[0];
    if(card)aiPlay(card);
  }else if(data.action==='truco'){
    aiCallTruco();
  }else if(data.action==='envido'){
    const {action:act,bet}=data;
    TT_G.envChain.push(act);TT_G.envBet=bet;
    TT_G.envChal='ai';TT_G.lastEnvChal='ai';TT_G.turn='hu';TT_G.phase='envido_neg';
    showEnvidoChallenge(act,bet);
  }else if(data.action==='accept_truco'){
    closeModal('m-truco');
    const nt=TT_G.truChal;TT_G.phase='playing';TT_G.turn=nt;
    renderAll();setPh(nt==='hu'?'▶ Sua vez':'⏳ '+aiName()+' pensa...',nt==='hu'?'ph-play':'ph-wait');
    if(nt==='ai')guardedTimeout(()=>aiPlay(pickCard()),900);
  }else if(data.action==='refuse_truco'){
    closeModal('m-truco');
    const pts=TT_G.truLvl===2?1:TT_TP[TT_G.truLvl-1];TT_G.score.hu+=pts;
    renderScores();toast(`Adversário disse Não quero! Você +${pts} 🏆`,'win');
    if(TT_G.score.hu>=TT_G.target){endGame('hu');return;}
    guardedTimeout(deal,1200);
  }else if(data.action==='accept_envido'){
    resolveEnvido(true);
  }else if(data.action==='refuse_envido'){
    resolveEnvido(false);
  }
}



// ══ FUNÇÕES AUXILIARES CONSOLIDADAS ══

function aiPlay(card){
  if(!card||!TT_G.aiHand.length||stepPending())return;
  // REGRA: nunca jogar 2 cartas na mesma rodada
  if(TT_G.table.some(t=>t.player==='ai'))return;
  if(!markAction('jogada-ia'))return;
  SFX.card();
  const bks=document.getElementById('ai-bks');
  if(bks&&bks.children[0])bks.children[0].classList.add('fly');
  const idx=TT_G.aiHand.findIndex(c=>c.id===card.id);
  TT_G.aiHand.splice(idx<0?0:idx,1);
  // Replay: só o que é público (a carta jogada), nunca as cartas que ficam na mão (P2-028-R5-02).
  if(!TT_G.replay)TT_G.replay=[];
  TT_G.replay.push({type:'card_played',data:{player:'ai',card:{...card},hand:TT_G.handNo},ts:Date.now(),score:{...TT_G.score},rw:[...TT_G.rw]});
  TT_G.table.push({card,player:'ai'});TT_G.pfirst.ai=true;TT_G.turn='hu';
  renderAll();setPh('\u25b6 Sua vez','ph-play');startTimer();
  // Só resolve a rodada se o humano já jogou também
  if(TT_G.table.some(t=>t.player==='hu'))checkRound();
}

function bubbleSay(msg,thinking=false){
  const b=document.getElementById('bubble');
  if(!b)return;
  b.innerHTML=thinking
    ?'<span class="tdots"><span class="tdot"></span><span class="tdot"></span><span class="tdot"></span></span>'
    :('"'+msg+'"');
  // Voice synthesis
  if(!thinking&&msg&&TT_G.char&&CFG&&CFG.voice){
    setTimeout(()=>speak(msg.replace(/["""]/g,''),TT_G.char.id),200);
  }
}

function humanTruco(){
  if(TT_G.phase!=='playing'||TT_G.turn!=='hu'||stepPending())return;
  if(TT_G.lastTruChal==='hu'||TT_G.truLvl>=4)return;
  if(!markAction('truco'))return;
  stopTimer();SFX.truco();
  trackStat('trucosCalled');
  const lvl=TT_G.truLvl+1;
  TT_G.phase='truco_neg';TT_G.truLvl=lvl;TT_G.truChal='hu';TT_G.lastTruChal='hu';TT_G.turn='ai';
  addHist('Você cantou '+TT_TN[lvl]+'!');
  if(lvl===2)typeof fxCallVoice==='function'&&fxCallVoice('truco');
  setPh('🔥 '+TT_TN[lvl],'ph-truco');renderSideBtns();bubbleSay('',true);
  guardedTimeout(aiRespondTruco,aiDelay(1500));
}

// Temporizador preso à partida e à mão em que foi marcado: se, quando vencer, o estado do
// jogo já for outro (partida nova, outra mão), a ação não acontece. Sem isto, a revelação
// do envido, a próxima mão e a vez da máquina marcadas por uma mão ou partida anterior
// agiam sobre a seguinte (pontos somados na mão errada, mão distribuída duas vezes).
// Cada partida, mão e restauração recebe uma geração nova (TT_G._gen). Um temporizador só age
// se ainda for a mesma geração: mesmo que o objeto e o número da mão coincidam (partida
// restaurada com Object.assign), o callback de antes não executa na partida atual.
function guardedTimeout(fn,ms){
  const G=TT_G,hand=G.handNo,gen=G._gen;
  return setTimeout(()=>{
    if(TT_G!==G||TT_G.handNo!==hand||TT_G._gen!==gen)return;
    fn();
  },ms);
}

// Identidade de cada ação (P2-23-06): a geração também muda a cada decisão aceita dentro da mão
// (jogada, canto, resposta, desistência, apuração da vaza, revelação do Envido). Um temporizador
// marcado por uma decisão só age se nenhuma outra tiver sido aceita depois dela: mesmo que a fase
// e o turno voltem aos mesmos valores, a resposta agendada para uma negociação anterior não vale
// para a atual.
// Partida salva (PR #62): a decisão apaga a gravação desta partida antes de qualquer efeito, e a próxima gravação
// só acontece depois que ela termina, se o estado ficar estável (sem voltar atrás numa jogada, sem contar duas vezes).
// P2-062-R3-01: se a gravação anterior desta partida não puder ser invalidada (o aparelho não deixou apagar nem
// sobrescrever), a decisão NÃO acontece: a partida para aqui, sem efeito nenhum, e continua salva no ponto de antes.
// Devolve false nesse caso, e quem chamou volta sem fazer nada.
// P2-062-R3-02: o mesmo se a conta do aparelho já não for a dona da partida (trocada sem aviso a esta aba): nenhuma
// decisão dela conta para a outra conta. A conferência é local (o aparelho e a sessão já confirmada), sem servidor.
function markAction(kind){TT_G._gen=Symbol(kind);if(!cpuSaveOwnerStill(TT_G)){cpuSaveHalt(CPU_SAVE_MSG_ACCOUNT);return false;}if(!cpuSaveDrop()){cpuSaveHalt(CPU_SAVE_MSG_DEVICE);return false;}cpuSaveSchedule();return true;}

// O jogo espera um passo automático e não aceita decisão de ninguém até ele acontecer: partida
// encerrada, mão encerrada à espera da próxima, vaza sendo apurada (as duas cartas na mesa) ou
// Envido sendo revelado, ou cartas ainda sendo distribuídas (_dealUntil, distribuição lenta). É o que mantém um único passo agendado por vez: sem isto, uma jogada,
// um canto ou uma desistência nesse intervalo agia por cima do passo pendente (pontos depois de a
// mão já estar decidida, Envido alterado durante a revelação).
function stepPending(){
  return !!(TT_G._ended||TT_G.phase==='game_over'||TT_G._handEnding
    ||(TT_G._dealUntil&&Date.now()<TT_G._dealUntil)
    ||(TT_G._envResolving&&!TT_G.envRes)
    ||(TT_G.table&&TT_G.table.some(t=>t.player==='hu')&&TT_G.table.some(t=>t.player==='ai')));
}
// Defeito B1: enquanto as cartas chegam só Correr fica disponível (jogada e cantos seguem travados por stepPending).
// Mesmas condições de stepPending, menos a distribuição.
function dealing(){return !!(TT_G._dealUntil&&Date.now()<TT_G._dealUntil);}
function foldBlocked(){
  return !!(TT_G._ended||TT_G.phase==='game_over'||TT_G._handEnding
    ||(TT_G._envResolving&&!TT_G.envRes)
    ||(TT_G.table&&TT_G.table.some(t=>t.player==='hu')&&TT_G.table.some(t=>t.player==='ai')));
}

// P3-51-02: o único lugar que fecha e esvazia o painel dos pontos do Envido contra a máquina (pts-reveal). Muda a
// sequência do painel, o que invalida o fechamento agendado de qualquer revelação anterior; devolve a nova.
// Chamado no começo de cada revelação, no fim dela e quando uma partida nova começa (startGame).
function clearPtsReveal(){
  const panel=document.getElementById('pts-reveal');
  if(!panel)return '';
  const seq=String((Number(panel.dataset.seq)||0)+1);panel.dataset.seq=seq;
  panel.classList.add('hidden');
  // Textos do quadro (pontos, Ganhou/Perdeu, manchete, +pontos, placar, nota do empate) e as marcas de quem ganhou
  // e quem perdeu (13/12: visual novo da revelação).
  for(const id of['pr-ai','pr-hu','pr-hu-w','pr-ai-w','pr-head','pr-sub','pr-tab','pr-note']){const el=document.getElementById(id);if(el)el.textContent='';}
  for(const id of['pr-head','pr-hu-box','pr-ai-box']){const el=document.getElementById(id);if(el){el.classList.remove('win');el.classList.remove('lose');}}
  return seq;
}

function resolveEnvido(accept){
  // Um envido vale uma vez: o Enter repetido (ou um clique repetido) durante a revelação de
  // 4,9 s, e qualquer resposta depois de o envido já ter sido resolvido, não somam de novo.
  // Nada mexe no envido de uma partida encerrada, nem depois de resolvido, nem fora de uma
  // negociação de Envido: a validação vem antes de qualquer efeito (modal, estatística, pontos).
  if(TT_G._ended||TT_G.phase!=='envido_neg'||TT_G.envRes||TT_G._envResolving||stepPending())return;
  // Quem tem Flor não aceita o Envido da máquina: responde com a Flor (botão) ou diz Não quero.
  if(accept&&canHumanAnswerEnvidoWithFlor())return;
  closeModal('m-envido');
  if(!markAction('envido-resolvido'))return;
  TT_G._envResolving=true;
  typeof fxCallVoice==='function'&&fxCallVoice(accept?'quero':'nao_quero');
  // Track stats
  trackStat('envidoCalled');
  const myPts=TT_G.envPts&&TT_G.envPts.hu||0;
  if(TT_P.advStats){
    TT_P.advStats.avgEnvidoPts=((TT_P.advStats.avgEnvidoPts||0)*(TT_P.advStats.envidoCount||0)+myPts)/((TT_P.advStats.envidoCount||0)+1);
    TT_P.advStats.envidoCount=(TT_P.advStats.envidoCount||0)+1;
  }
  const nextPhase=TT_G.trucoPendEnv?'truco_neg':'playing';
  // Após envido, o mano joga primeiro (envido só é cantado antes de qualquer carta)
  const nextTurn=TT_G.trucoPendEnv?(TT_G.truChal==='hu'?'ai':'hu'):TT_G.handMano;
  if(accept){
    SFX.reveal();
    // Pedido de 13/12: no Quero, os pontos de envido dos dois aparecem (só os números, como no online).
    // As cartas seguem a regra da casa: só as de quem ganhou, e só no fim da mão.
    // P3-51-02: começa limpo (e invalida o fechamento agendado de uma revelação anterior).
    const seq=clearPtsReveal();
    document.getElementById('pr-ai').textContent=TT_G.envPts.ai;
    document.getElementById('pr-hu').textContent=TT_G.envPts.hu;
    const winner=TT_G.envPts.hu>TT_G.envPts.ai?'hu':TT_G.envPts.ai>TT_G.envPts.hu?'ai':TT_G.handMano;
    // Pedido de 13/12 (usuários não entendiam quem ganhou ou perdeu o Envido): manchete com o resultado do ponto de
    // vista de quem joga, "Ganhou"/"Perdeu" em cada quadro, quantos pontos vão para quem e como fica o placar. Só
    // mostra o que a pessoa já veria no fim: os pontos dos dois, o vencedor e o que ele leva (a conta é a mesma do
    // passo protegido abaixo, que segue sendo quem aplica o placar).
    // Falta Envido (Will, 13/12): o mesmo cpuFaltaEnvidoValue() do passo protegido, não o que falta a quem ganhou.
    const gain=TT_G.envChain.includes('falta_envido')?cpuFaltaEnvidoValue():TT_G.envBet;
    const huBox=document.getElementById('pr-hu-box'),aiBox=document.getElementById('pr-ai-box'),head=document.getElementById('pr-head');
    document.getElementById('pr-hu-w').textContent=winner==='hu'?'✓ Ganhou':'✗ Perdeu';
    document.getElementById('pr-ai-w').textContent=winner==='ai'?'✓ Ganhou':'✗ Perdeu';
    (winner==='hu'?huBox:aiBox).classList.add('win');(winner==='hu'?aiBox:huBox).classList.add('lose');
    head.classList.add(winner==='hu'?'win':'lose');
    head.textContent=winner==='hu'?'🎯 Você ganhou o Envido!':'😕 Você perdeu o Envido';
    typeof fxEnvidoResult==='function'&&fxEnvidoResult(winner==='hu');
    document.getElementById('pr-sub').textContent='+'+gain+(gain===1?' ponto para ':' pontos para ')+(winner==='hu'?'você':aiName());
    document.getElementById('pr-tab').textContent='Placar: Você '+(TT_G.score.hu+(winner==='hu'?gain:0))+' × '+(TT_G.score.ai+(winner==='ai'?gain:0))+' '+aiName();
    document.getElementById('pr-note').textContent=TT_G.envPts.hu===TT_G.envPts.ai?'Empate nos pontos: ganha quem é mão.':'';
    const panel=document.getElementById('pts-reveal');
    panel.classList.remove('hidden');
    // O painel fecha e esvazia sozinho depois da revelação, mesmo que a partida tenha mudado nesse meio-tempo (o
    // passo protegido abaixo não roda para outra partida). Só fecha o painel desta revelação: uma revelação nova ou
    // uma partida nova (startGame) já limparam e mudaram a sequência.
    // 4,9 s: eram 2,9 s; o Will pediu mais uns 2 s com o placar dos pontos na tela (13/12).
    setTimeout(()=>{if(panel.dataset.seq===seq)clearPtsReveal();},4900);
    guardedTimeout(()=>{
      if(TT_G.phase==='game_over'||TT_G._ended)return;
      if(!markAction('envido-revelado'))return;
      // Falta Envido aceito: vale o que falta ao placar mais alto para a meta, não importa quem ganhe.
      if(TT_G.envChain.includes('falta_envido'))TT_G.envBet=cpuFaltaEnvidoValue();
      TT_G.score[winner]+=TT_G.envBet;TT_G.envRes=true;TT_G.envWinner=winner;
      // Regra da casa de 06/12 (cartas no fim da mão): só quem ganhou o envido aceito mostra, e só no fim da mão.
      TT_G.showdown=(TT_G.showdown||[]).concat([cpuShowdownEntry(winner,'envido')]);
      if(winner==='hu')trackStat('envidoWins');else trackStat('envidoLosses');
      addHist((winner==='hu'?'Você':aiNameHtml())+' ganhou o envido +'+TT_G.envBet);
      toast(winner==='hu'?'Envido seu! +'+TT_G.envBet+' 🎯':aiName()+' ganhou +'+TT_G.envBet,winner==='hu'?'win':'lose');
      renderScores();if(TT_G.score[winner]>=TT_G.target){endGame(winner);return;}
      afterEnvido(nextPhase,nextTurn);
    },4900);
  }else{
    const winner=TT_G.envChal,pts=envRefusePts();
    TT_G.score[winner]+=pts;TT_G.envRes=true;
    addHist('Não quero ao Envido. '+(winner==='hu'?'Você':aiNameHtml())+' +'+pts+'pt'+(pts>1?'s':''));
    toast(winner==='hu'?'Não quero ao Envido! Você +'+pts+' 🎯':'Não quero ao Envido! '+aiName()+' leva +'+pts,winner==='hu'?'win':'info');
    SFX.click();renderScores();if(TT_G.score[winner]>=TT_G.target){endGame(winner);return;}
    afterEnvido(nextPhase,nextTurn);
  }
}

function aiCallTruco(){
  if(!markAction('truco-ia'))return;
  const lvl=TT_G.truLvl+1;
  TT_G.phase='truco_neg';TT_G.truLvl=lvl;TT_G.truChal='ai';TT_G.lastTruChal='ai';TT_G.turn='hu';
  addHist(`${escapeRoomText(TT_G.char.name)} cantou ${TT_TN[lvl]}!`);
  if(_coachMode){const isBluff=TT_G.char.bluff>0.4&&Math.random()<TT_G.char.bluff;showCoachTip(isBluff?"ai_truco_bluff":"ai_truco");}
  showTrucoModal();
  if(lvl===2)typeof fxCallVoice==='function'&&fxCallVoice('truco');
}

function aiCallEnvido(){
  if(!markAction('envido-ia'))return;
  const pts=TT_G.envPts.ai;
  let action=pts>=30?'real_envido':'envido';
  let bet=action==='real_envido'?3:2;
  // A Flor nunca sai sozinha (Will, 15/12): se o jogador tem flor, o envido fica pendente e ele responde clicando no
  // botão Flor (showEnvidoChallenge troca o Quero por ela). A máquina decidiu o envido só pela própria mão.
  TT_G.envChain.push(action);TT_G.envBet=bet;
  TT_G.envChal='ai';TT_G.lastEnvChal='ai';TT_G.turn='hu';TT_G.phase='envido_neg';
  addHist(`${escapeRoomText(TT_G.char.name)} cantou ${action.replace(/_/g,' ')}! (${bet}pts)`);
  showEnvidoChallenge(action,bet);
  if(_coachMode)showCoachTip("ai_envido");
}

function openSettings(){
  document.getElementById('settings-overlay').classList.remove('hidden');
  applyCfg();
  setTimeout(()=>{addSupabaseConfig();addTestBtn();},50);
}

function saveMatchHistory(entry){
  if(!entry.replay&&TT_G.replay){
    entry.replay={events:TT_G.replay.slice(-100),char:TT_G.char,finalScore:{...TT_G.score},hist:[...(TT_G.hist||[])].slice(0,20)};
  }
  // Privacidade (P2-028-R5-02): o histórico guarda só o que foi público na partida (cartas jogadas, placar,
  // cantos) e as cartas mostradas no fim das mãos; entradas antigas, com as mãos inteiras, são limpas aqui.
  if(entry.replay&&typeof entry.replay==='object')entry.replay={...entry.replay,events:cpuReplayPublic(entry.replay.events)};
  const h=loadLocalHistory();
  h.forEach(e=>{if(e.replay&&typeof e.replay==='object')e.replay.events=cpuReplayPublic(e.replay.events);});
  h.unshift(entry);
  if(h.length>30)h.splice(30);
  localStorage.setItem('truco_hist',JSON.stringify(h));
}

// Histórico único: partidas contra a máquina (deste aparelho) e partidas online (da conta),
// na mesma lista, da mais recente para a mais antiga.
let _historyReq = 0;
function historyCard(e){
  const won=e.result==='win';
  const date=new Date(e.ts).toLocaleDateString('pt-BR',{day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'});
  const meta=[date,e.duration,e.kind].filter(Boolean).join(' · ');
  return `<div class="hist-item" data-kind="${e.online?'online':'ai'}" style="background:var(--surf);border:1px solid var(--bdr);border-radius:var(--r2);padding:.85rem;margin-bottom:.6rem;display:flex;align-items:center;gap:.8rem">
      <span style="font-size:1.6rem">${charAvatarHTML(e.charAv)}</span>
      <div style="flex:1">
        <div style="font-weight:700;font-size:.82rem">${e.charName}</div>
        <div style="font-size:.65rem;color:var(--txt3)">${meta}</div>
      </div>
      <div style="text-align:right">
        <div style="font-size:.9rem;font-weight:700;color:${won?'var(--green)':'var(--red)'}">${e.score}</div>
        <div style="font-size:.6rem;font-weight:700;padding:.1rem .4rem;border-radius:999px;background:${won?'var(--green-bg)':'var(--red-bg)'};color:${won?'var(--green)':'var(--red)'};">${won?'Vitória':'Derrota'}</div>
      </div>
    </div>`;
}
function onlineHistoryEntry(m,userId){
  const isP1=m.player1Id===userId;
  const flags=m.isWalkover?' (W.O.)':'';
  return {
    online:true, ts:new Date(m.playedAt).getTime()||0, charAv:'🌐',
    charName:escapeRoomText(isP1?m.player2Name:m.player1Name)+flags,
    duration:m.durationSeconds?Math.floor(m.durationSeconds/60)+'min':'',
    kind:'Online'+(m.mode?' · '+escapeRoomText(String(m.mode).toUpperCase()):''),
    score:`${isP1?m.scoreP1:m.scoreP2}×${isP1?m.scoreP2:m.scoreP1}`,
    result:m.winnerId===userId?'win':'loss'
  };
}
// A conta mudou: descarta buscas em andamento e redesenha o Histórico, se estiver aberto.
// Login ou saída em outra aba: esta aba passa a usar a mesma conta (o cookie da sessão já é
// o da outra aba), e o Histórico, a chave e o torneio se ajustam a ela.
window.addEventListener('storage',e=>{
  if(e.key!=='truco_local_user'&&e.key!==null)return;
  let u=null;try{u=JSON.parse(localStorage.getItem('truco_local_user')||'null');}catch(_){}
  if(((window.localUser&&window.localUser.id)??null)===((u&&u.id)??null))return;
  // Como no login e na saída desta aba: a conexão em tempo real autenticada como a conta
  // anterior é encerrada, e a próxima entra como a conta nova.
  if(typeof resetSocketSession==='function')resetSocketSession();
  if(typeof window.saveLocalUser==='function')window.saveLocalUser(u,'outra-aba');
});
function onHistoryAccountChanged(){
  _historyReq++;
  if(document.getElementById('history-scr')?.classList.contains('on'))renderHistory();
}
function renderHistory(){
  const req=++_historyReq;
  const local=loadLocalHistory().map(e=>({...e,kind:'Contra a máquina'}));
  const body=document.getElementById('history-body');
  const user=window.localUser||null;
  const draw=(online,note)=>{
    // Resposta de outra conta (login ou saída durante a busca) não aparece nesta sessão.
    if(req!==_historyReq||((window.localUser&&window.localUser.id)??null)!==((user&&user.id)??null))return;
    const all=local.concat(online).sort((a,b)=>(b.ts||0)-(a.ts||0));
    const noteHtml=note?`<p class="hist-note" style="color:var(--txt2);font-size:.72rem;text-align:center;margin:0 0 .6rem">${note}</p>`:'';
    if(!all.length){body.innerHTML=noteHtml+'<p style="color:var(--txt3);font-style:italic;text-align:center;padding:2rem">Nenhuma partida jogada ainda.</p>';return;}
    body.innerHTML=noteHtml+all.map(historyCard).join('');
  };
  if(!user||typeof window.trpcQuery!=='function'){draw([],user?'':'Entre na sua conta para ver também as partidas online.');return;}
  draw([],'Carregando partidas online...');
  window.trpcQuery('online.matchHistory').then(list=>{
    // Só as partidas de que esta conta participou.
    draw((Array.isArray(list)?list:[]).filter(m=>m&&(m.player1Id===user.id||m.player2Id===user.id)).map(m=>onlineHistoryEntry(m,user.id)),'');
  }).catch(e=>{
    console.error('[History]',e);
    draw([],'Não foi possível carregar as partidas online agora.');
  });
}

const ESTADOS_BR=[
  {uf:'AC',nome:'Acre'},{uf:'AL',nome:'Alagoas'},{uf:'AP',nome:'Amapá'},{uf:'AM',nome:'Amazonas'},
  {uf:'BA',nome:'Bahia'},{uf:'CE',nome:'Ceará'},{uf:'DF',nome:'Distrito Federal'},{uf:'ES',nome:'Espírito Santo'},
  {uf:'GO',nome:'Goiás'},{uf:'MA',nome:'Maranhão'},{uf:'MT',nome:'Mato Grosso'},{uf:'MS',nome:'Mato Grosso do Sul'},
  {uf:'MG',nome:'Minas Gerais'},{uf:'PA',nome:'Pará'},{uf:'PB',nome:'Paraíba'},{uf:'PR',nome:'Paraná'},
  {uf:'PE',nome:'Pernambuco'},{uf:'PI',nome:'Piauí'},{uf:'RJ',nome:'Rio de Janeiro'},{uf:'RN',nome:'Rio Grande do Norte'},
  {uf:'RS',nome:'Rio Grande do Sul'},{uf:'RO',nome:'Rondônia'},{uf:'RR',nome:'Roraima'},{uf:'SC',nome:'Santa Catarina'},
  {uf:'SP',nome:'São Paulo'},{uf:'SE',nome:'Sergipe'},{uf:'TO',nome:'Tocantins'}
];

// Cada chamada de renderRanking() recebe um número; só a mais recente pode desenhar o
// resultado. Assim uma resposta lenta de um filtro antigo nunca substitui a do filtro atual.
let _rankingReq = 0;

function _rankingMsg(panel, text, color, withRetry) {
  panel.innerHTML = '';
  const box = document.createElement('div');
  box.style.cssText = 'text-align:center;padding:2rem;color:' + color;
  const p = document.createElement('div');
  p.textContent = text;
  box.appendChild(p);
  if (withRetry) {
    const b = document.createElement('button');
    b.className = 'mb mb-yes';
    b.style.marginTop = '.8rem';
    b.textContent = 'Tentar de novo';
    b.onclick = () => renderRanking();
    box.appendChild(b);
  }
  panel.appendChild(box);
}

async function renderRanking() {
  const body = document.getElementById('ranking-body');
  if (!body) return;
  const reqId = ++_rankingReq;

  // Filtros de estado e cidade
  const filterState = window._rankingFilterState || '';
  const filterCity = window._rankingFilterCity || '';
  // Dois rankings (auditoria de 2026-12-07, P1-001): o oficial conta só as partidas online
  // gravadas pelo servidor; o contra a máquina mostra as partidas locais, não verificadas.
  const kind = window._rankingKind === 'machine' ? 'machine' : 'online';

  // O formulário é montado uma vez e fica; só o painel de resultados troca de conteúdo.
  if (!document.getElementById('rank-results')) {
    body.innerHTML = `
      <div role="group" aria-label="Qual ranking" style="display:flex;gap:.5rem;margin-bottom:.5rem">
        <button type="button" id="rank-kind-online" onclick="setRankingKind('online')" style="flex:1;padding:.45rem .6rem;border:1px solid var(--bdr);border-radius:var(--r);font-weight:700;font-size:.75rem;cursor:pointer">🌐 Online</button>
        <button type="button" id="rank-kind-machine" onclick="setRankingKind('machine')" style="flex:1;padding:.45rem .6rem;border:1px solid var(--bdr);border-radius:var(--r);font-weight:700;font-size:.75rem;cursor:pointer">🤖 Contra a máquina</button>
      </div>
      <div id="rank-kind-info" style="font-size:.68rem;color:var(--txt3);margin-bottom:.6rem"></div>
      <div style="background:var(--surf);border:1px solid var(--bdr);border-radius:var(--r);padding:.75rem;margin-bottom:.75rem">
        <div style="font-size:.7rem;color:var(--txt3);margin-bottom:.4rem;text-transform:uppercase;letter-spacing:.08em">Filtrar por região</div>
        <div style="display:flex;gap:.5rem;flex-wrap:wrap">
          <select id="rank-filter-state" style="flex:1;min-width:120px;padding:.4rem;border:1px solid var(--bdr);border-radius:var(--r);background:var(--bg);color:var(--txt1);font-size:.75rem">
            <option value="">Todos os estados</option>
            ${ESTADOS_BR.map(e=>`<option value="${e.uf}">${e.uf} - ${e.nome}</option>`).join('')}
          </select>
          <input id="rank-filter-city" type="text" placeholder="Cidade (opcional)" style="flex:1;min-width:120px;padding:.4rem;border:1px solid var(--bdr);border-radius:var(--r);background:var(--bg);color:var(--txt1);font-size:.75rem" />
          <button onclick="applyRankingFilter()" style="padding:.4rem .8rem;background:var(--gold);color:#000;border:none;border-radius:var(--r);font-weight:700;font-size:.75rem;cursor:pointer">🔍 Filtrar</button>
        </div>
      </div>
      <div id="rank-filter-info" style="font-size:.7rem;color:var(--txt3);margin-bottom:.5rem"></div>
      <div id="rank-results"></div>
    `;
  }
  for (const k of ['online', 'machine']) {
    const b = document.getElementById('rank-kind-' + k);
    if (!b) continue;
    const on = k === kind;
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
    // Fora de seleção: fundo transparente e texto dourado, legível no tema claro e no escuro.
    b.style.background = on ? 'var(--gold)' : 'transparent';
    b.style.color = on ? '#000' : 'var(--gold)';
    b.style.borderColor = 'var(--gold)';
  }
  document.getElementById('rank-kind-info').textContent = kind === 'online'
    ? 'Ranking oficial: partidas online 1×1 registradas pelo servidor.'
    : 'Partidas contra a máquina, informadas pelo próprio aparelho. Não verificado e fora do ranking oficial.';
  // Valores do filtro entram pelas propriedades do DOM, nunca dentro de HTML.
  document.getElementById('rank-filter-state').value = filterState;
  document.getElementById('rank-filter-city').value = filterCity;
  const info = document.getElementById('rank-filter-info');
  info.textContent = filterState || filterCity
    ? 'Filtrado: ' + (filterState ? (ESTADOS_BR.find(e => e.uf === filterState)?.nome || filterState) : 'Todos') + (filterCity ? ' / ' + filterCity : '')
    : '';
  const panel = document.getElementById('rank-results');
  _rankingMsg(panel, '⏳ Carregando ranking...', 'var(--txt3)', false);

  let ranking;
  try {
    ranking = await window.trpcQuery(kind === 'online' ? 'localAuth.ranking' : 'localAuth.machineRanking', { state: filterState || undefined, city: filterCity || undefined });
  } catch (err) {
    if (reqId !== _rankingReq) return;
    console.error('Erro ao carregar ranking:', err);
    _rankingMsg(panel, 'Erro ao carregar ranking.', 'var(--red)', true);
    return;
  }
  if (reqId !== _rankingReq) return; // resposta de um filtro antigo: descarta

  if (!Array.isArray(ranking) || ranking.length === 0) {
    _rankingMsg(panel, filterState || filterCity ? 'Nenhum jogador encontrado com esses filtros.' : (kind === 'online' ? 'Ninguém entrou no ranking online ainda.' : 'Ninguém entrou no ranking ainda.'), 'var(--txt3)', false);
    return;
  }

  const esc = v => escapeRoomText(String(v ?? ''));
  const rows = ranking.map((r, i) => {
    const medal = i < 3 ? ['🥇', '🥈', '🥉'][i] : `${i+1}º`;
    return `<tr>
      <td style="text-align:center;font-size:1.1rem">${medal}</td>
      <td style="font-weight:600">${escapeRoomText(r.name || 'Anônimo')}</td>
      <td style="text-align:center;font-size:.75rem;color:var(--txt3)">${escapeRoomText(r.state || '--')} ${r.city ? `/ ${escapeRoomText(r.city)}` : ''}</td>
      <td style="text-align:center;font-weight:700;color:var(--green)">${esc(r.wins)}</td>
      <td style="text-align:center;color:var(--red)">${esc(r.losses)}</td>
      <td style="text-align:center;color:var(--txt3)">${esc(r.total)}</td>
      <td style="text-align:center;font-weight:700;color:var(--gold-d)">${esc(r.winRate)}%</td>
    </tr>`;
  }).join('');

  panel.innerHTML = `
    <div style="overflow-x:auto">
      <table class="rank-table" style="width:100%;border-collapse:collapse">
        <thead>
          <tr style="background:var(--surf);border-bottom:2px solid var(--bdr)">
            <th style="padding:.5rem;text-align:center">#</th>
            <th style="padding:.5rem;text-align:left">Jogador</th>
            <th style="padding:.5rem;text-align:center">Região</th>
            <th style="padding:.5rem;text-align:center">Vitórias</th>
            <th style="padding:.5rem;text-align:center">Derrotas</th>
            <th style="padding:.5rem;text-align:center">Total</th>
            <th style="padding:.5rem;text-align:center">% Vit.</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
  `;
}

function setRankingKind(kind) {
  window._rankingKind = kind === 'machine' ? 'machine' : 'online';
  renderRanking();
}

function applyRankingFilter() {
  const state = document.getElementById('rank-filter-state').value;
  const city = document.getElementById('rank-filter-city').value.trim();
  window._rankingFilterState = state;
  window._rankingFilterCity = city;
  renderRanking();
}

function renderLegacyProfile(){
  TT_P.lv=lvlOf(TT_P.xp);
  const xc=TT_P.xp-xpFor(TT_P.lv),xn=xpFor(TT_P.lv+1)-xpFor(TT_P.lv);
  const wr=TT_P.games?Math.round(TT_P.wins/TT_P.games*100):0;
  const charRows=CHARS.map(ch=>{
    const s=TT_P.charStats[ch.id]||{wins:0,losses:0};
    const tot=s.wins+s.losses;
    const wr2=tot?Math.round(s.wins/tot*100):0;
    return '<tr><td>'+charAvatarHTML(ch)+' '+ch.name+'</td><td>'+s.wins+'</td><td>'+s.losses+'</td><td><span class="stat-bar-wrap"><span class="stat-bar-fill" style="width:'+wr2+'%"></span></span> '+(tot?wr2+'%':'--')+'</td></tr>';
  }).join('');
  document.getElementById('profile-body').innerHTML=`
    <div style="max-width:480px;margin:0 auto">
      <div style="text-align:center;padding:.75rem 0 1rem">
        <div style="font-size:3rem">${(TT_P.shopActive&&TT_P.shopActive.avatar?SHOP_ITEMS.avatars.find(a=>a.id===TT_P.shopActive.avatar)?.icon:null)||'🤠'}</div>
        <div style="font-size:1.1rem;font-weight:700;margin:.2rem 0">${TT_P.name}</div>
        <div style="font-size:.72rem;color:var(--txt3)">Nível ${TT_P.lv} · ${TT_P.xp} XP · ELO ${getMyElo()} <span class="div-badge ${getDivision(getMyElo()).cls}" style="font-size:.6rem">${getDivision(getMyElo()).name}</span></div>
        <div class="xpw" style="width:130px;height:6px;margin:.4rem auto"><span class="xpf" style="width:${Math.min(100,xc/xn*100)}%"></span></div>
      </div>
      <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:.5rem;margin-bottom:.9rem">
        ${[['Vitórias',TT_P.wins,'var(--green)'],['Derrotas',TT_P.losses,'var(--red)'],['Partidas',TT_P.games,'var(--blue)'],['% Vitória',wr+'%','var(--gold-d)'],['Moedas','🪙'+TT_P.coins,'var(--gold-d)'],['Melhor seq.',(TT_P.bestStreak||0)+'v','#7b2d8b']].map(([l,v,c])=>'<div style="background:var(--surf);border:1px solid var(--bdr);border-radius:var(--r);padding:.55rem;text-align:center"><div style="font-size:.57rem;color:var(--txt3);text-transform:uppercase;letter-spacing:.09em">'+l+'</div><div style="font-size:1.1rem;font-weight:700;color:'+c+'">'+v+'</div></div>').join('')}
      </div>
      <div style="margin-bottom:.9rem">
        <div style="font-size:.65rem;color:var(--txt3);text-transform:uppercase;letter-spacing:.1em;margin-bottom:.4rem">Por personagem</div>
        <table class="stats-table"><thead><tr><th>Adversário</th><th>V</th><th>D</th><th>% Vitória</th></tr></thead><tbody>${charRows}</tbody></table>
      </div>
      <div style="margin-bottom:.9rem">
        <div style="font-size:.65rem;color:var(--txt3);text-transform:uppercase;letter-spacing:.1em;margin-bottom:.4rem">Desbloqueados (${TT_P.unlocked.length}/${CHARS.length})</div>
        <div style="display:flex;flex-wrap:wrap;gap:.38rem">${CHARS.map(ch=>'<span style="font-size:1.25rem;opacity:'+(TT_P.unlocked.includes(ch.id)?1:.2)+'" title="'+ch.name+'">'+charAvatarHTML(ch)+'</span>').join('')}</div>
      </div>
      <div style="margin-bottom:.75rem;display:flex;gap:.5rem">
        <button onclick="show('stats-scr');renderAdvStats()" style="flex:1;background:var(--surf2);border:1.5px solid var(--bdr2);color:var(--txt2);padding:.5rem;border-radius:var(--r);cursor:pointer;font-family:inherit;font-size:.78rem;font-weight:500">📊 Estatísticas</button>
        <button onclick="show('achievements-scr');renderAchievements()" style="flex:1;background:var(--gold-bg);border:1.5px solid var(--gold-bdr);color:var(--gold-d);padding:.5rem;border-radius:var(--r);cursor:pointer;font-family:inherit;font-size:.78rem;font-weight:600">🏆 ${(TT_P.unlockedAch||[]).length}/${ACHIEVEMENTS.length}</button>
      </div>
      <div style="margin-bottom:.75rem;display:flex;gap:.5rem">
        <button onclick="show('history-scr');renderHistory()" style="flex:1;background:var(--surf2);border:1.5px solid var(--bdr2);color:var(--txt2);padding:.5rem;border-radius:var(--r);cursor:pointer;font-family:inherit;font-size:.78rem;font-weight:500">📋 Histórico</button>
        <button onclick="show('online-history-scr');renderOnlineHistory()" style="flex:1;background:var(--surf2);border:1.5px solid var(--bdr2);color:var(--txt2);padding:.5rem;border-radius:var(--r);cursor:pointer;font-family:inherit;font-size:.78rem;font-weight:500">🌐 Hist. Online</button>
      </div>
      <div style="margin-bottom:.75rem">
        <div style="font-size:.65rem;color:var(--txt3);margin-bottom:.3rem">Minha região:</div>
        <div style="display:flex;gap:.35rem;flex-wrap:wrap">
          ${REGIONS.slice(0,6).map(r=>{const sel=(TT_P.region||'RS')===r.id;const bg=sel?'var(--gold)':'var(--surf2)';const col=sel?'#fff':'var(--txt2)';return`<button onclick="setMyRegion('${r.id}');renderProfile()" style="background:${bg};color:${col};border:1px solid var(--bdr2);border-radius:999px;padding:.2rem .55rem;cursor:pointer;font-size:.7rem">${r.flag} ${r.sub}</button>`;}).join('')}
        </div>
      </div>
      <div>
        <div style="font-size:.68rem;color:var(--txt3);margin-bottom:.3rem">Nome de gaudério:</div>
        <div style="display:flex;gap:.45rem">
          <input id="ni" type="text" value="${TT_P.name}" maxlength="16" class="auth-input">
          <button onclick="saveName()" style="background:var(--gold);color:#fff;border:none;padding:.4rem .85rem;border-radius:var(--r);cursor:pointer;font-size:.8rem;font-weight:700;font-family:inherit">Salvar</button>
        </div>
      </div>
      <div id="google-link-section" style="margin-top:.9rem;padding:.75rem;background:var(--surf);border:1px solid var(--bdr);border-radius:var(--r)">
        <div style="font-size:.65rem;color:var(--txt3);text-transform:uppercase;letter-spacing:.1em;margin-bottom:.5rem">Conta Google</div>
        <div id="google-link-status" style="display:flex;align-items:center;gap:.5rem;margin-bottom:.5rem">
          <span style="font-size:.8rem">Carregando...</span>
        </div>
        <div id="google-link-actions"></div>
      </div>
    </div>`;
  // Carrega status de vinculação Google de forma assíncrona
  loadGoogleLinkStatus();
}

function escapeProfileText(value) {
  return String(value == null ? '' : value).replace(/[&<>'"]/g, function(char) {
    return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[char];
  });
}

function formatProfileDate(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'Data indisponível' : date.toLocaleDateString('pt-BR', { day: '2-digit', month: 'short', year: 'numeric' });
}

function formatProfileDuration(seconds) {
  if (!seconds || seconds < 60) return seconds ? `${seconds}s` : '—';
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  return remainder ? `${minutes}m ${remainder}s` : `${minutes} min`;
}

function renderProfileMatch(match) {
  const won = match.result === 'win';
  const accent = won ? 'var(--green)' : 'var(--red)';
  const result = won ? 'Vitória' : 'Derrota';
  const source = match.source === 'online' ? 'Partida online' : 'Desafio contra IA';
  const walkover = match.isWalkover ? ' · W.O.' : '';
  return `<article style="display:flex;align-items:center;gap:.65rem;padding:.7rem 0;border-bottom:1px solid var(--bdr)">
    <div style="width:2.2rem;height:2.2rem;display:grid;place-items:center;border-radius:50%;background:var(--surf2);font-size:1.1rem">${escapeProfileText(match.opponentAvatar)}</div>
    <div style="min-width:0;flex:1">
      <div style="display:flex;align-items:center;gap:.4rem;min-width:0"><strong style="font-size:.83rem;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escapeProfileText(match.opponent)}</strong><span style="font-size:.58rem;color:var(--txt3);white-space:nowrap">${source}${walkover}</span></div>
      <div style="font-size:.67rem;color:var(--txt3);margin-top:.12rem">${formatProfileDate(match.playedAt)} · ${formatProfileDuration(match.durationSeconds)}</div>
    </div>
    <div style="text-align:right"><div style="font-weight:800;font-size:.78rem;color:${accent}">${result}</div><div style="font-size:.82rem;color:var(--txt);margin-top:.1rem">${escapeProfileText(match.scoreLabel)}</div></div>
  </article>`;
}

// P2-89-R3-01: cada carga do perfil tem um número; a troca de conta invalida as que estão a caminho.
let _profileReq = 0;
/** Id da conta desta aba (o mesmo que a troca de conta entre abas acompanha), ou null. */
function profileSessionUserId() {
  const u = window.localUser;
  return u && u.id != null ? String(u.id) : null;
}
async function renderProfile() {
  const body = document.getElementById('profile-body');
  if (!body) return;
  const req = ++_profileReq;
  body.innerHTML = `<div style="max-width:720px;margin:0 auto;padding:1rem 0"><div style="padding:1.5rem;text-align:center;color:var(--txt3)">Carregando seu desempenho...</div></div>`;
  try {
    const data = await trpcQuery('localAuth.profileDashboard');
    if (req !== _profileReq) return;
    const profile = data.profile;
    window._profileData = profile;
    const stats = data.stats;
    const displayName = escapeProfileText(profile.name || 'Gaudério');
    const location = [profile.city, profile.state].filter(Boolean).map(escapeProfileText).join(' · ') || 'Região não informada';
    const history = data.recentMatches || [];
    const championTournaments = data.championTournaments || [];
    const winRateWidth = Math.max(0, Math.min(100, stats.winRate || 0));
    const statCard = (label, value, color, hint) => `<div style="background:var(--surf);border:1px solid var(--bdr);border-radius:var(--r);padding:.75rem;min-width:0"><div style="font-size:.6rem;color:var(--txt3);text-transform:uppercase;letter-spacing:.09em">${label}</div><div style="font-size:1.25rem;font-weight:800;color:${color};margin-top:.18rem">${value}</div>${hint ? `<div style="font-size:.62rem;color:var(--txt3);margin-top:.15rem">${hint}</div>` : ''}</div>`;
    body.innerHTML = `<div style="max-width:720px;margin:0 auto;padding-bottom:1.25rem">
      <section style="background:linear-gradient(135deg,var(--surf),var(--surf2));border:1px solid var(--gold-bdr);border-radius:calc(var(--r) + 4px);padding:1rem;margin-bottom:.85rem;display:flex;gap:.85rem;align-items:center">
        <div id="profile-avatar" style="width:3.5rem;height:3.5rem;border-radius:50%;display:grid;place-items:center;background:var(--gold-bg);border:1px solid var(--gold-bdr);font-size:1.75rem;overflow:hidden">${profileAvatarHTML(profile.avatarUrl)}</div>
        <div style="min-width:0;flex:1"><h2 style="margin:0;color:var(--txt);font-size:1.1rem;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${displayName}</h2><p style="margin:.18rem 0 0;color:var(--txt3);font-size:.72rem">${location}</p><p style="margin:.18rem 0 0;color:var(--txt3);font-size:.62rem">Na cancha desde ${formatProfileDate(profile.createdAt)}</p></div>
        <div style="display:flex;flex-direction:column;gap:.35rem"><button onclick="openProfileEdit()" style="background:var(--gold);border:0;color:#fff;border-radius:var(--r);padding:.45rem .55rem;cursor:pointer;font-family:inherit;font-size:.7rem;font-weight:700">Editar perfil</button><button onclick="openModal('m-auth');renderAuthModal()" style="background:transparent;border:1px solid var(--bdr2);color:var(--txt2);border-radius:var(--r);padding:.45rem .55rem;cursor:pointer;font-family:inherit;font-size:.7rem">Conta</button></div>
      </section>
      <section style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:.55rem;margin-bottom:.85rem">
        ${statCard('Vitórias', stats.wins, 'var(--green)', `${stats.total} partidas`)}
        ${statCard('Taxa de vitória', `${stats.winRate}%`, 'var(--gold-d)', `${stats.losses} derrotas`)}
        ${statCard('Partidas online', stats.onlineMatches, 'var(--blue)', 'contra outros jogadores')}
        ${statCard('Pontos por partida', stats.averageScore == null ? '—' : stats.averageScore, 'var(--txt)', stats.averageOpponentScore == null ? 'Sem placar registrado' : `adversário: ${stats.averageOpponentScore}`)}
      </section>
      <section style="background:var(--surf);border:1px solid var(--bdr);border-radius:var(--r);padding:.8rem;margin-bottom:.85rem">
        <div style="display:flex;justify-content:space-between;align-items:baseline;gap:.75rem"><div><div style="font-size:.7rem;color:var(--txt3);text-transform:uppercase;letter-spacing:.1em">Aproveitamento</div><strong style="font-size:1rem;color:var(--txt)">${stats.wins} vitórias em ${stats.total} partidas</strong></div><span style="font-size:.8rem;font-weight:800;color:var(--gold-d)">${stats.winRate}%</span></div>
        <div style="height:.5rem;background:var(--surf2);border-radius:999px;overflow:hidden;margin-top:.6rem"><div style="height:100%;width:${winRateWidth}%;background:linear-gradient(90deg,var(--gold),var(--green));border-radius:inherit;transition:width .2s ease-out"></div></div>
      </section>
      <section style="background:linear-gradient(135deg,rgba(200,168,75,.15),var(--surf));border:1px solid rgba(200,168,75,.42);border-radius:var(--r);padding:.8rem;margin-bottom:.85rem">
        <div style="font-size:.7rem;color:var(--tg-gold,#c8a84b);text-transform:uppercase;letter-spacing:.1em">Títulos na cancha</div>
        <strong style="font-size:.92rem;color:var(--txt)">${championTournaments.length ? `${championTournaments.length} campeonato(s) vencido(s)` : 'Ainda não há títulos registrados'}</strong>
        <div style="margin-top:.5rem">${championTournaments.length ? championTournaments.map(t => `<div style="display:flex;justify-content:space-between;align-items:center;gap:.6rem;padding:.5rem 0;border-top:1px solid rgba(200,168,75,.18)"><div style="min-width:0"><div style="font-size:.76rem;font-weight:700">🏆 ${escapeProfileText(t.name)}</div><div style="font-size:.62rem;color:var(--txt3)">${t.prize ? `Prêmio: ${escapeProfileText(t.prize)} · ` : ''}${t.completedAt ? new Date(t.completedAt).toLocaleDateString('pt-BR') : 'Data não informada'}</div></div><a href="${escapeProfileText(t.certificateUrl)}" target="_blank" rel="noopener" style="font-size:.62rem;color:var(--tg-gold,#c8a84b);border:1px solid rgba(200,168,75,.5);padding:.32rem .45rem;border-radius:var(--r);text-decoration:none;white-space:nowrap">📜 Certificado</a></div>`).join('') : '<div style="font-size:.7rem;color:var(--txt3);margin-top:.35rem">Vença um campeonato mano a mano para receber teu certificado gauchesco.</div>'}</div>
      </section>
      <section id="profile-birthday" style="background:var(--surf);border:1px solid var(--bdr);border-radius:var(--r);padding:.8rem;margin-bottom:.85rem"></section>
      <section style="background:var(--surf);border:1px solid var(--bdr);border-radius:var(--r);padding:.8rem">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:.75rem"><div><div style="font-size:.7rem;color:var(--txt3);text-transform:uppercase;letter-spacing:.1em">Histórico de partidas</div><strong style="font-size:.92rem;color:var(--txt)">Últimas ${Math.min(history.length, 25)} partidas</strong></div><button onclick="renderProfile()" style="background:transparent;border:1px solid var(--bdr2);color:var(--txt2);border-radius:var(--r);padding:.35rem .5rem;cursor:pointer;font-family:inherit;font-size:.68rem">Atualizar</button></div>
        <div style="margin-top:.45rem">${history.length ? history.map(renderProfileMatch).join('') : `<div style="text-align:center;padding:1.5rem .5rem;color:var(--txt3)"><div style="font-size:1.4rem">🃏</div><strong style="display:block;color:var(--txt2);margin:.35rem 0">Ainda não há partidas registradas</strong><span style="font-size:.72rem">Jogue contra a IA ou entre em uma sala online para construir seu histórico.</span></div>`}</div>
      </section>
    </div>`;
    if (typeof renderBirthdayCard === 'function') renderBirthdayCard(profile.id);
  } catch (error) {
    if (req !== _profileReq) return; // P3-89-R4-01: falha de um pedido antigo não apaga o perfil atual
    console.error('Erro ao carregar perfil:', error);
    body.innerHTML = `<div style="max-width:520px;margin:2rem auto;text-align:center;padding:1.25rem;background:var(--surf);border:1px solid var(--red);border-radius:var(--r)"><div style="font-size:1.5rem">⚠️</div><strong style="display:block;margin:.45rem 0;color:var(--txt)">Não foi possível carregar o perfil</strong><p style="font-size:.75rem;color:var(--txt3);margin:0 0 .8rem">Verifique sua conexão e tente novamente.</p><button onclick="renderProfile()" style="background:var(--gold);border:0;color:#fff;border-radius:var(--r);padding:.5rem .8rem;cursor:pointer;font-family:inherit;font-weight:700">Tentar novamente</button></div>`;
  }
}
// ══ EDITAR PERFIL (nome, telefone, estado, cidade e foto) ══
function profileAvatarHTML(url) {
  return url ? `<img src="${escapeProfileText(url)}" alt="Sua foto" style="width:100%;height:100%;object-fit:cover">` : charAvatarHTML('🤠');
}
function profileReadPhoto(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = document.createElement('img');
    img.onload = () => {
      try {
        const size = 256;
        const canvas = document.createElement('canvas');
        canvas.width = size; canvas.height = size;
        const side = Math.min(img.width, img.height);
        canvas.getContext('2d').drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, size, size);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
        resolve(dataUrl.split(',')[1]);
      } catch (e) { reject(e); } finally { URL.revokeObjectURL(url); }
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Não foi possível ler a foto. Escolha uma imagem JPG, PNG ou WebP.')); };
    img.src = url;
  });
}
let _profileEditToken = 0;
let _profileEditOpener = null;
/**
 * P2-89-R3-01: a conta desta aba mudou (login ou saída aqui ou em outra aba). A janela de edição aberta para a conta
 * anterior é fechada e as respostas dela passam a ser ignoradas; o perfil antigo sai da memória.
 */
function onProfileAccountChanged() {
  _profileReq++;
  window._profileData = null;
  if (document.getElementById('profile-edit-overlay')) closeProfileEdit();
  const screen = document.getElementById('profile-scr');
  if (screen && screen.classList.contains('on')) {
    if (profileSessionUserId()) renderProfile();
    else { const body = document.getElementById('profile-body'); if (body) body.innerHTML = ''; }
  }
}
function closeProfileEdit() {
  _profileEditToken++; // invalida qualquer resposta que ainda esteja a caminho
  const el = document.getElementById('profile-edit-overlay');
  if (el) el.remove();
  const opener = _profileEditOpener;
  _profileEditOpener = null;
  if (opener && document.body.contains(opener) && typeof opener.focus === 'function') opener.focus();
}
/** Cidades do IBGE por UF (arquivo estático, baixado uma vez). Se falhar, o campo vira texto livre. */
function loadCidadesBR() {
  if (!window._cidadesBRPromise) {
    window._cidadesBRPromise = fetch('/cidades-br.json', { credentials: 'omit' })
      .then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .catch(err => { window._cidadesBRPromise = null; throw err; });
  }
  return window._cidadesBRPromise;
}
function openProfileEdit() {
  const p = window._profileData || {};
  const opener = document.activeElement;
  closeProfileEdit();
  _profileEditOpener = opener;
  const token = ++_profileEditToken;
  const field = 'width:100%;box-sizing:border-box;padding:.55rem .6rem;border-radius:var(--r);border:1px solid var(--bdr2);background:var(--surf2);color:var(--txt);font-family:inherit;font-size:.85rem';
  const label = 'display:block;font-size:.66rem;color:var(--txt3);text-transform:uppercase;letter-spacing:.08em;margin:.6rem 0 .2rem';
  const overlay = document.createElement('div');
  overlay.id = 'profile-edit-overlay';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-labelledby', 'pe-title');
  overlay.style.cssText = 'position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,.6);display:flex;align-items:center;justify-content:center;padding:1rem';
  overlay.innerHTML = `<div style="background:var(--surf);border:1px solid var(--gold-bdr);border-radius:calc(var(--r) + 4px);padding:1rem;width:100%;max-width:420px;max-height:92vh;overflow-y:auto">
    <h3 id="pe-title" style="margin:0 0 .6rem;color:var(--txt)">Editar perfil</h3>
    <div style="display:flex;align-items:center;gap:.75rem">
      <div id="pe-photo" style="width:4.2rem;height:4.2rem;border-radius:50%;overflow:hidden;background:var(--gold-bg);border:1px solid var(--gold-bdr);display:grid;place-items:center;font-size:2rem">${p.avatarUrl ? `<img src="${escapeProfileText(p.avatarUrl)}" alt="Sua foto" style="width:100%;height:100%;object-fit:cover">` : '🤠'}</div>
      <div style="display:flex;flex-direction:column;gap:.35rem">
        <button type="button" id="pe-pick" style="background:var(--gold);border:0;color:#fff;border-radius:var(--r);padding:.4rem .6rem;cursor:pointer;font-family:inherit;font-size:.72rem;font-weight:700">Trocar foto</button>
        <input id="pe-file" type="file" accept="image/*" style="display:none" aria-label="Escolher foto">
        <button type="button" id="pe-remove" style="background:transparent;border:1px solid var(--bdr2);color:var(--txt2);border-radius:var(--r);padding:.35rem .6rem;cursor:pointer;font-family:inherit;font-size:.7rem">Remover foto</button>
      </div>
    </div>
    <p style="font-size:.64rem;color:var(--txt3);margin:.4rem 0 0">A foto é salva na hora que você escolhe. Os dados abaixo só são salvos ao clicar em "Salvar".</p>
    <label style="${label}" for="pe-name">Nome</label><input id="pe-name" style="${field}" maxlength="100" value="">
    <label style="${label}" for="pe-ddd">Celular</label>
    <div style="display:flex;gap:.5rem"><input id="pe-ddd" aria-label="DDD" placeholder="DDD" style="${field};width:5rem;flex:none" maxlength="2" inputmode="numeric" autocomplete="tel-area-code" value=""><input id="pe-phone" aria-label="Número do celular" placeholder="99999-0000" style="${field}" maxlength="10" inputmode="numeric" autocomplete="tel-local" value=""></div>
    <label style="${label}" for="pe-state">Estado</label><select id="pe-state" style="${field}"><option value="">Não informar</option>${ESTADOS_BR.map(e => `<option value="${e.uf}">${e.uf} - ${e.nome}</option>`).join('')}</select>
    <label style="${label}" for="pe-city">Cidade</label><select id="pe-city" style="${field}"><option value="">Escolha o estado primeiro</option></select>
    <input id="pe-city-text" aria-label="Cidade" style="${field};display:none;margin-top:.4rem" maxlength="100" placeholder="Digite a cidade" value="">
    <p style="font-size:.65rem;color:var(--txt3);margin:.6rem 0 0">O e-mail e a senha são alterados em "Conta".</p>
    <div id="pe-msg" role="status" aria-live="polite" style="min-height:1.1rem;font-size:.72rem;margin-top:.4rem;color:var(--red)"></div>
    <div style="display:flex;gap:.5rem;margin-top:.5rem"><button type="button" id="pe-save" style="flex:1;background:var(--gold);border:0;color:#fff;border-radius:var(--r);padding:.6rem;cursor:pointer;font-family:inherit;font-weight:700">Salvar</button><button type="button" id="pe-cancel" style="flex:1;background:transparent;border:1px solid var(--bdr2);color:var(--txt2);border-radius:var(--r);padding:.6rem;cursor:pointer;font-family:inherit">Cancelar</button></div>
  </div>`;
  document.body.appendChild(overlay);
  const $ = id => overlay.querySelector('#' + id);
  // Esta janela ainda é a atual? Respostas de operações antigas são ignoradas.
  const live = () => token === _profileEditToken && document.getElementById('profile-edit-overlay') === overlay;
  // O perfil carregado ainda é o desta janela (mesma conta)? Sem isso, nada de estado compartilhado é alterado.
  // A sessão desta aba ainda é a da conta para a qual a janela foi aberta?
  const sameAccount = () => p.id != null && profileSessionUserId() === String(p.id);
  const sameProfile = () => window._profileData === p && sameAccount();
  const accountChanged = () => { msg('A conta deste navegador mudou. Feche e abra o perfil de novo.', false); };
  // Foto salva na hora: atualiza também o perfil atrás da janela, mesmo que depois o jogador clique em Cancelar.
  const showSavedPhoto = url => {
    p.avatarUrl = url;
    const head = document.getElementById('profile-avatar');
    if (head) head.innerHTML = profileAvatarHTML(url);
    $('pe-photo').innerHTML = url ? `<img src="${escapeProfileText(url)}" alt="Sua foto" style="width:100%;height:100%;object-fit:cover">` : '🤠';
  };
  let busy = 0;
  const msg = (text, ok) => { if (!live()) return; const el = $('pe-msg'); el.textContent = text; el.style.color = ok ? 'var(--green)' : 'var(--red)'; };
  const setBusy = on => {
    busy += on ? 1 : -1;
    const lock = busy > 0;
    overlay.setAttribute('aria-busy', lock ? 'true' : 'false');
    ['pe-pick', 'pe-remove', 'pe-save', 'pe-cancel', 'pe-file'].forEach(id => { const el = $(id); if (el) el.disabled = lock; });
  };

  // ── telefone ──
  (function () {
    let d = String(p.phone || '').replace(/\D/g, '');
    if ((d.length === 12 || d.length === 13) && d.indexOf('55') === 0) d = d.slice(2);
    if (d.length === 10 || d.length === 11) {
      $('pe-ddd').value = d.slice(0, 2);
      $('pe-phone').value = d.slice(2, d.length - 4) + '-' + d.slice(-4);
    } else if (d) {
      $('pe-phone').value = d; // formato antigo: o jogador confere e completa
    }
  })();
  $('pe-ddd').addEventListener('input', e => { e.target.value = e.target.value.replace(/\D/g, '').slice(0, 2); if (e.target.value.length === 2) $('pe-phone').focus(); });
  $('pe-phone').addEventListener('input', e => {
    const d = e.target.value.replace(/\D/g, '').slice(0, 9);
    e.target.value = d.length > 4 ? d.slice(0, d.length - 4) + '-' + d.slice(-4) : d;
  });

  // ── estado e cidade ──
  $('pe-name').value = p.name || '';
  $('pe-state').value = p.state || '';
  const norm = t => String(t || '').trim().toLocaleLowerCase('pt-BR');
  let cityToken = 0;
  // A lista de cidades ainda está a caminho? Enquanto estiver, o seletor não tem o valor atual.
  let cityLoading = false;
  const fillCities = async (uf, wanted) => {
    const mine = ++cityToken;
    cityLoading = false;
    const sel = $('pe-city'), txt = $('pe-city-text');
    txt.style.display = 'none'; txt.value = '';
    sel.style.display = '';
    if (!uf) { sel.innerHTML = '<option value="">Escolha o estado primeiro</option>'; sel.disabled = true; return; }
    sel.disabled = true;
    sel.innerHTML = '<option value="">Carregando cidades...</option>';
    cityLoading = true;
    try {
      const all = await loadCidadesBR();
      if (!live() || mine !== cityToken) return;
      cityLoading = false;
      const list = all[uf] || [];
      let html = '<option value="">Escolha a cidade</option>' + list.map(c => `<option value="${escapeProfileText(c)}">${escapeProfileText(c)}</option>`).join('');
      const match = wanted ? list.find(c => norm(c) === norm(wanted)) : null;
      if (wanted && !match) html += `<option value="${escapeProfileText(wanted)}">${escapeProfileText(wanted)} (atual)</option>`;
      sel.innerHTML = html;
      sel.value = match || wanted || '';
      sel.disabled = false;
    } catch (_) {
      if (!live() || mine !== cityToken) return;
      cityLoading = false;
      // sem a lista: o jogador digita a cidade
      sel.style.display = 'none'; sel.disabled = true;
      txt.style.display = ''; txt.value = wanted || '';
    }
  };
  $('pe-state').addEventListener('change', e => fillCities(e.target.value, ''));
  fillCities(p.state || '', p.city || '');

  // ── foto: salva na hora ──
  $('pe-pick').onclick = () => $('pe-file').click();
  $('pe-file').onchange = async e => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file) return;
    if (!sameProfile()) { accountChanged(); return; }
    setBusy(true);
    msg('Enviando a foto...', true);
    try {
      const imageBase64 = await profileReadPhoto(file);
      if (!live()) return;
      if (!sameProfile()) { accountChanged(); return; }
      const res = await window.trpcMutation('localAuth.uploadAvatar', { imageBase64, expectedUserId: p.id });
      if (!live() || !sameProfile()) return;
      showSavedPhoto(res.avatarUrl);
      msg('Foto atualizada.', true);
    } catch (err) { msg(err.message || 'Não foi possível enviar a foto.', false); }
    finally { if (live()) setBusy(false); }
  };
  $('pe-remove').onclick = async () => {
    if (!sameProfile()) { accountChanged(); return; }
    setBusy(true);
    msg('Removendo a foto...', true);
    try {
      await window.trpcMutation('localAuth.removeAvatar', { expectedUserId: p.id });
      if (!live() || !sameProfile()) return;
      showSavedPhoto(null);
      msg('Foto removida.', true);
    } catch (err) { msg(err.message || 'Não foi possível remover a foto.', false); }
    finally { if (live()) setBusy(false); }
  };

  // ── salvar / cancelar ──
  const tryClose = () => { if (busy === 0) closeProfileEdit(); };
  $('pe-cancel').onclick = tryClose;
  overlay.addEventListener('mousedown', e => { if (e.target === overlay) tryClose(); });
  $('pe-save').onclick = async () => {
    const stateChanged = ($('pe-state').value || '') !== (p.state || '');
    // P2-89-R2-04: com a lista de cidades ainda carregando, o seletor está vazio. Se o estado não mudou, a cidade
    // não é enviada (o servidor mantém a atual); se mudou, espera a lista para o jogador escolher a cidade nova.
    if (cityLoading && stateChanged) { msg('Espere carregar as cidades e escolha a sua.', false); return; }
    if (!sameProfile()) { accountChanged(); return; }
    setBusy(true);
    $('pe-save').textContent = 'Salvando...';
    try {
      const payload = {
        name: $('pe-name').value,
        phone: ($('pe-ddd').value + $('pe-phone').value).replace(/\D/g, ''),
        state: $('pe-state').value || null,
        expectedUserId: p.id,
      };
      if (!cityLoading) {
        const city = $('pe-city').style.display === 'none' ? $('pe-city-text').value : $('pe-city').value;
        payload.city = city || null;
      }
      const res = await window.trpcMutation('localAuth.updateProfile', payload);
      if (!live() || !sameProfile()) return;
      try { if (typeof AUTH !== 'undefined' && AUTH.user && res.user && String(AUTH.user.id) === String(res.user.id)) AUTH.user.name = res.user.name; } catch (_) {}
      closeProfileEdit();
      renderProfile();
    } catch (err) {
      if (live()) { $('pe-save').textContent = 'Salvar'; msg(err.message || 'Não foi possível salvar. Tente de novo.', false); }
    } finally { if (live()) setBusy(false); }
  };

  // ── teclado: Esc fecha, Tab fica dentro da janela ──
  overlay.onkeydown = e => {
    if (e.key === 'Escape') { e.preventDefault(); tryClose(); return; }
    if (e.key !== 'Tab') return;
    const items = Array.from(overlay.querySelectorAll('button, input:not([type=file]), select')).filter(el => !el.disabled && el.offsetParent !== null);
    if (!items.length) { e.preventDefault(); return; }
    const first = items[0], last = items[items.length - 1];
    if (e.shiftKey && (document.activeElement === first || !overlay.contains(document.activeElement))) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && (document.activeElement === last || !overlay.contains(document.activeElement))) { e.preventDefault(); first.focus(); }
 };
  $('pe-name').focus();
}

// ══ FUNÇÕES UNIFICADAS (deal/humanPlay/startGame/checkRound/endGame) ══

function startGame(ch){
  // Guard: exige login para jogar
  const _lu = JSON.parse(localStorage.getItem('truco_local_user') || 'null');
  if (!_lu) {
    // Salva o personagem para iniciar após login
    window._pendingGameChar = ch;
    openModal('m-auth');
    laShowScreen('la-login');
    // Exibe mensagem informativa
    const infoEl = document.getElementById('la-login-info');
    if (infoEl) {
      infoEl.textContent = 'Faça login para começar a jogar e registrar suas partidas!';
      infoEl.classList.remove('hidden');
    }
    return;
  }
  window._pendingGameChar = null;
  if (typeof fxVoiceStop === 'function') fxVoiceStop(); // P2-072-03: nada da partida anterior fala na nova
  _gameStart=Date.now();
  stopTimer();
  // P3-062-R3-02: a partida anterior deixa de existir aqui; a trava dela é solta (a gravação, se houver, fica).
  cpuSaveRelease();
  // P3-51-02: os pontos do Envido de uma revelação da partida anterior não ficam na tela da nova.
  clearPtsReveal();
  TT_G={
    char:ch,target:TARGET_1v1, // P2-057-01: meta da partida inteira, fixada aqui; deal() não a reatribui
    score:{ai:0,hu:0},
    phase:'playing',turn:'hu',mano:'hu',handMano:'hu',
    pHand:[],aiHand:[],table:[],rw:[],
    truLvl:1,truChal:null,lastTruChal:null,
    envChain:[],envBet:0,envChal:null,lastEnvChal:null,envRes:false,
    envPts:{ai:0,hu:0},
    florChain:[],flBet:0,florChal:null,
    trucoPendEnv:false,hFlor:{ai:false,hu:false},
    pfirst:{ai:false,hu:false},
    bluffing:false,hist:[],replay:[],isOnline:false,
    // Partida salva (PR #62): a conta que começou a partida e a identidade dela.
    _owner:cpuSaveUser(),_gid:cpuSaveNewId(),
  };
  // Pede a trava da conta para esta partida (sem ela nada é gravado; com ela, a gravação velha da conta dá lugar a esta).
  // Depois de quem chamou terminar (P3-062-R3-01): o torneio marca TT_G.tourney logo após startGame, e partida de
  // torneio ou de chave nem pede a trava nem mexe na gravação avulsa da conta.
  // _claiming já vale aqui (P3-062-R4-01): sair da tela antes de o pedido sair também o cancela.
  {const G=TT_G;G._claiming=true;Promise.resolve().then(()=>cpuSaveClaim(G));}
  document.getElementById('g-ai-lbl').textContent=ch.name;
  document.getElementById('pr-ai-lbl').textContent=ch.name;
  document.getElementById('fz-ai-lbl').textContent=ch.name;
  document.getElementById('opp-av').innerHTML=charAvatarHTML(ch);
  document.getElementById('opp-name').textContent=ch.name;
  document.getElementById('opp-sb').textContent=(ch.loc?ch.loc+' · ':'')+ch.style;
  bubbleSay(ch.catch||'Boa sorte!');
  show('game');SFX.deal();
  // Coach mode
  if(CFG&&CFG.coachMode){
    const ov=document.getElementById('coach-overlay');if(ov)ov.classList.remove('hidden');
    showCoachTip('welcome');
  }
  // Onboarding para novos jogadores
  if(!localStorage.getItem('truco_ob_done')&&TT_P.games===0){
    setTimeout(startOnboarding,2200);
  }
  deal();
}

function deal(){
  if(TT_G.phase==='game_over')return;
  stopTimer();
  const deck=makeDeck();
  const ph=deck.splice(0,3),ah=deck.splice(0,3);
  const pc=calcEnvido(ph),ac=calcEnvido(ah);
  const thisMano=TT_G.mano;
  TT_G.handMano=thisMano;TT_G.mano=TT_G.mano==='hu'?'ai':'hu';
  TT_G._revealWait=0; // a espera da mostra de quem correu vale só para o fim da mesma mão
  Object.assign(TT_G,{
    pHand:ph,aiHand:ah,dealt:{hu:[...ph],ai:[...ah]},envWinner:null,florSung:{hu:false,ai:false},table:[],rw:[],done:[],handNo:(TT_G.handNo||0)+1,_trucoAnswered:true,
    turn:thisMano,phase:'playing',truLvl:1,
    truChal:null,lastTruChal:null,
    envChain:[],envBet:0,envChal:null,lastEnvChal:null,envRes:false,_envResolving:false,_florResolving:false,_handEnding:false,_dealUntil:0,_gen:Symbol('mao'),
    envPts:{ai:ac.pts,hu:pc.pts},
    hFlor:{ai:ac.hasFlor,hu:pc.hasFlor},
    florChain:[],flBet:0,florChal:null,showdown:[],
    trucoPendEnv:false,pfirst:{ai:false,hu:false},
    bluffing:Math.random()<TT_G.char.bluff,
    replay:TT_G.replay||[],
  });
  SFX.deal();cpuShowdownSync();
  // Distribuição devagar, uma carta de cada vez (as cartas nascem escondidas e chegam no ritmo). A vez só
  // começa quando a última chega (protegido: uma mão posterior não herda estes passos).
  const gameEl=document.getElementById('game');
  const dealMs=(gameEl&&gameEl.classList.contains('on')?Number(animateDeal()):0)||0;
  TT_G._dealUntil=dealMs>0?Date.now()+dealMs:0; // enquanto as cartas chegam, a mão não aceita jogada nem canto (stepPending)
  renderAll();updateManoIndicator();
  if(dealMs)guardedTimeout(renderSideBtns,dealMs+30); // fim da distribuição: a barra volta ao normal (B1)
  setPh(thisMano==='hu'?'▶ Sua vez':'⏳ '+aiName()+' pensa...',thisMano==='hu'?'ph-play':'ph-wait');
  if(thisMano==='hu'){if(dealMs)guardedTimeout(startTimer,dealMs);else startTimer();}
  else guardedTimeout(aiTurn,dealMs+aiDelay(900));
  // Partida salva (PR #62): início de mão é um momento estável (a distribuição lenta é só animação).
  cpuSaveSchedule();
  setTimeout(analyzeAndCoach,1800);
}

function humanPlay(idx){
  if(TT_G.phase!=='playing'||TT_G.turn!=='hu'||stepPending()||!TT_G.pHand[idx])return;
  // REGRA: nunca jogar 2 cartas na mesma rodada
  if(TT_G.table.some(t=>t.player==='hu'))return;
  if(!markAction('jogada'))return;
  stopTimer();SFX.card();
  const card=TT_G.pHand.splice(idx,1)[0];
  // Replay: só o que é público (a carta jogada), nunca as cartas que ficam na mão (P2-028-R5-02).
  if(!TT_G.replay)TT_G.replay=[];
  TT_G.replay.push({type:'card_played',data:{player:'hu',card:{...card},hand:TT_G.handNo},ts:Date.now(),score:{...TT_G.score},rw:[...TT_G.rw]});
  TT_G.table.push({card,player:'hu'});TT_G.pfirst.hu=true;
  // Online mode: send move to opponent
  if(TT_G.isOnline){
    if(conn&&conn.open)conn.send({type:'online_move',action:'play',cardId:card.id});
    const aiAlready=TT_G.table.some(t=>t.player==='ai');
    if(!aiAlready)TT_G.turn='ai';
    renderAll();
    if(aiAlready){checkRound();}
    else setPh('⏳ Adversário...','ph-wait');
  }else{
    const aiAlready=TT_G.table.some(t=>t.player==='ai');
    if(!aiAlready)TT_G.turn='ai';
    renderAll();
    if(aiAlready){checkRound();}
    else{setPh('⏳ '+aiName()+' pensa...','ph-wait');guardedTimeout(aiTurn,aiDelay(900));}
  }
  // Coach analysis
  setTimeout(analyzeAndCoach,1200);
}

// Quem leva a vaza: a carta de maior valor (tv); valores iguais empatam. A mesma regra serve a validação da partida salva.
function cpuRoundWinner(aiCard,huCard){return aiCard.tv>huCard.tv?'ai':huCard.tv>aiCard.tv?'hu':'draw';}
function checkRound(){
  const aiC=TT_G.table.find(t=>t.player==='ai'),huC=TT_G.table.find(t=>t.player==='hu');
  if(!aiC||!huC)return;
  // Coach: frase contextual antes de resolver
  if(aiC.card.tv>=11)guardedTimeout(()=>bubbleSay(ctxSlang('manilha')),200);
  else if(aiC.card.tv>huC.card.tv)guardedTimeout(()=>bubbleSay(ctxSlang('round_win')),600);
  else if(huC.card.tv>aiC.card.tv)guardedTimeout(()=>bubbleSay(ctxSlang('round_lose')),600);
  // Track stats
  if(huC&&isMan(huC.card.rank,huC.card.suit))trackStat('manilhaWins');
  trackStat('roundsPlayed');
  guardedTimeout(()=>{
    if(TT_G.phase==='game_over'||TT_G._ended)return;
    if(!markAction('vaza'))return;
    const winner=cpuRoundWinner(aiC.card,huC.card);
    TT_G.rw.push(winner);
    TT_G.done=(TT_G.done||[]).concat([{ai:aiC.card,hu:huC.card,w:winner}]);
    const roundMessage=winner==='draw'?'Empate na rodada.':(winner==='hu'?'Você ganhou a rodada!':aiNameHtml()+' ganhou a rodada.');
    addHist(roundMessage);
    setPh(winner==='draw'?'⚖ Empate na vaza':(winner==='hu'?'🏆 Você ganhou a vaza!':'🏆 '+aiName()+' ganhou a vaza.'),winner==='hu'?'ph-play':'ph-wait');
    if(winner==='hu')SFX.win();else if(winner==='ai')SFX.lose();
    if(winner==='draw')showCoachTip('round_draw');
    renderPips();
    // Record round end for replay
    if(!TT_G.replay)TT_G.replay=[];
    TT_G.replay.push({type:'round_end',data:{winner,rw:[...TT_G.rw],hand:TT_G.handNo},ts:Date.now(),score:{...TT_G.score},rw:[...TT_G.rw]});
    const hw=handWinner();
    if(hw){
      const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;
      // Record hand end
      TT_G.replay.push({type:'hand_end',data:{winner:hw,pts,hand:TT_G.handNo},ts:Date.now(),score:{...TT_G.score},rw:[...TT_G.rw]});
      addHist((hw==='hu'?'Você':aiNameHtml())+' ganhou a mão! +'+pts+'pt');
      toast(hw==='hu'?'Mão sua! +'+pts+' 🏆':aiName()+' ganhou +'+pts,hw==='hu'?'win':'lose');
      if(hw==='hu')SFX.win();else SFX.lose();
      renderScores();cpuShowdownReveal();
      if(TT_G.score[hw]>=TT_G.target){endGame(hw);return;}
      // A mão está decidida: até a próxima distribuição ninguém canta, joga ou corre nesta mão.
      TT_G._handEnding=true;
      guardedTimeout(TT_G.isOnline?dealOnline:deal,1900);
    }else{
      // Segurança: após 3 rodadas handWinner sempre retorna um vencedor.
      // Se por algum motivo retornou null com 3 rodadas, forçar nova mão.
      if(TT_G.rw.length>=3){TT_G._handEnding=true;guardedTimeout(TT_G.isOnline?dealOnline:deal,1200);return;}
      const nt=winner==='draw'?TT_G.handMano:winner;
      TT_G.table=[];TT_G.turn=nt;
      renderAll();
      setPh(nt==='hu'?'\u25b6 Sua vez':'\u23f3 '+aiName()+' pensa...',nt==='hu'?'ph-play':'ph-wait');
      if(nt==='hu')startTimer();else guardedTimeout(aiTurn,aiDelay(900));
    }
  },1850);
}

function endGame(winner){
  // O fim da partida acontece uma vez só (XP, moedas, vitórias, histórico e torneio). A fase
  // sozinha não basta: um caminho que mude a fase depois do fim (a Flor mudava para flor_neg)
  // reabria o encerramento e gravava uma segunda partida.
  if(TT_G.phase==='game_over'||TT_G._ended)return;
  // P2-062-R3-02: com a conta trocada no meio, markAction para a partida sem resultado (nada vai para a outra conta).
  if(!markAction('fim'))return;TT_G._ended=true;
  TT_G.phase='game_over';stopTimer();
  // Regra da casa de 06/12: no fim da partida também se mostram as cartas dos pontos (envido ou flor da mão).
  try{ cpuShowdownReveal(); }catch(e){ console.error('cartas no fim da mão',e); }
  try{ initAdvStats(); }catch(e){ console.error('endGame initAdvStats error',e); }
  // --- Base: XP, coins, profile ---
  const hw=winner==='hu';
  let xpG=hw?120+(TT_P.hasPass?60:0):30, coinsG=hw?50+(TT_P.hasPass?50:0):10;
  let myElo=1000, newElo=1000;
  TT_P.games++;
  if(hw){TT_P.wins++;TT_P.streak++;TT_P.bestStreak=Math.max(TT_P.bestStreak||0,TT_P.streak);}
  else{TT_P.losses++;TT_P.streak=0;}
  TT_P.xp+=xpG;TT_P.coins+=coinsG;TT_P.lv=lvlOf(TT_P.xp);
  // Unlock characters
  CHARS.forEach(ch=>{
    if(TT_P.wins>=ch.need&&!TT_P.unlocked.includes(ch.id)){
      TT_P.unlocked.push(ch.id);
      setTimeout(()=>{toast('🔓 '+ch.name+' desbloqueado!','unlock',4000);SFX.unlock&&SFX.unlock();},1200);
    }
  });
  // Per-char stats
  addCharStat(TT_G.char.id,hw);
  // --- Tournament hook (AI) ---
  const tourney = claimTourneyRound();
  if (tourney) {
    const won = winner === 'hu';
    const scoreStr = TT_G.score.hu + '×' + TT_G.score.ai;
    tourney.results[tourney.round] = won ? 'win' : 'lose';
    tourney.scores[tourney.round] = scoreStr;
    if (won) tourney.wins = (tourney.wins || 0) + 1;
    else tourney.losses = (tourney.losses || 0) + 1;
    const roundIdx = tourney.round;
    tourney.round++;
    const isOver = tourney.round >= tourney.opponents.length;
    // Torneio acabou: sai do estado "ativo" mas guarda o resultado para a tela final.
    if (isOver) { tourney.active = false; tourney.finished = true; }
    const payload = {
      result: won ? 'win' : 'lose',
      score: scoreStr,
      scorePlayer: TT_G.score.hu,
      scoreOpponent: TT_G.score.ai,
      opponentName: TT_G.char.name,
      opponentAvatar: TT_G.char.av,
      durationSeconds: _gameStart ? Math.round((Date.now() - _gameStart) / 1000) : undefined,
      roundIndex: roundIdx,
      matchIndex: 0,
    };
    // Resultados entram numa lista de pendentes e são enviados em ordem, depois que a
    // criação do torneio no servidor responde, sempre para o ID da instância que os originou.
    (tourney.pending = tourney.pending || []).push(payload);
    TOURNEY_UNSYNCED.add(tourney);
    enqueueTourneyFlush(tourney);
  }
  // --- Bracket hook ---
  if (BRACKET.currentMatch) {
    const { roundIdx, matchIdx, p1, p2 } = BRACKET.currentMatch;
    const match = BRACKET.rounds[roundIdx].matches[matchIdx];
    const isHuWin = winner === 'hu';
    const humanPlayer = p1.id === 0 ? p1 : p2;
    const aiPlayer = p1.id === 0 ? p2 : p1;
    const winnerPlayer = isHuWin ? humanPlayer : aiPlayer;
    match.winner = winnerPlayer;
    match.score = TT_G.score.hu + '×' + TT_G.score.ai;
    BRACKET.currentMatch = null;
    if (TT_P.advStats) TT_P.advStats.tourneyWins = (TT_P.advStats.tourneyWins || 0) + (isHuWin ? 1 : 0);
    // Persist bracket match result
    // A gravação, a resposta e a volta para a chave pertencem a esta chave e a esta conta.
    const bracketRef = BRACKET;
    const bracketOwner = BRACKET.ownerId;
    const bracketDbId = BRACKET.dbId;
    const sameBracket = () => {
      let lu = null;
      try { lu = JSON.parse(localStorage.getItem('truco_local_user') || 'null'); } catch (e) {}
      return BRACKET === bracketRef && BRACKET.dbId === bracketDbId && !!lu && (lu.id ?? null) === bracketOwner;
    };
    if (BRACKET.dbId) {
      const dur = _gameStart ? Math.round((Date.now() - _gameStart) / 1000) : undefined;
      // Resultado guardado na fila do aparelho e enviado em ordem, com reenvio; o prêmio é
      // entregue uma única vez (decisão do Will, 07/12; ver flushBracketQueue). A tela da
      // chave recebe o estado do servidor quando o último resultado pendente é confirmado.
      enqueueBracketResult(bracketOwner, bracketDbId, {
        tournamentId: BRACKET.dbId,
        result: isHuWin ? 'win' : 'lose',
        score: match.score,
        scorePlayer: TT_G.score.hu,
        scoreOpponent: TT_G.score.ai,
        opponentName: aiPlayer.name,
        opponentAvatar: aiPlayer.avatar || '🌄',
        durationSeconds: dur,
        roundIndex: roundIdx,
        matchIndex: matchIdx,
        winnerPlayer: { id: winnerPlayer.id, name: winnerPlayer.name, avatar: winnerPlayer.avatar || winnerPlayer.av || '🌄', seed: winnerPlayer.seed || 0 },
      }).then(() => flushBracketQueue());
    }
    setTimeout(() => {
      if (!sameBracket()) return;
      closeModal('m-go'); show('tournament-scr'); switchTourneyTab('bracket'); renderBracketInner();
    }, 4000);
  }
  // --- Stats + ELO ---
  try{
    TT_P.advStats.handsPlayed=(TT_P.advStats.handsPlayed||0)+1;
    if(winner==='hu'&&TT_G.score.ai>=8&&TT_G.score.hu===0)TT_P.advStats.comebacks=(TT_P.advStats.comebacks||0)+1;
    myElo=getMyElo();
    const oppElo=800+(TT_G.char.diff||1)*200;
    newElo=calcElo(myElo,oppElo,winner==='hu');
    setMyElo(newElo);updateLeaderboard(newElo);
    // --- Match history ---
    const duration=_gameStart?Math.round((Date.now()-_gameStart)/1000)+'s':'--';
    saveMatchHistory({
      ts:Date.now(),charName:TT_G.char.name,charAv:TT_G.char.av,
      score:TT_G.score.hu+'×'+TT_G.score.ai,result:winner==='hu'?'win':'lose',duration,
      replay:TT_G.replay?{events:TT_G.replay.slice(-100),char:TT_G.char,finalScore:{...TT_G.score},hist:[...(TT_G.hist||[])].slice(0,20)}:null
    });
  }catch(e){ console.error('endGame stats error',e); }
  cpuSaveDrop();cpuSaveRelease();
  saveP();
  // Sounds
  try{ if(winner==='hu')SFX.win();else SFX.lose(); }catch(e){}
  // Game over modal — personalizado por resultado
  const modal=document.getElementById('m-go');
  if(!modal){ console.error('endGame: modal m-go not found!'); return; }
  const confetti=document.getElementById('go-confetti');
  const banner=document.getElementById('go-banner');
  const ico=document.getElementById('go-ico');
  const ttl=document.getElementById('go-ttl');
  const sub=document.getElementById('go-sub');
  const score=document.getElementById('go-score');
  
  // Limpar classes anteriores
  modal.classList.remove('win-bg','lose-bg');
  banner.classList.remove('win','lose');
  confetti.innerHTML='';
  
  if(hw){
    // VITÓRIA: fundo gradiente verde/azul, confete animado, mensagem comemorativa
    modal.classList.add('win-bg');
    banner.classList.add('win');
    banner.textContent='🎆 VITÓRIA!';
    ico.textContent='🏆';
    ttl.textContent='Barbaridade, tchê!';
    sub.textContent=`Você dominou ${TT_G.char.name} e levou a partida!`;
    // Gerar confete
    const colors=['#b8860b','#d4a018','#1a6a1a','#2a9a2a','#1a3878','#2448a8'];
    for(let i=0;i<50;i++){
      const piece=document.createElement('div');
      piece.className='go-confetti-piece';
      piece.style.left=Math.random()*100+'%';
      piece.style.background=colors[Math.floor(Math.random()*colors.length)];
      piece.style.animationDuration=(Math.random()*2+3)+'s';
      piece.style.animationDelay=Math.random()*2+'s';
      confetti.appendChild(piece);
    }
  }else{
    // DERROTA: fundo vermelho escuro, sem confete, mensagem de derrota
    modal.classList.add('lose-bg');
    banner.classList.add('lose');
    banner.textContent='❌ Derrota';
    ico.textContent='🐴';
    ttl.textContent='Que pena, tchê...';
    sub.textContent=`${TT_G.char.name} levou a melhor desta vez. Quer revanche?`;
  }
  
  score.textContent=TT_G.score.hu+' × '+TT_G.score.ai;
  // Regra da casa de 06/12: as cartas mostradas da última mão vão dentro da tela de fim, por cima de tudo.
  try{ cpuShowdownGameOver(); }catch(e){ console.error('cartas na tela de fim',e); }
  // Save match to server DB
  try{
    const dur=_gameStart?Math.round((Date.now()-_gameStart)/1000):undefined;
    if(typeof saveMatchToServer==='function')saveMatchToServer(hw?'win':'lose',TT_G.score.hu+'×'+TT_G.score.ai,TT_G.char.name,TT_G.char.av,dur,TT_G.score.hu,TT_G.score.ai);
  }catch(e){console.warn('saveMatchToServer error',e);}
  document.getElementById('go-rws').innerHTML=
    '<div class="go-rw"><div class="go-rv">+'+xpG+'</div><div class="go-rl">XP</div></div>'+
    '<div class="go-rw"><div class="go-rv">🪙+'+coinsG+'</div><div class="go-rl">Moedas</div></div>'+
    '<div class="go-rw"><div class="go-rv">'+TT_P.streak+'v</div><div class="go-rl">Sequência</div></div>'+
    '<div class="go-rw"><div class="go-rv">'+newElo+'</div><div class="go-rl">ELO '+(newElo-myElo>=0?'+':'')+(newElo-myElo)+'</div></div>';
  // Se a mão final terminou com uma mostra de cartas (correr), a tela de fim espera por ela.
  setTimeout(()=>modal.classList.remove('hidden'),500+(Number(TT_G._revealWait)||0));TT_G._revealWait=0;
  // Achievements check
  setTimeout(()=>checkAchievements(),800);
  // Supabase sync
  setTimeout(()=>sbSavePlayer(),1200);
}
// ══════════════════════════════════════════════════════════════
//  GAME STATE
// ══════════════════════════════════════════════════════════════
let TT_G={};
// Nome do personagem da partida contra a máquina, para as mensagens da mesa.
function aiName(){return (TT_G&&TT_G.char&&TT_G.char.name)||'Adversário';}
// Mesmo nome, escapado para uso dentro de innerHTML.
function aiNameHtml(){return String(aiName()).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
let _tt=null;

/* ──── REGRAS DA CASA (envido e flor) ────
  Aceito: envido 2 · envido-envido 4 · real envido direto 3 · real envido depois de envido 5 (valor final)
          · falta envido vale o que falta ao placar mais alto para a meta. Flor 3 · contra flor 6 · contra flor e o resto ganha a partida.
  Não quero: quem recusa perde o que já estava aceito antes do último aumento (1 se não havia nada).
  Ordem: envido → envido-envido → real envido → falta envido; flor → contra flor → contra flor e o resto.
*/
// Valor aceito de uma cadeia. Falta Envido: o que falta ao placar mais alto para a meta (cpuFaltaEnvidoValue),
// não "ganha a partida". Mesmas regras do jogo online.
function cpuEnvidoBet(chain){
  if(chain.includes('falta_envido'))return cpuFaltaEnvidoValue();
  const envidos=chain.filter(a=>a==='envido'||a==='envido2'||a==='envido_envido').length;
  if(chain.includes('real_envido'))return envidos>0?5:3;
  return envidos*2;
}
// Cantos de envido que ainda podem vir (mesma ordem do jogo online).
function cpuNextEnvido(chain){
  const last=chain[chain.length-1];
  if(!last)return['envido','real_envido','falta_envido'];
  if(last==='envido')return['envido2','real_envido','falta_envido'];
  if(last==='envido2')return['real_envido','falta_envido'];
  if(last==='real_envido')return['falta_envido'];
  return[];
}
// Flor 3, contra flor 6, contra flor e o resto -1 (ganha a partida). Vale o último canto.
function cpuFlorBet(chain){
  const last=chain[chain.length-1];
  return last==='contra_flor_resto'?-1:last==='contra_flor'?6:last==='flor'?3:0;
}
// Cantos de flor que ainda podem vir: flor, contra flor, contra flor e o resto, e nada depois.
// Regra da casa de 06/12 (flor do jogo real): à flor responde-se com Contra-Flor ou com a Contra-Flor e o
// Resto direto; à Contra-Flor, com a Contra-Flor e o Resto. Mesma ordem de nextFlorActions (motor online).
function cpuNextFlor(chain){
  if(!chain.length)return['flor'];
  if(chain.length===1&&chain[0]==='flor')return['contra_flor','contra_flor_resto'];
  if(chain.length===2&&chain[1]==='contra_flor')return['contra_flor_resto'];
  return[];
}
// O valor em jogo como texto. Só a Contra-Flor e o Resto (-1) vale a partida; a Falta Envido chega aqui em pontos.
// Falta envido: o que falta para o placar mais alto chegar à meta (8 a 7 até 15 = 7; 10 a 5 = 5).
function cpuFaltaEnvidoValue(){return Math.max(1,TT_G.target-Math.max(TT_G.score.hu,TT_G.score.ai));}
function cpuBetText(bet){return bet<0?'Vale a partida':bet+'pts';}
const CPU_CANTO={envido:'Envido',envido2:'Envido-Envido',real_envido:'Real Envido',falta_envido:'Falta Envido',flor:'Flor',contra_flor:'Contra-Flor',contra_flor_resto:'Contra-Flor e o Resto'};
// Não quero: quem recusa perde o que já estava aceito antes do último aumento.
function envRefusePts(){
  const chain=TT_G.envChain;
  if(!chain||!chain.length)return 1;
  return Math.max(1,cpuEnvidoBet(chain.slice(0,-1)));
}
// Regra da casa de 06/12: quem recusa perde o que valia antes do último aumento (a flor 3, a Contra-Flor 6),
// como getFlorRefusalPoints do motor online. O Resto direto depois da flor recusado vale 3. A flor sozinha não
// se recusa (resolveFlor ignora o Não quero com a cadeia só ['flor']).
function florRefusePts(){
  const chain=TT_G.florChain||[];
  if(chain.length<=1)return 3;
  return cpuFlorBet(chain.slice(0,-1));
}

// ──── Regra da casa de 06/12: cartas no fim da mão ────
// Durante a mão as cartas da máquina não aparecem. A única exceção são os números: no Envido aceito (Quero), o
// painel mostra os pontos dos dois (pedido de 13/12), sem carta nenhuma; no Não quero, nenhum ponto. Quando a mão acaba com vencedor, e no
// fim da partida, mostram as cartas que provam os pontos: do envido aceito, só quem ganhou (as que dão os pontos);
// da flor aceita, ou que valeu direto, todos os que têm flor (as 3). Envido ou flor recusados: ninguém mostra.
// Mesma regra do motor online (ShowdownEntry e envidoProofCards em shared/gameEngine.ts).
// A mão inteira de um lado: as cartas que ainda tem, a da mesa e as das vazas já jogadas.
function cpuFullHand(p){
  const hand=p==='ai'?TT_G.aiHand:TT_G.pHand;
  return[...(hand||[]),...(TT_G.table||[]).filter(t=>t.player===p).map(t=>t.card),...(TT_G.done||[]).map(v=>v[p])].filter(Boolean);
}
// As cartas que provam os pontos: as 3 da flor, as 2 do mesmo naipe que somam mais, ou a de maior valor de envido.
function cpuProofCards(hand){
  const bySuit={};
  hand.forEach(c=>{(bySuit[c.suit]=bySuit[c.suit]||[]).push(c);});
  const groups=Object.values(bySuit);
  const flor=groups.find(cards=>cards.length===3);
  if(flor)return[...flor];
  let best=[],bestValue=-1;
  groups.forEach(cards=>{
    if(cards.length===2&&cards[0].ev+cards[1].ev>bestValue){best=[...cards];bestValue=cards[0].ev+cards[1].ev;}
  });
  if(best.length)return best;
  const top=[...hand].sort((a,b)=>b.ev-a.ev)[0];
  return top?[top]:[];
}
// Guardado na resolução do envido ou da flor (antes da 1ª carta de quem mostra); só aparece no fim da mão.
function cpuShowdownEntry(who,kind){
  return{who,kind,points:TT_G.envPts[who],cards:cpuProofCards(cpuFullHand(who))};
}
function cpuCardName(c){return`${c.rank===1?'Ás':c.rank} de ${c.suit}`;}
// Mostra as cartas guardadas, sem travar o jogo: uma linha no histórico por lado e um quadro na mesa, que fica
// até a mão seguinte acabar (ou outra mão mostrar cartas). Chamada só onde a mão acaba e no fim da partida.
function cpuShowdownReveal(){
  const list=TT_G.showdown||[];
  const fresh=list.filter(e=>!e.shown);
  if(!fresh.length)return;
  fresh.forEach(e=>{
    e.shown=true;
    addHist(`${e.who==='hu'?'Você':aiNameHtml()} mostrou ${e.kind==='flor'?'a flor':'o envido'} (${e.points}): ${e.cards.map(cpuCardName).join(', ')}`);
    // O replay guarda só estas cartas (as que a regra manda mostrar), e só agora, no fim da mão (P2-028-R5-02).
    if(Array.isArray(TT_G.replay))TT_G.replay.push({type:'showdown',data:{who:e.who,kind:e.kind,points:e.points,cards:e.cards.map(c=>({...c})),hand:TT_G.handNo},ts:Date.now(),score:{...TT_G.score},rw:[...(TT_G.rw||[])]});
  });
  const call=document.getElementById('g2-call');
  if(!call||!call.parentNode||typeof document.createElement!=='function')return;
  let box=document.getElementById('g2-show');
  if(!box){
    box=document.createElement('div');box.id='g2-show';box.className='g2-show';
    box.setAttribute('role','status');box.setAttribute('aria-live','polite');
    call.parentNode.insertBefore(box,call.nextSibling);
  }
  box.innerHTML='';box.dataset.hand=String(TT_G.handNo||0);
  const ttl=document.createElement('div');ttl.className='g2-show-ttl';ttl.textContent=`Cartas mostradas · mão ${TT_G.handNo||1}`;
  box.appendChild(ttl);
  list.forEach(e=>{
    const row=document.createElement('div');row.className='g2-show-row';
    const lb=document.createElement('span');lb.className='g2-show-lbl';
    lb.textContent=`${e.who==='hu'?'Tu':aiName()} · ${e.kind==='flor'?'Flor':'Envido'} ${e.points}`;
    row.appendChild(lb);
    e.cards.forEach(c=>{const d=document.createElement('div');d.className='tc';renderReadableCard(d,c,true);row.appendChild(d);});
    box.appendChild(row);
  });
  box.classList.remove('hidden');
}
// Na distribuição: o quadro da mão anterior continua; um mais antigo (ou de outra partida) sai da mesa.
function cpuShowdownSync(){
  const box=document.getElementById('g2-show');
  if(box&&box.dataset&&box.dataset.hand!==String((TT_G.handNo||1)-1))box.classList.add('hidden');
}
// No fim da partida a tela de fim (m-go) cobre a mesa e o quadro acima: as cartas mostradas da última mão (a falta
// envido ou a contra-flor e o resto que fecharam a partida, por exemplo) entram dentro da própria tela de fim,
// logo abaixo do placar, para nada cobri-las (P2-028-R5-03). Só as de TT_G.showdown (zerado a cada distribuição).
function cpuShowdownGameOver(){
  const old=document.getElementById('go-show');
  if(old&&old.parentNode)old.parentNode.removeChild(old);
  const list=(TT_G.showdown||[]).filter(e=>e&&Array.isArray(e.cards)&&e.cards.length);
  const score=document.getElementById('go-score');
  const wrap=score&&score.parentNode;
  if(!list.length||!wrap||!wrap.parentNode||typeof document.createElement!=='function')return;
  const box=document.createElement('div');box.id='go-show';box.className='go-show';
  const ttl=document.createElement('div');ttl.className='go-show-ttl';ttl.textContent='Cartas mostradas';
  box.appendChild(ttl);
  list.forEach(e=>{
    const row=document.createElement('div');row.className='go-show-row';row.dataset.showdown=e.who;
    const lb=document.createElement('span');lb.className='go-show-lbl';
    lb.textContent=`${e.who==='hu'?'Tu':aiName()} · ${e.kind==='flor'?'Flor':'Envido'} ${e.points}`;
    row.appendChild(lb);
    const cards=document.createElement('div');cards.className='go-show-cards';
    e.cards.forEach(c=>{const d=document.createElement('div');d.className='tc';renderReadableCard(d,c,true);cards.appendChild(d);});
    row.appendChild(cards);box.appendChild(row);
  });
  wrap.parentNode.insertBefore(box,wrap.nextSibling);
}

// ──── Privacidade no jogo contra o computador (P2-028-R5-02) ────
// Limitação de nascença: contra o computador o jogo inteiro roda no navegador, então a mão da máquina, os pontos
// e a flor dela estão na memória da página (e na gravação da partida inacabada, truco_save:<conta>, que precisa deles para
// retomar). A garantia aqui é que o jogo nunca MOSTRA nada disso antes de a regra permitir: na mesa a máquina só
// tem as costas das cartas; o replay e o histórico (truco_hist) guardam só o público (cartas jogadas, placar,
// cantos) e as cartas mostradas no fim de cada mão; o replay só abre com a partida terminada. Não é segredo contra
// quem abre as ferramentas do navegador. No jogo online é diferente: o servidor nunca manda o que é privado.
// A IA decide só com o que é dela (a mão, os pontos e a flor dela; o que você já jogou ou cantou).
// O que o replay pode guardar: carta jogada (de quem, qual, de que mão), fim de vaza e de mão, e as cartas mostradas
// no fim da mão. Qualquer outra coisa com cartas (as mãos inteiras de replays antigos) sai.
function cpuReplayPublic(events){
  const prim=v=>v==null||typeof v!=='object'?v:undefined;
  return(Array.isArray(events)?events:[]).filter(ev=>ev&&typeof ev==='object').map(ev=>{
    const d=ev.data&&typeof ev.data==='object'?ev.data:{};
    const card=c=>c&&typeof c==='object'?{id:c.id,rank:c.rank,suit:c.suit}:null;
    let data;
    if(ev.type==='card_played')data={player:d.player,card:card(d.card),hand:d.hand};
    else if(ev.type==='showdown')data={who:d.who,kind:d.kind,points:d.points,cards:(Array.isArray(d.cards)?d.cards:[]).map(card).filter(Boolean),hand:d.hand};
    else data={winner:prim(d.winner),pts:prim(d.pts),hand:prim(d.hand),player:prim(d.player),action:prim(d.action),bet:prim(d.bet),rw:Array.isArray(d.rw)?d.rw.filter(x=>typeof x==='string'):undefined};
    return{type:ev.type,data,ts:ev.ts,score:ev.score&&typeof ev.score==='object'?{...ev.score}:ev.score,rw:Array.isArray(ev.rw)?[...ev.rw]:[]};
  });
}
// A mesa de um momento do replay: as cartas já jogadas na mão daquele evento e, depois do fim dela, as mostradas.
function cpuReplayTable(events,idx){
  const list=Array.isArray(events)?events:[];
  const out={ai:[],hu:[]};
  const ev=list[idx];
  if(!ev)return out;
  const handOf=e=>e&&e.data?e.data.hand:undefined;
  const h=handOf(ev);
  let start=0;
  for(let i=idx-1;i>=0;i--){
    const e=list[i];
    // Sem o número da mão (replay antigo), a mão anterior acaba no último "Mão encerrada".
    if(h===undefined?e.type==='hand_end':handOf(e)!==undefined&&handOf(e)!==h){start=i+1;break;}
  }
  const add=(p,c)=>{if((p==='ai'||p==='hu')&&c&&!out[p].some(k=>k.rank===c.rank&&k.suit===c.suit))out[p].push(c);};
  list.slice(start,idx+1).forEach(e=>{
    const d=e.data||{};
    if(e.type==='card_played')add(d.player,d.card);
    else if(e.type==='showdown'&&Array.isArray(d.cards))d.cards.forEach(c=>add(d.who,c));
  });
  return out;
}

// ══════════════════════════════════════════════════════════════
//  UI HELPERS
// ══════════════════════════════════════════════════════════════
function show(id){
  document.querySelectorAll('.scr').forEach(s=>{s.classList.remove('on');s.style.removeProperty('display');});
  var _showEl=document.getElementById(id);
  if(!_showEl){console.warn('show(): screen not found:',id);return;}
  _showEl.style.removeProperty('display');
  _showEl.classList.add('on');
  if(id==='online-lobby'||id==='online-game'||id==='game')typeof warmDeck==='function'&&warmDeck();
  if(id!=='game'){const t=document.getElementById('first-tip');if(t)t.classList.add('hidden');}
  // P3-062-R3-02: sair da tela do jogo com a partida avulsa em andamento é abandoná-la nesta aba (não há volta a ela
  // daqui): a trava da conta é solta e a gravação fica para retomar em outra aba ou ao recarregar.
  if(id!=='game')cpuSaveLeft();
  // Saiu da mesa (partida avulsa ou online): o verso da Flor que ainda tocava para junto.
  if(id!=='game'&&id!=='online-game'&&typeof fxFlorAudioStop==='function')fxFlorAudioStop();
  // P2-072-03: a fala gravada de um canto (e a narração que esperava por ela) também para junto.
  if(id!=='game'&&id!=='online-game'&&typeof fxVoiceStop==='function')fxVoiceStop();
  // P3-096-R2-02: sair da chave do torneio por qualquer caminho encerra as consultas e os avisos dela.
  if(id!=='tournament-bracket'&&typeof leaveTournamentBracket==='function')leaveTournamentBracket();
  if(id==='home')renderHome();
  if(id==='profile-scr')renderProfile();
  if(id==='online-lobby'){const _onm=document.getElementById('online-nm');if(_onm)_onm.value=TT_P.name;}
  SFX.click();
}

function openAISelection(){
  // Guard: exige login para jogar
  const _lu = JSON.parse(localStorage.getItem('truco_local_user') || 'null');
  if (!_lu) {
    window._pendingGameChar = 'ai-section';
    openModal('m-auth');
    laShowScreen('la-login');
    const infoEl = document.getElementById('la-login-info');
    if (infoEl) { infoEl.textContent = 'Faça login para começar a jogar e registrar suas partidas!'; infoEl.classList.remove('hidden'); }
    return;
  }
  show('ai-selection');
  renderChars();
  document.getElementById('char-row').scrollTop = 0;
  document.getElementById('ai-selection-title').focus();
}

function toast(msg,type='info',dur=3200){
  const t=document.getElementById('toast');
  t.textContent=msg;t.className='toast '+type;
  if(_tt)clearTimeout(_tt);_tt=setTimeout(()=>t.classList.add('hidden'),dur);
}

// ── Notificação de Desafio Online ──
function playTrucoChallengeSound() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    // Sequência de notas: "Tru-co!" (3 beeps rápidos)
    const notes = [440, 554, 659]; // Lá, Dó#, Mi
    notes.forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(freq, ctx.currentTime + i * 0.12);
      gain.gain.setValueAtTime(0.35, ctx.currentTime + i * 0.12);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + i * 0.12 + 0.18);
      osc.start(ctx.currentTime + i * 0.12);
      osc.stop(ctx.currentTime + i * 0.12 + 0.2);
    });
    // Nota final mais longa
    const osc2 = ctx.createOscillator();
    const gain2 = ctx.createGain();
    osc2.connect(gain2); gain2.connect(ctx.destination);
    osc2.type = 'triangle';
    osc2.frequency.setValueAtTime(880, ctx.currentTime + 0.42);
    gain2.gain.setValueAtTime(0.4, ctx.currentTime + 0.42);
    gain2.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.85);
    osc2.start(ctx.currentTime + 0.42);
    osc2.stop(ctx.currentTime + 0.9);
  } catch(e) { /* som não suportado */ }
}
function showChallengeNotification(msg) {
  // Criar banner animado
  const existing = document.getElementById('challenge-notif');
  if (existing) existing.remove();
  const notif = document.createElement('div');
  notif.id = 'challenge-notif';
  notif.innerHTML = `<span style="font-size:1.3rem">&#x1F91C;</span> <span style="font-weight:700">${escapeRoomText(msg)}</span>`;
  notif.style.cssText = [
    'position:fixed', 'top:60px', 'left:50%', 'transform:translateX(-50%) translateY(-20px)',
    'background:linear-gradient(135deg,#7c3f00,#b8860b)', 'color:#ffe082',
    'padding:.6rem 1.4rem', 'border-radius:2rem', 'font-size:.8rem',
    'box-shadow:0 4px 20px rgba(0,0,0,.5)', 'z-index:9999',
    'transition:transform .35s cubic-bezier(.34,1.56,.64,1), opacity .35s',
    'opacity:0', 'pointer-events:none', 'text-align:center', 'white-space:nowrap'
  ].join(';');
  document.body.appendChild(notif);
  requestAnimationFrame(() => {
    notif.style.opacity = '1';
    notif.style.transform = 'translateX(-50%) translateY(0)';
  });
  setTimeout(() => {
    notif.style.opacity = '0';
    notif.style.transform = 'translateX(-50%) translateY(-20px)';
    setTimeout(() => notif.remove(), 400);
  }, 3500);
}
function addHist(msg){
  if(!TT_G.hist)TT_G.hist=[];TT_G.hist.unshift(msg);
  const el=document.getElementById('hist');
  el.innerHTML=TT_G.hist.slice(0,20).map(h=>`<div class="hi"><div class="hd"></div>${h}</div>`).join('');
}

function toggleHist(){
  const w=document.getElementById('hist-wrap');
  const expanded=w.classList.toggle('expanded');
  document.getElementById('hist-toggle').textContent=expanded?'▼':'▲';
}

function setPh(txt,cls){const el=document.getElementById('g-ph');el.textContent=txt;el.className='g-ph '+cls;}

function openModal(id){
  var el=document.getElementById(id);
  if(!el){console.warn('openModal: element not found:',id);return;}
  el.classList.remove('hidden');
  if(SFX&&SFX.click)SFX.click();
}
function closeModal(id){
  var el=document.getElementById(id);
  if(el)el.classList.add('hidden');
}

function updateManoIndicator(){
  const hu=TT_G.handMano==='hu';
  // Badge adversário (com glow quando é a mão)
  const mAi=document.getElementById('mano-ai');
  if(mAi){
    mAi.classList.toggle('hidden',hu);
    mAi.classList.toggle('glow',!hu);
  }
  // Crown header humano (com pulso quando é a mão)
  const mHu=document.getElementById('mano-hu-hdr');
  if(mHu){
    mHu.classList.toggle('hidden',!hu);
    mHu.classList.toggle('pulse',hu);
  }
  // Pill área do jogador
  const lbl=document.getElementById('mano-hu-label');
  if(lbl){lbl.style.display=hu?'inline-block':'none';lbl.textContent='👑 Você é a mão';}
  // Avatar mini no header
  const av=document.getElementById('opp-av-hdr');
  if(av&&TT_G.char)av.innerHTML=charAvatarHTML(TT_G.char);
}

// ══════════════════════════════════════════════════════════════
//  HOME
// ══════════════════════════════════════════════════════════════
function renderHome(){
  TT_P.lv=lvlOf(TT_P.xp);
  document.getElementById('pb-name').textContent=TT_P.name;
  document.getElementById('pb-lv').textContent=TT_P.lv;
  document.getElementById('pb-wins').textContent=TT_P.wins+'v';
  document.getElementById('pb-coins').textContent='🪙'+TT_P.coins;
  const xc=TT_P.xp-xpFor(TT_P.lv), xn=xpFor(TT_P.lv+1)-xpFor(TT_P.lv);
  document.getElementById('pb-xp').style.width=Math.min(100,xc/xn*100)+'%';
  refreshHomeActiveRooms();
  refreshNotificationBadge();
  if (typeof refreshHomeMural === 'function') refreshHomeMural();
  if (typeof refreshHomeBirthdays === 'function') refreshHomeBirthdays();
}

const STYLE_TAGS={agressivo:'tag-agr',blefador:'tag-blf',conservador:'tag-con',malandro:'tag-mal',gauchesco:'tag-gau',online:'tag-gau'};

function renderChars(){
  const row=document.getElementById('char-row');row.innerHTML='';
  CHARS.forEach(ch=>{
    const ok=TT_P.unlocked.includes(ch.id);
    const stat=TT_P.charStats[ch.id]||{wins:0,losses:0};
    const dots=[1,2,3].map(i=>`<div class="dp${i<=ch.diff?' on':''}"></div>`).join('');
    const btn=document.createElement('button');
    btn.type='button';
    btn.disabled=!ok;
    btn.className='cc'+(ok?'':' lk');
    btn.innerHTML=`${!ok?`<span class="cc-lock">🔒${ch.need}v</span>`:''}
      <span class="cc-av">${charAvatarHTML(ch)}</span>
      <div class="cc-name">${ch.name}</div>
      <div class="cc-loc">${ch.loc}</div>
      <div class="cc-diff">${dots}</div>
      <span class="cc-tag ${STYLE_TAGS[ch.style]||''}">${ch.style}</span>
      ${ok&&(stat.wins+stat.losses)>0?`<span class="cc-stats">${stat.wins}v/${stat.losses}d</span>`:''}`;
    if(ok)btn.onclick=()=>{SFX.click();startGame(ch);};
    row.appendChild(btn);
  });
}

function saveName(){const v=document.getElementById('ni').value.trim();if(v){TT_P.name=v;saveP();renderProfile();renderHome();}}

// ══ Vinculação de Conta Google ══
async function loadGoogleLinkStatus() {
  const statusEl = document.getElementById('google-link-status');
  const actionsEl = document.getElementById('google-link-actions');
  if (!statusEl || !actionsEl) return;

  // Só mostra para usuários logados
  const user = window.localUser || (typeof AUTH !== 'undefined' ? AUTH.user : null);
  if (!user) {
    statusEl.innerHTML = '<span style="font-size:.75rem;color:var(--txt3)">Faça login para gerenciar vinculação</span>';
    return;
  }

  try {
    const status = await trpcQuery('auth.linkStatus');
    const googleSvg = `<svg width="16" height="16" viewBox="0 0 24 24" style="flex-shrink:0"><path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"/><path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"/><path fill="#FBBC05" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l3.66-2.84z"/><path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"/></svg>`;

    if (status.googleLinked) {
      statusEl.innerHTML = `${googleSvg}<span style="font-size:.8rem;color:var(--green);font-weight:600">✓ Google vinculado</span><span style="font-size:.7rem;color:var(--txt3)">(${status.email || ''})</span>`;
      // Só mostra botão de desvincular se a conta tiver senha (método local)
      const localUser = window.localUser;
      const hasPassword = localUser && localUser.loginMethod === 'local';
      if (hasPassword) {
        actionsEl.innerHTML = `<button onclick="confirmUnlinkGoogle()" style="width:100%;background:transparent;border:1px solid var(--red);color:var(--red);padding:.4rem .75rem;border-radius:var(--r);cursor:pointer;font-size:.75rem;font-family:inherit">Desvincular Google</button>`;
      } else {
        actionsEl.innerHTML = `<div style="font-size:.7rem;color:var(--txt3)">Para desvincular, crie uma senha primeiro em "Esqueci minha senha".</div>`;
      }
    } else {
      statusEl.innerHTML = `${googleSvg}<span style="font-size:.8rem;color:var(--txt2)">Google não vinculado</span>`;
      actionsEl.innerHTML = `<button onclick="linkWithGoogle()" style="width:100%;display:flex;align-items:center;justify-content:center;gap:.5rem;background:var(--surf2);border:1.5px solid var(--bdr2);color:var(--txt2);padding:.45rem .75rem;border-radius:var(--r);cursor:pointer;font-size:.78rem;font-weight:600;font-family:inherit">${googleSvg} Vincular com Google</button>`;
    }
  } catch (e) {
    statusEl.innerHTML = '<span style="font-size:.75rem;color:var(--txt3)">Não foi possível carregar status</span>';
  }
}

async function linkWithGoogle() {
  try {
    // O servidor grava o pedido de vínculo desta conta antes de abrir o login do Google.
    const res = await trpcMutation('auth.startGoogleLink', { origin: window.location.origin });
    if (res && res.url) window.location.href = res.url;
  } catch (e) {
    toast((e && e.message) || 'Erro ao iniciar vinculação. Tente novamente.', 'error');
  }
}

async function confirmUnlinkGoogle() {
  if (!confirm('Bah tchê, tem certeza que quer desvincular o Google? Você precisará da sua senha para entrar.')) return;
  const btn = document.querySelector('#google-link-actions button');
  if (btn) { btn.disabled = true; btn.textContent = 'Desvinculando...'; }
  try {
    // Desvincular troca a identidade: o servidor derruba as sessões antigas (inclusive o
    // socket deste aparelho) e devolve um cookie novo. O aviso de sessão encerrada que
    // chega no meio disso é esperado: aqui o socket só reconecta com o cookie novo.
    window.__sessionRotationUntil = Date.now() + 10000;
    await trpcMutation('auth.unlinkGoogle', {});
    if (typeof resetSocketSession === 'function') resetSocketSession();
    toast('Google desvinculado com sucesso!', 'success');
    loadGoogleLinkStatus();
  } catch (e) {
    toast(e.message || 'Erro ao desvincular. Tente novamente.', 'error');
    if (btn) { btn.disabled = false; btn.textContent = 'Desvincular Google'; }
  }
}

// ══════════════════════════════════════════════════════════════
//  START GAME
// ══════════════════════════════════════════════════════════════
function restartGame(){
  // Limpar confete ao reiniciar
  const confetti=document.getElementById('go-confetti');
  if(confetti)confetti.innerHTML='';
  closeModal('m-go');
  startGame(TT_G.char);
}
function goToLobby(){
  // Limpar confete e ir ao lobby
  const confetti=document.getElementById('go-confetti');
  if(confetti)confetti.innerHTML='';
  const modal=document.getElementById('m-go');
  if(modal)modal.classList.add('hidden');
  show('home');
}

// ══════════════════════════════════════════════════════════════
//  RENDER
// ══════════════════════════════════════════════════════════════
function renderScores(){
  ['ai','hu'].forEach(p=>{
    const el=document.getElementById('s-'+p);
    const prev=parseInt(el.textContent)||0;
    el.textContent=TT_G.score[p];
    if(TT_G.score[p]>prev){el.classList.remove('bump');void el.offsetWidth;el.classList.add('bump');}
  });
}
function renderPips(){
  ['pip0','pip1','pip2'].forEach((id,i)=>{
    const el=document.getElementById(id);const w=TT_G.rw[i];
    el.className='pip '+(w==='hu'?'hu':w==='ai'?'ai':w==='draw'?'dr':'');
  });
}
function renderAICards(){
  const row=document.getElementById('ai-bks');row.innerHTML='';
  for(let i=0;i<TT_G.aiHand.length;i++){
    const d=document.createElement('div');d.className='ai-bk';
    const img=document.createElement('img');img.src=CARD_BACK;img.alt='';
    d.appendChild(img);row.appendChild(d);
  }
  typeof fxDealApply==='function'&&fxDealApply('opp');
}
function renderReadableCard(element, card, compact = false) {
  element.classList.add('readable-card');
  const src = cimg(card);
  if (src) {
    const art = document.createElement('img');
    // Se a imagem não carregar, a carta volta a mostrar o valor e o naipe em texto, a cada falha;
    // quando uma imagem carregar (por exemplo depois de trocar o baralho), a arte volta.
    attachCardArt(art, card, element);
    art.src = src;
    // Imagem já baixada aparece pronta; a que ainda vem da rede deixa o valor e o naipe à vista até chegar.
    if (!(art.complete && art.naturalWidth > 0)) element.classList.add('card-img-loading');
    art.alt = '';
    element.appendChild(art);
  }
  const caption = document.createElement('span');
  caption.className = 'card-caption';
  caption.textContent = `${card.rank === 1 ? 'A' : card.rank} ${compact ? (SUIT_SYMBOLS[card.suit] || card.suit) : card.suit}`;
  caption.setAttribute('aria-hidden', 'true');
  element.appendChild(caption);
  if (!element.hasAttribute('aria-label')) element.setAttribute('aria-label', `${card.rank === 1 ? 'Ás' : card.rank} de ${card.suit}`);
}

function renderTable(){
  const at=document.getElementById('ai-tbl'), ht=document.getElementById('hu-tbl');
  at.innerHTML='';ht.innerHTML='';
  TT_G.table.forEach(({card,player})=>{
    const d=document.createElement('div');d.className='tc';
    renderReadableCard(d, card, true);
    (player==='ai'?at:ht).appendChild(d);
  });
  // Lugar da tua carta: tracejado com "Tua vez" (ou "Tu decide" quando cantaram pra ti)
  if(!TT_G.table.some(t=>t.player==='hu')&&TT_G.pHand.length){
    const slot=document.createElement('div');
    const mine=TT_G.turn==='hu'&&['playing','truco_neg','envido_neg','flor_neg'].includes(TT_G.phase);
    slot.className='g2-slot'+(mine?' on':'');
    slot.setAttribute('aria-hidden','true');
    slot.innerHTML=mine?(TT_G.phase==='playing'?'Tua<br>vez':'Tu<br>decide'):'';
    ht.appendChild(slot);
  }
}
// Linha embaixo do placar: mão, vaza, até quantos pontos e quanto vale a mão agora.
function renderGameInfo(){
  const el=document.getElementById('g2-info');if(!el||!TT_G)return;
  const vaza=Math.min((TT_G.rw||[]).length+1,3);
  const vale=TT_TP[TT_G.truLvl]||1;
  el.innerHTML=`Mão ${TT_G.handNo||1} · ${vaza}ª vaza · jogo de <b>${TT_G.target} pontos</b> · a mão vale <b>${vale}</b>`;
}
// Vazas já jogadas, uma carta ao lado da outra, a vencedora com borda dourada.
function renderWonTricks(){
  const el=document.getElementById('g2-won');if(!el||!TT_G)return;
  el.innerHTML='';
  (TT_G.done||[]).forEach((v,i)=>{
    const box=document.createElement('div');box.className='g2-trick';
    const pair=document.createElement('div');pair.className='g2-pair';
    [['hu','Tu'],['ai',aiName()]].forEach(([p,nm])=>{
      const c=document.createElement('div');c.className='g2-mini'+(v.w===p?' win':'');
      const card=document.createElement('div');card.className='tc';
      renderReadableCard(card,v[p],true);
      const lb=document.createElement('span');lb.className='g2-mini-lbl';lb.textContent=nm;
      c.append(card,lb);pair.appendChild(c);
    });
    const tag=document.createElement('div');tag.className='g2-trick-tag';
    tag.textContent=`${i+1}ª vaza: `+(v.w==='hu'?'tua':v.w==='ai'?aiName():'empate');
    box.append(pair,tag);el.appendChild(box);
  });
}
// Cartas jogáveis respondem a clique, Tab, Enter e Espaço.
function bindPlayableCard(el, playable, onPlay){
  el.setAttribute('role','button');
  if(!playable){
    el.tabIndex=-1;
    el.setAttribute('aria-disabled','true');
    el.onclick=null;
    el.onkeydown=null;
    return;
  }
  el.tabIndex=0;
  el.removeAttribute('aria-disabled');
  el.onclick=onPlay;
  el.onkeydown=e=>{
    if(e.key!=='Enter'&&e.key!==' '&&e.key!=='Spacebar')return;
    e.preventDefault();
    if(e.repeat)return;
    onPlay();
  };
}
// Organizar a mão: só muda a ordem em que as TUAS cartas aparecem na tela (nunca a regra nem o que vai ao servidor).
// Liga pelo botão "Organizar"; toque em duas cartas para trocar de lugar. Sai sozinho quando uma carta é jogada.
// Uma organização para a mesa contra a máquina e outra para a mesa online (tamanhos de mão independentes).
// A ordem é só visual (lista de ids); a mão do motor (TT_G.pHand) e a do servidor nunca são reordenadas, então a jogada
// automática por tempo esgotado e as regras seguem como antes. `ref` identifica a mão/mesa/partida a que a ordem pertence.
let HAND_ORG={on:false,sel:null,order:[],size:0,ref:null};
let HAND_ORG_ON={on:false,sel:null,order:[],size:0,ref:null};
// Ordem de exibição, sem efeito colateral: cartas na ordem escolhida (a original, se a ordem é de outra mão).
function handOrgView(cards,org,ref){
  if(org.ref!==ref)return cards.slice();
  const pos=id=>{const i=org.order.indexOf(id);return i<0?1e9:i;};
  return cards.map((c,i)=>({c,i})).sort((a,b)=>pos(a.c.id)-pos(b.c.id)||a.i-b.i).map(x=>x.c);
}
// Sincroniza a organização com a mão atual: outra mão, mesa ou partida (ref) zera modo, seleção e ordem, mesmo com o
// mesmo número de cartas; carta jogada sai do modo e mantém a ordem; mão maior (mão nova) zera a ordem.
function handOrgSorted(cards,org,ref){
  const ids=cards.map(c=>c.id);
  if(org.ref!==ref){org.ref=ref;org.on=false;org.sel=null;org.order=[];org.size=ids.length;}
  else if(org.size!==ids.length){org.on=false;org.sel=null;if(ids.length>org.size)org.order=[];org.size=ids.length;}
  const kept=org.order.filter(id=>ids.includes(id));
  ids.forEach(id=>{if(!kept.includes(id))kept.push(id);});
  org.order=kept;
  return kept.map(id=>cards.find(c=>c.id===id));
}
function handOrgPickId(org,id){
  if(org.sel===null||org.sel===id){org.sel=org.sel===id?null:id;return;}
  const list=org.order.map(x=>({id:x}));
  if(handOrgSwap(list,org.sel,id))org.order=list.map(c=>c.id);
  org.sel=null;
}
// Teclado: o foco fica na mesma carta (pelo id) quando a mão é redesenhada.
function handOrgFocusId(box){const a=document.activeElement;return a&&box&&box.contains(a)&&a.dataset?(a.dataset.cardId||null):null;}
function handOrgRestoreFocus(box,id){
  if(!id||!box)return;
  const el=Array.from(box.children).find(e=>e.dataset&&e.dataset.cardId===id);
  if(el&&typeof el.focus==='function')el.focus({preventScroll:true});
}
function handOrgSwap(list,idA,idB){
  const a=list.findIndex(c=>c.id===idA),b=list.findIndex(c=>c.id===idB);
  if(a<0||b<0)return false;
  const t=list[a];list[a]=list[b];list[b]=t;
  return true;
}
// Botão ao lado da dica da mão; criado uma vez por tela.
function handOrgEnsureButton(hintId,onToggle,org){
  const hint=document.getElementById(hintId);if(!hint)return null;
  let btn=hint.parentNode.querySelector('.hand-org-btn');
  if(!btn){
    btn=document.createElement('button');btn.type='button';btn.className='hand-org-btn';
    btn.onclick=onToggle;
    hint.parentNode.appendChild(btn);
  }
  btn.textContent=org.on?'Pronto':'↔ Organizar';
  btn.setAttribute('aria-pressed',org.on?'true':'false');
  btn.setAttribute('aria-label',org.on?'Terminar de organizar as cartas':'Organizar as cartas da mão: trocar de lugar');
  btn.hidden=false;
  return btn;
}
// Enquanto as cartas estão sendo dadas, organizar espera (a tela da distribuição não é redesenhada).
function handOrgOfflineToggle(){
  if(fxDealLocked())return;
  HAND_ORG.on=!HAND_ORG.on;HAND_ORG.sel=null;
  renderHand();
}
function handOrgOfflinePick(card){
  if(fxDealLocked())return;
  handOrgPickId(HAND_ORG,card.id);
  renderHand();
}
// Online: só a mão é redesenhada (nunca a partida inteira), a partir do último estado já mostrado; assim o relógio, o
// placar e o resto da tela não são tocados, e a trava de jogada pendente (ONLINE_PLAY_LOCK) continua valendo.
let ONLINE_HAND_CTX=null;
let ONLINE_PLAY_LOCK=null;
function handOrgOnlineRefresh(){
  const handEl=document.getElementById('og-my-hand');
  if(handEl)delete handEl.dataset.handKey;
  if(ONLINE_HAND_CTX)renderOnlineMyHand(ONLINE_HAND_CTX.state,ONLINE_HAND_CTX.isMyTurn,ONLINE_HAND_CTX.serverState);
}
// Reconciliação da jogada pendente com o estado do servidor depois de uma reconexão: a conexão que levou o pedido
// morreu e a resposta não chega mais. A trava não solta na queda; marca-se como perdida, e só o primeiro estado
// que o servidor devolve a este cliente DEPOIS de reconectar (reconexão ou sincronização) decide: se a mão encolheu,
// a jogada valeu; se continua igual, não valeu. Nos dois casos a tela passa a seguir o servidor. Nada é reenviado.
// Encerramento DEFINITIVO da sessão ou da mesa (fim da partida, saída confirmada, troca de conta): nada da mesa
// anterior fica para trás. Nunca é chamada numa queda temporária de conexão (aí a trava espera o servidor).
function onlineHandClear(){
  ONLINE_PLAY_LOCK=null;
  ONLINE_HAND_CTX=null;
  HAND_ORG_ON.on=false;HAND_ORG_ON.sel=null;HAND_ORG_ON.order=[];HAND_ORG_ON.size=0;HAND_ORG_ON.ref=null;
  const handEl=document.getElementById('og-my-hand');
  if(handEl)delete handEl.dataset.handKey;
  const hint=document.getElementById('og-hhint');
  if(hint)hint.textContent='';
}
function onlinePlayLockLost(){
  if(ONLINE_PLAY_LOCK)ONLINE_PLAY_LOCK.lost=true;
}
function onlinePlayLockReconnected(){
  if(ONLINE_PLAY_LOCK&&ONLINE_PLAY_LOCK.lost)ONLINE_PLAY_LOCK.resync=true;
}
function onlinePlayLockReconcile(data){
  const lock=ONLINE_PLAY_LOCK;
  if(!lock||!lock.lost||!lock.resync)return;
  if(!data||!(data.reconnected||data.synchronized))return;
  ONLINE_PLAY_LOCK=null;
  const handEl=document.getElementById('og-my-hand');
  if(handEl)delete handEl.dataset.handKey;
}
function handOrgOnlineToggle(){
  if(fxDealLocked()||ONLINE_PLAY_LOCK)return;
  HAND_ORG_ON.on=!HAND_ORG_ON.on;HAND_ORG_ON.sel=null;
  handOrgOnlineRefresh();
}
function handOrgOnlinePick(card){
  if(fxDealLocked()||ONLINE_PLAY_LOCK)return;
  handOrgPickId(HAND_ORG_ON,card.id);
  handOrgOnlineRefresh();
}
function handOrgMark(d,card,org){
  d.classList.add('org');
  if(org.sel===card.id)d.classList.add('org-sel');
  d.setAttribute('aria-label',`${d.getAttribute('aria-label')} — organizando: ${org.sel===card.id?'escolhida, toque em outra para trocar':'toque para escolher'}`);
}
function renderHand(){
  const hand=document.getElementById('p-hand');
  const focusId=handOrgFocusId(hand);
  hand.innerHTML='';
  const can=TT_G.phase==='playing'&&TT_G.turn==='hu';
  handOrgSorted(TT_G.pHand,HAND_ORG,TT_G.dealt);
  const shown=handOrgView(TT_G.pHand,HAND_ORG,TT_G.dealt);
  const org=HAND_ORG.on&&shown.length>1;
  shown.forEach(card=>{
    const d=document.createElement('div');
    d.dataset.cardId=card.id;
    d.className='hc'+(can||org?'':' dis')+(isMan(card.rank,card.suit)?' man':'');
    const valTxt=CFG&&CFG.showVals?` · valor de truco: ${card.tv}`:'';
    d.title=`${card.rank} de ${card.suit}${valTxt}`;
    d.setAttribute('aria-label',`${card.rank} de ${card.suit}${isMan(card.rank,card.suit)?' (manilha)':''}${valTxt}`);
    renderReadableCard(d, card);
    if(org){handOrgMark(d,card,HAND_ORG);bindPlayableCard(d,true,()=>handOrgOfflinePick(card));}
    // A jogada usa o índice REAL da carta na mão do motor, achado pelo id da carta mostrada.
    else bindPlayableCard(d, can, ()=>humanPlay(TT_G.pHand.findIndex(c=>c.id===card.id)));
    hand.appendChild(d);
  });
  handOrgRestoreFocus(hand,focusId);
  typeof fxDealApply==='function'&&fxDealApply('me');
  document.getElementById('hhint').textContent=org?(HAND_ORG.sel?'Toque em outra carta para trocar':can?'Sua vez: toque em Pronto para jogar':'Toque numa carta para escolher'):can?'Toque para jogar':'';
  const ob=handOrgEnsureButton('hhint',handOrgOfflineToggle,HAND_ORG);
  if(ob)ob.hidden=TT_G.pHand.length<2;
}
// Atalhos 1, 2 e 3: a carta na posição mostrada; parados enquanto o modo Organizar está ligado.
function humanPlayShown(n){
  if(TT_G.phase!=='playing'||TT_G.turn!=='hu')return;
  if(HAND_ORG.on&&HAND_ORG.ref===TT_G.dealt&&TT_G.pHand.length>1)return;
  const c=handOrgView(TT_G.pHand,HAND_ORG,TT_G.dealt)[n];
  if(c)humanPlay(TT_G.pHand.findIndex(x=>x.id===c.id));
}
// Botão da barra de jogadas: nome em cima e o que vale embaixo.
function sideBtn(cls,onclick,title,sub){
  return `<button class="sb ${cls}" onclick="${onclick}"><span class="sb-t">${title}</span><span class="sb-s">${sub}</span></button>`;
}
// P2-028-R6-01: uma só regra para o Envido do jogador (botão, atalho E, painel e canto). Na vez do jogador
// ou na resposta a um Truco da máquina, na 1ª rodada, antes da 1ª carta dele, sem Envido resolvido, sem Flor
// cantada, sem a própria flor (quem tem flor canta flor) e sem passo automático pendente.
// Pedido de 2026-12-14 ("funcionava até ontem"): quando a máquina é mão e já jogou a primeira carta, o jogador
// (pé) ainda pede Envido antes da própria carta. Só a carta do próprio jogador fecha o Envido dele.
// Regra do Will (16/12): Truco aceito antes do Envido fecha o Envido da mão (o Truco vem sempre depois dele).
// Truco ainda sem resposta não fecha; espelha trucoClosedEnvido do motor.
function trucoClosedEnvidoMachine(){
  if(!TT_G||(TT_G.phase!=='playing'&&TT_G.phase!=='truco_neg'))return false;
  return (TT_G.phase==='truco_neg'?TT_G.truLvl-1:TT_G.truLvl)>=2;
}
function canHumanEnvido(){
  const canSing=(TT_G.phase==='playing'&&TT_G.turn==='hu')||trucoAnswerOpen();
  return !!canSing&&!stepPending()&&!trucoClosedEnvidoMachine()&&TT_G.rw.length===0&&!TT_G.pfirst.hu&&!TT_G.envRes&&!TT_G.hFlor.hu
    &&TT_G.florChal===null&&TT_G.lastEnvChal!=='hu'&&cpuNextEnvido(TT_G.envChain).length>0;
}
// P3-064-01: a mesma condição para o botão Flor, a tecla F e a execução de humanFlor. A Flor por conta própria
// (abrir, ou responder ao Truco da máquina) só na 1ª rodada e antes da PRÓPRIA primeira carta, como
// canSingBeforeOwnCard do motor online. A flor obrigatória de quem recebe o Envido (decisão do Will, 14/12:
// "Canta a Flor na hora") não passa por aqui: vale mesmo depois da carta.
function canHumanOpenFlor(){
  const canSing=(TT_G.phase==='playing'&&TT_G.turn==='hu')||trucoAnswerOpen();
  return !!canSing&&!stepPending()&&TT_G.rw.length===0&&!TT_G.pfirst.hu&&!!TT_G.hFlor.hu&&!TT_G.envRes&&TT_G.florChal===null;
}
// O adversário cantou Truco (ou subiu) e a resposta é tua.
function trucoAnswerOpen(){
  return TT_G&&TT_G.phase==='truco_neg'&&TT_G.truChal==='ai'&&TT_G.turn==='hu'&&!TT_G._trucoAnswered;
}
function hideTrucoCall(){
  const el=document.getElementById('g2-call');if(el){el.classList.add('hidden');el.innerHTML='';}
}
// Correr: o último Truco aceito é o piso; com a chance de Envido aberta (ninguém jogou carta, Envido não resolvido)
// vale 2, e o maior dos dois manda (regra do Will, 2026-12-13). Espelha foldPoints do motor.
function machineFoldPoints(){
  const byTruco=TT_TP[TT_G.truLvl]||1;
  const open=TT_G.phase==='playing'&&!trucoClosedEnvidoMachine()&&TT_G.rw.length===0&&!TT_G.pfirst.hu&&!TT_G.pfirst.ai&&!TT_G.envRes&&TT_G.florChal===null;
  return open?Math.max(byTruco,2):byTruco;
}
function renderSideBtns(){
  const sa=document.getElementById('sbtns');sa.innerHTML='';
  if(trucoAnswerOpen()){
    const lvl=TT_G.truLvl;
    const fuga=lvl===2?1:TT_TP[lvl-1];
    // Só a própria flor tira o Envido (privacidade: a flor da máquina não aparece pelo botão).
    const canEnv=canHumanEnvido();
    const btns=[sideBtn('sb-yes','acceptTruco()','Quero','vale '+TT_TP[lvl])];
    if(lvl<4)btns.push(sideBtn('sb-truco','humanRaiseTruco('+(lvl+1)+')',TT_TN[lvl+1],'vale '+TT_TP[lvl+1]));
    if(canEnv)btns.push(sideBtn('sb-envido','openEnvidoPick()','Envido','tens '+TT_G.envPts.hu));
    btns.push(sideBtn('sb-fold','refuseTruco()','Não quero','perde '+fuga));
    sa.innerHTML=btns.join('');
    return;
  }
  hideTrucoCall();
  // Com um passo automático pendente (vaza sendo apurada, mão encerrada) não há decisão a oferecer.
  if(TT_G.phase!=='playing'||foldBlocked())return;
  const btns=[];
  // Cartas ainda chegando: só Correr (jogada e cantos esperam a distribuição). B1.
  const distribuindo=dealing();
  // Na vez da máquina só se oferece Correr: quem é pé corre antes de a mão jogar (regra do Will, 2026-12-13).
  if(TT_G.turn==='hu'&&!distribuindo){
    if(TT_G.lastTruChal!=='hu'&&TT_G.truLvl<4){
      const lvl=TT_G.truLvl+1;
      btns.push(sideBtn('sb-truco','humanTruco()',TT_TN[lvl],'vale '+TT_TP[lvl]));
    }
    // REGRA: Envido e Flor SÓ na 1ª rodada
    // A flor substitui o envido: quem tem flor canta flor. Só a própria flor tira o botão de Envido
    // (regra da casa: privacidade); se a máquina tiver flor, ela a canta quando receber o envido.
    const canEnv=canHumanEnvido();
    if(canEnv)btns.push(sideBtn('sb-envido','openEnvidoPick()','Envido','tens '+TT_G.envPts.hu));
    // Flor: só aparece pra quem tem flor, enquanto não foi chamada e antes da própria primeira carta
    if(canHumanOpenFlor())btns.push(sideBtn('sb-flor',"humanFlor('flor')",'Flor','tens '+TT_G.envPts.hu));
  }
  // Correr entrega o que a mão já vale: o último Truco aceito (1 sem Truco, 2 no Truco, 3 no Retruco, 4 no Vale Quatro),
  // ou 2 enquanto a chance de Envido estiver aberta (antes da primeira carta). Vale o maior dos dois, sem somar.
  btns.push(sideBtn('sb-fold','humanFold()','Correr','perde '+machineFoldPoints()));
  sa.innerHTML=btns.join('');
}
function renderAll(){renderScores();renderPips();renderAICards();renderHand();renderTable();renderWonTricks();renderGameInfo();renderSideBtns();}

// ══════════════════════════════════════════════════════════════
//  HUMAN ACTIONS
// ══════════════════════════════════════════════════════════════
function openEnvidoPick(){
  // Nada antes da regra: sem ela, o painel não abre e o relógio segue (atalho E com a própria flor, por exemplo).
  if(!canHumanEnvido())return;
  stopTimer();SFX.envido();
  document.getElementById('mep-pts').textContent=TT_G.envPts.hu;
  const chain=TT_G.envChain,rpts=Math.max(1,cpuEnvidoBet(chain));
  const btn=action=>
    `<button class="mb mb-raise" onclick="humanEnvido('${action}')">
      ${CPU_CANTO[action]}<span class="mb-note">Quero: ${cpuBetText(cpuEnvidoBet([...chain,action]))} · Não quero: ${rpts}pt${rpts>1?'s':''} para você</span>
    </button>`;
  let html=cpuNextEnvido(chain).map(btn).join('');
  html+=`<button class="mb mb-sec" onclick="cancelEnvidoPick()">Cancelar</button>`;
  document.getElementById('mep-btns').innerHTML=html;
  openModal('m-env-pick');
}

// Fechar o painel sem cantar devolve o relógio da jogada (o painel o parou ao abrir).
function cancelEnvidoPick(){
  closeModal('m-env-pick');
  resumeTimer();
}

function humanEnvido(action){
  // P2-23-12: o Envido só é cantado onde o jogo o oferece (a vez do jogador, ou a resposta a um
  // Truco da máquina), na 1ª rodada, antes da 1ª carta do jogador, sem Envido resolvido nem Flor
  // cantada, e com nenhum passo automático pendente. Validação antes de qualquer efeito. O canto
  // segue a ordem das regras da casa (cpuNextEnvido), a mesma do jogo online.
  if(!canHumanEnvido()||!cpuNextEnvido(TT_G.envChain).includes(action))return;
  if(!markAction('envido'))return;
  closeModal('m-env-pick');
  const pending=TT_G.phase==='truco_neg';
  // Regra da casa (W9, flor obrigatória): a máquina tem flor e recebe o envido, então canta a flor na
  // hora; o envido cai e começa a negociação da flor, com a vez do jogador. Vale mesmo que a máquina já
  // tenha jogado a carta dela (decisão do Will, 14/12: "Canta a Flor na hora"; P3-064-01, sem !pfirst.ai de
  // propósito, igual a singFlor do motor online).
  if(TT_G.hFlor.ai&&TT_G.envChain.length===0){
    if(pending)closeModal('m-truco');
    TT_G.trucoPendEnv=pending;
    addHist(`Você cantou ${CPU_CANTO[action]}! ${escapeRoomText(TT_G.char.name)} tem flor: o envido caiu.`);
    bubbleSay(slang());aiCallFlor(true);renderSideBtns();
    return;
  }
  TT_G.envChain.push(action);
  const newBet=cpuEnvidoBet(TT_G.envChain);TT_G.envBet=newBet;
  TT_G.envChal='hu';TT_G.lastEnvChal='hu';TT_G.trucoPendEnv=pending;TT_G.turn='ai';TT_G.phase='envido_neg';
  addHist(`Você cantou ${CPU_CANTO[action]}! (${cpuBetText(newBet)})`);
  typeof fxEnvidoVoice==='function'&&fxEnvidoVoice(action);
  renderSideBtns();
  showEnvidoReceived(action,newBet);
  guardedTimeout(aiRespondEnvido,1700);
}

function humanEnvidoFromTruco(action){closeModal('m-truco');TT_G.trucoPendEnv=true;humanEnvido(action);}

// O Envido da máquina espera resposta e o jogador tem Flor: ele responde com a Flor (clicando), não aceita nem sobe.
function canHumanAnswerEnvidoWithFlor(){
  return TT_G.phase==='envido_neg'&&TT_G.turn==='hu'&&TT_G.envChal==='ai'&&Boolean(TT_G.hFlor.hu)&&!TT_G.envRes
    &&TT_G.rw.length===0&&TT_G.florChal===null&&TT_G.envChain.length>0;
}
function humanFlor(action,obligatory){
  // Só se canta Flor onde o jogo a oferece, com a partida em andamento e nenhum passo pendente:
  // a Flor na vez do jogador (botão ou tecla F), na 1ª rodada, com Flor e nenhuma Flor cantada; os
  // aumentos só em resposta à Flor (ou ao aumento) da máquina. A Flor também vale como resposta ao
  // Truco da máquina (tecla F; volta à resposta do Truco depois). Chamada repetida durante a
  // negociação pendente (P2-23-12) não passa: depois do canto a vez é da máquina. A cadeia é mantida
  // e segue a ordem das regras da casa (cpuNextFlor): flor, contra flor, contra flor e o resto.
  if(stepPending()||TT_G.envRes||!TT_G.hFlor.hu||TT_G.turn!=='hu')return;
  if(!cpuNextFlor(TT_G.florChain).includes(action))return;
  // P3-064-01: abrir a Flor por conta própria segue canHumanOpenFlor (antes da própria carta). `obligatory===true` vem
  // do botão Flor da resposta ao Envido da máquina: vale mesmo depois da carta, como a resposta do motor online, e a
  // Flor encobre o Envido pendente (Will, 15/12: a Flor nunca sai sozinha, é sempre um clique).
  const answersEnvido=obligatory===true&&canHumanAnswerEnvidoWithFlor();
  const sing=action==='flor'&&(answersEnvido||(obligatory!==true&&canHumanOpenFlor()));
  const counter=action!=='flor'&&TT_G.phase==='flor_neg'&&TT_G.florChal==='ai';
  if(!sing&&!counter)return;
  if(!markAction('flor'))return;
  if(answersEnvido){TT_G.envChain=[];TT_G.envChal=null;TT_G.lastEnvChal=null;closeModal('m-envido');}
  const pending=TT_G.phase==='truco_neg';
  if(pending)closeModal('m-truco');
  if(action==='flor')TT_G.trucoPendEnv=pending;
  TT_G.florChain.push(action);
  (TT_G.florSung=TT_G.florSung||{hu:false,ai:false}).hu=true;
  TT_G.flBet=cpuFlorBet(TT_G.florChain);TT_G.florChal='hu';TT_G.turn='ai';TT_G.phase='flor_neg';
  addHist(action==='flor'?'Você cantou Flor!':`Você subiu para ${CPU_CANTO[action]}!`);SFX.flor();if(action==='flor')typeof fxMyFlorVerse==='function'&&fxMyFlorVerse();
  // Regra da casa de 06/12 (flor do jogo real): flor contra quem não tem flor vale 3 na hora, sem Quero nem
  // Não quero (callFlor do motor online). A resposta da máquina só existe com flor dos dois lados.
  if(action==='flor'&&!TT_G.hFlor.ai){resolveFlor(true);return;}
  renderSideBtns();bubbleSay('',true);guardedTimeout(aiRespondFlor,1500);
}

function humanFold(){
  // Uma desistência por mão: clique repetido, tecla e callback atrasado não somam de novo.
  // Pode correr na vez da máquina (o pé corre antes de a mão jogar): quem corre tira a jogada agendada dela
  // (markAction muda a geração e _handEnding segura o passo automático).
  if(TT_G.phase!=='playing'||foldBlocked())return;
  const pts=machineFoldPoints();
  if(!confirm('Correr da mão? '+aiName()+' leva '+pts+(pts>1?' pontos.':' ponto.')))return;
  // O confirm segura a tela: confere de novo, a mão pode ter mudado enquanto ele estava aberto.
  if(TT_G.phase!=='playing'||foldBlocked())return;
  if(!markAction('correu'))return;TT_G._handEnding=true;
  fxDealCancel(); // distribuição em curso para na hora, antes da mostra das cartas de quem corre
  stopTimer();SFX.fold();
  TT_G.score.ai=Math.min(TT_G.target,TT_G.score.ai+pts);
  addHist('Você correu. '+aiNameHtml()+' +'+pts+'pt.');toast('Você correu! '+aiName()+' +'+pts+' 🏳','lose');
  // A mostra das cartas acontece também na última mão: a tela de fim espera por ela (TT_G._revealWait).
  const revealWait=playMachineFoldReveal('hu');TT_G._revealWait=revealWait;
  renderScores();cpuShowdownReveal();if(TT_G.score.ai>=TT_G.target){endGame('ai');return;}
  guardedTimeout(deal,revealWait);
}

// ══════════════════════════════════════════════════════════════
//  TRUCO MODAL (human receives)
// ══════════════════════════════════════════════════════════════
function showTrucoModal(){
  SFX.truco();typeof fxOpponentCall==='function'&&fxOpponentCall('truco',aiName(),{sound:false});
  const lvl=TT_G.truLvl;
  TT_G._trucoAnswered=false;
  const call=document.getElementById('g2-call');
  if(call){
    call.innerHTML=`<span class="g2-call-av" aria-hidden="true">${charAvatarHTML(TT_G.char,'🤠')}</span><span>${escapeRoomText(aiName())} cantou <b>${TT_TN[lvl]}!</b> Vale ${TT_TP[lvl]}</span>`;
    call.classList.remove('hidden');
  }
  renderTable();renderGameInfo();renderSideBtns();
  setPh('🔥 '+TT_TN[lvl],'ph-truco');
}

// Quem joga depois de um Truco aceito (contra a máquina): a vez que já era de alguém antes do canto, e não quem cantou
// por último. Com uma carta na mesa joga quem ainda não jogou; com a mesa vazia abre a vaza quem ganhou a anterior
// (empate ou 1ª vaza: o mão). Antes valia quem cantou por último: com Retruco/Vale quatro do outro lado, abria a vaza
// o jogador errado (ex.: perdi a 2ª, a máquina abre a 3ª e canta Truco, subo para Retruco, ela aceita e eu abria).
function cpuTurnAfterTruco(){
  const t=TT_G.table||[];
  if(t.length===1)return t[0].player==='hu'?'ai':'hu';
  const rw=TT_G.rw||[];const last=rw.length?rw[rw.length-1]:null;
  return last==='hu'||last==='ai'?last:TT_G.handMano;
}

// Aceitar, correr ou aumentar só valem com um Truco da máquina esperando resposta do jogador
// (trucoAnswerOpen: fase de Truco, vez do jogador, ainda sem resposta) e nenhum passo pendente.
function acceptTruco(){
  if(!trucoAnswerOpen()||stepPending())return;if(!markAction('truco-aceito'))return;TT_G._trucoAnswered=true;hideTrucoCall();
  closeModal('m-truco');SFX.click();typeof fxCallVoice==='function'&&fxCallVoice('quero');
  addHist(`Você disse Quero ao ${TT_TN[TT_G.truLvl]}!`);toast(`Quero! ${TT_TN[TT_G.truLvl]} 🔥`,'info');
  const nt=cpuTurnAfterTruco();
  TT_G.phase='playing';TT_G.turn=nt;
  renderAll();setPh(nt==='hu'?'▶ Sua vez':'⏳ '+aiName()+' pensa...',nt==='hu'?'ph-play':'ph-wait');
  if(nt==='hu')startTimer();else guardedTimeout(aiTurn,aiDelay(900));
}

function refuseTruco(){
  if(!trucoAnswerOpen()||stepPending())return;if(!markAction('truco-recusado'))return;TT_G._trucoAnswered=true;TT_G._handEnding=true;hideTrucoCall();document.getElementById('sbtns').innerHTML='';
  closeModal('m-truco');SFX.lose();typeof fxCallVoice==='function'&&fxCallVoice('nao_quero');
  const winner=TT_G.truChal,pts=TT_G.truLvl===2?1:TT_TP[TT_G.truLvl-1];
  TT_G.score[winner]+=pts;
  addHist(`Você disse Não quero ao ${TT_TN[TT_G.truLvl]}. ${winner==='hu'?'Você':aiNameHtml()} +${pts}pt`);
  toast(winner==='hu'?`Truco seu! +${pts} 🏆`:`${aiName()} leva ${pts}pt 🏳`,winner==='hu'?'win':'lose');
  const revealWait=playMachineFoldReveal('hu');TT_G._revealWait=revealWait;
  renderScores();cpuShowdownReveal();if(TT_G.score[winner]>=TT_G.target){endGame(winner);return;}
  guardedTimeout(deal,revealWait);
}

function humanRaiseTruco(lvl){
  if(!trucoAnswerOpen()||stepPending()||lvl!==TT_G.truLvl+1||lvl>4)return;if(!markAction('truco-aumentado'))return;TT_G._trucoAnswered=true;hideTrucoCall();document.getElementById('sbtns').innerHTML='';
  closeModal('m-truco');SFX.truco();typeof fxCallVoice==='function'&&fxCallVoice(lvl===3?'quero_retruco':'quero_vale4');
  TT_G.truLvl=lvl;TT_G.truChal='hu';TT_G.lastTruChal='hu';TT_G.turn='ai';
  addHist(`Você subiu para ${TT_TN[lvl]}!`);bubbleSay('',true);guardedTimeout(aiRespondTruco,1500);
}

// ══════════════════════════════════════════════════════════════
//  ENVIDO MODALS
// ══════════════════════════════════════════════════════════════
function showEnvidoReceived(action,bet){
  document.getElementById('me-ttl').textContent=(CPU_CANTO[action]||'Envido')+'!';
  document.getElementById('me-sub').textContent=`Você cantou — ${TT_G.char.name} decide...`;
  document.getElementById('me-mypts').style.display='none';
  document.getElementById('me-stakes').innerHTML=`<strong>${cpuBetText(bet)}</strong> em jogo · aguardando resposta`;
  document.getElementById('me-btns').innerHTML=`
    <div style="text-align:center;padding:.8rem;color:var(--txt3);font-style:italic;font-size:.88rem">
      <span style="font-size:1.4rem">🤔</span><br>
      ${TT_G.char.name} está pensando<span class="tdots"><span class="tdot"></span><span class="tdot"></span><span class="tdot"></span></span>
    </div>`;
  openModal('m-envido');
}

function showEnvidoChallenge(action,bet){
  SFX.envido();typeof fxOpponentCall==='function'&&fxOpponentCall('envido',aiName(),{sound:false});
  typeof fxEnvidoVoice==='function'&&fxEnvidoVoice(action);
  document.getElementById('me-ttl').textContent=(CPU_CANTO[action]||'Envido')+'!';
  const refPts=envRefusePts();
  const chain=TT_G.envChain;
  const chainLen=chain.length;

  // Sub-título: indica se é pedido inicial ou aumento
  const isRaise=chainLen>1&&TT_G.lastEnvChal==='ai';
  document.getElementById('me-sub').textContent=isRaise
    ?`${TT_G.char.name} subiu — sua vez de responder`
    :`${TT_G.char.name} cantou`;

  // Mostrar pontos do jogador
  const myPtsEl=document.getElementById('me-mypts');
  myPtsEl.style.display='block';
  myPtsEl.innerHTML=`Seus pontos de envido: <strong>${TT_G.envPts.hu}</strong>`;

  // Stakes
  document.getElementById('me-stakes').innerHTML=`<strong>${cpuBetText(bet)}</strong> em jogo · Não quero = ${refPts}pt${refPts>1?'s':''} pro ${TT_G.char.name}`;

  // Botões: Quero / Não quero. Quem tem Flor não aceita nem sobe o envido: o botão Flor ocupa o lugar do Quero e
  // encobre o envido (a Flor nunca sai sozinha: é sempre um clique).
  const florAnswer=canHumanAnswerEnvidoWithFlor();
  let html=`<div class="mb-row">
    ${florAnswer
      ?`<button class="mb mb-raise" onclick="humanFlor('flor',true);closeModal('m-envido')">🌸 Flor<span class="mb-note">tens ${TT_G.envPts.hu}</span></button>`
      :`<button class="mb mb-yes" onclick="resolveEnvido(true);closeModal('m-envido')">✅ Quero!</button>`}
    <button class="mb mb-no" onclick="resolveEnvido(false);closeModal('m-envido')">Não quero (-${refPts}pt${refPts>1?'s':''})</button>
  </div>`;

  // Opções de aumento (só quando é a IA que cantou / subiu), na mesma ordem do jogo online:
  // envido-envido, real envido, falta envido. Se recusarem o aumento, você leva o valor atual.
  const raises=TT_G.lastEnvChal==='ai'&&!florAnswer?cpuNextEnvido(chain):[];
  if(raises.length){
    const mine=Math.max(1,cpuEnvidoBet(chain));
    html+=`<hr class="divider"><div class="sec-mini">⬆️ Aumentar:</div>`+raises.map(a=>
      `<button class="mb mb-raise" onclick="humanCounter('${a}');closeModal('m-envido')">
          ${CPU_CANTO[a]}!
          <span class="mb-note">${cpuBetText(cpuEnvidoBet([...chain,a]))} em jogo · se disserem Não quero = ${mine}pt${mine>1?'s':''} para você</span>
        </button>`).join('');
  }

  document.getElementById('me-btns').innerHTML=html;
  openModal('m-envido');
}

function humanCounter(action){
  // Jogador aumenta o envido da IA. Só em resposta a um Envido da máquina (a vez do jogador na
  // negociação de Envido), com um aumento que as regras da casa permitem depois do último canto
  // (cpuNextEnvido: envido-envido, real envido, falta envido), antes de qualquer efeito (P2-23-12).
  if(TT_G.phase!=='envido_neg'||TT_G.turn!=='hu'||TT_G.lastEnvChal!=='ai'||TT_G.envRes||TT_G._envResolving||stepPending())return;
  if(!cpuNextEnvido(TT_G.envChain).includes(action))return;
  if(canHumanAnswerEnvidoWithFlor())return; // com Flor não se sobe o Envido: responde-se com a Flor
  if(!markAction('envido-aumentado'))return;
  TT_G.lastEnvChal='hu';TT_G.envChal='hu';
  TT_G.envChain.push(action);
  const newBet=cpuEnvidoBet(TT_G.envChain);TT_G.envBet=newBet;TT_G.turn='ai';
  addHist(`Você subiu para ${CPU_CANTO[action]}! (${cpuBetText(newBet)})`);
  SFX.envido();typeof fxEnvidoVoice==='function'&&fxEnvidoVoice(action);
  // Mostrar modal de espera enquanto a IA decide
  renderSideBtns();
  showEnvidoReceived(action,newBet);
  guardedTimeout(aiRespondEnvido,1700);
}

// ══════════════════════════════════════════════════════════════
//  ENVIDO RESOLVE
// ══════════════════════════════════════════════════════════════
function afterEnvido(nextPhase,nextTurn){
  if(nextPhase==='truco_neg'){
    TT_G.phase='truco_neg';TT_G.turn=nextTurn;
    if(nextTurn==='hu'){showTrucoModal();}
    else{bubbleSay('',true);guardedTimeout(aiRespondTruco,1100);}
  }else{
    // Correção: se o nextTurn já jogou carta nesta rodada, passa para o outro
    // Isso acontece quando o envido é cantado DEPOIS que a mão já jogou sua carta
    const aiAlreadyPlayed=TT_G.table.some(t=>t.player==='ai');
    const huAlreadyPlayed=TT_G.table.some(t=>t.player==='hu');
    if(nextTurn==='ai'&&aiAlreadyPlayed) nextTurn='hu';
    else if(nextTurn==='hu'&&huAlreadyPlayed) nextTurn='ai';
    TT_G.phase='playing';TT_G.turn=nextTurn;
    renderAll();setPh(nextTurn==='hu'?'▶ Sua vez':'⏳ '+aiName()+' pensa...',nextTurn==='hu'?'ph-play':'ph-wait');
    if(nextTurn==='hu')startTimer();else guardedTimeout(aiTurn,aiDelay(900));
  }
}

// ══════════════════════════════════════════════════════════════
//  FLOR
// ══════════════════════════════════════════════════════════════
function showFlorChallenge(){
  const chain=TT_G.florChain,last=chain[chain.length-1]||'flor';
  // O verso só abre a Flor; Contra-Flor e Contra-Flor e o Resto (aumentos) têm o aviso comum, sem repetir o verso.
  SFX.florRival();typeof fxOpponentCall==='function'&&fxOpponentCall('flor',aiName(),chain.length>1?{sound:false,raise:CPU_CANTO[last]}:{sound:false});
  document.getElementById('mf-ttl').textContent=CPU_CANTO[last]+'!';
  document.getElementById('mf-sub').textContent=`${TT_G.char.name} cantou ${CPU_CANTO[last]}!`;
  // Regra da casa de 06/12 (flor do jogo real): à flor não se diz Não quero; quem tem flor quer ou sobe. Só a
  // Contra-Flor e o Resto podem ser recusados.
  const canRefuse=chain.length>1;
  document.getElementById('mf-stakes').innerHTML=`<strong>${cpuBetText(TT_G.flBet)}</strong> em jogo`+
    (canRefuse?` · Não quero = ${florRefusePts()}pts para ${aiNameHtml()}`:' · À flor não se diz Não quero');
  let html=`<div class="mb-row">
    <button class="mb mb-yes" onclick="resolveFlor(true);closeModal('m-flor')">Quero!</button>`+
    (canRefuse?`
    <button class="mb mb-no" onclick="resolveFlor(false);closeModal('m-flor')">Não quero (−${florRefusePts()}pts)</button>`:'')+`
  </div>`;
  // Só sobe quem tem flor, e só para o próximo canto (nada depois da contra flor e o resto).
  const raises=TT_G.hFlor.hu?cpuNextFlor(chain):[];
  if(raises.length){
    html+=`<hr class="divider"><div class="sec-mini">Você também tem Flor!</div>`+raises.map(a=>
      `<button class="mb mb-raise" onclick="humanFlor('${a}');closeModal('m-flor')">${CPU_CANTO[a]}!<span class="mb-note">${cpuBetText(cpuFlorBet([...chain,a]))} em jogo · Não quero = ${cpuFlorBet(chain)}pts para você</span></button>`).join('');
  }
  document.getElementById('mf-btns').innerHTML=html;
  openModal('m-flor');
}

function resolveFlor(accept){
  // P2-23-04: a Flor se resolve uma vez, só com uma Flor pendente, e nunca depois do fim da
  // partida: a pontuação não muda por uma segunda chamada (clique repetido, callback atrasado).
  // Só existe Flor pendente na fase de Flor (quem canta Flor ou Contra-Flor passa para flor_neg).
  if(TT_G._ended||TT_G._florResolving||TT_G.florChal===null||TT_G.phase!=='flor_neg'||stepPending())return;
  // Regra da casa de 06/12: à flor sozinha não se diz Não quero (refuseFlor do motor online).
  if(!accept&&(TT_G.florChain||[]).length<2)return;
  TT_G._florResolving=true;
  if(!markAction('flor-resolvida'))return;
  closeModal('m-flor');
  const nextPhase=TT_G.trucoPendEnv?'truco_neg':'playing';
  let nextTurn=TT_G.trucoPendEnv?(TT_G.truChal==='hu'?'ai':'hu'):TT_G.handMano;
  if(accept){
    SFX.reveal();
    // Flor de um lado só: quem tem flor leva. Com flor dos dois lados, vencem os pontos.
    const fl=TT_G.hFlor||{};
    const winner=fl.hu!==fl.ai?(fl.hu?'hu':'ai'):TT_G.envPts.hu>TT_G.envPts.ai?'hu':TT_G.envPts.ai>TT_G.envPts.hu?'ai':TT_G.handMano;
    // Contra-Flor e o Resto aceita ganha a partida.
    if((TT_G.florChain||[]).includes('contra_flor_resto'))TT_G.flBet=Math.max(0,TT_G.target-TT_G.score[winner]);
    TT_G.score[winner]+=TT_G.flBet;TT_G.envRes=true;
    // Regra da casa de 06/12 (cartas no fim da mão): flor aceita, ou que valeu direto, faz todos os que têm flor
    // mostrarem as 3 cartas quando a mão acabar. Guardado agora, antes de qualquer carta jogada; aparece só no fim.
    TT_G.showdown=(TT_G.showdown||[]).concat(['hu','ai'].filter(p=>fl[p]).map(p=>cpuShowdownEntry(p,'flor')));
    addHist(`${winner==='hu'?'Você':aiNameHtml()} ganhou a Flor! +${TT_G.flBet}pts`);
    toast(winner==='hu'?`Flor sua! +${TT_G.flBet} 🌸`:`${aiName()} ganhou a Flor +${TT_G.flBet}`,winner==='hu'?'win':'lose');
    renderScores();if(TT_G.score[winner]>=TT_G.target){endGame(winner);return;}
  }else{
    const winner=TT_G.florChal,pts=florRefusePts();
    TT_G.score[winner]+=pts;TT_G.envRes=true;
    addHist(`Não quero à Flor. ${winner==='hu'?'Você':aiNameHtml()} +${pts}pts`);
    toast(winner==='hu'?`Não quero à Flor! Você +${pts} 🌸`:`Não quero à Flor! ${aiName()} leva +${pts}`,winner==='hu'?'win':'lose');
    SFX.click();renderScores();if(TT_G.score[winner]>=TT_G.target){endGame(winner);return;}
  }
  // Flor cantada em resposta a um Truco: volta para a resposta do Truco, como o Envido
  // faz em afterEnvido(). Sem isso o jogo ficava em truco_neg sem modal e sem vez da IA.
  if(nextPhase==='truco_neg'){
    TT_G.phase='truco_neg';TT_G.turn=nextTurn;renderAll();
    if(nextTurn==='hu')showTrucoModal();
    else{bubbleSay('',true);guardedTimeout(aiRespondTruco,1100);}
    return;
  }
  // Se o turno iria para quem já jogou nesta rodada, passa para o outro (a Flor pode vir depois da carta do mão:
  // a do pé, ou a obrigatória de quem recebe o Envido, 2026-12-14).
  if(nextTurn==='ai'&&TT_G.pfirst&&TT_G.pfirst.ai&&TT_G.table&&TT_G.table.some(t=>t.player==='ai'))nextTurn='hu';
  else if(nextTurn==='hu'&&TT_G.table&&TT_G.table.some(t=>t.player==='hu'))nextTurn='ai';
  TT_G.phase='playing';TT_G.turn=nextTurn;
  renderAll();setPh(nextTurn==='hu'?'▶ Sua vez':'⏳ '+aiName()+' pensa...',nextTurn==='hu'?'ph-play':'ph-wait');
  if(nextTurn==='hu')startTimer();else guardedTimeout(aiTurn,aiDelay(900));
}

// ══════════════════════════════════════════════════════════════
//  ROUND / HAND
// ══════════════════════════════════════════════════════════════
// As vazas e o mano vêm da partida em jogo; a validação da partida salva (cpuSaveValidate) passa os da gravação,
// para usar a mesma regra em vez de uma segunda leitura dela.
function handWinner(rw=TT_G.rw,m=TT_G.handMano){
  // Regras de desempate do Truco Gaúcho
  // Ganha quem vencer 2 rodadas. Em caso de empate, mano vence.
  const w={hu:0,ai:0,draw:0};rw.forEach(r=>w[r]++);const n=rw.length;
  if(w.hu>=2&&w.hu>w.ai)return'hu';
  if(w.ai>=2&&w.ai>w.hu)return'ai';
  if(n===2){
    if(rw[0]==='draw'&&rw[1]!=='draw')return rw[1];  // empate 1ª → vence 2ª
    if(rw[0]!=='draw'&&rw[1]==='draw')return rw[0];  // venceu 1ª, empate 2ª → vence 1ª
    return null; // draw,draw → joga 3ª
  }
  if(n===3){
    if(rw.every(r=>r==='draw'))return m;              // tudo empatado → mano
    if(rw[0]==='draw'&&rw[1]==='draw')return rw[2]!=='draw'?rw[2]:m;
    if(rw[2]==='draw'){
      // 3ª empatada: vence o primeiro resultado não-empatado
      const first=rw.find(r=>r!=='draw');
      return first||m;
    }
    if(rw[0]==='draw')return rw[1]!=='draw'?rw[1]:rw[2];
    return w.hu>w.ai?'hu':'ai';
  }
  return null;
}

// ══════════════════════════════════════════════════════════════
//  AI LOGIC — with card memory
// ══════════════════════════════════════════════════════════════
function slang(){return TT_G.char.slangs[Math.floor(Math.random()*TT_G.char.slangs.length)];}

/**
 * Sugestão 8: Cálculo adaptativo de agressividade da IA.
 * Combina personalidade fixa do personagem com ajustes dinâmicos baseados em:
 * - Diferença de placar (mais agressivo quando perde)
 * - Proximidade do fim (mais agressivo perto de 12 tentos)
 * - Rodada atual (mais agressivo na 3ª rodada)
 * - Histórico de blefes na mão atual
 */
function aiAdaptiveAggression(){
  const ch=TT_G.char;
  const scoreDiff=TT_G.score.ai-TT_G.score.hu;  // positive = AI winning
  const aiNearWin=TT_G.score.ai>=TT_G.target-3;
  const huNearWin=TT_G.score.hu>=TT_G.target-3;
  const rnd=TT_G.rw.length; // 0=1ª rodada, 1=2ª, 2=3ª
  const aiWins=TT_G.rw.filter(r=>r==='ai').length;
  const huWins=TT_G.rw.filter(r=>r==='hu').length;

  // Base aggression from character personality
  let aggression=ch.bluff||0.3;

  // Losing badly: more aggressive (desperation)
  if(scoreDiff<=-4) aggression+=0.20;
  else if(scoreDiff<=-2) aggression+=0.10;

  // Winning comfortably: slightly more conservative
  if(scoreDiff>=4) aggression-=0.10;

  // Near win: push harder
  if(aiNearWin) aggression+=0.15;

  // Opponent near win: must act aggressively or accept loss
  if(huNearWin) aggression+=0.25;

  // 3rd round: all-in mentality
  if(rnd===2) aggression+=0.20;

  // Already winning this hand: can be conservative
  if(aiWins>huWins&&rnd>0) aggression-=0.10;

  // Already losing this hand: must fight back
  if(huWins>aiWins&&rnd>0) aggression+=0.15;

  // Clamp between 0.05 and 0.95
  return Math.min(0.95, Math.max(0.05, aggression));
}

function aiTurn(){
  if(TT_G.phase!=='playing'||TT_G.turn!=='ai'||stepPending())return;
  // Segurança: se a IA não tem cartas, a mão já deveria ter terminado
  if(!TT_G.aiHand||TT_G.aiHand.length===0)return;
  // Segurança: se a IA já jogou nesta rodada, passar turno para humano
  if(TT_G.table&&TT_G.table.some(t=>t.player==='ai')){
    TT_G.turn='hu';renderAll();setPh('▶ Sua vez','ph-play');startTimer();return;
  }
  bubbleSay('',true);
  guardedTimeout(()=>{
    if(TT_G.phase!=='playing'||TT_G.turn!=='ai'||stepPending())return;
    const ch=TT_G.char;
    const huAlreadyPlayed=TT_G.table.some(t=>t.player==='hu');
    // REGRA: Envido e Flor SÓ na 1ª rodada, até a própria primeira carta. Vale também quando a máquina é pé e o
    // jogador (mão) já jogou: ela ainda canta a Flor ou pede o Envido antes da carta dela (pedido de 2026-12-14,
    // em todos os modos; antes ela jogava direto e a flor dela se perdia).
    if(TT_G.rw.length===0&&!TT_G.pfirst.ai){
      if(TT_G.hFlor.ai&&!TT_G.envRes&&TT_G.florChal===null){bubbleSay(slang());aiCallFlor();return;}
      if(!trucoClosedEnvidoMachine()&&!TT_G.envRes&&!TT_G.hFlor.ai&&TT_G.florChal===null&&TT_G.lastEnvChal!=='ai'){
        if(TT_G.envPts.ai>=ch.eThr){bubbleSay(slang());aiCallEnvido();return;}
      }
    }
    // REGRA: Se o jogador já jogou carta nesta rodada, IA DEVE jogar também (sem pedir Truco)
    if(huAlreadyPlayed){
      bubbleSay(slang());aiPlay(pickCard());return;
    }
    const canTru=TT_G.lastTruChal!=='ai'&&TT_G.truLvl<4;
    const strong=TT_G.aiHand.filter(c=>c.tv>=ch.tThr).length;
    const hasMan=TT_G.aiHand.some(c=>c.tv>=11);
    // Sugestão 8: Use adaptive aggression instead of static bluff probability
    const adaptiveAgg=aiAdaptiveAggression();
    const shouldTru=hasMan||(strong>=2)||(Math.random()<adaptiveAgg);
    // Truco call probability also scales with aggression
    const trucoCallProb=0.30+adaptiveAgg*0.25;  // range: ~0.32 to ~0.54
    if(canTru&&shouldTru&&Math.random()<trucoCallProb){bubbleSay(slang());aiCallTruco();return;}
    bubbleSay(slang());aiPlay(pickCard());
  },1100);
}

function pickCard(){
  const hand=TT_G.aiHand;
  const huCard=TT_G.table.find(t=>t.player==='hu');
  const aiWins=TT_G.rw.filter(r=>r==='ai').length;
  const huWins=TT_G.rw.filter(r=>r==='hu').length;
  const rnd=TT_G.rw.length;

  if(huCard){
    // Beat if possible with weakest winning card
    const winners=[...hand].filter(c=>c.tv>huCard.card.tv).sort((a,b)=>a.tv-b.tv);
    if(winners.length)return winners[0];
    // Can't beat — lose with weakest
    return [...hand].sort((a,b)=>a.tv-b.tv)[0];
  }

  // AI goes first — use context
  if(rnd===0){
    // First round: play medium card, save manilhas
    const noMan=[...hand].filter(c=>c.tv<11).sort((a,b)=>a.tv-b.tv);
    return noMan.length?noMan[Math.floor(noMan.length/2)]:hand[0];
  }
  if(huWins>aiWins||rnd===2){
    // Need to win — play strongest
    return [...hand].sort((a,b)=>b.tv-a.tv)[0];
  }
  // Safe to play weak
  return [...hand].sort((a,b)=>a.tv-b.tv)[0];
}

function aiRespondTruco(){
  // A IA só responde a um Truco do jogador que espera resposta dela: fase de Truco, vez da IA e
  // nenhum passo pendente. (Antes aceitava também a fase de Envido: um temporizador do Truco que
  // vencesse durante um Envido respondia ao Truco no meio da negociação do Envido.)
  if(TT_G.phase!=='truco_neg'||TT_G.turn!=='ai'||stepPending())return;
  // IA só responde quando o humano cantou (truChal='hu'). Se a IA cantou, não faz nada.
  if(TT_G.truChal!=='hu')return;
  if(!markAction('truco-resposta-ia'))return;
  const ch=TT_G.char;
  const strong=TT_G.aiHand.filter(c=>c.tv>=ch.tThr).length;
  const hasMan=TT_G.aiHand.some(c=>c.tv>=11);
  const aiWins=TT_G.rw.filter(r=>r==='ai').length;
  const accept=hasMan||(strong>=2)||(aiWins>=1&&strong>=1)||TT_G.bluffing;
  bubbleSay(slang());
  // Sugestão 8: adaptive raise probability
  const raiseProb=0.15+aiAdaptiveAggression()*0.20;
  if(accept&&TT_G.truLvl<4&&TT_G.truChal==='hu'&&Math.random()<raiseProb&&!TT_G.bluffing){
    const lvl=TT_G.truLvl+1;TT_G.truLvl=lvl;TT_G.truChal='ai';TT_G.lastTruChal='ai';TT_G.turn='hu';
    addHist(`${escapeRoomText(TT_G.char.name)} subiu para ${TT_TN[lvl]}!`);SFX.truco();showTrucoModal();typeof fxCallVoice==='function'&&fxCallVoice(lvl===3?'quero_retruco':'quero_vale4');return;
  }
  closeModal('m-truco');
  if(accept){
    addHist(`${escapeRoomText(TT_G.char.name)} disse Quero ao ${TT_TN[TT_G.truLvl]}!`);toast(`${TT_G.char.name} disse Quero! 🔥`,'info');SFX.click();typeof fxCallVoice==='function'&&fxCallVoice('quero');
    const nt=cpuTurnAfterTruco();TT_G.phase='playing';TT_G.turn=nt;
    renderAll();setPh(nt==='hu'?'▶ Sua vez':'⏳ '+aiName()+' pensa...',nt==='hu'?'ph-play':'ph-wait');
    if(nt==='hu')startTimer();else guardedTimeout(aiTurn,aiDelay(900));
  }else{
    TT_G._handEnding=true;
    const pts=TT_G.truLvl===2?1:TT_TP[TT_G.truLvl-1];TT_G.score.hu+=pts;
    addHist(`${escapeRoomText(TT_G.char.name)} disse Não quero. Você +${pts}pt`);toast(`${TT_G.char.name} disse Não quero! Você +${pts} 🏆`,'win');SFX.win();typeof fxCallVoice==='function'&&fxCallVoice('nao_quero');
    const revealWait=playMachineFoldReveal('ai');TT_G._revealWait=revealWait;
    renderScores();cpuShowdownReveal();if(TT_G.score.hu>=TT_G.target){endGame('hu');return;}
    guardedTimeout(deal,revealWait);
  }
}

function aiRespondEnvido(){
  if(TT_G.phase==='game_over'||TT_G._ended)return;
  // Só responde se ainda estiver em negociação de envido, ao canto do jogador, com a vez dela e
  // o Envido ainda não resolvido nem em revelação.
  if(TT_G.phase!=='envido_neg'||TT_G.turn!=='ai'||TT_G.lastEnvChal!=='hu'||TT_G.envRes||TT_G._envResolving||stepPending())return;
  if(!markAction('envido-resposta-ia'))return;
  const pts=TT_G.envPts.ai,ch=TT_G.char;
  const last=TT_G.envChain[TT_G.envChain.length-1];

  // IA sobe de Envido para Real Envido se tiver pontos bons
  if(TT_G.lastEnvChal==='hu'&&(last==='envido'||last==='envido2')&&pts>=28&&Math.random()<(ch.bluff||0.35)){
    TT_G.envChain.push('real_envido');
    const newBet=cpuEnvidoBet(TT_G.envChain);TT_G.envBet=newBet;
    TT_G.envChal='ai';TT_G.lastEnvChal='ai';TT_G.turn='hu';
    addHist(`${escapeRoomText(TT_G.char.name)} subiu para Real Envido! (${cpuBetText(newBet)})`);
    bubbleSay(slang());
    showEnvidoChallenge('real_envido',newBet);
    return;
  }

  // IA sobe de Real Envido para Falta Envido se tiver pontos muito bons
  if(TT_G.lastEnvChal==='hu'&&last==='real_envido'&&pts>=30&&Math.random()<(ch.bluff||0.25)){
    TT_G.envChain.push('falta_envido');TT_G.envBet=cpuEnvidoBet(TT_G.envChain);
    TT_G.envChal='ai';TT_G.lastEnvChal='ai';TT_G.turn='hu';
    addHist(`${escapeRoomText(TT_G.char.name)} jogou Falta Envido! (${TT_G.envBet}pts)`);
    bubbleSay(slang());
    showEnvidoChallenge('falta_envido',TT_G.envBet);
    return;
  }

  // IA aceita ou recusa baseado nos pontos
  bubbleSay(slang());closeModal('m-envido');
  if(pts>=ch.eThr){resolveEnvido(true);}else{resolveEnvido(false);}
}

// P3-064-01: a máquina abre a Flor por conta própria só na 1ª rodada e antes da própria carta (aiTurn já confere).
// `obligatory` vem de humanEnvido: a flor obrigatória de quem recebe o Envido (decisão do Will, 14/12), que vale
// mesmo depois da carta da máquina, como singFlor do motor online. A estratégia da máquina não muda.
function aiCallFlor(obligatory){
  if(TT_G.envRes||TT_G.florChain.length||TT_G.rw.length>0||(obligatory!==true&&TT_G.pfirst.ai))return;
  if(!markAction('flor-ia'))return;
  TT_G.florChain=['flor'];TT_G.flBet=cpuFlorBet(TT_G.florChain);TT_G.florChal='ai';(TT_G.florSung=TT_G.florSung||{hu:false,ai:false}).ai=true;TT_G.turn='hu';TT_G.phase='flor_neg';
  addHist(`${escapeRoomText(TT_G.char.name)} cantou Flor!`);
  // Regra da casa de 06/12 (flor do jogo real): contra quem não tem flor, a flor vale 3 na hora; não há painel de
  // Quero nem de Não quero. É a regra do jogo (quem tem flor), não uma decisão da máquina.
  if(!TT_G.hFlor.hu){SFX.florRival();typeof fxOpponentCall==='function'&&fxOpponentCall('flor',aiName(),{sound:false});resolveFlor(true);return;}
  showFlorChallenge();
}

function aiRespondFlor(){
  // Só responde a uma Flor cantada pelo jogador, com a partida ainda em andamento.
  if(TT_G._ended||TT_G._florResolving||TT_G.phase!=='flor_neg'||TT_G.turn!=='ai'||TT_G.florChal!=='hu'||stepPending())return;
  if(!markAction('flor-resposta-ia'))return;
  bubbleSay(slang());closeModal('m-flor');
  // Flor contra quem não tem flor vale 3 na hora (regra da casa de 06/12); humanFlor já resolve sem chegar aqui.
  if(!TT_G.hFlor.ai){resolveFlor(true);return;}
  // A IA com flor nunca recusa: sobe ou aceita, só com os próprios pontos. À flor sobe para a Contra-Flor, ou
  // direto para o Resto com flor muito alta (37 ou mais); depois da contra flor e o resto, só aceita.
  const raises=cpuNextFlor(TT_G.florChain);
  const next=raises.length===1||TT_G.envPts.ai>=37?raises[raises.length-1]:raises[0];
  if(next&&TT_G.envPts.ai>34&&Math.random()<.4){
    TT_G.florChain.push(next);TT_G.flBet=cpuFlorBet(TT_G.florChain);TT_G.florChal='ai';(TT_G.florSung=TT_G.florSung||{hu:false,ai:false}).ai=true;TT_G.turn='hu';
    addHist(`${escapeRoomText(TT_G.char.name)} chamou ${CPU_CANTO[next]}!`);SFX.flor();showFlorChallenge();
  }else{resolveFlor(true);}
}

// ══════════════════════════════════════════════════════════════
//  GAME OVER
// ══════════════════════════════════════════════════════════════
function shareResult(){
  const hw=TT_G.score.hu>=TT_G.target;
  const msg=`${hw?'Ganhei':'Perdi'} no Truco Meu Galo! ${TT_G.score.hu}×${TT_G.score.ai} contra ${TT_G.char.name} | Nível ${TT_P.lv} | ${TT_P.wins} vitórias 🤠🃏 ${SHARE_PUBLIC_URL}`;
  try{
    if(navigator.share)navigator.share({title:'Truco Meu Galo',text:msg}).catch(()=>copyText(msg));
    else copyText(msg);
  }catch(e){copyText(msg);}
}
function copyText(t){
  try{navigator.clipboard.writeText(t).then(()=>toast('Resultado copiado!','info'));}
  catch(e){prompt('Copie:',t);}
}

// ══════════════════════════════════════════════════════════════
//  SETTINGS & CONFIG
// ══════════════════════════════════════════════════════════════
const DEFAULT_CFG={sfx:true,ambient:false,dark:false,timer:30,showVals:true,speed:2,kbd:true,deck:'2'};
let CFG={...DEFAULT_CFG};
function loadCfg(){try{const s=localStorage.getItem('truco_cfg');if(s)CFG={...DEFAULT_CFG,...JSON.parse(s)};}catch(e){}}
function saveCfg(){
  CFG.sfx=document.getElementById('cfg-sfx').checked;
  CFG.ambient=document.getElementById('cfg-amb').checked;
  CFG.timer=parseInt(document.getElementById('cfg-timer').value)||30;
  CFG.showVals=document.getElementById('cfg-vals').checked;
  CFG.speed=parseInt(document.getElementById('cfg-speed').value)||2;
  CFG.kbd=document.getElementById('cfg-kbd').checked;
  timerMax=CFG.timer;
  localStorage.setItem('truco_cfg',JSON.stringify(CFG));
  if(!CFG.sfx&&typeof fxEffectsOff==='function')fxEffectsOff();
}
function applyCfg(){
  const s=(id)=>document.getElementById(id);
  const set=(id,val)=>{const el=s(id);if(el)el.checked=val;};
  const setV=(id,val)=>{const el=s(id);if(el)el.value=val;};
  const setT=(id,val)=>{const el=s(id);if(el)el.textContent=val;};
  set('cfg-sfx',CFG.sfx);
  set('cfg-amb',CFG.ambient);
  set('cfg-dark',darkMode);
  setV('cfg-timer',CFG.timer);setT('cfg-timer-val',CFG.timer+'s');
  set('cfg-vals',CFG.showVals);
  setV('cfg-speed',CFG.speed);setT('cfg-speed-val',['Rápida','Normal','Lenta'][CFG.speed-1]);
  set('cfg-kbd',CFG.kbd);
  set('cfg-coach',CFG.coachMode||false);
  set('cfg-voice',CFG.voice||false);
  renderDeckPicker();
  timerMax=CFG.timer;
}
function closeSettings(){document.getElementById('settings-overlay').classList.add('hidden');}

// Override SFX to respect cfg
const _sfx_orig={...SFX};
function sfx(fn){if(CFG.sfx&&_sfx_orig[fn])_sfx_orig[fn]();}
// Patch all SFX calls via proxy
Object.keys(SFX).filter(k=>k!=='hush').forEach(k=>SFX[k]=(...a)=>{if(CFG.sfx)_sfx_orig[k](...a);});

// ══════════════════════════════════════════════════════════════
//  EFEITOS (PR de efeitos): vibração, aviso de quem cantou, voz narradora, versos da Flor
//  Tudo atrás do interruptor "Efeitos sonoros" de Ajustes (CFG.sfx). Respeita "reduzir movimento".
// ══════════════════════════════════════════════════════════════
// Verso fixo da Flor (sem sorteio), dito em áudio com violão: mão ou pé, em todas as modalidades.
const FX_FLOR_VERSE="Yo venía de Buenos Aires num barquito a vapor, casi, casi caigo n'água para agarrar una flor";
const FX_FLOR_AUDIO='/audio/flor-verso.mp3';
const FX_FLOR_NOTICE_MS=6500; // o aviso fica na tela enquanto o áudio toca (uns 6 s)
const FX_FLOR_AUDIO_MAX_MS=9000;       // teto real: passou disso o verso é cortado e as outras vozes são liberadas
const FX_FLOR_WAIT_MAX_MS=4000;        // quanto o verso espera uma narração em curso; depois fica só o texto
const FX_FLOR_NARRATION_STALE_MS=12000; // narração que esperou o verso e ficou velha demais não é mais dita
// Estado do verso: fxFlorToken é a geração (cada início e cada parada mudam; um callback antigo não mexe em nada novo);
// fxFlorPlaying = tocando; fxFlorWaiting = esperando a narração acabar; fxFlorUnlockState = none | pending | done.
let fxFlorAudio=null,fxFlorToken=0,fxFlorPlaying=false,fxFlorWaiting=false,fxFlorTimer=null,fxFlorWaitTimer=null,
  fxFlorUnlockState='none',fxFlorUnlockGen=0,fxFlorUnlockHandler=null,fxFlorPendingNarration=null;
function fxFlorAudioEl(){
  if(fxFlorAudio)return fxFlorAudio;
  const AudioCtor=typeof window!=='undefined'?window.Audio:null;
  if(typeof AudioCtor!=='function')return null;
  const a=new AudioCtor(FX_FLOR_AUDIO);
  try{a.preload='auto';}catch(e){}
  // Eventos de mídia só encerram um verso que está de fato tocando e cujo elemento realmente terminou (ended) ou falhou
  // (error): um evento antigo, entregue já com um verso novo tocando (currentTime zerado, sem erro), não libera nada.
  a.onended=()=>{if(fxFlorPlaying&&a.ended===true)fxFlorEnd();};
  a.onerror=()=>{if(fxFlorPlaying&&a.error)fxFlorEnd();};
  fxFlorAudio=a;
  return a;
}
// O verso está tocando agora? As outras vozes (personagens, voz online, narração) esperam ou se calam enquanto ele toca.
function fxFlorAudioPlaying(){return fxFlorPlaying;}
function fxFlorClearTimers(){
  if(fxFlorTimer){clearTimeout(fxFlorTimer);fxFlorTimer=null;}
  if(fxFlorWaitTimer){clearTimeout(fxFlorWaitTimer);fxFlorWaitTimer=null;}
}
// O verso acabou, falhou ou foi cortado pelo teto: as vozes são liberadas e a narração que esperou fala (se não ficou velha).
function fxFlorEnd(){
  if(fxFlorTimer){clearTimeout(fxFlorTimer);fxFlorTimer=null;}
  fxFlorPlaying=false;
  const n=fxFlorPendingNarration;fxFlorPendingNarration=null;
  if(n&&Date.now()-n.at<=FX_FLOR_NARRATION_STALE_MS)fxNarrate(n.text);
}
// Teto de 9 s: encerra de verdade (pausa o elemento e invalida o play() que ainda estiver carregando).
function fxFlorCut(){
  fxFlorToken++;
  try{if(fxFlorAudio&&!fxFlorAudio.paused)fxFlorAudio.pause();}catch(e){}
  fxFlorEnd();
}
// Destrava o áudio num toque do jogador (Safari/iOS só deixa tocar mídia depois de uma interação): um play() mudo, já
// pausado em seguida, deixa o mesmo elemento livre para tocar depois, por exemplo na Flor da máquina. Só conta como
// destravado quando o navegador confirma; se recusar, os ouvintes ficam e o próximo toque tenta de novo.
function fxFlorAudioMarkUnlocked(){
  fxFlorUnlockState='done';
  try{
    if(fxFlorUnlockHandler&&typeof document!=='undefined'&&typeof document.removeEventListener==='function'){
      ['click','touchend','keydown'].forEach(ev=>document.removeEventListener(ev,fxFlorUnlockHandler,true));
    }
  }catch(e){}
  fxFlorUnlockHandler=null;
}
// Propriedade do elemento: o destravamento só começa com o elemento livre (nenhum verso tocando nem esperando) e perde
// a posse assim que um verso começa ou é parado (fxFlorUnlockGen muda): dali em diante a resposta dele, de sucesso ou de
// recusa, não faz mais nada (não muda mudo, não pausa, não mexe no estado confirmado por quem veio depois).
function fxFlorAudioUnlock(){
  if(fxFlorUnlockState!=='none')return; // pendente (aguardando o navegador) ou já destravado
  if(fxFlorPlaying||fxFlorWaiting)return; // há um verso de verdade: ele mesmo destrava quando o navegador deixar
  const a=fxFlorAudioEl();
  if(!a)return;
  fxFlorUnlockState='pending';
  const mine=++fxFlorUnlockGen;
  const settle=ok=>{
    if(mine!==fxFlorUnlockGen)return; // perdeu a posse do elemento
    if(!ok){
      fxFlorUnlockState='none';
      try{a.pause();}catch(e){}try{a.muted=false;}catch(e){}
      return;
    }
    fxFlorAudioMarkUnlocked();
    try{a.pause();a.currentTime=0;}catch(e){}
    try{a.muted=false;}catch(e){}
  };
  let p;
  try{a.muted=true;p=a.play();}catch(e){try{a.muted=false;}catch(e2){}fxFlorUnlockState='none';return;}
  if(p&&typeof p.then==='function')p.then(()=>settle(true),()=>settle(false));
  else settle(true);
}
function fxFlorAudioInstallUnlock(){
  try{
    if(typeof document==='undefined'||typeof document.addEventListener!=='function')return;
    fxFlorUnlockHandler=()=>fxFlorAudioUnlock();
    ['click','touchend','keydown'].forEach(ev=>document.addEventListener(ev,fxFlorUnlockHandler,true));
  }catch(e){}
}
// Começa o verso de fato (a narração não está falando). Cada início é uma geração nova.
function fxFlorStart(a){
  const token=++fxFlorToken;
  fxFlorClearTimers();
  fxFlorWaiting=false;
  // O verso toma a posse do elemento: um destravamento pendente fica sem efeito (o play() de verdade confirma por ele).
  fxFlorUnlockGen++;
  if(fxFlorUnlockState==='pending')fxFlorUnlockState='none';
  try{a.muted=false;a.currentTime=0;}catch(e){}
  // P2-072-02: a fala gravada de um canto em curso é cortada (o verso tem prioridade), mas a narração do resultado que
  // esperava por ela NÃO se perde: passa para a espera do verso, com a data original, e fala depois dele (se ainda valer).
  const carried=fxVoicePendingNarration;
  fxVoiceStop();
  if(carried&&!fxFlorPendingNarration)fxFlorPendingNarration=carried;
  fxFlorPlaying=true;
  fxFlorTimer=setTimeout(()=>{if(token===fxFlorToken)fxFlorCut();},FX_FLOR_AUDIO_MAX_MS);
  // Voz de personagem falando agora é cortada: o verso entra limpo (a narração dos efeitos nunca é cortada).
  try{if(window.speechSynthesis&&!(typeof fxNarrating==='function'&&fxNarrating()))window.speechSynthesis.cancel();}catch(e){}
  let p;
  try{p=a.play();}catch(e){if(token===fxFlorToken)fxFlorEnd();return;}
  if(p&&typeof p.then==='function'){
    p.then(()=>{
      if(token===fxFlorToken)fxFlorAudioMarkUnlocked();           // tocou: o navegador deixou
      else if(!fxFlorPlaying){try{a.pause();}catch(e){}}          // resposta velha: só pausa se não há verso novo tocando
    },()=>{if(token===fxFlorToken)fxFlorEnd();});                  // recusado: fica só o texto, nada toca depois
  }
}
// Toca o áudio do verso, uma vez por vez (se já está tocando ou esperando, não reinicia). Vai atrás do interruptor de
// efeitos sonoros. Com uma narração falando, espera ela acabar (no máximo FX_FLOR_WAIT_MAX_MS); passou disso, só o texto.
function fxPlayFlorAudio(){
  if(!(typeof CFG!=='undefined'&&CFG&&CFG.sfx))return;
  try{
    if(fxFlorPlaying||fxFlorWaiting)return;
    const a=fxFlorAudioEl();
    if(!a)return;
    if(typeof fxNarrating==='function'&&fxNarrating()){
      const token=++fxFlorToken;
      fxFlorWaiting=true;
      fxFlorWaitTimer=setTimeout(()=>{if(token===fxFlorToken){fxFlorWaiting=false;fxFlorWaitTimer=null;}},FX_FLOR_WAIT_MAX_MS);
      return;
    }
    fxFlorStart(a);
  }catch(e){if(fxFlorPlaying)fxFlorEnd();}
}
// A narração acabou: se o verso esperava, ele começa agora (revalida os efeitos ligados e a espera ainda valer).
function fxFlorResumeWaiting(){
  if(!fxFlorWaiting)return;
  if(typeof fxNarrating==='function'&&fxNarrating())return;
  fxFlorWaiting=false;
  if(fxFlorWaitTimer){clearTimeout(fxFlorWaitTimer);fxFlorWaitTimer=null;}
  if(!(typeof CFG!=='undefined'&&CFG&&CFG.sfx))return;
  const a=fxFlorAudioEl();
  if(a)fxFlorStart(a);
}
// Para o verso já (interruptor desligado, saída da mesa): vale para o que ainda estiver carregando ou esperando, limpa
// os temporizadores e a narração que esperava, e some o aviso dele.
// Descarta só a narração que esperava o verso da Flor (o verso em si segue).
function fxFlorDropNarration(){fxFlorPendingNarration=null;}
function fxFlorAudioStop(){
  fxFlorToken++;
  fxFlorUnlockGen++;
  if(fxFlorUnlockState==='pending')fxFlorUnlockState='none';
  fxFlorClearTimers();
  fxFlorWaiting=false;
  fxFlorPendingNarration=null;
  try{if(fxFlorAudio&&!fxFlorAudio.paused)fxFlorAudio.pause();}catch(e){}
  try{if(fxFlorAudio)fxFlorAudio.muted=false;}catch(e){} // um destravamento mudo cancelado não deixa o elemento mudo
  fxFlorPlaying=false;
  try{const n=typeof document!=='undefined'&&document.getElementById('fx-notice');if(n&&/fx-flor/.test(n.className||''))n.remove();}catch(e){}
}
// Contexto da partida: uma resposta do servidor que chega depois da saída da mesa (ou numa mesa nova) não toca o verso.
function fxFlorCtxNow(){
  try{
    return String(typeof onlineNavigationGen!=='undefined'?onlineNavigationGen:0)+'|'+(typeof sioRoom!=='undefined'?sioRoom:'')+'|'+(typeof sioGameActive!=='undefined'&&sioGameActive?1:0);
  }catch(e){return '';}
}
// Evento do adversário que chega tarde, depois da saída da mesa (ou de outra mesa): não dispara o verso nem o aviso da Flor.
// Só vale com a partida online ativa e, se o evento traz a sala, a sala dele ser a mesa atual (o resto do tratamento do
// evento, toast e painel, segue como sempre).
function fxFlorOnlineLive(data){
  try{
    if(typeof sioGameActive!=='undefined'&&!sioGameActive)return false;
    if(data&&data.roomCode&&typeof sioRoom!=='undefined'&&sioRoom&&String(data.roomCode)!==String(sioRoom))return false;
    return true;
  }catch(e){return true;}
}
fxFlorAudioInstallUnlock();
const FX_VIBRATE={truco:[70,40,70],envido:[60],flor:[40,30,40,30,90],fold:[120]};
function fxOn(){return !!(typeof CFG!=='undefined'&&CFG&&CFG.sfx);}
function fxReduceMotion(){
  try{return !!(window.matchMedia&&window.matchMedia('(prefers-reduced-motion: reduce)').matches);}catch(e){return false;}
}
// Vibração curta no celular. Quem não tem (iPhone, computador) simplesmente não vibra.
function fxVibrate(kind){
  if(!fxOn())return;
  try{if(typeof navigator!=='undefined'&&typeof navigator.vibrate==='function')navigator.vibrate(FX_VIBRATE[kind]||FX_VIBRATE.envido);}catch(e){}
}
// Voz narradora (o navegador fala; sem voz disponível, fica só o texto na tela).
// Política das duas vozes: a narração entra na fila do navegador atrás do que já estiver falando (a voz dos
// personagens, que tem a sua própria opção) e nunca corta uma fala que não é dela. Só ao desligar os efeitos, com
// uma fala dela na fila, a fila é esvaziada (o navegador não deixa tirar uma fala só da fila). fxUtter é a última fala dela.
// A narração tem prioridade sobre as frases dos personagens: enquanto ela está na fila ou falando (fxNarrating),
// speak() põe a frase do personagem atrás dela em vez de esvaziar a fila (P3-060-16, rodada 3).
let fxUtter=null,fxUtterAt=0;
const FX_NARRATION_MAX_MS=8000; // teto: um navegador que não avisa o fim da fala não prende a voz dos personagens
function fxNarrate(text){
  if(!fxOn()||!text)return;
  // Com o verso da Flor tocando, a narração espera ele acabar (fica só a última; fxFlorMark(false) a fala).
  if(fxFlorPlaying){fxFlorPendingNarration={text:String(text),at:Date.now()};return;}
  // Com a fala gravada de um canto tocando (Quero, Não quero...), a narração espera ela acabar.
  if(fxVoicePlaying){fxVoicePendingNarration={text:String(text),at:Date.now()};return;}
  try{
    if(!window.speechSynthesis||typeof SpeechSynthesisUtterance!=='function')return;
    const u=new SpeechSynthesisUtterance(String(text));
    const voices=window.speechSynthesis.getVoices?window.speechSynthesis.getVoices():[];
    const voice=voices.find(v=>/^pt/i.test(v.lang||''));
    if(voice)u.voice=voice;
    u.lang='pt-BR';u.rate=.95;u.pitch=.9;u.volume=.9;
    fxUtter=u;fxUtterAt=Date.now();
    u.onend=u.onerror=()=>{if(fxUtter===u){fxUtter=null;fxFlorResumeWaiting();}}; // o verso que esperava esta fala começa
    window.speechSynthesis.speak(u);
  }catch(e){}
}
function fxNarrating(){return !!fxUtter&&Date.now()-fxUtterAt<FX_NARRATION_MAX_MS;}
// Aviso visual curto no alto da tela (texto vai por textContent, nunca como HTML).
function fxNotice(text,tone){
  if(!fxOn()||!text||typeof document==='undefined'||!document.body)return;
  document.getElementById('fx-notice')?.remove();
  const el=document.createElement('div');
  el.id='fx-notice';el.className='fx-notice fx-'+(tone||'call');
  el.setAttribute('role','status');el.setAttribute('aria-live','polite');
  el.textContent=text;
  document.body.appendChild(el);
  setTimeout(()=>{if(el.parentNode)el.remove();},tone==='flor'||tone==='flor-rival'?FX_FLOR_NOTICE_MS:2800);
}
const FX_CALL_TEXT={truco:'Truco',envido:'Envido',flor:'Flor'};
// O adversário cantou (ou subiu) e a resposta é tua: som, vibração e o nome de quem cantou.
// opts.sound = false quando o ponto de chamada já toca o som do canto (contra a máquina).
function fxOpponentCall(kind,name,opts){
  if(!fxOn())return;
  const who=(typeof name==='string'&&name.trim())?name.trim():'O adversário';
  if(!opts||opts.sound!==false){
    try{if(kind==='flor')SFX.florRival();else if(SFX[kind])SFX[kind]();}catch(e){}
  }
  fxVibrate(kind);
  const label=FX_CALL_TEXT[kind]||'';
  // Flor do adversário: o mesmo verso fixo de quem canta, com o nome dele (e o som e o tom de aviso de rival).
  // opts.raise: aumento da Flor (Contra-Flor...): aviso comum com o nome do canto, sem o verso nem o áudio.
  const raise=kind==='flor'&&opts&&typeof opts.raise==='string'&&opts.raise?opts.raise:'';
  if(raise){fxNotice(`${who} cantou ${raise}!`,'call');return;}
  fxNotice(kind==='flor'?`${who}: ${FX_FLOR_VERSE}`:`${who} cantou ${label}!`,kind==='flor'?'flor-rival':'call');
  if(kind==='flor')fxPlayFlorAudio();
}
// Flor que vale na hora online (o outro lado não tem flor): o servidor manda só flor_resolved com direct, sem
// flor_called (P2-060-18, rodada 3). Quem cantou vem do estado que o servidor manda logo antes do resultado
// (florCaller, papel de cada um). Quem cantou pelo botão já ouviu o próprio verso (fxMyFlorVerse na resposta do
// servidor); o parceiro de equipe não recebe nada, como na Flor negociada. Nas equipes o nome é o da pessoa, nunca o
// da equipe.
function fxOnlineDirectFlor(data,state){
  if(!fxOn()||!data||data.direct!==true||!state)return false;
  if(!fxFlorOnlineLive(data))return false; // evento tardio, depois da saída da mesa
  if(data.roomCode&&state.roomCode&&data.roomCode!==state.roomCode)return false;
  if(Boolean(data.teamGame)!==Boolean(state.isTeamGame))return false;
  const caller=state.florCaller;
  if(!caller||!(state.florChain||[]).length||caller===state.myRole)return false;
  let name='';
  if(state.isTeamGame){
    if(!state.teams||!state.team||!state.teams[caller]||state.teams[caller]===state.team)return false;
    const part=Array.isArray(state.participants)?state.participants.find(p=>p&&p.role===caller):null;
    name=(state.names&&state.names[caller])||(part&&part.userName)||'';
  }else{
    name=data.winnerName||state.opponentName||'';
  }
  fxOpponentCall('flor',name);
  return true;
}
// Quem corre: som próprio e, se foi o adversário, o aviso com o nome.
function fxFold(byMe,name){
  if(!fxOn())return;
  try{SFX.fold();}catch(e){}
  if(!byMe){
    fxVibrate('fold');
    const who=(typeof name==='string'&&name.trim())?name.trim():'O adversário';
    fxNotice(`${who} correu!`,'fold');
  }
}
// Quando eu canto a Flor: o verso fixo (na tela e em áudio).
function fxMyFlorVerse(ctx){
  if(!fxOn())return null;
  // Resposta do servidor que chegou depois da saída da mesa (ou em outra mesa): não canta nem toca nada.
  if(typeof ctx==='string'&&ctx!==fxFlorCtxNow())return null;
  fxNotice(FX_FLOR_VERSE,'flor');
  fxPlayFlorAudio();
  return FX_FLOR_VERSE;
}
// O resultado do Envido, dito pela voz narradora (a manchete escrita já existe nas telas).
function fxEnvidoResult(iWon){
  if(!fxOn()||typeof iWon!=='boolean')return;
  fxNarrate(iWon?'Você ganhou o Envido!':'Você perdeu o Envido.');
}

// Falas gravadas dos cantos (voz grossa, gauchesca): Truco, Quero e retruco, Quero e vale quatro, Quero, Não quero,
// Envido, Real Envido e Falta Envido, ditas quando o jogador, a máquina ou alguém da mesa online canta ou responde.
// Vão atrás do interruptor "Efeitos sonoros". Um único elemento de áudio (só troca o arquivo), para o destravamento
// do iPhone valer para todas as falas. O verso da Flor tem prioridade: com ele tocando ou esperando, a fala não sai,
// e quando ele começa a fala em curso é cortada. A narração (resultado do Envido) espera a fala acabar.
const FX_VOICE_FILES={truco:'/audio/voz-truco.mp3',quero_retruco:'/audio/voz-quero-retruco.mp3',quero_vale4:'/audio/voz-quero-vale-quatro.mp3',
  quero:'/audio/voz-quero.mp3',nao_quero:'/audio/voz-nao-quero.mp3',envido:'/audio/voz-envido.mp3',
  real_envido:'/audio/voz-real-envido.mp3',falta_envido:'/audio/voz-falta-envido.mp3'};
// Texto do aviso de voz do servidor (onlineVoiceText) -> fala gravada. O que não está aqui (Retruco e Vale Quatro
// cantados sem o Quero, cantos da Flor) segue como antes, na voz do navegador.
const FX_VOICE_BY_CUE={'Truco':'truco','Quero e Retruco':'quero_retruco','Quero e Vale Quatro':'quero_vale4','Quero':'quero',
  'Não quero':'nao_quero','Envido':'envido','Real Envido':'real_envido','Falta Envido':'falta_envido'};
// Canto de Envido contra a máquina -> fala (o Envido-Envido é dito "Envido", como no aviso do online).
const FX_VOICE_BY_ENVIDO={envido:'envido',envido2:'envido',real_envido:'real_envido',falta_envido:'falta_envido'};
// Toque (dedo ou caneta: pointerup) e botão do mouse (mousedown): eventos que o navegador aceita como gesto do jogador.
// Ouvidos na janela (fase de captura), separados dos ouvintes do verso da Flor, que ficam no documento.
const FX_VOICE_UNLOCK_EVENTS=['pointerup','mousedown'];
const FX_VOICE_UNLOCK_MAX_MS=3000; // destravamento sem resposta nesse prazo é dado como recusado (o próximo toque tenta de novo)
const FX_VOICE_MAX_MS=5000; // teto: passou disso a fala é cortada e a narração que esperava é liberada
let fxVoiceAudio=null,fxVoiceToken=0,fxVoicePlaying=false,fxVoiceTimer=null,fxVoicePendingNarration=null,
  fxVoiceUnlockState='none',fxVoiceUnlockHandler=null,fxVoiceUnlockGen=0,fxVoiceUnlockTimer=null,
  fxVoiceCtxKey=null; // contexto (mesa e conta) a que as falas em curso pertencem; só uma mudança real dele corta o áudio
function fxVoiceEl(){
  if(fxVoiceAudio)return fxVoiceAudio;
  const AudioCtor=typeof window!=='undefined'?window.Audio:null;
  if(typeof AudioCtor!=='function')return null;
  const a=new AudioCtor(FX_VOICE_FILES.truco);
  try{a.preload='auto';}catch(e){}
  a.onended=()=>{if(fxVoicePlaying&&a.ended===true)fxVoiceEnd();};
  a.onerror=()=>{if(fxVoicePlaying&&a.error)fxVoiceEnd();};
  fxVoiceAudio=a;
  return a;
}
function fxVoiceIsPlaying(){return fxVoicePlaying;}
// A fala acabou, falhou ou bateu no teto: a narração que esperou fala agora (se não ficou velha).
function fxVoiceEnd(){
  if(fxVoiceTimer){clearTimeout(fxVoiceTimer);fxVoiceTimer=null;}
  fxVoicePlaying=false;
  const n=fxVoicePendingNarration;fxVoicePendingNarration=null;
  if(n&&Date.now()-n.at<=FX_FLOR_NARRATION_STALE_MS)fxNarrate(n.text);
}
// Para a fala já (efeitos desligados, saída da mesa, verso da Flor começando): nada dela toca nem fala depois.
// Cancela o destravamento em andamento (se houver) e o prazo de 3 s dele: nenhum temporizador sobra.
function fxVoiceUnlockCancel(){
  if(fxVoiceUnlockTimer){clearTimeout(fxVoiceUnlockTimer);fxVoiceUnlockTimer=null;}
  if(fxVoiceUnlockState==='pending'){fxVoiceUnlockState='none';fxVoiceUnlockGen++;}
}
function fxVoiceStop(){
  fxVoiceToken++;
  if(fxVoiceTimer){clearTimeout(fxVoiceTimer);fxVoiceTimer=null;}
  fxVoicePendingNarration=null;
  fxVoiceUnlockCancel();
  try{if(fxVoiceAudio&&!fxVoiceAudio.paused)fxVoiceAudio.pause();}catch(e){}
  try{if(fxVoiceAudio)fxVoiceAudio.muted=false;}catch(e){}
  fxVoicePlaying=false;
}
// Toca a fala gravada de um canto. Devolve true quando a fala foi posta para tocar (quem chama não repete o mesmo
// canto na voz do navegador). Uma fala nova corta a anterior.
function fxCallVoice(key){
  if(!fxOn())return false;
  const src=typeof key==='string'?FX_VOICE_FILES[key]:'';
  if(typeof src!=='string'||!src)return false;
  if(fxFlorPlaying||fxFlorWaiting)return false;
  const a=fxVoiceEl();
  if(!a)return false;
  const token=++fxVoiceToken;
  if(fxVoiceTimer){clearTimeout(fxVoiceTimer);fxVoiceTimer=null;}
  fxVoiceUnlockCancel(); // a fala de verdade confirma o destravamento por ele
  try{if(!a.paused)a.pause();}catch(e){}
  try{a.src=src;a.muted=false;a.currentTime=0;}catch(e){}
  fxVoicePlaying=true;
  fxVoiceTimer=setTimeout(()=>{if(token===fxVoiceToken){fxVoiceToken++;try{if(!a.paused)a.pause();}catch(e){}fxVoiceEnd();}},FX_VOICE_MAX_MS); // o teto invalida o play() que ainda não respondeu
  // Frase de personagem falando agora é cortada, como no verso da Flor (a narração dos efeitos nunca é cortada).
  try{if(window.speechSynthesis&&!fxNarrating())window.speechSynthesis.cancel();}catch(e){}
  let p;
  try{p=a.play();}catch(e){if(token===fxVoiceToken)fxVoiceEnd();return false;}
  if(p&&typeof p.then==='function'){
    p.then(()=>{if(token===fxVoiceToken)fxVoiceMarkUnlocked();},()=>{if(token===fxVoiceToken)fxVoiceEnd();});
  }
  return true;
}
function fxEnvidoVoice(action){return fxCallVoice(FX_VOICE_BY_ENVIDO[action]||'');}
function fxVoiceMarkUnlocked(){
  fxVoiceUnlockState='done';
  try{
    if(fxVoiceUnlockHandler&&typeof window!=='undefined'&&typeof window.removeEventListener==='function'){
      FX_VOICE_UNLOCK_EVENTS.forEach(ev=>window.removeEventListener(ev,fxVoiceUnlockHandler,true));
    }
  }catch(e){}
  fxVoiceUnlockHandler=null;
}
// Destrava o elemento num toque do jogador (Safari/iOS): um play() mudo, pausado em seguida. A fala da máquina e a
// do adversário online chegam sem toque, então sem isto o iPhone não as deixaria tocar. Só começa com o elemento
// livre e com os efeitos ligados; se uma fala de verdade começar antes da resposta, a resposta não mexe em nada.
function fxVoiceUnlock(){
  if(fxVoiceUnlockState!=='none'||fxVoicePlaying||!fxOn())return;
  const a=fxVoiceEl();
  if(!a)return;
  fxVoiceUnlockState='pending';
  const mine=fxVoiceToken,gen=++fxVoiceUnlockGen;
  const settle=ok=>{
    if(gen===fxVoiceUnlockGen&&fxVoiceUnlockTimer){clearTimeout(fxVoiceUnlockTimer);fxVoiceUnlockTimer=null;}
    if(gen!==fxVoiceUnlockGen||mine!==fxVoiceToken||fxVoicePlaying||fxVoiceUnlockState!=='pending')return;
    try{a.pause();a.currentTime=0;}catch(e){}
    try{a.muted=false;}catch(e){}
    if(ok)fxVoiceMarkUnlocked();else fxVoiceUnlockState='none';
  };
  let p;
  try{a.muted=true;p=a.play();}catch(e){try{a.muted=false;}catch(e2){}fxVoiceUnlockState='none';return;}
  if(p&&typeof p.then==='function'){
    p.then(()=>settle(true),()=>settle(false));
    // Promessa que nunca responde: passado o prazo, o destravamento volta a "não feito" e a resposta tardia não vale mais.
    fxVoiceUnlockTimer=setTimeout(()=>{
      fxVoiceUnlockTimer=null;
      if(gen!==fxVoiceUnlockGen||fxVoiceUnlockState!=='pending')return;
      fxVoiceUnlockGen++;fxVoiceUnlockState='none';
      if(!fxVoicePlaying){try{a.pause();a.currentTime=0;}catch(e){}try{a.muted=false;}catch(e){}}
    },FX_VOICE_UNLOCK_MAX_MS);
  }else settle(true);
}
function fxVoiceInstallUnlock(){
  try{
    if(typeof window==='undefined'||typeof window.addEventListener!=='function')return;
    fxVoiceUnlockHandler=()=>fxVoiceUnlock();
    FX_VOICE_UNLOCK_EVENTS.forEach(ev=>window.addEventListener(ev,fxVoiceUnlockHandler,true));
  }catch(e){}
}
fxVoiceInstallUnlock();

// Interruptor "Efeitos sonoros" desligado: corta já o que estava em andamento (sons agendados, voz narradora,
// vibração, aviso na tela e distribuição lenta). Chamado por saveCfg.
function fxEffectsOff(){
  try{if(SFX&&typeof SFX.hush==='function')SFX.hush();}catch(e){}
  try{if(fxUtter&&window.speechSynthesis){window.speechSynthesis.cancel();}fxUtter=null;}catch(e){}
  fxFlorAudioStop();
  fxVoiceStop();
  try{if(typeof navigator!=='undefined'&&typeof navigator.vibrate==='function')navigator.vibrate(0);}catch(e){}
  try{const n=document.getElementById('fx-notice');if(n)n.remove();}catch(e){}
  fxDealCancel();
}

// Duplas e trios: o resultado do Envido do ponto de vista da minha equipe. O servidor manda "Equipe A" ou "Equipe B"
// (não há identificador da equipe no evento): só narra quando o vencedor é exatamente uma das duas; um nome
// inesperado, ou a minha equipe desconhecida, não vira "perdeu" (fica sem narração).
function fxTeamEnvidoResult(data){
  const team=sioGameState&&sioGameState.team;
  if((team!=='A'&&team!=='B')||!data||typeof data.winnerName!=='string')return;
  const mine='Equipe '+team,other='Equipe '+(team==='A'?'B':'A');
  if(data.winnerName===mine)fxEnvidoResult(true);
  else if(data.winnerName===other)fxEnvidoResult(false);
}

// Distribuição das cartas, uma a uma, em todas as modalidades (contra a máquina, 1×1, duplas e trios online).
// Cada carta aparece no seu tempo (a do adversário, a minha, a do adversário...). Regras:
//  - é um efeito atrás do interruptor "Efeitos sonoros": desligado, as cartas aparecem de uma vez, como antes;
//  - enquanto dura, as jogadas e os cantos ficam travados (stepPending contra a máquina; fxDealLocked online);
//  - cada distribuição tem um número que só cresce (FX_DEAL_SEQ) e guarda quem é a partida e a mão (same): uma
//    mão ou mesa diferente cancela a anterior, apaga os temporizadores e mostra todas as cartas de volta;
//  - uma tela redesenhada no meio da distribuição esconde só as cartas que ainda não chegaram e mostra as que já chegaram.
const FX_DEAL_STEP_MS=600;        // contra a máquina: o relógio da jogada só começa depois da última carta
const FX_DEAL_STEP_ONLINE_MS=400; // online: o relógio é do servidor e não espera; ritmo menor para custar pouco do prazo
const FX_DEAL_TAIL_MS=400;        // a última carta ainda voa um pouco depois de aparecer
const FX_DEAL_FRESH_MS=1000;      // online: só se o servidor deu a mão há no máximo isto (depois, as cartas aparecem de uma vez)
let FX_DEAL=null;
let FX_DEAL_SEQ=0;
// Uma distribuição é um plano: boxes {lado: () => elemento com as cartas} e order [[lado, índice], ...] na ordem em que
// chegam. Contra a máquina e no 1×1 os lados são 'me' e 'opp'; nas duplas e trios, 'me' e um lado por assento ('seat:p3').
function fxDealTime(side,i){return FX_DEAL.t0+150+FX_DEAL.slot[side+':'+i]*FX_DEAL.step;}
function fxDealEnd(){return FX_DEAL.t0+150+(FX_DEAL.order.length-1)*FX_DEAL.step+FX_DEAL_TAIL_MS;}
function fxDealBox(side){const get=FX_DEAL&&FX_DEAL.boxes[side];return get?get():null;}
function fxDealAlive(){try{return !!FX_DEAL&&!!FX_DEAL.same();}catch(e){return false;}}
// Enquanto as cartas chegam, jogar e cantar esperam (devolve true).
function fxDealLocked(){return !!FX_DEAL&&Date.now()<fxDealEnd()&&fxDealAlive();}
function fxDealCancel(){
  const d=FX_DEAL;FX_DEAL=null;
  if(!d)return;
  try{
    d.timers.forEach(id=>clearTimeout(id));
    d.anims.forEach(a=>{try{a.cancel();}catch(e){}}); // carta que já estava voando para na hora
    for(const side of Object.keys(d.boxes)){
      const box=d.boxes[side]();
      if(box)Array.from(box.children).forEach(el=>{el.style.visibility='';});
    }
    document.querySelectorAll('.deck-pile').forEach(el=>el.remove());
    ['game','online-game'].forEach(id=>{const e=document.getElementById(id);if(e)e.classList.remove('fx-dealing');});
  }catch(e){}
}
// side omitido: todos os lados da distribuição (a tela das duplas e trios tem um lado por assento).
function fxDealApply(side){
  if(!FX_DEAL)return;
  if(Date.now()>=fxDealEnd()||!fxDealAlive()){fxDealCancel();return;}
  const now=Date.now();
  for(const sd of (side?[side]:Object.keys(FX_DEAL.boxes))){
    const box=fxDealBox(sd);if(!box)continue;
    Array.from(box.children).forEach((el,i)=>{
      if(FX_DEAL.slot[sd+':'+i]===undefined)return;
      el.style.visibility=now<fxDealTime(sd,i)?'hidden':'';
    });
  }
}
function fxDealReveal(token,side,i){
  if(!FX_DEAL||FX_DEAL.token!==token)return;
  if(!fxDealAlive()){fxDealCancel();return;}
  const box=fxDealBox(side);const el=box&&box.children[i];
  if(!el)return;
  el.style.visibility='';
  try{SFX.card();}catch(e){}
  if(fxReduceMotion()||typeof el.animate!=='function')return;
  const from=document.querySelector(FX_DEAL.origin);
  if(!from)return;
  const a=from.getBoundingClientRect(),b=el.getBoundingClientRect();
  const dx=(a.left+a.width/2)-(b.left+b.width/2),dy=(a.top+a.height/2)-(b.top+b.height/2);
  const anim=el.animate([{transform:`translate(${dx}px,${dy}px) scale(.55) rotate(-10deg)`,opacity:.15},{transform:'none',opacity:1}],{duration:380,easing:'cubic-bezier(.2,.8,.3,1)'});
  if(anim)FX_DEAL.anims.push(anim);
}
function fxDealFinish(token){
  if(!FX_DEAL||FX_DEAL.token!==token)return;
  fxDealCancel();
}
// ids: {me, opp} (ids das duas mãos) e count cartas cada, intercaladas (adversário, eu, adversário...); ou opts.plan
// ({boxes, order}) para outro desenho. same(): ainda é a mesma partida e mão. opts: {step, screen}.
// Devolve quanto dura (ms) até a última carta chegar (0 com os efeitos desligados).
function fxDealBegin(ids,origin,count,same,opts){
  fxDealCancel();
  if(!fxOn())return 0;
  try{
    const o=opts||{};
    let plan=o.plan;
    if(!plan){
      plan={boxes:{me:()=>document.getElementById(ids.me),opp:()=>document.getElementById(ids.opp)},order:[]};
      for(let i=0;i<count;i++)plan.order.push(['opp',i],['me',i]);
    }
    if(!plan.order.length)return 0;
    const token=++FX_DEAL_SEQ;
    const slot={};
    plan.order.forEach(([sd,i],k)=>{slot[sd+':'+i]=k;});
    const d={token,t0:Date.now(),boxes:plan.boxes,order:plan.order,slot,origin,step:o.step||FX_DEAL_STEP_MS,
      same:typeof same==='function'?same:()=>true,timers:[],anims:[]};
    FX_DEAL=d;
    plan.order.forEach(([sd,i])=>{
      d.timers.push(setTimeout(()=>fxDealReveal(token,sd,i),Math.max(0,fxDealTime(sd,i)-Date.now())));
    });
    const end=fxDealEnd();
    d.timers.push(setTimeout(()=>fxDealFinish(token),Math.max(0,end-Date.now())));
    const scr=o.screen&&document.getElementById(o.screen);
    if(scr)scr.classList.add('fx-dealing');
    return end-d.t0;
  }catch(e){fxDealCancel();return 0;}
}
// Online: a identidade da mão, vinda só do que o servidor já manda (não há número da mão no protocolo): a mesa,
// o placar, quem é o mão, a vira e as três cartas. Sempre calculada do estado como o servidor o manda (sioGameState),
// nunca do estado já adaptado para a tela das duplas (placar A/B virado em p1/p2).
function fxOnlineHandKey(state){
  const ids=((state&&state.myHand)||[]).map(c=>c.id).sort().join(',');
  const vira=state&&state.vira?(state.vira.id||String(state.vira.rank)+String(state.vira.suit)):'';
  return [String(state&&state.roomCode||''),JSON.stringify(state&&state.score||null),String(state&&(state.handMano||state.mano)||''),vira,ids].join('|');
}
// A mão ainda não começou: ninguém jogou nem cantou (mesa vazia, nenhuma vaza, ninguém jogou a primeira carta).
function fxOnlineUntouched(state){
  if(!state||state.phase!=='playing')return false;
  if(!Array.isArray(state.table)||state.table.length!==0)return false;
  if(!Array.isArray(state.roundWins)||state.roundWins.length||state.lastTrick)return false;
  if(state.playedFirst&&Object.values(state.playedFirst).some(Boolean))return false;
  if((state.trucoLevel||1)>1||(state.envidoChain||[]).length||(state.florChain||[]).length||state.envidoResolved)return false;
  return true;
}
// Mão recém-dada: três cartas para cada um e o relógio do servidor no começo (dado ausente ou inválido = não é).
function fxOnlineFresh(state){
  if(!fxOnlineUntouched(state))return false;
  if(!Array.isArray(state.myHand)||state.myHand.length!==3)return false;
  const total=Number(state.turnTimeoutMs),left=Number(state.turnTimeLeftMs);
  if(!(total>0)||!Number.isFinite(left)||left<0||left>total||total-left>FX_DEAL_FRESH_MS)return false;
  if(state.isTeamGame){
    const counts=state.cardCounts,ps=state.participants;
    if(!counts||!Array.isArray(ps)||!ps.length)return false;
    return ps.every(p=>Number(counts[p.role])===3);
  }
  return Number(state.opponentCardCount)===3;
}
// Duplas e trios: as cartas de cada assento (uma carta por vez, de assento em assento) e as minhas. Os versos dos
// outros assentos moram em .og-seat-backs, dentro do assento.
function fxTeamDealPlan(state){
  const ps=state.participants.slice().sort((a,b)=>a.seat-b.seat);
  const boxes={me:()=>document.getElementById('og-my-hand')},order=[];
  for(let i=0;i<3;i++)for(const p of ps){
    const mine=p.role===state.myRole,side=mine?'me':'seat:'+p.role;
    if(!mine&&!boxes[side])boxes[side]=()=>document.querySelector('#og-team-seats .og-seat[data-seat="'+p.role+'"] .og-seat-backs');
    order.push([side,i]);
  }
  return {boxes,order};
}
// state: o estado como o servidor manda. Uma mão que acabou de ser dada dispara a distribuição uma vez; voltar à mesa
// depois (reconexão, outra aba) mostra a situação de agora, sem refazer a distribuição.
let fxOnlineDealt=null;
function fxOnlineDealCheck(state){
  try{
    if(!fxOnlineFresh(state))return;
    const key=fxOnlineHandKey(state);
    if(fxOnlineDealt===key)return;
    fxOnlineDealt=key;
    const same=()=>!!sioGameState&&fxOnlineUntouched(sioGameState)&&fxOnlineHandKey(sioGameState)===key;
    if(state.isTeamGame){
      const plan=fxTeamDealPlan(state);
      const step=Math.max(100,Math.min(FX_DEAL_STEP_ONLINE_MS,Math.floor(2000/plan.order.length)));
      fxDealBegin(null,'#online-game .og-mesa',3,same,{plan,step,screen:'online-game'});
    }else{
      fxDealBegin({me:'og-my-hand',opp:'og-opp-hand'},'#online-game .og-mesa',3,same,{step:FX_DEAL_STEP_ONLINE_MS,screen:'online-game'});
    }
  }catch(e){}
}

// AI speed multiplier
function aiDelay(base){const spd=(CFG&&CFG.speed)||2;return base*[0.5,1,1.6][spd-1];}

// ══════════════════════════════════════════════════════════════
//  AMBIENT SOUND
// ══════════════════════════════════════════════════════════════
let ambCtx=null,ambNodes=[];
function startAmbient(){
  if(ambCtx)return;
  try{
    ambCtx=new (window.AudioContext||window.webkitAudioContext)();
    // Wind: filtered noise
    const buf=ambCtx.createBuffer(1,ambCtx.sampleRate*4,ambCtx.sampleRate);
    const d=buf.getChannelData(0);for(let i=0;i<d.length;i++)d[i]=Math.random()*2-1;
    const src=ambCtx.createBufferSource();src.buffer=buf;src.loop=true;
    const filt=ambCtx.createBiquadFilter();filt.type='lowpass';filt.frequency.value=400;
    const gain=ambCtx.createGain();gain.gain.value=.04;
    src.connect(filt);filt.connect(gain);gain.connect(ambCtx.destination);
    src.start();ambNodes.push(src,gain);
    // Birds: occasional high chirps
    function bird(){
      if(!CFG.ambient){return;}
      const o=ambCtx.createOscillator(),g=ambCtx.createGain();
      o.connect(g);g.connect(ambCtx.destination);
      o.frequency.value=2400+Math.random()*800;o.type='sine';
      const t=ambCtx.currentTime;
      g.gain.setValueAtTime(0,t);g.gain.linearRampToValueAtTime(.06,t+.05);
      g.gain.exponentialRampToValueAtTime(.001,t+.3);
      o.start(t);o.stop(t+.35);
      setTimeout(bird,2000+Math.random()*5000);
    }
    setTimeout(bird,1500);
  }catch(e){}
}
function stopAmbient(){
  ambNodes.forEach(n=>{try{n.stop?n.stop():n.gain.setValueAtTime(0,ambCtx.currentTime);}catch(e){}});
  ambNodes=[];if(ambCtx){ambCtx.close();ambCtx=null;}
}
function toggleAmbient(){
  CFG.ambient=document.getElementById('cfg-amb').checked;
  if(CFG.ambient)startAmbient();else stopAmbient();
  saveCfg();
}

// ══════════════════════════════════════════════════════════════
//  KEYBOARD SHORTCUTS
// ══════════════════════════════════════════════════════════════
let kbdShown=false;
document.addEventListener('keydown',e=>{
  if(!CFG.kbd)return;
  const tag=document.activeElement.tagName;
  if(tag==='INPUT'||tag==='TEXTAREA')return;
  const scr=document.querySelector('.scr.on');
  if(!scr||scr.id!=='game')return;

  switch(e.key){
    case '1': humanPlayShown(0);break;
    case '2': humanPlayShown(1);break;
    case '3': humanPlayShown(2);break;
    case 't': case 'T': if(TT_G.phase==='playing'&&TT_G.turn==='hu')humanTruco();break;
    case 'e': case 'E':
      if(TT_G.phase==='playing'&&TT_G.turn==='hu')openEnvidoPick();break;
    case 'f': case 'F':
      if(canHumanAnswerEnvidoWithFlor())humanFlor('flor',true);
      else if(canHumanOpenFlor())humanFlor('flor');break;
    case 'Enter':
      // Accept current negotiation
      if(TT_G.phase==='truco_neg'&&TT_G.turn==='hu')acceptTruco();
      else if(TT_G.phase==='envido_neg'&&TT_G.turn==='hu'){resolveEnvido(true);closeModal('m-envido');}
      else if(TT_G.phase==='flor_neg'&&TT_G.turn==='hu'){resolveFlor(true);closeModal('m-flor');}
      break;
    case 'Escape':
      if(TT_G.phase==='truco_neg'&&TT_G.turn==='hu')refuseTruco();
      else if(TT_G.phase==='envido_neg'&&TT_G.turn==='hu'){resolveEnvido(false);closeModal('m-envido');}
      // Flor sozinha não se recusa: resolveFlor(false) não faz nada e fecha o painel só quando resolve.
      else if(TT_G.phase==='flor_neg'&&TT_G.turn==='hu')resolveFlor(false);
      break;
    case '?':
      toggleKbdHint();break;
  }
});

function toggleKbdHint(){
  let el=document.getElementById('kbd-hint');
  if(!el){
    el=document.createElement('div');el.id='kbd-hint';el.className='kbd-hint';
    el.innerHTML=`<strong>Atalhos:</strong><br>
      <kbd>1</kbd><kbd>2</kbd><kbd>3</kbd> Jogar carta &nbsp;
      <kbd>T</kbd> Truco &nbsp; <kbd>E</kbd> Envido &nbsp; <kbd>F</kbd> Flor<br>
      <kbd>Enter</kbd> Quero &nbsp; <kbd>Esc</kbd> Não quero &nbsp; <kbd>?</kbd> Fechar`;
    el.onclick=()=>el.remove();
    document.body.appendChild(el);
  }else{el.remove();}
}

// ══════════════════════════════════════════════════════════════
//  FIRST-PLAY TOOLTIP SYSTEM
// ══════════════════════════════════════════════════════════════
const TIPS=[
  {title:'Suas cartas 🃏',body:'Toque para jogar. As marcadas com ★ são as manilhas — as mais fortes!',target:'p-hand'},
  {title:'Truco! 🔥',body:'Clique aqui para gritar Truco e aumentar os pontos em jogo.',target:'sbtns'},
  {title:'Envido 🎯',body:'Antes da 1ª carta, peça Envido para disputar pontos extras.',target:'sbtns'},
  {title:'Placar 🏆',body:'Primeiro a 18 pontos vence! Acompanhe as rodadas pelos bolinhas acima.',target:'g-mid'},
];
let tipIdx=0;
function showTips(){
  if(TT_P.games>0||localStorage.getItem('truco_tips_done'))return;
  setTimeout(()=>showTip(0),1500);
}
function showTip(idx){
  // Só mostra na tela de jogo
  const gameScr=document.getElementById('game');
  if(!gameScr||!gameScr.classList.contains('on')){hideTips();return;}
  if(idx>=TIPS.length){hideTips();return;}
  tipIdx=idx;
  const tip=TIPS[idx];
  const cont=document.getElementById('first-tip');
  const box=document.getElementById('tip-box');
  if(!cont||!box)return;
  document.getElementById('tip-title').textContent=tip.title;
  document.getElementById('tip-body').textContent=tip.body;
  cont.classList.remove('hidden');
  const target=tip.target?document.getElementById(tip.target):null;
  if(target&&target.offsetWidth>0){
    const rect=target.getBoundingClientRect();
    let top=rect.top-120,left=rect.left;
    if(top<10)top=rect.bottom+12;
    if(top+110>window.innerHeight-10)top=window.innerHeight-120;
    left=Math.max(8,Math.min(left,window.innerWidth-218));
    box.style.cssText='top:'+top+'px;left:'+left+'px;position:fixed;transform:none;pointer-events:all';
    const arrow=document.getElementById('tip-arrow');
    if(arrow){
      arrow.style.top=(top>rect.top?rect.bottom+3:rect.top-17)+'px';
      arrow.style.left=(rect.left+rect.width/2-7)+'px';
      arrow.style.borderTopColor=top<rect.top?'transparent':'var(--gold-bdr)';
      arrow.style.borderBottomColor=top<rect.top?'var(--gold-bdr)':'transparent';
    }
  }else{
    box.style.cssText='top:50%;left:50%;position:fixed;transform:translate(-50%,-50%);pointer-events:all';
  }
}
function nextTip(){tipIdx++;if(tipIdx>=TIPS.length){const el=document.getElementById('first-tip');if(el){el.classList.add('hidden');el.style.display='none';}localStorage.setItem('truco_tips_done','1');return;}showTip(tipIdx);}
function hideTips(){
  const el=document.getElementById('first-tip');
  if(el){el.classList.add('hidden');const b=document.getElementById('tip-box');if(b)b.style.transform='';}
  localStorage.setItem('truco_tips_done','1');
}

// ══════════════════════════════════════════════════════════════
//  MATCH HISTORY
// ══════════════════════════════════════════════════════════════
// Histórico local (partidas contra a IA neste aparelho). Não confundir com
// window.loadHistory(period), que carrega o histórico do servidor na janela da conta.
// Histórico local: só itens que são objetos (descarta null, números, strings, arrays
// e JSON corrompido), para que Histórico e Replay nunca leiam campo de algo que não é partida.
function loadLocalHistory(){try{const h=JSON.parse(localStorage.getItem('truco_hist')||'[]');return Array.isArray(h)?h.filter(x=>x&&typeof x==='object'&&!Array.isArray(x)):[];}catch(e){return[];}}
// ══════════════════════════════════════════════════════════════
//  GAME SAVE / RESTORE
// ══════════════════════════════════════════════════════════════
let _gameStart=0;
// Partida inacabada contra a máquina (PR #62). Decisão do Will (14/12): retomar SÓ a partida avulsa contra a
// máquina, da mesma conta que a jogava, num momento estável da mão: fase de jogo, a vez de alguém que ainda não
// jogou nesta vaza, sem pedido de Truco, Envido ou Flor esperando resposta, sem vaza sendo apurada e sem mão
// encerrando. Torneio, chave, online e quem assiste não são salvos.
// Rodada 3 (parecer do GPT, rodada 2):
// - Uma gravação por conta, na chave truco_save:<id da conta> (P2-062-R2-02): a partida de uma conta nunca apaga,
//   troca nem lê a de outra. Formato: {v:2, owner, gid, tab, ts, elapsed, G}. A chave única das rodadas 1 e 2
//   (truco_save, nunca publicada com partida dentro) é apagada ao abrir.
// - Uma aba por partida (P2-062-R2-01): a aba que joga a partida salva de uma conta segura a trava do navegador
//   (Web Locks, 'truco-cpu-save:<id>') do começo ao fim. Sem a trava, a aba não grava, não apaga e não retoma;
//   a retomada só começa depois de a aba obter a trava e gravar a partida em seu nome. Outra aba da mesma conta
//   que tente retomar, ao mesmo tempo ou depois, não obtém a trava e não retoma. O navegador solta a trava quando a
//   aba fecha ou recarrega. Navegador sem Web Locks: a partida não é salva (nunca há duas abas com a mesma partida).
// - Sessão confirmada (P2-062-R2-03): só grava e só oferece a retomada quando a conta da partida é a que o servidor
//   confirmou (saveLocalUser chama cpuSaveSessionChecked: sessão conferida ao abrir, login, saída).
// - Validação com as regras do próprio jogo (P2-062-R2-04): cpuRoundWinner, handWinner, cpuNextEnvido, cpuNextFlor,
//   cpuEnvidoBet, cpuFlorBet e calcEnvido; nada de uma segunda leitura das regras.
// - Replay reconstruído evento a evento, com tipos e limites (P2-062-R2-05).
// Rodada 4 (parecer do GPT, rodada 3):
// - Se a gravação de antes não puder ser invalidada (o aparelho não deixa apagar nem sobrescrever), a decisão não
//   acontece: a partida para sem efeito e continua salva no ponto de antes (P2-062-R3-01, markAction/cpuSaveHalt).
// - A conta é conferida antes de pegar a trava ou apagar qualquer coisa; a partida espera a sessão confirmada. O
//   aviso de outra aba (evento storage) não vale como confirmação do servidor. Com a conta trocada, a partida da conta
//   anterior para sem pontuar, a trava é solta e nada vai para a outra conta (P2-062-R3-02, cpuSaveIdentityGuard,
//   cpuSaveOwnerStill em markAction, por onde passa também o fim da partida, e saveMatchToServer).
// - A validação recusa Flor de quem não tem Flor, cantores e vencedor do Envido incoerentes com as cartas, e a
//   Contra-Flor e o Resto aceita numa partida em andamento (P2-062-R3-03).
// - Torneio e chave não pegam a trava nem tocam a gravação avulsa; a trava é solta na partida nova, na parada e ao
//   sair da tela do jogo (P3-062-R3-01, P3-062-R3-02).
// Sem voltar atrás numa jogada: toda decisão aceita (markAction) apaga a gravação desta partida ANTES de qualquer
// efeito (estatística, pontos, cartas), e a nova só é gravada depois, quando o estado volta a ser estável. Se a
// gravação nova falhar (armazenamento cheio), não sobra a velha; se nem a velha puder sair, a decisão não acontece. Recarregar no meio de um pedido ou da apuração de
// uma vaza perde a partida, em vez de repetir a decisão ou contá-la duas vezes.
// Integridade, não segredo: como o perfil (truco_P5), a gravação fica no aparelho de quem joga. A validação existe
// para que uma gravação corrompida, de outra versão ou de outra conta nunca entre no jogo.
const CPU_SAVE_TTL=3600000;
const CPU_SAVE_KEY='truco_save:';
const CPU_SAVE_MAX_CHARS=200000;            // texto maior que isto não é lido (P3-062-R2-02)
const CPU_SAVE_ELAPSED_MAX=7*24*3600000;    // tempo de jogo acima disto é gravação adulterada
const CPU_SAVE_REPLAY_MAX=300;
const CPU_SAVE_UNREADABLE={unreadable:true}; // o aparelho não deixou ler (P3-062-R2-01); comparado só por identidade
let CPU_SAVE_BROKEN=false;   // o aparelho não deixou apagar nem invalidar uma gravação: esta página não grava mais
let CPU_SAVE_SESSION;        // undefined: sessão ainda não conferida; null: sem sessão; texto: conta confirmada
let CPU_SAVE_REQ=0,CPU_SAVE_ASKED=null; // número da última conferência da sessão; conta já perguntada ao servidor (P2-062-R4-01)
let CPU_SAVE_LOADED=false,CPU_SAVE_OFFERED=false;
const CPU_SAVE_LOCK={owner:null,gid:null,release:null,done:null}; // a trava que esta aba segura
// Identidade desta aba (fica na gravação: quem gravou).
function cpuSaveTab(){return cpuSaveTab.id||(cpuSaveTab.id=cpuSaveNewId());}
function cpuSaveNewId(){
  try{if(typeof crypto!=='undefined'&&typeof crypto.randomUUID==='function')return crypto.randomUUID();}catch(e){}
  return Date.now().toString(36)+'-'+Math.random().toString(36).slice(2,10)+Math.random().toString(36).slice(2,10);
}
// Id de conta aceito no nome da chave e da trava.
function cpuSaveOwnerOk(id){return typeof id==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(id);}
// A conta deste aparelho agora (id como texto), ou null sem conta.
function cpuSaveUser(){
  try{
    const u=JSON.parse(localStorage.getItem('truco_local_user')||'null');
    const id=u&&typeof u==='object'&&u.id!=null&&u.id!==''?String(u.id):null;
    return cpuSaveOwnerOk(id)?id:null;
  }catch(e){return null;}
}
function cpuSaveKey(owner){return CPU_SAVE_KEY+owner;}
// A gravação da conta como está no aparelho: null se não há; {} se não é um objeto JSON (para ser descartada);
// CPU_SAVE_UNREADABLE se o aparelho não deixou ler (nem "não há" nem "há": quem chama não grava nem oferece).
function cpuSaveRead(owner){
  let s=null;try{s=localStorage.getItem(cpuSaveKey(owner));}catch(e){return CPU_SAVE_UNREADABLE;}
  if(s===null||s===undefined)return null;
  if(typeof s!=='string'||s.length>CPU_SAVE_MAX_CHARS)return {};
  try{const o=JSON.parse(s);return o&&typeof o==='object'&&!Array.isArray(o)?o:{};}catch(e){return {};}
}
// Apaga a gravação da conta. Confere que sumiu; se o aparelho não deixou, grava por cima uma gravação morta (que a
// validação descarta); se nem isso, esta página para de gravar (P3-062-R2-01). Devolve se a gravação deixou de valer.
function cpuSaveRemove(owner){
  const k=cpuSaveKey(owner);
  try{localStorage.removeItem(k);if(localStorage.getItem(k)===null)return true;}catch(e){}
  try{const dead='{"v":2,"dead":true}';localStorage.setItem(k,dead);if(localStorage.getItem(k)===dead)return true;}catch(e){}
  CPU_SAVE_BROKEN=true;
  console.error('[Partida salva] o aparelho não deixou apagar a gravação; esta página não grava mais partidas');
  return false;
}
// ── A trava da conta (Web Locks): uma aba por partida salva ──
function cpuSaveLocks(){
  try{const l=typeof navigator!=='undefined'&&navigator&&navigator.locks;return l&&typeof l.request==='function'?l:null;}
  catch(e){return null;}
}
// Esta aba segura a trava da conta para esta partida.
function cpuSaveHolds(G){return !!(G&&CPU_SAVE_LOCK.release&&CPU_SAVE_LOCK.gid===G._gid&&CPU_SAVE_LOCK.owner===G._owner);}
function cpuSaveRelease(){
  const r=CPU_SAVE_LOCK.release;
  CPU_SAVE_LOCK.release=null;CPU_SAVE_LOCK.gid=null;CPU_SAVE_LOCK.owner=null;
  if(r)r();
}
// Pede a trava da conta para a partida gid, sem esperar na fila (ifAvailable): se outra aba a tem, devolve false.
// Antes, solta a que esta aba tiver e espera o navegador liberá-la. wanted() diz, quando a trava chega, se ainda é
// para ficar com ela. Devolve Promise<boolean>.
function cpuSaveAcquire(owner,gid,wanted){
  const prev=CPU_SAVE_LOCK.done;
  cpuSaveRelease();
  const locks=cpuSaveLocks();
  if(!locks||!cpuSaveOwnerOk(owner)||typeof gid!=='string')return Promise.resolve(false);
  return Promise.resolve(prev).catch(()=>{}).then(()=>new Promise(res=>{
    let done;
    try{
      done=locks.request('truco-cpu-save:'+owner,{ifAvailable:true},lock=>{
        if(!lock||CPU_SAVE_LOCK.release||!wanted()){res(false);return;}
        return new Promise(release=>{CPU_SAVE_LOCK.owner=owner;CPU_SAVE_LOCK.gid=gid;CPU_SAVE_LOCK.release=release;res(true);});
      });
    }catch(e){res(false);return;}
    CPU_SAVE_LOCK.done=Promise.resolve(done).catch(()=>{});
    CPU_SAVE_LOCK.done.then(()=>res(false));
  }));
}
// Partida nova (startGame): pede a trava da conta. Com ela, a gravação velha da conta (partida abandonada) dá lugar
// a esta: uma partida salva por conta. Sem ela (a conta joga uma partida salva em outra aba), esta não é gravada.
// Só com a conta da partida confirmada pelo servidor (P2-062-R3-02): com a sessão ainda sendo conferida, o pedido
// espera a confirmação (cpuSaveSessionChecked); com outra conta, não pede. Torneio, chave, online e espectador
// ficam de fora antes de qualquer trava ou remoção (P3-062-R3-01).
function cpuSaveClaim(G){
  if(!G)return;
  if(TT_G!==G||G._ended||!cpuSaveOwnerOk(G._owner)||!cpuSaveMode(G)){G._claiming=false;return;}
  if(CPU_SAVE_SESSION===undefined){G._claiming=false;G._claimWait=true;return;}
  G._claimWait=false;
  if(G._owner!==CPU_SAVE_SESSION){G._claiming=false;return;}
  // P3-062-R4-01: _claiming vale do pedido até a trava chegar (ou ser recusada); cpuSaveLeft o cancela nesse intervalo.
  G._claiming=true;
  cpuSaveAcquire(G._owner,G._gid,()=>TT_G===G&&!G._ended&&G.phase!=='game_over'&&G._owner===CPU_SAVE_SESSION&&cpuSaveMode(G)).then(ok=>{
    G._claiming=false;
    if(!ok)return;
    if(TT_G!==G||G._ended){if(cpuSaveHolds(G))cpuSaveRelease();return;}
    const cur=cpuSaveRead(G._owner);
    if(cur!==null&&!(cur&&cur.gid===G._gid))cpuSaveRemove(G._owner);
    saveGameState();
  });
}
// Só a partida avulsa contra a máquina, começada por esta conta, com a sessão dela confirmada, com a trava da conta
// nesta aba e ainda em andamento.
function cpuSaveEligible(G){
  return !!(G&&G.char&&typeof G._gid==='string'&&cpuSaveOwnerOk(G._owner)&&G._owner===cpuSaveUser()
    &&G._owner===CPU_SAVE_SESSION&&cpuSaveHolds(G)&&!CPU_SAVE_BROKEN
    &&cpuSaveMode(G)&&!G._ended&&G.phase!=='game_over');
}
// O modo de jogo que se salva: a partida avulsa contra a máquina (nem online, nem espectador, nem torneio, nem chave).
function cpuSaveMode(G){
  return !!(G&&!G.isOnline&&!G.spectating&&!G.tourney&&!(typeof BRACKET!=='undefined'&&BRACKET&&BRACKET.currentMatch));
}
// Momento estável: nada esperando resposta nem passo automático pendente (a distribuição lenta é só animação).
function cpuSaveStable(G){
  if(G.phase!=='playing'||(G.turn!=='hu'&&G.turn!=='ai'))return false;
  if(G._ended||G._handEnding||(G._envResolving&&!G.envRes)||(G._florResolving&&!G.envRes))return false;
  const t=Array.isArray(G.table)?G.table:[];
  if(t.length>1||t.some(x=>!x||x.player===G.turn))return false;
  return Array.isArray(G.rw)&&G.rw.length<=2;
}
// Replay da partida salva, evento a evento, com tipos e limites (P2-062-R2-05). Só os 4 tipos que a partida contra a
// máquina grava; cartas só do baralho do jogo (card(c) devolve a carta canônica ou null); placar inteiro até a meta.
// Usado ao gravar (com as cartas do jogo) e ao retomar (com as do baralho): nada fora disto chega ao replay.
function cpuSaveReplay(events,card,target){
  if(!Array.isArray(events))return[];
  const P=p=>p==='hu'||p==='ai',W=w=>w==='hu'||w==='ai'||w==='draw';
  const int=(v,lo,hi)=>Number.isInteger(v)&&v>=lo&&v<=hi;
  const out=[];
  for(const ev of events.slice(-CPU_SAVE_REPLAY_MAX)){
    if(!ev||typeof ev!=='object'||!ev.data||typeof ev.data!=='object')continue;
    const d=ev.data,sc=ev.score;
    if(!sc||typeof sc!=='object'||!int(sc.hu,0,target)||!int(sc.ai,0,target))continue;
    if(!Number.isFinite(ev.ts)||!int(d.hand,1,100000))continue;
    const rw=Array.isArray(ev.rw)&&ev.rw.length<=3&&ev.rw.every(W)?[...ev.rw]:null;
    if(!rw)continue;
    let data=null;
    if(ev.type==='card_played'){const c=card(d.card);if(P(d.player)&&c)data={player:d.player,card:c,hand:d.hand};}
    else if(ev.type==='round_end'){if(W(d.winner)&&Array.isArray(d.rw)&&d.rw.length<=3&&d.rw.every(W))data={winner:d.winner,rw:[...d.rw],hand:d.hand};}
    else if(ev.type==='hand_end'){if(P(d.winner)&&int(d.pts,0,99))data={winner:d.winner,pts:d.pts,hand:d.hand};}
    else if(ev.type==='showdown'){
      const cs=Array.isArray(d.cards)&&d.cards.length<=3?d.cards.map(card):null;
      if(P(d.who)&&(d.kind==='envido'||d.kind==='flor')&&int(d.points,0,40)&&cs&&cs.every(Boolean))data={who:d.who,kind:d.kind,points:d.points,cards:cs,hand:d.hand};
    }
    if(data)out.push({type:ev.type,data,ts:ev.ts,score:{hu:sc.hu,ai:sc.ai},rw});
  }
  return out;
}
// O que vai para o aparelho: só os campos do jogo (lista fechada). O histórico de textos (HTML) não vai.
function cpuSaveSnapshot(G){
  const card=c=>c&&typeof c==='object'?{id:c.id}:null;
  const cards=a=>(Array.isArray(a)?a:[]).map(card);
  return{
    char:{id:G.char.id},target:G.target,score:{hu:G.score.hu,ai:G.score.ai},
    phase:G.phase,turn:G.turn,mano:G.mano,handMano:G.handMano,handNo:G.handNo,
    pHand:cards(G.pHand),aiHand:cards(G.aiHand),dealt:{hu:cards(G.dealt&&G.dealt.hu),ai:cards(G.dealt&&G.dealt.ai)},
    table:(G.table||[]).map(t=>({player:t.player,card:card(t.card)})),
    rw:[...G.rw],done:(G.done||[]).map(d=>({hu:card(d.hu),ai:card(d.ai),w:d.w})),
    truLvl:G.truLvl,truChal:G.truChal,lastTruChal:G.lastTruChal,_trucoAnswered:G._trucoAnswered,
    envChain:[...(G.envChain||[])],envBet:G.envBet,envChal:G.envChal,lastEnvChal:G.lastEnvChal,envRes:G.envRes,envWinner:G.envWinner,
    _envResolving:!!G._envResolving,_florResolving:!!G._florResolving,
    florChain:[...(G.florChain||[])],flBet:G.flBet,florChal:G.florChal,florSung:{hu:!!(G.florSung&&G.florSung.hu),ai:!!(G.florSung&&G.florSung.ai)},
    trucoPendEnv:!!G.trucoPendEnv,pfirst:{hu:!!(G.pfirst&&G.pfirst.hu),ai:!!(G.pfirst&&G.pfirst.ai)},bluffing:!!G.bluffing,
    showdown:(G.showdown||[]).map(e=>({who:e.who,kind:e.kind,shown:!!e.shown,cards:cards(e.cards)})),
    replay:cpuSaveReplay(G.replay,c=>c&&typeof c==='object'&&typeof c.id==='string'?{id:c.id}:null,G.target),
  };
}
// Grava a partida agora, se ela pode ser retomada e está num momento estável. Devolve se gravou.
function saveGameState(){
  const G=TT_G;
  if(!cpuSaveEligible(G)||!cpuSaveStable(G))return false;
  const cur=cpuSaveRead(G._owner);
  if(cur===CPU_SAVE_UNREADABLE)return false;
  // Defesa além da trava: se a gravação desta partida for de outra aba, esta para (não grava nem joga mais).
  if(cur&&cur.gid===G._gid&&cur.tab!==cpuSaveTab()){cpuSaveSuperseded();return false;}
  return cpuSaveWrite(G,_gameStart);
}
// Escreve a gravação em nome desta aba (a retomada usa direto, antes de pôr a partida em jogo). Falhou: não sobra a velha.
function cpuSaveWrite(G,startedAt){
  const now=Date.now();
  const rec={v:2,owner:G._owner,gid:G._gid,tab:cpuSaveTab(),ts:now,elapsed:Math.max(0,now-(startedAt||now)),G:cpuSaveSnapshot(G)};
  try{localStorage.setItem(cpuSaveKey(G._owner),JSON.stringify(rec));return true;}
  catch(e){cpuSaveRemove(G._owner);return false;}
}
// Gravação adiada para depois da decisão em curso, presa à partida e à decisão (um agendamento de uma decisão
// anterior não grava o estado de outra).
function cpuSaveSchedule(){
  const G=TT_G,gen=G&&G._gen;
  if(!G||typeof G._gid!=='string')return;
  setTimeout(()=>{if(TT_G===G&&TT_G._gen===gen)saveGameState();},0);
}
// Apaga a gravação DESTA partida, só se esta aba segura a trava dela (P2-062-R2-01): nunca a de outra partida, outra
// aba ou outra conta. Uma gravação ilegível da conta também sai (com a trava, ela só pode ser desta conta).
// Devolve se, depois disto, não sobra gravação desta partida que a faça voltar atrás (P2-062-R3-01): true sem trava
// (esta aba nunca gravou esta partida) ou sem gravação; false se havia e o aparelho não deixou invalidá-la.
function cpuSaveDrop(){
  const G=TT_G;
  if(!G||typeof G._gid!=='string'||!cpuSaveHolds(G))return true;
  const cur=cpuSaveRead(G._owner);
  if(cur===null)return true;
  if(cur===CPU_SAVE_UNREADABLE||typeof cur.gid!=='string'||(cur.gid===G._gid&&cur.tab===cpuSaveTab()))return cpuSaveRemove(G._owner);
  return true;
}
// A gravação desta partida aparece em nome de outra aba (não deveria, com a trava): esta para sem pontuar.
function cpuSaveSuperseded(){cpuSaveHalt('Esta partida continuou em outra aba.');}
const CPU_SAVE_MSG_DEVICE='O aparelho não deixou atualizar a partida salva. A partida parou sem contar a última jogada e continua salva para retomar.';
const CPU_SAVE_MSG_ACCOUNT='A conta mudou. A partida da conta anterior parou sem pontuar e continua salva para ela.';
// Para a partida desta aba sem efeito nenhum (sem pontos, sem fim, sem histórico) e solta a trava; a gravação que
// houver fica como está (P2-062-R3-01, P2-062-R3-02, P3-062-R3-02).
function cpuSaveHalt(msg){
  const G=TT_G;
  if(G&&G.char&&!G._ended&&G.phase!=='game_over'){
    G._ended=true;G._gen=Symbol('parada');
    try{stopTimer();}catch(e){}
    for(const id of['m-truco','m-envido','m-flor'])try{closeModal(id);}catch(e){}
    try{toast(msg,'info',6000);}catch(e){}
    try{show('home');}catch(e){}
  }
  cpuSaveRelease();
}
// A partida da aba continua só com a conta que a começou (P2-062-R3-02). Sessão ainda sendo conferida: espera.
// A aba saiu da tela do jogo no meio da partida avulsa: a partida para aqui, sem efeito, e a trava é solta. Só a
// partida que esta aba segura (torneio, chave e online seguem as próprias regras).
// P3-062-R4-01: a partida que ainda espera a trava (sessão sendo conferida, _claimWait, ou trava pedida, _claiming)
// também é abandonada: _ended corta o pedido (wanted() e o retorno da trava olham _ended), então nenhum retorno
// posterior pega a trava nem grava a partida abandonada.
function cpuSaveLeft(){
  const G=TT_G;
  if(!G||G._ended||G.phase==='game_over')return;
  if(!cpuSaveHolds(G)&&!(cpuSaveMode(G)&&(G._claimWait||G._claiming)))return;
  G._ended=true;G._gen=Symbol('saiu');G._claimWait=false;G._claiming=false;
  try{stopTimer();}catch(e){}
  if(cpuSaveHolds(G))cpuSaveRelease();
}
function cpuSaveOwnerStill(G){
  if(!G||typeof G._owner!=='string')return true;
  return cpuSaveUser()===G._owner&&(CPU_SAVE_SESSION===undefined||CPU_SAVE_SESSION===G._owner);
}
function cpuSaveIdentityGuard(){
  const G=TT_G;
  if(G&&G.char&&!G._ended&&G.phase!=='game_over'&&!cpuSaveOwnerStill(G))cpuSaveHalt(CPU_SAVE_MSG_ACCOUNT);
}
// Valida a gravação e monta um estado NOVO só com campos conferidos (nunca Object.assign do que veio do aparelho).
// Devolve {G, elapsed} ou null. As regras são as do jogo (P2-062-R2-04): quem leva cada vaza (cpuRoundWinner), se a
// mão já acabou (handWinner), a ordem dos cantos (cpuNextEnvido, cpuNextFlor), o que vale cada canto (cpuEnvidoBet,
// cpuFlorBet) e os pontos (calcEnvido). Cartas do baralho do jogo, pelo id.
function cpuSaveValidate(rec,now,owner){
  if(!rec||typeof rec!=='object'||rec.v!==2||rec.dead)return null;
  if(typeof rec.gid!=='string'||rec.gid.length<1||rec.gid.length>64)return null;
  if(!cpuSaveOwnerOk(rec.owner)||rec.owner!==owner)return null;
  if(typeof rec.tab!=='string'||rec.tab.length<1||rec.tab.length>64)return null;
  if(!Number.isInteger(rec.elapsed)||rec.elapsed<0||rec.elapsed>CPU_SAVE_ELAPSED_MAX)return null;
  const ts=rec.ts;
  if(!Number.isFinite(ts)||ts>now+60000||now-ts>CPU_SAVE_TTL)return null;
  const S=rec.G;
  if(!S||typeof S!=='object'||Array.isArray(S))return null;
  const P=p=>p==='hu'||p==='ai',optP=p=>p===null||P(p),bool=v=>typeof v==='boolean';
  const int=(v,lo,hi)=>Number.isInteger(v)&&v>=lo&&v<=hi;
  const arr=(a,max)=>Array.isArray(a)&&a.length<=max;
  const ch=S.char&&typeof S.char==='object'?CHARS.find(c=>c.id===S.char.id):null;
  if(!ch||S.target!==TARGET_1v1)return null;
  const target=S.target;
  if(!S.score||!int(S.score.hu,0,target-1)||!int(S.score.ai,0,target-1))return null;
  if(S.phase!=='playing'||!P(S.turn)||!P(S.mano)||!P(S.handMano)||S.mano===S.handMano)return null;
  if(!int(S.handNo,1,100000)||!int(S.truLvl,1,4))return null;
  if(![S.truChal,S.lastTruChal,S.envChal,S.lastEnvChal,S.florChal,S.envWinner].every(optP))return null;
  if(![S.envRes,S._trucoAnswered,S._envResolving,S._florResolving,S.trucoPendEnv,S.bluffing].every(bool))return null;
  for(const k of['florSung','pfirst'])if(!S[k]||typeof S[k]!=='object'||!bool(S[k].hu)||!bool(S[k].ai))return null;
  // Truco: quem canta fica como truChal e lastTruChal ao mesmo tempo; nível 1 é sem Truco. Em jogo, o Truco da
  // máquina já foi respondido (enquanto espera resposta, a fase é truco_neg).
  if(S.truChal!==S.lastTruChal||(S.truLvl===1)!==(S.truChal===null)||!S._trucoAnswered)return null;
  // Envido e Flor: só cantos na ordem das regras da casa (a mesma de cada aumento no jogo), com o valor que o jogo
  // dá a eles; em jogo, um canto feito já foi resolvido.
  if(!arr(S.envChain,4)||!arr(S.florChain,3))return null;
  const ordem=(chain,next)=>chain.every((a,i)=>next(chain.slice(0,i)).includes(a));
  if(!ordem(S.envChain,cpuNextEnvido)||!ordem(S.florChain,cpuNextFlor))return null;
  if(S.envChal!==S.lastEnvChal||(S.envChain.length>0)!==(S.envChal!==null))return null;
  if(S.envChain.includes('falta_envido')?!int(S.envBet,1,target):S.envBet!==cpuEnvidoBet(S.envChain))return null;
  // O valor da Flor é o do último canto (cpuFlorBet). Contra-Flor e o Resto recusada fica -1; aceita, ganha a partida
  // (resolveFlor leva quem venceu à meta), então nunca aparece aceita numa partida em andamento (P2-062-R3-03).
  if(S.flBet!==cpuFlorBet(S.florChain))return null;
  if((S.florChain.length>0)!==(S.florChal!==null))return null;
  if((S.envChain.length>0||S.florChain.length>0||S.florChal!==null)&&!S.envRes)return null;
  if((S._envResolving||S._florResolving)&&!S.envRes)return null;
  // Cartas: do baralho do jogo, pelo id; cada carta uma vez só.
  const deck=new Map(makeDeck().map(c=>[c.id,c]));
  const canon=c=>c&&typeof c==='object'&&typeof c.id==='string'&&deck.has(c.id)?{...deck.get(c.id)}:null;
  const list=(a,max)=>{if(!arr(a,max))return null;const out=a.map(canon);return out.every(Boolean)?out:null;};
  const dealt={hu:list(S.dealt&&S.dealt.hu,3),ai:list(S.dealt&&S.dealt.ai,3)};
  if(!dealt.hu||!dealt.ai||dealt.hu.length!==3||dealt.ai.length!==3)return null;
  if(new Set([...dealt.hu,...dealt.ai].map(c=>c.id)).size!==6)return null;
  // Vazas: cada uma com as duas cartas, o vencedor que as cartas dão, e a mão ainda sem vencedor.
  if(!arr(S.rw,2)||!arr(S.done,2)||S.done.length!==S.rw.length)return null;
  const done=S.done.map((d,i)=>{
    if(!d||typeof d!=='object')return null;
    const hu=canon(d.hu),ai=canon(d.ai);
    return hu&&ai&&d.w===S.rw[i]&&cpuRoundWinner(ai,hu)===d.w?{hu,ai,w:d.w}:null;
  });
  if(!done.every(Boolean)||handWinner(S.rw,S.handMano)!==null)return null;
  if(!arr(S.table,1))return null;
  const table=S.table.map(t=>t&&typeof t==='object'&&P(t.player)&&t.player!==S.turn?{player:t.player,card:canon(t.card)}:null);
  if(!table.every(t=>t&&t.card))return null;
  const pHand=list(S.pHand,3),aiHand=list(S.aiHand,3);
  if(!pHand||!aiHand)return null;
  // As cartas de cada um (na mão, na mesa e nas vazas) são exatamente as 3 que recebeu.
  const same=(a,b)=>a.length===b.length&&a.map(c=>c.id).sort().join()===b.map(c=>c.id).sort().join();
  for(const [who,hand] of[['hu',pHand],['ai',aiHand]]){
    const used=[...hand,...done.map(d=>d[who]),...table.filter(t=>t.player===who).map(t=>t.card)];
    if(!same(used,dealt[who]))return null;
  }
  // Quem já jogou nesta mão (pfirst) é quem tem carta nas vazas ou na mesa.
  for(const who of['hu','ai'])if(S.pfirst[who]!==(done.length>0||table.some(t=>t.player===who)))return null;
  const pc=calcEnvido(dealt.hu),ac=calcEnvido(dealt.ai);
  const envPts={hu:pc.pts,ai:ac.pts},hFlor={hu:pc.hasFlor,ai:ac.hasFlor};
  // Flor (P2-062-R3-03): só canta quem tem Flor nas cartas recebidas. A Flor é de um; a Contra-Flor, de quem
  // respondeu; o Resto, de quem cantou a Flor: com um canto, só quem o fez cantou; com dois ou mais, os dois; e o
  // último canto (florChal) é de quem cantou.
  const sung=['hu','ai'].filter(p=>S.florSung[p]);
  if(sung.some(p=>!hFlor[p]))return null;
  if(sung.length!==Math.min(S.florChain.length,2)||(S.florChal!==null&&!S.florSung[S.florChal]))return null;
  // Envido aceito (P2-062-R3-03): o vencedor é o dos pontos das cartas (empate, quem é mão), como em resolveEnvido;
  // recusado, não tem vencedor de pontos (envWinner fica null).
  const envGanha=envPts.hu>envPts.ai?'hu':envPts.ai>envPts.hu?'ai':S.handMano;
  if(S.envWinner!==null&&!(S.envChain.length>0&&S.envRes&&S.envWinner===envGanha))return null;
  if(!arr(S.showdown,4))return null;
  const showdown=[];
  for(const e of S.showdown){
    if(!e||typeof e!=='object'||!P(e.who)||(e.kind!=='envido'&&e.kind!=='flor')||!bool(e.shown))return null;
    const cs=list(e.cards,3);
    if(!cs||!cs.every(c=>dealt[e.who].some(d=>d.id===c.id)))return null;
    // Cartas mostradas no fim (P2-062-R3-03): Envido só de quem ganhou o Envido aceito; Flor só de quem tem Flor.
    if(e.kind==='envido'?e.who!==S.envWinner:(!hFlor[e.who]||S.florChain.length===0))return null;
    showdown.push({who:e.who,kind:e.kind,points:envPts[e.who],cards:cs,shown:e.shown});
  }
  if(S.envWinner!==null&&showdown.filter(e=>e.kind==='envido').length!==1)return null;
  // Replay: reconstruído evento a evento (cpuSaveReplay); acima do limite, a gravação não é desta versão.
  if(!arr(S.replay,CPU_SAVE_REPLAY_MAX))return null;
  const replay=cpuSaveReplay(S.replay,canon,target);
  return{elapsed:rec.elapsed,G:{
    char:ch,target,score:{hu:S.score.hu,ai:S.score.ai},
    phase:'playing',turn:S.turn,mano:S.mano,handMano:S.handMano,handNo:S.handNo,
    pHand,aiHand,dealt,table,rw:[...S.rw],done,
    truLvl:S.truLvl,truChal:S.truChal,lastTruChal:S.lastTruChal,_trucoAnswered:S._trucoAnswered,
    envChain:[...S.envChain],envBet:S.envBet,envChal:S.envChal,lastEnvChal:S.lastEnvChal,envRes:S.envRes,envWinner:S.envWinner,
    _envResolving:S._envResolving,_florResolving:S._florResolving,
    florChain:[...S.florChain],flBet:S.flBet,florChal:S.florChal,florSung:{hu:S.florSung.hu,ai:S.florSung.ai},
    envPts,hFlor,trucoPendEnv:S.trucoPendEnv,pfirst:{hu:S.pfirst.hu,ai:S.pfirst.ai},bluffing:S.bluffing,
    showdown,replay,hist:[],isOnline:false,
    _owner:rec.owner,_gid:rec.gid,_ended:false,_handEnding:false,_dealUntil:0,_revealWait:0,_gen:Symbol('restaurada'),
  }};
}
// Há uma partida em andamento nesta aba.
function cpuSaveBusy(){return !!(TT_G&&TT_G.char&&!TT_G._ended&&TT_G.phase!=='game_over');}
// A conta confirmada pelo servidor (saveLocalUser). Com a página aberta e a conta confirmada, oferece a retomada.
function cpuSaveSessionChecked(id){
  CPU_SAVE_REQ++;CPU_SAVE_ASKED=null; // uma confirmação nova vale mais que qualquer resposta ainda a caminho
  CPU_SAVE_SESSION=id!=null&&cpuSaveOwnerOk(String(id))?String(id):null;
  cpuSaveIdentityGuard();
  const G=TT_G;
  if(G&&G._claimWait)cpuSaveClaim(G);
  cpuSaveMaybeOffer();
}
// A conta mudou em outra aba (evento do armazenamento, sem resposta do servidor nesta página): não vale como
// confirmação (P2-062-R3-02). Se não é a conta já confirmada aqui, a conta desta página fica por conferir
// (undefined) e o servidor é consultado UMA vez (P2-062-R4-01): a resposta chega por saveLocalUser e confirma a
// sessão; a partida desta conta, nova ou não, segue enquanto isso (o dono é o do aparelho) e não é gravada.
// Saída em outra aba: sem conta, sem consulta.
function cpuSaveSessionLocal(id){
  const v=id!=null&&cpuSaveOwnerOk(String(id))?String(id):null;
  if(v!==null&&v===CPU_SAVE_SESSION)return;
  if(v!==null&&CPU_SAVE_SESSION===undefined&&CPU_SAVE_ASKED===v)return; // já perguntado para esta conta
  CPU_SAVE_REQ++; // a resposta de antes da troca não vale mais
  if(v===null){CPU_SAVE_ASKED=null;CPU_SAVE_SESSION=null;cpuSaveIdentityGuard();return;}
  CPU_SAVE_SESSION=undefined;CPU_SAVE_ASKED=v;
  cpuSaveIdentityGuard();
  cpuSaveRevalidate();
}
// Pergunta ao servidor quem é a conta da sessão e a confirma por saveLocalUser (como o checkSession da abertura).
// Cada pergunta tem um número (CPU_SAVE_REQ): se a conta mudou, ou chegou outra confirmação, depois de feita a
// pergunta, a resposta é descartada. Falha de rede deixa a conta por conferir (a partida não grava); só "sem
// sessão" (UNAUTHORIZED, 401, ou perfil vazio) faz o aparelho sair da conta.
async function cpuSaveRevalidate(){
  const req=++CPU_SAVE_REQ;
  let perfil=null,sabe=false;
  try{perfil=await trpcQuery('localAuth.profile');sabe=true;}
  catch(e){sabe=!!e&&(e.code==='UNAUTHORIZED'||e.httpStatus===401);}
  if(req!==CPU_SAVE_REQ||!sabe)return false;
  try{window.saveLocalUser(perfil&&perfil.id!=null?perfil:null);}catch(e){console.error('[Partida salva]',e);return false;}
  return true;
}
// O pedido da abertura (checkSession) usa o mesmo número: resposta antiga, de antes de uma troca de conta, é descartada.
function cpuSaveCheckBegin(){return ++CPU_SAVE_REQ;}
function cpuSaveCheckCurrent(req){return req===CPU_SAVE_REQ;}
// Oferece a retomada uma vez por página: depois de abrir, com a conta confirmada e sem partida em andamento.
function cpuSaveMaybeOffer(){
  if(!CPU_SAVE_LOADED||CPU_SAVE_OFFERED||typeof CPU_SAVE_SESSION!=='string')return;
  CPU_SAVE_OFFERED=true;
  if(!cpuSaveBusy())checkSavedGame();
}
// Oferece a partida inacabada da conta confirmada. Sem conta, ou com outra conta, não oferece nem apaga (a gravação
// espera a dona). Gravação inválida, vencida ou recusada é apagada. Só retoma com a trava da conta nesta aba e com a
// gravação feita em nome desta aba (P2-062-R2-01); senão, a partida não começa. Devolve Promise<boolean>.
async function checkSavedGame(){
  let user=null;
  try{
    // A chave única das rodadas 1 e 2 (truco_save) não é de conta nenhuma: sai sem ser lida.
    try{if(localStorage.getItem('truco_save')!==null)localStorage.removeItem('truco_save');}catch(e){}
    user=cpuSaveUser();
    if(!user||user!==CPU_SAVE_SESSION||CPU_SAVE_BROKEN||cpuSaveBusy())return false;
    const rec=cpuSaveRead(user);
    if(rec===null||rec===CPU_SAVE_UNREADABLE)return false;
    const st=cpuSaveValidate(rec,Date.now(),user);
    if(!st){
      // Inválida: sai, a não ser que outra aba esteja com a trava (ela pode estar gravando agora).
      if(await cpuSaveAcquire(user,'descarte',()=>true)){
        const cur=cpuSaveRead(user);
        if(cur!==null&&cur!==CPU_SAVE_UNREADABLE&&!cpuSaveValidate(cur,Date.now(),user))cpuSaveRemove(user);
        cpuSaveRelease();
      }
      return false;
    }
    if(!(await cpuSaveAcquire(user,rec.gid,()=>!cpuSaveBusy()&&cpuSaveUser()===user&&CPU_SAVE_SESSION===user))){
      toast('Sua partida inacabada está aberta em outra aba.','info',4000);
      return false;
    }
    if(!confirm(`Partida inacabada encontrada contra ${st.G.char.name}. Continuar?`)){
      const cur=cpuSaveRead(user);if(cur&&cur!==CPU_SAVE_UNREADABLE&&cur.gid===rec.gid)cpuSaveRemove(user);
      cpuSaveRelease();
      return false;
    }
    // Lida de novo depois da pergunta (a conta pode ter mudado; a gravação, sumido ou vencido).
    const again=cpuSaveUser()===user&&CPU_SAVE_SESSION===user&&!cpuSaveBusy()?cpuSaveRead(user):null;
    const st2=again&&again!==CPU_SAVE_UNREADABLE&&again.gid===rec.gid?cpuSaveValidate(again,Date.now(),user):null;
    if(!st2){cpuSaveRelease();toast('A partida mudou e não pôde ser retomada.','info',4000);return false;}
    // A partida passa a ser desta aba: grava em nome dela ANTES de entrar em jogo; se não gravar, não começa.
    const startedAt=Date.now()-st2.elapsed;
    if(!cpuSaveHolds(st2.G)||!cpuSaveWrite(st2.G,startedAt)){
      cpuSaveRelease();toast('Não foi possível retomar a partida neste aparelho.','info',4000);return false;
    }
    stopTimer();clearPtsReveal();
    TT_G=st2.G;
    _gameStart=startedAt; // P3: a duração no histórico conta o tempo jogado antes de recarregar
    const ch=TT_G.char;
    document.getElementById('g-ai-lbl').textContent=ch.name;
    document.getElementById('pr-ai-lbl').textContent=ch.name;
    document.getElementById('fz-ai-lbl').textContent=ch.name;
    document.getElementById('opp-av').innerHTML=charAvatarHTML(ch);
    document.getElementById('opp-name').textContent=ch.name;
    document.getElementById('opp-sb').textContent=(ch.loc?ch.loc+' · ':'')+ch.style;
    addHist('Partida retomada.');
    show('game');
    renderAll();updateManoIndicator();
    setPh(TT_G.turn==='hu'?'▶ Sua vez':'⏳ '+aiName()+' pensa...',TT_G.turn==='hu'?'ph-play':'ph-wait');
    // Só vez de alguém num momento estável: o jogador joga, ou a máquina decide de novo.
    if(TT_G.turn==='hu')startTimer();else guardedTimeout(aiTurn,aiDelay(1100));
    return true;
  }catch(e){
    console.error('[Partida salva]',e);
    if(user&&CPU_SAVE_LOCK.owner===user&&!cpuSaveBusy()){cpuSaveRemove(user);cpuSaveRelease();}
  }
  return false;
}

// ══════════════════════════════════════════════════════════════
//  CONTEXTUAL AI PHRASES
// ══════════════════════════════════════════════════════════════
function ctxSlang(ctx){
  const ch=TT_G.char;
  const phrases={
    bluff:     ['Tô muito bem aqui...','Essa mão tá boa demais.','Não me testá!','Tenho carta boa, viu?','Confia no bagual...'],
    truco_win: ['Truco, marreco!','Aceita esse truco!','Tô confiante!','Vem que eu tô te esperando!'],
    round_win: ['Assim é fácil!','Boa rodada!','Era pra ser!','Sabia que ia ganhar!','Tô quente!'],
    round_lose:['Bah, que sorte...','Essa não era pra entrar.','Tô de olho em você.','Na próxima é minha.'],
    hand_win:  ['A mão é minha!','Bah, que mão boa!','Isso é truco de gaudério!','Glória ao bagual!'],
    hand_lose: ['Você foi bem...','Essa mão foi sua.','A sorte te ajudou hoje.','Vamos ver a próxima.'],
    envido_call:['Cantar envido é fácil quando se tem carta boa!','Envido no escuro!','Seus pontos não chegam nos meus.'],
    fold:      ['Correu? Fraco!','Isso não é jeito de gaudério.','Boa escolha, vivente...','Já vi que não aguenta.'],
    manilha:   ['★ Manilha na mesa!','Essa é minha maior!','Toma essa, chimango!','Viu a força do bagual?'],
  };
  const pool=phrases[ctx]||ch.slangs;
  // Mix with char slangs
  const combined=[...pool,...ch.slangs];
  return combined[Math.floor(Math.random()*combined.length)];
}

// ══════════════════════════════════════════════════════════════
//  TOURNAMENT MODE
// ══════════════════════════════════════════════════════════════
//  TOURNAMENT SYSTEM — with tRPC persistence
// ══════════════════════════════════════════════════════════════
let TOURNEY_SEQ = 0;
let TOURNEY = { uid: 0, active: false, finished: false, round: 0, opponents: [], coins: 0, dbId: null };
// Último torneio de cada conta nesta página. Quando outra conta cria um torneio, o da
// conta anterior continua aqui, com os resultados pendentes, e volta quando ela voltar.
const TOURNEY_BY_OWNER = new Map();
function currentLocalUserId() {
  let lu = null;
  try { lu = JSON.parse(localStorage.getItem('truco_local_user') || 'null'); } catch (e) {}
  return lu ? (lu.id ?? null) : undefined;
}
// Se o torneio em memória é de outra conta e a conta atual tem um torneio nesta página,
// volta para o dela.
function restoreTourneyForCurrentUser() {
  const me = currentLocalUserId();
  if (me === undefined || TOURNEY.ownerId === me) return;
  const mine = TOURNEY_BY_OWNER.get(me);
  if (mine) TOURNEY = mine;
}
// Todo torneio que ainda tem resultado a entregar, de qualquer conta, separado do torneio
// que está na tela. Um torneio sai daqui só quando o servidor confirmou todos os resultados.
const TOURNEY_UNSYNCED = new Set();
// Retoma o envio de todos os torneios da conta atual que têm resultado guardado.
function resumeTourneyQueuesForCurrentUser() {
  for (const t of [...TOURNEY_UNSYNCED]) {
    if ((!t.pending || !t.pending.length) && !t.prizeUndelivered) { TOURNEY_UNSYNCED.delete(t); continue; }
    if (tourneyIsMine(t) && (!t.syncConflict || t.prizeUndelivered)) enqueueTourneyFlush(t);
  }
}
// Algum torneio desta conta tem resultado esperando o servidor por falha temporária?
function unsyncedTourneyOf(ownerId) {
  for (const t of TOURNEY_UNSYNCED) {
    if (t.ownerId === ownerId && t.pending && t.pending.length && !t.syncConflict) return t;
  }
  return null;
}
let _currentTourneyTab = 'piquetes';

// ── Tab switching ──
function switchTourneyTab(tab) {
  _currentTourneyTab = tab;
  ['piquetes','bracket','online','history'].forEach(t => {
    // O painel online tem vários blocos: em 'flex' eles ficavam lado a lado e a lista saía da tela do celular.
    document.getElementById('tourney-panel-' + t).style.display = t !== tab ? 'none' : t === 'online' ? 'block' : 'flex';
    document.getElementById('tab-' + t).classList.toggle('active', t === tab);
  });
  document.getElementById('tourney-panel-piquetes').style.flexDirection = 'column';
  if (tab === 'history') loadTourneyHistory();
  if (tab === 'bracket') renderBracketInner();
  if (tab === 'online') {
    loadOnlineTournaments();
    // Sem conexão, a consulta acima não sai: conecta, e a conexão (e depois a entrada na conta) refaz a consulta.
    if (!sio || !sioConnected) ensureSocket();
  }
}

// ── Start AI Tournament (Torneio dos Piquetes) ──
function startTournament(forceNew) {
  const _lu = JSON.parse(localStorage.getItem('truco_local_user') || 'null');
  if (!_lu) {
    window._pendingGameChar = 'tournament';
    openModal('m-auth');
    laShowScreen('la-login');
    const infoEl = document.getElementById('la-login-info');
    if (infoEl) { infoEl.textContent = 'Faça login para participar do torneio!'; infoEl.classList.remove('hidden'); }
    return;
  }
  // Torneio em andamento (inclusive na rodada 0) ou já encerrado: o cartão da Home
  // reabre a tela dele em vez de criar outro. Só o botão "Novo Torneio" passa forceNew.
  // Só retoma um torneio do mesmo usuário: trocar de conta sem recarregar a página
  // não pode reabrir (nem enviar resultados para) o torneio de outra pessoa.
  const ownerId = _lu.id ?? null;
  restoreTourneyForCurrentUser();
  if (!forceNew && (TOURNEY.active || TOURNEY.finished) && TOURNEY.ownerId === ownerId) {
    renderTournament();
    show('tournament-scr');
    switchTourneyTab('piquetes');
    return;
  }
  // Um resultado deste usuário que ainda não chegou ao servidor (a rede falhou) segura o
  // torneio novo: criar outro agora abandonaria o atual no servidor e o resultado se perderia.
  const waiting = unsyncedTourneyOf(ownerId);
  if (waiting && waiting.syncWaiting) {
    toast('Um resultado do torneio ainda aguarda sincronização. Tente de novo em instantes.', 'info');
    TOURNEY = waiting;
    TOURNEY_BY_OWNER.set(ownerId, waiting);
    enqueueTourneyFlush(waiting);
    renderTournament();
    show('tournament-scr');
    switchTourneyTab('piquetes');
    return;
  }
  const pool = CHARS.filter(c => TT_P.unlocked.includes(c.id)).sort((a, b) => a.diff - b.diff);
  if (pool.length < 2) { toast('Desbloqueie mais personagens para o torneio!', 'info'); return; }
  const prizeCoins = pool.length * 100;
  // Cada torneio é uma instância com identidade própria (uid). O ID do servidor e a fila de
  // resultados ficam nela, então uma resposta atrasada nunca cai em outro torneio.
  const inst = {
    uid: ++TOURNEY_SEQ, ownerId, active: true, finished: false, round: 0, opponents: pool, prizeCoins,
    wins: 0, losses: 0, results: [], scores: [], dbId: null, dbReady: null, queue: Promise.resolve(),
  };
  const prev = TOURNEY;
  TOURNEY = inst;
  TOURNEY_BY_OWNER.set(ownerId, inst);

  // Criar o Piquetes e criar uma chave abandonam, no servidor, o torneio ativo da conta.
  // Por isso as duas criações andam na mesma fila por conta (BRACKET_CREATE_CHAIN) e na
  // mesma numeração do aparelho (BRACKET_CREATE_SEQ): este Piquetes só é enviado depois
  // que uma chave pedida antes dele teve resposta (ou falhou e foi conferida), e uma chave
  // mais antiga que ainda chegue ao servidor depois dele é recusada lá, em vez de abandoná-lo.
  // Ele passa a ser a criação mais recente da conta: uma chave pedida antes e ainda não
  // enviada não sai mais, e a resposta de uma já enviada não mexe na tela.
  const attempt = ++BRACKET_CREATE_SEQ;
  BRACKET_LATEST_ATTEMPT.set(ownerId, attempt);
  const prevCreate = BRACKET_CREATE_CHAIN.get(ownerId) || Promise.resolve();
  let releaseCreate;
  const myCreate = new Promise(r => { releaseCreate = r; });
  BRACKET_CREATE_CHAIN.set(ownerId, prevCreate.then(() => myCreate));

  // Persist to server. Criar um torneio no servidor abandona o torneio ativo anterior,
  // então a criação só sai depois que o anterior terminou de ser criado e de enviar
  // seus resultados pendentes. Assim o servidor fica com este como o torneio ativo.
  // Espera também todos os torneios desta conta que ainda têm resultado a entregar.
  const ownUnsynced = [...TOURNEY_UNSYNCED].filter(t => t.ownerId === ownerId && t !== inst);
  inst.dbReady = Promise.resolve(prev && prev.dbReady)
    .then(() => Promise.all([prev && prev.queue, ...ownUnsynced.map(t => t.queue)]))
    .catch(() => {})
    .then(() => prevCreate)
    .then(() => {
      // Um torneio anterior desta conta não conseguiu enviar tudo: não cria o novo no
      // servidor, porque isso abandonaria o anterior com o resultado ainda pendente.
      // Volta para o anterior, que segue tentando.
      const stuck = unsyncedTourneyOf(ownerId);
      if (stuck && stuck !== inst) {
        inst.active = false;
        inst.cancelled = true;
        if (TOURNEY_BY_OWNER.get(ownerId) === inst) TOURNEY_BY_OWNER.set(ownerId, stuck);
        if (TOURNEY === inst) {
          TOURNEY = stuck;
          toast('Um resultado do torneio ainda aguarda sincronização. Tente de novo em instantes.', 'info');
          renderTournament();
        }
        throw new Error('torneio anterior com resultado pendente');
      }
    })
    .then(() => {
      // Se a conta mudou enquanto esperava, não cria nada na sessão da conta nova, e este
      // torneio, que nunca existiu no servidor, é cancelado: quando a dona voltar, o cartão
      // da Home cria um novo em vez de retomar um torneio sem registro.
      if (!tourneyIsMine(inst)) {
        inst.active = false;
        inst.cancelled = true;
        if (TOURNEY_BY_OWNER.get(ownerId) === inst) {
          if (prev && prev.ownerId === ownerId && !prev.cancelled) TOURNEY_BY_OWNER.set(ownerId, prev);
          else TOURNEY_BY_OWNER.delete(ownerId);
        }
        return null;
      }
      return trpcMutation('tournament.startAI', {
        name: 'Torneio dos Piquetes',
        opponentIds: pool.map(c => c.id),
        prizeCoins,
        clientId: BRACKET_CLIENT_ID,
        clientSeq: attempt,
      }).catch(e => {
        // Recusa definitiva (por exemplo, CONFLICT: uma criação mais nova deste aparelho já
        // foi gravada): este torneio não existe no servidor e deixa de ser retomável aqui.
        if (tourneySendFailure(e) === 'definitive') {
          inst.active = false;
          inst.cancelled = true;
          if (TOURNEY_BY_OWNER.get(ownerId) === inst) TOURNEY_BY_OWNER.delete(ownerId);
          if (TOURNEY === inst) {
            toast('Este torneio foi substituído por uma criação mais recente.', 'info');
            renderTournament();
          }
        }
        throw e;
      });
    })
    .then(res => {
      if (res && res.tournamentId) inst.dbId = res.tournamentId;
    }).catch(e => console.warn('Tournament persist error:', e))
    // Libera a fila de criações da conta em qualquer desfecho, para ela nunca travar.
    .finally(() => releaseCreate());

  renderTournament();
  show('tournament-scr');
  switchTourneyTab('piquetes');
}

function renderTournament() {
  const body = document.getElementById('tourney-body');
  const t = TOURNEY;
  if ((!t.active && !t.finished) || !tourneyIsMine(t)) {
    body.innerHTML = '<p style="color:var(--txt3);padding:2rem;text-align:center">Nenhum torneio ativo.</p>' +
      '<button class="mb mb-yes" onclick="startTournament(true)" style="margin:.5rem auto;display:block">🏆 Iniciar Torneio</button>';
    return;
  }
  const rounds = t.opponents.map((ch, i) => {
    const done = i < t.round;
    const current = i === t.round;
    const won = t.results && t.results[i] === 'win';
    const score = t.scores && t.scores[i];
    return `<div class="piq-card" style="display:flex;align-items:center;gap:.75rem;padding:.75rem;background:var(--surf);border:1.5px solid ${current ? 'var(--gold-bdr)' : done ? won ? 'var(--green-bdr)' : 'var(--red-bdr)' : 'var(--bdr)'};border-radius:var(--r2);margin-bottom:.5rem;opacity:${i > t.round ? .5 : 1}">
      <span style="font-size:1.6rem">${charAvatarHTML(ch)}</span>
      <div style="flex:1">
        <div style="font-weight:700;font-size:.85rem">${ch.name}</div>
        <div style="font-size:.62rem;color:var(--txt3)">${ch.loc} · ${'★'.repeat(ch.diff)}</div>
      </div>
      <div style="text-align:right">
        ${done ? `<div style="font-size:.75rem;font-weight:700;color:${won ? 'var(--green)' : 'var(--red)'}">${won ? 'Vitória ✓' : 'Derrota ✗'}</div>${score ? `<div style="font-size:.65rem;color:var(--txt3)">${score}</div>` : ''}` : ''}
        ${current ? `<button onclick="playTourneyRound()" style="background:var(--gold);color:#fff;border:none;padding:.4rem .9rem;border-radius:999px;cursor:pointer;font-size:.78rem;font-weight:700">Jogar</button>` : ''}
      </div>
    </div>`;
  }).join('');

  const pct = Math.round(t.round / t.opponents.length * 100);
  const isOver = t.round >= t.opponents.length;
  body.innerHTML = `
    <div style="background:var(--gold-bg);border:1px solid var(--gold-bdr);border-radius:var(--r2);padding:.85rem;margin-bottom:.9rem">
      <div style="font-size:.65rem;color:var(--txt3);letter-spacing:.1em;text-transform:uppercase;text-align:center">Torneio dos Piquetes</div>
      <div style="font-size:1.5rem;font-weight:900;color:var(--gold);font-family:Georgia,serif;margin:.2rem 0;text-align:center">${t.round}/${t.opponents.length} rodadas</div>
      <div style="background:var(--bdr);border-radius:999px;height:6px;margin:.4rem 0">
        <div style="background:var(--gold);height:6px;border-radius:999px;width:${pct}%;transition:width .4s"></div>
      </div>
      <div style="display:flex;justify-content:space-between;font-size:.7rem;color:var(--txt2)">
        <span>✅ ${t.wins} vitórias</span>
        <span>🪙 Prêmio: ${t.prizeCoins} moedas</span>
        <span>❌ ${t.losses || 0} derrotas</span>
      </div>
    </div>
    ${t.syncConflict ? `<div id="tourney-sync-conflict" style="text-align:center;font-size:.75rem;color:var(--red);background:var(--surf);border:1px dashed var(--red-bdr);border-radius:var(--r2);padding:.5rem;margin-bottom:.6rem">⚠️ O servidor não aceitou o resultado da rodada ${Number(t.syncConflict.round) + 1}. Ele ficou guardado neste aparelho e o torneio precisa ser conferido.</div>` : ''}
    ${t.pending && t.pending.length && t.syncWaiting && !t.syncConflict ?`<div id="tourney-sync-wait" style="text-align:center;font-size:.75rem;color:var(--txt2);background:var(--surf);border:1px dashed var(--gold-bdr);border-radius:var(--r2);padding:.5rem;margin-bottom:.6rem">⏳ Resultado aguardando sincronização com o servidor…</div>` : ''}
    ${rounds}
    ${isOver ?`<div class="piq-card" style="text-align:center;padding:1rem;background:var(--surf);border-radius:var(--r2);border:1.5px solid ${t.wins === t.opponents.length ? 'var(--gold-bdr)' : 'var(--bdr)'}">
      <div style="font-size:3rem">${t.wins === t.opponents.length ? '🏆' : '🎖️'}</div>
      <div style="font-size:1.1rem;font-weight:700;margin:.3rem 0">${t.wins === t.opponents.length ? 'Campeão do Pago!' : 'Torneio finalizado'}</div>
      <div style="color:var(--txt2);font-size:.8rem">${t.wins} vitórias de ${t.opponents.length}</div>
      <button onclick="startTournament(true)" class="mb mb-yes" style="margin-top:.8rem">🔄 Novo Torneio</button>
    </div>` : ''}`;
}

// Envia os resultados pendentes de um torneio, em ordem. Um resultado só sai da lista
// quando o servidor confirma (resposta com o estado do torneio, inclusive `duplicate`).
// - Falha temporária (rede, resposta que não é JSON, erro 5xx ou 429 do servidor): o
//   resultado fica na frente da lista e é reenviado igual (até 6 vezes, com espera
//   crescente); depois disso fica guardado e volta a sair no login, no evento online ou no
//   próximo resultado. O servidor nunca recebe a rodada 1 sem a 0.
// - Sessão expirada (UNAUTHORIZED): para e guarda; sai quando a conta entrar de novo.
// - Recusa definitiva (conflito de placar, torneio encerrado, sem acesso): para a
//   sequência, guarda o resultado e avisa que ele precisa ser conferido. Não tenta de novo
//   sozinho e não descarta.
const TRANSIENT_TRPC_CODES = ['INTERNAL_SERVER_ERROR', 'TIMEOUT', 'TOO_MANY_REQUESTS', 'SERVICE_UNAVAILABLE', 'BAD_GATEWAY', 'GATEWAY_TIMEOUT'];
function tourneySendFailure(e) {
  if (e instanceof TypeError || e instanceof SyntaxError) return 'transient';
  if (e && e.code === 'UNAUTHORIZED') return 'session';
  if (e && (TRANSIENT_TRPC_CODES.includes(e.code) || e.httpStatus >= 500 || e.httpStatus === 429)) return 'transient';
  if (e && !e.code && !e.httpStatus) return 'transient'; // erro sem código: na dúvida, não descarta
  return 'definitive';
}
function enqueueTourneyFlush(t) {
  t.queue = (t.queue || Promise.resolve()).then(() => flushTourneyResults(t))
    .catch(e => console.warn('Tournament record error:', e));
  return t.queue;
}

async function flushTourneyResults(t) {
  if (t.dbReady) await t.dbReady;
  // A conta mudou enquanto os resultados esperavam: não envia na conta nova. Os
  // resultados ficam guardados e saem quando a dona do torneio voltar.
  if (!tourneyIsMine(t)) return;
  // Prêmio confirmado pelo servidor cuja anotação no aparelho falhou: tenta anotar de novo
  // antes de qualquer outra coisa.
  if (t.prizeUndelivered) await deliverTourneyPrize(t, t.prizeUndelivered.ref, t.prizeUndelivered.coins);
  if (!t.dbId) {
    // Sem torneio no servidor (a criação falhou): prêmio local, uma única vez por instância.
    t.pending = [];
    if (t.finished && !t.localPrizeRef) {
      const total = t.opponents.length;
      // A chave é fixada uma vez por instância; uma nova tentativa usa a mesma.
      t.localPrizeRef = 'local-' + Date.now() + '-' + t.uid;
      await deliverTourneyPrize(t, t.localPrizeRef, t.wins === total ? t.prizeCoins : Math.floor(t.prizeCoins * t.wins / total));
    }
    if (!t.prizeUndelivered) TOURNEY_UNSYNCED.delete(t);
    return;
  }
  if (t.syncConflict) return; // recusa definitiva anterior: espera conferência, não reenvia
  let retries = 0;
  try {
    while (t.pending && t.pending.length) {
      // Confere a conta antes de cada envio: se mudou, para e guarda o que falta.
      if (!tourneyIsMine(t)) return;
      let res;
      try {
        res = await trpcMutation('tournament.recordMatchResult', { tournamentId: t.dbId, ...t.pending[0] });
      } catch (e) {
        const kind = tourneySendFailure(e);
        if (kind === 'definitive') {
          // O servidor recusou este resultado de vez. Para a sequência aqui (as rodadas
          // seguintes dependem desta) e guarda tudo para conferência.
          t.syncConflict = { round: t.pending[0].roundIndex, code: e.code, message: e.message };
          t.syncWaiting = false;
          console.warn('Tournament record recusado pelo servidor:', e);
          if (tourneyIsMine(t)) toast('O servidor não aceitou um resultado do torneio. Ele ficou guardado para conferência.', 'info', 5000);
          return;
        }
        // Temporária (ou sessão expirada): fica na frente da lista e é reenviada igual. O
        // servidor reconhece uma rodada já gravada com o mesmo placar (duplicate).
        t.syncWaiting = true;
        refreshTourneyIfShown(t);
        if (kind === 'session') return;
        if (++retries > 6) { console.warn('Tournament record: servidor indisponível, resultado mantido', e); return; }
        await new Promise(r => setTimeout(r, 1000 * 2 ** Math.min(retries - 1, 5)));
        continue;
      }
      // Só uma resposta com o estado do torneio confirma a rodada.
      if (!res || typeof res !== 'object' || typeof res.currentRound !== 'number' || res.currentRound <= t.pending[0].roundIndex) {
        t.syncWaiting = true;
        refreshTourneyIfShown(t);
        console.warn('Tournament record: resposta sem confirmação, resultado mantido', res);
        if (++retries > 6) return;
        await new Promise(r => setTimeout(r, 1000 * 2 ** Math.min(retries - 1, 5)));
        continue;
      }
      retries = 0;
      t.pending.shift();
      // O prêmio vem só quando o servidor diz que o torneio terminou. Num reenvio
      // (duplicate) ele vem de novo, e awardTourneyPrize paga uma única vez por torneio.
      if (res.status === 'completed' && res.coinsAwarded != null) await deliverTourneyPrize(t, 'db-' + t.dbId, res.coinsAwarded);
    }
    t.syncWaiting = false;
    // Com o prêmio ainda sem anotação, o torneio continua na lista dos que têm algo a
    // entregar, e o login, o evento online ou o próximo resultado tentam de novo.
    if (!t.prizeUndelivered) TOURNEY_UNSYNCED.delete(t);
  } finally {
    refreshTourneyIfShown(t);
  }
}

function refreshTourneyIfShown(t) {
  if (TOURNEY === t && document.getElementById('tourney-body')) renderTournament();
}

// ── Prêmio do torneio: uma vez por torneio, sempre na conta dona dele ──
// O prêmio é anotado em localStorage com a conta dona e o torneio. Ele só entra no saldo
// quando essa conta é a atual; se outra conta entrou enquanto a resposta vinha, ele fica
// guardado e entra quando a dona voltar. Um torneio já pago nunca paga de novo.
const TOURNEY_PRIZES_KEY = 'truco_tourney_prizes';
function readTourneyPrizes() {
  try {
    const s = JSON.parse(localStorage.getItem(TOURNEY_PRIZES_KEY) || '{}');
    return s && typeof s === 'object' && !Array.isArray(s) ? s : {};
  } catch (e) { return {}; }
}
function writeTourneyPrizes(s) {
  const keys = Object.keys(s);
  // Guarda no máximo 100 registros; descarta primeiro os já pagos e mais antigos.
  for (const k of keys) { if (Object.keys(s).length <= 100) break; if (s[k] && s[k].paid) delete s[k]; }
  try { localStorage.setItem(TOURNEY_PRIZES_KEY, JSON.stringify(s)); } catch (e) { return false; }
  return true;
}
// Anota o prêmio e diz se ele ficou registrado no aparelho: já aplicado ao perfil, já
// anotado antes, ou gravado agora e conferido por leitura. Devolve (em promessa) false se a
// anotação falhou. Piquetes ("db-<id>", "local-…") e chave local ("bracket-db-<id>") passam
// por aqui: anotação e aplicação acontecem juntas, sob a trava do aparelho (uma aba por vez),
// e nenhuma gravação em truco_tourney_prizes fica fora dela (PR #46, rodada 3, P2-046-04).
function awardTourneyPrize(t, ref, coins) {
  return withDeviceLock(TOURNEY_PRIZE_LOCK, () => awardTourneyPrizeNow(t.ownerId, ref, coins));
}
function awardTourneyPrizeNow(owner, ref, coins) {
  const key = String(owner) + ':' + ref;
  adoptSavedTourneyPrizes();
  if (currentLocalUserId() === owner && Array.isArray(TT_P.tourneyPrizesPaid) && TT_P.tourneyPrizesPaid.includes(key)) return true;
  const store = readTourneyPrizes();
  if (!store[key]) {
    store[key] = { owner, coins: Math.max(0, Math.floor(Number(coins) || 0)), paid: false };
    if (!writeTourneyPrizes(store) || !readTourneyPrizes()[key]) return false;
  }
  applyPendingTourneyPrizesNow();
  return true;
}
// Entrega o prêmio de um torneio confirmado pelo servidor. Se a anotação falha, o torneio
// guarda uma pendência de entrega (prizeUndelivered) e continua em TOURNEY_UNSYNCED até a
// anotação passar. A chave db-<id> impede pagar duas vezes, mesmo com confirmação repetida.
async function deliverTourneyPrize(t, ref, coins) {
  if (await awardTourneyPrize(t, ref, coins)) { t.prizeUndelivered = null; return true; }
  t.prizeUndelivered = { ref, coins };
  TOURNEY_UNSYNCED.add(t);
  console.warn('Prêmio do torneio: não foi possível anotar no aparelho; fica pendente.');
  return false;
}
// O saldo (TT_P.coins) e a lista de prêmios já aplicados (TT_P.tourneyPrizesPaid) ficam no
// mesmo objeto e são gravados juntos, numa única escrita (truco_P5). Se essa escrita falha,
// nada muda: o saldo e a lista voltam ao que eram e o prêmio continua à espera. Se ela
// passa e depois a anotação em truco_tourney_prizes não for atualizada, a lista do perfil
// impede que o prêmio entre de novo.
// Entre abas (rodada 2 do GPT no PR #46, P2-046-04): a aplicação roda sob a trava do aparelho
// (withDeviceLock), uma aba por vez, e parte do que está gravado: se outra aba já aplicou
// prêmios (a lista gravada tem chaves que esta aba não conhece), esta aba adota o saldo e a
// lista gravados antes de decidir. Assim um prêmio nunca entra duas vezes, nem por duas abas.
const TOURNEY_PRIZE_LOCK = 'truco_tourney_prize';
function applyPendingTourneyPrizes() {
  return withDeviceLock(TOURNEY_PRIZE_LOCK, applyPendingTourneyPrizesNow);
}
// Traz para esta aba o saldo e a lista de prêmios pagos que outra aba gravou.
function adoptSavedTourneyPrizes() {
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem('truco_P5') || 'null'); } catch (e) { return; }
  adoptSavedChampionTitles(saved);
  if (!saved || typeof saved !== 'object' || !Array.isArray(saved.tourneyPrizesPaid)) return;
  const mine = Array.isArray(TT_P.tourneyPrizesPaid) ? TT_P.tourneyPrizesPaid : [];
  const fresh = saved.tourneyPrizesPaid.filter(k => !mine.includes(k));
  if (!fresh.length) return;
  TT_P.tourneyPrizesPaid = mine.concat(fresh).slice(-200);
  if (typeof saved.coins === 'number') TT_P.coins = saved.coins;
}
// Títulos de campeão da chave que outra aba contou (P3-046-12, rodada 4): a gravação do saldo
// dos prêmios parte do perfil desta aba, então ela traz antes a lista de chaves contadas e o
// total de títulos gravados (o total só cresce: vale o maior). Assim entregar um prêmio não
// apaga um título contado por outra aba, nem contar um título apaga um prêmio.
function adoptSavedChampionTitles(saved) {
  if (!saved || typeof saved !== 'object') return;
  const list = Array.isArray(saved.bracketChampionsCounted) ? saved.bracketChampionsCounted : [];
  if (list.length) {
    const mine = Array.isArray(TT_P.bracketChampionsCounted) ? TT_P.bracketChampionsCounted : [];
    const fresh = list.filter(k => !mine.includes(k));
    if (fresh.length) TT_P.bracketChampionsCounted = mine.concat(fresh).slice(-200);
  }
  const w = saved.advStats && typeof saved.advStats.tourneyWins === 'number' ? saved.advStats.tourneyWins : null;
  if (w !== null && TT_P.advStats && (TT_P.advStats.tourneyWins || 0) < w) TT_P.advStats.tourneyWins = w;
}
// ── Título de campeão da chave (P3-046-12, rodada 4; P3-046-15, rodada 5) ──
// countBracketTitleNow conta um título (+1 em tourneyWins, uma vez por chave), sempre sob a
// trava dos prêmios: parte do perfil gravado, grava e confere por leitura. Devolve true se o
// título está contado (agora ou antes) e false se não conseguiu gravar (nada fica contado).
function countBracketTitleNow(key) {
  if (!TT_P.advStats) return false;
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem('truco_P5') || 'null'); } catch (e) { saved = null; }
  adoptSavedTourneyPrizes();
  const savedList = saved && Array.isArray(saved.bracketChampionsCounted) ? saved.bracketChampionsCounted : [];
  const mine = Array.isArray(TT_P.bracketChampionsCounted) ? TT_P.bracketChampionsCounted : [];
  const list = mine.concat(savedList.filter(k => !mine.includes(k)));
  const savedWins = saved && saved.advStats && typeof saved.advStats.tourneyWins === 'number' ? saved.advStats.tourneyWins : 0;
  const wins = Math.max(TT_P.advStats.tourneyWins || 0, savedWins);
  TT_P.advStats.tourneyWins = wins;
  TT_P.bracketChampionsCounted = list;
  if (key && list.includes(key)) return true;
  TT_P.advStats.tourneyWins = wins + 1;
  if (key) TT_P.bracketChampionsCounted = list.concat([key]).slice(-200);
  saveP();
  let back = null;
  try { back = JSON.parse(localStorage.getItem('truco_P5') || 'null'); } catch (e) { back = null; }
  const ok = !!back && !!back.advStats && back.advStats.tourneyWins === wins + 1 &&
    (!key || (Array.isArray(back.bracketChampionsCounted) && back.bracketChampionsCounted.includes(key)));
  if (!ok) {
    TT_P.advStats.tourneyWins = wins;
    TT_P.bracketChampionsCounted = list;
    return false;
  }
  return true;
}
// Título pendente durável (P3-046-15): quando o servidor confirma que o jogador foi campeão
// de uma chave salva nele, o título fica anotado em truco_bracket_titles ANTES de o resultado
// sair da fila, como o prêmio. A anotação é aplicada junto com os prêmios pendentes (ao
// carregar, no login, com a rede de volta e em cada entrega), sem depender da tela do
// campeão. A lista do perfil (bracketChampionsCounted) impede contar duas vezes, venha a
// contagem da anotação ou da tela. Só nasce de uma confirmação nova: nada retroativo.
const BRACKET_TITLES_KEY = 'truco_bracket_titles';
function readPendingBracketTitles() {
  try {
    const s = JSON.parse(localStorage.getItem(BRACKET_TITLES_KEY) || '{}');
    return s && typeof s === 'object' && !Array.isArray(s) ? s : {};
  } catch (e) { return {}; }
}
function writePendingBracketTitles(s) {
  try { localStorage.setItem(BRACKET_TITLES_KEY, JSON.stringify(s)); return true; } catch (e) { return false; }
}
// Anota o título (sob a trava dos prêmios) e diz se ficou gravado.
function notePendingBracketTitle(owner, dbId) {
  return withDeviceLock(TOURNEY_PRIZE_LOCK, () => {
    const key = 'db-' + dbId;
    const id = owner + ':' + key;
    const s = readPendingBracketTitles();
    if (s[id]) return true;
    s[id] = { owner, key };
    return writePendingBracketTitles(s) && !!readPendingBracketTitles()[id];
  });
}
function clearPendingBracketTitle(owner, key) {
  const s = readPendingBracketTitles();
  const id = owner + ':' + key;
  if (!s[id]) return;
  delete s[id];
  writePendingBracketTitles(s); // se não gravar, a lista do perfil já impede contar de novo
}
function applyPendingBracketTitlesNow(me) {
  const s = readPendingBracketTitles();
  for (const id of Object.keys(s)) {
    const t = s[id];
    if (!t || t.owner !== me || typeof t.key !== 'string') continue;
    if (countBracketTitleNow(t.key)) clearPendingBracketTitle(me, t.key);
    else console.warn('Título da chave: não foi possível gravar o perfil; o título fica pendente.');
  }
}
// O campeão na resposta do servidor, pela mesma regra da tela (renderBracketInner): a final
// decidida e o vencedor é o jogador humano da chave, que tem o id 0 desde a criação dela
// (startBracket) e no servidor (tournamentDb). O nome não serve: muda, repete e pode ser o
// da conta conectada quando a resposta chega (P2-046-16).
function bracketChampionIsMe(res) {
  const rounds = res && res.bracketData && res.bracketData.rounds;
  const last = Array.isArray(rounds) ? rounds[rounds.length - 1] : null;
  const w = last && last.matches && last.matches.length === 1 ? last.matches[0].winner : null;
  return !!w && w.id === 0;
}
function applyPendingTourneyPrizesNow() {
  const me = currentLocalUserId();
  if (me === undefined) return;
  applyPendingBracketTitlesNow(me);
  adoptSavedTourneyPrizes();
  const store = readTourneyPrizes();
  const paid = Array.isArray(TT_P.tourneyPrizesPaid) ? TT_P.tourneyPrizesPaid : [];
  const keys = [];
  let total = 0;
  for (const k of Object.keys(store)) {
    const p = store[k];
    if (!p || p.paid || p.owner !== me) continue;
    if (paid.includes(k)) { p.paid = true; continue; } // já aplicado antes
    keys.push(k); total += p.coins || 0;
  }
  if (keys.length) {
    const before = { coins: TT_P.coins, list: TT_P.tourneyPrizesPaid };
    TT_P.coins = (TT_P.coins || 0) + total;
    TT_P.tourneyPrizesPaid = paid.concat(keys).slice(-200);
    let saved = false;
    try {
      localStorage.setItem('truco_P5', JSON.stringify(TT_P));
      const back = JSON.parse(localStorage.getItem('truco_P5') || 'null');
      saved = !!back && keys.every(k => (back.tourneyPrizesPaid || []).includes(k));
    } catch (e) { saved = false; }
    if (!saved) {
      TT_P.coins = before.coins;
      TT_P.tourneyPrizesPaid = before.list;
      console.warn('Prêmio do torneio: não foi possível gravar o saldo; fica para a próxima.');
      return;
    }
    keys.forEach(k => { store[k].paid = true; });
    if (total > 0) {
      setTimeout(() => { if (currentLocalUserId() === me) toast('Torneio finalizado! 🪙 +' + total + ' moedas', 'unlock', 4000); }, 600);
    }
  }
  writeTourneyPrizes(store);
}
// ── Trava do aparelho: uma aba por vez ──
// Usa a trava do navegador entre abas (Web Locks, navigator.locks). Sem ela (navegador
// antigo), a trava vale só dentro desta aba: duas abas abertas ao mesmo tempo nesse
// navegador não ficam protegidas uma da outra. Isso fica registrado uma vez no console
// (deviceLockMode() diz qual trava está em uso).
const DEVICE_LOCK_CHAINS = new Map();
let DEVICE_LOCK_WARNED = false;
function deviceLockMode() {
  try {
    if (typeof navigator !== 'undefined' && navigator.locks && typeof navigator.locks.request === 'function') return 'web-locks';
  } catch (e) { /* sem trava do navegador */ }
  return 'tab-only';
}
function withDeviceLock(name, fn) {
  if (deviceLockMode() === 'web-locks') return navigator.locks.request(name, () => fn());
  if (!DEVICE_LOCK_WARNED) {
    DEVICE_LOCK_WARNED = true;
    console.warn('Trava entre abas indisponível neste navegador: a fila da chave e os prêmios ficam protegidos só dentro desta aba.');
  }
  const prev = DEVICE_LOCK_CHAINS.get(name) || Promise.resolve();
  const next = prev.catch(() => {}).then(() => fn());
  DEVICE_LOCK_CHAINS.set(name, next);
  return next;
}

// ── Chave local: fila de resultados e prêmio (decisão do Will, 07/12; PR #46, rodadas 2 e 3) ──
// Cada resultado de partida da chave entra numa fila gravada no aparelho
// (truco_bracket_pending), identificada por conta, chave, rodada e partida. A fila sai em
// ordem, um envio por vez, e só para a conta dona que está conectada; se a conta muda, para
// e espera a dona voltar. Falha temporária (rede, 5xx, 429 ou resposta incompleta) é
// reenviada igual, até 6 vezes por rodada de envio, e depois espera: volta a sair ao
// carregar a página, no login e quando a rede volta. Recusa definitiva: o resultado fica
// guardado para conferência e a chave não anda.
// - Toda leitura-alteração-gravação da fila (inserir, tirar, marcar conflito) acontece sob a
//   trava "truco_bracket_queue", curta, nunca segurada durante uma requisição ao servidor.
//   O envio usa outra trava ("truco_bracket_send"), que só pega a da fila para cada
//   alteração: a ordem das travas é sempre envio → fila → prêmio, sem ciclo (P2-046-02).
// - Uma alteração que o aparelho não consegue gravar fica num diário em memória
//   (BRACKET_QUEUE_JOURNAL), aplicado por cima da fila gravada em toda leitura: uma partida
//   tirada não volta, e um conflito marcado não some. A cada nova alteração o diário inteiro
//   é gravado de novo; quando a gravação passa, ele se esvazia (P2-046-01).
// - O envio só continua enquanto o progresso fica gravado: se tirar da fila ou marcar um
//   conflito não grava, o envio para (sem reenvio infinito) e volta a tentar no próximo
//   carregamento, login ou retorno da rede. Se a página fechar antes, a partida volta da
//   fila gravada uma única vez e o servidor a reconhece (duplicate); o prêmio já pago não
//   paga de novo.
// - O resultado só sai da fila depois de o servidor confirmar com uma resposta completa
//   (validBracketResponse) e de o prêmio, se houver, ficar anotado ANTES (o reenvio devolve o
//   mesmo prêmio se a anotação falhar).
// - O último estado confirmado de cada chave fica gravado (truco_bracket_state): outra aba
//   com a mesma chave aberta passa a mostrá-lo (evento storage), e uma partida confirmada
//   não pode ser jogada de novo em nenhuma aba (P2-046-07).
const BRACKET_QUEUE_KEY = 'truco_bracket_pending';
const BRACKET_STATE_KEY = 'truco_bracket_state';
const BRACKET_SEND_RETRIES = 6;
const BRACKET_SEND_LOCK = 'truco_bracket_send';
const BRACKET_QUEUE_LOCK = 'truco_bracket_queue';
let BRACKET_QUEUE_JOURNAL = []; // alterações da fila que o aparelho ainda não gravou
let BRACKET_WAIT_MS = (n) => 1000 * 2 ** Math.min(n - 1, 5);
function bracketEntryKey(e) { return e.owner + ':' + e.dbId + ':' + e.roundIndex + ':' + e.matchIndex; }
function readSavedBracketQueue() {
  try {
    const s = JSON.parse(localStorage.getItem(BRACKET_QUEUE_KEY) || '[]');
    return Array.isArray(s) ? s.filter(e => e && typeof e === 'object' && e.payload) : [];
  } catch (e) { return []; }
}
// P2-046-14 (rodada 5): uma inclusão do diário pode chegar atrasada (mensagem de outra aba
// entregue depois, aba suspensa que acorda com o diário velho, armazenamento que volta). Ela
// não vale se a partida já foi confirmada e tirada da fila. A prova durável é o estado
// confirmado gravado (truco_bracket_state): um resultado só sai da fila depois de o estado com
// o vencedor dessa partida ficar gravado (P2-046-09). Também não vale uma inclusão quando o
// próprio diário tem a saída da mesma partida, em qualquer ordem: cada partida entra uma vez
// e só sai confirmada, então a saída é sempre a última palavra. Nada disso depende da ordem
// de entrega do canal.
function bracketEntryConfirmed(e, states) {
  const s = states[e.owner + ':' + e.dbId];
  const r = s && Array.isArray(s.rounds) ? s.rounds[e.roundIndex] : null;
  const m = r && Array.isArray(r.matches) ? r.matches[e.matchIndex] : null;
  return !!(m && m.winner);
}
function applyBracketJournal(q, journal) {
  let out = q.slice();
  const removed = new Set(journal.filter(op => op.type === 'remove').map(op => op.key));
  let states = null;
  for (const op of journal) {
    if (op.type === 'add') {
      if (removed.has(bracketEntryKey(op.entry))) continue;
      if (!states) states = readBracketStates();
      if (bracketEntryConfirmed(op.entry, states)) continue;
      if (!out.some(e => bracketEntryKey(e) === bracketEntryKey(op.entry))) out.push(op.entry);
    }
    else if (op.type === 'remove') out = out.filter(e => bracketEntryKey(e) !== op.key);
    else if (op.type === 'mark') out = out.map(e => (bracketEntryKey(e) === op.key ? { ...e, ...op.change } : e));
  }
  return out;
}
// Fila como esta aba a vê: a gravada, com as alterações ainda não gravadas por cima.
function readBracketQueue() {
  return applyBracketJournal(readSavedBracketQueue(), BRACKET_QUEUE_JOURNAL);
}
// ── Parada segura entre abas (P2-046-10, rodada 4) ──
// O diário é da aba, então uma aba com alterações sem gravar avisa as outras de dois jeitos:
// - pelo canal "truco_bracket" (BroadcastChannel) manda o próprio diário; quem recebe o
//   junta ao seu, e passa a ver a partida tirada e o conflito marcado;
// - segura a trava "truco_bracket_halt" (Web Locks, modo compartilhado) enquanto o diário
//   não grava. Antes de cada envio, a aba confere no navegador se alguém segura essa trava;
//   se sim, não envia nada. A trava cai sozinha quando a aba fecha ou recarrega.
// Quando o diário grava, a aba solta a trava e avisa pelo canal ("persisted"), e as outras
// retomam o envio. Sem Web Locks não há como saber se outra aba parou: fica só o canal, que
// é um aviso sem garantia (limite registrado no LEIA-ME do PR).
const BRACKET_HALT_LOCK = 'truco_bracket_halt';
let BRACKET_HALT = null; // { release } enquanto esta aba segura a trava de parada
let BRACKET_CHANNEL = null;
try { if (typeof BroadcastChannel === 'function') BRACKET_CHANNEL = new BroadcastChannel('truco_bracket'); } catch (e) { BRACKET_CHANNEL = null; }
function bracketBroadcast(msg) {
  try { if (BRACKET_CHANNEL) BRACKET_CHANNEL.postMessage(msg); } catch (e) { /* sem canal */ }
}
// Segura a trava de parada (sem bloquear ninguém: modo compartilhado) até o diário gravar.
function holdBracketHalt() {
  if (BRACKET_HALT || deviceLockMode() !== 'web-locks') return Promise.resolve();
  const halt = { release: null };
  BRACKET_HALT = halt;
  return new Promise(granted => {
    navigator.locks.request(BRACKET_HALT_LOCK, { mode: 'shared' }, () => {
      granted();
      return new Promise(r => { halt.release = r; });
    }).catch(() => granted());
  });
}
function releaseBracketHalt() {
  const halt = BRACKET_HALT;
  BRACKET_HALT = null;
  if (halt && halt.release) halt.release();
}
// Outra aba deste aparelho parou por falta de gravação? (só com Web Locks dá para saber)
async function bracketHaltedElsewhere() {
  if (BRACKET_HALT || deviceLockMode() !== 'web-locks' || typeof navigator.locks.query !== 'function') return false;
  try {
    const s = await navigator.locks.query();
    return (s.held || []).some(l => l.name === BRACKET_HALT_LOCK) || (s.pending || []).some(l => l.name === BRACKET_HALT_LOCK);
  } catch (e) { return true; } // sem resposta do navegador: não envia (falha segura)
}
function mergeBracketJournal(ops) {
  const have = new Set(BRACKET_QUEUE_JOURNAL.map(o => JSON.stringify(o)));
  for (const op of ops || []) {
    if (!op || (op.type !== 'add' && op.type !== 'remove' && op.type !== 'mark')) continue;
    const k = JSON.stringify(op);
    if (!have.has(k)) { have.add(k); BRACKET_QUEUE_JOURNAL.push(op); }
  }
}
if (BRACKET_CHANNEL) {
  BRACKET_CHANNEL.onmessage = (ev) => {
    const msg = ev && ev.data;
    if (!msg || typeof msg !== 'object') return;
    try {
      if (msg.type === 'journal') { mergeBracketJournal(msg.ops); syncBracketFromSaved(); }
      else if (msg.type === 'persisted') {
        const retry = BRACKET_QUEUE_JOURNAL.length ? mutateBracketQueue(null) : Promise.resolve(true);
        Promise.resolve(retry).then(() => { syncBracketFromSaved(); flushBracketQueue(); });
      }
    } catch (e) { /* aviso de outra aba: nada a fazer */ }
  };
}
// Aplica uma alteração sob a trava da fila e diz se ela (e as anteriores) ficou gravada.
function mutateBracketQueue(op) {
  return withDeviceLock(BRACKET_QUEUE_LOCK, async () => {
    const had = BRACKET_QUEUE_JOURNAL.length > 0;
    const journal = op ? BRACKET_QUEUE_JOURNAL.concat([op]) : BRACKET_QUEUE_JOURNAL.slice();
    const next = applyBracketJournal(readSavedBracketQueue(), journal);
    let saved = false;
    try {
      localStorage.setItem(BRACKET_QUEUE_KEY, JSON.stringify(next));
      const back = readSavedBracketQueue();
      saved = back.length === next.length && next.every(e => back.some(b => bracketEntryKey(b) === bracketEntryKey(e) && !!b.conflict === !!e.conflict));
    } catch (e) { saved = false; }
    BRACKET_QUEUE_JOURNAL = saved ? [] : journal;
    if (saved) {
      if (had || BRACKET_HALT) { releaseBracketHalt(); bracketBroadcast({ type: 'persisted' }); }
    } else {
      // Antes de soltar a trava da fila, as outras abas ficam sabendo (P2-046-10).
      bracketBroadcast({ type: 'journal', ops: journal });
      await holdBracketHalt();
    }
    return saved;
  });
}
// Guarda o resultado de uma partida. Uma partida já guardada não é trocada por outra.
function enqueueBracketResult(owner, dbId, payload) {
  const entry = { owner, dbId, roundIndex: payload.roundIndex, matchIndex: payload.matchIndex, payload };
  return mutateBracketQueue({ type: 'add', entry });
}
function bracketPendingOf(owner, dbId) {
  return readBracketQueue().filter(e => e.owner === owner && e.dbId === dbId);
}
// ── Estado confirmado de cada chave, para todas as abas ──
function readBracketStates() {
  try {
    const s = JSON.parse(localStorage.getItem(BRACKET_STATE_KEY) || '{}');
    return s && typeof s === 'object' && !Array.isArray(s) ? s : {};
  } catch (e) { return {}; }
}
function confirmedBracketState(owner, dbId) {
  const s = readBracketStates()[owner + ':' + dbId];
  return s && Array.isArray(s.rounds) ? s : null;
}
function bracketProgress(rounds) {
  let n = 0;
  for (const r of rounds || []) for (const m of (r && r.matches) || []) if (m && m.winner) n++;
  return n;
}
// Grava o estado confirmado, sem trocar um mais adiantado por um mais atrasado, e diz se ele
// ficou gravado (conferido por leitura). Sem ele gravado, o resultado não sai da fila: é a
// fila que protege a partida nas outras abas enquanto isso (P2-046-09, rodada 4).
function saveBracketState(owner, dbId, res) {
  return withDeviceLock(BRACKET_QUEUE_LOCK, () => {
    const all = readBracketStates();
    const k = owner + ':' + dbId;
    const cur = all[k];
    const progress = bracketProgress(res.bracketData.rounds);
    if (cur && Array.isArray(cur.rounds) && bracketProgress(cur.rounds) >= progress) return true; // já gravado igual ou mais adiantado
    all[k] = { status: res.status, rounds: res.bracketData.rounds, at: Date.now() };
    // Guarda só as 20 chaves mais recentes.
    const keys = Object.keys(all).sort((a, b) => (all[b].at || 0) - (all[a].at || 0));
    for (const old of keys.slice(20)) delete all[old];
    try {
      localStorage.setItem(BRACKET_STATE_KEY, JSON.stringify(all));
      const back = confirmedBracketState(owner, dbId);
      return !!back && bracketProgress(back.rounds) >= progress;
    } catch (e) { return false; }
  });
}
// Só confirma uma resposta com tudo o que o cliente usa (P3-046-06): status, rodadas com
// partidas, os dois jogadores de cada partida com id, vencedor válido quando houver e, se a
// chave terminou, um prêmio numérico de 0 para cima (0 é prêmio legítimo; a parte
// fracionária é descartada na anotação, como já era).
function validBracketPlayer(p) {
  return !!p && typeof p === 'object' && typeof p.id === 'number' && Number.isFinite(p.id);
}
// Rodada 4 (P3-046-11): a resposta também precisa confirmar o resultado enviado, no contrato
// real do servidor (recordBracketRound em server/tournamentDb.ts):
// - a rodada e a partida enviadas existem na chave devolvida;
// - essa partida tem vencedor, ele é um dos dois jogadores dela e é o vencedor enviado (o
//   servidor grava esse vencedor ou, no reenvio, só devolve duplicate se for o mesmo); se a
//   partida traz placar, é o placar enviado;
// - todo vencedor da chave é um dos dois jogadores da sua partida;
// - "completed" se e só se a última rodada é a final (uma partida) já decidida, que é como o
//   servidor decide o campeão; "abandoned" só chega num reenvio (duplicate) de uma chave que
//   o jogador trocou por outra: confirma a partida, sem prêmio.
function bracketMatchHasPlayer(m, p) {
  return !!p && (p.id === m.p1.id || p.id === m.p2.id);
}
function validBracketResponse(res, item) {
  if (!res || typeof res !== 'object' || (res.status !== 'active' && res.status !== 'completed' && res.status !== 'abandoned')) return false;
  const bd = res.bracketData;
  if (!bd || typeof bd !== 'object' || !Array.isArray(bd.rounds) || !bd.rounds.length) return false;
  for (const r of bd.rounds) {
    if (!r || typeof r !== 'object' || !Array.isArray(r.matches) || !r.matches.length) return false;
    for (const m of r.matches) {
      if (!m || typeof m !== 'object' || !validBracketPlayer(m.p1) || !validBracketPlayer(m.p2)) return false;
      if (m.winner != null && (!validBracketPlayer(m.winner) || !bracketMatchHasPlayer(m, m.winner))) return false;
    }
  }
  if (res.status === 'abandoned' && res.duplicate !== true) return false;
  const last = bd.rounds[bd.rounds.length - 1];
  const decidedFinal = last.matches.length === 1 && !!last.matches[0].winner;
  if (res.status === 'completed' && !decidedFinal) return false;
  if (res.status === 'active' && decidedFinal) return false;
  if (res.status === 'completed') {
    const c = res.coinsAwarded;
    if (typeof c !== 'number' || !Number.isFinite(c) || c < 0) return false;
  }
  if (item) {
    const p = item.payload || {};
    const r = bd.rounds[item.roundIndex];
    const m = r && r.matches[item.matchIndex];
    if (!m || !m.winner) return false;
    const sent = p.winnerPlayer;
    if (!sent || typeof sent.id !== 'number' || m.winner.id !== sent.id) return false;
    if (m.score != null && p.score != null && m.score !== p.score) return false;
  }
  return true;
}
// Anota o prêmio da chave para a conta dona e o aplica ao saldo, pela mesma operação
// protegida dos Piquetes (awardTourneyPrize).
function awardBracketPrize(owner, dbId, coins) {
  return awardTourneyPrize({ ownerId: owner }, 'bracket-db-' + dbId, coins);
}
function bracketRoundsForScreen(rounds) {
  return rounds.map(r => ({
    ...r,
    matches: r.matches.map(m => ({
      ...m,
      p1: { ...m.p1, av: m.p1.avatar },
      p2: { ...m.p2, av: m.p2.avatar },
      winner: m.winner ? { ...m.winner, av: m.winner.avatar } : null,
    })),
  }));
}
function refreshBracketIfShown() {
  const panel = document.getElementById('tourney-panel-bracket');
  if (panel && panel.style.display !== 'none' && typeof renderBracketInner === 'function') renderBracketInner();
}
// A chave na tela recebe o estado do servidor só quando esta resposta é a última pendente
// dela: uma resposta antiga nunca passa por cima de um resultado mais novo (P2-046-02).
function applyBracketResponse(entry, res) {
  if (BRACKET.dbId !== entry.dbId || BRACKET.ownerId !== entry.owner || currentLocalUserId() !== entry.owner) return;
  if (bracketPendingOf(entry.owner, entry.dbId).length) return;
  BRACKET.rounds = bracketRoundsForScreen(res.bracketData.rounds);
  if (res.status === 'completed' && res.champion) {
    toast(res.champion.name === TT_P.name ? '🏆 Você é o Campeão!' : '🎖️ Torneio finalizado!', 'unlock', 4000);
  }
  refreshBracketIfShown();
}
// Outra aba confirmou um resultado ou mudou a fila: esta aba mostra o estado confirmado
// mais adiantado, com os pendentes por cima (P2-046-07).
function syncBracketFromSaved() {
  if (!BRACKET.dbId || currentLocalUserId() !== BRACKET.ownerId) return;
  const st = confirmedBracketState(BRACKET.ownerId, BRACKET.dbId);
  // Partidas mostradas como jogadas que ainda esperam o servidor não contam como confirmadas.
  const pending = bracketPendingOf(BRACKET.ownerId, BRACKET.dbId).length;
  if (st && bracketProgress(st.rounds) >= bracketProgress(BRACKET.rounds) - pending) {
    BRACKET.rounds = bracketRoundsForScreen(st.rounds);
  }
  overlayPendingBracketResults(BRACKET);
  refreshBracketIfShown();
}
// Envia a fila da conta conectada, em ordem, um resultado por vez.
function flushBracketQueue() {
  return withDeviceLock(BRACKET_SEND_LOCK, async () => {
    const me = currentLocalUserId();
    if (me === undefined || me === null) return;
    // Alterações que ficaram sem gravar: grava antes de enviar qualquer coisa. Sem
    // gravação, não há progresso garantido: para aqui.
    if (BRACKET_QUEUE_JOURNAL.length && !(await mutateBracketQueue(null))) return;
    let retries = 0;
    for (;;) {
      // P3-046-05: a conta dona precisa continuar conectada antes de cada envio.
      if (currentLocalUserId() !== me) return;
      // P2-046-10: outra aba parou por não conseguir gravar a fila: ninguém envia até ela
      // gravar (ou fechar). Ela avisa quando gravar.
      if (await bracketHaltedElsewhere()) return;
      // P2-046-13 (rodada 5): a conta pode ter mudado durante a consulta acima.
      if (currentLocalUserId() !== me) return;
      const blocked = new Set();
      let item = null;
      for (const e of readBracketQueue()) {
        if (e.owner !== me) continue;
        if (e.conflict) { blocked.add(e.dbId); continue; }
        if (!blocked.has(e.dbId)) { item = e; break; }
      }
      if (!item) return;
      let res, err = null;
      // Conferida de novo logo antes de enviar: nenhuma requisição sai com outra conta.
      if (currentLocalUserId() !== me) return;
      try { res = await trpcMutation('tournament.recordMatchResult', item.payload); }
      catch (e) { err = e; }
      // Recusa que chega depois de a conta mudar durante a requisição pode ser da sessão nova
      // (por exemplo, "acesso negado"): não marca a pendência como conflito; ela fica como
      // está e sai de novo quando a dona voltar.
      if (err && currentLocalUserId() !== me) return;
      if (!err && !validBracketResponse(res, item)) err = { invalidResponse: true };
      if (err) {
        const kind = err.invalidResponse ? 'transient' : tourneySendFailure(err);
        if (kind === 'definitive') {
          const kept = await mutateBracketQueue({ type: 'mark', key: bracketEntryKey(item), change: { conflict: { code: err.code || null, message: err.message || '' } } });
          console.warn('Chave: o servidor recusou um resultado; ele fica guardado para conferência.', err);
          if (currentLocalUserId() === me) toast('O servidor não aceitou um resultado da chave. Ele ficou guardado para conferência.', 'info', 5000);
          if (!kept) return; // marcação sem gravar: vale nesta aba, e o envio para
          continue;
        }
        if (kind === 'session') return;
        if (++retries >= BRACKET_SEND_RETRIES) { console.warn('Chave: servidor indisponível; o resultado fica guardado.', err); return; }
        await new Promise(r => setTimeout(r, BRACKET_WAIT_MS(retries)));
        continue;
      }
      retries = 0;
      if (res.status === 'completed') {
        // P3-046-15: o título do campeão fica anotado antes, como o prêmio.
        if (item.dbId && bracketChampionIsMe(res) && !(await notePendingBracketTitle(item.owner, item.dbId))) {
          console.warn('Chave: não foi possível anotar o título no aparelho; o resultado fica na fila.');
          return;
        }
        // Prêmio anotado antes de o resultado sair da fila: se falhar, o resultado fica e o
        // reenvio traz o mesmo prêmio de novo. (validBracketResponse garante o valor.)
        if (!(await awardBracketPrize(item.owner, item.dbId, res.coinsAwarded))) {
          console.warn('Chave: não foi possível anotar o prêmio no aparelho; o resultado fica na fila.');
          return;
        }
      }
      if (!(await saveBracketState(item.owner, item.dbId, res))) {
        // P2-046-09: sem o estado confirmado gravado, o resultado fica na fila (é ela que
        // impede as outras abas de jogar a partida de novo) e o envio para. Quando o aparelho
        // voltar a gravar, o reenvio volta como duplicate e o prêmio já pago não entra de novo.
        console.warn('Chave: não foi possível gravar o estado confirmado; o resultado fica na fila.');
        return;
      }
      const removed = await mutateBracketQueue({ type: 'remove', key: bracketEntryKey(item) });
      applyBracketResponse(item, res);
      if (!removed) {
        // A saída da fila não gravou: nesta aba ela vale (não reenvia), mas não há progresso
        // gravado. Para; o próximo carregamento, login ou retorno da rede tenta gravar.
        console.warn('Chave: não foi possível gravar a fila; o envio para até o aparelho voltar a gravar.');
        return;
      }
    }
  }).catch(e => console.warn('Chave: erro no envio da fila', e));
}
// Partidas da chave na tela que ainda esperam o servidor aparecem como jogadas.
function overlayPendingBracketResults(b) {
  for (const e of bracketPendingOf(b.ownerId, b.dbId)) {
    const m = b.rounds[e.roundIndex] && b.rounds[e.roundIndex].matches[e.matchIndex];
    const w = e.payload.winnerPlayer;
    if (m && !m.winner && w) { m.winner = { ...w, av: w.avatar }; m.score = e.payload.score; }
  }
}
// Pode jogar esta partida agora? Não, se ela já tem vencedor (nesta tela ou no estado
// confirmado gravado por qualquer aba), se já tem resultado guardado, se uma rodada
// anterior ainda não foi confirmada pelo servidor, ou se algum resultado da chave espera
// conferência (P2-046-02 e P2-046-07).
function bracketMatchBlocked(roundIdx, matchIdx) {
  if (!BRACKET.dbId) return null;
  const pend = bracketPendingOf(BRACKET.ownerId, BRACKET.dbId);
  if (pend.some(e => e.conflict)) return 'Um resultado desta chave ficou guardado para conferência.';
  if (pend.some(e => e.roundIndex === roundIdx && e.matchIndex === matchIdx)) return 'Esta partida já foi jogada e está esperando o servidor confirmar.';
  const st = confirmedBracketState(BRACKET.ownerId, BRACKET.dbId);
  const done = st && st.rounds[roundIdx] && Array.isArray(st.rounds[roundIdx].matches) && st.rounds[roundIdx].matches[matchIdx];
  const local = BRACKET.rounds[roundIdx] && BRACKET.rounds[roundIdx].matches[matchIdx];
  if ((done && done.winner) || (local && local.winner)) {
    syncBracketFromSaved();
    return 'Esta partida já foi confirmada.';
  }
  if (pend.some(e => e.roundIndex < roundIdx)) return 'Aguardando o servidor confirmar a rodada anterior.';
  return null;
}
// Quando a conta muda (login), entrega o prêmio guardado dela e retoma o envio dos
// resultados do torneio dela que ficaram esperando.
function onTourneyAccountChanged() {
  applyPendingTourneyPrizes();
  restoreTourneyForCurrentUser();
  resumeTourneyQueuesForCurrentUser();
  flushBracketQueue();
  if (document.getElementById('tourney-body')) renderTournament();
}
// Rede de volta: aplica o prêmio que ficou sem gravar no saldo (P2-046-03) e retoma as filas.
window.addEventListener('online', () => { applyPendingTourneyPrizes(); flushBracketQueue(); resumeTourneyQueuesForCurrentUser(); });
window.addEventListener('load', () => { try { applyPendingTourneyPrizes(); flushBracketQueue(); } catch (e) {} });
// Outra aba aplicou um prêmio: esta aba passa a ver o saldo gravado, para não gravar por cima
// um saldo velho. Outra aba confirmou um resultado da chave ou mudou a fila: esta aba mostra
// o estado confirmado (P2-046-07).
window.addEventListener('storage', e => {
  if (e.key === 'truco_P5') { try { adoptSavedTourneyPrizes(); } catch (_) {} }
  if (e.key === BRACKET_STATE_KEY || e.key === BRACKET_QUEUE_KEY) { try { syncBracketFromSaved(); } catch (_) {} }
});

// O torneio em memória pertence à conta que o criou.
function tourneyIsMine(t) {
  let lu = null;
  try { lu = JSON.parse(localStorage.getItem('truco_local_user') || 'null'); } catch (e) {}
  return !!lu && (lu.id ?? null) === t.ownerId;
}

function playTourneyRound() {
  if (!TOURNEY.active || TOURNEY.finished || TOURNEY.round >= TOURNEY.opponents.length || !tourneyIsMine(TOURNEY)) return;
  const ch = TOURNEY.opponents[TOURNEY.round];
  TOURNEY.startScore = { ...TT_P };
  const prevGame = TT_G;
  startGame(ch);
  // Só esta partida, iniciada pelo botão Jogar, pertence ao torneio: guarda de qual
  // torneio (uid) e de qual rodada ela é. Partidas iniciadas por outros caminhos nascem sem vínculo.
  if (TT_G !== prevGame) TT_G.tourney = { uid: TOURNEY.uid, round: TOURNEY.round };
  show('game');
}

// Chamado por endGame(): devolve a instância do torneio se, e só se, a partida que
// terminou é a rodada esperada de um torneio em andamento. O vínculo é consumido uma vez.
function claimTourneyRound() {
  const bind = TT_G && TT_G.tourney;
  if (!bind) return null;
  TT_G.tourney = null;
  const t = TOURNEY;
  if (!t.active || t.finished || bind.uid !== t.uid || bind.round !== t.round) return null;
  if (!tourneyIsMine(t)) return null; // outra conta entrou no meio da partida
  if (t.round >= t.opponents.length || (t.results && t.results[t.round])) return null;
  return t;
}

// Hook into endGame for tournament
// ══════════════════════════════════════════════════════════════
//  OVERRIDE startGame TO TRACK TIME + SAVE + TIPS
// ══════════════════════════════════════════════════════════════
// Auto-save game state every move
const _origAiPlay=aiPlay;
// ══════════════════════════════════════════════════════════════
//  ENHANCED AI PHRASES — contextual
// ══════════════════════════════════════════════════════════════
// Override bubbleSay to use context in key moments

// Patch aiPlay to use contextual phrases
// Patch checkRound to give contextual feedback
// ══════════════════════════════════════════════════════════════
//  ENHANCED ONLINE — real state sync
// ══════════════════════════════════════════════════════════════
// Deterministic deck from seed
function seededRandom(seed){
  let s=seed;
  return ()=>{s=(s*1664525+1013904223)&0xffffffff;return(s>>>0)/0xffffffff;};
}
function makeDeckSeeded(seed){
  const rng=seededRandom(seed);
  const d=[];
  for(const s of SUITS)for(const r of RANKS)d.push({id:`${r}-${s}`,rank:r,suit:s,tv:tv(r,s),ev:ev(r)});
  // Fisher-Yates with seeded rng
  for(let i=d.length-1;i>0;i--){const j=Math.floor(rng()*(i+1));[d[i],d[j]]=[d[j],d[i]];}
  return d;
}


// Enhanced handleNet for real game sync
// Override humanPlay for online to also send move
// Send chat message


// ══════════════════════════════════════════════════════════════
//  PWA SERVICE WORKER REGISTRATION
// ══════════════════════════════════════════════════════════════
function registerSW(){
  if('serviceWorker' in navigator){
    // Inline SW via blob URL since we're a single HTML file
    const swCode=`
const CACHE='truco-v6';
self.addEventListener('install',e=>e.waitUntil(caches.open(CACHE).then(c=>c.add(location.href)).then(()=>self.skipWaiting())));
self.addEventListener('activate',e=>e.waitUntil(self.clients.claim()));
self.addEventListener('fetch',e=>e.respondWith(caches.match(e.request).then(r=>r||fetch(e.request))));`;
    try{
      const blob=new Blob([swCode],{type:'application/javascript'});
      const url=URL.createObjectURL(blob);
      navigator.serviceWorker.register(url).catch(()=>{});
    }catch(e){}
  }
}

// ══════════════════════════════════════════════════════════════
//  ACCESSIBILITY — aria labels
// ══════════════════════════════════════════════════════════════
function applyA11y(){
  // Add aria-labels to key elements
  const hand=document.getElementById('p-hand');
  if(hand)hand.setAttribute('aria-label','Suas cartas');
  const aiTbl=document.getElementById('ai-tbl');
  if(aiTbl)aiTbl.setAttribute('aria-label','Cartas do adversário na mesa');
  const huTbl=document.getElementById('hu-tbl');
  if(huTbl)huTbl.setAttribute('aria-label','Suas cartas na mesa');
}

// ══════════════════════════════════════════════════════════════
//  INIT
// ══════════════════════════════════════════════════════════════
loadP();loadCfg();applyTheme();applyCfg();renderHome();registerSW();
// Check for saved game
window.addEventListener('load',()=>{
  applyA11y();
  // Partida salva: oferecida só depois de a sessão ser confirmada pelo servidor (cpuSaveSessionChecked).
  CPU_SAVE_LOADED=true;cpuSaveMaybeOffer();
});


// ─── BLOCK 2 ───
// ══════════════════════════════════════════════════════════════════════
//  INTERNACIONALIZAÇÃO (i18n)
// ══════════════════════════════════════════════════════════════════════
const LANGS = {
  'pt-BR': {
    ranking:'Ranking Global', achievements:'Conquistas', settings:'Configurações',
    yourTurn:'▶ Sua vez', aiThinking:'⏳ Bagual pensa...', draw:'Empate na rodada.',
    youWonRound:'Você ganhou a rodada.', aiWonRound:'Bagual ganhou a rodada.',
    youWonHand:'Você ganhou a mão!', aiWonHand:'Bagual ganhou a mão!',
    wantIt:'Quero!', dontWant:'Não quero', run:'Correr',
    envido:'Envido', realEnvido:'Real Envido', faltaEnvido:'Falta Envido',
    flor:'Flor!', contraFlor:'Contra-Flor!',
    truco:'Truco!', retruco:'Retruco!', vale4:'Vale Quatro!',
    youWon:'Ganhou!', youLost:'Perdeu...', revenge:'Revanche!', lobby:'Lobby',
    mano:'MÃO', youAreMano:'👑 Você é a mão',
    timeUp:'Tempo esgotado! Carta automática.',
    welcome:'Buenas, vivente!',
  },
  'es': {
    ranking:'Ranking Global', achievements:'Logros', settings:'Configuración',
    yourTurn:'▶ Tu turno', aiThinking:'⏳ Pensando...', draw:'Empate en la ronda.',
    youWonRound:'Ganaste la ronda.', aiWonRound:'El rival ganó la ronda.',
    youWonHand:'¡Ganaste la mano!', aiWonHand:'¡El rival ganó la mano!',
    wantIt:'¡Quiero!', dontWant:'No quiero', run:'Huir',
    envido:'Envido', realEnvido:'Real Envido', faltaEnvido:'Falta Envido',
    flor:'¡Flor!', contraFlor:'¡Contraflor!',
    truco:'¡Truco!', retruco:'¡Retruco!', vale4:'¡Vale Cuatro!',
    youWon:'¡Ganaste!', youLost:'Perdiste...', revenge:'¡Revancha!', lobby:'Lobby',
    mano:'MANO', youAreMano:'👑 Eres el mano',
    timeUp:'¡Tiempo! Carta automática.',
    welcome:'¡Buenas, viviente!',
  },
  'en': {
    ranking:'Global Ranking', achievements:'Achievements', settings:'Settings',
    yourTurn:'▶ Your turn', aiThinking:'⏳ Thinking...', draw:'Round draw.',
    youWonRound:'You won the round.', aiWonRound:'Opponent won the round.',
    youWonHand:'You won the hand!', aiWonHand:'Opponent won the hand!',
    wantIt:"I'm in!", dontWant:'Pass', run:'Fold',
    envido:'Envido', realEnvido:'Real Envido', faltaEnvido:'Final Envido',
    flor:'Flor!', contraFlor:'Contra-Flor!',
    truco:'Truco!', retruco:'Retruco!', vale4:'Vale Four!',
    youWon:'You won!', youLost:'You lost...', revenge:'Rematch!', lobby:'Lobby',
    mano:'FIRST', youAreMano:'👑 You go first',
    timeUp:'Time up! Auto play.',
    welcome:'Good game!',
  }
};
const LANG_ORDER = ['pt-BR','es','en'];
let currentLang = localStorage.getItem('truco_lang') || 'pt-BR';

function t(key) { return (LANGS[currentLang]||LANGS['pt-BR'])[key] || key; }

function applyI18n() {
  document.querySelectorAll('[data-i18n]').forEach(el => {
    const key = el.getAttribute('data-i18n');
    if(LANGS[currentLang]&&LANGS[currentLang][key]) el.textContent = LANGS[currentLang][key];
  });
}

function cycleLang() {
  const idx = LANG_ORDER.indexOf(currentLang);
  currentLang = LANG_ORDER[(idx+1) % LANG_ORDER.length];
  localStorage.setItem('truco_lang', currentLang);
  applyI18n();
  const labels = {'pt-BR':'🇧🇷','es':'🇦🇷','en':'🇺🇸'};
  toast(`Idioma: ${labels[currentLang]} ${currentLang}`, 'info');
}

// ══════════════════════════════════════════════════════════════════════
//  ELO RANKING SYSTEM
// ══════════════════════════════════════════════════════════════════════
const ELO_K = 32;
const DIVISIONS = [
  {name:'Peão',      min:0,    max:999,  cls:'div-peao',    icon:'🤠'},
  {name:'Tropeiro',  min:1000, max:1199, cls:'div-tropeiro', icon:'🐎'},
  {name:'Gaúcho',    min:1200, max:1399, cls:'div-gaucho',   icon:'⭐'},
  {name:'Gaudério',  min:1400, max:1599, cls:'div-gaudério', icon:'🌟'},
  {name:'Lenda do Pago', min:1600, max:9999, cls:'div-lenda',icon:'🏆'},
];

function getDivision(elo) {
  return DIVISIONS.slice().reverse().find(d => elo >= d.min) || DIVISIONS[0];
}

function calcElo(myElo, oppElo, won) {
  const expected = 1 / (1 + Math.pow(10, (oppElo - myElo) / 400));
  const score = won ? 1 : 0;
  return Math.round(myElo + ELO_K * (score - expected));
}

function getMyElo() { return parseInt(localStorage.getItem('truco_elo') || '1000'); }
function setMyElo(elo) { localStorage.setItem('truco_elo', String(Math.max(0, elo))); }

// Simulated leaderboard (real one would come from Supabase)
function getLeaderboard() {
  const stored = localStorage.getItem('truco_leaderboard');
  if(stored) return JSON.parse(stored);
  // Seed with AI character "players"
  return [
    {name:'Gauchão', elo:1050, wins:142, div:'Tropeiro'},
    {name:'Serrana', elo:1380, wins:289, div:'Gaúcho'},
    {name:'Farroupilha', elo:1155, wins:201, div:'Tropeiro'},
    {name:'Pampeano', elo:1520, wins:445, div:'Gaudério'},
    {name:'Pescador', elo:1680, wins:612, div:'Lenda do Pago'},
    {name:'Prenda', elo:1240, wins:178, div:'Gaúcho'},
    {name:'Missioneiro', elo:1310, wins:234, div:'Gaúcho'},
    {name:'Peão Campeiro', elo:1090, wins:156, div:'Tropeiro'},
  ];
}

function updateLeaderboard(myElo) {
  const board = getLeaderboard();
  const myName = TT_P.name;
  const existing = board.find(e => e.name === myName);
  const div = getDivision(myElo);
  if(existing) { existing.elo = myElo; existing.wins = TT_P.wins; existing.div = div.name; }
  else board.push({name:myName, elo:myElo, wins:TT_P.wins, div:div.name});
  board.sort((a,b) => b.elo - a.elo);
  localStorage.setItem('truco_leaderboard', JSON.stringify(board));
}

// ══════════════════════════════════════════════════════════════════════
//  ACHIEVEMENTS SYSTEM
// ══════════════════════════════════════════════════════════════════════
const ACHIEVEMENTS = [
  {id:'first_win',     ico:'🎉', name:'Primeira Vitória',      desc:'Vença sua primeira partida',              check:()=>TT_P.wins>=1},
  {id:'streak3',       ico:'🔥', name:'Toque de Mida',          desc:'Vença 3 partidas seguidas',               check:()=>TT_P.streak>=3||TT_P.bestStreak>=3},
  {id:'streak5',       ico:'⚡', name:'Invencível',             desc:'Vença 5 partidas seguidas',               check:()=>TT_P.streak>=5||TT_P.bestStreak>=5},
  {id:'streak10',      ico:'👑', name:'Lenda Viva',             desc:'Vença 10 partidas seguidas',              check:()=>TT_P.bestStreak>=10},
  {id:'wins10',        ico:'🌟', name:'Truqueiro de Lei',       desc:'Vença 10 partidas',                       check:()=>TT_P.wins>=10},
  {id:'wins50',        ico:'🏆', name:'Mestre do Pago',         desc:'Vença 50 partidas',                       check:()=>TT_P.wins>=50},
  {id:'wins100',       ico:'💎', name:'Lenda do Pago',          desc:'Vença 100 partidas',                      check:()=>TT_P.wins>=100},
  {id:'beat_curupira', ico:'🎣', name:'Rei do Litoral',         desc:'Derrote o Pescador',                      check:()=>(TT_P.charStats.curupira?.wins||0)>=1},
  {id:'all_chars',     ico:'🎭', name:'Conhece Todos',          desc:'Jogue contra todos os personagens',       check:()=>Object.keys(TT_P.charStats).length>=8},
  {id:'unlock_all',    ico:'🔓', name:'Desbloqueou Tudo',       desc:'Desbloqueie todos os personagens',        check:()=>TT_P.unlocked.length>=8},
  {id:'truco_bluff',   ico:'🃏', name:'Malandragem',            desc:'Ganhe 10 partidas com personagem blefador',check:()=>(TT_P.charStats.farroupilha?.wins||0)+(TT_P.charStats.curupira?.wins||0)>=10},
  {id:'coins100',      ico:'🪙', name:'Poupador',               desc:'Acumule 100 moedas',                      check:()=>TT_P.coins>=100},
  {id:'coins500',      ico:'💰', name:'Rico do Pago',           desc:'Acumule 500 moedas',                      check:()=>TT_P.coins>=500},
  {id:'level5',        ico:'⭐', name:'Experiente',             desc:'Alcance o nível 5',                       check:()=>lvlOf(TT_P.xp)>=5},
  {id:'level10',       ico:'🌠', name:'Veterano',               desc:'Alcance o nível 10',                      check:()=>lvlOf(TT_P.xp)>=10},
  {id:'first_flor',    ico:'🌸', name:'Florzinha',              desc:'Vença uma partida com Flor',              check:()=>(TT_P.advStats?.florWins||0)>=1},
  {id:'perfect_env',   ico:'🎯', name:'Envideiro',              desc:'Vença 20 rodadas de Envido',              check:()=>(TT_P.advStats?.envidoWins||0)>=20},
  {id:'manilha_win',   ico:'★',  name:'A Carta Mais Forte',    desc:'Ganhe uma rodada com manilha máxima (v14)',check:()=>(TT_P.advStats?.manilhaWins||0)>=1},
  {id:'tourney_win',   ico:'🏟️', name:'Campeão do Pago',       desc:'Vença um torneio completo',               check:()=>(TT_P.advStats?.tourneyWins||0)>=1},
  {id:'comeback',      ico:'⚔️', name:'Virada Épica',           desc:'Vença uma partida estando 0×8',           check:()=>(TT_P.advStats?.comebacks||0)>=1},
];

function checkAchievements(ctx={}) {
  const unlocked = TT_P.unlockedAch || [];
  let newOnes = [];
  ACHIEVEMENTS.forEach(ach => {
    if(!unlocked.includes(ach.id) && ach.check()) {
      unlocked.push(ach.id);
      newOnes.push(ach);
    }
  });
  TT_P.unlockedAch = unlocked;
  saveP();
  if(newOnes.length) {
    newOnes.forEach((ach,i) => setTimeout(() => showAchToast(ach), i*2000));
  }
}

function showAchToast(ach) {
  const el = document.getElementById('ach-toast');
  document.getElementById('ach-toast-ico').textContent = ach.ico;
  document.getElementById('ach-toast-name').textContent = ach.name;
  document.getElementById('ach-toast-desc').textContent = ach.desc;
  el.classList.remove('hidden');
  SFX.unlock && SFX.unlock();
  setTimeout(() => el.classList.add('hidden'), 4000);
}

function renderAchievements() {
  const body = document.getElementById('ach-body');
  const unlocked = TT_P.unlockedAch || [];
  const total = ACHIEVEMENTS.length;
  const done = ACHIEVEMENTS.filter(a => unlocked.includes(a.id)).length;

  const cards = ACHIEVEMENTS.map(ach => {
    const isUnlocked = unlocked.includes(ach.id);
    return `<div class="ach-card ${isUnlocked?'unlocked':'locked'}">
      ${isUnlocked?'<span class="ach-badge">✓</span>':''}
      <span class="ach-ico">${ach.ico}</span>
      <div class="ach-name">${ach.name}</div>
      <div class="ach-desc">${ach.desc}</div>
    </div>`;
  }).join('');

  body.innerHTML = `
    <div style="background:var(--gold-bg);border:1px solid var(--gold-bdr);border-radius:var(--r2);padding:.85rem;text-align:center;margin-bottom:.9rem">
      <div style="font-size:.65rem;color:var(--txt3);text-transform:uppercase;letter-spacing:.1em">Progresso</div>
      <div style="font-size:2rem;font-weight:900;color:var(--gold-d);font-family:Georgia,serif">${done}<span style="font-size:1rem;color:var(--txt3)">/${total}</span></div>
      <div style="height:6px;background:var(--bdr);border-radius:3px;margin:.5rem 0;overflow:hidden"><div style="height:100%;width:${Math.round(done/total*100)}%;background:var(--gold-l);border-radius:3px;transition:width .8s"></div></div>
    </div>
    <div class="ach-grid">${cards}</div>`;
}

// ══════════════════════════════════════════════════════════════════════
//  ADVANCED STATISTICS
// ══════════════════════════════════════════════════════════════════════
function initAdvStats() {
  if(!TT_P.advStats) TT_P.advStats = {
    trucosCalled:0, trucosWon:0, trucosLost:0,
    envidoCalled:0, envidoWins:0, envidoLosses:0,
    florWins:0, manilhaWins:0, manoWins:0, manoLosses:0,
    comebacks:0, tourneyWins:0,
    avgEnvidoPts:0, envidoCount:0,
    roundsPlayed:0, handsPlayed:0,
    ptsByChar:{},
  };
}

function trackStat(key, val=1) {
  initAdvStats();
  if(typeof TT_P.advStats[key] === 'number') TT_P.advStats[key] += val;
  else TT_P.advStats[key] = val;
  saveP();
}

function renderAdvStats() {
  initAdvStats();
  const s = TT_P.advStats;
  const body = document.getElementById('stats-body');
  const wr = TT_P.games ? Math.round(TT_P.wins/TT_P.games*100) : 0;
  const trucoAcc = s.trucosCalled ? Math.round(s.trucosWon/s.trucosCalled*100) : 0;
  const envAcc = s.envidoCalled ? Math.round(s.envidoWins/s.envidoCalled*100) : 0;
  const manoWR = (s.manoWins+s.manoLosses) ? Math.round(s.manoWins/(s.manoWins+s.manoLosses)*100) : 0;
  const avgEnv = s.envidoCount ? Math.round(s.avgEnvidoPts/s.envidoCount) : 0;
  const myElo = getMyElo();
  const myDiv = getDivision(myElo);

  body.innerHTML = `
    <div class="mini-stats-row">
      ${[['ELO',myElo,'var(--gold-d)'],['Nível',lvlOf(TT_P.xp),'var(--blue)'],['Conquistas',(TT_P.unlockedAch||[]).length+'/'+ACHIEVEMENTS.length,'var(--green)']].map(([l,v,c])=>`<div class="mini-stat"><div class="mini-stat-val" style="color:${c}">${v}</div><div class="mini-stat-lbl">${l}</div></div>`).join('')}
    </div>
    <div class="stat-chart">
      <div class="stat-chart-title">Desempenho Geral</div>
      <div class="bar-chart">
        ${[['% Vitória',wr,'var(--green)'],['Truco Ganho',trucoAcc,'var(--red)'],['Envido Ganho',envAcc,'var(--gold-l)'],['Vitória como Mano',manoWR,'var(--blue)']].map(([l,v,c])=>`
          <div class="bar-row">
            <span class="bar-lbl">${l}</span>
            <div class="bar-track"><div class="bar-fill" style="width:${v}%;background:${c}"></div></div>
            <span class="bar-val">${v}%</span>
          </div>`).join('')}
      </div>
    </div>
    <div class="stat-chart">
      <div class="stat-chart-title">Detalhes de Jogo</div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:.5rem">
        ${[['Mãos jogadas',s.handsPlayed||0],['Rodadas',s.roundsPlayed||0],['Trucos chamados',s.trucosCalled||0],['Flores cantadas',s.florWins||0],['Manilhas jogadas',s.manilhaWins||0],['Média Envido',avgEnv+'pts']].map(([l,v])=>`<div style="background:var(--surf);border:1px solid var(--bdr);border-radius:var(--r);padding:.5rem;text-align:center"><div style="font-size:1rem;font-weight:700;color:var(--txt)">${v}</div><div style="font-size:.6rem;color:var(--txt3)">${l}</div></div>`).join('')}
      </div>
    </div>
    <div class="stat-chart">
      <div class="stat-chart-title">Por personagem (top 5)</div>
      ${Object.entries(TT_P.charStats||{}).sort((a,b)=>(b[1].wins||0)-(a[1].wins||0)).slice(0,5).map(([id,s])=>{
        const ch=CHARS.find(c=>c.id===id);if(!ch)return'';
        const tot=(s.wins||0)+(s.losses||0);
        const pct=tot?Math.round((s.wins||0)/tot*100):0;
        return `<div class="bar-row"><span class="bar-lbl">${charAvatarHTML(ch)} ${ch.name}</span><div class="bar-track"><div class="bar-fill" style="width:${pct}%;background:var(--green)"></div></div><span class="bar-val">${s.wins||0}v ${pct}%</span></div>`;
      }).join('')}
    </div>
    <button class="mb mb-sec" onclick="show('profile-scr')">← Voltar ao Perfil</button>`;
}

// ══════════════════════════════════════════════════════════════════════
//  SUPABASE INTEGRATION (config & stubs — works with any Supabase project)
// ══════════════════════════════════════════════════════════════════════
const SUPABASE_CFG = {
  url: localStorage.getItem('sb_url') || '',
  key: localStorage.getItem('sb_key') || '',
};
let TT_SB = null; // Supabase client

async function initSupabase() {
  if(!SUPABASE_CFG.url || !SUPABASE_CFG.key) return false;
  try {
    // Dynamic import of Supabase client
    const { createClient } = await import('https://esm.sh/@supabase/supabase-js@2');
    TT_SB = createClient(SUPABASE_CFG.url, SUPABASE_CFG.key);
    return true;
  } catch(e) { return false; }
}

async function sbSavePlayer() {
  if(!TT_SB) return;
  try {
    await TT_SB.from('players').upsert({
      id: TT_P.name + '_' + (TT_P.deviceId||''),
      name: TT_P.name,
      elo: getMyElo(),
      wins: TT_P.wins,
      losses: TT_P.losses,
      xp: TT_P.xp,
      updated_at: new Date().toISOString(),
    }, {onConflict:'id'});
  } catch(e) {}
}

async function sbLoadRanking() {
  if(!TT_SB) return null;
  try {
    const { data } = await TT_SB.from('players').select('name,elo,wins').order('elo',{ascending:false}).limit(50);
    return data;
  } catch(e) { return null; }
}


async function sbGetLiveRooms() {
  if(!TT_SB) return [];
  try {
    const { data } = await TT_SB.from('rooms').select('*').eq('status','playing').order('created_at',{ascending:false}).limit(20);
    return data||[];
  } catch(e) { return []; }
}

function configureSupabase() {
  const url = prompt('URL do seu projeto Supabase (ex: https://xxx.supabase.co):', SUPABASE_CFG.url);
  if(!url) return;
  const key = prompt('Chave anônima (anon key):', SUPABASE_CFG.key);
  if(!key) return;
  localStorage.setItem('sb_url', url);
  localStorage.setItem('sb_key', key);
  SUPABASE_CFG.url = url;
  SUPABASE_CFG.key = key;
  initSupabase().then(ok => toast(ok ? '✅ Supabase conectado!' : '❌ Erro na conexão', ok?'win':'lose'));
}

// ══════════════════════════════════════════════════════════════════════
//  SPECTATOR MODE
// ══════════════════════════════════════════════════════════════════════
let spectatingConn = null;

async function loadLiveRooms() {
  const body = document.getElementById('live-rooms');
  body.innerHTML = '<div style="color:var(--txt3);font-style:italic;text-align:center;padding:1rem">Procurando partidas...</div>';
  
  // Try Supabase first
  const sbRooms = await sbGetLiveRooms();
  
  // Also check local PeerJS broadcast (rooms announced via localStorage)
  const localRooms = JSON.parse(localStorage.getItem('truco_live_rooms') || '[]')
    .filter(r => Date.now() - r.ts < 300000); // 5 min timeout
  
  const allRooms = [...sbRooms, ...localRooms];
  
  if(!allRooms.length) {
    body.innerHTML = `<div style="color:var(--txt3);font-style:italic;font-size:.78rem;text-align:center;padding:1.5rem">
      Nenhuma partida ao vivo no momento.<br><br>
      <strong>Para aparecer aqui:</strong> crie uma sala no modo online e marque como "pública".
      ${SUPABASE_CFG.url?'':'<br><br><button class="mb mb-sec" onclick="configureSupabase()" style="margin-top:.5rem;font-size:.75rem">Conectar Supabase para ranking global</button>'}
    </div>`;
    return;
  }
  
  body.innerHTML = allRooms.map(r => `
    <div class="live-room" onclick="joinAsSpectator('${r.code||r.id}')">
      <div style="font-size:1.4rem">${r.mode==='2v2'?'🤝':r.mode==='3v3'?'👥':'⚔️'}</div>
      <div class="live-room-info">
        <div class="live-room-players"><span class="live-dot"></span>${escapeRoomText(r.host_name||'Jogador')} vs ${escapeRoomText(r.guest_name||'Adversário')}</div>
        <div class="live-room-score">Código: ${r.code||r.id} · ${r.mode||'1v1'}</div>
        <div class="live-room-specs">${r.spectators||0} assistindo</div>
      </div>
      <div style="font-size:.75rem;color:var(--blue);font-weight:600">Assistir →</div>
    </div>`).join('');
}

function joinAsSpectator(roomCode) {
  if(spectatingConn) { try{spectatingConn.close();}catch(e){} }
  toast('Conectando como espectador...', 'info');
  
  if(!peer) { if (typeof window.Peer !== 'function') { toast('Chamadas locais não estão disponíveis nesta versão.', 'warn'); return; } const p=new window.Peer(null,{debug:0}); peer=p; }
  spectatingConn = peer.connect(roomCode + '_spec');
  spectatingConn.on('open', () => {
    spectatingConn.send({type:'spectator_join', name:TT_P.name});
    show('game');
    // Mark as spectator mode
    TT_G.spectating = true;
    TT_G.char = {name:'Espectador',av:'👁️',loc:'',style:'',slangs:[]};
    document.getElementById('g-ai-lbl').textContent = 'Jogo ao vivo';
    toast('Assistindo ao vivo 👁️', 'info');
  });
  spectatingConn.on('data', data => {
    if(data.type === 'game_state') {
      // Apply received state to display
      Object.assign(TT_G, data.state);
      renderAll();
    }
  });
  spectatingConn.on('error', () => toast('Sala não encontrada', 'lose'));
}

// Broadcast game state to spectators when online
// Announce room as live
// ══════════════════════════════════════════════════════════════════════
//  CARD DEAL ANIMATION
// ══════════════════════════════════════════════════════════════════════
function animateDeal() {
  // Distribuição devagar, uma carta de cada vez (fxDealBegin: ritmo, som e voo de cada carta). Contra a máquina
  // as cartas já nascem escondidas em renderHand/renderAICards. Devolve quanto falta até a última chegar
  // (0 com os efeitos desligados: as cartas aparecem de uma vez).
  const felt = document.querySelector('.felt');
  if(!felt || !TT_G.pHand) return 0;
  const count = Math.max(TT_G.pHand.length, TT_G.aiHand.length);
  const hand = TT_G.handNo, gen = TT_G._gen;
  const ms = fxDealBegin({me:'p-hand', opp:'ai-bks'}, '.felt', count, () => TT_G.handNo === hand && TT_G._gen === gen, {screen:'game'});
  if(!ms) return 0;
  const pile = document.createElement('div');
  pile.className = 'deck-pile';
  felt.appendChild(pile);
  setTimeout(() => pile.remove(), ms);
  return ms;
}

// ══════════════════════════════════════════════════════════════════════
//  GAME LOGIC TESTS
// ══════════════════════════════════════════════════════════════════════
function runTests() {
  const results = document.getElementById('test-results');
  results.innerHTML = '';
  let pass = 0, fail = 0;

  function test(name, fn) {
    try {
      const ok = fn();
      const div = document.createElement('div');
      div.className = ok ? 'test-pass' : 'test-fail';
      div.innerHTML = `<span>${ok?'✅':'❌'}</span><span>${name}</span>`;
      results.appendChild(div);
      if(ok) pass++; else fail++;
    } catch(e) {
      const div = document.createElement('div');
      div.className = 'test-fail';
      div.innerHTML = `<span>❌</span><span>${name} — ERRO: ${e.message}</span>`;
      results.appendChild(div);
      fail++;
    }
  }

  function section(name) {
    const d = document.createElement('div');
    d.className = 'test-section';
    d.textContent = name;
    results.appendChild(d);
  }

  // ── Card values ──
  section('Valores das cartas');
  test('Ás de Espadas vale 14 (manilha máxima)', () => tv(1,'Espadas') === 14);
  test('Ás de Bastos vale 13', () => tv(1,'Bastos') === 13);
  test('7 de Espadas vale 12', () => tv(7,'Espadas') === 12);
  test('7 de Ouros vale 11', () => tv(7,'Ouros') === 11);
  test('3 vale 10', () => tv(3,'Copas') === 10);
  test('2 vale 9', () => tv(2,'Ouros') === 9);
  test('Ás de Copas vale 8', () => tv(1,'Copas') === 8);
  test('Ás de Ouros vale 8', () => tv(1,'Ouros') === 8);
  test('Rei vale 7', () => tv(12,'Espadas') === 7);
  test('Cavalo vale 6', () => tv(11,'Bastos') === 6);
  test('Sota vale 5', () => tv(10,'Ouros') === 5);
  test('7 de Copas vale 4', () => tv(7,'Copas') === 4);
  test('7 de Bastos vale 4', () => tv(7,'Bastos') === 4);
  test('4 vale 1 (mais fraca)', () => tv(4,'Copas') === 1);
  test('isManilha: Ás Espadas', () => isMan(1,'Espadas'));
  test('isManilha: 7 Ouros', () => isMan(7,'Ouros'));
  test('não é manilha: 3', () => !isMan(3,'Copas'));

  // ── Envido values ──
  section('Valores de envido');
  test('Envido: Ás vale 1', () => ev(1) === 1);
  test('Envido: 7 vale 7', () => ev(7) === 7);
  test('Envido: Sota vale 0', () => ev(10) === 0);
  test('Envido: Cavalo vale 0', () => ev(11) === 0);
  test('Envido: Rei vale 0', () => ev(12) === 0);

  // ── Envido calculation ──
  section('Cálculo de Envido');
  const hand2suit = [{rank:3,suit:'Ouros',ev:3},{rank:6,suit:'Ouros',ev:6},{rank:1,suit:'Copas',ev:1}];
  const calc2 = calcEnvido(hand2suit);
  test('Duas cartas mesmo naipe = 20 + valores', () => calc2.pts === 29); // 20+3+6
  test('Duas cartas mesmo naipe não é Flor', () => !calc2.hasFlor);
  
  const handFlor = [{rank:1,suit:'Espadas',ev:1},{rank:7,suit:'Espadas',ev:7},{rank:3,suit:'Espadas',ev:3}];
  const calcF = calcEnvido(handFlor);
  test('Três cartas mesmo naipe = Flor', () => calcF.hasFlor);
  test('Flor: pts = 20 + soma', () => calcF.pts === 31); // 20+1+7+3

  const handMixed = [{rank:1,suit:'Espadas',ev:1},{rank:7,suit:'Ouros',ev:7},{rank:3,suit:'Copas',ev:3}];
  const calcM = calcEnvido(handMixed);
  test('Todas naipes diferentes: maior carta', () => calcM.pts === 7);
  test('Todas naipes diferentes: sem Flor', () => !calcM.hasFlor);

  // ── Hand winner logic ──
  section('Vencedor da mão');
  function simHand(rw, mano='hu') {
    const savedG = {...G};
    TT_G.rw = rw; TT_G.handMano = mano;
    const result = handWinner();
    TT_G.rw = savedG.rw; TT_G.handMano = savedG.handMano;
    return result;
  }
  test('[hu,hu]: vence humano', () => simHand(['hu','hu']) === 'hu');
  test('[ai,ai]: vence AI', () => simHand(['ai','ai']) === 'ai');
  test('[hu,ai,hu]: vence humano (2v1)', () => simHand(['hu','ai','hu']) === 'hu');
  test('[draw,hu]: vence humano (empate 1ª, ganhou 2ª)', () => simHand(['draw','hu']) === 'hu');
  test('[hu,draw]: vence humano (ganhou 1ª, empate 2ª)', () => simHand(['hu','draw']) === 'hu');
  test('[draw,ai]: vence AI (empate 1ª, AI ganhou 2ª)', () => simHand(['draw','ai']) === 'ai');
  test('[draw,draw]: continua (null)', () => simHand(['draw','draw']) === null);
  test('[draw,draw,hu]: vence humano', () => simHand(['draw','draw','hu']) === 'hu');
  test('[draw,draw,draw]: mano vence (hu)', () => simHand(['draw','draw','draw'],'hu') === 'hu');
  test('[draw,draw,draw]: mano vence (ai)', () => simHand(['draw','draw','draw'],'ai') === 'ai');
  test('[hu,ai,draw]: vence humano (1ª ganhou, 3ª empate)', () => simHand(['hu','ai','draw']) === 'hu');
  test('[draw,hu,draw]: vence humano', () => simHand(['draw','hu','draw']) === 'hu');

  // ── Envido refuse points ──
  section('Pontos recusados no Envido');
  function simEnvidoRefuse(chain) {
    const savedChain = TT_G.envChain;
    TT_G.envChain = chain;
    const result = envRefusePts();
    TT_G.envChain = savedChain;
    return result;
  }
  test('Envido direto recusado = 1pt', () => simEnvidoRefuse(['envido']) === 1);
  test('Real Envido direto recusado = 1pt', () => simEnvidoRefuse(['real_envido']) === 1);
  test('Envido→Real recusado = 2pts', () => simEnvidoRefuse(['envido','real_envido']) === 2);
  test('Real→Falta recusado = 3pts', () => simEnvidoRefuse(['real_envido','falta_envido']) === 3);
  test('Falta direta recusada = 1pt', () => simEnvidoRefuse(['falta_envido']) === 1);
  test('Envido→Envido recusado = 2pts', () => simEnvidoRefuse(['envido','envido2']) === 2);
  test('Envido→Envido→Real recusado = 4pts', () => simEnvidoRefuse(['envido','envido2','real_envido']) === 4);
  test('Envido→Falta recusado = 2pts', () => simEnvidoRefuse(['envido','falta_envido']) === 2);
  test('Envido→Real→Falta recusado = 5pts', () => simEnvidoRefuse(['envido','real_envido','falta_envido']) === 5);

  // ── ELO System ──
  section('Sistema ELO');
  test('ELO igual: vitória = +16', () => calcElo(1000,1000,true) === 1016);
  test('ELO igual: derrota = -16', () => calcElo(1000,1000,false) === 984);
  test('Favorito perde mais pontos', () => calcElo(1200,1000,false) < 1200-16);
  test('Underdog ganha mais pontos', () => calcElo(800,1200,true) > 800+16);
  test('Divisão Peão: 0-999', () => getDivision(999).name === 'Peão');
  test('Divisão Tropeiro: 1000+', () => getDivision(1000).name === 'Tropeiro');
  test('Divisão Lenda: 1600+', () => getDivision(1600).name === 'Lenda do Pago');

  // ── Deck ──
  section('Baralho');
  const deck = makeDeck();
  test('Baralho tem 40 cartas', () => deck.length === 40);
  test('Sem cartas repetidas', () => new Set(deck.map(c=>c.id)).size === 40);
  test('Sem 8 e 9', () => !deck.some(c=>c.rank===8||c.rank===9));
  const seeded = makeDeckSeeded(42);
  const seeded2 = makeDeckSeeded(42);
  test('Deck com mesmo seed é igual', () => seeded.map(c=>c.id).join() === seeded2.map(c=>c.id).join());
  const seeded3 = makeDeckSeeded(43);
  test('Deck com seed diferente é diferente', () => seeded.map(c=>c.id).join() !== seeded3.map(c=>c.id).join());

  // ── Summary ──
  const total = pass + fail;
  const summary = document.createElement('div');
  summary.style.cssText = `margin-top:1rem;padding:.7rem;border-radius:var(--r);text-align:center;font-weight:700;background:${fail===0?'var(--green-bg)':'var(--red-bg)'};color:${fail===0?'var(--green)':'var(--red)'}`;
  summary.textContent = `${pass}/${total} testes passaram${fail>0?` · ${fail} falhou`:''}`;
  results.appendChild(summary);
}

// ══════════════════════════════════════════════════════════════════════
//  PATCH endGame for ELO + achievements + stats tracking
// ══════════════════════════════════════════════════════════════════════
const __baseEndGame = typeof endGame === 'function' ? endGame : null;
// ══════════════════════════════════════════════════════════════════════
//  PATCH deal() for animated deal
// ══════════════════════════════════════════════════════════════════════
// ══════════════════════════════════════════════════════════════════════
//  PATCH ai functions for stats tracking
// ══════════════════════════════════════════════════════════════════════
const __baseHumanTruco = humanTruco;
const __baseResolveEnvido = resolveEnvido;
// Track manilha wins
// ══════════════════════════════════════════════════════════════════════
//  SETTINGS: add Supabase config button
// ══════════════════════════════════════════════════════════════════════
// Roda na carga da página e a cada abertura dos Ajustes: a linha é uma só, e abrir de novo só
// atualiza o estado do Supabase (antes cada abertura acrescentava outra linha igual).
function addSupabaseConfig() {
  const sheet = document.querySelector('.settings-sheet');
  if(!sheet) return;
  let div = document.getElementById('set-supabase-row');
  if(!div) {
    div = document.createElement('div');
    div.id = 'set-supabase-row';
    div.className = 'set-row';
    sheet.appendChild(div);
  }
  div.innerHTML = `<div><div class="set-lbl">Backend Supabase</div><div class="set-sub">${SUPABASE_CFG.url?'✅ Conectado':'Não configurado — ranking local apenas'}</div></div><button onclick="configureSupabase()" style="background:var(--surf2);border:1px solid var(--bdr2);border-radius:999px;padding:.25rem .75rem;cursor:pointer;font-size:.72rem;color:var(--txt2)">Configurar</button>`;
}

// ══════════════════════════════════════════════════════════════════════
//  ADVANCED PROFILE — add stats button
// ══════════════════════════════════════════════════════════════════════
const __baseRenderProfile = renderProfile;
// ══════════════════════════════════════════════════════════════════════
//  FINAL INIT PATCHES
// ══════════════════════════════════════════════════════════════════════
// Apply i18n on load
document.addEventListener('DOMContentLoaded', () => {
  applyI18n();
  addSupabaseConfig();
  initSupabase();
  // Add device ID for Supabase
  if(!TT_P.deviceId) { TT_P.deviceId = Math.random().toString(36).substring(2,10); saveP(); }
  // Init advanced stats
  initAdvStats();
  // Check achievements on load (in case earned offline)
  setTimeout(checkAchievements, 500);
});

// Add test runner button to settings (uma linha só, por mais que os Ajustes sejam abertos).
// As cores do botão ficam em .set-test-btn (game.css), legíveis nos dois temas.
function addTestBtn() {
  const sheet = document.querySelector('.settings-sheet');
  if(!sheet || document.getElementById('set-test-row')) return;
  const div = document.createElement('div');
  div.id = 'set-test-row';
  div.className = 'set-row';
  div.innerHTML = `<div><div class="set-lbl">Motor do jogo</div><div class="set-sub">Verificar integridade das regras</div></div><button class="set-test-btn" onclick="show('test-scr')">Testar</button>`;
  sheet.appendChild(div);
}

const __baseOpenSettings = openSettings;

// ─── BLOCK 3 ───
// ╔════════════════════════════════════════════════════════════╗
//  SUPABASE AUTH — email + Google
// ╚══════════════════════════════════════════════════════════════╝
AUTH = { user: null, session: null };

function loadAuth() {
  try { AUTH = JSON.parse(localStorage.getItem('truco_auth') || '{}'); } catch(e) {}
}
function saveAuth() {
  try { localStorage.setItem('truco_auth', JSON.stringify(AUTH)); } catch(e) {}
}

let _authMode = 'login'; // 'login' | 'register'
function toggleAuthMode() {
  _authMode = _authMode === 'login' ? 'register' : 'login';
  document.getElementById('auth-toggle-lbl').textContent = _authMode === 'login' ? 'Cadastrar' : 'Entrar';
  document.getElementById('auth-ttl').textContent = _authMode === 'login' ? 'Entrar no Pago' : 'Cadastrar Conta';
  document.getElementById('auth-sub').textContent = _authMode === 'login' ? 'Entre com sua conta' : 'Crie sua conta gaúcha';
}

async function authSubmit() {
  const name  = document.getElementById('auth-name').value.trim();
  const email = document.getElementById('auth-email').value.trim();
  const pass  = document.getElementById('auth-pass').value;

  if (!email || !pass) { toast('Preencha e-mail e senha', 'info'); return; }
  if (_authMode === 'register' && !name) { toast('Escolha um nome', 'info'); return; }

  if (TT_SB) {
    try {
      let result;
      if (_authMode === 'register') {
        result = await TT_SB.auth.signUp({ email, password: pass, options: { data: { name } } });
      } else {
        result = await TT_SB.auth.signInWithPassword({ email, password: pass });
      }
      if (result.error) throw result.error;
      AUTH.user = result.data.user;
      AUTH.session = result.data.session;
      if (name) TT_P.name = name;
      saveAuth(); saveP();
      renderAuthModal();
      toast(_authMode === 'register' ? '✅ Conta criada!' : '✅ Bem-vindo de volta!', 'win');
      return;
    } catch(e) {
      toast('Erro: ' + (e.message || 'Tente novamente'), 'lose');
      return;
    }
  }
  // Offline fallback — local account
  AUTH.user = { email, name: name || TT_P.name, id: btoa(email) };
  if (name) TT_P.name = name;
  saveAuth(); saveP();
  renderAuthModal();
  toast('✅ Conta local criada! (sem backend)', 'info');
}

async function authGoogle() {
  if (TT_SB) {
    try {
      const { error } = await TT_SB.auth.signInWithOAuth({ provider: 'google' });
      if (error) throw error;
    } catch(e) { toast('Erro Google: ' + e.message, 'lose'); }
  } else {
    toast('Configure o Supabase nas configurações para login com Google', 'info');
  }
}

async function authLogout() {
  if (TT_SB) await TT_SB.auth.signOut().catch(() => {});
  AUTH = {};
  saveAuth();
  renderAuthModal();
  toast('Saiu da conta', 'info');
}

function renderAuthModal() {
  const isLogged = AUTH.user;
  document.getElementById('auth-form').style.display = isLogged ? 'none' : 'flex';
  document.getElementById('auth-logged').style.display = isLogged ? 'block' : 'none';
  if (isLogged) {
    document.getElementById('auth-logged-name').textContent = AUTH.user.name || AUTH.user.email || TT_P.name;
    document.getElementById('auth-logged-elo').textContent = 'ELO ' + getMyElo();
  }
}

// ╔══════════════════════════════════════════════════════════════╗
//  FRIENDS SYSTEM
// ╚══════════════════════════════════════════════════════════════╝
var _friendsData = { friends: [], incoming: [], invites: [] };

function openFriendsScreen() {
  var user = window.localUser || (typeof AUTH !== 'undefined' ? AUTH.user : null);
  if (!user) { showLoginRequiredModal(); return; }
  show('friends-scr');
  loadFriendsData();
}

async function loadFriendsData() {
  try {
    _friendsData = await trpcQuery('friends.overview');
    renderFriends();
  } catch (error) {
    toast('Não foi possível carregar seus amigos.', 'warn');
  }
}

async function searchFriends() {
  var input = document.getElementById('friend-search');
  var target = document.getElementById('friend-search-results');
  var query = (input && input.value || '').trim();
  if (query.length < 2) { toast('Digite ao menos 2 letras para buscar.', 'info'); return; }
  target.innerHTML = '<div style="font-size:.68rem;color:rgba(255,255,255,.55)">Buscando jogadores...</div>';
  try {
    var users = await trpcQuery('friends.search', { query: query });
    target.innerHTML = users.length ? users.map(function(friend) {
      return '<div class="friend-row"><span class="friend-av">🤠</span><div class="friend-info"><div class="friend-name">' + escapeRoomText(friend.name) + '</div><div class="friend-status offline">' + escapeRoomText([friend.city, friend.state].filter(Boolean).join(' · ') || 'Jogador do Truco Meu Galo') + '</div></div><button onclick="sendFriendRequest(' + Number(friend.id) + ')" style="background:#3675ba;border:0;border-radius:7px;color:#fff;padding:.32rem .48rem;font-weight:800;font-size:.62rem;cursor:pointer">Adicionar</button></div>';
    }).join('') : '<div style="font-size:.68rem;color:rgba(255,255,255,.55);padding:.25rem">Nenhum jogador encontrado.</div>';
  } catch (error) { target.innerHTML = '<div style="font-size:.68rem;color:#f7a0a0">Busca indisponível. Tente novamente.</div>'; }
}

async function sendFriendRequest(userId) {
  try {
    var result = await trpcMutation('friends.sendRequest', { userId: Number(userId) });
    if (sio && sioAuthenticated) sio.emit('friendship_event', { targetUserId: Number(userId), kind: result.status === 'accepted' ? 'accepted' : 'request' });
    toast(result.status === 'accepted' ? 'Amizade confirmada!' : 'Solicitação enviada!', 'win');
    loadFriendsData();
  } catch (error) { toast('Não foi possível enviar a solicitação.', 'warn'); }
}

async function respondFriendRequest(friendshipId, requesterId, accept) {
  try {
    await trpcMutation('friends.respond', { friendshipId: Number(friendshipId), accept: Boolean(accept) });
    if (sio && sioAuthenticated) sio.emit('friendship_event', { targetUserId: Number(requesterId), kind: accept ? 'accepted' : 'declined' });
    toast(accept ? 'Amizade aceita!' : 'Solicitação recusada.', accept ? 'win' : 'info');
    loadFriendsData();
  } catch (error) { toast('Solicitação indisponível.', 'warn'); }
}

async function removeFriend(friendId) {
  if (!confirm('Remover este amigo da sua lista?')) return;
  try { await trpcMutation('friends.remove', { userId: Number(friendId) }); loadFriendsData(); } catch (error) { toast('Não foi possível remover o amigo.', 'warn'); }
}

async function acceptFriendInvite(roomCode) {
  try {
    ensureSocket();
    show('online-lobby');
    setOnlineLobbyMode('browse');
    joinActiveRoom(roomCode);
  } catch (error) { toast('Convite expirado ou indisponível.', 'warn'); loadFriendsData(); }
}

function inviteFriend(friendId) {
  var friend = (_friendsData.friends || []).find(function(item) { return Number(item.id) === Number(friendId); });
  var friendName = friend ? friend.name : 'seu amigo';
  ensureSocket();
  if (!sio || !sioConnected || !sioAuthenticated) { toast('Conectando...', 'info'); waitForAuth(function() { inviteFriend(friendId); }); return; }
  openOnlineLobby();
  socketCreateRoom(Number(friendId), friendName);
}

function renderFriends() {
  var data = _friendsData || { friends: [], incoming: [], invites: [] };
  var list = document.getElementById('friends-list');
  var incomingCard = document.getElementById('friend-incoming-card');
  var incomingList = document.getElementById('friend-incoming-list');
  var inviteCard = document.getElementById('friend-invites-card');
  var inviteList = document.getElementById('friend-invites-list');
  if (incomingCard) incomingCard.style.display = data.incoming.length ? 'block' : 'none';
  if (incomingList) incomingList.innerHTML = data.incoming.map(function(request) { return '<div class="friend-row"><span class="friend-av">🤠</span><div class="friend-info"><div class="friend-name">' + escapeRoomText(request.requesterName) + '</div><div class="friend-status offline">' + escapeRoomText([request.city, request.state].filter(Boolean).join(' · ') || 'Quer ser seu amigo') + '</div></div><button onclick="respondFriendRequest(' + Number(request.id) + ',' + Number(request.requesterId) + ',true)" style="background:#3b9956;border:0;color:#fff;border-radius:7px;padding:.3rem .45rem;font-size:.6rem;font-weight:800;cursor:pointer">Aceitar</button><button onclick="respondFriendRequest(' + Number(request.id) + ',' + Number(request.requesterId) + ',false)" style="background:transparent;border:1px solid rgba(255,255,255,.25);color:#fff;border-radius:7px;padding:.3rem .45rem;font-size:.6rem;cursor:pointer">Recusar</button></div>'; }).join('');
  if (inviteCard) inviteCard.style.display = data.invites.length ? 'block' : 'none';
  if (inviteList) inviteList.innerHTML = data.invites.map(function(invite) { return '<div class="friend-row"><span class="friend-av">🃏</span><div class="friend-info"><div class="friend-name">' + escapeRoomText(invite.senderName) + ' te desafiou</div><div class="friend-status online">Sala privada · ' + escapeRoomText(roomStakeLabel(invite.stakeTier)) + ' · ' + escapeRoomText(roomRegionLabel(invite.region)) + '</div></div><button onclick="acceptFriendInvite(\'' + escapeRoomText(invite.roomCode) + '\')" style="background:#3675ba;border:0;color:#fff;border-radius:7px;padding:.3rem .45rem;font-size:.6rem;font-weight:800;cursor:pointer">Entrar</button></div>'; }).join('');
  if (!list) return;
  list.innerHTML = data.friends.length ? data.friends.map(function(friend) { return '<div class="friend-row"><span class="friend-av">🤠</span><div class="friend-info"><div class="friend-name">' + escapeRoomText(friend.name) + '</div><div class="friend-status online">Amigo · ' + escapeRoomText([friend.city, friend.state].filter(Boolean).join(' · ') || 'Truco Meu Galo') + '</div></div><button onclick="inviteFriend(' + Number(friend.id) + ')" style="background:#3675ba;border:0;color:#fff;border-radius:7px;padding:.32rem .48rem;font-size:.62rem;font-weight:800;cursor:pointer">Desafiar</button><button onclick="removeFriend(' + Number(friend.id) + ')" style="background:none;border:none;color:rgba(255,255,255,.55);cursor:pointer;padding:.2rem .35rem;font-size:.8rem">✕</button></div>'; }).join('') : '<div style="color:rgba(255,255,255,.55);font-style:italic;font-size:.72rem;text-align:center;padding:1rem">Ainda não há amigos. Busque um jogador para enviar sua primeira solicitação.</div>';
}

// ╔══════════════════════════════════════════════════════════════╗
//  SKINS / THEMES / SHOP
// ╚══════════════════════════════════════════════════════════════╝
const SHOP_ITEMS = {
  skins: [
    { id: 'classic',  name: 'Clássico',    desc: 'Baralho Fournier original', price: 0,   icon: '🃏', preview: '#e8d8b0' },
    { id: 'vintage',  name: 'Vintage',     desc: 'Cartas envelhecidas sépia',  price: 150, icon: '📜', preview: '#c8a060' },
    { id: 'couro',    name: 'Couro',       desc: 'Textura de couro gaúcho',    price: 200, icon: '🤎', preview: '#8b5a2b' },
    { id: 'neon',     name: 'Neon',        desc: 'Cartas luminosas noturnas',  price: 300, icon: '💜', preview: '#1a0a2e' },
    { id: 'pampa',    name: 'Pampa',       desc: 'Verde e dourado do campo',   price: 250, icon: '🌾', preview: '#7a9a3a' },
    // ── Premium (comprados com Pilas 💰) ──
    { id: 'farroupilha', name: 'Farroupilha',  desc: 'Edição comemorativa da Revolução Farroupilha', pricePilas: 15, price: -1, icon: '⚔️',  preview: '#8b0000', premium: true },
    { id: 'chimarrao',   name: 'Chimarrão',    desc: 'Baralho verde-mate exclusivo',     pricePilas: 10, price: -1, icon: '🧉', preview: '#2d5a27', premium: true },
    { id: 'gaucho_real', name: 'Gaúcho Real', desc: 'Dourado com detalhes em couro fino',    pricePilas: 25, price: -1, icon: '👑', preview: '#b8860b', premium: true },
  ],
  themes: [
    { id: 'default', name: 'Pampa Claro', desc: 'Tema padrão',               price: 0,   icon: '☀️', bg:'#f5f1ea', felt:'#1a5a1a' },
    { id: 'dark',    name: 'Noite no Pago',desc: 'Tema escuro elegante',      price: 0,   icon: '🌙', bg:'#1a1208', felt:'#0d380d' },
    { id: 'couro',   name: 'Tapera',      desc: 'Marrom quente de tapera',   price: 200, icon: '🏚️', bg:'#2a1a0a', felt:'#1a3a0a' },
    { id: 'gaúcho',  name: 'Bandeira',    desc: 'Verde, amarelo e vermelho',  price: 300, icon: '🚩', bg:'#0a2010', felt:'#1a5000' },
  ],
  avatars: [
    { id: 'gaucho',   name: 'Gauchão',   desc: 'O veterano',     price: 0,   icon: '🤠' },
    { id: 'prenda',   name: 'Prenda',    desc: 'A rainha',       price: 0,   icon: '👩‍🦰' },
    { id: 'peao',     name: 'Peão',      desc: 'O brabo',        price: 0,   icon: '🧑‍🌾' },
    { id: 'caudilho', name: 'Caudilho',  desc: 'O líder',        price: 400, icon: '⚔️' },
    { id: 'xama',     name: 'Xamã',      desc: 'O misterioso',   price: 400, icon: '🪶' },
    { id: 'tropeiro', name: 'Tropeiro',  desc: 'O viajante',     price: 250, icon: '🐎' },
  ],
};

let _shopTab = 'skins';

function shopTab(tab, el) {
  _shopTab = tab;
  document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
  el.classList.add('active');
  renderShop();
}

function renderShop() {
  document.getElementById('shop-coins').textContent = TT_P.coins;
  const content = document.getElementById('shop-content');
  const owned = TT_P.shopOwned || { skins: ['classic'], themes: ['default','dark'], avatars: ['gaucho','prenda','peao'] };
  TT_P.shopOwned = owned;
  const active = TT_P.shopActive || { skin: 'classic', theme: 'default', avatar: 'gaucho' };
  TT_P.shopActive = active;

  if (_shopTab === 'pilas') {
    renderPilasShop(content);
    return;
  }
  if (_shopTab === 'pass') {
    content.innerHTML = `<div class="pass-card">
      <div style="font-size:.7rem;color:var(--txt3);text-transform:uppercase;letter-spacing:.1em">Passe do Gaudério</div>
      <div class="pass-price">🪙 500<span style="font-size:1rem;color:var(--txt3)">/mês</span></div>
      <ul class="pass-features">
        <li>✅ Todos os baralhos desbloqueados</li>
        <li>✅ Todos os temas desbloqueados</li>
        <li>✅ XP +50% em todas as partidas</li>
        <li>✅ Moedas +100% por vitória</li>
        <li>✅ Badge exclusivo "Gaudério VIP"</li>
        <li>✅ Suporte prioritário</li>
      </ul>
      <button class="mb mb-yes" onclick="buyPass()">Assinar Passe do Gaudério</button>
    </div>`;
    return;
  }

  const items = SHOP_ITEMS[_shopTab] || [];
  content.innerHTML = `<div class="shop-grid">${items.map(item => {
    const isPremium = !!item.premium;
    const isOwned = isPremium ? (_serverPurchases || []).some(p => p.category === _shopTab && p.itemId === item.id) : (owned[_shopTab] || []).includes(item.id);
    const isActive = active[_shopTab.replace('skins','skin').replace('themes','theme').replace('avatars','avatar')] === item.id;
    let priceLabel;
    if (isOwned) {
      priceLabel = isActive ? '✅ Ativo' : 'Ativar';
    } else if (isPremium) {
      priceLabel = '💰 ' + item.pricePilas + ' Pilas';
    } else {
      priceLabel = '🪙 ' + (item.price === 0 ? 'Grátis' : item.price);
    }
    return `<div class="skin-card ${isOwned?'owned':''} ${isActive?'active':''} ${isPremium && !isOwned?'premium':''}" onclick="${isPremium ? `shopActionPilas('${_shopTab}','${item.id}',${item.pricePilas},${isOwned})` : `shopAction('${_shopTab}','${item.id}',${item.price},${isOwned})`}">
      ${isOwned ? '<span class="skin-owned-badge">✓</span>' : ''}
      ${isPremium && !isOwned ? '<span class="premium-badge">💰 PREMIUM</span>' : ''}
      ${_shopTab === 'themes' ? `<div class="theme-preview" style="background:${item.bg};border:1px solid ${item.felt}"></div>` : `<span class="skin-preview">${item.icon}</span>`}
      <div class="skin-name">${item.name}</div>
      <div class="skin-desc">${item.desc}</div>
      <div class="skin-price" ${isPremium && !isOwned ? 'style="color:var(--gold);font-weight:800"' : ''}>${priceLabel}</div>
    </div>`;
  }).join('')}</div>`;
}

function shopAction(tab, id, price, owned) {
  const activeKey = tab.replace('skins','skin').replace('themes','theme').replace('avatars','avatar');
  if (!TT_P.shopOwned) TT_P.shopOwned = { skins: ['classic'], themes: ['default','dark'], avatars: ['gaucho','prenda','peao'] };
  if (!TT_P.shopActive) TT_P.shopActive = { skin: 'classic', theme: 'default', avatar: 'gaucho' };
  if (owned) {
    TT_P.shopActive[activeKey] = id;
    applyShopTheme();
    saveP(); renderShop();
    toast(`${id} ativado!`, 'info');
    SFX.click && SFX.click();
    return;
  }
  if (price === 0) {
    if (!TT_P.shopOwned[tab]) TT_P.shopOwned[tab] = [];
    TT_P.shopOwned[tab].push(id);
    TT_P.shopActive[activeKey] = id;
    applyShopTheme(); saveP(); renderShop();
    toast('Item desbloqueado!', 'win');
    return;
  }
  if (TT_P.coins < price) { toast(`Precisa de 🪙${price} moedas (tem ${TT_P.coins})`, 'lose'); return; }
  if (!confirm(`Comprar ${id} por 🪙${price}?`)) return;
  TT_P.coins -= price;
  if (!TT_P.shopOwned[tab]) TT_P.shopOwned[tab] = [];
  TT_P.shopOwned[tab].push(id);
  TT_P.shopActive[activeKey] = id;
  applyShopTheme(); saveP(); renderShop();
  toast(`Comprado! 🪙${price}`, 'win');
  SFX.unlock && SFX.unlock();
}

function buyPass() {
  if (TT_P.coins < 500) { toast('Precisa de 🪙500 moedas', 'lose'); return; }
  TT_P.coins -= 500;
  TT_P.hasPass = true;
  // Unlock everything
  Object.keys(SHOP_ITEMS).forEach(tab => {
    if (!TT_P.shopOwned) TT_P.shopOwned = {};
    TT_P.shopOwned[tab] = SHOP_ITEMS[tab].map(i => i.id);
  });
  saveP(); renderShop();
  toast('🎉 Passe do Gaudério ativado!', 'unlock');
}

function applyShopTheme() {
  const active = TT_P.shopActive;
  if (!active) return;
  const theme = (SHOP_ITEMS.themes || []).find(t => t.id === active.theme);
  if (theme) {
    document.documentElement.style.setProperty('--bg', theme.bg);
    if (theme.id === 'dark') darkMode = true;
    else if (theme.id === 'default') darkMode = false;
    applyTheme();
  }
}

// ╔══════════════════════════════════════════════════════════════╗
//  PILAS (MOEDA VIRTUAL) - LOJA + PIX
// ╚══════════════════════════════════════════════════════════════╝
let _pilasBalance = 0;
let _pilasPackages = [];
let _currentPixPayment = null;
let _pixPollInterval = null;
let _serverPurchases = [];

/**
 * Load user's premium purchases from the server.
 */
async function loadServerPurchases() {
  try {
    const res = await trpcQuery('pilas.myPurchases');
    _serverPurchases = res || [];
  } catch (e) {
    console.warn('[Pilas] loadPurchases error:', e);
  }
}

/**
 * Buy a premium shop item with Pilas (server-side transaction).
 */
async function shopActionPilas(tab, id, pricePilas, owned) {
  const activeKey = tab.replace('skins','skin').replace('themes','theme').replace('avatars','avatar');
  if (!TT_P.shopOwned) TT_P.shopOwned = { skins: ['classic'], themes: ['default','dark'], avatars: ['gaucho','prenda','peao'] };
  if (!TT_P.shopActive) TT_P.shopActive = { skin: 'classic', theme: 'default', avatar: 'gaucho' };

  // If already owned, just activate
  if (owned) {
    TT_P.shopActive[activeKey] = id;
    applyShopTheme();
    saveP(); renderShop();
    toast(`${id} ativado!`, 'info');
    SFX.click && SFX.click();
    return;
  }

  // Check pilas balance
  if (_pilasBalance < pricePilas) {
    toast(`Precisa de 💰${pricePilas} Pilas (tem ${_pilasBalance}). Compre mais Pilas na aba Pilas!`, 'lose');
    return;
  }

  if (!confirm(`Comprar ${SHOP_ITEMS[tab]?.find(i => i.id === id)?.name || id} por 💰${pricePilas} Pilas?`)) return;

  try {
    const res = await trpcMutation('pilas.buyShopItem', { category: tab, itemId: id, pricePilas });
    if (res.success) {
      // Update local state
      _pilasBalance = res.balance;
      document.querySelectorAll('.pilas-balance-display').forEach(el => {
        el.textContent = _pilasBalance;
      });
      // Add to server purchases
      _serverPurchases.push({ category: tab, itemId: id, pricePilas });
      // Also add to local shopOwned for activation
      if (!TT_P.shopOwned[tab]) TT_P.shopOwned[tab] = [];
      TT_P.shopOwned[tab].push(id);
      TT_P.shopActive[activeKey] = id;
      applyShopTheme(); saveP(); renderShop();
      toast(`🎉 Comprado! 💰${pricePilas} Pilas`, 'win');
      SFX.unlock && SFX.unlock();
    }
  } catch (e) {
    const msg = e?.message || 'Erro ao processar compra';
    if (msg.includes('já possui')) {
      toast('Você já possui este item!', 'info');
      await loadServerPurchases();
      renderShop();
    } else if (msg.includes('insuficiente')) {
      toast(`Saldo insuficiente! Compre mais Pilas na aba Pilas.`, 'lose');
    } else {
      toast('Erro ao processar compra. Tente novamente.', 'lose');
    }
  }
}

async function loadPilasBalance() {
  try {
    const res = await trpcQuery('pilas.balance');
    _pilasBalance = res?.balance ?? 0;
    // Update all balance displays
    document.querySelectorAll('.pilas-balance-display').forEach(el => {
      el.textContent = _pilasBalance;
    });
    const shopCoins = document.getElementById('shop-coins');
    if (shopCoins) shopCoins.textContent = _pilasBalance;
  } catch (e) {
    console.warn('[Pilas] loadBalance error:', e);
  }
}

async function loadPilasPackages() {
  try {
    const res = await trpcQuery('pilas.packages');
    _pilasPackages = res || [];
  } catch (e) {
    console.warn('[Pilas] loadPackages error:', e);
    _pilasPackages = [];
  }
}

function renderPilasShop(container) {
  loadPilasBalance();
  if (_pilasPackages.length === 0) {
    loadPilasPackages().then(() => _renderPilasContent(container));
    container.innerHTML = '<div style="text-align:center;padding:2rem;color:var(--txt3)">Carregando pacotes...</div>';
  } else {
    _renderPilasContent(container);
  }
}

function _renderPilasContent(container) {
  if (_pilasPackages.length === 0) {
    container.innerHTML = `
      <div style="text-align:center;padding:2rem">
        <div style="font-size:2.5rem;margin-bottom:.5rem">💰</div>
        <div style="font-size:1rem;font-weight:700;color:var(--txt);margin-bottom:.5rem">Pilas - Moeda do Truco Meu Galo</div>
        <div style="font-size:.8rem;color:var(--txt3);margin-bottom:1rem">1 Pila = R$1,00</div>
        <div style="font-size:.78rem;color:var(--txt3)">Nenhum pacote disponível no momento.<br>Volte em breve!</div>
      </div>`;
    return;
  }

  const html = `
    <div style="text-align:center;margin-bottom:1rem">
      <div style="font-size:.7rem;color:var(--txt3);text-transform:uppercase;letter-spacing:.1em">Seu Saldo</div>
      <div style="font-size:1.8rem;font-weight:800;color:var(--gold-d)">💰 <span class="pilas-balance-display">${_pilasBalance}</span> Pilas</div>
      <div style="font-size:.72rem;color:var(--txt3)">1 Pila = R$1,00</div>
    </div>
    <div style="font-size:.78rem;font-weight:700;color:var(--txt);margin-bottom:.5rem">Comprar Pilas via Pix</div>
    <div class="shop-grid">
      ${_pilasPackages.map(pkg => {
        const priceStr = (pkg.priceCents / 100).toFixed(2).replace('.', ',');
        const totalPilas = pkg.pilas + (pkg.bonusPilas || 0);
        return `
          <div class="skin-card" onclick="buyPilasPackage(${pkg.id})" style="cursor:pointer">
            ${pkg.badge ? `<span class="skin-owned-badge" style="background:var(--gold);color:#fff;font-size:.55rem;padding:.1rem .4rem;border-radius:999px;position:absolute;top:.4rem;right:.4rem">${pkg.badge}</span>` : ''}
            <span class="skin-preview" style="font-size:2rem">💰</span>
            <div class="skin-name">${pkg.name}</div>
            <div class="skin-desc">${totalPilas} pilas${pkg.bonusPilas > 0 ? ` <span style="color:var(--green);font-weight:700">(+${pkg.bonusPilas} bônus!)</span>` : ''}</div>
            <div class="skin-price" style="color:var(--green);font-weight:700">R$ ${priceStr}</div>
            <div style="font-size:.6rem;color:var(--txt3);margin-top:.2rem">⚡ Pix instantâneo</div>
          </div>`;
      }).join('')}
    </div>
    <div style="margin-top:1rem;padding:.75rem;background:var(--surf2);border-radius:var(--r2);font-size:.72rem;color:var(--txt3)">
      <strong>ℹ️ Como funciona:</strong><br>
      1. Escolha um pacote acima<br>
      2. Escaneie o QR Code Pix ou copie o código<br>
      3. Pague pelo app do seu banco<br>
      4. As pilas são creditadas automaticamente!
    </div>`;
  container.innerHTML = html;
}

async function buyPilasPackage(packageId) {
  const currentUser = window.localUser || (typeof AUTH !== 'undefined' ? AUTH.user : null);
  if (!currentUser) {
    toast('Faça login para comprar pilas!', 'lose');
    return;
  }
  const pkg = _pilasPackages.find(p => p.id === packageId);
  if (!pkg) { toast('Pacote não encontrado', 'lose'); return; }

  const totalPilas = pkg.pilas + (pkg.bonusPilas || 0);
  const priceStr = (pkg.priceCents / 100).toFixed(2).replace('.', ',');

  if (!confirm(`Comprar ${pkg.name} (${totalPilas} pilas) por R$ ${priceStr} via Pix?`)) return;

  toast('Gerando pagamento Pix...', 'info');

  try {
    const res = await trpcMutation('pilas.createPixPayment', { packageId });
    _currentPixPayment = res;
    showPixPaymentModal(res, pkg);
  } catch (e) {
    console.error('[Pilas] createPixPayment error:', e);
    toast('Erro ao gerar pagamento. Tente novamente.', 'lose');
  }
}

function showPixPaymentModal(payment, pkg) {
  const totalPilas = pkg.pilas + (pkg.bonusPilas || 0);
  const priceStr = (payment.amountBRL).toFixed(2).replace('.', ',');

  // Create modal overlay
  let modal = document.getElementById('pix-payment-modal');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'pix-payment-modal';
    modal.className = 'modal';
    document.body.appendChild(modal);
  }
  modal.classList.remove('hidden');

  modal.innerHTML = `
    <div class="sheet" style="max-width:380px;padding:1.2rem">
      <div class="sh-handle"></div>
      <span class="sh-ico">💰</span>
      <div class="sh-ttl">Pagamento Pix</div>
      <div style="text-align:center;margin:.75rem 0">
        <div style="font-size:.78rem;color:var(--txt3)">${pkg.name} — ${totalPilas} pilas</div>
        <div style="font-size:1.4rem;font-weight:800;color:var(--green);margin:.3rem 0">R$ ${priceStr}</div>
      </div>
      ${payment.qrCodeBase64 ? `
        <div style="text-align:center;margin:.5rem 0">
          <img src="data:image/png;base64,${payment.qrCodeBase64}" alt="QR Code Pix" style="width:200px;height:200px;border-radius:var(--r2);border:2px solid var(--bdr)">
        </div>` : ''}
      ${payment.qrCode ? `
        <div style="margin:.5rem 0">
          <div style="font-size:.68rem;color:var(--txt3);margin-bottom:.3rem">Pix Copia e Cola:</div>
          <div style="display:flex;gap:.3rem">
            <input type="text" value="${payment.qrCode}" readonly style="flex:1;font-size:.6rem;padding:.4rem;border:1px solid var(--bdr);border-radius:var(--r);background:var(--surf2);color:var(--txt)" id="pix-copy-input">
            <button onclick="copyPixCode()" style="padding:.4rem .7rem;background:var(--gold);color:#fff;border:none;border-radius:var(--r);font-size:.68rem;font-weight:700;cursor:pointer">Copiar</button>
          </div>
        </div>` : ''}
      ${payment.ticketUrl ? `
        <div style="text-align:center;margin:.5rem 0">
          <a href="${payment.ticketUrl}" target="_blank" style="font-size:.72rem;color:var(--gold-d);text-decoration:underline">Abrir página de pagamento</a>
        </div>` : ''}
      <div style="text-align:center;margin:.5rem 0">
        <div id="pix-status" style="font-size:.78rem;font-weight:700;color:var(--gold-d)">⏳ Aguardando pagamento...</div>
        <div style="font-size:.6rem;color:var(--txt3);margin-top:.2rem">O pagamento expira em 30 minutos</div>
      </div>
      <div class="mbtns" style="margin-top:.75rem">
        <button class="mb mb-no" onclick="closePixModal()">Cancelar</button>
      </div>
    </div>`;

  // Start polling for payment status
  startPixPolling(payment.paymentId);
}

function copyPixCode() {
  const input = document.getElementById('pix-copy-input');
  if (input) {
    navigator.clipboard.writeText(input.value).then(() => {
      toast('Código Pix copiado!', 'info');
    }).catch(() => {
      input.select();
      document.execCommand('copy');
      toast('Código Pix copiado!', 'info');
    });
  }
}

// Cada compra tem a sua rodada de consultas: fechar o modal ou abrir outra compra muda a
// rodada, e uma resposta atrasada de uma rodada antiga é descartada.
let _pixPollRun = 0;
let _pixFirstCheckTimer = null;
// Dentro da mesma rodada, só a consulta mais recente pode mexer na tela, e uma consulta por vez.
let _pixCheckSeq = 0;
let _pixCheckBusy = false;

/**
 * Decide o que a tela mostra para uma resposta de `pilas.checkPaymentStatus`. Função pura
 * (testada): `expected` traz o pagamento e o usuário que originaram a consulta.
 * `kind`: ignore (resposta de outro pagamento ou outra conta), credited, reconcile,
 * rejected, cancelled, refunded ou pending. Só `creditedNow === true` confirma o crédito;
 * `credited` é histórico e continua verdadeiro depois de um estorno. A divergência
 * (`needsReconciliation`) tem precedência sobre recusado e cancelado, para não escondê-la.
 */
function pixStatusView(res, expected) {
  if (!res || typeof res !== 'object') return { kind: 'ignore' };
  if (res.paymentId !== expected.paymentId) return { kind: 'ignore' };
  // Sair da conta (identidade indefinida) também é mudança de identidade: a resposta é descartada.
  if (expected.userId == null || expected.currentUserId == null || expected.userId !== expected.currentUserId) return { kind: 'ignore' };
  if (res.creditedNow === true) return { kind: 'credited', html: '✅ Pagamento confirmado!' };
  if (res.needsReconciliation) {
    return { kind: 'reconcile', html: '⚠️ Pagamento recebido, mas as Pilas ainda não foram creditadas. Fale com o suporte informando o código do pagamento.' };
  }
  if (res.status === 'rejected') return { kind: 'rejected', html: '❌ Pagamento rejeitado' };
  if (res.status === 'cancelled') return { kind: 'cancelled', html: '❌ Pagamento cancelado' };
  if (res.status === 'refunded') return { kind: 'refunded', html: '↩️ Pagamento estornado' };
  return { kind: 'pending' };
}

function startPixPolling(paymentId) {
  stopPixPolling();
  const run = ++_pixPollRun;
  const userId = (window.localUser || (typeof AUTH !== 'undefined' ? AUTH.user : null) || {}).id;
  let attempts = 0;
  const maxAttempts = 60; // 30 min (poll every 30s)

  const stillCurrent = () => run === _pixPollRun
    && _currentPixPayment && _currentPixPayment.paymentId === paymentId;

  const checkOnce = async () => {
    if (_pixCheckBusy || !stillCurrent()) return; // já há uma consulta em andamento nesta rodada
    _pixCheckBusy = true;
    const seq = ++_pixCheckSeq;
    try {
      const res = await trpcMutation('pilas.checkPaymentStatus', { paymentId });
      if (seq !== _pixCheckSeq || !stillCurrent()) return; // outra consulta ou outra compra tomou o lugar
      const currentUserId = (window.localUser || (typeof AUTH !== 'undefined' ? AUTH.user : null) || {}).id;
      if (currentUserId == null || currentUserId !== userId) { stopPixPolling(); return; } // saiu da conta ou trocou de conta
      const view = pixStatusView(res, { paymentId, userId, currentUserId });
      if (view.kind === 'ignore' || view.kind === 'pending') return;
      stopPixPolling(); // invalida também qualquer resposta ainda pendente desta rodada
      const statusEl = document.getElementById('pix-status');
      if (statusEl) statusEl.innerHTML = view.html;
      if (view.kind === 'credited') {
        _pilasBalance = res.balance ?? _pilasBalance;
        document.querySelectorAll('.pilas-balance-display').forEach(el => {
          el.textContent = _pilasBalance;
        });
        toast('🎉 Pilas creditadas com sucesso!', 'win');
        SFX.unlock && SFX.unlock();
        setTimeout(() => { if (run === _pixPollRun) closePixModal(); }, 2000);
      }
    } catch (e) {
      console.warn('[Pilas] poll error:', e);
    } finally {
      if (run === _pixPollRun && seq === _pixCheckSeq) _pixCheckBusy = false;
    }
  };

  _pixPollInterval = setInterval(() => {
    attempts++;
    if (attempts > maxAttempts) {
      stopPixPolling();
      const statusEl = document.getElementById('pix-status');
      if (statusEl && stillCurrent()) statusEl.innerHTML = '❌ Pagamento expirado';
      return;
    }
    checkOnce();
  }, 30000); // Poll every 30 seconds

  // Also do an immediate first check after 5 seconds (same handling as the others)
  _pixFirstCheckTimer = setTimeout(checkOnce, 5000);
}

function stopPixPolling() {
  _pixCheckSeq++; // respostas ainda pendentes passam a ser descartadas
  _pixCheckBusy = false;
  if (_pixPollInterval) {
    clearInterval(_pixPollInterval);
    _pixPollInterval = null;
  }
  if (_pixFirstCheckTimer) {
    clearTimeout(_pixFirstCheckTimer);
    _pixFirstCheckTimer = null;
  }
}

function closePixModal() {
  _pixPollRun++;
  stopPixPolling();
  const modal = document.getElementById('pix-payment-modal');
  if (modal) modal.classList.add('hidden');
  _currentPixPayment = null;
  // Refresh the shop view
  if (_shopTab === 'pilas') {
    const content = document.getElementById('shop-content');
    if (content) renderPilasShop(content);
  }
}

// Load pilas balance on page load if user is logged in
if (window.localUser || (typeof AUTH !== 'undefined' && AUTH.user)) {
  loadPilasBalance();
}

// ╔══════════════════════════════════════════════════════════════╗
//  FULL REPLAY SYSTEM
// ╚══════════════════════════════════════════════════════════════╝
let _replayData = null;
let _replayCursor = 0;
let _replayInterval = null;

// Record events during game
function recordEvent(type, data = {}) {
  if (!TT_G.replay) TT_G.replay = [];
  TT_G.replay.push({ type, data, ts: Date.now(), score: { ...TT_G.score }, rw: [...TT_G.rw] });
}

function openReplayFromGO() {
  // Privacidade (P2-028-R5-02): o replay da partida em andamento não abre; só o de uma partida terminada.
  if (TT_G.phase !== 'game_over') { toast('O replay abre quando a partida termina', 'info'); return; }
  closeModal('m-go');
  if (!TT_G.replay || !TT_G.replay.length) { toast('Sem replay disponível', 'info'); return; }
  _replayData = { events: cpuReplayPublic(TT_G.replay), char: TT_G.char, finalScore: { ...TT_G.score }, hist: [...(TT_G.hist||[])] };
  _replayCursor = 0;
  show('replay-scr');
  renderReplay();
}

function openReplayFromHistory(idx) {
  const h = loadLocalHistory();
  const entry = h[idx];
  if (!entry || !entry.replay) { toast('Replay não disponível para esta partida', 'info'); return; }
  _replayData = { ...entry.replay, events: cpuReplayPublic(entry.replay.events) };
  _replayCursor = 0;
  show('replay-scr');
  renderReplay();
}

function renderReplay() {
  if (!_replayData) return;
  const events = _replayData.events || [];
  const info = document.getElementById('replay-info');
  // P2-062-R2-05: o que vem do replay gravado (nome, placar, tipo e dados do evento) entra como texto, nunca como HTML.
  info.innerHTML = `<strong>${replayEsc(_replayData.char?.name || 'Adversário')}</strong> ${_replayData.char ? charAvatarHTML(_replayData.char) : ''} · Placar final: ${replayNum(_replayData.finalScore?.hu)} × ${replayNum(_replayData.finalScore?.ai)}`;

  // Timeline
  const tl = document.getElementById('replay-timeline');
  tl.innerHTML = events.map((ev, i) => {
    const icons = { card_played:'🃏', truco:'🔥', envido:'🎯', flor:'🌸', round_end:'⚡', hand_end:'🏆' };
    let dados = '';
    try { dados = JSON.stringify(ev.data) || ''; } catch (e) {}
    return `<div class="replay-event ${i===_replayCursor?'active':''} ${ev.type==='round_end'||ev.type==='hand_end'?'round-end':''}"
      onclick="jumpReplay(${i})" title="${replayEsc(String(ev.type) + ': ' + dados.substring(0,40))}">${typeof icons[ev.type] === 'string' ? icons[ev.type] : '•'}</div>`;
  }).join('');
  tl.children[_replayCursor]?.scrollIntoView({ behavior:'smooth', block:'nearest', inline:'center' });

  renderReplayFrame(_replayCursor);
}

function renderReplayFrame(idx) {
  const events = _replayData?.events || [];
  if (!events[idx]) return;
  const ev = events[idx];

  // Privacidade (P2-028-R5-02): o quadro mostra só as cartas já jogadas nesta mão e, no fim dela, as mostradas.
  const mesa = cpuReplayTable(events, idx);
  ['ai', 'hu'].forEach(p => {
    const row = document.getElementById(p === 'ai' ? 'rp-ai-cards' : 'rp-hu-cards');
    if (!row) return;
    row.innerHTML = '';
    mesa[p].forEach(c => {
      const d = document.createElement('div'); d.className = 'replay-mini-card';
      const img = document.createElement('img'); attachCardArt(img, c); img.src = cimg(c); img.alt = `${c.rank} ${c.suit}`;
      d.appendChild(img); row.appendChild(d);
    });
  });

  const typeLabels = { card_played:`${ev.data&&ev.data.player==='hu'?'Você':replayEsc(_replayData?.char?.name||'Adversário')} jogou`, truco:'Truco cantado', envido:'Envido cantado', flor:'Flor!', round_end:'Rodada encerrada', hand_end:'Mão encerrada', showdown:'Cartas mostradas' };
  // Só os rótulos da tabela (texto); um tipo herdado do objeto (constructor, toString) não é texto e cai no escapado.
  const label = typeof typeLabels[ev.type] === 'string' ? typeLabels[ev.type] : replayEsc(ev.type);
  document.querySelector('.replay-info').innerHTML =
    `Evento ${idx+1}/${events.length}: <strong>${label}</strong> · Placar: ${replayNum(ev.score?.hu)}×${replayNum(ev.score?.ai)}`;
}
// Texto do replay dentro de HTML (P2-062-R2-05): escapado; placar só como número inteiro.
function replayEsc(v){return String(v).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
function replayNum(v){return Number.isInteger(v)&&v>=0&&v<=999?v:0;}

function replayStep(n) {
  const events = _replayData?.events || [];
  _replayCursor = Math.max(0, Math.min(events.length - 1, _replayCursor + n));
  renderReplay();
}

function jumpReplay(idx) {
  _replayCursor = idx;
  renderReplay();
}

function toggleReplayPlay() {
  const btn = document.getElementById('rp-play-btn');
  if (_replayInterval) {
    clearInterval(_replayInterval);
    _replayInterval = null;
    btn.textContent = '▶ Auto';
  } else {
    btn.textContent = '⏸ Pausar';
    _replayInterval = setInterval(() => {
      const events = _replayData?.events || [];
      if (_replayCursor >= events.length - 1) {
        clearInterval(_replayInterval); _replayInterval = null;
        btn.textContent = '▶ Auto'; return;
      }
      replayStep(1);
    }, 1200);
  }
}

// Patch humanPlay and aiPlay to record events
const ___baseAPlay = aiPlay;
// ╔══════════════════════════════════════════════════════════════╗
//  TOURNAMENT WITH BRACKET (human players)
// ╚══════════════════════════════════════════════════════════════╝
// ══════════════════════════════════════════════════════════════
//  BRACKET TOURNAMENT — with tRPC persistence
// ══════════════════════════════════════════════════════════════
let BRACKET = { size: 4, name: 'Torneio Gaúcho', rounds: [], players: [], currentMatch: null, dbId: null };
// Criações de chave enviadas e ainda não confirmadas: intentKey (conta, nome e jogadores)
// → requestId. Uma entrada só sai quando a chave dela é confirmada.
const BRACKET_PENDING_CREATES = new Map();
// Tentativa de criação mais recente de cada conta: só ela atualiza a tela da chave.
const BRACKET_LATEST_ATTEMPT = new Map();
let BRACKET_CREATE_SEQ = 0;
// Fila das criações de chave de cada conta (uma de cada vez, em ordem).
const BRACKET_CREATE_CHAIN = new Map();
// Identidade desta página (aparelho) nas criações de chave. Com o número da tentativa
// (clientSeq), o servidor recusa uma criação mais antiga que chegue depois de uma mais nova.
const BRACKET_CLIENT_ID = (window.crypto && crypto.randomUUID) ? crypto.randomUUID()
  : 'c-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12);

function setBracketSize(n, el) {
  BRACKET.size = n;
  document.querySelectorAll('#bracket-size-btns .tab-btn').forEach(b => b.classList.remove('active'));
  el.classList.add('active');
  renderBracketPlayerSlots();
}

function renderBracketPlayerSlots() {
  const container = document.getElementById('bracket-players-list');
  if (!container) return;
  let html = '<div style="font-size:.68rem;color:var(--txt3);margin-bottom:.4rem">Nomes dos jogadores:</div>';
  for (let i = 0; i < BRACKET.size; i++) {
    const val = i === 0 ? (TT_P.name || 'Você') : '';
    const placeholder = i === 0 ? 'Você (jogador 1)' : `Jogador ${i + 1}`;
    html += `<input class="auth-input" id="bp-name-${i}" type="text" placeholder="${placeholder}" value="${val}" maxlength="20" style="width:100%;margin-bottom:.3rem">`;
  }
  container.innerHTML = html;
}

async function createBracketTournament() {
  const _lu = JSON.parse(localStorage.getItem('truco_local_user') || 'null');
  if (!_lu) { toast('Faça login para criar um torneio!', 'info'); return; }
  const name = document.getElementById('bracket-name-input').value.trim() || 'Torneio Gaúcho';
  const players = [];
  for (let i = 0; i < BRACKET.size; i++) {
    const nameInput = document.getElementById('bp-name-' + i);
    const pName = nameInput ? nameInput.value.trim() : '';
    players.push({ id: i, name: pName || (i === 0 ? TT_P.name : `Jogador ${i + 1}`), avatar: i === 0 ? '🤠' : '🌄', seed: i });
  }
  const ownerId = _lu.id ?? null;
  const sameOwner = () => {
    let lu = null;
    try { lu = JSON.parse(localStorage.getItem('truco_local_user') || 'null'); } catch (e) {}
    return !!lu && (lu.id ?? null) === ownerId;
  };

  // A ordem das criações é a ordem das intenções do jogador, e não a ordem em que as esperas
  // assíncronas terminam. Por isso o número da tentativa (clientSeq, a mesma numeração do
  // Piquetes) e o lugar na fila da conta são reservados AGORA, antes de qualquer espera.
  // As esperas abaixo só adiam o envio; depois delas a intenção é revalidada (isLatest).
  //
  // Identidade desta tentativa de criação: o servidor guarda na chave e reconhece num
  // reenvio. É ela, e não o nome, que diz se uma chave ativa é desta tentativa.
  // Uma criação ainda não confirmada guarda a identidade: tocar em "Tente de novo" com a
  // mesma chave (mesma conta, nome e jogadores) reenvia a mesma operação, e o servidor
  // devolve a chave já criada em vez de criar outra.
  // Cada intenção tem a sua entrada: a criação de outra conta (ou de outra chave) no mesmo
  // aparelho não apaga a identidade pendente desta.
  const intentKey = JSON.stringify([ownerId, name, players.map(p => [p.id, p.name, p.avatar, p.seed])]);
  const requestId = BRACKET_PENDING_CREATES.get(intentKey)
    || ((window.crypto && crypto.randomUUID) ? crypto.randomUUID()
      : 'b-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12));
  BRACKET_PENDING_CREATES.set(intentKey, requestId);
  const clearPending = () => { if (BRACKET_PENDING_CREATES.get(intentKey) === requestId) BRACKET_PENDING_CREATES.delete(intentKey); };
  // Esta passa a ser a tentativa mais recente da conta. Só ela muda a tela; a resposta de
  // uma tentativa anterior que chegue depois só confirma e limpa a própria pendência.
  const attempt = ++BRACKET_CREATE_SEQ;
  BRACKET_LATEST_ATTEMPT.set(ownerId, attempt);
  const isLatest = () => BRACKET_LATEST_ATTEMPT.get(ownerId) === attempt;
  // As criações da mesma conta saem uma de cada vez, na ordem em que o jogador as pediu:
  // a próxima só é enviada depois que a anterior teve resposta (ou falhou e foi conferida).
  // Quando a falha deixa o resultado indeterminado (rede caiu, sem resposta), a anterior
  // ainda pode chegar ao servidor depois. Por isso a ordem também é garantida no servidor:
  // cada envio leva o aparelho (BRACKET_CLIENT_ID) e o número da tentativa (clientSeq), e o
  // servidor recusa uma criação mais antiga que outra já gravada deste aparelho. Assim a
  // fila pode seguir sem travar, e um pedido antigo nunca substitui um mais novo.
  let refusedDefinitively = null;
  const prevCreate = BRACKET_CREATE_CHAIN.get(ownerId) || Promise.resolve();
  let releaseCreate;
  const myCreate = new Promise(r => { releaseCreate = r; });
  BRACKET_CREATE_CHAIN.set(ownerId, prevCreate.then(() => myCreate));

  // Criar a chave no servidor abandona o Torneio dos Piquetes ativo deste usuário.
  // Os resultados pendentes do Piquetes saem antes. Espera também um Piquetes já
  // encerrado: o resultado final dele pode ainda estar na fila. Só espera os torneios que
  // já existiam quando o jogador pediu esta chave (uid até aqui): um Piquetes pedido depois
  // entra na fila atrás desta criação e espera por ela, e esperar por ele aqui fecharia um
  // ciclo entre a fila de criação e a fila de resultados.
  const aiTourney = TOURNEY;
  const uidAtIntent = TOURNEY_SEQ;
  try {
    await aiTourney.dbReady;
    await Promise.all([aiTourney.queue, ...[...TOURNEY_UNSYNCED].filter(t => t.ownerId === ownerId && t.uid <= uidAtIntent).map(t => t.queue)]);
  } catch (e) {}
  // A conta pode ter mudado durante a espera: não cria a chave na sessão de outra pessoa.
  // Toda saída antes do envio libera o lugar desta criação na fila da conta.
  if (!sameOwner()) { releaseCreate(); toast('A conta mudou. Crie a chave de novo.', 'info'); return; }
  // Resultado do Piquetes ainda não confirmado pelo servidor: criar a chave agora
  // abandonaria o torneio no servidor e o resultado se perderia.
  const stuckAi = unsyncedTourneyOf(ownerId);
  if (stuckAi) {
    releaseCreate();
    toast('Um resultado do Torneio dos Piquetes ainda aguarda sincronização. Tente de novo em instantes.', 'info');
    enqueueTourneyFlush(stuckAi);
    return;
  }

  // Generate first round locally
  const n = players.length;
  const firstMatches = [];
  for (let i = 0; i < Math.floor(n / 2); i++) {
    firstMatches.push({ p1: { ...players[i], av: players[i].avatar }, p2: { ...players[n - 1 - i], av: players[n - 1 - i].avatar }, winner: null, score: null });
  }
  let rounds = [{ name: getBracketRoundName(n), matches: firstMatches }];
  let dbId = null;
  const mapRounds = rs => rs.map(r => ({
    ...r,
    matches: r.matches.map(m => ({
      ...m,
      p1: { ...m.p1, av: m.p1.avatar },
      p2: { ...m.p2, av: m.p2.avatar },
      winner: m.winner ? { ...m.winner, av: m.winner.avatar } : null,
    }))
  }));

  // Espera as criações pedidas antes desta (a reserva da ordem foi feita acima, na intenção).
  await prevCreate;
  try {
  // Enquanto esperava, a conta mudou ou o jogador já pediu outra chave: esta não é enviada.
  if (!sameOwner() || !isLatest()) return;
  // Persist to server
  try {
    const res = await trpcMutation('tournament.startBracket', { name, players, requestId, clientId: BRACKET_CLIENT_ID, clientSeq: attempt });
    if (res && res.tournamentId) {
      if (res.tournament && res.tournament.status && res.tournament.status !== 'active') {
        // Reenvio de uma criação que outra chave já substituiu: o servidor devolve a chave
        // original sem reativá-la, e ela não abre aqui.
        clearPending();
        if (sameOwner() && isLatest()) toast('Essa chave já foi substituída por outra. Monte a chave de novo.', 'info', 4000);
        return;
      }
      dbId = res.tournamentId;
      if (res.bracketData && res.bracketData.rounds) rounds = mapRounds(res.bracketData.rounds);
    }
  } catch (e) {
    console.warn('Bracket create error:', e);
    if (tourneySendFailure(e) === 'definitive') {
      // Recusa definitiva do servidor (por exemplo, CONFLICT: uma criação mais nova deste
      // aparelho já foi gravada). Nada foi gravado para esta tentativa e a identidade não
      // serve mais: sai da lista de pendentes.
      refusedDefinitively = e;
      clearPending();
    } else if (sameOwner()) {
      // Resultado indeterminado: a resposta pode ter se perdido depois de o servidor criar a
      // chave. A confirmação passa pelo mesmo pedido idempotente (mesma identidade, mesmo
      // aparelho, mesma sequência), e não por uma simples leitura: se a chave existe, o
      // servidor a devolve como `duplicate` e registra nela esta sequência, na mesma
      // transação; assim um pedido mais antigo ainda no caminho é recusado ao chegar. Se não
      // existe, este é o pedido mais recente do jogador e ela é criada agora. Se a
      // confirmação também falhar, a identidade fica guardada para "Tente de novo".
      try {
        const res2 = await trpcMutation('tournament.startBracket', { name, players, requestId, clientId: BRACKET_CLIENT_ID, clientSeq: attempt });
        if (res2 && res2.tournamentId) {
          if (res2.tournament && res2.tournament.status && res2.tournament.status !== 'active') {
            clearPending();
            if (sameOwner() && isLatest()) toast('Essa chave já foi substituída por outra. Monte a chave de novo.', 'info', 4000);
            return;
          }
          dbId = res2.tournamentId;
          if (res2.bracketData && res2.bracketData.rounds) rounds = mapRounds(res2.bracketData.rounds);
        }
      } catch (e2) {
        if (tourneySendFailure(e2) === 'definitive') {
          refusedDefinitively = e2;
          clearPending();
        }
      }
    }
  }
  } finally {
    releaseCreate();
  }

  // Chave confirmada no servidor: o Piquetes ativo foi abandonado lá, e deixa de ser
  // retomável aqui. Sem confirmação, o Piquetes continua disponível.
  if (dbId && aiTourney.ownerId === ownerId && aiTourney.active && !aiTourney.finished) {
    aiTourney.active = false;
    aiTourney.abandoned = true;
  }
  // A conta mudou enquanto a chave era criada: a resposta é da conta anterior e não
  // aparece na sessão atual.
  // A identidade só sai da lista quando a chave dela foi confirmada, mesmo que a conta tenha
  // mudado ou que outra tentativa já esteja na tela.
  if (dbId) clearPending();
  if (!sameOwner()) return;
  // Uma tentativa mais nova da mesma conta já foi iniciada: esta resposta não mexe na tela.
  if (!isLatest()) return;
  // Sem confirmação do servidor, a tela fica como estava e a criação aparece como não
  // confirmada (em vez de abrir uma chave sem ID, ou com o ID de outra).
  if (!dbId) {
    if (refusedDefinitively && refusedDefinitively.code === 'CONFLICT') toast('Essa criação foi substituída por uma mais recente.', 'info', 4000);
    else toast('Não foi possível confirmar a criação da chave. Tente de novo.', 'info', 4000);
    return;
  }

  BRACKET.name = name;
  BRACKET.ownerId = ownerId;
  BRACKET.players = players.map(p => ({ ...p, av: p.avatar }));
  BRACKET.dbId = dbId;
  BRACKET.currentMatch = null;
  BRACKET.rounds = rounds;

  document.getElementById('bracket-setup-inner').style.display = 'none';
  document.getElementById('bracket-view-inner').style.display = 'block';
  renderBracketInner();
}

// Chave ativa da conta guardada no servidor ("☁️ salvo"). Ao recarregar a página, BRACKET
// volta vazio; quando a aba da chave abre assim, busca o torneio ativo e, se for uma chave
// (Torneio entre Humanos), mostra de novo, com as rodadas e os resultados já gravados.
let BRACKET_RESTORE = null;
let BRACKET_RESTORE_GEN = 0;
// A conta mudou (login, saída ou outra aba): a chave de outra conta sai da tela e da memória,
// buscas em andamento são descartadas e a chave da conta atual é buscada de novo.
// Conta da última troca vista: a montagem (título e nomes digitados) pertence a ela, mesmo
// antes de a chave existir.
var BRACKET_LAST_ACCOUNT = (function() {
  try { const lu = JSON.parse(localStorage.getItem('truco_local_user') || 'null'); return lu ? (lu.id ?? null) : undefined; }
  catch (e) { return undefined; }
})();
function onBracketAccountChanged() {
  let lu = null;
  try { lu = JSON.parse(localStorage.getItem('truco_local_user') || 'null'); } catch (e) {}
  const cur = lu ? (lu.id ?? null) : undefined;
  const accountChanged = cur !== BRACKET_LAST_ACCOUNT;
  BRACKET_LAST_ACCOUNT = cur;
  BRACKET_RESTORE_GEN++;
  BRACKET_RESTORE = null;
  if (accountChanged || BRACKET.ownerId !== cur) {
    BRACKET = { size: 4, name: 'Torneio Gaúcho', rounds: [], players: [], currentMatch: null, dbId: null };
    const setup = document.getElementById('bracket-setup-inner');
    const view = document.getElementById('bracket-view-inner');
    if (setup) setup.style.display = 'block';
    if (view) view.style.display = 'none';
    for (const id of ['bracket-header-inner', 'bracket-main-inner', 'bracket-actions-inner']) {
      const el = document.getElementById(id);
      if (el) el.innerHTML = '';
    }
    // O título e os nomes digitados na montagem também eram da conta anterior.
    const nameInput = document.getElementById('bracket-name-input');
    if (nameInput) nameInput.value = '';
    if (typeof renderBracketPlayerSlots === 'function') renderBracketPlayerSlots();
  }
  const panel = document.getElementById('tourney-panel-bracket');
  if (panel && panel.style.display !== 'none' && !BRACKET.rounds.length) renderBracketInner();
}
function restoreActiveBracket() {
  if (BRACKET.rounds.length || BRACKET_RESTORE || typeof window.trpcQuery !== 'function') return BRACKET_RESTORE;
  let lu = null;
  try { lu = JSON.parse(localStorage.getItem('truco_local_user') || 'null'); } catch (e) {}
  if (!lu) return null;
  const ownerId = lu.id ?? null;
  const sameOwner = () => {
    let cur = null;
    try { cur = JSON.parse(localStorage.getItem('truco_local_user') || 'null'); } catch (e) {}
    return !!cur && (cur.id ?? null) === ownerId;
  };
  const attempt = BRACKET_CREATE_SEQ;
  const gen = BRACKET_RESTORE_GEN;
  const restore = window.trpcQuery('tournament.getActive').then(res => {
    if (gen !== BRACKET_RESTORE_GEN) return false;
    const t = res && res.tournament;
    const bd = res && res.bracketData;
    if (!t || t.type !== 'bracket' || t.status !== 'active' || !bd || !Array.isArray(bd.rounds) || !bd.rounds.length) return false;
    // Enquanto buscava: a conta mudou, ou o jogador criou outra chave nesta página.
    if (!sameOwner() || BRACKET.rounds.length || BRACKET_CREATE_SEQ !== attempt) return false;
    BRACKET.name = t.name || 'Torneio Gaúcho';
    BRACKET.ownerId = ownerId;
    BRACKET.players = (bd.players || []).map(p => ({ ...p, av: p.avatar }));
    BRACKET.size = BRACKET.players.length || BRACKET.size;
    BRACKET.dbId = t.id;
    BRACKET.currentMatch = null;
    BRACKET.rounds = bd.rounds.map(r => ({
      ...r,
      matches: (r.matches || []).map(m => ({
        ...m,
        p1: { ...m.p1, av: m.p1.avatar },
        p2: { ...m.p2, av: m.p2.avatar },
        winner: m.winner ? { ...m.winner, av: m.winner.avatar } : null,
      })),
    }));
    // Resultados jogados neste aparelho que o servidor ainda não confirmou: aparecem como
    // jogados e voltam a ser enviados.
    overlayPendingBracketResults(BRACKET);
    flushBracketQueue();
    document.getElementById('bracket-setup-inner').style.display = 'none';
    document.getElementById('bracket-view-inner').style.display = 'block';
    renderBracketInner();
    return true;
  }).catch(e => { console.warn('Bracket restore error:', e); return false; })
    .finally(() => { if (BRACKET_RESTORE === restore) BRACKET_RESTORE = null; });
  BRACKET_RESTORE = restore;
  return restore;
}

function getBracketRoundName(n) {
  if (n >= 16) return 'Oitavas de Final';
  if (n >= 8) return 'Quartas de Final';
  if (n >= 4) return 'Semifinal';
  return 'Final';
}

function renderBracketInner() {
  const header = document.getElementById('bracket-header-inner');
  if (!header) return;
  if (!BRACKET.rounds.length) {
    // Show setup
    document.getElementById('bracket-setup-inner').style.display = 'block';
    document.getElementById('bracket-view-inner').style.display = 'none';
    renderBracketPlayerSlots();
    // A chave criada antes de recarregar a página fica guardada no servidor: traz de volta.
    restoreActiveBracket();
    return;
  }
  header.innerHTML = `<div style="text-align:center;margin-bottom:.7rem">
    <div style="font-size:1.1rem;font-weight:700">${escapeRoomText(BRACKET.name)}</div>
    <div style="font-size:.7rem;color:var(--txt3)">${BRACKET.players.length} participantes${BRACKET.dbId ? ' · ☁️ salvo' : ''}</div>
  </div>`;

  const main = document.getElementById('bracket-main-inner');
  main.innerHTML = BRACKET.rounds.map((round, ri) => `
    <div class="bracket-col">
      <div class="bracket-col-title">${escapeRoomText(round.name)}</div>
      ${round.matches.map((m, mi) => `
        <div class="match-card">
          <div class="match-player ${m.winner && m.winner.id === m.p1.id ? 'winner' : m.winner ? 'loser' : ''}">
            <span class="match-player-av">${escapeRoomText(m.p1.av || m.p1.avatar || '🌄')}</span>${escapeRoomText(m.p1.name)}
            ${m.score ? `<span class="match-score">${m.winner && m.winner.id === m.p1.id ? escapeRoomText(m.score) : '–'}</span>` : ''}
          </div>
          <div class="match-vs">vs</div>
          <div class="match-player ${m.winner && m.winner.id === m.p2.id ? 'winner' : m.winner ? 'loser' : ''}">
            <span class="match-player-av">${escapeRoomText(m.p2.av || m.p2.avatar || '🌄')}</span>${escapeRoomText(m.p2.name)}
            ${m.score ? `<span class="match-score">${m.winner && m.winner.id === m.p2.id ? escapeRoomText(m.score) : '–'}</span>` : ''}
          </div>
          ${!m.winner ? `<div style="padding:.3rem;text-align:center"><button onclick="playBracketMatch(${ri},${mi})" style="background:var(--gold);color:#fff;border:none;border-radius:999px;padding:.25rem .7rem;cursor:pointer;font-size:.72rem;font-weight:700">Jogar</button></div>` : ''}
        </div>`).join('')}
    </div>`).join('<div style="font-size:1.2rem;color:var(--bdr2);align-self:center">→</div>');

  // Champion
  const lastRound = BRACKET.rounds[BRACKET.rounds.length - 1];
  const champion = lastRound && lastRound.matches.length === 1 && lastRound.matches[0].winner;
  if (champion && lastRound.matches.every(m => m.winner)) {
    main.innerHTML += `<div style="text-align:center;align-self:center;padding:1rem">
      <div style="font-size:2.5rem">🏆</div>
      <div style="font-weight:700;font-size:.85rem">Campeão!</div>
      <div style="font-size:1rem">${escapeRoomText(champion.av || champion.avatar || '🌄')} ${escapeRoomText(champion.name)}</div>
    </div>`;
  }

  // Actions
  const actions = document.getElementById('bracket-actions-inner');
  if (!actions) return;
  const pending = lastRound?.matches.filter(m => !m.winner).length ?? 0;
  const waiting = BRACKET.dbId ? bracketPendingOf(BRACKET.ownerId, BRACKET.dbId).length : 0;
  if (waiting && !champion) {
    actions.innerHTML = `<div style="text-align:center;font-size:.72rem;color:var(--txt3)">☁️ Aguardando o servidor confirmar ${waiting === 1 ? '1 resultado' : waiting + ' resultados'}…</div>`;
  } else if (pending === 0 && BRACKET.rounds.length && !champion) {
    actions.innerHTML = `<button class="mb mb-yes" onclick="advanceBracketLocal()">Próxima rodada →</button>`;
  } else if (champion) {
    if (champion.id === 0 && TT_P.advStats) countBracketChampionOnce();
    actions.innerHTML = `<button class="mb mb-sec" onclick="resetBracket()">Novo Torneio</button>`;
  } else {
    actions.innerHTML = '';
  }
}

// O título de campeão da chave conta uma vez por chave, por mais que a tela seja desenhada
// de novo (P3-046-08). A regra da contagem não muda: +1 em tourneyWins para o campeão.
// Chave salva no servidor: a marca fica no perfil (bracketChampionsCounted), e vale
// também depois de recarregar a página ou em outra aba. Chave só local: a marca fica na
// própria chave.
// Rodada 4 (P3-046-12): a contagem roda sob a mesma trava do saldo dos prêmios
// (truco_tourney_prize), parte do perfil gravado (outra aba pode ter contado outro título ou
// aplicado um prêmio: a lista gravada entra, o maior total de títulos vale, e o saldo e as
// marcas de prêmio são adotados como na entrega dos prêmios), grava e confere por leitura.
// Só depois disso a chave fica marcada como contada; se a gravação falha, nada fica contado e
// o próximo desenho da tela tenta de novo. A lista guarda as 200 últimas chaves contadas:
// uma chave só volta à tela enquanto está ativa no servidor ou aberta numa aba, então 200
// cobre de sobra as que ainda podem aparecer.
function countBracketChampionOnce() {
  const b = BRACKET;
  if (b._championCounted) return Promise.resolve(true);
  if (b._championCounting) return b._championCounting;
  const owner = b.ownerId;
  const run = withDeviceLock(TOURNEY_PRIZE_LOCK, () => {
    if (b._championCounted) return true;
    if (b.dbId && currentLocalUserId() !== owner) return false; // outra conta: não conta agora
    if (!TT_P.advStats) return false;
    const key = b.dbId ? 'db-' + b.dbId : null;
    if (!countBracketTitleNow(key)) {
      console.warn('Título da chave: não foi possível gravar o perfil; conta de novo no próximo desenho da tela ou quando o título pendente for aplicado.');
      return false;
    }
    if (key) clearPendingBracketTitle(owner, key);
    b._championCounted = true;
    return true;
  });
  const done = Promise.resolve(run).catch(() => false).then(r => { b._championCounting = null; return r; });
  b._championCounting = done;
  return done;
}

function playBracketMatch(roundIdx, matchIdx) {
  const blocked = bracketMatchBlocked(roundIdx, matchIdx);
  if (blocked) { toast(blocked, 'info', 3500); flushBracketQueue(); return; }
  const match = BRACKET.rounds[roundIdx].matches[matchIdx];
  BRACKET.currentMatch = { roundIdx, matchIdx, p1: match.p1, p2: match.p2 };
  // Opponent is the non-human player
  const opp = match.p1.id === 0 ? match.p2 : match.p1;
  const fakeChar = { ...CHARS[Math.floor(Math.random() * CHARS.length)], name: opp.name, av: opp.av || opp.avatar || '🌄' };
  show('game');
  startGame(fakeChar);
}

function advanceBracketLocal() {
  // Chave salva no servidor: a próxima rodada vem dele, depois de confirmados todos os
  // resultados desta (P2-046-02).
  if (BRACKET.dbId && bracketPendingOf(BRACKET.ownerId, BRACKET.dbId).length) {
    toast('Aguardando o servidor confirmar a rodada.', 'info', 3500);
    flushBracketQueue();
    return;
  }
  const lastRound = BRACKET.rounds[BRACKET.rounds.length - 1];
  const winners = lastRound.matches.map(m => m.winner).filter(Boolean);
  if (winners.length < 2) return;
  const n = winners.length;
  const matches = [];
  for (let i = 0; i < Math.floor(n / 2); i++) {
    matches.push({ p1: winners[i], p2: winners[n - 1 - i], winner: null, score: null });
  }
  BRACKET.rounds.push({ name: getBracketRoundName(n), matches });
  renderBracketInner();
}

function resetBracket() {
  BRACKET = { size: 4, name: 'Torneio Gaúcho', rounds: [], players: [], currentMatch: null, dbId: null };
  document.getElementById('bracket-setup-inner').style.display = 'block';
  document.getElementById('bracket-view-inner').style.display = 'none';
  renderBracketPlayerSlots();
}

// Load tournament history from server
async function loadTourneyHistory() {
  const body = document.getElementById('tourney-history-body');
  if (!body) return;
  const _lu = JSON.parse(localStorage.getItem('truco_local_user') || 'null');
  if (!_lu) {
    body.innerHTML = '<p style="color:var(--txt3);padding:2rem;text-align:center">Faça login para ver seu histórico de torneios.</p>';
    return;
  }
  body.innerHTML = '<p style="color:var(--txt3);padding:1rem;text-align:center">⏳ Carregando...</p>';
  try {
    const history = await trpcQuery('tournament.history', { limit: 20 });
    if (!history || !history.length) {
      body.innerHTML = '<p style="color:var(--txt3);padding:2rem;text-align:center">Nenhum torneio concluído ainda.</p>';
      return;
    }
    body.innerHTML = history.map(t => {
      const date = t.completedAt ? new Date(t.completedAt).toLocaleDateString('pt-BR') : '--';
      const pct = Math.round(t.wins / t.totalRounds * 100);
      const isChamp = t.wins === t.totalRounds;
      return `<div style="background:var(--surf);border:1.5px solid ${isChamp ? 'var(--gold-bdr)' : 'var(--bdr)'};border-radius:var(--r2);padding:.85rem;margin-bottom:.6rem">
        <div style="display:flex;align-items:center;gap:.6rem">
          <span style="font-size:1.6rem">${isChamp ? '🏆' : '🎖️'}</span>
          <div style="flex:1">
            <div style="font-weight:700;font-size:.85rem">${t.name}</div>
            <div style="font-size:.65rem;color:var(--txt3)">${date} · ${t.type === 'ai' ? 'vs IA' : 'Bracket'}</div>
          </div>
          <div style="text-align:right">
            <div style="font-size:.85rem;font-weight:700;color:${isChamp ? 'var(--gold)' : 'var(--txt2)'}">${t.wins}/${t.totalRounds}</div>
            ${t.coinsAwarded ? `<div style="font-size:.65rem;color:var(--txt3)">🪙 +${t.coinsAwarded}</div>` : ''}
          </div>
        </div>
        <div style="background:var(--bdr);border-radius:999px;height:4px;margin-top:.5rem">
          <div style="background:${isChamp ? 'var(--gold)' : 'var(--green)'};height:4px;border-radius:999px;width:${pct}%"></div>
        </div>
      </div>`;
    }).join('');
  } catch (e) {
    body.innerHTML = '<p style="color:var(--red);padding:1rem;text-align:center">Erro ao carregar histórico.</p>';
  }
}

// Initialize bracket player slots on first render
document.addEventListener('DOMContentLoaded', () => { renderBracketPlayerSlots(); });

// Hook into endGame for bracket
// ╔══════════════════════════════════════════════════════════════╗
//  ONBOARDING — guided first game
// ╚══════════════════════════════════════════════════════════════╝
const OB_STEPS = [
  { title:'Bem-vindo ao Truco Meu Galo! 🤠', body:'Vou te guiar pela sua primeira partida. Você vai aprender jogando!', target:null },
  { title:'Suas cartas', body:'Estas são suas 3 cartas. As com ★ são manilhas — as mais fortes do baralho!', target:'p-hand' },
  { title:'A mão 👑', body:'A mão (indicado por 👑) joga primeiro. Em empate geral, a mão vence!', target:'mano-hu-label' },
  { title:'Jogar uma carta', body:'Toque em qualquer carta para jogá-la. Comece com uma carta média para não revelar suas manilhas!', target:'p-hand' },
  { title:'Botões de ação', body:'Antes de jogar, você pode pedir Envido (disputar pontos extras) ou gritar Truco para aumentar a aposta!', target:'sbtns' },
  { title:'A mesa de jogo', body:'As cartas jogadas aparecem aqui no feltro verde. Quem jogar a carta mais forte vence a rodada!', target:'felt-wrap' },
  { title:'O placar', body:'Primeiro a 18 pontos vence a partida! Acompanhe o placar aqui no topo.', target:'g-hdr' },
  { title:'Pronto! Bom jogo! 🎉', body:'Agora é com você. Se precisar de ajuda, ative o Modo Treino nas configurações!', target:null },
];
let _obStep = 0;

function startOnboarding() {
  if (localStorage.getItem('truco_ob_done')) return;
  const overlay = document.getElementById('ob-overlay');
  if (!overlay) return;
  _obStep = 0;
  overlay.style.display = '';
  overlay.classList.remove('hidden');
  showObStep(0);
}

function showObStep(idx) {
  const step = OB_STEPS[idx];
  if (!step) { skipOnboarding(); return; }
  _obStep = idx;
  document.getElementById('ob-tip-title').textContent = step.title;
  document.getElementById('ob-tip-body').textContent = step.body;

  // Dots
  document.getElementById('ob-dots').innerHTML = OB_STEPS.map((_,i) =>
    `<div class="ob-dot ${i===idx?'active':''}"></div>`).join('');

  // Spotlight
  const spotlight = document.getElementById('ob-spotlight');
  const tip = document.getElementById('ob-tip');
  if (step.target) {
    const el = document.getElementById(step.target);
    if (el) {
      const r = el.getBoundingClientRect();
      spotlight.style.cssText = `top:${r.top-8}px;left:${r.left-8}px;width:${r.width+16}px;height:${r.height+16}px;`;
      // A dica fica dentro da tela: abaixo do alvo quando cabe, senão acima dele.
      tip.style.transform = 'none';
      const tipBox = tip.getBoundingClientRect();
      const below = r.bottom + 16;
      const top = below + tipBox.height <= innerHeight - 8 ? below : Math.max(8, r.top - 16 - tipBox.height);
      tip.style.top = top + 'px';
      tip.style.left = Math.max(8, Math.min(r.left, innerWidth - tipBox.width - 8)) + 'px';
    }
  } else {
    spotlight.style.cssText = 'width:0;height:0;box-shadow:none;';
    tip.style.top = '50%'; tip.style.left = '50%';
    tip.style.transform = 'translate(-50%,-50%)';
  }
}

function nextOnboarding() { showObStep(_obStep + 1); }
function skipOnboarding() {
  const ob=document.getElementById('ob-overlay');if(ob){ob.classList.add('hidden');ob.style.display='none';}
  localStorage.setItem('truco_ob_done','1');
}


// Override deal() to use correct target
// ╔══════════════════════════════════════════════════════════════╗
//  REGIONAL RANKING
// ╚══════════════════════════════════════════════════════════════╝
const REGIONS = [
  { id:'RS', name:'Rio Grande do Sul', flag:'🇧🇷', sub:'RS' },
  { id:'SC', name:'Santa Catarina',    flag:'🇧🇷', sub:'SC' },
  { id:'PR', name:'Paraná',            flag:'🇧🇷', sub:'PR' },
  { id:'SP', name:'São Paulo',         flag:'🇧🇷', sub:'SP' },
  { id:'AR', name:'Argentina',         flag:'🇦🇷', sub:'AR' },
  { id:'UY', name:'Uruguai',           flag:'🇺🇾', sub:'UY' },
  { id:'global', name:'Global',        flag:'🌍', sub:'' },
];

let _selectedRegion = localStorage.getItem('truco_region') || 'RS';

function setMyRegion(id) {
  _selectedRegion = id;
  localStorage.setItem('truco_region', id);
  if (!TT_P.region) { TT_P.region = id; saveP(); }
}

function renderRegional() {
  const grid = document.getElementById('region-grid');
  grid.innerHTML = REGIONS.map(r => `
    <div class="region-btn ${r.id===_selectedRegion?'sel':''}" onclick="selectRegion('${r.id}')">
      <span class="region-flag">${r.flag}</span>${r.name}
    </div>`).join('');
  renderRegionalTable();
}

function selectRegion(id) {
  _selectedRegion = id;
  renderRegional();
}

function renderRegionalTable() {
  const board = getLeaderboard();
  // Filter by region (in real app, each entry would have region)
  // Simulate by assigning regions based on name hash
  const filtered = _selectedRegion === 'global' ? board : board.filter((e, i) => {
    // Assign regions to seeded entries and check real player's region
    if (e.name === TT_P.name) return (TT_P.region || 'RS') === _selectedRegion;
    return REGIONS[i % REGIONS.length].id === _selectedRegion;
  });

  const myElo = getMyElo();
  const table = document.getElementById('regional-table');
  if (!filtered.length) {
    table.innerHTML = '<div style="color:var(--txt3);font-style:italic;text-align:center;padding:1.5rem">Nenhum jogador desta região ainda.<br>Jogue partidas para aparecer aqui!</div>';
    return;
  }

  const rows = filtered.map((e, i) => {
    const isMe = e.name === TT_P.name;
    const d = DIVISIONS.find(d => d.name === e.div) || DIVISIONS[0];
    return `<tr class="${isMe?'me':''}">
      <td class="rank-pos">${i<3?['🥇','🥈','🥉'][i]:i+1}</td>
      <td>${d.icon} ${e.name}</td>
      <td><span class="div-badge ${d.cls}">${e.div}</span></td>
      <td style="font-weight:700;color:var(--gold-d)">${e.elo}</td>
    </tr>`;
  }).join('');

  table.innerHTML = `<div style="font-size:.7rem;color:var(--txt3);margin-bottom:.4rem">
    ${REGIONS.find(r=>r.id===_selectedRegion)?.flag} ${REGIONS.find(r=>r.id===_selectedRegion)?.name} — ${filtered.length} jogadores
    ${TT_P.region !== _selectedRegion && TT_P.region ? '' : `<button onclick="setMyRegion('${_selectedRegion}');renderRegional()" style="float:right;background:none;border:none;color:var(--blue);cursor:pointer;font-size:.7rem">Definir como minha região</button>`}
  </div>
  <table class="rank-table">
    <thead><tr><th>#</th><th>Jogador</th><th>Divisão</th><th>ELO</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>`;
}

// ╔══════════════════════════════════════════════════════════════╗
//  AI COACH / TRAINING MODE
// ╚══════════════════════════════════════════════════════════════╝
let _coachMode = false;
let _coachQueue = [];

function toggleCoachMode() {
  _coachMode = document.getElementById('cfg-coach').checked;
  CFG.coachMode = _coachMode;
  saveCfg();
  const overlay = document.getElementById('coach-overlay');
  if (_coachMode) {
    overlay.classList.remove('hidden');
    showCoachTip('welcome');
    toast('Modo Treino ativado! A IA vai explicar cada decisão.', 'info');
  } else {
    overlay.classList.add('hidden');
  }
}

function exitCoachMode() {
  _coachMode = false;
  CFG.coachMode = false;
  if (document.getElementById('cfg-coach')) document.getElementById('cfg-coach').checked = false;
  saveCfg();
  document.getElementById('coach-overlay').classList.add('hidden');
}

const COACH_TIPS = {
  welcome: { title:'Modo Treino ativado!', body:'Vou explicar cada decisão da IA e sugerir jogadas. Aprenda enquanto joga!' },
  ai_play_strong: { title:'IA jogou forte', body:'A IA jogou a carta mais forte porque precisa vencer esta rodada para garantir a mão.' },
  ai_play_weak: { title:'IA preservou manilha', body:'A IA jogou uma carta fraca porque já está ganhando. Guardou as manilhas para quando precisar.' },
  ai_truco: { title:'A IA pediu Truco', body:'Ela pode ter cartas fortes ou estar blefando. Pense nas tuas cartas e no placar antes de dizer Quero.' },
  ai_truco_bluff: { title:'A IA pode estar blefando!', body:'Este personagem tem alta chance de blefe. Analise o placar antes de dizer Quero.' },
  ai_envido: { title:'IA pediu Envido', body:'Compare com os teus pontos de envido antes de dizer Quero: com poucos pontos, o Não quero perde menos.' },
  hu_should_truco: { title:'Dica: Truco aqui!', body:'Você tem carta(s) forte(s). Considere pedir Truco para aumentar os pontos em jogo!' },
  hu_should_envido: { title:'Dica: Seu envido é forte', body:'Seus pontos de envido parecem bons. Considere pedir Envido antes de jogar!' },
  ai_fold_truco: { title:'IA disse Não quero ao Truco', body:'A IA disse Não quero porque suas cartas eram fracas. Soube a hora de ceder: quem diz Não quero entrega o valor anterior (1 no Truco, 2 no Retruco, 3 no Vale Quatro) para não perder mais.' },
  round_draw: { title:'Empate! Regra da Mão', body:'Em empate, quem é a mão (👑) joga primeiro na próxima rodada e vence se tudo empatar.' },
  envido_calc: { title:'Como calcular Envido', body:`Seu envido: ${0}pts. Duas cartas do mesmo naipe = 20 + soma dos valores (figuras valem 0).` },
};

function showCoachTip(key, extra = {}) {
  if (!_coachMode) return;
  const tip = COACH_TIPS[key];
  if (!tip) return;
  const overlay = document.getElementById('coach-overlay');
  overlay.classList.remove('hidden');
  document.getElementById('coach-tip-title').textContent = tip.title;
  let body = tip.body;
  if (key === 'envido_calc') body = `Seu envido: ${TT_G.envPts?.hu||0}pts. Duas cartas do mesmo naipe = 20 + valores (figuras valem 0).`;
  document.getElementById('coach-tip-body').textContent = body;
}

function nextCoachTip() {
  if (_coachQueue.length) {
    showCoachTip(_coachQueue.shift());
  } else {
    document.getElementById('coach-overlay').classList.add('hidden');
  }
}

// Inject coach tips at key moments
const _cBaseAiCallTruco = aiCallTruco;
const _cBaseAiCallEnvido = aiCallEnvido;
// Suggest actions to human
function analyzeAndCoach() {
  if (!_coachMode || TT_G.phase !== 'playing' || TT_G.turn !== 'hu') return;
  const myPts = TT_G.envPts?.hu || 0;
  const hasStrong = TT_G.pHand?.filter(c => c.tv >= 10).length >= 2;
  const hasMan = TT_G.pHand?.some(c => c.tv >= 11);
  if (!TT_G.pfirst?.hu && !TT_G.envRes && myPts >= 24) {
    setTimeout(() => showCoachTip('hu_should_envido'), 800);
  } else if (!TT_G.lastTruChal && (hasMan || hasStrong) && TT_G.rw.length === 0) {
    setTimeout(() => showCoachTip('hu_should_truco'), 1200);
  }
}

// ╔══════════════════════════════════════════════════════════════╗
//  VOICE SYNTHESIS — Web Speech API
// ╚══════════════════════════════════════════════════════════════╝
const VOICE_PITCH = {
  gauchao: 0.8, prenda: 1.3, peao: 0.7, missioneiro: 0.9,
  farroupilha: 1.0, serrana: 1.2, pampeano: 0.75, curupira: 1.1,
};
const VOICE_RATE = {
  gauchao: 0.85, prenda: 1.1, peao: 0.9, missioneiro: 0.8,
  farroupilha: 1.05, serrana: 1.0, pampeano: 0.9, curupira: 0.95,
};

let _voiceEnabled = false;
let _voices = [];

function initVoice() {
  if (!window.speechSynthesis) return;
  const load = () => { _voices = window.speechSynthesis.getVoices(); };
  load();
  window.speechSynthesis.onvoiceschanged = load;
}

function getBestVoice(lang = 'pt-BR') {
  // Prefer Portuguese voices, fall back to any available
  return _voices.find(v => v.lang.startsWith('pt')) ||
         _voices.find(v => v.lang.startsWith('es')) ||
         _voices[0] || null;
}

function speak(text, charId = 'gauchao') {
  if (!_voiceEnabled || !window.speechSynthesis || !text) return;
  // A narração dos efeitos (resultado do Envido, versos da Flor) tem prioridade: com ela na fila ou falando, a frase
  // do personagem entra atrás dela; sem ela, como sempre, a frase nova corta a anterior do personagem.
  // O verso da Flor (áudio) também tem prioridade: enquanto toca, a frase do personagem fica só no balão.
  if (typeof fxFlorAudioPlaying === 'function' && fxFlorAudioPlaying()) return;
  // A fala gravada de um canto também: enquanto toca, a frase do personagem fica só no balão.
  if (typeof fxVoiceIsPlaying === 'function' && fxVoiceIsPlaying()) return;
  if (!(typeof fxNarrating === 'function' && fxNarrating())) window.speechSynthesis.cancel();
  const utter = new SpeechSynthesisUtterance(text);
  const voice = getBestVoice();
  if (voice) utter.voice = voice;
  utter.lang = 'pt-BR';
  utter.pitch = VOICE_PITCH[charId] || 1.0;
  utter.rate = VOICE_RATE[charId] || 0.9;
  utter.volume = 0.85;

  // Show voice indicator in bubble
  const bubble = document.getElementById('bubble');
  if (bubble) {
    const indicator = document.createElement('div');
    indicator.className = 'voice-indicator';
    indicator.innerHTML = '<span class="voice-bars"><span class="vb" style="height:40%"></span><span class="vb"></span><span class="vb"></span><span class="vb"></span><span class="vb" style="height:60%"></span></span>';
    bubble.appendChild(indicator);
    utter.onend = () => indicator.remove();
  }
  window.speechSynthesis.speak(utter);
}

// Override bubbleSay to also speak
const _vsBaseBubble = bubbleSay;
function toggleVoice() {
  _voiceEnabled = CFG.voice = document.getElementById('cfg-voice')?.checked || false;
  saveCfg();
  if (_voiceEnabled) {
    initVoice();
    toast('🔊 Voz dos personagens ativada!', 'info');
    setTimeout(() => speak('Buenas, vivente! Tô pronto pra jogar.', TT_G.char?.id || 'gauchao'), 300);
  } else {
    window.speechSynthesis?.cancel();
  }
}

// ╔══════════════════════════════════════════════════════════════╗
//  CAPACITOR CONFIG — native app setup
// ╚══════════════════════════════════════════════════════════════╝
function showCapacitorSetup() {
  const instructions = `
Para publicar como App nativo (iOS/Android):

1. Instale o Capacitor:
   npm install @capacitor/core @capacitor/cli
   npm install @capacitor/android @capacitor/ios

2. Inicialize:
   npx cap init "Truco Meu Galo" "br.trucomeugalo.app"

3. Adicione as plataformas:
   npx cap add android
   npx cap add ios

4. Copie os assets:
   npx cap copy

5. Abra no IDE:
   npx cap open android   (Android Studio)
   npx cap open ios       (Xcode)

Este HTML já inclui:
✅ PWA manifest
✅ Service Worker
✅ Apple meta tags  
✅ Theme color
✅ Viewport mobile
  `.trim();
  alert(instructions);
}

// ╔══════════════════════════════════════════════════════════════╗
//  PATCH INIT — wire everything together
// ╚══════════════════════════════════════════════════════════════╝

// Override the existing init block
const _origInit = () => {};

// Load auth state
loadAuth();

// Apply coach + voice config
document.addEventListener('DOMContentLoaded', () => {
  initVoice();
  _voiceEnabled = CFG.voice || false;
  _coachMode = CFG.coachMode || false;
  applyShopTheme();

  // Add Capacitor button to settings
  setTimeout(() => {
    const sheet = document.querySelector('.settings-sheet');
    if (sheet && !document.getElementById('cap-btn')) {
      const div = document.createElement('div');
      div.className = 'set-row';
      div.id = 'cap-btn';
      div.innerHTML = `<div><div class="set-lbl">App Nativo (Capacitor)</div><div class="set-sub">Publique na App Store / Google Play</div></div><button onclick="showCapacitorSetup()" style="background:var(--surf2);border:1px solid var(--bdr2);border-radius:999px;padding:.25rem .75rem;cursor:pointer;font-size:.72rem;color:var(--txt2)">Ver guia</button>`;
      sheet.insertBefore(div, sheet.querySelector('.mb'));
    }
  }, 200);
});

// Patch startGame for onboarding + coach + presence
// Patch deal for coach analysis
// Patch humanPlay for coach + replay
// Wire up voice toggle to the correct function
document.addEventListener('change', e => {
  if (e.target.id === 'cfg-voice') toggleVoice();
  if (e.target.id === 'cfg-coach') toggleCoachMode();
});

// Add "Ver Replay" to history entries
const _baseRenderHistory = renderHistory;
// Save replay with match history
const _baseSaveMatchHist = saveMatchHistory;
// ── Add regional ranking button to ranking screen ──
const _baseRenderRanking = renderRanking;
// ── Region selection in profile ──
const _baseRenderProfile2 = renderProfile;
// Truco Meu Galo v8 carregado

// ── Histórico de Partidas Online ──
async function renderOnlineHistory() {
  const el = document.getElementById('online-history-body');
  if (!el) return;
  el.innerHTML = '<div class="spinner" style="margin:2rem auto"></div>';
  try {
    const user = window.localUser || (typeof AUTH !== 'undefined' ? AUTH.user : null);
    if (!user) {
      el.innerHTML = '<div style="text-align:center;padding:2rem;color:var(--txt3);font-size:.8rem">Faça login para ver seu histórico online.</div>';
      return;
    }
    const matches = (await window.trpcQuery('online.matchHistory')) ?? [];
    if (!matches.length) {
      el.innerHTML = '<div style="text-align:center;padding:2rem;color:var(--txt3);font-size:.8rem">🌐 Nenhuma partida online registrada ainda.<br><br>Jogue sua primeira partida online!</div>';
      return;
    }
    const rows = matches.map(m => {
      const isP1 = m.player1Id === user.id;
      const myScore = isP1 ? m.scoreP1 : m.scoreP2;
      const oppScore = isP1 ? m.scoreP2 : m.scoreP1;
      const oppName = isP1 ? m.player2Name : m.player1Name;
      const won = m.winnerId === user.id;
      const date = new Date(m.playedAt).toLocaleDateString('pt-BR', { day:'2-digit', month:'2-digit', year:'2-digit' });
      const dur = m.durationSeconds ? Math.floor(m.durationSeconds/60) + 'min' : '';
      const wo = m.isWalkover ? ' (W.O.)' : '';
      const resultColor = won ? 'var(--green)' : 'var(--red)';
      const resultLabel = won ? 'Vitória' : 'Derrota';
      return `<div style="display:flex;align-items:center;gap:.6rem;padding:.6rem .5rem;border-bottom:1px solid var(--bdr);">
        <div style="font-size:1.2rem">${won ? '🏆' : '💔'}</div>
        <div style="flex:1;min-width:0">
          <div style="font-size:.78rem;font-weight:700;color:var(--txt1)">${escapeRoomText(oppName)}${wo}</div>
          <div style="font-size:.62rem;color:var(--txt3)">${date}${dur ? ' · ' + dur : ''} · ${m.mode.toUpperCase()}</div>
        </div>
        <div style="text-align:right">
          <div style="font-size:.9rem;font-weight:700;color:${resultColor}">${myScore}×${oppScore}</div>
          <div style="font-size:.6rem;color:${resultColor}">${resultLabel}</div>
        </div>
      </div>`;
    }).join('');
    el.innerHTML = `<div style="font-size:.65rem;color:var(--txt3);margin-bottom:.5rem;text-align:center">Últimas ${matches.length} partidas online</div>${rows}`;
  } catch(e) {
    el.innerHTML = '<div style="text-align:center;padding:2rem;color:var(--red);font-size:.8rem">Erro ao carregar histórico. Tente novamente.</div>';
    console.error('[OnlineHistory]', e);
  }
}

// ─── BLOCK 4 ───
(function(){
  'use strict';

  // ─── tRPC helper (vanilla fetch) ───
  const TRPC_BASE = '/api/trpc';

  // tRPC 11 + superjson: body must be wrapped as {"json": {...}} and
  // query input must be wrapped as ?input={"json":{...}}
  // Erro tRPC com a mensagem de sempre e, além dela, o código (CONFLICT, BAD_REQUEST,
  // INTERNAL_SERVER_ERROR...) e o status HTTP, para quem precisa saber se pode tentar de novo.
  function trpcErrorFrom(error, status) {
    const e = new Error(error.json?.message || error.message || 'Erro desconhecido');
    const data = error.json?.data || error.data || {};
    e.code = data.code || null;
    e.httpStatus = data.httpStatus || status || null;
    return e;
  }

  async function trpcMutation(path, input) {
    const body = input !== undefined ? JSON.stringify({ json: input }) : JSON.stringify({ json: {} });
    const res = await fetch(`${TRPC_BASE}/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body,
    });
    const json = await res.json();
    if (json.error) throw trpcErrorFrom(json.error, res.status);
    // superjson response: result.data.json or result.data
    const data = json.result?.data;
    return data?.json !== undefined ? data.json : data;
  }

  async function trpcQuery(path, input) {
    const inputParam = input !== undefined
      ? `?input=${encodeURIComponent(JSON.stringify({ json: input }))}`
      : '';
    const res = await fetch(`${TRPC_BASE}/${path}${inputParam}`, {
      method: 'GET',
      credentials: 'include',
    });
    const json = await res.json();
    if (json.error) throw trpcErrorFrom(json.error, res.status);
    const data = json.result?.data;
    return data?.json !== undefined ? data.json : data;
  }

  async function loadRulesTestReport() {
    const target = document.getElementById('rules-tests-body');
    if (!target) return;
    target.innerHTML = '<div style="text-align:center;color:rgba(255,255,255,.65);padding:2rem"><div class="spinner" style="margin:0 auto .7rem"></div>Consultando cobertura automatizada...</div>';
    try {
      const report = await trpcQuery('rulesTests.report');
      const summary = report.summary || {};
      const groups = Array.isArray(report.groups) ? report.groups : [];
      let cards = groups.map(function(group, index) {
        const accents = ['#f2b23c', '#55a8e8', '#d379bb'];
        const scenarios = (group.scenarios || []).map(function(scenario) { return '<li style="display:flex;gap:.48rem;align-items:flex-start;margin:.42rem 0;color:rgba(255,255,255,.84);font-size:.76rem;line-height:1.35"><span style="color:#7be09a">✓</span><span>' + escapeRoomText(scenario) + '</span></li>'; }).join('');
        return '<section style="background:rgba(7,15,28,.52);border:1px solid ' + accents[index % accents.length] + ';border-radius:14px;padding:.9rem;margin:.8rem 0;box-shadow:0 8px 24px rgba(0,0,0,.15)"><div style="display:flex;justify-content:space-between;gap:.7rem;align-items:flex-start"><div><div style="font-family:Georgia,serif;color:' + accents[index % accents.length] + ';font-size:1.05rem;font-weight:700">' + escapeRoomText(group.title) + '</div><div style="color:rgba(255,255,255,.58);font-size:.7rem;margin-top:.22rem;line-height:1.35">' + escapeRoomText(group.description) + '</div></div><span style="background:rgba(123,224,154,.14);border:1px solid rgba(123,224,154,.35);color:#8ce9a9;border-radius:999px;padding:.22rem .46rem;font-size:.61rem;font-weight:800;white-space:nowrap">COBERTO</span></div><ul style="list-style:none;padding:0;margin:.7rem 0 0">' + scenarios + '</ul></section>';
      }).join('');
      const generatedAt = report.generatedAt ? new Date(report.generatedAt).toLocaleString('pt-BR') : 'agora';
      const execution = report.execution || { passed: 0, total: 0, overall: 'failed', checks: [] };
      const executionColor = execution.overall === 'passed' ? '#91efa9' : '#ff9a9a';
      const history = Array.isArray(report.history) ? report.history : [];
      const failedChecks = (execution.checks || []).filter(function(check) { return !check.passed; });
      const hasFailedExecution = execution.overall !== 'passed' || failedChecks.length > 0;
      const statusTitle = hasFailedExecution ? 'Verificação requer atenção' : 'Motor de Regras Validado';
      const statusDescription = hasFailedExecution ? 'Uma ou mais regras não passaram na autoverificação. Revise os checks destacados antes de publicar uma nova versão.' : 'Relatório administrativo da cobertura definida na suíte ' + escapeRoomText(report.suite || 'Vitest') + '.';
      const failureAlert = hasFailedExecution
        ? '<section id="rules-test-failure-alert" role="alert" aria-live="assertive" tabindex="-1" style="background:linear-gradient(135deg,rgba(119,24,37,.94),rgba(83,16,31,.92));border:1px solid #ff8f9c;border-left:5px solid #ff596d;border-radius:14px;padding:1rem;margin:.8rem 0;box-shadow:0 10px 28px rgba(105,12,27,.3)"><div style="display:flex;gap:.75rem;align-items:flex-start"><span aria-hidden="true" style="font-size:1.35rem;line-height:1">⚠</span><div style="min-width:0;flex:1"><div style="color:#fff1f3;font-weight:800;font-size:1rem">Falha detectada na autoverificação</div><div style="color:rgba(255,233,237,.86);font-size:.73rem;line-height:1.4;margin-top:.24rem"><strong>' + failedChecks.length + '</strong> check' + (failedChecks.length === 1 ? '' : 's') + ' reprovado' + (failedChecks.length === 1 ? '' : 's') + '. A execução exige revisão imediata.</div></div></div><ul style="list-style:none;padding:0;margin:.65rem 0 .8rem">' + failedChecks.map(function(check) { return '<li style="color:#ffe1e5;font-size:.72rem;margin:.3rem 0">• ' + escapeRoomText(check.title) + (check.detail ? ' — ' + escapeRoomText(check.detail) : '') + '</li>'; }).join('') + '</ul><button type="button" onclick="loadRulesTestReport()" style="background:#fff2f3;border:1px solid #ffc2ca;border-radius:8px;color:#8f1728;padding:.48rem .75rem;font-weight:800;cursor:pointer">↻ Executar novamente</button></section>'
        : '<div role="status" aria-live="polite" style="display:flex;align-items:center;gap:.42rem;color:#98efad;font-size:.7rem;padding:.15rem .1rem .35rem"><span aria-hidden="true">✓</span><span>Autoverificação aprovada; nenhuma intervenção é necessária.</span></div>';
      const mappedScenarios = groups.reduce(function(total, group) { return total + (Array.isArray(group.scenarios) ? group.scenarios.length : 0); }, 0);
      const mappedPercent = mappedScenarios > 0 ? 100 : 0;
      const executionPercent = Number(execution.total || 0) > 0 ? Math.round((Number(execution.passed || 0) / Number(execution.total || 0)) * 100) : 0;
      const coverageRows = groups.map(function(group, index) {
        const accent = ['#f2b23c', '#55a8e8', '#d379bb'][index % 3];
        const scenarioCount = Array.isArray(group.scenarios) ? group.scenarios.length : 0;
        return '<div style="margin:.55rem 0"><div style="display:flex;justify-content:space-between;gap:.7rem;color:rgba(255,255,255,.8);font-size:.7rem;margin-bottom:.28rem"><span>' + escapeRoomText(group.title) + '</span><strong style="color:' + accent + '">' + scenarioCount + '/' + scenarioCount + '</strong></div><div role="progressbar" aria-label="Cobertura de ' + escapeRoomText(group.title) + '" aria-valuemin="0" aria-valuemax="100" aria-valuenow="100" style="height:7px;background:rgba(255,255,255,.1);border-radius:999px;overflow:hidden"><div style="width:100%;height:100%;background:linear-gradient(90deg,' + accent + ',#e8f5ea);border-radius:inherit"></div></div></div>';
      }).join('');
      const coverageChart = '<section style="background:linear-gradient(135deg,rgba(24,47,58,.7),rgba(37,35,67,.55));border:1px solid rgba(128,206,218,.36);border-radius:14px;padding:.9rem;margin:.8rem 0"><div style="display:flex;gap:.9rem;align-items:center"><div role="img" aria-label="Cobertura de cenários mapeados: ' + mappedPercent + '%" style="width:86px;height:86px;flex:0 0 86px;border-radius:50%;background:conic-gradient(#71d7d1 0 ' + mappedPercent + '%,rgba(255,255,255,.1) ' + mappedPercent + '% 100%);display:grid;place-items:center;box-shadow:inset 0 0 0 1px rgba(255,255,255,.12)"><div style="width:65px;height:65px;border-radius:50%;background:#10232c;display:flex;align-items:center;justify-content:center;flex-direction:column"><strong style="color:#c8fbf5;font-size:1.1rem;line-height:1">' + mappedPercent + '%</strong><span style="color:rgba(255,255,255,.55);font-size:.48rem;text-transform:uppercase;margin-top:.18rem">Mapeado</span></div></div><div><div style="font-family:Georgia,serif;color:#c8fbf5;font-weight:700;font-size:1.02rem">Mapa de Cobertura</div><div style="color:rgba(255,255,255,.62);font-size:.7rem;line-height:1.35;margin-top:.22rem"><strong style="color:#fff">' + mappedScenarios + '/' + mappedScenarios + '</strong> cenários de regra catalogados nesta tela, distribuídos entre Truco, Envido e Flor.</div></div></div><div style="margin-top:.75rem">' + coverageRows + '</div></section>';
      const executionGroupRows = ['truco', 'envido', 'flor'].map(function(groupId, index) {
        const checks = (execution.checks || []).filter(function(check) { return check.group === groupId; });
        const passed = checks.filter(function(check) { return check.passed; }).length;
        const total = checks.length;
        const percent = total ? Math.round((passed / total) * 100) : 0;
        const title = { truco: 'Truco', envido: 'Envido', flor: 'Flor' }[groupId];
        const accent = ['#f2b23c', '#55a8e8', '#d379bb'][index];
        return '<div style="margin:.48rem 0"><div style="display:flex;justify-content:space-between;gap:.7rem;color:rgba(255,255,255,.8);font-size:.68rem;margin-bottom:.24rem"><span>' + title + '</span><strong style="color:' + (percent === 100 ? '#91efa9' : '#ff9a9a') + '">' + passed + '/' + total + ' · ' + percent + '%</strong></div><div role="progressbar" aria-label="Execução de checks de ' + title + '" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' + percent + '" style="height:6px;background:rgba(255,255,255,.1);border-radius:999px;overflow:hidden"><div style="width:' + percent + '%;height:100%;background:linear-gradient(90deg,' + accent + ',' + executionColor + ');border-radius:inherit;transition:width 220ms cubic-bezier(.23,1,.32,1)"></div></div></div>';
      }).join('');
      const executionRows = (execution.checks || []).map(function(check) { return '<li style="display:flex;gap:.48rem;align-items:flex-start;margin:.35rem 0;color:rgba(255,255,255,.82);font-size:.72rem' + (check.passed ? '' : ';background:rgba(255,72,93,.13);border:1px solid rgba(255,143,156,.5);border-radius:7px;padding:.42rem .48rem') + '"><span style="color:' + (check.passed ? '#91efa9' : '#ff9a9a') + '">' + (check.passed ? '✓' : '✕') + '</span><span>' + escapeRoomText(check.title) + (check.passed ? '' : ' — ' + escapeRoomText(check.detail || 'Falhou')) + '</span></li>'; }).join('');
      const historyRows = history.slice(0, 10).map(function(item) {
        const isFailure = item.status === 'failed';
        const failed = Array.isArray(item.failedChecks) ? item.failedChecks : [];
        const executionId = Number(item.id) || 0;
        const createdAt = item.createdAt ? new Date(item.createdAt).toLocaleString('pt-BR') : 'agora';
        const detail = isFailure && failed.length ? failed.map(function(check) { return escapeRoomText(check.group || 'regra') + ': ' + escapeRoomText(check.title || 'Check reprovado'); }).join(' · ') : 'Nenhuma falha registrada';
        return '<li style="padding:.62rem 0;border-top:1px solid rgba(255,255,255,.09)"><div style="display:flex;justify-content:space-between;gap:.6rem;align-items:flex-start"><div style="min-width:0"><div style="color:' + (isFailure ? '#ffb6bf' : '#9cefb0') + ';font-size:.72rem;font-weight:800">' + (isFailure ? '⚠ Falha #' + executionId : '✓ Aprovada #' + executionId) + '</div><div style="color:rgba(255,255,255,.58);font-size:.64rem;margin-top:.18rem">' + escapeRoomText(createdAt) + ' · ' + Number(item.passedChecks || 0) + '/' + Number(item.totalChecks || 0) + ' checks · ' + escapeRoomText(item.executedByName || 'Administrador') + '</div><div style="color:rgba(255,255,255,.78);font-size:.66rem;line-height:1.35;margin-top:.22rem;overflow-wrap:anywhere">' + detail + '</div></div>' + (isFailure && executionId ? '<button type="button" onclick="exportRulesFailureCSV(' + executionId + ')" style="flex:0 0 auto;background:rgba(255,232,235,.12);border:1px solid rgba(255,158,170,.55);border-radius:7px;color:#ffd8dd;padding:.36rem .5rem;font-size:.62rem;font-weight:800;cursor:pointer">⇩ CSV</button>' : '') + '</div></li>';
      }).join('');
      const historySection = '<section aria-label="Histórico de autoverificações" style="background:rgba(18,23,39,.72);border:1px solid rgba(148,173,222,.32);border-radius:14px;padding:.9rem;margin:.8rem 0"><div style="display:flex;justify-content:space-between;gap:.6rem;align-items:center"><div><div style="font-family:Georgia,serif;color:#d8e6ff;font-size:1rem;font-weight:700">Histórico de execuções</div><div style="color:rgba(255,255,255,.56);font-size:.68rem;margin-top:.2rem">Últimas verificações persistidas para auditoria administrativa.</div></div><span style="color:#bcd3ff;font-size:.68rem;font-weight:800">' + history.length + ' registro' + (history.length === 1 ? '' : 's') + '</span></div><ul style="list-style:none;padding:0;margin:.58rem 0 0">' + (historyRows || '<li style="color:rgba(255,255,255,.56);font-size:.72rem;padding:.5rem 0">Nenhuma execução persistida ainda.</li>') + '</ul></section>';
      cards = failureAlert + coverageChart + '<section style="background:rgba(8,31,29,.58);border:1px solid ' + executionColor + ';border-radius:14px;padding:.9rem;margin:.8rem 0"><div style="display:flex;gap:.8rem;align-items:center"><div role="img" aria-label="Autoverificação aprovada em ' + executionPercent + '%" style="width:54px;height:54px;flex:0 0 54px;border-radius:50%;background:conic-gradient(' + executionColor + ' 0 ' + executionPercent + '%,rgba(255,255,255,.1) ' + executionPercent + '% 100%);display:grid;place-items:center"><div style="width:42px;height:42px;border-radius:50%;background:#10211f;display:flex;align-items:center;justify-content:center;color:' + executionColor + ';font-size:.68rem;font-weight:800">' + executionPercent + '%</div></div><div style="min-width:0;flex:1"><div style="font-family:Georgia,serif;color:' + executionColor + ';font-size:1.02rem;font-weight:700">Autoverificação em tempo real</div><div style="color:rgba(255,255,255,.58);font-size:.7rem;margin-top:.2rem">Checks determinísticos executados ao abrir este relatório.</div></div><strong style="color:' + executionColor + ';font-size:1.05rem">' + Number(execution.passed || 0) + '/' + Number(execution.total || 0) + '</strong></div><div style="margin-top:.7rem">' + executionGroupRows + '</div><ul style="list-style:none;padding:0;margin:.7rem 0 0">' + executionRows + '</ul></section>' + cards;
      cards += historySection;
      target.innerHTML = '<section style="background:linear-gradient(135deg,' + (hasFailedExecution ? 'rgba(111,31,45,.78),rgba(76,23,43,.78)' : 'rgba(40,112,91,.72),rgba(20,55,77,.72)') + ');border:1px solid ' + (hasFailedExecution ? 'rgba(255,143,156,.66)' : 'rgba(112,216,180,.5)') + ';border-radius:16px;padding:1rem"><div style="display:flex;justify-content:space-between;gap:.7rem;align-items:flex-start"><div><div style="font-family:Georgia,serif;color:' + (hasFailedExecution ? '#ffe2e6' : '#d6f6da') + ';font-size:1.1rem;font-weight:700">' + statusTitle + '</div><div style="color:rgba(255,255,255,.72);font-size:.7rem;margin-top:.3rem">' + statusDescription + '</div></div><span style="color:' + (hasFailedExecution ? '#ffb0ba' : '#a5f4b9') + ';font-size:1.35rem" aria-hidden="true">' + (hasFailedExecution ? '⚠' : '🛡️') + '</span></div><div style="display:grid;grid-template-columns:repeat(3,1fr);gap:.5rem;margin-top:.9rem"><div style="background:rgba(0,0,0,.18);border-radius:10px;padding:.55rem;text-align:center"><div style="color:#fff;font-weight:800;font-size:1.15rem">' + Number(summary.covered || 0) + '</div><div style="color:rgba(255,255,255,.62);font-size:.58rem;text-transform:uppercase">Cenários</div></div><div style="background:rgba(0,0,0,.18);border-radius:10px;padding:.55rem;text-align:center"><div style="color:#fff;font-weight:800;font-size:1.15rem">' + Number(summary.categories || 0) + '</div><div style="color:rgba(255,255,255,.62);font-size:.58rem;text-transform:uppercase">Grupos</div></div><div style="background:rgba(0,0,0,.18);border-radius:10px;padding:.55rem;text-align:center"><div style="color:#fff;font-weight:800;font-size:.82rem;padding-top:.14rem">' + escapeRoomText(summary.runner || 'Vitest') + '</div><div style="color:rgba(255,255,255,.62);font-size:.58rem;text-transform:uppercase">Executor</div></div></div></section>' + cards + '<div style="text-align:center;color:rgba(255,255,255,.4);font-size:.62rem;padding:.55rem 0">Relatório consultado em ' + escapeRoomText(generatedAt) + '. Execute a suíte de CI para validar uma nova revisão de código.</div>';
      if (hasFailedExecution) {
        const alert = document.getElementById('rules-test-failure-alert');
        if (alert && typeof alert.focus === 'function') alert.focus();
      }
    } catch (error) {
      target.innerHTML = '<section style="text-align:center;padding:2rem;background:rgba(126,25,34,.22);border:1px solid rgba(246,122,135,.42);border-radius:14px"><div style="font-size:1.4rem">⚠️</div><div style="color:#ffc0c6;font-weight:700;margin-top:.4rem">Relatório indisponível</div><div style="color:rgba(255,255,255,.62);font-size:.72rem;margin:.4rem 0 .8rem">A página exige uma sessão de administrador válida.</div><button onclick="loadRulesTestReport()" style="background:#246e5e;border:0;border-radius:8px;color:#fff;padding:.45rem .75rem;font-weight:800;cursor:pointer">Tentar novamente</button></section>';
    }
  }
  window.loadRulesTestReport = loadRulesTestReport;

  var _rulesFailureMonitor = null;
  var _rulesFailurePollInFlight = false;

  function getRulesFailureMonitorUser() {
    return window.localUser || (typeof AUTH !== 'undefined' ? AUTH.user : null);
  }

  function isRulesFailureMonitorAdmin(user) {
    return !!(user && (user.role === 'admin' || (user.email && user.email.toLowerCase() === 'gerentewilliam.pinheiro@gmail.com')));
  }

  function getRulesFailureSeenKey() {
    const user = getRulesFailureMonitorUser();
    return user && user.id ? 'truco_rules_failure_seen_' + user.id : null;
  }

  function getRulesFailureSeenId() {
    const key = getRulesFailureSeenKey();
    return key ? Number(localStorage.getItem(key) || 0) || 0 : 0;
  }

  function markRulesFailureSeen(executionId) {
    const key = getRulesFailureSeenKey();
    if (!key || !Number.isInteger(Number(executionId))) return;
    localStorage.setItem(key, String(Math.max(getRulesFailureSeenId(), Number(executionId))));
  }

  function handleRulesTestFailureAlert(event) {
    const executionId = Number(event && event.executionId) || 0;
    if (executionId && executionId <= getRulesFailureSeenId()) return;
    if (executionId) markRulesFailureSeen(executionId);
    const failed = Array.isArray(event && event.failedChecks) ? event.failedChecks : [];
    const first = failed[0] && failed[0].title ? ': ' + failed[0].title : '';
    toast('⚠️ Falha nas regras detectada' + first, 'warn');
    const testsScreen = document.getElementById('rules-tests-scr');
    if (testsScreen && testsScreen.classList.contains('on')) loadRulesTestReport();
  }

  async function pollRulesTestFailures() {
    if (_rulesFailurePollInFlight || !isRulesFailureMonitorAdmin(getRulesFailureMonitorUser())) return;
    _rulesFailurePollInFlight = true;
    try {
      const failures = await trpcQuery('rulesTests.latestFailures', { afterId: getRulesFailureSeenId() });
      (Array.isArray(failures) ? failures : []).forEach(function(failure) {
        handleRulesTestFailureAlert({
          executionId: failure.id,
          passed: failure.passedChecks,
          total: failure.totalChecks,
          failedChecks: failure.failedChecks,
          createdAt: failure.createdAt,
        });
      });
    } catch (_) {
      // O Socket.IO continua cobrindo a instância local; a próxima consulta tenta novamente.
    } finally {
      _rulesFailurePollInFlight = false;
    }
  }

  function startRulesFailureMonitor() {
    if (!isRulesFailureMonitorAdmin(getRulesFailureMonitorUser()) || _rulesFailureMonitor) return;
    pollRulesTestFailures();
    _rulesFailureMonitor = setInterval(pollRulesTestFailures, 3000);
  }

  function stopRulesFailureMonitor() {
    if (_rulesFailureMonitor) clearInterval(_rulesFailureMonitor);
    _rulesFailureMonitor = null;
  }
  window.startRulesFailureMonitor = startRulesFailureMonitor;
  window.stopRulesFailureMonitor = stopRulesFailureMonitor;

  async function exportRulesFailureCSV(executionId) {
    if (!Number.isInteger(Number(executionId)) || Number(executionId) <= 0) {
      toast('Diagnóstico inválido para exportação.', 'warn');
      return;
    }
    try {
      const data = await trpcQuery('rulesTests.exportFailure', { executionId: Number(executionId) });
      const blob = new Blob(['\uFEFF' + String(data.csv || '')], { type: 'text/csv;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = String(data.filename || 'diagnostico-regras.csv');
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      toast('Diagnóstico exportado em CSV.', 'win');
    } catch (error) {
      toast(error && error.message ? error.message : 'Não foi possível exportar o diagnóstico.', 'warn');
    }
  }
  window.exportRulesFailureCSV = exportRulesFailureCSV;

  // ─── Local user state ───
  let localUser = JSON.parse(localStorage.getItem('truco_local_user') || 'null');
  let resetToken = null;

  // P2-89-R4-01: cadastro, login, senha nova, saída e conferência da sessão passam pela única implementação,
  // window.saveLocalUser (no fim deste bloco). Sem origem = conta confirmada pelo servidor (partida salva, PR #62).
  function saveLocalUser(u) {
    window.saveLocalUser(u);
  }

  function readNewPassword(id, errorId) {
    const password = document.getElementById(id).value;
    if (password.length < 8 || !password.trim()) {
      showError(errorId, 'Crie uma senha com pelo menos 8 caracteres.', id);
      return null;
    }
    if (new TextEncoder().encode(password).length > 72) {
      showError(errorId, 'A senha ficou longa demais: use no máximo 72 caracteres (letras com acento contam em dobro).', id);
      return null;
    }
    if (password !== document.getElementById(id + '-confirm').value) {
      showError(errorId, 'As duas senhas não estão iguais. Digite de novo a confirmação.', id + '-confirm');
      return null;
    }
    return password;
  }

  const EMAIL_FORMAT = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

  /** Mostra ou esconde a senha do campo ao lado do botão. */
  window.laTogglePassword = function(button) {
    const input = document.getElementById(button.getAttribute('aria-controls'));
    if (!input) return;
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    button.setAttribute('aria-pressed', String(show));
    button.setAttribute('aria-label', show ? 'Esconder senha' : 'Mostrar senha');
    button.textContent = show ? 'Esconder' : 'Mostrar';
  };

  function resetPasswordToggles() {
    document.querySelectorAll('#m-auth .la-eye').forEach(button => {
      const input = document.getElementById(button.getAttribute('aria-controls'));
      if (input && input.type !== 'password') window.laTogglePassword(button);
    });
  }

  // ─── Screen switching ───
  window.laShowScreen = function(screenId) {
    document.querySelectorAll('#m-auth .la-screen').forEach(s => s.classList.add('hidden'));
    const el = document.getElementById(screenId);
    if (el) el.classList.remove('hidden');
    // Clear errors
    document.querySelectorAll('.la-error').forEach(e => { e.classList.add('hidden'); e.textContent = ''; });
    document.querySelectorAll('#m-auth [aria-invalid="true"]').forEach(input => input.removeAttribute('aria-invalid'));
    resetPasswordToggles();
  };

  /** Mostra o erro na caixa do formulário e, se indicado, marca e foca o campo com problema. */
  function showError(id, msg, fieldId) {
    const el = document.getElementById(id);
    if (el) { el.textContent = msg; el.classList.remove('hidden'); }
    const form = el ? el.closest('form, .la-body') : null;
    if (form) form.querySelectorAll('[aria-invalid="true"]').forEach(input => input.removeAttribute('aria-invalid'));
    const field = fieldId ? document.getElementById(fieldId) : null;
    if (field) {
      field.setAttribute('aria-invalid', 'true');
      field.focus();
    }
  }

  function clearError(id) {
    const el = document.getElementById(id);
    if (el) { el.textContent = ''; el.classList.add('hidden'); }
  }

  // A validação do servidor (Zod) devolve a lista de problemas em JSON como texto da
  // mensagem. Mostra só a primeira mensagem legível, nunca o JSON.
  function readableErrorMessage(e) {
    const raw = String(e?.message || '').trim();
    // Queda de rede chega como erro do fetch, em inglês: troca por uma frase clara.
    if (/failed to fetch|networkerror|load failed|network request failed/i.test(raw)) {
      return 'Sem conexão com o servidor. Confira a internet e tente de novo.';
    }
    if (e instanceof SyntaxError) return 'O servidor não respondeu como esperado. Tente de novo em instantes.';
    if (!raw.startsWith('[') && !raw.startsWith('{')) return raw || 'Não foi possível concluir. Tente de novo.';
    try {
      const parsed = JSON.parse(raw);
      const issues = Array.isArray(parsed) ? parsed : [parsed];
      const first = issues.find(issue => issue && typeof issue.message === 'string' && issue.message.trim());
      if (first) return first.message.trim();
    } catch (_) { /* não é JSON: cai na mensagem genérica abaixo */ }
    return 'Não foi possível concluir. Confira os dados e tente de novo.';
  }

  // ─── States list ───
  const BR_STATES = [
    'AC','AL','AP','AM','BA','CE','DF','ES','GO','MA','MT','MS','MG','PA',
    'PB','PR','PE','PI','RJ','RN','RS','RO','RR','SC','SP','SE','TO'
  ];

  function populateStates() {
    const sel = document.getElementById('rg-state');
    if (!sel) return;
    BR_STATES.forEach(uf => {
      const opt = document.createElement('option');
      opt.value = uf; opt.textContent = uf;
      sel.appendChild(opt);
    });
  }

  window.localLoadCities = function() {
    // Simple: just let user type the city
  };

  // ─── Register ───
  window.localRegister = async function() {
    const name = document.getElementById('rg-name')?.value.trim();
    const email = document.getElementById('rg-email')?.value.trim();
    const phone = document.getElementById('rg-phone')?.value.trim();
    const state = document.getElementById('rg-state')?.value;
    const city = document.getElementById('rg-city')?.value.trim();

    if (!name || name.length < 2) return showError('rg-error', 'Informe seu nome com pelo menos 2 letras.', 'rg-name');
    if (/[<>]/.test(name) || /[<>]/.test(city || '')) return showError('rg-error', 'Use apenas letras, números e pontuação simples no nome e na cidade.', /[<>]/.test(name) ? 'rg-name' : 'rg-city');
    if (!email) return showError('rg-error', 'Informe seu e-mail.', 'rg-email');
    if (!EMAIL_FORMAT.test(email)) return showError('rg-error', 'Confira o e-mail: ele precisa ter o formato nome@provedor.com.', 'rg-email');
    const password = readNewPassword('rg-password', 'rg-error');
    if (password === null) return;

    const btn = document.getElementById('rg-submit');
    btn.disabled = true; btn.textContent = 'Criando sua conta…';

    try {
      const data = await trpcMutation('localAuth.register', { name, email, phone: phone || undefined, state: state || undefined, city: city || undefined, password });
      resetSocketSession();
      saveLocalUser(data.user);
      showVerificationNotice(data.verificationEmail, data.user.email);
      updateLoggedScreen();
      updateHomeCTA();
      if (typeof loadPilasBalance === 'function') loadPilasBalance();
      document.getElementById('rg-password').value = '';
      document.getElementById('rg-password-confirm').value = '';
      // Se havia ação pendente, executa após fechar o modal
      const pendingChar = window._pendingGameChar;
      if (pendingChar) {
        window._pendingGameChar = null;
        closeModal('m-auth');
        setTimeout(() => {
          if (pendingChar === 'marcador') {
            openMarcador();
          } else if (pendingChar === 'online') {
            openOnlineLobby();
          } else if (pendingChar === 'ai-section') {
            openAISelection();
          } else if (pendingChar === 'tournament') {
            startTournament();
          } else {
            startGame(pendingChar); show('game');
          }
        }, 200);
      } else {
        laShowScreen('la-logged');
      }
    } catch (e) {
      const message = readableErrorMessage(e);
      showError('rg-error', message, /e-mail/i.test(message) ? 'rg-email' : undefined);
    } finally {
      btn.disabled = false; btn.textContent = 'Criar minha conta';
    }
  };

  // ─── Login ───
  window.localLogin = async function() {
    const email = document.getElementById('li-email')?.value.trim();
    const password = document.getElementById('li-password').value;

    if (!email) return showError('li-error', 'Informe seu e-mail.', 'li-email');
    if (!EMAIL_FORMAT.test(email)) return showError('li-error', 'Confira o e-mail: ele precisa ter o formato nome@provedor.com.', 'li-email');
    if (!password) return showError('li-error', 'Informe sua senha.', 'li-password');

    const btn = document.getElementById('li-submit');
    btn.disabled = true; btn.textContent = 'Entrando…';

    try {
      const data = await trpcMutation('localAuth.login', { email, password });
      if (data && data.requiresPasswordUpgrade) {
        // Conta do tempo do PIN: o PIN provou quem é; agora cria a senha nova, sem e-mail.
        document.getElementById('li-password').value = '';
        resetToken = data.upgradeToken;
        laShowScreen('la-forgot');
        setForgotSubtitle('Crie agora a senha nova da sua conta, sem precisar de e-mail');
        document.getElementById('la-forgot-step1').style.display = 'none';
        document.getElementById('la-forgot-step2').style.display = '';
        document.getElementById('fp-instructions').textContent = data.message;
        return;
      }
      resetSocketSession();
      saveLocalUser(data.user);
      updateLoggedScreen();
      updateHomeCTA();
      checkAdminAccess();
      if (typeof loadPilasBalance === 'function') loadPilasBalance();
      document.getElementById('li-password').value = '';
      // Limpar mensagem informativa
      const infoEl = document.getElementById('la-login-info');
      if (infoEl) { infoEl.textContent = ''; infoEl.classList.add('hidden'); }
      // Se havia ação pendente, executa após fechar o modal
      const pendingChar = window._pendingGameChar;
      if (pendingChar) {
        window._pendingGameChar = null;
        closeModal('m-auth');
        setTimeout(() => {
          if (pendingChar === 'marcador') {
            openMarcador();
          } else if (pendingChar === 'online') {
            openOnlineLobby();
          } else if (pendingChar === 'ai-section') {
            openAISelection();
          } else if (pendingChar === 'tournament') {
            startTournament();
          } else {
            startGame(pendingChar); show('game');
          }
        }, 200);
      } else {
        laShowScreen('la-logged');
      }
    } catch (e) {
      showError('li-error', readableErrorMessage(e));
    } finally {
      btn.disabled = false; btn.textContent = 'Entrar';
    }
  };

  // Subtítulo da tela "Nova senha": o padrão fala do link por e-mail; a troca do PIN antigo não usa e-mail.
  const FORGOT_SUBTITLE = 'Receba um link no e-mail para criar uma nova senha';
  function setForgotSubtitle(text) {
    const sub = document.querySelector('#la-forgot .la-sub');
    if (sub) sub.textContent = text || FORGOT_SUBTITLE;
  }

  window.localShowRecoveryRequest = function() {
    resetToken = null;
    setForgotSubtitle();
    document.getElementById('la-forgot-step1').style.display = '';
    document.getElementById('la-forgot-step2').style.display = 'none';
    const notice = document.getElementById('fp-notice');
    if (notice) { notice.textContent = ''; notice.classList.add('hidden'); }
    const loginEmail = document.getElementById('li-email')?.value.trim();
    const fpEmail = document.getElementById('fp-email');
    if (fpEmail && !fpEmail.value && loginEmail) fpEmail.value = loginEmail;
    laShowScreen('la-forgot');
  };

  // ─── Pedir link de nova senha ───
  window.localRequestPasswordReset = async function() {
    const email = document.getElementById('fp-email')?.value.trim();
    if (!email) return showError('fp-error', 'Informe o e-mail da sua conta.', 'fp-email');
    if (!EMAIL_FORMAT.test(email)) return showError('fp-error', 'Confira o e-mail: ele precisa ter o formato nome@provedor.com.', 'fp-email');
    clearError('fp-error');

    const btn = document.getElementById('fp-request');
    if (btn) { btn.disabled = true; btn.textContent = 'Enviando…'; }
    try {
      const { message } = await trpcMutation('localAuth.requestPasswordReset', { email });
      const notice = document.getElementById('fp-notice');
      notice.textContent = message;
      notice.classList.remove('hidden');
    } catch (e) {
      showError('fp-error', readableErrorMessage(e));
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = 'Enviar link por e-mail'; }
    }
  };

  // ─── Criar a nova senha pelo link ───
  window.localResetPassword = async function() {
    if (!resetToken) return showError('fp-error2', 'Abra o link que chegou no seu e-mail para criar a nova senha.');
    const newPassword = readNewPassword('fp-password', 'fp-error2');
    if (newPassword === null) return;

    const button = document.getElementById('fp-submit');
    button.disabled = true; button.textContent = 'Salvando…';
    try {
      const data = await trpcMutation('localAuth.resetPassword', { resetToken, newPassword });
      resetToken = null;
      resetSocketSession();
      saveLocalUser(data.user);
      laShowScreen('la-logged');
      updateLoggedScreen();
      toast('Senha nova salva. Os outros aparelhos precisarão entrar de novo.', 'win');
      document.getElementById('fp-password').value = '';
      document.getElementById('fp-password-confirm').value = '';
      setForgotSubtitle();
      document.getElementById('la-forgot-step1').style.display = '';
      document.getElementById('la-forgot-step2').style.display = 'none';
    } catch (e) {
      showError('fp-error2', readableErrorMessage(e));
    } finally {
      button.disabled = false; button.textContent = 'Salvar nova senha';
    }
  };

  // ─── Confirmação de e-mail ───
  // Aviso que fica na tela da conta até o e-mail ser confirmado.
  let verificationNotice = '';
  function showVerificationNotice(delivery, email) {
    if (delivery === 'sent') {
      verificationNotice = `Enviamos um link para ${email}. Abra-o para confirmar a conta (vale por 24 horas). Confira também o spam.`;
    } else if (delivery === 'not_configured') {
      verificationNotice = 'Sua conta foi criada, mas o envio de e-mails ainda não está ativo no Truco Meu Galo. Você já pode jogar; a confirmação fica para depois.';
    } else {
      verificationNotice = 'Sua conta foi criada, mas o e-mail de confirmação não saiu agora. Tente reenviar em alguns minutos.';
    }
  }

  window.localResendVerification = async function() {
    const btn = document.getElementById('la-verify-resend');
    if (btn) { btn.disabled = true; btn.textContent = 'Enviando…'; }
    try {
      const data = await trpcMutation('localAuth.resendVerification', {});
      if (data.alreadyVerified) {
        saveLocalUser({ ...localUser, emailVerified: true });
        toast('Seu e-mail já está confirmado.', 'win');
      } else {
        showVerificationNotice(data.verificationEmail, localUser && localUser.email);
        if (data.verificationEmail === 'sent') toast('Link de confirmação reenviado.', 'win');
      }
      updateLoggedScreen();
    } catch (e) {
      verificationNotice = readableErrorMessage(e);
      updateLoggedScreen();
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = 'Reenviar e-mail de confirmação'; }
    }
  };

  let verifyOutcome = null;
  async function verifyEmailFromLink(token) {
    openModal('m-auth');
    laShowScreen('la-verify');
    const set = (id, text) => { const el = document.getElementById(id); if (el) el.textContent = text; };
    const button = document.getElementById('lv-continue');
    if (button) button.disabled = true;
    try {
      const data = await trpcMutation('localAuth.verifyEmail', { token });
      verifyOutcome = 'ok';
      set('lv-ico', '✅');
      set('lv-ttl', 'E-mail confirmado!');
      set('lv-sub', data.welcomeEmail === 'sent'
        ? 'Tudo certo, tchê. Mandamos um e-mail de boas-vindas.'
        : 'Tudo certo, tchê. Sua conta está confirmada.');
      if (localUser && data.sameAccount) saveLocalUser({ ...localUser, emailVerified: true });
    } catch (e) {
      verifyOutcome = 'error';
      set('lv-ico', '⚠️');
      set('lv-ttl', 'Não deu para confirmar');
      set('lv-sub', '');
      showError('lv-error', readableErrorMessage(e));
    } finally {
      if (button) { button.disabled = false; button.focus(); }
    }
  }

  window.localAfterVerify = function() {
    if (localUser) {
      laShowScreen('la-logged');
      updateLoggedScreen();
    } else if (verifyOutcome === 'ok') {
      const info = document.getElementById('la-login-info');
      laShowScreen('la-login');
      if (info) { info.textContent = 'E-mail confirmado. Entre com sua senha.'; info.classList.remove('hidden'); }
    } else {
      laShowScreen('la-login');
    }
  };

  // ─── Logout ───
  window.localLogout = async function() {
    try {
      await trpcMutation('auth.logout', {});
    } catch (e) {
      toast('Não foi possível sair. Tente novamente.', 'warn');
      return;
    }
    resetSocketSession();
    saveLocalUser(null);
    laShowScreen('la-login');
  };

  window.localLogoutAllDevices = async function() {
    if (!confirm('Sair de todos os aparelhos? A conta será fechada em todos os celulares e computadores, inclusive neste, e você precisará entrar de novo com a senha.')) return;
    const btn = document.getElementById('la-logout-all');
    if (btn) { btn.disabled = true; btn.textContent = 'Saindo…'; }
    try {
      await trpcMutation('localAuth.logoutAllDevices', {});
      resetSocketSession();
      saveLocalUser(null);
      laShowScreen('la-login');
      const info = document.getElementById('la-login-info');
      if (info) { info.textContent = 'Pronto: a conta saiu de todos os aparelhos. Entre de novo para continuar.'; info.classList.remove('hidden'); }
    } catch (e) {
      toast(readableErrorMessage(e), 'warn');
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = 'Sair de todos os aparelhos'; }
    }
  };

  // ─── Login com Google via Manus OAuth ───
  // Busca a URL do servidor (que tem acesso às variáveis de ambiente VITE_*)
  // e redireciona o usuário para o portal Manus, que suporta login com Google,
  // GitHub, Microsoft e outros provedores sociais.
  window.loginWithGoogle = async function() {
    const btn = document.getElementById('btn-google-login') || document.getElementById('btn-google-register');
    if (btn) { btn.disabled = true; btn.querySelector('span').textContent = 'Redirecionando...'; }
    try {
      const res = await trpcQuery('auth.loginUrl', { origin: window.location.origin });
      if (res && res.url) {
        window.location.href = res.url;
      } else {
        toast('Não foi possível obter a URL de login. Tente novamente.', 'lose');
        if (btn) { btn.disabled = false; btn.querySelector('span').textContent = btn.id === 'btn-google-login' ? 'Entrar com Google' : 'Cadastrar com Google'; }
      }
    } catch (e) {
      toast('Erro ao conectar com o servidor: ' + (e.message || 'Tente novamente'), 'lose');
      if (btn) { btn.disabled = false; btn.querySelector('span').textContent = btn.id === 'btn-google-login' ? 'Entrar com Google' : 'Cadastrar com Google'; }
    }
  };

  // ─── Update logged screen ───
  function updateLoggedScreen() {
    if (!localUser) return;
    const s = (id, txt) => { const e = document.getElementById(id); if (e) e.textContent = txt; };
    s('la-logged-name', localUser.name || 'Gaudério');
    s('la-logged-info', localUser.email || '');
    s('la-uc-email', localUser.email || '—');
    s('la-uc-phone', localUser.phone || '—');
    const loc = [localUser.city, localUser.state].filter(Boolean).join(' – ');
    s('la-uc-loc', loc || '—');

    // Selo do e-mail e caixa de confirmação. Contas antigas no navegador podem não
    // trazer o campo: só mostra "aguardando" quando o servidor disse que falta.
    const verified = localUser.emailVerified !== false;
    const badge = document.getElementById('la-uc-email-status');
    if (badge) {
      badge.textContent = verified ? 'Confirmado' : 'Não confirmado';
      badge.classList.toggle('ok', verified);
      badge.classList.toggle('hidden', localUser.emailVerified === undefined);
    }
    const box = document.getElementById('la-verify-box');
    if (box) box.classList.toggle('hidden', verified);
    if (!verified) {
      s('la-verify-text', verificationNotice || `Enviamos um link para ${localUser.email || 'o seu e-mail'}. Abra-o para confirmar a conta. Não chegou? Confira o spam ou peça outro.`);
    } else {
      verificationNotice = '';
    }
  }

  // ─── Home CTA ───
  function updateHomeCTA() {
    const ctaReg = document.getElementById('home-auth-cta');
    const ctaLog = document.getElementById('home-auth-logged');
    if (!ctaReg || !ctaLog) return;
    if (localUser) {
      ctaReg.style.display = 'none';
      ctaLog.style.display = 'block';
      const hclN = document.getElementById('hcl-name'); if (hclN) hclN.textContent = localUser.name || 'Gaudério';
      const hclI = document.getElementById('hcl-info'); if (hclI) hclI.textContent = localUser.email || 'Clique para ver perfil';
      const pbName = document.getElementById('pb-name'); if (pbName) pbName.textContent = localUser.name || 'Peão';
    } else {
      ctaReg.style.display = 'block';
      ctaLog.style.display = 'none';
    }
    setTimeout(refreshHomeActiveRooms, 0);
    if (document.getElementById('legal-scr')?.classList.contains('on')) loadWhatsappPermission();
  }

  // ─── History ───
  window.openHistoryModal = function() {
    closeModal('m-auth');
    setTimeout(() => {
      openModal('m-history');
      loadHistory('day');
    }, 200);
  };

  window.loadHistory = async function(period) {
    // Update active tab
    document.querySelectorAll('.hpt').forEach(b => b.classList.toggle('active', b.dataset.period === period));

    const listEl = document.getElementById('hist-list');
    listEl.innerHTML = '<div class="hist-empty">Carregando...</div>';

    try {
      const data = await trpcQuery('localAuth.history', { period });
      // Stats
      document.getElementById('hs-wins').textContent = data.stats.wins;
      document.getElementById('hs-losses').textContent = data.stats.losses;
      document.getElementById('hs-rate').textContent = data.stats.winRate + '%';

      // List
      if (!data.matches || data.matches.length === 0) {
        listEl.innerHTML = '<div class="hist-empty">Nenhuma partida neste período</div>';
        return;
      }

      listEl.innerHTML = data.matches.map(m => {
        const isWin = m.result === 'win';
        const dt = new Date(m.playedAt);
        const dateStr = dt.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' });
        const timeStr = dt.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
        return `<div class="hist-item ${isWin ? 'win' : 'lose'}">
          <span class="hi-ico">${charAvatarHTML(m.characterAvatar || '🤠')}</span>
          <div class="hi-info">
            <div class="hi-char">${m.characterName || 'Adversário'}</div>
            <div class="hi-score">${m.score}</div>
          </div>
          <div style="text-align:right">
            <div class="hi-result ${isWin ? 'win' : 'lose'}">${isWin ? 'VITÓRIA' : 'DERROTA'}</div>
            <div class="hi-date">${dateStr} ${timeStr}</div>
          </div>
        </div>`;
      }).join('');
    } catch (e) {
      listEl.innerHTML = `<div class="hist-empty">❌ ${e.message}</div>`;
    }
  };

  // ─── Save match (called from endGame) ───
  window.saveMatchToServer = async function(result, scoreText, charName, charAvatar, durationSec, scorePlayer, scoreOpponent) {
    if (!localUser) return;
    // P2-062-R3-02: o resultado de uma partida contra a máquina só vai para a conta que a começou.
    if (TT_G && typeof TT_G._owner === 'string' && String(localUser.id) !== TT_G._owner) return;
    try {
      await trpcMutation('localAuth.saveMatch', {
        result,
        score: scoreText,
        scorePlayer: typeof scorePlayer === 'number' ? scorePlayer : undefined,
        scoreOpponent: typeof scoreOpponent === 'number' ? scoreOpponent : undefined,
        characterName: charName || undefined,
        characterAvatar: charAvatar || undefined,
        durationSeconds: durationSec || undefined,
      });
    } catch (e) {
      console.warn('[History] Failed to save match:', e.message);
    }
  };

  // ─── Check session on load ───
  async function checkSession() {
    // Partida salva (P2-062-R4-01): resposta de antes de uma troca de conta ou de outra confirmação é descartada.
    const req = cpuSaveCheckBegin();
    try {
      const profile = await trpcQuery('localAuth.profile');
      if (!cpuSaveCheckCurrent(req)) return;
      if (profile && profile.id) {
        saveLocalUser(profile);
        updateLoggedScreen();
        if (typeof loadPilasBalance === 'function') loadPilasBalance();

        // Detecta retorno do OAuth com vinculação de conta
        const urlParams = new URLSearchParams(window.location.search);
        if (urlParams.get('linked') === 'google') {
          // Remove o parâmetro da URL sem recarregar a página
          const cleanUrl = window.location.pathname + (window.location.hash || '');
          window.history.replaceState({}, '', cleanUrl);
          // Mostra toast de sucesso após um pequeno delay
          setTimeout(() => {
            toast('🎉 Conta Google vinculada com sucesso! Seu histórico foi preservado.', 'success', 5000);
          }, 800);
        }
      }
    } catch (e) {
      if (!cpuSaveCheckCurrent(req)) return;
      // Not logged in — show register CTA
      saveLocalUser(null);
    }
  }

  function initLocalAuth() {
    populateStates();
    updateHomeCTA();
    if (localUser) updateLoggedScreen();
    if (new URLSearchParams(location.search).has('termos')) openLegalScreen();

    const url = new URL(window.location.href);
    if (url.searchParams.has('resetToken')) {
      resetToken = url.searchParams.get('resetToken');
      url.searchParams.delete('resetToken');
      history.replaceState({}, '', url);
      openModal('m-auth');
      laShowScreen('la-forgot');
      document.getElementById('la-forgot-step1').style.display = 'none';
      document.getElementById('la-forgot-step2').style.display = '';
      document.getElementById('fp-instructions').textContent = 'Crie uma nova senha para a sua conta. Ao salvar, os outros aparelhos saem da conta.';
    }
    // Link de confirmação de e-mail: confirma depois de conferir a sessão, para
    // atualizar o selo da conta aberta neste navegador.
    const verifyToken = url.searchParams.get('verifyEmail');
    if (verifyToken) {
      url.searchParams.delete('verifyEmail');
      history.replaceState({}, '', url);
    }
    // Volta do login externo com um e-mail que já tem conta com senha e não pôde ser ligado.
    if (url.searchParams.get('conta') === 'entre-com-senha') {
      url.searchParams.delete('conta');
      history.replaceState({}, '', url);
      openModal('m-auth');
      laShowScreen('la-login');
      setTimeout(() => toast('Este e-mail já tem conta no Truco Meu Galo. Entre com seu e-mail e senha; para usar o Google, vincule depois em Conta.', 'info', 7000), 300);
    }
    // Pedido de login vindo das partes em React (client/src/const.ts: getLoginUrl): abre a
    // tela de entrar do próprio app, onde o botão do Google pede ao servidor a ida com nonce.
    if (url.searchParams.get('conta') === 'entrar') {
      url.searchParams.delete('conta');
      history.replaceState({}, '', url);
      openModal('m-auth');
      laShowScreen('la-login');
    }
    // Volta de um pedido de vínculo que não pôde ser concluído (outro e-mail no Google,
    // sessão encerrada ou conta alterada no meio do caminho).
    if (url.searchParams.get('conta') === 'vinculo-recusado') {
      url.searchParams.delete('conta');
      history.replaceState({}, '', url);
      setTimeout(() => toast('Não foi possível vincular o Google. Use uma conta Google com o mesmo e-mail e tente de novo pela tela Conta.', 'error', 7000), 300);
    }
    // Volta do login externo sem a ida feita neste navegador (vencida, repetida ou de outro aparelho).
    if (url.searchParams.get('conta') === 'login-expirado') {
      url.searchParams.delete('conta');
      history.replaceState({}, '', url);
      setTimeout(() => toast('O login pelo Google expirou ou já foi usado. Tente entrar de novo.', 'error', 7000), 300);
    }
    // Volta do login externo com um e-mail que já é de outra conta do Truco Meu Galo: nada
    // foi criado nem alterado.
    if (url.searchParams.get('conta') === 'email-em-uso') {
      url.searchParams.delete('conta');
      history.replaceState({}, '', url);
      setTimeout(() => toast('Este e-mail já é de outra conta do Truco Meu Galo. Entre com ela ou fale com o suporte.', 'error', 8000), 300);
    }
    checkSession().finally(() => {
      if (verifyToken) verifyEmailFromLink(verifyToken);
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initLocalAuth, { once: true });
  } else {
    queueMicrotask(initLocalAuth);
  }

  // Expor globalmente para outros scripts
  window.trpcMutation = trpcMutation;
  window.trpcQuery = trpcQuery;
  window.loadRulesTestReport = loadRulesTestReport;
  window.exportRulesFailureCSV = exportRulesFailureCSV;
  window.handleRulesTestFailureAlert = handleRulesTestFailureAlert;
  window.startRulesFailureMonitor = startRulesFailureMonitor;
  window.stopRulesFailureMonitor = stopRulesFailureMonitor;
  window.localUser = localUser;
  window.saveLocalUser = function(u, origem) {
    // P3-072-R4-01: mudança efetiva de identidade (revogação remota da sessão, login, saída): a fala e a narração da conta
    // anterior param aqui também. Atualizar os dados da MESMA conta (mesmo id) não corta nada.
    const prevId = localUser && localUser.id != null ? String(localUser.id) : null;
    const nextId = u && u.id != null ? String(u.id) : null;
    if (prevId !== nextId) {
      if (typeof fxVoiceCtxKey !== 'undefined') fxVoiceCtxKey = null;
      if (typeof fxVoiceStop === 'function') fxVoiceStop();
      if (typeof fxFlorDropNarration === 'function') fxFlorDropNarration();
    }
    localUser = u;
    window.localUser = u;
    if (u) localStorage.setItem('truco_local_user', JSON.stringify(u));
    else localStorage.removeItem('truco_local_user');
    // Partida salva (P2-062-R3-02): a conta vinda de outra aba (armazenamento) não é conta confirmada pelo servidor.
    try {
      const id = u && u.id != null ? String(u.id) : null;
      if (origem === 'outra-aba') cpuSaveSessionLocal(id); else cpuSaveSessionChecked(id);
    } catch (e) { console.error('[Partida salva]', e); }
    updateHomeCTA();
    if (u) updateLoggedScreen();
    if (u && typeof onTourneyAccountChanged === 'function') onTourneyAccountChanged();
    if (typeof onAdminPanelAccountChanged === 'function') onAdminPanelAccountChanged();
    if (typeof onHistoryAccountChanged === 'function') onHistoryAccountChanged();
    if (typeof onBracketAccountChanged === 'function') onBracketAccountChanged();
    // P2-89-R3-01 e P2-89-R4-01: nesta aba ou vinda de outra, a troca de conta fecha o editor e invalida o perfil anterior.
    if (prevId !== nextId && typeof onProfileAccountChanged === 'function') onProfileAccountChanged();
    if (prevId !== nextId && typeof onBirthdayAccountChanged === 'function') onBirthdayAccountChanged();
  };

})();

// ─── BLOCK 5 ───
// ╔═══════════════════════════════════════════════════════════════════╗
//  MULTIPLAYER ONLINE — Socket.io (Server-Authoritative)
// ╚═══════════════════════════════════════════════════════════════════╝

// ── Estado global do online (Socket.io) ──
// (variáveis já declaradas globalmente no primeiro script para evitar ReferenceError)
// sio, sioConnected, sioRoom, sioRole, sioOpponentName, sioMyName, sioInQueue, sioGameState, sioGameActive
// Reconnection state
var sioReconnectAttempts = 0;
var sioReconnectTimer = null;
var sioOpponentGracePeriod = null; // countdown timer for opponent walkover
var sioStateSyncTimer = null;
if (!sioRoom) sioRoom = sessionStorage.getItem('truco_active_room') || null;
// P3-23-28: a mesa restaurada da sessão é a primeira navegação; sair dela depois conta como mudança.
trackOnlineNavigation();
const SIO_MAX_RECONNECT_ATTEMPTS = 8;

// ── Connection status banner ──
function showConnectionBanner(state, msg) {
  let banner = document.getElementById('sio-conn-banner');
  if (!banner) {
    banner = document.createElement('div');
    banner.id = 'sio-conn-banner';
    banner.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:9999;padding:.5rem 1rem;text-align:center;font-size:.85rem;font-weight:600;transition:all .3s';
    document.body.appendChild(banner);
  }
  if (state === 'hidden') { banner.style.display = 'none'; return; }
  const styles = {
    connected:     { bg: '#22c55e', color: '#fff' },
    reconnecting:  { bg: '#f59e0b', color: '#fff' },
    disconnected:  { bg: '#ef4444', color: '#fff' },
    opponent_away: { bg: '#8b5cf6', color: '#fff' },
  };
  const s = styles[state] || styles.disconnected;
  banner.style.background = s.bg;
  banner.style.color = s.color;
  banner.style.display = 'block';
  banner.textContent = msg;
}

// ── Attempt reconnection with exponential backoff ──
function attemptReconnect() {
  if (sioReconnectAttempts >= SIO_MAX_RECONNECT_ATTEMPTS) {
    showConnectionBanner('disconnected', '❌ Não foi possível reconectar. Recarregue a página.');
    return;
  }
  const delay = Math.min(1000 * Math.pow(2, sioReconnectAttempts), 30000);
  sioReconnectAttempts++;
  showConnectionBanner('reconnecting', `🔄 Reconectando... tentativa ${sioReconnectAttempts} (aguarde ${Math.round(delay/1000)}s)`);
  sioReconnectTimer = setTimeout(() => {
    if (sio) sio.connect();
  }, delay);
}

// ── Try to rejoin active game after reconnecting ──
function tryRejoinGame() {
  const user = window.localUser || (typeof AUTH !== 'undefined' ? AUTH.user : null);
  if (!user || !sio || !sioConnected || !sioAuthenticated) return;
  const request = beginOnlineTableRequest('reconnect');
  sio.emit('reconnect_game', { requestId: request.id }, (res) => {
    endOnlineTableRequest(request);
    // P2-23-31: resposta de uma navegação que já acabou (saída, outra mesa, partida nova): nada muda.
    if (!onlineRequestStillValid(request, res && res.success ? res.roomCode : null)) return;
    if (res && res.success) {
      sioRoom = res.roomCode;
      noteOnlineTableEntered();
      sioRole = res.role;
      sioGameActive = true;
      showConnectionBanner('connected', '✅ Reconectado! Retomando partida...');
      setTimeout(() => showConnectionBanner('hidden'), 3000);
      show('online-game');
      scheduleOnlineStateSync();
    } else {
      recoverWaitingRoom();
      if (!sioRoom) return;
      // A sala pode estar aguardando início em outra instância. Continue
      // consultando o snapshot até que a partida ativa exista no banco.
      scheduleOnlineStateSync();
    }
  });
}

const ONLINE_STATE_SYNC_WAITING_MS = 700;
const ONLINE_STATE_SYNC_PLAYING_MS = 1200;

function syncOnlineStateNow() {
  if (!sio || !sioConnected || !sioAuthenticated || (!sioGameActive && !sioRoom)) return;
  // A mesa que este cliente ocupa: se ela acabou noutra instância, o fim gravado chega por aqui.
  // A resposta só troca a mesa se o pedido deixou o servidor escolhê-la (sem mesa nomeada).
  const request = beginOnlineTableRequest('sync', sioRoom || null);
  sio.emit('sync_game_state', { roomCode: sioRoom || undefined, requestId: request.id }, () => endOnlineTableRequest(request));
}

// A sondagem periódica não empilha pedidos (candidato 10 da revisão da rodada 3): cada sincronização
// pendente ocupa uma vaga da fila da mesa, a mesma das jogadas; com a sala lenta, 5 sondagens por
// segundo (6 jogadores) encheriam as 32 vagas e a jogada de quem joga voltaria com "mesa ocupada".
// A próxima sondagem espera a resposta da anterior desta conexão (os pedidos abertos somem quando a
// conexão cai); sem resposta em 8 s (resposta perdida), pede de novo. Os pedidos que seguem uma
// jogada ou um aviso do servidor não passam por aqui.
const ONLINE_STATE_SYNC_STALE_MS = 8000;
function onlineStateSyncPending() {
  const now = Date.now();
  for (const token of onlineTableRequests) {
    if (token.kind === 'sync' && now - token.at < ONLINE_STATE_SYNC_STALE_MS) return true;
  }
  return false;
}

// O papel do jogador em cada mesa 1×1 em que sentou (o servidor informa no estado). O
// resultado de uma mesa é lido com o papel dela, mesmo que o jogador já esteja noutra.
const onlineTableRoles = new Map();
function rememberOnlineTableRole(state) {
  if (!state || state.isTeamGame || !state.roomCode || (state.myRole !== 'p1' && state.myRole !== 'p2')) return;
  onlineTableRoles.delete(state.roomCode);
  onlineTableRoles.set(state.roomCode, state.myRole);
  while (onlineTableRoles.size > 20) onlineTableRoles.delete(onlineTableRoles.keys().next().value);
}

function scheduleOnlineStateSync() {
  if (sioStateSyncTimer) return;
  const sync = () => {
    sioStateSyncTimer = null;
    if (!sio || !sioConnected || !sioAuthenticated || (!sioGameActive && !sioRoom)) return;
    if (!onlineStateSyncPending()) syncOnlineStateNow();
    if (sioRoom && (document.getElementById('online-game').classList.contains('on') || document.getElementById('online-lobby').classList.contains('on'))) loadOnlineChat();
    sioStateSyncTimer = setTimeout(sync, sioGameActive ? ONLINE_STATE_SYNC_PLAYING_MS : ONLINE_STATE_SYNC_WAITING_MS);
  };
  sioStateSyncTimer = setTimeout(sync, sioGameActive ? ONLINE_STATE_SYNC_PLAYING_MS : ONLINE_STATE_SYNC_WAITING_MS);
}

function stopOnlineStateSync() {
  if (sioStateSyncTimer) clearTimeout(sioStateSyncTimer);
  sioStateSyncTimer = null;
}

function recoverWaitingRoom() {
  if (!sio || !sioConnected || !sioAuthenticated || sioGameActive) return;
  // P2-23-31: a sala recuperada só entra se a navegação ainda é a do pedido.
  const navigationGen = onlineNavigationGen;
  sio.emit('recover_waiting_room', {}, (res) => {
    if (!res?.found || navigationGen !== onlineNavigationGen) return;
    sioRoom = res.code;
    noteOnlineTableEntered();
    sioRole = 'p1';
    sessionStorage.setItem('truco_active_room', res.code);
    scheduleOnlineStateSync();
  });
}

// A faixa "aguardando reconexão" do adversário, com a contagem do que falta do prazo (o aviso ao
// vivo e o estado recebido ao voltar à mesa usam a mesma função).
function showOpponentAwayBanner(name, graceMs) {
  if (sioOpponentGracePeriod) clearInterval(sioOpponentGracePeriod);
  let remaining = Math.round(graceMs / 1000);
  showConnectionBanner('opponent_away', `⏳ ${name} desconectou. Aguardando reconexão... ${remaining}s`);
  sioOpponentGracePeriod = setInterval(() => {
    remaining--;
    if (remaining <= 0) {
      clearInterval(sioOpponentGracePeriod);
      sioOpponentGracePeriod = null;
    } else {
      showConnectionBanner('opponent_away', `⏳ ${name} desconectou. Aguardando reconexão... ${remaining}s`);
    }
  }, 1000);
}

function restorePendingOnlineNegotiation(state) {
  if (!state || (state.turn !== state.myRole && !onlineCanAnswer('flor', state))) return;
  const callerName = (role) => state.names?.[role] || (role === state.myRole ? state.myName : state.opponentName);
  if (state.phase === 'truco_neg' && !document.getElementById('m-online-truco')) {
    showOnlineTrucoModal({ level: state.trucoLevel, callerName: callerName(state.trucoCaller) });
  }
  if (state.phase === 'envido_neg') {
    const envido = {
      action: (state.envidoChain || []).slice(-1)[0] || 'envido',
      bet: state.envidoBet,
      callerName: callerName(state.envidoCaller),
    };
    // 1×1: um painel que ficou aberto de antes da queda pode ser de outra negociação ou ter
    // outros pontos. Se o que ele mostra não bate com o estado que chegou, dá lugar ao atual;
    // se bate, fica como está.
    const open = document.getElementById('m-online-envido');
    if (open && !state.isTeamGame && open.dataset.sig !== onlineEnvidoSignature(envido, state)) open.remove();
    if (!document.getElementById('m-online-envido')) showOnlineEnvidoModal(envido, state);
  }
  if (onlineCanAnswer('flor', state)) {
    // Com o estado que acabou de chegar, como no Envido: o painel aberto de antes fica só se mostrar o
    // mesmo canto e os mesmos aumentos; se não, dá lugar ao atual.
    const flor = {
      action: (state.florChain || []).slice(-1)[0] || 'flor',
      bet: state.florBet,
      callerName: callerName(state.florCaller),
    };
    const open = document.getElementById('m-online-flor');
    if (open && !onlineFlorPanelCurrent(open, flor, state)) open.remove();
    if (!document.getElementById('m-online-flor')) showOnlineFlorModal(flor, state);
  }
}

// Quem responde a uma negociação pendente: quem tem a vez. A Flor das duplas e trios é pedida a toda a
// equipe adversária (a vez pública fica com o primeiro adversário, para não mostrar quem tem flor).
function onlineCanAnswer(kind, state) {
  if (!state || state.phase !== kind + '_neg') return false;
  if (kind === 'flor' && state.isTeamGame && state.florCaller && state.teams && state.team) {
    return state.teams[state.florCaller] !== state.team;
  }
  return state.turn === state.myRole;
}

// ── Socket.io Connection ──
var sioAuthenticated = false;
var _sioAuthCallbacks = Array.isArray(_sioAuthCallbacks) ? _sioAuthCallbacks : []; // callbacks waiting for auth
function _sioDoAuth(onAuthenticated) {
  sioAuthenticated = false;
  const user = window.localUser || (typeof AUTH !== 'undefined' ? AUTH.user : null);
  if (user) {
    sioMyName = user.name || user.email || 'Jogador';
    const authSocket = sio;
    sio.emit('auth', { userId: user.id, userName: sioMyName }, function(res) {
      if (!res || !res.success) return;
      // Resposta de uma conexão já encerrada (troca de conta): não vale para a atual.
      if (sio !== authSocket) return;
      sioAuthenticated = true;
      sioAuthUserId = user.id ?? null;
      console.log('[SIO] Auth confirmed for', sioMyName);
      // Flush pending callbacks
      var cbs = Array.isArray(_sioAuthCallbacks) ? _sioAuthCallbacks.splice(0) : [];
      cbs.forEach(function(fn) { fn(); });
      if (typeof onAuthenticated === 'function') onAuthenticated();
    });
  }
}
// Conta com que a conexão em tempo real atual foi autenticada.
var sioAuthUserId = null;
function currentSocketUserId() {
  const user = window.localUser || (typeof AUTH !== 'undefined' ? AUTH.user : null);
  return user ? (user.id ?? null) : null;
}
function waitForAuth(cb) {
  // Conexão autenticada como outra conta: encerra antes de agir, para nada sair em nome dela.
  if (sio && sioAuthenticated && sioAuthUserId !== currentSocketUserId()) resetSocketSession();
  if (sio && sioConnected && sioAuthenticated) { cb(); return; }
  if (!Array.isArray(_sioAuthCallbacks)) _sioAuthCallbacks = [];
  _sioAuthCallbacks.push(cb);
  if (!sio || !sioConnected) ensureSocket();
}
function resetSocketSession() {
  if (sioReconnectTimer) clearTimeout(sioReconnectTimer);
  sioReconnectTimer = null;
  stopOnlineStateSync();
  sio?.disconnect();
  sio = null;
  dropRetiredSocket();
  sioConnected = false;
  sioAuthenticated = false;
  sioAuthUserId = null;
  _sioAuthCallbacks.length = 0;
  awaitingLeftResult = null;
  leftOnlineResult = null;
  sioGameActive = false;
  sioGameState = null;
  sioRoom = null;
  sioRole = null;
  onlineHandClear();
  trackOnlineNavigation();
  onlineTableRequests.clear();
  expectedOnlineTables.clear();
  sessionStorage.removeItem('truco_active_room');
  forgetOnlineEnvidoReveal();
  // P2-072-R3-01: login, logout e troca de conta (nesta aba ou em outra) acabam aqui: a fala e a narração da conta
  // anterior (também a que esperava o verso da Flor) param na hora, sem esperar um novo estado de mesa.
  fxVoiceCtxKey = null;
  fxVoiceStop();
  fxFlorDropNarration();
  if (typeof forgetTournamentsOfAccount === 'function') forgetTournamentsOfAccount();
}

function ensureSocket() {
  if (sio) {
    if (!sio.connected && !sio.active) sio.connect();
    return sio;
  }
  // Usar _sioFn capturado antes do spaceEditor sobrescrever window.io
  var _ioFn = window._sioFn || (typeof io === 'function' && typeof io.Manager !== 'undefined' ? io : null);
  if (!_ioFn) {
    // socket.io-client not yet loaded (should not happen with inline script tag)
    console.warn('[SIO] socket.io-client nao carregado. Tentando novamente em 500ms...');
    setTimeout(ensureSocket, 500);
    return null;
  }
  console.log('[SIO] Current page URL:', window.location.href);
  console.log('[SIO] Connecting to:', window.location.origin + '/api/socketio');
  sio = _ioFn(window.location.origin, { path: '/api/socketio', transports: ['websocket', 'polling'] });
  // Cada conexão tem os próprios ouvintes; um evento de uma conexão aposentada não age na atual.
  const thisSock = sio;
  sio.on('connect', () => {
    sioConnected = true;
    sioReconnectAttempts = 0;
    if (sioReconnectTimer) { clearTimeout(sioReconnectTimer); sioReconnectTimer = null; }
    console.log('[SIO] Connected:', sio.id);
    showConnectionBanner('hidden');
    // Aba 1×1 Online aberta antes de a conexão ficar pronta: a lista aparece agora (também para quem não tem conta).
    if (_currentTourneyTab === 'online') loadOnlineTournaments();
    // Authenticate before requesting a reconnection, so identity is verified server-side.
    _sioDoAuth(function() {
      // Só depois da entrada na conta o servidor sabe dizer em quais campeonatos já estou inscrito.
      if (_currentTourneyTab === 'online') loadOnlineTournaments();
      onlinePlayLockReconnected();
      tryRejoinGame();
      // P2-063-04: quem só assistia volta a receber a mesa (ou é avisado de que ela acabou).
      resumeSpectatingAfterReconnect();
      // Atualiza o painel inicial pela consulta persistida após toda reconexão.
      refreshHomeActiveRooms();
    });
  });
  sio.on('connect_error', (error) => {
    console.error('[SIO] Connection error:', error.message || error);
    console.error('[SIO] Error details:', { type: error.type, data: error.data });
  });
  
  sio.on('disconnect', (reason) => {
    sioConnected = false;
    sioAuthenticated = false;
    onlinePlayLockLost();
    // Os pedidos sem resposta morrem com a conexão: a resposta não chega mais (P3-23-20).
    onlineTableRequests.clear();
    markOnlineTrickGap();
    console.warn('[SIO] Disconnected:', reason);
    if (reason === 'io server disconnect') {
      console.log('[SIO] Server forced disconnect, attempting to reconnect...');
      sio.connect();
    }
    // Only auto-reconnect if we were in an active game and it wasn't intentional
    if (sioGameActive && reason !== 'io client disconnect') {
      attemptReconnect();
    }
  });

  // A lista recebida por Socket.IO pode pertencer somente à instância local.
  // Trate eventos de sala como invalidação e consulte a fonte persistida.
  function refreshRoomsAfterInvalidation() {
    var panel = document.getElementById('active-rooms-panel');
    if (panel && panel.style.display !== 'none') refreshActiveRooms();
    else refreshHomeActiveRooms();
  }
  sio.on('rooms_invalidated', refreshRoomsAfterInvalidation);
  sio.on('rooms_updated', refreshRoomsAfterInvalidation);
  sio.on('online_blocked', (info) => { try { const m = info && info.message ? String(info.message) : 'Voc\u00ea foi bloqueado de jogar online por 48 horas.'; toast(m, 'warn'); window.alert(m); } catch (e) { console.error(e); } });

  sio.on('friend_game_invite', function(invite) {
    toast((invite.senderName || 'Um amigo') + ' enviou um convite privado!', 'info');
    if (document.getElementById('friends-scr') && document.getElementById('friends-scr').classList.contains('on')) loadFriendsData();
  });

  sio.on('friendship_updated', function(event) {
    var message = event.kind === 'request' ? (event.senderName || 'Um jogador') + ' enviou uma solicitação de amizade.' : event.kind === 'accepted' ? (event.senderName || 'Um jogador') + ' aceitou sua amizade!' : (event.senderName || 'Um jogador') + ' recusou a solicitação de amizade.';
    toast(message, event.kind === 'accepted' ? 'win' : 'info');
    if (document.getElementById('friends-scr') && document.getElementById('friends-scr').classList.contains('on')) loadFriendsData();
  });

  sio.on('rules_test_failure', function(event) {
    if (typeof window.handleRulesTestFailureAlert === 'function') window.handleRulesTestFailureAlert(event);
  });

  // ── Game Events ──
  sio.on('game_started', (data) => {
    // P3-23-20: o início só vale para a mesa deste cliente (a ativa ou a que ele pediu). Um início
    // atrasado de outra mesa, ou de uma mesa que este cliente deixou, não abre a tela de jogo.
    if (!isMyOnlineTable(data && data.roomCode)) return;
    if (data && data.roomCode && String(sioRoom || '') !== String(data.roomCode)) {
      sioRoom = data.roomCode;
      noteOnlineTableEntered();
    }
    forgetExpectedOnlineTable(data && data.roomCode);
    sioGameActive = true;
    resetOnlineTrickHistory();
    scheduleOnlineStateSync();
    // Parar countdown da sala
    stopRoomCountdown();
    // Limpar chat do lobby
    const lc = document.getElementById('sio-lobby-chat');
    const lca = document.getElementById('sio-lobby-chat-area');
    if (lc) lc.style.display = 'none';
    if (lca) lca.innerHTML = '';
    // Garantir que todos os jogadores vão para a tela de jogo
    show('online-game');
  });

  sio.on('in_person_players_updated', (data) => {
    if (!data?.code || (_inPersonTableInvite && _inPersonTableInvite.code !== data.code)) return;
    _inPersonTableInvite = { ...(_inPersonTableInvite || {}), ...data, code: data.code };
    renderInPersonParticipants(_inPersonTableInvite);
    const total = Array.isArray(data.participants) ? data.participants.length : 0;
    setInPersonScannerStatus(total < data.maxPlayers ? `${total}/${data.maxPlayers} jogadores na mesa. Aguardando a roda completar.` : 'Mesa completa. Preparando a partida...');
  });

  sio.on('game_state', (data) => {
    // P3-23-08: estado de outra mesa (uma mesa deixada, o jogo anterior do campeonato, um atraso)
    // não troca a mesa ativa nem a tela. Só a resposta do servidor a uma sincronização ou
    // reconexão deste cliente (o servidor já pôs o socket nessa mesa) pode trocar a mesa.
    // P3-23-20: o estado de uma mesa que não é a ativa nem foi pedida só entra como resposta a um
    // pedido deste cliente em que o servidor escolhe a mesa (reconexão, ou sincronização sem mesa
    // nomeada). A resposta atrasada de uma sincronização que nomeava a mesa antiga, ou o estado
    // marcado como sincronizado que ninguém pediu, não troca a mesa. Com sioRoom vazio, só entra
    // uma mesa pedida ou a resposta a um desses pedidos.
    const stateRoom = data && data.roomCode ? String(data.roomCode) : null;
    if (!isMyOnlineTable(stateRoom)) {
      // P3-23-28: a resposta é a de um pedido desta navegação (o servidor devolve o número do pedido).
      if (!(stateRoom && (data.synchronized || data.reconnected) && mayChooseOnlineTable(data.requestId))) return;
    }
    // Estado antigo depois de um mais novo, na mesma mesa (1×1 ou equipes): descarta antes de
    // qualquer efeito colateral (mesa atual, presença). Os dois lados precisam trazer versão
    // numérica; sem versão (servidor antigo) nada é descartado.
    if (sioGameState && data && sioGameState.roomCode === data.roomCode && typeof data.version === 'number' && typeof sioGameState.version === 'number' && data.version < sioGameState.version) return;
    if (data.roomCode) {
      const genBefore = onlineNavigationGen;
      sioRoom = data.roomCode;
      noteOnlineTableEntered();
      forgetExpectedOnlineTable(data.roomCode);
      // P2-23-31: a resposta a um pedido desta navegação; o callback dele ainda vale para esta mesa.
      if (data.reconnected || data.synchronized) noteOnlineRequestAnswered(data.requestId, data.roomCode, genBefore);
    }
    if (data && (data.reconnected || data.synchronized)) {
      sioGameActive = true;
      if (document.getElementById('online-game') && !document.getElementById('online-game').classList.contains('on')) show('online-game');
      scheduleOnlineStateSync();
      restorePendingOnlineNegotiation(data);
    }
    // P3-23-23: o servidor diz no estado se o adversário está dentro do prazo de reconexão (quanto
    // falta): a faixa e a presença voltam sozinhas para quem volta à mesa ou a recebe de novo, e o
    // estado periódico não apaga a presença que o aviso ao vivo mostrou. A faixa já em contagem não reinicia.
    if (data && typeof data.opponentAwayMs === 'number') {
      window._ogOpponentPresence = 'reconnecting';
      if (!sioOpponentGracePeriod) showOpponentAwayBanner(data.opponentName || 'Adversário', data.opponentAwayMs);
    } else {
      window._ogOpponentPresence = 'online';
      // O estado mostra o adversário presente: uma contagem de ausência que ficou para trás (o aviso
      // de que ele voltou não chegou a esta conexão) termina aqui, sem esperar o relógio zerar.
      if (sioOpponentGracePeriod) { clearInterval(sioOpponentGracePeriod); sioOpponentGracePeriod = null; showConnectionBanner('hidden'); }
    }
    rememberOnlineTableRole(data);
    // A Flor cantada em resposta ao Truco devolve a pergunta do Truco a quem respondia.
    // Também o Envido pedido em resposta ao Truco (envido_neg -> truco_neg, Will 16/12): resolvido o Envido (aceito,
    // recusado ou encoberto por uma Flor), a pergunta do Truco volta sem esperar a sincronização periódica.
    const backFromFlor = sioGameState && (sioGameState.phase === 'flor_neg' || sioGameState.phase === 'envido_neg') && data
      && sioGameState.roomCode === data.roomCode && data.phase === 'truco_neg' && data.turn === data.myRole;
    syncOnlineTrickHistory(data);
    sioGameState = data;
    if (backFromFlor && !document.getElementById('m-online-truco')) {
      showOnlineTrucoModal({ level: data.trucoLevel, callerName: data.names?.[data.trucoCaller] || data.opponentName });
    }
    if (data && Array.isArray(data.roundWins) && data.roundWins.length === 0 && window._ogResolvedTrick) {
      clearOnlineResolvedTrick();
    }
    for (const kind of ['truco', 'envido', 'flor']) {
      // Mesma regra de onlineCanAnswer: a Flor das duplas e trios fica aberta para toda a equipe
      // adversária de quem cantou, não só para a vez pública.
      const teamFlor = kind === 'flor' && data.isTeamGame && data.florCaller && data.teams && data.team
        && data.teams[data.florCaller] !== data.team;
      if (data.phase !== kind + '_neg' || (data.turn !== data.myRole && !teamFlor)) closeOnlineModal('m-online-' + kind);
    }
    onlinePlayLockReconcile(data);
    closeStaleEnvidoPicker(data);
    renderOnlineGame(data);
  });

  sio.on('round_result', (data) => {
    if (fromOtherOnlineTable(data)) return;
    rememberOnlineTrick(data, sioGameState);
    // O servidor manda o estado antes do resultado da vaza: nas duplas e trios a vaza
    // nova entra no histórico agora, sem redesenhar a mesa (o tempo da jogada segue).
    if (data.teamGame && sioGameState && sioGameState.isTeamGame) renderOnlineDoneTricks(sioGameState, sioGameState);
    // Flash round result
    const myResult = data.teamGame ? sioGameState?.team : sioRole;
    const msg = data.result === 'draw' ? 'Empate na rodada!' :
      data.result === myResult ? 'Sua equipe venceu a rodada!' : 'A outra equipe venceu a rodada!';
    toast(msg, data.result === myResult ? 'win' : data.result === 'draw' ? 'info' : 'lose');
    if (!data.teamGame) showOnlineResolvedTrick(data);
  });

  sio.on('hand_winner', (data) => {
    if (fromOtherOnlineTable(data)) return;
    const isMe = data.winner === (data.teamGame ? sioGameState?.team : sioRole);
    toast(isMe ? `${data.teamGame ? 'Sua equipe' : 'Você'} fez ${data.points} ponto(s)!` : `${data.winnerName} fez ${data.points} ponto(s)`, isMe ? 'win' : 'lose');
  });

  const onGameOver = (data) => {
    // A conexão usada na mesa deixada é aposentada quando a saída é confirmada sem o resultado
    // (retireSocketForLeftTable). O que chega por ela só pode ser dessa mesa, e só aparece se o
    // jogador não entrou em outra mesa desde a saída: ao entrar, noteOnlineTableEntered encerra
    // a espera, mesmo que a mesa nova já tenha terminado quando o resultado antigo chegar.
    if (thisSock !== sio) {
      const pending = awaitingLeftResult;
      if (!pending || pending.sock !== thisSock) return;
      awaitingLeftResult = null;
      if (awaitingLeftTimer) { clearTimeout(awaitingLeftTimer); awaitingLeftTimer = null; }
      dropRetiredSocket();
      if (sioRoom || sioGameActive || leavingOnlineMatch) return;
      const isMeLeft = data.winner === (data.teamGame ? pending.team : pending.role);
      return showOnlineGameOver(isMeLeft, data, !!data.left && !isMeLeft);
    }
    // Pela conexão atual, o resultado é da mesa atual. Se o servidor informar a sala, ela
    // precisa ser a atual.
    const eventRoom = data && data.roomCode ? String(data.roomCode) : null;
    if (eventRoom && sioRoom && eventRoom !== sioRoom) return;
    if (!sioGameActive && !leavingOnlineMatch) return;
    releaseOnlineTable(!leavingOnlineMatch);
    // O papel nesta mesa (o servidor informa a sala no fim do 1×1); sem ela, o da mesa atual.
    const tableRole = (eventRoom && onlineTableRoles.get(eventRoom)) || sioRole;
    const isMe = data.winner === (data.teamGame ? sioGameState?.team : tableRole);
    // Quem saiu recebe o resultado depois da confirmação da saída (leaveOnlineMatch).
    if (leavingOnlineMatch) { leftOnlineResult = { isMe, data }; return; }
    closeOnlineModal('m-leave-online');
    showOnlineGameOver(isMe, data);
  };
  sio.__ttOnGameOver = onGameOver;
  sio.on('game_over', onGameOver);

  sio.on('truco_called', (data) => {
    if (fromOtherOnlineTable(data)) return;
    typeof fxOpponentCall==='function'&&fxOpponentCall('truco', data && data.callerName);
    showOnlineTrucoModal(data);
  });

  sio.on('truco_accepted', (data) => {
    if (fromOtherOnlineTable(data)) return;
    closeOnlineModal('m-online-truco');
    toast(`Quero! ${TT_TN[data.level]} vale ${TT_TP[data.level]} pontos.`, 'info');
  });

  sio.on('truco_refused', (data) => {
    if (fromOtherOnlineTable(data)) return;
    closeOnlineModal('m-online-truco');
    toast(`${data.winnerName} ganhou a mão (adversário disse Não quero)`, 'info');
    showOnlineFoldReveal(data);
  });

  sio.on('envido_called', (data) => {
    if (fromOtherOnlineTable(data)) return;
    typeof fxOpponentCall==='function'&&fxOpponentCall('envido', data && data.callerName);
    showOnlineEnvidoModal(data);
  });

  sio.on('envido_resolved', (data) => {
    if (fromOtherOnlineTable(data)) return;
    // P3-072-R3-01: resultado que chega depois de a mesa ser liberada (fim, saída, troca de conta) não narra nada;
    // a narração já agendada antes disso segue (não é tocada aqui).
    const tableLive = sioGameActive === true && !!sioRoom;
    closeOnlineModal('m-online-envido');
    if (data.accepted && !data.teamGame) {
      // 1×1: o aviso do resultado, com os pontos de envido dos dois (pedido de 07/12). As cartas
      // seguem a regra da casa: só as de quem ganhou, e só no fim da mão.
      showOnlineEnvidoResult(data, !tableLive);
    } else if (data.accepted) {
      // Duplas e trios: o melhor envido de cada equipe, quando o servidor manda.
      const pair = onlineEnvidoPair(data.envidoPoints, 'A', 'B');
      const both = pair ? `Envido: Equipe A ${pair[0]} × Equipe B ${pair[1]}. ` : 'Envido resolvido! ';
      toast(`${both}${data.winnerName} ganhou ${data.points} pts`, 'info');
      tableLive&&typeof fxTeamEnvidoResult==='function'&&fxTeamEnvidoResult(data);
    } else {
      toast(`Não quero ao Envido. +${data.points} pts`, 'info');
    }
  });

  sio.on('flor_called', (data) => {
    if (fromOtherOnlineTable(data)) return;
    // Flor obrigatória: o envido pedido caiu porque o adversário tinha flor e a cantou.
    if (data.envidoCancelled) toast(`${data.callerName || 'O adversário'} tem flor: o envido caiu`, 'info');
    // O verso só abre a Flor; os aumentos (Contra-Flor, Contra-Flor e o Resto) têm o aviso comum, sem o verso.
    const florRaise = data && data.action === 'contra_flor' ? 'Contra-Flor' : data && data.action === 'contra_flor_resto' ? 'Contra-Flor e o Resto' : '';
    typeof fxOpponentCall==='function'&&(typeof fxFlorOnlineLive!=='function'||fxFlorOnlineLive(data))&&fxOpponentCall('flor', data && data.callerName, florRaise ? { raise: florRaise } : undefined);
    showOnlineFlorModal(data);
  });

  sio.on('flor_resolved', (data) => {
    if (fromOtherOnlineTable(data)) return;
    closeOnlineModal('m-online-flor');
    // Flor contra quem não tem flor vale na hora (no lugar do envido, se foi o caso).
    if (data.direct || data.auto) closeOnlineModal('m-online-envido');
    if (data.direct) {
      toast(`${data.winnerName || 'Flor'}: flor! +${data.points}${data.envidoCancelled ? ' (o envido caiu)' : ''}`, 'info');
      // Sem flor_called nesse caso: os efeitos da Flor do adversário saem daqui (o estado com florCaller chegou antes).
      typeof fxOnlineDirectFlor==='function'&&fxOnlineDirectFlor(data, sioGameState);
    } else toast(data.accepted ? `Quero! Flor resolvida. +${data.points}` : `Não quero à Flor. +${data.points}`, 'info');
  });

  sio.on('player_folded', (data) => {
    if (fromOtherOnlineTable(data)) return;
    if (data.reason === 'timeout') {
      toast(`⏰ ${data.folderName} estourou o tempo! ${data.winnerName} ganhou a mão`, 'warn');
    } else {
      toast(`${data.folderName} correu! ${data.winnerName} ganhou a mão`, 'info');
      const myFoldRole = sioGameState?.myRole || sioRole;
      typeof fxFold==='function'&&fxFold(Boolean(data.folder && data.folder === myFoldRole), data.folderName);
    }
    showOnlineFoldReveal(data);
  });

  // Erros de eventos enviados sem callback (o servidor responde por aqui) e falhas ao
  // preparar a partida. O texto vai por textContent, nunca como HTML.
  sio.on('request_error', (data) => {
    const message = data && typeof data.message === 'string' ? data.message : 'Não foi possível concluir. Tente de novo.';
    toast(message, 'error', 4200);
  });
  // A sessão foi encerrada em outro aparelho ("sair de todos" ou senha nova): a conexão
  // cai e a conta sai deste navegador.
  sio.on('session_revoked', (data) => {
    if (window.__sessionRotationUntil && Date.now() < window.__sessionRotationUntil) return;
    const message = data && typeof data.message === 'string' ? data.message : 'Sua sessão foi encerrada. Entre de novo para continuar.';
    toast(message, 'warn', 6000);
    forgetOnlineEnvidoReveal();
    if (typeof window.saveLocalUser === 'function') window.saveLocalUser(null);
  });
  sio.on('game_error', (data) => {
    if (fromOtherOnlineTable(data)) return;
    const message = data && typeof data.message === 'string' ? data.message : 'Não foi possível preparar a partida.';
    toast(message, 'error', 5000);
  });
  sio.on('room_recovered', (data) => {
    if (fromOtherOnlineTable(data)) return;
    const message = data && typeof data.message === 'string' ? data.message : 'Partida retomada.';
    toast(message, 'success', 3500);
  });

  sio.on('turn_timeout', (data) => {
    if (fromOtherOnlineTable(data)) return;
    // Show warning that a player timed out
    const isMe = data.player === sioRole;
    if (isMe) {
      toast('⏰ Seu tempo esgotou! Você perdeu a mão.', 'lose');
    }
  });

  sio.on('opponent_disconnected_temp', (data) => {
    if (fromOtherOnlineTable(data)) return;
    // Opponent disconnected but has a grace period to reconnect
    window._ogOpponentPresence = 'reconnecting';
    if (sioGameState) renderOnlineGame(sioGameState);
    showOpponentAwayBanner(data.name, data.gracePeriodMs);
  });
  sio.on('opponent_reconnected', (data) => {
    if (fromOtherOnlineTable(data)) return;
    window._ogOpponentPresence = 'online';
    if (sioGameState) renderOnlineGame(sioGameState);
    if (sioOpponentGracePeriod) { clearInterval(sioOpponentGracePeriod); sioOpponentGracePeriod = null; }
    showConnectionBanner('connected', `✅ ${data.name} reconectou!`);
    setTimeout(() => showConnectionBanner('hidden'), 3000);
    toast(`${data.name} voltou à partida!`, 'win');
  });
  sio.on('opponent_disconnected', (data) => {
    if (fromOtherOnlineTable(data)) return;
    window._ogOpponentPresence = 'offline';
    if (sioGameState) renderOnlineGame(sioGameState);
    if (sioOpponentGracePeriod) { clearInterval(sioOpponentGracePeriod); sioOpponentGracePeriod = null; }
    showConnectionBanner('hidden');
    toast(`Adversário desconectou! ${data.winnerName} venceu`, 'win');
  });

   // ── Online Stats ──
  sio.on('online_stats', (data) => {
    const totalOnline = Number(data && data.totalOnline) || 0;
    const onlineLabel = totalOnline + ' jogador' + (totalOnline === 1 ? '' : 'es') + ' online';
    const headerCount = document.getElementById('header-online-count');
    if (headerCount) headerCount.textContent = '● ' + onlineLabel;
    // Badge no card da home
    const badge = document.getElementById('online-badge');
    if (badge) {
      badge.textContent = totalOnline + ' online';
      badge.style.display = totalOnline > 0 ? 'block' : 'none';
    }
    // Contador no lobby
    const lobbyCount = document.getElementById('lobby-online-count');
    if (lobbyCount) {
      lobbyCount.textContent = '● ' + totalOnline + ' online';
      lobbyCount.style.opacity = totalOnline > 0 ? '1' : '0';
    }
    // Contador na aba de fila
    const queueOnline = document.getElementById('sio-queue-online');
    if (queueOnline) {
      const parts = [];
      if (data.totalOnline > 0) parts.push(data.totalOnline + ' jogador' + (data.totalOnline !== 1 ? 'es' : '') + ' conectado' + (data.totalOnline !== 1 ? 's' : ''));
      if (data.inQueue > 0) parts.push(data.inQueue + ' na fila');
      queueOnline.textContent = parts.length ? '● ' + parts.join(' · ') : '';
      queueOnline.style.color = data.inQueue > 0 ? 'var(--tg-green,#4caf50)' : 'var(--txt3)';
    }
  });

  sio.on('guest_joined', (data) => {
    // P3-23-20: o aviso é da sala que este cliente espera (a ativa ou a presencial que criou) e só
    // vale antes de a partida começar; um aviso atrasado de outra sala não mexe na tela de espera.
    if (!isMyOnlineTable(data && data.roomCode) || sioGameActive) return;
    sioOpponentName = data.guestName;
    stopRoomCountdown();
    // Atualizar nova tela de espera
    var owNameOpp = document.getElementById('ow-name-opp');
    if (owNameOpp) { owNameOpp.textContent = data.guestName; owNameOpp.style.color = 'rgba(255,255,255,.85)'; }
    var owAvatarOpp = document.getElementById('ow-avatar-opp');
    if (owAvatarOpp) { owAvatarOpp.textContent = '🤠'; owAvatarOpp.style.animation = ''; owAvatarOpp.style.borderColor = 'rgba(255,100,100,.8)'; }
    var owStatusBadge = document.getElementById('ow-status-badge');
    if (owStatusBadge) { owStatusBadge.textContent = 'Jogador entrou!'; owStatusBadge.style.background = 'rgba(200,150,10,.2)'; owStatusBadge.style.color = '#ffd700'; owStatusBadge.style.borderColor = 'rgba(200,150,10,.4)'; }
    var owMainMsg = document.getElementById('ow-main-msg');
    if (owMainMsg) owMainMsg.textContent = 'Aguardando jogador...';
    var owSubMsg = document.getElementById('ow-sub-msg');
    if (owSubMsg) owSubMsg.textContent = 'Iniciando partida em instantes...';
    var owTimerFill = document.getElementById('ow-timer-fill');
    if (owTimerFill) { owTimerFill.style.background = 'linear-gradient(90deg,#ffd700,#ffec60)'; owTimerFill.style.width = '100%'; }
    // Mostrar chat da sala de espera
    var lobbyChat = document.getElementById('sio-lobby-chat');
    if (lobbyChat) lobbyChat.style.display = 'block';
    // Som de alerta: adversário entrou
    try { SFX.win && SFX.win(); } catch(e) {}
    // Notificação sonora + banner de desafio
    playTrucoChallengeSound();
    showChallengeNotification(data.guestName + ' aceitou o desafio!');
  });
  sio.on('room_timeout', (data) => {
    // P3-23-20: o fechamento por falta de adversário é da sala que este cliente espera. De outra
    // sala, ou de uma mesa já em jogo, não limpa a mesa ativa.
    const timedOut = data && (data.code || data.roomCode) ? String(data.code || data.roomCode) : null;
    if (!timedOut || !isMyOnlineTable(timedOut)) return;
    if (sioGameActive && sioGameState && String(sioGameState.roomCode) === timedOut && sioGameState.phase !== 'game_over') return;
    forgetExpectedOnlineTable(timedOut);
    if (typeof _inPersonTableInvite !== 'undefined' && _inPersonTableInvite && _inPersonTableInvite.code === timedOut) _inPersonTableInvite = null;
    // Outra mesa está ativa: o fechamento da sala pedida avisa, mas não mexe nela.
    if (sioRoom && String(sioRoom) !== timedOut) { toast('⏰ Nenhum adversário entrou em 15 minutos. A sala foi fechada.', 'warn'); return; }
    stopRoomCountdown();
    sioRoom = null;
    trackOnlineNavigation();
    sioRole = null;
    // Resetar nova tela de espera
    var owNameOpp = document.getElementById('ow-name-opp');
    if (owNameOpp) { owNameOpp.textContent = 'Aguardando...'; owNameOpp.style.color = 'rgba(255,255,255,.45)'; }
    var owAvatarOpp = document.getElementById('ow-avatar-opp');
    if (owAvatarOpp) { owAvatarOpp.textContent = '❓'; owAvatarOpp.style.animation = 'pulse 1.8s infinite'; owAvatarOpp.style.borderColor = ''; }
    var owStatusBadge = document.getElementById('ow-status-badge');
    if (owStatusBadge) { owStatusBadge.textContent = 'Sala fechada'; owStatusBadge.style.background = 'rgba(255,80,80,.15)'; owStatusBadge.style.color = '#ff9090'; owStatusBadge.style.borderColor = 'rgba(255,80,80,.3)'; }
    var owMainMsg = document.getElementById('ow-main-msg');
    if (owMainMsg) owMainMsg.textContent = 'Nenhum adversário encontrado';
    var owSubMsg = document.getElementById('ow-sub-msg');
    if (owSubMsg) owSubMsg.textContent = 'Volte ao início e tente novamente';
    var owShareArea = document.getElementById('ow-share-area');
    if (owShareArea) owShareArea.style.display = 'none';
    var lc = document.getElementById('sio-lobby-chat');
    var lca = document.getElementById('sio-lobby-chat-area');
    if (lc) lc.style.display = 'none';
    if (lca) lca.innerHTML = '';
    toast('⏰ Nenhum adversário entrou em 15 minutos. A sala foi fechada.', 'warn');
  });
  sio.on('match_found', (data) => {
    sioRoom = data.code;
    noteOnlineTableEntered();
    sioRole = data.role === 'host' ? 'p1' : 'p2';
    sioOpponentName = data.opponentName;
    sioInQueue = false;
    // Resetar UI da fila
    const queueBtn = document.getElementById('sio-queue-btn');
    if (queueBtn) { queueBtn.textContent = '🔍 Buscar Partida'; queueBtn.style.background = 'var(--tg-green)'; }
    const queueStatus = document.getElementById('sio-queue-status');
    if (queueStatus) queueStatus.style.display = 'none';
    // Notificação sonora + banner de desafio
    playTrucoChallengeSound();
    showChallengeNotification('Partida encontrada! vs ' + data.opponentName);
    toast(`Partida encontrada! vs ${data.opponentName} — aguardando início...`, 'win');
    // Mostrar tela de espera no lobby (não vai direto para o jogo — game_started fará isso)
    // Atualiza painel da sala para mostrar que partida foi encontrada
    const rd = document.getElementById('sio-room-display');
    const jf = document.getElementById('sio-join-form');
    const acGrid = document.querySelector('#ol-tab-challenge .ac-grid');
    if (acGrid) acGrid.style.display = 'none';
    if (jf) jf.style.display = 'none';
    if (rd) {
      rd.style.display = 'block';
      const rcode = document.getElementById('sio-rcode');
      if (rcode) rcode.textContent = data.code;
      const rpRow = document.getElementById('sio-rp-row');
      if (rpRow) rpRow.innerHTML = `<div class="rp rdy">${escapeRoomText(sioMyName)}</div><div class="rp rdy">${escapeRoomText(data.opponentName)}</div>`;
      const rsStatus = document.getElementById('sio-room-status');
      if (rsStatus) rsStatus.innerHTML = `<div class="spinner"></div><span>✅ vs ${escapeRoomText(data.opponentName)} — iniciando partida...</span>`;
    }
    // game_started vai chamar show('online-game') quando o servidor confirmar
  });
  sio.on('queue_update', (data) => {
    const posEl = document.getElementById('sio-queue-pos');
    if (posEl) posEl.textContent = `Posição na fila: ${data.position}`;
  });

  // Servidor pediu para tentar novamente (lock de corrida no matchmaking)
  sio.on('queue_retry', () => {
    if (!sioInQueue) return;
    console.log('[SIO] queue_retry recebido, reentrando na fila...');
    setTimeout(() => {
      if (!sioInQueue) return;
      sio.emit('find_match', { mode: '1v1' }, (res) => {
        if (!res) return;
        if (res.error) {
          toast(res.error, 'warn');
          sioInQueue = false;
          const btn = document.getElementById('sio-queue-btn');
          if (btn) { btn.textContent = '🔍 Buscar Partida'; btn.style.background = 'var(--tg-green)'; }
          const qs = document.getElementById('sio-queue-status');
          if (qs) qs.style.display = 'none';
          return;
        }
        if (res.matched) { sioRoom = res.code; noteOnlineTableEntered(); show('online-game'); }
        // se res.queued, continua aguardando match_found normalmente
      });
    }, 150);
  });

  sio.on('room_chat_notice', (data) => {
    if (data.roomCode === sioRoom) loadOnlineChat();
  });
  sio.on('negotiation_voice', speakOnlineNegotiation);
  sio.on('quick_chat', (data) => {
    const isMine = data.socketId === sio.id;
    if (!isMine) {
      appendOnlineChat(data.name, QUICK_PHRASES[data.phraseId] || '?', false);
      showQuickChatBubble(QUICK_PHRASES[data.phraseId] || '?', false);
    }
  });
  // ── Espectador: a mesa vista de fora (nomes, placar e só as cartas já jogadas) ──
  sio.on('spectator_state', (data) => {
    // P3-23-08: só a mesa que este cliente está assistindo agora (uma assistida antes não volta), e nunca um estado
    // mais velho que o último aplicado.
    if (!acceptSpectatorEvent(data)) { if (typeof noteStraySpectatorEvent === 'function') noteStraySpectatorEvent(data); return; }
    renderSpectatorState(data);
  });
  sio.on('spectator_trick', (data) => {
    if (!acceptSpectatorEvent(data)) { if (typeof noteStraySpectatorEvent === 'function') noteStraySpectatorEvent(data); return; }
    renderSpectatorTrick(data);
  });
  sio.on('spectator_end', (data) => {
    if (!sioSpectating || !data || String(data.roomCode) !== sioSpectating) return;
    renderSpectatorEnd(data);
  });
  // Tournament events
  sio.on('tournament_created', (data) => {
    if (document.getElementById('ol-tab-tournaments')?.style.display !== 'none') {
      loadOnlineTournaments();
    }
  });

  sio.on('tournament_updated', () => {
    if (document.getElementById('ol-tab-tournaments')?.style.display !== 'none') {
      loadOnlineTournaments();
    }
  });

  sio.on('tournament_player_joined', () => {
    // Sinal para reconsultar o servidor; não grava o contador do aviso (pode chegar fora de ordem).
    loadOnlineTournaments();
  });

  // Um aviso do campeonato pode chegar duas vezes: da instância que sorteou e do repasse
  // entre instâncias (server/tournamentRelay.ts). O segundo não repete toque nem download.
  // Cada conexão nova recebe de novo o estado do campeonato (P2-17-15); o que esta aba já
  // mostrou fica guardado nela (sessionStorage), para a recarga não repetir o aviso. Outro
  // aparelho ou outra aba recebe normalmente.
  const TOURNAMENT_NOTICE_KEY = 'tt_tournament_notices';
  const tournamentNoticeSeen = window._tournamentNoticeSeen = window._tournamentNoticeSeen || (() => {
    try { return new Set(JSON.parse(sessionStorage.getItem(TOURNAMENT_NOTICE_KEY) || '[]')); } catch { return new Set(); }
  })();
  const firstTournamentNotice = (kind, id) => {
    const key = `${kind}:${id}`;
    if (tournamentNoticeSeen.has(key)) return false;
    tournamentNoticeSeen.add(key);
    try { sessionStorage.setItem(TOURNAMENT_NOTICE_KEY, JSON.stringify([...tournamentNoticeSeen].slice(-50))); } catch { /* sem armazenamento: só nesta página */ }
    return true;
  };

  sio.on('tournament_started', (data) => {
    if (!firstTournamentNotice('started', data?.tournamentId)) { startTournamentMatchMonitor(); return; }
    toast('🏆 Campeonato iniciado! Prepare-se para sua partida, tchê!', 'win');
    SFX.win && SFX.win();
    loadOnlineTournaments();
    // If bracket screen is open for this tournament, refresh it
    if (_currentBracketTournamentId === data.tournamentId) {
      loadTournamentBracket(data.tournamentId);
    }
    startTournamentMatchMonitor();
  });

  let tournamentMatchMonitor = null;
  // Entrada no confronto, igual em qualquer instância: o aviso (ou a consulta periódica)
  // diz a mesa; o anfitrião recupera a sala e o convidado ocupa a vaga uma vez; quando a
  // mesa já está em jogo, a entrada é pelo estado gravado (reconnect_game), que pode
  // demorar um pouco se a partida começou noutra instância. A consulta periódica segue
  // até o jogador estar sentado nesta mesa; não para no primeiro aviso.
  const tournamentEntry = { room: null, step: null, busy: false, warned: false };
  const seatedInTournamentRoom = (roomCode) => Boolean(roomCode)
    && sioGameState && sioGameState.roomCode === roomCode && sioGameState.phase !== 'game_over';
  function enterTournamentMatch(data) {
    if (!data?.roomCode) return;
    startTournamentMatchMonitor();
    if (seatedInTournamentRoom(data.roomCode)) { stopTournamentMatchMonitor(); return; }
    if (tournamentEntry.room !== data.roomCode) Object.assign(tournamentEntry, { room: data.roomCode, step: null, busy: false, warned: false });
    if (tournamentEntry.busy) return;
    // Ainda sentado na mesa anterior (ela pode ter acabado noutra instância, e o fim ainda
    // não chegou): primeiro pede o estado gravado dela, que entrega o resultado com o papel
    // daquela mesa; só depois senta na mesa nova. Uma vez por mesa anterior.
    if (sioGameActive && sioRoom && sioRoom !== data.roomCode && tournamentEntry.closedRoom !== sioRoom && sio) {
      tournamentEntry.closedRoom = sioRoom;
      tournamentEntry.busy = true;
      // Sem resposta (a conexão caiu no meio), a entrada segue em 4 s: a espera nunca prende o confronto.
      let proceeded = false;
      const proceed = () => {
        if (proceeded) return;
        proceeded = true;
        tournamentEntry.busy = false;
        // Depois do que o fim da mesa anterior agendou (o registro do resultado na tela).
        setTimeout(() => enterTournamentMatch(data), 0);
      };
      const fallback = setTimeout(proceed, 4000);
      const closing = beginOnlineTableRequest('sync', sioRoom);
      sio.emit('sync_game_state', { roomCode: sioRoom, requestId: closing.id }, () => { endOnlineTableRequest(closing); clearTimeout(fallback); proceed(); });
      return;
    }
    // O papel na mesa decide quem vê "Vitória" no fim, como nas outras entradas.
    const takeSeat = () => {
      // O resultado da rodada anterior não pode ficar por cima da mesa nova.
      closeOnlineModal('m-online-gameover');
      sioRoom = data.roomCode;
      noteOnlineTableEntered();
      sessionStorage.setItem('truco_active_room', data.roomCode);
      sioRole = data.role === 'host' ? 'p1' : 'p2';
      sioOpponentName = data.opponentName || sioOpponentName;
    };
    if (data.status === 'playing') {
      // A partida começou noutra instância e o estado ainda não foi gravado: espera a
      // próxima consulta, sem aviso de erro.
      if (data.ready === false) return;
      show('online-game');
      tournamentEntry.busy = true;
      const joining = beginOnlineTableRequest('reconnect');
      sio.emit('reconnect_game', { requestId: joining.id }, (result) => {
        endOnlineTableRequest(joining);
        tournamentEntry.busy = false;
        // P2-23-31: a resposta atrasada não senta o jogador numa mesa que ele já deixou (outra mesa,
        // saída, partida nova), nem numa mesa diferente da do confronto.
        const seatRoom = result?.success ? String(result.roomCode || data.roomCode) : null;
        if (seatRoom && seatRoom !== String(data.roomCode)) return;
        if (!onlineRequestStillValid(joining, seatRoom) || tournamentEntry.room !== data.roomCode) return;
        if (!result?.success) {
          if (!tournamentEntry.warned) toast('Confronto iniciado; sincronizando a mesa...', 'info');
          tournamentEntry.warned = true;
          return;
        }
        takeSeat();
        if (result.role) sioRole = result.role;
      });
      return;
    }
    // Sala ainda esperando: cada lado faz a sua parte uma vez por mesa.
    const step = data.role === 'host' ? 'recover' : 'join';
    if (tournamentEntry.step === step) return;
    const enterMatch = data.role === 'host'
      ? (done) => sio.emit('recover_waiting_room', { code: data.roomCode }, done)
      : (done) => sio.emit('join_room', { code: data.roomCode }, done);
    tournamentEntry.busy = true;
    const entryGen = onlineNavigationGen;
    enterMatch((result) => {
      tournamentEntry.busy = false;
      // P2-23-31: a navegação mudou enquanto a sala do confronto respondia: nada muda; a consulta
      // periódica do campeonato tenta de novo, se o confronto ainda for dele.
      if (entryGen !== onlineNavigationGen || tournamentEntry.room !== data.roomCode) return;
      if (result?.error || result?.found === false) {
        if (!tournamentEntry.warned) toast(result?.error || 'Não foi possível preparar teu confronto do torneio.', 'warn');
        tournamentEntry.warned = true;
        return;
      }
      tournamentEntry.step = step;
      takeSeat();
      toast(`🏆 Confronto pronto contra ${data.opponentName || 'adversário'}!`, 'win');
      show('online-game');
      // Quando os jogadores estiverem em instâncias diferentes, o snapshot
      // persistido entrega a mão assim que a partida for iniciada.
      setTimeout(() => {
        const later = beginOnlineTableRequest('reconnect');
        sio.emit('reconnect_game', { requestId: later.id }, () => endOnlineTableRequest(later));
      }, 1200);
    });
  }

  function stopTournamentMatchMonitor() {
    if (tournamentMatchMonitor) {
      clearInterval(tournamentMatchMonitor);
      tournamentMatchMonitor = null;
    }
  }

  function monitorTournamentMatch() {
    if (!sio || !sioConnected || !sioAuthenticated) return;
    if (seatedInTournamentRoom(tournamentEntry.room)) { stopTournamentMatchMonitor(); return; }
    sio.emit('get_tournament_match', {}, (result) => {
      if (!result?.found || !result.roomCode) return;
      enterTournamentMatch(result);
    });
  }

  function startTournamentMatchMonitor() {
    if (tournamentMatchMonitor) return;
    monitorTournamentMatch();
    tournamentMatchMonitor = setInterval(monitorTournamentMatch, 2500);
  }
  window.startTournamentMatchMonitor = startTournamentMatchMonitor;

  // Cada confronto da chave possui uma mesa privada persistida. O anfitrião
  // recupera a sala e o adversário ocupa a vaga convidada automaticamente.
  sio.on('tournament_match_ready', (data) => {
    enterTournamentMatch(data);
  });

  // A chave mudou: quem está com ela aberta busca a tela completa (o aviso traz só a chave,
  // sem nome do torneio, situação e total de rodadas).
  sio.on('tournament_bracket_updated', (data) => {
    if (_currentBracketTournamentId !== data.tournamentId) return;
    loadTournamentBracket(data.tournamentId);
  });

  sio.on('tournament_match_result', (data) => {
    if (data && data.seriesContinues && data.seriesScore) {
      // Um aviso só; a chave nova já chegou em tournament_bracket_updated logo antes, sem nova consulta.
      toast('🏆 Partida decidida! Série ' + data.seriesScore.p1 + ' a ' + data.seriesScore.p2 + '. A próxima partida já está pronta.', 'info');
      return;
    }
    // Refresh bracket if viewing this tournament
    if (_currentBracketTournamentId === data.tournamentId) {
      loadTournamentBracket(data.tournamentId);
      toast('🏆 Resultado registrado! Chave atualizada.', 'info');
    }
  });

  sio.on('tournament_completed', (data) => {
    if (!firstTournamentNotice('completed', data?.tournamentId)) return;
    toast('🏆 Torneio encerrado! Campeão: ' + (data.championName || 'Desconhecido'), 'win');
    SFX.win && SFX.win();
    loadOnlineTournaments();
    if (_currentBracketTournamentId === data.tournamentId) {
      loadTournamentBracket(data.tournamentId);
    }
    sio.emit('get_tournament_certificate', { tournamentId: data.tournamentId }, (result) => {
      if (result?.certificateUrl) downloadTournamentCertificate(result);
    });
  });

  function downloadTournamentCertificate(data) {
    if (!data?.certificateUrl) return;
    toast('📜 Teu certificado de campeão está pronto!', 'win');
    const link = document.createElement('a');
    link.href = data.certificateUrl;
    link.target = '_blank';
    link.rel = 'noopener';
    link.download = `certificado-${data.tournamentName || 'truco-meu-galo'}.pdf`;
    link.click();
  }

  sio.on('tournament_certificate_ready', (data) => {
    downloadTournamentCertificate(data);
  });

  // Player left tournament (pre-start desistance)
  sio.on('tournament_player_left', () => {
    // O aviso é só um sinal: o número e o estado vêm do servidor (um aviso atrasado não pode
    // reabrir o botão de início nem trazer contador velho).
    loadOnlineTournaments();
  });

  // Tournament cancelled (timeout or manual)
  sio.on('tournament_cancelled', (data) => {
    toast('⚠️ Torneio cancelado: ' + (data.reason || 'Torneio encerrado'), 'warn');
    // Remove from local cache
    _tournamentsData = _tournamentsData.filter(t => t.id !== data.tournamentId);
    renderTournamentsList(_tournamentsData);
    // If viewing this tournament's bracket, go back to lobby
    if (_currentBracketTournamentId === data.tournamentId) {
      _currentBracketTournamentId = null;
      show('online-lobby');
    }
  });

  return sio;
}

// ── Login Required Modal ──
function showLoginRequiredModal() {
  // Marcar ação pendente para redirecionar ao lobby online após login
  window._pendingGameChar = 'online';
  var authModal = document.getElementById('m-auth');
  if (authModal) {
    authModal.classList.remove('hidden');
    if (SFX && SFX.click) SFX.click();
    if (typeof laShowScreen === 'function') laShowScreen('la-login');
    var infoEl = document.getElementById('la-login-info');
    if (infoEl) {
      infoEl.textContent = '\uD83C\uDF10 Fa\u00e7a login ou crie um cadastro para jogar online!';
      infoEl.classList.remove('hidden');
    }
  } else {
    // Fallback: toast
    toast('\uD83C\uDF10 Fa\u00e7a login para jogar online!', 'warn');
  }
}

// ── Lobby Functions ──
function openOnlineLobby() {
    const user = window.localUser || (typeof AUTH !== 'undefined' ? AUTH.user : null);
    if (!user) {
    // Mostrar modal de login claro em vez de toast
    showLoginRequiredModal();
    return;
  }
  ensureSocket();
  initializeRoomFilterControls();
  show('online-lobby');
  setOnlineLobbyMode('browse');
  // Atualizar nome do jogador na tela de espera
  var owNameMe = document.getElementById('ow-name-me');
  if (owNameMe) owNameMe.textContent = sioMyName || (window.localUser && window.localUser.name) || 'Você';
  // Resetar estado da tela de espera
  var owNameOpp = document.getElementById('ow-name-opp');
  if (owNameOpp) { owNameOpp.textContent = 'Aguardando...'; owNameOpp.style.color = 'rgba(255,255,255,.45)'; }
  var owAvatarOpp = document.getElementById('ow-avatar-opp');
  if (owAvatarOpp) { owAvatarOpp.textContent = '❓'; owAvatarOpp.style.animation = 'pulse 1.8s infinite'; owAvatarOpp.style.borderColor = ''; }
  var owStatusBadge = document.getElementById('ow-status-badge');
  if (owStatusBadge) { owStatusBadge.textContent = 'Procurando...'; owStatusBadge.style.background = 'rgba(110,240,110,.15)'; owStatusBadge.style.color = '#8ef08e'; owStatusBadge.style.borderColor = 'rgba(110,240,110,.3)'; }
  var owMainMsg = document.getElementById('ow-main-msg');
  if (owMainMsg) owMainMsg.textContent = 'Aguardando adversário...';
  var owSubMsg = document.getElementById('ow-sub-msg');
  if (owSubMsg) owSubMsg.textContent = 'A sala ficará aberta por até 15 minutos';
  var owShareArea = document.getElementById('ow-share-area');
  if (owShareArea) owShareArea.style.display = 'none';
  var owTimerFill = document.getElementById('ow-timer-fill');
  if (owTimerFill) { owTimerFill.style.width = '100%'; }
  refreshActiveRooms();
}

function leaveOnlineLobby() {
  stopActiveRoomsRefresh();
  // P2-063-R2-03: um pedido de assistir ainda sem resposta não abre a tela do espectador depois da saída.
  if (typeof cancelPendingSpectate === 'function') cancelPendingSpectate();
  if (sioInQueue && sio) {
    sio.emit('cancel_matchmaking');
    sioInQueue = false;
  }
  // Cancelar sala de espera se ainda não iniciou
  if (sioRoom && sioRole === 'p1' && sio && !sioGameActive) {
    sio.emit('cancel_room');
    sioRoom = null;
    trackOnlineNavigation();
    sioRole = null;
    // Resetar UI
    var rd = document.getElementById('sio-room-display');
    if (rd) rd.style.display = 'none';
    stopRoomCountdown();
  }
  show('home');
}

function switchOnlineTab(tab, el) {
  document.querySelectorAll('.ol-tab-content').forEach(c => c.style.display = 'none');
  document.querySelectorAll('.ol-tab').forEach(t => t.classList.remove('active'));
  document.getElementById('ol-tab-' + tab).style.display = 'block';
  el.classList.add('active');
  if (tab === 'tournaments') loadOnlineTournaments();
  if (tab === 'live') loadLiveRooms();
}

function toggleJoinForm() {
  const f = document.getElementById('sio-join-form');
  f.style.display = f.style.display === 'none' ? 'block' : 'none';
}

function copyRoomCode() {
  try {
    if (navigator.clipboard) {
      navigator.clipboard.writeText(sioRoom)
        .then(() => toast('Código copiado! 📋', 'info'))
        .catch(() => prompt('Copie o código da sala:', sioRoom));
    } else {
      prompt('Copie o código da sala:', sioRoom);
    }
  } catch(e) { prompt('Copie:', sioRoom); }
  SFX.click && SFX.click();
}
// Link público de divulgação: todo convite/compartilhamento aponta para o domínio
// oficial, nunca para o endereço de onde o jogador abriu o jogo (ex.: manus.space).
var SHARE_PUBLIC_URL = 'https://www.trucomeugalo.com.br';
function shareRoomGeneric() {
  var code = sioRoom || document.getElementById('sio-rcode').textContent;
  var url = SHARE_PUBLIC_URL;
  var text = '🃏 Me desafia no Truco Meu Galo! Código da sala: ' + code + ' — ' + url;
  if (navigator.share) {
    navigator.share({ title: 'Truco Meu Galo', text: text, url: url })
      .catch(() => {});
  } else {
    // Fallback: copiar para área de transferência
    if (navigator.clipboard) {
      navigator.clipboard.writeText(text).then(() => toast('Link copiado! 🔗', 'info'));
    } else {
      prompt('Copie e compartilhe:', text);
    }
  }
  SFX.click && SFX.click();
}
function sendLobbyChat() {
  sendRoomChat(document.getElementById('sio-lobby-chat-input'));
}
function appendLobbyChat(name, msg, isMine) {
  var area = document.getElementById('sio-lobby-chat-area');
  if (!area) return;
  var div = document.createElement('div');
  div.style.cssText = 'margin-bottom:.25rem;' + (isMine ? 'text-align:right;color:var(--tg-gold,#c8a84b)' : 'color:var(--txt2)');
  div.textContent = isMine ? msg : name + ': ' + msg;
  area.appendChild(div);
  area.scrollTop = area.scrollHeight;
}
function shareRoomWhatsApp() {
  var code = sioRoom || document.getElementById('sio-rcode').textContent;
  var url = SHARE_PUBLIC_URL;
  var msg = '🃏 Me desafia no Truco Meu Galo!\n\n'
    + 'Código da sala: *' + code + '*\n'
    + 'Entre pelo link: ' + url + '\n\n'
    + 'Clique em Jogar Online > Entrar na Sala e use o código acima. Bora trucar! 🤠';
  var waUrl = 'https://wa.me/?text=' + encodeURIComponent(msg);
  window.open(waUrl, '_blank');
  SFX.click && SFX.click();
}
// ── Room Waiting Countdown ───
var _roomCountdownTimer = null;
function stopRoomCountdown() {
  if (_roomCountdownTimer) { clearTimeout(_roomCountdownTimer); _roomCountdownTimer = null; }
  if (window._owTimerInterval) { clearInterval(window._owTimerInterval); window._owTimerInterval = null; }
}
function startRoomCountdown(durationMs) {
  // Parar qualquer countdown anterior
  if (_roomCountdownTimer) { clearTimeout(_roomCountdownTimer); _roomCountdownTimer = null; }
  if (window._owTimerInterval) { clearInterval(window._owTimerInterval); window._owTimerInterval = null; }
  // Inicializar barra de progresso da nova tela
  var owTimerFill = document.getElementById('ow-timer-fill');
  if (owTimerFill) { owTimerFill.style.transition = 'none'; owTimerFill.style.width = '100%'; }
  // Intervalo para atualizar a barra visual
  var _owTimerStart = Date.now();
  var _owTimerInterval = setInterval(function() {
    var elapsed = Date.now() - _owTimerStart;
    var pct = Math.max(0, 100 - (elapsed / durationMs) * 100);
    var fill = document.getElementById('ow-timer-fill');
    if (fill) { fill.style.transition = 'width 1s linear'; fill.style.width = pct + '%'; }
    if (pct <= 0) { clearInterval(_owTimerInterval); window._owTimerInterval = null; }
  }, 1000);
  window._owTimerInterval = _owTimerInterval;
  // Countdown textual
  var endAt = Date.now() + durationMs;
  var el = document.getElementById('sio-room-countdown');
  function tick() {
    var left = Math.max(0, endAt - Date.now());
    var mins = Math.floor(left / 60000);
    var secs = Math.floor((left % 60000) / 1000);
    if (el) el.textContent = 'A sala fecha em ' + mins + ':' + (secs < 10 ? '0' : '') + secs;
    if (left > 0) _roomCountdownTimer = setTimeout(tick, 1000);
    else if (el) el.textContent = 'Tempo esgotado.';
  }
  tick();
}

// ── Room Management ──
var _activeRoomsRefreshTimer = null;

function stopActiveRoomsRefresh() {
  if (_activeRoomsRefreshTimer) { clearInterval(_activeRoomsRefreshTimer); _activeRoomsRefreshTimer = null; }
}

function setOnlineLobbyMode(mode) {
  var panel = document.getElementById('active-rooms-panel');
  var waiting = document.getElementById('online-waiting-area');
  var browsing = mode === 'browse';
  if (panel) panel.style.display = browsing ? 'block' : 'none';
  var livePanel = document.getElementById('live-rooms-panel');
  if (livePanel) livePanel.style.display = browsing ? 'block' : 'none';
  if (waiting) waiting.style.display = browsing ? 'none' : 'flex';
  // Sem um adapter global de Socket.IO, este polling curto alcança salas criadas
  // por outra instância Autoscale usando a consulta persistida `list_rooms`.
  if (browsing && !_activeRoomsRefreshTimer) _activeRoomsRefreshTimer = setInterval(refreshActiveRooms, 5000);
  if (!browsing) stopActiveRoomsRefresh();
}

function escapeRoomText(value) {
  return String(value == null ? '' : value).replace(/[&<>'"]/g, function(char) {
    return ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', "'":'&#39;', '"':'&quot;' })[char];
  });
}

// Ícones gaúchos dos personagens (SVG desenhados à mão em /icones).
// O campo `av` segue sendo o emoji salvo no histórico e mandado ao servidor;
// aqui ele só vira imagem na hora de desenhar. 🌿 era o avatar do antigo Curupira.
// O nome do SVG sai só do catálogo CHARS (pelo id ou pelo emoji salvo) ou do
// emoji antigo do Curupira. Nada que venha de fora escolhe o arquivo.
function charIconName(chOrAv) {
  if (!chOrAv) return '';
  if (typeof chOrAv === 'object') {
    var byId = CHARS.find(function(c) { return c.id === chOrAv.id; });
    if (byId) return byId.ico;
    return typeof chOrAv.av === 'string' ? charIconName(chOrAv.av) : '';
  }
  var value = String(chOrAv);
  var byAv = CHARS.find(function(c) { return c.av === value; });
  if (byAv) return byAv.ico;
  if (value === '🌿') return 'pescador';
  return '';
}
function charAvatarHTML(chOrAv, fallback) {
  var ico = charIconName(chOrAv);
  if (ico) return '<img class="tt-av-ico" src="/icones/' + ico + '.svg" alt="" aria-hidden="true" draggable="false">';
  var raw = chOrAv && typeof chOrAv === 'object' ? chOrAv.av : chOrAv;
  return escapeRoomText(raw || fallback || '');
}

var activeRoomFilters = { mode: 'all', stakeTier: 'all', region: 'all' };
var ROOM_REGION_OPTIONS = Array.from({ length: 30 }, function(_, index) { return String(index + 1); }).concat(['40']);

function roomModeLabel(value) {
  return ({ '1v1': '1 contra 1', desafio: 'Desafio', torneio: 'Torneio' })[value] || '1 contra 1';
}

function roomStakeLabel(value) {
  return ({ amistoso: 'Amistoso', baixo: 'Baixa', medio: 'Média', alto: 'Alta' })[value] || 'Amistoso';
}

function roomRegionLabel(value) {
  return value === 'BR' ? 'Nacional' : 'Região ' + (value || '40');
}

function ensureRoomFilterState() {
  if (!activeRoomFilters || typeof activeRoomFilters !== 'object') activeRoomFilters = { mode: 'all', stakeTier: 'all', region: 'all' };
  if (!Array.isArray(ROOM_REGION_OPTIONS)) ROOM_REGION_OPTIONS = Array.from({ length: 30 }, function(_, index) { return String(index + 1); }).concat(['40']);
}

function initializeRoomFilterControls() {
  ensureRoomFilterState();
  document.querySelectorAll('select[data-room-filter="region"]').forEach(function(select) {
    if (select.options.length > 1) return;
    ROOM_REGION_OPTIONS.forEach(function(region) {
      var option = document.createElement('option');
      option.value = region;
      option.textContent = 'Região ' + region;
      select.appendChild(option);
    });
  });
  var createRegion = document.getElementById('room-create-region');
  if (createRegion && !createRegion.options.length) {
    ROOM_REGION_OPTIONS.forEach(function(region) {
      var option = document.createElement('option');
      option.value = region;
      option.textContent = 'Região ' + region;
      createRegion.appendChild(option);
    });
    createRegion.value = '40';
  }
  document.querySelectorAll('[data-room-filter]').forEach(function(control) {
    var filterName = control.getAttribute('data-room-filter');
    if (filterName && Object.prototype.hasOwnProperty.call(activeRoomFilters, filterName)) control.value = activeRoomFilters[filterName] || 'all';
  });
}

function setRoomFilter(key, value) {
  ensureRoomFilterState();
  if (!Object.prototype.hasOwnProperty.call(activeRoomFilters, key)) return;
  activeRoomFilters[key] = value || 'all';
  initializeRoomFilterControls();
  refreshActiveRooms();
  refreshHomeActiveRooms();
}

function getActiveRoomFilters() {
  ensureRoomFilterState();
  return { mode: activeRoomFilters.mode, stakeTier: activeRoomFilters.stakeTier, region: activeRoomFilters.region };
}

function filterRoomsLocally(rooms) {
  ensureRoomFilterState();
  return (Array.isArray(rooms) ? rooms : []).filter(function(room) {
    return (activeRoomFilters.mode === 'all' || room.mode === activeRoomFilters.mode)
      && (activeRoomFilters.stakeTier === 'all' || room.stakeTier === activeRoomFilters.stakeTier)
      && (activeRoomFilters.region === 'all' || room.region === activeRoomFilters.region);
  });
}

function renderActiveRooms(rooms) {
  var list = document.getElementById('active-rooms-list');
  var count = document.getElementById('active-rooms-count');
  if (!list || !count) return;
  var validRooms = filterRoomsLocally(rooms);
  count.textContent = validRooms.length ? validRooms.length + (validRooms.length === 1 ? ' sala aguardando jogador' : ' salas aguardando jogadores') : 'Nenhuma sala aberta agora';
  if (!validRooms.length) {
    list.innerHTML = '<div style="padding:1rem .55rem;text-align:center;color:rgba(255,255,255,.48);font-size:.72rem">Ainda não há desafio aberto. Crie uma sala e convide alguém para jogar.</div>';
    return;
  }
  list.innerHTML = validRooms.map(function(room) {
    var host = escapeRoomText(room.hostName || 'Jogador');
    var code = String(room.code || '').replace(/[^A-Z0-9]/gi, '').toUpperCase();
    var viewers = Number(room.spectators || 0);
    var seat = 'display:flex;flex-direction:column;align-items:center;gap:.2rem;min-width:0;flex:1';
    return '<button type="button" class="open-table" onclick="joinActiveRoom(\'' + code + '\')" aria-label="Entrar na mesa de ' + host + ', cadeira livre" style="all:unset;box-sizing:border-box;display:block;width:100%;cursor:pointer;padding:.6rem .5rem;border-radius:11px;background:rgba(255,255,255,.045);margin-bottom:.45rem;border:1px solid rgba(255,255,255,.08)">' +
      '<div style="display:flex;align-items:center;gap:.5rem">' +
        '<div style="' + seat + '"><div style="width:34px;height:34px;border-radius:50%;display:grid;place-items:center;background:rgba(200,168,75,.18);border:1px solid rgba(200,168,75,.35);font-size:1rem">🤠</div>' +
          '<div style="color:rgba(255,255,255,.92);font-size:.7rem;font-weight:700;max-width:100%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">' + host + '</div></div>' +
        '<div style="color:rgba(255,215,0,.65);font-weight:900;font-family:Georgia,serif">×</div>' +
        '<div style="' + seat + '"><div style="width:34px;height:34px;border-radius:50%;display:grid;place-items:center;border:1.5px dashed rgba(157,208,255,.6);color:rgba(157,208,255,.85);font-size:1rem">＋</div>' +
          '<div style="color:rgba(157,208,255,.9);font-size:.68rem;font-weight:700">Cadeira livre</div></div>' +
      '</div>' +
      '<div style="color:rgba(255,255,255,.42);font-size:.56rem;margin-top:.4rem;text-align:center">' + escapeRoomText(roomModeLabel(room.mode)) + ' · ' + escapeRoomText(roomStakeLabel(room.stakeTier)) + ' · ' + escapeRoomText(roomRegionLabel(room.region)) + ' · código ' + escapeRoomText(code) + (viewers ? ' · ' + viewers + ' assistindo' : '') + ' · toque para sentar</div>' +
    '</button>';
  }).join('');
}

function refreshActiveRooms() {
  initializeRoomFilterControls();
  if (!sio || !sioConnected || !sioAuthenticated) {
    waitForAuth(function() { refreshActiveRooms(); });
    return;
  }
  sio.emit('list_rooms', getActiveRoomFilters(), function(response) {
    var rooms = response && response.rooms ? response.rooms : [];
    renderActiveRooms(rooms);
    renderHomeActiveRooms(rooms);
  });
  loadLiveRooms();
}

function renderHomeActiveRooms(rooms) {
  var list = document.getElementById('home-active-rooms-list');
  var count = document.getElementById('home-active-rooms-count');
  if (!list || !count) return;
  var user = window.localUser || (typeof AUTH !== 'undefined' ? AUTH.user : null);
  var validRooms = filterRoomsLocally(rooms);
  if (!user) {
    count.textContent = validRooms.length ? validRooms.length + ' desafios disponíveis' : 'Faça login para encontrar adversários';
    list.innerHTML = '<div style="font-size:.64rem;color:rgba(255,255,255,.5);padding:.22rem 0">Entre na sua conta para ver e aceitar desafios em tempo real.</div>';
    return;
  }
  count.textContent = validRooms.length ? validRooms.length + (validRooms.length === 1 ? ' desafio aguardando' : ' desafios aguardando') : 'Nenhum desafio aberto neste momento';
  if (!validRooms.length) {
    list.innerHTML = '<div style="font-size:.64rem;color:rgba(255,255,255,.5);padding:.22rem 0">Seja o primeiro a abrir uma mesa e chame a gauchada.</div>';
    return;
  }
  list.innerHTML = validRooms.slice(0, 2).map(function(room, index) {
    var host = escapeRoomText(room.hostName || 'Jogador');
    var code = String(room.code || '').replace(/[^A-Z0-9]/gi, '').toUpperCase();
    return '<div style="display:flex;align-items:center;gap:.45rem;padding:.38rem .1rem' + (index ? ';border-top:1px solid rgba(255,255,255,.08)' : '') + '">' +
      '<span style="font-size:.76rem">🤠</span><span style="flex:1;min-width:0;color:rgba(255,255,255,.84);font-size:.65rem;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">' + host + ' <span style="font-weight:400;color:rgba(255,255,255,.42)">· ' + escapeRoomText(roomModeLabel(room.mode)) + ' · ' + escapeRoomText(roomStakeLabel(room.stakeTier)) + ' · ' + escapeRoomText(roomRegionLabel(room.region)) + '</span></span>' +
      '<button type="button" onclick="joinHomeActiveRoom(\'' + code + '\')" style="background:#3675ba;border:1px solid rgba(157,208,255,.35);color:#fff;border-radius:6px;padding:.25rem .4rem;font-size:.58rem;font-weight:800;cursor:pointer">Entrar</button></div>';
  }).join('');
}

function refreshHomeActiveRooms() {
  initializeRoomFilterControls();
  var user = window.localUser || (typeof AUTH !== 'undefined' ? AUTH.user : null);
  if (!user) { renderHomeActiveRooms([]); return; }
  ensureSocket();
  if (!sio || !sioConnected || !sioAuthenticated) {
    waitForAuth(function() { refreshHomeActiveRooms(); });
    return;
  }
  sio.emit('list_rooms', getActiveRoomFilters(), function(response) {
    renderHomeActiveRooms(response && response.rooms ? response.rooms : []);
  });
}

function joinHomeActiveRoom(code) {
  var user = window.localUser || (typeof AUTH !== 'undefined' ? AUTH.user : null);
  if (!user) { showLoginRequiredModal(); return; }
  ensureSocket();
  show('online-lobby');
  setOnlineLobbyMode('browse');
  joinActiveRoom(code);
}

function finishRoomJoin(code, res) {
  sioRoom = code;
  noteOnlineTableEntered();
  sessionStorage.setItem('truco_active_room', code);
  sioRole = 'p2';
  scheduleOnlineStateSync();
  sioOpponentName = res.hostName;
  setOnlineLobbyMode('waiting');
  toast('Entrando na sala de ' + res.hostName + '...', 'info');
  var lobbyChat = document.getElementById('sio-lobby-chat');
  if (lobbyChat) lobbyChat.style.display = 'block';
  document.getElementById('sio-room-display').style.display = 'block';
  document.getElementById('sio-rcode').textContent = code;
  document.getElementById('sio-room-status').innerHTML = '<span style="color:var(--green);font-weight:700">✅ Sala encontrada! Aguardando início...</span>';
  var rpRow = document.getElementById('sio-rp-row');
  if (rpRow) rpRow.innerHTML = '<div class="rp rdy">' + escapeRoomText(res.hostName) + '</div><div class="rp rdy">' + escapeRoomText(sioMyName) + '</div>';
  var jf = document.getElementById('sio-join-form');
  if (jf) jf.style.display = 'none';
}

function joinActiveRoom(code) {
  if (!sio || !sioConnected || !sioAuthenticated) {
    toast('Conectando...', 'info');
    waitForAuth(function() { joinActiveRoom(code); });
    return;
  }
  var normalizedCode = String(code).toUpperCase();
  sio.emit('join_room', { code: normalizedCode }, function(res) {
    if (res.error) { toast(res.error, 'warn'); refreshActiveRooms(); return; }
    finishRoomJoin(normalizedCode, res);
  });
}

function socketCreateRoom(privateInviteeId, privateInviteeName) {
  initializeRoomFilterControls();
  if (!sio || !sioConnected || !sioAuthenticated) {
    toast('Conectando...', 'info');
    waitForAuth(function() { socketCreateRoom(privateInviteeId, privateInviteeName); });
    return;
  }
  var createMode = document.getElementById('room-create-mode');
  var createStake = document.getElementById('room-create-stake');
  var createRegion = document.getElementById('room-create-region');
  sio.emit('create_room', {
    mode: createMode ? createMode.value : '1v1',
    stakeTier: createStake ? createStake.value : 'amistoso',
    region: createRegion ? createRegion.value : '40',
    privateInviteeId: privateInviteeId || undefined,
  }, (res) => {
    if (res.error) { toast(res.error, 'warn'); return; }
    setOnlineLobbyMode('waiting');
    sioRoom = res.code;
    noteOnlineTableEntered();
    sessionStorage.setItem('truco_active_room', res.code);
    sioRole = 'p1';
    scheduleOnlineStateSync();
    // Atualizar nova tela de espera
    var rcodeEl = document.getElementById('sio-rcode');
    if (rcodeEl) rcodeEl.textContent = res.code;
    var shareArea = document.getElementById('ow-share-area');
    if (shareArea) shareArea.style.display = 'block';
    var owNameMe = document.getElementById('ow-name-me');
    if (owNameMe) owNameMe.textContent = sioMyName || 'Você';
    var owMainMsg = document.getElementById('ow-main-msg');
    if (owMainMsg) owMainMsg.textContent = 'Aguardando adversário...';
    var owSubMsg = document.getElementById('ow-sub-msg');
    if (owSubMsg) owSubMsg.textContent = 'A sala ficará aberta por até 15 minutos';
    startRoomCountdown(15 * 60 * 1000);
    if (res.isPrivate) toast('Sala privada criada. Convite enviado para ' + (privateInviteeName || 'seu amigo') + '!', 'win');
  });
}

let _inPersonTableInvite = null;
let _inPersonQrScanner = null;
let _inPersonScannerBusy = false;

function getInPersonInvitePayload(code, inviteToken) {
  return JSON.stringify({ type: 'truco-meu-galo-in-person', version: 1, roomCode: code, inviteToken });
}

function parseInPersonInvitePayload(raw) {
  try {
    const parsed = JSON.parse(String(raw || '').trim());
    if (parsed?.type !== 'truco-meu-galo-in-person' || parsed?.version !== 1) return null;
    if (!/^[A-Z2-9]{4}$/i.test(parsed.roomCode || '') || typeof parsed.inviteToken !== 'string' || parsed.inviteToken.length < 20) return null;
    return { roomCode: parsed.roomCode.toUpperCase(), inviteToken: parsed.inviteToken };
  } catch { return null; }
}

function openInPersonTableScreen() {
  show('in-person-scr');
  refreshNotificationBadge();
}

function closeInPersonTableScreen() {
  stopInPersonScanner();
  show('home');
}

function inPersonModeLabel(mode) {
  return mode === '2v2' ? 'Duplas · 2×2' : mode === '3v3' ? 'Trios · 3×3' : 'Mano a mano · 1×1';
}

function renderInPersonParticipants(invite) {
  const container = document.getElementById('in-person-participants');
  if (!container) return;
  const maxPlayers = Number(invite?.maxPlayers || 2);
  const joined = Array.isArray(invite?.participants) ? invite.participants : [];
  const seats = Array.from({ length: maxPlayers }, (_, index) => {
    const seat = index + 1;
    const player = joined.find(item => Number(item.seat) === seat);
    const team = seat % 2 === 1 ? 'A' : 'B';
    return `<div style="display:flex;align-items:center;justify-content:space-between;padding:.35rem .45rem;border-radius:7px;margin-top:.22rem;background:${player ? (team === 'A' ? 'rgba(72,142,224,.18)' : 'rgba(229,150,70,.18)') : 'rgba(255,255,255,.055)'};font-size:.63rem"><span style="color:${team === 'A' ? '#a9d6ff' : '#ffd39b'};font-weight:800">Equipe ${team} · vaga ${seat}</span><span style="color:${player ? '#fff' : 'rgba(255,255,255,.4)'}">${player ? escapeNotificationText(player.userName) : 'Aguardando QR'}</span></div>`;
  });
  container.innerHTML = `<div style="font-size:.61rem;color:rgba(255,255,255,.55);margin-bottom:.28rem">${joined.length}/${maxPlayers} jogadores · ${inPersonModeLabel(invite?.mode || '1v1')}</div>${seats.join('')}`;
}

function renderInPersonHostInvite(invite) {
  const card = document.getElementById('in-person-host-card');
  const createCard = document.getElementById('in-person-create-card');
  const qr = document.getElementById('in-person-qr');
  const code = document.getElementById('in-person-code');
  const expiry = document.getElementById('in-person-expiry');
  const title = document.getElementById('in-person-host-title');
  const copy = document.getElementById('in-person-host-copy');
  if (card) card.style.display = 'block';
  if (createCard) createCard.style.display = 'none';
  if (code) code.textContent = `MESA ${invite.code}`;
  if (expiry) expiry.textContent = `Válido até ${new Date(invite.expiresAt).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}`;
  if (title) title.textContent = `Convide para ${inPersonModeLabel(invite.mode || '1v1')}`;
  if (copy) copy.textContent = `O QR Code é temporário e libera ${invite.maxPlayers - 1} vaga${invite.maxPlayers - 1 === 1 ? '' : 's'} nesta mesa.`;
  renderInPersonParticipants(invite);
  if (!qr) return;
  qr.innerHTML = '';
  if (typeof QRCode === 'undefined') {
    qr.innerHTML = '<div style="width:220px;height:220px;display:grid;place-items:center;color:#283">Preparando QR Code...</div>';
    window.__trucoEnsureQrLibraries?.().then(() => { if (_inPersonTableInvite?.code === invite.code) renderInPersonHostInvite(_inPersonTableInvite); }).catch(() => { qr.innerHTML = '<div style="width:220px;height:220px;display:grid;place-items:center;color:#283">QR indisponível. Use Copiar convite.</div>'; });
    return;
  }
  new QRCode(qr, { text: getInPersonInvitePayload(invite.code, invite.inviteToken), width: 220, height: 220, colorDark: '#18372b', colorLight: '#ffffff', correctLevel: QRCode.CorrectLevel.M });
}

function createInPersonTableClient() {
  if (!sio || !sioConnected || !sioAuthenticated) {
    toast('Conectando à cancha...', 'info');
    waitForAuth(createInPersonTableClient);
    return;
  }
  const modeControl = document.getElementById('in-person-mode');
  const mode = ['1v1', '2v2', '3v3'].includes(modeControl?.value) ? modeControl.value : '1v1';
  sio.emit('create_in_person_table', { mode }, (res) => {
    if (res?.error) { toast(res.error, 'warn'); return; }
    // P3-23-20: a mesa presencial criada é a que este cliente espera; o início dela entra.
    expectOnlineTable(res.code);
    _inPersonTableInvite = { ...res, participants: [{ seat: 1, team: 'A', userName: sioMyName || 'Você' }] };
    renderInPersonHostInvite(_inPersonTableInvite);
    refreshNotificationBadge();
    toast(`${inPersonModeLabel(mode)} criada. Mostre o QR Code!`, 'win');
  });
}

async function copyInPersonInvite() {
  if (!_inPersonTableInvite) return;
  try {
    await navigator.clipboard.writeText(getInPersonInvitePayload(_inPersonTableInvite.code, _inPersonTableInvite.inviteToken));
    toast('Convite copiado. Envie apenas para quem vai jogar contigo.', 'info');
  } catch { toast('Não foi possível copiar o convite neste navegador.', 'warn'); }
}

function setInPersonScannerStatus(message) {
  const status = document.getElementById('in-person-scanner-status');
  if (status) status.textContent = message;
}

async function startInPersonScanner() {
  const reader = document.getElementById('in-person-qr-reader');
  if (!reader) return;
  if (typeof Html5Qrcode === 'undefined') {
    setInPersonScannerStatus('Preparando leitor...');
    try { await window.__trucoEnsureQrLibraries?.(); } catch {}
    if (typeof Html5Qrcode === 'undefined') { setInPersonScannerStatus('Leitor não disponível. Cole o convite copiado pelo anfitrião.'); return; }
  }
  if (_inPersonQrScanner) return;
  reader.style.display = 'block';
  setInPersonScannerStatus('Solicitando acesso à câmera...');
  try {
    _inPersonQrScanner = new Html5Qrcode('in-person-qr-reader');
    await _inPersonQrScanner.start({ facingMode: 'environment' }, { fps: 10, qrbox: { width: 220, height: 220 } }, async (decodedText) => {
      if (_inPersonScannerBusy) return;
      _inPersonScannerBusy = true;
      await stopInPersonScanner();
      joinInPersonInvite(decodedText);
    }, () => {});
    setInPersonScannerStatus('Aponte a câmera para o QR Code da mesa.');
  } catch {
    _inPersonQrScanner = null;
    reader.style.display = 'none';
    setInPersonScannerStatus('Não foi possível abrir a câmera. Verifique a permissão ou cole o convite.');
  }
}

async function stopInPersonScanner() {
  const scanner = _inPersonQrScanner;
  _inPersonQrScanner = null;
  _inPersonScannerBusy = false;
  if (scanner) { try { await scanner.stop(); await scanner.clear(); } catch {} }
  const reader = document.getElementById('in-person-qr-reader');
  if (reader) reader.style.display = 'none';
}

function joinInPersonFromInput() {
  const input = document.getElementById('in-person-invite-input');
  joinInPersonInvite(input?.value || '');
}

function joinInPersonInvite(rawInvite) {
  const invite = parseInPersonInvitePayload(rawInvite);
  if (!invite) { setInPersonScannerStatus('QR Code ou convite inválido. Peça ao anfitrião para gerar uma nova mesa.'); return; }
  if (!sio || !sioConnected || !sioAuthenticated) {
    toast('Conectando à cancha...', 'info');
    waitForAuth(() => joinInPersonInvite(rawInvite));
    return;
  }
  setInPersonScannerStatus('Validando convite e preparando a mesa...');
  sio.emit('join_room', { code: invite.roomCode, inPersonToken: invite.inviteToken }, (res) => {
    if (res?.error) { setInPersonScannerStatus(res.error); toast(res.error, 'warn'); return; }
    if (res?.mode === '2v2' || res?.mode === '3v3') {
      // P3-23-20: a mesa de equipes cujo convite foi aceito é a que este cliente espera.
      expectOnlineTable(invite.roomCode);
      setInPersonScannerStatus(res.waiting ? `Você entrou na Equipe ${res.team}. Aguardando ${res.maxPlayers - (res.participants?.length || 0)} jogador(es).` : 'Mesa completa. Preparando a partida...');
      if (Array.isArray(res.participants)) renderInPersonParticipants({ ...res, participants: res.participants });
      toast(res.waiting ? `Você entrou na Equipe ${res.team}.` : 'Mesa completa. Iniciando a partida!', 'win');
      return;
    }
    finishRoomJoin(invite.roomCode, res);
    show('online-lobby');
    toast('Mesa Presencial encontrada. Iniciando a partida...', 'win');
  });
}

function socketJoinRoom() {
  if (!sio || !sioConnected || !sioAuthenticated) {
    toast('Conectando...', 'info');
    waitForAuth(function() { socketJoinRoom(); });
    return;
  }
  const code = document.getElementById('sio-join-code').value.trim().toUpperCase();
  if (code.length !== 4) { toast('Código deve ter 4 caracteres', 'warn'); return; }
  joinActiveRoom(code);
}

// ── Matchmaking ──
function toggleMatchmaking() {
  if (!sio || !sioConnected || !sioAuthenticated) { toast('Conectando...', 'info'); waitForAuth(function() { toggleMatchmaking(); }); return; }
  if (sioInQueue) {
    sio.emit('cancel_matchmaking');
    sioInQueue = false;
    document.getElementById('sio-queue-btn').textContent = '🔍 Buscar Partida';
    document.getElementById('sio-queue-btn').style.background = 'var(--tg-green)';
    document.getElementById('sio-queue-status').style.display = 'none';
  } else {
    sio.emit('find_match', { mode: '1v1' }, (res) => {
      if (res.error) { toast(res.error, 'warn'); return; }
      if (res.matched) {
        sioRoom = res.code;
        noteOnlineTableEntered();
        show('online-game');
      } else {
        sioInQueue = true;
        document.getElementById('sio-queue-btn').textContent = '✕ Cancelar busca';
        document.getElementById('sio-queue-btn').style.background = 'var(--tg-red)';
        document.getElementById('sio-queue-status').style.display = 'block';
      }
    });
  }
}

// ── Online Tournaments ──
let _tournamentSizeSelected = 4;
let _tournamentsData = [];
let _tournamentFilter = 'all';
// Conta para a qual a lista guardada foi montada (null = consulta feita sem conta). O "joined" só vale para ela.
let _tournamentsAs = null;
// A espera pela lista (ou pela confirmação da inscrição) passou do limite.
let _tournamentsWaitOver = false;
let _tournamentsWaitTimer = null;
let _tournamentsClockTimer = null;

function socketCreateTournament() {
  if (!sio || !sioConnected || !sioAuthenticated) {
    toast('Conectando...', 'info');
    waitForAuth(function() { socketCreateTournament(); });
    return;
  }
  // Reset modal
  const nameEl = document.getElementById('ct-name');
  const prizeEl = document.getElementById('ct-prize');
  if (nameEl) nameEl.value = '';
  if (prizeEl) prizeEl.value = '';
  _tournamentSizeSelected = 4;
  // Reset size buttons
  document.querySelectorAll('.ct-size-btn').forEach(b => {
    const s = parseInt(b.getAttribute('data-size'));
    b.style.background = s === 4 ? 'var(--tg-gold,#c8a84b)' : 'transparent';
    b.style.color = s === 4 ? '#000' : 'var(--txt2)';
    b.style.borderColor = s === 4 ? 'var(--tg-gold,#c8a84b)' : 'var(--bdr)';
  });
  const modal = document.getElementById('m-create-tournament');
  if (modal) modal.classList.remove('hidden');
}

function selectTournamentSize(size, btn) {
  _tournamentSizeSelected = size;
  document.querySelectorAll('.ct-size-btn').forEach(b => {
    const active = b === btn;
    b.style.background = active ? 'var(--tg-gold,#c8a84b)' : 'transparent';
    b.style.color = active ? '#000' : 'var(--txt2)';
    b.style.borderColor = active ? 'var(--tg-gold,#c8a84b)' : 'var(--bdr)';
  });
}

function confirmCreateTournament() {
  const name = (document.getElementById('ct-name')?.value || '').trim();
  if (!name) { toast('Informe o nome do campeonato, tchê!', 'warn'); return; }
  const prize = (document.getElementById('ct-prize')?.value || '').trim() || null;
  const maxPlayers = _tournamentSizeSelected || 4;
  closeModal('m-create-tournament');
  sio.emit('create_tournament', { name, maxPlayers, prize }, (res) => {
    if (res.error) { toast(res.error, 'warn'); return; }
    toast(`Campeonato "${name}" criado! Aguardando jogadores... 🏆`, 'win');
    loadOnlineTournaments();
  });
}

function createOnlineOneVsOneTournament() {
  if (!sio || !sioConnected || !sioAuthenticated) {
    toast('Conectando à cancha...', 'info');
    waitForAuth(createOnlineOneVsOneTournament);
    return;
  }
  const name = (document.getElementById('ot-name')?.value || '').trim();
  const prize = (document.getElementById('ot-prize')?.value || '').trim() || null;
  const scheduledStartAtInput = document.getElementById('ot-start-at')?.value || '';
  const scheduledStartAt = scheduledStartAtInput ? new Date(scheduledStartAtInput).toISOString() : null;
  const maxPlayers = Number(document.getElementById('ot-capacity')?.value || 0);
  if (!name) { toast('Informe o nome do campeonato, tchê!', 'warn'); return; }
  if (!Number.isInteger(maxPlayers) || maxPlayers < 2 || maxPlayers > 64 || maxPlayers % 2 !== 0) {
    toast('No mano a mano, informe um número par de 2 a 64 vagas.', 'warn');
    return;
  }
  const autoStart = !!document.getElementById('ot-auto-start')?.checked;
  if (autoStart && !scheduledStartAt) { toast('Para o sorteio automático, informe o horário previsto.', 'warn'); return; }
  sio.emit('create_tournament', { name, maxPlayers, prize, scheduledStartAt, autoStart }, (res) => {
    if (res.error) { toast(res.error, 'warn'); return; }
    toast(`🏆 ${name} criado! Você é o primeiro inscrito.`, 'win');
    const autoInput = document.getElementById('ot-auto-start');
    if (autoInput) autoInput.checked = false;
    const nameInput = document.getElementById('ot-name');
    const prizeInput = document.getElementById('ot-prize');
    const startAtInput = document.getElementById('ot-start-at');
    if (nameInput) nameInput.value = '';
    if (prizeInput) prizeInput.value = '';
    if (startAtInput) startAtInput.value = '';
    loadOnlineTournaments();
    window.startTournamentMatchMonitor?.();
  });
}

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - base64String.length % 4) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  return Uint8Array.from(rawData, char => char.charCodeAt(0));
}

function setTournamentReminderControl(state, detail) {
  const button = document.getElementById('ot-push-reminder-button');
  const detailEl = document.getElementById('ot-push-reminder-detail');
  if (!button || !detailEl) return;
  detailEl.textContent = detail;
  if (state === 'enabled') {
    button.textContent = 'Desativar';
    button.style.borderColor = 'rgba(255,156,145,.55)';
    button.style.color = '#ff9c91';
  } else if (state === 'unsupported') {
    button.textContent = 'Indisponível';
    button.disabled = true;
    button.style.opacity = '.6';
    button.style.cursor = 'not-allowed';
  } else {
    button.textContent = 'Ativar';
    button.disabled = false;
    button.style.borderColor = 'rgba(119,216,151,.6)';
    button.style.color = '#77d897';
    button.style.opacity = '1';
    button.style.cursor = 'pointer';
  }
}

async function refreshTournamentReminderControl() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
    setTournamentReminderControl('unsupported', 'Este navegador não oferece lembretes push. Use um navegador atualizado no celular.');
    return;
  }
  try {
    const status = await trpcQuery('push.status');
    if (status?.enabled) {
      setTournamentReminderControl('enabled', `Lembretes ativos neste dispositivo${status.deviceCount > 1 ? ` · ${status.deviceCount} dispositivos autorizados` : ''}.`);
    } else {
      setTournamentReminderControl('disabled', 'Receba avisos neste dispositivo antes do horário previsto dos campeonatos em que estiver inscrito.');
    }
  } catch {
    setTournamentReminderControl('disabled', 'Entre na tua conta para ativar lembretes de campeonatos neste dispositivo.');
  }
}

async function toggleTournamentReminders() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
    toast('Este navegador não permite lembretes push.', 'warn');
    return;
  }
  try {
    const registration = await navigator.serviceWorker.ready;
    const currentSubscription = await registration.pushManager.getSubscription();
    const currentStatus = await trpcQuery('push.status');
    if (currentSubscription && currentStatus?.enabled) {
      await trpcMutation('push.unsubscribe', { endpoint: currentSubscription.endpoint });
      await currentSubscription.unsubscribe();
      setTournamentReminderControl('disabled', 'Lembretes desativados neste dispositivo. Você pode autorizar novamente quando quiser.');
      toast('Lembretes desativados neste dispositivo.', 'info');
      return;
    }

    const permission = await Notification.requestPermission();
    if (permission !== 'granted') {
      setTournamentReminderControl('disabled', 'A permissão foi recusada. Você pode liberar as notificações nas configurações do navegador.');
      toast('Permissão de notificações não concedida.', 'warn');
      return;
    }
    const configResponse = await fetch('/api/push/config', { credentials: 'include' });
    if (!configResponse.ok) throw new Error('Configuração de notificações indisponível');
    const { vapidPublicKey } = await configResponse.json();
    const subscription = currentSubscription || await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(vapidPublicKey),
    });
    const keys = subscription.toJSON().keys || {};
    if (!keys.p256dh || !keys.auth) throw new Error('Assinatura de notificações incompleta');
    await trpcMutation('push.subscribe', {
      endpoint: subscription.endpoint,
      p256dh: keys.p256dh,
      auth: keys.auth,
      userAgent: navigator.userAgent,
    });
    setTournamentReminderControl('enabled', 'Lembretes ativos neste dispositivo para campeonatos em que você estiver inscrito.');
    toast('🔔 Lembretes ativados neste dispositivo!', 'win');
  } catch (error) {
    console.warn('[PWA] Não foi possível atualizar lembretes:', error);
    toast('Não foi possível atualizar os lembretes. Tente novamente.', 'warn');
  }
}

function filterTournaments(filter, btn) {
  _tournamentFilter = filter;
  document.querySelectorAll('#tf-all,#tf-registering,#tf-active').forEach(b => {
    const active = b === btn;
    b.style.background = active ? 'var(--tg-gold,#c8a84b)' : 'transparent';
    b.style.color = active ? '#000' : 'var(--txt3)';
    b.style.borderColor = active ? 'var(--tg-gold,#c8a84b)' : 'var(--bdr)';
  });
  renderTournamentsList(_tournamentsData);
}

function escapeNotificationText(value) {
  return String(value ?? '').replace(/[&<>'"]/g, char => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', "'":'&#39;', '"':'&quot;' })[char]);
}

function formatNotificationTime(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
}

function updateNotificationUnreadBadge(count) {
  const badge = document.getElementById('notification-unread-badge');
  if (!badge) return;
  const total = Number(count) || 0;
  badge.textContent = total > 99 ? '99+' : String(total);
  badge.style.display = total > 0 ? 'inline-block' : 'none';
}

function renderNotificationsCenter(data) {
  const list = document.getElementById('notifications-list');
  if (!list) return;
  const notifications = Array.isArray(data?.notifications) ? data.notifications : [];
  updateNotificationUnreadBadge(data?.unreadCount || 0);
  if (!notifications.length) {
    list.innerHTML = '<div style="padding:1.4rem .5rem;text-align:center;color:rgba(255,255,255,.5);font-size:.72rem">Ainda não há avisos por aqui. Quando um lembrete for enviado, ele aparecerá neste histórico.</div>';
    return;
  }
  list.innerHTML = notifications.map(notification => {
    const unread = !notification.readAt;
    return `<article style="display:flex;gap:.65rem;align-items:flex-start;padding:.68rem 0;border-bottom:1px solid rgba(255,255,255,.09);${unread ? 'background:rgba(245,215,124,.06);margin:0 -.25rem;padding-left:.25rem;padding-right:.25rem;border-radius:7px' : ''}">
      <span style="font-size:1.1rem">${notification.kind === 'tournament_reminder' ? '🏆' : '📍'}</span>
      <div style="min-width:0;flex:1"><div style="font-size:.75rem;font-weight:${unread ? '800' : '600'};color:${unread ? '#fff0b0' : 'rgba(255,255,255,.8)'}">${escapeNotificationText(notification.title)}</div><div style="font-size:.68rem;color:rgba(255,255,255,.58);line-height:1.4;margin-top:.12rem">${escapeNotificationText(notification.body)}</div><div style="font-size:.58rem;color:rgba(255,255,255,.35);margin-top:.3rem">${formatNotificationTime(notification.createdAt)}${unread ? ' · Não lida' : ''}</div></div>
      ${unread ? `<button onclick="markNotificationRead(${Number(notification.id)})" style="background:transparent;border:1px solid rgba(245,215,124,.4);color:#f5d77c;border-radius:6px;padding:.25rem .38rem;font-size:.58rem;cursor:pointer">Lida</button>` : ''}
    </article>`;
  }).join('');
}

async function refreshNotificationBadge() {
  try {
    const data = await window.trpcQuery?.('notifications.list', { limit: 1 });
    if (data) updateNotificationUnreadBadge(data.unreadCount || 0);
  } catch { /* a central exibirá o estado de login quando for aberta */ }
}

async function openNotificationsCenter() {
  show('notifications-scr');
  const list = document.getElementById('notifications-list');
  if (list) list.innerHTML = '<div style="padding:1.2rem;text-align:center;color:rgba(255,255,255,.55);font-size:.72rem">Carregando seus avisos...</div>';
  try {
    const data = await window.trpcQuery?.('notifications.list', { limit: 50 });
    if (!data) throw new Error('Sessão não disponível');
    renderNotificationsCenter(data);
  } catch {
    if (list) list.innerHTML = '<div style="padding:1.2rem;text-align:center;color:rgba(255,255,255,.62);font-size:.72rem">Entre na sua conta para consultar o histórico de avisos.</div>';
  }
}

async function markNotificationRead(notificationId) {
  try {
    await window.trpcMutation?.('notifications.markRead', { notificationId });
    await openNotificationsCenter();
  } catch { toast('Não foi possível atualizar este aviso.', 'warn'); }
}

async function markAllNotificationsRead() {
  try {
    await window.trpcMutation?.('notifications.markAllRead');
    await openNotificationsCenter();
  } catch { toast('Não foi possível atualizar os avisos.', 'warn'); }
}

function joinOnlineTournament(tournamentId) {
  // Sem conta, esperar a conexão não leva a nada: abre o cadastro, como o botão da Home.
  if (!localStorage.getItem('truco_local_user')) {
    openModal('m-auth');
    laShowScreen('la-register');
    toast('Crie sua conta para se inscrever no torneio.', 'info');
    return;
  }
  if (!sio || !sioConnected || !sioAuthenticated) {
    toast('Conectando...', 'info');
    waitForAuth(function() { joinOnlineTournament(tournamentId); });
    return;
  }
  sio.emit('join_tournament', { tournamentId }, (res) => {
    if (res.error) { toast(res.error, 'warn'); return; }
    const total = res.currentPlayers || 1;
    toast(`🏆 Inscrito! ${total} jogador(es) até agora. Aguardando completar a chave...`, 'win');
    SFX.win && SFX.win();
    loadOnlineTournaments();
    window.startTournamentMatchMonitor?.();
  });
}

// Botão da Home "Se inscreva no Torneio de Mano": abre a aba de campeonatos online e inscreve
// no torneio aberto de início mais próximo (o do Natal, depois o de Ano Novo). Sem torneio
// aberto, só mostra a lista. Quem não tem conta é levado a criar uma antes.
function pickFeaturedTournament(tournaments) {
  // Só torneio oficial (criado por conta administradora): o de um jogador qualquer nunca vira o "da casa".
  // Elegível = oficial, em inscrição, com vaga (ou eu já inscrito) e, se o sorteio é automático, antes do horário.
  const now = Date.now();
  const open = (tournaments || []).filter(t => t && t.status === 'registering' && t.official === true
    && (t.joined || t.currentPlayers < t.maxPlayers)
    && !(t.autoStart && t.scheduledStartAt && new Date(t.scheduledStartAt).getTime() <= now));
  if (!open.length) return null;
  const when = t => (t.scheduledStartAt ? new Date(t.scheduledStartAt).getTime() : Number.MAX_SAFE_INTEGER);
  return open.slice().sort((a, b) => when(a) - when(b) || Number(a.id) - Number(b.id))[0];
}
function openFeaturedTournament() {
  const lu = JSON.parse(localStorage.getItem('truco_local_user') || 'null');
  if (!lu) {
    openModal('m-auth');
    laShowScreen('la-register');
    toast('Crie sua conta para se inscrever no torneio.', 'info');
    return;
  }
  show('tournament-scr');
  switchTourneyTab('online');
  waitForAuth(function() {
    sio.emit('list_tournaments', {}, (res) => {
      if (!res || res.error) {
        toast((res && res.error) || 'Não foi possível consultar os torneios agora. Tente de novo.', 'warn');
        return;
      }
      const featured = pickFeaturedTournament(res?.tournaments);
      if (!featured) {
        const official = (res?.tournaments || []).filter(t => t && t.official === true);
        const registering = official.some(t => t.status === 'registering');
        const running = official.some(t => t.status === 'active');
        const finished = official.some(t => t.status === 'completed' || t.status === 'finished');
        let msg;
        if (registering) msg = 'As inscrições do torneio oficial estão lotadas ou encerradas. Veja a lista de campeonatos.';
        else if (running) msg = 'O torneio oficial já começou e as inscrições estão encerradas. Veja a aba Em andamento.';
        else if (finished) msg = 'O torneio oficial já terminou. Fique de olho no próximo!';
        else msg = 'As inscrições do torneio ainda não abriram. Volte em breve!';
        toast(msg, 'info');
        return;
      }
      const when = featured.scheduledStartAt ? new Date(featured.scheduledStartAt).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }) : 'horário a combinar';
      if (featured.joined) { toast('Você já está inscrito: ' + when + '.', 'win'); return; }
      const ok = window.confirm(featured.name + '\n' + when + ' · ' + featured.currentPlayers + '/' + featured.maxPlayers + ' vagas' + (featured.prize ? '\nPrêmio: ' + featured.prize : '') + '\n\nConfirmar inscrição?');
      if (!ok) return;
      joinOnlineTournament(featured.id);
    });
  });
}

// Placar da série (melhor de 3): vitórias de cada lado nas partidas já decididas; nulo em confronto de partida única.
function tournamentSeriesWins(match) {
  if (!match || !match.bestOf || match.bestOf < 2) return null;
  const games = Array.isArray(match.games) ? match.games : [];
  const wins = (id) => games.filter(g => g && g.winnerId === id).length;
  return { p1: wins(match.p1UserId), p2: wins(match.p2UserId) };
}

function leaveOnlineTournament(tournamentId) {
  if (!sio || !sioConnected || !sioAuthenticated) {
    toast('Conectando...', 'info');
    waitForAuth(function() { leaveOnlineTournament(tournamentId); });
    return;
  }
  sio.emit('leave_tournament', { tournamentId }, (res) => {
    if (res.error) { toast(res.error, 'warn'); return; }
    toast('✔ Saíste do campeonato, tchê!', 'info');
    loadOnlineTournaments();
  });
}

// A lista guardada diz se EU estou inscrito? Só quando foi consultada já dentro da minha conta (ou sem conta nenhuma).
function tournamentsKnowMe() {
  const me = currentSocketUserId();
  return me === null || _tournamentsAs === me;
}
function onlineTourneyTabOpen() {
  return _currentTourneyTab === 'online' && !!document.getElementById('tournament-scr')?.classList.contains('on');
}
// Entrada, saída ou troca de conta: a lista da conta anterior não serve mais. Com a aba aberta, busca de novo.
function forgetTournamentsOfAccount() {
  _tournamentsData = [];
  _tournamentsAs = null;
  window._tournamentsLoadSeq = (window._tournamentsLoadSeq || 0) + 1;
  clearTimeout(_tournamentsWaitTimer);
  clearTimeout(_tournamentsClockTimer);
  // No próximo passo, porque quem troca de conta ainda está gravando a conta nova.
  if (onlineTourneyTabOpen()) setTimeout(retryOnlineTournaments, 0);
}
function retryOnlineTournaments() {
  // Com lista na tela, o aviso de falha sai enquanto a nova consulta anda (e volta se ela também falhar).
  if (_tournamentsWaitOver && _tournamentsData.length) {
    _tournamentsWaitOver = false;
    renderTournamentsList(_tournamentsData);
  }
  if (!sio || !sioConnected) ensureSocket();
  else if (!sioAuthenticated && currentSocketUserId() !== null) _sioDoAuth(loadOnlineTournaments);
  loadOnlineTournaments();
}
function showTournamentsUnavailable() {
  const el = document.getElementById('ot-tournaments-list') || document.getElementById('sio-tournaments-list');
  if (el) el.innerHTML = '<div class="ot-empty">Não foi possível buscar os campeonatos agora. Confira a internet.<div class="ot-main"><button type="button" class="ot-btn" onclick="retryOnlineTournaments()">Tentar de novo</button></div></div>';
}
function loadOnlineTournaments() {
  const el = document.getElementById('ot-tournaments-list') || document.getElementById('sio-tournaments-list');
  const hasList = () => !!(_tournamentsData && _tournamentsData.length);
  if (el && !hasList()) el.innerHTML = '<div class="ot-empty"><div class="spinner" style="margin:0 auto .5rem"></div>Buscando campeonatos...</div>';
  // Um limite só para tudo que pode não chegar: a conexão, a resposta e a entrada na conta.
  _tournamentsWaitOver = false;
  clearTimeout(_tournamentsWaitTimer);
  _tournamentsWaitTimer = setTimeout(() => {
    _tournamentsWaitOver = true;
    if (!hasList()) showTournamentsUnavailable();
    else renderTournamentsList(_tournamentsData);
  }, 10000);
  if (!sio || !sioConnected) return;
  // Só a resposta da consulta mais recente vale: uma resposta atrasada não sobrescreve a nova.
  const loadSeq = window._tournamentsLoadSeq = (window._tournamentsLoadSeq || 0) + 1;
  const askedAs = sioAuthenticated ? sioAuthUserId : null;
  sio.emit('list_tournaments', {}, (res) => {
    if (loadSeq !== window._tournamentsLoadSeq) return;
    if (!res || res.error) {
      clearTimeout(_tournamentsWaitTimer);
      _tournamentsWaitOver = true;
      // Lista já carregada continua na tela, com aviso; sem nenhuma, o "Buscando..." não pode ficar para sempre.
      if (!hasList()) showTournamentsUnavailable();
      else renderTournamentsList(_tournamentsData);
      return;
    }
    // Resposta de antes da entrada na conta (volta de uma queda): não apaga o que já se sabe da minha inscrição.
    if (askedAs === null && _tournamentsAs !== null && hasList() && tournamentsKnowMe()) return;
    _tournamentsData = res.tournaments || [];
    _tournamentsAs = askedAs;
    if (tournamentsKnowMe() || !hasList()) {
      clearTimeout(_tournamentsWaitTimer);
      _tournamentsWaitOver = false;
    }
    renderTournamentsList(_tournamentsData);
    refreshTournamentReminderControl();
  });
}
// Sorteio automático com o horário já passado: o servidor não aceita mais inscrição (a chave sai em instantes).
function tournamentIsClosed(t) {
  return !!(t.autoStart && t.scheduledStartAt && new Date(t.scheduledStartAt).getTime() <= Date.now());
}
// Com a tela parada, "Me inscrever" vira "Inscrições encerradas" na hora marcada e a chave aparece quando sair.
function watchTournamentsClock(tournaments) {
  clearTimeout(_tournamentsClockTimer);
  const waiting = tournaments.filter(t => t.status === 'registering' && t.autoStart && t.scheduledStartAt);
  if (!waiting.length) return;
  const now = Date.now();
  const times = waiting.map(t => new Date(t.scheduledStartAt).getTime());
  // Hora recém-passada: consulta de 15 em 15 s, por no máximo 10 min, até o sorteio aparecer.
  const waits = times.filter(at => at > now).map(at => at - now + 200);
  if (times.some(at => at <= now && now - at < 600000)) waits.push(15000);
  if (!waits.length) return;
  _tournamentsClockTimer = setTimeout(() => {
    if (!onlineTourneyTabOpen()) return;
    renderTournamentsList(_tournamentsData);
    if (_tournamentsData.some(t => t.status === 'registering' && tournamentIsClosed(t))) loadOnlineTournaments();
  }, Math.min(3600000, ...waits));
}

function renderTournamentsList(tournaments) {
  const el = document.getElementById('ot-tournaments-list') || document.getElementById('sio-tournaments-list');
  if (!el) return;
  // Antes do filtro: com o filtro sem resultado, a tela também precisa mudar na hora marcada.
  watchTournamentsClock(tournaments || []);
  const filtered = _tournamentFilter === 'all' ? tournaments
    : tournaments.filter(t => t.status === _tournamentFilter);
  // A consulta nova não veio e a tela mostra a última lista: a pessoa fica sabendo e pode tentar de novo.
  const staleNotice = what => `<div class="ot-stale" role="status"><span>Não deu para atualizar ${what}.</span><button type="button" class="ot-btn" onclick="retryOnlineTournaments()">Tentar de novo</button></div>`;
  if (!filtered || filtered.length === 0) {
    // Sem nenhum campeonato guardado, trocar o filtro não pode transformar a falha em "nenhum campeonato".
    if (_tournamentsWaitOver && !(tournaments && tournaments.length)) { showTournamentsUnavailable(); return; }
    el.innerHTML = (_tournamentsWaitOver ? staleNotice('a lista') : '') + `<div class="ot-empty">
      <div class="ot-empty-ico">🏆</div>
      <div>Nenhum campeonato ${_tournamentFilter === 'registering' ? 'aberto para inscrição' : _tournamentFilter === 'active' ? 'em andamento' : 'aberto'} ${_tournamentsWaitOver ? 'na última lista que chegou' : 'no momento'}.</div>
      <div class="ot-help">Quando as inscrições abrirem, o campeonato aparece aqui com o botão Me inscrever.</div>
    </div>`;
    return;
  }
  const knowsMe = tournamentsKnowMe();
  const isOfficialOpen = t => t.official === true && t.status === 'registering';
  // Capa com a arte da árvore. Campanha única: o de 25/12/2026 (dia em Brasília), até a hora do sorteio.
  // Outra edição só ganha capa se entrar aqui.
  const brasilia = (date, options) => date.toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', ...options });
  const isChristmas = t => isOfficialOpen(t) && !tournamentIsClosed(t) && /natal/i.test(String(t.name || '')) && !!t.scheduledStartAt
    && brasilia(new Date(t.scheduledStartAt), { day: '2-digit', month: '2-digit', year: 'numeric' }) === '25/12/2026';
  // O torneio oficial em que dá para entrar, ou em que já estou, vem primeiro (o de Natal antes dos outros);
  // os demais ficam na ordem em que o servidor mandou.
  const officialFirst = t => (isOfficialOpen(t)
    && ((knowsMe && t.joined) || (!tournamentIsClosed(t) && t.currentPlayers < t.maxPlayers)) ? (isChristmas(t) ? 0 : 1) : 2);
  // Quem decide a inscrição é o servidor. Sem a minha inscrição conferida, o próprio cartão oferece tentar de novo.
  const stale = knowsMe && _tournamentsWaitOver ? staleNotice('as vagas') : '';
  el.innerHTML = stale + filtered.slice().sort((a, b) => officialFirst(a) - officialFirst(b)).map((t, index) => {
    const id = Number(t.id);
    const isRegistering = t.status === 'registering';
    const isActive = t.status === 'active';
    const isFull = t.currentPlayers >= t.maxPlayers;
    const pct = Math.min(100, Math.round((t.currentPlayers / t.maxPlayers) * 100));
    const playerNames = (t.players || []).map(p => p.userName).join(', ');
    const isCreator = Number(window.localUser?.id) === Number(t.creatorId);
    const scheduledLabel = t.scheduledStartAt ? new Date(t.scheduledStartAt).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }) : '';
    const isClosed = tournamentIsClosed(t);
    const status = isRegistering && !isClosed ? '<span class="ot-open">Inscrições abertas</span>'
      : isRegistering ? '<span>Hora do sorteio</span>'
      : isActive ? `<span class="ot-running">Em andamento, rodada ${Number(t.currentRound) + 1}</span>`
      : '<span>Encerrado</span>';
    // Uma ação por vez: quem já está inscrito não vê "Me inscrever", e quem não está não vê "Sair".
    // Com conta, mas com a lista consultada antes da entrada nela, ainda não dá para oferecer nenhuma das duas.
    const main = !isRegistering ? ''
      : !knowsMe ? (_tournamentsWaitOver
        ? '<button type="button" class="ot-btn" onclick="retryOnlineTournaments()">Não deu para conferir sua inscrição. Tentar de novo</button>'
        : '<div class="ot-full">Conferindo sua inscrição...</div>')
      : isClosed ? `<div class="ot-full">${t.joined ? 'Você está inscrito. Sorteando a chave...' : 'Inscrições encerradas'}</div>`
      : t.joined ? `<div class="ot-in"><span>✅ Você está inscrito</span><button type="button" class="ot-btn danger" onclick="leaveOnlineTournament(${id})">Sair</button></div>`
      : isFull ? '<div class="ot-full">Vagas esgotadas</div>'
      : `<button type="button" class="ot-join" onclick="joinOnlineTournament(${id})">Me inscrever</button>`;
    if (index === 0 && isChristmas(t)) {
      const words = String(t.name).trim().split(/\s+/);
      const last = words.length > 1 ? words.pop() : '';
      const line = text => `<span aria-hidden="true" style="--n:${Math.max(text.length, 1)}"><i>${escapeRoomText(text)}</i><em>${escapeRoomText(text)}</em></span>`;
      const start = new Date(t.scheduledStartAt);
      const weekday = brasilia(start, { weekday: 'long' }).split('-')[0];
      const day = `${weekday.charAt(0).toUpperCase()}${weekday.slice(1)}, ${brasilia(start, { day: '2-digit', month: '2-digit' })}`;
      const hour = `às ${brasilia(start, { hour: '2-digit', minute: '2-digit' })}`;
      // Formato que o servidor aplica (list_tournaments.bestOf). Sem essa informação, a capa não promete nenhum.
      const bestOf = Number(t.bestOf) || 0;
      const format = bestOf > 1 ? `<small>Mano a mano</small><b>Melhor de ${bestOf}</b>` : bestOf === 1 ? '<small>Mano a mano</small><b>Partida única</b>' : '<small>Formato</small><b>Mano a mano</b>';
      const left = Math.max(0, Number(t.maxPlayers) - Number(t.currentPlayers));
      const prize = String(t.prize || '').trim();
      return `
      <section class="ot-hero">
        <div class="ot-hero-art" role="img" aria-label="Árvore de Natal com o 1 de Espadas, o 1 de Bastos e o 7 de Espadas"></div>
        <div class="ot-hero-body">
        <h2 class="ot-hero-ttl" aria-label="${escapeRoomText(t.name)}">${line(words.join(' '))}${last ? line(last) : ''}</h2>
        ${prize ? `<p class="ot-hero-prize">${/^trof[eé]u/i.test(prize) ? 'O campeão leva o' : 'Prêmio:'} <b>${escapeRoomText(prize)}</b></p>` : ''}
        <div class="ot-hero-board">
          <div class="ot-hero-facts">
            <div><small>${day}</small><b>${hour}</b><small class="ot-hero-tz">horário de Brasília</small></div>
            <div>${format}</div>
            <div><small>Inscrição</small><b>Grátis</b></div>
          </div>
          <div class="ot-hero-count"><span>${Number(t.currentPlayers)} de ${Number(t.maxPlayers)} inscritos</span><b>${left === 0 ? 'Vagas esgotadas' : left === 1 ? 'Resta 1 vaga' : `Restam ${left} vagas`}</b></div>
          <div class="ot-hero-slots${Number(t.maxPlayers) <= 16 ? ' seg' : ''}" style="--n:${Number(t.maxPlayers)}" aria-hidden="true"><i style="width:calc(${Math.min(100, Number(t.currentPlayers) / Number(t.maxPlayers) * 100)}% - 2px)"></i></div>
        </div>
        <div class="ot-main">${main}</div>
        <div class="ot-hero-links">
          <button type="button" onclick="openTournamentBracket(${id})">Ver chave</button>
          <button type="button" onclick="shareOnlineTournament(${id})">Compartilhar</button>
          <button type="button" onclick="openCreateTournament()">Criar o meu</button>
        </div>
        </div>
      </section>
      <div class="ot-card ot-hero-more">
        <div class="ot-info">Torneio oficial${t.autoStart ? ' · Sorteio automático no horário' : ''}</div>
        ${playerNames ? `<div class="ot-info ot-players">👥 ${escapeRoomText(playerNames)}</div>` : ''}
        <div class="ot-links">
          ${isCreator && isFull ? `<button type="button" class="ot-btn draw" onclick="startOnlineTournamentManually(${id})">🎲 Sortear e iniciar</button>` : ''}
          <button type="button" class="ot-btn" onclick="openPublicTournamentBracket(${id})">Página pública</button>
          ${isCreator ? `<button type="button" class="ot-btn" onclick="editOnlineTournament(${id})">Editar</button><button type="button" class="ot-btn danger" onclick="cancelOnlineTournament(${id})">Cancelar torneio</button>` : ''}
        </div>
      </div>
      ${filtered.length > 1 ? '<div class="ot-title" role="heading" aria-level="2">Outros campeonatos</div>' : ''}
    `;
    }
    return `
      <div class="ot-card${t.official === true ? ' official' : ''}${isActive ? ' running' : ''}">
        <div class="ot-bar" style="width:${pct}%"></div>
        ${t.official === true ? '<div class="ot-tag">Torneio oficial</div>' : ''}
        <div class="ot-name">${escapeRoomText(t.name)}</div>
        <div class="ot-info">${status} · <b>${Number(t.currentPlayers)}/${Number(t.maxPlayers)}</b> inscritos</div>
        ${scheduledLabel ? `<div class="ot-info">🕒 ${scheduledLabel}${t.autoStart ? ' · Sorteio automático' : ''}</div>` : ''}
        ${t.prize ? `<div class="ot-info ot-prize">🏆 ${escapeRoomText(t.prize)}</div>` : ''}
        ${playerNames ? `<div class="ot-info ot-players">👥 ${escapeRoomText(playerNames)}</div>` : ''}
        ${main ? `<div class="ot-main">${main}</div>` : ''}
        <div class="ot-links">
          ${isCreator && isRegistering && isFull ? `<button type="button" class="ot-btn draw" onclick="startOnlineTournamentManually(${id})">🎲 Sortear e iniciar</button>` : ''}
          <button type="button" class="ot-btn" onclick="openTournamentBracket(${id})">Ver chave</button>
          <button type="button" class="ot-btn" onclick="openPublicTournamentBracket(${id})">Página pública</button>
          ${isCreator && isRegistering ? `<button type="button" class="ot-btn" onclick="editOnlineTournament(${id})">Editar</button><button type="button" class="ot-btn danger" onclick="cancelOnlineTournament(${id})">Cancelar torneio</button>` : ''}
          ${isCreator && t.status === 'completed' ? `<button type="button" class="ot-btn" onclick="duplicateOnlineTournament(${id})">↻ Nova edição</button>` : ''}
        </div>
      </div>
    `;
  }).join('');
}

// Atalhos da capa do torneio. O convite leva para a página inicial, onde está o botão de inscrição.
function shareOnlineTournament(tournamentId) {
  const t = (_tournamentsData || []).find(x => Number(x.id) === Number(tournamentId));
  if (!t) return;
  const at = options => new Date(t.scheduledStartAt).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', ...options });
  const when = t.scheduledStartAt ? ', ' + at({ day: '2-digit', month: '2-digit' }) + ' às ' + at({ hour: '2-digit', minute: '2-digit' }) + ' (horário de Brasília)' : '';
  const text = '🏆 ' + t.name + when + '. Mano a mano, inscrição grátis no Truco Meu Galo!';
  const full = text + ' ' + SHARE_PUBLIC_URL;
  const copy = () => {
    if (!navigator.clipboard) { prompt('Copie e compartilhe:', full); return; }
    return navigator.clipboard.writeText(full).then(() => toast('Convite copiado! 🔗', 'info'), () => { prompt('Copie e compartilhe:', full); });
  };
  if (!navigator.share) return copy();
  // Desistir na folha de compartilhamento (AbortError) não é falha; qualquer outro erro cai na cópia.
  return navigator.share({ title: t.name, text, url: SHARE_PUBLIC_URL }).catch(e => (e && e.name === 'AbortError' ? undefined : copy()));
}
function openCreateTournament() {
  const box = document.getElementById('ot-create');
  if (!box) return;
  box.open = true;
  box.scrollIntoView({ block: 'start' });
  document.getElementById('ot-name')?.focus({ preventScroll: true });
}

function startOnlineTournamentManually(tournamentId) {
  if (!sio || !sioConnected || !sioAuthenticated) { toast('Conectando à cancha...', 'info'); return; }
  sio.emit('start_tournament', { tournamentId }, (res) => {
    if (res?.error) { toast(res.error, 'warn'); return; }
    toast('🎲 Chave sorteada e campeonato iniciado!', 'win');
    loadOnlineTournaments();
  });
}

function editOnlineTournament(tournamentId) {
  const tournament = _tournamentsData.find(t => Number(t.id) === Number(tournamentId));
  if (!tournament) return;
  const name = prompt('Nome do torneio:', tournament.name);
  if (name === null) return;
  const prize = prompt('Prêmio personalizado (deixe vazio para remover):', tournament.prize || '');
  if (prize === null) return;
  const capacity = prompt('Quantidade par de vagas (2 a 64):', String(tournament.maxPlayers));
  if (capacity === null) return;
  const currentSchedule = tournament.scheduledStartAt ? new Date(tournament.scheduledStartAt).toISOString().slice(0, 16) : '';
  const scheduledStartAt = prompt('Horário previsto (AAAA-MM-DDTHH:MM, deixe vazio para remover):', currentSchedule);
  if (scheduledStartAt === null) return;
  sio.emit('update_tournament', { tournamentId, name, prize, maxPlayers: Number(capacity), scheduledStartAt: scheduledStartAt || null }, (res) => {
    if (res?.error) { toast(res.error, 'warn'); return; }
    toast('✔ Informações do campeonato atualizadas.', 'win');
    loadOnlineTournaments();
  });
}

function cancelOnlineTournament(tournamentId) {
  const tournament = _tournamentsData.find(t => Number(t.id) === Number(tournamentId));
  const existing = document.getElementById('tournament-cancel-dialog');
  if (existing) existing.remove();
  const dialog = document.createElement('div');
  dialog.id = 'tournament-cancel-dialog';
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-labelledby', 'tournament-cancel-title');
  dialog.style.cssText = 'position:fixed;inset:0;z-index:9999;display:grid;place-items:center;padding:1rem;background:rgba(6,11,8,.78);backdrop-filter:blur(5px)';
  dialog.innerHTML = `<div style="width:min(100%,430px);background:linear-gradient(145deg,#2a1915,#17100d);border:1px solid rgba(255,120,105,.65);border-radius:16px;padding:1.3rem;color:#fff;box-shadow:0 24px 60px rgba(0,0,0,.55)"><div style="font-size:1.55rem;margin-bottom:.45rem">⚠️</div><h3 id="tournament-cancel-title" style="margin:0;font-size:1.05rem">Cancelar torneio?</h3><p style="margin:.55rem 0 1rem;color:rgba(255,255,255,.72);font-size:.78rem;line-height:1.55">As inscrições de <strong>${escapeRoomText(tournament?.name || 'este torneio')}</strong> serão encerradas e a chave não será sorteada. Esta ação não pode ser desfeita.</p><label style="display:block;font-size:.68rem;color:rgba(255,255,255,.6);margin-bottom:.35rem">Digite <strong style="color:#ffb1a8">CANCELAR</strong> para confirmar</label><input id="tournament-cancel-phrase" autocomplete="off" style="width:100%;box-sizing:border-box;padding:.65rem .7rem;border-radius:9px;border:1px solid rgba(255,255,255,.2);background:#0f0b09;color:#fff;outline:none" /><div style="display:flex;justify-content:flex-end;gap:.55rem;margin-top:1.1rem"><button type="button" id="tournament-cancel-back" style="padding:.5rem .75rem;border-radius:8px;border:1px solid rgba(255,255,255,.2);background:transparent;color:#fff;cursor:pointer">Voltar</button><button type="button" id="tournament-cancel-confirm" disabled style="padding:.5rem .75rem;border-radius:8px;border:0;background:#8d2d28;color:#ffd8d4;font-weight:800;cursor:not-allowed">Cancelar torneio</button></div></div>`;
  document.body.appendChild(dialog);
  const input = dialog.querySelector('#tournament-cancel-phrase');
  const confirmButton = dialog.querySelector('#tournament-cancel-confirm');
  const close = () => dialog.remove();
  dialog.querySelector('#tournament-cancel-back').onclick = close;
  dialog.addEventListener('click', (event) => { if (event.target === dialog) close(); });
  input.addEventListener('input', () => {
    const allowed = input.value.trim().toUpperCase() === 'CANCELAR';
    confirmButton.disabled = !allowed;
    confirmButton.style.background = allowed ? '#c7443e' : '#8d2d28';
    confirmButton.style.color = allowed ? '#fff' : '#ffd8d4';
    confirmButton.style.cursor = allowed ? 'pointer' : 'not-allowed';
  });
  confirmButton.onclick = () => {
    sio.emit('cancel_tournament', { tournamentId }, (res) => {
      if (res?.error) { toast(res.error, 'warn'); return; }
      close();
      toast('Campeonato cancelado. Os inscritos foram avisados.', 'info');
      loadOnlineTournaments();
    });
  };
  setTimeout(() => input.focus(), 0);
}

function duplicateOnlineTournament(tournamentId) {
  const tournament = _tournamentsData.find(t => Number(t.id) === Number(tournamentId));
  if (!tournament) return;
  const existing = document.getElementById('tournament-duplicate-dialog');
  if (existing) existing.remove();
  const scheduled = tournament.scheduledStartAt && new Date(tournament.scheduledStartAt).getTime() > Date.now()
    ? new Date(tournament.scheduledStartAt).toISOString().slice(0, 16)
    : '';
  const dialog = document.createElement('div');
  dialog.id = 'tournament-duplicate-dialog';
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-labelledby', 'tournament-duplicate-title');
  dialog.style.cssText = 'position:fixed;inset:0;z-index:9999;display:grid;place-items:center;padding:1rem;background:rgba(6,11,8,.78);backdrop-filter:blur(5px)';
  dialog.innerHTML = `<div style="width:min(100%,500px);background:linear-gradient(145deg,#1a2b1d,#0d1710);border:1px solid rgba(119,216,151,.62);border-radius:16px;padding:1.3rem;color:#fff;box-shadow:0 24px 60px rgba(0,0,0,.55)"><div style="font-size:1.45rem;margin-bottom:.35rem">↻</div><h3 id="tournament-duplicate-title" style="margin:0;font-size:1.05rem">Pré-visualizar nova edição</h3><p style="margin:.5rem 0 1rem;color:rgba(255,255,255,.68);font-size:.76rem;line-height:1.5">Revise as configurações antes de abrir as inscrições. A chave e os jogadores do evento anterior não serão copiados.</p><div style="display:grid;gap:.7rem"><label style="font-size:.68rem;color:rgba(255,255,255,.67)">Nome<input id="td-name" value="${escapeRoomText(tournament.name)} — Nova edição" style="margin-top:.25rem;width:100%;box-sizing:border-box;padding:.58rem .65rem;border-radius:8px;border:1px solid rgba(255,255,255,.2);background:#0d1710;color:#fff" /></label><label style="font-size:.68rem;color:rgba(255,255,255,.67)">Prêmio<input id="td-prize" value="${escapeRoomText(tournament.prize || '')}" placeholder="Ex.: Troféu da Cancha" style="margin-top:.25rem;width:100%;box-sizing:border-box;padding:.58rem .65rem;border-radius:8px;border:1px solid rgba(255,255,255,.2);background:#0d1710;color:#fff" /></label><div style="display:grid;grid-template-columns:1fr 1fr;gap:.65rem"><label style="font-size:.68rem;color:rgba(255,255,255,.67)">Vagas<input id="td-capacity" type="number" min="2" max="64" step="2" value="${Number(tournament.maxPlayers)}" style="margin-top:.25rem;width:100%;box-sizing:border-box;padding:.58rem .65rem;border-radius:8px;border:1px solid rgba(255,255,255,.2);background:#0d1710;color:#fff" /></label><label style="font-size:.68rem;color:rgba(255,255,255,.67)">Horário previsto<input id="td-schedule" type="datetime-local" value="${scheduled}" style="margin-top:.25rem;width:100%;box-sizing:border-box;padding:.58rem .65rem;border-radius:8px;border:1px solid rgba(255,255,255,.2);background:#0d1710;color:#fff" /></label></div></div><div style="display:flex;justify-content:flex-end;gap:.55rem;margin-top:1.15rem"><button type="button" id="td-back" style="padding:.5rem .75rem;border-radius:8px;border:1px solid rgba(255,255,255,.2);background:transparent;color:#fff;cursor:pointer">Descartar</button><button type="button" id="td-confirm" style="padding:.5rem .75rem;border-radius:8px;border:0;background:#4d9b63;color:#fff;font-weight:800;cursor:pointer">Confirmar nova edição</button></div></div>`;
  document.body.appendChild(dialog);
  const close = () => dialog.remove();
  dialog.querySelector('#td-back').onclick = close;
  dialog.addEventListener('click', event => { if (event.target === dialog) close(); });
  dialog.querySelector('#td-confirm').onclick = () => {
    const name = dialog.querySelector('#td-name').value.trim();
    const prize = dialog.querySelector('#td-prize').value.trim();
    const maxPlayers = Number(dialog.querySelector('#td-capacity').value);
    const scheduledStartAt = dialog.querySelector('#td-schedule').value || null;
    sio.emit('duplicate_tournament', { tournamentId, name, prize, maxPlayers, scheduledStartAt }, (res) => {
      if (res?.error) { toast(res.error, 'warn'); return; }
      close();
      toast('✔ Nova edição criada com as configurações revisadas.', 'win');
      loadOnlineTournaments();
    });
  };
  setTimeout(() => dialog.querySelector('#td-name').focus(), 0);
}

function openPublicTournamentBracket(tournamentId) {
  window.open(`/?publicTournament=${encodeURIComponent(tournamentId)}`, '_blank', 'noopener');
}

let publicTournamentPoll = null;
function publicTournamentEscape(value) {
  return String(value ?? '').replace(/[&<>'"]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[char]));
}
function renderPublicTournamentBracket(tournament) {
  const title = document.getElementById('public-tournament-title');
  const meta = document.getElementById('public-tournament-meta');
  const status = document.getElementById('public-tournament-status');
  const bracketEl = document.getElementById('public-tournament-bracket');
  if (!title || !meta || !status || !bracketEl) return;
  title.textContent = tournament.name;
  const scheduled = tournament.scheduledStartAt ? ` · Previsto: ${new Date(tournament.scheduledStartAt).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' })}` : '';
  meta.textContent = `${tournament.currentPlayers}/${tournament.maxPlayers} jogadores · ${tournament.prize ? `Prêmio: ${tournament.prize}` : 'Sem prêmio informado'}${scheduled}`;
  const statusMap = { registering: '🟢 Inscrições abertas', active: '🔴 Rodada em andamento', completed: '🏆 Torneio concluído', cancelled: '⚫ Torneio cancelado' };
  status.textContent = `${statusMap[tournament.status] || 'Atualizando'} · atualizado agora`;
  const rounds = tournament.bracket?.rounds || [];
  if (!rounds.length) {
    bracketEl.innerHTML = '<div style="color:#d7dfd9;font-size:.8rem;padding:1.4rem 0">A chave será sorteada quando o organizador confirmar o início.</div>';
    return;
  }
  bracketEl.innerHTML = rounds.map((round, roundIndex) => `
    <section style="min-width:205px;flex:1">
      <div style="font-size:.68rem;text-transform:uppercase;letter-spacing:.1em;color:var(--tg-gold,#e8c45d);font-weight:800;margin:.3rem 0 .55rem">${roundIndex === rounds.length - 1 ? 'Final' : `Rodada ${roundIndex + 1}`}</div>
      <div style="display:grid;gap:.65rem">${round.map(match => {
        const p1Winner = match.winnerId && match.winnerId === match.p1UserId;
        const p2Winner = match.winnerId && match.winnerId === match.p2UserId;
        return `<article style="border:1px solid rgba(232,196,93,.28);border-radius:10px;background:rgba(6,18,14,.56);overflow:hidden">
          <div style="padding:.42rem .55rem;display:flex;justify-content:space-between;gap:.4rem;${p1Winner ? 'background:rgba(77,170,91,.22)' : ''}"><span>${publicTournamentEscape(match.p1Name || 'A definir')}</span><b>${p1Winner ? '✓' : ''}</b></div>
          <div style="border-top:1px solid rgba(255,255,255,.08);padding:.42rem .55rem;display:flex;justify-content:space-between;gap:.4rem;${p2Winner ? 'background:rgba(77,170,91,.22)' : ''}"><span>${publicTournamentEscape(match.p2Name || (match.p2UserId == null ? 'Avanço automático' : 'A definir'))}</span><b>${p2Winner ? '✓' : ''}</b></div>
          ${match.status === 'done' ? `<div style="padding:.25rem .55rem;font-size:.58rem;color:#9edca9;border-top:1px solid rgba(255,255,255,.08)">Resultado confirmado</div>` : ''}
        </article>`;
      }).join('')}</div>
    </section>`).join('');
}
async function loadPublicTournamentBracket(tournamentId) {
  try {
    const response = await fetch(`/api/public/tournaments/${encodeURIComponent(tournamentId)}`, { cache: 'no-store' });
    const data = await response.json();
    if (!response.ok || !data?.tournament) throw new Error(data?.error || 'Torneio indisponível');
    renderPublicTournamentBracket(data.tournament);
  } catch (error) {
    const status = document.getElementById('public-tournament-status');
    if (status) status.textContent = `Não foi possível carregar a chave pública: ${error.message || 'erro desconhecido'}`;
  }
}
function openPublicTournamentFromUrl() {
  const tournamentId = new URLSearchParams(location.search).get('publicTournament');
  if (!tournamentId) return;
  show('public-tournament-scr');
  loadPublicTournamentBracket(tournamentId);
  clearInterval(publicTournamentPoll);
  publicTournamentPoll = setInterval(() => loadPublicTournamentBracket(tournamentId), 3000);
}
setTimeout(openPublicTournamentFromUrl, 0);

// ── Tela do espectador ──
// O que chega aqui é só o que o servidor manda a quem assiste (spectator_state, spectator_trick, spectator_end):
// nomes, placar, vazas, vez e as cartas jogadas. Nada das mãos nem dos pontos de Envido/Flor.
var _spectatorTrickShown = null;
var _spectatorTrickTimer = null;
var _spectatorVersion = -1;
var _spectatorRequestSeq = 0;
var SPECTATOR_TRICK_MS = 2200;
function clearSpectatorTable() {
  ['sp-table-p1', 'sp-table-p2'].forEach(function(id) { var e = document.getElementById(id); if (e) e.innerHTML = ''; });
}
function resetSpectatorView() {
  _spectatorTrickShown = null;
  _spectatorVersion = -1;
  if (_spectatorTrickTimer) { clearTimeout(_spectatorTrickTimer); _spectatorTrickTimer = null; }
  clearSpectatorTable();
  var end = document.getElementById('sp-end');
  if (end) end.style.display = 'none';
}
function spectatorPhaseText(d, names) {
  var turnName = d.turn && names[d.turn] ? names[d.turn] : '';
  if (d.phase === 'game_over') return 'Encerrando a partida...';
  if (d.phase === 'between_hands') return 'Nova mão';
  if (d.phase === 'truco_neg') return (names[d.trucoCaller] || 'Alguém') + ' pediu ' + (['', '', 'Truco', 'Retruco', 'Vale 4'][d.trucoLevel] || 'Truco');
  if (d.phase === 'envido_neg') return 'Envido em negociação';
  if (d.phase === 'flor_neg') return 'Flor em negociação';
  return turnName ? 'Vez de ' + turnName : 'Jogando';
}
function drawSpectatorCards(cards) {
  ['p1', 'p2'].forEach(function(p) {
    var e = document.getElementById('sp-table-' + p);
    if (!e) return;
    e.innerHTML = '';
    cards.filter(function(t) { return t && t.player === p; }).forEach(function(t) {
      var c = document.createElement('div');
      c.className = 'tc';
      if (t.card) renderReadableCard(c, t.card, true);
      e.appendChild(c);
    });
  });
}
/** Um aviso da mesa assistida agora e não mais velho que o último aplicado (a versão do snapshot só cresce). */
function acceptSpectatorEvent(d) {
  if (!sioSpectating || !d) return false;
  if (d.roomCode && String(d.roomCode) !== sioSpectating) return false;
  if (typeof d.version === 'number') {
    if (d.version < _spectatorVersion) return false;
    _spectatorVersion = d.version;
  }
  return true;
}
function renderSpectatorState(d) {
  var names = d.names || {};
  var set = function(id, text) { var e = document.getElementById(id); if (e) e.textContent = text; };
  set('sp-name-p1', names.p1 || 'Jogador 1'); set('sp-name-p2', names.p2 || 'Jogador 2');
  set('sp-score-p1', d.score ? d.score.p1 : 0); set('sp-score-p2', d.score ? d.score.p2 : 0);
  set('sp-phase', spectatorPhaseText(d, names));
  set('sp-watchers', '👁️ ' + Number(d.spectators || 1) + ' assistindo' + (d.target ? ' · jogo até ' + d.target : ''));
  var wins = Array.isArray(d.roundWins) ? d.roundWins : [];
  ['p1', 'p2'].forEach(function(p) {
    set('sp-wins-' + p, wins.map(function(w) { return w === p ? '●' : (w === 'draw' ? '◐' : '○'); }).join(' '));
  });
  var table = Array.isArray(d.table) ? d.table : [];
  if (table.length) {
    // Uma carta nova na mesa encerra a mostra da vaza anterior.
    if (_spectatorTrickTimer) { clearTimeout(_spectatorTrickTimer); _spectatorTrickTimer = null; }
    _spectatorTrickShown = null;
    drawSpectatorCards(table);
  } else if (!_spectatorTrickShown) {
    clearSpectatorTable();
  }
}
/** P2-063-02: a vaza concluída, com as duas cartas, fica na mesa um instante antes de limpar. */
function renderSpectatorTrick(d) {
  var cards = Array.isArray(d.cards) ? d.cards : [];
  _spectatorTrickShown = cards;
  drawSpectatorCards(cards);
  var wins = Array.isArray(d.roundWins) ? d.roundWins : null;
  if (wins) ['p1', 'p2'].forEach(function(p) {
    var e = document.getElementById('sp-wins-' + p);
    if (e) e.textContent = wins.map(function(w) { return w === p ? '●' : (w === 'draw' ? '◐' : '○'); }).join(' ');
  });
  if (_spectatorTrickTimer) clearTimeout(_spectatorTrickTimer);
  _spectatorTrickTimer = setTimeout(() => {
    _spectatorTrickTimer = null; _spectatorTrickShown = null; clearSpectatorTable();
  }, SPECTATOR_TRICK_MS);
}
/** P2-063-06: o fim gravado da partida assistida (normal, W.O. ou abandono). Depois dele nada mais chega. */
function renderSpectatorEnd(d) {
  var names = d.names || {};
  var set = function(id, text) { var e = document.getElementById(id); if (e) e.textContent = text; };
  if (d.score) { set('sp-score-p1', d.score.p1); set('sp-score-p2', d.score.p2); }
  var who = d.winnerName || names[d.winner] || 'Vencedor';
  var how = d.isWalkover ? ' (W.O.)' : (d.left ? ' (o adversário saiu)' : '');
  set('sp-phase', 'Partida encerrada');
  set('sp-end-text', '🏆 ' + who + ' venceu' + how);
  var end = document.getElementById('sp-end');
  if (end) end.style.display = 'block';
  if (_spectatorTrickTimer) { clearTimeout(_spectatorTrickTimer); _spectatorTrickTimer = null; }
  // O servidor já tirou este socket da lista; a mesa acabou, então nada mais vale para ela.
  sioSpectating = null;
  _spectatorRequestSeq++;
}

// ── Live Rooms ──
function loadLiveRooms() {
  if (!sio || !sioConnected) return;
  sio.emit('list_live_rooms', {}, (res) => {
    if (!res || res.error) return;
    const el = document.getElementById('sio-live-rooms');
    if (!el) return;
    const count = document.getElementById('live-rooms-count');
    const rooms = Array.isArray(res.rooms) ? res.rooms : [];
    if (count) count.textContent = rooms.length ? rooms.length + (rooms.length === 1 ? ' partida acontecendo' : ' partidas acontecendo') : 'Nenhuma partida agora';
    if (rooms.length === 0) {
      el.innerHTML = '<div style="padding:1rem .55rem;text-align:center;color:rgba(255,255,255,.48);font-size:.72rem">Nenhuma partida ao vivo no momento.</div>';
      return;
    }
    el.innerHTML = rooms.map(r => {
      const code = String(r.code || '').replace(/[^A-Z0-9]/gi, '').toUpperCase();
      const s1 = r.score ? r.score.p1 : 0, s2 = r.score ? r.score.p2 : 0;
      const seat = 'display:flex;flex-direction:column;align-items:center;gap:.2rem;min-width:0;flex:1';
      const dot = 'width:34px;height:34px;border-radius:50%;display:grid;place-items:center;background:rgba(200,168,75,.18);border:1px solid rgba(200,168,75,.35);font-size:1rem';
      const nm = 'color:rgba(255,255,255,.92);font-size:.7rem;font-weight:700;max-width:100%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis';
      return `<button type="button" class="live-table" onclick="spectateRoom('${code}')" aria-label="Assistir ${escapeRoomText(r.hostName)} contra ${escapeRoomText(r.guestName)}" style="all:unset;box-sizing:border-box;display:block;width:100%;cursor:pointer;padding:.6rem .5rem;border-radius:11px;background:rgba(255,255,255,.045);margin-bottom:.45rem;border:1px solid rgba(255,255,255,.08)">
        <div style="display:flex;align-items:center;gap:.5rem">
          <div style="${seat}"><div style="${dot}">🤠</div><div style="${nm}">${escapeRoomText(r.hostName)}</div></div>
          <div style="text-align:center;color:#f5d77c;font-weight:900;font-family:Georgia,serif;font-size:.95rem">${Number(s1)} × ${Number(s2)}</div>
          <div style="${seat}"><div style="${dot}">🤠</div><div style="${nm}">${escapeRoomText(r.guestName)}</div></div>
        </div>
        <div style="color:rgba(255,255,255,.42);font-size:.56rem;margin-top:.4rem;text-align:center">${escapeRoomText(String(r.mode || '').toUpperCase())} · 👁️ ${Number(r.spectators || 0)} assistindo · toque para espiar</div>
      </button>`;
    }).join('');
  });
}

/**
 * P2-063-R2-02: duas mesas diferentes, nunca a mesma variável. `sioSpectating` é a mesa CONFIRMADA (o servidor
 * respondeu ok e manda os avisos dela); `_spectatorPending` é a mesa PEDIDA que ainda espera resposta. O servidor
 * troca a inscrição de uma vez ao aceitar uma mesa nova, então só uma resposta ok mexe na confirmada; uma recusa
 * deixa tudo como estava.
 */
var _spectatorPending = null;
var STOP_SPECTATE_RETRIES = 2;

/** P2-063-R2-03: a lista ao vivo fica no lobby; um pedido só abre a tela do espectador se o lobby ainda está na tela. */
function spectatorLobbyOnScreen() {
  var lobby = document.getElementById('online-lobby');
  return !!(lobby && lobby.classList && lobby.classList.contains('on'));
}

/** Esquece o pedido de assistir que ainda não teve resposta (o jogador saiu do lobby, sentou numa mesa...). */
function cancelPendingSpectate() {
  if (!_spectatorPending) return;
  _spectatorPending = null;
  _spectatorRequestSeq++;
}

var STOP_SPECTATE_ACK_MS = 4000;
var STRAY_SPECTATOR_STOP_GAP_MS = 10000;
var _spectatorStrayStopAt = new Map();

/** A mesa ainda é desejada por este cliente: a assistida agora ou a pedida que espera resposta. */
function spectatorWants(code) {
  return !!code && (code === sioSpectating || code === _spectatorPending);
}

/**
 * P3-063-R2-01 / P3-063-R3-01: deixa de assistir no servidor, com resposta. Recusa (conferência da sessão
 * indisponível, pedidos demais na fila) ou resposta que não chega em 4 s contam como falha: nova tentativa no
 * máximo 2 vezes, com espera crescente, e só enquanto a mesa não voltou a ser desejada. Uma resposta que chega
 * depois do prazo não dispara outra tentativa (cada envio decide uma vez só). Esgotadas as tentativas, a limpeza
 * segue pelos avisos que ainda chegarem dessa mesa (noteStraySpectatorEvent). O pedido é idempotente no servidor.
 */
function stopSpectateOnServer(code, attempt) {
  if (!code || !sio || !sioConnected) return;
  var n = attempt || 0;
  var settled = false;
  var retry = () => {
    if (n >= STOP_SPECTATE_RETRIES || spectatorWants(code)) return;
    setTimeout(() => { if (!spectatorWants(code)) stopSpectateOnServer(code, n + 1); }, 700 * (n + 1));
  };
  var ackTimer = setTimeout(() => { if (settled) return; settled = true; retry(); }, STOP_SPECTATE_ACK_MS);
  // Avisos dessa mesa que já estavam a caminho não pedem outra parada logo em seguida.
  _spectatorStrayStopAt.set(code, Date.now());
  sio.emit('stop_spectate', { code: code }, (res) => {
    if (settled) return;
    settled = true;
    clearTimeout(ackTimer);
    if (res && res.ok) return;
    retry();
  });
}

/**
 * P3-063-R3-01: um aviso de espectador de uma mesa que este cliente não quer mais prova que o servidor ainda o
 * manda para cá (todas as tentativas de parar falharam). Pede para parar de novo, no máximo uma vez a cada 10 s
 * por mesa: a limpeza acompanha os avisos e acaba com eles (parada aceita, mesa encerrada ou nova mesa aceita).
 * Não toca na partida própria: stop_spectate só tira o socket da lista de espectadores.
 */
function noteStraySpectatorEvent(d) {
  var code = d && d.roomCode ? String(d.roomCode) : '';
  if (!code || spectatorWants(code)) return;
  var last = _spectatorStrayStopAt.get(code);
  if (last && Date.now() - last < STRAY_SPECTATOR_STOP_GAP_MS) return;
  stopSpectateOnServer(code);
}

function spectateRoom(code) {
  if (!sio || !sioConnected) return;
  // Quem tem mesa própria não sai dela para espiar outra.
  if (sioRoom) { toast('Termine a sua partida antes de assistir outra.', 'warn'); return; }
  const requested = String(code).toUpperCase();
  // P2-063-R3-01: toque duplo na mesma mesa enquanto o primeiro pedido espera resposta: o primeiro vale.
  if (_spectatorPending === requested) return;
  // P2-063-05: só a resposta do pedido mais recente desta navegação vale.
  const seq = ++_spectatorRequestSeq;
  _spectatorPending = requested;
  sio.emit('spectate', { code: requested }, (res) => {
    const current = seq === _spectatorRequestSeq && _spectatorPending === requested && !sioRoom && spectatorLobbyOnScreen();
    if (seq === _spectatorRequestSeq && _spectatorPending === requested) _spectatorPending = null;
    if (!res || res.error) {
      // Recusa: o servidor não mexeu em nada, a mesa confirmada (se houver) segue a mesma.
      if (!current) return;
      toast((res && res.error) || 'Não foi possível assistir.', 'warn');
      if (res && res.ended) loadLiveRooms();
      return;
    }
    if (!current) {
      // P2-063-R3-01: resposta velha de uma mesa que continua desejada (pedida de novo, ou já confirmada por outro
      // pedido): a inscrição é a mesma e não se desfaz.
      if (spectatorWants(requested)) return;
      // Resposta tarde (saiu do lobby, sentou numa mesa ou pediu outra): o servidor trocou a inscrição por esta;
      // desfaz. A confirmada de antes já não é mandada, então deixa de valer aqui também.
      sioSpectating = null;
      stopSpectateOnServer(requested);
      return;
    }
    // O servidor já tirou este socket da mesa anterior; o pedido abaixo só confirma (é idempotente).
    const before = sioSpectating;
    sioSpectating = requested;
    resetSpectatorView();
    if (before && before !== requested) stopSpectateOnServer(before);
    show('spectate-scr');
  });
}

/**
 * P2-063-04 / P2-063-R2-03: depois de uma reconexão o socket é novo e não assiste nada no servidor.
 * - Pedido ainda sem resposta quando a conexão caiu: refeito como pedido novo (abre a tela se o lobby segue aberto).
 * - Mesa confirmada (a tela do espectador está aberta): refaz a inscrição; se a partida terminou nesse meio tempo,
 *   mostra o fim que o servidor devolve; se a sala sumiu, avisa e volta ao lobby.
 */
function resumeSpectatingAfterReconnect() {
  if (sioRoom || !sio || !sioConnected) return;
  if (_spectatorPending) {
    const pending = _spectatorPending;
    _spectatorPending = null;
    if (spectatorLobbyOnScreen()) spectateRoom(pending); else _spectatorRequestSeq++;
    return;
  }
  if (!sioSpectating) return;
  const requested = sioSpectating;
  const seq = ++_spectatorRequestSeq;
  sio.emit('spectate', { code: requested }, (res) => {
    if (seq !== _spectatorRequestSeq || sioSpectating !== requested || sioRoom) {
      if (res && !res.error && !spectatorWants(requested)) stopSpectateOnServer(requested);
      return;
    }
    if (res && !res.error) return;
    if (res && res.ended && String(res.ended.roomCode) === requested) { renderSpectatorEnd(res.ended); return; }
    toast('A partida que você assistia terminou ou não está mais disponível.', 'warn');
    leaveSpectate();
  });
}

function leaveSpectate() {
  const code = sioSpectating;
  sioSpectating = null;
  _spectatorPending = null;
  _spectatorRequestSeq++;
  resetSpectatorView();
  if (code) stopSpectateOnServer(code);
  if (typeof openOnlineLobby === 'function') openOnlineLobby(); else show('home');
}

// ══════════════════════════════════════════════════════
//  TOURNAMENT BRACKET SCREEN
// ══════════════════════════════════════════════════════

var _currentBracketTournamentId = null;
var _bracketAutoRefreshTimer = null;
var _bracketVisit = 0; // muda a cada abertura e a cada saída da tela
var _bracketAsked = 0; // consultas da chave já feitas
var _bracketShown = 0; // a consulta que está na tela

function openTournamentBracket(tournamentId) {
  leaveTournamentBracket(); // abrir de novo, ou abrir outra, encerra a visita anterior
  _currentBracketTournamentId = tournamentId;
  show('tournament-bracket');
  loadTournamentBracket(tournamentId);
  // Os avisos da chave só chegam a quem está inscrito e conectado. Quem assiste (visitante ou
  // eliminado que voltou) depende desta consulta, por isso ela vale também com a conexão de pé.
  _bracketAutoRefreshTimer = setInterval(() => {
    if (!document.hidden) loadTournamentBracket(tournamentId);
  }, 8000);
}

// Chamada por show() em toda troca de tela: "Voltar", a partida que começou, o menu.
function leaveTournamentBracket() {
  clearInterval(_bracketAutoRefreshTimer);
  _bracketAutoRefreshTimer = null;
  _currentBracketTournamentId = null;
  _bracketVisit++;
}

function closeTournamentBracket() {
  // A lista de campeonatos mora na aba "1×1 Online"; o caminho antigo (online-lobby) é a tela de espera de sala.
  show('tournament-scr');
  switchTourneyTab('online');
}

function refreshTournamentBracket() {
  if (_currentBracketTournamentId) loadTournamentBracket(_currentBracketTournamentId);
}

async function loadTournamentBracket(tournamentId) {
  const asked = ++_bracketAsked;
  const visit = _bracketVisit;
  try {
    const data = await trpcQuery('online.tournamentBracket', { tournamentId });
    if (visit !== _bracketVisit) return; // saiu da tela ou abriu a chave de novo enquanto esta respondia
    if (asked < _bracketShown) return; // chegou depois de uma resposta mais nova
    _bracketShown = asked;
    if (!data) {
      document.getElementById('tb-bracket').innerHTML =
        '<div style="text-align:center;color:var(--txt3);padding:2rem">Torneio não encontrado.</div>';
      return;
    }
    renderTournamentBracket(data);
  } catch (e) {
    console.error('[Bracket] load error:', e);
  }
}

function renderTournamentBracket(data) {
  // Update title
  const titleEl = document.getElementById('tb-title');
  if (titleEl) titleEl.textContent = '🏆 ' + data.name;

  // Status badge
  const statusMap = {
    registering: { label: '✅ Inscrições abertas', color: 'var(--tg-green,#4caf50)' },
    active: { label: '🔴 Em andamento', color: '#e94560' },
    completed: { label: '🏆 Encerrado', color: 'var(--tg-gold,#c8a84b)' },
    cancelled: { label: '❌ Cancelado', color: 'var(--txt3)' },
  };
  const st = statusMap[data.status] || { label: data.status, color: 'var(--txt3)' };
  const statusEl = document.getElementById('tb-status');
  if (statusEl) {
    statusEl.textContent = st.label;
    statusEl.style.color = st.color;
  }

  // Prize
  const prizeEl = document.getElementById('tb-prize');
  if (prizeEl) prizeEl.textContent = data.prize ? '🏆 Prêmio: ' + data.prize : '';

  // Round info
  const roundEl = document.getElementById('tb-round-info');
  if (roundEl && data.rounds && data.rounds.length > 0) {
    roundEl.textContent = 'Rodada ' + (data.currentRoundIndex + 1) + ' de ' + data.totalRounds;
  }

  // Champion
  const champEl = document.getElementById('tb-champion');
  const champNameEl = document.getElementById('tb-champion-name');
  if (data.status === 'completed' && data.rounds && data.rounds.length > 0) {
    const lastRound = data.rounds[data.rounds.length - 1];
    const finalMatch = lastRound && lastRound[0];
    if (finalMatch && finalMatch.winnerName) {
      if (champEl) champEl.style.display = 'block';
      if (champNameEl) champNameEl.textContent = finalMatch.winnerName;
      // Vice-campeão: o outro finalista (na final não há folga, mas protege o caso sem adversário).
      const viceEl = document.getElementById('tb-vice');
      const viceNameEl = document.getElementById('tb-vice-name');
      const viceName = finalMatch.winnerId && finalMatch.winnerId === finalMatch.p1UserId ? finalMatch.p2Name : finalMatch.p1Name;
      if (viceEl) viceEl.style.display = viceName ? 'block' : 'none';
      if (viceNameEl) viceNameEl.textContent = viceName || '';
    }
  } else {
    if (champEl) champEl.style.display = 'none';
  }

  // Bracket tree
  const bracketEl = document.getElementById('tb-bracket');
  if (!bracketEl) return;

  if (!data.rounds || data.rounds.length === 0) {
    if (data.status === 'registering') {
      const pct = Math.round((data.players.length / data.maxPlayers) * 100);
      bracketEl.innerHTML = `
        <div style="text-align:center;color:var(--txt3);padding:2rem 1rem;width:100%">
          <div style="font-size:2.5rem;margin-bottom:.5rem">⏳</div>
          <div style="font-weight:700;font-size:.9rem;margin-bottom:.3rem">Aguardando jogadores</div>
          <div style="font-size:.75rem;margin-bottom:.8rem">${data.players.length}/${data.maxPlayers} inscritos</div>
          <div style="background:rgba(200,168,75,.15);border-radius:4px;height:8px;width:200px;margin:0 auto;overflow:hidden">
            <div style="height:100%;width:${pct}%;background:var(--tg-gold,#c8a84b);transition:width .4s"></div>
          </div>
          <div style="font-size:.65rem;color:var(--txt3);margin-top:.5rem">O torneio inicia quando todos os jogadores se inscreverem</div>
          ${data.players.length > 0 ? `<div style="margin-top:.8rem;font-size:.65rem;color:var(--txt2)">👥 ${escapeRoomText(data.players.map(p => p.userName).join(', '))}</div>` : ''}
        </div>
      `;
    } else {
      bracketEl.innerHTML = '<div style="text-align:center;color:var(--txt3);padding:2rem">Chave ainda não gerada.</div>';
    }
    return;
  }

  const getRoundName = (i, total) => ['Final', 'Semifinal', 'Quartas', 'Oitavas'][total - 1 - i] || 'Rodada ' + (i + 1);
  // As rodadas nascem uma a uma: em andamento, o nome sai do total previsto no sorteio, não das que já existem.
  const totalRounds = Math.max(data.rounds.length, data.status === 'active' ? Number(data.totalRounds) || 0 : 0);

  // A tela é escura nos dois temas; o fundo do tema claro deixava o texto claro sobre branco.
  const cardBg = '#251a0e', cardInk = '#f0e0c0', cardSoft = '#c9ab78', cardLine = 'rgba(200,168,75,.28)';
  const cardWidth = 184;
  const oneLine = 'white-space:nowrap;overflow:hidden;text-overflow:ellipsis;'; // a altura do cartão é fixa
  const matchHeight = 78;  // px per match card (dois nomes e a linha do W.O.)
  const matchGap = 12;     // px gap between matches
  const roundPad = 24;     // top padding per round

  bracketEl.innerHTML = data.rounds.map((round, ri) => {
    const isCurrentRound = ri === data.currentRoundIndex && data.status === 'active';
    const roundName = getRoundName(ri, totalRounds);

    // Vertical spacing: matches in later rounds are spaced further apart
    const spacingFactor = Math.pow(2, ri);
    const matchSpacing = (matchHeight + matchGap) * spacingFactor;
    const topOffset = ((matchHeight + matchGap) * spacingFactor - matchHeight) / 2;

    const matchCards = round.map((match, mi) => {
      const top = roundPad + topOffset + mi * matchSpacing;
      const isDone = match.status === 'done' || match.winnerId;
      const isBye = match.status === 'bye' || match.p2UserId === null || match.p2UserId === 0; // null = new sentinel, 0 = legacy fallback
      const isPlaying = match.status === 'playing';

      const borderColor = isDone ? 'rgba(200,168,75,.5)'
        : isPlaying ? '#e94560'
        : isCurrentRound ? 'rgba(200,168,75,.3)'
        : cardLine;

      const p1Won = isDone && match.winnerId === match.p1UserId;
      const p2Won = isDone && match.winnerId === match.p2UserId;

      const wonStyle = 'font-weight:800;color:var(--tg-gold,#c8a84b);';
      const lostStyle = `color:${cardSoft};text-decoration:line-through;`;
      const p1Style = p1Won ? wonStyle : isDone ? lostStyle : 'font-weight:600;';
      const p2Style = p2Won ? wonStyle : isDone ? lostStyle : 'font-weight:600;';

      // W.O. sem nenhuma partida: "0 a 0" ao lado dos nomes só confunde.
      const isWalkover = isDone && match.decisionReason === 'walkover';
      const seriesWins = isWalkover && !(match.games || []).length ? null : tournamentSeriesWins(match);
      const seriesBadge = (wins) => seriesWins
        ? `<span style="flex:none;font-size:.6rem;font-weight:800;color:var(--tg-gold,#c8a84b);margin-left:.35rem">${wins}</span>`
        : '';
      const scoreStr = isDone && match.scoreP1 !== undefined
        ? `<span style="flex:none;font-size:.55rem;font-weight:800;color:${cardSoft};margin-left:.3rem">${match.scoreP1}×${match.scoreP2}</span>`
        : '';
      // Só o nome encolhe (reticências): o placar fica fora dele e nunca é cortado.
      const side = (name, won, nameStyle, wins, line) => `<div title="${escapeRoomText(name)}" style="display:flex;align-items:baseline;padding:.35rem .5rem;font-size:.7rem;${line}">
             <span style="min-width:0;${oneLine}${nameStyle}">${won ? '🏆 ' : ''}${escapeRoomText(name)}</span>${won ? scoreStr : ''}${seriesBadge(wins)}
           </div>`;

      const playingBadge = isPlaying
        ? `<div style="position:absolute;top:-6px;right:6px;background:#e94560;color:#fff;font-size:.5rem;font-weight:700;padding:1px 5px;border-radius:4px;animation:pulse 1s infinite">🔴 AO VIVO</div>`
        : '';

      const byeContent = isBye
        ? `<div title="${escapeRoomText(match.p1Name)}" style="padding:.35rem .5rem;font-size:.7rem;${oneLine}${p1Style}">${escapeRoomText(match.p1Name)}</div>
           <div style="padding:.35rem .5rem;font-size:.7rem;color:${cardSoft};font-style:italic">Folga: avança direto</div>`
        : side(match.p1Name, p1Won, p1Style, seriesWins && seriesWins.p1, `border-bottom:1px solid ${cardLine}`)
          + side(match.p2Name, p2Won, p2Style, seriesWins && seriesWins.p2, '');

      const walkoverNote = isWalkover
        ? `<div style="padding:.15rem .5rem;font-size:.55rem;font-weight:700;color:${cardSoft};border-top:1px solid ${cardLine}">Classificado por W.O. (ausência)</div>`
        : '';

      return `<div style="position:absolute;left:0;top:${top}px;width:${cardWidth}px;background:${cardBg};color:${cardInk};border:1.5px solid ${borderColor};border-radius:var(--r2);overflow:hidden">
        ${playingBadge}
        ${byeContent}
        ${walkoverNote}
      </div>`;
    }).join('');

    // Total height of this column
    const colHeight = roundPad * 2 + round.length * matchSpacing - matchGap + topOffset;

    return `
      <div style="flex-shrink:0;display:flex;flex-direction:column;align-items:center;gap:0">
        <!-- Round header -->
        <div style="font-size:.65rem;font-weight:700;color:${isCurrentRound ? '#e94560' : 'var(--txt3)'};text-transform:uppercase;letter-spacing:.05em;padding:.3rem .5rem;background:${isCurrentRound ? 'rgba(233,69,96,.1)' : 'transparent'};border-radius:4px;margin-bottom:.5rem;white-space:nowrap">
          ${isCurrentRound ? '🔴 ' : ''}${roundName}
        </div>
        <!-- Match cards column -->
        <div style="position:relative;width:${cardWidth}px;height:${colHeight}px">
          ${matchCards}
        </div>
      </div>
    `;
  }).join('');
  renderTournamentWalkoverControls(data, bracketEl);
}

// W.O. por ausência: só o organizador, só na rodada atual, só para confronto sem vencedor.
// O servidor confere de novo e recusa se a partida já começou.
function renderTournamentWalkoverControls(data, bracketEl) {
  let box = document.getElementById('tb-walkover');
  if (!box) {
    box = document.createElement('div');
    box.id = 'tb-walkover';
    box.style.cssText = 'margin-top:.8rem';
    bracketEl.insertAdjacentElement('afterend', box);
  }
  const isOrganizer = Number(window.localUser?.id) === Number(data.creatorId);
  const round = (data.rounds || [])[data.currentRoundIndex] || [];
  const open = round.filter(m => m.p2UserId && !m.winnerId);
  if (!isOrganizer || data.status !== 'active' || !open.length) { box.innerHTML = ''; return; }
  const btn = (m, userId, name) => `<button type="button" data-name="${escapeRoomText(name)}" data-room="${escapeRoomText(m.roomCode || '')}" onclick="declareTournamentWalkover(${Number(data.id)},${Number(userId)},this.dataset.name,this.dataset.room)" style="background:transparent;border:1px solid rgba(255,190,80,.6);color:#ffbe50;padding:.3rem .6rem;border-radius:var(--r);font-size:.62rem;font-weight:700;cursor:pointer">Vitória de ${escapeRoomText(name)}</button>`;
  box.innerHTML = `<div style="font-size:.72rem;font-weight:800;margin-bottom:.3rem">Organizador: vitória por ausência (W.O.)</div>
    <div style="font-size:.62rem;color:var(--txt3);margin-bottom:.4rem">Use só se o adversário não apareceu. Não funciona com a partida já começada.</div>
    ${open.map(m => `<div style="display:flex;flex-wrap:wrap;gap:.35rem;margin-bottom:.35rem">${btn(m, m.p1UserId, m.p1Name)}${btn(m, m.p2UserId, m.p2Name)}</div>`).join('')}`;
}

function declareTournamentWalkover(tournamentId, winnerUserId, winnerName, expectedRoomCode) {
  if (!expectedRoomCode) { toast('Atualize a chave: não sei de qual sala é esse confronto.', 'warn'); loadTournamentBracket(tournamentId); return; }
  if (!confirm('Dar a vitória por ausência (W.O.) a ' + winnerName + '? Isso não pode ser desfeito.')) return;
  waitForAuth(function() {
    sio.emit('declare_tournament_walkover', { tournamentId, winnerUserId, expectedRoomCode }, (res) => {
      if (res?.error) { toast(res.error, 'warn'); loadTournamentBracket(tournamentId); return; }
      toast('W.O. registrado. A chave foi atualizada.', 'info');
      loadTournamentBracket(tournamentId);
    });
  });
}

// ══════════════════════════════════════════════════════
//  ONLINE GAME SCREEN & RENDERING
// ══════════════════════════════════════════════════════

const SUIT_SYMBOLS = { Espadas: '🗡️', Bastos: '🪵', Copas: '🏆', Ouros: '🪙', espadas: '🗡️', bastos: '🪵', copas: '🏆', ouros: '🪙' };
const CARD_VALUES_DISPLAY = { 1:'A', 2:'2', 3:'3', 4:'4', 5:'5', 6:'6', 7:'7', 10:'S', 11:'C', 12:'R' };
window._ogResolvedTrick = window._ogResolvedTrick || null;
// Vazas já jogadas na mão atual, guardadas aqui conforme o servidor avisa cada uma.
// Cada vaza guarda o próprio número e as vazas anteriores como estavam: depois de
// recarregar, a 2ª continua sendo a 2ª. O histórico fica preso à mão: à sala, ao lugar
// na mesa, a quem é mão e à vira. Como quem é mão e a vira podem se repetir em outra
// mão, o histórico só sobrevive a uma retomada (reconexão ou sincronização) quando dá
// para confirmar que é a mesma mão: o placar não mudou (toda mão vale ao menos um ponto)
// e as vazas conferem com as do servidor. Na dúvida, o histórico é descartado; nunca se
// inventa vaza.
window._ogDoneTricks = (window._ogDoneTricks && !Array.isArray(window._ogDoneTricks)) ? window._ogDoneTricks : { key: '', tricks: [] };

function onlineTrickCardId(card) {
  return card ? `${card.rank}|${String(card.suit || '').toLowerCase()}` : '';
}

function onlineTrickHandKey(state) {
  if (!state) return '';
  return [state.roomCode || '', state.myRole || '', state.handMano || '', onlineTrickCardId(state.vira)].join('|');
}

function onlineTrickScore(state) {
  const score = state && state.score && typeof state.score === 'object' ? state.score : {};
  return Object.keys(score).sort().map(side => `${side}:${score[side]}`).join(',');
}

function onlineTrickStore(key) {
  let store = window._ogDoneTricks;
  if (!store || Array.isArray(store) || store.key !== key) {
    store = window._ogDoneTricks = { key, tricks: [], seen: null, gap: false };
  }
  return store;
}

// A conexão caiu: o que vier depois é uma retomada e precisa ser confirmado.
function markOnlineTrickGap() {
  const store = window._ogDoneTricks;
  if (store && !Array.isArray(store)) store.gap = true;
}

function resetOnlineTrickHistory() {
  window._ogDoneTricks = { key: '', tricks: [], seen: null, gap: false };
}

const sameRoundWinsPrefix = (a, b) => a.slice(0, Math.min(a.length, b.length)).every((result, index) => result === b[index]);

// Chamado a cada estado recebido do servidor, antes de desenhar a mesa.
function syncOnlineTrickHistory(state) {
  if (!state) return;
  const store = onlineTrickStore(onlineTrickHandKey(state));
  const roundWins = (Array.isArray(state.roundWins) ? state.roundWins : []).map(String);
  const score = onlineTrickScore(state);
  const recovering = Boolean(state.reconnected || state.synchronized || store.gap);
  if (!roundWins.length) {
    store.tricks = [];
  } else if (store.tricks.length) {
    // Ao vivo, cada mudança chega na ordem e o placar pode mudar dentro da mão (ao fim
    // dela). Numa retomada pode ter faltado estado no meio: só é a mesma mão se o placar
    // for o mesmo do último estado visto.
    const seen = store.seen;
    // Uma sincronização pode chegar adiantada em relação aos avisos ao vivo, já com a mão
    // encerrada: a última vaza e o ponto da mão vêm juntos, antes do aviso da vaza
    // (round_result). O placar mudou, mas é a mesma mão: as vazas do servidor continuam
    // as já vistas e a mesa está entre mãos (ou no fim da partida). As cartas de cada vaza
    // guardada ainda passam pela conferência de onlineTricksForState. Só vale com a conexão
    // de pé (sem queda nem reconexão), quando não dá para ter perdido uma mão inteira, e
    // com exatamente uma vaza a mais do que a já vista.
    const handJustEnded = (state.phase === 'between_hands' || state.phase === 'game_over')
      && !store.gap && !state.reconnected
      && Boolean(seen) && roundWins.length === seen.roundWins.length + 1;
    const sameHand = Boolean(seen) && sameRoundWinsPrefix(seen.roundWins, roundWins) && (!recovering || seen.score === score || handJustEnded);
    if (!sameHand) store.tricks = [];
  }
  store.seen = { roundWins, score };
  store.gap = false;
}

function rememberOnlineTrick(data, state) {
  if (!data || !Array.isArray(data.cards) || !data.cards.length) return null;
  const roundWins = Array.isArray(data.roundWins) ? data.roundWins.map(String) : [];
  const store = onlineTrickStore(onlineTrickHandKey(state || sioGameState));
  const number = roundWins.length || ((store.tricks[store.tricks.length - 1]?.number || 0) + 1);
  store.tricks = store.tricks.filter(trick => trick.number < number);
  store.tricks.push({
    number,
    before: roundWins.slice(0, number - 1).join(','),
    cards: data.cards, result: String(data.result), teamGame: Boolean(data.teamGame),
  });
  return store.tricks[store.tricks.length - 1];
}

// Vazas da mão atual que conferem com o estado do servidor. Uma vaza guardada precisa ter
// as vazas anteriores e o próprio resultado iguais aos do servidor, e nenhuma carta dela
// pode estar na mão, na vira ou numa vaza em andamento (num mesmo baralho as cartas não se
// repetem). Nas duplas, a última vaza ainda confere com a que o servidor manda. Se alguma
// vaza não confere, o histórico é de outra mão e é todo descartado.
function onlineTricksForState(state) {
  const roundWins = (state && Array.isArray(state.roundWins) ? state.roundWins : []).map(String);
  const store = onlineTrickStore(onlineTrickHandKey(state));
  if (!roundWins.length) { store.tricks = []; return []; }
  const taken = new Set([...(Array.isArray(state.myHand) ? state.myHand : []), state.vira].filter(Boolean).map(onlineTrickCardId));
  // Ao fim da mão a mesa ainda mostra a última vaza; no meio dela, a mesa é a vaza seguinte.
  if (state.phase !== 'between_hands' && state.phase !== 'game_over') {
    (Array.isArray(state.table) ? state.table : []).forEach(entry => taken.add(onlineTrickCardId(entry && entry.card)));
  }
  const last = state.lastTrick && Array.isArray(state.lastTrick.cards) ? state.lastTrick : null;
  const cardsOf = cards => cards.map(entry => onlineTrickCardId(entry && entry.card)).sort().join(',');
  const shown = store.tricks.filter(trick => trick.number <= roundWins.length);
  const consistent = shown.every(trick =>
    trick.before === roundWins.slice(0, trick.number - 1).join(',')
    && trick.result === roundWins[trick.number - 1]
    && trick.cards.every(entry => !taken.has(onlineTrickCardId(entry && entry.card)))
    && (!last || trick.number !== roundWins.length || (String(last.result) === trick.result && cardsOf(last.cards) === cardsOf(trick.cards))));
  if (!consistent) { store.tricks = []; return []; }
  return shown.sort((a, b) => a.number - b.number);
}

// Vazas já jogadas lado a lado, pequenas, com a carta vencedora marcada.
function renderOnlineDoneTricks(state, teamState) {
  const target = document.getElementById(teamState ? 'og-won-team' : 'og-won');
  const other = document.getElementById(teamState ? 'og-won' : 'og-won-team');
  if (other) { other.replaceChildren(); delete other.dataset.key; }
  const tricks = onlineTricksForState(teamState || state);
  if (!target) return;
  const key = JSON.stringify([teamState ? 'team' : 'duo', onlineTrickHandKey(teamState || state), tricks]);
  if (target.dataset.key === key) return;
  target.dataset.key = key;
  const nameOf = role => {
    if (teamState) return teamState.participants?.find(p => p.role === role)?.userName || '';
    return role === state.myRole ? 'Tu' : (state.opponentName || 'Adversário');
  };
  target.replaceChildren(...tricks.map(trick => {
    const box = document.createElement('div'); box.className = 'g2-trick';
    const pair = document.createElement('div'); pair.className = 'g2-pair';
    let entries = trick.cards;
    if (teamState) {
      // Nas duplas, só a carta que levou a vaza.
      const winners = trick.cards.filter(entry => entry.team === trick.result);
      entries = winners.length ? [winners.reduce((best, entry) => ((entry.card?.tv ?? 0) > (best.card?.tv ?? 0) ? entry : best))] : [];
    } else {
      entries = [...trick.cards].sort((a, b) => (a.player === state.myRole ? -1 : b.player === state.myRole ? 1 : 0));
    }
    entries.forEach(entry => {
      const mini = document.createElement('div');
      const won = teamState ? true : entry.player === trick.result;
      mini.className = 'g2-mini' + (won ? ' win' : '');
      const card = document.createElement('div'); card.className = 'tc';
      if (entry.card) renderReadableCard(card, entry.card, true);
      const label = document.createElement('span'); label.className = 'g2-mini-lbl'; label.textContent = nameOf(entry.player);
      mini.append(card, label);
      pair.appendChild(mini);
    });
    const myTeam = teamState ? teamState.team : state.myRole;
    const who = trick.result === 'draw' ? 'empate' : trick.result === myTeam ? (teamState ? 'nossa' : 'tua') : (teamState ? 'deles' : (state.opponentName || 'Adversário'));
    const tag = document.createElement('div'); tag.className = 'g2-trick-tag'; tag.textContent = `${trick.number}ª vaza: ${who}`;
    box.append(pair, tag);
    return box;
  }));
}
window._ogResolvedTrickTimer = window._ogResolvedTrickTimer || null;

function clearOnlineResolvedTrick() {
  if (window._ogResolvedTrickTimer) clearTimeout(window._ogResolvedTrickTimer);
  window._ogResolvedTrickTimer = null;
  window._ogResolvedTrick = null;
}

function showOnlineResolvedTrick(data) {
  if (!data || !Array.isArray(data.cards) || data.cards.length < 2) return;
  clearOnlineResolvedTrick();
  window._ogResolvedTrick = { cards: data.cards, result: data.result };
  if (sioGameState) renderOnlineGame(sioGameState);
  window._ogResolvedTrickTimer = setTimeout(function() {
    clearOnlineResolvedTrick();
    if (sioGameState) renderOnlineGame(sioGameState);
  }, 1850);
}

const ONLINE_GAME_AVATARS = [
  { id: 'brabao-apartamento', src: '/manus-storage/brabao-apartamento_bc25f853.png', label: 'Brabão de Apartamento' },
  { id: 'gaucho-apartamento', src: '/manus-storage/gaucho-apartamento_3a16a879.png', label: 'Gaúcho de Apartamento' },
  { id: 'gaucho-diferente', src: '/manus-storage/gaucho-diferente_28715407.png', label: 'Gaúcho Diferente' },
  { id: 'gaucho-colorido', src: '/manus-storage/gaucho-colorido_bad96dcc.png', label: 'Gaúcho Colorido' },
  { id: 'prenda-campo', src: '/manus-storage/prenda-campo_c275a75c.png', label: 'Prenda do Campo' },
  { id: 'debochada', src: '/manus-storage/debochada_e2217d75.png', label: 'Debochada' },
  { id: 'truqueiro', src: '/manus-storage/truqueiro_524cf267.png', label: 'Truqueiro' },
  { id: 'gaiteira', src: '/manus-storage/gaiteira_f4a9fc88.png', label: 'Gaiteira' },
  { id: 'churrasqueiro', src: '/manus-storage/churrasqueiro_052a93c8.png', label: 'Churrasqueiro' },
];

function onlineAvatarSeed(value) {
  let hash = 2166136261;
  const text = String(value || 'truco-meu-galo');
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return Math.abs(hash >>> 0);
}

function getOnlineAvatarForRole(roomCode, role) {
  const firstIndex = onlineAvatarSeed(roomCode) % ONLINE_GAME_AVATARS.length;
  const secondIndex = (firstIndex + 1) % ONLINE_GAME_AVATARS.length;
  return ONLINE_GAME_AVATARS[role === 'p2' ? secondIndex : firstIndex];
}

function renderOnlinePlayerAvatar(element, avatar, presence, playerName) {
  if (!element || !avatar) return;
  const normalizedPresence = ['online', 'reconnecting', 'offline'].includes(presence) ? presence : 'online';
  element.setAttribute('aria-label', `${playerName}: ${normalizedPresence === 'online' ? 'on-line' : normalizedPresence === 'reconnecting' ? 'reconectando' : 'desconectado'}`);
  element.innerHTML = `<img class="og-avatar-media" src="${avatar.src}" alt="Avatar ${avatar.label}"><span class="og-presence ${normalizedPresence}" aria-hidden="true"></span>`;
}

// Enquanto as cartas chegam à mesa (distribuição lenta), jogar e cantar esperam. Responder a um canto não espera:
// um canto muda a fase da mesa e isso cancela a distribuição (fxOnlineUntouched). Correr também não espera: no 1×1
// (decisão do Will, 14/12; fold_hand vai direto pelo botão) e nas duplas e trios (qualquer um, a qualquer hora, PR #59).
const FX_DEAL_LOCKED_ACTIONS = ['play_card', 'call_truco', 'call_envido', 'call_flor'];
function onlineDealBlocks(type) {
  if (typeof fxDealLocked !== 'function' || !FX_DEAL_LOCKED_ACTIONS.includes(type)) return false;
  if (type === 'call_flor' && sioGameState?.canFlorAnswer === true) return false; // Flor como resposta
  return fxDealLocked();
}
function emitOnlineGameplayAction(type, payload, callback) {
  if (onlineDealBlocks(type)) {
    if (typeof callback === 'function') callback({ error: 'Espere as cartas chegarem à mesa.' });
    return;
  }
  if (sioGameState?.isTeamGame) {
    if (type === 'play_card') return sio.emit('team_play_card', payload, callback);
    return sio.emit('team_action', { type, ...payload }, callback);
  }
  return sio.emit(type, payload, callback);
}

function renderTeamSeats(state) {
  const board = document.getElementById('og-team-board');
  const game = document.getElementById('online-game');
  board.hidden = !state;
  game.classList.toggle('team-mode', Boolean(state));
  // O relógio da jogada mora no assento da vez nas duplas; volta pro lugar antes de redesenhar.
  const turnTimer = document.getElementById('og-turn-timer');
  if (turnTimer && board.contains(turnTimer)) game.insertBefore(turnTimer, game.querySelector('.og-opp-strip'));
  if (!state) {
    delete board.dataset.rendered;
    return;
  }

  const seats = document.getElementById('og-team-seats');
  const resultLabel = document.getElementById('og-team-result');
  const vira = document.getElementById('og-team-vira');
  const activeSeat = ['playing', 'truco_neg', 'envido_neg', 'flor_neg'].includes(state.phase) ? state.turn : null;
  const latestResult = state.lastTrick?.result ?? state.roundWins?.at(-1);
  // Com a mão encerrada (inclusive quando alguém corre do Truco no meio de uma nova vaza),
  // a mesa volta a mostrar a última vaza concluída, com o destaque na carta vencedora.
  const handClosed = ['between_hands', 'game_over'].includes(state.phase);
  const lastTrickCards = state.lastTrick?.cards || [];
  const showLastTrick = state.roundWins.length > 0 && lastTrickCards.length > 0 && (!state.table.length || handClosed);
  const played = showLastTrick ? lastTrickCards : state.table;
  const cards = new Map(played.map(entry => [entry.player, entry.card]));
  const participants = [...state.participants].sort((a, b) => a.seat - b.seat);
  const winner = participants.find(player => player.role === state.lastTrick?.winningPlayer);
  const boardKey = JSON.stringify([state.roomCode, state.myRole, activeSeat, state.handMano, played, state.cardCounts, participants, state.vira, latestResult, winner?.role, showLastTrick]);
  if (board.dataset.rendered === boardKey) return;
  board.dataset.rendered = boardKey;
  // A vira não aparece na mesa (ver o comentário "── Vira ──" da mesa 1×1).
  vira.textContent = '';

  seats.dataset.teamSize = String(state.teamSize);
  // Tu embaixo; os outros em volta da mesa, na ordem em que jogam (o próximo à tua direita).
  const me = participants.find(player => player.role === state.myRole);
  const total = participants.length;
  const positions = total === 4 ? ['bottom', 'right', 'top', 'left'] : ['bottom', 'right', 'top-right', 'top', 'top-left', 'left'];
  seats.replaceChildren(...participants.map(player => {
    const seat = document.createElement('article');
    seat.className = 'og-seat';
    seat.dataset.seat = player.role;
    seat.dataset.team = player.team;
    const offset = me ? ((player.seat - me.seat) % total + total) % total : 0;
    seat.dataset.pos = positions[offset] || 'top';
    seat.classList.toggle('is-me', player.role === state.myRole);
    seat.classList.toggle('is-partner', player.role !== state.myRole && player.team === state.team);
    seat.classList.toggle('is-current', player.role === activeSeat);
    if (player.role === activeSeat) seat.setAttribute('aria-current', 'true');

    const avatar = document.createElement('div');
    avatar.className = 'og-seat-avatar';
    avatar.setAttribute('aria-hidden', 'true');
    avatar.textContent = (player.userName || '?').trim().charAt(0).toUpperCase();
    if (player.role === state.handMano) {
      const mao = document.createElement('span');
      mao.className = 'og-seat-mao';
      mao.textContent = 'mão';
      avatar.appendChild(mao);
    }
    const label = document.createElement('div');
    label.className = 'og-seat-label';
    label.textContent = player.role === state.myRole ? 'Tu'
      : player.team === state.team ? 'teu parceiro' : `Equipe ${player.team}`;
    const name = document.createElement('strong');
    name.className = 'og-seat-name';
    name.textContent = player.userName;
    name.title = player.userName;
    // O selo "mão" fica no avatar, que o leitor de tela pula; o nome diz quem é mão e quem joga.
    const spoken = [player.role === state.handMano ? 'é a mão' : '', player.role === activeSeat ? 'na vez' : ''].filter(Boolean);
    if (spoken.length) {
      const extra = document.createElement('span');
      extra.className = 'og-sr-only';
      extra.textContent = ', ' + spoken.join(', ');
      name.appendChild(extra);
    }
    const slot = document.createElement('div');
    slot.className = 'og-seat-card';
    const card = cards.get(player.role);
    if (card) {
      slot.classList.add('tc');
      slot.classList.toggle('og-winning-card', showLastTrick && player.role === winner?.role);
      renderReadableCard(slot, card, true);
    } else if (player.role !== state.myRole && state.cardCounts[player.role] > 0) {
      // Verso igual ao das outras mesas: uma carta virada para cada carta na mão.
      slot.classList.add('og-seat-backs');
      slot.setAttribute('aria-label', `${state.cardCounts[player.role]} ${state.cardCounts[player.role] === 1 ? 'carta' : 'cartas'} na mão`);
      for (let i = 0; i < state.cardCounts[player.role]; i++) {
        const back = document.createElement('div');
        back.className = 'ai-bk';
        const img = document.createElement('img');
        img.src = CARD_BACK;
        img.alt = '';
        back.appendChild(img);
        slot.appendChild(back);
      }
    }
    seat.append(avatar, name, label, slot);
    return seat;
  }));

  const message = latestResult === 'draw' ? 'Última vaza empatada' :
    latestResult ? `Equipe ${latestResult} ganhou a última vaza${winner ? ` com ${winner.userName}` : ''}` : '';
  if (resultLabel.textContent !== message) resultLabel.textContent = message;
}

function normalizeTeamStateForTable(state) {
  const myTeam = state.team;
  const opponentTeam = myTeam === 'A' ? 'B' : 'A';
  // Cada um só sabe da própria flor (W9, 06/12): o Envido só some para quem tem flor.
  const hasOwnFlor = Boolean(state.hasFlor?.[state.myRole]);
  const isMyTurn = state.turn === state.myRole && state.phase === 'playing';
  // Envido e Flor até a PRÓPRIA primeira carta (pedido de 2026-12-14), como canTeamPlayerSing no servidor.
  const ownSingOpen = !(state.roundWins || []).length && !state.playedFirst?.[state.myRole];
  return {
    ...state,
    score: { p1: state.score?.[myTeam] || 0, p2: state.score?.[opponentTeam] || 0 },
    myRole: 'p1',
    currentPlayer: isMyTurn ? 'p1' : 'p2',
    myName: `Equipe ${myTeam}`,
    opponentName: `Equipe ${opponentTeam}`,
    roundWins: (state.roundWins || []).map(result => result === myTeam ? 'p1' : result === opponentTeam ? 'p2' : result),
    canTruco: isMyTurn && state.trucoLevel < 4 && (!state.lastTrucoCaller || state.teams?.[state.lastTrucoCaller] !== myTeam),
    // Mesmas condições do motor (callTeamEnvido / callTeamFlor): antes de qualquer jogador jogar a 1ª carta,
    // sem envido ou flor resolvidos; o envido só sem flor própria; a flor só de quem a tem e uma vez.
    // Truco aceito fecha o Envido (nível >= 2 com a mão em jogo); com o 1º Truco da equipe adversária pendente, qualquer
    // um da equipe que responde pode pedi-lo antes de responder (Will, 16/12).
    canEnvido: (isMyTurn && !state.envidoResolved && ownSingOpen && !hasOwnFlor && !(state.trucoLevel >= 2))
      || (state.phase === 'truco_neg' && state.trucoLevel === 2 && state.trucoCaller && state.teams?.[state.trucoCaller] !== myTeam
        && !state.envidoResolved && ownSingOpen && !hasOwnFlor),
    canFlor: isMyTurn && Boolean(state.hasFlor?.[state.turn]) && !state.envidoResolved && ownSingOpen && !(state.florChain || []).length,
    canFlorAnswer: onlineCanAnswerFlor(state),
  };
}

// Nome da jogada em cima e o que ela vale embaixo, igual à mesa contra o computador.
function setOnlineBtnLabel(button, title, sub) {
  const t = document.createElement('span'); t.className = 'sb-t'; t.textContent = title;
  const s = document.createElement('span'); s.className = 'sb-s'; s.textContent = sub;
  button.replaceChildren(t, s);
  button.setAttribute('aria-label', `${title}, ${sub}`);
}

// Identidade da mão online (o protocolo não tem número da mão): mesa, quem é o mão e a vira. O mão alterna a cada mão,
// então duas mãos seguidas da mesma mesa nunca têm a mesma identidade; outra mesa ou partida também muda.
function onlineHandRef(serverState) {
  const s = serverState || {};
  const vira = s.vira ? (s.vira.id || String(s.vira.rank) + String(s.vira.suit)) : '';
  return [String(s.roomCode || ''), String(s.handMano || s.mano || ''), vira].join('|');
}
// Identidade da negociação em andamento: a mão (mesa, mão e vira) mais o que está pedido (fase, quem pediu, cadeia).
// O retorno atrasado de uma resposta só mexe na tela se a negociação ainda for a mesma (P3-070-R2-02).
function onlineNegotiationKey(serverState) {
  const s = serverState || {};
  return JSON.stringify([onlineHandRef(s), s.phase || '', s.trucoCaller || null, s.trucoLevel || null,
    s.envidoCaller || null, s.envidoChain || [], s.florCaller || null, s.florChain || []]);
}
// Contexto de uma resposta enviada pela barra (navegação, conta, sala e mão): o retorno só age se continuar o mesmo.
function onlineAnswerContext() {
  return { gen: onlineNavigationGen, uid: currentSocketUserId(), room: sioRoom ? String(sioRoom) : null, hand: onlineHandRef(sioGameState) };
}
function onlineAnswerContextValid(ctx) {
  return Boolean(ctx) && ctx.gen === onlineNavigationGen && ctx.uid === currentSocketUserId()
    && ctx.room === (sioRoom ? String(sioRoom) : null) && ctx.hand === onlineHandRef(sioGameState);
}
// A mão do jogador na mesa online. Também é chamada sozinha pelo botão Organizar, sem redesenhar a partida.
function renderOnlineMyHand(state, isMyTurn, serverState) {
  const handEl = document.getElementById('og-my-hand');
  if (!handEl) return;
  ONLINE_HAND_CTX = { state, isMyTurn, serverState };
  const ref = onlineHandRef(serverState || state);
  // Ordem na tela: a que o jogador escolheu em "Organizar" (só visual; o servidor continua recebendo o id da carta).
  const shownHand = state.myHand ? handOrgSorted(state.myHand, HAND_ORG_ON, ref) : null;
  // Jogada enviada e ainda sem resposta: as cartas ficam travadas, aconteça o que acontecer na tela, até a mão mudar
  // (carta saiu), a mesa/mão mudar ou o servidor recusar.
  if (ONLINE_PLAY_LOCK && (ONLINE_PLAY_LOCK.ref !== ref || !shownHand || shownHand.length !== ONLINE_PLAY_LOCK.size)) ONLINE_PLAY_LOCK = null;
  const locked = !!ONLINE_PLAY_LOCK;
  const orgOn = HAND_ORG_ON.on && !!shownHand && shownHand.length > 1;
  // Preserve os alvos de toque quando o servidor repete a mesma mão e vez.
  // A identidade da mão (ref) entra na chave: duas mãos com as mesmas cartas na mesma ordem não reaproveitam os toques da anterior.
  const handKey = JSON.stringify([ref, isMyTurn, locked, orgOn, orgOn ? HAND_ORG_ON.sel : null, (shownHand || []).map(card => card.id)]);
  const orgBtn = handOrgEnsureButton('og-hhint', handOrgOnlineToggle, HAND_ORG_ON);
  if (orgBtn) {
    orgBtn.hidden = !shownHand || shownHand.length < 2;
    // Com a jogada esperando a resposta do servidor, organizar fica parado (decisão de produto).
    orgBtn.disabled = locked;
  }
  const orgHint = document.getElementById('og-hhint');
  if (orgHint) orgHint.textContent = orgOn ? (HAND_ORG_ON.sel ? 'Toque em outra carta para trocar' : isMyTurn ? 'Sua vez: toque em Pronto para jogar' : 'Toque numa carta para escolher') : '';
  if (handEl.dataset.handKey === handKey) return;
  const focusId = handOrgFocusId(handEl);
  handEl.dataset.handKey = handKey;
  handEl.innerHTML = '';
  if (shownHand) {
    shownHand.forEach(card => {
      const d = document.createElement('div');
      d.dataset.cardId = card.id;
      const isManilha = typeof isMan === 'function' ? isMan(card.rank, card.suit) : false;
      const playable = isMyTurn && !locked;
      d.className = 'hc' + (playable || orgOn ? '' : ' dis') + (isManilha ? ' man' : '');
      d.title = card.rank + ' de ' + card.suit;
      d.setAttribute('aria-label', card.rank + ' de ' + card.suit + (isManilha ? ' (manilha)' : ''));
      renderReadableCard(d, card);
      if (orgOn) { handOrgMark(d, card, HAND_ORG_ON); bindPlayableCard(d, true, () => handOrgOnlinePick(card)); handEl.appendChild(d); return; }
      bindPlayableCard(d, playable, () => {
        if (ONLINE_PLAY_LOCK) return;
        // Lock UI: disable all cards until server ACK (a trava vale também se a mão for redesenhada, organizada, etc.)
        // Cada tentativa tem o próprio objeto de trava: uma resposta antiga só solta a trava que ela mesma criou.
        const actionLock = { cardId: card.id, size: shownHand.length, ref, lost: false, resync: false };
        ONLINE_PLAY_LOCK = actionLock;
        const allCards = handEl.querySelectorAll('.hc');
        allCards.forEach(c => { c.classList.add('dis'); bindPlayableCard(c, false); });
        emitOnlineGameplayAction('play_card', { cardId: card.id }, (res) => {
          // Resposta de uma tentativa que já não é a atual (mão nova, trava solta por outro caminho, sessão encerrada):
          // sem aviso, sem sincronização e sem mexer na trava de agora. O estado do servidor já cuida do resto.
          if (ONLINE_PLAY_LOCK !== actionLock) return;
          if (res && res.error) {
            toast(res.error, 'warn');
            ONLINE_PLAY_LOCK = null;
            // Re-render to restore clickability on error
            delete handEl.dataset.handKey;
            renderOnlineGame(sioGameState);
            return;
          }
          // On success, server will emit new game_state which re-renders
          syncOnlineStateNow();
        });
        handOrgOnlineRefresh(); // a trava já vale: cartas e botão Organizar desabilitados na hora
      });
      handEl.appendChild(d);
    });
  }
  handOrgRestoreFocus(handEl, focusId);
}
function renderOnlineGame(state) {
  const serverState = state; // antes da adaptação das duplas (placar A/B virado em p1/p2): a identidade da mão usa este
  // Fim da mão com vencedor: as cartas de quem prova os pontos (uma vez por mão).
  showOnlineShowdown(state);
  const teamState = state.isTeamGame ? state : null;
  renderTeamSeats(teamState);
  renderOnlineDoneTricks(state, teamState);
  if (teamState) state = normalizeTeamStateForTable(state);
  // ── Computed flags (must be first) ──
  const isMyTurn = state.currentPlayer === state.myRole && state.phase === 'playing';
  const iAmMao = teamState ? teamState.handMano === teamState.myRole : state.handMano === state.myRole;
  // ── Scores ──
  const myScoreEl = document.getElementById('og-score-me');
  const oppScoreEl = document.getElementById('og-score-opp');
  const myScore = state.myRole === 'p1' ? state.score.p1 : state.score.p2;
  const oppScore = state.myRole === 'p1' ? state.score.p2 : state.score.p1;
  if (myScoreEl.textContent !== String(myScore)) {
    myScoreEl.textContent = myScore;
    myScoreEl.classList.remove('bump');
    void myScoreEl.offsetWidth;
    myScoreEl.classList.add('bump');
  }
  if (oppScoreEl.textContent !== String(oppScore)) {
    oppScoreEl.textContent = oppScore;
    oppScoreEl.classList.remove('bump');
    void oppScoreEl.offsetWidth;
    oppScoreEl.classList.add('bump');
  }
  // ── Names + crown (mão) ──
  const nameMe = document.getElementById('og-name-me');
  const nameOpp = document.getElementById('og-name-opp');
  const maoMe = document.getElementById('og-mao-me');
  const maoOpp = document.getElementById('og-mao-opp');
  nameMe.childNodes[0].textContent = state.myName || 'Você';
  nameOpp.childNodes[0].textContent = state.opponentName || 'Adversário';
  maoMe.textContent = iAmMao ? ' 👑' : '';
  maoMe.className = 'og-mao-icon' + (iAmMao ? ' active' : '');
  maoOpp.textContent = !iAmMao ? ' 👑' : '';
  maoOpp.className = 'og-mao-icon' + (!iAmMao ? ' active' : '');
  // ── Avatar active state (glows on current player's turn) ──
  const avatarMe = document.getElementById('og-avatar-me');
  const avatarOpp = document.getElementById('og-avatar-opp');
  if (avatarMe) avatarMe.className = 'og-hdr-avatar' + (isMyTurn ? ' active' : '');
  if (avatarOpp) avatarOpp.className = 'og-hdr-avatar opp' + (!isMyTurn && state.phase === 'playing' ? ' active' : '');
  renderOnlinePlayerAvatar(avatarMe, getOnlineAvatarForRole(state.roomCode, state.myRole), 'online', state.myName || 'Você');
  renderOnlinePlayerAvatar(avatarOpp, getOnlineAvatarForRole(state.roomCode, state.myRole === 'p1' ? 'p2' : 'p1'), window._ogOpponentPresence || 'online', state.opponentName || 'Adversário');
  // ── Turn Timer Bar ──
  const turnTimerEl = document.getElementById('og-turn-timer');
  const turnTimerBar = document.getElementById('og-turn-timer-bar');
  if (turnTimerEl && turnTimerBar) {
    const timedPhase = ['playing', 'truco_neg', 'envido_neg', 'flor_neg'].includes(state.phase);
    if (timedPhase && state.turnTimeoutMs) {
      turnTimerEl.style.display = 'block';
      // Reset and continue from the server-authoritative remaining time.
      if (window._ogTurnTimerInterval) clearInterval(window._ogTurnTimerInterval);
      const totalMs = state.turnTimeoutMs;
      const remainingMs = Math.min(totalMs, Math.max(0, state.turnTimeLeftMs ?? totalMs));
      const startTime = Date.now() - (totalMs - remainingMs);
      turnTimerBar.style.width = (remainingMs / totalMs * 100) + '%';
      turnTimerBar.classList.remove('urgent');
      window._ogTurnTimerInterval = setInterval(() => {
        const elapsed = Date.now() - startTime;
        const pct = Math.max(0, 100 - (elapsed / totalMs) * 100);
        turnTimerBar.style.width = pct + '%';
        if (pct < 25 && !turnTimerBar.classList.contains('urgent')) {
          turnTimerBar.classList.add('urgent');
        }
        if (pct <= 0) clearInterval(window._ogTurnTimerInterval);
      }, 200);
    } else {
      turnTimerEl.style.display = 'none';
      if (window._ogTurnTimerInterval) { clearInterval(window._ogTurnTimerInterval); window._ogTurnTimerInterval = null; }
    }
    // Nas duplas a barrinha fica embaixo do jogador da vez.
    const currentSeatEl = teamState ? document.querySelector('#og-team-seats .og-seat.is-current') : null;
    if (currentSeatEl && turnTimerEl.parentElement !== currentSeatEl) currentSeatEl.appendChild(turnTimerEl);
  }
  // ── Opponent name strip ──
  const oppNameStrip = document.getElementById('og-opp-name-strip');
  if (oppNameStrip) oppNameStrip.textContent = state.opponentName || 'Adversário';
  const oppTableLabel = document.getElementById('og-fz-opp-lbl');
  if (oppTableLabel) oppTableLabel.textContent = state.opponentName || 'Adversário';
  // ── Vira ──
  // O truco gaúcho daqui não usa vira: as manilhas são fixas (`trucoValue` em
  // shared/gameEngine.ts) e a carta que o motor separa no começo da mão não muda a força
  // de nenhuma outra. Por isso a mesa não mostra essa carta. O motor e o estado da mão
  // continuam iguais; só a tela deixa de exibir.
  const viraWrap = document.getElementById('og-vira-wrap');
  if (viraWrap) viraWrap.style.display = 'none';
  // ── Truco badge ──
  const trucoBadge = document.getElementById('og-truco-badge');
  if (trucoBadge) {
    const tLevel = state.trucoLevel || 1;
    if (tLevel > 1) {
      trucoBadge.style.display = 'inline-block';
      trucoBadge.textContent = tLevel === 2 ? 'TRUCO!' : tLevel === 3 ? 'RETRUCO!' : 'VALE 4!';
    } else {
      trucoBadge.style.display = 'none';
    }
  }
  // ── Round pips ──
  for (let i = 0; i < 3; i++) {
    const pip = document.getElementById('og-pip' + i);
    if (!pip) continue;
    const rw = state.roundWins[i];
    pip.className = 'pip';
    if (rw === state.myRole) pip.classList.add('won');
    else if (rw === 'draw') pip.classList.add('draw');
    else if (rw) pip.classList.add('lost');
  }
  // ── Phase indicator ──
  const phEl = document.getElementById('og-phase');
  const currentSeat = teamState?.participants.find(player => player.role === teamState.turn);
  phEl.textContent = isMyTurn ? '▶ Sua vez' : state.phase === 'playing'
    ? (currentSeat ? `Vez de ${currentSeat.userName}` : '⏳ Adversário pensa...')
    : ({ truco_neg: 'Pedido de Truco', envido_neg: 'Pedido de Envido', flor_neg: 'Pedido de Flor', between_hands: 'Próxima mão', game_over: 'Fim da partida' }[state.phase] || 'Aguardando');
  phEl.className = 'g-ph ' + (isMyTurn ? 'ph-play' : 'ph-wait');
  // ── Mano label ──
  const manoLabel = document.getElementById('og-mano-label');
  if (manoLabel) {
    manoLabel.style.display = iAmMao ? '' : 'none';
  }
  // ── My hand (using card images like AI game) ──
  renderOnlineMyHand(state, isMyTurn, serverState);
  // ── Opponent hand (face down, using CARD_BACK like AI game) ──
  const oppHandEl = document.getElementById('og-opp-hand');
  oppHandEl.innerHTML = '';
  for (let i = 0; i < (state.opponentCardCount || 0); i++) {
    const d = document.createElement('div');
    d.className = 'ai-bk';
    const img = document.createElement('img');
    img.src = CARD_BACK;
    img.alt = '';
    d.appendChild(img);
    oppHandEl.appendChild(d);
  }
  // Distribuição devagar, uma carta de cada vez (a mão nova dispara; a tela redesenhada mantém o ritmo).
  typeof fxOnlineDealCheck==='function'&&fxOnlineDealCheck(serverState);
  typeof fxDealApply==='function'&&fxDealApply();
  // ── Table cards (using card images like AI game) ──
  const tableMeEl = document.getElementById('og-table-me');
  const tableOppEl = document.getElementById('og-table-opp');
  tableMeEl.innerHTML = '';
  tableOppEl.innerHTML = '';
  const resolvedTrick = !teamState && (!state.table || state.table.length === 0) ? window._ogResolvedTrick : null;
  const tableCards = state.table && state.table.length ? state.table : (resolvedTrick ? resolvedTrick.cards : []);
  if (!teamState && tableCards) {
    tableCards.forEach(tc => {
      const isMe = tc.player === state.myRole;
      const d = document.createElement('div');
      d.className = 'tc';
      if (resolvedTrick && resolvedTrick.result !== 'draw') d.classList.add(tc.player === resolvedTrick.result ? 'trick-winner' : 'trick-loser');
      if (tc.card) renderReadableCard(d, tc.card, true);
      (isMe ? tableMeEl : tableOppEl).appendChild(d);
    });
  }
  const trickResultEl = document.getElementById('og-trick-result');
  if (trickResultEl) {
    if (resolvedTrick) {
      const isDraw = resolvedTrick.result === 'draw';
      const isMeWinner = resolvedTrick.result === state.myRole;
      trickResultEl.textContent = isDraw ? '⚖ Empate na vaza' : (isMeWinner ? '🏆 Você ganhou a vaza' : '🏆 Adversário ganhou a vaza');
      trickResultEl.className = 'og-trick-result ' + (isDraw ? 'draw' : (isMeWinner ? 'me' : 'opp'));
      trickResultEl.style.display = '';
    } else {
      trickResultEl.style.display = 'none';
    }
  }
  // ── Action buttons (Truco / Envido / Correr bar) ──
  const actionsEl = document.getElementById('og-actions');
  const showActions = !resolvedTrick && isMyTurn;
  // 1x1: Correr fica disponível na mão inteira (fase de jogada), também na vez do adversário: o pé pode correr antes
  // de a mão jogar (o servidor já aceita a desistência fora da vez). Equipes têm o próprio botão (teamFoldOpen).
  const showFoldOnly = !state.isTeamGame && !showActions && !resolvedTrick && state.phase === 'playing';
  // Pontos de envido (ou de flor) da tua mão, para o botão dizer "tens N".
  // (a mão original: as cartas na mão mais a que já está na mesa; depois da 1ª carta a mão tem só duas).
  // Do estado do servidor, antes de as duplas serem normalizadas (lá o assento vira p1 e a carta de outro entraria na conta).
  const myHandPts = onlineMyEnvidoPoints(serverState) ?? 0;
  const trucoCall = document.getElementById('m-online-truco');
  // Equipes: correr é de qualquer integrante, mesmo fora da vez, com a mão em jogo e também com um Truco esperando
  // resposta (botão Correr, mais abaixo). Com Envido ou Flor esperando resposta, não: o servidor manda canFold (PR #59,
  // achado do Codex). Quem responde ao Truco (o painel Quero / Não quero) usa só o "Não quero", que em equipes paga o
  // mesmo que o Correr (refuseTeamTruco = teamFoldPoints, P2-059-03 do GPT): sem segundo botão para ele. Sem canFold
  // (estado antigo), só com a mão em jogo.
  const teamFoldOpen = Boolean(state.isTeamGame) && !trucoCall
    && (typeof state.canFold === 'boolean' ? state.canFold : state.phase === 'playing');
  // Equipes: quem pode responder com Flor sem ser o assento da vez (o servidor decide por canFlorAnswer) não recebe o
  // painel do Truco/Envido; vê só o botão Flor. Vem do estado, então também volta depois de uma reconexão.
  const canFlorOnly = !trucoCall && !document.getElementById('m-online-envido') && onlineCanAnswerFlor(state)
    && (state.phase === 'truco_neg' || state.phase === 'envido_neg');
  // Will (16/12): com o 1º Truco da equipe adversária pendente, qualquer integrante elegível da equipe que responde
  // (sem Flor, sem ter jogado a própria carta: o servidor decide por canEnvido) vê o botão Envido, mesmo fora da vez pública.
  const envidoOnly = !trucoCall && !document.getElementById('m-online-envido') && Boolean(state.isTeamGame)
    && state.phase === 'truco_neg' && state.canEnvido === true;
  const florOnly = canFlorOnly || envidoOnly;
  const actionsKey = (trucoCall
    ? 'truco:' + trucoCall.dataset.level + ':' + (onlineCanAnswerFlor(state) ? 'flor' + myHandPts : '') + (state.canEnvido ? ':envido' + myHandPts : '')
      + (state.isTeamGame ? ':refuse' + state.foldPoints : '')
    : florOnly
      ? 'florOnly:' + state.phase + ':' + (canFlorOnly ? 'f' : '') + (envidoOnly ? 'e' : '') + ':' + myHandPts + ':' + onlineNegotiationKey(serverState)
        // Navegação, conta e sala também identificam a barra: mudou qualquer um, os controles antigos não são reaproveitados.
        + ':' + onlineNavigationGen + ':' + currentSocketUserId() + ':' + (sioRoom || '')
    : (showActions || teamFoldOpen)
      ? JSON.stringify([state.isTeamGame, showActions, state.trucoLevel, state.canTruco, state.canEnvido, state.canFlor, myHandPts, state.foldPoints])
    : showFoldOnly
      ? 'foldOnly:' + state.foldPoints
      : '') + (teamFoldOpen ? '|teamFold:' + state.foldPoints : '');
  // Updates with the same actions must preserve focus and the target of a tap.
  if (actionsEl.dataset.actionsKey === actionsKey) return;
  actionsEl.dataset.actionsKey = actionsKey;
  actionsEl.replaceChildren();
  if (trucoCall) {
    renderOnlineTrucoAnswer(actionsEl, Number(trucoCall.dataset.level), onlineCanAnswerFlor(state) ? myHandPts : null,
      state.isTeamGame ? state.foldPoints : null, state.canEnvido === true ? myHandPts : null);
  } else if (florOnly) {
    const flor = document.createElement('button');
    flor.type = 'button';
    flor.className = 'sb sb-flor';
    flor.id = 'og-flor-only';
    setOnlineBtnLabel(flor, 'Flor', 'tens ' + myHandPts);
    // Flor e Não quero (Envido) travam juntos enquanto uma das respostas está a caminho, e o retorno fica preso à
    // negociação que originou o clique: um ACK atrasado não reabilita botões nem mostra erro numa negociação nova.
    const negotiation = onlineNegotiationKey(serverState);
    const answerBtns = canFlorOnly ? [flor] : [];
    const lockAnswers = locked => answerBtns.forEach(button => { button.disabled = locked; });
    const sameNegotiation = () => onlineNegotiationKey(sioGameState) === negotiation;
    // O retorno carrega o contexto do clique: navegação, conta, sala e mão. Sucesso: vale na mesma mão mesmo que o
    // servidor já tenha avançado a negociação (a Flor cantada foi legítima e a narração sai); em outra mão, sala ou
    // navegação, o retorno antigo é descartado (sem narração, sem sincronização). Erro: só mexe na tela se a barra e a
    // negociação ainda forem as do clique.
    const barKey = actionsKey;
    const sameBar = () => actionsEl.dataset.actionsKey === barKey;
    flor.onclick = () => {
      if (flor.disabled) return;
      const clickCtx = onlineAnswerContext(); // capturado no clique, imediatamente antes do envio
      lockAnswers(true);
      const florCtx = typeof fxFlorCtxNow==='function' ? fxFlorCtxNow() : undefined;
      emitOnlineGameplayAction('call_flor', { action: 'flor' }, result => {
        if (result?.ok) {
          if (!onlineAnswerContextValid(clickCtx)) return;
          typeof fxMyFlorVerse==='function'&&fxMyFlorVerse(florCtx); syncOnlineStateNow(); return;
        }
        if (!onlineAnswerContextValid(clickCtx) || !sameBar() || !sameNegotiation()) return;
        lockAnswers(false);
        toast(result?.error || 'Não foi possível cantar a Flor. Tente novamente.', 'warn');
      });
    };
    if (canFlorOnly) actionsEl.append(flor);
    // Parceiro elegível ao Envido fora da vez pública (Will, 16/12): o servidor decide (canEnvido); o seletor abre a
    // negociação e o retorno fica preso ao contexto do clique (requestOnlineEnvido).
    if (envidoOnly) {
      const envidoBtn = document.createElement('button');
      envidoBtn.type = 'button';
      envidoBtn.className = 'sb sb-envido';
      envidoBtn.id = 'og-envido-only';
      setOnlineBtnLabel(envidoBtn, 'Envido', 'tens ' + myHandPts);
      envidoBtn.onclick = openOnlineEnvidoPicker;
      actionsEl.append(envidoBtn);
    }
    // Envido (equipes): quem tem Flor fora da vez também pode recusar o Envido (o motor permite; recusar perde a Flor).
    // Quero e aumentos nunca aparecem para ele. A resposta ao Truco segue como estava.
    if (state.phase === 'envido_neg') {
      const refuse = document.createElement('button');
      refuse.type = 'button';
      refuse.className = 'sb sb-fold';
      refuse.id = 'og-envido-refuse-only';
      setOnlineBtnLabel(refuse, 'Não quero', '');
      answerBtns.push(refuse);
      refuse.onclick = () => {
        if (refuse.disabled) return;
        const clickCtx = onlineAnswerContext(); // capturado no clique, imediatamente antes do envio
        lockAnswers(true);
        emitOnlineGameplayAction('refuse_envido', {}, result => {
          if (result?.ok) { if (onlineAnswerContextValid(clickCtx)) syncOnlineStateNow(); return; }
          if (!onlineAnswerContextValid(clickCtx) || !sameBar() || !sameNegotiation()) return;
          lockAnswers(false);
          toast(result?.error || 'Não foi possível recusar. Tente novamente.', 'warn');
        });
      };
      actionsEl.append(refuse);
    }
  } else if (showActions || showFoldOnly) {
    // Truco, Envido e Flor só na vez de quem joga; Correr (abaixo) também na vez do adversário (1x1).
    if (showActions && state.canTruco) {
      const trucoBtn = document.createElement('button');
      trucoBtn.className = 'sb sb-truco';
      const nextLvl = Math.min((state.trucoLevel || 1) + 1, 4);
      setOnlineBtnLabel(trucoBtn, TT_TN[nextLvl], 'vale ' + TT_TP[nextLvl]);
      trucoBtn.onclick = () => emitOnlineGameplayAction('call_truco', {}, (r) => {
        if (r?.error) return toast(r.error, 'warn');
        syncOnlineStateNow();
      });
      actionsEl.appendChild(trucoBtn);
    }
    // Envido button
    if (showActions && state.canEnvido) {
      const envidoBtn = document.createElement('button');
      envidoBtn.className = 'sb sb-envido';
      setOnlineBtnLabel(envidoBtn, 'Envido', 'tens ' + myHandPts);
      envidoBtn.onclick = openOnlineEnvidoPicker;
      actionsEl.appendChild(envidoBtn);
    }
    // Flor button
    if (showActions && state.canFlor) {
      const florBtn = document.createElement('button');
      florBtn.className = 'sb sb-flor';
      setOnlineBtnLabel(florBtn, 'Flor', 'tens ' + myHandPts);
      florBtn.onclick = () => {
        const florCtx = typeof fxFlorCtxNow==='function' ? fxFlorCtxNow() : undefined;
        emitOnlineGameplayAction('call_flor', { action: 'flor' }, (r) => {
          if (r?.error) return toast(r.error, 'warn');
          typeof fxMyFlorVerse==='function'&&fxMyFlorVerse(florCtx);
          syncOnlineStateNow();
        });
      };
      actionsEl.appendChild(florBtn);
    }
    // Fold button (Mazo/Correr)
    if (!state.isTeamGame) {
      const foldBtn = document.createElement('button');
      foldBtn.className = 'sb sb-fold';
      // Correr na jogada entrega o que a mão já vale (foldPoints no motor): 1, ou o último Truco aceito, ou 2
      // enquanto a chance de Envido estiver aberta (ninguém jogou carta e o Envido não foi resolvido).
      setOnlineBtnLabel(foldBtn, 'Correr', 'perde ' + (state.foldPoints || TT_TP[state.trucoLevel || 1] || 1));
      // Correr não espera a distribuição (decisão do Will, 14/12): a mão já é do jogador desde que o servidor a deu.
      foldBtn.onclick = () => {
        sio.emit('fold_hand', {}, (r) => {
          if (r?.error) return toast(r.error, 'warn');
          syncOnlineStateNow();
        });
      };
      actionsEl.appendChild(foldBtn);
    }
  }
  // Equipes: "Correr" para cada integrante com a mão em jogo ou com Truco pendente, na vez dele ou não; quem responde
  // ao Truco não o recebe (tem o "Não quero", que paga o mesmo). A equipe adversária leva state.foldPoints (o servidor
  // manda o valor). Sem confirmação, como o Correr on-line do 1×1.
  if (teamFoldOpen) {
    const teamFoldBtn = document.createElement('button');
    teamFoldBtn.type = 'button';
    teamFoldBtn.className = 'sb sb-fold sb-team-fold';
    setOnlineBtnLabel(teamFoldBtn, 'Correr', 'perde ' + (state.foldPoints || 1));
    teamFoldBtn.onclick = () => {
      teamFoldBtn.disabled = true;
      emitOnlineGameplayAction('fold', {}, (r) => {
        if (r?.error) {
          teamFoldBtn.disabled = false;
          // Corrida com um Envido ou uma Flor cantados no mesmo instante: o servidor recusa e pede a resposta antes.
          return toast(/envido or flor/i.test(r.error) ? 'Responda o Envido ou a Flor antes de correr.' : r.error, 'warn');
        }
        syncOnlineStateNow();
      });
    };
    actionsEl.appendChild(teamFoldBtn);
  }
}

function showOnlineLayoutPreview() {
  const previewHand = [
    { id: 'preview-10', rank: 10, suit: 'Bastos', tv: 5, ev: 0 },
    { id: 'preview-4', rank: 4, suit: 'Copas', tv: 1, ev: 4 },
    { id: 'preview-7', rank: 7, suit: 'Espadas', tv: 12, ev: 7 },
  ];
  show('online-game');
  renderOnlineGame({
    phase: 'playing', turn: 'p1', currentPlayer: 'p1', myRole: 'p1',
    myName: 'Você', opponentName: 'Gaudério', myHand: previewHand,
    opponentCardCount: 3, table: [], roundWins: [], score: { p1: 4, p2: 3 }, target: TARGET_1v1,
    mano: 'p1', handMano: 'p1', trucoLevel: 1, trucoCaller: null, lastTrucoCaller: null,
    envidoChain: [], envidoBet: 0, envidoCaller: null, envidoResolved: false, envidoPoints: { p1: 0, p2: 0 },
    hasFlor: { p1: false, p2: false }, florChain: [], florBet: 0, florCaller: null,
    trucoPendingEnvido: false, playedFirst: { p1: false, p2: false },
    canTruco: true, canEnvido: true, canFlor: false, canFold: true,
    turnStartedAt: Date.now(), turnTimeoutMs: 30_000,
  });
}

if (new URLSearchParams(window.location.search).has('layoutPreview')) {
  window.addEventListener('load', () => setTimeout(showOnlineLayoutPreview, 0), { once: true });
}

function auditOnlineMobileLayout() {
  const withinViewport = (element) => {
    const rect = element?.getBoundingClientRect();
    return Boolean(rect && rect.left >= -1 && rect.right <= window.innerWidth + 1 && rect.top >= -1 && rect.bottom <= window.innerHeight + 1);
  };
  const cards = Array.from(document.querySelectorAll('#og-my-hand .hc'));
  const hand = document.getElementById('og-my-hand');
  const actions = document.getElementById('og-actions');
  const score = document.querySelector('.og-hdr');
  const table = document.querySelector('.og-mesa');
  const result = {
    viewport: { width: window.innerWidth, height: window.innerHeight },
    scoreVisible: withinViewport(score),
    actionsVisible: withinViewport(actions),
    handVisible: withinViewport(hand),
    tableVisible: withinViewport(table),
    cardsVisible: cards.length === 3 && cards.every(withinViewport),
    actionsCount: actions?.querySelectorAll('button').length || 0,
  };
  document.body.dataset.onlineLayoutAudit = JSON.stringify(result);
  const auditBadge = document.createElement('output');
  auditBadge.id = 'og-layout-audit';
  auditBadge.textContent = `Auditoria mobile: placar ${result.scoreVisible ? '✓' : '✕'} · ações ${result.actionsVisible ? '✓' : '✕'} · mão ${result.handVisible ? '✓' : '✕'} · mesa ${result.tableVisible ? '✓' : '✕'} · cartas ${result.cardsVisible ? '✓' : '✕'}`;
  auditBadge.style.cssText = 'position:fixed;z-index:9999;left:8px;right:8px;bottom:62px;padding:6px 8px;border-radius:8px;background:#102a1ccc;color:#d9ffe2;border:1px solid #6df08b;font:600 10px/1.3 Arial;text-align:center;pointer-events:none';
  document.body.appendChild(auditBadge);
  return result;
}

if (new URLSearchParams(window.location.search).has('layoutAudit')) {
  window.addEventListener('load', () => setTimeout(() => window.__onlineLayoutAudit = auditOnlineMobileLayout(), 120), { once: true });
}

// ── Modals for Truco/Envido/Flor challenges ──
// Pedido de Truco recebido no online: faixa na mesa e resposta na barra de baixo,
// igual à mesa contra o computador. A faixa guarda o id antigo da janela para que
// fechar, restaurar e responder continuem passando pelo mesmo caminho.
function showOnlineTrucoModal(data) {
  const { level } = data;
  const name = TT_TN[level];
  const points = TT_TP[level];
  const previousPoints = TT_TP[level - 1];
  if (!name || !previousPoints) return;
  const current = document.getElementById('m-online-truco');
  if (current?.dataset.level === String(level)) return;
  current?.remove();
  // O pedido de Truco tira da frente o aviso do resultado do Envido.
  closeOnlineModal('m-online-envido-result');

  const banner = document.createElement('div');
  banner.id = 'm-online-truco';
  banner.className = 'og-call';
  banner.dataset.level = String(level);
  banner.setAttribute('role', 'status');
  banner.setAttribute('aria-live', 'assertive');
  const text = document.createElement('span');
  const strong = document.createElement('b');
  strong.textContent = name + '!';
  text.append(`${data.callerName || 'Adversário'} cantou `, strong, ` Vale ${points}`);
  banner.appendChild(text);
  (document.querySelector('#online-game .og-mesa') || document.body).appendChild(banner);
  if (sioGameState) renderOnlineGame(sioGameState);
}

// Botões da resposta ao Truco na barra do online.
function renderOnlineTrucoAnswer(actionsEl, level, florPoints = null, teamRefusePoints = null, envidoPoints = null) {
  const nextName = TT_TN[level + 1];
  // 1×1: "Não quero" ao Truco entrega 1; ao Retruco e ao Vale Quatro, o nível anterior. Equipes: o servidor manda o
  // mesmo valor do Correr (foldPoints: o maior entre o Truco aceito e 2 com a chance de Envido aberta; P2-059-03).
  const refusePoints = teamRefusePoints > 0 ? teamRefusePoints : (level === 2 ? 1 : TT_TP[level - 1]);
  const make = (cls, title, sub, action) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'sb ' + cls;
    setOnlineBtnLabel(button, title, sub);
    button.onclick = () => respondToOnlineBid('m-online-truco', action);
    return button;
  };
  actionsEl.append(make('sb-yes', 'Quero', 'vale ' + TT_TP[level], 'accept_truco'));
  if (nextName) actionsEl.append(make('sb-truco', nextName, 'vale ' + TT_TP[level + 1], 'raise_truco'));
  // A Flor vale como resposta ao Truco: resolvida a Flor, volta a pergunta do Truco.
  if (florPoints !== null) {
    const flor = document.createElement('button');
    flor.type = 'button';
    flor.className = 'sb sb-flor';
    setOnlineBtnLabel(flor, 'Flor', 'tens ' + florPoints);
    flor.onclick = () => answerOnlineWithFlor('m-online-truco');
    actionsEl.append(flor);
  }
  // Envido primeiro (Will, 16/12): quem responde ao 1º Truco pode pedir Envido e ir até o fim; depois volta o Truco.
  if (envidoPoints !== null) {
    const envido = document.createElement('button');
    envido.type = 'button';
    envido.className = 'sb sb-envido';
    setOnlineBtnLabel(envido, 'Envido', 'tens ' + envidoPoints);
    envido.onclick = openOnlineEnvidoPicker;
    actionsEl.append(envido);
  }
  actionsEl.append(make('sb-fold', 'Não quero', 'perde ' + refusePoints, 'refuse_truco'));
}

// ── Flor como resposta e cartas ao correr (regras do Will, 2026-12-05) ──
// A Flor vale como resposta ao Truco e ao Envido do adversário. O servidor diz (1×1) se quem tem
// a vez pode responder com ela; nas equipes a conta sai do estado da equipe.
function onlineCanAnswerFlor(state) {
  // O servidor decide (1×1 e equipes, mesma regra do motor): nas equipes qualquer integrante que responde e
  // tem Flor vê o botão. O cliente não refaz a conta com o assento, que a mesa normaliza para p1.
  return Boolean(state) && state.canFlorAnswer === true;
}

function answerOnlineWithFlor(modalId) {
  const modal = document.getElementById(modalId);
  if (!modal || !sio?.connected) {
    toast('Aguarde a reconexão para responder.', 'warn');
    return;
  }
  const buttons = modalId === 'm-online-truco'
    ? document.querySelectorAll('#og-actions button')
    : modal.querySelectorAll('button');
  buttons.forEach(button => { button.disabled = true; });
  const florCtx = typeof fxFlorCtxNow==='function' ? fxFlorCtxNow() : undefined;
  emitOnlineGameplayAction('call_flor', { action: 'flor' }, result => {
    if (result?.ok) {
      typeof fxMyFlorVerse==='function'&&fxMyFlorVerse(florCtx);
      // O painel do Envido some (a Flor encobre o Envido). A faixa do Truco fica: volta a pergunta.
      if (modalId !== 'm-online-truco') modal.remove();
      syncOnlineStateNow();
    } else {
      buttons.forEach(button => { button.disabled = false; });
      toast(result?.error || 'Não foi possível cantar a Flor. Tente novamente.', 'warn');
    }
  });
}

// As cartas do par do Envido (ou as três de uma Flor) de uma mão de três cartas.
function envidoCards(hand) {
  const bySuit = {};
  for (const card of hand) (bySuit[card.suit] = bySuit[card.suit] || []).push(card);
  let best = [];
  let bestPts = -1;
  for (const cards of Object.values(bySuit)) {
    if (cards.length >= 2) {
      const group = [...cards].sort((a, b) => b.ev - a.ev);
      const pts = 20 + group.reduce((sum, card) => sum + card.ev, 0);
      if (pts > bestPts) { best = group; bestPts = pts; }
    }
  }
  if (best.length) return best;
  return hand.length ? [[...hand].sort((a, b) => b.ev - a.ev)[0]] : [];
}

const FOLD_REVEAL_HOLD_MS = 1900;
// Quanto a mostra das cartas de quem correu dura (a próxima mão espera por isso).
function foldRevealMs(reveal) {
  if (!reveal) return 0;
  return reveal.kind === 'deck' ? 900 : FOLD_REVEAL_HOLD_MS + 900;
}

// Quem corre só mostra cartas se cantou Flor (mostra a Flor) ou ganhou o Envido (mostra as cartas do
// Envido). Nos outros casos as cartas vão direto ao baralho, viradas, numa animação curta.
// opts: { reveal, who (nome), fromId (a mão de quem correu), mesaSel (o centro da mesa) }
function playFoldReveal(opts) {
  const reveal = opts && opts.reveal;
  document.getElementById('fold-reveal')?.remove();
  if (!reveal) return null;
  const from = document.getElementById(opts.fromId);
  const mesa = document.querySelector(opts.mesaSel);
  if (!from || !mesa) return null;
  const fromBox = from.getBoundingClientRect();
  const mesaBox = mesa.getBoundingClientRect();
  const reduce = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  const W = 52, H = 80;
  const cx = mesaBox.left + mesaBox.width / 2, cy = mesaBox.top + mesaBox.height / 2;
  const sx = fromBox.left + fromBox.width / 2, sy = fromBox.top + fromBox.height / 2;
  const host = document.createElement('div');
  host.id = 'fold-reveal';
  host.className = 'fold-reveal';
  host.dataset.kind = reveal.kind;
  host.setAttribute('role', 'status');
  host.setAttribute('aria-live', 'polite');
  const place = (el, x, y) => { el.style.left = (x - W / 2) + 'px'; el.style.top = (y - H / 2) + 'px'; el.style.width = W + 'px'; el.style.height = H + 'px'; };
  const back = () => {
    const el = document.createElement('div');
    el.className = 'fr-card fr-back';
    const img = document.createElement('img'); img.src = CARD_BACK; img.alt = '';
    el.appendChild(img);
    return el;
  };
  // O baralho: um monte virado no centro da mesa, para onde as cartas vão.
  const pile = back(); pile.classList.add('fr-pile'); place(pile, cx, cy);
  host.appendChild(pile);
  const faceUp = reveal.kind !== 'deck';
  const cards = faceUp ? reveal.cards : Array.from({ length: Math.max(1, Number(reveal.count) || 1) });
  const total = cards.length;
  const gap = W + 8;
  const nodes = cards.map((card, index) => {
    const el = faceUp ? document.createElement('div') : back();
    if (faceUp) {
      el.className = 'fr-card fr-face';
      renderReadableCard(el, card, true);
      place(el, cx + (index - (total - 1) / 2) * gap, cy - H * 0.55);
    } else {
      place(el, sx + (index - (total - 1) / 2) * 16, sy);
    }
    host.appendChild(el);
    return el;
  });
  if (faceUp) {
    const label = document.createElement('div');
    label.className = 'fr-label';
    const points = Number(reveal.points) || 0;
    label.textContent = reveal.kind === 'flor'
      ? `${opts.who} cantou Flor: ${points} pontos`
      : `${opts.who} ganhou o Envido: ${points} pontos`;
    label.style.left = cx + 'px';
    label.style.top = (cy - H * 0.55 - H / 2 - 14) + 'px';
    host.appendChild(label);
  }
  document.body.appendChild(host);
  const done = () => host.remove();
  if (typeof host.animate !== 'function' || reduce) {
    setTimeout(done, foldRevealMs(reveal));
    return host;
  }
  const toPile = (el, delay) => el.animate([
    { transform: 'translate(0,0) scale(1)', opacity: 1 },
    { transform: `translate(${cx - (parseFloat(el.style.left) + W / 2)}px, ${cy - (parseFloat(el.style.top) + H / 2)}px) scale(.55)`, opacity: 0 },
  ], { duration: 600, delay, easing: 'cubic-bezier(.5,0,.8,.4)', fill: 'forwards' });
  if (faceUp) {
    nodes.forEach((el, i) => el.animate([{ transform: 'scale(.6)', opacity: 0 }, { transform: 'none', opacity: 1 }], { duration: 320, delay: i * 90, fill: 'backwards' }));
    const animations = nodes.map(el => toPile(el, FOLD_REVEAL_HOLD_MS));
    pile.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 300, delay: FOLD_REVEAL_HOLD_MS - 200, fill: 'both' });
    const last = animations[animations.length - 1];
    if (last) last.onfinish = done;
  } else {
    pile.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 200, fill: 'both' });
    const animations = nodes.map((el, i) => toPile(el, i * 70));
    const last = animations[animations.length - 1];
    if (last) last.onfinish = () => setTimeout(done, 120);
  }
  setTimeout(done, foldRevealMs(reveal) + 800);
  return host;
}

// Online: o servidor manda quem correu e o que ele mostra (Flor, Envido ou nada).
function showOnlineFoldReveal(data) {
  if (!data || !data.reveal || !data.folder) return;
  const me = sioGameState?.myRole || sioRole;
  const mine = data.folder === me;
  // Nas equipes, quem correu pode ser o companheiro: a mão de origem é a da própria equipe.
  const myTeammate = Boolean(data.teamGame) && Boolean(sioGameState?.team) && data.folderTeam === sioGameState.team;
  const who = mine ? 'Você' : (data.folderName || sioGameState?.opponentName || 'Adversário');
  playFoldReveal({
    reveal: data.reveal,
    who,
    fromId: mine || myTeammate ? 'og-my-hand' : 'og-opp-hand',
    mesaSel: '#online-game .og-mesa',
  });
}

// Contra a máquina: o jogo local sabe as cartas dos dois.
function machineFoldReveal(folder) {
  const dealt = (TT_G.dealt && TT_G.dealt[folder]) || (folder === 'hu' ? TT_G.pHand : TT_G.aiHand);
  const left = (folder === 'hu' ? TT_G.pHand : TT_G.aiHand).length;
  // Quem cantou Flor ou subiu a Contra-Flor nesta mão (florSung guarda os dois; florChal é só o último).
  const sang = Boolean(TT_G.florSung && TT_G.florSung[folder]) || TT_G.florChal === folder;
  if (sang && TT_G.hFlor[folder] && dealt.length) return { kind: 'flor', points: calcEnvido(dealt).pts, cards: dealt };
  if (TT_G.envWinner === folder && dealt.length) return { kind: 'envido', points: calcEnvido(dealt).pts, cards: envidoCards(dealt) };
  return { kind: 'deck', count: left };
}
function playMachineFoldReveal(folder) {
  const reveal = machineFoldReveal(folder);
  playFoldReveal({
    reveal,
    who: folder === 'hu' ? 'Você' : aiName(),
    fromId: folder === 'hu' ? 'p-hand' : 'ai-bks',
    mesaSel: '.felt',
  });
  return Math.max(1200, foldRevealMs(reveal) + 300);
}


function respondToOnlineBid(modalId, action, payload = {}) {
  const modal = document.getElementById(modalId);
  if (!modal || !sio?.connected) {
    toast('Aguarde a reconexão para responder.', 'warn');
    return;
  }
  // A resposta ao Truco fica na barra de jogadas, fora da faixa.
  const buttons = modalId === 'm-online-truco'
    ? document.querySelectorAll('#og-actions button')
    : modal.querySelectorAll('button');
  buttons.forEach(button => { button.disabled = true; });
  emitOnlineGameplayAction(action, payload, result => {
    if (result?.ok) {
      modal.remove();
      if (modalId === 'm-online-truco' && sioGameState) renderOnlineGame(sioGameState);
    } else {
      buttons.forEach(button => { button.disabled = false; });
      toast(result?.error || 'Não foi possível responder. Tente novamente.', 'warn');
    }
  });
}

// `state` é o estado da mesa de onde saem os pontos. Na volta depois de recarregar ou
// reconectar, restorePendingOnlineNegotiation passa o estado que acabou de chegar, porque
// o sioGameState ainda é o antigo (ou nenhum) nesse momento.
function showOnlineEnvidoModal(data, state = sioGameState) {
  const title = { envido: 'Envido', envido2: 'Envido', real_envido: 'Real Envido', falta_envido: 'Falta Envido' }[data.action];
  // Quem responde pode subir: envido-envido, real envido ou falta envido, conforme o último canto.
  const raises = ({
    envido: [['envido2', 'Envido'], ['real_envido', 'Real Envido'], ['falta_envido', 'Falta Envido']],
    envido2: [['real_envido', 'Real Envido'], ['falta_envido', 'Falta Envido']],
    real_envido: [['falta_envido', 'Falta Envido']],
  }[data.action] || []).map(([action, label]) => ({ event: 'call_envido', action, label }));
  // Duplas e trios ficam com o painel de antes: a mudança foi pedida e conferida no 1×1.
  const florAnswer = onlineCanAnswerFlor(state) && Number.isFinite(onlineMyEnvidoPoints(state)) ? { points: onlineMyEnvidoPoints(state) } : null;
  if (state?.isTeamGame || data?.teamGame) return showOnlineSideBid('envido', title, data, raises, null, florAnswer);
  showOnlineSideBid('envido', title, data, raises, { mine: onlineMyEnvidoPoints(state), sig: onlineEnvidoSignature(data, state) }, florAnswer);
}

// A negociação que o painel do Envido do 1×1 mostra (sala, quem pediu e o nome exibido,
// pedido, valor e teus pontos), para a volta da negociação saber se o painel aberto ainda é
// o atual. Vai num atributo do painel, escapado na escrita (o navegador devolve o texto cru).
function onlineEnvidoSignature(data, state) {
  return JSON.stringify([
    state?.roomCode ?? null, state?.envidoCaller ?? null, String(data.callerName ?? ''),
    data.action, Number(data.bet), onlineMyEnvidoPoints(state),
  ]);
}

// O painel do Envido e o resultado ficam sobre o pano, com a mesa visível em volta
// (placar em cima, cartas embaixo). O estilo geral de .modal cobre a tela inteira.
const ONLINE_ENVIDO_BACKDROP = 'background:rgba(10,6,2,.38);backdrop-filter:none;-webkit-backdrop-filter:none;border:0;border-radius:0;box-shadow:none;align-items:center';
const ONLINE_ENVIDO_SHEET = 'border-radius:var(--r3);max-width:420px;width:calc(100% - 2rem);color:var(--txt)';

// Pontos de envido da tua mão: as cartas na mão mais a tua carta já jogada na vaza em
// andamento (o envido só vale na primeira vaza). O estado não traz os pontos antes do
// Quero, então a conta é feita aqui, como no botão "tens N".
function onlineMyEnvidoPoints(state) {
  if (!state || !Array.isArray(state.myHand)) return null;
  const played = (Array.isArray(state.table) ? state.table : [])
    .filter(entry => entry && entry.player === state.myRole && entry.card)
    .map(entry => entry.card);
  const cards = [...state.myHand, ...played];
  return cards.length ? calcEnvido(cards).pts : null;
}

// Envido aceito que fechou a partida no 1×1: a sala, o vencedor e o placar do fim, como o
// servidor mandou. A tela de fim só mostra os pontos se o fim que chegar for esse.
// `var`: a saída da conta pode chamar forgetOnlineEnvidoReveal antes desta linha rodar.
var lastOnlineEnvidoReveal = null;

// Sair da conta, entrar com outra, sessão encerrada em outro aparelho: o aviso do resultado e
// o fim guardado do Envido eram da sessão anterior. O fim normal da partida não passa aqui
// (lá o fim guardado ainda serve para a tela de fim).
function forgetOnlineEnvidoReveal() {
  lastOnlineEnvidoReveal = null;
  closeOnlineModal('m-online-envido-result');
  forgetOnlineShowdown();
  // P3-028-R6-02: as cartas que a tela de fim da sessão anterior mostrava também saem (o fim normal não passa aqui).
  document.getElementById('og-gameover-showdown')?.remove();
}

// Um ponto de envido válido: número inteiro de 0 a 33 (o máximo é 20 + 7 + 6). Booleano, texto, lista,
// negativo, fração ou acima de 33 não são pontos. Vale para o 1×1 e para as equipes.
function onlineEnvidoPointValue(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 33 ? value : null;
}
// Os dois pontos de envido do evento, pelas chaves dadas; sem os dois válidos, nada (o aviso volta ao antigo).
function onlineEnvidoPair(points, first, second) {
  if (!points || typeof points !== 'object') return null;
  const a = onlineEnvidoPointValue(points[first]);
  const b = onlineEnvidoPointValue(points[second]);
  return a === null || b === null ? null : [a, b];
}

// Os pontos de envido dos dois no 1×1, como o servidor mandou no Quero (envidoPoints), do teu lado:
// os teus primeiro, depois os do adversário. Sem os dois números válidos, nada.
function onlineEnvidoBoth(data, state) {
  const me = state?.myRole;
  if (me !== 'p1' && me !== 'p2') return null;
  const pair = onlineEnvidoPair(data?.envidoPoints, me, me === 'p1' ? 'p2' : 'p1');
  if (!pair) return null;
  return { mine: pair[0], other: pair[1], name: escapeRoomText(state.opponentName || 'Adversário') };
}

// Quem ganhou o Envido, do ponto de vista de quem joga (13/12: usuários não entendiam se ganharam ou perderam):
// true = você, false = o adversário, null = não dá para saber (o aviso fica como era). Pelos pontos quando não
// empatam. No empate ganha quem é mão (é a regra do motor: acceptEnvido usa handMano): o estado que o servidor manda
// já traz handMano e o papel de quem joga (myRole), então vale mesmo com dois jogadores de nomes iguais (P3-51-05).
// Sem papéis válidos (estado antigo ou incompleto), ou sem os pontos dos dois, vale o nome do vencedor, se os nomes
// diferem.
function onlineEnvidoIWon(data, both, state) {
  if (both && both.mine !== both.other) return both.mine > both.other;
  const role = state?.myRole, mano = state?.handMano;
  if (both && (role === 'p1' || role === 'p2') && (mano === 'p1' || mano === 'p2')) return mano === role;
  const winner = data?.winnerName, mine = state?.myName, other = state?.opponentName;
  if (typeof winner !== 'string' || !winner || !mine || !other || mine === other) return null;
  if (winner === mine) return true;
  if (winner === other) return false;
  return null;
}

function showOnlineEnvidoResult(data, silent) {
  const winner = escapeRoomText(data.winnerName || '');
  const both = onlineEnvidoBoth(data, sioGameState);
  const iWon = onlineEnvidoIWon(data, both, sioGameState);
  if (iWon !== null && silent !== true) typeof fxEnvidoResult==='function'&&fxEnvidoResult(iWon);
  // Quem ganhou mostra (regra da casa, 06/12): só as cartas e os pontos de quem ganhou o Envido.
  const proof = Array.isArray(data.showdown) ? data.showdown.find(entry => entry && entry.kind === 'envido') : null;
  const shownPoints = Number(proof?.points) || 0;
  const points = Number(data.points) || 0;
  // O servidor manda o estado da mesa antes do envido_resolved. Se esse estado já é o fim da
  // partida, foi o Envido que fechou: guarda o fim dele para a tela de fim.
  const final = sioGameState && sioGameState.phase === 'game_over' && sioGameState.roomCode
    && (!sioRoom || String(sioGameState.roomCode) === String(sioRoom)) ? sioGameState : null;
  // Regra da casa (privacidade): os pontos de quem ganhou só aparecem com a partida decidida pelo Envido
  // e vindos do servidor; no meio da mão, o aviso traz só o vencedor e os pontos ganhos.
  const reveal = Boolean(final && proof);
  lastOnlineEnvidoReveal = final && reveal ? {
    room: String(final.roomCode),
    winner: final.winner,
    score: { p1: Number(final.score?.p1), p2: Number(final.score?.p2) },
    text: both ? `Envido: Tu ${both.mine} × ${both.name} ${both.other}` : `Envido: ${winner} tinha ${shownPoints}`,
  } : null;
  const id = 'm-online-envido-result';
  document.getElementById(id)?.remove();
  // Só informa: não bloqueia a mesa (só o Ok recebe toque) e some sozinho depois de 6 s (a
  // animação de entrada tocada ao contrário; no fim dela, ou se for interrompida, o aviso
  // sai da página).
  document.body.insertAdjacentHTML('beforeend', `
    <div class="modal" id="${id}" role="status" aria-live="polite" style="${ONLINE_ENVIDO_BACKDROP};background:transparent;pointer-events:none;animation:fadeIn .4s ease 6s reverse forwards">
      <div class="sheet" style="${ONLINE_ENVIDO_SHEET};pointer-events:none">
        <div class="sh-ttl">Envido</div>
        ${iWon === null ? '' : `<div style="text-align:center;margin:.5rem 0 .2rem"><div class="pts-head ${iWon ? 'win' : 'lose'}">${iWon ? '🎯 Você ganhou o Envido!' : '😕 Você perdeu o Envido'}</div></div>`}
        ${both ? `<div class="sh-stakes">Tu: <strong>${both.mine}</strong> · ${both.name}: <strong>${both.other}</strong></div>`
          : reveal ? `<div class="sh-stakes">${winner}: <strong>${shownPoints}</strong></div>` : ''}
        <div class="sh-sub" style="color:var(--txt);font-size:.82rem;font-weight:700">${winner} ganhou ${points} ${points === 1 ? 'ponto' : 'pontos'}</div>
        <div class="mbtns"><button class="mb mb-yes" type="button" style="pointer-events:auto" onclick="closeOnlineModal('${id}')">Ok</button></div>
      </div>
    </div>`);
  const shown = document.getElementById(id);
  const done = event => { if (event.target === shown) shown.remove(); };
  shown?.addEventListener('animationend', done);
  shown?.addEventListener('animationcancel', done);
}

// Regra da casa (06/12): com a mão encerrada e vencedor definido, aparecem as cartas que provam os pontos
// (quem ganhou o envido; quem tem flor na flor aceita ou que valeu direto). O servidor só manda as cartas
// (showdown) nessa hora. Não bloqueia a mesa e aparece uma vez por mão.
var lastOnlineShowdownKey = null;
function onlineShowdownEntries(state) {
  return Array.isArray(state?.showdown) ? state.showdown.filter(entry => entry && Array.isArray(entry.cards) && entry.cards.length) : [];
}
// Uma linha por quem mostra (nome como texto, nunca HTML) e as cartas dele.
function appendOnlineShowdownRows(parent, state, entries) {
  const nameOf = role => state.isTeamGame
    ? (state.participants?.find(p => p.role === role)?.userName || 'Jogador')
    : role === state.myRole ? 'Tu' : (state.opponentName || 'Adversário');
  for (const entry of entries) {
    const line = document.createElement('div'); line.className = 'sh-sub';
    line.textContent = `${nameOf(entry.player)}: ${entry.kind === 'flor' ? 'Flor' : 'Envido'} ${Number(entry.points) || 0}`;
    const row = document.createElement('div'); row.className = 'g2-pair og-show-cards'; row.dataset.showdown = entry.player;
    for (const card of entry.cards) {
      const face = document.createElement('div'); face.className = 'tc';
      renderReadableCard(face, card, true);
      row.appendChild(face);
    }
    parent.append(line, row);
  }
}
// Sair da conta, trocar de sessão ou deixar a mesa: o painel e a identidade da última revelação não passam
// para a próxima mesa (P3-028-R5-01). O fim normal leva as cartas para a tela de fim (showOnlineGameOver).
function forgetOnlineShowdown() {
  lastOnlineShowdownKey = null;
  closeOnlineModal('m-online-showdown');
}
function showOnlineShowdown(state) {
  if (!state || (state.phase !== 'between_hands' && state.phase !== 'game_over')) return;
  const entries = onlineShowdownEntries(state);
  if (!entries.length) return;
  const key = JSON.stringify([state.roomCode, state.handMano, state.score, entries.map(entry => [entry.player, entry.kind, entry.cards.map(card => card.id)])]);
  if (key === lastOnlineShowdownKey) return;
  lastOnlineShowdownKey = key;
  const id = 'm-online-showdown';
  document.getElementById(id)?.remove();
  const modal = document.createElement('div');
  modal.className = 'modal'; modal.id = id;
  modal.setAttribute('role', 'status'); modal.setAttribute('aria-live', 'polite');
  modal.style.cssText = `${ONLINE_ENVIDO_BACKDROP};background:transparent;pointer-events:none;animation:fadeIn .4s ease 7s reverse forwards`;
  const sheet = document.createElement('div'); sheet.className = 'sheet';
  sheet.style.cssText = `${ONLINE_ENVIDO_SHEET};pointer-events:none`;
  const title = document.createElement('div'); title.className = 'sh-ttl'; title.textContent = 'Cartas na mesa';
  sheet.appendChild(title);
  appendOnlineShowdownRows(sheet, state, entries);
  const ok = document.createElement('div'); ok.className = 'mbtns';
  const button = document.createElement('button'); button.className = 'mb mb-yes'; button.type = 'button';
  button.style.pointerEvents = 'auto'; button.textContent = 'Ok';
  button.addEventListener('click', () => closeOnlineModal(id));
  ok.appendChild(button); sheet.appendChild(ok);
  modal.appendChild(sheet);
  const done = event => { if (event.target === modal) modal.remove(); };
  modal.addEventListener('animationend', done);
  modal.addEventListener('animationcancel', done);
  document.body.appendChild(modal);
}

// A tela de fim traz os pontos do Envido só quando o fim que chegou é o que o Envido fechou:
// mesma sala, mesmo vencedor e mesmo placar, sem saída da mesa nem W.O.
function onlineEnvidoLineFor(reveal, data, youLeft) {
  if (!reveal || youLeft || data.teamGame || data.left || data.isWalkover || !data.roomCode) return '';
  const score = data.score || {};
  const same = String(data.roomCode) === reveal.room && data.winner === reveal.winner
    && Number(score.p1) === reveal.score.p1 && Number(score.p2) === reveal.score.p2;
  return same ? reveal.text : '';
}

// Os aumentos da Flor que este jogador pode cantar: só quem tem flor sobe. À flor, a Contra-Flor ou a
// Contra-Flor e o Resto direto; à Contra-Flor, a Contra-Flor e o Resto (regras da casa, 06/12).
const ONLINE_FLOR_CONTRA = { event: 'call_flor', action: 'contra_flor', label: 'Contra-Flor' };
const ONLINE_FLOR_RESTO = { event: 'call_flor', action: 'contra_flor_resto', label: 'Contra-Flor e o Resto' };
function onlineFlorRaises(action, state) {
  if (!state?.hasFlor?.[state?.myRole]) return [];
  return action === 'flor' ? [ONLINE_FLOR_CONTRA, ONLINE_FLOR_RESTO] : action === 'contra_flor' ? [ONLINE_FLOR_RESTO] : [];
}
// O primeiro aumento (compatível com quem só precisa saber se há algum).
function onlineFlorRaise(action, state) {
  return onlineFlorRaises(action, state)[0] || null;
}

// A negociação que o painel da Flor mostra, como a assinatura do Envido: sala, quem pediu e o nome
// exibido, canto, valor e o aumento que este jogador pode cantar. Vai num atributo do painel.
function onlineFlorSignature(data, state) {
  const raises = onlineFlorRaises(data.action, state);
  return JSON.stringify([
    state?.roomCode ?? null, state?.florCaller ?? null, String(data.callerName ?? ''),
    data.action, Number(data.bet), raises.map(raise => raise.action).join('+'),
  ]);
}

// O painel da Flor aberto ainda é o da negociação atual.
function onlineFlorPanelCurrent(open, data, state) {
  return open.dataset.sig === onlineFlorSignature(data, state);
}

// O estado vem explícito na volta à mesa (o sioGameState ainda é o de antes da queda), como no Envido.
function showOnlineFlorModal(data, state = sioGameState) {
  const title = { flor: 'Flor', contra_flor: 'Contra-Flor', contra_flor_resto: 'Contra-Flor e o Resto' }[data.action];
  const raises = onlineFlorRaises(data.action, state);
  // Um painel aberto com o mesmo canto, mas sem o aumento que este jogador pode fazer (ou com um que
  // ele não pode), dá lugar ao atual.
  const open = document.getElementById('m-online-flor');
  if (open && !onlineFlorPanelCurrent(open, data, state)) open.remove();
  showOnlineSideBid('flor', title, data, raises);
  const shown = document.getElementById('m-online-flor');
  if (shown) shown.dataset.sig = onlineFlorSignature(data, state);
}

function showOnlineSideBid(kind, title, data, raises = [], envido = null, florAnswer = null) {
  if (typeof title !== 'string') return;
  const id = 'm-online-' + kind;
  const existing = document.getElementById(id);
  if (existing?.dataset.action === data.action) return;
  existing?.remove();
  const backdrop = envido ? ` style="${ONLINE_ENVIDO_BACKDROP}"` : '';
  const sheet = envido ? ` style="${ONLINE_ENVIDO_SHEET}"` : '';
  const mine = envido && Number.isFinite(envido.mine)
    ? `<div class="sh-sub" style="color:var(--txt2);font-size:.8rem">Seus pontos de envido: <strong>${envido.mine}</strong></div>` : '';
  const sig = envido ? ` data-sig="${escapeRoomText(envido.sig)}"` : '';
  // Quem tem Flor responde ao Envido com a Flor (ela encobre o Envido).
  const florButton = florAnswer
    ? `<button class="mb mb-raise" type="button" onclick="answerOnlineWithFlor('${id}')">Flor<span class="mb-note">tens ${Number(florAnswer.points) || 0}</span></button>` : '';
  // Um pedido novo tira o aviso do resultado do Envido anterior da frente.
  closeOnlineModal('m-online-envido-result');
  document.body.insertAdjacentHTML('beforeend', `
    <div class="modal" id="${id}" role="dialog" aria-modal="true" aria-labelledby="${id}-title" data-action="${data.action}"${sig}${backdrop}>
      <div class="sheet"${sheet}>
        <div class="sh-ttl" id="${id}-title">${title}</div>
        <div class="sh-sub">${escapeRoomText(data.callerName || 'Adversário')} fez o pedido</div>
        ${mine}
        <div class="sh-stakes">${data.action === 'contra_flor_resto' ? '<strong>Vale a partida</strong>' : `<strong>${Number(data.bet)} pontos</strong> em jogo`}</div>
        <div class="mbtns">
          ${florAnswer ? '' : `<button class="mb mb-yes" type="button" onclick="respondToOnlineBid('${id}', 'accept_${kind}')">Quero</button>`}
          ${florButton}
          ${florAnswer ? '' : (raises || []).map(raise => `<button class="mb mb-raise" type="button" onclick="respondToOnlineBid('${id}', '${raise.event}', {action:'${raise.action}'${raise.event === 'call_envido' ? ",intent:'raise'" : ''}})">${raise.label}</button>`).join('')}
          ${kind === 'flor' && data.action === 'flor' ? '' : `<button class="mb mb-no" type="button" onclick="respondToOnlineBid('${id}', 'refuse_${kind}')">Não quero</button>`}
        </div>
      </div>
    </div>`);
}

function closeOnlineModal(id) {
  const el = document.getElementById(id);
  if (el) el.remove();
  // Sem a faixa do Truco, a barra volta às jogadas normais.
  if (el && id === 'm-online-truco' && sioGameState) renderOnlineGame(sioGameState);
}

function showOnlineGameOver(isWin, data, youLeft = false, waited = 0, ctx = null) {
  // Quando a desistência entrega o último ponto, a mostra das cartas acontece antes da tela de fim
  // (o resultado é o mesmo; só espera a mostra sair da tela, no máximo 4 s). A espera é presa à navegação, à conta e
  // à mesa em que o resultado nasceu (P2-FLOR-07): se o jogador entrou em outra mesa, trocou de conta ou o resultado
  // passou a ser de outra sala, o resultado atrasado é descartado e nunca aparece numa partida nova.
  if (!ctx) ctx = { gen: onlineNavigationGen, uid: currentSocketUserId(), room: data && data.roomCode ? String(data.roomCode) : null };
  else if (ctx.gen !== onlineNavigationGen || ctx.uid !== currentSocketUserId() || (sioRoom && ctx.room && String(sioRoom) !== ctx.room) || sioGameActive) return;
  if (document.getElementById('fold-reveal') && waited < 4000) {
    setTimeout(() => showOnlineGameOver(isWin, data, youLeft, waited + 200, ctx), 200);
    return;
  }
  closeOnlineModal('m-online-gameover');
  closeOnlineModal('m-online-envido-result');
  // Quando o Envido (em geral o Falta Envido) fecha a partida, os pontos dos dois aparecem
  // aqui também.
  const envidoLine = onlineEnvidoLineFor(lastOnlineEnvidoReveal, data, youLeft);
  lastOnlineEnvidoReveal = null;
  // As cartas que provam a última aposta (falta envido, contra-flor e o resto...) vão dentro da tela de fim,
  // para nada cobri-las: só as do fim desta partida (mesma sala, vencedor e placar), sem saída nem W.O.
  const finalState = sioGameState;
  const sameScore = s => s && data.score && Object.keys(data.score).every(k => Number(s[k]) === Number(data.score[k]));
  const finalCards = !youLeft && !data.left && !data.isWalkover && finalState && finalState.phase === 'game_over'
    && data.roomCode && String(finalState.roomCode) === String(data.roomCode) && sameScore(finalState.score)
    && data.winner != null && finalState.winner === data.winner
    ? onlineShowdownEntries(finalState) : [];
  closeOnlineModal('m-online-showdown');
  const score = data.score || {};
  const scores = data.teamGame ? [score.A ?? 0, score.B ?? 0] : [score.p1 ?? 0, score.p2 ?? 0];
  const reason = youLeft
    ? 'Você saiu da mesa. A vitória ficou com ' + (data.teamGame ? 'a equipe adversária.' : 'o adversário. A partida fica no seu Histórico.')
    : data.left ? 'A partida terminou por saída da mesa.' : data.isWalkover ? 'Adversário desconectou (W.O.)' : '';
  const html = `
    <div class="modal" id="m-online-gameover" role="dialog" aria-label="Resultado da partida">
      <div class="sheet" style="max-width:380px;text-align:center">
        <div style="font-size:3rem;margin-bottom:.5rem">${isWin ? '🏆' : '😔'}</div>
        <div style="font-size:1.3rem;font-weight:700;margin-bottom:.3rem;color:${isWin ? 'var(--tg-green)' : 'var(--tg-red)'}">${isWin ? 'Vitória!' : 'Derrota'}</div>
        <div style="font-size:1.5rem;font-weight:900;margin:.5rem 0">${scores.join(' × ')}</div>
        ${reason ? `<div class="sh-sub">${reason}</div>` : ''}
        ${envidoLine ? `<div class="sh-sub" id="og-gameover-envido">${envidoLine}</div>` : ''}
        ${finalCards.length ? `<div id="og-gameover-showdown" style="margin-top:.6rem"><div class="sh-sub"><strong>Cartas mostradas</strong></div></div>` : ''}
        <div style="display:flex;gap:.5rem;justify-content:center;margin-top:1rem">
          <button onclick="closeOnlineModal('m-online-gameover');openOnlineLobby()" style="background:var(--tg-gold);color:#000;border:none;padding:.5rem 1.2rem;border-radius:var(--r);font-weight:700;cursor:pointer;font-size:.85rem">Voltar ao Lobby</button>
        </div>
      </div>
    </div>`;
  document.body.insertAdjacentHTML('beforeend', html);
  const cardsBox = finalCards.length ? document.getElementById('og-gameover-showdown') : null;
  if (cardsBox) appendOnlineShowdownRows(cardsBox, finalState, finalCards);
}

// ── Chat ──
function appendOnlineChat(name, msg, isMine, notice = false) {
  const chatEl = document.getElementById('og-chat-area');
  if (!chatEl) return;
  const div = document.createElement('div');
  div.className = 'chat-msg ' + (notice ? 'notice' : isMine ? 'mine' : 'theirs');
  div.textContent = notice || isMine ? msg : `${name}: ${msg}`;
  chatEl.appendChild(div);
  while (chatEl.childElementCount > 100) chatEl.firstElementChild.remove();
  chatEl.scrollTop = chatEl.scrollHeight;
}

let chatRoom = null;
let chatCursor = 0;
let chatLoading = false;

function loadOnlineChat() {
  if (!sio?.connected || !sioAuthenticated || !sioRoom || chatLoading) return;
  if (chatRoom !== sioRoom) {
    chatRoom = sioRoom;
    chatCursor = 0;
    document.getElementById('og-chat-area').replaceChildren();
    document.getElementById('sio-lobby-chat-area')?.replaceChildren();
  }
  chatLoading = true;
  sio.timeout(5000).emit('chat_history', { after: chatCursor }, (error, data) => {
    chatLoading = false;
    if (error || !data?.messages || data.roomCode !== sioRoom) return;
    for (const entry of data.messages) {
      if (entry.id <= chatCursor) continue;
      chatCursor = entry.id;
      const isMine = entry.senderId === window.localUser?.id;
      const notice = entry.senderId === null;
      appendOnlineChat(entry.senderName, entry.text, isMine, notice);
      if (document.getElementById('online-lobby').classList.contains('on')) {
        appendLobbyChat(entry.senderName || 'Moderação', entry.text, isMine);
      }
      if (notice) toast(entry.text, 'warn');
    }
  });
}

function toggleOnlineChat() {
  const panel = document.getElementById('og-chat-panel');
  const toggle = document.getElementById('og-chat-toggle');
  panel.hidden = !panel.hidden;
  toggle.setAttribute('aria-expanded', String(!panel.hidden));
  if (!panel.hidden) {
    loadOnlineChat();
    document.getElementById('og-chat-input').focus();
  } else {
    toggle.focus();
  }
}

function sendRoomChat(input) {
  const msg = input?.value.trim();
  if (!msg || !sio?.connected || input.readOnly) return;
  input.readOnly = true;
  sio.timeout(5000).emit('chat_msg', { msg }, (error, result) => {
    input.readOnly = false;
    if (error || !result?.ok) {
      toast(result?.error || 'Não foi possível enviar a mensagem.', 'warn');
      return;
    }
    input.value = '';
    loadOnlineChat();
  });
}

function sendOnlineChat() {
  sendRoomChat(document.getElementById('og-chat-input'));
}

let leavingOnlineMatch = false;
let leftOnlineResult = null;
// Saída confirmada sem o resultado ainda. O resultado só pode chegar pela conexão da mesa
// deixada (awaitingLeftResult.sock), que deixa de ser a conexão atual.
let awaitingLeftResult = null;
let awaitingLeftTimer = null;
let retiredSocket = null;
let retiredSocketTimer = null;
function leftResultPending() {
  return !!awaitingLeftResult;
}
function dropRetiredSocket() {
  if (retiredSocketTimer) { clearTimeout(retiredSocketTimer); retiredSocketTimer = null; }
  if (!retiredSocket) return;
  const old = retiredSocket;
  retiredSocket = null;
  old.off();
  old.disconnect();
}
// O jogador entrou em outra mesa: o resultado pendente da mesa deixada não aparece mais, nem
// quando essa mesa nova terminar. A conexão aposentada e o aviso de saída são encerrados.
function noteOnlineTableEntered() {
  trackOnlineNavigation();
  // P2-072-03 / P2-072-R2-01: só uma mudança real de contexto (outra mesa ou outra conta) corta as falas da anterior.
  // O estado periódico da MESMA mesa (a cada 1,2 s), a versão nova dela e a reconexão a ela não cortam nada.
  if (typeof fxVoiceCtxKey !== 'undefined') {
    const voiceKey = (sioRoom ? String(sioRoom) : '') + '|' + currentSocketUserId();
    if (voiceKey !== fxVoiceCtxKey) {
      fxVoiceCtxKey = voiceKey;
      if (typeof fxVoiceStop === 'function') fxVoiceStop();
      if (typeof fxFlorDropNarration === 'function') fxFlorDropNarration();
    }
  }
  // Sentar numa mesa encerra a espiada (o servidor deixa de mandar a mesa de fora).
  // Uma resposta atrasada de um pedido de assistir não abre mais a tela do espectador (P2-063-05, P2-063-R2-03).
  if (typeof cancelPendingSpectate === 'function') cancelPendingSpectate();
  if (typeof sioSpectating !== 'undefined' && sioSpectating) {
    const watched = sioSpectating;
    sioSpectating = null;
    if (typeof _spectatorRequestSeq === 'number') _spectatorRequestSeq++;
    if (typeof resetSpectatorView === 'function') resetSpectatorView();
    if (typeof stopSpectateOnServer === 'function') stopSpectateOnServer(watched);
    else if (sio && sioConnected) sio.emit('stop_spectate', { code: watched });
  }
  if (!awaitingLeftResult) return;
  awaitingLeftResult = null;
  if (awaitingLeftTimer) { clearTimeout(awaitingLeftTimer); awaitingLeftTimer = null; }
  dropRetiredSocket();
}
// Aposenta a conexão da mesa deixada: ela fica só com o ouvinte do resultado por 15 s e
// depois é fechada. A mesa seguinte usa uma conexão nova, então nada da anterior a alcança.
function retireSocketForLeftTable() {
  const old = sio;
  if (!old) return;
  dropRetiredSocket();
  const onGameOver = old.__ttOnGameOver;
  old.off();
  if (onGameOver) old.on('game_over', onGameOver);
  retiredSocket = old;
  retiredSocketTimer = setTimeout(() => {
    if (awaitingLeftResult && awaitingLeftResult.sock === old) awaitingLeftResult = null;
    if (retiredSocket === old) dropRetiredSocket();
  }, 15000);
  if (sioReconnectTimer) { clearTimeout(sioReconnectTimer); sioReconnectTimer = null; }
  sio = null;
  sioConnected = false;
  sioAuthenticated = false;
  sioAuthUserId = null;
  ensureSocket();
}
// Libera a mesa local: sem partida ativa, sem sala guardada e sem sincronização.
// keepVoice: fim natural da partida (game_over sem saída): a última fala e a narração dela seguem até acabar, com o
// resultado na tela; saem na volta ao lobby (show), ao sair da tela de jogo ou ao entrar em outra partida
// (noteOnlineTableEntered, que acha o contexto mudado porque aqui ele é esquecido). Saída voluntária e troca de mesa cortam já.
function releaseOnlineTable(keepVoice) {
  sioGameActive = false;
  if (typeof fxVoiceCtxKey !== 'undefined') fxVoiceCtxKey = null;
  if (keepVoice !== true) {
    if (typeof fxVoiceStop === 'function') fxVoiceStop(); // P2-072-03: fala e narração da mesa que saiu
    if (typeof fxFlorDropNarration === 'function') fxFlorDropNarration();
  }
  onlineHandClear();
  // Uma mesa liberada não volta por um evento atrasado (P3-23-20).
  forgetExpectedOnlineTable(sioRoom);
  sioRoom = null;
  trackOnlineNavigation();
  sessionStorage.removeItem('truco_active_room');
  stopOnlineStateSync();
  for (const modal of ['m-online-truco', 'm-online-envido', 'm-online-flor', 'm-online-envido-pick', 'm-online-envido-result']) closeOnlineModal(modal);
  forgetOnlineShowdown();
}
function confirmLeaveOnlineMatch() {
  if (!sioGameActive) {
    show('online-lobby');
    return;
  }
  if (document.getElementById('m-leave-online')) return;
  document.body.insertAdjacentHTML('beforeend', `
    <div class="modal" id="m-leave-online" role="dialog" aria-modal="true" aria-labelledby="leave-online-title">
      <div class="sheet">
        <div class="sh-ttl" id="leave-online-title">Sair da mesa?</div>
        <p class="sh-sub">Ao sair, a vitória vai para o adversário ou para a equipe adversária.</p>
        <div class="mbtns">
          <button type="button" class="mb mb-sec" onclick="closeOnlineModal('m-leave-online')">Continuar jogando</button>
          <button type="button" class="mb mb-no" onclick="leaveOnlineMatch(this)">Confirmar saída</button>
        </div>
      </div>
    </div>`);
}

function leaveOnlineMatch(button) {
  if (leavingOnlineMatch) return;
  if (!sio?.connected) return toast('Aguarde a reconexão para sair da mesa.', 'warn');
  leavingOnlineMatch = true;
  leftOnlineResult = null;
  awaitingLeftResult = null;
  button.disabled = true;
  sio.timeout(10000).emit('leave_match', {}, (error, result) => {
    leavingOnlineMatch = false;
    button.disabled = false;
    const left = leftOnlineResult;
    leftOnlineResult = null;
    const confirmed = !error && result?.ok === true;
    // A saída não foi aceita e a partida segue: continua na mesa.
    if (!confirmed && sioGameActive && !left) {
      // A recusa pode ser porque a partida acabou agora (o adversário saiu antes, ou a mão
      // final fechou): o aviso de fim chega logo depois e mostra o resultado oficial. Só avisa
      // que a saída falhou se a partida continuar.
      const msg = result?.error || 'Não foi possível confirmar a saída.';
      setTimeout(() => { if (sioGameActive) toast(msg, 'warn'); }, 1500);
      return;
    }
    // Saída confirmada (ou a partida já acabou): a mesa local é liberada mesmo que o
    // resultado ainda não tenha chegado. Guarda de qual sala, papel e equipe era a saída.
    const leftTable = { code: sioRoom, role: sioRole, team: sioGameState?.team };
    releaseOnlineTable();
    closeOnlineModal('m-leave-online');
    document.getElementById('og-chat-panel').hidden = true;
    document.getElementById('og-chat-toggle').setAttribute('aria-expanded', 'false');
    show('online-lobby');
    setOnlineLobbyMode('browse');
    refreshActiveRooms();
    // O motivo exibido é o do servidor: "você saiu" só quando esta saída encerrou a partida.
    // Se o adversário saiu antes ou a partida terminou durante o pedido, vale o resultado dela.
    if (left) return showOnlineGameOver(left.isMe, left.data, confirmed && !!left.data.left && !left.isMe);
    if (!confirmed) return;
    awaitingLeftResult = { ...leftTable, sock: sio };
    const waiting = awaitingLeftResult;
    retireSocketForLeftTable();
    if (awaitingLeftTimer) clearTimeout(awaitingLeftTimer);
    awaitingLeftTimer = setTimeout(() => {
      awaitingLeftTimer = null;
      // Só avisa se ainda espera o resultado desta mesma saída e não entrou em outra mesa.
      if (awaitingLeftResult !== waiting || sioRoom || sioGameActive || document.getElementById('m-online-gameover')) return;
      toast('Você saiu da mesa. A vitória ficou com o adversário.', 'warn');
    }, 3000);
  });
}

const onlineVoiceVersions = new Map();
let onlineVoiceEnabled = false;

function toggleOnlineVoice() {
  if (!window.speechSynthesis || typeof SpeechSynthesisUtterance !== 'function') {
    return toast('A voz não está disponível neste navegador.', 'warn');
  }
  onlineVoiceEnabled = !onlineVoiceEnabled;
  const button = document.getElementById('og-voice-toggle');
  button.setAttribute('aria-pressed', String(onlineVoiceEnabled));
  button.textContent = onlineVoiceEnabled ? 'Silenciar voz' : 'Ativar voz';
  if (onlineVoiceEnabled) playOnlineVoice('Voz ativada');
  else window.speechSynthesis.cancel();
}

function playOnlineVoice(text) {
  // Com o verso da Flor tocando, a voz online não fala por cima (o texto continua na tela).
  if (typeof fxFlorAudioPlaying === 'function' && fxFlorAudioPlaying()) return;
  if (typeof fxVoiceIsPlaying === 'function' && fxVoiceIsPlaying()) return;
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.lang = 'pt-BR';
  const voice = window.speechSynthesis.getVoices().find(item => item.lang.toLowerCase().startsWith('pt'));
  if (voice) utterance.voice = voice;
  window.speechSynthesis.speak(utterance);
}

function speakOnlineNegotiation(cue) {
  if (!sioGameActive || !cue?.text || typeof cue.id !== 'string') return;
  // Fala gravada do canto (Truco, Quero, Envido...): toca com os efeitos sonoros ligados, mesmo sem a voz do navegador
  // ativada. O que não tem fala gravada segue só na voz do navegador, se ela estiver ativada.
  const known = typeof FX_VOICE_BY_CUE === 'object' && typeof cue.text === 'string' ? FX_VOICE_BY_CUE[cue.text] : '';
  const clip = typeof known === 'string' && typeof fxOn === 'function' && fxOn() ? known : '';
  if (!clip && !onlineVoiceEnabled) return;
  const [roomCode, versionString] = cue.id.split(':');
  const version = Number(versionString);
  if (!Number.isSafeInteger(version) || (sioRoom && roomCode !== sioRoom) || version <= (onlineVoiceVersions.get(roomCode) ?? -1)) return;
  onlineVoiceVersions.set(roomCode, version);
  if (clip && typeof fxCallVoice === 'function' && fxCallVoice(clip)) return;
  if (onlineVoiceEnabled) playOnlineVoice(cue.text);
}

// P2-076-R3-01: o seletor nasce preso à negociação e ao contexto em que foi aberto. Se a negociação, a mão, a sala ou a
// conta mudarem (um parceiro pediu Envido, a outra equipe subiu...), ele fecha sozinho e nenhuma ação antiga sai dele.
let ONLINE_ENVIDO_PICK = null;
function onlineEnvidoPickStale(pick, state) {
  // Elegibilidade atual: se a vez passou ou o Envido deixou de estar liberado (carta jogada, Truco aceito, Flor...),
  // o seletor não vale mais, mesmo que a fase e a cadeia de cantos sejam as mesmas.
  return !pick || !onlineAnswerContextValid(pick.ctx) || onlineNegotiationKey(state) !== pick.key || !onlineCanOpenEnvido(state);
}
// P2-076-R5-01: a mesma elegibilidade que desenha o botão. No 1×1 o servidor manda canEnvido; nas duplas e trios o estado
// que chega pela rede não o traz e a mesa o calcula em normalizeTeamStateForTable (a fonte única do botão).
function onlineCanOpenEnvido(state) {
  if (!state) return false;
  if (state.isTeamGame) return normalizeTeamStateForTable(state).canEnvido === true;
  return state.canEnvido === true;
}
function closeStaleEnvidoPicker(state) {
  if (!document.getElementById('m-online-envido-pick')) { ONLINE_ENVIDO_PICK = null; return; }
  if (onlineEnvidoPickStale(ONLINE_ENVIDO_PICK, state)) {
    ONLINE_ENVIDO_PICK = null;
    closeOnlineModal('m-online-envido-pick');
  }
}
function openOnlineEnvidoPicker() {
  if (document.getElementById('m-online-envido-pick')) return;
  ONLINE_ENVIDO_PICK = { ctx: onlineAnswerContext(), key: onlineNegotiationKey(sioGameState) };
  document.body.insertAdjacentHTML('beforeend', `
    <div class="modal" id="m-online-envido-pick" role="dialog" aria-modal="true" aria-labelledby="envido-pick-title">
      <div class="sheet">
        <div class="sh-ttl" id="envido-pick-title">Pedir Envido</div>
        <div class="mbtns">
          <button type="button" class="mb mb-yes" onclick="requestOnlineEnvido('envido')">Envido</button>
          <button type="button" class="mb mb-yes" onclick="requestOnlineEnvido('real_envido')">Real Envido</button>
          <button type="button" class="mb mb-yes" onclick="requestOnlineEnvido('falta_envido')">Falta Envido</button>
          <button type="button" class="mb mb-sec" onclick="closeOnlineModal('m-online-envido-pick')">Voltar</button>
        </div>
      </div>
    </div>`);
}

function requestOnlineEnvido(action) {
  const pick = ONLINE_ENVIDO_PICK;
  ONLINE_ENVIDO_PICK = null;
  closeOnlineModal('m-online-envido-pick');
  // Seletor aberto para outra negociação (ou outra mão, sala, conta): nada é enviado.
  if (onlineEnvidoPickStale(pick, sioGameState)) {
    toast('A negociação mudou. Escolha de novo.', 'warn');
    return;
  }
  emitOnlineGameplayAction('call_envido', { action, intent: 'open' }, result => {
    // Sucesso: vale na mesma mão e contexto, mesmo que a negociação já tenha avançado. Erro: só fala se ainda for a
    // negociação de origem (um erro de uma negociação antiga não polui a nova).
    if (!onlineAnswerContextValid(pick.ctx)) return;
    if (result?.error) {
      if (onlineNegotiationKey(sioGameState) !== pick.key) return;
      return toast(result.error, 'warn');
    }
    syncOnlineStateNow();
  });
}

async function openLegalScreen() {
  show('legal-scr');
  loadWhatsappPermission();
  try {
    const contact = document.getElementById('legal-contact');
    const { email, controller } = await window.trpcQuery('legal.contact');
    contact.replaceChildren(document.createTextNode(controller ? controller + ' · Canal de privacidade: ' : 'Canal de privacidade: '));
    if (email) {
      const link = document.createElement('a');
      link.href = 'mailto:' + email;
      link.textContent = email;
      contact.append(link);
    } else {
      contact.textContent = 'Canal de privacidade em configuração.';
    }
  } catch {
    document.getElementById('legal-contact').textContent = 'Canal de privacidade temporariamente indisponível.';
  }
}

async function loadWhatsappPermission() {
  const form = document.getElementById('legal-whatsapp-form');
  const revoke = document.getElementById('legal-whatsapp-revoke');
  const status = document.getElementById('legal-whatsapp-status');
  const login = document.getElementById('legal-login-button');
  form.hidden = revoke.hidden = true;
  login.hidden = Boolean(window.localUser);
  if (!window.localUser) {
    status.textContent = 'Entre na conta para configurar sua autorização.';
    return;
  }
  try {
    const { authorized, phone } = await window.trpcQuery('legal.whatsapp');
    document.getElementById('legal-whatsapp-phone').value = phone || window.localUser.phone || '';
    document.getElementById('legal-whatsapp-optin').checked = true;
    form.hidden = false;
    revoke.hidden = !authorized;
    status.textContent = authorized ? 'Envios por WhatsApp autorizados.' : 'Envios por WhatsApp desativados.';
  } catch {
    status.textContent = 'Não foi possível carregar a autorização. Abra esta tela novamente para tentar.';
  }
}

async function saveWhatsappPermission() {
  if (!document.getElementById('legal-whatsapp-optin').checked) return;
  const phone = document.getElementById('legal-whatsapp-phone').value.trim();
  const status = document.getElementById('legal-whatsapp-status');
  const button = document.querySelector('#legal-whatsapp-form button[type=submit]');
  if (!/^[1-9][0-9]{9,14}$/.test(phone.replace(/[\s()+-]/g, ''))) {
    status.textContent = 'Informe o número com código do país e DDD.';
    return;
  }
  button.disabled = true;
  try {
    await window.trpcMutation('legal.authorizeWhatsapp', { phone });
    await loadWhatsappPermission();
  } catch {
    status.textContent = 'Não foi possível salvar a autorização. Tente novamente.';
  } finally {
    button.disabled = false;
  }
}

async function revokeWhatsappPermission() {
  const button = document.getElementById('legal-whatsapp-revoke');
  button.disabled = true;
  try {
    await window.trpcMutation('legal.revokeWhatsapp', {});
    await loadWhatsappPermission();
  } catch {
    document.getElementById('legal-whatsapp-status').textContent = 'Não foi possível retirar a autorização. Tente novamente.';
  } finally {
    button.disabled = false;
  }
}

// Multiplayer online (Socket.io) carregado

// ── Chat Rápido Gaúcho ──
const QUICK_PHRASES = [
  '🤠 Bah, que carta!',
  '👊 Truco neles!',
  '🤷 Tô de boa...',
  '😂 Que sorte!',
  '🤝 Boa partida!',
];
function sendQuickChat(phraseId) {
  if (!sio) return;
  sio.emit('quick_chat', { phraseId });
  // Exibir no meu chat também
  appendOnlineChat(sioMyName, QUICK_PHRASES[phraseId], true);
  showQuickChatBubble(QUICK_PHRASES[phraseId], true);
}
function showQuickChatBubble(text, isMine) {
  const existing = document.getElementById('qc-bubble');
  if (existing) existing.remove();
  const bubble = document.createElement('div');
  bubble.id = 'qc-bubble';
  bubble.textContent = text;
  const side = isMine ? 'right:1rem' : 'left:1rem';
  bubble.style.cssText = [
    'position:absolute', 'bottom:180px', side,
    'background:linear-gradient(135deg,#7c3f00,#b8860b)', 'color:#ffe082',
    'padding:.4rem .9rem', 'border-radius:1.2rem', 'font-size:.78rem',
    'font-weight:700', 'box-shadow:0 3px 12px rgba(0,0,0,.4)',
    'z-index:200', 'max-width:70%', 'word-break:break-word',
    'animation:qcBubblePop .3s cubic-bezier(.34,1.56,.64,1)',
    'pointer-events:none'
  ].join(';');
  const gameEl = document.getElementById('online-game');
  if (gameEl) gameEl.appendChild(bubble);
  setTimeout(() => {
    bubble.style.transition = 'opacity .4s';
    bubble.style.opacity = '0';
    setTimeout(() => bubble.remove(), 450);
  }, 2800);
}
// Adicionar CSS para animação do bubble
(function() {
  const style = document.createElement('style');
  style.textContent = '@keyframes qcBubblePop { from { transform: scale(.7); opacity:0; } to { transform: scale(1); opacity:1; } }';
  document.head.appendChild(style);
})();

// Handler de quick_chat registrado dentro de ensureSocket()

// ═══════════════════════════════════════════════════════════════
// ADMIN PANEL — Sponsors, Stats, Users
// ═══════════════════════════════════════════════════════════════

var _adminUsersPage = 0;
var _adminDeleteUserId = null;

// Show admin button if user is admin
function checkAdminAccess() {
  const user = window.localUser || (typeof AUTH !== 'undefined' ? AUTH.user : null);
  if (!user) { if (typeof window.stopRulesFailureMonitor === 'function') window.stopRulesFailureMonitor(); return; }
  const btn = document.getElementById('admin-btn');
  if (!btn) return;
  // Verifica role=admin OU email do admin principal
  const isAdmin = user.role === 'admin' || (user.email && user.email.toLowerCase() === 'gerentewilliam.pinheiro@gmail.com');
  btn.style.display = isAdmin ? '' : 'none';
  let rulesBtn = document.getElementById('rules-tests-btn');
  if (isAdmin && !rulesBtn) {
    rulesBtn = document.createElement('button');
    rulesBtn.id = 'rules-tests-btn';
    rulesBtn.className = 'hfb';
    rulesBtn.style.cssText = 'background:#246e5e;color:#fff;border-color:#62bda8';
    rulesBtn.textContent = '🧪 Testes';
    rulesBtn.onclick = () => { show('rules-tests-scr'); loadRulesTestReport(); };
    btn.insertAdjacentElement('afterend', rulesBtn);
  }
  if (rulesBtn) rulesBtn.style.display = isAdmin ? '' : 'none';
  if (isAdmin && typeof window.startRulesFailureMonitor === 'function') window.startRulesFailureMonitor();
  else if (!isAdmin && typeof window.stopRulesFailureMonitor === 'function') window.stopRulesFailureMonitor();
}

// Switch admin tabs
let _monitoringAutoInterval = null;

function switchAdminTab(tab, btn) {
  ['sponsors','stats','users','metrics','monitoring','mural'].forEach(t => {
    const el = document.getElementById('admin-tab-' + t);
    if (el) el.style.display = t === tab ? '' : 'none';
  });
  document.querySelectorAll('.admin-tab').forEach(b => {
    b.style.background = 'transparent';
    b.style.color = '#aaa';
    b.style.borderColor = '#444';
  });
  if (btn) {
    btn.style.background = '#e94560';
    btn.style.color = '#fff';
    btn.style.borderColor = '#e94560';
  }
  if (tab === 'stats') loadAdminStats();
  if (tab === 'users') { _adminUsersPage = 0; loadAdminUsers(); }
  // Stop auto-refresh when leaving monitoring tab
  if (tab !== 'monitoring' && _monitoringAutoInterval) {
    clearInterval(_monitoringAutoInterval);
    _monitoringAutoInterval = null;
    const btn2 = document.getElementById('mon-auto-btn');
    if (btn2) { btn2.style.background = '#333'; btn2.style.color = '#aaa'; btn2.textContent = '▶ Auto'; }
  }
}

function toggleMonitoringAuto() {
  const btn = document.getElementById('mon-auto-btn');
  if (_monitoringAutoInterval) {
    clearInterval(_monitoringAutoInterval);
    _monitoringAutoInterval = null;
    if (btn) { btn.style.background = '#333'; btn.style.color = '#aaa'; btn.textContent = '▶ Auto'; }
    toast('Auto-refresh desligado', 'info');
  } else {
    _monitoringAutoInterval = setInterval(loadAdminMonitoring, 10000);
    if (btn) { btn.style.background = '#4ecdc4'; btn.style.color = '#000'; btn.textContent = '⏹ Auto (10s)'; }
    toast('Auto-refresh ligado — atualiza a cada 10s', 'info');
    loadAdminMonitoring();
  }
}

async function loadAdminMonitoring() {
  try {
    const data = await trpcQuery('admin.monitoring');
    const now = new Date();
    const timeStr = now.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    const lastEl = document.getElementById('mon-last-update');
    if (lastEl) lastEl.textContent = 'Atualizado: ' + timeStr;

    // Summary cards
    const roomsCount = document.getElementById('mon-rooms-count');
    const playersCount = document.getElementById('mon-players-count');
    const todayMatches = document.getElementById('mon-today-matches');
    const tournamentsCount = document.getElementById('mon-tournaments-count');
    if (roomsCount) roomsCount.textContent = (data.activeRooms || []).length;
    if (playersCount) playersCount.textContent = data.onlinePlayersCount || 0;
    if (todayMatches) todayMatches.textContent = data.todayOnlineMatches || 0;
    if (tournamentsCount) tournamentsCount.textContent = (data.activeTournaments || []).length;

    // Active rooms
    const roomsEl = document.getElementById('mon-rooms-list');
    if (roomsEl) {
      if (!data.activeRooms || data.activeRooms.length === 0) {
        roomsEl.innerHTML = '<div style="color:#555;text-align:center;padding:.8rem;font-size:.75rem">🌅 Nenhuma sala ativa no momento</div>';
      } else {
        roomsEl.innerHTML = data.activeRooms.map(r => {
          const isPlaying = r.status === 'playing';
          const statusDot = isPlaying ? '<span style="color:#e94560">●</span>' : '<span style="color:#4ecdc4">●</span>';
          const statusLabel = isPlaying ? 'Jogando' : 'Aguardando';
          const guestLabel = r.guestName ? escapeRoomText(r.guestName) : '<em style="color:#555">aguardando...</em>';
          const duration = r.updatedAt ? Math.round((Date.now() - new Date(r.updatedAt).getTime()) / 60000) : 0;
          return `<div style="display:flex;justify-content:space-between;align-items:center;padding:.45rem .6rem;background:#0f0f23;border-radius:6px;border:1px solid #222">
            <div style="flex:1;min-width:0">
              <div style="font-size:.78rem;font-weight:600;color:#fff">${escapeRoomText(r.hostName)} <span style="color:#555">vs</span> ${guestLabel}</div>
              <div style="font-size:.6rem;color:#666;margin-top:.1rem">${statusDot} ${statusLabel} &middot; Sala <code style="color:#4ecdc4">${r.code}</code> &middot; ${r.mode.toUpperCase()}</div>
            </div>
            <div style="font-size:.6rem;color:#555;flex-shrink:0;margin-left:.5rem">${duration}min</div>
          </div>`;
        }).join('');
      }
    }

    // Active tournaments
    const tourEl = document.getElementById('mon-tournaments-list');
    if (tourEl) {
      if (!data.activeTournaments || data.activeTournaments.length === 0) {
        tourEl.innerHTML = '<div style="color:#555;text-align:center;padding:.8rem;font-size:.75rem">🏆 Nenhum torneio ativo</div>';
      } else {
        tourEl.innerHTML = data.activeTournaments.map(t => {
          const statusLabel = t.status === 'registering' ? '✅ Inscrevendo' : '🔴 Em andamento';
          const players = (t.players || []).filter(p => !p.eliminated).map(p => p.userName).join(', ');
          return `<div style="padding:.5rem .6rem;background:#0f0f23;border-radius:6px;border:1px solid #222">
            <div style="display:flex;justify-content:space-between;align-items:center">
              <div style="font-size:.78rem;font-weight:600;color:#a29bfe">${escapeRoomText(t.name)}</div>
              <div style="font-size:.6rem;color:#888">${statusLabel}</div>
            </div>
            <div style="font-size:.62rem;color:#666;margin-top:.2rem">${t.currentPlayers}/${t.maxPlayers} jogadores &middot; Rodada ${t.currentRound + 1}/${t.totalRounds}</div>
            ${players ? `<div style="font-size:.58rem;color:#555;margin-top:.15rem;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">👥 ${escapeRoomText(players)}</div>` : ''}
          </div>`;
        }).join('');
      }
    }

    // Recent online matches
    const matchesEl = document.getElementById('mon-matches-list');
    if (matchesEl) {
      if (!data.recentOnlineMatches || data.recentOnlineMatches.length === 0) {
        matchesEl.innerHTML = '<div style="color:#555;text-align:center;padding:.8rem;font-size:.75rem">🎮 Nenhuma partida online registrada ainda</div>';
      } else {
        matchesEl.innerHTML = data.recentOnlineMatches.map(m => {
          const date = new Date(m.playedAt);
          const timeStr2 = date.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
          const dur = m.durationSeconds ? Math.round(m.durationSeconds / 60) + 'min' : '-';
          const wo = m.isWalkover ? ' 🚩WO' : '';
          const tourBadge = m.tournamentId ? ' 🏆' : '';
          return `<div style="display:flex;justify-content:space-between;align-items:center;padding:.4rem .6rem;background:#0f0f23;border-radius:6px;border:1px solid #222">
            <div style="flex:1;min-width:0">
              <div style="font-size:.75rem;font-weight:600;color:#fff;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escapeRoomText(m.player1Name)} <span style="color:#e94560">${m.scoreP1}×${m.scoreP2}</span> ${escapeRoomText(m.player2Name)}${wo}${tourBadge}</div>
              <div style="font-size:.6rem;color:#555;margin-top:.1rem">${timeStr2} &middot; ${m.mode.toUpperCase()} &middot; ${dur}</div>
            </div>
          </div>`;
        }).join('');
      }
    }
  } catch (e) {
    console.error('Admin monitoring error:', e);
    toast('Erro ao carregar monitor', 'error');
  }
}

// ─── SPONSORS ───
function escapeSponsorText(value) {
  return String(value == null ? '' : value).replace(/[&<>'"]/g, function(char) {
    return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[char];
  });
}

function safeSponsorUrl(value, allowBlob) {
  try {
    const parsed = new URL(String(value || ''));
    return parsed.protocol === 'https:' || (allowBlob && parsed.protocol === 'blob:') ? parsed.href : '';
  } catch (_) {
    return '';
  }
}

// Imagem ou vídeo: arquivo enviado pelo painel e guardado no próprio site, ou https de fora.
// Cópia de SPONSOR_MEDIA_PATH (shared/sponsorMedia.ts); patrocinadorPainel.test.ts confere que são iguais.
function safeSponsorMediaUrl(value, allowBlob) {
  if (/^\/manus-storage\/sponsors\/[A-Za-z0-9_-]{6,32}\.(?:png|jpg|jpeg|webp|gif|mp4|webm)$/.test(String(value || ''))) return String(value);
  return safeSponsorUrl(value, allowBlob);
}

async function loadAdminSponsors() {
  const list = document.getElementById('admin-sponsor-list');
  if (!list) return;
  list.innerHTML = '<div style="color:#666;text-align:center;padding:2rem">Carregando...</div>';
  try {
    const sponsors = await trpcQuery('sponsor.listAll');
    if (!sponsors || sponsors.length === 0) {
      list.innerHTML = '<div style="color:#666;text-align:center;padding:2rem">Nenhum patrocinador cadastrado.</div>';
      return;
    }
    list.innerHTML = sponsors.map(s => {
      const mediaUrl = safeSponsorMediaUrl(s.mediaUrl);
      const name = escapeSponsorText(s.name);
      return `
      <div style="background:#1a1a2e;border:1px solid #333;border-radius:10px;padding:.8rem;display:flex;gap:.8rem;align-items:center">
        <div style="width:60px;height:60px;border-radius:8px;overflow:hidden;flex-shrink:0;background:#000">
          ${s.mediaType === 'video'
            ? `<video src="${mediaUrl}" style="width:100%;height:100%;object-fit:cover" muted></video>`
            : `<img src="${mediaUrl}" style="width:100%;height:100%;object-fit:cover" alt="${name}">`}
        </div>
        <div style="flex:1;min-width:0">
          <div style="color:#fff;font-weight:600;font-size:.85rem;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${name}</div>
          <div style="color:#888;font-size:.7rem">${s.position === 'top' ? 'Topo' : 'Rodap\u00e9'} \u2022 ${s.active ? '\u2705 Ativo' : '\u274c Inativo'} \u2022 ${s.slideDuration}s${s.dailyImpressionGoal > 0 ? ' \u2022 Meta: ' + s.dailyImpressionGoal.toLocaleString('pt-BR') + '/dia' : ''}${(() => { const t = new Date().toISOString().slice(0,10); if (s.startDate && s.startDate > t) return ' \u2022 \u23f3 Agendada (' + s.startDate + ')'; if (s.endDate && s.endDate < t) return ' \u2022 \u26d4 Encerrada (' + s.endDate + ')'; if (s.startDate || s.endDate) return ' \u2022 \ud83d\udfe2 ' + (s.startDate || '...') + ' a ' + (s.endDate || '...'); return ''; })()}</div>
        </div>
        <div style="display:flex;gap:.3rem">
          <button onclick="editSponsor(${s.id})" style="background:#333;color:#fff;border:none;padding:.4rem .6rem;border-radius:6px;cursor:pointer;font-size:.75rem">\u270f\ufe0f</button>
          <button onclick="adminDeleteSponsor(${s.id})" style="background:#ff4444;color:#fff;border:none;padding:.4rem .6rem;border-radius:6px;cursor:pointer;font-size:.75rem">\ud83d\uddd1\ufe0f</button>
        </div>
      </div>
    `;
    }).join('');
  } catch (e) {
    list.innerHTML = '<div style="color:#ff4444;text-align:center;padding:2rem">Erro ao carregar patrocinadores.</div>';
  }
}

var _editingSponsorId = null;

function openSponsorForm(sponsor) {
  _editingSponsorId = sponsor ? sponsor.id : null;
  document.getElementById('sf-title').textContent = sponsor ? 'Editar Patrocinador' : 'Novo Patrocinador';
  document.getElementById('sf-name').value = sponsor ? sponsor.name : '';
  document.getElementById('sf-link').value = sponsor ? (sponsor.linkUrl || '') : '';
  document.getElementById('sf-position').value = sponsor ? sponsor.position : 'bottom';
  document.getElementById('sf-duration').value = sponsor ? sponsor.slideDuration : 8;
  document.getElementById('sf-active').checked = sponsor ? !!sponsor.active : true;
  const orderEl = document.getElementById('sf-order');
  if (orderEl) orderEl.value = sponsor ? (sponsor.displayOrder || 0) : 0;
  const goalEl = document.getElementById('sf-goal');
  if (goalEl) goalEl.value = sponsor ? (sponsor.dailyImpressionGoal || 0) : 0;
  const startEl = document.getElementById('sf-start-date');
  if (startEl) startEl.value = sponsor ? (sponsor.startDate || '') : '';
  const endEl = document.getElementById('sf-end-date');
  if (endEl) endEl.value = sponsor ? (sponsor.endDate || '') : '';
  const mediaTypeEl = document.getElementById('sf-media-type');
  if (mediaTypeEl) mediaTypeEl.value = sponsor ? (sponsor.mediaType || 'image') : 'image';
  // O navegador guarda o arquivo escolhido antes: sem limpar, salvar mandaria a imagem de outro patrocinador.
  document.getElementById('sf-media-file').value = '';
  const preview = document.getElementById('sf-media-preview');
  const safeMediaUrl = sponsor ? safeSponsorMediaUrl(sponsor.mediaUrl) : '';
  if (sponsor && safeMediaUrl) {
    preview.style.display = 'block';
    preview.innerHTML = '';
    const media = document.createElement(sponsor.mediaType === 'video' ? 'video' : 'img');
    media.src = safeMediaUrl;
    media.style.cssText = 'max-width:100%;max-height:120px';
    if (sponsor.mediaType === 'video') media.controls = true;
    preview.appendChild(media);
    preview.dataset.url = safeMediaUrl;
    preview.dataset.type = sponsor.mediaType;
  } else {
    preview.style.display = 'none';
    preview.innerHTML = '';
    preview.dataset.url = '';
    preview.dataset.type = 'image';
  }
  const errEl = document.getElementById('sf-error');
  if (errEl) errEl.style.display = 'none';
  // Atualizar preview ao vivo do banner
  if (sponsor && safeMediaUrl) {
    updateBannerPreview(safeMediaUrl, sponsor.mediaType || 'image');
  } else {
    var ph = document.getElementById('sf-preview-placeholder');
    var pc = document.getElementById('sf-preview-content');
    var pl = document.getElementById('sf-preview-label');
    if (ph) ph.style.display = '';
    if (pc) { pc.style.display = 'none'; pc.innerHTML = ''; }
    if (pl) pl.style.display = 'none';
  }
  openModal('m-sponsor-form');
}

async function editSponsor(id) {
  try {
    const sponsor = await trpcQuery('sponsor.getById', { id });
    if (sponsor) openSponsorForm(sponsor);
  } catch (e) {
    toast('Erro ao carregar patrocinador', 'error');
  }
}

// Preview sponsor media before upload
function previewSponsorMedia(input) {
  const file = input.files[0];
  if (!file) return;
  const preview = document.getElementById('sf-media-preview');
  const isVideo = file.type.startsWith('video/');
  const mediaTypeEl = document.getElementById('sf-media-type');
  if (mediaTypeEl) mediaTypeEl.value = isVideo ? 'video' : 'image';
  preview.style.display = 'block';
  const url = URL.createObjectURL(file);
  preview.innerHTML = isVideo
    ? `<video src="${url}" style="max-width:100%;max-height:120px" controls></video>`
    : `<img src="${url}" style="max-width:100%;max-height:120px">`;
  preview.dataset.pendingFile = 'true';
  // Atualizar preview ao vivo do banner
  updateBannerPreview(url, isVideo ? 'video' : 'image');
}
function updateBannerPreview(mediaUrl, mediaType) {
  var placeholder = document.getElementById('sf-preview-placeholder');
  var content = document.getElementById('sf-preview-content');
  var label = document.getElementById('sf-preview-label');
  if (!content) return;
  const safeMediaUrl = safeSponsorMediaUrl(mediaUrl, String(mediaUrl || '').startsWith('blob:'));
  if (!safeMediaUrl) {
    if (placeholder) placeholder.style.display = '';
    content.style.display = 'none';
    content.innerHTML = '';
    if (label) label.style.display = 'none';
    return;
  }
  if (placeholder) placeholder.style.display = 'none';
  content.style.display = 'block';
  if (label) label.style.display = 'block';
  content.innerHTML = '';
  const media = document.createElement(mediaType === 'video' ? 'video' : 'img');
  media.src = safeMediaUrl;
  media.style.cssText = 'max-height:48px;max-width:80%;object-fit:contain;border-radius:4px';
  if (mediaType === 'video') {
    media.autoplay = true;
    media.muted = true;
    media.loop = true;
  }
  content.appendChild(media);
}

// Upload sponsor media to S3
async function uploadSponsorMedia() {
  const input = document.getElementById('sf-media-file');
  const file = input.files[0];
  if (!file) return null;
  const reader = new FileReader();
  return new Promise((resolve, reject) => {
    reader.onload = async function() {
      try {
        const base64 = reader.result.split(',')[1];
        const result = await trpcMutation('sponsor.uploadMedia', {
          fileName: file.name,
          fileData: base64,
          contentType: file.type
        });
        resolve(result.url);
      } catch (e) {
        reject(e);
      }
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

async function saveSponsor() {
  const name = document.getElementById('sf-name').value.trim();
  const preview = document.getElementById('sf-media-preview');
  let mediaUrl = preview.dataset.url || '';
  const mediaType = document.getElementById('sf-media-type').value || 'image';
  // "site.com.br" sem https:// é o jeito normal de digitar no celular: completa antes de conferir.
  const linkTyped = document.getElementById('sf-link').value.trim();
  const linkUrl = linkTyped ? safeSponsorUrl(/^[a-z][a-z0-9+.-]*:\/\//i.test(linkTyped) ? linkTyped : 'https://' + linkTyped) : null;
  const position = document.getElementById('sf-position').value;
  const slideDuration = parseInt(document.getElementById('sf-duration').value) || 8;
  const active = document.getElementById('sf-active').checked ? 1 : 0;
  const displayOrder = parseInt(document.getElementById('sf-order').value) || 0;
  const dailyImpressionGoal = parseInt(document.getElementById('sf-goal').value) || 0;
  const startDate = document.getElementById('sf-start-date').value || null;
  const endDate = document.getElementById('sf-end-date').value || null;
  const errEl = document.getElementById('sf-error');

  if (!name) { if(errEl){errEl.textContent='Nome \u00e9 obrigat\u00f3rio';errEl.style.display='';} return; }
  if (linkUrl === '') { if(errEl){errEl.textContent='Link inv\u00e1lido. Use um endere\u00e7o que comece com https://';errEl.style.display='';} return; }

  const submitBtn = document.getElementById('sf-submit');
  submitBtn.textContent = 'Salvando...';
  submitBtn.disabled = true;

  try {
    // Upload file if pending
    const fileInput = document.getElementById('sf-media-file');
    if (fileInput.files[0]) {
      mediaUrl = await uploadSponsorMedia();
    }
    if (!mediaUrl) { if(errEl){errEl.textContent='Envie uma imagem ou v\u00eddeo';errEl.style.display='';} submitBtn.textContent='Salvar';submitBtn.disabled=false; return; }

    if (_editingSponsorId) {
      await trpcMutation('sponsor.update', { id: _editingSponsorId, name, mediaUrl, mediaType, linkUrl, position, slideDuration, active, displayOrder, dailyImpressionGoal, startDate, endDate });
      toast('Patrocinador atualizado!', 'success');
    } else {
      await trpcMutation('sponsor.create', { name, mediaUrl, mediaType, linkUrl, position, slideDuration, active, displayOrder, dailyImpressionGoal, startDate, endDate });
      toast('Patrocinador criado!', 'success');
    }
    closeModal('m-sponsor-form');
    loadAdminSponsors();
  } catch (e) {
    toast('Erro ao salvar: ' + (e.message || e), 'error');
    if(errEl){errEl.textContent='Erro: '+(e.message||e);errEl.style.display='';}
  } finally {
    submitBtn.textContent = 'Salvar';
    submitBtn.disabled = false;
  }
}

function closeSponsorForm() {
  closeModal('m-sponsor-form');
}

async function adminDeleteSponsor(id) {
  if (!confirm('Excluir este patrocinador?')) return;
  try {
    await trpcMutation('sponsor.delete', { id });
    toast('Patrocinador exclu\u00eddo', 'success');
    loadAdminSponsors();
  } catch (e) {
    toast('Erro ao excluir', 'error');
  }
}

// ─── MURAL DE RECADOS ───
// MURAL:INICIO
var _muralAdminList = [];
var _muralEditingId = null;

/** Home: mostra os recados que valem hoje. Texto sempre por textContent (nunca HTML) e qualquer falha esconde o painel. */
async function refreshHomeMural() {
  const box = document.getElementById('hm-mural');
  const list = document.getElementById('hm-mural-list');
  if (!box || !list) return;
  try {
    const notices = await trpcQuery('mural.listActive');
    list.textContent = '';
    (Array.isArray(notices) ? notices : []).forEach(function(n) {
      const li = document.createElement('li');
      const title = document.createElement('b');
      title.textContent = String(n && n.title != null ? n.title : '');
      const body = document.createElement('p');
      body.textContent = String(n && n.body != null ? n.body : '');
      li.appendChild(title);
      li.appendChild(body);
      list.appendChild(li);
    });
    box.hidden = list.children.length === 0;
  } catch (_) {
    box.hidden = true;
  }
}

/** AAAA-MM-DD -> DD/MM/AAAA (a data já é o dia de Brasília; sem conversão de fuso). */
function formatMuralDate(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''));
  return m ? m[3] + '/' + m[2] + '/' + m[1] : '';
}

function muralStatusLabel(status) {
  return ({ no_ar: '\ud83d\udfe2 No ar', agendado: '\u23f3 Agendado', vencido: '\u26d4 Vencido', desligado: '\u274c Desligado' })[status] || '';
}

function setMuralError(message) {
  const el = document.getElementById('mu-error');
  if (!el) return;
  el.textContent = message || '';
  el.style.display = message ? 'block' : 'none';
}

async function loadAdminMural() {
  const list = document.getElementById('admin-mural-list');
  if (!list) return;
  list.textContent = 'Carregando...';
  if (typeof loadAdminBirthdays === 'function') loadAdminBirthdays();
  try {
    const notices = await trpcQuery('mural.listAll');
    _muralAdminList = Array.isArray(notices) ? notices : [];
    list.textContent = '';
    if (!_muralAdminList.length) {
      list.textContent = 'Nenhum recado ainda. Escreva o primeiro acima.';
      return;
    }
    _muralAdminList.forEach(function(n) {
      const card = document.createElement('div');
      card.style.cssText = 'background:#1a1a2e;border:1px solid #333;border-radius:10px;padding:.7rem;display:flex;flex-direction:column;gap:.35rem';
      const title = document.createElement('div');
      title.style.cssText = 'color:#fff;font-weight:700;font-size:.85rem;overflow-wrap:anywhere';
      title.textContent = n.title;
      const body = document.createElement('div');
      body.style.cssText = 'color:#ccc;font-size:.78rem;white-space:pre-line;overflow-wrap:anywhere';
      body.textContent = n.body;
      const meta = document.createElement('div');
      meta.style.cssText = 'color:#888;font-size:.7rem';
      const range = n.startDate || n.endDate
        ? ' \u2022 ' + (n.startDate ? formatMuralDate(n.startDate) : '...') + ' a ' + (n.endDate ? formatMuralDate(n.endDate) : '...')
        : '';
      meta.textContent = muralStatusLabel(n.status) + range;
      const actions = document.createElement('div');
      actions.style.cssText = 'display:flex;gap:.3rem;flex-wrap:wrap';
      const mk = function(label, fn) {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = label;
        b.style.cssText = 'background:#333;color:#fff;border:none;padding:.4rem .6rem;border-radius:6px;cursor:pointer;font-size:.75rem';
        b.onclick = fn;
        return b;
      };
      actions.appendChild(mk(n.active ? 'Desligar' : 'Ligar', function() { toggleMuralNotice(n.id, !n.active); }));
      actions.appendChild(mk('Editar', function() { editMuralNotice(n.id); }));
      const del = mk('Excluir', function() { deleteMuralNotice(n.id); });
      del.style.background = '#ff4444';
      actions.appendChild(del);
      card.appendChild(title);
      card.appendChild(body);
      card.appendChild(meta);
      card.appendChild(actions);
      list.appendChild(card);
    });
  } catch (e) {
    list.textContent = 'Erro ao carregar o mural.' + (e && e.message ? ' ' + e.message : '');
  }
}

function resetMuralForm() {
  _muralEditingId = null;
  const set = function(id, v) { const el = document.getElementById(id); if (el) el.value = v; };
  set('mu-title', '');
  set('mu-body', '');
  set('mu-start', '');
  set('mu-end', '');
  const active = document.getElementById('mu-active');
  if (active) active.checked = true;
  const title = document.getElementById('mu-form-title');
  if (title) title.textContent = 'Novo recado';
  const save = document.getElementById('mu-save');
  if (save) save.textContent = 'Publicar recado';
  const cancel = document.getElementById('mu-cancel');
  if (cancel) cancel.style.display = 'none';
  setMuralError('');
}

function cancelMuralEdit() { resetMuralForm(); }

function editMuralNotice(id) {
  const n = _muralAdminList.find(function(x) { return x.id === id; });
  if (!n) return;
  _muralEditingId = id;
  document.getElementById('mu-title').value = n.title;
  document.getElementById('mu-body').value = n.body;
  document.getElementById('mu-start').value = n.startDate || '';
  document.getElementById('mu-end').value = n.endDate || '';
  document.getElementById('mu-active').checked = !!n.active;
  document.getElementById('mu-form-title').textContent = 'Editando recado';
  document.getElementById('mu-save').textContent = 'Salvar alterações';
  document.getElementById('mu-cancel').style.display = '';
  setMuralError('');
  document.getElementById('mu-title').focus();
}

async function saveMuralNotice(ev) {
  if (ev && ev.preventDefault) ev.preventDefault();
  const save = document.getElementById('mu-save');
  const payload = {
    title: document.getElementById('mu-title').value,
    body: document.getElementById('mu-body').value,
    active: document.getElementById('mu-active').checked ? 1 : 0,
    startDate: document.getElementById('mu-start').value || null,
    endDate: document.getElementById('mu-end').value || null,
  };
  if (save) save.disabled = true;
  setMuralError('');
  try {
    if (_muralEditingId != null) {
      payload.id = _muralEditingId;
      await trpcMutation('mural.update', payload);
    } else {
      await trpcMutation('mural.create', payload);
    }
    toast(_muralEditingId != null ? 'Recado atualizado' : 'Recado publicado', 'success');
    resetMuralForm();
    loadAdminMural();
  } catch (e) {
    setMuralError((e && e.message) || 'N\u00e3o foi poss\u00edvel salvar o recado.');
  } finally {
    if (save) save.disabled = false;
  }
}

async function toggleMuralNotice(id, active) {
  try {
    await trpcMutation('mural.update', { id: id, active: active ? 1 : 0 });
    loadAdminMural();
  } catch (e) {
    toast('Erro ao alterar o recado', 'error');
  }
}

async function deleteMuralNotice(id) {
  if (!confirm('Excluir este recado?')) return;
  try {
    await trpcMutation('mural.delete', { id: id });
    if (_muralEditingId === id) resetMuralForm();
    toast('Recado exclu\u00eddo', 'success');
    loadAdminMural();
  } catch (e) {
    toast('Erro ao excluir', 'error');
  }
}
// MURAL:FIM

// ─── ANIVERSARIANTES ───
// ANIVERSARIO:INICIO
var _BIRTHDAY_WEEKDAYS = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 's\u00e1b'];

// Cada pedido tem um n\u00famero: um pedido mais novo ou a troca de conta invalida as respostas que ainda est\u00e3o a caminho.
var _birthdayHomeReq = 0;
var _birthdayCardReq = 0;
var _birthdayAdminReq = 0;
/** Conta para a qual o cart\u00e3o do perfil foi aberto; vai em todo pedido e o servidor recusa se a sess\u00e3o j\u00e1 \u00e9 de outra. */
var _birthdayOwnerId = null;

function birthdayLoggedIn() {
  try { return !!JSON.parse(localStorage.getItem('truco_local_user') || 'null'); } catch (_) { return false; }
}

/** "hoje!" ou "qui 24/12" (o servidor já manda o dia e o mês de Brasília; sem conversão de fuso). */
function birthdayDayLabel(b) {
  if (b && b.isToday) return 'hoje! \ud83c\udf89';
  const pad = function(n) { return String(n).padStart(2, '0'); };
  return (_BIRTHDAY_WEEKDAYS[b.weekday] || '') + ' ' + pad(b.day) + '/' + pad(b.month);
}

/** Home: aniversariantes da semana (só com login). Texto sempre por textContent; qualquer falha esconde a faixa. */
async function refreshHomeBirthdays() {
  const box = document.getElementById('hm-birthdays');
  const list = document.getElementById('hm-birthdays-list');
  if (!box || !list) return;
  const req = ++_birthdayHomeReq;
  const hide = function() { list.textContent = ''; box.hidden = true; };
  if (!birthdayLoggedIn()) { hide(); return; }
  try {
    const items = await trpcQuery('birthday.thisWeek');
    if (req !== _birthdayHomeReq) return;
    if (!birthdayLoggedIn()) { hide(); return; } // saiu da conta enquanto a resposta vinha
    list.textContent = '';
    (Array.isArray(items) ? items : []).forEach(function(b) {
      const li = document.createElement('li');
      const name = document.createElement('b');
      name.textContent = String(b && b.firstName != null ? b.firstName : '');
      const when = document.createElement('span');
      when.textContent = birthdayDayLabel(b || {});
      li.appendChild(name);
      li.appendChild(when);
      if (b && b.isToday) li.style.borderColor = 'var(--hm-cream)';
      list.appendChild(li);
    });
    box.hidden = list.children.length === 0;
  } catch (_) {
    if (req === _birthdayHomeReq) hide();
  }
}

/**
 * A conta desta aba mudou (login ou sa\u00edda, aqui ou em outra aba; chamado pela saveLocalUser). O cart\u00e3o e o painel da
 * conta anterior saem da tela, as respostas dela passam a ser ignoradas e a faixa da Home \u00e9 refeita para a conta atual.
 */
function onBirthdayAccountChanged() {
  _birthdayCardReq++;
  _birthdayAdminReq++;
  _birthdayOwnerId = null;
  ['profile-birthday', 'admin-birthdays-counts', 'admin-birthdays-list'].forEach(function(id) {
    const el = document.getElementById(id);
    if (el) el.textContent = '';
  });
  refreshHomeBirthdays();
}

/** Trava campos e bot\u00f5es enquanto h\u00e1 um pedido a caminho (ou enquanto a data guardada ainda n\u00e3o chegou). */
function setBirthdayBusy(busy) {
  ['bd-date', 'bd-show', 'bd-save', 'bd-remove'].forEach(function(id) {
    const el = document.getElementById(id);
    if (!el) return;
    el.disabled = busy;
    el.style.opacity = busy ? '.55' : '';
  });
}

function setBirthdayMsg(text, bad) {
  const el = document.getElementById('bd-msg');
  if (!el) return;
  el.textContent = text || '';
  el.style.color = bad ? 'var(--red)' : 'var(--txt3)';
}

/**
 * Perfil: o jogador informa a data e decide se autoriza aparecer no mural. Tudo montado com DOM (nada de HTML de fora).
 * `ownerId` \u00e9 a conta do perfil que est\u00e1 na tela.
 */
async function renderBirthdayCard(ownerId) {
  const box = document.getElementById('profile-birthday');
  if (!box) return;
  const req = ++_birthdayCardReq;
  _birthdayOwnerId = ownerId;
  box.textContent = '';
  const mk = function(tag, css, text) {
    const el = document.createElement(tag);
    if (css) el.style.cssText = css;
    if (text != null) el.textContent = text;
    return el;
  };
  box.appendChild(mk('div', 'font-size:.7rem;color:var(--txt3);text-transform:uppercase;letter-spacing:.1em', 'Anivers\u00e1rio'));
  box.appendChild(mk('strong', 'display:block;font-size:.92rem;color:var(--txt);margin:.15rem 0 .4rem', '\ud83c\udf82 Mural de aniversariantes'));
  box.appendChild(mk('p', 'margin:0 0 .5rem;font-size:.72rem;color:var(--txt3);line-height:1.35',
    'S\u00f3 para maiores de 18 anos. A data fica guardada s\u00f3 se voc\u00ea salvar, e voc\u00ea pode remov\u00ea-la quando quiser. Sem a sua autoriza\u00e7\u00e3o, ningu\u00e9m v\u00ea nada.'));
  const row = mk('div', 'display:flex;gap:.5rem;flex-wrap:wrap;align-items:center;margin-bottom:.5rem');
  const lbl = mk('label', 'font-size:.75rem;color:var(--txt2)', 'Data de nascimento ');
  const date = document.createElement('input');
  date.type = 'date';
  date.id = 'bd-date';
  date.min = '1900-01-01';
  date.style.cssText = 'background:var(--surf2);color:var(--txt);border:1px solid var(--bdr2);border-radius:var(--r);padding:.4rem;font:inherit';
  lbl.appendChild(date);
  row.appendChild(lbl);
  box.appendChild(row);
  const consent = mk('label', 'display:flex;gap:.45rem;align-items:flex-start;font-size:.75rem;color:var(--txt2);line-height:1.35;margin-bottom:.55rem');
  const check = document.createElement('input');
  check.type = 'checkbox';
  check.id = 'bd-show';
  check.style.marginTop = '.15rem';
  consent.appendChild(check);
  consent.appendChild(mk('span', null, 'Quero aparecer no mural de aniversariantes da semana, para os outros jogadores. Aparece s\u00f3 o meu primeiro nome e o dia (nunca o ano nem a idade).'));
  box.appendChild(consent);
  const actions = mk('div', 'display:flex;gap:.5rem;flex-wrap:wrap');
  const save = mk('button', 'background:var(--gold);border:0;color:#fff;border-radius:var(--r);padding:.45rem .8rem;cursor:pointer;font-family:inherit;font-weight:700;font-size:.75rem', 'Salvar');
  save.type = 'button';
  save.id = 'bd-save';
  save.onclick = saveMyBirthday;
  const remove = mk('button', 'background:transparent;border:1px solid var(--bdr2);color:var(--txt2);border-radius:var(--r);padding:.45rem .8rem;cursor:pointer;font-family:inherit;font-size:.75rem', 'Remover minha data');
  remove.type = 'button';
  remove.id = 'bd-remove';
  remove.onclick = removeMyBirthday;
  actions.appendChild(save);
  actions.appendChild(remove);
  box.appendChild(actions);
  const msg = mk('div', 'font-size:.72rem;margin-top:.45rem;min-height:1em');
  msg.id = 'bd-msg';
  msg.setAttribute('role', 'status');
  box.appendChild(msg);
  // Sem saber o que est\u00e1 guardado, nada pode ser salvo por cima nem removido.
  setBirthdayBusy(true);
  try {
    const mine = await trpcQuery('birthday.getMine', { expectedUserId: ownerId });
    if (req !== _birthdayCardReq) return;
    date.value = (mine && mine.birthDate) || '';
    check.checked = !!(mine && mine.showOnMural);
    setBirthdayBusy(false);
  } catch (_) {
    if (req !== _birthdayCardReq) return;
    setBirthdayMsg('N\u00e3o foi poss\u00edvel carregar o seu anivers\u00e1rio agora. Toque em Atualizar, logo abaixo.', true);
  }
}

async function saveMyBirthday() {
  const date = document.getElementById('bd-date');
  const check = document.getElementById('bd-show');
  if (!date || !check || date.disabled) return;
  if (!date.value) { setBirthdayMsg('Escolha a data de nascimento.', true); return; }
  const req = ++_birthdayCardReq;
  const sent = { birthDate: date.value, showOnMural: !!check.checked, expectedUserId: _birthdayOwnerId };
  setBirthdayBusy(true);
  setBirthdayMsg('Salvando...', false);
  try {
    await trpcMutation('birthday.saveMine', sent);
    refreshHomeBirthdays();
    if (req !== _birthdayCardReq) return;
    setBirthdayMsg(sent.showOnMural ? 'Salvo. Voc\u00ea aparece no mural na semana do seu anivers\u00e1rio.' : 'Salvo. Ningu\u00e9m al\u00e9m de voc\u00ea v\u00ea a sua data.', false);
  } catch (e) {
    if (req !== _birthdayCardReq) return;
    setBirthdayMsg((e && e.message) || 'N\u00e3o foi poss\u00edvel salvar.', true);
  }
  setBirthdayBusy(false);
}

async function removeMyBirthday() {
  const date = document.getElementById('bd-date');
  const check = document.getElementById('bd-show');
  if (!date || !check || date.disabled) return;
  if (!confirm('Remover a sua data de nascimento?')) return;
  const req = ++_birthdayCardReq;
  setBirthdayBusy(true);
  setBirthdayMsg('Removendo...', false);
  try {
    await trpcMutation('birthday.removeMine', { expectedUserId: _birthdayOwnerId });
    refreshHomeBirthdays();
    if (req !== _birthdayCardReq) return;
    date.value = '';
    check.checked = false;
    setBirthdayMsg('Data removida.', false);
  } catch (e) {
    if (req !== _birthdayCardReq) return;
    setBirthdayMsg((e && e.message) || 'N\u00e3o foi poss\u00edvel remover.', true);
  }
  setBirthdayBusy(false);
}

/** Painel: quantos informaram, quantos autorizaram e quem faz anivers\u00e1rio nesta semana. */
async function loadAdminBirthdays() {
  const counts = document.getElementById('admin-birthdays-counts');
  const list = document.getElementById('admin-birthdays-list');
  if (!counts || !list) return;
  const req = ++_birthdayAdminReq;
  counts.textContent = 'Carregando...';
  list.textContent = '';
  try {
    const o = await trpcQuery('birthday.adminOverview');
    if (req !== _birthdayAdminReq) return;
    counts.textContent = o.registered + ' informaram a data \u00b7 ' + o.visible + ' autorizaram aparecer';
    if (!o.week || !o.week.length) {
      const li = document.createElement('li');
      li.textContent = 'Ningu\u00e9m fazendo anivers\u00e1rio nesta semana.';
      list.appendChild(li);
      return;
    }
    o.week.forEach(function(b) {
      const li = document.createElement('li');
      li.textContent = b.firstName + ' \u2014 ' + birthdayDayLabel(b);
      list.appendChild(li);
    });
  } catch (e) {
    if (req !== _birthdayAdminReq) return;
    counts.textContent = 'Erro ao carregar os aniversariantes.' + (e && e.message ? ' ' + e.message : '');
  }
}
// ANIVERSARIO:FIM

// ─── STATS ───
// PAINEL-JOGADORES:INICIO
/** Data civil de Brasília no contrato fixo UTC-03:00 (sem horário de verão histórico), igual ao servidor. */
function formatBrtDate(iso) {
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return '-';
  return new Date(t - 3 * 3600000).toLocaleDateString('pt-BR', { timeZone: 'UTC' });
}
var adminPanelEpoch = 0;
function adminPanelEl(id) { return document.getElementById(id); }
function adminPanelFill(id, html) { const el = adminPanelEl(id); if (el) el.innerHTML = html; }
function adminPanelStatus(msg) { const el = adminPanelEl('po-status'); if (el) el.textContent = msg || ''; }
function clearPlayerOverview(msg) {
  ['po-total', 'po-active', 'po-inactive', 'po-never', 'po-day', 'po-week', 'po-fortnight', 'po-month'].forEach(id => {
    const el = adminPanelEl(id); if (el) el.textContent = '-';
  });
  ['po-weekly', 'po-monthly', 'po-peak', 'po-inactive-list'].forEach(id => adminPanelFill(id, ''));
  adminPanelStatus(msg || '');
}
// Troca de conta, saída ou sessão revogada: apaga o que o painel mostrava e invalida resposta que ainda esteja a caminho.
function onAdminPanelAccountChanged() {
  adminPanelEpoch++;
  clearPlayerOverview('');
}
function renderPlayerOverview(o) {
  if (!o) return;
  const n = v => Number(v || 0).toLocaleString('pt-BR');
  const set = (id, v) => { const el = adminPanelEl(id); if (el) el.textContent = n(v); };
  set('po-total', o.players.total); set('po-active', o.players.active);
  set('po-inactive', o.players.inactive); set('po-never', o.players.neverPlayed);
  set('po-day', o.periods.day); set('po-week', o.periods.week);
  set('po-fortnight', o.periods.fortnight); set('po-month', o.periods.month);
  const brDay = iso => iso.slice(8, 10) + '/' + iso.slice(5, 7);
  const parcial = p => p ? ' <span style="color:#888">(em andamento)</span>' : '';
  adminPanelFill('po-weekly', o.weekly.map(w =>
    '<div>Semana de ' + brDay(w.week) + ': <b>' + n(w.matches) + '</b> partidas, <b>' + n(w.newPlayers) + '</b> jogadores novos' + parcial(w.partial) + '</div>').join(''));
  adminPanelFill('po-monthly', o.monthly.map(m =>
    '<div>' + m.month.slice(5, 7) + '/' + m.month.slice(0, 4) + ': <b>' + n(m.matches) + '</b> partidas' + parcial(m.partial) + '</div>').join(''));
  const maxH = Math.max(1, ...o.peakHours.map(h => h.matches));
  adminPanelFill('po-peak', o.peakHours.length ? o.peakHours.map(h =>
    '<div style="display:flex;align-items:center;gap:.4rem"><span style="min-width:2.6rem">' + String(h.hour).padStart(2, '0') + 'h</span>' +
    '<span style="display:inline-block;height:8px;border-radius:4px;background:#e94560;width:' + Math.max(2, Math.round(h.matches / maxH * 100)) + 'px"></span> ' + n(h.matches) + '</div>').join('') : '<span style="color:#666">Sem partidas nos últimos 30 dias</span>');
  adminPanelFill('po-inactive-list', (o.inactivePlayers.length ? o.inactivePlayers.map(p =>
    '<div style="display:flex;justify-content:space-between;gap:.5rem"><span>' + escapeRoomText(p.name || p.email || 'Anônimo') + '</span>' +
    '<span style="color:#888;flex-shrink:0">' + formatBrtDate(p.lastActivity) + '</span></div>').join('')
    : '<span style="color:#666">Nenhum inativo</span>') +
    (o.inactiveListTruncated ? '<div style="color:#888;margin-top:.3rem">Mostrando os 100 mais antigos.</div>' : ''));
  adminPanelStatus('');
}
async function loadPlayerOverview() {
  const epoch = ++adminPanelEpoch;
  const quem = window.localUser && window.localUser.id != null ? String(window.localUser.id) : null;
  clearPlayerOverview('Carregando...');
  try {
    const o = await trpcQuery('admin.playerOverview');
    const agora = window.localUser && window.localUser.id != null ? String(window.localUser.id) : null;
    if (epoch !== adminPanelEpoch || quem !== agora) return; // resposta de outra conta ou de consulta antiga
    renderPlayerOverview(o);
  } catch (e) {
    if (epoch !== adminPanelEpoch) return;
    clearPlayerOverview('Não foi possível consultar os jogadores agora.');
  }
}
// PAINEL-JOGADORES:FIM

async function loadAdminStats() {
  try {
    const stats = await trpcQuery('admin.matchStats');
    document.getElementById('as-daily').textContent = stats.daily.toLocaleString();
    document.getElementById('as-weekly').textContent = stats.weekly.toLocaleString();
    document.getElementById('as-monthly').textContent = stats.monthly.toLocaleString();
    document.getElementById('as-total').textContent = stats.total.toLocaleString();

    // Render chart
    const chartEl = document.getElementById('as-chart');
    if (stats.dailyChart && stats.dailyChart.length > 0) {
      const maxCount = Math.max(...stats.dailyChart.map(d => d.count), 1);
      chartEl.innerHTML = stats.dailyChart.map(d => {
        const h = Math.max(4, (d.count / maxCount) * 90);
        const dayLabel = d.day.slice(5); // MM-DD
        return `<div style="flex:1;display:flex;flex-direction:column;align-items:center;gap:2px">
          <div style="color:#888;font-size:.55rem">${d.count}</div>
          <div style="width:100%;height:${h}px;background:linear-gradient(180deg,#e94560,#c23152);border-radius:3px 3px 0 0;min-width:8px"></div>
          <div style="color:#666;font-size:.5rem;transform:rotate(-45deg);white-space:nowrap">${dayLabel}</div>
        </div>`;
      }).join('');
    } else {
      chartEl.innerHTML = '<div style="color:#666;text-align:center;width:100%;padding:2rem">Sem dados</div>';
    }

    // Painel de jogadores: ativos/inativos, períodos, semanas, meses e horários de pico
    loadPlayerOverview();

    // Top players
    const topPlayers = await trpcQuery('admin.topPlayers', { limit: 10 });
    const topEl = document.getElementById('as-top-players');
    if (topPlayers && topPlayers.length > 0) {
      topEl.innerHTML = topPlayers.map((p, i) => {
        const medal = i === 0 ? '\ud83e\udd47' : i === 1 ? '\ud83e\udd48' : i === 2 ? '\ud83e\udd49' : `${i+1}.`;
        const winRate = p.winRate != null ? p.winRate + '%' : '-';
        return `<div style="display:flex;align-items:center;gap:.5rem;padding:.4rem .5rem;background:${i<3?'#1e1e3a':'transparent'};border-radius:6px">
          <span style="font-size:.9rem;min-width:24px">${medal}</span>
          <div style="flex:1;min-width:0">
            <div style="color:#fff;font-size:.8rem;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escapeRoomText(p.name || p.email || 'An\u00f4nimo')}</div>
            <div style="color:#888;font-size:.65rem">${escapeRoomText(p.email || '')} ${p.city ? '\u2022 ' + escapeRoomText(p.city) : ''}</div>
          </div>
          <div style="text-align:right;flex-shrink:0">
            <div style="color:#4ecdc4;font-size:.8rem;font-weight:700">${Number(p.totalMatches).toLocaleString()}</div>
            <div style="color:#888;font-size:.6rem">${Number(p.wins)}V ${Number(p.losses)}D \u2022 ${winRate}</div>
          </div>
        </div>`;
      }).join('');
    } else {
      topEl.innerHTML = '<div style="color:#666;text-align:center;padding:1rem">Nenhum jogador encontrado</div>';
    }
  } catch (e) {
    console.error('Admin stats error:', e);
    toast('Erro ao carregar estat\u00edsticas', 'error');
  }
}

// ─── USERS ───
async function loadAdminUsers() {
  const listEl = document.getElementById('au-list');
  const countEl = document.getElementById('au-count');
  const pagEl = document.getElementById('au-pagination');
  listEl.innerHTML = '<div style="color:#666;text-align:center;padding:2rem">Carregando...</div>';
  try {
    const limit = 20;
    const result = await trpcQuery('admin.listUsers', { limit, offset: _adminUsersPage * limit });
    const users = result.users || [];
    const total = result.total || 0;
    countEl.textContent = `${total} usu\u00e1rio(s) cadastrado(s)`;
    if (users.length === 0) {
      listEl.innerHTML = '<div style="color:#666;text-align:center;padding:2rem">Nenhum usu\u00e1rio encontrado.</div>';
      pagEl.innerHTML = '';
      return;
    }
    listEl.innerHTML = users.map(u => renderAdminUserCard(u)).join('');
    // Pagination
    const totalPages = Math.ceil(total / limit);
    if (totalPages > 1) {
      let pag = '';
      for (let i = 0; i < totalPages && i < 10; i++) {
        const active = i === _adminUsersPage;
        pag += `<button onclick="_adminUsersPage=${i};loadAdminUsers()" style="padding:.3rem .6rem;border-radius:6px;border:1px solid ${active?'#e94560':'#444'};background:${active?'#e94560':'transparent'};color:${active?'#fff':'#aaa'};cursor:pointer;font-family:inherit;font-size:.75rem">${i+1}</button>`;
      }
      pagEl.innerHTML = pag;
    } else {
      pagEl.innerHTML = '';
    }
  } catch (e) {
    listEl.innerHTML = '<div style="color:#ff4444;text-align:center;padding:2rem">Erro ao carregar usu\u00e1rios.</div>';
    console.error('Admin users error:', e);
  }
}

async function adminSearchUsers() {
  const query = document.getElementById('au-search').value.trim();
  if (!query) { _adminUsersPage = 0; loadAdminUsers(); return; }
  const listEl = document.getElementById('au-list');
  const countEl = document.getElementById('au-count');
  const pagEl = document.getElementById('au-pagination');
  listEl.innerHTML = '<div style="color:#666;text-align:center;padding:2rem">Buscando...</div>';
  try {
    const users = await trpcQuery('admin.searchUsers', { query });
    countEl.textContent = `${users.length} resultado(s) para "${query}"`;
    pagEl.innerHTML = '';
    if (users.length === 0) {
      listEl.innerHTML = '<div style="color:#666;text-align:center;padding:2rem">Nenhum usu\u00e1rio encontrado.</div>';
      return;
    }
    listEl.innerHTML = users.map(u => renderAdminUserCard(u)).join('');
  } catch (e) {
    listEl.innerHTML = '<div style="color:#ff4444;text-align:center;padding:2rem">Erro na busca.</div>';
  }
}

function renderAdminUserCard(u) {
  const created = u.createdAt ? new Date(u.createdAt).toLocaleDateString('pt-BR') : '-';
  const lastLogin = u.lastSignedIn ? new Date(u.lastSignedIn).toLocaleDateString('pt-BR') : '-';
  const matches = Number(u.totalMatches || 0);
  const wins = Number(u.wins || 0);
  const losses = Number(u.losses || 0);
  const isAdmin = u.role === 'admin';
  return `<div style="background:#1a1a2e;border:1px solid ${isAdmin?'#e94560':'#333'};border-radius:10px;padding:.7rem;display:flex;gap:.6rem;align-items:center">
    <div style="width:36px;height:36px;border-radius:50%;background:${isAdmin?'#e94560':'#333'};display:flex;align-items:center;justify-content:center;flex-shrink:0">
      <span style="color:#fff;font-size:.8rem;font-weight:700">${escapeRoomText((u.name || '?')[0].toUpperCase())}</span>
    </div>
    <div style="flex:1;min-width:0">
      <div style="color:#fff;font-size:.8rem;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escapeRoomText(u.name || 'Sem nome')} ${isAdmin?'<span style="color:#e94560;font-size:.65rem">(ADMIN)</span>':''}</div>
      <div style="color:#888;font-size:.7rem;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escapeRoomText(u.email || '-')}</div>
      <div style="color:#666;font-size:.6rem;margin-top:.15rem">${escapeRoomText(u.city||'')} ${u.state?'\u2022 '+escapeRoomText(u.state):''} \u2022 Desde ${created} \u2022 \u00daltimo: ${lastLogin}</div>
      <div style="color:#4ecdc4;font-size:.65rem">${matches} partidas \u2022 ${wins}V ${losses}D</div>
    </div>
    ${!isAdmin ? adminBlockButton(u) : ''}
    ${!isAdmin ? `<button data-name="${escapeRoomText(u.name||'')}" data-email="${escapeRoomText(u.email||'')}" onclick="promptDeleteUser(${Number(u.id)}, this.dataset.name, this.dataset.email)" style="background:#ff4444;color:#fff;border:none;padding:.35rem .5rem;border-radius:6px;cursor:pointer;font-size:.65rem;flex-shrink:0">Excluir</button>` : ''}
  </div>`;
}

function adminBlockButton(u) {
  const id = Number(u.id);
  if (u.blockKind) {
    const ate = u.blockedUntil && u.blockedUntil !== 'sem-prazo' ? ' at\u00e9 ' + new Date(u.blockedUntil).toLocaleString('pt-BR') : ' sem prazo';
    const tipo = u.blockKind === 'auto' ? 'Bloqueio autom\u00e1tico (18-0)' : 'Bloqueado';
    return `<div style="display:flex;flex-direction:column;gap:.2rem;flex-shrink:0;align-items:stretch">
      <span style="color:#ffb347;font-size:.58rem;max-width:7.5rem">${tipo}${escapeRoomText(ate)}</span>
      <button onclick="adminUnblockUser(${id})" style="background:#2e8b57;color:#fff;border:none;padding:.35rem .5rem;border-radius:6px;cursor:pointer;font-size:.65rem">Desbloquear</button>
    </div>`;
  }
  return `<button onclick="adminBlockUser(${id})" style="background:#b8860b;color:#fff;border:none;padding:.35rem .5rem;border-radius:6px;cursor:pointer;font-size:.65rem;flex-shrink:0">Bloquear</button>`;
}

async function adminRefreshUsersView() {
  const searchVal = document.getElementById('au-search').value.trim();
  if (searchVal) await adminSearchUsers(); else await loadAdminUsers();
}

async function adminBlockUser(id) {
  if (!window.confirm('Bloquear este jogador de jogar online, sem prazo, at\u00e9 voc\u00ea desbloquear?')) return;
  try {
    await trpcMutation('admin.blockUser', { userId: id });
    toast('Jogador bloqueado', 'success');
    await adminRefreshUsersView();
  } catch (e) { toast('Erro: ' + (e.message || e), 'error'); }
}

async function adminUnblockUser(id) {
  try {
    await trpcMutation('admin.unblockUser', { userId: id });
    toast('Jogador desbloqueado', 'success');
    await adminRefreshUsersView();
  } catch (e) { toast('Erro: ' + (e.message || e), 'error'); }
}

function promptDeleteUser(id, name, email) {
  _adminDeleteUserId = id;
  document.getElementById('du-name').textContent = name || 'Sem nome';
  document.getElementById('du-email').textContent = email || '-';
  openModal('m-delete-user');
}

async function confirmDeleteUser() {
  if (!_adminDeleteUserId) return;
  const btn = document.getElementById('du-confirm');
  btn.textContent = 'Excluindo...';
  btn.disabled = true;
  try {
    const delRes = await trpcMutation('admin.deleteUser', { userId: _adminDeleteUserId });
    toast(delRes && delRes.mode === 'anonymized'
      ? 'Conta desativada: dados pessoais removidos ou substitu\u00eddos por "Conta removida"; o hist\u00f3rico financeiro foi mantido'
      : 'Usu\u00e1rio exclu\u00eddo com sucesso', 'success');
    closeModal('m-delete-user');
    _adminDeleteUserId = null;
    // Refresh current view
    const searchVal = document.getElementById('au-search').value.trim();
    if (searchVal) adminSearchUsers(); else loadAdminUsers();
  } catch (e) {
    toast('Erro: ' + (e.message || e), 'error');
  } finally {
    btn.textContent = 'Excluir';
    btn.disabled = false;
  }
}
// ─── SPONSOR METRICS ────
var _metricsData = []; // stored for CSV export
var _metricsChartInstance = null;
async function loadSponsorMetrics() {
  const tbody = document.getElementById('met-tbody');
  const summary = document.getElementById('met-summary');
  if (!tbody || !summary) return;
  tbody.innerHTML = '<tr><td colspan="6" style="text-align:center;padding:2rem;color:#666">Carregando...</td></tr>';
  summary.innerHTML = '';
  try {
    const fromDate = document.getElementById('met-from')?.value || undefined;
    const toDate = document.getElementById('met-to')?.value || undefined;
    const params = {};
    if (fromDate) params.fromDate = fromDate;
    if (toDate) params.toDate = toDate;
    const [metrics, allSponsors] = await Promise.all([
      trpcQuery('sponsor.metrics', Object.keys(params).length ? params : undefined),
      trpcQuery('sponsor.listAll')
    ]);
    const map = {};
    allSponsors.forEach(s => { map[s.id] = { id: s.id, name: s.name, active: s.active, impressions: 0, clicks: 0 }; });
    metrics.forEach(m => {
      if (!map[m.sponsorId]) map[m.sponsorId] = { id: m.sponsorId, name: 'ID ' + m.sponsorId, active: 0, impressions: 0, clicks: 0 };
      if (m.eventType === 'impression') map[m.sponsorId].impressions = Number(m.total);
      if (m.eventType === 'click') map[m.sponsorId].clicks = Number(m.total);
    });
    let totalImpressions = 0, totalClicks = 0;
    Object.values(map).forEach(v => { totalImpressions += v.impressions; totalClicks += v.clicks; });
    const totalCTR = totalImpressions > 0 ? ((totalClicks / totalImpressions) * 100).toFixed(2) : '0.00';
    summary.innerHTML = `
      <div style="background:#1a1a2e;border:1px solid #333;border-radius:10px;padding:.8rem;text-align:center">
        <div style="color:#888;font-size:.7rem;margin-bottom:.3rem">Total Impress\u00f5es</div>
        <div style="color:#00d4ff;font-size:1.4rem;font-weight:700">${totalImpressions.toLocaleString('pt-BR')}</div>
      </div>
      <div style="background:#1a1a2e;border:1px solid #333;border-radius:10px;padding:.8rem;text-align:center">
        <div style="color:#888;font-size:.7rem;margin-bottom:.3rem">Total Cliques</div>
        <div style="color:#4ecdc4;font-size:1.4rem;font-weight:700">${totalClicks.toLocaleString('pt-BR')}</div>
      </div>
      <div style="background:#1a1a2e;border:1px solid #333;border-radius:10px;padding:.8rem;text-align:center">
        <div style="color:#888;font-size:.7rem;margin-bottom:.3rem">CTR M\u00e9dio</div>
        <div style="color:#e94560;font-size:1.4rem;font-weight:700">${totalCTR}%</div>
      </div>
      <div style="background:#1a1a2e;border:1px solid #333;border-radius:10px;padding:.8rem;text-align:center">
        <div style="color:#888;font-size:.7rem;margin-bottom:.3rem">Patrocinadores</div>
        <div style="color:#fff;font-size:1.4rem;font-weight:700">${allSponsors.length}</div>
      </div>
    `;
    const ids = Object.keys(map).sort((a,b) => map[b].impressions - map[a].impressions);
    _metricsData = ids.map(id => map[id]);
    if (ids.length === 0) {
      tbody.innerHTML = '<tr><td colspan="6" style="text-align:center;padding:2rem;color:#666">Nenhum patrocinador cadastrado</td></tr>';
      return;
    }
    tbody.innerHTML = ids.map(id => {
      const s = map[id];
      const ctr = s.impressions > 0 ? ((s.clicks / s.impressions) * 100).toFixed(2) : '0.00';
      const statusColor = s.active ? '#4ecdc4' : '#666';
      const statusText = s.active ? 'Ativo' : 'Inativo';
      return `<tr style="border-bottom:1px solid #222">
        <td style="padding:.5rem;color:#fff">${s.name}</td>
        <td style="padding:.5rem;color:#00d4ff;text-align:right">${s.impressions.toLocaleString('pt-BR')}</td>
        <td style="padding:.5rem;color:#4ecdc4;text-align:right">${s.clicks.toLocaleString('pt-BR')}</td>
        <td style="padding:.5rem;color:#e94560;text-align:right;font-weight:600">${ctr}%</td>
        <td style="padding:.5rem;text-align:center"><span style="background:${statusColor}22;color:${statusColor};padding:.2rem .5rem;border-radius:4px;font-size:.7rem;font-weight:600">${statusText}</span></td>
        <td style="padding:.5rem;text-align:center"><button onclick="showDailyChart(${s.id},'${s.name.replace(/'/g,"\\'")}')" style="background:#00d4ff22;color:#00d4ff;border:1px solid #00d4ff44;padding:.2rem .5rem;border-radius:4px;cursor:pointer;font-size:.7rem">\ud83d\udcc8 Gr\u00e1fico</button></td>
      </tr>`;
    }).join('');
  } catch (e) {
    tbody.innerHTML = '<tr><td colspan="6" style="text-align:center;padding:2rem;color:#ff4444">Erro: ' + (e.message || e) + '</td></tr>';
  }
}

// Export metrics as CSV
function exportMetricsCSV() {
  if (!_metricsData || _metricsData.length === 0) {
    toast('Nenhum dado para exportar', 'warn');
    return;
  }
  const header = 'Patrocinador;Impress\u00f5es;Cliques;CTR (%);Status';
  const rows = _metricsData.map(s => {
    const ctr = s.impressions > 0 ? ((s.clicks / s.impressions) * 100).toFixed(2) : '0.00';
    return `${s.name};${s.impressions};${s.clicks};${ctr};${s.active ? 'Ativo' : 'Inativo'}`;
  });
  const csv = [header, ...rows].join('\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  const today = new Date().toISOString().slice(0,10);
  a.download = `metricas-patrocinadores-${today}.csv`;
  a.click();
  URL.revokeObjectURL(url);
  toast('CSV exportado!', 'success');
}

// Show daily chart for a specific sponsor
async function showDailyChart(sponsorId, sponsorName) {
  const area = document.getElementById('met-chart-area');
  const canvas = document.getElementById('met-chart-canvas');
  const title = document.getElementById('met-chart-title');
  if (!area || !canvas) return;
  area.style.display = 'block';
  title.textContent = 'Evolu\u00e7\u00e3o Di\u00e1ria \u2014 ' + sponsorName;
  // Load Chart.js if not loaded
  if (typeof Chart === 'undefined') {
    await new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://cdn.jsdelivr.net/npm/chart.js@4/dist/chart.umd.min.js';
      s.onload = resolve;
      s.onerror = reject;
      document.head.appendChild(s);
    });
  }
  // Destroy previous chart
  if (_metricsChartInstance) {
    _metricsChartInstance.destroy();
    _metricsChartInstance = null;
  }
  try {
    const fromDate = document.getElementById('met-from')?.value || undefined;
    const toDate = document.getElementById('met-to')?.value || undefined;
    const params = { sponsorId };
    if (fromDate) params.fromDate = fromDate;
    if (toDate) params.toDate = toDate;
    const daily = await trpcQuery('sponsor.dailyMetrics', params);
    // Build date map
    const dateMap = {};
    daily.forEach(d => {
      if (!dateMap[d.eventDate]) dateMap[d.eventDate] = { impressions: 0, clicks: 0 };
      if (d.eventType === 'impression') dateMap[d.eventDate].impressions = d.count;
      if (d.eventType === 'click') dateMap[d.eventDate].clicks = d.count;
    });
    const dates = Object.keys(dateMap).sort();
    if (dates.length === 0) {
      area.style.display = 'block';
      canvas.style.display = 'none';
      title.textContent = sponsorName + ' \u2014 Sem dados no per\u00edodo';
      return;
    }
    canvas.style.display = '';
    const labels = dates.map(d => d.slice(5)); // MM-DD
    const impData = dates.map(d => dateMap[d].impressions);
    const clickData = dates.map(d => dateMap[d].clicks);
    const ctx = canvas.getContext('2d');
    _metricsChartInstance = new Chart(ctx, {
      type: 'bar',
      data: {
        labels,
        datasets: [
          { label: 'Impress\u00f5es', data: impData, backgroundColor: '#00d4ff66', borderColor: '#00d4ff', borderWidth: 1 },
          { label: 'Cliques', data: clickData, backgroundColor: '#4ecdc466', borderColor: '#4ecdc4', borderWidth: 1 },
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        scales: {
          x: { ticks: { color: '#888', font: { size: 10 } }, grid: { color: '#222' } },
          y: { beginAtZero: true, ticks: { color: '#888', font: { size: 10 } }, grid: { color: '#222' } }
        },
        plugins: {
          legend: { labels: { color: '#ccc', font: { size: 11 } } }
        }
      }
    });
  } catch (e) {
    title.textContent = 'Erro: ' + (e.message || e);
  }
}
// Call checkAdminAccess on page load and after login
if (typeof window._origUpdateHomeCTA === 'undefined') {
  window._origUpdateHomeCTA = window.updateHomeCTA || function(){};
}
const _prevUpdateHomeCTA = window.updateHomeCTA;
window.updateHomeCTA = function() {
  if (_prevUpdateHomeCTA) _prevUpdateHomeCTA();
  checkAdminAccess();
};
/// Also check on DOMContentLoaded
document.addEventListener('DOMContentLoaded', function() {
  setTimeout(checkAdminAccess, 500);
});

// ═══════════════════════════════════════════════════════════════
// SPONSOR CAROUSEL — Rotativo nos jogos
// ═══════════════════════════════════════════════════════════════

var _sponsorsCache = null;
var _sponsorTimers = {};

// Track sponsor impression or click (fire-and-forget)
function trackSponsorEvent(sponsorId, eventType) {
  try {
    trpcMutation('sponsor.trackEvent', { sponsorId: sponsorId, eventType: eventType }).catch(function() {});
  } catch(e) { /* ignore */ }
}

async function loadSponsorsForGame() {
  try {
    if (!_sponsorsCache) {
      _sponsorsCache = await trpcQuery('sponsor.listActive');
    }
    return _sponsorsCache || [];
  } catch (e) {
    console.warn('Failed to load sponsors:', e);
    return [];
  }
}

function renderSponsorBanner(containerId, sponsors, position) {
  const container = document.getElementById(containerId);
  if (!container || !sponsors || sponsors.length === 0) {
    if (container) container.style.display = 'none';
    return;
  }

  // Filter by position
  const filtered = sponsors.filter(s => s.position === position);
  if (filtered.length === 0) {
    container.style.display = 'none';
    return;
  }

  container.style.display = 'block';
  let currentIndex = 0;

  function showSponsor(index) {
    const s = filtered[index];
    const linkUrl = safeSponsorUrl(s.linkUrl);
    const mediaUrl = safeSponsorMediaUrl(s.mediaUrl);
    const name = escapeSponsorText(s.name);
    const linkStart = linkUrl ? `<a href="${linkUrl}" target="_blank" rel="noopener noreferrer" class="sponsor-slide" data-sponsor-id="${s.id}">` : `<div class="sponsor-slide" data-sponsor-id="${s.id}">`;
    const linkEnd = linkUrl ? '</a>' : '</div>';
    const mediaHtml = s.mediaType === 'video'
      ? `<video src="${mediaUrl}" autoplay muted loop playsinline style="max-height:48px;max-width:80%;object-fit:contain;border-radius:4px"></video>`
      : `<img src="${mediaUrl}" alt="${name}" style="max-height:48px;max-width:80%;object-fit:contain;border-radius:4px">`;
    container.innerHTML = `${linkStart}${mediaHtml}<span class="sponsor-label">Patrocínio</span>${linkEnd}`;
    // Track impression
    trackSponsorEvent(s.id, 'impression');
    // Track click
    const clickEl = container.querySelector('[data-sponsor-id]');
    if (clickEl) {
      clickEl.addEventListener('click', function() {
        trackSponsorEvent(s.id, 'click');
      });
    }
  }

  showSponsor(0);

  // Clear previous timer for this container
  if (_sponsorTimers[containerId]) {
    clearInterval(_sponsorTimers[containerId]);
  }

  // Rotate if multiple sponsors
  if (filtered.length > 1) {
    const duration = (filtered[0].slideDuration || 8) * 1000;
    _sponsorTimers[containerId] = setInterval(() => {
      currentIndex = (currentIndex + 1) % filtered.length;
      showSponsor(currentIndex);
    }, duration);
  }
}

function stopSponsorBanners() {
  Object.keys(_sponsorTimers).forEach(key => {
    clearInterval(_sponsorTimers[key]);
    delete _sponsorTimers[key];
  });
}

async function startSponsorBanners(context) {
  const sponsors = await loadSponsorsForGame();
  if (context === 'ai') {
    renderSponsorBanner('sponsor-banner-top', sponsors, 'top');
    renderSponsorBanner('sponsor-banner-game-bottom', sponsors, 'bottom');
  } else if (context === 'online') {
    renderSponsorBanner('sponsor-banner-online-top', sponsors, 'top');
    renderSponsorBanner('sponsor-banner-online-bottom', sponsors, 'bottom');
  }
}

// Invalidate cache when admin updates sponsors
function invalidateSponsorCache() {
  _sponsorsCache = null;
}

// Hook into game start functions
(function() {
  // Hook into show() to detect when game screens are shown
  const _origShow = window.show;
  if (_origShow) {
    window.show = function(id) {
      _origShow(id);
      if (id === 'game') {
        startSponsorBanners('ai');
      } else if (id === 'online-game') {
        startSponsorBanners('online');
      } else {
        // Stop banners when leaving game screens
        stopSponsorBanners();
      }
    };
  }
})();


