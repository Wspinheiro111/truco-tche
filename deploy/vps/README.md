# Truco Meu Galo na VPS Hostinger

Nada daqui roda sozinho nem mexe na produção da Manus. Tudo o que é novo só liga com variável de ambiente; sem elas o jogo se comporta como na Manus.

Arquivos: `compose.yml` (jogo + MySQL + backup), `criar-esquema.compose.yml` (passos manuais do banco), `backup/` (imagem do backup e teste de restauração).
As imagens vêm de `.github/workflows/imagem-vps.yml` (GitHub Container Registry, tag `sha-<commit>`; só a main publica). Os dois pacotes (`truco-tche` e `truco-tche-backup`) precisam estar públicos para a Hostinger puxar.

## Variáveis (preencher no servidor; nunca no repositório nem no chat)
Senhas do MySQL: só letras e números, 24 ou mais (`openssl rand -hex 24`). O script recusa outro formato.

| Variável | Valor |
|---|---|
| `IMAGEM_TAG` | `sha-<commit completo>` da main publicada |
| `TRUCO_HOST` | domínio sem `https://`, ex.: `teste.trucomeugalo.com.br` |
| `MYSQL_ROOT_PASSWORD` | senha do administrador do MySQL (usada só nos passos manuais e no backup) |
| `MYSQL_APP_PASSWORD` | senha do usuário `truco_app` (só SELECT/INSERT/UPDATE/DELETE) que o jogo usa |
| `JWT_SECRET` | segredo novo e longo |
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
1. Subir só o MySQL do `compose.yml`.
2. Banco novo: `docker compose -f criar-esquema.compose.yml run --rm esquema` com `INICIALIZAR_BANCO_VAZIO=sim`. O script pega um bloqueio do MySQL (`GET_LOCK('truco_esquema_<banco>')`) e o mantém até o fim; uma segunda execução ao mesmo tempo é recusada ("já está em andamento"). Com o bloqueio, confere de novo que o banco está vazio (**recusa**, código 1, se tiver tabela), cria as tabelas e o usuário `truco_app`.
   Banco com os dados da Manus: restaurar o dump (com o usuário administrador) e rodar `run --rm usuario`, que só cria/atualiza o `truco_app`.
3. Subir o jogo e o backup (`compose.yml`).
4. Arquivos já guardados na Manus: ver abaixo.
5. Conferir `https://<domínio>/api/health` (200) e `/api/health/ready`; testar cadastro, login, partida 1x1 com dois aparelhos (WebSocket pelo Traefik; confirmar se `SOCKET_TRUST_FORWARDED_HEADERS=1` é mesmo necessário) e certificado.
6. DNS (HostGator) só depois de tudo isso, com janela combinada.

## Arquivos que estão na armazenagem da Manus
`node dist/scripts/migrar-arquivos-manus.mjs --origem https://<domínio-da-manus> --simular` lista o que seria copiado e não grava nada nem baixa nada. Sem `--simular` copia para `STORAGE_DIR`, confere tamanho e SHA-256 de cada arquivo e é repetível. Chaves vêm de `client/public`, de `championCertificateKey` e de `sponsors.mediaUrl`.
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

Rollback: voltar o DNS para a Manus (ela continua intacta até o Will desligar).
