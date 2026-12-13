"""Cadastro, login, partida contra o Gauchão e partida online 1×1 no Chromium.

Use uma aplicação local e um banco descartável. O teste cadastra quatro jogadores.
Instale com 'python -m pip install playwright' e 'playwright install chromium'.
Execute 'python scripts/e2e-acesso-1v1.py' com BASE_URL (padrão localhost:3000).
CHROMIUM_PATH permite usar um Chromium já instalado.

DIAG_DIR (opcional): pasta onde o passo "online 1×1" grava, quando falha, o que cada página viu
(eventos recebidos, reconexões, desenhos do histórico das vazas e o estado guardado). Com
DIAG_SEMPRE=1 grava também quando passa. Nada disso muda o que o teste confere.
E2E_DIAG_FUNCOES=1 (opcional, só para diagnóstico): envolve as funções do motor que guardam e desenham
o histórico das vazas para anotar cada chamada. Fica desligado por padrão porque mexe na temporização.

O passo "online 1×1" separa DUAS famílias de verificação, e a mensagem de falha diz de qual:
  [estado final]            espera a página chegar ao estado oficial do servidor (settle) e só então
                            compara. Falha = a página não convergiu.
  [inconsistência transitória]  não espera nada. Um monitor dentro de cada página olha cada estado
                            recebido e cada desenho do histórico e anota, no instante em que ocorre, o
                            que volta atrás dentro da mesma mão (menos vazas que o já visto). Uma
                            inconsistência que some sozinha continua sendo falha: não é apagada por
                            espera nem por nova tentativa. Também entra aqui o conjunto de etiquetas lido
                            logo depois de cada resultado de vaza (check_trick_tags).
  [funcional]               teclado e foco.
  [instrumento]             o monitor não viu eventos (instrumento morto) ou o autoteste do detector falhou.
E2E_CONTROLE_POSITIVO=1 (só para provar o monitor, nunca nas medições): no meio de uma partida de verdade
injeta, pelo próprio socket da página (window.sio.onevent), um game_state antigo (1 vaza numa mão que já
tem 2: o mesmo formato do defeito visto na main) e exige que o monitor o veja. As ocorrências provocadas ficam marcadas "sintetico" e não contam
como falha; as demais continuam contando.
E2E_TRANSITORIO=aviso troca a falha do monitor por uma linha "AVISO transitório" (exit code não muda por
causa dela). Só existe para rodar contra uma versão que ainda tem o defeito conhecido; é impresso sempre
que é usado e o padrão é estrito.
"""
import json
import os
import re
import time
import uuid

from playwright.sync_api import TimeoutError as PlaywrightTimeout, expect, sync_playwright


BASE = os.environ.get("BASE_URL", "http://localhost:3000").rstrip("/")
TIMEOUT = 15_000
VIEW = """() => {
    const s = window.sioGameState;
    if (!s || s.isTeamGame) return null;
    return {room: s.roomCode, role: s.myRole, turn: s.turn, score: s.score, phase: s.phase,
            truco: s.trucoLevel, hand: (s.myHand || []).map(c => c.id),
            cards: (s.table || []).map(c => c.card.id), rounds: s.roundWins || []};
}"""


# Guarda, logo depois de cada resultado de vaza, as etiquetas do histórico das vazas
# ("1ª vaza: tua"). Sem esperar a próxima sincronização: o histórico tem de estar certo
# no mesmo instante em que o resultado chega.
TAG_HOOK = """() => {
    if (!window.sio || window.__tagHook === window.sio) return;
    window.__tagHook = window.sio;
    window.__tagsAfterResult = window.__tagsAfterResult || [];
    window.sio.on('round_result', d => setTimeout(() => {
        const sel = d.teamGame ? '#og-won-team' : '#og-won';
        window.__tagsAfterResult.push({n: (d.roundWins || []).length, room: window.sioGameState?.roomCode,
            hand: window.sioGameState?.handMano, reloads: window.__reloads || 0,
            tags: [...document.querySelectorAll(sel + ' .g2-trick-tag')].map(t => t.textContent)});
    }, 0));
}"""
TRUCO_BAR = """() => [...document.querySelectorAll('#og-actions button')].map(b => b.getAttribute('aria-label'))"""


