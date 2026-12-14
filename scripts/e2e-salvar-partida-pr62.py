"""PR #62, rodadas 2 a 5: salvar e retomar a partida avulsa contra a máquina, num navegador de verdade.

Serve o runtime de dist/public/game-runtime.js (ou E2E_RUNTIME) por cima do servidor em BASE_URL e roda:
  S1  vez da máquina: joga, recarrega, aceita, a partida volta igual e a máquina age
  S2  sua vez: recarrega na sua vez, a partida volta igual e a sua jogada entra
  S3  pedido de Truco pendente: a gravação some ao pedir; recarregar não oferece nada
  S4  vaza sendo apurada (duas cartas na mesa): sem gravação; recarregar não oferece nada
  S5  conta: outra conta e sem conta não veem nem apagam; a dona retoma; troca de conta no meio para de gravar
  S6  duas abas (rodada 3, trava da conta): com a partida aberta na aba A, a aba B não retoma; A segue; A fecha e B retoma
  S7  recusar apaga; S8 mais de 1 hora apaga; S9 gravação adulterada (inclusive regras do jogo) apaga sem perguntar
  S10 torneio e chave não gravam; S11 fim de partida apaga e solta a trava; S12 partida nova troca a gravação
  S13 (rodada 3) duas abas pedem a retomada ao mesmo tempo: só uma retoma
  S14 (rodada 3) a conta B começa e termina uma partida no mesmo aparelho: a gravação da conta A fica; A retoma
  S15 (rodada 3) sessão: sem a confirmação do servidor não oferece; confirmada, oferece; expirada, não oferece nem apaga
  S16 (rodada 3) replay na tela: nome, tipo e placar do replay entram como texto (nada executa)
  S17 (rodada 4) o aparelho não deixa apagar nem sobrescrever: a jogada não acontece, a partida para, e retoma de antes
  S18 (rodada 4) a conta muda em outra aba: a partida da conta anterior para na hora, sem pontuar, e fica salva para ela
  S19 (rodada 4) sair da tela do jogo (show de outra tela) no meio da partida solta a trava: outra aba retoma
  S20 (rodada 4) torneio começado com uma partida avulsa salva: não pega a trava nem apaga a avulsa; outra aba a retoma
  S21 (rodada 5) a conta muda em outra aba: esta aba pergunta ao servidor UMA vez; com a resposta presa, a partida nova da
      conta nova joga sem parar e sem gravar; solta a resposta, a conta é confirmada, a trava vem e a partida grava
  S22 (rodada 5) sair da tela do jogo antes de a trava chegar (microtarefa ou sessão ainda presa): nenhuma trava, nenhuma gravação

Uso:
  python3 scripts/e2e-salvar-partida-pr62.py                 # corrigido: tudo tem de passar
  python3 scripts/e2e-salvar-partida-pr62.py --neg pedido    # controle negativo: S3 e S4 têm de falhar
  (--neg conta | abas | sessao | validacao | regras | replay | torneio | fim | invalidar | identidade | dona | sair | florenvido
   | revalida | saidapendente)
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

# Controle negativo: cada mutação desfaz uma correção (rodadas 2 e 3) e diz quais cenários têm de falhar.
MUTACOES = {
    "pedido": ([("if(!cpuSaveDrop()){cpuSaveHalt(CPU_SAVE_MSG_DEVICE);return false;}cpuSaveSchedule();return true;}",
                 "cpuSaveSchedule();return true;}")], {"S3", "S4"}),
    # P2-062-R2-02: todas as contas na mesma gravação, sem conferir o dono.
    "conta": ([("function cpuSaveKey(owner){return CPU_SAVE_KEY+owner;}", "function cpuSaveKey(owner){return CPU_SAVE_KEY+'1';}"),
               ("if(!cpuSaveOwnerOk(rec.owner)||rec.owner!==owner)return null;", "if(!cpuSaveOwnerOk(rec.owner))return null;")],
              {"S5", "S14"}),
    # P2-062-R2-01: a trava da conta ignorada (a aba pega a partida mesmo com ela em outra aba).
    "abas": ([("if(!lock||CPU_SAVE_LOCK.release||!wanted()){res(false);return;}", "if(CPU_SAVE_LOCK.release||!wanted()){res(false);return;}")],
             {"S6", "S13"}),
    # P2-062-R2-03: oferece sem esperar a sessão confirmada.
    "sessao": ([("if(!CPU_SAVE_LOADED||CPU_SAVE_OFFERED||typeof CPU_SAVE_SESSION!=='string')return;", "if(!CPU_SAVE_LOADED||CPU_SAVE_OFFERED)return;"),
                ("    if(!user||user!==CPU_SAVE_SESSION||CPU_SAVE_BROKEN||cpuSaveBusy())return false;", "    if(!user||CPU_SAVE_BROKEN||cpuSaveBusy())return false;")],
               {"S15"}),
    "validacao": ([("if(!S.score||!int(S.score.hu,0,target-1)||!int(S.score.ai,0,target-1))return null;", "if(!S.score)return null;")], {"S9"}),
    # P2-062-R2-04: regras do jogo fora da validação (Truco sem resposta, quem já jogou).
    "regras": ([("||(S.truLvl===1)!==(S.truChal===null)||!S._trucoAnswered)return null;", "||(S.truLvl===1)!==(S.truChal===null))return null;"),
                ("  for(const who of['hu','ai'])if(S.pfirst[who]!==(done.length>0||table.some(t=>t.player===who)))return null;\n", "")],
               {"S9"}),
    # P2-062-R2-05: o texto do replay entra como HTML.
    "replay": ([("function replayEsc(v){return String(v).replace(", "function replayEsc(v){return String(v);String(v).replace("),
                ("function replayNum(v){return Number.isInteger(v)&&v>=0&&v<=999?v:0;}", "function replayNum(v){return v;}")],
               {"S16"}),
    # P3-062-R3-01: torneio e chave tratados como partida avulsa.
    "torneio": ([("return !!(G&&!G.isOnline&&!G.spectating&&!G.tourney&&!(typeof BRACKET!=='undefined'&&BRACKET&&BRACKET.currentMatch));",
                  "return !!(G&&!G.isOnline&&!G.spectating);")], {"S10", "S20"}),
    # P3-062-R2-03: o fim da partida não solta a trava (a próxima partida da conta, em outra aba, não é salva).
    "fim": ([("  cpuSaveDrop();cpuSaveRelease();\n", "  cpuSaveDrop();\n")], {"S11"}),
    # P2-062-R3-01: a decisão segue mesmo sem conseguir invalidar a gravação de antes.
    "invalidar": ([("if(!cpuSaveDrop()){cpuSaveHalt(CPU_SAVE_MSG_DEVICE);return false;}", "cpuSaveDrop();")], {"S17"}),
    # P2-062-R3-02: a troca de conta (em outra aba) não para a partida da conta anterior.
    "identidade": ([("function cpuSaveIdentityGuard(){", "function cpuSaveIdentityGuard(){return;")], {"S18"}),
    # P2-062-R3-02: a decisão não confere a dona da partida (conta trocada sem aviso a esta aba).
    "dona": ([("if(!cpuSaveOwnerStill(TT_G)){cpuSaveHalt(CPU_SAVE_MSG_ACCOUNT);return false;}if(!cpuSaveDrop())", "if(!cpuSaveDrop())")], {"S5"}),
    # P3-062-R3-02: sair da tela do jogo não solta a trava.
    "sair": ([("if(id!=='game')cpuSaveLeft();", "")], {"S19"}),
    # P2-062-R3-03: Flor e Envido incoerentes com as cartas aceitos.
    "florenvido": ([("  if(sung.some(p=>!hFlor[p]))return null;\n", ""),
                    ("  if(S.envWinner!==null&&!(S.envChain.length>0&&S.envRes&&S.envWinner===envGanha))return null;\n", "")], {"S9"}),
    # P2-062-R4-01: a troca de conta em outra aba não pergunta ao servidor (a sessão fica sem confirmação).
    "revalida": ([("  cpuSaveIdentityGuard();\n  cpuSaveRevalidate();\n}", "  cpuSaveIdentityGuard();\n}")], {"S21"}),
    # P3-062-R4-01: sair da tela só cancela quem já segura a trava (o pedido pendente pega a trava depois).
    "saidapendente": ([("  if(!cpuSaveHolds(G)&&!(cpuSaveMode(G)&&(G._claimWait||G._claiming)))return;", "  if(!cpuSaveHolds(G))return;")], {"S22"}),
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
        for antes, depois in MUTACOES[NEG][0]:
            assert s.count(antes) == 1, (NEG, s.count(antes), antes[:60])
            s = s.replace(antes, depois)
    return s


CORPO = corpo_runtime()


ABERTAS = []  # abas abertas (a pausa usa uma delas para o Playwright entregar os eventos, como as perguntas)


def pausa(seg):
    """Espera deixando o Playwright entregar eventos (no modo síncrono, time.sleep não entrega: uma pergunta
    aberta na página só chegaria ao tratador na próxima chamada)."""
    for pg in reversed(ABERTAS):
        try:
            if not pg.is_closed():
                pg.wait_for_timeout(int(seg * 1000))
                return
        except Exception:
            pass
    time.sleep(seg)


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
        # Sessão (rodada 3): "ok" responde a conta; "segura" prende a resposta do servidor até solta_sessao();
        # "401" responde sessão expirada.
        self.sessao = "ok"
        self.retidas = []
        self.consultas = 0  # pedidos de localAuth.profile que chegaram ao servidor (de todas as abas)

    def _responde(self, r):
        url = r.request.url
        path = url.split("/api/trpc/")[1].split("?")[0]
        procs = path.split(",")
        if self.sessao == "401" and "batch=1" not in url and procs[0].endswith("localAuth.profile"):
            erro = {"error": {"json": {"message": "Sessão expirada", "code": -32001,
                                       "data": {"code": "UNAUTHORIZED", "httpStatus": 401, "path": "localAuth.profile"}}}}
            return r.fulfill(status=401, content_type="application/json", body=json.dumps(erro))

        def um(proc):
            return {"result": {"data": {"json": self.usuario if proc.endswith("localAuth.profile") else None}}}
        body = [um(x) for x in procs] if "batch=1" in url else um(procs[0])
        r.fulfill(status=200, content_type="application/json", body=json.dumps(body))

    def _trpc(self, r):
        if "localAuth.profile" in r.request.url:
            self.consultas += 1
        if self.sessao == "segura" and "localAuth.profile" in r.request.url:
            self.retidas.append(r)  # o servidor ainda não respondeu
            return
        self._responde(r)

    def solta_sessao(self):
        """O servidor responde agora, a todas as abas que esperavam, uma logo atrás da outra."""
        self.sessao = "ok"
        retidas, self.retidas = self.retidas, []
        for r in retidas:
            self._responde(r)

    def aba(self, aceita=True, sessao=True):
        page = self.ctx.new_page()
        page.e2e = {"aceita": aceita, "dialogos": [], "erros": []}
        page.on("pageerror", lambda e: page.e2e["erros"].append(str(e)))

        def ao_dialogo(d):
            page.e2e["dialogos"].append(d.message)
            d.accept() if page.e2e["aceita"] else d.dismiss()
        page.on("dialog", ao_dialogo)
        page.goto(BASE, wait_until="load")
        ABERTAS.append(page)
        pronto(page, sessao)
        self.abas.append(page)
        return page

    def fecha_aba(self, page):
        """Fecha a aba (o navegador solta a trava que ela segurava)."""
        page.close()
        self.abas.remove(page)
        ABERTAS.remove(page)
        pausa(0.5)

    def fecha(self):
        for pg in self.abas:
            if pg in ABERTAS:
                ABERTAS.remove(pg)
        self.b.close()


def pronto(page, sessao=True):
    """Página aberta; com sessao=True, também a sessão conferida pelo servidor (e a oferta, se houver, feita)."""
    page.wait_for_function("typeof startGame==='function' && typeof humanPlay==='function' && typeof TT_G!=='undefined'"
                           " && document.readyState==='complete' && CPU_SAVE_LOADED===true", timeout=30000)
    if sessao:
        page.wait_for_function("CPU_SAVE_SESSION!==undefined", timeout=15000)
    pausa(0.6)


def recarrega(page, sessao=True):
    page.e2e["dialogos"].clear()
    page.reload(wait_until="load")
    pronto(page, sessao)


def salvo(page, conta=1):
    raw = page.evaluate(f"localStorage.getItem('truco_save:{conta}')")
    return json.loads(raw) if raw else None


def espera(cond, seg=8.0, passo=0.1):
    fim = time.time() + seg
    while time.time() < fim:
        v = cond()
        if v:
            return v
        pausa(passo)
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
    pausa(0.2)


def gravacao_em_dia(page):
    """A gravação existe e é deste momento (mesma vez e mesma mesa)."""
    st = estado(page)
    s = salvo(page, st["owner"]) if st and st.get("owner") else None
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
    # Truco e Flor respondem pela barra; o Envido (a máquina canta depois da sua carta, regra do pé) pelo painel dele.
    page.evaluate("() => { const b=document.querySelector('#sbtns .sb-yes')||document.querySelector('#m-envido .mb-yes, #m-flor .mb-yes'); if(b) b.click(); }")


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
    fim = time.time() + 30  # a máquina pode cantar (Envido do pé, Flor, Truco) e a vez demorar; 10 s era justo demais
    while time.time() < fim and not jogou:
        e = estado(page)
        if e and e["phase"] != "playing":
            responde_maquina(page)
        elif e and e["turn"] == "hu" and not e["pend"] and not any(t[0] == "hu" for t in e["table"]):
            page.evaluate("humanPlay(0)")
            jogou = len(estado(page)["pHand"]) < hu0 or estado(page)["handNo"] != st["handNo"]
        pausa(0.2)
    check("S1h", "e a sua jogada entra", jogou, estado(page))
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
    recarrega(page, sessao=False)  # sem conta o servidor não confirma conta nenhuma
    pausa(1.0)
    check("S5d", "sem conta: não pergunta e a gravação fica",
          len(page.e2e["dialogos"]) == 0 and estado(page) is None and (salvo(page) or {}).get("gid") == g["gid"])
    troca_conta(m, page, 1)
    recarrega(page)
    st = espera(lambda: estado(page), 5)
    check("S5e", "a Ana de volta: pergunta e retoma", bool(st) and len(page.e2e["dialogos"]) == 1 and st["gid"] == g["gid"])
    if st:
        # Rodada 4 (P2-062-R3-02): troca de conta no aparelho sem aviso a esta aba (mesma página, sem evento): a
        # próxima decisão (sua ou da máquina) não acontece, a partida para sem pontuar e a gravação fica para a Ana.
        espera(lambda: (lambda x: x and x["turn"] == "hu" and not x["pend"] and gravacao_em_dia(page))(estado(page)), 8)
        antes = estado(page)
        g1 = salvo(page)
        troca_conta(m, page, 2)
        if antes["turn"] == "hu" and not antes["pend"]:
            page.evaluate("humanPlay(0)")
        pausa(1.5)
        depois = estado(page)
        toast = page.evaluate("document.getElementById('toast').textContent||''")
        check("S5f", "trocada a conta no meio: a decisão não acontece e a partida para, sem pontuar",
              bool(depois) and depois["ended"] and depois["pHand"] == antes["pHand"] and depois["score"] == antes["score"]
              and "A conta mudou" in toast, {"depois": depois, "toast": toast})
        check("S5g", "e a gravação da Ana fica como estava (para ela retomar)",
              (salvo(page, 1) or {}).get("gid") == g1["gid"] and salvo(page, 2) is None)
    check("S5z", "sem erros de script", not page.e2e["erros"], page.e2e["erros"])
    m.fecha()


def s6_duas_abas(p):
    """Rodada 3 (P2-062-R2-01): a aba que joga segura a trava da conta; outra aba não pega a partida."""
    m = Mesa(p)
    a = m.aba()
    check("S6.0", "a aba A tem partida gravada", ate_sua_vez(a, True))
    g = salvo(a)
    tab_a = a.evaluate("cpuSaveTab()")
    b = m.aba(aceita=True)
    pausa(1.0)
    aviso = espera(lambda: "aberta em outra aba" in b.evaluate("document.getElementById('toast').textContent||''"), 3)
    check("S6a", "com a partida aberta na aba A, a aba B não pergunta nem retoma",
          len(b.e2e["dialogos"]) == 0 and estado(b) is None, b.e2e["dialogos"])
    check("S6b", "a aba B avisa que a partida está aberta em outra aba", bool(aviso))
    check("S6c", "a gravação continua da aba A", (salvo(a) or {}).get("tab") == tab_a and (salvo(a) or {}).get("gid") == g["gid"])
    hu0 = len(estado(a)["pHand"])
    a.bring_to_front()
    a.evaluate("humanPlay(0)")
    s = espera(lambda: (lambda x: x if x and len(x["G"]["pHand"]) == hu0 - 1 and x["tab"] == tab_a else None)(salvo(a)), 4)
    check("S6d", "a aba A segue jogando e gravando", bool(s) and not a.evaluate("TT_G._ended"))
    def estavel_a():
        e = estado(a)
        if e and e["phase"] != "playing":
            responde_maquina(a)  # a máquina cantou (Envido do pé, Flor, Truco): responde, como a pessoa faria
        return bool(e and e["phase"] == "playing" and e["turn"] == "hu" and not e["pend"] and gravacao_em_dia(a))
    est = espera(estavel_a, 15)
    g2 = salvo(a)
    m.fecha_aba(a)  # fechar A solta a trava
    b.bring_to_front()
    recarrega(b)
    stb = espera(lambda: estado(b), 5)
    check("S6e", "fechada a aba A, a aba B pergunta e retoma a mesma partida",
          bool(stb) and bool(g2) and stb["gid"] == g2["gid"] and len(b.e2e["dialogos"]) == 1,
          {"dialogos": b.e2e["dialogos"], "A_estavel": bool(est), "gravacao_antes_de_fechar": bool(g2),
           "gravacao_depois": bool(salvo(b)), "toast_b": b.evaluate("document.getElementById('toast').textContent||''")})
    tab_b = b.evaluate("cpuSaveTab()")
    check("S6f", "a gravação passa a ser da aba B", (salvo(b) or {}).get("tab") == tab_b and tab_b != tab_a)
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
    page.evaluate("""() => { const s=JSON.parse(localStorage.getItem('truco_save:1')); s.ts=Date.now()-3600001;
      localStorage.setItem('truco_save:1', JSON.stringify(s)); }""")
    recarrega(page)
    check("S8a", "com mais de 1 hora: não pergunta, apaga e não volta",
          len(page.e2e["dialogos"]) == 0 and salvo(page) is None and estado(page) is None, page.e2e["dialogos"])
    m.fecha()


def s9_adulterada(p):
    m = Mesa(p)
    page = m.aba()
    check("S9.0", "havia partida gravada", ate_sua_vez(page, True))
    original = page.evaluate("localStorage.getItem('truco_save:1')")
    for code, desc, js in (
        ("S9a", "placar acima da meta", "s.G.score.hu=99"),
        ("S9b", "carta repetida na mão", "s.G.pHand[1]=s.G.pHand[0]"),
        ("S9c", "carta fora do baralho", "s.G.aiHand[0]={id:'99-Ouros'}"),
        ("S9d", "personagem que não existe", "s.G.char={id:'nao-existe'}"),
        # Rodada 3 (P2-062-R2-04): estados que as regras do jogo não produzem.
        ("S9e", "Truco da máquina sem resposta, em jogo", "s.G._trucoAnswered=false"),
        ("S9f", "quem já jogou na mão não bate com a mesa", "s.G.pfirst.ai=!s.G.pfirst.ai"),
        # Rodada 4 (P2-062-R3-03): Flor de quem não tem Flor; vencedor do Envido que perde nos pontos.
        ("S9g", "Flor cantada por quem não tem Flor",
         "const D=new Map(makeDeck().map(c=>[c.id,c])),cs=w=>s.G.dealt[w].map(c=>D.get(c.id));"
         "const sem=['hu','ai'].find(w=>!calcEnvido(cs(w)).hasFlor)||'hu';"
         "Object.assign(s.G,{florChain:['flor'],flBet:3,florChal:sem,florSung:{hu:sem==='hu',ai:sem==='ai'},envRes:true})"),
        ("S9h", "vencedor do Envido que perde nos pontos",
         "const D=new Map(makeDeck().map(c=>[c.id,c])),cs=w=>s.G.dealt[w].map(c=>D.get(c.id));"
         "const ph=calcEnvido(cs('hu')).pts,pa=calcEnvido(cs('ai')).pts;"
         "const gan=ph>pa?'hu':pa>ph?'ai':s.G.handMano,per=gan==='hu'?'ai':'hu';"
         "Object.assign(s.G,{envChain:['envido'],envBet:2,envChal:'hu',lastEnvChal:'hu',envRes:true,envWinner:per,"
         "showdown:[{who:per,kind:'envido',shown:false,cards:s.G.dealt[per].slice(0,2)}]})"),
    ):
        page.evaluate(f"() => {{ const s=JSON.parse({json.dumps(original)}); {js}; localStorage.setItem('truco_save:1', JSON.stringify(s)); }}")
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
    pausa(1.2)
    check("S10a", "partida de chave (BRACKET.currentMatch) não é gravada", salvo(page) is None)
    page.evaluate("BRACKET.currentMatch=null")
    page.evaluate("() => { show('game'); startGame(CHARS[0]); TT_G.tourney={round:1}; }")
    page.wait_for_function("TT_G.handNo===1 && TT_G.pHand.length===3", timeout=8000)
    pausa(1.5)
    check("S10b", "partida de torneio (TT_G.tourney) não é gravada", salvo(page) is None)
    m.fecha()


def s11_fim(p):
    m = Mesa(p)
    page = m.aba()
    check("S11.0", "havia partida gravada", ate_sua_vez(page, True))
    page.evaluate("endGame('hu')")
    pausa(0.6)
    check("S11a", "o fim da partida apaga a gravação", page.evaluate("TT_G.phase") == "game_over" and salvo(page) is None)
    # Rodada 3: o fim solta a trava da conta; a próxima partida dela, em outra aba, é gravada.
    b = m.aba()
    tab_b = b.evaluate("cpuSaveTab()")
    ate_sua_vez(b, True, tentativas=4)
    s = (lambda x: x if x and x["tab"] == tab_b and x["gid"] == b.evaluate("TT_G._gid") else None)(salvo(b))
    check("S11b", "depois do fim, a partida nova da conta em outra aba é gravada (a trava foi solta)", bool(s))
    check("S11z", "sem erros de script", not page.e2e["erros"] and not b.e2e["erros"], page.e2e["erros"] + b.e2e["erros"])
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


def s13_retomadas_simultaneas(p):
    """Rodada 3 (P2-062-R2-01): duas abas pedem a retomada no mesmo instante; só uma retoma."""
    m = Mesa(p)
    a = m.aba()
    check("S13.0", "havia partida gravada", ate_sua_vez(a, True))
    g = salvo(a)
    m.fecha_aba(a)
    m.sessao = "segura"  # as duas abas abrem esperando o servidor
    b = m.aba(sessao=False)
    c = m.aba(sessao=False)
    check("S13a", "sem a sessão confirmada, nenhuma das duas pergunta", len(b.e2e["dialogos"]) + len(c.e2e["dialogos"]) == 0)
    m.solta_sessao()  # o servidor responde às duas de uma vez: as duas pedem a retomada juntas
    espera(lambda: estado(b) or estado(c), 6)
    pausa(1.5)
    sb, sc = estado(b), estado(c)
    retomaram = [x for x in (sb, sc) if x and x["gid"] == g["gid"]]
    check("S13b", "só uma das duas abas pergunta", len(b.e2e["dialogos"]) + len(c.e2e["dialogos"]) == 1,
          {"b": b.e2e["dialogos"], "c": c.e2e["dialogos"]})
    check("S13c", "só uma das duas abas retoma a partida", len(retomaram) == 1, {"b": bool(sb), "c": bool(sc)})
    dona = b if sb else c
    check("S13d", "a gravação fica com a aba que retomou", (salvo(dona) or {}).get("tab") == dona.evaluate("cpuSaveTab()"))
    check("S13z", "sem erros de script", not b.e2e["erros"] and not c.e2e["erros"], b.e2e["erros"] + c.e2e["erros"])
    m.fecha()


def s14_outra_conta_no_aparelho(p):
    """Rodada 3 (P2-062-R2-02): uma gravação por conta; a conta B jogando não apaga a da conta A."""
    m = Mesa(p)
    page = m.aba()
    check("S14.0", "a Ana tem partida gravada", ate_sua_vez(page, True))
    g = salvo(page)
    troca_conta(m, page, 2)
    recarrega(page)
    check("S14a", "a Bia entra: nada a perguntar", len(page.e2e["dialogos"]) == 0, page.e2e["dialogos"])
    ok = ate_sua_vez(page, True, tentativas=4)
    sb = salvo(page, 2)
    check("S14b", "a partida da Bia é gravada na gravação dela", ok and bool(sb) and sb["owner"] == "2" and sb["gid"] != g["gid"])
    check("S14c", "e a gravação da Ana continua lá", (salvo(page, 1) or {}).get("gid") == g["gid"])
    page.evaluate("endGame('hu')")
    pausa(0.6)
    check("S14d", "a Bia termina a partida: a dela sai, a da Ana fica",
          salvo(page, 2) is None and (salvo(page, 1) or {}).get("gid") == g["gid"])
    troca_conta(m, page, 1)
    recarrega(page)
    st = espera(lambda: estado(page), 5)
    check("S14e", "a Ana de volta: pergunta e retoma a partida dela",
          bool(st) and st["gid"] == g["gid"] and len(page.e2e["dialogos"]) == 1, page.e2e["dialogos"])
    check("S14z", "sem erros de script", not page.e2e["erros"], page.e2e["erros"])
    m.fecha()


def s15_sessao(p):
    """Rodada 3 (P2-062-R2-03): só oferece depois de o servidor confirmar a conta."""
    m = Mesa(p)
    page = m.aba()
    check("S15.0", "havia partida gravada", ate_sua_vez(page, True))
    g = salvo(page)
    m.sessao = "segura"
    recarrega(page, sessao=False)
    pausa(1.5)
    check("S15a", "sessão ainda não confirmada: não pergunta, não retoma e a gravação fica",
          len(page.e2e["dialogos"]) == 0 and estado(page) is None and (salvo(page) or {}).get("gid") == g["gid"],
          page.e2e["dialogos"])
    m.solta_sessao()
    st = espera(lambda: estado(page), 6)
    check("S15b", "o servidor confirma a conta: pergunta e retoma",
          bool(st) and st["gid"] == g["gid"] and len(page.e2e["dialogos"]) == 1, page.e2e["dialogos"])
    m.sessao = "401"
    recarrega(page, sessao=True)
    pausa(1.0)
    check("S15c", "sessão expirada: não pergunta nem retoma",
          len(page.e2e["dialogos"]) == 0 and estado(page) is None and page.evaluate("CPU_SAVE_SESSION") is None,
          page.e2e["dialogos"])
    check("S15d", "e a gravação da conta não é apagada (espera a dona entrar de novo)",
          (salvo(page) or {}).get("gid") == g["gid"])
    check("S15z", "sem erros de script", not page.e2e["erros"], page.e2e["erros"])
    m.fecha()


def s16_replay_texto(p):
    """Rodada 3 (P2-062-R2-05): o que vem do replay entra na tela como texto."""
    m = Mesa(p)
    page = m.aba()
    mal = '<img src=x onerror="window.__xss=(window.__xss||0)+1">'
    # Evento 1: tipo e placar adulterados. Evento 2: carta jogada pela máquina (o rótulo leva o nome adulterado).
    page.evaluate("""(mal) => {
      const c = makeDeck()[0];
      _replayData = { char: { ...CHARS[0], name: mal }, finalScore: { hu: mal, ai: 3 }, hist: [],
        events: [{ type: mal, data: { player: 'ai', hand: 1 }, ts: Date.now(), score: { hu: mal, ai: 0 }, rw: [] },
                 { type: 'card_played', data: { player: 'ai', card: c, hand: 1 }, ts: Date.now(), score: { hu: 0, ai: 0 }, rw: [] }] };
      _replayCursor = 0; show('replay-scr'); }""", mal)
    le = """() => { const el = document.getElementById('replay-info'), tl = document.getElementById('replay-timeline');
      return { xss: window.__xss, imgs: document.querySelectorAll('#replay-scr img[src="x"]').length,
        texto: el ? el.textContent : '', html: el ? el.innerHTML : '', titulo: tl && tl.children[0] ? tl.children[0].title : '' }; }"""
    # A linha de cima (nome e placar final) antes de o quadro do evento escrever por cima dela.
    topo = page.evaluate("""() => { const f = renderReplayFrame; renderReplayFrame = () => {};
      try { renderReplay(); } finally { renderReplayFrame = f; }
      const el = document.getElementById('replay-info'); return el ? el.textContent : ''; }""")
    page.evaluate("renderReplay()")
    pausa(0.6)
    r0 = page.evaluate(le)
    page.evaluate("jumpReplay(1)")
    pausa(0.6)
    r1 = page.evaluate(le)
    check("S16a", "nenhum código do replay executa", r0["xss"] is None and r1["xss"] is None, (r0["xss"], r1["xss"]))
    check("S16b", "nenhum elemento é criado a partir do texto do replay", r0["imgs"] == 0 and r1["imgs"] == 0)
    check("S16c", "nome e placar final aparecem como texto (escapados; placar que não é número vira 0)",
          mal in topo and "Placar final: 0 × 3" in topo, topo)
    check("S16d", "tipo do evento e placar dele como texto", mal in r0["texto"] and "Placar: 0×0" in r0["texto"]
          and mal in r0["titulo"], r0)
    check("S16e", "o nome no rótulo da jogada da máquina como texto", (mal + " jogou") in r1["texto"], r1["texto"])
    check("S16z", "sem erros de script", not page.e2e["erros"], page.e2e["erros"])
    m.fecha()


def s17_aparelho_nao_deixa(p):
    """Rodada 4 (P2-062-R3-01): sem poder invalidar a gravação de antes, a decisão não acontece."""
    m = Mesa(p)
    page = m.aba()
    check("S17.0", "havia partida gravada, na sua vez", ate_sua_vez(page, True))
    antes = estado(page)
    g = salvo(page)
    # O aparelho passa a ignorar a remoção e a recusar a escrita da gravação (modo privado cheio, extensão, cota).
    page.evaluate("""() => { const P = Storage.prototype; window.__e2eSet = P.setItem; window.__e2eRem = P.removeItem;
      P.setItem = function (k, v) { if (String(k).startsWith('truco_save')) throw new DOMException('cheio', 'QuotaExceededError');
        return window.__e2eSet.call(this, k, v); };
      P.removeItem = function (k) { if (String(k).startsWith('truco_save')) return; return window.__e2eRem.call(this, k); }; }""")
    page.evaluate("humanPlay(0)")
    pausa(2.0)
    depois = estado(page)
    toast = page.evaluate("document.getElementById('toast').textContent||''")
    check("S17a", "a jogada não acontece: a carta fica na mão e a mesa vazia",
          bool(depois) and depois["pHand"] == antes["pHand"] and depois["table"] == [] and depois["score"] == antes["score"], depois)
    check("S17b", "a partida para e avisa (sem contar a última jogada)", bool(depois) and depois["ended"]
          and "não deixou atualizar" in toast, toast)
    check("S17c", "a gravação continua a de antes", (salvo(page) or {}).get("gid") == g["gid"]
          and do_salvo(salvo(page)["G"]) == do_salvo(g["G"]))
    check("S17d", "a trava da conta foi solta", page.evaluate("CPU_SAVE_LOCK.release===null"))
    page.evaluate("() => { Storage.prototype.setItem = window.__e2eSet; Storage.prototype.removeItem = window.__e2eRem; }")
    recarrega(page)
    st = espera(lambda: estado(page), 5)
    ok, a = igual(st, g["G"]) if st else (False, None)
    check("S17e", "o aparelho volta ao normal e a página recarrega: retoma exatamente de antes", bool(st) and ok
          and len(page.e2e["dialogos"]) == 1, a)
    if st and st["turn"] == "hu" and not st["pend"]:
        page.evaluate("humanPlay(0)")
        s = espera(lambda: (lambda x: x if x and len(x["G"]["pHand"]) == len(st["pHand"]) - 1 else None)(salvo(page)), 5)
        check("S17f", "e a jogada agora conta, uma vez só", bool(s) and len(estado(page)["pHand"]) == len(st["pHand"]) - 1)
    check("S17z", "sem erros de script", not page.e2e["erros"], page.e2e["erros"])
    m.fecha()


def s18_conta_muda_em_outra_aba(p):
    """Rodada 4 (P2-062-R3-02): a conta trocada em outra aba (evento storage) para a partida desta, sem pontuar."""
    m = Mesa(p)
    a = m.aba()
    check("S18.0", "a Ana tem partida gravada", ate_sua_vez(a, True))
    g = salvo(a)
    placar = estado(a)["score"]
    b = m.aba()
    m.usuario = {"id": 2, "name": "Bia"}  # a Bia entrou em B: a sessão do navegador (cookie) é dela para todas as abas
    m.sessao = "segura"  # o servidor ainda não respondeu a A: só o aviso de outra aba (storage) chegou
    b.evaluate("localStorage.setItem('truco_local_user', JSON.stringify({id:2,name:'Bia'}))")
    a.bring_to_front()
    st = espera(lambda: (lambda x: x if x and x["ended"] else None)(estado(a)), 4)
    toast = a.evaluate("document.getElementById('toast').textContent||''")
    check("S18a", "a aba A para a partida da Ana na hora, sem pontuar", bool(st) and st["score"] == placar, st)
    check("S18b", "e avisa que a conta mudou", "A conta mudou" in toast, toast)
    check("S18c", "a aba A não confirma a Bia como sessão (o aviso de outra aba não vale como servidor)",
          a.evaluate("CPU_SAVE_SESSION===undefined"))
    check("S18d", "a trava da conta foi solta", a.evaluate("CPU_SAVE_LOCK.release===null"))
    check("S18e", "a gravação da Ana fica", (salvo(a, 1) or {}).get("gid") == g["gid"] and salvo(a, 2) is None)
    pausa(2.0)
    check("S18f", "nada mais acontece na aba A (a máquina não joga)", estado(a)["score"] == placar and estado(a)["ended"])
    m.solta_sessao()
    # A Ana volta (na aba B) e retoma de onde parou.
    b.evaluate("localStorage.setItem('truco_local_user', JSON.stringify({id:1,name:'Ana'}))")
    m.usuario = {"id": 1, "name": "Ana"}
    b.bring_to_front()
    recarrega(b)
    stb = espera(lambda: estado(b), 5)
    check("S18g", "a Ana de volta em outra aba: pergunta e retoma a partida dela", bool(stb) and stb["gid"] == g["gid"]
          and len(b.e2e["dialogos"]) == 1, b.e2e["dialogos"])
    check("S18z", "sem erros de script", not a.e2e["erros"] and not b.e2e["erros"], a.e2e["erros"] + b.e2e["erros"])
    m.fecha()


def s19_sair_do_jogo(p):
    """Rodada 4 (P3-062-R3-02): sair da tela do jogo é abandonar a partida nesta aba; a trava é solta."""
    m = Mesa(p)
    a = m.aba()
    check("S19.0", "havia partida gravada", ate_sua_vez(a, True))
    g = salvo(a)
    # A tela do jogo contra a máquina não tem volta: qualquer navegação para outra tela (show) a deixa para trás.
    a.evaluate("show('home')")
    pausa(0.6)
    check("S19a", "a aba sai da tela do jogo para o início", a.evaluate("document.getElementById('home').classList.contains('on')"))
    check("S19b", "a trava da conta foi solta e a partida parou nesta aba",
          a.evaluate("CPU_SAVE_LOCK.release===null") and estado(a)["ended"])
    check("S19c", "a gravação fica", (salvo(a) or {}).get("gid") == g["gid"])
    b = m.aba()
    stb = espera(lambda: estado(b), 5)
    check("S19d", "outra aba pergunta e retoma a partida", bool(stb) and stb["gid"] == g["gid"] and len(b.e2e["dialogos"]) == 1,
          b.e2e["dialogos"])
    check("S19z", "sem erros de script", not a.e2e["erros"] and not b.e2e["erros"], a.e2e["erros"] + b.e2e["erros"])
    m.fecha()


def s20_torneio_com_avulsa(p):
    """Rodada 4 (P3-062-R3-01): o torneio não pega a trava nem apaga a partida avulsa salva."""
    m = Mesa(p)
    a = m.aba()
    check("S20.0", "havia partida avulsa gravada", ate_sua_vez(a, True))
    g = salvo(a)
    a.evaluate("() => { show('game'); startGame(CHARS[1]); TT_G.tourney={round:1}; }")
    a.wait_for_function("TT_G.handNo===1 && TT_G.pHand.length===3 && TT_G.tourney", timeout=8000)
    pausa(1.5)
    check("S20a", "a partida do torneio não pega a trava da conta", a.evaluate("CPU_SAVE_LOCK.release===null"))
    check("S20b", "e não apaga nem troca a partida avulsa salva", (salvo(a) or {}).get("gid") == g["gid"])
    b = m.aba()
    stb = espera(lambda: estado(b), 5)
    check("S20c", "outra aba retoma a partida avulsa enquanto esta joga o torneio",
          bool(stb) and stb["gid"] == g["gid"] and len(b.e2e["dialogos"]) == 1, b.e2e["dialogos"])
    check("S20z", "sem erros de script", not a.e2e["erros"] and not b.e2e["erros"], a.e2e["erros"] + b.e2e["erros"])
    m.fecha()


def s21_revalida_sessao(p):
    """Rodada 5 (P2-062-R4-01): o aviso de outra aba pede a confirmação ao servidor, uma vez, e a partida nova da
    conta nova joga sem parar enquanto a resposta não chega."""
    m = Mesa(p)
    a = m.aba()
    b = m.aba()
    antes = m.consultas
    m.usuario = {"id": 2, "name": "Bia"}
    m.sessao = "segura"
    b.evaluate("localStorage.setItem('truco_local_user', JSON.stringify({id:2,name:'Bia'}))")
    a.bring_to_front()
    check("S21a", "a aba A pergunta ao servidor sozinha, depois do aviso de outra aba",
          bool(espera(lambda: len(m.retidas) == 1, 5)), len(m.retidas))
    check("S21b", "e a conta fica por conferir (o aviso não vale como confirmação)",
          a.evaluate("CPU_SAVE_SESSION===undefined") and a.evaluate("CPU_SAVE_LOCK.release===null"))
    # A Bia começa uma partida nesta aba enquanto a resposta do servidor não chegou.
    comeca(a)
    ok = espera(lambda: (lambda st: st and st["phase"] == "playing" and not st["pend"] and st["turn"] == "hu"
                         and len(st["table"]) in (0, 1))(estado(a)) or (responde_maquina(a) and None), 12)
    st = estado(a)
    check("S21c", "partida da Bia começa na aba A com a conta por conferir", bool(st) and st["owner"] == "2", st)
    if ok and st:
        a.evaluate("humanPlay(0)")
        pausa(1.5)
        depois = estado(a)
        toast = a.evaluate("document.getElementById('toast').textContent||''")
        check("S21d", "a primeira decisão não interrompe a partida (nem avisa que a conta mudou)",
              bool(depois) and not depois["ended"] and len(depois["pHand"]) == len(st["pHand"]) - 1 and "A conta mudou" not in toast,
              {"depois": depois, "toast": toast})
    check("S21e", "enquanto o servidor não responde, nada é gravado nem travado",
          salvo(a, 2) is None and a.evaluate("CPU_SAVE_LOCK.release===null"))
    m.solta_sessao()
    check("S21f", "o servidor responde: a conta da Bia é confirmada", bool(espera(lambda: a.evaluate("CPU_SAVE_SESSION")=="2", 5)))
    espera(lambda: a.evaluate("CPU_SAVE_LOCK.release!==null"), 5)
    check("S21g", "a trava vem e a partida da Bia passa a ser gravada",
          a.evaluate("CPU_SAVE_LOCK.release!==null") and bool(espera(lambda: gravacao_em_dia(a), 8)))
    check("S21h", "uma pergunta só ao servidor por troca de conta (jogar não consulta)", m.consultas - antes == 1, m.consultas - antes)
    check("S21z", "sem erros de script", not a.e2e["erros"] and not b.e2e["erros"], a.e2e["erros"] + b.e2e["erros"])
    m.fecha()


def s22_sair_antes_da_trava(p):
    """Rodada 5 (P3-062-R4-01): sair da tela do jogo antes de a trava chegar cancela o pedido."""
    m = Mesa(p)
    a = m.aba()
    # (1) Conta já confirmada: a partida começa e a tela é deixada na mesma tarefa, antes do pedido da trava.
    a.evaluate("() => { show('game'); startGame(CHARS[0]); show('home'); }")
    pausa(1.5)
    check("S22a", "sair antes de o pedido da trava sair: a partida parou", bool(estado(a)) and estado(a)["ended"])
    check("S22b", "nenhuma trava: nem desta página nem do navegador",
          a.evaluate("CPU_SAVE_LOCK.release===null") and a.evaluate("navigator.locks.query().then(q=>q.held.length)") == 0)
    check("S22c", "nada foi gravado da partida abandonada", salvo(a, 1) is None)
    # (2) Sessão ainda sendo conferida: a partida espera a conta; sai; a confirmação chega depois.
    m.sessao = "segura"
    a.reload(wait_until="load")
    pronto(a, sessao=False)
    comeca(a)
    pausa(0.5)
    check("S22d", "com a sessão presa, a partida espera a conta e não pega a trava", a.evaluate("CPU_SAVE_LOCK.release===null"))
    a.evaluate("show('home')")
    pausa(0.4)
    m.solta_sessao()
    pausa(1.5)
    check("S22e", "a confirmação chega depois de sair: não pega a trava nem grava",
          a.evaluate("CPU_SAVE_LOCK.release===null") and a.evaluate("navigator.locks.query().then(q=>q.held.length)") == 0
          and salvo(a, 1) is None and bool(estado(a)) and estado(a)["ended"])
    # (3) Uma partida nova na mesma aba, depois, trava e grava normalmente.
    ok = ate_sua_vez(a, True)
    check("S22f", "uma partida nova depois disso trava e grava normalmente", ok and a.evaluate("CPU_SAVE_LOCK.release!==null"))
    check("S22z", "sem erros de script", not a.e2e["erros"], a.e2e["erros"])
    m.fecha()


CENARIOS = [("S1", s1_vez_da_maquina), ("S2", s2_sua_vez), ("S3", s3_truco_pendente), ("S4", s4_apuracao),
            ("S5", s5_conta), ("S6", s6_duas_abas), ("S7", s7_recusa), ("S8", s8_vencida), ("S9", s9_adulterada),
            ("S10", s10_torneio), ("S11", s11_fim), ("S12", s12_nova), ("S13", s13_retomadas_simultaneas),
            ("S14", s14_outra_conta_no_aparelho), ("S15", s15_sessao), ("S16", s16_replay_texto),
            ("S17", s17_aparelho_nao_deixa), ("S18", s18_conta_muda_em_outra_aba), ("S19", s19_sair_do_jogo),
            ("S20", s20_torneio_com_avulsa),
            ("S21", s21_revalida_sessao), ("S22", s22_sair_antes_da_trava)]
SO = [x for x in os.environ.get("E2E_SO", "").split(",") if x]  # rodar só alguns cenários (depuração)
if SO:
    CENARIOS = [c for c in CENARIOS if c[0] in SO]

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
    esperado = MUTACOES[NEG][1]
    pegou = esperado <= set(cenarios_falhos)
    print(f"controle negativo '{NEG}': esperado falhar {sorted(esperado)} -> {'DETECTADO' if pegou else 'NÃO DETECTADO'}")
    sys.exit(0 if pegou else 1)
sys.exit(1 if FALHAS else 0)
