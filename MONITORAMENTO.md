# Monitoramento do servidor (rotas de saúde)

Três rotas, cada uma com uma finalidade (P3-003, rodadas 2 e 3 da auditoria de segurança).

| Rota | Pergunta que responde | Código HTTP | Corpo | Quem pode ver |
|---|---|---|---|---|
| `GET /api/health` | O processo está de pé? (vivacidade) | sempre 200 enquanto o processo responde | `{ status: "ok" \| "degraded", database, timestamp }` | qualquer um |
| `GET /api/health/ready` | O serviço consegue atender agora? Banco respondendo? (prontidão) | 200 se o banco responde; 503 se não | `{ ready, database, timestamp }` | qualquer um |
| `GET /api/health/details` | Métricas de operação: tempo no ar, memória, filas por sala | 200; 401 sem login; 403 sem ser administrador | status, banco, uptime, memória, filas | só administrador |

## O que configurar no monitor

- **Para saber se o jogo está funcionando (alerta de "fora do ar"), use `/api/health/ready` e alerte quando a resposta não for 200.** É a única rota que muda o código HTTP quando o banco cai.
- `/api/health` responde 200 mesmo com o banco fora do ar, de propósito: serve para reiniciar o processo só quando ele travou (vivacidade). Um monitor que olha só o código HTTP de `/api/health` **não** percebe o banco caído. Se o monitor puder ler o corpo, `status: "degraded"` também indica problema.
- Em produção sem `DATABASE_URL`, `/api/health` diz `degraded` e `/api/health/ready` responde 503.
- `/api/health/details` exige sessão de administrador; não aponte monitor externo para ela.
- Até a rodada 2, `/api/health` trazia tempo no ar, memória e filas. Quem lia esses campos deve passar para `/api/health/details` (com login de administrador).

## Conferência

- Neste repositório não há nenhuma configuração de monitor, checagem de contêiner ou script que chame `/api/health` (procurado em todo o código, fora testes). O monitor, se existir, está na plataforma (Manus) e precisa ser conferido lá.
- Comportamento coberto por teste: `server/healthCheck.test.ts` (banco fora: `/api/health` diz degraded e `/api/health/ready` dá 503) e `server/healthCheckRodada2.test.ts` (consulta única com cache, produção sem banco, rota de detalhes só para administrador).
