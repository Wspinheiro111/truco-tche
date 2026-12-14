"""PR #62, rodada 2: salvar e retomar a partida avulsa contra a máquina, num navegador de verdade.

Serve o runtime de dist/public/game-runtime.js (ou E2E_RUNTIME) por cima do servidor em BASE_URL e roda:
  S1  vez da máquina: joga, recarrega, aceita, a partida volta igual e a máquina age
  S2  sua vez: recarrega na sua vez, a partida volta igual e a sua jogada entra
  S3  pedido de Truco pendente: a gravação some ao pedir; recarregar não oferece nada
  S4  vaza sendo apurada (duas cartas na mesa): sem gravação; recarregar não oferece nada
  S5  conta: outra conta e sem conta não veem nem apagam; a dona retoma; troca de conta no meio para de gravar
  S6  duas abas: a aba que retoma fica com a partida; a outra para e não grava por cima
  S7  recusar apaga; S8 mais de 1 hora apaga; S9 gravação adulterada apaga sem perguntar
  S10 torneio e chave não gravam; S11 fim de partida apaga; S12 partida nova troca a gravação

Uso:
  python3 scripts/e2e-salvar-partida-pr62.py                 # corrigido: tudo tem de passar
  python3 scripts/e2e-salvar-partida-pr62.py --neg pedido    # controle negativo: S3 e S4 têm de falhar
  (--neg dono | abas | validacao | torneio)
Variáveis: BASE_URL (padrão http://127.0.0.1:3100), E2E_RUNTIME, E2E_BROWSER (chromium|firefox|webkit),
CHROMIUM_PATH (Chromium já instalado; vazio usa o do Playwright).
"""
import json
import os
import sys
import time

from playwright.sync_api import sync_playwright

BASE = os.environ.get("BASE_URL", "http://127.0.0.1:3100")
RUNTIME = os.environ.get("E2E_RUNTIME", os.path.join(os.path.dirname(__file__), "..", "dist", "public", "game-runtime.js"))
BROWSER = os.environ.get("E2E_BROWSER", "chromium")
CHROMIUM = os.environ.get("CHROMIUM_PATH", "/opt/pw-browsers/chromium-1243/chrome-linux64/chrome")

# Controle negativo: cada mutação desfaz uma correção da rodada 2 e diz quais cenários têm de falhar.
MUTACOES = {
    "pedido": ("function markAction(kind){TT_G._gen=Symbol(kind);cpuSaveDrop();cpuSaveSchedule();}",
               "function markAction(kind){TT_G._gen=Symbol(kind);cpuSaveSchedule();}", {"S3", "S4"}),
    "dono": ("if(!user||rec.owner!==user)return false;", "if(!user)return false;", {"S5"}),
    "abas": ("if(o&&o.gid===TT_G._gid&&o.tab!==cpuSaveTab())cpuSaveSuperseded();", "void o;", {"S6"}),
    "validacao": ("if(!S.score||!int(S.score.hu,0,target-1)||!int(S.score.ai,0,target-1))return null;",
                  "if(!S.score)return null;", {"S9"}),
    "torneio": ("&&!G.isOnline&&!G.spectating&&!G.tourney&&!G._ended&&G.phase!=='game_over'\n"
                "    &&!(typeof BRACKET!=='undefined'&&BRACKET&&BRACKET.currentMatch));",
                "&&!G.isOnline&&!G.spectating&&!G._ended&&G.phase!=='game_over');", {"S10"}),
}
NEG = sys.argv[sys.argv.index("--neg") + 1] if "--neg" in sys.argv else None
if NEG and NEG not in MUTACOES:
    sys.exit(f"--neg desconhecido: {NEG} (use {', '.join(MUTACOES)})")

FALHAS = []  # (cenário, código)
CENARIO = [""]


def check(code, desc, ok, info=""):
    print(("PASS " if ok else "FAIL ") + code + " " + desc + ("" if ok else f"  [{info}]"), flush=True)
    if not ok:
        FALHAS.append((CENARIO[0], code))


def corpo_runtime():
    with open(RUNTIME, encoding="utf-8") as f:
        s = f.read()
    if NEG:
        antes, depois, _ = MUTACOES[NEG]
        assert s.count(antes) == 1, (NEG, s.count(antes))
        s = s.replace(antes, depois)
    return s


