# PR #14, rodada 4: evidências

Mesmo script (`scripts/e2e-fluxos-segundo-pr.cjs`) rodado nas duas revisões, com o mesmo banco local.

- `head.log`: código desta rodada. 66 de 66.
- `prev-a5002e3.log`: SHA auditado na rodada 3. 59 de 66. As 7 falhas são todas dos dois achados da rodada 3:
  - P2-14-05 (6): com a partida B iniciada, o aviso de A entregue após 16 s, ou dentro do prazo com a sincronização respondendo erro, libera B e abre o resultado de A. Quando B termina, o jogador fica com a derrota de A em vez da vitória de B.
  - P3 (1): o logout com o rascunho da chave mantém o título digitado.
