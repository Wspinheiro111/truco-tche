# PR #20 — Rodada 2 — Evidências para a nova auditoria

Home nova (visual do galpão à noite), rascunho, **sem merge**. Esta rodada responde à auditoria do GPT sobre o head `0359831`
(P2-20-01, P3-20-02, P3-20-03 e a condição de estabilidade do e2e). **Nada aqui é nota de mim mesmo**: são medições, logs e diffs
para a próxima auditoria independente.

| | SHA completo |
|---|---|
| base do PR (main auditada) | `48706f10245f96779968d466cb0d7483f0f17086` |
| último head auditado pelo GPT | `03598311a4e3d65a231f8db1588ebac366694577` |
| **código desta rodada** | `d6f409a0494b25ae2a8d98250914f40f6947f8c4` |

Todo log, medição e foto desta pasta foi feito no build de `d6f409a`. Os commits depois dele só mexem em `auditorias/`
(`git diff d6f409a HEAD --stat` mostra só esta pasta). Os commits da rodada: `diffs/commits.txt`.

Tudo rodou num banco MySQL descartável local, sem e-mail, senha ou chave de verdade nos logs. Quem entrou é simulado
respondendo `localAuth.profile`; os nomes de teste são neutros ("Jogador Teste", "Ana").

## 1. Restrições da seção 7 (conferidas)

| Restrição | Resultado | Como conferir |
|---|---|---|
| Sem cartas, regras do jogo, motor | nenhum arquivo de cartas, `game-runtime.js` nem `game.css` no diff | `diffs/arquivos-alterados.txt` |
| Sem `shared/`, `server/`, `drizzle/`, dependências, migrações, variáveis de ambiente, `package.json`, lockfile | nenhum no diff | idem |
| Sem merge, sem deploy | PR segue rascunho; nada publicado | `gh api repos/Wspinheiro111/truco-tche/pulls/20 --jq .draft` |
| `legacyMarkup.ts` fora da Home idêntico byte a byte à base | **igual** (`foraDoTrechoIgual: true`, 86 532 bytes) | `confere-trecho.json`, `ferramentas/confere-trecho-48706f1.mjs` |
| Visual da Home preservado | no HTML da Home a única mudança desta rodada (commit `ebd5f41`) é a **ordem**: a barra de atalhos vem antes das moedas e a saudação depois, para o Tab (o CSS desenha igual); de `ebd5f41` a `d6f409a` o HTML não mudou; o resto é CSS de letra grande, espaço e foco | `home-diff-rodada1-rodada2.txt`, `diffs/home-trecho-48706f1-vs-rodada2.diff`, `home-rodada2.html` |
| Sem decisão nova de produto | as decisões em aberto estão listadas na seção 9, nenhuma foi tomada por mim | — |

O único arquivo fora de `client/src/game` e `client/public/arte/home` que o PR toca é o `README.md` da raiz (uma frase sobre onde fica "Termos e privacidade", desde a rodada 1).

## 2. Fechamento por achado do GPT

### P2-20-01 — armazenamento ilegível lido como zero

- **O que mudou** (`homeLive.ts`): a leitura devolve três coisas diferentes, `{readable:true, raw:"…"}`, `{readable:true, raw:null}`
  (aparelho novo, legítimo) e `{readable:false}` (o navegador não deixou ler: `getItem` lança, `window.localStorage` lança).
  Ilegível **não mostra número nenhum**. Só se usa `getItem`; nada é gravado. O perfil só aparece se for coerente
  (vitórias ≤ partidas, seguidas ≤ vitórias, vitórias + derrotas ≤ partidas).
