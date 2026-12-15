# PR A — rodada 5 (escopo exclusivo: P2-071-R4-01)

Base reproduzida: `e8a650ba9bf918fa7e9fce503d3bac367dd697a3`. Nada além do R4-01 foi reaberto.

## Matriz de fechamento

| Ponto do GPT | Correção | Prova |
|---|---|---|
| Conta fisicamente excluída (sem histórico) não era reconhecida | `redactRemovedPlayersInBracket` (`server/db.ts`) trata como "saiu" a conta desativada (`loginMethod = removida`) **ou** inexistente na tabela `users` (ids nunca são reaproveitados; ids ≤ 0 ignorados) | teste "conta SEM histórico financeiro (apagada de vez)": `deleteUserById` devolve `deleted`, linha some, JSON antigo gravado depois mantém "Conta removida" |
| Formato real `players/rounds/p1/p2/winner` | novo `pseudonymizeBracketOwner`: só o jogador humano (`players[0]`, dono da chave) é renomeado, em `players` e em `p1/p2/winner`; personagens, ids, placares e rodadas ficam. Aplicado em `pseudonymizeUserRecords` (exclusão) e em `updateTournamentProgress` (`ownerUserId`) | teste "formato real": bot e placar preservados, humano "Conta removida" mesmo gravando JSON antigo |
| Socket.IO: avisos e dados do campeão com o objeto original | `tournamentBracketApplier` usa a chave gravada já redigida (`savedBracket`) em `tournament_bracket_updated`, `tournament_round_advanced`, campeão e nome do vencedor | teste do aplicador (chamado de verdade, io simulado): gravação e avisos sem o nome |
| Leitura sem trava / snapshot | o helper lê sem trava de propósito: travar a conta com a chave já travada inverteria a ordem de trava da exclusão (conta, depois chave) e abriria deadlock. Nos dois caminhos a primeira leitura da transação é com trava na chave (`FOR UPDATE`), então a leitura seguinte já vê a exclusão confirmada | declarado como limite para transações do aplicador que já tenham snapshot anterior |

## Validação
- Reprodução no `e8a650b`: 3 testes novos falham, 55 passam (`reproducao-no-e8a650b.log`).
- Com a correção: 58/58 no arquivo; `tsc` limpo; build ok.
- Suíte completa: 160 arquivos passam, 1 pulado; 3392 passam, 13 pulados, 0 falhas.
- Financeiras + campeonato ×5: 204/204 em todas.
- Controles negativos N11–N13.

## Limites declarados
- Aplicador do Socket.IO dentro de transação que já tinha snapshot anterior à exclusão: não coberto por teste.
- Gravações de chave fora dos caminhos protegidos continuam fora do helper.
- Sem Mercado Pago real, TiDB ou navegador.
