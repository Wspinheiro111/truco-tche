#!/bin/bash
# Portões da rodada 6 no head novo do PR #20 (a combinação que vai para a main), um log por portão, em sequência:
#   1 pnpm check   2 pnpm build   3 testes da Home (os 4 arquivos)   4 suíte inteira com MySQL descartável, sequencial
#   5 autoteste do monitor (scripts/e2e-acesso-1v1.py, do #22)   6 hashes do dist/ contra os do G3 (int23)
# Para no primeiro portão que falhar. Uso (da raiz do repositório): portoes-pr20.sh <pasta do head novo> <pasta dos logs>
# Banco (segurança operacional pedida na reauditoria da rodada 6): o nome é gerado aqui (portoes_<data>_<pid>), criado
# só no contêiner local de testes por banco-portoes.sh (que recusa banco existente e para se a preparação falhar) e
# apagado na saída, passe ou falhe, só se foi criado por esta execução. DATABASE_URL e MYSQL_IT_DATABASE_URL de fora
# são descartados: a suíte só recebe a URL do banco local (suite-mysql.sh, 127.0.0.1, root/root).
# ESPERADO_INDEX e ESPERADO_PUBLIC trocam os hashes esperados (padrão: int23 do G3).
set -u
[ $# -eq 2 ] || { echo "uso: portoes-pr20.sh <pasta do head novo> <pasta dos logs>"; exit 2; }
P="$(cd "$1" && pwd)"; mkdir -p "$2"; L="$(cd "$2" && pwd)"
unset DATABASE_URL MYSQL_IT_DATABASE_URL
BANCO="portoes_$(date -u +%Y%m%d%H%M%S)_$$"
F="$(cd "$(dirname "$0")" && pwd)"
R5="$F/../../rodada-5/ferramentas"
REG="$F/registrar.sh"
# O Playwright do Python desta máquina não acha o navegador sozinho (1ª tentativa do ensaio, log ensaio-2-portoes/5-*).
CHROMIUM="${CHROMIUM_PATH:-/opt/pw-browsers/chromium-1243/chrome-linux64/chrome}"
G3_INDEX="${ESPERADO_INDEX:-8294230aeb5bec05792d3646593ead238e693570ddb90726ec0f2b85c14ab5b3}"
G3_PUBLIC="${ESPERADO_PUBLIC:-a7518d6ddcd72f87264ce1ca8912db28c7573d0ef587c3be24f9266fe36c81b3}"   # padrão: int23 do G3 (= árvore integrada da rodada 5)
mkdir -p "$L"
passo() { local nome="$1"; shift; "$REG" "$L/$nome.log" "$P" -- "$@" || { echo "parou no portão $nome"; exit 1; }; }
passo 1-check  pnpm check
passo 2-build  pnpm build
passo 3-home   npx vitest run --reporter=verbose client/src/game/homeLive.test.ts client/src/game/homeEngineCensus.test.ts client/src/game/homeMarkup.test.ts client/src/game/homeFocusOrder.test.ts
CRIADO=0
limpar() { if [ $CRIADO -eq 1 ]; then CRIADO=0; "$F/banco-portoes.sh" apagar "$BANCO"; fi; }
trap limpar EXIT
"$F/banco-portoes.sh" criar "$BANCO" || { echo "parou antes do portão 4: o banco descartável não foi preparado"; exit 1; }
CRIADO=1
passo 4-suite-mysql "$R5/suite-mysql.sh" "$BANCO"
limpar
passo 5-autoteste-monitor env E2E_SO_AUTOTESTE=1 CHROMIUM_PATH="$CHROMIUM" python3 scripts/e2e-acesso-1v1.py
passo 6-hashes env ESPERADO_INDEX=$G3_INDEX ESPERADO_PUBLIC=$G3_PUBLIC "$F/hashes-dist.sh" "$P"
echo "todos os portões passaram"
