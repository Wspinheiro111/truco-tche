# Controles negativos (mutações) — rodada 2
Cada linha: uma proteção removida à mão no código novo, e o teste que passou a falhar. Código restaurado depois de cada uma (cmp com a cópia).
| # | Mutação | Resultado |
|---|---|---|
| M1 | webhook lembra todo aviso (não só os liquidados) | 2 testes falham (pixWebhook "só lembra aviso liquidado"; MySQL "ignorada não cala a legítima") |
| M2 | webhook sem coalescência de avisos simultâneos | 1 teste falha ("dois avisos idênticos simultâneos…") |
| M3 | `completePixPaymentData` não completa nada | 8 testes falham (QR do webhook antecipado, recuperação do QR, fila, etc.) |
| M4 | `openPixIntent` sem `assertAccountActiveInTx` | 2 testes falham (conta removida: sessão antiga e corrida com a trava) |
| M5 | `purchaseShopItem` sem `assertAccountActiveInTx` | 1 teste falha (compra na loja com contexto antigo) |
| M6 | conciliação não reagenda as intenções verificadas | 2 testes falham (>100 intenções antigas; busca vazia não é prova) |
| M7 | exclusão não pseudonimiza salas/jogos/torneios | 1 teste falha (pseudonimização em todas as tabelas) |
Cliente: `server/pixClientPolling.test.ts` carrega o trecho real do arquivo; no HEAD 40e3039 a função `pixStatusView` não existe, então o teste não carrega.
