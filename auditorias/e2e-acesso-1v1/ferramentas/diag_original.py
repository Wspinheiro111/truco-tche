"""Diagnóstico: roda UM passo ("1v1") do scripts/e2e-acesso-1v1.py ORIGINAL (o da main, sem as esperas novas)
com o gravador de voo do script novo ligado, só para ver como as falhas antigas acontecem.
O script original não é editado: este arquivo o importa, troca new_page/ready por versões que
ligam o gravador (que só observa) e, quando o passo falha, grava o registro de cada página.
Uso: BASE_URL=... DIAG_DIR=... python3 diag_original.py <script-original.py> <script-novo.py>"""
import importlib.util, json, os, sys, time

orig_path, novo_path = sys.argv[1:3]


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


orig = load("orig", orig_path)
novo = load("novo", novo_path)
PAGES = []


def new_page(browser, contexts, errors, label):
    context = browser.new_context(viewport={"width": 393, "height": 852}, is_mobile=True, has_touch=True,
                                  extra_http_headers={"X-Forwarded-Proto": "https"})
    contexts.append(context)
    context.add_init_script(novo.RECORDER_INIT)
    page = context.new_page()
    page.set_default_timeout(orig.TIMEOUT)
    page.on("pageerror", lambda error: errors.add(f"{label}: {error} {(error.stack or '').splitlines()[1:3]}"))
    page.route("https://fonts.**", lambda route: route.abort())
    page.goto(orig.BASE, wait_until="domcontentloaded")
    orig.ready(page)
    if label.startswith("1v1"):
        PAGES.append(page)
    return page


_ready = orig.ready


def ready(page):
    _ready(page)
    page.evaluate(novo.RECORDER_WRAP)


# Recarregar apaga a memória da página: grava antes, como o script novo faz.
_Page_reload = None


def patched_reload(page, **kw):
    page.evaluate("window.__rec && window.__rec.flush()")
    return page.__class__.reload(page, **kw)


orig.new_page, orig.ready = new_page, ready
from playwright.sync_api import sync_playwright

with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"))
    contexts, errors = [], set()
    ok, msg = True, ""
    t0 = time.time()
    try:
        # grava o que a página viu antes de cada recarga do teste
        import playwright.sync_api._generated as gen
        original_reload = gen.Page.reload

        def reload_with_flush(self, **kw):
            try:
                self.evaluate("window.__rec && window.__rec.flush()")
            except Exception:
                pass
            return original_reload(self, **kw)

        gen.Page.reload = reload_with_flush
        orig.check_online_1v1(browser, contexts, errors)
        assert not errors, "Exceções JavaScript: " + "; ".join(sorted(errors))
    except Exception as exc:
        ok, msg = False, str(exc)[:1500]
        dump = novo.collect(PAGES, exc)
        path = novo.save_dump(dump, "falha-original")
        print(f"online 1×1 — FALHOU: {msg} [leitura do registro: {novo.explain(dump)}] [registro: {path}]", flush=True)
    finally:
        for c in contexts:
            c.close()
        browser.close()
    if ok:
        print("online 1×1 — passou", flush=True)
    raise SystemExit(0 if ok else 1)
