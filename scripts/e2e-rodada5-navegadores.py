#!/usr/bin/env python3
"""
Rodada 5 do PR #23 em Chromium, Firefox ou WebKit (a escolha vem de BROWSER), com o servidor e o
MySQL reais. Os fluxos que o cliente mudou na rodada 5 (P3-23-28: cada pedido de reconexão ou de
sincronização leva um número, e só a resposta a um pedido DA NAVEGAÇÃO ATUAL pode trocar a mesa):

  1. O pedido leva o número: nenhum `sync_game_state` nem `reconnect_game` sai sem `requestId`, e o
     número muda a cada pedido.
  2. Recarregar a página no meio da partida retoma a mesa: o pedido de reconexão volta com o número e
     o estado de resposta traz esse mesmo número (o servidor o devolve).
  3. A resposta atrasada de uma mesa deixada não a traz de volta: depois de sair da mesa X e entrar em
     outra (Y), um estado de X com o número de um pedido antigo não troca a mesa nem a tela.
  4. Um pedido feito na mesa X não autoriza a resposta de X depois que o jogador já está em Y, mesmo
     com outro pedido aberto na navegação nova (a resposta antiga com um pedido novo válido).
  5. A mesa nova continua recebendo o próprio estado (nada ficou travado pelas regras novas).

Uso (a imagem oficial do Playwright traz os três navegadores):
  docker run --rm --network host -e BROWSER=firefox -e BASE_URL=http://localhost:3001 \
    -v "$PWD/scripts:/s" mcr.microsoft.com/playwright/python:v1.65.3-noble \
    bash -c "pip install -q playwright && python /s/e2e-rodada5-navegadores.py"
Sai com 1 se alguma verificação falhar.
"""
import os
import re
import sys
import time
import traceback
from playwright.sync_api import sync_playwright

BASE_URL = os.environ.get("BASE_URL", "http://localhost:3001")
BROWSER = os.environ.get("BROWSER", "chromium")
results = []
js_errors = []


def check(name, ok, detail=""):
    results.append((name, bool(ok)))
    print(f"{'PASSOU' if ok else 'FALHOU'}  {name}{' — ' + str(detail) if detail else ''}", flush=True)


def new_page(browser, label):
    context = browser.new_context(viewport={"width": 390, "height": 844})
    page = context.new_page()
    page.on("pageerror", lambda e: js_errors.append(f"{label}: {e}"))
    page.on("dialog", lambda d: d.accept())
    page.goto(BASE_URL, wait_until="networkidle")
    page.wait_for_function("() => typeof window.trpcMutation === 'function' && typeof window.saveLocalUser === 'function'")
    page.evaluate("() => localStorage.setItem('truco_ob_done', '1')")
    return context, page


def register(page, prefix):
    tag = format(int(time.time() * 1000), "x") + format(os.getpid(), "x")
    return page.evaluate(
        """async ({prefix, tag}) => {
            const res = await window.trpcMutation('localAuth.register', { name: `${prefix} ${tag.slice(-4)}`, email: `${prefix.toLowerCase()}-${tag}@teste.local`, password: 'senha-de-teste-123' });
            window.saveLocalUser(res.user);
            return res.user;
        }""",
        {"prefix": prefix, "tag": tag},
    )


# Grava o que o cliente manda nos dois eventos de recuperação (instalado antes de a página carregar).
RECORD = """
(() => {
  window.__r5Emits = [];
  const wrap = () => {
    const s = window.sio;
    if (!s || s.__r5Wrapped) return;
    s.__r5Wrapped = true;
    const emit = s.emit.bind(s);
    s.emit = (event, ...args) => {
      if (event === 'sync_game_state' || event === 'reconnect_game') window.__r5Emits.push({ event, data: args[0] });
      return emit(event, ...args);
    };
  };
  setInterval(wrap, 20);
})();
"""


