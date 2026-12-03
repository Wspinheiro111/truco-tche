# Tab e Shift+Tab na Home em WebKitGTK (selenium + WebKitWebDriver, sob xvfb). Uso: xvfb-run -a python3 webkit-teclado.py <porta> <saida.json>
import json, os, subprocess, sys, time
from selenium import webdriver
from selenium.webdriver.common.keys import Keys
from selenium.webdriver.common.action_chains import ActionChains
from selenium.webdriver.webkitgtk.options import Options
from selenium.webdriver.webkitgtk.service import Service

port = sys.argv[1] if len(sys.argv) > 1 else '3100'
out = sys.argv[2] if len(sys.argv) > 2 else 'out/webkit-teclado.json'
NOW = int(time.time() * 1000)
P = {"name": "Peão", "xp": 2150, "wins": 23, "losses": 14, "games": 37, "coins": 1250, "streak": 4, "bestStreak": 6, "unlocked": ["gauchao", "prenda"], "charStats": {}}
HIST = [{"ts": NOW - 3600000, "charName": "Gauchão", "charAv": "🤠", "score": "12×8", "result": "win", "duration": 412}]
WIDTHS = [(320, 640), (390, 844), (768, 1024), (1023, 800), (1024, 768), (1366, 768), (1920, 1080), (390, 844), (1366, 768)]
RANK_M = dict(pilas=0, auth=1, modes=2, rooms=3, copa=4, last=5, train=6, tiles=7, nav=8)
RANK_D = dict(nav=0, pilas=1, auth=2, tiles=3, modes=4, rooms=5, copa=6, last=7, train=8)

JS_PROBE = r"""
const home = document.getElementById('home');
const pathOf = el => { const parts = []; for (let e = el; e && e.id !== 'home'; e = e.parentElement) { const i = e.parentElement ? [...e.parentElement.children].indexOf(e) : 0; parts.unshift(e.tagName.toLowerCase() + (e.id ? '#' + e.id : '') + ':' + i); } return parts.join('>'); };
const groupOf = el => el.closest('.hm-nav') ? 'nav' : el.closest('.hm-pills') ? 'pilas' : el.closest('#home-auth-cta, #home-auth-logged') ? 'auth' : el.closest('.hm-modes') ? 'modes' : el.closest('#home-active-rooms') ? 'rooms' : el.closest('.hm-copa') ? 'copa' : el.closest('#hm-last') ? 'last' : el.closest('.hm-train') ? 'train' : el.closest('.hm-more') ? 'tiles' : 'outro';
const visible = el => { for (let e = el; e && e !== document.documentElement; e = e.parentElement) { const st = getComputedStyle(e); if (st.display === 'none' || st.visibility === 'hidden') return false; } return el.getClientRects().length > 0; };
const label = el => (el.id ? '#' + el.id : (el.getAttribute('aria-label') || el.textContent || el.tagName).trim().replace(/\s+/g, ' ').slice(0, 24));
const mode = arguments[0];
if (mode === 'all') return [...home.querySelectorAll('button, select, a[href], input, textarea, [tabindex]')].filter(e => !e.disabled && e.getAttribute('tabindex') !== '-1' && visible(e)).map(e => ({ k: pathOf(e), g: groupOf(e), t: label(e) }));
const a = document.activeElement;
if (!a || a === document.body || !a.closest('#home')) return { out: true };
const r = a.getBoundingClientRect(); const nav = document.querySelector('#home .hm-nav'); const nr = nav.getBoundingClientRect();
const navShown = nr.height > 0 && getComputedStyle(nav).position !== 'static'; const inNav = !!a.closest('.hm-nav');
const ox = Math.min(r.right, nr.right) - Math.max(r.left, nr.left), oy = Math.min(r.bottom, nr.bottom) - Math.max(r.top, nr.top);
const cs = getComputedStyle(a);
return { k: pathOf(a), g: groupOf(a), t: label(a), cx: Math.round(r.left), cy: Math.round(r.top + home.scrollTop),
  offscreen: r.top < -1 || r.bottom > innerHeight + 1 || r.left < -1 || r.right > innerWidth + 1,
  obscured: navShown && !inNav && ox > 1 && oy > 1 ? Math.round(oy) : 0,
  outline: cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) >= 1, hasFocus: document.hasFocus() };
"""

