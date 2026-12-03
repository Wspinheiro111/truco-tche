"""Teste determinístico do registro de resultados do E2E do campeonato (rodada 9).

O E2E guarda, em cada página, o fim das partidas que ela recebe. A versão antiga lia a sala
e o papel do estado global (`window.sioGameState`) dentro de um setTimeout: se o `game_over`
da semifinal chegava quando a página já estava na final, o resultado era guardado com a sala
da final. Aqui o servidor é simulado (socket falso, estado global e mapa de papéis por mesa),
e o evento chega durante a transição semifinal -> final, sem rede nem sorteio de tempo.

    python scripts/e2e-campeonato-hook.py     (CHROMIUM_PATH opcional)

Sai com 1 se o registro novo errar; mostra também o que o antigo fazia.
"""
import importlib.util
import json
import os
import pathlib
import tempfile

from playwright.sync_api import sync_playwright

_spec = importlib.util.spec_from_file_location("e2e_campeonato", pathlib.Path(__file__).with_name("e2e-campeonato-completo.py"))
camp = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(camp)

# O registro antigo (rodada 8), só para mostrar o antes.
OLD_HOOK = """() => {
    window.__results = [];
    window.sio.on('game_over', d => setTimeout(() => {
        window.__results.push({room: window.sioGameState?.roomCode, role: window.sioGameState?.myRole, score: d.score});
    }, 0));
}"""

FAKE_PAGE = """() => {
    const handlers = {};
    window.sio = {id: 'sock-1', on(event, fn) { (handlers[event] = handlers[event] || []).push(fn); },
                  emit() { return true; }, fire(event, data) { (handlers[event] || []).forEach(fn => fn(data)); }};
    window.sioRoom = 'SEMI1';
    window.sioGameState = {roomCode: 'SEMI1', myRole: 'p2', phase: 'playing'};
    window.onlineTableRoles = new Map([['SEMI1', 'p2']]);
    const modal = document.createElement('div');
    modal.id = 'm-online-gameover';
    document.body.appendChild(modal);
}"""

# A página já foi para a final (estado e papel da final) quando chega o game_over da semifinal.
TRANSITION = """() => {
    window.sioRoom = 'FINAL';
    window.sioGameState = {roomCode: 'FINAL', myRole: 'p1', phase: 'playing'};
    window.onlineTableRoles.set('FINAL', 'p1');
    document.getElementById('m-online-gameover').innerText = 'Vitória 12 x 7';
    window.sio.fire('game_over', {roomCode: 'SEMI1', winner: 'p2', score: {p1: 7, p2: 12}});
}"""


def main():
    failures = []
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"))
        page = browser.new_page()
        camp.ALL_PAGES.append(("página de teste", page))

        # Antes: o registro antigo guarda a semifinal com a sala e o papel da final.
        page.goto("about:blank"); page.set_content("<body></body>")
        page.evaluate(FAKE_PAGE)
        page.evaluate(OLD_HOOK)
        page.evaluate(TRANSITION)
        page.wait_for_timeout(50)
        old = page.evaluate("window.__results")[0]
        print(f"registro antigo : sala {old['room']} papel {old['role']} (o evento era da SEMI1, papel p2)", flush=True)
        if (old["room"], old["role"]) != ("FINAL", "p1"):
            failures.append(f"o registro antigo devia errar neste cenário: {old}")

        # Depois: o registro novo guarda a sala e o papel da mesa que acabou.
        page.goto("about:blank"); page.set_content("<body></body>")
        page.evaluate(FAKE_PAGE)
        page.evaluate(camp.RESULT_HOOK)
        page.evaluate(TRANSITION)
        found = page.evaluate(camp.RESULT_LOOKUP, "SEMI1")
        for _ in range(20):
            if found:
                break
            page.wait_for_timeout(25)
            found = page.evaluate(camp.RESULT_LOOKUP, "SEMI1")
        print(f"registro novo   : {json.dumps(found, ensure_ascii=False)}", flush=True)
        if not found:
            failures.append("o resultado da semifinal não foi registrado com a sala do evento")
        else:
            expect = {"room": "SEMI1", "role": "p2", "winner": "p2", "score": {"p1": 7, "p2": 12}, "sid": "sock-1",
                      "curRoom": "FINAL", "stateRoom": "FINAL", "settled": True}
            for key, value in expect.items():
                if found.get(key) != value:
                    failures.append(f"campo {key}: {found.get(key)!r}, esperado {value!r}")
            if found["text"] != "Vitória 12 x 7":
                failures.append(f"texto da tela: {found['text']!r}")
        if page.evaluate(camp.RESULT_LOOKUP, "FINAL") is not None:
            failures.append("o resultado da semifinal foi associado à final")

        # O diário de transições registra o fim e o diagnóstico é salvo em arquivo.
        log_types = [entry["type"] for entry in page.evaluate("window.__log")]
        if "game_over" not in log_types:
            failures.append(f"o diário não registrou o game_over: {log_types}")
        with tempfile.TemporaryDirectory() as tmp:
            os.environ["DIAG_DIR"] = tmp
            path = camp.dump_diagnostics("teste")
            saved = json.loads(pathlib.Path(path).read_text())
            entry = saved["pages"][0]
            if entry["results"][0]["room"] != "SEMI1" or not any(e["type"] == "game_over" for e in entry["log"]):
                failures.append(f"diagnóstico salvo incompleto: {entry}")
            print(f"diagnóstico     : {len(entry['results'])} resultado(s), {len(entry['log'])} entrada(s) no diário", flush=True)
        browser.close()
    if failures:
        for line in failures:
            print(f"FALHOU — {line}", flush=True)
        raise SystemExit(1)
    print("registro do E2E — OK", flush=True)


if __name__ == "__main__":
    main()
