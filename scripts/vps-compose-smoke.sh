#!/usr/bin/env bash
# Teste do deploy/vps PELOS ARQUIVOS COMPOSE (os mesmos que a VPS usa), com as imagens construídas no CI.
# Uso: VPS_COMPOSE_SMOKE_DESCARTAVEL=sim scripts/vps-compose-smoke.sh <imagem-jogo> <imagem-backup>
#
# DESTRUTIVO: cria e APAGA o projeto truco-meu-galo com os nomes e as portas reais (38501/38502). NUNCA rodar na VPS.
# Seguro por construção (P2-075-02). Antes de criar qualquer coisa, recusa com código 2 se: faltar
# VPS_COMPOSE_SMOKE_DESCARTAVEL=sim; COMPOSE_PROJECT_NAME ou COMPOSE_FILE estiverem definidas (os nomes são sempre
# -p truco-meu-galo e -p truco-meu-galo-banco); o Docker não for o desta máquina (DOCKER_HOST ou o contexto atual fora
# de um socket unix); outro teste destes estiver rodando (trava com flock, a mesma do vps-compose-smoke-recusas.sh, que
# a passa travada no descritor 9 com VPS_COMPOSE_SMOKE_TRAVA_HERDADA=sim); uma consulta ao Docker ou ao ss falhar;
# existir container ou volume dos dois projetos (por nome ou por rótulo do compose); as portas 38501 ou 38502 estiverem
# em uso. Só depois
# disso instala a limpeza, que apaga apenas o que esta execução criou: os containers e volumes dos dois projetos (que não
# existiam), o volume da senha errada e a tag de imagem única desta execução. Saída em pasta temporária exclusiva.
# Confere: arquivos válidos; passos manuais recusados antes dos segredos existirem; dois geradores simultâneos (um espera
# a trava, 3 gerados, nada sobrescrito); segredo válido que aparece durante a geração é mantido; trava ocupada = recusa
# sem tocar em nada; sem banco, ausente ou vazio é gerado e o que existe e é inválido (curto, fora de 0-9a-f, byte NUL,
# link) é RECUSADO (código 1) sem mudar nada; sem conseguir ler o volume do banco, recusa (código 1) e não gera nada;
# senhas 0400, dono 1000, 64 hex, diferentes entre si e mantidas; db saudável, healthcheck do compose
# falhando com senha errada (controle negativo); esquema e usuario; com o banco criado, cada segredo ausente, vazio,
# curto, fora de 0-9a-f, com byte NUL ou link é RECUSADO (código 1) sem mudar nenhum arquivo, o banco nem o MySQL; o
# 200 vem do processo do jogo (PID do container) e some ao parar o jogo; jogo, db e backup sem senha nas variáveis;
# chave do Resend só do arquivo do volume chaves-externas (variável do projeto ignorada; arquivo inválido = jogo sem
# e-mail, de pé; no máximo uma quebra de linha, no fim; valor fora do log, das variáveis e dos argumentos; só o jogo
# monta o volume); ferramenta chave-resend.sh da imagem do backup (grava guardando a anterior, volta, desliga, apaga a
# anterior; troca pendente, formato inválido, pasta e link recusados sem mudar o volume; nunca mostra a chave; o jogo
# reiniciado usa cada chave gravada; uma execução por vez: com outra em andamento, recusa sem mudar nada, e 20 corridas
# de dois gravar juntos guardam sempre a chave original; morta com kill -9 ou com falha entre guardar a anterior e
# publicar a nova, a chave em uso não muda e a execução seguinte termina a troca);
# conjunto de backup válido pelo critério de backup/conjunto.sh; migração de arquivos sem vazar a senha; importador dos
# dados da Manus (recusa com o jogo ligado, importa com o jogo parado, banco igual ao arquivo, senha do root não vaza);
# recriar tudo mantém senhas e banco. Se o projeto não sobe, para ali (os passos seguintes não teriam o que conferir).
set -uo pipefail

PROJ=truco-meu-galo
PROJ_BANCO=truco-meu-galo-banco
TRAVA=/tmp/truco-vps-compose-smoke.lock
VOLUMES="dadosdb arquivos backups segredos-root segredos-app chaves-externas"
REPO_JOGO=ghcr.io/wspinheiro111/truco-tche
REPO_BKP=ghcr.io/wspinheiro111/truco-tche-backup

recusa() { echo "vps-compose-smoke: RECUSADO: $*" >&2; exit 2; }
if [ $# -ne 2 ]; then echo "uso: VPS_COMPOSE_SMOKE_DESCARTAVEL=sim $0 <imagem-jogo> <imagem-backup>" >&2; exit 2; fi
JOGO="$1"; BKP="$2"

# ---- Recusas antes de criar qualquer coisa (código 2) ----
[ "${VPS_COMPOSE_SMOKE_DESCARTAVEL:-}" = "sim" ] || recusa "este teste cria e APAGA o projeto $PROJ com os nomes e as portas reais; só em máquina descartável, com VPS_COMPOSE_SMOKE_DESCARTAVEL=sim (nunca na VPS)"
[ -z "${COMPOSE_PROJECT_NAME+x}" ] || recusa "COMPOSE_PROJECT_NAME definida; o teste usa só os nomes fixos $PROJ e $PROJ_BANCO"
[ -z "${COMPOSE_FILE+x}" ] || recusa "COMPOSE_FILE definida; o teste usa só os arquivos de deploy/vps"
for cmd in docker flock jq curl ss mktemp; do command -v "$cmd" >/dev/null 2>&1 || recusa "falta o comando $cmd"; done
cd "$(dirname "$0")/../deploy/vps" || recusa "não achou deploy/vps"
# Só o Docker desta máquina (socket unix): nunca um daemon remoto escolhido por DOCKER_HOST ou pelo contexto atual.
docker_local() {
  local h
  if [ -n "${DOCKER_HOST+x}" ]; then case "$DOCKER_HOST" in unix://?*) ;; *) return 1 ;; esac; fi
  h="$(docker context inspect --format '{{.Endpoints.docker.Host}}' 2>/dev/null)" || return 1
  case "$h" in unix://?*) return 0 ;; *) return 1 ;; esac
}
docker_local || recusa "o Docker precisa ser o desta máquina (socket unix); DOCKER_HOST ou o contexto do docker apontam para outro lugar"
if [ "${VPS_COMPOSE_SMOKE_TRAVA_HERDADA:-}" = "sim" ]; then
  # Chamado pelo vps-compose-smoke-recusas.sh, que segura a trava a execução inteira e a passa no descritor 9.
  { [ /proc/self/fd/9 -ef "$TRAVA" ] && flock -n 9; } || recusa "VPS_COMPOSE_SMOKE_TRAVA_HERDADA=sim, mas o descritor 9 não é a trava $TRAVA travada"
else
  exec 9>>"$TRAVA" || recusa "não abriu a trava $TRAVA"
  flock -n 9 || recusa "outro teste do compose está rodando nesta máquina (vps-compose-smoke ou vps-compose-smoke-recusas; trava $TRAVA)"
fi
docker info >/dev/null 2>&1 || recusa "docker indisponível"
SUDO=""; [ "$(id -u)" = "0" ] || SUDO="sudo -n"
# Porta em uso em qualquer endereço; erro do ss conta como ocupada.
porta_ocupada() { local s; s="$(ss -Hltn "sport = :$1")" || return 0; [ -n "$s" ]; }
cont="$(docker ps -aq --filter "label=com.docker.compose.project=$PROJ")" || recusa "não listou os containers"
cont_b="$(docker ps -aq --filter "label=com.docker.compose.project=$PROJ_BANCO")" || recusa "não listou os containers"
nomes="$(docker ps -a --format '{{.Names}}')" || recusa "não listou os containers"
if [ -n "$cont$cont_b" ] || grep -Eq "^($PROJ|$PROJ_BANCO)[-_]" <<<"$nomes"; then
  recusa "já existem containers dos projetos $PROJ/$PROJ_BANCO nesta máquina (por rótulo ou por nome)"
fi
vols="$(docker volume ls -q)" || recusa "não listou os volumes"
vols_rot="$(docker volume ls -q --filter "label=com.docker.compose.project=$PROJ")" || recusa "não listou os volumes"
vols_rot_b="$(docker volume ls -q --filter "label=com.docker.compose.project=$PROJ_BANCO")" || recusa "não listou os volumes"
if grep -Eq "^($PROJ|$PROJ_BANCO)_" <<<"$vols" || [ -n "$vols_rot$vols_rot_b" ]; then
  recusa "já existem volumes dos projetos $PROJ/$PROJ_BANCO nesta máquina"
fi
for p in 38501 38502; do porta_ocupada "$p" && recusa "a porta $p já está em uso nesta máquina"; done
TAG="smoke-$(date +%s)-$$-$RANDOM"
VOL_ERRADA="truco-smoke-senha-errada-$TAG"
for i in "$REPO_JOGO:$TAG" "$REPO_BKP:$TAG"; do docker image inspect "$i" >/dev/null 2>&1 && recusa "a imagem $i já existe"; done
docker volume inspect "$VOL_ERRADA" >/dev/null 2>&1 && recusa "o volume $VOL_ERRADA já existe"
SAIDA="$(mktemp -d)" || recusa "mktemp falhou"

# ---- Daqui em diante, tudo o que existir dos dois projetos foi criado por esta execução ----
AUX_PIDS=""
limpar() {
  local p v anonimos
  docker rm -f "$PROJ-ferr-presa" "$PROJ-ferr-concorrente" >/dev/null 2>&1  # teste da trava da ferramenta (sem rótulo do compose)
  for p in $AUX_PIDS; do kill "$p" 2>/dev/null; wait "$p" 2>/dev/null; done
  # Volumes anônimos (VOLUME /var/lib/mysql das imagens mysql e backup) montados pelos containers
  # desta execução. Um container recriado herda o volume anônimo do anterior e o down -v não o apaga.
  anonimos="$(for p in $(docker ps -aq --filter "label=com.docker.compose.project=$PROJ") $(docker ps -aq --filter "label=com.docker.compose.project=$PROJ_BANCO"); do
    docker inspect -f '{{range .Mounts}}{{if eq .Type "volume"}}{{println .Name}}{{end}}{{end}}' "$p" 2>/dev/null
  done | sort -u)"
  docker compose -p "$PROJ_BANCO" -f criar-esquema.compose.yml down --remove-orphans >/dev/null 2>&1
  docker compose -p "$PROJ" -f compose.yml down -v --remove-orphans >/dev/null 2>&1
  for p in $(docker ps -aq --filter "label=com.docker.compose.project=$PROJ") $(docker ps -aq --filter "label=com.docker.compose.project=$PROJ_BANCO"); do
    docker rm -f "$p" >/dev/null 2>&1
  done
  for v in $VOLUMES; do docker volume rm "${PROJ}_$v" >/dev/null 2>&1; done
  for v in $anonimos; do
    case "$(docker volume inspect -f '{{json .Labels}}' "$v" 2>/dev/null)" in
      *'"com.docker.volume.anonymous"'*) docker volume rm "$v" >/dev/null 2>&1;;
    esac
  done
  docker volume rm "$VOL_ERRADA" >/dev/null 2>&1
  docker image rm "$REPO_JOGO:$TAG" "$REPO_BKP:$TAG" >/dev/null 2>&1
  rm -rf -- "$SAIDA"
}
trap limpar EXIT

docker tag "$JOGO" "$REPO_JOGO:$TAG" || exit 2
docker tag "$BKP" "$REPO_BKP:$TAG" || exit 2
export IMAGEM_TAG="$TAG" TRUCO_HOST="teste.exemplo"
unset INICIALIZAR_BANCO_VAZIO SEGREDOS_PAUSA_TESTE MIGRACAO_BANCO_DESTINO

