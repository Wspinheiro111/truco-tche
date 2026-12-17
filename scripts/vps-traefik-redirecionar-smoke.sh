#!/usr/bin/env bash
# Teste dos rótulos do Traefik do serviço app (deploy/vps/compose.yml), com um Traefik v3 de verdade e um jogo falso.
# Uso: scripts/vps-traefik-redirecionar-smoke.sh <imagem-com-node> [<imagem-traefik>]
#
# O serviço app sobe pelo próprio compose.yml (docker compose up --no-deps, projeto de nome único), com e sem
# TRUCO_HOST_REDIRECIONAR, então os rótulos são os que o compose grava de verdade; um arquivo extra só troca a imagem e o
# entrypoint por um jogo falso (node respondendo "jogo <host> <caminho>" em 127.0.0.1:38501, rede do host, como na VPS,
# devolvendo o método e o corpo recebidos nos cabeçalhos x-metodo e x-corpo, e anotando cada pedido no log).
# O Traefik roda na rede do host, como na VPS, com websecure em 127.0.0.1:48443, a API em 127.0.0.1:48081 e o
# resolvedor "letsencrypt" apontando para um endereço que não responde: o certificado é o padrão do Traefik (o pedido
# ao Let's Encrypt não é testado aqui; na VPS, ver o README). Confere:
#   sem TRUCO_HOST_REDIRECIONAR: o TRUCO_HOST responde o jogo (o roteador de prioridade 1 nunca é escolhido, sem laço);
#   com TRUCO_HOST_REDIRECIONAR: esse endereço dá 301 para https://TRUCO_HOST com o mesmo caminho e a mesma consulta,
#   o TRUCO_HOST responde o jogo, outro endereço dá 404, e os dois roteadores ficam habilitados, sem erro;
#   produção como a Manus hoje (TRUCO_HOST sem www, www redirecionando): GET dá 301 e HEAD, POST e PUT dão 308 (o
#   redirectregex permanente do Traefik v3: 301 só para GET, 308 para os outros métodos, que mantêm método e corpo), com
#   o mesmo Location; nenhum desses pedidos chega ao jogo; seguindo o 308, o POST chega ao jogo como POST, com o corpo.
# Não toca em nada além do que cria (containers com nome único desta execução) e recusa se as portas estiverem em uso.
set -uo pipefail

