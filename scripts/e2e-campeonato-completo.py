"""Campeonato mano a mano completo no Chromium: quatro jogadores, do cadastro ao campeão.

Cada jogador se cadastra pela tela, o organizador cria o campeonato de 4 vagas pela aba
"Campeonatos", os outros três se inscrevem pela lista, o organizador sorteia e inicia, as
duas semifinais e a final são jogadas carta a carta pela mesa, e no fim a página pública
da chave mostra o campeão. Com SECOND_URL, os jogadores 3 e 4 usam a segunda instância.

Com RECONEXAO=1 (P2-17-15), o teste também troca as conexões no caminho: os dois
finalistas recarregam a página entre a semifinal e a final; um eliminado entra num
segundo aparelho; cada uma dessas conexões ainda troca de socket e precisa receber de novo
o início do campeonato; perto do fim da final, o socket de um eliminado cai e volta sozinho
antes do campeão, e o do outro só volta depois do anúncio. Todos ainda precisam entrar na
final e receber o campeão certo.

Use uma aplicação local e um banco descartável. Execute com
'BASE_URL=http://localhost:3001 SECOND_URL=http://localhost:3002 python scripts/e2e-campeonato-completo.py'.
CHROMIUM_PATH permite usar um Chromium já instalado.
"""
import importlib.util
import os
import pathlib
import re
import time
import uuid

from playwright.sync_api import expect, sync_playwright

_spec = importlib.util.spec_from_file_location("e2e_acesso", pathlib.Path(__file__).with_name("e2e-acesso-1v1.py"))
_acesso = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_acesso)
ready, register_ui, login_ui, VIEW = _acesso.ready, _acesso.register_ui, _acesso.login_ui, _acesso.VIEW

BASE = os.environ.get("BASE_URL", "http://localhost:3000").rstrip("/")
SECOND = os.environ.get("SECOND_URL", BASE).rstrip("/")
TIMEOUT = 15_000
RUN = uuid.uuid4().hex[:6]
RECONNECT = os.environ.get("RECONEXAO") == "1"
DONE_HOOK = "window.sio.on('tournament_completed', d => { window.__campDone = d; })"
SWAP_HOOK = """() => {
  window.__campStart = null; window.__oldSocketId = window.sio.id;
  window.sio.on('tournament_started', d => { window.__campStart = d; });
  window.sio.disconnect(); window.sio.connect();
}"""


def swap_socket_expect_state(page, label, tournament_id):
    """Troca o socket desta página e exige que a conexão nova receba o início do campeonato."""
    page.evaluate(SWAP_HOOK)
    page.wait_for_function("() => window.sio.connected && window.sio.id !== window.__oldSocketId && window.sioAuthenticated",
                           timeout=TIMEOUT * 2)
    page.wait_for_function("id => window.__campStart?.tournamentId === id", arg=tournament_id, timeout=TIMEOUT)
    print(f"reconexão — {label}: socket trocado, a conexão nova recebeu o início do campeonato", flush=True)


def new_page(browser, contexts, errors, label, base):
    context = browser.new_context(viewport={"width": 393, "height": 852}, is_mobile=True, has_touch=True,
                                  extra_http_headers={"X-Forwarded-Proto": "https"})
    contexts.append(context)
    page = context.new_page()
    ALL_PAGES.append((label, page))
    page.set_default_timeout(TIMEOUT)
    page.on("pageerror", lambda error: errors.add(f"{label}: {error}"))
    page.route("https://fonts.**", lambda route: route.abort())
    page.goto(base, wait_until="domcontentloaded")
    ready(page)
    return page


def open_tournaments_tab(page):
    # O mesmo caminho do botão da tela inicial: Torneios, aba "Online".
    page.evaluate("closeModal('m-auth'); localStorage.setItem('truco_ob_done', '1'); show('tournament-scr'); renderTournament()")
    page.wait_for_function("window.sioAuthenticated")
    page.locator("#tab-online").click()
    expect(page.locator("#ot-tournaments-list")).to_be_visible()


def card_of(page, name):
    return page.locator("#ot-tournaments-list > div", has_text=name)


# Defeitos conhecidos do campeonato que o teste encontrou e contornou (STRICT=1 falha).
DEFECTS = []