pontos=0; falhas=0
ok() { pontos=$((pontos + 1)); echo "ok $pontos - $1"; }
falha() { falhas=$((falhas + 1)); echo "FALHOU - $1"; }
confere() { local desc="$1"; shift; if "$@"; then ok "$desc"; else falha "$desc"; fi; }
# Como confere, mas encerra o teste na falha (passo sem o qual os seguintes não fazem sentido).
essencial() {
  local desc="$1"; shift
  if "$@"; then ok "$desc"; return 0; fi
  falha "$desc"; echo "$pontos ok, $falhas falha(s); parado em: $desc"
  dc logs --no-color --tail 40 2>/dev/null || true
  exit 1
}

dc() { docker compose -p "$PROJ" -f compose.yml "$@"; }
de() { docker compose -p "$PROJ_BANCO" -f criar-esquema.compose.yml "$@"; }
vol_existe() { docker volume inspect "$1" >/dev/null 2>&1; }
# Lê os volumes de segredos (/r e /a) num container descartável, só leitura; nada do conteúdo vai para o log.
# Confere antes que os volumes existem (docker run -v criaria um volume vazio).
ler_volumes() {
  vol_existe "${PROJ}_segredos-root" && vol_existe "${PROJ}_segredos-app" || { echo "volume de segredos ausente" >&2; return 1; }
  docker run --rm -v "${PROJ}_segredos-root:/r:ro" -v "${PROJ}_segredos-app:/a:ro" --entrypoint sh mysql:8.4 -c "$1"
}
# Como ler_volumes, com escrita (só para preparar os casos de teste). Opções extras do docker run antes do comando.
mexer_volumes() {
  vol_existe "${PROJ}_segredos-root" && vol_existe "${PROJ}_segredos-app" || { echo "volume de segredos ausente" >&2; return 1; }
  local cmd="${*: -1}"; local extras=("${@:1:$#-1}")
  docker run --rm "${extras[@]}" -v "${PROJ}_segredos-root:/r" -v "${PROJ}_segredos-app:/a" --entrypoint sh mysql:8.4 -c "$cmd"
}
hashes() { ler_volumes 'sha256sum /r/mysql_root /a/mysql_app /a/jwt' | awk '{print $1}'; }
# Tudo o que há nos dois volumes: tipo, tamanho, modo, dono e SHA-256 (ou o alvo do link). Só hashes e metadados.
RETRATO='for d in /r /a; do for x in $(ls -A "$d"); do p="$d/$x"; if [ -L "$p" ]; then echo "$p link $(readlink "$p")"; elif [ -f "$p" ]; then echo "$p $(stat -c "%s %a %u" "$p") $(sha256sum < "$p")"; else echo "$p $(stat -c "%F %a %u" "$p")"; fi; done; done'
retrato() { ler_volumes "$RETRATO"; }
# Só os 3 segredos, sem trava nem temporário sobrando.
sem_sobras() { [ "$(ler_volumes 'ls -A /r; echo /; ls -A /a' | tr '\n' ' ')" = "mysql_root / jwt mysql_app " ]; }
esperar_db() {
  local id; id="$(dc ps -q db)"
  for _ in $(seq 1 90); do
    [ "$(docker inspect -f '{{.State.Health.Status}}' "$id" 2>/dev/null)" = "healthy" ] && return 0
    sleep 2
  done
  return 1
}
http_ready() { curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:38501/api/health/ready; }
esperar_pronto() {
  for _ in $(seq 1 60); do [ "$(http_ready)" = "200" ] && return 0; sleep 2; done
  return 1
}
esperar_texto() { for _ in $(seq 1 120); do grep -qF -- "$2" "$1" 2>/dev/null && return 0; sleep 0.5; done; return 1; }
codigo() { "$@" >"$SAIDA/saida.txt" 2>&1; echo $?; }
mostra() { sed 's/^/    | /' "${1:-$SAIDA/saida.txt}"; }
conta() { local n; n="$(grep -c -- "$1" "$2")"; echo "${n:-0}"; }

# 1. Arquivos válidos.
essencial "compose.yml válido" dc config -q
essencial "criar-esquema.compose.yml válido" de config -q

# 2. Passos manuais antes de existir segredo: recusados pelo compose (volume externo inexistente), nada criado.
for s in usuario migrar-arquivos limpar-contas-teste; do
  c="$(codigo de run --rm -T "$s")"
  if [ "$c" != "0" ] && grep -q "external volume" "$SAIDA/saida.txt"; then ok "$s recusado sem os volumes de segredos (código $c)"; else falha "$s sem volumes de segredos (código $c)"; mostra; fi
done

# 3. Dois geradores ao mesmo tempo em volumes vazios (P2-075-03): um espera a trava; 3 gerados, nada sobrescrito.
essencial "cria volumes e containers de segredos e db (sem iniciar)" dc create segredos db
dc run --rm -T -e SEGREDOS_PAUSA_TESTE=8 segredos >"$SAIDA/g1.txt" 2>&1 & g1=$!
dc run --rm -T -e SEGREDOS_PAUSA_TESTE=8 segredos >"$SAIDA/g2.txt" 2>&1 & g2=$!
AUX_PIDS="$g1 $g2"
wait "$g1"; c1=$?; wait "$g2"; c2=$?; AUX_PIDS=""
cat "$SAIDA/g1.txt" "$SAIDA/g2.txt" >"$SAIDA/g12.txt"
confere "dois geradores simultâneos saem com 0" test "$c1 $c2" = "0 0"
confere "um gerador esperou a trava do outro" test "$(conta 'aguardando a trava' "$SAIDA/g12.txt")" = "1"
r="$(conta ' gerado$' "$SAIDA/g12.txt") $(conta 'já existe, mantido$' "$SAIDA/g12.txt") $(conta 'apareceu' "$SAIDA/g12.txt")"
if [ "$r" = "3 3 0" ]; then ok "geradores simultâneos: 3 gerados por um, 3 mantidos pelo outro, nenhum sobrescrito"; else falha "geradores simultâneos (gerado/mantido/apareceu = $r)"; mostra "$SAIDA/g12.txt"; fi
formato="$(ler_volumes 'for f in /r/mysql_root /a/mysql_app /a/jwt; do printf "%s %s " "$(stat -c "%a %u" "$f")" "$(wc -c < "$f")"; done')"
confere "3 segredos com modo 0400, dono 1000 e 64 bytes" test "$formato" = "400 1000 64 400 1000 64 400 1000 64 "
hex="$(ler_volumes 'for f in /r/mysql_root /a/mysql_app /a/jwt; do tr -d "0-9a-f" < "$f" | wc -c; done' | tr -d ' \n')"
confere "segredos só com 0-9a-f" test "$hex" = "000"
hashes1="$(hashes)"
confere "3 segredos diferentes entre si" test "$(sort -u <<<"$hashes1" | wc -l)" = "3"
confere "sem trava nem temporário sobrando" sem_sobras

# 4. Segredo válido que aparece durante a geração (escrito por fora da trava) nunca é sobrescrito.
mexer_volumes 'mv /a/jwt /a/jwt.guardado'
dc run --rm -T -e SEGREDOS_PAUSA_TESTE=8 segredos >"$SAIDA/g3.txt" 2>&1 & g3=$!
AUX_PIDS="$g3"
if esperar_texto "$SAIDA/g3.txt" "pausa de teste"; then mexer_volumes 'ln /a/jwt.guardado /a/jwt && rm /a/jwt.guardado'; fi
wait "$g3"; c3=$?; AUX_PIDS=""
r="$c3 $(conta '/segredos-app/jwt apareceu durante a geração, mantido' "$SAIDA/g3.txt") $(conta ' gerado$' "$SAIDA/g3.txt")"
if [ "$r" = "0 1 0" ]; then ok "jwt que apareceu durante a geração foi mantido (nada sobrescrito)"; else falha "publicação sem sobrescrever (código/apareceu/gerado = $r)"; mostra "$SAIDA/g3.txt"; fi
confere "segredos iguais aos de antes depois da corrida" test "$(hashes)" = "$hashes1"
confere "sem trava nem temporário sobrando depois da corrida" sem_sobras

# 5. Trava ocupada (outro gerador, ou uma trava esquecida): espera 60 s e recusa sem tocar em nada nem na trava.
mexer_volumes 'mkdir /r/.trava-segredos'
antes="$(retrato)"; t0=$SECONDS
c="$(codigo dc run --rm -T segredos)"; dt=$((SECONDS - t0))
if [ "$c" = "1" ] && grep -q "trava /segredos-root/.trava-segredos ocupada há mais de 60 s" "$SAIDA/saida.txt" && [ "$dt" -ge 60 ] && [ "$(retrato)" = "$antes" ]; then
  ok "trava ocupada: recusa (1) depois de ${dt}s, sem mudar nada nem apagar a trava alheia"
else
  falha "trava ocupada (código $c, ${dt}s)"; mostra
fi
mexer_volumes 'rmdir /r/.trava-segredos'

# 5b. Sem banco, segredo vazio é gerado de novo (como na rodada 1) e os outros ficam.
mexer_volumes ': > /a/jwt'
c="$(codigo dc run --rm -T segredos)"; h="$(hashes)"
if [ "$c" = "0" ] && grep -q '/segredos-app/jwt gerado$' "$SAIDA/saida.txt" && [ "$(sed -n 1,2p <<<"$h")" = "$(sed -n 1,2p <<<"$hashes1")" ] \
   && [ "$(sed -n 3p <<<"$h")" != "$(sed -n 3p <<<"$hashes1")" ] && [ "$(ler_volumes 'stat -c "%a %u %s" /a/jwt; tr -d 0-9a-f < /a/jwt | wc -c')" = "$(printf '400 1000 64\n0')" ] && sem_sobras; then
  ok "sem banco: jwt vazio é gerado de novo (0400, 64 hex) e os outros ficam"
else
  falha "sem banco: jwt vazio (código $c)"; mostra
fi
hashes1="$h"

