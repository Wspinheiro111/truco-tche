#!/bin/bash
# Suíte do vitest com MySQL real descartável, sequencial. Uso (de dentro da árvore): suite-mysql.sh <banco> [arquivos de teste...]
set -u
B="$1"; shift
export MYSQL_IT_DATABASE_URL="mysql://root:root@127.0.0.1:3306/$B" NODE_EXTRA_CA_CERTS=/tmp/claude-0/ca.pem
export VAPID_PUBLIC_KEY=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
exec npx vitest run --no-file-parallelism --reporter=verbose "$@"
