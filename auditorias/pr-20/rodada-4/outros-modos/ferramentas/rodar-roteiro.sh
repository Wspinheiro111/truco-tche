#!/bin/bash
# uso: rodar-roteiro.sh <lado> <pasta com dist> <porta> <prefixo de saída> <comando e argumentos...>
# Banco novo (esquema do modelo), servidor novo do lado, o roteiro, servidor parado, banco apagado.
# Variáveis opcionais: SRV_ENV="A=1 B=2" (extra do servidor); DB_EXTRA_SQL (SQL rodado no banco antes do servidor).
LADO=$1; FOLDER=$2; PORT=$3; OUT=$4; shift 4
DB=e2e_rot_${LADO}_${PORT}
docker exec truco-mysql mysql -uroot -proot -e "DROP DATABASE IF EXISTS $DB; CREATE DATABASE $DB CHARACTER SET utf8mb4;" 2>/dev/null
docker exec truco-mysql sh -c "mysqldump -uroot -proot --no-data --skip-comments e2e_modelo_main 2>/dev/null | mysql -uroot -proot $DB 2>/dev/null"
TABELAS=$(docker exec truco-mysql mysql -uroot -proot -N -e "select count(*) from information_schema.tables where table_schema='$DB'" 2>/dev/null)
cd "$FOLDER"
env PORT=$PORT NODE_ENV=production JWT_SECRET=e2e-segredo-descartavel VAPID_PUBLIC_KEY=$(printf 'A%.0s' $(seq 60)) \
  DATABASE_URL=mysql://root:root@127.0.0.1:3306/$DB EMAIL_FROM="$SRV_EMAIL_FROM" NODE_EXTRA_CA_CERTS=/tmp/claude-0/ca.pem PUBLIC_APP_URL=http://localhost:$PORT $SRV_ENV \
  setsid node dist/index.js > "$OUT.servidor.log" 2>&1 &
SRV=$!
UP=nao
for i in $(seq 60); do curl -s -o /dev/null http://localhost:$PORT/ && { UP=sim; break; }; sleep 1; done
{ echo "lado=$LADO pasta=$FOLDER porta=$PORT banco=$DB tabelas=$TABELAS servidorSubiu=$UP início=$(date -u +%FT%TZ) carga1min=$(cut -d' ' -f1 /proc/loadavg)"; echo "comando: $*"; } > "$OUT.log"
cd /home/claude/truco-tche
BASE_URL=http://localhost:$PORT CHROMIUM_PATH=/opt/pw-browsers/chromium-1243/chrome-linux64/chrome NODE_EXTRA_CA_CERTS=/tmp/claude-0/ca.pem NODE_PATH=$(npm root -g) \
  timeout ${LIMITE:-1500} "$@" >> "$OUT.log" 2>&1
echo "saída=$? fim=$(date -u +%FT%TZ)" >> "$OUT.log"
kill -TERM -$SRV 2>/dev/null || kill $SRV 2>/dev/null
sleep 1
docker exec truco-mysql mysql -uroot -proot -e "DROP DATABASE IF EXISTS $DB;" 2>/dev/null
