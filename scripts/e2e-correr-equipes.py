"""Correr em duplas e trios (decisão do Will de 14/12: qualquer integrante corre pela equipe, a qualquer hora), num
navegador de verdade, uma sessão Chromium por jogador, Mesa Presencial 2x2 e 3x3.

  T1) antes da primeira carta: quem NÃO tem a vez, das duas equipes, vê "Correr · perde 2" (e nada de Truco nem Envido);
      um jogador da equipe que não é mão corre fora da vez: a outra equipe leva 2, em todas as telas.
  T2) na mão seguinte, o jogador da vez joga a primeira carta: quem está fora da vez vê "Correr · perde 1"; um
      integrante corre: a outra equipe leva 1.
  T3) dois integrantes da mesma equipe correm juntos: a equipe adversária leva uma vez só.

Use uma aplicação local e um banco descartável (cadastra 4 + 6 jogadores).
  BASE_URL=http://localhost:3100 CHROMIUM_PATH=… python3 scripts/e2e-correr-equipes.py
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
FAILS = []
VIEW = """() => { const s = window.sioGameState; return s?.isTeamGame ? {role: s.myRole, team: s.team, turn: s.turn,
  mano: s.handMano, phase: s.phase, score: s.score, foldPoints: s.foldPoints, table: (s.table || []).length} : null; }"""
BAR = "() => [...document.querySelectorAll('#og-actions button')].map(b => b.innerText.replace(/\\s+/g, ' ').trim())"


def check(label, ok, detail=""):
    print(("OK   " if ok else "FALHA") + " " + label + ("" if ok else f" :: {detail}"), flush=True)
    if not ok:
        FAILS.append(label)


def open_player(browser, mode, seat, errors):
    context = browser.new_context(viewport={"width": 393, "height": 852}, is_mobile=True, has_touch=True,
                                  permissions=["clipboard-read", "clipboard-write"],
                                  extra_http_headers={"X-Forwarded-Proto": "https", "X-Forwarded-For": f"10.59.{len(mode)}.{seat}"})
    response = context.request.post(BASE + "/api/trpc/localAuth.register", data={"json": {
        "name": f"Equipe {mode} {seat}", "email": f"{uuid.uuid4().hex}@test.local",
        "password": "senha-123456", "city": "Pelotas", "state": "RS"}})
    assert response.ok, f"cadastro do assento {seat}: HTTP {response.status}"
    page = context.new_page()
    page.set_default_timeout(TIMEOUT)
    page.on("pageerror", lambda error: errors.append(f"p{seat}: {error}"))
    page.route("https://fonts.**", lambda route: route.abort())
    page.goto(BASE, wait_until="domcontentloaded")
    page.wait_for_function("window.localUser?.id && window.sioAuthenticated")
    page.get_by_role("button", name="Abrir Mesa Presencial").click()
    return page


def wait_hand(pages, mano=None):
    for page in pages:
        cond = "window.sioGameState?.isTeamGame && window.sioGameState.phase === 'playing' && (window.sioGameState.table || []).length === 0"
        if mano:
            cond += f" && window.sioGameState.handMano === '{mano}'"
        page.wait_for_function(cond, timeout=TIMEOUT)
        page.wait_for_timeout(500)


def table(browser, count):
    mode = "2v2" if count == 4 else "3v3"
    errors = []
    pages = [open_player(browser, mode, seat, errors) for seat in range(1, count + 1)]
    host = pages[0]
    host.locator("#in-person-mode").select_option(mode)
    host.get_by_role("button", name="Criar Mesa Presencial").click()
    host.get_by_role("button", name="Copiar convite").click()
    invite = host.evaluate("navigator.clipboard.readText()")
    for seat, page in enumerate(pages[1:], 2):
        page.locator("#in-person-invite-input").fill(invite)
        page.locator('[onclick="joinInPersonFromInput()"]').click()
        if seat < count:
            expect(host.locator("#in-person-participants")).to_contain_text(f"{seat}/{count}")
    for page in pages:
        expect(page.locator("#og-my-hand .hc:visible")).to_have_count(3, timeout=TIMEOUT)
    by_role = {page.evaluate(VIEW)["role"]: page for page in pages}

    # T1: antes da primeira carta, quem está fora da vez corre.
    wait_hand(pages)
    st = by_role["p1"].evaluate(VIEW)
    turn, mano = st["turn"], st["mano"]
    mano_team = by_role[mano].evaluate(VIEW)["team"]
    others = [r for r in by_role if r != turn]
    bars = {r: by_role[r].evaluate(BAR) for r in others}
    check(f"{mode} T1: todos fora da vez, das duas equipes, veem só 'Correr perde 2'",
          all(b == ["Correr perde 2"] for b in bars.values()), bars)
    turn_bar = by_role[turn].evaluate(BAR)
    check(f"{mode} T1: quem tem a vez vê Correr (perde 2) junto das outras jogadas", "Correr perde 2" in turn_bar, turn_bar)
    folder = next(r for r in others if by_role[r].evaluate(VIEW)["team"] != mano_team)
    by_role[folder].screenshot(path=os.path.join(SHOTS, f"pr-equipes-{mode}-correr-fora-da-vez.png"))
    before = st["score"]
    by_role[folder].locator("#og-actions .sb-fold").click()
    for page in pages:
        page.wait_for_function(f"window.sioGameState?.score?.{mano_team} === {before[mano_team] + 2}", timeout=TIMEOUT)
    scores = [page.evaluate(VIEW)["score"] for page in pages]
    other_team = "B" if mano_team == "A" else "A"
    check(f"{mode} T1: {folder} (equipe {other_team}) correu fora da vez e a equipe {mano_team} levou 2, em todas as telas",
          all(s == {mano_team: before[mano_team] + 2, other_team: before[other_team]} for s in scores), scores)

    # T2: a primeira carta fecha a chance de Envido: correr vale 1.
    wait_hand(pages)
    st = by_role["p1"].evaluate(VIEW)
    turn = st["turn"]
    by_role[turn].locator("#og-my-hand .hc:visible").first.click()
    for page in pages:
        page.wait_for_function("(window.sioGameState?.table || []).length === 1", timeout=TIMEOUT)
        page.wait_for_timeout(400)
    now_turn = by_role["p1"].evaluate(VIEW)["turn"]
    folder = next(r for r in by_role if r != now_turn)
    bar = by_role[folder].evaluate(BAR)
    check(f"{mode} T2: depois da primeira carta, {folder} (fora da vez) vê só 'Correr perde 1'", bar == ["Correr perde 1"], bar)
    folder_team = by_role[folder].evaluate(VIEW)["team"]
    winner = "B" if folder_team == "A" else "A"
    before = by_role["p1"].evaluate(VIEW)["score"]
    by_role[folder].locator("#og-actions .sb-fold").click()
    for page in pages:
        page.wait_for_function(f"window.sioGameState?.score?.{winner} === {before[winner] + 1}", timeout=TIMEOUT)
    check(f"{mode} T2: {folder} correu e a equipe {winner} levou 1", by_role["p1"].evaluate(VIEW)["score"] ==
          {winner: before[winner] + 1, folder_team: before[folder_team]}, by_role["p1"].evaluate(VIEW))

    # T3: dois da mesma equipe correm juntos: conta uma vez.
    wait_hand(pages)
    team_a = [r for r in by_role if by_role[r].evaluate(VIEW)["team"] == "A"]
    before = by_role["p1"].evaluate(VIEW)["score"]
    fold_points = by_role[team_a[0]].evaluate(VIEW)["foldPoints"]
    for r in team_a[:2]:
        by_role[r].evaluate("() => document.querySelector('#og-actions .sb-fold').click()")
    for page in pages:
        page.wait_for_function(f"window.sioGameState?.score?.B === {before['B'] + fold_points}", timeout=TIMEOUT)
    by_role["p1"].wait_for_timeout(1500)
    after = by_role["p1"].evaluate(VIEW)["score"]
    check(f"{mode} T3: dois da equipe A correram juntos e a B levou {fold_points} uma vez só",
          after == {"A": before["A"], "B": before["B"] + fold_points}, after)

    relevant = [e for e in errors if "ResizeObserver" not in e]
    check(f"{mode}: sem erros nas páginas", not relevant, relevant)
    for page in pages:
        page.context.close()


def main():
    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path=CHROME or None, args=["--no-sandbox"])
        print("navegador: chromium", browser.version, flush=True)
        for count in (4, 6):
            table(browser, count)
        browser.close()
    print(f"\n{len(FAILS)} FALHA(S)" + (": " + "; ".join(FAILS) if FAILS else ""), flush=True)
    sys.exit(1 if FAILS else 0)


if __name__ == "__main__":
    main()
