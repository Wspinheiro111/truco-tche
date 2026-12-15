# Controles negativos (mutações) — rodada 3
Cada proteção removida à mão e o teste que passou a falhar (código restaurado e conferido com `cmp` depois de cada uma).
| # | Mutação | Resultado |
|---|---|---|
| N1 | `claimLegacyPendingPix` sem `assertAccountActiveInTx` | 2 falham (conta removida e sessão revogada com Pix legado) |
| N2 | adoção do legado sem trava (`FOR UPDATE`) e sem condição de status no UPDATE | 1 falha (aprovação concorrente com a adoção do openSlot) |
| N3 | chave de campeonato lida sem trava | 1 falha (atualização concorrente sobrescrita) |
| N4 | `flagStalePixIntents` não faz nada | 1 falha (intenção com mais de 30 dias some da revisão) |
| N5 | estorno sempre devolve `refunded` | 1 falha (recusado local + estorno externo) |
| N6 | ambiguidade/divergência/falha da busca seguem para a criação | 3 falham |
| N7 | limpeza do e-mail do pagador não faz nada | 2 falham |
Cliente: no código `3d4a28a` os 4 testes novos de `pixClientPolling.test.ts` falham (reproducao-no-3d4a28a.log).
