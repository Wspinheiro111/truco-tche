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
cleanup() { docker rm -f "${RUN}-db" "${RUN}-app" "${RUN}-app2" "${RUN}-rest" "${RUN}-manus" "${RUN}-ssl" "${RUN}-origem" >/dev/null 2>&1; docker volume rm "${RUN}-arq" "${RUN}-bkp" "${RUN}-ret" "${RUN}-dbdata" >/dev/null 2>&1; }
trap cleanup EXIT
cleanup
docker volume create "${RUN}-arq" >/dev/null; docker volume create "${RUN}-bkp" >/dev/null

# 1) MySQL descartável só em loopback
docker run -d --name "${RUN}-db" --network host -e MYSQL_ROOT_PASSWORD="$ROOTPW" -e MYSQL_DATABASE=truco "$MYSQL_IMAGE" \
  --bind-address=127.0.0.1 --port=$DBP --mysqlx=OFF >/dev/null
for i in $(seq 1 90); do
  docker exec -e MYSQL_PWD="$ROOTPW" "${RUN}-db" mysqladmin ping -h 127.0.0.1 -P $DBP -uroot --silent >/dev/null 2>&1 && break; sleep 2
done
docker exec -e MYSQL_PWD="$ROOTPW" "${RUN}-db" mysqladmin ping -h 127.0.0.1 -P $DBP -uroot --silent >/dev/null 2>&1 || { docker logs "${RUN}-db" 2>&1 | tail -20; bad "MySQL não subiu"; }
ok "MySQL 8.4 descartável no ar (127.0.0.1:$DBP)"

