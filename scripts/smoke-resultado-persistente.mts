/**
 * Obrigação persistente do resultado (rodada 5), contra um MySQL real e descartável.
 *
 * Usa o código de verdade (`settleOnlineResult`, `sweepOnlineResults` e a aplicação da
 * chave do servidor). A concorrência abre processos separados, cada um com o seu pool
 * de conexões, como várias instâncias do servidor sobre o mesmo banco.
 *
 *   RESULT_SMOKE_DISPOSABLE_DB=1 DATABASE_URL=mysql://... npx tsx scripts/smoke-resultado-persistente.mts
 */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { eq, sql } from "drizzle-orm";
import { activeOnlineGames, onlineMatches, onlineRooms, onlineTournaments, users } from "../drizzle/schema";
import { getDb } from "../server/db";
import { newOnlineResultObligation, readOnlineResult, settleOnlineResult, sweepOnlineResults } from "../server/onlineResults";
import { persistRoomState, persistTeamRoomState, roomFromSnapshot, tournamentBracketApplier } from "../server/socketServer";

const self = fileURLToPath(import.meta.url);
const runId = `${Date.now()}`.slice(-7);
const fakeIo = { to: () => ({ emit: () => true }) } as never;
const applier = tournamentBracketApplier(fakeIo);
const results: Record<string, unknown> = {};

async function database() {
  const d = await getDb();
  if (!d) throw new Error("sem banco");
  return d;
}

async function worker() {
  const [, , , roomCode, startAt] = process.argv;
  const wait = Number(startAt) - Date.now();
  if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
  let outcome: unknown;
  try {
    outcome = await settleOnlineResult(await database(), roomCode, applier);
  } catch (error) {
    outcome = { error: String(error) };
  }
  process.stdout.write(`\nRESULT ${JSON.stringify(outcome)}\n`);
  process.exit(0);
}

function runWorkers(roomCode: string, count: number) {
  const startAt = Date.now() + 8000; // todos já carregados quando a largada chega
  return Promise.all(Array.from({ length: count }, () => new Promise<unknown>((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", self, "settle", roomCode, String(startAt)], { env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", chunk => { out += chunk; });
    child.stderr.on("data", chunk => { out += chunk; });
    child.on("exit", () => {
      const line = out.split("\n").find(item => item.startsWith("RESULT "));
      if (!line) reject(new Error(out)); else resolve(JSON.parse(line.slice(7)));
    });
  })));
}

let userSeq = 0;
async function user(name: string) {
  const d = await database();
  userSeq += 1;
  const [row] = await d.insert(users).values({ openId: `res-${runId}-${userSeq}`, name: `${name} ${runId}` });
  return { id: row.insertId, name: `${name} ${runId}` };
}

let roomSeq = 0;
function code() {
  roomSeq += 1;
  return `R${runId.slice(-4)}${roomSeq}`.slice(0, 10);
}

/** Partida encerrada com a obrigação gravada, como o servidor grava no snapshot final. */
async function finishedGame(input: { roomCode: string; p1: { id: number; name: string }; p2: { id: number; name: string }; winner: "p1" | "p2"; tournamentId?: number | null; kind?: "1v1" | "team"; obligation?: boolean; updatedAgoMs?: number; patch?: Record<string, unknown> }) {
  const d = await database();
  await d.insert(onlineRooms).values({ code: input.roomCode, hostId: input.p1.id, hostName: input.p1.name, guestId: input.p2.id, guestName: input.p2.name, status: "playing", tournamentId: input.tournamentId ?? null });
  const state: Record<string, unknown> = { phase: "game_over", winner: input.winner, score: { p1: input.winner === "p1" ? 12 : 3, p2: input.winner === "p2" ? 12 : 3 } };
  if (input.obligation !== false) {
    state.onlineResult = newOnlineResultObligation({
      kind: input.kind ?? "1v1",
      winner: input.winner,
      isWalkover: false,
      startTime: Date.now() - 60_000,
      mode: input.kind === "team" ? "2v2" : "1v1",
      // Como numa sala restaurada do snapshot: o torneio vem da sala gravada.
      tournamentId: null,
      score: state.score as Record<string, number>,
    });
    Object.assign(state.onlineResult as object, input.patch ?? {});
  }
  await d.insert(activeOnlineGames).values({
    roomCode: input.roomCode, player1Id: input.p1.id, player1Name: input.p1.name, player2Id: input.p2.id, player2Name: input.p2.name,
    stateJson: JSON.stringify(state), version: 3, status: "finished", lastEventId: "game_over:" + input.winner,
  });
  if (input.updatedAgoMs) {
    await d.execute(sql`UPDATE activeOnlineGames SET updatedAt = ${new Date(Date.now() - input.updatedAgoMs)} WHERE roomCode = ${input.roomCode}`);
  }
}

