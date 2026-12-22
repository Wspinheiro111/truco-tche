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
 * Nenhum teste lê o dia no relógio da máquina: todos começam parados num dia comum, e o que depende do dia roda em
 * datas fixas (DATAS e FEVEREIRO).
 */
import { randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import mysql from "mysql2/promise";
import type { TrpcContext } from "./_core/context";
import { createAuthMysqlHarness, mysqlTestUrl } from "./authMysqlTestHarness";
import * as db from "./db";
import { appRouter } from "./routers";
import { BIRTHDAY_PUBLIC_LIMIT, brToday, latestAdultBirthDate, publicBirthday, weekDates, weekMonthDays } from "./birthdayRules";

/** Véspera de ano novo (amanhã é outro ano), 29/02, 28/02 de ano sem dia 29 e um dia comum. */
const DATAS = ["2026-12-31", "2028-02-29", "2027-02-28", "2026-06-17"];
/** 28/02 hoje (domingo, quarta e sábado), por vir e já passado, em anos sem dia 29 (2026, 2027 e 2029) e em ano bissexto (2028). */
const FEVEREIRO = ["2026-02-28", "2027-02-28", "2027-03-03", "2029-02-26", "2029-02-28", "2029-03-02", "2028-02-27", "2028-02-28", "2028-02-29", "2028-03-01"];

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
    vi.useRealTimers(); // com o relógio já parado, uma segunda chamada não mudaria a data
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
  /** Nome completo de quem fica com as `vagas` na semana de `hoje`, na ordem em que o banco as dá. */
  const comVaga = async (hoje: string, vagas = BIRTHDAY_PUBLIC_LIMIT) => (await db.listWeekBirthdayRows(weekMonthDays(hoje), latestAdultBirthDate(hoje), vagas)).map(l => l.name);
  // O cartão do perfil manda sempre a conta para a qual foi aberto (aqui, a própria).
  const salvar = (nome: string, dados: { birthDate: string; showOnMural: boolean }) => como(nome).birthday.saveMine({ ...dados, expectedUserId: ids[nome] });
  const meu = (nome: string) => como(nome).birthday.getMine({ expectedUserId: ids[nome] });
  const remover = (nome: string) => como(nome).birthday.removeMine({ expectedUserId: ids[nome] });

  beforeAll(async () => {
    await h.setup();
    const banco = new URL(mysqlTestUrl!).pathname.replace(/^\//, "");
    const [existe] = await h.state.conn.query("SHOW TABLES LIKE 'birthdayProfiles'");
    if (!(existe as unknown[]).length) throw new Error("Falta a tabela birthdayProfiles: rode drizzle/manual/0031_aniversariantes.sql no MySQL de teste.");
    // A Home lê a tabela inteira: linhas de outra execução mudariam as listas que estes testes conferem.
    const [[{ sobras }]] = (await h.state.conn.query("SELECT COUNT(*) AS sobras FROM birthdayProfiles")) as unknown as [[{ sobras: string | number }]];
    if (Number(sobras)) throw new Error("O MySQL de teste já tem aniversários gravados: esvazie birthdayProfiles antes de rodar.");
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
  beforeEach(() => { congela("2026-06-17"); });
  // Cada teste começa sem nenhum aniversário gravado: nenhum depende do que outro deixou, nem da ordem em que rodam.
  afterEach(async () => { vi.useRealTimers(); await limpar(); });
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
    const semana = await como("beto").birthday.thisWeek();
    expect(semana).toHaveLength(BIRTHDAY_PUBLIC_LIMIT);
    expect(semana.filter(x => x.isToday).map(x => x.firstName)).toEqual(["Caio"]);
  });

  it("P3-90-01: em ano sem dia 29, a conta mais antiga nascida em 29/02 fica com vaga entre 30 pessoas de 28/02", async () => {
    congela("2027-02-28");
    // O Caio nasceu em 29/02 e a conta dele é mais antiga do que as 30 de 28/02: todos comemoram hoje.
    expect(ids.caio).toBeLessThan(Math.min(...multidao));
    await gravar([...multidao.map((id): [number, string] => [id, "1992-02-28"]), [ids.caio, "1992-02-29"]]);
    const semana = await como("beto").birthday.thisWeek();
    expect(semana).toHaveLength(BIRTHDAY_PUBLIC_LIMIT);
    expect(semana.every(x => x.isToday && x.day === 28 && x.month === 2)).toBe(true);
    expect(semana.map(x => x.firstName)).toContain("Caio");
  });

  it("P3-90-01, o espelho: a conta mais nova nascida em 28/02 não passa na frente das de 29/02; em ano bissexto, 28/02 é só dela", async () => {
    // O Caio e 29 contas nasceram em 29/02; a mais nova de todas, em 28/02.
    await gravar([[ids.caio, "1992-02-29"], ...multidao.map((id, i): [number, string] => [id, i < 29 ? "1992-02-29" : "1992-02-28"])]);
    const nomes = (n: number) => Array.from({ length: n }, (_, i) => `Teste m${i}`);
    // 2027: todos comemoram hoje, e quem fica de fora é a conta mais nova.
    expect(await comVaga(congela("2027-02-28"))).toEqual(["Caio Mendes", ...nomes(29)]);
    // 2028: hoje é só da conta nascida em 28/02; 29/02 é amanhã, e a vaga que falta é a da mais nova dessas.
    expect(await comVaga(congela("2028-02-28"))).toEqual(["Teste m29", "Caio Mendes", ...nomes(28)]);
    expect((await como("beto").birthday.thisWeek()).filter(x => x.isToday)).toHaveLength(1);
  });

  it.each(Array.from(new Set([...DATAS, ...FEVEREIRO])))("[hoje = %s] a vaga é do dia em que a pessoa aparece no mural; no mesmo dia, só a conta mais antiga desempata", async (data) => {
    const t = congela(data);
    const hoje = new Date(`${t}T00:00:00Z`).getUTCDay();
    // Os dias da semana, com 28/02 e 29/02 sempre, espalhados pelas contas da mais antiga para a mais nova.
    const datas = Array.from(new Set(["02-29", "02-28", ...weekDates(t).map(d => d.slice(5))]));
    const pessoas = multidao.map((id, i) => ({ id, nome: `Teste m${i}`, birthDate: `1992-${datas[(i * 5) % datas.length]}` }));
    // O esperado sai da regra que decide o que a Home mostra (publicBirthday), sem usar weekMonthDays: hoje é a vez 0, depois os
    // próximos dias, depois os que já passaram (o mais recente primeiro). Quem não comemora na semana não entra.
    const vez = (birthDate: string) => {
      const visto = publicBirthday({ name: "Ana", birthDate }, t);
      return !visto ? -1 : visto.weekday >= hoje ? visto.weekday - hoje : 6 - visto.weekday;
    };
    const esperado = pessoas.filter(p => vez(p.birthDate) >= 0).sort((a, b) => vez(a.birthDate) - vez(b.birthDate) || a.id - b.id).map(p => p.nome);
    await gravar(pessoas.map((p): [number, string] => [p.id, p.birthDate]));
    for (const vagas of [1, 4, 9, 17, BIRTHDAY_PUBLIC_LIMIT]) expect(await comVaga(t, vagas), `${vagas} vagas`).toEqual(esperado.slice(0, vagas));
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

  it.each(DATAS)("[hoje = %s] o painel mostra números e a mesma lista da Home, com gente nela", async (data) => {
    const t = congela(data);
    await salvar("ana", { birthDate: nasceuNoDiaDe(t), showOnMural: true });
    await salvar("caio", { birthDate: nasceuNoDiaDe(weekDates(t)[3]), showOnMural: true });
    await salvar("dani", { birthDate: nasceuNoDiaDe(t), showOnMural: false }); // informou, mas não autorizou
    const painel = await como("admin", "admin").birthday.adminOverview();
    const [[contagem]] = (await h.state.conn.query(
      "SELECT COUNT(*) AS registered, SUM(showOnMural = 1) AS visible, SUM(showOnMural = 0) AS ocultos FROM birthdayProfiles",
    )) as unknown as [[{ registered: string | number; visible: string | number; ocultos: string | number }]];
    expect(Number(contagem.ocultos)).toBeGreaterThanOrEqual(1); // sem ao menos um que não autorizou, a contagem não distingue nada
    expect(painel.registered).toBe(Number(contagem.registered));
    expect(painel.visible).toBe(Number(contagem.visible));
    expect(painel.visible).toBeLessThan(painel.registered);
    const nomes = painel.week.map(x => x.firstName);
    expect(nomes).toEqual(expect.arrayContaining(["Ana", "Caio"])); // duas listas vazias também seriam iguais
    expect(nomes).not.toContain("Dani");
    expect(painel.week).toEqual(await como("beto").birthday.thisWeek());
    expect(JSON.stringify(painel)).not.toMatch(/@|Souza|Mendes|1992/);
  });

  it("remover apaga a linha; apagar a conta apaga o aniversário (sem e com histórico financeiro)", async () => {
    const gravadas = async (nome: string) => Number(((await h.state.conn.query(
      "SELECT COUNT(*) AS n FROM birthdayProfiles WHERE userId = ?", [ids[nome]]))[0] as Array<{ n: number }>)[0].n);
    // Contas só deste teste: ele as apaga.
    for (const nome of ["eva", "fabi"]) ids[nome] = (await h.addUser(nome)).id;
    for (const nome of ["caio", "eva", "fabi"]) {
      await salvar(nome, { birthDate: "1985-06-15", showOnMural: true });
      expect(await gravadas(nome)).toBe(1);
    }

    await remover("caio");
    expect(await gravadas("caio")).toBe(0);
    expect(await meu("caio")).toEqual({ birthDate: null, showOnMural: false });
    await remover("caio"); // repetir não dá erro

    // Conta sem histórico financeiro: apagada, a linha vai junto.
    expect((await db.deleteUserById(ids.eva)).mode).toBe("deleted");
    expect(await gravadas("eva")).toBe(0);

    // Conta com histórico financeiro: só desativada, mas o aniversário (dado pessoal) some mesmo assim.
    await h.state.conn.query("INSERT INTO pilasBalance (userId, balance, totalPurchased, totalSpent) VALUES (?, 5, 5, 0)", [ids.fabi]);
    expect((await db.deleteUserById(ids.fabi)).mode).toBe("anonymized");
    expect(await gravadas("fabi")).toBe(0);
  });

  const SESSAO_ENCERRADA = { code: "UNAUTHORIZED", message: "Sessão encerrada. Entre de novo para continuar." };
  const aniversarioDe = async (nome: string) => (await h.state.conn.query("SELECT birthDate, showOnMural FROM birthdayProfiles WHERE userId = ?", [ids[nome]]))[0];
  let disputas = 0;
  /** Conta só deste teste. Com histórico financeiro, a exclusão só a desativa (a linha fica, sem os dados pessoais). */
  const contaParaExcluir = async (fim: "apagada" | "só desativada") => {
    const nome = `disputa${++disputas}`;
    ids[nome] = (await h.addUser(nome)).id;
    if (fim === "só desativada") await h.state.conn.query("INSERT INTO pilasBalance (userId, balance, totalPurchased, totalSpent) VALUES (?, 5, 5, 0)", [ids[nome]]);
    return nome;
  };
  const HOJE_NO_MURAL = { birthDate: nasceuNoDiaDe("2026-06-17"), showOnMural: true };

  it.each(["apagada", "só desativada"] as const)("conta %s com o salvamento a caminho: a data é recusada, nada é gravado e ninguém volta ao mural", async (fim) => {
    const nome = await contaParaExcluir(fim);
    await db.deleteUserById(ids[nome]);
    // `salvar` manda o pedido como já autenticado, com a conta de antes da exclusão.
    await expect(salvar(nome, HOJE_NO_MURAL)).rejects.toMatchObject(SESSAO_ENCERRADA);
    expect(await aniversarioDe(nome)).toEqual([]);
    expect(await nomesNaSemana("beto")).toEqual([]);
  });

  it.each([
    ["apagada", "exclusão", "recusado"],
    ["apagada", "salvamento", "concluído"],
    ["só desativada", "exclusão", "recusado"],
    ["só desativada", "salvamento", "concluído"],
  ] as const)("conta %s: salvamento e exclusão ao mesmo tempo, %s na frente (salvamento %s): nada fica gravado e ninguém volta ao mural", async (fim, primeiro, resposta) => {
    const nome = await contaParaExcluir(fim);
    let exclusao!: ReturnType<typeof db.deleteUserById>;
    let salvamento!: Promise<unknown>;
    const excluir = () => (exclusao = db.deleteUserById(ids[nome]));
    const gravarData = () => (salvamento = salvar(nome, HOJE_NO_MURAL));
    await h.queueOnUserRow(ids[nome], primeiro === "exclusão" ? [excluir, gravarData] : [gravarData, excluir]);
    if (resposta === "recusado") await expect(salvamento).rejects.toMatchObject(SESSAO_ENCERRADA);
    else await expect(salvamento).resolves.toEqual({ success: true });
    expect((await exclusao).mode).toBe(fim === "apagada" ? "deleted" : "anonymized");
    expect(await aniversarioDe(nome)).toEqual([]);
    expect(await nomesNaSemana("beto")).toEqual([]);
  });

  it("salvamentos simultâneos da mesma conta ativa: todos são aceitos, sem impasse, e fica um deles inteiro", async () => {
    const pedidos = [HOJE_NO_MURAL, { birthDate: "1985-01-02", showOnMural: false }, { birthDate: "1979-12-30", showOnMural: true }];
    const salvamentos: Promise<unknown>[] = [];
    await h.queueOnUserRow(ids.ana, pedidos.map(dados => () => {
      const salvamento = salvar("ana", dados);
      salvamentos.push(salvamento);
      return salvamento;
    }));
    for (const salvamento of salvamentos) await expect(salvamento).resolves.toEqual({ success: true });
    expect(pedidos).toContainEqual(await meu("ana"));
  });
});
