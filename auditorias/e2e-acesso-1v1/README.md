# `e2e-acesso-1v1` — estabilizar o teste e medir se a Home do PR #20 o piora

Este PR muda **um** arquivo executável, `scripts/e2e-acesso-1v1.py` (o teste de navegador de acesso, Gauchão, carta sem imagem e
online 1×1), e acrescenta a medição que o parecer do GPT pediu sobre o PR #20 (P2-20-04: "a regressão do online 1×1 não está
demonstrada; a `main` também falha"). Não toca em jogo, motor, servidor, Home, cartas, regras, banco nem dependências.
**Nada aqui é nota de mim mesmo**: são o que se mediu, como, e o que não se pode afirmar.

Origem: `main` `78f16dcb3952c277089c977082a300fed926b9df`. O protocolo (`PROTOCOLO.md`) foi commitado **antes** de qualquer medição
(commit `f6748d69e58a401dbe327a3116bf2296dbf915e9`) e não foi alterado depois.

## 1. O que o script novo muda (e o que não muda)

| Mudança | Por quê |
|---|---|
| Espera a primeira mão (`TT_G.handNo >= 1` e três cartas na mesa) antes de injetar a mão sintética do passo "carta sem imagem" | O jogo adia a primeira distribuição até a lista de patrocinadores responder (`sponsorSlots.ts`, `dealWrapper`, 25 a 35 ms) e essa distribuição **sobrescreve** a mão injetada. O teste injetava cedo demais. Causa estudada na rodada 2 do PR #20 (`auditorias/pr-20/rodada-2/estabilidade/` naquele PR) |
| No "online 1×1", antes de conferir o histórico das vazas, espera o estado oficial e a etiqueta da 1ª vaza | Conferir o histórico antes de o estado chegar leu `[]`; passa a esperar o mesmo que o jogador espera, sem alargar o que se aceita |
| Registro de voo por execução (sala, mão, `roundWins`, eventos recebidos e enviados, reconexões, renderizações, estado do histórico), gravado quando falha (`DIAG_DIR`) ou sempre (`DIAG_SEMPRE=1`) | Separar atraso de desenho, perda de informação e divergência de ordem |

**Não muda:** nenhuma asserção foi removida ou afrouxada; `TIMEOUT` continua 15 000 ms; histórico incompleto continua reprovando;
nenhuma regra do jogo é tocada. O script antigo está guardado, sem alteração, em `auditorias/e2e-acesso-1v1/scripts/e2e-acesso-1v1.original.py`, para a comparação.

## 2. Como se mediu (resumo; o protocolo completo está em `PROTOCOLO.md`)

- Quatro peças fixas e identificadas por hash em `resultados-resumo/IDENTIDADE.txt`: `main` (build da `main`), `integrado`
  (a `main` com **só o trecho da Home** do `legacyMarkup.ts` trocado pelo do PR #20, mais o código final do PR: **build local de
  medição, NÃO é a integração da missão 3 e não será publicado**), script `original` e script `novo`.
- Cada execução: banco novo e descartável (esquema copiado de um modelo migrado, 0 linhas), servidor novo, o script inteiro num Chromium
  novo, servidor parado e banco apagado. Pares **alternados** (quem roda primeiro troca a cada par), uma execução por vez.
- Passou = saída 0 e nenhum passo `FALHOU`. A unidade é a execução inteira. Nenhuma falha foi descartada ou repetida; nenhuma execução inválida
  ocorreu (servidor sempre subiu e o banco sempre ficou com as 33 tabelas).
- Estatística: Wilson 95% por lado e McNemar exato bilateral nos pares discordantes. O número de pares (30; 12 em E1b) foi fixado antes.
  **A amostra não foi aumentada** depois de ver nenhum resultado.

| Id | Lado A | Lado B | Pares | Para responder |
|---|---|---|---|---|
| E1a | script original na `main` | script novo na `main` | 30 | o script novo é mais estável? (máquina quieta) |
| E2 | script novo na `main` | script novo no `integrado` | 30 | **regressão (principal)** |
| E3 | script original na `main` | script original no `integrado` | 30 | regressão com o teste que o parecer citava |
| E1b | script original na `main` | script novo na `main` | 12, com 4 processos ocupando a CPU | a diferença aparece sob estresse? (exploratório) |

