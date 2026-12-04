# Dois defeitos do motor que gravam partida errada no histórico (NÃO corrigidos neste PR)

Achados ao estudar a regra do placar possível (missão 1). Estão em `client/public/game-runtime.js`, que este PR não
toca (regra do projeto: nem cartas, nem motor, nem pontuação, nem regras). Os dois são do jogo contra os gaudérios,
valem para a `main` e para este ramo (o arquivo é o mesmo) e foram reproduzidos no navegador, na build da `main`
`78f16dc` (saída em `saida-main-78f16dc.jsonl`; roteiro em `repro.py`, só lê e aperta teclas).

## 1. Envido aceito é somado mais de uma vez (Enter repetido)

- Onde: `resolveEnvido(true)` (linha 179 em diante) só troca a fase DENTRO do temporizador de 2,9 s da revelação
  (linhas 199 a 208); o atalho do teclado (linha 2070) chama `resolveEnvido(true)` toda vez que Enter é apertado
  enquanto a fase ainda é `envido_neg`. Segurar o Enter repete a tecla e agenda a soma várias vezes.
- Reproduzido: com a Falta Envido valendo 11 e o placar em 0×1, dois Enter com 0,3 s de intervalo deixam o jogo em
  22×1 (esperado: 11×1, partida continua). O histórico guardou `22×1 win`.
- Efeito: placar final impossível. Com a regra desta rodada a Home esconde essa partida (22 passa de 20).

## 2. A tecla F depois do fim da partida grava uma segunda partida

- Onde: o atalho `F` (linha 2065) não olha a fase do jogo; depois do fim da partida (`game_over`) ele ainda canta Flor,
  e a resposta chama `endGame` de novo, que grava outra linha no histórico.
- Reproduzido: partida encerrada em 12×11 (vitória); apertar F com Flor dos dois lados grava uma segunda linha
  `12×14 lose`. A segunda partida fica como a mais nova.
- Efeito: partida duplicada e resultado contrário ao da partida real, e as vitórias, derrotas e XP contados em dobro.
  Com a regra desta rodada a Home esconde essa linha (12×14: quem "venceu" tem 14, abaixo da meta de 15, e quem
  "perdeu" tem 12, acima do teto de 11 da meta de 12), mas nem toda repetição cai fora da regra: uma partida duplicada
  com placar possível aparece.

## O que a Home faz diante disso

O defeito 1 e o defeito 2, quando o placar resultante é impossível, deixam a Home sem a linha "Última contra os
gaudérios" (falha segura: número duvidoso é pior que número nenhum). Quando o placar duplicado ou somado em excesso
ainda cabe nas duas metas, a Home não tem como distingui-lo de uma partida legítima: a causa está no motor.

## Correção sugerida (fica para outro PR, com o OK do Will)

1. `resolveEnvido(true)`: marcar `TT_G.envRes = true` (ou uma trava `_envResolving`) na entrada e sair se já estiver
   marcado, como o recuo (`resolveEnvido(false)`) já termina no mesmo gesto.
2. Atalho `F`: exigir `TT_G.phase === 'playing' && TT_G.turn === 'hu'`, como os atalhos de carta e de truco.
3. Teste de navegador para cada um (os dois reproduzem em menos de 10 s).
