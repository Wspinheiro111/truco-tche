# PR #20 — Rodada 3 — Evidências para a nova auditoria

Home nova (visual do galpão à noite), **rascunho, sem merge**. Esta rodada responde à reauditoria do GPT (9,7/10, REPROVADO PARA MERGE,
0 P0, 0 P1, 1 P2, 1 P3: a nota e a contagem vêm do texto da reauditoria que o Will levou ao coordenador; esse texto **não está neste repositório**).
**Nada aqui é nota de mim mesmo**: são medições, logs e diffs para a próxima auditoria independente.

| | SHA completo |
|---|---|
| base do PR (main auditada) | `48706f10245f96779968d466cb0d7483f0f17086` |
| último head auditado pelo GPT | `77ffd241cd1d0b4e1f4b3188a8819a01823ddcb0` |
| código da rodada 2 | `d6f409a0494b25ae2a8d98250914f40f6947f8c4` |
| **código desta rodada** (`homeLive.ts` e seu arquivo de testes; o commit traz também 3 arquivos de ferramenta de mutação em `auditorias/`) | `4ca2d5f2ae45e25aa13cb6ebfe372cdf34a9843d` |
| **head desta rodada** (código + evidências) | o commit que traz esta pasta; um arquivo não pode conter o SHA do commit que o inclui, então o SHA completo está no corpo do PR #20 e na mensagem de entrega (`git log -1` no ramo confere) |
| `main` hoje | `78f16dcb3952c277089c977082a300fed926b9df` |

`git diff <código desta rodada> <head> --stat` mostra só `auditorias/`. Os diffs desta rodada (incremental desde `77ffd24`, contra a base
e contra a `main`) estão em `diffs/`; para regerar: `bash auditorias/pr-20/rodada-3/diffs/gerar-diffs.sh`.

## 0. O que foi pedido e o que NÃO foi feito

| Missão | Feito? |
|---|---|
| 1. `parseLastMatch()` rejeitar placar impossível sem invalidar histórico legítimo (metas 12 e 15, passando da meta) | **feito** (seção 1) |
| 2. P2-20-04: demonstrar (ou não) que o PR não piora o "online 1×1"; estabilizar o teste em PR **separado**, a partir da `main` atual | **feito**, em outro PR (seção 2) |
| 3. Integrar com a `main` atual (`78f16dc`) | **não feito de propósito**: só com autorização explícita do Will, que não foi dada. O PR segue com conflito em `legacyMarkup.ts`. A medição da seção 2 usa um build local de medição, que NÃO é essa integração e não será publicado |
| 4. Portões finais | **feito** (seção 4), com as limitações ditas na seção 5 |

Restrições, conferidas (`diffs/vs-base-areas-intocadas.stat.txt` vazio; o comando do `gerar-diffs.sh` cobre `client/public/game-runtime.js`,
`client/src/game/game.css`, `client/public/cartas`, `cards.ts`, `cardsManifest.ts`, `shared/`, `server/`, `drizzle/`, `package.json` e o lockfile): nenhuma linha
nesses caminhos; nada de motor, pontuação, Pilas, premiações, regras, dependências ou banco. Nenhum merge, deploy, publicação ou migração. O PR continua rascunho.

Fora do trecho da Home, `legacyMarkup.ts` é idêntico byte a byte ao da base (`confere-trecho.json`: `foraDoTrechoIgual: true`, 86 532 bytes).
O trecho da Home da `main` atual é igual ao da base (`confere-trecho-main-atual.json`); a `main` mudou outras partes do arquivo
(88 863 bytes fora da Home, contra 86 532), e é por isso que a integração é um passo à parte.

As 8 decisões de produto da lista do PR foram **aprovadas pelo Will** ("Aprovo as 8", mensagem dele no tópico do projeto, repassada pelo coordenador; não
está num arquivo deste repositório); não há mais decisão de produto pendente nesta Home. Isso não autoriza a integração (missão 3) nem o merge.

## 1. P3-20-02 — placar impossível aceito (16×15, 99×98): missão 1

### A regra

O jogo contra os gaudérios encerra a partida no instante em que quem acabou de pontuar chega à meta: **12** pontos, ou **15** com a opção
"Truco a 15". Como uma jogada soma no máximo 6 (Contra-Flor aceita e Contra-Flor e o Resto recusada; envido soma até 5, truco até 4; falta e
resto deixam quem ganha exatamente na meta), o vencedor fecha entre a meta e (meta − 1) + 6, e o perdedor nunca chegou à meta.
`homeLive.ts` (`isPossibleFinalScore`, `parseLastMatch`) aceita só o que cabe numa das duas metas, **a mesma para o vencedor e para o perdedor**:

