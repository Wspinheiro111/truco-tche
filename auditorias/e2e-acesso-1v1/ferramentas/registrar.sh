#!/bin/bash
# Roda um comando e grava, no mesmo log, o que a auditoria pediu para todo log novo (P3-20-11):
# SHA completo da árvore, data e hora (UTC), comando, versões do ambiente, resultado, código de saída e hashes pedidos.
# Uso: registrar.sh <arquivo.log> <pasta onde rodar> [HASHES="arq1 arq2 ..."] -- comando args...
# O log nunca é sobrescrito: se já existe, o novo ganha o sufixo .2, .3 ...
# Rodada 6: se um arquivo ou pasta pedido em HASHES não existe, o log diz ERRO e o código de saída passa a ser 3, mesmo que
# o comando tenha passado (antes saía "(não existe)" com o código do comando).
set -u
LOG="$1"; DIR="$2"; shift 2
[ "${1:-}" = "--" ] && shift
base="$LOG"; n=2; while [ -e "$LOG" ]; do LOG="${base%.log}.$n.log"; n=$((n+1)); done
mkdir -p "$(dirname "$LOG")"
ini=$(date -u +%s)
{
  echo "=== registro: início $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "pasta:            $DIR"
  if git -C "$DIR" rev-parse HEAD >/dev/null 2>&1; then
    echo "HEAD:             $(git -C "$DIR" rev-parse HEAD)  ($(git -C "$DIR" log -1 --format=%s | cut -c1-100))"
    echo "árvore suja:      $(git -C "$DIR" status --porcelain --untracked-files=no | wc -l) arquivo(s) rastreado(s) modificado(s)"
    git -C "$DIR" status --porcelain --untracked-files=no | sed 's/^/                  /'
  fi
  printf 'comando:          '; printf '%q ' "$@"; echo
  echo "node:             $(node --version 2>/dev/null)   pnpm: $(pnpm --version 2>/dev/null)   python: $(python3 --version 2>&1 | cut -d' ' -f2)"
  echo "mysql (servidor): $(docker exec truco-mysql mysql -uroot -proot -N -e 'select version()' 2>/dev/null || echo 'não consultado')"
  echo "sistema:          $(uname -sr)   CPUs: $(nproc)   carga 1/5/15: $(cut -d' ' -f1-3 /proc/loadavg)"
  echo "=== saída"
} > "$LOG"
( cd "$DIR" && "$@" ) >> "$LOG" 2>&1
rc=$?
fim=$(date -u +%s)
hs=""; falta=0
for f in ${HASHES:-}; do
  if [ -d "$DIR/$f" ]; then hs+="sha256 (árvore) $f: $(cd "$DIR/$f" && find . -type f | LC_ALL=C sort | xargs sha256sum | sha256sum | cut -d' ' -f1)  (mesmo método do LOTE-INICIO do G3)"$'\n'
  elif [ -f "$DIR/$f" ]; then hs+="sha256 $f: $(sha256sum "$DIR/$f" | cut -d' ' -f1)"$'\n'
  else hs+="ERRO sha256 $f: o arquivo ou a pasta não existe"$'\n'; falta=1; fi
done
[ $falta -eq 1 ] && [ $rc -eq 0 ] && rc=3
{
  echo "=== fim $(date -u +%Y-%m-%dT%H:%M:%SZ)   duração: $((fim-ini)) s   código de saída: $rc   resultado: $([ $rc -eq 0 ] && echo PASSOU || echo FALHOU)$([ $falta -eq 1 ] && echo '   (falta arquivo pedido em HASHES)')"
  printf '%s' "$hs"
} >> "$LOG"
echo "$LOG: código $rc"
exit $rc