CORPO = corpo_runtime()


class Mesa:
    """Um navegador com um contexto (o mesmo localStorage para todas as abas)."""

    def __init__(self, p):
        tipo = getattr(p, BROWSER)
        opts = {}
        if BROWSER == "chromium":
            opts["args"] = ["--no-sandbox"]
            if CHROMIUM and os.path.exists(CHROMIUM):
                opts["executable_path"] = CHROMIUM
        self.b = tipo.launch(**opts)
        self.ctx = self.b.new_context(viewport={"width": 393, "height": 852}, service_workers="block")
        self.usuario = {"id": 1, "name": "Ana"}
        self.ctx.route("**/api/trpc/**", self._trpc)
        self.ctx.route("**/game-runtime.js*", lambda r: r.fulfill(status=200, content_type="application/javascript", body=CORPO))
        self.ctx.add_init_script("""
          if(!localStorage.getItem('e2e_seed')){localStorage.setItem('e2e_seed','1');
            localStorage.setItem('truco_local_user', JSON.stringify({id:1,name:'Ana'}));}
          localStorage.setItem('truco_ob_done','1');localStorage.setItem('truco_tips_done','1');
        """)
        self.abas = []

    def _trpc(self, r):
        url = r.request.url
        path = url.split("/api/trpc/")[1].split("?")[0]
        procs = path.split(",")
        def um(proc):
            return {"result": {"data": {"json": self.usuario if proc.endswith("localAuth.profile") else None}}}
        body = [um(x) for x in procs] if "batch=1" in url else um(procs[0])
        r.fulfill(status=200, content_type="application/json", body=json.dumps(body))

    def aba(self, aceita=True):
        page = self.ctx.new_page()
        page.e2e = {"aceita": aceita, "dialogos": [], "erros": []}
        page.on("pageerror", lambda e: page.e2e["erros"].append(str(e)))

        def ao_dialogo(d):
            page.e2e["dialogos"].append(d.message)
            d.accept() if page.e2e["aceita"] else d.dismiss()
        page.on("dialog", ao_dialogo)
        page.goto(BASE, wait_until="load")
        pronto(page)
        self.abas.append(page)
        return page

    def fecha(self):
        self.b.close()


def pronto(page):
    page.wait_for_function("typeof startGame==='function' && typeof humanPlay==='function' && typeof TT_G!=='undefined'"
                           " && document.readyState==='complete'", timeout=30000)
    time.sleep(0.3)


def recarrega(page):
    page.e2e["dialogos"].clear()
    page.reload(wait_until="load")
    pronto(page)


def salvo(page):
    raw = page.evaluate("localStorage.getItem('truco_save')")
    return json.loads(raw) if raw else None


def espera(cond, seg=8.0, passo=0.1):
    fim = time.time() + seg
    while time.time() < fim:
        v = cond()
        if v:
            return v
        time.sleep(passo)
    return None


def estado(page):
    return page.evaluate("""() => TT_G && TT_G.char ? ({score: TT_G.score, target: TT_G.target, handNo: TT_G.handNo,
      turn: TT_G.turn, phase: TT_G.phase, char: TT_G.char.id, pHand: TT_G.pHand.map(c => c.id), aiHand: TT_G.aiHand.map(c => c.id),
      table: TT_G.table.map(t => [t.player, t.card.id]), rw: TT_G.rw, gid: TT_G._gid, owner: TT_G._owner,
      ended: !!TT_G._ended, pend: stepPending()}) : null""")


def do_salvo(g):
    return {"score": g["score"], "target": g["target"], "handNo": g["handNo"], "turn": g["turn"], "phase": g["phase"],
            "char": g["char"]["id"], "pHand": [c["id"] for c in g["pHand"]], "aiHand": [c["id"] for c in g["aiHand"]],
            "table": [[t["player"], t["card"]["id"]] for t in g["table"]], "rw": g["rw"]}


def igual(st, g):
    a = {k: st[k] for k in ("score", "target", "handNo", "turn", "phase", "char", "pHand", "aiHand", "table", "rw")}
    return a == do_salvo(g), a


