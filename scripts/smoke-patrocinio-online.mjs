// Patrocínio de ponta a ponta contra um servidor de verdade e um banco DESCARTÁVEL.
//
//   TT_E2E_AUTORIZO=apagar-dados-de-teste \
//   DATABASE_URL=mysql://tt:tt@127.0.0.1:33306/truco_teste BASE_URL=http://127.0.0.1:3130 \
//     node scripts/smoke-patrocinio-online.mjs
//
// Só roda com a trava de scripts/lib/banco-descartavel.mjs (autorização explícita,
// servidor e banco nesta máquina, nome de banco de teste, tabela-marca criada com
// scripts/e2e-banco-descartavel.sql e servidor gravando no mesmo banco). Precisa do
// banco sem patrocinador ativo e do servidor recém-iniciado (lista guardada 30s).
// Cria usuários, patrocinadores e partidas desta execução (marcados com o número
// dela), torna admin só o usuário que ele mesmo criou, e no fim apaga só o que criou.
//
// Cobre: painel (8 campos gravados, CNPJ alfanumérico, recusa de documento errado,
// permissão de admin), lista pública só com nome/mídia/link/plano, partida 1x1 e 2x2
// com contagem segurada pelo servidor (jogada recusada antes da liberação, aceita
// depois), reconexão no meio da contagem e partida sem patrocinador sem espera.
import { io } from "socket.io-client";
import assert from "node:assert/strict";
import mysql from "mysql2/promise";
import mysqlCore from "mysql2";
import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import { checkMarker, checkTargets, probeSameDatabase, refuse } from "./lib/banco-descartavel.mjs";

const baseUrl = process.env.BASE_URL || "";
const dbUrl = process.env.DATABASE_URL || "";
// Opcional: segunda instância do servidor, no MESMO banco (retomada da sala pelo snapshot).
const secondUrl = process.env.E2E_SECOND_URL || "";
// Opcional (com banco lento): o banco recusa a regravação da liberação (gatilho de teste).
const faultRelease = process.env.E2E_FALHA_LIBERACAO === "1";
// O servidor em BASE_URL usa banco lento (teste de atraso de gravação).
const slowDb = process.env.E2E_BANCO_LENTO === "1";
// Opcional: o servidor em BASE_URL foi iniciado com scripts/lib/barreira-banco.mjs
// apontando para esta pasta (barreira entre a gravação inicial e o fechamento do prazo).
const barrierDir = process.env.E2E_BARREIRA_DIR || "";
const targetProblems = [
  ...checkTargets({ baseUrl, dbUrl, auth: process.env.TT_E2E_AUTORIZO }),
  // A segunda instância passa pela mesma trava (servidor nesta máquina).
  ...(secondUrl ? checkTargets({ baseUrl: secondUrl, dbUrl, auth: process.env.TT_E2E_AUTORIZO }).map(p => `E2E_SECOND_URL: ${p}`) : []),
];
if (targetProblems.length) refuse(targetProblems);
const runId = Date.now();
const RUN_DOMAIN = `e2e-${runId}.test`;
/** Nome de patrocinador desta execução: só estes são apagados no fim. */
const N = name => `[e2e ${runId}] ${name}`;
const created = { users: new Set(), rooms: new Set(), sponsors: new Set() };
const sockets = [];
const log = (...a) => console.log("•", ...a);
const sleep = ms => new Promise(r => setTimeout(r, ms));
// Banco lento (teste de atraso de gravação) deixa cada passo mais demorado.
const WAIT_MS = Number(process.env.E2E_TIMEOUT_MS || 8000);
/** Espera que pode ficar sem uso se a etapa falhar antes: não derruba o script. */
const quiet = promises => { promises.forEach(p => p.catch(() => {})); return promises; };
const PUBLIC_KEYS = ["id", "linkUrl", "mediaType", "mediaUrl", "name", "plan"];

async function call(method, path, input, cookie) {
  const url = method === "GET"
    ? `${baseUrl}/api/trpc/${path}${input === undefined ? "" : `?input=${encodeURIComponent(JSON.stringify({ json: input }))}`}`
    : `${baseUrl}/api/trpc/${path}`;
  const response = await fetch(url, {
    method,
    headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
    body: method === "POST" ? JSON.stringify({ json: input }) : undefined,
  });
  const raw = await response.json();
  const setCookie = (typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [])
    .map(v => v.split(";")[0]).join("; ");
  return { status: response.status, data: raw.result?.data?.json, error: raw.error?.json, cookie: setCookie };
}
const query = (path, input, cookie) => call("GET", path, input, cookie);
const mutate = (path, input, cookie) => call("POST", path, input, cookie);

function waitFor(socket, event, timeoutMs = WAIT_MS, match = () => true) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { socket.off(event, h); reject(new Error(`Timeout aguardando ${event}`)); }, timeoutMs);
    const h = data => { if (!match(data)) return; clearTimeout(timer); socket.off(event, h); resolve(data); };
    socket.on(event, h);
  });
}
async function connect(user, cookie, url = baseUrl) {
  const socket = io(url, { path: "/api/socketio", extraHeaders: { cookie }, transports: ["websocket"], reconnection: false });
  await waitFor(socket, "connect");
  const auth = await socket.timeout(WAIT_MS).emitWithAck("auth", { userId: user.id, userName: user.name });
  assert.equal(auth?.success, true, `auth: ${auth?.error}`);
  sockets.push(socket);
  return socket;
}
async function newUser(label) {
  const n = Math.floor(Math.random() * 900000 + 100000);
  const email = `${label.toLowerCase().replace(/\W/g, "")}-${created.users.size}@${RUN_DOMAIN}`;
  const reg = await mutate("localAuth.register", { name: `${label} ${runId}`, email, password: `senha-forte-${runId}-${n}`, city: "Porto Alegre", state: "RS" });
  assert.ok(reg.data?.user?.id, `cadastro ${label}: ${JSON.stringify(reg.error)}`);
  created.users.add(reg.data.user.id);
  return { user: reg.data.user, cookie: reg.cookie, email };
}
const emit = (socket, event, data) => socket.timeout(WAIT_MS).emitWithAck(event, data);
const brToday = (offsetDays = 0) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" })
  .format(new Date(Date.now() + offsetDays * 86_400_000));

const results = [];
/** Roda uma etapa; uma falha não esconde as outras (para comparar código antigo e novo). */
// Só para investigar uma etapa: E2E_ETAPAS=<regex> roda só as etapas cujo nome casa.
const onlySteps = process.env.E2E_ETAPAS ? new RegExp(process.env.E2E_ETAPAS) : null;
async function step(name, fn) {
  if (onlySteps && !onlySteps.test(name)) return;
  try {
    await fn();
    results.push({ etapa: name, ok: true });
  } catch (e) {
    results.push({ etapa: name, ok: false, erro: String(e?.message ?? e).split("\n")[0] });
    console.log("✗", name, "→", String(e?.message ?? e).split("\n")[0]);
  }
}

const db = await mysql.createConnection({ uri: dbUrl, ssl: {} });
{
  const problems = await checkMarker(db);
  if (problems.length) { await db.end(); refuse(problems); }
  // O servidor usa este mesmo banco? A sonda é gravada AQUI e só lida pelo servidor
  // (login): num banco diferente nada é gravado lá.
  // A segunda instância também: antes de qualquer etapa que conecte jogadores.
  const probes = [await probeSameDatabase(db, { baseUrl, runId, runDomain: RUN_DOMAIN })];
  if (secondUrl) probes.push(await probeSameDatabase(db, { baseUrl: secondUrl, runId, runDomain: RUN_DOMAIN, label: "-2" }));
  probes.forEach(p => created.users.add(p.userId));
  const probeProblems = probes.flatMap((p, i) => p.problems.map(msg => (i ? `E2E_SECOND_URL: ${msg.replace("em BASE_URL", "em E2E_SECOND_URL")}` : msg)));
  if (probeProblems.length) {
    await db.query("DELETE FROM `users` WHERE `id` IN (?) AND `email` LIKE ?", [probes.map(p => p.userId), `%@${RUN_DOMAIN}`]);
    await db.end();
    refuse(probeProblems);
  }
  // Nada é apagado para "limpar o terreno": o banco precisa já estar sem patrocinador ativo.
  const pub = await query("sponsor.listActive");
  if (!Array.isArray(pub.data) || pub.data.length) {
    await db.end();
    refuse(["o banco tem patrocinador ativo que não é desta execução; este teste não apaga nada que não criou"]);
  }
}
const report = {};

/** Apaga só o que esta execução criou (patrocinadores marcados, salas e usuários dela). */
async function cleanup() {
  const leftovers = [];
  const del = async (sql, values) => {
    try { await db.query(sql, values); } catch (e) { leftovers.push(`${sql.split(" WHERE")[0]}: ${e.code ?? e.message}`); }
  };
  const [own] = await db.query("SELECT id FROM `sponsors` WHERE `name` LIKE ?", [`[e2e ${runId}] %`]);
  const sponsorIds = own.map(r => r.id);
  if (sponsorIds.length) {
    await del("DELETE FROM `sponsorEvents` WHERE `sponsorId` IN (?)", [sponsorIds]);
    await del("DELETE FROM `sponsors` WHERE `id` IN (?)", [sponsorIds]);
  }
  const rooms = Array.from(created.rooms);
  if (rooms.length) {
    for (const t of ["activeOnlineGamePlayers", "activeOnlineGames", "inPersonTables"]) await del(`DELETE FROM \`${t}\` WHERE \`roomCode\` IN (?)`, [rooms]);
    await del("DELETE FROM `onlineRooms` WHERE `code` IN (?)", [rooms]);
  }
  const users = Array.from(created.users);
  if (users.length) {
    await del("DELETE FROM `userNotifications` WHERE `userId` IN (?)", [users]);
    await del("DELETE FROM `users` WHERE `id` IN (?) AND `email` LIKE ?", [users, `%@${RUN_DOMAIN}`]);
  }
  return leftovers;
}

/** Snapshot gravado da sala: a fonte de verdade de qualquer outra instância. */
async function snapshotOf(code) {
  const [[row]] = await db.execute("SELECT stateJson, turnDeadline, version, lastEventId, status FROM `activeOnlineGames` WHERE `roomCode` = ?", [code]);
  if (!row) return null;
  return { state: JSON.parse(row.stateJson), turnDeadline: row.turnDeadline ? new Date(row.turnDeadline).getTime() : null, version: row.version, lastEventId: row.lastEventId, status: row.status };
}

// ── Barreira (scripts/lib/barreira-banco.mjs no servidor de BASE_URL) ──────────
const barrierFile = name => path.join(barrierDir, name);
/** Arma a barreira: a próxima gravação inicial em `table` fica parada até liberar. */
function armBarrier(table) {
  fs.mkdirSync(barrierDir, { recursive: true });
  for (const f of ["ativa", "parado", "liberar"]) fs.rmSync(barrierFile(f), { force: true });
  fs.writeFileSync(barrierFile("ativa"), table);
}
/** Espera a gravação inicial parar na barreira; devolve a hora em que parou. */
async function waitParked(timeoutMs = WAIT_MS) {
  const until = Date.now() + timeoutMs;
  while (!fs.existsSync(barrierFile("parado"))) {
    if (Date.now() > until) throw new Error("a gravação inicial não chegou à barreira");
    await sleep(20);
  }
  return Date.now();
}
// A barreira segura pelo menos isto (gravação inicial lenta): mais que a tolerância de
// 150ms do servidor, então quem fechar o prazo depois disso precisa empurrá-lo.
const BARRIER_HOLD_MS = 1000;
async function releaseBarrier(parkedAt = 0) {
  const wait = parkedAt + BARRIER_HOLD_MS - Date.now();
  if (wait > 0) await sleep(wait);
  fs.writeFileSync(barrierFile("liberar"), "1");
}
function disarmBarrier() {
  if (!barrierDir) return;
  fs.rmSync(barrierFile("ativa"), { force: true });
  if (fs.existsSync(barrierFile("parado"))) fs.writeFileSync(barrierFile("liberar"), "1");
}
/** Jogadores em jogo segundo o servidor (online_stats chega 0,5s depois de conectar). */
async function inGameOn(user, url) {
  const sock = io(url, { path: "/api/socketio", extraHeaders: { cookie: user.cookie }, transports: ["websocket"], reconnection: false });
  try {
    const stats = await waitFor(sock, "online_stats");
    assert.equal(typeof stats?.inGame, "number", `contador de jogadores em jogo: ${JSON.stringify(stats)}`);
    return stats.inGame;
  } finally {
    sock.disconnect();
  }
}
/** Todos os eventos de um tipo que chegarem a estes sockets (com quem recebeu). */
function collect(sockets, event) {
  const got = [];
  sockets.forEach(([who, sock]) => sock.on(event, d => got.push([who, d, Date.now()])));
  return got;
}

/** O que está gravado é o que foi anunciado: liberação, começo da vez e prazo da vez. */
async function assertSnapshotMatches(code, announcedRelease, label, snapshot = null) {
  const snap = snapshot ?? await snapshotOf(code);
  assert.ok(snap, `${label}: snapshot gravado`);
  assert.equal(snap.state.sponsorReleaseAt, announcedRelease, `${label}: liberação gravada ${snap.state.sponsorReleaseAt} x anunciada ${announcedRelease}`);
  assert.equal(snap.state.turnStartedAt, announcedRelease, `${label}: começo da vez gravado = liberação anunciada`);
  const deadline = announcedRelease + snap.state.turnTimeoutMs;
  // A coluna turnDeadline guarda segundos inteiros.
  assert.ok(snap.turnDeadline !== null && Math.abs(snap.turnDeadline - deadline) < 1000, `${label}: prazo gravado ${snap.turnDeadline} x ${deadline}`);
  return { versao: snap.version, evento: snap.lastEventId, liberacao: announcedRelease };
}

