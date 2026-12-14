"""PR #66 (B1), rodada 2: correr DURANTE a distribuição contra a máquina, com interação real (mouse por coordenada,
toque e teclado, nunca locator.click() nem force:true, que esperam o elemento receber eventos e escondem o bloqueio de CSS).

Cenários (P2-066-01, P3-066-02, P3-066-03):
  1) máquina de mão: durante a distribuição a barra tem só Correr (perde 2), o elemento sob o ponto do botão É o botão,
     o clique de mouse corre antes do fim natural da distribuição, a máquina leva 2 uma vez, a distribuição para na hora.
  2) humano de mão: o mesmo, só Correr, vale 2.
  3) toque (tap) em vez de mouse.
  4) jogadas e cantos bloqueados na distribuição: clique de mouse na mão, tecla, chamada direta (humanPlay/humanTruco/
     humanEnvido/humanFlor) não mudam nada.
  5) fim natural da distribuição: a barra volta ao normal sozinha, sem nenhuma ação do jogador.
  6) cancelar a confirmação: a distribuição continua e o placar não muda.
  7) clique repetido: pontuação uma única vez.
  8) desistência que encerra a partida (placar a 1 ponto da meta).
  9) movimento reduzido (prefers-reduced-motion): Correr funciona igual na janela da distribuição.
  10) callbacks antigos invalidados: depois de correr, nada joga, revela ou pontua; a mão seguinte sai uma vez.

Como rodar:  pnpm build && (servidor de produção sem banco, NODE_ENV=test) ;
  BASE_URL=http://localhost:3100 CHROMIUM_PATH=... python3 scripts/e2e-correr-distribuicao-pr66.py
Controle negativo: o mesmo script contra uma build com o CSS anterior (git stash do game.css) FALHA em "o ponto do botão é o botão".
"""
import os
import sys

from playwright.sync_api import sync_playwright

BASE = os.environ.get("BASE_URL", "http://localhost:3100").rstrip("/")
CHROME = os.environ.get("CHROMIUM_PATH")
TIMEOUT = 15_000
FAILS = []
SIDE = "() => [...document.querySelectorAll('#sbtns button')].map(b => b.innerText.replace(/\\s+/g, ' ').trim())"

DEAL = """(mano) => {
  CFG.speed = 3;
  for (let i = 0; i < 40; i++) { TT_G.mano = mano; deal(); if (!TT_G.hFlor.hu && !TT_G.hFlor.ai) break; }
  const deck = makeDeck(), card = id => ({ ...deck.find(c => c.id === id) });
  TT_G.aiHand = ['4-Copas', '5-Ouros', '6-Bastos'].map(card); TT_G.dealt.ai = [...TT_G.aiHand];
  TT_G.pHand = ['1-Espadas', '7-Espadas', '3-Copas'].map(card); TT_G.dealt.hu = [...TT_G.pHand];
  const pc = calcEnvido(TT_G.pHand), ac = calcEnvido(TT_G.aiHand);
  TT_G.envPts = { hu: pc.pts, ai: 0 }; TT_G.hFlor = { hu: pc.hasFlor, ai: ac.hasFlor }; TT_G.bluffing = false;
  renderAll();
  return { mano: TT_G.handMano, turn: TT_G.turn, score: { ...TT_G.score }, handNo: TT_G.handNo, ms: TT_G._dealUntil - Date.now() };
}"""
SNAP = "() => ({ handNo: TT_G.handNo, score: { ...TT_G.score }, table: TT_G.table.length, rw: TT_G.rw.length, truLvl: TT_G.truLvl, pHand: TT_G.pHand.length, phase: TT_G.phase, dealing: dealing(), cls: document.getElementById('game').classList.contains('fx-dealing') })"
# Centro do botão Correr e o que está de fato sob esse ponto (o que receberia o clique ou o toque).
POINT = """() => { const b = document.querySelector('#sbtns .sb-fold'); if (!b) return null;
  const r = b.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
  const el = document.elementFromPoint(x, y);
  return { x, y, hit: !!el && (el === b || b.contains(el)) }; }"""


def check(label, ok, detail=""):
    print(("OK   " if ok else "FALHA") + " " + label + ("" if ok else f" :: {detail}"), flush=True)
    if not ok:
        FAILS.append(label)