| meta | vencedor | perdedor | placares |
|---|---|---|---|
| 12 | 12 a 17 | 0 a 11 | 72 |
| 15 | 15 a 20 | 0 a 14 | 90 |
| união (15 a 17 com perdedor 0 a 11 estão nas duas) | | | **126** |

Não é uma caixa com limites soltos: 13×12, 14×12 e 14×13 ficam de fora (com a meta 12 o perdedor não passa de 11; com a meta 15 o vencedor não
fecha com menos de 15). Recusados: 16×15, 99×98, 22×1, 12×14, 21×14, 20×15, 12×12, 0×0, `win` com placar de derrota. Aceitos: 12×0, 12×11,
13×11, 17×11, 15×14, 18×11, 20×14 (e os espelhos de derrota). O formato guardado também é exato: dois inteiros de um ou dois algarismos, sem zero à esquerda, ligados por `×`,
sem nada em volta (`012×8`, `12×08`, `12 × 8`, `12x8`, `123×3` recusados). Falha segura: placar duvidoso some (junto com a linha "Última contra os gaudérios"),
o resto do cartão continua. Os números do perfil não dependem disso.

### Como a regra é provada (`client/src/game/homeLive.test.ts`, 109 testes)

| Camada | O que trava |
|---|---|
| Regra | os 126 placares, nas duas orientações (vitória e derrota); cada ponta de cada meta; o que cai logo fora; o que mistura as duas metas; não inteiros; o formato guardado; só `win` e `lose`; o que o parecer apontou (16×15, 99×98) |
| Modelo de todas as partidas | busca a partir de 0×0, somando em cada jogada 1 a 6 ou a falta (`meta − maior placar`), para a meta 12 e para a 15: dá exatamente 126 placares finais, e **cada um dos 10 000 pares de dois algarismos × 2 resultados** é aceito se e só se o modelo o produz; mais a regra direta de −5 a 300 em cada lado e valores extremos (1e9, `MAX_SAFE_INTEGER`, `MAX_VALUE`, −1e9) |
| Modelo da Home (`homeModel`, sem DOM) | placar impossível deixa `last` nulo e mantém os números e a barra de XP; os 126 finais aparecem com o lado certo nas duas orientações; um laço de 0 a 30 em cada lado × `win`/`lose` confere `homeModel` com `isPossibleFinalScore` |
| Home montada num DOM de mentira (`installHomeLive`, 16 testes) | ligação, releitura do aparelho, virada do dia, armazenamento bloqueado e que nada é gravado nem enviado pela rede (inclusive passando 99×98, 16×15 e 0×12 pelo caminho de leitura). **O efeito visível de cada placar na tela montada só é conferido no Chromium** (`placares-real.cjs`, 36 casos), não neste bloco |
| Texto do jogo ("alarme de mudança") | onde o jogo soma placar, quanto cada jogada soma, qual é a meta, que `endGame` só vem depois de alguém chegar à meta |
| Árvore do analisador (TypeScript) | só 9 gravações no placar; ninguém grava a meta, `TT_G.score` ou a tabela de pontos de outro jeito (`+=`, `++`, desestruturação, colchetes, nome escrito com `\u`); sem texto executado como código; as nove condições de fim de partida, uma a uma; nomes usados sem declaração (uma letra trocada vira erro engolido no `endGame`); só duas gravações em `TT_G.char` (o adversário que o histórico guarda); o armazenamento do aparelho; o resto dos arquivos do cliente |

Por bloco (`vitest`): leitor do código do jogo 7, nível e XP 7, perfil guardado 10, última partida 22, portas que o texto não enxerga 9, resto do
cliente 7, data da última partida 8, o que a Home pode mostrar 18, escrever na tela 5, ligar na Home montada 16 = **109**.

Os testes de texto e de árvore **não provam o jogo**: travam o que ele é hoje, e quebram de propósito quando alguém o muda, para a regra e a
constante `MAX_AWARD` serem revistas. O que prova a regra é o modelo de todas as partidas (contra `parseLastMatch` e `homeModel`) e, no navegador de verdade, os 36 casos de `placares-real.cjs`.

### Testes que sabem falhar (mutação)

