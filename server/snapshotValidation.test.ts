/**
 * P3-23-27 (rodada 5 do PR #23): o que o servidor aceita como "estado de partida" ao confirmar uma
 * sala marcada com o que o banco guarda. Duas metades:
 *
 *  - SEM QUEBRAR O QUE É VÁLIDO: toda fase, toda mão, todo placar que o motor real produz (1×1, duplas e
 *    trios, milhares de jogadas aleatórias) passa pelo validador, com ou sem os campos opcionais.
 *  - RECUSAR O QUE NENHUMA VERSÃO GRAVA: conteúdo sintaticamente válido (JSON com `phase` texto) mas sem
 *    sentido: tipo de partida trocado, fase desconhecida, placar, jogadores, turno, mãos, mesa, vazas,
 *    nível do Truco, vencedor e encerramento incoerentes.
 */
import { describe, expect, it } from "vitest";
import * as engine from "../shared/gameEngine";
import * as teamEngine from "../shared/teamGameEngine";
import { storedStateProblem } from "./snapshotValidation";

type Any = Record<string, any>;
const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value));
const stateOf = (result: unknown): Any => ((result as Any)?.state ?? result) as Any;

/** Uma sequência de jogadas aleatórias (algumas ilegais, que o motor recusa); devolve todo estado visitado. */
function playout1v1(seed: number): Any[] {
  let rng = seed;
  const random = (n: number) => { rng = (rng * 1664525 + 1013904223) % 4294967296; return rng % n; };
  let state: Any = engine.dealHand(engine.createGameState(seed), engine.makeDeckSeeded(seed));
  const seen: Any[] = [clone(state)];
  for (let step = 0; step < 400 && state.phase !== "game_over"; step++) {
    const player = state.turn as "p1" | "p2";
    const other = player === "p1" ? "p2" : "p1";
    try {
      const pick = random(12);
      let next: unknown = null;
      if (state.phase === "between_hands") next = engine.dealHand(state as engine.GameState, engine.makeDeckSeeded(random(1_000_000)));
      else if (state.phase === "playing" && pick < 7 && state.hands[player].length) next = engine.playCard(state as engine.GameState, player, state.hands[player][random(state.hands[player].length)].id);
      else if (state.phase === "playing" && pick === 7) next = engine.callTruco(state as engine.GameState, player);
      else if (state.phase === "playing" && pick === 8) next = engine.callEnvido(state as engine.GameState, player, "envido");
      else if (state.phase === "playing" && pick === 9 && state.hasFlor[player]) next = engine.callFlor(state as engine.GameState, player, "flor");
      else if (state.phase === "playing" && pick === 10) next = engine.fold(state as engine.GameState, player);
      else if (state.phase === "truco_neg") next = pick < 6 ? engine.acceptTruco(state as engine.GameState, other) : pick < 8 ? engine.refuseTruco(state as engine.GameState, other) : engine.raiseTruco(state as engine.GameState, other);
      else if (state.phase === "envido_neg") next = pick < 6 ? engine.acceptEnvido(state as engine.GameState, other) : engine.refuseEnvido(state as engine.GameState, other);
      else if (state.phase === "flor_neg") next = pick < 6 ? engine.acceptFlor(state as engine.GameState, other) : engine.refuseFlor(state as engine.GameState, other);
      if (!next) continue;
      state = stateOf(next);
      seen.push(clone(state));
    } catch { /* jogada ilegal: o motor recusou, o estado não mudou */ }
  }
  return seen;
}

