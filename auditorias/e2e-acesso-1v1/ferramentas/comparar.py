"""Comparação pareada de duas versões da aplicação com o MESMO script de navegador.

Cada execução é independente: banco novo (só o esquema, copiado de um modelo já migrado),
servidor novo da versão do lado, o script inteiro, servidor parado, banco apagado.
Os pares alternam a ordem (nos pares ímpares o lado A roda primeiro; nos pares, o lado B).
Nada roda ao mesmo tempo que uma execução: uma por vez.

Uso:
  python3 comparar.py --saida PASTA --pares 30 --script scripts/e2e-acesso-1v1.py \
      --lado main=/caminho/da/main --lado integrado=/caminho/do/integrado [--modelo e2e_modelo_main] [--porta 3401]
Cada lado é uma pasta com `dist/` já construído (pnpm build). Um lado pode trazer o próprio script:
`--lado antigo=/caminho/da/main@/caminho/do/script-antigo.py` (sem o @, vale o --script).
`--carga N` deixa N processos ocupando CPU durante todo o lote (teste sob estresse).
Escreve PASTA/resultados.jsonl (uma linha por execução) e PASTA/registros/ (saída do script,
log do servidor, registros de voo)."""
import argparse, json, os, re, signal, subprocess, sys, time, urllib.request

ap = argparse.ArgumentParser()
ap.add_argument("--saida", required=True)
ap.add_argument("--pares", type=int, default=30)
ap.add_argument("--script", required=True, help="script padrão, usado pelos lados que não trazem o próprio")
ap.add_argument("--carga", type=int, default=0, help="processos que ocupam CPU durante o lote (0 = nenhum)")
ap.add_argument("--lado", action="append", required=True, help="nome=pasta (dois lados; o primeiro é o A)")
ap.add_argument("--modelo", default="e2e_modelo_main")
ap.add_argument("--porta", type=int, default=3401)
ap.add_argument("--inicio", type=int, default=1, help="número do primeiro par (para retomar)")
ap.add_argument("--limite-segundos", type=int, default=900)
args = ap.parse_args()

SIDES = []
for spec in args.lado:
    name, rest = spec.split("=", 1)
    folder, _, script = rest.partition("@")
    SIDES.append((name, folder, script or args.script))
assert len(SIDES) == 2, "dois lados"
CA = os.environ.get("CA_PEM", "/tmp/claude-0/ca.pem")
CHROMIUM = os.environ.get("CHROMIUM_PATH", "/opt/pw-browsers/chromium-1243/chrome-linux64/chrome")
os.makedirs(f"{args.saida}/registros", exist_ok=True)
STEP_NAMES = ("detector transitório", "acesso e Gauchão", "carta sem imagem", "online 1×1")
# Etiquetas que o script põe no começo de cada falha do "online 1×1" (rodada 4): de que família é a verificação.
TIPOS = (("[inconsistência transitória]", "transitoria"), ("[estado final]", "estado-final"),
         ("[funcional]", "funcional"), ("[instrumento]", "instrumento"))


def tipos(message):
    return [nome for tag, nome in TIPOS if tag in message]


def mysql(sql):
    return subprocess.run(["docker", "exec", "truco-mysql", "mysql", "-uroot", "-proot", "-N", "-e", sql], capture_output=True, text=True)


def clone_schema(db):
    mysql(f"DROP DATABASE IF EXISTS {db}; CREATE DATABASE {db} CHARACTER SET utf8mb4;")
    subprocess.run(["docker", "exec", "truco-mysql", "sh", "-c",
                    f"mysqldump -uroot -proot --no-data --skip-comments {args.modelo} 2>/dev/null | mysql -uroot -proot {db} 2>/dev/null"], capture_output=True, text=True)
    tables = mysql(f"SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='{db}'").stdout.strip()
    rows = mysql(f"SELECT COALESCE(SUM(table_rows),0) FROM information_schema.tables WHERE table_schema='{db}'").stdout.strip()
    return int(tables or 0), rows


def categorize(step, message):
    m = message
    if step == "detector transitório":
        return "detector-instrumento"
    if step == "carta sem imagem":
        return "carta-sem-imagem"
    if step == "online 1×1":
        if "não chegou ao estado do anfitrião" in m: return "1v1-pagina-nao-alcancou-o-host"
        if "antes da queda" in m: return "1v1-historico-antes-da-queda"
        if "faltam vazas" in m or "sem a etiqueta certa" in m or "fora de ordem" in m: return "1v1-historico-vazas"
        if "depois da reconexão" in m: return "1v1-historico-depois-da-reconexao"
        if "aparecer sozinha" in m: return "1v1-numeracao-depois-de-recarregar"
        if "tempo esgotado" in m: return "1v1-tempo-esgotado"
        if "resultado final" in m or "placar" in m: return "1v1-resultado-final"
        if "Timeout" in m: return "1v1-espera-esgotada"
        if "[inconsistência transitória]" in m: return "1v1-transitoria-monitor"
        if "[instrumento]" in m: return "1v1-instrumento"
        return "1v1-outro"
    return "acesso-outro"


