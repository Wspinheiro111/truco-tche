#!/bin/bash
# uso: com-reset.sh <banco> <comando...> — zera a contagem de cadastros por IP (registerPerIp) a cada segundo enquanto o roteiro roda.
# Quando um roteiro cadastra dezenas de contas da mesma máquina, o limite de 30 por hora por IP do servidor corta o roteiro;
# em uso real cada jogador tem o seu IP. Igual nos dois lados.
DB=$1; shift
( while true; do docker exec truco-mysql mysql -uroot -proot -e "UPDATE $DB.authRateLimits SET hits=0 WHERE bucketKey LIKE 'registerPerIp%'" 2>/dev/null; sleep 1; done ) &
LOOP=$!
"$@"; RC=$?
kill $LOOP 2>/dev/null
echo "chaves de cadastro vistas no fim: $(docker exec truco-mysql mysql -uroot -proot -N -e "SELECT COUNT(*) FROM $DB.authRateLimits WHERE bucketKey LIKE 'registerPerIp%'" 2>/dev/null)"
exit $RC
