# Truco Meu Galo na VPS Hostinger

Nada daqui roda sozinho nem mexe na produção da Manus. Tudo o que é novo só liga com variável de ambiente; sem elas o jogo se comporta como na Manus.

Arquivos: `compose.yml` (jogo + MySQL + backup), `criar-esquema.compose.yml` (passos manuais do banco e a migração de arquivos), `backup/` (imagem do backup e teste de restauração).
As imagens vêm de `.github/workflows/imagem-vps.yml` (GitHub Container Registry, tag `sha-<commit>`; só a main publica). Os dois pacotes (`truco-tche` e `truco-tche-backup`) precisam estar públicos para a Hostinger puxar.

## Senhas do MySQL e segredo do login (geradas na própria VPS)
Não são variáveis. O serviço `segredos` do `compose.yml` roda na subida e sai; o que já existe **nunca** é trocado (nova subida, atualização de imagem ou `--force-recreate` mantêm as mesmas). Cada valor: 32 bytes de `/dev/urandom` em 64 caracteres hexadecimais, arquivo modo 0400, dono 1000 (usuário `node` da imagem do jogo).
- Volume `truco-meu-galo_segredos-root`: `mysql_root` (administrador do MySQL). Além do `segredos`, que grava, só o `db` (`MYSQL_ROOT_PASSWORD_FILE`; o healthcheck entra com ela, então senha errada deixa o `db` não saudável), o `backup` e os passos manuais o montam, só para leitura. O jogo **não** monta este volume.
- Volume `truco-meu-galo_segredos-app`: `mysql_app` (usuário `truco_app`, só SELECT/INSERT/UPDATE/DELETE) e `jwt` (login). O jogo e a migração de arquivos leem `mysql_app` ao iniciar e montam `DATABASE_URL` (e o jogo, `JWT_SECRET`) só no ambiente do próprio processo; nada disso aparece nas variáveis do container.
- Essas três nunca passam por variável do projeto na Hostinger, chat ou repositório. A chave do Resend também não: fica num arquivo do volume `chaves-externas` (ver "Chave do Resend", abaixo). As chaves de VAPID e Mercado Pago da tabela abaixo continuam como variáveis do projeto e aparecem nas variáveis do container do jogo.
- **Como o `segredos` decide** (P2-075-01 e P2-075-03): primeiro pega uma trava (pasta `.trava-segredos` no volume `segredos-root`; um segundo gerador espera até 60 s e, se a trava não sair, recusa sem mexer em nada). Com a trava, avalia os três arquivos **antes** de mudar qualquer coisa.
  - Sem conseguir ler o volume `dadosdb` (montagem ausente, permissão, erro de leitura): **recusa** (código 1) e nada é gerado. A falha nunca conta como "banco vazio".
  - Banco já criado (volume `dadosdb` não vazio, montado só para leitura) e algum segredo ausente ou inválido (válido = arquivo comum, não link, com exatamente 64 caracteres `0-9a-f`; inválido = vazio, curto, fora de `0-9a-f`, com byte NUL, link): **recusa** (código 1), nada é gerado nem alterado. Uma senha nova não abriria o MySQL existente; ver "Recuperar segredos".
  - Sem banco: gera só o que está ausente ou é arquivo comum vazio (como antes), num arquivo temporário exclusivo (`mktemp`) na mesma pasta, e publica com `ln`, que nunca sobrescreve. Se um arquivo aparecer nesse meio tempo, fica o que apareceu ("apareceu durante a geração, mantido"). O que existe e é inválido (link, curto, fora de `0-9a-f`, com byte NUL) é **recusado** (código 1) sem mudar nada: sem banco nada depende dele, então apague-o e suba de novo (por exemplo `docker run --rm -v truco-meu-galo_segredos-app:/s mysql:8.4 rm /s/jwt`). Segredo válido nunca é trocado.
  - Com recusa, `db`, jogo e backup não sobem (dependem do `segredos` terminar com 0): o projeto fica parado, sem senha nova, até a recuperação.

## Chave do Resend (volume `chaves-externas`)
O e-mail (confirmação, boas-vindas, recuperação de senha e "primeira senha" de quem só entrava pelo Google) sai pelo Resend. A chave **não** é variável do projeto: o `compose.yml` não repassa mais `RESEND_API_KEY` ao jogo (uma variável com esse nome no projeto é ignorada). O jogo lê a chave só do arquivo `resend_api_key` do volume `truco-meu-galo_chaves-externas`, montado só para leitura em `/chaves` e só no serviço `app` (segredos, db, backup e os passos manuais do `criar-esquema.compose.yml` não montam). O remetente (`EMAIL_FROM`) não é segredo e segue como variável.
- Formato: arquivo comum (não link), legível pelo usuário 1000, com `re_` seguido só de letras, números e `_`, de 10 a 200 caracteres, e **no máximo uma** quebra de linha, no fim. O entrypoint conta as quebras de linha do arquivo antes de ler o valor, porque o `$(cat ...)` do shell tiraria todas as do fim e esconderia um arquivo com duas ou mais (P3-079-01). Recomendado: dono 1000, modo 0400 (a ferramenta abaixo grava assim).
- Sem o arquivo: o jogo sobe sem e-mail (como antes) e o log mostra `[Email] AVISO: RESEND_API_KEY ausente`.
- Arquivo recusado (link, pasta, não legível, sem `re_`, outro caractere, byte NUL, quebra de linha no meio, duas ou mais no fim, curto ou longo): o jogo **sobe assim mesmo, sem e-mail**, e o log mostra `chaves: AVISO: /chaves/resend_api_key RECUSADO`. Uma chave errada nunca derruba o jogo.
- Aceito: o log mostra `chaves: chave do Resend lida de /chaves/resend_api_key` e `[Email] Resend configurado` (este só com `EMAIL_FROM` também preenchido). A chave vai só para o ambiente do processo do jogo; nunca para o log, as variáveis do container ou os argumentos (conferido pelo teste do compose).
- O volume é criado pelo `docker compose up` do projeto. Não entra no backup diário: se a chave se perder, crie outra no Resend e grave de novo.
- O jogo só lê o arquivo ao iniciar: depois de gravar, voltar ou desligar, reinicie o `app`.

### Ferramenta `chave-resend.sh` (na imagem do backup)
Gravar, trocar, voltar e desligar a chave é sempre pela ferramenta `chave-resend.sh` (código em `backup/chave-resend.sh`, instalada em `/usr/local/bin/` da imagem do backup, a mesma imagem testada pelo `scripts/vps-compose-smoke.sh` e publicada pelo CI). Ela roda como root num container descartável com o volume em `/c`, aplica **as mesmas regras do jogo** antes de publicar e nunca mostra a chave: só "válida" ou "INVÁLIDA" e os 16 primeiros caracteres do SHA-256.
- `gravar` (a chave vem pela entrada padrão): grava num temporário exclusivo do próprio volume (`mktemp`), confere, põe dono 1000 e modo 0400 e publica com `mv -Tf` (renomeação atômica no mesmo volume; o `-T` nunca move "para dentro" de uma pasta). Se já havia chave, ela é **copiada** antes para `resend_api_key.anterior`: a `resend_api_key` nunca fica ausente no meio da troca.
- `voltar`: a anterior volta a ser `resend_api_key` (a chave em uso é descartada).
- `desligar`: `resend_api_key` vira `resend_api_key.anterior` (o jogo sobe sem e-mail; `voltar` religa).
- `apagar-anterior`: apaga a anterior. Só depois do envio real conferido com a chave nova.
- `estado`: o que há no volume (presença, válida ou não, SHA-256 abreviado, dono e modo).
- **Nunca sobrescreve a anterior:** `gravar` e `desligar` recusam enquanto `resend_api_key.anterior` existir. Uma troca precisa terminar (`apagar-anterior` se a nova funcionou, `voltar` se falhou) antes da próxima; assim a chave que funcionava não se perde num segundo `gravar`.
- **Destino que não é arquivo comum** (pasta, link ou outro tipo, na chave ou na anterior): **recusa sem mudar nada**. A ferramenta nunca apaga sozinha uma pasta ou um link: confira e remova à mão.
- Entrada fora do formato (inclusive duas quebras de linha no fim, vazia ou com mais de 201 bytes): recusa, nada muda, o temporário é apagado.
- **Uma execução por vez (P2-079-R2-02):** todo comando, até o `estado`, pega uma trava exclusiva (`flock`, do pacote `util-linux-core` que a imagem instala) no próprio diretório do volume antes de olhar qualquer arquivo; nada é criado no volume para isso. Com outra execução em andamento no mesmo volume (outro terminal, outro projeto auxiliar), recusa na hora, sem mudar nada: duas trocas ao mesmo tempo nunca sobrescrevem a anterior. A trava é da execução inteira: os comandos que ela chama herdam o descritor, então a trava só sai quando o último deles termina (nenhum comando órfão corre junto com a próxima execução). Como a ferramenta roda num container descartável, matar o container (`docker kill`) solta tudo, mesmo com `kill -9`.
- **Execução interrompida:** a chave em uso **não muda** e sobram só temporários `.novo.*`, que o `estado` mostra e a próxima operação que altera o volume apaga (só arquivos comuns). Da guarda da anterior até a publicação da nova (dois `mv` no mesmo volume), `INT`, `TERM` e `HUP` são ignorados: um Ctrl-C ou `docker stop` ali não divide a troca. Só um `kill -9` ou uma falha do `mv` param entre as duas; então `resend_api_key.anterior` fica cópia exata da chave em uso: o `estado` avisa, e a troca termina com `apagar-anterior` ou `voltar` (as duas deixam em uso a chave de antes). Na falha do `mv`, o `gravar` sai com código 3 e diz isso.
- A chave que já está em uso é recusada pelo `gravar` (deixaria a anterior igual à em uso, que é o sinal de troca parada no meio).
- Códigos: 0 feito; 1 recusado (nada mudou); 2 uso inválido; 3 o `gravar` parou depois de guardar a anterior (a chave em uso não mudou).

No terminal da VPS (a chave é digitada sem aparecer na tela; `printf` é interno do bash, então ela não aparece na lista de processos). `<tag>` é a `IMAGEM_TAG` do projeto; a função confere que o volume do projeto existe, para o `docker run` nunca criar um volume novo e vazio com esse nome:
```
chave_resend() { docker volume inspect truco-meu-galo_chaves-externas >/dev/null && docker run --rm -i -v truco-meu-galo_chaves-externas:/c --entrypoint /usr/local/bin/chave-resend.sh ghcr.io/wspinheiro111/truco-tche-backup:<tag> "$@"; }
chave_resend estado </dev/null
read -rs CHAVE && printf '%s\n' "$CHAVE" | chave_resend gravar; unset CHAVE
docker restart truco-meu-galo-app-1
docker logs --since 2m truco-meu-galo-app-1 2>&1 | grep -E '^chaves:|\[Email\]'
```
Pelo conector da Hostinger (sem terminal), o mesmo comando roda num projeto auxiliar com essa imagem e o volume `truco-meu-galo_chaves-externas` como externo; a chave chega cifrada, como o arquivo de dados.

### Troca de chave sem ficar sem e-mail (P2-079-02)
1. No painel do Resend, criar a chave nova (só envio, restrita ao domínio do `EMAIL_FROM`). A chave antiga **continua válida**: não revogar agora. Ela é o caminho de volta e é a que a Manus usa enquanto estiver no ar.
2. `chave_resend gravar` (a que estava em uso fica em `resend_api_key.anterior`), reiniciar o `app` e conferir no log `chaves: chave do Resend lida` e `[Email] Resend configurado`.
3. **Envio real**: no jogo, "Esqueci minha senha" para uma conta cujo e-mail o operador lê. O e-mail precisa **chegar** à caixa de entrada, e o painel do Resend precisa mostrar esse envio como entregue (`delivered`) e a chave nova com uso recente. Log sem erro não basta. O CI nunca faz envio real: lá só há chave fictícia.
4. Chegou: `chave_resend apagar-anterior`. Revogar a chave antiga no painel do Resend só quando nada mais a usa; a da Manus, só depois que a Manus estiver fora do ar (ver "Virada para a produção").
5. Não chegou: `chave_resend voltar` e reiniciar o `app`. O jogo volta para a chave anterior, que segue válida no Resend (passo 1). Revogar a nova no painel e investigar.
- Na **primeira** instalação não há chave anterior no volume. Se a nova falhar no envio real, `chave_resend desligar` e reiniciar o `app`: o jogo segue sem e-mail, como hoje. A chave da Manus não é tocada, então a Manus continua mandando e-mail enquanto estiver no ar. Depois, `chave_resend apagar-anterior` e uma chave nova.
- Desligar de vez (ex.: chave vazada): com uma troca pendente, primeiro `voltar` ou `apagar-anterior`; depois `chave_resend desligar`, reiniciar o `app` e revogar a chave no painel.

