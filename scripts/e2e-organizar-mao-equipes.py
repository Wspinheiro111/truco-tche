"""Organizar a mão em mesas de EQUIPES (2x2 = 4 navegadores, 3x3 = 6 navegadores), servidor real e MySQL, uma sessão
Chromium por jogador, Mesa Presencial. Complementa o e2e-organizar-mao-online.py (1x1, já aprovado).

O que prova (cada item imprime OK/FALHA; sai com código 1 se houver falha):
  E1) TODOS os jogadores organizam, inclusive quem está fora da vez e o próprio jogador da vez: ligam o modo, trocam duas
      cartas, a ordem na tela muda e sioGameState.myHand (a mão do servidor) continua intacta. Nada é enviado ao
      servidor: nenhum emit de jogada, mesa vazia e a vez continua com o mesmo jogador, em todas as telas.
  E2) o jogador da vez toca em Pronto e joga a carta mostrada em 1º lugar (diferente da 1ª do servidor): sai UM
      'play_card' com exatamente esse cardId (emitOnlineGameplayAction embrulhado), a mão do servidor perde esse id e a
      mesa passa a ter 1 carta.
  E3) clique duplo rápido em duas cartas (c[0].click(); c[1].click() no mesmo evaluate) emite UMA só jogada.
  E4) a vez passa ao próximo jogador, a ordem que ele organizou antes (fora da vez) continua valendo na mesma mão (e
      tocar numa carta com o modo ligado não joga) e a jogada dele também usa a carta mostrada em 1º lugar.
  E5) mão nova (um jogador corre pelo botão #og-actions .sb-fold): em todos os navegadores o modo Organizar volta
      desligado, nenhuma carta fica marcada e a ordem na tela = ordem do servidor.
  E6) sem erros de página (pageerror) em nenhum navegador.

Como rodar (banco descartável; servidor com mãos combinadas, como no e2e-correr-equipes.py):
  BASE_URL=http://localhost:3103 MODE=2v2 CHROMIUM_PATH=… python3 scripts/e2e-organizar-mao-equipes.py
  BASE_URL=http://localhost:3105 MODE=3v3 CHROMIUM_PATH=… python3 scripts/e2e-organizar-mao-equipes.py
O cadastro é limitado por IP (30 por hora): IP_PREFIX=10.77.3 troca o prefixo do X-Forwarded-For usado pelos jogadores.
O relógio de 30 s da vez joga sozinho: o roteiro é rápido por vez; se uma jogada automática estragar a rodada, rode de novo.
"""
import importlib.util
import json
import os
import sys
import traceback

from playwright.sync_api import expect, sync_playwright

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("correr_equipes", os.path.join(HERE, "e2e-correr-equipes.py"))
eq = importlib.util.module_from_spec(spec)
spec.loader.exec_module(eq)

BASE, CHROME, TIMEOUT, VIEW = eq.BASE, eq.CHROME, eq.TIMEOUT, eq.VIEW
MODE = os.environ.get("MODE", "2v2")
COUNTS = {"2v2": 4, "3v3": 6}
FAILS = []
OKS = []

IDS = "() => [...document.querySelectorAll('#og-my-hand .hc')].map(e => e.dataset.cardId)"
SRV = "() => (window.sioGameState?.myHand || []).map(c => c.id)"
TABLE_LEN = "() => (window.sioGameState?.table || []).length"
TABLE_JSON = "() => JSON.stringify(window.sioGameState?.table || [])"
REF = """() => { const s = window.sioGameState || {}; const v = s.vira ? (s.vira.id || String(s.vira.rank) + String(s.vira.suit)) : '';
  return [s.roomCode || '', s.handMano || s.mano || '', v].join('|'); }"""
BTN = "#og-hhint ~ .hand-org-btn"
GAMEPLAY_EMITS = ("team_play_card", "team_action", "play_card", "call_truco", "call_envido", "call_flor")


def check(label, ok, detail=""):
    text = json.dumps(detail, ensure_ascii=False) if not isinstance(detail, str) else detail
    if len(text) > 300:
        text = text[:300] + "…"
    print(("OK    " if ok else "FALHA ") + label + (f" :: {text}" if text and (not ok or os.environ.get("VERBOSE", "1") == "1") else ""),
          flush=True)
    (OKS if ok else FAILS).append(label)