async function tournament(players: Array<{ id: number; name: string }>, rooms: string[]) {
  const d = await database();
  const round0 = [];
  for (let i = 0; i < players.length; i += 2) {
    round0.push({ round: 0, matchIndex: i / 2, p1UserId: players[i].id, p1Name: players[i].name, p2UserId: players[i + 1].id, p2Name: players[i + 1].name, roomCode: rooms[i / 2] });
  }
  const [row] = await d.insert(onlineTournaments).values({
    creatorId: players[0].id, name: `Resultado ${runId}`, maxPlayers: players.length, status: "active",
    totalRounds: Math.ceil(Math.log2(players.length)), currentRound: 0, bracketData: JSON.stringify({ rounds: [round0], currentRound: 0 }),
  });
  return row.insertId;
}

async function obligationOf(roomCode: string) {
  const d = await database();
  const [row] = await d.select().from(activeOnlineGames).where(eq(activeOnlineGames.roomCode, roomCode));
  return { row, obligation: readOnlineResult(row.stateJson)!.obligation };
}
async function count(query: ReturnType<typeof sql>) {
  const d = await database();
  const [rows] = await d.execute(query) as unknown as [Array<Record<string, number>>];
  return Number(Object.values(rows[0])[0]);
}
async function bracketOf(id: number) {
  const d = await database();
  const [row] = await d.select().from(onlineTournaments).where(eq(onlineTournaments.id, id));
  return { row, bracket: JSON.parse(row.bracketData!) };
}

async function main() {
  if (process.env.RESULT_SMOKE_DISPOSABLE_DB !== "1") throw new Error("Defina RESULT_SMOKE_DISPOSABLE_DB=1 e use um banco descartável.");
  // RESULT_SMOKE_ONLY=base,corrida,varredura escolhe as partes (para o controle negativo).
  const only = (process.env.RESULT_SMOKE_ONLY || "base,corrida,varredura").split(",");
  if (only.includes("base")) await baseScenarios();
  if (only.includes("corrida")) { await finishRace1v1(); await finishRaceTeam(); }
  if (only.includes("varredura")) await sweepSelection();
  console.log(JSON.stringify({ ok: true, runId, results }, null, 2));
  process.exit(0);
}