## Recuperar segredos
Os segredos **não** entram no backup diário (o dump é só do banco `truco`, sem as senhas do MySQL, e o volume de backups nunca recebe os arquivos de segredo). Os comandos abaixo rodam no terminal da VPS (Hostinger, VPS, terminal do navegador), nunca pelo chat; nenhum deles mostra um segredo na tela. Nomes dos containers e volumes como na VPS (`truco-meu-galo-<serviço>-1`, `truco-meu-galo_<volume>`).

**Cópia cifrada (recomendada, logo depois da primeira subida).** Tudo acontece numa pasta temporária em memória do próprio container (`--tmpfs`, some com ele); nada em claro vai para o disco. Cada passo é conferido (`set -e`, sem pipes): confere os três segredos, monta o `tar` com um manifesto SHA-256 dos três, pede a frase duas vezes (sem mostrar; ela fica só na pasta em memória e nunca aparece nos argumentos de um processo), cifra (AES-256-CBC, PBKDF2 com 600 mil iterações) e **sela o arquivo inteiro** com HMAC-SHA256 (P3-075-R3-01). A chave do selo é derivada da mesma frase por PBKDF2 (600 mil iterações) com um sal próprio, e o selo cobre cada byte da cópia, do cabeçalho ao último bloco cifrado. Formato: `TMG-SEGREDOS-v2` e uma quebra de linha (16 bytes), o sal do selo (8 bytes), a saída do `openssl enc` (`Salted__`...) e o selo (32 bytes). O HMAC é montado como na RFC 2104 com `openssl dgst -sha256` e o `printf` do próprio shell, para que a chave não passe pelos argumentos de nenhum processo. Depois **confere a cópia do mesmo jeito que a restauração** (selo, decifragem e o mesmo `tar`) e só então grava o arquivo em `/root/segredos-truco`, com nome novo e `ln` (nunca sobrescreve outra cópia). Se qualquer passo falhar, nenhuma cópia é gravada. Guarde a frase fora da VPS (gerenciador de senhas) e copie o `.tar.enc` para fora da VPS; sem a frase ele não serve para nada. Um `.parcial.*` na pasta é só de uma cópia que caiu no meio (por exemplo, queda da VPS): apague.
```
mkdir -p -m 700 /root/segredos-truco
docker run --rm -it --network none --tmpfs /trabalho:rw,nosuid,nodev,noexec,size=1m,mode=0700 \
  -v truco-meu-galo_segredos-root:/r:ro -v truco-meu-galo_segredos-app:/a:ro -v /root/segredos-truco:/saida mysql:8.4 sh -c 'set -eu; umask 077; export LC_ALL=C; W=/trabalho; t=""
  trap "[ ! -t 0 ] || stty echo; rm -f -- \"\$t\"" EXIT; trap "exit 1" INT TERM HUP; cd /
  erro() { echo "ERRO: $*. Nenhuma cópia gravada." >&2; exit 1; }
  chave() { od -An -v -tx1 "$1" > "$W/sx"; openssl enc -aes-256-cbc -pbkdf2 -iter 600000 -md sha256 -S "$(tr -d " \n" < "$W/sx")" -pass "file:$W/frase" -P > "$W/kdf"
    sed -n "s/^key=//p" "$W/kdf" > "$W/chave"; [ "$(wc -c < "$W/chave")" -eq 65 ] || erro "não derivou a chave do selo"; }
  hmac() { k="$(cat "$W/chave")"; : > "$W/ip"; : > "$W/op"; i=0
    while [ "$i" -lt 64 ]; do b=0; if [ -n "$k" ]; then b=$((0x${k%"${k#??}"})); k="${k#??}"; fi
      printf "\\$(printf %o $((b ^ 54)))" >> "$W/ip"; printf "\\$(printf %o $((b ^ 92)))" >> "$W/op"; i=$((i + 1)); done
    cat "$W/ip" "$1" > "$W/in"; openssl dgst -sha256 -binary -out "$W/h" "$W/in"; cat "$W/op" "$W/h" > "$W/ex"; openssl dgst -sha256 -binary -out "$2" "$W/ex"; }
  abrir() { n="$(wc -c < "$1")"; [ "$n" -ge 88 ] || erro "o arquivo é curto demais (cortado)"
    head -c 16 "$1" > "$W/m"; printf "TMG-SEGREDOS-v2\n" > "$W/mv2"; [ "$(sha256sum < "$W/m")" = "$(sha256sum < "$W/mv2")" ] || erro "não é uma cópia selada destes comandos"
    head -c $((n - 32)) "$1" > "$W/corpo"; tail -c 32 "$1" > "$W/selo-lido"; head -c 24 "$W/corpo" > "$W/h24"; tail -c 8 "$W/h24" > "$W/sal-lido"
    chave "$W/sal-lido"; hmac "$W/corpo" "$W/selo-calc"
    [ "$(sha256sum < "$W/selo-lido")" = "$(sha256sum < "$W/selo-calc")" ] || erro "o selo não confere (frase errada, ou arquivo cortado ou alterado)"
    tail -c +25 "$W/corpo" > "$W/cifra"; openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -pass "file:$W/frase" -in "$W/cifra" -out "$2" || erro "não decifrou"; }
  for f in r/mysql_root a/mysql_app a/jwt; do
    [ ! -L "$f" ] && [ -f "$f" ] && [ "$(wc -c < "$f")" -eq 64 ] && [ "$(tr -d 0-9a-f < "$f" | wc -c)" -eq 0 ] || erro "$f ausente ou inválido"
  done
  sha256sum r/mysql_root a/mysql_app a/jwt > "$W/SHA256SUMS"
  tar -cf "$W/s.tar" r/mysql_root a/mysql_app a/jwt -C "$W" SHA256SUMS
  [ ! -t 0 ] || stty -echo; printf "Frase: "; IFS= read -r f1; printf "\nDe novo: "; IFS= read -r f2; echo; [ ! -t 0 ] || stty echo
  [ -n "$f1" ] && [ "$f1" = "$f2" ] || erro "a frase está vazia ou as duas não batem"
  printf "%s" "$f1" > "$W/frase"; f1=""; f2=""
  openssl enc -aes-256-cbc -pbkdf2 -iter 600000 -salt -pass "file:$W/frase" -in "$W/s.tar" -out "$W/s.enc"
  printf "TMG-SEGREDOS-v2\n" > "$W/c"; head -c 8 /dev/urandom > "$W/sal"; cat "$W/sal" "$W/s.enc" >> "$W/c"
  chave "$W/sal"; hmac "$W/c" "$W/selo"; cat "$W/selo" >> "$W/c"
  abrir "$W/c" "$W/conferido.tar"
  [ "$(sha256sum < "$W/conferido.tar")" = "$(sha256sum < "$W/s.tar")" ] || erro "a conferência não bateu"
  d="/saida/segredos-$(date +%Y%m%d-%H%M%S).tar.enc"; t="$(mktemp /saida/.parcial.XXXXXX)"
  cat "$W/c" > "$t"; ln "$t" "$d"; echo "cópia gravada: ${d#/saida/}"'
```
**Restaurar**, com o projeto parado: ponha de lado o arquivo inválido (ver abaixo), troque `AAAAMMDD-HHMMSS` pelo nome da cópia, rode e suba de novo. A restauração copia o arquivo para a pasta temporária em memória, pede a frase uma vez e, **antes de decifrar**, confere o selo do arquivo inteiro: frase errada, arquivo cortado, com algo a mais ou alterado em qualquer byte (inclusive no enchimento do `tar`, que o manifesto não cobre) = recusa. Depois confere, **antes de publicar qualquer coisa**: decifragem sem erro, exatamente os três segredos e o manifesto, o manifesto SHA-256 batendo com os três, cada segredo válido, e que o que já existe nos volumes é igual à cópia (se for diferente, recusa: nunca sobrescreve). Só então pega a trava do `segredos`, **confere de novo, já com a trava, o que existe nos volumes** (se algo apareceu ou mudou nesse meio tempo, recusa e solta a trava) e publica o que falta como ele (temporário exclusivo + `ln`). Interrompida antes de publicar, nada muda; interrompida durante a publicação, rode de novo (o que já foi publicado é igual à cópia e fica; se a trava ficou, ver "Trava esquecida").
```
docker run --rm -it --network none --tmpfs /trabalho:rw,nosuid,nodev,noexec,size=1m,mode=0700 \
  -v truco-meu-galo_segredos-root:/r -v truco-meu-galo_segredos-app:/a -v /root/segredos-truco:/entrada:ro mysql:8.4 sh -c 'set -eu; umask 077; export LC_ALL=C; W=/trabalho
  E=/entrada/segredos-AAAAMMDD-HHMMSS.tar.enc
  erro() { echo "ERRO: $*. Nada foi publicado." >&2; exit 1; }
  trap "[ ! -t 0 ] || stty echo" EXIT; trap "exit 1" INT TERM HUP
  valido() { [ ! -L "$1" ] && [ -f "$1" ] && [ "$(wc -c < "$1")" -eq 64 ] && [ "$(tr -d 0-9a-f < "$1" | wc -c)" -eq 0 ]; }
  chave() { od -An -v -tx1 "$1" > "$W/sx"; openssl enc -aes-256-cbc -pbkdf2 -iter 600000 -md sha256 -S "$(tr -d " \n" < "$W/sx")" -pass "file:$W/frase" -P > "$W/kdf"
    sed -n "s/^key=//p" "$W/kdf" > "$W/chave"; [ "$(wc -c < "$W/chave")" -eq 65 ] || erro "não derivou a chave do selo"; }
  hmac() { k="$(cat "$W/chave")"; : > "$W/ip"; : > "$W/op"; i=0
    while [ "$i" -lt 64 ]; do b=0; if [ -n "$k" ]; then b=$((0x${k%"${k#??}"})); k="${k#??}"; fi
      printf "\\$(printf %o $((b ^ 54)))" >> "$W/ip"; printf "\\$(printf %o $((b ^ 92)))" >> "$W/op"; i=$((i + 1)); done
    cat "$W/ip" "$1" > "$W/in"; openssl dgst -sha256 -binary -out "$W/h" "$W/in"; cat "$W/op" "$W/h" > "$W/ex"; openssl dgst -sha256 -binary -out "$2" "$W/ex"; }
  abrir() { n="$(wc -c < "$1")"; [ "$n" -ge 88 ] || erro "o arquivo é curto demais (cortado)"
    head -c 16 "$1" > "$W/m"; printf "TMG-SEGREDOS-v2\n" > "$W/mv2"; [ "$(sha256sum < "$W/m")" = "$(sha256sum < "$W/mv2")" ] || erro "não é uma cópia selada destes comandos"
    head -c $((n - 32)) "$1" > "$W/corpo"; tail -c 32 "$1" > "$W/selo-lido"; head -c 24 "$W/corpo" > "$W/h24"; tail -c 8 "$W/h24" > "$W/sal-lido"
    chave "$W/sal-lido"; hmac "$W/corpo" "$W/selo-calc"
    [ "$(sha256sum < "$W/selo-lido")" = "$(sha256sum < "$W/selo-calc")" ] || erro "o selo não confere (frase errada, ou arquivo cortado ou alterado)"
    tail -c +25 "$W/corpo" > "$W/cifra"; openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -pass "file:$W/frase" -in "$W/cifra" -out "$2" || erro "não decifrou"; }
  cat "$E" > "$W/c" || erro "não leu a cópia"
  [ ! -t 0 ] || stty -echo; printf "Frase: "; IFS= read -r f1; echo; [ ! -t 0 ] || stty echo
  [ -n "$f1" ] || erro "a frase está vazia"; printf "%s" "$f1" > "$W/frase"; f1=""
  if [ "$(head -c 15 "$W/c")" = TMG-SEGREDOS-v2 ]; then abrir "$W/c" "$W/s.tar"
  elif [ "$(head -c 8 "$W/c")" != Salted__ ]; then erro "não é uma cópia feita por estes comandos"
  elif [ "${FORMATO_ANTIGO:-}" != sim ]; then erro "cópia no formato antigo, sem selo (ver Cópia no formato antigo)"
  else echo "AVISO: cópia no formato antigo, sem selo; só o manifesto e a validação a conferem." >&2
    openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -pass "file:$W/frase" -in "$W/c" -out "$W/s.tar" || erro "não decifrou (frase errada, ou arquivo cortado ou alterado)"; fi
  [ "$(tar -tf "$W/s.tar" | sort | tr "\n" " ")" = "SHA256SUMS a/jwt a/mysql_app r/mysql_root " ] || erro "a cópia não tem exatamente os três segredos e o manifesto"
  mkdir "$W/x"; tar -C "$W/x" -xf "$W/s.tar" || erro "não abriu a cópia"
  cd "$W/x"
  { [ "$(cut -c67- SHA256SUMS | sort | tr "\n" " ")" = "a/jwt a/mysql_app r/mysql_root " ] && sha256sum -c --quiet --strict SHA256SUMS; } || erro "o manifesto SHA-256 não confere"
  for f in r/mysql_root a/mysql_app a/jwt; do valido "$f" || erro "$f inválido na cópia"; done
  existentes() { for f in r/mysql_root a/mysql_app a/jwt; do
    if [ -e "/$f" ] || [ -L "/$f" ]; then
      { valido "/$f" && [ "$(sha256sum < "/$f")" = "$(sha256sum < "$f")" ]; } || erro "/$f existe e é diferente da cópia ($1)"
    fi
  done; }
  existentes "ponha de lado antes, se for ele o inválido"
  mkdir /r/.trava-segredos 2>/dev/null || erro "a trava /r/.trava-segredos existe (segredos rodando ou trava esquecida, ver abaixo)"
  trap "rmdir /r/.trava-segredos" EXIT; trap "exit 1" INT TERM HUP
  existentes "mudou depois da primeira conferência; conferido de novo com a trava"
  for f in r/mysql_root a/mysql_app a/jwt; do
    if [ -e "/$f" ]; then echo "$f: igual à cópia, mantido"; continue; fi
    t="$(mktemp "/${f%/*}/.novo.XXXXXX")"; cat "$f" > "$t"; chown 1000:1000 "$t"; chmod 0400 "$t"
    if ! ln "$t" "/$f"; then rm -f "$t"; echo "ERRO: /$f apareceu durante a restauração; nada sobrescrito" >&2; exit 1; fi
    rm -f "$t"; echo "$f: restaurado"
  done'
```
**Cópia no formato antigo** (feita com os comandos anteriores a 16/12/2026: o arquivo começa com `Salted__` e não tem selo). A restauração acima recusa esse formato ("cópia no formato antigo, sem selo"). Só se for a única cópia: rode a mesma restauração acrescentando `-e FORMATO_ANTIGO=sim` depois de `--rm -it`. Sem o selo, só o manifesto e a validação conferem a cópia (um byte alterado fora dos três segredos passaria), mas todas as outras conferências continuam, e nada existente é sobrescrito. Assim que o jogo voltar, faça uma cópia nova (bloco acima), confira que ela foi gravada e apague as antigas.

