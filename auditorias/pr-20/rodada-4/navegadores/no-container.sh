#!/bin/bash
# Uso: no-container.sh <script.py dentro de /ferr> <args...>   (variáveis BROWSER, BASE_URL, SHOTS vão junto)
# Roda um roteiro Python do Playwright dentro da imagem oficial mcr.microsoft.com/playwright/python:v1.65.3-noble,
# que traz Firefox 1572 e WebKit 2388. O pacote Python do Playwright 1.65.3 é instalado de um diretório local (sem rede).
ENVS=()
for v in BROWSER BASE_URL SHOTS HOST STEPS; do [ -n "${!v}" ] && ENVS+=(-e "$v=${!v}"); done
exec docker run --rm --network host --ipc=host "${ENVS[@]}" \
  -v /home/claude/truco-tche/auditorias/pr-20/rodada-4/ferramentas:/ferr:ro \
  -v /tmp/arena/r4/navegadores/wheels:/wheels:ro \
  -v /tmp/arena/r4/navegadores/saida:/saida \
  mcr.microsoft.com/playwright/python:v1.65.3-noble \
  bash -c 'pip install -q --root-user-action=ignore --no-index --find-links /wheels playwright==1.65.3 2>&1 | tail -2; python3 "$@"' _ "$@"
