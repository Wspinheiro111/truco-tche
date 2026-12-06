"""PR #28, rodada 3 (P2-028-05 e P2-028-06): a Flor nas duplas e nos trios, no navegador.

O primeiro adversário de quem canta a Flor não tem flor; o parceiro dele tem. Confere que o painel com a
Contra-Flor chega a quem tem flor (e não ao primeiro adversário), que ele volta com a Contra-Flor depois
de recarregar a página e depois de a conexão cair e voltar sem recarregar, e que a negociação segue até o
fim pela tela: Contra-Flor, Contra-Flor e o Resto, Quero, com o placar certo.

Precisa do servidor com mãos combinadas (scripts/servidor-baralho-e2e.mjs) e de um banco descartável:
  node scripts/servidor-baralho-e2e.mjs
  E2E_DECK_ORDER=... node dist/index-e2e.js       (o script imprime a ordem de cada modo)
Execute com BASE_URL (padrão localhost:3000) e, se for o caso, CHROMIUM_PATH. MODE=2v2 ou 3v3.
"""
import json
import os
import re
import sys
import uuid

from playwright.sync_api import expect, sync_playwright

BASE = os.environ.get("BASE_URL", "http://localhost:3000").rstrip("/")
MODE = os.environ.get("MODE", "2v2")
TIMEOUT = 15_000

# Mãos de cada assento, na ordem da mesa (p1, p2, ...). A equipe A tem p1, p3, p5; a B, p2, p4, p6.
# p1 tem flor de Espadas (26); o último da equipe B tem flor de Copas (38); ninguém mais tem flor.
HANDS = {
    "2v2": [["1-Espadas", "2-Espadas", "3-Espadas"], ["4-Ouros", "5-Bastos", "6-Ouros"],
            ["7-Ouros", "10-Bastos", "11-Ouros"], ["5-Copas", "6-Copas", "7-Copas"]],
    "3v3": [["1-Espadas", "2-Espadas", "3-Espadas"], ["4-Ouros", "5-Bastos", "6-Ouros"],
            ["7-Ouros", "10-Bastos", "11-Ouros"], ["1-Ouros", "2-Bastos", "3-Ouros"],
            ["4-Bastos", "5-Ouros", "6-Bastos"], ["5-Copas", "6-Copas", "7-Copas"]],
}
STATE = """() => { const s = window.sioGameState; return s?.isTeamGame ? {role: s.myRole, turn: s.turn,
  phase: s.phase, chain: s.florChain, score: s.score, flor: s.hasFlor?.[s.myRole], hand: (s.myHand||[]).map(c => c.id)} : null; }"""


def deck_order(mode):
    return [card for hand in HANDS[mode] for card in hand]


