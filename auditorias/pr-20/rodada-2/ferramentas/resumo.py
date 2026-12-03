"""Resume resultados.json da estabilidade: tabela por execução, totais por lado, passos que falharam e durações."""
import json, sys, statistics, collections
pasta = sys.argv[1]
r = json.load(open(f'{pasta}/resultados.json'))
por_lado = collections.defaultdict(list)
for x in r: por_lado[x['lado']].append(x)
print('| exec | main | ramo |')
print('|---|---|---|')
n = max(x['execucao'] for x in r)
def cel(x):
    if x is None: return '—'
    if x['passou']: return f"passou ({x['duracaoSegundos']:.0f} s)"
    passos = '; '.join(x['passosQueFalharam']) or x.get('falha', '?')
    return f"FALHOU ({x['duracaoSegundos']:.0f} s): {passos[:110]}"
for i in range(1, n + 1):
    m = next((x for x in r if x['lado'] == 'main' and x['execucao'] == i), None)
    b = next((x for x in r if x['lado'] == 'ramo' and x['execucao'] == i), None)
    print(f'| {i} | {cel(m)} | {cel(b)} |')
print()
for lado in ('main', 'ramo'):
    xs = por_lado[lado]
    ok = sum(1 for x in xs if x['passou'])
    d = [x['duracaoSegundos'] for x in xs]
    falhos = collections.Counter(p for x in xs for p in x['passosQueFalharam'])
    print(f"{lado}: {ok}/{len(xs)} execuções completas passaram; duração mín/mediana/máx = {min(d):.0f}/{statistics.median(d):.0f}/{max(d):.0f} s; passos que falharam: {dict(falhos) or 'nenhum'}")
