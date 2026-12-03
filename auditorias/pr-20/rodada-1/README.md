# PR #20 — Rodada 1 — Evidências

Home nova (visual do galpão à noite). Tudo foi rodado num banco MySQL descartável local, com o servidor do ramo na porta 3200 (ou sem banco na 3100) e a `main` 48706f1 na porta 3101 para comparar. Nenhum log tem e-mail, senha ou chave.

- `home-antes.html` e `home-depois.html`: o trecho da Home dentro de `legacyMarkup.ts`, antes (`main`) e depois, legível. Fora desse trecho o arquivo é idêntico byte a byte (conferido por script).
- `cliques-comparacao.txt`: cada botão da Home clicado na `main` e no ramo, como visitante e como jogador com conta, anotando a tela que abre. Todos iguais; as duas linhas "DIFERENTE" do `openAISelection()` são só a contagem de botões que chamam a mesma função (o cartão "Jogar de novo" é novo), e o resultado do clique é o mesmo.
- `varredura-larguras.txt`: 94 larguras (320 a 2560px) em 3 estados, com a métrica da fonte do sistema, a métrica da Georgia, uma fonte 8% mais larga e a letra do aparelho em 125% e 150%. Zero palavra quebrada, zero sobra lateral, zero texto cortado.
- `e2e-acesso-1v1-head.log`: `scripts/e2e-acesso-1v1.py` no ramo, com banco. Passa (exit 0).
- `e2e-team-browser-head.log`: `scripts/e2e-team-browser.py` no ramo, com banco. Passa (exit 0).
- `e2e-telas-home-steps-head.log` e `-base.log`: os passos do `scripts/e2e-telas-v10.py` que saem da Home (loja, saldo de Pilas, Regional, modo treino). Passam nas duas versões; a partida inteira contra a IA não chega ao fim em 100 s nas duas.
- `e2e-telas-v10-head-f0317a3.log` e `-base.log`: o `e2e-telas-v10.py` inteiro. Falha igual nas duas versões ("A partida contra o Gauchão não terminou"); tutorial e admin passam.
- `e2e-pr12-rodada2-head.log` e `-base.log`: `scripts/e2e-pr12-rodada2.cjs`. No ramo: 58 passam, falha o passo 6n e o script cai no modal da flor (`#mf-btns .mb-yes`). Na `main`: 54 passam, as mesmas duas falhas mais quatro instáveis. Nada disso passa pela Home.
