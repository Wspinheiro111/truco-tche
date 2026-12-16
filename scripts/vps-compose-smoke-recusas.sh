#!/usr/bin/env bash
# Prova que scripts/vps-compose-smoke.sh RECUSA (código 2, com a mensagem) antes de criar ou apagar qualquer coisa
# (P2-075-02 e P2-075-R2-02): sem a autorização, com COMPOSE_PROJECT_NAME ou COMPOSE_FILE, com Docker remoto (DOCKER_HOST
# ou contexto), com a trava ocupada, com consulta ao Docker ou ao ss falhando, com volume ou container "sentinela" dos
# projetos truco-meu-galo/truco-meu-galo-banco (por nome e por rótulo) e com as portas 38501/38502 ocupadas. Prova
# também que ESTE script recusa com Docker remoto, consulta falhando, ss falhando e outra execução ao mesmo tempo, e que
# uma sentinela que já existia não é tomada como dele. Depois de cada recusa confere que a sentinela continua intacta e
# que nada novo apareceu (todos os containers e volumes da máquina, tags de imagem do teste).
# Uso: VPS_COMPOSE_SMOKE_DESCARTAVEL=sim scripts/vps-compose-smoke-recusas.sh <imagem-jogo> <imagem-backup>
#
# As sentinelas usam os nomes reais: este script também só roda em máquina descartável, com o Docker local (socket
# unix), e recusa (código 2) antes de criar qualquer coisa se: faltar a autorização; COMPOSE_PROJECT_NAME/COMPOSE_FILE
# estiverem definidas; o Docker não for o local; outro teste do compose estiver rodando; uma consulta ao Docker ou ao ss
# falhar; já existir container (nome ou rótulo), volume (nome ou rótulo) ou tag smoke-* dos projetos; as portas estiverem
# em uso. Segura a trava do vps-compose-smoke.sh (flock) a execução inteira e a passa travada aos testes filhos no
# descritor 9 (VPS_COMPOSE_SMOKE_TRAVA_HERDADA=sim); o caso "trava ocupada" chama o filho sem ela. Cada sentinela leva o
# rótulo truco.smoke.dono com o identificador desta execução: só a que tem o rótulo recebe a marca ou é apagada.
set -uo pipefail

PROJ=truco-meu-galo
PROJ_BANCO=truco-meu-galo-banco
SMOKE="$(cd "$(dirname "$0")" && pwd)/vps-compose-smoke.sh"
ESTE="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"
TRAVA=/tmp/truco-vps-compose-smoke.lock

