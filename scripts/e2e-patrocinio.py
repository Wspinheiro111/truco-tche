"""Patrocínio no navegador: contagem contra a máquina, torneio, carrossel e partida online.

Use um servidor local com banco DESCARTÁVEL já com patrocinadores valendo hoje
(scripts/smoke-patrocinio-online.mjs deixa dois: um ouro e um bronze).
    BASE_URL=http://127.0.0.1:3130 CHROMIUM_PATH=... python scripts/e2e-patrocinio.py
MARIADB_SOCKET (e MARIADB_DB, padrão truco_teste) dá acesso ao banco descartável
para tornar um usuário de teste administrador na etapa do painel.
Cada etapa é conferida à parte: uma falha não esconde as outras (para comparar
o código antigo com o novo). Sai com 1 se alguma etapa falhar.
"""
import json
import os
import subprocess
import sys
import time
import uuid

from playwright.sync_api import sync_playwright

BASE = os.environ.get("BASE_URL", "http://127.0.0.1:3130").rstrip("/")
EXE = os.environ.get("CHROMIUM_PATH") or None
OUT = os.environ.get("SHOTS_DIR")
results = []
SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><rect width="200" height="200" fill="#f0b93a"/><text x="100" y="110" font-size="26" text-anchor="middle">Patrocinador</text></svg>'


def step(name, fn):
    try:
        detail = fn()
        results.append({"etapa": name, "ok": True, **({"detalhe": detail} if detail else {})})
        print("✓", name, "—", detail or "", flush=True)
    except Exception as e:  # noqa: BLE001
        msg = str(e).splitlines()[0][:300]
        results.append({"etapa": name, "ok": False, "erro": msg})
        print("✗", name, "→", msg, flush=True)


def check(cond, msg):
    if not cond:
        raise AssertionError(msg)


def new_page(browser, viewport, label, errors):
    ctx = browser.new_context(viewport=viewport, extra_http_headers={"X-Forwarded-Proto": "https"})
    page = ctx.new_page()
    page.set_default_timeout(15_000)
    page.on("pageerror", lambda e: errors.append(f"{label}: {e}"))
    page.route("https://fonts.**", lambda r: r.abort())
    # Mídia dos patrocinadores de teste (domínio fictício): uma imagem simples.
    page.route("https://cdn.example/**", lambda r: r.fulfill(status=200, content_type="image/svg+xml", body=SVG))
    events = []
    page.on("request", lambda req: events.append(json.loads(req.post_data or "{}").get("json", {})) if "sponsor.trackEvent" in req.url else None)
    page.goto(BASE, wait_until="domcontentloaded")
    page.wait_for_function("typeof closeModal === 'function' && typeof localRegister === 'function' && window.startGame && window.startGame.__ttSponsor")
    return page, events


def register(page, name):
    page.evaluate("closeModal('m-auth')")
    page.locator("#home").get_by_role("button", name="Criar conta", exact=True).click()
    form = page.locator("#la-register")
    form.locator("#rg-name").fill(name)
    form.locator("#rg-email").fill(f"{uuid.uuid4().hex}@test.local")
    form.locator("#rg-password").fill("senha-forte-123")
    form.locator("#rg-password-confirm").fill("senha-forte-123")
    form.locator("#rg-submit").click()
    page.wait_for_function("window.localUser?.id && window.sioAuthenticated")
    page.evaluate("closeModal('m-auth'); localStorage.setItem('truco_ob_done','1'); localStorage.setItem('truco_tips_done','1')")
    # A lista de patrocinadores é buscada ao abrir o jogo; espera chegar.
    page.wait_for_timeout(1500)


def impressions(events):
    return [e for e in events if e.get("eventType") == "impression"]


def shot(page, name):
    if OUT:
        page.screenshot(path=os.path.join(OUT, name))


GAME = "() => ({hand: TT_G && TT_G.pHand ? TT_G.pHand.length : -1, phase: TT_G && TT_G.phase, overlay: document.querySelectorAll('#tt-sponsor-countdown').length, title: document.querySelector('.tt-sp-count-ttl')?.textContent || null, num: document.querySelector('.tt-sp-count-num')?.textContent || null, on: document.getElementById('game')?.classList.contains('on')})"