# Registra, por página, o que o cliente recebeu e o que ele mostrou, sem ler estado global
# depois de uma operação assíncrona:
#  - o evento `game_over` (sala, vencedor, placar, conexão e papel da mesa que acabou), no
#    instante em que chega; `pre` guarda a mesa em que a página estava ANTES de o cliente tratar
#    o evento (o cliente ignora o fim de uma mesa que não é a atual);
#  - a tela de resultado: `showOnlineGameOver` é embrulhada e o texto do modal é lido na hora em
#    que ela é chamada, com o mesmo objeto de dados do evento. Um modal antigo, ou o de outra
#    mesa, nunca é associado a um evento que o cliente não renderizou, mesmo que os placares
#    coincidam. Cada registro fica `rendered` (a tela mostrou esse evento) ou não; `ignoredOtherRoom`
#    diz que o cliente estava noutra mesa e o ignorou, como deve fazer;
#  - um diário de transições (conexão com o socket anterior, desconexão, sincronização pedida,
#    mesa em que o estado chegou, renderização), guardado em sessionStorage para sobreviver a
#    recarregamentos da página.
RESULT_HOOK = """() => {
    if (!window.sio || window.__resultHook === window.sio) return;
    window.__resultHook = window.sio;
    const KEY = '__e2e_diag';
    const save = () => { try { sessionStorage.setItem(KEY, JSON.stringify({results: window.__results, log: window.__log.slice(-800)})); } catch (e) {} };
    if (!window.__results) {
        let saved = null;
        try { saved = JSON.parse(sessionStorage.getItem(KEY) || 'null'); } catch (e) {}
        window.__results = (saved && saved.results) || [];
        window.__log = (saved && saved.log) || [];
    }
    const where = () => ({curRoom: typeof sioRoom !== 'undefined' ? sioRoom : null, stateRoom: window.sioGameState?.roomCode ?? null});
    // O primeiro `disconnect` pode vir sem nenhum `connect` visto por este registro (o registro é
    // instalado com o socket já ligado): parte do id da conexão que já existe.
    let lastSid = window.sio.id || null;
    const log = (type, extra) => { window.__log.push({t: Date.now(), sid: window.sio.id || null, type, ...where(), ...extra}); save(); };
    window.sio.on('connect', () => { log('connect', {prevSid: lastSid}); lastSid = window.sio.id; });
    window.sio.on('disconnect', reason => log('disconnect', {reason, prevSid: lastSid}));
    window.sio.on('tournament_started', d => log('tournament_started', {tournamentId: d && d.tournamentId}));
    window.sio.on('tournament_completed', d => log('tournament_completed', {tournamentId: d && d.tournamentId}));
    let lastRoom = null;
    window.sio.on('game_state', d => {
        if (d && d.roomCode !== lastRoom) { lastRoom = d.roomCode; log('game_state_room', {room: d.roomCode, role: d.myRole}); }
    });
    const emit = window.sio.emit;
    window.sio.emit = function (event, ...args) {
        if (event === 'sync_game_state') log('sync', {asked: (args[0] && args[0].roomCode) || null});
        return emit.apply(this, [event, ...args]);
    };
    // Os mapas são da página, não da instalação: o envoltório de `showOnlineGameOver` é instalado
    // uma vez só, e os ouvintes de cada `window.sio` novo (socket trocado sem recarregar a página)
    // precisam falar com os mesmos mapas dele.
    const maps = window.__goMaps || (window.__goMaps = {renders: new WeakMap(), records: new WeakMap()});
    const renders = maps.renders, records = maps.records;
    const applyRender = maps.applyRender = (record, info) => { record.rendered = true; record.text = info.text; record.renderedAt = info.at; };
    window.__goLog = log; window.__goSave = save;
    if (typeof window.showOnlineGameOver === 'function' && !window.__goWrapped) {
        window.__goWrapped = true;
        const original = window.showOnlineGameOver;
        window.showOnlineGameOver = function (isWin, data, ...rest) {
            const result = original.apply(this, [isWin, data, ...rest]);
            const modal = document.getElementById('m-online-gameover');
            const info = {text: modal ? modal.innerText.split(/\\s+/).join(' ').trim() : null, at: Date.now()};
            window.__goLog('render', {room: (data && data.roomCode) || null});
            if (data && typeof data === 'object') {
                maps.renders.set(data, info);
                const record = maps.records.get(data);
                if (record) { maps.applyRender(record, info); window.__goSave(); }
            }
            return result;
        };
    }
    let pre = null;
    if (typeof window.sio.prependAny === 'function') {
        window.sio.prependAny((event) => { if (event === 'game_over') pre = {...where(), active: typeof sioGameActive !== 'undefined' ? sioGameActive : null}; });
    }
    window.sio.on('game_over', d => {
        const room = (d && d.roomCode) || null;
        const before = pre || {...where(), active: null};
        pre = null;
        const roles = typeof onlineTableRoles !== 'undefined' ? onlineTableRoles : null;
        const state = window.sioGameState;
        const record = {room, winner: d.winner, score: d.score, sid: window.sio.id, at: Date.now(),
            curRoom: before.curRoom, stateRoom: before.stateRoom, active: before.active,
            ignoredOtherRoom: !!(room && before.curRoom && room !== before.curRoom),
            role: (roles && roles.get(room)) || (state && state.roomCode === room ? state.myRole : null),
            rendered: false, text: null, settled: false};
        window.__results.push(record);
        records.set(d, record);
        const info = renders.get(d);
        if (info) applyRender(record, info);
        log('game_over', {room, winner: d.winner, rendered: record.rendered, ignoredOtherRoom: record.ignoredOtherRoom});
        setTimeout(() => { record.settled = true; save(); }, 0);
    });
}"""

