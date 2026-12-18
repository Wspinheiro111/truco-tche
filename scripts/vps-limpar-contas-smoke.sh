#!/bin/bash
# Teste da limpeza das contas de teste (scripts/limpar-contas-teste.ts) com MySQL 8.4 DESCARTÁVEL numa porta de teste
# (nunca a de produção). Todos os dados são FICTÍCIOS e criados aqui mesmo.
#
# O que o teste prova, com o programa que sai da imagem (dist/scripts/limpar-contas-teste.mjs) rodando como `truco_app`
# (SELECT/INSERT/UPDATE/DELETE, sem DDL) e a rotina de exclusão do próprio jogo (deleteUserById):
#   - `listar` só lê (o banco fica igual) e mostra uma linha por conta, sem e-mail nem nome;
#   - `limpar` só age com --confirmo e com --ids IGUAL, conta por conta, às contas de teste de agora: sem --confirmo (2),
#     sem --ids (2), lista com a mesma QUANTIDADE mas outras contas (3), lista com a mais ou a menos (3), --esperado
#     (que foi trocado por --ids, 2): sempre sem mexer no banco;
#   - CONCORRÊNCIA REAL: com a limpeza já em andamento e parada na trava de uma conta, outra sessão promove uma a
#     administrador e troca o e-mail de outra pelo de uma pessoa de verdade; ao soltar a trava, a conferência DENTRO da
#     transação RECUSA as duas (código 1) e nenhuma é alterada; as demais são apagadas (ou desativadas, se tinham saldo);
#   - as contas de gente de verdade, o administrador (mesmo com e-mail de teste), a conta que já estava removida e um
#     e-mail example.com.br (que NÃO é de teste) ficam exatamente como estavam;
#   - falha de conexão e senha errada dão erro SEM o texto do erro do banco nem a senha; sem DATABASE_URL, código 2;
#   - a saída de todas as execuções nunca traz e-mail, nome nem senha.
#
# Uso: scripts/vps-limpar-contas-smoke.sh <imagem-do-jogo>
# Exige: docker. Mostra "N ok, M falha(s)" e sai com código != 0 se houver falha.
set -u -o pipefail
IMG="${1:?imagem do jogo}"
MYSQL_IMAGE="${MYSQL_IMAGE:-mysql:8.4}"
DBP=48512                                   # porta de TESTE (a mesma do teste do importador; nunca rodam juntos)
RUN="lct$$"
DB="${RUN}-db"
ROOTPW="$(head -c 18 /dev/urandom | od -An -tx1 | tr -d ' \n')"
APPPW="$(head -c 18 /dev/urandom | od -An -tx1 | tr -d ' \n')"
LOGS="$(mktemp -d)" || exit 2
: > "$LOGS/todas.txt"
APID=""

limpar() {
  exec 7>&- 2>/dev/null
  [ -n "$APID" ] && kill "$APID" 2>/dev/null
  docker rm -f "$DB" "${RUN}-corrida" >/dev/null 2>&1
  rm -rf -- "$LOGS"
}
trap limpar EXIT

pontos=0; falhas=0
ok() { pontos=$((pontos + 1)); echo "ok $pontos - $1"; }
falha() { falhas=$((falhas + 1)); echo "FALHOU - $1"; }
confere() { local desc="$1"; shift; if "$@"; then ok "$desc"; else falha "$desc"; fi; }
essencial() {
  local desc="$1"; shift
  if "$@"; then ok "$desc"; return 0; fi
  falha "$desc"; echo "$pontos ok, $falhas falha(s); parado em: $desc"
  exit 1
}
mostra() { sed 's/^/    | /' "$LOGS/saida.txt"; }
# igual <descrição> <esperado> <real>: só texto fictício (números e rótulos), por isso o valor pode ser mostrado.
igual() { if [ "$3" = "$2" ]; then ok "$1"; else falha "$1 (esperado '$2', veio '$3')"; fi; }

