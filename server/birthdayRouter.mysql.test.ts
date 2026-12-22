/**
 * Aniversariantes (PR 3) contra um MySQL de verdade e com a MESMA permissão da conta do aplicativo na VPS
 * (SELECT, INSERT, UPDATE, DELETE: sem CREATE), chamando os endpoints completos.
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco \
 *     pnpm vitest run --no-file-parallelism server/birthdayRouter.mysql.test.ts
 *
 * A tabela `birthdayProfiles` precisa existir (drizzle/manual/0031_aniversariantes.sql). As contas criadas pela suíte
 * são apagadas no fim (a cascata leva as linhas de aniversário).
 *
 * O que depende do dia roda em datas fixas (DATAS), nunca no relógio da máquina.
 */
import { randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import mysql from "mysql2/promise";
import type { TrpcContext } from "./_core/context";
import { createAuthMysqlHarness, mysqlTestUrl } from "./authMysqlTestHarness";
import * as db from "./db";
import { appRouter } from "./routers";
import { BIRTHDAY_PUBLIC_LIMIT, brToday, latestAdultBirthDate, publicBirthday, weekDates, weekMonthDays } from "./birthdayRules";

/** Véspera de ano novo (amanhã é outro ano), 29/02, 28/02 de ano sem dia 29 e um dia comum. */
const DATAS = ["2026-12-31", "2028-02-29", "2027-02-28", "2026-06-17"];

describe.skipIf(!mysqlTestUrl)("aniversariantes: endpoints com a conta limitada do aplicativo", () => {
  const tag = `an-${Date.now()}`;
  const h = createAuthMysqlHarness(tag);
  const conta = `an_app_${randomBytes(4).toString("hex")}`;
  const senha = randomBytes(12).toString("hex");
  const ids: Record<string, number> = {};
  const multidao: number[] = []; // contas para encher a semana

  const ctxDe = (id: number, role: "admin" | "user"): TrpcContext => ({
    user: { id, openId: `an-${tag}-${id}`, email: `u${id}-${tag}@example.test`, name: role, loginMethod: "email", role, createdAt: new Date(), updatedAt: new Date(), lastSignedIn: new Date() } as NonNullable<TrpcContext["user"]>,
    req: { protocol: "https", headers: {} } as TrpcContext["req"],
    res: { clearCookie: () => {} } as TrpcContext["res"],
  });
  const como = (nome: string, role: "admin" | "user" = "user") => appRouter.createCaller(ctxDe(ids[nome], role));
  const anonimo = () => appRouter.createCaller({ user: null, req: { protocol: "https", headers: {} } as TrpcContext["req"], res: { clearCookie: () => {} } as TrpcContext["res"] });

  /** Para o relógio ao meio-dia de `data` em Brasília e devolve o "hoje" que o servidor enxerga. */
  const congela = (data: string) => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(`${data}T12:00:00-03:00`) });
    expect(brToday()).toBe(data);
    return data;
  };
  /** Data de nascimento em 1992 (bissexto: o dia 29/02 existe) com o mesmo dia e mês de `data` (AAAA-MM-DD). */
  const nasceuNoDiaDe = (data: string) => `1992-${data.slice(5)}`;
  /** Grava direto no banco, já autorizado. */
  const gravar = (linhas: Array<[id: number, birthDate: string]>) => h.state.conn.query(
    "INSERT INTO birthdayProfiles (userId, birthDate, showOnMural, consentAt) VALUES ?", [linhas.map(([id, birthDate]) => [id, birthDate, 1, new Date()])]);
  const limpar = () => h.state.conn.query("DELETE FROM birthdayProfiles WHERE userId IN (?)", [[...Object.values(ids), ...multidao]]);
  const nomesNaSemana = async (quem: string) => (await como(quem).birthday.thisWeek()).map(x => x.firstName);
  // O cartão do perfil manda sempre a conta para a qual foi aberto (aqui, a própria).
  const salvar = (nome: string, dados: { birthDate: string; showOnMural: boolean }) => como(nome).birthday.saveMine({ ...dados, expectedUserId: ids[nome] });
  const meu = (nome: string) => como(nome).birthday.getMine({ expectedUserId: ids[nome] });
  const remover = (nome: string) => como(nome).birthday.removeMine({ expectedUserId: ids[nome] });

  beforeAll(async () => {
    await h.setup();
    const banco = new URL(mysqlTestUrl!).pathname.replace(/^\//, "");
    const [existe] = await h.state.conn.query("SHOW TABLES LIKE 'birthdayProfiles'");
    if (!(existe as unknown[]).length) throw new Error("Falta a tabela birthdayProfiles: rode drizzle/manual/0031_aniversariantes.sql no MySQL de teste.");
    await h.state.conn.query(`CREATE USER '${conta}'@'%' IDENTIFIED BY '${senha}'`);
    await h.state.conn.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON \`${banco}\`.* TO '${conta}'@'%'`);
    ids.admin = (await h.addUser("admin", { role: "admin" })).id;
    ids.ana = (await h.addUser("ana")).id;
    ids.beto = (await h.addUser("beto")).id;
    ids.caio = (await h.addUser("caio")).id;
    ids.dani = (await h.addUser("dani")).id;
    for (let i = 0; i < BIRTHDAY_PUBLIC_LIMIT; i++) multidao.push((await h.addUser(`m${i}`)).id);
    // O harness dá o nome "Teste <chave>" a todos; aqui cada conta ganha um nome completo, para provar que só o primeiro sai.
    const nomes: Record<string, string> = { ana: "Ana Souza", beto: "Beto Lima", caio: "Caio Mendes", dani: "Dani Rocha" };
    for (const [chave, nome] of Object.entries(nomes)) await h.state.conn.query("UPDATE users SET name = ? WHERE id = ?", [nome, ids[chave]]);
    const u = new URL(mysqlTestUrl!);
    u.username = conta;
    u.password = senha;
    process.env.DATABASE_URL = u.toString();
  });
  afterEach(() => { vi.useRealTimers(); });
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
    const pedido = { expectedUserId: ids.ana };
    await expect(anonimo().birthday.getMine(pedido)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(anonimo().birthday.thisWeek()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(anonimo().birthday.saveMine({ birthDate: "1990-01-01", showOnMural: true, ...pedido })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(anonimo().birthday.removeMine(pedido)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(como("ana").birthday.adminOverview()).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it.each(DATAS)("[hoje = %s] recusa data inválida e menor de 18 anos, e nada fica guardado", async (data) => {
    const t = congela(data);
    const menor = `${Number(t.slice(0, 4)) - 17}-${t.slice(5)}`.replace("-02-29", "-02-28");
    await expect(salvar("ana", { birthDate: "1990-02-30", showOnMural: true })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(salvar("ana", { birthDate: "2999-01-01", showOnMural: true })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(salvar("ana", { birthDate: menor, showOnMural: true })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(salvar("ana", { birthDate: menor, showOnMural: false })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await meu("ana")).toEqual({ birthDate: null, showOnMural: false });
    const [linhas] = await h.state.conn.query("SELECT COUNT(*) AS n FROM birthdayProfiles WHERE userId = ?", [ids.ana]);
    expect((linhas as Array<{ n: number }>)[0].n).toBe(0);
  });

  it.each(DATAS)("[hoje = %s] quem faz 18 anos hoje já pode entrar; quem faz 18 amanhã ainda não", async (data) => {
    const t = congela(data);
    const hoje18 = `${Number(t.slice(0, 4)) - 18}-${t.slice(5)}`.replace("-02-29", "-02-28");
    await salvar("beto", { birthDate: hoje18, showOnMural: true });
    expect((await meu("beto")).birthDate).toBe(hoje18);
    await remover("beto");
    // Nasceu 18 anos antes de AMANHÃ: em 31/12 o ano já é o seguinte.
    const amanha = new Date(Date.parse(`${t}T00:00:00Z`) + 86400000);
    const amanha18 = new Date(Date.UTC(amanha.getUTCFullYear() - 18, amanha.getUTCMonth(), amanha.getUTCDate())).toISOString().slice(0, 10);
    await expect(salvar("beto", { birthDate: amanha18, showOnMural: true })).rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringContaining("maiores de 18") });
  });

  it("cartão aberto para uma conta não lê, não grava e não apaga na conta que entrou depois: CONFLICT e nada muda", async () => {
    await salvar("beto", { birthDate: "1988-03-10", showOnMural: false });
    const foto = async () => JSON.stringify((await h.state.conn.query("SELECT * FROM birthdayProfiles WHERE userId IN (?, ?) ORDER BY userId", [ids.ana, ids.beto]))[0]);
    const antes = await foto();
    expect(antes).toContain(`"userId":${ids.beto}`);
    // A aba ainda mostra a Ana; a sessão do navegador já é do Beto (login em outra aba).
    const trocada = { expectedUserId: ids.ana };
    await expect(como("beto").birthday.getMine(trocada)).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(como("beto").birthday.saveMine({ birthDate: "1990-01-01", showOnMural: true, ...trocada })).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(como("beto").birthday.removeMine(trocada)).rejects.toMatchObject({ code: "CONFLICT" });
    // Pedido que não diz a conta (página antiga aberta) também não é aceito.
    await expect(como("beto").birthday.getMine({} as never)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(como("beto").birthday.saveMine({ birthDate: "1990-01-01", showOnMural: true } as never)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(como("beto").birthday.removeMine({} as never)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await foto()).toBe(antes);
    await remover("beto");
  });

  it.each(DATAS)("[hoje = %s] com mais gente do que vagas, quem faz aniversário hoje aparece", async (data) => {
    const t = congela(data);
    // A lista cheia num dia só: o que vem primeiro no calendário (mês e dia), que não pode passar na frente de hoje.
    const [outro] = weekDates(t).filter(d => d !== t).sort((a, b) => a.slice(5).localeCompare(b.slice(5)));
    await gravar([...multidao.map((id): [number, string] => [id, nasceuNoDiaDe(outro)]), [ids.caio, nasceuNoDiaDe(t)]]);
    try {
      const semana = await como("beto").birthday.thisWeek();
      expect(semana).toHaveLength(BIRTHDAY_PUBLIC_LIMIT);
      expect(semana.filter(x => x.isToday).map(x => x.firstName)).toEqual(["Caio"]);
    } finally { await limpar(); }
  });

  it.each(DATAS)("[hoje = %s] o banco dá as vagas na ordem de preferência da semana, não na ordem do calendário", async (data) => {
    const ordem = weekMonthDays(congela(data));
    // Uma pessoa por dia, com os ids ao contrário, para a ordem não vir do id.
    await gravar(ordem.map((md, i) => [multidao[ordem.length - 1 - i], `1992-${md}`]));
    try {
      for (const vagas of [1, 3, ordem.length]) {
        const linhas = await db.listWeekBirthdayRows(ordem, latestAdultBirthDate(data), vagas);
        expect(linhas.map(l => String(l.birthDate).slice(5))).toEqual(ordem.slice(0, vagas));
      }
    } finally { await limpar(); }
  });

  it.each(DATAS)("[hoje = %s] só aparece na semana quem autorizou, e só com primeiro nome e dia", async (data) => {
    const t = congela(data);
    await salvar("ana", { birthDate: nasceuNoDiaDe(t), showOnMural: true });
    await salvar("caio", { birthDate: nasceuNoDiaDe(t), showOnMural: false });
    const semana = await como("beto").birthday.thisWeek();
    const ana = semana.find(x => x.firstName.startsWith("Ana"));
    expect(ana).toBeDefined();
    expect(ana!.isToday).toBe(true);
    expect(Object.keys(ana!).sort()).toEqual(["day", "firstName", "isToday", "month", "weekday"]);
    expect(JSON.stringify(semana)).not.toMatch(/Souza|1992|@|Caio/);
    expect(semana.map(x => x.firstName)).not.toContain("Caio");
  });

  it.each(DATAS)("[hoje = %s] autorização é revogável e a data pode ser trocada; fora da semana não aparece", async (data) => {
    const t = congela(data);
    const dias = weekDates(t);
    const foraDaSemana = new Date(Date.parse(`${dias[0]}T00:00:00Z`) - 3 * 86400000).toISOString().slice(0, 10);
    await salvar("ana", { birthDate: nasceuNoDiaDe(foraDaSemana), showOnMural: true });
    expect((await nomesNaSemana("beto")).some(n => n.startsWith("Ana"))).toBe(false);
    await salvar("ana", { birthDate: nasceuNoDiaDe(dias[3]), showOnMural: true });
    expect((await nomesNaSemana("beto")).some(n => n.startsWith("Ana"))).toBe(true);
    await salvar("ana", { birthDate: nasceuNoDiaDe(dias[3]), showOnMural: false });
    expect((await nomesNaSemana("beto")).some(n => n.startsWith("Ana"))).toBe(false);
    expect(await meu("ana")).toEqual({ birthDate: nasceuNoDiaDe(dias[3]), showOnMural: false });
  });

  it.each(DATAS)("[hoje = %s] o domingo e o sábado da semana entram (pontas inclusivas) e o dia seguinte não", async (data) => {
    const dias = weekDates(congela(data));
    const antes = new Date(Date.parse(`${dias[0]}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
    const depois = new Date(Date.parse(`${dias[6]}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
    await salvar("ana", { birthDate: nasceuNoDiaDe(dias[0]), showOnMural: true });
    await salvar("caio", { birthDate: nasceuNoDiaDe(dias[6]), showOnMural: true });
    await salvar("dani", { birthDate: nasceuNoDiaDe(depois), showOnMural: true });
    let nomes = await nomesNaSemana("beto");
    expect(nomes.some(n => n.startsWith("Ana"))).toBe(true);
    expect(nomes).toContain("Caio");
    expect(nomes).not.toContain("Dani");
    await salvar("dani", { birthDate: nasceuNoDiaDe(antes), showOnMural: true });
    nomes = await nomesNaSemana("beto");
    expect(nomes).not.toContain("Dani");
  });

  it.each(DATAS)("[hoje = %s] menor que já estava gravado nunca aparece (filtro do banco e conferência do servidor)", async (data) => {
    const t = congela(data);
    const menor = `${Number(t.slice(0, 4)) - 15}-${t.slice(5)}`.replace("-02-29", "-02-28");
    // Grava direto, como se a regra de idade tivesse sido burlada: a Home ainda assim não mostra.
    await h.state.conn.query(
      "INSERT INTO birthdayProfiles (userId, birthDate, showOnMural, consentAt) VALUES (?, ?, 1, NOW()) ON DUPLICATE KEY UPDATE birthDate = VALUES(birthDate), showOnMural = 1",
      [ids.dani, menor],
    );
    expect(await nomesNaSemana("beto")).not.toContain("Dani");
    // Cada barreira sozinha: o banco não devolve a linha (e devolveria sem o corte de idade); a regra recusa a linha mesmo se ele devolvesse.
    const datas = async (corte: string) => (await db.listWeekBirthdayRows(weekMonthDays(t), corte, 1000)).map(l => String(l.birthDate));
    expect(await datas(t)).toContain(menor);
    expect(await datas(latestAdultBirthDate(t))).not.toContain(menor);
    expect(publicBirthday({ name: "Dani Rocha", birthDate: menor }, t)).toBeNull();
  });

  it("o painel mostra números e a mesma lista da Home", async () => {
    await salvar("dani", { birthDate: "1991-06-15", showOnMural: false }); // informou, mas não autorizou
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
    await remover("caio");
    expect(await meu("caio")).toEqual({ birthDate: null, showOnMural: false });
    await remover("caio"); // repetir não dá erro

    // Conta sem histórico financeiro: apagada, a linha vai junto.
    await salvar("beto", { birthDate: "1985-06-15", showOnMural: true });
    expect((await db.deleteUserById(ids.beto)).mode).toBe("deleted");
    const [a] = await h.state.conn.query("SELECT COUNT(*) AS n FROM birthdayProfiles WHERE userId = ?", [ids.beto]);
    expect((a as Array<{ n: number }>)[0].n).toBe(0);

    // Conta com histórico financeiro: só desativada, mas o aniversário (dado pessoal) some mesmo assim.
    await salvar("ana", { birthDate: "1985-06-15", showOnMural: true });
    await h.state.conn.query("INSERT INTO pilasBalance (userId, balance, totalPurchased, totalSpent) VALUES (?, 5, 5, 0)", [ids.ana]);
    expect((await db.deleteUserById(ids.ana)).mode).toBe("anonymized");
    const [b] = await h.state.conn.query("SELECT COUNT(*) AS n FROM birthdayProfiles WHERE userId = ?", [ids.ana]);
    expect((b as Array<{ n: number }>)[0].n).toBe(0);
  });
});
