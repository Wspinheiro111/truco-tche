"""PR #28, rodada 5 (regra da casa de privacidade, W9 06/12): mesa 1×1 no navegador, com mãos combinadas.

SCENARIO=envido: p1 (7 e 6 de Copas, 33) pede Envido; p2 (5 e 4 de Ouros, 29) quer. Antes, durante e
depois do Quero, ninguém recebe os pontos nem as cartas do outro (estado do Socket.IO e tela), nem depois de
recarregar. A mão acaba (p2 corre) e só então aparecem as cartas de quem ganhou o envido (p1), e só as dele.

SCENARIO=falta: p1 pede Falta Envido e p2 quer: a partida acaba no Envido e as cartas de quem ganhou (p1)
aparecem dentro da tela de fim, sem nada por cima (rodada 6, P2-028-R5-03).

SCENARIO=flor: p1 sem flor pede Envido; p2 tem flor: o envido espera, ele clica Flor, vale 3 e o envido cai. Durante a mão nada das cartas de p2 aparece para p1; no fim da mão, as 3 cartas da flor.

Precisa do servidor com mãos combinadas (scripts/servidor-baralho-e2e.mjs) e de um banco descartável.
  E2E_DECK_ORDER="$(SCENARIO=envido python3 scripts/e2e-privacidade-1v1-pr28.py --deck)" node dist/index-e2e.js
Execute com BASE_URL (padrão localhost:3000), CHROMIUM_PATH e SCENARIO.
"""
import json
import os
import re
import sys
import uuid

from playwright.sync_api import expect, sync_playwright

BASE = os.environ.get("BASE_URL", "http://localhost:3000").rstrip("/")
SCENARIO = os.environ.get("SCENARIO", "envido")
TIMEOUT = 15_000
HANDS = {
    "falta": [["7-Copas", "6-Copas", "1-Bastos"], ["5-Ouros", "4-Ouros", "12-Espadas"]],
    "envido": [["7-Copas", "6-Copas", "1-Bastos"], ["5-Ouros", "4-Ouros", "12-Espadas"]],
    "flor": [["7-Copas", "6-Copas", "1-Bastos"], ["5-Ouros", "4-Ouros", "12-Ouros"]],
}
STATE = """() => { const s = window.sioGameState; return s ? {role: s.myRole, phase: s.phase, turn: s.turn,
  score: s.score, points: s.envidoPoints, showdown: s.showdown, hand: (s.myHand||[]).map(c => c.id),
  oppFlor: s.hasFlor?.[s.myRole === 'p1' ? 'p2' : 'p1'], florChain: s.florChain} : null; }"""


