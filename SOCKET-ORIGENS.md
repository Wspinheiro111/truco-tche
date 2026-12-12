# Quem abre o socket do jogo (`/api/socketio`)

Regra em `server/socketOrigin.ts`, usada no handshake do Socket.IO (WebSocket e polling) e no CORS do polling.
Ela decide só **quem pode abrir a conexão**. Entrar como jogador continua exigindo a sessão (evento `auth`).

## A lista `SOCKET_ALLOWED_ORIGINS`

Origens separadas por vírgula (espaços em volta podem). Em produção ela é obrigatória para navegador.
O endereço principal é `https://www.trucomeugalo.com.br`. Com o domínio próprio apontado para a Manus com HTTPS
válido, a lista é
`SOCKET_ALLOWED_ORIGINS=https://novotrucotche.manus.space,https://www.trucomeugalo.com.br,https://trucomeugalo.com.br`
(com e sem `www`; o endereço da Manus fica enquanto ainda for usado). Antes do domínio funcionar, ela era só
`SOCKET_ALLOWED_ORIGINS=https://novotrucotche.manus.space`.
Ela vai junto com `PUBLIC_APP_URL` e `OAUTH_ALLOWED_ORIGINS`, no mesmo passo: ver "Publicação no domínio próprio" no README.

Uma entrada só vale se, **como foi escrita**, for uma origem pura: `http://` ou `https://`, o host e, se houver,
`:porta` e uma única `/` no fim. Host: domínio em ASCII (nome internacional em punycode, `xn--`), IPv4 escrito por
extenso ou IPv6 entre colchetes. A porta padrão escrita (`:443`, `:80`) é a mesma origem.

Qualquer outra coisa é inválida e **nunca vira origem**: caminho (inclusive `/a/..`, `/.`, `/%2e`), consulta ou
fragmento (inclusive vazios: `/?`, `/#`, `?`, `#`), credenciais (`user@`), barra a mais ou invertida, `https:host`,
esquema diferente de http(s), `null`, espaço ou caractere de controle, IPv4 abreviado ou em octal/hexadecimal
(`127.1`, `0x7f.0.0.1`), porta 0, porta acima de 65535 ou com zero à esquerda. No arranque, o log diz cada entrada
ignorada e o motivo; em produção, sem nenhuma entrada válida, diz que nenhum navegador consegue abrir o socket.

## Decisão por pedido

| Pedido | Produção, lista com origem válida | Produção, lista ausente, vazia ou toda inválida | Desenvolvimento, sem lista |
|---|---|---|---|
| Navegador com `Origin` listada (WebSocket do site, POST do polling) | entra | recusado | — |
| Navegador com `Origin` não listada, `null` ou que não é origem | recusado | recusado | entra só se a origem for a do próprio pedido (Host ou 1º X-Forwarded-Host) |
| Navegador sem `Origin`, `Sec-Fetch-Site: same-origin` (1º GET do polling na página do jogo) | entra só se a **origem pública efetiva** do pedido estiver na lista (ver abaixo) | recusado | entra |
| Navegador sem `Origin`, `Sec-Fetch-Site` `cross-site`, `same-site` ou `none` (`<img>`/`<script>` de outro site, link de outro site, endereço digitado) | recusado | recusado | recusado |
| Sem `Origin` e sem `Sec-Fetch-Site` (app, script, servidor, testes; navegador antigo sem Sec-Fetch-Site) | entra | entra | entra |

## Origem pública efetiva (rodada 5, P2-041-07)

`Sec-Fetch-Site: same-origin` prova que a página e o destino são da mesma origem, não que esse destino está na lista
(o servidor pode ser alcançado por um domínio alternativo, um alias ou um endereço antigo). Por isso o pedido sem
`Origin` só entra quando o endereço que o navegador abriu está na lista. Esse endereço vem de:

| `SOCKET_TRUST_FORWARDED_HEADERS` | Fonte da origem efetiva | Quando usar |
|---|---|---|
| ausente (padrão) | `Host` do pedido (o navegador escreve, a página não muda) + protocolo do próprio soquete (TLS no servidor = https, senão http). `X-Forwarded-*` ignorados. | servidor recebe o navegador direto |
| `1` ou `true` | `X-Forwarded-Host` + `X-Forwarded-Proto`, um único valor cada; `Host` ignorado | atrás de proxy que **sobrescreve** esses dois cabeçalhos com o endereço que ele atendeu |

