import fs from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ENV } from "./_core/env";
import { avaliarMigracao, type MigrationReport } from "./migrarArquivos";
import { runMigrationCli, type MigrationDb } from "./migrarArquivosCli";

/**
 * R3-02: o comando de migração não pode dizer "sucesso" (código 0) com referência pendente, e a reescrita dos
 * patrocinadores só acontece com tudo resolvido e verificado, com ou sem --aceitar-pulados. Banco e origem são falsos.
 */
let tmp = "";
let repoVazio = "";
let manus: Server;
let origin = "";
const previous = ENV.storageDir;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
const PDF = Buffer.from("%PDF-1.4 certificado ficticio");

type Fake = MigrationDb & { queries: string[]; updates: unknown[][]; transacoes: string[] };
function fakeDb(sponsors: Array<{ id: number; mediaUrl: string }>, certificados: string[] = []): Fake {
  const queries: string[] = [];
  const updates: unknown[][] = [];
  const transacoes: string[] = [];
  return {
    queries, updates, transacoes,
    async query(sql: string, params?: unknown[]) {
      queries.push(sql);
      if (sql.startsWith("SELECT championCertificateKey")) return [certificados.map(k => ({ k }))];
      if (sql.startsWith("SELECT id, mediaUrl")) return [sponsors];
      if (sql.startsWith("UPDATE sponsors")) { updates.push(params ?? []); return [{}]; }
      throw new Error(`consulta inesperada: ${sql}`);
    },
    async beginTransaction() { transacoes.push("begin"); },
    async commit() { transacoes.push("commit"); },
    async rollback() { transacoes.push("rollback"); },
  };
}
const VPS = new URL("mysql://truco_app:x@127.0.0.1:38502/truco");
const quiet = { out: () => {}, err: () => {} };
function run(args: string[], db: Fake, extra: Partial<Parameters<typeof runMigrationCli>[0]> = {}) {
  return runMigrationCli({ args: ["--origem", origin, ...args], env: {}, databaseUrl: VPS, db, storageDir: ENV.storageDir, repoRoot: repoVazio, ...quiet, ...extra });
}