def new_page(browser, errors, confirm="accept", reduced=False, touch=False):
    context = browser.new_context(viewport={"width": 393, "height": 852}, is_mobile=True, has_touch=True,
                                  reduced_motion="reduce" if reduced else "no-preference")
    context.add_init_script("localStorage.setItem('truco_ob_done','1'); localStorage.removeItem('truco_save');")
    page = context.new_page()
    page.set_default_timeout(TIMEOUT)
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.route("https://fonts.**", lambda route: route.abort())
    dialogs = []

    def on_dialog(dialog):
        dialogs.append(dialog.message)
        dialog.accept() if confirm == "accept" else dialog.dismiss()
    page.on("dialog", on_dialog)
    page.goto(BASE, wait_until="domcontentloaded")
    page.wait_for_function("() => typeof startGame === 'function' && typeof CHARS !== 'undefined'")
    page.wait_for_timeout(800)
    page.evaluate("""() => { localStorage.removeItem('truco_hist'); closeModal('m-auth');
      localStorage.setItem('truco_local_user', JSON.stringify({id: 990066, name: 'Teste', email: 'teste@exemplo.invalid'}));
      startGame(CHARS[0]); }""")
    page.wait_for_function("() => TT_G && TT_G.pHand && TT_G.pHand.length === 3 && document.getElementById('game').classList.contains('on')")
    page.wait_for_timeout(1500)
    return page, dialogs


def tap_fold(page, touch):
    """Clica/toca no centro do botão Correr SEM esperar nada: se o CSS bloqueia, o evento não chega e nada acontece."""
    p = page.evaluate(POINT)
    check("o ponto do botão Correr é o próprio botão (recebe eventos) durante a distribuição", p is not None and p["hit"], p)
    if touch:
        page.touchscreen.tap(p["x"], p["y"])
    else:
        page.mouse.click(p["x"], p["y"])


def hand_fold(browser, mano, touch=False, label=""):
    errors = []
    page, dialogs = new_page(browser, errors)
    start = page.evaluate(DEAL, mano)
    check(f"{label}: distribuição em curso (janela de {start['ms']:.0f} ms)", start["ms"] > 800, start)
    bar = page.evaluate(SIDE)
    check(f"{label}: durante a distribuição só 'Correr perde 2'", bar == ["Correr perde 2"], bar)
    tap_fold(page, touch)
    page.wait_for_timeout(250)
    snap = page.evaluate(SNAP)
    check(f"{label}: correu ANTES do fim natural da distribuição (confirmação aberta e pontos dados)",
          len(dialogs) == 1 and snap["score"]["ai"] == start["score"]["ai"] + 2, (dialogs, snap))
    check(f"{label}: a distribuição parou na hora (classe fx-dealing removida)", snap["cls"] is False, snap)
    page.wait_for_function(f"() => TT_G.handNo === {start['handNo'] + 1} && TT_G.phase === 'playing'", timeout=TIMEOUT)
    page.wait_for_timeout(3000)  # prazo dos callbacks agendados pela mão anterior (vez da máquina, relógio)
    after = page.evaluate(SNAP)
    check(f"{label}: callbacks antigos não jogaram nem pontuaram; a mão seguinte saiu uma vez",
          after["handNo"] == start["handNo"] + 1 and after["score"]["ai"] == start["score"]["ai"] + 2
          and after["score"]["hu"] == start["score"]["hu"] and after["table"] == 0 and after["rw"] == 0, after)
    check(f"{label}: sem erros na página", not errors, errors)
    page.context.close()