- `mutacoes/mutacoes.py`: 230 alterações propositais, uma a uma, em cópias do repositório, **221 mortos, 9 equivalentes que sobrevivem como previsto, 0 sobreviveram, 0 quebraram sem dever, 0 obsoletos**.
  Os alvos são o arquivo do motor, `homeLive.ts` (61), `home.css` (26), `GameApp.tsx` (7), `homeFocusOrder.ts` e `sponsorSlots.ts`; **nenhum mutante altera a marcação em `legacyMarkup.ts`**.
  Dos 230, 62 são **desvios** (`desvio:` no nome): 36 mudam o jogo de um jeito que passa ao histórico uma partida impossível ou falsa, ou mexe no placar, na meta ou
  no armazenamento sem a regra da Home perceber; 26 mudam `homeLive.ts` ou outro módulo do cliente (leitura frouxa do histórico, escrita no aparelho, espaço na tela etc.).
  Contra os testes do commit `39004bd` (em que as travas do jogo eram só leitura de texto; a árvore do analisador só conferia o leitor), 47 dos 62 sobreviviam
  (`mutacoes/saida-desvios-contra-testes-antigos.log`); contra os atuais, nenhum. Numa primeira passada contra os testes novos, 2 sobreviveram (`saida-desvios-contra-testes-atuais-1a-passada.log`),
  foram fechados e conferidos de novo (`saida-desvios-recheck-bom-e-horario.log`, `saida-3-mutantes-corrigidos.log`).
- `mutacoes/candidatos.py` + `candidatos-caca-2.json`: **53 desvios propostos por revisões independentes** (seis ângulos de caça, campo `lens` do JSON), cada um aplicado numa cópia e rodado contra a suíte
  (`MORTO`, `MORTO-POR-OUTRO-TESTE`, `SOBREVIVEU`, `SINTAXE-ERRO` quando nem compila). **A passada final, em `4ca2d5f`: 53 de 53 `MORTO`, nenhum sobreviveu**, com a base da cópia sem falha
  (`saida-candidatos-final.{log,json}`, com data e SHA). O caminho até lá, para quem quiser ver que os testes foram ajustados *depois* dos achados (cada log traz só as linhas por candidato, **sem cabeçalho de data e SHA**; as horas abaixo são as do arquivo):
  - `saida-candidatos-passada-1.log` (09:43 UTC, contra os testes do ramo antes do censo de `4ca2d5f`): **52 de 53 sobreviviam**. É por isso que o commit `4ca2d5f` existe;
  - `saida-candidatos-passada-A-14.log` (09:50): 14 dos candidatos, todos mortos com os primeiros testes novos;
  - `saida-candidatos-passada-2.log` (09:59): 49 mortos, **4 sobreviveram** (gravação no Storage por atribuição de propriedade no `homeLive.ts`; `endGame` que deixa de salvar por erro engolido; fim de partida pareado com a chave errada; adversário trocado por um personagem fixo);
  - `saida-candidatos-passada-3-so-os-4.log` (10:01): dos 4, 3 mortos, 1 sobrevivente (o adversário trocado). Os testes que fecham os 4 (gravações em `TT_G.char`, as nove condições de fim, a lista de nomes sem declaração) entraram no commit `4ca2d5f` (10:02), e a passada final acima deu 53 de 53.
- Os demais logs de `mutacoes/` são passadas intermediárias do `mutacoes.py`; só `saida-final.log` e `saida-candidatos-final.log` abrem com data e SHA (`4ca2d5f`). `saida-desvios-contra-testes-antigos.log` diz apenas o commit dos testes antigos (`39004bd`).

### No navegador de verdade

`ferramentas/placares-real.cjs` (Chromium, build de produção, quem entrou simulado sem banco): **36 casos, 0 fora do esperado** (`comportamento-no-navegador/placares-real.log`).

### Limites que a regra não fecha (ditos de propósito)

1. **Partida repetida com placar possível.** Os dois defeitos do motor da seção 3 gravam partida duplicada ou somada em excesso; se o placar cai
   dentro dos 126, a Home não tem como saber que é duplicada.
2. **Valor possível, mas falso, escrito por outra parte do jogo** (adversário trocado, nome trocado). A regra do placar não vê; o que existe é o
   censo da árvore (por exemplo, só duas gravações em `TT_G.char`).