function playoutTeam(mode: "2v2" | "3v3", seed: number): Any[] {
  let rng = seed;
  const random = (n: number) => { rng = (rng * 1664525 + 1013904223) % 4294967296; return rng % n; };
  let state: Any = teamEngine.dealTeamHand(teamEngine.createTeamGameState(mode, seed), engine.makeDeckSeeded(seed));
  const seen: Any[] = [clone(state)];
  for (let step = 0; step < 500 && state.phase !== "game_over"; step++) {
    const player = state.turn as teamEngine.TeamPlayer;
    try {
      const pick = random(12);
      const order = state.playerOrder as teamEngine.TeamPlayer[];
      const opponent = order.find(seat => state.teams[seat] !== state.teams[player])!;
      let next: unknown = null;
      if (state.phase === "between_hands") next = teamEngine.dealTeamHand(state as teamEngine.TeamGameState, engine.makeDeckSeeded(random(1_000_000)));
      else if (state.phase === "playing" && pick < 8 && state.hands[player].length) next = teamEngine.playTeamCard(state as teamEngine.TeamGameState, player, state.hands[player][random(state.hands[player].length)].id);
      else if (state.phase === "playing" && pick === 8) next = teamEngine.callTeamTruco(state as teamEngine.TeamGameState, player);
      else if (state.phase === "playing" && pick === 9) next = teamEngine.callTeamEnvido(state as teamEngine.TeamGameState, player, "envido");
      else if (state.phase === "truco_neg") next = pick < 6 ? teamEngine.acceptTeamTruco(state as teamEngine.TeamGameState, opponent) : teamEngine.refuseTeamTruco(state as teamEngine.TeamGameState, opponent);
      else if (state.phase === "envido_neg") next = pick < 6 ? teamEngine.acceptTeamEnvido(state as teamEngine.TeamGameState, opponent) : teamEngine.refuseTeamEnvido(state as teamEngine.TeamGameState, opponent);
      if (!next) continue;
      state = stateOf(next);
      seen.push(clone(state));
    } catch { /* jogada ilegal */ }
  }
  return seen;
}

describe("P3-23-27: o que o motor real grava sempre é aceito (nenhum snapshot válido é quebrado)", () => {
  it("1×1: 40 partidas aleatórias, todas as fases visitadas, todo estado aceito", () => {
    const phases = new Set<string>();
    let total = 0;
    for (let seed = 1; seed <= 40; seed++) {
      for (const state of playout1v1(seed)) {
        phases.add(state.phase);
        total += 1;
        expect(storedStateProblem(state, "1v1", state.phase === "game_over" ? "finished" : "active"), `semente ${seed}, fase ${state.phase}`).toBeNull();
      }
    }
    expect(total).toBeGreaterThan(400);
    for (const phase of ["playing", "truco_neg", "between_hands"]) expect(phases.has(phase), `a fase ${phase} não apareceu nos jogos aleatórios`).toBe(true);
  });

  it.each(["2v2", "3v3"] as const)("%s: 80 partidas aleatórias, todo estado aceito", mode => {
    let total = 0;
    for (let seed = 1; seed <= 80; seed++) {
      for (const state of playoutTeam(mode, seed)) {
        total += 1;
        expect(storedStateProblem(state, "team", state.phase === "game_over" ? "finished" : "active"), `semente ${seed}, fase ${state.phase}`).toBeNull();
      }
    }
    expect(total).toBeGreaterThan(300);
  });

  it("estado inicial (sala esperando), partida encerrada e snapshot antigo sem campos opcionais continuam aceitos", () => {
    const waiting = engine.createGameState(7);
    expect(storedStateProblem(waiting, "1v1", "active")).toBeNull();
    expect(storedStateProblem(teamEngine.createTeamGameState("2v2", 7), "team", "active")).toBeNull();
    // P3-23-32 (rodada 6): o relógio da vez (`turnStartedAt`/`turnTimeoutMs`) existe em todo snapshot já gravado
    // (o motor o tem desde 2026-08-13; a tabela de snapshots é de 2026-08-15). Na espera e no fim, a ausência
    // continua aceita; numa fase em que a vez corre, não (ver os casos recusados abaixo).
    const old: Any = clone(engine.dealHand(engine.createGameState(9), engine.makeDeckSeeded(9)));
    delete old.turnStartedAt;
    delete old.turnTimeoutMs;
    const waitingWithoutClock: Any = clone(waiting);
    delete waitingWithoutClock.turnStartedAt;
    delete waitingWithoutClock.turnTimeoutMs;
    expect(storedStateProblem(waitingWithoutClock, "1v1", "active")).toBeNull();
    // Placar acima da meta (o motor não corta o placar) e encerramento com vencedor, com e sem o relógio.
    const over: Any = { ...clone(old), phase: "game_over", winner: "p2", score: { p1: 9, p2: 15 } };
    expect(storedStateProblem(over, "1v1", "finished")).toBeNull();
    expect(storedStateProblem({ ...over, turnStartedAt: 1_700_000_000_000, turnTimeoutMs: 30_000 }, "1v1", "finished")).toBeNull();
    // Sem pedir o tipo esperado (leitura sem contexto) o validador aceita os dois tipos.
    expect(storedStateProblem(clone(engine.dealHand(engine.createGameState(9), engine.makeDeckSeeded(9))))).toBeNull();
    expect(storedStateProblem(teamEngine.dealTeamHand(teamEngine.createTeamGameState("3v3", 3), engine.makeDeckSeeded(3)))).toBeNull();
  });
});

