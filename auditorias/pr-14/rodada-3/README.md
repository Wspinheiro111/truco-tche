# PR #14, rodada 3: evidências

Mesmo script (`scripts/e2e-fluxos-segundo-pr.cjs`) rodado nas duas revisões, com o mesmo banco local.

- `head.log`: código desta rodada. 59 de 59.
- `prev-0d70cca.log`: SHA auditado na rodada 2. 47 de 59. As 12 falhas são todas dos três achados da rodada 2:
  - P1-14-06 (4): socket da aba 1 continua como A depois do login real de B na aba 2; sala criada em nome de A; depois do logout real, a aba 1 segue autenticada e cria sala.
  - P2-14-01 (3): resposta retida de A grava rodadas de A na chave de B (id e dona de B, nomes de A); o timer leva a tela para a chave; o título digitado fica para a próxima conta.
  - P2-14-05 (5): o resultado atrasado de A libera a mesa B na sala de espera e na partida iniciada, abre o resultado e o aviso de A por cima de B, e B não recebe o próprio fim.
