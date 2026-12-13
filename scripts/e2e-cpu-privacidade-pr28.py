"""PR #28, rodada 6 (regra da casa de privacidade, W9 06/12; P2-028-R5-02 e P2-028-R5-03): jogo contra o
computador num navegador de verdade (Chrome), com mãos combinadas.

O que confere:
  A) mão normal com envido aceito que a máquina ganha: durante a mão nenhuma carta da máquina aparece de frente
     (só as jogadas, na mesa); o replay não abre com a partida em andamento; quando a mão acaba, o quadro
     "Cartas mostradas" aparece na mesa, por cima, com as 2 cartas do envido da máquina, e só elas.
  B) falta envido aceita que fecha a partida: as cartas de quem ganhou aparecem DENTRO da tela de fim (m-go), sem
     nada por cima; o replay da partida terminada abre e nenhum quadro mostra carta da máquina; o histórico
     (truco_hist) não tem carta da máquina.
  C) contra-flor e o resto aceita que fecha a partida: as 3 cartas da flor dos dois lados dentro da tela de fim.
  D) contra-flor e o resto recusada que fecha a partida: a tela de fim não mostra cartas.

Como rodar (o modo contra o computador não precisa de banco):
  pnpm build
  NODE_ENV=production PORT=3100 JWT_SECRET=segredo-e2e-bem-comprido-123456 \\
    VAPID_PUBLIC_KEY=B$(python3 -c "print('A'*86)") node dist/index.js &
  BASE_URL=http://localhost:3100 \\
    CHROMIUM_PATH=/root/.cache/puppeteer/chrome/linux-158.0.8127.88/chrome-linux64/chrome \\
    SHOTS=/tmp python3 scripts/e2e-cpu-privacidade-pr28.py

As capturas de tela vão para SHOTS (cpu-*.png). O jogo é guiado pelas funções globais da própria página
(startGame, humanEnvido, humanPlay...) e pelos botões dos painéis; as mãos são combinadas depois da distribuição.
"""
import json
import os
import sys

from playwright.sync_api import sync_playwright

BASE = os.environ.get("BASE_URL", "http://localhost:3100").rstrip("/")
CHROME = os.environ.get("CHROMIUM_PATH", "/root/.cache/puppeteer/chrome/linux-158.0.8127.88/chrome-linux64/chrome")
SHOTS = os.environ.get("SHOTS", "/tmp")
# Tamanho da tela (padrão: celular de 393×852); VIEWPORT=360x640 confere um celular pequeno.
VW, VH = (int(x) for x in os.environ.get("VIEWPORT", "393x852").split("x"))
FAILS = []


def check(label, ok, detail=""):
    print(("OK   " if ok else "FALHA") + " " + label + ("" if ok else f" :: {detail}"))
    if not ok:
        FAILS.append(label)


# Mãos combinadas, com as cartas de verdade do baralho do jogo (valor de truco e de envido certos).
SETUP = """(cfg) => {
  const deck = makeDeck(), card = id => ({ ...deck.find(c => c.id === id) });
  const ph = cfg.hu.map(card), ah = cfg.ai.map(card);
  const pc = calcEnvido(ph), ac = calcEnvido(ah);
  markAction('e2e-mãos');
  Object.assign(TT_G, { pHand: ph, aiHand: ah, envPts: { hu: pc.pts, ai: ac.pts }, hFlor: { hu: pc.hasFlor, ai: ac.hasFlor },
    score: cfg.score, handMano: 'hu', turn: 'hu', phase: 'playing', table: [], rw: [], done: [], showdown: [] });
  renderAll();
  return { hu: TT_G.envPts.hu, ai: TT_G.envPts.ai, flor: TT_G.hFlor };
}"""

