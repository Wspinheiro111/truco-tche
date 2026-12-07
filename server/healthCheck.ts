import type { Express, Request } from "express";
import { sql } from "drizzle-orm";
import { getDb } from "./db";
import { roomLockSummary } from "./roomLock";

export type DatabaseHealth = "ok" | "unavailable" | "not_configured";

const DB_PING_TIMEOUT_MS = 2_000;
/** Por quanto tempo o resultado da consulta de saúde vale para os pedidos seguintes. */
const DB_PING_CACHE_MS = 5_000;

/** `SELECT 1` no banco. Quem chama põe prazo e cache (createDatabaseProbe). */
export async function pingDatabase(): Promise<DatabaseHealth> {
  if (!process.env.DATABASE_URL) return "not_configured";
  const database = await getDb();
  if (!database) return "unavailable";
  await database.execute(sql`SELECT 1`);
  return "ok";
}

export type DatabaseProbe = { status: () => Promise<DatabaseHealth> };

/**
 * P2-044-01 (rodada 2): o prazo da resposta não cancela a consulta no MySQL, e o pool espera conexão sem
 * limite de fila. Por isso a consulta de saúde é uma só por instância:
 *   - enquanto uma consulta está em andamento, todo pedido espera essa mesma consulta (nenhuma nova é aberta,
 *     mesmo que ela passe do prazo e fique presa no banco);
 *   - o resultado vale por `cacheMs` para os pedidos seguintes;
 *   - cada pedido responde em até `timeoutMs`; passado o prazo, responde "unavailable" sem abrir consulta nova.
 */
export function createDatabaseProbe(
  ping: () => Promise<DatabaseHealth> = pingDatabase,
  { timeoutMs = DB_PING_TIMEOUT_MS, cacheMs = DB_PING_CACHE_MS, now = () => Date.now() } = {},
): DatabaseProbe {
  let cached: { value: DatabaseHealth; at: number } | null = null;
  let inFlight: Promise<DatabaseHealth> | null = null;

  const start = () => {
    const run = (async () => {
      try {
        return await ping();
      } catch {
        return "unavailable" as const;
      }
    })();
    inFlight = run;
    void run.then(value => {
      cached = { value, at: now() };
      if (inFlight === run) inFlight = null;
    });
    return run;
  };

  return {
    async status() {
      if (cached && now() - cached.at < cacheMs) return cached.value;
      const pending = inFlight ?? start();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          pending,
          new Promise<DatabaseHealth>(resolve => { timer = setTimeout(() => resolve("unavailable"), timeoutMs); }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
  };
}

/** P3-044-02: sem DATABASE_URL em produção o servidor não está saudável; em desenvolvimento é normal. */
function overallStatus(database: DatabaseHealth): "ok" | "degraded" {
  if (database === "ok") return "ok";
  if (database === "not_configured" && process.env.NODE_ENV !== "production") return "ok";
  return "degraded";
}

export type HealthRouteOptions = {
  pingDatabase?: () => Promise<DatabaseHealth>;
  probe?: DatabaseProbe;
  /** Quem pede as métricas da instância; só administrador recebe. */
  authenticate?: (req: Request) => Promise<{ role: string } | null>;
};

const defaultAuthenticate = async (req: Request) => {
  const { sdk } = await import("./_core/sdk");
  try {
    const user = await sdk.authenticateRequest(req);
    return { role: user.role };
  } catch {
    return null;
  }
};

/**
 * P3-003: /api/health responde 200 enquanto o processo está vivo e diz se o banco respondeu;
 * /api/health/ready responde 503 enquanto o banco não está pronto.
 * Rodada 2: as duas rotas usam a mesma consulta compartilhada (P2-044-01); a rota pública não mostra
 * mais memória, tempo no ar nem filas (P3-044-03), que vão para /api/health/details, só para administrador.
 */
export function registerHealthRoutes(app: Express, options: HealthRouteOptions = {}) {
  const probe = options.probe ?? createDatabaseProbe(options.pingDatabase ?? pingDatabase);
  const authenticate = options.authenticate ?? defaultAuthenticate;
  app.get("/api/health", async (_req, res) => {
    const database = await probe.status();
    res.json({ status: overallStatus(database), database, timestamp: new Date().toISOString() });
  });
  app.get("/api/health/ready", async (_req, res) => {
    const database = await probe.status();
    const ready = database === "ok";
    res.status(ready ? 200 : 503).json({ ready, database, timestamp: new Date().toISOString() });
  });
  app.get("/api/health/details", async (req, res) => {
    const user = await authenticate(req).catch(() => null);
    if (!user) {
      res.status(401).json({ error: "login_required" });
      return;
    }
    if (user.role !== "admin") {
      res.status(403).json({ error: "forbidden" });
      return;
    }
    const database = await probe.status();
    res.set("Cache-Control", "no-store");
    res.json({
      status: overallStatus(database),
      database,
      uptime: process.uptime(),
      timestamp: new Date().toISOString(),
      memory: process.memoryUsage().rss,
      // Filas por sala desta instância, sem códigos de sala (P3-23-09).
      roomQueues: roomLockSummary(),
    });
  });
}
