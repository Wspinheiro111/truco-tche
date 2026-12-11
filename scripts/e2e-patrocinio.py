"""Patrocínio no navegador (Chromium): contagem, torneio, carrossel, online, vídeo, celular e painel.

Só roda num ambiente DESCARTÁVEL, com a mesma trava do smoke (scripts/lib/banco-descartavel.mjs):
    TT_E2E_AUTORIZO=apagar-dados-de-teste BASE_URL=http://127.0.0.1:3130 \\
    MARIADB_SOCKET=/caminho/mysqld.sock MARIADB_DB=truco_teste CHROMIUM_PATH=... \\
    python scripts/e2e-patrocinio.py
- BASE_URL só em 127.0.0.1/localhost; o banco precisa ter nome de teste e a tabela-marca
  tt_banco_descartavel (scripts/e2e-banco-descartavel.sql); o servidor tem que usar
  esse mesmo banco (a sonda é gravada aqui e o servidor só faz login dela).
- O banco precisa estar sem patrocinador ativo: o teste cria os dele (nome com o número
  da execução), torna admin só o usuário que ele mesmo cadastrou, e no fim apaga só o
  que criou.
Cada etapa é conferida à parte: uma falha não esconde as outras (para comparar o código
antigo com o novo). Sai com 1 se alguma etapa falhar e com 2 se o ambiente for recusado.
"""
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import uuid
from datetime import datetime, timedelta, timezone

from playwright.sync_api import sync_playwright

# ── Trava do ambiente descartável ────────────────────────────────────────────
AUTH_VALUE = "apagar-dados-de-teste"
MARKER_TEXT = "banco descartável de teste do Truco Meu Galo: pode apagar"
LOCAL_HOSTS = {"127.0.0.1", "localhost", "::1", "[::1]"}
TEST_DB_NAME = re.compile(r"(^|_)(teste|test|e2e|descartavel)(_|$)", re.I)

BASE = os.environ.get("BASE_URL", "").rstrip("/")
SOCK = os.environ.get("MARIADB_SOCKET", "")
DBNAME = os.environ.get("MARIADB_DB", "truco_teste")
EXE = os.environ.get("CHROMIUM_PATH") or None
OUT = os.environ.get("SHOTS_DIR")
RUN = int(time.time() * 1000)
DOMAIN = f"e2e-{RUN}.test"
results = []
created_users = set()
created_rooms = set()


def refuse(problems):
    print("Teste recusado: o ambiente não está marcado como descartável.", file=sys.stderr)
    for p in problems:
        print(" -", p, file=sys.stderr)
    sys.exit(2)


def check_targets():
    problems = []
    if os.environ.get("TT_E2E_AUTORIZO") != AUTH_VALUE:
        problems.append(f"falta autorização explícita: TT_E2E_AUTORIZO={AUTH_VALUE}")
    m = re.match(r"^http://([^/:]+|\[::1\])(:\d+)?$", BASE)
    if not m or m.group(1) not in LOCAL_HOSTS:
        problems.append(f"BASE_URL precisa ser http://127.0.0.1:PORTA (veio {BASE or 'vazio'})")
    if not SOCK or not os.path.exists(SOCK):
        problems.append("MARIADB_SOCKET precisa apontar para o socket do banco local de teste")
    if not TEST_DB_NAME.search(DBNAME):
        problems.append(f"o nome do banco precisa dizer que é de teste (teste/test/e2e/descartavel); veio {DBNAME!r}")
    return problems


def sql(query, *params):
    """Consulta no banco de teste pelo socket local (só depois da trava)."""
    for p in params:
        query = query.replace("?", "'" + str(p).replace("\\", "\\\\").replace("'", "''") + "'", 1)
    out = subprocess.run(["mariadb", "--default-character-set=utf8mb4", "-N", "-B", "-uroot", "-S", SOCK, DBNAME, "-e", query],
                         check=True, capture_output=True, text=True)
    return [line.split("\t") for line in out.stdout.splitlines() if line]


def check_marker():
    try:
        rows = sql("SELECT texto FROM tt_banco_descartavel")
    except subprocess.CalledProcessError:
        return ["o banco não tem a tabela-marca tt_banco_descartavel (crie com scripts/e2e-banco-descartavel.sql, só em banco de teste)"]
    return [] if rows == [[MARKER_TEXT]] else ["a tabela tt_banco_descartavel não tem exatamente o texto de confirmação"]


def N(name):
    return f"[e2e {RUN}] {name}"


NOT_SAME_DATABASE = "o servidor em BASE_URL não usa este banco (não achou o usuário-sonda gravado aqui)"


