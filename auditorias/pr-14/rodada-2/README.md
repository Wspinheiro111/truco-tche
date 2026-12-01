# PR #14 — Rodada 2 — Evidências

Gerados com `scripts/e2e-fluxos-segundo-pr.cjs` (servidor e banco locais, contas de teste novas a cada execução):

- `head.log`: este código. `BASE_URL=http://localhost:3001 node scripts/e2e-fluxos-segundo-pr.cjs` → 46 de 46.
- `prev-a0f8f6d.log`: o mesmo script contra o SHA auditado na rodada 1 (`a0f8f6d`, em outra porta) → 31 de 46. As 15 falhas são todas dos seis achados (P2-14-01 a P2-14-05 e P3-14-01).

Os `.log` foram adicionados à força porque o `.gitignore` ignora `*.log`.
