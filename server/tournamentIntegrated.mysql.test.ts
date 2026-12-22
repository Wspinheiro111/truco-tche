/**
 * Torneio online: concorrência integrada, com Socket.IO real e MySQL real (rodada 3 do PR #91).
 * Usa os handlers de verdade (create_tournament, join_tournament, start_tournament, update_tournament,
 * leave_tournament, cancel_tournament, join_room) e as funções do servidor; nada de SQL copiado.
 *
 * Para as corridas, uma segunda conexão segura a trava da linha do torneio enquanto as duas operações são
 * disparadas: as duas ficam de fato esperando a mesma trava e o InnoDB decide a ordem ao soltar.
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco NODE_EXTRA_CA_CERTS=<ca> \
 *     pnpm vitest run --no-file-parallelism server/tournamentIntegrated.mysql.test.ts
 */
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { io as connectClient, type Socket as ClientSocket } from "socket.io-client";
import mysql from "mysql2/promise";
import type { Server } from "socket.io";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as serverA from "./socketServer";
import { mysqlTestUrl } from "./authMysqlTestHarness";

vi.setConfig({ testTimeout: 120_000 });

const TAG = `ti-${Date.now()}`.slice(0, 18);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
type Player = { client: ClientSocket; userId: number; userName: string };
const ack = (p: Player, event: string, data: unknown = {}) => p.client.timeout(10_000).emitWithAck(event, data);

