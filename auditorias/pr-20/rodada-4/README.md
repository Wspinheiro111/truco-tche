# PR #20 (Home nova) — rodada 4: integração com a `main`, censo, portões finais e evidências

Este texto **não é uma nota de aprovação**. Ele diz o que foi feito, o que rodou, **todas** as falhas (inclusive as que
não são da Home) e o que continua sem validação. O PR #20 e o PR #22 continuam em **rascunho**; nada foi mesclado,
publicado, migrado ou implantado, e nada disso será feito sem autorização expressa do Will.

A rodada responde à reauditoria independente da rodada 3 ("reprovado para merge"; a nota não está em nenhum arquivo do repositório e não é citada aqui): P2-20-04 (estabilidade do
online 1×1 não demonstrada), P2-20-05 (conflito com a `main`), P2-20-06 (censo defasado), P3-20-07 (testes presos ao
motor), P3-20-08 (Safari e Firefox não validados) e P3-20-09 (esperas mudam o momento da observação). A missão 3 (os
quatro defeitos do jogo) é do **PR #23**, de outra thread, e não está aqui.

## 0. O que foi pedido e o que NÃO foi feito

| Pedido | Estado |
|---|---|
| Missão 1: integrar a `main` ao ramo do PR #20, de forma definitiva (P2-20-05) | **feito** (seção 2): `7acba19`, conflito só em `legacyMarkup.ts` |
| Missão 2: censo defasado de `homeLive.test.ts` (P2-20-06) | **feito** (seção 3): `c3e81ec`, 109 testes mantidos (listas e contagens do censo ampliadas ao que a `main` trouxe, ver seção 3) |
| Missão 4: PR #22 — preservar a estabilização, separar convergência de estado final de inconsistência transitória, sem mascarar com espera ou nova tentativa | **feito no script e medido**: calibração 6 de 6, G2 30 de 30 e 30 de 30, G3 30 de 30 e 30 de 30, **0 falhas de qualquer tipo** (P9 a P11, seção 4; `auditorias/e2e-acesso-1v1/README.md` no PR #22, seção 10). **Isso não demonstra ausência de falha rara** (seção 7), e o instrumento mudou (o monitor entrou e o gravador de voo saiu), então não se compara com as falhas de E2 e G1 da rodada anterior (`2 de 40 × 0 de 40`, PR #22). Nenhuma espera ou nova tentativa foi acrescentada às verificações do online 1×1 (as esperas novas estão só no autoteste do detector e no controle positivo opcional) |
| Missão 5: portões finais no código integrado, protocolo definido antes, todas as falhas registradas | seção 4 (tabela P1 a P13) |
| P3-20-07: separar o censo do motor dos testes de comportamento da Home | **não feito**; ver seção 8 |
| Firefox e Safari "quando existir ambiente" | **em parte** (seção 6): Firefox 159 e WebKit 27.2 do Playwright rodaram a Home; Safari de verdade não existe aqui |

Não foi tocado: motor, pontuação, Pilas, prêmios, regras, cartas, dependências, servidor, banco. O PR #23 não foi alterado
nem recebeu push **por esta thread** (o head dele andou de `a596345` para `aa494d6` por conta da outra thread); o merge dele com este ramo existe só em `/tmp`, para medir.

## 1. Versões

| O quê | SHA |
|---|---|
| `main` (`origin/main`, não andou durante a rodada) | `78f16dcb3952c277089c977082a300fed926b9df` |
| PR #20, último head auditado (rodada 3) | `674822b829b31d5201f68e6bbda1e4a7bc9ff1a2` |
| PR #20, integração com a `main` | `7acba192fe56d06c98f911646af1a410cd018e8a` |
| PR #20, censo ajustado (**código desta rodada**) | `c3e81ecf3d462937242699d1818d77fe04a86704` |
| PR #20, evidências desta rodada | o último commit do ramo `claude/project-thread-376uaj` depois de `c3e81ec`: só mudam arquivos em `auditorias/` (conferido em `diffs/`). Este arquivo não pode citar o SHA do commit que o contém: o SHA vem no corpo do PR e em `/mnt/project-files/auditorias/pr-20-rodada-4-resumo-para-gpt.md` |
| PR #22, monitor transitório | `ed6888a` |
| PR #22, protocolo da rodada 4 (gravado antes de medir) | `056a096` |
| PR #22, evidências desta rodada | o último commit do ramo `claude/e2e-acesso-1v1-estabilizar-376uaj` depois de `056a096`: resultados do G2, do G3 e da calibração e a seção 10 do README (o SHA vem no corpo do PR e no resumo) |
| PR #23 (outra thread, só medido): primeiro head medido, só em testes de interação (tsc, suíte, censo; **nenhuma medição de navegador usou este head**) | `a596345` |
| PR #23, head quando o G3 começou | `aa494d6e12c162e48c1be7b2ac81c8e5e43ffc45` |

## 2. Missão 1 — a `main` entra no PR #20 (P2-20-05)

