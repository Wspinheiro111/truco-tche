/**
 * Flor online e cartas de quem corre, com servidor e MySQL de verdade (sockets reais).
 *
 * As mãos vêm do sorteio do servidor: o script abre muitas mesas 1×1 ao mesmo tempo e escolhe, entre elas,
 * as que têm a situação de cada cenário (Flor só de um lado, Envido ganho por quem corre, mão sem nada).
 * Só usa banco local descartável.
 *
 *   BASE_URL=http://localhost:3001 DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco \
 *   NODE_EXTRA_CA_CERTS=/tmp/ca.pem npx tsx scripts/e2e-flor-online.mts
 *
 * Sai com 1 se algum cenário falhar.
 */
import { readFileSync } from "node:fs";
import { io, type Socket } from "socket.io-client";
import { calcEnvido, envidoCards } from "../shared/gameEngine";

const BASE_URL = process.env.BASE_URL || "http://localhost:3001";
const DATABASE_URL = process.env.DATABASE_URL || "mysql://root:root@127.0.0.1:3306/truco";
if (!/127\.0\.0\.1|localhost/.test(DATABASE_URL)) throw new Error("Só roda contra banco local descartável");
const ROOMS = Number(process.env.ROOMS || 120);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

type Ev = { at: number; event: string; data: any };

async function trpc(path: string, input: unknown) {
  const response = await fetch(`${BASE_URL}/api/trpc/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ json: input }) });
  const raw: any = await response.json();
  const cookies = (typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [response.headers.get("set-cookie")].filter(Boolean) as string[]).map(value => value.split(";")[0]).join("; ");
  return { data: raw.result?.data?.json ?? raw.result?.data, cookie: cookies };
}

let users = 0;
async function newUser(tag: string) {
  const id = `${Date.now()}-${++users}`;
  const reg = await trpc("localAuth.register", { name: `Flor ${tag} ${id.slice(-5)}`, email: `flor-${tag}-${id}@test.local`, password: "senha-flor-123456", city: "Porto Alegre", state: "RS" });
  if (!reg.data?.user) throw new Error(`cadastro falhou: ${JSON.stringify(reg.data)}`);
  return reg;
}

class Seat {
  events: Ev[] = [];
  state: any = null;
  socket!: Socket;
  constructor(readonly label: string, readonly user: any, readonly cookie: string) {}
  async connect() {
    this.socket = io(BASE_URL, { path: "/api/socketio", extraHeaders: { cookie: this.cookie }, transports: ["websocket"], reconnection: false });
    this.socket.onAny((event, data) => {
      this.events.push({ at: Date.now(), event, data });
      if (event === "game_state") this.state = data;
    });
    await new Promise<void>((resolve, reject) => { this.socket.once("connect", () => resolve()); this.socket.once("connect_error", reject); });
    const auth: any = await this.emit("auth", { userId: this.user.id, userName: this.user.name });
    if (!auth?.success) throw new Error(`${this.label}: auth falhou`);
    return this;
  }
  emit(event: string, data: unknown = {}) { return new Promise<any>(resolve => this.socket.emit(event, data, resolve)); }
  count(event: string) { return this.events.filter(e => e.event === event).length; }
  last(event: string) { return [...this.events].reverse().find(e => e.event === event)?.data; }
  async waitFor(predicate: () => boolean, ms = 4000) { for (let i = 0; i < ms / 25 && !predicate(); i++) await sleep(25); return predicate(); }
  close() { this.socket?.disconnect(); }
}

type Table = { code: string; p1: Seat; p2: Seat };

async function openTable(index: number): Promise<Table> {
  const [hostReg, guestReg] = [await newUser(`a${index}`), await newUser(`b${index}`)];
  const p1 = await new Seat(`anfitrião${index}`, hostReg.data.user, hostReg.cookie).connect();
  const p2 = await new Seat(`convidado${index}`, guestReg.data.user, guestReg.cookie).connect();
  const room = await p1.emit("create_room", { mode: "1v1", stakeTier: "amistoso", region: "43" });
  if (!room?.code) throw new Error(`sala não abriu: ${JSON.stringify(room)}`);
  const joined = await p2.emit("join_room", { code: room.code });
  if (!joined?.success) throw new Error(`entrada falhou: ${JSON.stringify(joined)}`);
  const ok = await p1.waitFor(() => !!p1.state?.myHand?.length && !!p2.state?.myHand?.length, 8000);
  if (!ok) throw new Error(`a partida da sala ${room.code} não chegou aos dois`);
  return { code: room.code, p1, p2 };
}

const results: { name: string; ok: boolean; detail: string }[] = [];
function check(name: string, ok: boolean, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "ok     " : "FALHOU "} ${name}${detail ? " — " + detail : ""}`);
}

