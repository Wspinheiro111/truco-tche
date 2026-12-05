# PR #20 — rodada 5 — protocolo de encerramento (gravado antes de rodar)

Responde à reauditoria da rodada 4 (nota provisória 9,5/10, reprovado para merge, 0 P1, 2 P2, 5 P3). Pedido do Will
para esta rodada: correção detalhista, **testes rápidos**, sem bateria nova de partidas.

## O que já se sabia antes de gravar este arquivo (não é resultado de portão)

- SHAs conferidos no GitHub em 2026-12-05 às 16:00Z: `main` `78f16dcb3952c277089c977082a300fed926b9df`; PR #20
  `6fe93a9c521544b02b049f3c5582cd2b0cd9ea7a`; PR #22 `8e1f3cff74a559d8edbae6cc9b54d279ff969d8a`; PR #23
  `24ead0433c49bc1cf19d98c05cd4c532db81613e` (no G3 era `aa494d6e12c162e48c1be7b2ac81c8e5e43ffc45`).
- `git diff --stat aa494d6 24ead04`: só `server/socketSerializacaoSala.mysql.test.ts`, 26 linhas a mais, 0 a menos
  (confirma o que o GPT viu).
- O `pnpm build` do `24ead04` já rodou (16:02:43Z, `/tmp/arena/r5/build-main23b.log`) **antes** deste arquivo; os
  hashes dele só serão calculados e lidos depois do commit deste protocolo.

## Regras desta rodada

- Todo log novo passa por `ferramentas/registrar.sh` (P3-20-11): SHA completo da árvore, data e hora UTC, comando, versões,
  código de saída, resultado e os hashes pedidos. O log nunca é sobrescrito (repetição vira `.2.log`).
- Primeira execução, falhas e descartes ficam, com o motivo. Causa de falha é marcada como **lida**, **inferida** ou
  **não determinada**.
- Nada de merge, deploy, publicação, migração; o PR #23 não é alterado; nenhum teste é removido nem afrouxado.
- Critério mudado depois de ver resultado vai num adendo datado, nunca reescrevendo o texto abaixo.

## Critérios, por achado

**P2-20-04 — validação integrada com o head atual do PR #23**
- C1. Delta `aa494d6..24ead04` sem código de aplicação (só teste). *Já visto acima.*
- C2. `24ead04` compilado: `dist/index.js` e a árvore `dist/public` com o **mesmo sha256** do `main23` do G3
  (`8294230a…` e `c3c0bc03…`, método do `LOTE-INICIO.txt`).
- C3. Árvore integrada (C6) compilada: `dist/index.js` e `dist/public` com o mesmo sha256 do `int23` do G3 (`8294230a…` e
  `a7518d6d…`).
- C4. Se C2 e C3 valem: a evidência de navegador do G3 é **transferida** para a combinação atual, dizendo que foi medida
  com o instrumento da rodada 4 (monitor v1). Se algum hash difere: a diferença é descrita arquivo a arquivo e **não** se
  transfere; uma nova medição só entra com protocolo próprio (adendo), não nesta rodada.
- C5. No `24ead04` puro e na árvore integrada: o teste novo (`socketSerializacaoSala.mysql.test.ts`) e os testes
  determinísticos de concorrência do PR #23 (`roomLock.test.ts`, `socketSerializacaoSala.mysql.test.ts`,
  `multiplayerRecovery.test.ts`, `estadoOnlineAntigo.test.ts`, `motorDefeitos.test.ts`) passam com MySQL real descartável.
- C6'. Árvore integrada: `pnpm check` e `pnpm build` com código 0; suíte inteira com MySQL real descartável,
  `--no-file-parallelism`, **0 falhas** (pulado aceito: só o teste do token do Mercado Pago).

**P2-20-10 — integração sem patch externo**
- C6. Branch própria `claude/integracao-pr20-pr23-376uaj`, montada a partir da `main` `78f16dc` na ordem de merge
  sugerida: PR #23 (`24ead04`), depois PR #22, depois PR #20, mais **um commit** de ajuste. `git log` mostra os pais de
  cada merge com os SHAs acima.
