"""Lê PASTA/resultados.jsonl e imprime as tabelas em Markdown. Todo número do relatório sai daqui.
Uso: python3 resumo.py PASTA [ladoA ladoB]"""
import json, math, sys
from collections import Counter, defaultdict

folder = sys.argv[1]
rows = [json.loads(l) for l in open(f"{folder}/resultados.jsonl") if l.strip()]
invalid = [r for r in rows if r.get("invalida")]
rows = [r for r in rows if not r.get("invalida")]
sides = sys.argv[2:4] if len(sys.argv) >= 4 else sorted({r["lado"] for r in rows})
A, B = sides
STEPS = ("acesso e Gauchão", "carta sem imagem", "online 1×1")


def wilson(k, n, z=1.96):
    if n == 0: return (0.0, 0.0)
    p = k / n
    d = 1 + z * z / n
    c = (p + z * z / (2 * n)) / d
    h = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d
    return (max(0.0, c - h), min(1.0, c + h))


def exact_two_sided(b, c):
    """McNemar exato: sob H0 os discordantes dividem 50/50."""
    n = b + c
    if n == 0: return 1.0
    k = min(b, c)
    tail = sum(math.comb(n, i) for i in range(0, k + 1)) / 2 ** n
    return min(1.0, 2 * tail)


def pct(k, n):
    lo, hi = wilson(k, n)
    return f"{k}/{n} ({100 * k / n:.1f}%; IC95% {100 * lo:.0f}–{100 * hi:.0f}%)" if n else "0/0"


by = defaultdict(dict)
for r in rows:
    by[r["par"]][r["lado"]] = r
pairs = [p for p in sorted(by) if A in by[p] and B in by[p]]
print(f"Pares completos: {len(pairs)} (execuções válidas: {len(rows)}). Execuções inválidas (servidor não subiu ou banco sem tabelas, antes do script; repetidas uma vez): {len(invalid)}"
      + (" — " + "; ".join(f"par {r['par']} {r['lado']}" for r in invalid) if invalid else "") + ".\n")
incomplete = sorted({r["par"] for r in rows} - set(pairs))
if incomplete:
    print(f"ATENÇÃO: pares sem as duas execuções válidas: {incomplete}.\n")
print("| Lado | Execuções | Passou inteira | " + " | ".join(STEPS) + " |")
print("|---|---|---|" + "---|" * len(STEPS))
for s in sides:
    rs = [r for r in rows if r["lado"] == s]
    print(f"| {s} | {len(rs)} | {pct(sum(r['passou'] for r in rs), len(rs))} | " + " | ".join(pct(sum(r['passos'][st] for r in rs), len(rs)) for st in STEPS) + " |")


def paired(label, get):
    both = sum(1 for p in pairs if get(by[p][A]) and get(by[p][B]))
    onlyA = sum(1 for p in pairs if get(by[p][A]) and not get(by[p][B]))   # A passou, B falhou
    onlyB = sum(1 for p in pairs if not get(by[p][A]) and get(by[p][B]))   # B passou, A falhou
    none = sum(1 for p in pairs if not get(by[p][A]) and not get(by[p][B]))
    print(f"| {label} | {both} | {onlyA} | {onlyB} | {none} | {exact_two_sided(onlyA, onlyB):.3f} |")


print(f"\nPares: ambos passaram / só {A} passou ({B} falhou) / só {B} passou ({A} falhou) / ambos falharam; p exato de McNemar (bilateral).\n")
print(f"| Medida | ambos | só {A} | só {B} | nenhum | p |")
print("|---|---|---|---|---|---|")
paired("execução inteira", lambda r: r["passou"])
for st in STEPS:
    paired(st, lambda r, st=st: r["passos"][st])
print("\nOrdem (quem rodou primeiro no par): ímpares = " + A + " primeiro; pares = " + B + " primeiro.")
for pos in (1, 2):
    for s in sides:
        rs = [r for r in rows if r["lado"] == s and r["posicao"] == pos]
        print(f"- {s} em {pos}º lugar: {pct(sum(r['passou'] for r in rs), len(rs))}")
print("\nFalhas por categoria:\n")
print("| Categoria | " + A + " | " + B + " |\n|---|---|---|")
cats = Counter()
for r in rows:
    for f in r["falhas"]:
        cats[(f["categoria"], r["lado"])] += 1
for c in sorted({c for c, _ in cats}):
    print(f"| {c} | {cats[(c, A)]} | {cats[(c, B)]} |")
secs = sorted(r["segundos"] for r in rows if r["passou"])
if secs:
    print(f"\nDuração das execuções que passaram: mediana {secs[len(secs) // 2]} s, mínimo {secs[0]} s, máximo {secs[-1]} s.")
loads = sorted(r["carga1min"] for r in rows)
print(f"Carga da máquina (média de 1 min) ao iniciar: mediana {loads[len(loads) // 2]}, máxima {loads[-1]}.")
print("\nFalhas, uma a uma (a causa fica no relatório, depois de ler o registro de voo):\n")
print("| Par | Lado | Posição | Passo | Categoria | Mensagem (início) |\n|---|---|---|---|---|---|")
for r in sorted(rows, key=lambda r: (r["par"], r["posicao"])):
    for f in r["falhas"]:
        print(f"| {r['par']} | {r['lado']} | {r['posicao']} | {f['passo']} | {f['categoria']} | {f['mensagem'][:140].replace('|', '/').replace(chr(10), ' ')} |")