# Monitor de inconsistência transitória (v2, rodada 5). Entra em cada página do "online 1×1" antes de qualquer
# script dela e NÃO espera nada: olha cada estado recebido e cada desenho do histórico no instante em que
# acontecem. Quatro regras, todas "dentro da mesma mão" (sala, mano e vira):
#   T1  um game_state chega com MENOS vazas do que a página já viu nessa mão (estado antigo);
#   T2  o histórico desenhado (#og-won .g2-trick-tag) passa a ter MENOS etiquetas do que já teve; ou (rodada 6)
#       o próprio #og-won SOME da tela com etiquetas já mostradas e a mesma mão continua (ele volta na mesma
#       mão, ou chega game_state/round_result dela sem ele); sumir na troca de mão ou no fim da partida não conta;
#   T3  um game_state (ou round_result) com a mesma quantidade de vazas ou mais, mas que não CONTINUA as que a
#       página já viu (quem levou cada vaza mudou);
#   T4  o histórico desenhado troca o texto de uma etiqueta que já estava na tela (mesma quantidade ou mais).
# A mão nova começa do zero e a página recarregada começa sem memória, então nenhuma dispara aí.
# Diferenças para a v1 (rodada 4): o observador do histórico é instalado no DOCUMENTO no início (sem a espera de
# 200 ms do setInterval que procurava #og-won), e por isso vê #og-won criado depois ou trocado; T3 e T4 são novas;
# o monitor anota quando e como ligou o socket (para provar que estava lá antes do primeiro estado). Limite que
# fica, mostrado no autoteste: um encolhimento desfeito na MESMA tarefa síncrona não é visto (o observador recebe
# o lote depois da tarefa); o navegador também não pinta esse meio-termo.
# As ocorrências ficam em window.__mon.v (e no sessionStorage, para sobreviver ao recarregamento que o
# teste provoca). O mesmo código roda no autoteste (check_detector), com eventos sintéticos.
MONITOR_INIT = r"""(() => {
    if (window.__monMake) return;
    const stamp = () => Math.round(performance.now() * 10) / 10;
    const cardId = c => (c && (c.id || (c.rank + '|' + c.suit))) || null;
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    window.__monMake = persist => {
        const m = {v: [], key: null, rw: [], tags: [], gone: null, synthetic: false, seen: {state: 0, result: 0, draw: 0, vanish: 0}, hooks: []};
        if (persist) { try { m.v = JSON.parse(sessionStorage.getItem(persist) || '[]'); } catch (e) {} }
        const add = (kind, detail) => {
            m.v.push(Object.assign({t: stamp(), kind, mao: m.key}, m.synthetic ? {sintetico: true} : {}, detail));
            if (persist) { try { sessionStorage.setItem(persist, JSON.stringify(m.v)); } catch (e) {} }
        };
        // Vazas recebidas contra as já vistas na mão: menos é T1; o começo diferente é T3; senão, avança.
        const rounds = (rw, origem) => {
            if (rw.length < m.rw.length) { if (origem === 'game_state') add('T1', {recebeu: rw.length, jaVisto: m.rw.length, roundWins: rw, visto: m.rw}); return; }
            if (!same(rw.slice(0, m.rw.length), m.rw)) add('T3', {origem, recebeu: rw, visto: m.rw});
            m.rw = rw.slice();
        };
        // O histórico (#og-won) SUMIU da tela com etiquetas já mostradas nesta mão (rodada 6, P3-22-13). Só vira
        // T2 se a mesma mão continuar: o elemento volta na mesma mão, ou chega game_state/round_result dela com
        // ele fora da tela. Sumir junto com a troca de mão ou com o fim da partida é transição legítima.
        const gone = como => {
            if (m.gone) add('T2', {viu: 0, antes: m.gone.antes, tags: [], mostradas: m.gone.mostradas, sumiu: como});
            m.gone = null;
        };
        m.vanish = () => {
            m.seen.vanish++;
            if (m.key != null && m.tags.length && !m.gone) m.gone = {t: stamp(), mao: m.key, antes: m.tags.length, mostradas: m.tags.slice()};
        };
        m.state = s => {
            if (!s || s.isTeamGame) return;
            m.seen.state++;
            const rw = (s.roundWins || []).slice();
            const key = [s.roomCode, s.handMano, cardId(s.vira)].join('|');
            if (key !== m.key) { m.key = key; m.rw = rw; m.tags = []; m.gone = null; return; }
            if (m.gone) { if (s.phase === 'game_over') m.gone = null; else gone('o jogo seguiu na mesma mão sem o histórico na tela'); }
            rounds(rw, 'game_state');
        };
        m.result = d => {
            m.seen.result++;
            if (m.gone) gone('chegou o resultado de uma vaza da mesma mão sem o histórico na tela');
            if (m.key != null && d) rounds((d.roundWins || []).slice(), 'round_result');
        };
        // Etiquetas desenhadas contra as já mostradas na mão: menos é T2; o começo trocado é T4; senão, avança.
        m.draw = tags => {
            m.seen.draw++;
            if (m.gone) gone('o histórico sumiu e voltou na mesma mão');
            if (m.key == null) return;
            if (tags.length < m.tags.length) { add('T2', {viu: tags.length, antes: m.tags.length, tags, mostradas: m.tags}); return; }
            if (!same(tags.slice(0, m.tags.length), m.tags)) add('T4', {viu: tags, mostradas: m.tags});
            m.tags = tags.slice();
        };
        return m;
    };
    window.__monHook = (sock, m) => {
        if (!sock || sock.__monHooked || typeof sock.onAny !== 'function') return;
        sock.__monHooked = true;
        // Como estava o socket quando o monitor ligou: se já estivesse conectado, ou se a página já tivesse um
        // estado do jogo, algum game_state poderia ter passado antes (vira [instrumento]).
        m.hooks.push({t: stamp(), conectado: !!sock.connected, estadoAntes: window.sioGameState != null});
        sock.onAny((ev, ...args) => {
            if (ev === 'game_state') m.state(args[0]);
            else if (ev === 'round_result') m.result(args[0]);
        });
    };
    // Um observador no documento inteiro, instalado agora: vê o elemento `id` nascer, mudar e ser trocado.
    // Só um lote que toca o elemento (dentro dele, ou ele entrando/saindo) conta como desenho.
    window.__monWatchDoc = (m, id) => {
        const inside = node => { const el = node && (node.nodeType === 1 ? node : node.parentElement); return !!(el && el.closest && el.closest('#' + id)); };
        const holds = node => node && node.nodeType === 1 && (node.id === id || !!(node.querySelector && node.querySelector('#' + id)));
        const touches = r => inside(r.target) || [...r.addedNodes, ...r.removedNodes].some(holds);
        const observer = new MutationObserver(records => {
            if (!records.some(touches)) return;
            const el = document.getElementById(id);
            if (el) m.draw([...el.querySelectorAll('.g2-trick-tag')].map(t => t.textContent));
            else m.vanish();
        });
        observer.observe(document, {childList: true, subtree: true, characterData: true});
        return observer;
    };
    const live = window.__mon = window.__monMake('__mon_v2');
    live.boot = {t: stamp(), readyState: document.readyState, scripts: document.scripts.length};
    window.__monWatchDoc(live, 'og-won');
    // O instrumento de cada carregamento da página: quando entrou, como ligou o socket, o que viu, e o que o
    // gravador viu no mesmo carregamento. Guardado ao sair (o teste recarrega). O gravador NÃO é independente
    // do monitor: os dois são ligados pelo mesmo ponto (o setter de window.sio, em RECORDER_INIT) e ouvem o
    // mesmo socket com onAny. Contadores iguais mostram que o monitor não perdeu evento que esse ponto de
    // captura viu; não mostram que o ponto de captura viu tudo o que o servidor mandou.
    window.__monInstance = () => {
        const rec = window.__rec;
        const rx = rec ? rec.events.filter(e => e.kind === 'rx' && e.t >= rec.boot) : null;
        return {boot: live.boot, hooks: live.hooks, seen: Object.assign({}, live.seen),
            gravador: rx ? {state: rx.filter(e => e.ev === 'game_state').length, result: rx.filter(e => e.ev === 'round_result').length, eventos: rec.events.length} : null};
    };
    addEventListener('pagehide', () => {
        try { const list = JSON.parse(sessionStorage.getItem('__mon_inst_v2') || '[]'); list.push(window.__monInstance()); sessionStorage.setItem('__mon_inst_v2', JSON.stringify(list)); } catch (e) {}
    });
    window.__monSelfTest = async () => {
        const mk = (rw, hand, vira) => ({roomCode: 'ZZZZ', handMano: hand || 'p1', vira: {id: vira || 'Copas4'}, roundWins: rw});
        const kinds = m => m.v.map(x => x.kind);
        const tick = () => new Promise(resolve => setTimeout(resolve, 0));
        const out = {};
        let m = window.__monMake();
        m.state(mk(['p1'])); m.result({roundWins: ['p1', 'p2']}); m.state(mk(['p1']));
        out.estadoAntigo = kinds(m);
        m = window.__monMake();
        m.state(mk(['p1', 'p2'])); m.draw(['1ª vaza: tua', '2ª vaza: dele']); m.draw(['1ª vaza: tua']);
        out.etiquetasEncolhem = kinds(m);
        // T3: mesma quantidade de vazas com outro dono; e um round_result que não continua o que se viu.
        m = window.__monMake();
        m.state(mk(['p1'])); m.state(mk(['p2']));
        out.vazaTrocada = kinds(m);
        m = window.__monMake();
        m.state(mk(['p1'])); m.result({roundWins: ['p2', 'p1']});
        out.resultadoNaoContinua = kinds(m);
        // T4: a etiqueta que já estava na tela muda de texto (sozinha, ou junto com uma etiqueta nova).
        m = window.__monMake();
        m.state(mk(['p1'])); m.draw(['1ª vaza: tua']); m.draw(['1ª vaza: dele']);
        m.state(mk(['p1', 'p2'])); m.draw(['1ª vaza: tua', '2ª vaza: dele']);
        out.etiquetaTrocada = kinds(m);
        // Nada disto pode disparar: avanço normal, empate, mão nova, mão nova com o mesmo mano.
        m = window.__monMake();
        m.state(mk([])); m.state(mk(['p1'])); m.result({roundWins: ['p1']}); m.draw(['1ª vaza: tua']);
        m.state(mk(['p1', 'p2'])); m.result({roundWins: ['p1', 'p2']}); m.draw(['1ª vaza: tua', '2ª vaza: dele']);
        m.state(mk([], 'p2', 'Ouros7')); m.draw([]);
        m.state(mk(['p2'], 'p2', 'Ouros7')); m.draw(['1ª vaza: dele']);
        m.state(mk([], 'p1', 'Copas4')); m.draw([]);
        m.state(mk(['draw'], 'p1', 'Espadas1')); m.draw(['1ª vaza: empate']); m.result({roundWins: ['draw', 'p2']});
        m.state(mk(['draw', 'p2'], 'p1', 'Espadas1')); m.draw(['1ª vaza: empate', '2ª vaza: dele']);
        out.semFalsoAlarme = kinds(m);
        // A fiação do gancho do socket (onAny) com um socket de mentira, e o registro de como ele estava.
        const fake = {fn: null, connected: false, onAny(f) { this.fn = f; }};
        m = window.__monMake(); window.__monHook(fake, m);
        fake.fn('game_state', mk(['p1'])); fake.fn('round_result', {roundWins: ['p1', 'p2']}); fake.fn('game_state', mk(['p1']));
        out.fiacao = kinds(m).concat(m.hooks.map(h => 'gancho conectado=' + h.conectado));
        // O observador no documento, com um id só do autoteste (a página pode ter o #og-won de verdade).
        const id = 'og-won-autoteste';
        const draw = (el, n, text) => { el.innerHTML = Array.from({length: n}, (_, i) => '<span class="g2-trick-tag">' + (i + 1) + 'ª vaza' + (text || '') + '</span>').join(''); };
        const fresh = () => { const el = document.createElement('div'); el.id = id; return el; };
        const watch = async run => { const mm = window.__monMake(); mm.state(mk(['p1', 'p2'])); const ob = window.__monWatchDoc(mm, id); await run(mm); await tick(); ob.disconnect(); document.getElementById(id)?.remove(); return kinds(mm); };
        const shown = async n => { const el = fresh(); document.body.appendChild(el); draw(el, n); await tick(); return el; };
        // Rodada 6 (P3-22-13): o histórico inteiro some da tela com etiquetas já mostradas na mão.
        // some numa tarefa e volta noutra, na mesma mão
        out.domSomeEVolta = await watch(async () => { (await shown(2)).remove(); await tick(); const back = fresh(); draw(back, 2); document.body.appendChild(back); });
        // some e o jogo segue na mesma mão (chega estado com mais vazas, e um resultado) sem ele voltar
        out.domSomeEJogoSegue = await watch(async mm => { (await shown(2)).remove(); await tick(); mm.state(mk(['p1', 'p2', 'p1'])); });
        out.domSomeEResultado = await watch(async mm => { (await shown(2)).remove(); await tick(); mm.result({roundWins: ['p1', 'p2', 'p1']}); });
        // transições legítimas, nenhuma pode disparar: some e a mão troca; some no fim da partida; some sem
        // nada mostrado na mão
        out.domSomeTrocaDeMao = await watch(async mm => { (await shown(2)).remove(); await tick(); mm.state(mk([], 'p2', 'Ouros7')); const back = fresh(); document.body.appendChild(back); });
        out.domSomeFimDePartida = await watch(async mm => { (await shown(2)).remove(); await tick(); mm.state(Object.assign(mk(['p1', 'p2']), {phase: 'game_over'})); });
        out.domSomeVazio = await watch(async mm => { (await shown(0)).remove(); await tick(); mm.state(mk(['p1', 'p2', 'p1'])); const back = fresh(); draw(back, 1); document.body.appendChild(back); });
        // o elemento nasce DEPOIS do observador e encolhe numa tarefa seguinte
        out.domNasceDepois = await watch(async () => { const el = fresh(); document.body.appendChild(el); await tick(); draw(el, 1); await tick(); draw(el, 2); await tick(); draw(el, 1); });
        // o elemento é trocado por outro com menos etiquetas
        out.domTrocado = await watch(async () => { const el = fresh(); document.body.appendChild(el); draw(el, 2); await tick(); const other = fresh(); draw(other, 1); el.replaceWith(other); });
        // o texto de uma etiqueta muda dentro do elemento
        out.domTextoTrocado = await watch(async () => { const el = fresh(); document.body.appendChild(el); draw(el, 1); await tick(); el.querySelector('.g2-trick-tag').firstChild.data = '1ª vaza: outro'; });
        // LIMITE declarado: encolher e voltar na mesma tarefa síncrona não é visto (nem pintado)
        out.limiteMesmaTarefa = await watch(async () => { const el = fresh(); document.body.appendChild(el); draw(el, 2); await tick(); draw(el, 1); draw(el, 2); });
        return out;
    };
})();"""
SELFTEST_EXPECTED = {"estadoAntigo": ["T1"], "etiquetasEncolhem": ["T2"], "vazaTrocada": ["T3"], "resultadoNaoContinua": ["T3"],
                     "etiquetaTrocada": ["T4", "T4"], "semFalsoAlarme": [], "fiacao": ["T1", "gancho conectado=false"],
                     "domNasceDepois": ["T2"], "domTrocado": ["T2"], "domTextoTrocado": ["T4"], "limiteMesmaTarefa": [],
                     "domSomeEVolta": ["T2"], "domSomeEJogoSegue": ["T2"], "domSomeEResultado": ["T2"],
                     "domSomeTrocaDeMao": [], "domSomeFimDePartida": [], "domSomeVazio": []}