beforeAll(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "truco-migra-cli-"));
  repoVazio = path.join(tmp, "repo");
  await fs.mkdir(repoVazio, { recursive: true });
  manus = createServer((req, res) => {
    if (req.method !== "GET") { res.statusCode = 405; res.end(); return; }
    if (req.url === "/manus-storage/sponsors/abc123XY.png") { res.setHeader("content-type", "image/png"); res.end(PNG); return; }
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
beforeEach(async () => {
  ENV.storageDir = path.join(tmp, `destino-${Math.random().toString(36).slice(2)}`);
});

describe("comando de migração: código de saída e reescrita (R3-02)", () => {
  it("A: patrocinador sem chave reconhecida impede o sucesso (código 1), mesmo com --aceitar-pulados", async () => {
    const db = fakeDb([{ id: 1, mediaUrl: "/manus-storage/sponsors/abc123XY.png" }, { id: 7, mediaUrl: "https://outro.cdn/banner-sem-padrao.png" }]);
    const errs: string[] = [];
    const r = await run([], db, { err: t => errs.push(t) });
    expect(r.code).toBe(1);
    expect(errs.join("\n")).toMatch(/patrocinador\(es\) sem chave.*ids 7/);
    expect((await run(["--aceitar-pulados"], db)).code).toBe(1);
  });

  it("B: certificado existente sem credencial vira 'nao_verificado' (não 'ja_existe') e dá código 1 por padrão", async () => {
    const chave = "certificates/tournament-9-champion.pdf";
    await fs.mkdir(path.join(ENV.storageDir, "certificates"), { recursive: true });
    await fs.writeFile(path.join(ENV.storageDir, chave), PDF);
    const db = fakeDb([], [chave]);
    const r = await run([], db);
    expect(r.code).toBe(1);
    expect(r.report?.itens).toEqual([expect.objectContaining({ key: chave, status: "nao_verificado" })]);
    expect(r.report?.jaExistem).toBe(0);
    // --aceitar-pulados aceita no código de saída, mas o item continua registrado como não verificado
    const aceito = await run(["--aceitar-pulados"], db);
    expect(aceito.code).toBe(0);
    expect(aceito.report?.naoVerificados).toBe(1);
  });

  it("C: --aceitar-pulados NUNCA libera a reescrita: com certificado não verificado, nada é escrito (código 1)", async () => {
    const chave = "certificates/tournament-9-champion.pdf";
    await fs.mkdir(path.join(ENV.storageDir, "certificates"), { recursive: true });
    await fs.writeFile(path.join(ENV.storageDir, chave), PDF);
    const db = fakeDb([{ id: 1, mediaUrl: "https://cdn.antigo/x/sponsors/abc123XY.png" }], [chave]);
    const r = await run(["--reescrever-patrocinadores", "--aceitar-pulados"], db, { env: { MIGRACAO_BANCO_DESTINO: "127.0.0.1:38502/truco" } });
    expect(r.code).toBe(1);
    expect(db.updates).toEqual([]);
    expect(db.transacoes).toEqual([]);
  });

  it("C: com item pulado (chave fora das regras) também não reescreve, com ou sem --aceitar-pulados", async () => {
    const db = fakeDb([{ id: 1, mediaUrl: "https://cdn.antigo/x/sponsors/abc123XY.png" }], ["generated/fora-das-regras.png"]);
    for (const extra of [[], ["--aceitar-pulados"]]) {
      const r = await run(["--reescrever-patrocinadores", ...extra], db, { env: { MIGRACAO_BANCO_DESTINO: "127.0.0.1:38502/truco" } });
      expect(r.code).toBe(1);
    }
    expect(db.updates).toEqual([]);
  });

  it("tudo resolvido e verificado: reescreve numa transação e sai com 0", async () => {
    const db = fakeDb([{ id: 1, mediaUrl: "https://cdn.antigo/x/sponsors/abc123XY.png" }]);
    const r = await run(["--reescrever-patrocinadores"], db, { env: { MIGRACAO_BANCO_DESTINO: "127.0.0.1:38502/truco" } });
    expect(r.code).toBe(0);
    expect(r.reescritos).toBe(1);
    expect(db.updates).toEqual([["/manus-storage/sponsors/abc123XY.png", 1]]);
    expect(db.transacoes).toEqual(["begin", "commit"]);
  });

  it("travas do destino continuam: host remoto ou confirmação errada = código 2, sem consultar nem baixar nada", async () => {
    const db = fakeDb([{ id: 1, mediaUrl: "https://cdn.antigo/x/sponsors/abc123XY.png" }]);
    const remoto = await run(["--reescrever-patrocinadores"], db, { databaseUrl: new URL("mysql://u:p@gateway.tidb.example:4000/truco"), env: { MIGRACAO_BANCO_DESTINO: "gateway.tidb.example:4000/truco" } });
    expect(remoto.code).toBe(2);
    const semConfirmar = await run(["--reescrever-patrocinadores"], db, { env: { MIGRACAO_BANCO_DESTINO: "127.0.0.1:38502/outro" } });
    expect(semConfirmar.code).toBe(2);
    const simulando = await run(["--reescrever-patrocinadores", "--simular"], db, { env: { MIGRACAO_BANCO_DESTINO: "127.0.0.1:38502/truco" } });
    expect(simulando.code).toBe(2);
    expect(db.queries).toEqual([]);
  });

  it("simulação sem pendências sai com 0 e não altera nada", async () => {
    const db = fakeDb([{ id: 1, mediaUrl: "/manus-storage/sponsors/abc123XY.png" }]);
    const r = await run(["--simular"], db);
    expect(r.code).toBe(0);
    expect(r.report?.simulados).toBe(1);
    expect(db.updates).toEqual([]);
  });
});

describe("avaliarMigracao (decisão única)", () => {
  const base: MigrationReport = { total: 0, copiados: 0, jaExistem: 0, naoVerificados: 0, simulados: 0, falhas: 0, puladas: 0, itens: [] };
  it("falha e patrocinador sem chave nunca são flexibilizados; pulado e não verificado só no código de saída", () => {
    expect(avaliarMigracao({ ...base, falhas: 1 }, { patrocinadoresSemChave: [], aceitarPulados: true }).incompleto).toBe(true);
    expect(avaliarMigracao(base, { patrocinadoresSemChave: [3], aceitarPulados: true }).incompleto).toBe(true);
    const pulado = avaliarMigracao({ ...base, puladas: 1 }, { patrocinadoresSemChave: [], aceitarPulados: true });
    expect(pulado).toMatchObject({ incompleto: false, podeReescrever: false });
    const naoVerif = avaliarMigracao({ ...base, naoVerificados: 1 }, { patrocinadoresSemChave: [], aceitarPulados: true });
    expect(naoVerif).toMatchObject({ incompleto: false, podeReescrever: false });
    expect(avaliarMigracao(base, { patrocinadoresSemChave: [] })).toMatchObject({ incompleto: false, podeReescrever: true });
  });
});
