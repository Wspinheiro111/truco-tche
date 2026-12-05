"""Rodada 6 (P3-22-13): prova de que os controles novos do monitor mordem.

Para cada regra nova, faz uma cópia do script com a regra desligada (uma troca de texto exata) e roda só o
autoteste (E2E_SO_AUTOTESTE=1, página em branco, sem servidor). A cópia sabotada TEM de falhar; o script
sem sabotagem TEM de passar. Não muda o script de verdade.
Uso: python3 sabotagem-monitor.py <scripts/e2e-acesso-1v1.py>
"""
import os
import subprocess
import sys
import tempfile

SCRIPT = sys.argv[1]
SABOTAGENS = {
    "histórico some e o observador não avisa": ("            else m.vanish();\n", "\n"),
    "sumiço nunca vira T2": ("if (m.gone) add('T2'", "if (false) add('T2'"),
    "troca de mão não limpa o sumiço": ("m.tags = []; m.gone = null; return; }", "m.tags = []; return; }"),
    "fim de partida não limpa o sumiço": ("if (s.phase === 'game_over') m.gone = null; else gone(", "gone("),
    "aceita documento com script já carregado": ('        if boot.get("readyState") != "loading" or boot.get("scripts") != 0:\n            out.append(', '        if boot.get("readyState") != "loading":\n            out.append('),
    "só cobra gancho se houve game_state": ("        if not hooks:\n", "        if rec[\"state\"] and not hooks:\n"),
    "lista vazia de registros passa": ("    if not instances:\n        return [", "    if False:\n        return ["),
    "não confere a quantidade de registros": ("if expected is not None and len(instances) != expected:", "if False:"),
    "controle positivo volta a aceitar T1 de um só (a regra da rodada 5)": ("        kinds = sorted({k for w, k in provoked if w == who})", "        kinds = sorted({k for w, k in provoked})"),
}


def autoteste(path):
    env = dict(os.environ, E2E_SO_AUTOTESTE="1")
    r = subprocess.run([sys.executable, path], env=env, capture_output=True, text=True, timeout=120)
    return r.returncode, (r.stdout + r.stderr).strip().splitlines()[-1][:300] if (r.stdout + r.stderr).strip() else ""


original = open(SCRIPT, encoding="utf-8").read()
code, last = autoteste(SCRIPT)
print(f"{'PASSOU' if code == 0 else 'FALHOU'} sem sabotagem (código {code})", flush=True)
ruins = 0 if code == 0 else 1
with tempfile.TemporaryDirectory() as tmp:
    for nome, (antes, depois) in SABOTAGENS.items():
        if original.count(antes) != 1:
            print(f"ERRO   {nome}: o trecho aparece {original.count(antes)} vez(es), tem de aparecer 1", flush=True)
            ruins += 1
            continue
        path = os.path.join(tmp, "e2e-sabotado.py")
        open(path, "w", encoding="utf-8").write(original.replace(antes, depois))
        code, last = autoteste(path)
        ok = code != 0
        ruins += 0 if ok else 1
        print(f"{'PEGOU ' if ok else 'ESCAPOU'} {nome}: código {code}; {last}", flush=True)
print(f"sabotagens: {len(SABOTAGENS)}; escaparam ou deram erro: {ruins}", flush=True)
sys.exit(1 if ruins else 0)
