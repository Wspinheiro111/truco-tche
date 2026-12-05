"""Estabilidade de scripts/e2e-acesso-1v1.py: N execuções completas na main e N no ramo, alternando (main, ramo, main, ramo...).
Cada execução: banco novo só com o esquema (copiado de um modelo migrado), servidor novo (build de produção do lado), script inteiro, servidor parado, banco apagado.
Uso: python3 estab.py <pasta-main> <pasta-ramo> <script.py> <saida-dir> [N=10]"""
import json, os, re, signal, subprocess, sys, time, urllib.request

main_dir, head_dir, script, out_dir = sys.argv[1:5]
N = int(sys.argv[5]) if len(sys.argv) > 5 else 10
SP = os.environ.get('SCRATCH', '.')  # pasta que tem o ca.pem do proxy da nuvem
CA = f'{SP}/ca.pem'
TEMPLATE = 'e2e_modelo'
PORTS = {'main': 3201, 'ramo': 3202}
DIRS = {'main': main_dir, 'ramo': head_dir}
os.makedirs(out_dir, exist_ok=True)

def mysql(sql):
    return subprocess.run(['docker', 'exec', 'truco-mysql', 'mysql', '-uroot', '-proot', '-N', '-e', sql], capture_output=True, text=True)

def clone_schema(db):
    mysql(f'DROP DATABASE IF EXISTS {db}; CREATE DATABASE {db} CHARACTER SET utf8mb4;')
    dump = subprocess.run(['docker', 'exec', 'truco-mysql', 'sh', '-c', f'mysqldump -uroot -proot --no-data --skip-comments {TEMPLATE} | mysql -uroot -proot {db}'], capture_output=True, text=True)
    n = mysql(f"SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='{db}'").stdout.strip()
    rows = mysql(f"SELECT COALESCE(SUM(table_rows),0) FROM information_schema.tables WHERE table_schema='{db}'").stdout.strip()
    return int(n or 0), rows

def run_once(side, i):
    db = f'e2e_{"m" if side == "main" else "r"}_{i}'
    tables, rows = clone_schema(db)
    port = PORTS[side]
    env = dict(os.environ, PORT=str(port), NODE_ENV='production', JWT_SECRET='e2e-segredo-descartavel', VAPID_PUBLIC_KEY='A' * 60,
               DATABASE_URL=f'mysql://root:root@127.0.0.1:3306/{db}', NODE_EXTRA_CA_CERTS=CA)
    srv_log = open(f'{out_dir}/servidor-{side}-{i:02d}.log', 'w')
    srv = subprocess.Popen(['node', 'dist/index.js'], cwd=DIRS[side], env=env, stdout=srv_log, stderr=subprocess.STDOUT, preexec_fn=os.setsid)
    up = False
    for _ in range(60):
        try:
            urllib.request.urlopen(f'http://localhost:{port}/', timeout=2); up = True; break
        except Exception:
            time.sleep(1)
    result = {'lado': side, 'execucao': i, 'banco': db, 'tabelasNoBanco': tables, 'linhasNoBancoAntes': rows, 'servidorSubiu': up}
    log_path = f'{out_dir}/e2e-{side}-{i:02d}.log'
    t0 = time.time()
    if up:
        e = dict(os.environ, BASE_URL=f'http://localhost:{port}', CHROMIUM_PATH='/opt/pw-browsers/chromium-1243/chrome-linux64/chrome', NODE_EXTRA_CA_CERTS=CA)
        with open(log_path, 'w') as lf:
            try:
                p = subprocess.run(['python3', script], env=e, stdout=lf, stderr=subprocess.STDOUT, timeout=900)
                code = p.returncode
            except subprocess.TimeoutExpired:
                code = 'tempo-esgotado'
    else:
        code = 'servidor-nao-subiu'
        open(log_path, 'w').write('servidor não subiu\n')
    result['duracaoSegundos'] = round(time.time() - t0, 1)
    result['saida'] = code
    result['passou'] = code == 0
    text = open(log_path, errors='replace').read()
    steps = [l.strip() for l in text.splitlines() if ' — ' in l and not l.startswith(' ') and not l.startswith('Traceback')]
    result['passosConcluidos'] = len(steps)
    result['ultimoPassoConcluido'] = steps[-1][:120] if steps else None
    falhos = [l.strip()[:260] for l in text.splitlines() if 'FALHOU' in l]
    result['passosQueFalharam'] = [f.split(' — FALHOU')[0] for f in falhos]
    result['motivoDaFalha'] = falhos
    if not result['passou'] and not falhos:
        tail = [l for l in text.splitlines() if l.strip()][-8:]
        result['falha'] = ' | '.join(t.strip()[:160] for t in tail[-4:])
    os.killpg(os.getpgid(srv.pid), signal.SIGTERM)
    try: srv.wait(timeout=10)
    except Exception: os.killpg(os.getpgid(srv.pid), signal.SIGKILL)
    srv_log.close()
    mysql(f'DROP DATABASE IF EXISTS {db}')
    return result

ORDEM = os.environ.get('ORDEM', 'main,ramo').split(',')
results = []
for i in range(1, N + 1):
    for side in (('main','ramo') if i % 2 else ('ramo','main')) if ORDEM == ['alt'] else ORDEM:
        r = run_once(side, i)
        results.append(r)
        print(json.dumps(r, ensure_ascii=False), flush=True)
        json.dump(results, open(f'{out_dir}/resultados.json', 'w'), ensure_ascii=False, indent=1)
print('FIM', flush=True)