def ids(page):
    return page.evaluate(IDS)


def srv(page):
    return page.evaluate(SRV)


def btn_text(page):
    return page.locator(BTN).inner_text().strip()


def toggle(page):
    page.locator(BTN).click()
    page.wait_for_timeout(80)


def pick(page, card_id):
    page.locator(f'#og-my-hand .hc[data-card-id="{card_id}"]').click()
    page.wait_for_timeout(80)


class PatchedBrowser:
    """Só para o prefixo do IP (cadastro é limitado por IP); o resto é o browser de verdade."""

    def __init__(self, browser):
        self._b = browser

    def new_context(self, **kw):
        prefix = os.environ.get("IP_PREFIX")
        if prefix:
            headers = dict(kw.get("extra_http_headers") or {})
            seat = headers.get("X-Forwarded-For", "").rsplit(".", 1)[-1] or "1"
            headers["X-Forwarded-For"] = f"{prefix}.{seat}"
            kw["extra_http_headers"] = headers
        return self._b.new_context(**kw)

    def __getattr__(self, name):
        return getattr(self._b, name)


INSTRUMENT = """() => {
  window.__plays = []; window.__emits = []; window.__sioEmits = [];
  const orig = window.emitOnlineGameplayAction;
  window.emitOnlineGameplayAction = function (name, payload, cb) {
    window.__emits.push(name);
    if (name === 'play_card') window.__plays.push(payload && payload.cardId);
    return orig.apply(this, arguments);
  };
  const oe = sio.emit;
  sio.emit = function (ev) { window.__sioEmits.push(ev); return oe.apply(this, arguments); };
}"""
RESET_EMITS = "() => { window.__plays = []; window.__emits = []; window.__sioEmits = []; }"
EMITS = "() => ({plays: window.__plays, emits: window.__emits, sio: window.__sioEmits})"


def setup_table(browser, count, errors):
    mode = "2v2" if count == 4 else "3v3"
    pages = [eq.open_player(browser, mode, seat, errors) for seat in range(1, count + 1)]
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
    return pages


def wait_new_hand(pages, old_ref=None):
    """Mão em andamento com 3 cartas na tela e a mesa vazia; com old_ref, só vale uma mão de outra identidade."""
    cond = """(oldRef) => { const s = window.sioGameState; const ref = (%s)();
      return s?.isTeamGame && s.phase === 'playing' && (s.table || []).length === 0 && (s.myHand || []).length === 3
        && document.querySelectorAll('#og-my-hand .hc').length === 3 && (!oldRef || ref !== oldRef); }""" % REF
    for page in pages:
        page.wait_for_function(cond, arg=old_ref, timeout=TIMEOUT * 2)


