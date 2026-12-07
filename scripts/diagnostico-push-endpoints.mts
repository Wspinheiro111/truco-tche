/**
 * P3-037-01 (rodada 2): relatório SÓ DE LEITURA das inscrições de notificação gravadas. Conta quantas estão
 * fora dos serviços de push aceitos (isAllowedPushEndpoint) e mostra só o host, nunca o endereço inteiro
 * (o endereço é a credencial do aparelho). Não apaga nem altera nada.
 *
 *   DATABASE_URL=mysql://... npx tsx scripts/diagnostico-push-endpoints.mts
 */
import mysql from "mysql2/promise";
import { isAllowedPushEndpoint } from "../server/pushEndpoint";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("defina DATABASE_URL");
const conn = await mysql.createConnection(url);
try {
  const [rows] = await conn.query("SELECT id, endpoint FROM pushSubscriptions");
  const list = rows as Array<{ id: number; endpoint: string }>;
  const byHost = new Map<string, { ok: number; quarantined: number }>();
  for (const row of list) {
    let host = "(endereço inválido)";
    try { host = new URL(row.endpoint).hostname; } catch { /* fica como inválido */ }
    const entry = byHost.get(host) ?? { ok: 0, quarantined: 0 };
    if (isAllowedPushEndpoint(row.endpoint)) entry.ok += 1; else entry.quarantined += 1;
    byHost.set(host, entry);
  }
  console.log(`Inscrições: ${list.length}`);
  for (const [host, n] of Array.from(byHost).sort((a, b) => b[1].quarantined - a[1].quarantined)) {
    console.log(`${host}: aceitas=${n.ok} quarentena=${n.quarantined}`);
  }
} finally {
  await conn.end();
}
