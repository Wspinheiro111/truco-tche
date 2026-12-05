#!/usr/bin/env python3
"""Lê um registro de voo (falha-1v1-*.json) e mostra, para cada leitura de etiquetas que falhou, a ordem dos eventos
em volta do `round_result` correspondente: o que chegou, quando (ms depois do `round_result`), o que o jogo guardou e
o que ele desenhou.

Serve para separar três coisas (o que o protocolo pede, itens 2 e 6):
  - atraso de desenho: o estado certo chegou e o desenho vem depois;
  - perda de informação: o histórico guardado encolheu;
  - divergência de ordem: chegou um `game_state` ANTIGO depois do `round_result` e o desenho voltou atrás por um tempo.

Só mapeia a leitura para o evento quando a página não recarregou (`reloads` = 0): depois de uma recarga a lista de
leituras recomeça e a conta por posição deixa de valer ("não mapeável").

Uso: python3 diag_ordem.py <falha-1v1-....json>
"""
import json
import sys


def tag_numbers(tags):
    return [int(t.split("ª")[0]) for t in tags]


def main(path):
    dump = json.load(open(path, encoding="utf8"))
    print("motivo:", dump["motivo"][:300])
    for page in dump["paginas"]:
        events = page.get("events") or []
        results = [i for i, e in enumerate(events) if e.get("kind") == "rx" and e.get("ev") == "round_result"]
        readings = page.get("tagsAfterResult") or []
        for number, reading in enumerate(readings):
            nums = tag_numbers(reading["tags"])
            # Mesma regra do teste: a última etiqueta é a vaza que acabou, em ordem; só na página que não recarregou a mão
            # inteira aparece (depois de uma recarga o histórico recomeça da vaza em que a página voltou).
            ok = bool(nums) and nums[-1] == reading["n"] and nums == sorted(set(nums))
            if not reading.get("reloads"):
                ok = ok and nums == list(range(1, reading["n"] + 1))
            if ok:
                continue
            print(f"\n== página {page.get('role')}: leitura #{number} ruim: {reading}")
            if reading.get("reloads"):
                print("   não mapeável (a página recarregou antes: a lista de leituras recomeçou)")
                continue
            if number >= len(results):
                print("   não mapeável (há menos eventos round_result gravados do que leituras)")
                continue
            start = results[number]
            t0 = events[start]["t"]
            print(f"   round_result #{number} (rw={events[start].get('rw')}); eventos seguintes, em ms desde ele:")
            for event in events[start : start + 12]:
                detail = {key: event[key] for key in ("hand", "phase", "rw", "res", "tags") if key in event}
                extra = ""
                if event.get("kind") == "fn":
                    after = event.get("after") or {}
                    extra = f" guardado n={after.get('n')} visto={((after.get('seen') or {}).get('roundWins'))}"
                print(f"   {event['t'] - t0:8.1f}  {event.get('kind'):5} {event.get('ev') or event.get('fn'):26} {detail}{extra}")
            renders = [e for e in events[start + 1 : start + 40] if e.get("kind") == "fn" and e.get("fn") == "renderOnlineDoneTricks"]
            bad = next((i for i, e in enumerate(renders) if e.get("tags") == reading["tags"]), None)
            if bad is not None:
                for event in renders[bad + 1 :]:
                    if tag_numbers(event.get("tags") or []) == list(range(1, reading["n"] + 1)):
                        print(f"   o desenho com a leitura ruim foi {renders[bad]['t'] - t0:.1f} ms depois do round_result; "
                              f"as etiquetas certas voltaram {event['t'] - t0:.1f} ms depois: {event['tags']}")
                        break
            stale = [
                e for e in events[start + 1 : start + 6]
                if e.get("kind") == "rx" and e.get("ev") == "game_state" and len(e.get("rw") or []) < reading["n"]
            ]
            if stale:
                print(f"   leitura: chegou game_state com {len(stale[0]['rw'])} vaza(s) (rw={stale[0]['rw']}) "
                      f"{stale[0]['t'] - t0:.1f} ms depois de um round_result com {reading['n']}: estado antigo depois do resultado")


if __name__ == "__main__":
    main(sys.argv[1])
