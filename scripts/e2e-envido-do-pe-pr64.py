"""PR #64, rodada 2: o pé pede Envido depois da carta do mão, num navegador de verdade (regra do Will, 14/12).

Online 1x1 (dois navegadores, Mesa Presencial, mãos combinadas sem Flor: p1 = 7-Copas, 6-Copas, 4-Ouros, envido 33;
p2 = 5-Espadas, 12-Copas, 1-Bastos, envido 5):
  E1) mão p1 joga o 7-Copas. O pé (p2), na vez dele, vê Envido e "Correr perde 1"; o mão, que já jogou, vê só
      "Correr perde 1" (não abre canto). O pé pede Envido; o painel do mão mostra 33 (conta a carta jogada); Quero:
      p1 leva 2, a vez volta ao pé com a carta do mão na mesa. O pé corre (1). No fim da mão, as cartas mostradas do
      p1 são 6-Copas e 7-Copas (a mão original, com a carta jogada: P2-064-01), nos dois navegadores.
  E2) mão p2 joga o 12-Copas. O pé (p1) pede Envido; o mão, que já jogou, sobe para Real Envido (responder e aumentar
      continua permitido: P2-064-03); o pé aceita: p1 leva 5 e a vez volta ao pé.
  E3) mão p1 joga o 7-Copas. O pé pede Envido; o mão recarrega a página no meio da negociação; o painel volta com 33;
      Não quero: p2 leva 1 e a vez volta ao pé, nos dois navegadores.
Contra a máquina (cliques de verdade):
  M1) a máquina é mão e joga; o jogador vê Envido e "Correr perde 1", pede Envido, a máquina (envido 0) diz Não quero:
      o jogador leva 1, a vez volta a ele com a carta da máquina na mesa, e o Envido some da barra.
  M2) o jogador é mão e joga; a máquina (pé, envido 33) canta Real Envido depois da carta dele; o jogador diz Quero:
      a máquina leva 3 e depois joga a carta dela.
  M3) o jogador é mão e joga; a máquina (pé) tem Flor e canta depois da carta dele: leva 3 e depois joga.

Como rodar (banco descartável, servidor com mãos combinadas):
  pnpm build && node scripts/servidor-baralho-e2e.mjs
  E2E_DECK_ORDER="$(python3 scripts/e2e-envido-do-pe-pr64.py --deck)" NODE_ENV=production PORT=3100 \\
    DATABASE_URL=mysql://… JWT_SECRET=… VAPID_PUBLIC_KEY=… node dist/index-e2e.js &
  BASE_URL=http://localhost:3100 CHROMIUM_PATH=… SHOTS=/tmp python3 scripts/e2e-envido-do-pe-pr64.py
"""
import json
import os
import sys
import uuid

from playwright.sync_api import expect, sync_playwright

BASE = os.environ.get("BASE_URL", "http://localhost:3100").rstrip("/")
CHROME = os.environ.get("CHROMIUM_PATH")
SHOTS = os.environ.get("SHOTS", "/tmp")
TIMEOUT = 15_000
HANDS = [["7-Copas", "6-Copas", "4-Ouros"], ["5-Espadas", "12-Copas", "1-Bastos"]]
FAILS = []

STATE = """() => { const s = window.sioGameState; return s ? {role: s.myRole, phase: s.phase, turn: s.turn,
  mano: s.handMano, score: s.score, foldPoints: s.foldPoints, table: (s.table || []).length, canEnvido: !!s.canEnvido,
  showdown: (s.showdown || []).map(e => ({player: e.player, kind: e.kind, points: e.points,
    cards: (e.cards || []).map(c => c.id).sort()}))} : null; }"""
BAR = "() => [...document.querySelectorAll('#og-actions button')].map(b => b.innerText.replace(/\\s+/g, ' ').trim())"
SIDE = "() => [...document.querySelectorAll('#sbtns button')].map(b => b.innerText.replace(/\\s+/g, ' ').trim())"


def check(label, ok, detail=""):
    print(("OK   " if ok else "FALHA") + " " + label + ("" if ok else f" :: {detail}"), flush=True)
    if not ok:
        FAILS.append(label)


