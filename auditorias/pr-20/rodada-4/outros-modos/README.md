# P8: outros modos e telas, `main` × integrado

Seis roteiros que já existem no repositório (`scripts/`), cada um rodado **em banco novo e servidor novo de cada lado**
(`ferramentas/rodar-roteiro.sh`: esquema copiado de `e2e_modelo_main`, servidor de produção do lado, o roteiro, servidor
parado, banco apagado). Lados: `main` `78f16dc` (`/tmp/arena/side-main`) e integrado `c3e81ec` (`/tmp/arena/side-int`);
o `dist/index.js` do servidor é byte a byte o mesmo nos dois (a Home só muda o cliente).

Critério (gravado antes, `../PROTOCOLO-DE-ACEITE.md`, P8): o que passa na `main` tem de passar no integrado; o que falha
nos dois com a mesma mensagem é "já existia", não regressão; roteiro que não roda entra como "não executado" com o
motivo. **Desvio dito (Adendo 2 do protocolo):** o critério falava de uma execução por lado; quatro roteiros falharam
nos dois lados por causa que não era da Home, a causa foi lida e corrigida **só no que a causa pedia**, e eles rodaram de
novo nos dois lados. Nada foi repetido "para ver se passa"; as duas passadas ficam aqui.

## Resultado

| Roteiro | `main` | integrado | Passada que vale |
|---|---|---|---|
| `e2e-campeonato-completo.py` com `RECONEXAO=1` | passou | passou | 1ª |
| `e2e-team-browser.py` (3×3, 6 assentos, queda e volta no meio da mão) | passou | passou | 1ª |
| `e2e-conta-email.py` | 1ª e 2ª passadas falharam; **3ª passou** | 1ª e 2ª falharam; **3ª passou** | 3ª |
| `e2e-fluxos-segundo-pr.cjs` | 1ª falhou (57 de 59); **2ª passou (74 de 74)** | 1ª falhou (57 de 59); **2ª passou (74 de 74)** | 2ª |
| `e2e-telas-v10.py` (original) | **falhou** | **falhou**, mesma mensagem | o original continua `FALHOU` nos dois lados |
| `e2e-telas-v10.py` (cópia com a resposta pela barra, `../ferramentas/e2e-telas-v10-com-barra.py`) | passou | passou | cópia, 2ª passada |
| `e2e-contraste-mensagens.cjs` | 1ª não rodou (porta 3306); 2ª: **96 de 315 verificações com problema** (a base) | 1ª não rodou; 2ª: **96 de 315, 0 novas ou piores que a `main`** | 2ª |

**Nenhum roteiro passou na `main` e falhou no integrado.** Nenhuma falha foi atribuída à Home.

## Cada falha, com a causa lida

1. **`conta-email`, 1ª passada, nos dois lados** (`*-conta-email.log`): "e-mail 'Confirme seu e-mail' … não chegou: []". O roteiro
   sobe um Resend falso na porta 4010 e espera que o servidor o use via `RESEND_API_URL`; o servidor **em produção** ignora essa
   variável de propósito (só é honrada fora de produção). Causa: ambiente do roteiro. Corrigido subindo o servidor
   com `NODE_ENV` diferente de produção.
2. **`conta-email`, tentativa com `NODE_ENV=test`** (`descartados-t2-node-env-test/`): com `NODE_ENV=test` o servidor
   desliga o banco (`server/db.ts`); a execução não serve. Descartada **com o motivo**, não apagada. Mudou para `NODE_ENV=staging`.
3. **`conta-email`, 2ª passada, nos dois lados** (`*-conta-email-t2.log`): o roteiro exige o remetente com nome de exibição
   (`… <nao-responda@trucotche.com.br>`), e o meu `p8-t2.sh` passou `EMAIL_FROM=nao-responda@trucotche.com.br` **sem nome de
   exibição** (o log mostra `AssertionError: nao-responda@trucotche.com.br`; lido no script e no log). **Nunca houve nome para
   perder**: a explicação anterior ("a separação do shell perdia o nome") estava errada. Causa: meu script de condução (o
   `rodar-roteiro.sh` ganhou `SRV_EMAIL_FROM`, citado entre aspas, e o `p8-conta-email.sh` passou o nome completo).
   3ª passada: passou nos dois lados ("conta e e-mail — tudo certo").
