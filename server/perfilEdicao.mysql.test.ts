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
import { avatarProxyLimits, registerStorageProxy } from "./_core/storageProxy";
import { createAuthMysqlHarness, mysqlTestUrl } from "./authMysqlTestHarness";
import { avatarFileExists, resetAvatarSweepClock, startAvatarSweeper, stopAvatarSweeper, sweepOrphanAvatars } from "./avatarStorage";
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
    await fs.mkdir(path.join(dir, "avatars")); // já existe antes do primeiro envio: nenhum teste depende de outro ter criado a pasta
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
    return { id, ctx, api: editorFor(id, localAuthRouter.createCaller(ctx)), raw: localAuthRouter.createCaller(ctx) };
  }
  type Caller = ReturnType<typeof localAuthRouter.createCaller>;
  /** O editor de perfil do app: manda sempre o id da conta para a qual a janela foi aberta. */
  function editorFor(expectedUserId: number, raw: Caller) {
    return {
      updateProfile: (input: Omit<Parameters<Caller["updateProfile"]>[0], "expectedUserId">) => raw.updateProfile({ ...input, expectedUserId }),
      uploadAvatar: (input: { imageBase64: string }) => raw.uploadAvatar({ ...input, expectedUserId }),
      removeAvatar: () => raw.removeAvatar({ expectedUserId }),
    };
  }
  const files = async () => (await fs.readdir(path.join(dir, "avatars")).catch(() => [])).sort();
  const avatarKey = async (id: number) => (await h.row<{ avatarKey: string | null }>("SELECT avatarKey FROM users WHERE id = ?", [id])).avatarKey;
  const upload = (api: ReturnType<typeof editorFor>, buf = makeJpeg(500, 400)) => api.uploadAvatar({ imageBase64: buf.toString("base64") });

  it("sem sessão nenhuma das três operações funciona", async () => {
    const anon = localAuthRouter.createCaller(h.context("198.51.100.250").ctx);
    await expect(anon.updateProfile({ name: "Fulano", expectedUserId: 1 })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(anon.uploadAvatar({ imageBase64: makeJpeg(300, 300).toString("base64"), expectedUserId: 1 })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(anon.removeAvatar({ expectedUserId: 1 })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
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
      const ctx = h.context(ip, user!).ctx;
      const raw = localAuthRouter.createCaller(ctx);
      players.push({ id, ctx, api: editorFor(id, raw), raw });
    }
    const foto = makeJpeg(500, 400); // uma imagem só para todos os envios: criar uma por envio dobrava o tempo do teste
    let ok = 0, blocked = 0;
    for (let round = 0; round < 5 && blocked === 0; round++) {
      for (const p of players) {
        try { await upload(p.api, foto); ok++; } catch (e) { if ((e as { code?: string }).code === "TOO_MANY_REQUESTS") blocked++; else throw e; }
      }
    }
    expect(ok).toBe(30); // limite por IP: 30 por 10 minutos
    expect(blocked).toBeGreaterThan(0);
  }, 20_000); // 30 fotos processadas de verdade: numa máquina lenta passa dos 5 s padrão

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

  /** Deixa os arquivos da conta com idade para a varredura (ela poupa os gravados há menos de 15 minutos). */
  const envelhece = async (id: number) => {
    const old = new Date(Date.now() - 60 * 60 * 1000);
    for (const f of (await files()).filter(name => name.startsWith(`${id}-`))) await fs.utimes(path.join(dir, "avatars", f), old, old);
  };
  /** Com histórico financeiro, excluir a conta só a desativa (a linha fica, sem os dados pessoais). */
  const comHistorico = (id: number) => h.state.conn.execute("INSERT INTO pilasBalance (userId, balance, totalPurchased, totalSpent) VALUES (?, 5, 5, 0)", [id]);

  it("excluir a conta tira a foto, apagada ou só desativada: 404 na hora e a varredura apaga o arquivo", async () => {
    for (const mode of ["deleted", "anonymized"]) {
      const a = await newPlayer();
      const b = await newPlayer();
      const { avatarUrl } = await upload(a.api);
      const outra = await upload(b.api);
      if (mode === "anonymized") await comHistorico(a.id);
      const antes = await fetch(base + avatarUrl);
      expect([antes.status, antes.headers.get("cache-control")], mode).toEqual([200, "no-store"]); // quem já viu a foto não pode guardar cópia ...
      expect((await db.deleteUserById(a.id)).mode).toBe(mode);
      expect((await fetch(base + avatarUrl)).status, mode).toBe(404); // ... e o próximo pedido já não a recebe
      expect(await db.listLinkedAvatarKeys()).not.toContain(avatarUrl.replace("/manus-storage/", ""));
      const name = avatarUrl.replace("/manus-storage/avatars/", "");
      const old = new Date(Date.now() - 60 * 60 * 1000);
      await fs.utimes(path.join(dir, "avatars", name), old, old);
      await sweepOrphanAvatars(); // pode devolver a varredura já em andamento (disparada pelo envio) ...
      await sweepOrphanAvatars(); // ... então a segunda garante uma que começou depois
      expect(await files(), mode).not.toContain(name);
      expect((await fetch(base + outra.avatarUrl)).status, "a foto dos outros continua").toBe(200);
    }
  });

  it("conta desativada no meio de um envio: a foto nova não entra na conta e o arquivo não fica", async () => {
    const a = await newPlayer();
    await comHistorico(a.id);
    const put = vi.spyOn(storage, "storagePut");
    const real = db.replaceUserAvatar;
    vi.spyOn(db, "replaceUserAvatar").mockImplementationOnce(async (...args: Parameters<typeof real>) => {
      expect((await db.deleteUserById(a.id)).mode).toBe("anonymized"); // o arquivo já está no disco, falta vincular
      return real(...args);
    });
    await expect(upload(a.api)).rejects.toThrow("Conta inexistente");
    expect(await avatarKey(a.id)).toBeNull();
    expect(await files()).not.toContain((put.mock.calls[0][0] as string).replace("avatars/", ""));
  });

  const DISPUTAS = [
    // pedido, quem trava a conta primeiro, resposta ao pedido e arquivos da conta no disco até a varredura
    ["envio", "exclusão", "Conta inexistente", 1], // a foto nova é apagada na hora; fica a antiga, já sem vínculo
    ["envio", "pedido", "concluído", 1], // a antiga é apagada na troca; a nova perde o vínculo na exclusão
    ["remoção", "exclusão", "Conta inexistente", 1],
    ["remoção", "pedido", "concluído", 0],
  ] as const;
  it.each([
    ...DISPUTAS.map(caso => ["apagada", ...caso] as const),
    ...DISPUTAS.map(caso => ["só desativada", ...caso] as const),
  ])("conta %s: %s de foto e exclusão ao mesmo tempo, %s na frente (resposta: %s): nenhuma foto fica ligada à conta, nada é servido e nenhum arquivo sobra", async (fim, pedido, primeiro, resposta, noDisco) => {
    const a = await newPlayer();
    if (fim === "só desativada") await comHistorico(a.id);
    const { avatarUrl } = await upload(a.api);
    const real = db.replaceUserAvatar;
    const put = vi.spyOn(storage, "storagePut");
    let exclusao!: ReturnType<typeof db.deleteUserById>;
    const ordem = primeiro === "exclusão" ? (["exclusão", "pedido"] as const) : (["pedido", "exclusão"] as const);
    vi.spyOn(db, "replaceUserAvatar").mockImplementationOnce(async (...args: Parameters<typeof real>) => {
      let troca!: ReturnType<typeof real>;
      const partida = { exclusão: () => (exclusao = db.deleteUserById(a.id)), pedido: () => (troca = real(...args)) };
      await h.queueOnUserRow(a.id, ordem.map(quem => partida[quem]));
      return troca;
    });
    const resultado = await (pedido === "envio" ? upload(a.api) : a.api.removeAvatar()).then(() => "concluído", (e: Error) => e.message);
    expect(resultado).toBe(resposta);
    expect((await exclusao).mode).toBe(fim === "apagada" ? "deleted" : "anonymized");
    const [linhas] = await h.state.conn.query("SELECT avatarKey FROM users WHERE id = ?", [a.id]);
    expect(linhas).toEqual(fim === "apagada" ? [] : [{ avatarKey: null }]);
    const enderecos = [avatarUrl, ...put.mock.calls.map(c => `/manus-storage/${c[0]}`)];
    expect(enderecos).toHaveLength(pedido === "envio" ? 2 : 1);
    for (const url of enderecos) expect((await fetch(base + url)).status).toBe(404);
    const daConta = async () => (await files()).filter(f => f.startsWith(`${a.id}-`));
    expect(await daConta()).toHaveLength(noDisco);
    await envelhece(a.id);
    await sweepOrphanAvatars();
    await sweepOrphanAvatars();
    expect(await daConta()).toEqual([]);
  });

  const EDICAO = { name: "Nome Que Volta", phone: "(53) 99999-1234", state: "RS", city: "Pelotas" } as const;
  const SESSAO_ENCERRADA = { code: "UNAUTHORIZED", message: "Sessão encerrada. Entre de novo para continuar." };
  const conta = async (id: number, colunas = "name, phone, state, city, email, loginMethod") => (await h.state.conn.query(`SELECT ${colunas} FROM users WHERE id = ?`, [id]))[0];
  /** O que resta do titular: nenhuma linha, ou a linha da conta desativada sem nenhum dado dele. */
  const SEM_TITULAR = { apagada: [], "só desativada": [{ name: "Conta removida", phone: null, state: null, city: null, email: null, loginMethod: "removida" }] };

  it.each(["apagada", "só desativada"] as const)("conta %s com a edição do perfil a caminho: a edição é recusada e a conta fica como a exclusão deixou", async fim => {
    const a = await newPlayer(); // o pedido já passou pelo login: a conta dele é a de antes da exclusão
    if (fim === "só desativada") await comHistorico(a.id);
    await db.deleteUserById(a.id);
    const excluida = await conta(a.id, "*");
    await expect(a.api.updateProfile(EDICAO)).rejects.toMatchObject(SESSAO_ENCERRADA);
    expect(await conta(a.id, "*")).toEqual(excluida);
    expect(await conta(a.id)).toEqual(SEM_TITULAR[fim]);
  });

  it.each([
    ["apagada", "exclusão", "recusada"],
    ["apagada", "edição", "concluída"],
    ["só desativada", "exclusão", "recusada"],
    ["só desativada", "edição", "concluída"],
  ] as const)("conta %s: edição do perfil e exclusão ao mesmo tempo, %s na frente (edição %s): nenhum dado do titular fica", async (fim, primeiro, resposta) => {
    const a = await newPlayer();
    if (fim === "só desativada") await comHistorico(a.id);
    let exclusao!: ReturnType<typeof db.deleteUserById>;
    let edicao!: Promise<unknown>;
    const excluir = () => (exclusao = db.deleteUserById(a.id));
    const editar = () => (edicao = a.api.updateProfile(EDICAO));
    await h.queueOnUserRow(a.id, primeiro === "exclusão" ? [excluir, editar] : [editar, excluir]);
    if (resposta === "recusada") await expect(edicao).rejects.toMatchObject(SESSAO_ENCERRADA);
    else await expect(edicao).resolves.toMatchObject({ success: true });
    expect((await exclusao).mode).toBe(fim === "apagada" ? "deleted" : "anonymized");
    expect(await conta(a.id)).toEqual(SEM_TITULAR[fim]);
  });

  it("edições simultâneas da mesma conta ativa entram uma de cada vez: todas são gravadas, sem impasse, e fica uma delas inteira", async () => {
    const a = await newPlayer();
    const edicoes = [
      { ...EDICAO, name: "Ana Um" },
      { name: "Ana Dois", phone: "(11) 98888-0002", state: "SP", city: "Santos" },
      { name: "Ana Três", phone: "(48) 97777-0003", state: "SC", city: "Lages" },
    ] as const;
    const pedidos: Promise<unknown>[] = [];
    await h.queueOnUserRow(a.id, edicoes.map(dados => () => {
      const pedido = a.api.updateProfile(dados);
      pedidos.push(pedido);
      return pedido;
    }));
    for (const pedido of pedidos) await expect(pedido).resolves.toMatchObject({ success: true });
    const [gravada] = await conta(a.id, "name, phone, state, city") as unknown[];
    expect(edicoes).toContainEqual(gravada);
  });

  it("outra falha do banco na edição do perfil continua sendo falha: só a conta excluída recebe 'sessão encerrada'", async () => {
    const a = await newPlayer();
    vi.spyOn(db, "updateUserProfile").mockRejectedValueOnce(new Error("banco caiu"));
    await expect(a.api.updateProfile(EDICAO)).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR", message: "banco caiu" });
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

  // ── Rodada 3 ──────────────────────────────────────────────────────────────────────────────────────────────

  it("P2-89-R2-03: transação efetivada e erro na resposta: a foto nova fica (vinculada, no disco, servida)", async () => {
    const a = await newPlayer();
    const first = await upload(a.api);
    const real = db.replaceUserAvatar;
    vi.spyOn(db, "replaceUserAvatar").mockImplementationOnce(async (...args: Parameters<typeof real>) => {
      await real(...args); // o COMMIT aconteceu ...
      throw new Error("Connection lost: The server closed the connection."); // ... e a resposta se perdeu
    });
    const res = await upload(a.api);
    const key = await avatarKey(a.id);
    expect(res.avatarUrl).toBe(`/manus-storage/${key}`);
    expect(key).not.toBe(first.avatarUrl.replace("/manus-storage/", ""));
    expect(await files()).toContain(key!.replace("avatars/", ""));
    expect((await fetch(base + res.avatarUrl)).status).toBe(200);
    expect((await fetch(base + first.avatarUrl)).status).toBe(404); // a anterior, desvinculada, não é servida
  });

  it("P2-89-R2-03: erro sem efetivar: o arquivo novo é apagado com a linha travada e a foto atual segue", async () => {
    const a = await newPlayer();
    await upload(a.api);
    const key = await avatarKey(a.id);
    const filesBefore = await files();
    vi.spyOn(db, "replaceUserAvatar").mockRejectedValueOnce(new Error("Deadlock found when trying to get lock"));
    await expect(upload(a.api)).rejects.toThrow("Deadlock");
    expect(await avatarKey(a.id)).toBe(key);
    expect(await files()).toEqual(filesBefore);
  });

  it("P2-89-R2-03: sem como reconciliar (banco fora): o arquivo novo NÃO é apagado; fica para a varredura", async () => {
    const a = await newPlayer();
    const put = vi.spyOn(storage, "storagePut");
    vi.spyOn(db, "replaceUserAvatar").mockRejectedValueOnce(new Error("banco caiu"));
    vi.spyOn(db, "deleteAvatarIfUnlinked").mockRejectedValueOnce(new Error("banco continua fora"));
    const del = vi.spyOn(storage, "storageDelete");
    await expect(upload(a.api)).rejects.toThrow("banco caiu");
    const newKey = put.mock.calls.at(-1)![0] as string;
    expect(del).not.toHaveBeenCalled();
    expect(await files()).toContain(newKey.replace("avatars/", ""));
    expect(await avatarKey(a.id)).toBeNull();
    // depois, com o banco de volta e a idade vencida, a varredura recolhe (conferindo o vínculo com trava)
    vi.restoreAllMocks();
    const old = new Date(Date.now() - 60 * 60 * 1000);
    await fs.utimes(path.join(dir, newKey), old, old);
    await sweepOrphanAvatars();
    await sweepOrphanAvatars();
    expect(await files()).not.toContain(newKey.replace("avatars/", ""));
  });

  it("P2-89-R2-02: foto vinculada DEPOIS da foto da varredura e antes da exclusão não é apagada", async () => {
    const a = await newPlayer();
    const name = `${a.id}-cccccccccccccccc.jpg`;
    const key = `avatars/${name}`;
    await sweepOrphanAvatars(); // termina alguma varredura em andamento
    await fs.writeFile(path.join(dir, key), makeJpeg(256, 256));
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await fs.utimes(path.join(dir, key), old, old); // velha o bastante: a folga de 15 min não a protege
    const removed = await sweepOrphanAvatars(Date.now(), undefined, {
      // entre a listagem/leitura dos vínculos e a exclusão, um envio vincula exatamente esta foto
      afterSnapshot: async () => { await db.replaceUserAvatar(a.id, key, { fileExists: avatarFileExists }); },
    });
    expect(removed).toBe(0);
    expect(await avatarKey(a.id)).toBe(key);
    expect(await files()).toContain(name);
    expect((await fetch(`${base}/manus-storage/${key}`)).status).toBe(200);
  });

  it("P2-89-R2-02: com a varredura apagando (linha travada), a vinculação espera e depois recusa: nunca aponta para arquivo inexistente", async () => {
    const a = await newPlayer();
    const key = `avatars/${a.id}-dddddddddddddddd.jpg`;
    await fs.writeFile(path.join(dir, key), makeJpeg(256, 256));
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let entered!: () => void;
    const inside = new Promise<void>(resolve => { entered = resolve; });
    // a varredura confere (não vinculada) e começa a apagar com a linha do dono travada
    const sweeping = db.deleteAvatarIfUnlinked(key, async k => { entered(); await gate; await storage.storageDelete(k); });
    await inside;
    let settled = false;
    const linking = db.replaceUserAvatar(a.id, key, { fileExists: avatarFileExists }).finally(() => { settled = true; });
    linking.catch(() => undefined);
    await new Promise(resolve => setTimeout(resolve, 400));
    expect(settled).toBe(false); // bloqueada pela trava da varredura
    release();
    await expect(sweeping).resolves.toBe("unlinked");
    await expect(linking).rejects.toBeInstanceOf(db.AvatarFileMissingError);
    expect(await avatarKey(a.id)).toBeNull();
    expect(await files()).not.toContain(key.replace("avatars/", ""));
  });

  it("P2-89-R2-02: o envio cujo arquivo foi recolhido antes de vincular recebe CONFLICT e nada é gravado", async () => {
    const a = await newPlayer();
    vi.spyOn(storage, "storagePut").mockImplementationOnce(async () => ({ key: "x", url: "x" })); // arquivo "sumiu"
    await expect(upload(a.api)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await avatarKey(a.id)).toBeNull();
  });

  it("P3-89-R2-03: a varredura roda ao subir o servidor, sem depender de envios ou remoções", async () => {
    const a = await newPlayer();
    const name = `${a.id}-eeeeeeeeeeeeeeee.jpg`;
    await fs.writeFile(path.join(dir, "avatars", name), "x");
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await fs.utimes(path.join(dir, "avatars", name), old, old);
    await sweepOrphanAvatars(); // termina alguma em andamento
    // a de cima já apagou; recria para ver a do temporizador fazer o mesmo sozinha
    await fs.writeFile(path.join(dir, "avatars", name), "x");
    await fs.utimes(path.join(dir, "avatars", name), old, old);
    resetAvatarSweepClock();
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval"] });
    try {
      startAvatarSweeper();
      expect(vi.getTimerCount()).toBe(2); // a da subida (1 min) e a periódica (6 h)
      vi.advanceTimersByTime(60 * 1000);
    } finally {
      vi.useRealTimers();
      stopAvatarSweeper();
    }
    await sweepOrphanAvatars(); // devolve a varredura que o temporizador disparou
    expect(await files()).not.toContain(name);
  });

  it("P2-89-R2-01: no armazenamento da Manus a foto passa pelo servidor (sem redirecionar para URL assinada)", async () => {
    const a = await newPlayer();
    const { avatarUrl } = await upload(a.api);
    const key = avatarUrl.replace("/manus-storage/", "");
    const bytes = await fs.readFile(path.join(dir, key));
    const saved = { storageDir: ENV.storageDir, forgeApiUrl: ENV.forgeApiUrl, forgeApiKey: ENV.forgeApiKey };
    const realFetch = globalThis.fetch;
    let remote: () => Response = () => new Response(bytes, { headers: { "content-type": "image/jpeg", "content-length": String(bytes.length) } });
    const backendCalls: string[] = [];
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith(base)) return realFetch(input, init);
      backendCalls.push(url);
      if (url.includes("/v1/storage/presign/get")) return new Response(JSON.stringify({ url: "https://signed.example.test/obj?sig=1" }), { headers: { "content-type": "application/json" } });
      if (url.startsWith("https://signed.example.test/")) return remote();
      throw new Error("inesperado: " + url);
    });
    Object.assign(ENV, { storageDir: "", forgeApiUrl: "https://forge.example.test", forgeApiKey: "k" });
    try {
      const ok = await realFetch(base + avatarUrl, { redirect: "manual" });
      expect(ok.status).toBe(200);
      expect(ok.headers.get("location")).toBeNull();
      expect(ok.headers.get("content-type")).toMatch(/^image\/jpeg/);
      expect(ok.headers.get("cache-control")).toBe("no-store");
      expect(ok.headers.get("x-content-type-options")).toBe("nosniff");
      expect(Buffer.from(await ok.arrayBuffer()).equals(bytes)).toBe(true);

      // desvinculada: 404 sem nem pedir URL assinada
      backendCalls.length = 0;
      await h.state.conn.execute("UPDATE users SET avatarKey = NULL WHERE id = ?", [a.id]);
      expect((await realFetch(base + avatarUrl, { redirect: "manual" })).status).toBe(404);
      expect(backendCalls).toEqual([]);
      await h.state.conn.execute("UPDATE users SET avatarKey = ? WHERE id = ?", [key, a.id]);

      // objeto ausente no armazenamento: 404; resposta grande demais ou erro do armazenamento: 502, sem URL
      remote = () => new Response("", { status: 404 });
      expect((await realFetch(base + avatarUrl, { redirect: "manual" })).status).toBe(404);
      remote = () => new Response(Buffer.alloc(300 * 1024), { headers: { "content-length": String(300 * 1024) } });
      const big = await realFetch(base + avatarUrl, { redirect: "manual" });
      expect(big.status).toBe(502);
      expect(big.headers.get("location")).toBeNull();
      remote = () => new Response("", { status: 500 });
      expect((await realFetch(base + avatarUrl, { redirect: "manual" })).status).toBe(502);

      // as outras mídias públicas continuam como antes (redirecionamento 307 para a URL assinada)
      const media = await realFetch(`${base}/manus-storage/sponsors/abcdef12.png`, { redirect: "manual" });
      expect(media.status).toBe(307);
      expect(media.headers.get("location")).toBe("https://signed.example.test/obj?sig=1");
    } finally {
      Object.assign(ENV, saved);
      vi.unstubAllGlobals();
    }
  });

  // ── Rodada 4 ──────────────────────────────────────────────────────────────────────────────────────────────

  it("P2-89-R3-01: janela aberta para outra conta (troca de conta em outra aba): CONFLICT nas três operações, sem efeito nenhum", async () => {
    const a = await newPlayer();
    const b = await newPlayer();
    // a sessão do navegador passou a ser a de B, mas a janela foi aberta para A
    const stale = editorFor(a.id, b.raw);
    await upload(b.api);
    const before = await h.row<Record<string, unknown>>("SELECT * FROM users WHERE id = ?", [b.id]);
    const aBefore = await h.row<Record<string, unknown>>("SELECT * FROM users WHERE id = ?", [a.id]);
    const filesBefore = await files();
    const put = vi.spyOn(storage, "storagePut");
    const del = vi.spyOn(storage, "storageDelete");
    await expect(stale.updateProfile({ name: "Dados de A", city: "Pelotas", state: "RS", phone: "(53) 99999-0000" })).rejects.toMatchObject({ code: "CONFLICT" });
    for (let i = 0; i < 6; i++) await expect(upload(stale)).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(stale.removeAvatar()).rejects.toMatchObject({ code: "CONFLICT" });
    expect(put).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
    expect(await h.row<Record<string, unknown>>("SELECT * FROM users WHERE id = ?", [b.id])).toEqual(before);
    expect(await h.row<Record<string, unknown>>("SELECT * FROM users WHERE id = ?", [a.id])).toEqual(aBefore);
    expect(await files()).toEqual(filesBefore);
    // as 6 recusas não gastaram o limite de envios de B (a precondição vem antes da reserva)
    vi.restoreAllMocks();
    for (let i = 0; i < 4; i++) await upload(b.api);
    // e o id esperado nunca escolhe a conta: com o id certo, quem muda é sempre a da sessão
    await b.raw.updateProfile({ name: "Bia", expectedUserId: b.id });
    expect((await h.row<{ name: string }>("SELECT name FROM users WHERE id = ?", [b.id])).name).toBe("Bia");
    expect((await h.row<{ name: string }>("SELECT name FROM users WHERE id = ?", [a.id])).name).toBe(aBefore.name);
  });

  it("P2-89-R3-01: sem o id esperado a operação é recusada (o app sempre manda)", async () => {
    const a = await newPlayer();
    await expect(a.raw.updateProfile({ name: "Ana" } as never)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(a.raw.removeAvatar(undefined as never)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(upload(a.raw as never)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect((await h.row<{ avatarKey: string | null }>("SELECT avatarKey FROM users WHERE id = ?", [a.id])).avatarKey).toBeNull();
  });

  it("P3-89-R3-01: armazenamento remoto: corpo em pedaços sem Content-Length para no limite; URL assinada com prazo", async () => {
    const a = await newPlayer();
    const { avatarUrl } = await upload(a.api);
    const key = avatarUrl.replace("/manus-storage/", "");
    const bytes = await fs.readFile(path.join(dir, key));
    const saved = { storageDir: ENV.storageDir, forgeApiUrl: ENV.forgeApiUrl, forgeApiKey: ENV.forgeApiKey, timeoutMs: avatarProxyLimits.timeoutMs };
    const realFetch = globalThis.fetch;
    let pulls = 0;
    let presignSignal: AbortSignal | undefined;
    let presign: (init?: RequestInit) => Promise<Response> = async () => new Response(JSON.stringify({ url: "https://signed.example.test/obj" }));
    let remote: () => Response = () => new Response(null);
    const chunked = (chunk: Uint8Array, max: number) => new ReadableStream<Uint8Array>({
      pull(controller) { pulls++; if (pulls > max) controller.close(); else controller.enqueue(chunk); },
    });
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith(base)) return realFetch(input, init);
      if (url.includes("/v1/storage/presign/get")) { presignSignal = init?.signal ?? undefined; return presign(init); }
      return remote();
    });
    Object.assign(ENV, { storageDir: "", forgeApiUrl: "https://forge.example.test", forgeApiKey: "k" });
    try {
      // pedaços pequenos, sem Content-Length: entrega inteiro
      const half = Math.ceil(bytes.length / 2);
      let part = 0;
      remote = () => new Response(new ReadableStream<Uint8Array>({ pull(c) { if (part === 0) c.enqueue(bytes.subarray(0, half)); else if (part === 1) c.enqueue(bytes.subarray(half)); else c.close(); part++; } }));
      const ok = await realFetch(base + avatarUrl, { redirect: "manual" });
      expect(ok.status).toBe(200);
      expect(ok.headers.get("content-length")).toBe(String(bytes.length));
      expect(Buffer.from(await ok.arrayBuffer()).equals(bytes)).toBe(true);
      expect(presignSignal).toBeInstanceOf(AbortSignal); // a URL assinada da foto tem prazo

      // corpo sem fim, em pedaços de 64 KiB, sem Content-Length: 502 e a leitura para logo depois de 256 KiB
      pulls = 0;
      remote = () => new Response(chunked(new Uint8Array(64 * 1024), 10_000));
      const big = await realFetch(base + avatarUrl, { redirect: "manual" });
      expect(big.status).toBe(502);
      expect(big.headers.get("location")).toBeNull();
      expect(pulls).toBeLessThanOrEqual(8); // 5 pedaços passam do limite; nada além de um pouco de folga do stream
      await new Promise(resolve => setTimeout(resolve, 100));
      const pullsAfter = pulls;
      await new Promise(resolve => setTimeout(resolve, 200));
      expect(pulls).toBe(pullsAfter); // cancelado: ninguém continua lendo

      // URL assinada que não responde: 502 no prazo, sem redirecionar
      avatarProxyLimits.timeoutMs = 300;
      presign = init => new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)));
      const started = Date.now();
      const hung = await realFetch(base + avatarUrl, { redirect: "manual" });
      expect(hung.status).toBe(502);
      expect(Date.now() - started).toBeLessThan(5000);

      // as outras mídias não ganharam prazo novo nem mudaram de comportamento
      presign = async () => new Response(JSON.stringify({ url: "https://signed.example.test/obj" }));
      presignSignal = undefined;
      const media = await realFetch(`${base}/manus-storage/sponsors/abcdef12.png`, { redirect: "manual" });
      expect(media.status).toBe(307);
      expect(presignSignal).toBeUndefined();
    } finally {
      Object.assign(ENV, { storageDir: saved.storageDir, forgeApiUrl: saved.forgeApiUrl, forgeApiKey: saved.forgeApiKey });
      avatarProxyLimits.timeoutMs = saved.timeoutMs;
      vi.unstubAllGlobals();
    }
  });
});