recusa() { echo "vps-compose-smoke-recusas: RECUSADO: $*" >&2; exit 2; }
if [ $# -ne 2 ]; then echo "uso: VPS_COMPOSE_SMOKE_DESCARTAVEL=sim $0 <imagem-jogo> <imagem-backup>" >&2; exit 2; fi
JOGO="$1"; BKP="$2"
[ "${VPS_COMPOSE_SMOKE_DESCARTAVEL:-}" = "sim" ] || recusa "cria sentinelas com os nomes reais; só em máquina descartável, com VPS_COMPOSE_SMOKE_DESCARTAVEL=sim"
[ -z "${COMPOSE_PROJECT_NAME+x}" ] || recusa "COMPOSE_PROJECT_NAME definida"
[ -z "${COMPOSE_FILE+x}" ] || recusa "COMPOSE_FILE definida"
for cmd in docker flock python3 ss mktemp; do command -v "$cmd" >/dev/null 2>&1 || recusa "falta o comando $cmd"; done
docker_local() {
  local h
  if [ -n "${DOCKER_HOST+x}" ]; then case "$DOCKER_HOST" in unix://?*) ;; *) return 1 ;; esac; fi
  h="$(docker context inspect --format '{{.Endpoints.docker.Host}}' 2>/dev/null)" || return 1
  case "$h" in unix://?*) return 0 ;; *) return 1 ;; esac
}
docker_local || recusa "o Docker precisa ser o desta máquina (socket unix); DOCKER_HOST ou o contexto do docker apontam para outro lugar"
if [ "${VPS_COMPOSE_SMOKE_TRAVA_HERDADA:-}" = "sim" ]; then
  { [ /proc/self/fd/9 -ef "$TRAVA" ] && flock -n 9; } || recusa "VPS_COMPOSE_SMOKE_TRAVA_HERDADA=sim, mas o descritor 9 não é a trava $TRAVA travada"
else
  exec 9>>"$TRAVA" || recusa "não abriu a trava $TRAVA"
  flock -n 9 || recusa "outro teste do compose está rodando nesta máquina (vps-compose-smoke ou vps-compose-smoke-recusas; trava $TRAVA)"
fi
docker info >/dev/null 2>&1 || recusa "docker indisponível"

# Recursos dos dois projetos (containers por rótulo e por nome, volumes por rótulo e por nome, tags smoke-*).
# Qualquer consulta que falhe faz a função falhar (nunca vira "nada encontrado").
estado_projetos() {
  local a b n c d v i j
  a="$(docker ps -aq --filter "label=com.docker.compose.project=$PROJ")" || return 1
  b="$(docker ps -aq --filter "label=com.docker.compose.project=$PROJ_BANCO")" || return 1
  n="$(docker ps -a --format '{{.Names}}')" || return 1
  c="$(docker volume ls -q --filter "label=com.docker.compose.project=$PROJ")" || return 1
  d="$(docker volume ls -q --filter "label=com.docker.compose.project=$PROJ_BANCO")" || return 1
  v="$(docker volume ls -q)" || return 1
  i="$(docker images -q --filter "reference=ghcr.io/wspinheiro111/truco-tche:smoke-*")" || return 1
  j="$(docker images -q --filter "reference=ghcr.io/wspinheiro111/truco-tche-backup:smoke-*")" || return 1
  { printf '%s\n' "$a" "$b" "$c" "$d" "$i" "$j"; grep -E "^($PROJ|$PROJ_BANCO)[-_]" <<<"$n" || true; grep -E "^($PROJ|$PROJ_BANCO)_" <<<"$v" || true; } | sed '/^$/d'
}
# Para comparar antes e depois de cada caso: os recursos dos projetos e TODOS os containers e volumes da máquina.
estado_total() {
  local p t v
  p="$(estado_projetos)" || return 1
  t="$(docker ps -aq --no-trunc)" || return 1
  v="$(docker volume ls -q)" || return 1
  printf '%s\n--\n%s\n--\n%s\n' "$p" "$(sort <<<"$t")" "$(sort <<<"$v")"
}
e="$(estado_projetos)" || recusa "não consultou o Docker (containers, volumes ou imagens)"
[ -z "$e" ] || recusa "já existem recursos dos projetos $PROJ/$PROJ_BANCO (ou tags smoke-*) nesta máquina"
for p in 38501 38502; do
  s="$(ss -Hltn "sport = :$p")" || recusa "o ss falhou ao conferir a porta $p"
  [ -z "$s" ] || recusa "a porta $p já está em uso"
done
DONO="recusas-$(date +%s)-$$-$RANDOM"
SAIDA="$(mktemp -d)" || recusa "mktemp falhou"

# ---- Daqui em diante: só recursos com o rótulo truco.smoke.dono=$DONO são desta execução ----
meu_volume() { [ "$(docker volume inspect -f '{{index .Labels "truco.smoke.dono"}}' "$1" 2>/dev/null)" = "$DONO" ]; }
meu_container() { [ "$(docker inspect -f '{{index .Config.Labels "truco.smoke.dono"}}' "$1" 2>/dev/null)" = "$DONO" ]; }
SENT_VOLS=(); SENT_CONTS=(); AUX_PIDS=(); ALHEIOS=()
limpar() {
  local p
  for p in "${AUX_PIDS[@]}"; do kill "$p" 2>/dev/null; wait "$p" 2>/dev/null; done
  for p in "${SENT_CONTS[@]}"; do meu_container "$p" && docker rm -f "$p" >/dev/null 2>&1; done
  for p in "${SENT_VOLS[@]}"; do meu_volume "$p" && docker volume rm "$p" >/dev/null 2>&1; done
  for p in "${ALHEIOS[@]}"; do [ "$(docker volume inspect -f '{{index .Labels "truco.smoke.alheio"}}' "$p" 2>/dev/null)" = "$DONO" ] && docker volume rm "$p" >/dev/null 2>&1; done
  rm -rf -- "$SAIDA"
}
trap limpar EXIT
trap 'exit 1' INT TERM HUP

pontos=0; falhas=0
ok() { pontos=$((pontos + 1)); echo "ok $pontos - $1"; }
falha() { falhas=$((falhas + 1)); echo "FALHOU - $1"; }

# Cria um volume só se o nome estiver livre, com o rótulo desta execução, e confere o rótulo depois (o docker volume
# create devolve sucesso para um volume que já existe, sem mudar os rótulos dele).
criar_volume() {  # $1 = nome; resto = opções do docker volume create
  local nome="$1" v; shift
  v="$(docker volume ls -q)" || return 1
  if grep -qxF -- "$nome" <<<"$v"; then echo "o volume $nome já existe (não é desta execução)" >&2; return 1; fi
  docker volume create --label "truco.smoke.dono=$DONO" "$@" "$nome" >/dev/null || return 1
  meu_volume "$nome" || { echo "o volume $nome não tem o rótulo desta execução (já existia)" >&2; return 1; }
  SENT_VOLS+=("$nome")
}
apagar_volume() { meu_volume "$1" && docker volume rm "$1" >/dev/null; }
criar_container() {  # $1 = nome; resto = opções do docker create
  local nome="$1"; shift
  docker create --name "$nome" --label "truco.smoke.dono=$DONO" "$@" --entrypoint true "$JOGO" >/dev/null || return 1
  meu_container "$nome" || return 1
  SENT_CONTS+=("$nome")
}

# Roda o alvo ($ALVO, padrão: o smoke) com o ambiente dado e exige código 2, a mensagem, nenhuma linha "ok" e nenhum
# recurso novo. $1 = descrição; $2 = trecho esperado; $3 = função que confere a sentinela ("" = nenhuma); resto = env.
# SEM_TRAVA=sim: o filho NÃO herda a trava (descritor 9 fechado).
espera_recusa() {
  local desc="$1" msg="$2" sentinela="$3"; shift 3
  local antes depois c alvo="${ALVO:-$SMOKE}"
  antes="$(estado_total)" || { falha "$desc: não consultou o Docker antes do caso"; return; }
  if [ "${SEM_TRAVA:-}" = "sim" ]; then
    env "$@" bash "$alvo" "$JOGO" "$BKP" >"$SAIDA/saida.txt" 2>&1 9>&-; c=$?
  else
    env "$@" bash "$alvo" "$JOGO" "$BKP" >"$SAIDA/saida.txt" 2>&1; c=$?
  fi
  depois="$(estado_total)" || { falha "$desc: não consultou o Docker depois do caso"; return; }
  if [ "$c" = "2" ] && grep -qF -- "$msg" "$SAIDA/saida.txt" && [ "$depois" = "$antes" ] && ! grep -q '^ok ' "$SAIDA/saida.txt" \
     && { [ -z "$sentinela" ] || "$sentinela"; }; then
    if [ -n "$sentinela" ]; then ok "$desc: recusado (2), sentinela intacta, nada criado"; else ok "$desc: recusado (2), nada criado"; fi
  else
    falha "$desc (código $c)"; sed 's/^/    | /' "$SAIDA/saida.txt" | head -20
  fi
}
AUT=(VPS_COMPOSE_SMOKE_DESCARTAVEL=sim VPS_COMPOSE_SMOKE_TRAVA_HERDADA=sim)

# 1. Sem autorização / variáveis do compose.
espera_recusa "sem VPS_COMPOSE_SMOKE_DESCARTAVEL" "só em máquina descartável, com VPS_COMPOSE_SMOKE_DESCARTAVEL=sim" "" -u VPS_COMPOSE_SMOKE_DESCARTAVEL
espera_recusa "VPS_COMPOSE_SMOKE_DESCARTAVEL=1 (só 'sim' vale)" "com VPS_COMPOSE_SMOKE_DESCARTAVEL=sim" "" VPS_COMPOSE_SMOKE_DESCARTAVEL=1
espera_recusa "COMPOSE_PROJECT_NAME definida" "COMPOSE_PROJECT_NAME definida" "" "${AUT[@]}" COMPOSE_PROJECT_NAME=truco-meu-galo
espera_recusa "COMPOSE_PROJECT_NAME vazia" "COMPOSE_PROJECT_NAME definida" "" "${AUT[@]}" COMPOSE_PROJECT_NAME=
espera_recusa "COMPOSE_FILE definida" "COMPOSE_FILE definida" "" "${AUT[@]}" COMPOSE_FILE=compose.yml

# 2. Trava ocupada por outro teste: estas recusas seguram a trava; o smoke chamado sem herdá-la tem de recusar.
SEM_TRAVA=sim espera_recusa "trava ocupada por outro teste (estas recusas)" "outro teste do compose está rodando" "" VPS_COMPOSE_SMOKE_DESCARTAVEL=sim

# 3. Volumes sentinela (nome real, outro nome do projeto do banco, e só o rótulo do compose).
MARCA="sentinela-$$-$RANDOM"
sentinela_volume() {  # $1 = nome; resto = opções do docker volume create
  local nome="$1"; shift
  criar_volume "$nome" "$@" || return 1
  meu_volume "$nome" && docker run --rm -u 0 -v "$nome:/v" --entrypoint sh "$JOGO" -c "printf %s '$MARCA' > /v/MARCA"
}
volume_intacto() { meu_volume "$VOL_ATUAL" && [ "$(docker run --rm -u 0 -v "$VOL_ATUAL:/v:ro" --entrypoint sh "$JOGO" -c 'cat /v/MARCA')" = "$MARCA" ]; }
for VOL_ATUAL in "${PROJ}_dadosdb" "${PROJ_BANCO}_qualquer"; do
  sentinela_volume "$VOL_ATUAL" || { falha "criar sentinela $VOL_ATUAL"; continue; }
  espera_recusa "volume sentinela $VOL_ATUAL" "já existem volumes dos projetos" volume_intacto "${AUT[@]}"
  volume_intacto || falha "sentinela $VOL_ATUAL perdeu a marca"
  apagar_volume "$VOL_ATUAL"; unset 'SENT_VOLS[-1]'
done
VOL_ATUAL="sentinela-rotulo-$$-$RANDOM"
if sentinela_volume "$VOL_ATUAL" --label "com.docker.compose.project=$PROJ"; then
  espera_recusa "volume com o rótulo do projeto ($VOL_ATUAL)" "já existem volumes dos projetos" volume_intacto "${AUT[@]}"
  apagar_volume "$VOL_ATUAL"; unset 'SENT_VOLS[-1]'
else
  falha "criar sentinela $VOL_ATUAL"
fi

# 4. Containers sentinela (criados, não iniciados): com o rótulo de cada projeto e, sem rótulo, só com o nome.
container_intacto() { meu_container "$CONT_ATUAL" && [ "$(docker inspect -f '{{.Name}} {{index .Config.Labels "com.docker.compose.project"}}' "$CONT_ATUAL" 2>/dev/null)" = "/$CONT_ATUAL $ROT_ATUAL" ]; }
for P_ATUAL in "$PROJ" "$PROJ_BANCO"; do
  CONT_ATUAL="sentinela-$P_ATUAL-$$-$RANDOM"; ROT_ATUAL="$P_ATUAL"
  if criar_container "$CONT_ATUAL" --label "com.docker.compose.project=$P_ATUAL"; then
    espera_recusa "container sentinela do projeto $P_ATUAL" "já existem containers dos projetos" container_intacto "${AUT[@]}"
    meu_container "$CONT_ATUAL" && docker rm -f "$CONT_ATUAL" >/dev/null; unset 'SENT_CONTS[-1]'
  else
    falha "criar container sentinela $CONT_ATUAL"
  fi
done

# 5. Portas ocupadas.
for PORTA_ATUAL in 38501 38502; do
  python3 -m http.server --bind 127.0.0.1 "$PORTA_ATUAL" >"$SAIDA/porta-$PORTA_ATUAL.txt" 2>&1 & AUX_PIDS+=($!)
  # Só chama o teste com a porta de fato ocupada: sem isso o caso rodaria o teste destrutivo inteiro.
  ocupada=nao
  for _ in $(seq 1 300); do
    if [ -n "$(ss -Hltn "sport = :$PORTA_ATUAL")" ]; then ocupada=sim; break; fi
    kill -0 "${AUX_PIDS[-1]}" 2>/dev/null || break
    sleep 0.1
  done
  if [ "$ocupada" = sim ]; then
    porta_intacta() { kill -0 "${AUX_PIDS[-1]}" 2>/dev/null && [ -n "$(ss -Hltn "sport = :$PORTA_ATUAL")" ]; }
    espera_recusa "porta $PORTA_ATUAL ocupada" "a porta $PORTA_ATUAL já está em uso" porta_intacta "${AUT[@]}"
  else
    falha "não deu para ocupar a porta $PORTA_ATUAL para o caso (o teste do compose não foi chamado): $(head -c 300 "$SAIDA/porta-$PORTA_ATUAL.txt")"
  fi
  kill "${AUX_PIDS[-1]}" 2>/dev/null; wait "${AUX_PIDS[-1]}" 2>/dev/null; unset 'AUX_PIDS[-1]'
done

# ---- P2-075-R2-02 ----
# 6. Containers só com o nome dos projetos (sem rótulo do compose).
for P_ATUAL in "$PROJ" "$PROJ_BANCO"; do
  CONT_ATUAL="$P_ATUAL-sentinela-$$-$RANDOM"; ROT_ATUAL=""
  if criar_container "$CONT_ATUAL"; then
    espera_recusa "container só com o nome $P_ATUAL-* (sem rótulo)" "já existem containers dos projetos" container_intacto "${AUT[@]}"
    meu_container "$CONT_ATUAL" && docker rm -f "$CONT_ATUAL" >/dev/null; unset 'SENT_CONTS[-1]'
  else
    falha "criar container sentinela $CONT_ATUAL"
  fi
done

# 7. Docker remoto: DOCKER_HOST tcp e um contexto remoto (numa configuração do docker temporária, só deste caso).
espera_recusa "smoke com DOCKER_HOST=tcp://127.0.0.1:2375" "o Docker precisa ser o desta máquina" "" "${AUT[@]}" DOCKER_HOST=tcp://127.0.0.1:2375
mkdir -p "$SAIDA/docker-config"
if DOCKER_CONFIG="$SAIDA/docker-config" docker context create remoto-teste --docker "host=tcp://127.0.0.1:2375" >/dev/null 2>&1; then
  espera_recusa "smoke com contexto do docker remoto" "o Docker precisa ser o desta máquina" "" "${AUT[@]}" DOCKER_CONFIG="$SAIDA/docker-config" DOCKER_CONTEXT=remoto-teste
else
  falha "criar o contexto remoto de teste"
fi
ALVO="$ESTE" espera_recusa "estas recusas com DOCKER_HOST=tcp://127.0.0.1:2375" "o Docker precisa ser o desta máquina" "" "${AUT[@]}" DOCKER_HOST=tcp://127.0.0.1:2375

# 8. Consulta ao Docker ou ao ss falhando (docker e ss falsos no PATH; o docker falso falha só no subcomando pedido e
# passa o resto ao docker de verdade). Os filhos herdam a trava para chegar até a consulta.
mkdir -p "$SAIDA/falso"
printf '%s\n' '#!/bin/sh' 'case "$1 ${2:-}" in "$DOCKER_FALHAR"*) echo "docker falso: falha simulada em: $*" >&2; exit 1 ;; esac' 'exec "$DOCKER_REAL" "$@"' > "$SAIDA/falso/docker"
printf '%s\n' '#!/bin/sh' 'echo "ss falso: falha simulada" >&2' 'exit 1' > "$SAIDA/falso/ss"
chmod +x "$SAIDA/falso/docker" "$SAIDA/falso/ss"
mkdir -p "$SAIDA/so-ss"; cp "$SAIDA/falso/ss" "$SAIDA/so-ss/ss"
FALSO=(PATH="$SAIDA/falso:$PATH" DOCKER_REAL="$(command -v docker)")
SS_FALSO=(PATH="$SAIDA/so-ss:$PATH")
espera_recusa "smoke com 'docker ps' falhando" "não listou os containers" "" "${AUT[@]}" "${FALSO[@]}" DOCKER_FALHAR=ps
espera_recusa "smoke com 'docker volume ls' falhando" "não listou os volumes" "" "${AUT[@]}" "${FALSO[@]}" "DOCKER_FALHAR=volume ls"
espera_recusa "smoke com o ss falhando (porta conta como em uso)" "a porta 38501 já está em uso" "" "${AUT[@]}" "${SS_FALSO[@]}"
ALVO="$ESTE" espera_recusa "estas recusas com 'docker ps' falhando" "não consultou o Docker" "" "${AUT[@]}" "${FALSO[@]}" DOCKER_FALHAR=ps
ALVO="$ESTE" espera_recusa "estas recusas com 'docker volume ls' falhando" "não consultou o Docker" "" "${AUT[@]}" "${FALSO[@]}" "DOCKER_FALHAR=volume ls"
ALVO="$ESTE" espera_recusa "estas recusas com 'docker images' falhando" "não consultou o Docker" "" "${AUT[@]}" "${FALSO[@]}" DOCKER_FALHAR=images
ALVO="$ESTE" espera_recusa "estas recusas com o ss falhando" "o ss falhou ao conferir a porta 38501" "" "${AUT[@]}" "${SS_FALSO[@]}"

# 9. Concorrência: outra execução destas recusas (sem herdar a trava) e trava herdada falsa.
ALVO="$ESTE" SEM_TRAVA=sim espera_recusa "outra execução destas recusas ao mesmo tempo" "outro teste do compose está rodando" "" VPS_COMPOSE_SMOKE_DESCARTAVEL=sim
SEM_TRAVA=sim espera_recusa "smoke com VPS_COMPOSE_SMOKE_TRAVA_HERDADA=sim sem a trava no descritor 9" "o descritor 9 não é a trava" "" "${AUT[@]}"
ALVO="$ESTE" SEM_TRAVA=sim espera_recusa "estas recusas com VPS_COMPOSE_SMOKE_TRAVA_HERDADA=sim sem a trava no descritor 9" "o descritor 9 não é a trava" "" "${AUT[@]}"

# 10. Propriedade das sentinelas: um volume que já existia com o nome pedido não é tomado (sem marca) nem apagado.
ALHEIO="sentinela-alheia-$$-$RANDOM"
if docker volume create --label "truco.smoke.alheio=$DONO" "$ALHEIO" >/dev/null; then
  ALHEIOS+=("$ALHEIO")
  docker run --rm -u 0 -v "$ALHEIO:/v" --entrypoint sh "$JOGO" -c 'printf %s ALHEIO > /v/MARCA'
  n_antes="${#SENT_VOLS[@]}"
  if criar_volume "$ALHEIO" 2>"$SAIDA/alheio.txt"; then r=tomado; else r=recusado; fi
  if [ "$r" = recusado ] && [ "${#SENT_VOLS[@]}" = "$n_antes" ] && ! meu_volume "$ALHEIO" && grep -qF "já existe (não é desta execução)" "$SAIDA/alheio.txt" \
     && [ "$(docker run --rm -u 0 -v "$ALHEIO:/v:ro" --entrypoint sh "$JOGO" -c 'cat /v/MARCA')" = "ALHEIO" ]; then
    ok "volume que já existia com o nome da sentinela: não é tomado, não recebe a marca e não entra na limpeza"
  else
    falha "volume alheio ($r): $(cat "$SAIDA/alheio.txt")"
  fi
  [ "$(docker volume inspect -f '{{index .Labels "truco.smoke.alheio"}}' "$ALHEIO" 2>/dev/null)" = "$DONO" ] && docker volume rm "$ALHEIO" >/dev/null
else
  falha "criar o volume alheio de teste"
fi

echo "$pontos ok, $falhas falha(s)"
[ "$falhas" -eq 0 ]
