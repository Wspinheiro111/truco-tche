#!/bin/bash
# Gera os diffs da rodada 4 do PR #20. Rodar da raiz do repositório.
# Nada aqui lê o conteúdo do motor (client/public/game-runtime.js): as áreas que não podem mudar são conferidas só por NOME de
# arquivo alterado.
#   vs main:        o que o PR acrescenta à main 78f16dc (a main já está dentro do head: a integração da missão 1)
#   incremental:    desde o último head auditado (674822b); inclui o que veio da main na integração, separado do que é desta rodada
#   desta rodada:   só os commits escritos nesta rodada (o merge em si não entra, só o que ele deixou diferente da main)
set -eu
AUDITADO=$(git rev-parse 674822b)                       # último head que o GPT reauditou na rodada 3
MAIN=78f16dcb3952c277089c977082a300fed926b9df
MERGE=$(git rev-parse 7acba19)
OUT=auditorias/pr-20/rodada-4/diffs
# o arquivo do motor nunca entra em stat ou diff de conteúdo: só aparece por nome, na conferência das áreas intocadas
EXCL=(':!auditorias' ':!client/public/game-runtime.js')
mkdir -p "$OUT"
{
  echo "HEAD ao gerar: $(git rev-parse HEAD)"
  echo "último head auditado (rodada 3): $AUDITADO"
  echo "main integrada:                  $MAIN"
  echo "commit da integração:            $MERGE"
  echo "origin/main hoje:                $(git rev-parse origin/main)"
} > "$OUT/shas.txt"
git log --format='%H %s' "$AUDITADO"..HEAD > "$OUT/commits-desde-a-rodada-3.txt"

# 1. o que o PR acrescenta à main (sem auditorias/)
git diff --stat "$MAIN" HEAD -- . "${EXCL[@]}" > "$OUT/vs-main.stat.txt"
git diff --name-only "$MAIN" HEAD -- . "${EXCL[@]}" | sort > "$OUT/vs-main-arquivos.txt"
# 2. áreas que o PR não pode tocar (motor, CSS do jogo, cartas, shared, server, drizzle, dependências): por nome; tem de estar vazio
git diff --name-only "$MAIN" HEAD | grep -E '^(server/|shared/|drizzle/|client/public/game-runtime\.js$|client/public/cartas/|client/src/game/(game\.css|cards\.ts|cardsManifest\.ts)$|package\.json$|pnpm-lock\.yaml$)' > "$OUT/areas-intocadas-arquivos-alterados.txt" || true
# 3. incremental desde o head auditado, com o que veio da main separado
git diff --stat "$AUDITADO" HEAD -- . "${EXCL[@]}" > "$OUT/incremental-desde-674822b-tudo.stat.txt"      # inclui a main inteira que entrou
git diff --stat "$AUDITADO" HEAD -- auditorias > "$OUT/incremental-desde-674822b-auditorias.stat.txt"
# 4. só o que é desta rodada (o merge entra pelo pai dele; o que ele deixou diferente da main está em vs-main)
git diff --stat "$MERGE" HEAD -- . "${EXCL[@]}" > "$OUT/desta-rodada-codigo.stat.txt"
git diff "$MERGE" HEAD -- . "${EXCL[@]}" > "$OUT/desta-rodada-codigo.diff"
git diff --stat "$MERGE" HEAD -- auditorias > "$OUT/desta-rodada-auditorias.stat.txt"
echo "ok: $OUT"
