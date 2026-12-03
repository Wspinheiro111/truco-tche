/**
 * Falhas reais do banco durante as tarefas de fundo, com o servidor rodando.
 *
 * As falhas são injetadas por gatilhos do MySQL que só disparam para a sala do teste,
 * e são ligadas e desligadas pela tabela `smoke_faults`. O teste confere o que os
 * jogadores recebem, o que fica gravado e o log do servidor.
 *
 *   FAULT_SMOKE_DISPOSABLE_DB=1 BASE_URL=http://127.0.0.1:3000 SERVER_LOG=/caminho/do/log \
 *     DATABASE_URL=mysql://... node scripts/smoke-falha-banco.mjs
 *
 * Só para banco descartável: cria gatilhos e uma tabela de controle, e apaga ambos no fim.
 */
import { io } from "socket.io-client";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import mysql from "mysql2/promise";

if (process.env.FAULT_SMOKE_DISPOSABLE_DB !== "1") throw new Error("Defina FAULT_SMOKE_DISPOSABLE_DB=1 e use um banco descartável.");
const baseUrl = process.env.BASE_URL || "http://127.0.0.1:3000";
const serverLog = process.env.SERVER_LOG;
if (!serverLog) throw new Error("Defina SERVER_LOG com o arquivo de log do servidor em BASE_URL.");
const runId = Date.now();
const sockets = [];
const results = {};
const sql = await mysql.createConnection({ uri: process.env.DATABASE_URL, ssl: {} });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// Tempo para a nova tentativa ou a sondagem refazer a tarefa depois de o banco voltar.
const ROOM_WAIT_MS = 20000;

