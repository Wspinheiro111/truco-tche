"""Tab e Shift+Tab na Home e medidas de layout em Firefox e WebKit do Playwright (ou Chromium, como controle).
Port de rodada-2/ferramentas/webkit-teclado.py (que usava Selenium + WebKitGTK) para o Playwright, para rodar dentro da
imagem oficial `mcr.microsoft.com/playwright/python`, que traz Firefox e WebKit. A sonda de foco (JS_PROBE) e os critérios
são os mesmos da rodada 2; a diferença é só o motor que dirige o navegador.

Uso: BROWSER=firefox|webkit|chromium python3 teclado-playwright.py <porta> <saida.json>   (servidor em localhost:<porta>)
Além do Tab, mede por largura: rolagem horizontal da página, elementos da Home que passam da borda direita e texto cortado
em botões. Cada medida entra no JSON; qualquer problema vira `problemas` (nada é filtrado)."""
import json, os, sys, time
from playwright.sync_api import sync_playwright

port = sys.argv[1] if len(sys.argv) > 1 else '3100'
out = sys.argv[2] if len(sys.argv) > 2 else 'out/teclado-playwright.json'
BROWSER = os.environ.get('BROWSER', 'firefox')
HOST = os.environ.get('HOST', 'localhost')
SHOTS = os.environ.get('SHOTS')  # pasta opcional para capturas de tela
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
JS_LAYOUT = """() => {
  const home = document.getElementById('home');
  const vw = document.documentElement.clientWidth;
  const vis = el => { for (let e = el; e && e !== document.documentElement; e = e.parentElement) { const st = getComputedStyle(e); if (st.display === 'none' || st.visibility === 'hidden') return false; } return el.getClientRects().length > 0; };
  const fora = [...home.querySelectorAll('button, a[href], select, input, .hm-pill, .hm-mode')].filter(vis).filter(e => { const r = e.getBoundingClientRect(); return r.right > vw + 1 || r.left < -1; }).map(e => (e.id ? '#' + e.id : (e.textContent || e.tagName).trim().replace(/\\s+/g, ' ').slice(0, 24)));
  const cortado = [...home.querySelectorAll('button')].filter(vis).filter(e => e.scrollWidth > e.clientWidth + 2 && getComputedStyle(e).overflow !== 'visible').map(e => (e.id ? '#' + e.id : (e.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 24)));
  return { rolagemHorizontal: document.documentElement.scrollWidth > vw + 1 || document.body.scrollWidth > vw + 1, vw, scrollWidth: document.documentElement.scrollWidth, fora, cortado, telaAtiva: [...document.querySelectorAll('.scr.on')].map(s => s.id) };
}"""

STEPS = os.environ.get('STEPS')


def probe(page, mode):
    return page.evaluate("function(){" + JS_PROBE + "}", mode)


