#!/usr/bin/env python3
"""
Rodada 4 do PR #23 em Chromium, Firefox ou WebKit (a escolha vem de BROWSER), com o servidor e o
MySQL reais: os mesmos dois cenários dos scripts Node, para ver o jogo completo carregado em cada
motor de navegador.

  P3-23-22  salvamento local da partida contra a máquina (defeito ANTIGO da main; não corrigido por
            decisão do Will): nada é gravado em `truco_save`, e a causa é `G` não declarado.
  P3-23-23  presença do adversário reconstruída pelo estado: B cai, A vê a faixa pelo evento ao vivo,
            A recarrega a página (perde o evento) e a faixa volta pelo estado, com o tempo que falta;
            quando B volta a faixa some.

Uso (a imagem oficial do Playwright traz os três navegadores):
  docker run --rm --network host -e BROWSER=firefox -e BASE_URL=http://localhost:3001 \
    -v "$PWD/scripts:/s" mcr.microsoft.com/playwright/python:v1.65.3-noble \
    bash -c "pip install -q playwright && python /s/e2e-rodada4-navegadores.py"
Sai com 1 se alguma verificação falhar.
"""
import os
import re
import sys
import time
from playwright.sync_api import sync_playwright

BASE_URL = os.environ.get("BASE_URL", "http://localhost:3001")
BROWSER = os.environ.get("BROWSER", "chromium")
results = []
js_errors = []


def check(name, ok, detail=""):
    results.append((name, bool(ok)))
    print(f"{'PASSOU' if ok else 'FALHOU'}  {name}{' — ' + str(detail) if detail else ''}", flush=True)


def new_page(browser, label, dialog="accept"):
    context = browser.new_context(viewport={"width": 390, "height": 844})
    page = context.new_page()
    page.on("pageerror", lambda e: js_errors.append(f"{label}: {e}"))
    page.on("dialog", lambda d: d.accept() if dialog == "accept" else d.dismiss())
    page.goto(BASE_URL, wait_until="networkidle")
    page.wait_for_function("() => typeof window.trpcMutation === 'function' && typeof window.saveLocalUser === 'function'")
    page.evaluate("() => localStorage.setItem('truco_ob_done', '1')")
    return context, page


def register(page, prefix):
    tag = format(int(time.time() * 1000), "x") + format(os.getpid(), "x")
    return page.evaluate(
        """async ({prefix, tag}) => {
            const res = await window.trpcMutation('localAuth.register', { name: `${prefix} ${tag.slice(-4)}`, email: `${prefix.toLowerCase()}-${tag}@teste.local`, password: 'senha-de-teste-123' });
            window.saveLocalUser(res.user);
            return res.user;
        }""",
        {"prefix": prefix, "tag": tag},
    )


def banner(page):
    return page.evaluate(
        """() => { const el = document.getElementById('sio-conn-banner');
                  return { shown: !!el && el.style.display !== 'none', text: el ? el.textContent : '', presence: window._ogOpponentPresence }; }"""
    )


def seconds(text):
    m = re.search(r"(\d+)s", text or "")
    return int(m.group(1)) if m else None


def salvamento_local(browser):
    print(f"\n== P3-23-22 salvamento local ({BROWSER}) ==", flush=True)
    context, page = new_page(browser, "save", dialog="dismiss")
    register(page, "Salva")
    page.reload(wait_until="networkidle")
    page.wait_for_function("() => typeof startGame === 'function' && !!window.localUser")
    fn = page.evaluate("() => saveGameState.toString().replace(/\\s+/g, '')")
    check("saveGameState é o texto de sempre (grava {G,ts})", "JSON.stringify({G,ts:Date.now()})" in fn, fn[:120])
    page.evaluate("() => { localStorage.removeItem('truco_save'); startGame(CHARS[1]); }")
    page.wait_for_function("() => TT_G && TT_G.pHand && TT_G.pHand.length === 3")
    page.wait_for_timeout(600)
    after_start = page.evaluate("() => ({ save: localStorage.getItem('truco_save'), phase: TT_G.phase, hand: TT_G.pHand.length })")
    check("partida começou, o salvamento agendado rodou e truco_save NÃO existe", after_start["save"] is None and after_start["phase"] == "playing", after_start)
    try:
        page.wait_for_function("() => TT_G.turn === 'hu' && TT_G.phase === 'playing' && TT_G.pHand.length === 3", timeout=15000)
    except Exception:
        pass
    played = page.evaluate("() => { if (TT_G.turn !== 'hu' || !TT_G.pHand.length) return false; humanPlay(0); return true; }")
    page.wait_for_timeout(1500)
    after_play = page.evaluate("() => ({ save: localStorage.getItem('truco_save'), hand: TT_G.pHand.length })")
    check("depois de uma carta jogada truco_save continua inexistente", played and after_play["save"] is None and after_play["hand"] <= 2, after_play)
    cause = page.evaluate(
        """() => { let thrown = null; try { JSON.stringify({ G, ts: 1 }); } catch (e) { thrown = `${e.name}: ${e.message}`; }
                   saveGameState(); return { typeofG: typeof G, thrown, save: localStorage.getItem('truco_save') }; }"""
    )
    check("causa: G não existe (ReferenceError engolido)", cause["typeofG"] == "undefined" and cause["thrown"] and "ReferenceError" in cause["thrown"] and cause["save"] is None, cause)
    page.reload(wait_until="networkidle")
    page.wait_for_function("() => typeof checkSavedGame === 'function'")
    restored = page.evaluate("() => ({ found: checkSavedGame(), save: localStorage.getItem('truco_save') })")
    check("ao recarregar, checkSavedGame() não acha partida", restored["found"] is False and restored["save"] is None, restored)
    context.close()