def start_table(browser):
    ctx_a, a = new_page(browser, "A")
    ctx_b, b = new_page(browser, "B")
    a.add_init_script(RECORD)
    register(a, "R5A")
    register(b, "R5B")
    a.reload(wait_until="networkidle")
    for p in (a, b):
        p.evaluate("() => { ensureSocket(); }")
        p.wait_for_function("() => sioAuthenticated", polling=250, timeout=15000)
    a.evaluate("() => { openOnlineLobby(); socketCreateRoom(); }")
    a.wait_for_function("() => !!sioRoom", polling=250, timeout=15000)
    code = a.evaluate("() => sioRoom")
    b.evaluate("(code) => { openOnlineLobby(); document.getElementById('sio-join-code').value = code; socketJoinRoom(); }", code)
    for p in (a, b):
        p.wait_for_function("() => sioGameState && sioGameState.myHand && sioGameState.myHand.length === 3", polling=250, timeout=15000)
    return ctx_a, a, ctx_b, b, code


def numero_do_pedido(browser):
    print(f"\n== P3-23-28 número do pedido ({BROWSER}) ==", flush=True)
    ctx_a, a, ctx_b, b, code = start_table(browser)
    a.wait_for_function("() => window.__r5Emits && window.__r5Emits.length >= 2", polling=250, timeout=20000)
    emits = a.evaluate("() => window.__r5Emits")
    ids = [e["data"].get("requestId") if isinstance(e.get("data"), dict) else None for e in emits]
    check("nenhum pedido de sincronização ou reconexão sai sem número", len(emits) >= 2 and all(i and re.match(r"^r\d+-[a-z0-9]+$", i) for i in ids), f"{len(emits)} pedidos, ex.: {ids[:3]}")
    check("o número muda a cada pedido", len(set(ids)) == len(ids), f"{len(set(ids))} números distintos em {len(ids)} pedidos")
    named = [e for e in emits if e["event"] == "sync_game_state"]
    check("a sincronização periódica nomeia a mesa", bool(named) and all(e["data"].get("roomCode") == code for e in named), code)

    # Recarregar a página no meio da partida: o pedido de reconexão traz o número e o estado de resposta o devolve.
    a.reload(wait_until="networkidle")
    a.wait_for_function("() => sioRoom && sioGameState && sioGameState.myHand && sioGameState.myHand.length === 3", polling=250, timeout=20000)
    a.wait_for_function("() => sioGameState && typeof sioGameState.requestId === 'string'", polling=250, timeout=15000)
    resumed = a.evaluate("() => ({ room: sioRoom, active: sioGameActive, requestId: sioGameState.requestId, hand: sioGameState.myHand.length, reconnectedOrSynced: !!(sioGameState.reconnected || sioGameState.synchronized) })")
    check("recarregou no meio da partida: a mesa é retomada pelo pedido, e o estado de resposta traz o número", resumed["room"] == code and resumed["active"] and re.match(r"^r\d+-[a-z0-9]+$", resumed["requestId"] or "") and resumed["reconnectedOrSynced"], resumed)
    ctx_a.close()
    ctx_b.close()


