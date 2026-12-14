"""Organizar a mão (PR #67, rodada 2): a ordem é só visual; a mão do motor e do servidor não é tocada.

Contra a máquina (cliques de verdade no celular 393x852):
  A1) trocar as pontas muda a ordem mostrada, mas TT_G.pHand (a mão do motor) fica igual
  A2) tempo esgotado (autoPlay) depois de organizar joga a carta ORIGINAL da posição 0 do motor, não a mostrada
  A3) atalho 1 não joga com o modo Organizar ligado; depois de "Pronto" joga a carta mostrada na posição 1
  A4) mão nova com o MESMO número de cartas (TT_G.dealt novo) zera modo, seleção e ordem
  A5) o foco do teclado fica na mesma carta depois de escolher/trocar
  A6) com a distribuição em andamento (fxDealLocked) o botão não faz nada
  A7) pode organizar na vez da máquina
  M5) a carta jogada com clique é a mostrada na posição 0 (obrigatório: sem vez do jogador o script FALHA)
Online (estado simulado na mesa 1x1; emitOnlineGameplayAction trocado por um espião, sem servidor):
  O1) trocar as pontas; a jogada envia o cardId da carta mostrada
  O2) o relógio não é reiniciado nem volta: mesmo intervalo, barra nunca sobe
  O3) trava de ACK: depois de jogar, Organizar/Pronto não destravam; 2º clique não envia; erro destrava; sucesso
      mantém travado até a mão mudar; ACK de erro antigo não solta a trava de outra jogada
  O4) mão nova (outro mão/vira) com o mesmo número de cartas zera tudo
  O5) outra mesa (roomCode) zera tudo
  O6) mesma mão renderizada de novo (reconexão/sincronização) preserva a ordem
  O7) distribuição em andamento: botão não faz nada
Uso: OLD_RUNTIME=/caminho/game-runtime-antigo.js troca o script do jogo (controle negativo: os mesmos testes no código
da rodada 1 devem falhar).
Como rodar (cliente em desenvolvimento, sem banco):
  PORT=3100 NODE_ENV=development npx tsx server/_core/index.ts &
  BASE_URL=http://localhost:3100 CHROMIUM_PATH=/opt/pw-browsers/chromium python3 scripts/e2e-organizar-mao.py
"""
import json
import os
import sys

from playwright.sync_api import sync_playwright

BASE = os.environ.get("BASE_URL", "http://localhost:3100").rstrip("/")
CHROME = os.environ.get("CHROMIUM_PATH")
OLD = os.environ.get("OLD_RUNTIME")
FAILS = []


def check(label, ok, detail=""):
    print(("OK   " if ok else "FALHA") + " " + label + ("" if ok else f" :: {detail}"), flush=True)
    if not ok:
        FAILS.append(label)


def open_page(browser):
    ctx = browser.new_context(viewport={"width": 393, "height": 852}, is_mobile=True, has_touch=True)
    pg = ctx.new_page()
    pg.errs = []
    pg.on("pageerror", lambda e: pg.errs.append(str(e)))
    pg.route("**/api/trpc/localAuth.profile**", lambda r: r.fulfill(
        status=200, content_type="application/json",
        body=json.dumps({"result": {"data": {"json": {"id": 1, "name": "Ana"}}}})))
    if OLD:
        body = open(OLD, encoding="utf-8").read()
        pg.route("**/game-runtime.js*", lambda r: r.fulfill(status=200, content_type="application/javascript", body=body))
    pg.goto(BASE + "/", wait_until="networkidle")
    pg.wait_for_timeout(1500)
    return pg


def offline_game(browser):
    """Partida nova contra a máquina até ser a vez do jogador (no máximo ~20 s)."""
    pg = open_page(browser)
    pg.evaluate("startGame(CHARS[0])")
    for _ in range(40):
        pg.wait_for_timeout(500)
        if pg.evaluate("!!TT_G && TT_G.phase==='playing' && TT_G.turn==='hu' && TT_G.pHand.length===3 && !fxDealLocked()"):
            return pg
    return pg


def real(pg):
    return pg.evaluate("TT_G.pHand.map(c=>c.id)")


