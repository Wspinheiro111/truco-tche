# P3-20-12 — rótulos e atalhos da Home: main × PR #20

Gerado por `ferramentas/matriz.py` (log: `../logs/p3-20-12-matriz.2.log`). **Rótulo** é o texto inteiro do elemento
clicável no markup da Home (`legacyMarkup.ts`, como o `textContent` do navegador, com os filhos), antes de o jogo
preencher números e nomes, mais o `aria-label` quando existe. **Destino** e **estados** são os medidos na rodada 4 por
função (`onclick`), em quatro estados (visitante e jogador com conta, celular e computador), na `main` `78f16dc` e no
integrado `c3e81ec` (`../../rodada-4/atalhos/{main,int}.json`); a Home não mudou desde então (`git diff c3e81ec 517e1f2`
nos arquivos da Home: vazio). Quando uma função tem mais de um elemento, o destino vale para todos (é a mesma função),
mas a visibilidade medida é a do primeiro elemento; a dos outros não foi medida por elemento.

**Nenhum destino mudou** (28 de 28 linhas). Mudaram rótulos em 15 linhas (espaço entre elementos vizinhos não conta).
Eu não decidi nenhuma: 2 já tinham decisão do Will (2026-12-04, "Aprovo as 8"); as outras 13 foram levadas a ele num cartão de decisão e **aprovadas em 2026-12-05 às 17:06Z** ("Aprovo os 13 como estão"). Nada mudou no código por isso: os rótulos aprovados são os que já estavam no PR.

Descarte registrado: a 1ª geração (`../logs/p3-20-12-matriz.log`) lia o texto só até o primeiro fechamento do mesmo
tipo de elemento e cortava os cartões aninhados (ex.: "🌐 Jogar Online" no lugar do texto inteiro); o leitor passou a
ser um analisador de HTML. Causa lida no próprio código.

