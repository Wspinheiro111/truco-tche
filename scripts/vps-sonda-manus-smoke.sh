#!/usr/bin/env bash
# Teste da sonda do congelamento da Manus (deploy/vps/README.md, "Virada para a produção", passo 5) (P2-079-R3-01).
# Uso: scripts/vps-sonda-manus-smoke.sh <imagem-com-node> <imagem-do-backup>
#
# Roda as funções sonda e sonda_um tiradas do próprio README (o bloco que as define, sem cópia), no bash da imagem do
# backup (a mesma em que a sonda roda na VPS), contra um servidor falso em node com TLS de uma CA de teste. Os três
# endereços da Manus só existem no /etc/hosts do container do teste (--add-host), e o DNS do container aponta para um
# endereço que não responde: a sonda nunca chega à Manus de verdade. Cada cenário escolhe, por endereço, o que o servidor
# responde (página de manutenção com o marcador, o jogo, outra coisa) ou o que falha antes (sem DNS, conexão recusada,
# tempo esgotado no TLS, certificado de outro nome). Confere o código de saída, a frase final, o relatório linha a linha e
# quantos pedidos chegaram ao servidor:
#   positivos: as 12 consultas com o marcador (também seguindo um redirecionamento https) dão 0;
#   negativos: cada assinatura do jogo sozinha, e o jogo junto com o marcador, dão 2;
#   inconclusivos: DNS, recusa, tempo, TLS, resposta desconhecida, outro marcador, marcador cortado, corpo vazio, POST sem a
#   página, redirecionamento para http e resposta cortada dão 1 (NÃO ABRIR), nunca 0;
#   relatório que não grava (sistema de arquivos só de leitura, pasta inexistente, pasta, disco cheio, nome vazio) e
#   relatório antigo;
#   marcador de outra forma é recusado antes de qualquer consulta.
set -uo pipefail

