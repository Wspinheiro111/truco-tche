"""PR #28, rodadas 3 e 4 (P2-028-05, P2-028-06 e P2-028-07): a Flor nas duplas e nos trios, no navegador.

O primeiro adversário de quem canta a Flor não tem flor; o parceiro dele tem. Confere que a vez pública
fica com o primeiro adversário (a equipe de quem cantou não descobre quem tem flor), que o pedido chega a
toda a equipe adversária e só quem tem flor vê a Contra-Flor, que o painel dele sobrevive à sincronização
periódica e volta com a Contra-Flor depois de recarregar a página e depois de a conexão cair e voltar sem
recarregar, e que a negociação segue até o fim pela tela: Contra-Flor, Contra-Flor e o Resto, Quero,
com o placar exatamente na meta.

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

        # 1. p1 canta Flor pela barra de jogadas. A vez pública fica com p2 (o primeiro adversário).
        expect(host.locator("#og-actions .sb-flor")).to_be_visible()
        host.locator("#og-actions .sb-flor").click()
        host.wait_for_function("window.sioGameState?.phase === 'flor_neg'")
        responder = pages[holder - 1]
        for seat, page in enumerate(pages, 1):
            page.wait_for_function("window.sioGameState?.phase === 'flor_neg'")
            st = page.evaluate(STATE)
            assert st["turn"] == "p2", f"p{seat}: a vez pública deveria ser de p2: {st}"
            if seat % 2 == 1:
                # A equipe de quem cantou não vê a flor de ninguém de B nem recebe painel.
                seen = page.evaluate("Object.entries(window.sioGameState.hasFlor).filter(([r, f]) => f && window.sioGameState.teams[r] === 'B')")
                assert seen == [], f"p{seat} viu flor de B: {seen}"
                expect(page.locator("#m-online-flor")).to_have_count(0)
        expect(responder.locator("#m-online-flor")).to_be_visible()
        # Regras da casa (06/12): à flor não se diz Não quero; quem tem flor quer, ou sobe (Contra-Flor ou o Resto direto).
        assert flor_buttons(responder) == ["Quero", "Contra-Flor", "Contra-Flor e o Resto"], f"p{holder}: {flor_buttons(responder)}"
        for seat in range(2, count, 2):
            expect(pages[seat - 1].locator("#m-online-flor")).to_be_visible()
            assert flor_buttons(pages[seat - 1]) == ["Quero"], f"p{seat} sem flor: {flor_buttons(pages[seat - 1])}"
        # Privacidade: durante a negociação, ninguém recebe cartas a mostrar nem pontos nem cartas de quem
        # não é da sua equipe (o estado é o que chega pelo Socket.IO).
        for seat, page in enumerate(pages, start=1):
            # W9, 06/12: nem o parceiro vê a flor ou os pontos do outro.
            leak = page.evaluate("""() => { const s = window.sioGameState;
                const other = Object.keys(s.teams).filter(r => r !== s.myRole);
                return { showdown: s.showdown, points: other.map(r => s.envidoPoints[r]), flor: other.filter(r => s.hasFlor[r]),
                  hands: other.map(r => (s.hands[r] || []).length) }; }""")
            assert leak["showdown"] == [] and all(p == 0 for p in leak["points"]) and leak["flor"] == [] and all(h == 0 for h in leak["hands"]), f"p{seat} recebeu algo privado: {leak}"
        # A sincronização periódica do estado (vez pública em p2) não fecha o painel de quem tem flor.
        responder.wait_for_timeout(4000)
        expect(responder.locator("#m-online-flor")).to_have_count(1)
        print(f"{MODE}: vez pública em p2; pedido para toda a equipe B; só p{holder} (tem flor) vê a Contra-Flor; a equipe A não vê nada", flush=True)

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

        # 4. Contra-Flor de quem tem flor (sem a vez pública); o pedido vai para toda a equipe A: p1 (tem
        #    flor) vê a Contra-Flor e o Resto, os parceiros sem flor só Quero e Não quero; o painel de p2 fecha.
        responder.locator("#m-online-flor").get_by_role("button", name="Contra-Flor", exact=True).click()
        host.wait_for_function("window.sioGameState?.florChain?.length === 2")
        expect(host.locator("#m-online-flor")).to_be_visible()
        assert flor_buttons(host) == ["Quero", "Contra-Flor e o Resto", "Não quero"], f"p1: {flor_buttons(host)}"
        for seat in range(3, count + 1, 2):
            expect(pages[seat - 1].locator("#m-online-flor")).to_be_visible()
            assert flor_buttons(pages[seat - 1]) == ["Quero", "Não quero"], f"p{seat}: {flor_buttons(pages[seat - 1])}"
        expect(pages[1].locator("#m-online-flor")).to_have_count(0)
        host.locator("#m-online-flor").get_by_role("button", name="Contra-Flor e o Resto").click()
        responder.wait_for_function("window.sioGameState?.florChain?.length === 3")
        expect(responder.locator("#m-online-flor")).to_be_visible()
        assert "Vale a partida" in responder.locator("#m-online-flor").inner_text()
        assert not any(b.startswith("Contra") for b in flor_buttons(responder)), f"nada depois do resto: {flor_buttons(responder)}"
        responder.locator("#m-online-flor").get_by_role("button", name="Quero", exact=True).click()
        host.wait_for_function("window.sioGameState?.phase === 'game_over' || window.sioGameState?.score?.B > 0", timeout=TIMEOUT)
        st = host.evaluate(STATE)
        target = 24
        assert st["score"] == {"A": 0, "B": target}, f"placar depois da contra flor e o resto: {st['score']}"
        # 5. Com o vencedor confirmado, as cartas aparecem dentro da tela de fim (nada as cobre): as 3 de cada
        #    jogador que tem flor (W9, 06/12; rodada 6, P2-028-R5-01 e P2-028-R5-03).
        for seat, page in enumerate(pages, start=1):
            expect(page.locator("#m-online-gameover")).to_be_visible()
            box = page.locator("#m-online-gameover #og-gameover-showdown")
            expect(box).to_be_visible()
            shown = box.locator(".sh-sub").all_inner_texts()[1:]
            assert len(shown) == 2 and all("Flor" in line for line in shown), f"p{seat}: {shown}"
            assert box.locator(".tc").count() == 6, f"p{seat}: cartas na tela de fim"
            expect(box.locator(".tc").last).to_be_visible()
            expect(page.locator("#m-online-showdown")).to_have_count(0)
        host.screenshot(path=os.environ.get("SHOT", f"/tmp/fim-{MODE}.png"))
        print(f"{MODE}: fim da partida: as cartas das duas flores aparecem na tela de fim, para todos", flush=True)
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
