import express from "express";
import fs from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ENV } from "./_core/env";
import { registerStorageProxy } from "./_core/storageProxy";
import { localStorageFilePath, localStorageOpen, localStoragePut } from "./storageLocal";
import { storageGet, storagePut } from "./storage";

let dir = "";
let outside = "";
let server: Server;
let base = "";
const previous = ENV.storageDir;

beforeAll(async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "truco-storage-"));
  dir = path.join(tmp, "arquivos");
  outside = path.join(tmp, "fora");
  await fs.mkdir(dir, { recursive: true });
  await fs.mkdir(outside, { recursive: true });
  await fs.writeFile(path.join(outside, "segredo.png"), "SEGREDO");
  ENV.storageDir = dir;
  const app = express();
  registerStorageProxy(app, {
    authenticate: async req => (req.headers["x-test-user"] === "campeao" ? { id: 42, role: "user" } : null),
    certificateOwnerId: async key => (key === "certificates/tournament-7-champion.pdf" ? 42 : null),
  });
  server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  ENV.storageDir = previous;
  await new Promise(resolve => server.close(resolve));
  await fs.rm(path.dirname(dir), { recursive: true, force: true });
});

describe("armazenamento local (VPS): gravação", () => {
  it("grava e devolve o endereço protegido /manus-storage/", async () => {
    const out = await storagePut("certificates/tournament-7-champion.pdf", Buffer.from("pdf"), "application/pdf");
    expect(out).toEqual({ key: "certificates/tournament-7-champion.pdf", url: "/manus-storage/certificates/tournament-7-champion.pdf" });
    expect(await fs.readFile(path.join(dir, "certificates/tournament-7-champion.pdf"), "utf8")).toBe("pdf");
    expect((await storageGet("/sponsors/abc123.png")).url).toBe("/manus-storage/sponsors/abc123.png");
  });
  it("recusa chaves que saem da pasta (texto)", async () => {
    for (const key of ["../fora.txt", "a/../../fora.txt", "/etc/passwd", "a//b", "", "a\\..\\b", "a\0b"]) {
      expect(localStorageFilePath(key)).toBeNull();
    }
    await expect(localStoragePut("../fora.txt", "x")).rejects.toThrow();
  });
  it("recusa gravar através de pasta que é link simbólico para fora", async () => {
    await fs.symlink(outside, path.join(dir, "sponsors-link"));
    await expect(localStoragePut("sponsors-link/novo.png", "x")).rejects.toThrow(/link simbólico/);
    expect(await fs.readdir(outside)).toEqual(["segredo.png"]);
  });
  it("R2-02: recusa a PRÓPRIA raiz (STORAGE_DIR) sendo link simbólico, na gravação e na leitura", async () => {
    const real = path.join(path.dirname(dir), "raiz-real");
    const link = path.join(path.dirname(dir), "raiz-link");
    await fs.mkdir(path.join(real, "sponsors"), { recursive: true });
    await fs.writeFile(path.join(real, "sponsors", "ja-existe.png"), "DADO");
    await fs.symlink(real, link);
    const anterior = ENV.storageDir;
    ENV.storageDir = link;
    try {
      await expect(localStoragePut("sponsors/novo123.png", "x")).rejects.toThrow(/raiz.*link simbólico/);
      expect(await localStorageOpen("sponsors/ja-existe.png")).toBeNull();
      expect(await fs.readdir(path.join(real, "sponsors"))).toEqual(["ja-existe.png"]);
    } finally {
      ENV.storageDir = anterior;
    }
  });
  it("R2-02: raiz que é arquivo comum (não pasta) também é recusada", async () => {
    const arquivo = path.join(path.dirname(dir), "raiz-arquivo");
    await fs.writeFile(arquivo, "x");
    const anterior = ENV.storageDir;
    ENV.storageDir = arquivo;
    try {
      await expect(localStoragePut("sponsors/novo456.png", "x")).rejects.toThrow();
    } finally {
      ENV.storageDir = anterior;
    }
  });
  it("R2-02: pasta intermediária trocada por link DEPOIS da primeira conferência é recusada antes de publicar", async () => {
    // simula a corrida de forma determinística: o 'mkdir' do próprio put é interceptado e troca a pasta por um link
    await fs.mkdir(path.join(dir, "corrida-dir"), { recursive: true });
    const mkdir = fs.mkdir;
    let trocou = false;
    (fs as { mkdir: typeof fs.mkdir }).mkdir = (async (...args: Parameters<typeof fs.mkdir>) => {
      const result = await mkdir(...args);
      if (!trocou && String(args[0]).endsWith("corrida-dir")) {
        trocou = true;
        await fs.rm(path.join(dir, "corrida-dir"), { recursive: true, force: true });
        await fs.symlink(outside, path.join(dir, "corrida-dir"));
      }
      return result;
    }) as typeof fs.mkdir;
    try {
      await expect(localStoragePut("corrida-dir/novo789.png", "x")).rejects.toThrow();
    } finally {
      (fs as { mkdir: typeof fs.mkdir }).mkdir = mkdir;
    }
    expect(trocou).toBe(true);
    expect(await fs.readdir(outside)).toEqual(["segredo.png"]);
  });
  it("gravações concorrentes da mesma chave terminam com um conteúdo inteiro e sem .tmp sobrando", async () => {
    const contents = Array.from({ length: 12 }, (_, i) => `conteudo-${i}-`.repeat(2000));
    await Promise.all(contents.map(c => localStoragePut("sponsors/corrida1.png", c)));
    const final = await fs.readFile(path.join(dir, "sponsors/corrida1.png"), "utf8");
    expect(contents).toContain(final);
    expect((await fs.readdir(path.join(dir, "sponsors"))).filter(n => n.endsWith(".tmp"))).toEqual([]);
  });
});