def shown(pg):
    return pg.evaluate("[...document.querySelectorAll('#p-hand .hc')].map(e=>e.dataset.cardId)")


def eval_safe(pg, js, default=None):
    try:
        return pg.evaluate(js)
    except Exception as e:  # noqa: BLE001
        return default if default is not None else f"ERRO {str(e)[:80]}"


def run_offline(browser):
    # A1 + A2 + A5
    pg = offline_game(browser)
    check("M0 vez do jogador alcançada (M5 e A2 dependem disso)", pg.evaluate("TT_G.turn==='hu'&&TT_G.phase==='playing'"))
    before = real(pg)
    btn = pg.locator("#game .hand-org-btn").first
    btn.click(); pg.wait_for_timeout(250)
    cards = pg.locator("#p-hand .hc")
    cards.nth(0).focus()
    cards.nth(0).press("Enter"); pg.wait_for_timeout(250)
    check("A5 foco do teclado continua na carta escolhida",
          pg.evaluate("document.activeElement&&document.activeElement.dataset&&document.activeElement.dataset.cardId") == before[0],
          pg.evaluate("document.activeElement&&document.activeElement.outerHTML.slice(0,60)"))
    cards.nth(2).click(); pg.wait_for_timeout(250)
    sh = shown(pg)
    check("A1a ordem mostrada trocou as pontas", sh == [before[2], before[1], before[0]], f"{before} -> {sh}")
    check("A1b a mão do motor (TT_G.pHand) não foi mexida", real(pg) == before, f"{before} -> {real(pg)}")
    pg.evaluate("autoPlay()"); pg.wait_for_timeout(500)
    played = pg.evaluate("TT_G.table.filter(t=>t.player==='hu').map(t=>t.card.id)")
    check("A2 tempo esgotado joga a carta original da posição 0 do motor", played == [before[0]], f"jogou {played}, motor[0]={before[0]}")
    check("X1 sem erro de página (offline A1/A2)", not pg.errs, pg.errs)
    pg.context.close()

    # A3 + M5
    pg = offline_game(browser)
    before = real(pg)
    pg.locator("#game .hand-org-btn").first.click(); pg.wait_for_timeout(250)
    c = pg.locator("#p-hand .hc"); c.nth(0).click(); c.nth(2).click(); pg.wait_for_timeout(250)
    pg.keyboard.press("1"); pg.wait_for_timeout(400)
    check("A3a atalho 1 não joga com o modo Organizar ligado", pg.evaluate("TT_G.table.filter(t=>t.player==='hu').length") == 0)
    pg.locator("#game .hand-org-btn").first.click(); pg.wait_for_timeout(250)
    sh = shown(pg)
    pg.keyboard.press("2"); pg.wait_for_timeout(600)
    played = pg.evaluate("TT_G.table.filter(t=>t.player==='hu').map(t=>t.card.id)")
    check("A3b depois de Pronto o atalho 2 joga a carta mostrada na posição 1", played == [sh[1]], f"{played} vs {sh}")
    pg.context.close()

    pg = offline_game(browser)
    before = real(pg)
    pg.locator("#game .hand-org-btn").first.click(); pg.wait_for_timeout(250)
    c = pg.locator("#p-hand .hc"); c.nth(0).click(); c.nth(1).click(); pg.wait_for_timeout(250)
    pg.locator("#game .hand-org-btn").first.click(); pg.wait_for_timeout(250)
    sh = shown(pg)
    pg.locator("#p-hand .hc").nth(0).click(); pg.wait_for_timeout(600)
    played = pg.evaluate("TT_G.table.filter(t=>t.player==='hu').map(t=>t.card.id)")
    check("M5 a carta jogada com clique é a mostrada na posição 0", played == [sh[0]] and sh[0] == before[1], f"{played} vs {sh}, motor {before}")
    pg.context.close()

    # A4 + A6 + A7
    pg = offline_game(browser)
    pg.locator("#game .hand-org-btn").first.click(); pg.wait_for_timeout(250)
    c = pg.locator("#p-hand .hc"); c.nth(0).click(); c.nth(2).click(); pg.wait_for_timeout(250)
    c.nth(1).click(); pg.wait_for_timeout(250)
    eval_safe(pg, "TT_G.dealt={...TT_G.dealt}; renderHand();")
    st = eval_safe(pg, "JSON.stringify({on:HAND_ORG.on,sel:HAND_ORG.sel,order:HAND_ORG.order.length})")
    check("A4 mão nova (mesmo número de cartas) zera modo, seleção e ordem",
          st == json.dumps({"on": False, "sel": None, "order": 3}, separators=(",", ":")) and shown(pg) == real(pg), st)
    eval_safe(pg, "window.__oldLocked=fxDealLocked; window.fxDealLocked=()=>true;")
    pg.locator("#game .hand-org-btn").first.dispatch_event("click"); pg.wait_for_timeout(250)
    check("A6 distribuição em andamento: Organizar não faz nada", eval_safe(pg, "HAND_ORG.on") is False)
    eval_safe(pg, "window.fxDealLocked=window.__oldLocked;")
    eval_safe(pg, "TT_G.turn='ai'; renderHand();")
    pg.locator("#game .hand-org-btn").first.click(); pg.wait_for_timeout(250)
    check("A7 pode organizar na vez da máquina", eval_safe(pg, "HAND_ORG.on") is True)
    check("X2 sem erro de página (offline A4/A6/A7)", not pg.errs, pg.errs)
    pg.context.close()


