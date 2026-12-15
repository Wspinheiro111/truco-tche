#!/bin/bash
# Teste de ponta a ponta da imagem da VPS (P2-073-04), com MySQL 8.4 DESCARTÁVEL e portas de teste (nunca as de produção).
# Uso: scripts/vps-smoke.sh <imagem-do-jogo> <imagem-do-backup>
# Exige: docker, curl. Sai com código != 0 no primeiro problema.
set -u -o pipefail
IMG="${1:?imagem do jogo}"; BKP="${2:?imagem do backup}"
MYSQL_IMAGE="${MYSQL_IMAGE:-mysql:8.4}"
DBP=48502; APP=48501                      # portas de TESTE
RUN="smoke$$"
ROOTPW="$(head -c 18 /dev/urandom | od -An -tx1 | tr -d ' \n')"
APPPW="$(head -c 18 /dev/urandom | od -An -tx1 | tr -d ' \n')"
JWT="$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"
PASS=0
# espera(<rc esperado>, <trecho da mensagem>, comando...): o negativo só vale com o código E o motivo certos (P3-073-R2-02)
# Atenção: com pipefail, "comando | grep -q" pode dar 141 (SIGPIPE) quando o grep fecha cedo; por isso as buscas usam <<<"$var".
espera() {
  local rc_esp="$1" msg="$2"; shift 2
  local out rc
  out="$("$@" 2>&1)"; rc=$?
  [ "$rc" = "$rc_esp" ] || { echo "$out" | tail -15; echo "esperava código $rc_esp, veio $rc: $*"; return 1; }
  grep -q -- "$msg" <<<"$out" || { echo "$out" | tail -15; echo "código $rc ok, mas faltou a mensagem '$msg'"; return 1; }
}
ok()   { echo "OK   $*"; PASS=$((PASS+1)); }
bad()  { echo "FALHA $*"; docker logs "${RUN}-app" 2>&1 | tail -30; cleanup; exit 1; }
cleanup() { docker rm -f "${RUN}-db" "${RUN}-app" "${RUN}-app2" "${RUN}-rest" "${RUN}-manus" "${RUN}-ssl" >/dev/null 2>&1; docker volume rm "${RUN}-arq" "${RUN}-bkp" "${RUN}-dbdata" >/dev/null 2>&1; }
trap cleanup EXIT
cleanup
docker volume create "${RUN}-arq" >/dev/null; docker volume create "${RUN}-bkp" >/dev/null

# 1) MySQL descartável só em loopback
docker run -d --name "${RUN}-db" --network host -e MYSQL_ROOT_PASSWORD="$ROOTPW" -e MYSQL_DATABASE=truco "$MYSQL_IMAGE" \
  --bind-address=127.0.0.1 --port=$DBP --mysqlx=OFF >/dev/null
for i in $(seq 1 90); do
  docker exec -e MYSQL_PWD="$ROOTPW" "${RUN}-db" mysqladmin ping -h 127.0.0.1 -P $DBP -uroot --silent >/dev/null 2>&1 && break; sleep 2
done
docker exec -e MYSQL_PWD="$ROOTPW" "${RUN}-db" mysqladmin ping -h 127.0.0.1 -P $DBP -uroot --silent >/dev/null 2>&1 || bad "MySQL não subiu"
ok "MySQL 8.4 descartável no ar (127.0.0.1:$DBP)"

