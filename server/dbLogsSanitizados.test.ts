/**
 * Registros de erro internos de server/db.ts quando o comando de limpeza das contas de teste liga
 * `sanitizarLogsDeErro` (P3-084-R2-01 do GPT): o pool (falha ao criar e teste de conexão) e, no teste MySQL
 * (server/exclusaoConfirmar.mysql.test.ts), a limpeza do e-mail do pagador depois da desativação de uma conta.
 *
 * Sem MySQL: o pool é apontado para uma porta fechada (127.0.0.1:1) ou para uma URL que nem chega a ser aberta. Para cada
 * caminho há o CONTROLE com o modo desligado (o comportamento de sempre do jogo): o texto sensível aparece nele, o que
 * prova que o teste enxerga um vazamento e que o jogo não foi alterado.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inspect } from "node:util";
import { codigoSeguroDoErro } from "./erroSeguro";

const SAVED = { VITEST: process.env.VITEST, NODE_ENV: process.env.NODE_ENV, DATABASE_URL: process.env.DATABASE_URL, DATABASE_SSL: process.env.DATABASE_SSL };

function texto(spy: { mock: { calls: unknown[][] } }): string {
  return spy.mock.calls.map(args => args.map(a => (typeof a === "string" ? a : inspect(a, { depth: 4 }))).join(" ")).join("\n");
}

async function esperar(spy: { mock: { calls: unknown[][] } }) {
  for (let i = 0; i < 200 && spy.mock.calls.length === 0; i++) await new Promise(r => setTimeout(r, 25));
  expect(spy.mock.calls.length).toBeGreaterThan(0);
}

describe("codigoSeguroDoErro", () => {
  it("devolve só o código; procura também em cause (erro do drizzle); o resto é 'erro inesperado'", () => {
    expect(codigoSeguroDoErro({ code: "ER_ACCESS_DENIED_ERROR", message: "Access denied for user 'x'@'h'" })).toBe("ER_ACCESS_DENIED_ERROR");
    expect(codigoSeguroDoErro({ message: "Failed query: update ... params: a@b.com", cause: { code: "ER_SIGNAL_EXCEPTION", sqlMessage: "a@b.com" } })).toBe("ER_SIGNAL_EXCEPTION");
    for (const ruim of [null, undefined, "texto", 42, {}, { code: 7 }, { code: "minúsculo" }, { code: "A" }, { code: "ER_" + "X".repeat(60) }, { code: "ER_X\nAmeaça" }, { cause: { code: "x y" } }]) {
      expect(codigoSeguroDoErro(ruim)).toBe("erro inesperado");
    }
  });
});

describe("registros de erro do pool com sanitizarLogsDeErro", () => {
  let db: typeof import("./db");
  let aviso: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    vi.resetModules();
    delete process.env.VITEST;
    process.env.NODE_ENV = "development";
    process.env.DATABASE_SSL = "off";
    aviso = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    db = await import("./db");
  });

  afterEach(() => {
    db.sanitizarLogsDeErro(false);
    vi.restoreAllMocks();
    for (const [k, v] of Object.entries(SAVED)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("teste de conexão que falha (porta fechada): modo ligado registra só ECONNREFUSED; sem endereço, porta, usuário, senha nem banco", async () => {
    process.env.DATABASE_URL = "mysql://usuario-secreto:senha-secreta@127.0.0.1:1/banco-secreto";
    db.sanitizarLogsDeErro(true);
    expect(await db.getDb()).not.toBeNull();
    await esperar(aviso);
    const saida = texto(aviso);
    expect(saida).toContain("ECONNREFUSED");
    expect(saida).not.toMatch(/127\.0\.0\.1|usuario-secreto|senha-secreta|banco-secreto|:1\b/);
  });

  it("CONTROLE, modo desligado (como o jogo sempre foi): a mesma falha registra a mensagem com o endereço", async () => {
    process.env.DATABASE_URL = "mysql://usuario-secreto:senha-secreta@127.0.0.1:1/banco-secreto";
    expect(await db.getDb()).not.toBeNull();
    await esperar(aviso);
    expect(texto(aviso)).toContain("127.0.0.1");
  });

  it("falha ao criar o pool com URL inválida: modo ligado registra só ERR_INVALID_URL, sem o texto da URL", async () => {
    process.env.DATABASE_URL = "senha-secreta-sem-esquema";
    db.sanitizarLogsDeErro(true);
    expect(await db.getDb()).toBeNull();
    const saida = texto(aviso);
    expect(saida).toContain("Falha ao criar pool");
    expect(saida).toContain("ERR_INVALID_URL");
    expect(saida).not.toContain("senha-secreta");
  });

  it("CONTROLE, modo desligado: o objeto do erro, com a URL em `input`, é registrado como sempre", async () => {
    process.env.DATABASE_URL = "senha-secreta-sem-esquema";
    expect(await db.getDb()).toBeNull();
    expect(texto(aviso)).toContain("senha-secreta");
  });

  it("falha ao criar o pool com mensagem própria (SSL desligado em servidor remoto): modo ligado não registra o nome do servidor", async () => {
    process.env.DATABASE_URL = "mysql://usuario-secreto:senha-secreta@servidor-secreto.exemplo.com:3306/banco-secreto";
    db.sanitizarLogsDeErro(true);
    expect(await db.getDb()).toBeNull();
    const saida = texto(aviso);
    expect(saida).toContain("Falha ao criar pool");
    expect(saida).toContain("erro inesperado");
    expect(saida).not.toMatch(/servidor-secreto|usuario-secreto|senha-secreta|banco-secreto/);
  });

  it("CONTROLE, modo desligado: a mensagem com o nome do servidor continua sendo registrada", async () => {
    process.env.DATABASE_URL = "mysql://usuario-secreto:senha-secreta@servidor-secreto.exemplo.com:3306/banco-secreto";
    expect(await db.getDb()).toBeNull();
    expect(texto(aviso)).toContain("servidor-secreto");
  });

  it("o modo pode ser desligado de novo (o padrão do jogo é desligado)", async () => {
    process.env.DATABASE_URL = "senha-secreta-sem-esquema";
    db.sanitizarLogsDeErro(true);
    db.sanitizarLogsDeErro(false);
    await db.getDb();
    expect(texto(aviso)).toContain("senha-secreta");
  });
});
