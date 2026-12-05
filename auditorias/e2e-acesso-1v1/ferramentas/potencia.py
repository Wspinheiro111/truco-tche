"""Quanto 30 pares conseguem detectar? Poder do teste exato de McNemar (bilateral, alfa 0,05) para a medida
"execução inteira passou", supondo execuções independentes: cada lado passa com a sua probabilidade.
Uso: python3 potencia.py [pares=30]. O resultado entra no protocolo ANTES de rodar a comparação."""
import math, sys

N = int(sys.argv[1]) if len(sys.argv) > 1 else 30


def mcnemar_p(b, c):
    n = b + c
    if n == 0: return 1.0
    k = min(b, c)
    return min(1.0, 2 * sum(math.comb(n, i) for i in range(k + 1)) / 2 ** n)


def power(p_main, p_int):
    # por par: (main passa, integrado falha) = b; (main falha, integrado passa) = c
    pb = p_main * (1 - p_int)
    pc = (1 - p_main) * p_int
    p0 = 1 - pb - pc
    total = 0.0
    for b in range(N + 1):
        for c in range(N + 1 - b):
            if mcnemar_p(b, c) <= 0.05:
                total += math.factorial(N) / (math.factorial(b) * math.factorial(c) * math.factorial(N - b - c)) * pb ** b * pc ** c * p0 ** (N - b - c)
    return total


print(f"Poder com {N} pares (McNemar exato bilateral, alfa 0,05)\n")
print("| Passa na main | Passa no integrado (verdade) | Poder de acusar a diferença |")
print("|---|---|---|")
for pm in (0.95, 0.90, 0.60):
    for pi in (pm, pm - 0.10, pm - 0.20, pm - 0.30, pm - 0.40):
        if pi < 0.05: continue
        print(f"| {pm:.0%} | {pi:.0%} | {power(pm, pi):.0%} |")