- **No navegador de verdade** (`comportamento-no-navegador/armazenamento-real.log`, Chromium contra o build final):
  `getItem` lançando → perfil e última partida **escondidos** (não "0 vitórias"); `window.localStorage` lançando → idem
  (a página tem 1 erro não tratado, que vem do motor e é **o mesmo na main**: `comportamento-no-navegador/erro-getter.log`);
  perfil incoerente (5 vitórias em 3 partidas; 9 seguidas em 4 vitórias) → escondido; aparelho novo → "0 vitórias", que é o
  dado real. JSON de perfil quebrado: o próprio jogo o reescreve com um perfil novo ao iniciar (a linha do log mostra o que ficou
  guardado), então a Home mostra o que o jogo guarda agora.
- **Testes** (`homeLive.test.ts`, 62 testes; `homeMarkup.test.ts`, 39): `getItem` lançando, `window.localStorage` com getter que
  lança, JSON quebrado, tipos errados, números impossíveis, e laço de armazenamentos estranhos com os nós começando visíveis
  (a Home tem de os esconder, não só "não desenhar").
- **Limites conhecidos, de propósito** (também no cabeçalho do `homeLive.ts`): o XP não é cruzado com as vitórias (só o jogo sabe
  o que cada partida rende); se o jogo não conseguir gravar uma derrota, o guardado fica uma partida atrás do que ele tem na
  memória; o selo de nível e as moedas do cartão (`#pb-lv`, `#pb-coins`) são do motor, que trata armazenamento ilegível como
  perfil inicial.

### P3-20-02 — placar e resultado incoerentes; "hoje" no futuro

- **O que mudou**: a última partida só aparece se o placar e o resultado forem coerentes com a regra do jogo (o vencedor chegou
  a 12 pontos, `TARGET_1V1`, e tem mais que o perdedor, e `win`/`loss` concorda com quem venceu). Uma data de amanhã nunca vira
  "hoje" (o rótulo de dia some); depois de 30 dias a data some. A Home aberta e parada na virada do dia se redesenha sozinha
  (temporizador até a próxima meia-noite local, por calendário, certo também nos dias de 23 h e 25 h; desligado quando a Home sai).
- **Amarrado ao motor por teste**: toda chamada de `endGame(` em `game-runtime.js` vem depois da guarda "alguém chegou na meta"
  (9 chamadas) e só há dois pontos que gravam histórico, então o histórico nunca recebe partida sem vencedor.
- **No navegador de verdade**: placar × resultado discordando (5×12 "win") e sem vencedor (7×3) → última partida escondida,
  números do perfil mantidos; data de amanhã → sem "hoje"; 40 dias atrás → sem rótulo (`comportamento-no-navegador/armazenamento-real.log`).
  Virada do dia com o relógio da página controlado (`comportamento-no-navegador/virada-do-dia.log`): 23:59:53 "hoje" →
  00:00:04 "ontem" **sem ninguém tocar em nada** → na noite seguinte "há 2 dias".
- **Testes**: `ts` 0/−1/+1, nome em branco, 30/31 dias, DST (fuso `America/New_York`, dias de 23 h e 25 h, na conta do rótulo **e** no
  rearme do temporizador), piso de 1 s, `NaN`, temporizador sem vazar (instalar/desligar/reinstalar).

### P3-20-03 — ordem do Tab, desktop e celular, com e sem `reading-flow`

- **O que mudou**: onde o navegador tem `reading-flow` (`grid-rows` no `.hm-app`, `grid-columns` no `.hm-body` a partir de 1024 px), o
  Tab segue o que se vê. Onde não tem, `homeFocusOrder.ts` move o MESMO nó (barra de atalhos e "Mais do Pago") no HTML conforme a
  largura, sem cópia, sem `id` repetido, sem `tabindex` positivo, e devolve o foco ao nó que estava focado se ele for movido. A
  barra de baixo (celular em pé) tem `scroll-padding-bottom` para o foco não ficar escondido sob ela; onde ela é solta (celular
  deitado baixo, computador) o espaço **some pela mesma condição** (`max-height:520px`, `min-width:1024px`), e há `scroll-padding-top`
  de 8 px para o anel de foco não perder o lado de cima no Tab para trás.
