// Patrocínio de ponta a ponta contra um servidor de verdade e um banco DESCARTÁVEL.
//
//   DATABASE_URL=mysql://tt:tt@127.0.0.1:33306/truco_teste BASE_URL=http://127.0.0.1:3130 \
//     node scripts/smoke-patrocinio-online.mjs
//
// Servidor recém-iniciado (a lista de patrocinadores fica 30s guardada nele).
// Recusa rodar se DATABASE_URL não apontar para 127.0.0.1/localhost: grava usuários,
// patrocinadores e partidas, e muda o papel de um usuário para admin.
//
// Cobre: painel (8 campos gravados, CNPJ alfanumérico, recusa de documento errado,
// permissão de admin), lista pública só com nome/mídia/link/plano, partida 1x1 e 2x2
// com contagem segurada pelo servidor (jogada recusada antes da liberação, aceita
// depois), reconexão no meio da contagem e partida sem patrocinador sem espera.
import { io } from "socket.io-client";
import assert from "node:assert/strict";
import mysql from "mysql2/promise";

const baseUrl = process.env.BASE_URL || "http://127.0.0.1:3130";
const dbUrl = process.env.DATABASE_URL || "";
if (!["127.0.0.1", "localhost"].includes(new URL(dbUrl || "mysql://x").hostname)) {
  console.error("Este teste só roda contra banco local descartável (DATABASE_URL em 127.0.0.1).");
  process.exit(2);
}
const runId = Date.now();
const sockets = [];
const log = (...a) => console.log("•", ...a);
const sleep = ms => new Promise(r => setTimeout(r, ms));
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

