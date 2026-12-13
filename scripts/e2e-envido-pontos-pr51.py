"""PR #51, rodadas 3 e 4 (P2-51-03, P3-51-02 e o visual de 13/12): o painel dos pontos do Envido contra a máquina
num navegador de verdade.

O que confere, no tema claro e no escuro, quando você perde e quando você ganha o Envido:
  1) Quero: o painel abre com a manchete do resultado ("Você ganhou/perdeu o Envido"), os pontos dos dois, Ganhou/
     Perdeu em cada quadro, "+N pontos para quem" e o placar novo; cada texto tem contraste de pelo menos 4,5:1 com o
     seu fundo (cor calculada pelo navegador); captura de tela.
  2) O painel fica uns 4,9 s na tela (eram 2,9 s) e depois fecha e esvazia; o placar recebe o que a tela anunciou.
  3) Partida nova (startGame) durante a revelação: o painel fecha e esvazia na hora, sem esperar o prazo, e o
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
import time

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


# Mãos combinadas com as cartas do baralho do jogo: 4 de envido (1 de Espadas, 1 de Bastos e 4 de Copas) contra 33
# (7 e 6 de Copas). youWin troca quem fica com os 33.
SETUP = """({ dark, youWin }) => {
  darkMode = dark; applyTheme();
  const deck = makeDeck(), card = id => ({ ...deck.find(c => c.id === id) });
  const low = ['1-Espadas', '1-Bastos', '4-Copas'].map(card), high = ['7-Copas', '6-Copas', '4-Ouros'].map(card);
  const ph = youWin ? high : low, ah = youWin ? low : high;
  const pc = calcEnvido(ph), ac = calcEnvido(ah);
  markAction('e2e-mãos');
  Object.assign(TT_G, { pHand: ph, aiHand: ah, envPts: { hu: pc.pts, ai: ac.pts }, hFlor: { hu: pc.hasFlor, ai: ac.hasFlor },
    score: { hu: 0, ai: 0 }, handMano: 'hu', turn: 'hu', phase: 'playing', table: [], rw: [], done: [], showdown: [] });
  renderAll();
  Math.random = () => 0.99;  // com 33 a máquina às vezes sobe para Real Envido: aqui ela só quer
  return { hu: TT_G.envPts.hu, ai: TT_G.envPts.ai };
}"""

# Contraste WCAG de cada texto do painel contra o fundo que o navegador calculou para ele (o primeiro fundo opaco,
# de dentro para fora).
CONTRAST = """() => {
  const rgba = s => s.match(/[\\d.]+/g).map(Number);
  const lum = c => { const [r, g, b] = c.slice(0, 3).map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const bgOf = el => { for (let e = el; e; e = e.parentElement) { const c = rgba(getComputedStyle(e).backgroundColor);
    if (c.length < 4 || c[3] > 0.99) return c; } return [255, 255, 255]; };
  const out = [];
  for (const sel of ['.pts-head', '#pr-ai-lbl', '.pts-box.hu .pts-lbl', '#pr-ai', '#pr-hu', '#pr-ai-w', '#pr-hu-w', '.pts-sub', '.pts-tab', '.pts-note']) {
    const el = document.querySelector('#pts-reveal ' + sel);
    if (!el || !el.textContent.trim()) continue;
    const fg = rgba(getComputedStyle(el).color), bg = bgOf(el);
    const [a, b] = [lum(fg), lum(bg)].sort((x, y) => y - x);
    out.push({ el: sel, text: el.textContent.trim(), color: getComputedStyle(el).color, background: 'rgb(' + bg.slice(0, 3).join(',') + ')',
      ratio: Math.round(((a + 0.05) / (b + 0.05)) * 100) / 100 });
  }
  return out;
}"""

PANEL = "() => ({ hidden: document.getElementById('pts-reveal').classList.contains('hidden'), " \
        "values: ['pr-hu','pr-ai','pr-hu-w','pr-ai-w'].map(id => document.getElementById(id).textContent), " \
        "label: document.getElementById('pr-ai-lbl').textContent, " \
        "texts: ['pr-head','pr-sub','pr-tab','pr-note'].map(id => document.getElementById(id).textContent), " \
        "marks: ['pr-head','pr-hu-box','pr-ai-box'].map(id => ['win','lose'].find(c => document.getElementById(id).classList.contains(c)) || '') })"

EMPTY = {"values": ["", "", "", ""], "texts": ["", "", "", ""], "marks": ["", "", ""]}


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
      localStorage.setItem('truco_local_user', JSON.stringify({id: 990001, name: 'Teste', email: 'teste@exemplo.invalid'}));
      startGame(CHARS[0]); }""")
    page.wait_for_function("() => TT_G && TT_G.pHand && TT_G.pHand.length === 3 && document.getElementById('game').classList.contains('on')")
    page.wait_for_timeout(1800)  # animação da distribuição
    return page


