# PR #20 × PR #23: o que acontece quando os dois entram no mesmo ramo

O PR #23 (outra thread, rascunho) corrige os quatro defeitos do jogo que a rodada 3 achou fora da Home. Ele mexe em
`client/public/game-runtime.js` e em `server/socketServer.ts` (mais `server/roomLock.ts`, novo). O PR #20 não toca nenhum
dos dois, mas o `homeLive.test.ts` **lê** o motor (é o censo que trava o que o jogo faz com o placar, o histórico e os
temporizadores). Por isso os dois PRs não se encontram em paz: quem entrar por último na `main` precisa ajustar o censo.
Isto foi medido, não suposto, **duas vezes**, porque o PR #23 andou no meio da rodada:

| Head do PR #23 | Quando foi medido | Merge local com o PR #20 (`c3e81ec`), em `/tmp`, não publicado |
|---|---|---|
| `a596345` (um commit sobre a `main` `78f16dc`) | primeira medição da rodada | `a040827`, sem conflito de texto; só serviu à análise abaixo |
| `aa494d6` (+1 commit: "Rodada 2 da auditoria do PR #23: equipes, Flor idempotente, temporizadores da IA") | **a que vale**: é o head do PR #23 quando o G3 começou | `99f2d51`, sem conflito de texto; é o lado `int23` do G3 |

Nos dois casos os mesmos 5 dos 109 testes do `homeLive.test.ts` falham; `homeMarkup.test.ts` (39) e
`homeFocusOrder.test.ts` (21) passam.

## O que se fez e o que o censo viu (cada desvio lido contra o motor, só com Read e Grep; o arquivo do motor não foi editado)

| # | O que o censo viu | O que é, no motor do PR #23 | O que muda para a Home |
|---|---|---|---|
| 1 | dois `TT_G` soltos a mais | `function guardedTimeout(fn,ms){const G=TT_G,hand=G.handNo,gen=G._gen; return setTimeout(()=>{ if(TT_G!==G\|\|TT_G.handNo!==hand\|\|TT_G._gen!==gen)return; fn(); },ms);}` (linhas 186 a 192 em `aa494d6`): temporizador preso à partida, à mão e à geração em que foi marcado (`a596345` não tinha o `gen`) | nada: o apelido `G` só é lido para `G.handNo` e `G._gen`; ninguém grava por ele |
| 2 | `BinaryExpression` 5→6 e `VariableDeclaration` 2→3 em `TT_G` | os mesmos dois usos de #1 | idem |
| 3 | `G` com mais contextos (`.prop` 1→2 em `aa494d6`, comparação, declaração) | idem | idem |
| 4 | a lista de nomes sem declaração perde `G` (e, em `aa494d6`, ganha `Symbol`) | o censo olha o arquivo inteiro, não o escopo: o `const G` de `guardedTimeout` "declara" o `G` livre do salvamento (`saveGameState` continua com o resto antigo: usa `{G,ts}` sem declarar, o erro é engolido). `Symbol` é a geração: `_gen:Symbol('mao')` na mão nova e `Symbol('restaurada')` na partida restaurada | o salvamento continua sem gravar nada, como na `main`; o censo precisa de uma trava própria, já que a lista deixou de enxergar o `G`; `Symbol` é global da linguagem |
| 5 | o objeto de `deal` ganha chaves: `_envResolving` (em `a596345`); `_envResolving`, `_florResolving`, `_gen` (em `aa494d6`) | o envido e a flor valem uma vez (defeito 1 e a rodada 2 do PR #23); a geração da mão | não são o placar; entram na lista de chaves |
| 6 | temporizadores: `ArrowFunction` 59→58 (`a596345`) ou →56 (`aa494d6`), `ConditionalExpression` 2→0, `Identifier` 44→26 ou →25 | 22 (`a596345`) ou 25 (`aa494d6`) `setTimeout(nome, ms)` viraram `guardedTimeout(nome, ms)`; o `setTimeout` de dentro do `guardedTimeout` é novo (+1 arrow) | contando `guardedTimeout` como temporizador e deixando de fora o dele, a conta **fecha igual à de antes**: 59, 2, 2, 44 (107 temporizadores nos dois casos) |
| 7 | a lista de funções passadas a temporizadores perde `aiRespondEnvido`, `aiRespondFlor`, `aiRespondTruco`, `deal` e `TT_G.isOnline?dealOnline:deal` (e, em `aa494d6`, também `aiTurn`) | as mesmas, agora como primeiro argumento de `guardedTimeout` | com a mesma conta de #6 a lista **fecha igual à de antes** |

O `endGame` do PR #23 ganha só a guarda `if(TT_G.phase==='game_over'||TT_G._ended)return; TT_G._ended=true;` (linhas 792
a 797 em `aa494d6`); o resto da gravação (XP, histórico, torneio) é o da `main`, agora uma vez só. A regra dos 126
placares possíveis da Home continua valendo; a Home só deixa de ver as partidas duplicadas que a tecla F gravava.

