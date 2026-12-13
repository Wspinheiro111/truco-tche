# PR #49, rodada 2: fechamento dos dois P3 do GPT (parecer 9,6 no `34af618`)

Nenhuma regra mudou nesta rodada: `shared/gameEngine.ts` e o servidor estão iguais ao `34af618`.
Só testes novos e o texto da dica do treinador.

## Matriz de fechamento

| Achado | O que foi feito | Prova |
|---|---|---|
| P3-49-01, Flor real suspendendo o Truco | Testes com `callTruco`/`raiseTruco`/`callFlor`/`acceptFlor` do motor (semente 286, os dois com Flor), sem montar o estado à mão: Truco + Flor = 1; Retruco + Flor = 2 nos dois sentidos; Vale Quatro + Flor = 3; depois da Flor aceita volta o Vale Quatro e correr/recusar = 3 | `shared/correrPiso.test.ts` |
| P3-49-01, Envido pendente | Alcançáveis pelo motor: Envido sem Truco = 1; Truco aceito antes da 1ª carta e depois Envido = 2. Regra de disponibilidade conferida sem mudança (Envido com Truco esperando resposta é recusado). Estado defensivo (`trucoPendingEnvido`, inalcançável hoje no 1×1) marcado como tal | `shared/correrPiso.test.ts` |
| P3-49-01, `fold_hand` e `turn_timeout` | Servidor de verdade (socket.io + MySQL): Truco, Retruco e Vale Quatro, pedidos e aceitos, pelos dois caminhos (12 casos). Segundo Correr na mesma mão recusado e sem soma; nada soma depois do tempo esgotado | `server/socketCorrerPiso.mysql.test.ts` |
| P3-49-01, fim da partida | Motor: chegar à meta correndo dá `game_over` uma vez; correr de novo é recusado. Servidor: `fold_hand` na meta encerra e o segundo é recusado. Máquina: Retruco aceito perto da meta fecha em 12, chama `endGame` uma vez, sem nova mão | os três arquivos acima e `motorDefeitos.test.ts` |
| P3-49-02, texto do treinador | `ai_fold_truco` não diz mais "ceder 1 ponto": "quem corre entrega o último Truco aceito (1 no Truco, 2 no Retruco, 3 no Vale Quatro)" | `client/public/game-runtime.js`; teste de texto em `correrPiso.test.ts` |

## Logs
- `09`: teste novo da máquina (meta) contra o runtime da main: falha.
- `10`: teste do servidor com o motor da main: 11 de 13 falham (os 2 que passam são "Truco pedido", que já valia 1).
- `11`: teste do servidor no head: 13/13. `13`: 5 voltas, 13/13 em todas.
- `12`: motor e máquina: 71/71.
- `14`: suíte completa com MySQL real: 2512 passam, 13 pulados (sem erro). `15`: tsc limpo. `16`: build ok.

## Fora do escopo
Cópias antigas fora do jogo servido (`client/index.html.bak2`, `truco-meu-galo-v10.html`) ainda têm o texto antigo; não foram tocadas.
