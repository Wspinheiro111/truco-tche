"""PR #51, rodada 3 (P2-51-03 e P3-51-02): o painel dos pontos do Envido contra a máquina num navegador de verdade.

O que confere, no tema claro e no escuro:
  1) Quero: o painel abre com os pontos dos dois; os números têm contraste de pelo menos 4,5:1 com o fundo do
     quadro (cor calculada pelo navegador); captura de tela.
  2) Partida nova (startGame) durante a revelação: o painel fecha e esvazia na hora, sem esperar os 2,9 s, e o
     nome do adversário novo não fica junto dos pontos antigos.

Como rodar (o modo contra o computador não precisa de banco):
  pnpm build
  NODE_ENV=production PORT=3100 JWT_SECRET=segredo-e2e-bem-comprido-123456 \\
    VAPID_PUBLIC_KEY=B$(python3 -c "print('A'*86)") node dist/index.js &
  BASE_URL=http://localhost:3100 BROWSER=chromium SHOTS=/tmp python3 scripts/e2e-envido-pontos-pr51.py

BROWSER: chromium (padrão; CHROMIUM_PATH opcional), firefox ou webkit (os do pacote playwright instalado).
"""
import os
import sys

from playwright.sync_api import sync_playwright

BASE = os.environ.get("BASE_URL", "http://localhost:3100").rstrip("/")
BROWSER = os.environ.get("BROWSER", "chromium")
CHROME = os.environ.get("CHROMIUM_PATH")
SHOTS = os.environ.get("SHOTS", "/tmp")
FAILS = []


def check(label, ok, detail=""):
    print(("OK   " if ok else "FALHA") + f" [{BROWSER}] " + label + ("" if ok else f" :: {detail}"))
    if not ok:
        FAILS.append(label)


# Mãos combinadas com as cartas do baralho do jogo: você 4 de envido, a máquina 33 (7 e 6 de Copas).
SETUP = """(dark) => {
  darkMode = dark; applyTheme();
  const deck = makeDeck(), card = id => ({ ...deck.find(c => c.id === id) });
  const ph = ['1-Espadas', '1-Bastos', '4-Copas'].map(card), ah = ['7-Copas', '6-Copas', '4-Ouros'].map(card);
  const pc = calcEnvido(ph), ac = calcEnvido(ah);
  markAction('e2e-mãos');
  Object.assign(TT_G, { pHand: ph, aiHand: ah, envPts: { hu: pc.pts, ai: ac.pts }, hFlor: { hu: pc.hasFlor, ai: ac.hasFlor },
    score: { hu: 0, ai: 0 }, handMano: 'hu', turn: 'hu', phase: 'playing', table: [], rw: [], done: [], showdown: [] });
  renderAll();
  Math.random = () => 0.99;  // com 33 a máquina às vezes sobe para Real Envido: aqui ela só quer
  return { hu: TT_G.envPts.hu, ai: TT_G.envPts.ai };
}"""

# Contraste WCAG entre a cor dos números e o fundo do quadro, como o navegador calculou.
CONTRAST = """() => {
  const rgb = s => s.match(/[\\d.]+/g).slice(0, 3).map(Number);
  const lum = c => { const [r, g, b] = c.map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  return [...document.querySelectorAll('#pts-reveal .pts-box')].map(box => {
    const val = box.querySelector('.pts-val');
    const fg = rgb(getComputedStyle(val).color), bg = rgb(getComputedStyle(box).backgroundColor);
    const [a, b] = [lum(fg), lum(bg)].sort((x, y) => y - x);
    return { box: box.className, text: val.textContent, color: getComputedStyle(val).color,
      background: getComputedStyle(box).backgroundColor, ratio: Math.round(((a + 0.05) / (b + 0.05)) * 100) / 100 };
  });
}"""

PANEL = "() => ({ hidden: document.getElementById('pts-reveal').classList.contains('hidden'), " \
        "values: ['pr-hu','pr-ai','pr-hu-w','pr-ai-w'].map(id => document.getElementById(id).textContent), " \
        "label: document.getElementById('pr-ai-lbl').textContent })"


