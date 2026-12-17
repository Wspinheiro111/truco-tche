#!/bin/sh
# Grava, troca e volta a chave do Resend no volume truco-meu-galo_chaves-externas, sem mostrar o valor.
# Vai na imagem do backup (/usr/local/bin/chave-resend.sh). Roda como root num container descartável, com o volume em /c
# (ver deploy/vps/README.md, "Chave do Resend"):
#   docker run --rm -i -v truco-meu-galo_chaves-externas:/c --entrypoint chave-resend.sh \
#     ghcr.io/wspinheiro111/truco-tche-backup:sha-<SHA> <comando>
# Comandos:
#   gravar           lê a chave da entrada padrão (até 202 bytes), confere o formato (as MESMAS regras do jogo) e a
#                    publica como resend_api_key; a chave que estava em uso fica guardada em resend_api_key.anterior.
#   voltar           põe resend_api_key.anterior de volta como resend_api_key (a chave em uso é descartada).
#   desligar         tira o e-mail do ar: resend_api_key passa a ser resend_api_key.anterior (volta com: voltar).
#   apagar-anterior  apaga resend_api_key.anterior (só depois do envio real conferido com a chave nova).
#   estado           diz o que há no volume (presença, formato, dono, modo e os 16 primeiros caracteres do sha256;
#                    nunca o valor).
# Regras: resend_api_key.anterior NUNCA é sobrescrita (só voltar a usa e só apagar-anterior a apaga), então gravar e
# desligar recusam enquanto ela existe. Destino que existe e não é arquivo comum (pasta, link, outro tipo) é RECUSADO
# sem mudar nada: nada é apagado sozinho. Arquivos publicados: dono 1000 (usuário node do jogo), modo 0400, trocados por
# mv -T dentro do mesmo volume (rename atômico). O jogo só lê a chave ao iniciar: reinicie o app depois de gravar,
# voltar ou desligar.
# Códigos: 0 feito; 1 recusado (nada mudou); 2 uso inválido.
set -eu
umask 077
export LC_ALL=C
D=/c
F="$D/resend_api_key"
A="$D/resend_api_key.anterior"

recusa() { echo "chave-resend: RECUSADO: $*" >&2; exit 1; }
uso() { echo "uso: chave-resend.sh gravar|voltar|desligar|apagar-anterior|estado (gravar lê a chave da entrada padrão)" >&2; exit 2; }
[ $# -eq 1 ] || uso
case "$1" in gravar|voltar|desligar|apagar-anterior|estado) ;; *) uso ;; esac
[ -d "$D" ] && [ ! -L "$D" ] || recusa "o volume não está montado em $D. Nada foi alterado."

# Ausente ou arquivo comum; qualquer outra coisa (pasta, link, fifo...) recusa sem mexer.
comum_ou_ausente() {
  if [ -L "$1" ] || { [ -e "$1" ] && [ ! -f "$1" ]; }; then
    recusa "${1##*/} existe e não é arquivo comum (pasta, link ou outro tipo). Nada foi alterado; confira e remova à mão."
  fi
}
# As mesmas regras do entrypoint do app (compose.yml): até 201 bytes, só A-Za-z0-9_ e quebra de linha, no máximo uma
# quebra (no fim), re_ no começo, 10 a 200 caracteres.
valida() {
  [ ! -L "$1" ] && [ -f "$1" ] || return 1
  [ "$(wc -c < "$1")" -le 201 ] || return 1
  [ "$(tr -d 'A-Za-z0-9_\n' < "$1" | wc -c)" -eq 0 ] || return 1
  [ "$(tr -cd '\n' < "$1" | wc -c)" -le 1 ] || return 1
  v="$(cat "$1")"
  case "$v" in re_*) ;; *) v=""; return 1 ;; esac
  [ "$(printf '%s' "$v" | tr -d 'A-Za-z0-9_' | wc -c)" -eq 0 ] || { v=""; return 1; }
  if [ "${#v}" -ge 10 ] && [ "${#v}" -le 200 ]; then v=""; return 0; fi
  v=""; return 1
}
resumo() { if valida "$1"; then echo "válida, sha256 $(tr -d '\n' < "$1" | sha256sum | cut -c1-16)"; else echo "INVÁLIDA"; fi; }
publica() { chown 1000:1000 "$1" && chmod 0400 "$1"; }
anterior_livre() {
  [ ! -e "$A" ] && [ ! -L "$A" ] || recusa "já existe resend_api_key.anterior (uma troca não terminou). Termine com 'apagar-anterior' (envio real conferido) ou 'voltar' (chave nova falhou). Nada foi alterado."
}

T=""
limpa() { if [ -n "$T" ]; then rm -f "$T" "$T.ant"; fi; }
trap limpa EXIT
trap 'exit 1' INT TERM HUP

case "$1" in
  gravar)
    comum_ou_ausente "$F"
    comum_ou_ausente "$A"
    anterior_livre
    T="$(mktemp "$D/.novo.XXXXXX")"
    head -c 202 > "$T"
    valida "$T" || recusa "a chave recebida não tem o formato (re_ seguido de letras, números e _, de 10 a 200 caracteres, no máximo uma quebra de linha, no fim). Nada foi alterado."
    publica "$T"
    if [ -e "$F" ]; then
      # Cópia, não mv: resend_api_key continua existindo (e válida) até o rename final.
      cp -p "$F" "$T.ant"
      mv -T "$T.ant" "$A"
      echo "chave-resend: a chave que estava em uso ficou em resend_api_key.anterior ($(resumo "$A"))"
    fi
    mv -Tf "$T" "$F"
    T=""
    echo "chave-resend: chave gravada ($(resumo "$F")). Reinicie o app e faça o envio real antes de 'apagar-anterior'."
    ;;
  voltar)
    comum_ou_ausente "$F"
    comum_ou_ausente "$A"
    [ -e "$A" ] || recusa "não há resend_api_key.anterior para voltar. Nada foi alterado."
    valida "$A" || recusa "resend_api_key.anterior não tem o formato. Nada foi alterado."
    publica "$A"
    mv -Tf "$A" "$F"
    echo "chave-resend: a chave anterior voltou a ser a resend_api_key ($(resumo "$F")). Reinicie o app."
    ;;
  desligar)
    comum_ou_ausente "$F"
    comum_ou_ausente "$A"
    anterior_livre
    [ -e "$F" ] || recusa "não há resend_api_key; o e-mail já está desligado. Nada foi alterado."
    mv -T "$F" "$A"
    echo "chave-resend: e-mail desligado; a chave ficou em resend_api_key.anterior (volta com: voltar). Reinicie o app."
    ;;
  apagar-anterior)
    comum_ou_ausente "$A"
    [ -e "$A" ] || recusa "não há resend_api_key.anterior. Nada foi alterado."
    rm -f "$A"
    echo "chave-resend: resend_api_key.anterior apagada."
    ;;
  estado)
    for x in "$F" "$A"; do
      if [ -L "$x" ] || { [ -e "$x" ] && [ ! -f "$x" ]; }; then echo "${x##*/}: NÃO é arquivo comum"
      elif [ -e "$x" ]; then echo "${x##*/}: $(resumo "$x"), dono $(stat -c '%u' "$x"), modo $(stat -c '%a' "$x")"
      else echo "${x##*/}: ausente"; fi
    done
    ;;
esac