describe("P3-23-32: snapshot incompleto ou incoerente com a situação da linha é recusado", () => {
  const playing = (): Any => clone(engine.dealHand(engine.createGameState(21), engine.makeDeckSeeded(21)));
  const team = (): Any => clone(teamEngine.dealTeamHand(teamEngine.createTeamGameState("2v2", 21), engine.makeDeckSeeded(21)));

  it("o exemplo do parecer: partida em andamento sem o relógio da vez", () => {
    const state = { phase: "playing", turn: "p1", score: { p1: 0, p2: 0 }, hands: { p1: [], p2: [] }, table: [], roundWins: [], trucoLevel: 1 };
    expect(storedStateProblem(state, "1v1", "active")).toMatch(/turnStartedAt ausente/);
    expect(storedStateProblem({ ...state, turnStartedAt: 1_700_000_000_000 }, "1v1", "active")).toMatch(/turnTimeoutMs ausente/);
    expect(storedStateProblem({ ...state, turnStartedAt: 1_700_000_000_000, turnTimeoutMs: 30_000 }, "1v1", "active")).toBeNull();
  });

  it("o exemplo do parecer: linha ATIVA com a partida encerrada (fim com vencedor)", () => {
    const over = { ...playing(), phase: "game_over", winner: "p1" };
    expect(storedStateProblem(over, "1v1", "active")).toMatch(/linha ativa com a partida encerrada/);
    expect(storedStateProblem({ ...team(), phase: "game_over", winner: "A" }, "team", "active")).toMatch(/linha ativa/);
    // Os dois sentidos: encerrada na linha exige o fim no estado, e o fim no estado exige a linha encerrada.
    expect(storedStateProblem(over, "1v1", "finished")).toBeNull();
    expect(storedStateProblem(playing(), "1v1", "finished")).toMatch(/encerrada com a partida em andamento/);
    // Outra situação de linha (abandonada) e leitura sem a situação: como antes.
    expect(storedStateProblem(over, "1v1", "abandoned")).toBeNull();
    expect(storedStateProblem(over, "1v1")).toBeNull();
  });

  it.each(["playing", "truco_neg", "envido_neg", "flor_neg", "between_hands"])("fase %s: sem turnStartedAt ou sem turnTimeoutMs, recusado (1×1 e equipes)", phase => {
    for (const field of ["turnStartedAt", "turnTimeoutMs"]) {
      const single: Any = { ...playing(), phase };
      delete single[field];
      expect(storedStateProblem(single, "1v1", "active"), `1×1 ${field}`).toMatch(/ausente numa partida em andamento/);
      const group: Any = { ...team(), phase };
      group[field] = null;
      expect(storedStateProblem(group, "team", "active"), `equipes ${field}`).toMatch(/ausente numa partida em andamento/);
    }
  });

  it.each([
    ["turnStartedAt zero", { turnStartedAt: 0 }],
    ["turnStartedAt negativo", { turnStartedAt: -5 }],
    ["turnTimeoutMs zero", { turnTimeoutMs: 0 }],
    ["turnTimeoutMs negativo", { turnTimeoutMs: -30_000 }],
    ["turnTimeoutMs NaN", { turnTimeoutMs: Number.NaN }],
  ] as const)("relógio inválido: %s", (_label, patch) => {
    expect(storedStateProblem({ ...playing(), ...patch }, "1v1", "active")).toMatch(/inválido/);
    expect(storedStateProblem({ ...engine.createGameState(3), ...patch }, "1v1", "active"), "na espera, se vier, também tem de valer").toMatch(/inválido/);
  });

  it("a identidade da volta (P2-23-30, `onlinePresence`) não muda o que é aceito", () => {
    expect(storedStateProblem({ ...playing(), onlinePresence: { p1: 3 } }, "1v1", "active")).toBeNull();
  });
});

