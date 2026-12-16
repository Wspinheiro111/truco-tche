#!/bin/bash
# Teste do importador dos dados da Manus (scripts/importar-dados-manus.ts) com MySQL 8.4 DESCARTÁVEL numa porta de
# teste (nunca a de produção). Todos os dados são FICTÍCIOS e criados aqui mesmo.
#
# Como o teste sabe que o banco ficou certo sem confiar no próprio importador: os dados nascem num banco "origem",
# saem de lá com o mesmo mysqldump que a Manus usou, entram no banco "truco" pelo importador, e os dois bancos são
# comparados por um mysqldump independente (as linhas INSERT têm de ser iguais byte a byte).
# O MySQL do teste roda com fuso -03:00 e sem modo estrito de propósito: o fuso +00:00 e o modo estrito têm de vir
# da sessão do importador, não da configuração do servidor.
# Também com MySQL de verdade: a barreira que não deixa o jogo conectar durante a importação (e some quando o importador
# acaba ou cai), e o que o importador diz quando o ROLLBACK ou o COMMIT ficam sem resposta (código 3).
#
# Uso: scripts/vps-importar-smoke.sh <imagem-do-jogo>
# Exige: docker. Mostra "N ok, M falha(s)" e sai com código != 0 se houver falha.
set -u -o pipefail
IMG="${1:?imagem do jogo}"
MYSQL_IMAGE="${MYSQL_IMAGE:-mysql:8.4}"
DBP=48512                                   # porta de TESTE
PXP=48513                                   # porta de TESTE do repetidor (seção 14)
RUN="imp$$"
DB="${RUN}-db"
ROOTPW="$(head -c 18 /dev/urandom | od -An -tx1 | tr -d ' \n')"
APPPW="$(head -c 18 /dev/urandom | od -An -tx1 | tr -d ' \n')"
DIR="$(mktemp -d)" || exit 2                # pasta dos arquivos de dados (montada só para leitura no importador)
LOGS="$(mktemp -d)" || exit 2               # saídas dos comandos (fora da pasta montada)
PROXY="$(mktemp -d)" || exit 2              # programa do repetidor da seção 14 (montado só para leitura)
chmod 755 "$DIR" "$PROXY"
: > "$LOGS/todas.txt"

