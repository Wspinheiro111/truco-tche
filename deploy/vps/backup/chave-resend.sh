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
# sem mudar nada: pasta e link nunca são apagados sozinhos. Arquivos publicados: dono 1000 (usuário node do jogo), modo
# 0400, trocados por mv -T dentro do mesmo volume (rename atômico). O jogo só lê a chave ao iniciar: reinicie o app
# depois de gravar, voltar ou desligar.
# Uma execução por vez (P2-079-R2-02): todo comando pega uma trava exclusiva (flock) no próprio diretório do volume
# antes de olhar qualquer arquivo; outra execução em andamento no mesmo volume = recusa. A trava é da execução inteira:
# os comandos que ela chama (head, cp, mv) herdam o descritor, então ela só sai quando o último deles termina (um
# comando órfão nunca corre junto com a próxima execução); matar o container (docker kill) solta tudo de uma vez.
# Execução interrompida: sobram só temporários .novo.* (arquivos comuns, apagados pela próxima operação que altera o
# volume) e a chave em uso não muda. Da guarda da anterior até a publicação da nova (dois mv), INT, TERM e HUP são
# ignorados; só kill -9 ou falha do mv param ali, e então a anterior é cópia exata da chave em uso ('estado' avisa;
# termine com apagar-anterior ou voltar).
# Códigos: 0 feito; 1 recusado (nada mudou); 2 uso inválido; 3 gravar parou depois de guardar a anterior (a chave em
#          uso continua a de antes; a anterior é cópia dela).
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
# Trava: o diretório do volume aberto só para leitura no descritor 9 (nada é criado no volume) e flock exclusivo, sem
# esperar. Vale entre containers, porque todos montam o mesmo diretório do host.
command -v flock >/dev/null 2>&1 || recusa "flock não está na imagem. Nada foi alterado."
exec 9<"$D" || recusa "não abriu $D para a trava. Nada foi alterado."
flock -n 9 || recusa "outra execução da chave-resend está usando este volume agora. Nada foi alterado; rode de novo quando ela terminar."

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
# Com a trava na mão, nenhum temporário é de outra execução: o que sobrou é de uma interrompida. Só arquivo comum sai
# (nunca o temporário desta execução). Roda só depois de todas as recusas, antes da primeira mudança no volume.
limpa_sobras() {
  for s in "$D"/.novo.*; do
    if [ "$s" != "$T" ] && [ -f "$s" ] && [ ! -L "$s" ]; then
      rm -f "$s"
      echo "chave-resend: apagado o temporário de uma execução interrompida (${s##*/})"
    fi
  done
}

T=""
fase=""
limpa() {
  c=$?
  # Código 3 só no estado que ele descreve: a anterior guardada e a nova ainda no temporário (não publicada).
  pendente=""
  if [ "$c" -ne 0 ] && [ "$fase" = "anterior-guardada" ] && [ -e "$A" ] && [ -n "$T" ] && [ -e "$T" ]; then pendente=sim; fi
  if [ -n "$T" ]; then rm -f "$T" "$T.ant"; fi
  if [ -n "$pendente" ]; then
    echo "chave-resend: ERRO: parou depois de guardar a anterior e antes de publicar a nova. A chave em uso continua a de antes e resend_api_key.anterior é cópia dela. Confira com 'estado' e termine com 'apagar-anterior' ou 'voltar'." >&2
    exit 3
  fi
}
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
    # A mesma chave de novo deixaria a anterior igual à em uso, que é o sinal de um 'gravar' interrompido.
    if [ -e "$F" ] && [ "$(tr -d '\n' < "$T" | sha256sum)" = "$(tr -d '\n' < "$F" | sha256sum)" ]; then
      recusa "a chave recebida é a mesma que já está em uso. Nada foi alterado."
    fi
    limpa_sobras
    publica "$T"
    if [ -e "$F" ]; then
      # Cópia, não mv: resend_api_key continua existindo (e válida) até o rename final.
      cp -p "$F" "$T.ant"
      # Daqui até publicar a nova, sinal que se pode pegar é ignorado (os comandos herdam): os dois mv vão até o fim.
      trap '' INT TERM HUP
      fase="anterior-guardada"
      mv -T "$T.ant" "$A"
      echo "chave-resend: a chave que estava em uso ficou em resend_api_key.anterior ($(resumo "$A"))"
    fi
    trap '' INT TERM HUP
    mv -Tf "$T" "$F"
    T=""
    fase=""
    trap 'exit 1' INT TERM HUP
    echo "chave-resend: chave gravada ($(resumo "$F")). Reinicie o app e faça o envio real antes de 'apagar-anterior'."
    ;;
  voltar)
    comum_ou_ausente "$F"
    comum_ou_ausente "$A"
    [ -e "$A" ] || recusa "não há resend_api_key.anterior para voltar. Nada foi alterado."
    valida "$A" || recusa "resend_api_key.anterior não tem o formato. Nada foi alterado."
    limpa_sobras
    publica "$A"
    mv -Tf "$A" "$F"
    echo "chave-resend: a chave anterior voltou a ser a resend_api_key ($(resumo "$F")). Reinicie o app."
    ;;
  desligar)
    comum_ou_ausente "$F"
    comum_ou_ausente "$A"
    anterior_livre
    [ -e "$F" ] || recusa "não há resend_api_key; o e-mail já está desligado. Nada foi alterado."
    limpa_sobras
    mv -T "$F" "$A"
    echo "chave-resend: e-mail desligado; a chave ficou em resend_api_key.anterior (volta com: voltar). Reinicie o app."
    ;;
  apagar-anterior)
    comum_ou_ausente "$A"
    [ -e "$A" ] || recusa "não há resend_api_key.anterior. Nada foi alterado."
    limpa_sobras
    rm -f "$A"
    echo "chave-resend: resend_api_key.anterior apagada."
    ;;
  estado)
    for x in "$F" "$A"; do
      if [ -L "$x" ] || { [ -e "$x" ] && [ ! -f "$x" ]; }; then echo "${x##*/}: NÃO é arquivo comum"
      elif [ -e "$x" ]; then echo "${x##*/}: $(resumo "$x"), dono $(stat -c '%u' "$x"), modo $(stat -c '%a' "$x")"
      else echo "${x##*/}: ausente"; fi
    done
    if [ -f "$F" ] && [ ! -L "$F" ] && [ -f "$A" ] && [ ! -L "$A" ] && [ "$(sha256sum < "$F")" = "$(sha256sum < "$A")" ]; then
      echo "aviso: resend_api_key.anterior é cópia exata da resend_api_key (um 'gravar' parou no meio; a chave em uso é a de antes). Termine com 'apagar-anterior' ou 'voltar'."
    fi
    n=0
    for s in "$D"/.novo.*; do
      if [ -f "$s" ] && [ ! -L "$s" ]; then n=$((n + 1)); fi
    done
    if [ "$n" -gt 0 ]; then echo "aviso: $n temporário(s) de execução interrompida (.novo.*); a próxima operação que altera o volume apaga."; fi
    ;;
esac
