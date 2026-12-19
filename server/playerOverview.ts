/**
 * Painel de jogadores do administrador.
 *
 * Contrato de tempo: as colunas são TIMESTAMP (instante absoluto). A consulta roda numa conexão dedicada, com
 * `time_zone = '+00:00'` na sessão e datas enviadas como texto UTC, então o resultado NÃO depende do fuso do
 * servidor MySQL, do driver nem do processo Node. A conversão para Brasília (UTC-03:00 fixo, sem horário de
 * verão) é explícita em cada consulta (`DATE_SUB(..., INTERVAL 3 HOUR)`).
 *
 * Contrato de leitura: só SELECT, dentro de uma transação REPEATABLE READ com retrato consistente (leitura comum,
 * sem trava: não bloqueia cadastro nem gravação de partida). Não cria tabela, nem temporária: a conta do aplicativo
 * na VPS só tem SELECT, INSERT, UPDATE e DELETE.
 *
 * Contrato da conexão: a conexão vem do pool compartilhado. O fuso da sessão é lido antes, trocado para UTC e
 * restaurado antes de devolver a conexão; se a restauração (ou o fim da transação) falhar, a conexão é DESTRUÍDA em
 * vez de voltar ao pool.
 * Falha de banco levanta erro; nunca vira "zero jogadores".
 */
import { getAdminConnection } from "./db";

export const INACTIVE_AFTER_DAYS = 15;
export const INACTIVE_LIST_LIMIT = 100;
export const WEEKS_SHOWN = 8;
export const MONTHS_SHOWN = 6;
const BRT_OFFSET_MS = 3 * 3_600_000;
const DAY_MS = 86_400_000;

// ─── calendário de Brasília ──────────────────────────────────────────────────

const pad = (n: number) => String(n).padStart(2, "0");
/** Texto UTC aceito pelo MySQL, independente do fuso do driver. */
export const utcText = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");