def open_player(browser, seat, errors):
    context = browser.new_context(viewport={"width": 393, "height": 852}, is_mobile=True, has_touch=True,
                                  permissions=["clipboard-read", "clipboard-write"],
                                  extra_http_headers={"X-Forwarded-Proto": "https", "X-Forwarded-For": f"10.64.0.{seat}"})
    response = context.request.post(BASE + "/api/trpc/localAuth.register", data={"json": {
        "name": f"Envido {seat}", "email": f"{uuid.uuid4().hex}@test.local",
        "password": "senha-123456", "city": "Santo Ângelo", "state": "RS"}})
    assert response.ok, f"cadastro do assento {seat}: HTTP {response.status}"
    page = context.new_page()
    page.set_default_timeout(TIMEOUT)
    page.on("pageerror", lambda error: errors.append(f"p{seat}: {error}"))
    page.route("https://fonts.**", lambda route: route.abort())
    page.goto(BASE, wait_until="domcontentloaded")
    page.wait_for_function("window.localUser?.id && window.sioAuthenticated")
    page.get_by_role("button", name="Abrir Mesa Presencial").click()
    return page


def wait_hand(pages, mano):
    for page in pages:
        page.wait_for_function(f"window.sioGameState?.phase === 'playing' && window.sioGameState.handMano === '{mano}'"
                               " && (window.sioGameState.table || []).length === 0", timeout=TIMEOUT * 2)
        page.wait_for_timeout(400)


def wait_turn(pages, turn, table):
    for page in pages:
        page.wait_for_function(f"window.sioGameState?.phase === 'playing' && window.sioGameState.turn === '{turn}'"
                               f" && (window.sioGameState.table || []).length === {table}", timeout=TIMEOUT)
        page.wait_for_timeout(400)


def bar(page):
    return page.evaluate(BAR)


def state(page):
    return page.evaluate(STATE)


def play(page, title):
    page.locator(f'#og-my-hand .hc[title="{title}"]').click()


def ask_envido(page, label):
    page.locator("#og-actions .sb-envido").click()
    page.locator("#m-online-envido-pick").get_by_role("button", name=label, exact=True).click()


def wait_score(pages, role, value):
    for page in pages:
        page.wait_for_function(f"window.sioGameState?.score?.{role} === {value}", timeout=TIMEOUT)