def burn():
    while True:
        pass


def run_once(side, folder, script, pair, position):
    tag = f"{pair:02d}-{side}"
    db = f"e2e_cmp_{side[:4]}_{pair}"
    tables, rows = clone_schema(db)
    port = args.porta
    env = dict(os.environ, PORT=str(port), NODE_ENV="production", JWT_SECRET="e2e-segredo-descartavel", VAPID_PUBLIC_KEY="A" * 60,
               DATABASE_URL=f"mysql://root:root@127.0.0.1:3306/{db}", NODE_EXTRA_CA_CERTS=CA)
    srv_log = open(f"{args.saida}/registros/servidor-{tag}.log", "w")
    srv = subprocess.Popen(["node", "dist/index.js"], cwd=folder, env=env, stdout=srv_log, stderr=subprocess.STDOUT, preexec_fn=os.setsid)
    up = False
    for _ in range(60):
        try:
            urllib.request.urlopen(f"http://localhost:{port}/", timeout=2); up = True; break
        except Exception:
            time.sleep(1)
    r = {"par": pair, "lado": side, "script": script, "posicao": position, "banco": db, "tabelas": tables, "linhasAntes": rows, "servidorSubiu": up,
         "carga1min": round(os.getloadavg()[0], 2), "inicio": time.strftime("%Y-%m-%dT%H:%M:%S%z")}
    out_path = f"{args.saida}/registros/saida-{tag}.log"
    t0 = time.time()
    code = "servidor-nao-subiu"
    if up:
        e = dict(os.environ, BASE_URL=f"http://localhost:{port}", CHROMIUM_PATH=CHROMIUM, NODE_EXTRA_CA_CERTS=CA, DIAG_DIR=f"{args.saida}/registros/voo-{tag}")
        with open(out_path, "w") as lf:
            try:
                code = subprocess.run([sys.executable, script], env=e, stdout=lf, stderr=subprocess.STDOUT, timeout=args.limite_segundos).returncode
            except subprocess.TimeoutExpired:
                code = "tempo-esgotado"
    else:
        open(out_path, "w").write("servidor não subiu\n")
    r["segundos"] = round(time.time() - t0, 1)
    r["saida"] = code
    text = open(out_path, errors="replace").read()
    failed = {}
    for line in text.splitlines():
        m = re.match(r"^(detector transitório|acesso e Gauchão|carta sem imagem|online 1×1) — FALHOU: (.*)$", line)
        if m:
            failed[m.group(1)] = m.group(2)
    r["passos"] = {name: (name not in failed) for name in STEP_NAMES}
    r["passou"] = code == 0 and not failed
    r["falhas"] = [{"passo": k, "categoria": categorize(k, v), "tipos": tipos(v), "mensagem": v[:1200]} for k, v in failed.items()]
    r["tiposDisponiveis"] = True  # a partir da rodada 4 cada falha carrega os tipos; os resumos de antes não os têm
    r["avisosTransitorios"] = sum(1 for l in text.splitlines() if "AVISO transitório" in l)
    if not r["passou"] and not failed:
        r["falhas"] = [{"passo": "(execução)", "categoria": str(code), "mensagem": " | ".join(l.strip()[:160] for l in text.splitlines()[-4:])}]
    os.killpg(os.getpgid(srv.pid), signal.SIGTERM)
    try:
        srv.wait(timeout=10)
    except Exception:
        os.killpg(os.getpgid(srv.pid), signal.SIGKILL)
    srv_log.close()
    mysql(f"DROP DATABASE IF EXISTS {db}")
    return r


import multiprocessing
burners = [multiprocessing.Process(target=burn, daemon=True) for _ in range(args.carga)]
for b in burners:
    b.start()
A, B = SIDES
try:
    for pair in range(args.inicio, args.pares + 1):
        order = [A, B] if pair % 2 == 1 else [B, A]
        for position, (name, folder, script) in enumerate(order, 1):
            # Execução inválida (PROTOCOLO, item 6): só se o servidor não subiu ou o banco não ficou com as tabelas, antes do script.
            # Repete uma única vez; as duas tentativas ficam no arquivo (a inválida marcada), e a repetição aparece no relatório.
            for attempt in (1, 2):
                r = run_once(name, folder, script, pair, position)
                r["cargaForcada"] = args.carga
                r["tentativa"] = attempt
                r["invalida"] = (not r["servidorSubiu"]) or r["tabelas"] == 0
                with open(f"{args.saida}/resultados.jsonl", "a") as fh:
                    fh.write(json.dumps(r, ensure_ascii=False) + "\n")
                print(json.dumps({k: r[k] for k in ("par", "lado", "posicao", "tentativa", "invalida", "passou", "segundos", "carga1min")}, ensure_ascii=False)
                      + (" " + ",".join(f["categoria"] for f in r["falhas"]) if r["falhas"] else ""), flush=True)
                if not r["invalida"]:
                    break
finally:
    for b in burners:
        b.terminate()
print("FIM", flush=True)
