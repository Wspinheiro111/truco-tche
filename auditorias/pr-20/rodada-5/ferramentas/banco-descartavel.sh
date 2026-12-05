#!/bin/bash
# Cria um banco descartável com o esquema do modelo e2e_modelo_main (sem dados) no MySQL do contêiner truco-mysql.
# Uso: banco-descartavel.sh <nome>   (apaga antes, se já existir)
set -eu
N="$1"
docker exec truco-mysql mysql -uroot -proot -e "DROP DATABASE IF EXISTS \`$N\`; CREATE DATABASE \`$N\`;" 2>/dev/null
docker exec truco-mysql sh -c "mysqldump -uroot -proot --no-data e2e_modelo_main 2>/dev/null | mysql -uroot -proot $N 2>/dev/null"
echo "banco $N: $(docker exec truco-mysql mysql -uroot -proot -N -e "select count(*) from information_schema.tables where table_schema='$N'" 2>/dev/null) tabelas (esquema de e2e_modelo_main)"