def online(browser):
    errors = []
    host, guest = pages = [open_player(browser, seat, errors) for seat in (1, 2)]
    host.locator("#in-person-mode").select_option("1v1")
    host.get_by_role("button", name="Criar Mesa Presencial").click()
    host.get_by_role("button", name="Copiar convite").click()
    guest.locator("#in-person-invite-input").fill(host.evaluate("navigator.clipboard.readText()"))
    guest.locator('[onclick="joinInPersonFromInput()"]').click()
    for page in pages:
        expect(page.locator("#og-my-hand .hc:visible")).to_have_count(3)
    by_role = {page.evaluate(STATE)["role"]: page for page in pages}
    p1, p2 = by_role["p1"], by_role["p2"]
    check("online: mesa 1x1 aberta, p1 é mão e tem a vez", state(p1)["mano"] == "p1" and state(p1)["turn"] == "p1", state(p1))

    # E1: mão p1 joga o 7-Copas; o pé pede Envido; Quero; p1 ganha com 33 (a carta jogada conta) e mostra 6 e 7 de Copas.
    wait_hand(pages, "p1")
    pe_bar = bar(p2)
    check("E1: antes da 1ª carta, o pé fora da vez vê só 'Correr perde 2' (correr não muda)", pe_bar == ["Correr perde 2"], pe_bar)
    play(p1, "7 de Copas")
    wait_turn(pages, "p2", 1)
    pe_bar, mao_bar = bar(p2), bar(p1)
    check("E1: depois da carta do mão, o pé (na vez) vê Envido e 'Correr perde 1'",
          any(b.startswith("Envido") for b in pe_bar) and "Correr perde 1" in pe_bar, pe_bar)
    check("E1: o mão, que já jogou, vê só 'Correr perde 1' (não abre canto)", mao_bar == ["Correr perde 1"], mao_bar)
    check("E1: canEnvido do servidor: pé sim, mão não", state(p2)["canEnvido"] is True and state(p1)["canEnvido"] is False,
          [state(p2)["canEnvido"], state(p1)["canEnvido"]])
    p2.screenshot(path=os.path.join(SHOTS, "pr64-online-pe-ve-envido.png"))
    before = state(p1)["score"]
    ask_envido(p2, "Envido")
    panel = p1.locator("#m-online-envido")
    expect(panel).to_be_visible()
    text = panel.inner_text()
    check("E1: o painel do mão mostra 'Seus pontos de envido: 33' (conta a carta já jogada)", "Seus pontos de envido: 33" in text, text)
    p1.screenshot(path=os.path.join(SHOTS, "pr64-online-mao-responde.png"))
    panel.locator(".mb-yes").click()
    wait_score(pages, "p1", before["p1"] + 2)
    wait_turn(pages, "p2", 1)
    check("E1: Quero: p1 levou 2 e a vez voltou ao pé com a carta do mão na mesa (nos dois navegadores)",
          all(state(page)["score"] == {"p1": before["p1"] + 2, "p2": before["p2"]} and state(page)["turn"] == "p2"
              and state(page)["table"] == 1 for page in pages), [state(page) for page in pages])
    pe_bar = bar(p2)
    check("E1: com o Envido resolvido, o pé não vê mais Envido", not any(b.startswith("Envido") for b in pe_bar), pe_bar)
    p2.locator("#og-actions .sb-fold").click()
    for page in pages:
        page.wait_for_selector('#m-online-showdown [data-showdown="p1"]', timeout=TIMEOUT)
    shown = [state(page)["showdown"] for page in pages]
    want = [{"player": "p1", "kind": "envido", "points": 33, "cards": ["6-Copas", "7-Copas"]}]
    check("E1: fim da mão: as cartas mostradas do p1 são 6 e 7 de Copas (mão original, P2-064-01), nos dois navegadores",
          all(s == want for s in shown), shown)
    cards_on_screen = p2.locator('#m-online-showdown [data-showdown="p1"] .tc').count()
    check("E1: o adversário vê as duas cartas na tela", cards_on_screen == 2, cards_on_screen)
    p2.screenshot(path=os.path.join(SHOTS, "pr64-online-cartas-mostradas.png"))
    check("E1: o pé correu depois do Envido e p1 levou mais 1", state(p2)["score"] == {"p1": before["p1"] + 3, "p2": before["p2"]},
          state(p2))

    # E2: mão p2 joga; o pé (p1) pede Envido; o mão, que já jogou, sobe para Real Envido; o pé aceita: p1 leva 5.
    wait_hand(pages, "p2")
    play(p2, "12 de Copas")
    wait_turn(pages, "p1", 1)
    pe_bar = bar(p1)
    check("E2: o outro sentido: p1 (pé) vê Envido depois da carta do mão", any(b.startswith("Envido") for b in pe_bar), pe_bar)
    before = state(p1)["score"]
    ask_envido(p1, "Envido")
    panel = p2.locator("#m-online-envido")
    expect(panel).to_be_visible()
    raise_btn = panel.get_by_role("button", name="Real Envido", exact=True)
    check("E2: o mão que já jogou pode subir (Real Envido no painel)", raise_btn.count() == 1, panel.inner_text())
    raise_btn.click()
    panel = p1.locator("#m-online-envido")
    expect(panel).to_be_visible()
    expect(panel.locator(".sh-ttl")).to_have_text("Real Envido")
    panel.locator(".mb-yes").click()
    wait_score(pages, "p1", before["p1"] + 5)
    wait_turn(pages, "p1", 1)
    check("E2: Quero ao Real Envido: p1 levou 5 (2+3) e a vez voltou ao pé (nos dois navegadores)",
          all(state(page)["score"] == {"p1": before["p1"] + 5, "p2": before["p2"]} and state(page)["turn"] == "p1"
              for page in pages), [state(page) for page in pages])
    p1.locator("#og-actions .sb-fold").click()
    wait_score(pages, "p2", before["p2"] + 1)

    # E3: mão p1 joga; o pé pede Envido; o mão recarrega a página no meio da negociação e responde Não quero.
    wait_hand(pages, "p1")
    play(p1, "7 de Copas")
    wait_turn(pages, "p2", 1)
    before = state(p1)["score"]
    ask_envido(p2, "Envido")
    expect(p1.locator("#m-online-envido")).to_be_visible()
    p1.reload(wait_until="domcontentloaded")
    p1.wait_for_function("window.sioGameState?.roomCode && window.sioAuthenticated && window.sioGameState.phase === 'envido_neg'",
                         timeout=TIMEOUT * 2)
    panel = p1.locator("#m-online-envido")
    expect(panel).to_be_visible(timeout=TIMEOUT)
    text = panel.inner_text()
    check("E3: depois de recarregar, o painel do Envido volta para o mão com 33 pontos", "Seus pontos de envido: 33" in text, text)
    p1.screenshot(path=os.path.join(SHOTS, "pr64-online-reconexao.png"))
    panel.locator(".mb-no").click()
    wait_score(pages, "p2", before["p2"] + 1)
    wait_turn(pages, "p2", 1)
    check("E3: Não quero: p2 levou 1 e a vez voltou ao pé (nos dois navegadores)",
          all(state(page)["score"] == {"p1": before["p1"], "p2": before["p2"] + 1} and state(page)["turn"] == "p2"
              for page in pages), [state(page) for page in pages])

    relevant = [e for e in errors if "ResizeObserver" not in e]
    check("online: sem erros nas páginas", not relevant, relevant)
    for page in pages:
        page.context.close()