# 5c. Sem banco (P2-075-R2-01): o que existe e é inválido é RECUSADO (código 1) sem mudar nada; ausente ou arquivo
# comum vazio é gerado e os outros ficam; sem conseguir ler o dadosdb, recusa e não gera nada.
dadosdb_vazio() { docker run --rm -v "${PROJ}_dadosdb:/d:ro" --entrypoint sh mysql:8.4 -c '[ -z "$(ls -A /d)" ]'; }
recusa_sem_banco() {  # $1 = r/mysql_root | a/mysql_app | a/jwt ; $2 = nome do caso ; $3 = como estragar
  local f="$1" caso="$2" estraga="$3" c antes depois real
  case "$f" in r/*) real="/segredos-root/${f#r/}" ;; *) real="/segredos-app/${f#a/}" ;; esac
  if ! mexer_volumes -e "ALVO=/$f" -e "GUARDADO=/$f.guardado" 'mv "$ALVO" "$GUARDADO" && '"$estraga"; then falha "preparar $caso em $f"; return; fi
  antes="$(retrato)"
  c="$(codigo dc run --rm -T segredos)"
  depois="$(retrato)"
  mexer_volumes -e "ALVO=/$f" -e "GUARDADO=/$f.guardado" 'rm -f "$ALVO" && mv "$GUARDADO" "$ALVO"'
  if [ "$c" = "1" ] && grep -qF "RECUSADO: $real existe mas é inválido (precisa ser arquivo comum com 64 caracteres 0-9a-f). Nada foi gerado nem alterado." "$SAIDA/saida.txt" \
     && [ "$antes" = "$depois" ] && [ "$(hashes)" = "$hashes1" ] && dadosdb_vazio; then
    ok "sem banco + $f $caso: recusado (1), nada mudou"
  else
    falha "sem banco + $f $caso (código $c)"; mostra
  fi
}
gera_sem_banco() {  # $1 = arquivo ; $2 = nome do caso ; $3 = como preparar
  local f="$1" caso="$2" prepara="$3" c h real n i outros=sim
  case "$f" in r/*) real="/segredos-root/${f#r/}"; n=1 ;; a/mysql_app) real="/segredos-app/mysql_app"; n=2 ;; *) real="/segredos-app/jwt"; n=3 ;; esac
  if ! mexer_volumes -e "ALVO=/$f" "$prepara"; then falha "preparar $caso em $f"; return; fi
  c="$(codigo dc run --rm -T segredos)"; h="$(hashes)"
  for i in 1 2 3; do
    [ "$i" = "$n" ] && continue
    [ "$(sed -n "${i}p" <<<"$h")" = "$(sed -n "${i}p" <<<"$hashes1")" ] || outros=nao
  done
  if [ "$c" = "0" ] && grep -q "$real gerado\$" "$SAIDA/saida.txt" && [ "$outros" = sim ] && [ "$(sed -n "${n}p" <<<"$h")" != "$(sed -n "${n}p" <<<"$hashes1")" ] \
     && [ "$(ler_volumes "stat -c '%a %u %s' /$f; tr -d 0-9a-f < /$f | wc -c")" = "$(printf '400 1000 64\n0')" ] && sem_sobras; then
    ok "sem banco: $f $caso é gerado (0400, 64 hex) e os outros ficam"
  else
    falha "sem banco: $f $caso (código $c)"; mostra
  fi
  hashes1="$h"
}
for f in r/mysql_root a/mysql_app a/jwt; do
  recusa_sem_banco "$f" "com 1 caractere" 'printf a > "$ALVO"'
  recusa_sem_banco "$f" "com 63 caracteres" 'head -c 63 "$GUARDADO" > "$ALVO"'
  recusa_sem_banco "$f" "fora de 0-9a-f" 'printf "%064d" 0 | tr 0 g > "$ALVO"'
  recusa_sem_banco "$f" "com byte NUL" 'head -c 63 "$GUARDADO" > "$ALVO" && printf "\000" >> "$ALVO"'
  recusa_sem_banco "$f" "link para o arquivo válido" 'ln -s "${GUARDADO##*/}" "$ALVO"'
done
for f in r/mysql_root a/mysql_app a/jwt; do gera_sem_banco "$f" "ausente" 'rm -f "$ALVO"'; done
for f in r/mysql_root a/mysql_app; do gera_sem_banco "$f" "vazio" ': > "$ALVO"'; done
# Volume do banco ilegível (modo 000 e segredos sem CAP_DAC_OVERRIDE/CAP_DAC_READ_SEARCH): com o jwt ausente, um
# segredos que tomasse a falha por "banco vazio" geraria um jwt novo. Tem de recusar sem mudar nada. Durante o caso, os
# dois segredos que ficam ganham 0444 (o root sem aquelas capacidades lê pelo bit "outros"), para que a ÚNICA leitura
# que falha seja a do volume do banco; o modo 0400 volta logo depois.
modo_db="$(docker run --rm -v "${PROJ}_dadosdb:/d:ro" --entrypoint stat mysql:8.4 -c %a /d)"
mexer_volumes 'rm -f /a/jwt; chmod 0444 /r/mysql_root /a/mysql_app'
docker run --rm -v "${PROJ}_dadosdb:/d" --entrypoint chmod mysql:8.4 000 /d
antes="$(retrato)"
c="$(codigo dc run --rm -T --cap-drop DAC_OVERRIDE --cap-drop DAC_READ_SEARCH segredos)"
depois="$(retrato)"
docker run --rm -v "${PROJ}_dadosdb:/d" --entrypoint chmod mysql:8.4 "$modo_db" /d
mexer_volumes 'chmod 0400 /r/mysql_root /a/mysql_app'
if [ "$c" = "1" ] && grep -qF "RECUSADO: não deu para ler o volume do banco (/dadosdb); sem saber se o banco existe, nada foi gerado nem alterado." "$SAIDA/saida.txt" \
   && [ "$antes" = "$depois" ] && ! grep -q '^/a/jwt ' <<<"$depois" && [ "$(sed -n 1,2p <<<"$(ler_volumes 'sha256sum /r/mysql_root /a/mysql_app' | awk '{print $1}')")" = "$(sed -n 1,2p <<<"$hashes1")" ]; then
  ok "dadosdb ilegível: recusado (1), jwt ausente não foi gerado, nada mudou"
else
  falha "dadosdb ilegível (código $c)"; mostra
fi
c="$(codigo dc run --rm -T segredos)"; h="$(hashes)"
if [ "$c" = "0" ] && grep -q '/segredos-app/jwt gerado$' "$SAIDA/saida.txt" && [ "$(sed -n 1,2p <<<"$h")" = "$(sed -n 1,2p <<<"$hashes1")" ] && sem_sobras && dadosdb_vazio \
   && [ "$(docker run --rm -v "${PROJ}_dadosdb:/d:ro" --entrypoint stat mysql:8.4 -c %a /d)" = "$modo_db" ]; then
  ok "controle: com o dadosdb legível de novo, o jwt ausente é gerado (0)"
else
  falha "controle com o dadosdb legível (código $c)"; mostra
fi
hashes1="$h"

# 6. Segredos e MySQL.
essencial "sobe segredos e db" dc up -d segredos db
essencial "db saudável (o healthcheck entra com a senha do arquivo)" esperar_db
c="$(docker inspect -f '{{.State.ExitCode}}' "$(dc ps -a -q segredos)")"
essencial "segredos saiu com código 0" test "$c" = "0"
env_db="$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$(dc ps -q db)")"
confere "variáveis do db sem a senha (só o caminho do arquivo)" bash -c '! grep -Eq "^MYSQL_ROOT_PASSWORD=" <<<"$1" && grep -qx "MYSQL_ROOT_PASSWORD_FILE=/segredos-root/mysql_root" <<<"$1"' _ "$env_db"
confere "segredos roda de novo com o banco criado" dc run --rm -T segredos
confere "segredos mantidos na nova rodada" test "$(hashes)" = "$hashes1"

# 7. Controle negativo do healthcheck: o comando do compose (lido do config) falha com senha errada e passa com a certa.
cfg="$(dc config --format json)"
hc_tipo="$(jq -r '.services.db.healthcheck.test[0]' <<<"$cfg")"
hc="$(jq -r '.services.db.healthcheck.test[1]' <<<"$cfg" | sed 's/\$\$/$/g')"
docker volume create "$VOL_ERRADA" >/dev/null
docker run --rm -v "$VOL_ERRADA:/r" --entrypoint sh mysql:8.4 -c 'umask 077; head -c 32 /dev/urandom | od -An -v -tx1 | tr -d " \n" > /r/mysql_root'
hc_rodar() { docker run --rm --network host -v "$1:/segredos-root:ro" --entrypoint sh mysql:8.4 -c "$hc" >/dev/null 2>&1; }
confere "healthcheck do compose é CMD-SHELL" test "$hc_tipo" = "CMD-SHELL"
if hc_rodar "$VOL_ERRADA"; then falha "healthcheck do compose passou com senha ERRADA"; else ok "healthcheck do compose falha com senha errada (controle negativo)"; fi
confere "healthcheck do compose passa com a senha do volume" hc_rodar "${PROJ}_segredos-root"

# 8. Esquema pelo compose: recusado sem a variável (2), criado com ela (0), recusado com tabelas (1).
c="$(codigo de run --rm -T esquema)"
if [ "$c" = "2" ] && grep -q "INICIALIZAR_BANCO_VAZIO=sim" "$SAIDA/saida.txt"; then ok "esquema sem INICIALIZAR_BANCO_VAZIO recusado (2)"; else falha "esquema sem a variável (código $c)"; mostra; fi
c="$(INICIALIZAR_BANCO_VAZIO=sim codigo de run --rm -T esquema)"
if [ "$c" = "0" ]; then ok "esquema criado em banco vazio (0)"; else falha "esquema em banco vazio (código $c)"; mostra; fi
c="$(INICIALIZAR_BANCO_VAZIO=sim codigo de run --rm -T esquema)"
if [ "$c" = "1" ] && grep -q "já tem .* tabela(s). Recusado" "$SAIDA/saida.txt"; then ok "esquema recusado com tabelas (1)"; else falha "esquema de novo (código $c)"; mostra; fi
c="$(codigo de run --rm -T usuario)"
confere "usuario com os segredos (0)" test "$c" = "0"

# 9. Banco criado (P2-075-01): cada segredo ausente, vazio, curto, fora de 0-9a-f, com byte NUL ou link é recusado
# (código 1) sem mudar nenhum arquivo dos volumes, as tabelas, o MySQL (mesmo início) nem a saúde do db.
tabelas() { dc exec -T db sh -c 'MYSQL_PWD="$(cat /segredos-root/mysql_root)" mysql -h 127.0.0.1 -P 38502 -uroot -N -e "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = DATABASE()" truco' 2>/dev/null | tr -d '\r'; }
inicio_db() { docker inspect -f '{{.State.StartedAt}} {{.State.Health.Status}}' "$(dc ps -q db)"; }
tab0="$(tabelas)"; db0="$(inicio_db)"
essencial "banco com tabelas antes dos casos de recusa ($tab0)" test "${tab0:-0}" -gt 0
recusa_com_banco() {  # $1 = r/mysql_root | a/mysql_app | a/jwt ; $2 = nome do caso ; $3 = como estragar ; $4 = trecho esperado (@ = arquivo)
  local f="$1" caso="$2" estraga="$3" esperado="$4" c antes depois real
  case "$f" in r/*) real="/segredos-root/${f#r/}" ;; *) real="/segredos-app/${f#a/}" ;; esac
  if ! mexer_volumes -e "ALVO=/$f" -e "GUARDADO=/$f.guardado" 'mv "$ALVO" "$GUARDADO" && '"$estraga"; then falha "preparar $caso em $f"; return; fi
  antes="$(retrato)"
  c="$(codigo dc run --rm -T segredos)"
  depois="$(retrato)"
  mexer_volumes -e "ALVO=/$f" -e "GUARDADO=/$f.guardado" 'rm -f "$ALVO" && mv "$GUARDADO" "$ALVO"'
  if [ "$c" = "1" ] && grep -qF "RECUSADO: ${esperado/@/$real}" "$SAIDA/saida.txt" && [ "$antes" = "$depois" ] \
     && [ "$(hashes)" = "$hashes1" ] && [ "$(tabelas)" = "$tab0" ] && [ "$(inicio_db)" = "$db0" ]; then
    ok "banco criado + $f $caso: recusado (1), nada mudou"
  else
    falha "banco criado + $f $caso (código $c)"; mostra
  fi
}
for f in r/mysql_root a/mysql_app a/jwt; do
  recusa_com_banco "$f" "ausente" 'true' "o banco já existe (volume dadosdb não vazio) e falta: @"
  recusa_com_banco "$f" "vazio" ': > "$ALVO"' "@ existe mas é inválido"
  recusa_com_banco "$f" "com 63 caracteres" 'head -c 63 "$GUARDADO" > "$ALVO"' "@ existe mas é inválido"
  recusa_com_banco "$f" "fora de 0-9a-f" 'printf "%064d" 0 | tr 0 g > "$ALVO"' "@ existe mas é inválido"
  recusa_com_banco "$f" "com byte NUL" 'head -c 63 "$GUARDADO" > "$ALVO" && printf "\000" >> "$ALVO"' "@ existe mas é inválido"
  recusa_com_banco "$f" "link para o arquivo válido" 'ln -s "${GUARDADO##*/}" "$ALVO"' "@ existe mas é inválido"
