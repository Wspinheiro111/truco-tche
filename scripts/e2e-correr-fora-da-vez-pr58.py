"""PR #58, rodada 3 (P2-058-01, P2-058-03, P3-058-01): correr fora da vez num navegador de verdade.

Online 1x1 (dois navegadores, Mesa Presencial, mãos combinadas sem Flor):
  A1) mão p1, antes da primeira carta: o pé (p2) vê só "Correr · perde 2" na vez do mão; o mão vê Truco, Envido e
      Correr (perde 2). O pé corre fora da vez: o mão leva 2, nos dois navegadores.
  A2) mão p2 (a mão seguinte): agora p1 é o pé e corre fora da vez: p2 leva 2 (o outro sentido).
  A3) mão p1 joga a primeira carta: o pé, na vez dele, vê "perde 1" e ainda vê o Envido (regra do Will de 14/12, PR #64:
      o pé pede Envido até a própria primeira carta); o mão, fora da vez, também vê "Correr · perde 1" e corre: p2 leva 1.
  A4) reconexão antes da primeira carta: o pé recarrega a página e volta a ver "Correr · perde 2" fora da vez.
Contra a máquina (cliques de verdade na barra lateral):
  B1) a máquina é mão e ainda pensa: a barra oferece só "Correr · perde 2"; o jogador corre (confirma o aviso): a
      máquina leva 2 e a jogada que ela tinha agendada não acontece; a mão seguinte sai com o jogador de mão.
  B2) a máquina é mão e joga a primeira carta: na vez do jogador Correr vale 1 e o Envido continua oferecido (regra do
      Will de 14/12, PR #64, que substitui a expectativa da P2-058-03).
  B3) o jogador é mão, joga a primeira carta e corre na vez da máquina: a máquina leva 1.

Como rodar (banco descartável, servidor com mãos combinadas):
  pnpm build && node scripts/servidor-baralho-e2e.mjs
  E2E_DECK_ORDER="$(python3 scripts/e2e-correr-fora-da-vez-pr58.py --deck)" NODE_ENV=production PORT=3100 \\
    DATABASE_URL=mysql://… JWT_SECRET=… VAPID_PUBLIC_KEY=… node dist/index-e2e.js &
  BASE_URL=http://localhost:3100 CHROMIUM_PATH=… SHOTS=/tmp python3 scripts/e2e-correr-fora-da-vez-pr58.py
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
# Sem Flor para ninguém (naipes misturados), para a chance de Envido ficar aberta até a primeira carta.
HANDS = [["7-Copas", "1-Bastos", "4-Ouros"], ["5-Espadas", "12-Copas", "6-Bastos"]]
FAILS = []

STATE = """() => { const s = window.sioGameState; return s ? {role: s.myRole, phase: s.phase, turn: s.turn,
  mano: s.handMano, score: s.score, foldPoints: s.foldPoints, table: (s.table || []).length} : null; }"""
BAR = "() => [...document.querySelectorAll('#og-actions button')].map(b => b.innerText.replace(/\\s+/g, ' ').trim())"
SIDE = "() => [...document.querySelectorAll('#sbtns button')].map(b => b.innerText.replace(/\\s+/g, ' ').trim())"


def check(label, ok, detail=""):
    print(("OK   " if ok else "FALHA") + " " + label + ("" if ok else f" :: {detail}"), flush=True)
    if not ok:
        FAILS.append(label)


def open_player(browser, seat, errors):
    context = browser.new_context(viewport={"width": 393, "height": 852}, is_mobile=True, has_touch=True,
                                  permissions=["clipboard-read", "clipboard-write"],
                                  extra_http_headers={"X-Forwarded-Proto": "https", "X-Forwarded-For": f"10.58.0.{seat}"})
    response = context.request.post(BASE + "/api/trpc/localAuth.register", data={"json": {
        "name": f"Correr {seat}", "email": f"{uuid.uuid4().hex}@test.local",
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
                               " && (window.sioGameState.table || []).length === 0", timeout=TIMEOUT)
        page.wait_for_timeout(400)


def bar(page):
    return page.evaluate(BAR)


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
    check("online: mesa 1x1 aberta, p1 é mão e tem a vez", p1.evaluate(STATE)["mano"] == "p1" and p1.evaluate(STATE)["turn"] == "p1",
          p1.evaluate(STATE))

    # A1: o pé (p2) corre fora da vez, antes de o mão jogar.
    wait_hand(pages, "p1")
    pe_bar, mao_bar = bar(p2), bar(p1)
    check("A1: o pé, fora da vez, vê só 'Correr perde 2'", pe_bar == ["Correr perde 2"], pe_bar)
    check("A1: o mão, na vez, vê Truco, Envido e 'Correr perde 2'",
          any(b.startswith("Truco") for b in mao_bar) and any(b.startswith("Envido") for b in mao_bar) and "Correr perde 2" in mao_bar, mao_bar)
    p2.screenshot(path=os.path.join(SHOTS, "pr58-online-pe-fora-da-vez.png"))
    before = p1.evaluate(STATE)["score"]
    p2.locator("#og-actions .sb-fold").click()
    for page in pages:
        page.wait_for_function(f"window.sioGameState?.score?.p1 === {before['p1'] + 2}", timeout=TIMEOUT)
    check("A1: o pé correu fora da vez e o mão levou 2 (nos dois navegadores)",
          all(page.evaluate(STATE)["score"] == {"p1": before["p1"] + 2, "p2": before["p2"]} for page in pages),
          [page.evaluate(STATE) for page in pages])

    # A2: na mão seguinte p2 é mão; p1 (pé) corre fora da vez.
    wait_hand(pages, "p2")
    pe_bar = bar(p1)
    check("A2: o outro sentido: p1 (pé) fora da vez vê só 'Correr perde 2'", pe_bar == ["Correr perde 2"], pe_bar)
    before = p1.evaluate(STATE)["score"]
    p1.locator("#og-actions .sb-fold").click()
    for page in pages:
        page.wait_for_function(f"window.sioGameState?.score?.p2 === {before['p2'] + 2}", timeout=TIMEOUT)
    check("A2: p1 correu fora da vez e p2 levou 2", p2.evaluate(STATE)["score"] == {"p1": before["p1"], "p2": before["p2"] + 2},
          p2.evaluate(STATE))

    # A4 (antes da A3, com a mesa limpa): reconexão do pé antes da primeira carta.
    wait_hand(pages, "p1")
    p2.reload(wait_until="domcontentloaded")
    p2.wait_for_function("window.sioGameState?.roomCode && window.sioAuthenticated && window.sioGameState.phase === 'playing'",
                         timeout=TIMEOUT * 2)
    p2.wait_for_timeout(800)
    pe_bar = bar(p2)
    check("A4: o pé recarregou a página e continua vendo 'Correr perde 2' fora da vez", pe_bar == ["Correr perde 2"], pe_bar)

    # A3: o mão joga a primeira carta; o Envido some para o pé e correr vale 1; o mão corre fora da vez.
    p1.locator("#og-my-hand .hc:visible").first.click()
    for page in pages:
        page.wait_for_function("window.sioGameState?.turn === 'p2' && (window.sioGameState.table || []).length === 1", timeout=TIMEOUT)
        page.wait_for_timeout(400)
    pe_bar, mao_bar = bar(p2), bar(p1)
    check("A3: depois da carta do mão, o pé ainda vê Envido (PR #64) e Correr vale 1",
          any(b.startswith("Envido") for b in pe_bar) and "Correr perde 1" in pe_bar, pe_bar)
    check("A3: o mão, agora fora da vez, vê só 'Correr perde 1'", mao_bar == ["Correr perde 1"], mao_bar)
    before = p1.evaluate(STATE)["score"]
    p1.locator("#og-actions .sb-fold").click()
    for page in pages:
        page.wait_for_function(f"window.sioGameState?.score?.p2 === {before['p2'] + 1}", timeout=TIMEOUT)
    check("A3: o mão correu fora da vez depois da primeira carta e p2 levou 1",
          p2.evaluate(STATE)["score"] == {"p1": before["p1"], "p2": before["p2"] + 1}, p2.evaluate(STATE))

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
      localStorage.setItem('truco_local_user', JSON.stringify({id: 990058, name: 'Teste', email: 'teste@exemplo.invalid'}));
      startGame(CHARS[0]); }""")
    page.wait_for_function("() => TT_G && TT_G.pHand && TT_G.pHand.length === 3 && document.getElementById('game').classList.contains('on')")
    page.wait_for_timeout(1500)
    return page


