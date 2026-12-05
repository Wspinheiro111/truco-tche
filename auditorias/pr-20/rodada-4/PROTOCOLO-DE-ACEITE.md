# Protocolo de aceite da rodada 4 (PR #20)

Este arquivo é o critério de cada portão. Ele foi gravado **antes** de rodar os portões marcados "novo" na coluna
*Quando*. Os portões marcados "antes" (tsc, build, suítes, mutação e o conjunto de navegador da Home) rodaram antes de
este arquivo existir, **com o critério que já valia desde a rodada 3** (`../rodada-3/README.md`, seções 4 e 5, que é o
critério que a reauditoria usou); os logs trazem data, hora e SHA, e a ordem de execução fica visível neles. Nenhum
critério foi mudado depois de ver resultado.

Versões: `main` `78f16dc`; PR #20 `c3e81ec` (integrado); PR #22 `056a096` (script e protocolo); PR #23 `a596345`
(os quatro defeitos, de outra thread). Tudo continua em rascunho; nada é mesclado, publicado ou migrado.

## Portões

| Id | Portão | Quando | Critério de aprovação | Se reprovar |
|---|---|---|---|---|
| P1 | `pnpm check` (tsc) no integrado | antes | saída 0 | corrige no PR #20 e refaz |
| P2 | `pnpm build` no integrado | antes | saída 0 | idem |
| P3 | `pnpm test` sem MySQL | antes | nenhum teste falha; os pulados são só os que pedem MySQL ou o token do Mercado Pago | lê e corrige |
| P4 | `pnpm test` com MySQL real descartável (padrão e `--no-file-parallelism`), integrado **e** `main` como linha de base | antes | nenhum teste falha e só 1 pulado (o do Mercado Pago). Se uma execução padrão falhar por infraestrutura (deadlock de arquivos que dividem o banco), as duas execuções ficam registradas e a sequencial decide; nenhuma é apagada | lê a falha; se for do PR #20, corrige |
| P5 | mutação: 230 alterações propositais + 53 desvios propostos por revisões, sobre o integrado | antes | 0 sobreviventes, 0 quebraram sem dever, 0 obsoletos (o que ficava equivalente continua equivalente) | corrige o teste que deixou passar; nenhum mutante novo é gerado para engordar número |
| P6 | navegador da Home no build integrado: `placares-real.cjs`, `armazenamento-real.cjs`, varredura visual (96 combinações, 1440 medições), Tab e Shift+Tab (32 combinações em pé, 24 deitado), WebKitGTK (18) | antes | 36 placares com 0 fora do esperado; 0 problema nas varreduras e no teclado; WebKitGTK 0 problema | corrige e refaz o conjunto inteiro |
| P7 | atalhos da Home, função por função, `main` × integrado (`ferramentas/atalhos-da-home.py`, visitante e jogador, celular e computador) | novo | toda função que existe nos dois lados leva ao **mesmo destino** (tela ativa e modais). Só-em-um-lado é conferido contra as decisões de produto aprovadas (Tutorial saiu; Conquistas "em breve"; etc.) | destino diferente sem decisão que o explique = defeito do PR #20 |
| P8 | outros modos e telas no integrado contra a `main`: `e2e-conta-email.py`, `e2e-campeonato-completo.py` com `RECONEXAO=1`, `e2e-team-browser.py`, `e2e-fluxos-segundo-pr.cjs`, `e2e-telas-v10.py`, `e2e-contraste-mensagens.cjs` | novo | cada roteiro roda **uma vez** na `main` e depois **uma vez** no integrado, banco e servidor novos. O que passa na `main` tem de passar no integrado. O que falha nos dois com a mesma mensagem é "já existia", não regressão. Roteiro que não consegue rodar entra como "não executado" com o motivo | roteiro que passa na `main` e falha no integrado: a causa é lida; se passar pela Home, é defeito; se for intermitência já vista na `main`, é dito, sem repetir para "ver se passa" |
| P9 | calibração do monitor de inconsistência transitória | novo | `../../e2e-acesso-1v1/PROTOCOLO-RODADA-4.md`, item 4 | revisão do monitor, no máximo duas |
| P10 | **G2**: online 1×1, `main` × integrado, 30 pares | novo | `PROTOCOLO-RODADA-4.md`, item 7 | defeito da Home ou achado pendente |
| P11 | **G3**: online 1×1 com o PR #23, `main23` × `int23`, 30 pares | novo | `PROTOCOLO-RODADA-4.md`, item 7: 30/30 nos dois lados e nas duas famílias | achado pendente com a causa lida |
| P12 | Firefox e Safari reais | novo | tentar de verdade; se o ambiente não os fornece, dizer qual tentativa foi feita e por que não deu | declarar a impossibilidade (não é aprovação) |
| P13 | testes determinísticos de corrida (envido repetido, tecla F, estado antigo, corrida na sala) | n/a | pertencem ao PR #23 (outra thread). Aqui só se conta o que o PR #23 já tem e se a integração dele com o PR #20 compila e passa | citar o PR #23 |

## Regras de condução (valem para todos)

- Uma execução por vez; nada pesado em paralelo com G2 e G3 (só texto).
- Nenhuma amostra aumenta, nenhuma execução que falhou é repetida, nenhum lote é escolhido. Toda falha, de qualquer
  portão e de qualquer lado, entra no relatório com a causa lida (ou "não determinada").
- Nenhuma asserção sai ou é afrouxada; nenhum tempo limite sobe às cegas; motor, pontuação, Pilas, prêmios, regras,
  servidor, banco e dependências não são tocados neste PR.
- O que o ambiente não deixa verificar (Firefox, Safari real, Safari privado, barras dinâmicas do iPhone) é declarado
  como **não validado**, não como aprovado.

## O que se afirma em cada resultado

- **Tudo verde:** "os portões P1 a P11 passaram nas condições descritas". Não "sem defeito": os portões provam o que
  medem, e 30 execuções de navegador não provam ausência de falha rara.
- **G2 com falha dos defeitos conhecidos nos dois lados:** a Home não é a causa, mas a estabilidade do online 1×1
  **não está demonstrada** até o G3.
- **G3 com qualquer falha:** a estabilidade do online 1×1 **não está demonstrada**; a falha vira achado pendente.
- **Interação com o PR #23:** os testes de censo do `homeLive` leem o motor e **falham** quando o motor do PR #23 entra
  no mesmo ramo; isso é o censo funcionando e está descrito em `INTERACAO-COM-O-PR-23.md`. Quem mesclar por último
  ajusta o censo; este PR não faz isso sozinho porque o motor dele (da `main`) é outro.