DBENV=(-e MYSQL_HOST=127.0.0.1 -e MYSQL_PORT=$DBP -e MYSQL_ROOT_PASSWORD="$ROOTPW" -e MYSQL_APP_PASSWORD="$APPPW")
# 2) criar esquema: recusa sem a confirmação; cria em banco vazio; recusa de novo com tabelas
espera 2 "INICIALIZAR_BANCO_VAZIO=sim" docker run --rm --network host "${DBENV[@]}" "$IMG" node dist/scripts/vps-banco.mjs esquema || bad "esquema sem INICIALIZAR_BANCO_VAZIO=sim não foi recusado pelo motivo certo"
ok "esquema recusado sem INICIALIZAR_BANCO_VAZIO=sim (código 2, mensagem específica)"
docker run --rm --network host "${DBENV[@]}" -e INICIALIZAR_BANCO_VAZIO=sim "$IMG" node dist/scripts/vps-banco.mjs esquema > "/tmp/${RUN}-esq.log" 2>&1 || { cat "/tmp/${RUN}-esq.log"; bad "esquema falhou em banco vazio"; }
TABLES="$(docker exec -e MYSQL_PWD="$ROOTPW" "${RUN}-db" mysql -h 127.0.0.1 -P $DBP -uroot -N -e "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='truco'")"
[ "$TABLES" -gt 20 ] || bad "esquema criou só $TABLES tabelas"
ok "esquema criado em banco vazio ($TABLES tabelas)"
docker exec -e MYSQL_PWD="$ROOTPW" "${RUN}-db" mysql -h 127.0.0.1 -P $DBP -uroot -e "INSERT INTO users (openId, name) VALUES ('smoke-1','Smoke')" 2>/dev/null || true
espera 1 "já tem" docker run --rm --network host "${DBENV[@]}" -e INICIALIZAR_BANCO_VAZIO=sim "$IMG" node dist/scripts/vps-banco.mjs esquema || bad "esquema em banco com tabelas não foi recusado pelo motivo certo (DESTRUTIVO)"
ok "esquema RECUSADO em banco que já tem tabelas (código 1, 'já tem N tabela(s)')"
# R2-01: duas inicializações SIMULTÂNEAS num banco vazio: exatamente uma vence, a outra é recusada; o esquema sai inteiro uma vez só
CONC=(docker run --rm --network host "${DBENV[@]}" -e MYSQL_DATABASE=truco_conc -e INICIALIZAR_BANCO_VAZIO=sim "$IMG" node dist/scripts/vps-banco.mjs esquema)
"${CONC[@]}" > "/tmp/${RUN}-c1.log" 2>&1 & P1=$!
"${CONC[@]}" > "/tmp/${RUN}-c2.log" 2>&1 & P2=$!
wait $P1; R1=$?; wait $P2; R2=$?
{ [ "$R1" = 0 ] && [ "$R2" != 0 ]; } || { [ "$R1" != 0 ] && [ "$R2" = 0 ]; } || { cat /tmp/${RUN}-c1.log /tmp/${RUN}-c2.log; bad "inicializações simultâneas: esperava exatamente uma vencedora (códigos $R1 e $R2)"; }
LOSER="/tmp/${RUN}-c1.log"; [ "$R1" = 0 ] && LOSER="/tmp/${RUN}-c2.log"
grep -Eq "em andamento|já tem" "$LOSER" || { cat "$LOSER"; bad "a perdedora não foi recusada pelo motivo certo"; }
TC="$(docker exec -e MYSQL_PWD="$ROOTPW" "${RUN}-db" mysql -h 127.0.0.1 -P $DBP -uroot -N -e "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='truco_conc'")"
[ "$TC" = "$TABLES" ] || bad "esquema concorrente incompleto: $TC tabelas em vez de $TABLES"
ok "duas inicializações simultâneas: uma venceu ($TC tabelas), a outra recusada ($(grep -Eo 'em andamento|já tem' "$LOSER" | head -1))"
# o teste concorrente deixou truco_app com permissão só em truco_conc; o modo "usuario" devolve as permissões ao banco do jogo
docker exec -e MYSQL_PWD="$ROOTPW" "${RUN}-db" mysql -h 127.0.0.1 -P $DBP -uroot -e "DROP DATABASE truco_conc" || bad "não removeu truco_conc"
docker run --rm --network host "${DBENV[@]}" "$IMG" node dist/scripts/vps-banco.mjs usuario > "/tmp/${RUN}-usu.log" 2>&1 || { cat "/tmp/${RUN}-usu.log"; bad "modo usuario falhou"; }
ok "modo usuario: truco_app reapontado para o banco truco, sem tocar nas tabelas"
# usuário da aplicação: sem DDL
APPCMD=(docker exec -e MYSQL_PWD="$APPPW" "${RUN}-db" mysql -h 127.0.0.1 -P $DBP -utruco_app truco)
"${APPCMD[@]}" -N -e "SELECT 1" >/dev/null 2>&1 || bad "truco_app não conecta"
"${APPCMD[@]}" -e "CREATE TABLE teste_ddl (id int)" >/dev/null 2>&1 && bad "truco_app conseguiu CREATE TABLE"
"${APPCMD[@]}" -e "DROP TABLE users" >/dev/null 2>&1 && bad "truco_app conseguiu DROP TABLE"
ok "truco_app conecta e NÃO consegue CREATE/DROP TABLE"

