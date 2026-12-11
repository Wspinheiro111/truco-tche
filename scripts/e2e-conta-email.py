"""Conta com e-mail no Chromium: confirmação, boas-vindas, nova senha, sair de todos os aparelhos.

Use uma aplicação local e um banco descartável. O teste sobe um Resend falso na porta
MOCK_RESEND_PORT (padrão 4010) e lê os e-mails que o servidor "enviou". Suba o servidor com:

  RESEND_API_KEY=re_teste EMAIL_FROM="Truco Meu Galo <nao-responda@trucomeugalo.com.br>" \\
  RESEND_API_URL=http://127.0.0.1:4010/emails PUBLIC_APP_URL=$BASE_URL ...

Execute 'python scripts/e2e-conta-email.py' com BASE_URL (padrão localhost:3000).
CHROMIUM_PATH permite usar um Chromium já instalado. SCREENSHOTS=pasta salva as telas.
"""
import json
import os
import re
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from playwright.sync_api import expect, sync_playwright


BASE = os.environ.get("BASE_URL", "http://localhost:3000").rstrip("/")
MOCK_PORT = int(os.environ.get("MOCK_RESEND_PORT", "4010"))
SHOTS = os.environ.get("SCREENSHOTS")
TIMEOUT = 15_000
SENT = []


class FakeResend(BaseHTTPRequestHandler):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", "0"))) or b"{}")
        assert self.headers.get("Authorization", "").startswith("Bearer "), "sem chave do Resend"
        SENT.append(body)
        payload = json.dumps({"id": f"email-{len(SENT)}"}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, *args):
        pass


def wait_email(to, subject_part, after=0):
    deadline = time.time() + 10
    while time.time() < deadline:
        for mail in SENT[after:]:
            if mail["to"] == [to] and subject_part in mail["subject"]:
                return mail
        time.sleep(0.1)
    raise AssertionError(f"e-mail '{subject_part}' para {to} não chegou: {[m['subject'] for m in SENT]}")


def link_from(mail, param):
    match = re.search(r"https?://\S+?\?" + param + r"=[a-f0-9]{64}", mail["text"])
    assert match, f"link {param} ausente no e-mail: {mail['text']}"
    return match.group(0)


def shot(page, name):
    if SHOTS:
        os.makedirs(SHOTS, exist_ok=True)
        page.locator("#m-auth .la-sheet").screenshot(path=os.path.join(SHOTS, f"{name}.png"))


def new_page(browser, contexts, errors, label, width=393, height=852):
    context = browser.new_context(viewport={"width": width, "height": height}, is_mobile=width < 600,
                                  has_touch=width < 600, device_scale_factor=2 if SHOTS else 1)
    contexts.append(context)
    page = context.new_page()
    page.set_default_timeout(TIMEOUT)
    page.on("pageerror", lambda error: errors.add(f"{label}: {error}"))
    page.route("https://fonts.**", lambda route: route.abort())
    page.goto(BASE, wait_until="domcontentloaded")
    ready(page)
    return page


def ready(page):
    page.wait_for_function("typeof closeModal === 'function' && typeof localRegister === 'function'")


def open_auth(page, screen):
    page.evaluate("closeModal('m-auth')")
    page.locator("#home").get_by_role("button", name=screen, exact=True).click()


def register_ui(page, name, email, password):
    open_auth(page, "Criar conta")
    form = page.locator("#la-register")
    # Mensagens claras antes de chegar ao servidor.
    form.locator("#rg-submit").click()
    expect(form.locator("#rg-error")).to_have_text("Informe seu nome com pelo menos 2 letras.")
    form.locator("#rg-name").fill(name)
    form.locator("#rg-email").fill("sem-arroba")
    form.locator("#rg-submit").click()
    expect(form.locator("#rg-error")).to_contain_text("nome@provedor.com")
    assert form.locator("#rg-email").get_attribute("aria-invalid") == "true"
    form.locator("#rg-email").fill(email)
    form.locator("#rg-password").fill("senha-forte-123")
    form.locator("#rg-password-confirm").fill("senha-diferente")
    form.locator("#rg-submit").click()
    expect(form.locator("#rg-error")).to_contain_text("não estão iguais")
    # Mostrar e esconder a senha.
    eye = form.locator(".la-eye")
    eye.click()
    assert form.locator("#rg-password").get_attribute("type") == "text"
    assert eye.get_attribute("aria-pressed") == "true"
    eye.click()
    form.locator("#rg-password").fill(password)
    form.locator("#rg-password-confirm").fill(password)
    shot(page, "2-cadastro")
    form.locator("#rg-submit").click()
    page.wait_for_function("window.localUser?.id")


