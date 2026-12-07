/**
 * Rodada 2 do PR #44 (reauditoria do GPT):
 *   P2-044-01: cada pedido a /api/health ou /api/health/ready abria uma consulta nova; o prazo de 2 s só
 *              cortava a resposta, a consulta seguia no banco (pool sem limite de fila).
 *   P3-044-02: sem DATABASE_URL, /api/health dizia "ok" enquanto /api/health/ready dizia 503.
 *   P3-044-03: a rota pública mostrava memória, tempo no ar e filas da instância.
 */
import express from "express";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createDatabaseProbe, registerHealthRoutes, type DatabaseHealth } from "./healthCheck";

const servers: Array<() => void> = [];
afterEach(() => { while (servers.length) servers.pop()!(); });

type Options = Parameters<typeof registerHealthRoutes>[1];
async function serve(options: Options) {
  const app = express();
  registerHealthRoutes(app, options);
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", () => resolve()));
  servers.push(() => server.close());
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe("P2-044-01: uma consulta de saúde por vez, com cache curto", () => {
  it("30 pedidos ao mesmo tempo, com o banco preso: uma consulta só, e todos respondem no prazo", async () => {
    let calls = 0;
    const base = await serve({ pingDatabase: () => { calls += 1; return new Promise<DatabaseHealth>(() => undefined); } });
    const started = Date.now();
    const answers = await Promise.all(Array.from({ length: 30 }, (_, i) => fetch(`${base}/api/health${i % 2 ? "/ready" : ""}`)));
    expect(Date.now() - started).toBeLessThan(4_000);
    expect(answers.filter(r => r.url.endsWith("/ready")).every(r => r.status === 503)).toBe(true);
    // Passado o prazo, novos pedidos também não abrem consulta nova enquanto a primeira não volta.
    await fetch(`${base}/api/health/ready`);
    expect(calls).toBe(1);
  });

  it("com o banco respondendo, pedidos seguidos dentro do cache não consultam de novo", async () => {
    let calls = 0;
    const base = await serve({ pingDatabase: async () => { calls += 1; return "ok"; } });
    for (let i = 0; i < 10; i++) expect((await fetch(`${base}/api/health/ready`)).status).toBe(200);
    expect(calls).toBe(1);
  });

  it("o cache vence: depois do prazo do cache, uma consulta nova", async () => {
    let clock = 0;
    let calls = 0;
    const probe = createDatabaseProbe(async () => { calls += 1; return "ok"; }, { cacheMs: 5_000, now: () => clock });
    await probe.status();
    clock = 4_999;
    await probe.status();
    expect(calls).toBe(1);
    clock = 5_000;
    await probe.status();
    expect(calls).toBe(2);
  });
});

describe("P3-044-02: sem banco configurado em produção, o health diz degraded", () => {
  it("produção sem DATABASE_URL: /api/health status degraded e /api/health/ready 503", async () => {
    const saved = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      const base = await serve({ pingDatabase: async () => "not_configured" });
      expect(await (await fetch(`${base}/api/health`)).json()).toMatchObject({ status: "degraded", database: "not_configured" });
      expect((await fetch(`${base}/api/health/ready`)).status).toBe(503);
    } finally {
      process.env.NODE_ENV = saved;
    }
  });

  it("desenvolvimento sem DATABASE_URL: status ok (normal no ambiente local)", async () => {
    const saved = process.env.NODE_ENV;
    process.env.NODE_ENV = "development";
    try {
      const base = await serve({ pingDatabase: async () => "not_configured" });
      expect(await (await fetch(`${base}/api/health`)).json()).toMatchObject({ status: "ok", database: "not_configured" });
    } finally {
      process.env.NODE_ENV = saved;
    }
  });
});

describe("P3-044-03: métricas da instância fora da rota pública", () => {
  const who = (role: string | null) => async () => (role ? { role } : null);

  it("/api/health não traz memória, tempo no ar nem filas", async () => {
    const base = await serve({ pingDatabase: async () => "ok" });
    const body = await (await fetch(`${base}/api/health`)).json();
    expect(Object.keys(body).sort()).toEqual(["database", "status", "timestamp"]);
  });

  it("/api/health/details: sem login 401, usuário comum 403, administrador recebe as métricas", async () => {
    expect((await fetch(`${await serve({ pingDatabase: async () => "ok", authenticate: who(null) })}/api/health/details`)).status).toBe(401);
    expect((await fetch(`${await serve({ pingDatabase: async () => "ok", authenticate: who("user") })}/api/health/details`)).status).toBe(403);
    const res = await fetch(`${await serve({ pingDatabase: async () => "ok", authenticate: who("admin") })}/api/health/details`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "ok", database: "ok", roomQueues: expect.anything() });
  });
});
