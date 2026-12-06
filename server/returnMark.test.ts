/**
 * Rodada 5 do PR #23 (P2-23-24): a decisão do W.O. a partir da marca de retorno (server/returnMark.ts),
 * sem servidor nem banco, com milissegundos escolhidos. O servidor guarda o prazo da queda; o banco guarda
 * SEGUNDOS e o MySQL arredonda. O caso "no mesmo milissegundo" saiu da repetição 30×: o cenário 6 das duas
 * instâncias (a conexão cai durante a gravação da marca) falhava quando a volta e a queda caíam no mesmo
 * milissegundo, com a máquina disputada, e a partida nunca acabava.
 */
import { describe, expect, it } from "vitest";
import { isOwnEarlierReturn, otherReturnAfter, PRESENCE_KEY, returnCancelsWalkover, returnGenerationOf, returnSupersededBy, withReturnGeneration } from "./returnMark";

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

/**
 * Rodada 6 (P2-23-30): a identidade da volta. A proximidade das marcas não prova de quem é a volta; a
 * geração gravada no snapshot (`onlinePresence`) prova: cada volta confirmada sobe um número por assento.
 */
describe("P2-23-30: a volta é decidida pela geração gravada, não pela proximidade das marcas", () => {
  it("o exemplo do parecer: marca própria 100100, queda 100200, volta de outra instância 100300, coluna 100000 → cancela o W.O.", () => {
    // A instância conhecia a geração 1 (a volta dela) na queda; a outra instância gravou a 2.
    expect(returnCancelsWalkover({ active: true, markMs: 100_000, disconnectedAt: 100_200, ownMark: 100_100, known: 1, stored: 2, own: [1] })).toBe(true);
    // Sem a volta da outra instância, a geração gravada é a mesma da queda: o W.O. vale.
    expect(returnCancelsWalkover({ active: true, markMs: 100_000, disconnectedAt: 100_200, ownMark: 100_100, known: 1, stored: 1, own: [1] })).toBe(false);
  });

  it("só as gerações gravadas por OUTRA instância depois da queda contam", () => {
    expect(otherReturnAfter(1, 1, [1])).toBe(false);
    expect(otherReturnAfter(1, 2, [1])).toBe(true);
    expect(otherReturnAfter(1, 2, [1, 2])).toBe(false); // a 2 é desta instância (gravação que pareceu falhar e entrou)
    expect(otherReturnAfter(1, 3, [2])).toBe(true);     // a 3 é de outra
    expect(otherReturnAfter(0, 0)).toBe(false);
    expect(otherReturnAfter(0, 1)).toBe(true);
  });

  it("com a partida encerrada no banco, nunca cancela", () => {
    expect(returnCancelsWalkover({ active: false, markMs: 100_000, disconnectedAt: 100_200, known: 1, stored: 5 })).toBe(false);
  });

  it("snapshot sem geração (gravado por código antigo): vale a regra antiga do segundo", () => {
    expect(returnCancelsWalkover({ active: true, markMs: 11_000, disconnectedAt: dAt })).toBe(true);
    expect(returnCancelsWalkover({ active: true, markMs: 9_000, disconnectedAt: dAt })).toBe(false);
  });

  it("a geração vive dentro do estado gravado e só aceita inteiros não negativos", () => {
    const state = { phase: "playing" };
    const once = withReturnGeneration(state, "p2", 1);
    const twice = withReturnGeneration(once, "p1", 4);
    expect(state).toEqual({ phase: "playing" }); // não muda o original
    expect(returnGenerationOf(twice, "p2")).toBe(1);
    expect(returnGenerationOf(twice, "p1")).toBe(4);
    expect(twice[PRESENCE_KEY as keyof typeof twice]).toEqual({ p1: 4, p2: 1 });
    expect(returnGenerationOf({ phase: "playing" }, "p1")).toBeUndefined();
    for (const bad of [-1, 1.5, "2", null, Number.NaN]) expect(returnGenerationOf({ [PRESENCE_KEY]: { p1: bad } }, "p1")).toBeUndefined();
    expect(returnGenerationOf(null, "p1")).toBeUndefined();
  });
});

/**
 * P2-23-30, resíduo (rodada 7): a ordem de GRAVAÇÃO das voltas não é a ordem da presença. O caso do parecer, só com
 * a regra: A tem uma volta antiga pendente, o jogador cai da A (prazo da A conhecendo a geração 0) e volta pela B.
 */
describe("rodada 7: uma volta pendente que acha uma geração maior no banco cede?", () => {
  it("o exemplo do parecer: a tarefa antiga da A grava a geração 1 primeiro; a B (viva) NÃO cede e grava a 2; a A, no prazo, acha a 2", () => {
    // Antes (rodada 6) a B cedia só por achar uma geração acima da sua base, e a A via só a própria geração 1.
    expect(returnSupersededBy({ dropped: false, base: 0, stored: 1 })).toBe(false);
    expect(returnCancelsWalkover({ active: true, markMs: 0, disconnectedAt: dAt, known: 0, stored: 1, own: [1] }), "sem a volta própria da B: W.O. indevido").toBe(false);
    expect(returnCancelsWalkover({ active: true, markMs: 0, disconnectedAt: dAt, known: 0, stored: 2, own: [1] }), "com a volta própria da B: o W.O. é cancelado").toBe(true);
  });

  it("a ordem inversa: a B grava a 1 primeiro; a tarefa antiga da A (conexão já caída) cede, e uma queda nova na B continua valendo", () => {
    expect(returnSupersededBy({ dropped: true, base: 0, stored: 1 })).toBe(true);
    expect(returnCancelsWalkover({ active: true, markMs: 0, disconnectedAt: dAt, known: 1, stored: 1, own: [1] }), "o prazo da queda nova na B").toBe(false);
  });

  it("sem geração nova no banco, ninguém cede (a volta grava a sua)", () => {
    expect(returnSupersededBy({ dropped: true, base: 2, stored: 2 })).toBe(false);
    expect(returnSupersededBy({ dropped: false, base: 2, stored: 2 })).toBe(false);
  });

  it("a identidade única de cada gravação de volta fica no estado e não muda a geração", () => {
    const fromA = withReturnGeneration({ phase: "playing" }, "p1", 1, "op-da-A");
    const fromB = withReturnGeneration({ phase: "playing" }, "p1", 1, "op-da-B");
    expect(returnGenerationOf(fromA, "p1")).toBe(1);
    expect(returnGenerationOf(fromB, "p1")).toBe(1);
    // Mesma versão, mesmo estado, mesma geração: os snapshots ainda são diferentes (a confirmação de uma resposta
    // perdida compara o snapshot inteiro).
    expect(JSON.stringify(fromA)).not.toBe(JSON.stringify(fromB));
    const both = withReturnGeneration(fromA, "p2", 3, "op-p2");
    expect(both[PRESENCE_KEY as keyof typeof both]).toEqual({ p1: 1, p2: 3, op: { p1: "op-da-A", p2: "op-p2" } });
  });
});
