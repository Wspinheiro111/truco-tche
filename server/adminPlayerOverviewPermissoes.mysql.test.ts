/**
 * Painel de jogadores com a MESMA permissão da conta do aplicativo na VPS (scripts/vps-banco.ts: só SELECT, INSERT,
 * UPDATE e DELETE), chamado pelo endpoint completo `admin.playerOverview`, não só pela função.
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco \
 *     pnpm vitest run --no-file-parallelism server/adminPlayerOverviewPermissoes.mysql.test.ts
 */
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import mysql from "mysql2/promise";
import type { TrpcContext } from "./_core/context";
import { createAuthMysqlHarness, mysqlTestUrl } from "./authMysqlTestHarness";
import { appRouter } from "./routers";

describe.skipIf(!mysqlTestUrl)("painel de jogadores com a conta limitada do aplicativo", () => {
  const tag = `pp-${Date.now()}`;
  const h = createAuthMysqlHarness(tag);
  const conta = `po_app_${randomBytes(4).toString("hex")}`;
  const senha = randomBytes(12).toString("hex");
  let banco = "";
  let urlLimitada = "";
  let adminId = 0;

  beforeAll(async () => {
    await h.setup();
    banco = new URL(mysqlTestUrl!).pathname.replace(/^\//, "");
    await h.state.conn.query(`CREATE USER '${conta}'@'%' IDENTIFIED BY '${senha}'`);
    await h.state.conn.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON \`${banco}\`.* TO '${conta}'@'%'`);
    adminId = (await h.addUser("admin", { role: "admin" })).id;
    const u = new URL(mysqlTestUrl!);
    u.username = conta;
    u.password = senha;
    urlLimitada = u.toString();
  });
  afterAll(async () => {
    await h.state.conn.query(`DROP USER IF EXISTS '${conta}'@'%'`);
    await h.teardown();
  });

  it("a conta de teste tem exatamente as permissões do aplicativo: sem tabela temporária", async () => {
    const [grants] = await h.state.conn.query(`SHOW GRANTS FOR '${conta}'@'%'`);
    const texto = JSON.stringify(grants);
    expect(texto).toMatch(/GRANT SELECT, INSERT, UPDATE, DELETE ON/);
    expect(texto).not.toMatch(/TEMPORARY|ALL PRIVILEGES|CREATE/);
    const c = await mysql.createConnection(urlLimitada);
    try {
      await expect(c.query("CREATE TEMPORARY TABLE nao_pode (x INT)")).rejects.toMatchObject({ code: "ER_DBACCESS_DENIED_ERROR" });
    } finally { await c.end(); }
  });

  it("o endpoint completo responde com a conta limitada, igual ao resultado da conta administrativa", async () => {
    // O pool do aplicativo (getDb) ainda não foi aberto neste arquivo: abre agora com a conta limitada, como na VPS.
    process.env.DATABASE_URL = urlLimitada;
    const [[contagem]] = (await h.state.conn.query("SELECT COUNT(*) AS n FROM users")) as unknown as [Array<{ n: number }>];
    const comRoot = { players: { total: Number(contagem.n), active: 0, inactive: 0 } };
    const ctx: TrpcContext = {
      user: { id: adminId, openId: `po-${tag}`, email: `admin-${tag}@example.test`, name: "admin", loginMethod: "email", role: "admin", createdAt: new Date(), updatedAt: new Date(), lastSignedIn: new Date() } as NonNullable<TrpcContext["user"]>,
      req: { protocol: "https", headers: {} } as TrpcContext["req"],
      res: { clearCookie: () => {} } as TrpcContext["res"],
    };
    const resposta = await appRouter.createCaller(ctx).admin.playerOverview();
    expect(resposta.players.total).toBe(comRoot.players.total);
    expect(resposta.players.active + resposta.players.inactive).toBe(resposta.players.total);
    expect(resposta.weekly).toHaveLength(8);
    expect(resposta.monthly).toHaveLength(6);
    expect(resposta.inactivePlayers.length).toBeLessThanOrEqual(100);
  });
});