done
confere "segredos intactos depois dos casos de recusa" test "$(hashes)" = "$hashes1"
confere "sem trava nem temporário sobrando depois dos casos de recusa" sem_sobras

# 10. Jogo: o 200 vem do processo do jogo iniciado por este teste.
if porta_ocupada 38501; then falha "porta 38501 ocupada antes de subir o jogo"; else ok "porta 38501 livre antes de subir o jogo"; fi
essencial "sobe o projeto inteiro" dc up -d
essencial "jogo pronto (/api/health/ready 200)" esperar_pronto
app="$(dc ps -q app)"
# Endereço e PID de quem escuta em 38501 (ss -p precisa de root para ver processos de outro usuário).
ouvinte() { local s; s="$($SUDO ss -Hltnp "sport = :38501")" || return 1; echo "$s" | awk '{print $4}' | sort -u | tr '\n' ' '; grep -o 'pid=[0-9]*' <<<"$s" | sort -u | tr '\n' ' '; }
confere "quem escuta em 38501 é o processo do container do jogo, só em 127.0.0.1" test "$(ouvinte)" = "127.0.0.1:38501 pid=$(docker inspect -f '{{.State.Pid}}' "$app") "
confere "para o jogo" dc stop app
confere "jogo parado: porta 38501 fechada e /api/health/ready sem resposta" bash -c '[ -z "$(ss -Hltn "sport = :38501")" ] && [ "$(curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:38501/api/health/ready)" = "000" ]'
confere "inicia o jogo de novo" dc start app
confere "jogo pronto de novo" esperar_pronto
confere "o novo ouvinte é o novo processo do jogo" test "$(ouvinte)" = "127.0.0.1:38501 pid=$(docker inspect -f '{{.State.Pid}}' "$app") "
env_app="$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$app")"
confere "variáveis do jogo sem senha nem segredo" bash -c '! grep -Eq "^(JWT_SECRET|DATABASE_URL|MYSQL_[A-Z_]*PASSWORD|MYSQL_PWD|RESEND_API_KEY)=" <<<"$1"' _ "$env_app"
montagens_app="$(docker inspect -f '{{range .Mounts}}{{println .Name}}{{end}}' "$app")"
confere "jogo não monta o volume da senha do root" bash -c 'grep -qx truco-meu-galo_segredos-app <<<"$1" && ! grep -q segredos-root <<<"$1"' _ "$montagens_app"
confere "jogo não enxerga a senha do root" dc exec -T app sh -c 'test ! -e /segredos-root && test ! -e /segredos/mysql_root'

# 10b. Chave do Resend: só do arquivo resend_api_key do volume chaves-externas, nunca de variável do projeto. Arquivo
# recusado = jogo de pé sem e-mail. O valor nunca é impresso: só contagens e sha256 calculados dentro dos containers.
VOL_CHAVES="${PROJ}_chaves-externas"
confere "volume chaves-externas criado pelo compose e montado só leitura no jogo" test "$(docker inspect -f '{{range .Mounts}}{{if eq .Name "truco-meu-galo_chaves-externas"}}{{.Destination}} {{.RW}}{{end}}{{end}}' "$app")" = "/chaves false"
so_o_jogo_monta() {
  local c m
  for c in $(dc ps -aq); do
    [ "$c" = "$app" ] && continue
    m="$(docker inspect -f '{{range .Mounts}}{{println .Name}}{{end}}' "$c")" || return 1
    grep -q chaves-externas <<<"$m" && return 1
  done
  ! grep -q chaves criar-esquema.compose.yml
}
confere "só o jogo monta o volume chaves-externas (segredos, db, backup e passos manuais não)" so_o_jogo_monta
gravar_chave() {  # $1 = comando sh (root, num container descartável) que cria ou estraga /c/resend_api_key
  vol_existe "$VOL_CHAVES" || { echo "volume de chaves ausente" >&2; return 1; }
  docker run --rm -v "$VOL_CHAVES:/c" --entrypoint sh mysql:8.4 -c "rm -rf /c/resend_api_key /c/resend_api_key.anterior /c/alvo /c/.novo.*; umask 077; $1"
}
chave_no_processo() { dc exec -T app sh -c 'tr "\0" "\n" < /proc/1/environ | grep -c "^RESEND_API_KEY=" || true' | tr -d '\r'; }
sha_chave_processo() { dc exec -T app sh -c 'tr "\0" "\n" < /proc/1/environ | sed -n "s/^RESEND_API_KEY=//p" | tr -d "\n" | sha256sum' | cut -d' ' -f1; }
sha_chave_arquivo() { docker run --rm -v "$VOL_CHAVES:/c:ro" --entrypoint sh mysql:8.4 -c 'tr -d "\n" < /c/resend_api_key | sha256sum' | cut -d' ' -f1; }
LOG_APP="$SAIDA/app-chave.log"
reiniciar_app() {  # reinicia o jogo e guarda em $LOG_APP só o log desta subida
  local desde; desde="$(date -u +%Y-%m-%dT%H:%M:%S.%NZ)"
  dc restart app >/dev/null 2>&1 || return 1
  esperar_pronto || return 1
  docker logs --since "$desde" "$app" >"$LOG_APP" 2>&1
}
c="$(chave_no_processo)"
docker logs "$app" >"$LOG_APP" 2>&1
if [ "$c" = "0" ] && grep -qF "[Email] AVISO: RESEND_API_KEY e EMAIL_FROM ausente" "$LOG_APP" && ! grep -q "^chaves:" "$LOG_APP"; then
  ok "sem o arquivo: jogo sem RESEND_API_KEY no processo, aviso do e-mail no log e nada sobre chaves"
else
  falha "sem o arquivo (RESEND_API_KEY no processo: $c)"; mostra "$LOG_APP"
fi
desde="$(date -u +%Y-%m-%dT%H:%M:%S.%NZ)"
essencial "recria o jogo com RESEND_API_KEY e EMAIL_FROM como variáveis do projeto" env RESEND_API_KEY="re_variavel_do_projeto_0123456789" EMAIL_FROM="Teste <teste@exemplo.invalid>" docker compose -p "$PROJ" -f compose.yml up -d app
essencial "jogo pronto depois de recriar com as variáveis" esperar_pronto
app="$(dc ps -q app)"
docker logs --since "$desde" "$app" >"$LOG_APP" 2>&1
env_app="$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$app")"
if [ "$(chave_no_processo)" = "0" ] && grep -qF "[Email] AVISO: RESEND_API_KEY ausente" "$LOG_APP" && ! grep -q "^RESEND_API_KEY=" <<<"$env_app" && grep -q "^EMAIL_FROM=Teste <teste@exemplo.invalid>$" <<<"$env_app"; then
  ok "variável do projeto RESEND_API_KEY ignorada (nem no container nem no processo); EMAIL_FROM passa"
else
  falha "variável do projeto RESEND_API_KEY"; mostra "$LOG_APP"
fi
confere "grava uma chave fictícia válida (re_ + letras, números e _), 0400, dono 1000" gravar_chave 'printf "re_teste_%s\n" "$(head -c 24 /dev/urandom | od -An -v -tx1 | tr -d " \n")" > /c/resend_api_key && chown 1000:1000 /c/resend_api_key && chmod 0400 /c/resend_api_key'
essencial "jogo reiniciado e pronto com a chave no volume" reiniciar_app
if [ "$(chave_no_processo)" = "1" ] && [ "$(sha_chave_processo)" = "$(sha_chave_arquivo)" ] && grep -qF "chaves: chave do Resend lida de /chaves/resend_api_key" "$LOG_APP" && grep -qF "[Email] Resend configurado" "$LOG_APP"; then
  ok "chave do arquivo no processo do jogo (sha256 igual ao do arquivo) e Resend configurado"
else
  falha "chave válida no arquivo"; mostra "$LOG_APP"
