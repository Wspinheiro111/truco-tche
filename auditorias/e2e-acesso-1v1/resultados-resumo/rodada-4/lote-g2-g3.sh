#!/bin/bash
# G2 e G3, uma execução por vez, sem pausa de decisão no meio. Comandos fixados no PROTOCOLO-RODADA-4.md (item 5).
cd /home/claude/e2e-wt || exit 1
export NODE_EXTRA_CA_CERTS=/tmp/claude-0/ca.pem
C=auditorias/e2e-acesso-1v1/ferramentas/comparar.py
E=/tmp/arena/r4/e2e
S=scripts/e2e-acesso-1v1.py
SHA23=aa494d6e12c162e48c1be7b2ac81c8e5e43ffc45
timeout 300 bash -c 'until awk "{exit !(\$1<0.35)}" /proc/loadavg; do sleep 5; done'
/tmp/arena/r4/lote-inicio.sh $E/G2-lote > /dev/null 2>&1
echo "G2 início $(date -u +%FT%TZ)" > $E/G2.INICIO
python3 $C --saida $E/G2 --pares 30 --script $S --lado main=/tmp/arena/side-main --lado integrado=/tmp/arena/side-int > $E/G2.out 2>&1
echo "G2 fim $(date -u +%FT%TZ)" > $E/G2.FIM
H=$(gh api repos/Wspinheiro111/truco-tche/pulls/23 --jq .head.sha 2>/dev/null)
if [ "$H" != "$SHA23" ]; then echo "PR #23 andou antes do G3: agora $H, os builds são de $SHA23. G3 NÃO começou." > $E/G3.PARADO; exit 0; fi
timeout 300 bash -c 'until awk "{exit !(\$1<0.35)}" /proc/loadavg; do sleep 5; done'
/tmp/arena/r4/lote-inicio.sh $E/G3-lote > /dev/null 2>&1
echo "G3 início $(date -u +%FT%TZ)" > $E/G3.INICIO
python3 $C --saida $E/G3 --pares 30 --script $S --lado main23=/tmp/arena/side-main23 --lado int23=/tmp/arena/side-int23 > $E/G3.out 2>&1
echo "G3 fim $(date -u +%FT%TZ)" > $E/G3.FIM
