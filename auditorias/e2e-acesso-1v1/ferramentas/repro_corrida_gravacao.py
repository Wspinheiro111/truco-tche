"""Reprodução, sob demanda, da corrida entre duas gravações da mesma sala (`persistRoomState`, server/socketServer.ts),
achada na rodada de portão (G1, par 5) e lida só no registro de voo e no código.

A hipótese a testar: se a gravação da jogada de um jogador ainda está em voo quando chega a jogada do outro, as duas gravações partem da
mesma versão; a segunda perde a versão, a sala troca o estado em memória pelo gravado (o de antes da segunda jogada) e o emite aos dois.
Para a gravação ficar em voo sem depender da lentidão do acaso, uma sessão MySQL SEGURA a linha da sala (`SELECT ... FOR UPDATE`) por
`--segurar` ms; as duas gravações esperam o travamento e saem na ordem em que entraram. Nada do servidor é alterado.

Para cada rodada, com sala nova em banco novo:
  controle:  as duas jogadas, com 150 ms entre elas, SEM segurar a linha;
  segurando: o mesmo, COM a linha segurada.
Resultado de cada rodada: a resposta (ack) de cada jogada, o estado que o servidor devolve a `sync_game_state` depois, e `version` e
`lastEventId` da linha gravada.

Uso: python3 repro_corrida_gravacao.py <pasta com dist/> <saida.json> [--rodadas 5] [--segurar 800] [--intervalo 150] [--porta 3411] [--modelo e2e_modelo_main]
Precisa do contêiner `truco-mysql` (root/root) e do banco modelo migrado (`--modelo`, padrão `e2e_modelo_main`). O caminho do `ca.pem` do contêiner vem da
variável `CA_PEM` (padrão `/tmp/claude-0/ca.pem`) e é passado ao servidor como `NODE_EXTRA_CA_CERTS`; o Chromium vem de `CHROMIUM_PATH`.
Limites: as jogadas são emitidas direto pelo socket (`window.sio.emit('play_card')`), não pela interface, e os `game_state` emitidos não são registrados
(o estado é lido só no fim, por `sync_game_state`)."""
import argparse, importlib.util, json, os, subprocess, sys, time, urllib.request, uuid

ap = argparse.ArgumentParser()
ap.add_argument("pasta")
ap.add_argument("saida")
ap.add_argument("--rodadas", type=int, default=5)
ap.add_argument("--segurar", type=int, default=800)
ap.add_argument("--intervalo", type=int, default=150, help="ms entre a 1ª e a 2ª jogada")
ap.add_argument("--porta", type=int, default=3411)
ap.add_argument("--modelo", default="e2e_modelo_main")
args = ap.parse_args()

CA = os.environ.get("CA_PEM", "/tmp/claude-0/ca.pem")
CHROMIUM = os.environ.get("CHROMIUM_PATH", "/opt/pw-browsers/chromium-1243/chrome-linux64/chrome")
BASE = f"http://localhost:{args.porta}"
os.environ["BASE_URL"] = BASE
HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.normpath(os.path.join(HERE, "..", "..", "..", "scripts", "e2e-acesso-1v1.py"))
spec = importlib.util.spec_from_file_location("e2e", SCRIPT)
e2e = importlib.util.module_from_spec(spec)
spec.loader.exec_module(e2e)  # só traz as funções; o bloco __main__ não roda
from playwright.sync_api import sync_playwright


def mysql(sql, db=""):
    return subprocess.run(["docker", "exec", "truco-mysql", "mysql", "-uroot", "-proot", "-N", db, "-e", sql], capture_output=True, text=True)


def novo_banco(db):
    mysql(f"DROP DATABASE IF EXISTS {db}; CREATE DATABASE {db} CHARACTER SET utf8mb4;")
    subprocess.run(["docker", "exec", "truco-mysql", "sh", "-c",
                    f"mysqldump -uroot -proot --no-data --skip-comments {args.modelo} 2>/dev/null | mysql -uroot -proot {db} 2>/dev/null"], capture_output=True, text=True)


def sobe_servidor(db):
    env = dict(os.environ, PORT=str(args.porta), NODE_ENV="production", JWT_SECRET="e2e-segredo-descartavel", VAPID_PUBLIC_KEY="A" * 60,
               DATABASE_URL=f"mysql://root:root@127.0.0.1:3306/{db}", NODE_EXTRA_CA_CERTS=CA)
    log = open(f"{args.saida}.servidor.log", "a")
    srv = subprocess.Popen(["node", "dist/index.js"], cwd=args.pasta, env=env, stdout=log, stderr=subprocess.STDOUT, preexec_fn=os.setsid)
    for _ in range(60):
        try:
            urllib.request.urlopen(BASE + "/", timeout=2)
            return srv
        except Exception:
            time.sleep(1)
    raise SystemExit("servidor não subiu")


def para_servidor(srv):
    import signal
    try:
        os.killpg(os.getpgid(srv.pid), signal.SIGTERM)
        srv.wait(timeout=10)
    except Exception:
        pass


