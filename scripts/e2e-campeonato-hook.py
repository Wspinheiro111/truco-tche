"""Teste determinístico do registro de resultados do E2E do campeonato (rodadas 9 e 10).

O E2E guarda, em cada página, o fim das partidas que ela recebe e o que a tela mostrou. Aqui o
servidor e o cliente são simulados (socket falso com `prependAny`, estado global, mapa de papéis
por mesa, `showOnlineGameOver` com a mesma regra do cliente: ignora o fim de uma mesa que não é
a atual), sem rede nem sorteio de tempo. Os casos:

  1. a semifinal chega quando a página já está na final e o cliente a ignora, com um modal
     antigo na tela de placar IGUAL ao do evento: o registro novo guarda a sala do evento, não
     associa o modal antigo e marca "ignorado por outra mesa"; os registros antigos (rodadas 8 e
     9) erravam, e o teste mostra como;
  2. o fim da mesa atual é renderizado: o texto vem da renderização desse evento;
  3. a tela só aparece depois (saída da mesa): o registro é completado quando ela aparece;
  4. a desconexão registra o socket anterior;
  5. o diário e os registros sobrevivem a um recarregamento da página.

    python scripts/e2e-campeonato-hook.py     (CHROMIUM_PATH opcional)

Sai com 1 se o registro novo errar; mostra também o que os antigos faziam.
"""
import importlib.util
import json
import os
import pathlib
import subprocess
import tempfile

from playwright.sync_api import sync_playwright

_spec = importlib.util.spec_from_file_location("e2e_campeonato", pathlib.Path(__file__).with_name("e2e-campeonato-completo.py"))
camp = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(camp)

URL = "http://e2e.test/"

# O registro da rodada 8: estado global dentro de um setTimeout.
OLD_HOOK_R8 = """() => {
    window.__results = [];
    window.sio.on('game_over', d => setTimeout(() => {
        window.__results.push({room: window.sioGameState?.roomCode, role: window.sioGameState?.myRole, score: d.score});
    }, 0));
}"""

# O registro da rodada 9: a sala do evento, mas o texto do modal lido num setTimeout.
OLD_HOOK_R9 = """() => {
    window.__results = [];
    window.sio.on('game_over', d => {
        const record = {room: d.roomCode, text: null};
        window.__results.push(record);
        setTimeout(() => { const m = document.getElementById('m-online-gameover'); record.text = m ? m.innerText.split(/\\\\s+/).join(' ').trim() : null; }, 0);
    });
}"""

# Servidor e cliente de mentira. O cliente de mentira se registra ANTES do registro do teste,
# como o cliente de verdade, e tem a regra de `onGameOver`: ignora o fim de outra mesa.
FAKE_PAGE = """() => {
    const handlers = {}, any = [];
    window.sio = {
        id: 'sock-1',
        on(event, fn) { (handlers[event] = handlers[event] || []).push(fn); },
        prependAny(fn) { any.unshift(fn); },
        emit() { return true; },
        fire(event, data) { any.forEach(fn => fn(event, data)); (handlers[event] || []).forEach(fn => fn(data)); },
        connectAs(id) { this.id = id; this.fire('connect'); },
        dropConnection(reason) { this.id = undefined; this.fire('disconnect', reason); },
    };
    window.sioRoom = 'FINAL';
    window.sioGameActive = true;
    window.sioGameState = {roomCode: 'FINAL', myRole: 'p1', phase: 'playing'};
    window.onlineTableRoles = new Map([['SEMI1', 'p2'], ['FINAL', 'p1']]);
    window.__deferred = null;
    // A tela de resultado, como a do cliente (substitui o modal anterior).
    window.showOnlineGameOver = function (isWin, data) {
        const old = document.getElementById('m-online-gameover');
        if (old) old.remove();
        const modal = document.createElement('div');
        modal.id = 'm-online-gameover';
        modal.innerText = (isWin ? 'Vitória! ' : 'Derrota ') + (data.score.p1) + ' × ' + (data.score.p2);
        document.body.appendChild(modal);
    };
    // O tratamento do cliente (onGameOver): ignora outra mesa; `defer` guarda para depois (saída da mesa).
    window.sio.on('game_over', d => {
        if (d.roomCode && window.sioRoom && d.roomCode !== window.sioRoom) return;
        const role = window.onlineTableRoles.get(d.roomCode) || 'p1';
        if (window.__defer) { window.__deferred = {isMe: d.winner === role, d}; return; }
        window.showOnlineGameOver(d.winner === role, d);
    });
}"""

