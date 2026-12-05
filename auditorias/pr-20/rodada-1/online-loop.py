"""Repete só o passo online 1v1 do e2e-acesso-1v1.py, N vezes, contra BASE_URL."""
import importlib.util, os, sys, uuid
from playwright.sync_api import sync_playwright
repo, n = sys.argv[1], int(sys.argv[2])
spec = importlib.util.spec_from_file_location("acesso", f"{repo}/scripts/e2e-acesso-1v1.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
ok = fail = 0
with sync_playwright() as p:
    browser = p.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH"))
    for i in range(n):
        contexts, errors = [], set()
        try:
            mod.check_online_1v1(browser, contexts, errors)
            ok += 1
        except Exception as e:
            fail += 1
            print("falhou:", str(e).splitlines()[0][:200], flush=True)
        for c in contexts:
            try: c.close()
            except Exception: pass
    browser.close()
print(f"{os.getenv('BASE_URL')}: {ok} passou, {fail} falhou", flush=True)
