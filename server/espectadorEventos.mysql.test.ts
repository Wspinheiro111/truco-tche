/**
 * PR #63, rodada 2 do GPT. Quem assiste recebe só os avisos públicos emitidos a ele (spectator_state,
 * spectator_trick, spectator_end), nunca o canal dos jogadores.
 *
 * - P1-063-01: o espectador não recebe envido_resolved (pontos de Envido), player_folded (cartas mostradas),
 *   round_result, hand_winner, truco_*, negotiation_voice nem game_over.
 * - P2-063-02: a vaza concluída chega com as duas cartas (spectator_trick).
 * - P2-063-06: o fim gravado chega a quem assiste (spectator_end), também quando um jogador sai.
 * - P3-063-01: a partida encerrada sai da lista ao vivo.
 * - stop_spectate tira o socket da contagem; trocar de mesa não deixa inscrição sobrando.
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco \
 *     pnpm vitest run --no-file-parallelism server/espectadorEventos.mysql.test.ts
 */
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { io as connectClient, type Socket as ClientSocket } from "socket.io-client";
import mysql from "mysql2/promise";
import type { Server } from "socket.io";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { users } from "../drizzle/schema";
import * as db from "./db";
import * as server from "./socketServer";
import { mysqlTestUrl } from "./authMysqlTestHarness";

vi.setConfig({ testTimeout: 60_000 });

const TAG = `esv-${Date.now()}`.slice(0, 20);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

type CardView = { id: string; rank: number; suit: string };
type View = { myHand?: CardView[]; turn?: string; myRole?: string; phase?: string; roomCode?: string };
type Person = { client: ClientSocket; userId: number; userName: string; states: View[]; events: Array<[string, unknown]> };

/** Os eventos do canal dos jogadores que quem assiste não pode receber. */
const PLAYER_ONLY = ["envido_resolved", "player_folded", "round_result", "hand_winner", "truco_called", "truco_accepted",
  "truco_refused", "envido_called", "flor_called", "flor_resolved", "negotiation_voice", "game_over", "game_state", "turn_timeout"];

async function waitFor(condition: () => boolean, ms: number, what: string) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (condition()) return;
    await sleep(40);
  }
  throw new Error(`esperou ${ms} ms por ${what}`);
}