# Um modal antigo, de uma partida anterior, com o MESMO placar do evento que vai chegar.
STALE_MODAL = """() => {
    const modal = document.createElement('div');
    modal.id = 'm-online-gameover';
    modal.innerText = 'Derrota 7 × 12';
    document.body.appendChild(modal);
}"""

SEMI_EVENT = "() => window.sio.fire('game_over', {roomCode: 'SEMI1', winner: 'p2', score: {p1: 7, p2: 12}})"
FINAL_EVENT = "() => window.sio.fire('game_over', {roomCode: 'FINAL', winner: 'p1', score: {p1: 12, p2: 9}})"


# Troca o objeto `window.sio` inteiro (como uma reconexão que cria outro Socket.IO), sem recarregar.
SWAP_SOCKET = """() => {
    const handlers = {}, any = [];
    const sock = {
        id: 'sock-new',
        on(event, fn) { (handlers[event] = handlers[event] || []).push(fn); },
        prependAny(fn) { any.unshift(fn); },
        emit() { return true; },
        fire(event, data) { any.forEach(fn => fn(event, data)); (handlers[event] || []).forEach(fn => fn(data)); },
    };
    sock.on('game_over', d => {
        if (d.roomCode && window.sioRoom && d.roomCode !== window.sioRoom) return;
        const role = window.onlineTableRoles.get(d.roomCode) || 'p1';
        window.showOnlineGameOver(d.winner === role, d);
    });
    window.sio = sock;
}"""


def fresh(page, hook=None):
    page.goto(URL)
    page.evaluate("() => { try { sessionStorage.clear(); } catch (e) {} }")
    page.evaluate(FAKE_PAGE)
    if hook:
        page.evaluate(hook)


def results(page):
    page.wait_for_timeout(50)
    return page.evaluate("window.__results")


