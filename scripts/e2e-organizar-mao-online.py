"""PR #67, rodada 2: organizar a mão com DOIS navegadores reais, servidor real e MySQL (1x1, Mesa Presencial).

O que prova (cada item imprime OK/FALHA; sai com código 1 se houver falha):
  R0) durante a distribuição das cartas, o botão Organizar é ignorado.
  R1) o pé (p2), FORA da vez, liga Organizar e troca duas cartas: a ordem na tela muda, nada vai ao servidor
      (mesa vazia, vez continua do p1) e a mão do p1 não muda.
  R2) depois que o p1 joga, o p2 continua organizando (cartas só escolhem, não jogam); ao tocar em Pronto, a carta
      mostrada em 1º lugar é a que o servidor recebe (cardId), e ela é DIFERENTE da 1ª da ordem original.
  R3) clique duplo rápido em duas cartas: só UMA jogada sai (trava de ACK), medido no emit real do navegador.
  R4) mão nova (p2 passa a ser o mão): o modo Organizar e a ordem NÃO sobrevivem à mão nova.
  R5) a rede cai e volta no meio da mão (offline/online do contexto): a ordem escolhida é preservada na mesma mão.
  R9) sair da mesa (definitivo) limpa trava, contexto, organização e chave de renderização.
  R8) jogada pendente + queda de rede: a trava só solta pelo estado do servidor, sem reenvio; depois joga normal.
  R6) recarregar a página volta à ordem do servidor (a ordem só existe na tela; não é gravada).
  R7) sem erros de página nos dois navegadores.

Como rodar (banco descartável, servidor com mãos combinadas), igual ao e2e-envido-do-pe-pr64.py:
  pnpm build && node scripts/servidor-baralho-e2e.mjs
  E2E_DECK_ORDER="$(python3 scripts/e2e-envido-do-pe-pr64.py --deck)" NODE_ENV=staging PORT=3100 \\
    DATABASE_URL=mysql://… JWT_SECRET=… VAPID_PUBLIC_KEY=… NODE_EXTRA_CA_CERTS=… node dist/index-e2e.js &
  BASE_URL=http://localhost:3100 CHROMIUM_PATH=… python3 scripts/e2e-organizar-mao-online.py
"""
import importlib.util
import os
import sys

from playwright.sync_api import sync_playwright

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("pr64", os.path.join(HERE, "e2e-envido-do-pe-pr64.py"))
pr64 = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pr64)
check, FAILS = pr64.check, pr64.FAILS

IDS = "() => [...document.querySelectorAll('#og-my-hand .hc')].map(e => e.dataset.cardId)"
SRV = "() => (window.sioGameState?.myHand || []).map(c => c.id)"
TABLE = "() => JSON.stringify(window.sioGameState?.table || [])"
BTN = "#og-hhint >> xpath=.. >> .hand-org-btn"


def ids(page):
    return page.evaluate(IDS)


def srv(page):
    return page.evaluate(SRV)


def toggle(page):
    page.locator(BTN).click()
    page.wait_for_timeout(150)


def pick(page, card_id):
    page.locator(f'#og-my-hand .hc[data-card-id="{card_id}"]').click()
    page.wait_for_timeout(150)


