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
ok()   { echo "OK   $*"; PASS=$((PASS+1)); }
bad()  { echo "FALHA $*"; docker logs "${RUN}-app" 2>&1 | tail -30; cleanup; exit 1; }
cleanup() { docker rm -f "${RUN}-db" "${RUN}-app" "${RUN}-app2" "${RUN}-rest" "${RUN}-manus" >/dev/null 2>&1; docker volume rm "${RUN}-arq" "${RUN}-bkp" "${RUN}-dbdata" >/dev/null 2>&1; }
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
docker run --rm --network host "${DBENV[@]}" "$IMG" node dist/scripts/vps-banco.mjs esquema >/dev/null 2>&1 && bad "esquema rodou sem INICIALIZAR_BANCO_VAZIO=sim"
ok "esquema recusado sem INICIALIZAR_BANCO_VAZIO=sim"
docker run --rm --network host "${DBENV[@]}" -e INICIALIZAR_BANCO_VAZIO=sim "$IMG" node dist/scripts/vps-banco.mjs esquema > "/tmp/${RUN}-esq.log" 2>&1 || { cat "/tmp/${RUN}-esq.log"; bad "esquema falhou em banco vazio"; }
TABLES="$(docker exec -e MYSQL_PWD="$ROOTPW" "${RUN}-db" mysql -h 127.0.0.1 -P $DBP -uroot -N -e "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='truco'")"
[ "$TABLES" -gt 20 ] || bad "esquema criou só $TABLES tabelas"
ok "esquema criado em banco vazio ($TABLES tabelas)"
docker exec -e MYSQL_PWD="$ROOTPW" "${RUN}-db" mysql -h 127.0.0.1 -P $DBP -uroot -e "INSERT INTO users (openId, name) VALUES ('smoke-1','Smoke')" 2>/dev/null || true
docker run --rm --network host "${DBENV[@]}" -e INICIALIZAR_BANCO_VAZIO=sim "$IMG" node dist/scripts/vps-banco.mjs esquema >/dev/null 2>&1 && bad "esquema rodou em banco com tabelas (DESTRUTIVO)"
ok "esquema RECUSADO em banco que já tem tabelas (código != 0)"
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
echo "$LISTEN4" | grep -q "^0100007F:$HEXPORT$" || bad "não escuta em 127.0.0.1:$APP (v4='$LISTEN4')"
[ "$(echo "$LISTEN4" | grep -c .)" = "1" ] || bad "escuta em mais de um endereço IPv4: $LISTEN4"
[ -z "$LISTEN6" ] || bad "ESCUTA TAMBÉM EM IPv6: $LISTEN6"
ok "escuta SOMENTE em 127.0.0.1:$APP (IPv4 $LISTEN4, sem IPv6)"
[ "$(docker exec "${RUN}-app" id -u)" != "0" ] || bad "container roda como root"
ok "container do jogo roda sem root (uid $(docker exec "${RUN}-app" id -u))"
# porta ocupada => falha, sem trocar de porta
docker run --rm --name "${RUN}-app2" --network host "${APPENV[@]}" "$IMG" >/dev/null 2>&1; RC=$?
[ "$RC" != "0" ] || bad "segundo jogo na mesma porta NÃO falhou"
ok "STRICT_PORT: segundo jogo na porta ocupada falhou (código $RC)"
# sem as variáveis novas (modo Manus) a porta ocupada faz trocar de porta: comportamento antigo preservado
# Modo Manus preservado: sem BIND_HOST/STRICT_PORT o jogo sobe do jeito de sempre (sem restringir interface)
docker run -d --name "${RUN}-manus" --network host -e NODE_ENV=production -e PORT=48511 -e DATABASE_SSL=off \
  -e DATABASE_URL="mysql://truco_app:${APPPW}@127.0.0.1:${DBP}/truco" -e JWT_SECRET="$JWT" "$IMG" >/dev/null