## 3. Resultados

Tabelas de `ferramentas/resumo.py` sobre `resultados.jsonl` (cópias em `resultados-resumo/`). Intervalo = Wilson 95%; p = McNemar exato bilateral.
**204 execuções** (E1a 60, E2 60, E3 60, E1b 24). Nenhuma foi invalidada (o servidor sempre subiu; o banco sempre ficou com 33 tabelas e 0 linhas),
nenhuma foi repetida e nenhuma falha foi descartada.

### E1a — o script novo é mais estável? (`original` × `novo`, os dois na `main`, máquina quieta, 30 pares)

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
`1v1 p2: vaza 2 sem a etiqueta certa logo após o resultado: tags ['1ª vaza: tua']`. A causa está lida no registro de voo (seção 4): **não é perda de informação e não passa pela Home**.

### E3 — regressão com o script original (o teste que o parecer citava; `main` × `integrado`, 30 pares)

| | passou inteira | acesso e Gauchão | carta sem imagem | online 1×1 |
|---|---|---|---|---|
| main | 19/30 (63,3%; IC 46–78%) | 30/30 | 20/30 | 29/30 |
| integrado | 19/30 (63,3%; IC 46–78%) | 30/30 | 20/30 | 28/30 |

Pares (execução inteira): 12 ambos passaram, 7 só o integrado passou, 7 só a main passou, 4 ambos falharam; **p = 1,000**. "Carta sem imagem" falhou 10 vezes em cada lado (a oscilação conhecida
do script original). "Online 1×1": falhou 1 vez na `main` (par 14) e 2 no `integrado` (pares 14 e 23); os três com `antes da queda, a 1ª vaza deveria estar no histórico: []`. O par 14 falhou **nos dois lados**.
Quem roda em 2º lugar falha mais com o script original, nos dois lados (passou 14/30 em 2º contra 24/30 em 1º), e é por isso que a ordem foi alternada.

### E1b — o mesmo, sob carga (`original` × `novo`, ambos na `main`, 12 pares, 4 processos ocupando a CPU; exploratório)

| | passou inteira | carta sem imagem | online 1×1 |
|---|---|---|---|
| original | 4/12 (33%; IC 14–61%) | 4/12 | 11/12 |
| novo | **12/12** (100%; IC 76–100%) | 12/12 | 12/12 |

8 pares só o novo passou, 0 só o original passou; p = 0,008. Carga mediana ao iniciar: 5,8 (as outras: 1,4). A falha de "online 1×1" do original foi `1v1-espera-esgotada` (tempo limite de 15 s, causa não determinada: o original não grava registro de voo).

## 4. A causa de cada falha (o protocolo pede "aplicação, script, ambiente ou não determinada")

| Falha | Onde | Quantas | Causa | Classe | Como se sabe |
|---|---|---|---|---|---|
| "carta sem imagem" (tempo limite ou `imagem:` vazia) | script original: E1a 15, E3 20 (10 + 10), E1b 8 | 43 | a primeira distribuição (adiada pelo `dealWrapper` até a lista de patrocinadores responder) sobrescreve a mão que o teste injetou | **script** | com a espera pela primeira mão, **0 falhas em 102 execuções** do script novo (E1a 30, E2 60, E1b 12) contra 43 de 102 do original (E1a 30, E3 60, E1b 12); só no E1a, pareado, 15 × 0, p = 0,00006. O mesmo nas duas versões do app: E3, 20/30 nos dois |
| `antes da queda, a 1ª vaza deveria estar no histórico: []` | script original, E3: `main` 1, `integrado` 2 | 3 | o teste lê o histórico antes do estado oficial chegar à página | **script, provável** | o script novo espera o estado e a etiqueta e tem **0 falhas desse tipo em 102 execuções**; o original não grava registro de voo, então não há prova direta |
| `1v1-espera-esgotada` (tempo limite de 15 s) | script original, E1b | 1 | não determinada | **não determinada** | sem registro de voo |
| `vaza 2 sem a etiqueta certa logo após o resultado` | script novo, E2, `integrado` | 1 | um `game_state` **antigo** (1 vaza) chega 0,9 ms depois do `round_result` (2 vazas) e o histórico desenhado volta a mostrar só a 1ª vaza por 48 ms, até chegar o estado certo | **aplicação, já existente (servidor/jogo)** | registro de voo `resultados-resumo/E2/diagnostico-par17-integrado.txt`; o estado guardado nunca encolheu (`guardado n=[1, 2]` o tempo todo); o servidor e o jogo (`dist/index.js`, `game-runtime.js`) são **byte a byte iguais** nos dois lados |

