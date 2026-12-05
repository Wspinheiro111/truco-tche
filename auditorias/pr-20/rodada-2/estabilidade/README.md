# Estabilidade do `scripts/e2e-acesso-1v1.py`: `main` contra o ramo (PR #20, rodada 2)

Pedido do GPT: 10 execuções completas de cada lado, alternadas, banco novo a cada uma, sem aumentar tempo limite nem enfraquecer conferência, registrando
passou/falhou, passo que falhou e duração; se a causa estiver fora do escopo, documentar e propor PR separado.

## Como foi feito

- **Script**: `scripts/e2e-acesso-1v1.py`, **o mesmo arquivo nos dois lados**, sem editar nada (`git diff 48706f1 d6f409a -- scripts` é vazio). O tempo limite do script (15 s por espera) não foi mexido.
- **Cada execução**: banco MySQL novo só com o esquema (30 tabelas, 0 linhas, conferido e gravado em `resultados.json`), servidor de produção novo
  (`PORT=… NODE_ENV=production JWT_SECRET=… VAPID_PUBLIC_KEY=<60 caracteres> node dist/index.js`), Chromium novo (o script abre o dele), servidor parado e banco apagado no fim.
- **Lados**: `main` = build de `48706f10245f96779968d466cb0d7483f0f17086` (a base do PR); ramo = build de `d6f409a0494b25ae2a8d98250914f40f6947f8c4` (o código da rodada).
- **Três lotes de 10 pares** (30 por lado): lote 1 com a `main` na frente em todo par (é o pedido literal); lote 2 com o ramo na frente em todo par; lote 3 alternando a cada par.
  Fiz os lotes 2 e 3 porque o lote 1 deu mais falhas no ramo e eu queria separar efeito de ordem de efeito do ramo.
- **Diagnóstico por passo** (`diagnostico-por-passo/`): cada passo do script rodado sozinho, nos dois lados, alternando e trocando quem vai na frente (servidores de pé o tempo todo, um banco novo por lado). O script não foi editado: o driver importa as funções dele.
- Tudo o que está aqui foi gerado pelas ferramentas de `../ferramentas/` (`estab.py`, `estab_ordem.py`, `estab_passo.py`, `gerar-resumo.py`); nenhuma tabela foi digitada à mão.
- Pastas: `lote1-main-primeiro/`, `lote2-ramo-primeiro/`, `lote3-alternado/` (cada uma com `resultados.json`, `e2e-<lado>-NN.log` com a saída inteira do script, `servidor-<lado>-NN.log`, `execucao.log`, `inicio.txt`, `sha-*.txt`).

## Resultado

### Lote 1 (main antes do ramo em cada par)

| exec | main | ramo |
|---|---|---|
| 1 (1º main) | passou (66 s) | passou (61 s) |
| 2 (1º main) | passou (65 s) | FALHOU (58 s): online 1×1 |
| 3 (1º main) | FALHOU (63 s): carta sem imagem | passou (55 s) |
| 4 (1º main) | passou (60 s) | FALHOU (59 s): online 1×1 |
| 5 (1º main) | passou (66 s) | FALHOU (73 s): carta sem imagem; online 1×1 |
| 6 (1º main) | FALHOU (76 s): carta sem imagem | FALHOU (74 s): carta sem imagem |
| 7 (1º main) | passou (67 s) | FALHOU (77 s): carta sem imagem |
| 8 (1º main) | passou (56 s) | FALHOU (78 s): carta sem imagem |
| 9 (1º main) | passou (57 s) | FALHOU (55 s): online 1×1 |
| 10 (1º main) | FALHOU (70 s): carta sem imagem | passou (67 s) |

### Lote 2 (ramo antes da main em cada par)

