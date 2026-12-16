# Truco Meu Galo na VPS Hostinger

Nada daqui roda sozinho nem mexe na produção da Manus. Tudo o que é novo só liga com variável de ambiente; sem elas o jogo se comporta como na Manus.

Arquivos: `compose.yml` (jogo + MySQL + backup), `criar-esquema.compose.yml` (passos manuais do banco e a migração de arquivos), `backup/` (imagem do backup e teste de restauração).
As imagens vêm de `.github/workflows/imagem-vps.yml` (GitHub Container Registry, tag `sha-<commit>`; só a main publica). Os dois pacotes (`truco-tche` e `truco-tche-backup`) precisam estar públicos para a Hostinger puxar.

## Senhas do MySQL e segredo do login (geradas na própria VPS)
Não são variáveis. O serviço `segredos` do `compose.yml` roda na subida e sai; o que já existe **nunca** é trocado (nova subida, atualização de imagem ou `--force-recreate` mantêm as mesmas). Cada valor: 32 bytes de `/dev/urandom` em 64 caracteres hexadecimais, arquivo modo 0400, dono 1000 (usuário `node` da imagem do jogo).
- Volume `truco-meu-galo_segredos-root`: `mysql_root` (administrador do MySQL). Além do `segredos`, que grava, só o `db` (`MYSQL_ROOT_PASSWORD_FILE`; o healthcheck entra com ela, então senha errada deixa o `db` não saudável), o `backup` e os passos manuais o montam, só para leitura. O jogo **não** monta este volume.
- Volume `truco-meu-galo_segredos-app`: `mysql_app` (usuário `truco_app`, só SELECT/INSERT/UPDATE/DELETE) e `jwt` (login). O jogo e a migração de arquivos leem `mysql_app` ao iniciar e montam `DATABASE_URL` (e o jogo, `JWT_SECRET`) só no ambiente do próprio processo; nada disso aparece nas variáveis do container.
- Essas três nunca passam por variável do projeto na Hostinger, chat ou repositório. As chaves de terceiros da tabela abaixo (Resend, VAPID, Mercado Pago) continuam como variáveis do projeto e aparecem nas variáveis do container do jogo.
- **Como o `segredos` decide** (P2-075-01 e P2-075-03): primeiro pega uma trava (pasta `.trava-segredos` no volume `segredos-root`; um segundo gerador espera até 60 s e, se a trava não sair, recusa sem mexer em nada). Com a trava, avalia os três arquivos **antes** de mudar qualquer coisa.
  - Sem conseguir ler o volume `dadosdb` (montagem ausente, permissão, erro de leitura): **recusa** (código 1) e nada é gerado. A falha nunca conta como "banco vazio".
  - Banco já criado (volume `dadosdb` não vazio, montado só para leitura) e algum segredo ausente ou inválido (válido = arquivo comum, não link, com exatamente 64 caracteres `0-9a-f`; inválido = vazio, curto, fora de `0-9a-f`, com byte NUL, link): **recusa** (código 1), nada é gerado nem alterado. Uma senha nova não abriria o MySQL existente; ver "Recuperar segredos".
  - Sem banco: gera só o que está ausente ou é arquivo comum vazio (como antes), num arquivo temporário exclusivo (`mktemp`) na mesma pasta, e publica com `ln`, que nunca sobrescreve. Se um arquivo aparecer nesse meio tempo, fica o que apareceu ("apareceu durante a geração, mantido"). O que existe e é inválido (link, curto, fora de `0-9a-f`, com byte NUL) é **recusado** (código 1) sem mudar nada: sem banco nada depende dele, então apague-o e suba de novo (por exemplo `docker run --rm -v truco-meu-galo_segredos-app:/s mysql:8.4 rm /s/jwt`). Segredo válido nunca é trocado.
  - Com recusa, `db`, jogo e backup não sobem (dependem do `segredos` terminar com 0): o projeto fica parado, sem senha nova, até a recuperação.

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
| `TRUCO_HOST` | domínio sem `https://`, ex.: `teste.trucomeugalo.com.br` |
| `INICIALIZAR_BANCO_VAZIO` | só `sim` no passo de criar o esquema; senão `nao` |
| `RESEND_API_KEY`, `EMAIL_FROM` | e-mail de cadastro (domínio do remetente verificado no Resend) |
| `LEGAL_CONTROLLER_NAME`, `LEGAL_CONTACT_EMAIL` | os mesmos da Manus |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` | os mesmos da Manus (senão as assinaturas de notificação já feitas deixam de valer) |
| `MERCADO_PAGO_ACCESS_TOKEN`, `MERCADO_PAGO_WEBHOOK_SECRET`, `MERCADO_PAGO_WEBHOOK_MAX_AGE_SECONDS` | os mesmos da Manus. **Se ficarem vazios, o Pix não funciona** (limitação registrada: o Pix real segue desativado até a homologação). Ao ligar, cadastrar no Mercado Pago a URL do webhook do novo domínio |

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
6. DNS (HostGator) só depois de tudo isso, com janela combinada.

## Dados da Manus (arquivo de dados)
A Manus não dá acesso direto ao banco dela. Ela entrega um **arquivo só de dados**, gerado com `mysqldump --no-create-info --skip-lock-tables --complete-insert --hex-blob`, e o serviço `importar-dados` (`scripts/importar-dados-manus.ts`, lógica em `server/importarDadosCli.ts`) leva esse arquivo para o MySQL da VPS. Não há conexão com a Manus.

O arquivo tem **dados pessoais de jogadores**. Ele nunca vai para o repositório, para o chat nem para variável de projeto: fica só na VPS, na pasta `/root/truco-importacao` (ou na de `IMPORTACAO_DIR`), e é apagado depois da importação conferida.

Passos, sempre com `docker compose -p truco-meu-galo-banco -f criar-esquema.compose.yml`:
1. Banco com as tabelas do jogo (`esquema`, acima) e o arquivo na pasta. O serviço roda como o usuário `node` (1000) e monta a pasta só para leitura: pasta `755`, arquivo `644`. Dentro de `/root` (que é `700`) só o root da VPS chega neles. Se a pasta não existir, o docker recusa em vez de criar uma vazia.
2. `run --rm importar-dados conferir --arquivo /importacao/<arquivo>.sql`. **Só lê.** Mostra o tamanho e o SHA-256 do arquivo, as linhas por tabela no arquivo e no banco, e o comando exato do passo seguinte. Confira o tamanho e o SHA-256 com o que a Manus informou.
3. Pare o jogo (`docker compose -p truco-meu-galo stop app`) e rode `run --rm importar-dados importar --arquivo /importacao/<arquivo>.sql --sha256 <o do passo 2>`. Se o banco já tem linhas (as do teste, ou as de um ensaio anterior), acrescente `--substituir --apagar-linhas <total que o conferir mostrou>`.
4. Inicie o jogo (`docker compose -p truco-meu-galo start app`), confira o login com uma conta que veio no arquivo e apague o arquivo da VPS.

O que o importador garante (cada item tem teste):
- **Nada do arquivo é executado como SQL.** O arquivo é lido por uma gramática fechada: comentários, os `SET`/`LOCK TABLES`/`ALTER TABLE ... KEYS` que o mysqldump escreve (só conferidos, nunca executados) e `INSERT INTO tabela (colunas) VALUES` com `NULL`, número e texto entre aspas. Qualquer outra coisa (`DROP`, `CREATE`, `UPDATE`, função, subconsulta, binário em hexadecimal, escape desconhecido, arquivo cortado, sem a linha final `-- Dump completed`, fora de UTF-8) recusa o arquivo inteiro. Os valores vão para o banco como **parâmetros** de um `INSERT` montado pelo importador, com a tabela e as colunas conferidas no banco.
- **O arquivo tem de bater com o banco.** Cada tabela do banco precisa ter a sua seção no arquivo, com exatamente as mesmas colunas; tabela desconhecida recusa. A única exceção é `__drizzle_migrations` (histórico de migrações da Manus), que é contada e fica de fora. Tipos aceitos: inteiros, `varchar`, `text`, `enum`, `timestamp`/`datetime` e `date`.
- **Tudo ou nada.** Com o `--sha256` conferido, o importador pega o mesmo bloqueio do `esquema` (`GET_LOCK('truco_esquema_<banco>')`), recusa se houver conexão do `truco_app` (jogo ligado), trava todas as tabelas (`LOCK TABLES ... WRITE`, espera no máximo 30 s) e faz tudo numa transação: apaga as linhas antigas (só com `--substituir`), insere as mães antes das filhas com as chaves estrangeiras e os índices únicos ligados, em modo estrito e fuso `+00:00`. Qualquer recusa, erro ou queda do processo desfaz tudo: o banco volta a ser exatamente o de antes.
- **Conferência antes de confirmar.** Dentro da mesma transação, cada tabela é lida de volta como texto e comparada, valor por valor, com o arquivo; tabela sem linhas no arquivo tem de ficar sem linhas. Só então vem o `COMMIT`.
- **`--substituir` só com o total exato.** `--apagar-linhas <N>` precisa ser o número de linhas que o banco tem naquele momento (o `conferir` mostra); com outro número, nada é apagado.
- **Diferença entre a Manus e a VPS.** A Manus (TiDB) diferencia maiúscula de minúscula ao comparar texto; a VPS não. Dois valores de coluna única que só diferem nisso cabem lá e colidem aqui: a importação é recusada com o nome do índice (`ER_DUP_ENTRY`), sem alterar nada.
- **Saída sem dados pessoais.** A saída e os erros trazem só nomes de tabela, coluna, índice e chave estrangeira, contagens e códigos de erro do MySQL. A mensagem do MySQL (que traria o valor recusado) nunca é repetida.
- **Códigos de saída:** 0 = conferido, ou importado e conferido; 1 = recusado, nada alterado; 2 = uso ou configuração inválidos (o banco nem é consultado).

Depois da importação o próximo `id` de cada tabela continua do maior `id` importado. As sessões abertas na Manus não valem na VPS (o segredo do login é outro): cada jogador entra de novo com e-mail e senha.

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

`scripts/vps-importar-smoke.sh <imagem>` testa o importador dos dados da Manus num MySQL descartável (porta 48512), só com dados fictícios, e confere 60 pontos. Os dados nascem num banco "origem", saem com o mesmo `mysqldump` da Manus, entram no banco de destino pelo importador e os dois bancos são comparados por um `mysqldump` independente (linhas `INSERT` iguais byte a byte). O MySQL do teste roda em fuso `-03:00` e sem modo estrito, para provar que o fuso `+00:00` e o modo estrito vêm da sessão do importador. Casos: uso inválido (2); `conferir` sem alterar nada; recusas com o SHA-256 de outro arquivo, com o jogo ligado (sessão real do `truco_app`), com outra preparação em andamento (o bloqueio da outra sessão não é solto) e com tabela presa por outra sessão (espera limitada a 30 s); importação em banco vazio com aspas, barra, quebra de linha, byte nulo, Ctrl-Z, emoji, texto vazio x `NULL`, texto que parece SQL, texto longo, `id` alto, data e milissegundos; banco com linhas sem `--substituir` e com o total errado; com `--substituir`, arquivo com valor único que só difere na caixa, linha filha sem a mãe, valor maior que a coluna, valor fora do `enum`, dois valores que o MySQL aceita calado e guarda diferente do arquivo (`enum` que só difere na caixa e data com milésimos em coluna sem milésimos, pegos só pela leitura de volta), coluna a mais, tabela a menos, tabela a mais, binário em hexadecimal, `DROP TABLE` inserido, sem a linha final e cortado no meio; processo do importador morto (`docker kill`) com as tabelas travadas; `--substituir` com o total certo (30 mil linhas). Cada recusa exige o código e a mensagem, o banco de destino igual ao de antes (retrato por `mysqldump`) e nenhuma trava sobrando. No fim, nenhuma saída do importador pode conter senha nem valor de linha. O CI roda isso a cada PR.

`VPS_COMPOSE_SMOKE_DESCARTAVEL=sim scripts/vps-compose-smoke.sh <imagem> <imagem-backup>` testa pelos **próprios arquivos compose**, com os nomes e as portas reais. É **destrutivo** e nunca roda na VPS. Seguro por construção (P2-075-02): antes de criar qualquer coisa recusa (código 2) sem `VPS_COMPOSE_SMOKE_DESCARTAVEL=sim`, com `COMPOSE_PROJECT_NAME` ou `COMPOSE_FILE` definidas (usa sempre `-p truco-meu-galo` e `-p truco-meu-galo-banco`), com o Docker fora desta máquina (`DOCKER_HOST` ou contexto que não seja socket unix), com outro teste destes rodando (trava `flock`, a mesma das recusas abaixo), com qualquer consulta ao Docker ou ao `ss` falhando, com qualquer container ou volume dos dois projetos (por nome ou rótulo) ou com as portas 38501/38502 ocupadas; só então instala a limpeza, que apaga apenas o que a execução criou (inclusive uma tag de imagem única por execução e os volumes anônimos do `/var/lib/mysql` montados pelos containers dela, que o `down -v` deixa depois de uma recriação); a saída fica numa pasta temporária exclusiva. Confere 112 pontos: os dois arquivos válidos; passos manuais recusados antes de existirem os segredos; dois geradores simultâneos em volumes vazios (um espera a trava; 3 gerados, 3 mantidos, nenhum sobrescrito); `jwt` válido que aparece durante a geração é mantido; trava ocupada = recusa depois de 60 s sem mexer em nada; sem banco, `jwt` vazio é gerado de novo e os outros ficam; sem banco, cada um dos três segredos com 1 ou 63 caracteres, fora de `0-9a-f`, com byte NUL ou como link é recusado (código 1 e a mensagem, nenhum arquivo muda, o banco segue vazio), cada um ausente é gerado e o vazio também, sem tocar nos outros, e o volume do banco ilegível é recusado sem gerar nada (22 casos); senhas 0400, dono 1000, 64 hex, diferentes e mantidas; `db` saudável e sem a senha nas variáveis; o healthcheck do compose (lido do `config`) falha com senha errada e passa com a certa; esquema (2, 0, 1) e `usuario` (0); com o banco criado, cada um dos três segredos ausente, vazio, com 63 caracteres, fora de `0-9a-f`, com byte NUL ou como link é recusado (código 1 e a mensagem) sem mudar nenhum arquivo dos volumes, a contagem de tabelas, o início do MySQL nem a saúde do `db` (18 casos); a porta 38501 livre antes, o ouvinte em 127.0.0.1:38501 é o PID do container do jogo, parar o jogo fecha a porta e o novo ouvinte é o novo processo; jogo sem senha nas variáveis, sem o volume do root e como 1000; backup sem senha e conjunto publicado válido por `conjunto_publicado_valido` (com controle: a cópia com manifesto alterado é recusada); `migrar-arquivos --simular` pelo compose (0) com a senha fora da saída, das variáveis, dos argumentos e dos logs (a busca prova antes que encontraria a senha); `importar-dados` pelo compose: recusado sem a pasta do arquivo (nenhuma pasta criada), `conferir` (0) com o SHA-256 igual ao do `sha256sum`, `importar` recusado com o jogo ligado (1), `importar --substituir` com o jogo parado (0), banco igual ao arquivo por um novo `mysqldump`, container como o usuário `node` com a pasta só para leitura, senha do root fora da saída, das variáveis, dos argumentos e dos logs, e o jogo pronto de novo; recriar tudo mantém senhas e banco. Se o projeto não sobe, o teste para ali.

`VPS_COMPOSE_SMOKE_DESCARTAVEL=sim scripts/vps-compose-smoke-recusas.sh <imagem> <imagem-backup>` prova as recusas acima (29 pontos) com sentinelas de nome real: sem a autorização (ausente ou diferente de `sim`), `COMPOSE_PROJECT_NAME` (com valor ou vazia), `COMPOSE_FILE`, trava ocupada, volume `truco-meu-galo_dadosdb` e `truco-meu-galo-banco_*` com uma marca, volume só com o rótulo do projeto, container de cada projeto por rótulo e só por nome, portas 38501 e 38502 ocupadas, `DOCKER_HOST` e contexto remotos, `docker ps`, `docker volume ls` e `ss` falhando, e a trava herdada que não é a trava. Cada caso exige código 2 e a mensagem, a sentinela intacta e nenhum container ou volume da máquina e nenhuma tag nova. Ele mesmo só roda em máquina descartável, com as mesmas checagens prévias (autorização, variáveis, Docker local, trava, consultas que falham, projetos e portas; também provadas nele: Docker remoto, consultas falhando, `ss` falhando, outra execução ao mesmo tempo e trava herdada falsa); segura a trava a execução inteira e a passa aos testes filhos; cada sentinela leva o rótulo desta execução e só o que tem o rótulo é marcado ou apagado (um volume que já existia com o nome da sentinela não é tomado nem apagado).

O CI roda os dois testes do compose a cada PR (primeiro as recusas), e antes deles confere `docker compose config` nos dois arquivos.

Rollback: voltar o DNS para a Manus (ela continua intacta até o Will desligar).
