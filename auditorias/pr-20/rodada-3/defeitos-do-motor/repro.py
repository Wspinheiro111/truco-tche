"""Reproduz, no navegador, os dois defeitos do motor do jogo (client/public/game-runtime.js) que gravam placar
impossível ou partida repetida no histórico local. NÃO altera nenhum arquivo: só abre a aplicação já construída,
prepara o estado do jogo e aperta teclas, como um jogador faria.

Uso: BASE_URL=http://localhost:3402 CHROMIUM_PATH=<chromium> python3 repro.py
Saída: uma linha JSON por defeito, com o que o histórico guardou."""
import json
import os
import sys
import uuid

from playwright.sync_api import sync_playwright

BASE = os.environ.get("BASE_URL", "http://localhost:3000").rstrip("/")


def open_game(browser):
    context = browser.new_context(viewport={"width": 393, "height": 852}, is_mobile=True, has_touch=True,
                                  extra_http_headers={"X-Forwarded-Proto": "https"})
    page = context.new_page()
    page.set_default_timeout(15000)
    page.goto(BASE, wait_until="domcontentloaded")
    page.wait_for_function("typeof closeModal === 'function' && typeof startGame === 'function' && typeof localRegister === 'function'")
    # Conta descartável (o jogo só abre a partida para quem entrou), como faz o teste e2e-acesso-1v1.
    page.evaluate("closeModal('m-auth')")
    page.locator("#home").get_by_role("button", name="Criar conta", exact=True).click()
    form = page.locator("#la-register")
    form.locator("#rg-name").fill("Teste Motor")
    form.locator("#rg-email").fill(f"{uuid.uuid4().hex}@test.local")
    form.locator("#rg-password").fill("senha-forte-123")
    form.locator("#rg-password-confirm").fill("senha-forte-123")
    form.locator("#rg-submit").click()
    page.wait_for_function("window.localUser?.id && window.sioAuthenticated")
    page.evaluate("closeModal('m-auth'); localStorage.setItem('truco_ob_done', '1'); show('home')")
    page.evaluate("startGame(CHARS[0])")
    # A primeira mão só existe depois de a lista de patrocinadores responder (sponsorSlots.ts).
    page.wait_for_function("typeof TT_G !== 'undefined' && TT_G.handNo >= 1 && document.querySelectorAll('#p-hand .hc').length === 3")
    page.evaluate("stopTimer(); window.aiTurn = function () {}")
    return context, page


def history(page):
    return page.evaluate("JSON.parse(localStorage.getItem('truco_hist') || '[]').map(e => ({score: e.score, result: e.result}))")


def newest_entry(page):
    """A entrada mais nova do histórico, a única que a Home lê."""
    return page.evaluate("""() => {
        const raw = localStorage.getItem('truco_hist');
        const first = (JSON.parse(raw || '[]')[0]) || null;
        return first ? {score: first.score, result: first.result} : null;
    }""")


def repro_envido_repetido(browser):
    """Enter repetido (ou a tecla segurada) durante os 2,9 s da revelação do envido aceito: cada Enter agenda de
    novo a soma, porque a fase só muda dentro do temporizador."""
    context, page = open_game(browser)
    page.evaluate("""() => {
        Object.assign(TT_G, {target: 12, phase: 'envido_neg', turn: 'hu', envChain: ['falta_envido'], envBet: 11,
                             envChal: 'ai', lastEnvChal: 'ai', envRes: false, trucoPendEnv: false, envPts: {hu: 33, ai: 20}});
        TT_G.score.hu = 0; TT_G.score.ai = 1;
        renderAll();
    }""")
    page.mouse.click(5, 5)  # tira o foco de qualquer campo
    page.keyboard.press("Enter")
    page.wait_for_timeout(300)
    page.keyboard.press("Enter")  # o segundo Enter, ainda dentro dos 2,9 s
    page.wait_for_function("TT_G.phase === 'game_over'", timeout=8000)
    out = {
        "defeito": "envido aceito somado duas vezes por Enter repetido",
        "placarEsperado": "11×1 (uma soma de 11 pontos; a partida continuaria)",
        "placarNoJogo": page.evaluate("TT_G.score.hu + '×' + TT_G.score.ai"),
        "historico": history(page),
        "entradaMaisNovaDoHistorico": newest_entry(page),
    }
    context.close()
    return out


def repro_flor_depois_do_fim(browser):
    """Tecla F depois do fim da partida: o atalho não olha a fase, a flor é cantada, resolvida e chama endGame de novo."""
    context, page = open_game(browser)
    page.evaluate("""() => {
        TT_G.score.hu = 12; TT_G.score.ai = 11;
        endGame('hu');
    }""")
    page.wait_for_function("TT_G.phase === 'game_over'")
    first = history(page)
    page.evaluate("""() => {
        Object.assign(TT_G, {rw: [], hFlor: {hu: true, ai: true}, envRes: false, florChal: null, envPts: {hu: 10, ai: 20}});
    }""")
    page.mouse.click(5, 5)
    page.keyboard.press("f")
    page.wait_for_function("JSON.parse(localStorage.getItem('truco_hist') || '[]').length >= 2", timeout=8000)
    out = {
        "defeito": "atalho F depois do fim da partida grava uma segunda partida",
        "historicoDepoisDaPrimeira": first,
        "historicoDepoisDoF": history(page),
        "entradaMaisNovaDoHistorico": newest_entry(page),
    }
    context.close()
    return out


with sync_playwright() as playwright:
    browser = playwright.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"))
    try:
        for repro in (repro_envido_repetido, repro_flor_depois_do_fim):
            print(json.dumps(repro(browser), ensure_ascii=False), flush=True)
    finally:
        browser.close()
sys.exit(0)