| exec | main | ramo |
|---|---|---|
| 1 (1º ramo) | FALHOU (62 s): carta sem imagem | passou (66 s) |
| 2 (1º ramo) | FALHOU (73 s): carta sem imagem | passou (54 s) |
| 3 (1º ramo) | FALHOU (71 s): carta sem imagem | passou (56 s) |
| 4 (1º ramo) | passou (63 s) | passou (65 s) |
| 5 (1º ramo) | FALHOU (73 s): carta sem imagem | FALHOU (61 s): carta sem imagem |
| 6 (1º ramo) | FALHOU (66 s): carta sem imagem | FALHOU (80 s): carta sem imagem |
| 7 (1º ramo) | passou (66 s) | FALHOU (75 s): carta sem imagem |
| 8 (1º ramo) | passou (61 s) | FALHOU (76 s): carta sem imagem |
| 9 (1º ramo) | passou (65 s) | FALHOU (59 s): carta sem imagem |
| 10 (1º ramo) | FALHOU (55 s): online 1×1 | passou (55 s) |

### Lote 3 (ordem alternada a cada par)

| exec | main | ramo |
|---|---|---|
| 1 (1º main) | passou (63 s) | passou (54 s) |
| 2 (1º ramo) | FALHOU (66 s): carta sem imagem | passou (65 s) |
| 3 (1º main) | FALHOU (85 s): carta sem imagem | passou (66 s) |
| 4 (1º ramo) | FALHOU (81 s): carta sem imagem | passou (67 s) |
| 5 (1º main) | passou (49 s) | passou (60 s) |
| 6 (1º ramo) | passou (68 s) | passou (59 s) |
| 7 (1º main) | FALHOU (66 s): carta sem imagem | passou (66 s) |
| 8 (1º ramo) | passou (65 s) | passou (61 s) |
| 9 (1º main) | FALHOU (77 s): carta sem imagem | passou (69 s) |
| 10 (1º ramo) | passou (61 s) | passou (60 s) |

### Totais das execuções completas

| lado | execuções | passaram | "carta sem imagem" falhou | "online 1×1" falhou | "acesso e Gauchão" falhou | duração mín / mediana / máx (s) |
|---|---|---|---|---|---|---|
| main | 30 | 16 | 13 | 1 | 0 | 49 / 66 / 85 |
| ramo | 30 | 18 | 9 | 4 | 0 | 54 / 63 / 80 |

Execuções completas que passaram: main 16/30, ramo 18/30 (Fisher bilateral p = 0.79).
Passo "carta sem imagem": main 13/30, ramo 9/30 (p = 0.42).
Passo "online 1×1": main 1/30, ramo 4/30 (p = 0.35).

### Passos rodados sozinhos (diagnóstico; o script não foi editado)

| diagnóstico | main | ramo | p (Fisher) |
|---|---|---|---|
| "carta sem imagem" sozinho, 30 pares | 9/30 falharam | 10/30 falharam | 1.00 |
| "online 1×1" sozinho, 15 pares (1ª série) | 1/15 falharam | 6/15 falharam | 0.08 |
| "online 1×1" sozinho, 30 pares (2ª série) | 1/30 falharam | 1/30 falharam | 1.00 |
| "online 1×1" sozinho, séries 1 e 2 juntas | 2/45 falharam | 7/45 falharam | 0.16 |
| "online 1×1": completas + sozinho, tudo junto | 3/75 falharam | 11/75 falharam | 0.05 |


## Leitura (o que os números sustentam e o que não)

1. **Nenhum passo falha só no ramo.** "carta sem imagem" e "online 1×1" falham nos dois lados; "acesso e Gauchão" não falhou em nenhuma das 60 execuções.
2. **Execuções completas**: passaram 16 de 30 na `main` e 18 de 30 no ramo. O script, como está, é instável nos dois lados.
3. **Duração**: mediana 66 s na `main`, 63 s no ramo; o ramo não ficou mais lento.

### "carta sem imagem": causa achada, é do teste contra o código da `main`, não da Home

O passo injeta uma mão sintética (`Object.assign(TT_G, …)` + `renderAll()`) logo depois de `startGame(...)` e confere o DOM uma vez. Só que o **primeiro `deal()` da partida é adiado**
pelo `dealWrapper` de `client/src/game/sponsorSlots.ts` (código da `main`, que o PR não toca) até a lista de patrocinadores responder, uns 25 a 35 ms depois. Quando o `deal()` roda,
ele **sobrescreve a mão injetada** com uma mão sorteada e redesenha. Se a conferência do script chega antes, o passo passa; se chega depois, a mão do DOM já não tem o 7 de Espadas
(`Timeout` em `wait_for_function`) ou os nós novos ainda não receberam o evento de erro da imagem (`failed: False`).

