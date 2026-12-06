/**
 * Rodada 5 do PR #23, P2-23-24: duas instâncias do servidor de verdade (dois processos do sistema
 * operacional), o mesmo MySQL descartável, sem adaptador entre elas, como em produção. O prazo de
 * reconexão (30 s reais) mora na instância em que o jogador caiu (X); o jogador volta pela OUTRA (Y)
 * com `sync_game_state`, mas a gravação da marca de retorno FALHA (um gatilho do MySQL recusa o
 * UPDATE cujo evento é `reconnect:*` naquela mesa). O assento de Y já mostra o jogador presente; o
 * banco, que é o que X lê, ainda diz "ausente".
 *
 * O defeito (código da rodada 4): a segunda sincronização do mesmo socket calcula `returning = false`,
 * devolve SUCESSO sem a marca, e X encerra por W.O. quando o prazo vence, mesmo depois de o banco voltar.
 *
 * Cenários (rodam ao mesmo tempo, cada um na sua mesa):
 *   falha-e-volta      a marca falha; duas sincronizações do mesmo socket (nenhuma pode dizer "ok");
 *                      o gatilho cai aos 8 s; uma terceira sincronização e a tarefa de fundo gravam a
 *                      marca; o prazo vence e a partida SEGUE (sem W.O.)
 *   banco-nao-volta    a marca nunca é aceita: toda resposta de Y é erro (nenhuma confirmação falsa);
 *                      o W.O. ao fim do prazo é legítimo (a marca nunca existiu)
 *   volta-normal       sem falha: a sincronização responde ok, a marca está no banco, a partida segue
 *   controle           o jogador não volta: W.O. ao fim dos 30 s
 *
 * Os dois servidores precisam estar de pé (a mesma base de código, o mesmo DATABASE_URL):
 *   PORT=3001 ... npx tsx server/_core/index.ts   e   PORT=3002 ... npx tsx server/_core/index.ts
 *   X_URL=http://localhost:3001 Y_URL=http://localhost:3002 \
 *   DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco node scripts/repro-rodada5-duas-instancias.mjs [cenário...]
 *
 * Sai com 1 se algum cenário encontrar o defeito. Só usa banco local descartável.
 */
import { io } from "socket.io-client";
import mysql from "mysql2/promise";

const X_URL = process.env.X_URL || "http://localhost:3001";
const Y_URL = process.env.Y_URL || "http://localhost:3002";
const DATABASE_URL = process.env.DATABASE_URL || "mysql://root:root@127.0.0.1:3306/truco";
if (!/127\.0\.0\.1|localhost/.test(DATABASE_URL)) throw new Error("Só roda contra banco local descartável");
const GRACE_MS = 30_000;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const db = await mysql.createConnection({ uri: DATABASE_URL });

async function snapshot(code) {
  const [rows] = await db.query("SELECT version, status, lastEventId, stateJson, player1ReconnectedAt, player2ReconnectedAt FROM activeOnlineGames WHERE roomCode = ?", [code]);
  if (!rows[0]) return null;
  return { version: rows[0].version, status: rows[0].status, lastEventId: rows[0].lastEventId, state: JSON.parse(rows[0].stateJson), marks: { p1: rows[0].player1ReconnectedAt, p2: rows[0].player2ReconnectedAt } };
}