def comeca(page, ch=0):
    page.evaluate(f"() => {{ show('game'); startGame(CHARS[{ch}]); }}")
    page.wait_for_function("TT_G.handNo===1 && TT_G.pHand.length===3", timeout=8000)
    page.wait_for_function("!TT_G._dealUntil || Date.now() >= TT_G._dealUntil", timeout=12000)
    time.sleep(0.2)


def gravacao_em_dia(page):
    """A gravação existe e é deste momento (mesma vez e mesma mesa)."""
    s, st = salvo(page), estado(page)
    return bool(s and st and s["gid"] == st["gid"] and s["G"]["turn"] == st["turn"]
                and len(s["G"]["table"]) == len(st["table"]) and len(s["G"]["pHand"]) == len(st["pHand"])
                and len(s["G"]["aiHand"]) == len(st["aiHand"]))


def ate_sua_vez(page, mesa_vazia, tentativas=10):
    """Partida nova até a sua vez num momento estável e gravado (mesa vazia, ou com a carta da máquina)."""
    for _ in range(tentativas):
        comeca(page)
        ok = espera(lambda: (lambda st: st and st["phase"] == "playing" and st["turn"] == "hu" and not st["pend"]
                             and (len(st["table"]) == 0) == mesa_vazia and gravacao_em_dia(page))(estado(page)), 5)
        if ok:
            return True
    return False


def responde_maquina(page):
    """A máquina pediu algo: aceita pela barra (o mesmo botão que a pessoa toca)."""
    page.evaluate("() => { const b=document.querySelector('#sbtns .sb-yes'); if(b) b.click(); }")


# ── Cenários ─────────────────────────────────────────────────────────────

def s1_vez_da_maquina(p):
    m = Mesa(p)
    page = m.aba()
    check("S1.0", "chega à sua vez com a mesa vazia e gravada", ate_sua_vez(page, True))
    page.evaluate("humanPlay(0)")
    g = espera(lambda: (lambda s: s if s and s["G"]["turn"] == "ai" and len(s["G"]["table"]) == 1 else None)(salvo(page)), 3)
    check("S1a", "a jogada grava v2 com dono, partida, aba e a vez da máquina",
          bool(g) and g["v"] == 2 and g["owner"] == "1" and isinstance(g["gid"], str) and isinstance(g["tab"], str),
          g and {k: g[k] for k in ("v", "owner")})
    if not g:
        return m.fecha()
    aba_antes = g["tab"]
    recarrega(page)
    st = espera(lambda: estado(page), 5)
    check("S1b", "ao recarregar, a pergunta aparece uma vez e a partida volta", bool(st) and len(page.e2e["dialogos"]) == 1,
          page.e2e["dialogos"])
    if not st:
        return m.fecha()
    ok, agora = igual(st, g["G"])
    check("S1c", "placar, mão, cartas, mesa, vazas, vez e personagem voltam como estavam", ok, {"agora": agora})
    check("S1d", "a mesma partida (gid) e o mesmo dono", st["gid"] == g["gid"] and st["owner"] == "1", st["gid"])
    s2 = salvo(page)
    check("S1e", "a aba nova toma a gravação para si", bool(s2) and s2["gid"] == g["gid"] and s2["tab"] != aba_antes)
    check("S1f", "a tela do jogo fica aberta", page.evaluate("document.getElementById('game').classList.contains('on')"))
    ai0, hu0 = len(st["aiHand"]), len(st["pHand"])
    agiu = espera(lambda: (lambda e: e and (len(e["aiHand"]) < ai0 or e["phase"] != "playing"))(estado(page)), 10)
    check("S1g", "depois de voltar, a máquina age", bool(agiu))
    jogou = False
    fim = time.time() + 10
    while time.time() < fim and not jogou:
        e = estado(page)
        if e and e["phase"] != "playing":
            responde_maquina(page)
        elif e and e["turn"] == "hu" and not e["pend"] and not any(t[0] == "hu" for t in e["table"]):
            page.evaluate("humanPlay(0)")
            jogou = len(estado(page)["pHand"]) < hu0 or estado(page)["handNo"] != st["handNo"]
        time.sleep(0.2)
    check("S1h", "e a sua jogada entra", jogou)
    check("S1z", "sem erros de script", not page.e2e["erros"], page.e2e["erros"])
    m.fecha()