# 3) jogo: loopback, porta estrita, usuário sem root
APPENV=(-e NODE_ENV=production -e BIND_HOST=127.0.0.1 -e STRICT_PORT=1 -e PORT=$APP -e DATABASE_SSL=off
  -e DATABASE_URL="mysql://truco_app:${APPPW}@127.0.0.1:${DBP}/truco" -e STORAGE_DIR=/dados/arquivos -e JWT_SECRET="$JWT"
  -e VAPID_PUBLIC_KEY=BNxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx)
docker run -d --name "${RUN}-app" --network host "${APPENV[@]}" -v "${RUN}-arq":/dados/arquivos "$IMG" >/dev/null
for i in $(seq 1 60); do curl -fsS "http://127.0.0.1:$APP/api/health" >/dev/null 2>&1 && break; sleep 1; done
curl -fsS "http://127.0.0.1:$APP/api/health" >/dev/null || bad "/api/health não respondeu"
ok "/api/health 200"
curl -fsS "http://127.0.0.1:$APP/api/health/ready" >/dev/null || bad "/api/health/ready não ficou 200 (banco)"
ok "/api/health/ready 200 (MySQL com o usuário truco_app)"
[ "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:$APP/)" = "200" ] || bad "página inicial não é 200"
ok "página inicial 200 (dist/public)"
# Lê as tabelas de sockets do kernel (o container usa a rede do host): só vale 127.0.0.1 (0100007F) na porta do jogo.
HEXPORT="$(printf '%04X' $APP)"
LISTEN4="$(docker exec "${RUN}-app" sh -c "cat /proc/net/tcp" | awk -v p=":$HEXPORT" '$4=="0A" && index($2,p) {print $2}')"
LISTEN6="$(docker exec "${RUN}-app" sh -c "cat /proc/net/tcp6" | awk -v p=":$HEXPORT" '$4=="0A" && index($2,p) {print $2}')"
grep -q "^0100007F:$HEXPORT$" <<<"$LISTEN4" || bad "não escuta em 127.0.0.1:$APP (v4='$LISTEN4')"
[ "$(echo "$LISTEN4" | grep -c .)" = "1" ] || bad "escuta em mais de um endereço IPv4: $LISTEN4"
[ -z "$LISTEN6" ] || bad "ESCUTA TAMBÉM EM IPv6: $LISTEN6"
ok "escuta SOMENTE em 127.0.0.1:$APP (IPv4 $LISTEN4, sem IPv6)"
[ "$(docker exec "${RUN}-app" id -u)" != "0" ] || bad "container roda como root"
ok "container do jogo roda sem root (uid $(docker exec "${RUN}-app" id -u))"
# porta ocupada => falha, sem trocar de porta
espera 1 "STRICT_PORT" docker run --rm --name "${RUN}-app2" --network host "${APPENV[@]}" "$IMG" || bad "segundo jogo na porta ocupada não falhou com código 1 e a mensagem de STRICT_PORT"
ok "STRICT_PORT: segundo jogo na porta ocupada falhou (código 1, mensagem de porta ocupada)"
# sem as variáveis novas (modo Manus) a porta ocupada faz trocar de porta: comportamento antigo preservado
# Modo Manus preservado: sem BIND_HOST/STRICT_PORT o jogo sobe do jeito de sempre (sem restringir interface)
docker run -d --name "${RUN}-manus" --network host -e NODE_ENV=production -e PORT=48511 -e DATABASE_SSL=off \
  -e DATABASE_URL="mysql://truco_app:${APPPW}@127.0.0.1:${DBP}/truco" -e JWT_SECRET="$JWT" "$IMG" >/dev/null
