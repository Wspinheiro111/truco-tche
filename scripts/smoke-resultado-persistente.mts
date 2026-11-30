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
import { tournamentBracketApplier } from "../server/socketServer";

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
async function finishedGame(input: { roomCode: string; p1: { id: number; name: string }; p2: { id: number; name: string }; winner: "p1" | "p2"; tournamentId?: number | null; kind?: "1v1" | "team"; obligation?: boolean; updatedAgoMs?: number }) {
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

  console.log(JSON.stringify({ ok: true, runId, results }, null, 2));
  process.exit(0);
}

if (process.argv[2] === "settle") await worker();
else await main();
