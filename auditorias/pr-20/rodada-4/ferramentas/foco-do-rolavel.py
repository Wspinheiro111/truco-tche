"""Pergunta única: em que o primeiro Tab da Home cai, e o `#home` (a tela que rola) entra na sequência de Tab?
Roda igual na `main` (Home antiga) e no PR #20 (Home nova), no navegador escolhido (BROWSER=firefox|webkit|chromium),
para separar o que é comportamento do navegador com área rolável do que a Home nova introduziu.
Uso: BROWSER=firefox python3 foco-do-rolavel.py <porta> <saida.json>"""
import json, os, sys
from playwright.sync_api import sync_playwright

port = sys.argv[1]
out = sys.argv[2]
BROWSER = os.environ.get('BROWSER', 'firefox')
HOST = os.environ.get('HOST', 'localhost')
VIEWPORTS = [(320, 640), (390, 844), (768, 1024), (1024, 768), (1366, 768)]

DESCRIBE = """() => {
  const a = document.activeElement;
  if (!a || a === document.body) return {tag: 'BODY'};
  const h = document.getElementById('home');
  const cs = getComputedStyle(a);
  return {tag: a.tagName, id: a.id || null, classe: (a.className && a.className.baseVal === undefined ? a.className : '') || null,
          texto: (a.getAttribute('aria-label') || a.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 30),
          eHome: a === h, dentroDaHome: !!(h && h.contains(a)), tabindex: a.getAttribute('tabindex'),
          rola: a.scrollHeight > a.clientHeight + 1 && /(auto|scroll)/.test(cs.overflowY)};
}"""

report = {'navegador': BROWSER, 'larguras': []}
with sync_playwright() as pw:
    browser = getattr(pw, BROWSER).launch(**({'executable_path': os.environ['CHROMIUM_PATH']} if BROWSER == 'chromium' and os.environ.get('CHROMIUM_PATH') else {}))
    report['versao'] = browser.version
    for w, h in VIEWPORTS:
        ctx = browser.new_context(viewport={'width': w, 'height': h}, extra_http_headers={'X-Forwarded-Proto': 'https'})
        page = ctx.new_page()
        page.set_default_timeout(20000)
        page.route('https://fonts.**', lambda route: route.abort())
        page.goto(f'http://{HOST}:{port}/', wait_until='domcontentloaded')
        page.evaluate("localStorage.clear(); localStorage.setItem('truco_ob_done','1')")
        page.goto(f'http://{HOST}:{port}/', wait_until='domcontentloaded')
        page.wait_for_function("typeof window.saveLocalUser === 'function' && !!document.getElementById('home')")
        page.wait_for_timeout(1000)
        page.evaluate("() => { document.activeElement && document.activeElement.blur && document.activeElement.blur(); window.scrollTo(0, 0); }")
        stops = []
        for _ in range(60):
            page.keyboard.press('Tab')
            d = page.evaluate(DESCRIBE)
            stops.append(d)
            if d.get('tag') == 'BODY' and len(stops) > 1:
                break
        home = page.evaluate("() => { const h = document.getElementById('home'); const cs = getComputedStyle(h); return {overflowY: cs.overflowY, rola: h.scrollHeight > h.clientHeight + 1, tabindex: h.getAttribute('tabindex'), position: cs.position}; }")
        report['larguras'].append({'largura': w, 'altura': h, 'home': home, 'homeNaSequencia': sum(1 for s in stops if s.get('eHome')), 'paradas': len(stops), 'primeiras': stops[:4]})
        print(BROWSER, w, 'x', h, '#home rola' if home['rola'] else '#home não rola', '| #home na sequência de Tab:', report['larguras'][-1]['homeNaSequencia'], '| paradas', len(stops), '| primeira:', stops[0].get('tag'), stops[0].get('id') or stops[0].get('texto'), flush=True)
        ctx.close()
    browser.close()
os.makedirs(os.path.dirname(out) or '.', exist_ok=True)
json.dump(report, open(out, 'w'), ensure_ascii=False, indent=1)
