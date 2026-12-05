# PR #20 — rodada 5 — encerramento (resposta à reauditoria da rodada 4)

**Nada aqui é nota de aprovação.** Os PRs #20 e #22 continuam em rascunho. Nada foi mesclado, publicado ou migrado; o PR #23
(outra thread) não foi alterado. Nenhum teste saiu e nenhuma asserção foi afrouxada. O protocolo desta rodada
(`PROTOCOLO-RODADA-5.md`, commit `c8b7d53`) foi gravado **antes** de qualquer resultado; nenhum critério mudou depois. Houve
um adendo (C17, no PR #22), declarado como adendo na seção 3.

Pedido do Will para a rodada: correção detalhista, testes rápidos, sem bateria nova de partidas. Por isso houve **2 pares**
de partidas online no total (mais 1 par de adendo), todos de checagem e nenhum de medição.

## 1. Versões

| O quê | SHA |
|---|---|
| `main` | `78f16dcb3952c277089c977082a300fed926b9df` |
| PR #23 (outra thread, não alterado) | `24ead0433c49bc1cf19d98c05cd4c532db81613e` (no G3 era `aa494d6e12c162e48c1be7b2ac81c8e5e43ffc45`) |
| PR #20, início da rodada | `6fe93a9c521544b02b049f3c5582cd2b0cd9ea7a` |
| PR #20, protocolo | `c8b7d538d57359af0fbfbec30f03e8e5e5849cdd` |
| PR #20, correção (P3-20-07) e ferramentas | `517e1f228820a1df98825a9ebdc528974f7a4263` |
| PR #20, matriz de rótulos, logs e este README | o commit que traz este arquivo (SHA na descrição do PR) |
| PR #22, início da rodada | `8e1f3cff74a559d8edbae6cc9b54d279ff969d8a` |
| PR #22, monitor v2 (P3-20-09) | `177480bf38018c3cf4ea43c717ed1198e845a288` |
| PR #22, adendo C17 | `53ac05452ff5988dd36dfaa35f09e413555f8ec9` |
| PR #22, logs e README (seção 11) | `4b6abfc` e `5d50433482361da9aa9019c0f7b8f7cbcf9e2c2c` (head) |
| Árvore integrada `claude/integracao-pr20-pr23-376uaj` | `91e990a3d79fc0e8520b5dcda4f5ce0480691090` |

A árvore integrada foi montada com o PR #20 em `517e1f2` e o PR #22 em `8e1f3cf`. Os commits que vieram depois nos dois PRs só
mexem em `auditorias/` e em `scripts/e2e-acesso-1v1.py` (o teste de navegador, que não entra no `dist/` nem na suíte do vitest).

## 2. Matriz de encerramento dos sete achados

Estado: **fechado tecnicamente** quer dizer que o critério gravado no protocolo foi cumprido e há log; não quer dizer que o
auditor concorda. **Depende do Will** quer dizer que eu não posso fechar sozinho.

| Achado | Estado | Arquivo e linha | Correção | Testes | Evidência | Limites |
|---|---|---|---|---|---|---|
| **P2-20-04** validação com o head atual do #23 | fechado tecnicamente (evidência do G3 **transferida** por identidade de artefato, não medida de novo) | `server/socketSerializacaoSala.mysql.test.ts` (o único arquivo do delta `aa494d6..24ead04`, +26 linhas, só teste) | nenhuma no código: conferência de que o artefato não mudou | C5: os 5 arquivos de concorrência do #23 (inclui o teste novo P2-23-03), MySQL descartável, `--no-file-parallelism`: **44/44** no `24ead04`; na árvore integrada os mesmos 5 arquivos estão dentro da suíte inteira (854 passaram, o P2-23-03 com ✓) | `logs/c2-hashes-24ead04.log`: `dist/index.js` `8294230a…` e `dist/public` `c3c0bc03…` no `24ead04`, **iguais** aos do `main23` do G3; `logs/p2-20-10-build-integrado.log`: `8294230a…` e `a7518d6d…`, **iguais** aos do `int23` do G3; `logs/c5-concorrencia-24ead04.2.log` | o G3 foi medido com o monitor v1 (rodada 4); 30 de 30 por lado dá IC95% de Wilson de 89 a 100%, não "ausência de falha"; a transferência vale para estes hashes e acaba se o #23 andar de novo |
| **P2-20-10** árvore integrada sem patch externo | fechado tecnicamente | branch `claude/integracao-pr20-pr23-376uaj`; commit de ajuste `91e990a` só em `client/src/game/homeEngineCensus.test.ts` (+27 −7) | merges na ordem #23 → #22 → #20 sobre a `main` (`e429da3`, `cea48ee`, `a1e3079`) e **um** commit de ajuste, só no arquivo do censo do motor; o PR #20 isolado não tem nada que dependa do motor do #23 | C13: sem o ajuste, **5 falhas, todas no arquivo do motor**, o de comportamento passa; com o ajuste: Home 170/170, `pnpm check` 0, `pnpm build` 0, suíte inteira com MySQL descartável **854 passaram, 1 pulado** (o do token do Mercado Pago), 0 falhas | `logs/p2-20-10-c13-home-sem-ajuste.log`, `p2-20-10-c7-integracao.log` (só 1 arquivo no ajuste; diff de motor, servidor, compartilhado, migrações e dependências contra a `main` com o mesmo sha256 que o do #23 sozinho, `a4338b23…`; nenhum arquivo tocado por mais de um PR), `p2-20-10-check-integrado.log`, `p2-20-10-build-integrado.log`, `p2-20-10-suite-mysql-integrado.log` | é um merge local; o GitHub vai mesclar cada PR na sua vez, e se o #23 mudar o ajuste tem de ser refeito. O ajuste muda expectativas do censo (agulhas novas do #23, chaves `_envResolving`, `_florResolving`, `_gen`, o `guardedTimeout`); cada uma está no diff do `91e990a` |
| **P3-20-07** censo do motor misturado com a Home; escopo achatado | fechado tecnicamente | `client/src/game/homeLive.test.ts` (78 testes, só comportamento, não lê o motor); `client/src/game/homeEngineCensus.test.ts` (32): `freeNames` :458, `checkedScript` :419, `declarationsOf` :431, `functionReassignments` :473, asserção do `G` livre :1374, controle sintético :1377, reatribuição :1304 | separação em dois arquivos; nomes livres resolvidos pelo verificador do TypeScript (escopo de verdade), com a conta achatada da rodada 4 mantida só como controle; sem refatorar o motor | C9 busca: o arquivo da Home não cita o motor; C10 inventário: **107 testes iguais** (caminho, título e corpo), 2 mudados de propósito (os dois que passaram a usar a análise por escopo), 3 novos ou mudados; total 110 ≥ 109; C11: 11 casos sintéticos, 7 com um `G` livre que a conta achatada não vê; no motor do #23 o `G` livre de `saveGameState` continua listado; C12: mutação **221 mortas, 9 equivalentes, 0 sobreviventes**; desvios candidatos **53 de 53** | `logs/p3-20-07-*.log`; `p3-20-07/ferramentas/` (diff da ferramenta de mutação, só a lista de arquivos de teste); `p3-20-07/candidatos-resultado.json` | a análise nova achou **4 nomes livres que a antiga escondia** também na `main` (`alert`, `history`, `location`, `loadRulesTestReport`), agora listados com o lugar onde aparecem; acesso dinâmico (`window[x]`, texto executado) continua coberto por outro teste, não por esta análise; mutação é amostra, não prova de completude |
| **P3-20-08** compatibilidade | **parcial, declarado** | n/a | nada a corrigir no código | Firefox estável: tentativa registrada, **não obtido** (o `firefox` do Ubuntu 24.04 é só ponte para o snap, que não existe aqui; downloads da Mozilla recusados pelo proxy, 403) | `logs/p3-20-08-tentativa-firefox-estavel.log` (o "PASSOU" do rodapé quer dizer que a tentativa rodou até o fim, não que o Firefox foi obtido); larguras: `../rodada-4/navegadores/` | **não validados**: Safari de verdade, iPhone, Firefox estável, online 1×1 em Firefox e em WebKit. Larguras de 320 e 390: medidas na rodada 4 no Firefox 159 e no WebKit 27.2 do Playwright (9 larguras de 320 a 1920, 18 combinações cada, 0 problemas) no `c3e81ec`; de lá até `517e1f2` só mudaram os dois arquivos de teste (`git diff --stat c3e81ec 517e1f2 -- client/ server/ shared/`). WebKit não é Safari |
| **P3-20-09** monitor (PR #22) | fechado tecnicamente, com limite declarado | `scripts/e2e-acesso-1v1.py` no PR #22 (`177480b`, `53ac054`) | observador único no documento, instalado antes de qualquer script, sem a janela de 200 ms; regras novas T3 (vazas que não continuam as já vistas) e T4 (etiqueta já mostrada trocada); registro de cada carregamento comparado com o gravador (C17) | C16 autoteste em página em branco: 11 de 11; adendo C17: 7 defeitos de instrumento montados à mão acusados, carregamento sadio não; C18: 1 par sem falso alarme (0 falhas) e 1 par de controle positivo (o monitor viu T1 e T2 nos dois lados); 1 par de adendo com os números do instrumento | PR #22, `auditorias/e2e-acesso-1v1/resultados-resumo/rodada-5/` e README, seção 11 | **limite**: encolher e voltar na mesma tarefa síncrona não é visto (o autoteste mostra o caso); o instrumento mudou, então nada disto se compara com G2/G3; 2 a 3 pares são checagem, não medição |
| **P3-20-11** padrão de evidência | fechado tecnicamente | `ferramentas/registrar.sh` (e a cópia no PR #22) | todo log novo com SHA completo, se a árvore estava suja, hora UTC, comando, versões, carga, código de saída, resultado e hashes; log nunca sobrescrito (`.2.log`) | n/a | todos os logs de `logs/` e de `rodada-5/` do PR #22 | ver seção 4 (logs com árvore suja e o que foi feito para confirmar o conteúdo) |
| **P3-20-12** rótulos e atalhos | fechado: **aprovado pelo Will** (2026-12-05 17:06Z) | `p3-20-12/MATRIZ-ROTULOS-E-ATALHOS.md`, gerada por `p3-20-12/ferramentas/matriz.py` | nenhum rótulo mudado nesta rodada | 28 linhas, **nenhum destino mudou**, 15 rótulos mudaram; 2 já têm decisão do Will (Torneio → Salão, Tutorial → Treinar), as **outras 13 aprovadas pelo Will em 2026-12-05 às 17:06Z** ("Aprovo os 13 como estão") | `logs/p3-20-12-matriz.2.log` (o `.log` sem número é descarte, com a causa) | o conteúdo das telas de destino não é comparado; a visibilidade foi medida por função, não por elemento; o atalho de admin não foi clicado |

## 3. Adendo (declarado, não é critério novo)

C17 já era exigido no `177480b` (o par sem falso alarme passou com a conferência ligada), mas a conferência não imprimia os
números. O adendo `53ac054` só acrescenta: (a) o controle da própria conferência, com 7 defeitos montados à mão; (b) a
impressão, por página e por carregamento, do que foi comparado. Nada mudou no que é comparado nem no que reprova. Os dois
resultados (o par sem números e o par com números) ficam guardados.

## 4. Logs que pedem explicação

- `c5-concorrencia-24ead04.log` e `.2.log`: o mesmo comando, os dois passaram (44/44). O primeiro saiu com o relatório padrão
  do vitest, que não lista cada teste pelo nome (12 linhas com ✓); a ferramenta passou a usar `--reporter=verbose` e o comando
  rodou de novo, para mostrar o P2-23-03 pelo nome. Causa **lida** (na ferramenta e nos dois logs).
- `p3-20-07-c9-busca.log`, `-comportamento-sozinho.log`, `-home-separados.log`, `-inventario.log`, `-mutacoes.log`: o cabeçalho
  diz **árvore suja, 1 arquivo** e HEAD `c8b7d53`: rodaram antes do commit da separação (`517e1f2`, 16:16:09Z). A mutação
  começou às 16:15:56Z numa cópia da árvore; conferi depois que os três arquivos que ela testa (`homeLive.test.ts`,
  `homeEngineCensus.test.ts`, `homeLive.ts`) são **byte a byte** os do `517e1f2`, nas duas cópias (mutação e candidatos). Os
  candidatos (`p3-20-07-candidatos.log`) rodaram já com a árvore limpa no `517e1f2`.
- `p2-20-10-c13-home-sem-ajuste.log`: **FALHOU de propósito** (é o C13: mostra onde quebra sem o ajuste).
- `p3-20-12-matriz.log`: descarte (o primeiro leitor cortava cartões aninhados); a matriz que vale é a do `.2.log`.
- Causas de falha nesta rodada: só a do C13, **lida** (5 testes do censo do motor, nomes no log).

## 5. O que está fechado e o que depende do Will

Fechado tecnicamente (critério do protocolo cumprido, com log): P2-20-04, P2-20-10, P3-20-07, P3-20-09, P3-20-11. Fechado por aprovação do Will: P3-20-12 (2026-12-05 17:06Z).

Declarado como não validado (não depende de mim, depende de ambiente): P3-20-08, Safari, iPhone, Firefox estável e online 1×1
fora do Chromium.

Depende do Will:
1. ~~Os 13 rótulos da matriz P3-20-12~~: **aprovados pelo Will em 2026-12-05 às 17:06Z** (cartão de decisão, "Aprovo os 13 como estão"). Nenhum código mudou por isso.
2. Levar a rodada ao GPT para nova auditoria.
3. O merge, na ordem combinada (#23 → #22 → #20), só depois da auditoria e com a confirmação dele.

## 6. Como repetir

```
# P2-20-04
ferramentas/registrar.sh logs/c2.log <pasta> -- ferramentas/hashes-dist.sh <24ead04 compilado> <aa494d6 compilado>
ferramentas/registrar.sh logs/c5.log <pasta 24ead04> -- ferramentas/suite-mysql.sh <banco> server/roomLock.test.ts server/socketSerializacaoSala.mysql.test.ts server/multiplayerRecovery.test.ts client/src/game/estadoOnlineAntigo.test.ts client/src/game/motorDefeitos.test.ts
# P2-20-10 (na árvore integrada)
ferramentas/c7-confere-integracao.sh 78f16dc 24ead04 8e1f3cf 517e1f2
pnpm check && pnpm build && ferramentas/suite-mysql.sh <banco>
# P3-20-07
npx vitest run client/src/game/homeLive.test.ts client/src/game/homeEngineCensus.test.ts
python3 p3-20-07/ferramentas/mutacoes.py ; python3 p3-20-07/ferramentas/candidatos.py
# P3-20-12
python3 p3-20-12/ferramentas/matriz.py
```
O banco descartável sai de `ferramentas/banco-descartavel.sh` (MySQL em contêiner, esquema copiado de um modelo).
