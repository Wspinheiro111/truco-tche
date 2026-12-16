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
  - Banco já criado (volume `dadosdb` não vazio, montado só para leitura) e algum segredo ausente ou inválido (válido = arquivo comum, não link, com exatamente 64 caracteres `0-9a-f`; inválido = vazio, curto, fora de `0-9a-f`, com byte NUL, link): **recusa** (código 1), nada é gerado nem alterado. Uma senha nova não abriria o MySQL existente; ver "Recuperar segredos".
  - Sem banco: gera só o que está ausente ou vazio (como antes), num arquivo temporário exclusivo (`mktemp`) na mesma pasta, e publica com `ln`, que nunca sobrescreve. Se um arquivo aparecer nesse meio tempo, fica o que apareceu ("apareceu durante a geração, mantido"). Arquivo não vazio nunca é trocado.
  - Com recusa, `db`, jogo e backup não sobem (dependem do `segredos` terminar com 0): o projeto fica parado, sem senha nova, até a recuperação.

## Recuperar segredos
Os segredos **não** entram no backup diário (o dump é só do banco `truco`, sem as senhas do MySQL, e o volume de backups nunca recebe os arquivos de segredo). Os comandos abaixo rodam no terminal da VPS (Hostinger, VPS, terminal do navegador), nunca pelo chat; nenhum deles mostra um segredo na tela. Nomes dos containers e volumes como na VPS (`truco-meu-galo-<serviço>-1`, `truco-meu-galo_<volume>`).

**Cópia cifrada (recomendada, logo depois da primeira subida).** O `openssl` pede a frase duas vezes, sem mostrar. Guarde a frase fora da VPS (gerenciador de senhas) e copie o arquivo `.enc` para fora da VPS; sem a frase ele não serve para nada.
```
docker run --rm -it -v truco-meu-galo_segredos-root:/r:ro -v truco-meu-galo_segredos-app:/a:ro -v /root/segredos-truco:/saida mysql:8.4 \
  sh -c 'umask 077; tar -C / -cf - r/mysql_root a/mysql_app a/jwt | openssl enc -aes-256-cbc -pbkdf2 -iter 600000 -salt -out /saida/segredos-$(date +%Y%m%d).tar.enc'
```
Para restaurar, com o projeto parado: ponha de lado o arquivo inválido (ver abaixo), restaure (só o que falta: `--skip-old-files` nunca sobrescreve) e suba de novo:
```
docker run --rm -it -v truco-meu-galo_segredos-root:/r -v truco-meu-galo_segredos-app:/a -v /root/segredos-truco:/entrada:ro mysql:8.4 \
  sh -c 'openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -in /entrada/segredos-AAAAMMDD.tar.enc | tar -C / -xpf - --skip-old-files r/mysql_root a/mysql_app a/jwt'
```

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
   Banco com os dados da Manus: restaurar o dump (com o usuário administrador) e rodar `run --rm usuario`, que só cria/atualiza o `truco_app`.
3. Subir o jogo e o backup (`compose.yml`).
4. Arquivos já guardados na Manus: ver abaixo.
5. Conferir `https://<domínio>/api/health` (200) e `/api/health/ready`; testar cadastro, login, partida 1x1 com dois aparelhos (WebSocket pelo Traefik; confirmar se `SOCKET_TRUST_FORWARDED_HEADERS=1` é mesmo necessário) e certificado.
6. DNS (HostGator) só depois de tudo isso, com janela combinada.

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

`VPS_COMPOSE_SMOKE_DESCARTAVEL=sim scripts/vps-compose-smoke.sh <imagem> <imagem-backup>` testa pelos **próprios arquivos compose**, com os nomes e as portas reais. É **destrutivo** e nunca roda na VPS. Seguro por construção (P2-075-02): antes de criar qualquer coisa recusa (código 2) sem `VPS_COMPOSE_SMOKE_DESCARTAVEL=sim`, com `COMPOSE_PROJECT_NAME` ou `COMPOSE_FILE` definidas (usa sempre `-p truco-meu-galo` e `-p truco-meu-galo-banco`), com outro teste destes rodando (trava `flock`), com qualquer container ou volume dos dois projetos (por nome ou rótulo) ou com as portas 38501/38502 ocupadas; só então instala a limpeza, que apaga apenas o que a execução criou (inclusive uma tag de imagem única por execução e os volumes anônimos do `/var/lib/mysql` montados pelos containers dela, que o `down -v` deixa depois de uma recriação); a saída fica numa pasta temporária exclusiva. Confere 76 pontos: os dois arquivos válidos; passos manuais recusados antes de existirem os segredos; dois geradores simultâneos em volumes vazios (um espera a trava; 3 gerados, 3 mantidos, nenhum sobrescrito); `jwt` válido que aparece durante a geração é mantido; trava ocupada = recusa depois de 60 s sem mexer em nada; sem banco, `jwt` vazio é gerado de novo e os outros ficam; senhas 0400, dono 1000, 64 hex, diferentes e mantidas; `db` saudável e sem a senha nas variáveis; o healthcheck do compose (lido do `config`) falha com senha errada e passa com a certa; esquema (2, 0, 1) e `usuario` (0); com o banco criado, cada um dos três segredos ausente, vazio, com 63 caracteres, fora de `0-9a-f`, com byte NUL ou como link é recusado (código 1 e a mensagem) sem mudar nenhum arquivo dos volumes, a contagem de tabelas, o início do MySQL nem a saúde do `db` (18 casos); a porta 38501 livre antes, o ouvinte em 127.0.0.1:38501 é o PID do container do jogo, parar o jogo fecha a porta e o novo ouvinte é o novo processo; jogo sem senha nas variáveis, sem o volume do root e como 1000; backup sem senha e conjunto publicado válido por `conjunto_publicado_valido` (com controle: a cópia com manifesto alterado é recusada); `migrar-arquivos --simular` pelo compose (0) com a senha fora da saída, das variáveis, dos argumentos e dos logs (a busca prova antes que encontraria a senha); recriar tudo mantém senhas e banco. Se o projeto não sobe, o teste para ali.

`VPS_COMPOSE_SMOKE_DESCARTAVEL=sim scripts/vps-compose-smoke-recusas.sh <imagem> <imagem-backup>` prova as recusas acima (13 pontos) com sentinelas de nome real: sem a autorização (ausente ou diferente de `sim`), `COMPOSE_PROJECT_NAME` (com valor ou vazia), `COMPOSE_FILE`, trava ocupada, volume `truco-meu-galo_dadosdb` e `truco-meu-galo-banco_*` com uma marca, volume só com o rótulo do projeto, container de cada projeto, portas 38501 e 38502 ocupadas. Cada caso exige código 2 e a mensagem, a sentinela intacta e nenhum container, volume ou tag nova. Ele mesmo só roda em máquina descartável e apaga só as sentinelas que criou.

O CI roda os dois a cada PR (primeiro as recusas), e antes deles confere `docker compose config` nos dois arquivos.

Rollback: voltar o DNS para a Manus (ela continua intacta até o Will desligar).