# Cartas da máquina que estão à vista agora (imagem de frente ou legenda), fora da mesa (cartas jogadas são públicas).
AI_FACES_VISIBLE = """(ids) => {
  const byId = Object.fromEntries(makeDeck().map(c => [c.id, c]));
  const srcs = ids.map(id => cimg(byId[id])).filter(Boolean);
  const visible = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && el.closest('.hidden') === null; };
  const hits = [];
  document.querySelectorAll('img').forEach(img => {
    const src = img.getAttribute('src') || '';
    if (srcs.some(s => src === s || src.endsWith(s)) && visible(img)) hits.push(img.closest('[id]')?.id || img.className || 'img');
  });
  return hits;
}"""

# Cada linha de um quadro de cartas mostradas: o rótulo e as cartas (pela imagem, de volta ao id do baralho).
ROWS = """(sel) => {
  const bySrc = Object.fromEntries(makeDeck().map(c => [cimg(c), c.id]));
  return [...document.querySelectorAll(sel)].map(row => ({
    label: (row.querySelector('[class$="-lbl"]') || {}).textContent || '',
    cards: [...row.querySelectorAll('.tc img')].map(i => bySrc[i.getAttribute('src')] || i.getAttribute('src')),
  }));
}"""

# O elemento do topo no centro de cada carta tem de ser a própria carta (nada por cima).
CARDS_ON_TOP = """(sel) => [...document.querySelectorAll(sel)].map(card => {
  const r = card.getBoundingClientRect();
  const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  return { ok: !!top && (top === card || card.contains(top)), w: Math.round(r.width), h: Math.round(r.height),
    inView: r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth, text: card.textContent.trim() };
})"""


def new_page(browser, errors):
    context = browser.new_context(viewport={"width": VW, "height": VH}, is_mobile=True, has_touch=True)
    # O jogo contra o computador pede uma conta no aparelho; para o teste, basta uma conta local de mentira.
    context.add_init_script("localStorage.setItem('truco_ob_done','1'); localStorage.removeItem('truco_save');")
    page = context.new_page()
    page.set_default_timeout(15_000)
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.route("https://fonts.**", lambda route: route.abort())
    page.goto(BASE, wait_until="domcontentloaded")
    page.wait_for_function("() => typeof startGame === 'function' && typeof CHARS !== 'undefined'")
    page.wait_for_timeout(800)
    # Sem banco, a conferência da sessão no carregamento apaga a conta local; ela volta logo antes de começar.
    page.evaluate("""() => { localStorage.removeItem('truco_hist'); closeModal('m-auth');
      localStorage.setItem('truco_local_user', JSON.stringify({id: 990001, name: 'Teste E2E', email: 'e2e@test.local'}));
      startGame(CHARS[0]); }""")
    page.wait_for_function("() => TT_G && TT_G.pHand && TT_G.pHand.length === 3 && document.getElementById('game').classList.contains('on')")
    page.wait_for_timeout(1800)  # animação da distribuição
    return page


def shot(page, name):
    path = os.path.join(SHOTS, f"cpu-{name}{'' if (VW, VH) == (393, 852) else f'-{VW}x{VH}'}.png")
    page.screenshot(path=path)
    print("     captura:", path)
    return path