fi
env_app="$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$app")"
confere "variáveis do container do jogo sem RESEND_API_KEY com a chave lida" bash -c '! grep -q "^RESEND_API_KEY=" <<<"$1"' _ "$env_app"
docker logs "$app" >"$SAIDA/app-logs-todos.txt" 2>&1
printf '%s\n' "$env_app" >"$SAIDA/app-env.txt"
docker inspect -f '{{.Path}} {{json .Args}} {{json .Config.Entrypoint}} {{json .Config.Cmd}}' "$app" >"$SAIDA/app-args.txt" 2>&1
# Procura a chave nos arquivos sem imprimi-la; o mesmo container prova antes que a busca a encontraria (controle).
sem_chave() {
  docker run --rm -v "$VOL_CHAVES:/c:ro" -v "$SAIDA:/t:ro" --entrypoint sh mysql:8.4 -c '
    s="$(cat /c/resend_api_key)"; [ "${#s}" -ge 10 ] || exit 3
    printf "x%sy\n" "$s" > /tmp/controle; [ "$(grep -cF -- "$s" /tmp/controle)" = 1 ] || exit 3
    for a in "$@"; do [ -s "/t/$a" ] || exit 3; [ "$(grep -cF -- "$s" "/t/$a")" = 0 ] || exit 1; done' _ "$@"
}
confere "chave fora do log, das variáveis e dos argumentos do jogo" sem_chave app-logs-todos.txt app-env.txt app-args.txt
# Cada arquivo recusado: jogo de pé (pronto), sem RESEND_API_KEY no processo, aviso no log.
recusa_chave() {  # $1 = nome do caso ; $2 = como criar o arquivo (sh, root)
  if ! gravar_chave "$2"; then falha "chave $1: não preparou o caso"; return; fi
  if ! reiniciar_app; then falha "chave $1: jogo não ficou pronto"; return; fi
  if [ "$(chave_no_processo)" = "0" ] && grep -qF "chaves: AVISO: /chaves/resend_api_key RECUSADO" "$LOG_APP" && grep -qF "[Email] AVISO: RESEND_API_KEY ausente" "$LOG_APP"; then
    ok "chave $1: recusada, jogo de pé sem e-mail"
  else
    falha "chave $1"; mostra "$LOG_APP"
  fi
}
recusa_chave "link para arquivo válido" 'printf "re_valida_0123456789" > /c/alvo && chown 1000:1000 /c/alvo && chmod 0400 /c/alvo && ln -s alvo /c/resend_api_key'
recusa_chave "sem o prefixo re_" 'printf "xx_valida_0123456789" > /c/resend_api_key && chown 1000:1000 /c/resend_api_key'
recusa_chave "com hífen" 'printf "re_valida-0123456789" > /c/resend_api_key && chown 1000:1000 /c/resend_api_key'
recusa_chave "com byte NUL" 'printf "re_valida\0000123456789" > /c/resend_api_key && chown 1000:1000 /c/resend_api_key'
recusa_chave "com quebra de linha no meio" 'printf "re_valida\nre_0123456789\n" > /c/resend_api_key && chown 1000:1000 /c/resend_api_key'
recusa_chave "curta (9 caracteres)" 'printf "re_123456" > /c/resend_api_key && chown 1000:1000 /c/resend_api_key'
recusa_chave "longa (203 caracteres)" 'printf "re_%0200d" 0 > /c/resend_api_key && chown 1000:1000 /c/resend_api_key'
recusa_chave "sem leitura para o jogo (dono root, 0400)" 'printf "re_valida_0123456789" > /c/resend_api_key && chmod 0400 /c/resend_api_key'
recusa_chave "pasta no lugar do arquivo" 'mkdir /c/resend_api_key'
recusa_chave "duas quebras de linha no fim" 'printf "re_valida_0123456789\n\n" > /c/resend_api_key && chown 1000:1000 /c/resend_api_key && chmod 0400 /c/resend_api_key'
# Aceitas: sem quebra de linha no fim, e no limite (200 caracteres + uma quebra = 201 bytes). Mesmo valor no processo.
aceita_chave() {  # $1 = nome do caso ; $2 = como criar o arquivo (sh, root)
  if ! gravar_chave "$2"; then falha "chave $1: não preparou o caso"; return; fi
  if ! reiniciar_app; then falha "chave $1: jogo não ficou pronto"; return; fi
  if [ "$(chave_no_processo)" = "1" ] && [ "$(sha_chave_processo)" = "$(sha_chave_arquivo)" ] && grep -qF "chaves: chave do Resend lida de /chaves/resend_api_key" "$LOG_APP"; then
    ok "chave $1: aceita, mesmo valor no processo do jogo"
  else
    falha "chave $1"; mostra "$LOG_APP"
  fi
}
aceita_chave "sem quebra de linha no fim" 'printf "re_semquebra_0123456789" > /c/resend_api_key && chown 1000:1000 /c/resend_api_key && chmod 0400 /c/resend_api_key'
aceita_chave "de 200 caracteres e uma quebra no fim (201 bytes)" 'printf "re_%0197d\n" 7 > /c/resend_api_key && chown 1000:1000 /c/resend_api_key && chmod 0400 /c/resend_api_key'
confere "apaga a chave do volume" gravar_chave 'true'
# 10c. Ferramenta do operador (chave-resend.sh, da imagem do backup, a mesma que vai para a VPS): grava a chave nova
# guardando a que estava em uso, volta, desliga e apaga a anterior; resend_api_key.anterior nunca é sobrescrita; formato
# inválido, pasta, link e troca pendente são recusados (código 1) sem mudar nada no volume; nunca mostra a chave.
FERR_TODA="$SAIDA/ferramenta-toda.txt"; FERR="$SAIDA/ferramenta-ultima.txt"; : >"$FERR_TODA"
ferramenta() {  # argumentos = os da ferramenta; entrada padrão = a do chamador; imprime o código de saída
  local c
  docker run --rm -i -v "$VOL_CHAVES:/c" --entrypoint /usr/local/bin/chave-resend.sh "$BKP" "$@" >"$FERR" 2>&1
  c=$?
  cat "$FERR" >>"$FERR_TODA"
  echo "$c"
}
estado_vol() {  # tudo que há no volume (até arquivos ocultos), sem valores: tipo, dono, modo, tamanho e sha256 (16)
  docker run --rm -v "$VOL_CHAVES:/c:ro" --entrypoint sh mysql:8.4 -c '
    cd /c || exit 3
    for f in $(ls -A | LC_ALL=C sort); do
      if [ -L "$f" ]; then echo "$f link $(readlink "$f")"
      elif [ -d "$f" ]; then echo "$f pasta $(ls -A "$f" | wc -l)"
      else echo "$f $(stat -c "%u %a %s" "$f") $(tr -d "\n" < "$f" | sha256sum | cut -c1-16)"; fi
    done'
}
prepara_vol() { gravar_chave "rm -rf /c/resend_api_key.anterior /c/.novo.*; $1"; }  # volume limpo + o caso (sh, root)
nova_chave() { printf 're_teste_%s' "$(head -c 24 /dev/urandom | od -An -v -tx1 | tr -d ' \n')"; }
sha16() { printf '%s' "$1" | sha256sum | cut -c1-16; }
arq() { printf '%s 1000 400 %s %s' "$1" "$3" "$(sha16 "$2")"; }  # $1 nome, $2 chave, $3 bytes
k1="$(nova_chave)"; k2="$(nova_chave)"; k3="$(nova_chave)"; k200="re_$(head -c 99 /dev/urandom | od -An -v -tx1 | tr -d ' \n' | cut -c1-197)"
E1="$(arq resend_api_key "$k1" $((${#k1} + 1)))"
recusa_ferr() {  # $1 = nome; $2 = comando que gera a entrada (vazio = nenhuma); resto = argumentos da ferramenta
  local nome="$1" ent="$2" antes depois r; shift 2
  antes="$(estado_vol)"
  if [ -n "$ent" ]; then r="$(eval "$ent" | ferramenta "$@")"; else r="$(ferramenta "$@" </dev/null)"; fi
  depois="$(estado_vol)"
  if [ "$r" = "1" ] && [ "$antes" = "$depois" ] && grep -qF "chave-resend: RECUSADO:" "$FERR"; then
    ok "ferramenta, $nome: recusada (código 1), volume igual"
  else
    falha "ferramenta, $nome (código $r)"; printf 'antes:\n%s\ndepois:\n%s\n' "$antes" "$depois"; cat "$FERR"
  fi
}
prepara_vol 'true'
r="$(ferramenta estado </dev/null)"
if [ "$r" = "0" ] && [ "$(cat "$FERR")" = "$(printf 'resend_api_key: ausente\nresend_api_key.anterior: ausente')" ]; then ok "ferramenta, estado com o volume vazio"; else falha "ferramenta, estado vazio (código $r)"; cat "$FERR"; fi
r="$(printf '%s\n' "$k1" | ferramenta gravar)"
if [ "$r" = "0" ] && [ "$(estado_vol)" = "$E1" ] && grep -qF "chave gravada (válida, sha256 $(sha16 "$k1"))" "$FERR"; then ok "ferramenta, gravar no volume vazio: só resend_api_key, 0400, dono 1000, sem temporário"; else falha "ferramenta, gravar no volume vazio (código $r)"; estado_vol; cat "$FERR"; fi
essencial "jogo reiniciado e pronto com a chave gravada pela ferramenta" reiniciar_app
if [ "$(chave_no_processo)" = "1" ] && [ "$(sha_chave_processo)" = "$(printf '%s' "$k1" | sha256sum | cut -d' ' -f1)" ]; then ok "ferramenta: o jogo usa a chave gravada (sha256 igual)"; else falha "ferramenta: o jogo não usa a chave gravada"; mostra "$LOG_APP"; fi
r="$(printf '%s' "$k2" | ferramenta gravar)"
if [ "$r" = "0" ] && [ "$(estado_vol)" = "$(arq resend_api_key "$k2" ${#k2})"$'\n'"$(arq resend_api_key.anterior "$k1" $((${#k1} + 1)))" ] && grep -qF "ficou em resend_api_key.anterior (válida, sha256 $(sha16 "$k1"))" "$FERR"; then ok "ferramenta, gravar por cima (sem quebra de linha no fim): a chave em uso fica em resend_api_key.anterior"; else falha "ferramenta, gravar por cima (código $r)"; estado_vol; cat "$FERR"; fi
# P3-079-R2-01: o ciclo inteiro da segunda chave. O jogo reinicia e usa K2 (sha256 no processo) antes do voltar.
essencial "jogo reiniciado e pronto com a segunda chave (K2)" reiniciar_app
if [ "$(chave_no_processo)" = "1" ] && [ "$(sha_chave_processo)" = "$(printf '%s' "$k2" | sha256sum | cut -d' ' -f1)" ] && [ "$k2" != "$k1" ]; then ok "ferramenta: depois do segundo gravar o jogo usa K2 (sha256 no processo igual ao de K2)"; else falha "ferramenta: o jogo não usa K2 depois do segundo gravar"; mostra "$LOG_APP"; fi
recusa_ferr "gravar com troca pendente (anterior existe)" "printf '%s\n' \"\$k3\"" gravar
recusa_ferr "desligar com troca pendente (anterior existe)" "" desligar
r="$(ferramenta estado </dev/null)"
if [ "$r" = "0" ] && [ "$(cat "$FERR")" = "$(printf 'resend_api_key: válida, sha256 %s, dono 1000, modo 400\nresend_api_key.anterior: válida, sha256 %s, dono 1000, modo 400' "$(sha16 "$k2")" "$(sha16 "$k1")")" ]; then ok "ferramenta, estado: as duas chaves, sem valor"; else falha "ferramenta, estado com as duas (código $r)"; cat "$FERR"; fi
r="$(ferramenta voltar </dev/null)"
if [ "$r" = "0" ] && [ "$(estado_vol)" = "$E1" ]; then ok "ferramenta, voltar: a anterior volta a ser resend_api_key e a anterior some"; else falha "ferramenta, voltar (código $r)"; estado_vol; cat "$FERR"; fi
essencial "jogo reiniciado e pronto depois de voltar" reiniciar_app
if [ "$(chave_no_processo)" = "1" ] && [ "$(sha_chave_processo)" = "$(printf '%s' "$k1" | sha256sum | cut -d' ' -f1)" ]; then ok "ferramenta, voltar: o jogo volta a usar a chave anterior"; else falha "ferramenta, voltar: o jogo não usa a anterior"; mostra "$LOG_APP"; fi
recusa_ferr "voltar sem anterior" "" voltar
recusa_ferr "entrada com duas quebras de linha no fim" "printf 're_valida_0123456789\n\n'" gravar
recusa_ferr "entrada com quebra de linha no meio" "printf 're_valida\nre_0123456789\n'" gravar
recusa_ferr "entrada com hífen" "printf 're_valida-0123456789\n'" gravar
recusa_ferr "entrada sem o prefixo re_" "printf 'xx_valida_0123456789\n'" gravar
recusa_ferr "entrada com byte NUL" "printf 're_valida\0000123456789'" gravar
recusa_ferr "entrada curta (9 caracteres)" "printf 're_123456'" gravar
recusa_ferr "entrada longa (201 caracteres)" "printf 're_%0198d' 0" gravar
recusa_ferr "entrada de 300 bytes" "printf 're_%0297d' 0" gravar
recusa_ferr "entrada vazia" "printf ''" gravar
r="$(printf '%s\n' "$k200" | ferramenta gravar)"
if [ "$r" = "0" ] && [ "${#k200}" = "200" ] && [ "$(estado_vol)" = "$(arq resend_api_key "$k200" 201)"$'\n'"$(arq resend_api_key.anterior "$k1" $((${#k1} + 1)))" ]; then ok "ferramenta, gravar chave de 200 caracteres + quebra (201 bytes, o limite)"; else falha "ferramenta, chave de 200 caracteres (código $r)"; estado_vol; cat "$FERR"; fi
r="$(ferramenta apagar-anterior </dev/null)"
if [ "$r" = "0" ] && [ "$(estado_vol)" = "$(arq resend_api_key "$k200" 201)" ]; then ok "ferramenta, apagar-anterior: só a anterior sai"; else falha "ferramenta, apagar-anterior (código $r)"; estado_vol; cat "$FERR"; fi
recusa_ferr "apagar-anterior sem anterior" "" apagar-anterior
prepara_vol "printf '%s\n' '$k1' > /c/resend_api_key && chown 1000:1000 /c/resend_api_key && chmod 0400 /c/resend_api_key"
r="$(ferramenta desligar </dev/null)"
if [ "$r" = "0" ] && [ "$(estado_vol)" = "$(arq resend_api_key.anterior "$k1" $((${#k1} + 1)))" ]; then ok "ferramenta, desligar: resend_api_key vira a anterior"; else falha "ferramenta, desligar (código $r)"; estado_vol; cat "$FERR"; fi
essencial "jogo reiniciado e pronto com o e-mail desligado" reiniciar_app
if [ "$(chave_no_processo)" = "0" ] && grep -qF "[Email] AVISO: RESEND_API_KEY ausente" "$LOG_APP"; then ok "ferramenta, desligar: o jogo sobe sem e-mail"; else falha "ferramenta, desligar: jogo com chave"; mostra "$LOG_APP"; fi
recusa_ferr "desligar sem chave" "" desligar
r="$(ferramenta voltar </dev/null)"
if [ "$r" = "0" ] && [ "$(estado_vol)" = "$E1" ]; then ok "ferramenta, voltar depois de desligar"; else falha "ferramenta, voltar depois de desligar (código $r)"; estado_vol; cat "$FERR"; fi
prepara_vol "mkdir /c/resend_api_key && printf x > /c/resend_api_key/dentro"
recusa_ferr "pasta no lugar de resend_api_key (gravar)" "printf '%s\n' \"\$k3\"" gravar
recusa_ferr "pasta no lugar de resend_api_key (desligar)" "" desligar
if [ "$(estado_vol)" = "resend_api_key pasta 1" ]; then ok "ferramenta: a pasta e o que há dentro continuam lá (nada apagado sozinho)"; else falha "ferramenta: pasta alterada"; estado_vol; fi
prepara_vol "printf '%s\n' '$k1' > /c/alvo && chown 1000:1000 /c/alvo && chmod 0400 /c/alvo && ln -s alvo /c/resend_api_key"
recusa_ferr "link no lugar de resend_api_key (gravar)" "printf '%s\n' \"\$k3\"" gravar
recusa_ferr "link no lugar de resend_api_key (desligar)" "" desligar
if [ "$(estado_vol)" = "$(arq alvo "$k1" $((${#k1} + 1)))"$'\n'"resend_api_key link alvo" ]; then ok "ferramenta: o link e o alvo continuam iguais"; else falha "ferramenta: link alterado"; estado_vol; fi
prepara_vol "printf '%s\n' '$k1' > /c/resend_api_key && chown 1000:1000 /c/resend_api_key && chmod 0400 /c/resend_api_key && mkdir /c/resend_api_key.anterior"
recusa_ferr "pasta no lugar da anterior (gravar)" "printf '%s\n' \"\$k3\"" gravar
recusa_ferr "pasta no lugar da anterior (voltar)" "" voltar
recusa_ferr "pasta no lugar da anterior (desligar)" "" desligar
recusa_ferr "pasta no lugar da anterior (apagar-anterior)" "" apagar-anterior
prepara_vol "printf '%s\n' '$k1' > /c/resend_api_key && chown 1000:1000 /c/resend_api_key && chmod 0400 /c/resend_api_key && ln -s resend_api_key /c/resend_api_key.anterior"
recusa_ferr "link no lugar da anterior (voltar)" "" voltar
recusa_ferr "link no lugar da anterior (apagar-anterior)" "" apagar-anterior
prepara_vol "printf 're_valida-0123456789\n' > /c/resend_api_key.anterior"
recusa_ferr "voltar para anterior fora do formato" "" voltar
prepara_vol 'true'
for u in "" "xyz" "gravar extra"; do
  # shellcheck disable=SC2086
  r="$(ferramenta $u </dev/null)"
  if [ "$r" = "2" ] && [ -z "$(estado_vol)" ]; then ok "ferramenta, uso inválido ('$u'): código 2, nada criado"; else falha "ferramenta, uso inválido ('$u', código $r)"; fi