STATE = """(o)=>({phase:'playing',turn:o.turn||'p1',currentPlayer:o.turn||'p1',myRole:'p1',myName:'Voce',opponentName:'G',
  roomCode:o.room||'R1',handMano:o.mano||'p1',vira:{id:o.vira||'5-Ouros',rank:5,suit:'Ouros'},
  myHand:o.ids.map(id=>{const [r,s]=id.split('-');return {id,rank:Number(r),suit:s,tv:5,ev:0};}),
  opponentCardCount:3,table:[],roundWins:[],score:{p1:0,p2:0},target:18,turnTimeoutMs:30000,turnTimeLeftMs:25000,version:o.v||1})"""
HAND = ["10-Bastos", "4-Copas", "7-Espadas"]


def online_shown(pg):
    return pg.evaluate("[...document.querySelectorAll('#og-my-hand .hc')].map(e=>e.dataset.cardId)")


def online_dis(pg):
    return pg.evaluate("[...document.querySelectorAll('#og-my-hand .hc')].map(e=>e.classList.contains('dis'))")


def render(pg, **o):
    pg.evaluate("(a)=>{const f=%s;sioGameState=f(a);renderOnlineGame(sioGameState);}" % STATE, o)
    pg.wait_for_timeout(150)


def r3_checks(pg):
    # Rodada 3: colisão de cardId entre mãos, chave com a identidade da mão e queda com jogada pendente.
    # Também roda sozinho (NEG_ONLY=1) para o controle negativo isolado.
    # O8 (P2-067-R2-01 e R2-03): a mesma carta em outra mão. Resposta velha de erro NÃO solta a trava da jogada nova.
    render(pg, ids=HAND, mano="p1", vira="1-Ouros", v=10)
    pg.locator("#og-my-hand .hc").nth(0).click(); pg.wait_for_timeout(150)   # cbs[2]: jogada na mão A
    keyA = pg.evaluate("document.getElementById('og-my-hand').dataset.handKey")
    render(pg, ids=HAND, mano="p2", vira="7-Bastos", v=11)                  # mão B: MESMOS ids, MESMA ordem, mesmas condições
    keyB = pg.evaluate("document.getElementById('og-my-hand').dataset.handKey")
    check("O8a a chave de renderização muda com a identidade da mão (mesmos ids, mesma ordem)", keyA != keyB, [keyA, keyB])
    check("O8b mão nova destrava as cartas", not any(online_dis(pg)), online_dis(pg))
    pg.locator("#og-my-hand .hc").nth(0).click(); pg.wait_for_timeout(150)   # cbs[3]: MESMA carta, mão B
    check("O8c a mesma carta é enviada de novo na mão nova", pg.evaluate("window.__emits.length") == 4 and
          pg.evaluate("window.__emits[2].p.cardId") == pg.evaluate("window.__emits[3].p.cardId"))
    pg.evaluate("window.__cbs[2]&&window.__cbs[2]({error:'erro velho da mão A, mesma carta'})"); pg.wait_for_timeout(250)
    check("O8d erro velho da mesma carta NÃO solta a trava da jogada nova", all(online_dis(pg)), online_dis(pg))
    pg.evaluate("window.__cbs[3]&&window.__cbs[3]({error:'erro da jogada atual'})"); pg.wait_for_timeout(250)
    check("O8e o erro da jogada atual solta a própria trava", not any(online_dis(pg)), online_dis(pg))

    # O9 (P2-067-R2-02): desconexão com jogada pendente. Cai, volta, e só o estado do servidor decide.
    pg.locator("#og-my-hand .hc").nth(0).click(); pg.wait_for_timeout(150)   # cbs[4]
    n = pg.evaluate("window.__emits.length")
    pg.evaluate("typeof onlinePlayLockLost==='function'&&onlinePlayLockLost()"); render(pg, ids=HAND, mano="p2", vira="7-Bastos", v=12)
    check("O9a cair a conexão NÃO solta a trava (a jogada pode ter valido)", all(online_dis(pg)), online_dis(pg))
    pg.evaluate("typeof onlinePlayLockLost==='function'&&onlinePlayLockReconnected()"); pg.evaluate("typeof onlinePlayLockLost==='function'&&onlinePlayLockReconcile({roomCode:'x'})")
    render(pg, ids=HAND, mano="p2", vira="7-Bastos", v=13)
    check("O9b reconectar sem estado do servidor ainda não solta", all(online_dis(pg)), online_dis(pg))
    pg.evaluate("typeof onlinePlayLockLost==='function'&&onlinePlayLockReconcile({synchronized:true})")
    render(pg, ids=HAND, mano="p2", vira="7-Bastos", v=14)
    check("O9c estado do servidor com a mesma mão (jogada perdida) solta a trava", not any(online_dis(pg)), online_dis(pg))
    check("O9d nada foi reenviado sozinho", pg.evaluate("window.__emits.length") == n, pg.evaluate("window.__emits.length"))
    pg.locator("#og-my-hand .hc").nth(0).click(); pg.wait_for_timeout(150)
    check("O9e o jogador consegue jogar de novo", pg.evaluate("window.__emits.length") == n + 1)
    pg.evaluate("window.__cbs[%d]&&window.__cbs[%d]({error:'x'})" % (n, n)); pg.wait_for_timeout(200)



