/**
 * P3-003 (auditoria geral de 2026-12-07, main 9a209da): /api/health respondia "ok" sem consultar o banco.
 * Agora o corpo diz se o banco respondeu (`database`), e /api/health/ready responde 503 quando o banco
 * não responde, para quem precisa de uma checagem de prontidão. /api/health continua 200 (vivacidade):
 * um banco fora do ar não deve fazer a plataforma derrubar o servidor de quem está jogando.
 */
import express from "express";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { registerHealthRoutes } from "./healthCheck";

let close: () => void = () => undefined;
afterEach(() => close());

async function serve(pingDatabase: () => Promise<"ok" | "unavailable" | "not_configured">) {
  const app = express();
  registerHealthRoutes(app, { pingDatabase });
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", () => resolve()));
  close = () => server.close();
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe("P3-003: o health check confere o banco", () => {
  it("banco respondendo: /api/health ok e /api/health/ready 200", async () => {
    const base = await serve(async () => "ok");
    const health = await fetch(`${base}/api/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ status: "ok", database: "ok" });
    const ready = await fetch(`${base}/api/health/ready`);
    expect(ready.status).toBe(200);
    expect(await ready.json()).toMatchObject({ ready: true, database: "ok" });
  });

  it("banco fora do ar: /api/health diz degraded e /api/health/ready responde 503", async () => {
    const base = await serve(async () => "unavailable");
    const health = await fetch(`${base}/api/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ status: "degraded", database: "unavailable" });
    const ready = await fetch(`${base}/api/health/ready`);
    expect(ready.status).toBe(503);
    expect(await ready.json()).toMatchObject({ ready: false, database: "unavailable" });
  });

  it("a consulta ao banco que lança ou demora vira unavailable, sem pendurar a resposta", async () => {
    const base = await serve(() => new Promise(() => undefined));
    const started = Date.now();
    const ready = await fetch(`${base}/api/health/ready`);
    expect(ready.status).toBe(503);
    expect(Date.now() - started).toBeLessThan(4_000);
    close();
    const base2 = await serve(async () => { throw new Error("ECONNREFUSED"); });
    const health = await fetch(`${base2}/api/health`);
    expect(await health.json()).toMatchObject({ status: "degraded", database: "unavailable" });
  });
});