Prova: cópia instrumentada do passo (só no diagnóstico, `diagnostico-por-passo/imagem-diag2.json`), que anota cada `renderAll()`: nas execuções que falham aparece um segundo `renderAll`
com a pilha `deal (game-runtime.js:676) < GameApp-….js` de 24 a 35 ms depois da injeção, logo depois dos eventos de erro das imagens de 7 de Espadas, e a mão final é aleatória.
A taxa é a mesma nos dois lados em todas as séries (tabela acima: 13/30 e 9/30 nas completas; 9/30 e 10/30 sozinho).

### "online 1×1": o que sei e o que não sei

- **Sei**: a mesma falha aparece na `main` (3 de 75 entre completas e passo sozinho) e no ramo (11 de 75). As assinaturas são conferências do script contra o DOM do jogo num instante exato:
  "antes da queda, a 1ª vaza deveria estar no histórico: []" (a outra página ainda não desenhou), "faltam vazas da mão no histórico" e "vaza N sem a etiqueta certa logo após o resultado".
  O motor descarta o histórico de vazas de propósito "na dúvida" (comentário em `game-runtime.js`, `syncOnlineTrickHistory`), então qualquer diferença de ordem ou de tempo entre os eventos do servidor
  e a leitura do script vira falha.
- **Sei**: o ramo concentrou as falhas em duas janelas (lote 1: 4 de 10; passo sozinho, 1ª série: 6 de 15) e **não** teve diferença nas séries seguintes
  (lote 2: ramo 0, `main` 1; lote 3: 0 e 0; passo sozinho, 2ª série, 30 pares: 1 e 1; juntas, 50 execuções por lado: ramo 1, `main` 2).
- **Não sei a causa linha a linha.** Juntando tudo o ramo fica com mais falhas nesse passo (11 contra 3 de 75, p ≈ 0,05 bilateral), mas esse p **não vale como teste**: continuei amostrando justamente porque o
  primeiro lote deu diferença, e as séries independentes seguintes não repetiram a diferença.
- **Custo do ramo que medi** (`diagnostico-por-passo/medir.json`, `boot.json`): na partida a Home fica `display:none` e sem animação (`homeDisplay: "none"`, 5 a 6 animações, todas da mesa); parado, o ramo gasta cerca de 9% mais tempo de tarefa
  (8 amostras por lado, dentro do ruído); recarregar a página até o jogo responder: mediana 432 ms na `main` e 454 ms no ramo (24 recargas por lado), primeiro desenho 96 ms contra 106 ms. É ~20 ms a mais por carga (pacote e HTML maiores, 10 imagens).
  Não consigo afirmar que isso seja zero nem que explique as falhas; pode mexer na margem de uma corrida que já existe na `main`.
  (Os contadores `TaskDuration` etc. do CDP zeram ao navegar, então em `boot.json` só `ate_ready_ms` e `pintura` valem.)

### Proposta de PR separado (não feito aqui: mexeria no script, fora do escopo e das restrições desta rodada)

1. "carta sem imagem": esperar o primeiro `deal()` (`TT_G.handNo >= 1`) antes de injetar a mão, ou repetir a conferência até o estado final valer, com o mesmo prazo.
2. "online 1×1": conferir as etiquetas com `wait_for_function` até o estado do jogo e o DOM concordarem, em vez de uma leitura única logo depois do evento, e registrar `room`/`hand`/`roundWins` quando falhar.
3. Depois, repetir esta comparação (as ferramentas estão em `../ferramentas/`).
4. Aviso: o `scripts/e2e-acesso-1v1.py` na `main` atual já mudou (o PIN antigo saiu no PR #17). Essa correção tem de partir da versão da `main`.
