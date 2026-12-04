# Defeitos achados fora da Home (NÃO corrigidos neste PR): dois do motor e dois do servidor/jogo online

Os defeitos 1 e 2 foram achados ao estudar a regra do placar possível (missão 1). Estão em `client/public/game-runtime.js`, que este PR não
toca (regra do projeto: nem cartas, nem motor, nem pontuação, nem regras). Os dois são do jogo contra os gaudérios,
existem na `main` `78f16dc` e neste ramo e foram reproduzidos no navegador, na build da `main` `78f16dc` (saída em `saida-main-78f16dc.jsonl`;
roteiro em `repro.py`, só lê e aperta teclas). **Os dois arquivos do motor não são idênticos** (a `main` andou 456 linhas nele desde a base deste PR): o defeito está nos dois.
As linhas citadas abaixo são as deste ramo; na `main` o atalho `F` e o `Enter` ficam em 2071 e 2076, e `resolveEnvido` (179) e o temporizador (199 a 208) ficam nas mesmas linhas.

## 1. Envido aceito é somado mais de uma vez (Enter repetido)

- Onde: `resolveEnvido(true)` (linha 179 em diante) não tem trava na entrada e só marca `TT_G.envRes = true` e troca a fase DENTRO do temporizador de 2,9 s da revelação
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

## 3. Estado antigo do jogo online chega depois do `round_result` (achado pela medição do e2e, E2 par 17)

- Onde: servidor e jogo online (`syncOnlineTrickHistory`, resposta a `sync_game_state`); código idêntico no build da `main` e no build de medição "integrado" (o ramo deste PR, que ainda parte da `main` antiga, tem um `syncOnlineTrickHistory` diferente).
- Visto: um `game_state` com 1 vaza chega 0,9 ms depois do `round_result` que já traz 2, e o histórico das vazas redesenhado volta à 1ª vaza por ~50 ms (o estado guardado não se perde).
  Registro de voo e linha do tempo: PR #22, `auditorias/e2e-acesso-1v1/resultados-resumo/E2/diagnostico-par17-integrado.txt`.
- Efeito: um desenho errado por ~50 ms; nenhuma jogada perdida. Sugestão: descartar um estado com menos vazas que o já recebido na mesma mão.

## 4. Jogada legítima recusada quando a gravação da anterior ainda está em voo (achado pelo portão do e2e, G1 par 5)

- Onde: `server/socketServer.ts` **da `main` `78f16dc`**, `play_card` (linha 1391) e `persistRoomState` (linha 483; no ramo deste PR, que ainda não tem a `main`, são as linhas 1189 e 323): cada jogada altera `room.state` na memória e grava com
  `updateActiveOnlineGame(room.code, room.snapshotVersion, …)`, uma gravação otimista por versão. Se a jogada do outro jogador chega antes de a primeira gravação
  terminar, as duas partem da mesma versão; a segunda perde a versão, a sala troca `room.state` pelo estado gravado (o de antes da segunda jogada) e o emite
  aos dois (linhas 508 a 514), e a jogada responde com `Estado atualizado por outra instância. Tente novamente.`
- Reproduzido sob demanda, na `main` e no build de medição, segurando a linha da sala no MySQL por 800 ms: a 2ª jogada recusada em 5 de 5; sem segurar, as duas aceitas em 5 de 5
  (`ferramentas/repro_corrida_gravacao.py` e resultados no PR #22: `auditorias/e2e-acesso-1v1/resultados-resumo/repro-corrida/`). **Limite:** as jogadas da reprodução saem direto pelo socket, não pela interface, então ela
  prova o mecanismo, não que um jogador pela interface alcança a janela. No portão aconteceu 1 vez em 20 execuções, com a volta das jogadas lenta no meio da partida (causa não medida).
- Efeito para o jogador: a jogada é recusada e desfeita; a sala fica consistente (sem estado corrompido); é preciso jogar de novo. Frequência em produção: não medida.
- Nada que este PR altera participa disso: no build de medição "integrado", o servidor (`dist/index.js`) e o jogo (o arquivo do motor) são byte a byte iguais aos da `main` `78f16dc`.
- Sugestão (outro PR, com o OK do Will): serializar as gravações da mesma sala (uma fila por sala) ou, na perda de versão, reaplicar a jogada sobre o estado gravado em vez de descartá-la.

## O que a Home faz diante disso

Os defeitos 1 e 2 (os que gravam histórico), quando o placar resultante é impossível, deixam a Home sem a linha "Última contra os
gaudérios" (falha segura: número duvidoso é pior que número nenhum). Quando o placar duplicado ou somado em excesso
ainda cabe nas duas metas, a Home não tem como distingui-lo de uma partida legítima: a causa está no motor.

## Correção sugerida (fica para outro PR, com o OK do Will)

1. `resolveEnvido(true)`: marcar `TT_G.envRes = true` (ou uma trava `_envResolving`) na entrada e sair se já estiver
   marcado, como o recuo (`resolveEnvido(false)`) já termina no mesmo gesto.
2. Atalho `F`: exigir `TT_G.phase === 'playing' && TT_G.turn === 'hu'`, como os atalhos de carta e de truco.
3. Teste de navegador para cada um (os dois reproduzem em menos de 10 s).
4. Os defeitos 3 e 4 são do servidor/jogo online (acima), com a sugestão em cada seção.
