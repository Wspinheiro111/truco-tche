/**
 * Sorteio automático e W.O. automático de torneio online contra um MySQL de verdade.
 * Roda só com MYSQL_IT_DATABASE_URL apontando para um MySQL local; sem isso é pulado.
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco \
 *     pnpm vitest run server/tournamentAuto.mysql.test.ts --no-file-parallelism
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import mysql from "mysql2/promise";

const rawUrl = process.env.MYSQL_IT_DATABASE_URL;
const url = rawUrl && ["127.0.0.1", "localhost"].includes(new URL(rawUrl).hostname) ? rawUrl : undefined;
const TAG = `ta-${Date.now()}`;
const emitted: Array<{ event: string; payload: any }> = [];
const fakeIo: any = {
  to: () => ({ emit: (event: string, payload: any) => { emitted.push({ event, payload }); } }),
  emit: () => {},
  sockets: { sockets: new Map() },
};

describe.skipIf(!url)("torneio automático (MySQL real)", () => {
  let conn: mysql.Connection;
  const userIds: number[] = [];
  const tournamentIds: number[] = [];
  const saved = { VITEST: process.env.VITEST, NODE_ENV: process.env.NODE_ENV, DATABASE_URL: process.env.DATABASE_URL };
  let mod: typeof import("./socketServer");

  async function makeUsers(n: number) {
    const ids: number[] = [];
    for (let i = 0; i < n; i += 1) {
      const [res] = await conn.execute("INSERT INTO users (openId, name) VALUES (?, ?)", [`${TAG}-${userIds.length}`, `Jogador ${i + 1}`]);
      const id = (res as mysql.ResultSetHeader).insertId;
      userIds.push(id); ids.push(id);
    }
    return ids;
  }
  async function makeTournament(opts: { players: number[]; auto: boolean; scheduledAt: Date | null; creator?: number }) {
    const creator = opts.creator ?? opts.players[0];
    const [res] = await conn.execute(
      "INSERT INTO onlineTournaments (creatorId, name, maxPlayers, status, totalRounds, scheduledStartAt, bracketData) VALUES (?, ?, 16, 'registering', 4, ?, ?)",
      [creator, `Torneio ${TAG}`, opts.scheduledAt, opts.auto ? JSON.stringify({ autoStart: true }) : null],
    );
    const id = (res as mysql.ResultSetHeader).insertId;
    tournamentIds.push(id);
    for (const [i, userId] of opts.players.entries()) {
      await conn.execute("INSERT INTO onlineTournamentPlayers (tournamentId, userId, userName, seed) VALUES (?, ?, ?, ?)", [id, userId, `Jogador ${userId}`, i + 1]);
    }
    return id;
  }
  async function tournament(id: number) {
    const [[row]] = (await conn.query("SELECT status, currentRound, bracketData FROM onlineTournaments WHERE id = ?", [id])) as any;
    return { ...row, bracket: row.bracketData ? JSON.parse(row.bracketData) : null };
  }
  async function ageRooms(id: number, minutes: number) {
    await conn.execute("UPDATE onlineRooms SET createdAt = DATE_SUB(NOW(), INTERVAL ? MINUTE) WHERE tournamentId = ?", [minutes, id]);
  }

  beforeAll(async () => {
    delete process.env.VITEST;
    process.env.NODE_ENV = "development";
    process.env.DATABASE_URL = url!;
    conn = await mysql.createConnection(url!);
    mod = await import("./socketServer");
  });

  afterAll(async () => {
    for (const id of tournamentIds) {
      await conn.execute("DELETE FROM onlineRooms WHERE tournamentId = ?", [id]);
      await conn.execute("DELETE FROM onlineTournamentPlayers WHERE tournamentId = ?", [id]);
      await conn.execute("DELETE FROM onlineTournaments WHERE id = ?", [id]);
    }
    for (const id of userIds) await conn.execute("DELETE FROM users WHERE id = ?", [id]);
    await conn.end();
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });

  it("sem a marca de sorteio automático, o horário vencido não inicia nada", async () => {
    const ids = await makeUsers(4);
    const id = await makeTournament({ players: ids, auto: false, scheduledAt: new Date(Date.now() - 60_000) });
    await mod.sweepScheduledTournaments(fakeIo);
    expect((await tournament(id)).status).toBe("registering");
  });

  it("com a marca, antes do horário não inicia", async () => {
    const ids = await makeUsers(4);
    const id = await makeTournament({ players: ids, auto: true, scheduledAt: new Date(Date.now() + 3_600_000) });
    await mod.sweepScheduledTournaments(fakeIo);
    expect((await tournament(id)).status).toBe("registering");
  });

  it("menos de 2 inscritos no horário: cancela", async () => {
    const ids = await makeUsers(1);
    const id = await makeTournament({ players: ids, auto: true, scheduledAt: new Date(Date.now() - 60_000) });
    expect(await mod.startScheduledTournament(fakeIo, id)).toBe("cancelled");
    expect((await tournament(id)).status).toBe("cancelled");
  });

  it("5 inscritos: 3 folgas e 1 confronto; salas só para o confronto; segundo início não faz nada", async () => {
    const ids = await makeUsers(5);
    const id = await makeTournament({ players: ids, auto: true, scheduledAt: new Date(Date.now() - 60_000) });
    const [a, b] = await Promise.all([mod.startScheduledTournament(fakeIo, id), mod.startScheduledTournament(fakeIo, id)]);
    expect([a, b].sort()).toEqual(["skipped", "started"]);
    const t = await tournament(id);
    expect(t.status).toBe("active");
    const round = t.bracket.rounds[0];
    expect(round).toHaveLength(4);
    expect(round.filter((m: any) => m.p2UserId === null)).toHaveLength(3);
    const [rooms] = (await conn.query("SELECT code, status, hostId FROM onlineRooms WHERE tournamentId = ?", [id])) as any;
    expect(rooms).toHaveLength(1);
    expect(rooms[0].status).toBe("waiting");
  });

  it("W.O. automático: depois de 10 min o primeiro sorteado avança, a chave segue e o campeão sai", async () => {
    const ids = await makeUsers(4);
    const id = await makeTournament({ players: ids, auto: true, scheduledAt: new Date(Date.now() - 60_000) });
    expect(await mod.startScheduledTournament(fakeIo, id)).toBe("started");
    // Antes de 10 minutos, nada acontece.
    await mod.sweepTournamentWalkovers(fakeIo);
    expect((await tournament(id)).bracket.rounds).toHaveLength(1);
    await ageRooms(id, 11);
    await mod.sweepTournamentWalkovers(fakeIo);
    let t = await tournament(id);
    expect(t.bracket.rounds).toHaveLength(2);
    expect(t.bracket.rounds[0].every((m: any) => m.winnerId === m.p1UserId)).toBe(true);
    const final = t.bracket.rounds[1][0];
    const [rooms] = (await conn.query("SELECT status FROM onlineRooms WHERE tournamentId = ? AND code = ?", [id, final.roomCode])) as any;
    expect(rooms[0].status).toBe("waiting");
    // A final também espera 10 minutos.
    await mod.sweepTournamentWalkovers(fakeIo);
    expect((await tournament(id)).status).toBe("active");
    await ageRooms(id, 11);
    await mod.sweepTournamentWalkovers(fakeIo);
    t = await tournament(id);
    expect(t.status).toBe("completed");
    expect(emitted.some(e => e.event === "tournament_completed" && e.payload.championId === final.p1UserId)).toBe(true);
  });

  it("sala em andamento nunca perde por W.O.", async () => {
    const ids = await makeUsers(2);
    const id = await makeTournament({ players: ids, auto: true, scheduledAt: new Date(Date.now() - 60_000) });
    await mod.startScheduledTournament(fakeIo, id);
    await conn.execute("UPDATE onlineRooms SET status = 'playing' WHERE tournamentId = ?", [id]);
    await ageRooms(id, 30);
    await mod.sweepTournamentWalkovers(fakeIo);
    expect((await tournament(id)).status).toBe("active");
    const out = await mod.applyTournamentWalkover(fakeIo, id, ids[0]);
    expect(out).toMatchObject({ error: expect.stringContaining("já começou") });
  });

  it("W.O. manual de quem não tem confronto em aberto é recusado", async () => {
    const ids = await makeUsers(2);
    const id = await makeTournament({ players: ids, auto: true, scheduledAt: new Date(Date.now() - 60_000) });
    await mod.startScheduledTournament(fakeIo, id);
    const out = await mod.applyTournamentWalkover(fakeIo, id, 999999999);
    expect(out).toMatchObject({ error: expect.stringContaining("não tem confronto") });
  });
});
