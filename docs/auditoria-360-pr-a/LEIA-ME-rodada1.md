# PR A, auditoria 360° (segurança e integridade financeira)

SHA inicial (baseline da auditoria e HEAD da main no início): b36a72262467be038963726d8d1e242138b3b9ea
SHA final: ver o PR (ramo claude/project-thread-ugpafo). MySQL 8 em Docker, API do Mercado Pago simulada (nenhum pagamento real).

## Matriz de achados
| Achado | Classificação | Evidência no b36a722 | Correção |
|---|---|---|---|
| P1-001 exclusão de conta | Confirmado: cascata apaga Pix, extrato, saldo e compras; exclusão em passos soltos (falha deixa conta pela metade) | logs/01 (5 falhas) | Transação única com a conta travada; com histórico financeiro, anonimiza (sem e-mail, senha, telefone, login, sessões) e conserva o financeiro; sem histórico, apaga |
| P2-002 Pix sem idempotência | Confirmado: clique duplo e nova tentativa após resposta perdida criam 2 pagamentos | logs/01 (2 falhas) | Intenção gravada antes; `intentKey` estável como chave de idempotência e `external_reference`; um Pix aberto por jogador e pacote (índice único); conciliação de órfãos |
| P2-003 pacotes | Confirmado: edição aceita negativo/fracionário; textos longos viram erro 500 | logs/01 (19 falhas) | Schemas compartilhados (inteiros, tetos, tamanhos); CHECKs opcionais no SQL manual |
| P2-009 consulta de Pix | Confirmado: divergência de valor/moeda devolve "approved" (a tela diria "Pilas creditadas" sem crédito) | logs/01 (3 falhas) | Resposta é o estado gravado, com `externalStatus`, `credited` e `needsReconciliation` |
| P3-017 webhook | Parcialmente confirmado: sem validade temporal e sem tratamento de reenvio; o crédito já era idempotente | logs/01b (4 falhas) | Janela de 15 dias (reenvios do MP vão até ~14 dias), futuro > 10 min recusado, repetição do mesmo aviso não consulta o MP de novo |

## Resultados
- tsc: ok. Build: ok. Suíte completa com MySQL real: baseline 155 arquivos, 3248 passam, 13 pulados; correção 158 arquivos, 3320 passam, 13 pulados, 0 falhas.
- Novos: 35 + 23 testes MySQL (pilasFase0, pilasIntegridade), 29 do webhook, 6 dos schemas. Repetição 10x: 87/87 em todas as voltas (logs/08).
- Mutações (logs/06): 9 proteções removidas uma a uma, todas detectadas por teste.
- Controles negativos: Pix alheio, referência externa divergente, valor/moeda divergentes, referência desconhecida, não administrador, id e valores inválidos.

## Não executado
- Mercado Pago real (nem sandbox): a API foi simulada. O comportamento da mesma chave de idempotência com corpo diferente e a busca por `external_reference` precisam de homologação com credencial de teste.
- E2E de navegador: só o aviso novo da tela do Pix e o toast do administrador mudaram (texto); não há teste de navegador para eles.
- TiDB (produção na Manus): só MySQL 8. Os `ALTER` do SQL manual devem ser conferidos lá.
- Carga e queda do banco no meio do crédito (já havia transação; sem teste novo de queda).

## Para publicar (Manus)
1. Aplicar `drizzle/manual/0027_pix_intencao_idempotente.sql` ANTES de publicar (código novo lê e grava `intentKey` e `openSlot`).
2. Opcional: variável `MERCADO_PAGO_WEBHOOK_MAX_AGE_SECONDS` (padrão 15 dias).
3. CHECKs de pacote: bloco opcional comentado no mesmo SQL.
