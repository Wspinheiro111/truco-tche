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
import { checkMarker, checkTargets, probeSameDatabase, refuse } from "./lib/banco-descartavel.mjs";

const baseUrl = process.env.BASE_URL || "";
const dbUrl = process.env.DATABASE_URL || "";
// Opcional: segunda instância do servidor, no MESMO banco (retomada da sala pelo snapshot).
const secondUrl = process.env.E2E_SECOND_URL || "";
// Opcional (com banco lento): o banco recusa a regravação da liberação (gatilho de teste).
const faultRelease = process.env.E2E_FALHA_LIBERACAO === "1";
// O servidor em BASE_URL usa banco lento (teste de atraso de gravação).
const slowDb = process.env.E2E_BANCO_LENTO === "1";
const targetProblems = [
  ...checkTargets({ baseUrl, dbUrl, auth: process.env.TT_E2E_AUTORIZO }),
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
  const reg = await mutate("localAuth.register", { name: `${label} ${runId}`, email, pin: String(n), city: "Porto Alegre", state: "RS" });
  assert.ok(reg.data?.user?.id, `cadastro ${label}: ${JSON.stringify(reg.error)}`);
  created.users.add(reg.data.user.id);
  return { user: reg.data.user, cookie: reg.cookie, email };
}
const emit = (socket, event, data) => socket.timeout(WAIT_MS).emitWithAck(event, data);
const brToday = (offsetDays = 0) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" })
  .format(new Date(Date.now() + offsetDays * 86_400_000));

const results = [];
/** Roda uma etapa; uma falha não esconde as outras (para comparar código antigo e novo). */
async function step(name, fn) {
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
  const probe = await probeSameDatabase(db, { baseUrl, runId, runDomain: RUN_DOMAIN });
  created.users.add(probe.userId);
  if (probe.problems.length) {
    await db.query("DELETE FROM `users` WHERE `id` = ? AND `email` LIKE ?", [probe.userId, `%@${RUN_DOMAIN}`]);
    await db.end();
    refuse(probe.problems);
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
  const [[row]] = await db.execute("SELECT stateJson, turnDeadline, version, lastEventId FROM `activeOnlineGames` WHERE `roomCode` = ?", [code]);
  if (!row) return null;
  return { state: JSON.parse(row.stateJson), turnDeadline: row.turnDeadline ? new Date(row.turnDeadline).getTime() : null, version: row.version, lastEventId: row.lastEventId };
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
      // anúncio. Só o tempo dessa única regravação sai dos 5s (banco rápido: ~0).
      assert.ok(s.sponsorReleaseAt - s.serverNow >= (slowDb ? 4000 : 4850) && s.sponsorReleaseAt - s.serverNow <= 5000, `faltam ~5s: ${s.sponsorReleaseAt - s.serverNow}`);
    }
    assert.equal(m.hStart.sponsorReleaseAt, m.gStart.sponsorReleaseAt, "os dois recebem a mesma hora");
    const releaseAt = m.hStart.sponsorReleaseAt;
    const gravado = await assertSnapshotMatches(m.room.code, releaseAt, "1x1");
    assert.equal(m.hState.sponsorReleaseAt, releaseAt, "game_state leva a liberação");
    assert.ok(m.hState.turnTimeLeftMs > 34_000, `relógio da vez só corre depois da contagem: ${m.hState.turnTimeLeftMs}`);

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
      await db.query("DROP TRIGGER IF EXISTS `tt_e2e_falha_liberacao`");
      await db.query("CREATE TRIGGER `tt_e2e_falha_liberacao` BEFORE UPDATE ON `activeOnlineGames` FOR EACH ROW BEGIN IF NEW.lastEventId = 'sponsor_release' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'falha simulada ao gravar a liberacao'; END IF; END");
      try {
        const m = await oneVsOne("Falha Liberacao");
        await sleep(1500);
        const snap = await snapshotOf(m.room.code);
        assert.equal(snap.lastEventId, "game_started", "a regravação da liberação foi recusada pelo banco (gatilho)");
        // O anúncio só sai depois da nova tentativa, que adota o que está gravado.
        const delay = Math.min(...m.startLog.map(([, , at]) => at)) - m.joinedAt;
        assert.ok(delay >= 2500, `anúncio veio da nova tentativa (${delay}ms depois da entrada)`);
        assert.deepEqual(m.startLog.map(([who]) => who).sort(), ["guest", "host"], `um game_started por jogador: ${m.startLog.length}`);
        for (const [, d] of m.startLog) {
          if (d.sponsorReleaseAt !== undefined) assert.equal(d.sponsorReleaseAt, snap.state.sponsorReleaseAt, "anunciado = gravado");
          else assert.ok(snap.state.sponsorReleaseAt <= Date.now(), "sem contagem anunciada: a liberação gravada já tinha passado");
        }
        const card = m.turn.state.myHand[0].id;
        const reply = await emit(m.turn.socket, "play_card", { cardId: card });
        if (Date.now() < snap.state.sponsorReleaseAt - 200) assertBlocked(reply, "jogada antes da liberação gravada");
        report.falhaNaLiberacao = { sala: m.room.code, eventoGravado: snap.lastEventId, versao: snap.version, anuncioDepoisMs: delay, anuncios: m.startLog.length };
        log("falha ao gravar a liberação: nova tentativa anunciou só o que estava no banco");
        m.hs.disconnect(); m.gs.disconnect();
      } finally {
        await db.query("DROP TRIGGER IF EXISTS `tt_e2e_falha_liberacao`");
      }
    });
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