`git merge origin/main` (merge, nunca rebase nem amend; sem push forçado). O conflito é só em
`client/src/game/legacyMarkup.ts`, uma linha única de 110 mil caracteres. O arquivo foi refeito pela
costura (`splice-home.mjs`): o arquivo da `main` com só o trecho da Home trocado pelo do PR. Conferido byte a byte:
fora do trecho da Home o arquivo é idêntico ao da `main`; o trecho da Home é idêntico ao do PR em `674822b`; o trecho da
Home na `main` é idêntico ao da base `48706f1`. O prettier nunca roda nesse arquivo.

Depois do merge, a diferença do ramo contra a `main` é só da Home: arte, `GameApp.tsx`, `home.css`, `homeFocusOrder`,
`homeLive`, `homeMarkup`, `legacyMarkup` e uma frase do `README.md` do repositório (`diffs/vs-main.stat.txt`: 19 arquivos).
Os arquivos de motor, servidor, drizzle, cartas e dependências não aparecem
(`diffs/areas-intocadas-arquivos-alterados.txt` está vazio; conferido por **nome** de arquivo alterado; nenhum
stat ou diff de conteúdo inclui o arquivo do motor, `gerar-diffs.sh` o exclui).

## 3. Missão 2 — censo defasado do `homeLive.test.ts` (P2-20-06)

