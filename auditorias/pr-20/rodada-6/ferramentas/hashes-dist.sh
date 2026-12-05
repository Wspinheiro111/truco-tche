#!/bin/bash
# Rodada 6: sha256 do servidor compilado (dist/index.js) e da árvore do cliente (dist/public), pelo mesmo método do
# LOTE-INICIO do G3 (find . -type f | LC_ALL=C sort | xargs sha256sum | sha256sum).
# Diferença para a cópia da rodada 5 (recomendação da reauditoria da rodada 5): falha de forma explícita, com código 2,
# quando falta a pasta, o repositório, dist/index.js ou dist/public, ou quando dist/public está vazia. Na cópia antiga,
# sem dist/public, o `cd` falhava, a linha saía com o hash em branco e o script terminava com código 0.
# Com ESPERADO_INDEX e/ou ESPERADO_PUBLIC, compara e sai com código 1 se algum diferir.
# Uso: [ESPERADO_INDEX=<sha>] [ESPERADO_PUBLIC=<sha>] hashes-dist.sh <pasta> [<pasta> ...]
set -euo pipefail
erro() { echo "ERRO: $*" >&2; exit 2; }
[ $# -ge 1 ] || erro "nenhuma pasta dada"
difere=0
for d in "$@"; do
  [ -d "$d" ] || erro "a pasta não existe: $d"
  head=$(git -C "$d" rev-parse HEAD 2>/dev/null) || erro "não é um repositório git: $d"
  [ -f "$d/dist/index.js" ] || erro "falta $d/dist/index.js (rodou o build?)"
  [ -d "$d/dist/public" ] || erro "falta a pasta $d/dist/public (rodou o build?)"
  n=$(find "$d/dist/public" -type f | wc -l)
  [ "$n" -gt 0 ] || erro "$d/dist/public está vazia"
  idx=$(sha256sum "$d/dist/index.js" | cut -d' ' -f1)
  pub=$(cd "$d/dist/public" && find . -type f | LC_ALL=C sort | xargs sha256sum | sha256sum | cut -d' ' -f1)
  echo "[$d] HEAD $head  rastreados modificados: $(git -C "$d" status --porcelain --untracked-files=no | wc -l)"
  echo "  dist/index.js sha256 $idx"
  echo "  dist/public (árvore) $pub"
  echo "  dist/public arquivos: $n"
  if [ -n "${ESPERADO_INDEX:-}" ]; then
    if [ "$idx" = "$ESPERADO_INDEX" ]; then echo "  dist/index.js IGUAL ao esperado"; else echo "  dist/index.js DIFERE do esperado $ESPERADO_INDEX"; difere=1; fi
  fi
  if [ -n "${ESPERADO_PUBLIC:-}" ]; then
    if [ "$pub" = "$ESPERADO_PUBLIC" ]; then echo "  dist/public IGUAL ao esperado"; else echo "  dist/public DIFERE do esperado $ESPERADO_PUBLIC"; difere=1; fi
  fi
done
exit $difere