// Aceita resposta do servidor com a recusa da contagem.
function assertBlocked(reply, what) {
  assert.deepEqual(reply, { error: "A partida começa quando a contagem do patrocinador terminar.", code: "match_not_started" }, `${what} deveria ser recusado na contagem`);
}

async function oneVsOne(label) {
  const host = await newUser(`${label} Host`);
  const guest = await newUser(`${label} Guest`);
  const hs = await connect(host.user, host.cookie);
  const gs = await connect(guest.user, guest.cookie);
  const room = await emit(hs, "create_room", { mode: "1v1", stakeTier: "amistoso", region: "43" });
  assert.ok(room?.code, "sala criada");
  created.rooms.add(room.code);
  const started = quiet([waitFor(hs, "game_started"), waitFor(gs, "game_started")]);
  const states = quiet([waitFor(hs, "game_state"), waitFor(gs, "game_state")]);
  // Todos os game_started recebidos (um só por jogador, nunca um anúncio fora do banco).
  const startLog = [];
  hs.on("game_started", d => startLog.push(["host", d, Date.now()]));
  gs.on("game_started", d => startLog.push(["guest", d, Date.now()]));
  const joinedAt = Date.now();
  const joined = await emit(gs, "join_room", { code: room.code });
  assert.equal(joined?.success, true, `join: ${joined?.error}`);
  const [hStart, gStart] = await Promise.all(started);
  const [hState, gState] = await Promise.all(states);
  const byRole = { [hState.myRole]: { socket: hs, state: hState, user: host }, [gState.myRole]: { socket: gs, state: gState, user: guest } };
  const turn = byRole[hState.turn];
  const other = byRole[hState.turn === "p1" ? "p2" : "p1"];
  return { room, hs, gs, hStart, gStart, hState, gState, turn, other, host, guest, startLog, joinedAt };
}

