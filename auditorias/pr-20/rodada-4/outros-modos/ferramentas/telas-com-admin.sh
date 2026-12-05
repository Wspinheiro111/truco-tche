#!/bin/bash
# uso (dentro de rodar-roteiro.sh): telas-com-admin.sh <banco>
# Cadastra uma conta pela tela de cadastro do próprio app, promove-a a admin no banco descartável e roda e2e-telas-v10.py.
DB=$1
EMAIL="admin-$(date +%s)@test.local"; PASS="senha-forte-123"
python3 - "$EMAIL" "$PASS" <<'PY'
import os, sys
from playwright.sync_api import sync_playwright
email, pw = sys.argv[1], sys.argv[2]
base = os.environ["BASE_URL"]
with sync_playwright() as p:
    b = p.chromium.launch(executable_path=os.environ["CHROMIUM_PATH"])
    ctx = b.new_context(viewport={"width": 1280, "height": 800}, extra_http_headers={"X-Forwarded-Proto": "https"})
    page = ctx.new_page(); page.set_default_timeout(20000)
    page.route("https://fonts.**", lambda r: r.abort())
    page.goto(base, wait_until="domcontentloaded")
    page.wait_for_function("typeof closeModal === 'function' && typeof show === 'function'")
    page.evaluate("localStorage.setItem('truco_ob_done','1')")
    page.evaluate("window.openAuth && window.openAuth('register')") if False else None
    page.locator("#home").get_by_role("button", name="Criar conta", exact=True).first.click()
    form = page.locator("#la-register")
    form.locator("#rg-name").fill("Admin Teste"); form.locator("#rg-email").fill(email)
    form.locator("#rg-password").fill(pw); form.locator("#rg-password-confirm").fill(pw); form.locator("#rg-submit").click()
    page.wait_for_function("window.localUser?.id && window.sioAuthenticated")
    b.close()
print("conta criada", email)
PY
docker exec truco-mysql mysql -uroot -proot -e "UPDATE $DB.users SET role='admin' WHERE email='$EMAIL'; SELECT row_count() AS promovidos;" 2>/dev/null
ADMIN_EMAIL="$EMAIL" ADMIN_PASSWORD="$PASS" python3 ${TELAS_SCRIPT:-/home/claude/truco-tche/scripts/e2e-telas-v10.py}