sql() { docker exec -i -e MYSQL_PWD="$ROOTPW" "$DB" mysql -h 127.0.0.1 -P "$DBP" -uroot -N -B --default-character-set=utf8mb4 "$@"; }
um() { sql -e "$1" 2>/dev/null | tr -d '\r'; }
esperar() { local n; for n in $(seq 1 150); do [ "$(um "$1")" = "$2" ] && return 0; sleep 0.2; done; return 1; }
esquema() {
  docker run --rm --network host -e MYSQL_HOST=127.0.0.1 -e MYSQL_PORT="$DBP" -e MYSQL_ROOT_PASSWORD="$ROOTPW" -e MYSQL_APP_PASSWORD="$APPPW" \
    -e MYSQL_DATABASE=truco -e INICIALIZAR_BANCO_VAZIO=sim "$IMG" node dist/scripts/vps-banco.mjs esquema >"$LOGS/esquema.txt" 2>&1
}
URL_APP="mysql://truco_app:$APPPW@127.0.0.1:$DBP/truco"
# Roda a limpeza como truco_app (o mesmo usuário do jogo); guarda a saída e põe o código de saída em $c.
limp() {
  docker run --rm --network host -e DATABASE_URL="$URL_APP" -e DATABASE_SSL=off -e NODE_ENV=production \
    "$IMG" node dist/scripts/limpar-contas-teste.mjs "$@" >"$LOGS/saida.txt" 2>&1
  c=$?
  cat "$LOGS/saida.txt" >> "$LOGS/todas.txt"
}
# Retratos do banco: SHA-256 do que as consultas devolvem (nada disto é impresso).
retrato_tudo() { um "SELECT id, openId, IFNULL(name,'~'), IFNULL(email,'~'), role, IFNULL(pinHash,'~') FROM truco.users ORDER BY id; SELECT userId, result, score FROM truco.matches ORDER BY id; SELECT requesterId, addresseeId, status FROM truco.friendships ORDER BY id; SELECT userId, balance FROM truco.pilasBalance ORDER BY userId" | sha256sum | cut -d' ' -f1; }
retrato_reais() { um "SELECT id, openId, IFNULL(name,'~'), IFNULL(email,'~'), role, IFNULL(pinHash,'~') FROM truco.users WHERE id IN (1,2,3,4,11,12) ORDER BY id; SELECT userId, result, score FROM truco.matches WHERE userId IN (1,2) ORDER BY id; SELECT requesterId, addresseeId FROM truco.friendships WHERE requesterId IN (1,2) AND addresseeId IN (1,2); SELECT userId, balance FROM truco.pilasBalance WHERE userId = 1" | sha256sum | cut -d' ' -f1; }
no_ar() { local n; for n in $(seq 1 90); do [ "$(um 'SELECT 1')" = 1 ] && return 0; sleep 2; done; return 1; }

# 1. MySQL descartável só em loopback + esquema do jogo + usuário truco_app.
docker run -d --name "$DB" --network host -e MYSQL_ROOT_PASSWORD="$ROOTPW" "$MYSQL_IMAGE" \
  --bind-address=127.0.0.1 --port="$DBP" --mysqlx=OFF --character-set-server=utf8mb4 --collation-server=utf8mb4_unicode_ci >/dev/null || exit 2
essencial "MySQL 8.4 descartável no ar (127.0.0.1:$DBP)" no_ar
essencial "esquema do jogo no banco truco e usuário truco_app" esquema

