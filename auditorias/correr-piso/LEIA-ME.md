# Correr da mão respeita o Truco já aceito (2026-12-13)

Relato do Will: com o Truco aceito (valendo 2) e o Retruco pedido, correr dava 1 ponto. Regra confirmada por ele:
o último Truco aceito é o piso de quem corre. Truco aceito = 2; Retruco pedido e corrido = 2; Retruco aceito = 3;
Vale Quatro pedido e corrido = 3; Vale Quatro aceito = 4. Sem Truco, 1.

## Causa
- Online (motor `shared/gameEngine.ts`): `fold()` somava sempre `+1`. O botão "Correr" da jogada (`fold_hand`) e o
  tempo esgotado (`turn_timeout`, que corre pelo jogador) passam por ele, em qualquer fase (inclusive com o Retruco
  esperando resposta). A recusa pela faixa do Truco (`refuseTruco`) já dava o nível anterior e não mudou.
- Contra a máquina (`client/public/game-runtime.js`): `humanFold()` somava sempre 1 e o botão dizia "perde 1".

## Correção
- `foldPoints(state)` no motor: com um pedido de Truco sem resposta (fase `truco_neg`, Flor cantada em resposta ao
  Truco, ou Envido pendurado num Truco) vale o nível anterior, como `refuseTruco`; senão vale o nível aceito.
  `fold()` soma `foldPoints`.
- Máquina: `humanFold()` soma `TT_TP[truLvl]` (o nível aceito, pois só corre na fase de jogada); botão e confirmação
  mostram o valor. Online: o botão "Correr" da jogada mostra `perde N` com o nível aceito.

## O que não mudou
`refuseTruco`/`refuseTeamTruco`, o motor de equipes (não tem "correr da mão"), Envido, Flor, ranking, prêmios.

## Testes (logs nesta pasta)
- `01`: `shared/correrPiso.test.ts` na main `2824e1d`: falha (1 ponto em vez de 2/3/4).
- `02`: depois: 9/9.
- `03`: casos novos da máquina contra o runtime da main: 3 falham (níveis 2, 3, 4).
- `04`: máquina e motor depois: 60/60.
- `05`: suíte completa sem MySQL: 2029 passam, 472 pulados (MySQL e afins). `06`: tsc limpo. Build ok.
- Ajustados os testes-alarme `homeEngineCensus.test.ts` (linha do placar do correr e contagem de leituras de TT_TP,
  17 → 20) e o mundo de `regrasDaCasaCpu.test.ts`/`motorDefeitos.test.ts` (passam a receber TT_TP).
