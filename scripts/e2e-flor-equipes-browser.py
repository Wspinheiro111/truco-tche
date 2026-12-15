"""P2-FLOR-01 (rodada 3): o companheiro com Flor, FORA da vez, tem o botão Flor na interface real das equipes.

Navegador real (Chromium, uma sessão por participante) em mesas 2×2 e 3×3 pela Mesa Presencial. O servidor é o de
desenvolvimento subido por scripts/dev-server-flor-rig.mts, que dá Flor a UM assento da equipe adversária antes da
primeira jogada. Confere: o assento da vez sem Flor não vê Flor, o companheiro com Flor vê o botão (e por isso
clica nele), o botão volta depois de recarregar a página (reconexão) e a Flor automática (3 pontos) fecha com a
pergunta do Truco ainda pendente.

  PORT=3001 RIG_PORT=3098 ... npx tsx scripts/dev-server-flor-rig.mts
  BASE_URL=http://localhost:3001 RIG_URL=http://127.0.0.1:3098 python3 scripts/e2e-flor-equipes-browser.py
"""
import json
import os
import re
import traceback
import urllib.request
import uuid

from playwright.sync_api import expect, sync_playwright

BASE = os.environ.get("BASE_URL", "http://localhost:3001").rstrip("/")
RIG = os.environ.get("RIG_URL", "http://127.0.0.1:3098").rstrip("/")
TIMEOUT = 15_000
VIEW = """() => { const s = window.sioGameState; return s ? {role: s.myRole, turn: s.turn, phase: s.phase, score: s.score,
  team: s.team, canFlorAnswer: s.canFlorAnswer, level: s.trucoLevel, envidoResolved: s.envidoResolved} : null; }"""
BAR = "() => [...document.querySelectorAll('#og-actions button')].map(b => b.getAttribute('aria-label'))"


def open_player(browser, mode, seat, contexts, errors):
    context = browser.new_context(viewport={"width": 393, "height": 852}, is_mobile=True, has_touch=True,
                                  permissions=["clipboard-read", "clipboard-write"],
                                  extra_http_headers={"X-Forwarded-Proto": "https"})
    contexts.append(context)
    response = context.request.post(BASE + "/api/trpc/localAuth.register", data={
        "json": {"name": f"Flor {mode} {seat}", "email": f"{uuid.uuid4().hex}@test.local",
                 "password": "senha-123456", "city": "Pelotas", "state": "RS"}})
    assert response.ok, f"cadastro do assento {seat}: HTTP {response.status}"
    page = context.new_page()
    page.set_default_timeout(TIMEOUT)
    page.on("pageerror", lambda error: errors.add(f"p{seat}: {error}"))
    page.route("https://fonts.**", lambda route: route.abort())
    page.goto(BASE, wait_until="domcontentloaded")
    page.wait_for_function("window.localUser?.id && window.sioAuthenticated")
    page.get_by_role("button", name="Abrir Mesa Presencial").click()
    return page


def open_table(browser, count, contexts, errors):
    mode = "2v2" if count == 4 else "3v3"
    pages = [open_player(browser, mode, seat, contexts, errors) for seat in range(1, count + 1)]
    host = pages[0]
    host.locator("#in-person-mode").select_option(mode)
    host.get_by_role("button", name="Criar Mesa Presencial").click()
    host.bring_to_front()
    host.get_by_role("button", name="Copiar convite").click()
    invite = host.evaluate("navigator.clipboard.readText()")
    room = json.loads(invite)["roomCode"]
    for seat, page in enumerate(pages[1:], 2):
        page.locator("#in-person-invite-input").fill(invite)
        page.locator('[onclick="joinInPersonFromInput()"]').click()
        if seat < count:
            expect(host.locator("#in-person-participants")).to_contain_text(f"{seat}/{count}")
    for page in pages:
        expect(page.locator("#og-my-hand .hc:visible")).to_have_count(3, timeout=TIMEOUT)
    return mode, room, pages


def rig(room, seat):
    with urllib.request.urlopen(f"{RIG}/rig?code={room}&seat={seat}") as reply:
        assert json.loads(reply.read())["ok"]