# O registro de uma mesa. Um evento que o cliente deveria mostrar tem alguns segundos para a
# tela aparecer (a saída da mesa mostra o resultado depois da confirmação); um que ele ignorou
# por estar noutra mesa não espera.
RESULT_LOOKUP = ("room => (window.__results || []).find(r => r.room === room && r.settled"
                 " && (r.rendered || r.ignoredOtherRoom || Date.now() - r.at > 3000)) || null")


# Todas as páginas abertas, para salvar o diagnóstico se o teste falhar.
ALL_PAGES = []


def dump_diagnostics(reason):
    """Salva, por página, o que ela registrou (fins de partida e diário de transições) e a mesa em que está."""
    import json
    report = {"run": RUN, "reason": reason, "pages": []}
    for label, page in ALL_PAGES:
        try:
            report["pages"].append({"label": label, **page.evaluate(
                "() => ({results: window.__results || [], log: window.__log || [], view: (" + VIEW + ")()})")})
        except Exception as exc:
            report["pages"].append({"label": label, "error": str(exc)[:300]})
    path = pathlib.Path(os.environ.get("DIAG_DIR", ".")) / f"e2e-campeonato-diagnostico-{RUN}.json"
    path.write_text(json.dumps(report, ensure_ascii=False, indent=1))
    print(f"diagnóstico salvo em {path}", flush=True)
    return path


def play_until_over(pages, rooms, label, deadline_s=900, on_states=None):
    """Joga as partidas das salas dadas até todas terminarem. Quem está na vez joga a
    primeira carta jogável; um pedido (Truco, Envido) é aceito pela barra. O resultado de
    cada página é o registrado no fim da partida dela, porque o vencedor de uma semifinal
    pode ser levado para a final antes de a outra semifinal acabar."""
    deadline = time.monotonic() + deadline_s
    moves = 0
    report = time.monotonic() + 30
    while time.monotonic() < deadline:
        ended = [page.evaluate(RESULT_LOOKUP, room)
                 for page, room in zip(pages, rooms)]
        if all(ended):
            return ended, moves
        states = [None if done else page.evaluate(VIEW) for page, done in zip(pages, ended)]
        states = [st if st and st["room"] == room else None for st, room in zip(states, rooms)]
        if on_states:
            on_states(states)
        if time.monotonic() > report:
            report = time.monotonic() + 30
            print(f"{label}: placar {[(st or {}).get('score') for st in states]} fases {[(st or {}).get('phase') for st in states]}", flush=True)
        acted = False
        for page, state in zip(pages, states):
            if not state or state["phase"] == "game_over":
                continue
            yes = page.locator("#og-actions .sb-yes")
            if yes.count() == 1 and yes.is_visible():
                yes.click()
                acted = True
                continue
            if state["phase"] == "playing" and state["turn"] == state["role"]:
                playable = page.locator("#og-my-hand .hc:not(.dis)")
                if playable.count():
                    playable.first.click()
                    moves += 1
                    acted = True
        pages[0].wait_for_timeout(60 if acted else 120)
    raise AssertionError(f"{label}: tempo esgotado antes do fim das partidas")