done
r="$(docker run --rm --entrypoint /usr/local/bin/chave-resend.sh "$BKP" estado </dev/null 2>&1)"; c=$?
if [ "$c" = "1" ] && grep -qF "o volume não está montado em /c" <<<"$r"; then ok "ferramenta sem o volume montado: recusada (código 1)"; else falha "ferramenta sem o volume (código $c)"; fi
# 10d. Uma execução por vez e execução interrompida (P2-079-R2-02). A ferramenta pega uma trava exclusiva (flock) no
# diretório do volume antes de olhar qualquer arquivo; outra execução no mesmo volume é recusada sem mudar nada. A trava
# some quando o processo termina, mesmo morto. Interrompida entre guardar a anterior e publicar a nova, a chave em uso
# não muda e a anterior é cópia dela.
ferramenta_x() {  # $1 = opções a mais do docker run (palavras); resto = argumentos da ferramenta
  local extra="$1" c; shift
  # shellcheck disable=SC2086
  docker run --rm -i $extra -v "$VOL_CHAVES:/c" --entrypoint /usr/local/bin/chave-resend.sh "$BKP" "$@" >"$FERR" 2>&1
  c=$?
  cat "$FERR" >>"$FERR_TODA"
  echo "$c"
}
concorrente() {  # a ferramenta com nome e limite de 60 s: uma trava que esperasse em vez de recusar não prende o teste
  local c  # -k 5: o docker run repassa o TERM ao container e fica esperando; o KILL derruba o cliente, e o rm -f, o container
  timeout -k 5 60 docker run --rm -i --name "$PROJ-ferr-concorrente" -v "$VOL_CHAVES:/c" --entrypoint /usr/local/bin/chave-resend.sh "$BKP" "$@" >"$FERR" 2>&1
  c=$?
  docker rm -f "$PROJ-ferr-concorrente" >/dev/null 2>&1
  cat "$FERR" >>"$FERR_TODA"
  echo "$c"
}
recusa_trava() {  # como recusa_ferr, exigindo a recusa pela trava
  local nome="$1" ent="$2" antes depois r; shift 2
  antes="$(estado_vol)"
  if [ -n "$ent" ]; then r="$(eval "$ent" | concorrente "$@")"; else r="$(concorrente "$@" </dev/null)"; fi
  depois="$(estado_vol)"
  if [ "$r" = "1" ] && [ "$antes" = "$depois" ] && grep -qF "chave-resend: RECUSADO: outra execução da chave-resend está usando este volume agora" "$FERR"; then
    ok "trava: $nome com outra execução em andamento: recusada (código 1), volume igual"
  else
    falha "trava: $nome com outra execução em andamento (código $r)"; printf 'antes:\n%s\ndepois:\n%s\n' "$antes" "$depois"; cat "$FERR"
  fi
}
K1_EM_USO="printf '%s\n' '$k1' > /c/resend_api_key && chown 1000:1000 /c/resend_api_key && chmod 0400 /c/resend_api_key"
E1A="$E1"$'\n'"$(arq resend_api_key.anterior "$k1" $((${#k1} + 1)))"   # K1 em uso e cópia de K1 na anterior
tem_temporario() { docker run --rm -v "$VOL_CHAVES:/c:ro" --entrypoint sh mysql:8.4 -c 'ls -A /c | grep -q "^\.novo\."'; }
FIFO="$SAIDA/entrada-presa"; mkfifo "$FIFO"
presa_inicia() {  # gravar parado lendo a entrada padrão (um FIFO aberto e sem dados), com a trava na mão
  local i
  docker run --rm -i --name "$PROJ-ferr-presa" -v "$VOL_CHAVES:/c" --entrypoint /usr/local/bin/chave-resend.sh "$BKP" gravar <"$FIFO" >"$SAIDA/ferr-presa.txt" 2>&1 &
  PRESA=$!; AUX_PIDS="$AUX_PIDS $PRESA"
  exec 8>"$FIFO"
  for i in $(seq 1 120); do tem_temporario && return 0; sleep 0.5; done
  return 1
}
# a) Duas rotações ao mesmo tempo (o caso reproduzido pelo GPT): a primeira passa das conferências e para lendo a chave;
#    a segunda chega nesse instante.
prepara_vol "$K1_EM_USO"
essencial "trava: primeiro gravar parado lendo a chave (temporário criado depois da trava e das conferências)" presa_inicia
recusa_trava "segundo gravar (outra chave)" "printf '%s\n' \"\$k3\"" gravar
recusa_trava "voltar" "" voltar
recusa_trava "desligar" "" desligar
recusa_trava "apagar-anterior" "" apagar-anterior
recusa_trava "estado" "" estado
printf '%s\n' "$k2" >&8; exec 8>&-
wait "$PRESA"; r=$?
cat "$SAIDA/ferr-presa.txt" >>"$FERR_TODA"
if [ "$r" = "0" ] && [ "$(estado_vol)" = "$(arq resend_api_key "$k2" $((${#k2} + 1)))"$'\n'"$(arq resend_api_key.anterior "$k1" $((${#k1} + 1)))" ]; then
  ok "trava: o primeiro gravar termina (código 0); K1, a chave original, fica na anterior e K3 não entrou"
else
  falha "trava: primeiro gravar (código $r)"; estado_vol; cat "$SAIDA/ferr-presa.txt"
fi
r="$(ferramenta estado </dev/null)"
if [ "$r" = "0" ] && ! grep -q "^aviso:" "$FERR"; then ok "trava: solta quando a execução termina (estado responde, sem aviso)"; else falha "trava: estado depois (código $r)"; cat "$FERR"; fi
# b) Corrida sem nada parado: 20 rodadas, cada uma com dois gravar disparados juntos no mesmo container. Em todas, um só
#    termina (0), o outro é recusado (1), a anterior é K1 e a chave em uso é a de quem terminou.
corrida="$(docker run --rm -v "$VOL_CHAVES:/c" -e K1="$k1" -e K2="$k2" -e K3="$k3" --entrypoint sh "$BKP" -c '
  certas=0
  for i in $(seq 1 20); do
    rm -f /c/resend_api_key /c/resend_api_key.anterior /c/.novo.*
    printf "%s\n" "$K1" > /c/resend_api_key && chown 1000:1000 /c/resend_api_key && chmod 0400 /c/resend_api_key
    ( printf "%s\n" "$K2" | chave-resend.sh gravar >/dev/null 2>&1; echo $? > /tmp/a ) &
    ( printf "%s\n" "$K3" | chave-resend.sh gravar >/dev/null 2>&1; echo $? > /tmp/b ) &
    wait
    ab="$(cat /tmp/a)$(cat /tmp/b)"
    ant="$(tr -d "\n" < /c/resend_api_key.anterior 2>/dev/null)"; atual="$(tr -d "\n" < /c/resend_api_key)"
    if [ "$ant" = "$K1" ] && { { [ "$ab" = 01 ] && [ "$atual" = "$K2" ]; } || { [ "$ab" = 10 ] && [ "$atual" = "$K3" ]; }; }; then
      certas=$((certas + 1))
    else
      echo "rodada $i: códigos $ab, anterior igual a K1: $([ "$ant" = "$K1" ] && echo sim || echo não)"
    fi
  done
  echo "rodadas certas: $certas de 20"' 2>&1)"
printf '%s\n' "$corrida" >>"$FERR_TODA"
if [ "$(tail -n 1 <<<"$corrida")" = "rodadas certas: 20 de 20" ]; then ok "trava: 20 corridas de dois gravar juntos, sempre um só termina e K1 fica na anterior"; else falha "trava: corridas"; printf '%s\n' "$corrida"; fi
# c) Morto (kill -9) com a trava na mão, parado lendo a chave: nada muda além de um temporário vazio; a trava sai junto.
prepara_vol "$K1_EM_USO"
essencial "interrupção: gravar parado lendo a chave" presa_inicia
docker kill "$PROJ-ferr-presa" >/dev/null 2>&1; exec 8>&-; wait "$PRESA"; r=$?
vol="$(estado_vol)"
if [ "$r" = "137" ] && [ "$(grep -v '^\.novo\.' <<<"$vol")" = "$E1" ] && [ "$(grep -c '^\.novo\.[A-Za-z0-9]* 0 600 0 e3b0c44298fc1c14$' <<<"$vol")" = "1" ] && [ "$(wc -l <<<"$vol")" = "2" ]; then
  ok "interrupção: morto com kill -9 (137): K1 intacta, sem anterior, só um temporário vazio de root"
else
  falha "interrupção: kill -9 (código $r)"; printf '%s\n' "$vol"