class Transitoria(AssertionError):
    """Inconsistência momentânea, vista no instante em que acontece (sem esperar)."""


class EstadoFinal(AssertionError):
    """A página não chegou ao estado oficial do servidor depois de esperar por ele."""


class Funcional(AssertionError):
    """Teclado, foco e outras verificações que não são de estado."""



# Gravador de voo do passo "online 1×1". Entra em cada página antes de qualquer script dela
# (add_init_script) e só OBSERVA: ouve os eventos do socket (onAny), não responde a nenhum e
# não mexe na mesa. Serve para, quando o teste falhar, separar atraso de desenho (a página
# ainda não chegou ao estado do servidor) de perda de informação (a página chegou e o
# histórico das vazas não está lá). Os eventos sobrevivem ao recarregamento pelo
# sessionStorage (gravado antes de cada recarga que o teste provoca).
RECORDER_INIT = r"""(() => {
    if (window.__rec) return;
    const KEY = '__rec_eventos_v1';
    const stamp = () => Math.round((performance.timeOrigin + performance.now()) * 10) / 10;
    let events = [];
    try { events = JSON.parse(sessionStorage.getItem(KEY) || '[]'); } catch (e) {}
    const rec = window.__rec = {events, boot: stamp()};
    rec.log = (kind, data) => { events.push(Object.assign({t: stamp(), kind}, data || {})); if (events.length > 6000) events.splice(0, 1500); };
    rec.flush = () => { try { sessionStorage.setItem(KEY, JSON.stringify(events)); } catch (e) {} };
    addEventListener('pagehide', rec.flush);
    const cardId = c => (c && (c.id || (c.rank + '|' + c.suit))) || null;
    rec.sum = s => s ? {room: s.roomCode, role: s.myRole, turn: s.turn, phase: s.phase, hand: s.handMano,
        vira: cardId(s.vira), score: s.score, rw: s.roundWins, table: (s.table || []).map(t => cardId(t.card)),
        mine: (s.myHand || []).length, last: s.lastTrick ? s.lastTrick.result : null, recon: !!s.reconnected, sync: !!s.synchronized} : null;
    const hook = sock => {
        if (!sock || sock.__recHooked || typeof sock.onAny !== 'function') return;
        sock.__recHooked = true;
        sock.onAny((ev, ...args) => {
            const d = args[0];
            if (ev === 'game_state') rec.log('rx', Object.assign({ev}, rec.sum(d)));
            else if (ev === 'round_result') rec.log('rx', {ev, rw: d && d.roundWins, res: d && d.result, cards: ((d && d.cards) || []).map(c => cardId(c.card))});
            else rec.log('rx', {ev});
        });
        if (typeof sock.onAnyOutgoing === 'function') sock.onAnyOutgoing((ev, ...args) => {
            const d = args[0];
            rec.log('tx', {ev, arg: d && typeof d === 'object' ? (d.cardId || d.card || d.action || d.roomCode || null) : null});
        });
        ['connect', 'disconnect', 'connect_error'].forEach(name => sock.on(name, reason => rec.log('sock', {ev: name, reason: typeof reason === 'string' ? reason : null})));
        if (window.__monHook) window.__monHook(sock, window.__mon);
    };
    let current = window.sio;
    Object.defineProperty(window, 'sio', {configurable: true, enumerable: true,
        get() { return current; }, set(value) { current = value; try { hook(value); } catch (e) {} }});
})();"""
# Só com E2E_DIAG_FUNCOES=1. Depois que o motor carregou: anota cada chamada das funções que guardam e
# desenham o histórico. Fica fora do caminho padrão porque envolve funções do motor e muda a temporização.
RECORDER_WRAP = r"""() => {
    if (!window.__rec || window.__recWrapped) return;
    window.__recWrapped = true;
    const view = () => { const s = window._ogDoneTricks; return s && !Array.isArray(s) ? {key: s.key, n: (s.tricks || []).map(t => t.number), seen: s.seen, gap: !!s.gap} : null; };
    const wrap = (name, extra) => {
        const original = window[name];
        if (typeof original !== 'function') return;
        window[name] = function (...args) {
            const before = view();
            const result = original.apply(this, args);
            try {
                const more = extra(args, result);
                if (more) window.__rec.log('fn', Object.assign({fn: name, before, after: view()}, more));
            } catch (e) {}
            return result;
        };
    };
    wrap('syncOnlineTrickHistory', args => ({state: window.__rec.sum(args[0])}));
    wrap('rememberOnlineTrick', args => ({rw: args[0] && args[0].roundWins, res: args[0] && args[0].result}));
    // O desenho acontece a cada estado; só vale anotar quando as etiquetas na tela mudam.
    let lastTags = null;
    wrap('renderOnlineDoneTricks', () => {
        const tags = [...document.querySelectorAll('#og-won .g2-trick-tag')].map(t => t.textContent);
        const same = JSON.stringify(tags) === lastTags;
        lastTags = JSON.stringify(tags);
        return same ? null : {tags};
    });
    wrap('markOnlineTrickGap', () => ({}));
    wrap('resetOnlineTrickHistory', () => ({}));
}"""
COLLECT = r"""() => {
    const rec = window.__rec;
    const s = window.sioGameState;
    const store = window._ogDoneTricks;
    return {role: s && s.myRole, state: rec && s ? rec.sum(s) : null,
        store: store && !Array.isArray(store) ? {key: store.key, tricks: (store.tricks || []).map(t => ({n: t.number, before: t.before, res: t.result})), seen: store.seen, gap: !!store.gap} : null,
        dom: [...document.querySelectorAll('#og-won .g2-trick-tag')].map(t => t.textContent),
        tagsAfterResult: window.__tagsAfterResult || [],
        connected: !!(window.sio && window.sio.connected), authenticated: !!window.sioAuthenticated,
        monitor: window.__mon ? {v: window.__mon.v, seen: window.__mon.seen} : null,
        events: rec ? rec.events.slice(-3000) : []};
}"""
# A página chegou ao mesmo estado que o servidor mostrou ao anfitrião (sala, fase, vez, vazas, mesa, placar).
SETTLED = """snap => { const s = window.sioGameState; if (!s || s.isTeamGame) return false;
    const cards = (s.table || []).map(c => c.card.id);
    return s.roomCode === snap.room && s.phase === snap.phase && s.turn === snap.turn
        && JSON.stringify(s.roundWins || []) === JSON.stringify(snap.rounds)
        && JSON.stringify(cards) === JSON.stringify(snap.cards)
        && JSON.stringify(s.score) === JSON.stringify(snap.score); }"""