DBENV=(-e MYSQL_HOST=127.0.0.1 -e MYSQL_PORT=$DBP -e MYSQL_ROOT_PASSWORD="$ROOTPW" -e MYSQL_APP_PASSWORD="$APPPW")
ROOTSQL=(docker exec -e MYSQL_PWD="$ROOTPW" "${RUN}-db" mysql -h 127.0.0.1 -P $DBP -uroot -N)
n_tabelas() { "${ROOTSQL[@]}" -e "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='${1:-truco}'"; }
# P3-073-R3-01: depois de cada operação recusada, o banco do jogo tem de seguir IGUAL: mesmas tabelas e o registro de controle
preservado() {
  local t r
  t="$(n_tabelas)" || { echo "não leu as tabelas"; return 1; }
  r="$("${ROOTSQL[@]}" -e "SELECT COUNT(*) FROM truco.users WHERE openId='smoke-1' AND name='Smoke'")" || { echo "não leu o registro de controle"; return 1; }
  [ "$t" = "$TABLES" ] && [ "$r" = 1 ] || { echo "tabelas $t (esperadas $TABLES), registro de controle $r (esperado 1)"; return 1; }
}
# 2) criar esquema: recusa sem a confirmação; cria em banco vazio; recusa de novo com tabelas
espera 2 "INICIALIZAR_BANCO_VAZIO=sim" docker run --rm --network host "${DBENV[@]}" "$IMG" node dist/scripts/vps-banco.mjs esquema || bad "esquema sem INICIALIZAR_BANCO_VAZIO=sim não foi recusado pelo motivo certo"
[ "$(n_tabelas)" = 0 ] || bad "esquema recusado criou tabelas"
ok "esquema recusado sem INICIALIZAR_BANCO_VAZIO=sim (código 2, mensagem específica, nenhuma tabela criada)"
docker run --rm --network host "${DBENV[@]}" -e INICIALIZAR_BANCO_VAZIO=sim "$IMG" node dist/scripts/vps-banco.mjs esquema > "/tmp/${RUN}-esq.log" 2>&1 || { cat "/tmp/${RUN}-esq.log"; bad "esquema falhou em banco vazio"; }
TABLES="$(n_tabelas)"
[ "$TABLES" -gt 20 ] || bad "esquema criou só $TABLES tabelas"
ok "esquema criado em banco vazio ($TABLES tabelas)"
# registro de controle (fixture): a criação TEM de dar certo e o registro tem de estar lá; nada de "|| true"
"${ROOTSQL[@]}" -e "INSERT INTO truco.users (openId, name) VALUES ('smoke-1','Smoke')" || bad "não criou o registro de controle (fixture)"
preservado || bad "registro de controle não ficou no banco"
ok "registro de controle criado e conferido (users.openId='smoke-1')"
espera 1 "já tem $TABLES tabela(s)" docker run --rm --network host "${DBENV[@]}" -e INICIALIZAR_BANCO_VAZIO=sim "$IMG" node dist/scripts/vps-banco.mjs esquema || bad "esquema em banco com tabelas não foi recusado pelo motivo certo (DESTRUTIVO)"
preservado || bad "esquema recusado alterou o banco"
ok "esquema RECUSADO em banco que já tem tabelas (código 1, 'já tem $TABLES tabela(s)'; tabelas e registro de controle intactos)"
# R2-01: duas inicializações SIMULTÂNEAS num banco vazio: exatamente uma vence (código 0), a outra é recusada com código 1
CONC=(docker run --rm --network host "${DBENV[@]}" -e MYSQL_DATABASE=truco_conc -e INICIALIZAR_BANCO_VAZIO=sim "$IMG" node dist/scripts/vps-banco.mjs esquema)
"${CONC[@]}" > "/tmp/${RUN}-c1.log" 2>&1 & P1=$!
"${CONC[@]}" > "/tmp/${RUN}-c2.log" 2>&1 & P2=$!
wait $P1; R1=$?; wait $P2; R2=$?
{ [ "$R1" = 0 ] && [ "$R2" = 1 ]; } || { [ "$R1" = 1 ] && [ "$R2" = 0 ]; } || { cat /tmp/${RUN}-c1.log /tmp/${RUN}-c2.log; bad "inicializações simultâneas: esperava códigos 0 e 1 (vieram $R1 e $R2)"; }
LOSER="/tmp/${RUN}-c1.log"; [ "$R1" = 0 ] && LOSER="/tmp/${RUN}-c2.log"
grep -Eq 'já está em andamento \(bloqueio truco_esquema_truco_conc\)|já tem [0-9]+ tabela\(s\)' "$LOSER" || { cat "$LOSER"; bad "a perdedora não foi recusada pelo motivo certo"; }
TC="$(n_tabelas truco_conc)"
[ "$TC" = "$TABLES" ] || bad "esquema concorrente incompleto: $TC tabelas em vez de $TABLES"
ok "duas inicializações simultâneas: uma venceu com código 0 ($TC tabelas), a outra recusada com código 1 ($(grep -Eo 'já está em andamento|já tem [0-9]+ tabela' "$LOSER" | head -1))"
# o teste concorrente deixou truco_app com permissão só em truco_conc; o modo "usuario" devolve as permissões ao banco do jogo
"${ROOTSQL[@]}" -e "DROP DATABASE truco_conc" || bad "não removeu truco_conc"
docker run --rm --network host "${DBENV[@]}" "$IMG" node dist/scripts/vps-banco.mjs usuario > "/tmp/${RUN}-usu.log" 2>&1 || { cat "/tmp/${RUN}-usu.log"; bad "modo usuario falhou"; }
preservado || bad "modo usuario alterou o banco"
ok "modo usuario: truco_app reapontado para o banco truco, sem tocar nas tabelas (registro de controle intacto)"
# usuário da aplicação: lê e escreve dados, mas NÃO tem DDL (código 1 do cliente mysql + erro 1142 com o comando negado)
APPCMD=(docker exec -e MYSQL_PWD="$APPPW" "${RUN}-db" mysql -h 127.0.0.1 -P $DBP -utruco_app truco)
[ "$("${APPCMD[@]}" -N -e "SELECT name FROM users WHERE openId='smoke-1'")" = "Smoke" ] || bad "truco_app não lê o registro de controle"
espera 1 "ERROR 1142 (42000) at line 1: CREATE command denied to user 'truco_app'" "${APPCMD[@]}" -e "CREATE TABLE teste_ddl (id int)" || bad "CREATE TABLE do truco_app não foi negado com código 1 e erro 1142"
[ "$(n_tabelas)" = "$TABLES" ] && [ "$("${ROOTSQL[@]}" -e "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='truco' AND table_name='teste_ddl'")" = 0 ] || bad "a tabela teste_ddl apareceu"
espera 1 "ERROR 1142 (42000) at line 1: DROP command denied to user 'truco_app'" "${APPCMD[@]}" -e "DROP TABLE users" || bad "DROP TABLE do truco_app não foi negado com código 1 e erro 1142"
preservado || bad "DROP recusado alterou o banco"
ok "truco_app lê o registro de controle e tem CREATE/DROP negados (código 1, ERROR 1142 com o comando); tabelas e registro intactos"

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
# R3-02 no comando real da imagem: patrocinador FICTÍCIO sem chave reconhecida = migração incompleta (código 1) e nunca reescrito
SPURL='https://cdn.exemplo.invalid/banner-sem-chave.png'
"${ROOTSQL[@]}" -e "INSERT INTO truco.sponsors (name, mediaUrl) VALUES ('Patrocinador fictício', '$SPURL')" || bad "não criou o patrocinador fictício"
MIGRUN=(docker run --rm --network host -e DATABASE_SSL=off -e DATABASE_URL="mysql://truco_app:${APPPW}@127.0.0.1:${DBP}/truco" -e STORAGE_DIR=/dados/arquivos -v "${RUN}-arq":/dados/arquivos)
espera 1 "patrocinador(es) sem chave de arquivo reconhecida" "${MIGRUN[@]}" "$IMG" node dist/scripts/migrar-arquivos-manus.mjs --origem http://127.0.0.1:9 --simular || bad "simulação com patrocinador sem chave não deu código 1 com o motivo"
espera 1 "patrocinador(es) sem chave de arquivo reconhecida" "${MIGRUN[@]}" "$IMG" node dist/scripts/migrar-arquivos-manus.mjs --origem http://127.0.0.1:9 --simular --aceitar-pulados || bad "--aceitar-pulados liberou patrocinador sem chave"
ok "migração com patrocinador sem chave: código 1 com e sem --aceitar-pulados (comando real da imagem)"
espera 2 "MIGRACAO_BANCO_DESTINO=127.0.0.1:${DBP}/truco" "${MIGRUN[@]}" "$IMG" node dist/scripts/migrar-arquivos-manus.mjs --origem http://127.0.0.1:9 --reescrever-patrocinadores || bad "reescrita sem a confirmação do banco não deu código 2"
espera 1 "nenhum patrocinador foi reescrito" "${MIGRUN[@]}" -e MIGRACAO_BANCO_DESTINO="127.0.0.1:${DBP}/truco" "$IMG" node dist/scripts/migrar-arquivos-manus.mjs --origem http://127.0.0.1:9 --reescrever-patrocinadores --aceitar-pulados || bad "reescrita com referências pendentes não foi recusada com código 1"
[ "$("${ROOTSQL[@]}" -e "SELECT mediaUrl FROM truco.sponsors WHERE name='Patrocinador fictício'")" = "$SPURL" ] || bad "a reescrita recusada alterou o patrocinador"
"${ROOTSQL[@]}" -e "DELETE FROM truco.sponsors WHERE name='Patrocinador fictício'" || bad "não removeu o patrocinador fictício"
preservado || bad "testes da migração alteraram o banco"
ok "reescrita: sem confirmação código 2; com pendências e --aceitar-pulados código 1 e patrocinador intacto"