**Sem cópia: gerar de novo só o segredo perdido.** O comando abaixo põe de lado o arquivo atual (se houver) e publica um novo, do mesmo jeito que o `segredos` (temporário exclusivo + `ln`). Troque `ARQ` e o volume conforme o caso:
```
docker run --rm -e ARQ=/s/jwt -v truco-meu-galo_segredos-app:/s mysql:8.4 sh -c 'set -eu; umask 077
  if [ -e "$ARQ" ] || [ -L "$ARQ" ]; then mv "$ARQ" "$ARQ.antigo-$(date +%Y%m%d%H%M%S)"; fi
  t="$(mktemp "${ARQ%/*}/.novo.XXXXXX")"; head -c 32 /dev/urandom | od -An -v -tx1 | tr -d " \n" > "$t"
  chown 1000:1000 "$t"; chmod 0400 "$t"; ln "$t" "$ARQ"; rm -f "$t"; echo "$ARQ gerado"'
```
- `jwt` (volume `segredos-app`, `ARQ=/s/jwt`): pare o jogo (`docker stop truco-meu-galo-app-1`), gere e suba de novo. **Todas as sessões deixam de valer** (cada jogador entra de novo); nada no banco muda.
- `mysql_app` (volume `segredos-app`, `ARQ=/s/mysql_app`): pare o jogo, gere, rode `docker compose -p truco-meu-galo-banco -f criar-esquema.compose.yml run --rm usuario` (faz `ALTER USER 'truco_app'` com a senha nova) e suba de novo.
- `mysql_root` (volume `segredos-root`, `ARQ=/s/mysql_root`): de preferência restaure a cópia cifrada. Sem cópia, pare jogo, backup e `db`, gere o novo arquivo e aplique-o ao MySQL com o procedimento oficial de `--init-file` (o arquivo de comandos fica só dentro do container descartável):
```
docker stop truco-meu-galo-app-1 truco-meu-galo-backup-1 truco-meu-galo-db-1
docker run --rm --network none -v truco-meu-galo_dadosdb:/var/lib/mysql -v truco-meu-galo_segredos-root:/segredos-root:ro mysql:8.4 sh -c 'set -eu
  s="$(cat /segredos-root/mysql_root)"; f="$(mktemp)"; chown mysql "$f"; chmod 0600 "$f"
  printf "ALTER USER IF EXISTS %s IDENTIFIED BY '"'"'%s'"'"';\n" "root@localhost" "$s" "root@'"'"'%'"'"'" "$s" > "$f"
  mysqld --user=mysql --skip-networking --init-file="$f" & p=$!
  ok=nao; for i in $(seq 1 90); do if MYSQL_PWD="$s" mysql -uroot -N -e "SELECT 1" >/dev/null 2>&1; then ok=sim; break; fi; sleep 1; done
  kill "$p"; wait "$p" || true; rm -f "$f"
  if [ "$ok" = sim ]; then echo "senha do root aplicada"; else echo "a senha nova NÃO entrou" >&2; exit 1; fi'
```
  Depois suba o projeto de novo (o `db` volta saudável só se a senha nova entrou).
- Quando tudo voltar, apague os `*.antigo-*` do volume (`docker run --rm -v <volume>:/s mysql:8.4 sh -c 'rm -f /s/*.antigo-*'`).

**Trava esquecida** (só se o `segredos` foi morto no meio, por exemplo numa queda da VPS; a recusa diz "trava ... ocupada há mais de 60 s"): confira que nenhum `segredos` está rodando (`docker ps --filter label=com.docker.compose.service=segredos`, vazio) e apague a pasta: `docker run --rm -v truco-meu-galo_segredos-root:/r mysql:8.4 rmdir /r/.trava-segredos`.

## Variáveis (preencher no servidor; nunca no repositório nem no chat)
| Variável | Valor |
|---|---|
| `IMAGEM_TAG` | `sha-<commit completo>` da main publicada |
| `TRUCO_HOST` | domínio sem `https://`, ex.: `teste.trucomeugalo.com.br`; na produção, `trucomeugalo.com.br` (sem `www`, como a Manus hoje; ver "Endereço que redireciona") |
| `TRUCO_HOST_REDIRECIONAR` | opcional: endereço que só redireciona para `https://TRUCO_HOST`, com o mesmo caminho e consulta (301 para `GET`, 308 para os outros métodos); na produção, `www.trucomeugalo.com.br`. Vazio no teste. Ver "Endereço que redireciona" |
| `INICIALIZAR_BANCO_VAZIO` | só `sim` no passo de criar o esquema; senão `nao` |
| `EMAIL_FROM` | remetente do e-mail (domínio verificado no Resend). A chave do Resend **não** é variável: ver "Chave do Resend" |
| `LEGAL_CONTROLLER_NAME`, `LEGAL_CONTACT_EMAIL` | os mesmos da Manus |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` | os mesmos da Manus (senão as assinaturas de notificação já feitas deixam de valer) |
| `MERCADO_PAGO_ACCESS_TOKEN`, `MERCADO_PAGO_WEBHOOK_SECRET`, `MERCADO_PAGO_WEBHOOK_MAX_AGE_SECONDS` | os mesmos da Manus. **Se ficarem vazios, o Pix não funciona** (limitação registrada: o Pix real segue desativado até a homologação). Ao ligar, cadastrar no Mercado Pago a URL do webhook do novo domínio |

## Endereço que redireciona (`TRUCO_HOST_REDIRECIONAR`)
O jogo atende um endereço só (`TRUCO_HOST`): é dele o `PUBLIC_APP_URL` dos e-mails e as origens aceitas no login e no Socket.IO. O segundo endereço (na produção, o `www`) passa por um roteador próprio do Traefik que redireciona para `https://TRUCO_HOST`, com o mesmo caminho e a mesma consulta, sem chegar ao jogo.
- **Códigos (Traefik v3, `redirectregex` com `permanent=true`, P3-079-03):** **301** para `GET` e **308** para todos os outros métodos (`HEAD`, `POST`, `PUT`...), sempre com o mesmo `Location`. O 308 manda o cliente repetir o pedido com o mesmo método e o mesmo corpo (com 301 um navegador pode trocar `POST` por `GET`). É o que o código do Traefik faz (`pkg/middlewares/redirect/redirect.go`: permanente = 301 só para `GET`, 308 para o resto) e o que o teste mede num Traefik v3 de verdade.
- **Por que o principal é o domínio sem `www`:** é o endereço que a Manus usa hoje. Conferido pela VPS em 17/12: `https://www.trucomeugalo.com.br/...` dá 301 para `https://trucomeugalo.com.br/...` com o mesmo caminho, e o domínio sem `www` responde o jogo. O que o jogo guarda no aparelho (`localStorage`) e o aplicativo instalado (manifesto com `start_url` `/`) pertencem à origem `https://trucomeugalo.com.br`: mantendo a mesma origem, continuam valendo depois da virada. Links, cartões e QR com `www` seguem funcionando pelo redirecionamento. Quem instalou pelo endereço da própria Manus (`novotrucotche.manus.space`, outra origem) precisa abrir `trucomeugalo.com.br` e instalar de novo; nenhum DNS resolve isso.
- Certificado próprio: se o do segundo endereço falhar (por exemplo, DNS ainda não propagado), o do `TRUCO_HOST` não é afetado.
- Sem a variável (ambiente de teste), o roteador repete o `TRUCO_HOST` com prioridade 1 e nunca é escolhido: nada muda e nenhum certificado novo é pedido.
- Teste: `scripts/vps-traefik-redirecionar-smoke.sh` sobe o serviço `app` pelo próprio `compose.yml` (jogo falso) atrás de um Traefik v3 de verdade, sem a variável, com `www` principal e na forma da produção (domínio sem `www` principal, `www` redirecionando). Confere o 301 de `GET` e o 308 de `HEAD`, `POST` e `PUT` com o mesmo `Location`, o 404 de outro endereço, os roteadores sem erro, que nenhum pedido ao endereço que redireciona chega ao jogo, e que um `POST` que segue o 308 chega ao jogo como `POST`, com o mesmo corpo. O pedido ao Let's Encrypt não entra no teste: na virada, conferir o certificado dos dois endereços.

## O que muda só na VPS
- `BIND_HOST=127.0.0.1` e `STRICT_PORT=1` (já no compose): o jogo escuta só em 127.0.0.1 e, se a porta 38501 estiver ocupada, **sai com erro** em vez de pular para outra porta.
- `DATABASE_SSL=off`: só aceito quando o host do MySQL é loopback (127.0.0.1, localhost, ::1). Com outro host a conexão sem TLS **não é aberta**: o log mostra `[Database] Falha ao criar pool: ... só é permitido para MySQL em loopback`, o processo continua de pé **sem banco** (não sai), `/api/health` segue 200 e `/api/health/ready` responde **503**. Por isso o monitor e o teste da virada usam `/api/health/ready`. Sem a variável, o SSL de antes continua (Manus/TiDB).
- `STORAGE_DIR=/dados/arquivos`: certificado do campeão e mídia de patrocinador ficam no disco (volume `arquivos`) e continuam saindo por `/manus-storage/<chave>`, com a mesma conferência de sessão. Links simbólicos, `..` e caminhos fora da raiz são recusados (teste em `server/storageLocal.test.ts`).
- Login: e-mail e senha. O Google passa pelo OAuth da Manus e fica de fora por enquanto.

