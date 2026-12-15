# Truco Meu Galo na VPS Hostinger

Arquivos: `compose.yml` (jogo + MySQL + backup diário), `criar-esquema.compose.yml` (cria as tabelas em banco vazio).
A imagem vem de `.github/workflows/imagem-vps.yml` (GitHub Container Registry, tag `sha-<commit>`).

## Variáveis (preencher no servidor; nunca no repositório nem no chat)
| Variável | Valor |
|---|---|
| `IMAGEM_TAG` | `sha-<commit completo>` da main publicada |
| `TRUCO_HOST` | domínio sem `https://`, ex.: `teste.trucomeugalo.com.br` (depois `www.trucomeugalo.com.br`) |
| `MYSQL_ROOT_PASSWORD`, `MYSQL_PASSWORD`, `JWT_SECRET` | segredos novos e longos, gerados no servidor |
| `RESEND_API_KEY`, `EMAIL_FROM` | e-mail de cadastro (domínio do remetente verificado no Resend) |
| `LEGAL_CONTROLLER_NAME`, `LEGAL_CONTACT_EMAIL` | os mesmos da Manus |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` | os mesmos da Manus (senão as assinaturas de notificação já feitas deixam de valer) |

## Sem Manus
- `STORAGE_DIR=/dados/arquivos`: certificado do campeão e mídia de patrocinador ficam no disco (volume `arquivos`) e continuam saindo por `/manus-storage/<chave>`, com a mesma conferência de sessão.
- `DATABASE_SSL=off`: só porque o MySQL está na própria VPS (127.0.0.1). Sem a variável, o SSL de antes continua (Manus/TiDB).
- Login: e-mail e senha. O Google passa pelo OAuth da Manus e fica de fora por enquanto.

## Ordem
1. Banco vazio: subir `compose.yml`, depois rodar `criar-esquema.compose.yml` uma vez. Ou restaurar o dump da Manus (traz as tabelas).
2. Conferir `https://<domínio>/api/health` (200) e `/api/health/ready`.
3. Testar cadastro, login, partida 1x1 com dois aparelhos (WebSocket pelo Traefik) e certificado.
4. Backup: o serviço `backup` grava um dump por dia no volume `backups` (guarda 14). Copiar para fora da VPS é passo à parte.

Rollback: voltar o DNS para a Manus (ela continua intacta até o Will desligar).
