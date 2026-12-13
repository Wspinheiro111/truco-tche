"""PR #51 (visual de 13/12 e rodada 5): o aviso do resultado do Envido na mesa online 1x1 (m-online-envido-result),
desenhado numa página de verdade com o estado de uma mesa de mentira (sem servidor de partida): "Você ganhou/perdeu o
Envido", os pontos dos dois e o vencedor; contraste de 4,5:1 ou mais no tema claro e no escuro, medido em cada texto
e, um a um, nos dois números (os <strong>: P2-51-04); o empate com nomes iguais, decidido por handMano e myRole
(P3-51-05); capturas de tela.

Como rodar: com o servidor do `pnpm build` no ar (veja e2e-envido-pontos-pr51.py),
  BASE_URL=http://localhost:3100 BROWSER=chromium SHOTS=/tmp python3 scripts/e2e-envido-aviso-online-pr51.py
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


SHOW = """({ dark, winnerName, p1, p2, state }) => {
  darkMode = dark; applyTheme();
  sioRoom = 'SALA1';
  sioGameState = { myRole: 'p2', myName: 'Teste', opponentName: 'Fulano', roomCode: 'SALA1', phase: 'playing', myHand: [], table: [], ...state };
  showOnlineEnvidoResult({ accepted: true, winnerName, points: 2, envidoPoints: { p1, p2 } });
}"""

CONTRAST = """() => {
  const rgba = s => s.match(/[\\d.]+/g).map(Number);
  const lum = c => { const [r, g, b] = c.slice(0, 3).map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const bgOf = el => { for (let e = el; e; e = e.parentElement) { const c = rgba(getComputedStyle(e).backgroundColor);
    if (c.length < 4 || c[3] > 0.99) return c; } return [255, 255, 255]; };
  const all = [['.pts-head', 0], ['.sh-ttl', 0], ['.sh-stakes', 0], ['.sh-stakes strong', 0], ['.sh-stakes strong', 1], ['.sh-sub', 0]];
  return all.map(([sel, nth]) => {
    const el = document.querySelectorAll('#m-online-envido-result ' + sel)[nth];
    const label = nth ? sel + ' #2' : sel;
    if (!el) return { el: label, ratio: 0 };
    const fg = rgba(getComputedStyle(el).color), bg = bgOf(el);
    const [a, b] = [lum(fg), lum(bg)].sort((x, y) => y - x);
    return { el: label, text: el.textContent.trim(), color: getComputedStyle(el).color, background: 'rgb(' + bg.slice(0, 3).join(',') + ')',
      ratio: Math.round(((a + 0.05) / (b + 0.05)) * 100) / 100 };
  });
}"""


def tie_scenarios(browser, dark):
    """P3-51-05: empate 30 x 30 com os dois jogadores de nomes iguais: quem é mão (handMano) ganha, para p1 e p2."""
    theme = "escuro" if dark else "claro"
    context = browser.new_context(viewport={"width": 393, "height": 852}, device_scale_factor=2,
                                  **({} if BROWSER == "firefox" else {"is_mobile": True, "has_touch": True}))
    context.add_init_script("localStorage.setItem('truco_ob_done','1');")
    page = context.new_page()
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.route("https://fonts.**", lambda route: route.abort())
    page.goto(BASE, wait_until="domcontentloaded")
    page.wait_for_function("() => typeof showOnlineEnvidoResult === 'function'")
    page.wait_for_timeout(800)
    page.evaluate("() => closeModal('m-auth')")
    for role, mano, want in [("p2", "p2", "Você ganhou o Envido!"), ("p2", "p1", "Você perdeu o Envido"),
                             ("p1", "p1", "Você ganhou o Envido!"), ("p1", "p2", "Você perdeu o Envido")]:
        page.evaluate(SHOW, {"dark": dark, "winnerName": "Teste", "p1": 30, "p2": 30,
                             "state": {"myRole": role, "handMano": mano, "myName": "Teste", "opponentName": "Teste"}})
        page.wait_for_timeout(300)
        text = page.evaluate("() => document.getElementById('m-online-envido-result').innerText")
        check(f"{theme}: empate 30 x 30, nomes iguais, você é {role} e a mão é {mano}: '{want}'", want in text, text)
    # Sem handMano e com nomes iguais: nada de manchete (não adivinha).
    page.evaluate(SHOW, {"dark": dark, "winnerName": "Teste", "p1": 30, "p2": 30,
                         "state": {"myRole": "p2", "handMano": None, "myName": "Teste", "opponentName": "Teste"}})
    page.wait_for_timeout(300)
    text = page.evaluate("() => document.getElementById('m-online-envido-result').innerText")
    check(f"{theme}: empate, nomes iguais e sem handMano: sem manchete", "Você ganhou" not in text and "Você perdeu" not in text, text)
    check(f"{theme}: sem erros na página (empate)", not errors, errors)
    context.close()


def main():
    with sync_playwright() as p:
        browser = getattr(p, BROWSER).launch(**({"executable_path": CHROME} if BROWSER == "chromium" and CHROME else {}))
        for dark in (False, True):
            theme = "escuro" if dark else "claro"
            for you_win in (True, False):
                result = "ganhou" if you_win else "perdeu"
                tag = f"{theme}/{result}"
                errors = []
                context = browser.new_context(viewport={"width": 393, "height": 852}, device_scale_factor=2,
                                              **({} if BROWSER == "firefox" else {"is_mobile": True, "has_touch": True}))
                context.add_init_script("localStorage.setItem('truco_ob_done','1');")
                page = context.new_page()
                page.on("pageerror", lambda error: errors.append(str(error)))
                page.route("https://fonts.**", lambda route: route.abort())
                page.goto(BASE, wait_until="domcontentloaded")
                page.wait_for_function("() => typeof showOnlineEnvidoResult === 'function'")
                page.wait_for_timeout(800)
                page.evaluate("() => closeModal('m-auth')")
                # Tu és p2. Ganhas com 33 contra 27; perdes com 27 contra 33.
                page.evaluate(SHOW, {"dark": dark, "winnerName": "Teste" if you_win else "Fulano",
                                     "p1": 27 if you_win else 33, "p2": 33 if you_win else 27})
                page.wait_for_timeout(900)
                text = page.evaluate("() => document.getElementById('m-online-envido-result').innerText")
                want = "Você ganhou o Envido!" if you_win else "Você perdeu o Envido"
                check(f"{tag}: o aviso diz '{want}'", want in text, text)
                check(f"{tag}: continuam os pontos dos dois e o vencedor", "Tu:" in text and "ganhou 2 pontos" in text, text)
                strongs = page.evaluate("() => [...document.querySelectorAll('#m-online-envido-result .sh-stakes strong')].map(e => e.textContent)")
                check(f"{tag}: os dois números (strong) estão no aviso: {strongs}", strongs == (["33", "27"] if you_win else ["27", "33"]), strongs)
                rows = page.evaluate(CONTRAST)
                check(f"{tag}: medidos 6 textos do aviso, os dois números (strong) um a um", len(rows) == 6 and all(r["ratio"] > 0 for r in rows), rows)
                for row in rows:
                    print(f"     {row['el']}: {row.get('text', '')!r} {row.get('color', '')} sobre {row.get('background', '')} = {row['ratio']}:1")
                    check(f"{tag}: contraste de {row['el']} >= 4,5:1", row["ratio"] >= 4.5, row)
                path = os.path.join(SHOTS, f"pr51-online-{BROWSER}-{theme}-{result}.png")
                page.screenshot(path=path)
                print("     captura:", path)
                check(f"{tag}: sem erros na página", not errors, errors)
                context.close()
        for dark in (False, True):
            tie_scenarios(browser, dark)
        browser.close()
    print(f"\n{len(FAILS)} FALHA(S)" + (": " + "; ".join(FAILS) if FAILS else ""))
    sys.exit(1 if FAILS else 0)


if __name__ == "__main__":
    main()