function waitFor(socket, event, timeoutMs = 8000, match = () => true) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { socket.off(event, h); reject(new Error(`Timeout aguardando ${event}`)); }, timeoutMs);
    const h = data => { if (!match(data)) return; clearTimeout(timer); socket.off(event, h); resolve(data); };
    socket.on(event, h);
  });
}
async function connect(user, cookie) {
  const socket = io(baseUrl, { path: "/api/socketio", extraHeaders: { cookie }, transports: ["websocket"], reconnection: false });
  await waitFor(socket, "connect");
  const auth = await socket.timeout(6000).emitWithAck("auth", { userId: user.id, userName: user.name });
  assert.equal(auth?.success, true, `auth: ${auth?.error}`);
  sockets.push(socket);
  return socket;
}
async function newUser(label) {
  const n = Math.floor(Math.random() * 900000 + 100000);
  const reg = await mutate("localAuth.register", { name: `${label} ${runId}`, email: `${label.toLowerCase().replace(/\W/g, "")}-${runId}@test.local`, pin: String(n), city: "Porto Alegre", state: "RS" });
  assert.ok(reg.data?.user?.id, `cadastro ${label}: ${JSON.stringify(reg.error)}`);
  return { user: reg.data.user, cookie: reg.cookie };
}
const emit = (socket, event, data) => socket.timeout(6000).emitWithAck(event, data);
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
// Banco descartável: começa sem patrocinador. Rodar com o servidor recém-iniciado
// (ele guarda a lista por 30s).
await db.execute("DELETE FROM `sponsorEvents`");
await db.execute("DELETE FROM `sponsors`");
const report = {};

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
  const started = [waitFor(hs, "game_started"), waitFor(gs, "game_started")];
  const states = [waitFor(hs, "game_state"), waitFor(gs, "game_state")];
  const joined = await emit(gs, "join_room", { code: room.code });
  assert.equal(joined?.success, true, `join: ${joined?.error}`);
  const [hStart, gStart] = await Promise.all(started);
  const [hState, gState] = await Promise.all(states);
  const byRole = { [hState.myRole]: { socket: hs, state: hState, user: host }, [gState.myRole]: { socket: gs, state: gState, user: guest } };
  const turn = byRole[hState.turn];
  const other = byRole[hState.turn === "p1" ? "p2" : "p1"];
  return { room, hs, gs, hStart, gStart, hState, gState, turn, other, host, guest };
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

  // ── 2. Painel: permissões, 8 campos, CNPJ alfanumérico, persistência ────
  const admin = await newUser("Admin Painel");
  await db.execute("UPDATE `users` SET `role` = 'admin' WHERE `id` = ?", [admin.user.id]);
  const plain = await newUser("Jogador Comum");
  let goldId = null;
  await step("painel só para admin", async () => {
  for (const [who, cookie] of [["anônimo", undefined], ["jogador comum", plain.cookie]]) {
    const list = await query("sponsor.listAll", undefined, cookie);
    assert.ok(list.error, `${who} não pode listar o painel`);
    const created = await mutate("sponsor.create", { name: "Invasor", mediaUrl: "https://cdn.example/x.png" }, cookie);
    assert.ok(created.error, `${who} não pode criar patrocinador`);
    const metrics = await query("sponsor.metrics", undefined, cookie);
    assert.ok(metrics.error, `${who} não pode ver métricas`);
  }
  log("painel recusa anônimo e jogador comum (listar, criar, métricas)");
  });

  await step("painel grava os 8 campos e confere CNPJ", async () => {

  const badDoc = await mutate("sponsor.create", { name: "Doc errado", mediaUrl: "https://cdn.example/x.png", document: "12.ABC.345/01DE-36" }, admin.cookie);
  assert.ok(badDoc.error, "CNPJ com dígito errado é recusado no servidor");
  const goldInput = {
    name: "Erva-Mate Pampa", mediaUrl: "https://cdn.example/pampa.png", mediaType: "image", linkUrl: "https://pampa.example/",
    active: true, displayOrder: 1, dailyImpressionGoal: 500, startDate: null, endDate: brToday(3),
    sponsorshipValueCents: 150000, plan: "ouro", document: "11.222.333/0001-81", paymentStatus: "pago",
    contactName: "Ana Souza", contactPhone: "(55) 99999-1234", contactEmail: "ana@pampa.example", notes: "Renova em março",
  };
  assert.equal((await mutate("sponsor.create", goldInput, admin.cookie)).data?.success, true, "criar patrocinador ouro");
  assert.equal((await mutate("sponsor.create", { name: "Selaria Bronze", mediaUrl: "https://cdn.example/selaria.png", plan: "bronze" }, admin.cookie)).data?.success, true);
  assert.equal((await mutate("sponsor.create", { name: "Vencido Ontem", mediaUrl: "https://cdn.example/v.png", endDate: brToday(-1), plan: "ouro" }, admin.cookie)).data?.success, true);
  assert.equal((await mutate("sponsor.create", { name: "Desligado", mediaUrl: "https://cdn.example/d.png", active: false, plan: "ouro" }, admin.cookie)).data?.success, true);

  const all = (await query("sponsor.listAll", undefined, admin.cookie)).data;
  const gold = all.find(s => s.name === "Erva-Mate Pampa");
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
  assert.deepEqual(pub.data.map(s => s.name).sort(), ["Erva-Mate Pampa", "Selaria Bronze"]);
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
      assert.ok(s.sponsorReleaseAt - s.serverNow > 4000 && s.sponsorReleaseAt - s.serverNow <= 5000, `faltam ~5s: ${s.sponsorReleaseAt - s.serverNow}`);
    }
    assert.equal(m.hStart.sponsorReleaseAt, m.gStart.sponsorReleaseAt, "os dois recebem a mesma hora");
    const releaseAt = m.hStart.sponsorReleaseAt;
    assert.equal(m.hState.sponsorReleaseAt, releaseAt, "game_state leva a liberação");
    assert.ok(m.hState.turnTimeLeftMs > 34_000, `relógio da vez só corre depois da contagem: ${m.hState.turnTimeLeftMs}`);

    assertBlocked(await emit(m.other.socket, "play_card", { cardId: m.other.state.myHand[0].id }), "play_card de quem não tem a vez");
    assertBlocked(await emit(m.turn.socket, "call_truco", {}), "call_truco");
    assertBlocked(await emit(m.turn.socket, "call_envido", { action: "envido" }), "call_envido");
    assertBlocked(await emit(m.turn.socket, "call_flor", { action: "flor" }), "call_flor");
    assertBlocked(await emit(m.turn.socket, "fold_hand", {}), "fold_hand");
    log("1x1: carta, Truco, Envido, Flor e correr recusados durante a contagem");

    // Reconexão no meio da contagem: mesma hora de liberação, só o que falta.
    m.gs.disconnect();
    await sleep(1200);
    const gs2 = await connect(m.guest.user, m.guest.cookie);
    const restored = waitFor(gs2, "game_state");
    const rec = await emit(gs2, "reconnect_game", {});
    assert.equal(rec?.success, true, `reconexão: ${rec?.error}`);
    const rs = await restored;
    assert.equal(rs.sponsorReleaseAt, releaseAt, "reconexão traz a mesma liberação");
    assert.ok(rs.sponsorReleaseAt - rs.serverNow < 4000, `reconexão mostra só o que falta: ${rs.sponsorReleaseAt - rs.serverNow}`);
    assert.deepEqual(rs.myHand.map(c => c.id), m.gState.myHand.map(c => c.id), "mão preservada");
    const guestSocket = m.turn.socket === m.gs ? gs2 : null;
    log("1x1: reconexão no meio da contagem mostra só o que falta");

    const wait = releaseAt - Date.now() + 150;
    if (wait > 0) await sleep(wait);
    const turnSocket = guestSocket ?? m.turn.socket;
    const next = waitFor(m.hs, "game_state");
    const ok = await emit(turnSocket, "play_card", { cardId: card });
    assert.equal(ok?.error, undefined, `jogada depois da contagem: ${JSON.stringify(ok)}`);
    const after = await next;
    assert.equal(after.sponsorReleaseAt, undefined, "depois da liberação o estado não leva mais contagem");
    report.umContraUm = { sala: m.room.code, patrocinador: m.hStart.sponsor.name, plano: m.hStart.sponsor.plan, recusadas: 6, reconexao: "ok", jogadaDepois: "aceita" };
    log("1x1: jogada aceita assim que a contagem termina");
    m.hs.disconnect(); gs2.disconnect();
  });

  // ── 4. 2x2 com patrocinador ─────────────────────────────────────────────
  await step("2x2: servidor segura a partida na contagem", async () => {
    const players = [];
    for (let i = 1; i <= 4; i++) {
      const u = await newUser(`Dupla ${i}`);
      players.push({ ...u, socket: await connect(u.user, u.cookie) });
    }
    const table = await emit(players[0].socket, "create_in_person_table", { mode: "2v2" });
    assert.equal(table?.success, true, `mesa: ${table?.error}`);
    const started = players.map(p => waitFor(p.socket, "game_started"));
    const states = players.map(p => waitFor(p.socket, "game_state"));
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
    for (const s of starts) assert.deepEqual(Object.keys(s.sponsor ?? {}).sort(), PUBLIC_KEYS, "os 4 recebem o patrocinador");
    const releaseAt = starts[0].sponsorReleaseAt;
    assert.ok(starts.every(s => s.sponsorReleaseAt === releaseAt), "mesma liberação para os 4");
    assertBlocked(await emit(turn.socket, "team_action", { type: "call_truco" }), "team_action truco");
    assertBlocked(await emit(turn.socket, "team_action", { type: "call_envido", action: "envido" }), "team_action envido");
    log("2x2: carta e chamadas recusadas durante a contagem");
    const wait = releaseAt - Date.now() + 150;
    if (wait > 0) await sleep(wait);
    const ok = await emit(turn.socket, "team_play_card", { cardId: card });
    assert.equal(ok?.ok, true, `jogada 2x2 depois da contagem: ${JSON.stringify(ok)}`);
    report.duplas = { mesa: table.code, patrocinador: starts[0].sponsor.name, recusadas: 3, jogadaDepois: "aceita" };
    log("2x2: jogada aceita assim que a contagem termina");
  });

  // ── 5. Painel muda a campanha: o jogo segue em até 30s ─────────────────
  await step("campanha desligada sai e plano alterado vale em até 30s", async () => {
    const all = (await query("sponsor.listAll", undefined, admin.cookie)).data;
    const gold = all.find(s => s.name === "Erva-Mate Pampa");
    const bronze = all.find(s => s.name === "Selaria Bronze");
    assert.equal((await mutate("sponsor.update", { id: gold.id, active: false }, admin.cookie)).data?.success, true);
    assert.equal((await mutate("sponsor.update", { id: bronze.id, plan: "prata" }, admin.cookie)).data?.success, true);
    const pub = (await query("sponsor.listActive")).data;
    assert.deepEqual(pub.map(s => [s.name, s.plan]), [["Selaria Bronze", "prata"]], "lista pública muda na hora");
    log("esperando 31s o prazo da lista do servidor…");
    await sleep(31_000);
    const seen = [];
    for (let i = 0; i < 3; i++) {
      const m = await oneVsOne(`Depois Painel ${i}`);
      seen.push([m.hStart.sponsor?.name, m.hStart.sponsor?.plan]);
      m.hs.disconnect(); m.gs.disconnect();
    }
    assert.deepEqual(seen, [["Selaria Bronze", "prata"], ["Selaria Bronze", "prata"], ["Selaria Bronze", "prata"]], `partidas depois da mudança: ${JSON.stringify(seen)}`);
    report.mudancaNoPainel = { desligado: "Erva-Mate Pampa", planoNovo: "prata", partidas: seen };
    log("desligado não aparece mais e o plano novo vale nas partidas seguintes");
  });

  const ok = results.every(r => r.ok);
  console.log(JSON.stringify({ ok, etapas: results, ...report }, null, 2));
  process.exitCode = ok ? 0 : 1;
} finally {
  sockets.forEach(s => s.disconnect());
  await db.end();
}
process.exit(process.exitCode ?? 0);