def s2_sua_vez(p):
    m = Mesa(p)
    page = m.aba()
    ok0 = ate_sua_vez(page, False) or ate_sua_vez(page, True)
    check("S2.0", "chega à sua vez gravada", ok0)
    g = salvo(page)
    recarrega(page)
    st = espera(lambda: estado(page), 5)
    check("S2a", "a pergunta aparece e a partida volta", bool(st) and len(page.e2e["dialogos"]) == 1, page.e2e["dialogos"])
    if not st:
        return m.fecha()
    ok, agora = igual(st, g["G"])
    check("S2b", "volta igual, na sua vez", ok and st["turn"] == "hu", {"agora": agora})
    hu0 = len(st["pHand"])
    page.evaluate("humanPlay(0)")
    check("S2c", "a sua jogada entra", len(estado(page)["pHand"]) == hu0 - 1)
    check("S2z", "sem erros de script", not page.e2e["erros"], page.e2e["erros"])
    m.fecha()


def s3_truco_pendente(p):
    m = Mesa(p)
    page = m.aba()
    check("S3.0", "havia gravação na sua vez antes do pedido", ate_sua_vez(page, True))
    page.evaluate("humanTruco()")
    st = estado(page)
    check("S3a", "pedir Truco apaga a gravação na hora (o pedido espera resposta)",
          st["phase"] == "truco_neg" and salvo(page) is None, {"phase": st["phase"], "salvo": bool(salvo(page))})
    recarrega(page)
    check("S3b", "recarregar no meio do pedido não oferece partida", len(page.e2e["dialogos"]) == 0, page.e2e["dialogos"])
    check("S3c", "e a partida não volta (sem repetir a decisão)", estado(page) is None)
    check("S3z", "sem erros de script", not page.e2e["erros"], page.e2e["erros"])
    m.fecha()


def s4_apuracao(p):
    m = Mesa(p)
    page = m.aba()
    visto = False
    for _ in range(6):
        if not ate_sua_vez(page, True):
            continue
        page.evaluate("humanPlay(0)")
        duas = espera(lambda: (lambda e: e if e and (len(e["table"]) == 2 or e["phase"] != "playing") else None)(estado(page)),
                      6, 0.03)
        if duas and len(duas["table"]) == 2 and duas["phase"] == "playing":
            visto = True
            break
    check("S4.0", "chega à vaza com as duas cartas na mesa", visto)
    if not visto:
        return m.fecha()
    check("S4a", "com a vaza sendo apurada, não há gravação", salvo(page) is None, salvo(page) and do_salvo(salvo(page)["G"]))
    recarrega(page)
    check("S4b", "recarregar na apuração não oferece partida", len(page.e2e["dialogos"]) == 0, page.e2e["dialogos"])
    check("S4c", "e a partida não volta (a vaza não é contada duas vezes)", estado(page) is None)
    check("S4z", "sem erros de script", not page.e2e["erros"], page.e2e["erros"])
    m.fecha()


def troca_conta(m, page, uid):
    m.usuario = None if uid is None else {"id": uid, "name": "Bia" if uid == 2 else "Ana"}
    if uid is None:
        page.evaluate("localStorage.removeItem('truco_local_user')")
    else:
        page.evaluate(f"localStorage.setItem('truco_local_user', JSON.stringify({json.dumps(m.usuario)}))")


def s5_conta(p):
    m = Mesa(p)
    page = m.aba()
    check("S5.0", "a Ana tem partida gravada", ate_sua_vez(page, True))
    g = salvo(page)
    troca_conta(m, page, 2)
    recarrega(page)
    check("S5a", "outra conta: não pergunta", len(page.e2e["dialogos"]) == 0, page.e2e["dialogos"])
    check("S5b", "outra conta: a partida não volta", estado(page) is None)
    check("S5c", "outra conta: a gravação da Ana fica", (salvo(page) or {}).get("gid") == g["gid"])
    troca_conta(m, page, None)
    recarrega(page)
    check("S5d", "sem conta: não pergunta e a gravação fica",
          len(page.e2e["dialogos"]) == 0 and estado(page) is None and (salvo(page) or {}).get("gid") == g["gid"])
    troca_conta(m, page, 1)
    recarrega(page)
    st = espera(lambda: estado(page), 5)
    check("S5e", "a Ana de volta: pergunta e retoma", bool(st) and len(page.e2e["dialogos"]) == 1 and st["gid"] == g["gid"])
    if st:
        troca_conta(m, page, 2)  # troca de conta no meio da partida, sem recarregar
        e = estado(page)
        if e["turn"] == "hu" and not e["pend"]:
            page.evaluate("humanPlay(0)")
        else:
            espera(lambda: (lambda x: x and x["turn"] == "hu")(estado(page)), 6)
        time.sleep(1.0)
        check("S5f", "trocada a conta no meio, a partida para de gravar (a próxima decisão apaga e não regrava)",
              salvo(page) is None, salvo(page) and salvo(page)["owner"])
    check("S5z", "sem erros de script", not page.e2e["erros"], page.e2e["erros"])
    m.fecha()


