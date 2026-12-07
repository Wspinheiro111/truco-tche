/**
 * P1-002 (auditoria geral de 2026-12-07, main 9a209da): a rota /manus-storage/* pedia ao armazenamento uma URL
 * assinada para QUALQUER chave, com a credencial do servidor, sem saber quem pedia. O certificado do campeão
 * (`certificates/tournament-<id>-champion.pdf`, "armazenamento privado" no schema, e o socket só entrega a URL
 * ao campeão) ficava aberto para qualquer pessoa que adivinhasse o id do torneio, sem login.
 *
 * Agora a rota só atende chaves conhecidas: as imagens do jogo na raiz e as mídias de patrocinador são públicas;
 * o certificado exige a sessão do campeão daquele torneio (ou de um administrador); o resto responde 404 sem
 * consultar o armazenamento. (O fetch normaliza "/../" antes de enviar; os casos com ".." vão com a barra codificada, que o Express decodifica no parâmetro.)
 *
 * O armazenamento é um servidor falso local que devolve a URL assinada e anota cada chave pedida.
 */
import express from "express";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const forgeHits: string[] = [];
let forge: Server;
let app: express.Express;
let base = "";
let appServer: Server;

type Deps = { authenticate: (req: express.Request) => Promise<{ id: number; role: string } | null>; certificateOwnerId: (key: string) => Promise<number | null> };
// Dublês usados só pela versão corrigida (a main não recebe dependências e ignora este argumento).
const deps: Deps = {
  authenticate: async req => {
    const who = req.headers["x-test-user"];
    if (who === "campeao") return { id: 42, role: "user" };
    if (who === "outro") return { id: 43, role: "user" };
    if (who === "admin") return { id: 1, role: "admin" };
    return null;
  },
  certificateOwnerId: async key => (key === "certificates/tournament-7-champion.pdf" ? 42 : null),
};

beforeAll(async () => {
  forge = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://forge");
    forgeHits.push(url.searchParams.get("path") ?? "");
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ url: `https://bucket.example/signed/${encodeURIComponent(url.searchParams.get("path") ?? "")}` }));
  });
  await new Promise<void>(resolve => forge.listen(0, "127.0.0.1", resolve));
  process.env.BUILT_IN_FORGE_API_URL = `http://127.0.0.1:${(forge.address() as AddressInfo).port}`;
  process.env.BUILT_IN_FORGE_API_KEY = "chave-do-servidor";
  vi.resetModules();
  const { registerStorageProxy } = await import("./_core/storageProxy");
  app = express();
  (registerStorageProxy as (a: express.Express, d?: Deps) => void)(app, deps);
  appServer = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => appServer.once("listening", () => resolve()));
  base = `http://127.0.0.1:${(appServer.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise(resolve => appServer.close(resolve));
  await new Promise(resolve => forge.close(resolve));
});

const get = (path: string, user?: string) => fetch(`${base}${path}`, { redirect: "manual", headers: user ? { "x-test-user": user } : {} });

describe("P1-002: /manus-storage só entrega o que é público ou do próprio dono", () => {
  it("certificado do campeão sem login: recusado, e o armazenamento nem é consultado", async () => {
    forgeHits.length = 0;
    const res = await get("/manus-storage/certificates/tournament-7-champion.pdf");
    expect([401, 403, 404]).toContain(res.status);
    expect(res.headers.get("location")).toBeNull();
    expect(forgeHits).toEqual([]);
  });

  it("certificado com login de outro jogador: recusado", async () => {
    forgeHits.length = 0;
    const res = await get("/manus-storage/certificates/tournament-7-champion.pdf", "outro");
    expect([403, 404]).toContain(res.status);
    expect(forgeHits).toEqual([]);
  });

  it("certificado com a sessão do campeão: redireciona para a URL assinada", async () => {
    const res = await get("/manus-storage/certificates/tournament-7-champion.pdf", "campeao");
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain("certificates%2Ftournament-7-champion.pdf");
  });

  it("certificado com sessão de administrador: redireciona", async () => {
    expect((await get("/manus-storage/certificates/tournament-7-champion.pdf", "admin")).status).toBe(307);
  });

  it("certificado de torneio sem campeão gravado: recusado mesmo com login", async () => {
    expect([403, 404]).toContain((await get("/manus-storage/certificates/tournament-8-champion.pdf", "campeao")).status);
  });

  it("chaves fora da lista (backup, gerados, outras pastas, ..): 404 sem consultar o armazenamento", async () => {
    forgeHits.length = 0;
    for (const key of ["backups/dump.sql", "generated/1733550000000.png", "privado/contrato.pdf", "certificates%2F..%2Fsponsors%2Fx.png", "sponsors%2F..%2F..%2Fbackups%2Fdump.sql", "a/b/c.png", ".env"]) {
      const res = await get(`/manus-storage/${key}`);
      expect(res.status, key).toBe(404);
    }
    expect(forgeHits).toEqual([]);
  });

  it("as imagens do jogo (raiz) e as mídias de patrocinador continuam públicas", async () => {
    for (const key of ["gaucho-apartamento_3a16a879.png", "truco-tche-pwa-icon_ae86865a.png", "sponsors/AbC_12-xyz9Q.mp4", "sponsors/V1StGXR8_Z5j.jpeg"]) {
      const res = await get(`/manus-storage/${key}`);
      expect(res.status, key).toBe(307);
    }
  });
});
