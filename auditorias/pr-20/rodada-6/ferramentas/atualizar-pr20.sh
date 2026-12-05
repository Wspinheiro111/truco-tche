#!/bin/bash
# P2-20-10, rodada 6: põe o ajuste 91e990a no ramo real do PR #20, depois que o #23 e o #22 estiverem na main.
# Ordem pedida pela reauditoria: 1) #23 na main; 2) #22 na main; 3) o PR #20 recebe a main resultante (merge);
# 4) o ajuste 91e990a entra no ramo do PR #20 (cherry-pick -x); 5) o head novo passa pelos portões (portoes-pr20.sh)
# antes de qualquer merge do #20.
# Este script faz só os passos 3 e 4 numa pasta nova (git worktree) e as conferências de estrutura. Não empurra nada:
# no fim imprime o comando de push, que só se roda depois dos portões. No ensaio, <main> é uma main simulada local.
#
# Uso: atualizar-pr20.sh <pasta nova> <main> <head do #23> <head do #22>
#      (variáveis opcionais: PR20=<ref do PR #20>, AJUSTE=<commit do ajuste>, INTEG=<árvore integrada da rodada 5>)
# Códigos: 0 tudo certo; 1 alguma conferência falhou; 2 uso errado ou conflito (nada é resolvido à mão aqui).
# Os merges do #23 e do #22 têm de ser "Create a merge commit" (como os #17, #18 e #19): com squash ou rebase o head do PR
# não fica na main e o passo 1 para de propósito.
set -u
PASTA="$1"; MAIN="$2"; P23="$3"; P22="$4"
PR20="${PR20:-origin/claude/project-thread-376uaj}"
AJUSTE="${AJUSTE:-91e990a3d79fc0e8520b5dcda4f5ce0480691090}"
INTEG="${INTEG:-91e990a3d79fc0e8520b5dcda4f5ce0480691090}"
CENSO=client/src/game/homeEngineCensus.test.ts
PROD="client/public/game-runtime.js server shared drizzle package.json pnpm-lock.yaml"
erro() { echo "ERRO: $*"; exit 2; }
rc=0; ok() { echo "OK     $*"; }; falha() { echo "FALHOU $*"; rc=1; }
[ -e "$PASTA" ] && erro "a pasta $PASTA já existe (use uma nova)"
for r in "$MAIN" "$P23" "$P22" "$PR20" "$AJUSTE" "$INTEG"; do git rev-parse -q --verify "$r^{commit}" >/dev/null || erro "não achei o commit $r"; done
M=$(git rev-parse "$MAIN"); B=$(git rev-parse "$PR20")
echo "main:           $M"
echo "PR #20 (antes): $B"
echo "#23 esperado:   $(git rev-parse "$P23")"
echo "#22 esperado:   $(git rev-parse "$P22")"
echo "ajuste:         $(git rev-parse "$AJUSTE")"

echo; echo "== 1 e 2: a main já tem o #23 e o #22?"
git merge-base --is-ancestor "$P23" "$M" && ok "o head do #23 está na main" || falha "o head do #23 NÃO está na main: pare aqui"
git merge-base --is-ancestor "$P22" "$M" && ok "o head do #22 está na main" || falha "o head do #22 NÃO está na main: pare aqui"
[ $rc -eq 0 ] || exit 1

echo; echo "== 3: merge da main no PR #20 (pasta nova $PASTA)"
git worktree add -q --detach "$PASTA" "$B" || erro "git worktree add falhou"
ln -s "$(git rev-parse --show-toplevel)/node_modules" "$PASTA/node_modules"
cd "$PASTA" || erro "cd $PASTA"
git -c user.name="Claude" -c user.email="noreply@anthropic.com" merge --no-ff --no-edit -m "Atualiza o PR #20 com a main ($(git rev-parse --short "$M")), que já tem o #23 e o #22" "$M" \
  || { git merge --abort; erro "o merge da main no PR #20 deu conflito: nada foi resolvido à mão"; }
ok "merge da main sem conflito: $(git rev-parse HEAD)"

echo; echo "== 4: ajuste $(git rev-parse --short "$AJUSTE") no ramo do PR #20 (cherry-pick -x)"
git -c user.name="Claude" -c user.email="noreply@anthropic.com" cherry-pick -x "$AJUSTE" >/dev/null \
  || { git cherry-pick --abort; erro "o cherry-pick do ajuste deu conflito: nada foi resolvido à mão"; }
ok "cherry-pick sem conflito: $(git rev-parse HEAD)"
n=$(git show --name-only --format= HEAD | grep -c .)
[ "$n" = 1 ] && [ "$(git show --name-only --format= HEAD)" = "$CENSO" ] && ok "o commit do ajuste toca só $CENSO" || falha "o commit do ajuste toca $n arquivo(s): $(git show --name-only --format= HEAD | tr '\n' ' ')"
git diff --quiet "$AJUSTE" HEAD -- "$CENSO" && ok "$CENSO ficou byte a byte igual ao da árvore integrada" || falha "$CENSO ficou diferente do da árvore integrada"

echo; echo "== conferências: nenhuma mudança de produção a mais"
git diff --quiet "$M" HEAD -- $PROD && ok "motor, servidor, shared, drizzle e dependências: iguais aos da main (o #20 não mexe neles)" \
  || falha "o head novo muda [$PROD] em relação à main: $(git diff --name-only "$M" HEAD -- $PROD | tr '\n' ' ')"
base20=$(git merge-base "$M" "$B")
extra=$(git diff --name-only "$M" HEAD | while read -r f; do git diff --quiet "$base20" "$B" -- "$f" || continue; [ "$f" = "$CENSO" ] && continue; echo "$f"; done)
[ -z "$extra" ] && ok "todo arquivo que difere da main vem do PR #20 ou do ajuste ($(git diff --name-only "$M" HEAD | wc -l) arquivos)" || falha "arquivos que diferem da main e não vêm do PR #20 nem do ajuste: $extra"
echo "-- arquivos que diferem da árvore integrada da rodada 5 ($(git rev-parse --short "$INTEG")):"
git diff --name-only "$INTEG" HEAD | awk -F/ '{print ($1=="auditorias" ? "auditorias/" $2 "/…" : $0)}' | sort | uniq -c
fora=$(git diff --name-only "$INTEG" HEAD | grep -v '^auditorias/' | grep -vx 'scripts/e2e-acesso-1v1.py')
[ -z "$fora" ] && ok "fora de auditorias/ e do script do #22, nada difere da árvore integrada" || falha "difere da árvore integrada fora de auditorias/ e do script do #22 (explicar antes de seguir): $fora"

echo; echo "head novo do PR #20: $(git rev-parse HEAD)"
echo "pais: $(git log -2 --format='%h %p | %s' | tr '\n' ' ')"
echo "próximo passo: portoes-pr20.sh nesta pasta; só depois: git -C $PASTA push origin HEAD:claude/project-thread-376uaj"
exit $rc