limpar() {
  docker rm -f "$DB" "${RUN}-queda" "${RUN}-espera" "${RUN}-carga" "${RUN}-corte" "${RUN}-proxy" "${RUN}-rb" "${RUN}-cm" >/dev/null 2>&1
  rm -rf -- "$DIR" "$LOGS" "$PROXY"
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
# O mesmo comando que a Manus usou para gerar o arquivo.
despejo() { docker exec -e MYSQL_PWD="$ROOTPW" "$DB" mysqldump -h 127.0.0.1 -P "$DBP" -uroot --no-create-info --skip-lock-tables --complete-insert --hex-blob "$@" 2>/dev/null; }
# Retrato independente dos dados de um banco: SHA-256 das linhas INSERT de um mysqldump em ordem de chave primária.
retrato() { despejo --skip-dump-date --order-by-primary "$@" | grep '^INSERT INTO' | grep -v '^INSERT INTO `__drizzle_migrations`' | sha256sum | cut -d' ' -f1; }
sha() { sha256sum "$DIR/$1" | cut -d' ' -f1; }
esquema() { docker run --rm --network host -e MYSQL_HOST=127.0.0.1 -e MYSQL_PORT="$DBP" -e MYSQL_ROOT_PASSWORD="$ROOTPW" -e MYSQL_APP_PASSWORD="$APPPW" -e MYSQL_DATABASE="$1" -e INICIALIZAR_BANCO_VAZIO=sim "$IMG" node dist/scripts/vps-banco.mjs "${2:-esquema}" >"$LOGS/esquema.txt" 2>&1; }
# Roda o importador e guarda a saída; devolve o código de saída em $c.
imp() {
  docker run --rm --network host -e MYSQL_HOST=127.0.0.1 -e MYSQL_PORT="$DBP" -e MYSQL_ROOT_PASSWORD="$ROOTPW" -v "$DIR:/importacao:ro" \
    "$IMG" node dist/scripts/importar-dados-manus.mjs "$@" >"$LOGS/saida.txt" 2>&1
  c=$?
  cat "$LOGS/saida.txt" >> "$LOGS/todas.txt"
}
# Nenhuma tabela travada e nenhuma das duas travas nomeadas do importador presa.
tabelas_soltas() { [ "$(um "SELECT CONCAT(IS_FREE_LOCK('truco_esquema_truco'), IS_FREE_LOCK('truco_importacao_instancia'))")" = 11 ] && [ -z "$(um "SHOW OPEN TABLES FROM truco WHERE In_use > 0")" ]; }
# Além disso, a barreira de manutenção foi tirada (init_connect vazio de novo).
sem_travas() { tabelas_soltas && [ "$(um "SELECT CONCAT('[', @@GLOBAL.init_connect, ']')")" = "[]" ]; }
# O jogo (truco_app) consegue conectar e rodar um comando.
jogo_conecta() { [ "$(docker exec -e MYSQL_PWD="$APPPW" "$DB" mysql -h 127.0.0.1 -P "$DBP" -utruco_app -N -e 'SELECT 1' 2>/dev/null)" = 1 ]; }
# A barreira está valendo: o importador segura a trava nomeada dela e o init_connect está posto.
barreira_ativa() { [ "$(um "SELECT IS_USED_LOCK('truco_importacao_instancia') IS NOT NULL AND @@GLOBAL.init_connect <> ''")" = 1 ]; }
# A barreira ficou escrita no init_connect, mas sem a trava do importador: não recusa ninguém.
barreira_inerte() { [ "$(um "SELECT CONCAT(IS_FREE_LOCK('truco_importacao_instancia'), @@GLOBAL.init_connect LIKE 'SET @truco_manutencao = %')")" = 11 ] && jogo_conecta; }
# recusa <código> <descrição> <mensagem exata> <argumentos do importador...>: código e mensagem certos, banco de destino
# IGUAL ao de antes (retrato), nenhuma trava nem barreira sobrando e o jogo conseguindo conectar de novo.
recusa() {
  local rc="$1" desc="$2" msg="$3" antes depois; shift 3
  antes="$(retrato truco)"
  imp "$@"
  depois="$(retrato truco)"
  if [ "$c" = "$rc" ] && grep -qF -- "$msg" "$LOGS/saida.txt" && [ "$antes" = "$depois" ] && sem_travas && jogo_conecta; then
    ok "$desc: recusado ($rc), banco igual ao de antes, nenhuma trava nem barreira sobrando, jogo conecta"
  else
    falha "$desc (código $c, esperado $rc; banco $([ "$antes" = "$depois" ] && echo igual || echo DIFERENTE))"; mostra
  fi
}
# Importador em segundo plano, para olhar o banco enquanto ele roda: imp_fundo <container> <porta> <argumentos...>.
# fim_do_importador <container> espera acabar, guarda a saída e põe o código de saída em $c.
imp_fundo() {
  local nome="$1" porta="$2"; shift 2
  docker run -d --name "$nome" --network host -e MYSQL_HOST=127.0.0.1 -e MYSQL_PORT="$porta" -e MYSQL_ROOT_PASSWORD="$ROOTPW" -v "$DIR:/importacao:ro" \
    "$IMG" node dist/scripts/importar-dados-manus.mjs "$@" >/dev/null
}
fim_do_importador() {
  c="$(timeout 300 docker wait "$1" 2>/dev/null)"
  docker logs "$1" >"$LOGS/saida.txt" 2>&1
  cat "$LOGS/saida.txt" >> "$LOGS/todas.txt"
  docker rm -f "$1" >/dev/null 2>&1
}
# A carga começou: a transação do importador já modificou linhas.
carga_em_andamento() { esperar "SELECT COALESCE(MAX(trx_rows_modified), 0) > 0 FROM information_schema.innodb_trx" 1; }
DESFEITA="A carga foi desfeita (ROLLBACK confirmado): as linhas do banco são as de antes; os contadores AUTO_INCREMENT podem ter avançado."
# Sessão extra no MySQL, em segundo plano; some com matar_sessoes.
sessao() { docker exec -d -e MYSQL_PWD="$2" "$DB" mysql -h 127.0.0.1 -P "$DBP" -u"$1" -e "$3"; }
matar_sessoes() { local id; for id in $(um "SELECT ID FROM information_schema.processlist WHERE INFO LIKE '%SLEEP(300)%' AND ID <> CONNECTION_ID()"); do um "KILL $id" >/dev/null; done; }
esperar() { local n; for n in $(seq 1 100); do [ "$(um "$1")" = "$2" ] && return 0; sleep 0.2; done; return 1; }

# 1. MySQL descartável só em loopback, com fuso -03:00 e sem modo estrito no servidor.
docker run -d --name "$DB" --network host -e MYSQL_ROOT_PASSWORD="$ROOTPW" "$MYSQL_IMAGE" \
  --bind-address=127.0.0.1 --port="$DBP" --mysqlx=OFF --character-set-server=utf8mb4 --collation-server=utf8mb4_unicode_ci \
  --default-time-zone=-03:00 --sql-mode=NO_ENGINE_SUBSTITUTION >/dev/null || exit 2
no_ar() { local n; for n in $(seq 1 90); do [ "$(um 'SELECT 1')" = 1 ] && return 0; sleep 2; done; return 1; }
essencial "MySQL 8.4 descartável no ar (127.0.0.1:$DBP)" no_ar
confere "servidor do teste com fuso -03:00 e sem modo estrito" test "$(um 'SELECT CONCAT(@@global.time_zone, "/", @@global.sql_mode)')" = "-03:00/NO_ENGINE_SUBSTITUTION"

# 2. Três bancos com o esquema do jogo: origem (faz o papel da Manus), origem2 (dados ruins) e truco (destino).
essencial "esquema do jogo no banco origem" esquema origem
essencial "esquema do jogo no banco origem2" esquema origem2
essencial "esquema do jogo no banco truco (destino) e usuário truco_app" esquema truco
TABELAS="$(um "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='truco'")"

# 3. Dados fictícios na origem, com os casos que costumam quebrar uma carga: aspas, barra, quebra de linha, tab, byte
# nulo, Ctrl-Z, emoji, acento, texto vazio x NULL, texto que parece SQL, texto longo, id alto, data, milissegundos.
cat > "$LOGS/semente.sql" <<'SQL'
SET NAMES utf8mb4;
SET time_zone = '+00:00';
INSERT INTO users (id, openId, name, email, pinHash, loginMethod, googleLinked, role, createdAt, updatedAt, lastSignedIn) VALUES
 (1,'ficticio-1','Ana Ficticia','ana.ficticia@exemplo.invalid','$2b$10$ficticioficticioficticioficticioficticioficticiofic','local',0,'admin','2026-01-02 03:04:05','2026-01-02 03:04:05',NULL),
 (2,'ficticio-2','Zé d\'Água "Galo" \\ barra','ze.ficticio@exemplo.invalid',NULL,'google',1,'user','2026-02-03 04:05:06','2026-02-03 04:05:06','2026-03-04 05:06:07'),
 (3,'ficticio-3',NULL,NULL,NULL,NULL,0,'user','2026-01-01 00:00:00','2026-01-01 00:00:00',NULL),
 (5,'ficticio-5','','',NULL,'email',0,'user','2026-06-30 23:59:59','2026-06-30 23:59:59',NULL),
 (7,'ficticio-7','\'); DROP TABLE `users`; -- */ /*!40101 SET x */ INSERT INTO `users` VALUES (1),(2',NULL,NULL,'local',0,'user','2026-01-02 03:04:05','2026-01-02 03:04:05',NULL),
 (8,'ficticio-8',CONCAT('nulo',CHAR(0 USING utf8mb4),'ctrlz',CHAR(26 USING utf8mb4),'bs',CHAR(8 USING utf8mb4),'%_fim'),NULL,NULL,'local',0,'user','2026-01-02 03:04:05','2026-01-02 03:04:05',NULL),
 (9,'ficticio-9',REPEAT('texto longo é assim 🐓 ',2400),NULL,NULL,'local',0,'user','2026-01-02 03:04:05','2026-01-02 03:04:05',NULL),
 (1920001,'ficticio-id-alto','🐓 ação\nsegunda linha\r\n\tcom tab',NULL,NULL,'local',0,'user','2026-12-16 19:45:21','2026-12-16 19:45:21',NULL);
INSERT INTO matches (id, userId, result, score) VALUES (10,1,'win','24 x 10'),(11,2,'lose','3 x 24'),(12,1920001,'win','24 x 0');
INSERT INTO friendships (requesterId, addresseeId) VALUES (1,2),(2,1920001);
INSERT INTO authRateLimits (bucketKey, hits, resetAt) VALUES ('ficticio:a',3,'2026-05-06 07:08:09.123'),('ficticio:b',0,'2026-05-06 07:08:09.000');
INSERT INTO sponsors (id, name, mediaUrl, startDate, endDate) VALUES (1,'Patrocinador Fictício','/manus-storage/ficticio.png','2026-01-31',NULL);
CREATE TABLE __drizzle_migrations (id bigint unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY, hash text NOT NULL, created_at bigint);
INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('ficticio', 1700000000000);
SQL
semear() { sql origem < "$LOGS/semente.sql" >"$LOGS/semente.txt" 2>&1; }
essencial "dados fictícios criados na origem" semear
LINHAS=16                                    # 8 users + 3 matches + 2 friendships + 2 authRateLimits + 1 sponsors
despejo origem > "$DIR/dados.sql"; chmod 644 "$DIR/dados.sql"
confere "arquivo de dados gerado pelo mysqldump (termina com 'Dump completed')" bash -c 'tail -n 1 "$1" | grep -q "^-- Dump completed on "' _ "$DIR/dados.sql"
SHA="$(sha dados.sql)"
VAZIO="$(retrato truco)"
ORIGEM="$(retrato origem)"
confere "retratos de partida: origem com dados e destino vazio são diferentes" test "$ORIGEM" != "$VAZIO"

# 4. Uso inválido: código 2, sem tocar no banco.
c="$(docker run --rm --network host -e MYSQL_HOST=127.0.0.1 -e MYSQL_PORT="$DBP" "$IMG" node dist/scripts/importar-dados-manus.mjs conferir --arquivo /importacao/dados.sql >"$LOGS/saida.txt" 2>&1; echo $?)"
if [ "$c" = 2 ] && grep -qF "Defina MYSQL_ROOT_PASSWORD." "$LOGS/saida.txt"; then ok "sem MYSQL_ROOT_PASSWORD: código 2"; else falha "sem MYSQL_ROOT_PASSWORD (código $c)"; mostra; fi
c="$(docker run --rm --network host -e MYSQL_HOST=10.0.0.1 -e MYSQL_ROOT_PASSWORD="$ROOTPW" "$IMG" node dist/scripts/importar-dados-manus.mjs conferir --arquivo /importacao/dados.sql >"$LOGS/saida.txt" 2>&1; echo $?)"
if [ "$c" = 2 ] && grep -qF "MYSQL_HOST precisa ser loopback." "$LOGS/saida.txt"; then ok "MYSQL_HOST fora de loopback: código 2"; else falha "MYSQL_HOST fora de loopback (código $c)"; mostra; fi
recusa 2 "importar sem --sha256" "Falta --sha256 com os 64 caracteres que o modo conferir mostrou." importar --arquivo /importacao/dados.sql
recusa 2 "--substituir sem --apagar-linhas" "--substituir e --apagar-linhas <N> só valem juntos." importar --arquivo /importacao/dados.sql --sha256 "$SHA" --substituir
recusa 2 "arquivo que não existe" "Não deu para ler o arquivo indicado em --arquivo." conferir --arquivo /importacao/nao-existe.sql

# 5. conferir: só lê.
imp conferir --arquivo /importacao/dados.sql
if [ "$c" = 0 ] && grep -qF "sha256 $SHA," "$LOGS/saida.txt" \
   && grep -qF "o arquivo cobre as $TABELAS tabelas do banco: $LINHAS linha(s) em 5 tabela(s)" "$LOGS/saida.txt" \
   && grep -qF "fora do jogo, não entra no banco: __drizzle_migrations (1 linha(s) no arquivo)" "$LOGS/saida.txt" \
   && grep -qF "CONFERIDO: o arquivo serve para este banco. Nada foi alterado. O banco tem hoje 0 linha(s)." "$LOGS/saida.txt" \
   && grep -qF "Para importar: importar --arquivo <caminho> --sha256 $SHA" "$LOGS/saida.txt" \
   && [ "$(retrato truco)" = "$VAZIO" ] && sem_travas; then
  ok "conferir: código 0, SHA-256 igual ao do sha256sum, $LINHAS linhas em 5 tabelas, tabela do Drizzle fora, banco intocado"
else
  falha "conferir (código $c)"; mostra
fi

# 6. Recusas antes de importar (destino vazio): nada entra no banco.
recusa 1 "SHA-256 de outro arquivo" "RECUSADO: o SHA-256 do arquivo não é o de --sha256: este não é o arquivo que foi conferido. Nada foi alterado." \
  importar --arquivo /importacao/dados.sql --sha256 "$(printf '%064d' 0)"
sessao truco_app "$APPPW" "SELECT SLEEP(300)"
confere "sessão do truco_app aberta (jogo ligado)" esperar "SELECT COUNT(*) FROM information_schema.processlist WHERE USER='truco_app'" 1
recusa 1 "jogo ligado" "RECUSADO: o jogo está ligado (1 conexão(ões) do truco_app): pare o serviço app antes de importar. Nada foi alterado." \
  importar --arquivo /importacao/dados.sql --sha256 "$SHA"
matar_sessoes
confere "sessão do truco_app encerrada" esperar "SELECT COUNT(*) FROM information_schema.processlist WHERE USER='truco_app'" 0
sessao root "$ROOTPW" "SELECT GET_LOCK('truco_esquema_truco', 0), SLEEP(300)"
confere "bloqueio truco_esquema_truco tomado por outra sessão" esperar "SELECT IS_FREE_LOCK('truco_esquema_truco')" 0
antes="$(retrato truco)"; imp importar --arquivo /importacao/dados.sql --sha256 "$SHA"
if [ "$c" = 1 ] && grep -qF 'RECUSADO: outra preparação do banco "truco" está em andamento (bloqueio truco_esquema_truco). Nada foi alterado.' "$LOGS/saida.txt" \
   && [ "$(retrato truco)" = "$antes" ] && [ "$(um "SELECT IS_FREE_LOCK('truco_esquema_truco')")" = 0 ]; then
  ok "outra preparação em andamento: recusado (1), banco igual, e o bloqueio da OUTRA sessão não foi solto"
else
  falha "outra preparação em andamento (código $c)"; mostra
fi
matar_sessoes
confere "bloqueio liberado" esperar "SELECT IS_FREE_LOCK('truco_esquema_truco')" 1
# Uma transação aberta por outra sessão segura a tabela: o importador espera 30 s pela trava e recusa.
sessao root "$ROOTPW" "SET autocommit = 0; SELECT COUNT(*) FROM truco.users; SELECT SLEEP(300)"
confere "outra sessão com transação aberta em truco.users" esperar "SELECT COUNT(*) FROM information_schema.processlist WHERE INFO LIKE '%SLEEP(300)%' AND ID <> CONNECTION_ID()" 1
t0=$SECONDS
recusa 1 "banco em uso (tabela presa por outra sessão)" "RECUSADO: não deu para travar as tabelas, o banco está em uso (ER_LOCK_WAIT_TIMEOUT (1205)). Nada foi alterado." \
  importar --arquivo /importacao/dados.sql --sha256 "$SHA"
confere "a espera pela trava foi limitada (levou $((SECONDS - t0)) s, limite de 30 s do importador)" test "$((SECONDS - t0))" -lt 60
matar_sessoes

# 7. Importar no destino vazio.
imp importar --arquivo /importacao/dados.sql --sha256 "$SHA"
if [ "$c" = 0 ] && grep -qF "IMPORTADO E CONFERIDO: $LINHAS linha(s) em 5 tabela(s), lidas de volta do banco e iguais às do arquivo." "$LOGS/saida.txt"; then
  ok "importar em banco vazio: código 0, $LINHAS linhas"
else
  falha "importar em banco vazio (código $c)"; mostra
fi
DEPOIS="$(retrato truco)"
essencial "destino IGUAL à origem pelo mysqldump independente (linhas INSERT byte a byte)" test "$DEPOIS" = "$ORIGEM"
confere "nenhuma trava sobrando depois de importar" sem_travas
confere "a tabela do Drizzle não foi criada no destino" test "$(um "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='truco'")" = "$TABELAS"
confere "horário gravado em UTC mesmo com o servidor em -03:00" test "$(um "SET time_zone='+00:00'; SELECT createdAt FROM truco.users WHERE id=1920001")" = "2026-12-16 19:45:21"
confere "milissegundos preservados" test "$(um "SET time_zone='+00:00'; SELECT resetAt FROM truco.authRateLimits WHERE bucketKey='ficticio:a'")" = "2026-05-06 07:08:09.123"
confere "texto vazio continua vazio e NULL continua NULL" test "$(um "SELECT CONCAT(name IS NULL, '/', email IS NULL) FROM truco.users WHERE id IN (3,5) ORDER BY id" | tr '\n' ' ')" = "1/1 0/0 "
confere "byte nulo, Ctrl-Z e emoji gravados como na origem" test "$(um "SELECT HEX(name) FROM truco.users WHERE id=8")$(um "SELECT CHAR_LENGTH(name) FROM truco.users WHERE id=9")" = "$(um "SELECT HEX(name) FROM origem.users WHERE id=8")$(um "SELECT CHAR_LENGTH(name) FROM origem.users WHERE id=9")"
confere "próximo id de users vem depois do maior id importado" test "$(um "ANALYZE TABLE truco.users" >/dev/null; um "SELECT AUTO_INCREMENT FROM information_schema.tables WHERE table_schema='truco' AND table_name='users'")" = 1920002
confere "truco_app continua lendo o banco do jogo" test "$(docker exec -e MYSQL_PWD="$APPPW" "$DB" mysql -h 127.0.0.1 -P "$DBP" -utruco_app -N -e 'SELECT COUNT(*) FROM truco.users' 2>/dev/null)" = 8

# 8. Com dados no destino: sem --substituir recusa; com o total errado recusa; nada muda.
recusa 1 "banco com linhas, sem --substituir" "RECUSADO: o banco já tem $LINHAS linha(s). Para trocá-las pelas do arquivo: --substituir --apagar-linhas $LINHAS. Nada foi alterado." \
  importar --arquivo /importacao/dados.sql --sha256 "$SHA"
recusa 1 "--apagar-linhas com o total errado" "RECUSADO: --apagar-linhas $((LINHAS - 1)) não confere: o banco tem $LINHAS linha(s). Rode conferir de novo. Nada foi alterado." \
  importar --arquivo /importacao/dados.sql --sha256 "$SHA" --substituir --apagar-linhas "$((LINHAS - 1))"
imp conferir --arquivo /importacao/dados.sql
if [ "$c" = 0 ] && grep -qF "Para trocar as $LINHAS linha(s) do banco pelas do arquivo: importar --arquivo <caminho> --sha256 $SHA --substituir --apagar-linhas $LINHAS" "$LOGS/saida.txt"; then
  ok "conferir com dados no destino mostra o total a apagar ($LINHAS)"
else
  falha "conferir com dados no destino (código $c)"; mostra
fi

# 9. Arquivos ruins com --substituir: a carga é recusada DEPOIS de as linhas antigas terem sido apagadas dentro da
# transação, e as linhas do banco têm de voltar a ser exatamente as de antes (a mensagem diz "carga desfeita").
ruim() {  # $1 = nome do arquivo ; $2 = SQL que estraga a origem2 ; $3 = SQL que desfaz ; $4... = opções extras do mysqldump
  local nome="$1" estraga="$2" desfaz="$3"; shift 3
  sql origem2 -e "$estraga" >"$LOGS/ruim.txt" 2>&1 || { falha "preparar $nome"; sed 's/^/    | /' "$LOGS/ruim.txt"; return 1; }
  despejo "$@" origem2 > "$DIR/$nome"; chmod 644 "$DIR/$nome"
  sql origem2 -e "$desfaz" >"$LOGS/ruim.txt" 2>&1 || { falha "desfazer $nome"; sed 's/^/    | /' "$LOGS/ruim.txt"; return 1; }
}
SUBST=(--substituir --apagar-linhas "$LINHAS")
sql origem2 -e "INSERT INTO users (id, openId, name) VALUES (1,'ficticio-1','Ana Ficticia'),(2,'ficticio-2','Outro Ficticio'); INSERT INTO matches (id, userId, result, score) VALUES (10,1,'win','24 x 10');" || falha "base da origem2"
# 9a. A Manus (TiDB) compara texto com maiúscula diferente de minúscula; a VPS não. Dois valores que só diferem na caixa
# cabem lá e colidem aqui no índice único.
ruim caixa.sql "ALTER TABLE users MODIFY openId varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL; INSERT INTO users (id, openId, name) VALUES (20,'Ficticio-Caixa','sentinela-caixa-1'),(21,'ficticio-caixa','sentinela-caixa-2');" \
  "DELETE FROM users WHERE id IN (20,21); ALTER TABLE users MODIFY openId varchar(64) NOT NULL;"
recusa 1 "valor único que só difere em maiúscula/minúscula (TiDB aceita, VPS não)" "RECUSADO: a linha 4 da tabela users não entrou no banco: ER_DUP_ENTRY (1062), índice users.users_openId_unique. $DESFEITA" \
  importar --arquivo /importacao/caixa.sql --sha256 "$(sha caixa.sql)" "${SUBST[@]}"
# 9b. Linha filha sem a mãe.
ruim orfa.sql "SET FOREIGN_KEY_CHECKS = 0; INSERT INTO matches (id, userId, result, score) VALUES (30,999,'win','1 x 0');" "DELETE FROM matches WHERE id = 30;"
recusa 1 "linha filha sem a mãe (chave estrangeira)" "RECUSADO: a linha 2 da tabela matches não entrou no banco: ER_NO_REFERENCED_ROW_2 (1452), chave estrangeira matches_userId_users_id_fk. $DESFEITA" \
  importar --arquivo /importacao/orfa.sql --sha256 "$(sha orfa.sql)" "${SUBST[@]}"
# 9c. Valor maior que a coluna: o modo estrito vem da sessão do importador (o servidor do teste não é estrito).
ruim longo.sql "ALTER TABLE users MODIFY openId varchar(200) NOT NULL; INSERT INTO users (id, openId, name) VALUES (40, REPEAT('x',100), 'sentinela-longo');" \
  "DELETE FROM users WHERE id = 40; ALTER TABLE users MODIFY openId varchar(64) NOT NULL;"
recusa 1 "valor maior que a coluna (modo estrito da sessão)" "RECUSADO: a linha 3 da tabela users não entrou no banco: ER_DATA_TOO_LONG (1406), coluna openId. $DESFEITA" \
  importar --arquivo /importacao/longo.sql --sha256 "$(sha longo.sql)" "${SUBST[@]}"
# 9d. Valor fora da lista de um enum.
ruim enum.sql "ALTER TABLE matches MODIFY result varchar(10) NOT NULL; INSERT INTO matches (id, userId, result, score) VALUES (50,1,'empate','1 x 1');" \
  "DELETE FROM matches WHERE id = 50; ALTER TABLE matches MODIFY result enum('win','lose') NOT NULL;"
recusa 1 "valor fora da lista de um enum" "RECUSADO: a linha 2 da tabela matches não entrou no banco: WARN_DATA_TRUNCATED (1265), coluna result. $DESFEITA" \
  importar --arquivo /importacao/enum.sql --sha256 "$(sha enum.sql)" "${SUBST[@]}"
# 9d2. O que o MySQL aceita calado, mesmo em modo estrito, e guarda DIFERENTE do arquivo: só a leitura de volta pega.
# Enum que só difere na caixa: o MySQL guarda o valor da lista ('win'), não o do arquivo ('WIN').
ruim enum-caixa.sql "ALTER TABLE matches MODIFY result varchar(10) NOT NULL; INSERT INTO matches (id, userId, result, score) VALUES (51,1,'WIN','2 x 0');" \
  "DELETE FROM matches WHERE id = 51; ALTER TABLE matches MODIFY result enum('win','lose') NOT NULL;"
recusa 1 "enum que só difere na caixa (o MySQL aceita e guarda outro valor): pego pela leitura de volta" "RECUSADO: conferência da tabela matches: 2 linha(s) no arquivo, 2 lida(s) do banco, 1 diferente(s) nas colunas result. $DESFEITA" \
  importar --arquivo /importacao/enum-caixa.sql --sha256 "$(sha enum-caixa.sql)" "${SUBST[@]}"
# Data com milésimos numa coluna sem milésimos: o MySQL arredonda para o segundo seguinte sem erro nem aviso.
ruim fracao.sql "ALTER TABLE users MODIFY lastSignedIn timestamp(3) NULL; INSERT INTO users (id, openId, name, lastSignedIn) VALUES (61,'ficticio-fracao','sentinela-fracao','2026-01-05 12:00:00.600');" \
  "DELETE FROM users WHERE id = 61; ALTER TABLE users MODIFY lastSignedIn timestamp NULL;"
recusa 1 "data com milésimos em coluna sem milésimos (o MySQL arredonda calado): pego pela leitura de volta" "RECUSADO: conferência da tabela users: 3 linha(s) no arquivo, 3 lida(s) do banco, 1 diferente(s) nas colunas lastSignedIn. $DESFEITA" \
  importar --arquivo /importacao/fracao.sql --sha256 "$(sha fracao.sql)" "${SUBST[@]}"
# 9e. Arquivo de outra versão do jogo: coluna a mais, tabela a menos, tabela desconhecida.
ruim coluna.sql "ALTER TABLE users ADD COLUMN extra int NULL;" "ALTER TABLE users DROP COLUMN extra;"
recusa 1 "coluna que o banco não tem" "RECUSADO: as colunas da tabela users não são as do banco; só no arquivo: extra. Nada foi alterado." \
  importar --arquivo /importacao/coluna.sql --sha256 "$(sha coluna.sql)" "${SUBST[@]}"
ruim sem-tabela.sql "SELECT 1;" "SELECT 1;" --ignore-table=origem2.matches
recusa 1 "arquivo sem a seção de uma tabela" "RECUSADO: o arquivo não tem a seção da tabela matches (arquivo incompleto ou de outra versão do jogo). Nada foi alterado." \
  importar --arquivo /importacao/sem-tabela.sql --sha256 "$(sha sem-tabela.sql)" "${SUBST[@]}"
ruim tabela-a-mais.sql "CREATE TABLE outraTabela (id int PRIMARY KEY); INSERT INTO outraTabela VALUES (1);" "DROP TABLE outraTabela;"
recusa 1 "tabela que o banco não tem" "RECUSADO: a tabela outraTabela do arquivo não existe no banco. Nada foi alterado." \
  importar --arquivo /importacao/tabela-a-mais.sql --sha256 "$(sha tabela-a-mais.sql)" "${SUBST[@]}"
ruim binario.sql "CREATE TABLE __drizzle_migrations (id int PRIMARY KEY, hash varbinary(8)); INSERT INTO __drizzle_migrations VALUES (1, 0x00FF);" "DROP TABLE __drizzle_migrations;"
recusa 1 "valor binário em hexadecimal" "do arquivo: valor não suportado (só NULL, número e texto entre aspas). Nada foi alterado." \
  importar --arquivo /importacao/binario.sql --sha256 "$(sha binario.sql)" "${SUBST[@]}"
# 9f. Arquivo mexido à mão: instrução a mais, sem a última linha, cortado no meio.
awk '/^\/\*!40103 SET TIME_ZONE=@OLD_TIME_ZONE \*\/;$/ { print "DROP TABLE `users`;" } { print }' "$DIR/dados.sql" > "$DIR/drop.sql"
sed '$d' "$DIR/dados.sql" > "$DIR/sem-fim.sql"
head -c "$(($(stat -c %s "$DIR/dados.sql") / 2))" "$DIR/dados.sql" > "$DIR/cortado.sql"
chmod 644 "$DIR/drop.sql" "$DIR/sem-fim.sql" "$DIR/cortado.sql"
recusa 1 "arquivo com DROP TABLE" "do arquivo: instrução não reconhecida. Nada foi alterado." importar --arquivo /importacao/drop.sql --sha256 "$(sha drop.sql)" "${SUBST[@]}"
confere "a tabela users continua existindo depois do arquivo com DROP TABLE" test "$(um "SELECT COUNT(*) FROM truco.users")" = 8
recusa 1 "arquivo sem a linha final do dump" 'RECUSADO: arquivo incompleto: falta a linha final "-- Dump completed on ...". Nada foi alterado.' importar --arquivo /importacao/sem-fim.sql --sha256 "$(sha sem-fim.sql)" "${SUBST[@]}"
recusa 1 "arquivo cortado no meio" "Nada foi alterado." importar --arquivo /importacao/cortado.sql --sha256 "$(sha cortado.sql)" "${SUBST[@]}"
confere "depois de todas as recusas o destino segue igual à origem" test "$(retrato truco)" = "$ORIGEM"

# 9g. Tipos conferidos no ESQUEMA do destino, haja ou não valor para a coluna. O arquivo traz a coluna com NULL em todas
# as linhas (ou a tabela sem linha nenhuma): pelos valores passaria; pelo esquema é recusado, no conferir e no importar.
tipo_no_esquema() {  # $1 = descrição ; $2 = tabela ; $3 = definição da coluna ; $4 = tipo que a mensagem mostra
  local desc="$1" tab="$2" def="$3" tipo="$4" msg
  sql -e "ALTER TABLE origem2.$tab ADD COLUMN anexo $def NULL; ALTER TABLE truco.$tab ADD COLUMN anexo $def NULL;" >"$LOGS/ruim.txt" 2>&1 || { falha "preparar $desc"; sed 's/^/    | /' "$LOGS/ruim.txt"; return 1; }
  despejo origem2 > "$DIR/tipo.sql"; chmod 644 "$DIR/tipo.sql"
  msg="RECUSADO: a coluna anexo da tabela $tab do banco é do tipo $tipo, que o importador não carrega. Nada foi alterado."
  recusa 1 "$desc (conferir)" "$msg" conferir --arquivo /importacao/tipo.sql
  recusa 1 "$desc (importar)" "$msg" importar --arquivo /importacao/tipo.sql --sha256 "$(sha tipo.sql)" "${SUBST[@]}"
  sql -e "ALTER TABLE origem2.$tab DROP COLUMN anexo; ALTER TABLE truco.$tab DROP COLUMN anexo;" >"$LOGS/ruim.txt" 2>&1 || { falha "desfazer $desc"; sed 's/^/    | /' "$LOGS/ruim.txt"; return 1; }
}
tipo_no_esquema "coluna BLOB só com NULL" users blob blob
tipo_no_esquema "coluna DECIMAL só com NULL" matches "decimal(10,2)" decimal
confere "a tabela sponsors da origem2 está vazia (o arquivo não traz INSERT para ela)" test "$(um "SELECT COUNT(*) FROM origem2.sponsors")" = 0
tipo_no_esquema "tabela vazia com coluna de tipo que o importador não carrega (JSON)" sponsors json json

# 9h. Chave estrangeira que cruza a fronteira do banco, nos dois sentidos. A tabela do outro banco tem o MESMO nome de uma
# daqui (users) e todas as linhas de que a carga precisa: só olhando o BANCO de cada lado dá para recusar.
sql -e "CREATE DATABASE bancoalheio; CREATE TABLE bancoalheio.users AS SELECT id FROM truco.users; ALTER TABLE bancoalheio.users ADD PRIMARY KEY (id);
  ALTER TABLE truco.matches ADD CONSTRAINT matches_alheio_fk FOREIGN KEY (userId) REFERENCES bancoalheio.users (id);" >"$LOGS/ruim.txt" 2>&1 || { falha "preparar chave para outro banco"; sed 's/^/    | /' "$LOGS/ruim.txt"; }
MSG="RECUSADO: a tabela matches tem chave estrangeira para uma tabela de OUTRO banco: o importador só carrega banco sem dependência externa. Nada foi alterado."
recusa 1 "chave estrangeira para tabela de OUTRO banco com o mesmo nome de uma daqui (conferir)" "$MSG" conferir --arquivo /importacao/dados.sql
recusa 1 "chave estrangeira para tabela de OUTRO banco com o mesmo nome de uma daqui (importar)" "$MSG" importar --arquivo /importacao/dados.sql --sha256 "$SHA" "${SUBST[@]}"
sql -e "ALTER TABLE truco.matches DROP FOREIGN KEY matches_alheio_fk; ALTER TABLE truco.matches DROP INDEX matches_alheio_fk;" >"$LOGS/ruim.txt" 2>&1
sql -e "CREATE TABLE bancoalheio.dependente AS SELECT id AS userId FROM truco.users WHERE 1 = 0;
  ALTER TABLE bancoalheio.dependente ADD CONSTRAINT dependente_fk FOREIGN KEY (userId) REFERENCES truco.users (id);" >"$LOGS/ruim.txt" 2>&1 || { falha "preparar chave vinda de outro banco"; sed 's/^/    | /' "$LOGS/ruim.txt"; }
recusa 1 "chave estrangeira que VEM de uma tabela de outro banco (importar)" "RECUSADO: uma tabela de OUTRO banco tem chave estrangeira para a tabela users deste: o importador só carrega banco sem dependência externa. Nada foi alterado." \
  importar --arquivo /importacao/dados.sql --sha256 "$SHA" "${SUBST[@]}"
sql -e "DROP DATABASE bancoalheio;" >"$LOGS/ruim.txt" 2>&1
imp conferir --arquivo /importacao/dados.sql
if [ "$c" = 0 ] && [ "$(um "SELECT COUNT(*) FROM information_schema.key_column_usage WHERE REFERENCED_TABLE_NAME IS NOT NULL AND 'bancoalheio' IN (TABLE_SCHEMA, REFERENCED_TABLE_SCHEMA)")" = 0 ]; then
  ok "sem as chaves para fora, o mesmo arquivo volta a ser aceito pelo conferir"
else
  falha "conferir depois de tirar as chaves para fora (código $c)"; mostra
fi

# 9i. Contador AUTO_INCREMENT: a recusa devolve as LINHAS, não o contador (o InnoDB não desfaz o contador no ROLLBACK e
# o importador não roda ALTER TABLE dentro da transação). O arquivo traz um id bem alto em users e, depois, uma linha
# filha sem a mãe: a carga é recusada com o id alto já inserido.
contador() { um "SET SESSION information_schema_stats_expiry = 0; SELECT AUTO_INCREMENT FROM information_schema.tables WHERE table_schema = 'truco' AND table_name = 'users'"; }
ruim contador.sql "SET FOREIGN_KEY_CHECKS = 0; INSERT INTO users (id, openId, name) VALUES (5000000,'ficticio-contador','sentinela-contador'); INSERT INTO matches (id, userId, result, score) VALUES (31,999,'win','1 x 0');" \
  "DELETE FROM matches WHERE id = 31; DELETE FROM users WHERE id = 5000000;"
C0="$(contador)"
recusa 1 "id alto (5000000) seguido de recusa da carga" "RECUSADO: a linha 2 da tabela matches não entrou no banco: ER_NO_REFERENCED_ROW_2 (1452), chave estrangeira matches_userId_users_id_fk. $DESFEITA" \
  importar --arquivo /importacao/contador.sql --sha256 "$(sha contador.sql)" "${SUBST[@]}"
C1="$(contador)"
confere "depois da recusa o contador AUTO_INCREMENT de users avançou ($C0 -> $C1), como a mensagem e o README avisam" test "$C0/$C1" = "1920002/5000001"
confere "as linhas não mudaram: o maior id de users continua 1920001 e o destino segue igual à origem" test "$(um "SELECT MAX(id) FROM truco.users")/$(retrato truco)" = "1920001/$ORIGEM"

# 10. Queda no meio da carga (processo morto com as tabelas travadas): o MySQL desfaz tudo e solta as travas.
sql origem -e "SET SESSION cte_max_recursion_depth = 40000; INSERT INTO authRateLimits (bucketKey, hits, resetAt) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 30000) SELECT CONCAT('ficticio:carga:', i), i, '2026-05-06 07:08:09.123' FROM n;" || falha "linhas de carga na origem"
despejo origem > "$DIR/grande.sql"; chmod 644 "$DIR/grande.sql"
GRANDE="$(retrato origem)"
antes="$(retrato truco)"
docker run -d --name "${RUN}-queda" --network host -e MYSQL_HOST=127.0.0.1 -e MYSQL_PORT="$DBP" -e MYSQL_ROOT_PASSWORD="$ROOTPW" -v "$DIR:/importacao:ro" \
  "$IMG" node dist/scripts/importar-dados-manus.mjs importar --arquivo /importacao/grande.sql --sha256 "$(sha grande.sql)" "${SUBST[@]}" >/dev/null
travou=nao
for _ in $(seq 1 300); do
  if [ -n "$(um "SHOW OPEN TABLES FROM truco WHERE In_use > 0")" ]; then travou=sim; break; fi
  sleep 0.05
done
carga_em_andamento
docker kill "${RUN}-queda" >/dev/null 2>&1
saiu="$(docker inspect -f '{{.State.ExitCode}}' "${RUN}-queda" 2>/dev/null)"
docker logs "${RUN}-queda" >> "$LOGS/todas.txt" 2>&1
docker rm -f "${RUN}-queda" >/dev/null 2>&1
confere "importador derrubado com as tabelas travadas (travou=$travou, código $saiu)" test "$travou/$saiu" = "sim/137"
confere "travas soltas pelo MySQL depois da queda" esperar "SELECT IS_FREE_LOCK('truco_esquema_truco')" 1
confere "depois da queda o destino é exatamente o de antes (nada pela metade)" test "$(retrato truco)" = "$antes"
confere "nenhuma tabela ficou travada depois da queda" tabelas_soltas
confere "depois da queda a barreira ficou escrita no init_connect, mas inerte: o jogo conecta" barreira_inerte

# 11. --substituir com o total certo troca tudo pelo arquivo novo, de uma vez.
imp importar --arquivo /importacao/grande.sql --sha256 "$(sha grande.sql)" "${SUBST[@]}"
if [ "$c" = 0 ] && grep -qF "IMPORTADO E CONFERIDO: $((LINHAS + 30000)) linha(s) em 5 tabela(s), lidas de volta do banco e iguais às do arquivo; $LINHAS linha(s) anteriores apagadas." "$LOGS/saida.txt"; then
  ok "--substituir com o total certo: código 0, $((LINHAS + 30000)) linhas no lugar das $LINHAS"
else
  falha "--substituir com o total certo (código $c)"; mostra
fi
confere "destino IGUAL à origem nova pelo mysqldump independente" test "$(retrato truco)" = "$GRANDE"
confere "a importação seguinte reconheceu a barreira que tinha sobrado da queda e a tirou no fim; nenhuma trava sobrando" sem_travas
confere "o jogo conecta depois da importação" jogo_conecta

# 13. Barreira de manutenção com MySQL de verdade: enquanto o importador roda, o jogo (truco_app) NÃO consegue conectar;
# quando o importador acaba (bem, recusado, derrubado ou com a conexão cortada), o jogo volta a conectar.
GR=(--substituir --apagar-linhas "$((LINHAS + 30000))")
tenta_jogo() { docker exec -e MYSQL_PWD="$APPPW" "$DB" mysql -h 127.0.0.1 -P "$DBP" -utruco_app -N -e 'SELECT 1' >/dev/null 2>&1; }
recusas_no_servidor() { docker logs "$DB" 2>&1 | grep -c "user: 'truco_app'.*init_connect command failed"; }
# 13a. Conexão do jogo iniciada DEPOIS da primeira verificação: outra sessão (root) segura truco.users, o importador
# passa pela verificação e fica esperando no LOCK TABLES. Era a janela do achado: aqui toda tentativa do jogo é recusada.
# Banco de destino da importação concorrente de 13a, criado já (o importador só espera 30 s pelo LOCK TABLES).
sql -e "CREATE DATABASE outrobanco" >/dev/null 2>&1
for t in $(um "SELECT table_name FROM information_schema.tables WHERE table_schema = 'truco' AND table_type = 'BASE TABLE'"); do sql -e "CREATE TABLE outrobanco.\`$t\` LIKE truco.\`$t\`" >/dev/null 2>&1; done
confere "banco de destino de outra importação criado na mesma instância (sem dados)" test "$(um "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = 'outrobanco'")" = "$TABELAS"
sessao root "$ROOTPW" "LOCK TABLES truco.users READ; SELECT SLEEP(300)"
confere "outra sessão segurando truco.users" esperar "SELECT COUNT(*) FROM information_schema.processlist WHERE INFO LIKE '%SLEEP(300)%' AND ID <> CONNECTION_ID()" 1
R0="$(recusas_no_servidor)"
imp_fundo "${RUN}-espera" "$DBP" importar --arquivo /importacao/grande.sql --sha256 "$(sha grande.sql)" "${GR[@]}"
confere "importador parado no LOCK TABLES, depois da primeira verificação, já com a barreira posta" \
  esperar "SELECT COUNT(*) FROM information_schema.processlist WHERE INFO LIKE 'LOCK TABLES%' AND IS_USED_LOCK('truco_importacao_instancia') = ID" 1
tentativas=0; entraram=0
for _ in 1 2 3 4 5; do
  barreira_ativa || break
  if tenta_jogo; then entraram=$((entraram + 1)); fi
  tentativas=$((tentativas + 1))
done
confere "com o importador entre a verificação e as travas, $tentativas tentativas de conexão do jogo: $entraram entraram" test "$tentativas/$entraram" = "5/0"
confere "o MySQL registrou as 5 recusas do truco_app pelo init_connect" test "$(($(recusas_no_servidor) - R0))" = 5
# A trava e o init_connect são da INSTÂNCIA: uma segunda importação, para OUTRO banco da mesma instância, é recusada na trava
# e não mexe na barreira da primeira (que segue valendo).
docker run --rm --network host -e MYSQL_HOST=127.0.0.1 -e MYSQL_PORT="$DBP" -e MYSQL_ROOT_PASSWORD="$ROOTPW" -e MYSQL_DATABASE=outrobanco -v "$DIR:/importacao:ro" \
  "$IMG" node dist/scripts/importar-dados-manus.mjs importar --arquivo /importacao/dados.sql --sha256 "$SHA" >"$LOGS/saida.txt" 2>&1
c=$?; cat "$LOGS/saida.txt" >> "$LOGS/todas.txt"
if [ "$c" = 1 ] && grep -qF "RECUSADO: outra importação está em andamento nesta instância do MySQL (bloqueio truco_importacao_instancia). Nada foi alterado." "$LOGS/saida.txt" \
   && barreira_ativa && [ "$(um "SELECT COUNT(*) FROM outrobanco.users")" = 0 ] && [ "$(um "SELECT IS_FREE_LOCK('truco_esquema_outrobanco')")" = 1 ]; then
  ok "importação concorrente para outro banco da mesma instância: recusada (1), a barreira da primeira continua valendo, o outro banco intacto e sem trava sobrando"
else
  falha "importação concorrente em outro banco (código $c)"; mostra
fi
jogo_recusado() { ! jogo_conecta; }
confere "depois da recusa da segunda, o jogo continua sendo recusado pela barreira da primeira" jogo_recusado
sql -e "DROP DATABASE outrobanco" >/dev/null 2>&1
confere "nenhuma conexão do jogo ficou aberta" esperar "SELECT COUNT(*) FROM information_schema.processlist WHERE USER='truco_app'" 0
# Outra conta sem privilégios (que não é a do jogo) não é afetada pela barreira enquanto ela vale.
um "CREATE USER 'outra_conta'@'%' IDENTIFIED BY 'senha-ficticia-da-outra-conta'" >/dev/null
confere "com a barreira ativa, outra conta (que não é a do jogo) conecta normalmente" \
  test "$(docker exec -e MYSQL_PWD='senha-ficticia-da-outra-conta' "$DB" mysql -h 127.0.0.1 -P "$DBP" -uoutra_conta -N -e 'SELECT 1' 2>/dev/null)" = 1
um "DROP USER 'outra_conta'@'%'" >/dev/null
matar_sessoes
fim_do_importador "${RUN}-espera"
if [ "$c" = 0 ] && grep -qF "IMPORTADO E CONFERIDO: $((LINHAS + 30000)) linha(s)" "$LOGS/saida.txt" && [ "$(retrato truco)" = "$GRANDE" ] && sem_travas && jogo_conecta; then
  ok "solta a outra sessão, a importação termina (0), a barreira sai e o jogo volta a conectar"
else
  falha "importação depois da espera pelo LOCK TABLES (código $c)"; mostra
fi
# 13b. Tentativas de conexão do jogo DURANTE a carga. Só conta a tentativa feita com a barreira ativa antes e depois dela.
imp_fundo "${RUN}-carga" "$DBP" importar --arquivo /importacao/grande.sql --sha256 "$(sha grande.sql)" "${GR[@]}"
confere "carga em andamento (linhas já modificadas dentro da transação)" carga_em_andamento
contadas=0; entraram=0
while barreira_ativa; do
  if tenta_jogo; then entrou=1; else entrou=0; fi
  barreira_ativa || break
  contadas=$((contadas + 1)); entraram=$((entraram + entrou))
done
fim_do_importador "${RUN}-carga"
confere "durante a carga, $contadas tentativas de conexão do jogo: $entraram entraram" test "$contadas" -ge 3 -a "$entraram" = 0
if [ "$c" = 0 ] && [ "$(retrato truco)" = "$GRANDE" ] && sem_travas && jogo_conecta; then
  ok "a carga termina (0), a barreira sai e o jogo volta a conectar"
else
  falha "importação com tentativas de conexão durante a carga (código $c)"; mostra
fi
# 13c. Conexão do importador cortada pelo MySQL (KILL) no meio da carga: a escrita falha e o ROLLBACK não tem como ser
# confirmado. O importador não manda UNLOCK TABLES, fecha a conexão e sai com 3, sem dizer que nada foi alterado.
antes="$(retrato truco)"
imp_fundo "${RUN}-corte" "$DBP" importar --arquivo /importacao/grande.sql --sha256 "$(sha grande.sql)" "${GR[@]}"
confere "carga em andamento antes do corte" carga_em_andamento
um "KILL $(um "SELECT IS_USED_LOCK('truco_importacao_instancia')")" >/dev/null
fim_do_importador "${RUN}-corte"
if [ "$c" = 3 ] && grep -qF "RESULTADO INDETERMINADO: " "$LOGS/saida.txt" && grep -qF "e o ROLLBACK não foi confirmado (" "$LOGS/saida.txt" && grep -qF "sem UNLOCK TABLES" "$LOGS/saida.txt" \
   && ! grep -qF "Nada foi alterado" "$LOGS/saida.txt" && ! grep -qF "RECUSADO" "$LOGS/saida.txt"; then
  ok "conexão cortada no meio da carga: código 3, RESULTADO INDETERMINADO, sem afirmar que nada foi alterado"
else
  falha "conexão cortada no meio da carga (código $c)"; mostra
fi
confere "depois do corte o destino é exatamente o de antes e nenhuma tabela ficou travada" test "$(retrato truco)/$(tabelas_soltas && echo soltas)" = "$antes/soltas"
confere "a barreira ficou escrita no init_connect, mas inerte: o jogo conecta" barreira_inerte

# 14. COMMIT e ROLLBACK sem resposta, com MySQL de verdade. Entre o importador e o MySQL entra um repetidor (só neste
# teste) que estraga UMA resposta; todo o resto passa igual.
cat > "$PROXY/repetidor.mjs" <<'JS'
// repetidor.mjs <porta de escuta> <porta do MySQL> <modo>
//   rollback-erro : o ROLLBACK não chega ao MySQL; o importador recebe um erro, com a conexão ainda viva.
//   commit-perdido: o COMMIT chega ao MySQL e vale; a resposta não volta e a conexão do importador é cortada.
import net from "node:net";
const [escuta, destino, modo] = process.argv.slice(2);
net.createServer(cliente => {
  const servidor = net.connect(Number(destino), "127.0.0.1");
  let pendente = Buffer.alloc(0);
  let interceptou = false;
  let cortar = false;
  cliente.on("data", dados => {
    pendente = Buffer.concat([pendente, dados]);
    while (pendente.length >= 4) {
      const tamanho = pendente.readUIntLE(0, 3);
      if (pendente.length < 4 + tamanho) break;
      const pacote = pendente.subarray(0, 4 + tamanho);
      pendente = pendente.subarray(4 + tamanho);
      const comando = pacote[4] === 0x03 ? pacote.subarray(5).toString("latin1") : "";
      if (interceptou) console.log(`comando depois do ROLLBACK sem resposta: ${comando.split(" ").slice(0, 2).join(" ")}`);
      if (modo === "rollback-erro" && comando === "ROLLBACK") {
        const corpo = Buffer.concat([Buffer.from([0xff, 0xb5, 0x04, 0x23]), Buffer.from("HY000"), Buffer.from("texto ficticio do repetidor")]);
        const cabecalho = Buffer.alloc(4);
        cabecalho.writeUIntLE(corpo.length, 0, 3);
        cabecalho[3] = 1;
        cliente.write(Buffer.concat([cabecalho, corpo]));
        interceptou = true;
        console.log("ROLLBACK respondido com erro 1205, sem chegar ao MySQL");
        continue;
      }
      if (modo === "commit-perdido" && comando === "COMMIT") { cortar = true; console.log("COMMIT repassado ao MySQL"); }
      servidor.write(pacote);
    }
  });
  servidor.on("data", dados => {
    if (!cortar) { cliente.write(dados); return; }
    console.log("resposta do COMMIT descartada e conexão do importador cortada");
    cliente.destroy();
    setTimeout(() => servidor.destroy(), 300);
  });
  cliente.on("close", () => { console.log("importador fechou a conexão"); servidor.destroy(); });
  servidor.on("close", () => cliente.destroy());
  cliente.on("error", () => undefined);
  servidor.on("error", () => undefined);
}).listen(Number(escuta), "127.0.0.1", () => console.log("repetidor no ar"));
JS
chmod 644 "$PROXY/repetidor.mjs"
repetidor() {  # $1 = modo
  docker rm -f "${RUN}-proxy" >/dev/null 2>&1
  docker run -d --name "${RUN}-proxy" --network host -v "$PROXY:/repetidor:ro" "$IMG" node /repetidor/repetidor.mjs "$PXP" "$DBP" "$1" >/dev/null
  local n; for n in $(seq 1 50); do docker logs "${RUN}-proxy" 2>&1 | grep -q "repetidor no ar" && return 0; sleep 0.2; done; return 1
}
# 14a. ROLLBACK sem resposta com a conexão VIVA (o caso do achado): a carga falha depois de apagar e inserir linhas; o
# ROLLBACK volta com erro. Um UNLOCK TABLES nesse ponto confirmaria a carga pela metade. O importador não manda mais nada.
confere "repetidor no ar (ROLLBACK respondido com erro)" repetidor rollback-erro
antes="$(retrato truco)"
imp_fundo "${RUN}-rb" "$PXP" importar --arquivo /importacao/orfa.sql --sha256 "$(sha orfa.sql)" "${GR[@]}"
fim_do_importador "${RUN}-rb"
docker logs "${RUN}-proxy" >"$LOGS/proxy.txt" 2>&1
if [ "$c" = 3 ] && grep -qF "RESULTADO INDETERMINADO: a linha 2 da tabela matches não entrou no banco: ER_NO_REFERENCED_ROW_2 (1452), chave estrangeira matches_userId_users_id_fk; e o ROLLBACK não foi confirmado (ER_LOCK_WAIT_TIMEOUT (1205)). A conexão foi fechada à força, sem UNLOCK TABLES" "$LOGS/saida.txt" \
   && ! grep -qF "Nada foi alterado" "$LOGS/saida.txt"; then
  ok "ROLLBACK sem resposta com a conexão viva: código 3, RESULTADO INDETERMINADO, sem afirmar que nada foi alterado"
else
  falha "ROLLBACK sem resposta (código $c)"; mostra
fi
confere "o importador não mandou NENHUM comando depois do ROLLBACK sem resposta (nem UNLOCK TABLES): só fechou a conexão" \
  test "$(grep -c "ROLLBACK respondido com erro" "$LOGS/proxy.txt")/$(grep -c "comando depois do ROLLBACK" "$LOGS/proxy.txt")/$(grep -c "importador fechou a conexão" "$LOGS/proxy.txt")" = "1/0/1"
confere "com a conexão fechada o MySQL desfez a carga: destino igual ao de antes, tabelas soltas" esperar "SELECT COUNT(*) FROM truco.authRateLimits" 30002
confere "retrato do destino igual ao de antes do ROLLBACK sem resposta" test "$(retrato truco)/$(tabelas_soltas && echo soltas)" = "$antes/soltas"
confere "o jogo conecta depois do resultado indeterminado" barreira_inerte
# 14b. COMMIT executado e confirmação perdida: o banco FICA com as linhas do arquivo e o importador não tem como saber.
confere "repetidor no ar (resposta do COMMIT perdida)" repetidor commit-perdido
imp_fundo "${RUN}-cm" "$PXP" importar --arquivo /importacao/dados.sql --sha256 "$SHA" "${GR[@]}"
fim_do_importador "${RUN}-cm"
docker logs "${RUN}-proxy" >"$LOGS/proxy.txt" 2>&1
docker rm -f "${RUN}-proxy" >/dev/null 2>&1
if [ "$c" = 3 ] && grep -qF "RESULTADO INDETERMINADO: o COMMIT foi enviado e a confirmação não chegou (" "$LOGS/saida.txt" \
   && grep -qF "O banco pode estar com as linhas do arquivo ou com as de antes." "$LOGS/saida.txt" \
   && ! grep -qF "Nada foi alterado" "$LOGS/saida.txt" && ! grep -qF "RECUSADO" "$LOGS/saida.txt" && ! grep -qF "IMPORTADO E CONFERIDO" "$LOGS/saida.txt"; then
  ok "COMMIT sem confirmação: código 3, RESULTADO INDETERMINADO, sem afirmar nem recusa nem sucesso"
else
  falha "COMMIT sem confirmação (código $c)"; mostra
fi
confere "o repetidor repassou o COMMIT e descartou a resposta" test "$(grep -c "COMMIT repassado ao MySQL" "$LOGS/proxy.txt")/$(grep -c "resposta do COMMIT descartada" "$LOGS/proxy.txt")" = "1/1"
confere "o COMMIT valeu no MySQL: o destino ficou com as $LINHAS linhas do arquivo (igual à origem de antes)" esperar "SELECT COUNT(*) FROM truco.authRateLimits" 2
confere "retrato do destino igual ao do arquivo depois do COMMIT sem confirmação" test "$(retrato truco)/$(tabelas_soltas && echo soltas)" = "$ORIGEM/soltas"
confere "o jogo conecta depois do resultado indeterminado" barreira_inerte
# A saída do código 3 manda rodar o conferir e repetir o importar com o comando que ele mostrar: é o que resolve.
imp conferir --arquivo /importacao/dados.sql
confere "depois do resultado indeterminado, o conferir mostra o que há no banco e o comando a repetir" \
  grep -qF "Para trocar as $LINHAS linha(s) do banco pelas do arquivo: importar --arquivo <caminho> --sha256 $SHA --substituir --apagar-linhas $LINHAS" "$LOGS/saida.txt"
imp importar --arquivo /importacao/dados.sql --sha256 "$SHA" "${SUBST[@]}"
if [ "$c" = 0 ] && grep -qF "IMPORTADO E CONFERIDO: $LINHAS linha(s)" "$LOGS/saida.txt" && [ "$(retrato truco)" = "$ORIGEM" ] && sem_travas && jogo_conecta; then
  ok "repetindo o importar: código 0, destino igual ao arquivo, barreira tirada, jogo conecta"
else
  falha "repetir o importar depois do resultado indeterminado (código $c)"; mostra
fi

# 15. O que o importador NÃO faz com a barreira.
# 15a. Um init_connect que já exista no servidor e não seja a barreira não é substituído.
um "SET GLOBAL init_connect = 'SET @de_outra_ferramenta = 1'" >/dev/null
antes="$(retrato truco)"; imp importar --arquivo /importacao/dados.sql --sha256 "$SHA" "${SUBST[@]}"
if [ "$c" = 1 ] && grep -qF "RECUSADO: o MySQL já tem um init_connect que não é a barreira deste importador, e ele não é substituído: importe com o init_connect vazio. Nada foi alterado." "$LOGS/saida.txt" \
   && [ "$(retrato truco)" = "$antes" ] && tabelas_soltas && [ "$(um "SELECT @@GLOBAL.init_connect")" = "SET @de_outra_ferramenta = 1" ] && jogo_conecta; then
  ok "init_connect de outra ferramenta: recusado (1), banco igual e o init_connect dela intacto"
else
  falha "init_connect de outra ferramenta (código $c)"; mostra
fi
um "SET GLOBAL init_connect = ''" >/dev/null
# 15b. Conta do jogo com privilégio que pula o init_connect: a barreira não valeria, então a importação é recusada.
CONTA="$(um "SELECT CONCAT(QUOTE(user), '@', QUOTE(host)) FROM mysql.user WHERE user = 'truco_app' LIMIT 1")"
um "GRANT CONNECTION_ADMIN ON *.* TO $CONTA" >/dev/null
recusa 1 "conta do jogo com CONNECTION_ADMIN (pularia a barreira)" "RECUSADO: a conta truco_app tem privilégio administrativo de conexão (SUPER ou CONNECTION_ADMIN): a barreira de manutenção não vale para ela. Nada foi alterado." \
  importar --arquivo /importacao/dados.sql --sha256 "$SHA" "${SUBST[@]}"
um "REVOKE CONNECTION_ADMIN ON *.* FROM $CONTA" >/dev/null
# 15c. Papéis (roles): um papel com CONNECTION_ADMIN, ativado no login, também pula o init_connect e não aparece nos privilégios
# diretos da conta. Primeiro a prova de que pula; depois as recusas, antes de qualquer escrita.
BARR="SET @truco_manutencao = 18446744073709551615 + (SUBSTRING_INDEX(USER(), '@', 1) = 'truco_app' AND IS_FREE_LOCK('truco_importacao_instancia') = 0)"
um "CREATE ROLE papel_adm; GRANT CONNECTION_ADMIN ON *.* TO papel_adm; GRANT papel_adm TO $CONTA; SET DEFAULT ROLE papel_adm TO $CONTA" >/dev/null
sessao root "$ROOTPW" "SELECT GET_LOCK('truco_importacao_instancia', 0), SLEEP(300)"
confere "trava da barreira tomada à mão" esperar "SELECT IS_FREE_LOCK('truco_importacao_instancia')" 0
um "SET GLOBAL init_connect = \"$BARR\"" >/dev/null
confere "PROVA: com a barreira valendo, a conta com papel administrativo padrão conecta mesmo assim (o papel pula o init_connect)" jogo_conecta
matar_sessoes
confere "trava da barreira solta" esperar "SELECT IS_FREE_LOCK('truco_importacao_instancia')" 1
um "SET GLOBAL init_connect = ''" >/dev/null
recusa 1 "papel administrativo padrão da conta do jogo" "RECUSADO: a conta truco_app tem papel (role) atribuído: um papel pode trazer privilégio que pula a barreira de manutenção, e o jogo não usa papéis. Nada foi alterado." \
  importar --arquivo /importacao/dados.sql --sha256 "$SHA" "${SUBST[@]}"
um "SET DEFAULT ROLE NONE TO $CONTA; SET GLOBAL activate_all_roles_on_login = ON" >/dev/null
recusa 1 "papel atribuído e ativado automaticamente no login (activate_all_roles_on_login)" "RECUSADO: a conta truco_app tem papel (role) atribuído: um papel pode trazer privilégio que pula a barreira de manutenção, e o jogo não usa papéis. Nada foi alterado." \
  importar --arquivo /importacao/dados.sql --sha256 "$SHA" "${SUBST[@]}"
um "SET GLOBAL activate_all_roles_on_login = OFF; REVOKE papel_adm FROM $CONTA; SET GLOBAL mandatory_roles = 'papel_adm'" >/dev/null
recusa 1 "papel obrigatório global (mandatory_roles) com privilégio administrativo" "RECUSADO: o MySQL tem papéis obrigatórios (mandatory_roles) que valem para todas as contas, inclusive a do jogo, e podem pular a barreira de manutenção. Nada foi alterado." \
  importar --arquivo /importacao/dados.sql --sha256 "$SHA" "${SUBST[@]}"
um "SET GLOBAL mandatory_roles = ''; DROP ROLE papel_adm" >/dev/null
confere "papéis desfeitos: nenhum papel na conta e mandatory_roles vazio" test "$(um "SELECT COUNT(*) FROM mysql.role_edges")/$(um "SELECT @@GLOBAL.mandatory_roles")" = "0/"
confere "no fim: destino igual ao arquivo, nenhuma trava nem barreira sobrando, jogo lendo o banco" \
  test "$(retrato truco)/$(sem_travas && echo limpo)/$(docker exec -e MYSQL_PWD="$APPPW" "$DB" mysql -h 127.0.0.1 -P "$DBP" -utruco_app -N -e 'SELECT COUNT(*) FROM truco.users' 2>/dev/null)" = "$ORIGEM/limpo/8"

# 16. Nada do que é dado ou senha apareceu em nenhuma saída do importador.
vazou=0
for segredo in "$ROOTPW" "$APPPW" "exemplo.invalid" "Ficticia" "Galo" "sentinela" "ficticio-" "Ficticio-Caixa" '$2b$10$' "DROP TABLE" "24 x 10" "empate" "bancoalheio" "de_outra_ferramenta" "texto ficticio do repetidor"; do
  if grep -qF -- "$segredo" "$LOGS/todas.txt"; then vazou=$((vazou + 1)); echo "    | apareceu na saída: ${segredo:0:4}..."; fi
done
confere "nenhum valor de linha nem senha em $(wc -l < "$LOGS/todas.txt") linhas de saída do importador" test "$vazou" = 0

echo "$pontos ok, $falhas falha(s)"
[ "$falhas" -eq 0 ]
