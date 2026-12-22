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
  async function makeTournament(opts: { players: number[]; auto: boolean; scheduledAt: Date | null; creator?: number; maxPlayers?: number }) {
    const creator = opts.creator ?? opts.players[0];
    const [res] = await conn.execute(
      "INSERT INTO onlineTournaments (creatorId, name, maxPlayers, status, totalRounds, scheduledStartAt, bracketData) VALUES (?, ?, ?, 'registering', 4, ?, ?)",
      [creator, `Torneio ${TAG}`, opts.maxPlayers ?? 16, opts.scheduledAt, opts.auto ? JSON.stringify({ autoStart: true }) : null],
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
  const closeStale = () => mod.closeStaleWaitingRooms(new Date());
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
    const [sala] = await conn.query("SELECT code FROM onlineRooms WHERE tournamentId = ?", [id]) as any;
    const out = await mod.applyTournamentWalkover(fakeIo, id, ids[0], { expectedRoomCode: sala[0].code });
    expect(out).toMatchObject({ error: expect.stringContaining("já começou") });
  });

  it("W.O. manual de quem não tem confronto em aberto é recusado", async () => {
    const ids = await makeUsers(2);
    const id = await makeTournament({ players: ids, auto: true, scheduledAt: new Date(Date.now() - 60_000) });
    await mod.startScheduledTournament(fakeIo, id);
    const out = await mod.applyTournamentWalkover(fakeIo, id, 999999999, { expectedRoomCode: "XXXX" });
    expect(out).toMatchObject({ error: expect.stringContaining("não tem confronto") });
  });
  it("início manual e sorteio automático ao mesmo tempo: uma só chave, salas da chave gravada", async () => {
    const ids = await makeUsers(4);
    const id = await makeTournament({ players: ids, auto: true, scheduledAt: new Date(Date.now() - 60_000), maxPlayers: 4 });
    const [auto, manual] = await Promise.all([
      mod.startScheduledTournament(fakeIo, id),
      mod.startOnlineTournament(fakeIo, id, ids[0]),
    ]);
    const manualOk = !manual.error;
    expect([auto === "started", manualOk].filter(Boolean)).toHaveLength(1);
    const t = await tournament(id);
    expect(t.status).toBe("active");
    const codes = t.bracket.rounds[0].map((m: any) => m.roomCode).filter(Boolean).sort();
    const [rooms] = (await conn.query("SELECT code FROM onlineRooms WHERE tournamentId = ?", [id])) as any;
    expect(rooms.map((r: any) => r.code).sort()).toEqual(codes);
  });

  it("início manual por quem não é o organizador é recusado", async () => {
    const ids = await makeUsers(2);
    const id = await makeTournament({ players: ids, auto: false, scheduledAt: null, maxPlayers: 2 });
    const out = await mod.startOnlineTournament(fakeIo, id, ids[1]);
    expect(out.error).toContain("organizador");
    expect((await tournament(id)).status).toBe("registering");
  });

  it("três inscrições disputando a última vaga: só uma entra", async () => {
    const ids = await makeUsers(6);
    const id = await makeTournament({ players: ids.slice(0, 3), auto: false, scheduledAt: null, maxPlayers: 4 });
    const results = await Promise.all(ids.slice(3).map((userId, i) =>
      mod.registerTournamentPlayer(id, { userId, userName: `Disputa ${i}` })));
    expect(results.filter(r => !("error" in r))).toHaveLength(1);
    expect(results.filter(r => "error" in r).every(r => (r as any).error === "Torneio lotado")).toBe(true);
    const [[{ n }]] = (await conn.query("SELECT COUNT(*) n FROM onlineTournamentPlayers WHERE tournamentId = ?", [id])) as any;
    expect(Number(n)).toBe(4);
  });

  it("inscrição depois do horário do sorteio automático é recusada, e depois do início também", async () => {
    const ids = await makeUsers(3);
    const id = await makeTournament({ players: ids.slice(0, 2), auto: true, scheduledAt: new Date(Date.now() - 1000) });
    expect(await mod.registerTournamentPlayer(id, { userId: ids[2], userName: "Tarde" })).toMatchObject({ error: expect.stringContaining("encerradas") });
    await mod.startScheduledTournament(fakeIo, id);
    expect(await mod.registerTournamentPlayer(id, { userId: ids[2], userName: "Tarde" })).toMatchObject({ error: "Torneio já iniciado" });
  });

  it("limpeza de salas: só fecha 'waiting' vencida e sem convidado; sala que virou 'playing' fica", async () => {
    const [u1, u2] = await makeUsers(2);
    const mk = async (code: string, status: string, guestId: number | null, minutesOld: number) => {
      await conn.execute(
        "INSERT INTO onlineRooms (code, hostId, hostName, guestId, mode, stakeTier, region, isPrivate, status, updatedAt) VALUES (?, ?, 'h', ?, '1v1', 'amistoso', 'BR', 1, ?, DATE_SUB(NOW(), INTERVAL ? MINUTE))",
        [code, u1, guestId, status, minutesOld]);
    };
    const c = `${TAG}`.slice(-4).toUpperCase();
    await mk(`A${c}1`, "waiting", null, 30);   // vencida sem convidado
    await mk(`A${c}2`, "playing", u2, 30);     // convidado entrou
    await mk(`A${c}3`, "waiting", null, 1);    // recente
    await closeStale();
    const status = async (code: string) => ((await conn.query("SELECT status FROM onlineRooms WHERE code = ?", [code])) as any)[0][0].status;
    expect(await status(`A${c}1`)).toBe("abandoned");
    expect(await status(`A${c}2`)).toBe("playing");
    expect(await status(`A${c}3`)).toBe("waiting");
    await conn.execute("DELETE FROM onlineRooms WHERE code IN (?, ?, ?)", [`A${c}1`, `A${c}2`, `A${c}3`]);
  });

  it("retryOnDeadlock: repete só ER_LOCK_DEADLOCK, no máximo 3 vezes, e devolve o resultado", async () => {
    const dead = () => Object.assign(new Error("Deadlock"), { cause: { errno: 1213 } });
    let n = 0;
    expect(await mod.retryOnDeadlock(async () => { n += 1; if (n < 3) throw dead(); return "ok"; })).toBe("ok");
    expect(n).toBe(3);
    let m = 0;
    await expect(mod.retryOnDeadlock(async () => { m += 1; throw dead(); })).rejects.toThrow("Deadlock");
    expect(m).toBe(3);
    let o = 0;
    await expect(mod.retryOnDeadlock(async () => { o += 1; throw Object.assign(new Error("outro"), { errno: 1062 }); })).rejects.toThrow("outro");
    expect(o).toBe(1);
  });

  it("convidado entrando enquanto a limpeza roda: nunca fica 'abandoned' com convidado", async () => {
    const [u1, u2] = await makeUsers(2);
    for (let i = 0; i < 8; i += 1) {
      const code = `R${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
      await conn.execute(
        "INSERT INTO onlineRooms (code, hostId, hostName, mode, stakeTier, region, isPrivate, status, updatedAt) VALUES (?, ?, 'h', '1v1', 'amistoso', 'BR', 1, 'waiting', DATE_SUB(NOW(), INTERVAL 30 MINUTE))",
        [code, u1]);
      const [, reservation] = await Promise.all([
        closeStale(),
        // A mesma instrução da entrada real, com a mesma repetição em caso de deadlock (ordem de travas cruzada com a limpeza).
        mod.retryOnDeadlock(() => conn.execute("UPDATE onlineRooms SET guestId = ?, guestName = 'g', status = 'playing' WHERE code = ? AND status = 'waiting' AND guestId IS NULL", [u2, code])),
      ]);
      const [[row]] = (await conn.query("SELECT status, guestId FROM onlineRooms WHERE code = ?", [code])) as any;
      if ((reservation as any)[0].affectedRows === 1) expect(row.status).toBe("playing");
      else { expect(row.status).toBe("abandoned"); expect(row.guestId).toBeNull(); }
      await conn.execute("DELETE FROM onlineRooms WHERE code = ?", [code]);
    }
  }, 30_000);
});