def open_player(browser, seat, errors):
    context = browser.new_context(viewport={"width": 393, "height": 852}, is_mobile=True, has_touch=True,
                                  permissions=["clipboard-read", "clipboard-write"],
                                  extra_http_headers={"X-Forwarded-Proto": "https"})
    response = context.request.post(BASE + "/api/trpc/localAuth.register", data={"json": {
        "name": f"Flor {MODE} {seat}", "email": f"{uuid.uuid4().hex}@test.local",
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


def flor_buttons(page):
    return page.locator("#m-online-flor button").all_inner_texts()


def main():
    count = 4 if MODE == "2v2" else 6
    holder = count  # o último assento da equipe B
    errors = []
    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path=os.environ.get("CHROMIUM_PATH") or None, args=["--no-sandbox"])
        pages = [open_player(browser, seat, errors) for seat in range(1, count + 1)]
        host = pages[0]
        host.locator("#in-person-mode").select_option(MODE)
        host.get_by_role("button", name="Criar Mesa Presencial").click()
        host.get_by_role("button", name="Copiar convite").click()
        invite = host.evaluate("navigator.clipboard.readText()")
        for seat, page in enumerate(pages[1:], 2):
            page.locator("#in-person-invite-input").fill(invite)
            page.locator('[onclick="joinInPersonFromInput()"]').click()
            if seat < count:
                expect(host.locator("#in-person-participants")).to_contain_text(f"{seat}/{count}")
        for seat, page in enumerate(pages, 1):
            expect(page.locator("#og-my-hand .hc:visible")).to_have_count(3)
            st = page.evaluate(STATE)
            assert st["role"] == f"p{seat}" and sorted(st["hand"]) == sorted(HANDS[MODE][seat - 1]), f"mão do p{seat}: {st}"
        print(f"{MODE}: {count} jogadores na mesa, com as mãos combinadas", flush=True)

        # 1. p1 canta Flor pela barra de jogadas.
        expect(host.locator("#og-actions .sb-flor")).to_be_visible()
        host.locator("#og-actions .sb-flor").click()
        host.wait_for_function("window.sioGameState?.phase === 'flor_neg'")
        st = host.evaluate(STATE)
        assert st["turn"] == f"p{holder}", f"a vez da flor deveria ser de p{holder}: {st}"
        responder = pages[holder - 1]
        expect(responder.locator("#m-online-flor")).to_be_visible()
        assert "Contra-Flor" in flor_buttons(responder), f"p{holder} sem Contra-Flor: {flor_buttons(responder)}"
        # O primeiro adversário (sem flor) não recebe o painel.
        pages[1].wait_for_timeout(500)
        expect(pages[1].locator("#m-online-flor")).to_have_count(0)
        print(f"{MODE}: Flor de p1 foi para p{holder} (tem flor), com Contra-Flor; p2 sem painel", flush=True)

        # 2. Quem tem flor recarrega a página no meio da negociação: o painel volta com a Contra-Flor.
        responder.reload(wait_until="domcontentloaded")
        responder.wait_for_function("window.sioGameState?.isTeamGame && window.sioAuthenticated", timeout=TIMEOUT * 2)
        expect(responder.locator("#m-online-flor")).to_be_visible(timeout=TIMEOUT)
        assert flor_buttons(responder).count("Contra-Flor") == 1, f"depois de recarregar: {flor_buttons(responder)}"
        print(f"{MODE}: p{holder} recarregou e o painel voltou com a Contra-Flor", flush=True)

        # 3. A conexão cai e volta sem recarregar, com um estado antigo na página e um painel velho sem o
        #    aumento aberto: o painel é trocado pelo atual, com a Contra-Flor.
        responder.evaluate("""() => {
            window.__recon = false;
            window.sio.on('game_state', d => { if (d.reconnected) window.__recon = true; });
            document.getElementById('m-online-flor')?.remove();
            window.sioGameState = {...window.sioGameState, hasFlor: {}};
            showOnlineFlorModal({action: 'flor', bet: 3, callerName: 'antigo'});
            window.__staleButtons = [...document.querySelectorAll('#m-online-flor button')].map(b => b.textContent.trim());
            window.sio.io.engine.close();
        }""")
        stale = responder.evaluate("window.__staleButtons")
        assert "Contra-Flor" not in stale, f"o painel velho deveria estar sem a Contra-Flor: {stale}"
        responder.wait_for_function("window.__recon && window.sioAuthenticated", timeout=TIMEOUT * 2)
        expect(responder.locator("#m-online-flor")).to_have_count(1)
        assert "Contra-Flor" in flor_buttons(responder), f"depois da reconexão: {flor_buttons(responder)}"
        print(f"{MODE}: conexão de p{holder} caiu e voltou; o painel velho deu lugar ao atual, com a Contra-Flor", flush=True)

        # 4. Contra-Flor de quem tem flor; a volta vai para p1, com a Contra-Flor e o Resto.
        responder.locator("#m-online-flor").get_by_role("button", name="Contra-Flor", exact=True).click()
        host.wait_for_function("window.sioGameState?.florChain?.length === 2 && window.sioGameState.turn === 'p1'")
        expect(host.locator("#m-online-flor")).to_be_visible()
        assert "Contra-Flor e o Resto" in flor_buttons(host), f"p1: {flor_buttons(host)}"
        host.locator("#m-online-flor").get_by_role("button", name="Contra-Flor e o Resto").click()
        responder.wait_for_function("window.sioGameState?.florChain?.length === 3")
        expect(responder.locator("#m-online-flor")).to_be_visible()
        assert "Vale a partida" in responder.locator("#m-online-flor").inner_text()
        assert not any(b.startswith("Contra") for b in flor_buttons(responder)), f"nada depois do resto: {flor_buttons(responder)}"
        responder.locator("#m-online-flor").get_by_role("button", name="Quero", exact=True).click()
        host.wait_for_function("window.sioGameState?.phase === 'game_over' || window.sioGameState?.score?.B > 0", timeout=TIMEOUT)
        st = host.evaluate(STATE)
        target = 24
        assert st["score"]["B"] >= target and st["score"]["A"] == 0, f"placar depois da contra flor e o resto: {st['score']}"
        print(f"{MODE}: flor, contra-flor, contra-flor e o resto, quero: a equipe B (38 de flor) fecha a partida ({st['score']})", flush=True)
        relevant = [e for e in errors if "ResizeObserver" not in e]
        assert not relevant, f"erros na página: {relevant}"
        browser.close()
    print(f"{MODE}: OK", flush=True)


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "--deck":
        print(json.dumps(deck_order(MODE)))
    else:
        main()
