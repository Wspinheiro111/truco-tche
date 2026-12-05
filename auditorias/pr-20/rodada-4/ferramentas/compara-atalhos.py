"""Compara dois resultados de atalhos-da-home.py (A = main, B = integrado), função por função.
Uso: python3 compara-atalhos.py A.json B.json [nomeA nomeB]
Saída em Markdown: por execução (visitante/jogador × celular/computador), as funções que existem nos dois lados e
o destino igual ou diferente, e as que só existem em um lado.
Destino = tela ativa, modais e painéis abertos (`*-overlay`, como o de ajustes), preferências gravadas (tema, idioma) e `lang` do documento (P7). Onde está o foco depois do clique (`ativo`) é
mostrado à parte: a Home nova usa <button> de verdade onde a antiga usava <div onclick>, e o clique em botão deixa o
foco no botão, o que não é destino."""
import json
import sys

a_path, b_path = sys.argv[1], sys.argv[2]
name_a = sys.argv[3] if len(sys.argv) > 3 else "main"
name_b = sys.argv[4] if len(sys.argv) > 4 else "integrado"
A, B = json.load(open(a_path, encoding="utf-8")), json.load(open(b_path, encoding="utf-8"))
total_equal = total_diff = total_focus = total_unclicked = 0


def dest(r):
    d = r.get("destino")
    return None if d is None else {"tela": d.get("tela"), "modais": d.get("modais"), "paineis": d.get("paineis"), "prefs": d.get("prefs"), "lang": d.get("lang")}


def foco(r):
    d = r.get("destino")
    return None if d is None else d.get("ativo")

for run in sorted(set(A["execucoes"]) | set(B["execucoes"])):
    ra = {r["onclick"]: r for r in A["execucoes"].get(run, [])}
    rb = {r["onclick"]: r for r in B["execucoes"].get(run, [])}
    both = [k for k in ra if k in rb]
    equal = [k for k in both if dest(ra[k]) == dest(rb[k]) and dest(ra[k]) is not None]
    unclicked = [k for k in both if dest(ra[k]) is None and dest(rb[k]) is None]
    diff = [k for k in both if dest(ra[k]) != dest(rb[k])]
    focus = [k for k in both if foco(ra[k]) != foco(rb[k])]
    total_focus += len(focus)
    total_equal += len(equal)
    total_unclicked += len(unclicked)
    total_diff += len(diff)
    print(f"\n### {run}\n")
    print(f"{len(both)} funções nos dois lados: {len(equal)} clicadas com o mesmo destino, {len(diff)} com destino diferente, {len(unclicked)} não clicadas em nenhum dos lados (invisíveis neste estado). "
          f"Só em {name_a}: {len([k for k in ra if k not in rb])}. Só em {name_b}: {len([k for k in rb if k not in ra])}.\n")
    if focus:
        print(f"Foco depois do clique diferente (não é destino): " + "; ".join(f"`{k}` {name_a}={foco(ra[k])} / {name_b}={foco(rb[k])}" for k in focus) + "\n")
    if unclicked:
        print("Não clicadas: " + "; ".join(f"`{k}` ({ra[k].get('motivo')})" for k in unclicked) + "\n")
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
print(f"\nTotal: {total_equal} pares função×execução clicados com o mesmo destino (tela, modais, painéis, preferências e idioma), {total_diff} com destino diferente, {total_unclicked} não clicados dos dois lados; foco depois do clique diferente em {total_focus}.")
