# `e2e-acesso-1v1` — estabilizar o teste e medir se a Home do PR #20 o piora

Este PR muda **um** arquivo executável, `scripts/e2e-acesso-1v1.py` (o teste de navegador de acesso, Gauchão, carta sem imagem e
online 1×1), e acrescenta a medição que o parecer do GPT pediu sobre o PR #20 (achado P2-20-04, em paráfrase: a ausência de regressão do
online 1×1 não estava demonstrada, e a `main` também falha; o texto do parecer não está neste repositório). Não toca em jogo, motor,
servidor, Home, cartas, regras, banco nem dependências.
**Nada aqui é nota de mim mesmo**: são o que se mediu, como, e o que não se pode afirmar.

Origem: `main` `78f16dcb3952c277089c977082a300fed926b9df`. O protocolo (`PROTOCOLO.md`) foi commitado antes de qualquer uma das 204 execuções
do desenho (E1a, E2, E3 e E1b; commit `f6748d69e58a401dbe327a3116bf2296dbf915e9`) e não foi alterado depois. A rodada de portão da seção 9 (mais 20 execuções) foi definida depois e fica fora do desenho. Diagnósticos exploratórios anteriores existiam
(as três séries da rodada 2 do PR #20 e `diag_original.py`) e não fazem parte do desenho.

## 1. O que o script novo muda (e o que não muda)

| Mudança | Por quê |
|---|---|
| Espera a primeira mão (`TT_G.handNo >= 1` e três cartas na mão do jogador, `#p-hand .hc`) antes de injetar a mão sintética do passo "carta sem imagem" | O jogo adia a primeira distribuição até a lista de patrocinadores responder (`sponsorSlots.ts`, `dealWrapper`, 25 a 35 ms) e essa distribuição **sobrescreve** a mão injetada. O teste injetava cedo demais. Causa estudada na rodada 2 do PR #20 (`auditorias/pr-20/rodada-2/estabilidade/` naquele PR) |
| No "online 1×1", antes de conferir o histórico das vazas, espera o estado oficial (`settle`: a página alcançar o estado do anfitrião, até 15 s; estourar reprova) e, em separado, a etiqueta da 1ª vaza (mesmo limite de 15 s; se estourar, o script segue e a asserção decide). São **quatro** pontos de espera: antes da recarga com uma carta na mesa (sub-etapa do passo online 1×1), antes da recarga depois da 1ª vaza, antes da queda e depois da reconexão | Conferir o histórico antes de o estado chegar leu `[]`; passa a esperar o mesmo que o jogador espera. As expressões das asserções não mudam, mas a leitura depois da reconexão passa a acontecer depois dessa espera: um histórico que volta atrás e se corrige dentro dela já não é visto por aquela asserção. "Sem alargar o que se aceita" é um julgamento, não uma medida |
| Registro de voo **do passo "online 1×1"** (sala, mão, `roundWins`, eventos recebidos e enviados, reconexões, renderizações, estado do histórico), gravado em `DIAG_DIR` quando o passo falha, ou também quando passa se `DIAG_SEMPRE=1` (que precisa de `DIAG_DIR`) | Separar atraso de desenho, perda de informação e divergência de ordem. `comparar.py` define `DIAG_DIR` em toda execução e `DIAG_SEMPRE` em nenhuma: só as falhas foram gravadas (um registro nas 204 execuções do desenho, o do par 17 do E2; a rodada de portão da seção 9 gravou outro, o do par 5). **O gravador fica ligado em toda página do 1×1 do script novo**, mesmo sem `DIAG_DIR`, e embrulha de forma síncrona funções do jogo (`syncOnlineTrickHistory`, `rememberOnlineTrick`, `renderOnlineDoneTricks`) com `JSON.stringify` e `querySelectorAll` dentro; o script original não tem nada disso. Ele não muda o que o teste confere, mas **pode mudar a temporização em milissegundos** (seção 6, item 4) |

**Não muda:** nenhuma expressão de asserção foi removida ou afrouxada; `TIMEOUT` continua 15 000 ms; histórico incompleto continua reprovando;
nenhuma regra do jogo é tocada. O script antigo está guardado, sem alteração, em `auditorias/e2e-acesso-1v1/scripts/e2e-acesso-1v1.original.py`, para a comparação.

## 2. Como se mediu (resumo; o protocolo completo está em `PROTOCOLO.md`)

- Quatro peças fixas e identificadas por hash em `resultados-resumo/IDENTIDADE.txt`: `main` (build da `main`), `integrado`
  (a `main` com **só o trecho da Home** do `legacyMarkup.ts` trocado pelo do PR #20, mais o código final do PR: **build local de
  medição, NÃO é a integração da missão 3 e não será publicado**), script `original` e script `novo`.
- Cada execução: banco novo e descartável (esquema copiado de um modelo migrado, 0 linhas), servidor novo, o script inteiro num Chromium
  novo, servidor parado e banco apagado. Pares **alternados** (quem roda primeiro troca a cada par), uma execução por vez.
- Passou = saída 0 e nenhum passo `FALHOU`. A unidade é a execução inteira. Nenhuma falha foi descartada ou repetida; nenhuma execução inválida
  ocorreu (servidor sempre subiu e o banco sempre ficou com as 33 tabelas).
- Estatística: Wilson 95% por lado e McNemar exato bilateral nos pares discordantes. O número de pares dos experimentos do desenho (30; 12 em E1b) foi fixado antes
  e **não foi aumentado** depois de ver nenhum resultado. A rodada de portão G1 (10 pares, seção 9) veio depois dos resultados, foi definida antes de rodar e fica à parte.

| Id | Lado A | Lado B | Pares | Para responder |
|---|---|---|---|---|
| E1a | script original na `main` | script novo na `main` | 30 | o script novo é mais estável? (sem carga forçada; máquina não isolada, ver seção 6) |
| E2 | script novo na `main` | script novo no `integrado` | 30 | **regressão (principal)** |
| E3 | script original na `main` | script original no `integrado` | 30 | regressão com o teste que o parecer citava |
| E1b | script original na `main` | script novo na `main` | 12, com 4 processos ocupando a CPU | a diferença aparece sob estresse? (exploratório) |

## 3. Resultados

Tabelas de `ferramentas/resumo.py` sobre `resultados.jsonl` (cópias em `resultados-resumo/`). Intervalo = Wilson 95%; p = McNemar exato bilateral.
**204 execuções** (E1a 60, E2 60, E3 60, E1b 24); a rodada de portão da seção 9 (20 execuções) **não está nas 204 nem nestas tabelas**. Nenhuma foi invalidada (o servidor sempre subiu; o banco sempre ficou com 33 tabelas e 0 linhas),
nenhuma foi repetida e nenhuma falha foi descartada.

### E1a — o script novo é mais estável? (`original` × `novo`, os dois na `main`, sem carga forçada, máquina não isolada: carga mediana 1,36 e máxima 3,06; ver seção 6; 30 pares)

| | passou inteira | "carta sem imagem" | "online 1×1" |
|---|---|---|---|
| original | 15/30 (50%; IC 33–67%) | 15/30 | 30/30 |
| novo | **30/30** (100%; IC 89–100%) | 30/30 | 30/30 |

Pares: 15 só o novo passou, 0 só o original passou, 15 ambos passaram, 0 ambos falharam; **p = 0,00006**. As 15 falhas do original são todas "carta sem imagem".
Quem rodou primeiro não explica: novo 15/15 em 1º e 15/15 em 2º; original 7/15 em 1º e 8/15 em 2º.

### E2 — regressão com o script novo (`main` × `integrado`, 30 pares) — a medição principal

| | passou inteira | acesso e Gauchão | carta sem imagem | online 1×1 |
|---|---|---|---|---|
| main | **30/30** (100%; IC 89–100%) | 30/30 | 30/30 | 30/30 |
| integrado | 29/30 (96,7%; IC 83–99%) | 30/30 | 30/30 | 29/30 |

Pares: 29 ambos passaram, **1 só a main passou**, 0 só o integrado passou; **p = 1,000**. A única falha é a do par 17 (`integrado`, 2º lugar), no "online 1×1":
`1v1 p2: vaza 2 sem a etiqueta certa logo após o resultado: {'n': 2, …, 'hand': 'p2', 'reloads': 0, 'tags': ['1ª vaza: tua']}` (as reticências marcam o corte). A causa está lida no registro de voo (seção 4): **não é perda de informação**; o código que a produz (servidor e `game-runtime.js`) é byte a byte igual nos dois builds, e esta amostra não separa um build do outro.

### E3 — regressão com o script original (o teste que o parecer citava; `main` × `integrado`, 30 pares)

| | passou inteira | acesso e Gauchão | carta sem imagem | online 1×1 |
|---|---|---|---|---|
| main | 19/30 (63,3%; IC 46–78%) | 30/30 | 20/30 | 29/30 |
| integrado | 19/30 (63,3%; IC 46–78%) | 30/30 | 20/30 | 28/30 |

Pares (execução inteira): 12 ambos passaram, 7 só o integrado passou, 7 só a main passou, 4 ambos falharam; **p = 1,000**. "Carta sem imagem" falhou 10 vezes em cada lado (a oscilação conhecida
do script original). "Online 1×1": falhou 1 vez na `main` (par 14) e 2 no `integrado` (pares 14 e 23); os três com `antes da queda, a 1ª vaza deveria estar no histórico: []`. O par 14 falhou **nos dois lados**.
No E3, quem rodou em 2º lugar passou menos com o script original: 14/30 contra 24/30 em 1º (`main` 8/15 contra 11/15; `integrado` 6/15 contra 13/15; Fisher exato bilateral p = 0,015, análise feita **depois** dos dados, fora do protocolo e sem correção para comparações múltiplas). No E1a, com o mesmo script, não apareceu (7/15 em 1º e 8/15 em 2º); no E1b, na mesma direção do E3 (3/6 em 1º e 1/6 em 2º, n pequeno). Somando as três séries do script original, 34/51 em 1º e 23/51 em 2º (Fisher p = 0,046, cálculo meu **depois** dos dados). A evidência é, portanto, dúbia, e a causa do efeito é desconhecida (a carga do minuto não difere por posição). O protocolo alterna a ordem dos pares, e por isso **a exposição à posição é igual nos dois lados** (15 execuções de cada lado em cada posição); o efeito observado foi maior no `integrado` (13/15 → 6/15, 7 a menos) que na `main` (11/15 → 8/15, 3 a menos), sem significância separada.

### E1b — o mesmo, sob carga (`original` × `novo`, ambos na `main`, 12 pares, 4 processos ocupando a CPU; exploratório)

| | passou inteira | carta sem imagem | online 1×1 |
|---|---|---|---|
| original | 4/12 (33%; IC 14–61%) | 4/12 | 11/12 |
| novo | **12/12** (100%; IC 76–100%) | 12/12 | 12/12 |

8 pares só o novo passou, 0 só o original passou; p = 0,008. Carga mediana ao iniciar: 5,8 (as outras: 1,4). A falha de "online 1×1" do original foi `1v1-espera-esgotada` (tempo limite de 15 s, causa não determinada: o original não grava registro de voo).

## 4. A causa de cada falha (o protocolo pede "aplicação, script, ambiente ou não determinada")

| Falha | Onde | Quantas | Causa | Classe | Como se sabe |
|---|---|---|---|---|---|
| "carta sem imagem" (tempo limite de 15 s em 40 das 43; em 3 das 43 a asserção `imagem:` achou o 7 de Espadas **com** a arte, `failed False, caption False, art True`) | script original: E1a 15, E3 20 (10 + 10), E1b 8 | 43 | a primeira distribuição (adiada pelo `dealWrapper` até a lista de patrocinadores responder) sobrescreve a mão que o teste injetou | **script** | com a espera pela primeira mão, **0 falhas em 102 execuções** do script novo (E1a 30, E2 60, E1b 12) contra 43 de 102 do original (E1a 30, E3 60, E1b 12); só no E1a, pareado, 15 × 0, p = 0,00006. O mesmo nas duas versões do app: E3, 20/30 nos dois |
| `antes da queda, a 1ª vaza deveria estar no histórico: []` | script original, E3: `main` 1, `integrado` 2 | 3 | o teste lê o histórico antes do estado oficial chegar à página | **script, provável** | o script novo espera o estado e a etiqueta e tem **0 falhas desse tipo em 102 execuções**; o original não grava registro de voo, então não há prova direta. O par 14 do E3 falhou nesse passo **nos dois lados** (`main` e `integrado`, em instantes diferentes e fora das janelas anotadas), o que combina com uma causa comum ao par, e não com o build |
| `1v1-espera-esgotada` (tempo limite de 15 s) | script original, E1b | 1 | não determinada | **não determinada** | sem registro de voo. É a mesma categoria da falha do G1 (seção 9); o E1b rodou com 4 processos ocupando a CPU, o que poderia alongar a gravação no banco: mecanismo possível, **não demonstrado** (o servidor não registra a perda de versão) |
| `vaza 2 sem a etiqueta certa logo após o resultado` | script novo, E2, `integrado` | 1 | um `game_state` **antigo** (1 vaza) chega 0,9 ms depois do `round_result` (2 vazas) e o histórico desenhado volta a mostrar só a 1ª vaza por 48 ms, até chegar o estado certo | **aplicação, já existente (servidor/jogo)** | registro de voo `resultados-resumo/E2/diagnostico-par17-integrado.txt`; o estado guardado nunca encolheu (`guardado n=[1, 2]` o tempo todo); o servidor e o jogo (`dist/index.js`, `game-runtime.js`) são **byte a byte iguais** nos dois lados |

O que o registro do par 17 mostra, em milissegundos a partir do `round_result` (página p2, sem recarga): −5,5 a página pede o estado (`sync_game_state`); −1,1 chega o estado novo
(2 vazas); 0,0 chega o `round_result`; **+0,9 chega um estado com 1 vaza** (provavelmente a resposta ao pedido de −5,5 ms, com o estado de antes da vaza fechar; o registro não diz de qual pedido veio); +1,1 o histórico é redesenhado só com a 1ª vaza;
+49,2 chega o estado certo e o histórico volta. O teste lê o DOM no instante seguinte ao resultado (a mesma checagem "logo após o resultado" do script original, mantida) e pega o desenho errado.
Esse defeito de ordem no estado do jogo online está em código que é **idêntico** na `main` e no `integrado` (servidor e `game-runtime.js`); nenhum arquivo da Home participa dele no código lido, mas isto é inferência de código, e não algo que a amostra mostre. Fica registrado para quem cuidar do servidor/jogo (não corrigido aqui). Taxa observada com o script novo, **sem contar o G1**: 1 caso em 30 execuções no `integrado` (E2); 0 em 72 na `main` (E1a 30, E2 30, E1b 12). Com cerca de 90 resultados de vaza por execução, é uma ocorrência em ~2 700 no `integrado` contra 0 em ~6 500 na `main`: não dá para separar um build do outro. A rodada de portão (seção 9) acrescentou 1 falha em 10 no `integrado` e 0 em 10 na `main`, de outra forma, na mesma família; com ela, o script novo tem 2 falhas em 40 execuções no `integrado` pareado e 0 em 82 na `main` (72 mais 10).

## 5. O que se pode e o que não se pode afirmar

**Pode** (e é o que os dados sustentam):

1. O script novo é mais estável que o original, **medido** (E1a, p = 0,00006; E1b, p = 0,008) e com causa conhecida (a corrida entre a injeção da mão e a primeira distribuição). A falha do passo "carta sem imagem" do script original (33% a 67% conforme o experimento: E3 33%, E1a 50%, E1b 67% sob carga; 43 de 102 = 42% no total) some com o script novo: 0 falhas em 102 execuções, na `main` (72) e no `integrado` (30).
2. Com o **mesmo teste** (e uma máquina que, pela seção 6, **não** esteve quieta), **não se detectou diferença** entre o `integrado` e a `main`: E2 29/30 × 30/30 (p = 1,0) e E3 19/30 × 19/30 (p = 1,0). A única falha do `integrado` no E2 tem causa lida e está em código que é idêntico nos dois lados. A rodada de portão da seção 9 (à parte, definida antes de rodar) deu 9/10 × 10/10 (p = 1,0), com uma segunda falha do `integrado`, também lida no registro de voo e também em código idêntico. **Soma descritiva, feita depois de ver o G1 e fora do protocolo** (que mandava não somar o G1 ao E2): 2 falhas contra 0 em 40 pares com o script novo (p = 0,5). Ela enfraquece, e não reforça, a leitura de que não há efeito.
3. **Argumento causal** (a parte que não depende de amostra, mas é argumento de código, não igualdade de bytes do navegador inteiro): o que o PR #20 muda em relação à `main` está em `auditorias/pr-20/rodada-3/diffs/` **no PR #20** (gerado por `gerar-diffs.sh`). O servidor (`dist/index.js`) e o jogo (`game-runtime.js`), onde ficam sala, mão, vazas, histórico e reconexão do online 1×1, são **byte a byte iguais** nos dois builds (`resultados-resumo/IDENTIDADE.txt`). No navegador, o que muda são os arquivos que montam a Home (`index.html`, `GameApp-*`, `index-*`, a marcação da Home, `homeLive`, `homeFocusOrder`, `home.css` com todo seletor sob `#home`) e as imagens `arte/home/*`. Os módulos novos da Home só leem `truco_P5` e `truco_hist` e escrevem texto, largura da barra, `hidden` e `data-res` em nós `hm-*` da própria Home (o `homeFocusOrder` só reposiciona `.hm-nav` e `.hm-col-d` dentro dela); observam 5 nós (`pb-wins`, `pb-lv`, `hcl-name`, `home-auth-logged`, `home-auth-cta`), e não a mesa.

**Não pode:**

- **Não** se declara "sem regressão" porque a `main` também falha: em E2 a `main` não falhou nenhuma vez.
- **Não** se pode afirmar que a taxa de falha do `integrado` é igual à da `main`. Com 30 pares o poder é baixo (tabela abaixo): uma queda de 95% para 85% só seria acusada 10% das vezes. Em "online 1×1", somando E2 e E3 (60 pares; script diferente em cada, só como referência): `integrado` falhou 3/60 (5%; IC 1,7–13,7%), `main` 1/60 (1,7%; IC 0,3–8,9%), diferença +3,3 p.p. (IC 95% pareado aproximado de −3 a +11 p.p.; McNemar p = 0,5). **Isto não exclui um aumento pequeno ou moderado**; a conclusão se apoia no item 3 (causal), não no p.
- **Não** se pode afirmar que o `integrado` não tem efeito de temporização sobre uma corrida que existe no servidor (seção 9: G1 9/10 × 10/10; na soma descritiva de E2 e G1, 2 falhas em 40 pares contra 0, p = 0,5, calculada depois de ver o G1 e fora do protocolo; o argumento causal não prova a ausência de efeito). O gravador de voo, que só o script novo tem, também pode mexer na temporização (seção 6, item 4).
- **Não** foi medido em Firefox nem em Safari real; uma máquina, Chromium, rede local.

```
Poder com 30 pares (McNemar exato bilateral, alfa 0,05)
 passa na main   passa no integrado (verdade)   poder de acusar a diferença
 95%             95%                             0%
 95%             85%                            10%
 95%             75%                            44%
 95%             65%                            78%
 95%             55%                            95%
```

## 6. Desvios do protocolo e limites da medição (todos ditos)

1. **A máquina NÃO esteve quieta o tempo todo.** O protocolo pedia "nada pesado rodando em paralelo". Durante o E1a, o E2 e o E3 o autor rodou, no mesmo computador,
   rodadas de teste e de verificação de desvios de código numa cópia do repositório (e, no começo, agentes de revisão), que, **segundo o autor** (não há registro guardado do `taskset`/`nice`), ficaram fixados no 4º núcleo e com `nice 19`;
   onde há janelas anotadas (E3) a carga do minuto confirma que rodaram (mediana 3,07 nas 14 execuções sobrepostas contra 1,23 nas outras 46); no E1a e no E2 só há os horários de arquivos, e as medianas (1,36 a 1,44) não mostram a sobreposição: o sinal está nas caudas (máximas de 4,24 no E2 e 4,09 no E3, contra 2,4 no G1). **Só as janelas a partir de 09:49 UTC (parte do E3) foram anotadas com horário** (`resultados-resumo/sobreposicoes.json`; `ferramentas/sobreposicao.py`
   marca as execuções afetadas: 14 de 60 no E3, passaram 9/14 (64%) contra 29/46 (63%) sem sobreposição). As janelas do E1a e do E2 **não foram anotadas** e não dá para reconstruí-las com precisão
   (só se sabe, pelo horário dos arquivos de saída, que houve verificações de desvios às 08:00, 08:01, 08:02, 08:48 e das 09:36 às 09:43). O E1b e o fim do E3 (a partir de 10:04) só tiveram comandos de segundos.
   O que se tem é a carga do minuto no início de cada execução (mediana e máxima): E1a 1,36 e 3,06; E2 1,44 e 4,24; E3 1,38 e 4,09; E1b 5,8 e 7,3 (de propósito).
   Como cada par roda os dois lados em sequência e a ordem alterna, a **exposição** ao trabalho paralelo fica equilibrada **em número de execuções** (no E3, as 14 execuções sobrepostas são 7 de cada lado, nos pares 1 a 7), **não em posição**: das 7 sobrepostas, o `integrado` tem 4 em 2º lugar (pares 1, 3, 5, 7) e a `main` 3 (pares 2, 4, 6), e o 2º lugar é a posição frágil do script original (2º lugar sobreposto: `main` 2/3, `integrado` 0/4). **Efeito igual não está demonstrado**: nelas a `main` passou 6/7 e o `integrado` 3/7 (as 4 falhas do `integrado` foram em 2º lugar, todas "carta sem imagem"), e as execuções sobrepostas do `integrado` duraram em média 74 s contra 58 s sem sobreposição (`main`: 63 s contra 63 s). Com 7 por lado isto não separa acaso de efeito. **A condição "máquina quieta" não foi garantida** e fica dito.
   Erro conhecido de legenda: a linha "Ordem (quem rodou primeiro no par)" dos `resumo.md` está com os nomes trocados, porque `resumo.py` ordena os lados em ordem alfabética. O certo: nos pares **ímpares** roda primeiro o lado A (`original` no E1a e no E1b, `main` no E2, no E3 e no G1), e nos pares de número par, o lado B (o `resumo.md` do G1 também está com a legenda invertida). Os números de 1º e 2º lugar saem do campo `posicao` e estão certos. O instrumento ficou congelado (hash em `IDENTIDADE.txt`), por isso a legenda não foi consertada nos arquivos.
1b. **Instrumentos.** `comparar.py`, `resumo.py`, `potencia.py` e os dois scripts de teste ficaram congelados no commit `f6748d6` (os hashes de `IDENTIDADE.txt` batem com os arquivos de hoje). `executar-lote.sh` (só encadeia E2, E3 e E1b na ordem do protocolo), `diag_ordem.py` e `sobreposicao.py` (leitura do que já foi medido) e `repro_corrida_gravacao.py` (seção 9, reprodução de um mecanismo, não medição) foram acrescentados depois e não mudam nenhuma medição.
2. **O `integrado` é um build de medição.** `main` `78f16dc` + só o trecho da Home do `legacyMarkup.ts` + o código final do PR #20; os arquivos que importam foram conferidos iguais ao ramo (`homeLive.ts`, `home.css`, `homeFocusOrder.ts`, `GameApp.tsx`, as 10 imagens). Isto **não** é a integração da missão 3 (que depende de autorização) e não será publicado. O commit local `0eadb97…` e os hashes estão em `IDENTIDADE.txt`.
3. **Uma máquina, 4 núcleos.** A carga do minuto no início de cada execução está no `resultados.jsonl` (mediana de 1,4 em E1a, E2 e E3; máxima de 4,2 em E2 e 4,1 em E3; E1b de propósito com 5,8). Em `resultados.jsonl` cada linha traz o nome do lado, o script e o nome do banco, mas não a pasta do build nem a porta (a porta é o argumento `--porta` do `comparar.py`, padrão 3401); a ligação lado → build está em `executar-lote.sh` (E2, E3 e E1b). No E1a os dois lados são a `main`, e o comando de lançamento não foi guardado, só os nomes dos lados.
4. **Registro de voo só no script novo.** As falhas do script original (E1a, E3, E1b) só têm a saída do teste e o log do servidor, então a causa delas é lida do mecanismo (a espera elimina) e não de um registro. Isso está dito na tabela. **O gravador de voo também é uma diferença de temporização entre os dois scripts**: fica ligado em toda página do 1×1 do script novo (`record=True`), instala ouvintes no socket e embrulha funções do jogo com `JSON.stringify` e `querySelectorAll` dentro; o script original não tem isso. As duas falhas do script novo ligadas a corridas (E2 par 17, estado antigo a +0,9 ms e correção a +49 ms; G1 par 5) aconteceram com o gravador ligado, e não há como separar o efeito dele; a comparação `main` × `integrado` usa o mesmo script nos dois lados, então o gravador não é uma diferença entre os lados.
5. **Dois lados, uma vez cada.** Cada experimento tem o número de pares fixado antes; não foi aumentado e nenhum lote foi escolhido.
6. **O poder é baixo.** Ver seção 5.

## 7. Como repetir

```
# builds: main (pnpm build na main) e integrado (a main com só o trecho da Home trocado); depois, na raiz deste repositório:
bash auditorias/e2e-acesso-1v1/ferramentas/executar-lote.sh <pasta da main com dist/> <pasta do integrado com dist/>
python3 auditorias/e2e-acesso-1v1/ferramentas/resumo.py resultados/E2          # tabelas
python3 auditorias/e2e-acesso-1v1/ferramentas/diag_ordem.py <falha-1v1-....json>  # ordem dos eventos em volta de uma falha
python3 auditorias/e2e-acesso-1v1/ferramentas/sobreposicao.py <janelas.json> resultados/E3/resultados.jsonl
python3 auditorias/e2e-acesso-1v1/ferramentas/repro_corrida_gravacao.py <pasta com dist/> <saida.json> --rodadas 5   # reprodução da seção 9
# o portão da seção 9 foi: python3 …/comparar.py --saida resultados/G1 --pares 10 --script scripts/e2e-acesso-1v1.py --lado main=<main> --lado integrado=<integrado>
```

Precisa de MySQL (`truco-mysql`, root/root), `NODE_EXTRA_CA_CERTS` com o `ca.pem` do contêiner (o `repro_corrida_gravacao.py` lê o caminho em `CA_PEM`, padrão `/tmp/claude-0/ca.pem`, e o passa ao servidor como `NODE_EXTRA_CA_CERTS`) e `pip install playwright` (Chromium em `/opt/pw-browsers`).
O registro completo de cada execução (`registros/`: saída do teste, log do servidor e, nas falhas do script novo, o registro de voo) tem alguns MB e fica fora do repositório; está na pasta do projeto.

## 8. Defeito que a medição achou e que fica fora deste PR

Resposta do servidor ao pedido de estado (`sync_game_state`) chegando **depois** do `round_result` que já traz a vaza fechada: o jogo online redesenha o histórico das vazas para trás por ~50 ms (o estado guardado não se perde). O código que causa isso (servidor e `game-runtime.js`) é idêntico na `main` e no `integrado`, então o defeito existe nos dois builds; foi observado uma vez no `integrado` (1 em 30) e nenhuma na `main` (0 em 82 com o script novo: 72 do desenho e 10 do G1; nenhuma execução do G1 teve este primeiro defeito). A correção proposta (descartar um estado com menos vazas que o já recebido na mesma mão) é só uma proposta, sem código nem teste, e fica para um PR separado, se o Will quiser.

Um **segundo** defeito, na mesma família (estado antigo entregue depois de um novo, aqui com a jogada perdida de verdade), apareceu na rodada de portão e está na seção 9: corrida entre duas gravações da mesma sala em `persistRoomState`.

## 9. Rodada de portão no código final do PR #20 (fora do desenho; relatada à parte)

Depois de fechar o E2, E3, E1a e E1b, o portão "e2e completo" do PR #20 foi rodado uma vez no código final da Home. A definição (10 pares, o que vale como
sucesso, o que se faz se falhar) foi escrita **antes** de rodar (`auditorias/pr-20/rodada-3/e2e-portao/DEFINICAO-ANTES-DE-RODAR.md`, no PR #20). Mesmo script novo, mesmo `comparar.py`,
`main` × `integrado`, banco novo e servidor novo em cada execução, ordem alternada; 20 execuções, 11:38 a 11:58 UTC (`resultados-resumo/G1/`). A falha não foi repetida e a amostra não foi aumentada. O resultado **não** entrou nas tabelas da seção 3 e a definição escrita antes dizia que **não seria somado ao E2**; a soma de 40 pares que aparece na seção 5 e no fim desta seção é um cálculo **descritivo, feito depois de ver o G1 e fora do protocolo**, e não um teste pré-registrado.

| | passou inteira | acesso e Gauchão | carta sem imagem | online 1×1 |
|---|---|---|---|---|
| main | 10/10 | 10/10 | 10/10 | 10/10 |
| integrado | **9/10** | 10/10 | 10/10 | 9/10 |

Pares: 9 ambos passaram, 1 só a `main` passou; p = 1,0. Carga mediana ao iniciar 1,51 (máxima 2,4; o `resumo.py` imprime 1,56, o valor central superior dos 20, e o `resumo.md` repete). Segundo meu registro, só rodaram em paralelo leituras de arquivo (agentes de conferência de texto) e comandos de segundos; **não há registro por janela para o G1**.
A falha: **par 5, `integrado`, 2º lugar, "online 1×1"**, `1v1-espera-esgotada` (a espera de 15 s por mudança na mesa depois de uma jogada de p1), **com registro de voo**
(`resultados-resumo/G1/voo-05-integrado/`; linha do tempo em `diagnostico-par05-integrado.txt`).

**O que o registro mostra** (ms a partir da ação nº 16 do teste, o clique de p1; o `play_card 3-Copas` de p1 sai a +8,9):
- p2 jogou `5-Espadas` a −174 ms e só recebeu estado do servidor a **+107,8 ms** (cerca de 280 ms de espera). Nesta partida, a volta de uma jogada (da saída de `play_card` até o `game_state` seguinte, **medida no cliente**: rede, tratamento, gravação e emissão) levou de 5,7 a 17,3 ms nas 8 primeiras jogadas e, da 9ª em diante, 7 de 8 levaram de 98 a 303 ms (a 10ª, 26 ms). A lentidão começa logo depois da queda forçada da conexão de p2 pelo teste (−5 414 ms, entre a 8ª e a 9ª jogada). O registro não mede a gravação e o log do servidor não tem horários: a causa (gravação, CPU, reconexão) **não foi medida** (a carga do minuto ao iniciar era 2,18).
- p1 não esperou a resposta ao `5-Espadas` por broadcast: a página de p1 viu a carta na mesa por uma resposta ao seu próprio `sync_game_state` (−25,5 ms) e jogou a +8,9 ms.
- A +106,5 (p1) e +107,8 (p2) chega o estado **novo** (vazas `[p2, p1]`, mesa vazia, placar 2×1). A **+111,0 (p1) e +115,1 (p2) chega um estado antigo** (vazas `[p2]`, `5-Espadas` na mesa, p1 com 2 cartas e a vez), e **todas as respostas seguintes a `sync_game_state`, de p1 e de p2, repetem o estado antigo** até o teste desistir, 15 s depois. A jogada de p1 foi desfeita (a mão de p1 voltou a ter 2 cartas e a mesa a ter só o `5-Espadas`), e a partida ficou parada na vez de p1 até o teste desistir. A página de p1 mostrou a mesa já mudada (vazas `[p2, p1]`, mesa vazia) por 4,5 ms, de +106,5 a +111,0; a espera do teste não pegou essa janela (inferência a partir do script: o registro não traz os dados da espera). O registro de voo não guarda a resposta (`ack`) do servidor à jogada; a reprodução abaixo mostra o `ack` que o mecanismo produz sob a trava forçada, **não** o que p1 recebeu no G1 (isso não ficou registrado).

**O que o código diz** (`server/socketServer.ts`, `play_card` na linha 1391 e `persistRoomState` na 483): cada jogada altera `room.state` na memória e só depois grava com `updateActiveOnlineGame(room.code, room.snapshotVersion, …)`, uma gravação otimista por versão.
Se a jogada de p2 ainda está gravando quando a de p1 chega, as duas gravações partem da mesma versão `V`; a de p2 termina antes e leva o banco a `V+1`, a de p1 perde a versão, e o caminho de perda (`persistRoomState`, linhas 508 a 514) **troca `room.state` pelo estado gravado, que é o de antes da jogada de p1**, e `persistAndEmitGameState` o emite para os dois. É o que o registro mostra: o estado novo a +106,5 ms (p1) e +107,8 ms (p2), emitido ao fim da gravação de p2 (que lê `room.state` ao vivo), e o antigo 4,5 ms (p1) e 7,3 ms (p2) depois. **O que o registro não traz**: a versão lida pela gravação de p1, o `UPDATE` que não acha a linha e a resposta de erro à jogada. Também o que fez p1 ver o `5-Espadas` na mesa antes de ele estar gravado: o tratador de `sync_game_state` (`socketServer.ts`, 2279 a 2356) responde com o `room.state` vivo se a versão em memória é a do banco, e adota o estado gravado se não é.
O servidor não registra a perda de versão, então o caso do portão ficou como leitura do código e do registro. **Para tirar a dúvida, reproduzi o mecanismo sob demanda** (`ferramentas/repro_corrida_gravacao.py`, resultados em `resultados-resumo/repro-corrida/`): duas contas numa sala nova, banco novo, servidor novo; uma sessão MySQL **segura a linha da sala** (`SELECT … FOR UPDATE`, 800 ms), de modo que a gravação da 1ª jogada fica em voo; 150 ms depois, a outra conta joga. Nada do servidor é alterado; o controle é a mesma sequência sem segurar a linha. **Limites da reprodução:** as jogadas são emitidas direto pelo socket (`window.sio.emit('play_card')`), não pela interface (que só deixa jogar com a vez recebida do servidor, e o servidor só a emite depois da gravação); a jogada é legítima para o motor (a vez está em `room.state`), mas a reprodução não mostra que um jogador pela interface alcança essa janela, só o G1 par 5 o sugere, por leitura do registro. Ela também **não registra os `game_state` emitidos** (o "novo e depois o antigo" vem do código e do G1; não foi observado nas 20 execuções da reprodução): lê o estado só 1 s depois, por `sync_game_state`.

| build | controle (sem segurar), 5 rodadas | segurando a linha, 5 rodadas |
|---|---|---|
| `main` | as duas jogadas aceitas (`ok`) em 5/5; a vaza fecha | a 1ª aceita (`ok`, ~400 ms); **a 2ª recusada em 5/5 com `Estado atualizado por outra instância. Tente novamente.`**; o servidor devolve a `sync_game_state` o estado só com a 1ª carta na mesa, e o 2º jogador volta a ter 3 cartas; a linha gravada fica na versão 2 |
| `integrado` | as duas aceitas em 5/5 | a 2ª recusada em 5/5, igual |

Isto prova o **mecanismo** (uma jogada legítima é recusada e desfeita quando a gravação anterior da mesma sala ainda está em voo), na `main` e no `integrado` por igual, sem a Home no caminho. **Não prova a frequência** com que isso acontece sem eu segurar a linha: no portão aconteceu 1 vez em 20 execuções, com a volta das jogadas lenta no meio da partida (acima). O efeito para o jogador é uma jogada recusada com a mensagem de "tente novamente"; a sala fica consistente (não há estado corrompido, só a jogada desfeita), e o teste automático não tenta de novo.

**O que isto muda na conclusão**
- **Soma descritiva, feita depois de ver o G1 e fora do protocolo** (E2 e G1 seguem separados nas tabelas: 29/30 × 30/30, p = 1,0, e 9/10 × 10/10, p = 1,0): com o script novo, o `integrado` falhou **2 de 40** execuções pareadas (E2 1/30, G1 1/10) e a `main` **0 de 40** (0 de 82 contando E1a e E1b, que não são pareadas com o `integrado`). Wilson 95%: `integrado` 5% (1,4 a 16,5%), `main` 0% (0 a 8,8%). McNemar nos 40 pares: 2 pares discordantes, os dois a favor da `main`; **p = 0,5**.
- As duas falhas têm registro de voo e **a mesma família**: o servidor entrega à página um estado mais velho que um já entregue (par 17 do E2: resposta antiga a um `sync_game_state`, 0,9 ms depois do `round_result`; par 5 do G1: o caminho de versão perdida de `persistRoomState`). Não afirmo que a causa seja a mesma; afirmo que as duas estão em código que é idêntico nos dois builds.
- **O que não se pode dizer:** que o `integrado` falha o mesmo que a `main`, nem o contrário. 2 contra 0 em 40 pares não separa acaso de um efeito pequeno (por exemplo, a Home mudar de milissegundos a hora em que a página pede e joga). O argumento causal continua sendo o que sustenta a conclusão, e ele não demonstra a ausência de efeito de temporização.
- **O que se pode dizer, reproduzido:** existe, na `main`, uma corrida entre duas gravações da mesma sala que recusa e desfaz uma jogada legítima quando a gravação de uma jogada demora mais que o intervalo até a seguinte (reprodução acima, 5/5 na `main` e 5/5 no `integrado`). Aqui a volta da jogada, de cliente a cliente, passou de ~10 ms a 100 a 300 ms no meio da partida (banco em contêiner numa máquina de 4 núcleos; a parte da gravação não foi medida); em produção a latência é outra e o jogador humano é mais lento, mas isto não foi medido. Fica para PR separado (seção 8).

## 10. Rodada 4 (a reauditoria da rodada 3 do PR #20: P2-20-04 e P3-20-09)

**Nada aqui é nota de aprovação.** O PR continua em rascunho; nada foi mesclado nem publicado. A rodada 4 pediu três coisas: preservar a
estabilização da "carta sem imagem"; **separar** a verificação de estado final da verificação de inconsistência
transitória, sem mascarar falha real com espera ou nova tentativa (P3-20-09); e demonstrar, ou não, a estabilidade do online
1×1 (P2-20-04), agora também com os quatro defeitos do jogo corrigidos (PR #23, de outra thread).

### 10.1 O que mudou no script (`ed6888a`) e o que NÃO mudou

Duas famílias de verificação no passo "online 1×1", com etiqueta na mensagem de falha:

| Etiqueta | Espera? | O que confere |
|---|---|---|
| `[estado final]` | sim (`settle`, até 15 s) | a página chegou ao estado oficial do anfitrião (sala, fase, vez, vazas, mesa, placar) e só então compara |
| `[inconsistência transitória]` | **não** | o monitor dentro de cada página: **T1** chega `game_state` com menos vazas do que a página já viu na mesma mão; **T2** o histórico desenhado perde etiquetas na mesma mão; mais as etiquetas lidas logo depois de cada `round_result` |
| `[funcional]` | n/a | teclado e foco |
| `[instrumento]` | n/a | o monitor não viu eventos (instrumento morto), o autoteste falhou ou, no controle positivo, o monitor não viu o estado antigo injetado |

Uma inconsistência que some sozinha continua sendo falha. Nenhuma asserção saiu ou foi afrouxada, `TIMEOUT` continua 15 000 ms,
**nenhuma espera nova entrou nas verificações** (as únicas esperas novas estão no autoteste do detector e no controle positivo opcional, e nenhuma das duas rodou no G2 nem no G3). O gravador de voo das funções do motor (que mexia na temporização) saiu do caminho padrão
(`E2E_DIAG_FUNCOES=1` o liga); os eventos do socket continuam gravados. `E2E_TRANSITORIO=aviso` e `E2E_CONTROLE_POSITIVO=1`
**não foram usados em nenhuma medição** (calibração, G2, G3); o controle positivo rodou à parte, 1 par, depois do G3 (10.3). `comparar.py` e `resumo.py` tabelam a falha por tipo, sem somar os tipos.
O monitor tem **duas regras (T1 e T2)**; as etiquetas lidas depois de cada `round_result` são uma verificação **separada** do teste (`check_trick_tags`), não uma terceira regra do monitor. **O monitor também é um instrumento** e pode deslocar o tempo por milissegundos; a ressalva da seção 10.6 vale para ele.
A "carta sem imagem" continua tratada como antes (o script espera a primeira mão antes de injetar a sua).

O protocolo da rodada (`PROTOCOLO-RODADA-4.md`) foi commitado (`056a096`) **antes** da calibração, do G2 e do G3.

### 10.2 O que foi medido e em que versões (`resultados-resumo/rodada-4/`)

| Nome | O que é | `dist/index.js` (servidor) |
|---|---|---|
| `main` | `origin/main` `78f16dc` | `f62e3696…` |
| `integrado` | ramo do PR #20 em `c3e81ec` (main integrada, Home, censo ajustado) | `f62e3696…` (**igual ao da `main`**: a Home só muda o cliente) |
| `main23` | PR #23 em `aa494d6` (o head de quando o G3 começou). **O `a596345` e o hash `f288a9cc…` aparecem só no `PROTOCOLO-RODADA-4.md` (o head de quando o protocolo foi escrito); nenhuma medição de navegador usou o `a596345`, e esse hash não está gravado em nenhum outro arquivo** | `8294230a…` |
| `int23` | `integrado` + merge local de `aa494d6` (sem conflito, não publicado) | `8294230a…` (igual ao da `main23`) |

Script `scripts/e2e-acesso-1v1.py` com sha256 `aeeb8893…` (não mudou desde `ed6888a`), conferido em `LOTE-INICIO.txt` de cada lote, que também
guarda os hashes de `dist/`, o SHA de cada versão, o head do PR #23 e a carga da máquina antes do primeiro par. Uma execução por vez, banco e servidor novos em cada uma, ordem
alternada, Chromium 158, MySQL 8.4. A árvore do `int23` tem **um arquivo rastreado modificado**: `homeLive.test.ts` com o patch do censo
(`auditorias/pr-20/rodada-4/interacao-pr23/` no PR #20); é teste, não entra no `dist/`.

### 10.3 Calibração do monitor (não conta em nada)

3 pares `main` × `integrado`, 6 execuções: **6 de 6 passaram, 0 falhas `[inconsistência transitória]` e 0 `[instrumento]`, nenhum falso alarme** (o contador de "avisos" só conta no modo `E2E_TRANSITORIO=aviso`, que não foi usado: é 0 por construção e não é evidência) (`resultados-resumo/rodada-4/calibracao-1/`).
Não foi preciso revisar o monitor; o script que vale para o G2 e o G3 é o de `ed6888a`. Isto mostra que o monitor não dispara
em jogo normal nestas 6 execuções; não mostra que ele não dispararia em outra.

**Controle positivo** (`E2E_CONTROLE_POSITIVO=1`, fora do G2 e do G3 e de qualquer contagem), rodado **depois** do G3 com o script
final (`aeeb8893…`), 1 par, 2 execuções: **2 de 2 passaram, e em cada uma o monitor viu `T1` e `T2` no estado antigo injetado de propósito**
(1 vaza numa mão com 2). Isso mostra que o monitor enxerga o que procura quando acontece, no caso que injetei; não mostra que
ele enxerga qualquer inconsistência. `resultados-resumo/rodada-4/controle-positivo/`. A identidade desse controle (script, lados, hora) vem do git e do que a execução imprimiu, em `controle-positivo/IDENTIDADE.txt`; não houve `LOTE-INICIO.txt` nem hash de `dist/` nele. Antes disso, duas execuções de
desenvolvimento (02:16Z e 02:18Z, antes do commit `ed6888a`) já tinham ligado o controle: na 1ª o monitor anotou T1 e T2 e a execução reportou
`[inconsistência transitória]`; a 2ª passou. O que mudou no script entre as duas não está registrado à parte, e por isso o controle foi refeito com o script final. Os logs das duas estão em `resultados-resumo/rodada-4/desenvolvimento-monitor/`.

### 10.4 G2 — a Home piora o online 1×1? (`main` × `integrado`, 30 pares)

| Lado | passou inteira | detector | acesso e Gauchão | carta sem imagem | online 1×1 |
|---|---|---|---|---|---|
| main | **30/30** (IC95% de Wilson 89 a 100%) | 30/30 | 30/30 | 30/30 | 30/30 |
| integrado | **30/30** (IC95% 89 a 100%) | 30/30 | 30/30 | 30/30 | 30/30 |

Pares discordantes: **0** em todas as medidas (execução inteira, só estado final, só transitória, cada passo); p = 1,0. Falhas de qualquer tipo: **0** (o contador de avisos do monitor é 0 por construção: o modo aviso não foi usado).
Execuções inválidas: 0. Duração das que passaram: mediana **58,85 s** (45,4 a 71,5 s; o `resumo.py` imprime 58,9 porque usa o valor central de cima em vez da média dos dois centrais). **Máquina não quieta em 16 das 60 execuções**: a
carga de 1 minuto ao iniciar passou de 1,5 (máxima 2,36), como o protocolo manda marcar; as execuções contam do mesmo jeito. Nada
pesado, que eu saiba, rodava ao mesmo tempo (só leitura e escrita de texto); parte dessa carga é da própria execução anterior
(o navegador, o servidor e o MySQL da execução que acabou de terminar ainda estão na média de 1 minuto), e não distingo o que é de quê.
`resultados-resumo/rodada-4/G2/`. **Critério do protocolo (item 7): G2 passa** (nenhuma falha atribuída à Home, nenhuma não determinada).

A frase permitida: **30 de 30 nos dois lados (IC95% de Wilson 89 a 100%), sem inconsistência transitória vista pelo monitor** (definida no protocolo para o G3; **para o G2 foi estendida por analogia**). Ela não
é "sem regressão" nem "estável": 30 execuções não demonstram ausência de falha rara (o `PROTOCOLO.md`, item 7, tem a tabela de poder),
e o G2 usa a `main` sem os quatro defeitos corrigidos nos dois lados.
**Poder e comparabilidade:** com 0 pares discordantes o p = 1,0 **não informa nada** (não há diferença para testar; o limite superior de cerca de 11% e a tabela de poder estão em `PROTOCOLO.md`, item 7). **O instrumento mudou na rodada 4** (monitor sem espera), então o G2 e o G3 **não são comparáveis** com as medições anteriores: no E2 a `main` fez 30/30 e o integrado 29/30 (1 falha), no G1 10/10 e 9/10; somando as duas medições, o lado integrado teve **2 falhas em 40 e a `main` 0 em 40** (diferença pequena demais para concluir, mas é o histórico que existia). Isso não mostra que a causa de antes sumiu: mostra que, com este instrumento e estas 120 execuções, não apareceu falha.

### 10.5 G3 — `main23` × `int23`, com o PR #23 em `aa494d6` (30 pares)

De 2026-12-05 05:03:59Z a 06:04:56Z, logo depois do G2, no mesmo script (`aeeb8893…`), com o PR #23 em `aa494d6` no começo e na conferência
entre o G2 e o G3 (feita pelo próprio script do lote). **Conferido de novo às 10:33Z** (depois do G3, que terminou às 06:04:56Z; o registro está em `G3/PR23-HEAD-CONFERIDO-DEPOIS.txt`): continua `aa494d6`, e a `main` continua `78f16dc`. Uma conferência que eu disse ter feito às 06:07Z **não deixou arquivo** e não conta. O PR #20 estava em `674822b` (o merge da rodada 4 ainda não estava publicado).

| Lado | passou inteira | detector | acesso e Gauchão | carta sem imagem | online 1×1 |
|---|---|---|---|---|---|
| main23 | **30/30** (IC95% de Wilson 89 a 100%) | 30/30 | 30/30 | 30/30 | 30/30 |
| int23 | **30/30** (IC95% 89 a 100%) | 30/30 | 30/30 | 30/30 | 30/30 |

Pares discordantes: **0** em todas as medidas; p = 1,0 (sem informação, ver 10.4). Execuções inválidas: 0. Falhas de qualquer tipo
(`[estado final]`, `[inconsistência transitória]`, `[funcional]`, `[instrumento]`): **nenhuma**; não há causa a classificar. Duração das
que passaram: mediana **59,65 s** (44,4 a 69,1 s; o `resumo.py` imprime 59,8 pelo mesmo motivo do G2). Ordem: 15/15 e 15/15 quando o lado rodou primeiro, 15/15 e 15/15 quando rodou
em segundo. **Máquina não quieta em 12 das 60 execuções** (carga de 1 minuto ao iniciar acima de 1,5; máxima 1,89), como o protocolo manda
marcar; contam do mesmo jeito, e a carga tem a mesma ressalva do G2 (parte vem da execução anterior).
`resultados-resumo/rodada-4/G3/`. **Critério do protocolo (item 7): G3 passa** (30 de 30 nos dois lados nas duas famílias de verificação).

A árvore do `int23` tinha o `homeLive.test.ts` modificado (patch do censo, só de teste). O `dist/index.js` do `int23` é igual ao da `main23`
(`8294230a…`); o que muda entre os dois lados é só o cliente (a Home).

### 10.6 O que isto permite afirmar e o que não

Permitido, e só isto: **30 de 30 nos dois lados (IC95% de Wilson 89 a 100%), sem inconsistência transitória vista pelo monitor**, no G2
(`main` × `integrado`) e no G3 (`main23` × `int23`).

Não permitido, e por quê:

- **"Sem regressão" ou "estável"**: 30 execuções por lado (60 por comparação, 120 no G2 e no G3 juntos) não demonstram ausência de falha rara. O limite superior do IC95% de Wilson para 0 falhas em 30 é de cerca de 11%; uma falha que acontecesse uma vez em 50 execuções passaria despercebida em 30 com probabilidade de cerca de 55%.
- **Que o monitor garante a ausência da inconsistência**: ele viu as duas condições que sabe procurar (T1 e T2 e as etiquetas logo após cada resultado) e não viu nada. A calibração (6/6) mostra que ele não dispara em jogo normal; o controle positivo (`E2E_CONTROLE_POSITIVO=1`, injeta o estado antigo) viu T1 e T2 nas 2 execuções em que foi ligado com o script final (seção 10.3), mas não faz parte das 60 + 60 execuções do G2 e do G3. Outro tipo de inconsistência, ou o mesmo tipo de outro jeito, passaria por ele.
- **Que isto vale em outro navegador ou outra máquina**: Chromium 158, uma máquina de 4 núcleos, banco em contêiner, rede local. Firefox e WebKit rodaram só a Home (ver PR #20), não o online 1×1.
- **Que a Home não mexe na temporização**: o G2 e o G3 não distinguem um efeito pequeno de milissegundos; o argumento causal (o `dist/index.js` do servidor é byte a byte o mesmo nos dois lados, a Home só muda o cliente) é o argumento que temos; ele não é uma medição. **O próprio monitor também é um instrumento** que pode deslocar o tempo por milissegundos.
- **Que o `int23` seja o que será mesclado**: é um merge local, não publicado, com um patch de teste que só vale para o head `aa494d6` do PR #23. Se esse head andar, o G3 vale para o que foi medido, não para o novo.
- **Que a carga da máquina não pesou**: 16 execuções do G2 e 12 do G3 começaram com carga acima de 1,5. Não houve falha em nenhuma, mas não se pode afirmar que o resultado seria o mesmo em máquina quieta ou em máquina mais carregada.

- **O que o registro de voo guarda**: ele só existe nas falhas, e nas 120 execuções não houve falha; portanto não há registro de voo desta rodada para olhar.

### 10.7 Como repetir a rodada 4

```
python3 auditorias/e2e-acesso-1v1/ferramentas/comparar.py --saida resultados/G2 --pares 30 --script scripts/e2e-acesso-1v1.py --lado main=<main> --lado integrado=<integrado>
python3 auditorias/e2e-acesso-1v1/ferramentas/comparar.py --saida resultados/G3 --pares 30 --script scripts/e2e-acesso-1v1.py --lado main23=<main23> --lado int23=<int23>
python3 auditorias/e2e-acesso-1v1/ferramentas/resumo.py resultados/G2 main integrado
bash auditorias/e2e-acesso-1v1/resultados-resumo/rodada-4/lote-inicio.sh <pasta>   # grava a identidade do lote (ajustar os caminhos das versões)
```
O encadeamento que rodou (G2 e depois G3, com a conferência de que o PR #23 não andou entre os dois) é `resultados-resumo/rodada-4/lote-g2-g3.sh`.
O registro completo de cada execução (saída do teste, log do servidor, registro de voo) fica na pasta do projeto,
`/mnt/project-files/auditorias/e2e-acesso-1v1-resultados/rodada-4/`.

## 11. Rodada 5 (a reauditoria da rodada 4 do PR #20: P3-20-09)

**Nada aqui é nota de aprovação**, e **nada aqui se compara com o G2 nem com o G3**: o instrumento mudou. O protocolo
(critérios C14 a C18) está no PR #20, `auditorias/pr-20/rodada-5/PROTOCOLO-RODADA-5.md`, gravado antes de rodar. A
rodada foi curta de propósito (pedido do Will: testes rápidos, sem bateria nova de partidas): 2 pares de checagem e 1 par
de adendo, nenhuma medição.

### 11.1 O que mudou no monitor (`177480b`, `scripts/e2e-acesso-1v1.py`, comentário nas linhas 70 a 85)

| | v1 (rodada 4) | v2 (rodada 5) |
|---|---|---|
| Observador do histórico | `setInterval` de 200 ms procurando `#og-won`, depois um observador nele | **um** observador no documento, instalado pelo init script antes de qualquer script da página; reage só aos registros que tocam `#og-won` (`__monWatchDoc`, linha 139); vê `#og-won` criado depois e trocado |
| Regras | T1 (estado com menos vazas), T2 (histórico com menos etiquetas) | T1, T2, mais **T3** (mesma quantidade de vazas ou mais, mas quem levou cada vaza mudou; vale para `game_state` e `round_result`) e **T4** (o texto de uma etiqueta já mostrada mudou) |
| Prova de que estava lá desde o início | não havia | cada carregamento grava quando o monitor entrou (estado do documento, scripts já carregados) e como ligou cada socket (já conectado? a página já tinha estado?); no fim é comparado com o gravador de eventos do mesmo carregamento (C17, `instrument_problems`) |

Nenhuma espera entrou nas verificações; nenhuma asserção saiu ou foi afrouxada; `TIMEOUT` continua 15 000 ms.

**Limite que fica** (mostrado, não escondido): um encolhimento desfeito **na mesma tarefa síncrona** não é visto, porque o
observador recebe o lote depois da tarefa. O autoteste tem esse caso (`limiteMesmaTarefa`, esperado `[]`). O navegador
também não pinta esse meio-termo, então o jogador não o vê.

### 11.2 Resultados (`resultados-resumo/rodada-5/`)

| Critério | O quê | Resultado | Log |
|---|---|---|---|
| C16 | autoteste em página em branco (sem servidor, sem o jogo): cada regra dispara no caso que a provoca e não no avanço normal, no empate nem na mão nova; `#og-won` criado depois e trocado; o monitor entrou com o documento em `loading` e 0 scripts | **11 de 11** como esperado | `c16-autoteste-pagina-em-branco.log` |
| C18a | 1 par `main` (`78f16dc`) × `integrado` (árvore `91e990a`, com o PR #23 em `24ead04`), monitor v2, conferência C17 ligada | **2 de 2 passaram, 0 falhas de qualquer tipo** (64,6 s e 66,6 s) | `c18-par-sem-falso-alarme.log` |
| C18b | o mesmo par com `E2E_CONTROLE_POSITIVO=1` (injeta 1 vaza numa mão com 2) | **o monitor viu T1 e T2 nos dois lados** | `c18-par-controle-positivo.log`, linhas em `c17-adendo-numeros-extraidos.log` |
| C17 (adendo `53ac054`) | controle da própria conferência: 7 defeitos de instrumento montados à mão | **os 7 acusados**, o carregamento sadio não | `c17-adendo-autoteste.log` |
| C17 (adendo) | 1 par sem falso alarme, agora imprimindo os números comparados | **2 de 2 passaram**; em todo carregamento (5 na `main`, 5 no integrado) o monitor entrou com o documento em `loading` e 0 scripts, ligou 1 socket antes de ele conectar, e viu **exatamente** os mesmos `game_state` e `round_result` que o gravador (ex.: 227/227 e 56/56) | `c17-adendo-par-com-numeros.log`, `c17-adendo-numeros-extraidos.log` |

O `c16-autoteste-pagina-em-branco.log` rodou com a **árvore suja** (HEAD `8e1f3cf`, o script ainda não commitado; o commit
`177480b` veio 37 s depois) e não guardou o sha256 do script, então não prova sozinho qual código rodou. O autoteste rodou de
novo com a árvore limpa em `53ac054` (que só acrescenta Python ao `177480b`, o monitor é o mesmo), com o mesmo resultado, 11 de
11: `c17-adendo-autoteste.log`.

Carga de 1 minuto ao iniciar: de 2,85 a 5,98 (máquina **não quieta**; parte da carga era a mutação do PR #20 rodando ao
mesmo tempo). Nada falhou, mas não se afirma nada sobre temporização a partir disso.

### 11.3 O que isto permite afirmar e o que não

Permitido: o monitor v2 enxerga, nos casos montados, as quatro inconsistências que procura, sem a janela de 200 ms; nos 3
pares rodados não deu falso alarme; e o instrumento estava ligado desde o primeiro evento de cada carregamento.

Não permitido: "estável", "sem regressão" ou qualquer taxa (3 pares não medem nada); que o monitor vê toda inconsistência (vê
as quatro que sabe procurar, e não vê o encolhimento desfeito na mesma tarefa); comparação com G1, E2, G2 ou G3 (o instrumento
mudou). Navegador: só Chromium.

Os registros completos ficam em `/mnt/project-files/auditorias/e2e-acesso-1v1-resultados/rodada-5/`.

## 12. Rodada 6 (a reauditoria da rodada 5: P3-22-13)

**Nada aqui é nota de aprovação**, e nada aqui se compara com o G2 nem com o G3. Pedido da reauditoria: fechar as cinco
lacunas do script com controles sintéticos rápidos, sem bateria nova de partidas, sem tirar nenhuma asserção. Só mudam
`scripts/e2e-acesso-1v1.py` (`d8c7b6f`) e ferramentas de auditoria; nenhum código do jogo.

### 12.1 As cinco lacunas (linhas do `scripts/e2e-acesso-1v1.py` em `d8c7b6f`)

| Lacuna (linhas da rodada 5) | O que fazia | O que faz agora | Controle sintético |
|---|---|---|---|
| 145–146: histórico que some | o observador só reagia a `#og-won` criado ou trocado; se o elemento saía da tela e não voltava, nada era anotado | quando `#og-won` sai da tela com etiquetas já mostradas na mão, o monitor guarda o fato (`m.vanish`, linha 113). Vira **T2** só se a mesma mão continuar: o elemento volta na mesma mão (`m.draw`, 134), chega `game_state` da mesma mão (`m.state`, 123) ou chega `round_result` (`m.result`, 128). Troca de mão (122) e fim de partida (`phase === 'game_over'`, 123) limpam, porque aí sumir é transição legítima | 6 casos novos no autoteste: some e volta, some e o jogo segue, some e chega resultado (os três **T2**); some na troca de mão, some no fim da partida, some sem etiqueta nenhuma (os três **sem alarme**) |
| 670–672: documento já carregado | aceitava o registro se `readyState` fosse `loading` **ou** se não houvesse script | exige `readyState == 'loading'` **e** 0 scripts (linha 740) | caso novo "entrou com script já carregado" (`loading` com 1 script) |
| 677–678: gancho do socket | só cobrava o gancho quando o gravador tinha visto `game_state` | todo carregamento tem de ter ligado um socket (linha 746) | caso novo "não ligou socket sem game_state" |
| 699: lista vazia | uma lista de registros vazia passava | lista vazia é falha (linha 733); e a quantidade de registros tem de ser **1 + recargas** de cada página (linha 735; as recargas são contadas em `reload_page`, linha 476) | 3 casos novos: nenhum registro, registro a menos, registro a mais |
| 733–739: controle positivo | bastava T1 em qualquer jogador | o estado antigo é injetado **nas duas páginas** (linha 972) e cada monitor tem de ver T1 na sua (`control_problems`, linha 786) | 5 casos: os dois viram T1 (passa); só um viu, nenhum viu, injetado numa página só, nada injetado (os quatro falham) |

Dependência comum, declarada (linhas 172–175 e 730–731 do script): o gravador de eventos e o monitor **não são independentes**. Os dois
são ligados pelo mesmo ponto, o setter de `window.sio` instalado pelo init script. A igualdade dos contadores (C17) mostra que
os dois viram a mesma coisa a partir desse ponto; não prova que algo não se perdeu antes dele.

### 12.2 Resultados (`resultados-resumo/rodada-6/`, todos pelo `registrar.sh`, árvore limpa em `d8c7b6f`)

| O quê | Resultado | Log |
|---|---|---|
| autoteste em página em branco | **17 de 17** casos do detector como esperado (os 11 de antes, mais 6 de sumiço); conferência do instrumento acusa os **12** defeitos montados à mão e não o carregamento sadio; controle positivo: os **5** casos como esperado | `autoteste.log` |
| sabotagem: cada regra nova desligada numa cópia do script | sem sabotagem: passa. **9 de 9** sabotagens pegas pelo autoteste, 0 escaparam (`ferramentas/sabotagem-monitor.py`) | `sabotagem.log` |
| 1 par de checagem `main` × integrado (não é bateria) | 2 de 2 passaram; em cada um dos 10 carregamentos: documento em `loading` com 0 scripts, 1 socket ligado antes de conectar, `game_state` e `round_result` iguais aos do gravador, `#og-won` nunca saiu da tela; quantidade de registros = 1 + recargas | `par-sem-falso-alarme.log` |
| 1 par de controle positivo (`E2E_CONTROLE_POSITIVO=1`) | 2 de 2 passaram; nos dois lados, o estado antigo foi injetado nas duas páginas e **cada** monitor anotou T1 (e T2) | `par-controle-positivo.log` |

Os dois pares só conferem que as conferências novas, mais duras, não dão falso alarme no jogo de verdade e que o controle
positivo funciona nas duas páginas. Não medem nada. Carga de 1 minuto ao iniciar: 0,15 a 1,11. Registros completos em
`/mnt/project-files/auditorias/e2e-acesso-1v1-resultados/rodada-6/`.

### 12.3 Ferramenta de log

`ferramentas/registrar.sh` agora falha quando um arquivo pedido em `HASHES` não existe: o log diz `ERRO` e o código de saída
vira 3 (antes saía "(não existe)" com o código do comando). É a mesma cópia de `auditorias/pr-20/rodada-6/ferramentas/` no
PR #20, onde está o controle sintético dela. Os logs desta rodada rodaram com a versão anterior, que não teve arquivo
faltando.

### 12.4 O que isto permite afirmar e o que não

Permitido: as cinco lacunas apontadas estão fechadas, cada uma com um caso sintético que falha quando a regra é desligada.

Não permitido: "estável", "sem regressão", qualquer taxa; que o monitor vê toda inconsistência (o limite da mesma tarefa
síncrona continua); independência entre gravador e monitor. Navegador: só Chromium.
