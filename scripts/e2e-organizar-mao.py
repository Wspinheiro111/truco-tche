"""Organizar a mão: trocar as cartas de lugar na tela (contra a máquina e na mesa online), sem mudar a jogada.

Contra a máquina: botão "Organizar" -> toque numa carta, toque noutra: trocam de lugar; a carta jogada é a que está
na posição mostrada. Online (pré-visualização com estado simulado): mesma troca; a ordem sobrevive a nova renderização.
Como rodar (cliente em modo desenvolvimento, sem banco):
  PORT=3100 NODE_ENV=development npx tsx server/_core/index.ts &
  BASE_URL=http://localhost:3100 CHROMIUM_PATH=/opt/pw-browsers/chromium python3 scripts/e2e-organizar-mao.py
"""
import json, os, sys
from playwright.sync_api import sync_playwright

BASE = os.environ.get("BASE_URL", "http://localhost:3100").rstrip("/")
CHROME = os.environ.get("CHROMIUM_PATH")
FAILS = []

def check(label, ok, detail=""):
    print(("OK   " if ok else "FALHA") + " " + label + ("" if ok else f" :: {detail}"), flush=True)
    if not ok: FAILS.append(label)

with sync_playwright() as p:
    b = p.chromium.launch(executable_path=CHROME, args=["--no-sandbox"]) if CHROME else p.chromium.launch()
    ctx = b.new_context(viewport={"width": 393, "height": 852}, is_mobile=True, has_touch=True)
    pg = ctx.new_page(); errs = []
    pg.on("pageerror", lambda e: errs.append(str(e)))
    pg.route("**/api/trpc/localAuth.profile**", lambda r: r.fulfill(status=200, content_type="application/json",
        body=json.dumps({"result": {"data": {"json": {"id": 1, "name": "Ana"}}}})))
    pg.goto(BASE + "/", wait_until="networkidle"); pg.wait_for_timeout(1500)
    pg.evaluate("startGame(CHARS[0])"); pg.wait_for_timeout(5000)
    ids = lambda: pg.evaluate("TT_G.pHand.map(c=>c.id)")
    before = ids()
    btn = pg.locator("#game .hand-org-btn").first
    check("M1 botão Organizar visível", btn.is_visible())
    btn.click(); pg.wait_for_timeout(300)
    cards = pg.locator("#p-hand .hc")
    cards.nth(0).click(); pg.wait_for_timeout(200)
    check("M2 primeira carta fica escolhida", pg.evaluate("document.querySelectorAll('#p-hand .hc.org-sel').length") == 1)
    cards.nth(2).click(); pg.wait_for_timeout(300)
    after = ids()
    check("M3 as pontas trocaram de lugar", after == [before[2], before[1], before[0]], f"{before} -> {after}")
    check("M4 a mão continua com as mesmas 3 cartas", sorted(after) == sorted(before))
    btn.click(); pg.wait_for_timeout(300)
    if pg.evaluate("TT_G.turn==='hu'&&TT_G.phase==='playing'"):
        pg.locator("#p-hand .hc").nth(0).click(); pg.wait_for_timeout(800)
        check("M5 joga a carta que está na posição mostrada", pg.evaluate("TT_G.table.some(t=>t.player==='hu'&&t.card.id==='%s')" % after[0]))
    # Online numa página nova (a máquina pode abrir modal de Envido por cima da outra mesa)
    pg = ctx.new_page(); pg.on("pageerror", lambda e: errs.append(str(e)))
    pg.route("**/api/trpc/localAuth.profile**", lambda r: r.fulfill(status=200, content_type="application/json",
        body=json.dumps({"result": {"data": {"json": {"id": 1, "name": "Ana"}}}})))
    pg.goto(BASE + "/", wait_until="networkidle"); pg.wait_for_timeout(1500)
    pg.evaluate("showOnlineLayoutPreview()"); pg.wait_for_timeout(800)
    pg.evaluate("""()=>{sioGameState={phase:'playing',turn:'p1',currentPlayer:'p1',myRole:'p1',myName:'Voce',opponentName:'G',
      myHand:[{id:'10-Bastos',rank:10,suit:'Bastos',tv:5,ev:0},{id:'4-Copas',rank:4,suit:'Copas',tv:1,ev:4},{id:'7-Espadas',rank:7,suit:'Espadas',tv:12,ev:7}],
      opponentCardCount:3,table:[],roundWins:[],score:{p1:0,p2:0},target:18};renderOnlineGame(sioGameState);}"""); pg.wait_for_timeout(500)
    order = lambda: pg.evaluate("[...document.querySelectorAll('#og-my-hand .hc')].map(e=>e.title)")
    ob = pg.locator("#online-game .hand-org-btn"); ob.click(); pg.wait_for_timeout(300)
    oc = pg.locator("#og-my-hand .hc"); oc.nth(0).click(); pg.wait_for_timeout(200); oc.nth(2).click(); pg.wait_for_timeout(300)
    check("O1 online: as pontas trocaram", order() == ['7 de Espadas', '4 de Copas', '10 de Bastos'], order())
    pg.evaluate("renderOnlineGame(sioGameState)"); pg.wait_for_timeout(200)
    check("O2 online: a ordem sobrevive a nova renderização", order() == ['7 de Espadas', '4 de Copas', '10 de Bastos'], order())
    check("X sem erros de página", not errs, errs)
    b.close()
sys.exit(1 if FAILS else 0)
