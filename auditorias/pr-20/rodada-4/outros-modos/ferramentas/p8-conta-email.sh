#!/bin/bash
# 3ª tentativa do roteiro de conta com e-mail (as duas anteriores: servidor em produção ignora RESEND_API_URL; NODE_ENV=test desliga o banco).
# NODE_ENV=staging: fora de produção, sem desligar o banco e sem subir o vite. Remetente com nome, como o roteiro espera.
OUT=/tmp/arena/r4/p8; R=/tmp/arena/r4/rodar-roteiro.sh; S=/home/claude/truco-tche/scripts
export SRV_EMAIL_FROM='Truco Tchê <nao-responda@trucotche.com.br>'
SRV_ENV="NODE_ENV=staging RESEND_API_KEY=re_teste RESEND_API_URL=http://127.0.0.1:4010/emails" \
  $R main /tmp/arena/side-main 3341 $OUT/main-conta-email-t3 python3 $S/e2e-conta-email.py
SRV_ENV="NODE_ENV=staging RESEND_API_KEY=re_teste RESEND_API_URL=http://127.0.0.1:4010/emails" \
  $R int /tmp/arena/side-int 3441 $OUT/int-conta-email-t3 python3 $S/e2e-conta-email.py
touch $OUT/conta-email-t3.FIM