## Ordem (cada passo só com o OK do Will)
1. Subir só `segredos` e `db` do `compose.yml` (`docker compose -p truco-meu-galo up -d segredos db`). Os passos manuais abaixo usam os volumes de segredos como externos: antes deles existirem, o compose recusa. Nos passos manuais, sempre `-p truco-meu-galo-banco` e nunca `COMPOSE_PROJECT_NAME`.
2. Banco novo: `docker compose -p truco-meu-galo-banco -f criar-esquema.compose.yml run --rm esquema` com `INICIALIZAR_BANCO_VAZIO=sim`. O script pega um bloqueio do MySQL (`GET_LOCK('truco_esquema_<banco>')`) e o mantém até o fim; uma segunda execução ao mesmo tempo é recusada ("já está em andamento"). Com o bloqueio, confere de novo que o banco está vazio (**recusa**, código 1, se tiver tabela), cria as tabelas e o usuário `truco_app`.
   Banco com os dados da Manus: depois do `esquema`, o serviço `importar-dados` carrega o arquivo de dados que a Manus entregou (ver "Dados da Manus", abaixo). O `run --rm usuario` só cria/atualiza o `truco_app`; depois do `esquema` e do `importar-dados` ele não é necessário.
3. Subir o jogo e o backup (`compose.yml`).
4. Arquivos já guardados na Manus: ver abaixo.
5. Conferir `https://<domínio>/api/health` (200) e `/api/health/ready`; testar cadastro, login, partida 1x1 com dois aparelhos (WebSocket pelo Traefik; confirmar se `SOCKET_TRUST_FORWARDED_HEADERS=1` é mesmo necessário) e certificado.
6. DNS (HostGator) só depois de tudo isso, pela "Virada para a produção" (abaixo), com janela combinada.

## Dados da Manus (arquivo de dados)
A Manus não dá acesso direto ao banco dela. Ela entrega um **arquivo só de dados**, gerado com `mysqldump --no-create-info --skip-lock-tables --complete-insert --hex-blob`, e o serviço `importar-dados` (`scripts/importar-dados-manus.ts`, lógica em `server/importarDadosCli.ts`) leva esse arquivo para o MySQL da VPS. Não há conexão com a Manus.

O arquivo tem **dados pessoais de jogadores**. Ele nunca vai para o repositório, para o chat nem para variável de projeto: fica só na VPS, na pasta `/root/truco-importacao` (ou na de `IMPORTACAO_DIR`), e é apagado depois da importação conferida.

Passos, sempre com `docker compose -p truco-meu-galo-banco -f criar-esquema.compose.yml`:
1. Banco com as tabelas do jogo (`esquema`, acima) e o arquivo na pasta. O serviço roda como o usuário `node` (1000) e monta a pasta só para leitura: pasta `755`, arquivo `644`. Dentro de `/root` (que é `700`) só o root da VPS chega neles. Se a pasta não existir, o docker recusa em vez de criar uma vazia.
2. `run --rm importar-dados conferir --arquivo /importacao/<arquivo>.sql`. **Só lê.** Mostra o tamanho e o SHA-256 do arquivo, as linhas por tabela no arquivo e no banco, e o comando exato do passo seguinte. Confira o tamanho e o SHA-256 com o que a Manus informou.
3. Pare o jogo (`docker compose -p truco-meu-galo stop app`) e rode `run --rm importar-dados importar --arquivo /importacao/<arquivo>.sql --sha256 <o do passo 2>`. Se o banco já tem linhas (as do teste, ou as de um ensaio anterior), acrescente `--substituir --apagar-linhas <total que o conferir mostrou>`. Enquanto o importador roda, o `truco_app` não consegue conectar (barreira de manutenção, abaixo): parar o jogo antes continua obrigatório, porque um jogo ligado sem nenhuma conexão aberta naquele instante não aparece no banco.
4. Só com **código de saída 0** (`IMPORTADO E CONFERIDO`): inicie o jogo (`docker compose -p truco-meu-galo start app`), confira o login com uma conta que veio no arquivo e apague o arquivo da VPS. Com código 1, nada entrou: corrija o motivo e repita. Com código 3 (`RESULTADO INDETERMINADO`), **não ligue o jogo**: rode o `conferir` de novo e repita o `importar` com o comando que ele mostrar, até sair 0.

O que o importador garante (cada item tem teste):
- **Nada do arquivo é executado como SQL.** O arquivo é lido por uma gramática fechada: comentários, os `SET`/`LOCK TABLES`/`ALTER TABLE ... KEYS` que o mysqldump escreve (só conferidos, nunca executados) e `INSERT INTO tabela (colunas) VALUES` com `NULL`, número e texto entre aspas. Qualquer outra coisa (`DROP`, `CREATE`, `UPDATE`, função, subconsulta, binário em hexadecimal, escape desconhecido, arquivo cortado, sem a linha final `-- Dump completed`, fora de UTF-8) recusa o arquivo inteiro. Os valores vão para o banco como **parâmetros** de um `INSERT` montado pelo importador, com a tabela e as colunas conferidas no banco.
- **O arquivo tem de bater com o banco.** Cada tabela do banco precisa ter a sua seção no arquivo, com exatamente as mesmas colunas; tabela desconhecida recusa. A única exceção é `__drizzle_migrations` (histórico de migrações da Manus), que é contada e fica de fora.
- **Tipos conferidos no esquema.** Tipos aceitos: inteiros, `varchar`, `text` (e variantes), `enum`, `timestamp`/`datetime` e `date`. A conferência é feita no **esquema do banco**, coluna por coluna, antes de qualquer valor: uma coluna de outro tipo (`blob`, `decimal`, `json`...) recusa o `conferir` e o `importar` mesmo que a tabela esteja vazia no arquivo ou que a coluna só tenha `NULL`.
- **Sem dependência de outro banco.** Chave estrangeira que cruza a fronteira do banco é recusada nos dois sentidos (tabela daqui apontando para outro banco, ou tabela de outro banco apontando para cá). O que vale é o banco de cada lado da chave (`TABLE_SCHEMA` e `REFERENCED_TABLE_SCHEMA`), não o nome da tabela, que pode coincidir com o de uma tabela daqui.
- **Barreira de manutenção: o jogo não conecta durante a importação.** Antes de olhar quem está conectado, o importador pega uma trava nomeada só dele, **da instância do MySQL** (`GET_LOCK('truco_importacao_instancia')`, a mesma para qualquer banco, porque o `init_connect` também é da instância), ANTES de ler ou mexer no `init_connect`; uma segunda importação, mesmo para outro banco da mesma instância, é recusada nessa trava e nunca toca na barreira da primeira e põe no `init_connect` do MySQL uma linha que faz falhar toda conexão **nova** do `truco_app` enquanto essa trava estiver presa. Só então confere que não há conexão do `truco_app` (jogo ligado = recusa), trava todas as tabelas (`LOCK TABLES ... WRITE`, espera no máximo 30 s) e confere de novo, já com as tabelas travadas. Assim não sobra intervalo entre "ninguém do jogo conectado" e "tabelas travadas". No fim (sucesso ou recusa) a linha sai do `init_connect`. A trava é da sessão: se o importador for derrubado, ela some sozinha, e a linha que sobrar no `init_connect` **não recusa mais ninguém**; a próxima execução a reconhece e a tira, ou `SET GLOBAL init_connect = ''` (ela também some quando o MySQL reinicia). O `truco_app` nunca fica bloqueado depois que o importador acaba. Limites: a barreira vale para a conta `truco_app` sem privilégio administrativo (o importador recusa se ela tiver `SUPER` ou `CONNECTION_ADMIN`, que pulam o `init_connect`; também recusa, antes de qualquer escrita, se a conta tiver QUALQUER papel (role) atribuído (`mysql.role_edges`) ou se o MySQL tiver `mandatory_roles`, porque um papel pode trazer esses privilégios no login. O jogo não usa papéis e o serviço `usuario` não cria nenhum; o importador não revoga nada nem altera contas); as outras contas não são afetadas; e um `init_connect` que já exista no servidor e não seja a barreira não é substituído (o importador recusa).
- **Tudo ou nada nas linhas.** Com o `--sha256` conferido, o importador pega também o bloqueio do `esquema` (`GET_LOCK('truco_esquema_<banco>')`) e faz tudo numa transação, com as tabelas travadas: apaga as linhas antigas (só com `--substituir`), insere as mães antes das filhas com as chaves estrangeiras e os índices únicos ligados, em modo estrito e fuso `+00:00`. Qualquer recusa, erro ou queda do processo desfaz a transação: as **linhas** do banco voltam a ser exatamente as de antes. A exceção são os **contadores `AUTO_INCREMENT`**: o InnoDB não desfaz o contador no `ROLLBACK`, e o importador não roda `ALTER TABLE` (que confirmaria a transação) para repô-lo. Uma carga recusada depois de inserir um `id` alto deixa o próximo `id` da tabela acima dele; isso só abre um buraco na numeração e não muda nenhuma linha.
- **Só afirma o que o banco confirmou.** "Nada foi alterado" sai só quando nenhuma escrita chegou a ser enviada; depois de uma escrita, a recusa diz "carga desfeita (ROLLBACK confirmado)" e avisa dos contadores; "IMPORTADO E CONFERIDO" só com o `COMMIT` respondido. Se o `ROLLBACK` não responde, o importador **não manda `UNLOCK TABLES`** (com `LOCK TABLES`, ele confirmaria a transação aberta, isto é, a carga pela metade) nem mais nenhum comando: fecha a conexão à força, que é o que faz o MySQL desfazer a transação e soltar as travas, e sai com código 3. Se o `COMMIT` foi enviado e a resposta não chegou, o banco pode ter ficado com as linhas do arquivo ou com as de antes: também código 3. Falha depois do `COMMIT` respondido (soltar travas, tirar a barreira) não vira recusa: código 0 com um `AVISO`, e a conexão é fechada à força.
- **Conferência antes de confirmar.** Dentro da mesma transação, cada tabela é lida de volta como texto e comparada, valor por valor, com o arquivo; tabela sem linhas no arquivo tem de ficar sem linhas. Só então vem o `COMMIT`.
- **`--substituir` só com o total exato.** `--apagar-linhas <N>` precisa ser o número de linhas que o banco tem naquele momento (o `conferir` mostra); com outro número, nada é apagado.
- **Diferença entre a Manus e a VPS.** A Manus (TiDB) diferencia maiúscula de minúscula ao comparar texto; a VPS não. Dois valores de coluna única que só diferem nisso cabem lá e colidem aqui: a importação é recusada com o nome do índice (`ER_DUP_ENTRY`) e a carga é desfeita.
- **Saída sem dados pessoais.** A saída e os erros trazem só nomes de tabela, coluna, índice e chave estrangeira, contagens e códigos de erro do MySQL. A mensagem do MySQL (que traria o valor recusado) nunca é repetida.
- **Códigos de saída:** 0 = conferido, ou importado e conferido; 1 = recusado, com as linhas do banco como antes (nada escrito, ou carga desfeita com o `ROLLBACK` confirmado); 2 = uso ou configuração inválidos (o banco nem é consultado); 3 = **resultado indeterminado**: o `COMMIT` ou o `ROLLBACK` ficou sem resposta e a conexão foi fechada à força. Com 3, não ligue o jogo: rode o `conferir` (ele mostra quantas linhas o banco tem e o comando exato) e repita o `importar` até sair 0; a repetição troca o que estiver no banco pelo arquivo e confere de novo.

Depois da importação o próximo `id` de cada tabela vem depois do maior `id` importado, ou mais adiante, se uma tentativa recusada antes tiver avançado o contador (ver "Tudo ou nada nas linhas"). As sessões abertas na Manus não valem na VPS (o segredo do login é outro): cada jogador entra de novo com e-mail e senha.