# 2. Contas fictícias. Reais: 1 (admin), 2, 3 (example.com.br NÃO é de teste), 4 (sem e-mail). Já removida: 12.
#    Administrador com e-mail de teste: 11 (nunca entra). De teste: 5, 6 (maiúsculas), 7, 8, 9, 13 e 10 (com saldo de Pilas).
cat > "$LOGS/semente.sql" <<'SQL'
INSERT INTO users (id, openId, name, email, role, pinHash) VALUES
 (1,'real-1','Admin Ficticio','dono@jogadores.com.br','admin','$2b$10$ficticioficticioficticioficticioficticioficticiofic'),
 (2,'real-2','Jogador Dois','dois@jogadores.com.br','user',NULL),
 (3,'real-3','Jogador Tres','tres@example.com.br','user',NULL),
 (4,'real-4','Jogador Quatro',NULL,'user',NULL),
 (5,'t-5','Teste Cinco','t5@teste.local','user',NULL),
 (6,'t-6','Teste Seis','T6@TESTE.LOCAL','user',NULL),
 (7,'t-7','Teste Sete','t7@test.local','user',NULL),
 (8,'t-8','Teste Oito','t8@exemplo.invalid','user',NULL),
 (9,'t-9','Teste Nove','t9@example.com','user',NULL),
 (10,'t-10','Teste Dez','t10@sub.test.local','user',NULL),
 (11,'t-11','Teste Admin','adm@teste.local','admin',NULL),
 (12,'removida-12','Conta removida',NULL,'user',NULL),
 (13,'t-13','Teste Treze','t13@x.example.org','user',NULL);
INSERT INTO matches (userId, result, score) VALUES (1,'win','12-5'),(2,'lose','5-12'),(5,'win','12-0'),(5,'lose','3-12'),(7,'win','12-1'),(10,'win','12-2'),(13,'lose','1-12');
INSERT INTO friendships (requesterId, addresseeId, status) VALUES (1,2,'accepted'),(5,7,'accepted'),(1,5,'pending'),(2,10,'accepted');
INSERT INTO pilasBalance (userId, balance) VALUES (10, 150), (1, 40);
SQL
semear() { sql truco < "$LOGS/semente.sql" >"$LOGS/semente.txt" 2>&1; }
essencial "contas fictícias criadas" semear
confere "13 contas, 7 matches, 4 amizades, 2 saldos de Pilas" test "$(um 'SELECT CONCAT((SELECT COUNT(*) FROM truco.users), "/", (SELECT COUNT(*) FROM truco.matches), "/", (SELECT COUNT(*) FROM truco.friendships), "/", (SELECT COUNT(*) FROM truco.pilasBalance))')" = "13/7/4/2"
TUDO="$(retrato_tudo)"
REAIS="$(retrato_reais)"
confere "retrato das contas reais não é vazio (controle)" test "$REAIS" != "$(printf '' | sha256sum | cut -d' ' -f1)"
# Controle dos retratos: mexer numa linha real muda os dois; desfazer volta ao mesmo valor.
um "UPDATE truco.users SET name = 'Alterado' WHERE id = 2" >/dev/null
confere "controle: o retrato muda quando uma conta real muda" test "$(retrato_tudo)" != "$TUDO" -a "$(retrato_reais)" != "$REAIS"
um "UPDATE truco.users SET name = 'Jogador Dois' WHERE id = 2" >/dev/null
confere "controle: desfeita a mudança, os retratos voltam ao que eram" test "$(retrato_tudo)" = "$TUDO" -a "$(retrato_reais)" = "$REAIS"

