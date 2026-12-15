# Falas gravadas dos cantos: medição dos arquivos e do truncamento (PR #72, rodada 2)

Medido em 15/12 com `ffprobe` e `ffmpeg` (decodificação completa com `-xerror`, `volumedetect` e `silencedetect` a -40 dB).
Os testes `client/src/game/vozesCantos.test.ts` repetem a decodificação, a duração e o volume dos oito arquivos quando o
`ffmpeg` existe no ambiente. Esta medição não é avaliação auditiva: ninguém ouviu o resultado dentro do jogo ainda.

## Os oito mp3 (P3-072-03)

| Arquivo | Bytes | Duração (s) | Fim da fala (s) | Volume médio / pico (dB) | Erros de decodificação |
| --- | ---: | ---: | ---: | --- | ---: |
| voz-truco.mp3 | 32.215 | 0,914 | 0,596 | -17,1 / -1,4 | 0 |
| voz-quero-retruco.mp3 | 47.680 | 1,881 | 1,518 | -17,8 / -1,7 | 0 |
| voz-quero-vale-quatro.mp3 | 47.680 | 1,881 | 1,668 | -16,5 / -0,8 | 0 |
| voz-quero.mp3 | 29.707 | 0,758 | 0,547 | -18,9 / -2,2 | 0 |
| voz-nao-quero.mp3 | 33.469 | 0,993 | 0,803 | -18,4 / -1,1 | 0 |
| voz-envido.mp3 | 35.977 | 1,149 | 0,807 | -18,6 / -2,9 | 0 |
| voz-real-envido.mp3 | 43.918 | 1,646 | 1,332 | -14,8 / -0,8 | 0 |
| voz-falta-envido.mp3 | 41.410 | 1,489 | 1,218 | -18,8 / -2,7 | 0 |

Todos são MPEG Layer III de 128 kbps, decodificam por inteiro sem erro, têm fala (volume médio acima de -45 dB) e
terminam com 0,19 a 0,36 s de silêncio. Total: 312 KB. O conteúdo falado de cada arquivo não é verificado por máquina:
o Will aprovou a voz ("ficou show") e anexou as oito tomadas finais; quem as ouviu e as aprova é ele.

## Truncamento em negociações rápidas (P3-072-05)

A fala nova corta a anterior (um único elemento de áudio). Quando a máquina responde, ela o faz num prazo do motor:

| O jogador canta | Prazo da resposta da máquina | Fala dele (fim, s) | Parte perdida |
| --- | --- | ---: | ---: |
| Truco | `aiDelay(1500)`: 750 ms na velocidade mais rápida, 1,5 s na normal, 2,4 s na lenta | 0,596 | 0 |
| Quero e retruco | 1,5 s fixos | 1,518 | 0,018 s (só a respiração do fim) |
| Quero e vale quatro | 1,5 s fixos | 1,668 | **0,168 s** (a cauda da última palavra, "quatro") |
| Envido / Real Envido / Falta Envido | 1,7 s fixos | 0,807 / 1,332 / 1,218 | 0 |
| Aumento do Envido da máquina | 1,7 s fixos | até 1,218 | 0 |

Só um caso perde fala audível: "Quero e vale quatro" do jogador, quando a máquina responde (Quero ou Não quero) 168 ms
antes do fim da palavra. Contra a máquina o jogador não tem como responder mais rápido que o motor; online o tempo de
resposta é de uma pessoa (e a fala nova cortar a velha é o comportamento esperado de quem responde de imediato).

**Não alterei** a velocidade do motor nem introduzi fila de falas, como o parecer pediu. Os prazos reais estão fixados em
`client/src/game/vozesCantosRecusados.test.ts` ("negociações rápidas"), para uma mudança neles ou nas gravações não passar
despercebida. Opções para o Will decidir, se o corte do "quatro" incomodar: (a) subir o prazo fixo de
`humanRaiseTruco` de 1,5 s para 1,8 s (muda o ritmo do motor; só afeta essa resposta); (b) deixar a fala em curso
terminar quando faltam menos de 250 ms (fila de um lugar, só no sistema de falas); (c) deixar como está.

## Controles negativos (os testes novos pegam os defeitos originais)

Contra o runtime do commit auditado (`ad89e78`), via `MOTOR_RUNTIME`: os testes de `vozesCantos.test.ts` da Flor
(P2-072-02), do ciclo de vida (P2-072-03) e do destravamento (P3-072-02) falham (13 falhas). Contra uma cópia do runtime com a
fala movida para antes das validações, os 29 testes de recusa de `vozesCantosRecusados.test.ts` falham. O teste de
servidor `server/socketVozEnvidoEquipes.mysql.test.ts` falha nos 4 casos (2×2 e 3×3, Quero e Não quero) sem a correção de
`server/socketServer.ts` ("resultado, voz:Quero": o resultado chegava antes da fala).
