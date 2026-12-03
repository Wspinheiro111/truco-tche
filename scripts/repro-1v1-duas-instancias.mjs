/**
 * Reprodução determinística do 1×1 com duas instâncias (P2-17-18).
 *
 * Duas instâncias (X e Y) no mesmo MySQL descartável, sem adaptador entre elas, como em
 * produção. O anfitrião abre a sala em Y e o convidado entra por X: a partida começa em X e
 * Y fica com uma cópia da sala, abastecida pela sincronização do anfitrião (o mesmo que o
 * cliente faz a cada 1,2 s). Cada cenário monta, passo a passo e sem sorteio de tempo, uma
 * situação em que as duas cópias divergem, e confere no banco e nos eventos recebidos.
 *
 *   X_URL=http://localhost:3001 Y_URL=http://localhost:3002 \
 *   DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco node scripts/repro-1v1-duas-instancias.mjs [cenário...]
 *
 * Cenários: proxima-mao, cronometro-antigo, fim-noutra-instancia, fim-e-cronometro-antigo,
 * fim-diferente, espera-vencida, tempo-valido-nas-duas, mesa-anterior-com-final-ativa, entrega-mista, todos (padrão).
 * Sai com 1 se algum cenário encontrar o defeito. Só usa banco local descartável.
 */
import { io } from "socket.io-client";
import mysql from "mysql2/promise";

const X_URL = process.env.X_URL || "http://localhost:3001";
const Y_URL = process.env.Y_URL || "http://localhost:3002";
const DATABASE_URL = process.env.DATABASE_URL || "mysql://root:root@127.0.0.1:3306/truco";
if (!/127\.0\.0\.1|localhost/.test(DATABASE_URL)) throw new Error("Só roda contra banco local descartável");
const TURN_TIMEOUT_MS = 30_000;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const db = await mysql.createConnection({ uri: DATABASE_URL });

async function snapshot(code) {
  const [rows] = await db.query("SELECT version, status, lastEventId, stateJson FROM activeOnlineGames WHERE roomCode = ?", [code]);
  if (!rows[0]) return null;
  const state = JSON.parse(rows[0].stateJson);
  return { version: rows[0].version, status: rows[0].status, lastEventId: rows[0].lastEventId, state };
}

