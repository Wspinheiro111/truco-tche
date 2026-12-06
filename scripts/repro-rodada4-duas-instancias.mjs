/**
 * Rodada 4 do PR #23, P2-23-16: duas instâncias do servidor de verdade (dois processos do sistema
 * operacional), o mesmo MySQL descartável, sem adaptador entre elas, como em produção. O prazo de
 * reconexão (30 s reais) mora na instância em que o jogador caiu (X); o jogador volta pela OUTRA
 * (Y), sem jogar nenhuma carta. A volta tem de valer: a marca de retorno é gravada no banco e a
 * instância X, ao fim do prazo, lê a marca e NÃO dá a vitória por W.O.
 *
 * Cenários (rodam ao mesmo tempo, cada um na sua mesa):
 *   sync        o jogador volta por Y com `sync_game_state` e não faz mais nada      -> a partida segue
 *   reconexao   o jogador volta por Y com `reconnect_game`                           -> a partida segue
 *   controle    o jogador não volta                                                  -> W.O. ao fim dos 30 s
 *
 * Os dois servidores precisam estar de pé (a mesma base de código, o mesmo DATABASE_URL):
 *   PORT=3001 ... npx tsx server/_core/index.ts   e   PORT=3002 ... npx tsx server/_core/index.ts
 *   X_URL=http://localhost:3001 Y_URL=http://localhost:3002 \
 *   DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco node scripts/repro-rodada4-duas-instancias.mjs [cenário...]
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
  const [rows] = await db.query("SELECT version, status, lastEventId, stateJson FROM activeOnlineGames WHERE roomCode = ?", [code]);
  if (!rows[0]) return null;
  return { version: rows[0].version, status: rows[0].status, lastEventId: rows[0].lastEventId, state: JSON.parse(rows[0].stateJson) };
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
  emit(event, data = {}) { return new Promise(resolve => this.socket.emit(event, data, resolve)); }
  received(event) { return this.events.filter(e => e.event === event); }
  close() { this.socket?.disconnect(); }
}

let users = 0;
async function newUser(tag) {
  const id = `${Date.now()}-${++users}`;
  const reg = await trpc("localAuth.register", { name: `R4 ${tag} ${id.slice(-5)}`, email: `r4-${tag}-${id}@test.local`, password: "senha-r4-123456", city: "Porto Alegre", state: "RS" });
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
  return { code: room.code, host, guest, hostReg, guestReg };
}

const results = [];
function report(name, defect, detail) {
  results.push({ name, defect });
  console.log(`${defect ? "DEFEITO" : "ok"} — ${name}: ${detail}`);
}

/**
 * Derruba a conexão do convidado em X (o prazo de 30 s começa em X) e, se `how` pede, o jogador
 * volta por Y sem jogar. Espera passar do prazo e confere o banco e o que o anfitrião recebeu.
 */
async function scenario(name, how) {
  const table = await openTableOnX();
  const extras = [];
  try {
    const startedAt = Date.now();
    table.guest.close();
    await sleep(500); // X percebe a queda e arma o prazo
    let back = null;
    let returned = null;
    if (how) {
      back = await new Seat("convidado@Y", Y_URL, table.guestReg.data.user, table.guestReg.cookie).connect();
      extras.push(back);
      returned = how === "sync" ? await back.emit("sync_game_state", { roomCode: table.code }) : await back.emit("reconnect_game", {});
      for (let i = 0; i < 80 && !back.state; i++) await sleep(25);
      if (!back.state) return report(name, true, `a volta por Y não trouxe o estado (resposta ${JSON.stringify(returned)})`);
    }
    const waitUntil = startedAt + GRACE_MS + 4_000; // passa do prazo (e da reavaliação) sem ninguém jogar
    await sleep(Math.max(0, waitUntil - Date.now()));
    const snap = await snapshot(table.code);
    const walkover = snap.status !== "active" || snap.state.phase === "game_over";
    const hostOver = table.host.received("game_over").length;
    if (how) {
      report(name, walkover || hostOver > 0,
        `volta por Y (${how}, resposta ${JSON.stringify(returned)}), sem jogar; 4 s depois do prazo: banco ${snap.status} fase ${snap.state.phase} v${snap.version} (${snap.lastEventId}); game_over recebido pelo anfitrião: ${hostOver} (esperado 0)`);
    } else {
      report(name, !walkover || hostOver !== 1,
        `controle, ninguém volta; 4 s depois do prazo: banco ${snap.status} fase ${snap.state.phase} (${snap.lastEventId}); game_over recebido pelo anfitrião: ${hostOver} (esperado 1: o W.O. acontece quando ninguém volta)`);
    }
  } finally { table.host.close(); table.guest.close(); for (const seat of extras) seat.close(); }
}

const scenarios = {
  sync: () => scenario("sync", "sync"),
  reconexao: () => scenario("reconexao", "reconnect"),
  controle: () => scenario("controle", null),
};
const wanted = process.argv.slice(2).filter(a => a !== "todos");
const names = wanted.length ? wanted : Object.keys(scenarios);
for (const name of names) if (!scenarios[name]) throw new Error(`cenário desconhecido: ${name}`);
await Promise.all(names.map(async name => {
  try { await scenarios[name](); } catch (error) { report(name, true, `erro: ${error.message}`); }
}));
await db.end();
process.exit(results.some(r => r.defect) ? 1 : 0);
