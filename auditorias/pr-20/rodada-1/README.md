# PR #20 — Rodada 1 — Evidências

Home nova (visual do galpão à noite). Tudo foi rodado num banco MySQL descartável local, com o servidor do ramo na porta 3200 (ou sem banco na 3100) e a `main` 48706f1 na porta 3101 para comparar. Nenhum log tem e-mail, senha ou chave.

- `home-antes.html` e `home-depois.html`: o trecho da Home dentro de `legacyMarkup.ts`, antes (`main`) e depois, legível. Fora desse trecho o arquivo é idêntico byte a byte (conferido por script).
- `cliques-comparacao.txt`: cada botão da Home clicado na `main` e no ramo, como visitante e como jogador com conta, anotando a tela que abre. Todos iguais; as duas linhas "DIFERENTE" do `openAISelection()` são só a contagem de botões que chamam a mesma função (o cartão "Jogar de novo" é novo), e o resultado do clique é o mesmo.
- `varredura-larguras.txt`: 94 larguras (320 a 2560px) em 3 estados, com a métrica da fonte do sistema, a métrica da Georgia, uma fonte 8% mais larga e a letra do aparelho em 125% e 150%. Zero palavra quebrada, zero sobra lateral, zero texto cortado.
- `e2e-acesso-1v1-head.log`: `scripts/e2e-acesso-1v1.py` no ramo, com banco. Passou (exit 0) nesta execução; nas execuções seguintes dois passos oscilaram, e oscilam também na `main` (ver `e2e-estabilidade.txt`).
- `e2e-team-browser-head.log`: `scripts/e2e-team-browser.py` no ramo, com banco. Passa (exit 0).
- `e2e-telas-home-steps-head.log` e `-base.log`: os passos do `scripts/e2e-telas-v10.py` que saem da Home (loja, saldo de Pilas, Regional, modo treino). Passam nas duas versões; a partida inteira contra a IA não chega ao fim em 100 s nas duas.
- `e2e-telas-v10-head-f0317a3.log` e `-base.log`: o `e2e-telas-v10.py` inteiro. Falha igual nas duas versões ("A partida contra o Gauchão não terminou"); tutorial e admin passam.
- `e2e-pr12-rodada2-head.log` e `-base.log`: `scripts/e2e-pr12-rodada2.cjs`. No ramo: 58 passam, falha o passo 6n e o script cai no modal da flor (`#mf-btns .mb-yes`). Na `main`: 54 passam, as mesmas duas falhas mais quatro instáveis. Nada disso passa pela Home.

## Segunda rodada de correções (commit d3f6cb9)

Uma segunda conferência independente (lógica, layout e contratos, cada achado refeito por um cético) confirmou 7 detalhes e descartou 6. Corrigidos: "1 vitória" e "1 seguida" no singular, "hoje" virando "ontem" quando o app volta a aparecer, barra de atalhos do computador que passava por cima do título com letra grande, celular de 320px com letra a 150% (barra de baixo e cartão do torneio), ordem do Tab seguindo a tela, e dois buracos nos testes (opções do MutationObserver e formato das tags).

- `verifica-rodada2.js` e `verifica-rodada2.json`: singular, dia seguinte, barra de atalhos com letra a 125% e 150% de 1024 a 1280px, celular com letra grande, ordem do Tab em 1280, 1024 e 390px.
- `varredura-larguras.txt`: a varredura de 94 larguras refeita depois das correções (zero problema).
- `e2e-estabilidade.txt` e arquivos `e2e-acesso-1v1-*`, `e2e-online-1v1-alternado.log`, `imagem-loop.py`, `online-loop.py`: dois passos do `e2e-acesso-1v1.py` que oscilam também na `main`.
- `e2e-telas-home-steps-head.log`: refeito com o código final (passa).