def main():
    errors = []
    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path=EXE, args=["--no-sandbox"])
        page, events = new_page(browser, {"width": 1440, "height": 900}, "maquina", errors)
        register(page, "Peão Patrocínio")
        char = "window.__TRUCO_OFFLINE_GAME.CHARS[0]"

        def torneio():
            r = page.evaluate("""() => {
                const lu = JSON.parse(localStorage.getItem('truco_local_user'));
                Object.assign(TOURNEY, {active: true, finished: false, round: 0, uid: 77001, ownerId: lu.id, results: [], scores: [], wins: 0, losses: 0,
                    opponents: [window.__TRUCO_OFFLINE_GAME.CHARS[0], window.__TRUCO_OFFLINE_GAME.CHARS[1]]});
                playTourneyRound();
                return {bind: TT_G && TT_G.tourney, overlay: !!document.getElementById('tt-sponsor-countdown')};
            }""")
            check(r["bind"] == {"uid": 77001, "round": 0}, f"partida do torneio sem vínculo com a rodada: {r['bind']}")
            check(r["overlay"], "torneio com patrocinador deveria abrir a contagem")
            page.wait_for_function("TT_G.pHand.length === 3", timeout=8000)
            bind = page.evaluate("TT_G.tourney")
            check(bind == {"uid": 77001, "round": 0}, f"vínculo perdido depois da contagem: {bind}")
            # Fim da partida: a rodada conta no torneio e o torneio avança.
            done = page.evaluate("""() => { TT_G.score.hu = TT_G.target; endGame('hu');
                return {round: TOURNEY.round, result: TOURNEY.results[0], score: TOURNEY.scores[0], active: TOURNEY.active}; }""")
            check(done["round"] == 1 and done["result"] == "win" and done["active"], f"torneio não avançou: {done}")
            page.wait_for_timeout(500)
            page.evaluate("closeModal && document.querySelectorAll('.modal:not(.hidden)').forEach(m => m.id && closeModal(m.id))")
            r2 = page.evaluate("() => { playTourneyRound(); return TT_G && TT_G.tourney; }")
            check(r2 == {"uid": 77001, "round": 1}, f"segunda rodada sem vínculo: {r2}")
            page.wait_for_function("TT_G.pHand.length === 3", timeout=8000)
            page.evaluate("Object.assign(TOURNEY, {active: false}); show('home')")
            return f"rodada 1 ligada, vitória registrada ({done['score']}), torneio avançou e a rodada 2 também ficou ligada"
        step("torneio local continua ligado à rodada (P1-01)", torneio)

        def contagem():
            before = len(impressions(events))
            page.evaluate(f"startGame({char}); show('game')")
            g = page.evaluate(GAME)
            check(g["overlay"] == 1, f"contagem não abriu: {g}")
            check(g["title"] and g["title"].startswith("Partida patrocinada por "), f"título: {g['title']}")
            check(g["hand"] == 0, f"cartas distribuídas antes do fim da contagem: {g}")
            shot(page, "r2-contagem-maquina.png")
            seen = set()
            t0 = time.monotonic()
            # Aperta teclas de jogo durante toda a contagem; enquanto ela estiver aberta,
            # nenhuma carta pode ter sido distribuída nem jogada.
            while time.monotonic() - t0 < 7:
                g = page.evaluate(GAME)
                if not g["overlay"]:
                    break
                check(g["hand"] == 0, f"teclado ou relógio mexeu na partida durante a contagem: {g}")
                side = page.evaluate("(() => { const el = document.getElementById('tt-sponsor-side'); return el ? {on: el.classList.contains('on'), blocked: el.classList.contains('blocked')} : null; })()")
                check(not side or not side["on"] or side["blocked"], f"carrossel visível por baixo da contagem: {side}")
                if g["num"]:
                    seen.add(g["num"])
                for key in ("1", "t", "e", "Enter"):
                    page.keyboard.press(key)
                page.wait_for_timeout(100)
            check({"5", "4", "3", "2", "1"} <= seen, f"números vistos: {sorted(seen)}")
            elapsed = time.monotonic() - t0
            check(4.0 < elapsed < 6.5, f"contagem durou {elapsed:.1f}s")
            page.wait_for_function("TT_G.pHand.length === 3 && !document.getElementById('tt-sponsor-countdown')", timeout=3000)
            after = impressions(events)[before:]
            count_imp = [e for e in after if e.get("sponsorId")]
            check(len(count_imp) >= 1, "exibição da contagem não foi contada")
            return f"5-4-3-2-1 visto, teclado bloqueado, cartas só depois do 1 ({page.evaluate('TT_G.pHand.length')} cartas)"
        step("contra a máquina: contagem segura a primeira mão", contagem)

        def cancelar():
            page.evaluate(f"startGame({char}); show('game')")
            page.wait_for_timeout(1500)
            page.evaluate("show('home')")
            page.wait_for_timeout(5200)
            g = page.evaluate(GAME)
            check(g["overlay"] == 0, f"contagem ficou aberta: {g}")
            check(g["hand"] == 0, f"sair da tela começou a partida mesmo assim: {g}")
            return "saiu no meio: contagem fechada e nenhuma carta distribuída"
        step("sair da tela durante a contagem não começa a partida (P2-06)", cancelar)

        def repetido():
            page.evaluate(f"startGame({char}); show('game'); startGame({char}); show('game')")
            page.wait_for_timeout(300)
            check(page.evaluate("document.querySelectorAll('#tt-sponsor-countdown').length") == 1, "duas contagens abertas")
            page.wait_for_function("TT_G.pHand.length === 3", timeout=8000)
            page.wait_for_timeout(600)
            g = page.evaluate(GAME)
            check(g["overlay"] == 0 and g["hand"] == 3, f"estado depois do clique repetido: {g}")
            return "um clique a mais: uma contagem só e uma mão só"
        step("clique repetido abre uma contagem só", repetido)

        def carrossel():
            page.evaluate(f"startGame({char}); show('game')")
            page.wait_for_function("TT_G.pHand.length === 3", timeout=8000)
            page.wait_for_timeout(800)
            st = page.evaluate("(() => { const el = document.getElementById('tt-sponsor-side'); return el ? {on: el.classList.contains('on'), blocked: el.classList.contains('blocked')} : null; })()")
            check(st and st["on"], f"carrossel não montou: {st}")
            if st["blocked"]:
                return "mesa atual ocupa a lateral: carrossel montado e escondido (sem cobrir carta)"
            shot(page, "r2-carrossel-computador.png")
            base = len(impressions(events))
            # Peça nova da mesa embaixo do carrossel: some no mesmo quadro.
            page.evaluate("""() => { const r = document.getElementById('tt-sponsor-side').getBoundingClientRect();
                const b = document.createElement('button'); b.id = 'tt-probe'; b.textContent = 'Truco';
                Object.assign(b.style, {position: 'fixed', left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: '60px', zIndex: 1});
                document.getElementById('game').appendChild(b); }""")
            page.wait_for_timeout(150)
            check(page.evaluate("document.getElementById('tt-sponsor-side').classList.contains('blocked')"), "carrossel não saiu quando a mesa cresceu")
            page.evaluate("document.getElementById('tt-probe').remove()")
            page.wait_for_timeout(150)
            check(not page.evaluate("document.getElementById('tt-sponsor-side').classList.contains('blocked')"), "carrossel não voltou")
            check(len(impressions(events)) == base + 1, f"voltar a aparecer conta uma exibição: {len(impressions(events)) - base}")
            # Aba escondida: some e não conta nada por 26s.
            page.evaluate("Object.defineProperty(document, 'hidden', {configurable: true, get: () => true}); document.dispatchEvent(new Event('visibilitychange'))")
            page.wait_for_timeout(200)
            check(page.evaluate("document.getElementById('tt-sponsor-side').classList.contains('blocked')"), "carrossel visível com a aba escondida")
            hidden_base = len(impressions(events))
            page.wait_for_timeout(26_000)
            check(len(impressions(events)) == hidden_base, f"contou exibição com a aba escondida: {len(impressions(events)) - hidden_base}")
            page.evaluate("Object.defineProperty(document, 'hidden', {configurable: true, get: () => false}); document.dispatchEvent(new Event('visibilitychange'))")
            page.wait_for_timeout(300)
            # Um relógio só: várias trocas de tela não criam outro.
            page.evaluate("show('game'); show('game'); window.dispatchEvent(new Event('resize'))")
            page.wait_for_timeout(400)
            vis_base = len(impressions(events))
            page.wait_for_timeout(25_600)
            n = len(impressions(events)) - vis_base
            check(n == 1, f"em 25s deveria trocar uma vez só, trocou {n}")
            return "some sob peça nova da mesa, volta sozinho, não conta com aba escondida, 1 troca a cada 25s"
        step("carrossel: espaço reavaliado, um relógio só, sem exibição escondida (P2-07, P2-08, extra d)", carrossel)

        def sem_patrocinador():
            pg2, _ = new_page(browser, {"width": 1440, "height": 900}, "sem-patrocinio", errors)
            pg2.route("**/api/trpc/sponsor.listActive**", lambda r: r.fulfill(content_type="application/json", body='{"result":{"data":{"json":[]}}}'))
            pg2.reload(wait_until="domcontentloaded")
            pg2.wait_for_function("window.startGame && window.startGame.__ttSponsor")
            register(pg2, "Peão Sem Patrocínio")
            pg2.evaluate(f"startGame({char}); show('game')")
            pg2.wait_for_timeout(300)
            g = pg2.evaluate(GAME)
            check(g["overlay"] == 0 and g["hand"] == 3, f"sem patrocinador deveria começar na hora: {g}")
            pg2.context.close()
            return "sem contagem, cartas na hora"
        step("sem patrocinador: sem contagem nem espera", sem_patrocinador)
        page.context.close()

        def online():
            pages = []
            for seat in (1, 2):
                pg, ev = new_page(browser, {"width": 1440, "height": 900}, f"online-{seat}", errors)
                register(pg, f"Online Patrocínio {seat}")
                pages.append(pg)
            host, guest = pages
            # Rede lenta no convidado: todo evento do servidor chega 700ms atrasado.
            patched = guest.evaluate("""() => { const S = window.io && window.io.Socket; if (!S) return false;
                const o = S.prototype.onevent; S.prototype.onevent = function (p) { setTimeout(() => o.call(this, p), 700); }; return true; }""")
            check(patched, "não deu para simular atraso no socket do convidado")
            host.evaluate("openOnlineLobby()")
            host.evaluate("socketCreateRoom()")
            host.wait_for_function("/^[A-Z0-9]{4}$/.test(document.getElementById('sio-rcode').textContent.trim())")
            room = host.locator("#sio-rcode").inner_text().strip()
            guest.evaluate("openOnlineLobby()")
            guest.evaluate("code => { document.getElementById('sio-join-code').value = code; socketJoinRoom(); }", room)
            for pg in pages:
                pg.wait_for_function("window.sioGameState?.myHand?.length === 3", timeout=15_000)
            probe = """() => ({overlay: !!document.getElementById('tt-sponsor-countdown'), num: document.querySelector('.tt-sp-count-num')?.textContent || null,
                releaseAt: window.sioGameState && window.sioGameState.sponsorReleaseAt, serverNow: window.sioGameState && window.sioGameState.serverNow,
                timer: getComputedStyle(document.getElementById('og-turn-timer')).display})"""
            views = [pg.evaluate(probe) for pg in pages]
            for v in views:
                check(v["overlay"], f"online sem contagem: {v}")
                check(v["releaseAt"] and 0 < v["releaseAt"] - v["serverNow"] <= 5000, f"tempo que falta: {v}")
                check(v["timer"] == "none", f"barra de tempo correndo durante a contagem: {v}")
            check(views[0]["releaseAt"] == views[1]["releaseAt"], "os dois clientes com horas de liberação diferentes")
            shot(host, "r2-contagem-online.png")
            # Liberação no relógio deste computador (servidor e navegador rodam na mesma máquina aqui).
            release_local = views[0]["releaseAt"]
            now_ms = lambda: int(time.time() * 1000)  # noqa: E731
            # Anfitrião recarrega a página no meio da contagem: volta mostrando só o que falta.
            host.wait_for_timeout(800)
            host.reload(wait_until="domcontentloaded")
            host.wait_for_function("window.sioGameState?.myHand && window.sioAuthenticated", timeout=15_000)
            after_reload = host.evaluate(probe)
            left_ms = release_local - now_ms()
            if left_ms > 400:
                check(after_reload["overlay"], f"recarregou no meio e a contagem não voltou: {after_reload}")
                check(after_reload["num"] and int(after_reload["num"]) <= 4, f"recarregou e a contagem recomeçou do 5: {after_reload}")
                reload_note = f"recarregou e voltou no {after_reload['num']}"
            else:
                reload_note = "recarga demorou mais que a contagem (nada a conferir)"
            # Fecha no 1: anfitrião na hora, convidado com o atraso da rede, nunca antes do servidor.
            host.wait_for_timeout(max(0, release_local - now_ms()) + 250)
            h = host.evaluate(probe)
            check(not h["overlay"], f"anfitrião: contagem não fechou no 1: {h}")
            guest.wait_for_function("!document.getElementById('tt-sponsor-countdown')", timeout=2500)
            closed_late = now_ms() - release_local
            check(closed_late < 1500, f"convidado com atraso fechou tarde demais: {closed_late}ms")
            guest.wait_for_timeout(300)
            for pg in pages:
                s = pg.evaluate("""() => ({timer: getComputedStyle(document.getElementById('og-turn-timer')).display,
                    width: parseFloat(document.getElementById('og-turn-timer-bar').style.width)})""")
                check(s["timer"] == "block" and s["width"] > 90, f"barra de tempo não começou cheia na liberação: {s}")
            actor = next(pg for pg in pages if pg.evaluate("window.sioGameState.turn === window.sioGameState.myRole"))
            before = actor.evaluate("window.sioGameState.myHand.length")
            actor.locator("#og-my-hand .hc:not(.dis)").first.click()
            actor.wait_for_function("n => window.sioGameState.myHand.length < n", arg=before, timeout=8000)
            for pg in pages:
                pg.context.close()
            return f"sala {room}: {reload_note}; convidado com 700ms de atraso fechou {closed_late}ms depois do servidor; barra cheia no 1; carta jogada"
        step("online 1x1 no navegador: atraso de rede, recarga no meio e relógio do servidor (P2-03)", online)
        def painel():
            sock = os.environ.get("MARIADB_SOCKET")
            check(sock, "MARIADB_SOCKET não informado: sem como criar o admin de teste")
            pg, _ = new_page(browser, {"width": 1440, "height": 1000}, "painel", errors)
            register(pg, "Admin Navegador")
            uid = pg.evaluate("window.localUser.id")
            subprocess.run(["mariadb", "-uroot", "-S", sock, os.environ.get("MARIADB_DB", "truco_teste"), "-e",
                            f"UPDATE users SET role='admin' WHERE id={int(uid)}"], check=True)
            pg.reload(wait_until="domcontentloaded")
            pg.wait_for_function("window.localUser?.id && window.trpcQuery && window.loadAdminSponsors && window.loadAdminSponsors.__ttSponsor")
            all_ = pg.evaluate("window.trpcQuery('sponsor.listAll')")
            gold = next(x for x in all_ if x["name"] == "Erva-Mate Pampa")
            pg.evaluate("show('admin-scr'); switchAdminTab('sponsors'); loadAdminSponsors()")
            pg.evaluate(f"editSponsor({gold['id']})")
            pg.wait_for_selector("#m-sponsor-form:not(.hidden) #tt-sp-extra")
            values = {"#sf-value": "2.345,67", "#sf-document": "12.abc.345/01de-35", "#sf-contact-name": "Bruno Lima",
                      "#sf-contact-phone": "(51) 98888-7777", "#sf-contact-email": "bruno@pampa.example", "#sf-notes": "Contrato até março"}
            for sel, v in values.items():
                pg.fill(sel, v)
            pg.select_option("#sf-plan", "prata")
            pg.select_option("#sf-payment", "pago")
            pg.click("#sf-submit")
            pg.wait_for_selector("#m-sponsor-form.hidden", state="attached", timeout=8000)
            # Recarrega a página inteira e abre o mesmo patrocinador de novo.
            pg.reload(wait_until="domcontentloaded")
            pg.wait_for_function("window.localUser?.id && window.loadAdminSponsors && window.loadAdminSponsors.__ttSponsor")
            pg.evaluate("show('admin-scr'); switchAdminTab('sponsors'); loadAdminSponsors()")
            pg.wait_for_selector(".tt-sp-row-extra", timeout=8000)
            pg.evaluate(f"editSponsor({gold['id']})")
            pg.wait_for_selector("#m-sponsor-form:not(.hidden) #tt-sp-extra")
            pg.wait_for_timeout(300)
            got = pg.evaluate("""() => Object.fromEntries(['sf-value','sf-plan','sf-document','sf-payment','sf-contact-name','sf-contact-phone','sf-contact-email','sf-notes']
                .map(id => [id, document.getElementById(id).value]))""")
            want = {"sf-value": "2.345,67", "sf-plan": "prata", "sf-document": "12.ABC.345/01DE-35", "sf-payment": "pago",
                    "sf-contact-name": "Bruno Lima", "sf-contact-phone": "(51) 98888-7777", "sf-contact-email": "bruno@pampa.example", "sf-notes": "Contrato até março"}
            check(got == want, f"campos depois de recarregar: {got}")
            shot(pg, "r2-painel-depois-de-recarregar.png")
            pg.evaluate("closeSponsorForm()")
            pg.wait_for_timeout(300)
            warn = pg.evaluate("document.getElementById('tt-sp-expiring')?.textContent || ''")
            check("Erva-Mate Pampa" in warn, f"aviso de vencimento não citou o patrocinador: {warn!r}")
            shot(pg, "r2-painel-lista.png")
            pg.context.close()
            return "8 campos salvos pela tela, página recarregada e os mesmos valores de volta; aviso de vencimento na lista"
        step("painel: salvar pela tela, recarregar e ver os 8 campos", painel)
        browser.close()

    if errors:
        results.append({"etapa": "erros de página", "ok": False, "erro": "; ".join(errors[:5])})
    ok = all(r["ok"] for r in results)
    print(json.dumps({"ok": ok, "base": BASE, "etapas": results}, ensure_ascii=False, indent=2))
    sys.exit(0 if ok else 1)


main()
