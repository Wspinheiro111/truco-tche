"""Cadastro, login, PIN antigo, partida contra o Gauchão e partida online 1×1 no Chromium.

Use uma aplicação local e um banco descartável. O teste cadastra quatro jogadores.
Instale com 'python -m pip install playwright' e 'playwright install chromium'.
Execute 'python scripts/e2e-acesso-1v1.py' com BASE_URL (padrão localhost:3000).
CHROMIUM_PATH permite usar um Chromium já instalado.
"""
import os
import re
import time
import uuid

from playwright.sync_api import expect, sync_playwright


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


def check_trick_tags(page, label, reloaded_hand=None):
    """Cada resultado de vaza: a última etiqueta é a vaza que acabou, com o número certo,
    e as etiquetas vêm em ordem. Na página que não recarregou, todas as vazas da mão aparecem."""
    records = page.evaluate("window.__tagsAfterResult || []")
    for rec in records:
        nums = [int(t.split("ª")[0]) for t in rec["tags"]]
        assert nums and nums[-1] == rec["n"], f"{label}: vaza {rec['n']} sem a etiqueta certa logo após o resultado: {rec}"
        assert nums == sorted(set(nums)), f"{label}: etiquetas fora de ordem: {rec}"
        if reloaded_hand is None or (rec["room"], rec["hand"]) != reloaded_hand:
            assert nums == list(range(1, rec["n"] + 1)), f"{label}: faltam vazas da mão no histórico: {rec}"
    return records


def new_page(browser, contexts, errors, label):
    context = browser.new_context(viewport={"width": 393, "height": 852}, is_mobile=True, has_touch=True,
                                  extra_http_headers={"X-Forwarded-Proto": "https"})
    contexts.append(context)
    page = context.new_page()
    page.set_default_timeout(TIMEOUT)
    page.on("pageerror", lambda error: errors.add(f"{label}: {error} {(error.stack or '').splitlines()[1:3]}"))
    page.route("https://fonts.**", lambda route: route.abort())
    page.goto(BASE, wait_until="domcontentloaded")
    ready(page)
    return page


def ready(page):
    page.wait_for_function("typeof closeModal === 'function' && typeof localRegister === 'function'")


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

    # Conta antiga criada com PIN de seis dígitos entra pelo mesmo campo.
    pin_email = f"{uuid.uuid4().hex}@test.local"
    response = page.context.request.post(BASE + "/api/trpc/localAuth.register", data={
        "json": {"name": "Teste PIN", "email": pin_email, "pin": "482913"}})
    assert response.ok, f"Cadastro com PIN: HTTP {response.status}"
    legacy = new_page(browser, contexts, errors, "pin")
    login_ui(legacy, pin_email, "482913")
    print("acesso — conta antiga entrou com o PIN no campo de senha", flush=True)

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
    page.evaluate("""() => {
        const C = (r, s) => ({id: s + r, rank: r, suit: s, tv: window.__TRUCO_OFFLINE_GAME.tv(r, s), ev: window.__TRUCO_OFFLINE_GAME.ev(r)});
        startGame(CHARS[0]); stopTimer(); window.aiTurn = function () {};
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


def check_online_1v1(browser, contexts, errors):
    pages = []
    for seat in (1, 2):
        page = new_page(browser, contexts, errors, f"1v1-p{seat}")
        register_ui(page, f"Online {seat}", f"{uuid.uuid4().hex}@test.local", "senha-forte-123")
        page.evaluate("closeModal('m-auth')")
        pages.append(page)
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
    print(f"1v1 — sala {room} criada e aceita, os dois receberam três cartas", flush=True)

    reconnected = refuse_checked = keyboard_checked = False
    renumber_checked = False
    renumber_page = renumber_hand = None
    drop_checked = False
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
            before = reloaded.evaluate(VIEW)
            reloaded.reload(wait_until="domcontentloaded")
            ready(reloaded)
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
            actor.locator("#og-actions .sb-truco").click()
            # A faixa aparece na mesa e a resposta fica na barra de baixo, com o valor de cada uma.
            expect(other.locator("#m-online-truco")).to_contain_text("Truco!", timeout=TIMEOUT)
            other.wait_for_function("() => document.querySelectorAll('#og-actions .sb-yes').length === 1")
            bar = other.evaluate(TRUCO_BAR)
            assert bar == ["Aceitar, vale 2", "Retruco, vale 3", "Correr, perde 1"], f"1v1: barra do Truco: {bar}"
            # Quem responde recarrega a página no meio do pedido: a faixa e a resposta voltam.
            other.reload(wait_until="domcontentloaded")
            ready(other)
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
            renumber_page = other
            renumber_hand = (state["room"], host.evaluate("sioGameState.handMano"))
            other.reload(wait_until="domcontentloaded")
            ready(other)
            other.wait_for_function("window.sioGameState?.myHand && window.sioAuthenticated", timeout=TIMEOUT * 2)
            other.evaluate("window.__reloads = 1")
            other.evaluate(TAG_HOOK)
            print("1v1 — recarregou depois da 1ª vaza para conferir a numeração da 2ª", flush=True)
            continue

        if renumber_checked and not drop_checked and other is not renumber_page and len(state["rounds"]) == 1 and not state["cards"]:
            # A conexão cai e volta sozinha, sem recarregar a página, no meio da mesma mão:
            # o histórico guardado passa pela retomada porque é a mesma mão (mesmo placar,
            # vazas e cartas conferem) e a 1ª vaza continua lá.
            tags_before = other.evaluate("[...document.querySelectorAll('#og-won .g2-trick-tag')].map(t => t.textContent)")
            assert tags_before and tags_before[0].startswith("1ª vaza"), f"1v1: antes da queda, a 1ª vaza deveria estar no histórico: {tags_before}"
            other.evaluate("""() => {
                window.__reconSeen = false;
                window.__dropHand = window.sioGameState.handMano;
                window.sio.on('game_state', d => { if (d.reconnected) window.__reconSeen = true; });
                window.sio.io.engine.close();
            }""")
            other.wait_for_function("window.__reconSeen && window.sioAuthenticated", timeout=TIMEOUT * 2)
            other.wait_for_timeout(300)
            tags_after = other.evaluate("[...document.querySelectorAll('#og-won .g2-trick-tag')].map(t => t.textContent)")
            assert tags_after == tags_before, f"1v1: depois da reconexão na mesma mão o histórico mudou: {tags_before} -> {tags_after}"
            print(f"1v1 — a conexão caiu e voltou no meio da mão; o histórico ficou igual: {tags_after}", flush=True)
            drop_checked = True
            continue

        playable = actor.locator("#og-my-hand .hc:not(.dis)")
        actor.wait_for_function("() => document.querySelector('#og-my-hand .hc:not(.dis)') || window.sioGameState?.phase !== 'playing'")
        if not playable.count():
            continue
        if not keyboard_checked and playable.count() >= 2:
            playable.first.focus()
            actor.keyboard.press("Tab")
            assert playable.nth(1).evaluate("el => el === document.activeElement"), "1v1: Tab não chegou à segunda carta"
            assert other.locator("#og-my-hand .hc[tabindex='0']").count() == 0, "1v1: carta fora da vez com foco"
            keyboard_checked = True
        moves += 1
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
                assert recs[0]["tags"] == [t for t in recs[0]["tags"] if t.startswith("2ª vaza")] and len(recs[0]["tags"]) == 1, \
                    f"1v1: depois de recarregar, a 2ª vaza deveria aparecer sozinha como 2ª: {recs[0]}"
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
        for name, step in (("acesso e Gauchão", lambda c, e: check_gauchao(check_access(browser, c, e))),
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
