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


# Monitor de inconsistência transitória. Entra em cada página do "online 1×1" antes de qualquer script
# dela e NÃO espera nada: olha cada estado recebido e cada desenho do histórico no instante em que
# acontecem. Duas regras, as duas "dentro da mesma mão" (sala, mano e vira):
#   T1  um game_state chega com MENOS vazas do que a página já viu nessa mão (estado antigo);
#   T2  o histórico desenhado (#og-won .g2-trick-tag) passa a ter MENOS etiquetas do que já teve.
# A mão nova começa do zero e a página recarregada começa sem memória, então nenhuma das duas dispara aí.
# As ocorrências ficam em window.__mon.v (e no sessionStorage, para sobreviver ao recarregamento que o
# teste provoca). O mesmo código roda no autoteste (check_detector), com eventos sintéticos, em uma
# página sem partida.
MONITOR_INIT = r"""(() => {
    if (window.__monMake) return;
    const stamp = () => Math.round(performance.now() * 10) / 10;
    const cardId = c => (c && (c.id || (c.rank + '|' + c.suit))) || null;
    window.__monMake = persist => {
        const m = {v: [], key: null, rw: 0, tags: 0, synthetic: false, seen: {state: 0, result: 0, draw: 0}};
        if (persist) { try { m.v = JSON.parse(sessionStorage.getItem(persist) || '[]'); } catch (e) {} }
        const add = (kind, detail) => {
            m.v.push(Object.assign({t: stamp(), kind, mao: m.key}, m.synthetic ? {sintetico: true} : {}, detail));
            if (persist) { try { sessionStorage.setItem(persist, JSON.stringify(m.v)); } catch (e) {} }
        };
        m.state = s => {
            if (!s || s.isTeamGame) return;
            m.seen.state++;
            const n = (s.roundWins || []).length;
            const key = [s.roomCode, s.handMano, cardId(s.vira)].join('|');
            if (key !== m.key) { m.key = key; m.rw = n; m.tags = 0; return; }
            if (n < m.rw) add('T1', {recebeu: n, jaVisto: m.rw, roundWins: s.roundWins});
            else m.rw = n;
        };
        m.result = d => {
            m.seen.result++;
            if (m.key != null && d) m.rw = Math.max(m.rw, (d.roundWins || []).length);
        };
        m.draw = tags => {
            m.seen.draw++;
            if (m.key == null) return;
            if (tags.length < m.tags) add('T2', {viu: tags.length, antes: m.tags, tags});
            else m.tags = tags.length;
        };
        return m;
    };
    window.__monHook = (sock, m) => {
        if (!sock || sock.__monHooked || typeof sock.onAny !== 'function') return;
        sock.__monHooked = true;
        sock.onAny((ev, ...args) => {
            if (ev === 'game_state') m.state(args[0]);
            else if (ev === 'round_result') m.result(args[0]);
        });
    };
    window.__monWatch = (el, m) => {
        const read = () => [...el.querySelectorAll('.g2-trick-tag')].map(t => t.textContent);
        const observer = new MutationObserver(() => m.draw(read()));
        observer.observe(el, {childList: true, subtree: true, characterData: true});
        return observer;
    };
    const live = window.__mon = window.__monMake('__mon_v1');
    let watched = null;
    const find = () => {
        const el = document.getElementById('og-won');
        if (el && el !== watched) { watched = el; window.__monWatch(el, live); }
    };
    setInterval(find, 200);  // o motor monta a mesa online depois do carregamento
    document.addEventListener('DOMContentLoaded', find);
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
        // Nada disto pode disparar: avanço normal, mão nova, mão nova com o mesmo mano.
        m = window.__monMake();
        m.state(mk([])); m.state(mk(['p1'])); m.result({roundWins: ['p1']}); m.draw(['1ª vaza: tua']);
        m.state(mk(['p1', 'p2'])); m.result({roundWins: ['p1', 'p2']}); m.draw(['1ª vaza: tua', '2ª vaza: dele']);
        m.state(mk([], 'p2', 'Ouros7')); m.draw([]);
        m.state(mk(['p2'], 'p2', 'Ouros7')); m.draw(['1ª vaza: dele']);
        m.state(mk([], 'p1', 'Copas4')); m.draw([]);
        out.semFalsoAlarme = kinds(m);
        // A fiação do gancho do socket (onAny) com um socket de mentira.
        const fake = {fn: null, onAny(f) { this.fn = f; }};
        m = window.__monMake(); window.__monHook(fake, m);
        fake.fn('game_state', mk(['p1'])); fake.fn('round_result', {roundWins: ['p1', 'p2']}); fake.fn('game_state', mk(['p1']));
        out.fiacao = kinds(m);
        // A fiação do observador do histórico desenhado.
        const box = document.createElement('div');
        const draw = n => { box.innerHTML = Array.from({length: n}, (_, i) => '<span class="g2-trick-tag">' + (i + 1) + 'ª vaza</span>').join(''); };
        m = window.__monMake(); m.state(mk(['p1', 'p2']));
        const observer = window.__monWatch(box, m);
        draw(1); await tick(); draw(2); await tick(); draw(1); await tick();
        observer.disconnect();
        out.dom = kinds(m);
        return out;
    };
})();"""
SELFTEST_EXPECTED = {"estadoAntigo": ["T1"], "etiquetasEncolhem": ["T2"], "semFalsoAlarme": [], "fiacao": ["T1"], "dom": ["T2"]}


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