describe("P3-23-33: na espera e no fim, só a AUSÊNCIA do relógio é opcional; null é recusado", () => {
  // As duas fases em que a vez não corre, no 1×1 e nas equipes, com a situação de linha que cada uma tem.
  const cases = [
    { label: "1×1 na espera", kind: "1v1" as const, status: "active", state: (): Any => clone(engine.createGameState(5)) },
    { label: "1×1 encerrada", kind: "1v1" as const, status: "finished", state: (): Any => ({ ...clone(engine.dealHand(engine.createGameState(5), engine.makeDeckSeeded(5))), phase: "game_over", winner: "p1" }) },
    { label: "equipes na espera", kind: "team" as const, status: "active", state: (): Any => clone(teamEngine.createTeamGameState("2v2", 5)) },
    { label: "equipes encerrada", kind: "team" as const, status: "finished", state: (): Any => ({ ...clone(teamEngine.dealTeamHand(teamEngine.createTeamGameState("2v2", 5), engine.makeDeckSeeded(5))), phase: "game_over", winner: "A" }) },
  ];

  it.each(cases)("$label: campo ausente ou número positivo é aceito; null, zero, negativo e texto são recusados", ({ kind, status, state }) => {
    for (const field of ["turnStartedAt", "turnTimeoutMs"]) {
      const absent = state();
      delete absent[field];
      expect(storedStateProblem(absent, kind, status), `${field} ausente`).toBeNull();
      expect(storedStateProblem({ ...state(), [field]: 30_000 }, kind, status), `${field} positivo`).toBeNull();
      for (const bad of [null, 0, -1, "30000"]) {
        expect(storedStateProblem({ ...state(), [field]: bad }, kind, status) ?? "aceito", `${field} = ${JSON.stringify(bad)}`).toMatch(new RegExp(`${field} inválido`));
      }
    }
  });

  it("o exemplo do parecer: null explícito nos dois campos, na espera e no fim", () => {
    expect(storedStateProblem({ ...clone(engine.createGameState(5)), turnStartedAt: null, turnTimeoutMs: null }, "1v1", "active") ?? "aceito").toMatch(/turnStartedAt inválido/);
    const over = { ...clone(engine.dealHand(engine.createGameState(5), engine.makeDeckSeeded(5))), phase: "game_over", winner: "p2" };
    expect(storedStateProblem({ ...over, turnStartedAt: null }, "1v1", "finished") ?? "aceito").toMatch(/turnStartedAt inválido/);
    expect(storedStateProblem({ ...over, turnTimeoutMs: null }, "1v1", "finished") ?? "aceito").toMatch(/turnTimeoutMs inválido/);
  });
});