# Distribui uma mão nova com o mão escolhido, sem Flor para ninguém, mão fraca e sem Envido para a máquina (para ela
# só jogar carta). A máquina, quando é mão, joga depois de aiDelay(1100) (1,76 s na velocidade lenta).
DEAL = """(mano) => {
  CFG.speed = 3;
  for (let i = 0; i < 40; i++) { TT_G.mano = mano; deal(); if (!TT_G.hFlor.hu && !TT_G.hFlor.ai) break; }
  const deck = makeDeck(), card = id => ({ ...deck.find(c => c.id === id) });
  TT_G.aiHand = ['4-Copas', '5-Ouros', '6-Bastos'].map(card); TT_G.dealt.ai = [...TT_G.aiHand];
  TT_G.pHand = ['1-Espadas', '7-Espadas', '3-Copas'].map(card); TT_G.dealt.hu = [...TT_G.pHand];
  const pc = calcEnvido(TT_G.pHand), ac = calcEnvido(TT_G.aiHand);
  TT_G.envPts = { hu: pc.pts, ai: 0 }; TT_G.hFlor = { hu: pc.hasFlor, ai: ac.hasFlor }; TT_G.bluffing = false;
  renderAll();
  return { mano: TT_G.handMano, turn: TT_G.turn, score: { ...TT_G.score }, handNo: TT_G.handNo };
}"""