def check_detector(browser, contexts, errors):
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
    page.goto(BASE, wait_until="domcontentloaded")
    page.wait_for_function("typeof window.__monSelfTest === 'function'")
    got = page.evaluate("window.__monSelfTest()")
    if got != SELFTEST_EXPECTED:
        raise AssertionError(f"[instrumento] autoteste do detector: esperado {SELFTEST_EXPECTED}, veio {got}")
    print("detector — vê estado antigo e histórico que encolhe, e não dispara com avanço normal nem com mão nova", flush=True)


def settle(page, snap, label):
    """Espera a página chegar ao estado que o anfitrião mostrou. Sem isso, o teste lê de uma
    página o que só a outra já viu (as duas recebem os mesmos avisos, mas não no mesmo instante)."""
    try:
        page.wait_for_function(SETTLED, arg=snap, timeout=TIMEOUT)
    except PlaywrightTimeout:
        raise EstadoFinal(f"1v1: {label} não chegou ao estado do anfitrião em {TIMEOUT // 1000} s: "
                          f"anfitrião={ {k: snap[k] for k in ('room', 'phase', 'turn', 'rounds', 'cards', 'score')} }, página={page.evaluate(VIEW)}") from None


def read_monitor(pages):
    out = []
    for page in pages:
        try:
            out.append(page.evaluate("window.__mon ? {v: window.__mon.v, seen: window.__mon.seen} : null"))
        except Exception as exc:  # a página pode ter fechado
            out.append({"erro": str(exc)[:200]})
    return out


def summarize_monitor(monitors):
    """(ocorrências, instrumento_morto, provocadas): o que o monitor anotou, quem não viu nada
    (instrumento morto) e o que o controle positivo provocou de propósito (marcado "sintetico")."""
    found, dead, provoked = [], [], []
    for who, mon in zip(("anfitrião", "convidado"), monitors):
        if not mon or mon.get("erro"):
            dead.append(f"{who}: sem monitor ({(mon or {}).get('erro')})")
            continue
        seen = mon["seen"]
        if not (seen["state"] and seen["result"] and seen["draw"]):
            dead.append(f"{who}: o monitor viu {seen}")
        for o in mon["v"]:
            if o.get("sintetico"):
                provoked.append((who, o["kind"]))
            elif o["kind"] == "T1":
                found.append(f"{who}: T1 estado com {o['recebeu']} vaza(s) depois de já ter visto {o['jaVisto']} na mão {o['mao']} (t={o['t']})")
            else:
                found.append(f"{who}: T2 histórico desenhado com {o['viu']} etiqueta(s) depois de já ter mostrado {o['antes']} na mão {o['mao']} (t={o['t']})")
    return found, dead, provoked


def check_online_1v1(browser, contexts, errors):
    pages = []
    ACTIONS.clear()
    CONTROLE_FEITO.clear()
    failure = None
    try:
        _online_1v1(browser, contexts, errors, pages)
    except Exception as exc:
        failure = exc
    transient, dead, provoked = summarize_monitor(read_monitor(pages))
    # O monitor só vale se estava vivo. Um instrumento morto é falha, não "nenhuma ocorrência".
    # Se a partida nem chegou ao fim, os contadores podem estar zerados por isso; só acusa instrumento morto
    # quando o resto do passo terminou sem falha.
    dead = dead if failure is None else []
    parts = []
    if CONTROLE and failure is None:
        kinds = sorted({k for _, k in provoked})
        if not CONTROLE_FEITO:
            parts.append("[instrumento] controle positivo: a partida acabou sem uma mão que chegasse a duas vazas depois da queda de conexão; nada foi injetado")
        elif "T1" not in kinds:
            parts.append(f"[instrumento] controle positivo: o estado antigo injetado não foi visto pelo monitor (viu {kinds})")
        else:
            print(f"1v1 — controle positivo: o monitor viu {kinds} no estado antigo injetado (T2 depende de o motor desenhar o estado antigo)", flush=True)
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
            assert bar == ["Aceitar, vale 2", "Retruco, vale 3", "Correr, perde 1"], f"1v1: barra do Truco: {bar}"
            # Quem responde recarrega a página no meio do pedido: a faixa e a resposta voltam.
            reload_page(other, "quem responde o Truco")
            other.wait_for_function("window.sioGameState?.phase === 'truco_neg' && window.sioAuthenticated", timeout=TIMEOUT * 2)
            other.evaluate(TAG_HOOK)
            expect(other.locator("#m-online-truco")).to_contain_text("Truco!", timeout=TIMEOUT)
            other.wait_for_function("() => document.querySelectorAll('#og-actions .sb-yes').length === 1")
            bar = other.evaluate(TRUCO_BAR)
            assert bar == ["Aceitar, vale 2", "Retruco, vale 3", "Correr, perde 1"], f"1v1: barra do Truco depois de recarregar: {bar}"
            print("1v1 — quem respondia o Truco recarregou e a faixa e a resposta voltaram", flush=True)
            other.locator("#og-actions").get_by_role("button", name=re.compile(r"^Correr")).click()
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
            settle(other, state, "quem vai receber o estado antigo do controle")
            note("controle positivo: injeta game_state antigo", quem=other.evaluate("sioGameState.myRole"))
            injected = other.evaluate("""async () => {
                const mon = window.__mon;
                const stale = JSON.parse(JSON.stringify(window.sioGameState));
                stale.roundWins = stale.roundWins.slice(0, 1); stale.reconnected = false;
                mon.synthetic = true;
                window.sio.onevent({data: ['game_state', stale]});
                await new Promise(resolve => setTimeout(resolve, 60));
                mon.synthetic = false;
                return mon.v.filter(o => o.sintetico).map(o => o.kind);
            }""")
            print(f"1v1 — controle positivo: estado antigo (1 vaza numa mão com 2) injetado, o monitor anotou {injected}", flush=True)
            control_done = True
            CONTROLE_FEITO.append(injected)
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
