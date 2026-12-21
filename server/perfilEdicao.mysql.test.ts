/**
 * PR 89 (editar perfil e foto), contra um MySQL local de verdade e um disco de verdade (STORAGE_DIR temporário):
 * isolamento entre jogadores, campos que não podem mudar, upload com decodificação real, limite de envios,
 * troca e remoção apagando o arquivo, trocas simultâneas, falha do banco e do armazenamento, varredura de órfãs
 * e a rota pública servindo só a foto vinculada.
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco \
 *     NODE_EXTRA_CA_CERTS=/caminho/ca.pem pnpm vitest run server/perfilEdicao.mysql.test.ts
 */
import express from "express";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import jpeg from "jpeg-js";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ENV } from "./_core/env";
import { registerStorageProxy } from "./_core/storageProxy";
import { createAuthMysqlHarness, mysqlTestUrl } from "./authMysqlTestHarness";
import { resetAvatarSweepClock, sweepOrphanAvatars } from "./avatarStorage";
import * as db from "./db";
import { localAuthRouter } from "./localAuth";
import * as storage from "./storage";
import { makeJpeg, withExif } from "./perfilEdicao.test";

const TAG = `perfil-${Date.now()}`;
let counter = 0;

describe.skipIf(!mysqlTestUrl)("PR 89: editar perfil e foto (MySQL e disco reais)", () => {
  const h = createAuthMysqlHarness(TAG);
  const savedStorageDir = ENV.storageDir;
  let dir = "";
  let server: Server;
  let base = "";

  beforeAll(async () => {
    await h.setup();
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "avatars-"));
    ENV.storageDir = dir;
    const app = express();
    registerStorageProxy(app);
    server = app.listen(0, "127.0.0.1");
    await new Promise(resolve => server.once("listening", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise(resolve => server.close(resolve));
    ENV.storageDir = savedStorageDir;
    await fs.rm(dir, { recursive: true, force: true });
    await h.teardown();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    h.restoreMocks();
    resetAvatarSweepClock();
  });

  async function newPlayer() {
    const { id } = await h.addUser(`j${++counter}`);
    const user = await db.getUserById(id);
    // um IP por jogador: os limites por IP não misturam os testes
    const ctx = h.context(`198.51.100.${100 + counter}`, user!).ctx;
    return { id, ctx, api: localAuthRouter.createCaller(ctx) };
  }
  const files = async () => (await fs.readdir(path.join(dir, "avatars")).catch(() => [])).sort();
  const avatarKey = async (id: number) => (await h.row<{ avatarKey: string | null }>("SELECT avatarKey FROM users WHERE id = ?", [id])).avatarKey;
  const upload = (api: ReturnType<typeof localAuthRouter.createCaller>, buf = makeJpeg(500, 400)) => api.uploadAvatar({ imageBase64: buf.toString("base64") });

  it("sem sessão nenhuma das três operações funciona", async () => {
    const anon = localAuthRouter.createCaller(h.context("198.51.100.250").ctx);
    await expect(anon.updateProfile({ name: "Fulano" })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(anon.uploadAvatar({ imageBase64: makeJpeg(300, 300).toString("base64") })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(anon.removeAvatar()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });

  it("edita só a própria conta; e-mail, senha, papel e foto não mudam por updateProfile, e o outro jogador não é tocado", async () => {
    const a = await newPlayer();
    const b = await newPlayer();
    const before = await h.row<Record<string, unknown>>("SELECT email, pinHash, role, openId, avatarKey, name, city FROM users WHERE id = ?", [a.id]);
    const bBefore = await h.row<Record<string, unknown>>("SELECT * FROM users WHERE id = ?", [b.id]);
    const res = await a.api.updateProfile({
      name: "Ana Nova", phone: "(53) 99999-0000", state: "RS", city: "pelotas",
      // campos que o router não conhece: precisam ser ignorados
      ...({ email: "x@x.com", passwordHash: "x", role: "admin", id: b.id, userId: b.id, avatarKey: "avatars/1-0123456789abcdef.jpg" } as object),
    });
    expect(res.user.name).toBe("Ana Nova");
    const after = await h.row<Record<string, unknown>>("SELECT email, pinHash, role, openId, avatarKey, name, phone, state, city FROM users WHERE id = ?", [a.id]);
    expect(after).toMatchObject({ name: "Ana Nova", phone: "(53) 99999-0000", state: "RS", city: "Pelotas" });
    for (const k of ["email", "pinHash", "role", "openId", "avatarKey"]) expect(after[k], k).toEqual(before[k]);
    expect(await h.row<Record<string, unknown>>("SELECT * FROM users WHERE id = ?", [b.id])).toEqual(bBefore);
  });

  it("valida nome, estado (só as 27 UFs), cidade e telefone", async () => {
    const a = await newPlayer();
    await expect(a.api.updateProfile({ name: "A" })).rejects.toThrow();
    await expect(a.api.updateProfile({ name: "<b>x</b>" })).rejects.toThrow();
    await expect(a.api.updateProfile({ name: "Ana", state: "XX" })).rejects.toThrow();
    await expect(a.api.updateProfile({ name: "Ana", city: "<img>" })).rejects.toThrow();
    await expect(a.api.updateProfile({ name: "Ana", phone: "99999-0000" })).rejects.toThrow(/DDD/);
    await a.api.updateProfile({ name: "Ana", phone: "", state: null, city: null });
    expect(await h.row("SELECT phone, state, city FROM users WHERE id = ?", [a.id])).toEqual({ phone: null, state: null, city: null });
  });

  it("upload: grava um JPEG novo 256x256 sem EXIF, vincula à conta e a rota entrega só ela", async () => {
    const a = await newPlayer();
    const res = await upload(a.api, withExif(makeJpeg(900, 600)));
    const key = await avatarKey(a.id);
    expect(key).toMatch(new RegExp(`^avatars/${a.id}-[0-9a-f]{16}\\.jpg$`));
    expect(res.avatarUrl).toBe(`/manus-storage/${key}`);
    const stored = await fs.readFile(path.join(dir, key!));
    expect(stored.includes(Buffer.from("GPS-LAT"))).toBe(false);
    const decoded = jpeg.decode(stored, { useTArray: true });
    expect([decoded.width, decoded.height]).toEqual([256, 256]);
    const served = await fetch(base + res.avatarUrl);
    expect(served.status).toBe(200);
    expect(Buffer.from(await served.arrayBuffer()).equals(stored)).toBe(true);
    expect(served.headers.get("cache-control")).toBe("no-store");
  });

  it("recusas (imagem falsa, truncada, base64 ruim): 400, nada gravado, foto atual intacta", async () => {
    const a = await newPlayer();
    await upload(a.api);
    const key = await avatarKey(a.id);
    const filesBefore = await files();
    const good = makeJpeg(400, 400);
    for (const bad of [Buffer.from("<svg onload=alert(1)>".repeat(10)), good.subarray(0, 1000), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9, ...new Array(120).fill(1)])]) {
      await expect(upload(a.api, bad)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
    await expect(a.api.uploadAvatar({ imageBase64: "!".repeat(200) })).rejects.toThrow();
    expect(await avatarKey(a.id)).toBe(key);
    expect(await files()).toEqual(filesBefore);
  });

  it("limite: 5 envios por 10 minutos por conta; o 6º dá 429 e nem chega a gravar", async () => {
    const a = await newPlayer();
    for (let i = 0; i < 5; i++) await upload(a.api);
    const filesBefore = await files();
    const put = vi.spyOn(storage, "storagePut");
    await expect(upload(a.api)).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
    expect(put).not.toHaveBeenCalled();
    expect(await files()).toEqual(filesBefore);
    // a recusa por tamanho também gasta o limite (a reserva vem antes de decodificar)
    const b = await newPlayer();
    for (let i = 0; i < 5; i++) await b.api.uploadAvatar({ imageBase64: "A".repeat(200) }).catch(() => undefined);
    await expect(upload(b.api)).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
  });

  it("limite por IP: contas diferentes na mesma rede dividem o balde do IP", async () => {
    const ip = "198.51.100.231";
    const players = [] as Awaited<ReturnType<typeof newPlayer>>[];
    for (let i = 0; i < 7; i++) {
      const { id } = await h.addUser(`ip${++counter}`);
      const user = await db.getUserById(id);
      players.push({ id, ctx: h.context(ip, user!).ctx, api: localAuthRouter.createCaller(h.context(ip, user!).ctx) });
    }
    let ok = 0, blocked = 0;
    for (let round = 0; round < 5 && blocked === 0; round++) {
      for (const p of players) {
        try { await upload(p.api); ok++; } catch (e) { if ((e as { code?: string }).code === "TOO_MANY_REQUESTS") blocked++; else throw e; }
      }
    }
    expect(ok).toBe(30); // limite por IP: 30 por 10 minutos
    expect(blocked).toBeGreaterThan(0);
  });

  it("trocar apaga a foto anterior e o endereço antigo passa a dar 404", async () => {
    const a = await newPlayer();
    const first = await upload(a.api);
    const second = await upload(a.api);
    expect(first.avatarUrl).not.toBe(second.avatarUrl);
    expect(await files()).toContain(second.avatarUrl.replace("/manus-storage/avatars/", ""));
    expect(await files()).not.toContain(first.avatarUrl.replace("/manus-storage/avatars/", ""));
    expect((await fetch(base + first.avatarUrl)).status).toBe(404);
    expect((await fetch(base + second.avatarUrl)).status).toBe(200);
  });

  it("remover tira o vínculo, apaga o arquivo e a rota dá 404; remover sem foto não falha", async () => {
    const a = await newPlayer();
    const { avatarUrl } = await upload(a.api);
    await a.api.removeAvatar();
    expect(await avatarKey(a.id)).toBeNull();
    expect(await files()).not.toContain(avatarUrl.replace("/manus-storage/avatars/", ""));
    expect((await fetch(base + avatarUrl)).status).toBe(404);
    await expect(a.api.removeAvatar()).resolves.toMatchObject({ success: true });
  });

  it("foto desvinculada que ainda existe no disco NÃO é servida (a rota confere o vínculo)", async () => {
    const a = await newPlayer();
    const { avatarUrl } = await upload(a.api);
    const key = avatarUrl.replace("/manus-storage/", "");
    await h.state.conn.execute("UPDATE users SET avatarKey = NULL WHERE id = ?", [a.id]); // desvínculo "por fora"
    expect(await files()).toContain(key.replace("avatars/", ""));
    expect((await fetch(base + avatarUrl)).status).toBe(404);
  });

  it("trocas e remoções simultâneas: no fim há no máximo UMA foto no disco e ela é a vinculada", async () => {
    for (let round = 0; round < 3; round++) {
      const a = await newPlayer();
      await Promise.all([upload(a.api), upload(a.api), a.api.removeAvatar(), upload(a.api)]);
      const key = await avatarKey(a.id);
      const mine = (await files()).filter(name => name.startsWith(`${a.id}-`));
      expect(mine).toEqual(key ? [key.replace("avatars/", "")] : []);
    }
  });

  it("falha do banco depois de gravar no armazenamento: o arquivo novo é apagado e a foto atual segue valendo", async () => {
    const a = await newPlayer();
    await upload(a.api);
    const key = await avatarKey(a.id);
    const filesBefore = await files();
    vi.spyOn(db, "replaceUserAvatar").mockRejectedValueOnce(new Error("banco caiu"));
    await expect(upload(a.api)).rejects.toThrow("banco caiu");
    expect(await avatarKey(a.id)).toBe(key);
    expect(await files()).toEqual(filesBefore);
  });

  it("falha do armazenamento: erro, nada vinculado", async () => {
    const a = await newPlayer();
    vi.spyOn(storage, "storagePut").mockRejectedValueOnce(new Error("disco cheio"));
    await expect(upload(a.api)).rejects.toThrow("disco cheio");
    expect(await avatarKey(a.id)).toBeNull();
  });

  it("falha ao apagar a foto antiga não derruba a troca; a varredura recolhe depois", async () => {
    const a = await newPlayer();
    const first = await upload(a.api);
    vi.spyOn(storage, "storageDelete").mockRejectedValueOnce(new Error("sem permissão"));
    const second = await upload(a.api);
    const oldName = first.avatarUrl.replace("/manus-storage/avatars/", "");
    expect(await files()).toContain(oldName); // sobrou
    expect((await fetch(base + first.avatarUrl)).status).toBe(404); // mas não é servida
    vi.restoreAllMocks();
    // a folga de 15 minutos protege fotos recém-gravadas; com a idade vencida, a varredura apaga só a órfã
    const old = new Date(Date.now() - 60 * 60 * 1000);
    await fs.utimes(path.join(dir, "avatars", oldName), old, old);
    const removed = await sweepOrphanAvatars();
    expect(removed).toBeGreaterThanOrEqual(1);
    expect(await files()).not.toContain(oldName);
    expect(await files()).toContain(second.avatarUrl.replace("/manus-storage/avatars/", ""));
  });

  it("varredura: nunca apaga foto vinculada nem órfã recém-gravada", async () => {
    const a = await newPlayer();
    const { avatarUrl } = await upload(a.api);
    const linked = avatarUrl.replace("/manus-storage/avatars/", "");
    const fresh = `${a.id}-aaaaaaaaaaaaaaaa.jpg`;
    const stale = `${a.id}-bbbbbbbbbbbbbbbb.jpg`;
    await fs.writeFile(path.join(dir, "avatars", fresh), "x");
    await fs.writeFile(path.join(dir, "avatars", stale), "x");
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await fs.utimes(path.join(dir, "avatars", linked), old, old); // vinculada e antiga: continua
    await fs.utimes(path.join(dir, "avatars", stale), old, old);
    await sweepOrphanAvatars(); // pode devolver a varredura já em andamento (disparada pelo envio) ...
    await sweepOrphanAvatars(); // ... então a segunda garante uma que começou depois dos arquivos acima
    const left = await files();
    expect(left).toContain(linked);
    expect(left).toContain(fresh);
    expect(left).not.toContain(stale);
  });

  it("a rota pública segue negando as outras pastas do armazenamento", async () => {
    await fs.mkdir(path.join(dir, "generated"), { recursive: true });
    await fs.writeFile(path.join(dir, "generated", "x.png"), "x");
    await fs.writeFile(path.join(dir, "avatars", "1-0123456789abcdef.png"), "x");
    expect((await fetch(`${base}/manus-storage/generated/x.png`)).status).toBe(404);
    expect((await fetch(`${base}/manus-storage/avatars/1-0123456789abcdef.png`)).status).toBe(404);
    expect((await fetch(`${base}/manus-storage/certificates/tournament-1-champion.pdf`)).status).toBe(401);
  });
});