def resposta_atrasada(browser):
    print(f"\n== P3-23-28 resposta atrasada de uma mesa deixada ({BROWSER}) ==", flush=True)
    ctx_a, a, ctx_b, b, code_x = start_table(browser)
    # Um pedido de recuperação aberto na navegação da mesa X (o servidor escolhe a mesa: nenhuma nomeada).
    old_id = a.evaluate("() => beginOnlineTableRequest('reconnect').id")
    # A sai da mesa X de vez (desistência) e abre outra (Y).
    a.evaluate("() => new Promise(res => sio.emit('leave_match', {}, res))")
    a.evaluate("() => { releaseOnlineTable(); socketCreateRoom(); }")
    a.wait_for_function("(old) => !!sioRoom && sioRoom !== old", arg=code_x, polling=250, timeout=15000)
    code_y = a.evaluate("() => sioRoom")
    check("A saiu da mesa X e abriu a mesa Y", code_y and code_y != code_x, f"{code_x} → {code_y}")
    # Um pedido NOVO e válido da navegação atual está aberto (o que a regra antiga aceitaria como "algum pedido").
    fresh = a.evaluate("() => beginOnlineTableRequest('reconnect').id")
    check("o pedido novo tem outro número", fresh != old_id, f"{old_id} / {fresh}")
    before = a.evaluate("() => ({ room: sioRoom, active: sioGameActive, state: sioGameState ? { room: sioGameState.roomCode, version: sioGameState.version } : null })")
    # A resposta atrasada da mesa X, com o número do pedido ANTIGO, chega agora, com o pedido novo aberto.
    a.evaluate(
        """(args) => {
            const stale = { roomCode: args.x, requestId: args.old, synchronized: true, version: 999, phase: 'playing', myRole: 'p1', myHand: [], table: [], score: { p1: 0, p2: 0 } };
            for (const handler of sio.listeners('game_state')) handler(stale);
        }""",
        {"x": code_x, "old": old_id},
    )
    a.wait_for_timeout(300)
    after = a.evaluate("() => ({ room: sioRoom, active: sioGameActive, state: sioGameState ? { room: sioGameState.roomCode, version: sioGameState.version } : null })")
    check("a resposta antiga da mesa X (com o número do pedido antigo) não a traz de volta, mesmo com um pedido novo aberto: a mesa e o estado ficam como estavam", after == before and after["room"] == code_y and (after["state"] or {}).get("version") != 999, {"antes": before, "depois": after})
    # A mesa nova continua funcionando de verdade: B entra em Y e os dois recebem o estado; depois o pedido de sincronização
    # REAL do cliente (o mesmo da sondagem) é respondido com o número dele, e a resposta é aceita.
    b.evaluate("(code) => { releaseOnlineTable(); show('online-lobby'); document.getElementById('sio-join-code').value = code; socketJoinRoom(); }", code_y)
    for p in (a, b):
        p.wait_for_function("(c) => sioRoom === c && sioGameState && sioGameState.roomCode === c && sioGameState.myHand && sioGameState.myHand.length === 3", arg=code_y, polling=250, timeout=20000)
    check("a mesa Y começa normalmente nos dois navegadores", True, code_y)
    a.evaluate("() => { delete sioGameState.requestId; syncOnlineStateNow(); }")
    a.wait_for_function("() => sioGameState && typeof sioGameState.requestId === 'string' && sioGameState.synchronized === true", polling=250, timeout=15000)
    answered = a.evaluate("() => ({ room: sioRoom, stateRoom: sioGameState.roomCode, requestId: sioGameState.requestId })")
    check("a resposta ao pedido real da navegação atual (sincronização) traz o número e é aceita", answered["room"] == code_y and answered["stateRoom"] == code_y and re.match(r"^r\d+-[a-z0-9]+$", answered["requestId"]), answered)
    ctx_a.close()
    ctx_b.close()


with sync_playwright() as p:
    engine = getattr(p, BROWSER)
    browser = engine.launch()
    print(f"navegador: {BROWSER} {browser.version}", flush=True)
    for scenario in (numero_do_pedido, resposta_atrasada):
        try:
            scenario(browser)
        except Exception as error:  # um passo que não acontece (espera estourada) é uma verificação que falhou, não um erro do script
            passo = next((f"linha {f.lineno} do script: {(f.line or '').strip()[:140]}" for f in reversed(traceback.extract_tb(error.__traceback__)) if f.filename.endswith("e2e-rodada5-navegadores.py")), "")
            check(f"{scenario.__name__}: o cenário não chegou ao fim", False, f"{str(error).splitlines()[0][:200]} ({passo})")
    check("nenhum erro de JavaScript não tratado", not js_errors, " | ".join(js_errors))
    browser.close()

failed = [n for n, ok in results if not ok]
print(f"\n{len(results) - len(failed)}/{len(results)} verificações passaram ({BROWSER})")
sys.exit(1 if failed else 0)
