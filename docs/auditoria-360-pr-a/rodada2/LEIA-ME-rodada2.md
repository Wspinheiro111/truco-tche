# PR #71, rodada 2 (reauditoria 8,4/10)
Base de comparação: HEAD da rodada 1 = `40e30393891e0a1ecb48ab133226978eaa3c58f9`. Arquitetura aprovada mantida (intenção persistida, índices únicos, exclusão transacional, validação de pacotes, FKs em CASCADE inalteradas, histórico financeiro preservado). MySQL 8 real; Mercado Pago SIMULADO (SDK falso, código real de `mercadopago.ts`). Nenhum pagamento real, nenhum merge, nenhuma publicação.

## Matriz de fechamento
| Achado | Correção | Teste (server/pilasRodada2.mysql.test.ts, salvo indicação) |
|---|---|---|
| P1-071-01 referência fabricada | `getPaymentStatus` devolve a `external_reference` REAL (ou null); busca devolve todos os resultados; conciliação exige referência exata, consulta por id e confere id, valor e moeda; 2+ pagamentos ou divergência = revisão do admin, nunca crédito | referência B/ausente/dois pagamentos/valor e moeda divergentes |
| P1-071-02 Pix sem QR após webhook antecipado | `completePixPaymentData` completa só campos vazios do pagamento já ligado (COALESCE), sem tocar no estado financeiro; `createPixPayment` recupera QR do MP quando falta | webhook antes da resposta; recuperação do QR por conciliação e por novo pedido |
| P2-071-01 pseudonimização | `deleteUserById` pseudonimiza nome em salas, jogos ativos, partidas, torneios online, mesas presenciais, testes de regras e chaves de torneio (JSON); apaga chat e jobs de senha do e-mail antigo; texto da tela diz "desativada com dados removidos ou substituídos"; resultados de outros jogadores não são apagados | todas as tabelas |
| P2-071-02 requisição velha | `assertAccountActiveInTx` (conta ativa + sessionVersion) dentro da transação de criar intenção e de comprar na loja; remoção deixa de ser concorrente (trava S/X na linha do usuário) | sessão antiga, corrida com a trava, loja, pagamento anterior continua conciliável |
| P2-071-03 corpo congelado | descrição e e-mail do pagador gravados na intenção (`requestDescription`, `payerEmail`) e reutilizados; `payerEmail` zerado quando o pagamento é ligado e na exclusão da conta; sem resposta, tenta recuperar antes de criar outro | corpo idêntico no retry |
| P2-071-04 migração | SQL 0028 (colunas + `UPDATE` que só adota pendente legado inequívoco + verificações + rollback); código reaproveita pendente legado sem `openSlot` | migração de pendentes antigos (executa o UPDATE real do .sql) |
| P2-071-05 fila | `nextReconcileAt`/`reconcileAttempts` com backoff 10 min·2^n (teto 6 h), todo item verificado é reagendado; busca vazia NÃO prova ausência de cobrança | >100 intenções antigas; sem resposta volta depois |
| P2-071-06 já identificados | tipos `orphan`, `linked-pending`, `credited-recent` (30 d): aprovado sem crédito, estorno perdido, dois pagamentos por intenção; divergências em `needsReview`/`reviewNote` (`adminPixDivergences`) | aprovação sem crédito local; estorno sem webhook; divergência registrada |
| P2-071-07 UI/API | `creditedNow` (estado atual) separado de `credited` (histórico); aviso de divergência com precedência e já na checagem de 5 s; fechar o modal cancela o temporizador; resposta atrasada de outra compra/conta é descartada | `server/pixClientPolling.test.ts` (8) e MySQL (credited x creditedNow, aprovado x rejeitado) |
| P2-071-08 dedup do webhook | só avisos LIQUIDADOS (creditado, já creditado, estornado, encerrado) entram na memória; ignorado/desconhecido/divergente/não-pagamento são reprocessáveis | `pixWebhook.test.ts` e MySQL (ignorado e depois legítimo) |
| P3-071-01 contadores | resumo vem do resultado persistido: `{checked, attached, credited, refunded, notFound, divergent, failed}` | testes de conciliação |
| P3-071-02 limites do dedup | memória limitada (já existia) + coalescência de avisos idênticos simultâneos (uma consulta ao MP); documentado: com várias instâncias a deduplicação é por instância, a segurança vem da idempotência no banco | pixWebhook.test.ts |
| P3-071-03 janela de 15 d | MANTIDA (retries do MP vão a ~14 d); avisos perdidos/estornos são recuperados pela conciliação (30 d), não por janela maior | conciliação de estorno |
| P3-071-04 integridade | CHECKs opcionais com consultas de verificação prévia na seção F do SQL 0028 | SQL 0028 |
| P3-071-05 procedimento | seções A–F do 0028: aplicar, verificar, rollback e roteiro de publicação (uma instância por vez, sem instâncias antigas concorrentes) | SQL 0028 |
| P3-071-06 precisão da expiração | investigado: NÃO é defeito (gravado e enviado com precisão de segundos; teste passa também no HEAD antigo). Fixado `setMilliseconds(0)` | teste de precisão |

## Resultados
- Reprodução no HEAD 40e3039 (antes de corrigir): 23 falham, 11 passam (controles/não-defeitos). Log: reproducao-no-40e3039.log.
- Depois: tsc ok; build ok; suíte completa 160 arquivos: 3363 passam, 13 pulados, 0 falhas (suite-completa.log; env JWT_SECRET/VAPID_PUBLIC_KEY/MYSQL_IT_DATABASE_URL). Novos: 34 MySQL, 8 de cliente, 2 de webhook. Repetição 5x das suítes financeiras: 131/131 em todas (repeticao-5x.log).
- 7 mutações detectadas (controles-negativos.md).
- Ajustes em testes antigos: reconciliação de órfãos migrada para a API nova com os mesmos cenários e novas asserções (reagendamento); shopCatalog agora espera o 5º argumento `sessionVersion`; censo de temporizadores do cliente atualizado com justificativa (nenhuma regra de jogo tocada).

## Aprovação de código x homologação comercial do Mercado Pago
NÃO executado aqui (depende de credenciais/ambientes): MP real ou sandbox; mesma chave de idempotência com corpo diferente; formato real da busca por `external_reference`; entrega real de webhook e reenvios; TiDB da Manus; navegador/PWA no aparelho; carga. A lista de 17 itens de homologação do GPT continua para o Will/Manus, em sandbox, antes do lançamento comercial.

## Para publicar (Manus), só depois de GPT e do Will
1. SQL `0027_pix_intencao_idempotente.sql`, depois `0028_pix_rodada2_conciliacao.sql` (seções A, B, C, D nesta ordem; E é rollback; F opcional).
2. Uma instância por vez; sem instâncias antigas rodando junto.
3. Depois: chamar a conciliação do admin (`adminReconcilePix`) e olhar `adminPixDivergences`.