def machine_page(browser, errors):
    context = browser.new_context(viewport={"width": 393, "height": 852}, is_mobile=True, has_touch=True)
    context.add_init_script("localStorage.setItem('truco_ob_done','1'); localStorage.removeItem('truco_save');")
    page = context.new_page()
    page.set_default_timeout(TIMEOUT)
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.on("dialog", lambda dialog: dialog.accept())
    page.route("https://fonts.**", lambda route: route.abort())
    page.goto(BASE, wait_until="domcontentloaded")
    page.wait_for_function("() => typeof startGame === 'function' && typeof CHARS !== 'undefined'")
    page.wait_for_timeout(800)
    page.evaluate("""() => { localStorage.removeItem('truco_hist'); closeModal('m-auth');
      localStorage.setItem('truco_local_user', JSON.stringify({id: 990064, name: 'Teste', email: 'teste@exemplo.invalid'}));
      startGame(CHARS[0]); }""")
    page.wait_for_function("() => TT_G && TT_G.pHand && TT_G.pHand.length === 3 && document.getElementById('game').classList.contains('on')")
    page.wait_for_timeout(1500)
    return page


# Distribui uma mão nova com o mão e as cartas escolhidas. aiEnv: os pontos de envido que a máquina usa para decidir
# (0 para ela nunca pedir nem aceitar Envido).
DEAL = """({mano, ai, hu, aiEnv}) => {
  CFG.speed = 3;
  for (let i = 0; i < 40; i++) { TT_G.mano = mano; deal(); if (!TT_G.hFlor.hu && !TT_G.hFlor.ai) break; }
  const deck = makeDeck(), card = id => ({ ...deck.find(c => c.id === id) });
  TT_G.aiHand = ai.map(card); TT_G.dealt.ai = [...TT_G.aiHand];
  TT_G.pHand = hu.map(card); TT_G.dealt.hu = [...TT_G.pHand];
  const pc = calcEnvido(TT_G.pHand), ac = calcEnvido(TT_G.aiHand);
  TT_G.envPts = { hu: pc.pts, ai: aiEnv }; TT_G.hFlor = { hu: pc.hasFlor, ai: ac.hasFlor }; TT_G.bluffing = false;
  renderAll();
  return { mano: TT_G.handMano, turn: TT_G.turn, score: { ...TT_G.score }, handNo: TT_G.handNo };
}"""
WEAK_AI = ["4-Copas", "5-Ouros", "6-Bastos"]


