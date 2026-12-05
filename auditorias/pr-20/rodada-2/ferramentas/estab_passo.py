"""Diagnóstico: roda UM passo de scripts/e2e-acesso-1v1.py (sem editar o script) N vezes na main e N no ramo, alternando e trocando a ordem a cada par.
Dois servidores de produção (um de cada lado) ficam de pé o tempo todo, cada um com um banco novo só com o esquema. Cada execução abre um Chromium novo.
Uso: python3 estab_passo.py <pasta-main> <pasta-ramo> <script.py> <saida.json> <passo: imagem|1v1|acesso> [N=20] [stress=0]
stress = quantos processos de CPU ocupados deixar rodando durante a medição (0 = nenhum)."""
import importlib.util, json, os, signal, subprocess, sys, time, urllib.request, multiprocessing

main_dir, head_dir, script, out_json, passo = sys.argv[1:6]
N = int(sys.argv[6]) if len(sys.argv) > 6 else 20
STRESS = int(sys.argv[7]) if len(sys.argv) > 7 else 0
SP = os.environ.get('SCRATCH', '.')  # pasta que tem o ca.pem do proxy da nuvem
CA = f'{SP}/ca.pem'
TEMPLATE = 'e2e_modelo'
PORTS = {'main': 3211, 'ramo': 3212}
DIRS = {'main': main_dir, 'ramo': head_dir}
os.environ['NODE_EXTRA_CA_CERTS'] = CA


def mysql(sql):
    return subprocess.run(['docker', 'exec', 'truco-mysql', 'mysql', '-uroot', '-proot', '-N', '-e', sql], capture_output=True, text=True)


def clone_schema(db):
    mysql(f'DROP DATABASE IF EXISTS {db}; CREATE DATABASE {db} CHARACTER SET utf8mb4;')
    subprocess.run(['docker', 'exec', 'truco-mysql', 'sh', '-c', f'mysqldump -uroot -proot --no-data --skip-comments {TEMPLATE} | mysql -uroot -proot {db}'], capture_output=True, text=True)


def burn():
    while True:
        pass


servers, dbs = {}, {}
for side in ('main', 'ramo'):
    db = f'e2e_passo_{side}'
    clone_schema(db)
    dbs[side] = db
    env = dict(os.environ, PORT=str(PORTS[side]), NODE_ENV='production', JWT_SECRET='e2e-segredo-descartavel', VAPID_PUBLIC_KEY='A' * 60,
               DATABASE_URL=f'mysql://root:root@127.0.0.1:3306/{db}')
    log = open(f'{out_json}.servidor-{side}.log', 'w')
    servers[side] = subprocess.Popen(['node', 'dist/index.js'], cwd=DIRS[side], env=env, stdout=log, stderr=subprocess.STDOUT, preexec_fn=os.setsid)
for side in servers:
    for _ in range(60):
        try:
            urllib.request.urlopen(f'http://localhost:{PORTS[side]}/', timeout=2)
            break
        except Exception:
            time.sleep(1)

os.environ['BASE_URL'] = f'http://localhost:{PORTS["main"]}'
spec = importlib.util.spec_from_file_location('e2e', script)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
from playwright.sync_api import sync_playwright


def imagem_diag(browser, contexts, errors):
    """Cópia instrumentada de check_card_image_fallback (só para diagnóstico): anota cada renderAll e cada evento de erro de imagem."""
    import uuid
    page = mod.new_page(browser, contexts, errors, "imagem")
    mod.register_ui(page, "Teste Imagem", f"{uuid.uuid4().hex}@test.local", "senha-forte-123")
    page.evaluate("closeModal('m-auth'); localStorage.setItem('truco_ob_done', '1'); show('home')")
    page.route("**/cartas/espadas-7.jpg", lambda route: route.abort())
    page.evaluate("""() => {
        window.__t0 = performance.now(); window.__ra = []; window.__err = [];
        const orig = window.renderAll;
        window.renderAll = function () { window.__ra.push([Math.round(performance.now() - window.__t0), (new Error().stack || '').split('\\n').slice(2, 5).map(l => l.trim().slice(0, 90)).join(' < ')]); return orig.apply(this, arguments); };
        document.addEventListener('error', e => { const el = e.target; window.__err.push({t: Math.round(performance.now() - window.__t0), tag: el.tagName, connected: el.isConnected,
            src: (el.getAttribute('src') || '').slice(-20)}); }, true);
        const C = (r, s) => ({id: s + r, rank: r, suit: s, tv: window.__TRUCO_OFFLINE_GAME.tv(r, s), ev: window.__TRUCO_OFFLINE_GAME.ev(r)});
        startGame(CHARS[0]); stopTimer(); window.aiTurn = function () {};
        Object.assign(TT_G, {phase: 'playing', turn: 'hu', pHand: [C(7, 'Espadas'), C(4, 'Copas'), C(1, 'Bastos')], table: [{card: C(7, 'Espadas'), player: 'ai'}]});
        renderAll();
    }""")
    try:
        page.wait_for_function("document.querySelectorAll('#game .card-img-failed').length >= 2", timeout=4000)
    except Exception:
        dump = page.evaluate("""() => ({ra: window.__ra, err: window.__err, now: Math.round(performance.now() - window.__t0),
            cards: [...document.querySelectorAll('#p-hand .hc, #ai-tbl .tc')].map(c => ({l: (c.getAttribute('aria-label') || '').slice(0, 12), failed: c.classList.contains('card-img-failed'),
                img: !!c.querySelector('img'), complete: c.querySelector('img') && c.querySelector('img').complete, natural: c.querySelector('img') && c.querySelector('img').naturalWidth}))})""")
        raise AssertionError("SEM-FALHA-DE-IMAGEM " + json.dumps(dump, ensure_ascii=False))
    shown = page.evaluate("""() => ({ra: window.__ra, err: window.__err})""")
    return shown


