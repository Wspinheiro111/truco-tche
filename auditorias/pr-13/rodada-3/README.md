# Evidências da rodada 3 da auditoria do PR 13

Arquivos gerados por `scripts/e2e-contraste-mensagens.cjs` (Playwright + servidor local com MySQL), dois temas (claro e escuro) e quatro larguras (1280, 320, 390 e 430 px).

| Arquivo | Versão medida | Como foi gerado |
|---|---|---|
| `base.json`, `base.log` | base publicada `9e77d26` | `BASE_URL=<base> SAIDA=base.json node scripts/e2e-contraste-mensagens.cjs` |
| `head.json`, `head.log` | código deste commit | `BASE_URL=<pr> SAIDA=head.json COMPARAR=base.json node scripts/e2e-contraste-mensagens.cjs` |
| `prev.json`, `prev.log` | SHA da rodada 2 `b23a21a` (só 390 px) | mesmo comando, `LARGURAS=390` |
| `pre-existentes.md` | lista dos problemas que já existiam na base, por elemento | extraído de `head.log` |

Cada problema no JSON tem `el` (caminho estável do elemento), `text` (texto completo), `kind`, `ratio` e `min`. O comparador está em `scripts/lib/comparar-contraste.cjs`, com testes em `scripts/lib/comparar-contraste.test.cjs` (`node --test`).

Estes arquivos são só evidência de auditoria e podem ser removidos antes do merge, se preferirem.
