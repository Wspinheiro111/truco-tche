Pares completos: 10 (execuções válidas: 20). Execuções inválidas (servidor não subiu ou banco sem tabelas, antes do script; repetidas uma vez): 0.

| Lado | Execuções | Passou inteira | acesso e Gauchão | carta sem imagem | online 1×1 |
|---|---|---|---|---|---|
| integrado | 10 | 9/10 (90.0%; IC95% 60–98%) | 10/10 (100.0%; IC95% 72–100%) | 10/10 (100.0%; IC95% 72–100%) | 9/10 (90.0%; IC95% 60–98%) |
| main | 10 | 10/10 (100.0%; IC95% 72–100%) | 10/10 (100.0%; IC95% 72–100%) | 10/10 (100.0%; IC95% 72–100%) | 10/10 (100.0%; IC95% 72–100%) |

Pares: ambos passaram / só integrado passou (main falhou) / só main passou (integrado falhou) / ambos falharam; p exato de McNemar (bilateral).

| Medida | ambos | só integrado | só main | nenhum | p |
|---|---|---|---|---|---|
| execução inteira | 9 | 0 | 1 | 0 | 1.000 |
| acesso e Gauchão | 10 | 0 | 0 | 0 | 1.000 |
| carta sem imagem | 10 | 0 | 0 | 0 | 1.000 |
| online 1×1 | 9 | 0 | 1 | 0 | 1.000 |

Ordem (quem rodou primeiro no par): ímpares = integrado primeiro; pares = main primeiro.
- integrado em 1º lugar: 5/5 (100.0%; IC95% 57–100%)
- main em 1º lugar: 5/5 (100.0%; IC95% 57–100%)
- integrado em 2º lugar: 4/5 (80.0%; IC95% 38–96%)
- main em 2º lugar: 5/5 (100.0%; IC95% 57–100%)

Falhas por categoria:

| Categoria | integrado | main |
|---|---|---|
| 1v1-espera-esgotada | 1 | 0 |

Duração das execuções que passaram: mediana 59.9 s, mínimo 48.1 s, máximo 64.5 s.
Carga da máquina (média de 1 min) ao iniciar: mediana 1.56, máxima 2.4.

Falhas, uma a uma (a causa fica no relatório, depois de ler o registro de voo):

| Par | Lado | Posição | Passo | Categoria | Mensagem (início) |
|---|---|---|---|---|---|
| 5 | integrado | 2 | online 1×1 | 1v1-espera-esgotada | Page.wait_for_function: Timeout 15000ms exceeded. [leitura do registro: p1: o histórico guardado não encolheu em nenhum momento gravado / p2 |
