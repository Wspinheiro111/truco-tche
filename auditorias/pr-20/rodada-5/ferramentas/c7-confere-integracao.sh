#!/bin/bash
# C7: na árvore integrada, o commit de ajuste toca só o arquivo de testes do motor, e o diff do motor, do servidor, do código
# compartilhado, das migrações e das dependências contra a main é byte a byte o diff do PR #23 sozinho.
# Uso (na pasta da árvore integrada): c7-confere-integracao.sh <main> <head do PR #23> <head do PR #22> <head do PR #20>
set -u
MAIN=$1; P23=$2; P22=$3; P20=$4
echo "HEAD integrado: $(git rev-parse HEAD)"
echo; echo "== pais dos merges (git log --format='%h %p %s')"; git log --format='%H %P %s' -4
echo; echo "== arquivos tocados pelo commit de ajuste (HEAD)"; git show --stat --format= HEAD
n=$(git show --name-only --format= HEAD | grep -c .); echo "quantidade: $n"
[ "$n" = 1 ] && [ "$(git show --name-only --format= HEAD)" = "client/src/game/homeEngineCensus.test.ts" ] && echo "C7a OK: só o arquivo de testes do motor" || { echo "C7a FALHOU"; rc=1; }
PATHS="client/public/game-runtime.js server shared drizzle package.json pnpm-lock.yaml"
a=$(git diff "$MAIN" HEAD -- $PATHS | sha256sum | cut -d' ' -f1)
b=$(git diff "$MAIN" "$P23" -- $PATHS | sha256sum | cut -d' ' -f1)
echo; echo "== diff de [$PATHS] contra a main"
echo "integrado: sha256 $a  ($(git diff --stat "$MAIN" HEAD -- $PATHS | tail -1))"
echo "PR #23:    sha256 $b  ($(git diff --stat "$MAIN" "$P23" -- $PATHS | tail -1))"
[ "$a" = "$b" ] && echo "C7b OK: iguais byte a byte" || { echo "C7b FALHOU"; rc=1; }
echo; echo "== todo arquivo que difere da main, com o PR de onde veio"
git diff --name-only "$MAIN" HEAD | while read -r f; do
  o=""; git diff --quiet "$MAIN" "$P23" -- "$f" || o="$o #23"; git diff --quiet "$MAIN" "$P22" -- "$f" || o="$o #22"; git diff --quiet "$MAIN" "$P20" -- "$f" || o="$o #20"
  aj=""; git diff --quiet HEAD~1 HEAD -- "$f" || aj=" +ajuste"
  echo "$f:${o:- (nenhum?)}$aj"
done | awk -F: '{print $2}' | sort | uniq -c
echo; echo "== arquivo tocado por mais de um PR"
git diff --name-only "$MAIN" HEAD | while read -r f; do c=0; for p in "$P23" "$P22" "$P20"; do git diff --quiet "$MAIN" "$p" -- "$f" || c=$((c+1)); done; [ $c -gt 1 ] && echo "$f ($c PRs)"; done; echo "(fim da lista)"
exit ${rc:-0}