async function baseScenarios() {
  const players = await Promise.all(["A", "B", "C", "D"].map(user));
  const [roomA, roomB] = [code(), code()];
  const tid = await tournament(players, [roomA, roomB]);

  // 1. Oito "instâncias" cumprem a mesma obrigação ao mesmo tempo.
  await finishedGame({ roomCode: roomA, p1: players[0], p2: players[1], winner: "p1", tournamentId: tid });
  const first = await runWorkers(roomA, 8);
  assert.equal(await count(sql`SELECT COUNT(*) FROM onlineMatches WHERE roomCode = ${roomA}`), 1, "partida duplicada");
  const a = await obligationOf(roomA);
  assert.equal(a.obligation.pending, false);
  assert.equal(a.obligation.bracket, "applied");
  assert.equal(a.obligation.tournamentId, tid, "torneio não veio da sala gravada");
  const [match] = await (await database()).select().from(onlineMatches).where(eq(onlineMatches.roomCode, roomA));
  assert.equal(a.obligation.matchId, match.id);
  assert.equal(match.winnerId, players[0].id);
  assert.equal(match.tournamentId, tid);
  let b = await bracketOf(tid);
  assert.equal(b.bracket.rounds[0][0].winnerId, players[0].id);
  assert.equal(b.bracket.rounds.length, 1);
  results["8 processos na mesma obrigação: 1 partida, 1 marca na chave"] = { ok: true, outcomes: first.map(item => (item as { status?: string; error?: string }).status ?? (item as { error: string }).error) };

  // 2. A partida que fecha a rodada, também com 8 processos: a final é criada uma vez.
  await finishedGame({ roomCode: roomB, p1: players[2], p2: players[3], winner: "p2", tournamentId: tid });
  await runWorkers(roomB, 8);
  b = await bracketOf(tid);
  assert.equal(b.bracket.rounds.length, 2, "rodada seguinte não criada ou criada duas vezes");
  assert.equal(b.bracket.currentRound, 1);
  assert.equal(b.bracket.rounds[1][0].p1UserId, players[0].id);
  assert.equal(b.bracket.rounds[1][0].p2UserId, players[3].id);
  assert.equal(await count(sql`SELECT COUNT(*) FROM onlineRooms WHERE tournamentId = ${tid}`), 3, "sala da final duplicada");
  assert.equal(await count(sql`SELECT COUNT(*) FROM onlineMatches WHERE roomCode = ${roomB}`), 1);
  results["8 processos fechando a rodada: final criada uma vez"] = { ok: true, finalRoom: b.bracket.rounds[1][0].roomCode };

  // 3. Repetir depois de concluído: nada muda (nova tentativa legítima).
  const versionBefore = (await obligationOf(roomB)).row.version;
  assert.deepEqual(await settleOnlineResult(await database(), roomB, applier).then(item => item.status), "done");
  assert.equal((await obligationOf(roomB)).row.version, versionBefore, "obrigação concluída foi regravada");
  assert.equal(await count(sql`SELECT COUNT(*) FROM onlineMatches WHERE roomCode = ${roomB}`), 1);
  results["repetir depois de concluído não grava nada"] = { ok: true };

  // 4. Vencedor diferente do já gravado na chave: inconsistente, nada aplicado, segue pendente.
  const roomC = code();
  const [e, f] = await Promise.all(["E", "F"].map(user));
  const tid2 = await tournament([e, f], [roomC]);
  await (await database()).update(onlineTournaments).set({ bracketData: JSON.stringify({ currentRound: 0, rounds: [[{ round: 0, matchIndex: 0, p1UserId: e.id, p1Name: e.name, p2UserId: f.id, p2Name: f.name, roomCode: roomC, winnerId: f.id, winnerName: f.name }]] }) }).where(eq(onlineTournaments.id, tid2));
  await finishedGame({ roomCode: roomC, p1: e, p2: f, winner: "p1", tournamentId: tid2 });
  const conflict = await settleOnlineResult(await database(), roomC, applier);
  assert.equal(conflict.status, "inconsistent");
  const c = await obligationOf(roomC);
  assert.equal(c.obligation.pending, true, "obrigação inconsistente foi concluída");
  assert.equal(c.obligation.bracket, "pending");
  assert.equal(c.obligation.attempts, 1);
  assert.match(c.obligation.lastError ?? "", /outro vencedor/);
  assert.ok(c.obligation.nextAttemptAt > Date.now());
  const b2 = await bracketOf(tid2);
  assert.equal(b2.row.status, "active", "torneio encerrado com chave inconsistente");
  assert.equal(b2.bracket.rounds[0][0].winnerId, f.id);
  results["vencedor conflitante: inconsistente, pendente, nada aplicado"] = { ok: true, lastError: c.obligation.lastError };

  // 5. Varredura: pega pendentes de qualquer instância, respeita a espera e ignora linhas
  //    antigas sem obrigação.
  const roomD = code();
  const roomE = code();
  const roomLegacy = code();
  const [g, h, i, j, k, l] = await Promise.all(["G", "H", "I", "J", "K", "L"].map(user));
  await finishedGame({ roomCode: roomD, p1: g, p2: h, winner: "p2", updatedAgoMs: 60_000 });
  await finishedGame({ roomCode: roomE, p1: i, p2: j, winner: "p1", kind: "team", updatedAgoMs: 60_000 });
  await finishedGame({ roomCode: roomLegacy, p1: k, p2: l, winner: "p1", obligation: false, updatedAgoMs: 60_000 });
  const recent = code();
  const [m, n] = await Promise.all(["M", "N"].map(user));
  await finishedGame({ roomCode: recent, p1: m, p2: n, winner: "p1" });
  const sweep = await sweepOnlineResults(await database(), applier, { graceMs: 10_000 });
  assert.equal((await obligationOf(roomD)).obligation.pending, false);
  assert.equal(await count(sql`SELECT COUNT(*) FROM onlineMatches WHERE roomCode = ${roomD}`), 1);
  const team = await obligationOf(roomE);
  assert.equal(team.obligation.pending, false);
  assert.equal(team.obligation.matchId, null, "partida por equipes não grava onlineMatches");
  assert.equal(await count(sql`SELECT COUNT(*) FROM onlineRooms WHERE code = ${roomE} AND status = 'finished'`), 1);
  assert.equal(await count(sql`SELECT COUNT(*) FROM onlineMatches WHERE roomCode = ${roomLegacy}`), 0, "linha antiga sem obrigação foi tocada");
  assert.equal((await obligationOf(recent)).obligation.pending, true, "varredura não deu a vez à instância que encerrou");
  assert.equal((await obligationOf(roomC)).obligation.attempts, 1, "varredura não respeitou a espera");
  results["varredura: pendentes de 1×1 e equipes, espera e linhas antigas"] = { ok: true, sweep };

  // 6. Torneio apagado depois do fim: inconsistente, partida gravada, obrigação pendente.
  const roomF = code();
  const [o, p] = await Promise.all(["O", "P"].map(user));
  const tid3 = await tournament([o, p], [roomF]);
  await finishedGame({ roomCode: roomF, p1: o, p2: p, winner: "p1", tournamentId: tid3 });
  await (await database()).delete(onlineTournaments).where(eq(onlineTournaments.id, tid3));
  const missing = await settleOnlineResult(await database(), roomF, applier);
  assert.equal(missing.status, "inconsistent");
  assert.equal(await count(sql`SELECT COUNT(*) FROM onlineMatches WHERE roomCode = ${roomF}`), 1);
  assert.equal((await obligationOf(roomF)).obligation.pending, true);
  results["torneio inexistente: inconsistente e pendente"] = { ok: true };
}