## Contas de teste (limpeza única)
A carga da Manus trouxe contas fictícias de teste (QA, torneio, discovery, cross-host), com e-mail em domínio **reservado** (RFC 2606 e RFC 6761): `.local`, `.test`, `.invalid`, `.example`, `.localhost`, `example.com`, `example.org` e `example.net` (e subdomínios). Esses endereços não recebem e-mail (cada envio em massa para eles volta como bounce e pesa na reputação do domínio de envio) e, em princípio, são de contas de teste, **mas o endereço reservado, sozinho, não prova que o dono nunca foi um jogador de verdade**: quem decide é a conferência conta por conta do passo 2, e a limpeza **não aprova a lista inteira automaticamente**. O serviço `limpar-contas-teste` (`scripts/limpar-contas-teste.ts`, lógica em `server/contasDeTeste.ts`) tira essas contas, **sempre pela rotina de exclusão do painel de administrador** (`deleteUserById`): conta sem histórico financeiro é apagada (com as partidas e as amizades); conta com Pix, extrato, compra ou saldo de Pilas é desativada e passa a se chamar "Conta removida" (e-mail, nome, senha, partidas e amizades saem; o registro financeiro fica). Não conecta em lugar nenhum além do MySQL da VPS e não precisa parar o jogo.

Passos, sempre com `docker compose -p truco-meu-galo-banco -f criar-esquema.compose.yml` e `IMAGEM_TAG` de uma imagem que já tenha o serviço:
1. **Backup antes, e provado que restaura.** Faça um backup novo (o do serviço `backup` do `compose.yml`, ou reinicie-o), confira que o conjunto foi publicado e restaure-o num MySQL descartável com o `restaurar-teste.sh` (ver "Backup" acima: porta de teste, nunca a de produção) para ver que ele abre e tem as tabelas. Sem isso, não siga.
2. `run --rm limpar-contas-teste listar`. **Só lê.** Mostra quantas contas existem, quantas são de teste e **uma linha por conta de teste**: o número (id), a classe do domínio (`local`, `test`, `invalid`, `example.com`...), quantas partidas tem, se tem histórico financeiro (e portanto será **desativada** e não apagada), a data de criação e o último acesso. Nunca mostra e-mail, nome nem senha. **Quem decide confere essa lista, conta por conta**: um e-mail reservado indica conta de teste, mas não prova sozinho que o dono nunca foi jogador de verdade. **Se uma única candidata parecer conta legítima** (partidas, datas ou histórico que não combinam com teste, ou um jogador reconhecido), **interrompa a limpeza coletiva**: não rode o `limpar` com a lista inteira nem aprove a lista de uma vez. Como o `--ids` tem de ser igual às candidatas de agora, o comando também não aceita uma lista sem ela (código 3). Resolva primeiro essa conta (por exemplo, o dono troca o e-mail por um dele e ela deixa de ser candidata) ou apague as outras uma a uma pelo painel de administrador, e só então rode o `listar` de novo e confira de novo a lista nova.
3. `run --rm limpar-contas-teste limpar --ids <a lista de ids do passo 2, separada por vírgula> --confirmo`. A confirmação é **da identidade das contas, não da quantidade**: a lista tem de ser IGUAL, conta por conta (a ordem não importa), às contas de teste de agora. Sem `--confirmo` ou sem `--ids` (código 2), ou com uma lista diferente da de agora (código 3, mostrando quais faltam e quais sobram, inclusive com a mesma quantidade), **nada é alterado**. O `--ids` aceita só números inteiros positivos, sem repetir; qualquer outro argumento é recusado (código 2) sem repetir o que foi digitado (o antigo `--esperado <n>` foi trocado por `--ids`).
4. **Conferência dentro da transação.** Cada conta é apagada pela `deleteUserById` do jogo (a do painel de administrador), que trava a linha (`SELECT ... FOR UPDATE`) e, **antes de escrever qualquer coisa**, confere de novo se a conta ainda é de teste: e-mail em domínio reservado, não administradora e não removida. Se alguém mudou a conta entre o `listar` e a exclusão (promoveu a administradora, trocou o e-mail por um de verdade, apagou), a conta é **recusada** e não é alterada; o resumo conta essas recusadas e mostra os números.
5. Termina com `RESUMO apagadas A | desativadas (com histórico financeiro) D | recusadas (a conta mudou de condição) R | falhas F` e `contas agora N | de teste que sobraram S`. Rode `listar` de novo: tem de mostrar 0 contas de teste. Se sobrou alguma (recusada, que falhou, ou criada no meio), a saída diz os números e o código é 1: **a limpeza não está completa**; repetir os passos 2 e 3 só pega as que sobraram, e uma conta recusada precisa antes de uma decisão de quem conhece a conta.

O que a limpeza garante (cada item tem teste, em `server/contasDeTeste.test.ts`, `server/dbLogsSanitizados.test.ts`, `server/exclusaoConfirmar.mysql.test.ts` e `scripts/vps-limpar-contas-smoke.sh`, com MySQL de verdade):
- **Só e-mail de domínio reservado.** `example.com.br`, `gmail.com` e qualquer outro domínio de verdade ficam. Conta sem e-mail também fica.
- **Administrador nunca entra**, mesmo com e-mail de teste, e conta que já foi removida (`openId` começando por `removida-`) também não. A mesma regra (`contaElegivel`) escolhe as contas e é conferida de novo dentro da transação de cada exclusão.
- **Travas para apagar:** `--confirmo`, `--ids` igual, conta por conta, às contas de teste de agora, e a conferência da conta dentro da transação. O `listar` não escreve.
- **Mudança no meio do caminho é recusada, não apagada.** Testado com concorrência de verdade: com a limpeza parada na trava de uma conta, outra sessão promove uma a administradora e troca o e-mail de outra por um de pessoa de verdade; as duas são recusadas e ficam como estavam (código 1), e as demais são apagadas ou desativadas.
- **Saída sem dados pessoais:** só contagens, classes de domínio, datas e números de conta; a senha do `truco_app` é lida do volume e fica só no ambiente do processo (nada nas variáveis do container, nos argumentos nem na saída). Erros mostram só o código (`ER_ACCESS_DENIED_ERROR`, `ECONNREFUSED`...), nunca a mensagem do banco nem o que foi digitado. Os registros de erro internos que a rotina reutilizada e o pool do banco fazem (`server/db.ts`: falha ao criar o pool, teste de conexão, limpeza do e-mail do pagador) também trazem só o código enquanto o comando roda (`sanitizarLogsDeErro`, que o comando liga e que vem desligado no jogo e no painel, onde nada mudou). A conexão é sempre fechada, e se a conferência final não puder ser feita o relatório das exclusões já feitas continua na saída (com código 1).
- **Segunda rodada não faz nada.** Com 0 contas de teste, `limpar --ids <lista do listar> --confirmo` recusa qualquer lista que não esteja vazia de fato (código 3); não há o que apagar.
- **Códigos de saída:** 0 = limpeza completa (nenhuma conta de teste sobrou); 1 = incompleta: alguma conta falhou, foi recusada porque mudou de condição, sobrou conta de teste na conferência final ou a conferência final não pôde ser feita (a saída mostra os números); 2 = uso errado ou falta confirmação; 3 = `--ids` não bate com as contas de teste de agora.

**O que a exclusão do jogo também mexe** (é a mesma `deleteUserById` do painel de administrador, por isso a limpeza não duplica a lógica dela):
- Em toda conta apagada **ou desativada**, o nome dela nos registros que continuam existindo (salas e partidas online, jogos ativos, torneios e chaves, mesas presenciais, execuções de teste de regras) vira "Conta removida".
- Em conta **desativada**, depois da transação o jogo limpa o e-mail do pagador (`payerEmail`) dos Pix de **todas** as contas já removidas (`scrubRemovedAccountPayerEmails`), inclusive de contas removidas antes desta limpeza. Isso é o comportamento normal do painel, não algo novo da limpeza.
- Portanto, "as contas removidas ficam exatamente como estavam" **não vale** para quem já tinha sido removida: só vale para as contas reais, os administradores e o que não é registro de uma conta removida.

**Desfazer.** Não restaure o banco inteiro por cima do atual para desfazer a limpeza: isso apagaria partidas, Pilas e pagamentos legítimos feitos depois do backup. Se uma conta apagada precisar voltar, restaure o conjunto num MySQL descartável (`restaurar-teste.sh`) e recoloque **só os registros daquela conta**, com um procedimento decidido na hora; por isso o passo 2 manda conferir a lista antes.

Antes de qualquer envio em massa de e-mail, filtre também esses domínios reservados: eles nunca recebem.

## Arquivos que estão na armazenagem da Manus
Pelo compose (P3-075-02): `docker compose -p truco-meu-galo-banco -f criar-esquema.compose.yml run --rm migrar-arquivos --origem https://<domínio-da-manus> --simular`. O serviço lê a senha do `truco_app` do volume `segredos-app` e monta `DATABASE_URL` só no ambiente do processo (nada nas variáveis do container, nos argumentos, na saída nem nos logs; conferido pelo teste do compose), grava no volume `truco-meu-galo_arquivos` e usa `STORAGE_DIR=/dados/arquivos` e `DATABASE_SSL=off`. Para `--reescrever-patrocinadores`, passe `MIGRACAO_BANCO_DESTINO=127.0.0.1:38502/truco`. Credenciais do Forge, só para esta execução e sem `=valor` na linha de comando: `read -rs BUILT_IN_FORGE_API_KEY; export BUILT_IN_FORGE_API_URL BUILT_IN_FORGE_API_KEY` e `run --rm -e BUILT_IN_FORGE_API_URL -e BUILT_IN_FORGE_API_KEY migrar-arquivos ...` (ficam nas variáveis desse container só enquanto ele roda; `--rm` o apaga no fim).

`--simular` lista o que seria copiado e não grava nada nem baixa nada. Sem `--simular` copia para `STORAGE_DIR`, confere tamanho e SHA-256 de cada arquivo e é repetível. Chaves vêm de `client/public`, de `championCertificateKey` e de `sponsors.mediaUrl`.
- **Códigos de saída:** 0 = migração completa e verificada; 1 = incompleta (ou reescrita recusada); 2 = uso ou configuração inválidos (nada é consultado nem alterado). Código 0 de uma `--simular` quer dizer só "nada bloqueia"; nunca quer dizer "migrado".
- **Sucesso só com tudo verificado contra a origem.** Contam como verificados apenas `copiado` e `ja_existe` (mesmo tamanho e SHA-256 da origem). Impedem o sucesso:
  - `falhou` (origem fora, vazio, HTML, tipo errado, local diferente da origem) e **patrocinador cuja `mediaUrl` não tem chave reconhecida** (aparece em `patrocinadoresSemChave` e nos `motivos`): nunca são flexibilizados.
  - `pulado` (chave fora das regras, certificado sem credencial e sem arquivo na VPS) e `nao_verificado` (certificado que já existe na VPS mas não pôde ser comparado com a origem porque faltam `BUILT_IN_FORGE_API_URL/KEY`): dão código 1, a menos que se passe `--aceitar-pulados` de propósito; aí o código vira 0 e o relatório diz "(aceito por --aceitar-pulados)".
- Na simulação, arquivo que já existe na VPS sai como `simulado` ("será comparado com a origem na execução real"), não como `ja_existe`.
- Arquivo que já existe só vale se o conteúdo é do tipo da extensão (PNG, JPEG, WebP, GIF, PDF, MP4, WebM). Vazio, truncado ou HTML = falha; `--substituir-invalidos` troca por uma cópia nova (gravação atômica). O que é baixado também precisa ser do tipo da extensão.
- Só lê da Manus (GET). Certificados privados exigem as credenciais do Forge passadas apenas por ambiente, nunca gravadas.
- `--reescrever-patrocinadores` troca o `mediaUrl` dos patrocinadores pela chave local. Travas conferidas antes de qualquer consulta (código 2): não vale com `--simular`; `DATABASE_URL` em loopback (banco da VPS, nunca o da Manus); `MIGRACAO_BANCO_DESTINO=<host>:<porta>/<banco>` repetindo exatamente o destino. E só reescreve com **tudo** resolvido: zero falhas, pulados, não verificados e patrocinadores sem chave. `--aceitar-pulados` **nunca** libera a reescrita: com qualquer pendência sai com código 1 e "nenhum patrocinador foi reescrito". As atualizações vão numa transação só, desfeita se alguma chave não tiver cópia verificada.

