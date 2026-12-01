# PR #14, rodada 5: evidências

Mesmo script (`scripts/e2e-fluxos-segundo-pr.cjs`) rodado nas duas revisões, com o mesmo banco local.

- `head.log`: código desta rodada. 74 de 74 (as 66 anteriores e 8 novas).
- `prev-c7d89e6.log`: SHA auditado na rodada 4. 70 de 74. As 4 falhas são todas do P2-14-05 residual: B termina antes de o resultado de A chegar, e o resultado de A ("Derrota … Você saiu") aparece por cima da vitória de B, ou depois de o resultado de B ser fechado. Isso vale tanto para a mesa criada quanto para a mesa existente.