O que o registro do par 17 mostra, em milissegundos a partir do `round_result` (página p2, sem recarga): −5,5 a página pede o estado (`sync_game_state`); −1,1 chega o estado novo
(2 vazas); 0,0 chega o `round_result`; **+0,9 chega um estado com 1 vaza** (provavelmente a resposta ao pedido de −5,5 ms, com o estado de antes da vaza fechar; o registro não diz de qual pedido veio); +1,1 o histórico é redesenhado só com a 1ª vaza;
+49,2 chega o estado certo e o histórico volta. O teste lê o DOM no instante seguinte ao resultado (a mesma checagem "logo após o resultado" do script original, mantida) e pega o desenho errado.
Esse defeito de ordem no estado do jogo online **não é da Home**; fica registrado para quem cuidar do servidor/jogo (não corrigido aqui). Taxa observada com o script novo: 1 caso em 30 execuções no `integrado`; 0 em 72 na `main` (E1a 30, E2 30, E1b 12). Com cerca de 90 resultados de vaza por execução, é uma ocorrência em ~2 700 no `integrado` contra 0 em ~6 500 na `main`: não dá para separar um build do outro (o código é o mesmo).

## 5. O que se pode e o que não se pode afirmar

**Pode** (e é o que os dados sustentam):

1. O script novo é mais estável que o original, **medido** (E1a, p = 0,00006; E1b, p = 0,008) e com causa conhecida (a corrida entre a injeção da mão e a primeira distribuição). A oscilação de 40 a 70% do passo "carta sem imagem" do script original some, na `main` e no `integrado`.
2. Com o **mesmo teste e as mesmas condições**, o `integrado` não falha mais que a `main` de forma detectável: E2 29/30 × 30/30 (p = 1,0) e E3 19/30 × 19/30 (p = 1,0). A única falha do `integrado` com o script novo tem causa lida e está em código que é idêntico nos dois lados.
3. **Argumento causal** (a parte que não depende de amostra): o que o PR #20 muda em relação à `main` está em `diffs/`; o servidor (`dist/index.js`), o jogo (`game-runtime.js`) e tudo que o online 1×1 usa (sala, mão, vazas, histórico, reconexão) são **byte a byte iguais** nos dois builds (`resultados-resumo/IDENTIDADE.txt`: só `index.html`, `GameApp-*`, `index-*` e as imagens `arte/home/*` diferem). Os módulos novos da Home só leem `truco_P5` e `truco_hist` e escrevem texto em nós `hm-*` da própria Home; observam 5 nós (`pb-wins`, `pb-lv`, `hcl-name`, `home-auth-logged`, `home-auth-cta`), e não a mesa.

**Não pode:**

- **Não** se declara "sem regressão" porque a `main` também falha: em E2 a `main` não falhou nenhuma vez.
- **Não** se pode afirmar que a taxa de falha do `integrado` é igual à da `main`. Com 30 pares o poder é baixo (tabela abaixo): uma queda de 95% para 85% só seria acusada 10% das vezes. Em "online 1×1", somando E2 e E3 (60 pares; script diferente em cada, só como referência): `integrado` falhou 3/60 (5%; IC 1,7–13,7%), `main` 1/60 (1,7%; IC 0,3–8,9%), diferença +3,3 p.p. (IC 95% pareado aproximado de −3 a +11 p.p.; McNemar p = 0,5). **Isto não exclui um aumento pequeno ou moderado**; a conclusão se apoia no item 3 (causal), não no p.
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
   rodadas de teste e de verificação de desvios de código numa cópia do repositório (e, no começo, agentes de revisão), sempre fixados no 4º núcleo e com `nice 19`,
   mas rodaram. **Só as janelas a partir de 09:49 UTC (parte do E3) foram anotadas com horário** (`resultados-resumo/sobreposicoes.json`; `ferramentas/sobreposicao.py`
   marca as execuções afetadas: 14 de 60 no E3, passaram 9/14 (64%) contra 29/46 (63%) sem sobreposição). As janelas do E1a e do E2 **não foram anotadas** e não dá para reconstruí-las com precisão
   (só se sabe, pelo horário dos arquivos de saída, que houve verificações de desvios às 08:00, 08:01, 08:02, 08:48 e das 09:36 às 09:43). O E1b e o fim do E3 (a partir de 10:04) só tiveram comandos de segundos.
   O que se tem é a carga do minuto no início de cada execução: E1a mediana 1,37 e máxima 3,06; E2 1,45 e 4,24; E3 1,38 e 4,09; E1b 5,8 e 7,3 (de propósito).
   Como cada par roda os dois lados em sequência e a ordem alterna, um trabalho paralelo cai sobre os dois lados do mesmo jeito em média; só enviesaria a comparação se coincidisse com um lado, e a alternância evita isso. Mesmo assim, **a condição "máquina quieta" não foi garantida** e fica dito.
