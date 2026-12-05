# Protocolo da rodada 4 (escrito e commitado ANTES de rodar a calibração, o G2 e o G3)

Vale para o que se mede com `scripts/e2e-acesso-1v1.py` depois do commit `ed6888a` (monitor de inconsistência
transitória). O `PROTOCOLO.md` continua valendo para E1a, E2, E3, E1b e G1 (rodadas 2 e 3) e não é reescrito.
Nada do que segue é ajustado depois de ver resultado, salvo o que o item 4 permite, e só antes do primeiro par do G2.

## 1. O que se quer saber

1. **A Home do PR #20 piora o online 1×1 em relação à `main`?** (G2, mesmo servidor nos dois lados, só o cliente muda.)
2. **O online 1×1 fica estável quando os quatro defeitos do jogo estão corrigidos (PR #23)?** (G3.) A reauditoria
   (P2-20-04) pediu isto separado da Home: 29/30 contra 30/30 e 9/10 contra 10/10 não demonstram estabilidade.
3. **O que falha é estado que não convergiu ou é inconsistência momentânea?** (P3-20-09.) As duas famílias são
   contadas e tabeladas separadas; nenhuma é somada à outra depois.

## 2. As duas famílias de verificação (o que o script faz desde `ed6888a`)

| Etiqueta na mensagem de falha | Espera? | O que confere |
|---|---|---|
| `[estado final]` | sim (`settle`, até 15 s) | a página chegou ao estado oficial do anfitrião (sala, fase, vez, vazas, mesa, placar) e só então compara: histórico depois da queda, número da vaza depois de recarregar, placar final, janela de fim de partida |
| `[inconsistência transitória]` | **não** | (a) o monitor dentro de cada página: **T1** chega `game_state` com menos vazas do que a página já viu na mesma mão (sala, mano, vira); **T2** o histórico desenhado (`#og-won .g2-trick-tag`) passa a ter menos etiquetas do que já teve na mesma mão; (b) o conjunto de etiquetas lido logo depois de cada `round_result` (`check_trick_tags`) |
| `[funcional]` | n/a | teclado e foco |
| `[instrumento]` | n/a | o monitor não viu eventos (instrumento morto), o autoteste do detector falhou, ou, no controle positivo, o monitor não viu o estado antigo injetado |

Uma inconsistência que some sozinha (o próximo estado do servidor a corrige) **continua sendo falha**: é o caso
visto na `main` (estado com 1 vaza chegando depois do `round_result` que já traz 2). Nenhuma espera nem nova tentativa
a apaga. O que o script NÃO faz: não ganhou espera nenhuma, nenhuma asserção saiu ou foi afrouxada, `TIMEOUT` continua
15 000 ms. O envoltório das funções do motor (gravador de voo) saiu do caminho padrão (`E2E_DIAG_FUNCOES=1` o liga),
porque mexia na temporização; os eventos do socket continuam sendo gravados.

Instrumento morto não passa: se, numa execução em que o resto do passo terminou sem falha, uma página tem zero estados,
zero resultados ou zero desenhos vistos pelo monitor, a execução falha com `[instrumento]`.

`E2E_TRANSITORIO=aviso` e `E2E_CONTROLE_POSITIVO=1` **não são usados em nenhuma medição**. O primeiro troca a falha do
monitor por uma linha de aviso (existe para quem roda contra uma versão com o defeito conhecido e não quer parar);
o segundo injeta um estado antigo no socket da página e só serve para provar que o monitor enxerga.

## 3. Versões (fixas; hashes de `dist/index.js` e de `dist/public/` gravados antes do primeiro par)

| Nome | O que é |
|---|---|
| `main` | `origin/main` `78f16dcb3952c277089c977082a300fed926b9df`, `pnpm build` (`/tmp/arena/side-main`) |
| `integrado` | ramo do PR #20 em `c3e81ec` (main integrada, Home, censo ajustado), `pnpm build` (`/tmp/arena/side-int`) |
| `main23` | PR #23 (`claude/project-thread-mjn0xs`) em `a59634598fa6cff2a8598e80af5e48c89208a177`, que parte da mesma `main`, `pnpm build` |
| `int23` | `integrado` + merge local de `a596345` (merge sem conflito, **não publicado**, só para medir), `pnpm build` |

`dist/index.js` (servidor) da `main` e do `integrado` é byte a byte igual (`f62e3696…`), e o da `main23` e do `int23`
também (`f288a9cc…`): a Home só muda o cliente. O PR #23 é de outra thread; se o head dele andar antes do G3 começar,
o G3 usa o head do momento e o SHA vai em `LOTE-INICIO.txt`.

## 4. Calibração do monitor (não conta em nada)

3 pares, `main` × `integrado`, script em `ed6888a`, pares alternados, uma execução por vez. Serve para uma pergunta só:
**o monitor dispara em jogo normal sem que haja estado antigo?** Cada ocorrência do monitor na calibração é lida no
registro de voo: se o servidor mandou, de fato, um estado com menos vazas (T1 verdadeiro, o defeito conhecido), ela
fica registrada como achado e a regra está certa; se T1 ou T2 disparou **sem** que nenhum estado antigo tenha sido
recebido e sem que o desenho tenha sido refeito por reconexão, é falso alarme. Falso alarme obriga a corrigir a regra
(no máximo duas revisões) e refazer a calibração com 3 pares novos; as duas calibrações ficam guardadas. Se depois de
duas revisões T2 ainda tiver falso alarme, T2 sai e fica só o T1, e isso é dito no relatório. A calibração é a única
etapa em que o script pode mudar depois deste commit, e só no monitor: asserção não sai nem afrouxa. O commit do
script que vale para o G2 e o G3 é gravado em `LOTE-INICIO.txt` antes do primeiro par e não muda mais.

## 5. Experimentos (pares fixados agora; não aumentam)

| Id | Lado A | Lado B | Pares | Para responder |
|---|---|---|---|---|
| **G2** | `main` | `integrado` | 30 | a Home piora o online 1×1? |
| **G3** | `main23` | `int23` | 30 | com os quatro defeitos corrigidos, o online 1×1 fica estável, com e sem a Home? |

Ordem: calibração, G2, G3, uma execução por vez, pares alternados (ímpares: A primeiro). Banco novo por execução
(esquema copiado de `e2e_modelo_main`, as migrações da `main`; nenhum dos quatro builds acrescenta migração),
servidor novo, script inteiro (quatro passos: detector transitório, acesso e Gauchão, carta sem imagem, online 1×1),
servidor parado, banco apagado. Limite de 900 s por execução. Nada pesado roda em paralelo: depois de começar a
calibração, só escrevo texto. `carga1min` e a hora de cada execução ficam gravadas; execução iniciada com carga
acima de 1,5 é marcada "máquina não quieta" no relatório e continua contando.

## 6. O que conta

- **Passou**: saída 0 e nenhum passo imprimiu `FALHOU`. A unidade é a execução inteira.
- **Execução inválida** (única exceção, como no `PROTOCOLO.md`): o servidor não subiu ou o banco ficou sem tabelas
  ANTES de o script começar; repete-se uma vez, as duas ficam no arquivo. Toda outra falha é resultado e fica na
  conta; nenhuma é descartada, repetida ou "refeita para ver se passa".
- **Tipos**: `resumo.py` tabela, por lado, falhas de `transitoria`, `estado-final`, `funcional`, `instrumento` e
  "sem tipo", e dá o par discordante de cada família separada. Não se soma uma família à outra, nem G2 a G3.
- **Causa de cada falha**: lida no registro de voo e no log do servidor e classificada em **Home** (mexe em arquivo do
  PR #20 ou em comportamento dele), **defeito conhecido** (1 envido repetido; 2 tecla F depois do fim; 3 estado antigo
  depois do resultado; 4 corrida entre duas gravações da mesma sala), **script**, **ambiente** (só com prova) ou
  **não determinada**. "Não determinada" é resposta permitida.

## 7. Critério de cada experimento (decidido agora)

**G2 passa** se, no lado `integrado`, nenhuma falha for classificada como **Home** e nenhuma for **não determinada**
sem uma falha do mesmo mecanismo no lado `main`. Falhas dos defeitos conhecidos, do script ou do ambiente, quando
existem nos dois lados, não reprovam o G2, mas **também não permitem dizer que o online 1×1 está estável**.
**G2 não passa** com qualquer falha atribuída à Home; **G2 fica inconclusivo** com falha não determinada. Valor-p não
decide nada: sai nas tabelas, com o poder, como nos experimentos anteriores.

**G3 passa** só com **30 de 30 nos dois lados, nas duas famílias** (estado final e transitória): nenhuma falha, de
nenhum tipo, em `main23` nem em `int23`. Qualquer falha reprova o G3 e vira achado pendente com causa lida; falha
atribuída a um dos quatro defeitos do PR #23 diz também que a correção não se sustenta no navegador. Se o G3 passar,
a frase permitida é: "30 de 30 nos dois lados (IC95% de Wilson 89 a 100%), sem inconsistência transitória vista pelo
monitor", e nada além disso: 30 execuções não demonstram ausência de falha rara.

Se o PR #23 ainda não existir ou o merge com o `integrado` conflitar, o G3 não roda e o relatório diz "não executado"
e por quê. Se alguém trocar o PR #23 depois de o G3 começar, o G3 continua no head registrado.

## 8. O que NÃO se faz

Aumentar pares, repetir o lote ou um par que falhou, trocar de versão ou de condição no meio, escolher o melhor lote,
subir tempo limite, tirar ou afrouxar asserção, mexer no código da aplicação (Home, motor, servidor) para o teste
passar, ou gerar mutantes novos para engordar número. Falha de infraestrutura (o servidor cai, disco, memória) é
registrada com a prova e conta como falha de ambiente; a execução não é refeita.

## 9. Limitações já conhecidas

- Uma máquina, Chromium; sem Firefox nem Safari reais (ver `auditorias/pr-20/rodada-4/navegadores/`).
- 30 pares só distinguem diferenças grandes (tabela de poder em `PROTOCOLO.md`, item 7).
- O monitor também é instrumento: `MutationObserver` e `onAny` mexem pouco na temporização, mas mexem; o que ele lê
  vem do socket e do desenho, não do que o jogador faz de errado.
- `int23` é um merge de medição; os testes de censo do `homeLive` (que leem o motor) **falham** nele por causa das
  mudanças do motor no PR #23 (ver `auditorias/pr-20/rodada-4/INTERACAO-COM-O-PR-23.md`): isso é conferido à parte e
  não entra na medição de navegador.