def main():
    report = {'navegador': BROWSER, 'estados': []}
    with sync_playwright() as pw:
        kind = getattr(pw, BROWSER)
        launch = {}
        if BROWSER == 'chromium' and os.environ.get('CHROMIUM_PATH'):
            launch['executable_path'] = os.environ['CHROMIUM_PATH']
        browser = kind.launch(**launch)
        report['versao'] = browser.version
        for nome, with_history in (('visitante-sem-historico', False), ('visitante-com-historico', True)):
            estado = {'estado': nome, 'larguras': []}
            for w, h in WIDTHS:
                ctx = browser.new_context(viewport={'width': w, 'height': h}, extra_http_headers={'X-Forwarded-Proto': 'https'})
                page = ctx.new_page()
                page.set_default_timeout(20000)
                page.route('https://fonts.**', lambda route: route.abort())
                page.goto(f'http://{HOST}:{port}/', wait_until='domcontentloaded')
                page.evaluate('localStorage.clear()')
                page.evaluate("localStorage.setItem('truco_ob_done','1')")
                if with_history:
                    page.evaluate('([p,h]) => { localStorage.setItem("truco_P5", p); localStorage.setItem("truco_hist", h); }', [json.dumps(P), json.dumps(HIST)])
                page.goto(f'http://{HOST}:{port}/', wait_until='domcontentloaded')
                page.wait_for_function("typeof window.saveLocalUser === 'function' && !!document.getElementById('home')")
                page.wait_for_timeout(1000)
                if not report.get('userAgent'):
                    report['userAgent'] = page.evaluate('navigator.userAgent')
                    report['suportaReadingFlow'] = page.evaluate("CSS.supports('reading-flow','grid-rows')")
                iw = page.evaluate('innerWidth')
                desktop = iw >= 1024
                rank = RANK_D if desktop else RANK_M
                layout = page.evaluate(JS_LAYOUT)
                if SHOTS:
                    os.makedirs(SHOTS, exist_ok=True)
                    page.screenshot(path=os.path.join(SHOTS, f'{BROWSER}-{nome}-{w}x{h}.png'))
                allf = probe(page, 'all')
                page.evaluate("""() => { document.getElementById('__start')?.remove(); const b = document.createElement('button'); b.id = '__start'; b.textContent = 'start'; b.style.cssText = 'position:fixed;left:-9999px;top:0'; document.body.prepend(b); document.getElementById('home').scrollTop = 0; window.scrollTo(0, 0); b.focus(); }""")
                stops = []
                rolavel = 0  # paradas no próprio #home (área rolável que o navegador torna focalizável); contadas à parte
                for _ in range(len(allf) + 4):
                    page.keyboard.press('Tab')
                    f = probe(page, 'one')
                    if f.get('out'):
                        break
                    if f['k'] == '' and f['g'] == 'outro':
                        rolavel += 1
                        continue
                    stops.append(f)
                problems = []
                ranks = [rank.get(s['g'], 99) for s in stops]
                desconhecidos = [s['t'] + ' (' + s['k'] + ')' for s in stops if s['g'] not in rank]
                if desconhecidos: problems.append('foco em grupo fora do mapa: ' + '; '.join(desconhecidos)[:160])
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
                if stops:
                    page.evaluate("""(k) => { const home = document.getElementById('home'); const pathOf = el => { const parts = []; for (let e = el; e && e.id !== 'home'; e = e.parentElement) { const i = e.parentElement ? [...e.parentElement.children].indexOf(e) : 0; parts.unshift(e.tagName.toLowerCase() + (e.id ? '#' + e.id : '') + ':' + i); } return parts.join('>'); }; const el = [...home.querySelectorAll('button, select, a[href], input, textarea, [tabindex]')].find(e => pathOf(e) === k); if (el) el.focus(); }""", stops[-1]['k'])
                    back = []
                    for _ in range(len(stops) - 1):
                        page.keyboard.press('Shift+Tab')
                        f = probe(page, 'one')
                        if f.get('out'):
                            break
                        if f['k'] == '' and f['g'] == 'outro':
                            continue
                        back.append(f['k'])
                    if back != seen[:-1][::-1]: problems.append('Shift+Tab não é o inverso do Tab')
                doc = page.evaluate("""() => { document.getElementById('__start')?.remove(); return {pos: [...document.querySelectorAll('[tabindex]')].filter(e => Number(e.getAttribute('tabindex')) > 0).length, ids: (() => { const i = [...document.querySelectorAll('[id]')].map(e => e.id); return i.filter((x, n) => i.indexOf(x) !== n).length })(), navs: document.querySelectorAll('.hm-nav').length, btns: document.querySelectorAll('.hm-nav button').length}; }""")
                if doc['pos'] or doc['ids'] or doc['navs'] != 1 or doc['btns'] != 4: problems.append(f'estrutura {doc}')
                if layout['rolagemHorizontal']: problems.append(f"rolagem horizontal: scrollWidth {layout['scrollWidth']} > {layout['vw']}")
                if layout['fora']: problems.append('passa da borda: ' + ','.join(layout['fora'])[:80])
                if layout['cortado']: problems.append('texto cortado: ' + ','.join(layout['cortado'])[:80])
                if layout['telaAtiva'] != ['home']: problems.append(f"tela ativa {layout['telaAtiva']}")
                estado['larguras'].append({'pedida': w, 'altura': h, 'innerWidth': iw, 'paradas': len(stops), 'paradasNoRolavel': rolavel, 'saltos': len(jumps), 'layout': layout, 'seq': [s['g'] + ':' + s['t'] for s in stops], 'problemas': problems})
                print(BROWSER, nome, w, 'x', h, '->', iw, 'paradas', len(stops), 'ok' if not problems else problems, flush=True)
                ctx.close()
            report['estados'].append(estado)
        browser.close()
    report['total_combinacoes'] = sum(len(e['larguras']) for e in report['estados'])
    report['com_problema'] = sum(1 for e in report['estados'] for l in e['larguras'] if l['problemas'])
    os.makedirs(os.path.dirname(out) or '.', exist_ok=True)
    json.dump(report, open(out, 'w'), ensure_ascii=False, indent=1)
    print(f"{BROWSER}: {report['total_combinacoes']} combinações, {report['com_problema']} com problema", flush=True)
    return 1 if report['com_problema'] else 0


if __name__ == '__main__':
    sys.exit(main())