def s6_duas_abas(p):
    m = Mesa(p)
    a = m.aba()
    check("S6.0", "a aba A tem partida gravada", ate_sua_vez(a, True))
    g = salvo(a)
    tab_a = a.evaluate("cpuSaveTab()")
    b = m.aba(aceita=True)
    stb = espera(lambda: estado(b), 5)
    check("S6a", "a aba B pergunta e retoma a mesma partida", bool(stb) and stb["gid"] == g["gid"] and len(b.e2e["dialogos"]) == 1)
    tab_b = b.evaluate("cpuSaveTab()")
    check("S6b", "a gravação passa a ser da aba B", (salvo(b) or {}).get("tab") == tab_b and tab_b != tab_a)
    parou = espera(lambda: a.evaluate("TT_G._ended===true && document.getElementById('home').classList.contains('on')"), 4)
    check("S6c", "a aba A para na hora (fim sem pontuar) e volta ao início", bool(parou))
    antes = salvo(b)
    a.evaluate("try{humanPlay(0)}catch(e){}")
    a.evaluate("try{saveGameState()}catch(e){}")
    time.sleep(0.5)
    depois = salvo(b)
    check("S6d", "a aba A não grava por cima da B", depois == antes, depois and depois.get("tab"))
    hu0 = len(estado(b)["pHand"])
    b.bring_to_front()
    b.evaluate("humanPlay(0)")
    s = espera(lambda: (lambda x: x if x and len(x["G"]["pHand"]) == hu0 - 1 else None)(salvo(b)), 3)
    check("S6e", "a aba B joga e continua gravando", bool(s) and s["tab"] == tab_b)
    check("S6z", "sem erros de script", not a.e2e["erros"] and not b.e2e["erros"], a.e2e["erros"] + b.e2e["erros"])
    m.fecha()


def s7_recusa(p):
    m = Mesa(p)
    page = m.aba()
    check("S7.0", "havia partida gravada", ate_sua_vez(page, True))
    page.e2e["aceita"] = False
    recarrega(page)
    check("S7a", "a pergunta aparece uma vez", len(page.e2e["dialogos"]) == 1, page.e2e["dialogos"])
    check("S7b", "recusada, a gravação é apagada e a partida não volta", salvo(page) is None and estado(page) is None)
    m.fecha()


def s8_vencida(p):
    m = Mesa(p)
    page = m.aba()
    check("S8.0", "havia partida gravada", ate_sua_vez(page, True))
    page.evaluate("""() => { const s=JSON.parse(localStorage.getItem('truco_save')); s.ts=Date.now()-3600001;
      localStorage.setItem('truco_save', JSON.stringify(s)); }""")
    recarrega(page)
    check("S8a", "com mais de 1 hora: não pergunta, apaga e não volta",
          len(page.e2e["dialogos"]) == 0 and salvo(page) is None and estado(page) is None, page.e2e["dialogos"])
    m.fecha()


def s9_adulterada(p):
    m = Mesa(p)
    page = m.aba()
    check("S9.0", "havia partida gravada", ate_sua_vez(page, True))
    original = page.evaluate("localStorage.getItem('truco_save')")
    for code, desc, js in (
        ("S9a", "placar acima da meta", "s.G.score.hu=99"),
        ("S9b", "carta repetida na mão", "s.G.pHand[1]=s.G.pHand[0]"),
        ("S9c", "carta fora do baralho", "s.G.aiHand[0]={id:'99-Ouros'}"),
        ("S9d", "personagem que não existe", "s.G.char={id:'nao-existe'}"),
    ):
        page.evaluate(f"() => {{ const s=JSON.parse({json.dumps(original)}); {js}; localStorage.setItem('truco_save', JSON.stringify(s)); }}")
        recarrega(page)
        check(code, f"adulterada ({desc}): não pergunta, apaga e não volta",
              len(page.e2e["dialogos"]) == 0 and salvo(page) is None and estado(page) is None,
              {"dialogos": page.e2e["dialogos"], "salvo": bool(salvo(page))})
    m.fecha()


