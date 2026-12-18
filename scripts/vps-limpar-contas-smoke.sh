#!/bin/bash
# Teste da limpeza das contas de teste (scripts/limpar-contas-teste.ts) com MySQL 8.4 DESCARTÁVEL numa porta de teste
# (nunca a de produção). Todos os dados são FICTÍCIOS e criados aqui mesmo.
#
# O que o teste prova, com o programa que sai da imagem (dist/scripts/limpar-contas-teste.mjs) rodando como `truco_app`
# (SELECT/INSERT/UPDATE/DELETE, sem DDL) e a rotina de exclusão do próprio jogo (deleteUserById):
#   - `listar` só lê (o banco fica igual);
#   - `limpar` recusa sem --confirmo (2), sem --esperado (2) e com --esperado errado (3), sempre sem mexer no banco;
#   - com --esperado certo: conta sem histórico financeiro é apagada (com partidas e amizades), conta com saldo de
#     Pilas é desativada ("Conta removida"), e as contas de gente de verdade, o administrador (mesmo com e-mail de
#     teste), a conta que já estava removida e um e-mail example.com.br (que NÃO é de teste) ficam exatamente como
#     estavam;
#   - uma segunda rodada não acha nada; e a saída nunca traz e-mail, nome nem senha.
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

limpar() {
  docker rm -f "$DB" >/dev/null 2>&1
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

sql() { docker exec -i -e MYSQL_PWD="$ROOTPW" "$DB" mysql -h 127.0.0.1 -P "$DBP" -uroot -N -B --default-character-set=utf8mb4 "$@"; }
um() { sql -e "$1" 2>/dev/null | tr -d '\r'; }
esquema() {
  docker run --rm --network host -e MYSQL_HOST=127.0.0.1 -e MYSQL_PORT="$DBP" -e MYSQL_ROOT_PASSWORD="$ROOTPW" -e MYSQL_APP_PASSWORD="$APPPW" \
    -e MYSQL_DATABASE=truco -e INICIALIZAR_BANCO_VAZIO=sim "$IMG" node dist/scripts/vps-banco.mjs esquema >"$LOGS/esquema.txt" 2>&1
}
# Roda a limpeza como truco_app (o mesmo usuário do jogo); guarda a saída e põe o código de saída em $c.
limp() {
  docker run --rm --network host -e DATABASE_URL="mysql://truco_app:$APPPW@127.0.0.1:$DBP/truco" -e DATABASE_SSL=off -e NODE_ENV=production \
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

# 3. Uso inválido: código 2, sem tocar no banco.
limp
if [ "$c" = 2 ] && grep -qF "Uso: limpar-contas-teste.mjs listar | limpar --esperado <n> --confirmo" "$LOGS/saida.txt"; then ok "sem modo: código 2 com o uso"; else falha "sem modo (código $c)"; mostra; fi
limp apagar
if [ "$c" = 2 ]; then ok "modo desconhecido: código 2"; else falha "modo desconhecido (código $c)"; mostra; fi
limp limpar --confirmo --esperado 7 --tudo
if [ "$c" = 2 ] && grep -qF "argumento desconhecido: --tudo" "$LOGS/saida.txt" && [ "$(retrato_tudo)" = "$TUDO" ]; then ok "argumento desconhecido: código 2 e banco igual"; else falha "argumento desconhecido (código $c)"; mostra; fi

# 4. listar: só lê. 7 contas de teste (5,6,7,8,9,10,13); o administrador 11, a removida 12 e as reais ficam de fora.
limp listar
if [ "$c" = 0 ] && grep -qF -- "--- modo listar" "$LOGS/saida.txt" \
   && grep -qF "contas 13 | de teste (e-mail em domínio reservado) 7 | demais 6" "$LOGS/saida.txt" \
   && grep -qF "ids de teste: 5,6,7,8,9,10,13" "$LOGS/saida.txt" \
   && grep -qF "partidas das contas de teste: 5" "$LOGS/saida.txt" \
   && [ "$(retrato_tudo)" = "$TUDO" ]; then
  ok "listar: código 0, 7 contas de teste (5,6,7,8,9,10,13), 5 partidas delas, banco igual"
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
recusa 2 "limpar sem --confirmo" "RECUSADO: falta --confirmo; nada foi alterado" limpar --esperado 7
recusa 2 "limpar sem --esperado" "RECUSADO: falta --esperado <quantas contas>; nada foi alterado" limpar --confirmo
recusa 3 "limpar com --esperado menor" "RECUSADO: --esperado 6 não bate com 7 conta(s) de teste agora; nada foi alterado" limpar --confirmo --esperado 6
recusa 3 "limpar com --esperado maior" "RECUSADO: --esperado 28 não bate com 7 conta(s) de teste agora; nada foi alterado" limpar --confirmo --esperado 28
recusa 3 "limpar com --esperado 0" "RECUSADO: --esperado 0 não bate com 7 conta(s) de teste agora; nada foi alterado" limpar --confirmo --esperado 0

# 6. limpar de verdade, com a contagem certa.
limp limpar --confirmo --esperado 7
if [ "$c" = 0 ] && grep -qF "RESUMO apagadas 6 | desativadas (com histórico financeiro) 1 | falhas 0" "$LOGS/saida.txt" \
   && grep -qF "contas agora 7 | de teste que sobraram 0" "$LOGS/saida.txt"; then
  ok "limpar --esperado 7 --confirmo: código 0, 6 apagadas, 1 desativada (a que tinha saldo de Pilas), 0 falhas, 7 contas ficaram"
else
  falha "limpar (código $c)"; mostra
fi
confere "contas sem histórico financeiro (5,6,7,8,9,13) sumiram" test "$(um 'SELECT COUNT(*) FROM truco.users WHERE id IN (5,6,7,8,9,13)')" = 0
confere "a conta com saldo de Pilas (10) virou 'Conta removida' sem e-mail, sem senha, com o saldo mantido" \
  test "$(um "SELECT CONCAT(u.openId, '|', u.name, '|', IFNULL(u.email,'NULL'), '|', IFNULL(u.pinHash,'NULL'), '|', u.role, '|', p.balance) FROM truco.users u JOIN truco.pilasBalance p ON p.userId = u.id WHERE u.id = 10")" = "removida-10|Conta removida|NULL|NULL|user|150"
confere "partidas das contas apagadas e da desativada sumiram; as das reais ficaram (2)" test "$(um 'SELECT CONCAT((SELECT COUNT(*) FROM truco.matches WHERE userId IN (5,7,10,13)), "/", (SELECT COUNT(*) FROM truco.matches))')" = "0/2"
confere "amizades das contas de teste sumiram; a amizade entre as reais (1 e 2) ficou" test "$(um 'SELECT COUNT(*), MIN(requesterId), MIN(addresseeId) FROM truco.friendships' | tr '\t' ' ')" = "1 1 2"
confere "contas reais, administrador, conta já removida, example.com.br e a sem e-mail ficaram como estavam (incluindo partidas, amizade e saldo)" test "$(retrato_reais)" = "$REAIS"
confere "o administrador com e-mail de teste (11) continua lá, inteiro" test "$(um "SELECT CONCAT(openId, '|', name, '|', email, '|', role) FROM truco.users WHERE id = 11")" = "t-11|Teste Admin|adm@teste.local|admin"

# 7. Segunda rodada: não acha nada; limpar com --esperado 0 não faz nada e sai com 0.
DEPOIS="$(retrato_tudo)"
limp listar
if [ "$c" = 0 ] && grep -qF "de teste (e-mail em domínio reservado) 0 | demais 7" "$LOGS/saida.txt" && [ "$(retrato_tudo)" = "$DEPOIS" ]; then ok "segundo listar: 0 contas de teste, banco igual"; else falha "segundo listar (código $c)"; mostra; fi
limp limpar --confirmo --esperado 0
if [ "$c" = 0 ] && grep -qF "RESUMO apagadas 0 | desativadas (com histórico financeiro) 0 | falhas 0" "$LOGS/saida.txt" && [ "$(retrato_tudo)" = "$DEPOIS" ]; then ok "segundo limpar --esperado 0: código 0, nada feito, banco igual"; else falha "segundo limpar (código $c)"; mostra; fi
limp limpar --confirmo --esperado 7
if [ "$c" = 3 ] && [ "$(retrato_tudo)" = "$DEPOIS" ]; then ok "limpar com o número da rodada anterior: recusado (3), banco igual"; else falha "limpar com o número antigo (código $c)"; mostra; fi

# 8. A saída de todas as execuções nunca traz e-mail, nome nem senha (controle: a mesma busca acha um texto que está lá).
confere "controle da busca: acha 'RESUMO' na saída" test "$(grep -c 'RESUMO' "$LOGS/todas.txt")" -ge 1
confere "nenhuma saída tem '@'" test "$(grep -c '@' "$LOGS/todas.txt")" = 0
confere "controle da busca: acha um texto de e-mail que está num arquivo de teste" bash -c 'printf "x t5@teste.local y\n" | grep -cE "teste[.]local" | grep -qx 1'
confere "nenhuma saída tem e-mail, nome, hash de senha ou a senha do banco das contas fictícias" test "$(grep -cE "jogadores[.]com|example|exemplo|teste[.]local|test[.]local|Jogador |Teste [A-Z]|Admin Ficticio|Conta removida|[$]2b[$]|$APPPW" "$LOGS/todas.txt")" = 0

echo "$pontos ok, $falhas falha(s)"
[ "$falhas" = 0 ]
