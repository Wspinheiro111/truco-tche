# Protocolo de medição do teste `e2e-acesso-1v1` (escrito e gravado ANTES de rodar as medições)

Este arquivo é commitado antes de qualquer execução das medições abaixo. Os números que vierem depois só entram
no relatório pelo que está dito aqui. Nada do que segue é ajustado depois de ver resultado.

## 1. O que se quer saber

1. **Estabilização (P2-20-04).** O teste `scripts/e2e-acesso-1v1.py` falhava de vez em quando, na `main` e no ramo da
   Home. O script novo (este PR) falha menos do que o original, na mesma versão da aplicação?
2. **Regressão.** Com o MESMO teste e as MESMAS condições, a aplicação com a Home do PR #20 (sobre a `main` atual)
   falha mais do que a `main`?

Fora do escopo: mexer em regra do jogo, motor, servidor ou na Home para o teste passar. Nada disso é tocado aqui.

## 2. O que o script novo muda, e o que ele NÃO muda

Muda (só o que já tem causa conhecida ou é instrumento de diagnóstico):

- **"Carta sem imagem"**: o teste trocava a mão por uma sintética logo ao abrir a partida; o jogo, porém, adia a
  primeira distribuição até a lista de patrocinadores responder (`sponsorSlots.ts`, `dealWrapper`, 25 a 35 ms) e a
  distribuição sobrescrevia a mão injetada. Agora o teste espera a primeira mão (`TT_G.handNo >= 1` e três cartas
  na mesa) antes de injetar.
- **Truque da queda e da recarga (1×1 online)**: antes de checar o histórico das vazas, espera o estado oficial e a
  etiqueta da 1ª vaza aparecerem (mesmo critério do jogador, sem alargar o que se aceita).
- **Registro de voo**: em cada falha, guarda sala, mão, `roundWins`, eventos recebidos e enviados, reconexões,
  renderizações e o estado do histórico, para separar "demora de render" de "perda de informação" e de "divergência".

NÃO muda: nenhuma asserção foi removida ou afrouxada; `TIMEOUT` continua 15 000 ms; histórico incompleto continua
reprovando; nenhuma regra do jogo foi alterada.

## 3. Versões e instrumentos (fixos; os hashes são gravados em `resultados/IDENTIDADE.txt` antes do primeiro par)

| Nome | O que é |
|---|---|
| `main` | `main` atual (`78f16dcb3952c277089c977082a300fed926b9df`), `pnpm build`, pasta `dist/` |
| `integrado` | `main` + Home do PR #20 no código final da rodada 3, só o trecho da Home de `legacyMarkup.ts` trocado (build de medição, **não** é a integração da missão 3, não será publicado) |
| `original` | `scripts/e2e-acesso-1v1.py` da `main` (cópia em `auditorias/e2e-acesso-1v1/scripts/e2e-acesso-1v1.original.py`) |
| `novo` | `scripts/e2e-acesso-1v1.py` deste PR, congelado no commit que antecede as medições |

Instrumentos: `ferramentas/comparar.py` (executa), `ferramentas/resumo.py` (tabelas), `ferramentas/potencia.py`
(poder). Os três ficam congelados no mesmo commit.

## 4. Experimentos (número de pares fixado agora; não aumenta depois)

| Id | Lado A | Lado B | Pares | Para responder |
|---|---|---|---|---|
| **E1a** | `original` na `main` | `novo` na `main` | 30 | estabilização, máquina quieta |
| **E2** | `novo` na `main` | `novo` no `integrado` | 30 | regressão (principal) |
| **E3** | `original` na `main` | `original` no `integrado` | 30 | regressão com o teste que o parecer citava |
| **E1b** (extra, exploratório) | `original` na `main` | `novo` na `main` | 12, com 4 processos ocupando a CPU | a diferença aparece quando o ambiente aperta? |

Ordem de execução: E1a, E2, E3, E1b. Se a máquina não deixar rodar algum (tempo), o que não rodou entra no
relatório como "não executado", sem substituir por outra coisa.

Em todos: pares **alternados** (nos pares ímpares o lado A roda primeiro, nos pares o lado B), uma execução por vez,
sem nada pesado rodando em paralelo (compilação, testes, navegador do autor). A carga do minuto (`loadavg`) é gravada
em cada execução.

## 5. Cada execução (igual nos dois lados)

