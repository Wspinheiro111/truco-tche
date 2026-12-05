"""Verifica, um a um, candidatos a desvio propostos por uma revisão (arquivo JSON) contra a suíte da Home.

Cada candidato é {title, file, oldText, newText, ...}. TODOS rodam numa CÓPIA do repositório (nunca no real):
  1. o trecho `oldText` tem de existir exatamente uma vez no arquivo (senão: INAPLICAVEL);
  2. o arquivo mutado tem de continuar sendo código válido (jogo: script clássico, como o navegador lê; .ts/.tsx/.css: esbuild);
     senão: SINTAXE-ERRO (não conta: um mutante que nem compila "morre" pelo motivo errado);
  3. roda client/src/game/homeLive.test.ts: se algum teste falha, MORTO; se nenhum falha, roda a pasta inteira
     (client/src/game, onde estão também os testes da marcação e da ordem do foco): MORTO-POR-OUTRO-TESTE ou SOBREVIVEU.
Uso: REPO=<repositório> python3 candidatos.py <candidatos.json> <saida.json> [filtro de título]
"""
import json, os, re, shutil, subprocess, sys

R = os.environ.get('REPO', os.getcwd())
SCR = os.environ.get('SCRATCH', '/tmp/arena/mut-cand-r5')
env = dict(os.environ, VAPID_PUBLIC_KEY='A' * 60)


def vitest(files):
    r = subprocess.run(['npx', 'vitest', 'run'] + files, cwd=SCR, env=env, capture_output=True, text=True, timeout=600)
    out = r.stdout + r.stderr
    m = re.search(r'Tests\s+(?:(\d+) failed \| )?(\d+) passed', out)
    failed = int(m.group(1) or 0) if m else -1
    names = re.findall(r'^\s*×\s+(.+?)\s+\d+ms', out, re.M)
    return failed, names, out


def syntax_ok(path, text):
    if path.endswith('.js'):
        r = subprocess.run(['node', '-e', "new (require('vm').Script)(require('fs').readFileSync(0,'utf8'))"], input=text, capture_output=True, text=True)
    else:
        loader = {'.ts': 'ts', '.tsx': 'tsx', '.css': 'css', '.mjs': 'js', '.cjs': 'js'}.get(os.path.splitext(path)[1])
        if not loader:
            return True, ''
        r = subprocess.run([R + '/node_modules/.bin/esbuild', '--loader=' + loader, '--log-level=error'], input=text, capture_output=True, text=True)
    return r.returncode == 0, (r.stderr or '')[:200]


def main():
    src, dst = sys.argv[1], sys.argv[2]
    only = sys.argv[3:]
    cands = json.load(open(src, encoding='utf8'))
    if os.path.exists(SCR):
        shutil.rmtree(SCR)
    shutil.copytree(R, SCR, symlinks=True, ignore=shutil.ignore_patterns('node_modules', '.git', 'dist', 'auditorias'))
    os.symlink(R + '/node_modules', SCR + '/node_modules')
    failed, _, out = vitest(['client/src/game'])
    print('base na cópia:', failed, 'falhas', flush=True)
    assert failed == 0, out[-1500:]
    results = []
    for i, c in enumerate(cands):
        if only and not any(o in c['title'] for o in only):
            continue
        path = os.path.join(SCR, c['file'])
        row = {'id': c.get('id', i), 'title': c['title'], 'file': c['file']}
        if not os.path.isfile(path):
            row['status'] = 'INAPLICAVEL'; row['why'] = 'arquivo não existe'
        else:
            orig = open(path, encoding='utf8', newline='').read()
            n = orig.count(c['oldText'])
            if n != 1:
                row['status'] = 'INAPLICAVEL'; row['why'] = f'oldText aparece {n} vezes'
            else:
                mutated = orig.replace(c['oldText'], c['newText'], 1)
                ok, err = syntax_ok(path, mutated)
                if not ok:
                    row['status'] = 'SINTAXE-ERRO'; row['why'] = err
                else:
                    open(path, 'w', encoding='utf8', newline='').write(mutated)
                    try:
                        failed, names, _ = vitest(['client/src/game/homeLive.test.ts', 'client/src/game/homeEngineCensus.test.ts'])
                        if failed != 0:
                            row['status'] = 'MORTO'; row['tests'] = names[:3]
                        else:
                            failed2, names2, _ = vitest(['client/src/game'])
                            if failed2 != 0:
                                row['status'] = 'MORTO-POR-OUTRO-TESTE'; row['tests'] = names2[:3]
                            else:
                                row['status'] = 'SOBREVIVEU'
                    finally:
                        open(path, 'w', encoding='utf8', newline='').write(orig)
        print(f"{row['status']:22} {row['title'][:110]}", flush=True)
        results.append(row)
    json.dump(results, open(dst, 'w', encoding='utf8'), ensure_ascii=False, indent=1)
    from collections import Counter
    print(dict(Counter(r['status'] for r in results)))


main()