EMIT = """(id) => { window.__ack = null; window.__t0 = performance.now();
  window.sio.emit('play_card', {cardId: id}, (r) => { window.__ack = {r, ms: Math.round(performance.now() - window.__t0)}; }); }"""
SYNC = """() => new Promise(res => {
  const s = window.sioGameState;
  const done = (d) => { window.sio.off('game_state', done);
    res({turn: d.turn, phase: d.phase, rw: d.roundWins || [], table: (d.table || []).map(t => t.card.id), mine: (d.myHand || []).length, score: d.score}); };
  window.sio.on('game_state', done);
  window.sio.emit('sync_game_state', s.roomCode);
  setTimeout(() => res({erro: 'sem resposta'}), 4000); })"""


def uma_rodada(browser, n, segurando, db):
    contexts, errors = [], set()
    try:
        pages = []
        for seat in (1, 2):
            page = e2e.new_page(browser, contexts, errors, f"r{n}-p{seat}")
            pages.append(page)
            e2e.register_ui(page, f"Repro {seat}", f"{uuid.uuid4().hex}@test.local", "senha-forte-123")
            page.evaluate("closeModal('m-auth')")
        host, guest = pages
        host.evaluate("openOnlineLobby()")
        host.wait_for_function("window.sioAuthenticated")
        host.evaluate("socketCreateRoom()")
        host.wait_for_function("/^[A-Z0-9]{4}$/.test(document.getElementById('sio-rcode').textContent.trim())")
        room = host.locator("#sio-rcode").inner_text().strip()
        guest.evaluate("openOnlineLobby()")
        guest.evaluate("code => { document.getElementById('sio-join-code').value = code; socketJoinRoom(); }", room)
        for page in pages:
            page.wait_for_function("window.sioGameState?.myHand?.length === 3")
        time.sleep(1.0)  # deixa a distribuição e as primeiras gravações assentarem
        views = {p.evaluate(e2e.VIEW)["role"]: p for p in pages}
        v = host.evaluate(e2e.VIEW)
        first = views[v["turn"]]
        second = views["p2" if v["turn"] == "p1" else "p1"]
        c1 = first.evaluate(e2e.VIEW)["hand"][0]
        c2 = second.evaluate(e2e.VIEW)["hand"][0]
        antes = mysql(f"SELECT version, lastEventId FROM activeOnlineGames WHERE roomCode='{room}'", db).stdout.strip()
        lock = None
        if segurando:
            sql = f"START TRANSACTION; SELECT roomCode FROM activeOnlineGames WHERE roomCode='{room}' FOR UPDATE; SELECT SLEEP({args.segurar / 1000}); COMMIT;"
            lock = subprocess.Popen(["docker", "exec", "truco-mysql", "mysql", "-uroot", "-proot", db, "-e", sql], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            time.sleep(0.5)  # a sessão já tem a linha
        t0 = time.time()
        first.evaluate(EMIT, c1)
        time.sleep(args.intervalo / 1000)
        second.evaluate(EMIT, c2)
        acks = {}
        for _ in range(100):
            a1 = first.evaluate("window.__ack"); a2 = second.evaluate("window.__ack")
            if a1 and a2:
                break
            time.sleep(0.1)
        acks = {"1ª jogada": first.evaluate("window.__ack"), "2ª jogada": second.evaluate("window.__ack")}
        if lock:
            lock.wait(timeout=20)
        time.sleep(1.0)
        sync1 = first.evaluate(SYNC)
        sync2 = second.evaluate(SYNC)
        depois = mysql(f"SELECT version, lastEventId FROM activeOnlineGames WHERE roomCode='{room}'", db).stdout.strip()
        return {"rodada": n, "segurando": segurando, "sala": room, "cartas": {"1ª": c1, "2ª": c2}, "linhaAntes": antes, "linhaDepois": depois,
                "acks": acks, "estadoQueOServidorDevolve": {"ao 1º jogador": sync1, "ao 2º jogador": sync2}, "segundos": round(time.time() - t0, 1)}
    finally:
        for c in contexts:
            c.close()


resultados = []
db = "repro_corrida"
with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=CHROMIUM)
    for n in range(1, args.rodadas + 1):
        for segurando in (False, True):
            novo_banco(db)
            srv = sobe_servidor(db)
            try:
                r = uma_rodada(browser, n, segurando, db)
            except Exception as exc:
                r = {"rodada": n, "segurando": segurando, "erro": str(exc)[:500]}
            finally:
                para_servidor(srv)
            resultados.append(r)
            print(json.dumps(r, ensure_ascii=False), flush=True)
    browser.close()
mysql(f"DROP DATABASE IF EXISTS {db}")
json.dump({"pasta": args.pasta, "segurar_ms": args.segurar, "intervalo_ms": args.intervalo, "resultados": resultados},
          open(args.saida, "w"), ensure_ascii=False, indent=1)