def presenca(browser):
    print(f"\n== P3-23-23 presença do adversário ({BROWSER}) ==", flush=True)
    ctx_a, a = new_page(browser, "A")
    ctx_b, b = new_page(browser, "B")
    register(a, "PresA")
    register(b, "PresB")
    for p in (a, b):
        p.evaluate("() => { ensureSocket(); }")
        p.wait_for_function("() => sioAuthenticated", timeout=15000)
    a.evaluate("() => { openOnlineLobby(); socketCreateRoom(); }")
    a.wait_for_function("() => !!sioRoom", timeout=15000)
    code = a.evaluate("() => sioRoom")
    b.evaluate("(code) => { openOnlineLobby(); document.getElementById('sio-join-code').value = code; socketJoinRoom(); }", code)
    for p in (a, b):
        p.wait_for_function("() => sioGameState && sioGameState.myHand && sioGameState.myHand.length === 3", timeout=15000)
    calm = banner(a)
    check("os dois presentes: sem faixa de ausência e presença online", "Aguardando reconexão" not in calm["text"] and calm["presence"] == "online", calm)
    b.evaluate("() => { sio.disconnect(); }")
    a.wait_for_function("() => window._ogOpponentPresence === 'reconnecting'", timeout=15000)
    live = banner(a)
    check("aviso ao vivo: A vê 'desconectou. Aguardando reconexão' com a contagem", live["shown"] and re.search(r"desconectou\. Aguardando reconexão\.\.\. \d+s", live["text"]) and seconds(live["text"]) <= 30, live)
    a.reload(wait_until="networkidle")
    a.wait_for_function("() => sioRoom && sioGameState && sioGameState.myHand && sioGameState.myHand.length === 3", timeout=20000)
    try:
        a.wait_for_function("() => window._ogOpponentPresence === 'reconnecting'", timeout=15000)
        a.wait_for_function("() => { const el = document.getElementById('sio-conn-banner'); return !!el && el.style.display !== 'none' && /Aguardando reconexão/.test(el.textContent); }", timeout=8000)
    except Exception:
        pass
    rebuilt = banner(a)
    check("A recarregou (perdeu o evento ao vivo): faixa e presença voltam pelo estado, com o tempo que falta",
          rebuilt["shown"] and rebuilt["presence"] == "reconnecting" and re.search(r"Aguardando reconexão\.\.\. \d+s", rebuilt["text"]) and seconds(rebuilt["text"]) <= 30, rebuilt)
    a.wait_for_timeout(2600)
    later = banner(a)
    check("a contagem anda (não reinicia a cada estado)", later["presence"] == "reconnecting" and seconds(later["text"]) is not None and seconds(rebuilt["text"]) is not None and seconds(later["text"]) < seconds(rebuilt["text"]), f"{seconds(rebuilt['text'])}s → {seconds(later['text'])}s")
    b.evaluate("() => { ensureSocket(); }")
    b.wait_for_function("() => sio && sio.connected && sioAuthenticated", timeout=20000)
    b.evaluate("() => { tryRejoinGame(); }")
    try:
        a.wait_for_function("() => window._ogOpponentPresence === 'online'", timeout=15000)
    except Exception:
        pass
    a.wait_for_timeout(1500)
    back = banner(a)
    check("B voltou: a faixa de ausência some e a presença volta a online", back["presence"] == "online" and "Aguardando reconexão" not in back["text"], back)
    b_state = banner(b)
    check("B (quem voltou) não vê faixa de ausência do adversário", "Aguardando reconexão" not in b_state["text"] and b_state["presence"] == "online", b_state)
    check("a partida segue ativa nos dois (sem W.O.)", a.evaluate("() => sioGameActive && sioGameState.phase !== 'game_over'") and b.evaluate("() => sioGameActive"))
    ctx_a.close()
    ctx_b.close()


with sync_playwright() as p:
    engine = getattr(p, BROWSER)
    browser = engine.launch()
    print(f"navegador: {BROWSER} {browser.version}", flush=True)
    salvamento_local(browser)
    presenca(browser)
    check("nenhum erro de JavaScript não tratado", not js_errors, " | ".join(js_errors))
    browser.close()

failed = [n for n, ok in results if not ok]
print(f"\n{len(results) - len(failed)}/{len(results)} verificações passaram ({BROWSER})")
sys.exit(1 if failed else 0)
