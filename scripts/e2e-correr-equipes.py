"""Correr em duplas e trios (decisão do Will de 14/12: qualquer integrante corre pela equipe, a qualquer hora), num
navegador de verdade, uma sessão Chromium por jogador, Mesa Presencial 2x2 e 3x3.

  T1) antes da primeira carta: quem NÃO tem a vez, das duas equipes, vê "Correr · perde 2" (e nada de Truco nem Envido);
      um jogador da equipe que não é mão corre fora da vez: a outra equipe leva 2, em todas as telas.
  T2) na mão seguinte, o jogador da vez joga a primeira carta: quem está fora da vez vê "Correr · perde 1"; um
      integrante corre: a outra equipe leva 1.
  T3) dois integrantes da mesma equipe correm juntos: a equipe adversária leva uma vez só.
  T4) com um Truco esperando resposta (depois da primeira carta): quem responde vê Quero e Não quero (perde 1), sem
      Correr; todos os outros, das duas equipes, veem "Correr · perde 1"; o parceiro de quem responde corre e a outra
      equipe leva 1 (achado do Codex no PR #59; P2-059-03 do GPT).
  T6) o primeiro Truco ANTES da primeira carta, com a chance de Envido aberta: quem responde vê "Não quero perde 2" e
      nenhum Correr; os outros veem "Correr perde 2"; Não quero dá 2 e o Correr do parceiro dá 2, exatamente o que a
      tela mostrava (P2-059-03, rodada de encerramento: Não quero paga o mesmo que o Correr em duplas e trios).
  T5) com Envido (ou Flor) esperando resposta: ninguém vê Correr e o servidor recusa correr, sem mudar o placar.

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

    # T4 (achado do Codex no PR #59): com um Truco esperando resposta, quem não responde, das duas equipes, vê Correr;
    # quem responde vê Quero / Não quero (o Não quero já é o correr dele). O parceiro de quem responde corre.
    wait_hand(pages)
    turn = by_role["p1"].evaluate(VIEW)["turn"]
    by_role[turn].locator("#og-my-hand .hc:visible").first.click()
    for page in pages:
        page.wait_for_function("(window.sioGameState?.table || []).length === 1", timeout=TIMEOUT)
        page.wait_for_timeout(400)
    caller = by_role["p1"].evaluate(VIEW)["turn"]
    by_role[caller].locator("#og-actions .sb-truco").click()
    for page in pages:
        page.wait_for_function("window.sioGameState?.phase === 'truco_neg'", timeout=TIMEOUT)
        page.wait_for_timeout(600)
    responder = by_role["p1"].evaluate(VIEW)["turn"]
    resp_bar = by_role[responder].evaluate(BAR)
    # P2-059-03: quem responde usa só o Quero / aumento / Não quero (Não quero perde 1 depois da carta, igual ao Correr dos outros).
    check(f"{mode} T4: quem responde ({responder}) vê Quero e 'Não quero perde 1', sem botão de Correr",
          any(b.startswith("Quero") for b in resp_bar) and "Não quero perde 1" in resp_bar
          and not any(b.startswith("Correr") for b in resp_bar), resp_bar)
    others = [r for r in by_role if r != responder]
    bars = {r: by_role[r].evaluate(BAR) for r in others}
    check(f"{mode} T4: com o Truco pendente, todos os outros (das duas equipes) veem 'Correr perde 1'",
          all(b and b[-1] == "Correr perde 1" and not any(x.startswith(("Quero", "Truco", "Envido")) for x in b)
              for b in bars.values()), bars)
    responder_team = by_role[responder].evaluate(VIEW)["team"]
    partner = next(r for r in others if by_role[r].evaluate(VIEW)["team"] == responder_team)
    winner = "B" if responder_team == "A" else "A"
    before = by_role["p1"].evaluate(VIEW)["score"]
    by_role[partner].locator("#og-actions .sb-fold").click()
    for page in pages:
        page.wait_for_function(f"window.sioGameState?.score?.{winner} === {before[winner] + 1}", timeout=TIMEOUT)
    by_role["p1"].wait_for_timeout(800)
    check(f"{mode} T4: {partner}, parceiro de quem responde, correu e a equipe {winner} levou 1 (o Truco pedido não conta)",
          by_role["p1"].evaluate(VIEW)["score"] == {winner: before[winner] + 1, responder_team: before[responder_team]},
          by_role["p1"].evaluate(VIEW))

    # T6 (P2-059-03, rodada de encerramento): o primeiro Truco ANTES da primeira carta, com a chance de Envido aberta.
    # Em duplas e trios "Não quero" paga o mesmo que o Correr: 2. A tela de quem responde mostra "Não quero perde 2" e
    # nenhum Correr; os outros veem "Correr perde 2". Cada ação dá exatamente o que a tela mostra. Duas mãos: na primeira
    # quem responde recusa (Não quero); na segunda um parceiro dele corre.
    def truco_before_first_card():
        wait_hand(pages)
        turn_ = by_role["p1"].evaluate(VIEW)["turn"]
        by_role[turn_].locator("#og-actions .sb-truco").click()
        for page in pages:
            page.wait_for_function("window.sioGameState?.phase === 'truco_neg'", timeout=TIMEOUT)
            page.wait_for_timeout(600)
        resp = by_role["p1"].evaluate(VIEW)["turn"]
        resp_team = by_role[resp].evaluate(VIEW)["team"]
        part = next(r for r in by_role if r not in (resp, turn_) and by_role[r].evaluate(VIEW)["team"] == resp_team)
        return turn_, resp, resp_team, part

    caller, responder, responder_team, partner = truco_before_first_card()
    asker_team = "B" if responder_team == "A" else "A"
    resp_bar = by_role[responder].evaluate(BAR)
    check(f"{mode} T6: primeiro Truco antes da carta: {responder} vê 'Não quero perde 2' e nenhum Correr",
          "Não quero perde 2" in resp_bar and not any(b.startswith("Correr") for b in resp_bar), resp_bar)
    partner_bar = by_role[partner].evaluate(BAR)
    check(f"{mode} T6: o parceiro {partner} vê só 'Correr perde 2'", partner_bar == ["Correr perde 2"], partner_bar)
    before = by_role["p1"].evaluate(VIEW)["score"]
    by_role[responder].locator("#og-actions button:has-text('Não quero')").click()
    for page in pages:
        page.wait_for_function(f"window.sioGameState?.score?.{asker_team} === {before[asker_team] + 2}", timeout=TIMEOUT)
    by_role["p1"].wait_for_timeout(600)
    after = by_role["p1"].evaluate(VIEW)["score"]
    check(f"{mode} T6: Não quero de {responder} deu 2 à equipe {asker_team}, como a tela mostrava",
          after == {asker_team: before[asker_team] + 2, responder_team: before[responder_team]}, after)

    caller, responder, responder_team, partner = truco_before_first_card()
    asker_team = "B" if responder_team == "A" else "A"
    before = by_role["p1"].evaluate(VIEW)["score"]
    by_role[partner].locator("#og-actions .sb-team-fold").click()
    for page in pages:
        page.wait_for_function(f"window.sioGameState?.score?.{asker_team} === {before[asker_team] + 2}", timeout=TIMEOUT)
    by_role["p1"].wait_for_timeout(600)
    after = by_role["p1"].evaluate(VIEW)["score"]
    check(f"{mode} T6: Correr do parceiro {partner} (mesma situação) deu 2 à equipe {asker_team}, igual ao Não quero",
          after == {asker_team: before[asker_team] + 2, responder_team: before[responder_team]}, after)

    # T5: com Envido (ou Flor) esperando resposta, ninguém vê Correr e o servidor recusa correr. Fica por último porque
    # deixa a mão parada na pergunta.
    wait_hand(pages)
    turn = by_role["p1"].evaluate(VIEW)["turn"]
    turn_bar = by_role[turn].evaluate(BAR)
    if any(b.startswith("Envido") for b in turn_bar):
        by_role[turn].locator("#og-actions .sb-envido").click()
        by_role[turn].locator("#m-online-envido-pick .mb-yes").first.click()
        by_role["p1"].wait_for_function("['envido_neg', 'flor_neg'].includes(window.sioGameState?.phase)"
                                        " || window.sioGameState?.envidoResolved === true", timeout=TIMEOUT)
        phase = by_role["p1"].evaluate(VIEW)["phase"]
        if phase in ("envido_neg", "flor_neg"):
            for page in pages:
                page.wait_for_function(f"window.sioGameState?.phase === '{phase}'", timeout=TIMEOUT)
                page.wait_for_timeout(400)
            bars = {r: by_role[r].evaluate(BAR) for r in by_role}
            check(f"{mode} T5: com {phase} esperando resposta, ninguém vê Correr",
                  not any(x.startswith("Correr") for b in bars.values() for x in b), bars)
            before = by_role["p1"].evaluate(VIEW)["score"]
            ack = by_role[turn].evaluate("() => new Promise(res => sio.emit('team_action', { type: 'fold' }, res))")
            by_role["p1"].wait_for_timeout(500)
            check(f"{mode} T5: o servidor recusa correr com {phase} pendente e o placar não muda",
                  bool(ack and ack.get("error")) and "Answer the pending envido or flor" in str(ack.get("error"))
                  and by_role["p1"].evaluate(VIEW)["score"] == before, [ack, by_role["p1"].evaluate(VIEW)])
        else:
            print(f"AVISO {mode} T5: a Flor da mesa encerrou o Envido na hora; sem pendência para conferir", flush=True)
    else:
        print(f"AVISO {mode} T5: quem tem a vez está de Flor (sem Envido); sem pendência para conferir", flush=True)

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