def s10_torneio(p):
    m = Mesa(p)
    page = m.aba()
    page.evaluate("BRACKET.currentMatch={id:'e2e'}")
    comeca(page)
    if estado(page)["turn"] == "hu":
        page.evaluate("humanPlay(0)")
    time.sleep(1.2)
    check("S10a", "partida de chave (BRACKET.currentMatch) não é gravada", salvo(page) is None)
    page.evaluate("BRACKET.currentMatch=null")
    page.evaluate("() => { show('game'); startGame(CHARS[0]); TT_G.tourney={round:1}; }")
    page.wait_for_function("TT_G.handNo===1 && TT_G.pHand.length===3", timeout=8000)
    time.sleep(1.5)
    check("S10b", "partida de torneio (TT_G.tourney) não é gravada", salvo(page) is None)
    m.fecha()


def s11_fim(p):
    m = Mesa(p)
    page = m.aba()
    check("S11.0", "havia partida gravada", ate_sua_vez(page, True))
    page.evaluate("endGame('hu')")
    time.sleep(0.6)
    check("S11a", "o fim da partida apaga a gravação", page.evaluate("TT_G.phase") == "game_over" and salvo(page) is None)
    m.fecha()


def s12_nova(p):
    m = Mesa(p)
    page = m.aba()
    check("S12.0", "havia partida gravada", ate_sua_vez(page, True))
    velho = salvo(page)["gid"]
    page.evaluate("() => { show('game'); startGame(CHARS[1]); }")
    page.wait_for_function("TT_G.handNo===1 && TT_G.pHand.length===3 && TT_G.char.id===CHARS[1].id", timeout=8000)
    page.wait_for_function("!TT_G._dealUntil || Date.now() >= TT_G._dealUntil", timeout=12000)
    s = espera(lambda: (lambda x: x if x and x["gid"] != velho else None)(salvo(page)), 4)
    # a partida nova pode começar com a máquina cantando (sem gravação); então basta que a velha não fique
    novo_ok = s is not None or salvo(page) is None
    check("S12a", "a partida nova troca a gravação (outra partida, a velha não fica)", novo_ok and (salvo(page) or {}).get("gid") != velho)
    m.fecha()


CENARIOS = [("S1", s1_vez_da_maquina), ("S2", s2_sua_vez), ("S3", s3_truco_pendente), ("S4", s4_apuracao),
            ("S5", s5_conta), ("S6", s6_duas_abas), ("S7", s7_recusa), ("S8", s8_vencida), ("S9", s9_adulterada),
            ("S10", s10_torneio), ("S11", s11_fim), ("S12", s12_nova)]

print(f"navegador: {BROWSER}  runtime: {os.path.abspath(RUNTIME)}  modo: {'NEGATIVO ' + NEG if NEG else 'CORRIGIDO'}", flush=True)
with sync_playwright() as p:
    for nome, cen in CENARIOS:
        CENARIO[0] = nome
        print(f"--- {nome} {cen.__name__}", flush=True)
        try:
            cen(p)
        except Exception as e:  # um cenário que quebra não esconde os outros
            print("ERRO no cenário", nome, repr(e)[:400], flush=True)
            FALHAS.append((nome, "erro"))

cenarios_falhos = sorted({c for c, _ in FALHAS}, key=lambda c: int(c[1:]))
print("falhas:", len(FALHAS), FALHAS)
print("cenários com falha:", cenarios_falhos)
if NEG:
    esperado = MUTACOES[NEG][2]
    pegou = esperado <= set(cenarios_falhos)
    print(f"controle negativo '{NEG}': esperado falhar {sorted(esperado)} -> {'DETECTADO' if pegou else 'NÃO DETECTADO'}")
    sys.exit(0 if pegou else 1)
sys.exit(1 if FALHAS else 0)