Valor com lista (proxy que acrescenta ao valor do cliente, cabeçalho repetido), cabeçalho faltando ou protocolo
diferente de http/https: recusado. Atrás de proxy **sem** a variável, o `Host` é o interno e o 1º GET do polling é
recusado; o WebSocket (que leva `Origin`) continua entrando, e o jogo já tenta WebSocket primeiro. Só ligue a
variável se o proxy da frente sobrescrever os dois cabeçalhos: se ele repassar o que o cliente mandou, um programa
poderia escolher a origem (um navegador não consegue: a página do domínio alternativo que tenta mandar
`X-Forwarded-Host` tem o valor trocado pelo proxy confiável).

### Cabeçalho repetido (fechamento, P3-041-08)

`Host`, `X-Forwarded-Host`, `X-Forwarded-Proto` e `Sec-Fetch-Site` são contados no pedido **como chegou no fio**
(`req.rawHeaders`; na falta, `req.headersDistinct`), não em `req.headers`. O Node descarta as repetições do `Host`
em `req.headers` (fica só o primeiro) e junta as dos outros com `", "`; sem a contagem, `Host: autorizado` seguido
de `Host: alias` passaria como autorizado. Duas linhas do mesmo cabeçalho, iguais ou não, recusam o pedido sem
`Origin`. Com `SOCKET_TRUST_FORWARDED_HEADERS=1` o `Host` não conta, então a repetição dele não muda a decisão.
O cliente sem `Origin` e sem `Sec-Fetch-Site` (não é navegador) e o pedido com `Origin` seguem como antes.

### Fronteira do proxy: condição para ligar `SOCKET_TRUST_FORWARDED_HEADERS`

Confiar em `X-Forwarded-Host`/`X-Forwarded-Proto` só é seguro se **todo** pedido que chega ao servidor passou pelo
proxy confiável, que sobrescreve esses dois cabeçalhos. Se alguém conseguir alcançar o servidor direto (porta
exposta, endereço interno publicado, outro balanceador, domínio que aponta para o backend sem passar pelo proxy),
ele manda os cabeçalhos que quiser e escolhe a origem efetiva. Então, antes de ligar a variável, confirme as duas
coisas, de preferência por escrito com o provedor (na Manus, ainda **não** confirmado):

1. o proxy da frente **substitui** `X-Forwarded-Host` e `X-Forwarded-Proto` (não acrescenta ao valor do cliente e
   não repassa quando ausente);
2. o servidor **não é alcançável sem passar por esse proxy** (só aceita conexões dele, por rede privada, firewall
   ou lista de endereços).

Sem as duas, deixe a variável desligada: o WebSocket (que leva `Origin`) continua entrando, e só o polling de
reserva sem `Origin` é recusado. Este código não tem como verificar a fronteira de rede; é uma condição de
implantação.

Host e X-Forwarded-Host nunca liberam nada em produção fora deste caso. `Sec-Fetch-Site` e `Origin` são escritos pelo navegador:
a página não consegue mudar nem apagar. Um programa que não é navegador consegue mandar o que quiser, mas não
carrega o cookie de sessão de outra pessoa; por isso ele passa por esta barreira e para no `auth`.

## O que esta barreira não garante

- Navegador antigo que não manda `Sec-Fetch-Site` (Safari antes do 16.4, Firefox antes do 90): um pedido dele sem
  `Origin` vindo de outra página (`<img>`, link) abre um handshake de polling. A página de fora não consegue ler a
  resposta (é um pedido sem CORS), então não pega o identificador da conexão; WebSocket e pedidos com CORS desses
  navegadores levam `Origin` e seguem a lista.
- Se um proxy na frente apagar `Sec-Fetch-Site`, o 1º GET do polling cai na linha "sem Origin e sem Sec-Fetch-Site"
  (entra, como era antes desta rodada). O WebSocket do jogo leva `Origin` e não muda.

Testes: `server/socketOrigin.test.ts`, `server/socketOrigem.mysql.test.ts` e, no navegador,
`scripts/e2e-origem-websocket-rodada4.mts` (Chromium atrás de proxy reverso, cinco configurações da lista) e
`scripts/e2e-origem-websocket-rodada5.mts` (origem efetiva: domínio alternativo, lista de outro domínio, protocolo
e porta divergentes, proxy com e sem a confiança, acesso direto). Cabeçalhos fisicamente repetidos, escritos linha a
linha num soquete TCP, estão no bloco "fechamento (P3-041-08)" de `server/socketOrigem.mysql.test.ts`.
