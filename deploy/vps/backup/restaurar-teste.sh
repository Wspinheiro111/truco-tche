#!/bin/bash
# Teste de restauração (P2-073-03), em MySQL DESCARTÁVEL (nunca no banco do jogo): restaura o dump num banco novo,
# compara a contagem de tabelas e confere o tar dos arquivos. Uso:
#   MYSQL_PWD=<root do MySQL descartável> MYSQL_HOST=127.0.0.1 MYSQL_PORT=<porta> restaurar-teste.sh <dump.sql.gz> <arquivos.tar.gz> <tabelas_esperadas>
set -eu -o pipefail
dump="$1"; arquivos="$2"; esperadas="$3"
host="${MYSQL_HOST:-127.0.0.1}"; port="${MYSQL_PORT:-3306}"
case "$port" in 38502) echo "RECUSADO: porta do banco de produção da VPS"; exit 2;; esac
gzip -t "$dump"
mysql -h "$host" -P "$port" -uroot -e "DROP DATABASE IF EXISTS truco; "
zcat "$dump" | mysql -h "$host" -P "$port" -uroot
n="$(mysql -h "$host" -P "$port" -uroot -N -e "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='truco'")"
[ "$n" = "$esperadas" ] || { echo "ERRO: $n tabelas restauradas, esperadas $esperadas"; exit 1; }
tmp="$(mktemp -d)"; tar -C "$tmp" -xzf "$arquivos"; find "$tmp" -type f | wc -l | xargs echo "arquivos restaurados:"; rm -rf "$tmp"
echo "RESTAURAÇÃO OK: $n tabelas"
