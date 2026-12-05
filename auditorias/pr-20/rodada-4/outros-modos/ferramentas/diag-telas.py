"""Diagnóstico (não é repetição do portão): por que play_ai_game de e2e-telas-v10.py não termina em 300 s?
Mesmo caminho do roteiro, mas a cada 10 s registra o que a página mostra, e no fim despeja o estado do jogo."""
import importlib.util, json, os, time
from playwright.sync_api import sync_playwright, expect
spec = importlib.util.spec_from_file_location("telas", "/home/claude/truco-tche/scripts/e2e-telas-v10.py")
telas = importlib.util.module_from_spec(spec); spec.loader.exec_module(telas)
STATE = """() => {
  const vis = sel => [...document.querySelectorAll(sel)].filter(e => !e.classList.contains('hidden') && (e.offsetWidth || e.offsetHeight)).map(e => e.id || e.className);
  const g = (typeof TT_G !== 'undefined' && TT_G) ? TT_G : null;
  const scal = {};
  if (g) for (const k of Object.keys(g)) { const v = g[k]; if (['string','number','boolean'].includes(typeof v) || v === null) scal[k] = v; }
  return {modais: vis('[id^="m-"]'), overlays: vis('[id$="-overlay"]'), maoJogavel: document.querySelectorAll('#p-hand .hc:not(.dis)').length,
          maoTotal: document.querySelectorAll('#p-hand .hc').length, msg: (document.querySelector('#msg-bar, .msg, #status') || {}).textContent || null,
          botoes: vis('.mb-yes, .mb-no, [id^="act-"], #truco-btn, #env-btn'), jogo: scal};
}"""
with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"))
    contexts, errors = [], set()
    page = telas.new_page(browser, contexts, errors, "diag")
    telas.register(page)
    page.evaluate("show('home')")
    page.locator(".ai-entry").click()
    page.locator("#char-row .cc", has_text="Gauchão").click()
    expect(page.locator("#p-hand .hc")).to_have_count(3)
    t0 = time.monotonic(); last = 0; moves = 0; pulos = []
    while time.monotonic() - t0 < 200:
        if page.locator("#m-go:not(.hidden)").count():
            print("DIAG: terminou em", round(time.monotonic() - t0), "s,", moves, "jogadas", flush=True); break
        if page.locator("#ob-overlay:not(.hidden)").count():
            page.locator("#ob-overlay").get_by_role("button", name="Pular").click(); pulos.append("ob"); continue
        if page.locator("#coach-overlay:not(.hidden)").count():
            page.locator("#coach-overlay").get_by_role("button", name="Entendi").click(); pulos.append("coach"); continue
        if page.locator("#first-tip:not(.hidden)").count():
            page.locator("#first-tip").get_by_role("button", name="Entendi").click(); pulos.append("tip"); continue
        if telas.answer_open_modal(page):
            pulos.append("modal"); continue
        playable = page.locator("#p-hand .hc:not(.dis)")
        if playable.count():
            moves += 1; playable.first.focus(); page.keyboard.press("Enter" if moves % 2 else " ")
        page.wait_for_timeout(250)
        if time.monotonic() - last > 10:
            last = time.monotonic(); print("DIAG t=%ds jogadas=%d" % (time.monotonic() - t0, moves), json.dumps(page.evaluate(STATE), ensure_ascii=False)[:900], flush=True)
    else:
        print("DIAG: NÃO terminou em 200 s;", moves, "jogadas; pulos:", pulos[-8:], flush=True)
        print("DIAG estado final:", json.dumps(page.evaluate(STATE), ensure_ascii=False), flush=True)
        page.screenshot(path=os.environ.get("DIAG_PNG", "/tmp/diag-telas.png"))
    browser.close()