- **Medido** (`teclado/`): Tab e Shift+Tab só com o teclado, ordem lógica por grupo, todo controle visitado uma vez, foco dentro
  da tela e fora da barra fixa, sem `tabindex` positivo, sem `id` repetido.
  - `teclado-final.{log,json}`: Chromium, 4 estados × letra 100/125/150/200% × {`reading-flow` nativo, sem `reading-flow` (só o JS)} ×
    11 tamanhos (320×568 a 1920×1080) = **32 combinações, 352 medições, 0 problema**.
  - `teclado-paisagem.{log,json}`: celular deitado e alturas de fronteira (568×320, 667×375, 844×390, 896×414, 1024×520, 844×519/520/521,
    1023×519/521/600), 3 estados × 4 letras × 2 modos = **24 combinações, 312 medições, 0 problema**.
  - `webkit-teclado.{log,json}`: WebKitGTK (MiniBrowser 2.52.6, largura mínima 447 px; **sem** `reading-flow`, então exercita o JS): 2 estados × 9 tamanhos, 28 paradas em
    todos, 0 problema.
- **Testes** (`homeFocusOrder.test.ts`, 21): a ordem esperada é amarrada às áreas do CSS (celular, celular estreito, computador, tela
  larga); a ligação em `GameApp.tsx` (instala depois de montar, desliga antes de apagar); foco devolvido ao nó movido; cruzar 1024 px
  com foco; desmontar devolve a ordem de origem e remove o ouvinte do `matchMedia`.

## 3. Estabilidade do `scripts/e2e-acesso-1v1.py`

Pedido: 10 execuções completas de cada lado, alternadas, banco novo a cada uma, sem aumentar tempo limite nem enfraquecer conferência, com passou/falhou, passo que falhou e duração.
Feito com o **mesmo script nos dois lados** (idêntico ao da base; não foi editado), banco novo só com o esquema, servidor de produção novo e Chromium novo em cada execução.
Fiz **30 por lado** (3 lotes de 10 pares: `main` na frente, ramo na frente, alternado), porque o primeiro lote deu mais falhas no ramo e eu quis separar ordem de efeito do ramo.
Tudo, com as tabelas par a par, está em `estabilidade/README.md`; os logs completos de cada execução estão nas pastas `estabilidade/lote*/`.

| lado | execuções | passaram | "carta sem imagem" falhou | "online 1×1" falhou | "acesso e Gauchão" falhou | duração mín / mediana / máx (s) |
|---|---|---|---|---|---|---|
| `main` (48706f1) | 30 | 16 | 13 | 1 | 0 | 49 / 66 / 85 |
| ramo (d6f409a) | 30 | 18 | 9 | 4 | 0 | 54 / 63 / 80 |

- **O script é instável nos dois lados**; nenhum passo falha só no ramo.
- **"carta sem imagem"** (22 dos 27 passos que falharam): causa achada, é corrida do teste com o primeiro `deal()` da partida, adiado pelo `dealWrapper` de `sponsorSlots.ts` (código da `main`, não tocado): o `deal()` sobrescreve a mão que o teste injeta
  de 24 a 35 ms depois. Mesma taxa nos dois lados (passo sozinho, 30 pares: 9 contra 10).
- **"online 1×1"**: aparece na `main` também (3 de 75) e no ramo (11 de 75, em duas janelas: lote 1 e a 1ª série do passo sozinho; nas séries seguintes, 50 execuções por lado, `main` 2 e ramo 1). **Não achei a causa linha a linha** e não consigo provar que o efeito do ramo é zero:
  medi o custo do ramo (recarga até o jogo responder 432 → 454 ms; Home `display:none` durante a partida; parado ~+9% de tarefa, dentro do ruído). Detalhes e a ressalva sobre o p-valor (amostragem continuada) em `estabilidade/README.md`.