/** Partida em andamento, como gravada pelo servidor no início. */
async function activeGame(roomCode: string, p1: { id: number; name: string }, p2: { id: number; name: string }, state: Record<string, unknown>, tournamentId: number | null = null) {
  const d = await database();
  await d.insert(onlineRooms).values({ code: roomCode, hostId: p1.id, hostName: p1.name, guestId: p2.id, guestName: p2.name, status: "playing", tournamentId });
  await d.insert(activeOnlineGames).values({
    roomCode, player1Id: p1.id, player1Name: p1.name, player2Id: p2.id, player2Name: p2.name,
    stateJson: JSON.stringify(state), version: 5, status: "active", lastEventId: "play_card:x",
  });
  const [row] = await d.select().from(activeOnlineGames).where(eq(activeOnlineGames.roomCode, roomCode));
  return row;
}

function fulfilment(obligation: { matchId: unknown; pending: unknown; bracket: unknown; roomFinished: unknown }) {
  return { matchId: obligation.matchId, pending: obligation.pending, bracket: obligation.bracket, roomFinished: obligation.roomFinished };
}

/**
 * P1-08-R5-01, 1×1 com torneio: duas instâncias encerram a mesma partida. A grava o fim e
 * cumpre a obrigação; só então B, com a versão antiga em memória, segue pelo encerramento
 * (gravação do fim, segunda gravação do fim e registro do resultado).
 */
