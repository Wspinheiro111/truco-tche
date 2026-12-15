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
- **Sucesso (código 0) só com zero falhas e zero pulados.** Pulado (ex.: certificado sem credencial da origem, chave fora das regras) também termina com código 1, a menos que se passe `--aceitar-pulados` de propósito.
- Arquivo que já existe na VPS só conta como `ja_existe` se o conteúdo é mesmo do tipo da extensão (PNG, JPEG, WebP, GIF, PDF, MP4, WebM) e, fora da simulação, tem o mesmo tamanho e SHA-256 da origem. Vazio, truncado, HTML ou diferente = falha. `--substituir-invalidos` troca esses por uma cópia nova (gravação atômica).
- O que é baixado também precisa ser do tipo da extensão; página de erro ou arquivo vazio nunca é gravado.
- Só lê da Manus (GET). Certificados privados exigem as credenciais do Forge (`BUILT_IN_FORGE_API_URL/KEY`) passadas apenas por ambiente, nunca gravadas.
- `--reescrever-patrocinadores` ajusta o `mediaUrl` dos patrocinadores para a chave local. Só roda: fora de `--simular`; com `DATABASE_URL` em loopback (banco da VPS, nunca o da Manus); com `MIGRACAO_BANCO_DESTINO=<host>:<porta>/<banco>` repetindo exatamente o destino; e com a cópia completa (zero falhas e pulados). As atualizações vão numa transação só.

## Backup
- O serviço `backup` faz `mysqldump` + `tar` dos arquivos uma vez por dia no volume `backups` (14 dias, no mínimo 3 mantidos).
- Banco e arquivos são um **conjunto**: os dois são gerados em temporários e validados (`gzip -t`, linha final `Dump completed`, `CREATE TABLE` contado lendo o dump inteiro, `tar -tzf`); só então o tar é publicado e, por último, o dump. Se qualquer passo falhar, nada novo é publicado e nenhum backup antigo é apagado. Um `truco-<data>.sql.gz` sem o `arquivos-<data>.tar.gz` da mesma data não acontece.
- `FILES_DIR` ausente é **erro** (código 1), não aviso.
- `backup/restaurar-teste.sh` restaura um conjunto num MySQL de teste e confere a contagem de tabelas e o conteúdo do tar. Ele **nunca apaga** nada e recusa (código 2) se: o host não for loopback; a porta for 38502 ou 3306; `RESTAURAR_EM_BANCO_DESCARTAVEL` não repetir a porta; ou o servidor já tiver qualquer banco além dos de sistema. Exemplo: `RESTAURAR_EM_BANCO_DESCARTAVEL=48503 MYSQL_PORT=48503 restaurar-teste.sh truco-X.sql.gz arquivos-X.tar.gz <tabelas>`. Rode antes da virada e depois periodicamente.
- Copiar os backups para fora da VPS é passo à parte, ainda sem destino.

## Teste da imagem
`scripts/vps-smoke.sh <imagem> <imagem-backup>` sobe um MySQL descartável em portas de teste (48xxx) e confere 25 pontos, entre eles: esquema recusado sem a variável e em banco com tabelas; duas inicializações simultâneas (só uma vence); usuário sem CREATE/DROP; health; escuta só em 127.0.0.1; porta ocupada derruba o processo; modo Manus preservado; SSL off com host remoto (503); `/manus-storage/` com recusa de link simbólico e de certificado sem sessão; backup de dump grande (150 mil linhas); backup com senha errada, sem `FILES_DIR` e com tar falhando (nada publicado em nenhum dos três); restauração recusada em porta de produção, sem confirmação e em servidor com dados; restauração em servidor vazio. Cada teste negativo exige o código de saída E a mensagem esperados. O CI roda isso a cada PR.

Rollback: voltar o DNS para a Manus (ela continua intacta até o Will desligar).