1. Banco novo e descartável: só o esquema, copiado de um modelo já migrado (`e2e_modelo_main`, as migrações da `main`
   atual), sem nenhuma linha (`tabelas` e `linhasAntes` gravados).
2. Servidor novo do lado (`node dist/index.js`, `NODE_ENV=production`, porta fixa, segredo descartável).
3. O script inteiro (três passos: acesso e Gauchão, carta sem imagem, online 1×1) num Chromium novo.
4. Servidor parado e banco apagado.

## 6. O que conta

- **Passou**: o script saiu com 0 e nenhum passo imprimiu `FALHOU`. **Falhou**: qualquer outra saída, inclusive o
  tempo limite de 900 s. A unidade é a execução inteira; o passo que falhou também é gravado.
- **Execução inválida** (só uma): o servidor não subiu ou o banco não ficou com as tabelas, ANTES de o script começar.
  Nesse caso nada do teste foi exercitado; a execução é repetida uma única vez, e a repetição e o motivo vão no
  relatório. Qualquer outra falha é resultado e fica na conta; nenhuma é descartada nem repetida.
- **Causa de cada falha**: lida no registro de voo e no log do servidor, e classificada em *aplicação*, *script*,
  *ambiente* (só com prova: servidor sem resposta, disco, memória) ou *não determinada*. "Não determinada" é
  resposta permitida e aparece como tal.

## 7. Estatística

- Por lado: passou/total e intervalo de Wilson de 95%.
- Entre lados: tabela de pares (passou/falhou nos dois) e **McNemar exato bilateral** nos pares discordantes.
- Ninguém afirma "sem diferença" por p alto: com 30 pares o ensaio só distingue diferenças grandes. A tabela de poder
  abaixo (`potencia.py`) vai no relatório ao lado de cada resultado.

```
Poder com 30 pares (McNemar exato bilateral, alfa 0,05)
 passa em A  passa em B (verdade)  poder de acusar
 95%         95%                    0%
 95%         85%                   10%
 95%         75%                   44%
 95%         65%                   78%
 95%         55%                   95%
 90%         90%                    1%
 90%         80%                   10%
 90%         70%                   36%
 90%         60%                   68%
 90%         50%                   90%
```

## 8. O que se pode afirmar em cada resultado (decidido agora)

**E1a / E1b (estabilização).**
- `novo` falha menos que `original`, com p < 0,05: "o script novo é mais estável nestas condições".
- Nenhum dos dois falha: "a oscilação não foi reproduzida nesta máquina quieta; a correção do `carta sem imagem` se
  sustenta na causa conhecida (a distribuição adiada sobrescreve a mão injetada), não em estatística". Não se declara
  melhora medida.
- `novo` falha: não se declara o teste estável; a causa de cada falha é lida e relatada.

**E2 / E3 (regressão).**
- Os dois lados sem falha, ou diferença sem significância: o relatório diz "nenhuma falha / nenhuma diferença
  detectável em 30 pares, poder conforme a tabela" e junta o argumento causal: a lista dos arquivos que o PR #20
  altera em relação à `main` (`git diff --stat`) e a demonstração de que nenhum deles está na cadeia do que o teste
  verifica (sala, mão, vazas, histórico, reconexão). Nunca "sem regressão" só porque a `main` também falha.
- `integrado` falha mais que `main`: a causa de cada falha é lida; se passar por arquivo do PR #20, é regressão e o PR
  não se declara pronto; se for do teste ou do ambiente, o relatório diz qual.
- Os dois falham: "oscilação já existente"; descreve-se a causa e a taxa, e a comparação pareada diz a diferença.

## 9. O que NÃO se faz

- Aumentar a amostra depois de ver o resultado, trocar de teste ou de condição, ou escolher o melhor lote.
- Descartar ou repetir falha (salvo a execução inválida do item 6, uma vez, declarada).
- Subir tempo limite às cegas, tirar asserção ou aceitar histórico incompleto para o teste passar.
- Alterar regra do jogo ou o código da aplicação para o teste passar.

## 10. Limitações já conhecidas

- Uma máquina, Chromium (não Firefox, não Safari real); latência de rede local, sem a rede de produção.
- 30 pares não acusam diferença pequena (tabela de poder).
- O `integrado` é um build de medição; a integração de verdade (missão 3) depende de autorização e será conferida à parte.
- Um passo (`online 1×1`) depende de dois navegadores falando por WebSocket; o registro de voo existe para separar
  atraso de render, perda de informação e divergência, mas não elimina a incerteza quando o que falha é só o tempo.