def probe_same_database():
    """Confere que o servidor usa ESTE banco sem fazer o servidor gravar nada antes.

    A sonda é gravada aqui (banco já conferido pela marca) e o servidor só faz login
    dela. Num banco diferente o login não acha ninguém e nada é gravado lá.
    """
    import urllib.request
    email = f"sonda-banco@{DOMAIN}"
    # Senha de verdade (8 ou mais caracteres, com letras): um número de 6 dígitos seria tratado
    # como o PIN antigo (PR #17). A coluna segue com o nome antigo (pinHash), mas guarda a senha.
    password = f"Sonda-{100000 + int(uuid.uuid4().int % 900000)}-x"
    repo = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    password_hash = subprocess.run(["node", "-e", "process.stdout.write(require('bcryptjs').hashSync(process.argv[1], 4))", password],
                              cwd=repo, check=True, capture_output=True, text=True).stdout
    sql("INSERT INTO users (openId, name, email, pinHash, loginMethod) VALUES (?, ?, ?, ?, 'local')",
        f"local:{email}", f"Sonda Banco {RUN}", email, password_hash)
    user_id = int(sql("SELECT id FROM users WHERE email = ?", email)[0][0])
    created_users.add(user_id)
    req = urllib.request.Request(f"{BASE}/api/trpc/localAuth.login", data=json.dumps({"json": {"email": email, "password": password}}).encode(),
                                 headers={"content-type": "application/json"}, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            got = json.loads(r.read()).get("result", {}).get("data", {}).get("json", {}).get("user", {}).get("id")
    except Exception:  # noqa: BLE001
        got = None
    if got != user_id:
        sql("DELETE FROM users WHERE id = ? AND email LIKE ?", user_id, f"%@{DOMAIN}")
        return [NOT_SAME_DATABASE]
    return []


# ── Ajudantes ────────────────────────────────────────────────────────────────
SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><rect width="200" height="200" fill="#f0b93a"/><text x="100" y="110" font-size="26" text-anchor="middle">Patrocinador</text></svg>'
VIDEO = b""

# Antes de qualquer script da página: permite atrasar, falhar, esvaziar ou filtrar a lista
# pública de patrocinadores (sessionStorage sobrevive à recarga), e conta as inicializações.
INIT = """(() => {
  const of = window.fetch;
  const cfg = () => { try { return JSON.parse(sessionStorage.getItem('__sp') || '{}'); } catch (e) { return {}; } };
  window.__spSet = v => sessionStorage.setItem('__sp', JSON.stringify(v));
  window.fetch = function (input, init) {
    const url = String((input && input.url) || input);
    if (!url.includes('sponsor.listActive')) return of.call(this, input, init);
    const c = cfg();
    const wait = ms => new Promise(r => setTimeout(r, ms || 0));
    const json = body => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    if (c.hang) return new Promise(() => {});
    if (c.fail) return wait(c.delay).then(() => new Response('{"error":{"json":{"message":"fora do ar"}}}', { status: 500, headers: { 'content-type': 'application/json' } }));
    if (c.empty) return wait(c.delay).then(() => json({ result: { data: { json: [] } } }));
    return wait(c.delay).then(() => of.call(this, input, init)).then(r => {
      if (r.ok) window.__spOkAt = Date.now();
      if (!c.only) return r;
      return r.json().then(j => { j.result.data.json = j.result.data.json.filter(s => s.id === c.only); return json(j); });
    });
  };
})();"""


def step(name, fn):
    try:
        detail = fn()
        results.append({"etapa": name, "ok": True, **({"detalhe": detail} if detail else {})})
        print("✓", name, "—", detail or "", flush=True)
    except Exception as e:  # noqa: BLE001
        msg = str(e).splitlines()[0][:300]
        results.append({"etapa": name, "ok": False, "erro": msg})
        print("✗", name, "→", msg, flush=True)


def check(cond, msg):
    if not cond:
        raise AssertionError(msg)


def new_context(browser, viewport, mobile=False):
    opts = {"viewport": viewport, "extra_http_headers": {"X-Forwarded-Proto": "https"}}
    if mobile:
        opts.update(is_mobile=True, has_touch=True, device_scale_factor=2)
    ctx = browser.new_context(**opts)
    ctx.add_init_script(INIT)
    ctx.route("https://fonts.**", lambda r: r.abort())
    # Mídia dos patrocinadores de teste (domínio fictício).
    ctx.route("https://cdn.example/**", lambda r: r.fulfill(status=200, content_type="video/mp4", body=VIDEO)
              if r.request.url.endswith(".mp4") else r.fulfill(status=200, content_type="image/svg+xml", body=SVG))
    ctx.route("https://*.example/**", lambda r: r.fulfill(status=200, body="ok"))
    return ctx


def open_page(ctx, label, errors, sp=None):
    page = ctx.new_page()
    page.set_default_timeout(20_000)
    page.on("pageerror", lambda e: errors.append(f"{label}: {e}"))
    events = []
    page.on("request", lambda req: events.append({**json.loads(req.post_data or "{}").get("json", {}), "_t": time.monotonic()})
            if "sponsor.trackEvent" in req.url else None)
    if sp is not None:
        # Configura a lista antes do primeiro script, na própria origem.
        page.goto(BASE + "/__nada__", wait_until="commit")
        page.evaluate("v => sessionStorage.setItem('__sp', JSON.stringify(v))", sp)
    page.goto(BASE, wait_until="domcontentloaded")
    page.wait_for_function("typeof closeModal === 'function' && typeof localRegister === 'function' && window.startGame && window.startGame.__ttSponsor")
    return page, events


def register(page, name):
    page.evaluate("closeModal('m-auth')")
    page.locator("#home").get_by_role("button", name="Criar conta", exact=True).click()
    form = page.locator("#la-register")
    email = f"{uuid.uuid4().hex[:12]}@{DOMAIN}"
    form.locator("#rg-name").fill(name)
    form.locator("#rg-email").fill(email)
    form.locator("#rg-password").fill("senha-forte-123")
    form.locator("#rg-password-confirm").fill("senha-forte-123")
    form.locator("#rg-submit").click()
    page.wait_for_function("window.localUser?.id && window.sioAuthenticated")
    created_users.add(int(page.evaluate("window.localUser.id")))
    page.evaluate("closeModal('m-auth'); localStorage.setItem('truco_ob_done','1'); localStorage.setItem('truco_tips_done','1')")
    page.wait_for_timeout(800)
    return email


def impressions(events, since=None, until=None):
    return [e for e in events if e.get("eventType") == "impression"
            and (since is None or e["_t"] >= since) and (until is None or e["_t"] <= until)]


# A exibição da contagem sai na abertura; a do carrossel só depois que a contagem fecha.
COUNTDOWN_IMPRESSION_WINDOW_S = 1.5


def shot(page, name):
    if OUT:
        page.screenshot(path=os.path.join(OUT, name))


def br_today(days=0):
    return (datetime.now(timezone(timedelta(hours=-3))) + timedelta(days=days)).strftime("%Y-%m-%d")


GAME = "() => ({hand: TT_G && TT_G.pHand ? TT_G.pHand.length : -1, phase: TT_G && TT_G.phase, overlay: document.querySelectorAll('#tt-sponsor-countdown').length, title: document.querySelector('.tt-sp-count-ttl')?.textContent || null, num: document.querySelector('.tt-sp-count-num')?.textContent || null, on: document.getElementById('game')?.classList.contains('on')})"
SIDE = "(() => { const el = document.getElementById('tt-sponsor-side'); return el ? {on: el.classList.contains('on'), blocked: el.classList.contains('blocked'), href: el.querySelector('a.tt-sp-side-card')?.href || null, video: !!el.querySelector('video')} : null; })()"
CHAR = "window.__TRUCO_OFFLINE_GAME.CHARS[0]"


def main():
    global VIDEO
    problems = check_targets()
    if problems:
        refuse(problems)
    problems = check_marker() or probe_same_database()
    if problems:
        refuse(problems)
    if shutil.which("ffmpeg"):
        tmp = os.path.join(tempfile.mkdtemp(), "clip.mp4")
        subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=orange:s=320x200:d=2",
                        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", tmp], check=True)
        VIDEO = open(tmp, "rb").read()
    errors = []
    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path=EXE, args=["--no-sandbox", "--autoplay-policy=no-user-gesture-required"])

        # ── Admin do teste, conferência do banco e patrocinadores desta execução ──
        actx = new_context(browser, {"width": 1440, "height": 1000})
        admin, _ = open_page(actx, "admin", errors)
        register(admin, "Admin Navegador")
        if admin.evaluate("window.trpcQuery('sponsor.listActive')"):
            refuse(["o banco tem patrocinador ativo que não é desta execução; este teste não apaga nada que não criou"])
        uid = admin.evaluate("window.localUser.id")
        sql(f"UPDATE users SET role='admin' WHERE id={int(uid)} AND email LIKE ?", f"%@{DOMAIN}")
        admin.reload(wait_until="domcontentloaded")
        admin.wait_for_function("window.localUser?.id && window.trpcMutation && window.loadAdminSponsors && window.loadAdminSponsors.__ttSponsor")
        mut = lambda path, data: admin.evaluate("([p, d]) => window.trpcMutation(p, d)", [path, data])  # noqa: E731
        mut("sponsor.create", {"name": N("Erva-Mate Pampa"), "mediaUrl": "https://cdn.example/pampa.png", "linkUrl": "https://pampa.example/",
                               "plan": "ouro", "endDate": br_today(3), "sponsorshipValueCents": 150000})
        mut("sponsor.create", {"name": N("Selaria Bronze"), "mediaUrl": "https://cdn.example/selaria.png", "linkUrl": "https://selaria.example/", "plan": "bronze"})
        mut("sponsor.create", {"name": N("Cuia em Vídeo"), "mediaUrl": "https://cdn.example/cuia.mp4", "mediaType": "video", "linkUrl": "https://cuia.example/", "plan": "prata"})
        mine = {s["name"]: s for s in admin.evaluate("window.trpcQuery('sponsor.listAll')") if s["name"].startswith(f"[e2e {RUN}]")}
        check(len(mine) == 3, f"patrocinadores do teste: {list(mine)}")

        # ── Contra a máquina ──
        ctx = new_context(browser, {"width": 1440, "height": 900})
        page, events = open_page(ctx, "maquina", errors)
        register(page, "Peão Patrocínio")

        def torneio():
            r = page.evaluate("""() => {
                const lu = JSON.parse(localStorage.getItem('truco_local_user'));
                Object.assign(TOURNEY, {active: true, finished: false, round: 0, uid: 77001, ownerId: lu.id, results: [], scores: [], wins: 0, losses: 0,
                    opponents: [window.__TRUCO_OFFLINE_GAME.CHARS[0], window.__TRUCO_OFFLINE_GAME.CHARS[1]]});
                playTourneyRound();
                return {bind: TT_G && TT_G.tourney, overlay: !!document.getElementById('tt-sponsor-countdown')};
            }""")
            check(r["bind"] == {"uid": 77001, "round": 0}, f"partida do torneio sem vínculo com a rodada: {r['bind']}")
            check(r["overlay"], "torneio com patrocinador deveria abrir a contagem")
            page.wait_for_function("TT_G.pHand.length === 3", timeout=9000)
            check(page.evaluate("TT_G.tourney") == {"uid": 77001, "round": 0}, "vínculo perdido depois da contagem")
            done = page.evaluate("""() => { TT_G.score.hu = TT_G.target; endGame('hu');
                return {round: TOURNEY.round, result: TOURNEY.results[0], score: TOURNEY.scores[0], active: TOURNEY.active}; }""")
            check(done["round"] == 1 and done["result"] == "win" and done["active"], f"torneio não avançou: {done}")
            page.wait_for_timeout(500)
            page.evaluate("document.querySelectorAll('.modal:not(.hidden)').forEach(m => m.id && closeModal(m.id))")
            r2 = page.evaluate("() => { playTourneyRound(); return TT_G && TT_G.tourney; }")
            check(r2 == {"uid": 77001, "round": 1}, f"segunda rodada sem vínculo: {r2}")
            page.wait_for_function("TT_G.pHand.length === 3", timeout=9000)
            page.evaluate("Object.assign(TOURNEY, {active: false}); show('home')")
            return f"rodada 1 ligada, vitória registrada ({done['score']}), torneio avançou e a rodada 2 também ficou ligada"
        step("torneio local continua ligado à rodada (P1-01)", torneio)

        def contagem():
            t_start = time.monotonic()
            page.evaluate(f"startGame({CHAR}); show('game')")
            g = page.evaluate(GAME)
            check(g["overlay"] == 1, f"contagem não abriu: {g}")
            check(g["title"] and g["title"].startswith("Partida patrocinada por "), f"título: {g['title']}")
            check(g["hand"] == 0, f"cartas distribuídas antes do fim da contagem: {g}")
            seen = set()
            t0 = time.monotonic()
            while time.monotonic() - t0 < 7:
                g = page.evaluate(GAME)
                if not g["overlay"]:
                    break
                check(g["hand"] == 0, f"teclado ou relógio mexeu na partida durante a contagem: {g}")
                side = page.evaluate(SIDE)
                check(not side or not side["on"] or side["blocked"], f"carrossel visível por baixo da contagem: {side}")
                if g["num"]:
                    seen.add(g["num"])
                for key in ("1", "t", "e", "Enter"):
                    page.keyboard.press(key)
                page.wait_for_timeout(100)
            check({"5", "4", "3", "2", "1"} <= seen, f"números vistos: {sorted(seen)}")
            page.wait_for_function("TT_G.pHand.length === 3 && !document.getElementById('tt-sponsor-countdown')", timeout=3000)
            n = len(impressions(events, t_start, t_start + COUNTDOWN_IMPRESSION_WINDOW_S))
            check(n == 1, f"exibições na abertura da contagem: {n}")
            return "5-4-3-2-1 visto, teclado bloqueado, cartas só depois do 1, uma exibição"
        step("contra a máquina: contagem segura a primeira mão", contagem)

        def cancelar():
            page.evaluate(f"startGame({CHAR}); show('game')")
            page.wait_for_timeout(1500)
            page.evaluate("show('home')")
            page.wait_for_timeout(5200)
            g = page.evaluate(GAME)
            check(g["overlay"] == 0 and g["hand"] == 0, f"sair da tela começou a partida mesmo assim: {g}")
            return "saiu no meio: contagem fechada e nenhuma carta distribuída"
        step("sair da tela durante a contagem não começa a partida (P2-06)", cancelar)

        def repetido():
            # Conta pedidos de distribuição e as inicializações da partida (objetos TT_G novos).
            page.evaluate("""() => { window.__deals = 0; const d = window.deal;
                window.deal = function (...a) { window.__deals++; return d.apply(this, a); }; window.deal.__ttSponsor = true; }""")
            t_start = time.monotonic()
            r = page.evaluate(f"""() => {{ const g0 = TT_G; startGame({CHAR}); const g1 = TT_G; show('game');
                startGame({CHAR}); const g2 = TT_G; show('game'); startGame({CHAR}); const g3 = TT_G;
                return {{inits: [g1 !== g0, g2 !== g1, g3 !== g2].filter(Boolean).length,
                         overlays: document.querySelectorAll('#tt-sponsor-countdown').length}}; }}""")
            page.wait_for_function("TT_G.pHand.length === 3 && !document.getElementById('tt-sponsor-countdown')", timeout=9000)
            page.wait_for_timeout(600)
            deals = page.evaluate("window.__deals")
            imps = len(impressions(events, t_start, t_start + COUNTDOWN_IMPRESSION_WINDOW_S))
            check(r["inits"] == 1, f"cliques repetidos criaram {r['inits']} partidas")
            check(r["overlays"] == 1, f"contagens abertas: {r['overlays']}")
            check(deals == 1, f"pedidos de distribuição: {deals}")
            check(imps == 1, f"exibições contadas: {imps}")
            return "3 cliques: 1 partida criada, 1 contagem, 1 distribuição, 1 exibição"
        step("clique repetido: uma inicialização, uma abertura, uma distribuição, uma exibição (P2-06)", repetido)

        def lista_fria():
            out = []
            for label, sp, expect_count, max_wait in [
                ("lenta 800ms", {"delay": 800}, True, None),
                ("demorando 4s", {"delay": 4000}, False, (1.2, 2.6)),
                ("fora do ar", {"fail": True}, False, (0, 1.0)),
                ("vazia", {"empty": True}, False, (0, 0.6)),
            ]:
                pg, _ = open_page(ctx, f"fria-{label}", errors, sp)
                t0 = time.monotonic()
                pg.evaluate(f"startGame({CHAR}); show('game')")
                if expect_count:
                    pg.wait_for_selector("#tt-sponsor-countdown", timeout=3000)
                    check(pg.evaluate("TT_G.pHand.length") == 0, f"{label}: cartas antes da contagem")
                    pg.wait_for_function("TT_G.pHand.length === 3 && !document.getElementById('tt-sponsor-countdown')", timeout=9000)
                    out.append(f"{label}: contagem apareceu")
                else:
                    pg.wait_for_function("TT_G.pHand.length === 3", timeout=6000)
                    took = time.monotonic() - t0
                    check(max_wait[0] <= took <= max_wait[1], f"{label}: cartas em {took:.1f}s")
                    check(pg.evaluate("document.querySelectorAll('#tt-sponsor-countdown').length") == 0, f"{label}: contagem sem patrocinador")
                    out.append(f"{label}: cartas em {took:.1f}s sem anúncio")
                pg.close()
            return "; ".join(out)
        step("primeira partida com a lista ainda chegando (P2-13)", lista_fria)

        def carrossel():
            page.evaluate(f"startGame({CHAR}); show('game')")
            page.wait_for_function("TT_G.pHand.length === 3", timeout=9000)
            page.wait_for_timeout(800)
            st = page.evaluate(SIDE)
            check(st and st["on"] and not st["blocked"], f"carrossel não apareceu na mesa: {st}")
            shot(page, "r3-carrossel-computador.png")
            base = len(impressions(events))
            page.evaluate("""() => { const r = document.getElementById('tt-sponsor-side').getBoundingClientRect();
                const b = document.createElement('button'); b.id = 'tt-probe'; b.textContent = 'Truco';
                Object.assign(b.style, {position: 'fixed', left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: '60px', zIndex: 1});
                document.getElementById('game').appendChild(b); }""")
            page.wait_for_timeout(150)
            check(page.evaluate(SIDE)["blocked"], "carrossel não saiu quando a mesa cresceu")
            page.evaluate("document.getElementById('tt-probe').remove()")
            page.wait_for_timeout(150)
            check(not page.evaluate(SIDE)["blocked"], "carrossel não voltou")
            check(len(impressions(events)) == base + 1, f"voltar a aparecer conta uma exibição: {len(impressions(events)) - base}")
            page.evaluate("Object.defineProperty(document, 'hidden', {configurable: true, get: () => true}); document.dispatchEvent(new Event('visibilitychange'))")
            page.wait_for_timeout(200)
            check(page.evaluate(SIDE)["blocked"], "carrossel visível com a aba escondida")
            hidden_base = len(impressions(events))
            page.wait_for_timeout(26_000)
            check(len(impressions(events)) == hidden_base, f"contou exibição com a aba escondida: {len(impressions(events)) - hidden_base}")
            page.evaluate("Object.defineProperty(document, 'hidden', {configurable: true, get: () => false}); document.dispatchEvent(new Event('visibilitychange'))")
            page.wait_for_timeout(300)
            page.evaluate("show('game'); show('game'); window.dispatchEvent(new Event('resize'))")
            page.wait_for_timeout(400)
            # Um relógio só: entre duas exibições do carrossel há sempre ~25s, nunca uma troca extra.
            t_vis = time.monotonic()
            page.wait_for_timeout(52_000)
            ts = [e["_t"] for e in impressions(events, t_vis - 1.0)]
            gaps = [round(b - a, 1) for a, b in zip(ts, ts[1:])]
            check(2 <= len(ts) <= 3 and all(24.0 <= g <= 27.0 for g in gaps),
                  f"exibições em 52s visível: {len(ts)}, intervalos {gaps}")
            return f"some sob peça nova da mesa, volta, não conta com aba escondida; 52s visível: trocas a cada {gaps}s"
        step("carrossel: espaço, um relógio só, sem exibição escondida (P2-07, P2-08)", carrossel)

        def troca_de_mesa():
            check(page.evaluate(SIDE)["on"], "carrossel deveria estar na mesa")
            # Passa direto para a mesa online: o observador tem que ir junto.
            page.evaluate("show('online-game')")
            page.wait_for_timeout(300)
            st = page.evaluate(SIDE)
            check(st and st["on"] and not st["blocked"], f"carrossel na mesa online: {st}")
            page.evaluate("""() => { const r = document.getElementById('tt-sponsor-side').getBoundingClientRect();
                const b = document.createElement('button'); b.id = 'tt-probe-online'; b.textContent = 'Envido';
                Object.assign(b.style, {position: 'fixed', left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: '60px', zIndex: 1});
                document.getElementById('online-game').appendChild(b); }""")
            page.wait_for_timeout(150)
            check(page.evaluate(SIDE)["blocked"], "peça nova na mesa online não escondeu o carrossel (observador ficou na mesa anterior)")
            page.evaluate("document.getElementById('tt-probe-online').remove(); show('game')")
            page.wait_for_timeout(400)
            check(not page.evaluate(SIDE)["blocked"], "carrossel não voltou na mesa")
            # Peça da mesa que só muda de lugar por CSS de fora da mesa (sem mutação nela).
            page.evaluate("""() => { const r = document.getElementById('tt-sponsor-side').getBoundingClientRect();
                const b = document.createElement('button'); b.id = 'tt-probe2'; b.textContent = 'Flor';
                Object.assign(b.style, {position: 'fixed', left: '0px', top: '0px', width: '40px', height: '40px', zIndex: 1});
                document.getElementById('game').appendChild(b);
                const css = document.createElement('style');
                css.textContent = `html.tt-move #tt-probe2{left:${r.left}px !important;top:${r.top}px !important;width:${r.width}px !important;height:60px !important}`;
                document.head.appendChild(css); }""")
            page.wait_for_timeout(300)
            check(not page.evaluate(SIDE)["blocked"], "peça longe ainda não deveria esconder")
            page.evaluate("document.documentElement.classList.add('tt-move')")
            page.wait_for_function("document.getElementById('tt-sponsor-side').classList.contains('blocked')", timeout=2000)
            page.evaluate("document.documentElement.classList.remove('tt-move'); document.getElementById('tt-probe2').remove()")
            page.wait_for_timeout(1300)
            check(not page.evaluate(SIDE)["blocked"], "carrossel não voltou depois da peça sair")
            return "troca direta para a mesa online: observador acompanha; peça movida só por CSS some com o carrossel em até 1s"
        step("carrossel acompanha a troca de mesa e mudança sem mutação (P2-07)", troca_de_mesa)

        def dados_novos():
            # Painel troca o link de todos os patrocinadores do teste; o carrossel acompanha.
            for s in mine.values():
                mut("sponsor.update", {"id": s["id"], "linkUrl": f"https://novo{s['id']}.example/"})
            page.wait_for_function("(() => { const a = document.querySelector('#tt-sponsor-side a.tt-sp-side-card'); return a && a.href.includes('://novo'); })()",
                                   timeout=65_000, polling=500)
            took_link = page.evaluate("document.querySelector('#tt-sponsor-side a.tt-sp-side-card').href")
            # API fora do ar: passado o prazo da lista, o carrossel some em vez de mostrar o velho.
            page.evaluate("window.__spSet({fail: true})")
            t0 = time.monotonic()
            page.wait_for_function("!document.getElementById('tt-sponsor-side')?.classList.contains('on')", timeout=70_000, polling=500)
            gone = time.monotonic() - t0
            page.evaluate("window.__spSet({})")
            page.wait_for_function("document.getElementById('tt-sponsor-side')?.classList.contains('on')", timeout=40_000, polling=500)
            for s in mine.values():
                mut("sponsor.update", {"id": s["id"], "linkUrl": s["linkUrl"]})
            return f"link novo no carrossel ({took_link}); com a lista fora do ar sumiu em {gone:.0f}s; voltou quando a lista voltou"
        step("carrossel troca nome/mídia/link e some com lista vencida (P2-04)", dados_novos)

        def lista_pendurada():
            visible = "(() => { const e = document.getElementById('tt-sponsor-side'); return !!e && e.classList.contains('on') && !e.classList.contains('blocked'); })()"
            page.wait_for_function(visible, timeout=40_000, polling=200)
            # A busca da lista passa a nunca responder: o anúncio sai quando a lista vence.
            page.evaluate("window.__spSet({hang: true})")
            ok_at = page.evaluate("window.__spOkAt")
            page.wait_for_function(f"!{visible}", timeout=45_000, polling=100)
            hid_at = page.evaluate("Date.now()")
            late = hid_at - (ok_at + 30_000)
            check(late <= 1_500, f"anúncio continuou {late}ms depois de a lista vencer")
            hidden_from = time.monotonic()
            # Troca de tela e volta de aba escondida não trazem de volta o anúncio vencido.
            page.evaluate("show('game'); window.dispatchEvent(new Event('resize'))")
            page.evaluate("Object.defineProperty(document, 'hidden', {configurable: true, get: () => true}); document.dispatchEvent(new Event('visibilitychange'))")
            page.wait_for_timeout(1_000)
            page.evaluate("Object.defineProperty(document, 'hidden', {configurable: true, get: () => false}); document.dispatchEvent(new Event('visibilitychange'))")
            page.wait_for_timeout(9_000)
            check(not page.evaluate(visible), "anúncio vencido voltou com troca de tela ou volta da aba")
            n = len(impressions(events, hidden_from))
            check(n == 0, f"contou {n} exibição(ões) com a lista vencida")
            # A API volta: o carrossel volta sozinho (busca pendurada desiste em 8s, nova tentativa).
            page.evaluate("window.__spSet({})")
            t0 = time.monotonic()
            page.wait_for_function(visible, timeout=30_000, polling=200)
            back = time.monotonic() - t0
            check(len(impressions(events, t0)) >= 1, "voltou sem contar a exibição")
            return f"sumiu {max(0, late)}ms depois de a lista vencer (busca pendurada); 0 exibições vencido; voltou {back:.1f}s depois de a API responder"
        step("carrossel com a busca da lista pendurada (P2-04)", lista_pendurada)
        page.close()

        def video_e_celular():
            vid = mine[N("Cuia em Vídeo")]["id"]
            pg, _ = open_page(ctx, "video", errors, {"only": vid})
            pg.evaluate(f"startGame({CHAR}); show('game')")
            pg.wait_for_selector("#tt-sponsor-countdown .tt-sp-count-card video", timeout=4000)
            v = pg.evaluate("(() => { const v = document.querySelector('.tt-sp-count-card video'); return {src: v.src, muted: v.muted, inline: v.playsInline, loop: v.loop}; })()")
            check(v["src"].endswith("cuia.mp4") and v["muted"] and v["inline"], f"vídeo da contagem: {v}")
            pg.wait_for_function("TT_G.pHand.length === 3", timeout=9000)
            pg.wait_for_function("!!document.querySelector('#tt-sponsor-side.on video')", timeout=4000)
            shot(pg, "r3-video-carrossel.png")
            pg.close()
            mctx = new_context(browser, {"width": 390, "height": 844}, mobile=True)
            mp, _ = open_page(mctx, "celular", errors)
            register(mp, "Peão Celular")
            mp.evaluate(f"startGame({CHAR}); show('game')")
            mp.wait_for_selector("#tt-sponsor-countdown")
            mp.wait_for_timeout(600)
            box = mp.evaluate("(() => { const r = document.querySelector('.tt-sp-count-box').getBoundingClientRect(); return {l: r.left, r: r.right, t: r.top, b: r.bottom, sw: document.documentElement.scrollWidth}; })()")
            check(box["l"] >= 0 and box["r"] <= 390 and box["t"] >= 0 and box["b"] <= 844 and box["sw"] <= 390, f"contagem no celular fora da tela: {box}")
            shot(mp, "r3-contagem-celular.png")
            mp.wait_for_function("TT_G.pHand.length === 3", timeout=9000)
            side = mp.evaluate(SIDE)
            check(not side or not side["on"], f"carrossel no celular: {side}")
            mctx.close()
            return "vídeo mudo e em linha na contagem e no carrossel; no celular a contagem cabe na tela e não há carrossel"
        step("mídia em vídeo e tela de celular", video_e_celular)
        ctx.close()

        def online():
            pages, ctxs = [], []
            for seat in (1, 2):
                c = new_context(browser, {"width": 1440, "height": 900})
                if seat == 2:
                    # Convidado com o relógio do aparelho 10 minutos adiantado.
                    c.add_init_script("(() => { const n = Date.now.bind(Date); Date.now = () => n() + 600000; })()")
                pg, _ = open_page(c, f"online-{seat}", errors)
                register(pg, f"Online Patrocínio {seat}")
                pages.append(pg)
                ctxs.append(c)
            host, guest = pages
            # Rede lenta no convidado: 1s em cada sentido (eventos, respostas e envios). A medida
            # do relógio leva +3,5s na ida E na volta (simétrico, não distorce a medida): a
            # partida começa ANTES da 1ª medida, que chega com a contagem já aberta.
            patched = guest.evaluate("""() => { const S = window.io && window.io.Socket; if (!S) return false;
                const L = 1000, oe = S.prototype.onevent, oa = S.prototype.onack, em = S.prototype.emit;
                S.prototype.onevent = function (p) { setTimeout(() => oe.call(this, p), L); };
                S.prototype.onack = function (p) { setTimeout(() => oa.call(this, p), L); };
                S.prototype.emit = function (...a) {
                  let out = L;
                  if (a[0] === 'time_sync' && typeof a[a.length - 1] === 'function') {
                    const ack = a[a.length - 1], D = 3500;
                    out = L + D;
                    a[a.length - 1] = (...r) => setTimeout(() => {
                      window.__syncAcks = (window.__syncAcks || 0) + 1;
                      if (!window.__firstAckAt) window.__firstAckAt = performance.now();
                      ack(...r);
                    }, D);
                  }
                  setTimeout(() => em.apply(this, a), out); return this; };
                return true; }""")
            check(patched, "não deu para simular atraso no socket do convidado")
            # Reconecta com a rede lenta: a medida do relógio recomeça nessa conexão.
            guest.evaluate("window.__syncAcks = 0; window.__firstAckAt = 0; sio.disconnect(); sio.connect()")
            guest.wait_for_function("window.sio && window.sio.connected && window.sioAuthenticated", timeout=20_000)
            guest.evaluate("""() => { window.__overlayAt = 0; const iv = setInterval(() => {
                if (document.getElementById('tt-sponsor-countdown')) { window.__overlayAt = performance.now(); clearInterval(iv); } }, 20); }""")
            host.evaluate("openOnlineLobby()")
            host.evaluate("socketCreateRoom()")
            host.wait_for_function("/^[A-Z0-9]{4}$/.test(document.getElementById('sio-rcode').textContent.trim())")
            room = host.locator("#sio-rcode").inner_text().strip()
            created_rooms.add(room)
            guest.evaluate("openOnlineLobby()")
            guest.evaluate("code => { document.getElementById('sio-join-code').value = code; socketJoinRoom(); }", room)
            for pg in pages:
                pg.wait_for_function("window.sioGameState?.myHand?.length === 3", timeout=20_000)
            guest.wait_for_function("window.__overlayAt > 0", timeout=10_000)
            probe = """() => ({overlay: !!document.getElementById('tt-sponsor-countdown'), title: document.querySelector('.tt-sp-count-ttl')?.textContent || null,
                releaseAt: window.sioGameState && window.sioGameState.sponsorReleaseAt,
                timer: getComputedStyle(document.getElementById('og-turn-timer')).display})"""
            views = [pg.evaluate(probe) for pg in pages]
            for v in views:
                check(v["releaseAt"], f"online sem liberação: {v}")
            check(views[0]["releaseAt"] == views[1]["releaseAt"], "os dois clientes com horas de liberação diferentes")
            original = views[0]["title"]
            check(original and original.startswith("Partida patrocinada por "), f"título: {original}")
            shot(host, "r3-contagem-online.png")
            release = views[0]["releaseAt"]
            now_ms = lambda: int(time.time() * 1000)  # noqa: E731
            # O painel troca o nome do patrocinador e o anfitrião recarrega com a lista demorando 3s.
            name = original.replace("Partida patrocinada por ", "")
            sp = next(s for s in mine.values() if s["name"] == name)
            mut("sponsor.update", {"id": sp["id"], "name": N("Nome Trocado")})
            try:
                host.evaluate("window.__spSet({delay: 3000})")
                host.reload(wait_until="domcontentloaded")
                host.wait_for_function("window.sioGameState?.myHand && window.sioAuthenticated", timeout=15_000)
                again = host.evaluate(probe)
                left_ms = release - now_ms()
                if left_ms > 400:
                    check(again["overlay"], f"recarregou no meio e a contagem não voltou: {again}")
                    check(again["title"] == original, f"recarregou e o patrocinador mudou: {again['title']!r} (era {original!r})")
                    note = f"recarga com lista fria mostrou o mesmo patrocinador ({name})"
                else:
                    note = "recarga demorou mais que a contagem (nada a conferir)"
            finally:
                # Volta o nome mesmo se a etapa falhar, para não contaminar as etapas seguintes.
                mut("sponsor.update", {"id": sp["id"], "name": sp["name"]})
                host.evaluate("window.__spSet({})")
            # Barra no instante em que a contagem fecha (antes do próximo estado do servidor).
            for pg in pages:
                pg.evaluate("""() => { window.__relBar = null; const iv = setInterval(() => {
                    const t = document.getElementById('og-turn-timer'), b = document.getElementById('og-turn-timer-bar');
                    if (document.getElementById('tt-sponsor-countdown') || !t || !b || getComputedStyle(t).display !== 'block') return;
                    window.__relBar = {t: performance.timeOrigin + performance.now(), width: parseFloat(b.style.width)}; clearInterval(iv); }, 20); }""")
            # Na liberação os dois fecham juntos (convidado com 1s de atraso nos dois sentidos).
            guest.wait_for_function("!document.getElementById('tt-sponsor-countdown')", timeout=9000, polling=50)
            guest_closed = now_ms() - release
            host.wait_for_function("!document.getElementById('tt-sponsor-countdown')", timeout=9000, polling=50)
            host_closed = now_ms() - release
            check(abs(guest_closed) <= 400, f"convidado com 1s de atraso fechou {guest_closed}ms em relação ao servidor")
            # A primeira medida do relógio chegou com a contagem do convidado já aberta.
            first_ack, overlay_at = guest.evaluate("[window.__firstAckAt, window.__overlayAt]")
            check(first_ack > overlay_at, f"a 1ª medida do relógio chegou antes da contagem abrir ({first_ack:.0f} x {overlay_at:.0f})")
            check(abs(host_closed) <= 400, f"anfitrião fechou {host_closed}ms em relação ao servidor")
            for pg in pages:
                pg.wait_for_function("window.__relBar", timeout=3000)
            # A vez termina em liberação + 30s (relógio do servidor; tudo na mesma máquina).
            # Na hora em que a contagem fecha, a barra mostra o que resta disso (tolerância de 0,6s = 2%).
            bars = []
            for pg in pages:
                rb = pg.evaluate("window.__relBar")
                expected = (release + 30_000 - rb["t"]) / 30_000 * 100
                bars.append({"width": round(rb["width"], 1), "esperado": round(expected, 1)})
            check(all(abs(b["width"] - b["esperado"]) <= 2 for b in bars), f"barra fora do prazo do servidor ao fechar a contagem: {bars}")
            actor = next(pg for pg in pages if pg.evaluate("window.sioGameState.turn === window.sioGameState.myRole"))
            before = actor.evaluate("window.sioGameState.myHand.length")
            actor.locator("#og-my-hand .hc:not(.dis)").first.click()
            actor.wait_for_function("n => window.sioGameState.myHand.length < n", arg=before, timeout=10_000)
            for c in ctxs:
                c.close()
            return (f"sala {room}: partida começou antes da 1ª medida do relógio do convidado (aparelho +10 min); {note}; fecharam {host_closed}ms (anfitrião) e {guest_closed}ms (convidado, 1s de atraso) após a liberação; "
                    f"barra ao fechar: {bars[0]['width']}% (esperado {bars[0]['esperado']}%) e {bars[1]['width']}% (esperado {bars[1]['esperado']}%); carta jogada")
        step("online: atraso de 1s, recarga com lista fria e painel mudando, relógio do servidor (P2-03, P2-14)", online)

        def online_sem_relogio():
            pages, ctxs = [], []
            for seat in (1, 2):
                c = new_context(browser, {"width": 1440, "height": 900})
                if seat == 2:
                    # Convidado com o relógio do aparelho 10 minutos adiantado.
                    c.add_init_script("(() => { const n = Date.now.bind(Date); Date.now = () => n() + 600000; })()")
                pg, _ = open_page(c, f"semrelogio-{seat}", errors)
                register(pg, f"Sem Relogio {seat}")
                pages.append(pg)
                ctxs.append(c)
            host, guest = pages
            # O convidado nunca recebe resposta da medida do relógio (time_sync vai, a resposta some).
            patched = guest.evaluate("""() => { const S = window.io && window.io.Socket; if (!S) return false;
                const em = S.prototype.emit;
                S.prototype.emit = function (...a) {
                  if (a[0] === 'time_sync' && typeof a[a.length - 1] === 'function') {
                    window.__syncSent = (window.__syncSent || 0) + 1;
                    a[a.length - 1] = () => {};
                  }
                  return em.apply(this, a); };
                return true; }""")
            check(patched, "não deu para cortar a resposta do relógio no convidado")
            # Redesenho que se remarca sem fim: sem medida do relógio, o "falta" de um estado
            # da contagem ficava parado (sempre liberação − hora de envio daquele estado), e o
            # redesenho se remarcava com esse mesmo tamanho para sempre. Guarda esses "faltas"
            # e conta os temporizadores desse tamanho marcados depois da liberação.
            guest.evaluate("""() => { const S = window.io.Socket, oe = S.prototype.onevent, st = window.setTimeout;
                window.__lefts = []; window.__lateRearm = [];
                S.prototype.onevent = function (p) {
                  const d = p && p.data && p.data[1];
                  if (d && d.sponsorReleaseAt && d.serverNow) { window.__rel = d.sponsorReleaseAt; window.__lefts.push(d.sponsorReleaseAt - d.serverNow); }
                  return oe.call(this, p); };
                window.setTimeout = function (fn, ms, ...rest) {
                  const rel = window.__rel;
                  if (rel && typeof ms === 'number' && ms > 20 && Date.now() - 600000 > rel + 500
                      && window.__lefts.some(l => Math.abs(l - ms) <= 25)) window.__lateRearm.push(Math.round(ms));
                  return st.call(this, fn, ms, ...rest); }; }""")
            guest.evaluate("window.__syncSent = 0; sio.disconnect(); sio.connect()")
            guest.wait_for_function("window.sio && window.sio.connected && window.sioAuthenticated", timeout=20_000)
            guest.evaluate("""() => { window.__relBar = null; window.__overlayAt = 0; const iv = setInterval(() => {
                if (!window.__overlayAt && document.getElementById('tt-sponsor-countdown')) window.__overlayAt = performance.now();
                const t = document.getElementById('og-turn-timer'), b = document.getElementById('og-turn-timer-bar');
                if (!window.__overlayAt || document.getElementById('tt-sponsor-countdown') || !t || !b || getComputedStyle(t).display !== 'block') return;
                window.__relBar = {t: performance.timeOrigin + performance.now(), width: parseFloat(b.style.width)}; clearInterval(iv); }, 20); }""")
            host.evaluate("openOnlineLobby()")
            host.evaluate("socketCreateRoom()")
            host.wait_for_function("/^[A-Z0-9]{4}$/.test(document.getElementById('sio-rcode').textContent.trim())")
            room = host.locator("#sio-rcode").inner_text().strip()
            created_rooms.add(room)
            guest.evaluate("openOnlineLobby()")
            guest.evaluate("code => { document.getElementById('sio-join-code').value = code; socketJoinRoom(); }", room)
            guest.wait_for_function("window.sioGameState?.myHand?.length === 3", timeout=20_000)
            guest.wait_for_function("window.__overlayAt > 0", timeout=10_000)
            release = guest.evaluate("window.sioGameState.sponsorReleaseAt")
            check(release, "partida sem contagem")
            now_ms = lambda: int(time.time() * 1000)  # noqa: E731
            guest.wait_for_function("!document.getElementById('tt-sponsor-countdown')", timeout=9000, polling=50)
            closed = now_ms() - release
            # 12s depois da liberação, nenhum redesenho deve continuar se remarcando.
            guest.wait_for_timeout(12_000)
            rearm = guest.evaluate("window.__lateRearm")
            lefts = guest.evaluate("window.__lefts")
            check(lefts, "nenhum estado da contagem observado")
            check(rearm == [], f"redesenho da barra continuou se remarcando depois da liberação: {len(rearm)} vezes em 12s, de {rearm[:3]} ms (faltas dos estados: {lefts})")
            check(abs(closed) <= 400, f"sem medida do relógio a contagem fechou {closed}ms em relação ao servidor")
            # A barra aparece na liberação, sem esperar outro estado do servidor.
            try:
                guest.wait_for_function("window.__relBar", timeout=3000)
            except Exception:
                raise AssertionError(f"a barra da vez não apareceu na liberação sem medida do relógio (contagem fechou {closed}ms após a liberação)")
            rb = guest.evaluate("window.__relBar")
            # O relógio do aparelho do convidado está 10 min adiantado; o horário da barra é do sistema.
            bar_at = rb["t"]
            expected = (release + 30_000 - bar_at) / 30_000 * 100
            check(abs(rb["width"] - expected) <= 2, f"barra {rb['width']:.1f}% x esperado {expected:.1f}%")
            check(bar_at - release <= 400, f"a barra apareceu {bar_at - release:.0f}ms depois da liberação")
            sent = guest.evaluate("window.__syncSent")
            check(sent == 3, f"tentativas de medir o relógio: {sent} (esperado 3, com prazo cada)")
            for c in ctxs:
                c.close()
            return (f"sala {room}: nenhuma resposta do relógio (aparelho +10 min); contagem fechou {closed}ms após a liberação; "
                    f"barra apareceu {bar_at - release:.0f}ms após a liberação com {rb['width']:.1f}% (esperado {expected:.1f}%); {sent} tentativas de medida; nenhuma remarcação nos 12s seguintes")
        step("online: sem resposta nenhuma do relógio, a barra aparece na liberação (P2-03)", online_sem_relogio)

        def painel():
            gold = mine[N("Erva-Mate Pampa")]
            admin.evaluate("show('admin-scr'); switchAdminTab('sponsors'); loadAdminSponsors()")
            admin.evaluate(f"editSponsor({gold['id']})")
            admin.wait_for_selector("#m-sponsor-form:not(.hidden) #tt-sp-extra")
            values = {"#sf-value": "2.345,67", "#sf-document": "12.abc.345/01de-35", "#sf-contact-name": "Bruno Lima",
                      "#sf-contact-phone": "(51) 98888-7777", "#sf-contact-email": "bruno@pampa.example", "#sf-notes": "Contrato até março"}
            for sel, v in values.items():
                admin.fill(sel, v)
            admin.select_option("#sf-plan", "prata")
            admin.select_option("#sf-payment", "pago")
            admin.click("#sf-submit")
            admin.wait_for_selector("#m-sponsor-form.hidden", state="attached", timeout=8000)
            admin.reload(wait_until="domcontentloaded")
            admin.wait_for_function("window.localUser?.id && window.loadAdminSponsors && window.loadAdminSponsors.__ttSponsor")
            admin.evaluate("show('admin-scr'); switchAdminTab('sponsors'); loadAdminSponsors()")
            admin.wait_for_selector(".tt-sp-row-extra", timeout=8000)
            admin.evaluate(f"editSponsor({gold['id']})")
            admin.wait_for_selector("#m-sponsor-form:not(.hidden) #tt-sp-extra")
            admin.wait_for_timeout(300)
            got = admin.evaluate("""() => Object.fromEntries(['sf-value','sf-plan','sf-document','sf-payment','sf-contact-name','sf-contact-phone','sf-contact-email','sf-notes']
                .map(id => [id, document.getElementById(id).value]))""")
            want = {"sf-value": "2.345,67", "sf-plan": "prata", "sf-document": "12.ABC.345/01DE-35", "sf-payment": "pago",
                    "sf-contact-name": "Bruno Lima", "sf-contact-phone": "(51) 98888-7777", "sf-contact-email": "bruno@pampa.example", "sf-notes": "Contrato até março"}
            check(got == want, f"campos depois de recarregar: {got}")
            shot(admin, "r3-painel-depois-de-recarregar.png")
            admin.evaluate("closeSponsorForm()")
            admin.wait_for_timeout(300)
            warn = admin.evaluate("document.getElementById('tt-sp-expiring')?.textContent || ''")
            check(N("Erva-Mate Pampa") in warn, f"aviso de vencimento não citou o patrocinador: {warn!r}")
            return "8 campos salvos pela tela, página recarregada e os mesmos valores de volta; aviso de vencimento na lista"
        step("painel: salvar pela tela, recarregar e ver os 8 campos", painel)
        actx.close()
        browser.close()

    # ── Limpeza: só o que esta execução criou ──
    leftovers = []
    def delete(q, *params):
        try:
            sql(q, *params)
        except subprocess.CalledProcessError as e:
            leftovers.append(f"{q.split(' WHERE')[0]}: {e.stderr.strip()[:120]}")
    ids = [r[0] for r in sql("SELECT id FROM sponsors WHERE name LIKE ?", f"[e2e {RUN}] %")]
    if ids:
        delete(f"DELETE FROM sponsorEvents WHERE sponsorId IN ({','.join(ids)})")
        delete(f"DELETE FROM sponsors WHERE id IN ({','.join(ids)})")
    if created_rooms:
        codes = ",".join("'" + c + "'" for c in created_rooms if re.fullmatch(r"[A-Z0-9]{4}", c))
        for t in ("activeOnlineGamePlayers", "activeOnlineGames", "inPersonTables"):
            delete(f"DELETE FROM {t} WHERE roomCode IN ({codes})")
        delete(f"DELETE FROM onlineRooms WHERE code IN ({codes})")
    if created_users:
        uids = ",".join(str(int(u)) for u in created_users)
        delete(f"DELETE FROM userNotifications WHERE userId IN ({uids})")
        delete(f"DELETE FROM users WHERE id IN ({uids}) AND email LIKE ?", f"%@{DOMAIN}")
    if errors:
        results.append({"etapa": "erros de página", "ok": False, "erro": "; ".join(errors[:5])})
    ok = all(r["ok"] for r in results)
    print(json.dumps({"ok": ok, "base": BASE, "etapas": results, "sobrou": leftovers}, ensure_ascii=False, indent=2))
    sys.exit(0 if ok else 1)


main()
