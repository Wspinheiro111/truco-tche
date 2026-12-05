# PR #20 — rodada 6: encerramento técnico

Responde à "Reauditoria independente — Rodada 5" (9,8/10, aprovação técnica condicional; 0 P1, 1 P2, 2 P3). **Não é nota de
aprovação.** PRs #20 e #22 em rascunho; nada mesclado, publicado, migrado nem implantado; o PR #23 (outra thread) não foi
alterado; nenhum teste removido, nenhuma asserção afrouxada; nenhuma regra, pontuação, carta, Pilas, premiação ou rótulo
aprovado mudou; nenhuma bateria nova de partidas. **Nenhum código de aplicação mudou nesta rodada** (nem no #20 nem no #22).

## 1. Versões

| O quê | SHA |
|---|---|
| `main` | `78f16dcb3952c277089c977082a300fed926b9df` (não andou) |
| PR #23 (não alterado) | `24ead0433c49bc1cf19d98c05cd4c532db81613e` |
| PR #22 | `b801ade130a9d4898fc9fa8f4c32f5e9edd7eb07` (rodada começou em `5d50433`; monitor corrigido em `d8c7b6f`) |
| PR #20 | rodada começou em `a0cd83f`; ferramentas em `7316c82`; correção dos portões em `9ae9776`; depois só logs e documentos desta pasta |
| main simulada do ensaio (local, não publicada) | `56cc63794498f3fa4c7ca203bff5473326ef2785` = `78f16dc` + merge do #23 `24ead04` (`7a0494a`) + merge do #22 `b801ade` |
| head do PR #20 no ensaio (local, não publicado) | `296210380ca708955b2b9fb2fcbd7d462bc79adb` = `7316c82` + merge da main simulada (`601ea0f`) + cherry-pick `-x` do ajuste `91e990a` |

## 2. Matriz

| Achado | Estado | Onde | O que foi feito | Evidência | Limite |
|---|---|---|---|---|---|
| P2-20-10 | **pronto e ensaiado; executa-se depois dos merges do #23 e do #22** | `ferramentas/atualizar-pr20.sh`, `ferramentas/portoes-pr20.sh` | o roteiro faz os passos 3 e 4 da ordem pedida no ramo do PR #20 (não numa branch externa) e confere a estrutura; os portões validam o head novo antes do merge | ensaio na main simulada: merge e cherry-pick **sem conflito**; o ajuste toca só o censo do motor e fica byte a byte igual ao da árvore integrada; motor, servidor, shared, drizzle e dependências **iguais aos da main**; os 522 arquivos que diferem da main vêm do #20 ou do ajuste; contra a árvore integrada da rodada 5 só diferem `auditorias/` e o script do #22 (`logs/ensaio-1-atualizar-pr20.log`). Portões todos passaram (seção 4) | o ajuste **ainda não está** no ramo real do PR #20, e não pode estar antes do #23 na `main`: aplicado ao #20 sobre a `main` de hoje, o censo do motor dá **5 falhas** (`logs/ajuste-sem-o-23.log`, falha de propósito, espelho do C13) |
| P3-22-13 | fechado tecnicamente (PR #22) | `scripts/e2e-acesso-1v1.py` em `d8c7b6f` | as cinco lacunas, cada uma com caso sintético; dependência comum entre gravador e monitor declarada | autoteste 17/17, conferência 12 defeitos + 5 casos de controle; **sabotagem 9/9 pegas**; 1 par sem falso alarme e 1 par de controle (T1 em cada jogador), não bateria | README do #22, seção 12 |
| P3-20-08 | parcial, declarado | `HOMOLOGACAO-MANUAL.md` | checklist de 13 itens para aparelho de verdade; nenhuma tentativa nova de instalação | n/a | não validados aqui: Safari, iPhone, Firefox estável, online 1×1 fora do Chromium |
| Recomendação: hashes falham sem arquivo | feito | `ferramentas/hashes-dist.sh`, `ferramentas/registrar.sh` (mesma cópia no #22) | código 2 quando falta pasta, repositório, `dist/index.js`, `dist/public` ou ela está vazia; compara com o esperado (código 1); o registrador põe ERRO e código 3 quando falta um arquivo pedido em `HASHES` | `logs/controle-hashes-e-registrar.2.log`: 16 casos certos; mostra a cópia da rodada 5 saindo com código 0 e hash em branco | as cópias antigas ficam nas pastas das rodadas antigas, porque os logs delas foram feitos com elas |

Fechados na rodada 5 e não reabertos: P2-20-04, P3-20-07, P3-20-09, P3-20-11, P3-20-12.

## 3. Ensaio do P2-20-10

A `main` simulada foi montada localmente com dois merges `--no-ff` (como o "Create a merge commit" do GitHub, usado nos #17,
#18 e #19). Sobre ela, `atualizar-pr20.sh` criou uma pasta nova a partir do PR #20 (`7316c82`), fez o merge da `main`
simulada e o cherry-pick `-x` de `91e990a`. Nada disso foi empurrado: a `main` real e o ramo do PR #20 não mudaram por causa
do ensaio.

Também foi compilada a `main` simulada sozinha (o estado entre o merge do #22 e o do #20): `dist/index.js` `8294230a…` e
`dist/public` `c3c0bc03…`, **os mesmos do `main23` do G3** (`logs/ensaio-4-main-simulada-*.log`).

## 4. Portões no head do ensaio (`2962103`, árvore limpa; `logs/ensaio-3-portoes/`)

| Portão | Resultado |
|---|---|
| `pnpm check` | 0 erros |
| `pnpm build` | ok |
| testes da Home (4 arquivos) | **170 de 170** |
| suíte inteira com MySQL descartável, sequencial (`--no-file-parallelism`) | **854 passaram, 1 pulado** (token do Mercado Pago), 0 falhas, 76 arquivos |
| autoteste do monitor (`scripts/e2e-acesso-1v1.py` do #22) | passou (17 casos do detector, 12 defeitos de instrumento, 5 casos do controle positivo) |
| hashes do `dist/` contra o G3 | `dist/index.js` `8294230aeb5b…` e `dist/public` `a7518d6ddcd7…`: **iguais ao `int23` do G3** |

Como os artefatos compilados são idênticos aos medidos no G3, a bateria do G3 **não** foi repetida.

## 5. Diff incremental da rodada

- PR #22, `5d50433..b801ade`: `scripts/e2e-acesso-1v1.py` (+131 −42), `ferramentas/sabotagem-monitor.py` (novo, 50),
  `ferramentas/registrar.sh` (+11 −6), README (seção 12) e 4 logs. Nenhum outro arquivo.
- PR #20, desde `a0cd83f`: só `auditorias/pr-20/rodada-6/`.
- Head do ensaio contra a árvore integrada da rodada 5 (`91e990a`): fora de `auditorias/`, só `scripts/e2e-acesso-1v1.py`
  (a versão do #22 passou de `8e1f3cf` para `b801ade`). Nenhuma mudança extra de produção.

## 6. Logs que pedem explicação

- `logs/ensaio-2-portoes/`: o 1º ensaio dos portões **parou no autoteste do monitor**: o Playwright do Python desta máquina
  não acha o navegador sem `CHROMIUM_PATH` (falha de ambiente). Os portões 1 a 4 tinham passado (Home 170/170, suíte 854 + 1
  pulado). `portoes-pr20.sh` passou a dar o caminho (`9ae9776`) e o ensaio inteiro se repetiu no mesmo head:
  `logs/ensaio-3-portoes/`.
- `logs/controle-hashes-e-registrar.log`: rodou antes do commit das ferramentas (a árvore rastreada estava limpa, mas elas
  ainda não eram rastreadas); registra os sha256 das duas ferramentas, iguais aos do commit `7316c82`. Repetido depois do
  commit: `.2.log`, mesmo resultado.
- `logs/ajuste-sem-o-23.log`: **FALHOU de propósito** (5 falhas no censo do motor): é a prova de que o ajuste não pode
  entrar no #20 antes do #23.

## 7. O que fica

- P3-20-08: Safari, iPhone, Firefox estável e o online 1×1 fora do Chromium continuam não validados aqui; homologação manual
  em `HOMOLOGACAO-MANUAL.md`.
- P2-20-10: o ensaio não é a execução. Os passos 3 a 5 rodam de novo, para valer, depois dos merges do #23 e do #22, e só
  então o #20 pode ser mesclado. Se a `main` ou o #23 andarem, o roteiro mostra a diferença e para.
- O #23 depende da auditoria da thread dele.
- Monitor: não vê o encolhimento desfeito na mesma tarefa síncrona; gravador e monitor não são independentes; só Chromium.

Merge e rollback: `MERGE-E-ROLLBACK.md`. Não se afirma "estável", "sem regressão" nem ausência de falha rara.

## 8. Depois da reauditoria da rodada 6 (9,9/10): segurança operacional do banco

A reauditoria pediu que os portões não pudessem tocar banco que não seja descartável. `ferramentas/banco-portoes.sh`
(novo) cria o banco só no contêiner local de testes, com nome `portoes_<minúsculas, dígitos e _>`, **recusa banco que já
existe** (não há mais `DROP` antes de criar), para se a criação ou a cópia do esquema falhar e apaga só o banco que ele
mesmo criou. `portoes-pr20.sh` não recebe mais o nome do banco: gera `portoes_<data>_<pid>`, descarta `DATABASE_URL` e
`MYSQL_IT_DATABASE_URL` de fora, para antes do portão 4 se o banco não ficar pronto e apaga o banco na saída, passe ou
falhe. Os hashes esperados podem ser trocados por `ESPERADO_INDEX`/`ESPERADO_PUBLIC` (padrão: int23 do G3). Controle
sintético: `ferramentas/controle-banco.sh`, log em `logs/controle-banco.log`. O ensaio da seção 4 rodou com a versão
anterior, num banco descartável (`r6_ensaio3`), como a reauditoria registrou.

