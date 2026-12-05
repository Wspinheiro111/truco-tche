#!/bin/bash
# sha256 do servidor compilado (dist/index.js) e da árvore do cliente (dist/public), pelo mesmo método do LOTE-INICIO do G3.
# Uso: hashes-dist.sh <pasta> [<pasta> ...]
for d in "$@"; do
  echo "[$d] HEAD $(git -C "$d" rev-parse HEAD)  rastreados modificados: $(git -C "$d" status --porcelain --untracked-files=no | wc -l)"
  echo "  dist/index.js sha256 $(sha256sum "$d/dist/index.js" | cut -d' ' -f1)"
  echo "  dist/public (árvore) $(cd "$d/dist/public" && find . -type f | LC_ALL=C sort | xargs sha256sum | sha256sum | cut -d' ' -f1)"
  echo "  dist/public arquivos: $(find "$d/dist/public" -type f | wc -l)"
done