for i in $(seq 1 60); do curl -fsS "http://127.0.0.1:48511/api/health" >/dev/null 2>&1 && break; sleep 1; done
curl -fsS "http://127.0.0.1:48511/api/health" >/dev/null || bad "sem as variáveis novas o jogo não subiu"
WILD="$(docker exec "${RUN}-manus" sh -c "cat /proc/net/tcp /proc/net/tcp6 2>/dev/null" | awk -v p=":$(printf '%04X' 48511)" '$4=="0A" && index($2,p) {print $2}')"
grep -q "^00000000:" <<<"$WILD" || grep -q "^0000000000000000" <<<"$WILD" || bad "sem BIND_HOST era esperado escutar em todas as interfaces (comportamento antigo): $WILD"
ok "modo Manus preservado: sem as variáveis novas escuta como antes ($WILD)"
docker rm -f "${RUN}-manus" >/dev/null
# P3-073-R2-01: DATABASE_SSL=off com host REMOTO não abre conexão sem TLS; o processo fica de pé SEM banco e a prontidão fica 503
docker run -d --name "${RUN}-ssl" --network host -e NODE_ENV=production -e BIND_HOST=127.0.0.1 -e STRICT_PORT=1 -e PORT=48521 -e DATABASE_SSL=off \
  -e DATABASE_URL="mysql://u:p@10.9.9.9:3306/truco" -e JWT_SECRET="$JWT" "$IMG" >/dev/null
for i in $(seq 1 60); do curl -fsS "http://127.0.0.1:48521/api/health" >/dev/null 2>&1 && break; sleep 1; done
[ "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:48521/api/health/ready)" = "503" ] || bad "SSL off com host remoto: prontidão não ficou 503"
# o log do container pode chegar alguns instantes depois da resposta HTTP: espera até 15 s
for i in $(seq 1 15); do SSLLOG="$(docker logs "${RUN}-ssl" 2>&1)"; grep -q "só é permitido para MySQL em loopback" <<<"$SSLLOG" && break; sleep 1; done
grep -q "só é permitido para MySQL em loopback" <<<"$SSLLOG" || { tail -20 <<<"$SSLLOG"; bad "SSL off com host remoto: faltou o erro no log"; }
docker rm -f "${RUN}-ssl" >/dev/null
ok "DATABASE_SSL=off com host remoto: conexão recusada, erro no log, /api/health/ready 503"
# migração de arquivos da Manus: simulação (só lê o banco; nada é baixado nem gravado)
MIG="$(docker run --rm --network host -e DATABASE_SSL=off -e DATABASE_URL="mysql://truco_app:${APPPW}@127.0.0.1:${DBP}/truco" -e STORAGE_DIR=/dados/arquivos -v "${RUN}-arq":/dados/arquivos "$IMG" node dist/scripts/migrar-arquivos-manus.mjs --origem http://127.0.0.1:9 --simular)" || bad "migrar-arquivos (simulação) falhou"
grep -q '"simulados": [1-9]' <<<"$MIG" || bad "migrar-arquivos não encontrou as imagens do cliente: $MIG"
ok "migrar-arquivos --simular funciona na imagem ($(echo "$MIG" | grep -o '"total": [0-9]*'))"

# 4) armazenamento local atrás da rota
docker exec "${RUN}-app" sh -c 'mkdir -p /dados/arquivos/sponsors && printf PNGDADOS > /dados/arquivos/sponsors/abc123XY.png && ln -s /etc/passwd /dados/arquivos/sponsors/roubo99.png'
[ "$(curl -s http://127.0.0.1:$APP/manus-storage/sponsors/abc123XY.png)" = "PNGDADOS" ] || bad "mídia pública não saiu pelo disco"
ok "/manus-storage/ serve arquivo do volume"
[ "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:$APP/manus-storage/sponsors/roubo99.png)" = "404" ] || bad "symlink para /etc/passwd não deu 404"
ok "link simbólico para fora recusado (404)"
[ "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:$APP/manus-storage/certificates/tournament-1-champion.pdf)" = "401" ] || bad "certificado sem login não deu 401"
ok "certificado sem sessão: 401"

