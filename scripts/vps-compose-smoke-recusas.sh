#!/usr/bin/env bash
# Prova que scripts/vps-compose-smoke.sh RECUSA (código 2, com a mensagem) antes de criar ou apagar qualquer coisa
# (P2-075-02): sem a autorização, com COMPOSE_PROJECT_NAME ou COMPOSE_FILE, com a trava ocupada, com volume ou container
# "sentinela" dos projetos truco-meu-galo/truco-meu-galo-banco (por nome e por rótulo) e com as portas 38501/38502
# ocupadas. Depois de cada recusa confere que a sentinela continua intacta e que nada novo apareceu (containers, volumes,
# tags de imagem do teste).
# Uso: VPS_COMPOSE_SMOKE_DESCARTAVEL=sim scripts/vps-compose-smoke-recusas.sh <imagem-jogo> <imagem-backup>
# As sentinelas usam os nomes reais: este script também só roda em máquina descartável e recusa (código 2) se qualquer
# recurso dos dois projetos já existir. Apaga só as sentinelas que ele mesmo criou, pelo nome exato.
set -uo pipefail

PROJ=truco-meu-galo
PROJ_BANCO=truco-meu-galo-banco
SMOKE="$(cd "$(dirname "$0")" && pwd)/vps-compose-smoke.sh"
TRAVA_SMOKE=/tmp/truco-vps-compose-smoke.lock

