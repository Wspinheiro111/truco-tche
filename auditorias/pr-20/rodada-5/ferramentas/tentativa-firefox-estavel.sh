#!/bin/bash
# P3-20-08: tentativa curta de conseguir o Firefox estável (o que o jogador instala), não o Firefox do Playwright.
echo "== sistema"; . /etc/os-release; echo "$PRETTY_NAME"
echo "== já instalado?"; command -v firefox firefox-esr || echo "nenhum firefox no PATH"
echo "== apt (pacotes conhecidos)"; apt-cache policy firefox firefox-esr 2>&1 | head -12
echo "== snap"; command -v snap || echo "snap ausente (o pacote firefox do Ubuntu é só uma ponte para o snap)"
echo "== download direto da Mozilla (tarball oficial)"
curl -sS -o /dev/null -w "HTTP %{http_code}\n" --max-time 20 -I "https://download.mozilla.org/?product=firefox-latest&os=linux64&lang=pt-BR" 2>&1 | tail -2
curl -sS -o /dev/null -w "HTTP %{http_code}\n" --max-time 20 -I "https://ftp.mozilla.org/pub/firefox/releases/" 2>&1 | tail -2
echo "== PPA da Mozilla (packages.mozilla.org)"
curl -sS -o /dev/null -w "HTTP %{http_code}\n" --max-time 20 -I "https://packages.mozilla.org/apt/repo-signing-key.gpg" 2>&1 | tail -2
exit 0
