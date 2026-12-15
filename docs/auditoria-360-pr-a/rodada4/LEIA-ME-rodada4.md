# PR A — rodada 4 (escopo exclusivo: P2-071-R3-01 e P2-071-R3-02)

Base reproduzida: `9dc93e02e3571ae1693914ed84419f982b790bd8`. Nada de P1-071-01/02, R2-01/04/05 ou dos P3 foi reaberto.

## Matriz de fechamento

| Achado | Causa | Correção | Arquivos | Prova |
|---|---|---|---|---|
| P2-071-R3-01 | `updateTournamentProgress` gravava o JSON recebido (carregado antes da exclusão) e podia trazer de volta o nome original | novo `redactRemovedPlayersInBracket(tx, json)` em `server/db.ts`: dentro da mesma transação, acha os ids de jogador no JSON, consulta quais contas já estão `removida` e repõe o nome pseudonimizado. Usado em `server/tournamentDb.ts` (`updateTournamentProgress`) e nas 3 gravações de `tournamentBracketApplier` (`server/socketServer.ts`). Resultados, placares, regras e classificação não mudam. | `server/db.ts`, `server/tournamentDb.ts`, `server/socketServer.ts` | `server/pilasRodada2.mysql.test.ts`, bloco "R3-01" (2 testes, MySQL real) |
| P2-071-R3-02 | pagamento aprovado e creditado saía da conciliação aos 30 dias; estorno sem webhook depois disso nunca era visto | nova fila `credited-historic` (`server/db.ts`, `server/pixReconcile.ts`): pagamentos creditados com mais de 30 e até 365 dias são reconferidos a cada 7 dias, em lotes de até 100. O débito do estorno continua passando pelo mesmo caminho idempotente (uma só vez). A política de saldo negativo não mudou. | `server/db.ts`, `server/pixReconcile.ts`, `docs/pix-conciliacao-operacao.md` | bloco "R3-02" (3 testes): crédito de 40 dias + estorno no Mercado Pago simulado sem webhook → 1 débito e 1 transação `refund`, repetição não duplica; espaçamento de 7 dias; acima de 365 dias sai da fila automática |

## Validação (head local antes do commit; SHA completo no PR)

- Reprodução em `9dc93e0`: 4 testes falham, 51 passam (`reproducao-no-9dc93e0.log`).
- Com a correção: `server/pilasRodada2.mysql.test.ts` 55/55.
- `tsc --noEmit` limpo (`tsc.log`); `pnpm run build` ok (`build.log`).
- Suíte completa: 160 arquivos passam, 1 pulado; 3389 testes passam, 13 pulados, 0 falhas (`suite-completa.log`).
- Suítes financeiras + campeonato ×5: 172/172 em todas as 5 rodadas (`repeticao-5x.log`).
- Controles negativos N8–N10: `controles-negativos.md`.

## Limites declarados

- O caminho do Socket.IO (`tournamentBracketApplier`) usa o mesmo helper, mas não tem teste dedicado; o helper e o caminho de `tournamentDb` têm.
- Outras gravações de chave fora desses caminhos (por exemplo mesclagem de `requestId` em `tournamentDb.ts`) não passam pelo helper.
- Janela de 365 dias e cadência de 7 dias são provisórias, a definir na homologação comercial com o Mercado Pago.
- Não houve teste com Mercado Pago real/sandbox, TiDB, agendador real ou navegador. A aprovação de código fica separada da homologação comercial.