def open_player(browser, seat, errors):
    context = browser.new_context(viewport={"width": 393, "height": 852}, is_mobile=True, has_touch=True,
                                  permissions=["clipboard-read", "clipboard-write"],
                                  extra_http_headers={"X-Forwarded-Proto": "https"})
    response = context.request.post(BASE + "/api/trpc/localAuth.register", data={"json": {
        "name": f"Privacidade {seat}", "email": f"{uuid.uuid4().hex}@test.local",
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


def private_ok(page, other_hand):
    """Nada privado do adversário no estado nem na página: pontos, cartas a mostrar, cartas da mão."""
    st = page.evaluate(STATE)
    other = "p1" if st["role"] == "p2" else "p2"
    assert st["points"][other] == 0, f"{st['role']} recebeu os pontos do adversário: {st}"
    assert st["showdown"] == [], f"{st['role']} recebeu cartas a mostrar no meio da mão: {st}"
    raw = page.evaluate("JSON.stringify(window.sioGameState)")
    for card in other_hand:
        assert f'"{card}"' not in raw, f"{st['role']} recebeu a carta {card} do adversário"
    return st


def main():
    errors = []
    p1_hand, p2_hand = HANDS[SCENARIO]
    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path=os.environ.get("CHROMIUM_PATH") or None, args=["--no-sandbox"])
        pages = [open_player(browser, seat, errors) for seat in (1, 2)]
        host, guest = pages
        host.locator("#in-person-mode").select_option("1v1")
        host.get_by_role("button", name="Criar Mesa Presencial").click()
        host.get_by_role("button", name="Copiar convite").click()
        invite = host.evaluate("navigator.clipboard.readText()")
        guest.locator("#in-person-invite-input").fill(invite)
        guest.locator('[onclick="joinInPersonFromInput()"]').click()
        for page, hand in ((host, p1_hand), (guest, p2_hand)):
            expect(page.locator("#og-my-hand .hc:visible")).to_have_count(3)
            assert sorted(page.evaluate(STATE)["hand"]) == sorted(hand)
        assert host.evaluate(STATE)["role"] == "p1" and host.evaluate(STATE)["turn"] == "p1"
        print(f"{SCENARIO}: mesa 1×1 com as mãos combinadas", flush=True)

        # Antes: a flor de p2 (cenário flor) não tira o Envido de p1 nem aparece no estado dele.
        private_ok(host, p2_hand)
        private_ok(guest, p1_hand)
        assert host.evaluate(STATE)["oppFlor"] is False
        expect(host.locator("#og-actions .sb-envido")).to_be_visible()
        host.locator("#og-actions .sb-envido").click()
        if SCENARIO == "falta":
            host.locator("#m-online-envido-pick").get_by_role("button", name="Falta Envido", exact=True).click()
            expect(guest.locator("#m-online-envido")).to_be_visible()
            private_ok(guest, p1_hand)
            guest.locator("#m-online-envido").get_by_role("button", name="Quero", exact=True).click()
            for page in pages:
                expect(page.locator("#m-online-gameover")).to_be_visible()
                box = page.locator("#m-online-gameover #og-gameover-showdown")
                expect(box).to_be_visible()
                assert box.locator(".tc").count() == 2, f"cartas na tela de fim: {box.inner_text()}"
                expect(box.locator(".tc").last).to_be_visible()
                assert "Envido 33" in box.inner_text() and "29" not in box.inner_text(), box.inner_text()
            guest.screenshot(path=os.environ.get("SHOT", "/tmp/fim-falta.png"))
            print("falta: a partida acabou no Falta Envido e as 2 cartas de p1 aparecem na tela de fim, para os dois", flush=True)
            browser.close()
            print("falta: OK", flush=True)
            return
        host.locator("#m-online-envido-pick").get_by_role("button", name="Envido", exact=True).click()

        if SCENARIO == "envido":
            expect(guest.locator("#m-online-envido")).to_be_visible()
            private_ok(guest, p1_hand)  # durante: quem responde vê só os próprios pontos
            assert "33" not in guest.locator("#m-online-envido").inner_text()
            guest.locator("#m-online-envido").get_by_role("button", name="Quero", exact=True).click()
            for page in pages:
                page.wait_for_function("window.sioGameState?.envidoResolved && window.sioGameState.phase === 'playing'")
                expect(page.locator("#m-online-envido-result")).to_have_count(1)
                text = page.locator("#m-online-envido-result").inner_text()
                # Desde o PR #51 o aviso mostra os pontos dos dois (33 e 29) depois do Quero; as CARTAS continuam privadas
                # (conferido por private_ok e pela ausência de cartas no aviso).
                assert "ganhou 2 pontos" in text and "33" in text and "29" in text, f"aviso: {text}"
                assert page.locator("#m-online-envido-result .tc, #m-online-envido-result .hc").count() == 0, "cartas no aviso do Envido"
            private_ok(host, p2_hand)
            private_ok(guest, p1_hand)
            assert host.evaluate(STATE)["score"] == {"p1": 2, "p2": 0}
            print("envido: depois do Quero, só o vencedor e os 2 pontos; nenhum ponto nem carta do outro", flush=True)
            # Reconexão no meio da mão: recarregar não traz nada privado.
            guest.reload(wait_until="domcontentloaded")
            guest.wait_for_function("window.sioGameState?.roomCode && window.sioAuthenticated && window.sioGameState.phase === 'playing'", timeout=TIMEOUT * 2)
            private_ok(guest, p1_hand)
            print("envido: p2 recarregou no meio da mão e não recebeu nada privado", flush=True)
            expected_shown = [("p1", "envido", ["6-Copas", "7-Copas"])]
        else:
            # Flor nunca é automática (Will, 15/12): o Envido fica pendente em envido_neg, nada é cantado sozinho e
            # p2 (com Flor) vê o botão Flor no lugar de Quero; só o clique canta a Flor.
            guest.wait_for_function("window.sioGameState?.phase === 'envido_neg' && window.sioGameState.canFlorAnswer === true", timeout=TIMEOUT)
            pending = guest.evaluate(STATE)
            assert pending["score"] == {"p1": 0, "p2": 0} and pending["florChain"] == [], f"nada sai sozinho: {pending}"
            panel = guest.locator("#m-online-envido")
            expect(panel).to_be_visible()
            expect(panel.get_by_role("button", name="Flor")).to_be_visible()
            assert panel.get_by_role("button", name="Quero", exact=True).count() == 0, "Quero para quem tem Flor"
            expect(host.locator("#m-online-flor")).to_have_count(0)
            private_ok(host, p2_hand)
            panel.get_by_role("button", name=re.compile(r"^Flor")).click()
            for page in pages:
                page.wait_for_function("window.sioGameState?.envidoResolved && window.sioGameState.phase === 'playing'")
            expect(host.locator("#m-online-flor")).to_have_count(0)
            expect(host.locator("#m-online-envido")).to_have_count(0)
            expect(guest.locator("#m-online-envido")).to_have_count(0)
            st = private_ok(host, p2_hand)
            assert st["score"] == {"p1": 0, "p2": 3} and st["florChain"] == ["flor"], f"flor direta: {st}"
            private_ok(guest, p1_hand)
            print("flor: o envido caiu e a flor de p2 valeu 3 ao clicar, sem painel; nenhuma carta de p2 com p1", flush=True)
            expected_shown = [("p2", "flor", ["12-Ouros", "4-Ouros", "5-Ouros"])]

        # A mão acaba (quem tem a vez corre) e só então aparecem as cartas de quem prova. A mão seguinte sai
        # 1,5 s depois: os estados que chegam pelo Socket.IO ficam guardados para conferir o do fim da mão.
        for page in pages:
            page.evaluate("() => { window.__ended = []; window.sio.on('game_state', d => { if (d.phase === 'between_hands') window.__ended.push(d); }); }")
        before = sum(host.evaluate(STATE)["score"].values())
        turn = host.evaluate(STATE)["turn"]
        (host if turn == "p1" else guest).locator("#og-actions .sb-fold").click()
        for page in pages:
            page.wait_for_function("window.__ended.length > 0", timeout=TIMEOUT)
            ended = page.evaluate("window.__ended[0]")
            shown = [(e["player"], e["kind"], sorted(c["id"] for c in e["cards"])) for e in ended["showdown"]]
            assert shown == expected_shown, f"{ended['myRole']}: {shown}"
            assert sum(ended["score"].values()) == before + 1, f"placar: {ended['score']}"
            expect(page.locator("#m-online-showdown")).to_have_count(1)
            assert page.locator("#m-online-showdown .tc").count() == len(expected_shown[0][2])
        print(f"{SCENARIO}: fim da mão: só {expected_shown[0][0]} mostra as cartas {expected_shown[0][2]}", flush=True)
        # Na mão seguinte, nada fica do fim da anterior.
        for page in pages:
            page.wait_for_function("window.sioGameState?.phase === 'playing' && (window.sioGameState.showdown || []).length === 0", timeout=TIMEOUT)
        relevant = [e for e in errors if "ResizeObserver" not in e]
        assert not relevant, f"erros na página: {relevant}"
        browser.close()
    print(f"{SCENARIO}: OK", flush=True)


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "--deck":
        print(json.dumps([card for hand in HANDS[SCENARIO] for card in hand]))
    else:
        main()
