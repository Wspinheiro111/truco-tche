#!/bin/bash
# Roda E2, E3 e E1b em sequência (uma execução por vez), na ordem do protocolo. Cada um grava em resultados/<Id>/.
# Uso: executar-lote.sh <main> <integrado>   (pastas com dist/ construído; rodar da raiz do repositório do script)
set -u
MAIN=$1; INT=$2
NOVO=scripts/e2e-acesso-1v1.py
ORIG=auditorias/e2e-acesso-1v1/scripts/e2e-acesso-1v1.original.py
C=auditorias/e2e-acesso-1v1/ferramentas/comparar.py
export NODE_EXTRA_CA_CERTS=${NODE_EXTRA_CA_CERTS:-/tmp/claude-0/ca.pem}
python3 $C --saida resultados/E2 --pares 30 --script $NOVO --lado main=$MAIN --lado integrado=$INT > resultados/E2.out 2>&1
python3 $C --saida resultados/E3 --pares 30 --script $ORIG --lado main=$MAIN --lado integrado=$INT > resultados/E3.out 2>&1
python3 $C --saida resultados/E1b --pares 12 --carga 4 --script $NOVO --lado original=$MAIN@$ORIG --lado novo=$MAIN@$NOVO > resultados/E1b.out 2>&1
echo "lote terminado $(date -u +%FT%TZ)" > resultados/LOTE-FIM.txt