## Novo recurso com tabela nova (SQL manual, ANTES de publicar)
A conta do jogo (`truco_app`) só tem SELECT/INSERT/UPDATE/DELETE: o código novo não consegue criar a tabela sozinho, e nada disto roda na subida. Cada PR que cria tabela traz um arquivo em `drizzle/manual/` (idempotente: `CREATE TABLE IF NOT EXISTS`). Exemplo, mural de recados (`drizzle/manual/0029_mural_recados.sql`):
1. Faça um backup (o serviço `backup` já gera um por dia; confira o conjunto mais recente).
2. Rode o arquivo com a conta ROOT, dentro do container do banco, que já tem a senha em `/segredos-root`: `docker exec -i <container-do-db> sh -c 'MYSQL_PWD="$(cat /segredos-root/mysql_root)" mysql -h 127.0.0.1 -P 38502 -uroot truco' < 0029_mural_recados.sql` (o nome do container vem de `docker ps`; no projeto `truco-meu-galo` costuma ser `truco-meu-galo-db-1`).
3. Confira: `SHOW CREATE TABLE muralNotices;` (mesmo comando, com `-e`).
4. Só então publique a imagem nova. Se publicar antes, a Home segue funcionando (a rota do mural responde lista vazia) mas o painel não grava recados até a tabela existir.
5. Desfazer: `DROP TABLE muralNotices;` (a tabela é nova, nada mais depende dela).

## Backup
- O serviço `backup` gera um **conjunto** por dia no volume `backups`: a pasta `conjunto-<AAAAMMDD-HHMMSS>-<aleatório>/` com `truco.sql.gz` (dump), `arquivos.tar.gz` (certificados e mídias) e `COMPLETO` (manifesto com o SHA-256 dos dois, escrito por último).
- O conjunto é montado em `.parcial-<data>/`, validado (`gzip -t`, linha final `Dump completed`, `CREATE TABLE` contado lendo o dump inteiro, `tar -tzf`, manifesto conferido) e publicado com **uma** renomeação da pasta. Interrompido em qualquer ponto (queda, `kill -9`), não aparece conjunto pela metade e nenhum conjunto anterior é tocado; sobra só a `.parcial-*`, que nunca conta como backup e é apagada por uma rodada seguinte depois de 6 h (`BACKUP_PARCIAL_HORAS`; uma mais nova pode ser de outro backup em curso e fica, com aviso).
- Se qualquer passo falhar (mysqldump, tar, manifesto, publicação), nada é publicado e nenhum conjunto antigo é apagado. `FILES_DIR` ausente é **erro** (código 1), não aviso.
- **Conjunto válido (critério único, `backup/conjunto.sh`):** pasta `conjunto-*` de verdade (não link) com **exatamente** `truco.sql.gz`, `arquivos.tar.gz` e `COMPLETO`, e `COMPLETO` idêntico, byte a byte, à saída atual de `sha256sum truco.sql.gz arquivos.tar.gz`. Manifesto com entrada faltando (ex.: só o hash do dump), duplicada, com outro nome, texto ou byte NUL sobrando, ou SHA diferente, reprova (o manifesto é comparado pelo tamanho e byte a byte, sem passar por variável do bash). O mesmo critério vale antes de publicar, na retenção e na restauração.
- **Retenção por conjunto:** só conta conjunto válido. Os 3 válidos mais novos (`BACKUP_KEEP_MIN`) nunca são apagados; os outros válidos saem depois de 14 dias (`BACKUP_RETENTION_DAYS`). Um conjunto inválido nunca conta para o mínimo, nem quando a ida para a quarentena falha: nesse caso ele fica onde está, com `ERRO` no log, e não é apagado.
- **Órfãos e quarentena:** conjunto publicado que deixou de ser válido vai para `incompleto-<data>/`; qualquer outro item solto na pasta (ex.: um `.tar.gz` sem o par) vai para `incompleto-avulsos-<data>/`. A quarentena não conta para a retenção, fica para análise e sai 14 dias depois de entrar. A pasta de backup é só do backup.
- `restaurar-teste.sh <pasta-do-conjunto> <tabelas>` (na imagem do backup, `/usr/local/bin/`, ao lado de `conjunto.sh`) restaura um conjunto num MySQL de teste e confere a contagem de tabelas e o conteúdo do tar. Ele **nunca apaga** nada e recusa (código 2) se: o host não for loopback; a porta for 38502 ou 3306; `RESTAURAR_EM_BANCO_DESCARTAVEL` não repetir a porta; a pasta não for um conjunto **publicado** e válido pelo critério acima (`.parcial-*` e `incompleto-*` são recusadas mesmo com os três arquivos íntegros; link simbólico também); ou o servidor já tiver qualquer banco além dos de sistema. Exemplo: `docker run --rm --network host -v <projeto>_backups:/backups:ro -e MYSQL_PORT=48503 -e RESTAURAR_EM_BANCO_DESCARTAVEL=48503 --entrypoint /usr/local/bin/restaurar-teste.sh ghcr.io/wspinheiro111/truco-tche-backup:<tag> /backups/conjunto-X <tabelas>`. Rode antes da virada e depois periodicamente.
- Copiar os backups para fora da VPS é passo à parte, ainda sem destino.

## Teste da imagem
`scripts/vps-smoke.sh <imagem> <imagem-backup>` sobe um MySQL descartável em portas de teste (48xxx) e confere 45 pontos, entre eles: esquema recusado sem a variável e em banco com tabelas; duas inicializações simultâneas (códigos exatamente 0 e 1); usuário da aplicação com CREATE/DROP negados (código 1 e erro 1142 com o comando); health; escuta só em 127.0.0.1; porta ocupada derruba o processo; modo Manus preservado; SSL off com host remoto (503); migração com origem falsa local e dados fictícios (patrocinador sem chave, certificado sem Forge, `--aceitar-pulados` sem reescrita, reescrita com tudo verificado); `/manus-storage/` com recusa de link simbólico e de certificado sem sessão; backup de dump grande (150 mil linhas); backup com senha errada, sem `FILES_DIR` e com tar falhando; processo do backup morto (`kill -9`) depois do dump e na publicação; limpeza de montagem antiga; duas rodadas no mesmo segundo; retenção com TAR órfão e tar solto; retenção com manifesto só do dump + TAR corrompido, com entrada duplicada, com byte NUL e com a quarentena falhando (os 3 conjuntos válidos ficam); restauração recusada em porta de produção, sem confirmação, com conjunto adulterado, com montagem interrompida, com manifesto só do dump + TAR corrompido, com entrada duplicada ou inesperada, com byte NUL no manifesto, com arquivo a mais, com `.parcial-*` e `incompleto-*` íntegras, com link simbólico e em servidor com dados; restauração em servidor vazio. Cada negativo exige o código de saída E a mensagem esperados, a criação do registro de controle não pode falhar e, depois de cada operação recusada, confere-se que as tabelas e o registro de controle continuam lá. O CI roda isso a cada PR.

`scripts/vps-importar-smoke.sh <imagem>` testa o importador dos dados da Manus num MySQL descartável (porta 48512), só com dados fictícios, e confere 117 pontos. Os dados nascem num banco "origem", saem com o mesmo `mysqldump` da Manus, entram no banco de destino pelo importador e os dois bancos são comparados por um `mysqldump` independente (linhas `INSERT` iguais byte a byte). O MySQL do teste roda em fuso `-03:00` e sem modo estrito, para provar que o fuso `+00:00` e o modo estrito vêm da sessão do importador. Casos: uso inválido (2); `conferir` sem alterar nada; recusas com o SHA-256 de outro arquivo, com o jogo ligado (sessão real do `truco_app`), com outra preparação em andamento (o bloqueio da outra sessão não é solto) e com tabela presa por outra sessão (espera limitada a 30 s); importação em banco vazio com aspas, barra, quebra de linha, byte nulo, Ctrl-Z, emoji, texto vazio x `NULL`, texto que parece SQL, texto longo, `id` alto, data e milissegundos; banco com linhas sem `--substituir` e com o total errado; com `--substituir`, arquivo com valor único que só difere na caixa, linha filha sem a mãe, valor maior que a coluna, valor fora do `enum`, dois valores que o MySQL aceita calado e guarda diferente do arquivo (`enum` que só difere na caixa e data com milésimos em coluna sem milésimos, pegos só pela leitura de volta), coluna a mais, tabela a menos, tabela a mais, binário em hexadecimal, `DROP TABLE` inserido, sem a linha final e cortado no meio; esquema do destino com coluna `blob` e `decimal` só com `NULL` e com coluna `json` em tabela vazia (recusa no `conferir` e no `importar`); papel (role) administrativo padrão, papel ativado no login e papel obrigatório global (recusados antes de qualquer escrita, com a prova de que o papel pula o `init_connect`); importação concorrente para outro banco da mesma instância (recusada na trava global, sem tirar a barreira da primeira); chave estrangeira para tabela de outro banco com o mesmo nome de uma daqui e chave vinda de outro banco; `id` alto seguido de recusa (as linhas voltam, o contador `AUTO_INCREMENT` avança, como documentado); processo do importador morto (`docker kill`) no meio da carga (a barreira fica escrita e inerte, e a importação seguinte a tira); `--substituir` com o total certo (30 mil linhas). Barreira de manutenção: com o importador parado no `LOCK TABLES` depois da primeira verificação, 5 tentativas de conexão do `truco_app` são todas recusadas (e registradas pelo MySQL); durante a carga, todas as tentativas são recusadas; depois de cada fim (sucesso, recusa, queda, conexão cortada) o `truco_app` conecta de novo. Resultado indeterminado: conexão do importador cortada pelo MySQL (`KILL`) no meio da carga (código 3, banco igual ao de antes); e, com um repetidor entre o importador e o MySQL que estraga uma única resposta, `ROLLBACK` respondido com erro com a conexão viva (código 3, nenhum comando depois dele, nem `UNLOCK TABLES`, banco igual ao de antes) e `COMMIT` executado com a resposta perdida (código 3, banco com as linhas do arquivo, e o `conferir` + `importar` seguintes terminam em 0). Também: `init_connect` de outra ferramenta não é substituído e conta do jogo com `CONNECTION_ADMIN` é recusada. Cada recusa exige o código e a mensagem, o banco de destino igual ao de antes (retrato por `mysqldump`), nenhuma trava nem barreira sobrando e o `truco_app` conseguindo conectar. No fim, nenhuma saída do importador pode conter senha nem valor de linha. O CI roda isso a cada PR.