recusa() { echo "vps-sonda-manus-smoke: RECUSADO: $*" >&2; exit 2; }
[ $# -eq 2 ] || recusa "uso: $0 <imagem-com-node> <imagem-do-backup>"
NODE_IMG="$1"; BKP_IMG="$2"
for cmd in docker openssl awk od tr; do command -v "$cmd" >/dev/null 2>&1 || recusa "falta o comando $cmd"; done
for i in "$NODE_IMG" "$BKP_IMG"; do docker image inspect "$i" >/dev/null 2>&1 || recusa "imagem $i ausente"; done
README="$(dirname "$0")/../deploy/vps/README.md"
[ -f "$README" ] || recusa "não achou $README"

T="$(mktemp -d)" || recusa "sem pasta temporária"
SRV="truco-sonda-teste-$(date +%s)-$$-$RANDOM"
limpar() { docker rm -f "$SRV" >/dev/null 2>&1; rm -rf "$T"; }
trap limpar EXIT

# O bloco do README que define sonda() e sonda_um(), exatamente como está lá.
awk '/^```/{ if (f) { if (b ~ /\nsonda\(\) \{/ || b ~ /^sonda\(\) \{/) { print b; n++ } f = 0 } else { f = 1; b = "" } next }
     f { b = b $0 "\n" } END { if (n != 1) exit 1 }' "$README" > "$T/sonda.sh" || recusa "o README não tem exatamente um bloco com sonda()"
grep -q '^sonda_um() {' "$T/sonda.sh" || recusa "o bloco da sonda não define sonda_um()"
bash -n "$T/sonda.sh" || recusa "o bloco da sonda não passa no bash -n"

# CA de teste, certificado dos três endereços e um de outro nome (assinado pela mesma CA: a falha é só o nome).
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj '/CN=CA de teste da sonda' -keyout "$T/ca.key" -out "$T/ca.pem" >/dev/null 2>&1 || recusa "openssl (CA)"
certificado() {  # $1 nome do arquivo, $2 SAN
  openssl req -newkey rsa:2048 -nodes -subj "/CN=$1" -keyout "$T/$1.key" -out "$T/$1.csr" >/dev/null 2>&1 &&
  printf 'subjectAltName=%s\n' "$2" > "$T/$1.ext" &&
  openssl x509 -req -in "$T/$1.csr" -CA "$T/ca.pem" -CAkey "$T/ca.key" -CAcreateserial -days 2 -extfile "$T/$1.ext" -out "$T/$1.pem" >/dev/null 2>&1
}
certificado srv 'DNS:trucomeugalo.com.br,DNS:www.trucomeugalo.com.br,DNS:novotrucotche.manus.space' || recusa "openssl (srv)"
certificado outro 'DNS:outro.teste' || recusa "openssl (outro)"
chmod 644 "$T"/*.key

cat > "$T/srv.js" <<'JS'
'use strict';
const fs = require('fs'), https = require('https'), http = require('http'), tls = require('tls');
const ler = () => { try { return JSON.parse(fs.readFileSync('/t/cenario.json', 'utf8')); } catch (e) { return { id: '?', hosts: {} }; } };
const ctx = (n) => tls.createSecureContext({ key: fs.readFileSync(`/t/${n}.key`), cert: fs.readFileSync(`/t/${n}.pem`) });
const certo = ctx('srv'), errado = ctx('outro');
const modo = (c, h) => (c.hosts && c.hosts[h]) || 'manut';
const pagina = (m) => `<!doctype html><title>Em manutenção</title><p>Truco Meu Galo em manutenção. ${m}</p>\n`;
function responder(req, res) {
  const c = ler(), h = String(req.headers.host || '').split(':')[0], m = modo(c, h), u = req.url;
  console.log(`PEDIDO ${c.id} ${req.method} ${h} ${u} ${req.socket.encrypted ? 'https' : 'http'}`);
  req.resume();
  req.on('end', () => {
    const env = (s, corpo, cab) => { res.writeHead(s, Object.assign({ 'Content-Type': 'text/html; charset=utf-8' }, cab || {})); res.end(corpo); };
    const manut = () => env(503, pagina(c.marcador));
    if (!req.socket.encrypted) return manut();  // porta 80: só um mutante sem --proto-redir chega aqui
    const health = u === '/api/health', ready = u === '/api/health/ready', sock = u.startsWith('/api/socketio/');
    const trpc = req.method === 'POST' && u.startsWith('/api/trpc/');
    const jogo = () => {
      if (health) return env(200, '{"status":"ok","database":"ok"}');
      if (ready) return env(200, '{"ready":true,"database":true}');
      if (sock) return env(200, '0{"sid":"abc123","upgrades":[],"pingInterval":25000}');
      if (trpc) return env(404, '[{"error":{"message":"No procedure found on path \\"rotaInexistente\\""}}]');
      return env(404, 'nao achou');
    };
    switch (m) {
      case 'manut': case 'tls-errado': return manut();  // tls-errado: só a conferência do certificado barra
      case 'manut-sem-post': return req.method === 'POST' ? env(405, 'Method Not Allowed') : manut();
      case 'jogo': return jogo();
      case 'jogo-health': return health ? jogo() : manut();
      case 'jogo-ready': return ready ? jogo() : manut();
      case 'jogo-sid': return sock ? jogo() : manut();
      case 'jogo-origin': return sock ? env(403, '{"code":3,"message":"origin_not_allowed"}') : manut();
      case 'jogo-trpc': return trpc ? jogo() : manut();
      case 'marcador-e-jogo': return health ? env(200, pagina(c.marcador) + '{"database":"ok"}') : manut();
      case 'desconhecido': return env(200, 'ok');
      case 'outro-marcador': return env(503, pagina(c.outro));
      case 'marcador-parcial': return env(503, pagina(c.marcador.slice(0, -1)));
      case 'vazio': return env(503, '');
      case 'cortado': res.writeHead(200, { 'Content-Length': '100000' }); res.write(pagina(c.marcador)); return setTimeout(() => res.socket.destroy(), 200);
      case 'redir-http': return env(301, '', { Location: `http://${h}${u}` });
      case 'redir-apex': return env(301, '', { Location: `https://trucomeugalo.com.br${u}` });
      default: return env(500, 'modo desconhecido ' + m);
    }
  });
}
const s = https.createServer({
  key: fs.readFileSync('/t/srv.key'), cert: fs.readFileSync('/t/srv.pem'),
  SNICallback: (nome, cb) => { const m = modo(ler(), nome); if (m === 'mudo') return; cb(null, m === 'tls-errado' ? errado : certo); },
}, responder);
s.listen(443, '0.0.0.0', () => http.createServer(responder).listen(80, '0.0.0.0', () => console.log('pronto')));
JS
echo '{"id":"inicio","hosts":{}}' > "$T/cenario.json"
docker run -d --name "$SRV" --user 0 -v "$T:/t:ro" --entrypoint node "$NODE_IMG" /t/srv.js >/dev/null || recusa "o servidor falso não subiu"
for _ in $(seq 1 30); do docker logs "$SRV" 2>&1 | grep -q '^pronto$' && break; sleep 0.5; done
docker logs "$SRV" 2>&1 | grep -q '^pronto$' || { docker logs "$SRV" 2>&1 | tail -5; recusa "o servidor falso não ficou pronto"; }
SRV_IP="$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$SRV")"
[ -n "$SRV_IP" ] || recusa "sem o IP do servidor falso"

hex16() { od -An -N8 -tx1 /dev/urandom | tr -d ' \n'; }
MARC="TRUCO-MANUTENCAO-$(hex16)"   # o mesmo comando do passo 4 do README
OUTRO="TRUCO-MANUTENCAO-$(hex16)"
ENDS=(trucomeugalo.com.br www.trucomeugalo.com.br novotrucotche.manus.space)

pontos=0; falhas=0
ok() { pontos=$((pontos + 1)); echo "ok $pontos - $1"; }
falha() { falhas=$((falhas + 1)); echo "FALHOU - $1"; }

# rodar <id> <marcador> <relatório> <preparo> <apex> <www> <manus>
# Cada endereço: um modo do servidor falso, ou sem-dns (fica fora do /etc/hosts) ou recusado (127.0.0.1, nada escuta).
# Deixa em SAIDA a saída da sonda (com o código e o relatório), em CODIGO o código e em REL o relatório.
rodar() {
  local id="$1" marc="$2" rel="$3" prep="$4" k m hosts="" add=() modos
  shift 4
  modos=("$@")
  for k in 0 1 2; do
    m="${modos[$k]}"
    case "$m" in
      sem-dns) ;;
      recusado) add+=(--add-host "${ENDS[$k]}:127.0.0.1") ;;
      *) add+=(--add-host "${ENDS[$k]}:$SRV_IP"); hosts="$hosts${hosts:+,}\"${ENDS[$k]}\":\"$m\"" ;;
    esac
  done
  printf '{"id":"%s","marcador":"%s","outro":"%s","hosts":{%s}}\n' "$id" "$MARC" "$OUTRO" "$hosts" > "$T/cenario.json"
  SAIDA="$(docker run --rm --dns 127.0.0.9 "${add[@]}" -v "$T:/t:ro" -e CURL_CA_BUNDLE=/t/ca.pem --entrypoint bash "$BKP_IMG" -c '
    unset HTTPS_PROXY https_proxy HTTP_PROXY http_proxy ALL_PROXY all_proxy NO_PROXY no_proxy
    . /t/sonda.sh
    if [ "$3" = antigo ]; then for i in 1 2 3 4 5 6 7 8 9 10 11 12; do echo "MANUTENCAO relatório antigo"; done > "$2"; fi
    sonda "$1" "$2"; echo "CODIGO=$?"
    if [ -f "$2" ]; then echo "--- relatório"; cat "$2"; fi' _ "$marc" "$rel" "$prep" 2>&1)"
  CODIGO="$(sed -n 's/^CODIGO=//p' <<<"$SAIDA")"
  REL="$(sed -n '/^--- relatório$/,$p' <<<"$SAIDA" | sed 1d)"
}
pedidos() { docker logs "$SRV" 2>&1 | grep -c "^PEDIDO $1 ${2:-}" || true; }
classes() { printf '%s %s %s %s' "$(grep -c '^MANUTENCAO ' <<<"$REL")" "$(grep -c '^JOGO ' <<<"$REL")" "$(grep -c '^INDETERMINADO ' <<<"$REL")" "$(grep -c '' <<<"$REL")"; }

# caso <id> <apex> <www> <manus> <código> <frase final> <"M J I total"> <pedidos> [<trecho do relatório>]
caso() {
  local id="$1" a="$2" w="$3" m="$4" c="$5" frase="$6" cl="$7" ped="$8" trecho="${9:-}" r p erro=""
  rodar "$id" "$MARC" /tmp/sonda.txt - "$a" "$w" "$m"
  r="$(classes)"; p="$(pedidos "$id")"
  [ "$CODIGO" = "$c" ] || erro="$erro código=$CODIGO (esperado $c);"
  grep -qF -- "$frase" <<<"$SAIDA" || erro="$erro sem a frase \"$frase\";"
  [ "$r" = "$cl" ] || erro="$erro classes=$r (esperado $cl);"
  [ "$p" = "$ped" ] || erro="$erro pedidos=$p (esperado $ped);"
  [ -z "$trecho" ] || grep -qF -- "$trecho" <<<"$REL" || erro="$erro relatório sem \"$trecho\";"
  if [ -z "$erro" ]; then ok "$id: $a / $w / $m -> código $c"; else falha "$id ($a / $w / $m):$erro"; echo "$SAIDA" | tail -16; fi
}

# 1. Positivos: só o marcador da janela nos três endereços, em todos os caminhos e métodos.
caso positivo manut manut manut 0 "MANUS EM MANUTENÇÃO: 12 de 12" "12 0 0 12" 12 "MANUTENCAO POST https://novotrucotche.manus.space/api/trpc/rotaInexistente (HTTP 503, com o marcador)"
p="$(pedidos positivo POST)"; [ "$p" = 3 ] && ok "positivo: o POST chegou aos três endereços (3)" || falha "positivo: POST=$p (esperado 3)"
caso positivo-redirecionado manut redir-apex manut 0 "MANUS EM MANUTENÇÃO: 12 de 12" "12 0 0 12" 16 "MANUTENCAO GET https://www.trucomeugalo.com.br/api/health (HTTP 503"

# 2. Negativos: o jogo respondendo, por qualquer uma das assinaturas, sozinha, bloqueia com 2.
caso jogo-inteiro jogo manut manut 2 "JOGO RESPONDEU em 4 de 12" "8 4 0 12" 12 'JOGO POST https://trucomeugalo.com.br/api/trpc/rotaInexistente (a resposta tem No procedure found)'
caso jogo-health manut manut jogo-health 2 "JOGO RESPONDEU em 1 de 12" "11 1 0 12" 12 'JOGO GET https://novotrucotche.manus.space/api/health (a resposta tem "database")'
caso jogo-ready manut jogo-ready manut 2 "JOGO RESPONDEU em 1 de 12" "11 1 0 12" 12 'JOGO GET https://www.trucomeugalo.com.br/api/health/ready (a resposta tem "database")'
caso jogo-sid jogo-sid manut manut 2 "JOGO RESPONDEU em 1 de 12" "11 1 0 12" 12 '(a resposta tem "sid")'
caso jogo-origin manut manut jogo-origin 2 "JOGO RESPONDEU em 1 de 12" "11 1 0 12" 12 '(a resposta tem origin_not_allowed)'
caso jogo-trpc manut jogo-trpc manut 2 "JOGO RESPONDEU em 1 de 12" "11 1 0 12" 12 'JOGO POST https://www.trucomeugalo.com.br/api/trpc/rotaInexistente (a resposta tem No procedure found)'
caso jogo-com-marcador marcador-e-jogo manut manut 2 "JOGO RESPONDEU em 1 de 12" "11 1 0 12" 12 'JOGO GET https://trucomeugalo.com.br/api/health (a resposta tem "database")'
caso jogo-e-sem-dns jogo sem-dns manut 2 "JOGO RESPONDEU em 4 de 12" "4 4 4 12" 8

# 3. Inconclusivos: nada disso é "sem o jogo"; tudo dá 1 (NÃO ABRIR).
caso sem-dns-nos-tres sem-dns sem-dns sem-dns 1 "NÃO ABRIR: 12 de 12 consultas indeterminadas" "0 0 12 12" 0 "(curl código 6:"
caso sem-dns-num sem-dns manut manut 1 "NÃO ABRIR: 4 de 12" "8 0 4 12" 8 "INDETERMINADO GET https://trucomeugalo.com.br/api/health (curl código 6:"
caso conexao-recusada manut recusado manut 1 "NÃO ABRIR: 4 de 12" "8 0 4 12" 8 "INDETERMINADO GET https://www.trucomeugalo.com.br/api/health (curl código 7:"
caso tempo-esgotado manut manut mudo 1 "NÃO ABRIR: 4 de 12" "8 0 4 12" 8 "INDETERMINADO POST https://novotrucotche.manus.space/api/trpc/rotaInexistente (curl código 28:"
caso tls-outro-nome tls-errado manut manut 1 "NÃO ABRIR: 4 de 12" "8 0 4 12" 8 "INDETERMINADO GET https://trucomeugalo.com.br/api/health (curl código 60:"
caso resposta-desconhecida manut manut desconhecido 1 "NÃO ABRIR: 4 de 12" "8 0 4 12" 12 "INDETERMINADO GET https://novotrucotche.manus.space/api/health (HTTP 200, sem o marcador da janela)"
caso outro-marcador outro-marcador manut manut 1 "NÃO ABRIR: 4 de 12" "8 0 4 12" 12 "(HTTP 503, sem o marcador da janela)"
caso marcador-cortado manut marcador-parcial manut 1 "NÃO ABRIR: 4 de 12" "8 0 4 12" 12 "INDETERMINADO GET https://www.trucomeugalo.com.br/api/health (HTTP 503, sem o marcador da janela)"
caso corpo-vazio manut manut vazio 1 "NÃO ABRIR: 4 de 12" "8 0 4 12" 12 "(HTTP 503, sem o marcador da janela)"
caso post-sem-a-pagina manut-sem-post manut manut 1 "NÃO ABRIR: 1 de 12" "11 0 1 12" 12 "INDETERMINADO POST https://trucomeugalo.com.br/api/trpc/rotaInexistente (HTTP 405, sem o marcador da janela)"
caso redirecionamento-http manut redir-http manut 1 "NÃO ABRIR: 4 de 12" "8 0 4 12" 12 "INDETERMINADO GET https://www.trucomeugalo.com.br/api/health (curl código 1:"
p="$(pedidos redirecionamento-http "GET www.trucomeugalo.com.br /api/health http$")"; [ "$p" = 0 ] && ok "redirecionamento-http: nenhum pedido seguiu para http (0)" || falha "redirecionamento-http: $p pedido(s) seguiram para http"
caso resposta-cortada manut cortado manut 1 "NÃO ABRIR: 4 de 12" "8 0 4 12" 12 "INDETERMINADO GET https://www.trucomeugalo.com.br/api/health (curl código 18:"

# 4. Relatório: se não grava, NÃO ABRIR antes (ou logo depois) da primeira consulta; o relatório antigo não conta.
rel() {  # rel <id> <relatório> <preparo> <código> <frase> <pedidos> [<classes>]
  local id="$1" r="$2" prep="$3" c="$4" frase="$5" ped="$6" cl="${7:-}" p erro=""
  if [ "$prep" = antigo ]; then rodar "$id" "$MARC" "$r" antigo sem-dns sem-dns sem-dns; else rodar "$id" "$MARC" "$r" - manut manut manut; fi
  p="$(pedidos "$id")"
  [ "$CODIGO" = "$c" ] || erro="$erro código=$CODIGO (esperado $c);"
  grep -qF -- "$frase" <<<"$SAIDA" || erro="$erro sem a frase \"$frase\";"
  [ "$p" = "$ped" ] || erro="$erro pedidos=$p (esperado $ped);"
  [ -z "$cl" ] || [ "$(classes)" = "$cl" ] || erro="$erro classes=$(classes) (esperado $cl);"
  if grep -q 'MANUS EM MANUTENÇÃO' <<<"$SAIDA"; then erro="$erro disse MANUS EM MANUTENÇÃO;"; fi
  if [ -z "$erro" ]; then ok "relatório $id ($r) -> código $c"; else falha "relatório $id ($r):$erro"; echo "$SAIDA" | tail -8; fi
}
rel rel-somente-leitura /t/sonda.txt - 1 "NÃO ABRIR: não consegui gravar o relatório '/t/sonda.txt'" 0
rel rel-pasta-inexistente /nao/existe/sonda.txt - 1 "NÃO ABRIR: não consegui gravar o relatório '/nao/existe/sonda.txt'" 0
rel rel-e-pasta /tmp - 1 "NÃO ABRIR: não consegui gravar o relatório '/tmp'" 0
rel rel-nome-vazio "" - 1 "NÃO ABRIR: não consegui gravar o relatório ''" 0
rel rel-disco-cheio /dev/full - 1 "NÃO ABRIR: falhou a gravação do relatório '/dev/full'" 1
rel rel-antigo /tmp/sonda.txt antigo 1 "NÃO ABRIR: 12 de 12" 0 "0 0 12 12"
grep -q 'relatório antigo' <<<"$REL" && falha "rel-antigo: o relatório ainda tem as linhas antigas" || ok "rel-antigo: as 12 linhas antigas com MANUTENCAO foram apagadas antes das consultas"

# 5. Marcador de outra forma: recusado antes de qualquer consulta (com os três endereços em manutenção, ele passaria).
marcador() {  # marcador <id> <marcador>
  local p
  rodar "$1" "$2" /tmp/sonda.txt - manut manut manut
  p="$(pedidos "$1")"
  if [ "$CODIGO" = 1 ] && grep -qF 'RECUSADO: o marcador precisa ser TRUCO-MANUTENCAO- e 16 hex minúsculos' <<<"$SAIDA" && [ "$p" = 0 ] && ! grep -q 'MANUS EM' <<<"$SAIDA"; then
    ok "marcador $1: recusado, nenhuma consulta"
  else falha "marcador $1: código=$CODIGO pedidos=$p"; echo "$SAIDA" | tail -4; fi
}
H="${MARC#TRUCO-MANUTENCAO-}"
marcador marcador-vazio ""
marcador marcador-sem-prefixo "$H"
marcador marcador-15-hex "TRUCO-MANUTENCAO-${H:0:15}"
marcador marcador-17-hex "TRUCO-MANUTENCAO-${H}0"
marcador marcador-maiusculo "TRUCO-MANUTENCAO-$(tr 'a-f' 'A-F' <<<"$H")"
marcador marcador-com-espaco "TRUCO-MANUTENCAO-${H:0:15} "
marcador marcador-com-quebra "$MARC"$'\n'
marcador marcador-outro-prefixo "TRUCO-MANUTENCAX-$H"
marcador marcador-prefixo-duplo "TRUCO-MANUTENCAO-$MARC"
if grep -qF "TRUCO-MANUTENCAO-\$(od -An -N8 -tx1 /dev/urandom | tr -d ' \\n')" "$README" && [[ "$MARC" =~ ^TRUCO-MANUTENCAO-[0-9a-f]{16}$ ]]; then
  ok "o comando do passo 4 do README gera um marcador que a sonda aceita ($MARC tem a forma certa)"
else falha "o comando do marcador no README mudou ou gera outra forma ($MARC)"; fi

echo "$pontos ok, $falhas falha(s)"
[ "$falhas" -eq 0 ] || exit 1
