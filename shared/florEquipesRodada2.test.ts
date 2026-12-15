import { describe, expect, it } from "vitest";
import {
  acceptTeamEnvido, bestTeamPoint, callTeamEnvido, callTeamFlor, canTeamFlorAnswer, createTeamGameState, dealTeamHand,
  refuseTeamEnvido, type TeamGameState, type TeamPlayer,
} from "./teamGameEngine";

// PR #70, rodada 2 do GPT (P2-070-01 e P3-070-03). Regra individual do Will: quem tem Flor não aceita nem sobe o Envido
// (só canta a Flor ou recusa). A Flor de um companheiro NÃO restringe quem não tem Flor, e os pontos de Flor nunca
// entram na apuração do Envido (sem exceção nem retorno ao "todos").

const MODES = [
  ["2v2", ["p1", "p2", "p3", "p4"], ["p1", "p3"], ["p2", "p4"]],
  ["3v3", ["p1", "p2", "p3", "p4", "p5", "p6"], ["p1", "p3", "p5"], ["p2", "p4", "p6"]],
] as const;

/** Mesa na 1ª vaza, p1 (equipe A, a mão) com o turno; os pontos de Envido e as Flores são montados à mão. */
function table(mode: "2v2" | "3v3", points: Partial<Record<TeamPlayer, number>>, flor: TeamPlayer[]): TeamGameState {
  const s = dealTeamHand(createTeamGameState(mode, 5));
  const all = s.playerOrder;
  return {
    ...s,
    envidoPoints: Object.fromEntries(all.map(p => [p, points[p] ?? 0])) as TeamGameState["envidoPoints"],
    hasFlor: Object.fromEntries(all.map(p => [p, flor.includes(p)])) as TeamGameState["hasFlor"],
  };
}
const ask = (s: TeamGameState) => callTeamEnvido(s, "p1", "envido"); // p1 (A) pede; responde p2 (B)

