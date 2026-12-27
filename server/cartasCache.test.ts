// Carta em branco (26/12): as imagens das cartas ficam 7 dias no aparelho; o resto do site segue sem prazo.
import express from "express";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, it } from "vitest";
import { serveStatic } from "./_core/vite";

let base = "";
let close: () => void = () => undefined;
let dir = "";
beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "cartas-"));
  fs.writeFileSync(path.join(dir, "index.html"), "<!doctype html>");
  fs.writeFileSync(path.join(dir, "game-runtime.js"), "1");
  for (const deck of ["cartas", "cartas2"]) {
    fs.mkdirSync(path.join(dir, deck));
    fs.writeFileSync(path.join(dir, deck, "copas-11.jpg"), "x");
  }
  const app = express();
  serveStatic(app, dir);
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>(done => server.once("listening", () => done()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = () => server.close();
});
afterAll(() => { close(); fs.rmSync(dir, { recursive: true, force: true }); });

const cache = async (url: string) => (await fetch(base + url)).headers.get("cache-control");

it("as cartas dos dois baralhos ficam 7 dias no aparelho", async () => {
  expect(await cache("/cartas/copas-11.jpg")).toBe("public, max-age=604800");
  expect(await cache("/cartas2/copas-11.jpg")).toBe("public, max-age=604800");
});

it("o jogo, a página e uma carta que não existe não ficam guardados", async () => {
  for (const url of ["/game-runtime.js", "/", "/cartas2/nao-existe.jpg"]) expect(await cache(url), url).toBe("public, max-age=0");
});