# 3. Uso inválido: código 2, sem tocar no banco, sem repetir o que foi digitado.
limp
if [ "$c" = 2 ] && grep -qF "Uso: limpar-contas-teste.mjs listar | limpar --ids" "$LOGS/saida.txt"; then ok "sem modo: código 2 com o uso"; else falha "sem modo (código $c)"; mostra; fi
limp apagar
if [ "$c" = 2 ]; then ok "modo desconhecido: código 2"; else falha "modo desconhecido (código $c)"; mostra; fi
limp limpar --confirmo --ids 5,6,7,8,9,10,13 --segredo-do-fulano
if [ "$c" = 2 ] && grep -qF "argumento desconhecido" "$LOGS/saida.txt" && ! grep -qF "segredo-do-fulano" "$LOGS/saida.txt" && [ "$(retrato_tudo)" = "$TUDO" ]; then ok "argumento desconhecido: código 2, sem repetir o argumento, banco igual"; else falha "argumento desconhecido (código $c)"; mostra; fi
limp limpar --confirmo --ids 5,6,joao@teste.local
if [ "$c" = 2 ] && grep -qF "valor inválido em --ids" "$LOGS/saida.txt" && ! grep -qF "joao" "$LOGS/saida.txt" && [ "$(retrato_tudo)" = "$TUDO" ]; then ok "--ids inválido: código 2, sem repetir o valor, banco igual"; else falha "--ids inválido (código $c)"; mostra; fi
limp limpar --confirmo --ids 5,5
if [ "$c" = 2 ] && grep -qF "valor inválido em --ids" "$LOGS/saida.txt"; then ok "--ids com número repetido: código 2"; else falha "--ids repetido (código $c)"; mostra; fi
limp limpar --confirmo --esperado 7
if [ "$c" = 2 ] && grep -qF "o --esperado foi trocado por --ids" "$LOGS/saida.txt" && [ "$(retrato_tudo)" = "$TUDO" ]; then ok "--esperado (antigo): código 2 dizendo que virou --ids, banco igual"; else falha "--esperado antigo (código $c)"; mostra; fi
c="$(docker run --rm --network host -e DATABASE_SSL=off "$IMG" node dist/scripts/limpar-contas-teste.mjs listar >"$LOGS/saida.txt" 2>&1; echo $?)"
if [ "$c" = 2 ] && grep -qF "sem DATABASE_URL" "$LOGS/saida.txt"; then ok "sem DATABASE_URL: código 2"; else falha "sem DATABASE_URL (código $c)"; mostra; fi
cat "$LOGS/saida.txt" >> "$LOGS/todas.txt"

# 3b. Falha de conexão: erro com o CÓDIGO do MySQL ou da rede e nada mais (nem a senha, nem o usuário, nem a mensagem).
c="$(docker run --rm --network host -e DATABASE_URL="mysql://truco_app:senhaerrada@127.0.0.1:$DBP/truco" -e DATABASE_SSL=off "$IMG" node dist/scripts/limpar-contas-teste.mjs listar >"$LOGS/saida.txt" 2>&1; echo $?)"
if [ "$c" = 1 ] && grep -qF "ERRO (ER_ACCESS_DENIED_ERROR)" "$LOGS/saida.txt" && ! grep -qiE "senhaerrada|truco_app|using password|access denied" "$LOGS/saida.txt"; then ok "senha errada: código 1, só o código ER_ACCESS_DENIED_ERROR, sem senha, usuário nem mensagem"; else falha "senha errada (código $c)"; mostra; fi
cat "$LOGS/saida.txt" >> "$LOGS/todas.txt"
c="$(docker run --rm --network host -e DATABASE_URL="mysql://truco_app:x@127.0.0.1:48599/truco" -e DATABASE_SSL=off "$IMG" node dist/scripts/limpar-contas-teste.mjs listar >"$LOGS/saida.txt" 2>&1; echo $?)"
if [ "$c" = 1 ] && grep -qF "ERRO (ECONNREFUSED)" "$LOGS/saida.txt" && ! grep -qiE "127[.]0[.]0[.]1|48599" "$LOGS/saida.txt"; then ok "banco fora do ar: código 1, só ECONNREFUSED, sem endereço nem porta"; else falha "banco fora do ar (código $c)"; mostra; fi
cat "$LOGS/saida.txt" >> "$LOGS/todas.txt"