# 5) backup validado + restauração em MySQL descartável (outra porta)
# R2-03: dump GRANDE (muitas linhas) e válido não pode falhar por SIGPIPE/141 na validação
docker exec -e MYSQL_PWD="$ROOTPW" "${RUN}-db" mysql -h 127.0.0.1 -P $DBP -uroot truco -e "CREATE TABLE grande (id INT PRIMARY KEY, p VARCHAR(80)); SET SESSION cte_max_recursion_depth=200000; INSERT INTO grande WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM s WHERE n<150000) SELECT n, REPEAT('x',60) FROM s" || bad "não criou a tabela grande"
TABLES="$(docker exec -e MYSQL_PWD="$ROOTPW" "${RUN}-db" mysql -h 127.0.0.1 -P $DBP -uroot -N -e "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='truco'")"
BK=(docker run --rm --network host -e MYSQL_PWD="$ROOTPW" -e MYSQL_PORT=$DBP -e BACKUP_ONCE=1 -v "${RUN}-bkp":/backups -v "${RUN}-arq":/dados/arquivos:ro)
"${BK[@]}" "$BKP" > "/tmp/${RUN}-bk.log" 2>&1 || { cat "/tmp/${RUN}-bk.log"; bad "backup falhou com banco saudável"; }
ok "backup gerou dump (com 150 mil linhas, sem falso 141) e tar validados"
FILES="$(docker run --rm -v "${RUN}-bkp":/backups alpine ls /backups)"
grep -q 'truco-.*\.sql\.gz$' <<<"$FILES" || bad "sem dump publicado: $FILES"
grep -q 'arquivos-.*\.tar\.gz$' <<<"$FILES" || bad "sem tar dos arquivos: $FILES"
grep -q '\.tmp$' <<<"$FILES" && bad "sobrou .tmp"
# falha: senha errada => nada novo publicado e o backup anterior fica
BEFORE="$(echo "$FILES" | wc -l)"
espera 1 "mysqldump falhou" docker run --rm --network host -e MYSQL_PWD=errada -e MYSQL_PORT=$DBP -e BACKUP_ONCE=1 -v "${RUN}-bkp":/backups -v "${RUN}-arq":/dados/arquivos:ro "$BKP" || bad "backup com senha errada não falhou com código 1 e 'mysqldump falhou'"
AFTER="$(docker run --rm -v "${RUN}-bkp":/backups alpine ls /backups | wc -l)"
[ "$BEFORE" = "$AFTER" ] || bad "backup com falha mudou o diretório ($BEFORE -> $AFTER)"
ok "backup com mysqldump falhando: código 1, nada publicado, anteriores intactos"
# R2-03: sem a pasta de arquivos o backup FALHA e não publica o dump sozinho
espera 1 "FILES_DIR" docker run --rm --network host -e MYSQL_PWD="$ROOTPW" -e MYSQL_PORT=$DBP -e BACKUP_ONCE=1 -e FILES_DIR=/nao/existe -v "${RUN}-bkp":/backups "$BKP" || bad "backup sem FILES_DIR não falhou pelo motivo certo"
AFTER2="$(docker run --rm -v "${RUN}-bkp":/backups alpine ls /backups | wc -l)"
[ "$BEFORE" = "$AFTER2" ] || bad "backup sem FILES_DIR publicou algo ($BEFORE -> $AFTER2)"
ok "backup sem FILES_DIR: código 1, nada publicado (nem o dump sozinho)"
# R2-03: tar falha => o dump NÃO é publicado (tar falso que sempre falha, no lugar do verdadeiro)
FAKE="$(mktemp -d)"; printf '#!/bin/sh\nexit 1\n' > "$FAKE/tar"; chmod +x "$FAKE/tar"
espera 1 "tar dos arquivos falhou" docker run --rm --network host -e MYSQL_PWD="$ROOTPW" -e MYSQL_PORT=$DBP -e BACKUP_ONCE=1 -v "$FAKE/tar":/usr/local/bin/tar:ro -v "${RUN}-bkp":/backups -v "${RUN}-arq":/dados/arquivos:ro "$BKP" || bad "tar falhando não derrubou o backup pelo motivo certo"
rm -rf "$FAKE"
AFTER3="$(docker run --rm -v "${RUN}-bkp":/backups alpine ls /backups | wc -l)"
[ "$BEFORE" = "$AFTER3" ] || bad "tar falhando deixou o dump publicado sozinho ($BEFORE -> $AFTER3)"
ok "tar falhando: código 1, dump NÃO publicado (conjunto banco+arquivos é tudo ou nada)"
# restauração em outro MySQL descartável
DUMP="$(echo "$FILES" | grep 'truco-.*\.sql\.gz$' | head -1)"; TAR="$(echo "$FILES" | grep 'arquivos-.*\.tar\.gz$' | head -1)"
docker run -d --name "${RUN}-rest" --network host -e MYSQL_ALLOW_EMPTY_PASSWORD=yes "$MYSQL_IMAGE" --bind-address=127.0.0.1 --port=48503 --mysqlx=OFF >/dev/null
for i in $(seq 1 90); do docker exec "${RUN}-rest" mysqladmin ping -h 127.0.0.1 -P 48503 -uroot --silent >/dev/null 2>&1 && break; sleep 2; done
REST=(docker run --rm --network host -v "${RUN}-bkp":/backups:ro -v "$PWD/deploy/vps/backup/restaurar-teste.sh":/r.sh:ro --entrypoint /bin/bash)
# R2-03: a restauração se recusa fora de um servidor descartável e VAZIO (nunca apaga nada)
espera 2 "banco real" "${REST[@]}" -e MYSQL_PORT=38502 -e RESTAURAR_EM_BANCO_DESCARTAVEL=38502 "$BKP" /r.sh "/backups/$DUMP" "/backups/$TAR" "$TABLES" || bad "restauração não recusou a porta 38502"
espera 2 "RESTAURAR_EM_BANCO_DESCARTAVEL" "${REST[@]}" -e MYSQL_PORT=48503 "$BKP" /r.sh "/backups/$DUMP" "/backups/$TAR" "$TABLES" || bad "restauração não exigiu a confirmação"
espera 2 "não é descartável" "${REST[@]}" -e MYSQL_PWD="$ROOTPW" -e MYSQL_PORT=$DBP -e RESTAURAR_EM_BANCO_DESCARTAVEL=$DBP "$BKP" /r.sh "/backups/$DUMP" "/backups/$TAR" "$TABLES" || bad "restauração não recusou um servidor com bancos de usuário"
BASE_TABLES="$(docker exec -e MYSQL_PWD="$ROOTPW" "${RUN}-db" mysql -h 127.0.0.1 -P $DBP -uroot -N -e "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='truco'")"
[ "$BASE_TABLES" = "$TABLES" ] || bad "o banco de teste original foi alterado pela restauração recusada"
ok "restauração recusada em porta de produção, sem confirmação e em servidor com dados (nada alterado)"
"${REST[@]}" -e MYSQL_PORT=48503 -e MYSQL_HOST=127.0.0.1 -e RESTAURAR_EM_BANCO_DESCARTAVEL=48503 "$BKP" /r.sh "/backups/$DUMP" "/backups/$TAR" "$TABLES" > "/tmp/${RUN}-rest.log" 2>&1 || { cat "/tmp/${RUN}-rest.log"; bad "restauração falhou"; }
grep -q "RESTAURAÇÃO OK" "/tmp/${RUN}-rest.log" || { cat "/tmp/${RUN}-rest.log"; bad "restauração sem OK"; }
ok "restauração em MySQL descartável: $(grep 'RESTAURAÇÃO OK' /tmp/${RUN}-rest.log)"
echo "TUDO CERTO: $PASS verificações"