4. **`fluxos-segundo-pr`, 1ª passada, nos dois lados** (`*-fluxos-segundo-pr.log`): 2 falhas iguais (`saidaMesaSeguinte` e
   `saidaMesaSeguinteTerminada`): "Muitos cadastros saíram desta rede em pouco tempo". O servidor limita cadastro a 30 por hora
   por IP (`registerPerIp`, `server/authRateLimit.ts`) e o roteiro cadastra dezenas de contas da mesma máquina. Causa:
   ambiente. Corrigido por `ferramentas/com-reset.sh`, que, **só no banco descartável**, zera a contagem de cadastros por IP a cada segundo
   enquanto o roteiro roda; igual nos dois lados. 2ª passada: **74 de 74** verificações nos dois lados.
5. **`telas-v10`, 1ª passada, nos dois lados**: "telas do jogador — FALHOU: A partida contra o Gauchão não terminou". O diagnóstico
   (`diag-telas-main.log`, `.png`, rodado **na `main`**) mostra a partida parada em `truco_neg`, vez do jogador, com o truco
   cantado pela IA e nenhum modal aberto: hoje o Truco da IA é respondido pela barra lateral (`#sbtns .sb-yes`,
   "Aceitar / Retruco / Correr"), não por um modal, e o roteiro só procurava modais. Causa: roteiro defasado em relação ao
   jogo que **já era assim na `main`**. O original **não foi alterado nem declarado aprovado**: ele continua `FALHOU` nos dois lados.
   Foi feita uma **cópia** com uma única função mudada (`answer_open_modal`; `telas-v10-diff-da-copia.diff`); a cópia passou nos dois lados
   (as telas do jogador, o modo treino e o painel de admin).
6. **`contraste-mensagens`, 1ª passada, com duas causas diferentes.** **Na `main`**: o roteiro foi para `http://localhost:3306/`, a porta do MySQL
   (`ERR_INVALID_HTTP_RESPONSE`); a porta escolhida por mim colidiu com o MySQL e o servidor nem subiu (`servidorSubiu=nao`). **No integrado**:
   o servidor subiu (porta 3406) e o roteiro caiu com `ENOENT` ao abrir `contraste-base-main.json`, a base que a `main` deveria ter gravado
   (consequência da falha da `main`; lido nos dois logs). Refeito em outra porta nos dois lados.
7. **`contraste-mensagens`, 2ª passada: a `main` tem 96 de 315 verificações com problema, o integrado também (96, nenhuma nova nem pior).** São contrastes
   abaixo de 4,5 em áreas que a Home **não toca**: o Cantar Envido e o Envido (offline), a Flor (offline), a chave de torneio, a
   trilha dos Piquetes, a tela final (offline e online), o modal de entrar/cadastrar/esqueci a senha/verificar e-mail (`m-auth`), o
   modal de apagar usuário (`m-delete-user`) e o formulário de patrocinador (`m-sponsor-form`), nas combinações de tema e
   largura (por exemplo `2,60 < 4,5` no botão "Cancelar" do formulário de patrocinador e `1,79 < 4,5` em "Porto Alegre · ★" na
   trilha dos Piquetes). Isso **já existia**; é um achado de acessibilidade fora do PR #20, não corrigido aqui.
   O roteiro é desenhado assim: na `main` grava a base (`SAIDA`), no PR compara (`COMPARAR`) e reprova só o que piora.
   `m-create-tournament` não foi medido em 8 combinações de tema e largura (fica dentro do lobby online conectado).

## O que a segunda passada mexeu e o que não mexeu

Mexeu: porta, `NODE_ENV` do servidor do conta-email (staging), remetente com nome, zerar a contagem de cadastros por
IP **no banco descartável**, a cópia do roteiro de telas. Não mexeu: nenhuma asserção dos roteiros originais, nenhum
tempo limite, nenhum arquivo do jogo, do servidor ou da Home. O zerar-contagem existe porque a máquina de teste tem um IP só; em uso real cada jogador tem o seu.

## Limites

Uma execução por lado e roteiro; não mede estabilidade (para isso existem o G2 e o G3). Chromium, uma máquina. O que um
roteiro não vê, ele não vê: `e2e-contraste-mensagens.cjs` mede contraste de áreas listadas, não a página inteira.

## Arquivos

`<lado>-<roteiro>.log` (1ª passada), `<lado>-<roteiro>-t2.log` (2ª), `<lado>-conta-email-t3.log` (3ª), `.servidor.log` (saída do servidor),
`*.cabecalho.txt` (início, fim e SHA de cada passada), `contraste-base-main.json` (base do contraste), `ferramentas/` (os
scripts de condução, `rodar-roteiro.sh.bak` é o anterior à correção do remetente).
