# Portão final do e2e (missão 4) — definido antes de rodar

Escrito em 2026-12-04T11:38:40Z, antes da primeira execução. Não é a medição do P2-20-04 (essa é o E2 do PR #22, 30 pares, já fechada): é o
portão "e2e completo" no código final, para ver se o resultado do E2 se repete e para não deixar o portão sem rodada própria.

- **O que roda:** `scripts/e2e-acesso-1v1.py` do PR #22 (acesso, partida contra o Gauchão, carta sem imagem, online 1×1), o mesmo script nos dois lados.
- **Lados:** `main` (`78f16dc`, build `/home/claude/e2e-wt/dist`) e `integrado` (`main` + trecho da Home + código final da Home; build local `/home/claude/integ-wt/dist`).
  Os arquivos da Home do `integrado` são idênticos, byte a byte, aos do head do PR (`homeLive.ts`, `home.css`, `homeFocusOrder.ts`, `GameApp.tsx`, imagens); só o arquivo de testes difere e não entra no build.
- **Tamanho:** 10 pares (20 execuções), ordem alternada, banco novo e servidor novo em cada execução, uma execução por vez (`comparar.py`, igual ao E2).
- **Máquina:** nada meu rodando junto (mutação, varredura e teclado já terminaram). Só ficam os agentes de conferência de texto, que leem arquivos.
- **O que vale como sucesso:** as três etapas passam (`acesso e Gauchão`, `carta sem imagem`, `online 1×1`).
- **O que acontece se falhar:** a falha é contada contra o lado em que ocorreu, com a mensagem e o registro de voo; **não se repete a execução, não se amplia a amostra e não se troca o critério**.
- **Como entra na conta:** relatado à parte. **Não** é somado ao E2 nem ao E3 (isso seria ampliar a amostra do E2 depois de ver o resultado).
