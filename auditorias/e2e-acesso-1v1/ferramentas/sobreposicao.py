#!/usr/bin/env python3
"""Cruza as execuções de um experimento com as janelas em que o autor rodou outro trabalho no mesmo computador.

O protocolo (item 4) pedia "nada pesado rodando em paralelo". O trabalho do autor (testes, compilação, verificação de
desvios) rodou fixado no 4º núcleo e com `nice 19`, mas rodou. Este script não corrige nada: mostra quais execuções
se sobrepõem a uma janela e compara a taxa de passar com e sem sobreposição, para o leitor julgar se isso pode ter
mexido no resultado.

Uso: python3 sobreposicao.py <sobreposicoes.json> <resultados.jsonl> [<resultados.jsonl> ...]
"""
import json
import sys
from datetime import datetime


def parse(text):
    return datetime.strptime(text, "%Y-%m-%dT%H:%M:%S%z").timestamp()


def main(janelas_path, *arquivos):
    dados = json.load(open(janelas_path, encoding="utf8"))
    janelas = dados["janelas"]
    print("ATENÇÃO: só contam as janelas anotadas no arquivo; trabalho não anotado (por exemplo, antes de 09:49 UTC no dia 2026-12-04) NÃO aparece como sobreposição.")
    spans = [(parse(j["inicio"]), parse(j["fim"]), j["o_que"]) for j in janelas]
    for arquivo in arquivos:
        linhas = [json.loads(l) for l in open(arquivo, encoding="utf8") if l.strip()]
        com, sem = [], []
        for r in linhas:
            if r.get("invalida"):
                continue
            ini = parse(r["inicio"])
            fim = ini + float(r["segundos"])
            toca = [what for (a, b, what) in spans if a < fim and b > ini]
            (com if toca else sem).append((r, toca))
        def taxa(grupo):
            ok = sum(1 for r, _ in grupo if r["passou"])
            return f"{ok}/{len(grupo)}" + (f" ({100 * ok / len(grupo):.0f}%)" if grupo else "")
        print(f"\n{arquivo}: {len(linhas)} execuções")
        print(f"  com alguma sobreposição: passou {taxa(com)}   |   sem sobreposição: passou {taxa(sem)}")
        for r, toca in com:
            print(f"    par {r['par']:>2} {r['lado']:<10} início {r['inicio']} {r['segundos']:>6.1f}s  {'passou' if r['passou'] else 'FALHOU':<6} <- {'; '.join(sorted(set(toca)))}")


if __name__ == "__main__":
    main(*sys.argv[1:])