/** Data civil de Brasília (AAAA-MM-DD) do instante. */
export function brtDay(ms: number): string {
  const d = new Date(ms - BRT_OFFSET_MS);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

const dayToUtcMs = (day: string) => Date.parse(`${day}T00:00:00Z`);

/** Segunda-feira (AAAA-MM-DD) da semana que contém a data civil. */
export function mondayOf(day: string): string {
  const t = dayToUtcMs(day);
  const dow = new Date(t).getUTCDay(); // 0 = domingo
  return new Date(t - ((dow + 6) % 7) * DAY_MS).toISOString().slice(0, 10);
}

/** Instante (ms UTC) em que a data civil de Brasília começa, 00:00 BRT. */
export const brtMidnightMs = (day: string) => dayToUtcMs(day) + BRT_OFFSET_MS;

/** Segundas-feiras das `n` semanas: a corrente (parcial) e as anteriores, em ordem crescente. */
export function lastWeeks(nowMs: number, n = WEEKS_SHOWN): string[] {
  const current = dayToUtcMs(mondayOf(brtDay(nowMs)));
  return Array.from({ length: n }, (_, i) => new Date(current - (n - 1 - i) * 7 * DAY_MS).toISOString().slice(0, 10));
}

/** Meses (AAAA-MM): o corrente (parcial) e os anteriores, em ordem crescente. */
export function lastMonths(nowMs: number, n = MONTHS_SHOWN): string[] {
  const d = new Date(nowMs - BRT_OFFSET_MS);
  const base = d.getUTCFullYear() * 12 + d.getUTCMonth();
  return Array.from({ length: n }, (_, i) => {
    const m = base - (n - 1 - i);
    return `${Math.floor(m / 12)}-${pad((m % 12) + 1)}`;
  });
}

// ─── resultado ───────────────────────────────────────────────────────────────

export type PlayerOverview = {
  inactiveAfterDays: number;
  generatedAt: string;
  players: { total: number; active: number; inactive: number; neverPlayed: number };
  /** Janelas móveis terminando agora: 24h, 7, 15 e 30 dias. */
  periods: { day: number; week: number; fortnight: number; month: number };
  /** Oito semanas de calendário (segunda a domingo, Brasília); a última é parcial. Semanas sem partida valem zero. */
  weekly: Array<{ week: string; matches: number; newPlayers: number; partial: boolean }>;
  /** Seis meses de calendário (Brasília); o último é parcial. Meses sem partida valem zero. */
  monthly: Array<{ month: string; matches: number; partial: boolean }>;
  peakHours: Array<{ hour: number; matches: number }>;
  inactivePlayers: Array<{ id: number; name: string | null; email: string | null; lastActivity: string }>;
  inactiveListTruncated: boolean;
};

type Conn = {
  query: (sql: string, params?: unknown[]) => Promise<any>;
  release?: () => void;
  destroy?: () => void;
};

const q = async (c: Conn, sql: string, params: unknown[] = []): Promise<any[]> => (await c.query(sql, params))[0] as any[];

/**
 * `now` e `getConnection` existem para os testes (datas determinísticas e falha de banco). Em produção, o padrão.
 */
export async function getPlayerOverview(
  now: Date = new Date(),
  getConnection: () => Promise<Conn | null> = getAdminConnection as () => Promise<Conn | null>,
): Promise<PlayerOverview> {
  const nowMs = now.getTime();
  const conn = await getConnection();
  if (!conn) throw new Error("Banco indisponível");
  // A conexão só volta ao pool se estiver exatamente como veio (fuso restaurado, sem transação aberta).
  let podeDevolver = true;
  let fusoOriginal: string | null = null;
  let emTransacao = false;
  let preparandoTransacao = false;
  try {
    fusoOriginal = String((await q(conn, "SELECT @@session.time_zone AS tz"))[0]?.tz ?? "");
    if (!fusoOriginal) throw new Error("Não foi possível ler o fuso da sessão");
    await conn.query("SET SESSION time_zone = '+00:00'");
    // Vale só para a próxima transação (sem SESSION): não sobra nada na conexão depois.
    // Entre este comando e o START bem-sucedido a conexão guarda um "próximo isolamento" pendente: se algo falhar
    // nesse intervalo o estado é indeterminado e a conexão é destruída, nunca devolvida ao pool.
    preparandoTransacao = true;
    await conn.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    await conn.query("START TRANSACTION WITH CONSISTENT SNAPSHOT");
    preparandoTransacao = false;
    emTransacao = true;

    const T = utcText(nowMs);
    const cutoff = utcText(nowMs - INACTIVE_AFTER_DAYS * DAY_MS);
    const d1 = utcText(nowMs - DAY_MS);
    const d7 = utcText(nowMs - 7 * DAY_MS);
    const d30 = utcText(nowMs - 30 * DAY_MS);

    const weeks = lastWeeks(nowMs);
    const months = lastMonths(nowMs);
    const calendarStartMs = Math.min(brtMidnightMs(weeks[0]), brtMidnightMs(`${months[0]}-01`));
    const since = utcText(calendarStartMs);

    // 1) Totais e lista de inativos numa só leitura: a última partida de cada jogador é agregada uma vez (tabela
    //    derivada interna do MySQL, sem permissão extra) e os totais saem de funções de janela sobre todos os
    //    jogadores. Primeiro vêm os inativos (mais antigos primeiro); só eles voltam, no máximo 100 linhas.
    const ACT = "GREATEST(COALESCE(u.lastSignedIn, u.createdAt), COALESCE(p.ultima, u.createdAt))";
    const inactive = await q(conn, `
      SELECT u.id, u.name, u.email, ${ACT} < ? AS isInactive,
             DATE_FORMAT(${ACT}, '%Y-%m-%dT%H:%i:%sZ') AS lastIso,
             COUNT(*) OVER () AS total,
             SUM(${ACT} >= ?) OVER () AS active,
             SUM(p.uid IS NULL) OVER () AS neverPlayed
      FROM users u
      LEFT JOIN (
        SELECT uid, MAX(at) AS ultima FROM (
          SELECT userId AS uid, MAX(playedAt) AS at FROM matches WHERE playedAt <= ? GROUP BY userId
          UNION ALL SELECT player1Id, MAX(playedAt) FROM onlineMatches WHERE playedAt <= ? GROUP BY player1Id
          UNION ALL SELECT player2Id, MAX(playedAt) FROM onlineMatches WHERE playedAt <= ? GROUP BY player2Id
        ) x GROUP BY uid
      ) p ON p.uid = u.id
      ORDER BY (${ACT} >= ?) ASC, ${ACT} ASC, u.id ASC
      LIMIT ${INACTIVE_LIST_LIMIT}`, [cutoff, cutoff, T, T, T, cutoff]);
    const totals = inactive.length ? [inactive[0]] : [];

    // 2) Períodos móveis e horários de pico: no máximo 30 dias, agrupado em cada tabela antes de somar.
    const perSql = (table: string) => `
      SELECT HOUR(DATE_SUB(playedAt, INTERVAL 3 HOUR)) AS h, COUNT(*) AS c30,
             SUM(playedAt >= ?) AS c1, SUM(playedAt >= ?) AS c7, SUM(playedAt >= ?) AS c15
      FROM ${table} WHERE playedAt >= ? AND playedAt <= ? GROUP BY h`;
    const perParams = [d1, d7, cutoff, d30, T];
    const per = [
      ...(await q(conn, perSql("matches"), perParams)),
      ...(await q(conn, perSql("onlineMatches"), perParams)),
    ];

    // 3) Partidas por dia civil de Brasília, só no intervalo das semanas e meses mostrados.
    const dailySql = (table: string) => `
      SELECT DATE_FORMAT(DATE_SUB(playedAt, INTERVAL 3 HOUR), '%Y-%m-%d') AS d, COUNT(*) AS c
      FROM ${table} WHERE playedAt >= ? AND playedAt <= ? GROUP BY d`;
    const daily = [
      ...(await q(conn, dailySql("matches"), [since, T])),
      ...(await q(conn, dailySql("onlineMatches"), [since, T])),
    ];

    // 4) Cadastros por dia civil de Brasília.
    const created = await q(conn, `
      SELECT DATE_FORMAT(DATE_SUB(createdAt, INTERVAL 3 HOUR), '%Y-%m-%d') AS d, COUNT(*) AS c
      FROM users WHERE createdAt >= ? AND createdAt <= ? GROUP BY d`,
      [since, T]);

    await conn.query("COMMIT");
    emTransacao = false;

    const first = totals[0];
    const total = Number(first?.total ?? 0);
    const active = Number(first?.active ?? 0);
    const inactiveRows = inactive.filter(r => Number(r.isInactive) === 1);
    const periodsSum = (k: string) => per.reduce((a, r) => a + Number(r[k] || 0), 0);

    const weekMatches = new Map<string, number>();
    const monthMatches = new Map<string, number>();
    for (const r of daily) {
      const day = String(r.d);
      const c = Number(r.c);
      weekMatches.set(mondayOf(day), (weekMatches.get(mondayOf(day)) ?? 0) + c);
      monthMatches.set(day.slice(0, 7), (monthMatches.get(day.slice(0, 7)) ?? 0) + c);
    }
    const weekNew = new Map<string, number>();
    for (const r of created) {
      const k = mondayOf(String(r.d));
      weekNew.set(k, (weekNew.get(k) ?? 0) + Number(r.c));
    }
    // A semana de calendário mais antiga pode começar antes de `since` só se o mês mais antigo começar depois dela;
    // o intervalo `since` é o menor dos dois inícios, então cobre as oito semanas inteiras.

    return {
      inactiveAfterDays: INACTIVE_AFTER_DAYS,
      generatedAt: now.toISOString(),
      players: { total, active, inactive: total - active, neverPlayed: Number(first?.neverPlayed ?? 0) },
      periods: { day: periodsSum("c1"), week: periodsSum("c7"), fortnight: periodsSum("c15"), month: periodsSum("c30") },
      weekly: weeks.map((w, i) => ({ week: w, matches: weekMatches.get(w) ?? 0, newPlayers: weekNew.get(w) ?? 0, partial: i === weeks.length - 1 })),
      monthly: months.map((m, i) => ({ month: m, matches: monthMatches.get(m) ?? 0, partial: i === months.length - 1 })),
      peakHours: Array.from(
        per.reduce((m, r) => m.set(Number(r.h), (m.get(Number(r.h)) ?? 0) + Number(r.c30)), new Map<number, number>()),
        ([hour, matches]) => ({ hour, matches }),
      ).sort((a, b) => a.hour - b.hour),
      inactivePlayers: inactiveRows.map(r => ({ id: Number(r.id), name: r.name ?? null, email: r.email ?? null, lastActivity: String(r.lastIso) })),
      inactiveListTruncated: total - active > inactiveRows.length,
    };
  } catch (error) {
    if (emTransacao) {
      try { await conn.query("ROLLBACK"); emTransacao = false; } catch { podeDevolver = false; }
    }
    throw error;
  } finally {
    // Restaura o fuso da sessão antes de devolver a conexão ao pool; sem garantia de limpeza, destrói a conexão.
    if (fusoOriginal) {
      try { await conn.query("SET SESSION time_zone = ?", [fusoOriginal]); } catch { podeDevolver = false; }
    }
    if (emTransacao || preparandoTransacao) podeDevolver = false;
    if (podeDevolver && fusoOriginal !== null) conn.release?.();
    else if (conn.destroy) conn.destroy();
    else conn.release?.();
  }
}