DIAG_DIR = os.environ.get("DIAG_DIR")
DIAG_FUNCOES = bool(os.environ.get("E2E_DIAG_FUNCOES"))
TRANSITORIO_AVISO = os.environ.get("E2E_TRANSITORIO") == "aviso"
CONTROLE = os.environ.get("E2E_CONTROLE_POSITIVO") == "1"
ACTIONS = []
CONTROLE_FEITO = []
RECARGAS = {}  # id(página) -> quantas vezes o teste a recarregou (rodada 6: um registro do monitor por carregamento)


def note(text, **extra):
    """Anotação do próprio teste na mesma escala de tempo das páginas (ms desde 1970)."""
    ACTIONS.append({"t": round(time.time() * 1000, 1), "acao": text, **extra})


def collect(pages, reason):
    out = {"motivo": str(reason)[:1500], "acoes": ACTIONS[-300:], "paginas": []}
    for page in pages:
        try:
            out["paginas"].append(page.evaluate(COLLECT))
        except Exception as exc:  # a página pode ter fechado
            out["paginas"].append({"erro": str(exc)[:300]})
    return out


def explain(dump):
    """Leitura rápida do dump (heurística; os eventos brutos ficam no arquivo). Por página: o monitor
    (o que ele anotou, sem espera), o primeiro estado recebido com menos vazas do que a página já tinha
    visto na mesma mão e, só com E2E_DIAG_FUNCOES=1, o primeiro momento em que o histórico guardado encolheu."""
    lines = []
    for page in dump["paginas"]:
        events = page.get("events") or []
        mon = (page.get("monitor") or {})
        parts = []
        if mon.get("v"):
            parts.append("monitor: " + ", ".join(f"{o['kind']} em t={o['t']}" for o in mon["v"][:4]))
        seen_rw, key_now, stale = {}, None, None
        for ev in events:
            if ev.get("kind") != "rx":
                continue
            if ev.get("ev") == "game_state":
                key_now = (ev.get("room"), ev.get("hand"), ev.get("vira"))
                n = len(ev.get("rw") or [])
                if n < seen_rw.get(key_now, 0) and stale is None:
                    stale = (n, seen_rw[key_now], ev.get("t"))
                seen_rw[key_now] = max(seen_rw.get(key_now, 0), n)
            elif ev.get("ev") == "round_result" and key_now is not None:
                seen_rw[key_now] = max(seen_rw.get(key_now, 0), len(ev.get("rw") or []))
        if stale:
            parts.append(f"recebeu estado com {stale[0]} vaza(s) depois de já ter visto {stale[1]} na mesma mão (t={stale[2]})")
        shrunk = None
        for ev in events:
            if ev.get("kind") == "fn" and ev.get("fn") in ("syncOnlineTrickHistory", "renderOnlineDoneTricks"):
                before, after = ev.get("before") or {}, ev.get("after") or {}
                if len(after.get("n") or []) < len(before.get("n") or []) and before.get("key") == after.get("key"):
                    shrunk = ev
        if shrunk:
            parts.append(f"histórico guardado encolheu {shrunk['before'].get('n')}->{shrunk['after'].get('n')} em {shrunk['fn']}")
        if not parts:
            parts.append("nenhum estado antigo e nenhuma ocorrência do monitor")
        lines.append(f"{page.get('role')}: " + "; ".join(parts))
    return " | ".join(lines)


def save_dump(dump, name):
    if not DIAG_DIR:
        return None
    os.makedirs(DIAG_DIR, exist_ok=True)
    path = os.path.join(DIAG_DIR, f"{name}-{int(time.time() * 1000)}-{os.getpid()}.json")
    with open(path, "w") as handle:
        json.dump(dump, handle, ensure_ascii=False)
    return path


def check_trick_tags(page, label, reloaded_hand=None):
    """Cada resultado de vaza: a última etiqueta é a vaza que acabou, com o número certo,
    e as etiquetas vêm em ordem. Na página que não recarregou, todas as vazas da mão aparecem."""
    records = page.evaluate("window.__tagsAfterResult || []")
    for rec in records:
        nums = [int(t.split("ª")[0]) for t in rec["tags"]]
        if not (nums and nums[-1] == rec["n"]):
            raise Transitoria(f"{label}: vaza {rec['n']} sem a etiqueta certa logo após o resultado: {rec}")
        if nums != sorted(set(nums)):
            raise Transitoria(f"{label}: etiquetas fora de ordem: {rec}")
        if (reloaded_hand is None or (rec["room"], rec["hand"]) != reloaded_hand) and nums != list(range(1, rec["n"] + 1)):
            raise Transitoria(f"{label}: faltam vazas da mão no histórico: {rec}")
    return records


def new_page(browser, contexts, errors, label, record=False):
    context = browser.new_context(viewport={"width": 393, "height": 852}, is_mobile=True, has_touch=True,
                                  extra_http_headers={"X-Forwarded-Proto": "https"})
    contexts.append(context)
    if record:
        context.add_init_script(MONITOR_INIT)
        context.add_init_script(RECORDER_INIT)
    page = context.new_page()
    page.set_default_timeout(TIMEOUT)
    page.on("pageerror", lambda error: errors.add(f"{label}: {error} {(error.stack or '').splitlines()[1:3]}"))
    page.route("https://fonts.**", lambda route: route.abort())
    page.goto(BASE, wait_until="domcontentloaded")
    ready(page)
    return page


def ready(page):
    page.wait_for_function("typeof closeModal === 'function' && typeof localRegister === 'function'")
    if DIAG_FUNCOES:
        page.evaluate(RECORDER_WRAP)  # só faz algo nas páginas com gravador


def reload_page(page, label):
    """Recarrega a página guardando antes o que o gravador já viu (a memória da página se perde)."""
    page.evaluate("window.__rec && window.__rec.flush()")
    note(f"recarrega {label}")
    RECARGAS[id(page)] = RECARGAS.get(id(page), 0) + 1  # o monitor tem de deixar um registro por carregamento
    page.reload(wait_until="domcontentloaded")
    ready(page)


def open_auth(page, screen):
    page.evaluate("closeModal('m-auth')")
    page.locator("#home").get_by_role("button", name=screen, exact=True).click()


def register_ui(page, name, email, password):
    open_auth(page, "Criar conta")
    form = page.locator("#la-register")
    form.locator("#rg-name").fill(name)
    form.locator("#rg-email").fill(email)
    # Senha curta é recusada antes de chegar ao servidor.
    form.locator("#rg-password").fill("curta")
    form.locator("#rg-password-confirm").fill("curta")
    page.evaluate("localRegister()")
    expect(form.locator("#rg-error")).to_contain_text("8 caracteres")
    form.locator("#rg-password").fill(password)
    form.locator("#rg-password-confirm").fill(password)
    form.locator("#rg-submit").click()
    page.wait_for_function("window.localUser?.id && window.sioAuthenticated")


def login_ui(page, email, secret, ok=True):
    open_auth(page, "Entrar")
    page.locator("#li-email").fill(email)
    page.locator("#li-password").fill(secret)
    page.locator("#li-submit").click()
    if ok:
        page.wait_for_function("window.localUser?.id && window.sioAuthenticated")
    else:
        expect(page.locator("#li-error")).to_be_visible()
        assert page.evaluate("!window.localUser")


def logout_ui(page):
    page.evaluate("openModal('m-auth');laShowScreen('la-logged')")
    page.get_by_role("button", name="Sair da conta").click()
    page.wait_for_function("!window.localUser")