def machine(browser):
    errors = []
    page = machine_page(browser, errors)
    side = lambda: page.evaluate(SIDE)
    score = lambda: page.evaluate("() => ({ ...TT_G.score })")

    # M1: a máquina é mão e joga; o jogador pede Envido depois da carta dela; ela diz Não quero.
    start = page.evaluate(DEAL, {"mano": "ai", "ai": WEAK_AI, "hu": ["1-Espadas", "7-Espadas", "3-Copas"], "aiEnv": 0})
    page.wait_for_function("() => TT_G.pfirst.ai && TT_G.turn === 'hu' && TT_G.phase === 'playing'", timeout=TIMEOUT)
    page.wait_for_timeout(400)
    bar_now = side()
    check("M1: depois da carta da máquina, o jogador vê Envido e 'Correr perde 1'",
          any(b.startswith("Envido") for b in bar_now) and "Correr perde 1" in bar_now, bar_now)
    check("M1: canHumanEnvido() é verdadeiro", page.evaluate("() => canHumanEnvido()") is True)
    page.screenshot(path=os.path.join(SHOTS, "pr64-maquina-envido-depois-da-carta.png"))
    page.locator("#sbtns .sb-envido").click()
    page.locator("#mep-btns .mb-raise").first.click()
    page.wait_for_function("() => !!TT_G.envRes && TT_G.phase === 'playing'", timeout=TIMEOUT)
    page.wait_for_timeout(400)
    after = page.evaluate("() => ({ score: { ...TT_G.score }, turn: TT_G.turn, table: TT_G.table.map(t => t.player) })")
    check("M1: a máquina disse Não quero: o jogador levou 1 e a vez voltou a ele, com a carta dela na mesa",
          after["score"] == {"hu": start["score"]["hu"] + 1, "ai": start["score"]["ai"]} and after["turn"] == "hu"
          and after["table"] == ["ai"], after)
    bar_now = side()
    check("M1: com o Envido resolvido, a barra não oferece mais Envido", not any(b.startswith("Envido") for b in bar_now), bar_now)
    page.locator("#p-hand .hc").first.click()
    page.wait_for_function("() => TT_G.rw.length === 1", timeout=TIMEOUT)
    check("M1: o jogador jogou e a 1ª vaza fechou", True)

    # M2: o jogador é mão e joga; a máquina (pé, envido 33) canta Real Envido depois da carta dele; Quero.
    start = page.evaluate(DEAL, {"mano": "hu", "ai": ["7-Copas", "6-Copas", "1-Bastos"], "hu": ["4-Ouros", "5-Espadas", "12-Bastos"],
                                 "aiEnv": 33})
    page.wait_for_function("() => TT_G.turn === 'hu' && TT_G.phase === 'playing'", timeout=TIMEOUT)
    page.locator("#p-hand .hc").first.click()
    page.wait_for_function("() => TT_G.phase === 'envido_neg' && TT_G.envChal === 'ai'", timeout=TIMEOUT)
    page.wait_for_timeout(400)
    title = page.locator("#me-ttl").inner_text()
    check("M2: a máquina, pé, cantou Real Envido depois da carta do jogador", title.startswith("Real Envido"), title)
    page.screenshot(path=os.path.join(SHOTS, "pr64-maquina-pe-canta.png"))
    page.locator("#me-btns .mb-yes").click()
    page.wait_for_function("() => !!TT_G.envRes", timeout=TIMEOUT)
    check("M2: Quero: a máquina (33 contra 5) levou 3", score() == {"hu": start["score"]["hu"], "ai": start["score"]["ai"] + 3}, score())
    page.wait_for_function("() => TT_G.pfirst.ai", timeout=TIMEOUT)
    check("M2: depois do Envido, a máquina jogou a carta dela", True)

    # M3: o jogador é mão e joga; a máquina (pé) tem Flor e canta depois da carta dele.
    start = page.evaluate(DEAL, {"mano": "hu", "ai": ["7-Copas", "6-Copas", "1-Copas"], "hu": ["4-Ouros", "5-Espadas", "12-Bastos"],
                                 "aiEnv": 0})
    page.wait_for_function("() => TT_G.turn === 'hu' && TT_G.phase === 'playing'", timeout=TIMEOUT)
    page.locator("#p-hand .hc").first.click()
    page.wait_for_function(f"() => TT_G.score.ai === {start['score']['ai'] + 3}", timeout=TIMEOUT)
    check("M3: a máquina, pé, cantou a Flor depois da carta do jogador e levou 3", True)
    page.wait_for_function("() => TT_G.pfirst.ai", timeout=TIMEOUT)
    check("M3: depois da Flor, a máquina jogou a carta dela", True)

    check("máquina: sem erros na página", not errors, errors)
    page.context.close()


def main():
    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path=CHROME or None, args=["--no-sandbox"])
        print("navegador: chromium", browser.version, flush=True)
        if os.environ.get("ONLY") != "maquina":
            online(browser)
        if os.environ.get("ONLY") != "online":
            machine(browser)
        browser.close()
    print(f"\n{len(FAILS)} FALHA(S)" + (": " + "; ".join(FAILS) if FAILS else ""), flush=True)
    sys.exit(1 if FAILS else 0)


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "--deck":
        print(json.dumps([card for hand in HANDS for card in hand]))
    else:
        main()
