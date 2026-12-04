Pares completos: 12 (execuções válidas: 24). Execuções inválidas (servidor não subiu ou banco sem tabelas, antes do script; repetidas uma vez): 0.

| Lado | Execuções | Passou inteira | acesso e Gauchão | carta sem imagem | online 1×1 |
|---|---|---|---|---|---|
| novo | 12 | 12/12 (100.0%; IC95% 76–100%) | 12/12 (100.0%; IC95% 76–100%) | 12/12 (100.0%; IC95% 76–100%) | 12/12 (100.0%; IC95% 76–100%) |
| original | 12 | 4/12 (33.3%; IC95% 14–61%) | 12/12 (100.0%; IC95% 76–100%) | 4/12 (33.3%; IC95% 14–61%) | 11/12 (91.7%; IC95% 65–99%) |

Pares: ambos passaram / só novo passou (original falhou) / só original passou (novo falhou) / ambos falharam; p exato de McNemar (bilateral).

| Medida | ambos | só novo | só original | nenhum | p |
|---|---|---|---|---|---|
| execução inteira | 4 | 8 | 0 | 0 | 0.008 |
| acesso e Gauchão | 12 | 0 | 0 | 0 | 1.000 |
| carta sem imagem | 4 | 8 | 0 | 0 | 0.008 |
| online 1×1 | 11 | 1 | 0 | 0 | 1.000 |

Ordem (quem rodou primeiro no par): ímpares = novo primeiro; pares = original primeiro.
- novo em 1º lugar: 6/6 (100.0%; IC95% 61–100%)
- original em 1º lugar: 3/6 (50.0%; IC95% 19–81%)
- novo em 2º lugar: 6/6 (100.0%; IC95% 61–100%)
- original em 2º lugar: 1/6 (16.7%; IC95% 3–56%)

Falhas por categoria:

| Categoria | novo | original |
|---|---|---|
| 1v1-espera-esgotada | 0 | 1 |
| carta-sem-imagem | 0 | 8 |

Duração das execuções que passaram: mediana 65.6 s, mínimo 52.4 s, máximo 70.5 s.
Carga da máquina (média de 1 min) ao iniciar: mediana 5.81, máxima 7.26.

Falhas, uma a uma (a causa fica no relatório, depois de ler o registro de voo):

| Par | Lado | Posição | Passo | Categoria | Mensagem (início) |
|---|---|---|---|---|---|
| 1 | original | 1 | carta sem imagem | carta-sem-imagem | Page.wait_for_function: Timeout 15000ms exceeded. |
| 2 | original | 2 | carta sem imagem | carta-sem-imagem | Page.wait_for_function: Timeout 15000ms exceeded. |
| 3 | original | 1 | carta sem imagem | carta-sem-imagem | Page.wait_for_function: Timeout 15000ms exceeded. |
| 4 | original | 2 | carta sem imagem | carta-sem-imagem | Page.wait_for_function: Timeout 15000ms exceeded. |
| 6 | original | 2 | carta sem imagem | carta-sem-imagem | Page.wait_for_function: Timeout 15000ms exceeded. |
| 6 | original | 2 | online 1×1 | 1v1-espera-esgotada | Page.wait_for_function: Timeout 15000ms exceeded. |
| 8 | original | 2 | carta sem imagem | carta-sem-imagem | Page.wait_for_function: Timeout 15000ms exceeded. |
| 9 | original | 1 | carta sem imagem | carta-sem-imagem | Page.wait_for_function: Timeout 15000ms exceeded. |
| 12 | original | 2 | carta sem imagem | carta-sem-imagem | Page.wait_for_function: Timeout 15000ms exceeded. |