for i in $(seq 1 60); do curl -fsS "http://127.0.0.1:48511/api/health" >/dev/null 2>&1 && break; sleep 1; done
curl -fsS "http://127.0.0.1:48511/api/health" >/dev/null || bad "sem as variáveis novas o jogo não subiu"
WILD="$(docker exec "${RUN}-manus" sh -c "cat /proc/net/tcp /proc/net/tcp6 2>/dev/null" | awk -v p=":$(printf '%04X' 48511)" '$4=="0A" && index($2,p) {print $2}')"
echo "$WILD" | grep -q "^00000000:" || echo "$WILD" | grep -q "^0000000000000000" || bad "sem BIND_HOST era esperado escutar em todas as interfaces (comportamento antigo): $WILD"
ok "modo Manus preservado: sem as variáveis novas escuta como antes ($WILD)"
docker rm -f "${RUN}-manus" >/dev/null
# migração de arquivos da Manus: simulação (só lê o banco; nada é baixado nem gravado)
MIG="$(docker run --rm --network host -e DATABASE_SSL=off -e DATABASE_URL="mysql://truco_app:${APPPW}@127.0.0.1:${DBP}/truco" -e STORAGE_DIR=/dados/arquivos -v "${RUN}-arq":/dados/arquivos "$IMG" node dist/scripts/migrar-arquivos-manus.mjs --origem http://127.0.0.1:9 --simular)" || bad "migrar-arquivos (simulação) falhou"
echo "$MIG" | grep -q '"simulados": [1-9]' || bad "migrar-arquivos não encontrou as imagens do cliente: $MIG"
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
BK=(docker run --rm --network host -e MYSQL_PWD="$ROOTPW" -e MYSQL_PORT=$DBP -e BACKUP_ONCE=1 -v "${RUN}-bkp":/backups -v "${RUN}-arq":/dados/arquivos:ro)
"${BK[@]}" "$BKP" > "/tmp/${RUN}-bk.log" 2>&1 || { cat "/tmp/${RUN}-bk.log"; bad "backup falhou com banco saudável"; }
ok "backup gerou dump e tar validados"
FILES="$(docker run --rm -v "${RUN}-bkp":/backups alpine ls /backups)"
echo "$FILES" | grep -q 'truco-.*\.sql\.gz$' || bad "sem dump publicado: $FILES"
echo "$FILES" | grep -q 'arquivos-.*\.tar\.gz$' || bad "sem tar dos arquivos: $FILES"
echo "$FILES" | grep -q '\.tmp$' && bad "sobrou .tmp"
# falha: senha errada => nada novo publicado e o backup anterior fica
BEFORE="$(echo "$FILES" | wc -l)"
docker run --rm --network host -e MYSQL_PWD=errada -e MYSQL_PORT=$DBP -e BACKUP_ONCE=1 -v "${RUN}-bkp":/backups -v "${RUN}-arq":/dados/arquivos:ro "$BKP" >/dev/null 2>&1 && bad "backup disse sucesso com senha errada"
AFTER="$(docker run --rm -v "${RUN}-bkp":/backups alpine ls /backups | wc -l)"
[ "$BEFORE" = "$AFTER" ] || bad "backup com falha mudou o diretório ($BEFORE -> $AFTER)"
ok "backup com mysqldump falhando: código != 0, nada publicado, anteriores intactos"
# restauração em outro MySQL descartável
DUMP="$(echo "$FILES" | grep 'truco-.*\.sql\.gz$' | head -1)"; TAR="$(echo "$FILES" | grep 'arquivos-.*\.tar\.gz$' | head -1)"
docker run -d --name "${RUN}-rest" --network host -e MYSQL_ALLOW_EMPTY_PASSWORD=yes "$MYSQL_IMAGE" --bind-address=127.0.0.1 --port=48503 --mysqlx=OFF >/dev/null
for i in $(seq 1 90); do docker exec "${RUN}-rest" mysqladmin ping -h 127.0.0.1 -P 48503 -uroot --silent >/dev/null 2>&1 && break; sleep 2; done
docker run --rm --network host -e MYSQL_PORT=48503 -e MYSQL_HOST=127.0.0.1 -v "${RUN}-bkp":/backups:ro --entrypoint /bin/bash "$BKP" \
  -c "unset MYSQL_PWD; /dev/stdin" < deploy/vps/backup/restaurar-teste.sh > /dev/null 2>&1 || true
docker run --rm --network host -e MYSQL_PORT=48503 -e MYSQL_HOST=127.0.0.1 -v "${RUN}-bkp":/backups:ro -v "$PWD/deploy/vps/backup/restaurar-teste.sh":/r.sh:ro --entrypoint /bin/bash "$BKP" \
  /r.sh "/backups/$DUMP" "/backups/$TAR" "$TABLES" > "/tmp/${RUN}-rest.log" 2>&1 || { cat "/tmp/${RUN}-rest.log"; bad "restauração falhou"; }
grep -q "RESTAURAÇÃO OK" "/tmp/${RUN}-rest.log" || { cat "/tmp/${RUN}-rest.log"; bad "restauração sem OK"; }
ok "restauração em MySQL descartável: $(grep 'RESTAURAÇÃO OK' /tmp/${RUN}-rest.log)"
echo "TUDO CERTO: $PASS verificações"
