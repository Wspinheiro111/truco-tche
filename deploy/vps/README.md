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
- `DATABASE_SSL=off`: só aceito quando o host do MySQL é loopback (127.0.0.1, localhost, ::1); qualquer outro host derruba a subida. Sem a variável, o SSL de antes continua (Manus/TiDB).
- `STORAGE_DIR=/dados/arquivos`: certificado do campeão e mídia de patrocinador ficam no disco (volume `arquivos`) e continuam saindo por `/manus-storage/<chave>`, com a mesma conferência de sessão. Links simbólicos, `..` e caminhos fora da raiz são recusados (teste em `server/storageLocal.test.ts`).
- Login: e-mail e senha. O Google passa pelo OAuth da Manus e fica de fora por enquanto.

## Ordem (cada passo só com o OK do Will)
1. Subir só o MySQL do `compose.yml`.
2. Banco novo: `docker compose -f criar-esquema.compose.yml run --rm esquema` com `INICIALIZAR_BANCO_VAZIO=sim`. O script **recusa** (código 1) se o banco já tiver tabela, cria as tabelas e o usuário `truco_app`.
   Banco com os dados da Manus: restaurar o dump (com o usuário administrador) e rodar `run --rm usuario`, que só cria/atualiza o `truco_app`.
3. Subir o jogo e o backup (`compose.yml`).
4. Arquivos já guardados na Manus: ver abaixo.
5. Conferir `https://<domínio>/api/health` (200) e `/api/health/ready`; testar cadastro, login, partida 1x1 com dois aparelhos (WebSocket pelo Traefik; confirmar se `SOCKET_TRUST_FORWARDED_HEADERS=1` é mesmo necessário) e certificado.
6. DNS (HostGator) só depois de tudo isso, com janela combinada.

## Arquivos que estão na armazenagem da Manus
`node dist/scripts/migrar-arquivos-manus.mjs --origem https://<domínio-da-manus> --simular` lista o que seria copiado e não grava nada. Sem `--simular` copia para `STORAGE_DIR`, confere tamanho e SHA-256 de cada arquivo e é repetível (o que já existe é contado como `ja_existe`). Chaves vêm de `client/public`, de `championCertificateKey` e de `sponsors.mediaUrl`. Qualquer falha termina com código 1 e lista os órfãos.
- Só lê da Manus (GET). Certificados privados exigem as credenciais do Forge (`BUILT_IN_FORGE_API_URL/KEY`) passadas apenas por ambiente, nunca gravadas; sem elas são listados como `pulado`.
- `--reescrever-patrocinadores` ajusta o `mediaUrl` dos patrocinadores para a chave local; use só depois do `--simular`.

## Backup
- O serviço `backup` faz `mysqldump` + `tar` dos arquivos uma vez por dia no volume `backups` (14 dias, no mínimo 3 mantidos). Com falha, não publica o arquivo novo e não apaga os antigos.
- Cada dump é validado (`gzip -t`, linha final `Dump completed`, presença de `CREATE TABLE`) e o tar é lido por inteiro antes de entrar.
- `backup/restaurar-teste.sh` restaura o último backup em um MySQL **descartável** (recusa a porta 38502) e confere a contagem de tabelas e o conteúdo do tar. Rode antes da virada e depois periodicamente.
- Copiar os backups para fora da VPS é passo à parte, ainda sem destino.

## Teste da imagem
`scripts/vps-smoke.sh <imagem> <imagem-backup>` sobe um MySQL descartável em portas de teste e confere: esquema recusado sem a variável e em banco com tabelas, usuário sem CREATE/DROP, health, escuta só em 127.0.0.1, porta ocupada derruba o processo, modo Manus preservado, `/manus-storage/` com recusa de link simbólico e de certificado sem sessão, backup válido, backup com senha errada que não publica nada e restauração. O CI roda isso a cada PR.

Rollback: voltar o DNS para a Manus (ela continua intacta até o Will desligar).
