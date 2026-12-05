Pares completos: 30 (execuções válidas: 60). Execuções inválidas (servidor não subiu ou banco sem tabelas, antes do script; repetidas uma vez): 0.

| Lado | Execuções | Passou inteira | detector transitório | acesso e Gauchão | carta sem imagem | online 1×1 |
|---|---|---|---|---|---|---|
| main23 | 30 | 30/30 (100.0%; IC95% 89–100%) | 30/30 (100.0%; IC95% 89–100%) | 30/30 (100.0%; IC95% 89–100%) | 30/30 (100.0%; IC95% 89–100%) | 30/30 (100.0%; IC95% 89–100%) |
| int23 | 30 | 30/30 (100.0%; IC95% 89–100%) | 30/30 (100.0%; IC95% 89–100%) | 30/30 (100.0%; IC95% 89–100%) | 30/30 (100.0%; IC95% 89–100%) | 30/30 (100.0%; IC95% 89–100%) |

Pares: ambos passaram / só main23 passou (int23 falhou) / só int23 passou (main23 falhou) / ambos falharam; p exato de McNemar (bilateral).

| Medida | ambos | só main23 | só int23 | nenhum | p |
|---|---|---|---|---|---|
| execução inteira | 30 | 0 | 0 | 0 | 1.000 |
| só estado final e o resto (ignora o monitor transitório) | 30 | 0 | 0 | 0 | 1.000 |
| só inconsistência transitória (monitor e etiquetas logo após o resultado) | 30 | 0 | 0 | 0 | 1.000 |
| detector transitório | 30 | 0 | 0 | 0 | 1.000 |
| acesso e Gauchão | 30 | 0 | 0 | 0 | 1.000 |
| carta sem imagem | 30 | 0 | 0 | 0 | 1.000 |
| online 1×1 | 30 | 0 | 0 | 0 | 1.000 |

Ordem (quem rodou primeiro no par): ímpares = main23 primeiro; pares = int23 primeiro.
- main23 em 1º lugar: 15/15 (100.0%; IC95% 80–100%)
- int23 em 1º lugar: 15/15 (100.0%; IC95% 80–100%)
- main23 em 2º lugar: 15/15 (100.0%; IC95% 80–100%)
- int23 em 2º lugar: 15/15 (100.0%; IC95% 80–100%)

Falhas por categoria:

| Categoria | main23 | int23 |
|---|---|---|

Falhas por tipo (uma execução pode ter mais de um; sem tipo = script de antes da rodada 4 ou passo que não é o 1×1):

| Tipo | main23 | int23 |
|---|---|---|

Duração das execuções que passaram: mediana 59.8 s, mínimo 44.4 s, máximo 69.1 s.
Carga da máquina (média de 1 min) ao iniciar: mediana 1.1, máxima 1.89.

Falhas, uma a uma (a causa fica no relatório, depois de ler o registro de voo):

| Par | Lado | Posição | Passo | Categoria | Mensagem (início) |
|---|---|---|---|---|---|