fi
r="$(ferramenta estado </dev/null)"
if [ "$r" = "0" ] && grep -qF "aviso: 1 temporário(s) de execução interrompida" "$FERR" && ! grep -qF "cópia exata" "$FERR"; then ok "interrupção: a trava saiu com o processo morto; estado avisa do temporário"; else falha "interrupção: estado depois do kill (código $r)"; cat "$FERR"; fi
recusa_ferr "gravar inválido com temporário sobrando (o temporário fica)" "printf 're_valida-0123456789\n'" gravar
r="$(printf '%s\n' "$k2" | ferramenta gravar)"
if [ "$r" = "0" ] && grep -qF "apagado o temporário de uma execução interrompida" "$FERR" && [ "$(estado_vol)" = "$(arq resend_api_key "$k2" $((${#k2} + 1)))"$'\n'"$(arq resend_api_key.anterior "$k1" $((${#k1} + 1)))" ]; then
  ok "interrupção: o gravar seguinte funciona e apaga o temporário que sobrou"
else
  falha "interrupção: gravar seguinte (código $r)"; estado_vol; cat "$FERR"
fi
# d) Interrompido entre guardar a anterior e publicar a nova. Um mv falso (só neste teste, pelo PATH): na publicação
#    final (destino /c/resend_api_key), "matar" mata a ferramenta com kill -9 (--init: ela não é o PID 1) e "falhar"
#    devolve erro; "sinal-anterior" (destino .anterior) e "sinal-nova" (destino resend_api_key) mandam TERM, INT e HUP
#    à ferramenta e fazem o mv de verdade. Sem MV_FALSO ele é o mv de verdade.
FALSO="$SAIDA/falso-mv"; mkdir -p "$FALSO"
cat >"$FALSO/mv" <<'FIM'
#!/bin/sh
for a in "$@"; do ultimo="$a"; done
if [ "${ultimo:-}" = /c/resend_api_key ]; then
  case "${MV_FALSO:-}" in
    matar) kill -9 "$PPID"; sleep 5; exit 1 ;;
    falhar) echo "mv falso: falha simulada" >&2; exit 1 ;;
    sinal-nova) kill -TERM "$PPID"; kill -INT "$PPID"; kill -HUP "$PPID"; sleep 1 ;;
  esac
fi
if [ "${ultimo:-}" = /c/resend_api_key.anterior ] && [ "${MV_FALSO:-}" = sinal-anterior ]; then
  kill -TERM "$PPID"; kill -INT "$PPID"; kill -HUP "$PPID"; sleep 1