async function finishRace1v1() {
  const [p1, p2] = await Promise.all(["Q1", "Q2"].map(user));
  const roomCode = code();
  const tid = await tournament([p1, p2], [roomCode]);
  const playing = { phase: "playing", winner: null, score: { p1: 11, p2: 5 }, turnStartedAt: Date.now(), turnTimeoutMs: 30_000 };
  const row = await activeGame(roomCode, p1, p2, playing, tid);
  const a = roomFromSnapshot(row as never);
  const b = roomFromSnapshot(row as never);
  const finish = (room: typeof a) => { room.state = { ...room.state!, phase: "game_over", winner: "p1", score: { p1: 12, p2: 5 } } as never; };

  finish(a);
  assert.equal(await persistRoomState(a, "game_over:p1"), true);
  assert.equal((await settleOnlineResult(await database(), roomCode, applier)).status, "done");
  const done = await obligationOf(roomCode);
  const expected = fulfilment(done.obligation);
  assert.deepEqual({ pending: expected.pending, bracket: expected.bracket, roomFinished: expected.roomFinished }, { pending: false, bracket: "applied", roomFinished: true });
  const bracketAfterA = JSON.stringify((await bracketOf(tid)).bracket);

  finish(b);
  // B encontra o conflito: adota o fim gravado, com a obrigação gravada.
  assert.equal(await persistRoomState(b, "game_over:p1"), true);
  assert.equal(b.snapshotVersion, done.row.version);
  assert.deepEqual(fulfilment(b.resultObligation!), expected, "B ficou com a obrigação antiga em memória");
  // B segue pelo encerramento: segunda gravação do fim e registro do resultado.
  assert.equal(await persistRoomState(b, "game_over:p1"), true);
  assert.equal((await settleOnlineResult(await database(), roomCode, applier)).status, "done");
  const after = await obligationOf(roomCode);
  assert.deepEqual(fulfilment(after.obligation), expected, "obrigação concluída retrocedeu");
  assert.equal(after.row.version, done.row.version, "o snapshot final foi regravado");
  assert.equal(await count(sql`SELECT COUNT(*) FROM onlineMatches WHERE roomCode = ${roomCode}`), 1, "segunda linha em onlineMatches");
  assert.equal(JSON.stringify((await bracketOf(tid)).bracket), bracketAfterA, "a chave mudou de novo");
  assert.equal((await bracketOf(tid)).row.status, "completed");

  // Outra instância com outro resultado em memória: não adota nada e não grava nada.
  const c = roomFromSnapshot(row as never);
  c.state = { ...c.state!, phase: "game_over", winner: "p2", score: { p1: 11, p2: 12 } } as never;
  assert.equal(await persistRoomState(c, "game_over:p2"), false);
  assert.equal(c.resultObligation ?? null, null, "resultado diferente deixou obrigação em memória");
  // Mesmo vencedor com placar diferente também não é o mesmo fim.
  const e = roomFromSnapshot(row as never);
  e.state = { ...e.state!, phase: "game_over", winner: "p1", score: { p1: 13, p2: 5 } } as never;
  assert.equal(await persistRoomState(e, "game_over:p1"), false);
  assert.equal(e.resultObligation ?? null, null);
  assert.deepEqual(fulfilment((await obligationOf(roomCode)).obligation), expected);
  results["duas instâncias no mesmo fim (1×1, torneio): nada retrocede, 1 partida, 1 avanço"] = { ok: true, roomCode, tid, ...expected };
}

/** O mesmo para equipes: a obrigação é a sala encerrada. */
async function finishRaceTeam() {
  const [p1, p2] = await Promise.all(["T1", "T2"].map(user));
  const roomCode = code();
  const playing = { kind: "team", mode: "2v2", phase: "playing", winner: null, score: { A: 10, B: 3 }, turnStartedAt: Date.now(), turnTimeoutMs: 30_000 };
  const row = await activeGame(roomCode, p1, p2, playing);
  const teamRoom = () => ({ code: roomCode, mode: "2v2", maxPlayers: 4, hostUserId: p1.id, participants: new Map(), state: JSON.parse(row.stateJson), waitingTimer: null, turnTimer: null, startTime: Date.now() - 60_000, snapshotVersion: row.version }) as never as Parameters<typeof persistTeamRoomState>[0];
  const a = teamRoom();
  const b = teamRoom();
  const finish = (room: typeof a) => { room.state = { ...room.state!, phase: "game_over", winner: "A", score: { A: 12, B: 3 } } as never; };

  finish(a);
  assert.equal(await persistTeamRoomState(a, "team_play_card:x"), true);
  assert.equal((await settleOnlineResult(await database(), roomCode, applier)).status, "done");
  const done = await obligationOf(roomCode);
  const expected = fulfilment(done.obligation);
  assert.equal(expected.roomFinished, true);
  assert.equal(expected.pending, false);

  finish(b);
  assert.equal(await persistTeamRoomState(b, "team_play_card:x"), true);
  assert.deepEqual(fulfilment(b.resultObligation!), expected, "B ficou com a obrigação antiga em memória");
  assert.equal(await persistTeamRoomState(b, "leave_match"), true);
  assert.equal((await settleOnlineResult(await database(), roomCode, applier)).status, "done");
  const after = await obligationOf(roomCode);
  assert.deepEqual(fulfilment(after.obligation), expected, "obrigação concluída retrocedeu");
  assert.equal(after.row.version, done.row.version, "o snapshot final foi regravado");
  assert.equal(after.row.lastEventId, "team_play_card:x");
  assert.equal(await count(sql`SELECT COUNT(*) FROM onlineMatches WHERE roomCode = ${roomCode}`), 0);
  assert.equal(await count(sql`SELECT COUNT(*) FROM onlineRooms WHERE code = ${roomCode} AND status = 'finished'`), 1);
  results["duas instâncias no mesmo fim (equipes): nada retrocede"] = { ok: true, roomCode, ...expected };
}

