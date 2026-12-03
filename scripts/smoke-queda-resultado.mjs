/**
 * Queda abrupta do servidor no meio do registro do resultado (rodada 5).
 *
 * Sobe duas instâncias do servidor (A e B) sobre o mesmo MySQL descartável. Os jogadores
 * jogam na instância A; no ponto escolhido, A é morta com SIGKILL. A instância B, que
 * nunca viu a partida e não recebe nenhum jogador, conclui o resultado pela varredura
 * persistente. O teste confere que há uma partida gravada, uma marca na chave e um
 * avanço do torneio, nunca dois.
 *
 * Pontos de queda:
 *   P1 depois do snapshot final, entre tentativas (o INSERT da partida falhando);
 *   P2 durante o INSERT da partida (transação aberta);
 *   P3 depois do INSERT gravado, antes do avanço da chave (esperando a trava do torneio);
 *   P4 durante o avanço da chave, ao criar a sala da rodada seguinte (transação aberta).
 *
 *   QUEDA_SMOKE_DISPOSABLE_DB=1 DATABASE_URL=mysql://... node scripts/smoke-queda-resultado.mjs
 *
 * Precisa do build (`pnpm build`). Só para banco descartável: cria gatilhos e uma
 * tabela de controle, e apaga ambos no fim.
 */
import { io } from "socket.io-client";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { openSync, readFileSync } from "node:fs";
import mysql from "mysql2/promise";

