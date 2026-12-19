/**
 * Aniversariantes (PR 3) contra um MySQL de verdade e com a MESMA permissão da conta do aplicativo na VPS
 * (SELECT, INSERT, UPDATE, DELETE: sem CREATE), chamando os endpoints completos.
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco \
 *     pnpm vitest run --no-file-parallelism server/birthdayRouter.mysql.test.ts
 *
 * A tabela `birthdayProfiles` precisa existir (drizzle/manual/0030_aniversariantes.sql). As contas criadas pela suíte
 * são apagadas no fim (a cascata leva as linhas de aniversário).
 */
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import mysql from "mysql2/promise";
import type { TrpcContext } from "./_core/context";
import { createAuthMysqlHarness, mysqlTestUrl } from "./authMysqlTestHarness";
import * as db from "./db";
import { appRouter } from "./routers";
import { brToday, weekDates } from "./birthdayRules";

describe.skipIf(!mysqlTestUrl)("aniversariantes: endpoints com a conta limitada do aplicativo", () => {
  const tag = `an-${Date.now()}`;
  const h = createAuthMysqlHarness(tag);
  const conta = `an_app_${randomBytes(4).toString("hex")}`;
  const senha = randomBytes(12).toString("hex");
  const ids: Record<string, number> = {};

  const ctxDe = (id: number, role: "admin" | "user"): TrpcContext => ({
    user: { id, openId: `an-${tag}-${id}`, email: `u${id}-${tag}@example.test`, name: role, loginMethod: "email", role, createdAt: new Date(), updatedAt: new Date(), lastSignedIn: new Date() } as NonNullable<TrpcContext["user"]>,
    req: { protocol: "https", headers: {} } as TrpcContext["req"],
    res: { clearCookie: () => {} } as TrpcContext["res"],
  });
  const como = (nome: string, role: "admin" | "user" = "user") => appRouter.createCaller(ctxDe(ids[nome], role));
  const anonimo = () => appRouter.createCaller({ user: null, req: { protocol: "https", headers: {} } as TrpcContext["req"], res: { clearCookie: () => {} } as TrpcContext["res"] });

  const hoje = () => brToday();
  /** Data de nascimento em 1990 com o mesmo dia e mês de `data` (AAAA-MM-DD). */
  const nasceuNoDiaDe = (data: string, ano = 1990) => `${ano}-${data.slice(5)}`;
  const nomesNaSemana = async (quem: string) => (await como(quem).birthday.thisWeek()).map(x => x.firstName);

  beforeAll(async () => {
    await h.setup();
    const banco = new URL(mysqlTestUrl!).pathname.replace(/^\//, "");
    const [existe] = await h.state.conn.query("SHOW TABLES LIKE 'birthdayProfiles'");
    if (!(existe as unknown[]).length) throw new Error("Falta a tabela birthdayProfiles: rode drizzle/manual/0030_aniversariantes.sql no MySQL de teste.");
    await h.state.conn.query(`CREATE USER '${conta}'@'%' IDENTIFIED BY '${senha}'`);
    await h.state.conn.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON \`${banco}\`.* TO '${conta}'@'%'`);
    ids.admin = (await h.addUser("admin", { role: "admin" })).id;
    ids.ana = (await h.addUser("ana")).id;
    ids.beto = (await h.addUser("beto")).id;
    ids.caio = (await h.addUser("caio")).id;
    ids.dani = (await h.addUser("dani")).id;
    // O harness dá o nome "Teste <chave>" a todos; aqui cada conta ganha um nome completo, para provar que só o primeiro sai.
    const nomes: Record<string, string> = { ana: "Ana Souza", beto: "Beto Lima", caio: "Caio Mendes", dani: "Dani Rocha" };
    for (const [chave, nome] of Object.entries(nomes)) await h.state.conn.query("UPDATE users SET name = ? WHERE id = ?", [nome, ids[chave]]);
    const u = new URL(mysqlTestUrl!);
    u.username = conta;
    u.password = senha;
    process.env.DATABASE_URL = u.toString();
  });
  afterAll(async () => {
    await h.state.conn.query(`DROP USER IF EXISTS '${conta}'@'%'`);
    await h.teardown();
  });

  it("a conta de teste tem exatamente as permissões do aplicativo (sem CREATE)", async () => {
    const [grants] = await h.state.conn.query(`SHOW GRANTS FOR '${conta}'@'%'`);
    expect(JSON.stringify(grants)).toMatch(/GRANT SELECT, INSERT, UPDATE, DELETE ON/);
    expect(JSON.stringify(grants)).not.toMatch(/ALL PRIVILEGES|CREATE/);
    const c = await mysql.createConnection(process.env.DATABASE_URL!);
    try {
      await expect(c.query("CREATE TABLE nao_pode (x INT)")).rejects.toMatchObject({ code: "ER_TABLEACCESS_DENIED_ERROR" });
    } finally { await c.end(); }
  });

  it("visitante não lê nem grava nada; o painel é só do administrador", async () => {
    await expect(anonimo().birthday.getMine()).rejects.toThrow();
    await expect(anonimo().birthday.thisWeek()).rejects.toThrow();
    await expect(anonimo().birthday.saveMine({ birthDate: "1990-01-01", showOnMural: true })).rejects.toThrow();
    await expect(como("ana").birthday.adminOverview()).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("recusa data inválida e menor de 18 anos, e nada fica guardado", async () => {
    const t = hoje();
    const menor = `${Number(t.slice(0, 4)) - 17}-${t.slice(5)}`.replace("-02-29", "-02-28");
    await expect(como("ana").birthday.saveMine({ birthDate: "1990-02-30", showOnMural: true })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(como("ana").birthday.saveMine({ birthDate: "2999-01-01", showOnMural: true })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(como("ana").birthday.saveMine({ birthDate: menor, showOnMural: true })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(como("ana").birthday.saveMine({ birthDate: menor, showOnMural: false })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await como("ana").birthday.getMine()).toEqual({ birthDate: null, showOnMural: false });
    const [linhas] = await h.state.conn.query("SELECT COUNT(*) AS n FROM birthdayProfiles WHERE userId = ?", [ids.ana]);
    expect((linhas as Array<{ n: number }>)[0].n).toBe(0);
  });

  it("quem faz 18 anos hoje já pode entrar; quem faz 18 amanhã ainda não", async () => {
    const t = hoje();
    const anoHoje = Number(t.slice(0, 4));
    const hoje18 = `${anoHoje - 18}-${t.slice(5)}`.replace("-02-29", "-02-28");
    await como("beto").birthday.saveMine({ birthDate: hoje18, showOnMural: true });
    expect((await como("beto").birthday.getMine()).birthDate).toBe(hoje18);
    await como("beto").birthday.removeMine();
    const amanha = new Date(Date.parse(`${t}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
    const amanha18 = `${anoHoje - 18}-${amanha.slice(5)}`;
    await expect(como("beto").birthday.saveMine({ birthDate: amanha18, showOnMural: true })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("só aparece na semana quem autorizou, e só com primeiro nome e dia", async () => {
    const t = hoje();
    await como("ana").birthday.saveMine({ birthDate: nasceuNoDiaDe(t), showOnMural: true });
    await como("caio").birthday.saveMine({ birthDate: nasceuNoDiaDe(t), showOnMural: false });
    const semana = await como("beto").birthday.thisWeek();
    const ana = semana.find(x => x.firstName.startsWith("Ana"));
    expect(ana).toBeDefined();
    expect(ana!.isToday).toBe(true);
    expect(Object.keys(ana!).sort()).toEqual(["day", "firstName", "isToday", "month", "weekday"]);
    expect(JSON.stringify(semana)).not.toMatch(/Souza|1990|@|Caio/);
    expect(semana.map(x => x.firstName)).not.toContain("Caio");
  });

  it("autorização é revogável e a data pode ser trocada; fora da semana não aparece", async () => {
    const t = hoje();
    const dias = weekDates(t);
    const foraDaSemana = new Date(Date.parse(`${dias[0]}T00:00:00Z`) - 3 * 86400000).toISOString().slice(0, 10);
    await como("ana").birthday.saveMine({ birthDate: nasceuNoDiaDe(foraDaSemana), showOnMural: true });
    expect((await nomesNaSemana("beto")).some(n => n.startsWith("Ana"))).toBe(false);
    await como("ana").birthday.saveMine({ birthDate: nasceuNoDiaDe(dias[3]), showOnMural: true });
    expect((await nomesNaSemana("beto")).some(n => n.startsWith("Ana"))).toBe(true);
    await como("ana").birthday.saveMine({ birthDate: nasceuNoDiaDe(dias[3]), showOnMural: false });
    expect((await nomesNaSemana("beto")).some(n => n.startsWith("Ana"))).toBe(false);
    expect(await como("ana").birthday.getMine()).toEqual({ birthDate: nasceuNoDiaDe(dias[3]), showOnMural: false });
  });

  it("o domingo e o sábado da semana entram (pontas inclusivas) e o dia seguinte não", async () => {
    const dias = weekDates(hoje());
    const antes = new Date(Date.parse(`${dias[0]}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
    const depois = new Date(Date.parse(`${dias[6]}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
    await como("ana").birthday.saveMine({ birthDate: nasceuNoDiaDe(dias[0]), showOnMural: true });
    await como("caio").birthday.saveMine({ birthDate: nasceuNoDiaDe(dias[6]), showOnMural: true });
    await como("dani").birthday.saveMine({ birthDate: nasceuNoDiaDe(depois), showOnMural: true });
    let nomes = await nomesNaSemana("beto");
    expect(nomes.some(n => n.startsWith("Ana"))).toBe(true);
    expect(nomes).toContain("Caio");
    expect(nomes).not.toContain("Dani");
    await como("dani").birthday.saveMine({ birthDate: nasceuNoDiaDe(antes), showOnMural: true });
    nomes = await nomesNaSemana("beto");
    expect(nomes).not.toContain("Dani");
  });

  it("menor que já estava gravado nunca aparece (filtro do banco e conferência do servidor)", async () => {
    const t = hoje();
    const menor = `${Number(t.slice(0, 4)) - 15}-${t.slice(5)}`.replace("-02-29", "-02-28");
    // Grava direto, como se a regra de idade tivesse sido burlada: a Home ainda assim não mostra.
    await h.state.conn.query(
      "INSERT INTO birthdayProfiles (userId, birthDate, showOnMural, consentAt) VALUES (?, ?, 1, NOW()) ON DUPLICATE KEY UPDATE birthDate = VALUES(birthDate), showOnMural = 1",
      [ids.dani, menor],
    );
    expect(await nomesNaSemana("beto")).not.toContain("Dani");
  });

  it("o painel mostra números e a mesma lista da Home", async () => {
    await como("dani").birthday.saveMine({ birthDate: "1991-06-15", showOnMural: false }); // informou, mas não autorizou
    const painel = await como("admin", "admin").birthday.adminOverview();
    const [[contagem]] = (await h.state.conn.query(
      "SELECT COUNT(*) AS registered, SUM(showOnMural = 1) AS visible, SUM(showOnMural = 0) AS ocultos FROM birthdayProfiles",
    )) as unknown as [[{ registered: string | number; visible: string | number; ocultos: string | number }]];
    expect(Number(contagem.ocultos)).toBeGreaterThanOrEqual(1); // sem ao menos um que não autorizou, a contagem não distingue nada
    expect(painel.registered).toBe(Number(contagem.registered));
    expect(painel.visible).toBe(Number(contagem.visible));
    expect(painel.visible).toBeLessThan(painel.registered);
    expect(painel.week.map(x => x.firstName)).toEqual((await como("beto").birthday.thisWeek()).map(x => x.firstName));
    expect(JSON.stringify(painel)).not.toMatch(/@|Souza/);
  });

  it("remover apaga a linha; apagar a conta apaga o aniversário (sem e com histórico financeiro)", async () => {
    await como("caio").birthday.removeMine();
    expect(await como("caio").birthday.getMine()).toEqual({ birthDate: null, showOnMural: false });
    await como("caio").birthday.removeMine(); // repetir não dá erro

    // Conta sem histórico financeiro: apagada, a linha vai junto.
    await como("beto").birthday.saveMine({ birthDate: "1985-06-15", showOnMural: true });
    expect((await db.deleteUserById(ids.beto)).mode).toBe("deleted");
    const [a] = await h.state.conn.query("SELECT COUNT(*) AS n FROM birthdayProfiles WHERE userId = ?", [ids.beto]);
    expect((a as Array<{ n: number }>)[0].n).toBe(0);

    // Conta com histórico financeiro: só desativada, mas o aniversário (dado pessoal) some mesmo assim.
    await como("ana").birthday.saveMine({ birthDate: "1985-06-15", showOnMural: true });
    await h.state.conn.query("INSERT INTO pilasBalance (userId, balance, totalPurchased, totalSpent) VALUES (?, 5, 5, 0)", [ids.ana]);
    expect((await db.deleteUserById(ids.ana)).mode).toBe("anonymized");
    const [b] = await h.state.conn.query("SELECT COUNT(*) AS n FROM birthdayProfiles WHERE userId = ?", [ids.ana]);
    expect((b as Array<{ n: number }>)[0].n).toBe(0);
  });
});
