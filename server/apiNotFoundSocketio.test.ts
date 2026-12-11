/**
 * P3-042-01 (rodada 2 do PR #42): a exceção `startsWith("/api/socketio")` deixava passar para a volta do
 * index.html (200, HTML) caminhos que só começam com o mesmo texto (/api/socketio-x, /api/socketioxyz) ou
 * /api/socketio sem a barra. O Socket.IO atende o caminho dele no servidor HTTP antes do Express, então a
 * exceção não é necessária. Servidor Express + Socket.IO de verdade, com a volta do index.html de produção.
 */
import express from "express";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Server } from "socket.io";
import { io as connectClient } from "socket.io-client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { serveStatic } from "./_core/vite";

describe("P3-042-01: só o caminho real do Socket.IO escapa do 404 de API", () => {
  let base = "";
  let dir = "";
  let io: Server;
  let http: ReturnType<typeof createServer>;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "spa-io-"));
    fs.writeFileSync(path.join(dir, "index.html"), "<!doctype html><title>Truco Meu Galo</title>");
    const app = express();
    serveStatic(app, dir);
    http = createServer(app);
    io = new Server(http, { path: "/api/socketio" });
    await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    io.close();
    await new Promise(resolve => http.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("caminhos parecidos com o do Socket.IO: 404 em JSON (GET e POST), nunca o index.html", async () => {
    for (const [method, route] of [["GET", "/api/socketio-x"], ["GET", "/api/socketioxyz/a"], ["POST", "/api/socketio-fake"], ["GET", "/api/socketio"]] as const) {
      const res = await fetch(`${base}${route}`, { method });
      expect(res.status, `${method} ${route}`).toBe(404);
      expect(res.headers.get("content-type"), route).toContain("application/json");
      expect(await res.text(), route).not.toContain("<title>Truco Meu Galo</title>");
    }
  });

  it("o handshake de verdade continua: polling e websocket conectam, e o cliente do socket.io é servido", async () => {
    const poll = await fetch(`${base}/api/socketio/?EIO=4&transport=polling`);
    expect(poll.status).toBe(200);
    expect(await poll.text()).toMatch(/^0\{"sid"/);
    for (const transport of ["polling", "websocket"] as const) {
      const client = connectClient(base, { path: "/api/socketio", transports: [transport], forceNew: true, reconnection: false });
      const connected = await new Promise<boolean>(resolve => {
        client.on("connect", () => resolve(true));
        client.on("connect_error", () => resolve(false));
      });
      client.close();
      expect(connected, transport).toBe(true);
    }
    const lib = await fetch(`${base}/api/socketio/socket.io.js`);
    expect(lib.status).toBe(200);
  });
});
