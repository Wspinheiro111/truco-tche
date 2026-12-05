"""Matriz de rótulos e atalhos da Home (P3-20-12): cada elemento clicável (onclick) da Home, na main e no PR #20,
lido do markup (legacyMarkup.ts, entre id="home" e id="ai-selection"), com o destino e os estados medidos por
função na rodada 4 (auditorias/pr-20/rodada-4/atalhos/{main,int}.json). Uso: python3 matriz.py <markup-main> <markup-pr20> <main.json> <int.json>"""
import html, json, re, sys
from collections import defaultdict

from html.parser import HTMLParser

VOID = {"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"}


class Clickables(HTMLParser):
    """Cada elemento com onclick e o texto inteiro dele (com os filhos aninhados), como o textContent do navegador."""
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.stack, self.out = [], []
    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        entry = {"fn": a["onclick"], "tag": tag, "texto": "", "aria": a.get("aria-label")} if "onclick" in a else None
        if entry: self.out.append(entry)
        if tag not in VOID: self.stack.append((tag, entry))
    def handle_endtag(self, tag):
        while self.stack:
            t, _ = self.stack.pop()
            if t == tag: break
    def handle_data(self, data):
        for _, entry in self.stack:
            if entry: entry["texto"] += data


def elements(path):
    s = open(path, encoding="utf8").read().replace('\\"', '"').replace("\\n", "\n")
    h = s[s.rindex("<", 0, s.index('id="home"')):s.rindex("<", 0, s.index('id="ai-selection"'))]
    parser = Clickables()
    parser.feed(h)
    for e in parser.out:
        e["texto"] = re.sub(r"\s+", " ", e["texto"]).strip()[:90]
    return parser.out


def measured(path):
    data = json.load(open(path))["execucoes"]
    out = defaultdict(lambda: {"estados": [], "destino": set()})
    for state, items in data.items():
        for it in items:
            if it["visivel"]:
                out[it["onclick"]]["estados"].append(state)
            d = it["destino"]
            if d:
                desc = "tela " + ",".join(d["tela"]) + ("" if not d["modais"] else " + modal " + ",".join(d["modais"])) + \
                    ("" if not d["paineis"] else " + painel " + ",".join(d["paineis"])) + ("" if not d["prefs"] else " + grava " + ",".join(sorted(d["prefs"])))
                out[it["onclick"]]["destino"].add(desc)
    return out

main, pr, mm, mi = elements(sys.argv[1]), elements(sys.argv[2]), measured(sys.argv[3]), measured(sys.argv[4])
byfn = defaultdict(lambda: ([], []))
order = []
for side, items in ((0, main), (1, pr)):
    for e in items:
        if e["fn"] not in byfn: order.append(e["fn"])
        byfn[e["fn"]][side].append(e)
label = lambda e: "—" if e is None else (e["texto"] or "(sem texto)") + (f" [aria-label: {e['aria']}]" if e["aria"] else "")
rows = []
for fn in order:
    a, b = byfn[fn]
    for k in range(max(len(a), len(b))):
        ea, eb = (a[k] if k < len(a) else None), (b[k] if k < len(b) else None)
        dm, di = " / ".join(sorted(mm[fn]["destino"])) or "não clicado", " / ".join(sorted(mi[fn]["destino"])) or "não clicado"
        st = sorted(set(mi[fn]["estados"]))
        flat = lambda e: re.sub(r"\s+", "", label(e))  # só espaço entre elementos vizinhos não conta como mudança
        mudou = ea is None or eb is None or flat(ea) != flat(eb)
        rows.append((fn, label(ea), label(eb), dm, di, ", ".join(st) or "nenhum (invisível nos 4 estados medidos)", "sim" if mudou else "não", k))
print("| # | Função (onclick) | Rótulo na main | Rótulo no PR #20 | Destino na main | Destino no PR #20 | Estados em que aparece (PR #20) | Rótulo mudou |")
print("|---|---|---|---|---|---|---|---|")
for n, r in enumerate(rows, 1):
    fn = r[0].replace("|", "\\|")
    print(f"| {n} | `{fn}`{' (elemento ' + str(r[7] + 1) + ')' if r[7] else ''} | {r[1]} | {r[2]} | {r[3]} | {r[4]} | {r[5]} | {r[6]} |")
print()
print(f"Elementos: main {len(main)}, PR #20 {len(pr)}; funções: {len(order)}; linhas com rótulo mudado, novo ou removido: {sum(r[6] == 'sim' for r in rows)}.")
