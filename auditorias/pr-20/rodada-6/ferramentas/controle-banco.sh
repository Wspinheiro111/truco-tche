#!/bin/bash
# Controle sintético do banco-portoes.sh e da entrada do portoes-pr20.sh (segurança operacional da rodada 6).
# Usa só o contêiner local de testes; cria e apaga apenas bancos portoes_ctrl_*.
set -u
F="$(cd "$(dirname "$0")" && pwd)"
B="$F/banco-portoes.sh"
q() { docker exec truco-mysql mysql -uroot -proot -N -e "$1" 2>/dev/null; }
existe() { q "SELECT COUNT(*) FROM information_schema.schemata WHERE schema_name='$1'"; }
ruins=0
caso() { local nome="$1" esperado="$2"; shift 2; local out; out=$("$@" 2>&1); local c=$?
  if [ "$c" = "$esperado" ]; then echo "ok     $nome: código $c"; else echo "ERRADO $nome: código $c, esperado $esperado"; ruins=$((ruins+1)); fi
  echo "         $(echo "$out" | tail -1)"; }
confere() { if eval "$2"; then echo "ok     $1"; else echo "ERRADO $1"; ruins=$((ruins+1)); fi; }
q "DROP DATABASE IF EXISTS portoes_ctrl_existente; DROP DATABASE IF EXISTS portoes_ctrl_novo; CREATE DATABASE portoes_ctrl_existente; CREATE TABLE portoes_ctrl_existente.marca (x int); INSERT INTO portoes_ctrl_existente.marca VALUES (42);"
caso "nome de banco real ('truco')"                 2 "$B" criar truco
caso "nome sem o prefixo ('e2e_modelo_main')"       2 "$B" criar e2e_modelo_main
caso "nome com maiúscula"                           2 "$B" criar portoes_Teste
caso "nome com ponto e vírgula"                     2 "$B" criar "portoes_x;drop"
caso "apagar nome sem o prefixo"                    2 "$B" apagar truco
caso "criar banco que já existe"                    2 "$B" criar portoes_ctrl_existente
confere "o banco existente continua lá, com o dado"  '[ "$(q "SELECT x FROM portoes_ctrl_existente.marca")" = 42 ]'
caso "modelo sem tabelas (não cria nada)"           2 env BANCO_MODELO=modelo_que_nao_existe "$B" criar portoes_ctrl_novo
confere "nada foi criado quando o modelo falhou"     '[ "$(existe portoes_ctrl_novo)" = 0 ]'
caso "criar banco novo"                             0 "$B" criar portoes_ctrl_novo
confere "o banco novo tem as tabelas do modelo"      '[ "$(q "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema=\"portoes_ctrl_novo\"")" = "$(q "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema=\"e2e_modelo_main\"")" ]'
caso "criar o mesmo de novo"                        2 "$B" criar portoes_ctrl_novo
caso "apagar o banco novo"                          0 "$B" apagar portoes_ctrl_novo
caso "apagar banco que não existe"                  2 "$B" apagar portoes_ctrl_novo
caso "portoes-pr20.sh com o uso antigo (3 argumentos)" 2 "$F/portoes-pr20.sh" /tmp /tmp/x portoes_qualquer
q "DROP DATABASE IF EXISTS portoes_ctrl_existente"
confere "nenhum portoes_ctrl_ sobrou"                '[ "$(q "SELECT COUNT(*) FROM information_schema.schemata WHERE schema_name LIKE \"portoes_ctrl%\"")" = 0 ]'
echo "casos errados: $ruins"
exit $([ $ruins -eq 0 ] && echo 0 || echo 1)