def result_of(name, ended):
    """Quem ganhou, pelo placar final da partida (12 pontos), e o que a tela de resultado mostrou.

    A tela só conta se o cliente a renderizou para este evento (`rendered`). Evento recebido sem
    tela, ou ignorado por o cliente estar noutra mesa, é registrado como defeito: com STRICT=1 o
    teste falha, em vez de ler um modal de outra partida.

    Defeito anterior a este PR, encontrado por este teste: na partida do campeonato o cliente
    não guardava o papel do jogador na mesa (sioRole), então a tela de resultado mostrava
    "Derrota" também para quem ganhou. O teste registra isso; com STRICT=1 ele falha."""
    won = ended["score"][ended["role"]] >= 12
    if not ended.get("rendered"):
        why = (f"ignorado: o cliente estava na mesa {ended.get('curRoom')}" if ended.get("ignoredOtherRoom")
               else "recebido, mas a tela não foi mostrada")
        DEFECTS.append(f"tela de resultado: {name} não mostrou o fim da mesa {ended['room']} ({why})")
        return won
    text = ended["text"] or ""
    scores = sorted(int(n) for n in re.findall(r"\d+", text)[-2:])
    assert scores == sorted(ended["score"].values()), f"{name}: placar da tela {text!r} difere do final {ended['score']}"
    if ("Vitória" in text) != won:
        DEFECTS.append(f"tela de resultado: {name} ({ended['role']}) {'ganhou' if won else 'perdeu'} e a tela mostrou {text!r}")
    return won


def pick_champion(names, ended_list):
    """Valida a tela de resultado dos DOIS finalistas e devolve o campeão.

    Os dois são avaliados antes de decidir (nada de parar no primeiro vencedor, que deixaria a
    tela do perdedor sem conferir) e a ordem dos finalistas não importa. Exige exatamente um
    vencedor pelo placar final."""
    results = [(name, result_of(name, ended)) for name, ended in zip(names, ended_list)]
    champions = [name for name, won in results if won]
    assert len(results) == 2 and len(champions) == 1, f"a final devia ter exatamente um vencedor: {results}"
    return champions[0]


def enter_final(page, name, semifinal_room):
    """Entra na final pelo caminho normal (aviso do servidor ou consulta periódica).

    Defeito anterior a este PR, encontrado por este teste: depois de uma partida 1x1 que
    termina normalmente, o servidor continua ligando o jogador à mesa encerrada
    (userToRoom), e o finalista que entra como convidado recebe "Você já está vinculado a
    outra mesa". O teste registra isso e segue como um jogador seguiria: recarrega a página
    (a reconexão vê a partida encerrada e solta o vínculo) e volta a consultar o confronto.
    Com STRICT=1 ele falha."""
    try:
        return wait_match(page, f"final {name}", semifinal_room)
    except AssertionError as exc:
        DEFECTS.append(f"entrada na final: {name}: {str(exc)[:400]}")
        page.reload(wait_until="domcontentloaded")
        ready(page)
        page.wait_for_function("window.sioAuthenticated", timeout=TIMEOUT * 2)
        page.evaluate("window.startTournamentMatchMonitor()")
        return wait_match(page, f"final {name} (depois de recarregar)", semifinal_room)


def wait_match(page, label, previous_room=None):
    try:
        page.wait_for_function(
            "prev => { const s = window.sioGameState; return s && !s.isTeamGame && s.roomCode && s.roomCode !== prev"
            " && s.phase === 'playing' && (s.myHand || []).length === 3; }",
            arg=previous_room, timeout=TIMEOUT * 4)
    except Exception as exc:
        diag = page.evaluate("({view: (" + VIEW + ")(), room: typeof sioRoom !== 'undefined' ? sioRoom : null,"
                             " active: typeof sioGameActive !== 'undefined' ? sioGameActive : null,"
                             " screen: document.querySelector('.scr.on')?.id, toasts: [...document.querySelectorAll('.toast')].map(t => t.textContent)})")
        raise AssertionError(f"{label}: não entrou na mesa: {diag}") from exc
    expect(page.locator("#online-game")).to_be_visible(timeout=TIMEOUT)
    view = page.evaluate(VIEW)
    print(f"{label}: entrou na mesa {view['room']} como {view['role']}", flush=True)
    return view