recusa() { echo "vps-traefik-redirecionar-smoke: RECUSADO: $*" >&2; exit 2; }
[ $# -ge 1 ] && [ $# -le 2 ] || recusa "uso: $0 <imagem-com-node> [<imagem-traefik>]"
NODE_IMG="$1"; TRAEFIK_IMG="${2:-mirror.gcr.io/library/traefik:v3}"
for cmd in docker jq curl ss; do command -v "$cmd" >/dev/null 2>&1 || recusa "falta o comando $cmd"; done
cd "$(dirname "$0")/../deploy/vps" || recusa "não achou deploy/vps"
porta_ocupada() { local s; s="$(ss -Hltn "sport = :$1")" || return 0; [ -n "$s" ]; }
for p in 38501 48443 48081; do porta_ocupada "$p" && recusa "a porta $p já está em uso nesta máquina"; done
docker image inspect "$NODE_IMG" >/dev/null 2>&1 || recusa "imagem $NODE_IMG ausente"
docker image inspect "$TRAEFIK_IMG" >/dev/null 2>&1 || docker pull -q "$TRAEFIK_IMG" >/dev/null || recusa "não obteve $TRAEFIK_IMG"

SUFIXO="$(date +%s)-$$-$RANDOM"
TRAEFIK="truco-traefik-teste-$SUFIXO"
PROJ_T="truco-traefik-teste-$SUFIXO"
EXTRA="$(mktemp)"; SAIDA_CORPO="$(mktemp)"; SAIDA_CAB="$(mktemp)"; ERRO_API="$(mktemp)"
cat >"$EXTRA" <<EOF
services:
  app:
    image: $NODE_IMG
    entrypoint: ["node", "-e", "require('http').createServer((q,r)=>{let b='';q.on('data',d=>b+=d);q.on('end',()=>{console.log('pedido '+q.headers.host+' '+q.url);console.log('metodo '+q.method+' '+q.headers.host+' '+q.url+' '+b);r.setHeader('x-metodo',q.method);r.setHeader('x-corpo',b);r.end('jogo '+q.headers.host+' '+q.url)})}).listen(38501,'127.0.0.1')"]
EOF
dct() { env -i PATH="$PATH" HOME="${HOME:-/root}" IMAGEM_TAG=teste "${VARS[@]}" docker compose -p "$PROJ_T" -f compose.yml -f "$EXTRA" "$@"; }
VARS=(TRUCO_HOST=teste.exemplo.test)
limpar() { dct down -v --remove-orphans >/dev/null 2>&1; docker rm -f "$TRAEFIK" >/dev/null 2>&1; rm -f "$EXTRA" "$SAIDA_CORPO" "$SAIDA_CAB" "$ERRO_API"; }
trap limpar EXIT

pontos=0; falhas=0
ok() { pontos=$((pontos + 1)); echo "ok $pontos - $1"; }
falha() { falhas=$((falhas + 1)); echo "FALHOU - $1"; }

docker run -d --name "$TRAEFIK" --network host -v /var/run/docker.sock:/var/run/docker.sock:ro "$TRAEFIK_IMG" \
  --providers.docker=true --providers.docker.exposedbydefault=false \
  --entrypoints.websecure.address=127.0.0.1:48443 \
  --api.insecure=true --entrypoints.traefik.address=127.0.0.1:48081 \
  --certificatesresolvers.letsencrypt.acme.email=teste@exemplo.invalid \
  --certificatesresolvers.letsencrypt.acme.storage=/tmp/acme.json \
  --certificatesresolvers.letsencrypt.acme.caserver=https://127.0.0.1:9/directory \
  --certificatesresolvers.letsencrypt.acme.tlschallenge=true >/dev/null || recusa "Traefik não subiu"
for _ in $(seq 1 30); do [ "$(curl -s --noproxy '*' -o /dev/null -w '%{http_code}' http://127.0.0.1:48081/api/rawdata)" = "200" ] && break; sleep 1; done

# Sobe o app do compose.yml (jogo falso) com as variáveis dadas (ex.: TRUCO_HOST=...); recria se já existir.
subir_jogo() {
  dct down -v --remove-orphans >/dev/null 2>&1
  VARS=("$@")
  dct up -d --no-deps app >/dev/null 2>&1 || return 1
  for _ in $(seq 1 30); do [ "$(curl -s --noproxy '*' http://127.0.0.1:38501/x)" = "jogo 127.0.0.1:38501 /x" ] && break; sleep 0.5; done
  # O Traefik lê os rótulos pelo socket do Docker, no tempo dele. Espera os dois roteadores com as regras DESTE caso
  # (até 30 s) em vez de um tempo fixo: com 3 s fixos, num executor lento o caso começava antes e via 404.
  esperar_regras "$(regras_esperadas)"
}
# Espera a API do Traefik mostrar exatamente as regras dadas ($1). Prazo total de 30 s contando o tempo das próprias
# consultas (cada uma limitada a 2 s, e ao que falta do prazo) e o diagnóstico final, que usa a última consulta (não faz
# outra). Só aceita uma consulta que terminou bem (curl e jq com código 0). Esgotado o prazo: esperado, visto (ou o erro
# da última consulta) no stderr e código 1.
esperar_regras() {
  local esperado="$1" visto="" fim resta prazo
  fim=$(( $(agora_ms) + 30000 ))
  while resta=$(( fim - $(agora_ms) )); [ "$resta" -gt 0 ]; do
    prazo=$(( resta < 2000 ? resta : 2000 ))
    if visto="$(regras_no_traefik "$prazo")"; then
      [ "$visto" = "$esperado" ] && return 0
    else
      visto="sem resposta válida da API do Traefik: $(tr '\n' ' ' < "$ERRO_API")"
    fi
    resta=$(( fim - $(agora_ms) ))
    [ "$resta" -gt 500 ] || break
    sleep 0.5
  done
  echo "o Traefik não carregou as regras deste caso em 30 s: esperado [$esperado], visto [$visto]" >&2
  return 1
}
agora_ms() { local t="${EPOCHREALTIME/[.,]/}"; echo $(( t / 1000 )); }
# Regras que o compose gera com as variáveis do caso (TRUCO_HOST_REDIRECIONAR vazio = o próprio TRUCO_HOST).
regras_esperadas() {
  local v host="" redir=""
  for v in "${VARS[@]}"; do case "$v" in TRUCO_HOST=*) host="${v#*=}" ;; TRUCO_HOST_REDIRECIONAR=*) redir="${v#*=}" ;; esac; done
  printf 'truco-meu-galo-redirecionar@docker enabled Host(`%s`);truco-meu-galo@docker enabled Host(`%s`)' "${redir:-$host}" "$host"
}
# Regras dos roteadores truco-meu-galo* na API do Traefik. $1 = prazo da consulta em ms (padrão 2000; conexão até 1 s).
# Código diferente de 0 se a API não responder no prazo, der erro HTTP ou devolver JSON inválido (erro em $ERRO_API).
regras_no_traefik() {
  local ms="${1:-2000}" s json
  printf -v s '%d.%03d' $(( ms / 1000 )) $(( ms % 1000 ))
  json="$(curl -fsS --noproxy '*' --connect-timeout 1 --max-time "$s" http://127.0.0.1:48081/api/http/routers 2>"$ERRO_API")" || return 1
  jq -r '[.[] | select(.name | startswith("truco-meu-galo")) | "\(.name) \(.status) \(.rule)"] | sort | join(";")' <<<"$json" 2>"$ERRO_API"
}
pedidos_no_jogo() { docker logs "$(dct ps -q app)" 2>&1 | grep -c "^pedido $1 " || true; }
pedir() {  # $1 = host, $2 = caminho; imprime "código|Location|corpo"
  curl -sk --noproxy "*" --max-time 5 -o "$SAIDA_CORPO" -D "$SAIDA_CAB" --resolve "$1:48443:127.0.0.1" "https://$1:48443$2" >/dev/null
  printf '%s|%s|%s' "$(awk 'NR==1{print $2}' "$SAIDA_CAB")" "$(tr -d '\r' < "$SAIDA_CAB" | sed -n 's/^[Ll]ocation: //p')" "$(cat "$SAIDA_CORPO")"
}
roteadores() { curl -s --noproxy '*' http://127.0.0.1:48081/api/http/routers | jq -r '[.[] | select(.name | startswith("truco-meu-galo")) | "\(.name) \(.status) \(.error // [] | length)"] | sort | join(";")'; }

# 1. Sem TRUCO_HOST_REDIRECIONAR (o ambiente de teste da VPS): só o jogo, sem redirecionar nem laço.
if subir_jogo TRUCO_HOST=teste.exemplo.test; then ok "jogo falso com os rótulos do compose (sem TRUCO_HOST_REDIRECIONAR)"; else falha "subir o jogo falso"; fi
r="$(pedir teste.exemplo.test '/api/health?x=1')"
if [ "$r" = "200||jogo teste.exemplo.test:48443 /api/health?x=1" ]; then ok "sem TRUCO_HOST_REDIRECIONAR: TRUCO_HOST responde o jogo (200, sem 301)"; else falha "sem TRUCO_HOST_REDIRECIONAR: $r"; fi
r="$(roteadores)"
if [ "$r" = "truco-meu-galo-redirecionar@docker enabled 0;truco-meu-galo@docker enabled 0" ]; then ok "sem TRUCO_HOST_REDIRECIONAR: dois roteadores habilitados, sem erro"; else falha "roteadores sem TRUCO_HOST_REDIRECIONAR: $r"; fi
r="$(pedir outro.exemplo.test /)"
if [ "${r%%|*}" = "404" ]; then ok "sem TRUCO_HOST_REDIRECIONAR: outro endereço dá 404"; else falha "outro endereço: $r"; fi

# 2. Produção: www como principal e o domínio sem www redirecionando.
if subir_jogo TRUCO_HOST=www.exemplo.test TRUCO_HOST_REDIRECIONAR=exemplo.test; then ok "jogo falso com os rótulos do compose (com TRUCO_HOST_REDIRECIONAR)"; else falha "subir o jogo falso com TRUCO_HOST_REDIRECIONAR"; fi
r="$(pedir exemplo.test '/jogo/sala?c=AB12&d=2')"
if [ "${r%|*}" = "301|https://www.exemplo.test/jogo/sala?c=AB12&d=2" ]; then ok "TRUCO_HOST_REDIRECIONAR dá 301 para https://TRUCO_HOST com o mesmo caminho e consulta"; else falha "redirecionar: $r"; fi
r="$(pedir exemplo.test /)"
if [ "${r%|*}" = "301|https://www.exemplo.test/" ]; then ok "TRUCO_HOST_REDIRECIONAR na raiz dá 301 para https://TRUCO_HOST/"; else falha "redirecionar a raiz: $r"; fi
r="$(pedir www.exemplo.test '/api/health/ready')"
if [ "$r" = "200||jogo www.exemplo.test:48443 /api/health/ready" ]; then ok "com TRUCO_HOST_REDIRECIONAR: TRUCO_HOST responde o jogo (200)"; else falha "TRUCO_HOST com TRUCO_HOST_REDIRECIONAR: $r"; fi
r="$(pedir outro.exemplo.test /)"
if [ "${r%%|*}" = "404" ]; then ok "com TRUCO_HOST_REDIRECIONAR: outro endereço dá 404"; else falha "outro endereço com TRUCO_HOST_REDIRECIONAR: $r"; fi
r="$(roteadores)"
if [ "$r" = "truco-meu-galo-redirecionar@docker enabled 0;truco-meu-galo@docker enabled 0" ]; then ok "com TRUCO_HOST_REDIRECIONAR: dois roteadores habilitados, sem erro"; else falha "roteadores com TRUCO_HOST_REDIRECIONAR: $r"; fi
# Controle: o 301 vem do Traefik (middleware do compose), não do jogo: nenhum pedido para exemplo.test chegou ao jogo,
# e os pedidos para www.exemplo.test chegaram (a contagem enxerga pedidos de verdade).
c1="$(pedidos_no_jogo exemplo.test:48443)"; c2="$(pedidos_no_jogo www.exemplo.test:48443)"
if [ "$c1" = "0" ] && [ "$c2" -ge 1 ]; then ok "controle: os pedidos redirecionados não chegaram ao jogo (0) e os do TRUCO_HOST chegaram ($c2)"; else falha "controle dos pedidos no jogo: exemplo.test=$c1 www.exemplo.test=$c2"; fi
r="$(curl -sk --noproxy "*" --max-time 5 -o /dev/null -w '%{http_code} %{url_effective}' -L --resolve exemplo.test:48443:127.0.0.1 --resolve www.exemplo.test:443:127.0.0.1 --connect-to www.exemplo.test:443:127.0.0.1:48443 https://exemplo.test:48443/jogo)"
if [ "$r" = "200 https://www.exemplo.test/jogo" ]; then ok "seguindo o 301, chega ao jogo no TRUCO_HOST (sem laço)"; else falha "seguir o 301: $r"; fi


# 3. Produção como a Manus hoje: o domínio sem www é o principal e o www redireciona (mesma origem do aparelho e do
# aplicativo instalado). Métodos: o redirectregex permanente do Traefik v3 dá 301 para GET e 308 para os outros
# (HEAD, POST, PUT), sempre com o mesmo Location; o 308 manda o navegador repetir o mesmo método com o mesmo corpo.
pedir_metodo() {  # $1 = GET, HEAD, POST ou PUT; $2 = host; $3 = caminho; imprime "código|Location"
  local extra=()
  case "$1" in HEAD) extra=(-I) ;; POST) extra=(-d 'a=1&b=2') ;; PUT) extra=(-X PUT -d 'a=1&b=2') ;; esac
  curl -sk --noproxy "*" --max-time 5 -o /dev/null -D "$SAIDA_CAB" "${extra[@]}" --resolve "$2:48443:127.0.0.1" "https://$2:48443$3" >/dev/null
  printf '%s|%s' "$(awk 'NR==1{print $2}' "$SAIDA_CAB")" "$(tr -d '\r' < "$SAIDA_CAB" | sed -n 's/^[Ll]ocation: //p')"
}
linhas_no_jogo() { docker logs "$(dct ps -q app)" 2>&1 | grep -cxF "$1" || true; }
if subir_jogo TRUCO_HOST=exemplo.test TRUCO_HOST_REDIRECIONAR=www.exemplo.test; then ok "jogo falso com TRUCO_HOST sem www e www redirecionando (produção)"; else falha "subir o jogo falso de produção"; fi
r="$(pedir exemplo.test '/api/health/ready')"
if [ "$r" = "200||jogo exemplo.test:48443 /api/health/ready" ]; then ok "produção: o domínio sem www responde o jogo (200)"; else falha "produção, domínio sem www: $r"; fi
for m in GET HEAD POST PUT; do
  case "$m" in GET) esperado=301 ;; *) esperado=308 ;; esac
  r="$(pedir_metodo "$m" www.exemplo.test '/api/trpc/auth.login?batch=1')"
  if [ "$r" = "$esperado|https://exemplo.test/api/trpc/auth.login?batch=1" ]; then ok "produção, $m no www: $esperado para https://exemplo.test com o mesmo caminho e consulta"; else falha "produção, $m no www: $r (esperado $esperado)"; fi