def scenario_hand_end(browser):
    print("\nA) mão normal: envido aceito que a máquina ganha; cartas só no fim da mão")
    errors = []
    page = new_page(browser, errors)
    ai = ["7-Copas", "6-Copas", "4-Ouros"]
    pts = page.evaluate(SETUP, {"hu": ["1-Espadas", "1-Bastos", "4-Copas"], "ai": ai, "score": {"hu": 0, "ai": 0}})
    check("mãos combinadas (máquina 33 de envido)", pts["ai"] == 33, pts)
    check("início da mão: nenhuma carta da máquina de frente", page.evaluate(AI_FACES_VISIBLE, ai) == [], page.evaluate(AI_FACES_VISIBLE, ai))
    # Você canta Envido pelo painel (botões de verdade); a máquina, com 33, quer.
    # Com 33 a máquina às vezes sobe para Real Envido (Math.random < blefe): fixa o sorteio para ela só querer.
    page.evaluate("() => { Math.random = () => 0.99; }")
    page.evaluate("() => openEnvidoPick()")
    page.locator("#mep-btns button", has_text="Envido").first.click()
    # PR #51 (pedido de 13/12): no Quero, o painel mostra os pontos dos dois (só os números, nenhuma carta).
    page.wait_for_function("() => !document.getElementById('pts-reveal').classList.contains('hidden')", timeout=12_000)
    panel = page.evaluate("() => ['pr-hu','pr-ai','pr-hu-w','pr-ai-w'].map(id => document.getElementById(id).textContent)")
    check("durante a revelação do envido aparecem os pontos dos dois", panel[:2] == [str(pts["hu"]), "33"] and panel[3] == "✓ Vencedor!", panel)
    check("durante a revelação do envido: nenhuma carta da máquina de frente", page.evaluate(AI_FACES_VISIBLE, ai) == [], page.evaluate(AI_FACES_VISIBLE, ai))
    page.wait_for_timeout(700)  # a entrada dos quadros (animação reveal de 0,4 s)
    shot(page, "envido-pontos-dos-dois")
    page.wait_for_function("() => TT_G.envRes === true && TT_G.phase === 'playing'", timeout=12_000)
    check("depois da revelação o painel fecha e fica vazio", page.evaluate(
        "() => document.getElementById('pts-reveal').classList.contains('hidden') && ['pr-hu','pr-ai'].every(id => document.getElementById(id).textContent === '')"))
    check("envido resolvido: 2 para a máquina", page.evaluate("() => TT_G.score") == {"hu": 0, "ai": 2}, page.evaluate("() => TT_G.score"))
    check("envido ganho, mas a mão não acabou: nada mostrado ainda", page.evaluate(
        "() => { const b = document.getElementById('g2-show'); return !b || b.classList.contains('hidden') || b.dataset.hand !== String(TT_G.handNo); }"))
    check("meio da mão: nenhuma carta da máquina de frente", page.evaluate(AI_FACES_VISIBLE, ai) == [], page.evaluate(AI_FACES_VISIBLE, ai))
    # O replay da partida em andamento não abre.
    page.evaluate("() => openReplayFromGO()")
    check("o replay não abre com a partida em andamento", page.evaluate(
        "() => document.getElementById('game').classList.contains('on') && !document.getElementById('replay-scr').classList.contains('on')"))
    # Primeira vaza: você joga o Ás de Espadas e a máquina responde.
    page.evaluate("() => humanPlay(TT_G.pHand.findIndex(c => c.id === '1-Espadas'))")
    page.wait_for_function("() => TT_G.rw.length === 1 && TT_G.turn === 'hu' && TT_G.table.length === 0", timeout=12_000)
    unplayed = page.evaluate("() => TT_G.aiHand.map(c => c.id)")
    check("depois da 1ª vaza: as cartas que a máquina ainda tem não aparecem", page.evaluate(AI_FACES_VISIBLE, unplayed) == [], page.evaluate(AI_FACES_VISIBLE, unplayed))
    shot(page, "a-meio-da-mao")
    # Segunda vaza: você ganha a mão. A máquina fica com uma carta sem jogar.
    page.evaluate("() => humanPlay(TT_G.pHand.findIndex(c => c.id === '1-Bastos'))")
    page.wait_for_function("() => TT_G._handEnding === true || TT_G.handNo > 1", timeout=12_000)
    left = page.evaluate("() => TT_G.handNo === 1 ? TT_G.aiHand.map(c => c.id) : null")
    page.wait_for_function("() => { const b = document.getElementById('g2-show'); return b && !b.classList.contains('hidden'); }")
    page.wait_for_timeout(400)
    rows = page.evaluate(ROWS, "#g2-show .g2-show-row")
    check("fim da mão: o quadro mostra só o envido da máquina (33) com o 7 e o 6 de Copas",
          rows == [{"label": "Gauchão · Envido 33", "cards": ["7-Copas", "6-Copas"]}], rows)
    on_top = page.evaluate(CARDS_ON_TOP, "#g2-show .tc")
    check("fim da mão: as 2 cartas aparecem, inteiras na tela e sem nada por cima", len(on_top) == 2 and all(c["ok"] and c["inView"] for c in on_top), on_top)
    if left:
        others = [c for c in left if c not in ("7-Copas", "6-Copas")]
        check("a carta da máquina que não foi jogada nem mostrada não aparece", page.evaluate(AI_FACES_VISIBLE, others) == [], others)
    shot(page, "a-fim-da-mao")
    check("sem erros na página", errors == [], errors)
    page.context.close()


