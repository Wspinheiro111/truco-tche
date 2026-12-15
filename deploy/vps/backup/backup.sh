#!/bin/bash
# Backup do Truco Meu Galo (P2-073-03): um dump do banco e uma cópia dos arquivos por dia, cada um VALIDADO antes de
# ser publicado. Falha em qualquer passo = nada é publicado e nenhum backup antigo é apagado.
#   BACKUP_DIR (/backups)  MYSQL_HOST (127.0.0.1)  MYSQL_PORT (38502)  MYSQL_DATABASE (truco)  FILES_DIR (/dados/arquivos, só leitura)
#   MYSQL_PWD = senha do usuário root do MySQL (variável de ambiente, nunca em argumento)
#   BACKUP_ONCE=1 roda uma vez e sai (usado no teste); BACKUP_KEEP_MIN (3) = quantidade mínima de dumps que nunca se apaga.
set -u -o pipefail

BACKUP_DIR="${BACKUP_DIR:-/backups}"
MYSQL_HOST="${MYSQL_HOST:-127.0.0.1}"
MYSQL_PORT="${MYSQL_PORT:-38502}"
MYSQL_DATABASE="${MYSQL_DATABASE:-truco}"
FILES_DIR="${FILES_DIR:-/dados/arquivos}"
KEEP_MIN="${BACKUP_KEEP_MIN:-3}"
RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-14}"

log() { echo "[backup $(date -u +%FT%TZ)] $*"; }

backup_once() {
  local ts dump tmp files files_tmp
  ts="$(date -u +%Y%m%d-%H%M%S)"
  dump="$BACKUP_DIR/truco-$ts.sql.gz"
  tmp="$dump.tmp"
  files="$BACKUP_DIR/arquivos-$ts.tar.gz"
  files_tmp="$files.tmp"
  mkdir -p "$BACKUP_DIR" || { log "ERRO: não criou $BACKUP_DIR"; return 1; }
  rm -f "$BACKUP_DIR"/*.tmp

  # 1) banco: o pipefail faz o status refletir o mysqldump, não só o gzip
  if ! mysqldump -h "$MYSQL_HOST" -P "$MYSQL_PORT" -uroot --single-transaction --routines --triggers \
        --databases "$MYSQL_DATABASE" | gzip -c > "$tmp"; then
    log "ERRO: mysqldump falhou; nada publicado, backups antigos mantidos"
    rm -f "$tmp"; return 1
  fi
  if ! gzip -t "$tmp"; then log "ERRO: dump corrompido (gzip -t)"; rm -f "$tmp"; return 1; fi
  if ! zcat "$tmp" | tail -n 1 | grep -q '^-- Dump completed'; then
    log "ERRO: dump sem a linha final 'Dump completed' (incompleto)"; rm -f "$tmp"; return 1
  fi
  if ! zcat "$tmp" | grep -q '^CREATE TABLE'; then log "ERRO: dump sem tabelas"; rm -f "$tmp"; return 1; fi
  mv "$tmp" "$dump" || { log "ERRO: não publicou o dump"; rm -f "$tmp"; return 1; }

  # 2) arquivos (certificados e mídias): tar validado
  if [ -d "$FILES_DIR" ]; then
    if ! tar -C "$(dirname "$FILES_DIR")" -czf "$files_tmp" "$(basename "$FILES_DIR")"; then
      log "ERRO: tar dos arquivos falhou (o dump do banco já foi publicado)"; rm -f "$files_tmp"; return 1
    fi
    if ! tar -tzf "$files_tmp" > /dev/null; then log "ERRO: tar dos arquivos corrompido"; rm -f "$files_tmp"; return 1; fi
    mv "$files_tmp" "$files" || { log "ERRO: não publicou o tar dos arquivos"; rm -f "$files_tmp"; return 1; }
  else
    log "AVISO: $FILES_DIR não existe; só o banco foi salvo"
  fi

  # 3) retenção: só depois de tudo certo, nunca abaixo de KEEP_MIN dumps
  local old
  for prefix in truco arquivos; do
    ls -1t "$BACKUP_DIR"/"$prefix"-*.gz 2>/dev/null | tail -n +"$((KEEP_MIN + 1))" | while read -r old; do
      if [ -n "$(find "$old" -mtime +"$RETENTION_DAYS" -print 2>/dev/null)" ]; then rm -f -- "$old" && log "removido (antigo): $old"; fi
    done
  done
  log "OK: $dump ($(stat -c%s "$dump") bytes)"
  return 0
}

if [ "${BACKUP_ONCE:-0}" = "1" ]; then backup_once; exit $?; fi
while true; do
  if backup_once; then sleep 86400; else log "FALHOU; nova tentativa em 1 hora"; sleep 3600; fi
done
