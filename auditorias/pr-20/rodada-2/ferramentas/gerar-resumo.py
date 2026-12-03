"""Gera as tabelas da seção de estabilidade a partir dos resultados.json (nada é digitado à mão).
Uso: python3 gerar-resumo.py <pasta-estabilidade>   (a pasta tem lote1-main-primeiro, lote2-ramo-primeiro, lote3-alternado, diagnostico-por-passo)"""
import collections, json, os, statistics, sys
from math import comb

base = sys.argv[1]


def fisher(a, b, c, d):
    """p bilateral exato (Fisher) da tabela [[a, b], [c, d]]."""
    n = a + b + c + d
    r1, c1 = a + b, a + c
    prob = lambda x: comb(r1, x) * comb(n - r1, c1 - x) / comb(n, c1)
    p0 = prob(a)
    return sum(prob(x) for x in range(max(0, c1 - (n - r1)), min(r1, c1) + 1) if prob(x) <= p0 + 1e-12)


def carrega(p):
    f = os.path.join(base, p, 'resultados.json')
    return json.load(open(f)) if os.path.exists(f) else []


lotes = [('Lote 1 (main antes do ramo em cada par)', 'lote1-main-primeiro'),
         ('Lote 2 (ramo antes da main em cada par)', 'lote2-ramo-primeiro'),
         ('Lote 3 (ordem alternada a cada par)', 'lote3-alternado')]
tudo = []
for titulo, pasta in lotes:
    r = carrega(pasta)
    if not r:
        continue
    print(f'### {titulo}\n')
    print('| exec | main | ramo |\n|---|---|---|')
    por = collections.defaultdict(dict)
    for x in r:
        por[x['execucao']][x['lado']] = x
    ordem = {}
    for x in r:
        ordem.setdefault(x['execucao'], []).append(x['lado'])
    for i in sorted(por):
        cel = []
        for lado in ('main', 'ramo'):
            x = por[i].get(lado)
            if not x:
                cel.append('-')
                continue
            cel.append(f"passou ({x['duracaoSegundos']:.0f} s)" if x['passou'] else f"FALHOU ({x['duracaoSegundos']:.0f} s): " + '; '.join(dict.fromkeys(x['passosQueFalharam'])) if x['passosQueFalharam'] else f"FALHOU ({x['duracaoSegundos']:.0f} s)")
        print(f"| {i} (1º {ordem[i][0]}) | {cel[0]} | {cel[1]} |")
    print()
    tudo += r

print('### Totais das execuções completas\n')
print('| lado | execuções | passaram | "carta sem imagem" falhou | "online 1×1" falhou | "acesso e Gauchão" falhou | duração mín / mediana / máx (s) |\n|---|---|---|---|---|---|---|')
tot = {}
for lado in ('main', 'ramo'):
    x = [r for r in tudo if r['lado'] == lado]
    d = [r['duracaoSegundos'] for r in x]
    c = collections.Counter(p for r in x for p in dict.fromkeys(r['passosQueFalharam']))
    tot[lado] = (len(x), sum(r['passou'] for r in x), c)
    print(f"| {lado} | {len(x)} | {sum(r['passou'] for r in x)} | {c.get('carta sem imagem', 0)} | {c.get('online 1×1', 0)} | {c.get('acesso e Gauchão', 0)} | {min(d):.0f} / {statistics.median(d):.0f} / {max(d):.0f} |")
(nm, pm, cm), (nr, pr, cr) = tot['main'], tot['ramo']
print(f"\nExecuções completas que passaram: main {pm}/{nm}, ramo {pr}/{nr} (Fisher bilateral p = {fisher(pm, nm - pm, pr, nr - pr):.2f}).")
print(f"Passo \"carta sem imagem\": main {cm['carta sem imagem']}/{nm}, ramo {cr['carta sem imagem']}/{nr} (p = {fisher(cm['carta sem imagem'], nm - cm['carta sem imagem'], cr['carta sem imagem'], nr - cr['carta sem imagem']):.2f}).")
print(f"Passo \"online 1×1\": main {cm['online 1×1']}/{nm}, ramo {cr['online 1×1']}/{nr} (p = {fisher(cm['online 1×1'], nm - cm['online 1×1'], cr['online 1×1'], nr - cr['online 1×1']):.2f}).")

print('\n### Passos rodados sozinhos (diagnóstico; o script não foi editado)\n')
print('| diagnóstico | main | ramo | p (Fisher) |\n|---|---|---|---|')
tot_passo = collections.defaultdict(lambda: [0, 0])
for nome, arq in (('"carta sem imagem" sozinho, 30 pares', 'imagem.json'), ('"online 1×1" sozinho, 15 pares (1ª série)', '1v1.json'), ('"online 1×1" sozinho, 30 pares (2ª série)', '1v1-b.json')):
    f = os.path.join(base, 'diagnostico-por-passo', arq)
    if not os.path.exists(f):
        continue
    r = json.load(open(f))
    m = [x for x in r if x['lado'] == 'main']
    h = [x for x in r if x['lado'] == 'ramo']
    mf, hf = sum(not x['passou'] for x in m), sum(not x['passou'] for x in h)
    print(f"| {nome} | {mf}/{len(m)} falharam | {hf}/{len(h)} falharam | {fisher(mf, len(m) - mf, hf, len(h) - hf):.2f} |")
    if '1v1' in arq:
        tot_passo['1v1'][0] += mf
        tot_passo['1v1'][1] += len(m)
        tot_passo['1v1r'][0] += hf
        tot_passo['1v1r'][1] += len(h)
if tot_passo['1v1'][1]:
    mf, mn = tot_passo['1v1']
    hf, hn = tot_passo['1v1r']
    print(f"| \"online 1×1\" sozinho, séries 1 e 2 juntas | {mf}/{mn} falharam | {hf}/{hn} falharam | {fisher(mf, mn - mf, hf, hn - hf):.2f} |")
    # tudo junto: completas + sozinho
    cmf, chf = cm['online 1×1'], cr['online 1×1']
    print(f"| \"online 1×1\": completas + sozinho, tudo junto | {cmf + mf}/{nm + mn} falharam | {chf + hf}/{nr + hn} falharam | {fisher(cmf + mf, nm + mn - cmf - mf, chf + hf, nr + hn - chf - hf):.2f} |")