def new_page(browser, errors):
    context = browser.new_context(viewport={"width": 393, "height": 852}, device_scale_factor=2,
                                  **({} if BROWSER == "firefox" else {"is_mobile": True, "has_touch": True}))
    context.add_init_script("localStorage.setItem('truco_ob_done','1'); localStorage.removeItem('truco_save');")
    page = context.new_page()
    page.set_default_timeout(15_000)
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.route("https://fonts.**", lambda route: route.abort())
    page.goto(BASE, wait_until="domcontentloaded")
    page.wait_for_function("() => typeof startGame === 'function' && typeof CHARS !== 'undefined'")
    page.wait_for_timeout(800)
    page.evaluate("""() => { localStorage.removeItem('truco_hist'); closeModal('m-auth');
      localStorage.setItem('truco_local_user', JSON.stringify({id: 990001, name: 'Teste E2E', email: 'e2e@test.local'}));
      startGame(CHARS[0]); }""")
    page.wait_for_function("() => TT_G && TT_G.pHand && TT_G.pHand.length === 3 && document.getElementById('game').classList.contains('on')")
    page.wait_for_timeout(1800)  # animação da distribuição
    return page


def reveal(page, dark):
    pts = page.evaluate(SETUP, dark)
    page.evaluate("() => openEnvidoPick()")
    page.locator("#mep-btns button", has_text="Envido").first.click()
    page.wait_for_function("() => !document.getElementById('pts-reveal').classList.contains('hidden')", timeout=12_000)
    return pts


def scenario(browser, dark):
    theme = "escuro" if dark else "claro"
    print(f"\nTema {theme}")
    errors = []
    page = new_page(browser, errors)
    pts = reveal(page, dark)
    check(f"{theme}: mãos combinadas (você 4, máquina 33)", pts == {"hu": 4, "ai": 33}, pts)
    page.wait_for_timeout(700)  # a entrada dos quadros (animação reveal de 0,4 s)
    panel = page.evaluate(PANEL)
    check(f"{theme}: Quero mostra os pontos dos dois e o vencedor", panel["values"] == ["4", "33", "", "✓ Vencedor!"], panel)
    for row in page.evaluate(CONTRAST):
        print(f"     {row['box']}: '{row['text']}' {row['color']} sobre {row['background']} = {row['ratio']}:1")
        check(f"{theme}: contraste dos números ({row['box']}) >= 4,5:1", row["ratio"] >= 4.5, row)
    path = os.path.join(SHOTS, f"pr51-{BROWSER}-{theme}.png")
    page.screenshot(path=path)
    print("     captura:", path)
    page.wait_for_function("() => TT_G.envRes === true", timeout=12_000)
    check(f"{theme}: depois da revelação o painel fecha e fica vazio",
          page.evaluate(PANEL)["hidden"] and page.evaluate(PANEL)["values"] == ["", "", "", ""], page.evaluate(PANEL))
    check(f"{theme}: placar do envido (2 para a máquina)", page.evaluate("() => TT_G.score") == {"hu": 0, "ai": 2}, page.evaluate("() => TT_G.score"))
    check(f"{theme}: sem erros na página", not errors, errors)
    page.context.close()

    # Partida nova durante a revelação: o painel tem de sumir na hora (sem esperar os 2,9 s).
    errors = []
    page = new_page(browser, errors)
    reveal(page, dark)
    after = page.evaluate("() => { startGame(CHARS[1]); return { name: CHARS[1].name, panel: (" + PANEL + ")() }; }")
    check(f"{theme}: partida nova na revelação: painel escondido e vazio na hora",
          after["panel"]["hidden"] and after["panel"]["values"] == ["", "", "", ""], after)
    check(f"{theme}: o nome novo ({after['name']}) não fica junto de pontos antigos", after["panel"]["label"] == after["name"], after)
    page.wait_for_timeout(3300)  # passa o prazo da revelação antiga
    late = page.evaluate("() => ({ panel: (" + PANEL + ")(), score: TT_G.score, envRes: TT_G.envRes })")
    check(f"{theme}: a revelação antiga não reabre o painel nem pontua a partida nova",
          late["panel"]["hidden"] and late["score"] == {"hu": 0, "ai": 0} and not late["envRes"], late)
    check(f"{theme}: sem erros na página (partida nova)", not errors, errors)
    page.context.close()


def main():
    with sync_playwright() as p:
        kind = getattr(p, BROWSER)
        browser = kind.launch(**({"executable_path": CHROME} if BROWSER == "chromium" and CHROME else {}))
        print("navegador:", BROWSER, browser.version)
        scenario(browser, dark=False)
        scenario(browser, dark=True)
        browser.close()
    print(f"\n{len(FAILS)} FALHA(S)" + (": " + "; ".join(FAILS) if FAILS else ""))
    sys.exit(1 if FAILS else 0)


if __name__ == "__main__":
    main()