## O que fica pronto, sem entrar em nenhum ramo

Um patch por head, os dois só no `homeLive.test.ts`, que **não afrouxam nada**: as contas de temporizador continuam as de
antes (com `guardedTimeout` contado como temporizador); a lista de chaves de `deal` ganha as chaves novas; as duas
referências novas a `TT_G` entram por texto exato; e o `G` ganha uma trava de escopo (a única declaração de `G` do
arquivo é a de `guardedTimeout` e o salvamento continua lendo `{G,ts:...}` sem declarar).

| Patch | Head do PR #23 | Resultado | Logs (`interacao-pr23/`) |
|---|---|---|---|
| `homeLive.test.int23-a596345.patch` (25 linhas a mais, 7 a menos) | `a596345` | `homeLive` 109 de 109 e suíte inteira com MySQL real descartável (sequencial): **75 arquivos, 847 passam, 1 pulado** (o do Mercado Pago), ambos lidos em `test-com-mysql-int23-a596345-sequencial.log` (a árvore foi o merge `a040827` mais o censo adaptado; o patch aplicado a `a040827` dá a árvore em que a suíte rodou, conferido na hora; essa árvore **não foi arquivada**). **Os dois logs `home-*-int23-a596345.log` são SEM o patch** (5 de 109 falham) | `test-com-mysql-int23-a596345-sequencial.log` (com patch); `home-tests-int23-a596345.log`, `home-soft-int23-a596345.log` (sem patch) |
| `homeLive.test.int23-aa494d6.patch` (28 linhas a mais, 8 a menos) | `aa494d6` (**vale**) | `homeLive` 109 de 109 com o patch; sem ele, 5 falham e a cópia com `expect.soft` lista os 7 desvios de uma vez; suíte inteira com MySQL real descartável (sequencial), **com o patch**: **75 arquivos, 852 passam, 1 pulado** (o do Mercado Pago). A árvore em que a suíte rodou é o merge `99f2d51` mais o patch, **conferido igual** ao arquivo desta pasta (`git diff` da árvore contra o `.patch`) | `home-tests-int23-aa494d6-com-patch.log`, `home-tests-int23-aa494d6-sem-patch.log`, `home-soft-int23-aa494d6-sem-patch.log`, `home-soft-int23-aa494d6-com-patch.log`, `test-com-mysql-int23-aa494d6-sequencial.log` |

O texto de cada patch está amarrado ao head do PR #23 que ele cita. **O PR #23 ainda pode andar**: se o head dele mudar
de novo, o patch precisa ser refeito (o procedimento é o desta tabela: rodar os três testes da Home no merge, ler cada
desvio no motor novo, ajustar só o que o motor novo explica).

## O que NÃO se fez e quem faz

- Os patches **não** estão no ramo do PR #20: o motor desse ramo é o da `main`, e eles o reprovariam. Também **não**
  foram empurrados para o PR #23, que é de outra thread.
- Quem mesclar por último aplica o patch (ou o regera, se o head do PR #23 mudar): se o PR #23 entrar primeiro, o PR #20
  atualiza com a `main` e aplica; se o PR #20 entrar primeiro, o PR #23 atualiza com a `main` e aplica no
  `homeLive.test.ts`.
- Fica uma fragilidade já conhecida (P3-20-07): o censo é achatado por arquivo, não por escopo, e por isso um `const G`
  em qualquer função esconde o `G` livre do salvamento. A trava nova cobre esse caso; separar o censo do motor dos
  testes de comportamento da Home continua sendo trabalho em aberto (ver `README.md`, "O que não foi feito").
