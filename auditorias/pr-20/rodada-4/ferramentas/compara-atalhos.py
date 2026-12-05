"""Compara dois resultados de atalhos-da-home.py (A = main, B = integrado), função por função.
Uso: python3 compara-atalhos.py A.json B.json [nomeA nomeB]
Saída em Markdown: por execução (visitante/jogador × celular/computador), as funções que existem nos dois lados e
o destino igual ou diferente, e as que só existem em um lado."""
import json
import sys

a_path, b_path = sys.argv[1], sys.argv[2]
name_a = sys.argv[3] if len(sys.argv) > 3 else "main"
name_b = sys.argv[4] if len(sys.argv) > 4 else "integrado"
A, B = json.load(open(a_path, encoding="utf-8")), json.load(open(b_path, encoding="utf-8"))
total_equal = total_diff = 0
for run in sorted(set(A["execucoes"]) | set(B["execucoes"])):
    ra = {r["onclick"]: r for r in A["execucoes"].get(run, [])}
    rb = {r["onclick"]: r for r in B["execucoes"].get(run, [])}
    both = [k for k in ra if k in rb]
    equal = [k for k in both if ra[k].get("destino") == rb[k].get("destino")]
    diff = [k for k in both if k not in equal]
    total_equal += len(equal)
    total_diff += len(diff)
    print(f"\n### {run}\n")
    print(f"{len(both)} funções nos dois lados: {len(equal)} com o mesmo destino, {len(diff)} com destino diferente. "
          f"Só em {name_a}: {len([k for k in ra if k not in rb])}. Só em {name_b}: {len([k for k in rb if k not in ra])}.\n")
    if diff:
        print(f"| Função | Rótulo {name_a} / {name_b} | Destino {name_a} | Destino {name_b} |\n|---|---|---|---|")
        for k in diff:
            print(f"| `{k}` | {ra[k]['rotulo']} / {rb[k]['rotulo']} | {json.dumps(ra[k].get('destino') or ra[k].get('motivo'), ensure_ascii=False)} | {json.dumps(rb[k].get('destino') or rb[k].get('motivo'), ensure_ascii=False)} |")
    only_a = [k for k in ra if k not in rb]
    only_b = [k for k in rb if k not in ra]
    if only_a:
        print(f"\nSó em {name_a}: " + "; ".join(f"`{k}` ({ra[k]['rotulo']})" for k in only_a))
    if only_b:
        print(f"\nSó em {name_b}: " + "; ".join(f"`{k}` ({rb[k]['rotulo']})" for k in only_b))
print(f"\nTotal: {total_equal} pares função×execução com o mesmo destino, {total_diff} com destino diferente.")
