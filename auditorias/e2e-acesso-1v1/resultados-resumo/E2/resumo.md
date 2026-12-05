Pares completos: 30 (execuções válidas: 60). Execuções inválidas (servidor não subiu ou banco sem tabelas, antes do script; repetidas uma vez): 0.

| Lado | Execuções | Passou inteira | acesso e Gauchão | carta sem imagem | online 1×1 |
|---|---|---|---|---|---|
| integrado | 30 | 29/30 (96.7%; IC95% 83–99%) | 30/30 (100.0%; IC95% 89–100%) | 30/30 (100.0%; IC95% 89–100%) | 29/30 (96.7%; IC95% 83–99%) |
| main | 30 | 30/30 (100.0%; IC95% 89–100%) | 30/30 (100.0%; IC95% 89–100%) | 30/30 (100.0%; IC95% 89–100%) | 30/30 (100.0%; IC95% 89–100%) |

Pares: ambos passaram / só integrado passou (main falhou) / só main passou (integrado falhou) / ambos falharam; p exato de McNemar (bilateral).

| Medida | ambos | só integrado | só main | nenhum | p |
|---|---|---|---|---|---|
| execução inteira | 29 | 0 | 1 | 0 | 1.000 |
| acesso e Gauchão | 30 | 0 | 0 | 0 | 1.000 |
| carta sem imagem | 30 | 0 | 0 | 0 | 1.000 |
| online 1×1 | 29 | 0 | 1 | 0 | 1.000 |

Ordem (quem rodou primeiro no par): ímpares = integrado primeiro; pares = main primeiro.
- integrado em 1º lugar: 15/15 (100.0%; IC95% 80–100%)
- main em 1º lugar: 15/15 (100.0%; IC95% 80–100%)
- integrado em 2º lugar: 14/15 (93.3%; IC95% 70–99%)
- main em 2º lugar: 15/15 (100.0%; IC95% 80–100%)

Falhas por categoria:

| Categoria | integrado | main |
|---|---|---|
| 1v1-historico-vazas | 1 | 0 |

Duração das execuções que passaram: mediana 60.3 s, mínimo 49.3 s, máximo 70.4 s.
Carga da máquina (média de 1 min) ao iniciar: mediana 1.45, máxima 4.24.

Falhas, uma a uma (a causa fica no relatório, depois de ler o registro de voo):

| Par | Lado | Posição | Passo | Categoria | Mensagem (início) |
|---|---|---|---|---|---|
| 17 | integrado | 2 | online 1×1 | 1v1-historico-vazas | 1v1 p2: vaza 2 sem a etiqueta certa logo após o resultado: {'n': 2, 'room': 'JT97', 'hand': 'p2', 'reloads': 0, 'tags': ['1ª vaza: tua']} [l |