# 4. listar: só lê. 7 contas de teste (5,6,7,8,9,10,13); o administrador 11, a removida 12 e as reais ficam de fora.
limp listar
if [ "$c" = 0 ] && grep -qF -- "--- modo listar" "$LOGS/saida.txt" \
   && grep -qF "contas 13 | de teste (e-mail em domínio reservado) 7 | demais 6" "$LOGS/saida.txt" \
   && grep -qF "ids de teste: 5,6,7,8,9,10,13" "$LOGS/saida.txt" \
   && grep -qE "^id 5 \| domínio local \| partidas 2 \| histórico financeiro não \(será apagada\) \| criada [0-9]{4}-[0-9]{2}-[0-9]{2} \| último acesso nunca$" "$LOGS/saida.txt" \
   && grep -qE "^id 9 \| domínio example.com \| partidas 0 \| histórico financeiro não" "$LOGS/saida.txt" \
   && grep -qE "^id 10 \| domínio local \| partidas 1 \| histórico financeiro sim \(será desativada\)" "$LOGS/saida.txt" \
   && grep -qE "^id 13 \| domínio example.org \| partidas 1 \|" "$LOGS/saida.txt" \
   && grep -qF "partidas das contas de teste: 5" "$LOGS/saida.txt" \
   && [ "$(grep -c '^id [0-9]* |' "$LOGS/saida.txt")" = 7 ] \
   && [ "$(retrato_tudo)" = "$TUDO" ]; then
  ok "listar: código 0, 7 linhas (5,6,7,8,9,10,13) com classe do domínio, partidas e histórico financeiro, banco igual"
else
  falha "listar (código $c)"; mostra
fi

# 5. limpar recusado: nada muda.
recusa() {  # recusa <código> <descrição> <trecho da mensagem> <argumentos...>
  local rc="$1" desc="$2" msg="$3"; shift 3
  limp "$@"
  if [ "$c" = "$rc" ] && grep -qF -- "$msg" "$LOGS/saida.txt" && [ "$(retrato_tudo)" = "$TUDO" ] && [ "$(retrato_reais)" = "$REAIS" ]; then
    ok "$desc: recusado ($rc), banco igual ao de antes"
  else
    falha "$desc (código $c, esperado $rc)"; mostra
  fi
}
recusa 2 "limpar sem --confirmo" "RECUSADO: falta --confirmo; nada foi alterado" limpar --ids 5,6,7,8,9,10,13
recusa 2 "limpar sem --ids" "RECUSADO: falta --ids <a lista do listar>" limpar --confirmo
recusa 3 "lista com uma conta a menos (falta a 13)" "faltam na lista: 13 | a mais na lista: nenhuma" limpar --confirmo --ids 5,6,7,8,9,10
recusa 3 "lista com uma conta a mais (14)" "faltam na lista: nenhuma | a mais na lista: 14" limpar --confirmo --ids 5,6,7,8,9,10,13,14
recusa 3 "MESMA QUANTIDADE, outras contas (a removida 12 no lugar da 13)" "faltam na lista: 13 | a mais na lista: 12" limpar --confirmo --ids 5,6,7,8,9,10,12
recusa 3 "administrador com e-mail de teste (11) na lista no lugar da 13" "faltam na lista: 13 | a mais na lista: 11" limpar --confirmo --ids 5,6,7,8,9,10,11
recusa 3 "conta real (2) na lista no lugar da 13" "faltam na lista: 13 | a mais na lista: 2" limpar --confirmo --ids 5,6,7,8,9,10,2
recusa 3 "lista de outro tamanho (28 contas, como se esperava)" "RECUSADO: --ids não bate com as contas de teste de agora" limpar --confirmo --ids 5,6,7,8,9,10,13,14,15,16,17,18,19,20,21,22,23,24,25,26,27,28,29,30,31,32,33,34

