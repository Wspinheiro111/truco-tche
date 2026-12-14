/**
 * Correr nas equipes (2×2 e 3×3): qualquer integrante corre a mão a qualquer momento da mão em jogo, na vez dele
 * ou não. A equipe adversária leva `teamFoldPoints` (2 enquanto a chance de Envido está aberta, senão o último
 * Truco aceito). Servidor real (initSocketServer), sockets de verdade e MySQL local.
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco_eq \
 *     pnpm vitest run --no-file-parallelism server/socketEquipesCorrer.mysql.test.ts
 */
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { io as connectClient, type Socket as ClientSocket } from "socket.io-client";
import mysql from "mysql2/promise";
import type { Server } from "socket.io";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { users } from "../drizzle/schema";
import * as db from "./db";
import { __rooms, __teamRooms, initSocketServer } from "./socketServer";
import { mysqlTestUrl } from "./authMysqlTestHarness";

vi.setConfig({ testTimeout: 90_000 });

const TAG = `cr${Date.now()}`.slice(0, 20);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

type Card = { id: string };
type TeamView = {
  myRole: string; turn: string; myHand: Card[]; table: unknown[]; phase: string; roomCode: string;
  score: { A: number; B: number }; teams: Record<string, "A" | "B">; foldPoints?: number; canFold?: boolean;
  trucoLevel: number; team?: "A" | "B";
};
type FoldEvent = { folder: string; folderTeam: "A" | "B"; winnerName: string; reveal: { kind: string }; teamGame?: boolean; roomCode: string };
type Player = {
  client: ClientSocket; userId: number; userName: string; states: TeamView[]; folds: FoldEvent[];
  overs: Array<Record<string, unknown>>; last: () => TeamView;
};

async function waitFor(condition: () => boolean | Promise<boolean>, ms: number, what = "a condição"): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await sleep(50);
  }
  throw new Error(`esperou ${ms} ms por ${what}`);
}