opts = Options()
opts.binary_location = '/usr/lib/x86_64-linux-gnu/webkit2gtk-4.1/MiniBrowser'
opts.add_argument('--automation')
opts.set_capability('webkitgtk:browserOptions', {'binary': '/usr/lib/x86_64-linux-gnu/webkit2gtk-4.1/MiniBrowser', 'args': ['--automation']})
driver = webdriver.WebKitGTK(options=opts, service=Service(executable_path='/usr/bin/WebKitWebDriver'))
report = {'engine': driver.capabilities.get('browserName'), 'version': driver.capabilities.get('browserVersion'), 'estados': []}
try:
    driver.get(f'http://localhost:{port}/')
    report['userAgent'] = driver.execute_script('return navigator.userAgent')
    report['semGerenciadorDeJanelas'] = 'Xvfb; ponteiro movido para dentro da janela com xdotool para a janela ter foco do sistema'
    report['suportaReadingFlow'] = driver.execute_script("return CSS.supports('reading-flow','grid-rows')")
    for nome, with_history in (('visitante-sem-historico', False), ('visitante-com-historico', True)):
        driver.get(f'http://localhost:{port}/')
        driver.execute_script('localStorage.clear()')
        if with_history:
            driver.execute_script('localStorage.setItem("truco_P5", arguments[0]); localStorage.setItem("truco_hist", arguments[1]);', json.dumps(P), json.dumps(HIST))
        driver.get(f'http://localhost:{port}/')
        for _ in range(60):
            if driver.execute_script("return typeof window.saveLocalUser === 'function' && !!document.getElementById('home')"): break
            time.sleep(0.5)
        time.sleep(1.0)
        estado = {'estado': nome, 'larguras': []}
        for w, h in WIDTHS:
            driver.set_window_size(w, h); time.sleep(0.4)
            subprocess.run(['xdotool', 'mousemove', '60', '60'], env=os.environ, check=False); time.sleep(0.3)
            iw = driver.execute_script('return innerWidth')
            desktop = iw >= 1024
            rank = RANK_D if desktop else RANK_M
            allf = driver.execute_script(JS_PROBE, 'all')
            driver.execute_script("""document.getElementById('__start')?.remove(); const b=document.createElement('button'); b.id='__start'; b.textContent='start'; b.style.cssText='position:fixed;left:-9999px;top:0'; document.body.prepend(b); document.getElementById('home').scrollTop=0; window.scrollTo(0,0); b.focus();""")
            stops = []
            for _ in range(len(allf) + 3):
                ActionChains(driver).send_keys(Keys.TAB).perform()
                f = driver.execute_script(JS_PROBE, 'one')
                if f.get('out'): break
                stops.append(f)
            problems = []
            ranks = [rank[s['g']] for s in stops]
            if any(ranks[i] < ranks[i - 1] for i in range(1, len(ranks))): problems.append('ordem por grupo')
            seen = [s['k'] for s in stops]; want = [s['k'] for s in allf]
            if sorted(seen) != sorted(want): problems.append(f'cobertura: visitou {len(seen)}, existem {len(want)}')
            flow = [s for s in stops if s['g'] != 'nav']; jumps = []
            for i in range(1, len(flow)):
                if flow[i]['cy'] < flow[i - 1]['cy'] - 6: jumps.append(flow[i]['cx'] > flow[i - 1]['cx'] + 40)
            if (not all(jumps)) or len(jumps) > (2 if desktop else 0): problems.append(f'contra a leitura da tela: saltos {jumps}')
            if any(s['offscreen'] for s in stops): problems.append('fora da tela: ' + ','.join(s['t'] for s in stops if s['offscreen'])[:80])
            if any(s['obscured'] for s in stops): problems.append('escondido pela barra: ' + ','.join(s['t'] for s in stops if s['obscured'])[:80])
            noo = [s['t'] for s in stops if not s['outline']]
            semFoco = [s['t'] for s in stops if not s['hasFocus']]
            if semFoco: problems.append('janela sem foco do sistema (medição inválida): ' + ','.join(semFoco)[:60])
            if noo: problems.append('sem contorno de foco: ' + ','.join(noo)[:80])
            # Shift+Tab desde o último
            if stops:
                driver.execute_script("""const k=arguments[0]; const home=document.getElementById('home'); const pathOf = el => { const parts = []; for (let e = el; e && e.id !== 'home'; e = e.parentElement) { const i = e.parentElement ? [...e.parentElement.children].indexOf(e) : 0; parts.unshift(e.tagName.toLowerCase() + (e.id ? '#' + e.id : '') + ':' + i); } return parts.join('>'); }; const el=[...home.querySelectorAll('button, select, a[href], input, textarea, [tabindex]')].find(e=>pathOf(e)===k); if(el) el.focus();""", stops[-1]['k'])
                back = []
                for _ in range(len(stops) - 1):
                    ActionChains(driver).key_down(Keys.SHIFT).send_keys(Keys.TAB).key_up(Keys.SHIFT).perform()
                    f = driver.execute_script(JS_PROBE, 'one')
                    if f.get('out'): break
                    back.append(f['k'])
                if back != seen[:-1][::-1]: problems.append('Shift+Tab não é o inverso do Tab')
            doc = driver.execute_script("""document.getElementById('__start')?.remove(); return {pos: [...document.querySelectorAll('[tabindex]')].filter(e=>Number(e.getAttribute('tabindex'))>0).length, ids: (()=>{const i=[...document.querySelectorAll('[id]')].map(e=>e.id); return i.filter((x,n)=>i.indexOf(x)!==n).length})(), navs: document.querySelectorAll('.hm-nav').length, btns: document.querySelectorAll('.hm-nav button').length};""")
            if doc['pos'] or doc['ids'] or doc['navs'] != 1 or doc['btns'] != 4: problems.append(f'estrutura {doc}')
            estado['larguras'].append({'pedida': w, 'innerWidth': iw, 'paradas': len(stops), 'saltos': len(jumps), 'seq': [s['g'] + ':' + s['t'] for s in stops], 'problemas': problems})
            print(nome, w, '->', iw, 'paradas', len(stops), 'ok' if not problems else problems, flush=True)
        report['estados'].append(estado)
finally:
    driver.quit()
json.dump(report, open(out, 'w'), ensure_ascii=False, indent=1)
