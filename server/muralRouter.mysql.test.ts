/**
 * Mural de recados (PR 2) contra um MySQL de verdade e com a MESMA permissão da conta do aplicativo na VPS
 * (SELECT, INSERT, UPDATE, DELETE: sem CREATE), chamando os endpoints completos.
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco \
 *     pnpm vitest run --no-file-parallelism server/muralRouter.mysql.test.ts
 *
 * A tabela `muralNotices` precisa existir (drizzle/manual/0029_mural_recados.sql). Tudo que a suíte grava leva a marca
 * do teste no título e é apagado no fim, pelo id.
 */
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import mysql from "mysql2/promise";
import type { TrpcContext } from "./_core/context";
import { createAuthMysqlHarness, mysqlTestUrl } from "./authMysqlTestHarness";
import * as db from "./db";
import { appRouter } from "./routers";

describe.skipIf(!mysqlTestUrl)("mural de recados: endpoints com a conta limitada do aplicativo", () => {
  const tag = `mu-${Date.now()}`;
  const h = createAuthMysqlHarness(tag);
  const conta = `mu_app_${randomBytes(4).toString("hex")}`;
  const senha = randomBytes(12).toString("hex");
  let adminId = 0;
  let userId = 0;
  const criados = new Set<number>();

  const ctxDe = (id: number, role: "admin" | "user"): TrpcContext => ({
    user: { id, openId: `mu-${tag}-${id}`, email: `u${id}-${tag}@example.test`, name: role, loginMethod: "email", role, createdAt: new Date(), updatedAt: new Date(), lastSignedIn: new Date() } as NonNullable<TrpcContext["user"]>,
    req: { protocol: "https", headers: {} } as TrpcContext["req"],
    res: { clearCookie: () => {} } as TrpcContext["res"],
  });
  const admin = () => appRouter.createCaller(ctxDe(adminId, "admin"));
  const jogador = () => appRouter.createCaller(ctxDe(userId, "user"));
  const anonimo = () => appRouter.createCaller({ user: null, req: { protocol: "https", headers: {} } as TrpcContext["req"], res: { clearCookie: () => {} } as TrpcContext["res"] });

  /** Cria pelo endpoint e anota o id para a limpeza. */
  async function criar(extra: Record<string, unknown> = {}) {
    const { title, ...resto } = extra;
    await admin().mural.create({ body: "corpo", ...resto, title: `${tag} ${title ?? "recado"}` } as never);
    const todos = await admin().mural.listAll();
    const novo = todos.filter(x => x.title.startsWith(tag)).sort((a, b) => b.id - a.id)[0];
    criados.add(novo.id);
    return novo;
  }
  const meus = async () => (await admin().mural.listAll()).filter(x => x.title.startsWith(tag));
  const naHome = async () => (await anonimo().mural.listActive()).filter(x => x.title.startsWith(tag));
  const hoje = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date());
  const somaDias = (iso: string, dias: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + dias * 86400000).toISOString().slice(0, 10);

  beforeAll(async () => {
    await h.setup();
    const banco = new URL(mysqlTestUrl!).pathname.replace(/^\//, "");
    const [existe] = await h.state.conn.query("SHOW TABLES LIKE 'muralNotices'");
    if (!(existe as unknown[]).length) throw new Error("Falta a tabela muralNotices: rode drizzle/manual/0029_mural_recados.sql no MySQL de teste.");
    await h.state.conn.query(`CREATE USER '${conta}'@'%' IDENTIFIED BY '${senha}'`);
    await h.state.conn.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON \`${banco}\`.* TO '${conta}'@'%'`);
    adminId = (await h.addUser("admin", { role: "admin" })).id;
    userId = (await h.addUser("jogador", { role: "user" })).id;
    // O pool do aplicativo (getDb) abre agora com a conta limitada, como na VPS.
    const u = new URL(mysqlTestUrl!);
    u.username = conta;
    u.password = senha;
    process.env.DATABASE_URL = u.toString();
  });
  afterAll(async () => {
    const ids = Array.from(criados);
    if (ids.length) await h.state.conn.query(`DELETE FROM muralNotices WHERE id IN (${ids.map(() => "?").join(",")})`, ids);
    await h.state.conn.query("DELETE FROM muralNotices WHERE title LIKE ?", [`${tag}%`]);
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

  it("só administrador escreve e lê o painel; jogador comum e visitante são recusados", async () => {
    const entrada = { title: `${tag} proibido`, body: "x" };
    await expect(jogador().mural.create(entrada)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(anonimo().mural.create(entrada)).rejects.toThrow();
    const r = await criar({ title: "alvo" });
    await expect(jogador().mural.update({ id: r.id, title: "invadido" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(jogador().mural.delete({ id: r.id })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(jogador().mural.listAll()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(anonimo().mural.listAll()).rejects.toThrow();
    expect((await meus()).find(x => x.id === r.id)?.title).toBe(`${tag} alvo`);
  });

  it("recado novo aparece na Home para qualquer visitante, só com id, título e texto", async () => {
    const r = await criar({ title: "aparece", body: "Bah, tchê!" });
    const publico = (await naHome()).find(x => x.id === r.id);
    expect(publico).toEqual({ id: r.id, title: `${tag} aparece`, body: "Bah, tchê!" });
    expect(Object.keys(publico!).sort()).toEqual(["body", "id", "title"]);
    const painel = (await meus()).find(x => x.id === r.id)!;
    expect(painel.status).toBe("no_ar");
  });

  it("desligado, agendado e vencido não aparecem na Home e o painel mostra a situação certa", async () => {
    const h0 = hoje();
    const desligado = await criar({ title: "desligado", active: 0 });
    const agendado = await criar({ title: "agendado", startDate: somaDias(h0, 1) });
    const vencido = await criar({ title: "vencido", endDate: somaDias(h0, -1) });
    const noUltimoDia = await criar({ title: "ultimo-dia", endDate: h0 });
    const noPrimeiroDia = await criar({ title: "primeiro-dia", startDate: h0 });
    const ids = (await naHome()).map(x => x.id);
    expect(ids).not.toContain(desligado.id);
    expect(ids).not.toContain(agendado.id);
    expect(ids).not.toContain(vencido.id);
    expect(ids).toContain(noUltimoDia.id);
    expect(ids).toContain(noPrimeiroDia.id);
    const status = Object.fromEntries((await meus()).map(x => [x.id, x.status]));
    expect(status[desligado.id]).toBe("desligado");
    expect(status[agendado.id]).toBe("agendado");
    expect(status[vencido.id]).toBe("vencido");
    expect(status[noUltimoDia.id]).toBe("no_ar");
  });

  it("a Home mostra no máximo 5 recados, do mais novo para o mais antigo", async () => {
    // Desliga por um instante os recados que não são desta suíte (o banco é local) e religa no fim.
    const [antes] = (await h.state.conn.query("SELECT id FROM muralNotices WHERE active = 1 AND title NOT LIKE ?", [`${tag}%`])) as unknown as [Array<{ id: number }>];
    await h.state.conn.query("UPDATE muralNotices SET active = 0 WHERE active = 1 AND title NOT LIKE ?", [`${tag}%`]);
    // Os recados desta suíte que ainda estão ligados também saem da frente.
    await h.state.conn.query("UPDATE muralNotices SET active = 0 WHERE title LIKE ?", [`${tag}%`]);
    try {
      const feitos: number[] = [];
      for (let i = 0; i < 7; i++) {
        feitos.push((await criar({ title: `lote-${i}` })).id);
        // createdAt tem resolução de 1 s: sem este ajuste os 7 empatariam e a ordem cairia no id.
        await h.state.conn.query("UPDATE muralNotices SET createdAt = DATE_SUB(NOW(), INTERVAL ? MINUTE) WHERE id = ?", [7 - i, feitos[i]]);
      }
      const lista = await anonimo().mural.listActive();
      expect(lista.map(x => x.id)).toEqual([...feitos].reverse().slice(0, 5));
    } finally {
      if (antes.length) await h.state.conn.query(`UPDATE muralNotices SET active = 1 WHERE id IN (${antes.map(() => "?").join(",")})`, antes.map(x => x.id));
    }
  });

  it("editar muda o texto e as datas; null limpa uma data; ligar e desligar valem na hora", async () => {
    const r = await criar({ title: "editavel", endDate: somaDias(hoje(), 3) });
    await admin().mural.update({ id: r.id, title: `${tag} novo título`, body: "novo corpo", endDate: null });
    let linha = (await meus()).find(x => x.id === r.id)!;
    expect(linha).toMatchObject({ title: `${tag} novo título`, body: "novo corpo", endDate: null });
    await admin().mural.update({ id: r.id, active: 0 });
    expect((await naHome()).some(x => x.id === r.id)).toBe(false);
    linha = (await meus()).find(x => x.id === r.id)!;
    expect(linha.title).toBe(`${tag} novo título`); // desligar só mexe no "ligado"
    await admin().mural.update({ id: r.id, active: 1 });
    expect((await naHome()).some(x => x.id === r.id)).toBe(true);
  });

  it("excluir tira da Home e do painel; excluir ou editar de novo diz que não achou", async () => {
    const r = await criar({ title: "descartavel" });
    await admin().mural.delete({ id: r.id });
    expect((await meus()).some(x => x.id === r.id)).toBe(false);
    expect((await naHome()).some(x => x.id === r.id)).toBe(false);
    await expect(admin().mural.delete({ id: r.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(admin().mural.update({ id: r.id, title: "x" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("recusa título ou texto vazio ou grande demais, data impossível e fim antes do início", async () => {
    const base = { title: `${tag} v`, body: "ok" };
    await expect(admin().mural.create({ ...base, title: "   " })).rejects.toThrow(/título é obrigatório/);
    await expect(admin().mural.create({ ...base, body: "" })).rejects.toThrow(/recado é obrigatório/);
    await expect(admin().mural.create({ ...base, title: "x".repeat(121) })).rejects.toThrow(/até 120/);
    await expect(admin().mural.create({ ...base, body: "x".repeat(1001) })).rejects.toThrow(/até 1000/);
    await expect(admin().mural.create({ ...base, startDate: "2027-02-31" })).rejects.toThrow(/Data inválida/);
    await expect(admin().mural.create({ ...base, startDate: "10/01/2027" })).rejects.toThrow(/Data inválida/);
    await expect(admin().mural.create({ ...base, startDate: "2027-01-10", endDate: "2027-01-09" })).rejects.toThrow(/data final/);
    const ok = await criar({ title: "limite", body: "y".repeat(1000) });
    expect((await meus()).find(x => x.id === ok.id)?.body).toHaveLength(1000);
    // Editar só uma ponta também confere com a outra que já está gravada.
    const r = await criar({ title: "faixa", startDate: "2027-03-10", endDate: "2027-03-20" });
    await expect(admin().mural.update({ id: r.id, endDate: "2027-03-01" })).rejects.toThrow(/data final/);
    await expect(admin().mural.update({ id: r.id, startDate: "2027-04-01" })).rejects.toThrow(/data final/);
    expect((await meus()).find(x => x.id === r.id)).toMatchObject({ startDate: "2027-03-10", endDate: "2027-03-20" });
  });

  it("texto com HTML e script é guardado e devolvido como texto puro (quem mostra usa textContent)", async () => {
    const perigoso = `<img src=x onerror=alert(1)><script>alert('x')</script>`;
    const r = await criar({ title: "html", body: perigoso });
    const publico = (await naHome()).find(x => x.id === r.id)!;
    expect(publico.body).toBe(perigoso);
  });

  it("emoji e acentos de verdade (utf8mb4) voltam iguais; caractere de controle é descartado", async () => {
    const r = await criar({ title: "unicode", body: "Truco 🐓 não é brincadeira — açaí\u0000" });
    expect((await naHome()).find(x => x.id === r.id)!.body).toBe("Truco 🐓 não é brincadeira — açaí");
  });

  it("o autor fica gravado e nunca vai para a Home", async () => {
    const r = await criar({ title: "autor" });
    const [[linha]] = (await h.state.conn.query("SELECT authorId FROM muralNotices WHERE id = ?", [r.id])) as unknown as [Array<{ authorId: number }>];
    expect(linha.authorId).toBe(adminId);
    expect(JSON.stringify(await anonimo().mural.listActive())).not.toMatch(/authorId/);
  });

  it("duas edições ao mesmo tempo não conseguem deixar o fim antes do início (linha travada na transação)", async () => {
    const r = await criar({ title: "concorrente", startDate: "2027-03-10", endDate: "2027-03-20" });
    let liberar: () => void = () => {};
    const portao = new Promise<void>(resolve => { liberar = resolve; });
    let aTemALinha: () => void = () => {};
    const aComecou = new Promise<void>(resolve => { aTemALinha = resolve; });
    // A: já dentro da transação e com a linha travada, espera o portão antes de gravar o início 15/03.
    const a = db.updateMuralNoticeAtomic(r.id, async atual => {
      expect(atual.endDate).toBe("2027-03-20");
      aTemALinha();
      await portao;
      return { startDate: "2027-03-15" };
    });
    await aComecou;
    // B: quer o fim 12/03 (válido contra o início 10/03 que B "veria" sem o bloqueio; inválido contra o 15/03 de A).
    let bTerminou = false;
    const b = admin().mural.update({ id: r.id, endDate: "2027-03-12" }).finally(() => { bTerminou = true; });
    b.catch(() => {});
    await new Promise(res => setTimeout(res, 400));
    expect(bTerminou).toBe(false); // B espera a linha: sem o bloqueio terminaria já aqui, em cima do estado velho
    liberar();
    expect(await a).toBe(true);
    await expect(b).rejects.toThrow(/data final/);
    expect((await meus()).find(x => x.id === r.id)).toMatchObject({ startDate: "2027-03-15", endDate: "2027-03-20" });
  });

  it("rajada de edições concorrentes de início e fim: o período gravado nunca fica invertido", async () => {
    const r = await criar({ title: "rajada", startDate: "2027-05-10", endDate: "2027-05-20" });
    const dias = [11, 12, 13, 14, 15, 16, 17, 18, 19];
    for (let rodada = 0; rodada < 5; rodada++) {
      await Promise.allSettled(dias.flatMap(d => [
        admin().mural.update({ id: r.id, startDate: `2027-05-${String(d).padStart(2, "0")}` }),
        admin().mural.update({ id: r.id, endDate: `2027-05-${String(d + 1).padStart(2, "0")}` }),
      ]));
      const linha = (await meus()).find(x => x.id === r.id)!;
      expect(linha.startDate! <= linha.endDate!).toBe(true);
    }
  });

  it("a Home recebe do banco só os 5 mais novos que valem hoje (filtro e limite na consulta, sem ler o histórico todo)", async () => {
    const [antes] = (await h.state.conn.query("SELECT id FROM muralNotices WHERE active = 1 AND title NOT LIKE ?", [`${tag}%`])) as unknown as [Array<{ id: number }>];
    await h.state.conn.query("UPDATE muralNotices SET active = 0 WHERE title LIKE ? OR active = 1", [`${tag}%`]);
    try {
      const h0 = hoje();
      const vigentes: number[] = [];
      for (let i = 0; i < 6; i++) {
        vigentes.push((await criar({ title: `vig-${i}`, endDate: i % 2 ? h0 : undefined, startDate: i % 3 ? h0 : undefined })).id);
        await h.state.conn.query("UPDATE muralNotices SET createdAt = DATE_SUB(NOW(), INTERVAL ? MINUTE) WHERE id = ?", [10 - i, vigentes[i]]);
      }
      await criar({ title: "vencido-novo", endDate: somaDias(h0, -1) });
      await criar({ title: "agendado-novo", startDate: somaDias(h0, 1) });
      const linhas = await db.listPublicMuralNotices(h0, 5);
      expect(linhas.map(x => x.id)).toEqual([...vigentes].reverse().slice(0, 5));
      expect((await db.listPublicMuralNotices(h0, 2)).map(x => x.id)).toEqual([...vigentes].reverse().slice(0, 2));
    } finally {
      if (antes.length) await h.state.conn.query(`UPDATE muralNotices SET active = 1 WHERE id IN (${antes.map(() => "?").join(",")})`, antes.map(x => x.id));
    }
  });

  it("sem a tabela (SQL manual ainda não rodou) a Home abre sem mural e o painel mostra o erro de verdade", async () => {
    const falha = new Error("Table 'truco.muralNotices' doesn't exist");
    vi.spyOn(db, "listPublicMuralNotices").mockRejectedValueOnce(falha);
    await expect(anonimo().mural.listActive()).resolves.toEqual([]);
    vi.spyOn(db, "listAllMuralNotices").mockRejectedValueOnce(falha);
    await expect(admin().mural.listAll()).rejects.toThrow();
  });

  it("aviso de falha da Home: um por minuto (relógio controlado), outro depois do intervalo; a Home responde vazia em todas", async () => {
    const aviso = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(db, "listPublicMuralNotices").mockRejectedValue(new Error("banco fora do ar"));
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2031-01-01T12:00:00Z")); // bem depois de qualquer aviso já emitido por outros testes
      const avisosMural = () => aviso.mock.calls.filter(c => String(c[0]).startsWith("[mural]")).length;
      const base = avisosMural();
      await expect(anonimo().mural.listActive()).resolves.toEqual([]);
      expect(avisosMural() - base).toBe(1);
      vi.setSystemTime(new Date("2031-01-01T12:00:30Z"));
      await expect(anonimo().mural.listActive()).resolves.toEqual([]);
      await expect(anonimo().mural.listActive()).resolves.toEqual([]);
      expect(avisosMural() - base).toBe(1); // dentro dos 60 s: falhas continuam, mas sem linha nova
      vi.setSystemTime(new Date("2031-01-01T12:01:01Z"));
      await expect(anonimo().mural.listActive()).resolves.toEqual([]);
      expect(avisosMural() - base).toBe(2);
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });
});