describe.skipIf(!mysqlTestUrl)("PR #63: o espectador só recebe os avisos públicos", () => {
  let conn: mysql.Connection;
  let http: HttpServer;
  let io: Server;
  let url = "";
  const userIds: number[] = [];
  const roomCodes: string[] = [];
  const clients: ClientSocket[] = [];
  const saved = { VITEST: process.env.VITEST, NODE_ENV: process.env.NODE_ENV, DATABASE_URL: process.env.DATABASE_URL };
  let seq = 0;

  beforeAll(async () => {
    delete process.env.VITEST;
    process.env.NODE_ENV = "development";
    process.env.DATABASE_URL = mysqlTestUrl;
    conn = await mysql.createConnection(mysqlTestUrl!);
    http = createServer();
    io = server.initSocketServer(http);
    await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    for (const client of clients) client.close();
    for (const code of roomCodes) server.__rooms.delete(code);
    io.close();
    await new Promise(resolve => http.close(resolve));
    for (const code of roomCodes) {
      await conn.execute("DELETE FROM activeOnlineGames WHERE roomCode = ?", [code]);
      await conn.execute("DELETE FROM onlineMatches WHERE roomCode = ?", [code]);
      await conn.execute("DELETE FROM onlineRooms WHERE code = ?", [code]);
    }
    if (userIds.length) {
      const marks = userIds.map(() => "?").join(",");
      await conn.query(`DELETE FROM users WHERE id IN (${marks})`, userIds);
    }
    await conn.end();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  async function person(label: string): Promise<Person> {
    const d = (await db.getDb())!;
    seq += 1;
    const userName = `Pessoa ${label}`;
    const [row] = await d.insert(users).values({ openId: `local:${TAG}-${seq}-${label}`, name: userName });
    userIds.push(row.insertId);
    const client = connectClient(url, { path: "/api/socketio", transports: ["websocket"], forceNew: true, reconnection: false });
    clients.push(client);
    await new Promise<void>(resolve => client.on("connect", () => resolve()));
    const auth = await client.timeout(6000).emitWithAck("auth", { userId: row.insertId, userName });
    expect(auth?.success).toBe(true);
    const p: Person = { client, userId: row.insertId, userName, states: [], events: [] };
    client.on("game_state", (state: View) => p.states.push(state));
    client.onAny((event: string, data: unknown) => p.events.push([event, data]));
    return p;
  }

  async function startMatch(host: Person, guest: Person) {
    const created = await host.client.timeout(6000).emitWithAck("create_room", { mode: "1v1" });
    expect(created?.success, JSON.stringify(created)).toBe(true);
    const code = created.code as string;
    roomCodes.push(code);
    expect((await guest.client.timeout(6000).emitWithAck("join_room", { code }))?.success).toBe(true);
    await waitFor(() => (host.states.at(-1)?.myHand?.length ?? 0) === 3 && (guest.states.at(-1)?.myHand?.length ?? 0) === 3, 8000, "as mãos");
    return code;
  }

  const last = (p: Person) => p.states.at(-1)!;
  const onTurn = (a: Person, b: Person) => (last(a).turn === last(a).myRole ? a : b);
  const named = (p: Person, event: string) => p.events.filter(([e]) => e === event).map(([, d]) => d as Record<string, unknown>);

  let host: Person;
  let guest: Person;
  let watcher: Person;
  let code = "";

  it("prepara: partida 1×1 e um espectador logado", async () => {
    host = await person("A");
    guest = await person("B");
    watcher = await person("C");
    code = await startMatch(host, guest);
    const res = await watcher.client.timeout(6000).emitWithAck("spectate", { code });
    expect(res?.ok, JSON.stringify(res)).toBe(true);
    await waitFor(() => named(watcher, "spectator_state").length > 0, 3000, "o primeiro estado do espectador");
    // P1-063-01: o espectador não está no canal da sala.
    expect(io.sockets.adapter.rooms.get(code)?.has(watcher.client.id!)).toBeFalsy();
  });

  it("P2-063-R2-01: sala sem partida começada é recusada (a lista e o pedido seguem a mesma regra)", async () => {
    const lonely = await person("S");
    const created = await lonely.client.timeout(6000).emitWithAck("create_room", { mode: "1v1" });
    expect(created?.success, JSON.stringify(created)).toBe(true);
    roomCodes.push(created.code as string);
    const res = await watcher.client.timeout(6000).emitWithAck("spectate", { code: created.code });
    expect(res).toEqual({ error: "A partida ainda não começou" });
    expect(server.__rooms.get(created.code)!.spectators.has(watcher.client.id!)).toBe(false);
    // A mesa assistida antes continua inscrita: uma recusa não mexe em nada.
    expect(server.__rooms.get(code)!.spectators.has(watcher.client.id!)).toBe(true);
    await lonely.client.timeout(6000).emitWithAck("cancel_room", {}).catch(() => null);
  });

  it("uma vaza inteira (com Envido de verdade) chega ao espectador com as duas cartas e sem avisos de jogador", async () => {
    // P3-063-R2-02: o Envido é negociado sempre, não "se der". Sem Flor e com pontos conhecidos, o pedido de quem
    // é mão é aceito e os dois jogadores recebem envido_resolved (com os pontos); o espectador não.
    const room = server.__rooms.get(code)!;
    room.state!.hasFlor = { p1: false, p2: false };
    room.state!.envidoPoints = { p1: 27, p2: 31 };
    const mano = onTurn(host, guest);
    const other = mano === host ? guest : host;
    const called = await mano.client.timeout(6000).emitWithAck("call_envido", { action: "envido" });
    expect(called?.ok, JSON.stringify(called)).toBe(true);
    await waitFor(() => last(other).phase === "envido_neg", 3000, "o pedido de Envido");
    expect((await other.client.timeout(6000).emitWithAck("accept_envido", {}))?.ok).toBe(true);
    await waitFor(() => named(host, "envido_resolved").length > 0 && named(guest, "envido_resolved").length > 0, 4000, "o Envido resolvido para os jogadores");
    await waitFor(() => last(host).phase === "playing" && last(guest).phase === "playing", 4000, "a volta ao jogo");
    // Controle: o aviso privado existiu (para os jogadores) e não chegou a quem assiste.
    expect(named(watcher, "envido_resolved")).toEqual([]);
    expect(named(watcher, "envido_called")).toEqual([]);
    // Duas cartas: a vaza fecha.
    const first = onTurn(host, guest);
    const firstCard = last(first).myHand![0];
    expect((await first.client.timeout(6000).emitWithAck("play_card", { cardId: firstCard.id }))?.ok).toBe(true);
    const second = first === host ? guest : host;
    await waitFor(() => last(second).turn === last(second).myRole && last(second).phase === "playing", 4000, "a vez do segundo");
    const secondCard = last(second).myHand![0];
    expect((await second.client.timeout(6000).emitWithAck("play_card", { cardId: secondCard.id }))?.ok).toBe(true);
    await waitFor(() => named(host, "round_result").length > 0, 4000, "o resultado da vaza para os jogadores");
    await sleep(300);
    // Controle de privacidade primeiro: na base (antes do PR) o espectador estava no canal e recebia estes avisos.
    const leaked = PLAYER_ONLY.filter(event => named(watcher, event).length > 0);
    expect(leaked, `avisos de jogador recebidos pelo espectador: ${leaked.join(", ")}`).toEqual([]);
    await waitFor(() => named(watcher, "spectator_trick").length > 0, 4000, "a vaza do espectador");
    const trick = named(watcher, "spectator_trick")[0];
    const cards = trick.cards as Array<{ card: CardView; player: string }>;
    expect(cards).toHaveLength(2);
    expect(cards.map(c => c.card.id).sort()).toEqual([firstCard.id, secondCard.id].sort());
    expect(trick.roomCode).toBe(code);
    // Os jogadores receberam os avisos da vaza; o espectador, nenhum aviso de jogador.
    expect(named(host, "round_result").length).toBeGreaterThan(0);
    for (const event of PLAYER_ONLY) expect(named(watcher, event), event).toEqual([]);
  });

  it("nenhum aviso do espectador leva cartas de mão: só as jogadas", async () => {
    const played = new Set<string>();
    for (const [event, data] of watcher.events) {
      if (event === "spectator_state") for (const t of ((data as { table?: Array<{ card: CardView }> }).table ?? [])) played.add(t.card.id);
      if (event === "spectator_trick") for (const t of ((data as { cards: Array<{ card: CardView }> }).cards)) played.add(t.card.id);
    }
    const hands = [...(last(host).myHand ?? []), ...(last(guest).myHand ?? [])].map(c => c.id);
    const text = JSON.stringify(watcher.events);
    for (const id of hands) expect(text.includes(`"${id}"`), `carta de mão ${id}`).toBe(false);
    expect(played.size).toBeGreaterThanOrEqual(2);
    for (const [event, data] of watcher.events) {
      if (event !== "spectator_state") continue;
      const keys = Object.keys(data as object);
      expect(keys).not.toContain("hands");
      expect(keys).not.toContain("myHand");
      expect(keys).not.toContain("envidoPoints");
      expect(keys).not.toContain("showdown");
    }
  });

  it("stop_spectate tira da contagem; aceitar outra mesa substitui a anterior no servidor (P2-063-R2-02)", async () => {
    const other1 = await person("D");
    const other2 = await person("E");
    const code2 = await startMatch(other1, other2);
    // Assiste a segunda SEM mandar parar a primeira (um stop_spectate perdido): o servidor troca de uma vez.
    expect((await watcher.client.timeout(6000).emitWithAck("spectate", { code: code2 }))?.ok).toBe(true);
    expect(server.__rooms.get(code)!.spectators.has(watcher.client.id!)).toBe(false);
    expect(server.__rooms.get(code2)!.spectators.has(watcher.client.id!)).toBe(true);
    // stop_spectate é idempotente: o da primeira (já trocada) responde ok e não mexe na segunda.
    expect((await watcher.client.timeout(6000).emitWithAck("stop_spectate", { code }))?.ok).toBe(true);
    expect((await watcher.client.timeout(6000).emitWithAck("stop_spectate", { code }))?.ok).toBe(true);
    expect(server.__rooms.get(code2)!.spectators.has(watcher.client.id!)).toBe(true);
    const before = named(watcher, "spectator_state").filter(s => s.roomCode === code).length;
    const first = onTurn(host, guest);
    await first.client.timeout(6000).emitWithAck("play_card", { cardId: last(first).myHand![0].id });
    await sleep(400);
    expect(named(watcher, "spectator_state").filter(s => s.roomCode === code).length).toBe(before);
    // Volta a assistir a primeira, para o fim.
    expect((await watcher.client.timeout(6000).emitWithAck("stop_spectate", { code: code2 }))?.ok).toBe(true);
    expect((await watcher.client.timeout(6000).emitWithAck("spectate", { code }))?.ok).toBe(true);
    // Um pedido inválido é barrado pela validação do socket (P3-063).
    const bad = await watcher.client.timeout(6000).emitWithAck("stop_spectate", { code: 5 }).catch(() => null);
    expect(bad?.ok).not.toBe(true);
  });

  it("o fim (um jogador sai) chega ao espectador como spectator_end, não como game_over, e a mesa sai da lista", async () => {
    const left = await guest.client.timeout(8000).emitWithAck("leave_match", {});
    expect(left?.ok ?? left?.success, JSON.stringify(left)).toBeTruthy();
    await waitFor(() => named(watcher, "spectator_end").length > 0, 8000, "o fim para o espectador");
    const end = named(watcher, "spectator_end")[0];
    expect(end.roomCode).toBe(code);
    expect(end.winner).toBe(last(host).myRole);
    expect(end.left).toBe(true);
    expect(named(watcher, "game_over")).toEqual([]);
    for (const event of PLAYER_ONLY) expect(named(watcher, event), event).toEqual([]);
    const list = await watcher.client.timeout(6000).emitWithAck("list_live_rooms", {});
    expect((list.rooms as Array<{ code: string }>).map(r => r.code)).not.toContain(code);
    expect(server.__rooms.get(code)?.spectators.size ?? 0).toBe(0);
  });

  it("P2-063-R2-01: quem volta na janela de limpeza (sala ainda na memória) não fica preso: recebe o fim na resposta", async () => {
    // A sala encerrada continua na memória por 30 s; uma conexão nova (o espectador que caiu) pede de novo.
    expect(server.__rooms.get(code)?.gameEnded).toBe(true);
    const back = await person("C2");
    const res = await back.client.timeout(6000).emitWithAck("spectate", { code });
    expect(res.error).toBe("A partida terminou");
    expect(res.ended.roomCode).toBe(code);
    expect(res.ended.left).toBe(true);
    expect(res.ended.winner).toBe(last(host).myRole);
    expect(JSON.stringify(res.ended)).not.toContain("myHand");
    expect(server.__rooms.get(code)!.spectators.has(back.client.id!)).toBe(false);
    expect(named(back, "spectator_state")).toEqual([]);
  });

  it("P3-063-R2-02: vitória normal (pontos) chega como spectator_end; o mesmo fim lido do banco também (fim gravado)", async () => {
    const a = await person("F");
    const b = await person("G");
    const viewer = await person("H");
    const c3 = await startMatch(a, b);
    expect((await viewer.client.timeout(6000).emitWithAck("spectate", { code: c3 }))?.ok).toBe(true);
    const room = server.__rooms.get(c3)!;
    // Os dois a um ponto da meta: quem corre entrega a mão e o outro fecha a partida por pontos.
    room.state!.score = { p1: room.state!.target - 1, p2: room.state!.target - 1 };
    const folder = onTurn(a, b);
    const winnerRole = (folder === a ? last(b) : last(a)).myRole;
    expect((await folder.client.timeout(6000).emitWithAck("fold_hand", {}))?.ok).toBe(true);
    await waitFor(() => named(viewer, "spectator_end").length > 0, 8000, "o fim normal para o espectador");
    const end = named(viewer, "spectator_end")[0];
    expect(end).toMatchObject({ roomCode: c3, winner: winnerRole, isWalkover: false, left: false });
    expect(named(viewer, "game_over")).toEqual([]);
    expect(named(viewer, "player_folded")).toEqual([]);
    expect(named(a, "player_folded").length).toBeGreaterThan(0);
    // Fim gravado: uma cópia da sala que ainda não anunciou (como a de outra instância) lê o fim do banco e o
    // entrega a quem assiste por deliverPersistedFinish.
    const late = await person("I");
    room.finishDelivered = false;
    room.gameEnded = false;
    room.spectatorFinish = undefined;
    room.spectators.add(late.client.id!);
    await server.deliverPersistedFinish(io, room);
    await waitFor(() => named(late, "spectator_end").length > 0, 4000, "o fim gravado para o espectador");
    expect(named(late, "spectator_end")[0]).toMatchObject({ roomCode: c3, winner: winnerRole, isWalkover: false });
    expect(room.spectators.size).toBe(0);
  });

  /** Segura a linha da partida no banco (outra sessão, FOR UPDATE): a gravação do fim espera até soltar. */
  async function holdRow(roomCode: string) {
    const lock = await mysql.createConnection(mysqlTestUrl!);
    await lock.beginTransaction();
    await lock.execute("SELECT version FROM activeOnlineGames WHERE roomCode = ? FOR UPDATE", [roomCode]);
    return lock;
  }

  it("P2-063-R3-02: enquanto o fim está sendo gravado, a partida não é dada como terminada; gravado, o fim chega", async () => {
    const a = await person("M");
    const b = await person("N");
    const c5 = await startMatch(a, b);
    const room = server.__rooms.get(c5)!;
    const lock = await holdRow(c5);
    try {
      const leaving = b.client.timeout(15000).emitWithAck("leave_match", {});
      // A trava contra fim duplicado já está marcada, a gravação está presa no banco.
      await waitFor(() => room.gameEnded === true, 4000, "o início do fim");
      expect(room.spectatorFinish).toBeUndefined();
      const during = await person("O");
      const res = await during.client.timeout(6000).emitWithAck("spectate", { code: c5 });
      expect(res, JSON.stringify(res)).toEqual({ ok: true, code: c5 });
      expect(room.spectators.has(during.client.id!)).toBe(true);
      await lock.commit();
      await leaving;
      // Gravado e anunciado: quem entrou durante a gravação recebe o fim (público, sem cartas de mão).
      await waitFor(() => named(during, "spectator_end").length > 0, 8000, "o fim para quem entrou durante a gravação");
      expect(named(during, "spectator_end")[0]).toMatchObject({ roomCode: c5, left: true, isWalkover: false });
      expect(JSON.stringify(during.events)).not.toContain("myHand");
      for (const event of PLAYER_ONLY) expect(named(during, event), event).toEqual([]);
      // Só agora a partida é dada como terminada, com o fim na resposta.
      const after = await person("P");
      const ended = await after.client.timeout(6000).emitWithAck("spectate", { code: c5 });
      expect(ended.error).toBe("A partida terminou");
      expect(ended.ended).toMatchObject({ roomCode: c5, left: true });
    } finally {
      await lock.rollback().catch(() => {});
      await lock.end();
    }
  });

  it("P2-063-R3-02: a gravação do fim falha (outra instância mudou a partida): nada de fim anunciado, quem assiste continua", async () => {
    const a = await person("Q");
    const b = await person("R");
    const c6 = await startMatch(a, b);
    const room = server.__rooms.get(c6)!;
    const lock = await holdRow(c6);
    let during: Person | null = null;
    try {
      const leaving = b.client.timeout(15000).emitWithAck("leave_match", {}).catch((e: unknown) => ({ error: String(e) }));
      await waitFor(() => room.gameEnded === true, 4000, "o início do fim");
      during = await person("S2");
      expect((await during.client.timeout(6000).emitWithAck("spectate", { code: c6 }))?.ok).toBe(true);
      // Outra "instância" grava uma versão nova antes: a gravação do fim desta perde a corrida.
      await lock.execute("UPDATE activeOnlineGames SET version = version + 1 WHERE roomCode = ?", [c6]);
      await lock.commit();
      const left = await leaving;
      expect((left as { ok?: boolean })?.ok, JSON.stringify(left)).not.toBe(true);
      await sleep(500);
      // A trava foi desfeita pelo próprio servidor; nada de fim anunciado a quem assiste.
      expect(room.gameEnded).toBe(false);
      expect(room.spectatorFinish).toBeUndefined();
      expect(named(during, "spectator_end")).toEqual([]);
      expect(room.spectators.has(during.client.id!)).toBe(true);
      // Um pedido novo também é aceito: a partida não terminou.
      const again = await person("T");
      expect(await again.client.timeout(6000).emitWithAck("spectate", { code: c6 })).toEqual({ ok: true, code: c6 });
      for (const event of PLAYER_ONLY) expect(named(during, event), event).toEqual([]);
    } finally {
      await lock.rollback().catch(() => {});
      await lock.end();
    }
  });

  it("P3-063-R2-02: W.O. (o adversário não volta no prazo) chega como spectator_end com isWalkover", async () => {
    server.configureWalkoverForTests({ graceMs: 400, retryMs: 200 });
    try {
      const a = await person("J");
      const b = await person("K");
      const viewer = await person("L");
      const c4 = await startMatch(a, b);
      expect((await viewer.client.timeout(6000).emitWithAck("spectate", { code: c4 }))?.ok).toBe(true);
      const aRole = last(a).myRole;
      b.client.close();
      await waitFor(() => named(viewer, "spectator_end").length > 0, 10000, "o W.O. para o espectador");
      expect(named(viewer, "spectator_end")[0]).toMatchObject({ roomCode: c4, winner: aRole, isWalkover: true });
      for (const event of PLAYER_ONLY) expect(named(viewer, event), event).toEqual([]);
    } finally {
      server.configureWalkoverForTests(null);
    }
  });
});