| # | Função (onclick) | Rótulo na main | Rótulo no PR #20 | Destino na main | Destino no PR #20 | Estados em que aparece (PR #20) | Rótulo mudou |
|---|---|---|---|---|---|---|---|
| 1 | `show('shop-scr');shopTab('pilas',document.querySelector('[onclick*=pilas]'))` | 💰0 | Pilas: 0 | tela shop-scr | tela shop-scr | jogador/celular, jogador/computador, visitante/celular, visitante/computador | sim |
| 2 | `openModal('m-auth');laShowScreen('la-register')` | Criar conta | Criar conta | tela home + modal m-auth | tela home + modal m-auth | visitante/celular, visitante/computador | não |
| 3 | `openModal('m-auth');laShowScreen('la-login')` | Entrar | Entrar | tela home + modal m-auth | tela home + modal m-auth | visitante/celular, visitante/computador | não |
| 4 | `openModal('m-auth');laShowScreen('la-logged')` | 🤠 — Clique para ver perfil ▸ | Nível 1 —Clique para ver perfil ▸ | tela home + modal m-auth | tela home + modal m-auth | jogador/celular, jogador/computador | sim |
| 5 | `openAISelection()` | 🤠 vs Personagens 8 gaudérios gaúchos | + vs Personagens8 gaudérios gaúchos Jogar | tela ai-selection / tela home + modal m-auth | tela ai-selection / tela home + modal m-auth | jogador/celular, jogador/computador, visitante/celular, visitante/computador | sim |
| 6 | `openAISelection()` (elemento 2) | — | Jogar de novo | tela ai-selection / tela home + modal m-auth | tela ai-selection / tela home + modal m-auth | jogador/celular, jogador/computador, visitante/celular, visitante/computador | sim |
| 7 | `openOnlineLobby()` | 🌐 Jogar Online 1v1 · Desafio · Campeonatos 0 online | Online | tela home + modal m-auth / tela online-lobby | tela home + modal m-auth / tela online-lobby | jogador/celular, jogador/computador, visitante/celular, visitante/computador | sim |
| 8 | `openOnlineLobby()` (elemento 2) | Ver todas | + Jogar Online1v1 · Desafio · Campeonatos0 online Jogar | tela home + modal m-auth / tela online-lobby | tela home + modal m-auth / tela online-lobby | jogador/celular, jogador/computador, visitante/celular, visitante/computador | sim |
| 9 | `openOnlineLobby()` (elemento 3) | — | Ver todas | tela home + modal m-auth / tela online-lobby | tela home + modal m-auth / tela online-lobby | jogador/celular, jogador/computador, visitante/celular, visitante/computador | sim |
| 10 | `startTournament()` | 🏆 Torneio dos Piquetes Enfrente todos os gaudérios · Prêmio especial | Prêmio especialTorneio dos PiquetesEnfrente todos os gaudérios Disputar | tela home + modal m-auth / tela tournament-scr | tela home + modal m-auth / tela tournament-scr | jogador/celular, jogador/computador, visitante/celular, visitante/computador | sim |
| 11 | `openLegalScreen()` | Termos e privacidade | 📄Termos e privacidade | tela legal-scr | tela legal-scr | jogador/celular, jogador/computador, visitante/celular, visitante/computador | sim |
| 12 | `show('tutorial-scr')` | Tutorial | Treinar | tela tutorial-scr | tela tutorial-scr | jogador/celular, jogador/computador, visitante/celular, visitante/computador | sim |
| 13 | `show('rules-scr')` | Regras | Regras | tela rules-scr | tela rules-scr | jogador/celular, jogador/computador, visitante/celular, visitante/computador | não |
| 14 | `show('profile-scr')` | Perfil | Perfil | tela profile-scr | tela profile-scr | jogador/celular, jogador/computador, visitante/celular, visitante/computador | não |
| 15 | `show('ranking-scr');renderRanking()` | Ranking | Ranking | tela ranking-scr | tela ranking-scr | jogador/celular, jogador/computador, visitante/celular, visitante/computador | não |
| 16 | `show('regional-scr');renderRegional()` | Regional | Regional | tela regional-scr | tela regional-scr | jogador/celular, jogador/computador, visitante/celular, visitante/computador | não |
| 17 | `toast('Conquistas em breve, tchê! 🏆','info')` | Conquistas | Conquistas | tela home | tela home | jogador/celular, jogador/computador, visitante/celular, visitante/computador | não |
| 18 | `show('shop-scr');loadServerPurchases();renderShop()` | Loja | Loja | tela shop-scr | tela shop-scr | jogador/celular, jogador/computador, visitante/celular, visitante/computador | não |
| 19 | `openFriendsScreen()` | Amigos | Amigos | tela friends-scr / tela home + modal m-auth | tela friends-scr / tela home + modal m-auth | jogador/celular, jogador/computador, visitante/celular, visitante/computador | não |
| 20 | `openNotificationsCenter()` | 🔔 Avisos [aria-label: Abrir notificações] | 🔔Avisos [aria-label: Abrir notificações] | tela notifications-scr | tela notifications-scr | jogador/celular, jogador/computador, visitante/celular, visitante/computador | não |
| 21 | `openInPersonTableScreen()` | ▣ Mesa QR [aria-label: Abrir Mesa Presencial] | + Mesa PresencialMano a mano, duplas e trios · por QR Code Abrir [aria-label: Abrir Mesa Presencial] | tela in-person-scr | tela in-person-scr | jogador/celular, jogador/computador, visitante/celular, visitante/computador | sim |
| 22 | `openModal('m-auth');renderAuthModal()` | Conta | Conta | tela home + modal m-auth | tela home + modal m-auth | jogador/celular, jogador/computador, visitante/celular, visitante/computador | não |
| 23 | `show('history-scr');renderHistory()` | Histórico | Histórico | tela history-scr | tela history-scr | jogador/celular, jogador/computador, visitante/celular, visitante/computador | não |
| 24 | `show('tournament-scr');renderTournament()` | Torneio | Salão | tela tournament-scr | tela tournament-scr | jogador/celular, jogador/computador, visitante/celular, visitante/computador | sim |
| 25 | `openSettings()` | (sem texto) | Ajustes | tela home + painel settings-overlay | tela home + painel settings-overlay | jogador/celular, jogador/computador, visitante/celular, visitante/computador | sim |
| 26 | `cycleLang()` | (sem texto) | Idioma | tela home + grava truco_lang | tela home + grava truco_lang | jogador/celular, jogador/computador, visitante/celular, visitante/computador | sim |
| 27 | `toggleTheme()` | (sem texto) | Tema | tela home + grava truco_dark | tela home + grava truco_dark | jogador/celular, jogador/computador, visitante/celular, visitante/computador | sim |
| 28 | `show('admin-scr');loadAdminSponsors()` | Admin | Admin | não clicado | não clicado | nenhum (invisível nos 4 estados medidos) | não |