fi
exec /usr/bin/mv "$@"
FIM
chmod 0755 "$FALSO/mv"
FALSO_OPC="--init -v $FALSO:/falso:ro -e PATH=/falso:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
prepara_vol "$K1_EM_USO"
r="$(printf '%s\n' "$k2" | ferramenta_x "$FALSO_OPC" gravar)"
if [ "$r" = "0" ] && [ "$(estado_vol)" = "$(arq resend_api_key "$k2" $((${#k2} + 1)))"$'\n'"$(arq resend_api_key.anterior "$k1" $((${#k1} + 1)))" ]; then ok "controle: com o mv falso no PATH e sem MV_FALSO, gravar funciona normalmente"; else falha "controle do mv falso (código $r)"; estado_vol; cat "$FERR"; fi
prepara_vol "$K1_EM_USO"
r="$(printf '%s\n' "$k2" | ferramenta_x "$FALSO_OPC -e MV_FALSO=matar" gravar)"
vol="$(estado_vol)"
if [ "$r" = "137" ] && [ "$(grep -v '^\.novo\.' <<<"$vol")" = "$E1A" ] && [ "$(grep -c "^\.novo\.[A-Za-z0-9]* 1000 400 $((${#k2} + 1)) $(sha16 "$k2")\$" <<<"$vol")" = "1" ] && [ "$(wc -l <<<"$vol")" = "3" ]; then
  ok "interrupção entre a anterior e a nova (kill -9): K1 em uso, anterior = cópia de K1, K2 só no temporário"
else
  falha "interrupção entre a anterior e a nova (código $r)"; printf '%s\n' "$vol"; cat "$FERR"
fi
r="$(ferramenta estado </dev/null)"
if [ "$r" = "0" ] && grep -qF "aviso: resend_api_key.anterior é cópia exata da resend_api_key" "$FERR" && grep -qF "aviso: 1 temporário(s)" "$FERR"; then ok "interrupção: estado avisa da troca parada no meio e do temporário"; else falha "interrupção: estado da troca parada (código $r)"; cat "$FERR"; fi
recusa_ferr "gravar depois da troca parada no meio" "printf '%s\n' \"\$k3\"" gravar
essencial "jogo reiniciado e pronto depois da troca parada no meio" reiniciar_app
if [ "$(chave_no_processo)" = "1" ] && [ "$(sha_chave_processo)" = "$(printf '%s' "$k1" | sha256sum | cut -d' ' -f1)" ]; then ok "interrupção: o jogo continua com K1, a chave de antes"; else falha "interrupção: o jogo não está com K1"; mostra "$LOG_APP"; fi
r="$(ferramenta apagar-anterior </dev/null)"
if [ "$r" = "0" ] && [ "$(estado_vol)" = "$E1" ]; then ok "interrupção: apagar-anterior termina a troca parada (só K1, sem temporário)"; else falha "interrupção: apagar-anterior (código $r)"; estado_vol; cat "$FERR"; fi
prepara_vol "$K1_EM_USO"
r="$(printf '%s\n' "$k2" | ferramenta_x "$FALSO_OPC -e MV_FALSO=falhar" gravar)"
if [ "$r" = "3" ] && grep -qF "mv falso: falha simulada" "$FERR" && grep -qF "chave-resend: ERRO: parou depois de guardar a anterior" "$FERR" && [ "$(estado_vol)" = "$E1A" ]; then
  ok "falha entre a anterior e a nova: código 3, aviso, K1 em uso, anterior = cópia de K1, sem temporário"
else
  falha "falha entre a anterior e a nova (código $r)"; estado_vol; cat "$FERR"
fi
r="$(ferramenta voltar </dev/null)"
if [ "$r" = "0" ] && [ "$(estado_vol)" = "$E1" ]; then ok "falha entre a anterior e a nova: voltar termina a troca (só K1)"; else falha "falha: voltar (código $r)"; estado_vol; cat "$FERR"; fi
# Sinais (TERM, INT, HUP) chegando durante cada um dos dois mv: ignorados ali, o gravar vai até o fim (código 0, K2 em
# uso, K1 na anterior, sem temporário e sem a mensagem de troca parada).
for modo in sinal-anterior sinal-nova; do
  prepara_vol "$K1_EM_USO"
  r="$(printf '%s\n' "$k2" | ferramenta_x "$FALSO_OPC -e MV_FALSO=$modo" gravar)"
  if [ "$r" = "0" ] && [ "$(estado_vol)" = "$(arq resend_api_key "$k2" $((${#k2} + 1)))"$'\n'"$(arq resend_api_key.anterior "$k1" $((${#k1} + 1)))" ] && ! grep -qF "ERRO" "$FERR"; then
    ok "sinal durante a troca ($modo): ignorado, gravar termina (0), K2 em uso, K1 na anterior, sem temporário"
  else
    falha "sinal durante a troca ($modo) (código $r)"; estado_vol; cat "$FERR"
  fi
done
# Controle: fora desse trecho o sinal para o gravar. TERM com a ferramenta parada lendo a chave e a chave entregue
# depois: sai com 1 sem publicar nada (só K1, sem temporário).
prepara_vol "$K1_EM_USO"
essencial "sinal fora da troca: gravar parado lendo a chave" presa_inicia
docker kill --signal TERM "$PROJ-ferr-presa" >/dev/null 2>&1
printf '%s\n' "$k2" >&8; exec 8>&-
wait "$PRESA"; r=$?
cat "$SAIDA/ferr-presa.txt" >>"$FERR_TODA"
if [ "$r" = "1" ] && [ "$(estado_vol)" = "$E1" ]; then ok "controle: TERM antes da troca para o gravar (1), nada publicado (só K1, sem temporário)"; else falha "controle: TERM antes da troca (código $r)"; estado_vol; cat "$SAIDA/ferr-presa.txt"; fi
# e) A mesma chave de novo é recusada (senão a anterior ficaria igual à em uso, o sinal de troca parada no meio).
prepara_vol "$K1_EM_USO"
recusa_ferr "gravar a mesma chave que está em uso" "printf '%s' \"\$k1\"" gravar
rm -f "$FIFO"
# A saída de todas as execuções acima nunca contém uma chave (controle: a mesma busca acha a chave quando ela está lá).
sem_chave_na_saida() {
  local k
  for k in "$k1" "$k2" "$k3" "$k200"; do
    [ "$(printf 'x%sy\n' "$k" | grep -cF -- "$k")" = "1" ] || return 3
    [ -s "$FERR_TODA" ] && [ "$(grep -cF -- "$k" "$FERR_TODA")" = "0" ] || return 1
  done
}
confere "ferramenta: nenhuma chave na saída de nenhuma execução" sem_chave_na_saida
confere "volume de chaves limpo depois dos testes da ferramenta" prepara_vol 'true'
essencial "jogo reiniciado e pronto sem a chave" reiniciar_app
if [ "$(chave_no_processo)" = "0" ] && ! grep -q "^chaves:" "$LOG_APP"; then ok "sem o arquivo de novo: jogo sem RESEND_API_KEY e nada sobre chaves no log"; else falha "sem o arquivo de novo"; mostra "$LOG_APP"; fi
confere "jogo roda como usuário 1000" test "$(dc exec -T app id -u | tr -d '\r')" = "1000"

# 11. Backup: sem senha nas variáveis; conjunto publicado válido pelo critério único (backup/conjunto.sh).
bkp="$(dc ps -q backup)"
env_bkp="$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$bkp")"
confere "variáveis do backup sem senha" bash -c '! grep -Eq "^(MYSQL_PWD|MYSQL_ROOT_PASSWORD)=" <<<"$1"' _ "$env_bkp"
publicado=""
for _ in $(seq 1 60); do
  publicado="$(docker run --rm -v "${PROJ}_backups:/b:ro" --entrypoint sh mysql:8.4 -c 'ls -d /b/conjunto-* 2>/dev/null | head -1')"
  [ -n "$publicado" ] && break
  sleep 2
done
confere "backup publicou um conjunto com a senha lida do volume" test -n "$publicado"
validar_conjunto() {  # $1 = comando que altera uma cópia do conjunto antes de validar (vazio = valida o publicado)
  docker run --rm -v "${PROJ}_backups:/b:ro" --entrypoint sh "$REPO_BKP:$TAG" -c '
    . /usr/local/bin/conjunto.sh || exit 3
    alvo="/b/${1##*/}"
    if [ -n "$2" ]; then cp -a "$alvo" /tmp/conjunto-copia || exit 3; alvo=/tmp/conjunto-copia; sh -c "$2" _ "$alvo" || exit 3; fi
    conjunto_publicado_valido "$alvo" || { echo "$CONJUNTO_MOTIVO" >&2; exit 1; }' _ "$publicado" "$1"
}
confere "conjunto publicado é válido por conjunto_publicado_valido" validar_conjunto ""
c=0; validar_conjunto 'printf x >> "$1/COMPLETO"' 2>/dev/null || c=$?
confere "controle: a mesma validação recusa uma cópia com o manifesto alterado" test "$c" = "1"

# 12. Migração de arquivos pelo compose (P3-075-02): senha do truco_app lida do volume, nunca exposta.
nome_mig="truco-smoke-migrar-$TAG"
c="$(codigo de run -T --name "$nome_mig" migrar-arquivos --origem http://127.0.0.1:9 --simular)"
cp "$SAIDA/saida.txt" "$SAIDA/mig-saida.txt"
if [ "$c" = "0" ] && grep -q "SIMULAÇÃO: nada foi baixado" "$SAIDA/mig-saida.txt" && grep -q '"simulados": [1-9]' "$SAIDA/mig-saida.txt"; then
  ok "migrar-arquivos --simular pelo compose (0), com o banco lido pela senha do volume"
else
  falha "migrar-arquivos --simular (código $c)"; mostra "$SAIDA/mig-saida.txt"
fi
docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$nome_mig" >"$SAIDA/mig-env.txt" 2>&1
docker inspect -f '{{.Path}} {{json .Args}} {{json .Config.Entrypoint}} {{json .Config.Cmd}}' "$nome_mig" >"$SAIDA/mig-args.txt" 2>&1
docker logs "$nome_mig" >"$SAIDA/mig-logs.txt" 2>&1
docker rm -f "$nome_mig" >/dev/null 2>&1
confere "variáveis do container da migração sem DATABASE_URL nem senha" bash -c '! grep -Eq "^(DATABASE_URL|MYSQL_[A-Z_]*PASSWORD|MYSQL_PWD)=" "$1"' _ "$SAIDA/mig-env.txt"
# Procura a senha nos arquivos sem imprimi-la; o mesmo container prova antes que a busca a encontraria (controle).
sem_senha_app() {
  docker run --rm -v "${PROJ}_segredos-app:/a:ro" -v "$SAIDA:/t:ro" --entrypoint sh mysql:8.4 -c '
    s="$(cat /a/mysql_app)"; [ "${#s}" -eq 64 ] || exit 3
    printf "x%sy\n" "$s" > /tmp/controle; [ "$(grep -cF -- "$s" /tmp/controle)" = 1 ] || exit 3
    for a in "$@"; do [ -s "/t/$a" ] || exit 3; [ "$(grep -cF -- "$s" "/t/$a")" = 0 ] || exit 1; done' _ "$@"
}
confere "senha do truco_app fora da saída, das variáveis, dos argumentos e dos logs da migração" sem_senha_app mig-saida.txt mig-env.txt mig-args.txt mig-logs.txt

# 12a. Limpeza das contas de teste pelo compose (serviço limpar-contas-teste): a senha do truco_app vem do volume, só no
# ambiente do processo. `listar` só lê; `limpar` sem --confirmo recusa (2) e não altera nada. O comportamento da limpeza
# em si (apagar, desativar, deixar as reais) é testado em scripts/vps-limpar-contas-smoke.sh.
nome_lim="truco-smoke-limpar-$TAG"
c="$(codigo de run -T --name "$nome_lim" limpar-contas-teste listar)"
cp "$SAIDA/saida.txt" "$SAIDA/lim-saida.txt"
if [ "$c" = "0" ] && grep -qF -- "--- modo listar" "$SAIDA/lim-saida.txt" && grep -qE "^contas [0-9]+ \| de teste \(e-mail em domínio reservado\) [0-9]+ \| demais [0-9]+$" "$SAIDA/lim-saida.txt"; then
  ok "limpar-contas-teste listar pelo compose (0), com o banco lido pela senha do volume"
else
  falha "limpar-contas-teste listar (código $c)"; mostra "$SAIDA/lim-saida.txt"
fi
docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$nome_lim" >"$SAIDA/lim-env.txt" 2>&1
docker inspect -f '{{.Path}} {{json .Args}} {{json .Config.Entrypoint}} {{json .Config.Cmd}}' "$nome_lim" >"$SAIDA/lim-args.txt" 2>&1
docker logs "$nome_lim" >"$SAIDA/lim-logs.txt" 2>&1
docker rm -f "$nome_lim" >/dev/null 2>&1
confere "variáveis do container da limpeza sem DATABASE_URL nem senha" bash -c '! grep -Eq "^(DATABASE_URL|MYSQL_[A-Z_]*PASSWORD|MYSQL_PWD)=" "$1"' _ "$SAIDA/lim-env.txt"
confere "senha do truco_app fora da saída, das variáveis, dos argumentos e dos logs da limpeza" sem_senha_app lim-saida.txt lim-env.txt lim-args.txt lim-logs.txt
c="$(codigo de run --rm -T limpar-contas-teste limpar --esperado 0)"
if [ "$c" = "2" ] && grep -qF "RECUSADO: falta --confirmo; nada foi alterado" "$SAIDA/saida.txt"; then ok "limpar-contas-teste limpar sem --confirmo recusado pelo compose (2)"; else falha "limpar-contas-teste limpar sem --confirmo (código $c)"; mostra; fi

# 12b. Importador dos dados da Manus pelo compose (serviço importar-dados): senha do root lida do volume, arquivo numa
# pasta da máquina montada só para leitura. O arquivo é o banco deste teste, tirado com o mesmo mysqldump da Manus.
IMP="$SAIDA/importacao"; mkdir -m 755 "$IMP"
despejo() { dc exec -T db sh -c 'MYSQL_PWD="$(cat /segredos-root/mysql_root)" mysqldump -h 127.0.0.1 -P 38502 -uroot --no-create-info --skip-lock-tables --complete-insert --hex-blob truco' 2>/dev/null; }
linhas_insert() { grep '^INSERT INTO' | sha256sum | cut -d' ' -f1; }
total_no_banco() { sed -n 's/.*O banco tem hoje \([0-9][0-9]*\) linha(s)\..*/\1/p' "$SAIDA/saida.txt"; }
c="$(IMPORTACAO_DIR="$SAIDA/nao-existe" codigo de run --rm -T importar-dados conferir --arquivo /importacao/dados.sql)"
if [ "$c" != "0" ] && [ ! -e "$SAIDA/nao-existe" ]; then ok "importar-dados recusado sem a pasta do arquivo (código $c, pasta não criada)"; else falha "importar-dados sem a pasta do arquivo (código $c)"; mostra; fi
confere "linha fictícia para o arquivo de dados" dc exec -T db sh -c 'MYSQL_PWD="$(cat /segredos-root/mysql_root)" mysql -h 127.0.0.1 -P 38502 -uroot -e "INSERT INTO truco.users (openId, name) VALUES (\"ficticio-linha-do-teste\", \"Linha Ficticia\")"'
despejo > "$IMP/dados.sql"; chmod 644 "$IMP/dados.sql"
sha_imp="$(sha256sum "$IMP/dados.sql" | cut -d' ' -f1)"
c="$(IMPORTACAO_DIR="$IMP" codigo de run --rm -T importar-dados conferir --arquivo /importacao/dados.sql)"
total="$(total_no_banco)"
if [ "$c" = "0" ] && grep -qF "sha256 $sha_imp," "$SAIDA/saida.txt" && [ "${total:-0}" -gt 0 ]; then ok "importar-dados conferir pelo compose (0), SHA-256 igual ao do sha256sum, $total linha(s) no banco"; else falha "importar-dados conferir (código $c)"; mostra; fi
c="$(IMPORTACAO_DIR="$IMP" codigo de run --rm -T importar-dados importar --arquivo /importacao/dados.sql --sha256 "$sha_imp" --substituir --apagar-linhas "${total:-0}")"
if [ "$c" = "1" ] && grep -q "RECUSADO: o jogo está ligado (.* conexão(ões) do truco_app): pare o serviço app antes de importar. Nada foi alterado." "$SAIDA/saida.txt"; then ok "importar-dados recusado com o jogo ligado (1)"; else falha "importar-dados com o jogo ligado (código $c)"; mostra; fi
confere "para o jogo para importar" dc stop app
c="$(IMPORTACAO_DIR="$IMP" codigo de run --rm -T importar-dados conferir --arquivo /importacao/dados.sql)"
total="$(total_no_banco)"
nome_imp="truco-smoke-importar-$TAG"
c="$(IMPORTACAO_DIR="$IMP" codigo de run -T --name "$nome_imp" importar-dados importar --arquivo /importacao/dados.sql --sha256 "$sha_imp" --substituir --apagar-linhas "${total:-0}")"
cp "$SAIDA/saida.txt" "$SAIDA/imp-saida.txt"
if [ "$c" = "0" ] && grep -q "IMPORTADO E CONFERIDO: .* linha(s) em .* tabela(s), lidas de volta do banco e iguais às do arquivo; $total linha(s) anteriores apagadas." "$SAIDA/imp-saida.txt"; then
  ok "importar-dados importar pelo compose com o jogo parado (0)"
else
  falha "importar-dados importar (código $c)"; mostra "$SAIDA/imp-saida.txt"
fi
confere "banco igual ao arquivo importado (linhas INSERT de um novo mysqldump, byte a byte)" test "$(despejo | linhas_insert)" = "$(linhas_insert < "$IMP/dados.sql")"
docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$nome_imp" >"$SAIDA/imp-env.txt" 2>&1
docker inspect -f '{{.Path}} {{json .Args}} {{json .Config.Entrypoint}} {{json .Config.Cmd}}' "$nome_imp" >"$SAIDA/imp-args.txt" 2>&1
docker logs "$nome_imp" >"$SAIDA/imp-logs.txt" 2>&1
confere "importar-dados roda como o usuário node da imagem (1000) e monta o arquivo só para leitura" test "$(docker inspect -f '{{.Config.User}}|{{range .Mounts}}{{if eq .Destination "/importacao"}}{{.RW}}{{end}}{{end}}' "$nome_imp")" = "node|false"
docker rm -f "$nome_imp" >/dev/null 2>&1
confere "variáveis do container do importador sem senha" bash -c '! grep -Eq "^(DATABASE_URL|MYSQL_[A-Z_]*PASSWORD|MYSQL_PWD)=" "$1"' _ "$SAIDA/imp-env.txt"
# Procura a senha do root nos arquivos sem imprimi-la; o mesmo container prova antes que a busca a encontraria (controle).
sem_senha_root() {
  docker run --rm -v "${PROJ}_segredos-root:/r:ro" -v "$SAIDA:/t:ro" --entrypoint sh mysql:8.4 -c '
    s="$(cat /r/mysql_root)"; [ "${#s}" -eq 64 ] || exit 3
    printf "x%sy\n" "$s" > /tmp/controle; [ "$(grep -cF -- "$s" /tmp/controle)" = 1 ] || exit 3
    for a in "$@"; do [ -s "/t/$a" ] || exit 3; [ "$(grep -cF -- "$s" "/t/$a")" = 0 ] || exit 1; done' _ "$@"
}
confere "senha do root fora da saída, das variáveis, dos argumentos e dos logs do importador" sem_senha_root imp-saida.txt imp-env.txt imp-args.txt imp-logs.txt
confere "dados da linha fictícia fora da saída do importador" bash -c '! grep -q "ficticio-linha-do-teste\|Linha Ficticia" "$1" "$2"' _ "$SAIDA/imp-saida.txt" "$SAIDA/imp-logs.txt"
confere "inicia o jogo depois de importar" dc start app
confere "jogo pronto depois de importar" esperar_pronto
confere "senhas mantidas depois de importar" test "$(hashes)" = "$hashes1"

# 13. Recriar tudo (como uma atualização de imagem): senhas e banco mantidos, jogo pronto de novo.
confere "recria o projeto" dc up -d --force-recreate
confere "jogo pronto depois de recriar" esperar_pronto
confere "segredos mantidos depois de recriar" test "$(hashes)" = "$hashes1"
c="$(INICIALIZAR_BANCO_VAZIO=sim codigo de run --rm -T esquema)"
if [ "$c" = "1" ] && grep -q "já tem .* tabela(s). Recusado" "$SAIDA/saida.txt"; then ok "banco mantido depois de recriar (esquema recusado com tabelas)"; else falha "banco depois de recriar (código $c)"; mostra; fi
confere "sem trava nem temporário sobrando no fim" sem_sobras

echo "$pontos ok, $falhas falha(s)"
if [ "$falhas" -ne 0 ]; then
  dc logs --no-color --tail 80 || true
  exit 1
fi
