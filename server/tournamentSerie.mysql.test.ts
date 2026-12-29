/**
 * Melhor de 3 por confronto, contra um MySQL de verdade: cria a sala da partida seguinte na mesma transação
 * do resultado, decide a série em 2 vitórias, é idempotente e o W.O. decide a série inteira.
 * Roda só com MYSQL_IT_DATABASE_URL apontando para um MySQL local; sem isso é pulado.
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco \
 *     pnpm vitest run server/tournamentSerie.mysql.test.ts --no-file-parallelism
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import mysql from "mysql2/promise";

const rawUrl = process.env.MYSQL_IT_DATABASE_URL;
const url = rawUrl && ["127.0.0.1", "localhost"].includes(new URL(rawUrl).hostname) ? rawUrl : undefined;
const TAG = `ts-${Date.now()}`;
const emitted: Array<{ event: string; payload: any }> = [];
const fakeIo: any = {
  to: () => ({ emit: (event: string, payload: any) => { emitted.push({ event, payload }); } }),
  emit: () => {},
  sockets: { sockets: new Map() },
};

describe.skipIf(!url)("torneio melhor de 3 (MySQL real)", () => {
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
      await conn.execute("DELETE FROM onlineMatches WHERE tournamentId = ?", [id]);
      await conn.execute("DELETE FROM onlineRooms WHERE tournamentId = ?", [id]);
      await conn.execute("DELETE FROM onlineTournamentPlayers WHERE tournamentId = ?", [id]);
      await conn.execute("DELETE FROM onlineTournaments WHERE id = ?", [id]);
    }
    for (const id of userIds) await conn.execute("DELETE FROM users WHERE id = ?", [id]);
    await conn.end();
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });


  async function settle(id: number, roomCode: string, winnerId: number, loserId: number) {
    const { getDb } = await import("./db");
    const d = (await getDb())!;
    const { newOnlineResultObligation } = await import("./onlineResults");
    const applier = (mod as any).tournamentBracketApplier(fakeIo);
    let out: any;
    let after: any;
    await d.transaction(async (tx: any) => {
      out = await applier(tx, {
        tournamentId: id, roomCode, winnerId, winnerName: `Jogador ${winnerId}`, loserId,
        obligation: newOnlineResultObligation({ kind: "1v1", winner: "p1", isWalkover: false, startTime: Date.now(), mode: "1v1", tournamentId: id, score: { p1: 18, p2: 7 } }),
      });
      after = out.after;
    });
    await after?.();
    return out;
  }
  const rooms = async (id: number) => ((await conn.query("SELECT code, hostId, privateInviteeId, status, tournamentId FROM onlineRooms WHERE tournamentId = ? ORDER BY id", [id])) as any)[0] as any[];

  async function startFour() {
    const ids = await makeUsers(4);
    const id = await makeTournament({ players: ids, auto: false, scheduledAt: null, maxPlayers: 4 });
    const started = await mod.startOnlineTournament(fakeIo, id, ids[0]);
    expect((started as any).error).toBeUndefined();
    const t = await tournament(id);
    return { id, ids, t };
  }

  it("o sorteio cria confrontos melhor de 3 e a sala da 1ª partida", async () => {
    const { t } = await startFour();
    for (const m of t.bracket.rounds[0]) {
      expect(m.bestOf).toBe(3);
      expect(m.games).toEqual([]);
      expect(m.roomCode).toBeTruthy();
    }
  });

  it("1ª partida vencida: nova sala, mesmo anfitrião e convidado; torneio e rodada seguem; repetir não duplica", async () => {
    const { id, t } = await startFour();
    const m = t.bracket.rounds[0][0];
    const before = await rooms(id);
    const out = await settle(id, m.roomCode, m.p1UserId, m.p2UserId);
    expect(out.kind).toBe("applied");
    const after = await tournament(id);
    const nm = after.bracket.rounds[0][0];
    expect(after.status).toBe("active");
    expect(after.bracket.currentRound).toBe(0);
    expect(nm.winnerId).toBeUndefined();
    expect(nm.games).toEqual([{ roomCode: m.roomCode, winnerId: m.p1UserId }]);
    expect(nm.roomCode).toBeTruthy();
    expect(nm.roomCode).not.toBe(m.roomCode);
    const all = await rooms(id);
    expect(all).toHaveLength(before.length + 1);
    const created = all.find(r => r.code === nm.roomCode)!;
    expect(created).toMatchObject({ hostId: m.p1UserId, privateInviteeId: m.p2UserId, status: "waiting", tournamentId: id });
    // Repetição do mesmo resultado: nada muda, nenhuma sala nova.
    const again = await settle(id, m.roomCode, m.p1UserId, m.p2UserId);
    expect(again.kind).toBe("already_applied");
    expect(await rooms(id)).toHaveLength(all.length);
    expect((await tournament(id)).bracket.rounds[0][0].roomCode).toBe(nm.roomCode);
    // Vencedor trocado da mesma partida: inconsistente, nada grava.
    const wrong = await settle(id, m.roomCode, m.p2UserId, m.p1UserId);
    expect(wrong.kind).toBe("inconsistent");
  });

  it("tela da chave: a 1ª partida gravada não encerra o confronto; ele só fecha com a série decidida (ou por W.O.)", async () => {
    const { getTournamentBracket } = await import("./db");
    const { id, t } = await startFour();
    const [m, other] = t.bracket.rounds[0];
    const play = async (roomCode: string, winnerId: number, loserId: number) => {
      await conn.execute(
        "INSERT INTO onlineMatches (roomCode, player1Id, player1Name, player2Id, player2Name, winnerId, scoreP1, scoreP2, mode, tournamentId) VALUES (?, ?, 'p1', ?, 'p2', ?, 18, 7, '1v1', ?)",
        [roomCode, m.p1UserId, m.p2UserId, winnerId, id]);
      await settle(id, roomCode, winnerId, loserId);
    };
    const shown = async (index = 0) => (await getTournamentBracket(id))!.rounds[0][index];
    await play(m.roomCode, m.p1UserId, m.p2UserId);
    const open = await shown();
    expect(open).toMatchObject({ status: "pending", bestOf: 3, games: [{ roomCode: m.roomCode, winnerId: m.p1UserId }] });
    expect(open.winnerId).toBeUndefined(); // sem vencedor, o organizador continua com o W.O. da partida seguinte
    expect(open.roomCode).not.toBe(m.roomCode);
    await play(open.roomCode!, m.p1UserId, m.p2UserId);
    expect(await shown()).toMatchObject({ status: "done", winnerId: m.p1UserId, decisionReason: "played" });
    // Confronto por W.O., sem nenhuma partida gravada: também aparece encerrado.
    expect((await shown(1)).status).toBe("pending");
    await mod.applyTournamentWalkover(fakeIo, id, other.p2UserId, { expectedRoomCode: other.roomCode });
    expect(await shown(1)).toMatchObject({ status: "done", winnerId: other.p2UserId, decisionReason: "walkover", games: [] });
  });

  it("série até o fim: 2 a 0, 2 a 1, rodada fecha só com as duas séries, final também melhor de 3 e W.O. decide o campeão", async () => {
    const { id, t } = await startFour();
    const [m0, m1] = t.bracket.rounds[0];
    // Confronto 0: p1 vence duas seguidas (2 a 0).
    await settle(id, m0.roomCode, m0.p1UserId, m0.p2UserId);
    let cur = (await tournament(id)).bracket.rounds[0][0];
    await settle(id, cur.roomCode, m0.p1UserId, m0.p2UserId);
    cur = (await tournament(id)).bracket.rounds[0][0];
    expect(cur.winnerId).toBe(m0.p1UserId);
    expect((await tournament(id)).bracket.rounds).toHaveLength(1); // a outra série ainda não terminou
    // Confronto 1: p2, p1, p2 (2 a 1 para o segundo).
    await settle(id, m1.roomCode, m1.p2UserId, m1.p1UserId);
    cur = (await tournament(id)).bracket.rounds[0][1];
    await settle(id, cur.roomCode, m1.p1UserId, m1.p2UserId);
    cur = (await tournament(id)).bracket.rounds[0][1];
    expect(cur.winnerId).toBeUndefined();
    await settle(id, cur.roomCode, m1.p2UserId, m1.p1UserId);
    const t2 = await tournament(id);
    expect(t2.bracket.rounds[0][1].winnerId).toBe(m1.p2UserId);
    expect(t2.bracket.rounds[0][1].games.map((g: any) => g.winnerId)).toEqual([m1.p2UserId, m1.p1UserId, m1.p2UserId]);
    // Rodada 2 criada: a final, com bestOf 3 e sala.
    expect(t2.bracket.rounds).toHaveLength(2);
    const final = t2.bracket.rounds[1][0];
    expect(final).toMatchObject({ p1UserId: m0.p1UserId, p2UserId: m1.p2UserId, bestOf: 3, games: [] });
    expect(final.roomCode).toBeTruthy();
    // W.O. na final decide a série inteira e fecha o torneio.
    await ageRooms(id, 11);
    const wo = await mod.applyTournamentWalkover(fakeIo, id, final.p1UserId, { expectedRoomCode: final.roomCode });
    expect("error" in wo, JSON.stringify(wo)).toBe(false);
    expect((await tournament(id)).status).toBe("completed");
  });

  it("W.O. no meio da série (2ª partida): decide o confronto inteiro, mesmo com 0 a 1", async () => {
    const { id, t } = await startFour();
    const m = t.bracket.rounds[0][0];
    await settle(id, m.roomCode, m.p2UserId, m.p1UserId); // p2 vence a 1ª
    const nm = (await tournament(id)).bracket.rounds[0][0];
    await ageRooms(id, 11);
    const wo = await mod.applyTournamentWalkover(fakeIo, id, m.p1UserId, { expectedRoomCode: nm.roomCode }); // p1 (anfitrião) presente, p2 ausente na 2ª
    expect("error" in wo, JSON.stringify(wo)).toBe(false);
    const after = (await tournament(id)).bracket.rounds[0][0];
    expect(after.winnerId).toBe(m.p1UserId);
    expect(nm.roomCode).toBeTruthy();
  });

  it("varredura de W.O. na 2ª partida: sala nova com mais de 10 min dá a série ao 1º sorteado", async () => {
    const { id, t } = await startFour();
    const m = t.bracket.rounds[0][0];
    await settle(id, m.roomCode, m.p2UserId, m.p1UserId);
    await conn.execute("UPDATE onlineRooms SET createdAt = DATE_SUB(NOW(), INTERVAL 5 MINUTE) WHERE tournamentId = ? AND status = 'waiting'", [id]);
    await mod.sweepTournamentWalkovers(fakeIo);
    expect((await tournament(id)).bracket.rounds[0][0].winnerId).toBeUndefined(); // 5 min: ainda não
    await ageRooms(id, 11);
    await mod.sweepTournamentWalkovers(fakeIo);
    expect((await tournament(id)).bracket.rounds[0][0].winnerId).toBe(m.p1UserId);
  });

  it("W.O. atrasado (rodada 2 do GPT): varredura observa a 1ª partida, ela termina e a 2ª sala nasce; a série fica intacta", async () => {
    const { id, t } = await startFour();
    const m = t.bracket.rounds[0][0];
    await ageRooms(id, 11);
    let observada: string | null = null;
    await mod.sweepTournamentWalkovers(fakeIo, Date.now(), {
      afterObserve: async obs => {
        if (observada || obs.tournamentId !== id) return;
        observada = obs.roomCode;
        await settle(id, m.roomCode, m.p1UserId, m.p2UserId); // a 1ª partida termina e a 2ª sala nasce
        await conn.execute("UPDATE onlineRooms SET createdAt = DATE_SUB(NOW(), INTERVAL 11 MINUTE) WHERE tournamentId = ? AND status = 'waiting'", [id]);
      },
    });
    expect(observada).toBe(m.roomCode);
    const nm = (await tournament(id)).bracket.rounds[0][0];
    expect(nm.winnerId).toBeUndefined();
    expect(nm.games).toEqual([{ roomCode: m.roomCode, winnerId: m.p1UserId }]);
    expect(nm.roomCode).toBeTruthy();
    expect(nm.roomCode).not.toBe(m.roomCode);
    expect((await rooms(id)).find(r => r.code === nm.roomCode)?.status).toBe("waiting");
    const direto = await mod.applyTournamentWalkover(fakeIo, id, m.p1UserId, { expectedRoomCode: m.roomCode, minAgeMs: 600_000 });
    expect(direto).toMatchObject({ error: expect.stringContaining("mudou") });
    expect((await tournament(id)).bracket.rounds[0][0].winnerId).toBeUndefined();
  });

  it("W.O. atrasado após avanço de rodada: as duas séries terminam e a final nasce; a final fica intacta", async () => {
    const { id, t } = await startFour();
    const [m0, m1] = t.bracket.rounds[0];
    await ageRooms(id, 11);
    let observada: string | null = null;
    await mod.sweepTournamentWalkovers(fakeIo, Date.now(), {
      afterObserve: async obs => {
        if (observada || obs.tournamentId !== id) return;
        observada = obs.roomCode;
        for (const m of [m0, m1]) {
          await settle(id, m.roomCode, m.p1UserId, m.p2UserId);
          const cur = (await tournament(id)).bracket.rounds[0][m.matchIndex];
          await settle(id, cur.roomCode, m.p1UserId, m.p2UserId); // 2 a 0
        }
        await conn.execute("UPDATE onlineRooms SET createdAt = DATE_SUB(NOW(), INTERVAL 11 MINUTE) WHERE tournamentId = ? AND status = 'waiting'", [id]);
      },
    });
    expect([m0.roomCode, m1.roomCode]).toContain(observada);
    const after = await tournament(id);
    expect(after.bracket.currentRound).toBe(1);
    const final = after.bracket.rounds[1][0];
    expect(final.winnerId).toBeUndefined();
    expect(final.games).toEqual([]);
    expect((await rooms(id)).find(r => r.code === final.roomCode)?.status).toBe("waiting");
    expect(after.status).toBe("active");
  });

  it("W.O. de confronto não vira vitória em partida: games guarda só o que foi jogado e o motivo fica gravado", async () => {
    const { id, t } = await startFour();
    const m = t.bracket.rounds[0][0];
    await settle(id, m.roomCode, m.p2UserId, m.p1UserId); // p2 vence a 1ª partida
    const atual = (await tournament(id)).bracket.rounds[0][0];
    await ageRooms(id, 11);
    const wo = await mod.applyTournamentWalkover(fakeIo, id, m.p1UserId, { expectedRoomCode: atual.roomCode });
    expect("error" in wo, JSON.stringify(wo)).toBe(false);
    const after = (await tournament(id)).bracket.rounds[0][0];
    expect(after.winnerId).toBe(m.p1UserId);
    expect(after.decisionReason).toBe("walkover");
    expect(after.games).toEqual([{ roomCode: m.roomCode, winnerId: m.p2UserId }]); // só a partida jogada
    // Série jogada normalmente: motivo "played".
    const other = t.bracket.rounds[0][1];
    await settle(id, other.roomCode, other.p1UserId, other.p2UserId);
    const cur = (await tournament(id)).bracket.rounds[0][1];
    await settle(id, cur.roomCode, other.p1UserId, other.p2UserId);
    expect((await tournament(id)).bracket.rounds[0][1].decisionReason).toBe("played");
  });

  it("torneio novo grava o formato no sorteio e as rodadas seguintes herdam; torneio antigo em andamento termina em partida única", async () => {
    // Novo: formato congelado no sorteio.
    const novo = await startFour();
    expect(novo.t.bracket.bestOf).toBe(3);
    // Antigo: sem bestOf (nem no torneio nem nos confrontos), como gravado antes deste PR.
    const { id, t } = await startFour();
    const legado = JSON.parse(JSON.stringify(t.bracket));
    delete legado.bestOf;
    for (const m of legado.rounds[0]) { delete m.bestOf; delete m.games; }
    await conn.execute("UPDATE onlineTournaments SET bracketData = ? WHERE id = ?", [JSON.stringify(legado), id]);
    const [m0, m1] = legado.rounds[0];
    await settle(id, m0.roomCode, m0.p1UserId, m0.p2UserId); // partida única decide
    expect((await tournament(id)).bracket.rounds[0][0].winnerId).toBe(m0.p1UserId);
    await settle(id, m1.roomCode, m1.p2UserId, m1.p1UserId);
    const apos = await tournament(id);
    expect(apos.bracket.rounds).toHaveLength(2);
    const final = apos.bracket.rounds[1][0];
    expect(final.bestOf).toBeUndefined(); // a final NÃO vira melhor de 3 no meio do torneio
    expect(final.roomCode).toBeTruthy();
    await settle(id, final.roomCode, final.p1UserId, final.p2UserId);
    expect((await tournament(id)).status).toBe("completed");
  });

  it("falha ao criar a sala da próxima partida: o resultado inteiro volta atrás e a repetição funciona", async () => {
    const { id, t } = await startFour();
    const m = t.bracket.rounds[0][0];
    const antes = await rooms(id);
    await conn.query("DROP TRIGGER IF EXISTS ts_falha_sala");
    await conn.query(`CREATE TRIGGER ts_falha_sala BEFORE INSERT ON onlineRooms FOR EACH ROW
      BEGIN IF NEW.tournamentId = ${id} THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'falha simulada'; END IF; END`);
    try {
      await expect(settle(id, m.roomCode, m.p1UserId, m.p2UserId)).rejects.toThrow();
    } finally {
      await conn.query("DROP TRIGGER IF EXISTS ts_falha_sala");
    }
    const depois = await tournament(id);
    const nm = depois.bracket.rounds[0][0];
    expect(nm.roomCode).toBe(m.roomCode); // a chave não mudou: nem partida contada, nem sala perdida
    expect(nm.games).toEqual([]);
    expect(await rooms(id)).toHaveLength(antes.length);
    // Sem a falha, o mesmo resultado entra normalmente.
    const ok = await settle(id, m.roomCode, m.p1UserId, m.p2UserId);
    expect(ok.kind).toBe("applied");
    expect((await tournament(id)).bracket.rounds[0][0].games).toHaveLength(1);
  });

  it("os avisos: partida decidida com placar da série e a próxima sala pronta", async () => {
    const { id, t } = await startFour();
    const m = t.bracket.rounds[0][0];
    emitted.length = 0;
    await settle(id, m.roomCode, m.p1UserId, m.p2UserId);
    const result = emitted.find(e => e.event === "tournament_match_result");
    expect(result?.payload).toMatchObject({ seriesContinues: true, seriesScore: { p1: 1, p2: 0 }, roomCode: m.roomCode });
    expect(result?.payload.nextRoomCode).toBeTruthy();
    expect(emitted.some(e => e.event === "tournament_bracket_updated")).toBe(true);
  });
});