`VPS_COMPOSE_SMOKE_DESCARTAVEL=sim scripts/vps-compose-smoke.sh <imagem> <imagem-backup>` testa pelos **próprios arquivos compose**, com os nomes e as portas reais. É **destrutivo** e nunca roda na VPS. Seguro por construção (P2-075-02): antes de criar qualquer coisa recusa (código 2) sem `VPS_COMPOSE_SMOKE_DESCARTAVEL=sim`, com `COMPOSE_PROJECT_NAME` ou `COMPOSE_FILE` definidas (usa sempre `-p truco-meu-galo` e `-p truco-meu-galo-banco`), com o Docker fora desta máquina (`DOCKER_HOST` ou contexto que não seja socket unix), com outro teste destes rodando (trava `flock`, a mesma das recusas abaixo), com qualquer consulta ao Docker ou ao `ss` falhando, com qualquer container ou volume dos dois projetos (por nome ou rótulo) ou com as portas 38501/38502 ocupadas; só então instala a limpeza, que apaga apenas o que a execução criou (inclusive uma tag de imagem única por execução e os volumes anônimos do `/var/lib/mysql` montados pelos containers dela, que o `down -v` deixa depois de uma recriação); a saída fica numa pasta temporária exclusiva. Confere 112 pontos: os dois arquivos válidos; passos manuais recusados antes de existirem os segredos; dois geradores simultâneos em volumes vazios (um espera a trava; 3 gerados, 3 mantidos, nenhum sobrescrito); `jwt` válido que aparece durante a geração é mantido; trava ocupada = recusa depois de 60 s sem mexer em nada; sem banco, `jwt` vazio é gerado de novo e os outros ficam; sem banco, cada um dos três segredos com 1 ou 63 caracteres, fora de `0-9a-f`, com byte NUL ou como link é recusado (código 1 e a mensagem, nenhum arquivo muda, o banco segue vazio), cada um ausente é gerado e o vazio também, sem tocar nos outros, e o volume do banco ilegível é recusado sem gerar nada (22 casos); senhas 0400, dono 1000, 64 hex, diferentes e mantidas; `db` saudável e sem a senha nas variáveis; o healthcheck do compose (lido do `config`) falha com senha errada e passa com a certa; esquema (2, 0, 1) e `usuario` (0); com o banco criado, cada um dos três segredos ausente, vazio, com 63 caracteres, fora de `0-9a-f`, com byte NUL ou como link é recusado (código 1 e a mensagem) sem mudar nenhum arquivo dos volumes, a contagem de tabelas, o início do MySQL nem a saúde do `db` (18 casos); a porta 38501 livre antes, o ouvinte em 127.0.0.1:38501 é o PID do container do jogo, parar o jogo fecha a porta e o novo ouvinte é o novo processo; jogo sem senha nas variáveis, sem o volume do root e como 1000; backup sem senha e conjunto publicado válido por `conjunto_publicado_valido` (com controle: a cópia com manifesto alterado é recusada); `migrar-arquivos --simular` pelo compose (0) com a senha fora da saída, das variáveis, dos argumentos e dos logs (a busca prova antes que encontraria a senha); `importar-dados` pelo compose: recusado sem a pasta do arquivo (nenhuma pasta criada), `conferir` (0) com o SHA-256 igual ao do `sha256sum`, `importar` recusado com o jogo ligado (1), `importar --substituir` com o jogo parado (0), banco igual ao arquivo por um novo `mysqldump`, container como o usuário `node` com a pasta só para leitura, senha do root fora da saída, das variáveis, dos argumentos e dos logs, e o jogo pronto de novo; recriar tudo mantém senhas e banco. Se o projeto não sobe, o teste para ali.

`VPS_COMPOSE_SMOKE_DESCARTAVEL=sim scripts/vps-compose-smoke-recusas.sh <imagem> <imagem-backup>` prova as recusas acima (29 pontos) com sentinelas de nome real: sem a autorização (ausente ou diferente de `sim`), `COMPOSE_PROJECT_NAME` (com valor ou vazia), `COMPOSE_FILE`, trava ocupada, volume `truco-meu-galo_dadosdb` e `truco-meu-galo-banco_*` com uma marca, volume só com o rótulo do projeto, container de cada projeto por rótulo e só por nome, portas 38501 e 38502 ocupadas, `DOCKER_HOST` e contexto remotos, `docker ps`, `docker volume ls` e `ss` falhando, e a trava herdada que não é a trava. Cada caso exige código 2 e a mensagem, a sentinela intacta e nenhum container ou volume da máquina e nenhuma tag nova. Ele mesmo só roda em máquina descartável, com as mesmas checagens prévias (autorização, variáveis, Docker local, trava, consultas que falham, projetos e portas; também provadas nele: Docker remoto, consultas falhando, `ss` falhando, outra execução ao mesmo tempo e trava herdada falsa); segura a trava a execução inteira e a passa aos testes filhos; cada sentinela leva o rótulo desta execução e só o que tem o rótulo é marcado ou apagado (um volume que já existia com o nome da sentinela não é tomado nem apagado).

O CI roda os dois testes do compose a cada PR (primeiro as recusas), e antes deles confere `docker compose config` nos dois arquivos.

## Virada para a produção (Manus → VPS) (P2-079-01, P2-079-R2-01, P2-079-R3-01)
Hoje a produção é a Manus: `trucomeugalo.com.br` (o `www` redireciona para ele) e `novotrucotche.manus.space`. A VPS (projeto `truco-meu-galo`, ainda em `teste.trucomeugalo.com.br`) tem os dados do arquivo da Manus de 16/12, 19:45 (Brasília); o que entrou na Manus depois disso **não** está na VPS. Cada passo só com o OK do Will; o que mexe na Manus é um texto que o Will cola nela. Sem importador novo: a carga final usa o mesmo `importar-dados` (ver "Dados da Manus"). Caminho dos dados escolhido pelo Will em 17/12: **carga final da Manus** (caminho A).

**Regras**
- **Abertura pública = o jogo da VPS ligado com o endereço da produção** (passo 10). É o ponto sem volta, definido pelo procedimento e não por uma medição: da abertura da janela (passo 5) até ela, o jogo da VPS fica **parado**, então nenhum jogador grava na VPS; depois dela, considera-se que já gravou. Nenhuma comparação de dados (contagem, checksum) decide se dá para voltar: igualdade não prova que nada foi escrito.
- **Um lado grava por vez.** A Manus para de gravar no passo 5, em todos os endereços dela, antes do arquivo final; a VPS só liga o jogo no passo 10. A Manus só volta a gravar num rollback **antes** da abertura.
- **Ambiente de teste fechado durante a carga e até a abertura:** o jogo da VPS fica parado (o endereço de teste não responde o jogo), o MySQL escuta só em 127.0.0.1 e o importador recusa carregar com o `truco_app` conectado e barra novas conexões dele enquanto carrega. A conferência funcional com o jogo ligado é feita **antes** da janela (ensaio do passo 3) e, com os dados finais, logo **depois** da abertura.
- **Congelamento da Manus: três provas, todas obrigatórias, no passo 5 e de novo no passo 9.** Faltou qualquer uma = **não abrir**.
  1. **Sonda pela VPS** com código 0: as 12 consultas aos três endereços da Manus voltam a página de manutenção com o marcador desta janela. O jogo respondendo (código 2) ou qualquer resultado indeterminado (código 1: rede, DNS, tempo esgotado, TLS, resposta sem o marcador, relatório que não grava) = não abrir. Falta de resposta nunca conta como "sem o jogo".
  2. **Confirmação administrativa da Manus**, item por item, incluindo tarefas automáticas que gravam (passo 5).
  3. **Mesma impressão do conteúdo** no arquivo final (passo 6) e num segundo arquivo gerado logo antes de abrir (passo 9), pelo mesmo comando, calculada pela função `impressao` (passo 6), que recusa arquivo ausente, vazio, incompleto ou duplicado. É condição necessária, nunca prova isolada: mostra que o conteúdo da Manus no passo 9 é o mesmo que foi carregado na VPS (nada a perder até ali), e **não prova que ninguém tentou gravar**; o bloqueio das escritas vem das provas 1 e 2.
  A Manus segue em manutenção em todos os endereços até o fim (passo 11).
- **Backup restaurável** tirado depois da carga final, com o jogo parado, e restaurado num MySQL descartável antes de abrir.
- **Depois da abertura, é proibido voltar só o DNS** (ver "Rollback").

**Antes do dia (sem janela)**
1. PR #79 mesclado e o compose novo no projeto, ainda com o `TRUCO_HOST` de teste. Chave do Resend gravada e envio real conferido ("Troca de chave sem ficar sem e-mail"); a chave da Manus continua válida.
2. Anotar os registros atuais da HostGator, que são o caminho de volta antes da abertura (em 17/12: apex A `104.18.26.246` e `104.18.27.246`, TTL 14400 s; `www` CNAME `cname.manus.space`, TTL 3600 s). Baixar os dois TTL para 300 s e esperar o TTL antigo (4 h) antes da janela: a troca e uma eventual volta passam a propagar em minutos.
3. **Ensaio geral no endereço de teste**, com a mesma imagem e o mesmo compose da virada: o Will entra com a conta dele, joga 1x1 com dois aparelhos (Socket.IO pelo Traefik), confere ranking e moedas e pede "Esqueci minha senha" (o e-mail precisa chegar). O que se grava no teste é substituído pela carga final do passo 6. Restaurar o conjunto de backup mais recente num MySQL descartável (`restaurar-teste.sh`, ver "Backup").
4. Combinar a janela e o aviso aos jogadores, e deixar pronto o texto da Manus (passos 5, 6 e 9). Gerar o **marcador da janela** (o `MARCADOR` dos passos 5 e 9), novo a cada tentativa: `echo "TRUCO-MANUTENCAO-$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"` (TRUCO-MANUTENCAO- e 16 hex minúsculos; a sonda recusa qualquer outra forma). O texto da Manus pede a página de manutenção com esse marcador e a confirmação administrativa do passo 5.

**Na janela** (o jogo fica fora do ar do passo 5 ao 10)
5. **Parar os dois lados:**
   - VPS: `docker compose -p truco-meu-galo stop app`. O jogo fica parado até o passo 10.
   - Manus: em **todos** os endereços dela (`trucomeugalo.com.br`, `www.trucomeugalo.com.br` e `novotrucotche.manus.space`), em qualquer caminho e método (GET e POST), só uma página de manutenção com o marcador da janela (código 503) no lugar do jogo, sem apagar nada. Despublicar sem essa página deixa a sonda indeterminada, e então não se abre.
   - **Confirmação administrativa da Manus**, pelo painel ou ambiente dela, devolvida no texto que o Will cola aqui. Cada item precisa vir com SIM e o detalhe pedido; NÃO, item faltando ou resposta vaga = parar:
     1. Os três endereços servem só a página de manutenção com o marcador, em qualquer caminho e método; nenhuma versão do jogo está publicada, nem de pré-visualização.
     2. O servidor do jogo não roda em lugar nenhum (site, pré-visualização, worker, fila ou tarefa agendada). No código do jogo, o envio dos e-mails de senha (`startPasswordResetWorker`) e os temporizadores das partidas rodam dentro do servidor e param com ele.
     3. Nada mais grava no banco: nenhuma tarefa agendada, integração, webhook (Mercado Pago), script ou migração do painel; e a lista de conexões abertas no banco (`SHOW PROCESSLIST`, só Id, User, Command e Time, sem a consulta) mostra só a sessão da própria Manus.
     4. A Manus não tira a manutenção nem roda nada que grave até o Will pedir.
   - **Sonda pela VPS**, no bash da imagem do backup (tem `curl`): `sonda "$MARCADOR" /root/sonda-passo5.txt; echo "código $?"`. São 12 consultas, 4 em cada endereço (`/api/health`, `/api/health/ready`, o Socket.IO e um `POST` numa rota tRPC que não existe e não grava nada), e cada uma dá um de três resultados:
     - `JOGO`: a resposta tem uma assinatura do jogo (`"database"` no health, `"sid"` ou `origin_not_allowed` no Socket.IO, `No procedure found` no tRPC), mesmo junto com o marcador ou com a consulta interrompida;
     - `MANUTENCAO`: resposta completa (curl com código 0, código HTTP, só HTTPS com certificado válido, também nos redirecionamentos) com o marcador da janela e sem assinatura do jogo;
     - `INDETERMINADO`: todo o resto (DNS, conexão recusada, tempo esgotado, TLS, redirecionamento para http, resposta cortada ou sem o marcador).
   - A decisão é o código de saída da sonda, não uma busca no relatório: **0 só se as 12 forem `MANUTENCAO`** ("MANUS EM MANUTENÇÃO"); 2 se alguma for `JOGO` ("JOGO RESPONDEU": a Manus não congelou); 1 em qualquer outro caso ("NÃO ABRIR"), também com marcador de outra forma ou relatório que não grava (cada linha é gravada e conferida; sem pipeline na decisão). Só o código 0 deixa seguir para o passo 6. Com 2, parar e voltar à Manus; com 1, achar a causa e rodar de novo, nunca seguir.
