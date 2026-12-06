/**
 * Rodada 5 do PR #23 (reauditoria do GPT do `a30e838`): o servidor real (initSocketServer), sockets de
 * verdade e um MySQL local. Cada falha é injetada num ponto conhecido (portão controlado pelo teste,
 * escrita que lança antes ou depois do commit, leitura que lança, devolve nulo ou devolve lixo).
 *
 *   P2-23-25  conflito de versão com a releitura fora da recuperação protegida (1×1, duplas, trios)
 *   P2-23-26  cota de fila por usuário autenticado, não só por conexão
 *   P3-23-27  validação semântica do snapshot lido do banco
 *   P3-23-29  "partida retomada" só com o estado confirmado
 *   P2-23-24  (parte de uma instância) equivalência da gravação com a marca de retorno, e o retorno
 *             que espera o banco: os cenários entre instâncias estão em
 *             `socketDuasInstanciasRodada5.mysql.test.ts`
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco \
 *     pnpm vitest run --no-file-parallelism server/socketRodada5.mysql.test.ts
 */
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { io as connectClient, type Socket as ClientSocket } from "socket.io-client";
import mysql from "mysql2/promise";
import type { Server } from "socket.io";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { activeOnlineGames, users } from "../drizzle/schema";
import { eq } from "drizzle-orm";
import * as db from "./db";
import * as engine from "../shared/gameEngine";
import { configureRoomLockForTests, roomLockOwnerPending, roomLockStats } from "./roomLock";
import { SnapshotUnconfirmedError, __rooms, __socketToRoom, __teamRooms, initSocketServer, persistRoomState, persistTeamRoomState } from "./socketServer";
import { mysqlTestUrl } from "./authMysqlTestHarness";

vi.setConfig({ testTimeout: 90_000 });

const TAG = `r5-${Date.now()}`.slice(0, 20);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const UNCONFIRMED = "O servidor ainda não confirmou a última jogada desta mesa. Aguarde um instante e tente de novo.";
const CONFLICT = "Estado atualizado por outra instância. Tente novamente.";

type Card = { id: string };
type View = { myRole: string; turn: string; myHand: Card[]; table: unknown[]; phase: string; version?: number; roomCode: string };
type Player = {
  client: ClientSocket; userId: number; userName: string; states: View[]; last: () => View;
  overs: Array<Record<string, unknown>>; errors: Array<Record<string, unknown>>; recovered: Array<Record<string, unknown>>;
};
type Kind = { label: string; mode: "1v1" | "2v2" | "3v3" };
const KINDS: Kind[] = [{ label: "1×1", mode: "1v1" }, { label: "duplas", mode: "2v2" }, { label: "trios", mode: "3v3" }];

async function waitFor(condition: () => boolean | Promise<boolean>, ms: number, what = "a condição"): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await sleep(50);
  }
  throw new Error(`esperou ${ms} ms por ${what}`);
}