def check_access(browser, contexts, errors):
    email = f"{uuid.uuid4().hex}@test.local"
    page = new_page(browser, contexts, errors, "acesso")
    register_ui(page, "Teste Senha", email, "senha-forte-123")
    page.reload(wait_until="domcontentloaded")
    ready(page)
    page.wait_for_function("window.localUser?.email && window.sioAuthenticated")
    logout_ui(page)
    page.reload(wait_until="domcontentloaded")
    ready(page)
    assert page.evaluate("!window.localUser"), "A saída deve encerrar a sessão"
    login_ui(page, email, "senha-errada-123", ok=False)
    login_ui(page, email, "senha-forte-123")
    print("acesso — cadastro, senha curta recusada, sessão após recarregar, saída, senha errada e login", flush=True)

    # O cadastro antigo com PIN de seis dígitos não existe mais.
    response = page.context.request.post(BASE + "/api/trpc/localAuth.register", data={
        "json": {"name": "Teste PIN", "email": f"{uuid.uuid4().hex}@test.local", "pin": "482913"}})
    assert response.status == 400, f"Cadastro com PIN deveria ser recusado: HTTP {response.status}"
    print("acesso — cadastro com PIN é recusado", flush=True)

    # Autorização de WhatsApp: a caixa vem marcada, mas só o botão registra.
    page.evaluate("closeModal('m-auth');openLegalScreen()")
    status = page.locator("#legal-whatsapp-status")
    expect(status).to_contain_text("desativados")
    expect(page.locator("#legal-whatsapp-optin")).to_be_checked()
    authorized = page.evaluate("window.trpcQuery('legal.whatsapp').then(r => r.authorized)")
    assert authorized is False, "Abrir a tela não pode registrar autorização"
    page.locator("#legal-whatsapp-phone").fill("+55 (55) 99999-0000")
    page.locator("#legal-whatsapp-form button[type=submit]").click()
    expect(status).to_contain_text("autorizados")
    assert page.evaluate("window.trpcQuery('legal.whatsapp').then(r => r.authorized)") is True
    page.locator("#legal-whatsapp-revoke").click()
    expect(status).to_contain_text("desativados")
    assert page.evaluate("window.trpcQuery('legal.whatsapp').then(r => r.authorized)") is False
    print("acesso — WhatsApp só registra pelo botão e a retirada funciona", flush=True)
    return page


def check_gauchao(page):
    # O tutorial da primeira partida é conferido em scripts/e2e-telas-v10.py.
    page.evaluate("localStorage.setItem('truco_ob_done', '1'); show('home')")
    page.locator(".ai-entry").click()
    expect(page.locator("#ai-selection")).to_be_visible()
    page.locator("#char-row .cc", has_text="Gauchão").click()
    hand = page.locator("#p-hand .hc")
    expect(hand).to_have_count(3)
    for key in ("Enter", " "):
        playable = page.locator("#p-hand .hc:not(.dis)")
        expect(playable.first).to_be_visible(timeout=TIMEOUT)
        before = page.locator("#hu-tbl .tc").count()
        playable.first.focus()
        page.keyboard.press(key)
        page.wait_for_function("n => document.querySelectorAll('#hu-tbl .tc').length > n || document.querySelectorAll('#p-hand .hc').length < 3",
                               arg=before)
        page.wait_for_timeout(2500)
    print("Gauchão — partida aberta e cartas jogadas com Enter e Espaço", flush=True)


def check_card_image_fallback(browser, contexts, errors):
    # A arte de uma carta não carrega: a carta volta a mostrar valor e naipe em texto,
    # e as outras seguem só com a arte. Vale na mão e na mesa contra o Gauchão.
    page = new_page(browser, contexts, errors, "imagem")
    register_ui(page, "Teste Imagem", f"{uuid.uuid4().hex}@test.local", "senha-forte-123")
    page.evaluate("closeModal('m-auth'); localStorage.setItem('truco_ob_done', '1'); show('home')")
    page.route("**/cartas/espadas-7.jpg", lambda route: route.abort())
    # A primeira distribuição da partida espera a lista de patrocinadores (alguns milissegundos,
    # sponsorSlots.ts). Se a mão de teste entrar antes, essa distribuição a sobrescreve. Por isso
    # o teste só injeta a mão depois que o jogo distribuiu a primeira mão de verdade.
    page.evaluate("startGame(CHARS[0])")
    page.wait_for_function("typeof TT_G !== 'undefined' && TT_G.handNo >= 1 && document.querySelectorAll('#p-hand .hc').length === 3")
    page.evaluate("""() => {
        const C = (r, s) => ({id: s + r, rank: r, suit: s, tv: window.__TRUCO_OFFLINE_GAME.tv(r, s), ev: window.__TRUCO_OFFLINE_GAME.ev(r)});
        stopTimer(); window.aiTurn = function () {};
        Object.assign(TT_G, {phase: 'playing', turn: 'hu', pHand: [C(7, 'Espadas'), C(4, 'Copas'), C(1, 'Bastos')], table: [{card: C(7, 'Espadas'), player: 'ai'}]});
        renderAll();
    }""")
    page.wait_for_function("document.querySelectorAll('#game .card-img-failed').length >= 2")
    shown = page.evaluate("""() => [...document.querySelectorAll('#p-hand .hc, #ai-tbl .tc')].map(c => ({
        label: c.getAttribute('aria-label'), failed: c.classList.contains('card-img-failed'),
        caption: getComputedStyle(c.querySelector('.card-caption')).display !== 'none',
        art: !!c.querySelector('img') && getComputedStyle(c.querySelector('img')).display !== 'none'}))""")
    for card in shown:
        broken = card["label"].startswith("7 de Espadas")
        assert card["failed"] == broken and card["caption"] == broken and card["art"] != broken, f"imagem: {card}"
    print(f"imagem — 7 de Espadas sem arte mostra o texto na mão e na mesa; as outras {len(shown) - 2} seguem com a arte", flush=True)


BLANK = "http://autoteste.invalid/"


def check_detector(browser, contexts, errors, blank=False):
    """Autoteste do monitor, no mesmo código que roda nas páginas do 1v1 (init script), com eventos
    sintéticos e uma página sem partida: o detector tem de ver o estado antigo e o histórico que
    encolhe, e não pode disparar com avanço normal nem com mão nova."""
    context = browser.new_context(viewport={"width": 393, "height": 852})
    contexts.append(context)
    context.add_init_script(MONITOR_INIT)
    page = context.new_page()
    page.set_default_timeout(TIMEOUT)
    page.on("pageerror", lambda error: errors.add(f"detector: {error}"))
    page.route("https://fonts.**", lambda route: route.abort())
    if blank:  # página em branco servida pelo próprio navegador: sem servidor, sem jogo
        page.route(BLANK + "**", lambda route: route.fulfill(content_type="text/html", body="<!doctype html><title>autoteste</title><body><script>window.__pagina = 1</script></body>"))
    page.goto(BLANK if blank else BASE, wait_until="domcontentloaded")
    page.wait_for_function("typeof window.__monSelfTest === 'function'")
    boot = page.evaluate("window.__mon.boot")
    if boot.get("readyState") != "loading" or boot.get("scripts") != 0:
        raise AssertionError(f"[instrumento] o monitor não entrou antes dos scripts da página: {boot}")
    got = page.evaluate("window.__monSelfTest()")
    if got != SELFTEST_EXPECTED:
        raise AssertionError(f"[instrumento] autoteste do detector: esperado {SELFTEST_EXPECTED}, veio {got}")
    print(f"detector ({'página em branco' if blank else 'página do jogo'}) — entrou antes dos scripts da página; vê T1, T2, T3 e T4 nos casos "
          f"que as provocam, #og-won criado depois e trocado, e não dispara com avanço normal, empate nem mão nova; "
          f"limite mostrado: encolher e voltar na mesma tarefa não é visto: {got}", flush=True)
    check_instrument_rules()


