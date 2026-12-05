"""Telas recuperadas do v10 no Chromium: tutorial, fim contra a IA, replay, histórico,
Loja, Regional, Modo Treino e painel admin.

Use uma aplicação local e um banco descartável. ADMIN_EMAIL e ADMIN_PASSWORD indicam
uma conta com papel admin nesse banco (o teste não cria administradores).
Execute 'python scripts/e2e-telas-v10.py' com BASE_URL (padrão localhost:3000).
"""
import os
import re
import time
import uuid

from playwright.sync_api import expect, sync_playwright


BASE = os.environ.get("BASE_URL", "http://localhost:3000").rstrip("/")
TIMEOUT = 15_000


def new_page(browser, contexts, errors, label):
    context = browser.new_context(viewport={"width": 393, "height": 852}, is_mobile=True, has_touch=True,
                                  extra_http_headers={"X-Forwarded-Proto": "https"})
    contexts.append(context)
    page = context.new_page()
    page.set_default_timeout(TIMEOUT)
    page.on("pageerror", lambda error: errors.add(f"{label}: {error} {(error.stack or '').splitlines()[1:3]}"))
    page.route("https://fonts.**", lambda route: route.abort())
    page.goto(BASE, wait_until="domcontentloaded")
    page.wait_for_function("typeof closeModal === 'function' && typeof localRegister === 'function'")
    return page


def login(page, email, secret):
    page.evaluate("openModal('m-auth');laShowScreen('la-login')")
    page.locator("#li-email").fill(email)
    page.locator("#li-password").fill(secret)
    page.locator("#li-submit").click()
    page.wait_for_function("window.localUser?.id && window.sioAuthenticated")
    page.evaluate("closeModal('m-auth')")


PLAYER = {}


def register(page):
    email = f"{uuid.uuid4().hex}@test.local"
    PLAYER["email"] = email
    response = page.context.request.post(BASE + "/api/trpc/localAuth.register", data={
        "json": {"name": "Teste Telas", "email": email, "password": "senha-forte-123"}})
    assert response.ok, f"Cadastro: HTTP {response.status}"
    login(page, email, "senha-forte-123")


def answer_open_modal(page):
    """Responde um pedido da IA (Truco, Envido ou Flor) com o primeiro botão de aceite.
    CÓPIA da rodada 4: o Truco da IA hoje é respondido pela barra lateral (`#sbtns .sb-yes`, "Aceitar / Retruco /
    Correr"), não por um modal; o original só olhava os modais e a partida parava em `truco_neg` sem resposta (nos
    dois lados, `main` e PR #20). Só esta função mudou; o resto é o roteiro de scripts/e2e-telas-v10.py."""
    bar = page.locator("#sbtns .sb-yes")
    if bar.count():
        bar.first.click()
        return True
    for modal in ("#m-truco", "#m-envido", "#m-flor", "#m-env-pick"):
        box = page.locator(f"{modal}:not(.hidden)")
        if box.count():
            buttons = box.locator("button")
            yes = box.locator("button.mb-yes")
            (yes if yes.count() else buttons).first.click()
            return True
    return False


def play_ai_game(page):
    page.evaluate("show('home')")
    page.locator(".ai-entry").click()
    page.locator("#char-row .cc", has_text="Gauchão").click()
    expect(page.locator("#p-hand .hc")).to_have_count(3)
    deadline = time.monotonic() + 300
    moves = 0
    while time.monotonic() < deadline:
        if page.locator("#m-go:not(.hidden)").count():
            return moves
        if page.locator("#ob-overlay:not(.hidden)").count():
            page.locator("#ob-overlay").get_by_role("button", name="Pular").click()
            continue
        if page.locator("#coach-overlay:not(.hidden)").count():
            page.locator("#coach-overlay").get_by_role("button", name="Entendi").click()
            continue
        if page.locator("#first-tip:not(.hidden)").count():
            page.locator("#first-tip").get_by_role("button", name="Entendi").click()
            continue
        if answer_open_modal(page):
            continue
        playable = page.locator("#p-hand .hc:not(.dis)")
        if playable.count():
            moves += 1
            playable.first.focus()
            page.keyboard.press("Enter" if moves % 2 else " ")
        page.wait_for_timeout(250)
    raise AssertionError("A partida contra o Gauchão não terminou")


