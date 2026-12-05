# Homologação manual curta (P3-20-08)

O que este ambiente não consegue validar: Safari de verdade, iPhone com toque, Firefox estável e o online 1×1 fora do
Chromium. Esta lista é para uma pessoa, em aparelhos de verdade, com o build da combinação que vai para a `main` (o head novo
do PR #20 depois do passo 6 de `MERGE-E-ROLLBACK.md`), antes de publicar. Se não houver ambiente de teste, logo depois de
publicar e antes de divulgar. Cerca de 20 minutos.

Aparelhos: **iPhone (Safari)**, **Mac com Safari** (ou iPad), **Firefox no computador**, e um segundo aparelho para o online.
Em cada item, marcar ok ou anotar o que viu (print ajuda).

## Tela de início (Home nova)

- [ ] 1. Abre no galpão à noite, sem tela branca nem texto por cima de texto. No celular, uma coluna; no computador, duas ou três.
- [ ] 2. Celular: a barra de atalhos fica embaixo e não cobre o último bloco ao rolar até o fim. Computador: os atalhos ficam no topo.
- [ ] 3. Visitante (sem entrar na conta): o cartão convida para entrar. Com conta: retrato, nível, XP e três números; nada de número inventado.
- [ ] 4. Tocar em cada um dos 5 atalhos (Início, Online, Salão, Histórico, Perfil): cada um abre a tela certa e o voltar retorna à Home.
- [ ] 5. "Escolhe tua mesa": vs Personagens, Jogar Online e Mesa Presencial abrem a tela certa.
- [ ] 6. "Mais do Pago": abrir pelo menos Regras, Ranking, Loja, Conta e Ajustes; cada um abre a tela certa.
- [ ] 7. iPhone: girar o aparelho e voltar; aumentar o texto do sistema (Ajustes > Tela e Brilho > Tamanho do Texto) e conferir que nada some nem corta.
- [ ] 8. Firefox no computador: estreitar a janela até o tamanho de celular e voltar; o layout acompanha.

## Online 1×1 (dois aparelhos, um deles iPhone ou Firefox)

- [ ] 9. Aparelho A cria a sala; aparelho B entra pelo código. Os dois veem as cartas (nenhuma carta sem imagem).
- [ ] 10. Jogar uma mão inteira. O histórico de vazas da mão aparece e só cresce dentro da mão.
- [ ] 11. No meio de uma mão, recarregar a página no aparelho B. Ele volta para a mesma mão, com as mesmas vazas e o mesmo histórico.
- [ ] 12. Pedir Truco e Envido pelo menos uma vez; os dois lados veem o mesmo placar depois.
- [ ] 13. Jogar até o fim da partida; os dois veem o mesmo vencedor e voltam para a Home.

## Se algo falhar

Anotar o aparelho, o navegador e a versão, o número do item e o que apareceu. Não publicar (ou, se já publicado, avaliar o
rollback do `MERGE-E-ROLLBACK.md`, que começa pelo PR #20 sozinho).