describe.skipIf(!mysqlTestUrl)("rodada 5 do PR 23 (MySQL real, sockets de verdade)", () => {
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
    io = initSocketServer(http);
    await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  });

  afterEach(() => { vi.restoreAllMocks(); });

  afterAll(async () => {
    for (const client of clients) client.close();
    for (const code of roomCodes) { __rooms.delete(code); __teamRooms.delete(code); }
    io.close();
    await new Promise(resolve => http.close(resolve));
    for (const code of roomCodes) {
      await conn.execute("DELETE FROM activeOnlineGames WHERE roomCode = ?", [code]);
      await conn.execute("DELETE FROM activeOnlineGamePlayers WHERE roomCode = ?", [code]);
      await conn.execute("DELETE FROM onlineMatches WHERE roomCode = ?", [code]);
      await conn.execute("DELETE FROM onlineRooms WHERE code = ?", [code]);
    }
    if (userIds.length) await conn.query(`DELETE FROM users WHERE id IN (${userIds.map(() => "?").join(",")})`, userIds);
    await conn.end();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  async function connectAs(userId: number, userName: string): Promise<Player> {
    const client = connectClient(url, { path: "/api/socketio", transports: ["websocket"], forceNew: true, reconnection: false });
    clients.push(client);
    await new Promise<void>(resolve => client.on("connect", () => resolve()));
    const auth = await client.timeout(6000).emitWithAck("auth", { userId, userName });
    expect(auth?.success).toBe(true);
    const states: View[] = [];
    const overs: Array<Record<string, unknown>> = [];
    const errors: Array<Record<string, unknown>> = [];
    const recovered: Array<Record<string, unknown>> = [];
    client.on("game_state", (state: View) => states.push(state));
    client.on("game_over", (payload: Record<string, unknown>) => overs.push(payload));
    client.on("game_error", (payload: Record<string, unknown>) => errors.push(payload));
    client.on("room_recovered", (payload: Record<string, unknown>) => recovered.push(payload));
    return { client, userId, userName, states, overs, errors, recovered, last: () => states[states.length - 1] };
  }

  async function newPlayer(label: string): Promise<Player> {
    const d = (await db.getDb())!;
    seq += 1;
    const userName = `Jogador ${label}`;
    const [row] = await d.insert(users).values({ openId: `local:${TAG}-${seq}-${label}`, name: userName });
    userIds.push(row.insertId);
    return connectAs(row.insertId, userName);
  }

  /** Uma mesa começada do tipo pedido: devolve quem joga primeiro (`actor`) e outro participante (`other`). */
  async function open(kind: Kind) {
    if (kind.mode === "1v1") {
      const host = await newPlayer("anfitrião");
      const guest = await newPlayer("convidado");
      const created = await host.client.timeout(6000).emitWithAck("create_room", { mode: "1v1" });
      expect(created?.success).toBe(true);
      const code = created.code as string;
      roomCodes.push(code);
      expect((await guest.client.timeout(6000).emitWithAck("join_room", { code }))?.success).toBe(true);
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline && !(host.last()?.myHand?.length === 3 && guest.last()?.myHand?.length === 3)) await sleep(50);
      expect(host.last()?.myHand).toHaveLength(3);
      expect(guest.last()?.myHand).toHaveLength(3);
      const actor = host.last().turn === host.last().myRole ? host : guest;
      const other = actor === host ? guest : host;
      return { code, players: [host, guest], actor, other, team: false };
    }
    const count = kind.mode === "2v2" ? 4 : 6;
    const host = await newPlayer(`${kind.mode}-1`);
    const created = await host.client.timeout(6000).emitWithAck("create_in_person_table", { mode: kind.mode });
    expect(created?.success).toBe(true);
    const code = created.code as string;
    roomCodes.push(code);
    const players = [host];
    for (let index = 2; index <= count; index++) {
      const joiner = await newPlayer(`${kind.mode}-${index}`);
      expect((await joiner.client.timeout(6000).emitWithAck("join_room", { code, inPersonToken: created.inviteToken }))?.success).toBe(true);
      players.push(joiner);
    }
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline && !players.every(player => player.last()?.myHand?.length === 3)) await sleep(50);
    for (const player of players) expect(player.last()?.myHand).toHaveLength(3);
    const actor = players.find(player => player.last().turn === player.last().myRole)!;
    const other = players.find(player => player !== actor)!;
    return { code, players, actor, other, team: true };
  }

  const memory = (code: string) => (__rooms.get(code) ?? __teamRooms.get(code))!;
  const playEvent = (team: boolean) => (team ? "team_play_card" : "play_card");
  const playCard = (team: boolean, player: Player, index = 0) => player.client.timeout(15000).emitWithAck(playEvent(team), { cardId: player.last().myHand[index].id });
  const trucoCall = (team: boolean, player: Player) => (team
    ? player.client.timeout(15000).emitWithAck("team_action", { type: "call_truco" })
    : player.client.timeout(15000).emitWithAck("call_truco", {}));

  async function row(code: string) {
    const d = (await db.getDb())!;
    const [stored] = await d.select().from(activeOnlineGames).where(eq(activeOnlineGames.roomCode, code));
    return stored;
  }

  /** Outra instância ocupou a próxima versão: a gravação desta cópia será recusada de verdade (affectedRows 0). */
  async function takeVersion(code: string) {
    await conn.execute("UPDATE activeOnlineGames SET version = version + 1, lastEventId = 'outra_instancia' WHERE roomCode = ?", [code]);
    return (await row(code)).version as number;
  }

  /** Controla o que a releitura do banco devolve: o real, ou uma falha escolhida pelo teste. */
  type ReadMode = "ok" | "down" | "absent" | "invalid";
  function seamReads(code: string, team: boolean) {
    const control = { mode: "ok" as ReadMode, served: 0 };
    const original = db.getActiveOnlineGameByRoom;
    vi.spyOn(db, "getActiveOnlineGameByRoom").mockImplementation(async roomCode => {
      if (roomCode !== code || control.mode === "ok") return original(roomCode);
      control.served += 1;
      if (control.mode === "down") throw new Error("banco fora (leitura injetada)");
      if (control.mode === "absent") return null;
      const stored = await original(roomCode);
      if (!stored) return null;
      // Conteúdo sintaticamente válido, com `phase` texto, mas sem sentido de partida.
      const state = JSON.parse(stored.stateJson);
      state.score = team ? { A: -5, B: 0 } : { p1: -5, p2: 0 };
      return { ...stored, stateJson: JSON.stringify(state) };
    });
    return control;
  }

  /** Segura a primeira gravação cujo evento casa; ao soltar, ela pode seguir, lançar antes do commit ou depois dele. */
  function holdWrite(code: string, matches: (eventId: string) => boolean) {
    const original = db.updateActiveOnlineGame;
    let claimed = false;
    const writes: string[] = [];
    let release!: (how: "ok" | "antes" | "depois") => void;
    const released = new Promise<"ok" | "antes" | "depois">(resolve => { release = resolve; });
    let reached!: () => void;
    const arrived = new Promise<void>(resolve => { reached = resolve; });
    vi.spyOn(db, "updateActiveOnlineGame").mockImplementation(async (roomCode, expectedVersion, patch) => {
      if (roomCode === code) writes.push(String(patch.lastEventId));
      if (roomCode === code && !claimed && matches(String(patch.lastEventId))) {
        claimed = true;
        reached();
        const how = await released;
        if (how === "antes") throw new Error("falha injetada antes do commit");
        if (how === "depois") {
          await original(roomCode, expectedVersion, patch);
          throw new Error("falha injetada: commit feito, resposta perdida");
        }
      }
      return original(roomCode, expectedVersion, patch);
    });
    return { arrived, release, writes };
  }

  // ═══ P2-23-25: conflito de versão e a releitura que falha ═══
  describe.each(KINDS)("P2-23-25 $label: a gravação é recusada por conflito de versão e a releitura NÃO é a da recuperação protegida", kind => {
    it.each(["down", "absent", "invalid"] as const)("releitura %s: a sala fica marcada, nada não confirmado sai, e a recuperação segue sozinha quando o banco volta", async mode => {
      const { code, players, actor, other, team } = await open(kind);
      const version = await takeVersion(code);
      const reads = seamReads(code, team);
      reads.mode = mode;
      const seen = new Map(players.map(player => [player, player.states.length]));
      const ack = await playCard(team, actor);
      expect(ack?.ok).not.toBe(true);
      expect(reads.served).toBeGreaterThan(0);
      // A jogada calculada nunca foi gravada nem confirmada: a sala está marcada, não solta a memória.
      expect(memory(code).storeDirty).toBe(true);
      // Nenhuma ação roda sobre ela (qualquer participante), e a sincronização espera o banco.
      expect(await playCard(team, other)).toEqual({ error: UNCONFIRMED });
      expect(await actor.client.timeout(15000).emitWithAck("sync_game_state", { roomCode: code })).toEqual({ error: UNCONFIRMED });
      // Nada saiu: nenhum jogador viu a carta que não foi confirmada.
      for (const player of players) expect(player.states.slice(seen.get(player)!).every(state => state.table.length === 0), `${player.userName} viu a jogada não confirmada`).toBe(true);
      // O banco volta. Ninguém joga, sincroniza nem recarrega: a recuperação é automática.
      reads.mode = "ok";
      await waitFor(() => !memory(code).storeDirty, 30000, "a recuperação automática da sala");
      const confirmed = await row(code);
      expect(memory(code).snapshotVersion).toBe(version);
      expect(confirmed.version).toBe(version);
      expect((memory(code).state as { table: unknown[] }).table).toHaveLength(0);
      // O estado confirmado chega a todos os assentos, na versão do banco, sem a jogada.
      await waitFor(() => players.every(player => player.last().version === version), 10000, "o estado confirmado em todos os assentos");
      for (const player of players) expect(player.last().table).toHaveLength(0);
      // A mesa anda: a mesma jogada vale agora, sobre a versão confirmada.
      expect(await playCard(team, actor)).toEqual({ ok: true });
      expect((await row(code)).version).toBe(version + 1);
    });

    it("releitura ativa e válida: a sala adota o gravado, a jogada recusada não é aplicada, todos recebem o estado", async () => {
      const { code, players, actor, team } = await open(kind);
      const version = await takeVersion(code);
      const seen = new Map(players.map(player => [player, player.states.length]));
      const ack = await playCard(team, actor);
      expect(ack).toEqual({ error: CONFLICT });
      expect(memory(code).storeDirty).toBeFalsy();
      expect(memory(code).snapshotVersion).toBe(version);
      expect((memory(code).state as { table: unknown[] }).table).toHaveLength(0);
      await waitFor(() => players.every(player => player.states.length > seen.get(player)!), 5000, "o estado confirmado em todos os assentos");
      for (const player of players) {
        expect(player.last().version).toBe(version);
        expect(player.last().table).toHaveLength(0);
      }
      expect(await playCard(team, actor)).toEqual({ ok: true });
    });

    it("releitura com a partida já encerrada: o fim gravado é entregue uma vez a todos os assentos", async () => {
      const { code, players, actor, team } = await open(kind);
      const stored = await row(code);
      const state = JSON.parse(stored.stateJson);
      const winner = team ? "A" : "p1";
      const finished = JSON.stringify({ ...state, phase: "game_over", winner });
      await conn.execute("UPDATE activeOnlineGames SET status = 'finished', version = version + 1, lastEventId = 'outra_instancia', stateJson = ? WHERE roomCode = ?", [finished, code]);
      const ack = await playCard(team, actor);
      expect(ack?.ok).not.toBe(true);
      await waitFor(() => players.every(player => player.overs.length >= 1), 15000, "o game_over em todos os assentos");
      await sleep(800);
      for (const player of players) {
        expect(player.overs).toHaveLength(1);
        expect(player.overs[0]).toMatchObject({ roomCode: code, winner });
      }
      expect(memory(code).storeDirty).toBeFalsy();
      expect((memory(code).state as { phase: string }).phase).toBe("game_over");
      expect((await row(code)).status).toBe("finished");
    });

    it("Truco (negociação) com a releitura fora: o estado calculado não sai e a recuperação publica o confirmado", async () => {
      const { code, players, actor, team } = await open(kind);
      const version = await takeVersion(code);
      const reads = seamReads(code, team);
      reads.mode = "down";
      const seen = new Map(players.map(player => [player, player.states.length]));
      const ack = await trucoCall(team, actor);
      expect(ack?.ok).not.toBe(true);
      expect(memory(code).storeDirty).toBe(true);
      for (const player of players) expect(player.states.slice(seen.get(player)!).every(state => state.phase !== "truco_neg"), `${player.userName} viu o Truco não confirmado`).toBe(true);
      reads.mode = "ok";
      await waitFor(() => !memory(code).storeDirty, 30000, "a recuperação automática da sala");
      await waitFor(() => players.every(player => player.last().version === version), 10000, "o estado confirmado em todos os assentos");
      for (const player of players) expect(player.last().phase).not.toBe("truco_neg");
    });
  });

  // ═══ P2-23-25: todos os consumidores da gravação (1×1 e equipes) passam pela mesma recuperação ═══
  describe("P2-23-25: consumidores internos da gravação (próxima mão, tempo esgotado, desistência, fim, retorno)", () => {
    const events1v1 = ["next_hand:resume", "turn_timeout", "game_over:p1", "reconnect:p1", "call_truco"];
    const eventsTeam = ["next_hand:resume", "team_action:call_truco", "leave_match", "team_play_card:x"];

    it.each(events1v1)("1×1, evento %s: conflito + releitura que lança: lança, a sala fica marcada e se recupera sozinha", async eventId => {
      const { code } = await open(KINDS[0]);
      const room = memory(code) as { storeDirty?: boolean; state: Record<string, unknown>; snapshotVersion: number | null };
      const version = await takeVersion(code);
      const reads = seamReads(code, false);
      reads.mode = "down";
      const before = room.state;
      await expect(persistRoomState(room as never, eventId)).rejects.toBeTruthy();
      expect(room.storeDirty).toBe(true);
      expect(reads.served).toBeGreaterThan(0);
      reads.mode = "ok";
      await waitFor(() => !room.storeDirty, 30000, "a recuperação automática da sala");
      expect(room.snapshotVersion).toBe(version);
      expect(JSON.stringify(room.state)).toBe((await row(code)).stateJson);
      expect(room.state).not.toBe(before);
    });

    it.each(eventsTeam)("duplas, evento %s: conflito + releitura que lança: lança, a sala fica marcada e se recupera sozinha", async eventId => {
      const { code } = await open(KINDS[1]);
      const room = memory(code) as { storeDirty?: boolean; state: Record<string, unknown>; snapshotVersion: number | null };
      const version = await takeVersion(code);
      const reads = seamReads(code, true);
      reads.mode = "down";
      await expect(persistTeamRoomState(room as never, eventId)).rejects.toBeTruthy();
      expect(room.storeDirty).toBe(true);
      reads.mode = "ok";
      await waitFor(() => !room.storeDirty, 30000, "a recuperação automática da sala");
      expect(room.snapshotVersion).toBe(version);
    });

    it("desistência de duplas (leave_match) com o conflito e a releitura fora: a resposta é recusa, ninguém é dado como derrotado, a mesa continua", async () => {
      const { code, players, actor } = await open(KINDS[1]);
      await takeVersion(code);
      const reads = seamReads(code, true);
      reads.mode = "down";
      const ack = await actor.client.timeout(15000).emitWithAck("leave_match", {});
      expect(ack?.ok).not.toBe(true);
      expect(memory(code).storeDirty).toBe(true);
      expect(players.every(player => player.overs.length === 0)).toBe(true);
      reads.mode = "ok";
      await waitFor(() => !memory(code).storeDirty, 30000, "a recuperação automática da sala");
      // A partida segue ativa no banco: nada foi anunciado como encerrado.
      expect((await row(code)).status).toBe("active");
      await sleep(500);
      expect(players.every(player => player.overs.length === 0)).toBe(true);
    });
  });

  // ═══ P2-23-24 (uma instância): equivalência da gravação quando parte dela mora fora do stateJson ═══
  describe("P2-23-24: a marca de retorno mora numa coluna, fora do stateJson", () => {
    it("resposta perdida e uma linha IGUAL (mesmo evento, mesmo estado) com marca MAIS VELHA: não vale como a nossa", async () => {
      const { code, actor } = await open(KINDS[0]);
      const role = actor.last().myRole as "p1" | "p2";
      const column = role === "p1" ? "player1ReconnectedAt" : "player2ReconnectedAt";
      const room = memory(code) as unknown as Record<string, any>;
      // Outra volta (de outra instância, 10 s atrás) gravou o mesmo evento sobre o mesmo estado.
      room.returnPending = new Map([[role, new Date(Date.now() - 10_000)]]);
      expect(await persistRoomState(room as never, `reconnect:${role}`)).toBe(true);
      const oldMark = (await row(code))[column];
      expect(oldMark).toBeTruthy();
      // Esta cópia ficou na versão anterior, volta AGORA e a resposta da gravação se perde.
      const copy = { ...room, snapshotVersion: (room.snapshotVersion as number) - 1, state: JSON.parse(JSON.stringify(room.state)), returnPending: new Map([[role, new Date()]]) };
      vi.spyOn(db, "updateActiveOnlineGame").mockImplementationOnce(async () => { throw new Error("resposta perdida"); });
      // A linha tem a versão seguinte, o mesmo evento e o mesmo estado, mas a marca é de uma volta anterior: não prova ESTA volta.
      await expect(persistRoomState(copy as never, `reconnect:${role}`)).rejects.toThrow("resposta perdida");
    });

    it("resposta perdida e a marca gravada é desta volta (ou mais nova): vale como a nossa, uma vez só", async () => {
      const { code, actor } = await open(KINDS[0]);
      const role = actor.last().myRole as "p1" | "p2";
      const room = memory(code) as unknown as Record<string, any>;
      const returnAt = new Date(Date.now() - 1_500);
      room.returnPending = new Map([[role, returnAt]]);
      const original = db.updateActiveOnlineGame;
      vi.spyOn(db, "updateActiveOnlineGame").mockImplementationOnce(async (roomCode, expectedVersion, patch) => {
        await original(roomCode, expectedVersion, patch);
        throw new Error("commit feito, resposta perdida");
      });
      const versionBefore = (await row(code)).version as number;
      expect(await persistRoomState(room as never, `reconnect:${role}`)).toBe(true);
      expect((await row(code)).version).toBe(versionBefore + 1);
      expect(room.snapshotVersion).toBe(versionBefore + 1);
    });

    it("a marca gravada é a hora do RETORNO, não a da gravação tardia", async () => {
      const { code, actor } = await open(KINDS[0]);
      const role = actor.last().myRole as "p1" | "p2";
      const column = role === "p1" ? "player1ReconnectedAt" : "player2ReconnectedAt";
      const room = memory(code) as unknown as Record<string, any>;
      const returnAt = new Date(Math.floor((Date.now() - 20_000) / 1000) * 1000);
      room.returnPending = new Map([[role, returnAt]]);
      expect(await persistRoomState(room as never, `reconnect:${role}`)).toBe(true);
      expect(new Date((await row(code))[column]).getTime()).toBe(returnAt.getTime());
    });
  });

  // ═══ P2-23-24: fluxos depois de cada await ═══
  describe("P2-23-24: a sincronização e a reconexão não respondem sobre uma mesa que o socket já deixou", () => {
    it.each(["sync_game_state", "reconnect_game"] as const)("%s: o socket vai para outra mesa enquanto a marca de retorno grava: recusada, sem estado da mesa antiga", async event => {
      const { code, actor } = await open(KINDS[0]);
      // Uma conexão nova do jogador (volta por sincronização ou reconexão): a marca de retorno é gravada.
      const back = await connectAs(actor.userId, actor.userName);
      __socketToRoom.set(actor.client.id!, "OUTRA");
      const hold = holdWrite(code, id => id.startsWith("reconnect:"));
      const request = event === "sync_game_state"
        ? back.client.timeout(20000).emitWithAck("sync_game_state", { roomCode: code })
        : back.client.timeout(20000).emitWithAck("reconnect_game", {});
      await hold.arrived;
      // A conexão já foi reassentada na mesa; só agora ela vai para outra mesa.
      __socketToRoom.set(back.client.id!, "OUTRA");
      const before = back.states.length;
      hold.release("ok");
      const ack = await request;
      expect(ack?.error).toMatch(/mesa mudou/);
      await sleep(300);
      expect(back.states.slice(before).filter(state => state.roomCode === code)).toHaveLength(0);
      // A marca gravada é um fato: continua no banco.
      expect(hold.writes.some(id => id.startsWith("reconnect:"))).toBe(true);
    });
  });

  // ═══ P3-23-28 (servidor): o estado de resposta devolve o número do pedido, saneado ═══
  describe.each(KINDS)("P3-23-28 $label: o estado de resposta a uma reconexão ou sincronização devolve o número do pedido", kind => {
    it.each(["reconnect_game", "sync_game_state"] as const)("%s: o número válido volta no estado de resposta, e só nele", async event => {
      const { code, actor, team } = await open(kind);
      const back = await connectAs(actor.userId, actor.userName);
      const requestId = "r7-abc123_X";
      const payload = event === "sync_game_state" ? { roomCode: code, requestId } : { requestId };
      const ack = await back.client.timeout(20000).emitWithAck(event, payload);
      expect(ack?.error).toBeUndefined();
      await waitFor(() => back.states.some(state => state.roomCode === code && (state as { requestId?: string }).requestId === requestId), 6000, "o estado de resposta com o número do pedido");
      const answer = back.states.find(state => (state as { requestId?: string }).requestId === requestId) as Record<string, unknown>;
      expect(answer.roomCode).toBe(code);
      expect(answer.reconnected === true || answer.synchronized === true).toBe(true);
      // Um estado que ninguém pediu (a jogada de outro jogador) não carrega número.
      const before = back.states.length;
      const played = await playCard(team, back);
      expect(played?.error).toBeUndefined();
      await waitFor(() => back.states.length > before, 6000, "um estado novo depois da jogada");
      for (const state of back.states.slice(before)) expect((state as { requestId?: string }).requestId).toBeUndefined();
    });

    it.each(["reconnect_game", "sync_game_state"] as const)("%s: número malformado (longo demais, caracteres estranhos, tipo errado) nunca é devolvido", async event => {
      const { code, actor } = await open(kind);
      const back = await connectAs(actor.userId, actor.userName);
      const bad: unknown[] = ["x".repeat(65), "r 1", "r1;DROP TABLE", "<script>", 12345, { a: 1 }, ["r1"], "", null];
      for (const requestId of bad) {
        const before = back.states.length;
        const payload = event === "sync_game_state" ? { roomCode: code, requestId } : { requestId };
        const ack = await back.client.timeout(20000).emitWithAck(event, payload);
        expect(ack?.error).toBeUndefined();
        await sleep(150);
        const answers = back.states.slice(before).filter(state => state.roomCode === code);
        expect(answers.length, `resposta para ${JSON.stringify(requestId)}`).toBeGreaterThan(0);
        for (const state of answers) expect("requestId" in state, `estado para ${JSON.stringify(requestId)}`).toBe(false);
      }
    });

    it("sem número (cliente antigo) a resposta continua igual à de antes: nenhum requestId", async () => {
      const { code, actor } = await open(kind);
      const back = await connectAs(actor.userId, actor.userName);
      const before = back.states.length;
      const ack = await back.client.timeout(20000).emitWithAck("sync_game_state", { roomCode: code });
      expect(ack?.error).toBeUndefined();
      await sleep(150);
      const answers = back.states.slice(before).filter(state => state.roomCode === code);
      expect(answers.length).toBeGreaterThan(0);
      for (const state of answers) expect("requestId" in state).toBe(false);
    });
  });

  // ═══ P3-23-27: conteúdo sintaticamente válido, mas sem sentido de partida, não libera a sala ═══
  describe("P3-23-27: a releitura valida o conteúdo do snapshot", () => {
    const corruptions1v1: Array<[string, (state: Record<string, any>) => void]> = [
      ["placar negativo", state => { state.score.p1 = -3; }],
      ["mão com 5 cartas", state => { state.hands.p1 = [...state.hands.p1, ...state.hands.p2.slice(0, 2)]; }],
      ["fase desconhecida", state => { state.phase = "banana"; }],
      ["vez de um assento que não existe", state => { state.turn = "p7"; }],
      ["vencedor numa partida em andamento", state => { state.winner = "p1"; }],
      ["tipo de partida trocado (equipes numa sala 1×1)", state => { state.kind = "team"; }],
    ];
    it.each(corruptions1v1)("1×1, %s: a sala continua marcada, com o motivo, e a memória não muda", async (_label, mutate) => {
      const { code } = await open(KINDS[0]);
      const room = memory(code) as unknown as { storeDirty?: boolean; state: unknown };
      const stored = await row(code);
      const bad = JSON.parse(stored.stateJson);
      mutate(bad);
      room.storeDirty = true;
      const before = room.state;
      vi.spyOn(db, "getActiveOnlineGameByRoom").mockResolvedValue({ ...stored, stateJson: JSON.stringify(bad) });
      const error = await persistRoomState(room as never, "qualquer").catch(e => e);
      expect(error).toBeInstanceOf(SnapshotUnconfirmedError);
      expect(error.reason).toBe("invalido");
      expect(room.storeDirty).toBe(true);
      expect(room.state).toBe(before);
    });

    it("duplas, placar negativo e estado 1×1 numa sala de equipes: marcada, sem trocar a memória", async () => {
      const { code } = await open(KINDS[1]);
      const room = memory(code) as unknown as { storeDirty?: boolean; state: unknown };
      const stored = await row(code);
      const bad = JSON.parse(stored.stateJson);
      bad.score.A = -1;
      room.storeDirty = true;
      const before = room.state;
      vi.spyOn(db, "getActiveOnlineGameByRoom").mockResolvedValue({ ...stored, stateJson: JSON.stringify(bad) });
      expect(await persistTeamRoomState(room as never, "qualquer").catch(e => e)).toBeInstanceOf(SnapshotUnconfirmedError);
      const oneVsOne = engine.dealHand(engine.createGameState(5), engine.makeDeckSeeded(5));
      vi.spyOn(db, "getActiveOnlineGameByRoom").mockResolvedValue({ ...stored, stateJson: JSON.stringify(oneVsOne) });
      const error = await persistTeamRoomState(room as never, "qualquer").catch(e => e);
      expect(error).toBeInstanceOf(SnapshotUnconfirmedError);
      expect(error.reason).toBe("invalido");
      expect(room.storeDirty).toBe(true);
      expect(room.state).toBe(before);
    });

    it("o snapshot VÁLIDO continua aceito: cada fase real da mesa é adotada pela releitura de uma sala marcada", async () => {
      const { code, actor, other } = await open(KINDS[0]);
      const room = memory(code) as unknown as { storeDirty?: boolean; snapshotVersion: number; state: Record<string, unknown> };
      expect(await playCard(false, actor)).toEqual({ ok: true });
      expect(await trucoCall(false, other)).toEqual({ ok: true });
      for (const label of ["jogada na mesa", "Truco em negociação"]) {
        room.storeDirty = true;
        const stored = await row(code);
        const reply = await persistRoomState(room as never, "qualquer");
        expect(reply, label).toBe(false); // não grava a mudança calculada: adota o que está gravado
        expect(room.storeDirty, label).toBeFalsy();
        expect(room.snapshotVersion, label).toBe(stored.version);
        expect(JSON.stringify(room.state), label).toBe(stored.stateJson);
      }
    });
  });

  // ═══ P3-23-29: "partida retomada" só com o estado confirmado ═══
  describe("P3-23-29: room_recovered só depois de a sala estar confirmada pelo banco", () => {
    const undo: Array<() => void> = [];
    afterEach(() => { while (undo.length) undo.pop()!(); });
    const stuckAfter = (ms: number) => { undo.push(configureRoomLockForTests({ stuckMs: ms, warn: () => {} })); };

    it("a operação bloqueada termina COM SUCESSO: os jogadores recebem a pausa e depois a retomada, uma vez", async () => {
      stuckAfter(200);
      const { code, players, actor, team } = await open(KINDS[0]);
      const hold = holdWrite(code, id => id.startsWith("play_card:"));
      const ack = playCard(team, actor);
      await hold.arrived;
      await waitFor(() => players.every(player => player.errors.some(event => event.code === "room_unavailable")), 5000, "o aviso de pausa");
      for (const player of players) expect(player.recovered).toHaveLength(0);
      hold.release("ok");
      expect(await ack).toEqual({ ok: true });
      await waitFor(() => players.every(player => player.recovered.length >= 1), 10000, "o aviso de retomada");
      await sleep(500);
      for (const player of players) expect(player.recovered).toHaveLength(1);
      expect(memory(code).storeDirty).toBeFalsy();
    });

    it("a operação bloqueada LANÇA ERRO e a releitura está fora: nenhum 'retomada' enquanto o banco não confirma; depois, uma vez, com o estado confirmado", async () => {
      stuckAfter(200);
      const { code, players, actor, team } = await open(KINDS[0]);
      const version = (await row(code)).version as number;
      const reads = seamReads(code, team);
      const hold = holdWrite(code, id => id.startsWith("play_card:"));
      const ack = playCard(team, actor);
      await hold.arrived;
      await waitFor(() => players.every(player => player.errors.some(event => event.code === "room_unavailable")), 5000, "o aviso de pausa");
      reads.mode = "down";
      hold.release("antes");
      expect((await ack)?.ok).not.toBe(true);
      // A operação terminou, mas nada prova que a partida se recuperou: sem aviso de retomada.
      await sleep(1500);
      for (const player of players) expect(player.recovered).toHaveLength(0);
      expect(memory(code).storeDirty).toBe(true);
      reads.mode = "ok";
      await waitFor(() => players.every(player => player.recovered.length >= 1), 30000, "o aviso de retomada, depois da confirmação");
      await sleep(500);
      for (const player of players) expect(player.recovered).toHaveLength(1);
      expect(memory(code).storeDirty).toBeFalsy();
      expect(memory(code).snapshotVersion).toBe(version);
    });

    it("gravação INDETERMINADA (commit feito, resposta perdida) com a releitura fora: sem 'retomada' até confirmar; depois a sala adota a jogada gravada", async () => {
      stuckAfter(200);
      const { code, players, actor, team } = await open(KINDS[0]);
      const version = (await row(code)).version as number;
      const reads = seamReads(code, team);
      const hold = holdWrite(code, id => id.startsWith("play_card:"));
      const ack = playCard(team, actor);
      await hold.arrived;
      await waitFor(() => players.every(player => player.errors.some(event => event.code === "room_unavailable")), 5000, "o aviso de pausa");
      reads.mode = "down";
      hold.release("depois");
      expect((await ack)?.ok).not.toBe(true);
      await sleep(1500);
      for (const player of players) expect(player.recovered).toHaveLength(0);
      // O commit aconteceu (v+1), mas a sala não sabe: a memória não é a verdade.
      expect((await row(code)).version).toBe(version + 1);
      expect(memory(code).storeDirty).toBe(true);
      reads.mode = "ok";
      await waitFor(() => players.every(player => player.recovered.length >= 1), 30000, "o aviso de retomada, depois da confirmação");
      expect(memory(code).storeDirty).toBeFalsy();
      expect(memory(code).snapshotVersion).toBe(version + 1);
      await waitFor(() => players.every(player => player.last().version === version + 1), 10000, "o estado confirmado em todos os assentos");
      for (const player of players) expect(player.last().table).toHaveLength(1);
    });
  });

  // ═══ P2-23-26: cota por usuário ═══
  describe.each(KINDS)("P2-23-26 $label: a cota da fila é do USUÁRIO, não da conexão", kind => {
    it("um usuário com várias conexões, banco lento e um fluxo de ações: o adversário e a sincronização continuam admitidos, a cota volta ao terminar", async () => {
      const { code, players, actor, other, team } = await open(kind);
      // O banco "demora": a primeira jogada segura a sala enquanto o fluxo chega.
      const hold = holdWrite(code, id => id.startsWith("play_card:") || id.startsWith("team_play_card:"));
      const first = playCard(team, actor);
      await hold.arrived;
      // O mesmo usuário abre mais cinco conexões e insiste com 8 ações em cada uma (40 no total).
      const extras: Player[] = [];
      for (let index = 0; index < 5; index++) {
        const extra = await connectAs(actor.userId, actor.userName);
        __socketToRoom.set(extra.client.id!, code);
        extras.push(extra);
      }
      const flood: Array<Promise<Record<string, unknown>>> = [];
      for (const extra of extras) for (let count = 0; count < 8; count++) flood.push(trucoCall(team, extra));
      await sleep(500);
      // A sincronização do próprio jogador e a de outro participante entram (faixa de recuperação).
      const syncOwn = actor.client.timeout(30000).emitWithAck("sync_game_state", { roomCode: code });
      const syncOther = other.client.timeout(30000).emitWithAck("sync_game_state", { roomCode: code });
      // O MESMO usuário, por outras conexões, pede mais sincronizações: a cota de recuperação é 2 (a própria + uma);
      // a terceira é recusada na hora, mesmo com a fila da sala quase vazia.
      const syncSecond = extras[0].client.timeout(30000).emitWithAck("sync_game_state", { roomCode: code });
      await sleep(300);
      const syncDuplicate = extras[1].client.timeout(30000).emitWithAck("sync_game_state", { roomCode: code });
      // O adversário joga normalmente (a sua cota é a dele).
      const reply = trucoCall(team, other);
      const duplicate = await Promise.race([syncDuplicate, sleep(2000).then(() => null)]);
      // O que o fluxo deixou de fora: a cota do usuário (3 ações, a jogada em andamento é uma delas).
      const early = await Promise.all(flood.map(item => Promise.race([item, sleep(1500).then(() => null)])));
      const refused = early.filter((result): result is Record<string, unknown> => !!result && (result as { code?: string }).code === "room_busy");
      expect(refused.length).toBeGreaterThanOrEqual(36);
      expect(refused.every(result => result.scope === "user")).toBe(true);
      expect(duplicate).toMatchObject({ code: "room_busy", scope: "user" });
      // O adversário NÃO foi recusado: a ação dele está na fila (ou já respondeu sem o aviso de fila).
      const replyNow = await Promise.race([reply, sleep(300).then(() => "pendente" as const)]);
      if (replyNow !== "pendente") expect((replyNow as { code?: string }).code).not.toBe("room_busy");
      // Solta o banco: a jogada, as ações admitidas e as sincronizações terminam.
      hold.release("ok");
      expect(await first).toEqual({ ok: true });
      const resultsOwn = await syncOwn;
      const resultsOther = await syncOther;
      expect((await syncSecond as { code?: string }).code).not.toBe("room_busy");
      expect((resultsOwn as { code?: string }).code).not.toBe("room_busy");
      expect((resultsOther as { code?: string }).code).not.toBe("room_busy");
      expect((await reply as { code?: string }).code).not.toBe("room_busy");
      await Promise.all(flood);
      await waitFor(() => roomLockStats(code) === null, 10000, "a fila esvaziar");
      // A cota voltou: o mesmo usuário age de novo, e a mesa não ficou presa.
      expect(roomLockOwnerPending(code, actor.userId)).toEqual({ action: 0, recovery: 0 });
      const again = await trucoCall(team, actor);
      expect((again as { code?: string }).code).not.toBe("room_busy");
      for (const player of players) expect(player.client.connected).toBe(true);
    });
  });

  it("P2-23-26: dois usuários diferentes têm cotas independentes: cada um enfileira as suas 3 ações, e a quarta de cada um é recusada", async () => {
    const { code, actor, other, team } = await open(KINDS[0]);
    const hold = holdWrite(code, id => id.startsWith("play_card:"));
    const first = playCard(team, actor);
    await hold.arrived;
    const results: Array<Promise<Record<string, unknown>>> = [];
    for (let count = 0; count < 4; count++) results.push(trucoCall(team, actor));
    for (let count = 0; count < 4; count++) results.push(trucoCall(team, other));
    await sleep(500);
    const early = await Promise.all(results.map(item => Promise.race([item, sleep(500).then(() => null)])));
    const busy = early.filter(result => (result as { code?: string } | null)?.code === "room_busy");
    // A jogada em andamento é uma das 3 do ator: lhe restam 2; o adversário tem as 3 dele. Entram 2 + 3 = 5 de 8.
    expect(busy).toHaveLength(3);
    expect(busy.every(result => (result as { scope?: string }).scope === "user")).toBe(true);
    hold.release("ok");
    expect(await first).toEqual({ ok: true });
    await Promise.all(results);
    await waitFor(() => roomLockStats(code) === null, 10000, "a fila esvaziar");
  });

  it("P2-23-26: a cota é liberada quando a ação admitida é CANCELADA (o socket saiu da mesa) ou termina em erro", async () => {
    const { code, actor, team } = await open(KINDS[0]);
    const hold = holdWrite(code, id => id.startsWith("play_card:"));
    const first = playCard(team, actor);
    await hold.arrived;
    const extra = await connectAs(actor.userId, actor.userName);
    __socketToRoom.set(extra.client.id!, code);
    const queued = [trucoCall(team, extra), trucoCall(team, extra)];
    await sleep(300);
    expect(roomLockOwnerPending(code, actor.userId).action).toBe(3);
    // A conexão extra sai da mesa enquanto as suas ações esperam: elas são canceladas ao chegar a vez.
    __socketToRoom.set(extra.client.id!, "OUTRA");
    hold.release("ok");
    expect(await first).toEqual({ ok: true });
    const results = await Promise.all(queued);
    for (const result of results) expect(result).toEqual({ error: "A mesa mudou antes desta ação; ela foi cancelada" });
    await waitFor(() => roomLockStats(code) === null, 10000, "a fila esvaziar");
    expect(roomLockOwnerPending(code, actor.userId)).toEqual({ action: 0, recovery: 0 });
  });

  it("P2-23-26: reconnect_game e sincronização de quem NÃO é o fluxo funcionam com a fila saturada pelo outro usuário", async () => {
    const { code, actor, other, team } = await open(KINDS[0]);
    const hold = holdWrite(code, id => id.startsWith("play_card:"));
    const first = playCard(team, actor);
    await hold.arrived;
    const extras: Player[] = [];
    for (let index = 0; index < 6; index++) {
      const extra = await connectAs(actor.userId, actor.userName);
      __socketToRoom.set(extra.client.id!, code);
      extras.push(extra);
    }
    const flood = extras.flatMap(extra => Array.from({ length: 8 }, () => trucoCall(team, extra)));
    await sleep(400);
    // O adversário sincroniza e reconecta normalmente: a fila da sala não está cheia por causa do fluxo.
    const sync = other.client.timeout(30000).emitWithAck("sync_game_state", { roomCode: code });
    const reconnect = other.client.timeout(30000).emitWithAck("reconnect_game", {});
    await sleep(500);
    const early = await Promise.all([sync, reconnect].map(item => Promise.race([item, sleep(200).then(() => "pendente" as const)])));
    for (const result of early) if (result !== "pendente") expect((result as { code?: string }).code).not.toBe("room_busy");
    hold.release("ok");
    expect(await first).toEqual({ ok: true });
    expect((await sync as { code?: string }).code).not.toBe("room_busy");
    expect(((await reconnect) as { code?: string }).code).not.toBe("room_busy");
    await Promise.all(flood);
  });
});