def check_instrument_rules():
    """Controle da conferência C17 (adendo da rodada 5): cada defeito de instrumento, montado à mão, tem de ser
    acusado pela própria instrument_problems, e um carregamento sadio não pode ser acusado."""
    sadio = {"boot": {"readyState": "loading", "scripts": 0}, "hooks": [{"conectado": False, "estadoAntes": False}],
             "seen": {"state": 5, "result": 2}, "gravador": {"state": 5, "result": 2, "eventos": 7}}
    casos = {"entrou tarde": ({"boot": {"readyState": "interactive", "scripts": 3}}, "não antes dos scripts"),
             "sem gravador": ({"gravador": None}, "sem gravador"),
             "não ligou socket": ({"hooks": []}, "não ligou socket nenhum"),
             "ligou depois do estado": ({"hooks": [{"conectado": False, "estadoAntes": True}]}, "já tendo estado do jogo"),
             "ligou socket conectado": ({"hooks": [{"conectado": True, "estadoAntes": False}]}, "já conectado"),
             "perdeu game_state": ({"seen": {"state": 4, "result": 2}}, "monitor viu 4 game_state"),
             "perdeu round_result": ({"seen": {"state": 5, "result": 1}}, "e 1 round_result"),
             # rodada 6 (P3-22-13)
             "entrou com script já carregado": ({"boot": {"readyState": "loading", "scripts": 1}}, "1 script(s) já carregado(s)"),
             "não ligou socket sem game_state": ({"hooks": [], "seen": {"state": 0, "result": 0}, "gravador": {"state": 0, "result": 0, "eventos": 2}}, "não ligou socket nenhum")}
    if instrument_problems("controle", [sadio]) or instrument_problems("controle", [sadio, sadio], 2):
        raise AssertionError(f"[instrumento] a conferência C17 acusou um carregamento sadio: {instrument_problems('controle', [sadio])}")
    for nome, (troca, trecho) in casos.items():
        got = instrument_problems("controle", [{**sadio, **troca}])
        if len(got) != 1 or trecho not in got[0]:
            raise AssertionError(f"[instrumento] a conferência C17 não acusou '{nome}' como devia: {got}")
    listas = {"nenhum registro": (([], None), "nenhum registro de carregamento"),
              "registro a menos": (([sadio], 2), "1 registro(s) de carregamento do monitor para 2 carregamento(s)"),
              "registro a mais": (([sadio, sadio], 1), "2 registro(s) de carregamento do monitor para 1 carregamento(s)")}
    for nome, ((insts, esperado), trecho) in listas.items():
        got = instrument_problems("controle", insts, esperado)
        if len(got) != 1 or trecho not in got[0]:
            raise AssertionError(f"[instrumento] a conferência C17 não acusou '{nome}' como devia: {got}")
    t1 = [("anfitrião", "T1"), ("convidado", "T1"), ("anfitrião", "T2")]
    feito = [("p1", ["T1"]), ("p2", ["T1"])]
    controle = {"os dois viram T1": ((feito, t1), []),
                "só um viu T1": ((feito, [("anfitrião", "T1"), ("anfitrião", "T2"), ("convidado", "T2")]), ["do convidado não viu"]),
                "nenhum viu T1": ((feito, []), ["do anfitrião não viu", "do convidado não viu"]),
                "injetado numa página só": (([("p1", ["T1"])], t1), ["em 1 página(s)"]),
                "nada injetado": (([], t1), ["nada foi injetado"])}
    for nome, ((done, provoked), trechos) in controle.items():
        got = control_problems(done, provoked)
        if len(got) != len(trechos) or any(t not in g for t, g in zip(trechos, got)):
            raise AssertionError(f"[instrumento] a conferência do controle positivo errou em '{nome}': {got}")
    print(f"conferência do instrumento (C17 e rodada 6) — acusa os {len(casos) + len(listas)} defeitos montados à mão "
          f"({', '.join(list(casos) + list(listas))}) e não acusa o carregamento sadio; controle positivo exige T1 em cada jogador "
          f"({len(controle)} casos: {', '.join(controle)})", flush=True)


def instrument_counts(monitors):
    """Os números que a conferência C17 comparou, para ficarem no log (adendo da rodada 5)."""
    out = []
    for who, mon in zip(("anfitrião", "convidado"), monitors):
        for n, inst in enumerate((mon or {}).get("instancias") or [], 1):
            boot, seen, rec, hooks = inst.get("boot") or {}, inst.get("seen") or {}, inst.get("gravador") or {}, inst.get("hooks") or []
            out.append(f"{who}, carregamento {n}: entrou com o documento em {boot.get('readyState')!r} e {boot.get('scripts')} script(s); "
                       f"{len(hooks)} socket(s) ligado(s), {sum(1 for h in hooks if not h.get('conectado'))} antes de conectar; "
                       f"game_state monitor {seen.get('state')} / gravador {rec.get('state')}; round_result monitor {seen.get('result')} / gravador {rec.get('result')}; "
                       f"#og-won fora da tela {seen.get('vanish', 0)} vez(es)")
    return out


def settle(page, snap, label):
    """Espera a página chegar ao estado que o anfitrião mostrou. Sem isso, o teste lê de uma
    página o que só a outra já viu (as duas recebem os mesmos avisos, mas não no mesmo instante)."""
    try:
        page.wait_for_function(SETTLED, arg=snap, timeout=TIMEOUT)
    except PlaywrightTimeout:
        raise EstadoFinal(f"1v1: {label} não chegou ao estado do anfitrião em {TIMEOUT // 1000} s: "
                          f"anfitrião={ {k: snap[k] for k in ('room', 'phase', 'turn', 'rounds', 'cards', 'score')} }, página={page.evaluate(VIEW)}") from None


MONITOR_READ = """() => {
    if (!window.__mon) return null;
    let before = [];
    try { before = JSON.parse(sessionStorage.getItem('__mon_inst_v2') || '[]'); } catch (e) {}
    return {v: window.__mon.v, seen: window.__mon.seen, instancias: before.concat([window.__monInstance()])};
}"""


def read_monitor(pages):
    out = []
    for page in pages:
        try:
            out.append(page.evaluate(MONITOR_READ))
        except Exception as exc:  # a página pode ter fechado
            out.append({"erro": str(exc)[:200]})
    return out


def instrument_problems(who, instances, expected=None):
    """Monitor presente desde o início (rodada 5, C17), em cada carregamento da página: entrou antes dos scripts
    da página, ligou cada socket antes de ele conectar (e o primeiro antes de a página ter estado do jogo) e viu
    exatamente os game_state e round_result que o gravador viu no mesmo carregamento.
    Rodada 6 (P3-22-13): o documento tem de estar em 'loading' E sem nenhum script; todo carregamento do online
    1×1 é uma página com conta que abre o socket, então o gancho é obrigatório em todos (mesmo sem game_state);
    nenhum registro, ou menos registros que carregamentos (`expected` = 1 + recargas feitas pelo teste), é
    falha, nunca prova de integridade. O gravador e o monitor são ligados pelo mesmo ponto (o setter de
    window.sio): a igualdade dos contadores é conferência relativa, não captura independente."""
    if not instances:
        return [f"{who}: nenhum registro de carregamento do monitor (sem registro não há prova de que ele estava lá)"]
    out = []
    if expected is not None and len(instances) != expected:
        out.append(f"{who}: {len(instances)} registro(s) de carregamento do monitor para {expected} carregamento(s) da página")
    for n, inst in enumerate(instances, 1):
        tag = f"{who}, carregamento {n}"
        boot = inst.get("boot") or {}
        if boot.get("readyState") != "loading" or boot.get("scripts") != 0:
            out.append(f"{tag}: o monitor entrou com o documento em {boot.get('readyState')!r} e {boot.get('scripts')} script(s) já carregado(s), não antes dos scripts da página")
        hooks, seen, rec = inst.get("hooks") or [], inst.get("seen") or {}, inst.get("gravador")
        if rec is None:
            out.append(f"{tag}: sem gravador para comparar")
            continue
        if not hooks:
            out.append(f"{tag}: o monitor não ligou socket nenhum (o gravador viu {rec['state']} game_state)")
        if hooks and hooks[0].get("estadoAntes"):
            out.append(f"{tag}: o monitor ligou o primeiro socket com a página já tendo estado do jogo")
        if any(h.get("conectado") for h in hooks):
            out.append(f"{tag}: o monitor ligou um socket já conectado {hooks}")
        if (seen.get("state"), seen.get("result")) != (rec["state"], rec["result"]):
            out.append(f"{tag}: monitor viu {seen.get('state')} game_state e {seen.get('result')} round_result; o gravador, {rec['state']} e {rec['result']} ({rec['eventos']} eventos guardados)")
    return out


def summarize_monitor(monitors, expected=(None, None)):
    """(ocorrências, instrumento_morto, provocadas): o que o monitor anotou, quem não viu nada
    (instrumento morto) e o que o controle positivo provocou de propósito (marcado "sintetico").
    `expected`: quantos carregamentos cada página teve (anfitrião, convidado)."""
    found, dead, provoked = [], [], []
    for who, mon, n_loads in zip(("anfitrião", "convidado"), monitors, expected):
        if not mon or mon.get("erro"):
            dead.append(f"{who}: sem monitor ({(mon or {}).get('erro')})")
            continue
        seen = mon["seen"]
        if not (seen["state"] and seen["result"] and seen["draw"]):
            dead.append(f"{who}: o monitor viu {seen}")
        dead.extend(instrument_problems(who, mon.get("instancias") or [], n_loads))
        for o in mon["v"]:
            if o.get("sintetico"):
                provoked.append((who, o["kind"]))
            elif o["kind"] == "T1":
                found.append(f"{who}: T1 estado com {o['recebeu']} vaza(s) depois de já ter visto {o['jaVisto']} na mão {o['mao']} (t={o['t']})")
            elif o["kind"] == "T2" and o.get("sumiu"):
                found.append(f"{who}: T2 o histórico (#og-won) sumiu da tela com {o['antes']} etiqueta(s) já mostradas na mão {o['mao']}: {o['sumiu']} (t={o['t']})")
            elif o["kind"] == "T2":
                found.append(f"{who}: T2 histórico desenhado com {o['viu']} etiqueta(s) depois de já ter mostrado {o['antes']} na mão {o['mao']} (t={o['t']})")
            elif o["kind"] == "T3":
                found.append(f"{who}: T3 {o['origem']} com vazas {o['recebeu']} que não continuam as já vistas {o['visto']} na mão {o['mao']} (t={o['t']})")
            else:
                found.append(f"{who}: T4 histórico trocou etiqueta já mostrada: {o['mostradas']} -> {o['viu']} na mão {o['mao']} (t={o['t']})")
    return found, dead, provoked