def login_ui(page, email, password):
    open_auth(page, "Entrar")
    page.locator("#li-email").fill(email)
    page.locator("#li-password").fill(password)
    page.locator("#li-submit").click()


def main():
    server = ThreadingHTTPServer(("127.0.0.1", MOCK_PORT), FakeResend)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    errors = set()
    contexts = []
    with sync_playwright() as p:
        launch = {"executable_path": os.environ["CHROMIUM_PATH"]} if os.environ.get("CHROMIUM_PATH") else {}
        browser = p.chromium.launch(**launch)
        try:
            run(browser, contexts, errors)
        finally:
            for context in contexts:
                context.close()
            browser.close()
            server.shutdown()
    assert not errors, f"erros de página: {errors}"
    print("conta e e-mail — tudo certo", flush=True)


def run(browser, contexts, errors):
    email = f"{uuid.uuid4().hex[:12]}@test.local"
    page = new_page(browser, contexts, errors, "conta")
    open_auth(page, "Entrar")
    shot(page, "1-entrar")

    # 1. Cadastro: a conta abre, o e-mail de confirmação sai e a conta mostra o aviso.
    register_ui(page, "Peão Teste", email, "senha-forte-123")
    mail = wait_email(email, "Confirme seu e-mail")
    assert "noreply" not in mail["from"] and mail["from"].endswith("<nao-responda@trucomeugalo.com.br>"), mail["from"]
    page.evaluate("openModal('m-auth');laShowScreen('la-logged')")
    expect(page.locator("#la-verify-box")).to_be_visible()
    expect(page.locator("#la-verify-text")).to_contain_text(email)
    expect(page.locator("#la-uc-email-status")).to_have_text("Não confirmado")
    shot(page, "3-conta-aguardando-confirmacao")
    print("conta — cadastro com erros claros, senha visível sob pedido e e-mail de confirmação enviado", flush=True)

    # 2. Reenviar a confirmação: o link antigo deixa de valer.
    before = len(SENT)
    page.locator("#la-verify-resend").click()
    resent = wait_email(email, "Confirme seu e-mail", after=before)
    old_link, new_link = link_from(mail, "verifyEmail"), link_from(resent, "verifyEmail")
    assert old_link != new_link
    page.goto(old_link, wait_until="domcontentloaded")
    ready(page)
    expect(page.locator("#lv-ttl")).to_have_text("Não deu para confirmar")
    expect(page.locator("#lv-error")).to_contain_text("venceu ou já foi usado")
    print("conta — reenvio da confirmação invalida o link anterior", flush=True)

    # 3. Link novo confirma e manda as boas-vindas.
    before = len(SENT)
    page.goto(new_link, wait_until="domcontentloaded")
    ready(page)
    expect(page.locator("#lv-ttl")).to_have_text("E-mail confirmado!")
    assert "verifyEmail" not in page.url, "o token deve sair da barra de endereço"
    shot(page, "4-email-confirmado")
    wait_email(email, "Bem-vindo", after=before)
    page.locator("#lv-continue").click()
    expect(page.locator("#la-uc-email-status")).to_have_text("Confirmado")
    expect(page.locator("#la-verify-box")).to_be_hidden()
    shot(page, "5-conta-confirmada")
    # O mesmo link não serve duas vezes.
    page.goto(new_link, wait_until="domcontentloaded")
    ready(page)
    expect(page.locator("#lv-error")).to_contain_text("venceu ou já foi usado")
    print("conta — link confirma o e-mail, manda boas-vindas e não vale de novo", flush=True)

    # 4. Senha errada: mensagem clara, igual à de um e-mail sem conta (não revela quem tem cadastro).
    other = new_page(browser, contexts, errors, "outro-aparelho")
    login_ui(other, email, "senha-errada-999")
    expect(other.locator("#li-error")).to_contain_text("E-mail ou senha incorretos")
    wrong_text = other.locator("#li-error").inner_text()
    assert "Resta" not in wrong_text and "tentativa" not in wrong_text, wrong_text
    shot(other, "6-senha-errada")
    nobody = other.context.request.post(BASE + "/api/trpc/localAuth.login", headers={"X-Forwarded-For": "198.51.100.251"}, data={
        "json": {"email": f"ninguem-{uuid.uuid4().hex[:8]}@test.local", "password": "senha-errada-999"}})
    assert nobody.status == 401 and wrong_text.split(" Se sua")[0] in nobody.text(), nobody.text()[:200]
    other.locator("#li-password").fill("senha-forte-123")
    other.locator("#li-submit").click()
    other.wait_for_function("window.localUser?.id && window.sioAuthenticated")
    print("conta — senha errada responde igual a e-mail sem conta, e a senha certa entra no segundo aparelho", flush=True)

    # 5. Nova senha pelo e-mail: entra com a senha nova e o outro aparelho sai.
    third = new_page(browser, contexts, errors, "recuperacao")
    open_auth(third, "Entrar")
    third.locator("#li-email").fill(email)
    third.get_by_role("button", name="Esqueci minha senha").click()
    expect(third.locator("#fp-email")).to_have_value(email)
    before = len(SENT)
    third.locator("#fp-request").click()
    expect(third.locator("#fp-notice")).to_contain_text("Se este e-mail tiver uma conta")
    reset_mail = wait_email(email, "Redefinir sua senha", after=before)
    third.goto(link_from(reset_mail, "resetToken"), wait_until="domcontentloaded")
    ready(third)
    expect(third.locator("#la-forgot-step2")).to_be_visible()
    shot(third, "7-nova-senha")
    third.locator("#fp-password").fill("senha-nova-456")
    third.locator("#fp-password-confirm").fill("senha-nova-456")
    third.locator("#fp-submit").click()
    third.wait_for_function("window.localUser?.id")
    expect(third.locator("#la-logged")).to_be_visible()
    other.reload(wait_until="domcontentloaded")
    ready(other)
    other.wait_for_function("window.localUser === null || window.localUser === undefined")
    page.reload(wait_until="domcontentloaded")
    ready(page)
    page.wait_for_function("!window.localUser")
    login_ui(page, email, "senha-forte-123")
    expect(page.locator("#li-error")).to_contain_text("E-mail ou senha incorretos")
    page.locator("#li-password").fill("senha-nova-456")
    page.locator("#li-submit").click()
    page.wait_for_function("window.localUser?.id && window.sioAuthenticated")
    print("conta — nova senha pelo e-mail derruba as outras sessões e a senha antiga para de valer", flush=True)

    # 6. Sair de todos os aparelhos: este e o outro saem, inclusive o tempo real.
    third.wait_for_function("window.sioAuthenticated")
    page.evaluate("openModal('m-auth');laShowScreen('la-logged')")
    shot(page, "8-conta-sair-de-todos")
    page.once("dialog", lambda dialog: dialog.accept())
    page.locator("#la-logout-all").click()
    expect(page.locator("#la-login-info")).to_contain_text("saiu de todos os aparelhos")
    assert page.evaluate("!window.localUser")
    third.wait_for_function("!window.sio || !window.sio.connected || !window.sioAuthenticated", timeout=10_000)
    third.reload(wait_until="domcontentloaded")
    ready(third)
    third.wait_for_function("!window.localUser")
    print("conta — sair de todos os aparelhos encerra esta sessão, a outra e a conexão em tempo real", flush=True)

    # 7. O cadastro antigo com PIN não existe mais.
    response = page.context.request.post(BASE + "/api/trpc/localAuth.register", data={
        "json": {"name": "Teste PIN", "email": f"{uuid.uuid4().hex[:12]}@test.local", "pin": "482913"}})
    assert response.status == 400, f"cadastro com PIN deveria ser recusado: HTTP {response.status}"
    print("conta — cadastro com PIN é recusado", flush=True)

    # 8. Limite por IP: muitas senhas erradas da mesma rede, em contas diferentes.
    headers = {"X-Forwarded-For": f"198.51.100.{int(time.time()) % 250}"}
    for i in range(20):
        r = page.context.request.post(BASE + "/api/trpc/localAuth.login", headers=headers, data={
            "json": {"email": f"ninguem{i}@test.local", "password": "qualquer-senha"}})
        assert r.status == 401, f"tentativa {i}: HTTP {r.status}"
    r = page.context.request.post(BASE + "/api/trpc/localAuth.login", headers=headers, data={
        "json": {"email": email, "password": "senha-nova-456"}})
    assert r.status == 429 and "desta rede" in r.text(), f"esperava 429: HTTP {r.status} {r.text()[:200]}"
    print("conta — o IP é bloqueado depois de 20 senhas erradas, mesmo em contas diferentes", flush=True)

    # 9. O mesmo e-mail trava na 6ª senha errada, de qualquer rede, com ou sem conta, com a mesma mensagem.
    def lock_message(target):
        for i in range(5):
            r = page.context.request.post(BASE + "/api/trpc/localAuth.login", headers={"X-Forwarded-For": f"192.0.2.{10 + i}"}, data={
                "json": {"email": target, "password": "senha-errada"}})
            assert r.status == 401, f"tentativa {i}: HTTP {r.status}"
        r = page.context.request.post(BASE + "/api/trpc/localAuth.login", headers={"X-Forwarded-For": "192.0.2.40"}, data={
            "json": {"email": target, "password": "senha-errada"}})
        assert r.status == 429, f"esperava 429: HTTP {r.status}"
        return re.sub(r"\d+ minutos?", "N minutos", r.json()["error"]["json"]["message"])
    # Conta nova: as senhas erradas dos passos anteriores continuam contando na janela
    # de 15 minutos (o login certo e a nova senha não zeram mais o contador).
    locked_email = f"trava-{uuid.uuid4().hex[:8]}@test.local"
    created = page.context.request.post(BASE + "/api/trpc/localAuth.register", data={
        "json": {"name": "Teste Trava", "email": locked_email, "password": "senha-forte-789"}})
    assert created.status == 200, f"cadastro para o passo 9: HTTP {created.status}"
    with_account = lock_message(locked_email)
    without_account = lock_message(f"ninguem-{uuid.uuid4().hex[:8]}@test.local")
    assert with_account == without_account, (with_account, without_account)
    print("conta — o e-mail trava na 6ª senha errada, com ou sem conta, com a mesma mensagem", flush=True)

    # 10. Login externo com e-mail de conta que não pode ser ligada: a tela de entrar explica.
    page.goto(BASE + "/?conta=entre-com-senha", wait_until="domcontentloaded")
    ready(page)
    expect(page.locator("#la-login")).to_be_visible()
    expect(page.locator("body")).to_contain_text("Este e-mail já tem conta no Truco Meu Galo")
    expect(page.locator("body")).to_contain_text("vincule depois em Conta")
    assert "conta=" not in page.url
    print("conta — volta do login externo sem vínculo mostra a tela de entrar com o aviso", flush=True)

    # 11. Conta do tempo do PIN (só com MYSQL_E2E_URL, que semeia a conta no banco local):
    # o PIN entra uma vez e leva direto à tela de criar a senha nova, sem e-mail.
    mysql_url = os.environ.get("MYSQL_E2E_URL")
    if mysql_url:
        import subprocess
        pin_email = f"pin-{uuid.uuid4().hex[:8]}@test.local"
        seed = (
            "const mysql=require('mysql2/promise');const bcrypt=require('bcryptjs');"
            "(async()=>{const c=await mysql.createConnection(process.argv[1]);"
            "await c.execute(\"INSERT INTO users (openId,name,email,pinHash,loginMethod) VALUES (?,?,?,?, 'local')\","
            "['local:'+process.argv[2],'Peão do PIN',process.argv[2],bcrypt.hashSync('482913',4)]);await c.end();})()"
        )
        subprocess.run(["node", "-e", seed, mysql_url, pin_email], check=True)
        page = new_page(browser, contexts, errors, "pin")
        login_ui(page, pin_email, "482913")
        expect(page.locator("#la-forgot-step2")).to_be_visible()
        expect(page.locator("#fp-instructions")).to_contain_text("PIN antigo")
        assert page.evaluate("!window.localUser"), "o PIN não pode abrir sessão"
        page.locator("#fp-password").fill("senha-depois-do-pin")
        page.locator("#fp-password-confirm").fill("senha-depois-do-pin")
        shot(page, "10-troca-do-pin")
        page.locator("#fp-submit").click()
        page.wait_for_function("window.localUser?.id")
        r = page.context.request.post(BASE + "/api/trpc/localAuth.login", headers={"X-Forwarded-For": "192.0.2.77"}, data={
            "json": {"email": pin_email, "password": "482913"}})
        assert r.status == 401, f"o PIN não deveria entrar de novo: HTTP {r.status}"
        print("conta — o PIN antigo entra uma vez, leva à senha nova sem e-mail e depois deixa de valer", flush=True)

    # Telas no computador, para conferir o layout largo.
    if SHOTS:
        wide = new_page(browser, contexts, errors, "desktop", width=1280, height=900)
        open_auth(wide, "Entrar")
        shot(wide, "9-entrar-desktop")


if __name__ == "__main__":
    main()