```
sonda_um() {  # uma consulta; escreve a classe e sai com 0 (MANUTENCAO), 2 (JOGO) ou 1 (INDETERMINADO)
  : > "$2/corpo" && : > "$2/erro" || { echo "INDETERMINADO $3 $4 (sem arquivo temporário)"; return 1; }
  if [ "$3" = POST ]; then
    s_http="$(curl -sS -m 15 -L --max-redirs 5 --proto =https \
      -o "$2/corpo" -w '%{http_code}' -X POST -H 'Content-Type: application/json' -d '{}' "$4" 2>"$2/erro")"; s_cod=$?
  else
    s_http="$(curl -sS -m 15 -L --max-redirs 5 --proto =https \
      -o "$2/corpo" -w '%{http_code}' "$4" 2>"$2/erro")"; s_cod=$?
  fi
  for s_g in '"database"' '"sid"' origin_not_allowed 'No procedure found'; do  # o jogo vem antes de tudo
    grep -qF -- "$s_g" "$2/corpo"; s_r=$?
    if [ "$s_r" = 0 ]; then echo "JOGO $3 $4 (a resposta tem $s_g)"; return 2; fi
    if [ "$s_r" != 1 ]; then echo "INDETERMINADO $3 $4 (erro ao ler a resposta)"; return 1; fi
  done
  if [ "$s_cod" != 0 ]; then echo "INDETERMINADO $3 $4 (curl código $s_cod: $(head -n 1 "$2/erro"))"; return 1; fi
  case "$s_http" in [1-5][0-9][0-9]) ;; *) echo "INDETERMINADO $3 $4 (sem código HTTP: $s_http)"; return 1;; esac
  grep -qF -- "$1" "$2/corpo"; s_r=$?
  if [ "$s_r" = 0 ]; then echo "MANUTENCAO $3 $4 (HTTP $s_http, com o marcador)"; return 0; fi
  echo "INDETERMINADO $3 $4 (HTTP $s_http, sem o marcador da janela)"; return 1
}
sonda() {  # uso: sonda <marcador> <relatório>; 0 só com as 12 em MANUTENCAO, 2 se o jogo respondeu, 1 no resto
  s_m="$1"; s_rel="$2"; s_x="${1#TRUCO-MANUTENCAO-}"
  case "$s_x" in ''|*[!0123456789abcdef]*) s_x="";; esac
  if [ "$s_x" = "$s_m" ] || [ "${#s_x}" != 16 ]; then
    echo "RECUSADO: o marcador precisa ser TRUCO-MANUTENCAO- e 16 hex minúsculos (o desta janela)" >&2; return 1
  fi
  if [ -z "$s_rel" ] || ! : > "$s_rel"; then echo "NÃO ABRIR: não consegui gravar o relatório '$s_rel'" >&2; return 1; fi
  s_tmp="$(mktemp -d)" && [ -d "$s_tmp" ] || { echo "NÃO ABRIR: sem pasta temporária" >&2; return 1; }
  s_ok=0; s_jogo=0; s_ind=0
  for s_h in trucomeugalo.com.br www.trucomeugalo.com.br novotrucotche.manus.space; do
    for s_u in GET/api/health GET/api/health/ready 'GET/api/socketio/?EIO=4&transport=polling' POST/api/trpc/rotaInexistente; do
      s_l="$(sonda_um "$s_m" "$s_tmp" "${s_u%%/*}" "https://$s_h/${s_u#*/}")"; s_c=$?
      case "$s_c" in 0) s_ok=$((s_ok + 1));; 2) s_jogo=$((s_jogo + 1));; *) s_ind=$((s_ind + 1));; esac
      echo "$s_l"
      printf '%s\n' "$s_l" >> "$s_rel" || { rm -rf "$s_tmp"; echo "NÃO ABRIR: falhou a gravação do relatório '$s_rel'" >&2; return 1; }
    done
  done
  rm -rf "$s_tmp"
  if [ "$s_jogo" -gt 0 ]; then echo "JOGO RESPONDEU em $s_jogo de 12 consultas: a Manus não congelou. NÃO ABRIR"; return 2; fi
  if [ "$s_ok" = 12 ]; then echo "MANUS EM MANUTENÇÃO: 12 de 12 consultas com o marcador da janela"; return 0; fi
  echo "NÃO ABRIR: $s_ind de 12 consultas indeterminadas (rede, DNS, tempo, TLS ou resposta sem o marcador)"; return 1
}
```
6. **Carga final** (com a Manus já parada): a Manus gera o arquivo só de dados com o mesmo comando do primeiro mais `--order-by-primary` (linhas na ordem da chave primária, para que dois arquivos do mesmo banco parado saiam iguais) e informa o tamanho, o SHA-256 e as linhas por tabela contadas no banco dela **depois** de parar. O arquivo chega cifrado à VPS, como o primeiro. Na VPS:
   - `conferir`: tamanho e SHA-256 iguais aos informados e as mesmas linhas por tabela que a Manus contou.
   - Anotar a impressão do conteúdo para o passo 9 com a função `impressao` abaixo: `impressao /root/truco-importacao/<arquivo>.sql > /root/impressao-passo6.txt`. Só vale com código 0 e uma linha de 64 hex; qualquer recusa = parar. A impressão é o SHA-256 do arquivo inteiro menos a linha final com a data (o importador exige essa linha, então o arquivo não pode sair sem ela). Cada tabela do banco tem a sua seção no arquivo, vazia ou não, então a quantidade e os nomes das tabelas fazem parte da impressão.
   - Com o jogo parado, `importar --substituir --apagar-linhas <N>` até sair `IMPORTADO E CONFERIDO` (código 0; o importador lê tudo de volta, valor por valor, antes do `COMMIT`). Depois, apagar o arquivo da VPS.
```
hex64() {  # exatamente 64 caracteres de 0-9a-f numa linha só, e não o SHA-256 da entrada vazia
  [ "${#1}" = 64 ] && [ "$1" != e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 ] \
    && case "$1" in *[!0123456789abcdef]*) return 1;; esac
}
impressao() {  # fail-closed: qualquer dúvida sai com código 1 e sem impressão (bash ou sh do alpine; sh sem pipefail, como o dash, recusa sempre)
  f="$1"; fim='^-- Dump completed on [0-9]\{4\}-[0-9]\{2\}-[0-9]\{2\}  *[0-9]\{1,2\}:[0-9]\{2\}:[0-9]\{2\}$'  # a mesma forma que o importador exige
  [ -f "$f" ] && [ ! -L "$f" ] && [ -s "$f" ] || { echo "RECUSADO: $f ausente, vazio ou não é arquivo comum" >&2; return 1; }
  [ "$(grep -c "$fim" "$f")" = 1 ] && tail -n 1 "$f" | grep -q "$fim" \
    || { echo "RECUSADO: $f sem a linha final do mysqldump (exata), com ela repetida ou fora do fim (incompleto ou duplicado)" >&2; return 1; }
  h="$(set -o pipefail; grep -v "$fim" "$f" | sha256sum | cut -d' ' -f1)" || { echo "RECUSADO: erro ao ler $f" >&2; return 1; }
  hex64 "$h" || { echo "RECUSADO: impressão vazia ou malformada" >&2; return 1; }
  echo "$h"
}
compara() {  # IGUAL só com duas impressões válidas e idênticas; o resto é NÃO ABRIR
  if hex64 "$1" && [ "$1" = "$2" ]; then echo "IGUAL"; else echo "NÃO ABRIR"; return 1; fi
}
```
   - Se a Manus não conseguir gerar o arquivo: parar e decidir com o Will. Abrir sem a carga final (perdendo o que entrou na Manus depois de 16/12, 19:45: contas novas, partidas, moedas, senhas e perfis alterados) só com o Will aceitando isso por escrito; nesse caso a prova 3 do congelamento (impressões iguais) não existe, e abrir exige as outras duas no passo 9: a sonda com código 0 e a confirmação administrativa renovada.
7. **Arquivos:** no arquivo de 16/12 não havia certificado de campeão nem patrocinador. Se o arquivo final tiver, rodar o `migrar-arquivos` ("Arquivos que estão na armazenagem da Manus") até o código 0 antes de abrir. Ele lê os arquivos da Manus: se a Manus parada não os servir mais, não abrir (rollback antes da abertura) e migrar os arquivos antes da próxima janela.
8. **Backup restaurável, com o jogo parado:** `docker restart truco-meu-galo-backup-1` (o backup roda ao iniciar); anotar no log o `conjunto-...` publicado e restaurá-lo num MySQL descartável com `restaurar-teste.sh` (código 0). É o ponto de restauração da virada.
9. **Conferência do congelamento, logo antes de abrir** (as três provas das Regras, todas de novo):
   - Sonda com o mesmo marcador: `sonda "$MARCADOR" /root/sonda-passo9.txt; echo "código $?"`. Só o código 0 serve.
   - A Manus renova a confirmação administrativa: os itens 1 a 4 do passo 5, com a lista de conexões do banco de agora.
   - Com a Manus ainda parada, ela gera de novo o arquivo com o mesmo comando do passo 6, roda nele a mesma função `impressao` (vai no texto da Manus) e informa só a saída e o código; esse segundo arquivo não precisa vir para a VPS. Na VPS: `compara "$(cat /root/impressao-passo6.txt)" '<impressão do passo 9>'`. **`IGUAL`**: o conteúdo da Manus agora é o mesmo que foi carregado na VPS no passo 6 (condição necessária: não prova que ninguém tentou gravar; isso vem da sonda e da confirmação). **`NÃO ABRIR`** (diferente, ausente, recusada, com erro ou malformada): achar e parar quem gravou na Manus e refazer a partir do passo 6, ou voltar (rollback antes da abertura).
   - **Abrir só com as três:** sonda com código 0, confirmação completa e `IGUAL`. Qualquer outra coisa = não abrir.
10. **Abrir:** o Will troca na HostGator o apex para um A só, `179.197.67.44` (saem os dois da Manus), e o `www` para CNAME `trucomeugalo.com.br` (ou A `179.197.67.44`). Conferir pela VPS (no autoritativo `ns00164.hostgator.com.br`, em `8.8.8.8` e em `1.1.1.1`) que os dois apontam para a VPS. Enquanto o jogo está parado, quem chega à VPS recebe erro do Traefik e nada grava. Só então trocar no projeto `TRUCO_HOST=trucomeugalo.com.br` e `TRUCO_HOST_REDIRECIONAR=www.trucomeugalo.com.br` e subir: **o jogo ligado com esse endereço é a abertura pública** (o desafio TLS do Let's Encrypt só passa com o DNS já na VPS; o endereço de teste deixa de chegar ao jogo). Conferências que não gravam nada: certificado válido nos dois endereços; `https://trucomeugalo.com.br/api/health/ready` 200; `www` com 301 no `GET` e 308 no `POST` para o domínio sem `www`; o Socket.IO responde pelo Traefik (`curl -H 'Origin: https://trucomeugalo.com.br' 'https://trucomeugalo.com.br/api/socketio/?EIO=4&transport=polling'`: 200). Então a conferência funcional com os dados finais (a do passo 3, com a conta do Will) e o anúncio da volta.
11. **Depois:** a Manus fica congelada, não desligada, até o Will autorizar desligar. A chave do Resend que a Manus usa só é revogada depois disso.

**Rollback**
- **Antes da abertura** (do passo 5 até o jogo ser ligado com o endereço da produção, no passo 10): voltar é seguro sem medir nada, porque o jogo da VPS não ficou ligado depois do passo 5 e nenhum jogador gravou nela. Manter o jogo da VPS parado, voltar na HostGator os registros anotados no passo 2 (se já tiverem sido trocados) e descongelar a Manus. Nada de jogador se perde: a Manus está como estava ao congelar. A próxima tentativa refaz a carga final (passo 6).
- **Depois da abertura: é proibido voltar só o DNS.** Considera-se que a VPS já tem escritas de jogador (contas, partidas, moedas) que a Manus não tem; voltar o DNS as apagaria sem aviso e deixaria saldos divergentes. Nenhuma comparação de dados libera esse caminho. A única exceção seria uma comprovação independente de que nenhum jogador gravou, ou a reconciliação dos dados; nenhuma das duas existe hoje (a Manus não importa dados), então, na prática, depois da abertura não se volta para a Manus. Saídas, sempre com decisão do Will:
  - **Corrigir na VPS** (o normal): o DNS fica onde está e o problema é resolvido nela.
  - **Parar o jogo e restaurar na VPS o conjunto do passo 8:** perde tudo o que entrou depois da abertura; só com o Will sabendo disso.
  - **Voltar para a Manus só com os dados reconciliados:** as escritas da VPS levadas para a Manus e conferidas antes de descongelá-la. Só existe se a Manus passar a importar dados.