def finish_and_check_modal(page, expect_rows, name):
    page.wait_for_function("() => TT_G.phase === 'game_over'", timeout=12_000)
    page.wait_for_function("() => !document.getElementById('m-go').classList.contains('hidden')")
    page.wait_for_timeout(900)  # animação de entrada do cartão
    rows = page.evaluate(ROWS, "#m-go #go-show .go-show-row")
    check(f"{name}: a tela de fim tem a seção Cartas mostradas com as linhas certas",
          rows == [{"label": label, "cards": cards} for label, cards in expect_rows], rows)
    on_top = page.evaluate(CARDS_ON_TOP, "#m-go #go-show .tc")
    check(f"{name}: as cartas estão por cima (nada as cobre) e dentro da tela",
          len(on_top) == sum(len(w[1]) for w in expect_rows) and all(c["ok"] and c["inView"] for c in on_top), on_top)
    return shot(page, name)


def replay_and_history_clean(page, ai_ids, allowed):
    """O replay da partida terminada e o histórico não mostram cartas da máquina fora das cartas mostradas."""
    page.locator("#m-go button", has_text="Ver Replay").click()
    page.wait_for_function("() => document.getElementById('replay-scr').classList.contains('on')")
    total = page.evaluate("() => (_replayData && _replayData.events || []).length")
    seen = set()
    for i in range(total):
        page.evaluate(f"() => jumpReplay({i})")
        alts = page.evaluate("() => [...document.querySelectorAll('#rp-ai-cards img')].map(i => i.alt)")
        seen.update(alts)
    forbidden = [a for a in seen if a.replace(" ", "-") in ai_ids and a.replace(" ", "-") not in allowed]
    check("replay: nenhum quadro mostra carta da máquina que não foi jogada nem mostrada", forbidden == [], sorted(seen))
    hist = page.evaluate("() => localStorage.getItem('truco_hist') || ''")
    events = json.loads(hist)[0]["replay"]["events"] if hist else []
    leaked = [ev for ev in events if ev["type"] != "showdown" and any(i in json.dumps(ev) for i in ai_ids if i not in allowed)]
    check("histórico: sem mãos inteiras e sem carta escondida da máquina", "aiCards" not in hist and "huCards" not in hist and not leaked, leaked[:2])
    return total


def scenario_falta(browser):
    print("\nB) falta envido aceita que fecha a partida")
    errors = []
    page = new_page(browser, errors)
    ai = ["7-Bastos", "4-Bastos", "12-Ouros"]
    pts = page.evaluate(SETUP, {"hu": ["7-Espadas", "6-Espadas", "4-Copas"], "ai": ai, "score": {"hu": 9, "ai": 2}})
    check("mãos combinadas (você 33, máquina 31)", pts["hu"] == 33 and pts["ai"] == 31, pts)
    page.evaluate("() => openEnvidoPick()")
    page.locator("#mep-btns button", has_text="Falta").first.click()
    page.wait_for_function("() => TT_G._envResolving === true", timeout=12_000)
    # PR #51 (pedido de 13/12): os pontos dos dois aparecem no Quero; as cartas, só na tela de fim.
    check("revelação da falta envido: pontos dos dois (33 × 31)", page.evaluate(
        "() => [document.getElementById('pr-hu').textContent, document.getElementById('pr-ai').textContent]") == ["33", "31"])
    check("antes do fim: nenhuma carta da máquina de frente", page.evaluate(AI_FACES_VISIBLE, ai) == [], page.evaluate(AI_FACES_VISIBLE, ai))
    finish_and_check_modal(page, [("Tu · Envido 33", ["7-Espadas", "6-Espadas"])], "b-falta-envido-fim")
    text = page.evaluate("() => document.getElementById('go-show').textContent")
    check("tela de fim: nada da mão da máquina (ela perdeu o envido)", "Bastos" not in text and "Ouros" not in text, text)
    check("tela de fim: nenhuma carta da máquina de frente em lugar nenhum", page.evaluate(AI_FACES_VISIBLE, ai) == [], page.evaluate(AI_FACES_VISIBLE, ai))
    n = replay_and_history_clean(page, ai, [])
    check("replay da partida terminada abriu", n > 0, n)
    check("sem erros na página", errors == [], errors)
    page.context.close()