async function trpc(path, input) {
  const response = await fetch(`${X_URL}/api/trpc/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ json: input }) });
  const raw = await response.json();
  const cookies = (typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [response.headers.get("set-cookie")].filter(Boolean)).map(value => value.split(";")[0]).join("; ");
  return { data: raw.result?.data?.json ?? raw.result?.data, cookie: cookies };
}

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
  /** O servidor sempre responde (erro lançado vira `{ error }` pelo guarda); 12 s sem resposta é falha. */
  emit(event, data = {}) {
    return new Promise(resolve => {
      const timer = setTimeout(() => resolve({ semResposta: true }), 12_000);
      this.socket.emit(event, data, value => { clearTimeout(timer); resolve(value); });
    });
  }
  received(event) { return this.events.filter(e => e.event === event); }
  close() { this.socket?.disconnect(); }
}

let users = 0;
async function newUser(tag) {
  const id = `${Date.now()}-${++users}`;
  const reg = await trpc("localAuth.register", { name: `R5 ${tag} ${id.slice(-5)}`, email: `r5-${tag}-${id}@test.local`, password: "senha-r5-123456", city: "Porto Alegre", state: "RS" });
  if (!reg.data?.user) throw new Error(`cadastro falhou: ${JSON.stringify(reg.data)}`);
  return reg;
}

/** A mesa abre e a partida começa em X (os dois jogadores em X). */
async function openTableOnX() {
  const [hostReg, guestReg] = [await newUser("anf"), await newUser("conv")];
  const host = await new Seat("anfitrião@X", X_URL, hostReg.data.user, hostReg.cookie).connect();
  const guest = await new Seat("convidado@X", X_URL, guestReg.data.user, guestReg.cookie).connect();
  const room = await host.emit("create_room", { mode: "1v1", stakeTier: "amistoso", region: "43" });
  if (!room?.code) throw new Error(`sala não abriu: ${JSON.stringify(room)}`);
  const joined = await guest.emit("join_room", { code: room.code });
  if (!joined?.success) throw new Error(`entrada falhou: ${JSON.stringify(joined)}`);
  for (let i = 0; i < 80 && !(await snapshot(room.code)); i++) await sleep(50);
  for (let i = 0; i < 40 && !(host.state && guest.state); i++) await sleep(50);
  if (!host.state || !guest.state) throw new Error("a partida não chegou aos dois");
  return { code: room.code, host, guest, hostReg, guestReg, guestRole: guest.state.myRole };
}

/** O gatilho recusa o UPDATE de retorno (`reconnect:*`) desta mesa: o banco "não aceita a marca". */
const triggerName = code => `r5_bloqueia_retorno_${code.toLowerCase().replace(/[^a-z0-9]/g, "")}`;
async function blockReturnMark(code) {
  await db.query(`DROP TRIGGER IF EXISTS ${triggerName(code)}`);
  await db.query(`CREATE TRIGGER ${triggerName(code)} BEFORE UPDATE ON activeOnlineGames FOR EACH ROW
    BEGIN
      IF NEW.roomCode = '${code}' AND NEW.lastEventId LIKE 'reconnect:%' THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'r5: gravacao da marca de retorno bloqueada';
      END IF;
    END`);
}
async function unblockReturnMark(code) { await db.query(`DROP TRIGGER IF EXISTS ${triggerName(code)}`); }

const results = [];
function report(name, defect, detail) {
  results.push({ name, defect });
  console.log(`${defect ? "DEFEITO" : "ok"} — ${name}: ${detail}`);
}
const ok = response => response && (response.ok === true || response.success === true || response.finished === true);
const brief = response => JSON.stringify(response)?.slice(0, 140);
const markedAfter = (snap, role, since) => !!snap.marks[role] && new Date(snap.marks[role]).getTime() >= Math.floor(since / 1000) * 1000;

/** O convidado cai em X (o prazo de 30 s começa em X); depois cada cenário decide como ele volta. */
async function scenario(name, run) {
  const table = await openTableOnX();
  const extras = [];
  try {
    const droppedAt = Date.now();
    table.guest.close();
    await sleep(500); // X percebe a queda e arma o prazo
    await run(table, { droppedAt, extras, backOnY: async () => { const seat = await new Seat("convidado@Y", Y_URL, table.guestReg.data.user, table.guestReg.cookie).connect(); extras.push(seat); return seat; } });
  } finally {
    await unblockReturnMark(table.code).catch(() => {});
    table.host.close(); table.guest.close(); for (const seat of extras) seat.close();
  }
}

/** Passa do prazo (e da reavaliação) sem ninguém jogar e lê o banco e o que o anfitrião recebeu. */
async function afterDeadline(table, droppedAt) {
  await sleep(Math.max(0, droppedAt + GRACE_MS + 4_000 - Date.now()));
  const snap = await snapshot(table.code);
  return { snap, walkover: snap.status !== "active" || snap.state.phase === "game_over", hostOver: table.host.received("game_over").length };
}

async function falhaEVolta() {
  await scenario("falha-e-volta", async (table, { droppedAt, backOnY }) => {
    const role = table.guestRole;
    await blockReturnMark(table.code);
    const back = await backOnY();
    const first = await back.emit("sync_game_state", { roomCode: table.code });
    const second = await back.emit("sync_game_state", { roomCode: table.code });
    const during = await snapshot(table.code);
    // O banco volta aos 8 s; a tarefa de fundo (a cada 3 s) e a sincronização periódica gravam a marca.
    await sleep(Math.max(0, droppedAt + 8_000 - Date.now()));
    await unblockReturnMark(table.code);
    const third = await back.emit("sync_game_state", { roomCode: table.code });
    await sleep(1_500);
    const written = await snapshot(table.code);
    const { snap, walkover, hostOver } = await afterDeadline(table, droppedAt);
    const falseConfirmation = ok(first) || ok(second);
    report("falha-e-volta", falseConfirmation || walkover || hostOver > 0 || !markedAfter(written, role, droppedAt),
      `marca recusada pelo banco: 1ª sync ${brief(first)}, 2ª sync ${brief(second)} (esperado: as duas com erro; banco sem marca nesse instante: ${!markedAfter(during, role, droppedAt)}); `
      + `banco de volta aos 8 s, 3ª sync ${brief(third)}; marca no banco depois: ${markedAfter(written, role, droppedAt)}; 4 s depois do prazo: ${snap.status} fase ${snap.state.phase} (${snap.lastEventId}); game_over recebido pelo anfitrião: ${hostOver} (esperado 0)`);
  });
}

async function bancoNaoVolta() {
  await scenario("banco-nao-volta", async (table, { droppedAt, backOnY }) => {
    const role = table.guestRole;
    await blockReturnMark(table.code);
    const back = await backOnY();
    const answers = [];
    for (let i = 0; i < 4; i++) { answers.push(await back.emit("sync_game_state", { roomCode: table.code })); await sleep(1_000); }
    const falseConfirmations = answers.filter(ok).length;
    const { snap, walkover, hostOver } = await afterDeadline(table, droppedAt);
    report("banco-nao-volta", falseConfirmations > 0 || markedAfter(snap, role, droppedAt),
      `a marca nunca é aceita: ${answers.length} sincronizações, ${falseConfirmations} respostas "ok" (esperado 0: nada de confirmação falsa; respostas ${answers.map(brief).join(" | ").slice(0, 200)}); `
      + `4 s depois do prazo: ${snap.status} fase ${snap.state.phase}; W.O. ${walkover ? "dado" : "não dado"} (legítimo: a marca nunca existiu); game_over recebido pelo anfitrião: ${hostOver}`);
  });
}

async function voltaNormal() {
  await scenario("volta-normal", async (table, { droppedAt, backOnY }) => {
    const role = table.guestRole;
    const back = await backOnY();
    const answer = await back.emit("sync_game_state", { roomCode: table.code });
    for (let i = 0; i < 80 && !back.state; i++) await sleep(25);
    const early = await snapshot(table.code);
    const { snap, walkover, hostOver } = await afterDeadline(table, droppedAt);
    report("volta-normal", !ok(answer) || !back.state || !markedAfter(early, role, droppedAt) || walkover || hostOver > 0,
      `sync por Y ${brief(answer)}; marca no banco logo depois: ${markedAfter(early, role, droppedAt)}; 4 s depois do prazo: ${snap.status} fase ${snap.state.phase}; game_over recebido pelo anfitrião: ${hostOver} (esperado 0)`);
  });
}

async function controle() {
  await scenario("controle", async (table, { droppedAt }) => {
    const { snap, walkover, hostOver } = await afterDeadline(table, droppedAt);
    report("controle", !walkover || hostOver !== 1,
      `ninguém volta; 4 s depois do prazo: ${snap.status} fase ${snap.state.phase} (${snap.lastEventId}); game_over recebido pelo anfitrião: ${hostOver} (esperado 1: o W.O. acontece quando ninguém volta)`);
  });
}

const scenarios = { "falha-e-volta": falhaEVolta, "banco-nao-volta": bancoNaoVolta, "volta-normal": voltaNormal, controle };
const wanted = process.argv.slice(2).filter(a => a !== "todos");
const names = wanted.length ? wanted : Object.keys(scenarios);
for (const name of names) if (!scenarios[name]) throw new Error(`cenário desconhecido: ${name}`);
await Promise.all(names.map(async name => {
  try { await scenarios[name](); } catch (error) { report(name, true, `erro: ${error.message}`); }
}));
await db.end();
process.exit(results.some(r => r.defect) ? 1 : 0);
