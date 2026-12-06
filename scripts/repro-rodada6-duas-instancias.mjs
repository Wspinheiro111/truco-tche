/**
 * Rodada 6 do PR #23, P2-23-30: duas instâncias do servidor de verdade (dois processos do sistema
 * operacional), o mesmo MySQL descartável, sem adaptador entre elas, como em produção.
 *
 * O defeito (código da rodada 5): o convidado cai em X e VOLTA por X (X grava a marca de retorno e
 * guarda que ela é sua); cai de novo em X (X arma o prazo de 30 s); e volta pela OUTRA instância (Y),
 * tudo no MESMO segundo arredondado pelo MySQL. Y grava a marca, mas a coluna guarda segundos: o
 * valor que X lê no fim do prazo é igual à marca que X mesmo gravou, X conclui que não houve retorno
 * depois da queda e encerra por W.O. com o jogador presente em Y.
 *
 * Cenários (rodam ao mesmo tempo, cada um na sua mesa):
 *   mesmo-segundo-inicio   as três ações caem na primeira metade de um segundo (o MySQL arredonda para baixo)
 *   mesmo-segundo-fim      as três ações caem na segunda metade (o MySQL arredonda a marca para o segundo seguinte)
 *   controle               a mesma sequência, mas o convidado NÃO volta por Y: o W.O. ao fim dos 30 s é legítimo
 *
 * Cada cenário confere no banco que a marca gravada por Y ficou IGUAL à de X (mesmo segundo); se não
 * ficou, o cenário diz "inconclusivo" (não reproduziu a condição) em vez de "ok".
 *
 * Os dois servidores precisam estar de pé (a mesma base de código, o mesmo DATABASE_URL):
 *   X_URL=http://localhost:3001 Y_URL=http://localhost:3002 \
 *   DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco_e node scripts/repro-rodada6-duas-instancias.mjs [cenário...]
 *
 * Sai com 1 se algum cenário encontrar o defeito e com 2 se algum for inconclusivo. Só usa banco local descartável.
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
  const reg = await trpc("localAuth.register", { name: `R6 ${tag} ${id.slice(-5)}`, email: `r6-${tag}-${id}@test.local`, password: "senha-r6-123456", city: "Porto Alegre", state: "RS" });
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


const results = [];
function report(name, verdict, detail) {
  results.push({ name, verdict });
  console.log(`${verdict} — ${name}: ${detail}`);
}
const brief = response => JSON.stringify(response)?.slice(0, 120);
const ms = value => (value ? new Date(value).getTime() : null);

/** Espera o relógio chegar a `phase` ms dentro do segundo (o MySQL arredonda a marca ao segundo mais próximo). */
async function alignTo(phase) {
  for (;;) {
    const now = Date.now() % 1000;
    const wait = (phase - now + 1000) % 1000;
    if (wait < 5) return;
    await sleep(wait > 20 ? wait - 10 : 1);
  }
}

async function scenario(name, phase, returnOnY) {
  const table = await openTableOnX();
  const extras = [];
  try {
    const role = table.guestRole;
    // 1ª queda em X (o prazo é armado e depois cancelado pela volta por X).
    table.guest.close();
    await sleep(800);
    const backX = await new Seat("convidado@X (2ª conexão)", X_URL, table.guestReg.data.user, table.guestReg.cookie).connect(); extras.push(backX);
    const onY = await new Seat("convidado@Y", Y_URL, table.guestReg.data.user, table.guestReg.cookie).connect(); extras.push(onY);
    await alignTo(phase);
    const t0 = Date.now();
    const answerX = await backX.emit("sync_game_state", { roomCode: table.code });
    const markX = ms((await snapshot(table.code)).marks[role]);
    const tX = Date.now();
    // 2ª queda, de novo em X: X arma o prazo de 30 s e guarda a marca que ele mesmo gravou.
    backX.close();
    const droppedAt = Date.now();
    await sleep(120);
    let answerY = null, markY = markX, tY = Date.now();
    if (returnOnY) {
      answerY = await onY.emit("sync_game_state", { roomCode: table.code });
      tY = Date.now();
      markY = ms((await snapshot(table.code)).marks[role]);
    }
    const sameSecond = markX !== null && markX === markY;
    const timeline = `ações a ${t0 % 1000} ms do segundo: volta por X ${brief(answerX)} (+${tX - t0} ms, marca ${new Date(markX).toISOString()}), 2ª queda em X (+${droppedAt - t0} ms)`
      + (returnOnY ? `, volta por Y ${brief(answerY)} (+${tY - t0} ms, marca ${new Date(markY).toISOString()}); marca de Y igual à de X no banco: ${sameSecond}` : ", o convidado NÃO volta");
    await sleep(Math.max(0, droppedAt + GRACE_MS + 4_000 - Date.now()));
    const snap = await snapshot(table.code);
    const walkover = snap.status !== "active" || snap.state.phase === "game_over";
    const hostOver = table.host.received("game_over").length;
    const guestOverOnY = onY.received("game_over").length;
    const after = `4 s depois do prazo: ${snap.status} fase ${snap.state.phase} (${snap.lastEventId}); game_over: anfitrião ${hostOver}, convidado em Y ${guestOverOnY}; presença gravada ${JSON.stringify(snap.state.onlinePresence ?? null)}`;
    if (!returnOnY) {
      report(name, walkover && hostOver === 1 ? "ok" : "DEFEITO", `${timeline}; ${after} (esperado: W.O. legítimo, 1 game_over)`);
    } else if (walkover || hostOver > 0 || guestOverOnY > 0) {
      report(name, "DEFEITO", `${timeline}; ${after} (esperado: a partida SEGUE, sem W.O.: o jogador voltou por Y)`);
    } else if (!sameSecond || answerY?.error) {
      report(name, "inconclusivo", `${timeline}; ${after} (a condição do mesmo segundo não se formou nesta volta)`);
    } else {
      report(name, "ok", `${timeline}; ${after}`);
    }
  } finally {
    table.host.close(); table.guest.close(); for (const seat of extras) seat.close();
  }
}

const scenarios = {
  "mesmo-segundo-inicio": () => scenario("mesmo-segundo-inicio", 40, true),
  "mesmo-segundo-fim": () => scenario("mesmo-segundo-fim", 530, true),
  controle: () => scenario("controle", 40, false),
};
const wanted = process.argv.slice(2).filter(a => a !== "todos");
const names = wanted.length ? wanted : Object.keys(scenarios);
for (const name of names) if (!scenarios[name]) throw new Error(`cenário desconhecido: ${name}`);
// Um cenário de cada vez no alinhamento (dois ao mesmo tempo disputariam o mesmo segundo), o prazo corre em paralelo.
const running = [];
for (const name of names) {
  running.push(scenarios[name]().catch(error => report(name, "DEFEITO", `erro: ${error.message}`)));
  await sleep(3_000);
}
await Promise.all(running);
await db.end();
process.exit(results.some(r => r.verdict === "DEFEITO") ? 1 : results.some(r => r.verdict === "inconclusivo") ? 2 : 0);