try {
  await step("sem patrocinador, sem contagem", async () => {
    const m = await oneVsOne("Sem Patrocinio");
    assert.equal(m.hStart.sponsor, undefined, "sem patrocinador, game_started não leva patrocinador");
    assert.equal(m.hStart.sponsorReleaseAt, undefined);
    assert.equal(m.hState.sponsorReleaseAt, undefined, "sem patrocinador, game_state não leva liberação");
    assert.ok(m.hState.turnTimeLeftMs <= 30_000, "relógio da vez normal");
    const reply = await emit(m.turn.socket, "play_card", { cardId: m.turn.state.myHand[0].id });
    assert.equal(reply?.ok ?? reply?.success ?? !reply?.error, true, `jogada imediata: ${JSON.stringify(reply)}`);
    report.semPatrocinador = { sala: m.room.code, jogadaImediata: "aceita" };
    log("sem patrocinador: sem contagem e jogada aceita na hora");
    m.hs.disconnect(); m.gs.disconnect();
  });

  await step("relógio do servidor responde (time_sync)", async () => {
    const u = await newUser("Relogio");
    const sock = await connect(u.user, u.cookie);
    const t0 = Date.now();
    const r = await sock.timeout(3000).emitWithAck("time_sync", {});
    const t1 = Date.now();
    assert.ok(typeof r?.serverNow === "number" && r.serverNow >= t0 - 50 && r.serverNow <= t1 + 50, `hora do servidor: ${JSON.stringify(r)}`);
    sock.disconnect();
    log("time_sync devolve a hora do servidor");
  });

  // ── 2. Painel: permissões, 8 campos, CNPJ alfanumérico, persistência ────
  const admin = await newUser("Admin Painel");
  // Só o usuário que esta execução acabou de criar vira admin (confere o e-mail dela).
  await db.execute("UPDATE `users` SET `role` = 'admin' WHERE `id` = ? AND `email` LIKE ?", [admin.user.id, `%@${RUN_DOMAIN}`]);
  const plain = await newUser("Jogador Comum");
  let goldId = null;
  await step("painel só para admin", async () => {
  for (const [who, cookie] of [["anônimo", undefined], ["jogador comum", plain.cookie]]) {
    const list = await query("sponsor.listAll", undefined, cookie);
    assert.ok(list.error, `${who} não pode listar o painel`);
    const created = await mutate("sponsor.create", { name: N("Invasor"), mediaUrl: "https://cdn.example/x.png" }, cookie);
    assert.ok(created.error, `${who} não pode criar patrocinador`);
    const metrics = await query("sponsor.metrics", undefined, cookie);
    assert.ok(metrics.error, `${who} não pode ver métricas`);
  }
  log("painel recusa anônimo e jogador comum (listar, criar, métricas)");
  });

  await step("painel grava os 8 campos e confere CNPJ", async () => {

  const badDoc = await mutate("sponsor.create", { name: N("Doc errado"), mediaUrl: "https://cdn.example/x.png", document: "12.ABC.345/01DE-36" }, admin.cookie);
  assert.ok(badDoc.error, "CNPJ com dígito errado é recusado no servidor");
  const goldInput = {
    name: N("Erva-Mate Pampa"), mediaUrl: "https://cdn.example/pampa.png", mediaType: "image", linkUrl: "https://pampa.example/",
    active: true, displayOrder: 1, dailyImpressionGoal: 500, startDate: null, endDate: brToday(3),
    sponsorshipValueCents: 150000, plan: "ouro", document: "11.222.333/0001-81", paymentStatus: "pago",
    contactName: "Ana Souza", contactPhone: "(55) 99999-1234", contactEmail: "ana@pampa.example", notes: "Renova em março",
  };
  assert.equal((await mutate("sponsor.create", goldInput, admin.cookie)).data?.success, true, "criar patrocinador ouro");
  assert.equal((await mutate("sponsor.create", { name: N("Selaria Bronze"), mediaUrl: "https://cdn.example/selaria.png", plan: "bronze" }, admin.cookie)).data?.success, true);
  assert.equal((await mutate("sponsor.create", { name: N("Vencido Ontem"), mediaUrl: "https://cdn.example/v.png", endDate: brToday(-1), plan: "ouro" }, admin.cookie)).data?.success, true);
  assert.equal((await mutate("sponsor.create", { name: N("Desligado"), mediaUrl: "https://cdn.example/d.png", active: false, plan: "ouro" }, admin.cookie)).data?.success, true);

  const all = (await query("sponsor.listAll", undefined, admin.cookie)).data;
  const gold = all.find(s => s.name === N("Erva-Mate Pampa"));
  assert.ok(gold, "patrocinador gravado");
  goldId = gold.id;
  const expected = { sponsorshipValueCents: 150000, plan: "ouro", document: "11222333000181", paymentStatus: "pago", contactName: "Ana Souza", contactPhone: "(55) 99999-1234", contactEmail: "ana@pampa.example", notes: "Renova em março" };
  for (const [k, v] of Object.entries(expected)) assert.equal(gold[k], v, `painel devolve ${k}`);
  assert.equal(gold.dailyImpressionGoal, 500);
  assert.equal(gold.displayOrder, 1);

  // Editar e conferir direto no banco (como depois de recarregar a página).
  assert.equal((await mutate("sponsor.update", { id: gold.id, paymentStatus: "pendente", notes: "Pagou metade", sponsorshipValueCents: 175050, contactEmail: "" }, admin.cookie)).data?.success, true);
  const [[row]] = await db.execute("SELECT sponsorshipValueCents, document, plan, contactName, contactPhone, contactEmail, paymentStatus, notes FROM sponsors WHERE id = ?", [gold.id]);
  assert.deepEqual({ ...row }, { sponsorshipValueCents: 175050, document: "11222333000181", plan: "ouro", contactName: "Ana Souza", contactPhone: "(55) 99999-1234", contactEmail: null, paymentStatus: "pendente", notes: "Pagou metade" });
  const byId = (await query("sponsor.getById", { id: gold.id }, admin.cookie)).data;
  assert.equal(byId.paymentStatus, "pendente");
  report.painel = { campos: Object.keys(expected).length, editado: { ...row } };
  log("painel grava e edita os 8 campos (conferido no banco); DV errado recusado");
  });

  await step("CNPJ alfanumérico aceito e normalizado", async () => {
    assert.ok(goldId, "patrocinador ouro criado na etapa anterior");
    const r = await mutate("sponsor.update", { id: goldId, document: "12.abc.345/01de-35" }, admin.cookie);
    assert.equal(r.data?.success, true, `CNPJ alfanumérico: ${JSON.stringify(r.error?.message)}`);
    const [[row]] = await db.execute("SELECT document FROM sponsors WHERE id = ?", [goldId]);
    assert.equal(row.document, "12ABC34501DE35");
    const wrong = await mutate("sponsor.update", { id: goldId, document: "12.ABC.345/01DE-36" }, admin.cookie);
    assert.ok(wrong.error, "CNPJ alfanumérico com DV errado é recusado");
    log("CNPJ alfanumérico 12.ABC.345/01DE-35 aceito e gravado como 12ABC34501DE35; DV errado recusado");
  });

  await step("lista pública só com nome, mídia, link e plano", async () => {

  // Lista pública: só os que valem hoje, só nome, mídia, link e plano.
  const pub = await query("sponsor.listActive");
  assert.deepEqual(pub.data.map(s => s.name).sort(), [N("Erva-Mate Pampa"), N("Selaria Bronze")].sort());
  for (const s of pub.data) assert.deepEqual(Object.keys(s).sort(), PUBLIC_KEYS);
  report.listaPublica = pub.data;
  log("lista pública: só os 2 valendo hoje, com", PUBLIC_KEYS.join(", "));
  });

  // O servidor guarda a lista por 30s; a partida 1 deixou a lista vazia guardada.
  log("esperando 31s o prazo da lista do servidor…");
  await sleep(31_000);

  // ── 3. 1x1 com patrocinador ─────────────────────────────────────────────
  await step("1x1: servidor segura a partida na contagem", async () => {
    const m = await oneVsOne("Com Patrocinio");
    // Primeiro a regra principal: nada de jogada antes do fim da contagem.
    const card = m.turn.state.myHand[0].id;
    assertBlocked(await emit(m.turn.socket, "play_card", { cardId: card }), "play_card de quem tem a vez");
    for (const s of [m.hStart, m.gStart]) {
      assert.deepEqual(Object.keys(s.sponsor).sort(), PUBLIC_KEYS, "game_started leva só os dados públicos");
      // Gravação lenta não come a contagem: a liberação é empurrada e gravada antes do
      // anúncio. Saem dos 5s só duas idas e voltas ao banco: a gravação do prazo e a
      // conferência da sala antes do anúncio (banco rápido: ~0; banco a +250ms: ~1s).
      assert.ok(s.sponsorReleaseAt - s.serverNow >= (slowDb ? 3900 : 4850) && s.sponsorReleaseAt - s.serverNow <= 5000, `faltam ~5s: ${s.sponsorReleaseAt - s.serverNow}`);
    }
    assert.equal(m.hStart.sponsorReleaseAt, m.gStart.sponsorReleaseAt, "os dois recebem a mesma hora");
    const releaseAt = m.hStart.sponsorReleaseAt;
    const gravado = await assertSnapshotMatches(m.room.code, releaseAt, "1x1");
    assert.equal(m.hState.sponsorReleaseAt, releaseAt, "game_state leva a liberação");
    // 5s de contagem + 30s de vez, menos o que o início levou (banco a +250ms: ~1,2s).
    assert.ok(m.hState.turnTimeLeftMs > (slowDb ? 33_000 : 34_000), `relógio da vez só corre depois da contagem: ${m.hState.turnTimeLeftMs}`);

    assertBlocked(await emit(m.other.socket, "play_card", { cardId: m.other.state.myHand[0].id }), "play_card de quem não tem a vez");
    assertBlocked(await emit(m.turn.socket, "call_truco", {}), "call_truco");
    assertBlocked(await emit(m.turn.socket, "call_envido", { action: "envido" }), "call_envido");
    assertBlocked(await emit(m.turn.socket, "call_flor", { action: "flor" }), "call_flor");
    assertBlocked(await emit(m.turn.socket, "fold_hand", {}), "fold_hand");
    log("1x1: carta, Truco, Envido, Flor e correr recusados durante a contagem");

    // Reconexão no meio da contagem: mesma hora de liberação, só o que falta, e o
    // MESMO patrocinador, mesmo que o painel tenha mudado nome e imagem nesse meio-tempo.
    const original = m.hStart.sponsor;
    assert.equal((await mutate("sponsor.update", { id: original.id, name: N("Nome Trocado"), mediaUrl: "https://cdn.example/trocada.png" }, admin.cookie)).data?.success, true);
    const restoreSponsor = () => mutate("sponsor.update", { id: original.id, name: original.name, mediaUrl: original.mediaUrl }, admin.cookie);
    let gs2 = null;
    try {
    m.gs.disconnect();
    await sleep(1200);
    gs2 = await connect(m.guest.user, m.guest.cookie);
    const [restored] = quiet([waitFor(gs2, "game_state")]);
    const rec = await emit(gs2, "reconnect_game", {});
    assert.equal(rec?.success, true, `reconexão: ${rec?.error}`);
    const rs = await restored;
    assert.equal(rs.sponsorReleaseAt, releaseAt, "reconexão traz a mesma liberação");
    assert.ok(rs.sponsorReleaseAt - rs.serverNow < 4000, `reconexão mostra só o que falta: ${rs.sponsorReleaseAt - rs.serverNow}`);
    assert.deepEqual(rs.myHand.map(c => c.id), m.gState.myHand.map(c => c.id), "mão preservada");
    assert.deepEqual(rs.sponsor, original, "reconexão traz o patrocinador original da partida");
    } finally {
      // Volta o nome e a imagem mesmo se a conferência falhar (as próximas etapas usam o nome).
      assert.equal((await restoreSponsor()).data?.success, true);
    }
    const guestSocket = m.turn.socket === m.gs ? gs2 : null;
    log("1x1: reconexão no meio da contagem mostra só o que falta");

    const wait = releaseAt - Date.now() + 150;
    if (wait > 0) await sleep(wait);
    const turnSocket = guestSocket ?? m.turn.socket;
    const [next] = quiet([waitFor(m.hs, "game_state")]);
    const ok = await emit(turnSocket, "play_card", { cardId: card });
    assert.equal(ok?.error, undefined, `jogada depois da contagem: ${JSON.stringify(ok)}`);
    const after = await next;
    assert.equal(after.sponsorReleaseAt, undefined, "depois da liberação o estado não leva mais contagem");
    report.umContraUm = { sala: m.room.code, gravado, patrocinador: m.hStart.sponsor.name, plano: m.hStart.sponsor.plan, faltavamNoInicio: m.hStart.sponsorReleaseAt - m.hStart.serverNow, recusadas: 6, reconexao: "mesmo patrocinador", jogadaDepois: "aceita" };
    log("1x1: jogada aceita assim que a contagem termina");
    m.hs.disconnect(); gs2.disconnect();
  });

  // ── 4. Equipes com patrocinador (2x2 e 3x3) ──────────────────────────────
  for (const [mode, count] of [["2v2", 4], ["3v3", 6]]) {
    await step(`${mode}: servidor segura a partida na contagem`, async () => {
      const players = [];
      for (let i = 1; i <= count; i++) {
        const u = await newUser(`Mesa ${mode} ${i}`);
        players.push({ ...u, socket: await connect(u.user, u.cookie) });
      }
      const table = await emit(players[0].socket, "create_in_person_table", { mode });
      assert.equal(table?.success, true, `mesa: ${table?.error}`);
      created.rooms.add(table.code);
      const started = quiet(players.map(p => waitFor(p.socket, "game_started")));
      const states = quiet(players.map(p => waitFor(p.socket, "game_state")));
      for (const p of players.slice(1)) {
        const r = await emit(p.socket, "join_room", { code: table.code, inPersonToken: table.inviteToken });
        assert.equal(r?.success, true, `entrada na mesa: ${r?.error}`);
      }
      const starts = await Promise.all(started);
      const st = await Promise.all(states);
      const turnIdx = st.findIndex(s => s.turn === s.myRole);
      assert.ok(turnIdx >= 0, "alguém tem a vez");
      const turn = players[turnIdx];
      const card = st[turnIdx].myHand[0].id;
      assertBlocked(await emit(turn.socket, "team_play_card", { cardId: card }), "team_play_card");
      for (const s of starts) assert.deepEqual(Object.keys(s.sponsor ?? {}).sort(), PUBLIC_KEYS, `os ${count} recebem o patrocinador`);
      const releaseAt = starts[0].sponsorReleaseAt;
      assert.ok(starts.every(s => s.sponsorReleaseAt === releaseAt), `mesma liberação para os ${count}`);
      const gravado = await assertSnapshotMatches(table.code, releaseAt, mode);
      assert.ok(st.every(s => s.sponsor && s.sponsor.id === starts[0].sponsor.id), "game_state das equipes leva o mesmo patrocinador");
      assertBlocked(await emit(turn.socket, "team_action", { type: "call_truco" }), "team_action truco");
      assertBlocked(await emit(turn.socket, "team_action", { type: "call_envido", action: "envido" }), "team_action envido");
      log(`${mode}: carta e chamadas recusadas durante a contagem`);
      const wait = releaseAt - Date.now() + 150;
      if (wait > 0) await sleep(wait);
      const ok = await emit(turn.socket, "team_play_card", { cardId: card });
      assert.equal(ok?.ok, true, `jogada ${mode} depois da contagem: ${JSON.stringify(ok)}`);
      report[mode] = { mesa: table.code, gravado, jogadores: count, patrocinador: starts[0].sponsor.name, recusadas: 3, jogadaDepois: "aceita" };
      log(`${mode}: jogada aceita assim que a contagem termina`);
      players.forEach(p => p.socket.disconnect());
    });
  }

  // ── 4b. Retomada pelo snapshot em outra instância (mesmo banco) ─────────
  if (secondUrl) {
    await step("1x1: outra instância refaz a sala do banco e segura até a hora anunciada", async () => {
      const m = await oneVsOne("Outra Instancia 1x1");
      const releaseAt = m.hStart.sponsorReleaseAt;
      assert.ok(releaseAt, "partida com contagem");
      // Lido agora; conferido no fim (antes, a etapa mostra o efeito de uma divergência).
      const snapStart = await snapshotOf(m.room.code);
      m.hs.disconnect(); m.gs.disconnect();
      // Os dois voltam pela OUTRA instância, que não tem a sala na memória: só o banco.
      const back = {};
      for (const who of [m.host, m.guest]) {
        const sock = await connect(who.user, who.cookie, secondUrl);
        const [st] = quiet([waitFor(sock, "game_state")]);
        const rec = await emit(sock, "reconnect_game", {});
        assert.equal(rec?.success, true, `reconexão na outra instância: ${rec?.error}`);
        const state = await st;
        back[state.myRole] = { socket: sock, state };
      }
      const view = Object.values(back)[0].state;
      const otherRelease = view.sponsorReleaseAt;
      const turn = back[view.turn];
      const card = turn.state.myHand[0].id;
      assert.ok(Date.now() < releaseAt - 400, `retomada ainda dentro da contagem (faltam ${releaseAt - Date.now()}ms)`);
      assertBlocked(await emit(turn.socket, "play_card", { cardId: card }), "play_card na outra instância");
      const almost = releaseAt - Date.now() - 300;
      if (almost > 0) await sleep(almost);
      assertBlocked(await emit(turn.socket, "play_card", { cardId: card }), "play_card 300ms antes da hora anunciada");
      const wait = releaseAt - Date.now() + 150;
      if (wait > 0) await sleep(wait);
      const ok = await emit(turn.socket, "play_card", { cardId: card });
      assert.equal(ok?.error, undefined, `jogada depois da hora anunciada: ${JSON.stringify(ok)}`);
      assert.equal(otherRelease, releaseAt, "outra instância usa a liberação anunciada");
      const gravado = await assertSnapshotMatches(m.room.code, releaseAt, "1x1 (antes da retomada)", snapStart);
      report.outraInstancia1x1 = { sala: m.room.code, gravado, recusadas: 2, jogadaDepois: "aceita" };
      log("1x1: outra instância refez a sala do banco e segurou até a hora anunciada");
      Object.values(back).forEach(b => b.socket.disconnect());
    });

    await step("2v2: outra instância refaz a mesa do banco e segura até a hora anunciada", async () => {
      const players = [];
      for (let i = 1; i <= 4; i++) {
        const u = await newUser(`Outra Instancia 2v2 ${i}`);
        players.push({ ...u, socket: await connect(u.user, u.cookie) });
      }
      const table = await emit(players[0].socket, "create_in_person_table", { mode: "2v2" });
      assert.equal(table?.success, true, `mesa: ${table?.error}`);
      created.rooms.add(table.code);
      const started = quiet(players.map(p => waitFor(p.socket, "game_started")));
      for (const p of players.slice(1)) {
        const r = await emit(p.socket, "join_room", { code: table.code, inPersonToken: table.inviteToken });
        assert.equal(r?.success, true, `entrada na mesa: ${r?.error}`);
      }
      const releaseAt = (await Promise.all(started))[0].sponsorReleaseAt;
      assert.ok(releaseAt, "mesa com contagem");
      const snapStart = await snapshotOf(table.code);
      players.forEach(p => p.socket.disconnect());
      const back = [];
      for (const p of players) {
        const sock = await connect(p.user, p.cookie, secondUrl);
        const [st] = quiet([waitFor(sock, "game_state")]);
        const rec = await emit(sock, "reconnect_game", {});
        assert.equal(rec?.success, true, `reconexão na outra instância: ${rec?.error}`);
        back.push({ socket: sock, state: await st });
      }
      const otherReleases = back.map(b => b.state.sponsorReleaseAt);
      const turn = back.find(b => b.state.turn === b.state.myRole);
      assert.ok(turn, "alguém tem a vez");
      const card = turn.state.myHand[0].id;
      assert.ok(Date.now() < releaseAt - 400, `retomada ainda dentro da contagem (faltam ${releaseAt - Date.now()}ms)`);
      assertBlocked(await emit(turn.socket, "team_play_card", { cardId: card }), "team_play_card na outra instância");
      const almost = releaseAt - Date.now() - 300;
      if (almost > 0) await sleep(almost);
      assertBlocked(await emit(turn.socket, "team_play_card", { cardId: card }), "team_play_card 300ms antes da hora anunciada");
      const wait = releaseAt - Date.now() + 150;
      if (wait > 0) await sleep(wait);
      const ok = await emit(turn.socket, "team_play_card", { cardId: card });
      assert.equal(ok?.ok, true, `jogada depois da hora anunciada: ${JSON.stringify(ok)}`);
      assert.ok(otherReleases.every(r => r === releaseAt), `outra instância usa a liberação anunciada: ${otherReleases} x ${releaseAt}`);
      const gravado = await assertSnapshotMatches(table.code, releaseAt, "2v2 (antes da retomada)", snapStart);
      report.outraInstancia2v2 = { mesa: table.code, gravado, recusadas: 2, jogadaDepois: "aceita" };
      log("2v2: outra instância refez a mesa do banco e segurou até a hora anunciada");
      back.forEach(b => b.socket.disconnect());
    });
  }

  // ── 4c. O banco recusa a regravação da liberação ─────────────────────────
  if (faultRelease) {
    await step("falha ao gravar a liberação: nenhum anúncio diferente do banco", async () => {
      // Gatilho só neste banco descartável (marca conferida no início) e só para a
      // regravação da liberação; apagado no fim mesmo se a etapa falhar.
      // Recusa só a PRIMEIRA gravação com o evento sponsor_release: o contador fica numa
      // tabela Aria (fora da transação), então a recusa não desfaz a conta.
      await db.query("DROP TRIGGER IF EXISTS `tt_e2e_falha_liberacao`");
      await db.query("DROP TABLE IF EXISTS `tt_e2e_falhas`");
      await db.query("CREATE TABLE `tt_e2e_falhas` (`n` INT NOT NULL) ENGINE=Aria");
      await db.query("INSERT INTO `tt_e2e_falhas` VALUES (1)");
      await db.query("CREATE TRIGGER `tt_e2e_falha_liberacao` BEFORE UPDATE ON `activeOnlineGames` FOR EACH ROW BEGIN IF NEW.lastEventId = 'sponsor_release' AND (SELECT `n` FROM `tt_e2e_falhas` LIMIT 1) > 0 THEN UPDATE `tt_e2e_falhas` SET `n` = `n` - 1; SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'falha simulada ao gravar a liberacao'; END IF; END");
      try {
        const m = await oneVsOne("Falha Liberacao");
        const [[{ n }]] = await db.query("SELECT `n` FROM `tt_e2e_falhas`");
        assert.equal(n, 0, "a primeira gravação da liberação foi recusada pelo banco (gatilho)");
        // O anúncio só sai depois da nova tentativa, que adota o que está gravado.
        const delay = Math.min(...m.startLog.map(([, , at]) => at)) - m.joinedAt;
        assert.ok(delay >= 2500, `anúncio veio da nova tentativa (${delay}ms depois da entrada)`);
        assert.deepEqual(m.startLog.map(([who]) => who).sort(), ["guest", "host"], `um game_started por jogador: ${m.startLog.length}`);
        const snap = await snapshotOf(m.room.code);
        for (const [, d] of m.startLog) {
          if (d.sponsorReleaseAt !== undefined) assert.equal(d.sponsorReleaseAt, snap.state.sponsorReleaseAt, "anunciado = gravado");
          else assert.ok(snap.state.sponsorReleaseAt <= Date.now(), "sem contagem anunciada: a liberação gravada já tinha passado");
        }
        const card = m.turn.state.myHand[0].id;
        const reply = await emit(m.turn.socket, "play_card", { cardId: card });
        if (Date.now() < snap.state.sponsorReleaseAt - 200) assertBlocked(reply, "jogada antes da liberação gravada");
        report.falhaNaLiberacao = { sala: m.room.code, eventoGravado: snap.lastEventId, versao: snap.version, provisorioNoBanco: snap.state.sponsorReleasePending === true, anuncioDepoisMs: delay, anuncios: m.startLog.length };
        log("falha ao gravar a liberação: nova tentativa anunciou só o que estava no banco");
        m.hs.disconnect(); m.gs.disconnect();
      } finally {
        await db.query("DROP TRIGGER IF EXISTS `tt_e2e_falha_liberacao`");
        await db.query("DROP TABLE IF EXISTS `tt_e2e_falhas`");
      }
    });
  }


  // ── 4d. Barreira entre a gravação inicial e o fechamento do prazo ───────
  // A gravação inicial termina no banco e o servidor A fica parado logo depois dela
  // (antes de fechar o prazo). Nesse intervalo a OUTRA instância recebe os jogadores.
  if (barrierDir && secondUrl) {
    const mesas = [["1v1", 2, "activeOnlineGames"], ["2v2", 4, "activeOnlineGamePlayers"], ["3v3", 6, "activeOnlineGamePlayers"]];
    for (const [mode, count, table] of mesas) {
      await step(`barreira ${mode}: outra instância durante a gravação inicial não publica outro prazo`, async () => {
        const players = [];
        for (let i = 1; i <= count; i++) {
          const u = await newUser(`Barreira ${mode} ${i}`);
          players.push({ ...u, socket: await connect(u.user, u.cookie) });
        }
        const startLog = collect(players.map((p, i) => [`A${i + 1}`, p.socket]), "game_started");
        armBarrier(table);
        let code;
        let lastJoin;
        try {
          if (mode === "1v1") {
            const room = await emit(players[0].socket, "create_room", { mode: "1v1", stakeTier: "amistoso", region: "43" });
            code = room.code;
            created.rooms.add(code);
            lastJoin = quiet([emit(players[1].socket, "join_room", { code })])[0];
          } else {
            const t = await emit(players[0].socket, "create_in_person_table", { mode });
            assert.equal(t?.success, true, `mesa: ${t?.error}`);
            code = t.code;
            created.rooms.add(code);
            for (const p of players.slice(1, -1)) {
              const r = await emit(p.socket, "join_room", { code, inPersonToken: t.inviteToken });
              assert.equal(r?.success, true, `entrada na mesa: ${r?.error}`);
            }
            lastJoin = quiet([emit(players.at(-1).socket, "join_room", { code, inPersonToken: t.inviteToken })])[0];
          }
          const parkedAt = await waitParked();
          const parked = await snapshotOf(code);
          assert.ok(parked && parked.status === "active", "gravação inicial feita");
          // A outra instância, durante a barreira: reconnect_game de todos e sync_game_state.
          const published = [];
          const onB = [];
          for (const [i, p] of players.entries()) {
            const sock = await connect(p.user, p.cookie, secondUrl);
            const [st] = quiet([waitFor(sock, "game_state", 3000)]);
            const rec = await emit(sock, "reconnect_game", {});
            const state = rec?.success ? await st.catch(() => null) : null;
            if (state) published.push([`B${i + 1} reconnect_game`, state.sponsorReleaseAt]);
            onB.push({ sock, state, rec });
          }
          {
            const [st] = quiet([waitFor(onB[0].sock, "game_state", 3000)]);
            const sync = await emit(onB[0].sock, "sync_game_state", {});
            const state = !sync?.error ? await st.catch(() => null) : null;
            if (state) published.push(["B1 sync_game_state", state.sponsorReleaseAt]);
          }
          // Jogada na outra instância durante a barreira: recusada.
          const turnB = onB.find(b => b.state && b.state.turn === b.state.myRole);
          let playDuring = "sem estado na outra instância";
          if (turnB) {
            const ev = mode === "1v1" ? "play_card" : "team_play_card";
            const reply = await emit(turnB.sock, ev, { cardId: turnB.state.myHand[0].id });
            assertBlocked(reply, `${ev} na outra instância durante a barreira`);
            playDuring = "recusada";
          }
          const beforeRelease = await snapshotOf(code);
          await releaseBarrier(parkedAt);
          await lastJoin;
          const until = Date.now() + WAIT_MS;
          while (startLog.length < count && Date.now() < until) await sleep(50);
          await sleep(300);
          const final = await snapshotOf(code);
          const announced = startLog.map(([who, d]) => [`${who} game_started`, d.sponsorReleaseAt]);
          report[`barreira${mode}`] = {
            sala: code,
            provisorioNaBarreira: parked.state.sponsorReleasePending === true,
            liberacaoNaBarreira: parked.state.sponsorReleaseAt,
            publicadoPelaOutra: published,
            anunciadoPorA: announced.length,
            gravadoNoFim: { liberacao: final.state.sponsorReleaseAt, versao: final.version, evento: final.lastEventId, provisorio: final.state.sponsorReleasePending === true },
            jogadaDuranteBarreira: playDuring,
            eventoAntesDeLiberar: beforeRelease.lastEventId,
          };
          assert.equal(startLog.length, count, `um game_started por jogador em A: ${startLog.length}`);
          assert.notEqual(final.state.sponsorReleasePending, true, "prazo fechado no banco");
          const all = [...published, ...announced];
          const differ = all.filter(([, r]) => r !== final.state.sponsorReleaseAt);
          assert.deepEqual(differ, [], `todo prazo publicado = gravado (${final.state.sponsorReleaseAt}): ${JSON.stringify(all)}`);
          assert.ok(!/^play|team_play/.test(String(final.lastEventId)), `nenhuma jogada gravada antes da liberação: ${final.lastEventId}`);
          await assertSnapshotMatches(code, final.state.sponsorReleaseAt, `barreira ${mode}`, final);
          // Depois da hora gravada, a jogada vale (na outra instância, que tem os jogadores).
          if (turnB) {
            const wait = final.state.sponsorReleaseAt - Date.now() + 150;
            if (wait > 0) await sleep(wait);
            const ev = mode === "1v1" ? "play_card" : "team_play_card";
            const ok = await emit(turnB.sock, ev, { cardId: turnB.state.myHand[0].id });
            assert.equal(ok?.error, undefined, `jogada depois da hora: ${JSON.stringify(ok)}`);
            report[`barreira${mode}`].jogadaDepois = "aceita";
          }
          log(`barreira ${mode}: outra instância e A publicaram o mesmo prazo, igual ao gravado`);
          onB.forEach(b => b.sock.disconnect());
        } finally {
          disarmBarrier();
          players.forEach(p => p.socket.disconnect());
        }
      });
    }

    await step("barreira 1v1: jogador sai pela outra instância antes do início fechar", async () => {
      const host = await newUser("Barreira Saida Host");
      const guest = await newUser("Barreira Saida Guest");
      const observer = await newUser("Barreira Saida Contador");
      const inGameBefore = await inGameOn(observer, baseUrl);
      const hs = await connect(host.user, host.cookie);
      const gs = await connect(guest.user, guest.cookie);
      const startLog = collect([["host", hs], ["guest", gs]], "game_started");
      const errors = collect([["host", hs], ["guest", gs]], "game_error");
      armBarrier("activeOnlineGames");
      let code;
      try {
        const room = await emit(hs, "create_room", { mode: "1v1", stakeTier: "amistoso", region: "43" });
        code = room.code;
        created.rooms.add(code);
        const [lastJoin] = quiet([emit(gs, "join_room", { code })]);
        const parkedAt = await waitParked();
        // O anfitrião volta pela outra instância e sai da partida.
        const hb = await connect(host.user, host.cookie, secondUrl);
        const rec = await emit(hb, "reconnect_game", {});
        assert.equal(rec?.success, true, `reconexão na outra instância: ${rec?.error}`);
        const left = await emit(hb, "leave_match", {});
        assert.equal(left?.ok, true, `saída na outra instância: ${JSON.stringify(left)}`);
        const ended = await snapshotOf(code);
        assert.equal(ended.status, "finished", "fim gravado pela outra instância");
        await releaseBarrier(parkedAt);
        await lastJoin;
        await sleep(3500);
        const final = await snapshotOf(code);
        const [[{ results }]] = await db.query("SELECT COUNT(*) AS results FROM `onlineMatches` WHERE `roomCode` = ?", [code]);
        const inGameAfter = await inGameOn(observer, baseUrl);
        report.barreiraSaida = {
          sala: code,
          gravadoNoFim: { status: final.status, evento: final.lastEventId, versao: final.version },
          resultados: results,
          gameStartedEmA: startLog.map(([who]) => who),
          avisosEmA: errors.map(([who, d]) => [who, d?.message]),
          jogadoresEmJogoA: [inGameBefore, inGameAfter],
        };
        assert.equal(final.status, "finished", "partida continua encerrada");
        assert.equal(final.lastEventId, "leave_match", "nada gravado por cima do fim");
        assert.equal(Number(results), 1, `um resultado só: ${results}`);
        assert.deepEqual(startLog.map(([who]) => who), [], "partida encerrada não é anunciada");
        assert.equal(inGameAfter, inGameBefore, `contador de jogadores em jogo de A: ${inGameBefore} → ${inGameAfter}`);
        assert.ok(errors.some(([who]) => who === "guest"), "quem ficou em A é avisado");
        log("barreira: saída pela outra instância encerrou a partida; A não anunciou nem reabriu");
        hb.disconnect();
      } finally {
        disarmBarrier();
        hs.disconnect(); gs.disconnect();
      }
    });
  }

  // ── 4e. Barreira na resposta do fechamento do prazo (e na adoção dos assentos) ──
  // O UPDATE que fecha o prazo (lastEventId sponsor_release) termina no banco, mas a
  // resposta só volta ao servidor A quando o teste libera. Nesse intervalo a partida é
  // recuperada e encerrada; ao liberar, A não pode anunciar, reabrir nem contar jogadores.
  if (barrierDir && secondUrl) {
    /** Resultado gravado: linhas em onlineMatches (1x1) e a obrigação do resultado no snapshot. */
    async function resultOf(code) {
      const [[{ n }]] = await db.query("SELECT COUNT(*) AS n FROM `onlineMatches` WHERE `roomCode` = ?", [code]);
      const snap = await snapshotOf(code);
      const ob = snap?.state?.onlineResult?.obligation ?? snap?.state?.onlineResult ?? null;
      return { partidas: Number(n), pendente: ob ? ob.pending ?? null : null, salaEncerrada: ob ? ob.roomFinished ?? null : null };
    }
    /** Cria a mesa/sala em A com a barreira armada; devolve o código e a última entrada (não esperada). */
    async function startOnA(mode, players) {
      if (mode === "1v1") {
        const room = await emit(players[0].socket, "create_room", { mode: "1v1", stakeTier: "amistoso", region: "43" });
        created.rooms.add(room.code);
        return { code: room.code, lastJoin: quiet([emit(players[1].socket, "join_room", { code: room.code })])[0] };
      }
      const t = await emit(players[0].socket, "create_in_person_table", { mode });
      assert.equal(t?.success, true, `mesa: ${t?.error}`);
      created.rooms.add(t.code);
      for (const p of players.slice(1, -1)) {
        const r = await emit(p.socket, "join_room", { code: t.code, inPersonToken: t.inviteToken });
        assert.equal(r?.success, true, `entrada na mesa: ${r?.error}`);
      }
      return { code: t.code, lastJoin: quiet([emit(players.at(-1).socket, "join_room", { code: t.code, inPersonToken: t.inviteToken })])[0] };
    }
    /** Depois de liberar: nada anunciado, nada reaberto, contador igual, resultado único. */
    // O contador de A é da instância inteira: partidas de etapas anteriores que acabam por
    // W.O. podem descontar no meio. Por isso a conferência é que a liberação não somou
    // nada (antes de liberar x depois) e que, no total da etapa, o contador não subiu.
    async function checkNoStart({ label, code, mode, startLog, errors, ended, inGameBefore, inGameBeforeRelease, observer, extra = {} }) {
      await sleep(3500);
      const final = await snapshotOf(code);
      const inGameAfter = await inGameOn(observer, baseUrl);
      const result = await resultOf(code);
      report[label] = {
        sala: code,
        encerradoNaBarreira: { status: ended.status, evento: ended.lastEventId, versao: ended.version },
        gravadoNoFim: { status: final.status, evento: final.lastEventId, versao: final.version },
        gameStartedEmA: startLog.map(([who]) => who),
        avisosEmA: errors.map(([who, d]) => [who, d?.code ?? d?.message]),
        jogadoresEmJogoA: { inicioDaEtapa: inGameBefore, antesDeLiberar: inGameBeforeRelease, depois: inGameAfter },
        resultado: result,
        ...extra,
      };
      assert.deepEqual(startLog.map(([who]) => who), [], `partida encerrada não é anunciada: ${startLog.length} game_started`);
      assert.equal(final.status, "finished", "partida continua encerrada (não reaberta)");
      // Depois do fim só o registro do resultado mexe no snapshot (mesmo evento).
      assert.equal(final.lastEventId, ended.lastEventId, `nada gravado por cima do fim: ${ended.lastEventId} → ${final.lastEventId}`);
      assert.ok(inGameAfter <= inGameBeforeRelease, `a liberação somou jogadores em jogo em A: ${inGameBeforeRelease} → ${inGameAfter}`);
      assert.ok(inGameAfter <= inGameBefore, `contador de jogadores em jogo de A subiu na etapa: ${inGameBefore} → ${inGameAfter}`);
      if (mode === "1v1") assert.equal(result.partidas, 1, `um resultado só: ${result.partidas}`);
      else assert.equal(result.partidas, 0, `equipes não gravam em onlineMatches: ${result.partidas}`);
      assert.equal(result.pendente, false, "obrigação do resultado cumprida");
      assert.equal(result.salaEncerrada, true, "sala marcada como encerrada");
    }

    for (const [mode, count] of [["1v1", 2], ["2v2", 4], ["3v3", 6]]) {
      await step(`fechamento parado ${mode}: reconexão e saída na mesma instância não são anunciadas`, async () => {
        const observer = await newUser(`Fechamento ${mode} Contador`);
        const players = [];
        for (let i = 1; i <= count; i++) {
          const u = await newUser(`Fechamento ${mode} ${i}`);
          players.push({ ...u, socket: await connect(u.user, u.cookie) });
        }
        const inGameBefore = await inGameOn(observer, baseUrl);
        const startLog = collect(players.map((p, i) => [`A${i + 1}`, p.socket]), "game_started");
        const errors = collect(players.map((p, i) => [`A${i + 1}`, p.socket]), "game_error");
        armBarrier("update:activeOnlineGames:sponsor_release");
        try {
          const { code, lastJoin } = await startOnA(mode, players);
          const parkedAt = await waitParked();
          const closed = await snapshotOf(code);
          assert.equal(closed.lastEventId, "sponsor_release", "prazo fechado no banco (a resposta é que ficou parada)");
          // Um jogador recupera a partida NESTA instância e sai.
          const who = players[1];
          const [st] = quiet([waitFor(who.socket, "game_state", 3000)]);
          const rec = await emit(who.socket, "reconnect_game", {});
          assert.equal(rec?.success, true, `reconexão em A: ${rec?.error}`);
          await st.catch(() => null);
          const left = await emit(who.socket, "leave_match", {});
          assert.equal(left?.ok, true, `saída em A: ${JSON.stringify(left)}`);
          const ended = await snapshotOf(code);
          assert.equal(ended.status, "finished", "fim gravado");
          const startsBeforeRelease = startLog.length;
          const inGameBeforeRelease = await inGameOn(observer, baseUrl);
          await releaseBarrier(parkedAt);
          await lastJoin;
          await checkNoStart({ label: `fechamentoParado${mode}`, code, mode, startLog, errors, ended, inGameBefore, inGameBeforeRelease, observer, extra: { versaoFechada: closed.version, gameStartedAntesDeLiberar: startsBeforeRelease } });
          log(`fechamento parado ${mode}: recuperada e encerrada em A; ao liberar, nada anunciado`);
        } finally {
          disarmBarrier();
          players.forEach(p => p.socket.disconnect());
        }
      });
    }

    await step("fechamento parado 1v1: saída pela outra instância não é anunciada", async () => {
      const observer = await newUser("Fechamento B Contador");
      const host = await newUser("Fechamento B Host");
      const guest = await newUser("Fechamento B Guest");
      const players = [{ ...host, socket: await connect(host.user, host.cookie) }, { ...guest, socket: await connect(guest.user, guest.cookie) }];
      const inGameBefore = await inGameOn(observer, baseUrl);
      const startLog = collect(players.map((p, i) => [`A${i + 1}`, p.socket]), "game_started");
      const errors = collect(players.map((p, i) => [`A${i + 1}`, p.socket]), "game_error");
      armBarrier("update:activeOnlineGames:sponsor_release");
      try {
        const { code, lastJoin } = await startOnA("1v1", players);
        const parkedAt = await waitParked();
        const hb = await connect(host.user, host.cookie, secondUrl);
        const rec = await emit(hb, "reconnect_game", {});
        assert.equal(rec?.success, true, `reconexão na outra instância: ${rec?.error}`);
        const left = await emit(hb, "leave_match", {});
        assert.equal(left?.ok, true, `saída na outra instância: ${JSON.stringify(left)}`);
        const ended = await snapshotOf(code);
        assert.equal(ended.status, "finished", "fim gravado pela outra instância");
        const inGameBeforeRelease = await inGameOn(observer, baseUrl);
        await releaseBarrier(parkedAt);
        await lastJoin;
        await checkNoStart({ label: "fechamentoParadoOutraInstancia", code, mode: "1v1", startLog, errors, ended, inGameBefore, inGameBeforeRelease, observer });
        assert.ok(errors.length >= 1, "quem está em A é avisado");
        log("fechamento parado: saída pela outra instância; A não anunciou");
        hb.disconnect();
      } finally {
        disarmBarrier();
        players.forEach(p => p.socket.disconnect());
      }
    });

    for (const [mode, count] of [["2v2", 4], ["3v3", 6]]) {
      await step(`adoção dos assentos ${mode}: recuperada e encerrada enquanto os assentos são gravados`, async () => {
        // 1ª tentativa: o banco recusa o fechamento (uma vez só). A nova tentativa entra no
        // caminho de adoção e regrava os assentos; a barreira segura a resposta disso.
        await db.query("DROP TRIGGER IF EXISTS `tt_e2e_falha_liberacao`");
        await db.query("DROP TABLE IF EXISTS `tt_e2e_falhas`");
        await db.query("CREATE TABLE `tt_e2e_falhas` (`n` INT NOT NULL) ENGINE=Aria");
        await db.query("INSERT INTO `tt_e2e_falhas` VALUES (1)");
        await db.query("CREATE TRIGGER `tt_e2e_falha_liberacao` BEFORE UPDATE ON `activeOnlineGames` FOR EACH ROW BEGIN IF NEW.lastEventId = 'sponsor_release' AND (SELECT `n` FROM `tt_e2e_falhas` LIMIT 1) > 0 THEN UPDATE `tt_e2e_falhas` SET `n` = `n` - 1; SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'falha simulada ao gravar a liberacao'; END IF; END");
        const observer = await newUser(`Adocao ${mode} Contador`);
        const players = [];
        for (let i = 1; i <= count; i++) {
          const u = await newUser(`Adocao ${mode} ${i}`);
          players.push({ ...u, socket: await connect(u.user, u.cookie) });
        }
        const inGameBefore = await inGameOn(observer, baseUrl);
        const startLog = collect(players.map((p, i) => [`A${i + 1}`, p.socket]), "game_started");
        const errors = collect(players.map((p, i) => [`A${i + 1}`, p.socket]), "game_error");
        try {
          const { code, lastJoin } = await startOnA(mode, players);
          // Espera a 1ª tentativa falhar no fechamento; só então arma a barreira nos assentos.
          const until = Date.now() + WAIT_MS;
          for (;;) {
            const [[{ n }]] = await db.query("SELECT `n` FROM `tt_e2e_falhas`");
            if (n === 0) break;
            if (Date.now() > until) throw new Error("a 1ª tentativa não chegou ao fechamento");
            await sleep(20);
          }
          armBarrier("insert:activeOnlineGamePlayers");
          const parkedAt = await waitParked();
          const adopted = await snapshotOf(code);
          const who = players[1];
          const [st] = quiet([waitFor(who.socket, "game_state", 3000)]);
          const rec = await emit(who.socket, "reconnect_game", {});
          assert.equal(rec?.success, true, `reconexão em A: ${rec?.error}`);
          await st.catch(() => null);
          const left = await emit(who.socket, "leave_match", {});
          assert.equal(left?.ok, true, `saída em A: ${JSON.stringify(left)}`);
          const ended = await snapshotOf(code);
          assert.equal(ended.status, "finished", "fim gravado");
          const inGameBeforeRelease = await inGameOn(observer, baseUrl);
          await releaseBarrier(parkedAt);
          await lastJoin;
          await checkNoStart({ label: `adocaoAssentos${mode}`, code, mode, startLog, errors, ended, inGameBefore, inGameBeforeRelease, observer, extra: { snapshotNaAdocao: { evento: adopted.lastEventId, versao: adopted.version } } });
          log(`adoção dos assentos ${mode}: encerrada durante a gravação dos assentos; A não anunciou nem reabriu`);
        } finally {
          disarmBarrier();
          await db.query("DROP TRIGGER IF EXISTS `tt_e2e_falha_liberacao`");
          await db.query("DROP TABLE IF EXISTS `tt_e2e_falhas`");
          players.forEach(p => p.socket.disconnect());
        }
      });
    }

    // ── 4f. Falha só na leitura da conferência antes do anúncio (confirmStart) ──
    // O prazo foi fechado e gravado; a leitura de confirmStart falha (a barreira lança no
    // lugar da resposta, só nessa leitura). A nova tentativa tem de anunciar uma vez só,
    // com a mesma partida gravada; falha permanente tem de terminar com aviso explícito.
    const releaseFailure = {
      async arm() {
        await db.query("DROP TRIGGER IF EXISTS `tt_e2e_falha_liberacao`");
        await db.query("DROP TABLE IF EXISTS `tt_e2e_falhas`");
        // `em`: instante (relógio do banco, em ms) em que o gatilho fez o fechamento falhar.
        await db.query("CREATE TABLE `tt_e2e_falhas` (`n` INT NOT NULL, `em` BIGINT NULL) ENGINE=Aria");
        await db.query("INSERT INTO `tt_e2e_falhas` (`n`) VALUES (1)");
        await db.query("CREATE TRIGGER `tt_e2e_falha_liberacao` BEFORE UPDATE ON `activeOnlineGames` FOR EACH ROW BEGIN IF NEW.lastEventId = 'sponsor_release' AND (SELECT `n` FROM `tt_e2e_falhas` LIMIT 1) > 0 THEN UPDATE `tt_e2e_falhas` SET `n` = `n` - 1, `em` = ROUND(UNIX_TIMESTAMP(SYSDATE(3)) * 1000); SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'falha simulada ao gravar a liberacao'; END IF; END");
      },
      async drop() {
        await db.query("DROP TRIGGER IF EXISTS `tt_e2e_falha_liberacao`");
        await db.query("DROP TABLE IF EXISTS `tt_e2e_falhas`");
      },
    };

    // Consulta do teste com prazo rigoroso (só no caminho de adoção). Usa uma conexão só
    // dela, aberta dentro do prazo, e só o tempo que falta até o prazo; uma resposta que chega
    // depois do prazo é recusada. Se o prazo acabar antes da resposta, cancela em três passos,
    // cada um com espera limitada, sem usar a conexão principal (que a limpeza usa):
    //   1. KILL da conexão dedicada no banco, por uma conexão curta e separada; se o KILL
    //      falhar ou não responder, segue assim mesmo;
    //   2. fecha o socket da conexão dedicada, o que faz o mysql2 rejeitar a consulta pendente;
    //   3. espera a consulta assentar.
    // Toda promessa envolvida já tem tratamento de rejeição; nenhuma espera é sem limite.
    const CANCEL_WAIT_MS = 1_000;
    const EXPIRED = Symbol("prazo");
    /** true se `promise` assentou (cumprida ou rejeitada) em até `ms`; false se não. */
    function settlesWithin(promise, ms) {
      let timer;
      return Promise.race([
        promise.then(() => true, () => true),
        new Promise(resolve => { timer = setTimeout(resolve, ms, false); }),
      ]).finally(() => clearTimeout(timer));
    }
    // Fecha só o socket: o mysql2 então rejeita os comandos pendentes (PROTOCOL_CONNECTION_LOST).
    // conn.destroy() não serve aqui: marca a conexão como "fechando" e a consulta pendente
    // fica sem resposta para sempre.
    function destroyConnection(conn) {
      const stream = conn?.connection?.stream;
      try {
        if (stream) stream.destroy();
        else conn?.destroy?.();
      } catch { /* já fechada */ }
    }
    // KILL por uma conexão curta e separada. Um prazo só (KILL_WAIT_MS) cobre abrir a
    // conexão e o KILL; a conexão é fechada no fim em qualquer caso. KILL_WAIT_MS é menor que
    // CANCEL_WAIT_MS para o KILL sempre assentar, com o resultado dele, antes de cancelQuery
    // desistir de esperar.
    const KILL_WAIT_MS = 800;
    async function killOnServer(threadId, { uri = dbUrl } = {}) {
      const deadline = Date.now() + KILL_WAIT_MS;
      const killer = await openBefore(deadline, { uri });
      const kill = killer.query(`KILL CONNECTION ${Number(threadId)}`);
      kill.catch(() => {});
      try {
        if (!(await settlesWithin(kill, Math.max(0, deadline - Date.now())))) throw new Error("KILL não respondeu");
        await kill;
      } finally {
        destroyConnection(killer);
      }
    }
    async function cancelQuery(conn, pending, kill) {
      const killing = Promise.resolve().then(() => kill(conn.threadId));
      const killResult = killing.then(() => "ok", e => `falhou: ${e?.message ?? e}`);
      const killSettled = await settlesWithin(killing, CANCEL_WAIT_MS);
      destroyConnection(conn);
      const settled = await settlesWithin(pending, CANCEL_WAIT_MS);
      return { kill: killSettled ? await killResult : "sem resposta", consultaAssentou: settled };
    }
    // Abre uma conexão com prazo absoluto para tudo: TCP, TLS, handshake e autenticação.
    // O connectTimeout do mysql2 3.15.1 é cancelado no primeiro dado que chega pelo socket
    // (lib/base/connection.js, evento 'data'), antes de a autenticação terminar; um banco que
    // manda o começo do handshake e para deixaria a abertura esperando para sempre. Por isso o
    // prazo aqui é um timer próprio: se vencer antes do 'connect', fecha o socket (o original e
    // o TLS, se já trocou) e rejeita. Erros depois disso caem no listener e são ignorados.
    function connectBefore(deadline, { uri = dbUrl } = {}) {
      const left = deadline - Date.now();
      if (left <= 0) return Promise.reject(new Error("prazo esgotado antes de abrir a conexão"));
      // connectTimeout: 0 desliga o timer do mysql2 (sem o parâmetro ele usa 10s por padrão,
      // lib/connection_config.js); o prazo é só o timer abaixo, sempre o mesmo erro.
      const core = mysqlCore.createConnection({ uri, ssl: {}, connectTimeout: 0 });
      const rawStream = core.stream;
      const closeSockets = () => {
        for (const stream of new Set([core.stream, rawStream])) {
          try { stream?.destroy(); } catch { /* já fechado */ }
        }
      };
      return new Promise((resolve, reject) => {
        let done = false;
        const timer = setTimeout(() => {
          if (done) return;
          done = true;
          closeSockets();
          reject(new Error("prazo esgotado ao abrir a conexão"));
        }, left);
        core.on("error", error => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          closeSockets();
          reject(error);
        });
        core.once("connect", () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve(core.promise());
        });
      });
    }
    async function openBefore(deadline, { uri = dbUrl } = {}) {
      const conn = await connectBefore(deadline, { uri });
      if (Date.now() > deadline) {
        destroyConnection(conn);
        throw new Error("conexão aberta depois do prazo");
      }
      return conn;
    }
    async function queryBefore(conn, sql, deadline, { now = Date.now, kill = killOnServer } = {}) {
      const left = deadline - now();
      if (left <= 0) throw new Error("prazo esgotado antes da consulta");
      const pending = Promise.resolve().then(() => conn.query(sql));
      pending.catch(() => {});
      let timer;
      const expired = new Promise(resolve => { timer = setTimeout(resolve, left, EXPIRED); });
      try {
        const result = await Promise.race([pending, expired]);
        if (result === EXPIRED) {
          const cancel = await cancelQuery(conn, pending, kill);
          throw Object.assign(new Error("consulta passou do prazo"), { cancel });
        }
        if (now() > deadline) throw new Error("resposta chegou depois do prazo");
        return result;
      } finally {
        clearTimeout(timer);
      }
    }
    // Espera o gatilho fazer o fechamento falhar (contador zerado), dentro do prazo.
    // Devolve o instante real da falha (gravado pelo gatilho, relógio do banco), o instante em
    // que o teste a viu (relógio do teste; os dois na mesma máquina) e o instante, no banco,
    // da consulta que a viu.
    async function waitCloseFailure(deadline) {
      const conn = await openBefore(deadline);
      try {
        for (;;) {
          const [[row]] = await queryBefore(conn, "SELECT `n`, `em`, ROUND(UNIX_TIMESTAMP(NOW(3)) * 1000) AS `agora` FROM `tt_e2e_falhas`", deadline);
          if (row.n === 0) return { failedAtDb: Number(row.em), queryAtDb: Number(row.agora), seenAt: Date.now() };
          if (deadline - Date.now() <= 20) throw new Error("a 1ª tentativa não chegou ao fechamento");
          await sleep(20);
        }
      } finally {
        destroyConnection(conn);
      }
    }

    await step("espera do teste na adoção: recusa consulta travada, handshake travado e resposta depois do prazo", async () => {
      const mainStillWorks = async label => {
        const [[{ ok }]] = await db.query("SELECT 1 AS ok");
        assert.equal(Number(ok), 1, `conexão principal intacta (${label})`);
      };
      // Consulta travada no banco (SELECT SLEEP(10), prazo 300ms), com três tipos de KILL.
      const hung = async (label, kill) => {
        const conn = await mysql.createConnection({ uri: dbUrl, ssl: {} });
        const t0 = Date.now();
        let error = null;
        try {
          await queryBefore(conn, "SELECT SLEEP(10)", Date.now() + 300, kill ? { kill } : {});
        } catch (e) {
          error = e;
        } finally {
          destroyConnection(conn);
        }
        const ms = Date.now() - t0;
        assert.match(String(error?.message), /passou do prazo/, `${label}: recusada por prazo`);
        assert.equal(error.cancel.consultaAssentou, true, `${label}: a consulta pendente terminou`);
        assert.equal(conn.connection.stream.destroyed, true, `${label}: conexão dedicada fechada`);
        assert.ok(ms < 300 + 2 * CANCEL_WAIT_MS + 500, `${label}: liberada em ${ms}ms`);
        await mainStillWorks(label);
        return { ms, kill: error.cancel.kill };
      };
      const real = await hung("KILL de verdade");
      assert.equal(real.kill, "ok", "KILL de verdade respondeu");
      const rejected = await hung("KILL recusado", () => Promise.reject(new Error("KILL recusado")));
      assert.match(rejected.kill, /falhou: KILL recusado/);
      const blocked = await hung("KILL sem resposta", () => new Promise(() => {}));
      assert.equal(blocked.kill, "sem resposta");
      // Consulta que nunca termina, nem com o socket fechado: a espera acaba no limite.
      const never = { threadId: 0, query: () => new Promise(() => {}), destroy() {} };
      const t0 = Date.now();
      const neverError = await queryBefore(never, "x", Date.now() + 300, { kill: () => new Promise(() => {}) }).catch(e => e);
      const neverMs = Date.now() - t0;
      assert.match(String(neverError?.message), /passou do prazo/);
      assert.deepEqual(neverError.cancel, { kill: "sem resposta", consultaAssentou: false });
      assert.ok(neverMs < 300 + 2 * CANCEL_WAIT_MS + 500, `consulta que nunca termina liberada em ${neverMs}ms`);
      // Resposta que chega depois do prazo (relógio adiantado logo após a resposta): recusada.
      let late = false;
      const fake = { query: () => new Promise(r => setTimeout(() => { late = true; r([[{ n: 0 }]]); }, 50)) };
      const deadline = Date.now() + 1000;
      await assert.rejects(queryBefore(fake, "x", deadline, { now: () => (late ? deadline + 1 : Date.now()) }), /depois do prazo/);
      // Prazo já vencido: nem consulta, nem abre conexão.
      let asked = false;
      await assert.rejects(queryBefore({ query: () => { asked = true; } }, "x", Date.now() - 1), /esgotado/);
      assert.equal(asked, false, "não consultou com o prazo vencido");
      await assert.rejects(openBefore(Date.now() - 1), /esgotado antes de abrir/);
      // Banco que aceita o TCP e trava no handshake: sem mandar nada, ou mandando só o começo
      // do pacote de handshake (cabeçalho de 100 bytes, só 12 chegam). No segundo caso o
      // connectTimeout do mysql2 é cancelado no primeiro dado; o prazo próprio tem de valer.
      const stalledServer = async mode => {
        const sockets = new Set();
        let closed = 0;
        const server = net.createServer(socket => {
          sockets.add(socket);
          socket.on("error", () => {});
          socket.on("close", () => { closed++; });
          if (mode === "parcial") socket.write(Buffer.concat([Buffer.from([100, 0, 0, 0, 10]), Buffer.from("8.0.0-x\0")]));
        });
        await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
        return {
          uri: `mysql://teste:teste@127.0.0.1:${server.address().port}/teste`,
          accepted: () => sockets.size,
          closed: () => closed,
          stop: () => new Promise(resolve => { for (const socket of sockets) socket.destroy(); server.close(() => resolve()); }),
        };
      };
      const socketsClosedBy = async (server, ms) => {
        const until = Date.now() + ms;
        while (Date.now() < until && server.closed() < server.accepted()) await sleep(10);
        return server.accepted() > 0 && server.closed() === server.accepted();
      };
      const handshakeTimes = {};
      for (const mode of ["sem-dados", "parcial"]) {
        const server = await stalledServer(mode);
        try {
          let t0 = Date.now();
          await assert.rejects(openBefore(Date.now() + 300, { uri: server.uri }), /prazo esgotado ao abrir a conexão/, `${mode}: abertura recusada no prazo`);
          const openMs = Date.now() - t0;
          assert.ok(openMs < 300 + 500, `${mode}: abertura liberada em ${openMs}ms`);
          assert.equal(await socketsClosedBy(server, 500), true, `${mode}: socket da abertura fechado`);
          t0 = Date.now();
          await assert.rejects(killOnServer(1, { uri: server.uri }), /prazo esgotado ao abrir a conexão/, `${mode}: KILL recusado no prazo`);
          const killMs = Date.now() - t0;
          assert.ok(killMs < CANCEL_WAIT_MS + 500, `${mode}: KILL liberado em ${killMs}ms`);
          assert.equal(server.accepted(), 2, `${mode}: duas conexões recebidas`);
          assert.equal(await socketsClosedBy(server, 500), true, `${mode}: nenhuma conexão auxiliar abandonada`);
          handshakeTimes[mode] = { aberturaMs: openMs, killMs };
        } finally {
          await server.stop();
        }
      }
      // Prazo maior que o timeout padrão do mysql2 (10s): vale o prazo próprio, não o do driver.
      {
        const server = await stalledServer("sem-dados");
        try {
          const t0 = Date.now();
          await assert.rejects(openBefore(Date.now() + 10_500, { uri: server.uri }), /prazo esgotado ao abrir a conexão/, "prazo de 10,5s: recusa pelo prazo próprio");
          const ms = Date.now() - t0;
          assert.ok(ms >= 10_400 && ms < 10_500 + 500, `prazo de 10,5s respeitado (${ms}ms)`);
          assert.equal(await socketsClosedBy(server, 500), true, "prazo de 10,5s: socket fechado");
          handshakeTimes["sem-dados-prazo-10500"] = { aberturaMs: ms };
        } finally {
          await server.stop();
        }
      }
      // A consulta travada de verdade, com o KILL indo para um banco que trava no handshake:
      // o cancelamento segue dentro do limite e a conexão do KILL não fica aberta.
      const stalled = await stalledServer("parcial");
      let stalledKill;
      try {
        stalledKill = await hung("KILL com handshake travado", threadId => killOnServer(threadId, { uri: stalled.uri }));
        assert.match(stalledKill.kill, /falhou: prazo esgotado ao abrir a conexão/);
        assert.equal(await socketsClosedBy(stalled, 500), true, "conexão do KILL fechada");
      } finally {
        await stalled.stop();
      }
      await mainStillWorks("fim");
      report.esperaDoTesteNaAdocao = {
        consultaTravadaLiberadaEmMs: { killDeVerdade: real.ms, killRecusado: rejected.ms, killSemResposta: blocked.ms, consultaQueNuncaTermina: neverMs, killComHandshakeTravado: stalledKill.ms },
        handshakeTravado: handshakeTimes,
      };
      log(`espera do teste: consulta travada liberada (KILL ok ${real.ms}ms, KILL recusado ${rejected.ms}ms, KILL sem resposta ${blocked.ms}ms, nunca termina ${neverMs}ms, KILL com handshake travado ${stalledKill.ms}ms); resposta atrasada recusada; handshake travado ${JSON.stringify(handshakeTimes)}`);
    });
    function armReadFault(code, times, mode) {
      fs.mkdirSync(barrierDir, { recursive: true });
      fs.rmSync(barrierFile("falhas"), { force: true });
      fs.writeFileSync(barrierFile("falhar"), ["confirmStart", code, times, mode].filter(Boolean).join(":"));
    }
    const disarmReadFault = () => fs.rmSync(barrierFile("falhar"), { force: true });
    function readFaults(code) {
      try {
        return fs.readFileSync(barrierFile("falhas"), "utf8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l)).filter(f => f.valor === code);
      } catch { return []; }
    }
    async function waitReadFaults(code, n, timeoutMs = WAIT_MS) {
      const until = Date.now() + timeoutMs;
      while (readFaults(code).length < n) {
        if (Date.now() > until) {
          // Diagnóstico: o que as conexões do banco descartável estão fazendo agora.
          const [busy] = await db.query("SELECT `ID`, `COMMAND`, `TIME`, `STATE`, LEFT(`INFO`, 120) AS `INFO` FROM information_schema.PROCESSLIST WHERE `COMMAND` <> 'Sleep' AND `ID` <> CONNECTION_ID()");
          throw new Error(`a leitura de confirmStart falhou ${readFaults(code).length} de ${n} vez(es); conexões ocupadas: ${JSON.stringify(busy)}`);
        }
        await sleep(20);
      }
    }
    async function playersFor(prefix, count) {
      const players = [];
      for (let i = 1; i <= count; i++) {
        const u = await newUser(`${prefix} ${i}`);
        players.push({ ...u, socket: await connect(u.user, u.cookie) });
      }
      return players;
    }
    /** Cria a sala/mesa em A e arma a falha da leitura com o código antes da última entrada. */
    async function startWithReadFault(mode, players, times, faultMode) {
      if (mode === "1v1") {
        const room = await emit(players[0].socket, "create_room", { mode: "1v1", stakeTier: "amistoso", region: "43" });
        created.rooms.add(room.code);
        armReadFault(room.code, times, faultMode);
        return { code: room.code, lastJoin: quiet([emit(players[1].socket, "join_room", { code: room.code })])[0] };
      }
      const t = await emit(players[0].socket, "create_in_person_table", { mode });
      assert.equal(t?.success, true, `mesa: ${t?.error}`);
      created.rooms.add(t.code);
      for (const p of players.slice(1, -1)) {
        const r = await emit(p.socket, "join_room", { code: t.code, inPersonToken: t.inviteToken });
        assert.equal(r?.success, true, `entrada na mesa: ${r?.error}`);
      }
      armReadFault(t.code, times, faultMode);
      return { code: t.code, lastJoin: quiet([emit(players.at(-1).socket, "join_room", { code: t.code, inPersonToken: t.inviteToken })])[0] };
    }
    const tags = players => players.map((p, i) => [`A${i + 1}`, p.socket]);
    const perPlayer = (log, count) => Array.from({ length: count }, (_, i) => log.filter(([who]) => who === `A${i + 1}`).length);

    for (const adoption of [false, true]) {
      for (const [mode, count] of [["1v1", 2], ["2v2", 4], ["3v3", 6]]) {
        const path = adoption ? "adoção" : "criação";
        await step(`conferência falha uma vez (${path} ${mode}): a nova tentativa anuncia uma vez, com a mesma partida`, async () => {
          const observer = await newUser(`Conferencia ${mode} Contador`);
          const players = await playersFor(`Conferencia ${adoption ? "Adocao" : "Criacao"} ${mode}`, count);
          if (adoption) await releaseFailure.arm();
          const inGameBefore = await inGameOn(observer, baseUrl);
          const startLog = collect(tags(players), "game_started");
          const errors = collect(tags(players), "game_error");
          try {
            const { code, lastJoin } = await startWithReadFault(mode, players, 1);
            const lastJoinSentAt = Date.now();
            // Adoção: a leitura que falha só vem na nova tentativa, depois de a 1ª falhar no
            // fechamento e de 3s de espera. A janela de 15s para a leitura começa quando o
            // teste observa a falha do fechamento (contador zerado; ver falhaRealAteTesteVerMs),
            // não na entrada do último jogador: com o banco lento, entrar na mesa e a 1ª
            // tentativa já levam vários segundos, e a janela contada da entrada podia acabar
            // antes da nova tentativa.
            let closeFailure = null;
            if (adoption) closeFailure = await waitCloseFailure(Date.now() + 30_000);
            await waitReadFaults(code, 1, 15_000);
            const readFailedAt = readFaults(code)[0]?.em ?? null;
            const atFailure = await snapshotOf(code);
            const startsAtFailure = startLog.length;
            const until = Date.now() + 15_000;
            while (new Set(startLog.map(([who]) => who)).size < count && Date.now() < until) await sleep(50);
            await sleep(2500); // um anúncio a mais apareceria aqui
            await lastJoin.catch(() => null);
            const after = await snapshotOf(code);
            const inGameAfter = await inGameOn(observer, baseUrl);
            const first = startLog[0]?.[1];
            report[`conferencia${adoption ? "Adocao" : "Criacao"}${mode}`] = {
              sala: code,
              falhasNaLeitura: readFaults(code).length,
              gravadoNaFalha: { status: atFailure.status, evento: atFailure.lastEventId, versao: atFailure.version },
              gravadoDepois: { status: after.status, evento: after.lastEventId, versao: after.version },
              gameStartedPorJogador: perPlayer(startLog, count),
              anunciadoAntesDaNovaTentativa: startsAtFailure,
              patrocinador: first?.sponsor?.name ?? null,
              faltavamNoAnuncio: first ? atFailure.state.sponsorReleaseAt - startLog[0][2] : null,
              contagemNoAnuncio: first ? first.sponsorReleaseAt !== undefined : null,
              patrocinadorGravado: atFailure.state.sponsorAd?.name ?? null,
              avisos: errors.map(([who, d]) => [who, d?.code ?? d?.message]),
              jogadoresEmJogoA: { inicioDaEtapa: inGameBefore, depois: inGameAfter },
              // Contados do envio da entrada do último jogador (onde a janela começava antes).
              // A falha real do fechamento vem do gatilho (relógio do banco); "ver" é quando o
              // teste recebeu a resposta com o contador zerado (relógio do teste; banco e teste
              // na mesma máquina, mesmo relógio). A janela de 15s começa nesse "ver".
              tempos: {
                ultimaEntradaAteFalhaRealDoFechamentoMs: closeFailure === null ? null : closeFailure.failedAtDb - lastJoinSentAt,
                falhaRealAteTesteVerMs: closeFailure === null ? null : closeFailure.seenAt - closeFailure.failedAtDb,
                falhaRealAteConsultaQueViuNoBancoMs: closeFailure === null ? null : closeFailure.queryAtDb - closeFailure.failedAtDb,
                ultimaEntradaAteTesteVerAFalhaMs: closeFailure === null ? null : closeFailure.seenAt - lastJoinSentAt,
                ultimaEntradaAteLeituraQueFalhouMs: readFailedAt === null ? null : readFailedAt - lastJoinSentAt,
              },
            };
            assert.equal(readFaults(code).length, 1, "a leitura de confirmStart falhou uma vez");
            assert.equal(atFailure.status, "active", "partida gravada e ativa na falha");
            assert.equal(atFailure.lastEventId, "sponsor_release", "prazo fechado antes da leitura que falhou");
            assert.equal(startsAtFailure, 0, "nada anunciado antes da nova tentativa");
            assert.deepEqual(perPlayer(startLog, count), Array(count).fill(1), `um game_started por jogador: ${JSON.stringify(perPlayer(startLog, count))}`);
            assert.equal(after.version, atFailure.version, "nada gravado na snapshot pela nova tentativa");
            assert.equal(JSON.stringify(after.state), JSON.stringify(atFailure.state), "mesmas cartas, mesmo patrocinador, mesmo prazo");
            // O prazo é o gravado e não muda. Se a nova tentativa anunciar depois dele (banco
            // lento: 3s de espera mais as idas ao banco), o game_started sai sem contagem,
            // como qualquer partida já liberada (releaseInfo).
            const releaseAt = atFailure.state.sponsorReleaseAt;
            for (const [who, d, at] of startLog) {
              if (d.sponsorReleaseAt === undefined) {
                assert.ok(at >= releaseAt - 50, `${who}: game_started sem contagem antes do prazo gravado (${releaseAt - at}ms antes)`);
              } else {
                assert.equal(d.sponsorReleaseAt, releaseAt, `${who}: prazo anunciado = gravado`);
                assert.equal(d.sponsor?.name, first.sponsor?.name, `${who}: mesmo patrocinador`);
              }
            }
            assert.ok(inGameAfter - inGameBefore <= count, `contador somou mais de uma vez: ${inGameBefore} → ${inGameAfter}`);
            log(`conferência falhou (${path} ${mode}): nova tentativa anunciou uma vez, mesma partida gravada`);
          } finally {
            disarmReadFault();
            if (adoption) await releaseFailure.drop();
            players.forEach(p => p.socket.disconnect());
          }
        });
      }
    }

    for (const [mode, count] of [["1v1", 2], ["2v2", 4]]) {
      await step(`conferência falha sempre (${mode}): termina com aviso, sem anúncio`, async () => {
        const observer = await newUser(`Permanente ${mode} Contador`);
        const players = await playersFor(`Permanente ${mode}`, count);
        const inGameBefore = await inGameOn(observer, baseUrl);
        const startLog = collect(tags(players), "game_started");
        const errors = collect(tags(players), "game_error");
        try {
          const { code, lastJoin } = await startWithReadFault(mode, players, "sempre");
          await waitReadFaults(code, 1, 15_000);
          const atFailure = await snapshotOf(code);
          const until = Date.now() + 15_000;
          while (new Set(errors.map(([who]) => who)).size < count && Date.now() < until) await sleep(50);
          await sleep(4000); // uma tentativa a mais (3s) apareceria aqui
          await lastJoin.catch(() => null);
          const after = await snapshotOf(code);
          const inGameAfter = await inGameOn(observer, baseUrl);
          report[`conferenciaPermanente${mode}`] = {
            sala: code,
            falhasNaLeitura: readFaults(code).length,
            gameStarted: startLog.length,
            avisos: errors.map(([who, d]) => [who, d?.message]),
            gravado: { status: after.status, evento: after.lastEventId, versao: after.version },
            jogadoresEmJogoA: { inicioDaEtapa: inGameBefore, depois: inGameAfter },
          };
          assert.equal(startLog.length, 0, "nada anunciado");
          assert.equal(readFaults(code).length, 3, `três tentativas (orçamento da sala): ${readFaults(code).length}`);
          assert.deepEqual(perPlayer(errors, count), Array(count).fill(1), `um aviso por jogador: ${JSON.stringify(perPlayer(errors, count))}`);
          assert.ok(errors.every(([, d]) => /Não foi possível preparar a partida/.test(d?.message ?? "")), "aviso de que a partida não começou");
          assert.equal(after.version, atFailure.version, "nenhuma outra partida distribuída");
          assert.equal(JSON.stringify(after.state), JSON.stringify(atFailure.state), "snapshot igual ao gravado");
          assert.ok(inGameAfter <= inGameBefore, `contador subiu sem anúncio: ${inGameBefore} → ${inGameAfter}`);
          log(`conferência falha sempre (${mode}): três tentativas e aviso explícito, sem anúncio`);
        } finally {
          disarmReadFault();
          players.forEach(p => p.socket.disconnect());
        }
      });
    }

    await step("conferência sem snapshot no banco (1v1): aviso na hora, sem nova tentativa", async () => {
      const players = await playersFor("Sem Snapshot", 2);
      const startLog = collect(tags(players), "game_started");
      const errors = collect(tags(players), "game_error");
      try {
        const { code, lastJoin } = await startWithReadFault("1v1", players, "sempre", "vazio");
        await waitReadFaults(code, 1, 15_000);
        await sleep(4500);
        await lastJoin.catch(() => null);
        report.conferenciaSemSnapshot = { sala: code, leiturasVazias: readFaults(code).length, gameStarted: startLog.length, avisos: errors.map(([who, d]) => [who, d?.code ?? d?.message]) };
        assert.equal(startLog.length, 0, "nada anunciado");
        assert.equal(readFaults(code).length, 1, `sem nova tentativa: ${readFaults(code).length} leituras`);
        assert.deepEqual(perPlayer(errors, 2), [1, 1], `um aviso por jogador: ${JSON.stringify(perPlayer(errors, 2))}`);
        assert.ok(errors.every(([, d]) => d?.code === "start_failed"), "aviso start_failed");
        log("conferência sem snapshot: aviso na hora, sem nova tentativa e sem anúncio");
      } finally {
        disarmReadFault();
        players.forEach(p => p.socket.disconnect());
      }
    });

    for (const [mode, count] of [["1v1", 2], ["2v2", 4]]) {
      await step(`conferência falha e a partida é encerrada antes da nova tentativa (${mode}): não reabre`, async () => {
        const observer = await newUser(`Encerrada Retry ${mode} Contador`);
        const players = await playersFor(`Encerrada Retry ${mode}`, count);
        const inGameBefore = await inGameOn(observer, baseUrl);
        const startLog = collect(tags(players), "game_started");
        const errors = collect(tags(players), "game_error");
        try {
          const { code, lastJoin } = await startWithReadFault(mode, players, 1);
          await waitReadFaults(code, 1, 15_000);
          const who = players[1];
          const [st] = quiet([waitFor(who.socket, "game_state", 3000)]);
          const rec = await emit(who.socket, "reconnect_game", {});
          assert.equal(rec?.success, true, `reconexão em A: ${rec?.error}`);
          await st.catch(() => null);
          const left = await emit(who.socket, "leave_match", {});
          assert.equal(left?.ok, true, `saída em A: ${JSON.stringify(left)}`);
          const ended = await snapshotOf(code);
          assert.equal(ended.status, "finished", "fim gravado antes da nova tentativa");
          const inGameBeforeRetry = await inGameOn(observer, baseUrl);
          await lastJoin.catch(() => null);
          await checkNoStart({ label: `conferenciaEncerrada${mode}`, code, mode, startLog, errors, ended, inGameBefore, inGameBeforeRelease: inGameBeforeRetry, observer, extra: { falhasNaLeitura: readFaults(code).length } });
          log(`conferência falhou e a partida acabou antes da nova tentativa (${mode}): não reabriu nem anunciou`);
        } finally {
          disarmReadFault();
          players.forEach(p => p.socket.disconnect());
        }
      });
    }

    // ── 4g. A versão da sala muda na espera da nova tentativa (rodada 8) ──
    // A leitura de confirmStart falha; antes da nova tentativa, uma atualização legítima
    // muda a versão da sala nesta instância e a partida continua ativa. A nova tentativa
    // não pode ser descartada: cada jogador recebe um game_started, com a partida gravada.
    /** Prazo, patrocinador e cartas de um snapshot (o que o anúncio não pode mudar). */
    const dealt = snap => JSON.stringify({ release: snap.state.sponsorReleaseAt, sponsor: snap.state.sponsorAd ?? null, hands: snap.state.hands });
    async function waitAllStarted(startLog, count, timeoutMs = 15_000) {
      const until = Date.now() + timeoutMs;
      while (new Set(startLog.map(([who]) => who)).size < count && Date.now() < until) await sleep(50);
      await sleep(2500); // um anúncio a mais apareceria aqui
    }

    for (const [mode, count] of [["1v1", 2], ["2v2", 4], ["3v3", 6]]) {
      await step(`conferência falha e um jogador reconecta sem sair (${mode}): a nova tentativa anuncia`, async () => {
        const observer = await newUser(`Reconecta ${mode} Contador`);
        const players = await playersFor(`Reconecta ${mode}`, count);
        const inGameBefore = await inGameOn(observer, baseUrl);
        const startLog = collect(tags(players), "game_started");
        const errors = collect(tags(players), "game_error");
        try {
          const { code, lastJoin } = await startWithReadFault(mode, players, 1);
          await waitReadFaults(code, 1, 15_000);
          const atFailure = await snapshotOf(code);
          const who = players[1];
          const [st] = quiet([waitFor(who.socket, "game_state", 3000)]);
          const rec = await emit(who.socket, "reconnect_game", {});
          assert.equal(rec?.success, true, `reconexão em A: ${rec?.error}`);
          await st.catch(() => null);
          const afterReconnect = await snapshotOf(code);
          const startsBeforeRetry = startLog.length;
          await waitAllStarted(startLog, count);
          await lastJoin.catch(() => null);
          const final = await snapshotOf(code);
          const inGameAfter = await inGameOn(observer, baseUrl);
          report[`reconexaoNaEspera${mode}`] = {
            sala: code,
            falhasNaLeitura: readFaults(code).length,
            versaoNaFalha: atFailure.version,
            depoisDaReconexao: { versao: afterReconnect.version, evento: afterReconnect.lastEventId, status: afterReconnect.status },
            gravadoNoFim: { versao: final.version, evento: final.lastEventId, status: final.status },
            anunciadoAntesDaNovaTentativa: startsBeforeRetry,
            gameStartedPorJogador: perPlayer(startLog, count),
            contagemNoAnuncio: startLog[0] ? startLog[0][1].sponsorReleaseAt !== undefined : null,
            avisos: errors.map(([w, d]) => [w, d?.code ?? d?.message]),
            jogadoresEmJogoA: { inicioDaEtapa: inGameBefore, depois: inGameAfter },
          };
          assert.equal(readFaults(code).length, 1, "a leitura de confirmStart falhou uma vez");
          if (mode === "1v1") {
            // 1x1: a reconexão grava a marca de retorno e a versão sobe.
            assert.equal(afterReconnect.version, atFailure.version + 1, `reconexão gravou: versão ${atFailure.version} → ${afterReconnect.version}`);
            assert.equal(afterReconnect.lastEventId, "reconnect:p2", "evento da reconexão");
          } else {
            // Equipes: a reconexão na mesma instância não grava (restoreTeamSeat só lê); a
            // mudança de versão nas equipes é coberta pela etapa da jogada, abaixo.
            assert.equal(afterReconnect.version, atFailure.version, `reconexão de equipe não grava: ${atFailure.version} → ${afterReconnect.version}`);
          }
          assert.equal(afterReconnect.status, "active", "partida continua ativa");
          assert.equal(startsBeforeRetry, 0, "nada anunciado antes da nova tentativa");
          assert.deepEqual(perPlayer(startLog, count), Array(count).fill(1), `um game_started por jogador: ${JSON.stringify(perPlayer(startLog, count))}`);
          assert.equal(final.status, "active", "partida ativa depois do anúncio");
          assert.equal(final.version, afterReconnect.version, "o anúncio não grava nada");
          assert.equal(dealt(final), dealt(atFailure), "mesmas cartas, mesmo patrocinador, mesmo prazo");
          assert.equal(errors.length, 0, `sem aviso de erro: ${JSON.stringify(errors.map(([w, d]) => [w, d?.code ?? d?.message]))}`);
          assert.ok(inGameAfter - inGameBefore <= count, `contador somou mais de uma vez: ${inGameBefore} → ${inGameAfter}`);
          log(`conferência falhou e ${mode === "1v1" ? "a reconexão subiu a versão" : "houve reconexão"} na espera (${mode}): um anúncio por jogador`);
        } finally {
          disarmReadFault();
          players.forEach(p => p.socket.disconnect());
        }
      });
    }

    for (const [mode, count] of [["2v2", 4], ["3v3", 6]]) {
      await step(`conferência falha e a mesa grava uma jogada na espera (${mode}): a nova tentativa anuncia`, async () => {
        const observer = await newUser(`Jogada Espera ${mode} Contador`);
        const players = await playersFor(`Jogada Espera ${mode}`, count);
        const inGameBefore = await inGameOn(observer, baseUrl);
        const startLog = collect(tags(players), "game_started");
        const errors = collect(tags(players), "game_error");
        try {
          // Duas falhas: a jogada só vale depois do prazo (~5s), e a 2ª tentativa sai ~3s depois
          // da 1ª falha. A jogada entra entre a 2ª falha e a 3ª tentativa.
          const { code, lastJoin } = await startWithReadFault(mode, players, 2);
          await waitReadFaults(code, 1, 15_000);
          const atFailure = await snapshotOf(code);
          // Depois da 2ª falha, só quem tem a vez reconecta em A (para receber a mão) e joga
          // depois do prazo gravado. Reconectar todos levaria segundos com o banco lento e
          // cruzaria a regravação dos assentos da nova tentativa (apagar e inserir, sem
          // transação, já na main): nesse intervalo a reconexão não acha a partida.
          await waitReadFaults(code, 2, 15_000);
          const startsBeforeRetry = startLog.length;
          const turnRole = atFailure.state.turn;
          const [seats] = await db.query("SELECT `userId`, `seat` FROM `activeOnlineGamePlayers` WHERE `roomCode` = ?", [code]);
          const turnSeat = seats.find(s => `p${s.seat}` === turnRole);
          assert.ok(turnSeat, `assento de quem tem a vez (${turnRole})`);
          const turnPlayer = players.find(p => p.user.id === turnSeat.userId);
          assert.ok(turnPlayer, "jogador da vez é desta etapa");
          const [stp] = quiet([waitFor(turnPlayer.socket, "game_state", 5000, s => s?.reconnected === true)]);
          const rec = await emit(turnPlayer.socket, "reconnect_game", {});
          assert.equal(rec?.success, true, `reconexão em A: ${rec?.error}`);
          const turnState = await stp;
          assert.equal(turnState.myRole, turnRole, "estado reenviado a quem tem a vez");
          const wait = atFailure.state.sponsorReleaseAt - Date.now() + 200;
          if (wait > 0) await sleep(wait);
          const card = turnState.myHand[0].id;
          const played = await emit(turnPlayer.socket, "team_play_card", { cardId: card });
          assert.equal(played?.ok, true, `jogada depois do prazo: ${JSON.stringify(played)}`);
          const afterPlay = await snapshotOf(code);
          const startsAtPlay = startLog.length;
          await waitAllStarted(startLog, count);
          await lastJoin.catch(() => null);
          const final = await snapshotOf(code);
          const inGameAfter = await inGameOn(observer, baseUrl);
          report[`jogadaNaEspera${mode}`] = {
            sala: code,
            falhasNaLeitura: readFaults(code).length,
            versaoNaFalha: atFailure.version,
            depoisDaJogada: { versao: afterPlay.version, evento: afterPlay.lastEventId, status: afterPlay.status },
            gravadoNoFim: { versao: final.version, evento: final.lastEventId, status: final.status },
            anunciadoAntesDaJogada: startsAtPlay,
            gameStartedPorJogador: perPlayer(startLog, count),
            avisos: errors.map(([w, d]) => [w, d?.code ?? d?.message]),
            jogadoresEmJogoA: { inicioDaEtapa: inGameBefore, depois: inGameAfter },
          };
          assert.equal(startsBeforeRetry, 0, "nada anunciado depois da 2ª falha");
          assert.equal(startsAtPlay, 0, "nada anunciado antes da jogada (a 3ª tentativa vem depois)");
          assert.equal(readFaults(code).length, 2, "a leitura de confirmStart falhou duas vezes");
          assert.equal(afterPlay.version, atFailure.version + 1, `jogada gravada: versão ${atFailure.version} → ${afterPlay.version}`);
          assert.equal(afterPlay.lastEventId, `team_play_card:${card}`, "evento da jogada");
          assert.equal(afterPlay.status, "active", "partida continua ativa");
          assert.deepEqual(perPlayer(startLog, count), Array(count).fill(1), `um game_started por jogador: ${JSON.stringify(perPlayer(startLog, count))}`);
          assert.equal(final.version, afterPlay.version, "o anúncio não grava nada (nem volta a jogada)");
          assert.equal(JSON.stringify(final.state), JSON.stringify(afterPlay.state), "anunciada a partida com a jogada gravada");
          assert.equal(final.state.sponsorReleaseAt, atFailure.state.sponsorReleaseAt, "mesmo prazo");
          assert.equal(JSON.stringify(final.state.sponsorAd ?? null), JSON.stringify(atFailure.state.sponsorAd ?? null), "mesmo patrocinador");
          assert.equal(errors.length, 0, `sem aviso de erro: ${JSON.stringify(errors.map(([w, d]) => [w, d?.code ?? d?.message]))}`);
          assert.ok(inGameAfter - inGameBefore <= count, `contador somou mais de uma vez: ${inGameBefore} → ${inGameAfter}`);
          log(`conferência falhou e a jogada subiu a versão na espera (${mode}): um anúncio por jogador`);
        } finally {
          disarmReadFault();
          players.forEach(p => p.socket.disconnect());
        }
      });
    }

    // ── 4h. Assentos regravados de uma vez só (PR dos assentos) ──
    // A nova tentativa do início das equipes regrava os assentos (saveActiveOnlineGamePlayers).
    // A barreira para logo depois do DELETE dos assentos, antes do INSERT. Nesse momento, quem
    // lê os assentos de fora tem de ver os assentos antigos, e um jogador que não é o 1º nem
    // o 2º assento tem de conseguir reconectar (antes: "No active game found").
    for (const [mode, count] of [["2v2", 4], ["3v3", 6]]) {
      await step(`assentos regravados ${mode}: no meio da regravação os assentos não somem e o 3º assento reconecta`, async () => {
        await releaseFailure.arm();
        const players = await playersFor(`Assentos ${mode}`, count);
        const startLog = collect(tags(players), "game_started");
        const errors = collect(tags(players), "game_error");
        try {
          const { code, lastJoin } = await startOnA(mode, players);
          const until = Date.now() + WAIT_MS;
          for (;;) {
            const [[{ n }]] = await db.query("SELECT `n` FROM `tt_e2e_falhas`");
            if (n === 0) break;
            if (Date.now() > until) throw new Error("a 1ª tentativa não chegou ao fechamento");
            await sleep(20);
          }
          const seatsOf = async () => (await db.query("SELECT `userId`, `seat`, `team` FROM `activeOnlineGamePlayers` WHERE `roomCode` = ? ORDER BY `seat`", [code]))[0]
            .map(r => [Number(r.userId), Number(r.seat), r.team]);
          const before = await seatsOf();
          assert.equal(before.length, count, `assentos gravados na 1ª tentativa: ${before.length}`);
          armBarrier("delete:activeOnlineGamePlayers");
          const parkedAt = await waitParked();
          const during = await seatsOf();
          const who = players[2];
          // O estado da reconexão é obrigatório (sem ele a etapa falha): só o game_state
          // marcado como reconexão desta sala, para este jogador.
          const [st] = quiet([waitFor(who.socket, "game_state", 5000, d => d?.reconnected === true && d?.roomCode === code)]);
          const rec = await emit(who.socket, "reconnect_game", {});
          const state = await st.catch(error => ({ erro: String(error?.message ?? error) }));
          await releaseBarrier(parkedAt);
          await lastJoin.catch(() => null);
          await waitAllStarted(startLog, count);
          const after = await seatsOf();
          report[`assentosRegravados${mode}`] = {
            sala: code,
            assentosAntes: before.length,
            assentosNoMeio: during.length,
            reconexao3oAssento: rec?.success ? "ok" : rec?.error ?? null,
            estadoDaReconexao: state?.erro ?? { sala: state.roomCode, papel: state.myRole, equipes: state.isTeamGame, participantes: state.participants?.length },
            assentosDepois: after.length,
            anunciosPorJogador: perPlayer(startLog, count),
          };
          assert.equal(during.length, count, `no meio da regravação a sala ficou com ${during.length} assento(s)`);
          assert.deepEqual(during, before, "no meio da regravação ficam os assentos antigos");
          assert.equal(rec?.success, true, `reconexão do 3º assento no meio da regravação: ${rec?.error}`);
          assert.equal(state?.erro, undefined, `estado da reconexão não chegou: ${state?.erro}`);
          const mine = before.find(([userId]) => userId === who.user.id);
          assert.ok(mine, "o 3º jogador tem assento gravado");
          assert.equal(state.roomCode, code, "estado da mesma sala");
          assert.equal(state.isTeamGame, true, "estado de partida por equipes");
          assert.equal(state.myRole, `p${mine[1]}`, `papel do jogador: ${state.myRole}`);
          assert.equal(state.myName, who.user.name, "nome do jogador no estado");
          assert.deepEqual(
            [...state.participants].sort((a, b) => a.seat - b.seat).map(p => [p.userId, p.seat, p.team, p.role]),
            before.map(([userId, seat, team]) => [userId, seat, team, `p${seat}`]),
            "participantes do estado = assentos gravados",
          );
          assert.deepEqual(after, before, "depois da regravação, os mesmos assentos (sem duplicar)");
          assert.deepEqual(perPlayer(startLog, count), Array(count).fill(1), `um game_started por jogador: ${JSON.stringify(perPlayer(startLog, count))}`);
          assert.equal(errors.length, 0, `sem aviso de erro: ${JSON.stringify(errors.map(([w, d]) => [w, d?.code ?? d?.message]))}`);
          log(`assentos regravados ${mode}: ${during.length} assentos no meio, 3º assento reconectou, um anúncio por jogador`);
        } finally {
          disarmBarrier();
          await releaseFailure.drop();
          players.forEach(p => p.socket.disconnect());
        }
      });
    }
  }

  // ── 5. Painel muda a campanha: o jogo segue em até 30s ─────────────────
  await step("campanha desligada sai e plano alterado vale em até 30s", async () => {
    const all = (await query("sponsor.listAll", undefined, admin.cookie)).data;
    const gold = all.find(s => s.name === N("Erva-Mate Pampa"));
    const bronze = all.find(s => s.name === N("Selaria Bronze"));
    assert.equal((await mutate("sponsor.update", { id: gold.id, active: false }, admin.cookie)).data?.success, true);
    assert.equal((await mutate("sponsor.update", { id: bronze.id, plan: "prata" }, admin.cookie)).data?.success, true);
    const pub = (await query("sponsor.listActive")).data;
    assert.deepEqual(pub.map(s => [s.name, s.plan]), [[N("Selaria Bronze"), "prata"]], "lista pública muda na hora");
    log("esperando 31s o prazo da lista do servidor…");
    await sleep(31_000);
    const seen = [];
    for (let i = 0; i < 3; i++) {
      const m = await oneVsOne(`Depois Painel ${i}`);
      seen.push([m.hStart.sponsor?.name, m.hStart.sponsor?.plan]);
      m.hs.disconnect(); m.gs.disconnect();
    }
    assert.deepEqual(seen, [[N("Selaria Bronze"), "prata"], [N("Selaria Bronze"), "prata"], [N("Selaria Bronze"), "prata"]], `partidas depois da mudança: ${JSON.stringify(seen)}`);
    report.mudancaNoPainel = { desligado: N("Erva-Mate Pampa"), planoNovo: "prata", partidas: seen };
    log("desligado não aparece mais e o plano novo vale nas partidas seguintes");
  });

  const ok = results.every(r => r.ok);
  console.log(JSON.stringify({ ok, etapas: results, ...report }, null, 2));
  process.exitCode = ok ? 0 : 1;
} finally {
  sockets.forEach(s => s.disconnect());
  const leftovers = await cleanup();
  if (leftovers.length) console.log("Sobrou do teste (apagar à mão no banco descartável):", leftovers);
  else log("limpeza: apagado só o que esta execução criou");
  await db.end();
}
process.exit(process.exitCode ?? 0);