Com a `main` integrada, 3 testes de censo do `homeLive.test.ts` falhavam (a auditoria achou 1, a gravação de
`truco_active_room` de 3 para 4; a execução mostrou mais dois). Todas as diferenças vêm de código da `main` (PR #17) e
nenhuma toca no jogo, no placar, no histórico, no perfil nem nas chaves que a Home lê (`truco_P5`, `truco_hist`).
Ajustadas em `c3e81ec`, cada uma justificada no commit: `truco_active_room` 3→4 (e o teste agora fixa **quem** grava,
não só quantas vezes), a chave `tt_tournament_notices`, um `Object.assign` a mais em `tournamentEntry` e os
temporizadores (`ArrowFunction` 54→59, `Identifier` 43→44, `proceed` na lista). **Nenhum teste foi removido; os 109 continuam.** As listas e as contagens do censo foram ampliadas ao que a `main` acrescentou, cada uma justificada no commit, e há asserções novas (por exemplo, quem grava `truco_active_room`). "Nenhum afrouxado" é o meu julgamento, não uma medida; o diff está em `diffs/desta-rodada-codigo.diff`. Diff: `diffs/desta-rodada-codigo.diff` (só
`homeLive.test.ts`, +32 −7).

Por que o censo não pega isso sozinho de novo: ele continua lendo o motor. Ver a seção 8 (P3-20-07).

## 4. Portões: critério e resultado, falhas incluídas

`PROTOCOLO-DE-ACEITE.md` diz o critério de cada portão. **P1 a P6 rodaram antes de o arquivo existir**, com o critério da rodada 3 (e parte do P6 rodou depois do commit do arquivo: ver o Adendo 4); **P7 a P13 têm o critério gravado antes de rodar**. Os adendos datados dizem o que foi decidido depois, inclusive o Adendo 4, que corrige afirmações do texto original e deste README. Código medido: `c3e81ec` (integrado), salvo onde a linha diz outro. Data, hora e SHA estão nos logs de P1 a P5 e nos arquivos de cabeçalho (`CABECALHO.txt`, `*.cabecalho.txt`, `LOTE-INICIO.txt`); **vários logs não os trazem** (builds laterais, merges, `interacao-pr23/`, parte de P6 e P7), e a ordem desses vem do git e dos adendos.

| Id | Portão | Resultado | Onde |
|---|---|---|---|
| P1 | `pnpm check` (tsc) | **passou** (saída 0) | `gates/check.log` |
| P2 | `pnpm build` | **passou** (saída 0) | `gates/build.log` |
| P3 | `pnpm test` sem MySQL | **passou**: 58 arquivos, 676 testes passam, 137 pulados (os que pedem MySQL e o do Mercado Pago) | `gates/test-sem-mysql.log` |
| P4 | `pnpm test` com MySQL real descartável | **passou** nas duas formas: padrão (71 arquivos, 812 passam, 1 pulado) e sequencial (71, 812, 1). **Falha registrada, não é do PR**: na `main` (linha de base, rodada na árvore do PR #22, `8efec26`, que só difere da `main` `78f16dc` em `scripts/` e `auditorias/`), a execução **padrão** falhou 1 teste (`server/authRodada7.mysql.test.ts`, `ER_LOCK_DEADLOCK`; que seja por arquivos que dividem o banco é **inferência**, pois a sequencial passa: 68 arquivos, 643 passam, 1 pulado). O integrado não falhou nenhuma. As duas ficam. **A cláusula "a sequencial decide" foi escrita depois de a execução padrão falhar** (Adendo 4); lida pelo critério literal, a execução padrão da `main` falhou e a sequencial passou | `gates/test-com-mysql*.log` |
| P5 | mutação sobre o integrado | **230 alterações propositais: 221 mortas, 9 equivalentes que sobrevivem como previsto, 0 sobreviveram, 0 quebraram sem dever, 0 obsoletos** (62 delas são desvios). **53 desvios propostos por revisões independentes: 53 de 53 mortos**. Nenhum mutante novo foi gerado. Isso prova que os testes pegam essas alterações, não todo erro possível | `mutacoes/saida-mutacoes.log`, `saida-candidatos.log` |
| P6 | navegador da Home no integrado (Chromium, build de produção) | **passou**: 36 placares, 0 fora do esperado; 12 casos de armazenamento ilegível/bloqueado/incoerente, **lidos por mim contra o esperado descrito na rodada 3**: a ferramenta só imprime o observado, não tem asserção (o único erro de página é a mensagem "bloqueado" do `localStorage`, `SecurityError`; é igual ao da rodada 3, e a `main` não foi medida de novo nesta rodada); varredura **96 combinações, 1440 medições, 0 problema**; Tab e Shift+Tab em pé **32 combinações, 352 medições, 0 problema** e deitado **24, 312, 0**; WebKitGTK 18 combinações, 0 problema, **mas as larguras pedidas de 320 e 390 saíram com 447 px** (largura mínima desse motor, `navegador/webkit.log`): as larguras de celular estreito não foram medidas nele | `navegador/` |
| P7 | atalhos da Home, função por função, `main` × integrado | **passou**: 90 pares função×execução clicados (25 funções × 4 estados; 100 pares), **90 com o mesmo destino**, 0 diferentes; 10 pares (4 funções) não puderam ser clicados nos dois lados; só o foco depois do clique muda em 6 pares (3 funções; botão de verdade onde havia `<div onclick>`). "Mesmo destino" é tela, modais, painéis, preferências e idioma, não que todo botão chame a mesma função. Mesmo roteiro em Firefox 159 e WebKit 27.2: 90 de 90, foco igual | `atalhos/README.md` |
| P8 | outros modos e telas, `main` × integrado | **nenhum roteiro passou na `main` e falhou no integrado.** Campeonato completo com reconexão e 3×3 passaram nos dois lados na 1ª passada; conta e e-mail e fluxos do segundo PR (74 de 74) passaram nos dois lados **depois de corrigir a causa no roteiro ou no ambiente** (2 a 3 passadas, guardadas, seção 5); **telas: o roteiro original continua `FALHOU` nos dois lados** (só uma cópia com uma função mudada passou); **contraste: `main` e integrado têm os mesmos 96 problemas de 315, 0 novos**, e a 1ª passada falhou por causas diferentes em cada lado (seção 5, #15) | `outros-modos/README.md` |
| P9 | calibração do monitor de inconsistência transitória | **passou**: 3 pares (`main` × integrado), **6 de 6 execuções passaram, 0 falhas `[inconsistência transitória]` e 0 `[instrumento]`**, nenhum falso alarme (o contador de "avisos" é 0 por construção: o modo aviso não foi usado). Carga de 1 min ao iniciar de 0,29 a 1,71 (1 execução acima de 1,5). Não conta em nada; só mostra que o monitor não dispara em jogo normal nessas 6 | PR #22: `resultados-resumo/rodada-4/calibracao-1/` |
| P10 | G2: online 1×1, `main` × integrado, 30 pares | **passou pelo critério gravado antes** (nenhuma falha atribuída à Home, nenhuma não determinada): **30 de 30 nos dois lados** (IC95% de Wilson 89 a 100%), 0 pares discordantes, 0 falhas de qualquer tipo, 0 execuções inválidas; mediana 58,85 s (o `resumo.py` imprime 58,9 s: ele pega o valor central superior). **Máquina não quieta em 16 das 60 execuções** (carga de 1 min ao iniciar acima de 1,5; máxima 2,36). A frase que o protocolo permite para o G3, estendida ao G2 por analogia (o protocolo não a definiu para o G2): *30 de 30 nos dois lados (IC95% de Wilson 89 a 100%), sem inconsistência transitória vista pelo monitor* | PR #22: `resultados-resumo/rodada-4/G2/` |
| P11 | G3: online 1×1 com o PR #23 (`aa494d6`), `main23` × `int23`, 30 pares | **passou pelo critério gravado antes** (30 de 30 nos dois lados nas duas famílias): **30 de 30 e 30 de 30** (IC95% 89 a 100%), 0 pares discordantes, 0 falhas de qualquer tipo, 0 inválidas; mediana 59,65 s (o `resumo.py` imprime 59,8 s: valor central superior). **Máquina não quieta em 12 das 60** (máxima 1,89). O `int23` leva o patch do censo (só teste, não entra no `dist/`). O PR #23 estava em `aa494d6` no `LOTE-INICIO` do G3 (05:03:58Z) e na conferência do lote entre o G2 e o G3, e de novo às 10:33Z, **4 h depois do fim do G3** (`G3/PR23-HEAD-CONFERIDO-DEPOIS.txt`; a conferência que citei às 06:07Z não deixou arquivo). Frase permitida do protocolo | PR #22: `resultados-resumo/rodada-4/G3/` |
| P12 | Firefox e Safari | **parcial**: Firefox 159 e WebKit 27.2 (Playwright) rodaram a Home (Tab, layout, atalhos); **Safari de verdade e o online 1×1 nesses motores não foram validados** (seção 6) | `navegadores/` |
| P13 | testes determinísticos de corrida | pertencem ao PR #23. Aqui: o merge local do PR #23 (`aa494d6`) com este ramo passa em `pnpm check` (tsc, saída 0, com o patch do censo; o `aa494d6` sozinho também) e em `pnpm build` (saída 0), e a suíte inteira com MySQL descartável passa **com o patch do censo** (75 arquivos, 852 passam, 1 pulado; em `a596345`: 847 e 1); sem o patch, 5 testes de censo da Home falham, de propósito (`INTERACAO-COM-O-PR-23.md`). **Os testes determinísticos de corrida do próprio PR #23 não foram contados aqui** (são do PR #23, de outra thread) | `interacao-pr23/`, `gates/check-*` |

## 5. Todas as falhas e anomalias da rodada, sem descarte

Cada linha diz o que falhou ou saiu do esperado, a causa e **como ela foi estabelecida** (lida no log, lida no código ou
inferida), de quem é e o que foi feito. Onde a primeira passada **não foi guardada**, está dito na linha (#6 e #19); onde
foi guardada, as duas passadas estão na pasta. Esta tabela foi conferida contra os logs por verificadores independentes
(só leitura) depois de escrita; o que eles acharam errado ou omitido foi corrigido aqui e está no Adendo 4 do protocolo.

| # | Onde | O que falhou ou saiu do esperado | Causa (e como foi estabelecida) | De quem | O que foi feito |
|---|---|---|---|---|---|
| 1 | M1 | `git merge origin/main` deu conflito em `legacyMarkup.ts` | a `main` e o PR mudaram a mesma linha (única, de 110 mil caracteres); lida | merge | refeito pela costura, conferido byte a byte (seção 2) |
| 2 | M2 | 3 testes de censo do `homeLive.test.ts` falharam depois do merge (a auditoria citava 1) | código novo da `main` (PR #17: `truco_active_room`, `tt_tournament_notices`, `Object.assign`, temporizadores); lida em `gates/merge-*.log` e `p2-20-06-check.log`. O teste do PR lê o motor (P3-20-07) | interação do teste do PR com a `main` | censo ajustado em `c3e81ec` (seção 3) |
| 3 | P4 | **na `main`** (árvore do PR #22, `8efec26`), a suíte com MySQL em execução padrão falhou 1 teste (`authRodada7.mysql.test.ts`, `ER_LOCK_DEADLOCK`) | o deadlock está no log; **que seja por arquivos que dividem o banco é inferência** (a sequencial passa) | `main` (já existia) | **não corrigido**; a sequencial passou na `main` (643, 1 pulado) e as duas passaram no integrado |
| 4 | P6 | um erro de página nos casos de armazenamento (a mensagem "bloqueado" do `localStorage`, `SecurityError`) | o caso força o bloqueio; igual ao da rodada 3. A ferramenta só imprime o observado: o "como esperado" é leitura minha | esperado | nada |
| 5 | P6 | no WebKitGTK, as larguras pedidas de 320 e 390 saíram com 447 px | lido em `navegador/webkit.log` (largura mínima desse motor) | ferramenta/motor | dito na seção 4; essas larguras não foram medidas nele |
| 6 | P7 | 3 tentativas da ferramenta de atalhos não valeram: (a) o jogador/computador não abriu depois de 23 e tantos cadastros, nos dois lados; (b) o roteiro só media telas e modais; (c) no WebKit o socket recusou ("missing JWT cookie") | (a) **inferida** do limite de 30 cadastros por hora por IP (`server/authRateLimit.ts`) e da contagem; o log mostra só `TimeoutError` e o servidor não registra a recusa. (b) lida no código. (c) **lida** no log do servidor (`Auth rejected: missing JWT cookie`) | ferramenta | ferramenta corrigida (um IP por página; mede painéis, preferências e idioma; sem `X-Forwarded-Proto` no WebKit). As 3 tentativas e os logs de servidor ficam em `atalhos/tentativa-*` |
| 7 | P7 | o foco depois do clique difere em 6 pares função×execução (3 funções); 10 pares (4 funções) não foram clicados nos dois lados | 6: botão de verdade onde havia `<div onclick>`, de propósito; 10: o elemento fica invisível naquele estado, dos dois lados (atalho de admin para quem não é admin; entrar, cadastrar e conta sem haver conta); lido em `atalhos/*.json` | Home / ferramenta | dito, não escondido (`atalhos/README.md`) |
| 8 | P7 e P8 | **a máquina não esteve quieta**: 11 das 34 execuções de P7 e P8 com carga registrada (as tentativas que não valeram incluídas) começaram com carga de 1 min acima de 1,5; máxima 5,66 (`fluxos-segundo-pr` do integrado, 1ª passada) | lido nos cabeçalhos dos logs | ambiente | nenhuma execução foi descartada por isso; o critério de P7 e P8 não depende de tempo |
| 9 | P8 | `conta-email`, 1ª passada, nos dois lados: e-mail de confirmação não chegou | o servidor em produção ignora `RESEND_API_URL`; lido no código | ambiente do roteiro | servidor com `NODE_ENV=staging` |
| 10 | P8 | `conta-email`, tentativa com `NODE_ENV=test` | `NODE_ENV=test` desliga o banco; lido no código | ambiente do roteiro | **descartada com o motivo**, guardada em `outros-modos/descartados-t2-node-env-test/` |
| 11 | P8 | `conta-email`, 2ª passada, nos dois lados: `AssertionError`, o remetente veio sem o nome de exibição | **o script de condução (`p8-t2.sh`) passou `EMAIL_FROM` com o endereço puro**, sem o nome que o roteiro exige (`Truco Tchê <…>`); lido no script e no log. (A explicação que eu tinha escrito, "a separação do shell perdia o nome", estava errada: nunca houve nome para perder.) | meu script de condução | a 3ª passada passou o remetente completo por `SRV_EMAIL_FROM`, entre aspas; passou nos dois lados |
| 12 | P8 | `fluxos-segundo-pr`, 1ª passada, nos dois lados: 2 falhas de 59 ("Muitos cadastros saíram desta rede") | limite de 30 cadastros por hora por IP (`registerPerIp`), mensagem no log; a máquina tem um IP só | ambiente | contagem zerada **só no banco descartável** durante o roteiro; 2ª passada **74 de 74** nos dois lados |
| 13 | P8 | `fluxos-segundo-pr`, execução na **`main`** às 03:31:39Z, interrompida: "8 de 22 verificações passaram", 14 `FALHOU` com "browser.newContext: Target page, context or browser has been closed" | **provavelmente cortada quando a 2ª passada foi relançada, 17 s depois**; o log só diz que o navegador foi fechado, e eu não li mais que isso | meu processo | **descartada, mantida** em `outros-modos/descartados-t2-node-env-test/` (a pasta tem este e o `conta-email` descartado); não conta |
| 14 | P8 | `telas-v10` original, nos dois lados: "A partida contra o Gauchão não terminou" | o roteiro só procura modal, e o Truco da IA hoje é respondido pela barra lateral (`#sbtns .sb-yes`); **já era assim na `main`**; lido no diagnóstico na `main` (`diag-telas-main.*`) | roteiro defasado | **o original continua `FALHOU` nos dois lados**, intocado. Uma **cópia** com uma função mudada passou nos dois (`telas-v10-diff-da-copia.diff`) |
| 15 | P8 | `contraste-mensagens`, 1ª passada: **duas causas diferentes**. Na `main`: não rodou, porta 3306 (a do MySQL), `servidorSubiu=nao`. No integrado: o servidor subiu (porta 3406) e o roteiro falhou com `ENOENT` ao abrir `contraste-base-main.json`, a base que a `main` deveria ter gravado | lido nos dois logs; a do integrado é **consequência** da falha da `main` | meu erro (porta) | outra porta nos dois; 2ª passada rodou |
| 16 | P8 | `contraste-mensagens`, 2ª passada: **96 de 315 verificações abaixo de 4,5, na `main` e no integrado** | contrastes de modais de conta, patrocinador, Piquetes, tela final, Envido e Flor, que a Home não toca; lido em `contraste-base-main.json` e no log | `main` (já existia) | **não corrigido**; 0 novos e 0 piores no integrado. `m-create-tournament` **não foi medido** em 8 combinações (seção 7) |
| 17 | P8 | no `campeonato-completo`, que passou, o log do servidor tem 2 erros: `[Tournament] Certificate generation failed … Storage proxy credentials missing` (nos dois lados) e `[Socket] Could not persist reconnection marker for 2Z6G` (só no log da `main`, uma vez) | o 1º: o ambiente descartável não tem `BUILT_IN_FORGE_API_URL/KEY` (mensagem do próprio erro). O 2º: **causa não lida** | ambiente (1º); não determinada (2º) | **não atribuídos à Home**; o roteiro passou apesar deles |
| 18 | P12 | `sondagem.log` tem um `ImportError` (`gi`) na tentativa de usar o WebKitGTK por Python | o módulo `gi` não importa neste Python; lido no log | ambiente | o WebKitGTK foi usado por outro caminho (MiniBrowser/selenium, `navegador/`) e depois o WebKit do Playwright |
| 19 | P12 | no Firefox, a 1ª passada da ferramenta contou a parada de Tab na área rolável `#home` como defeito da Home (12 das 18 combinações) | a `main` faz o mesmo (`foco-rolavel-firefox-main.json` contra `…-int.json`). **A 1ª passada não foi guardada** (o arquivo `firefox-int.json` foi sobrescrito); o "12 das 18" é o que eu li na hora | `main` (já existia) | a ferramenta passou a contar essa parada à parte; a Home ficou com 0 problema (seção 6) |
| 20 | P13 | o PR #23 **andou no meio da rodada**: `a596345` → `aa494d6` | outra thread empurrou mais um commit | PR #23 | medi de novo e refiz o patch; as duas medições ficam (`INTERACAO-COM-O-PR-23.md`) |
| 21 | P13 | no merge local com o PR #23 (nos dois heads), **5 dos 109** testes de `homeLive.test.ts` falham, sem o patch | o censo lê o motor, e o PR #23 mexe no motor (`guardedTimeout`, `_gen`, `_envResolving`, `_florResolving`); lido nos logs e no motor (só por Read e Grep) | interação PR #20 × PR #23 | patch de teste por head, **arquivado em `interacao-pr23/` e não aplicado a nenhum ramo**; com ele 109 de 109 e a suíte inteira passa (852, 1 pulado em `aa494d6`; 847, 1 pulado em `a596345`). Quem mesclar por último aplica ou refaz |
| 22 | PR #22 | duas execuções de desenvolvimento do script, antes do commit `ed6888a` (02:16Z e 02:18Z), ligavam o controle positivo: a 1ª falhou com `[inconsistência transitória]` (o monitor anotou o estado antigo injetado, T1 e T2), a 2ª passou | o monitor funcionou e a execução reportou o estado injetado como falha; o que mudou no script entre as duas **não está registrado à parte** | desenvolvimento | não contam em nenhuma medição. Os logs estão em `resultados-resumo/rodada-4/desenvolvimento-monitor/` (PR #22). O controle foi refeito com o script final, depois do G3: 2 de 2 execuções passaram e o monitor viu T1 e T2 nas duas (README do PR #22, 10.3) |
| 23 | P9 a P11 | calibração, G2 e G3: **nenhuma falha de qualquer tipo, nenhuma execução inválida** | n/a | n/a | n/a. Mas: **16 das 60 execuções do G2 e 12 das 60 do G3 começaram com a máquina não quieta** (carga de 1 min acima de 1,5; máximas 2,36 e 1,89), e 1 das 6 da calibração (1,71), como o protocolo manda marcar. Contam do mesmo jeito |
| 24 | método | um `grep` pelo shell sobre `client/public` foi barrado pelo classificador do ambiente | restrição do ambiente | ambiente | não refeito pelo shell; o motor foi lido só por Read e Grep |
| 25 | GitHub | o PR #20 aparece como `mergeable: false` (`dirty`) no head `674822b` | o ramo ainda não tinha o merge da `main`; ele estava só local até o push desta rodada | esperado | some depois do push |

**O que a tabela não diz:** que as causas de #3, #14 e #16 sejam pequenas; elas não são da Home e **não foram corrigidas aqui**.
A coluna "De quem" é a minha leitura, não a do auditor.

## 6. Navegadores: o que rodou, o que não rodou (P3-20-08, P12)

Na rodada 3 a conclusão foi "o ambiente não tem Firefox nem Safari". Desta vez foi **procurado** um caminho
(`navegadores/sondagem.log`): os CDNs de navegador do Playwright e o Mozilla não respondem (código 000), o Chrome for
Testing e o `pool/main/f/firefox/` do `archive.ubuntu.com` devolvem 403, o `snap` não existe e o `apt-get` existe, mas eu
**não instalei o Firefox por ele** (o pacote do Ubuntu para Firefox é um atalho para o snap, e isso eu não verifiquei);
**o registro de imagens da Microsoft
(`mcr.microsoft.com`) responde**. A imagem oficial `mcr.microsoft.com/playwright/python:v1.65.3-noble`
(digest em `navegadores/imagem-digest.txt`) traz **Firefox 159** (compilação do Playwright) e **WebKit 27.2** (o motor do
Safari compilado para Linux). Nessa imagem rodaram, sem mudança de lógica, as ferramentas da Home:

| O quê | Firefox 159 | WebKit 27.2 |
|---|---|---|
| Tab, Shift+Tab e layout da Home (visitante sem e com histórico, 9 larguras de 320 a 1920) | 18 combinações, **0 com problema** | 18 combinações, **0 com problema** |
| Atalhos da Home, função por função, contra o Chromium | **90 de 90** com o mesmo destino, foco igual | **90 de 90**, foco igual |

No WebKitGTK (MiniBrowser, `navegador/webkit.log`) as larguras pedidas de 320 e 390 px saíram com **447 px** (mínimo desse motor): essas duas não foram medidas nele; o WebKit do Playwright mediu as 9 larguras.

**Achado que não é da Home** (`navegadores/README.md`): no Firefox, a área rolável `#home` recebe foco de Tab quando a
tela rola (1 parada extra). A `main` faz o mesmo (`foco-rolavel-firefox-main.json` contra `…-int.json`). A primeira
passada da ferramenta contou isso como defeito da Home (12 das 18 combinações; **essa passada não foi guardada**, o
`firefox-int.json` foi sobrescrito, e o "12 das 18" é o que li na hora); a ferramenta passou a contar essa parada à parte
e a 2ª passada ficou com 0 problema da Home. Se o foco cair no contêiner antes do primeiro botão incomoda quem usa teclado no
Firefox, é decisão de produto separada e **já existia**; não foi mexido.

**Continua sem validação, e não deve ser lido como aprovado:**
- Safari de verdade (macOS e iPhone): barra de endereços dinâmica (`dvh`/`svh`), áreas seguras, teclado do iOS, modo
  privado, rolagem com inércia, toque real. O WebKit do Playwright não é o Safari.
- Firefox estável do jogador e Firefox no Android.
- **O online 1×1 em Firefox e WebKit**: o `e2e-acesso-1v1.py` e o monitor foram escritos e medidos em Chromium.
- Cookie `Secure` em https no Safari: no WebKit o roteiro de atalhos não manda `X-Forwarded-Proto: https`, porque esse
  WebKit não guarda cookie `Secure` em `http://localhost`.
- Nenhum teste em tela de toque real, só a emulação do Playwright.

## 7. Achados pendentes (nenhum é da Home, nenhum foi corrigido aqui)

Nenhum destes é da Home e nenhum foi corrigido aqui (não era o pedido e tocaria jogo, servidor ou testes de outro PR). Cada um
está na tabela da seção 5 com a causa lida. Ordem: do que mais pesa para o merge para o que menos pesa.

| # | Achado | Onde | Já existia na `main`? | Sugestão (não feita) |
|---|---|---|---|---|
| 1 | **PR #20 × PR #23: o `homeLive.test.ts` lê o motor**, então quem mesclar por último reprova 5 de 109 testes de censo da Home até aplicar o patch. O patch está **amarrado ao head** `aa494d6`; se o PR #23 andar, precisa ser refeito | `INTERACAO-COM-O-PR-23.md`, `interacao-pr23/` | não: só aparece com os dois PRs juntos | quem mesclar por último aplica o patch ou o refaz; decidir a ordem de merge |
| 2 | **P3-20-07 não feito**: o censo do motor e o comportamento da Home seguem no mesmo arquivo | seção 8 | n/a | rodada própria: separar e medir a mutação de novo |
| 3 | `pnpm test` com MySQL em execução padrão dá deadlock (`authRodada7.mysql.test.ts`, `ER_LOCK_DEADLOCK`) na `main` (inferência: arquivos que dividem o banco) | seção 5 #3 | **sim** | rodar sequencial (`--no-file-parallelism`) na CI ou dar um banco por arquivo |
| 4 | 96 de 315 verificações de contraste abaixo de 4,5 (Cantar Envido e Envido, Flor, chave de torneio, trilha dos Piquetes, tela final, `m-auth`, `m-delete-user`, `m-sponsor-form`); `m-create-tournament` não medido em 8 combinações; os 315 são só das áreas medidas | seção 5 #16, `outros-modos/` | **sim** (mesmos 96 na `main`) | PR de acessibilidade à parte |
| 5 | no Firefox, a área rolável `#home` vira uma parada de Tab quando a tela rola | seção 5 #19, `navegadores/README.md` | **sim** | decisão de produto (`tabindex`) |
| 6 | `scripts/e2e-telas-v10.py` está defasado: o Truco da IA agora é respondido pela barra lateral, não por modal; o original continua `FALHOU` nos dois lados | seção 5 #14, `outros-modos/` | **sim** | atualizar o roteiro (há uma cópia que passa) |
| 7 | `e2e-conta-email.py` e `e2e-fluxos-segundo-pr.cjs` só rodam numa máquina de um IP se o servidor não for de produção e o limite de cadastro por IP for zerado no banco descartável | seção 5 #9 a #12 | **sim** | documentar no cabeçalho dos roteiros |
| 8 | **`saveGameState` nunca grava**: a variável `G` não está declarada onde a função a usa e o erro é engolido (`try/catch` vazio); a partida em andamento não se salva | motor (`game-runtime.js`), achado por leitura nesta e na rodada anterior | **sim** (já está na `main`) | decidir se é defeito ou código morto; não é da Home |
| 9 | **Os rótulos dos atalhos mudaram** (botão de verdade onde havia `<div onclick>`, 6 pares função×execução com o foco diferente), **mas não existe uma tabela rótulo × decisão aprovada pelo Will** que diga qual rótulo vale para cada destino | `atalhos/README.md` | não: é a Home nova | o Will conferir os rótulos da tela nova uma vez |
| 10 | **Histórico do online 1×1**: E2 deu 29 de 30 (1 falha de 30) no script novo, o G1 deu 9 de 10, e os dois lados somados dão 2 falhas em 40 contra 0 em 40; **o instrumento mudou na rodada 4** (monitor sem espera), então G2 e G3 **não são comparáveis** com E2 e G1 | `auditorias/e2e-acesso-1v1/README.md` (PR #22), seções 3 a 9 e 10.4 | n/a | tratar G2 e G3 como medição nova, não como "resolveu" o histórico |

**Não validado (e não deve ser lido como validado):**

- **Safari de verdade** (macOS e iPhone), toque real, barra de endereços dinâmica, áreas seguras, modo privado; Firefox estável do
  jogador e Firefox no Android. O WebKit do Playwright **não é** o Safari (seção 6).
- **O online 1×1 em Firefox e WebKit**: o roteiro e o monitor foram escritos e medidos só em Chromium 158.
- **Ausência de falha rara no online 1×1**: G2 e G3 têm 30 execuções por lado. Com 0 falhas em 30, o IC95% de Wilson
  chega a cerca de 11% de falha; uma falha de 1 em 50 passaria despercebida em 30 execuções com probabilidade de cerca de 55%.
  O monitor procura duas condições (T1 e T2) e as etiquetas logo após cada resultado; outra inconsistência não seria vista.
- **Máquina quieta**: 28 das 120 execuções do G2 e do G3 começaram com carga de 1 min acima de 1,5 (16 de 60 e 12 de 60), e 11
  das 34 execuções de P7 e P8 (máxima 5,66).
- **O que o PR #23 fará depois de `aa494d6`**: o G3 vale para esse head.
- **O código da Home em produção real** (Manus, TiDB, rede de verdade, jogadores): nada aqui toca produção.

## 8. O que não foi feito (dito de propósito)

- **P3-20-07, testes presos ao motor.** `homeLive.test.ts` continua lendo o motor (é por isso que ele pegou a mudança da
  `main` e pega a do PR #23). Separá-lo em "censo do motor" e "comportamento da Home" muda o desenho dos 109 testes e
  precisaria de uma rodada de mutação nova; não foi feito para não mexer no que já tem mutação medida. O custo disso
  está descrito em `INTERACAO-COM-O-PR-23.md`: quem mesclar por último ajusta o censo, com um patch pronto para cada
  head do PR #23.
- **Safari e Firefox de verdade**: seção 6.
- **Mutantes novos para engordar número**: nenhum.
- **Os quatro defeitos do jogo**: são do PR #23, que **não** foi alterado aqui. O merge local dele com este ramo (em
  `/tmp`) só serve para medir.
- **Merge, publicação, deploy, migração**: nada, e nada será feito sem autorização expressa.
- **Uma restrição de método que apareceu**: um `grep` pelo shell sobre `client/public` foi barrado pelo classificador do
  ambiente nesta janela; não foi refeito pelo shell. O motor foi lido só pelas ferramentas Read e Grep. A conferência de
  "áreas intocadas" usa nomes de arquivo (`git diff --name-only`), não conteúdo.

## 9. Como repetir

```
# builds de medição (pastas fora do repositório, uma por versão): git worktree add <pasta> <sha>; node_modules por symlink; pnpm build
#   main 78f16dc, integrado c3e81ec, e para o PR #23: main23 aa494d6 e int23 (integrado + merge local de aa494d6, não publicado)
pnpm check && pnpm build
pnpm test                                       # sem MySQL
MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/<banco descartável com o esquema de e2e_modelo_main> NODE_EXTRA_CA_CERTS=<ca.pem> VAPID_PUBLIC_KEY=<60 A> pnpm test --no-file-parallelism
python3 /mnt/project-files/ferramentas/home-nova/rodada-3/mutacoes.py        # REPO=<raiz>; 230 alterações; candidatos.py com candidatos-caca-2.json: 53 desvios
python3 auditorias/pr-20/rodada-4/ferramentas/atalhos-da-home.py ...         # P7 (ver o cabeçalho do arquivo); compara-atalhos.py compara dois resultados
BROWSER=firefox bash auditorias/pr-20/rodada-4/navegadores/no-container.sh teclado-playwright.py ...   # Firefox/WebKit pela imagem do Playwright
bash auditorias/pr-20/rodada-4/outros-modos/ferramentas/p8-t2.sh ...          # P8: os drivers estão em outros-modos/ferramentas; cada um diz o que espera
bash auditorias/pr-20/rodada-4/diffs/gerar-diffs.sh                           # da raiz do repositório: os diffs e o conferidor de áreas intocadas
# G2/G3: **no ramo do PR #22** (`claude/e2e-acesso-1v1-estabilizar-376uaj`; não está neste ramo): auditorias/e2e-acesso-1v1/README.md, seção 10
```

Precisa de MySQL em Docker (`truco-mysql`, root/root), `NODE_EXTRA_CA_CERTS` com o `ca.pem` do contêiner, `pip install playwright`
(Chromium em `/opt/pw-browsers`) e, para Firefox e WebKit, Docker com acesso a `mcr.microsoft.com`.

## 10. O que há nesta pasta

| Caminho | O que é |
|---|---|
| `README.md` | este arquivo |
| `PROTOCOLO-DE-ACEITE.md` | o critério de cada portão P1 a P13, gravado antes, com os quatro adendos datados |
| `INTERACAO-COM-O-PR-23.md`, `interacao-pr23/` | PR #20 × PR #23: o que o censo vê, um patch por head do PR #23 e os logs |
| `gates/` | tsc, build, suítes (sem e com MySQL; `main` como linha de base; builds das quatro versões de medição; tsc do `int23` e do `main23`) |
| `mutacoes/` | mutação (230) e candidatos (53) sobre o integrado |
| `navegador/` | P6: Chromium, a Home no build integrado (placares, armazenamento, varredura, Tab, WebKitGTK) |
| `navegadores/` | P12: Firefox 159 e WebKit 27.2 pela imagem do Playwright: sondagem do que o ambiente dá, resultados, capturas |
| `atalhos/` | P7: atalhos da Home, função por função, `main` × integrado e Chromium × Firefox × WebKit; três tentativas que não valeram |
| `outros-modos/` | P8: seis roteiros, `main` × integrado, as passadas guardadas, as duas descartadas com o motivo e os scripts de condução |
| `diffs/` | SHAs, diffs contra a `main` e contra o último head auditado, conferidor de áreas intocadas, `gerar-diffs.sh` |
| `ferramentas/` | as ferramentas de navegador desta rodada (atalhos, teclado em Playwright, foco do rolável, cópia do roteiro de telas) |
