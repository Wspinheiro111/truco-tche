# Quem abre o socket do jogo (`/api/socketio`)

Regra em `server/socketOrigin.ts`, usada no handshake do Socket.IO (WebSocket e polling) e no CORS do polling.
Ela decide só **quem pode abrir a conexão**. Entrar como jogador continua exigindo a sessão (evento `auth`).

## A lista `SOCKET_ALLOWED_ORIGINS`

Origens separadas por vírgula (espaços em volta podem). Em produção ela é obrigatória para navegador:
`SOCKET_ALLOWED_ORIGINS=https://novotrucotche.manus.space`.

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
| Navegador sem `Origin`, `Sec-Fetch-Site: same-origin` (1º GET do polling na página do jogo) | entra | recusado | entra |
| Navegador sem `Origin`, `Sec-Fetch-Site` `cross-site`, `same-site` ou `none` (`<img>`/`<script>` de outro site, link de outro site, endereço digitado) | recusado | recusado | recusado |
| Sem `Origin` e sem `Sec-Fetch-Site` (app, script, servidor, testes; navegador antigo sem Sec-Fetch-Site) | entra | entra | entra |

Host e X-Forwarded-Host nunca liberam nada em produção. `Sec-Fetch-Site` e `Origin` são escritos pelo navegador:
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
`scripts/e2e-origem-websocket-rodada4.mts` (Chromium atrás de proxy reverso, cinco configurações da lista).
