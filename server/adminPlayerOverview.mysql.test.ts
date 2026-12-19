/**
 * Painel de jogadores do administrador: `getPlayerOverview` com MySQL real e datas fixas.
 *
 * "Agora" do teste: 2027-01-04T02:30:00Z = domingo 23:30 em Brasília, a um passo da virada de semana, de mês e de
 * ano. Os dados são inseridos como texto UTC numa sessão em UTC, então o teste não depende do relógio da máquina.
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco \
 *     pnpm vitest run --no-file-parallelism server/adminPlayerOverview.mysql.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAuthMysqlHarness, mysqlTestUrl } from "./authMysqlTestHarness";
import { getAdminConnection } from "./db";
import { getPlayerOverview, INACTIVE_LIST_LIMIT, type PlayerOverview } from "./playerOverview";

const NOW = new Date("2027-01-04T02:30:00Z");
const NOW_MS = NOW.getTime();
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
const DAY = 86_400_000;

describe.skipIf(!mysqlTestUrl)("painel de jogadores (MySQL real, datas fixas)", () => {
  const tag = `po-${Date.now()}`;
  const h = createAuthMysqlHarness(tag);
  const ids: Record<string, number> = {};
  let before: PlayerOverview;
  let after: PlayerOverview;
  let cutoffMs = 0;

  const sql = (text: string, params: unknown[] = []) => h.state.conn.query(text, params);
  const user = async (key: string, lastSignedIn: string | null, createdAt: string) => {
    ids[key] = (await h.addUser(key)).id;
    await sql("UPDATE users SET lastSignedIn = ?, createdAt = ? WHERE id = ?", [lastSignedIn, createdAt, ids[key]]);
  };
  const local = (key: string, at: string) => sql("INSERT INTO matches (userId, result, score, playedAt) VALUES (?, 'win', '12-5', ?)", [ids[key], at]);
  const online = (p1: string, p2: string, at: string) =>
    sql(
      "INSERT INTO onlineMatches (roomCode, player1Id, player1Name, player2Id, player2Name, winnerId, scoreP1, scoreP2, playedAt) VALUES (?, ?, 'a', ?, 'b', ?, 12, 7, ?)",
      [tag.slice(-8), ids[p1], ids[p2], ids[p1], at],
    );

  beforeAll(async () => {
    await h.setup();
    await sql("SET SESSION time_zone = '+00:00'");
    cutoffMs = NOW_MS - 15 * DAY;
    const OLD = "2000-01-01 00:00:00";
    await user("admin", iso(NOW_MS - DAY), iso(NOW_MS - DAY));
    before = await getPlayerOverview(NOW);

    // Atividade: fronteira de 15 dias, createdAt como reserva e cada fonte de atividade sozinha.
    await user("noLimite", iso(cutoffMs), OLD); // exatamente 15 dias: ainda ativo
    await user("umSegundoAlem", iso(cutoffMs - 1000), OLD); // 15 dias e 1 s: inativo
    await user("semLogin", null, iso(cutoffMs + 3_600_000)); // sem login: vale o cadastro
    await user("soContraMaquina", OLD, OLD);
    await user("soOnlineJ1", OLD, OLD);
    await user("soOnlineJ2", OLD, OLD);
    await user("parado", OLD, OLD);
    await local("soContraMaquina", iso(NOW_MS - 5 * DAY));
    await online("soOnlineJ1", "parado", iso(NOW_MS - 20 * DAY)); // partida antiga: "parado" continua parado
    await online("soOnlineJ1", "soOnlineJ2", iso(NOW_MS - 5 * DAY)); // reativa os dois lados

    // Períodos móveis, no limite exato de cada janela (todos pertencem ao "parado", que só serve de autor).
    await user("autor", OLD, OLD);
    for (const at of [
      NOW_MS - DAY, // exatamente 24h: conta
      NOW_MS - DAY - 1000, // 24h e 1 s: fora do dia, dentro da semana
      NOW_MS - 7 * DAY, // exatamente 7 dias: conta
      NOW_MS - 7 * DAY - 1000,
      NOW_MS - 15 * DAY, // exatamente 15 dias: conta
      NOW_MS - 15 * DAY - 1000,
      NOW_MS - 30 * DAY, // exatamente 30 dias: conta
      NOW_MS - 30 * DAY - 1000, // fora de todas as janelas móveis
      NOW_MS + 1000, // futuro: não conta em nada
    ]) await local("autor", iso(at));

    // Calendário: virada de semana (segunda 00:00 em Brasília = 03:00 UTC), de mês e de ano.
    await local("autor", "2026-12-28 02:59:59"); // domingo 23:59:59 em Brasília: semana de 21/12, dezembro
    await local("autor", "2026-12-28 03:00:00"); // segunda 00:00 em Brasília: semana de 28/12
    await local("autor", "2027-01-01 02:59:59"); // 31/12 23:59:59 em Brasília: dezembro
    await local("autor", "2027-01-01 03:00:00"); // 01/01 00:00 em Brasília: janeiro de 2027
    await local("autor", "2027-01-04 02:10:00"); // domingo 23:10 em Brasília: ainda a semana de 28/12, janeiro
    await local("autor", "2026-10-31 02:59:59"); // 30/10 23:59:59 em Brasília: outubro
    await local("autor", "2026-07-31 12:00:00"); // antes dos seis meses: não aparece
    await local("autor", "2026-12-31 15:00:00"); // 12h em Brasília
    await local("autor", "2026-12-31 15:00:00");
    after = await getPlayerOverview(NOW);
  });
  afterAll(async () => { await h.teardown(); });

  it("classifica ativos e inativos na fronteira exata de 15 dias, pelo cadastro e por cada fonte de atividade", async () => {
    const lista = after.inactivePlayers.map(p => p.id);
    for (const key of ["noLimite", "semLogin", "soContraMaquina", "soOnlineJ1", "soOnlineJ2"]) expect(lista, key).not.toContain(ids[key]);
    for (const key of ["umSegundoAlem", "parado"]) expect(lista, key).toContain(ids[key]);
    // "autor" tem partidas recentes: ativo.
    expect(lista).not.toContain(ids.autor);
    expect(after.players.total - before.players.total).toBe(8);
    expect(after.players.active - before.players.active).toBe(6); // noLimite, semLogin, 3 por partida, autor
    expect(after.players.inactive - before.players.inactive).toBe(2); // umSegundoAlem, parado
    expect(after.players.neverPlayed - before.players.neverPlayed).toBe(3); // noLimite, umSegundoAlem, semLogin
  });

  it("conta cada janela móvel no instante exato e ignora partida no futuro", () => {
    const d = (k: keyof PlayerOverview["periods"]) => after.periods[k] - before.periods[k];
    expect(d("day")).toBe(2); // exatamente 24h e a de 23:10 de domingo
    expect(d("week")).toBe(12); // exatamente 7 dias conta; 7 dias e 1 s não
    expect(d("fortnight")).toBe(14); // exatamente 15 dias conta; 15 dias e 1 s não
    expect(d("month")).toBe(17); // exatamente 30 dias conta; 30 dias e 1 s e a do futuro, não
  });

  it("agrupa por semana e por mês de calendário de Brasília, com zeros nas lacunas e a corrente marcada como parcial", () => {
    expect(after.weekly.map(w => w.week)).toEqual(["2026-11-09", "2026-11-16", "2026-11-23", "2026-11-30", "2026-12-07", "2026-12-14", "2026-12-21", "2026-12-28"]);
    expect(after.monthly.map(m => m.month)).toEqual(["2026-08", "2026-09", "2026-10", "2026-11", "2026-12", "2027-01"]);
    const w = (week: string) => after.weekly.find(x => x.week === week)!.matches - before.weekly.find(x => x.week === week)!.matches;
    const m = (month: string) => after.monthly.find(x => x.month === month)!.matches - before.monthly.find(x => x.month === month)!.matches;
    expect(Object.fromEntries(after.weekly.map(x => [x.week, w(x.week)]))).toEqual({
      "2026-11-09": 0, "2026-11-16": 0, "2026-11-23": 0, "2026-11-30": 2, "2026-12-07": 0, "2026-12-14": 3, "2026-12-21": 3, "2026-12-28": 10,
    });
    expect(Object.fromEntries(after.monthly.map(x => [x.month, m(x.month)]))).toEqual({
      "2026-08": 0, "2026-09": 0, "2026-10": 1, "2026-11": 0, "2026-12": 14, "2027-01": 4,
    });
    expect(after.weekly.map(x => x.partial)).toEqual([false, false, false, false, false, false, false, true]);
    expect(after.monthly.map(x => x.partial)).toEqual([false, false, false, false, false, true]);
  });

  it("conta jogadores novos na semana do cadastro em Brasília", () => {
    const n = (week: string) => after.weekly.find(x => x.week === week)!.newPlayers - before.weekly.find(x => x.week === week)!.newPlayers;
    expect(n("2026-12-14")).toBe(1); // semLogin: 20/12 00:30 em Brasília, domingo
    expect(n("2026-12-28")).toBe(0);
  });

  it("distribui os horários de pico pela hora de Brasília", () => {
    const at = (o: PlayerOverview, hour: number) => o.peakHours.find(p => p.hour === hour)?.matches ?? 0;
    expect(at(after, 23) - at(before, 23)).toBe(13);
    expect(at(after, 12) - at(before, 12)).toBe(2);
    expect(at(after, 0) - at(before, 0)).toBe(2);
    expect(after.peakHours.map(p => p.hour)).toEqual([...after.peakHours.map(p => p.hour)].sort((a, b) => a - b));
  });

  it("devolve o mesmo resultado com a sessão do MySQL em outro fuso e com o processo Node em outro fuso", async () => {
    const emBrasilia = async () => {
      const c = await getAdminConnection();
      await c!.query("SET SESSION time_zone = '-03:00'"); // o painel precisa impor UTC por conta própria
      return c;
    };
    expect(await getPlayerOverview(NOW, emBrasilia as never)).toEqual(after);
    const emToquio = async () => {
      const c = await getAdminConnection();
      await c!.query("SET SESSION time_zone = '+09:00'");
      return c;
    };
    expect(await getPlayerOverview(NOW, emToquio as never)).toEqual(after);
    const tz = process.env.TZ;
    try {
      process.env.TZ = "Asia/Tokyo";
      expect(await getPlayerOverview(NOW)).toEqual(after);
      process.env.TZ = "America/Sao_Paulo";
      expect(await getPlayerOverview(NOW)).toEqual(after);
    } finally {
      if (tz === undefined) delete process.env.TZ; else process.env.TZ = tz;
    }
  });

  it("falha de banco levanta erro em vez de devolver zeros", async () => {
    await expect(getPlayerOverview(NOW, async () => null)).rejects.toThrow();
    await expect(getPlayerOverview(NOW, async () => { throw new Error("queda"); })).rejects.toThrow("queda");
  });

  it("se uma consulta falha no meio, desfaz a transação e devolve a conexão", async () => {
    const gasto: string[] = [];
    let selects = 0;
    const real = (await getAdminConnection())!;
    const falho = {
      query: async (text: string, params?: unknown[]) => {
        gasto.push(text.trim().split(/\s+/)[0]);
        if (/^\s*(WITH|SELECT)/i.test(text) && ++selects === 2) throw new Error("falha na segunda consulta");
        return real.query(text, params as never);
      },
      release: () => { gasto.push("RELEASE"); real.release(); },
    };
    await expect(getPlayerOverview(NOW, async () => falho as never)).rejects.toThrow("segunda consulta");
    expect(gasto).toContain("ROLLBACK");
    expect(gasto.indexOf("ROLLBACK")).toBeLessThan(gasto.lastIndexOf("DROP"));
    expect(gasto[gasto.length - 1]).toBe("RELEASE");
  });
});

describe.skipIf(!mysqlTestUrl)("painel de jogadores: lista de inativos com muitos jogadores", () => {
  const tag = `po2-${Date.now()}`;
  const h = createAuthMysqlHarness(tag);
  const criados: number[] = [];

  beforeAll(async () => {
    await h.setup();
    for (let i = 0; i < INACTIVE_LIST_LIMIT + 5; i++) {
      const id = (await h.addUser(`i${i}`)).id;
      criados.push(id);
      await h.state.conn.query("UPDATE users SET lastSignedIn = '2000-01-01 00:00:00', createdAt = '2000-01-01 00:00:00' WHERE id = ?", [id]);
    }
  });
  afterAll(async () => { await h.teardown(); });

  it("mostra no máximo 100, em ordem estável (mais antigo e menor id primeiro), e avisa que cortou", async () => {
    const o = await getPlayerOverview(NOW);
    expect(o.inactivePlayers).toHaveLength(INACTIVE_LIST_LIMIT);
    expect(o.inactiveListTruncated).toBe(true);
    const mine = o.inactivePlayers.filter(p => criados.includes(p.id)).map(p => p.id);
    expect(mine).toEqual([...mine].sort((a, b) => a - b));
    const again = await getPlayerOverview(NOW);
    expect(again.inactivePlayers.map(p => p.id)).toEqual(o.inactivePlayers.map(p => p.id));
    expect(o.players.inactive).toBeGreaterThanOrEqual(INACTIVE_LIST_LIMIT + 5);
  });
});