def main():
    failures = []

    def check(condition, message):
        if not condition:
            failures.append(message)

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"))
        context = browser.new_context()
        context.route(URL + "**", lambda route: route.fulfill(status=200, content_type="text/html", body="<body></body>"))
        page = context.new_page()
        camp.ALL_PAGES.append(("página de teste", page))

        # 1. Antes: os registros antigos, com a semifinal chegando na final e um modal antigo igual.
        for label, hook, field in (("rodada 8", OLD_HOOK_R8, "room"), ("rodada 9", OLD_HOOK_R9, "text")):
            fresh(page, hook)
            page.evaluate(STALE_MODAL)
            page.evaluate(SEMI_EVENT)
            old = results(page)[0]
            print(f"registro da {label}: {json.dumps(old, ensure_ascii=False)}", flush=True)
            check((old["room"], old.get("role")) == ("FINAL", "p1") if field == "room" else old["text"] == "Derrota 7 × 12",
                  f"o registro da {label} devia errar neste cenário: {old}")

        # 1. Depois: a sala do evento, o papel da mesa que acabou, nenhum modal associado.
        fresh(page, camp.RESULT_HOOK)
        page.evaluate(STALE_MODAL)
        page.evaluate(SEMI_EVENT)
        new = results(page)[0]
        print(f"registro novo (evento de outra mesa): {json.dumps(new, ensure_ascii=False)}", flush=True)
        for key, value in {"room": "SEMI1", "role": "p2", "winner": "p2", "score": {"p1": 7, "p2": 12}, "sid": "sock-1",
                           "curRoom": "FINAL", "ignoredOtherRoom": True, "rendered": False, "text": None, "settled": True}.items():
            check(new.get(key) == value, f"outra mesa: campo {key} = {new.get(key)!r}, esperado {value!r}")
        # A busca do E2E aceita o evento ignorado na hora (não espera uma tela que nunca virá).
        check(page.evaluate(camp.RESULT_LOOKUP, "SEMI1") is not None, "a busca devia achar o evento ignorado")
        check(page.evaluate(camp.RESULT_LOOKUP, "FINAL") is None, "o evento da semifinal foi associado à final")

        # 2. O fim da mesa atual é renderizado: o texto é o dessa renderização.
        page.evaluate(FINAL_EVENT)
        final = [r for r in results(page) if r["room"] == "FINAL"][0]
        print(f"registro novo (mesa atual): {json.dumps(final, ensure_ascii=False)}", flush=True)
        for key, value in {"rendered": True, "ignoredOtherRoom": False, "text": "Vitória! 12 × 9", "role": "p1"}.items():
            check(final.get(key) == value, f"mesa atual: campo {key} = {final.get(key)!r}, esperado {value!r}")

        # 3. A tela aparece só depois (o cliente guarda o resultado da saída da mesa).
        fresh(page, camp.RESULT_HOOK)
        page.evaluate("() => { window.__defer = true; }")
        page.evaluate(FINAL_EVENT)
        early = results(page)[0]
        check(early["rendered"] is False and early["settled"] is True, f"saída da mesa: antes da tela, {early}")
        check(page.evaluate(camp.RESULT_LOOKUP, "FINAL") is None, "a busca devia esperar a tela de um evento que o cliente vai mostrar")
        page.evaluate("() => { window.showOnlineGameOver(true, window.__deferred.d); }")
        late = results(page)[0]
        check(late["rendered"] is True and late["text"] == "Vitória! 12 × 9", f"saída da mesa: depois da tela, {late}")
        check(page.evaluate(camp.RESULT_LOOKUP, "FINAL") is not None, "a busca devia achar o evento depois da tela")

        # 4. A desconexão registra o socket anterior.
        page.evaluate("() => window.sio.connectAs('sock-1')")
        page.evaluate("() => window.sio.dropConnection('transport close')")
        page.evaluate("() => window.sio.connectAs('sock-2')")
        log = page.evaluate("window.__log")
        drop = next((e for e in log if e["type"] == "disconnect"), None)
        check(drop is not None and drop["prevSid"] == "sock-1" and drop["sid"] is None, f"desconexão sem o socket anterior: {drop}")
        again = [e for e in log if e["type"] == "connect"][-1]
        check(again["prevSid"] == "sock-1" and again["sid"] == "sock-2", f"reconexão sem o socket anterior: {again}")

        # 5. O diário e os registros sobrevivem a um recarregamento.
        before = len(page.evaluate("window.__log"))
        page.reload()
        page.evaluate(FAKE_PAGE)
        page.evaluate(camp.RESULT_HOOK)
        restored = page.evaluate("({log: window.__log.length, results: window.__results.map(r => r.room)})")
        print(f"depois de recarregar: {json.dumps(restored)} (antes: {before} entradas no diário)", flush=True)
        check(restored["log"] >= before and restored["results"] == ["FINAL"], f"o diário não sobreviveu ao recarregamento: {restored}")
        with tempfile.TemporaryDirectory() as tmp:
            os.environ["DIAG_DIR"] = tmp
            saved = json.loads(pathlib.Path(camp.dump_diagnostics("teste")).read_text())["pages"][0]
            check(saved["results"][0]["room"] == "FINAL" and any(e["type"] == "disconnect" for e in saved["log"]),
                  f"diagnóstico salvo incompleto: {saved}")

        # 6. A primeira queda, sem nenhum `connect` visto pelo registro (instalado com o socket já ligado).
        old_first = camp.RESULT_HOOK.replace("let lastSid = window.sio.id || null;", "let lastSid = null;")
        for label, hook, want in (("antes (lastSid nulo)", old_first, None), ("depois", camp.RESULT_HOOK, "sock-1")):
            fresh(page, hook)
            page.evaluate("() => window.sio.dropConnection('transport close')")
            first_drop = next(e for e in page.evaluate("window.__log") if e["type"] == "disconnect")
            print(f"primeira queda, {label}: prevSid={first_drop['prevSid']!r}", flush=True)
            if want is not None:
                check(first_drop["prevSid"] == want, f"primeira queda sem o socket anterior: {first_drop}")
            else:
                check(first_drop["prevSid"] is None, "o registro antigo devia perder o socket anterior na primeira queda")

        # 7. O objeto `window.sio` inteiro é trocado, sem recarregar a página: o envoltório de
        # `showOnlineGameOver` (instalado uma vez) e os ouvintes do socket novo falam com os mesmos mapas.
        def replace_socket(hook):
            fresh(page, hook)
            page.evaluate(SWAP_SOCKET)
            page.evaluate(hook)
            page.evaluate(FINAL_EVENT)
            rec = [r for r in results(page) if r["room"] == "FINAL"]
            return rec

        rec = replace_socket(camp.RESULT_HOOK)
        print(f"socket trocado, registro novo: {json.dumps(rec, ensure_ascii=False)}", flush=True)
        check(len(rec) == 1 and rec[0]["rendered"] is True and rec[0]["text"] == "Vitória! 12 × 9" and rec[0]["sid"] == "sock-new",
              f"socket trocado: evento e tela não se associaram: {rec}")
        check(page.evaluate(camp.RESULT_LOOKUP, "FINAL") is not None, "socket trocado: a busca devia achar o evento renderizado")
        page.evaluate(SEMI_EVENT)
        other = [r for r in results(page) if r["room"] == "SEMI1"][0]
        check(other["ignoredOtherRoom"] is True and other["rendered"] is False, f"socket trocado: evento de outra mesa mal classificado: {other}")
        log7 = page.evaluate("window.__log")
        check(any(e["type"] == "render" and e["sid"] == "sock-new" for e in log7), "socket trocado: o diário da renderização não usou o socket novo")
        try:
            r10 = subprocess.run(["git", "show", "ef3cb25:scripts/e2e-campeonato-completo.py"], capture_output=True, text=True, check=True,
                                 cwd=pathlib.Path(__file__).parent).stdout
            ns = {}
            exec(compile(r10.split('RESULT_HOOK = """', 1)[1].split('"""', 1)[0].join(['RESULT_HOOK = """', '"""']), "r10", "exec"), ns)
            before = replace_socket(ns["RESULT_HOOK"])
            print(f"socket trocado, registro da rodada 10: {json.dumps(before, ensure_ascii=False)}", flush=True)
            check(before and before[0]["rendered"] is False, "o registro da rodada 10 devia perder a associação com o socket trocado")
        except Exception as exc:  # sem o histórico do git, só a demonstração do "antes" é pulada
            print(f"(demonstração do antes pulada: {str(exc)[:120]})", flush=True)

        # 8. Os dois finalistas são validados, em qualquer ordem, e só um pode ter ganho.
        def ended(role, score, text, rendered=True):
            return {"room": "FINAL", "role": role, "score": score, "rendered": rendered, "text": text, "ignoredOtherRoom": False}

        win_ok = ended("p1", {"p1": 12, "p2": 9}, "Vitória! 12 × 9")
        lose_ok = ended("p2", {"p1": 12, "p2": 9}, "Derrota 12 × 9")
        lose_wrong = ended("p2", {"p1": 12, "p2": 9}, "Vitória! 12 × 9")  # o perdedor viu "Vitória"
        lose_missing = ended("p2", {"p1": 12, "p2": 9}, None, rendered=False)  # o perdedor não viu tela nenhuma
        for order in ((0, 1), (1, 0)):
            def pair(loser):
                items = [("Ana", win_ok), ("Beto", loser)]
                return [items[i] for i in order]
            names_ok, ends_ok = zip(*pair(lose_ok))
            camp.DEFECTS.clear()
            check(camp.pick_champion(list(names_ok), list(ends_ok)) == "Ana" and not camp.DEFECTS,
                  f"ordem {order}: finalistas corretos deviam dar o campeão sem defeito: {camp.DEFECTS}")
            for label, loser in (("tela errada", lose_wrong), ("sem tela", lose_missing)):
                names_bad, ends_bad = zip(*pair(loser))
                camp.DEFECTS.clear()
                champion = camp.pick_champion(list(names_bad), list(ends_bad))
                print(f"ordem {order}, perdedor com {label}: campeão {champion}, defeitos {camp.DEFECTS}", flush=True)
                check(champion == "Ana" and len(camp.DEFECTS) == 1 and "Beto" in camp.DEFECTS[0],
                      f"ordem {order}, {label}: a tela do perdedor devia gerar defeito (STRICT=1 falha): {camp.DEFECTS}")
                # O que a linha antiga fazia: parar no primeiro vencedor deixava o perdedor sem conferir.
                camp.DEFECTS.clear()
                old_style = next(n for n, e in pair(loser) if camp.result_of(n, e))
                if order == (0, 1):
                    check(not camp.DEFECTS, f"o código antigo devia deixar o perdedor sem conferir (ordem {order}): {camp.DEFECTS}")
        camp.DEFECTS.clear()
        both = [ended("p1", {"p1": 12, "p2": 9}, "Vitória! 12 × 9"), ended("p1", {"p1": 12, "p2": 9}, "Vitória! 12 × 9")]
        try:
            camp.pick_champion(["Ana", "Beto"], both)
            check(False, "dois vencedores deviam falhar")
        except AssertionError:
            pass
        none_won = [ended("p2", {"p1": 12, "p2": 9}, "Derrota 12 × 9"), ended("p2", {"p1": 12, "p2": 9}, "Derrota 12 × 9")]
        try:
            camp.pick_champion(["Ana", "Beto"], none_won)
            check(False, "nenhum vencedor devia falhar")
        except AssertionError:
            pass
        camp.DEFECTS.clear()
        browser.close()
    if failures:
        for line in failures:
            print(f"FALHOU — {line}", flush=True)
        raise SystemExit(1)
    print("registro do E2E — OK", flush=True)


if __name__ == "__main__":
    main()