Elementos: main 26, PR #20 28; funções: 25; linhas com rótulo mudado, novo ou removido: 15.

## As 15 mudanças de rótulo, com justificativa e aprovação

| Linha | Antes → depois | Justificativa (minha proposta, não decisão) | Aprovação |
|---|---|---|---|
| 24 | "Torneio" → "Salão" | o atalho abre o hub do Torneio dos Piquetes com o nome da direção visual | **aprovada** (decisão 8: "Salão" abre o hub) |
| 12 | "Tutorial" → "Treinar" | o botão fica no cartão "Treino com o Gauchão" e abre o mesmo tutorial | **aprovada** (decisão 4: Tutorial só no cartão do Gauchão) |
| 7, 8, 9 | cartão "🌐 Jogar Online · 1v1 · Desafio · Campeonatos · N online" + "Ver todas" → item "Online" no menu + o mesmo cartão com o botão "Jogar" + "Ver todas" | o menu ganhou a entrada "Online"; o cartão continua dizendo o que tem dentro e quantos estão online | **aprovada** (Will, 2026-12-05 17:06Z: "Aprovo os 13 como estão") |
| 5 | "🤠 vs Personagens · 8 gaudérios gaúchos" → "vs Personagens · 8 gaudérios gaúchos · Jogar" | mesmo cartão no desenho novo, com o verbo do botão | **aprovada** (Will, 2026-12-05 17:06Z: "Aprovo os 13 como estão") |
| 6 | (novo) "Jogar de novo" | no cartão "Última partida" (só aparece depois de uma partida contra os gaudérios; visibilidade não medida por elemento); mesmo destino de "vs Personagens" | **aprovada** (Will, 2026-12-05 17:06Z: "Aprovo os 13 como estão") |
| 10 | "🏆 Torneio dos Piquetes · Enfrente todos os gaudérios · Prêmio especial" → "Prêmio especial · Torneio dos Piquetes · Enfrente todos os gaudérios · Disputar" | mesmo cartão no desenho novo, com o verbo do botão | **aprovada** (Will, 2026-12-05 17:06Z: "Aprovo os 13 como estão") |
| 21 | "▣ Mesa QR" → "Mesa Presencial · Mano a mano, duplas e trios · por QR Code · Abrir" | o nome acessível ("Abrir Mesa Presencial") não mudou; o texto visível passa a dizer o que é | **aprovada** (Will, 2026-12-05 17:06Z: "Aprovo os 13 como estão") |
| 25, 26, 27 | botões só com ícone → "Ajustes", "Idioma", "Tema" | botão sem texto não diz o que faz a quem não reconhece o ícone | **aprovada** (Will, 2026-12-05 17:06Z: "Aprovo os 13 como estão") |
| 1 | "💰0" → "Pilas: 0" | diz a moeda pelo nome | **aprovada** (Will, 2026-12-05 17:06Z: "Aprovo os 13 como estão") |
| 4 | "🤠 — Clique para ver perfil ▸" → "Nível 1 — Clique para ver perfil ▸" (nome e nível preenchidos pelo jogo) | mostra o nível no lugar do emoji | **aprovada** (Will, 2026-12-05 17:06Z: "Aprovo os 13 como estão") |
| 11 | "Termos e privacidade" → "📄 Termos e privacidade" | só o ícone | **aprovada** (Will, 2026-12-05 17:06Z: "Aprovo os 13 como estão") |

Fora daqui (declarado): o conteúdo da tela de destino não é comparado (só para onde leva); o atalho de admin só aparece
para admin e não foi clicado.
