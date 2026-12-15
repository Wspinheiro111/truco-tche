# PR #71, rodada 3 (reauditoria 9,0/10: 0 P1, 5 P2, 3 P3)
Base incremental: `3d4a28ad76667ef78bd4ff9fd4bdb297ba909867`. MySQL 8 real; Mercado Pago simulado. Sem merge, deploy ou pagamento real. P1-071-01/02 não foram reabertos.

## Matriz de encerramento
| Achado | Correção (server/db.ts salvo indicação) | Testes (server/pilasRodada2.mysql.test.ts, bloco R2-xx) |
|---|---|---|
| R2-01 Pix legado | `claimLegacyPendingPix` agora é uma transação: confere conta ativa e `sessionVersion`, trava a linha (`FOR UPDATE`), só adota se continua `pending`, sem `openSlot` e sem `intentKey` (UPDATE condicional com `affectedRows === 1`) e devolve a linha gravada | conta removida; sessão revogada (+ controle da sessão atual); aprovação concorrente com a adoção |
| R2-02 pseudonimização | (A) `scrubRemovedAccountPayerEmails`: limpeza idempotente, roda após a exclusão e a cada conciliação (recupera queda entre as duas); (B) chat e pseudonimização valem também na exclusão física (`pseudonymizeUserRecords`); (C) chaves de campeonato lidas com `FOR UPDATE` | queda entre desativação e limpeza (+ controle de conta ativa); exclusão física; chave de campeonato atualizada durante a exclusão |
| R2-03 conciliação | `flagStalePixIntents`: sem resolução há mais de 30 dias vai para `needsReview`; nova fila `inconsistent` (aprovado sem crédito; recusado/cancelado que o MP contradiz); `refunded`/`closed` só se o registro ficou assim de fato, senão `blocked-state` + anotação (e o webhook não dá o aviso por liquidado) | >30 dias; aprovado sem crédito e recusado local x aprovado fora; estorno tardio (>30 d); estorno em recusado; recusa em creditado |
| R2-04 recuperação ambígua | `recoverOrphanIntent` devolve `recovered`/`not-found`/`divergent`/`ambiguous`/`temporary-failure` (server/pixReconcile.ts); a rota (server/pilasRouter.ts) só cria com `not-found`; o resto responde CONFLICT, preserva intenção e chave | dois pagamentos; referência divergente; falha da busca (+ controle de busca vazia usa a MESMA chave); os cinco resultados |
| R2-05 polling | arquivo `game-runtime.js` do cliente: uma consulta por vez, numeração `_pixCheckSeq`, parar a rodada invalida respostas pendentes, identidade ausente (logout) = mudança de identidade | `server/pixClientPolling.test.ts`: consultas sobrepostas; resposta após fim da rodada; logout; identidade ausente |
| P3-R2-01 contadores | `applyPixPaymentUpdate` devolve `changed`; a conciliação só conta estorno quando esta execução gravou | contadores |
| P3-R2-02 rollback do 0028 | seção E reescrita: rollback normal é só do código; remoção de colunas só com 3 pré-condições (consultas) e cópia de segurança | (procedimento) |
| P3-R2-03 operação periódica | `docs/pix-conciliacao-operacao.md`: frequência, quem aciona, monitoramento, alerta, resolução, limites; `escalated` no resumo | — |

## Evidências
- Reprodução contra `3d4a28a`: 20 dos 62 testes (novos e do cliente) falham, cobrindo os 12 cenários pedidos (rodada3/reproducao-no-3d4a28a.log).
- Depois: tsc ok; build ok; suíte completa 160 arquivos, 3384 passam, 13 pulados, 0 falhas; repetição 5x das suítes financeiras 151/151; 7 mutações detectadas (controles-negativos.md).
- Testes antigos ajustados (sem esconder falha): `pilasFase0`/`pilasIntegridade` passaram a simular também a BUSCA por referência no Mercado Pago falso (antes a busca falhava e a criação seguia; agora falha de busca não cria Pix); o resumo da conciliação ganhou `escalated`.

## Limitações declaradas
Mercado Pago real/sandbox, entrega real de webhook e reenvios, TiDB, navegador e PWA, carga e agendador periódico real continuam por homologar (homologação comercial, separada da aprovação de código). O e-mail do pagador pode ficar guardado entre a desativação e a próxima conciliação se o servidor cair nesse intervalo (janela limitada pela periodicidade do runbook). Uma gravação concorrente do campeonato que lê ANTES de a exclusão travar e grava DEPOIS (sem trava) pode reintroduzir o nome; a rotina de torneio não foi alterada neste PR.
