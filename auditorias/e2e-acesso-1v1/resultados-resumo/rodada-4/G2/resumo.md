Pares completos: 30 (execuções válidas: 60). Execuções inválidas (servidor não subiu ou banco sem tabelas, antes do script; repetidas uma vez): 0.

| Lado | Execuções | Passou inteira | detector transitório | acesso e Gauchão | carta sem imagem | online 1×1 |
|---|---|---|---|---|---|---|
| main | 30 | 30/30 (100.0%; IC95% 89–100%) | 30/30 (100.0%; IC95% 89–100%) | 30/30 (100.0%; IC95% 89–100%) | 30/30 (100.0%; IC95% 89–100%) | 30/30 (100.0%; IC95% 89–100%) |
| integrado | 30 | 30/30 (100.0%; IC95% 89–100%) | 30/30 (100.0%; IC95% 89–100%) | 30/30 (100.0%; IC95% 89–100%) | 30/30 (100.0%; IC95% 89–100%) | 30/30 (100.0%; IC95% 89–100%) |

Pares: ambos passaram / só main passou (integrado falhou) / só integrado passou (main falhou) / ambos falharam; p exato de McNemar (bilateral).

| Medida | ambos | só main | só integrado | nenhum | p |
|---|---|---|---|---|---|
| execução inteira | 30 | 0 | 0 | 0 | 1.000 |
| só estado final e o resto (ignora o monitor transitório) | 30 | 0 | 0 | 0 | 1.000 |
| só inconsistência transitória (monitor e etiquetas logo após o resultado) | 30 | 0 | 0 | 0 | 1.000 |
| detector transitório | 30 | 0 | 0 | 0 | 1.000 |
| acesso e Gauchão | 30 | 0 | 0 | 0 | 1.000 |
| carta sem imagem | 30 | 0 | 0 | 0 | 1.000 |
| online 1×1 | 30 | 0 | 0 | 0 | 1.000 |

Ordem (quem rodou primeiro no par): ímpares = main primeiro; pares = integrado primeiro.
- main em 1º lugar: 15/15 (100.0%; IC95% 80–100%)
- integrado em 1º lugar: 15/15 (100.0%; IC95% 80–100%)
- main em 2º lugar: 15/15 (100.0%; IC95% 80–100%)
- integrado em 2º lugar: 15/15 (100.0%; IC95% 80–100%)

Falhas por categoria:

| Categoria | main | integrado |
|---|---|---|

Falhas por tipo (uma execução pode ter mais de um; sem tipo = script de antes da rodada 4 ou passo que não é o 1×1):

| Tipo | main | integrado |
|---|---|---|

Duração das execuções que passaram: mediana 58.9 s, mínimo 45.4 s, máximo 71.5 s.
Carga da máquina (média de 1 min) ao iniciar: mediana 1.22, máxima 2.36.

Falhas, uma a uma (a causa fica no relatório, depois de ler o registro de voo):

| Par | Lado | Posição | Passo | Categoria | Mensagem (início) |
|---|---|---|---|---|---|