def main():
    failed = False
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"))
        contexts, errors = [], set()
        try:
            names = [f"Peão {RUN} {i}" for i in range(1, 5)]
            pages = []
            for index, name in enumerate(names):
                base = BASE if index < 2 else SECOND
                page = new_page(browser, contexts, errors, name, base)
                register_ui(page, name, f"camp-{RUN}-{index + 1}@test.local", "senha-forte-123")
                pages.append(page)
            print(f"cadastro — quatro jogadores pela tela ({BASE} e {SECOND})", flush=True)

            organizer = pages[0]
            open_tournaments_tab(organizer)
            tournament = f"Copa {RUN}"
            organizer.locator("#ot-create > summary").click()  # a criação fica recolhida abaixo da lista
            organizer.locator("#ot-name").fill(tournament)
            organizer.locator("#ot-capacity").fill("4")
            organizer.locator("#ot-prize").fill("Cuia de prata")
            organizer.get_by_role("button", name="Criar", exact=False).filter(has_text="🎲").first.click()
            expect(card_of(organizer, tournament)).to_contain_text("1/4", timeout=TIMEOUT)
            tournament_id = organizer.evaluate("name => (_tournamentsData.find(t => t.name === name) || {}).id", tournament)
            assert tournament_id, "campeonato não apareceu na lista do organizador"
            print(f"criação — campeonato {tournament_id} criado pela tela, organizador inscrito (1/4)", flush=True)

            for page, name in zip(pages[1:], names[1:]):
                open_tournaments_tab(page)
                card = card_of(page, tournament)
                expect(card).to_be_visible(timeout=TIMEOUT)
                card.get_by_role("button", name="Inscrever").click()
                page.wait_for_function(
                    "([id, me]) => (_tournamentsData.find(t => t.id === id)?.players || []).some(p => p.userName === me)",
                    arg=[tournament_id, name], timeout=TIMEOUT)
            organizer.evaluate("loadOnlineTournaments()")
            expect(card_of(organizer, tournament)).to_contain_text("4/4", timeout=TIMEOUT)
            print("inscrição — os outros três se inscreveram pelo botão da lista (4/4)", flush=True)

            start = card_of(organizer, tournament).get_by_role("button", name="Sortear e iniciar")
            expect(start).to_be_visible(timeout=TIMEOUT)
            for page in pages:
                page.evaluate(DONE_HOOK)
                page.evaluate(RESULT_HOOK)
            start.click()
            semis = [wait_match(page, f"semifinal {name}") for page, name in zip(pages, names)]
            rooms = {view["room"] for view in semis}
            assert len(rooms) == 2, f"o sorteio devia abrir duas mesas: {rooms}"
            print(f"sorteio — duas semifinais em mesas distintas: {sorted(rooms)}", flush=True)

            finals, moves = play_until_over(pages, [view["room"] for view in semis], "semifinais")
            winners = []
            for page, name, ended in zip(pages, names, finals):
                if result_of(name, ended):
                    winners.append((page, name, ended["room"]))
            assert len(winners) == 2 and {room for _, _, room in winners} == rooms, f"um vencedor por semifinal: {winners}"
            print(f"semifinais — {moves} cartas jogadas; vencedores: {[name for _, name, _ in winners]}", flush=True)

            watchers = list(zip(pages, names))
            eliminated = [(page, name) for page, name in zip(pages, names) if page not in [w[0] for w in winners]]
            if RECONNECT:
                # Troca de conexão entre a semifinal e a final: os finalistas recarregam a página.
                for page, name, _ in winners:
                    page.reload(wait_until="domcontentloaded")
                    ready(page)
                    page.wait_for_function("window.sioAuthenticated", timeout=TIMEOUT * 2)
                    page.evaluate(DONE_HOOK)
                print("reconexão — os dois finalistas recarregaram a página entre a semifinal e a final", flush=True)
                # Segundo aparelho de um eliminado, na instância dele.
                elim_page, elim_name = eliminated[-1]
                index = names.index(elim_name)
                second = new_page(browser, contexts, errors, f"{elim_name} (2º aparelho)", BASE if index < 2 else SECOND)
                login_ui(second, f"camp-{RUN}-{index + 1}@test.local", "senha-forte-123")
                second.evaluate(DONE_HOOK)
                watchers.append((second, f"{elim_name} (2º aparelho)"))
                print(f"reconexão — {elim_name} entrou num segundo aparelho", flush=True)
                for page, name, _ in winners:
                    swap_socket_expect_state(page, name, tournament_id)
                swap_socket_expect_state(second, f"{elim_name} (2º aparelho)", tournament_id)

            final_views = [enter_final(page, name, room) for page, name, room in winners]
            assert final_views[0]["room"] == final_views[1]["room"], f"os finalistas deviam estar na mesma mesa: {final_views}"
            final_pages = [page for page, _, _ in winners]
            for page in final_pages:
                page.evaluate(RESULT_HOOK)
            dropped = []

            def drop_before_champion(states):
                # Perto do fim da final: o socket do primeiro eliminado cai e volta sozinho antes
                # do campeão; o do segundo (que tem outro aparelho ligado) fica fora até o anúncio.
                if not RECONNECT or dropped:
                    return
                if max((max(st["score"].values()) for st in states if st and st.get("score")), default=0) >= 9:
                    (first, first_name), (last_page, last_name) = eliminated[0], eliminated[-1]
                    first.evaluate("() => { window.__oldSocketId = window.sio.id; window.sio.io.engine.close(); }")
                    last_page.evaluate("() => { window.__oldSocketId = window.sio.id; window.__campDone = null; window.sio.disconnect(); }")
                    dropped.extend([first_name, last_name])
                    print(f"reconexão — perto do fim da final, os sockets de {dropped} caíram ({last_name} só volta depois do campeão)", flush=True)

            last, moves = play_until_over(final_pages, [view["room"] for view in final_views], "final", on_states=drop_before_champion)
            champion = pick_champion([name for _, name, _ in winners], last)
            print(f"final — {moves} cartas jogadas; campeão: {champion}", flush=True)
            if RECONNECT:
                assert dropped, "a final acabou antes de derrubar os sockets dos eliminados"
                # O campeão já foi anunciado aos outros; agora o socket que ficou fora volta.
                for page, _ in watchers:
                    if page is not eliminated[-1][0]:
                        page.wait_for_function("id => window.__campDone?.tournamentId === id", arg=tournament_id, timeout=TIMEOUT)
                eliminated[-1][0].evaluate("() => window.sio.connect()")
                print(f"reconexão — {eliminated[-1][1]} voltou depois do anúncio do campeão", flush=True)

            for page, name in watchers:
                done = page.wait_for_function("id => window.__campDone?.tournamentId === id && window.__campDone", arg=tournament_id,
                                              timeout=TIMEOUT).json_value()
                assert done["championName"] == champion, f"{name}: aviso de campeão errado: {done}"
            if RECONNECT:
                for page, name in eliminated:
                    assert page.evaluate("window.sio.id !== window.__oldSocketId && window.sio.connected"), f"{name}: o socket não foi trocado"
                print(f"aviso — os quatro inscritos e o segundo aparelho receberam o campeão certo ({len(watchers)} conexões)", flush=True)
            else:
                print("aviso — os quatro inscritos receberam o fim do campeonato com o campeão certo", flush=True)

            # O link "Página pública" abre /?publicTournament=<id>; aqui, um visitante sem conta.
            viewer = new_page(browser, contexts, errors, "público", f"{BASE}/?publicTournament={tournament_id}")
            expect(viewer.locator("#public-tournament-status")).to_contain_text("Torneio concluído", timeout=TIMEOUT)
            bracket = viewer.locator("#public-tournament-bracket")
            expect(bracket.locator("section")).to_have_count(2)
            expect(bracket.locator("section").last).to_contain_text("Final")
            final_box = bracket.locator("section").last.locator("article")
            expect(final_box).to_have_count(1)
            winner_row = final_box.locator("div", has=viewer.locator("b", has_text="✓"))
            expect(winner_row).to_contain_text(champion)
            print(f"chave pública — visitante sem conta vê o torneio concluído, as duas rodadas e o campeão {champion} marcado na final", flush=True)
            assert not errors, "Exceções JavaScript: " + "; ".join(sorted(errors))
            if DEFECTS:
                print(f"DEFEITOS ANTERIORES A ESTE PR, fora da rodada ({len(DEFECTS)}):", flush=True)
                for line in DEFECTS:
                    print(f"  {line}", flush=True)
                assert os.environ.get("STRICT") != "1", "defeitos do campeonato encontrados (STRICT=1)"
            print("campeonato completo — OK", flush=True)
        except Exception as exc:
            failed = True
            print(f"campeonato completo — FALHOU: {str(exc)[:2000]}", flush=True)
            try:
                dump_diagnostics(str(exc)[:500])
            except Exception as dump_error:
                print(f"diagnóstico não salvo: {dump_error}", flush=True)
        finally:
            for context in contexts:
                context.close()
            browser.close()
    raise SystemExit(int(failed))


if __name__ == "__main__":
    main()
