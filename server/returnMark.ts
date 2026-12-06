/**
 * P2-23-24 (rodada 5). A decisão do W.O. a partir da marca de retorno, sem nada de servidor.
 *
 * A instância que guarda o prazo de reconexão de um jogador lê a marca gravada no banco
 * (`player1ReconnectedAt` / `player2ReconnectedAt`) e decide se ela prova que o jogador voltou
 * DEPOIS de cair. A coluna guarda SEGUNDOS, e o MySQL ARREDONDA o que recebe em milissegundos
 * (09,7 s vira 10 s; 09,4 s vira 09 s), então a comparação trabalha com essa tolerância:
 *
 *  - a marca vale como "voltou depois de cair" se o seu segundo é igual ou posterior ao segundo da
 *    queda (o erro favorece quem volta, nunca o contrário);
 *  - exceção: a marca que ESTA instância gravou para uma volta ANTERIOR à queda atual, ou no mesmo
 *    milissegundo dela, não prova uma volta depois da queda nova. A instância sabe a ordem em
 *    milissegundos (`room.returnMarkedAt`); a marca do banco é a dela se está a menos de 1 s do
 *    valor que ela gravou, para cima (arredondou) ou para baixo (truncou).
 *
 * "No mesmo milissegundo" conta como anterior: a queda de um socket vem sempre DEPOIS da volta desse
 * mesmo socket, e o relógio só tem milissegundos (com a máquina disputada, a volta e a queda caem no
 * mesmo). A repetição 30× da rodada 5 achou isso: com `<` no lugar de `<=`, o prazo da queda nova
 * tratava a própria volta como uma volta posterior e a partida nunca acabava (logs 87 e 89).
 */
export const RETURN_MARK_TOLERANCE_MS = 1_000;

/** A marca do banco é a que esta instância gravou para uma volta anterior (ou simultânea) à queda atual? */
export function isOwnEarlierReturn(ownMark: number | undefined, markMs: number, disconnectedAt: number): boolean {
  return ownMark !== undefined && ownMark <= disconnectedAt && Math.abs(markMs - ownMark) < RETURN_MARK_TOLERANCE_MS;
}

/**
 * A marca gravada prova que o jogador voltou depois desta queda (por outra instância ou por esta, mais
 * tarde), então o W.O. não vale? `markMs` é 0 quando não há marca; `active` é a partida ainda ativa no banco.
 */
export function returnCancelsWalkover(input: { active: boolean; markMs: number; disconnectedAt: number; ownMark?: number }): boolean {
  const { active, markMs, disconnectedAt, ownMark } = input;
  return active
    && markMs > 0
    && markMs >= Math.floor(disconnectedAt / 1_000) * 1_000
    && !isOwnEarlierReturn(ownMark, markMs, disconnectedAt);
}