describe.skipIf(!mysqlTestUrl)("torneio: concorrência integrada (Socket.IO + MySQL reais)", () => {
  let conn: mysql.Connection;
  let locker: mysql.Connection;
  let http: HttpServer;
  let io: Server;
  let url = "";
  const userIds: number[] = [];
  const tournamentIds: number[] = [];
  const clients: ClientSocket[] = [];
  const saved = { VITEST: process.env.VITEST, NODE_ENV: process.env.NODE_ENV, DATABASE_URL: process.env.DATABASE_URL };
  let seq = 0;
  let serverAStartedAt = 0;

  beforeAll(async () => {
    delete process.env.VITEST;
    process.env.NODE_ENV = "development";
    process.env.DATABASE_URL = mysqlTestUrl;
    conn = await mysql.createConnection(mysqlTestUrl!);
    locker = await mysql.createConnection(mysqlTestUrl!);
    http = createServer();
    io = serverA.initSocketServer(http);
    serverAStartedAt = Date.now();
    await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await conn.query("DROP TRIGGER IF EXISTS ti_falha_sala");
    for (const client of clients) client.close();
    io.close();
    await new Promise(resolve => http.close(resolve));
    const codes: string[] = [];
    for (const id of tournamentIds) {
      const [rows] = (await conn.query("SELECT code FROM onlineRooms WHERE tournamentId = ?", [id])) as any;
      codes.push(...rows.map((r: any) => r.code));
    }
    for (const code of codes) {
      serverA.__rooms.delete(code);
      await conn.execute("DELETE FROM activeOnlineGames WHERE roomCode = ?", [code]);
      await conn.execute("DELETE FROM onlineMatches WHERE roomCode = ?", [code]);
      await conn.execute("DELETE FROM onlineRooms WHERE code = ?", [code]);
    }
    for (const id of tournamentIds) {
      await conn.execute("DELETE FROM onlineTournamentPlayers WHERE tournamentId = ?", [id]);
      await conn.execute("DELETE FROM onlineTournaments WHERE id = ?", [id]);
    }
    if (userIds.length) {
      const marks = userIds.map(() => "?").join(",");
      await conn.query(`DELETE FROM friendGameInvites WHERE 1=0`).catch(() => {});
      await conn.query(`DELETE FROM users WHERE id IN (${marks})`, userIds);
    }
    await conn.end();
    await locker.end();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });

  async function newPlayer(label: string): Promise<Player> {
    seq += 1;
    const userName = `Jogador ${label}`;
    const [res] = await conn.execute("INSERT INTO users (openId, name) VALUES (?, ?)", [`local:${TAG}-${seq}-${label}`, userName]);
    const userId = (res as mysql.ResultSetHeader).insertId;
    userIds.push(userId);
    const client = connectClient(url, { path: "/api/socketio", transports: ["websocket"], forceNew: true, reconnection: false });
    clients.push(client);
    await new Promise<void>(resolve => client.on("connect", () => resolve()));
    const auth = await client.timeout(10_000).emitWithAck("auth", { userId, userName });
    expect(auth?.success).toBe(true);
    return { client, userId, userName };
  }

  /** Cria um torneio pelo handler real e inscreve os demais pelo handler real. */
  async function newTournament(players: Player[], opts: { maxPlayers: number; scheduledStartAt?: Date | null; autoStart?: boolean }) {
    const created = await ack(players[0], "create_tournament", {
      name: `Torneio ${TAG}`, maxPlayers: opts.maxPlayers,
      scheduledStartAt: opts.scheduledStartAt ? opts.scheduledStartAt.toISOString() : undefined, autoStart: opts.autoStart,
    });
    expect(created?.tournamentId, JSON.stringify(created)).toBeGreaterThan(0);
    const id = created.tournamentId as number;
    tournamentIds.push(id);
    for (const p of players.slice(1)) expect((await ack(p, "join_tournament", { tournamentId: id }))?.ok).toBe(true);
    return id;
  }

  /** Segura a trava do torneio em outra conexão, dispara as operações, espera todas enfileirarem e solta. */
  async function raceUnderLock<T extends unknown[]>(tournamentId: number, ops: { [K in keyof T]: () => Promise<T[K]> }): Promise<T> {
    await locker.query("START TRANSACTION");
    await locker.query("SELECT id FROM onlineTournaments WHERE id = ? FOR UPDATE", [tournamentId]);
    const running = ops.map(op => op());
    await sleep(500);
    await locker.query("COMMIT");
    return (await Promise.all(running)) as T;
  }

  const row = async (id: number) => {
    const [[t]] = (await conn.query("SELECT status, maxPlayers, scheduledStartAt, bracketData FROM onlineTournaments WHERE id = ?", [id])) as any;
    const [players] = (await conn.query("SELECT userId FROM onlineTournamentPlayers WHERE tournamentId = ?", [id])) as any;
    const [rooms] = (await conn.query("SELECT code, status, guestId FROM onlineRooms WHERE tournamentId = ?", [id])) as any;
    return { ...t, bracket: t.bracketData ? JSON.parse(t.bracketData) : null, playerIds: players.map((p: any) => p.userId) as number[], rooms: rooms as any[] };
  };
  /** Chave gravada e tabelas têm de contar a mesma história. */
  async function expectConsistent(id: number) {
    const t = await row(id);
    if (t.status === "active") {
      const inBracket = t.bracket.rounds[0].flatMap((m: any) => [m.p1UserId, m.p2UserId]).filter((x: number | null) => x !== null).sort();
      expect(inBracket).toEqual([...t.playerIds].sort());
      const playable = t.bracket.rounds[0].filter((m: any) => m.p2UserId !== null).length;
      expect(t.rooms).toHaveLength(playable);
    } else {
      expect(t.rooms).toHaveLength(0);
      expect(t.bracket?.rounds).toBeUndefined();
    }
    return t;
  }
  const ageRooms = (id: number, minutes: number) => conn.execute("UPDATE onlineRooms SET createdAt = DATE_SUB(NOW(), INTERVAL ? MINUTE) WHERE tournamentId = ?", [minutes, id]);

  it("temporizador antigo × edição do horário: nunca cancela um torneio que acabou de ser reagendado", async () => {
    for (let i = 0; i < 4; i += 1) {
      const [a, b] = [await newPlayer(`T${i}a`), await newPlayer(`T${i}b`)];
      const id = await newTournament([a, b], { maxPlayers: 4 });
      await conn.execute("UPDATE onlineTournaments SET scheduledStartAt = DATE_SUB(NOW(), INTERVAL 40 MINUTE) WHERE id = ?", [id]); // prazo vencido
      const future = new Date(Date.now() + 3 * 3600_000).toISOString();
      const [timer, edit] = await raceUnderLock(id, [
        () => serverA.cancelExpiredRegistration(io, id),
        () => ack(a, "update_tournament", { tournamentId: id, scheduledStartAt: future }),
      ] as const) as [string, any];
      const t = await row(id);
      if (edit.ok) { expect(t.status).toBe("registering"); expect(timer).not.toBe("cancelled"); }
      else { expect(t.status).toBe("cancelled"); expect(timer).toBe("cancelled"); }
    }
  });

  it("temporizador sem prazo vencido não cancela, e com prazo vencido cancela", async () => {
    const [a, b] = [await newPlayer("Pz1"), await newPlayer("Pz2")];
    const idFuturo = await newTournament([a, b], { maxPlayers: 4, scheduledStartAt: new Date(Date.now() + 2 * 86400_000) });
    expect(await serverA.cancelExpiredRegistration(io, idFuturo)).toBe("not_due");
    expect((await row(idFuturo)).status).toBe("registering");
    await conn.execute("UPDATE onlineTournaments SET scheduledStartAt = DATE_SUB(NOW(), INTERVAL 31 MINUTE) WHERE id = ?", [idFuturo]);
    expect(await serverA.cancelExpiredRegistration(io, idFuturo)).toBe("cancelled");
    expect(await serverA.cancelExpiredRegistration(io, idFuturo)).toBe("gone");
  });

  it("editar nome/prêmio sem horário NÃO reinicia a janela: aos 25 min ainda vale, aos 31 min da criação cancela", async () => {
    const [a, b] = [await newPlayer("Jn1"), await newPlayer("Jn2")];
    const id = await newTournament([a, b], { maxPlayers: 4 });
    await conn.execute("UPDATE onlineTournaments SET createdAt = DATE_SUB(NOW(), INTERVAL 25 MINUTE) WHERE id = ?", [id]);
    expect((await ack(a, "update_tournament", { tournamentId: id, name: "Novo nome", prize: "Outro prêmio" })).ok).toBe(true);
    expect(await serverA.cancelExpiredRegistration(io, id)).toBe("not_due");
    expect((await row(id)).status).toBe("registering");
    // 6 minutos depois (31 min desde a criação): a edição não deslocou o prazo.
    await conn.execute("UPDATE onlineTournaments SET createdAt = DATE_SUB(NOW(), INTERVAL 31 MINUTE) WHERE id = ?", [id]);
    expect((await ack(a, "update_tournament", { tournamentId: id, name: "Mais uma edição" })).ok).toBe(true);
    // A edição re-arma o temporizador com atraso 0 (prazo já vencido): ele pode cancelar antes desta chamada direta.
    // Quem chegar primeiro cancela ("cancelled"); a outra encontra o torneio já cancelado ("gone"). Nunca dois cancelamentos.
    expect(["cancelled", "gone"]).toContain(await serverA.cancelExpiredRegistration(io, id));
    expect((await row(id)).status).toBe("cancelled");
  });

  it("recuperação após reinício: a varredura cancela só o que venceu, sem depender de temporizador em memória", async () => {
    const [a, b] = [await newPlayer("Vr1"), await newPlayer("Vr2")];
    const vencido = await newTournament([a, b], { maxPlayers: 4 });
    const recente = await newTournament([a, b], { maxPlayers: 4 });
    const marcadoFuturo = await newTournament([a, b], { maxPlayers: 4, scheduledStartAt: new Date(Date.now() + 2 * 86400_000), autoStart: true });
    const ativo = await newTournament([a, b], { maxPlayers: 4 });
    await conn.execute("UPDATE onlineTournaments SET createdAt = DATE_SUB(NOW(), INTERVAL 40 MINUTE) WHERE id = ?", [vencido]);
    await conn.execute("UPDATE onlineTournaments SET createdAt = DATE_SUB(NOW(), INTERVAL 5 DAY) WHERE id = ?", [marcadoFuturo]); // criado há dias, horário no futuro
    await conn.execute("UPDATE onlineTournaments SET createdAt = DATE_SUB(NOW(), INTERVAL 40 MINUTE), status = 'active' WHERE id = ?", [ativo]);
    // Simula o processo novo: nenhum temporizador em memória para estes torneios (a varredura decide só pelo banco).
    const cancelled = await serverA.sweepExpiredRegistrations(io);
    expect(cancelled).toBeGreaterThanOrEqual(1);
    expect((await row(vencido)).status).toBe("cancelled");
    expect((await row(recente)).status).toBe("registering");
    expect((await row(marcadoFuturo)).status).toBe("registering");
    expect((await row(ativo)).status).toBe("active");
    // Repetir é inofensivo: nada mais vence, nada é cancelado de novo.
    expect(await serverA.sweepExpiredRegistrations(io)).toBe(0);
  });

  it("duas varreduras ao mesmo tempo sobre um torneio vencido e ainda aberto: cancela exatamente uma vez", async () => {
    const [a, b] = [await newPlayer("Cc1"), await newPlayer("Cc2")];
    await serverA.sweepExpiredRegistrations(io); // limpa sobras de execuções anteriores: só o nosso fica vencido
    const alvo = await newTournament([a, b], { maxPlayers: 4 });
    await conn.execute("UPDATE onlineTournaments SET createdAt = DATE_SUB(NOW(), INTERVAL 40 MINUTE) WHERE id = ?", [alvo]);
    expect((await row(alvo)).status).toBe("registering"); // ainda aberto quando as duas começam
    let avisos = 0;
    a.client.on("tournament_cancelled", (data: { tournamentId: number }) => { if (data.tournamentId === alvo) avisos += 1; });
    // Barreira: nenhuma das duas cancela antes de as DUAS terem listado o torneio como vencido e ainda aberto.
    let chegaram = 0;
    let liberar!: () => void;
    const aberta = new Promise<void>(resolve => { liberar = resolve; });
    const selecionados: number[][] = [];
    const barreira = async (ids: number[]) => { selecionados.push(ids); chegaram += 1; if (chegaram === 2) liberar(); await aberta; };
    const [x, y] = await Promise.all([
      serverA.sweepExpiredRegistrations(io, Date.now(), { afterSelect: barreira }),
      serverA.sweepExpiredRegistrations(io, Date.now(), { afterSelect: barreira }),
    ]);
    expect(chegaram).toBe(2);
    expect(selecionados.map(ids => ids.includes(alvo))).toEqual([true, true]); // as DUAS listaram o torneio alvo
    await sleep(400);
    expect(x + y).toBe(1);
    expect(avisos).toBe(1);
    expect((await row(alvo)).status).toBe("cancelled");
  });

  it("subida do servidor: a varredura inicial cancela, sozinha, o torneio vencido que nenhum temporizador conhece", async () => {
    const [a, b] = [await newPlayer("Up1"), await newPlayer("Up2")];
    const alvo = await newTournament([a, b], { maxPlayers: 4 });
    await conn.execute("UPDATE onlineTournaments SET createdAt = DATE_SUB(NOW(), INTERVAL 40 MINUTE) WHERE id = ?", [alvo]);
    // O servidor 1 também varre a cada 30 s: espera passar o próximo disparo dele, para só o servidor 2 poder cancelar.
    const paraProximoDisparo = 30_000 - ((Date.now() - serverAStartedAt) % 30_000);
    if (paraProximoDisparo < 4_000) await sleep(paraProximoDisparo + 500);
    const quemAvisou = (servidor: Server, rotulo: string) => {
      const original = servidor.to.bind(servidor);
      vi.spyOn(servidor, "to").mockImplementation(((sala: string) => {
        const alvoSala = original(sala);
        const emitOriginal = alvoSala.emit.bind(alvoSala);
        (alvoSala as any).emit = (evento: string, ...args: any[]) => {
          if (evento === "tournament_cancelled" && args[0]?.tournamentId === alvo) avisosDe.push(rotulo);
          return emitOriginal(evento, ...args);
        };
        return alvoSala;
      }) as any);
    };
    const avisosDe: string[] = [];
    quemAvisou(io, "servidor 1");
    // Um segundo servidor sobe do zero (initSocketServer dispara a varredura na subida, sem ninguém chamá-la).
    const http2 = createServer();
    const io2 = serverA.initSocketServer(http2);
    quemAvisou(io2, "servidor 2");
    try {
      const limite = Date.now() + 10_000;
      while (Date.now() < limite && (await row(alvo)).status === "registering") await sleep(200);
      expect((await row(alvo)).status).toBe("cancelled");
      // Quem cancelou foi a varredura da subida do servidor 2, e só ela.
      expect(avisosDe).toEqual(["servidor 2"]);
    } finally {
      vi.restoreAllMocks();
      io2.close();
      await new Promise(resolve => http2.close(resolve));
    }
  });

  it("W.O. atrasado: a varredura observa a semifinal, ela termina e a final nasce; a final fica intacta", async () => {
    const ps = [await newPlayer("Wo1"), await newPlayer("Wo2"), await newPlayer("Wo3"), await newPlayer("Wo4")];
    const id = await newTournament(ps, { maxPlayers: 4 });
    expect((await ack(ps[0], "start_tournament", { tournamentId: id })).ok).toBe(true);
    const inicio = await row(id);
    const semis = inicio.bracket.rounds[0] as any[];
    expect(semis).toHaveLength(2);
    await conn.execute("UPDATE onlineRooms SET createdAt = DATE_SUB(NOW(), INTERVAL 11 MINUTE) WHERE tournamentId = ?", [id]);
    const { getDb } = await import("./db");
    const { newOnlineResultObligation } = await import("./onlineResults");
    const applier = (serverA as any).tournamentBracketApplier(io);
    // Melhor de 3: a série só termina com 2 vitórias; a 2ª partida nasce em sala nova, lida da chave.
    const liquidar = async (m: any, vencedor: number, perdedor: number) => {
      await liquidarPartida(m.roomCode, vencedor, perdedor);
      const atual = (await row(id)).bracket.rounds[0].find((x: any) => x.matchIndex === m.matchIndex);
      await liquidarPartida(atual.roomCode, vencedor, perdedor);
    };
    const liquidarPartida = async (roomCode: string, vencedor: number, perdedor: number) => {
      const d = (await getDb())!;
      let depois: any;
      await d.transaction(async (tx: any) => {
        const out = await applier(tx, {
          tournamentId: id, roomCode, winnerId: vencedor, winnerName: `Jogador ${vencedor}`, loserId: perdedor,
          obligation: newOnlineResultObligation({ kind: "1v1", winner: "p1", isWalkover: false, startTime: Date.now(), mode: "1v1", tournamentId: id, score: { p1: 18, p2: 7 } }),
        });
        expect(out.kind).toBe("applied");
        depois = out.after;
      });
      await depois?.();
    };
    let observado: { roomCode: string; winnerId: number } | null = null;
    await serverA.sweepTournamentWalkovers(io, Date.now(), {
      // A varredura já escolheu o confronto (sala velha, esperando) e fica suspensa aqui: as duas semifinais terminam
      // e a final nasce, com sala também velha (para provar que não é só o prazo que protege).
      afterObserve: async obs => {
        if (observado) return;
        observado = obs;
        await liquidar(semis[0], semis[0].p1UserId, semis[0].p2UserId);
        await liquidar(semis[1], semis[1].p1UserId, semis[1].p2UserId);
        await conn.execute("UPDATE onlineRooms SET createdAt = DATE_SUB(NOW(), INTERVAL 11 MINUTE) WHERE tournamentId = ? AND status = 'waiting'", [id]);
      },
    });
    expect(observado).not.toBeNull();
    expect(observado!.roomCode).toBe(semis[0].roomCode);
    const depois = await row(id);
    expect(depois.status).toBe("active");
    expect(depois.bracket.currentRound).toBe(1);
    const final = depois.bracket.rounds[1][0];
    expect(final.winnerId).toBeUndefined();
    expect(final.roomCode).toBeTruthy();
    expect(depois.rooms.find((r: any) => r.code === final.roomCode)?.status).toBe("waiting");
    // Chamada direta com a sala antiga: recusada, nada muda.
    const direto = await serverA.applyTournamentWalkover(io, id, semis[0].p1UserId, { expectedRoomCode: semis[0].roomCode, minAgeMs: 600_000 });
    expect(direto).toMatchObject({ error: expect.stringContaining("mudou") });
    expect((await row(id)).bracket.rounds[1][0].winnerId).toBeUndefined();
    // E a decisão certa, sobre a sala atual (final, velha, esperando), continua funcionando.
    const certo = await serverA.applyTournamentWalkover(io, id, final.p1UserId, { expectedRoomCode: final.roomCode, minAgeMs: 600_000 });
    expect("error" in certo, JSON.stringify(certo)).toBe(false);
    expect((await row(id)).status).toBe("completed");
  });

  it("W.O. automático revalida o prazo dentro da transação: sala nova (menos de 10 min) não é decidida", async () => {
    const ps = [await newPlayer("Wp1"), await newPlayer("Wp2")];
    const id = await newTournament(ps, { maxPlayers: 2 });
    expect((await ack(ps[0], "start_tournament", { tournamentId: id })).ok).toBe(true);
    const m = (await row(id)).bracket.rounds[0][0];
    await conn.execute("UPDATE onlineRooms SET createdAt = DATE_SUB(NOW(), INTERVAL 5 MINUTE) WHERE tournamentId = ?", [id]);
    const cedo = await serverA.applyTournamentWalkover(io, id, m.p1UserId, { expectedRoomCode: m.roomCode, minAgeMs: 600_000 });
    expect(cedo).toMatchObject({ error: expect.stringContaining("prazo") });
    expect((await row(id)).status).toBe("active");
    await conn.execute("UPDATE onlineRooms SET createdAt = DATE_SUB(NOW(), INTERVAL 11 MINUTE) WHERE tournamentId = ?", [id]);
    const tarde = await serverA.applyTournamentWalkover(io, id, m.p1UserId, { expectedRoomCode: m.roomCode, minAgeMs: 600_000 });
    expect("error" in tarde, JSON.stringify(tarde)).toBe(false);
  });

  it("edição de horário de torneio automático: passado e menos de 1 min são recusados; horário futuro vale", async () => {
    const [a, b] = [await newPlayer("Ed1"), await newPlayer("Ed2")];
    const id = await newTournament([a, b], { maxPlayers: 4, scheduledStartAt: new Date(Date.now() + 3600_000), autoStart: true });
    expect((await ack(a, "update_tournament", { tournamentId: id, scheduledStartAt: new Date(Date.now() - 3600_000).toISOString() })).error).toContain("futuro");
    expect((await ack(a, "update_tournament", { tournamentId: id, scheduledStartAt: new Date(Date.now() + 10_000).toISOString() })).error).toContain("futuro");
    expect((await ack(a, "update_tournament", { tournamentId: id, scheduledStartAt: null })).error).toContain("horário");
    expect((await ack(a, "update_tournament", { tournamentId: id, name: "Outro nome" })).ok).toBe(true);
    expect((await ack(a, "update_tournament", { tournamentId: id, scheduledStartAt: new Date(Date.now() + 7200_000).toISOString() })).ok).toBe(true);
    expect((await ack(a, "update_tournament", { tournamentId: id, scheduledStartAt: new Date(Date.now() + 20 * 86400_000).toISOString() })).error).toContain("13 dias");
  });

  it("duas edições ao mesmo tempo: ambas aplicam em série e o resultado é uma delas inteira", async () => {
    const [a, b] = [await newPlayer("E21"), await newPlayer("E22")];
    const id = await newTournament([a, b], { maxPlayers: 4 });
    const [r1, r2] = await raceUnderLock(id, [
      () => ack(a, "update_tournament", { tournamentId: id, maxPlayers: 6, name: "Edição A" }),
      () => ack(a, "update_tournament", { tournamentId: id, maxPlayers: 8, name: "Edição B" }),
    ] as const);
    expect(r1.ok && r2.ok).toBe(true);
    const [[t]] = (await conn.query("SELECT name, maxPlayers, totalRounds FROM onlineTournaments WHERE id = ?", [id])) as any;
    expect([["Edição A", 6, 3], ["Edição B", 8, 3]]).toContainEqual([t.name, t.maxPlayers, t.totalRounds]);
  });

  type Pair = { nome: string; players: number; maxPlayers: number; second: (ps: Player[], id: number) => Promise<any> };
  const pairs: Pair[] = [
    { nome: "inscrição × início manual", players: 3, maxPlayers: 4, second: (ps, id) => ack(ps[3], "join_tournament", { tournamentId: id }) },
    { nome: "saída × início manual", players: 4, maxPlayers: 4, second: (ps, id) => ack(ps[3], "leave_tournament", { tournamentId: id }) },
    { nome: "cancelamento × início manual", players: 4, maxPlayers: 4, second: (ps, id) => ack(ps[0], "cancel_tournament", { tournamentId: id }) },
    { nome: "edição × início manual", players: 4, maxPlayers: 4, second: (ps, id) => ack(ps[0], "update_tournament", { tournamentId: id, maxPlayers: 6 }) },
  ];
  for (const pair of pairs) {
    it(`${pair.nome}: um vence, o outro é recusado, e chave, salas e inscritos contam a mesma história`, async () => {
      for (let i = 0; i < 3; i += 1) {
        const ps = [] as Player[];
        for (let k = 0; k < 4; k += 1) ps.push(await newPlayer(`${pair.players}${i}${k}`));
        const id = await newTournament(ps.slice(0, pair.players), { maxPlayers: pair.maxPlayers });
        const [start, other] = await raceUnderLock(id, [
          () => ack(ps[0], "start_tournament", { tournamentId: id }),
          () => pair.second(ps, id),
        ] as const) as [any, any];
        const t = await expectConsistent(id);
        const startOk = Boolean(start.ok);
        const otherOk = Boolean(other.ok);
        expect(startOk && otherOk && pair.nome !== "inscrição × início manual").toBe(false);
        if (startOk) { expect(t.status).toBe("active"); expect(t.playerIds).toHaveLength(4); }
        else expect(t.status === "registering" || t.status === "cancelled").toBe(true);
        if (pair.nome === "inscrição × início manual") {
          // a inscrição sempre entra (havia vaga); o início só vale se a inscrição passou primeiro.
          expect(otherOk).toBe(true);
          expect(t.playerIds).toHaveLength(4);
        }
      }
    });
  }

  it("falha ao criar as salas: o início manual e o automático voltam tudo (status, posições, salas)", async () => {
    const [a, b] = [await newPlayer("Rb1"), await newPlayer("Rb2")];
    const id = await newTournament([a, b], { maxPlayers: 2, scheduledStartAt: new Date(Date.now() + 3600_000), autoStart: true });
    const [seedsBefore] = (await conn.query("SELECT userId, seed FROM onlineTournamentPlayers WHERE tournamentId = ? ORDER BY userId", [id])) as any;
    await conn.query("DROP TRIGGER IF EXISTS ti_falha_sala");
    await conn.query(`CREATE TRIGGER ti_falha_sala BEFORE INSERT ON onlineRooms FOR EACH ROW BEGIN IF NEW.tournamentId = ${id} THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'falha simulada'; END IF; END`);
    try {
      await expect(serverA.startOnlineTournament(io, id, a.userId)).rejects.toThrow();
      await conn.execute("UPDATE onlineTournaments SET scheduledStartAt = DATE_SUB(NOW(), INTERVAL 1 MINUTE) WHERE id = ?", [id]);
      await expect(serverA.startScheduledTournament(io, id)).rejects.toThrow();
    } finally {
      await conn.query("DROP TRIGGER IF EXISTS ti_falha_sala");
    }
    const t = await row(id);
    expect(t.status).toBe("registering");
    expect(t.rooms).toHaveLength(0);
    expect(t.bracket?.rounds).toBeUndefined();
    const [seedsAfter] = (await conn.query("SELECT userId, seed FROM onlineTournamentPlayers WHERE tournamentId = ? ORDER BY userId", [id])) as any;
    expect(seedsAfter).toEqual(seedsBefore);
  });

  /** Torneio de 2 já sorteado pelo handler real; devolve a sala do confronto. */
  async function startedPair(label: string) {
    const [a, b] = [await newPlayer(`${label}a`), await newPlayer(`${label}b`)];
    const id = await newTournament([a, b], { maxPlayers: 2 });
    expect((await ack(a, "start_tournament", { tournamentId: id })).ok).toBe(true);
    const t = await row(id);
    expect(t.rooms).toHaveLength(1);
    const match = t.bracket.rounds[0][0];
    const host = match.p1UserId === a.userId ? a : b;
    const guest = host === a ? b : a;
    return { id, code: t.rooms[0].code as string, host, guest };
  }

  it("W.O. × entrada real do convidado (join_room): exatamente um dos dois vale", async () => {
    for (let i = 0; i < 4; i += 1) {
      const { id, code, guest, host } = await startedPair(`Wj${i}`);
      await ageRooms(id, 11);
      const [join, wo] = await Promise.all([
        ack(guest, "join_room", { code }),
        serverA.applyTournamentWalkover(io, id, host.userId, { expectedRoomCode: code }),
      ]);
      const joined = Boolean(join?.success);
      const walkover = !("error" in wo);
      expect(joined !== walkover, `join=${JSON.stringify(join)} wo=${JSON.stringify(wo)}`).toBe(true);
      const t = await row(id);
      if (joined) {
        expect(t.status).toBe("active");
        expect(t.rooms[0].status).toBe("playing");
        await sleep(1500); // a partida é criada e gravada (activeOnlineGames)
        await serverA.sweepTournamentWalkovers(io); // com a sala em jogo, nunca há W.O.
        expect((await row(id)).status).toBe("active");
        expect(await serverA.applyTournamentWalkover(io, id, host.userId, { expectedRoomCode: code })).toMatchObject({ error: expect.any(String) });
      } else {
        expect(t.status).toBe("completed");
        expect(t.rooms[0].status).toBe("abandoned");
        expect(t.rooms[0].guestId).toBeNull();
      }
    }
  });

  it("W.O. automático, três casos: só o 1º na sala, só o 2º na sala, ninguém", async () => {
    // (a) só o primeiro presente (o 2º nunca entra): passados 10 min, o 1º avança e o torneio fecha.
    {
      const { id, host } = await startedPair("Wc1");
      await ageRooms(id, 11);
      await serverA.sweepTournamentWalkovers(io);
      const t = await row(id);
      expect(t.status).toBe("completed");
      expect(t.bracket.rounds[0][0].winnerId).toBe(host.userId);
    }
    // (b) só o segundo presente (o 1º falta): o 2º entra pelo join_room real, a sala vira 'playing' e
    // NÃO há W.O.; o ausente fica sujeito ao tempo de jogada do jogo (desiste a mão a cada 30 s), então
    // quem avança é o presente, jogando. O 1º NUNCA avança por W.O. nesse caso.
    {
      const { id, code, guest, host } = await startedPair("Wc2");
      await ageRooms(id, 11);
      expect((await ack(guest, "join_room", { code }))?.success).toBe(true);
      await sleep(1500);
      await serverA.sweepTournamentWalkovers(io);
      const t = await row(id);
      expect(t.status).toBe("active");
      expect(t.rooms[0].status).toBe("playing");
      expect(t.bracket.rounds[0][0].winnerId ?? null).toBeNull();
      expect(await serverA.applyTournamentWalkover(io, id, host.userId, { expectedRoomCode: code })).toMatchObject({ error: expect.any(String) });
    }
    // (c) ninguém na sala: a regra é fixa, o 1º sorteado avança (não há quem presente premiar).
    {
      const { id, host } = await startedPair("Wc3");
      await ageRooms(id, 11);
      await serverA.sweepTournamentWalkovers(io);
      expect((await row(id)).bracket.rounds[0][0].winnerId).toBe(host.userId);
    }
  }, 30_000);

  it("limpeza de salas × join_room real: convidado que entrou nunca fica 'abandoned'", async () => {
    for (let i = 0; i < 5; i += 1) {
      const host = await newPlayer(`Lh${i}`);
      const guest = await newPlayer(`Lg${i}`);
      const created = await ack(host, "create_room", { mode: "1v1" });
      expect(created?.success).toBe(true);
      const code = created.code as string;
      tournamentIds.length; // a sala não é de torneio: limpa abaixo
      await conn.execute("UPDATE onlineRooms SET updatedAt = DATE_SUB(NOW(), INTERVAL 30 MINUTE) WHERE code = ?", [code]);
      const [join] = await Promise.all([ack(guest, "join_room", { code }), serverA.closeStaleWaitingRooms(new Date())]);
      const [[r]] = (await conn.query("SELECT status, guestId FROM onlineRooms WHERE code = ?", [code])) as any;
      if (join?.success) { expect(r.status).toBe("playing"); expect(r.guestId).toBe(guest.userId); }
      else { expect(r.status).toBe("abandoned"); expect(r.guestId).toBeNull(); }
      await sleep(1200);
      serverA.__rooms.delete(code);
      await conn.execute("DELETE FROM activeOnlineGames WHERE roomCode = ?", [code]);
      await conn.execute("DELETE FROM onlineMatches WHERE roomCode = ?", [code]);
      await conn.execute("DELETE FROM onlineRooms WHERE code = ?", [code]);
    }
  });

  describe("W.O. manual pelo handler Socket.IO real (rodada 7)", () => {
    async function startedFour(prefix: string) {
      const ps = [] as Player[];
      for (let k = 0; k < 4; k += 1) ps.push(await newPlayer(`${prefix}${k}`));
      const id = await newTournament(ps, { maxPlayers: 4 });
      expect((await ack(ps[0], "start_tournament", { tournamentId: id })).ok).toBe(true);
      return { ps, id, organizer: ps[0], t0: await row(id) };
    }
    const salaDe = async (id: number, userId: number) => {
      const t = await row(id);
      return t.bracket.rounds[t.bracket.currentRound].find((m: any) => !m.winnerId && (m.p1UserId === userId || m.p2UserId === userId));
    };

    it("pedido atrasado sobre a semifinal não decide a final; o pedido novo sobre a sala atual funciona", async () => {
      const { id, organizer, t0 } = await startedFour("Mw");
      const [s0, s1] = t0.bracket.rounds[0];
      // O organizador viu a semifinal 0 (sala antiga) e o pedido atrasou.
      const pedidoAntigo = { tournamentId: id, winnerUserId: s0.p1UserId, expectedRoomCode: s0.roomCode };
      // Entre isso, as duas semifinais terminam (W.O. do mesmo organizador, sala certa) e nasce a final.
      expect((await ack(organizer, "declare_tournament_walkover", pedidoAntigo)).ok).toBe(true);
      expect((await ack(organizer, "declare_tournament_walkover", { tournamentId: id, winnerUserId: s1.p1UserId, expectedRoomCode: s1.roomCode })).ok).toBe(true);
      const final = (await row(id)).bracket.rounds[1][0];
      expect(final.winnerId).toBeUndefined();
      // O pedido antigo chega de novo (duplicado / tela velha): recusado, a final fica intacta.
      const velho = await ack(organizer, "declare_tournament_walkover", pedidoAntigo);
      expect(velho.error).toContain("mudou");
      const dup = await ack(organizer, "declare_tournament_walkover", pedidoAntigo);
      expect(dup.error).toContain("mudou");
      const depois = await row(id);
      expect(depois.status).toBe("active");
      expect(depois.bracket.rounds[1][0].winnerId).toBeUndefined();
      expect(depois.rooms.filter((r: any) => r.code === final.roomCode)[0].status).toBe("waiting");
      // O pedido sobre a sala atual (a final) continua funcionando, sem prazo mínimo.
      const certo = await ack(organizer, "declare_tournament_walkover", { tournamentId: id, winnerUserId: final.p1UserId, expectedRoomCode: final.roomCode });
      expect(certo.ok).toBe(true);
      expect((await row(id)).status).toBe("completed");
    });

    it("sem a sala (ausente, vazia ou de outro tipo) é recusado e nada muda", async () => {
      const { id, organizer, t0 } = await startedFour("Ms");
      const m = t0.bracket.rounds[0][0];
      for (const extra of [{}, { expectedRoomCode: "" }, { expectedRoomCode: "   " }, { expectedRoomCode: 123 }, { expectedRoomCode: null }]) {
        const r = await ack(organizer, "declare_tournament_walkover", { tournamentId: id, winnerUserId: m.p1UserId, ...extra });
        expect(r.error, JSON.stringify(extra)).toContain("sala");
      }
      expect((await salaDe(id, m.p1UserId))?.roomCode).toBe(m.roomCode);
      expect((await row(id)).bracket.rounds[0][0].winnerId).toBeUndefined();
    });

    it("sala de outro confronto da mesma rodada não decide este confronto", async () => {
      const { id, organizer, t0 } = await startedFour("Mx");
      const [s0, s1] = t0.bracket.rounds[0];
      const r = await ack(organizer, "declare_tournament_walkover", { tournamentId: id, winnerUserId: s0.p1UserId, expectedRoomCode: s1.roomCode });
      expect(r.error).toContain("mudou");
      expect((await row(id)).bracket.rounds[0][0].winnerId).toBeUndefined();
    });

    it("quem não é o organizador não declara W.O., mesmo com a sala certa", async () => {
      const { id, ps, t0 } = await startedFour("Mn");
      const m = t0.bracket.rounds[0][0];
      const r = await ack(ps[3], "declare_tournament_walkover", { tournamentId: id, winnerUserId: m.p1UserId, expectedRoomCode: m.roomCode });
      expect(r.error).toContain("organizador");
      expect((await row(id)).bracket.rounds[0][0].winnerId).toBeUndefined();
    });

    it("o aplicador recusa chamada sem a sala (contrato obrigatório)", async () => {
      const { id, t0 } = await startedFour("Mc");
      const m = t0.bracket.rounds[0][0];
      const r = await (serverA.applyTournamentWalkover as any)(io, id, m.p1UserId, {});
      expect(r).toMatchObject({ error: expect.stringContaining("sala") });
      const r2 = await (serverA.applyTournamentWalkover as any)(io, id, m.p1UserId);
      expect(r2).toMatchObject({ error: expect.stringContaining("sala") });
      expect((await row(id)).bracket.rounds[0][0].winnerId).toBeUndefined();
    });
  });

  it("W.O. manual × W.O. automático e dupla tentativa: o confronto avança uma única vez", async () => {
    const ps = [] as Player[];
    for (let k = 0; k < 4; k += 1) ps.push(await newPlayer(`Ww${k}`));
    const id = await newTournament(ps, { maxPlayers: 4 });
    expect((await ack(ps[0], "start_tournament", { tournamentId: id })).ok).toBe(true);
    await ageRooms(id, 11);
    const t0 = await row(id);
    const first = t0.bracket.rounds[0][0];
    const [manual1, manual2, auto] = await Promise.all([
      serverA.applyTournamentWalkover(io, id, first.p1UserId, { expectedRoomCode: first.roomCode }),
      serverA.applyTournamentWalkover(io, id, first.p1UserId, { expectedRoomCode: first.roomCode }),
      serverA.sweepTournamentWalkovers(io),
    ]);
    expect([manual1, manual2].filter(r => !("error" in r)).length).toBeLessThanOrEqual(1);
    void auto;
    const t = await row(id);
    // semifinais decididas uma vez cada; a final tem uma só sala; ninguém avançou duas vezes
    expect(t.bracket.rounds).toHaveLength(2);
    expect(t.bracket.rounds[0].every((m: any) => m.winnerId === m.p1UserId)).toBe(true);
    expect(t.bracket.rounds[1]).toHaveLength(1);
    expect(t.rooms).toHaveLength(3);
    const finalists = [t.bracket.rounds[1][0].p1UserId, t.bracket.rounds[1][0].p2UserId].sort();
    expect(finalists).toEqual(t.bracket.rounds[0].map((m: any) => m.winnerId).sort());
  });

  it("início manual × sorteio automático sobre o mesmo torneio: uma só chave", async () => {
    const ps = [] as Player[];
    for (let k = 0; k < 4; k += 1) ps.push(await newPlayer(`Ma${k}`));
    const id = await newTournament(ps, { maxPlayers: 4, scheduledStartAt: new Date(Date.now() + 3600_000), autoStart: true });
    await conn.execute("UPDATE onlineTournaments SET scheduledStartAt = DATE_SUB(NOW(), INTERVAL 1 MINUTE) WHERE id = ?", [id]);
    const [manual, auto] = await raceUnderLock(id, [
      () => ack(ps[0], "start_tournament", { tournamentId: id }),
      () => serverA.startScheduledTournament(io, id),
    ] as const) as [any, string];
    expect([Boolean(manual.ok), auto === "started"].filter(Boolean)).toHaveLength(1);
    await expectConsistent(id);
  });
});