# 6. CORRIDA REAL. Uma sessão de outra pessoa (A) trava as linhas das contas 7 e 9, a limpeza começa e anda até parar na
#    trava da 7 (as contas 5 e 6, antes dela, já foram); então A promove a 9 a administrador e troca o e-mail da 7 pelo de
#    uma pessoa de verdade, e solta. A conferência DENTRO da transação tem de recusar as duas, sem alterar nenhuma.
mkfifo "$LOGS/a.fifo"
docker exec -i -e MYSQL_PWD="$ROOTPW" "$DB" mysql -h 127.0.0.1 -P "$DBP" -uroot --default-character-set=utf8mb4 < "$LOGS/a.fifo" >"$LOGS/a.txt" 2>&1 &
APID=$!
exec 7>"$LOGS/a.fifo"
a() { printf '%s\n' "$1" >&7; }
a "START TRANSACTION; SELECT id FROM truco.users WHERE id IN (7, 9) FOR UPDATE;"
confere "sessão A (outra pessoa) segurando a trava das contas 7 e 9" esperar "SELECT COUNT(*) FROM information_schema.innodb_trx WHERE trx_rows_locked > 0" 1
docker run -d --name "${RUN}-corrida" --network host -e DATABASE_URL="$URL_APP" -e DATABASE_SSL=off -e NODE_ENV=production \
  "$IMG" node dist/scripts/limpar-contas-teste.mjs limpar --confirmo --ids 5,6,7,8,9,10,13 >/dev/null