def machine(browser):
    errors = []
    page = machine_page(browser, errors)
    side = lambda: page.evaluate(SIDE)

    # B1: a máquina é mão e ainda não jogou: o pé (jogador) corre na vez dela.
    start = page.evaluate(DEAL, "ai")
    check("B1: mão da máquina, vez dela", start["mano"] == "ai" and start["turn"] == "ai", start)
    bar_now = side()
    check("B1: na vez da máquina a barra oferece só 'Correr perde 2'", bar_now == ["Correr perde 2"], bar_now)
    check("B1: a distribuição ainda corre (a barra apareceu durante ela)", page.evaluate("() => dealing()") is True)
    page.screenshot(path=os.path.join(SHOTS, "pr58-maquina-pe-fora-da-vez.png"))
    page.locator("#sbtns .sb-fold").click()
    page.wait_for_function(f"() => TT_G.score.ai === {start['score']['ai'] + 2}", timeout=TIMEOUT)
    check("B1: o jogador correu na vez da máquina e ela levou 2", page.evaluate("() => TT_G.score") ==
          {"hu": start["score"]["hu"], "ai": start["score"]["ai"] + 2}, page.evaluate("() => TT_G.score"))
    page.wait_for_function(f"() => TT_G.handNo === {start['handNo'] + 1} && TT_G.phase === 'playing'", timeout=TIMEOUT)
    page.wait_for_timeout(2500)  # passa o prazo da jogada que a máquina tinha agendado na mão anterior
    after = page.evaluate("() => ({ handNo: TT_G.handNo, mano: TT_G.handMano, table: TT_G.table.length, score: { ...TT_G.score }, rw: TT_G.rw.length })")
    check("B1: a jogada agendada da máquina não aconteceu; a mão seguinte saiu uma vez, com o jogador de mão",
          after["handNo"] == start["handNo"] + 1 and after["mano"] == "hu" and after["table"] == 0 and after["rw"] == 0
          and after["score"] == {"hu": start["score"]["hu"], "ai": start["score"]["ai"] + 2}, after)

    # B2: a máquina é mão e joga a primeira carta; na vez do jogador Correr vale 1 e o Envido segue (PR #64).
    start = page.evaluate(DEAL, "ai")
    page.wait_for_function("() => TT_G.pfirst.ai && TT_G.turn === 'hu' && TT_G.phase === 'playing'", timeout=TIMEOUT)
    page.wait_for_timeout(400)
    bar_now = side()
    check("B2: depois da carta da máquina, o jogador ainda vê Envido (PR #64) e Correr vale 1",
          any(b.startswith("Envido") for b in bar_now) and "Correr perde 1" in bar_now, bar_now)
    check("B2: canHumanEnvido() é verdadeiro (PR #64)", page.evaluate("() => canHumanEnvido()") is True)
    page.locator("#sbtns .sb-fold").click()
    page.wait_for_function(f"() => TT_G.score.ai === {start['score']['ai'] + 1}", timeout=TIMEOUT)
    check("B2: correu depois da carta da máquina: ela levou 1", True)
    page.wait_for_function(f"() => TT_G.handNo === {start['handNo'] + 1} && TT_G.phase === 'playing'", timeout=TIMEOUT)

    # B3: o jogador é mão, joga a primeira carta e corre na vez da máquina.
    start = page.evaluate(DEAL, "hu")
    page.locator("#p-hand .hc").first.click()
    page.wait_for_function("() => TT_G.pfirst.hu && TT_G.turn === 'ai'", timeout=TIMEOUT)
    bar_now = side()
    check("B3: o mão jogou; na vez da máquina a barra oferece só 'Correr perde 1'", bar_now == ["Correr perde 1"], bar_now)
    page.locator("#sbtns .sb-fold").click()
    page.wait_for_function(f"() => TT_G.score.ai === {start['score']['ai'] + 1}", timeout=TIMEOUT)
    page.wait_for_timeout(2500)
    after = page.evaluate("() => ({ handNo: TT_G.handNo, table: TT_G.table.length, score: { ...TT_G.score } })")
    check("B3: a máquina levou 1 e a carta dela não caiu depois da desistência",
          after["handNo"] == start["handNo"] + 1 and after["table"] == 0
          and after["score"] == {"hu": start["score"]["hu"], "ai": start["score"]["ai"] + 1}, after)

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
