import { afterEach, describe, expect, it } from "vitest";
import { getMachineRanking, getRanking } from "./db";

// O ranking distingue "banco indisponível" de "ninguém no filtro": com DATABASE_URL
// configurada e o pool sem abrir, a consulta falha com uma mensagem para o jogador,
// em vez de devolver uma lista vazia que a tela mostraria como "nenhum jogador".
describe("getRanking sem conexão com o banco", () => {
  const saved = {
    VITEST: process.env.VITEST,
    NODE_ENV: process.env.NODE_ENV,
    DATABASE_URL: process.env.DATABASE_URL,
  };
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("banco configurado mas o pool não abre: indisponível", async () => {
    delete process.env.VITEST;
    process.env.NODE_ENV = "development";
    process.env.DATABASE_URL = "isto-nao-e-uma-url"; // createPool falha ao ler a URL
    await expect(getRanking({ state: "RS" })).rejects.toThrow(
      "Não foi possível carregar o ranking agora."
    );
    // O ranking contra a máquina (P1-001) segue a mesma regra.
    await expect(getMachineRanking({ state: "RS" })).rejects.toThrow(
      "Não foi possível carregar o ranking agora."
    );
  });

  it("sem DATABASE_URL (ferramentas locais): lista vazia", async () => {
    delete process.env.VITEST;
    process.env.NODE_ENV = "development";
    delete process.env.DATABASE_URL;
    await expect(getRanking()).resolves.toEqual([]);
  });

  it("dentro dos testes: lista vazia, sem tocar em banco", async () => {
    process.env.DATABASE_URL = "mysql://x:y@127.0.0.1:1/z";
    await expect(getRanking()).resolves.toEqual([]);
  });
});
