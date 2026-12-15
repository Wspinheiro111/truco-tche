# Controles negativos — rodada 4

Cada mutação foi aplicada ao código, o teste rodou e o arquivo foi restaurado (conferido com `cmp`).

| # | Mutação | Resultado esperado | Resultado obtido |
|---|---------|--------------------|------------------|
| N8 | Remover a chamada `redactRemovedPlayersInBracket` de `updateTournamentProgress` (`server/tournamentDb.ts`) | teste "JSON carregado antes, gravado depois da exclusão" deve falhar | 1 teste falhou (o nome original reaparece) |
| N9 | Tirar `credited-historic` dos tipos padrão de `server/pixReconcile.ts` | os 2 testes da conciliação histórica devem falhar | 2 testes falharam |
| N10 | Reduzir a janela histórica para 31 dias em `server/db.ts` | testes de 40 dias e de limite devem falhar | 2 testes falharam |
