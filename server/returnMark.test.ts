/**
 * Rodada 5 do PR #23 (P2-23-24): a decisão do W.O. a partir da marca de retorno (server/returnMark.ts),
 * sem servidor nem banco, com milissegundos escolhidos. O servidor guarda o prazo da queda; o banco guarda
 * SEGUNDOS e o MySQL arredonda. O caso "no mesmo milissegundo" saiu da repetição 30×: o cenário 6 das duas
 * instâncias (a conexão cai durante a gravação da marca) falhava quando a volta e a queda caíam no mesmo
 * milissegundo, com a máquina disputada, e a partida nunca acabava.
 */
import { describe, expect, it } from "vitest";
import { isOwnEarlierReturn, returnCancelsWalkover } from "./returnMark";

// A queda é aos 10,5 s (o segundo da queda é o 10).
const dAt = 10_500;

describe("returnCancelsWalkover: a marca gravada prova que o jogador voltou depois da queda?", () => {
  it("sem marca, ou com a partida já encerrada no banco: não", () => {
    expect(returnCancelsWalkover({ active: true, markMs: 0, disconnectedAt: dAt })).toBe(false);
    expect(returnCancelsWalkover({ active: false, markMs: 12_000, disconnectedAt: dAt })).toBe(false);
  });

  it("marca de outra instância no segundo da queda ou depois: sim (o erro favorece quem volta)", () => {
    expect(returnCancelsWalkover({ active: true, markMs: 11_000, disconnectedAt: dAt })).toBe(true);
    expect(returnCancelsWalkover({ active: true, markMs: 10_000, disconnectedAt: dAt })).toBe(true); // mesmo segundo, 0,5 s "antes"
  });

  it("marca de mais de um segundo antes da queda (de uma volta antiga): não", () => {
    expect(returnCancelsWalkover({ active: true, markMs: 9_999, disconnectedAt: dAt })).toBe(false);
    expect(returnCancelsWalkover({ active: true, markMs: 5_000, disconnectedAt: dAt })).toBe(false);
  });

  it("a marca que ESTA instância gravou para uma volta anterior à queda não vale, arredondada para cima ou para baixo", () => {
    // volta aos 10,1 s, a coluna truncou para 10 s
    expect(returnCancelsWalkover({ active: true, markMs: 10_000, disconnectedAt: dAt, ownMark: 10_100 })).toBe(false);
    // volta aos 9,7 s, a coluna arredondou para 10 s
    expect(returnCancelsWalkover({ active: true, markMs: 10_000, disconnectedAt: dAt, ownMark: 9_700 })).toBe(false);
    // volta aos 10,4 s, a coluna arredondou para 10 s
    expect(returnCancelsWalkover({ active: true, markMs: 10_000, disconnectedAt: dAt, ownMark: 10_400 })).toBe(false);
  });

  it("REGRESSÃO (repetição 30×): a volta e a queda no MESMO milissegundo: a marca é a da volta própria, e o W.O. vale", () => {
    // volta e queda aos 10,5 s; a coluna arredondou a marca para 11 s. Com `ownMark < disconnectedAt` a marca
    // deixava de ser reconhecida como a própria, e o prazo da queda nova a tratava como uma volta posterior.
    expect(isOwnEarlierReturn(10_500, 11_000, dAt)).toBe(true);
    expect(returnCancelsWalkover({ active: true, markMs: 11_000, disconnectedAt: dAt, ownMark: 10_500 })).toBe(false);
    // e o mesmo na primeira metade do segundo (a coluna truncou para 10 s)
    expect(returnCancelsWalkover({ active: true, markMs: 10_000, disconnectedAt: 10_300, ownMark: 10_300 })).toBe(false);
  });

  it("uma volta própria DEPOIS da queda (marca posterior ao instante dela) vale como volta", () => {
    expect(isOwnEarlierReturn(10_600, 11_000, dAt)).toBe(false);
    expect(returnCancelsWalkover({ active: true, markMs: 11_000, disconnectedAt: dAt, ownMark: 10_600 })).toBe(true);
  });

  it("outra volta, em outra instância, a mais de 1 s da marca própria antiga: vale como volta", () => {
    // marca própria antiga aos 10,1 s; a queda atual é aos 12,5 s; outra instância gravou 13 s
    expect(returnCancelsWalkover({ active: true, markMs: 13_000, disconnectedAt: 12_500, ownMark: 10_100 })).toBe(true);
    // exatamente 1 s de distância já não é "a nossa" (a tolerância é estrita: menos de 1 s)
    expect(isOwnEarlierReturn(10_000, 11_000, dAt)).toBe(false);
    expect(isOwnEarlierReturn(10_000, 10_999, dAt)).toBe(true);
  });
});