def scenario_resto(browser, accept):
    name = "c-contra-flor-resto-fim" if accept else "d-resto-recusado-fim"
    print("\n" + ("C) contra-flor e o resto aceita que fecha a partida" if accept else "D) contra-flor e o resto recusada que fecha a partida"))
    errors = []
    page = new_page(browser, errors)
    ai = ["7-Ouros", "6-Ouros", "5-Ouros"]
    score = {"hu": 8, "ai": 5} if accept else {"hu": 0, "ai": 11}
    pts = page.evaluate(SETUP, {"hu": ["3-Copas", "2-Copas", "1-Copas"], "ai": ai, "score": score})
    check("mãos combinadas (flor dos dois: você 26, máquina 38)", pts["flor"] == {"hu": True, "ai": True} and pts["ai"] == 38, pts)
    if accept:
        # A máquina canta flor; você vai ao Resto pelo botão do painel; a máquina, depois do Resto, só aceita.
        page.evaluate("() => { TT_G.turn = 'ai'; aiCallFlor(); }")
        page.wait_for_function("() => !document.getElementById('m-flor').classList.contains('hidden')")
        check("durante a flor: nenhuma carta da máquina de frente", page.evaluate(AI_FACES_VISIBLE, ai) == [], page.evaluate(AI_FACES_VISIBLE, ai))
        page.locator("#mf-btns button", has_text="Resto").first.click()
        finish_and_check_modal(page, [("Tu · Flor 26", ["3-Copas", "2-Copas", "1-Copas"]), ("Gauchão · Flor 38", ["7-Ouros", "6-Ouros", "5-Ouros"])], name)
        replay_and_history_clean(page, ai, ai)
    else:
        # Você canta flor; a máquina (38) sobe direto ao Resto; você não quer: 3 para ela, que fecha em 14.
        page.evaluate("() => { Math.random = () => 0; humanFlor('flor'); }")
        page.wait_for_function("() => (TT_G.florChain || []).includes('contra_flor_resto') && TT_G.turn === 'hu'", timeout=12_000)
        page.wait_for_function("() => !document.getElementById('m-flor').classList.contains('hidden')")
        page.locator("#mf-btns button", has_text="Não quero").first.click()
        page.wait_for_function("() => TT_G.phase === 'game_over'", timeout=12_000)
        page.wait_for_function("() => !document.getElementById('m-go').classList.contains('hidden')")
        page.wait_for_timeout(900)
        check("recusada: a tela de fim não mostra cartas", page.evaluate("() => !document.getElementById('go-show')"))
        check("recusada: nenhuma carta da máquina de frente", page.evaluate(AI_FACES_VISIBLE, ai) == [], page.evaluate(AI_FACES_VISIBLE, ai))
        shot(page, name)
    check("sem erros na página", errors == [], errors)
    page.context.close()


def main():
    os.makedirs(SHOTS, exist_ok=True)
    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path=CHROME, args=["--no-sandbox"])
        scenario_hand_end(browser)
        scenario_falta(browser)
        scenario_resto(browser, True)
        scenario_resto(browser, False)
        browser.close()
    print("\n" + ("TUDO CERTO" if not FAILS else f"{len(FAILS)} FALHA(S): " + "; ".join(FAILS)))
    sys.exit(1 if FAILS else 0)


if __name__ == "__main__":
    main()
