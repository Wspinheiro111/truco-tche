/**
 * P2-012 (auditoria geral de 2026-12-07, main 9a209da): a volta para o index.html (SPA) pegava também
 * caminhos de API inexistentes, que respondiam HTML com HTTP 200 e escondiam rotas quebradas. Um caminho
 * /api/... que nenhuma rota atendeu agora responde 404 em JSON; as telas do jogo continuam com o index.html.
 */
import express from "express";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { serveStatic } from "./_core/vite";

describe("P2-012: rota de API inexistente não recebe o index.html com 200", () => {
  let base = "";
  let close: () => void = () => undefined;
  let dir = "";

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "spa-"));
    fs.writeFileSync(path.join(dir, "index.html"), "<!doctype html><title>Truco Meu Galo</title>");
    const app = express();
    app.get("/api/health", (_req, res) => { res.json({ status: "ok" }); });
    serveStatic(app, dir);
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>(resolve => server.once("listening", () => resolve()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = () => server.close();
  });
  afterAll(() => { close(); fs.rmSync(dir, { recursive: true, force: true }); });

  it("GET /api/rota-que-nao-existe: 404 em JSON, sem HTML", async () => {
    const res = await fetch(`${base}/api/rota-que-nao-existe`);
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("application/json");
    const body = await res.text();
    expect(body).not.toContain("<title>Truco Meu Galo</title>");
  });

  it("POST /api/trpc-errado/x também é 404", async () => {
    const res = await fetch(`${base}/api/trpc-errado/x`, { method: "POST" });
    expect(res.status).toBe(404);
  });

  it("rotas de API existentes seguem respondendo", async () => {
    const res = await fetch(`${base}/api/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
  });

  it("as telas do jogo (sem /api) continuam com o index.html", async () => {
    for (const route of ["/", "/tournament/12", "/perfil", "/apix"]) {
      const res = await fetch(`${base}${route}`);
      expect(res.status, route).toBe(200);
      expect(await res.text()).toContain("<title>Truco Meu Galo</title>");
    }
  });
});