/**
 * P2-08-R5-02: a varredura não deixa as obrigações prontas esperando atrás das que estão
 * em espera, processa em lotes sucessivos e não trava em obrigações inconsistentes.
 */
async function sweepSelection() {
  const d = await database();
  // Banco descartável: obrigações pendentes de execuções anteriores saem do caminho.
  await d.execute(sql`UPDATE activeOnlineGames SET status = 'abandoned' WHERE status = 'finished' AND stateJson LIKE '%"pending":true%'`);
  const [u1, u2] = await Promise.all(["V1", "V2"].map(user));
  const sweep = (limit = 50) => sweepOnlineResults(d, applier, { graceMs: 10_000, limit });
  const pendingCount = async (codes: string[]) => {
    let n = 0;
    for (const item of codes) if ((await obligationOf(item)).obligation.pending) n += 1;
    return n;
  };
  const create = async (n: number, patch?: Record<string, unknown>, tournamentId: number | null = null) => {
    const codes: string[] = [];
    for (let i = 0; i < n; i++) {
      const roomCode = code();
      codes.push(roomCode);
      await finishedGame({ roomCode, p1: u1, p2: u2, winner: "p1", tournamentId, updatedAgoMs: 60_000, patch });
    }
    return codes;
  };

  // 60 em espera (criadas primeiro, ids menores) e 20 prontas.
  const waiting = await create(60, { attempts: 3, nextAttemptAt: Date.now() + 3_600_000, lastError: "simulada" });
  const ready = await create(20);
  const first = await sweep();
  assert.equal(await pendingCount(ready), 0, "obrigações prontas ficaram atrás das que estão em espera");
  assert.equal(await pendingCount(waiting), 60, "a espera não foi respeitada");
  assert.equal(first.found, 20);

  // 120 prontas: lotes sucessivos de 50, 50 e 20, na ordem.
  const many = await create(120);
  const batches = [];
  for (let i = 0; i < 3; i++) batches.push((await sweep()).settled);
  assert.deepEqual(batches, [50, 50, 20]);
  assert.equal(await pendingCount(many), 0);

  // 55 inconsistentes (vencedor conflitante) antes de 10 boas: as boas andam no 2º lote.
  const conflictCodes = Array.from({ length: 55 }, () => code());
  const [row] = await d.insert(onlineTournaments).values({
    creatorId: u1.id, name: `Conflito ${runId}`, maxPlayers: 2, status: "active", totalRounds: 1, currentRound: 0,
    bracketData: JSON.stringify({ currentRound: 0, rounds: [conflictCodes.map((roomCode, matchIndex) => ({ round: 0, matchIndex, p1UserId: u1.id, p1Name: u1.name, p2UserId: u2.id, p2Name: u2.name, roomCode, winnerId: u2.id, winnerName: u2.name }))] }),
  });
  for (const roomCode of conflictCodes) await finishedGame({ roomCode, p1: u1, p2: u2, winner: "p1", tournamentId: row.insertId, updatedAgoMs: 60_000 });
  const good = await create(10);
  const s1 = await sweep();
  const s2 = await sweep();
  assert.equal(await pendingCount(good), 0, "inconsistentes impediram o progresso");
  assert.equal(await pendingCount(conflictCodes), 55, "inconsistente foi concluída");
  const third = await sweep();
  assert.equal(third.found, 0, "inconsistentes voltaram antes da espera");
  results["varredura: espera no SQL, lotes sucessivos e inconsistentes"] = { ok: true, waitingThenReady: first, batches, inconsistent: [s1, s2, third] };
}

if (process.argv[2] === "settle") await worker();
else await main();
