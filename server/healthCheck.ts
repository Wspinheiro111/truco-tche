import type { Express } from "express";
import { sql } from "drizzle-orm";
import { getDb } from "./db";
import { roomLockSummary } from "./roomLock";

export type DatabaseHealth = "ok" | "unavailable" | "not_configured";

const DB_PING_TIMEOUT_MS = 2_000;

/** `SELECT 1` no banco, com prazo: a resposta do health check nunca fica pendurada no banco. */
export async function pingDatabase(): Promise<DatabaseHealth> {
  if (!process.env.DATABASE_URL) return "not_configured";
  const database = await getDb();
  if (!database) return "unavailable";
  await database.execute(sql`SELECT 1`);
  return "ok";
}

async function databaseStatus(ping: () => Promise<DatabaseHealth>): Promise<DatabaseHealth> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      ping(),
      new Promise<DatabaseHealth>(resolve => { timer = setTimeout(() => resolve("unavailable"), DB_PING_TIMEOUT_MS); }),
    ]);
  } catch {
    return "unavailable";
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * P3-003: /api/health continua respondendo 200 (o processo está vivo), mas diz se o banco respondeu;
 * /api/health/ready responde 503 enquanto o banco não responde.
 */
export function registerHealthRoutes(app: Express, options: { pingDatabase?: () => Promise<DatabaseHealth> } = {}) {
  const ping = options.pingDatabase ?? pingDatabase;
  app.get("/api/health", async (_req, res) => {
    const database = await databaseStatus(ping);
    res.json({
      status: database === "unavailable" ? "degraded" : "ok",
      database,
      uptime: process.uptime(),
      timestamp: new Date().toISOString(),
      memory: process.memoryUsage().rss,
      // Filas por sala desta instância, sem códigos de sala (P3-23-09).
      roomQueues: roomLockSummary(),
    });
  });
  app.get("/api/health/ready", async (_req, res) => {
    const database = await databaseStatus(ping);
    const ready = database === "ok";
    res.status(ready ? 200 : 503).json({ ready, database, timestamp: new Date().toISOString() });
  });
}
