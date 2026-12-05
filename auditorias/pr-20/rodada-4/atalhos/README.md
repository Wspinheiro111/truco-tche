# P7: atalhos da Home, função por função

`ferramentas/atalhos-da-home.py` clica em cada `onclick` distinto de `#home` (25 funções) como visitante e como jogador
com conta, em celular (393×852, menu embaixo) e computador (1280×800), uma página nova por clique, e anota o destino:
tela ativa, modais abertos, painéis `*-overlay` (como o de ajustes), preferências gravadas (tema, idioma) e `lang`.
`ferramentas/compara-atalhos.py` compara dois resultados função por função.

## Resultado final (`comparacao-main-integrado.md`)

**`main` 78f16dc × integrado c3e81ec: 90 pares função×execução clicados, 90 com o mesmo destino, 0 com destino
diferente.** 10 pares não foram clicados, dos dois lados e pelo mesmo motivo (o elemento fica invisível naquele estado:
atalho de admin para quem não é admin, e as variantes entrar/cadastrar/conta que dependem de haver conta). Nenhuma função
existe só em um lado. O foco depois do clique é diferente em 6 pares (`main`: `BODY`; integrado: `BUTTON`): a Home nova
usa `<button>` onde a antiga usava `<div onclick>`, então o clique deixa o foco no botão. Isso não é destino e fica
dito à parte.

O mesmo roteiro no build integrado em **Firefox 159** (`comparacao-int-chromium-firefox.md`) e **WebKit 27.2**
(`comparacao-int-chromium-webkit.md`) contra o Chromium: 90 de 90 com o mesmo destino, 0 diferentes, foco igual.
Navegadores: ver `../navegadores/README.md` (WebKit do Playwright não é o Safari).

## O que ficou de fora (declarado)

- O atalho de admin (`show('admin-scr')`) só aparece para admin; o painel é exercitado no P8 (`e2e-telas-v10.py`).
- O roteiro mede *para onde* cada função leva, não o conteúdo da tela de destino (isso é o P8 e a varredura visual).
- As funções que dependem de rede ou de dados (online, amigos, notificações) foram exercitadas como visitante ou como
  jogador recém-cadastrado, sem dados.

## Tentativas que não valeram, mantidas aqui

1. `tentativa-1-limite-de-cadastros/`: o roteiro cadastra uma conta por ação clicada (23 só no jogador/celular, mais as do
   jogador/computador); passando de 30 cadastros pelo mesmo IP em uma hora o servidor recusa (`registerPerIp`). O
   roteiro falhou **dos dois lados**, no mesmo ponto (início do jogador/computador), por limite do próprio servidor,
   não por causa da Home. Correção no
   roteiro: um endereço de cliente por página (`X-Forwarded-For`, o servidor confia nele como atrás do proxy de produção).
2. `tentativa-2-so-tela-e-modais/`: a segunda rodada comparava só tela e modais; `openSettings`, `cycleLang` e
   `toggleTheme` deixavam efeito que isso não enxerga (painel de ajustes, idioma, tema). O roteiro passou a medir
   painéis, preferências e `lang`. Resultado igual (0 diferentes); a rodada final é mais sensível.
3. `tentativa-webkit-1-cookie-secure/`: no WebKit do Playwright o cadastro "funcionava" e o socket recusava ("missing
   JWT cookie"): o servidor marca o cookie como Secure quando recebe `X-Forwarded-Proto: https`, e esse WebKit não guarda
   Secure em `http://localhost`. No WebKit o roteiro agora não manda o cabeçalho (cookie sem Secure). É do roteiro.