def run(browser, count, kind, contexts, errors):
    mode, room, pages = open_table(browser, count, contexts, errors)
    flor_seat = f"p{count}"          # p4 (2×2) ou p6 (3×3): equipe B, nunca o assento da vez
    rig(room, flor_seat)
    host = pages[0]
    label = f"{mode}/{kind}"
    if kind == "truco":
        host.locator("#og-actions .sb-truco").click()
        host.wait_for_function("sioGameState.phase === 'truco_neg'")
    else:
        # Flor nunca é automática: o Envido contra uma mesa com Flor fica pendente e a Flor só sai no clique.
        host.locator("#og-actions .sb-envido").click()
        host.locator("#m-online-envido-pick").get_by_role("button", name=re.compile(r"^Envido$")).click()
        host.wait_for_function("sioGameState.phase === 'envido_neg'", timeout=TIMEOUT)
    responder_seat = host.evaluate(VIEW)["turn"]
    assert responder_seat != flor_seat, f"{label}: o teste precisa do Flor fora da vez ({responder_seat})"
    responder = pages[int(responder_seat[1:]) - 1]
    flor_page = pages[count - 1]
    flor_page.wait_for_function("sioGameState?.phase === '%s'" % ("truco_neg" if kind == "truco" else "envido_neg"))
    # O assento da vez (sem Flor) responde pelo painel e não vê Flor.
    panel = "#m-online-truco" if kind == "truco" else "#m-online-envido"
    expect(responder.locator(panel)).to_be_visible(timeout=TIMEOUT)
    assert responder.locator(".sb-flor, #m-online-envido .mb-flor, #og-flor-only").count() == 0, f"{label}: assento sem Flor viu o botão"
    # Quem pediu e o companheiro de quem pediu não veem Flor; quem tem Flor fora da vez vê.
    for seat, page in enumerate(pages, 1):
        view = page.evaluate(VIEW)
        if seat == count:
            assert view["canFlorAnswer"] is True, f"{label}: servidor não liberou a Flor ao p{seat}: {view}"
            assert view["turn"] != view["role"], f"{label}: p{seat} deveria estar fora da vez"
        else:
            assert not view["canFlorAnswer"], f"{label}: p{seat} não deveria poder responder com Flor: {view}"
    button = flor_page.locator("#og-flor-only")
    expect(button).to_be_visible(timeout=TIMEOUT)
    expect(button).to_contain_text("Flor")
    print(f"{label} — {flor_seat} (fora da vez) vê o botão Flor; {responder_seat} (na vez) não", flush=True)
    for seat, page in enumerate(pages[:-1], 1):
        assert page.locator("#og-flor-only").count() == 0, f"{label}: botão Flor-só no p{seat}"
    # Reconexão: recarrega a página do assento com Flor e o botão tem de voltar sozinho.
    flor_page.reload(wait_until="domcontentloaded")
    flor_page.wait_for_function("window.sioGameState?.isTeamGame && window.sioAuthenticated", timeout=TIMEOUT * 2)
    expect(flor_page.locator("#og-flor-only")).to_be_visible(timeout=TIMEOUT)
    print(f"{label} — depois de recarregar, o botão Flor voltou no {flor_seat}", flush=True)
    before = host.evaluate(VIEW)["score"]
    refuse = flor_page.locator("#og-envido-refuse-only")
    if kind == "truco":
        assert refuse.count() == 0, f"{label}: Não quero do Envido apareceu na resposta ao Truco"
    else:
        # P2-070-02: quem tem Flor fora da vez escolhe Flor ou Não quero; nunca Quero nem aumentos.
        expect(refuse).to_be_visible(timeout=TIMEOUT)
        expect(refuse).to_contain_text("Não quero")
        assert flor_page.locator("#og-actions .sb-yes, #og-actions .sb-envido, #og-actions .sb-truco, #m-online-envido").count() == 0, f"{label}: Quero/aumento para quem tem Flor"
        print(f"{label} — {flor_seat} vê Flor e Não quero (e só eles), também depois de recarregar", flush=True)
    if kind == "envido-recusa":
        refuse.click()
        host.wait_for_function("s => sioGameState.score.A === s", arg=before["A"] + 1, timeout=TIMEOUT)
        after = host.evaluate(VIEW)
        assert after["phase"] == "playing" and after["envidoResolved"], f"{label}: recusa do Envido: {after}"
        assert after["score"]["B"] == before["B"], f"{label}: quem recusou não pontua: {after}"
        expect(flor_page.locator("#og-flor-only")).to_have_count(0, timeout=TIMEOUT)
        print(f"{label} — Não quero clicado pela interface por quem tem Flor: equipe A {before['A']} → {after['score']['A']}", flush=True)
        return
    flor_page.locator("#og-flor-only").click()
    # A equipe de quem pediu não tem Flor: 3 pontos automáticos para a equipe B; a pergunta continua pendente.
    host.wait_for_function("s => sioGameState.score.B === s", arg=before["B"] + 3, timeout=TIMEOUT)
    after = host.evaluate(VIEW)
    assert after["score"]["A"] == before["A"], f"{label}: a equipe de quem pediu não pontua: {after}"
    expect(flor_page.locator("#og-flor-only")).to_have_count(0, timeout=TIMEOUT)
    if kind == "truco":
        assert after["phase"] == "truco_neg", f"{label}: a pergunta do Truco deveria continuar pendente: {after}"
        expect(responder.locator("#m-online-truco")).to_be_visible()
    else:
        assert after["phase"] == "playing" and after["envidoResolved"], f"{label}: o Envido é encoberto pela Flor: {after}"
    print(f"{label} — Flor clicada pela interface: equipe B {before['B']} → {after['score']['B']}, fase {after['phase']}", flush=True)


if __name__ == "__main__":
    failed = False
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"))
        for count, kind in ((4, "truco"), (4, "envido"), (4, "envido-recusa"), (6, "truco"), (6, "envido"), (6, "envido-recusa")):
            contexts, errors = [], set()
            try:
                run(browser, count, kind, contexts, errors)
                assert not errors, f"exceções JavaScript: {sorted(errors)}"
            except Exception as exc:
                failed = True
                print(f"{count} assentos/{kind} — FALHOU: {exc!r}", flush=True)
                traceback.print_exc()
            finally:
                for context in contexts:
                    context.close()
        browser.close()
    print("RESULTADO:", "FALHOU" if failed else "tudo certo")
    raise SystemExit(int(failed))