1b. **Instrumentos.** `comparar.py`, `resumo.py`, `potencia.py` e os dois scripts de teste ficaram congelados no commit `f6748d6` (os hashes de `IDENTIDADE.txt` batem com os arquivos de hoje). `executar-lote.sh` (só encadeia E2, E3 e E1b na ordem do protocolo), `diag_ordem.py` e `sobreposicao.py` (leitura do que já foi medido) foram acrescentados depois e não mudam nenhuma medição.
2. **O `integrado` é um build de medição.** `main` `78f16dc` + só o trecho da Home do `legacyMarkup.ts` + o código final do PR #20; os arquivos que importam foram conferidos iguais ao ramo (`homeLive.ts`, `home.css`, `homeFocusOrder.ts`, `GameApp.tsx`, as 10 imagens). Isto **não** é a integração da missão 3 (que depende de autorização) e não será publicado. O commit local `0eadb97…` e os hashes estão em `IDENTIDADE.txt`.
3. **Uma máquina, 4 núcleos.** A carga do minuto no início de cada execução está no `resultados.jsonl` (mediana 1,4; máxima 4,2 em E2 e E3; E1b de propósito com 5,8).
4. **Registro de voo só no script novo.** As falhas do script original (E1a, E3, E1b) só têm a saída do teste e o log do servidor, então a causa delas é lida do mecanismo (a espera elimina) e não de um registro. Isso está dito na tabela.
5. **Dois lados, uma vez cada.** Cada experimento tem o número de pares fixado antes; não foi aumentado e nenhum lote foi escolhido.
6. **O poder é baixo.** Ver seção 5.

## 7. Como repetir

```
# builds: main (pnpm build na main) e integrado (a main com só o trecho da Home trocado); depois, na raiz deste repositório:
bash auditorias/e2e-acesso-1v1/ferramentas/executar-lote.sh <pasta da main com dist/> <pasta do integrado com dist/>
python3 auditorias/e2e-acesso-1v1/ferramentas/resumo.py resultados/E2          # tabelas
python3 auditorias/e2e-acesso-1v1/ferramentas/diag_ordem.py <falha-1v1-....json>  # ordem dos eventos em volta de uma falha
python3 auditorias/e2e-acesso-1v1/ferramentas/sobreposicao.py <janelas.json> resultados/E3/resultados.jsonl
```

Precisa de MySQL (`truco-mysql`, root/root), `NODE_EXTRA_CA_CERTS` com o `ca.pem` do contêiner e `pip install playwright` (Chromium em `/opt/pw-browsers`).
O registro completo de cada execução (`registros/`: saída do teste, log do servidor e, nas falhas do script novo, o registro de voo) tem alguns MB e fica fora do repositório; está na pasta do projeto.

## 8. Defeito que a medição achou e que fica fora deste PR

Resposta do servidor ao pedido de estado (`sync_game_state`) chegando **depois** do `round_result` que já traz a vaza fechada: o jogo online redesenha o histórico das vazas para trás por ~50 ms (o estado guardado não se perde). É do servidor/jogo online, vale para a `main` e para qualquer ramo, e a correção (descartar um estado com menos vazas que o já recebido na mesma mão) é de PR separado, com o OK do Will.

