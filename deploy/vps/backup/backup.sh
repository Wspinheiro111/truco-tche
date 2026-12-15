#!/bin/bash
# Backup do Truco Meu Galo (P2-073-03, R2-03, R3-01): um CONJUNTO por dia = dump do banco + tar dos arquivos +
# manifesto com SHA-256 dos dois. O conjunto é montado numa pasta temporária, validado e publicado com UMA renomeação
# (rename de pasta no mesmo sistema de arquivos é atômico): ou o conjunto inteiro aparece, ou nada aparece.
#
#   BACKUP_DIR/conjunto-<AAAAMMDD-HHMMSS>-<aleatório>/truco.sql.gz      dump validado (gzip -t, "Dump completed", CREATE TABLE)
#                                        /arquivos.tar.gz   tar validado (tar -tzf)
#                                        /COMPLETO          manifesto: sha256 dos dois arquivos (escrito por último)
#   BACKUP_DIR/.parcial-<data>-<aleatório>/ conjunto em montagem. Nunca conta como backup. Se sobrar de uma rodada interrompida, é
#                                apagado por uma rodada seguinte quando tem mais de BACKUP_PARCIAL_HORAS (6) horas; um mais
#                                novo pode ser de outro backup rodando agora e fica (só aviso)
#   BACKUP_DIR/incompleto-<...>/ quarentena: conjunto publicado que deixou de ser válido (critério de conjunto.sh)
#                                e arquivos ÓRFÃOS soltos na pasta (ex.: um .tar.gz ou .sql.gz fora de conjunto). Não
#                                conta para a retenção, fica para análise e sai BACKUP_RETENTION_DAYS dias depois de entrar
#   A pasta de backup é exclusiva do backup: qualquer outro item nela é tratado como órfão e vai para a quarentena.
#
# Falha em qualquer passo = nada é publicado e nenhum conjunto antigo é apagado.
# Retenção por CONJUNTO: os BACKUP_KEEP_MIN (3) conjuntos VÁLIDOS mais novos nunca são apagados; os demais válidos
# saem quando passam de BACKUP_RETENTION_DAYS (14) dias. Válido = critério único de conjunto.sh (o mesmo da restauração).
#
#   BACKUP_DIR (/backups)  MYSQL_HOST (127.0.0.1)  MYSQL_PORT (38502)  MYSQL_DATABASE (truco)  FILES_DIR (/dados/arquivos, só leitura)
#   MYSQL_PWD = senha do usuário root do MySQL (variável de ambiente, nunca em argumento)
#   BACKUP_ONCE=1 roda uma vez e sai (usado no teste).
set -u -o pipefail

BACKUP_DIR="${BACKUP_DIR:-/backups}"
MYSQL_HOST="${MYSQL_HOST:-127.0.0.1}"
MYSQL_PORT="${MYSQL_PORT:-38502}"
MYSQL_DATABASE="${MYSQL_DATABASE:-truco}"
FILES_DIR="${FILES_DIR:-/dados/arquivos}"
KEEP_MIN="${BACKUP_KEEP_MIN:-3}"
RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-14}"
PARCIAL_HORAS="${BACKUP_PARCIAL_HORAS:-6}"

log() { echo "[backup $(date -u +%FT%TZ)] $*"; }

# P2-073-R4-01: o critério de conjunto válido é UM só, em conjunto.sh, o mesmo da restauração (restaurar-teste.sh):
# exatamente os três arquivos e o manifesto igual, byte a byte, ao SHA-256 atual do dump e do tar.
. "$(dirname "$(readlink -f "$0")")/conjunto.sh" || { echo "[backup] ERRO: não carregou conjunto.sh"; exit 1; }

# Põe na quarentena com mv -T (nunca aninha) e marca a hora de entrada (a quarentena dura RETENTION_DAYS a partir daqui).
quarentena() {
  local origem="$1" destino="$2" motivo="$3"
  # touch -h: um link simbólico em quarentena marca a hora no próprio link, nunca no alvo
  mv -T -- "$origem" "$destino" && touch -h -- "$destino" && log "AVISO: $motivo; movido para $(basename "$destino")"
}