- C7. O commit de ajuste toca **só** o arquivo de testes do motor (o que lê `game-runtime.js`, depois de P3-20-07). O
  diff de `game-runtime.js`, `server/`, `shared/`, `drizzle/` e dependências entre a `main` e a árvore integrada é
  **igual byte a byte** ao diff do PR #23 sozinho.
- C8. Testes da Home (todos os arquivos `home*.test.ts`) 100% verdes na árvore integrada; mais C6'.

**P3-20-07 — separar o censo do motor do comportamento da Home**
- C9. Depois da separação, o arquivo de comportamento da Home **não lê** `client/public/game-runtime.js` nem outro
  arquivo do motor (conferido por busca no texto do arquivo) e passa sozinho.
- C10. Nenhuma garantia perdida: todo `it(...)` do `homeLive.test.ts` de `6fe93a9` existe depois com **o mesmo título e o
  mesmo corpo** (comparação automática), exceto os que esta rodada muda de propósito, listados um a um com o motivo.
  Total de testes ≥ 109 nos arquivos que resultarem.
- C11. Análise por escopo: um controle sintético (`function a(){const G=1;return G} function b(){return G.x}`) tem de
  listar `G` como nome livre; o mesmo controle rodado com a análise antiga (achatada) **não** lista — mostrando que o
  defeito existia. No motor do PR #23 (que declara um `G` local em `guardedTimeout`), o `G` livre de `saveGameState`
  continua listado.
- C12. Mutação: as 230 alterações e os 53 desvios da rodada 4, rodados de novo sobre os arquivos separados, dão o mesmo
  resultado (221 mortas, 9 equivalentes, 0 sobreviventes não equivalentes; 53 de 53). A ferramenta só muda na lista de
  arquivos de teste que ela roda (diff da ferramenta fica arquivado).
- C13. No merge com o PR #23 **sem** ajuste, as falhas ficam **só** no arquivo do motor; o de comportamento passa.

**P3-20-09 — monitor (PR #22)**
- C14. A janela do `setInterval` de 200 ms some: o observador passa a ser instalado no documento antes de qualquer script
  da página e enxerga o histórico mesmo quando `#og-won` nasce depois ou é trocado.
- C15. Regras novas de conteúdo, na mesma mão: **T3** um `game_state` cujas vazas não continuam as que a página já viu
  (mesma quantidade ou mais, conteúdo diferente); **T4** o histórico desenhado troca o texto de uma etiqueta que já estava
  na tela.
- C16. Controles positivos determinísticos (sem servidor, sem mudar código do jogo), em página em branco: cada regra
  (T1, T2, T3, T4) dispara no caso que a provoca e não dispara no avanço normal nem na mão nova; o observador pega um
  `#og-won` criado depois e um trocado; o caso de agrupamento (encolher e voltar na mesma tarefa síncrona) é **mostrado e
  declarado como limite** (não é visto; também não é pintado na tela).
- C17. Instrumento presente desde o início: em cada página, o monitor ligou o socket antes do primeiro `game_state` e viu
  a mesma quantidade de `game_state` e `round_result` que o gravador; se não, `[instrumento]`.
- C18. Checagem curta, não medição: 1 par `main` × integrado com o monitor novo → 0 falhas de qualquer tipo (sem falso
  alarme); 1 par com `E2E_CONTROLE_POSITIVO=1` → o monitor vê o estado antigo injetado. **Nada disto é comparável com
  G2/G3** (o instrumento mudou).

**P3-20-08 — compatibilidade**: o que o ambiente der, sem simular Safari com WebKit. Safari real e iPhone: não existem
aqui, declarados. Firefox estável: tentativa curta registrada. Online 1×1 em Firefox e WebKit: só se couber nesta rodada;
se não, declarado. Larguras de 320 e 390: o que já foi medido e onde, e o que não foi.

**P3-20-11 — evidências**: C19. Todos os logs novos com o cabeçalho e o rodapé do `registrar.sh`.

**P3-20-12 — rótulos e atalhos**: C20. Matriz com rótulo anterior e novo, destino anterior e novo, justificativa e estados
em que o atalho aparece; o que depende de aprovação vai ao Will. Eu não decido.

## Entrega

Matriz de encerramento dos sete achados (estado, arquivo e linha, correção, testes, evidência, limites), SHAs, links de
commits e diffs, árvore integrada e resultado da suíte. PRs continuam em rascunho.