3. **Código escrito de propósito para esconder uma gravação por um meio que os testes de árvore não reconhecem** (por exemplo, um nome cujas partes vêm de uma variável
   ou de um dado, e não de textos literais juntados por `join`, `+`, modelo ou `fromCharCode`) não aparece a nenhum teste de texto ou de árvore. Os exemplos com partes literais
   (candidatos 1, 2, 30 e 52 de `candidatos-caca-2.json`: `join`, `Reflect.get(globalThis, …)`, `window['Stor'+'age']`) **são** pegos, pelo teste "nenhum arquivo do cliente monta um nome
   em tempo de execução". (O comentário na linha 1937 de `homeLive.test.ts` descreve esse limite de forma mais ampla do que é; não o alterei para não mudar o SHA do código medido.)
   A proteção, no que escapa, é a regra da própria Home (126 placares, independente do jogo) e a revisão do PR.
4. Se alguém ligar ou desligar "Truco a 15" no meio de uma partida: o placar é julgado como o de qualquer outra e aparece se couber em uma das metas.

## 2. P2-20-04 — "no-regression" do online 1×1 (missão 2): PR separado, a partir da `main`

O teste de navegador foi tirado deste PR e vive no **PR #22** (rascunho, ramo `claude/e2e-acesso-1v1-estabilizar-376uaj`, a partir da `main` `78f16dc`).
Relatório completo, protocolo (gravado antes de medir), ferramentas e resultados: `auditorias/e2e-acesso-1v1/` naquele PR. Resumo do que ele diz, sem nota:

| Experimento (banco novo e servidor novo em cada execução, ordem alternada; 30 pares, exceto E1b com 12 e G1 com 10) | Resultado |
|---|---|
| E1a: script original × script novo, os dois na `main` | **15/30 × 30/30** (p = 0,00006); as 15 falhas do original são "carta sem imagem" |
| **E2: script novo, `main` × `integrado`** (a medição principal) | **30/30 × 29/30** (p = 1,0). A única falha (par 17) é um `game_state` antigo que chega 0,9 ms depois do `round_result` e faz o histórico desenhado voltar à 1ª vaza por ~50 ms; o estado guardado não se perde; servidor e jogo são byte a byte iguais nos dois lados |
| E3: script original, `main` × `integrado` | 19/30 × 19/30 (p = 1,0): "carta sem imagem" 10 em cada lado; "online 1×1" 1 na `main`, 2 no `integrado` |
| E1b: original × novo sob carga (12 pares, exploratório) | 4/12 × 12/12 (p = 0,008) |
| **G1: portão no código final** (10 pares, script novo, `main` × `integrado`; critério e plano de falha escritos **antes** de rodar: `e2e-portao/DEFINICAO-ANTES-DE-RODAR.md`) | **10/10 × 9/10** (p = 1,0). A falha (par 5, `integrado`, "online 1×1") é, **pela leitura do código e do registro de voo**, uma jogada legítima recusada porque a gravação da jogada anterior ainda estava em voo (o servidor não registra a perda de versão e o registro de voo não guarda a resposta à jogada: é leitura, não observação direta); o mecanismo foi **reproduzido sob demanda na `main` e no `integrado`**, 5 de 5 nos dois (abaixo). Não repeti a falha nem aumentei a amostra, e G1 não foi somado ao E2 |