- **Proposta de PR separado** (não feito: mexe no script, fora das restrições): esperar o primeiro `deal()` antes de injetar a mão e conferir as etiquetas do histórico com espera até o DOM e o estado concordarem; depois repetir esta comparação. O script da `main` atual já mudou (PIN removido no PR #17).

## 4. Revalidação visual (`visual/`)

`ferramentas/varredura2.js` mede, no Chromium, com **texto grande de verdade** (`Page.setFontSizes`, que mexe no `rem` e nas media queries em `em`,
igual à preferência do navegador): palavra partida no meio, sobra lateral, texto fora da tela ou cortado, atalho cortado, barra de baixo
ocupando mais de 40% da tela ou cobrindo o fim, assento sobre texto, texto sobre texto (mais de ¼ da menor caixa), texto sob botão que não é
o dele, seta do perfil fora do botão / sobre o texto / sozinha embaixo, atalhos esticados, filtro cortado.

- `varredura2-final.{log,json}`: 6 estados (visitante sem e com histórico, jogador, jogador novo, administrador, **nome enorme**) × claro/escuro ×
  movimento normal/reduzido × letra 100/125/150/200% × 15 larguras (320, 360, 390, 412, 430, 768, 1024, 1200, 1366, **1480**, 1600, 1700,
  1800, 1920, 2560) = **96 combinações, 1440 medições, 0 problema**. `tempos-da-varredura-e-do-teclado.txt` tem os horários.
- `fotos-100/150/200/claro.log`: as mesmas medições nas combinações fotografadas (**91 fotos**, 8 larguras a 100%, 6 a 150%, 7 a 200%, claro em
  390 e 1366 px). Fotos em `/mnt/project-files/home-nova-2026-12-03/rodada-2-final/` (pesadas demais para o repositório).
- O detector foi **conferido contra o build anterior**: `achados-da-medicao/5-detector-no-build-ebd5f41-acha-os-problemas.log` (22 de 42 medições com
  problema no build de `ebd5f41`, que é onde os revisores os viram) contra 0 no build final. As medições do caminho (`achados-da-medicao/1` a `4`)
  mostram o que foi aparecendo e sendo corrigido.
- Achado desta rodada **pela própria varredura**: em 1480 px com letra 200% o título "vs Personagens" encostava no botão (as três mesas lado a lado
  em px). O corte passou para `92.5em` (1480 px com a letra padrão) e há teste que trava qualquer outro corte de largura mínima em px acima de
  1024 px (só sobra o de 1200 px, das colunas do corpo).

## 5. Gates no SHA final

`pnpm-check.log` (`tsc --noEmit`, exit 0), `pnpm-build.log` (exit 0), `pnpm-test.log` (`VAPID_PUBLIC_KEY` com 60 caracteres; **544 passam, 21
pulados**, 50 arquivos passam e 2 pulados; os pulados são os testes com MySQL real, que só rodam com `MYSQL_IT_DATABASE_URL`). A parte da Home
(`client/src/game`): 178 testes, dos quais `homeLive` 62, `homeFocusOrder` 21 e `homeMarkup` 39.

**Testes que sabem falhar** (mutação): `mutacoes/mutacoes.py` troca, um por vez, um trecho do código por uma versão errada (CSS, `homeLive.ts`, `homeFocusOrder.ts`, `GameApp.tsx`), roda a
suíte da Home e confere que algum teste falha: **49 alterações, 49 mortas, 0 sobreviveram** (a lista de 48 tinha 1 obsoleta, trocada por 2 escritas contra o CSS final; `git status` limpo no fim). Logs e explicação em `mutacoes/`.
Os que sobreviviam numa revisão anterior (nav sem `wrap`, ordem das áreas do celular, ler `activeElement` depois de mover, comentário no lugar de `stop`, `outline:0`, rearme fixo de 24 h) hoje são mortos.

## 6. Duas conferências independentes

Cada achado foi refeito por um cético com instrução de **refutar** (padrão "refutado se em dúvida"); só entram os que ele reproduziu.

**Antes desta rodada de código (25 candidatos):** 21 confirmados (vários rebaixados para nit) e 4 descartados (o selo de nível e as moedas
do motor; a frase "O Desafio do Pago Virtual" e o rótulo "Salão", que são decisões de produto da seção 9; e nomes de teste, que de todo jeito
troquei por nomes neutros). Corrigidos, **exceto** o que ficou documentado como limite conhecido: XP não cruzado, derrota que o jogo não consegue
gravar (cabeçalho do `homeLive.ts`) e a ordem de leitura da saudação em tela larga sem `reading-flow` (seção 7).

**Sobre o commit `073e5b3` (24 candidatos, 28 agentes: 4 lentes + 1 cético por achado):** 10 confirmados, 14 refutados.

| Achado confirmado | Gravidade (cético) | O que foi feito |
|---|---|---|
| CSS-01 o par `max-height:520px` / `min-height:520.01px` não é complementar (o `.01` se perde: em exatamente 520 px as duas regras valem) | P3 | corrigido: o espaço some **na mesma condição** em que a barra solta; teste prende as três regras e proíbe `min-height:520.xx` |
| CSS-02 sem `scroll-padding-top`: o anel de foco perde o lado de cima no Tab para trás | P3 | corrigido: `scroll-padding-top:8px`, com teste |
| HL-01 nenhum teste falhava se o temporizador rearmasse com 24 h fixas (errado em dias de 23/25 h) | P2 (teste) | corrigido: teste do rearme em `America/New_York` nos dois dias (mutante "24 h fixas" morre) |
| HL-02 o teste do piso de 1 s não o cobria | nit | o piso **não** é código morto (fuso que volta o relógio pode dar meia-noite que já passou): comentário no código e teste com `Date` falso |
| HL-05 o teste de DST depende de `process.env.TZ` (pool `forks`) | nit | sem mudança: o teste tem guarda que falha alto se o fuso não valer |
| T-02 foco visível só olhava uma regra | P3 | corrigido: nenhuma outra regra declara `outline`; cor opaca |
| T-03 a guarda do corte antigo em px passava vazia se o texto do `@media` mudasse | P3 | corrigido: espaço normalizado e varredura de qualquer corte em px perto de 359 px |
| T-05 o teste de ligação do `GameApp` aceitava comentário no lugar de instrução | P3 | corrigido: sem comentários, instrução inteira, dentro do mesmo `useEffect` |
| T-07 o leitor de CSS dos testes não conhece chave dentro de texto/`url()` | nit | corrigido: teste proíbe `{`/`}` dentro de texto ou `url()` |
| T-08 a árvore da Home era montada no corpo do `describe` | nit | corrigido: `beforeAll` |

Refutados (pré-existentes e não piorados pelo commit, limites conhecidos ou fora do escopo), por exemplo: corte das 3 mesas em px (que depois a minha
varredura de 15 larguras **achou sozinha** e corrigi, seção 4), `.hm-train-tx` com base 4rem, `winRate` arredondado, "dormir e acordar no dia seguinte",
perda de foco quando o motor refaz a lista de salas (motor, não editável), lacunas antigas de teste (`reading-flow` fora de contexto, `toContain` no CSS cru).

## 7. Limites e o que NÃO foi validado

- Firefox **não** foi validado (o proxy da nuvem recusa o download). O WebKit é WebKitGTK, não o Safari real.
- A Georgia do ambiente é a Liberation Serif (mais estreita); em aparelho de verdade os nomes longos tendem a ser um pouco mais largos.
- O `viewport` do `client/index.html` tem `maximum-scale=1,user-scalable=no` (já era assim na main); o teste de letra usa a preferência de tamanho do navegador, que ele não bloqueia.
- Com `reading-flow` ausente, em tela ≥ 100em (1600 px com a letra padrão) a **ordem de leitura** da saudação (texto sem foco) vem depois dos atalhos; o Tab não muda.
- Nome do jogador com limite de 2 linhas (corte com reticências) é decisão de desenho.
- A regra do histórico esconde entradas exóticas de propósito (número duvidoso é pior que número nenhum).

## 8. A `main` andou

A `main` está em `78f16dcb3952c277089c977082a300fed926b9df` (PRs #17 conta, #19 duplas e #18 assentos entraram depois da base). `git merge-tree` (simulação, nada foi mesclado) mostra conflito **só em `client/src/game/legacyMarkup.ts`**
(uma linha só, que lá mudou em outras telas: +2331 bytes fora da Home). **O trecho da Home na `main` é idêntico ao da base** (`main-andou.txt`, `ferramentas/confere-trecho-main-atual.mjs`).
Plano, **depois da auditoria e só com o OK do Will**: pegar a linha da `main`, refazer o trecho da Home com a ferramenta de costura (`/mnt/project-files/ferramentas/home-nova/splice-home.mjs`; o `home-novo.html` de lá agora é o da rodada 2 e reproduz byte a byte o `legacyMarkup.ts` do `d6f409a`),
conferir de novo "idêntico fora da Home" contra a `main` atual e pedir só uma confirmação curta ao GPT, porque o SHA aprovado muda com a junção. O `scripts/e2e-acesso-1v1.py` da `main` também mudou (PIN removido).

## 9. Decisões de produto que continuam com o Will (as recomendações do GPT não são aprovação dele)

1. Retrato do peão igual para todos.
2. "Conquistas" com aviso "em breve".
3. Linha de visitante "Neste aparelho…".
4. Tutorial só no cartão do Gauchão (saiu do rodapé).
5. Blocos sem dado real fora da Home.
6. Home sempre noturna, mesmo com o botão de tema.
7. (nova) A frase "O Desafio do Pago Virtual" saiu da Home.
8. (nova) O atalho "Salão" abre o hub "Torneio dos Piquetes".

## 10. Mapa da pasta

- `README.md` (este), `confere-trecho.json`, `home-rodada1.html`, `home-rodada2.html` (a **atual**; a `rodada-1/home-depois.html` é histórica, do `0359831`).
- `diffs/`: `incremental-0359831-d6f409a.patch`, `completo-48706f1-d6f409a.patch` (sem `legacyMarkup.ts`, que é uma linha só), `home-trecho-48706f1-vs-rodada2.diff`
  (o trecho da Home, legível), `../home-diff-rodada1-rodada2.txt`, `arquivos-alterados.txt`, `commits.txt`.
- `pnpm-check.log`, `pnpm-build.log`, `pnpm-test.log`.
- `estabilidade/`: `README.md` (tabelas, causas, proposta), `lote1-main-primeiro/`, `lote2-ramo-primeiro/`, `lote3-alternado/` (60 execuções completas, logs inteiros) e `diagnostico-por-passo/`.
- `visual/`, `teclado/`, `comportamento-no-navegador/`, `achados-da-medicao/`, `mutacoes/`, `main-andou.txt`.
- `ferramentas/`: os scripts que geraram tudo (`varredura2.js`, `teclado.js`, `webkit-teclado.py`, `estados.js`, `estab.py`, `armazenamento-real.js`,
  `virada-do-dia.js`, `erro-getter.js`, `sp-check.js`, `confere-trecho-48706f1.mjs`, `confere-trecho-main-atual.mjs`, `estab_ordem.py`, `estab_passo.py`, `gerar-resumo.py`, `resumo.py`, `final.sh`). Servidor de cada lado:
  `PORT=… NODE_ENV=production JWT_SECRET=x VAPID_PUBLIC_KEY=<60 caracteres> node dist/index.js` (a Home não precisa de banco; o e2e usa banco descartável).
