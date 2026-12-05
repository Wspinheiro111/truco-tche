#!/bin/bash
# uso: final.sh <pasta de saída>
cd "$(dirname "$0")"
OUT="${1:-final2}"
mkdir -p "$OUT"
echo "inicio varredura $(date -u +%FT%TZ)" > "$OUT/tempo.txt"
node varredura2.js 3100 "$OUT/varredura2-final.json" > "$OUT/varredura2-final.log" 2>&1
echo "fim varredura $(date -u +%FT%TZ)" >> "$OUT/tempo.txt"
node teclado.js 3100 "$OUT/teclado-final.json" > "$OUT/teclado-final.log" 2>&1
echo "fim teclado $(date -u +%FT%TZ)" >> "$OUT/tempo.txt"