describe.each(MODES)("%s: aceitar e subir o Envido, todas as posições da Flor", (mode, seats, teamA, teamB) => {
  const partner = "p4"; // companheiro de p2
  it("sem Flor em ninguém: aceita e sobe como sempre", () => {
    const s = ask(table(mode, { p1: 20, p2: 25 }, []));
    expect(() => acceptTeamEnvido(s, "p2")).not.toThrow();
    expect(() => callTeamEnvido(s, "p2", "real_envido")).not.toThrow();
  });

  it("Flor em quem responde (p2): não aceita nem sobe; canta a Flor ou recusa", () => {
    const s = ask(table(mode, { p1: 20, p2: 33 }, ["p2"]));
    expect(() => acceptTeamEnvido(s, "p2")).toThrow("Flor has priority");
    expect(() => callTeamEnvido(s, "p2", "real_envido")).toThrow("Envido unavailable");
    expect(canTeamFlorAnswer(s, "p2")).toBe(true);
    expect(() => refuseTeamEnvido(s, "p2")).not.toThrow();
    expect(() => callTeamFlor(s, "p2", "flor")).not.toThrow();
  });

  it("Flor só no companheiro: p2 (sem Flor) aceita ou sobe por conta própria, sem erro que revele a Flor do parceiro", () => {
    const s = ask(table(mode, { p1: 20, p2: 22, [partner]: 38 }, [partner]));
    // Aceitar e subir são decisões de p2: nenhuma mensagem de recusa existe para vazar a Flor de p4.
    expect(() => acceptTeamEnvido(s, "p2")).not.toThrow();
    expect(() => callTeamEnvido(s, "p2", "real_envido")).not.toThrow();
    // O parceiro com Flor continua sem poder aceitar nem subir (regra individual) e pode cantar ou recusar.
    expect(() => acceptTeamEnvido(s, partner)).toThrow("Flor has priority");
    expect(() => callTeamEnvido(s, partner, "real_envido")).toThrow("Envido unavailable");
    expect(canTeamFlorAnswer(s, partner)).toBe(true);
    expect(canTeamFlorAnswer(s, "p2")).toBe(false);
    expect(() => refuseTeamEnvido(s, partner)).not.toThrow();
    // A mensagem de recusa de p2 e a de qualquer assento sem Flor são as mesmas: nenhuma.
    const accepted = acceptTeamEnvido(s, "p2");
    // Os 38 de Flor do parceiro não entram: p2 (22) perde para p1 (20)? Não: 22 > 20, vence B com 22, mostra p2.
    expect(accepted.envidoWinner).toBe("B");
    expect(accepted.state.showdown![0]).toMatchObject({ player: "p2", kind: "envido", points: 22 });
    // A Flor do parceiro ficou sem uso: o Envido resolvido a encobre.
    expect(accepted.state.envidoResolved).toBe(true);
    expect(canTeamFlorAnswer(accepted.state, partner)).toBe(false);
  });

  it("Flor nos dois da equipe que responde: nenhum aceita nem sobe; ambos cantam a Flor ou recusam", () => {
    const s = ask(table(mode, { p1: 20 }, ["p2", partner]));
    for (const seat of ["p2", partner] as const) {
      expect(() => acceptTeamEnvido(s, seat)).toThrow("Flor has priority");
      expect(() => callTeamEnvido(s, seat, "real_envido")).toThrow("Envido unavailable");
      expect(canTeamFlorAnswer(s, seat)).toBe(true);
    }
    // Quem não tem Flor na equipe (3×3: p6) ainda decide por si.
    if (mode === "3v3") expect(() => acceptTeamEnvido(s, "p6")).not.toThrow();
    expect(() => refuseTeamEnvido(s, partner)).not.toThrow();
  });

  it("Flor na equipe de quem pede (companheiro de p1): não impede o pedido de p1 e os pontos dela não contam", () => {
    const s0 = table(mode, { p1: 10, p3: 38, p2: 20 }, ["p3"]);
    expect(() => ask(s0)).not.toThrow();
    const s = ask(s0);
    expect(() => callTeamEnvido(s, "p3", "real_envido")).toThrow(); // p3 é da equipe de quem pediu
    const accepted = acceptTeamEnvido(s, "p2");
    // Sem a regra, os 38 de p3 dariam a vitória à equipe A; com ela, B (20) vence A (10).
    expect(accepted.envidoWinner).toBe("B");
    expect(accepted.state.showdown![0].player).toBe("p2");
  });

  it("Flor nos dois lados: p2 e p3 com Flor; quem não tem Flor decide e só os pontos sem Flor contam", () => {
    const s = ask(table(mode, { p1: 18, p2: 38, p3: 38, p4: 21 }, ["p2", "p3"]));
    // B: p2 tem Flor (38) mas só p4 (21) conta; A: p3 tem Flor (38) mas só p1 (18) conta.
    const accepted = acceptTeamEnvido(s, "p4");
    expect(accepted.envidoWinner).toBe("B");
    expect(accepted.state.showdown![0]).toMatchObject({ player: "p4", points: 21 });
  });

  it("empate sem Flor: ganha a equipe da mão e mostra quem vem primeiro na ordem da mesa", () => {
    const s = ask(table(mode, { p1: 25, p2: 25, p3: 38, p4: 25 }, ["p3"]));
    const accepted = acceptTeamEnvido(s, "p2");
    expect(accepted.envidoWinner).toBe("A");
    expect(accepted.state.showdown![0].player).toBe("p1");
  });

  it("pontos: bestTeamPoint ignora a Flor e vale -1 quando a equipe inteira tem Flor", () => {
    const s = table(mode, { p1: 10, p3: 38, p2: 12, p4: 31 }, ["p3", "p4"]);
    expect(bestTeamPoint(s, "A")).toBe(10);
    expect(bestTeamPoint(s, "B")).toBe(12);
    const allFlor = table(mode, { p1: 10, p3: 38, p5: 30 }, [...teamA]);
    expect(bestTeamPoint(allFlor, "A")).toBe(-1);
    expect(seats.length).toBe(mode === "2v2" ? 4 : 6);
    expect(teamB.length).toBe(mode === "2v2" ? 2 : 3);
  });

  it("estado restaurado ou inconsistente (equipe inteira com Flor): o aceite é recusado, nada vira Envido", () => {
    // p1 pediu, mas todos de A têm Flor (estado que as transições normais não produzem): não há Envido a apurar.
    const forged: TeamGameState = { ...ask(table(mode, { p1: 33, p2: 5 }, [])), hasFlor: Object.fromEntries(
      (seats as readonly TeamPlayer[]).map(p => [p, teamA.includes(p as never)])) as TeamGameState["hasFlor"] };
    expect(() => acceptTeamEnvido(forged, "p2")).toThrow("Envido unavailable");
    // Equipe que responde inteira com Flor, aceite por quem (forjado) não tem a marca: também recusado.
    const forgedB: TeamGameState = { ...ask(table(mode, { p1: 33 }, [])), hasFlor: Object.fromEntries(
      (seats as readonly TeamPlayer[]).map(p => [p, teamB.includes(p as never) && p !== "p2"])) as TeamGameState["hasFlor"] };
    // Resta p2 como único sem Flor em B (0 ponto): vale a apuração só dos sem Flor e A (33) vence.
    const result = acceptTeamEnvido(forgedB, "p2");
    expect(result.envidoWinner).toBe("A");
    expect(result.state.showdown![0].player).toBe("p1");
  });
});