def check_player_screens(browser, contexts, errors):
    page = new_page(browser, contexts, errors, "jogador")
    register(page)

    # Primeira partida: o tutorial aparece; depois a partida vai até o fim.
    page.evaluate("show('home')")
    page.locator(".ai-entry").click()
    page.locator("#char-row .cc", has_text="Gauchão").click()
    expect(page.locator("#ob-overlay")).to_be_visible(timeout=5000)
    expect(page.locator("#ob-tip-title")).to_contain_text("Bem-vindo")
    page.locator("#ob-overlay").get_by_role("button", name="Próximo").click()
    expect(page.locator("#ob-tip-title")).to_contain_text("Suas cartas")
    page.locator("#ob-overlay").get_by_role("button", name="Pular").click()
    expect(page.locator("#ob-overlay")).to_be_hidden()
    print("tutorial — aparece na primeira partida, avança e pode ser pulado", flush=True)

    moves = play_ai_game(page)
    modal = page.locator("#m-go")
    expect(modal).to_be_visible()
    score = page.locator("#go-score").inner_text()
    assert re.fullmatch(r"\d+\s*[×x]\s*\d+", score.strip()), score
    assert max(map(int, re.findall(r"\d+", score))) >= 12, score
    print(f"fim contra a IA — tela de resultado com placar {score} depois de {moves} jogadas", flush=True)

    page.wait_for_function("""() => window.trpcQuery('localAuth.history', {period: 'all'})
        .then(r => (window.__hist = r).matches.length > 0)""", timeout=TIMEOUT)
    modal.get_by_role("button", name="Ver Replay").click()
    expect(page.locator("#replay-scr")).to_be_visible()
    expect(page.locator("#replay-timeline .replay-event").first).to_be_visible()
    page.locator("#replay-scr .replay-btn").nth(3).click()
    print("replay — abre do fim da partida e avança pela linha do tempo", flush=True)

    page.evaluate("openModal('m-auth');laShowScreen('la-logged')")
    page.get_by_role("button", name="Ver Histórico").click()
    expect(page.locator("#m-history")).to_be_visible()
    page.locator("#m-history .hpt[data-period=all]").click()
    expect(page.locator("#hist-list .hist-item").first).to_be_visible()
    assert int(page.locator("#hs-wins").inner_text()) + int(page.locator("#hs-losses").inner_text()) >= 1
    page.locator("#m-history").get_by_role("button", name="Fechar").click()
    print("histórico — a partida contra a IA foi gravada e aparece na conta", flush=True)

    page.evaluate("show('home')")
    page.locator("button[onclick*=\"show('shop-scr')\"]").click()
    expect(page.locator("#shop-scr")).to_be_visible()
    expect(page.locator("#shop-content .shop-item, #shop-content > *").first).to_be_visible()
    page.locator("#shop-scr .tab-btn", has_text="Pilas").click()
    expect(page.locator("#shop-content")).to_contain_text("Pilas")
    page.evaluate("show('home')")
    page.locator("#pb-pilas").click()
    expect(page.locator("#shop-scr")).to_be_visible()
    print("loja — abre pelo início e pelo saldo de Pilas, com a aba de compra de Pilas", flush=True)

    page.evaluate("show('home')")
    page.locator("button[onclick*=\"show('regional-scr')\"]").click()
    expect(page.locator("#regional-scr")).to_be_visible()
    expect(page.locator("#region-grid > *").first).to_be_visible()
    print("regional — abre com as regiões", flush=True)

    # Modo Treino ligado: a partida seguinte distribui as cartas e mostra as dicas.
    page.evaluate("const c = document.getElementById('cfg-coach'); c.checked = true; toggleCoachMode();")
    page.evaluate("closeModal('m-go'); show('home')")
    page.locator(".ai-entry").click()
    page.locator("#char-row .cc", has_text="Gauchão").click()
    expect(page.locator("#p-hand .hc")).to_have_count(3)
    expect(page.locator("#coach-overlay")).to_be_visible(timeout=8000)
    page.locator("#coach-overlay").get_by_role("button", name="Sair do treino").click()
    expect(page.locator("#coach-overlay")).to_be_hidden()
    print("modo treino — a mão é distribuída e as dicas aparecem e podem ser desligadas", flush=True)


def check_admin(browser, contexts, errors):
    email, password = os.environ.get("ADMIN_EMAIL"), os.environ.get("ADMIN_PASSWORD")
    assert email and password, "Defina ADMIN_EMAIL e ADMIN_PASSWORD de uma conta admin do banco de teste"
    page = new_page(browser, contexts, errors, "admin")
    login(page, email, password)
    page.evaluate("show('home')")
    button = page.locator("#admin-btn")
    expect(button).to_be_visible(timeout=TIMEOUT)
    button.click()
    expect(page.locator("#admin-scr")).to_be_visible()
    expect(page.locator("#admin-sponsor-list")).to_be_visible()

    page.get_by_role("button", name="+ Novo patrocinador").click()
    expect(page.locator("#m-sponsor-form")).to_be_visible()
    page.locator("#m-sponsor-form").get_by_role("button", name="Salvar").click()
    expect(page.locator("#sf-error")).to_contain_text("obrigat")
    page.locator("#m-sponsor-form").get_by_role("button", name="Cancelar").click()
    expect(page.locator("#m-sponsor-form")).to_be_hidden()

    page.locator(".admin-tab", has_text="Estatísticas").click()
    page.wait_for_function("/\\d/.test(document.getElementById('as-total').textContent) && document.getElementById('as-chart').children.length > 0")

    page.locator(".admin-tab", has_text="Usuários").click()
    expect(page.locator("#au-list > div").first).to_be_visible()
    page.locator("#au-search").fill(PLAYER["email"])
    page.locator("#au-search").press("Enter")
    expect(page.locator("#au-list")).to_contain_text("Teste Telas")
    page.locator("#au-list").get_by_role("button", name="Excluir").first.click()
    expect(page.locator("#m-delete-user")).to_be_visible()
    expect(page.locator("#du-name")).to_contain_text("Teste Telas")
    page.locator("#m-delete-user").get_by_role("button", name="Cancelar").click()
    expect(page.locator("#m-delete-user")).to_be_hidden()

    page.locator(".admin-tab", has_text="Métricas").click()
    expect(page.locator("#met-tbody tr").first).to_be_visible()

    page.locator(".admin-tab", has_text="Monitoramento").click()
    expect(page.locator("#mon-last-update")).to_contain_text("Atualizado", timeout=TIMEOUT)
    page.get_by_role("button", name="Voltar").first.click()
    print("admin — patrocinadores, estatísticas, usuários, métricas e monitoramento abrem e respondem", flush=True)


if __name__ == "__main__":
    failed = False
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"))
        for name, step in (("telas do jogador", check_player_screens), ("painel admin", check_admin)):
            contexts, errors = [], set()
            try:
                step(browser, contexts, errors)
                assert not errors, "Exceções JavaScript: " + "; ".join(sorted(errors))
            except Exception as exc:
                failed = True
                print(f"{name} — FALHOU: {str(exc)[:3000]}", flush=True)
            finally:
                for context in contexts:
                    context.close()
        browser.close()
    raise SystemExit(int(failed))
