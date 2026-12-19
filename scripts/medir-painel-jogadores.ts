/**
 * Mede o painel de jogadores do admin num banco descartável com volume: tempo da função, tempo de cada consulta e
 * EXPLAIN ANALYZE de cada uma (na 1ª execução). MEDIR_DIAS_A_FRENTE=60 empurra o "agora" para o futuro e deixa todos os
 * jogadores inativos (pior caso da lista de inativos: ordenar e cortar 30 mil linhas).
 *
 *   DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco_perf NODE_EXTRA_CA_CERTS=/tmp/mysql-ca.pem \
 *     pnpm tsx scripts/medir-painel-jogadores.ts
 *
 * Recusa rodar em host que não seja local.
 */
import { getAdminConnection } from "../server/db";
import { getPlayerOverview } from "../server/playerOverview";

const url = new URL(process.env.DATABASE_URL ?? "mysql://x@invalido/x");
if (!["127.0.0.1", "localhost"].includes(url.hostname)) throw new Error("Só em banco local descartável.");

let explicar = true;
let n = 0;
const porConsulta: Array<{ n: number; ms: number }> = [];
const instrumentada = async () => {
  const real = (await getAdminConnection())!;
  return {
    query: async (sql: string, params?: unknown[]) => {
      const consulta = /^\s*(WITH|SELECT)/i.test(sql) && !/@@session/i.test(sql);
      const t0 = performance.now();
      const r = await real.query(sql, params as never);
      if (consulta) {
        const ms = performance.now() - t0;
        const i = ++n;
        if (explicar) {
          const [rows] = await real.query(`EXPLAIN ANALYZE ${sql}`, params as never);
          console.log(`\n=== consulta ${i}: ${Math.round(ms)} ms ===`);
          console.log(String((rows as Array<Record<string, string>>)[0]["EXPLAIN"]).split("\n").slice(0, 12).map(l => l.slice(0, 190)).join("\n"));
        } else porConsulta.push({ n: i, ms });
      }
      return r;
    },
    release: () => real.release(),
  };
};

const now = new Date(Date.now() + Number(process.env.MEDIR_DIAS_A_FRENTE ?? 0) * 86_400_000);
const o = await getPlayerOverview(now, instrumentada as never);
console.log("\nresumo:", JSON.stringify({ players: o.players, periods: o.periods, inativosListados: o.inactivePlayers.length }));
explicar = false;
const tempos: number[] = [];
for (let i = 0; i < 6; i++) {
  n = 0;
  const t0 = performance.now();
  await getPlayerOverview(now, instrumentada as never);
  tempos.push(performance.now() - t0);
}
console.log("tempo total (ms), 6 execuções:", tempos.map(t => Math.round(t)).join(", "));
const media = new Map<number, number[]>();
for (const { n: i, ms } of porConsulta) media.set(i, [...(media.get(i) ?? []), ms]);
console.log("média por consulta (ms):", [...media].map(([i, v]) => `#${i}=${Math.round(v.reduce((a, b) => a + b, 0) / v.length)}`).join(" "));
process.exit(0);
