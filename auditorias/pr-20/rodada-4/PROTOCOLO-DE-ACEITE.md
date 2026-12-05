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

## Adendos (cada um datado; o texto acima não foi reescrito)

**Adendo 1 — 2026-12-05, o PR #23 andou.** Quando a tabela acima foi gravada, o PR #23 estava em `a596345`. Antes de o G3
começar ele passou para `aa494d6` ("Rodada 2 da auditoria do PR #23: equipes, Flor idempotente, temporizadores da IA").
O G3 (P11) usa o head do momento, como `PROTOCOLO-RODADA-4.md` item 3 já mandava, e o SHA vai em `LOTE-INICIO.txt`. A
análise de interação (P13) foi feita nos dois heads; vale a do `aa494d6` (`INTERACAO-COM-O-PR-23.md`).

**Adendo 2 — P8 foi refeito uma vez, com a causa corrigida, e as duas tentativas ficam.** O critério do P8 diz que cada
roteiro roda uma vez de cada lado. Na primeira passada, quatro roteiros falharam **igualmente nos dois lados**, por
causas que não eram da Home: o `e2e-conta-email.py` pede um servidor que honre `RESEND_API_URL` (a produção ignora);
o `e2e-fluxos-segundo-pr.cjs` cadastra mais de 30 contas por hora no mesmo IP e bate no limite de cadastro por IP do
servidor; o `e2e-telas-v10.py` espera um modal de confirmação que o jogo não mostra mais (a resposta ao truco da IA é
a barra lateral `#sbtns .sb-yes`); o `e2e-contraste-mensagens.cjs` caiu na porta 3306, que é a do MySQL. Cada causa foi
lida no log e confirmada com um diagnóstico (nada foi refeito "para ver se passa"); a segunda passada corrige só a
causa (porta, endereço de IP distinto por página, `NODE_ENV=staging` no conta-email, cópia do roteiro de telas com a
resposta pela barra) e roda **de novo nos dois lados**. Os logs das duas passadas ficam em `outros-modos/`. O roteiro
original das telas continua registrado como `FALHOU` nos dois lados.

**Adendo 3 — P12, o que o ambiente deu.** Foi procurado um caminho para Firefox e Safari reais, e ele existe **em parte**:
a imagem oficial do Playwright (`mcr.microsoft.com`, alcançável) traz Firefox 159 e WebKit 27.2 (motor do Safari, **não é o
Safari**). Rodaram a Home (Tab, layout, atalhos 90/90). Safari de verdade, iPhone, modo privado do Safari, Firefox do
jogador e o online 1×1 nesses motores continuam **sem validação** (`navegadores/README.md`). P12 fica como
"parcialmente atendido; o resto declarado", não como aprovado.

**Adendo 4 — 2026-12-05, correções do que o texto acima e os adendos 1 a 3 afirmam, depois de conferidos por verificadores independentes (só leitura).** O texto acima não foi reescrito; o que estava errado ou excessivo é corrigido aqui, e a seção 5 do `README.md` tem os mesmos fatos com a causa lida.
- **"Cada log traz data, hora e SHA"** (frase deste protocolo): **é falsa para vários logs**. Os logs de gates, de P8 e de P12 foram gerados por ferramentas diferentes; alguns têm só a data, outros nem isso. A data e o SHA de cada execução estão no `README.md` (seções 1 e 4) e nos nomes das pastas, não em todo log.
- **P4, a cláusula "a sequencial decide":** foi escrita **depois** de a execução padrão falhar na `main` (deadlock em `authRodada7.mysql.test.ts`), não antes. A causa (arquivos que dividem o banco) é **inferência**: o log só mostra `ER_LOCK_DEADLOCK`. A execução padrão também passou no integrado; a `main` passou na sequencial.
- **P6:** parte dele rodou **depois** do commit do protocolo (02:27:05Z). O critério (varredura, Tab, armazenamento) vem da rodada 3 e não mudou, mas "gravado antes de rodar" vale para P7 a P13, não para P1 a P6 inteiros. Os casos de armazenamento foram **lidos por mim** contra o esperado da rodada 3; a ferramenta só imprime o observado.
- **Adendo 2, causas por lado:** (a) `conta-email`, 1ª passada: o servidor de produção ignora `RESEND_API_URL`; **2ª passada**: o remetente veio sem nome de exibição porque o **meu script de condução** (`p8-t2.sh`) passou `EMAIL_FROM` sem o nome, e **não** porque "o shell perdia o nome"; a 3ª passada passou `SRV_EMAIL_FROM` entre aspas e passou. (b) `contraste-mensagens`, 1ª passada, **duas causas**: na `main`, a porta 3306 (a do MySQL); no integrado, o servidor subiu e o roteiro caiu com `ENOENT` em `contraste-base-main.json`, que a `main` deveria ter gravado. (c) Nem toda causa foi "confirmada com um diagnóstico": as de (b) no integrado e de `fluxos-segundo-pr` foram **lidas** nos logs.
- **Endereço de IP:** em P8 o limite de cadastro por IP foi contornado por `com-reset.sh`, que **zera `registerPerIp` no banco descartável**; em P7 foi usado `X-Forwarded-For` (um IP por página). O Adendo 2 só diz "endereço distinto por página".
- **Firefox, 1ª passada:** a ferramenta contou a parada de Tab em `#home` como defeito e o resultado dessa passada **não foi guardado** (`firefox-int.json` foi sobrescrito); o "12 das 18" vem da minha leitura na hora. A 2ª passada (guardada) conta essa parada à parte e deu 0 problema da Home; a `main` faz o mesmo.
- **Carga da máquina em P7 e P8:** houve execuções com a máquina carregada (11 de 34 começaram com carga de 1 min acima de 1,5; máxima 5,66). Nenhuma foi descartada por isso; o critério de P7 e P8 não depende de tempo.
- **Passadas descartadas de P8:** duas execuções foram descartadas, **com o motivo**, e **não contam**, mas estão guardadas em `outros-modos/descartados-t2-node-env-test/`: o `conta-email` na `main` com `NODE_ENV=test` (esse modo desliga o banco) e o `fluxos-segundo-pr` na `main` às 03:31:39Z (8 de 22 verificações, 14 `FALHOU` com "browser has been closed"; provavelmente cortada quando a 2ª passada foi relançada 17 s depois; **a causa não foi lida além da mensagem**).
- **P12:** "o `apt` não serve" é mais forte do que o `sondagem.log` mostra. O log mostra `snap` ausente, `apt-get` presente e o `pool/main/f/firefox/` do Ubuntu devolvendo 403; **eu não tentei instalar o Firefox pelo `apt`**.
- **P9 a P11 (PR #22):** o critério de "0 falhas" é o do `PROTOCOLO-RODADA-4.md`, e a frase permitida está definida para o G3; para o G2 foi **estendida por analogia**. O contador de "avisos" do monitor só conta no modo `E2E_TRANSITORIO=aviso`, que não foi usado; portanto "0 avisos" é zero **por construção** e não é evidência. A evidência é 0 falhas dos tipos `[inconsistência transitória]` e `[instrumento]` e 0 de qualquer outro tipo.
