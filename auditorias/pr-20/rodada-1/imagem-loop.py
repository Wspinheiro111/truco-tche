"""Repete só o passo da carta sem imagem do e2e-acesso-1v1.py, N vezes, contra BASE_URL."""
import importlib.util, os, sys
from playwright.sync_api import sync_playwright
repo = sys.argv[1]
n = int(sys.argv[2])
spec = importlib.util.spec_from_file_location("acesso", f"{repo}/scripts/e2e-acesso-1v1.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
ok = fail = 0
with sync_playwright() as p:
    browser = p.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"))
    for i in range(n):
        contexts, errors = [], set()
        try:
            mod.check_card_image_fallback(browser, contexts, errors)
            ok += 1
        except Exception as e:
            fail += 1
            print("falhou:", str(e).splitlines()[0][:120], flush=True)
        for c in contexts:
            c.close()
    browser.close()
print(f"{os.getenv('BASE_URL')}: {ok} passou, {fail} falhou", flush=True)
