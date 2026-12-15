import fs from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ENV } from "./_core/env";
import { extractClientKeys, keyFromSponsorUrl, migrateFiles } from "./migrarArquivos";

let tmp = "";
let manus: Server;
let origin = "";
const hits: string[] = [];
const PNG = (n: number) => Buffer.from([0x89, 0x50, 0x4e, 0x47, n]);
const previous = ENV.storageDir;

beforeAll(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "truco-migra-"));
  ENV.storageDir = path.join(tmp, "destino");
  manus = createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    if (req.method !== "GET") { res.statusCode = 405; res.end(); return; }
    if (req.url === "/manus-storage/gaiteira_f4a9fc88.png") { res.setHeader("content-type", "image/png"); res.end(PNG(9)); return; }
    if (req.url === "/manus-storage/sponsors/abc123XY.png") { res.setHeader("content-type", "image/png"); res.end(PNG(1)); return; }
    if (req.url === "/manus-storage/cert-falso.pdf") { res.setHeader("content-type", "application/pdf"); res.end("%PDF-1.4 teste"); return; }
    if (req.url === "/manus-storage/vazio_00000000.png") { res.setHeader("content-type", "image/png"); res.end(); return; }
    if (req.url === "/manus-storage/html_11111111.png") { res.setHeader("content-type", "text/html"); res.end("<html>"); return; }
    res.statusCode = 404; res.end("nao");
  });
  await new Promise<void>(r => manus.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(manus.address() as AddressInfo).port}`;
});
afterAll(async () => {
  ENV.storageDir = previous;
  await new Promise(r => manus.close(r));
  await fs.rm(tmp, { recursive: true, force: true });
});

describe("migração dos arquivos da Manus", () => {
  it("acha chaves no cliente e em endereços de patrocinador", () => {
    expect(extractClientKeys('a("/manus-storage/gaiteira_f4a9fc88.png") b(`/manus-storage/sponsors/abc123XY.png`)')).toEqual(["gaiteira_f4a9fc88.png", "sponsors/abc123XY.png"]);
    expect(keyFromSponsorUrl("https://cdn.exemplo.com/x/sponsors/abc123XY.png")).toBe("sponsors/abc123XY.png");
    expect(keyFromSponsorUrl("/manus-storage/sponsors/abc123XY.mp4")).toBe("sponsors/abc123XY.mp4");
    expect(keyFromSponsorUrl("https://cdn.exemplo.com/outra/coisa.png")).toBeNull();
  });
  it("simular não grava nem pede nada à Manus", async () => {
    const r = await migrateFiles({ keys: ["gaiteira_f4a9fc88.png"], origin, dryRun: true });
    expect(r.simulados).toBe(1);
    expect(hits).toEqual([]);
    await expect(fs.readdir(ENV.storageDir)).rejects.toThrow();
  });
  it("copia, confere integridade, é idempotente e só lê da Manus", async () => {
    const keys = ["gaiteira_f4a9fc88.png", "sponsors/abc123XY.png"];
    const r = await migrateFiles({ keys, origin });
    expect(r).toMatchObject({ copiados: 2, falhas: 0 });
    expect(r.itens[0].sha256).toMatch(/^[0-9a-f]{64}$/);
    expect([...await fs.readFile(path.join(ENV.storageDir, "gaiteira_f4a9fc88.png"))]).toEqual([...PNG(9)]);
    const again = await migrateFiles({ keys, origin });
    expect(again).toMatchObject({ copiados: 0, jaExistem: 2 });
    expect(hits.every(h => h.startsWith("GET "))).toBe(true);
  });
  it("aponta órfãos: inexistente, vazio e HTML são falhas; chave fora das regras e certificado sem credencial são pulados", async () => {
    const r = await migrateFiles({ keys: ["nao-existe_22222222.png", "vazio_00000000.png", "html_11111111.png", "generated/x.png", "certificates/tournament-7-champion.pdf"], origin });
    const por = Object.fromEntries(r.itens.map(i => [i.key, i.status]));
    expect(por).toEqual({
      "nao-existe_22222222.png": "falhou", "vazio_00000000.png": "falhou", "html_11111111.png": "falhou",
      "generated/x.png": "pulado", "certificates/tournament-7-champion.pdf": "pulado",
    });
    expect(r.falhas).toBe(3);
  });
  it("certificado com credencial usa a assinatura do armazenamento (privado)", async () => {
    const forge = createServer((req, res) => {
      const u = new URL(req.url ?? "/", "http://f");
      res.setHeader("content-type", "application/json");
      if (req.headers.authorization !== "Bearer segredo-teste") { res.statusCode = 401; res.end("{}"); return; }
      res.end(JSON.stringify({ url: `${origin}/manus-storage/cert-falso.pdf?assinado=${encodeURIComponent(u.searchParams.get("path") ?? "")}` }));
    });
    await new Promise<void>(r => forge.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(forge.address() as AddressInfo).port}`;
    const r = await migrateFiles({ keys: ["certificates/tournament-7-champion.pdf"], origin, forge: { url, apiKey: "segredo-teste" }, fetchFn: ((input: any, init: any) => fetch(String(input).replace(/\?assinado=.*/, ""), init)) as typeof fetch });
    await new Promise(res => forge.close(res));
    expect(r.copiados).toBe(1);
  });
  it("R2-04: arquivo local vazio ou que não é PNG NÃO conta como já existe (falha, e só é trocado com a opção)", async () => {
    await fs.mkdir(path.join(ENV.storageDir, "sponsors"), { recursive: true });
    await fs.writeFile(path.join(ENV.storageDir, "sponsors", "abc123XY.png"), "");
    await fs.writeFile(path.join(ENV.storageDir, "gaiteira_f4a9fc88.png"), "<html>erro</html>");
    const r = await migrateFiles({ keys: ["gaiteira_f4a9fc88.png", "sponsors/abc123XY.png"], origin });
    expect(r.jaExistem).toBe(0);
    expect(r.falhas).toBe(2);
    expect(r.itens.every(i => i.status === "falhou" && /inválido/.test(i.motivo ?? ""))).toBe(true);
    expect(await fs.readFile(path.join(ENV.storageDir, "gaiteira_f4a9fc88.png"), "utf8")).toBe("<html>erro</html>");
    const fixed = await migrateFiles({ keys: ["gaiteira_f4a9fc88.png", "sponsors/abc123XY.png"], origin, replaceInvalid: true });
    expect(fixed).toMatchObject({ copiados: 2, falhas: 0 });
    expect([...await fs.readFile(path.join(ENV.storageDir, "gaiteira_f4a9fc88.png"))]).toEqual([...PNG(9)]);
  });
  it("R2-04: arquivo local válido mas diferente da origem é falha (não 'já existe'); trocado só com a opção", async () => {
    await fs.writeFile(path.join(ENV.storageDir, "gaiteira_f4a9fc88.png"), PNG(77));
    const r = await migrateFiles({ keys: ["gaiteira_f4a9fc88.png"], origin });
    expect(r).toMatchObject({ jaExistem: 0, falhas: 1 });
    expect(r.itens[0].motivo).toMatch(/diferente da origem/);
    const fixed = await migrateFiles({ keys: ["gaiteira_f4a9fc88.png"], origin, replaceInvalid: true });
    expect(fixed.copiados).toBe(1);
  });
  it("R2-04: baixado que não é PNG (truncado/texto) é recusado antes de gravar", async () => {
    const naoPng = createServer((_req, res) => { res.setHeader("content-type", "image/png"); res.end("nao sou png"); });
    await new Promise<void>(r => naoPng.listen(0, "127.0.0.1", r));
    const o = `http://127.0.0.1:${(naoPng.address() as AddressInfo).port}`;
    const r = await migrateFiles({ keys: ["invalido_33333333.png"], origin: o });
    await new Promise(res => naoPng.close(res));
    expect(r.falhas).toBe(1);
    await expect(fs.access(path.join(ENV.storageDir, "invalido_33333333.png"))).rejects.toThrow();
  });
  it("R2-04: a simulação confere o arquivo local sem baixar nada", async () => {
    const antes = hits.length;
    const r = await migrateFiles({ keys: ["gaiteira_f4a9fc88.png"], origin, dryRun: true });
    // R3-02: na simulação o arquivo local NÃO é comparado com a origem, então não conta como "já existe"
    expect(r).toMatchObject({ jaExistem: 0, simulados: 1 });
    expect(r.itens[0].motivo).toMatch(/será comparado com a origem/);
    expect(hits.length).toBe(antes);
  });
});