- **"Carta sem imagem"** (a oscilação que o parecer citava) é do teste: injetava a mão antes da primeira distribuição, que a sobrescrevia. O script novo espera a primeira mão: **0 falhas em 102 execuções** contra 43 de 102 do original.
- **O que NÃO está demonstrado.** Nenhum teste de 30 pares prova "sem regressão" (uma queda de 95% para 85% só seria acusada em 10% das vezes). E2 e G1 ficam separados nas tabelas (E2 29/30 × 30/30, p = 1,0; G1 9/10 × 10/10, p = 1,0), como o protocolo mandava. **A soma deles, feita depois de ver o G1 e fora do protocolo, é só descritiva:** com o script novo, o `integrado` falhou 2 de 40 pares e a `main` 0 de 40 (2 pares discordantes, os dois a favor da `main`; McNemar exato p = 0,5). Somando E2 e E3 em "online 1×1" (scripts diferentes em cada um, só como referência), o `integrado` falhou 3/60 e a `main` 1/60 (p = 0,5). O intervalo não exclui um aumento pequeno ou moderado, e o gravador de voo do script novo (que o original não tem) também pode mexer na temporização. **Por isso não afirmo "sem regressão".**
- **O que se apoia no argumento causal, e só nele:** servidor (`dist/index.js`) e jogo (o arquivo do motor) são byte a byte iguais nos dois builds medidos (`main` e `integrado`; o ramo deste PR, que ainda parte da `main` antiga, **não** tem o mesmo servidor nem o mesmo motor da `main`); a Home só lê `truco_P5` e `truco_hist` e escreve em nós dela (`diffs/`); as duas falhas do `integrado` com script novo têm registro de voo e estão em código do servidor idêntico nos dois lados (um estado antigo entregue depois de um novo). Isso explica as falhas, **não prova que a Home não muda a temporização** (por exemplo, a hora em que a página pede e joga). Com 40 pares, o poder para separar acaso de um efeito pequeno é baixo.
- **A corrida de gravação** (defeito 4, seção 3) é um achado do portão: existe na `main`, e a reprodução recusa a 2ª jogada em 5 de 5 nos dois builds quando a linha da sala é segurada por 800 ms (controle sem segurar: as duas aceitas em 5 de 5). Isto prova o mecanismo, **não a frequência** sem a linha segurada.
- A máquina não esteve quieta o tempo todo: trabalho meu em paralelo que, **segundo o que declaro e sem registro guardado**, ficou fixado num núcleo e com `nice 19`; só as janelas a partir de 09:49Z foram anotadas com horário (as do E1a e do E2 não). Dito no relatório do PR #22, seção 6.
- O `integrado` é um **build de medição local** (`main` + só o trecho da Home + o código final deste PR): **não é a missão 3**, não será publicado. Os arquivos da Home dele (`homeLive.ts`, `home.css`, `homeFocusOrder.ts`, `GameApp.tsx`) são idênticos byte a byte aos de `4ca2d5f` (conferido por `sha256sum`); o `IDENTIDADE.txt` do G1 registra o commit local `0eadb97` (código `21ac810`, que difere de `4ca2d5f` só no arquivo de testes, que não entra no build).

## 3. Defeitos achados fora da Home e NÃO corrigidos (dois do motor, dois do servidor/jogo online)