def r4_checks(pg):
    # Rodada 4: P3-067-R3-01 (efeitos de resposta antiga) e P3-067-R3-02 (limpeza no encerramento definitivo).
    # Também roda sozinho (NEG_ONLY=1) para o controle negativo isolado.
    # ---- R3-01: ACK antigo não produz aviso nem sincronização; o da jogada atual sim.
    render(pg, ids=HAND, mano="p1", vira="2-Ouros", room="Q1", v=20)
    n0 = pg.evaluate("window.__emits.length")
    pg.locator("#og-my-hand .hc").nth(0).click(); pg.wait_for_timeout(150)          # jogada na mão A (cbs[n0])
    render(pg, ids=HAND, mano="p2", vira="6-Ouros", room="Q1", v=21)                 # mão nova: a trava da A sai
    t0, s0 = pg.evaluate("window.__toasts.length"), pg.evaluate("window.__syncs")
    pg.evaluate("(i)=>window.__cbs[i]&&window.__cbs[i]({error:'erro velho da mão anterior'})", n0); pg.wait_for_timeout(200)
    check("R4a erro de ACK antigo não mostra aviso na partida atual", pg.evaluate("window.__toasts.length") == t0, pg.evaluate("window.__toasts"))
    pg.evaluate("(i)=>window.__cbs[i]&&window.__cbs[i]({ok:true})", n0); pg.wait_for_timeout(200)
    check("R4b sucesso de ACK antigo não dispara sincronização", pg.evaluate("window.__syncs") == s0, [s0, pg.evaluate("window.__syncs")])
    pg.locator("#og-my-hand .hc").nth(0).click(); pg.wait_for_timeout(150)          # jogada atual (cbs[n0+1])
    check("R4c a jogada atual foi enviada e trava as cartas", pg.evaluate("window.__emits.length") == n0 + 2 and all(online_dis(pg)), online_dis(pg))
    pg.evaluate("(i)=>window.__cbs[i]({ok:true})", n0 + 1); pg.wait_for_timeout(200)
    check("R4d sucesso do ACK atual sincroniza com o servidor", pg.evaluate("window.__syncs") == s0 + 1, [s0, pg.evaluate("window.__syncs")])
    pg.evaluate("(i)=>window.__cbs[i]({error:'recusada agora'})", n0 + 1); pg.wait_for_timeout(250)
    check("R4e erro do ACK atual mostra o aviso e solta a própria trava",
          pg.evaluate("window.__toasts.length") == t0 + 1 and not any(online_dis(pg)), [pg.evaluate("window.__toasts"), online_dis(pg)])

    # ---- R3-02: queda temporária NÃO limpa; encerramento definitivo (sair da mesa / trocar de conta) limpa tudo.
    def prepare(tag):
        render(pg, ids=HAND, mano="p1", vira=tag, room="Q2", v=30)
        if pg.evaluate("HAND_ORG_ON.on") is False:
            pg.locator("#online-game .hand-org-btn").click(); pg.wait_for_timeout(150)
        pg.locator("#og-my-hand .hc").nth(0).click(); pg.locator("#og-my-hand .hc").nth(2).click(); pg.wait_for_timeout(150)
        pg.locator("#online-game .hand-org-btn").click(); pg.wait_for_timeout(150)   # Pronto
        pg.locator("#og-my-hand .hc").nth(0).click(); pg.wait_for_timeout(150)       # joga: trava ativa
    def estado():
        return pg.evaluate("""()=>({lock:!!ONLINE_PLAY_LOCK, ctx:!!ONLINE_HAND_CTX, on:HAND_ORG_ON.on, order:HAND_ORG_ON.order.length,
          key:document.getElementById('og-my-hand').dataset.handKey||null})""")
    prepare("3-Ouros")
    antes = estado()
    check("R4f pré-condição: trava, contexto e chave de renderização existem", antes["lock"] and antes["ctx"] and antes["key"], antes)
    pg.evaluate("onlinePlayLockLost()"); pg.evaluate("onlinePlayLockReconnected()")
    pos = estado()
    check("R4g queda temporária de conexão NÃO limpa trava, contexto nem chave", pos["lock"] and pos["ctx"] and pos["key"], pos)
    pg.evaluate("releaseOnlineTable()")
    fim = estado()
    check("R4h sair da mesa (releaseOnlineTable) limpa trava, contexto, organização e chave",
          not fim["lock"] and not fim["ctx"] and fim["on"] is False and fim["order"] == 0 and fim["key"] is None, fim)
    prepare("4-Ouros")
    pg.evaluate("resetSocketSession()")
    fim = estado()
    check("R4i trocar de conta / encerrar a sessão (resetSocketSession) limpa tudo",
          not fim["lock"] and not fim["ctx"] and fim["on"] is False and fim["order"] == 0 and fim["key"] is None, fim)
    render(pg, ids=HAND, mano="p1", vira="5-Ouros", room="Q3", v=1)
    check("R4j partida nova depois do encerramento: mão na ordem do servidor, cartas jogáveis",
          online_shown(pg) == HAND and not any(online_dis(pg)), [online_shown(pg), online_dis(pg)])


