"""Nomes maliciosos já gravados no banco, abertos num Chromium de verdade.

O cadastro recusa marcação, então os nomes são gravados direto no banco, como dados
antigos ou importados. O teste abre ranking, histórico on-line, salas, campeonatos,
chave do campeonato, avisos, amigos, aviso de desafio e a área administrativa
(lista de usuários, monitoramento e a confirmação de exclusão com data-name e
data-email) e confere que nada foi executado e que o texto aparece como texto.

Use um banco descartável: o teste grava usuários, partidas, salas e campeonatos.
  XSS_DISPOSABLE_DB=1 BASE_URL=http://localhost:3000 python scripts/e2e-xss-nomes.py
MYSQL_CMD troca o comando que recebe o SQL pela entrada padrão (o padrão usa o
contêiner truco-mysql). CHROMIUM_PATH permite usar um Chromium já instalado.
"""
import json
import os
import shlex
import subprocess
import uuid

from playwright.sync_api import sync_playwright


BASE = os.environ.get("BASE_URL", "http://localhost:3000").rstrip("/")
MYSQL_CMD = shlex.split(os.environ.get("MYSQL_CMD", "docker exec -i truco-mysql mysql --default-character-set=utf8mb4 -uroot -proot -N truco"))
TIMEOUT = 15_000
RUN = uuid.uuid4().hex[:6]

PAYLOADS = [
    '<img src=x onerror="window.__xss=(window.__xss||0)+1">',
    '"><svg onload="window.__xss=2">',
    "'-alert(1)-'</script><script>window.__xss=3</script>",
    "&lt;b&gt;entidade&amp;\"aspas\" D'Ávila",
]
EVIL_EMAIL = f'"><img src=x onerror=window.__xss=4>{RUN}@t.local'

SCAN = """(selector) => {
  const root = document.querySelector(selector);
  if (!root) return { missing: true };
  const bad = [];
  for (const el of root.querySelectorAll('*')) {
    for (const attr of Array.from(el.attributes)) {
      if (/^on/i.test(attr.name) && /__xss|alert\\(/.test(attr.value)) bad.push(el.tagName + ' ' + attr.name);
    }
    const tag = el.tagName.toLowerCase();
    if (tag === 'script') bad.push('script');
    if (tag === 'img' && el.getAttribute('src') === 'x') bad.push('img src=x');
    if (tag === 'svg' && el.hasAttribute('onload')) bad.push('svg onload');
  }
  return { bad, xss: window.__xss ?? null, text: root.textContent };
}"""


ADMIN_FIXTURE = """() => {
  if (document.getElementById('au-list')) return;
  const root = document.createElement('div');
  root.id = 'xss-admin-fixture';
  root.innerHTML = `
    <div id="admin-tab-users"><input id="au-search" value=""><div id="au-count"></div><div id="au-list"></div><div id="au-pagination"></div></div>
    <div id="admin-tab-monitoring"><div id="mon-last-update"></div><div id="mon-rooms-list"></div><div id="mon-tournaments-list"></div><div id="mon-matches-list"></div></div>
    <div id="m-delete-user" class="modal-overlay hidden"><div id="du-name"></div><div id="du-email"></div><button id="du-confirm">Excluir</button></div>`;
  document.body.appendChild(root);
}"""


def sql(statement):
    result = subprocess.run(MYSQL_CMD, input=statement, capture_output=True, text=True, check=False)
    if result.returncode != 0:
        raise RuntimeError(f"SQL falhou: {result.stderr.strip()}")
    return result.stdout.strip()


def q(value):
    return "'" + str(value).replace("\\", "\\\\").replace("'", "''") + "'"


def register(context, name):
    email = f"{uuid.uuid4().hex}@test.local"
    response = context.request.post(BASE + "/api/trpc/localAuth.register", data={
        "json": {"name": name, "email": email, "password": "senha-123456", "city": "Pelotas", "state": "RS"}
    })
    assert response.ok, f"Cadastro de {name}: HTTP {response.status}"
    return int(sql(f"SELECT id FROM users WHERE email = {q(email)}"))