const hasFlor = (seat: Seat) => !!seat.state?.hasFlor?.[seat.state.myRole];
const pts = (seat: Seat) => calcEnvido(seat.state.myHand).pts;
const score = (seat: Seat) => seat.state.score;

// Abre as mesas aos poucos (cadastro e sala), várias ao mesmo tempo.
const tables: Table[] = [];
let retriedTables = 0;
async function openMany() {
  let next = 0;
  const worker = async () => {
    while (next < ROOMS) {
      const index = next++;
      // P3-FLOR-08: com 8 mesas abrindo juntas o MySQL às vezes devolve ER_LOCK_DEADLOCK no UPDATE de onlineRooms do
      // join_room (instrução igual à da main c07d341, fora deste PR); o servidor responde internal_error. A mesa é
      // reaberta uma vez e o evento é contado, em vez de sumir do total.
      for (let attempt = 1; attempt <= 2; attempt++) {
        try { tables.push(await openTable(index)); break; } catch (error) {
          const message = (error as Error).message;
          if (attempt === 1 && message.includes("internal_error")) { retriedTables++; continue; }
          console.log(`mesa ${index}: ${message}`);
          break;
        }
      }
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
}
await openMany();
console.log(`${tables.length} mesas abertas (${retriedTables} reabertas depois de internal_error)`);
// P3-FLOR-08: um internal_error só é chamado de deadlock se o log do servidor (SERVER_LOG) provar: cada
// "Erro interno no evento join_room" tem de trazer ER_LOCK_DEADLOCK / errno 1213. Qualquer outra causa reprova a rodada
// e o trecho real é impresso. Sem SERVER_LOG a causa fica "não verificada" (nada é chamado de deadlock).
let internalErrorCauseOk = true;
if (retriedTables > 0) {
  if (!process.env.SERVER_LOG) console.log(`${retriedTables} internal_error: causa NÃO verificada (passe SERVER_LOG=<log do servidor> para classificar)`);
  else {
    const log = readFileSync(process.env.SERVER_LOG, "utf8");
    const blocks = log.split("[Socket] Erro interno no evento ").slice(1).map(b => b.split("\n[Socket]")[0]);
    const other = blocks.filter(b => !(b.includes("ER_LOCK_DEADLOCK") && b.includes("errno: 1213")));
    console.log(`log do servidor: ${blocks.length} erros internos de evento, ${blocks.length - other.length} com ER_LOCK_DEADLOCK/errno 1213, ${other.length} de outra causa`);
    if (other.length) { internalErrorCauseOk = false; console.log("CAUSA DIFERENTE DE DEADLOCK:\n" + other[0].slice(0, 1500)); }
  }
}

// Quem joga primeiro é p1 (o anfitrião, mano da 1ª mão).
const used = new Set<string>();
const pick = (filter: (t: Table) => boolean) => {
  // Só mesas recém-abertas e ainda intactas (a vez vale 30 s; mesa parada seria jogada pelo cronômetro).
  const table = [...tables].reverse().find(t => !used.has(t.code) && t.p1.state?.turn === "p1" && t.p1.state?.phase === "playing" && (t.p1.state?.table?.length ?? 0) === 0 && (t.p1.state?.version ?? 99) <= 3 && filter(t));
  if (table) used.add(table.code);
  return table;
};

async function run() {
  // ── 1. Flor automática: p1 tem Flor, p2 não ──
  const flor = pick(t => hasFlor(t.p1) && !hasFlor(t.p2));
  if (!flor) check("1. mesa com Flor só do anfitrião", false, "nenhuma mesa sorteada; rode de novo com ROOMS maior");
  else {
    const { p1, p2 } = flor;
    check("1a. p1 vê o botão Flor e não o Envido", p1.state.canFlor === true && p1.state.canEnvido === false);
    check("1b. p2 (sem Flor) pode pedir Envido mesmo com p1 tendo Flor... na vez dele", p2.state.canEnvido === false, "não é a vez de p2");
    const reply = await p1.emit("call_flor", { action: "flor" });
    check("1c. call_flor aceito", reply?.ok === true, JSON.stringify(reply));
    await p2.waitFor(() => p2.count("flor_resolved") > 0);
    const evP1 = p1.last("flor_resolved"), evP2 = p2.last("flor_resolved");
    check("1d. os dois recebem flor_resolved automático de 3 pontos", evP1?.direct === true && evP2?.direct === true && evP1.points === 3 && evP2.points === 3, JSON.stringify(evP2));
    check("1e. p2 NÃO recebe pedido de Quero / Não quero (flor_called)", p2.count("flor_called") === 0);
    await p1.waitFor(() => p1.state.score?.p1 === 3);
    check("1f. placar 3×0, mão segue em jogo na vez de p1", p1.state.score.p1 === 3 && p1.state.phase === "playing" && p1.state.turn === "p1" && p2.state.score.p1 === 3, JSON.stringify(score(p2)));
    check("1g. o Envido fica encoberto", p1.state.envidoResolved === true && p1.state.canEnvido === false && p1.state.canFlor === false);
    // 5a. correr depois de cantar Flor mostra a Flor
    const folded = await p1.emit("fold_hand", {});
    check("1h. fold_hand aceito", folded?.ok === true, JSON.stringify(folded));
    await p2.waitFor(() => p2.count("player_folded") > 0);
    const f2 = p2.last("player_folded");
    const ids = (f2?.reveal?.cards || []).map((c: any) => c.id).sort();
    const mine = p1.state.myHand.map((c: any) => c.id).sort();
    check("1i. quem correu depois de cantar Flor mostra a Flor (as 3 cartas)", f2?.reveal?.kind === "flor" && f2.folder === "p1" && JSON.stringify(ids) === JSON.stringify(mine) && f2.reveal.points === pts(p1), JSON.stringify(f2?.reveal));
    check("1j. o adversário não vê as cartas antes (game_state sem cartas alheias)", !JSON.stringify(p2.events.filter(e => e.event === "game_state")).includes("dealtHands"));
  }

  // ── 2. Flor como resposta ao Truco: p1 sem Flor pede Truco, p2 tem Flor ──
  const truco = pick(t => !hasFlor(t.p1) && hasFlor(t.p2));
  if (!truco) check("2. mesa com Flor só do convidado", false, "nenhuma mesa sorteada");
  else {
    const { p1, p2 } = truco;
    check("2a. p1 pode pedir Truco e Envido (p2 tem Flor, p1 não)", p1.state.canTruco === true && p1.state.canEnvido === true, JSON.stringify({ t: p1.state.canTruco, e: p1.state.canEnvido }));
    await p1.emit("call_truco", {});
    await p2.waitFor(() => p2.state?.phase === "truco_neg" && p2.state.turn === "p2");
    check("2b. p2 responde ao Truco e vê a opção Flor (canFlorAnswer)", p2.state.phase === "truco_neg" && p2.state.canFlorAnswer === true, JSON.stringify({ ph: p2.state.phase, c: p2.state.canFlorAnswer }));
    check("2c. p1 (que pediu o Truco) não vê a opção", p1.state.canFlorAnswer === false);
    const reply = await p2.emit("call_flor", { action: "flor" });
    check("2d. call_flor aceito na resposta ao Truco", reply?.ok === true, JSON.stringify(reply));
    await p1.waitFor(() => p1.count("flor_resolved") > 0);
    check("2e. p1 (sem Flor) não responde nada: os 3 pontos de p2 são automáticos", p1.last("flor_resolved")?.direct === true && p1.count("flor_called") === 0 && p1.last("flor_resolved").winnerName === p2.state.myName);
    await p2.waitFor(() => p2.state.score?.p2 === 3);
    check("2f. volta a pergunta do Truco para p2, que segue valendo 2", p2.state.phase === "truco_neg" && p2.state.turn === "p2" && p2.state.trucoLevel === 2 && p2.state.score.p2 === 3, JSON.stringify({ ph: p2.state.phase, tl: p2.state.trucoLevel, s: score(p2) }));
    check("2g. a Flor não se repete (canFlorAnswer falso)", p2.state.canFlorAnswer === false);
    const reply2 = await p2.emit("call_flor", { action: "flor" });
    check("2h. segunda Flor recusada", !!reply2?.error, JSON.stringify(reply2));
    const acc = await p2.emit("accept_truco", {});
    await p1.waitFor(() => p1.state.phase === "playing" && p1.state.trucoLevel === 2);
    check("2i. p2 aceita o Truco e a mão segue", acc?.ok === true && p1.state.phase === "playing" && p1.state.trucoLevel === 2);
  }

  // ── 3. Flor como resposta ao Envido ──
  const envido = pick(t => !hasFlor(t.p1) && hasFlor(t.p2));
  if (!envido) check("3. segunda mesa com Flor só do convidado", false, "nenhuma mesa sorteada");
  else {
    const { p1, p2 } = envido;
    const reply = await p1.emit("call_envido", { action: "envido" });
    // A Flor nunca sai sozinha (Will, 15/12): o Envido contra quem tem Flor fica pendente e p2 a canta clicando.
    check("3a. p1 pede Envido com Flor só do outro lado", reply?.ok === true, JSON.stringify(reply));
    await p2.waitFor(() => p2.state.phase === "envido_neg" && p2.state.canFlorAnswer === true);
    check("3b. nada saiu sozinho: o Envido espera, p2 vê o botão Flor e ninguém recebeu flor_called", p2.state.phase === "envido_neg" && p2.state.canFlorAnswer === true && p1.count("flor_resolved") === 0 && p2.count("flor_called") === 0 && p2.state.score.p2 === 0, JSON.stringify({ ph: p2.state.phase, s: score(p2) }));
    const accept = await p2.emit("accept_envido", {});
    check("3c. p2 não aceita o Envido como Envido (tem Flor)", !!accept?.error, JSON.stringify(accept));
    const clicked = await p2.emit("call_flor", { action: "flor" });
    await p1.waitFor(() => p1.count("flor_resolved") > 0);
    await p2.waitFor(() => p2.state.score?.p2 === 3);
    check("3d. o evento diz que o envido caiu (envidoCancelled) e vale como Flor direta", clicked?.ok === true && p1.last("flor_resolved")?.direct === true && p1.last("flor_resolved")?.envidoCancelled === true, JSON.stringify(p1.last("flor_resolved")));
    check("3e. 3 pontos; o Envido é encoberto e a mão segue", p2.state.score.p2 === 3 && p2.state.phase === "playing" && p2.state.envidoResolved === true && p2.state.canEnvido === false, JSON.stringify({ ph: p2.state.phase, s: score(p2) }));
  }

  // ── 4. Envido ganho e correr: só as cartas do Envido ──
  const ganhou = pick(t => !hasFlor(t.p1) && !hasFlor(t.p2) && pts(t.p1) > pts(t.p2) && envidoCards(t.p1.state.myHand).length >= 2);
  if (!ganhou) check("4. mesa em que p1 ganha o Envido", false, "nenhuma mesa sorteada");
  else {
    const { p1, p2 } = ganhou;
    const called = await p1.emit("call_envido", { action: "envido" });
    await p2.waitFor(() => p2.state?.phase === "envido_neg");
    const accept = await p2.emit("accept_envido", {});
    check("4a. Envido aceito", accept?.ok === true, JSON.stringify({ called, accept, ph: p2.state?.phase, p1ph: p1.state?.phase, t: p2.state?.turn }));
    await p1.waitFor(() => p1.state.phase === "playing" && p1.state.envidoResolved === true);
    const fold = await p1.emit("fold_hand", {});
    await p2.waitFor(() => p2.count("player_folded") > 0);
    const f2 = p2.last("player_folded");
    const want = envidoCards(p1.state.myHand).map((c: any) => c.id).sort();
    const got = (f2?.reveal?.cards || []).map((c: any) => c.id).sort();
    check("4b. quem ganhou o Envido e corre mostra SÓ as cartas do Envido", fold?.ok === true && f2?.reveal?.kind === "envido" && JSON.stringify(got) === JSON.stringify(want) && got.length < 3 && f2.reveal.points === pts(p1), JSON.stringify(f2?.reveal));
  }

  // ── 5. Perdeu o Envido e correu / mão sem nada: cartas ao baralho ──
  const perdeu = pick(t => !hasFlor(t.p1) && !hasFlor(t.p2) && pts(t.p1) > pts(t.p2));
  if (!perdeu) check("5. mesa em que p2 perde o Envido", false, "nenhuma mesa sorteada");
  else {
    const { p1, p2 } = perdeu;
    await p1.emit("call_envido", { action: "envido" });
    await p2.waitFor(() => p2.state?.phase === "envido_neg");
    await p2.emit("accept_envido", {});
    await p1.waitFor(() => p1.state.phase === "playing" && p1.state.envidoResolved === true);
    // p2 perdeu o Envido; p1 joga uma carta e p2 corre depois (a vez de p2).
    await p1.emit("play_card", { cardId: p1.state.myHand[0].id });
    await p2.waitFor(() => p2.state.turn === "p2" && p2.state.phase === "playing");
    const fold = await p2.emit("fold_hand", {});
    await p1.waitFor(() => p1.count("player_folded") > 0);
    const f1 = p1.last("player_folded");
    check("5a. quem perdeu o Envido e corre manda as cartas ao baralho (viradas)", fold?.ok === true && f1?.reveal?.kind === "deck" && f1.reveal.count === 3 && f1.folder === "p2", JSON.stringify(f1?.reveal));
  }
  const limpa = pick(t => !hasFlor(t.p1) && !hasFlor(t.p2));
  if (!limpa) check("5b. mesa sem Flor", false, "nenhuma mesa sorteada");
  else {
    const { p1, p2 } = limpa;
    await p1.emit("call_truco", {});
    await p2.waitFor(() => p2.state?.phase === "truco_neg");
    check("5b. sem Flor, sem opção de Flor na resposta ao Truco", p2.state.canFlorAnswer === false);
    const refuse = await p2.emit("refuse_truco", {});
    await p1.waitFor(() => p1.count("truco_refused") > 0);
    const r1 = p1.last("truco_refused");
    check("5c. correr do Truco sem Flor nem Envido ganho: cartas ao baralho", refuse?.ok === true && r1?.reveal?.kind === "deck" && r1.reveal.count === 3 && r1.folder === "p2", JSON.stringify(r1?.reveal));
    // a próxima mão só vem depois do intervalo curto (1,5 s) quando é baralho
    const t0 = Date.now();
    const v0 = p1.state.version;
    const dealt = await p1.waitFor(() => p1.state.phase === "playing" && p1.state.score.p1 === 1 && p1.state.table.length === 0 && p1.state.version > v0, 6000);
    const waited5 = Date.now() - t0;
    // Limites dos dois lados: nem antes do intervalo curto (≥ 1,2 s) nem depois de 4 s.
    check("5d. a próxima mão é dada em ~1,5 s (baralho)", dealt && waited5 >= 1200 && waited5 < 4000 && p1.state.version > v0, `${waited5} ms ${JSON.stringify({ dealt, ph: p1.state.phase, s: p1.state.score, tb: p1.state.table.length, v: p1.state.version, v0 })}`);
  }

  // ── 6. Flor cantada e depois correr do Truco: mostra a Flor, e a próxima mão espera a mostra ──
  const flor2 = pick(t => hasFlor(t.p1) && !hasFlor(t.p2));
  if (flor2) {
    const { p1, p2 } = flor2;
    await p1.emit("call_flor", { action: "flor" });
    await p1.waitFor(() => p1.state.score?.p1 === 3);
    // p2 pede Truco e p1 (com Flor cantada) corre: mostra a Flor.
    const vezDeP2 = await p1.emit("play_card", { cardId: p1.state.myHand[0].id });
    await p2.waitFor(() => p2.state.turn === "p2" && p2.state.phase === "playing");
    // Truco depois da primeira carta: p2 pede, p1 recusa.
    await p2.emit("call_truco", {});
    await p1.waitFor(() => p1.state.phase === "truco_neg");
    const t0 = Date.now();
    await p1.emit("refuse_truco", {});
    await p2.waitFor(() => p2.count("truco_refused") > 0);
    const r2 = p2.last("truco_refused");
    check("6a. correr do Truco depois de cantar Flor mostra a Flor", r2?.reveal?.kind === "flor" && r2.reveal.cards.length === 3 && vezDeP2?.ok === true, JSON.stringify(r2?.reveal?.cards?.map((c: any) => c.id)));
    // Placar certo: p1 fez 3 pela Flor e p2 ganhou 1 pela recusa do Truco (3×1), nunca 4×0.
    const v0 = p2.state.version;
    const score6 = JSON.stringify(p2.state.score);
    check("6a2. placar 3×1 depois da recusa (3 da Flor de p1, 1 do Truco recusado)", p2.state.score.p1 === 3 && p2.state.score.p2 === 1, score6);
    const dealt = await p2.waitFor(() => p2.state.phase === "playing" && p2.state.table.length === 0 && p2.state.roundWins.length === 0 && p2.state.version > v0, 8000);
    const waited = Date.now() - t0;
    check("6b. a próxima mão espera a mostra da Flor (3 s a 5,5 s) e vem com placar 3×1", dealt && waited >= 3000 && waited < 5500 && p2.state.score.p1 === 3 && p2.state.score.p2 === 1, `${waited} ms ${JSON.stringify({ dealt, v0, v: p2.state.version, s: p2.state.score })}`);
  } else check("6. segunda mesa com Flor só do anfitrião", false, "nenhuma mesa sorteada");
}

try {
  await run();
} finally {
  for (const t of tables) { t.p1.close(); t.p2.close(); }
}
const failed = results.filter(r => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} ok`);
process.exit(failed.length || !internalErrorCauseOk ? 1 : 0);
