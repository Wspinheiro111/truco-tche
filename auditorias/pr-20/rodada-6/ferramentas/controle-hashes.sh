#!/bin/bash
# Controle sintético do hashes-dist.sh e do registrar.sh da rodada 6: monta pastas falsas numa pasta temporária e confere o código de saída
# de cada caso. Mostra também que a cópia da rodada 5 dava código 0 e o hash em branco quando faltava dist/public.
# Uso: controle-hashes.sh   (roda da raiz do repositório)
set -u
NOVO=auditorias/pr-20/rodada-6/ferramentas/hashes-dist.sh
VELHO=auditorias/pr-20/rodada-5/ferramentas/hashes-dist.sh
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
mk() { mkdir -p "$T/$1"; git -C "$T/$1" init -q; git -C "$T/$1" -c user.email=x@x -c user.name=x commit -q --allow-empty -m x; }
mk sem-dist
mk sem-public;   mkdir -p "$T/sem-public/dist";   echo 'x' > "$T/sem-public/dist/index.js"
mk public-vazia; mkdir -p "$T/public-vazia/dist/public"; echo 'x' > "$T/public-vazia/dist/index.js"
mk completa;     mkdir -p "$T/completa/dist/public/a"; echo 'x' > "$T/completa/dist/index.js"; echo 'y' > "$T/completa/dist/public/a/b.js"
mkdir -p "$T/sem-git"
ruins=0
caso() { # nome, código esperado, comando...
  local nome="$1" esperado="$2"; shift 2
  "$@" >"$T/saida" 2>&1; local c=$?
  if [ "$c" = "$esperado" ]; then echo "ok     $nome: código $c"; else echo "ERRADO $nome: código $c, esperado $esperado"; ruins=$((ruins+1)); fi
  awk 'NR==1{print "         " $0} END{if(NR>1) print "         (...) " $0}' "$T/saida"
}
idx=$(sha256sum "$T/completa/dist/index.js" | cut -d' ' -f1)
pub=$(cd "$T/completa/dist/public" && find . -type f | LC_ALL=C sort | xargs sha256sum | sha256sum | cut -d' ' -f1)
caso "sem pasta nenhuma"                    2 bash "$NOVO"
caso "pasta que não existe"                 2 bash "$NOVO" "$T/nao-existe"
caso "pasta sem git"                        2 bash "$NOVO" "$T/sem-git"
caso "sem dist/index.js"                    2 bash "$NOVO" "$T/sem-dist"
caso "sem dist/public"                      2 bash "$NOVO" "$T/sem-public"
caso "dist/public vazia"                    2 bash "$NOVO" "$T/public-vazia"
caso "uma boa e outra sem dist (para na 2ª)" 2 bash "$NOVO" "$T/completa" "$T/sem-dist"
caso "completa, sem esperado"               0 bash "$NOVO" "$T/completa"
caso "completa, esperados certos"           0 env ESPERADO_INDEX="$idx" ESPERADO_PUBLIC="$pub" bash "$NOVO" "$T/completa"
caso "completa, index esperado errado"      1 env ESPERADO_INDEX=0000 bash "$NOVO" "$T/completa"
caso "completa, public esperado errado"     1 env ESPERADO_PUBLIC=0000 bash "$NOVO" "$T/completa"
REG=auditorias/pr-20/rodada-6/ferramentas/registrar.sh
caso "registrar: hash pedido de arquivo que falta"    3 env HASHES="dist/index.js nao-existe.js" bash "$REG" "$T/logs/a.log" "$T/completa" -- true
caso "registrar: hash pedido de pasta que falta"      3 env HASHES="dist/public dist/nao-existe" bash "$REG" "$T/logs/b.log" "$T/completa" -- true
caso "registrar: todos os hashes existem"             0 env HASHES="dist/index.js dist/public" bash "$REG" "$T/logs/c.log" "$T/completa" -- true
caso "registrar: comando falha e falta hash (vale o código do comando)" 1 env HASHES="nao-existe.js" bash "$REG" "$T/logs/d.log" "$T/completa" -- false
grep -q "ERRO sha256 nao-existe.js" "$T/logs/a.log" && echo "ok     registrar: o log do caso 1 diz ERRO" || { echo "ERRADO registrar: o log do caso 1 não diz ERRO"; ruins=$((ruins+1)); }
echo "--- a cópia da rodada 5 no caso 'sem dist/public' (o defeito que a rodada 6 fecha):"
bash "$VELHO" "$T/sem-public" 2>&1 | sed 's/^/         /'
echo "         código ${PIPESTATUS[0]} (a cópia antiga não falha)"
echo "casos errados: $ruins"
exit $([ $ruins -eq 0 ] && echo 0 || echo 1)
