# Rodada 6: sequência de merge e de rollback (#23 → #22 → #20)

Nada aqui foi executado na `main`. Cada merge e cada publicação dependem de **autorização expressa do Will**, dada depois da
reauditoria da rodada 6. O ensaio desta sequência rodou numa `main` simulada, só local (ver `README.md`, seção 3).

## Pré-requisitos

- Reauditoria da rodada 6 concluída e o Will autorizando cada merge.
- O PR #23 (outra thread) com a auditoria dele concluída. O head conferido aqui é `24ead0433c49bc1cf19d98c05cd4c532db81613e`.
  Se o #23 andar, o ajuste do censo do motor (`91e990a`) pode precisar ser refeito, e o ensaio vale de novo do passo 1.
- Os três merges com **"Create a merge commit"** (como os #17, #18 e #19). Com squash ou rebase o head do PR não fica na
  `main`: o `atualizar-pr20.sh` para no passo 1 de propósito, e o rollback por `git revert -m 1` deixa de valer.
- Nenhum dos três PRs tem migração de banco, variável nova ou pacote novo.

## Merge

Antes de cada merge e de cada push: `git fetch` e conferir que os heads remotos são os auditados (#23 `24ead04`, #22
`b801ade`, `main` sem commit novo fora da sequência). Antes do 1º merge: confirmar com o Will que a Manus não publica sozinha
quando a `main` muda (no repositório não há GitHub Actions; webhooks e apps não são visíveis daqui).

| Passo | Quem | O quê | Conferência |
|---|---|---|---|
| 1 | Will | PR #23: sair do rascunho e mesclar (merge commit) | a `main` nova contém `24ead04` |
| 2 | Will | PR #22: sair do rascunho e mesclar (merge commit) | a `main` nova contém o head do #22 |
| 3 e 4 | Claude | `atualizar-pr20.sh <pasta nova> origin/main 24ead04 <head do #22>`: merge da `main` no PR #20 e cherry-pick `-x` de `91e990a` | todas as linhas OK; nada difere da árvore integrada da rodada 5 fora de `auditorias/` e do script do #22 |
| 5 | Claude | `portoes-pr20.sh <pasta> <logs>`: check, build, Home, suíte com MySQL descartável (nome `portoes_*` gerado, só no contêiner local, recusa banco existente, apagado na saída), autoteste do monitor, hashes contra o G3 | os seis passam; se os hashes do `dist/` forem os do G3 (`8294230a…`, `a7518d6d…`), a bateria do G3 **não** se repete; se um mudar, explicar a diferença antes de decidir testes novos |
| 6 | Claude | push do head novo no ramo do PR #20 | o head no GitHub é o que passou nos portões |
| 7 | Will | PR #20: sair do rascunho e mesclar (merge commit) | a `main` final tem a mesma árvore do head do passo 6 |
| 8 | Will | publicação (Manus), separada, só com a autorização dele | homologação manual (`HOMOLOGACAO-MANUAL.md`) |

Se a `main` andar por outro motivo entre os passos, o `atualizar-pr20.sh` mostra cada arquivo a mais e falha; aí se explica
a diferença antes de seguir.

## Rollback

Cada merge é um merge commit, então o rollback é `git revert -m 1 <merge>` num PR de reversão, sem reescrever histórico,
**na ordem inversa**:

1. **Só a Home (#20):** reverter o merge do #20. O #23 e o #22 ficam. É o rollback mais provável e o mais simples: o #20 só
   mexe na tela de início e nos testes dela.
2. **O teste e2e (#22):** reverter o merge do #22. Não muda nada no jogo (só `scripts/` e `auditorias/`).
3. **As correções do jogo (#23):** reverter o merge do #23 **só depois** de reverter o #20, ou junto com o commit do ajuste do
   censo do motor. O ajuste espera o motor do #23; com o #23 revertido e o #20 dentro, o `homeEngineCensus.test.ts` falha.

Banco: nada a desfazer (nenhuma migração). Produção: se já publicada, republicar a versão anterior pela Manus. Nenhum
rollback apaga dado de jogador.