def run(browser, count, errors):
    mode = "2v2" if count == 4 else "3v3"
    pages = setup_table(browser, count, errors)
    by_role = {page.evaluate(VIEW)["role"]: page for page in pages}
    roles = sorted(by_role)
    check(f"{mode}: mesa montada com {count} navegadores (cada um com 3 cartas)", len(by_role) == count, roles)
    for page in pages:
        page.evaluate(INSTRUMENT)
    wait_new_hand(pages)
    for page in pages:
        page.wait_for_function("() => !fxDealLocked()", timeout=15000)

    def views():
        return {r: by_role[r].evaluate(VIEW) for r in roles}

    st = views()
    turn0 = st["p1"]["turn"]
    ref0 = by_role["p1"].evaluate(REF)
    check(f"{mode}: mão em andamento, mesa vazia, vez do {turn0}, todos os navegadores concordam",
          all(v["turn"] == turn0 and v["table"] == 0 for v in st.values()), {r: (v["turn"], v["table"]) for r, v in st.items()})

    # ---- E1: todos organizam (a vez e os de fora dela).
    orig, expected = {}, {}
    for r in roles:
        pg = by_role[r]
        orig[r] = srv(pg)
        on_screen = ids(pg)
        toggle(pg)
        pronto = btn_text(pg)
        pick(pg, orig[r][0])
        pick(pg, orig[r][1])
        expected[r] = [orig[r][1], orig[r][0], orig[r][2]]
        shown = ids(pg)
        role_label = "da vez" if r == turn0 else "fora da vez"
        check(f"{mode} E1: {r} ({role_label}) organizou: antes a tela seguia o servidor, botão virou 'Pronto', as duas cartas trocaram",
              on_screen == orig[r] and pronto == "Pronto" and shown == expected[r] and shown != orig[r],
              {"antes": on_screen, "botao": pronto, "depois": shown, "esperado": expected[r]})
        check(f"{mode} E1: {r} segue com a mão do servidor intacta (sioGameState.myHand)", srv(pg) == orig[r], [srv(pg), orig[r]])
    st = views()
    check(f"{mode} E1: cada tela manteve a própria ordem organizada (nenhuma interferiu na outra)",
          all(ids(by_role[r]) == expected[r] for r in roles), {r: ids(by_role[r]) for r in roles})
    sent = {r: by_role[r].evaluate(EMITS) for r in roles}
    nothing = all(not s["plays"] and not any(e in GAMEPLAY_EMITS for e in s["emits"] + s["sio"]) for s in sent.values())
    check(f"{mode} E1: nada foi enviado ao servidor por organizar (nenhum emit de jogada/ação em nenhum navegador)", nothing, sent)
    check(f"{mode} E1: mesa continua vazia e a vez continua com {turn0}, em todas as telas",
          all(v["turn"] == turn0 and v["table"] == 0 and v["phase"] == "playing" for v in st.values()),
          {r: (v["turn"], v["table"], v["phase"]) for r, v in st.items()})
    by_role[turn0].screenshot(path=os.path.join(eq.SHOTS, f"og-equipes-{mode}-1-organizando.png"))
    for page in pages:
        page.evaluate(RESET_EMITS)

    # ---- E2: o jogador da vez toca em Pronto e joga a carta mostrada em 1º.
    a = by_role[turn0]
    on_hint = a.locator("#og-hhint").inner_text()
    toggle(a)
    check(f"{mode} E2: {turn0} tocou em Pronto: botão voltou a 'Organizar'", "Organizar" in btn_text(a), btn_text(a))
    first_a = ids(a)[0]
    check(f"{mode} E2: a carta em 1º lugar na tela de {turn0} difere da 1ª do servidor e é a organizada",
          first_a != orig[turn0][0] and first_a == expected[turn0][0], [first_a, orig[turn0][0]])
    a.screenshot(path=os.path.join(eq.SHOTS, f"og-equipes-{mode}-2-pronto-na-vez.png"))
    pick(a, first_a)  # clique normal na carta (modo desligado = joga)
    for page in pages:
        page.wait_for_function("() => (window.sioGameState?.table || []).length === 1", timeout=TIMEOUT)
    a.wait_for_timeout(600)
    sent_a = a.evaluate(EMITS)
    check(f"{mode} E2: saiu UM play_card de {turn0}, com exatamente o cardId mostrado em 1º ({first_a})",
          sent_a["plays"] == [first_a], sent_a)
    check(f"{mode} E2: o servidor tirou exatamente essa carta da mão de {turn0} (ficaram 2 cartas)",
          first_a not in srv(a) and len(srv(a)) == 2 and sorted(srv(a) + [first_a]) == sorted(orig[turn0]), [srv(a), first_a, orig[turn0]])
    tables = {r: by_role[r].evaluate(TABLE_LEN) for r in roles}
    check(f"{mode} E2: a mesa passou a ter 1 carta em todas as telas, com a carta jogada",
          all(n == 1 for n in tables.values()) and all(first_a in by_role[r].evaluate(TABLE_JSON) for r in roles),
          [tables, by_role[turn0].evaluate(TABLE_JSON)])
    others_sent = {r: by_role[r].evaluate(EMITS)["plays"] for r in roles if r != turn0}
    check(f"{mode} E2: nenhum outro jogador enviou jogada", all(not p for p in others_sent.values()), others_sent)
    check(f"{mode} E2: os que seguem organizando (fora da vez) mantêm modo e ordem na mesma mão",
          all(ids(by_role[r]) == expected[r] and btn_text(by_role[r]) == "Pronto" for r in roles if r != turn0),
          {r: (ids(by_role[r]), btn_text(by_role[r])) for r in roles if r != turn0})

    # ---- E3 + E4: a vez passa ao próximo; a ordem que ele organizou antes continua; clique duplo = uma jogada só.
    turns = {by_role[r].evaluate(VIEW)["turn"] for r in roles}
    b_role = next(iter(turns)) if len(turns) == 1 else None
    check(f"{mode} E4: a vez passou a outro jogador, igual em todas as telas (era {turn0})",
          b_role is not None and b_role != turn0, [sorted(turns), turn0])
    if b_role is None or b_role == turn0:
        raise RuntimeError("a vez não passou; o roteiro não continua")
    b = by_role[b_role]
    check(f"{mode} E4: a ordem organizada por {b_role} fora da vez continua valendo (mesma mão)",
          ids(b) == expected[b_role] and srv(b) == orig[b_role], [ids(b), expected[b_role], srv(b)])
    hint_b = b.locator("#og-hhint").inner_text()
    check(f"{mode} E4: com o modo ainda ligado na vez de {b_role}, a dica manda tocar em Pronto para jogar",
          "Pronto" in hint_b and btn_text(b) == "Pronto", [hint_b, btn_text(b)])
    b.evaluate(RESET_EMITS)
    pick(b, expected[b_role][0])
    check(f"{mode} E4: tocar numa carta com Organizar ligado NÃO joga (mesa segue com 1 carta, vez de {b_role}, nenhum emit)",
          b.evaluate(TABLE_LEN) == 1 and b.evaluate(VIEW)["turn"] == b_role and not b.evaluate(EMITS)["plays"],
          [b.evaluate(TABLE_LEN), b.evaluate(VIEW)["turn"], b.evaluate(EMITS)])
    pick(b, expected[b_role][0])  # desmarca
    toggle(b)
    check(f"{mode} E4: {b_role} tocou em Pronto: botão voltou a 'Organizar'", "Organizar" in btn_text(b), btn_text(b))
    first_b = ids(b)[0]
    check(f"{mode} E4: a carta em 1º lugar na tela de {b_role} difere da 1ª do servidor",
          first_b != orig[b_role][0] and first_b == expected[b_role][0], [first_b, orig[b_role][0]])
    b.evaluate(RESET_EMITS)
    b.evaluate("() => { const c = [...document.querySelectorAll('#og-my-hand .hc')]; c[0].click(); c[1].click(); }")
    for page in pages:
        page.wait_for_function("() => (window.sioGameState?.table || []).length === 2", timeout=TIMEOUT)
    b.wait_for_timeout(1000)
    sent_b = b.evaluate(EMITS)
    check(f"{mode} E3: clique duplo rápido em duas cartas emitiu UMA só jogada", len(sent_b["plays"]) == 1, sent_b)
    check(f"{mode} E4: a jogada de {b_role} foi a carta mostrada em 1º lugar ({first_b})", sent_b["plays"][:1] == [first_b], sent_b)
    check(f"{mode} E4: o servidor tirou exatamente essa carta da mão de {b_role} (ficaram 2 cartas)",
          first_b not in srv(b) and len(srv(b)) == 2 and sorted(srv(b) + [first_b]) == sorted(orig[b_role]), [srv(b), first_b])
    check(f"{mode} E4: a mesa tem 2 cartas em todas as telas e a vez passou a um terceiro jogador",
          all(by_role[r].evaluate(TABLE_LEN) == 2 for r in roles)
          and len({by_role[r].evaluate(VIEW)["turn"] for r in roles}) == 1
          and by_role["p1"].evaluate(VIEW)["turn"] not in (turn0, b_role),
          [{r: by_role[r].evaluate(TABLE_LEN) for r in roles}, by_role["p1"].evaluate(VIEW)["turn"]])
    b.screenshot(path=os.path.join(eq.SHOTS, f"og-equipes-{mode}-3-depois-do-clique-duplo.png"))

    # ---- E5: mão nova (um jogador de fora da vez corre) e o modo Organizar não sobrevive.
    now_turn = by_role["p1"].evaluate(VIEW)["turn"]
    still_org = [r for r in roles if r not in (turn0, b_role)]
    folder = next(r for r in still_org if r != now_turn)
    old_ref = by_role["p1"].evaluate(REF)
    modes_before = {r: btn_text(by_role[r]) for r in roles}
    check(f"{mode} E5: antes da mão nova, quem não jogou segue com Organizar ligado ('Pronto') e a ordem trocada",
          all(modes_before[r] == "Pronto" and ids(by_role[r]) == expected[r] for r in still_org),
          {r: (modes_before[r], ids(by_role[r])) for r in still_org})
    fold_bar = by_role[folder].evaluate(eq.BAR)
    check(f"{mode} E5: {folder} (fora da vez) vê o botão de Correr", any(x.startswith("Correr") for x in fold_bar), fold_bar)
    by_role[folder].locator("#og-actions .sb-fold").click()
    wait_new_hand(pages, old_ref)
    new_state = {}
    for r in roles:
        pg = by_role[r]
        new_state[r] = {"botao": btn_text(pg), "pressed": pg.locator(BTN).get_attribute("aria-pressed"),
                        "marcadas": pg.evaluate("() => document.querySelectorAll('#og-my-hand .hc.org').length"),
                        "tela": ids(pg), "servidor": srv(pg)}
    check(f"{mode} E5: mão nova em todos os navegadores (outra identidade de mão, mesa vazia, 3 cartas)",
          all(by_role[r].evaluate(REF) != old_ref for r in roles), [old_ref, by_role["p1"].evaluate(REF)])
    check(f"{mode} E5: em todos os navegadores o modo Organizar voltou desligado (botão 'Organizar', aria-pressed=false, nada marcado)",
          all("Organizar" in s["botao"] and s["pressed"] == "false" and s["marcadas"] == 0 for s in new_state.values()),
          {r: (s["botao"], s["pressed"], s["marcadas"]) for r, s in new_state.items()})
    check(f"{mode} E5: em todos os navegadores a ordem na tela = ordem do servidor na mão nova",
          all(s["tela"] == s["servidor"] and len(s["servidor"]) == 3 for s in new_state.values()),
          {r: (s["tela"], s["servidor"]) for r, s in new_state.items()})
    for page in pages:
        page.wait_for_function("() => !fxDealLocked()", timeout=15000)
    page_ok = all("Organizar" in btn_text(by_role[r]) and ids(by_role[r]) == srv(by_role[r]) for r in roles)
    check(f"{mode} E5: passada a distribuição, segue desligado e na ordem do servidor", page_ok,
          {r: (btn_text(by_role[r]), ids(by_role[r]), srv(by_role[r])) for r in roles})
    by_role[roles[-1]].screenshot(path=os.path.join(eq.SHOTS, f"og-equipes-{mode}-4-mao-nova.png"))
    return pages


def main():
    if MODE not in COUNTS:
        print(f"MODE inválido: {MODE!r} (use 2v2 ou 3v3)", flush=True)
        sys.exit(2)
    count = COUNTS[MODE]
    errors = []
    pages = []
    with sync_playwright() as p:
        raw = p.chromium.launch(executable_path=CHROME or None, args=["--no-sandbox"])
        print("navegador: chromium", raw.version, f"| mesa {MODE} ({count} navegadores) em {BASE}", flush=True)
        try:
            pages = run(PatchedBrowser(raw), count, errors)
        except Exception:
            check(f"{MODE}: o roteiro terminou sem exceção", False, traceback.format_exc()[-1500:])
        relevant = [e for e in errors if "ResizeObserver" not in e]
        check(f"{MODE} E6: sem erros de página (pageerror) em nenhum navegador", not relevant, relevant)
        raw.close()
    print(f"\n{len(OKS)} OK, {len(FAILS)} FALHA(S)" + (": " + "; ".join(FAILS) if FAILS else ""), flush=True)
    sys.exit(1 if FAILS else 0)


if __name__ == "__main__":
    main()