# 4) armazenamento local atrás da rota
docker exec "${RUN}-app" sh -c 'mkdir -p /dados/arquivos/sponsors && printf PNGDADOS > /dados/arquivos/sponsors/abc123XY.png && ln -s /etc/passwd /dados/arquivos/sponsors/roubo99.png'
[ "$(curl -s http://127.0.0.1:$APP/manus-storage/sponsors/abc123XY.png)" = "PNGDADOS" ] || bad "mídia pública não saiu pelo disco"
ok "/manus-storage/ serve arquivo do volume"
[ "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:$APP/manus-storage/sponsors/roubo99.png)" = "404" ] || bad "symlink para /etc/passwd não deu 404"
ok "link simbólico para fora recusado (404)"
[ "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:$APP/manus-storage/certificates/tournament-1-champion.pdf)" = "401" ] || bad "certificado sem login não deu 401"
ok "certificado sem sessão: 401"
# R3-02 de ponta a ponta no comando real, com ORIGEM FALSA local (nunca a Manus) e dados fictícios:
# certificado que existe na VPS sem credencial Forge = NÃO verificado; --aceitar-pulados só flexibiliza o relatório e
# nunca libera a reescrita; com tudo verificado, a reescrita acontece numa transação.
docker run -d --name "${RUN}-origem" --network host --entrypoint node "$IMG" -e "require('http').createServer((q,r)=>{if(!q.url.startsWith('/manus-storage/')){r.statusCode=404;return r.end()}r.end(Buffer.concat([Buffer.from([0x89,0x50,0x4e,0x47,13,10,26,10]),Buffer.from(q.url)]))}).listen(48599,'127.0.0.1')" >/dev/null
for i in $(seq 1 30); do curl -fsS -o /dev/null "http://127.0.0.1:48599/manus-storage/x.png" 2>/dev/null && break; sleep 1; done
docker exec "${RUN}-app" sh -c 'mkdir -p /dados/arquivos/certificates && printf "%%PDF-1.4 certificado ficticio" > /dados/arquivos/certificates/tournament-999-champion.pdf' || bad "não criou o certificado fictício"
"${ROOTSQL[@]}" -e "INSERT INTO truco.onlineTournaments (creatorId, name, totalRounds, championCertificateKey) SELECT id, 'Torneio fictício', 1, 'certificates/tournament-999-champion.pdf' FROM truco.users WHERE openId='smoke-1'; INSERT INTO truco.sponsors (name, mediaUrl) VALUES ('Patrocinador fictício 2', 'https://novotrucotche.manus.space/manus-storage/sponsors/fict01AB.png')" || bad "não criou torneio e patrocinador fictícios"
MIGREAL=("${MIGRUN[@]}" -e MIGRACAO_BANCO_DESTINO="127.0.0.1:${DBP}/truco" "$IMG" node dist/scripts/migrar-arquivos-manus.mjs --origem http://127.0.0.1:48599)
sp2() { "${ROOTSQL[@]}" -e "SELECT mediaUrl FROM truco.sponsors WHERE name='Patrocinador fictício 2'"; }
espera 1 "Migração INCOMPLETA: 1 não comparado(s) com a origem" "${MIGREAL[@]}" || bad "certificado sem Forge não deixou a migração incompleta (código 1)"
grep -q '"naoVerificados": 1' <<<"$("${MIGREAL[@]}" 2>&1)" || bad "relatório sem naoVerificados 1"
ok "certificado na VPS sem credencial Forge: status nao_verificado, migração INCOMPLETA (código 1)"
espera 0 "não comparado(s) com a origem (aceito por --aceitar-pulados)" "${MIGREAL[@]}" --aceitar-pulados || bad "--aceitar-pulados não flexibilizou só o relatório"
ok "--aceitar-pulados: relatório aceito expressamente (código 0), com a pendência escrita no relatório"
espera 1 "nenhum patrocinador foi reescrito" "${MIGREAL[@]}" --aceitar-pulados --reescrever-patrocinadores || bad "reescrita com certificado não verificado não foi recusada"
[ "$(sp2)" = "https://novotrucotche.manus.space/manus-storage/sponsors/fict01AB.png" ] || bad "reescrita recusada alterou o patrocinador"
ok "reescrita com pendência + --aceitar-pulados: RECUSADA (código 1), patrocinador intacto"
"${ROOTSQL[@]}" -e "UPDATE truco.onlineTournaments SET championCertificateKey=NULL WHERE name='Torneio fictício'" || bad "não tirou o certificado"
espera 0 '"jaExistem": 10' "${MIGREAL[@]}" --reescrever-patrocinadores || bad "com tudo verificado a reescrita não deu código 0"
[ "$(sp2)" = "/manus-storage/sponsors/fict01AB.png" ] || bad "com tudo verificado o patrocinador não foi reescrito"
[ "$(curl -s http://127.0.0.1:$APP/manus-storage/sponsors/fict01AB.png | tail -c +9)" = "/manus-storage/sponsors/fict01AB.png" ] || bad "o jogo não serve a mídia migrada"
ok "tudo verificado contra a origem (10 já existem, SHA igual): reescrita feita (código 0) e o jogo serve a mídia migrada"
"${ROOTSQL[@]}" -e "DELETE FROM truco.sponsors WHERE name='Patrocinador fictício 2'; DELETE FROM truco.onlineTournaments WHERE name='Torneio fictício'" || bad "não limpou os dados fictícios"
docker rm -f "${RUN}-origem" >/dev/null
preservado || bad "testes da migração alteraram o banco"

# 5) backup em CONJUNTO (R3-01) + restauração em MySQL descartável (outra porta)
# lista <volume>: tudo que há na pasta de backup; completos <volume>: só os conjuntos com os 3 arquivos e SHA-256 conferindo
# (verificação INDEPENDENTE do backup.sh, com o sha256sum da própria imagem)
lista() { docker run --rm -v "$1":/b:ro alpine ls -A /b; }
completos() {
  docker run --rm --entrypoint /bin/bash -v "$1":/b:ro "$BKP" -c 'for d in /b/conjunto-*; do [ -d "$d" ] && [ -f "$d/truco.sql.gz" ] && [ -f "$d/arquivos.tar.gz" ] && [ -f "$d/COMPLETO" ] && (cd "$d" && sha256sum --quiet --strict -c COMPLETO >/dev/null 2>&1) && basename "$d"; done; true'
}
# R2-03: dump GRANDE (muitas linhas) e válido não pode falhar por SIGPIPE/141 na validação
"${ROOTSQL[@]}" truco -e "CREATE TABLE grande (id INT PRIMARY KEY, p VARCHAR(80)); SET SESSION cte_max_recursion_depth=200000; INSERT INTO grande WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM s WHERE n<150000) SELECT n, REPEAT('x',60) FROM s" || bad "não criou a tabela grande"
TABLES="$(n_tabelas)"
BKENV=(--network host -e MYSQL_PWD="$ROOTPW" -e MYSQL_PORT=$DBP -e BACKUP_ONCE=1 -v "${RUN}-arq":/dados/arquivos:ro)
BK=(docker run --rm "${BKENV[@]}" -v "${RUN}-bkp":/backups)
"${BK[@]}" "$BKP" > "/tmp/${RUN}-bk.log" 2>&1 || { cat "/tmp/${RUN}-bk.log"; bad "backup falhou com banco saudável"; }
L0="$(lista "${RUN}-bkp")"; C0="$(completos "${RUN}-bkp")"
[ "$(grep -c . <<<"$C0")" = 1 ] && [ "$L0" = "$C0" ] || bad "esperava exatamente 1 conjunto completo e nada mais: lista='$L0' completos='$C0'"
SET1="$C0"
ok "backup publicou 1 conjunto completo ($SET1: dump com 150 mil linhas sem falso 141, tar e manifesto SHA-256)"
# falhas: nada novo publicado, nada de montagem esquecido, conjunto anterior intacto (lista e SHA iguais)
igual_antes() { [ "$(lista "${RUN}-bkp")" = "$L0" ] && [ "$(completos "${RUN}-bkp")" = "$C0" ]; }
espera 1 "mysqldump falhou; nada publicado" docker run --rm --network host -e MYSQL_PWD=errada -e MYSQL_PORT=$DBP -e BACKUP_ONCE=1 -v "${RUN}-bkp":/backups -v "${RUN}-arq":/dados/arquivos:ro "$BKP" || bad "backup com senha errada não falhou com código 1 e 'mysqldump falhou'"
igual_antes || bad "backup com mysqldump falhando mudou a pasta de backup"
ok "mysqldump falhando: código 1, nada publicado, conjunto anterior intacto"
espera 1 "FILES_DIR (/nao/existe) não existe" docker run --rm --network host -e MYSQL_PWD="$ROOTPW" -e MYSQL_PORT=$DBP -e BACKUP_ONCE=1 -e FILES_DIR=/nao/existe -v "${RUN}-bkp":/backups "$BKP" || bad "backup sem FILES_DIR não falhou pelo motivo certo"
igual_antes || bad "backup sem FILES_DIR mudou a pasta de backup"
ok "sem FILES_DIR: código 1, nada publicado (nem o dump sozinho)"
FAKE="$(mktemp -d)"
printf '#!/bin/sh\nexit 1\n' > "$FAKE/tar-falha"
# interrompe o PROCESSO do backup (kill -9) no meio do tar, com o dump já pronto: simula queda entre o banco e os arquivos
printf '#!/bin/sh\nkill -KILL $PPID\nsleep 5\n' > "$FAKE/tar-mata"
# interrompe o processo do backup exatamente na publicação (mv -T da pasta do conjunto); o resto do mv funciona normal
printf '#!/bin/sh\nif [ "$1" = "-T" ]; then kill -KILL $PPID; sleep 5; fi\nexec /usr/bin/mv "$@"\n' > "$FAKE/mv-mata"
chmod +x "$FAKE"/*
espera 1 "tar dos arquivos falhou; nada publicado" "${BK[@]}" -v "$FAKE/tar-falha":/usr/local/bin/tar:ro "$BKP" || bad "tar falhando não derrubou o backup pelo motivo certo"
igual_antes || bad "tar falhando deixou algo publicado"
ok "tar falhando: código 1, dump NÃO publicado (o conjunto é tudo ou nada)"
# R3-01: interrupção no meio (depois do dump) e na publicação: nenhum conjunto novo, anterior intacto, sobra só montagem
"${BK[@]}" --init -v "$FAKE/tar-mata":/usr/local/bin/tar:ro "$BKP" > "/tmp/${RUN}-i1.log" 2>&1; RI1=$?
[ "$RI1" = 137 ] || { cat "/tmp/${RUN}-i1.log"; bad "interrupção no tar: esperava o processo morto (137), veio $RI1"; }
PARC1="$(grep '^\.parcial-' <<<"$(lista "${RUN}-bkp")")"
[ "$(grep -c . <<<"$PARC1")" = 1 ] || bad "interrupção no tar: esperava 1 pasta de montagem, veio '$PARC1'"
[ "$(docker run --rm -v "${RUN}-bkp":/b:ro alpine ls -A "/b/$PARC1")" = "truco.sql.gz" ] || bad "interrupção no tar: a montagem devia ter só o dump"
[ "$(completos "${RUN}-bkp")" = "$C0" ] || bad "interrupção no tar mexeu nos conjuntos"
ok "interrompido (kill -9) depois do dump: nenhum conjunto novo; montagem $PARC1 só com o dump; $SET1 intacto"
"${BK[@]}" --init -v "$FAKE/mv-mata":/usr/local/bin/mv:ro "$BKP" > "/tmp/${RUN}-i2.log" 2>&1; RI2=$?
[ "$RI2" = 137 ] || { cat "/tmp/${RUN}-i2.log"; bad "interrupção na publicação: esperava o processo morto (137), veio $RI2"; }
PARC2="$(grep '^\.parcial-' <<<"$(lista "${RUN}-bkp")" | grep -vx -- "$PARC1")"
[ "$(grep -c . <<<"$PARC2")" = 1 ] || bad "interrupção na publicação: esperava mais 1 pasta de montagem, veio '$PARC2'"
[ "$(docker run --rm -v "${RUN}-bkp":/b:ro alpine ls -A "/b/$PARC2" | tr '\n' ' ')" = "COMPLETO arquivos.tar.gz truco.sql.gz " ] || bad "interrupção na publicação: montagem sem os 3 arquivos"
[ "$(completos "${RUN}-bkp")" = "$C0" ] || bad "interrupção na publicação mexeu nos conjuntos"
ok "interrompido (kill -9) na publicação: montagem $PARC2 pronta mas NÃO publicada; $SET1 intacto; nada pela metade"
REST=(docker run --rm --network host -v "${RUN}-bkp":/backups:ro -v "$PWD/deploy/vps/backup/restaurar-teste.sh":/r.sh:ro --entrypoint /bin/bash)
espera 2 "não é um conjunto completo" "${REST[@]}" -e MYSQL_PORT=48503 -e RESTAURAR_EM_BANCO_DESCARTAVEL=48503 "$BKP" /r.sh "/backups/$PARC1" 1 || bad "restauração aceitou uma montagem interrompida"
ok "restauração recusa a montagem interrompida (código 2, sem manifesto)"
# próxima rodada: montagem ANTIGA (rodada interrompida de ontem) é apagada; montagem RECENTE pode ser outro backup em curso e fica
docker run --rm --entrypoint /bin/bash -v "${RUN}-bkp":/b "$BKP" -c "touch -d '1 day ago' '/b/$PARC1'" || bad "não envelheceu a montagem"
"${BK[@]}" "$BKP" > "/tmp/${RUN}-bk3.log" 2>&1 || { cat "/tmp/${RUN}-bk3.log"; bad "backup depois das interrupções falhou"; }
BK3="$(cat "/tmp/${RUN}-bk3.log")"
grep -q "removido conjunto em montagem de rodada interrompida: $PARC1" <<<"$BK3" || { echo "$BK3"; bad "a montagem antiga não foi apagada"; }
grep -q "$PARC2 tem menos de 6 h (outro backup em curso?); mantido" <<<"$BK3" || { echo "$BK3"; bad "a montagem recente não foi preservada com aviso"; }
C3="$(completos "${RUN}-bkp")"; L3="$(lista "${RUN}-bkp")"
[ "$(grep -c . <<<"$C3")" = 2 ] && grep -qx -- "$SET1" <<<"$C3" || bad "esperava $SET1 + 1 conjunto novo: '$C3'"
[ "$(LC_ALL=C sort <<<"$L3")" = "$(printf '%s\n' "$PARC2" $C3 | LC_ALL=C sort)" ] || bad "pasta de backup com itens inesperados: '$L3'"
ok "rodada seguinte: montagem antiga apagada, recente mantida com aviso, novo conjunto completo publicado"
# duas rodadas AO MESMO TEMPO (mesmo segundo): nomes únicos, nenhuma apaga a montagem da outra, as duas publicam
"${BK[@]}" "$BKP" > "/tmp/${RUN}-par1.log" 2>&1 & PB1=$!
"${BK[@]}" "$BKP" > "/tmp/${RUN}-par2.log" 2>&1 & PB2=$!
wait $PB1; RB1=$?; wait $PB2; RB2=$?
[ "$RB1" = 0 ] && [ "$RB2" = 0 ] || { cat "/tmp/${RUN}-par1.log" "/tmp/${RUN}-par2.log"; bad "duas rodadas simultâneas: códigos $RB1 e $RB2 (esperava 0 e 0)"; }
C4="$(completos "${RUN}-bkp")"
[ "$(grep -c . <<<"$C4")" = 4 ] && [ "$(grep -c '^\.parcial-' <<<"$(lista "${RUN}-bkp")")" = 1 ] || { lista "${RUN}-bkp"; bad "duas rodadas simultâneas: esperava 4 conjuntos completos e só a montagem antiga"; }
ok "duas rodadas simultâneas: as duas publicam conjunto completo, sem colisão de nome nem montagem apagada"
# R3-01: retenção por CONJUNTO, num volume novo: A, B, C completos e antigos (30 dias); D só com o tar (TAR órfão em pasta de
# conjunto); E um tar.gz solto na pasta (órfão fora de conjunto). Mínimo 3, retenção 14 dias.
docker volume create "${RUN}-ret" >/dev/null
NA="conjunto-$(date -u -d '34 days ago' +%Y%m%d-%H%M%S)"; NB="conjunto-$(date -u -d '33 days ago' +%Y%m%d-%H%M%S)"
NC="conjunto-$(date -u -d '32 days ago' +%Y%m%d-%H%M%S)"; ND="conjunto-$(date -u -d '31 days ago' +%Y%m%d-%H%M%S)"
NE="arquivos-$(date -u -d '31 days ago' +%Y%m%d-%H%M%S).tar.gz"
docker run --rm --entrypoint /bin/bash -v "${RUN}-bkp":/origem:ro -v "${RUN}-ret":/b "$BKP" -c "set -e; o=/origem/$SET1
  for n in $NA $NB $NC; do cp -a \"\$o\" /b/\$n; touch -d '30 days ago' /b/\$n/* /b/\$n; done
  mkdir /b/$ND; cp \"\$o/arquivos.tar.gz\" /b/$ND/; touch -d '30 days ago' /b/$ND/arquivos.tar.gz /b/$ND
  cp \"\$o/arquivos.tar.gz\" /b/$NE; touch -d '30 days ago' /b/$NE" || bad "não preparou o volume de retenção"
[ "$(completos "${RUN}-ret" | tr '\n' ' ')" = "$NA $NB $NC " ] || bad "preparo da retenção: esperava A, B, C completos"
docker run --rm "${BKENV[@]}" -v "${RUN}-ret":/backups "$BKP" > "/tmp/${RUN}-ret.log" 2>&1 || { cat "/tmp/${RUN}-ret.log"; bad "backup no volume de retenção falhou"; }
RET="$(cat "/tmp/${RUN}-ret.log")"; CR="$(completos "${RUN}-ret")"; LR="$(lista "${RUN}-ret")"
[ "$(grep -c . <<<"$CR")" = 3 ] || { echo "$RET"; bad "retenção: esperava exatamente 3 conjuntos completos, veio '$CR'"; }
NOVO="$(grep -vx -e "$NA" -e "$NB" -e "$NC" <<<"$CR")"
[ "$(tr '\n' ' ' <<<"$CR")" = "$NB $NC $NOVO " ] || { echo "$RET"; bad "retenção: esperava B, C e o novo (veio '$CR')"; }
grep -qx -- "$NA" <<<"$LR" && bad "retenção: A (o mais antigo, além do mínimo) não saiu"
grep -q "removido (antigo): $NA" <<<"$RET" || bad "retenção: faltou o registro da remoção de A"
grep -qx -- "$ND" <<<"$LR" && bad "retenção: D (só o tar) ficou como conjunto"
grep -qx -- "incompleto-${ND#conjunto-}" <<<"$LR" || { echo "$LR"; bad "retenção: D não foi para a quarentena (ou a quarentena saiu na mesma rodada)"; }
grep -q "$ND não confere" <<<"$RET" || bad "retenção: faltou o aviso de D"
grep -qx -- "$NE" <<<"$LR" && bad "retenção: o tar.gz solto ficou na pasta"
AV="$(grep '^incompleto-avulsos-' <<<"$LR")"
[ -n "$AV" ] && [ "$(docker run --rm -v "${RUN}-ret":/b:ro alpine ls -A "/b/$AV")" = "$NE" ] || { echo "$LR"; bad "retenção: o tar.gz solto não foi para a quarentena de órfãos"; }
grep -q "órfão fora de conjunto: $NE" <<<"$RET" || bad "retenção: faltou o aviso do órfão"
[ "$(grep -c . <<<"$LR")" = 5 ] || { echo "$LR"; bad "retenção: itens inesperados na pasta"; }
ok "retenção por conjunto: 3 completos (B e C antigos protegidos pelo mínimo + o novo), A removido, D (TAR órfão) e o tar solto em quarentena, nenhum contado"
docker volume rm "${RUN}-ret" >/dev/null
# restauração em outro MySQL descartável
docker run -d --name "${RUN}-rest" --network host -e MYSQL_ALLOW_EMPTY_PASSWORD=yes "$MYSQL_IMAGE" --bind-address=127.0.0.1 --port=48503 --mysqlx=OFF >/dev/null
for i in $(seq 1 90); do docker exec "${RUN}-rest" mysqladmin ping -h 127.0.0.1 -P 48503 -uroot --silent >/dev/null 2>&1 && break; sleep 2; done
SETN="$(grep -vx -- "$SET1" <<<"$C3")"
# R2-03: a restauração se recusa fora de um servidor descartável e VAZIO (nunca apaga nada) e com conjunto que não confere
espera 2 "porta 38502 é de banco real" "${REST[@]}" -e MYSQL_PORT=38502 -e RESTAURAR_EM_BANCO_DESCARTAVEL=38502 "$BKP" /r.sh "/backups/$SETN" "$TABLES" || bad "restauração não recusou a porta 38502"
espera 2 "defina RESTAURAR_EM_BANCO_DESCARTAVEL=48503" "${REST[@]}" -e MYSQL_PORT=48503 "$BKP" /r.sh "/backups/$SETN" "$TABLES" || bad "restauração não exigiu a confirmação"
espera 2 "SHA-256 do conjunto não confere" "${REST[@]}" -e MYSQL_PORT=48503 -e RESTAURAR_EM_BANCO_DESCARTAVEL=48503 "$BKP" -c "cp -a /backups/$SETN /tmp/c && printf x >> /tmp/c/arquivos.tar.gz && bash /r.sh /tmp/c $TABLES" || bad "restauração aceitou conjunto adulterado"
espera 2 "não é descartável" "${REST[@]}" -e MYSQL_PWD="$ROOTPW" -e MYSQL_PORT=$DBP -e RESTAURAR_EM_BANCO_DESCARTAVEL=$DBP "$BKP" /r.sh "/backups/$SETN" "$TABLES" || bad "restauração não recusou um servidor com bancos de usuário"
preservado || bad "o banco de teste original foi alterado pela restauração recusada"
[ "$(docker exec "${RUN}-rest" mysql -h 127.0.0.1 -P 48503 -uroot -N -e "SELECT COUNT(*) FROM information_schema.schemata WHERE schema_name NOT IN ('information_schema','mysql','performance_schema','sys')")" = 0 ] || bad "restauração recusada escreveu no MySQL descartável"
ok "restauração recusada (código 2) em porta de produção, sem confirmação, com conjunto adulterado e em servidor com dados; banco original e registro de controle intactos"
"${REST[@]}" -e MYSQL_PORT=48503 -e MYSQL_HOST=127.0.0.1 -e RESTAURAR_EM_BANCO_DESCARTAVEL=48503 "$BKP" /r.sh "/backups/$SETN" "$TABLES" > "/tmp/${RUN}-rest.log" 2>&1 || { cat "/tmp/${RUN}-rest.log"; bad "restauração falhou"; }
grep -q "RESTAURAÇÃO OK: $TABLES tabelas" "/tmp/${RUN}-rest.log" || { cat "/tmp/${RUN}-rest.log"; bad "restauração sem OK"; }
[ "$(docker exec "${RUN}-rest" mysql -h 127.0.0.1 -P 48503 -uroot -N -e "SELECT COUNT(*) FROM truco.users WHERE openId='smoke-1' AND name='Smoke'")" = 1 ] || bad "o registro de controle não veio na restauração"
ok "restauração em MySQL descartável: $(grep 'RESTAURAÇÃO OK' /tmp/${RUN}-rest.log), com o registro de controle"
rm -rf "$FAKE"
echo "TUDO CERTO: $PASS verificações"