def control_problems(done, provoked):
    """Controle positivo (rodada 6, P3-22-13): o estado antigo é injetado nas DUAS páginas e cada jogador tem
    de ver T1 no seu próprio monitor; T1 de um só não conta pelos dois."""
    if not done:
        return ["[instrumento] controle positivo: a partida acabou sem uma mão que chegasse a duas vazas depois da queda de conexão; nada foi injetado"]
    out = []
    if len(done) != 2:
        out.append(f"[instrumento] controle positivo: o estado antigo foi injetado em {len(done)} página(s), não nas duas")
    for who in ("anfitrião", "convidado"):
        kinds = sorted({k for w, k in provoked if w == who})
        if "T1" not in kinds:
            out.append(f"[instrumento] controle positivo: o monitor do {who} não viu o estado antigo injetado (viu {kinds})")
    return out


def check_online_1v1(browser, contexts, errors):
    pages = []
    ACTIONS.clear()
    CONTROLE_FEITO.clear()
    RECARGAS.clear()
    failure = None
    try:
        _online_1v1(browser, contexts, errors, pages)
    except Exception as exc:
        failure = exc
    monitors = read_monitor(pages)
    transient, dead, provoked = summarize_monitor(monitors, [1 + RECARGAS.get(id(p), 0) for p in pages])
    for line in instrument_counts(monitors):
        print(f"1v1 — instrumento: {line}", flush=True)
    # O monitor só vale se estava vivo. Um instrumento morto é falha, não "nenhuma ocorrência".
    # Se a partida nem chegou ao fim, os contadores podem estar zerados por isso; só acusa instrumento morto
    # quando o resto do passo terminou sem falha.
    dead = dead if failure is None else []
    parts = []
    if CONTROLE and failure is None:
        problems = control_problems(CONTROLE_FEITO, provoked)
        parts.extend(problems)
        if not problems:
            per = {who: sorted({k for w, k in provoked if w == who}) for who in ("anfitrião", "convidado")}
            print(f"1v1 — controle positivo: cada monitor viu o estado antigo injetado na sua página: {per} (T2 depende de o motor desenhar o estado antigo)", flush=True)
    if transient and TRANSITORIO_AVISO:
        print(f"online 1×1 — AVISO transitório (E2E_TRANSITORIO=aviso; não conta como falha): {' | '.join(transient)}"[:1800], flush=True)
    elif transient:
        parts.append(f"[inconsistência transitória] {len(transient)} ocorrência(s) vista(s) pelo monitor, sem espera: {' | '.join(transient)}")
    if dead:
        parts.append(f"[instrumento] {' | '.join(dead)}")
    if failure is not None:
        kind = "inconsistência transitória" if isinstance(failure, Transitoria) else "funcional" if isinstance(failure, Funcional) else "estado final"
        parts.append(f"[{kind}] {str(failure)[:800]}")
    if parts or os.environ.get("DIAG_SEMPRE"):
        dump = collect(pages, " ; ".join(parts) or "passou")
        path = save_dump(dump, "falha-1v1" if parts else "ok-1v1")
        if parts:
            raise AssertionError(" ".join(parts)[:1700] + f" [leitura do registro: {explain(dump)}]" + (f" [registro: {path}]" if path else "")) from failure