def seed(admin_id, attackers):
    a1, a2, a3, a4 = attackers
    names = dict(zip(attackers, PAYLOADS))
    statements = [f"UPDATE users SET role = 'admin' WHERE id = {admin_id};"]
    for user_id, name in names.items():
        statements.append(f"UPDATE users SET name = {q(name)}, city = {q(name[:50])} WHERE id = {user_id};")
        statements.append(f"INSERT INTO matches (userId, result, score, scorePlayer, scoreOpponent) VALUES ({user_id}, 'win', '12x3', 12, 3);")
    statements.append(f"UPDATE users SET email = {q(EVIL_EMAIL)} WHERE id = {a1};")
    # A lista do admin traz 20 por página, por número de partidas: o atacante desta
    # rodada fica no topo mesmo com dados de rodadas anteriores no banco.
    statements.extend(f"INSERT INTO matches (userId, result, score, scorePlayer, scoreOpponent) VALUES ({a1}, 'win', '12x0', 12, 0);" for _ in range(50))
    statements.append(f"INSERT INTO matches (userId, result, score, scorePlayer, scoreOpponent) VALUES ({admin_id}, 'lose', '3x12', 3, 12);")
    for user_id, name in names.items():
        statements.append(
            "INSERT INTO onlineMatches (roomCode, player1Id, player1Name, player2Id, player2Name, winnerId, scoreP1, scoreP2, mode) "
            f"VALUES ('X{RUN}', {admin_id}, 'Admin XSS', {user_id}, {q(name)}, {user_id}, 7, 12, '1v1');"
        )
    statements.append(
        "INSERT INTO onlineRooms (code, hostId, hostName, mode, stakeTier, region, status) "
        f"VALUES ('W{RUN}', {a1}, {q(PAYLOADS[0])}, '1v1', 'amistoso', 'BR', 'waiting');"
    )
    statements.append(
        "INSERT INTO onlineRooms (code, hostId, hostName, guestId, guestName, mode, stakeTier, region, status) "
        f"VALUES ('P{RUN}', {a2}, {q(PAYLOADS[1])}, {a3}, {q(PAYLOADS[2])}, '1v1', 'amistoso', 'BR', 'playing');"
    )
    bracket = {"rounds": [[
        {"round": 1, "matchIndex": 0, "p1UserId": a1, "p2UserId": a2, "p1Name": PAYLOADS[0], "p2Name": PAYLOADS[1], "status": "playing"},
        {"round": 1, "matchIndex": 1, "p1UserId": a3, "p2UserId": a4, "p1Name": PAYLOADS[2], "p2Name": PAYLOADS[3], "status": "done", "winnerId": a3, "winnerName": PAYLOADS[2], "scoreP1": 12, "scoreP2": 4},
    ], []], "currentRound": 1}
    statements.append(
        "INSERT INTO onlineTournaments (creatorId, name, maxPlayers, status, prize, bracketData, totalRounds, currentRound) "
        f"VALUES ({a1}, {q(PAYLOADS[1])}, 4, 'active', {q(PAYLOADS[0])}, {q(json.dumps(bracket))}, 2, 1);"
    )
    statements.append("SET @active_tournament = LAST_INSERT_ID();")
    statements.append(
        "INSERT INTO onlineTournaments (creatorId, name, maxPlayers, status, prize, totalRounds, currentRound) "
        f"VALUES ({a2}, {q(PAYLOADS[0])}, 4, 'registering', {q(PAYLOADS[2])}, 2, 0);"
    )
    for seat, (user_id, name) in enumerate(names.items()):
        statements.append(f"INSERT INTO onlineTournamentPlayers (tournamentId, userId, userName, seed) VALUES (@active_tournament, {user_id}, {q(name)}, {seat});")
    statements.append(
        "INSERT INTO userNotifications (userId, kind, title, body) "
        f"VALUES ({admin_id}, 'tournament_reminder', {q(PAYLOADS[0])}, {q(PAYLOADS[1] + ' ' + PAYLOADS[2] + ' ' + PAYLOADS[3])});"
    )
    statements.append(f"INSERT INTO friendships (requesterId, addresseeId, status) VALUES ({a1}, {admin_id}, 'accepted');")
    statements.append(f"INSERT INTO friendships (requesterId, addresseeId, status) VALUES ({a2}, {admin_id}, 'pending');")
    statements.append("SELECT @active_tournament;")
    return int(sql("\n".join(statements)).splitlines()[-1])


