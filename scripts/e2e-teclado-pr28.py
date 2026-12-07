"""PR #28, rodada 7 (P2-028-R6-01): atalhos de teclado contra o computador num navegador de verdade (Chrome).

O que confere:
  A) com a própria flor, a tecla E não abre o painel do Envido e o relógio da jogada segue correndo;
  B) sem flor, E abre o painel e para o relógio; Cancelar fecha o painel e o relógio volta de onde parou;
  C) a máquina canta a flor sozinha: Esc não fecha o painel (a flor sozinha não se recusa) e Enter aceita (3 pontos).

Como rodar: igual ao scripts/e2e-cpu-privacidade-pr28.py (servidor na porta 3100, sem banco).
"""
import importlib.util
import os
import sys

from playwright.sync_api import sync_playwright

_spec = importlib.util.spec_from_file_location("cpu_e2e", os.path.join(os.path.dirname(__file__), "e2e-cpu-privacidade-pr28.py"))
cpu = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(cpu)

FAILS = cpu.FAILS
check = cpu.check
HIDDEN = "(id) => document.getElementById(id).classList.contains('hidden')"


def scenario_e_with_flor(browser):
    print("\n[A] E com a própria flor")
    errors = []
    page = cpu.new_page(browser, errors)
    pts = page.evaluate(cpu.SETUP, {"hu": ["1-Espadas", "7-Espadas", "4-Espadas"], "ai": ["4-Copas", "5-Ouros", "6-Bastos"], "score": {"hu": 0, "ai": 0}})
    check("a mão do jogador tem flor", pts["flor"]["hu"] is True, pts)
    page.evaluate("() => { startTimer(); document.activeElement && document.activeElement.blur(); }")
    page.wait_for_timeout(1200)
    before = page.evaluate("() => timerSec")
    page.keyboard.press("e")
    page.wait_for_timeout(2200)
    check("E com flor: o painel do Envido não abre", page.evaluate(HIDDEN, "m-env-pick"))
    after = page.evaluate("() => timerSec")
    check("E com flor: o relógio segue correndo", after < before, (before, after))
    check("E com flor: nada foi cantado", page.evaluate("() => [TT_G.phase, TT_G.envChain.length, TT_G.envRes]") == ["playing", 0, False])
    cpu.shot(page, "teclado-e-com-flor")
    check("sem erros na página", errors == [], errors)
    page.context.close()


def scenario_e_cancel(browser):
    print("\n[B] E sem flor e Cancelar")
    errors = []
    page = cpu.new_page(browser, errors)
    page.evaluate(cpu.SETUP, {"hu": ["1-Espadas", "7-Copas", "4-Ouros"], "ai": ["4-Copas", "5-Ouros", "6-Bastos"], "score": {"hu": 0, "ai": 0}})
    page.evaluate("() => { startTimer(); document.activeElement && document.activeElement.blur(); }")
    page.wait_for_timeout(3200)
    page.keyboard.press("e")
    page.wait_for_timeout(300)
    check("E sem flor: o painel do Envido abre", not page.evaluate(HIDDEN, "m-env-pick"))
    stopped = page.evaluate("() => timerSec")
    page.wait_for_timeout(1500)
    check("painel aberto: o relógio parado", page.evaluate("() => timerSec") == stopped, (stopped, page.evaluate("() => timerSec")))
    page.locator("#mep-btns button", has_text="Cancelar").click()
    page.wait_for_timeout(2300)
    now = page.evaluate("() => timerSec")
    check("Cancelar: o painel fecha", page.evaluate(HIDDEN, "m-env-pick"))
    check("Cancelar: o relógio volta de onde parou (não recomeça cheio)", 0 < now < stopped, (stopped, now))
    check("Cancelar: nada foi cantado", page.evaluate("() => [TT_G.phase, TT_G.envChain.length]") == ["playing", 0])
    check("sem erros na página", errors == [], errors)
    page.context.close()


def scenario_esc_flor(browser):
    print("\n[C] Esc e Enter na flor sozinha da máquina")
    errors = []
    page = cpu.new_page(browser, errors)
    page.evaluate(cpu.SETUP, {"hu": ["1-Espadas", "7-Espadas", "4-Espadas"], "ai": ["4-Copas", "5-Copas", "6-Copas"], "score": {"hu": 0, "ai": 0}})
    page.evaluate("() => { TT_G.turn = 'ai'; aiCallFlor(); document.activeElement && document.activeElement.blur(); }")
    page.wait_for_function("() => TT_G.phase === 'flor_neg' && TT_G.turn === 'hu' && !document.getElementById('m-flor').classList.contains('hidden')")
    page.keyboard.press("Escape")
    page.wait_for_timeout(600)
    check("Esc: o painel da flor fica aberto", not page.evaluate(HIDDEN, "m-flor"))
    check("Esc: a flor segue pendente", page.evaluate("() => [TT_G.phase, TT_G.envRes]") == ["flor_neg", False])
    cpu.shot(page, "teclado-esc-flor")
    page.keyboard.press("Enter")
    page.wait_for_timeout(1500)
    check("Enter: a flor é aceita e o painel fecha", page.evaluate("() => TT_G.envRes") and page.evaluate(HIDDEN, "m-flor"))
    check("Enter: 3 pontos para quem ganhou a flor", sum(page.evaluate("() => Object.values(TT_G.score)")) == 3, page.evaluate("() => TT_G.score"))
    check("sem erros na página", errors == [], errors)
    page.context.close()


def main():
    os.makedirs(cpu.SHOTS, exist_ok=True)
    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path=cpu.CHROME, args=["--no-sandbox"])
        scenario_e_with_flor(browser)
        scenario_e_cancel(browser)
        scenario_esc_flor(browser)
        browser.close()
    print("\n" + ("TUDO CERTO" if not FAILS else f"{len(FAILS)} FALHA(S): " + "; ".join(FAILS)))
    sys.exit(1 if FAILS else 0)


if __name__ == "__main__":
    main()
