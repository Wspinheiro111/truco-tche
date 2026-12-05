# Firefox e Safari na rodada 4 (P3-20-08, portão P12)

A reauditoria pediu Firefox e Safari "quando existir ambiente" e, se não existir, que a impossibilidade seja dita. Na
rodada 3 a conclusão foi que o ambiente não tinha nenhum dos dois. Desta vez foi **procurado** um caminho, e ele existe
em parte. Este arquivo diz o que foi tentado, o que rodou, o que deu e o que **continua sem validação**.

## O que foi tentado (`sondagem.log`)

| Tentativa | Resultado |
|---|---|
| Firefox do CDN do Playwright (`playwright.azureedge.net`, `cdn.playwright.dev`, `playwright.download.prss.microsoft.com`) | bloqueado pelo proxy (sem resposta) |
| `download.mozilla.org`, `ftp.mozilla.org`, `deb.debian.org` | bloqueados |
| `github.com/mozilla/geckodriver` | 403 |
| PPA `mozillateam` (Firefox de verdade em .deb para Ubuntu) | bloqueado |
| `apt` do Ubuntu 24.04 (`archive.ubuntu.com`, `security.ubuntu.com` respondem 200) | o pacote `firefox` do Ubuntu é um atalho para o snap, e não há `snap` na máquina |
| `storage.googleapis.com/chrome-for-testing-public` | 403 |
| **`mcr.microsoft.com` (registro de imagens da Microsoft)** | **200: alcançável** |
| `registry-1.docker.io`, `pypi.org`, `registry.npmjs.org`, `conda.anaconda.org` | alcançáveis |

O caminho que funcionou: a imagem oficial **`mcr.microsoft.com/playwright/python:v1.65.3-noble`** (digest
`sha256:480ed4660a817474a498c4d4f8cd58871a6d4354e57aa048d8ed53c3f2cc17f6`, `imagem-digest.txt`), que traz os navegadores
do Playwright 1.65: **Firefox build 1572 (informa Firefox 159.0)**, **WebKit build 2388 (informa WebKit 27.2, com
identificação de Safari no macOS)** e Chromium 1255. O pacote Python do Playwright 1.65.3 foi baixado no PyPI e
instalado dentro do contêiner sem rede (`no-container.sh`); o contêiner usa a rede da máquina para falar com o servidor
local. As ferramentas de navegador da Home (todas em `../ferramentas/`) rodam lá sem mudança de lógica.

## O que são esses navegadores, e o que não são

- **Firefox**: é o Firefox de verdade, mas é a compilação do Playwright (com o protocolo de teste dele embutido), não o
  Firefox que o jogador instala. O motor de página (Gecko) é o mesmo.
- **WebKit**: é o motor do Safari, compilado pelo Playwright para Linux. **Não é o Safari.** Não tem a interface da
  Apple, nem a barra de endereços que encolhe no iPhone, nem as áreas seguras do iPhone, nem o armazenamento do modo
  privado, nem o teclado do iOS. Teste em WebKit pega o que é do motor (layout, CSS, foco), não o que é do Safari.

## O que rodou e o que deu (build integrado, `c3e81ec`)

**Tab, Shift+Tab e layout da Home** (`../ferramentas/teclado-playwright.py`, porta do roteiro WebKitGTK da rodada 2):
visitante sem e com histórico em 9 larguras (320, 390, 768, 1023, 1024, 1366, 1920, de novo 390 e 1366), mesmos
critérios da rodada 2 (ordem por grupo, cobertura, sentido da leitura, contorno de foco, nada escondido pela barra,
Shift+Tab inverso do Tab) mais rolagem horizontal, itens que passam da borda e texto cortado.

| Navegador | Combinações | Com problema |
|---|---|---|
| Firefox 159 (`firefox-int.json`) | 18 | 0 |
| WebKit 27.2 (`webkit-int.json`) | 18 | 0 |

Um achado que **não** é da Home nova: no Firefox, a área rolável `#home` vira uma parada de Tab quando a tela rola
(1 parada, nas larguras em que ela rola). A primeira rodada do roteiro contou isso como defeito (12 das 18 combinações,
`ordem por grupo`, `cobertura 29 de 28`, `escondido pela barra`, todos derivados dessa parada extra). Foi medido na
**`main`** com o roteiro `../ferramentas/foco-do-rolavel.py`: a Home antiga também recebe esse foco no Firefox
(`foco-rolavel-firefox-main.json` contra `foco-rolavel-firefox-int.json`). É comportamento do Firefox com áreas
roláveis, igual nos dois lados; o roteiro passou a contar essa parada à parte (`paradasNoRolavel`) em vez de a tratar
como parada da Home, e o JSON guarda o número. Se isso é um incômodo de acessibilidade para quem usa teclado no Firefox
(foco que cai no contêiner antes do primeiro botão), é decisão de produto separada e **já existia**; não foi mexido.

**Atalhos da Home, função por função** (`../ferramentas/atalhos-da-home.py` com `BROWSER=firefox|webkit`, build
integrado, visitante e jogador, celular e computador; detalhes em `../atalhos/README.md`): contra o resultado do
Chromium, **Firefox 159: 90 de 90 pares com o mesmo destino, foco igual; WebKit 27.2: 90 de 90, foco igual**. No WebKit
o roteiro não manda `X-Forwarded-Proto: https` porque esse WebKit não guarda cookie `Secure` em `http://localhost` (a
primeira tentativa falhou por isso: cadastro feito, socket sem cookie; log em
`../atalhos/tentativa-webkit-1-cookie-secure/`). Em produção o site é https e o cookie é `Secure`; esse caminho
(cookie `Secure` em https no Safari) **não foi exercitado**.

Capturas de tela em `capturas/` (390×844 e 1366×768, visitante com histórico). O cartão "Primeira Vitória" sobre o
cabeçalho aparece nas duas e **vem do perfil que o roteiro injeta** (`truco_P5` com 23 vitórias, sem as conquistas já
marcadas), não de um defeito de layout.

## O que continua sem validação (declarado, não aprovado)

- **Safari de verdade**, no macOS e principalmente no iPhone: não existe nesta máquina, nem nenhum meio de alcançar um.
  Fica sem validação: barra de endereços dinâmica (`dvh`, `svh`), áreas seguras, teclado do iOS empurrando a tela,
  `100vh` do iOS, modo privado (o `armazenamento-real.cjs` exercita armazenamento vazio, com lixo e com o perfil
  completo, em Chromium; o comportamento do modo privado do Safari em si não foi exercitado), rolagem com inércia,
  toque de verdade.
- **Firefox estável do jogador** (não a compilação do Playwright) e Firefox em Android: não testados.
- **Teste online 1×1 em Firefox e WebKit**: o roteiro `e2e-acesso-1v1.py` e o monitor foram escritos e medidos em
  Chromium; a estabilidade do online nesses motores **não foi medida**.
- Nenhum teste em tela de toque real; só emulação de toque do Playwright.