describe.skipIf(!mysqlTestUrl)("Correr nas equipes: MySQL real, sockets de verdade", () => {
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
    const states: TeamView[] = [];
    const folds: FoldEvent[] = [];
    const overs: Array<Record<string, unknown>> = [];
    client.on("game_state", (state: TeamView) => states.push(state));
    client.on("player_folded", (event: FoldEvent) => folds.push(event));
    client.on("game_over", (payload: Record<string, unknown>) => overs.push(payload));
    return { client, userId, userName, states, folds, overs, last: () => states[states.length - 1] };
  }

  async function newPlayer(label: string): Promise<Player> {
    const d = (await db.getDb())!;
    seq += 1;
    const userName = `Jogador ${label}`;
    const [row] = await d.insert(users).values({ openId: `local:${TAG}-${seq}-${label}`, name: userName });
    userIds.push(row.insertId);
    return connectAs(row.insertId, userName);
  }

  type Mode = "2v2" | "3v3";
  const SEATS: Record<Mode, number> = { "2v2": 4, "3v3": 6 };

  /** Mesa de equipes com as mãos sorteadas pelo servidor; espera todos terem as três cartas. */
  async function openTable(mode: Mode) {
    const count = SEATS[mode];
    const host = await newPlayer(`${mode}-1`);
    const created = await host.client.timeout(6000).emitWithAck("create_in_person_table", { mode });
    expect(created?.success).toBe(true);
    const code = created.code as string;
    roomCodes.push(code);
    const players = [host];
    for (let index = 2; index <= count; index++) {
      const joiner = await newPlayer(`${mode}-${index}`);
      expect((await joiner.client.timeout(6000).emitWithAck("join_room", { code, inPersonToken: created.inviteToken }))?.success).toBe(true);
      players.push(joiner);
    }
    await waitFor(() => players.every(player => player.last()?.myHand?.length === 3), 10000, "as mãos");
    const bySeat = (seat: string) => players.find(player => player.last().myRole === seat)!;
    return { code, players, bySeat, turnPlayer: () => bySeat(players[0].last().turn) };
  }

  const action = (player: Player, type: string, extra: Record<string, unknown> = {}) =>
    player.client.timeout(10000).emitWithAck("team_action", { type, ...extra });
  const playCard = (player: Player, index = 0) =>
    player.client.timeout(10000).emitWithAck("team_play_card", { cardId: player.last().myHand[index].id });
  const otherTeam = (team: "A" | "B") => (team === "A" ? "B" : "A");
  const teamOf = (player: Player) => player.last().teams[player.last().myRole];

  /** Espera a pontuação da equipe chegar ao valor (a mão acaba e o placar vem nos estados). */
  const scoreOf = (player: Player, team: "A" | "B") => player.last().score[team];

  it.each(["2v2", "3v3"] as const)("%s: um integrante fora da vez corre antes de qualquer carta: a outra equipe leva 2, sem pontuar de novo", async mode => {
    const { players, turnPlayer } = await openTable(mode);
    const folder = players.find(player => player !== turnPlayer() && teamOf(player) === teamOf(turnPlayer()))!;
    const folderTeam = teamOf(folder);
    expect(folder.last().myRole).not.toBe(turnPlayer().last().myRole);
    // Antes de qualquer carta, todos veem o valor de correr e podem correr.
    for (const player of players) {
      expect(player.last().foldPoints).toBe(2);
      expect(player.last().canFold).toBe(true);
    }
    const ack = await action(folder, "fold");
    expect(ack?.ok).toBe(true);
    await waitFor(() => players.every(player => scoreOf(player, otherTeam(folderTeam)) === 2), 6000, "os 2 pontos da correr");
    expect(players.every(player => scoreOf(player, folderTeam) === 0)).toBe(true);
    await waitFor(() => players.every(player => player.folds.length === 1), 6000, "o aviso de correr");
    const event = players[1].folds[0];
    expect(event.folder).toBe(folder.last().myRole);
    expect(event.folderTeam).toBe(folderTeam);
    expect(event.winnerName).toBe(`Equipe ${otherTeam(folderTeam)}`);
    expect(event.teamGame).toBe(true);
    expect(event.reveal.kind).toBe("deck");
  });

  it.each(["2v2", "3v3"] as const)("%s: depois da primeira carta, correr vale 1", async mode => {
    const { players, turnPlayer } = await openTable(mode);
    const first = turnPlayer();
    expect((await playCard(first))?.ok).toBe(true);
    await waitFor(() => players.every(player => player.last().table.length === 1), 6000, "a primeira carta");
    for (const player of players) expect(player.last().foldPoints).toBe(1);
    const folder = players.find(player => player !== first && teamOf(player) !== teamOf(first))!;
    const folderTeam = teamOf(folder);
    expect((await action(folder, "fold"))?.ok).toBe(true);
    await waitFor(() => players.every(player => scoreOf(player, otherTeam(folderTeam)) === 1), 6000, "o ponto da correr");
  });

  it.each(["2v2", "3v3"] as const)("%s: dois integrantes da mesma equipe correm ao mesmo tempo: a mão pontua uma vez só", async mode => {
    const { players } = await openTable(mode);
    const [first, second] = players.filter(player => teamOf(player) === "A");
    const [one, two] = await Promise.all([action(first, "fold"), action(second, "fold")]);
    const oks = [one, two].filter(ack => ack?.ok);
    const errors = [one, two].filter(ack => ack?.error);
    expect(oks).toHaveLength(1);
    expect(errors).toHaveLength(1);
    await waitFor(() => players.every(player => scoreOf(player, "B") === 2), 6000, "os 2 pontos");
    await sleep(300);
    expect(players.every(player => scoreOf(player, "B") === 2 && scoreOf(player, "A") === 0)).toBe(true);
  });

  it.each(["2v2", "3v3"] as const)("%s: correr atrasado, depois de a mão ter acabado, é recusado e não pontua", async mode => {
    const { players } = await openTable(mode);
    const [first, second] = players.filter(player => teamOf(player) === "B");
    expect((await action(first, "fold"))?.ok).toBe(true);
    await waitFor(() => players.every(player => scoreOf(player, "A") === 2), 6000, "os 2 pontos");
    const late = await action(second, "fold");
    expect(late?.error).toBeTruthy();
    await sleep(200);
    expect(players.every(player => scoreOf(player, "A") === 2 && scoreOf(player, "B") === 0)).toBe(true);
  });

  it.each(["2v2", "3v3"] as const)("%s: a reconexão devolve foldPoints e canFold para quem volta", async mode => {
    const { code, players, turnPlayer } = await openTable(mode);
    const first = turnPlayer();
    expect((await playCard(first))?.ok).toBe(true);
    await waitFor(() => players.every(player => player.last().table.length === 1), 6000, "a primeira carta");
    const back = await connectAs(players[1].userId, players[1].userName);
    const ack = await back.client.timeout(10000).emitWithAck("reconnect_game", {});
    expect(ack?.code).not.toBe("room_busy");
    await waitFor(() => back.states.length > 0, 6000, "o estado de volta");
    expect(back.last().roomCode).toBe(code);
    expect(back.last().foldPoints).toBe(1);
    expect(back.last().canFold).toBe(true);
  });

  it.each(["2v2", "3v3"] as const)("%s: com Truco pendente, o parceiro de quem responde corre (não só quem responde): a outra equipe leva o nível anterior", async mode => {
    const { players, turnPlayer } = await openTable(mode);
    const first = turnPlayer();
    expect((await playCard(first))?.ok).toBe(true);
    await waitFor(() => players.every(player => player.last().table.length === 1), 6000, "a primeira carta");
    const caller = turnPlayer();
    expect((await action(caller, "call_truco"))?.ok).toBe(true);
    await waitFor(() => players.every(player => player.last().phase === "truco_neg"), 6000, "o Truco pendente");
    const responder = turnPlayer();
    const partner = players.find(player => player !== responder && teamOf(player) === teamOf(responder))!;
    // Todos podem correr com o Truco pendente; o pedido sem resposta não conta (vale 1).
    for (const player of players) {
      expect(player.last().canFold).toBe(true);
      expect(player.last().foldPoints).toBe(1);
    }
    const folderTeam = teamOf(partner);
    expect((await action(partner, "fold"))?.ok).toBe(true);
    await waitFor(() => players.every(player => scoreOf(player, otherTeam(folderTeam)) === 1), 6000, "o ponto da correr");
    expect(players.every(player => scoreOf(player, folderTeam) === 0)).toBe(true);
  });

  it.each(["2v2", "3v3"] as const)("%s: com Envido esperando resposta, ninguém corre (recusado, sem ponto); respondido, volta a poder", async mode => {
    const { code, players, turnPlayer } = await openTable(mode);
    // Sem Flor na mesa (as mãos são sorteadas): o Envido fica de pé e espera resposta.
    const room = __teamRooms.get(code)!;
    room.state!.hasFlor = Object.fromEntries(Object.keys(room.state!.hasFlor).map(seat => [seat, false])) as typeof room.state.hasFlor;
    const caller = turnPlayer();
    expect((await action(caller, "call_envido", { action: "real_envido" }))?.ok).toBe(true);
    await waitFor(() => players.every(player => player.last().phase === "envido_neg"), 6000, "o Envido pendente");
    for (const player of players) expect(player.last().canFold).toBe(false);
    const acks = await Promise.all(players.map(player => action(player, "fold")));
    for (const ack of acks) {
      expect(ack?.ok).toBeFalsy();
      expect(String(ack?.error)).toContain("Answer the pending envido or flor before folding");
    }
    await sleep(200);
    expect(players.every(player => scoreOf(player, "A") === 0 && scoreOf(player, "B") === 0)).toBe(true);
    expect(room.state!.phase).toBe("envido_neg");
    // Respondido o Envido (não quero), a mão volta e correr vale de novo.
    expect((await action(turnPlayer(), "refuse_envido"))?.ok).toBe(true);
    await waitFor(() => players.every(player => player.last().phase === "playing" && player.last().canFold === true), 6000, "a mão de volta");
  });

  // ── P2-059-03 (GPT, rodada de encerramento): em equipes "Não quero" paga o mesmo que o Correr ───────────────────────
  // A tela de quem responde ao Truco só mostra Quero / aumento / Não quero (o valor do Não quero é o foldPoints); os
  // outros veem Correr. O servidor ainda aceita o Correr de quem responde (qualquer integrante pode correr) e ele paga
  // o mesmo que o Não quero. Alteração pontual da recusa histórica: o primeiro Truco antes da primeira carta, com o
  // Envido aberto, passa de 1 para 2.
  /** Mesa com um Truco (ou Retruco) esperando resposta; devolve quem pediu, quem responde e o parceiro de quem responde. */
  async function pendingTruco(mode: Mode, opts: { afterFirstCard?: boolean; retruco?: boolean } = {}) {
    const table = await openTable(mode);
    const { players, turnPlayer } = table;
    if (opts.afterFirstCard) {
      expect((await playCard(turnPlayer()))?.ok).toBe(true);
      await waitFor(() => players.every(player => player.last().table.length === 1), 6000, "a primeira carta");
    }
    const caller = turnPlayer();
    expect((await action(caller, "call_truco"))?.ok).toBe(true);
    await waitFor(() => players.every(player => player.last().phase === "truco_neg"), 6000, "o Truco pendente");
    let asker = caller;
    let responder = turnPlayer();
    if (opts.retruco) {
      expect((await action(responder, "raise_truco"))?.ok).toBe(true);
      await waitFor(() => players.every(player => player.last().trucoLevel === 3 && player.last().phase === "truco_neg"), 6000, "o Retruco pendente");
      asker = responder;
      responder = turnPlayer();
    }
    const askerTeam = teamOf(asker);
    const responderTeam = teamOf(responder);
    expect(askerTeam).not.toBe(responderTeam);
    const partner = players.find(player => player !== responder && teamOf(player) === responderTeam)!;
    return { ...table, asker, responder, partner, askerTeam, responderTeam };
  }

  const refuseVersusFold = [
    { name: "antes da primeira carta, Envido aberto", opts: {}, points: 2 },
    { name: "depois da primeira carta", opts: { afterFirstCard: true }, points: 1 },
    { name: "Retruco pendente antes da primeira carta", opts: { retruco: true }, points: 2 },
  ];
  for (const scenario of refuseVersusFold) {
    for (const [type, who] of [["refuse_truco", "responder"], ["fold", "responder"], ["fold", "partner"]] as const) {
      const label = type === "fold" ? `Correr de ${who === "partner" ? "um parceiro de quem responde" : "quem responde"}` : "Não quero de quem responde";
      it.each(["2v2", "3v3"] as const)(`%s, ${scenario.name}: ${label} dá ${scenario.points} à equipe que pediu`, async mode => {
        const t = await pendingTruco(mode, scenario.opts);
        // A tela mostra um só valor (foldPoints): no Não quero de quem responde e no Correr dos outros.
        for (const player of t.players) {
          expect(player.last().canFold).toBe(true);
          expect(player.last().foldPoints).toBe(scenario.points);
        }
        const actor = t[who];
        expect((await action(actor, type))?.ok).toBe(true);
        await waitFor(() => t.players.every(player => scoreOf(player, t.askerTeam) === scenario.points), 6000, `os ${scenario.points} pontos`);
        await sleep(200);
        expect(t.players.every(player => scoreOf(player, t.responderTeam) === 0 && scoreOf(player, t.askerTeam) === scenario.points)).toBe(true);
      });
    }
  }

  // ── P3-059-05: concorrência entre equipes opostas, privacidade da revelação e reconexão durante a pausa ────────────
  it.each(["2v2", "3v3"] as const)("%s: equipes opostas correm ao mesmo tempo: uma só vale, o placar anda uma vez", async mode => {
    const { players } = await openTable(mode);
    const teamA = players.find(player => teamOf(player) === "A")!;
    const teamB = players.find(player => teamOf(player) === "B")!;
    const acks = await Promise.all([action(teamA, "fold"), action(teamB, "fold")]);
    expect(acks.filter(ack => ack?.ok)).toHaveLength(1);
    expect(acks.filter(ack => ack?.error)).toHaveLength(1);
    await waitFor(() => players.every(player => scoreOf(player, "A") + scoreOf(player, "B") === 2), 6000, "os 2 pontos");
    await sleep(300);
    expect(players.every(player => scoreOf(player, "A") + scoreOf(player, "B") === 2)).toBe(true);
    // O mesmo placar em todas as telas: ninguém vê pontos dos dois lados.
    const first = players[0].last().score;
    expect(players.every(player => player.last().score.A === first.A && player.last().score.B === first.B)).toBe(true);
    expect(first.A === 0 || first.B === 0).toBe(true);
    await waitFor(() => players.every(player => player.folds.length === 1), 6000, "um único aviso de correr");
    await sleep(200);
    expect(players.every(player => player.folds.length === 1)).toBe(true);
  });

  it.each(["2v2", "3v3"] as const)("%s: a revelação ao correr, depois do Envido resolvido, não leva carta de ninguém além do que a mão já tornou público", async mode => {
    const { code, players, turnPlayer } = await openTable(mode);
    // Sem Flor na mesa (as mãos são sorteadas): o Envido é aceito e resolvido antes de correr.
    const room = __teamRooms.get(code)!;
    room.state!.hasFlor = Object.fromEntries(Object.keys(room.state!.hasFlor).map(seat => [seat, false])) as typeof room.state.hasFlor;
    const handsBefore = new Map(players.map(player => [player.last().myRole, player.last().myHand.map(card => card.id)]));
    const caller = turnPlayer();
    expect((await action(caller, "call_envido", { action: "envido" }))?.ok).toBe(true);
    await waitFor(() => players.every(player => player.last().phase === "envido_neg"), 6000, "o Envido pendente");
    const responder = turnPlayer();
    expect((await action(responder, "accept_envido"))?.ok).toBe(true);
    await waitFor(() => players.every(player => player.last().phase === "playing"), 6000, "o Envido resolvido");
    // Quem corre é um parceiro de quem aceitou o Envido (o "desistente é o companheiro"). O Envido já está resolvido: vale 1.
    const folder = players.find(player => player !== responder && teamOf(player) === teamOf(responder))!;
    const before = players[0].last().score;
    expect((await action(folder, "fold"))?.ok).toBe(true);
    await waitFor(() => players.every(player => player.folds.length === 1), 6000, "o aviso de correr");
    const folderTeam = teamOf(folder);
    const winnerTeam = otherTeam(folderTeam);
    await waitFor(() => players.every(player => scoreOf(player, winnerTeam) > before[winnerTeam]), 6000, "o ponto da correr");
    for (const receiver of players) {
      const event = receiver.folds[0];
      expect(event.folder).toBe(folder.last().myRole);
      const json = JSON.stringify(event);
      // Nenhuma carta de quem não é o desistente aparece na revelação, para nenhum destinatário.
      for (const [seat, ids] of handsBefore) {
        if (seat === folder.last().myRole) continue;
        for (const id of ids) expect(json.includes(`"${id}"`)).toBe(false);
      }
      // Do desistente, só o que o showdown já tinha tornado público; sem showdown, o maço virado.
      expect(["deck", "envido", "flor"]).toContain(event.reveal.kind);
      if (event.reveal.kind === "deck") for (const id of handsBefore.get(folder.last().myRole)!) expect(json.includes(`"${id}"`)).toBe(false);
    }
  });

  it.each(["2v2", "3v3"] as const)("%s: quem se reconecta durante a pausa depois de correr vê o placar certo, sem Correr, e a próxima mão chega", async mode => {
    const { code, players } = await openTable(mode);
    const folder = players.find(player => teamOf(player) === "A")!;
    expect((await action(folder, "fold"))?.ok).toBe(true);
    await waitFor(() => players.every(player => scoreOf(player, "B") === 2), 6000, "os 2 pontos");
    const back = await connectAs(players[1].userId, players[1].userName);
    const ack = await back.client.timeout(10000).emitWithAck("reconnect_game", {});
    expect(ack?.code).not.toBe("room_busy");
    await waitFor(() => back.states.length > 0, 6000, "o estado de volta");
    expect(back.last().roomCode).toBe(code);
    expect(back.last().score).toEqual({ A: 0, B: 2 });
    // Durante a pausa (mão encerrada) não há Correr; depois que a próxima mão é dada, volta, com o placar mantido.
    if (back.last().phase !== "playing") expect(back.last().canFold).toBe(false);
    await waitFor(() => back.last().phase === "playing" && back.last().myHand.length === 3, 10000, "a próxima mão");
    expect(back.last().canFold).toBe(true);
    expect(back.last().score).toEqual({ A: 0, B: 2 });
  });

  it.each(["2v2", "3v3"] as const)("%s: correr que leva a outra equipe aos 24 encerra a partida", async mode => {
    const { code, players, bySeat } = await openTable(mode);
    const folder = bySeat("p1");
    const folderTeam = teamOf(folder);
    const winnerTeam = otherTeam(folderTeam);
    // Placar perto da meta na memória da sala (mesmo truque dos outros testes de equipes): 23 para quem vai ganhar.
    const room = __teamRooms.get(code)!;
    room.state!.score = { ...room.state!.score, [winnerTeam]: 23 };
    expect((await action(folder, "fold"))?.ok).toBe(true);
    await waitFor(() => players.every(player => player.overs.length > 0 || player.last().phase === "game_over"), 8000, "o fim da partida");
    expect(room.state!.phase).toBe("game_over");
    expect(room.state!.winner).toBe(winnerTeam);
    expect(room.state!.score[winnerTeam]).toBe(25);
    expect(players[0].overs[0]).toMatchObject({ winner: winnerTeam, teamGame: true });
  });
});