describe("P3-23-27: conteúdo sintaticamente válido, mas sem sentido de partida, é recusado", () => {
  const base = (): Any => clone(engine.dealHand(engine.createGameState(11), engine.makeDeckSeeded(11)));
  const teamBase = (mode: "2v2" | "3v3" = "2v2"): Any => clone(teamEngine.dealTeamHand(teamEngine.createTeamGameState(mode, 11), engine.makeDeckSeeded(11)));

  const invalid1v1: Array<[string, (state: Any) => void]> = [
    ["fase desconhecida", state => { state.phase = "banana"; }],
    ["fase de outro tipo (texto vazio)", state => { state.phase = ""; }],
    ["tipo de partida desconhecido", state => { state.kind = "solo"; }],
    ["placar negativo", state => { state.score.p1 = -1; }],
    ["placar fracionário", state => { state.score.p2 = 2.5; }],
    ["placar absurdo", state => { state.score.p1 = 1_000_000; }],
    ["placar sem um dos lados", state => { delete state.score.p2; }],
    ["placar com texto", state => { state.score.p1 = "7"; }],
    ["vez de um assento que não existe", state => { state.turn = "p3"; }],
    ["vez ausente", state => { delete state.turn; }],
    ["mão com mais de 3 cartas", state => { state.hands.p1 = [...state.hands.p1, ...state.hands.p2]; }],
    ["mão ausente", state => { delete state.hands.p2; }],
    ["mãos que não são lista", state => { state.hands.p1 = "AAA"; }],
    ["carta sem id", state => { state.hands.p1[0] = { rank: 1, suit: "Ouros" }; }],
    ["carta com rank em texto", state => { state.hands.p1[0].rank = "um"; }],
    ["mesa que não é lista", state => { state.table = {}; }],
    ["jogada na mesa de um assento inexistente", state => { state.table = [{ card: state.hands.p1[0], player: "p9" }]; }],
    ["vaza inválida", state => { state.roundWins = ["p1", "tie"]; }],
    ["vazas ausentes", state => { delete state.roundWins; }],
    ["nível do Truco 0", state => { state.trucoLevel = 0; }],
    ["nível do Truco 5", state => { state.trucoLevel = 5; }],
    ["nível do Truco fracionário", state => { state.trucoLevel = 1.5; }],
    ["cronômetro que não é número", state => { state.turnTimeoutMs = "30000"; }],
    ["cronômetro infinito", state => { state.turnStartedAt = Infinity; }],
    ["vencedor numa partida em andamento", state => { state.winner = "p1"; }],
    ["partida encerrada sem vencedor", state => { state.phase = "game_over"; state.winner = null; }],
    ["partida encerrada com vencedor que não é jogador", state => { state.phase = "game_over"; state.winner = "A"; }],
    ["objeto sem os campos do motor", state => { for (const key of Object.keys(state)) if (key !== "phase") delete state[key]; }],
  ];
  it.each(invalid1v1)("1×1: %s", (_label, mutate) => {
    const state = base();
    mutate(state);
    const problem = storedStateProblem(state, "1v1", "active");
    expect(problem, "o estado sem sentido foi aceito").not.toBeNull();
    expect(typeof problem).toBe("string");
  });

  const invalidTeam: Array<[string, (state: Any) => void]> = [
    ["modo desconhecido", state => { state.mode = "5v5"; }],
    ["ordem com menos assentos", state => { state.playerOrder = state.playerOrder.slice(0, 3); }],
    ["ordem com assento repetido", state => { state.playerOrder[1] = state.playerOrder[0]; }],
    ["assento inventado", state => { state.playerOrder[0] = "p9"; }],
    ["equipe inexistente", state => { state.teams.p1 = "C"; }],
    ["equipes ausentes", state => { delete state.teams; }],
    ["placar de equipe com chave de jogador", state => { state.score = { p1: 0, p2: 0 }; }],
    ["vez de quem não está na mesa", state => { state.turn = "p6"; }],
    ["mão de um assento ausente", state => { delete state.hands.p2; }],
    ["vencedor de equipe inexistente", state => { state.phase = "game_over"; state.winner = "p1"; }],
  ];
  it.each(invalidTeam)("equipes: %s", (_label, mutate) => {
    const state = teamBase();
    mutate(state);
    expect(storedStateProblem(state, "team", "active"), "o estado sem sentido foi aceito").not.toBeNull();
  });

  it("tipo de partida trocado: estado de duplas numa sala 1×1 e o contrário", () => {
    expect(storedStateProblem(teamBase(), "1v1", "active")).toMatch(/tipo de partida/);
    expect(storedStateProblem(base(), "team", "active")).toMatch(/tipo de partida/);
  });

  it("encerrada na linha, em andamento no estado: a linha e o conteúdo não se contradizem", () => {
    expect(storedStateProblem(base(), "1v1", "finished")).toMatch(/encerrada/);
    expect(storedStateProblem({ ...base(), phase: "game_over", winner: "p2" }, "1v1", "finished")).toBeNull();
  });

  it.each([null, undefined, 42, "texto", true, [], [1, 2, 3]])("valor que não é objeto de partida (%j)", value => {
    expect(storedStateProblem(value, "1v1", "active")).not.toBeNull();
  });
});
