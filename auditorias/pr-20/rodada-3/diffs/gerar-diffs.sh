#!/bin/bash
# Gera os diffs da rodada 3 do PR #20. Rodar da raiz do repositório, com `origin/main` atualizado.
#   incremental: o que mudou desde o último head auditado (77ffd24), separado em código e em auditorias/
#   contra a main: o que o PR acrescenta à base (diff de três pontos), e onde a main andou nos mesmos arquivos
set -eu
AUDITADO=77ffd241cd1d0b4e1f4b3188a8819a01823ddcb0   # head que o GPT reauditou (9,7/10)
CODIGO_R2=d6f409a0494b25ae2a8d98250914f40f6947f8c4  # código da rodada 2
BASE=48706f10245f96779968d466cb0d7483f0f17086       # base do PR (main auditada)
MAIN=$(git rev-parse origin/main)
OUT=auditorias/pr-20/rodada-3/diffs
mkdir -p "$OUT"
{
  echo "HEAD ao gerar (o último commit antes das evidências): $(git rev-parse HEAD)"
  echo "último head auditado:     $AUDITADO"
  echo "código da rodada 2:       $CODIGO_R2"
  echo "base do PR:               $BASE"
  echo "main atual (origin/main): $MAIN"
} > "$OUT/shas.txt"

# 1. incremental, desde o head auditado
git diff --stat "$AUDITADO" HEAD -- . ':!auditorias' > "$OUT/incremental-codigo.stat.txt"
git diff "$AUDITADO" HEAD -- client/src/game/homeLive.ts > "$OUT/incremental-homeLive.ts.diff"
git diff --stat "$AUDITADO" HEAD -- auditorias > "$OUT/incremental-auditorias.stat.txt"
git log --format='%H %s' "$AUDITADO"..HEAD > "$OUT/commits-da-rodada-3.txt"

# 2. contra a main atual
git diff --stat "$BASE" HEAD > "$OUT/vs-base.stat.txt"                        # o que o PR acrescenta (base -> head)
git diff --name-only "$BASE" HEAD | sort > "$OUT/arquivos-do-pr.txt"
git diff --name-only "$BASE" "$MAIN" | sort > "$OUT/arquivos-que-a-main-mudou-desde-a-base.txt"
comm -12 "$OUT/arquivos-do-pr.txt" "$OUT/arquivos-que-a-main-mudou-desde-a-base.txt" > "$OUT/arquivos-nos-dois-lados.txt"
git diff --stat "$MAIN"...HEAD > "$OUT/vs-main-tres-pontos.stat.txt"          # o que o PR acrescenta à main atual (ancestral comum -> head)
git diff --stat "$BASE" HEAD -- client/public/game-runtime.js client/src/game/game.css client/public/cartas client/src/game/cards.ts \
  client/src/game/cardsManifest.ts shared server drizzle package.json pnpm-lock.yaml \
  > "$OUT/vs-base-areas-intocadas.stat.txt"   # motor, CSS do jogo, cartas, shared, server, drizzle e dependências: tem de estar vazio
echo "ok: $OUT"