def medir(browser, contexts, errors):
    """Diagnóstico de desempenho: abre uma sala 1x1 como o script, espera as cartas e mede, em cada página, o trabalho que sobra parada (3 s) e o estado da Home."""
    import uuid
    pages = []
    for seat in (1, 2):
        page = mod.new_page(browser, contexts, errors, f"1v1-p{seat}")
        mod.register_ui(page, f"Online {seat}", f"{uuid.uuid4().hex}@test.local", "senha-forte-123")
        page.evaluate("closeModal('m-auth')")
        pages.append(page)
    host, guest = pages
    host.evaluate("openOnlineLobby()")
    host.wait_for_function("window.sioAuthenticated")
    host.evaluate("socketCreateRoom()")
    host.wait_for_function("/^[A-Z0-9]{4}$/.test(document.getElementById('sio-rcode').textContent.trim())")
    room = host.locator("#sio-rcode").inner_text().strip()
    guest.evaluate("openOnlineLobby()")
    guest.evaluate("code => { document.getElementById('sio-join-code').value = code; socketJoinRoom(); }", room)
    for page in pages:
        mod.expect(page.locator("#online-game")).to_be_visible(timeout=mod.TIMEOUT)
        page.wait_for_function("window.sioGameState?.myHand?.length === 3")
    out = []
    for page in pages:
        cdp = page.context.new_cdp_session(page)
        cdp.send("Performance.enable")
        def snap():
            return {m["name"]: m["value"] for m in cdp.send("Performance.getMetrics")["metrics"]}
        a = snap()
        page.wait_for_timeout(3000)
        b = snap()
        info = page.evaluate("""() => { const h = document.getElementById('home'); const cs = h ? getComputedStyle(h) : null;
            const an = document.getAnimations();
            return {homeDisplay: cs && cs.display, homeOn: h && h.classList.contains('on'), homeVisibility: cs && cs.visibility,
                animacoes: an.length, alvos: [...new Set(an.map(x => { const t = x.effect && x.effect.target; return t ? (t.id ? '#' + t.id : t.tagName + '.' + String(t.className).slice(0, 30)) : '?'; }))].slice(0, 8),
                nos: document.getElementsByTagName('*').length, imgsHome: h ? h.querySelectorAll('img').length : 0}; }""")
        d = {k: round(b[k] - a[k], 4) for k in ("TaskDuration", "ScriptDuration", "LayoutDuration", "RecalcStyleDuration", "LayoutCount", "RecalcStyleCount") if k in a}
        out.append({"parado3s": d, "pagina": info, "JSHeap": int(b.get("JSHeapUsedSize", 0)), "Nodes": int(b.get("Nodes", 0))})
    return out

STEPS = {
    'medir': medir,
    'imagem_diag': imagem_diag,
    'acesso': lambda b, c, e: mod.check_gauchao(mod.check_access(b, c, e)),
    'imagem': lambda b, c, e: mod.check_card_image_fallback(b, c, e),
    '1v1': lambda b, c, e: mod.check_online_1v1(b, c, e),
}

burners = [multiprocessing.Process(target=burn, daemon=True) for _ in range(STRESS)]
for p in burners:
    p.start()

results = []
try:
    with sync_playwright() as pw:
        for i in range(1, N + 1):
            order = ('main', 'ramo') if i % 2 == 1 else ('ramo', 'main')
            for side in order:
                mod.BASE = f'http://localhost:{PORTS[side]}'
                browser = pw.chromium.launch(executable_path=os.getenv('CHROMIUM_PATH', '/opt/pw-browsers/chromium-1243/chrome-linux64/chrome'))
                contexts, errors = [], set()
                t0 = time.time()
                ok, msg = True, ''
                try:
                    ret = STEPS[passo](browser, contexts, errors)
                    msg = json.dumps(ret, ensure_ascii=False) if ret is not None else ''
                    assert not errors, 'Exceções JavaScript: ' + '; '.join(sorted(errors))
                except Exception as exc:
                    ok, msg = False, str(exc)[:600]
                finally:
                    for c in contexts:
                        c.close()
                    browser.close()
                r = {'lado': side, 'n': i, 'ordem': order.index(side) + 1, 'passou': ok, 'segundos': round(time.time() - t0, 1), 'motivo': msg}
                results.append(r)
                print(json.dumps(r, ensure_ascii=False), flush=True)
                json.dump(results, open(out_json, 'w'), ensure_ascii=False, indent=1)
finally:
    for p in burners:
        p.terminate()
    for s in servers.values():
        try:
            os.killpg(os.getpgid(s.pid), signal.SIGTERM)
        except Exception:
            pass
    for db in dbs.values():
        mysql(f'DROP DATABASE IF EXISTS {db}')
print('FIM', flush=True)