def main():
    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path=pr64.CHROME or None, args=["--no-sandbox"])
        print("navegador: chromium", browser.version, flush=True)
        errors = []
        host, guest = pages = [pr64.open_player(browser, seat, errors) for seat in (1, 2)]
        if os.environ.get("OLD_RUNTIME"):  # controle negativo: serve o runtime antigo no lugar do atual
            body = open(os.environ["OLD_RUNTIME"], encoding="utf-8").read()
            for page in pages:
                page.route("**/game-runtime.js*", lambda route: route.fulfill(status=200, content_type="application/javascript", body=body))
                page.reload(wait_until="domcontentloaded")
                page.wait_for_function("window.localUser?.id && window.sioAuthenticated")
                page.get_by_role("button", name="Abrir Mesa Presencial").click()
        host.locator("#in-person-mode").select_option("1v1")
        host.get_by_role("button", name="Criar Mesa Presencial").click()
        host.get_by_role("button", name="Copiar convite").click()
        guest.locator("#in-person-invite-input").fill(host.evaluate("navigator.clipboard.readText()"))
        guest.locator('[onclick="joinInPersonFromInput()"]').click()
        for page in pages:
            page.wait_for_function("() => (document.querySelectorAll('#og-my-hand .hc').length) === 3", timeout=30000)
        by_role = {page.evaluate(pr64.STATE)["role"]: page for page in pages}
        p1, p2 = by_role["p1"], by_role["p2"]
        pr64.wait_hand(pages, "p1")
        check("mesa 1x1 aberta: p1 é mão e tem a vez", pr64.state(p1)["turn"] == "p1", pr64.state(p1))

        # R1: o pé, fora da vez, organiza.
        orig2, orig1 = srv(p2), srv(p1)
        # R0: durante a distribuição das cartas (animação), o botão Organizar é ignorado.
        dealing = p2.evaluate("() => fxDealLocked()")
        check("R0: a distribuição ainda está em andamento logo após a mão chegar", dealing is True, dealing)
        toggle(p2)
        check("R0: tocar em Organizar durante a distribuição não liga o modo", "Organizar" in p2.locator(BTN).inner_text(),
              p2.locator(BTN).inner_text())
        p2.wait_for_function("() => !fxDealLocked()", timeout=15000)
        check("R1: a mão do p2 na tela segue a do servidor antes de organizar", ids(p2) == orig2, [ids(p2), orig2])
        toggle(p2)
        check("R1: botão vira 'Pronto' fora da vez", p2.locator(BTN).inner_text().strip() == "Pronto")
        pick(p2, orig2[0])
        pick(p2, orig2[1])
        expected = [orig2[1], orig2[0], orig2[2]]
        check("R1: duas cartas trocaram de lugar na tela do p2", ids(p2) == expected, [ids(p2), expected])
        check("R1: o servidor continua com a mão original do p2", srv(p2) == orig2, srv(p2))
        check("R1: nada foi jogado e a vez continua do p1", pr64.state(p2)["table"] == 0 and pr64.state(p2)["turn"] == "p1",
              pr64.state(p2))
        check("R1: a tela do p1 não mudou", ids(p1) == orig1, [ids(p1), orig1])
        p2.screenshot(path=os.path.join(pr64.SHOTS, "og-online-1-organizando-fora-da-vez.png"))

        # R2: p1 joga; p2 continua organizando; Pronto; a carta mostrada em 1º é a que o servidor recebe.
        pr64.play(p1, "7 de Copas")
        pr64.wait_turn(pages, "p2", 1)
        check("R2: a ordem do p2 sobreviveu à jogada do p1 (mesma mão)", ids(p2) == expected, [ids(p2), expected])
        pick(p2, expected[0])
        check("R2: com Organizar ligado, tocar na carta NÃO joga (mesa continua com 1 carta)",
              pr64.state(p2)["table"] == 1 and pr64.state(p2)["turn"] == "p2", pr64.state(p2))
        pick(p2, expected[0])  # desmarca
        toggle(p2)
        check("R2: botão voltou a 'Organizar'", "Organizar" in p2.locator(BTN).inner_text())
        first_shown = ids(p2)[0]
        check("R2: a carta em 1º lugar na tela difere da 1ª do servidor", first_shown != orig2[0], [first_shown, orig2[0]])

        # R3: clique duplo rápido em duas cartas: uma só jogada no emit real.
        p2.evaluate("""() => { window.__plays = []; const o = window.emitOnlineGameplayAction;
          window.emitOnlineGameplayAction = function (name, payload, cb) { if (name === 'play_card') window.__plays.push(payload.cardId);
            return o.apply(this, arguments); }; }""")
        p2.evaluate("""() => { const c = [...document.querySelectorAll('#og-my-hand .hc')];
          c[0].click(); c[1].click(); }""")
        p2.wait_for_function("() => (window.sioGameState?.myHand || []).length === 2", timeout=15000)
        p2.wait_for_timeout(800)
        plays = p2.evaluate("() => window.__plays")
        check("R3: clique duplo emitiu UMA jogada", len(plays) == 1, plays)
        check("R3: a jogada enviada foi a da carta mostrada em 1º lugar", plays[:1] == [first_shown], [plays, first_shown])
        check("R3: o servidor tirou da mão exatamente essa carta", first_shown not in srv(p2) and len(srv(p2)) == 2, srv(p2))

        # R4: mão nova: p1 corre (a mão acaba) e o p2 vira o mão; Organizar não sobrevive.
        # Se a mão acabou sozinha (vazas decididas), só espera a nova.
        for _ in range(8):
            st = pr64.state(p1)
            if st["table"] == 0 and st["mano"] == "p2":
                break
            try:
                if st["turn"] == "p1" and p1.locator("#og-actions button", has_text="Correr").count():
                    p1.locator("#og-actions button", has_text="Correr").first.click()
                elif st["turn"] == "p1":
                    p1.locator("#og-my-hand .hc:not(.dis)").first.click()
                elif st["turn"] == "p2":
                    p2.locator("#og-my-hand .hc:not(.dis)").first.click()
            except Exception:
                pass
            p1.wait_for_timeout(900)
        pr64.wait_hand(pages, "p2")
        check("R4: mão nova distribuída (p2 é o mão)", pr64.state(p2)["mano"] == "p2", pr64.state(p2))
        check("R4: Organizar desligado na mão nova", "Organizar" in p2.locator(BTN).inner_text(), p2.locator(BTN).inner_text())
        check("R4: ordem na tela = ordem do servidor na mão nova", ids(p2) == srv(p2), [ids(p2), srv(p2)])

        # R5: organiza na mão nova, rede cai e volta: ordem preservada.
        orig = srv(p2)
        p2.wait_for_function("() => !fxDealLocked()", timeout=15000)
        toggle(p2)
        pick(p2, orig[0])
        pick(p2, orig[2])
        swapped = [orig[2], orig[1], orig[0]]
        check("R5: p2 organizou na mão nova", ids(p2) == swapped, [ids(p2), swapped])
        p2.context.set_offline(True)
        p2.wait_for_timeout(2500)
        p2.context.set_offline(False)
        p2.wait_for_function("() => window.sioGameState?.phase === 'playing'", timeout=30000)
        p2.wait_for_timeout(2500)
        check("R5: depois de cair e voltar, a ordem escolhida continua (mesma mão)", ids(p2) == swapped, [ids(p2), swapped])
        check("R5: e a mão do servidor continua a original", srv(p2) == orig, srv(p2))
        p2.screenshot(path=os.path.join(pr64.SHOTS, "og-online-2-depois-da-reconexao.png"))

        # R8 (P2-067-R2-02): jogada pendente + queda de rede. A jogada nunca chegou ao servidor (emit seguro: não sai e
        # não tem resposta). Ao voltar, o estado do servidor (mesma mão de 3 cartas) solta a trava; nada é reenviado.
        toggle(p2)  # Pronto
        p2.evaluate("""() => { window.__held = []; window.__origEmit = window.emitOnlineGameplayAction;
          window.emitOnlineGameplayAction = function (name, payload, cb) {
            if (name === 'play_card') { window.__held.push(payload.cardId); return; }
            return window.__origEmit.apply(this, arguments); }; }""")
        pr64.wait_turn(pages, "p2", 0)
        card = ids(p2)[0]
        p2.locator(f'#og-my-hand .hc[data-card-id="{card}"]').click()
        p2.wait_for_timeout(300)
        dis = p2.evaluate("() => [...document.querySelectorAll('#og-my-hand .hc')].map(e => e.classList.contains('dis'))")
        check("R8: com a jogada pendente, as 3 cartas ficam travadas e Organizar desabilitado",
              all(dis) and p2.evaluate("() => document.querySelector('#og-hhint ~ .hand-org-btn').disabled") is True, dis)
        p2.context.set_offline(True)
        p2.evaluate("() => sio.io.engine.close()")  # a queda é detectada de verdade pelo Socket.IO (evento 'disconnect')
        p2.wait_for_function("() => sioConnected === false", timeout=10000)
        p2.wait_for_timeout(1500)
        lost = p2.evaluate("() => !!(ONLINE_PLAY_LOCK && ONLINE_PLAY_LOCK.lost)")
        check("R8: o evento de desconexão marcou a jogada pendente como perdida", lost is True, lost)
        dis = p2.evaluate("() => [...document.querySelectorAll('#og-my-hand .hc')].map(e => e.classList.contains('dis'))")
        check("R8: cair a conexão NÃO solta a trava sozinho", all(dis), dis)
        p2.context.set_offline(False)
        p2.wait_for_function("() => [...document.querySelectorAll('#og-my-hand .hc')].every(e => !e.classList.contains('dis'))"
                             " && document.querySelectorAll('#og-my-hand .hc').length === 3", timeout=30000)
        check("R8: depois de voltar, o estado do servidor (mesma mão) soltou a trava", True)
        check("R8: nada foi reenviado sozinho e o servidor continua com 3 cartas",
              p2.evaluate("() => window.__held.length") == 1 and len(srv(p2)) == 3, srv(p2))
        p2.evaluate("() => { window.emitOnlineGameplayAction = window.__origEmit; }")
        p2.locator(f'#og-my-hand .hc[data-card-id="{card}"]').click()
        p2.wait_for_function("() => (window.sioGameState?.myHand || []).length === 2", timeout=15000)
        check("R8: o jogador joga de novo e o servidor aceita a carta", card not in srv(p2), srv(p2))

        # R6: recarregar a página volta à ordem do servidor.
        p2.reload(wait_until="domcontentloaded")
        p2.wait_for_function("() => window.sioGameState?.phase === 'playing' && (document.querySelectorAll('#og-my-hand .hc').length) === 2",
                             timeout=30000)
        p2.wait_for_timeout(1000)
        check("R6: depois de recarregar, a tela volta à ordem do servidor", ids(p2) == srv(p2), [ids(p2), srv(p2)])

        # R10 (P3-067-R3-03): o servidor PROCESSA a jogada, mas a resposta e o estado se perdem (ACK perdido de verdade),
        # a conexão cai e volta. O cliente reconcilia pelo estado do servidor: nada reenviado, a carta entra uma vez só.
        def my_turn_with(n):
            for _ in range(12):
                st = pr64.state(p2)
                if st["turn"] == "p2" and len(srv(p2)) == n and st["phase"] == "playing":
                    return True
                if st["turn"] == "p1" and pr64.state(p1)["phase"] == "playing":
                    try:
                        p1.locator("#og-my-hand .hc:not(.dis)").first.click(timeout=3000)
                    except Exception:
                        pass
                p1.wait_for_timeout(900)
            return False
        check("R10: chegou a vez do p2 com 2 cartas na mão", my_turn_with(2), pr64.state(p2))
        p2.wait_for_timeout(1500)
        victim = ids(p2)[0]
        p2.evaluate("""() => { window.__sends = []; const o = window.emitOnlineGameplayAction; window.__origEmit3 = o;
          window.emitOnlineGameplayAction = function (name, payload, cb) {
            if (name === 'play_card') { window.__sends.push(payload.cardId); sio.onevent = () => {}; sio.onack = () => {}; }
            return o.apply(this, arguments); }; }""")
        p2.locator(f'#og-my-hand .hc[data-card-id="{victim}"]').click()
        p1.wait_for_function("(c) => JSON.stringify(window.sioGameState?.table || []).includes(c) || (window.sioGameState?.myHand || []).length !== 2"
                             " || JSON.stringify(window.sioGameState?.lastTrick || {}).includes(c)", arg=victim, timeout=15000)
        p2.wait_for_timeout(1000)
        check("R10a: o servidor processou a jogada (o p1 viu a carta), mas o p2 nunca recebeu resposta: mão local ainda com 2 e trava ativa",
              len(srv(p2)) == 2 and p2.evaluate("() => !!ONLINE_PLAY_LOCK") is True, [srv(p2), p2.evaluate("() => !!ONLINE_PLAY_LOCK")])
        p2.evaluate("() => sio.io.engine.close()")
        p2.wait_for_function("() => sioConnected === false", timeout=10000)
        p2.evaluate("() => { delete sio.onevent; delete sio.onack; window.emitOnlineGameplayAction = window.__origEmit3; }")
        p2.wait_for_function("(c) => (window.sioGameState?.myHand || []).length === 1 && !(window.sioGameState.myHand || []).some(x => x.id === c)",
                             arg=victim, timeout=30000)
        p2.wait_for_timeout(1500)
        check("R10b: depois de reconectar, o estado do servidor mostra a carta jogada (mão com 1) e a trava saiu",
              p2.evaluate("() => !ONLINE_PLAY_LOCK") is True and victim not in srv(p2), [srv(p2), p2.evaluate("() => !!ONLINE_PLAY_LOCK")])
        check("R10b: nada foi reenviado (um único play_card saiu do navegador)", p2.evaluate("() => window.__sends.length") == 1,
              p2.evaluate("() => window.__sends"))
        tbl = p1.evaluate("() => JSON.stringify([window.sioGameState?.table, window.sioGameState?.lastTrick, window.sioGameState?.roundWins])")
        check("R10b: a carta jogada não voltou à mão do p2 e o servidor segue com a mão do p1", victim not in srv(p2) and srv(p1) != [], tbl[:200])

        # R11: tentar jogar durante a queda/autenticação. O Socket.IO guarda o envio e entrega ao reconectar; o que
        # importa é o resultado: no máximo UMA carta jogada, tela sem travar, sem erro de página.
        check("R11: vez do p2 de novo (1 carta)", my_turn_with(1), pr64.state(p2))
        p2.wait_for_timeout(1500)
        last = ids(p2)[0]
        p2.context.set_offline(True)
        p2.evaluate("() => sio.io.engine.close()")
        p2.wait_for_function("() => sioConnected === false", timeout=10000)
        p2.evaluate("() => { window.__sends2 = []; const o = window.emitOnlineGameplayAction; window.emitOnlineGameplayAction = function (n, p, cb) {"
                    " window.__sends2.push(n + ':' + (p && p.cardId)); return o.apply(this, arguments); }; }")
        p2.locator(f'#og-my-hand .hc[data-card-id="{last}"]').click()
        p2.wait_for_timeout(800)
        p2.context.set_offline(False)
        p2.wait_for_function("() => sioConnected === true && sioAuthenticated === true", timeout=40000)
        p2.wait_for_timeout(3000)
        sends2 = p2.evaluate("() => window.__sends2")
        lock = p2.evaluate("() => !!ONLINE_PLAY_LOCK")
        hand = srv(p2)
        played_once = (last not in hand)
        print("INFO R11:", {"sends": sends2, "trava": lock, "mao": hand, "carta": last}, flush=True)
        check("R11: depois de reconectar, a tela não ficou travada (trava solta ou jogada aceita uma vez)",
              (not lock) or played_once, {"sends": sends2, "lock": lock, "hand": hand})
        check("R11: no máximo uma jogada saiu do navegador durante a queda", len(sends2) <= 1, sends2)

        # Mão nova para o R9: o p1 corre (ou joga) até começar outra mão, com 3 cartas.
        ref0 = p2.evaluate("() => onlineHandRef(sioGameState)")
        for _ in range(14):
            if p2.evaluate("(r) => onlineHandRef(sioGameState) !== r && sioGameState.phase === 'playing' && (sioGameState.myHand || []).length === 3", ref0):
                break
            st = pr64.state(p1)
            try:
                if st["turn"] == "p1" and p1.locator("#og-actions button", has_text="Correr").count():
                    p1.locator("#og-actions button", has_text="Correr").first.click(timeout=3000)
                elif st["turn"] == "p1":
                    p1.locator("#og-my-hand .hc:not(.dis)").first.click(timeout=3000)
                elif st["turn"] == "p2":
                    p2.locator("#og-my-hand .hc:not(.dis)").first.click(timeout=3000)
            except Exception:
                pass
            p1.wait_for_timeout(1000)
        p2.wait_for_function("() => (sioGameState.myHand || []).length === 3 && !fxDealLocked()", timeout=30000)

        # R9 (P3-067-R3-02): saída definitiva da mesa limpa a mão online; recarregar/queda não limpava nada além da tela.
        p2.wait_for_function("() => !fxDealLocked()", timeout=15000)
        toggle(p2)
        pick(p2, ids(p2)[0]); pick(p2, ids(p2)[1])
        before = p2.evaluate("() => ({on: HAND_ORG_ON.on, ctx: !!ONLINE_HAND_CTX, order: HAND_ORG_ON.order.length})")
        check("R9: antes de sair, a organização e o contexto da mão existem", before["on"] and before["ctx"] and before["order"] > 0, before)
        p2.evaluate("() => confirmLeaveOnlineMatch()")
        p2.locator("#m-leave-online .mb-no").click()
        p2.wait_for_function("() => !sioGameActive", timeout=20000)
        after = p2.evaluate("() => ({lock: !!ONLINE_PLAY_LOCK, ctx: !!ONLINE_HAND_CTX, on: HAND_ORG_ON.on, order: HAND_ORG_ON.order.length,"
                            " key: document.getElementById('og-my-hand').dataset.handKey || null})")
        check("R9: depois de sair da mesa, trava, contexto, organização e chave de renderização foram limpos",
              not after["lock"] and not after["ctx"] and after["on"] is False and after["order"] == 0 and after["key"] is None, after)

        check("R7: sem erros de página nos dois navegadores", not errors, errors)
        browser.close()
    print(f"\n{len(FAILS)} FALHA(S)" + (": " + "; ".join(FAILS) if FAILS else ""), flush=True)
    sys.exit(1 if FAILS else 0)


if __name__ == "__main__":
    main()