describe("armazenamento local (VPS): leitura e rota /manus-storage/", () => {
  it("não abre arquivo que é link simbólico para fora, nem pasta que é link", async () => {
    await fs.mkdir(path.join(dir, "sponsors"), { recursive: true });
    await fs.symlink(path.join(outside, "segredo.png"), path.join(dir, "sponsors", "roubo1.png"));
    expect(await localStorageOpen("sponsors/roubo1.png")).toBeNull();
    await fs.symlink(outside, path.join(dir, "sponsors2"));
    expect(await localStorageOpen("sponsors2/segredo.png")).toBeNull();
  });
  it("a rota entrega mídia pública com o tipo certo e nega o link simbólico com 404", async () => {
    await localStoragePut("sponsors/ok1234.png", Buffer.from([1, 2, 3]));
    const ok = await fetch(`${base}/manus-storage/sponsors/ok1234.png`);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toContain("image/png");
    expect(ok.headers.get("cache-control")).toBe("no-store");
    expect(Buffer.from(await ok.arrayBuffer())).toEqual(Buffer.from([1, 2, 3]));
    await fs.symlink(path.join(outside, "segredo.png"), path.join(dir, "sponsors", "roubo2.png"));
    const stolen = await fetch(`${base}/manus-storage/sponsors/roubo2.png`);
    expect(stolen.status).toBe(404);
    expect(await stolen.text()).not.toContain("SEGREDO");
  });
  it("no modo disco o certificado continua exigindo sessão do campeão", async () => {
    await localStoragePut("certificates/tournament-7-champion.pdf", "%PDF-fake");
    const semLogin = await fetch(`${base}/manus-storage/certificates/tournament-7-champion.pdf`);
    expect(semLogin.status).toBe(401);
    const campeao = await fetch(`${base}/manus-storage/certificates/tournament-7-champion.pdf`, { headers: { "x-test-user": "campeao" } });
    expect(campeao.status).toBe(200);
    expect(await campeao.text()).toBe("%PDF-fake");
  });
  it("chave desconhecida e arquivo que não existe dão 404", async () => {
    expect((await fetch(`${base}/manus-storage/generated/x.png`)).status).toBe(404);
    expect((await fetch(`${base}/manus-storage/sponsors/naoexiste.png`)).status).toBe(404);
  });
});