Todos fora do que este PR pode tocar (motor, regras, servidor). Descritos em `defeitos-do-motor/LEIA-ME.md`; os dois do motor foram reproduzidos no navegador, **no build da `main` `78f16dc`**
(`repro.py`, saída `saida-main-78f16dc.jsonl`; o arquivo do motor do ramo deste PR não é o mesmo da `main`: tem o mesmo defeito, em outras linhas), o 4 foi reproduzido sob demanda (PR #22).
O Will decide se viram um PR separado; a Home já esconde o que cai fora dos 126 placares possíveis.

1. **Enter repetido na revelação do envido soma o envido de novo** (`resolveEnvido(true)` só troca a fase dentro do temporizador de 2,9 s e não tem trava na entrada). Reproduzido: falta envido valendo 11 e placar 0×1, dois Enter com 0,3 s de intervalo deixam 22×1 e gravam `22×1 win` no histórico. A Home esconde (22 passa de 20).
2. **A tecla `f` depois do fim da partida chama `endGame` outra vez** e grava uma segunda partida (reproduzido: 12×11 vitória seguida de `12×14 lose`). A Home esconde esse caso; uma repetição com placar possível aparece.
3. **Estado antigo do jogo online depois de `round_result`** (achado pela medição do E2, seção 2): o histórico das vazas volta atrás por ~50 ms. É do servidor/jogo online, idêntico no build da `main` e no `integrado` (o ramo deste PR, que ainda parte da `main` antiga, tem um `syncOnlineTrickHistory` diferente); sugestão: descartar um estado com menos vazas que o já recebido na mesma mão.
4. **Jogada legítima recusada quando a gravação da anterior ainda está em voo** (achado pelo portão G1, seção 2): em `server/socketServer.ts` **da `main` `78f16dc`** (`play_card`, linha 1391; `persistRoomState`, linha 483, caminho de perda de versão nas linhas 508 a 514; no ramo deste PR são as linhas 1189 e 323), duas gravações da mesma sala partem da mesma versão; a segunda perde, a sala adota o estado gravado (o de antes da 2ª jogada) e a jogada responde `Estado atualizado por outra instância. Tente novamente.`. Reproduzido na `main` e no `integrado` (5 de 5 segurando a linha por 800 ms; 0 de 5 sem segurar). Sala consistente, jogada desfeita, frequência real não medida. Sugestão: uma fila de gravação por sala, ou reaplicar a jogada sobre o estado gravado.

Caminhos que hoje ninguém executa e que a Home deixa travados por teste (se um dia ligarem, o teste quebra): `saveGameState` usa um nome (`G`) que não existe e o erro é engolido; `Object.assign(TT_G, savedG)`; `Object.assign(TT_G, data.state)`; `applyNetMove`.

## 4. Portões finais (missão 4)

Todos rodados no código final desta rodada (`homeLive.ts` e testes em `4ca2d5f2ae45e25aa13cb6ebfe372cdf34a9843d`; do código ao head só mudam arquivos em `auditorias/`).
Os logs de `gates/`, `mutacoes/saida-final.log`, `mutacoes/saida-candidatos-final.log` e `comportamento-no-navegador/` abrem com a data e o SHA em que rodaram; os de `varredura/` **não** têm cabeçalho
(os horários estão em `varredura/tempo.txt`; o build é o mesmo de `4ca2d5f`).

| Portão | Resultado | Log |
|---|---|---|
| `pnpm check` (tsc) | saída 0 | `gates/check.log` |
| `pnpm build` | saída 0 | `gates/build.log` |
| `pnpm test`, sem MySQL | 50 arquivos passam, 2 pulados; **591 testes passam, 21 pulados** (20 pedem MySQL real; 1, em `server/pilas.test.ts`, pede `MERCADO_PAGO_ACCESS_TOKEN`) | `gates/test-sem-mysql.log` |
| `pnpm test`, com MySQL real (banco descartável, apagado depois) | 52 arquivos passam; **611 passam, 1 pulado** (o do Mercado Pago) | `gates/test-com-mysql.log` |
| Integração MySQL (torneio 16, ranking 4) | **20 de 20** | `gates/mysql-it.log` |
| Mutação (`mutacoes.py`) | **221 mortos, 9 equivalentes que sobrevivem como previsto, 0 sobreviveram, 0 quebraram sem dever, 0 obsoletos** | `mutacoes/saida-final.log` |
| Desvios propostos por revisões independentes (`candidatos.py`) | **53 de 53 `MORTO`, nenhum sobreviveu**, com a base da cópia sem falha | `mutacoes/saida-candidatos-final.log` |
| Navegador de verdade: placares possíveis e impossíveis (Chromium, build de produção; as duas orientações, formato guardado, `win`/`lose` trocados) | **36 casos, 0 fora do esperado** | `comportamento-no-navegador/placares-real.log` |
| Navegador de verdade: armazenamento ilegível, bloqueado, incoerente, data futura, histórico com lixo | 12 casos, todos como esperado; o único erro de página (1) é o do caso `window.localStorage` lança `SecurityError`, mensagem `bloqueado`, igual ao da rodada 2, que a `main` `48706f1` também tem (a pilha não foi registrada) | `comportamento-no-navegador/armazenamento-real.log` |
| Varredura visual: 6 estados × claro/escuro × movimento normal/reduzido × tamanho de letra 100/125/150/200% × 15 larguras de 320 a 2560 px | **96 combinações, 1440 medições, 0 com problema** | `varredura/varredura2-final.log` |
| Tab / Shift+Tab, celular em pé e computador (11 medições por combinação, 9 tamanhos distintos de 320×568 a 1920×1080; 390×844 e 1366×768 entram duas vezes) | **32 combinações, 352 medições, 0 com problema** | `varredura/teclado-final.log` |
| Tab / Shift+Tab, celular deitado (13 tamanhos, de 568×320 a 1024×520, com as alturas de 519 a 521) | **24 combinações, 312 medições, 0 com problema** | `varredura/teclado-paisagem.log` |
| Tab / Shift+Tab no WebKitGTK (MiniBrowser 2.52.6): 2 estados × 9 pedidos de tamanho, que resultam em 6 larguras distintas (447, 768, 1023, 1024, 1366, 1920; 320 e 390 viram 447 pela largura mínima do MiniBrowser) | **18 execuções, 28 paradas em cada, 0 com problema** (`reading-flow` não existe nesse navegador: exercita o caminho em JavaScript) | `varredura/webkit-teclado.log` |
| E2E acesso e online 1×1, no código final (G1, 10 pares) | `main` 10/10, `integrado` 9/10 (p = 1,0); falha explicada na seção 2 | PR #22, `resultados-resumo/G1/` |

Os horários da varredura, do teclado em pé (só o fim), do teclado deitado e do WebKitGTK estão em `varredura/tempo.txt`; os dos outros portões estão no cabeçalho e no rodapé de cada log.
As ferramentas da varredura e do teclado são as da rodada 2 (`auditorias/pr-20/rodada-2/ferramentas/`), sem mudança; as duas de navegador desta rodada estão em `ferramentas/`.

## 5. Limites desta evidência (ditos de propósito)

- **Firefox e Safari de verdade não foram validados.** Aqui o Playwright não baixa Firefox nem WebKit, e o WebKitGTK (MiniBrowser) **não é o Safari**: ele só confere o teclado (Tab e Shift+Tab: ordem, cobertura,
  foco visível e dentro da tela). Cores, fontes, `100dvh`, barra do iOS, `localStorage` em modo privado do Safari e o teclado do celular ficaram sem prova. O que foi medido em navegador foi no Chromium (build de produção) e,
  para o teclado, também no WebKitGTK.
- **"Sem regressão" no online 1×1 não está demonstrado** (seção 2): na soma descritiva E2 + G1 (feita depois de ver o G1, fora do protocolo), 2 falhas do `integrado` em 40 pares contra 0 da `main`, p = 0,5; separados, E2 e G1 dão p = 1,0 cada; o poder é baixo; a máquina não esteve quieta; só as janelas a partir de 09:49Z foram anotadas, e as do E1a e do E2 não têm essa anotação. O que sustenta a conclusão é o argumento causal, que **não prova** ausência de efeito de temporização.
- O `integrado` é um build de medição local; **não é a integração com a `main`** (missão 3) e o PR continua com o conflito em `legacyMarkup.ts`.
- **Mutação e candidatos provam que os testes pegam aquelas alterações**, não que todo erro possível seria pego. Os mutantes são meus; os 53 candidatos vêm de revisões independentes (seis ângulos de caça, campo `lens` do JSON), e o julgamento de quais são equivalentes (9) está no log, um a um, pelo nome de cada mutante (só 2 trazem a justificativa no nome).
- Os 126 placares valem para as duas metas do jogo hoje (12 e 15) e para `MAX_AWARD = 6`; se o jogo mudar isso, os testes de texto e de árvore quebram de propósito para a regra ser revista. Os limites que a regra não fecha estão no fim da seção 1.
- O MySQL dos testes de integração é um MySQL local descartável, não o TiDB de produção. Nada foi publicado, migrado nem implantado.
- As ferramentas `.js` da rodada 2 (`teclado.js`, `varredura2.js`, `estados.js`) usam `require`, e o `package.json` do projeto é `"type": "module"`: **não rodam dentro do repositório**; rodam de uma cópia da pasta `ferramentas/` fora dele,
  com `NODE_PATH=$(npm root -g)`. Nesta rodada rodaram assim, de uma cópia na pasta de trabalho da sessão (o caminho não ficou registrado nos logs).

## 6. Como repetir

Os comandos partem da raiz do repositório, no código `4ca2d5f` (ou no head, que só acrescenta `auditorias/`). `VAPID_PUBLIC_KEY` precisa ter **pelo menos 40 caracteres** (`server/pushConfig.ts` recusa menos) para `server/pushConfig.test.ts`; a rodada usou 60.

```bash
export VAPID_PUBLIC_KEY=$(printf 'A%.0s' {1..60})
pnpm check && pnpm build && pnpm test      # 591 passam, 21 pulados (20 pedem MySQL real; 1 pede MERCADO_PAGO_ACCESS_TOKEN)

# testes com MySQL real: um banco descartável, que já precisa ter o esquema (migrações de drizzle/) e aceitar TLS;
# com MySQL em Docker, exporte também NODE_EXTRA_CA_CERTS=<ca.pem do contêiner>. Apague o banco depois.
export MYSQL_IT_DATABASE_URL='mysql://<usuario>:<senha>@127.0.0.1:3306/<banco_descartavel>'
pnpm test                                  # 611 passam, 1 pulado (o do Mercado Pago)

# mutação (cada alteração roda numa cópia do repositório, em /tmp/arena)
REPO=$PWD python3 auditorias/pr-20/rodada-3/mutacoes/mutacoes.py
REPO=$PWD python3 auditorias/pr-20/rodada-3/mutacoes/candidatos.py \
   auditorias/pr-20/rodada-3/mutacoes/candidatos-caca-2.json /tmp/candidatos-saida.json

# navegador de verdade: servidor de produção (porta 3100) + as ferramentas (Playwright, Chromium)
PORT=3100 NODE_ENV=production JWT_SECRET=x node dist/index.js &
export NODE_PATH=$(npm root -g)
node auditorias/pr-20/rodada-3/ferramentas/placares-real.cjs 3100 /tmp/placares-real.json   # o .json só sai com o 2º argumento; o resumo vai ao terminal
node auditorias/pr-20/rodada-3/ferramentas/armazenamento-real.cjs 3100

# varredura visual e teclado: as ferramentas da rodada 2 precisam rodar fora do repositório (type: module), com caminho de saída absoluto
cp -r auditorias/pr-20/rodada-2/ferramentas /tmp/ferr-r2
bash /tmp/ferr-r2/final.sh /tmp/saida-varredura                      # varredura (96) e teclado em pé (32); o script usa a porta 3100
cd /tmp/ferr-r2 && LARGURAS='[[568,320],[667,375],[740,360],[844,390],[844,519],[844,520],[844,521],[896,414],[932,430],[1023,519],[1023,521],[1023,600],[1024,520]]' \
  node teclado.js 3100 /tmp/saida-varredura/teclado-paisagem.json visitante-sem-historico,jogador,extenso   # teclado deitado (24)
cd /tmp/ferr-r2 && xvfb-run -a python3 webkit-teclado.py 3100 /tmp/saida-varredura/webkit-teclado.json    # WebKitGTK (precisa de selenium e do WebKitWebDriver)

# diffs: os arquivos guardados foram gerados em 4ca2d5f, com origin/main = 78f16dc (git fetch antes).
# Para repetir byte a byte, `git checkout 4ca2d5f` antes; no head com evidências mudam shas.txt, commits-da-rodada-3.txt e os .stat de auditorias.
bash auditorias/pr-20/rodada-3/diffs/gerar-diffs.sh
```

O relatório do e2e do online 1×1 e como repetir a medição estão em `auditorias/e2e-acesso-1v1/README.md` (seção 7); o protocolo completo, gravado antes de medir, em `auditorias/e2e-acesso-1v1/PROTOCOLO.md` (PR #22).

## 7. O que há nesta pasta

| Caminho | O que é |
|---|---|
| `diffs/` | `shas.txt` (SHAs completos), `incremental-codigo.stat.txt` e `incremental-homeLive.ts.diff` (desde `77ffd24`), `incremental-auditorias.stat.txt`, `vs-base.stat.txt` e `vs-main-tres-pontos.stat.txt` (contra a base e contra a `main`), `vs-base-areas-intocadas.stat.txt` (vazio de propósito), `arquivos-do-pr.txt` e `arquivos-que-a-main-mudou-desde-a-base.txt` (as duas listas de que sai `arquivos-nos-dois-lados.txt`: o que o PR e a `main` mudaram, `README.md` e `legacyMarkup.ts`), `commits-da-rodada-3.txt`, `gerar-diffs.sh` |
| `gates/` | os logs da seção 4 (check, build, testes com e sem MySQL, integração MySQL) |
| `mutacoes/` | `mutacoes.py`, `candidatos.py`, `candidatos-caca-2.json`; as passadas finais (`saida-final.log`, `saida-candidatos-final.{log,json}`) e as intermediárias (`saida-candidatos-passada-*.log`, `saida-desvios-*.log`, `saida-3-mutantes-corrigidos.log`, `saida-completa.log`, `saida-sintaxe-dos-mutantes.log`), inclusive os desvios que sobreviviam aos testes antigos |
| `comportamento-no-navegador/` | `placares-real.{log,json}` e `armazenamento-real.log` |
| `varredura/` | varredura, teclado em pé e deitado, WebKitGTK (`.log` e `.json` de cada), `tempo.txt` |
| `ferramentas/` | `placares-real.cjs`, `armazenamento-real.cjs` |
| `defeitos-do-motor/` | `LEIA-ME.md` (os quatro defeitos), `repro.py`, `saida-main-78f16dc.jsonl` |
| `e2e-portao/` | `DEFINICAO-ANTES-DE-RODAR.md` (escrita antes do G1) |
| `confere-trecho.json`, `confere-trecho-main-atual.json` | fora do trecho da Home, `legacyMarkup.ts` é igual ao da base; o trecho da Home da `main` atual é igual ao da base |
| `revisao-adversarial-veredictos.json` | 86 veredictos da revisão independente que atacou os testes que só liam o texto do jogo (commit `39004bd`, linha de base de 75 testes verdes). A caça contra a camada da árvore está em `mutacoes/candidatos-caca-2.json` (53 candidatos) e no resultado `mutacoes/saida-candidatos-final.{log,json}` |

Fora desta pasta: o relatório e as ferramentas do e2e (`auditorias/e2e-acesso-1v1/`, PR #22) e, em `/mnt/project-files/`, os resultados brutos das medições e o resumo para a auditoria.
