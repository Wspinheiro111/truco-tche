#!/bin/bash
# Grava LOTE-INICIO.txt (identidade do que vai ser medido) ANTES do primeiro par da calibração/G2/G3.
OUT=$1
mkdir -p "$OUT"
W=/home/claude/e2e-wt
{
echo "LOTE-INICIO gravado em $(date -u +%FT%TZ) — antes do primeiro par"
echo "carga 1/5/15 min: $(cut -d' ' -f1-3 /proc/loadavg)   CPUs: $(nproc)"
echo
echo "script de navegador: scripts/e2e-acesso-1v1.py no ramo do PR #22 ($(git -C $W rev-parse HEAD))"
echo "  sha256 do script:     $(sha256sum $W/scripts/e2e-acesso-1v1.py | cut -d' ' -f1)"
echo "  mudou desde ed6888a?  $(git -C $W diff --quiet ed6888a HEAD -- scripts/e2e-acesso-1v1.py && echo 'não' || echo 'SIM')"
echo "  git status do script: $(git -C $W status --short scripts/e2e-acesso-1v1.py | wc -l) arquivo(s) modificado(s)"
echo "harness: auditorias/e2e-acesso-1v1/ferramentas/comparar.py sha256 $(sha256sum $W/auditorias/e2e-acesso-1v1/ferramentas/comparar.py | cut -c1-16)…  resumo.py $(sha256sum $W/auditorias/e2e-acesso-1v1/ferramentas/resumo.py | cut -c1-16)…"
echo
for lado in main:/tmp/arena/side-main integrado:/tmp/arena/side-int main23:/tmp/arena/side-main23 int23:/tmp/arena/side-int23; do
  n=${lado%%:*}; d=${lado#*:}
  echo "[$n] $d"
  echo "  HEAD:                $(git -C $d rev-parse HEAD)  ($(git -C $d log -1 --format=%s | cut -c1-80))"
  echo "  árvore suja?         $(git -C $d status --short | grep -v '^??' | wc -l) arquivo(s) rastreado(s) modificado(s)"
  echo "  dist/index.js sha256 $(sha256sum $d/dist/index.js | cut -d' ' -f1)"
  echo "  dist/public (árvore) $(cd $d/dist/public && find . -type f | LC_ALL=C sort | xargs sha256sum | sha256sum | cut -d' ' -f1)"
done
echo
echo "PR #23 (origem) agora: $(gh api repos/Wspinheiro111/truco-tche/pulls/23 --jq .head.sha 2>/dev/null)"
echo "PR #20 (origem) agora: $(gh api repos/Wspinheiro111/truco-tche/pulls/20 --jq .head.sha 2>/dev/null)"
echo "main (origem) agora:   $(git -C /home/claude/truco-tche ls-remote origin refs/heads/main | cut -c1-40)"
echo
echo "navegador: $(/opt/pw-browsers/chromium-1243/chrome-linux64/chrome --version 2>/dev/null)"
echo "banco: MySQL $(docker exec truco-mysql mysql -uroot -proot -N -e 'select version()' 2>/dev/null)   modelo e2e_modelo_main: $(docker exec truco-mysql mysql -uroot -proot -N -e "select count(*) from information_schema.tables where table_schema='e2e_modelo_main'" 2>/dev/null) tabelas"
echo "processos pesados fora do lote: $(ps -eo pcpu,args --sort=-pcpu | awk 'NR>1 && $1>5 {c++} END{print c+0}') com mais de 5% de CPU agora"
} > "$OUT/LOTE-INICIO.txt" 2>&1
cat "$OUT/LOTE-INICIO.txt"
