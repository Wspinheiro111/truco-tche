/**
 * Bloqueio de jogo online (Will, 19/12): duas partidas 1x1 seguidas de 18-0 entre os mesmos
 * jogadores bloqueiam os dois por 48 horas, com aviso; o painel de administração bloqueia e
 * desbloqueia à mão (e desbloqueia o automático).
 *
 * Roda só com MYSQL_IT_DATABASE_URL apontando para um MySQL local (127.0.0.1 ou localhost), com
 * a tabela onlineBlocks criada (drizzle/manual/0029_bloqueio_online.sql). Apaga tudo no fim.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import mysql from "mysql2/promise";
import { appRouter } from "./routers";
import type { TrpcContext } from "./_core/context";
import { getDb } from "./db";
import { newOnlineResultObligation, ONLINE_RESULT_KEY, settleOnlineResult } from "./onlineResults";
import { blockMessage, getActiveBlock, getActiveBlocks, applyAutoBlockForMatch, AUTO_BLOCK_MS } from "./onlineBlocks";

const rawUrl = process.env.MYSQL_IT_DATABASE_URL;
const url = rawUrl && ["127.0.0.1", "localhost"].includes(new URL(rawUrl).hostname) ? rawUrl : undefined;
const TAG = `bq-test-${Date.now()}`;

describe.skipIf(!url)("bloqueio de jogo online (MySQL real)", () => {
  let conn: mysql.Connection;
  const ids: Record<string, number> = {};
  const roomCodes: string[] = [];
  let seq = 0;
  const savedEnv = { VITEST: process.env.VITEST, NODE_ENV: process.env.NODE_ENV, DATABASE_URL: process.env.DATABASE_URL };
  const noBracket = async () => ({ kind: "applied" as const });

  async function addUser(key: string, role: "user" | "admin" = "user") {
    const [res] = await conn.execute("INSERT INTO users (openId, name, role, state, city) VALUES (?, ?, ?, 'ZB', 'T')", [`${TAG}-${key}`, key, role]);
    ids[key] = (res as mysql.ResultSetHeader).insertId;
  }
  /** Termina uma partida 1x1 pelo caminho real do servidor (obrigação gravada + settleOnlineResult). */
  async function play(p1: string, p2: string, s1: number, s2: number, opts: { walkover?: boolean; hold?: boolean; tournamentId?: number } = {}) {
    const code = `B${String(Date.now() % 1e6).padStart(6, "0")}${seq++}`.slice(0, 10);
    roomCodes.push(code);
    await conn.execute("INSERT INTO onlineRooms (code, hostId, hostName, mode) VALUES (?, ?, ?, '1v1')", [code, ids[p1], p1]).catch(() => undefined);
    const obligation = newOnlineResultObligation({
      kind: "1v1", winner: s1 > s2 ? "p1" : "p2", isWalkover: Boolean(opts.walkover), startTime: Date.now() - 60_000,
      mode: "1v1", tournamentId: opts.tournamentId ?? null, score: { p1: s1, p2: s2 },
    });
    await conn.execute(
      "INSERT INTO activeOnlineGames (roomCode, player1Id, player1Name, player2Id, player2Name, stateJson, status) VALUES (?, ?, ?, ?, ?, ?, 'finished')",
      [code, ids[p1], p1, ids[p2], p2, JSON.stringify({ [ONLINE_RESULT_KEY]: obligation })],
    );
    if (opts.hold) return { code } as any;
    const db = (await getDb())!;
    const outcome = await settleOnlineResult(db as any, code, noBracket as any);
    expect(outcome.status).toBe("done");
    return outcome as Extract<typeof outcome, { status: "done" }>;
  }
  const tournamentIds: number[] = [];
  /** Torneio gravado: oficial quando quem criou é administrador. */
  async function addTournament(creator: string) {
    const [res] = await conn.execute(
      "INSERT INTO onlineTournaments (name, creatorId, maxPlayers, status, totalRounds) VALUES (?, ?, 16, 'active', 4)", [`${TAG}`, ids[creator]]);
    const id = (res as mysql.ResultSetHeader).insertId;
    tournamentIds.push(id);
    return id;
  }
  const blockOf = async (key: string) => getActiveBlock((await getDb())! as any, ids[key]);
  const adminCaller = (key: string) => appRouter.createCaller({
    user: { id: ids[key], openId: `${TAG}-${key}`, email: null, name: key, loginMethod: "email", role: "admin", createdAt: new Date(), updatedAt: new Date(), lastSignedIn: new Date() },
    req: { protocol: "https", headers: {} },
    res: { clearCookie: () => {} },
  } as unknown as TrpcContext);

  beforeAll(async () => {
    delete process.env.VITEST;
    process.env.NODE_ENV = "development";
    process.env.DATABASE_URL = url!;
    conn = await mysql.createConnection(url!);
    for (const k of ["ana", "beto", "caio", "dani", "eva", "fabi", "gus", "hugo", "iara", "joao", "kleber", "lia", "nina", "otto", "paulo", "quita", "rui", "sara", "tata", "ugo", "vera", "wando", "xica", "yuri", "zeca", "abel", "bento", "cida", "dora", "edu", "flora", "guto"]) await addUser(k);
    await addUser("chefe", "admin");
    await addUser("chefe2", "admin");
  });

  afterAll(async () => {
    const list = Object.values(ids);
    if (list.length) {
      const marks = list.map(() => "?").join(",");
      await conn.execute(`DELETE FROM onlineBlocks WHERE userId IN (${marks})`, list);
      await conn.execute(`DELETE FROM onlineMatches WHERE player1Id IN (${marks})`, list);
      if (roomCodes.length) {
        const rm = roomCodes.map(() => "?").join(",");
        await conn.execute(`DELETE FROM activeOnlineGames WHERE roomCode IN (${rm})`, roomCodes);
        await conn.execute(`DELETE FROM onlineRooms WHERE code IN (${rm})`, roomCodes);
      }
      for (const id of tournamentIds) await conn.execute("DELETE FROM onlineTournaments WHERE id = ?", [id]);
      await conn.execute(`DELETE FROM users WHERE id IN (${marks})`, list);
    }
    await conn.end();
    for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });

  it("a primeira partida 18-0 não bloqueia ninguém", async () => {
    const out = await play("ana", "beto", 18, 0);
    expect(out.blocked ?? []).toEqual([]);
    expect(await blockOf("ana")).toBeNull();
    expect(await blockOf("beto")).toBeNull();
  });

  it("a segunda partida 18-0 seguida da mesma dupla bloqueia os dois por 48 h e avisa", async () => {
    const before = Date.now();
    const out = await play("beto", "ana", 0, 18); // quem ganhou e a ordem dos assentos não importam
    expect(out.blocked?.map(b => b.userId).sort()).toEqual([ids.ana, ids.beto].sort());
    for (const k of ["ana", "beto"]) {
      const block = (await blockOf(k))!;
      expect(block.kind).toBe("auto");
      const dt = block.blockedUntil!.getTime() - before;
      expect(dt).toBeGreaterThanOrEqual(AUTO_BLOCK_MS - 5_000);
      expect(dt).toBeLessThanOrEqual(AUTO_BLOCK_MS + 60_000);
      expect(blockMessage(block)).toMatch(/18-0.*até \d{2}\/\d{2} às \d{2}:\d{2} \(horário de Brasília\)/);
    }
  });

  it("depois do bloqueio, uma nova 18-0 sozinha não bloqueia de novo; duas novas bloqueiam", async () => {
    const db = (await getDb())! as any;
    // Libera o primeiro bloqueio (painel) e joga: a partida anterior (18-0) já serviu de gatilho.
    await adminCaller("chefe").admin.unblockUser({ userId: ids.ana });
    await adminCaller("chefe").admin.unblockUser({ userId: ids.beto });
    expect(await getActiveBlock(db, ids.ana)).toBeNull();
    const one = await play("ana", "beto", 18, 0);
    expect(one.blocked ?? []).toEqual([]);
    const two = await play("ana", "beto", 18, 0);
    expect(two.blocked?.length).toBe(2);
  });

  it("um placar diferente no meio (18-1) quebra a sequência", async () => {
    await play("caio", "dani", 18, 0);
    await play("caio", "dani", 18, 1);
    const out = await play("caio", "dani", 18, 0);
    expect(out.blocked ?? []).toEqual([]);
    expect(await blockOf("caio")).toBeNull();
  });

  it("partidas 18-0 com jogadores diferentes no meio continuam seguidas da dupla; com outra dupla não contam", async () => {
    await play("eva", "fabi", 18, 0);
    await play("eva", "gus", 18, 0); // outro adversário: não conta para a dupla eva/fabi
    expect(await blockOf("eva")).toBeNull();
    const out = await play("fabi", "eva", 18, 0);
    expect(out.blocked?.length).toBe(2);
    expect(await blockOf("gus")).toBeNull();
  });

  it("W.O. 18-0 não conta", async () => {
    await play("hugo", "iara", 18, 0, { walkover: true });
    const out = await play("hugo", "iara", 18, 0, { walkover: true });
    expect(out.blocked ?? []).toEqual([]);
    const third = await play("hugo", "iara", 18, 0);
    expect(third.blocked ?? []).toEqual([]);
  });

  it("torneio oficial: vencer o ausente por 18-0 nas duas partidas não bloqueia ninguém, nem com 18-0 antes ou depois fora dele", async () => {
    const official = await addTournament("chefe");
    const nextEdition = await addTournament("chefe");
    await play("bento", "cida", 18, 0); // fora do torneio
    for (const tournamentId of [official, official, nextEdition, nextEdition]) {
      const out = await play("cida", "bento", 0, 18, { tournamentId });
      expect(out.blocked ?? []).toEqual([]);
    }
    expect(await blockOf("bento")).toBeNull();
    expect(await blockOf("cida")).toBeNull();
    // As duas de fora seguem seguidas entre si: o torneio oficial no meio não conta nem interrompe.
    const out = await play("bento", "cida", 18, 0);
    expect(out.blocked?.map(b => b.userId).sort()).toEqual([ids.bento, ids.cida].sort());
  });

  it("torneio de jogador comum: a série de 18-0 não bloqueia, mas não serve para fugir da regra", async () => {
    const first = await addTournament("dora");
    expect((await play("dora", "edu", 18, 0, { tournamentId: first })).blocked ?? []).toEqual([]);
    expect((await play("dora", "edu", 18, 0, { tournamentId: first })).blocked ?? []).toEqual([]);
    expect(await blockOf("dora")).toBeNull();
    const second = await addTournament("dora");
    const out = await play("dora", "edu", 18, 0, { tournamentId: second }); // outro torneio, mesma dupla: conta com a anterior
    expect(out.blocked?.map(b => b.userId).sort()).toEqual([ids.dora, ids.edu].sort());

    const third = await addTournament("flora");
    await play("flora", "guto", 18, 0, { tournamentId: third });
    expect((await play("flora", "guto", 18, 0)).blocked?.length).toBe(2); // uma do torneio e uma de fora
  });

  it("bloqueio vencido (passou das 48 h) deixa de valer", async () => {
    await conn.execute("UPDATE onlineBlocks SET blockedUntil = DATE_SUB(NOW(3), INTERVAL 1 MINUTE) WHERE userId = ? AND liftedAt IS NULL", [ids.eva]);
    expect(await blockOf("eva")).toBeNull();
  });

  it("painel: bloquear à mão (sem prazo), listar com o bloqueio e desbloquear", async () => {
    const admin = adminCaller("chefe");
    await admin.admin.blockUser({ userId: ids.joao });
    const block = (await blockOf("joao"))!;
    expect(block.kind).toBe("manual");
    expect(block.blockedUntil).toBeNull();
    expect(blockMessage(block)).toMatch(/administra/);
    const found = (await admin.admin.searchUsers({ query: "bq-test" })) as any[];
    // searchUsers procura por e-mail: a conta de teste não tem e-mail; confere pela lista com o mapa direto.
    expect(Array.isArray(found)).toBe(true);
    const map = await getActiveBlocks((await getDb())! as any, [ids.joao, ids.kleber]);
    expect(map.get(ids.joao)?.kind).toBe("manual");
    expect(map.has(ids.kleber)).toBe(false);
    const again = await admin.admin.blockUser({ userId: ids.joao });
    expect((again as any).alreadyBlocked).toBe(true);
    const [rows] = await conn.execute("SELECT COUNT(*) AS n FROM onlineBlocks WHERE userId = ? AND liftedAt IS NULL", [ids.joao]);
    expect(Number((rows as any[])[0].n)).toBe(1);
    expect((await admin.admin.unblockUser({ userId: ids.joao })).lifted).toBe(1);
    expect(await blockOf("joao")).toBeNull();
    expect((await admin.admin.unblockUser({ userId: ids.joao })).lifted).toBe(0);
  });

  it("reprocessar o resultado (varredura, outra instância) não duplica partida nem bloqueio", async () => {
    await play("nina", "otto", 18, 0);
    const second = await play("nina", "otto", 18, 0);
    expect(second.blocked?.length).toBe(2);
    const code = roomCodes[roomCodes.length - 1];
    const db = (await getDb())!;
    const again = await settleOnlineResult(db as any, code, noBracket as any);
    expect(again.status).toBe("done");
    expect((again as any).blocked ?? []).toEqual([]);
    const [blocks] = await conn.execute("SELECT COUNT(*) AS n FROM onlineBlocks WHERE userId IN (?, ?) AND kind = 'auto'", [ids.nina, ids.otto]);
    expect(Number((blocks as any[])[0].n)).toBe(2);
    const [matches] = await conn.execute("SELECT COUNT(*) AS n FROM onlineMatches WHERE roomCode = ?", [code]);
    expect(Number((matches as any[])[0].n)).toBe(1);
  });

  it("equipes (2v2) não geram bloqueio, mesmo com duas 18-0 gravadas", async () => {
    const db = (await getDb())! as any;
    const ins = async () => {
      const [r] = await conn.execute("INSERT INTO onlineMatches (roomCode, player1Id, player1Name, player2Id, player2Name, winnerId, scoreP1, scoreP2, mode, isWalkover) VALUES ('TEAM1', ?, 'a', ?, 'b', ?, 18, 0, '2v2', 0)", [ids.iara, ids.joao, ids.iara]);
      return (r as mysql.ResultSetHeader).insertId;
    };
    await ins();
    const id = await ins();
    const out = await applyAutoBlockForMatch(db, { id, player1Id: ids.iara, player2Id: ids.joao, scoreP1: 18, scoreP2: 0, mode: "2v2", isWalkover: false });
    expect(out).toEqual([]);
    expect(await blockOf("joao")).toBeNull();
  });

  it("desbloquear encerra o bloqueio e preserva o histórico (linha com liftedAt e liftedBy)", async () => {
    const admin = adminCaller("chefe");
    await admin.admin.blockUser({ userId: ids.dani });
    await admin.admin.unblockUser({ userId: ids.dani });
    const [rows] = await conn.execute("SELECT kind, liftedAt, liftedBy, createdBy FROM onlineBlocks WHERE userId = ? AND kind = 'manual'", [ids.dani]);
    const row = (rows as any[])[0];
    expect(row.liftedAt).not.toBeNull();
    expect(row.liftedBy).toBe(ids.chefe);
    expect(row.createdBy).toBe(ids.chefe);
    expect(await blockOf("dani")).toBeNull();
  });

  it("concorrência: o mesmo resultado resolvido por 6 chamadas ao mesmo tempo grava 1 partida e 2 bloqueios", async () => {
    await play("paulo", "quita", 18, 0);
    // A segunda partida é gravada, mas só resolvida por várias instâncias ao mesmo tempo.
    const code = `C${String(Date.now() % 1e6).padStart(6, "0")}${seq++}`.slice(0, 10);
    roomCodes.push(code);
    const obligation = newOnlineResultObligation({ kind: "1v1", winner: "p2", isWalkover: false, startTime: Date.now() - 60_000, mode: "1v1", tournamentId: null, score: { p1: 0, p2: 18 } });
    await conn.execute(
      "INSERT INTO activeOnlineGames (roomCode, player1Id, player1Name, player2Id, player2Name, stateJson, status) VALUES (?, ?, 'paulo', ?, 'quita', ?, 'finished')",
      [code, ids.paulo, ids.quita, JSON.stringify({ [ONLINE_RESULT_KEY]: obligation })],
    );
    const db = (await getDb())!;
    const outcomes = await Promise.all(Array.from({ length: 6 }, () => settleOnlineResult(db as any, code, noBracket as any)));
    expect(outcomes.every(o => o.status === "done")).toBe(true);
    expect(outcomes.filter(o => (o as any).blocked?.length).length).toBe(1);
    const [m] = await conn.execute("SELECT COUNT(*) AS n FROM onlineMatches WHERE roomCode = ?", [code]);
    expect(Number((m as any[])[0].n)).toBe(1);
    const [b] = await conn.execute("SELECT COUNT(*) AS n FROM onlineBlocks WHERE userId IN (?, ?) AND kind = 'auto'", [ids.paulo, ids.quita]);
    expect(Number((b as any[])[0].n)).toBe(2);
  });

  it("duas salas da mesma dupla resolvidas ao mesmo tempo bloqueiam uma vez só (sem perder nem duplicar)", async () => {
    await play("tata", "ugo", 18, 0);
    const db = (await getDb())!;
    const codes: string[] = [];
    for (let i = 0; i < 2; i++) {
      const code = `D${String(Date.now() % 1e6).padStart(6, "0")}${seq++}`.slice(0, 10);
      codes.push(code); roomCodes.push(code);
      const obligation = newOnlineResultObligation({ kind: "1v1", winner: "p1", isWalkover: false, startTime: Date.now() - 60_000, mode: "1v1", tournamentId: null, score: { p1: 18, p2: 0 } });
      await conn.execute(
        "INSERT INTO activeOnlineGames (roomCode, player1Id, player1Name, player2Id, player2Name, stateJson, status) VALUES (?, ?, 'tata', ?, 'ugo', ?, 'finished')",
        [code, ids.tata, ids.ugo, JSON.stringify({ [ONLINE_RESULT_KEY]: obligation })],
      );
    }
    await Promise.all(codes.map(code => settleOnlineResult(db as any, code, noBracket as any)));
    const [b] = await conn.execute("SELECT COUNT(*) AS n FROM onlineBlocks WHERE userId IN (?, ?) AND kind = 'auto'", [ids.tata, ids.ugo]);
    expect(Number((b as any[])[0].n)).toBe(2);
  });

  it("concorrência administrativa: 6 bloqueios manuais ao mesmo tempo gravam 1 só; 6 desbloqueios ao mesmo tempo encerram 1 só", async () => {
    const admin = adminCaller("chefe");
    const blocks = await Promise.all(Array.from({ length: 6 }, () => admin.admin.blockUser({ userId: ids.vera })));
    expect(blocks.filter(b => !(b as any).alreadyBlocked).length).toBe(1);
    const [a] = await conn.execute("SELECT COUNT(*) AS n FROM onlineBlocks WHERE userId = ? AND kind = 'manual' AND liftedAt IS NULL", [ids.vera]);
    expect(Number((a as any[])[0].n)).toBe(1);
    const lifts = await Promise.all(Array.from({ length: 6 }, () => admin.admin.unblockUser({ userId: ids.vera })));
    expect(lifts.reduce((sum, l) => sum + l.lifted, 0)).toBe(1);
    expect(await blockOf("vera")).toBeNull();
  });

  it("concorrência entre o bloqueio automático e o manual do mesmo jogador: o manual sem prazo sempre prevalece e não há linha dupla do mesmo tipo", async () => {
    const admin = adminCaller("chefe");
    for (const [x, y] of [["wando", "xica"], ["yuri", "zeca"]] as const) {
      await play(x, y, 18, 0);
      const { code } = (await play(x, y, 18, 0, { hold: true })) as any;
      const db = (await getDb())!;
      await Promise.all([
        settleOnlineResult(db as any, code, noBracket as any),
        admin.admin.blockUser({ userId: ids[x] }),
      ]);
      const top = (await blockOf(x))!;
      expect(top.kind).toBe("manual");
      expect(top.blockedUntil).toBeNull();
      expect((await blockOf(y))!.kind).toBe("auto");
      const [rows] = await conn.execute("SELECT kind, COUNT(*) AS n FROM onlineBlocks WHERE userId = ? AND liftedAt IS NULL GROUP BY kind", [ids[x]]);
      for (const r of rows as any[]) expect(Number(r.n)).toBe(1);
    }
  });

  it("precedência: o manual sem prazo vale mais que o automático (o automático não o encurta, e o fim do automático não o libera)", async () => {
    const admin = adminCaller("chefe");
    await admin.admin.blockUser({ userId: ids.rui });
    await play("rui", "sara", 18, 0);
    const second = await play("rui", "sara", 18, 0);
    expect(second.blocked?.map(b => b.userId)).toEqual([ids.sara]); // rui já está bloqueado sem prazo
    expect((await blockOf("rui"))!.kind).toBe("manual");
    expect((await blockOf("sara"))!.kind).toBe("auto");
    // O automático da sara vence; o manual do rui continua.
    await conn.execute("UPDATE onlineBlocks SET blockedUntil = DATE_SUB(NOW(3), INTERVAL 1 MINUTE) WHERE userId = ? AND kind = 'auto'", [ids.sara]);
    expect(await blockOf("sara")).toBeNull();
    expect((await blockOf("rui"))!.blockedUntil).toBeNull();
    // Manual depois do automático: vence o manual, mesmo quando o automático acabar.
    await admin.admin.blockUser({ userId: ids.sara });
    expect((await blockOf("sara"))!.kind).toBe("manual");
    await admin.admin.unblockUser({ userId: ids.sara });
    await admin.admin.unblockUser({ userId: ids.rui });
    expect(await blockOf("rui")).toBeNull();
  });

  it("painel: não bloqueia a si mesmo nem outro administrador; jogador comum não acessa", async () => {
    const admin = adminCaller("chefe");
    await expect(admin.admin.blockUser({ userId: ids.chefe })).rejects.toThrow(/própria conta/);
    await expect(admin.admin.blockUser({ userId: ids.chefe2 })).rejects.toThrow(/outro administrador/);
    const comum = appRouter.createCaller({
      user: { id: ids.lia, openId: `${TAG}-lia`, email: null, name: "lia", loginMethod: "email", role: "user", createdAt: new Date(), updatedAt: new Date(), lastSignedIn: new Date() },
      req: { protocol: "https", headers: {} }, res: { clearCookie: () => {} },
    } as unknown as TrpcContext);
    await expect(comum.admin.blockUser({ userId: ids.kleber })).rejects.toThrow();
    await expect(comum.admin.unblockUser({ userId: ids.kleber })).rejects.toThrow();
    expect(await blockOf("kleber")).toBeNull();
  });
});
