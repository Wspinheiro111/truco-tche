#!/bin/bash
# uso: p8.sh <lado> <pasta com dist> <porta inicial>   — cada roteiro uma vez, banco e servidor novos, um por vez
LADO=$1; PASTA=$2; P=$3
OUT=/tmp/arena/r4/p8; mkdir -p $OUT
R=/tmp/arena/r4/rodar-roteiro.sh; S=/home/claude/truco-tche/scripts
echo "p8 $LADO início $(date -u +%FT%TZ) código $(git -C $PASTA rev-parse HEAD)" > $OUT/$LADO.cabecalho.txt
SRV_ENV="RESEND_API_KEY=re_teste EMAIL_FROM=nao-responda@trucotche.com.br RESEND_API_URL=http://127.0.0.1:4010/emails" \
  $R $LADO $PASTA $((P+0)) $OUT/$LADO-conta-email python3 $S/e2e-conta-email.py
$R $LADO $PASTA $((P+1)) $OUT/$LADO-campeonato-reconexao env RECONEXAO=1 python3 $S/e2e-campeonato-completo.py
$R $LADO $PASTA $((P+2)) $OUT/$LADO-team-browser python3 $S/e2e-team-browser.py
$R $LADO $PASTA $((P+3)) $OUT/$LADO-fluxos-segundo-pr node $S/e2e-fluxos-segundo-pr.cjs
$R $LADO $PASTA $((P+4)) $OUT/$LADO-telas-v10 /tmp/arena/r4/telas-com-admin.sh e2e_rot_${LADO}_$((P+4))
if [ "$LADO" = main ]; then CTR="SAIDA=$OUT/contraste-base-main.json"; else CTR="COMPARAR=$OUT/contraste-base-main.json"; fi
$R $LADO $PASTA $((P+5)) $OUT/$LADO-contraste-mensagens env $CTR node $S/e2e-contraste-mensagens.cjs
[ "$LADO" != main ] || true
echo "p8 $LADO fim $(date -u +%FT%TZ)" >> $OUT/$LADO.cabecalho.txt
touch $OUT/$LADO.FIM
