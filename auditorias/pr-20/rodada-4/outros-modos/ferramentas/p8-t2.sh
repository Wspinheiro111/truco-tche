#!/bin/bash
# 2ª passada, só dos roteiros que falharam na 1ª por causa do roteiro/ambiente (mesma causa nos dois lados). Main primeiro.
LADO=$1; PASTA=$2; P=$3
OUT=/tmp/arena/r4/p8; R=/tmp/arena/r4/rodar-roteiro.sh; S=/home/claude/truco-tche/scripts; F=/home/claude/truco-tche/auditorias/pr-20/rodada-4/ferramentas
echo "p8-t2 $LADO início $(date -u +%FT%TZ) código $(git -C $PASTA rev-parse HEAD)" > $OUT/$LADO.t2.cabecalho.txt
SRV_ENV="NODE_ENV=staging RESEND_API_KEY=re_teste EMAIL_FROM=nao-responda@trucotche.com.br RESEND_API_URL=http://127.0.0.1:4010/emails" \
  $R $LADO $PASTA $((P+0)) $OUT/$LADO-conta-email-t2 python3 $S/e2e-conta-email.py
$R $LADO $PASTA $((P+1)) $OUT/$LADO-fluxos-segundo-pr-t2 /tmp/arena/r4/com-reset.sh e2e_rot_${LADO}_$((P+1)) node $S/e2e-fluxos-segundo-pr.cjs
TELAS_SCRIPT=$F/e2e-telas-v10-com-barra.py $R $LADO $PASTA $((P+2)) $OUT/$LADO-telas-v10-t2 /tmp/arena/r4/telas-com-admin.sh e2e_rot_${LADO}_$((P+2))
if [ "$LADO" = main ]; then CTR="SAIDA=$OUT/contraste-base-main.json"; else CTR="COMPARAR=$OUT/contraste-base-main.json"; fi
LIMITE=2400 $R $LADO $PASTA $((P+3)) $OUT/$LADO-contraste-mensagens-t2 env $CTR node $S/e2e-contraste-mensagens.cjs
echo "p8-t2 $LADO fim $(date -u +%FT%TZ)" >> $OUT/$LADO.t2.cabecalho.txt