def run_online(browser):
    pg = open_page(browser)
    pg.evaluate("showOnlineLayoutPreview()"); pg.wait_for_timeout(600)
    pg.evaluate("""()=>{window.__emits=[];window.__cbs=[];
      window.emitOnlineGameplayAction=(a,p,cb)=>{window.__emits.push({a,p});window.__cbs.push(cb);};
      window.__syncs=0;window.syncOnlineStateNow=()=>{window.__syncs++;};window.__toasts=[];const ot=window.toast;window.toast=(m,t)=>{window.__toasts.push(m);};}""")
    render(pg, ids=HAND)
    ob = pg.locator("#online-game .hand-org-btn")
    ob.click(); pg.wait_for_timeout(200)
    oc = pg.locator("#og-my-hand .hc")
    oc.nth(0).click(); oc.nth(2).click(); pg.wait_for_timeout(200)
    check("O1a online: as pontas trocaram", online_shown(pg) == [HAND[2], HAND[1], HAND[0]], online_shown(pg))
    check("O1b o estado do servidor não foi mexido", pg.evaluate("sioGameState.myHand.map(c=>c.id)") == HAND)
    ob.click(); pg.wait_for_timeout(200)  # Pronto: volta ao modo jogar

    # O2: relógio. Espera 2 s para a barra descer; organizar não pode fazê-la subir nem trocar o intervalo.
    pg.wait_for_timeout(2000)
    iv = pg.evaluate("window._ogTurnTimerInterval")
    w0 = pg.evaluate("parseFloat(document.getElementById('og-turn-timer-bar').style.width)")
    ob.click(); pg.wait_for_timeout(150); ob.click(); pg.wait_for_timeout(150)
    oc = pg.locator("#og-my-hand .hc")
    ob.click(); pg.wait_for_timeout(150); oc.nth(0).click(); oc.nth(1).click(); pg.wait_for_timeout(150); ob.click(); pg.wait_for_timeout(250)
    w1 = pg.evaluate("parseFloat(document.getElementById('og-turn-timer-bar').style.width)")
    check("O2a o intervalo do relógio é o mesmo depois de organizar", pg.evaluate("window._ogTurnTimerInterval") == iv)
    check("O2b a barra do relógio nunca sobe ao organizar", w1 <= w0 + 0.01, f"{w0} -> {w1}")

    # O1c: a jogada envia o cardId da carta mostrada na posição 0
    first = online_shown(pg)[0]
    pg.locator("#og-my-hand .hc").nth(0).click(); pg.wait_for_timeout(200)
    emits = pg.evaluate("window.__emits")
    check("O1c a jogada envia o cardId da carta mostrada", len(emits) == 1 and emits[0]["p"]["cardId"] == first, emits)

    # O3: trava de ACK
    check("O3a depois de jogar, todas as cartas ficam travadas", all(online_dis(pg)), online_dis(pg))
    before = online_shown(pg)
    check("O3b0 com ACK pendente o botão Organizar fica desabilitado", pg.evaluate("document.querySelector('#online-game .hand-org-btn').disabled") is True)
    ob.dispatch_event("click"); pg.wait_for_timeout(150)
    oc = pg.locator("#og-my-hand .hc"); oc.nth(0).dispatch_event("click"); oc.nth(2).dispatch_event("click"); pg.wait_for_timeout(150)
    check("O3b com ACK pendente Organizar não liga, não troca e não destrava",
          all(online_dis(pg)) and pg.evaluate("HAND_ORG_ON.on") is False and online_shown(pg) == before and pg.evaluate("window.__emits.length") == 1,
          [online_dis(pg), online_shown(pg), before])
    pg.locator("#og-my-hand .hc").nth(1).dispatch_event("click"); pg.wait_for_timeout(150)
    check("O3c segundo clique não envia outra jogada", pg.evaluate("window.__emits.length") == 1)
    render(pg, ids=HAND)  # atualização concorrente do servidor, mesma mão
    check("O3d atualização concorrente do servidor não destrava", all(online_dis(pg)), online_dis(pg))
    pg.evaluate("window.__cbs[0]&&window.__cbs[0]({error:'recusada'})"); pg.wait_for_timeout(300)
    check("O3e erro do servidor destrava as cartas", not any(online_dis(pg)), online_dis(pg))
    pg.locator("#og-my-hand .hc").nth(0).click(); pg.wait_for_timeout(150)
    check("O3f nova jogada é enviada depois do erro", pg.evaluate("window.__emits.length") == 2)
    pg.evaluate("window.__cbs[0]&&window.__cbs[0]({error:'resposta atrasada da jogada antiga'})"); pg.wait_for_timeout(250)
    check("O3g erro atrasado da jogada antiga não solta a trava da nova", all(online_dis(pg)), online_dis(pg))
    pg.evaluate("window.__cbs[1]&&window.__cbs[1]({})"); pg.wait_for_timeout(150)
    check("O3h sucesso do ACK mantém travado até a mão mudar", all(online_dis(pg)), online_dis(pg))
    render(pg, ids=HAND[1:], v=2)
    check("O3i mão com uma carta a menos libera o resto", not any(online_dis(pg)) and len(online_shown(pg)) == 2, online_dis(pg))

    check("O3j botão Organizar volta a habilitar quando a trava sai", pg.evaluate("document.querySelector('#online-game .hand-org-btn').disabled") is False)

    r3_checks(pg)

    # O4 / O5 / O6 (mão de 3 cartas de novo)
    render(pg, ids=HAND, mano="p2", vira="3-Copas", v=3)
    ob = pg.locator("#online-game .hand-org-btn")
    ob.click(); pg.wait_for_timeout(150)
    oc = pg.locator("#og-my-hand .hc"); oc.nth(0).click(); oc.nth(2).click(); oc.nth(1).click(); pg.wait_for_timeout(150)
    render(pg, ids=HAND, mano="p2", vira="3-Copas", v=4)
    st = pg.evaluate("JSON.stringify({on:HAND_ORG_ON.on,sel:HAND_ORG_ON.sel})")
    check("O6 mesma mão renderizada de novo preserva modo, seleção e ordem",
          online_shown(pg) == [HAND[2], HAND[1], HAND[0]] and '"on":true' in st and HAND[1] in st, f"{online_shown(pg)} {st}")
    render(pg, ids=HAND, mano="p1", vira="9-Bastos", v=5)
    check("O4 mão nova (outro mão e vira, mesmo número de cartas) zera tudo",
          online_shown(pg) == HAND and pg.evaluate("HAND_ORG_ON.on") is False and pg.evaluate("HAND_ORG_ON.sel") is None, online_shown(pg))
    ob.click(); pg.wait_for_timeout(150)
    oc = pg.locator("#og-my-hand .hc"); oc.nth(0).click(); oc.nth(2).click(); pg.wait_for_timeout(150)
    render(pg, ids=HAND, mano="p1", vira="9-Bastos", room="R2", v=1)
    check("O5 outra mesa (roomCode) zera tudo", online_shown(pg) == HAND and pg.evaluate("HAND_ORG_ON.on") is False, online_shown(pg))

    r4_checks(pg)

    # O7
    pg.evaluate("window.__oldLocked=fxDealLocked; window.fxDealLocked=()=>true;")
    pg.locator("#online-game .hand-org-btn").dispatch_event("click"); pg.wait_for_timeout(200)
    check("O7 distribuição em andamento: Organizar não faz nada", pg.evaluate("HAND_ORG_ON.on") is False)
    check("X3 sem erro de página (online)", not pg.errs, pg.errs)
    pg.context.close()


with sync_playwright() as p:
    b = p.chromium.launch(executable_path=CHROME, args=["--no-sandbox"]) if CHROME else p.chromium.launch()
    if os.environ.get("NEG_ONLY"):
        pg = open_page(b)
        pg.evaluate("showOnlineLayoutPreview()"); pg.wait_for_timeout(600)
        pg.evaluate("""()=>{window.__emits=[];window.__cbs=[];
          window.emitOnlineGameplayAction=(a,p,cb)=>{window.__emits.push({a,p});window.__cbs.push(cb);};
          window.__syncs=0;window.syncOnlineStateNow=()=>{window.__syncs++;};window.__toasts=[];const ot=window.toast;window.toast=(m,t)=>{window.__toasts.push(m);};}""")
        render(pg, ids=HAND)
        pg.evaluate("window.__emits.push({}); window.__emits.push({}); window.__cbs.push(null); window.__cbs.push(null)")
        r3_checks(pg)
        r4_checks(pg)
    else:
        run_offline(b)
        run_online(b)
    b.close()
print("\nFALHAS:", FAILS if FAILS else "nenhuma")
sys.exit(1 if FAILS else 0)