confere "a limpeza começou, apagou as contas 5 e 6 e parou na trava da 7" bash -c '
  for n in $(seq 1 150); do
    [ "$1" = "$(docker exec -e MYSQL_PWD="$2" "$3" mysql -h 127.0.0.1 -P "$4" -uroot -N -B -e "SELECT CONCAT((SELECT COUNT(*) FROM truco.users WHERE id IN (5,6)), (SELECT COUNT(*) > 0 FROM information_schema.processlist WHERE USER = \"truco_app\" AND COMMAND = \"Query\" AND INFO LIKE \"%for update%\"))" 2>/dev/null)" ] && exit 0
    sleep 0.2
  done; exit 1' _ "01" "$ROOTPW" "$DB" "$DBP"
sleep 0.3
a "UPDATE truco.users SET role = 'admin' WHERE id = 9; UPDATE truco.users SET email = 'virou@jogadores.com.br' WHERE id = 7; COMMIT;"
c="$(timeout 120 docker wait "${RUN}-corrida" 2>/dev/null)"
docker logs "${RUN}-corrida" >"$LOGS/saida.txt" 2>&1
cat "$LOGS/saida.txt" >> "$LOGS/todas.txt"
docker rm -f "${RUN}-corrida" >/dev/null 2>&1
exec 7>&-
wait "$APID" 2>/dev/null; APID=""
if [ "$c" = 1 ] \
   && grep -qF "RESUMO apagadas 4 | desativadas (com histórico financeiro) 1 | recusadas (a conta mudou de condição) 2 (ids: 7,9) | falhas 0" "$LOGS/saida.txt" \
   && grep -qF "contas agora 9 | de teste que sobraram 0" "$LOGS/saida.txt"; then
  ok "corrida: código 1, 4 apagadas (5,6,8,13), 1 desativada (10), 2 RECUSADAS pela conferência dentro da transação (7 e 9), 0 falhas"
else
  falha "corrida (código $c)"; mostra
fi
confere "corrida: a conta 9 continua lá, agora administradora, com a partida; a 7 continua com o e-mail novo e a partida" \
  test "$(um "SELECT CONCAT((SELECT CONCAT(role, '/', name) FROM truco.users WHERE id = 9), '|', (SELECT CONCAT(email, '/', name) FROM truco.users WHERE id = 7), '|', (SELECT COUNT(*) FROM truco.matches WHERE userId IN (7)))")" = "admin/Teste Nove|virou@jogadores.com.br/Teste Sete|1"
confere "corrida: as apagadas (5,6,8,13) sumiram; a 10 virou 'Conta removida' com o saldo; as reais ficaram idênticas" \
  test "$(um "SELECT CONCAT((SELECT COUNT(*) FROM truco.users WHERE id IN (5,6,8,13)), '|', (SELECT CONCAT(openId, '/', name, '/', IFNULL(email,'NULL')) FROM truco.users WHERE id = 10), '|', (SELECT balance FROM truco.pilasBalance WHERE userId = 10))")" = "0|removida-10/Conta removida/NULL|150"
confere "corrida: contas reais, administrador de e-mail de teste, conta removida, example.com.br e conta sem e-mail idênticos" test "$(retrato_reais)" = "$REAIS"

# 7. Segunda fase: as duas contas recusadas voltam a ser de teste (e-mail e papel como antes). O listar mostra só elas e a
#    limpeza com a lista certa as apaga, de modo que no fim não sobra nenhuma conta de teste.
um "UPDATE truco.users SET role = 'user' WHERE id = 9; UPDATE truco.users SET email = 't7@test.local' WHERE id = 7" >/dev/null
limp listar
if [ "$c" = 0 ] && grep -qF "ids de teste: 7,9" "$LOGS/saida.txt"; then ok "listar depois da corrida: só as contas 7 e 9"; else falha "listar depois da corrida (código $c)"; mostra; fi
TUDO="$(retrato_tudo)"   # o retrato de referência agora é o do banco depois da corrida
recusa 3 "a lista antiga (7 contas) não vale mais" "faltam na lista: nenhuma | a mais na lista: 5,6,8,10,13" limpar --confirmo --ids 5,6,7,8,9,10,13
PARCIAL="$(retrato_tudo)"
limp limpar --confirmo --ids 9,7
if [ "$c" = 0 ] && grep -qF "RESUMO apagadas 2 | desativadas (com histórico financeiro) 0 | recusadas (a conta mudou de condição) 0 | falhas 0" "$LOGS/saida.txt" \
   && grep -qF "contas agora 7 | de teste que sobraram 0" "$LOGS/saida.txt"; then
  ok "limpar --ids 9,7 --confirmo (ordem da lista não importa): código 0, 2 apagadas, nada sobrou"
else
  falha "limpar --ids 9,7 (código $c)"; mostra
fi
confere "as contas 7 e 9, com as partidas e a amizade, sumiram; o resto ficou como depois da corrida" test "$(um 'SELECT COUNT(*) FROM truco.users WHERE id IN (7,9)')" = 0
confere "reais, administradores e removidas continuam idênticos" test "$(retrato_reais)" = "$REAIS"
igual "7 contas no fim (1,2,3,4,10,11,12), 2 partidas (as da conta desativada 10 também saem), 1 amizade" "1,2,3,4,10,11,12/2/1" "$(um 'SELECT CONCAT((SELECT GROUP_CONCAT(id ORDER BY id) FROM truco.users), "/", (SELECT COUNT(*) FROM truco.matches), "/", (SELECT COUNT(*) FROM truco.friendships))')"
DEPOIS="$(retrato_tudo)"
limp listar
if [ "$c" = 0 ] && grep -qF "de teste (e-mail em domínio reservado) 0 | demais 7" "$LOGS/saida.txt" && [ "$(retrato_tudo)" = "$DEPOIS" ]; then ok "listar no fim: 0 contas de teste, banco igual"; else falha "listar no fim (código $c)"; mostra; fi
TUDO="$DEPOIS"
recusa 3 "limpar com a lista de antes, agora sem contas de teste" "faltam na lista: nenhuma | a mais na lista: 7,9" limpar --confirmo --ids 7,9
DEPOIS="$(retrato_tudo)"

# 7b. Falha INTERNA da rotina reutilizada (P3-084-R2-01): a conta 14 tem Pix e saldo (será desativada) e um gatilho faz a
#     limpeza do e-mail do pagador (que o jogo faz depois da desativação) falhar com uma mensagem que traz um texto sensível.
#     O comando tem de terminar bem (a conta foi desativada) e registrar SÓ o código do erro, não a mensagem do banco, a
#     consulta nem o e-mail do pagador. Isto prova a ligação do modo no comando; os testes de server/ provam o modo em si.
sql truco >/dev/null 2>&1 <<'SQL'
INSERT INTO users (id, openId, name, email, role) VALUES (14, 't-14', 'Teste Catorze', 't14@teste.local', 'user');
INSERT INTO pilasBalance (userId, balance, totalPurchased) VALUES (14, 50, 50);
INSERT INTO pilasPackages (id, name, pilas, priceCents, bonusPilas, active) VALUES (900, 'Pacote do teste', 100, 1000, 0, 1);
INSERT INTO pixPayments (userId, packageId, status, amountCents, pilasToCredit, credited, payerEmail) VALUES (14, 900, 'pending', 1000, 100, 0, 'pagador14@sensivel.exemplo');
CREATE TRIGGER bloqueia_limpeza_pagador BEFORE UPDATE ON pixPayments FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'SEGREDO-GATILHO-14';
SQL
confere "conta 14 com Pix, saldo e gatilho criada" test "$(um "SELECT CONCAT((SELECT COUNT(*) FROM truco.users WHERE id = 14), (SELECT COUNT(*) FROM truco.pixPayments WHERE userId = 14), (SELECT COUNT(*) FROM information_schema.triggers WHERE trigger_schema = 'truco' AND trigger_name = 'bloqueia_limpeza_pagador'))")" = "111"
limp limpar --confirmo --ids 14
if [ "$c" = 0 ] && grep -qF "RESUMO apagadas 0 | desativadas (com histórico financeiro) 1 | recusadas (a conta mudou de condição) 0 | falhas 0" "$LOGS/saida.txt" \
   && grep -qF "Limpeza do e-mail do pagador adiada" "$LOGS/saida.txt" && grep -qF "(código ER_SIGNAL_EXCEPTION)" "$LOGS/saida.txt" \
   && ! grep -qiE "SEGREDO-GATILHO|sensivel|pixPayments|payerEmail|update|params|Failed query" "$LOGS/saida.txt"; then
  ok "falha interna na limpeza do e-mail do pagador: código 0 (conta desativada), registro só com (código ER_SIGNAL_EXCEPTION), sem mensagem do banco, consulta nem e-mail"
else
  falha "falha interna na limpeza do e-mail do pagador (código $c)"; mostra
fi
igual "a conta 14 foi desativada mesmo com a falha da limpeza do e-mail do pagador (o e-mail do pagador ficou para a próxima conciliação)" "removida-14|Conta removida|1" "$(um "SELECT CONCAT(openId, '|', name, '|', (SELECT COUNT(*) FROM truco.pixPayments WHERE userId = 14 AND payerEmail IS NOT NULL)) FROM truco.users WHERE id = 14")"
um "DROP TRIGGER truco.bloqueia_limpeza_pagador; DELETE FROM truco.pixPayments WHERE userId = 14" >/dev/null

# 8. A saída de todas as execuções nunca traz e-mail, nome nem senha (controle: a mesma busca acha um texto que está lá).
confere "controle da busca: acha 'RESUMO' na saída" test "$(grep -c 'RESUMO' "$LOGS/todas.txt")" -ge 1
confere "nenhuma saída tem '@'" test "$(grep -c '@' "$LOGS/todas.txt")" = 0
confere "controle da busca: acha um texto de e-mail que está num arquivo de teste" bash -c 'printf "x t5@teste.local y\n" | grep -cE "teste[.]local" | grep -qx 1'
confere "nenhuma saída tem e-mail, nome, hash de senha ou a senha do banco das contas fictícias" test "$(grep -cE "jogadores[.]com|exemplo|teste[.]local|test[.]local|virou|Jogador |Teste [A-Z]|Admin Ficticio|Conta removida|[$]2b[$]|senhaerrada|$APPPW|$ROOTPW" "$LOGS/todas.txt")" = 0

echo "$pontos ok, $falhas falha(s)"
[ "$falhas" = 0 ]