retencao() {
  local dir nome item validos=() ordenados=() mantidos=0 i avulsos=""
  # Só conjunto VALIDADO (conjunto_publicado_valido) entra na conta. O inválido vai para a quarentena; se a quarentena
  # falhar, ele fica onde está, NÃO conta para o mínimo e não é apagado aqui (fica para análise, com ERRO no log).
  for dir in "$BACKUP_DIR"/conjunto-*; do
    [ -e "$dir" ] || [ -L "$dir" ] || continue
    if conjunto_publicado_valido "$dir"; then validos+=("$dir"); continue; fi
    nome="$(basename "$dir")"
    quarentena "$dir" "$BACKUP_DIR/incompleto-${nome#conjunto-}" "$nome não confere ($CONJUNTO_MOTIVO)" \
      || log "ERRO: $nome não confere ($CONJUNTO_MOTIVO) e não foi para a quarentena; NÃO conta como backup"
  done
  # órfãos: tudo que não é conjunto, quarentena ou montagem (ex.: um tar.gz ou sql.gz solto, sem o par e sem manifesto)
  for item in "$BACKUP_DIR"/* "$BACKUP_DIR"/.[!.]*; do
    [ -e "$item" ] || [ -L "$item" ] || continue
    nome="$(basename "$item")"
    case "$nome" in conjunto-*|incompleto-*|.parcial-*|lost+found) continue;; esac
    if [ -z "$avulsos" ]; then
      avulsos="$BACKUP_DIR/incompleto-avulsos-$(date -u +%Y%m%d-%H%M%S)"
      mkdir -- "$avulsos" || { log "ERRO: não criou $avulsos; órfãos mantidos onde estão"; break; }
    fi
    mv -- "$item" "$avulsos/" && log "AVISO: órfão fora de conjunto: $nome; movido para $(basename "$avulsos")"
  done
  # válidos, do mais novo para o mais antigo (o nome carrega a data UTC); só eles são contados e só eles podem sair
  if [ "${#validos[@]}" -gt 0 ]; then
    while IFS= read -r dir; do ordenados+=("$dir"); done < <(printf '%s\n' "${validos[@]}" | LC_ALL=C sort -r)
  fi
  for i in "${!ordenados[@]}"; do
    dir="${ordenados[$i]}"
    if [ "$i" -lt "$KEEP_MIN" ]; then mantidos=$((mantidos + 1)); continue; fi
    if [ -n "$(find "$dir/COMPLETO" -mtime +"$RETENTION_DAYS" -print 2>/dev/null)" ]; then
      rm -rf -- "$dir" && log "removido (antigo): $(basename "$dir")"
    fi
  done
  for dir in "$BACKUP_DIR"/incompleto-*; do
    [ -d "$dir" ] || continue
    if [ -n "$(find "$dir" -maxdepth 0 -mtime +"$RETENTION_DAYS" -print 2>/dev/null)" ]; then rm -rf -- "$dir" && log "removido (quarentena vencida): $(basename "$dir")"; fi
  done
  log "retenção: ${#ordenados[@]} conjunto(s) válido(s) antes da limpeza; $mantidos protegido(s) pelo mínimo de $KEEP_MIN"
}

backup_once() {
  local ts parcial final n
  ts="$(date -u +%Y%m%d-%H%M%S)"
  mkdir -p "$BACKUP_DIR" || { log "ERRO: não criou $BACKUP_DIR"; return 1; }

  # restos de rodadas interrompidas nunca foram publicados: apaga os antigos; um recente pode ser de outro backup em curso
  local resto
  for resto in "$BACKUP_DIR"/.parcial-*; do
    [ -e "$resto" ] || continue
    if [ -n "$(find "$resto" -maxdepth 0 -mmin +$((PARCIAL_HORAS * 60)) -print 2>/dev/null)" ]; then
      rm -rf -- "$resto" && log "AVISO: removido conjunto em montagem de rodada interrompida: $(basename "$resto")"
    else
      log "AVISO: $(basename "$resto") tem menos de $PARCIAL_HORAS h (outro backup em curso?); mantido, não conta como backup"
    fi
  done

  # os arquivos (certificados e mídias) fazem parte do backup. Pasta ausente = FALHA, não aviso.
  if [ ! -d "$FILES_DIR" ]; then
    log "ERRO: FILES_DIR ($FILES_DIR) não existe; um backup sem certificados e mídias não é válido. Nada publicado"
    return 1
  fi
  # nome único (data + sufixo aleatório): rodadas no mesmo segundo, ou depois de uma interrompida, não colidem.
  # O conjunto publicado herda o mesmo nome; se mesmo assim já existir, o mv -T falha e nada é publicado.
  parcial="$(mktemp -d "$BACKUP_DIR/.parcial-$ts-XXXXXX")" || { log "ERRO: não criou a pasta de montagem em $BACKUP_DIR"; return 1; }
  final="$BACKUP_DIR/conjunto-${parcial##*/.parcial-}"
  falha() { log "ERRO: $*; nada publicado, conjuntos antigos mantidos"; rm -rf -- "$parcial"; return 1; }

  # 1) banco; o pipefail faz o status refletir o mysqldump, não só o gzip
  mysqldump -h "$MYSQL_HOST" -P "$MYSQL_PORT" -uroot --single-transaction --routines --triggers \
    --databases "$MYSQL_DATABASE" | gzip -c > "$parcial/truco.sql.gz" || { falha "mysqldump falhou"; return 1; }
  gzip -t "$parcial/truco.sql.gz" || { falha "dump corrompido (gzip -t)"; return 1; }
  zcat "$parcial/truco.sql.gz" | tail -n 1 | grep -q '^-- Dump completed' || { falha "dump sem a linha final 'Dump completed' (incompleto)"; return 1; }
  # grep -c lê o dump INTEIRO (grep -q fecharia o pipe cedo e o pipefail daria 141 em dump grande e válido)
  n="$(zcat "$parcial/truco.sql.gz" | grep -c '^CREATE TABLE' || true)"
  [ "${n:-0}" -ge 1 ] || { falha "dump sem tabelas"; return 1; }

  # 2) arquivos
  tar -C "$(dirname "$FILES_DIR")" -czf "$parcial/arquivos.tar.gz" "$(basename "$FILES_DIR")" || { falha "tar dos arquivos falhou"; return 1; }
  tar -tzf "$parcial/arquivos.tar.gz" > /dev/null || { falha "tar dos arquivos corrompido"; return 1; }

  # 3) manifesto por último, conferido, e publicação do conjunto com UMA renomeação
  (cd "$parcial" && sha256sum truco.sql.gz arquivos.tar.gz > COMPLETO.tmp && mv COMPLETO.tmp COMPLETO) || { falha "não gravou o manifesto"; return 1; }
  manifesto_valido "$parcial" || { falha "manifesto não confere: $CONJUNTO_MOTIVO"; return 1; }
  mv -T -- "$parcial" "$final" || { falha "não publicou o conjunto"; return 1; }
  sync -f "$final" 2>/dev/null || true

  # 4) retenção por conjunto, só depois de publicar
  retencao
  log "OK: $(basename "$final") (banco $(stat -c%s "$final/truco.sql.gz") bytes, arquivos $(stat -c%s "$final/arquivos.tar.gz") bytes)"
  return 0
}

if [ "${BACKUP_ONCE:-0}" = "1" ]; then backup_once; exit $?; fi
while true; do
  if backup_once; then sleep 86400; else log "FALHOU; nova tentativa em 1 hora"; sleep 3600; fi
done
