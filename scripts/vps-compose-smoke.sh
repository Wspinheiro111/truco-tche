#!/usr/bin/env bash
# Teste do deploy/vps PELOS ARQUIVOS COMPOSE (os mesmos que a VPS usa), com as imagens construídas no CI.
# Uso: scripts/vps-compose-smoke.sh <imagem-jogo> <imagem-backup>
#
# Usa os nomes reais (projeto truco-meu-galo, portas 38501/38502). Só roda em máquina descartável: recusa (código 2)
# se já existir qualquer volume truco-meu-galo_* nesta máquina, e só apaga o que ele mesmo criou.
# Confere: arquivos válidos; passos manuais recusados antes dos segredos existirem; senhas geradas no servidor (0400,
# dono 1000, 64 hex, diferentes entre si) e nunca trocadas numa nova rodada; db saudável só entrando com a senha do
# arquivo; esquema recusado sem a variável, criado com ela e recusado de novo com tabelas; jogo pronto
# (/api/health/ready 200) sem senha nenhuma nas variáveis do container e sem o volume da senha do root; db e backup sem
# senha nas variáveis; backup publicado com a senha lida do volume; recriar tudo mantém senhas e banco.
# Se o projeto não sobe, para ali (os passos seguintes não teriam o que conferir).
set -uo pipefail

if [ $# -ne 2 ]; then echo "uso: $0 <imagem-jogo> <imagem-backup>" >&2; exit 2; fi
JOGO="$1"; BKP="$2"; TAG="ci-compose"
cd "$(dirname "$0")/../deploy/vps" || exit 2

if [ -n "$(docker volume ls -q --filter name=truco-meu-galo_)" ]; then
  echo "já existe volume truco-meu-galo_* nesta máquina; este teste só roda em máquina descartável" >&2
  exit 2
fi

docker tag "$JOGO" "ghcr.io/wspinheiro111/truco-tche:$TAG" || exit 2
docker tag "$BKP" "ghcr.io/wspinheiro111/truco-tche-backup:$TAG" || exit 2
export IMAGEM_TAG="$TAG" TRUCO_HOST="teste.exemplo"
unset INICIALIZAR_BANCO_VAZIO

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

limpar() {
  docker compose -f criar-esquema.compose.yml down --remove-orphans >/dev/null 2>&1
  docker compose -f compose.yml down -v --remove-orphans >/dev/null 2>&1
  # Sobra só se o compose falhou: nenhum volume truco-meu-galo_* existia antes deste teste (conferido acima).
  local v
  for v in $(docker volume ls -q --filter name=truco-meu-galo_); do docker volume rm "$v" >/dev/null 2>&1; done
}
trap limpar EXIT

dc() { docker compose -f compose.yml "$@"; }
de() { docker compose -f criar-esquema.compose.yml "$@"; }
# Lê um volume num container descartável (só leitura); nada do conteúdo vai para o log.
ler_volumes() {
  docker run --rm -v truco-meu-galo_segredos-root:/r:ro -v truco-meu-galo_segredos-app:/a:ro --entrypoint sh mysql:8.4 -c "$1"
}
esperar_db() {
  local id; id="$(dc ps -q db)"
  for _ in $(seq 1 90); do
    [ "$(docker inspect -f '{{.State.Health.Status}}' "$id" 2>/dev/null)" = "healthy" ] && return 0
    sleep 2
  done
  return 1
}
esperar_pronto() {
  for _ in $(seq 1 60); do
    [ "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:38501/api/health/ready)" = "200" ] && return 0
    sleep 2
  done
  return 1
}
codigo() { "$@" >/tmp/vps-compose-saida.txt 2>&1; echo $?; }

# 1. Arquivos válidos.
essencial "compose.yml válido" dc config -q
essencial "criar-esquema.compose.yml válido" de config -q

# 2. Passo manual antes de existir segredo: recusado pelo compose (volume externo inexistente), nada criado.
c="$(codigo de run --rm usuario)"
if [ "$c" != "0" ] && grep -q "external volume" /tmp/vps-compose-saida.txt; then ok "usuario recusado sem os volumes de segredos (código $c)"; else falha "usuario sem volumes de segredos (código $c)"; cat /tmp/vps-compose-saida.txt; fi

# 3. Segredos e MySQL.
essencial "sobe segredos e db" dc up -d segredos db
essencial "db saudável (o healthcheck entra com a senha do arquivo)" esperar_db
c="$(docker inspect -f '{{.State.ExitCode}}' "$(dc ps -a -q segredos)")"
essencial "segredos saiu com código 0" test "$c" = "0"
env_db="$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$(dc ps -q db)")"
confere "variáveis do db sem a senha (só o caminho do arquivo)" bash -c '! grep -Eq "^MYSQL_ROOT_PASSWORD=" <<<"$1" && grep -qx "MYSQL_ROOT_PASSWORD_FILE=/segredos-root/mysql_root" <<<"$1"' _ "$env_db"
formato="$(ler_volumes 'for f in /r/mysql_root /a/mysql_app /a/jwt; do printf "%s %s " "$(stat -c "%a %u" "$f")" "$(wc -c < "$f")"; done')"
confere "3 segredos com modo 0400, dono 1000 e 64 bytes" test "$formato" = "400 1000 64 400 1000 64 400 1000 64 "
hex="$(ler_volumes 'for f in /r/mysql_root /a/mysql_app /a/jwt; do tr -d "0-9a-f" < "$f" | wc -c; done' | tr -d ' \n')"
confere "segredos só com 0-9a-f" test "$hex" = "000"
hashes1="$(ler_volumes 'sha256sum /r/mysql_root /a/mysql_app /a/jwt' | awk '{print $1}')"
confere "3 segredos diferentes entre si" test "$(sort -u <<<"$hashes1" | wc -l)" = "3"

