/**
 * Painel de jogadores do administrador (`admin.playerOverview`): ativos e inativos há mais de 15 dias,
 * partidas por dia, semana, quinzena e mês, novos jogadores por semana e horários de pico.
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco \
 *     pnpm vitest run --no-file-parallelism server/adminPlayerOverview.mysql.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAuthMysqlHarness, mysqlTestUrl } from "./authMysqlTestHarness";
import { appRouter } from "./routers";
import * as db from "./db";

const DAY = 86_400_000;

describe.skipIf(!mysqlTestUrl)("admin.playerOverview", () => {
  const tag = `po-${Date.now()}`;
  const h = createAuthMysqlHarness(tag);
  let adminId = 0;
  const ids: Record<string, number> = {};
  let before: Awaited<ReturnType<typeof db.getPlayerOverview>>;
  const ago = (days: number) => new Date(Date.now() - days * DAY);

  async function overview() {
    const admin = await db.getUserById(adminId);
    const { ctx } = h.context("10.8.8.8", admin as never);
    return appRouter.createCaller(ctx).admin.playerOverview();
  }

  beforeAll(async () => {
    await h.setup();
    adminId = (await h.addUser("admin", { role: "admin" })).id;
    before = await overview();
    // O administrador já entrou no retrato de antes. Os três abaixo vêm depois dele:
    ids.ativo = (await h.addUser("ativo")).id; // entrou há 2 dias
    ids.inativo = (await h.addUser("inativo")).id; // entrou há 40 dias, nunca jogou
    ids.jogouFora = (await h.addUser("jogoufora")).id; // entrou há 40 dias, mas jogou online há 3 dias
    const c = h.state.conn;
    await c.execute("UPDATE users SET lastSignedIn = ?, createdAt = ? WHERE id = ?", [ago(2), ago(2), ids.ativo]);
    await c.execute("UPDATE users SET lastSignedIn = ?, createdAt = ? WHERE id = ?", [ago(40), ago(40), ids.inativo]);
    await c.execute("UPDATE users SET lastSignedIn = ?, createdAt = ? WHERE id = ?", [ago(40), ago(40), ids.jogouFora]);
    // Partidas contra a máquina do jogador ativo: hoje, há 5, há 12 e há 20 dias.
    for (const d of [0.1, 5, 12, 20]) {
      await c.execute("INSERT INTO matches (userId, result, score, playedAt) VALUES (?, 'win', '12-5', ?)", [ids.ativo, ago(d)]);
    }
    // Uma partida online entre dois jogadores, há 3 dias: conta uma vez, e reativa quem estava parado.
    await c.execute(
      "INSERT INTO onlineMatches (roomCode, player1Id, player1Name, player2Id, player2Name, winnerId, scoreP1, scoreP2, playedAt) VALUES (?, ?, 'a', ?, 'b', ?, 12, 7, ?)",
      [tag.slice(-8), ids.ativo, ids.jogouFora, ids.ativo, ago(3)],
    );
  });
  afterAll(async () => {
    // matches e onlineMatches saem em cascata com os usuários do teste.
    await h.teardown();
  });

  it("conta ativos e inativos pela entrada ou pela última partida, com jogadores sem partida à parte", async () => {
    const now = await overview();
    expect(now.inactiveAfterDays).toBe(15);
    expect(now.players.total - before.players.total).toBe(3); // o administrador já estava no retrato de antes
    expect(now.players.active - before.players.active).toBe(2); // ativo e jogouFora (reativado pela partida)
    expect(now.players.inactive - before.players.inactive).toBe(1); // inativo
    expect(now.players.neverPlayed - before.players.neverPlayed).toBe(1); // só o inativo nunca jogou
    const lista = now.inactivePlayers.map(p => p.id);
    expect(lista).toContain(ids.inativo);
    expect(lista).not.toContain(ids.jogouFora);
    expect(lista).not.toContain(ids.ativo);
  });

  it("conta partidas por dia, semana, quinzena e mês sem contar a partida online duas vezes", async () => {
    const now = await overview();
    expect(now.periods.day - before.periods.day).toBe(1); // 0,1 dia
    expect(now.periods.week - before.periods.week).toBe(3); // 0,1 + 5 + online (3)
    expect(now.periods.fortnight - before.periods.fortnight).toBe(4); // + 12
    expect(now.periods.month - before.periods.month).toBe(5); // + 20
  });

  it("traz as semanas, os meses e os horários de pico", async () => {
    const now = await overview();
    const total = (l: Array<{ matches: number }>) => l.reduce((a, r) => a + r.matches, 0);
    expect(total(now.weekly) - total(before.weekly)).toBe(5);
    expect(now.weekly.reduce((a, r) => a + r.newPlayers, 0) - before.weekly.reduce((a, r) => a + r.newPlayers, 0)).toBe(3); // cadastros de há 40 dias ainda cabem nas 8 semanas
    expect(total(now.monthly) - total(before.monthly)).toBe(5);
    expect(total(now.peakHours) - total(before.peakHours)).toBe(5);
    expect(now.peakHours.every(p => p.hour >= 0 && p.hour <= 23)).toBe(true);
    expect(now.weekly.every(w => /^\d{4}-\d{2}-\d{2}$/.test(w.week))).toBe(true);
  });

  it("só o administrador acessa", async () => {
    const { ctx } = h.context("10.8.8.9", (await db.getUserById(ids.ativo)) as never);
    await expect(appRouter.createCaller(ctx).admin.playerOverview()).rejects.toThrow();
  });
});
