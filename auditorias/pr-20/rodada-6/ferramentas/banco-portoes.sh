#!/bin/bash
# Banco descartável dos portões, SÓ no MySQL local de testes (contêiner truco-mysql, root/root), com o esquema do modelo
# e2e_modelo_main e sem dados. Pedido da reauditoria da rodada 6 (segurança operacional):
#   - o nome tem de ser portoes_<minúsculas, dígitos e _>: nada que se pareça com banco real passa;
#   - "criar" recusa banco que já existe (não há DROP antes de criar) e para se a criação ou a cópia do esquema falhar,
#     apagando só o banco que ele mesmo acabou de criar;
#   - "apagar" só apaga um nome portoes_ que existe, no contêiner local.
# Uso: banco-portoes.sh criar|apagar portoes_<nome>      Códigos: 0 ok; 2 recusado ou falhou.
set -euo pipefail
C=truco-mysql
MODELO="${BANCO_MODELO:-e2e_modelo_main}"   # só lido; trocado apenas no controle sintético
erro() { echo "ERRO: $*" >&2; exit 2; }
acao="${1:-}"; nome="${2:-}"
[[ "$nome" =~ ^portoes_[a-z0-9_]{1,50}$ ]] || erro "nome de banco recusado ('$nome'): só portoes_ seguido de minúsculas, dígitos e _"
[ "$(docker inspect -f '{{.State.Running}}' "$C" 2>/dev/null)" = true ] || erro "o contêiner local de testes $C não está rodando"
q() { docker exec "$C" mysql -uroot -proot -N -e "$1" 2>/dev/null; }
existe() { q "SELECT COUNT(*) FROM information_schema.schemata WHERE schema_name='$1'"; }
case "$acao" in
  criar)
    [ "$(existe "$nome")" = 0 ] || erro "o banco $nome já existe: recusado, nada foi apagado"
    n_modelo=$(q "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='$MODELO'")
    [ "${n_modelo:-0}" -gt 0 ] || erro "o modelo $MODELO não tem tabelas"
    q "CREATE DATABASE \`$nome\`" || erro "não consegui criar $nome"
    docker exec "$C" sh -c "mysqldump -uroot -proot --no-data $MODELO 2>/dev/null | mysql -uroot -proot $nome 2>/dev/null" || true
    n=$(q "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='$nome'")
    if [ "$n" != "$n_modelo" ]; then q "DROP DATABASE \`$nome\`" || true; erro "preparação incompleta de $nome: $n de $n_modelo tabelas (o banco criado agora foi apagado)"; fi
    echo "banco $nome criado no contêiner local $C: $n tabelas (esquema de $MODELO, sem dados)";;
  apagar)
    [ "$(existe "$nome")" = 1 ] || erro "o banco $nome não existe"
    q "DROP DATABASE \`$nome\`" || erro "não consegui apagar $nome"
    echo "banco $nome apagado do contêiner local $C";;
  *) erro "uso: banco-portoes.sh criar|apagar portoes_<nome>";;
esac