def assert_safe(page, label, selector, needle="__xss"):
    try:
        page.wait_for_function(
            "([selector, needle]) => document.querySelector(selector)?.textContent.includes(needle)",
            arg=[selector, needle], timeout=TIMEOUT,
        )
    except Exception:
        shown = page.evaluate("(selector) => document.querySelector(selector)?.textContent ?? '(sem elemento)'", selector)
        raise AssertionError(f"{label}: o nome malicioso não apareceu como texto em {selector}. Conteúdo: {shown[:400]!r}")
    result = page.evaluate(SCAN, selector)
    assert not result.get("missing"), f"{label}: {selector} não existe"
    assert not result["bad"], f"{label}: marcação executável no DOM: {result['bad']}"
    assert result["xss"] is None, f"{label}: script executado (window.__xss={result['xss']})"
    print(f"ok  {label}", flush=True)
    return result["text"]


def main():
    if os.environ.get("XSS_DISPOSABLE_DB") != "1":
        raise SystemExit("Defina XSS_DISPOSABLE_DB=1 e use um banco descartável: este teste grava dados maliciosos.")
    launch = {"headless": True}
    if os.environ.get("CHROMIUM_PATH"):
        launch["executable_path"] = os.environ["CHROMIUM_PATH"]
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(**launch)
        try:
            setup = browser.new_context(extra_http_headers={"X-Forwarded-Proto": "https"})
            attackers = [register(setup, f"Atacante {RUN} {index}") for index in range(1, 5)]
            setup.close()

            context = browser.new_context(viewport={"width": 1280, "height": 900}, extra_http_headers={"X-Forwarded-Proto": "https"})
            admin_id = register(context, f"Admin {RUN}")
            tournament_id = seed(admin_id, attackers)

            page = context.new_page()
            page.set_default_timeout(TIMEOUT)
            errors, dialogs = [], []
            page.on("pageerror", lambda error: errors.append(str(error)))
            page.on("dialog", lambda dialog: (dialogs.append(dialog.message), dialog.dismiss()))
            page.route("https://fonts.**", lambda route: route.abort())
            page.goto(BASE, wait_until="domcontentloaded")
            page.wait_for_function("window.localUser?.id && window.sioAuthenticated")

            # O Ranking está quebrado na main por três motivos anteriores a este PR:
            # ESTADOS_BR e callTRPC sumiram na extração do index.html, e localAuth.ranking
            # devolve o par [linhas, campos] do mysql2 em vez das linhas. Os substitutos
            # abaixo só existem aqui, para testar o desenho dos nomes com dados reais.
            page.evaluate("""() => {
              if (typeof ESTADOS_BR === 'undefined') window.ESTADOS_BR = [];
              if (typeof callTRPC === 'undefined') window.callTRPC = async (path, input) => {
                const result = await window.trpcQuery(path, input);
                return Array.isArray(result) && Array.isArray(result[0]) ? result[0] : result;
              };
              show('ranking-scr'); renderRanking();
            }""")
            ranking = assert_safe(page, "ranking", "#ranking-body")
            assert "&lt;b&gt;" in ranking, "ranking: entidade HTML do nome foi interpretada"

            # O histórico on-line lê result.data sem abrir o envelope json do superjson e
            # mostra sempre "nenhuma partida" na main (também anterior a este PR). Só esta
            # chamada recebe a resposta já aberta.
            page.evaluate("""() => {
              const realFetch = window.fetch;
              window.fetch = async (url, options) => {
                const response = await realFetch(url, options);
                if (!String(url).includes('online.matchHistory')) return response;
                window.fetch = realFetch;
                const body = await response.json();
                return new Response(JSON.stringify({ result: { data: body?.result?.data?.json ?? body?.result?.data } }), { headers: { 'Content-Type': 'application/json' } });
              };
              show('online-history-scr'); renderOnlineHistory();
            }""")
            history = assert_safe(page, "histórico on-line", "#online-history-body")
            assert "D'Ávila" in history and '"aspas"' in history, f"histórico: aspas ou apóstrofo perdidos: {history[:500]!r}"

            page.evaluate("openNotificationsCenter()")
            assert_safe(page, "avisos", "#notifications-list")

            page.evaluate("openFriendsScreen()")
            assert_safe(page, "amigos", "#friends-list")
            assert_safe(page, "pedidos de amizade", "#friend-incoming-list")

            page.evaluate("show('online-lobby'); setOnlineLobbyMode('browse'); refreshActiveRooms()")
            assert_safe(page, "salas abertas", "#active-rooms-list")

            page.evaluate("openOnlineLobby(); _tournamentFilter = 'all'; switchOnlineTab('tournaments', document.querySelector(\"[onclick*=\\\"switchOnlineTab('tournaments'\\\"]\") || document.createElement('button'))")
            assert_safe(page, "lista de campeonatos", "#ot-tournaments-list")

            page.evaluate(f"openTournamentBracket({tournament_id})")
            assert_safe(page, "chave do campeonato", "#tb-bracket")
            title = page.locator("#tb-title").text_content() or ""
            assert PAYLOADS[1] in title, "chave: título não mostra o nome como texto"

            page.evaluate(f"showChallengeNotification({json.dumps(PAYLOADS[0])})")
            page.wait_for_timeout(300)
            assert page.evaluate("window.__xss ?? null") is None, "aviso de desafio executou script"
            print("ok  aviso de desafio", flush=True)

            # A tela administrativa não está na marcação atual (show('admin-scr') não abre
            # nada desde a extração do index.html). Os contêineres que as funções usam são
            # montados aqui, e a renderização, os dados e os cliques são os de verdade.
            page.evaluate(ADMIN_FIXTURE)
            # admin.listUsers tem o mesmo defeito do ranking: devolve [linhas, campos].
            page.evaluate("""() => {
              const realQuery = window.trpcQuery;
              window.trpcQuery = async (path, input) => {
                const result = await realQuery(path, input);
                if (path === 'admin.listUsers' && Array.isArray(result?.users?.[0])) return { ...result, users: result.users[0], total: result.users[0].length };
                return result;
              };
              switchAdminTab('users');
            }""")
            assert_safe(page, "admin: usuários", "#au-list")
            clicked = page.evaluate(
                "([name, email]) => { const button = Array.from(document.querySelectorAll('#au-list button[data-name]')).find(item => item.dataset.name === name && item.dataset.email === email); if (!button) return false; button.click(); return true; }",
                [PAYLOADS[0], EVIL_EMAIL],
            )
            assert clicked, "admin: botão Excluir do usuário malicioso não encontrado pelo data-name"
            assert page.locator("#du-name").text_content() == PAYLOADS[0], "admin: data-name não voltou intacto"
            assert page.locator("#du-email").text_content() == EVIL_EMAIL, "admin: data-email não voltou intacto"
            assert_safe(page, "admin: confirmação de exclusão", "#m-delete-user")
            page.evaluate("closeModal('m-delete-user')")
            still_there = sql(f"SELECT COUNT(*) FROM users WHERE id = {attackers[0]}")
            assert still_there == "1", "admin: o usuário foi excluído sem confirmação"

            page.evaluate("switchAdminTab('monitoring'); loadAdminMonitoring()")
            assert_safe(page, "admin: salas no monitoramento", "#mon-rooms-list")
            assert_safe(page, "admin: campeonatos no monitoramento", "#mon-tournaments-list")
            assert_safe(page, "admin: partidas no monitoramento", "#mon-matches-list")

            assert not dialogs, f"diálogos abertos por script: {dialogs}"
            assert page.evaluate("window.__xss ?? null") is None
            relevant = [error for error in errors if "__xss" in error]
            assert not relevant, f"erros de script ligados à carga maliciosa: {relevant}"
            # Controle negativo: o mesmo verificador precisa acusar um innerHTML sem escape.
            control = context.new_page()
            control.goto(BASE, wait_until="domcontentloaded")
            control.evaluate("(html) => { const el = document.createElement('div'); el.id = 'xss-control'; el.innerHTML = html; document.body.appendChild(el); }", PAYLOADS[0] + PAYLOADS[1])
            control.wait_for_timeout(300)
            caught = control.evaluate(SCAN, "#xss-control")
            assert caught["bad"] and caught["xss"] is not None, f"controle negativo não detectou a injeção: {caught}"
            control.close()
            print("ok  controle negativo detecta innerHTML sem escape", flush=True)
            print(json.dumps({"ok": True, "run": RUN, "checks": 14, "pageErrors": len(errors)}), flush=True)
        finally:
            browser.close()


if __name__ == "__main__":
    main()