# 4. Nova rodada do gerador não troca nada.
confere "segredos roda de novo" dc run --rm segredos
hashes2="$(ler_volumes 'sha256sum /r/mysql_root /a/mysql_app /a/jwt' | awk '{print $1}')"
confere "segredos mantidos na nova rodada" test "$hashes1" = "$hashes2"

# 5. Esquema pelo compose: recusado sem a variável (2), criado com ela (0), recusado com tabelas (1).
c="$(codigo de run --rm esquema)"
if [ "$c" = "2" ] && grep -q "INICIALIZAR_BANCO_VAZIO=sim" /tmp/vps-compose-saida.txt; then ok "esquema sem INICIALIZAR_BANCO_VAZIO recusado (2)"; else falha "esquema sem a variável (código $c)"; cat /tmp/vps-compose-saida.txt; fi
c="$(INICIALIZAR_BANCO_VAZIO=sim codigo de run --rm esquema)"
if [ "$c" = "0" ]; then ok "esquema criado em banco vazio (0)"; else falha "esquema em banco vazio (código $c)"; cat /tmp/vps-compose-saida.txt; fi
c="$(INICIALIZAR_BANCO_VAZIO=sim codigo de run --rm esquema)"
if [ "$c" = "1" ] && grep -q "já tem .* tabela(s). Recusado" /tmp/vps-compose-saida.txt; then ok "esquema recusado com tabelas (1)"; else falha "esquema de novo (código $c)"; cat /tmp/vps-compose-saida.txt; fi
c="$(codigo de run --rm usuario)"
confere "usuario com os segredos (0)" test "$c" = "0"

# 6. Jogo e backup.
essencial "sobe o projeto inteiro" dc up -d
essencial "jogo pronto (/api/health/ready 200)" esperar_pronto
app="$(dc ps -q app)"
env_app="$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$app")"
confere "variáveis do jogo sem senha nem segredo" bash -c '! grep -Eq "^(JWT_SECRET|DATABASE_URL|MYSQL_[A-Z_]*PASSWORD|MYSQL_PWD)=" <<<"$1"' _ "$env_app"
montagens_app="$(docker inspect -f '{{range .Mounts}}{{println .Name}}{{end}}' "$app")"
confere "jogo não monta o volume da senha do root" bash -c 'grep -qx truco-meu-galo_segredos-app <<<"$1" && ! grep -q segredos-root <<<"$1"' _ "$montagens_app"
confere "jogo não enxerga a senha do root" dc exec -T app sh -c 'test ! -e /segredos-root && test ! -e /segredos/mysql_root'
confere "jogo roda como usuário 1000" test "$(dc exec -T app id -u | tr -d '\r')" = "1000"
bkp="$(dc ps -q backup)"
env_bkp="$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$bkp")"
confere "variáveis do backup sem senha" bash -c '! grep -Eq "^(MYSQL_PWD|MYSQL_ROOT_PASSWORD)=" <<<"$1"' _ "$env_bkp"
publicado=""
for _ in $(seq 1 60); do
  publicado="$(docker run --rm -v truco-meu-galo_backups:/b:ro --entrypoint sh mysql:8.4 -c 'ls -d /b/conjunto-* 2>/dev/null | head -1')"
  [ -n "$publicado" ] && break
  sleep 2
done
confere "backup publicou um conjunto com a senha lida do volume" test -n "$publicado"

# 7. Recriar tudo (como uma atualização de imagem): senhas e banco mantidos, jogo pronto de novo.
confere "recria o projeto" dc up -d --force-recreate
confere "jogo pronto depois de recriar" esperar_pronto
hashes3="$(ler_volumes 'sha256sum /r/mysql_root /a/mysql_app /a/jwt' | awk '{print $1}')"
confere "segredos mantidos depois de recriar" test "$hashes1" = "$hashes3"
c="$(INICIALIZAR_BANCO_VAZIO=sim codigo de run --rm esquema)"
if [ "$c" = "1" ] && grep -q "já tem .* tabela(s). Recusado" /tmp/vps-compose-saida.txt; then ok "banco mantido depois de recriar (esquema recusado com tabelas)"; else falha "banco depois de recriar (código $c)"; cat /tmp/vps-compose-saida.txt; fi

echo "$pontos ok, $falhas falha(s)"
if [ "$falhas" -ne 0 ]; then
  dc logs --no-color --tail 80 || true
  exit 1
fi