done
c1="$(pedidos_no_jogo www.exemplo.test:48443)"; c2="$(pedidos_no_jogo exemplo.test:48443)"
if [ "$c1" = "0" ] && [ "$c2" -ge 1 ]; then ok "produção, controle: nenhum dos 4 pedidos ao www chegou ao jogo (0) e os do domínio sem www chegaram ($c2)"; else falha "produção, controle: www=$c1 sem www=$c2"; fi
r="$(curl -sk --noproxy "*" --max-time 5 -o "$SAIDA_CORPO" -D "$SAIDA_CAB" -w '%{http_code} %{num_redirects} %{url_effective}' -L -d 'a=1&b=2' --resolve www.exemplo.test:48443:127.0.0.1 --resolve exemplo.test:443:127.0.0.1 --connect-to exemplo.test:443:127.0.0.1:48443 'https://www.exemplo.test:48443/api/trpc/auth.login?batch=1')"
metodo="$(tr -d '\r' < "$SAIDA_CAB" | sed -n 's/^x-metodo: //p')"; corpo="$(tr -d '\r' < "$SAIDA_CAB" | sed -n 's/^x-corpo: //p')"
if [ "$r" = "200 1 https://exemplo.test/api/trpc/auth.login?batch=1" ] && [ "$metodo" = "POST" ] && [ "$corpo" = "a=1&b=2" ] && [ "$(cat "$SAIDA_CORPO")" = "jogo exemplo.test /api/trpc/auth.login?batch=1" ]; then ok "produção: seguindo o 308, o POST chega ao jogo como POST, com o mesmo corpo"; else falha "produção, seguir o 308: $r método=$metodo corpo=$corpo"; fi
c1="$(pedidos_no_jogo www.exemplo.test:48443)"; c3="$(linhas_no_jogo 'metodo POST exemplo.test /api/trpc/auth.login?batch=1 a=1&b=2')"
if [ "$c1" = "0" ] && [ "$c3" = "1" ]; then ok "produção, controle: o jogo viu um POST só, no domínio sem www, e nenhum pedido ao www"; else falha "produção, controle depois de seguir: www=$c1 POST no sem www=$c3"; fi
r="$(roteadores)"
if [ "$r" = "truco-meu-galo-redirecionar@docker enabled 0;truco-meu-galo@docker enabled 0" ]; then ok "produção: dois roteadores habilitados, sem erro"; else falha "roteadores de produção: $r"; fi

echo "$pontos ok, $falhas falha(s)"
[ "$falhas" -eq 0 ] || { docker logs --tail 40 "$TRAEFIK" 2>&1 | grep -v '"level":"debug"' | tail -20; exit 1; }
