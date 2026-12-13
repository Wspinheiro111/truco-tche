# Truco Meu Galo

Jogo de **Truco Gaúcho** com partidas contra IA, multiplayer em tempo real, salas privadas, torneios, perfil de jogador, notificações PWA e mesas presenciais por QR Code.

> O projeto mantém a identidade cultural gaúcha nas regras, na nomenclatura das cartas e nos certificados de torneio.

## Sumário

- [Visão geral](#visão-geral)
- [Regras do jogo](#regras-do-jogo)
- [Modos de partida](#modos-de-partida)
- [Funcionalidades](#funcionalidades)
- [Arquitetura](#arquitetura)
- [Requisitos](#requisitos)
- [Configuração](#configuração)
- [Executar em desenvolvimento](#executar-em-desenvolvimento)
- [Testes e build](#testes-e-build)
- [Estrutura do projeto](#estrutura-do-projeto)
- [Multiplayer e recuperação](#multiplayer-e-recuperação)
- [PWA e notificações](#pwa-e-notificações)
- [Segurança](#segurança)
- [Contribuição](#contribuição)
- [Licença](#licença)

## Visão geral

O Truco Meu Galo possui um motor de regras compartilhado entre servidor e cliente. O servidor é autoritativo: jogadas, pedidos, pontuação e transições de fase são validados no backend antes de o novo estado ser transmitido aos jogadores.

O projeto foi estruturado para funcionar em infraestrutura stateless/autoscale. O estado necessário para recuperar uma partida é persistido no banco, enquanto o Socket.IO é usado para comunicação em tempo real entre as sessões conectadas.

## Regras do jogo

### Baralho e força das cartas

O jogo usa um baralho de 40 cartas com os seguintes valores numéricos:

- **1, 2, 3, 4, 5, 6, 7, 10, 11 e 12** de cada naipe.
- Os naipes são **Ouros, Bastos, Espadas e Copas**.
- Cartas 8 e 9 não fazem parte do baralho.
- A força é determinada pela hierarquia gaúcha implementada no motor.

A ordem de força usada pelo motor, da mais forte para a mais fraca, é:

1. 1 de Espadas
2. 1 de Bastos
3. 7 de Espadas
4. 7 de Ouros
5. 3
6. 2
7. 1 restante
8. 12
9. 11
10. 10
11. 7 restante
12. 6
13. 5
14. 4

As cartas viradas e os valores de manilha são mantidos no estado da mão para que a mesa possa exibir as informações necessárias durante a partida.

### Mão, rodadas e pontuação

- Cada jogador recebe **3 cartas**.
- Uma mão é disputada em até **3 rodadas**.
- Cada jogador joga uma carta por rodada, respeitando a vez indicada pelo servidor.
- A rodada é vencida pela carta de maior força.
- Se houver empate, a rodada é registrada como parda.
- O vencedor da primeira rodada normalmente conduz a próxima; em caso de parda, a vez retorna ao **mano da mão**.
- Quem vencer 2 rodadas vence a mão.
- Se as 3 rodadas terminarem empatadas, o **mano** vence a mão.
- Após uma mão concluída, o próximo mano é alternado.

No modo 1x1, a partida termina quando um jogador alcança **12 pontos**. A pontuação da mão depende do nível de Truco aceito.

### Truco

O pedido de Truco aumenta o valor da mão. Os níveis disponíveis são:

| Nível | Nome | Valor da mão |
|---|---|---:|
| 1 | Normal | 1 ponto |
| 2 | Truco | 2 pontos |
| 3 | Retruco | 3 pontos |
| 4 | Vale Quatro | 4 pontos |

Regras principais:

- O jogador só pode pedir quando for sua vez.
- O adversário pode aceitar ou recusar.
- Ao recusar, o desafiador recebe a pontuação correspondente à recusa, em vez do valor cheio do nível solicitado.
- Um jogador não pode aumentar o próprio Truco consecutivamente.
- O servidor bloqueia pedidos inválidos, fora da vez ou acima de Vale Quatro.

### Envido

O Envido é calculado a partir dos valores de Envido das cartas:

- Cartas 10, 11 e 12 valem **0** para Envido.
- Cartas de 1 a 7 mantêm seu valor numérico.
- Duas cartas do mesmo naipe somam **20 + os valores das duas cartas**.
- Se não houver duas cartas do mesmo naipe, vale a maior carta individual.
- O motor também calcula quando o jogador possui Flor.

Os pedidos disponíveis incluem:

- Envido
- Envido de resposta
- Real Envido
- Falta Envido

O Envido deve ser chamado antes que a primeira carta da mão seja jogada. Depois que qualquer jogador jogar sua primeira carta, o motor bloqueia novos pedidos de Envido. A pontuação é comparada entre os jogadores e, em caso de empate, o mano leva a disputa. Se o pedido for recusado, são aplicados os pontos de recusa previstos pela cadeia de pedidos.

### Flor

- Flor ocorre quando as 3 cartas do jogador são do mesmo naipe.
- A pontuação base é **20 + os valores das três cartas**.
- O pedido de Flor deve acontecer antes da primeira carta da mão ser jogada.
- A cadeia permite Flor, Contra-Flor e Contra-Flor ao Resto.
- O jogador sem Flor não pode responder como se tivesse Flor.
- Em caso de empate, o mano vence a disputa.

### Tempo de jogada

Cada turno possui um limite padrão de **30 segundos**. O estado registra quando o turno começou e o servidor rejeita uma jogada expirada. Isso evita que uma partida fique travada indefinidamente por um jogador ausente.

## Modos de partida

### Mano a mano — 1x1

- Dois jogadores, um contra o outro.
- Alvo padrão: 12 pontos.
- Cada jogador recebe uma mão privada de 3 cartas.
- É o modo principal para partidas rápidas e torneios eliminatórios.

### Duplas — 2x2

- Quatro jogadores divididos em duas equipes.
- Os assentos alternam entre as equipes A e B.
- Cada participante recebe sua própria mão privada.
- A mão possui quatro cartas na mesa, uma por jogador, antes da resolução da rodada.
- Alvo padrão: 24 pontos.
- Envido e Flor consideram o melhor resultado disponível dentro da equipe.

### Trios — 3x3

- Seis jogadores divididos em duas equipes de três.
- Os assentos alternam entre as equipes A e B.
- Cada participante recebe sua própria mão privada.
- A rodada é resolvida depois que os seis jogadores jogam uma carta.
- Alvo padrão: 24 pontos.
- Envido e Flor são resolvidos usando o melhor resultado da equipe.

## Funcionalidades

- Partidas offline contra IA.
- Multiplayer em tempo real com Socket.IO.
- Lobby de salas ativas com filtros.
- Salas privadas e convites entre amigos.
- Lista de amigos e convites diretos.
- Contador de jogadores online.
- Presença na mesa: online, reconectando e desconectado.
- Reconexão com recuperação do estado atual da partida.
- Torneios 1x1 com número par de vagas, sorteio e chave eliminatória.
- Início manual do torneio pelo organizador.
- Edição e cancelamento antes do sorteio.
- Duplicação de torneios encerrados com pré-visualização.
- Prêmio e horário configuráveis pelo organizador.
- Página pública da chave e do progresso do torneio.
- Certificado PDF gauchesco para o campeão.
- Perfil com estatísticas, histórico e títulos conquistados.
- PWA instalável em dispositivos compatíveis.
- Web Push para lembretes de torneios.
- Central de notificações no aplicativo.
- Mesas presenciais 1x1, 2x2 e 3x3 por QR Code.
- Cartas carregadas sob demanda a partir de armazenamento externo, com cache local.

## Arquitetura

| Camada | Tecnologias |
|---|---|
| Frontend | React 19, Vite, Tailwind CSS 4, Lucide |
| Backend | Node.js, Express, tRPC 11 |
| Tempo real | Socket.IO |
| Banco | MySQL/TiDB com Drizzle ORM |
| Autenticação | Sessão/JWT via cookies e OAuth Manus |
| Armazenamento | Storage compatível com S3 |
| PDF | pdf-lib |
| PWA | Web App Manifest, Service Worker e Web Push |
| Testes | Vitest e smokes de multiplayer |

O motor de regras fica em `shared/` para permitir validação consistente no servidor e no cliente:

- `shared/gameEngine.ts`: regras do modo 1x1.
- `shared/teamGameEngine.ts`: regras de duplas e trios.

## Requisitos

- Node.js 20 ou superior.
- pnpm 10 ou superior.
- MySQL ou TiDB acessível pela aplicação.
- Credenciais das integrações Manus quando o ambiente exigir autenticação, armazenamento ou notificações.
- Para Web Push em produção: chaves VAPID configuradas.

## Configuração

1. Clone o repositório:

   ```bash
   git clone https://github.com/Wspinheiro111/truco-tche.git truco-meu-galo
   cd truco-meu-galo
   ```

2. Instale as dependências:

   ```bash
   pnpm install
   ```

3. Crie um arquivo `.env` na raiz. O arquivo não deve ser commitado:

   ```env
   NODE_ENV=development
   PORT=3000

   # Banco MySQL/TiDB
   DATABASE_URL=mysql://usuario:senha@localhost:3306/truco_meu_galo

   # Sessão e autenticação
   JWT_SECRET=troque-por-um-segredo-longo-e-aleatorio

   # OAuth/Manus, quando usado pelo ambiente
   VITE_APP_ID=
   OAUTH_SERVER_URL=
   OWNER_OPEN_ID=

   # APIs internas Manus, quando usadas pelo ambiente
   BUILT_IN_FORGE_API_URL=
   BUILT_IN_FORGE_API_KEY=

   # Web Push, quando habilitado
   VAPID_PUBLIC_KEY=
   VAPID_PRIVATE_KEY=
   VAPID_SUBJECT=mailto:seu-email@example.com
   ```

   O mínimo necessário para comandos de banco é `DATABASE_URL`. Para executar o servidor local com autenticação, configure também `JWT_SECRET` e as variáveis do ambiente Manus utilizadas pelo projeto.

4. Gere e aplique o schema do banco:

   ```bash
   pnpm db:push
   ```

   Esse script executa `drizzle-kit generate` e `drizzle-kit migrate`.

### Acesso com e-mail e senha

O cadastro no jogo usa e-mail e senha (o cadastro com PIN de seis dígitos foi removido). Depois do cadastro o jogador recebe um link para confirmar o e-mail (vale 24 horas) e, ao confirmar, um e-mail de boas-vindas. O e-mail só conta como confirmado por esse link, para todo tipo de conta: entrar pelo Google não confirma o e-mail, porque o login da Manus não informa se o provedor o conferiu.

"Esqueci minha senha" grava o pedido no banco (tabela `passwordResetJobs`) e responde na hora, igual para qualquer e-mail. Depois, qualquer instância pega o pedido, procura a conta e manda o link pelo Resend; se o servidor cai no meio, o pedido é retomado; se o Resend falha, há até 5 tentativas com espera crescente (30 s, 2 min, 10 min, 30 min). Antes de cada tentativa, numa transação com a conta travada, o servidor confere o estado do link do pedido: se ele ainda vale por mais de 2 minutos, a tentativa reenvia o mesmo link (mesma chave de idempotência, então não sai e-mail repetido); se venceu sem uso, sai uma geração nova do link, com chave nova; se já foi usado, foi trocado por um pedido mais novo, ou a conta mudou de e-mail ou de login, o pedido termina sem enviar nada e sem mexer no link mais novo. O destinatário é o e-mail lido da conta travada, o mesmo gravado no link. Quando o pedido termina, o e-mail é apagado da linha. O link vale 15 minutos, só o SHA-256 dele fica no banco, pedir um link novo invalida o anterior, e ele só vale enquanto a conta tiver o mesmo e-mail e o mesmo openId de quando foi emitido. Quem só entrava pelo Google recebe o mesmo link para criar a primeira senha.

Trocar a senha encerra as sessões nos outros aparelhos, inclusive as conexões em tempo real. Na tela da conta, "Sair de todos os aparelhos" encerra todas as sessões, inclusive a atual. Na instância que recebeu o pedido os sockets saem das salas e caem na hora. Nas outras, a versão da sessão é lida do banco a cada evento, sem cache: o primeiro evento depois da revogação já é recusado (`session_revoked`). Um socket parado, que só recebe transmissões, cai na varredura feita a cada 2 segundos; até lá ele ainda pode receber transmissões da sala. Se o banco não responde, o evento é recusado (`session_unverifiable`) em vez de passar sem conferir. Um evento que já tinha começado antes da revogação termina. Ao cortar, o socket sai de todas as salas, inclusive a sala própria, para que nem transmissões nem mensagens privadas cheguem depois do aviso. Se o banco fica fora por mais de 6 segundos seguidos, a varredura corta todos os sockets logados (`session_unverifiable`); o jogador entra de novo quando o banco volta.

Vincular ou desvincular o Google e trocar o e-mail pelo login externo também sobem a versão da sessão: os cookies de antes deixam de valer, mesmo que o openId original volte depois (local → Google → local), e os sockets daquela conta são cortados. O aparelho que pediu recebe na hora um cookie novo.

Contas do tempo do PIN: nenhuma senha ou PIN é apagado pela migração. Quem entra com o PIN antigo não abre sessão: o PIN vale uma vez como prova, e a tela pede na hora uma senha nova (com pelo menos 8 caracteres), sem depender de e-mail. Depois disso o PIN deixa de valer. Senhas fortes continuam como estão. Aplique a `0026` e a `0027` antes de publicar o código desta versão.

Limites de tentativas (valores em `server/authRateLimit.ts`):

| Limite | Valor |
|---|---|
| Senhas erradas para o mesmo e-mail, com ou sem conta | 5 em 15 minutos |
| Senhas erradas a partir do mesmo IP | 20 em 15 minutos |
| Cadastros a partir do mesmo IP | 30 por hora |
| Pedidos de nova senha a partir do mesmo IP | 10 em 15 minutos |
| Pedidos de nova senha para o mesmo e-mail | 3 por hora |
| Reenvios da confirmação pela mesma conta | 3 em 15 minutos |
| Links de e-mail abertos a partir do mesmo IP | 30 em 15 minutos |

Cada tentativa é reservada antes da conferência da senha, numa transação no banco (tabela `authRateLimits`), então os limites valem para todas as instâncias e pedidos simultâneos não passam juntos. A tabela guarda só o SHA-256 do IP ou do e-mail. Cada reserva lembra a janela em que foi contada: o login certo devolve só as próprias reservas, e só naquela janela. Nada zera o contador, nem o login certo nem a senha nova, para não apagar tentativas de outros pedidos em andamento. Em produção, se o contador do banco não responde, o pedido é recusado com "tente de novo em instantes"; fora da produção, vale um contador em memória. O login responde igual para e-mail com ou sem conta, e o pedido de nova senha responde antes de procurar a conta, sem esperar o Resend.

Vincular o Google: só o dono, logado na conta local e com o e-mail já confirmado, aperta "Vincular com Google" na tela da conta. O servidor grava o pedido num cookie assinado de 10 minutos, preso à conta e à versão da sessão. Na volta do Google, o vínculo só acontece se o pedido bate com a sessão aberta no mesmo navegador, se o pedido foi feito para esta mesma ida ao Google (o nonce do `state`), se o provedor é mesmo o Google e se o Google tem o mesmo e-mail; tudo é conferido de novo dentro da transação, com a conta travada. A conta continua a mesma (id, Pilas, partidas e histórico), a senha continua valendo e os links pendentes deixam de valer. Sem esse pedido, quem volta do Google com o e-mail de uma conta local não é ligado nem entra: a tela pede para entrar com a senha e vincular pela conta. Desvincular volta ao login local e também invalida os links pendentes.

Toda ida ao login externo (entrar ou vincular) leva um nonce de uso único. O `state` continua sendo o endereço de retorno em Base64, como o portal da Manus espera, com o nonce num fragmento (`#tt=...`) que o servidor tira antes de trocar o código. O mesmo nonce fica num cookie assinado de 10 minutos (`tt_oauth_state`). Na volta, o servidor recusa, antes de trocar o código, se o cookie falta, venceu ou não bate com o `state` (login CSRF), se o nonce já foi usado em qualquer instância (registro no banco, na tabela `authRateLimits`), ou se o endereço de retorno não é um endereço confiável. Um login recusado volta para `/?conta=login-expirado`.

O endereço de retorno só é aceito quando a origem está na configuração do servidor:

| Variável | Para quê |
|---|---|
| `PUBLIC_APP_URL` | Também conta como origem confiável do login externo. |
| `OAUTH_ALLOWED_ORIGINS` | Outras origens de onde se pode entrar, separadas por vírgula, só `https://dominio` (por exemplo `https://novotrucotche.manus.space,https://trucomeugalo.com.br`). |

Quando `PUBLIC_APP_URL` está **ausente ou inválida** (http, com caminho, consulta, usuário ou senha), vale o endereço padrão `https://www.trucomeugalo.com.br`, com aviso no log no caso de valor inválido. Esse padrão é usado nos links dos e-mails e é a única origem confiável que não vem de `OAUTH_ALLOWED_ORIGINS`: o endereço da Manus e o domínio sem `www` só continuam aceitos se estiverem nessa lista.

Fora da produção, `http://localhost` em qualquer porta também é aceito. Em produção, cada domínio de onde os jogadores entram precisa estar numa das duas variáveis; sem isso, o botão de entrar recusa o pedido.

#### Publicação no domínio próprio (obrigatório configurar as três juntas)

Antes de publicar a versão que usa `https://www.trucomeugalo.com.br` como padrão, e só depois que o domínio abrir com HTTPS válido na Manus, configure **as três** variáveis no mesmo passo:

```
PUBLIC_APP_URL=https://www.trucomeugalo.com.br
OAUTH_ALLOWED_ORIGINS=https://novotrucotche.manus.space,https://trucomeugalo.com.br
SOCKET_ALLOWED_ORIGINS=https://novotrucotche.manus.space,https://www.trucomeugalo.com.br,https://trucomeugalo.com.br
```

São independentes: `PUBLIC_APP_URL` e `OAUTH_ALLOWED_ORIGINS` decidem os links dos e-mails e de onde o login Google é aceito; `SOCKET_ALLOWED_ORIGINS` decide quais endereços abrem o jogo online (ver [SOCKET-ORIGENS.md](SOCKET-ORIGENS.md)). Faltando a última, o site abre e o login funciona, mas as partidas online não conectam naquele endereço. `SOCKET_TRUST_FORWARDED_HEADERS` continua ausente. `EMAIL_FROM` com o domínio novo só depois de o domínio aparecer como verificado no Resend (SPF e DKIM).

Os e-mails saem pelo [Resend](https://resend.com). Variáveis:

| Variável | Para quê |
|---|---|
| `RESEND_API_KEY` | Chave da API do Resend. |
| `EMAIL_FROM` | Remetente, por exemplo `Truco Meu Galo <nao-responda@trucomeugalo.com.br>`. O domínio precisa estar verificado no Resend. |
| `EMAIL_REPLY_TO` | Opcional: endereço que recebe as respostas. |
| `PUBLIC_APP_URL` | Endereço público do jogo, usado nos links dos e-mails. Só `https://dominio`, sem caminho; ausente ou inválida (ignorada com aviso no log), vale `https://www.trucomeugalo.com.br`. |
| `RESEND_API_URL` | Só para testes automáticos (Resend falso). Ignorada quando `NODE_ENV=production`. |
| `TRUSTED_PROXY_HOPS` | Opcional (padrão `1`): quantos proxies acrescentam o `X-Forwarded-For` na frente do servidor. Use `0` sem proxy. |

Sem `RESEND_API_KEY` ou `EMAIL_FROM` o servidor avisa no log ao subir, o cadastro funciona e avisa que a confirmação não saiu, e "Esqueci minha senha" explica que o envio de e-mails não está ativo. Em desenvolvimento, sem chave, os links aparecem no log local do servidor.

## Executar em desenvolvimento

Inicie o servidor de desenvolvimento:

```bash
pnpm dev
```

O servidor usa a porta `3000` por padrão, ou a porta definida em `PORT`. Abra no navegador:

```text
http://localhost:3000
```

O fluxo básico de teste é:

1. Abrir o jogo em uma aba.
2. Criar ou entrar em uma sala.
3. Abrir a mesma sala em outra aba ou dispositivo.
4. Confirmar que ambos os jogadores aparecem na mesa.
5. Jogar cartas alternadamente.
6. Testar Truco, Envido e Flor dentro das janelas permitidas.
7. Atualizar ou reconectar uma aba para verificar a recuperação do estado.

Para testar o modo presencial, crie uma mesa QR Code, escolha 1x1, 2x2 ou 3x3 e use o convite gerado nos dispositivos dos participantes.

## Testes e build

Executar a suíte automatizada:

```bash
pnpm test
```

Executar a verificação TypeScript:

```bash
pnpm check
```

Gerar a versão de produção:

```bash
pnpm build
```

Iniciar a versão compilada:

```bash
pnpm start
```

A build gera os arquivos frontend em `dist/public` e o bundle do servidor em `dist`.

### Partidas completas de duplas e trios

Execute os testes com a aplicação rodando em um ambiente de teste e um banco descartável. Cada execução cadastra jogadores e cria mesas. Configure `VITE_APP_ID` e `JWT_SECRET` antes de iniciar o servidor para autenticar as sessões.

O teste de servidor joga por Socket.IO, reconecta o quarto ou sexto jogador após a primeira vaza e confere se todos os participantes recebem o mesmo resultado aos 24 pontos.

```bash
BASE_URL=http://localhost:3000 node scripts/smoke-in-person-teams.mjs --full-match
```

O teste de interface usa sessões Chromium independentes em tamanho de celular. Os jogadores copiam e colam o convite da Mesa Presencial. Após a primeira carta, o último jogador recarrega a página. O teste exige a recuperação da mão, do turno e do placar antes de continuar até o resultado final.

```bash
python -m pip install playwright
playwright install chromium
BASE_URL=http://localhost:3000 python scripts/e2e-team-browser.py
```

O teste de duplas e trios também pede Truco no meio da segunda vaza e corre, para conferir que a mesa volta à última vaza concluída com a carta vencedora em destaque. Parte das cartas é jogada com Tab, Enter e Espaço.

O teste de acesso confere cadastro com senha, saída, senha errada, login, a recusa do cadastro antigo com PIN, a autorização e a retirada do WhatsApp, a partida contra o Gauchão e uma partida online 1×1 com reconexão, recusa de Truco e placar final:

```bash
BASE_URL=http://localhost:3000 python scripts/e2e-acesso-1v1.py
```

O teste da conta confere a confirmação de e-mail, o reenvio, as boas-vindas, a nova senha pelo e-mail, "Sair de todos os aparelhos", os limites e, com `MYSQL_E2E_URL` apontando para o MySQL local, a troca do PIN antigo. Ele sobe um Resend falso na porta 4010; suba o servidor apontando para ele:

```bash
RESEND_API_KEY=re_teste EMAIL_FROM="Truco Meu Galo <nao-responda@trucomeugalo.com.br>" \
RESEND_API_URL=http://127.0.0.1:4010/emails PUBLIC_APP_URL=http://localhost:3000 pnpm dev
BASE_URL=http://localhost:3000 python scripts/e2e-conta-email.py
```

Para usar um Chromium já instalado, defina `CHROMIUM_PATH` com o caminho do executável.

O teste de sessões com duas instâncias sobe dois servidores no mesmo banco (portas 3001 e 3002, as duas com `RESEND_API_URL=http://127.0.0.1:4010/emails`) e confere "Sair de todos" e a nova senha:

```bash
HOST_URL=http://localhost:3001 GUEST_URL=http://localhost:3002 node scripts/e2e-sessoes-duas-instancias.mjs
```

As suítes de conta com MySQL real (`server/*.mysql.test.ts`) rodam só com `MYSQL_IT_DATABASE_URL` apontando para um MySQL local já migrado. Elas compartilham o banco e contam linhas, então rode-as uma de cada vez, com `--no-file-parallelism`:

```bash
MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco pnpm vitest run --no-file-parallelism server/*.mysql.test.ts
```

Cada suíte guarda os ids exatos do que criou (jogadores, pedidos de nova senha, links, limites) e, no fim, apaga só esses ids; nada de outra suíte ou de outra execução é tocado.

O campeonato completo no navegador (quatro jogadores, cadastro, inscrição pela lista, sorteio, semifinais, final, aviso do campeão e chave pública):

```bash
BASE_URL=http://localhost:3001 python scripts/e2e-campeonato-completo.py
```

Com `SECOND_URL`, os jogadores 3 e 4 entram pela segunda instância. O teste lista no fim os defeitos conhecidos do campeonato que ele contorna (a tela de resultado da partida e a entrada do convidado na final); com `STRICT=1`, ele falha se algum aparecer.

## Estrutura do projeto

```text
client/
  index.html                 Shell HTML mínimo do Vite
  src/
    App.tsx                  Entrada principal do aplicativo
    game/                    Bootstrap, socket, cartas e runtime do jogo
    components/              Componentes reutilizáveis e UI
    pages/                   Páginas de perfil, torneio e administração
    lib/trpc.ts              Cliente tRPC

server/
  _core/                     Inicialização, autenticação e infraestrutura
  db.ts                      Acesso persistente ao banco
  routers.ts                 Procedimentos tRPC
  socketServer.ts             Eventos e salas Socket.IO

shared/
  gameEngine.ts              Motor 1x1
  teamGameEngine.ts          Motor 2x2 e 3x3
  types.ts                   Tipos compartilhados

drizzle/
  schema.ts                  Schema Drizzle
  migrations/                Migrações geradas

scripts/                     Smokes e utilitários de validação
```

## Multiplayer e recuperação

O Socket.IO usa o caminho `/api/socketio`. O servidor valida a identidade do jogador antes de aceitar eventos da sala e impede que uma sessão troque indevidamente de jogador ou de sala.

Para suportar execução em múltiplas instâncias:

- O banco é a fonte persistente para salas, torneios e snapshots relevantes.
- Eventos de atualização podem invalidar o lobby para que os clientes consultem o estado persistido.
- O estado atual é reenviado na reconexão.
- Marcadores persistentes de presença e reconexão evitam que uma instância trate um jogador como definitivamente desconectado enquanto outra ainda o possui conectado.
- O código não depende de memória local como única fonte de verdade.

## PWA e notificações

Em um navegador compatível, o aplicativo pode ser instalado como PWA. Depois de conceder permissão, o dispositivo pode receber lembretes de torneios, incluindo avisos próximos ao horário de início.

O usuário controla a permissão de notificações no próprio dispositivo. A entrega depende do suporte do navegador, da conexão e da configuração de Web Push do ambiente.

## Segurança

- Nunca publique `.env`, tokens, senhas ou chaves privadas.
- Use um `JWT_SECRET` forte e exclusivo por ambiente.
- Mantenha o banco protegido por credenciais com o menor privilégio necessário.
- As jogadas devem ser validadas pelo servidor; o cliente não é uma fonte confiável.
- Webhooks e integrações externas devem usar seus segredos próprios e validação de assinatura quando habilitados.
- O repositório é público para consulta do código, mas segredos de infraestrutura continuam fora do Git.

## Contribuição

1. Crie uma branch curta a partir de `main`:

   ```bash
   git checkout -b feature/minha-melhoria
   ```

2. Faça uma alteração focada.
3. Execute `pnpm check` e `pnpm test`.
4. Verifique se nenhum segredo ou arquivo `.env` foi incluído.
5. Abra um pull request descrevendo o problema, a solução e os testes executados.

## Licença

Este projeto está distribuído sob a licença **MIT**. Consulte o arquivo `package.json` e os avisos de terceiros para obter informações adicionais sobre dependências.

### Chat, privacidade e WhatsApp

A publicação desta versão exige a migração `0025_chat_e_ofertas_whatsapp.sql`. Configure `LEGAL_CONTROLLER_NAME` com o nome do responsável pelo tratamento de dados e `LEGAL_CONTACT_EMAIL` com o endereço oficial para solicitações de privacidade antes de publicar. A página **Termos de Uso e Privacidade** fica disponível pelo último botão do painel "Mais do Pago" da tela de início e por `/?termos=1`.

A autorização de WhatsApp é opcional e reúne comunicados, convites para campeonatos e ofertas. O jogo registra a versão do texto, o número autorizado e as datas de autorização ou revogação. Qualquer integração de envio deve consultar apenas autorizações ativas e respeitar as revogações. Esta versão registra a escolha no jogo. O envio depende do provedor que for usado para campanhas.

O chat é acessível aos participantes da mesa. O filtro bloqueia termos ofensivos conhecidos e publica um aviso sem registrar o texto bloqueado. A conversa fica disponível por até 24 horas.
