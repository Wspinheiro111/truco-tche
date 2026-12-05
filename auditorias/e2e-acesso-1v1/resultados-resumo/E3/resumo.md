Pares completos: 30 (execuções válidas: 60). Execuções inválidas (servidor não subiu ou banco sem tabelas, antes do script; repetidas uma vez): 0.

| Lado | Execuções | Passou inteira | acesso e Gauchão | carta sem imagem | online 1×1 |
|---|---|---|---|---|---|
| integrado | 30 | 19/30 (63.3%; IC95% 46–78%) | 30/30 (100.0%; IC95% 89–100%) | 20/30 (66.7%; IC95% 49–81%) | 28/30 (93.3%; IC95% 79–98%) |
| main | 30 | 19/30 (63.3%; IC95% 46–78%) | 30/30 (100.0%; IC95% 89–100%) | 20/30 (66.7%; IC95% 49–81%) | 29/30 (96.7%; IC95% 83–99%) |

Pares: ambos passaram / só integrado passou (main falhou) / só main passou (integrado falhou) / ambos falharam; p exato de McNemar (bilateral).

| Medida | ambos | só integrado | só main | nenhum | p |
|---|---|---|---|---|---|
| execução inteira | 12 | 7 | 7 | 4 | 1.000 |
| acesso e Gauchão | 30 | 0 | 0 | 0 | 1.000 |
| carta sem imagem | 12 | 8 | 8 | 2 | 1.000 |
| online 1×1 | 28 | 0 | 1 | 1 | 1.000 |

Ordem (quem rodou primeiro no par): ímpares = integrado primeiro; pares = main primeiro.
- integrado em 1º lugar: 13/15 (86.7%; IC95% 62–96%)
- main em 1º lugar: 11/15 (73.3%; IC95% 48–89%)
- integrado em 2º lugar: 6/15 (40.0%; IC95% 20–64%)
- main em 2º lugar: 8/15 (53.3%; IC95% 30–75%)

Falhas por categoria:

| Categoria | integrado | main |
|---|---|---|
| 1v1-historico-antes-da-queda | 2 | 1 |
| carta-sem-imagem | 10 | 10 |

Duração das execuções que passaram: mediana 58.9 s, mínimo 48.8 s, máximo 73.7 s.
Carga da máquina (média de 1 min) ao iniciar: mediana 1.38, máxima 4.09.

Falhas, uma a uma (a causa fica no relatório, depois de ler o registro de voo):

| Par | Lado | Posição | Passo | Categoria | Mensagem (início) |
|---|---|---|---|---|---|
| 1 | integrado | 2 | carta sem imagem | carta-sem-imagem | Page.wait_for_function: Timeout 15000ms exceeded. |
| 3 | integrado | 2 | carta sem imagem | carta-sem-imagem | Page.wait_for_function: Timeout 15000ms exceeded. |
| 5 | integrado | 2 | carta sem imagem | carta-sem-imagem | Page.wait_for_function: Timeout 15000ms exceeded. |
| 6 | main | 2 | carta sem imagem | carta-sem-imagem | imagem: {'label': '7 de Espadas (manilha) · valor de truco: 12', 'failed': False, 'caption': False, 'art': True} |
| 7 | integrado | 2 | carta sem imagem | carta-sem-imagem | Page.wait_for_function: Timeout 15000ms exceeded. |
| 9 | main | 1 | carta sem imagem | carta-sem-imagem | Page.wait_for_function: Timeout 15000ms exceeded. |
| 10 | integrado | 1 | carta sem imagem | carta-sem-imagem | imagem: {'label': '7 de Espadas (manilha) · valor de truco: 12', 'failed': False, 'caption': False, 'art': True} |
| 13 | main | 1 | carta sem imagem | carta-sem-imagem | Page.wait_for_function: Timeout 15000ms exceeded. |
| 13 | integrado | 2 | carta sem imagem | carta-sem-imagem | Page.wait_for_function: Timeout 15000ms exceeded. |
| 14 | integrado | 1 | carta sem imagem | carta-sem-imagem | Page.wait_for_function: Timeout 15000ms exceeded. |
| 14 | integrado | 1 | online 1×1 | 1v1-historico-antes-da-queda | 1v1: antes da queda, a 1ª vaza deveria estar no histórico: [] |
| 14 | main | 2 | online 1×1 | 1v1-historico-antes-da-queda | 1v1: antes da queda, a 1ª vaza deveria estar no histórico: [] |
| 16 | main | 2 | carta sem imagem | carta-sem-imagem | Page.wait_for_function: Timeout 15000ms exceeded. |
| 17 | integrado | 2 | carta sem imagem | carta-sem-imagem | Page.wait_for_function: Timeout 15000ms exceeded. |
| 18 | main | 2 | carta sem imagem | carta-sem-imagem | Page.wait_for_function: Timeout 15000ms exceeded. |
| 21 | integrado | 2 | carta sem imagem | carta-sem-imagem | Page.wait_for_function: Timeout 15000ms exceeded. |
| 22 | main | 2 | carta sem imagem | carta-sem-imagem | Page.wait_for_function: Timeout 15000ms exceeded. |
| 23 | main | 1 | carta sem imagem | carta-sem-imagem | Page.wait_for_function: Timeout 15000ms exceeded. |
| 23 | integrado | 2 | online 1×1 | 1v1-historico-antes-da-queda | 1v1: antes da queda, a 1ª vaza deveria estar no histórico: [] |
| 25 | main | 1 | carta sem imagem | carta-sem-imagem | Page.wait_for_function: Timeout 15000ms exceeded. |
| 25 | integrado | 2 | carta sem imagem | carta-sem-imagem | Page.wait_for_function: Timeout 15000ms exceeded. |
| 26 | main | 2 | carta sem imagem | carta-sem-imagem | Page.wait_for_function: Timeout 15000ms exceeded. |
| 30 | main | 2 | carta sem imagem | carta-sem-imagem | Page.wait_for_function: Timeout 15000ms exceeded. |