if (process.env.QUEDA_SMOKE_DISPOSABLE_DB !== "1") throw new Error("Defina QUEDA_SMOKE_DISPOSABLE_DB=1 e use um banco descartável.");
const PORT_A = Number(process.env.PORT_A || 3012);
const PORT_B = Number(process.env.PORT_B || 3013);
const LOG_DIR = process.env.LOG_DIR || "/tmp";
const runId = Date.now();
const results = {};
const sockets = [];
const sql = await mysql.createConnection({ uri: process.env.DATABASE_URL, ssl: {} });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const servers = {};
async function startServer(name, port) {
  const log = `${LOG_DIR}/queda-${name}.log`;
  const out = openSync(log, "a");
  const child = spawn(process.execPath, ["dist/index.js"], {
    env: { ...process.env, NODE_ENV: "production", PORT: String(port), ONLINE_RESULT_SWEEP_MS: "2000", ONLINE_RESULT_GRACE_MS: "1500" },
    stdio: ["ignore", out, out],
  });
  servers[name] = { child, port, log, url: `http://127.0.0.1:${port}` };
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/`)).ok) return servers[name]; } catch { /* subindo */ }
    await sleep(250);
  }
  throw new Error(`instância ${name} não subiu (${log})`);
}
async function killServer(name) {
  const { child } = servers[name];
  const exited = new Promise(resolve => child.once("exit", resolve));
  child.kill("SIGKILL");
  await exited;
}
function log(name) { return readFileSync(servers[name].log, "utf8"); }

async function trpc(baseUrl, path, input) {
  const response = await fetch(`${baseUrl}/api/trpc/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ json: input }) });
  const raw = await response.json();
  const cookie = (typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [response.headers.get("set-cookie")].filter(Boolean)).map(value => value.split(";")[0]).join("; ");
  return { data: raw.result?.data?.json ?? raw.result?.data, cookie };
}
function waitFor(socket, event, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timeout aguardando ${event}`)), timeoutMs);
    socket.once(event, data => { clearTimeout(timer); resolve(data); });
  });
}
let playerSeq = 0;
async function player(baseUrl) {
  playerSeq += 1;
  const reg = await trpc(baseUrl, "localAuth.register", { name: `Queda ${playerSeq} ${runId}`, email: `queda-${playerSeq}-${runId}@test.local`, password: `senha-44${String(playerSeq).padStart(4, "0")}`, city: "Porto Alegre", state: "RS" });
  assert.ok(reg.data?.user?.id, JSON.stringify(reg.data));
  const socket = io(baseUrl, { path: "/api/socketio", extraHeaders: { cookie: reg.cookie }, transports: ["websocket"], reconnection: false });
  await waitFor(socket, "connect");
  const auth = await socket.timeout(6000).emitWithAck("auth", { userId: reg.data.user.id, userName: reg.data.user.name });
  assert.ok(auth?.success, "autenticação falhou");
  sockets.push(socket);
  return { socket, user: reg.data.user };
}
async function scalar(query, params) {
  const [rows] = await sql.execute(query, params);
  return Object.values(rows[0] ?? {})[0];
}
async function until(check, timeoutMs, message) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(250);
  }
  throw new Error(message);
}

async function installTriggers() {
  await sql.query("CREATE TABLE IF NOT EXISTS smoke_crash (target VARCHAR(40) NOT NULL, ref VARCHAR(20) NOT NULL, action VARCHAR(10) NOT NULL)");
  await dropTriggers();
  const act = (target, column) => `IF EXISTS (SELECT 1 FROM smoke_crash c WHERE c.target = '${target}' AND c.ref = NEW.${column} AND c.action = 'fail') THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'falha simulada'; END IF;
    IF EXISTS (SELECT 1 FROM smoke_crash c WHERE c.target = '${target}' AND c.ref = NEW.${column} AND c.action = 'sleep') THEN DO SLEEP(6); END IF;`;
  await sql.query(`CREATE TRIGGER smoke_crash_om BEFORE INSERT ON onlineMatches FOR EACH ROW BEGIN ${act("om_insert", "roomCode")} END`);
  await sql.query(`CREATE TRIGGER smoke_crash_rooms BEFORE INSERT ON onlineRooms FOR EACH ROW BEGIN ${act("rooms_insert", "tournamentId")} END`);
}
async function dropTriggers() {
  for (const name of ["smoke_crash_om", "smoke_crash_rooms"]) await sql.query(`DROP TRIGGER IF EXISTS ${name}`);
}
async function crash(target, ref, action) { await sql.execute("INSERT INTO smoke_crash VALUES (?, ?, ?)", [target, String(ref), action]); }
async function clearCrash(ref) { await sql.execute("DELETE FROM smoke_crash WHERE ref = ?", [String(ref)]); }

/** Torneio na instância A, com todas as partidas da primeira rodada já começadas. */
async function tournamentOnA(size) {
  const players = [];
  for (let i = 0; i < size; i++) players.push(await player(servers.A.url));
  const created = await players[0].socket.timeout(6000).emitWithAck("create_tournament", { name: `Queda ${runId} ${playerSeq}`, maxPlayers: size });
  assert.ok(created?.tournamentId, JSON.stringify(created));
  const tid = created.tournamentId;
  for (const p of players.slice(1)) assert.ok((await p.socket.timeout(6000).emitWithAck("join_tournament", { tournamentId: tid }))?.ok);
  const started = await players[0].socket.timeout(6000).emitWithAck("start_tournament", { tournamentId: tid });
  assert.ok(!started?.error, JSON.stringify(started));
  const assignments = await seat(players);
  return { tid, players, assignments };
}
async function seat(players) {
  const assignments = [];
  for (const p of players) {
    let found = null;
    for (let i = 0; i < 20 && !found; i++) {
      const result = await p.socket.timeout(6000).emitWithAck("get_tournament_match", {});
      if (result?.found && result.roomCode) found = result; else await sleep(250);
    }
    assert.ok(found, "confronto não apareceu");
    assignments.push({ ...found, p });
  }
  for (const a of assignments.filter(item => item.role === "guest")) {
    const joined = await a.p.socket.timeout(6000).emitWithAck("join_room", { code: a.roomCode });
    assert.ok(joined?.success, JSON.stringify(joined));
  }
  for (const a of assignments.filter(item => item.role === "host")) {
    const recovered = await a.p.socket.timeout(6000).emitWithAck("recover_waiting_room", { code: a.roomCode });
    assert.ok(recovered?.found && recovered?.started, JSON.stringify(recovered));
  }
  await sleep(1500);
  return assignments;
}
/** O anfitrião sai: o convidado vence. */
async function leave(assignments, roomCode) {
  const host = assignments.find(a => a.roomCode === roomCode && a.role === "host");
  const guest = assignments.find(a => a.roomCode === roomCode && a.role === "guest");
  const left = await host.p.socket.timeout(6000).emitWithAck("leave_match", {});
  assert.equal(left?.ok, true, JSON.stringify(left));
  return { winnerId: guest.p.user.id, loserId: host.p.user.id };
}
const bracket = async tid => JSON.parse(await scalar("SELECT bracketData FROM onlineTournaments WHERE id = ?", [tid]));
const obligation = async code => JSON.parse(await scalar("SELECT stateJson FROM activeOnlineGames WHERE roomCode = ?", [code])).onlineResult;
async function settledByB(code, ms = 30000) {
  await until(async () => (await obligation(code))?.pending === false, ms, `B não concluiu a obrigação da sala ${code}`);
  // B grava a conclusão no banco e só depois escreve a linha no log: espera a linha também.
  await until(() => log("B").includes(`sala ${code}: resultado concluído pela varredura`), 5000, "conclusão não veio da varredura de B");
}
async function restartA() {
  sockets.splice(0).forEach(socket => socket.disconnect());
  await startServer("A", PORT_A);
}

async function finalOfTwo(label, setup, killPoint) {
  const { tid, assignments } = await tournamentOnA(2);
  const roomCode = assignments[0].roomCode;
  const control = await setup({ tid, roomCode });
  const { winnerId } = await leave(assignments, roomCode);
  await killPoint({ tid, roomCode, control });
  await killServer("A");
  assert.equal((await obligation(roomCode))?.pending, true, "obrigação já concluída antes da queda: o ponto de queda não foi atingido");
  await control?.release?.();
  await settledByB(roomCode);
  assert.equal(Number(await scalar("SELECT COUNT(*) FROM onlineMatches WHERE roomCode = ?", [roomCode])), 1, "partida duplicada ou perdida");
  assert.equal(Number(await scalar("SELECT winnerId FROM onlineMatches WHERE roomCode = ?", [roomCode])), winnerId);
  const b = await bracket(tid);
  assert.equal(b.rounds[0][0].winnerId, winnerId);
  assert.equal(await scalar("SELECT status FROM onlineTournaments WHERE id = ?", [tid]), "completed");
  assert.equal(await scalar("SELECT status FROM onlineRooms WHERE code = ?", [roomCode]), "finished");
  const done = await obligation(roomCode);
  results[label] = { ok: true, tid, roomCode, matchId: done.matchId, attempts: done.attempts };
  await restartA();
}

async function main() {
  await installTriggers();
  await startServer("A", PORT_A);
  await startServer("B", PORT_B);

  // P1: o snapshot final está gravado e o INSERT da partida falha; A morre entre tentativas.
  await finalOfTwo("P1 depois do snapshot final, entre tentativas", async ({ roomCode }) => { await crash("om_insert", roomCode, "fail"); return { release: () => clearCrash(roomCode) }; },
    async ({ roomCode }) => {
      await until(() => log("A").includes(`sala ${roomCode}: record_result falhou (1/`), 10000, "A não tentou gravar o resultado");
      assert.equal(await scalar("SELECT status FROM activeOnlineGames WHERE roomCode = ?", [roomCode]), "finished");
      assert.equal(Number(await scalar("SELECT COUNT(*) FROM onlineMatches WHERE roomCode = ?", [roomCode])), 0);
    });

  // P2: A morre com o INSERT da partida em andamento (transação aberta, travando a partida).
  await finalOfTwo("P2 durante o INSERT da partida", async ({ roomCode }) => { await crash("om_insert", roomCode, "sleep"); return { release: () => clearCrash(roomCode) }; },
    async () => { await sleep(1500); });

  // P3: o INSERT foi gravado e A espera a trava do torneio para aplicar a chave.
  await finalOfTwo("P3 depois do INSERT, antes do avanço da chave", async ({ tid }) => {
    const holder = await mysql.createConnection({ uri: process.env.DATABASE_URL, ssl: {} });
    await holder.query("START TRANSACTION");
    await holder.execute("SELECT id FROM onlineTournaments WHERE id = ? FOR UPDATE", [tid]);
    return { release: async () => { await sleep(1000); await holder.query("COMMIT"); await holder.end(); } };
  }, async ({ roomCode }) => {
    await until(async () => Number(await scalar("SELECT COUNT(*) FROM onlineMatches WHERE roomCode = ?", [roomCode])) === 1, 10000, "INSERT não gravado");
    const pending = await obligation(roomCode);
    assert.equal(pending.bracket, "pending");
    assert.ok(pending.matchId);
    await sleep(500);
  });

  // P4: torneio de 4. A primeira semifinal termina normal; na segunda, A morre no meio do
  // avanço da chave, criando a sala da final.
  {
    const { tid, assignments } = await tournamentOnA(4);
    const rooms = [...new Set(assignments.map(a => a.roomCode))];
    const first = await leave(assignments, rooms[0]);
    await until(async () => (await obligation(rooms[0]))?.pending === false, 15000, "semifinal 1 não concluída");
    await crash("rooms_insert", tid, "sleep");
    const second = await leave(assignments, rooms[1]);
    await until(async () => Number(await scalar("SELECT COUNT(*) FROM onlineMatches WHERE roomCode = ?", [rooms[1]])) === 1, 10000, "INSERT da semifinal 2 não gravado");
    await sleep(1200);
    await killServer("A");
    const during = await bracket(tid);
    assert.equal(during.rounds.length, 1, "a rodada seguinte foi gravada antes da queda");
    assert.equal((await obligation(rooms[1])).pending, true);
    await clearCrash(tid);
    await settledByB(rooms[1]);
    const b = await bracket(tid);
    assert.equal(b.currentRound, 1);
    assert.equal(b.rounds.length, 2, "rodada seguinte duplicada ou ausente");
    assert.deepEqual([b.rounds[1][0].p1UserId, b.rounds[1][0].p2UserId].sort(), [first.winnerId, second.winnerId].sort());
    assert.equal(Number(await scalar("SELECT COUNT(*) FROM onlineRooms WHERE tournamentId = ?", [tid])), 3, "sala da final duplicada");
    assert.equal(Number(await scalar("SELECT COUNT(*) FROM onlineMatches WHERE roomCode IN (?, ?)", rooms)), 2);
    await sleep(5000);
    assert.equal((await bracket(tid)).rounds.length, 2, "a chave avançou de novo");
    results["P4 durante o avanço da chave (criação da final)"] = { ok: true, tid, finalRoom: b.rounds[1][0].roomCode };
    await restartA();
  }

  // Recuperação sem nenhuma instância viva no momento: A e B caem; B volta e conclui ao iniciar.
  {
    const { tid, assignments } = await tournamentOnA(2);
    const roomCode = assignments[0].roomCode;
    await crash("om_insert", roomCode, "fail");
    await leave(assignments, roomCode);
    await until(() => log("A").includes(`sala ${roomCode}: record_result falhou (1/`), 10000, "A não tentou gravar o resultado");
    await killServer("B");
    await killServer("A");
    await clearCrash(roomCode);
    await sleep(2000);
    await startServer("B", PORT_B);
    await settledByB(roomCode, 20000);
    assert.equal(Number(await scalar("SELECT COUNT(*) FROM onlineMatches WHERE roomCode = ?", [roomCode])), 1);
    assert.equal(await scalar("SELECT status FROM onlineTournaments WHERE id = ?", [tid]), "completed");
    results["todas as instâncias caem; a que volta conclui ao iniciar"] = { ok: true, tid, roomCode };
  }
  console.log(JSON.stringify({ ok: true, runId, results }, null, 2));
}

try {
  await main();
} finally {
  sockets.forEach(socket => socket.disconnect());
  for (const name of Object.keys(servers)) servers[name].child.kill("SIGKILL");
  await sql.query("DELETE FROM smoke_crash").catch(() => {});
  await dropTriggers().catch(() => {});
  await sql.query("DROP TABLE IF EXISTS smoke_crash").catch(() => {});
  await sql.end();
}
process.exit(0);