async function trpc(path, input) {
  const response = await fetch(`${X_URL}/api/trpc/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ json: input }) });
  const raw = await response.json();
  const cookies = (typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [response.headers.get("set-cookie")].filter(Boolean)).map(value => value.split(";")[0]).join("; ");
  return { data: raw.result?.data?.json ?? raw.result?.data, cookie: cookies };
}

/** Um jogador numa instância: guarda tudo o que recebeu, na ordem. */
class Seat {
  constructor(label, url, user, cookie) { Object.assign(this, { label, url, user, cookie, events: [], state: null }); }
  async connect() {
    this.socket = io(this.url, { path: "/api/socketio", extraHeaders: { cookie: this.cookie }, transports: ["websocket"], reconnection: false });
    this.socket.onAny((event, data) => {
      this.events.push({ at: Date.now(), event, data });
      if (event === "game_state") this.state = data;
    });
    await new Promise((resolve, reject) => { this.socket.once("connect", resolve); this.socket.once("connect_error", reject); });
    const auth = await this.emit("auth", { userId: this.user.id, userName: this.user.name });
    if (!auth?.success) throw new Error(`${this.label}: auth falhou`);
    return this;
  }
  emit(event, data = {}) { return new Promise(resolve => this.socket.emit(event, data, resolve)); }
  /** Pede o estado gravado (o que o cliente faz a cada 1,2 s) e espera o game_state. */
  async sync() {
    const before = this.events.length;
    const reply = await this.emit("sync_game_state");
    for (let i = 0; i < 40 && !this.events.slice(before).some(e => e.event === "game_state"); i++) await sleep(25);
    return reply;
  }
  received(event, since = 0) { return this.events.filter(e => e.event === event && e.at >= since); }
  close() { this.socket?.disconnect(); }
}

let users = 0;
async function newUser(tag) {
  const id = `${Date.now()}-${++users}`;
  const reg = await trpc("localAuth.register", { name: `R7 ${tag} ${id.slice(-5)}`, email: `r7-${tag}-${id}@test.local`, password: "senha-r7-123456", city: "Porto Alegre", state: "RS" });
  if (!reg.data?.user) throw new Error(`cadastro falhou: ${JSON.stringify(reg.data)}`);
  return reg;
}

/**
 * Mesa como a do campeonato: anfitrião em Y (sala aberta lá), convidado em X (a partida
 * começa em X). O anfitrião sincroniza em Y, que passa a ter uma cópia com cronômetro.
 */
async function openTable() {
  const [hostReg, guestReg] = [await newUser("anf"), await newUser("conv")];
  const host = await new Seat("anfitrião@Y", Y_URL, hostReg.data.user, hostReg.cookie).connect();
  const guest = await new Seat("convidado@X", X_URL, guestReg.data.user, guestReg.cookie).connect();
  const room = await host.emit("create_room", { mode: "1v1", stakeTier: "amistoso", region: "43" });
  if (!room?.code) throw new Error(`sala não abriu: ${JSON.stringify(room)}`);
  const joined = await guest.emit("join_room", { code: room.code });
  if (!joined?.success) throw new Error(`entrada falhou: ${JSON.stringify(joined)}`);
  for (let i = 0; i < 80 && !(await snapshot(room.code)); i++) await sleep(50);
  for (let i = 0; i < 40 && !guest.state; i++) await sleep(50);
  await host.sync();
  if (!host.state || !guest.state) throw new Error("a partida não chegou aos dois");
  return { code: room.code, host, guest, seats: { p1: host, p2: guest } };
}

/** Quem está na vez joga a primeira carta, na instância dele, depois de sincronizar. */
async function playTurn(table) {
  const snap = await snapshot(table.code);
  if (snap.state.phase !== "playing") throw new Error(`fase ${snap.state.phase}, sem vez de carta`);
  const seat = table.seats[snap.state.turn];
  await seat.sync();
  const card = seat.state.myHand[0];
  const reply = await seat.emit("play_card", { cardId: card.id });
  if (!reply?.ok) throw new Error(`${seat.label} não jogou: ${JSON.stringify(reply)}`);
  return { seat, role: snap.state.turn };
}

/** Joga cartas até a mão acabar; devolve quem jogou a última. */
async function playHand(table) {
  for (let i = 0; i < 6; i++) {
    const played = await playTurn(table);
    const snap = await snapshot(table.code);
    if (snap.state.phase !== "playing") return { ...played, snap };
  }
  throw new Error("a mão não acabou em 6 cartas");
}

const results = [];
function report(name, defect, detail) {
  results.push({ name, defect });
  console.log(`${defect ? "DEFEITO" : "ok"} — ${name}: ${detail}`);
}

/**
 * proxima-mao: a mão acaba numa instância, que marca a próxima mão para 1,5 s depois.
 * Nesse intervalo o outro jogador volta (reconnect_game) pela outra instância, que grava a
 * marca de retorno com o estado entre mãos. A distribuição perde a versão.
 */
async function scenarioNextHand() {
  const table = await openTable();
  try {
    const ended = await playHand(table);
    if (ended.snap.state.phase !== "between_hands") return report("proxima-mao", false, `mão acabou em ${ended.snap.state.phase}; sem cenário`);
    const other = ended.role === "p1" ? table.seats.p2 : table.seats.p1;
    await other.sync();
    const reconnected = await other.emit("reconnect_game");
    const marker = await snapshot(table.code);
    await sleep(6_000);
    const after = await snapshot(table.code);
    const stuck = after.status === "active" && after.state.phase === "between_hands";
    report("proxima-mao", stuck, `mão terminou por ${ended.seat.label}; retorno de ${other.label}: ${JSON.stringify(reconnected)} gravou v${marker.version} (${marker.lastEventId}); 6 s depois: v${after.version} ${after.state.phase} (${after.lastEventId})`);
  } finally { table.host.close(); table.guest.close(); }
}

/**
 * cronometro-antigo: a vez é do convidado. Ele joga em X um pouco antes do prazo; a cópia
 * de Y ainda não sincronizou e o cronômetro dela vence. O aviso de tempo esgotado não
 * pode sair (a jogada foi feita a tempo), nem um estado que não foi gravado.
 */
async function scenarioStaleTimer() {
  const table = await openTable();
  try {
    // Deixa a vez com o convidado (X), com a cópia de Y em dia.
    for (let i = 0; i < 8; i++) {
      const snap = await snapshot(table.code);
      if (snap.state.phase === "playing" && snap.state.turn === "p2") break;
      if (snap.state.phase === "between_hands") { await sleep(2_000); continue; }
      await playTurn(table);
    }
    await table.host.sync();
    const start = await snapshot(table.code);
    if (start.state.turn !== "p2" || start.state.phase !== "playing") return report("cronometro-antigo", false, "sem vez do convidado; sem cenário");
    const deadline = start.state.turnStartedAt + TURN_TIMEOUT_MS;
    await sleep(Math.max(0, deadline - Date.now() - 1_500));
    // O convidado joga a tempo, em X. O anfitrião não sincroniza até o prazo antigo passar.
    await table.guest.sync();
    const reply = await table.guest.emit("play_card", { cardId: table.guest.state.myHand[0].id });
    const since = Date.now();
    await sleep(Math.max(0, deadline - Date.now()) + 1_500);
    const timeouts = table.host.received("turn_timeout", since - 2_000);
    const folds = table.host.received("player_folded", since - 2_000);
    const after = await snapshot(table.code);
    const shown = table.host.state;
    const unsaved = shown && after && JSON.stringify(shown.score) !== JSON.stringify(after.state.score);
    report("cronometro-antigo", timeouts.length > 0 || folds.length > 0 || unsaved,
      `jogada a tempo em X: ${JSON.stringify(reply)}; Y avisou turn_timeout ${timeouts.length}x, player_folded ${folds.length}x; banco v${after.version} ${after.lastEventId} placar ${JSON.stringify(after.state.score)}; anfitrião vê placar ${JSON.stringify(shown?.score)} fase ${shown?.phase}`);
  } finally { table.host.close(); table.guest.close(); }
}

/**
 * fim-noutra-instancia: a partida acaba numa instância. O jogador da outra instância, que
 * só recebe pela sincronização, precisa receber o fim (game_over) com o resultado gravado.
 */
async function scenarioFinishElsewhere(name = "fim-noutra-instancia", hostSyncs = true) {
  const table = await openTable();
  try {
    // Leva a partida para perto do fim com o placar gravado e encerra pela saída? Não: pelo
    // jogo. Para não depender de 12 pontos de cartas, o convidado corre do truco do
    // anfitrião até o fim (cada recusa vale 1 ponto e encerra a mão).
    let guard = 0;
    while (guard++ < 40) {
      const snap = await snapshot(table.code);
      if (snap.status !== "active") break;
      if (snap.state.phase === "between_hands") { await sleep(1_800); continue; }
      if (snap.state.phase === "playing" && snap.state.turn === "p1") {
        await table.host.sync();
        const truco = await table.host.emit("call_truco");
        if (!truco?.ok) { await playTurn(table); continue; }
        await table.guest.sync();
        const refused = await table.guest.emit("refuse_truco");
        if (!refused?.ok) throw new Error(`recusa falhou: ${JSON.stringify(refused)}`);
        continue;
      }
      if (snap.state.phase === "playing") { await playTurn(table); continue; }
      throw new Error(`fase inesperada ${snap.state.phase}`);
    }
    const final = await snapshot(table.code);
    const endedAt = Date.now();
    if (hostSyncs) {
      // O anfitrião (Y) só sabe pela sincronização, como o cliente.
      for (let i = 0; i < 5; i++) { await table.host.sync(); await sleep(1_200); }
    } else {
      // Sem sincronizar: a cópia de Y ficou na versão anterior ao fim, com a vez do
      // convidado e o cronômetro armado. Espera esse cronômetro vencer.
      await sleep(TURN_TIMEOUT_MS + 3_000);
    }
    const hostOver = table.host.received("game_over");
    const guestOver = table.guest.received("game_over");
    // Nenhum estado mostrado ao anfitrião depois do fim pode ter placar diferente do gravado.
    const shownAfter = table.host.received("game_state", endedAt).map(e => JSON.stringify(e.data.score));
    const unsaved = shownAfter.filter(score => score !== JSON.stringify(final.state.score));
    const wrongWinner = [...hostOver, ...guestOver].some(e => e.data.winner !== final.state.winner || JSON.stringify(e.data.score) !== JSON.stringify(final.state.score));
    report(name, hostOver.length !== 1 || guestOver.length !== 1 || unsaved.length > 0 || wrongWinner,
      `banco ${final.status} vencedor ${final.state.winner} placar ${JSON.stringify(final.state.score)}; game_over recebido: anfitrião@Y ${hostOver.length}x ${JSON.stringify(hostOver.map(e => [e.data.winner, e.data.roomCode]))}, convidado@X ${guestOver.length}x; estados com placar não gravado mostrados ao anfitrião: ${JSON.stringify(unsaved)}`);
  } finally { table.host.close(); table.guest.close(); }
}

/**
 * espera-vencida: a sala do anfitrião ficou aberta quase 15 minutos (o limite de espera)
 * antes de o convidado entrar, como numa mesa de campeonato sorteada cedo. O anfitrião
 * recupera a sala em Y (recarregou a página) e o convidado entra por X. A partida começa;
 * a espera vencida não pode fechar a sala nem avisar o anfitrião no meio do jogo.
 */
async function scenarioWaitExpired() {
  const [hostReg, guestReg] = [await newUser("anf"), await newUser("conv")];
  const host = await new Seat("anfitrião@Y", Y_URL, hostReg.data.user, hostReg.cookie).connect();
  const room = await host.emit("create_room", { mode: "1v1", stakeTier: "amistoso", region: "43" });
  await db.query("UPDATE onlineRooms SET createdAt = DATE_SUB(NOW(3), INTERVAL 895 SECOND) WHERE code = ?", [room.code]);
  const guest = await new Seat("convidado@X", X_URL, guestReg.data.user, guestReg.cookie).connect();
  try {
    const recovered = await host.emit("recover_waiting_room", { code: room.code });
    const joined = await guest.emit("join_room", { code: room.code });
    for (let i = 0; i < 80 && !(await snapshot(room.code)); i++) await sleep(50);
    await host.sync();
    for (let i = 0; i < 8; i++) { await sleep(1_200); await host.sync(); }
    const [[stored]] = await db.query("SELECT status FROM onlineRooms WHERE code = ?", [room.code]);
    const closed = host.received("room_timeout");
    const snap = await snapshot(room.code);
    report("espera-vencida", closed.length > 0 || stored.status !== "playing",
      `recuperou ${JSON.stringify(recovered?.found)}, convidado entrou ${JSON.stringify(joined?.success)}; partida ${snap?.status} v${snap?.version}; anfitrião recebeu room_timeout ${closed.length}x; sala no banco: ${stored.status}`);
  } finally { host.close(); guest.close(); }
}

/**
 * fim-diferente: a partida acaba em X com um resultado que a cópia de Y não conhece (o
 * convidado corre do vale-quatro: o anfitrião ganha 3 pontos). A cópia de Y ficou no
 * pedido, com a vez do convidado e o cronômetro armado; ao vencer, o tempo esgotado daria
 * outro placar (1 ponto). Nada que não foi gravado pode chegar ao anfitrião, e o fim
 * gravado tem de chegar, mesmo sem ele sincronizar.
 */
async function scenarioDifferentFinish() {
  const table = await openTable();
  try {
    const turnTo = async role => {
      for (let i = 0; i < 4; i++) {
        const snap = await snapshot(table.code);
        if (snap.state.phase === "between_hands") { await sleep(1_800); continue; }
        if (snap.state.phase === "playing" && snap.state.turn === role) return snap;
        if (snap.state.phase === "playing") { await playTurn(table); continue; }
        throw new Error(`fase inesperada ${snap.state.phase}`);
      }
      throw new Error(`a vez não chegou a ${role}`);
    };
    const ask = async (seat, event) => {
      await seat.sync();
      const reply = await seat.emit(event);
      if (!reply?.ok) throw new Error(`${seat.label} ${event}: ${JSON.stringify(reply)}`);
    };
    // Anfitrião chega a 10: pede truco em Y, o convidado corre em X (1 ponto por mão).
    for (let guard = 0; guard < 30; guard++) {
      const snap = await snapshot(table.code);
      if (snap.state.score.p1 >= 10) break;
      await turnTo("p1");
      await ask(table.host, "call_truco");
      await ask(table.guest, "refuse_truco");
    }
    await turnTo("p1");
    await ask(table.host, "call_truco");      // truco (Y)
    await ask(table.guest, "raise_truco");    // retruco (X)
    await ask(table.host, "raise_truco");     // vale-quatro (Y): a cópia de Y fica em dia aqui
    await ask(table.guest, "refuse_truco");   // corre em X: anfitrião +3, fim
    const final = await snapshot(table.code);
    const endedAt = Date.now();
    await sleep(TURN_TIMEOUT_MS + 3_000);     // o anfitrião não sincroniza
    const hostOver = table.host.received("game_over");
    const shownAfter = table.host.received("game_state", endedAt).map(e => JSON.stringify(e.data.score));
    const unsaved = shownAfter.filter(score => score !== JSON.stringify(final.state.score));
    const wrong = hostOver.some(e => e.data.winner !== final.state.winner || JSON.stringify(e.data.score) !== JSON.stringify(final.state.score));
    report("fim-diferente", hostOver.length !== 1 || unsaved.length > 0 || wrong,
      `banco ${final.status} vencedor ${final.state.winner} placar ${JSON.stringify(final.state.score)} (${final.lastEventId}); anfitrião@Y recebeu game_over ${hostOver.length}x ${JSON.stringify(hostOver.map(e => [e.data.winner, e.data.score]))}; estados com placar não gravado: ${JSON.stringify(unsaved)}`);
  } finally { table.host.close(); table.guest.close(); }
}

/**
 * tempo-valido-nas-duas: ninguém joga. As duas cópias (X e Y) têm o mesmo estado, na mesma
 * versão, e os dois cronômetros vencem juntos: um tempo esgotado verdadeiro. Uma instância
 * grava; a outra perde a versão. O tempo vale uma vez só (um ponto, uma mão nova) e os dois
 * jogadores, cada um na sua instância, recebem o aviso uma vez e a mão nova.
 */
async function scenarioValidTimeoutOnBoth() {
  const table = await openTable();
  try {
    const start = await snapshot(table.code);
    if (start.state.phase !== "playing") return report("tempo-valido-nas-duas", false, `fase ${start.state.phase}; sem cenário`);
    const slow = start.state.turn;
    const other = slow === "p1" ? "p2" : "p1";
    const deadline = start.state.turnStartedAt + TURN_TIMEOUT_MS;
    await sleep(Math.max(0, deadline - Date.now()) + 4_500);
    const after = await snapshot(table.code);
    const events = seat => ({ timeout: seat.received("turn_timeout").length, folded: seat.received("player_folded").length });
    const hostEvents = events(table.host);
    const guestEvents = events(table.guest);
    // Um ponto para o outro jogador, e a mão nova distribuída uma vez: a versão avançou duas
    // vezes (o tempo esgotado e a próxima mão), e a partida segue em andamento.
    const scored = after.state.score[other] === start.state.score[other] + 1 && after.state.score[slow] === start.state.score[slow];
    const versions = after.version - start.version;
    const defect = hostEvents.timeout !== 1 || hostEvents.folded !== 1 || guestEvents.timeout !== 1 || guestEvents.folded !== 1
      || !scored || versions !== 2 || after.state.phase !== "playing";
    report("tempo-valido-nas-duas", defect,
      `vez de ${slow}; avisos turn_timeout/player_folded: anfitrião@Y ${hostEvents.timeout}/${hostEvents.folded}, convidado@X ${guestEvents.timeout}/${guestEvents.folded}; banco v${start.version}→v${after.version} (${after.lastEventId}) ${after.state.phase}, placar ${JSON.stringify(start.state.score)}→${JSON.stringify(after.state.score)}`);
  } finally { table.host.close(); table.guest.close(); }
}

/**
 * mesa-anterior-com-final-ativa (rodada 8): a partida A acaba em X; o anfitrião, que na
 * outra instância (Y) ainda não soube, já tem uma partida B ativa (aberta por outra conexão
 * dele). O cliente pede a mesa A à Y (sync_game_state com roomCode de A, como o
 * enterTournamentMatch antes de sentar na próxima mesa). Tem de receber o fim de A (uma vez,
 * com a sala de A) e, depois, o estado de B. Um terceiro, sem lugar em A, não recebe o fim de A.
 */
async function scenarioPreviousTableWithActiveFinal() {
  const table = await openTable();
  const extras = [];
  try {
    let guard = 0;
    while (guard++ < 40) {
      const snap = await snapshot(table.code);
      if (snap.status !== "active") break;
      if (snap.state.phase === "between_hands") { await sleep(1_800); continue; }
      if (snap.state.phase === "playing" && snap.state.turn === "p1") {
        await table.host.sync();
        const truco = await table.host.emit("call_truco");
        if (!truco?.ok) { await playTurn(table); continue; }
        await table.guest.sync();
        const refused = await table.guest.emit("refuse_truco");
        if (!refused?.ok) throw new Error(`recusa falhou: ${JSON.stringify(refused)}`);
        continue;
      }
      if (snap.state.phase === "playing") { await playTurn(table); continue; }
      throw new Error(`fase inesperada ${snap.state.phase}`);
    }
    const finished = await snapshot(table.code);
    if (finished.status !== "finished") throw new Error("a mesa A não acabou");
    // O anfitrião abre a mesa B por outra conexão (em X, que já soltou a mesa A).
    const host2 = await new Seat("anfitrião#2@X", X_URL, table.host.user, table.host.cookie).connect();
    extras.push(host2);
    const guestReg2 = await newUser("conv2");
    const guest2 = await new Seat("convidado2@X", X_URL, guestReg2.data.user, guestReg2.cookie).connect();
    extras.push(guest2);
    const roomB = await host2.emit("create_room", { mode: "1v1", stakeTier: "amistoso", region: "43" });
    if (!roomB?.code) throw new Error(`mesa B não abriu: ${JSON.stringify(roomB)}`);
    const joinedB = await guest2.emit("join_room", { code: roomB.code });
    if (!joinedB?.success) throw new Error(`entrada na B falhou: ${JSON.stringify(joinedB)}`);
    for (let i = 0; i < 80 && !(await snapshot(roomB.code)); i++) await sleep(50);
    // Um terceiro, com partida própria (C), pede a mesa A: não pode receber o fim dela.
    const [strangerReg, strangerFoeReg] = [await newUser("terc"), await newUser("terc2")];
    const stranger = await new Seat("terceiro@Y", Y_URL, strangerReg.data.user, strangerReg.cookie).connect();
    extras.push(stranger);
    const strangerFoe = await new Seat("terceiro-adv@X", X_URL, strangerFoeReg.data.user, strangerFoeReg.cookie).connect();
    extras.push(strangerFoe);
    const roomC = await stranger.emit("create_room", { mode: "1v1", stakeTier: "amistoso", region: "43" });
    await strangerFoe.emit("join_room", { code: roomC.code });
    for (let i = 0; i < 80 && !(await snapshot(roomC.code)); i++) await sleep(50);

    const since = Date.now();
    // Conexão antiga do anfitrião (em Y), que não soube do fim de A.
    const reply = await table.host.emit("sync_game_state", { roomCode: table.code });
    for (let i = 0; i < 40 && !table.host.received("game_state", since).length; i++) await sleep(25);
    // Duas chamadas seguidas e concorrentes: o fim de A não pode se repetir na mesma conexão.
    await Promise.all([table.host.emit("sync_game_state", { roomCode: table.code }), table.host.emit("sync_game_state", { roomCode: table.code })]);
    await sleep(600);
    const strangerReply = await stranger.emit("sync_game_state", { roomCode: table.code });
    await sleep(600);
    // Reconexão: uma conexão nova do anfitrião (a antiga caiu) pede a mesa A e recebe o fim
    // de novo, uma vez. Um terceiro sem partida nenhuma pede a A e não recebe nada.
    const reconnected = await new Seat("anfitrião-reconectado@Y", Y_URL, table.host.user, table.host.cookie).connect();
    extras.push(reconnected);
    await reconnected.emit("sync_game_state", { roomCode: table.code });
    await reconnected.emit("sync_game_state", { roomCode: table.code });
    const loneReg = await newUser("sem-mesa");
    const lone = await new Seat("sem-mesa@Y", Y_URL, loneReg.data.user, loneReg.cookie).connect();
    extras.push(lone);
    const loneReply = await lone.emit("sync_game_state", { roomCode: table.code });
    await sleep(600);
    const reconnectedOver = reconnected.received("game_over").filter(e => e.data?.roomCode === table.code);
    const loneOver = lone.received("game_over");
    const overA = table.host.received("game_over", since).filter(e => e.data?.roomCode === table.code);
    const stateB = table.host.received("game_state", since).filter(e => e.data?.roomCode === roomB.code);
    const strangerOver = stranger.received("game_over", since).filter(e => e.data?.roomCode === table.code);
    const winnerOk = overA.every(e => e.data.winner === finished.state.winner && JSON.stringify(e.data.score) === JSON.stringify(finished.state.score));
    const [[matchRows]] = await db.query("SELECT COUNT(*) AS total FROM onlineMatches WHERE roomCode = ?", [table.code]);
    report("mesa-anterior-com-final-ativa", overA.length !== 1 || !winnerOk || stateB.length < 1 || strangerOver.length > 0 || reconnectedOver.length !== 1 || loneOver.length > 0 || Number(matchRows.total) > 1,
      `mesa A ${finished.status} vencedor ${finished.state.winner} placar ${JSON.stringify(finished.state.score)}; anfitrião@Y (com a B ativa) pediu a A: ${JSON.stringify(reply)}; game_over da A recebido ${overA.length}x (esperado 1), estados da B ${stateB.length}x; terceiro com partida própria recebeu o fim da A ${strangerOver.length}x (resposta ${JSON.stringify(strangerReply)}); terceiro sem partida ${loneOver.length}x (resposta ${JSON.stringify(loneReply)}); conexão nova do anfitrião recebeu o fim da A ${reconnectedOver.length}x; partidas gravadas da A: ${matchRows.total}`);
  } finally { table.host.close(); table.guest.close(); for (const seat of extras) seat.close(); }
}

/** Joga a mesa até o fim por recusas de truco (cada recusa encerra a mão). */
async function playToFinish(table) {
  let guard = 0;
  while (guard++ < 40) {
    const snap = await snapshot(table.code);
    if (snap.status !== "active") return snap;
    if (snap.state.phase === "between_hands") { await sleep(1_800); continue; }
    if (snap.state.phase === "playing" && snap.state.turn === "p1") {
      await table.host.sync();
      const truco = await table.host.emit("call_truco");
      if (!truco?.ok) { await playTurn(table); continue; }
      await table.guest.sync();
      const refused = await table.guest.emit("refuse_truco");
      if (!refused?.ok) throw new Error(`recusa falhou: ${JSON.stringify(refused)}`);
      continue;
    }
    if (snap.state.phase === "playing") { await playTurn(table); continue; }
    throw new Error(`fase inesperada ${snap.state.phase}`);
  }
  return snapshot(table.code);
}

/**
 * entrega-mista (rodada 9): o fim chega por caminhos diferentes e cada conexão o recebe uma
 * vez só. O convidado (em X) recebe o fim pela entrega coletiva de quem encerrou a partida e
 * depois sincroniza a mesa: não pode receber de novo. O anfitrião (em Y) recebe pela
 * sincronização individual; um segundo aparelho do convidado, também em Y, recebe uma vez
 * pela sua própria sincronização, e não de novo pelo caminho coletivo da cópia de Y.
 */
async function scenarioMixedDelivery() {
  const table = await openTable();
  const extras = [];
  try {
    const finished = await playToFinish(table);
    if (finished.status !== "finished") throw new Error("a mesa não acabou");
    const guestDevice2 = await new Seat("convidado#2@Y", Y_URL, table.guest.user, table.guest.cookie).connect();
    extras.push(guestDevice2);
    const spectatorLike = await new Seat("anfitrião#2@Y", Y_URL, table.host.user, table.host.cookie).connect();
    extras.push(spectatorLike);
    // O convidado em X já recebeu o fim de quem encerrou a partida (coletiva). Sincroniza a mesa
    // duas vezes, uma delas em paralelo: nada de novo.
    await sleep(500);
    const collectiveBefore = table.guest.received("game_over").length;
    await Promise.all([table.guest.emit("sync_game_state", { roomCode: table.code }), table.guest.emit("sync_game_state", { roomCode: table.code })]);
    await table.guest.emit("sync_game_state");
    // O anfitrião em Y, depois o segundo aparelho do convidado e o segundo do anfitrião, todos em paralelo com repetição.
    await Promise.all([
      table.host.emit("sync_game_state", { roomCode: table.code }), table.host.emit("sync_game_state", { roomCode: table.code }),
      guestDevice2.emit("sync_game_state", { roomCode: table.code }), guestDevice2.emit("sync_game_state"),
      spectatorLike.emit("sync_game_state", { roomCode: table.code }),
    ]);
    await table.host.emit("sync_game_state");
    await sleep(800);
    const count = seat => seat.received("game_over").filter(e => e.data?.roomCode === table.code).length;
    const counts = { "convidado@X": count(table.guest), "anfitrião@Y": count(table.host), "convidado#2@Y": count(guestDevice2), "anfitrião#2@Y": count(spectatorLike) };
    const wrong = [table.guest, table.host, guestDevice2, spectatorLike].flatMap(seat => seat.received("game_over")).some(e => e.data.winner !== finished.state.winner || JSON.stringify(e.data.score) !== JSON.stringify(finished.state.score));
    const [[matchRows]] = await db.query("SELECT COUNT(*) AS total FROM onlineMatches WHERE roomCode = ?", [table.code]);
    report("entrega-mista", collectiveBefore !== 1 || Object.values(counts).some(n => n !== 1) || wrong || Number(matchRows.total) > 1,
      `banco ${finished.status} vencedor ${finished.state.winner} placar ${JSON.stringify(finished.state.score)}; fim recebido pelo convidado@X antes de sincronizar: ${collectiveBefore}x; depois das sincronizações, por conexão: ${JSON.stringify(counts)} (esperado 1 em cada); vencedor/placar errado: ${wrong}; partidas gravadas: ${matchRows.total}`);
  } finally { table.host.close(); table.guest.close(); for (const seat of extras) seat.close(); }
}

const scenarios = {
  "proxima-mao": scenarioNextHand,
  "cronometro-antigo": scenarioStaleTimer,
  "fim-noutra-instancia": () => scenarioFinishElsewhere("fim-noutra-instancia", true),
  "fim-e-cronometro-antigo": () => scenarioFinishElsewhere("fim-e-cronometro-antigo", false),
  "fim-diferente": scenarioDifferentFinish,
  "espera-vencida": scenarioWaitExpired,
  "tempo-valido-nas-duas": scenarioValidTimeoutOnBoth,
  "mesa-anterior-com-final-ativa": scenarioPreviousTableWithActiveFinal,
  "entrega-mista": scenarioMixedDelivery,
};
const wanted = process.argv.slice(2).filter(a => a !== "todos");
for (const name of wanted.length ? wanted : Object.keys(scenarios)) {
  if (!scenarios[name]) throw new Error(`cenário desconhecido: ${name}`);
  try { await scenarios[name](); } catch (error) { report(name, true, `erro: ${error.message}`); }
}
await db.end();
process.exit(results.some(r => r.defect) ? 1 : 0);