def _online_1v1(browser, contexts, errors, pages):
    for seat in (1, 2):
        page = new_page(browser, contexts, errors, f"1v1-p{seat}", record=True)
        pages.append(page)
        register_ui(page, f"Online {seat}", f"{uuid.uuid4().hex}@test.local", "senha-forte-123")
        page.evaluate("closeModal('m-auth')")
    host, guest = pages
    host.evaluate("openOnlineLobby()")
    host.wait_for_function("window.sioAuthenticated")
    host.evaluate("socketCreateRoom()")
    host.wait_for_function("/^[A-Z0-9]{4}$/.test(document.getElementById('sio-rcode').textContent.trim())")
    room = host.locator("#sio-rcode").inner_text().strip()
    guest.evaluate("openOnlineLobby()")
    guest.evaluate("code => { document.getElementById('sio-join-code').value = code; socketJoinRoom(); }", room)
    for page in pages:
        expect(page.locator("#online-game")).to_be_visible(timeout=TIMEOUT)
        page.wait_for_function("window.sioGameState?.myHand?.length === 3")
    note("sala aberta", room=room)
    print(f"1v1 — sala {room} criada e aceita, os dois receberam três cartas", flush=True)

    reconnected = refuse_checked = keyboard_checked = False
    renumber_checked = False
    renumber_page = renumber_hand = None
    drop_checked = False
    control_done = False
    reloaded_role = None
    moves = 0
    by_role = {}
    deadline = time.monotonic() + 600
    while time.monotonic() < deadline:
        for page in pages:
            page.evaluate(TAG_HOOK)
            view = page.evaluate(VIEW)
            if view:
                by_role[view["role"]] = page
        state = host.evaluate(VIEW)
        if state and state["phase"] == "game_over":
            break
        if not state or state["phase"] != "playing" or len(by_role) < 2:
            host.wait_for_timeout(50)
            continue
        actor = by_role[state["turn"]]
        other = by_role["p2" if state["turn"] == "p1" else "p1"]

        if not reconnected and state["cards"]:
            # Reconexão com uma carta na mesa: a mão, a vez e o placar voltam iguais.
            reloaded = other
            settle(reloaded, state, "quem vai recarregar")
            before = reloaded.evaluate(VIEW)
            reload_page(reloaded, f"{before['role']} com uma carta na mesa")
            reloaded.wait_for_function("window.sioGameState?.myHand && window.sioAuthenticated", timeout=TIMEOUT * 2)
            expect(reloaded.locator("#online-game")).to_be_visible(timeout=TIMEOUT)
            after = reloaded.evaluate(VIEW)
            for key in ("room", "role", "turn", "score", "hand", "cards", "phase"):
                assert after[key] == before[key], f"1v1: {key} mudou após recarregar: {before[key]} -> {after[key]}"
            print(f"1v1 — {after['role']} recarregou com uma carta na mesa e recuperou a partida", flush=True)
            reconnected = True
            reloaded_role = after["role"]
            reloaded.evaluate("sio.on('game_over', d => { window.__gameOverSeen = d; })")
            continue

        if not refuse_checked and state["truco"] == 1 and state["rounds"]:
            before = state["score"]
            note("pede Truco", quem=state["turn"])
            actor.locator("#og-actions .sb-truco").click()
            # A faixa aparece na mesa e a resposta fica na barra de baixo, com o valor de cada uma.
            expect(other.locator("#m-online-truco")).to_contain_text("Truco!", timeout=TIMEOUT)
            other.wait_for_function("() => document.querySelectorAll('#og-actions .sb-yes').length === 1")
            bar = other.evaluate(TRUCO_BAR)
            assert bar == ["Quero, vale 2", "Retruco, vale 3", "Não quero, perde 1"], f"1v1: barra do Truco: {bar}"
            # Quem responde recarrega a página no meio do pedido: a faixa e a resposta voltam.
            reload_page(other, "quem responde o Truco")
            other.wait_for_function("window.sioGameState?.phase === 'truco_neg' && window.sioAuthenticated", timeout=TIMEOUT * 2)
            other.evaluate(TAG_HOOK)
            expect(other.locator("#m-online-truco")).to_contain_text("Truco!", timeout=TIMEOUT)
            other.wait_for_function("() => document.querySelectorAll('#og-actions .sb-yes').length === 1")
            bar = other.evaluate(TRUCO_BAR)
            assert bar == ["Quero, vale 2", "Retruco, vale 3", "Não quero, perde 1"], f"1v1: barra do Truco depois de recarregar: {bar}"
            print("1v1 — quem respondia o Truco recarregou e a faixa e a resposta voltaram", flush=True)
            other.locator("#og-actions").get_by_role("button", name=re.compile(r"^Não quero")).click()
            host.wait_for_function("prior => { const s = window.sioGameState; return s && (s.score.p1 + s.score.p2) === prior; }",
                                   arg=before["p1"] + before["p2"] + 1)
            print(f"1v1 — correu do Truco na vaza {len(state['rounds']) + 1}: placar {host.evaluate(VIEW)['score']}", flush=True)
            refuse_checked = True
            continue

        if refuse_checked and not renumber_checked and renumber_page is None and len(state["rounds"]) == 1 and not state["cards"]:
            # Recarrega depois da 1ª vaza: a vaza seguinte tem de aparecer como 2ª.
            settle(other, state, "quem vai recarregar depois da 1ª vaza")
            renumber_page = other
            renumber_hand = (state["room"], host.evaluate("sioGameState.handMano"))
            reload_page(other, "depois da 1ª vaza")
            other.wait_for_function("window.sioGameState?.myHand && window.sioAuthenticated", timeout=TIMEOUT * 2)
            other.evaluate("window.__reloads = 1")
            other.evaluate(TAG_HOOK)
            print("1v1 — recarregou depois da 1ª vaza para conferir a numeração da 2ª", flush=True)
            continue

        if renumber_checked and not drop_checked and other is not renumber_page and len(state["rounds"]) == 1 and not state["cards"]:
            # A conexão cai e volta sozinha, sem recarregar a página, no meio da mesma mão:
            # o histórico guardado passa pela retomada porque é a mesma mão (mesmo placar,
            # vazas e cartas conferem) e a 1ª vaza continua lá.
            # A página lê o que o servidor mandou com o seu próprio relógio: espera chegar ao
            # estado que o anfitrião já mostra e receber o resultado da 1ª vaza, que vem logo
            # depois do estado. Se ela está no mesmo estado e a 1ª vaza não aparece, aí sim falta.
            settle(other, state, "quem vai cair")
            try:
                other.wait_for_function("() => document.querySelectorAll('#og-won .g2-trick-tag').length >= 1", timeout=TIMEOUT)
            except PlaywrightTimeout:
                pass
            tags_before = other.evaluate("[...document.querySelectorAll('#og-won .g2-trick-tag')].map(t => t.textContent)")
            assert tags_before and tags_before[0].startswith("1ª vaza"), f"1v1: antes da queda, a 1ª vaza deveria estar no histórico: {tags_before} (a página já estava no mesmo estado do anfitrião)"
            note("derruba a conexão", quem=other.evaluate("sioGameState.myRole"))
            other.evaluate("""() => {
                window.__reconSeen = false;
                window.__dropHand = window.sioGameState.handMano;
                window.sio.on('game_state', d => { if (d.reconnected) window.__reconSeen = true; });
                window.sio.io.engine.close();
            }""")
            other.wait_for_function("window.__reconSeen && window.sioAuthenticated", timeout=TIMEOUT * 2)
            settle(other, state, "quem caiu, depois de voltar")
            other.wait_for_timeout(300)
            tags_after = other.evaluate("[...document.querySelectorAll('#og-won .g2-trick-tag')].map(t => t.textContent)")
            assert tags_after == tags_before, f"1v1: depois da reconexão na mesma mão o histórico mudou: {tags_before} -> {tags_after}"
            print(f"1v1 — a conexão caiu e voltou no meio da mão; o histórico ficou igual: {tags_after}", flush=True)
            drop_checked = True
            continue

        if CONTROLE and drop_checked and not control_done and len(state["rounds"]) == 2 and not state["cards"]:
            # Rodada 6 (P3-22-13): nas DUAS páginas, cada uma com o seu próprio estado; cada monitor tem de ver T1.
            for target in (other, actor):
                settle(target, state, "quem vai receber o estado antigo do controle")
                role = target.evaluate("sioGameState.myRole")
                note("controle positivo: injeta game_state antigo", quem=role)
                injected = target.evaluate("""async () => {
                    const mon = window.__mon;
                    const stale = JSON.parse(JSON.stringify(window.sioGameState));
                    stale.roundWins = stale.roundWins.slice(0, 1); stale.reconnected = false;
                    mon.synthetic = true;
                    window.sio.onevent({data: ['game_state', stale]});
                    await new Promise(resolve => setTimeout(resolve, 60));
                    mon.synthetic = false;
                    return mon.v.filter(o => o.sintetico).map(o => o.kind);
                }""")
                print(f"1v1 — controle positivo: estado antigo (1 vaza numa mão com 2) injetado em {role}, o monitor dele anotou {injected}", flush=True)
                CONTROLE_FEITO.append((role, injected))
            control_done = True
            continue

        playable = actor.locator("#og-my-hand .hc:not(.dis)")
        actor.wait_for_function("() => document.querySelector('#og-my-hand .hc:not(.dis)') || window.sioGameState?.phase !== 'playing'")
        if not playable.count():
            continue
        if not keyboard_checked and playable.count() >= 2:
            playable.first.focus()
            actor.keyboard.press("Tab")
            if not playable.nth(1).evaluate("el => el === document.activeElement"):
                raise Funcional("1v1: Tab não chegou à segunda carta")
            if other.locator("#og-my-hand .hc[tabindex='0']").count() != 0:
                raise Funcional("1v1: carta fora da vez com foco")
            keyboard_checked = True
        moves += 1
        note("joga uma carta", quem=state["turn"], n=moves)
        if moves % 3 == 0:
            playable.first.click()
        else:
            playable.first.focus()
            actor.keyboard.press("Enter" if moves % 3 == 1 else " ")
        host.wait_for_function("prior => { const s = window.sioGameState; return !s || s.phase !== 'playing' || JSON.stringify((s.table || []).map(t => t.card.id)) !== JSON.stringify(prior) || (s.roundWins || []).length !== %d; }" % len(state["rounds"]),
                               arg=state["cards"])
        if renumber_page is not None and not renumber_checked:
            recs = [r for r in renumber_page.evaluate("window.__tagsAfterResult || []")
                    if (r["room"], r["hand"]) == renumber_hand and r["n"] == 2]
            if recs:
                if not (recs[0]["tags"] == [t for t in recs[0]["tags"] if t.startswith("2ª vaza")] and len(recs[0]["tags"]) == 1):
                    raise Transitoria(f"1v1: depois de recarregar, a 2ª vaza deveria aparecer sozinha como 2ª: {recs[0]}")
                print(f"1v1 — depois de recarregar, a vaza seguinte apareceu como \"{recs[0]['tags'][0]}\"", flush=True)
                renumber_checked = True
    else:
        raise AssertionError("1v1: tempo esgotado antes do fim da partida")

    final = host.evaluate(VIEW)
    assert reconnected and refuse_checked and keyboard_checked and renumber_checked and drop_checked, (reconnected, refuse_checked, keyboard_checked, renumber_checked, drop_checked)
    for page in pages:
        role = page.evaluate("sioGameState?.myRole")
        recs = check_trick_tags(page, f"1v1 {role}", renumber_hand if page is renumber_page else None)
        assert recs, f"1v1 {role}: nenhum resultado de vaza registrado"
        print(f"1v1 — {role}: {len(recs)} vazas conferidas no histórico logo após o resultado", flush=True)
    assert final["phase"] == "game_over" and max(final["score"].values()) >= 12, final
    winner = max(final["score"], key=final["score"].get)
    for page in pages:
        view = page.evaluate(VIEW)
        assert view["score"] == final["score"], (view["score"], final["score"])
        modal = page.locator("#m-online-gameover")
        try:
            expect(modal).to_be_visible(timeout=TIMEOUT)
        except AssertionError:
            diag = page.evaluate("({seen: window.__gameOverSeen || null, active: sioGameActive, room: sioRoom, leaving: typeof leavingOnlineMatch !== 'undefined' && leavingOnlineMatch})")
            raise AssertionError(f"1v1: {view['role']} (recarregou: {view['role'] == reloaded_role}) não viu o resultado final: {diag}")
        expect(modal).to_contain_text("Vitória" if view["role"] == winner else "Derrota")
        score = re.search(r"(\d+)\s*[×x]\s*(\d+)", modal.inner_text())
        assert score and sorted(map(int, score.groups())) == sorted(final["score"].values()), modal.inner_text()
    print(f"1v1 — placar final igual para os dois: {final['score']}", flush=True)


if __name__ == "__main__":
    failed = False
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"))
        if os.environ.get("E2E_SO_AUTOTESTE") == "1":  # só o autoteste do monitor, sem servidor (rodada 5, C16)
            contexts = []
            try:
                check_detector(browser, contexts, set(), blank=True)
            except Exception as exc:
                failed = True
                print(f"detector transitório — FALHOU: {str(exc)[:1500]}", flush=True)
            browser.close()
            raise SystemExit(int(failed))
        for name, step in (("detector transitório", lambda c, e: check_detector(browser, c, e)),
                           ("acesso e Gauchão", lambda c, e: check_gauchao(check_access(browser, c, e))),
                           ("carta sem imagem", lambda c, e: check_card_image_fallback(browser, c, e)),
                           ("online 1×1", lambda c, e: check_online_1v1(browser, c, e))):
            contexts, errors = [], set()
            try:
                step(contexts, errors)
                assert not errors, "Exceções JavaScript: " + "; ".join(sorted(errors))
            except Exception as exc:
                failed = True
                print(f"{name} — FALHOU: {str(exc)[:1500]}", flush=True)
            finally:
                for context in contexts:
                    context.close()
        browser.close()
    raise SystemExit(int(failed))