def main():
    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path=CHROME or None, args=["--no-sandbox"])
        print("navegador: chromium", browser.version, flush=True)

        # 1, 2, 3
        hand_fold(browser, "ai", label="1) máquina de mão, mouse")
        hand_fold(browser, "hu", label="2) humano de mão, mouse")
        hand_fold(browser, "ai", touch=True, label="3) máquina de mão, toque")
        hand_fold(browser, "hu", touch=True, label="3b) humano de mão, toque")

        # 3c) cancelamento IMEDIATO (P3-066-02): na mesma tarefa em que humanFold confirma, a distribuição já foi cancelada
        # (sem esperar o 1º callback antigo perceber a geração nova): FX_DEAL nulo, classe fora, nenhuma carta escondida.
        errors = []
        page, dialogs = new_page(browser, errors)
        page.evaluate(DEAL, "ai")
        sync = page.evaluate("""() => { const antes = { fx: FX_DEAL !== null, cls: document.getElementById('game').classList.contains('fx-dealing') };
          humanFold();
          return { antes, fx: FX_DEAL !== null, cls: document.getElementById('game').classList.contains('fx-dealing'),
                   ocultas: [...document.querySelectorAll('#p-hand > *, #ai-bks > *')].filter(e => e.style.visibility === 'hidden').length,
                   piles: document.querySelectorAll('.deck-pile').length }; }""")
        check("3c) cancelamento imediato: dentro do próprio humanFold a distribuição já está cancelada",
              sync["antes"] == {"fx": True, "cls": True} and sync["fx"] is False and sync["cls"] is False and sync["piles"] == 0, sync)
        page.context.close()

        # 4) jogadas e cantos bloqueados por mouse, teclado e chamada direta (humano de mão: a vez é dele)
        errors = []
        page, dialogs = new_page(browser, errors)
        start = page.evaluate(DEAL, "hu")
        before = page.evaluate(SNAP)
        box = page.evaluate("() => { const r = document.querySelector('#p-hand .hc').getBoundingClientRect(); return {x: r.left + r.width / 2, y: r.top + r.height / 2}; }")
        page.mouse.click(box["x"], box["y"])
        page.touchscreen.tap(box["x"], box["y"])
        for key in ["Enter", "Space", "Tab", "t", "e", "f", "1"]:
            page.keyboard.press(key)
        page.evaluate("() => { humanPlay(0); humanTruco(); humanEnvido('envido'); humanFlor('flor'); }")
        page.wait_for_timeout(300)
        now = page.evaluate(SNAP)
        check("4) clique, toque, teclado e chamada direta não jogam nem cantam na distribuição",
              now["table"] == 0 and now["pHand"] == 3 and now["truLvl"] == before["truLvl"] and now["score"] == before["score"], (before, now))
        check("4) nenhuma confirmação de Correr abriu (tecla e toque na mão não correm)", len(dialogs) == 0, dialogs)

        # 5) fim natural da distribuição: a barra volta sozinha (humano de mão: Truco, Envido, Correr)
        page.wait_for_function("() => !dealing()", timeout=TIMEOUT)
        page.wait_for_timeout(300)
        bar = page.evaluate(SIDE)
        check("5) fim natural da distribuição: barra normal restaurada sozinha", len(bar) >= 3 and any(b.startswith("Truco") for b in bar)
              and any(b.startswith("Correr") for b in bar), bar)
        page.context.close()

        # 6) cancelar a confirmação: a distribuição continua e nada muda
        errors = []
        page, dialogs = new_page(browser, errors, confirm="dismiss")
        start = page.evaluate(DEAL, "ai")
        tap_fold(page, False)
        page.wait_for_timeout(250)
        snap = page.evaluate(SNAP)
        check("6) confirmação cancelada: placar igual e distribuição continua", len(dialogs) == 1
              and snap["score"] == start["score"] and snap["cls"] is True, (dialogs, snap))
        page.wait_for_function("() => !dealing()", timeout=TIMEOUT)
        page.wait_for_timeout(300)
        bar = page.evaluate(SIDE)
        check("6) depois do fim da distribuição a barra é a normal e a mão segue", any(b.startswith("Correr") for b in bar), bar)
        page.context.close()

        # 7) clique repetido: uma única pontuação
        errors = []
        page, dialogs = new_page(browser, errors)
        start = page.evaluate(DEAL, "ai")
        p = page.evaluate(POINT)
        page.mouse.click(p["x"], p["y"]); page.mouse.click(p["x"], p["y"]); page.mouse.click(p["x"], p["y"])
        page.evaluate("() => { humanFold(); humanFold(); }")
        page.wait_for_timeout(3500)
        after = page.evaluate(SNAP)
        check("7) clique repetido: 2 pontos uma única vez", after["score"]["ai"] == start["score"]["ai"] + 2 and len(dialogs) == 1, (dialogs, after))
        page.context.close()

        # 8) desistência que encerra a partida (a máquina a 1 ponto da meta)
        errors = []
        page, dialogs = new_page(browser, errors)
        page.evaluate("() => { TT_G.score.ai = TT_G.target - 1; }")
        start = page.evaluate(DEAL, "ai")
        tap_fold(page, False)
        page.wait_for_timeout(300)
        snap = page.evaluate(SNAP)
        check("8) correr na distribuição com a partida no fim: a máquina chega à meta uma vez",
              snap["score"]["ai"] == page.evaluate("() => TT_G.target") and snap["phase"] != "playing", snap)
        page.wait_for_timeout(3500)
        after = page.evaluate(SNAP)
        check("8) nenhuma mão nova nem segunda soma depois do fim", after["handNo"] == snap["handNo"] and after["score"] == snap["score"], (snap, after))
        check("8) sem erros na página", not errors, errors)
        page.context.close()

        # 9) movimento reduzido: sem janela de distribuição, Correr funciona normalmente
        errors = []
        page, dialogs = new_page(browser, errors, reduced=True)
        start = page.evaluate(DEAL, "ai")
        # Com "reduzir movimento" as cartas não voam, mas o ritmo da distribuição (a janela) continua: Correr tem de funcionar nela igual.
        check("9) movimento reduzido: matchMedia reduce ativo", page.evaluate("() => matchMedia('(prefers-reduced-motion: reduce)').matches") is True)
        bar = page.evaluate(SIDE)
        check("9) movimento reduzido: máquina de mão, só Correr na vez dela", bar == ["Correr perde 2"], bar)
        tap_fold(page, False)
        page.wait_for_timeout(300)
        check("9) movimento reduzido: correu e a máquina levou 2",
              page.evaluate("() => TT_G.score.ai") == start["score"]["ai"] + 2)
        check("9) sem erros na página", not errors, errors)
        page.context.close()

        browser.close()
    print(f"\n{len(FAILS)} FALHA(S)" + (": " + "; ".join(FAILS) if FAILS else ""), flush=True)
    sys.exit(1 if FAILS else 0)


if __name__ == "__main__":
    main()