recusa() { echo "vps-compose-smoke-recusas: RECUSADO: $*" >&2; exit 2; }
if [ $# -ne 2 ]; then echo "uso: VPS_COMPOSE_SMOKE_DESCARTAVEL=sim $0 <imagem-jogo> <imagem-backup>" >&2; exit 2; fi
JOGO="$1"; BKP="$2"
[ "${VPS_COMPOSE_SMOKE_DESCARTAVEL:-}" = "sim" ] || recusa "cria sentinelas com os nomes reais; só em máquina descartável, com VPS_COMPOSE_SMOKE_DESCARTAVEL=sim"
for cmd in docker flock python3 ss mktemp; do command -v "$cmd" >/dev/null 2>&1 || recusa "falta o comando $cmd"; done
docker info >/dev/null 2>&1 || recusa "docker indisponível"

# Estado dos dois projetos nesta máquina (containers e volumes por rótulo e por nome) e das tags de teste.
estado() {
  docker ps -aq --filter "label=com.docker.compose.project=$PROJ"
  docker ps -aq --filter "label=com.docker.compose.project=$PROJ_BANCO"
  docker volume ls -q --filter "label=com.docker.compose.project=$PROJ"
  docker volume ls -q --filter "label=com.docker.compose.project=$PROJ_BANCO"
  docker volume ls -q | grep -E "^($PROJ|$PROJ_BANCO)_"
  docker images -q --filter "reference=ghcr.io/wspinheiro111/truco-tche:smoke-*"
  docker images -q --filter "reference=ghcr.io/wspinheiro111/truco-tche-backup:smoke-*"
  return 0
}
[ -z "$(estado)" ] || recusa "já existem recursos dos projetos $PROJ/$PROJ_BANCO (ou tags smoke-*) nesta máquina"
for p in 38501 38502; do [ -z "$(ss -Hltn "sport = :$p")" ] || recusa "a porta $p já está em uso"; done
SAIDA="$(mktemp -d)" || recusa "mktemp falhou"

SENT_VOLS=(); SENT_CONTS=(); AUX_PIDS=()
limpar() {
  local p
  for p in "${AUX_PIDS[@]}"; do kill "$p" 2>/dev/null; wait "$p" 2>/dev/null; done
  for p in "${SENT_CONTS[@]}"; do docker rm -f "$p" >/dev/null 2>&1; done
  for p in "${SENT_VOLS[@]}"; do docker volume rm "$p" >/dev/null 2>&1; done
  rm -rf -- "$SAIDA"
}
trap limpar EXIT

pontos=0; falhas=0
ok() { pontos=$((pontos + 1)); echo "ok $pontos - $1"; }
falha() { falhas=$((falhas + 1)); echo "FALHOU - $1"; }

# Roda o smoke com o ambiente dado e exige código 2, a mensagem e nenhum recurso novo.
# $1 = descrição; $2 = trecho esperado; $3 = função que confere a sentinela ("" = nenhuma); resto = env para o smoke.
espera_recusa() {
  local desc="$1" msg="$2" sentinela="$3"; shift 3
  local antes c
  antes="$(estado)"
  env "$@" bash "$SMOKE" "$JOGO" "$BKP" >"$SAIDA/saida.txt" 2>&1; c=$?
  if [ "$c" = "2" ] && grep -qF -- "$msg" "$SAIDA/saida.txt" && [ "$(estado)" = "$antes" ] && ! grep -q '^ok ' "$SAIDA/saida.txt" \
     && { [ -z "$sentinela" ] || "$sentinela"; }; then
    if [ -n "$sentinela" ]; then ok "$desc: recusado (2), sentinela intacta, nada criado"; else ok "$desc: recusado (2), nada criado"; fi
  else
    falha "$desc (código $c)"; sed 's/^/    | /' "$SAIDA/saida.txt" | head -20
  fi
}
AUT=(VPS_COMPOSE_SMOKE_DESCARTAVEL=sim)

# 1. Sem autorização / variáveis do compose.
espera_recusa "sem VPS_COMPOSE_SMOKE_DESCARTAVEL" "só em máquina descartável, com VPS_COMPOSE_SMOKE_DESCARTAVEL=sim" "" -u VPS_COMPOSE_SMOKE_DESCARTAVEL
espera_recusa "VPS_COMPOSE_SMOKE_DESCARTAVEL=1 (só 'sim' vale)" "com VPS_COMPOSE_SMOKE_DESCARTAVEL=sim" "" VPS_COMPOSE_SMOKE_DESCARTAVEL=1
espera_recusa "COMPOSE_PROJECT_NAME definida" "COMPOSE_PROJECT_NAME definida" "" "${AUT[@]}" COMPOSE_PROJECT_NAME=truco-meu-galo
espera_recusa "COMPOSE_PROJECT_NAME vazia" "COMPOSE_PROJECT_NAME definida" "" "${AUT[@]}" COMPOSE_PROJECT_NAME=
espera_recusa "COMPOSE_FILE definida" "COMPOSE_FILE definida" "" "${AUT[@]}" COMPOSE_FILE=compose.yml

# 2. Trava ocupada por outra execução.
python3 -c 'import fcntl, sys, time
f = open(sys.argv[1], "a"); fcntl.flock(f, fcntl.LOCK_EX); open(sys.argv[2], "w").close(); time.sleep(300)' "$TRAVA_SMOKE" "$SAIDA/trava-pronta" & AUX_PIDS+=($!)
for _ in $(seq 1 300); do [ -e "$SAIDA/trava-pronta" ] && break; kill -0 "${AUX_PIDS[-1]}" 2>/dev/null || break; sleep 0.1; done
if [ -e "$SAIDA/trava-pronta" ]; then
  espera_recusa "trava ocupada por outro teste" "outro vps-compose-smoke está rodando" "" "${AUT[@]}"
else
  falha "não deu para ocupar a trava para o caso (o teste do compose não foi chamado)"
fi
kill "${AUX_PIDS[-1]}" 2>/dev/null; wait "${AUX_PIDS[-1]}" 2>/dev/null; unset 'AUX_PIDS[-1]'

# 3. Volumes sentinela (nome real, outro nome do projeto do banco, e só o rótulo do compose).
MARCA="sentinela-$$-$RANDOM"
sentinela_volume() {  # $1 = nome; resto = opções do docker volume create
  local nome="$1"; shift
  docker volume create "$@" "$nome" >/dev/null || return 1
  SENT_VOLS+=("$nome")
  docker run --rm -u 0 -v "$nome:/v" --entrypoint sh "$JOGO" -c "printf %s '$MARCA' > /v/MARCA"
}
volume_intacto() { [ "$(docker run --rm -u 0 -v "$VOL_ATUAL:/v:ro" --entrypoint sh "$JOGO" -c 'cat /v/MARCA')" = "$MARCA" ]; }
for VOL_ATUAL in "${PROJ}_dadosdb" "${PROJ_BANCO}_qualquer"; do
  sentinela_volume "$VOL_ATUAL" || { falha "criar sentinela $VOL_ATUAL"; continue; }
  espera_recusa "volume sentinela $VOL_ATUAL" "já existem volumes dos projetos" volume_intacto "${AUT[@]}"
  volume_intacto || falha "sentinela $VOL_ATUAL perdeu a marca"
  docker volume rm "$VOL_ATUAL" >/dev/null; unset 'SENT_VOLS[-1]'
done
VOL_ATUAL="sentinela-rotulo-$$-$RANDOM"
if sentinela_volume "$VOL_ATUAL" --label "com.docker.compose.project=$PROJ"; then
  espera_recusa "volume com o rótulo do projeto ($VOL_ATUAL)" "já existem volumes dos projetos" volume_intacto "${AUT[@]}"
  docker volume rm "$VOL_ATUAL" >/dev/null; unset 'SENT_VOLS[-1]'
else
  falha "criar sentinela $VOL_ATUAL"
fi

# 4. Containers sentinela (criados, não iniciados) com o rótulo de cada projeto.
for P_ATUAL in "$PROJ" "$PROJ_BANCO"; do
  CONT_ATUAL="sentinela-$P_ATUAL-$$-$RANDOM"
  if docker create --name "$CONT_ATUAL" --label "com.docker.compose.project=$P_ATUAL" --entrypoint true "$JOGO" >/dev/null; then
    SENT_CONTS+=("$CONT_ATUAL")
    container_intacto() { [ "$(docker inspect -f '{{.Name}} {{index .Config.Labels "com.docker.compose.project"}}' "$CONT_ATUAL" 2>/dev/null)" = "/$CONT_ATUAL $P_ATUAL" ]; }
    espera_recusa "container sentinela do projeto $P_ATUAL" "já existem containers dos projetos" container_intacto "${AUT[@]}"
    docker rm -f "$CONT_ATUAL" >/dev/null; unset 'SENT_CONTS[-1]'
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

echo "$pontos ok, $falhas falha(s)"
[ "$falhas" -eq 0 ]