async function trpc(path, input) {
  const response = await fetch(`${baseUrl}/api/trpc/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ json: input }) });
  const raw = await response.json();
  const cookie = (typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [response.headers.get("set-cookie")].filter(Boolean)).map(value => value.split(";")[0]).join("; ");
  return { data: raw.result?.data?.json ?? raw.result?.data, cookie };
}
function waitFor(socket, event, timeoutMs = 8000, test = () => true) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { socket.off(event, handler); reject(new Error(`Timeout aguardando ${event}`)); }, timeoutMs);
    function handler(data) { if (!test(data)) return; clearTimeout(timer); socket.off(event, handler); resolve(data); }
    socket.on(event, handler);
  });
}
function counter(socket, event, test = () => true) {
  const box = { count: 0, last: null };
  socket.on(event, data => { if (test(data)) { box.count += 1; box.last = data; } });
  return box;
}
async function player(label, index) {
  const reg = await trpc("localAuth.register", { name: `Falha ${label} ${index} ${runId}`, email: `falha-${label}-${index}-${runId}@test.local`, password: `senha-33${String(index).padStart(4, "0")}`, city: "Porto Alegre", state: "RS" });
  const socket = io(baseUrl, { path: "/api/socketio", extraHeaders: { cookie: reg.cookie }, transports: ["websocket"], reconnection: false });
  await waitFor(socket, "connect");
  const auth = await socket.timeout(6000).emitWithAck("auth", { userId: reg.data.user.id, userName: reg.data.user.name });
  assert.ok(auth?.success, "autenticação falhou");
  sockets.push(socket);
  return { socket, user: reg.data.user };
}
async function logLines(pattern) {
  const text = await readFile(serverLog, "utf8");
  return text.split("\n").filter(line => line.includes(pattern));
}
async function scalar(query, params) {
  const [rows] = await sql.execute(query, params);
  return Object.values(rows[0] ?? {})[0];
}
async function fault(target, roomCode, pattern = null) {
  await sql.execute("INSERT INTO smoke_faults (target, roomCode, pattern) VALUES (?, ?, ?)", [target, roomCode, pattern]);
}
async function clearFaults(roomCode) {
  await sql.execute("DELETE FROM smoke_faults WHERE roomCode = ?", [roomCode]);
}

async function installTriggers() {
  await sql.query("CREATE TABLE IF NOT EXISTS smoke_faults (target VARCHAR(40) NOT NULL, roomCode VARCHAR(10) NOT NULL, pattern VARCHAR(80) NULL)");
  await dropTriggers();
  const hit = (target, codeColumn, extra = "") => `EXISTS (SELECT 1 FROM smoke_faults f WHERE f.target = '${target}' AND f.roomCode = NEW.${codeColumn}${extra})`;
  const signal = "SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'falha injetada pelo smoke'";
  await sql.query(`CREATE TRIGGER smoke_aog_insert BEFORE INSERT ON activeOnlineGames FOR EACH ROW BEGIN IF ${hit("aog_insert", "roomCode")} THEN ${signal}; END IF; END`);
  await sql.query(`CREATE TRIGGER smoke_aog_update BEFORE UPDATE ON activeOnlineGames FOR EACH ROW BEGIN IF ${hit("aog_update", "roomCode", " AND NEW.lastEventId LIKE f.pattern")} THEN ${signal}; END IF; END`);
  await sql.query(`CREATE TRIGGER smoke_aogp_insert BEFORE INSERT ON activeOnlineGamePlayers FOR EACH ROW BEGIN IF ${hit("aogp_insert", "roomCode")} THEN ${signal}; END IF; END`);
  await sql.query(`CREATE TRIGGER smoke_om_insert BEFORE INSERT ON onlineMatches FOR EACH ROW BEGIN IF ${hit("om_insert", "roomCode")} THEN ${signal}; END IF; END`);
  await sql.query(`CREATE TRIGGER smoke_rooms_update BEFORE UPDATE ON onlineRooms FOR EACH ROW BEGIN IF ${hit("rooms_update", "code", " AND NEW.status = f.pattern")} THEN ${signal}; END IF; END`);
  await sql.query(`CREATE TRIGGER smoke_rooms_insert BEFORE INSERT ON onlineRooms FOR EACH ROW BEGIN IF ${hit("rooms_insert", "tournamentId")} THEN ${signal}; END IF; END`);
  await sql.query(`CREATE TRIGGER smoke_tour_update BEFORE UPDATE ON onlineTournaments FOR EACH ROW BEGIN IF ${hit("tour_update", "id")} THEN ${signal}; END IF; END`);
}
async function dropTriggers() {
  for (const name of ["smoke_aog_insert", "smoke_aog_update", "smoke_aogp_insert", "smoke_om_insert", "smoke_rooms_update", "smoke_rooms_insert", "smoke_tour_update"]) await sql.query(`DROP TRIGGER IF EXISTS ${name}`);
}

async function oneVsOne() {
  const host = await player("host", 1);
  const guest = await player("guest", 2);
  const room = await host.socket.timeout(6000).emitWithAck("create_room", { mode: "1v1", stakeTier: "amistoso", region: "43" });
  const code = room.code;

  // A: início com o banco falhando por um instante. O snapshot só pode existir uma vez.
  await fault("aog_insert", code);
  const hostStarted = counter(host.socket, "game_started");
  const firstState = waitFor(host.socket, "game_state", 15000);
  const joined = await guest.socket.timeout(6000).emitWithAck("join_room", { code });
  assert.ok(joined?.success, "entrada na sala falhou");
  await sleep(2000);
  assert.equal(await scalar("SELECT COUNT(*) FROM activeOnlineGames WHERE roomCode = ?", [code]), 0, "snapshot gravado apesar da falha");
  await clearFaults(code);
  const state = await firstState;
  await sleep(500);
  assert.equal(await scalar("SELECT COUNT(*) FROM activeOnlineGames WHERE roomCode = ?", [code]), 1);
  assert.equal(hostStarted.count, 1, "game_started repetido");
  const startFailures = await logLines(`sala ${code}: start_game falhou`);
  assert.ok(startFailures.length >= 1 && startFailures.length < 3, `falhas de início: ${startFailures.length}`);
  results["início com falha passageira"] = { ok: true, failures: startFailures.length };

  // B: tempo de jogada esgotado com o banco falhando de vez, e depois voltando.
  const version0 = await scalar("SELECT version FROM activeOnlineGames WHERE roomCode = ?", [code]);
  await fault("aog_update", code, "turn_timeout%");
  const folded = [counter(host.socket, "player_folded"), counter(guest.socket, "player_folded")];
  const unavailable = [host, guest].map(p => waitFor(p.socket, "game_error", 50000, data => data?.code === "room_unavailable"));
  await Promise.all(unavailable);
  const unavailableAt = Date.now();
  assert.equal(folded[0].count + folded[1].count, 0, "a jogada foi encerrada sem gravar");
  assert.equal((await logLines(`sala ${code}: turn_timeout falhou (`)).length, 3);
  await sleep(20000);
  const timeoutFailures = (await logLines(`sala ${code}: turn_timeout falhou (`)).length;
  const probeFailures = (await logLines(`sala ${code}: turn_timeout falhou de novo na sondagem`)).length;
  assert.equal(timeoutFailures, 3, "o cronômetro voltou a disparar durante a indisponibilidade");
  assert.ok(probeFailures >= 1 && probeFailures <= 2, `sondagens: ${probeFailures}`);
  assert.equal(await scalar("SELECT version FROM activeOnlineGames WHERE roomCode = ?", [code]), version0);
  const recovered = [host, guest].map(p => waitFor(p.socket, "room_recovered", 20000));
  await clearFaults(code);
  await Promise.all(recovered);
  const recoveredAfterMs = Date.now() - unavailableAt;
  await sleep(4000);
  assert.equal(folded[0].count, 1, "a jogada foi encerrada mais de uma vez");
  assert.equal(folded[1].count, 1);
  const version1 = await scalar("SELECT version FROM activeOnlineGames WHERE roomCode = ?", [code]);
  // Duas gravações: a mão encerrada pelo tempo e a mão seguinte, distribuída uma vez.
  assert.equal(version1, version0 + 2, `versão ${version0} → ${version1}: esperadas duas gravações`);
  assert.equal(await scalar("SELECT lastEventId FROM activeOnlineGames WHERE roomCode = ?", [code]), "next_hand:turn_timeout");
  const dealt = JSON.parse(await scalar("SELECT stateJson FROM activeOnlineGames WHERE roomCode = ?", [code]));
  assert.equal(dealt.phase, "playing");
  assert.deepEqual([dealt.hands.p1.length, dealt.hands.p2.length], [3, 3], "a mão seguinte não foi distribuída");
  const score = dealt.score;
  assert.equal(score.p1 + score.p2, 1, `placar ${JSON.stringify(score)}: a mão foi encerrada mais de uma vez`);
  results["tempo esgotado com banco fora e depois de volta"] = { ok: true, timeoutFailures, probeFailures, recoveredAfterMs, version0, version1, turnBefore: state.turn };

  // B2: a próxima mão falha ao gravar, e uma reconexão grava uma versão nova durante a
  // espera da nova tentativa. A tentativa é descartada, mas a mão seguinte tem de sair.
  await fault("aog_update", code, "next_hand%");
  const folded2 = await host.socket.timeout(6000).emitWithAck("fold_hand", {});
  assert.equal(folded2?.ok, true, JSON.stringify(folded2));
  const versionFold = await scalar("SELECT version FROM activeOnlineGames WHERE roomCode = ?", [code]);
  await sleep(2500);
  assert.equal((await logLines(`sala ${code}: next_hand falhou (`)).length, 1, "a próxima mão devia ter falhado uma vez");
  const reconnected = await host.socket.timeout(6000).emitWithAck("reconnect_game", {});
  assert.equal(reconnected?.success, true, JSON.stringify(reconnected));
  assert.equal(await scalar("SELECT version FROM activeOnlineGames WHERE roomCode = ?", [code]), versionFold + 1, "a reconexão não gravou");
  await clearFaults(code);
  await sleep(6000);
  assert.ok((await logLines(`sala ${code}: next_hand descartada`)).length >= 1, "a tentativa velha não foi descartada");
  const afterResume = JSON.parse(await scalar("SELECT stateJson FROM activeOnlineGames WHERE roomCode = ?", [code]));
  assert.equal(afterResume.phase, "playing", `a sala ficou parada em ${afterResume.phase}`);
  assert.equal(await scalar("SELECT lastEventId FROM activeOnlineGames WHERE roomCode = ?", [code]), "next_hand:resume");
  assert.equal(await scalar("SELECT version FROM activeOnlineGames WHERE roomCode = ?", [code]), versionFold + 2, "mão distribuída mais de uma vez");
  results["próxima mão descartada pela reconexão e retomada"] = { ok: true, versionFold };

  // C1: fim da partida com falha antes da gravação do snapshot final.
  await fault("aog_update", code, "leave_match");
  const gameOver = [counter(host.socket, "game_over"), counter(guest.socket, "game_over")];
  const refused = await host.socket.timeout(6000).emitWithAck("leave_match", {});
  assert.deepEqual(refused, { error: "Não foi possível sair. Tente novamente." });
  await sleep(300);
  assert.equal(gameOver[0].count + gameOver[1].count, 0);
  assert.equal(await scalar("SELECT status FROM activeOnlineGames WHERE roomCode = ?", [code]), "active");
  await clearFaults(code);

  // C2: falha depois da gravação, no registro do resultado. Nada duplica.
  await fault("om_insert", code);
  const left = await host.socket.timeout(6000).emitWithAck("leave_match", {});
  assert.equal(left?.ok, true, JSON.stringify(left));
  await sleep(800);
  assert.equal(gameOver[0].count, 1);
  assert.equal(gameOver[1].count, 1);
  assert.equal(await scalar("SELECT status FROM activeOnlineGames WHERE roomCode = ?", [code]), "finished");
  assert.equal(await scalar("SELECT COUNT(*) FROM onlineMatches WHERE roomCode = ?", [code]), 0);
  await sleep(1500);
  await clearFaults(code);
  await sleep(5000);
  assert.equal(await scalar("SELECT COUNT(*) FROM onlineMatches WHERE roomCode = ?", [code]), 1, "resultado não gravado depois da volta do banco");
  assert.equal(await scalar("SELECT status FROM onlineRooms WHERE code = ?", [code]), "finished");
  await sleep(4000);
  assert.equal(await scalar("SELECT COUNT(*) FROM onlineMatches WHERE roomCode = ?", [code]), 1, "resultado duplicado");
  assert.equal(gameOver[0].count + gameOver[1].count, 2, "game_over repetido");
  const recordFailures = (await logLines(`sala ${code}: record_result falhou (`)).length;
  assert.ok(recordFailures >= 1 && recordFailures < 3);
  results["fim da partida com falha antes e depois da gravação"] = { ok: true, recordFailures };
  return code;
}

/**
 * Torneio de 4: o resultado de cada confronto e o avanço da chave com o banco falhando
 * antes e depois das gravações. Nada pode ser perdido, nem aplicado duas vezes.
 */
async function tournament() {
  const players = [];
  for (let i = 1; i <= 4; i++) players.push(await player("torneio", 10 + i));
  const created = await players[0].socket.timeout(6000).emitWithAck("create_tournament", { name: `Falha ${runId}`, maxPlayers: 4 });
  assert.ok(created?.tournamentId, JSON.stringify(created));
  const tid = created.tournamentId;
  for (const p of players.slice(1)) {
    const joined = await p.socket.timeout(6000).emitWithAck("join_tournament", { tournamentId: tid });
    assert.ok(joined?.ok, JSON.stringify(joined));
  }
  const started = await players[0].socket.timeout(6000).emitWithAck("start_tournament", { tournamentId: tid });
  assert.ok(!started?.error, JSON.stringify(started));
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
  const rooms = [...new Set(assignments.map(a => a.roomCode))];
  assert.equal(rooms.length, 2);
  for (const a of assignments.filter(a => a.role === "guest")) {
    const joined = await a.p.socket.timeout(6000).emitWithAck("join_room", { code: a.roomCode });
    assert.ok(joined?.success, JSON.stringify(joined));
  }
  for (const a of assignments.filter(a => a.role === "host")) {
    const recovered = await a.p.socket.timeout(6000).emitWithAck("recover_waiting_room", { code: a.roomCode });
    assert.ok(recovered?.found && recovered?.started, JSON.stringify(recovered));
  }
  await sleep(2500);
  const bracket = async () => JSON.parse(await scalar("SELECT bracketData FROM onlineTournaments WHERE id = ?", [tid]));
  const leaver = code => assignments.find(a => a.roomCode === code && a.role === "host").p;

  // Confronto 1: a chave falha ao gravar depois de o resultado da partida já estar gravado.
  const [roomA, roomB] = rooms;
  await fault("tour_update", String(tid));
  const leftA = await leaver(roomA).socket.timeout(6000).emitWithAck("leave_match", {});
  assert.equal(leftA?.ok, true, JSON.stringify(leftA));
  await sleep(4000);
  assert.equal(await scalar("SELECT COUNT(*) FROM onlineMatches WHERE roomCode = ?", [roomA]), 1, "resultado da partida não gravado");
  assert.equal((await bracket()).rounds[0].filter(m => m.winnerId).length, 0, "a chave foi gravada apesar da falha");
  const bracketFailures = (await logLines(`sala ${roomA}: record_result falhou (`)).length;
  assert.ok(bracketFailures >= 1, "a falha da chave foi engolida");
  await clearFaults(String(tid));
  await sleep(ROOM_WAIT_MS);
  let b = await bracket();
  assert.equal(b.rounds[0].filter(m => m.winnerId).length, 1, "o vencedor do confronto 1 não foi marcado");
  assert.equal(b.currentRound, 0);
  assert.equal(await scalar("SELECT COUNT(*) FROM onlineMatches WHERE roomCode = ?", [roomA]), 1, "resultado duplicado");

  // Confronto 2: falha ao criar a sala da rodada seguinte (antes da gravação da chave).
  // A transação desfaz a marca do vencedor; ao voltar, a chave avança uma vez só.
  await fault("rooms_insert", String(tid));
  const leftB = await leaver(roomB).socket.timeout(6000).emitWithAck("leave_match", {});
  assert.equal(leftB?.ok, true, JSON.stringify(leftB));
  await sleep(4000);
  b = await bracket();
  assert.equal(b.rounds.length, 1, "rodada seguinte criada apesar da falha");
  assert.equal(b.rounds[0].filter(m => m.winnerId).length, 1, "marca do vencedor sobrou de uma transação desfeita");
  await clearFaults(String(tid));
  await sleep(ROOM_WAIT_MS);
  b = await bracket();
  assert.equal(b.currentRound, 1, "a chave não avançou");
  assert.equal(b.rounds.length, 2);
  assert.equal(b.rounds[1].length, 1);
  assert.ok(b.rounds[1][0].roomCode);
  assert.equal(await scalar("SELECT COUNT(*) FROM onlineRooms WHERE tournamentId = ?", [tid]), 3, "sala da final criada mais de uma vez");
  await sleep(4000);
  assert.equal((await bracket()).rounds.length, 2, "a chave avançou de novo");
  results["torneio: falhas antes e depois das gravações da chave"] = { ok: true, tid, bracketFailures };
}

async function teams(mode, size) {
  const players = [];
  for (let index = 1; index <= size; index += 1) players.push(await player(`mesa${size}`, index + 10));
  const ones = Array(size).fill(1);
  const host = players[0];
  const table = await host.socket.timeout(6000).emitWithAck("create_in_person_table", { mode });
  const code = table.code;

  // D1: o snapshot é gravado e a gravação dos assentos falha. A nova tentativa adota o
  // snapshot, sem criar outro nem distribuir outras cartas.
  await fault("aogp_insert", code);
  const started = players.map(p => counter(p.socket, "game_started"));
  const states = new Map();
  const over = players.map(p => counter(p.socket, "game_over"));
  players.forEach(p => p.socket.on("game_state", s => states.set(s.myRole, s)));
  for (const p of players.slice(1)) {
    const result = await p.socket.timeout(6000).emitWithAck("join_room", { code, inPersonToken: table.inviteToken });
    assert.ok(result?.success, result?.error);
  }
  await sleep(2000);
  assert.equal(await scalar("SELECT COUNT(*) FROM activeOnlineGames WHERE roomCode = ?", [code]), 1);
  const dealt = await scalar("SELECT stateJson FROM activeOnlineGames WHERE roomCode = ?", [code]);
  assert.equal(started.reduce((sum, c) => sum + c.count, 0), 0, "partida anunciada sem os assentos gravados");
  await clearFaults(code);
  await sleep(4000);
  assert.deepEqual(started.map(c => c.count), ones);
  assert.equal(await scalar("SELECT COUNT(*) FROM activeOnlineGames WHERE roomCode = ?", [code]), 1);
  assert.equal(await scalar("SELECT COUNT(*) FROM activeOnlineGamePlayers WHERE roomCode = ?", [code]), size);
  assert.equal(JSON.parse(dealt).hands.p1.map(c => c.id).join(), states.get("p1").myHand.map(c => c.id).join(), "cartas trocadas na nova tentativa");
  results[`${mode}: início com falha depois do snapshot`] = { ok: true, failures: (await logLines(`mesa ${code}: start_game falhou`)).length };

  // D2: partida até o fim com a marca de sala encerrada falhando. O fim é anunciado uma
  // vez e a marca é gravada quando o banco volta.
  await fault("rooms_update", code, "finished");
  const deadline = Date.now() + 240_000;
  while (over.some(c => c.count === 0) && Date.now() < deadline) {
    const view = states.get("p1");
    const actor = view && states.get(view.turn);
    if (view?.phase !== "playing" || !actor || actor.phase !== "playing" || actor.turn !== actor.myRole) { await sleep(20); continue; }
    const socket = players[Number(actor.myRole.slice(1)) - 1].socket;
    const reply = await socket.timeout(6500).emitWithAck("team_play_card", { cardId: actor.myHand[0].id });
    assert.equal(reply.ok, true, reply.error);
  }
  assert.deepEqual(over.map(c => c.count), ones);
  await sleep(1000);
  assert.equal(await scalar("SELECT status FROM onlineRooms WHERE code = ?", [code]), "playing");
  await clearFaults(code);
  await sleep(5000);
  assert.equal(await scalar("SELECT status FROM onlineRooms WHERE code = ?", [code]), "finished");
  assert.deepEqual(over.map(c => c.count), ones, "game_over repetido");
  results[`${mode}: fim com falha na marca da sala`] = { ok: true, failures: (await logLines(`mesa ${code}: game_over falhou`)).length, final: over[0].last?.score };
}

try {
  await installTriggers();
  await oneVsOne();
  await tournament();
  await teams("2v2", 4);
  await teams("3v3", 6);
  console.log(JSON.stringify({ ok: true, runId, results }, null, 2));
} finally {
  sockets.forEach(socket => socket.disconnect());
  await sql.query("DELETE FROM smoke_faults").catch(() => {});
  await dropTriggers().catch(() => {});
  await sql.query("DROP TABLE IF EXISTS smoke_faults").catch(() => {});
  await sql.end();
}
process.exit(0);
