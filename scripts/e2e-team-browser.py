"""Partidas de 24 pontos com uma sessão Chromium por participante.

Use uma aplicação local e um banco descartável. O teste cadastra dez jogadores.
Instale com 'python -m pip install playwright' e 'playwright install chromium'.
Execute 'python scripts/e2e-team-browser.py' com BASE_URL (padrão localhost:3000).
CHROMIUM_PATH permite usar um Chromium já instalado.
"""
import json
import traceback
import os
import re
import time
import uuid

from playwright.sync_api import TimeoutError as PlaywrightTimeout, expect, sync_playwright


BASE = os.environ.get("BASE_URL", "http://localhost:3000").rstrip("/")
TIMEOUT = 15_000
VIEW = """() => {
    const s = window.sioGameState;
    if (!s?.isTeamGame) return null;
    return {room: s.roomCode, role: s.myRole, team: s.team, turn: s.turn,
            score: s.score, phase: s.phase, truco: s.trucoLevel, hand: s.myHand.map(c => c.id),
            cards: s.table.map(c => c.card.id), rounds: s.roundWins,
            lastWinner: s.lastTrick?.winningPlayer ?? null};
}"""


# Guarda, logo depois de cada resultado de vaza, as etiquetas do histórico das vazas
# ("1ª vaza: nossa"). Sem esperar a próxima sincronização: nas duplas e trios o servidor
# manda o estado antes do resultado, e o histórico tem de estar certo assim que ele chega.
TAG_HOOK = """() => {
    if (!window.sio || window.__tagHook === window.sio) return;
    window.__tagHook = window.sio;
    window.__tagsAfterResult = window.__tagsAfterResult || [];
    window.sio.on('round_result', d => setTimeout(() => {
        window.__tagsAfterResult.push({n: (d.roundWins || []).length, room: window.sioGameState?.roomCode,
            hand: window.sioGameState?.handMano,
            tags: [...document.querySelectorAll('#og-won-team .g2-trick-tag')].map(t => t.textContent)});
    }, 0));
}"""
TRUCO_BAR = """() => [...document.querySelectorAll('#og-actions button')].map(b => b.getAttribute('aria-label'))"""


def check_trick_tags(page, label, reloaded_hand=None):
    """Cada resultado: a última etiqueta é a vaza que acabou, com o número certo, em ordem.
    Fora da mão em que a página recarregou, todas as vazas da mão aparecem."""
    records = page.evaluate("window.__tagsAfterResult || []")
    for rec in records:
        nums = [int(t.split("ª")[0]) for t in rec["tags"]]
        assert nums and nums[-1] == rec["n"], f"{label}: vaza {rec['n']} sem a etiqueta certa logo após o resultado: {rec}"
        assert nums == sorted(set(nums)), f"{label}: etiquetas fora de ordem: {rec}"
        if reloaded_hand is None or (rec["room"], rec["hand"]) != reloaded_hand:
            assert nums == list(range(1, rec["n"] + 1)), f"{label}: faltam vazas da mão no histórico: {rec}"
    return records


def open_player(browser, mode, seat, contexts, errors):
    context = browser.new_context(
        viewport={"width": 393, "height": 852}, is_mobile=True, has_touch=True,
        permissions=["clipboard-read", "clipboard-write"],
        extra_http_headers={"X-Forwarded-Proto": "https"},
    )
    contexts.append(context)
    response = context.request.post(BASE + "/api/trpc/localAuth.register", data={
        "json": {"name": f"Teste {mode} {seat}", "email": f"{uuid.uuid4().hex}@test.local",
                 "password": "senha-123456", "city": "Pelotas", "state": "RS"}
    })
    assert response.ok, f"Cadastro do assento {seat}: HTTP {response.status}"
    page = context.new_page()
    page.set_default_timeout(TIMEOUT)
    page.on("pageerror", lambda error: errors.add(f"p{seat}: {error}"))
    page.route("https://fonts.**", lambda route: route.abort())
    page.goto(BASE, wait_until="domcontentloaded")
    page.wait_for_function("window.localUser?.id && window.sioAuthenticated")
    page.get_by_role("button", name="Abrir Mesa Presencial").click()
    return page


