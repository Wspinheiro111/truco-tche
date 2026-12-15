#!/bin/bash
# Teste de restauração (P2-073-03 / R2-03). NUNCA apaga nada: só restaura em um MySQL DESCARTÁVEL e VAZIO.
# Recusa (código 2) se qualquer condição abaixo falhar:
#   - MYSQL_HOST não é loopback;
#   - a porta é a do banco de produção da VPS (38502) ou a padrão 3306;
#   - RESTAURAR_EM_BANCO_DESCARTAVEL não repete a porta (confirmação explícita de que é um servidor de teste);
#   - o servidor já tem QUALQUER banco além dos de sistema (um servidor com dados não é descartável) ou já tem o banco do dump.
#   - a pasta não é um conjunto PUBLICADO e válido pelo MESMO critério da retenção (conjunto.sh, P2-073-R4-01): nome
#     conjunto-* (montagem .parcial-* e quarentena incompleto-* são recusadas mesmo com o conteúdo certo), exatamente
#     truco.sql.gz, arquivos.tar.gz e COMPLETO, e COMPLETO igual byte a byte ao SHA-256 atual dos dois.
# Roda dentro da imagem do backup (/usr/local/bin/restaurar-teste.sh), ao lado de conjunto.sh.
# Uso:
#   RESTAURAR_EM_BANCO_DESCARTAVEL=<porta> MYSQL_PORT=<porta> [MYSQL_PWD=<senha root>] restaurar-teste.sh <pasta-do-conjunto> <tabelas_esperadas>
set -eu -o pipefail
argumento="${1:?pasta do conjunto}"; esperadas="${2:?tabelas esperadas}"
host="${MYSQL_HOST:-127.0.0.1}"; port="${MYSQL_PORT:-}"
recusa() { echo "RECUSADO: $*"; exit 2; }
. "$(dirname "$(readlink -f "$0")")/conjunto.sh" || recusa "não carregou conjunto.sh (rode a cópia da imagem do backup)"
case "$host" in 127.0.0.1|localhost|::1) ;; *) recusa "MYSQL_HOST precisa ser loopback";; esac
[ -n "$port" ] || recusa "defina MYSQL_PORT"
case "$port" in 38502|3306) recusa "porta $port é de banco real, não de teste";; esac
[ "${RESTAURAR_EM_BANCO_DESCARTAVEL:-}" = "$port" ] || recusa "defina RESTAURAR_EM_BANCO_DESCARTAVEL=$port para confirmar que este MySQL é descartável"
[ -L "${argumento%/}" ] && recusa "$argumento é link simbólico; passe a pasta do conjunto"
conjunto="$(readlink -f -- "$argumento")" || recusa "$argumento não existe"
conjunto_publicado_valido "$conjunto" || recusa "$CONJUNTO_MOTIVO"
dump="$conjunto/truco.sql.gz"; arquivos="$conjunto/arquivos.tar.gz"
gzip -t "$dump"
bancos="$(mysql -h "$host" -P "$port" -uroot -N -e "SELECT schema_name FROM information_schema.schemata WHERE schema_name NOT IN ('information_schema','mysql','performance_schema','sys')")"
[ -z "$bancos" ] || recusa "o servidor já tem bancos de usuário ($(echo "$bancos" | tr '\n' ' ')); não é descartável/vazio"
zcat "$dump" | mysql -h "$host" -P "$port" -uroot
n="$(mysql -h "$host" -P "$port" -uroot -N -e "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='truco'")"
[ "$n" = "$esperadas" ] || { echo "ERRO: $n tabelas restauradas, esperadas $esperadas"; exit 1; }
tmp="$(mktemp -d)"; tar -C "$tmp" -xzf "$arquivos"; find "$tmp" -type f | wc -l | xargs echo "arquivos restaurados:"; rm -rf "$tmp"
echo "RESTAURAÇÃO OK: $n tabelas"