def reveal(page, dark, you_win=False):
    pts = page.evaluate(SETUP, {"dark": dark, "youWin": you_win})
    if you_win:
        # A máquina canta o Envido e você responde Quero pelo botão da mesa.
        page.evaluate("() => aiCallEnvido()")
        page.locator("#me-btns button", has_text="Quero").first.click()
    else:
        # Você canta o Envido pelo painel e a máquina aceita.
        page.evaluate("() => openEnvidoPick()")
        page.locator("#mep-btns button", has_text="Envido").first.click()
    page.wait_for_function("() => !document.getElementById('pts-reveal').classList.contains('hidden')", timeout=12_000)
    return pts


def scenario(browser, dark, you_win):
    theme = "escuro" if dark else "claro"
    result = "ganhou" if you_win else "perdeu"
    tag = f"{theme}/{result}"
    print(f"\nTema {theme}, você {result}")
    errors = []
    page = new_page(browser, errors)
    pts = reveal(page, dark, you_win)
    shown_at = time.time()
    name = page.evaluate("() => aiName()")
    expected_pts = {"hu": 33, "ai": 4} if you_win else {"hu": 4, "ai": 33}
    check(f"{tag}: mãos combinadas (você {expected_pts['hu']}, máquina {expected_pts['ai']})", pts == expected_pts, pts)
    page.wait_for_timeout(700)  # a entrada do cartão (animação reveal de 0,4 s)
    panel = page.evaluate(PANEL)
    if you_win:
        want = {"values": ["33", "4", "✓ Ganhou", "✗ Perdeu"], "texts": ["🎯 Você ganhou o Envido!", "+2 pontos para você", f"Placar: Você 2 × 0 {name}", ""],
                "marks": ["win", "win", "lose"]}
    else:
        want = {"values": ["4", "33", "✗ Perdeu", "✓ Ganhou"], "texts": ["😕 Você perdeu o Envido", f"+2 pontos para {name}", f"Placar: Você 0 × 2 {name}", ""],
                "marks": ["lose", "lose", "win"]}
    check(f"{tag}: manchete, pontos dos dois, Ganhou/Perdeu, +pontos e placar", all(panel[k] == v for k, v in want.items()), panel)
    rows = page.evaluate(CONTRAST)
    check(f"{tag}: medido o contraste de {len(rows)} textos do painel", len(rows) >= 9, rows)
    for row in rows:
        print(f"     {row['el']}: '{row['text']}' {row['color']} sobre {row['background']} = {row['ratio']}:1")
        check(f"{tag}: contraste de {row['el']} >= 4,5:1", row["ratio"] >= 4.5, row)
    path = os.path.join(SHOTS, f"pr51-{BROWSER}-{theme}-{result}.png")
    page.screenshot(path=path)
    print("     captura:", path)
    page.wait_for_function("() => document.getElementById('pts-reveal').classList.contains('hidden')", timeout=12_000)
    seen = time.time() - shown_at
    check(f"{tag}: o painel ficou uns 4,9 s na tela (viu {seen:.1f} s; eram 2,9 s)", 4.5 <= seen <= 6.0, seen)
    page.wait_for_function("() => TT_G.envRes === true", timeout=12_000)
    check(f"{tag}: depois da revelação o painel fecha e fica vazio",
          all(page.evaluate(PANEL)[k] == v for k, v in EMPTY.items()) and page.evaluate(PANEL)["hidden"], page.evaluate(PANEL))
    score = page.evaluate("() => TT_G.score")
    check(f"{tag}: o placar recebe o que a tela anunciou (2 para quem ganhou)", score == ({"hu": 2, "ai": 0} if you_win else {"hu": 0, "ai": 2}), score)
    check(f"{tag}: sem erros na página", not errors, errors)
    page.context.close()


def new_match(browser, dark):
    theme = "escuro" if dark else "claro"
    print(f"\nTema {theme}, partida nova durante a revelação")
    # Partida nova durante a revelação: o painel tem de sumir na hora (sem esperar o prazo).
    errors = []
    page = new_page(browser, errors)
    reveal(page, dark)
    after = page.evaluate("() => { startGame(CHARS[1]); return { name: CHARS[1].name, panel: (" + PANEL + ")() }; }")
    check(f"{theme}: partida nova na revelação: painel escondido e vazio na hora",
          after["panel"]["hidden"] and all(after["panel"][k] == v for k, v in EMPTY.items()), after)
    check(f"{theme}: o nome novo ({after['name']}) não fica junto de pontos antigos", after["panel"]["label"] == after["name"], after)
    page.wait_for_timeout(5400)  # passa o prazo da revelação antiga (4,9 s)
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
        for dark in (False, True):
            scenario(browser, dark, you_win=False)
            scenario(browser, dark, you_win=True)
            new_match(browser, dark)
        browser.close()
    print(f"\n{len(FAILS)} FALHA(S)" + (": " + "; ".join(FAILS) if FAILS else ""))
    sys.exit(1 if FAILS else 0)


if __name__ == "__main__":
    main()