def run_table(browser, count, contexts, errors):
    mode = "2v2" if count == 4 else "3v3"
    print(f"{mode} — cadastrando {count} jogadores", flush=True)
    pages = [open_player(browser, mode, seat, contexts, errors) for seat in range(1, count + 1)]
    host = pages[0]
    host.locator("#in-person-mode").select_option(mode)
    host.get_by_role("button", name="Criar Mesa Presencial").click()
    host.bring_to_front()
    host.get_by_role("button", name="Copiar convite").click()
    invite = host.evaluate("navigator.clipboard.readText()")
    room = json.loads(invite)["roomCode"]
    for seat, page in enumerate(pages[1:], 2):
        page.locator("#in-person-invite-input").fill(invite)
        page.locator('[onclick="joinInPersonFromInput()"]').click()
        if seat < count:
            expect(host.locator("#in-person-participants")).to_contain_text(f"{seat}/{count}")

    for seat, page in enumerate(pages, 1):
        expect(page.locator("#og-my-hand .hc:visible")).to_have_count(3, timeout=TIMEOUT)
        page.wait_for_function("Array.from(document.querySelectorAll('#og-team-seats .og-seat-card img')).some(img => img.naturalWidth > 0)")
        state = page.evaluate(VIEW)
        assert state and state["room"] == room and state["role"] == f"p{seat}"
        assert state["team"] == ("A" if seat % 2 else "B")
        expect(page.locator("#home-active-rooms")).to_be_hidden()
        expect(page.locator("#og-team-seats .og-seat:visible")).to_have_count(count)
        expect(page.locator(f"[data-seat='p{seat}'] .og-seat-label")).to_contain_text("Tu")
        expect(page.locator("#og-team-seats .og-seat[aria-current=true]")).to_have_attribute("data-seat", "p1")
        # A arte da carta mostra o valor; o nome acessível fica em cada carta da mão.
        expect(page.locator("#og-my-hand .hc[aria-label]")).to_have_count(3)
        page.wait_for_function("Array.from(document.querySelectorAll('#og-my-hand .hc img')).filter(img => img.naturalWidth > 0).length === 3")
        expect(page.locator("#og-my-hand .card-caption:visible")).to_have_count(0)
        # Quem é mão chega ao leitor de tela pelo nome do assento.
        mano = page.evaluate("sioGameState.handMano")
        expect(page.locator(f"#og-team-seats [data-seat='{mano}'] .og-seat-name .og-sr-only")).to_contain_text("é a mão")
        page.evaluate(TAG_HOOK)
        for locator in ("#og-team-board", "#og-my-hand"):
            assert page.locator(locator).evaluate("el => el.getBoundingClientRect().right <= innerWidth + 1 && el.getBoundingClientRect().left >= 0")

    print(f"{mode} — todos entraram por convite e receberam três cartas", flush=True)

    # Recuperação com uma carta já jogada e sem outro participante atuando.
    host.locator("#og-my-hand .hc:not(.dis)").first.click()
    last = pages[-1]
    last.wait_for_function("window.sioGameState?.table?.length === 1")
    before = last.evaluate(VIEW)
    print(f"{mode} — primeira carta recebida por p{count}, recarregando a página", flush=True)
    last.reload(wait_until="domcontentloaded")
    try:
        last.wait_for_function("window.sioGameState?.isTeamGame")
    except PlaywrightTimeout as error:
        raise AssertionError(f"p{count} não recuperou o estado de equipe em {TIMEOUT // 1000}s") from error
    assert last.evaluate(VIEW) == before, f"{mode}: estado diferente após recarregar p{count}"
    expect(last.locator("#online-game")).to_be_visible()
    expect(last.locator("#og-team-seats [data-seat=p1] .og-seat-card.tc img")).to_be_visible(timeout=TIMEOUT)
    last.evaluate(TAG_HOOK)
    expect(last.locator("#og-team-seats .og-seat[aria-current=true]")).to_have_attribute("data-seat", "p2")
    print(f"{mode} — assento p{count} recuperou mão, turno, placar e carta na mesa", flush=True)

    first_trick_checked = False
    refuse_checked = False
    keyboard_checked = False
    renumber_checked = False
    renumber_page = renumber_hand = None
    drop_checked = False
    moves = 0
    deadline = time.monotonic() + 600
    while time.monotonic() < deadline:
        state = host.evaluate(VIEW)
        if state and state["phase"] == "game_over":
            expect(host.locator("#m-online-gameover")).to_be_visible(timeout=TIMEOUT)
            break
        if not state or state["phase"] != "playing":
            host.wait_for_timeout(50)
            continue
        for page in pages:
            page.evaluate(TAG_HOOK)
        actor = pages[int(state["turn"][1:]) - 1]
        if refuse_checked and renumber_page is None and len(state["rounds"]) == 1 and not state["cards"]:
            # Recarrega um assento depois da 1ª vaza: a vaza seguinte tem de aparecer como 2ª.
            renumber_page = next(p for p in pages[1:] if p is not actor)
            renumber_hand = (state["room"], host.evaluate("sioGameState.handMano"))
            renumber_page.reload(wait_until="domcontentloaded")
            renumber_page.wait_for_function("window.sioGameState?.isTeamGame && window.sioAuthenticated", timeout=TIMEOUT * 2)
            renumber_page.evaluate(TAG_HOOK)
            print(f"{mode} — recarregou um assento depois da 1ª vaza para conferir a numeração da 2ª", flush=True)
            continue
        if renumber_checked and not drop_checked and len(state["rounds"]) == 1 and not state["cards"]:
            # A conexão de um assento cai e volta sozinha, sem recarregar, no meio da mesma
            # mão: o histórico passa pela retomada e a 1ª vaza continua lá.
            dropped = next(p for p in pages[1:] if p is not actor and p is not renumber_page)
            tag_js = "[...document.querySelectorAll('#og-won-team .g2-trick-tag')].map(t => t.textContent)"
            tags_before = dropped.evaluate(tag_js)
            assert tags_before and tags_before[0].startswith("1ª vaza"), f"{mode}: antes da queda, a 1ª vaza deveria estar no histórico: {tags_before}"
            dropped.evaluate("""() => {
                window.__reconSeen = false;
                window.sio.on('game_state', d => { if (d.reconnected) window.__reconSeen = true; });
                window.sio.io.engine.close();
            }""")
            dropped.wait_for_function("window.__reconSeen && window.sioAuthenticated", timeout=TIMEOUT * 2)
            dropped.wait_for_timeout(300)
            tags_after = dropped.evaluate(tag_js)
            assert tags_after == tags_before, f"{mode}: depois da reconexão na mesma mão o histórico mudou: {tags_before} -> {tags_after}"
            print(f"{mode} — a conexão de um assento caiu e voltou no meio da mão; o histórico ficou igual: {tags_after}", flush=True)
            drop_checked = True
            continue
        # Uma vez por mesa: com a segunda vaza já começada, pede Truco e o adversário corre.
        # O destaque deve ficar na carta vencedora da última vaza concluída.
        if (not refuse_checked and state["truco"] == 1 and state["rounds"] and state["rounds"][-1] != "draw"
                and state["cards"] and state["lastWinner"]):
            before = state["score"]
            actor.locator("#og-actions .sb-truco").click()
            host.wait_for_function("sioGameState.phase === 'truco_neg'")
            responder = pages[int(host.evaluate(VIEW)["turn"][1:]) - 1]
            expect(responder.locator("#m-online-truco")).to_contain_text("Truco!", timeout=TIMEOUT)
            responder.wait_for_function("() => document.querySelectorAll('#og-actions .sb-yes').length === 1")
            bar = responder.evaluate(TRUCO_BAR)
            assert bar == ["Quero, vale 2", "Retruco, vale 3", "Não quero, perde 1"], f"{mode}: barra do Truco: {bar}"
            responder.locator("#og-actions").get_by_role("button", name=re.compile(r"^Não quero")).click()
            seen = host.wait_for_function("""() => {
                const s = window.sioGameState;
                if (!s || !['between_hands', 'game_over'].includes(s.phase)) return null;
                const win = document.querySelector('#og-team-seats .og-winning-card');
                if (!win) return null;
                return {winnerSeat: win.closest('.og-seat').dataset.seat, lastWinner: s.lastTrick?.winningPlayer,
                        shown: document.querySelectorAll('#og-team-seats .og-seat-card.tc').length,
                        lastCards: s.lastTrick?.cards?.length, table: s.table.length, score: s.score};
            }""", timeout=TIMEOUT).json_value()
            assert seen["winnerSeat"] == seen["lastWinner"], f"{mode}: destaque fora da vencedora da última vaza: {seen}"
            assert seen["shown"] == seen["lastCards"] == count, f"{mode}: a mesa deveria mostrar a última vaza concluída: {seen}"
            assert sum(seen["score"].values()) == sum(before.values()) + 1, f"{mode}: correr do Truco vale 1 ponto: {before} -> {seen}"
            print(f"{mode} — correu do Truco na vaza {len(state['rounds']) + 1}; destaque ficou em {seen['winnerSeat']}", flush=True)
            refuse_checked = True
            continue
        if state["truco"] == 1 and refuse_checked:
            actor.locator("#og-actions .sb-truco").click()
            host.wait_for_function("sioGameState.phase === 'truco_neg'")
            responder = pages[int(host.evaluate(VIEW)["turn"][1:]) - 1]
            responder.wait_for_function("() => document.querySelectorAll('#og-actions .sb-yes').length === 1")
            responder.locator("#og-actions").get_by_role("button", name=re.compile(r"^Quero")).click()
            host.wait_for_function("sioGameState.phase === 'playing' && sioGameState.trucoLevel === 2")
        playable = actor.locator("#og-my-hand .hc:not(.dis)")
        if not keyboard_checked and playable.count() >= 2:
            # Tab percorre as cartas jogáveis; as cartas fora da vez não recebem foco.
            playable.first.focus()
            actor.keyboard.press("Tab")
            assert playable.nth(1).evaluate("el => el === document.activeElement"), f"{mode}: Tab não chegou à segunda carta"
            assert actor.locator("#og-my-hand .hc[tabindex='0']").count() == playable.count(), f"{mode}: toda carta jogável deve receber foco"
            other = pages[int(state["turn"][1:]) % count]
            assert other.locator("#og-my-hand .hc[tabindex='0']").count() == 0, f"{mode}: carta fora da vez com foco"
            keyboard_checked = True
        moves += 1
        if moves % 3 == 1:
            playable.first.focus()
            actor.keyboard.press("Enter")
        elif moves % 3 == 2:
            playable.first.focus()
            actor.keyboard.press(" ")
        else:
            playable.first.click()
        host.wait_for_function("prior => sioGameState.phase !== 'playing' || JSON.stringify(sioGameState.table.map(t => t.card.id)) !== JSON.stringify(prior)", arg=state["cards"])
        if renumber_page is not None and not renumber_checked:
            recs = [r for r in renumber_page.evaluate("window.__tagsAfterResult || []")
                    if (r["room"], r["hand"]) == renumber_hand and r["n"] == 2]
            if recs:
                assert len(recs[0]["tags"]) == 1 and recs[0]["tags"][0].startswith("2ª vaza"), \
                    f"{mode}: depois de recarregar, a 2ª vaza deveria aparecer sozinha como 2ª: {recs[0]}"
                print(f"{mode} — depois de recarregar, a vaza seguinte apareceu como \"{recs[0]['tags'][0]}\"", flush=True)
                renumber_checked = True
        if not first_trick_checked and host.evaluate(VIEW)["rounds"]:
            expect(host.locator("#og-team-seats .og-seat-card.tc:visible")).to_have_count(count)
            expect(host.locator("#og-team-result")).to_contain_text(re.compile("última vaza", re.I))
            winning_cards = 0 if host.evaluate(VIEW)["rounds"][-1] == "draw" else 1
            expect(host.locator("#og-team-seats .og-winning-card")).to_have_count(winning_cards)
            first_trick_checked = True
    else:
        raise AssertionError(f"{mode}: tempo esgotado antes de 24 pontos")

    final = host.evaluate(VIEW)
    assert first_trick_checked, "A primeira vaza deve aparecer nos assentos"
    assert refuse_checked, "A recusa de Truco depois de uma nova vaza deve ser conferida"
    assert keyboard_checked, "As cartas devem responder ao teclado"
    assert renumber_checked, "A numeração da 2ª vaza depois de recarregar deve ser conferida"
    assert drop_checked, "A queda e volta da conexão no meio da mão deve ser conferida"
    for seat, page in enumerate(pages, 1):
        recs = check_trick_tags(page, f"{mode} p{seat}", renumber_hand if page is renumber_page else None)
        assert recs, f"{mode} p{seat}: nenhum resultado de vaza registrado"
    print(f"{mode} — histórico das vazas certo logo após cada resultado nos {count} assentos", flush=True)
    assert final["phase"] == "game_over" and max(final["score"].values()) >= 24, final
    winner = max(final["score"], key=final["score"].get)
    for page in pages:
        state = page.evaluate(VIEW)
        assert state["score"] == final["score"]
        modal = page.locator("#m-online-gameover")
        expect(modal).to_contain_text("Vitória" if state["team"] == winner else "Derrota")
        text = modal.inner_text()
        score = re.search(r"(\d+)\s*[×x]\s*(\d+)", text)
        assert score and sorted(map(int, score.groups())) == sorted(final["score"].values()), text
    assert not errors, "Exceções JavaScript durante a partida"
    print(f"{mode} — resultado confirmado pelos {count} jogadores: {final['score']}", flush=True)


if __name__ == "__main__":
    failed = False
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"))
        for count in (4, 6):
            contexts, errors = [], set()
            try:
                run_table(browser, count, contexts, errors)
            except Exception as exc:
                failed = True
                print(f"{count} assentos — FALHOU: {exc!r}", flush=True)
                traceback.print_exc()
                for error in sorted(errors):
                    print("  " + error)
            finally:
                for context in contexts:
                    context.close()
        browser.close()
    raise SystemExit(int(failed))
