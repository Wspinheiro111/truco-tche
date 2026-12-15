# Critério ÚNICO de "conjunto de backup válido" (P2-073-R4-01), usado pelo backup (antes de publicar e na retenção) e
# pela restauração. Este arquivo é carregado com "." por backup.sh e restaurar-teste.sh; não roda sozinho.
#
# Um conjunto é válido só se:
#   - a pasta é uma pasta de verdade (não link simbólico) e tem EXATAMENTE três arquivos comuns (não links):
#     truco.sql.gz, arquivos.tar.gz e COMPLETO; nada a mais, nada a menos;
#   - COMPLETO é, byte a byte, o que "sha256sum truco.sql.gz arquivos.tar.gz" produz agora: as duas entradas, nessa
#     ordem, uma vez cada, sem entrada faltando, duplicada, com outro nome, linha em branco ou texto sobrando. Assim um
#     manifesto truncado (só o dump) ou um TAR trocado/corrompido nunca passa.
# conjunto_publicado_valido também exige o nome conjunto-* (montagem .parcial-* e quarentena incompleto-* nunca contam,
# mesmo com o conteúdo certo).
#
# Em caso de recusa, a função devolve 1 e deixa o motivo em CONJUNTO_MOTIVO.

CONJUNTO_ARQUIVOS_ESPERADOS="COMPLETO
arquivos.tar.gz
truco.sql.gz"

manifesto_valido() {
  local dir="$1" f atual esperado tam_atual tam_esperado hex_atual hex_esperado
  CONJUNTO_MOTIVO=""
  if [ -L "$dir" ] || [ ! -d "$dir" ]; then CONJUNTO_MOTIVO="não é uma pasta (ou é link simbólico)"; return 1; fi
  for f in truco.sql.gz arquivos.tar.gz COMPLETO; do
    if [ -L "$dir/$f" ] || [ ! -f "$dir/$f" ]; then CONJUNTO_MOTIVO="falta $f (ou não é arquivo comum)"; return 1; fi
  done
  atual="$(cd "$dir" && LC_ALL=C ls -A)" || { CONJUNTO_MOTIVO="não leu a pasta"; return 1; }
  if [ "$atual" != "$CONJUNTO_ARQUIVOS_ESPERADOS" ]; then CONJUNTO_MOTIVO="a pasta tem itens além de truco.sql.gz, arquivos.tar.gz e COMPLETO"; return 1; fi
  # O esperado vem do sha256sum (nomes fixos e hashes em hexadecimal: nunca tem byte NUL) e pode ficar numa variável; o
  # "x" no fim preserva as quebras de linha finais. O MANIFESTO nunca é lido para uma variável do bash, porque o $()
  # descarta bytes NUL (P3-073-R5-01): compara-se primeiro o tamanho em bytes e depois todos os bytes em hexadecimal (od).
  esperado="$(cd "$dir" && sha256sum truco.sql.gz arquivos.tar.gz && echo x)" || { CONJUNTO_MOTIVO="não calculou o SHA-256"; return 1; }
  esperado="${esperado%x}"
  tam_atual="$(wc -c < "$dir/COMPLETO")" || { CONJUNTO_MOTIVO="não leu o manifesto"; return 1; }
  tam_esperado="$(printf '%s' "$esperado" | wc -c)" || { CONJUNTO_MOTIVO="não mediu o manifesto esperado"; return 1; }
  hex_atual=""; hex_esperado=""
  if [ "$tam_atual" -eq "$tam_esperado" ]; then
    hex_atual="$(od -An -v -tx1 < "$dir/COMPLETO")" || { CONJUNTO_MOTIVO="não leu o manifesto"; return 1; }
    hex_esperado="$(printf '%s' "$esperado" | od -An -v -tx1)" || { CONJUNTO_MOTIVO="não converteu o manifesto esperado"; return 1; }
  fi
  if [ "$tam_atual" -ne "$tam_esperado" ] || [ "$hex_atual" != "$hex_esperado" ]; then
    CONJUNTO_MOTIVO="manifesto COMPLETO não é exatamente o SHA-256 de truco.sql.gz e arquivos.tar.gz (entrada faltando, duplicada, inesperada ou SHA diferente)"
    return 1
  fi
}

conjunto_publicado_valido() {
  local dir="$1" nome
  nome="$(basename -- "$dir")"
  case "$nome" in
    conjunto-*) ;;
    *) CONJUNTO_MOTIVO="$nome não é um conjunto publicado (só pastas conjunto-*; montagem .parcial-* e quarentena incompleto-* nunca)"; return 1;;
  esac
  manifesto_valido "$dir"
}
