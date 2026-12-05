"""Para cada ação da Home (cada `onclick` distinto dentro de #home), clica e anota para onde a tela vai:
a tela ativa (`.scr.on`) e os modais abertos (`[id^="m-"]` sem `.hidden`). Roda como visitante e como
jogador com conta, em tela de celular (393×852, onde o menu fica embaixo) e de computador (1280×800).
Serve para comparar a Home da `main` com a Home do PR #20 função por função: o layout é outro, o destino de
cada função não pode ser.

Uso: BASE_URL=http://localhost:3000 python3 atalhos-da-home.py SAIDA.json   (servidor local com banco descartável)
CHROMIUM_PATH opcional. BROWSER=chromium (padrão) | firefox | webkit: o mesmo roteiro nos três motores, para comparar
o destino de cada função entre navegadores (Firefox e WebKit vêm da imagem oficial do Playwright; ver ../navegadores). Não clica no que sai do site (links externos) nem no que pede confirmação nativa."""
import json
import os
import re
import sys
import uuid

from playwright.sync_api import sync_playwright

BASE = os.environ.get("BASE_URL", "http://localhost:3000").rstrip("/")
TIMEOUT = 15_000
BROWSER = os.environ.get("BROWSER", "chromium")
_ips = iter(range(1, 1 << 24))


def next_ip():
    """Um endereço de cliente novo a cada página: o servidor limita cadastros por IP (30 por hora, `registerPerIp`) e
    este roteiro cadastra uma conta por ação clicada. O servidor confia no X-Forwarded-For como um proxy de produção
    (TRUSTED_PROXY_HOPS=1); o código do produto é o mesmo, só o endereço de origem varia."""
    n = next(_ips)
    return f"10.{(n >> 16) & 255}.{(n >> 8) & 255}.{n & 255}"
VIEWPORTS = {"celular": {"width": 393, "height": 852}, "computador": {"width": 1280, "height": 800}}

LIST_ACTIONS = """() => [...document.querySelectorAll('#home [onclick]')].map((el, i) => ({
    i, onclick: el.getAttribute('onclick').replace(/\\s+/g, ' ').trim(),
    label: (el.getAttribute('aria-label') || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 60),
    visible: !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length) && getComputedStyle(el).visibility !== 'hidden',
    disabled: !!el.disabled}))"""
DESTINATION = """() => ({
    tela: [...document.querySelectorAll('.scr.on')].map(s => s.id),
    modais: [...document.querySelectorAll('[id^="m-"]')].filter(m => !m.classList.contains('hidden') && (m.offsetWidth || m.offsetHeight || m.getClientRects().length)).map(m => m.id).sort(),
    paineis: [...document.querySelectorAll('[id$="-overlay"]')].filter(m => !m.classList.contains('hidden') && (m.offsetWidth || m.offsetHeight || m.getClientRects().length)).map(m => m.id).sort(),
    prefs: Object.fromEntries(Object.keys(localStorage).filter(k => /dark|lang|theme/i.test(k)).sort().map(k => [k, localStorage.getItem(k)])),
    lang: document.documentElement.lang,
    ativo: document.activeElement && (document.activeElement.id || document.activeElement.tagName)})"""


def fresh_page(browser, viewport, user):
    mobile = viewport["width"] < 600
    headers = {"X-Forwarded-For": next_ip()}
    if BROWSER != "webkit":
        # Com este cabeçalho o servidor marca o cookie de sessão como Secure/SameSite=None (como atrás do proxy de
        # produção). Chromium e Firefox aceitam Secure em http://localhost; o WebKit do Playwright recusa, o cadastro
        # "funciona" e o socket volta com "missing JWT cookie". No WebKit o cookie sai sem Secure (SameSite=Lax).
        headers["X-Forwarded-Proto"] = "https"
    options = {"viewport": viewport, "has_touch": mobile, "extra_http_headers": headers}
    if BROWSER != "firefox":  # o Playwright não aceita is_mobile no Firefox
        options["is_mobile"] = mobile
    context = browser.new_context(**options)
    page = context.new_page()
    page.set_default_timeout(TIMEOUT)
    page.route("https://fonts.**", lambda route: route.abort())
    page.on("dialog", lambda dialog: dialog.dismiss())
    page.goto(BASE, wait_until="domcontentloaded")
    page.wait_for_function("typeof closeModal === 'function' && typeof show === 'function'")
    page.evaluate("localStorage.setItem('truco_ob_done', '1')")
    if user:
        page.locator("#home").get_by_role("button", name="Criar conta", exact=True).click()
        form = page.locator("#la-register")
        form.locator("#rg-name").fill("Atalhos")
        form.locator("#rg-email").fill(f"{uuid.uuid4().hex}@test.local")
        form.locator("#rg-password").fill("senha-forte-123")
        form.locator("#rg-password-confirm").fill("senha-forte-123")
        form.locator("#rg-submit").click()
        page.wait_for_function("window.localUser?.id && window.sioAuthenticated")
        page.evaluate("closeModal('m-auth'); show('home')")
    return context, page


def main():
    out_path = sys.argv[1]
    result = {"base": BASE, "navegador": BROWSER, "execucoes": {}}
    with sync_playwright() as playwright:
        launch = {"executable_path": os.getenv("CHROMIUM_PATH")} if BROWSER == "chromium" and os.getenv("CHROMIUM_PATH") else {}
        browser = getattr(playwright, BROWSER).launch(**launch)
        for who in ("visitante", "jogador"):
            for vp_name, viewport in VIEWPORTS.items():
                context, page = fresh_page(browser, viewport, who == "jogador")
                actions = page.evaluate(LIST_ACTIONS)
                seen, rows = set(), []
                for action in actions:
                    key = action["onclick"]
                    if key in seen:
                        continue
                    seen.add(key)
                    row = {"onclick": key, "rotulo": action["label"], "visivel": action["visible"]}
                    if re.search(r"window\.open|location\.|href", key) or not action["visible"] or action["disabled"]:
                        row["destino"] = None
                        row["motivo"] = "não clicado: " + ("invisível" if not action["visible"] else "desativado" if action["disabled"] else "sai do site")
                        rows.append(row)
                        continue
                    context.close()
                    context, page = fresh_page(browser, viewport, who == "jogador")
                    elements = page.query_selector_all("#home [onclick]")
                    candidates = [el for el in elements if re.sub(r"\s+", " ", (el.get_attribute("onclick") or "")).strip() == key]
                    shown = [el for el in candidates if el.is_visible()]
                    if not shown:
                        row["destino"] = None
                        row["motivo"] = "não clicado: sem elemento visível depois de recarregar"
                        rows.append(row)
                        continue
                    try:
                        shown[0].scroll_into_view_if_needed(timeout=3000)
                        shown[0].click(timeout=5000)
                        page.wait_for_timeout(350)
                        row["destino"] = page.evaluate(DESTINATION)
                    except Exception as exc:
                        row["destino"] = None
                        row["motivo"] = "erro ao clicar: " + str(exc).splitlines()[0][:120]
                    rows.append(row)
                context.close()
                result["execucoes"][f"{who}/{vp_name}"] = rows
                print(f"{who}/{vp_name}: {len(rows)} ações distintas, {sum(1 for r in rows if r.get('destino') is not None)} clicadas", flush=True)
        browser.close()
    with open(out_path, "w", encoding="utf-8") as handle:
        json.dump(result, handle, ensure_ascii=False, indent=1)


if __name__ == "__main__":
    main()
