/**
 * N-01 (achado novo da auditoria geral, P2 pela reauditoria do GPT): `admin.searchUsers` devolvia as linhas
 * inteiras da tabela de contas (`select()`), com o hash da senha (coluna `pinHash`), as tentativas de login, o
 * bloqueio e a versão da sessão de cada conta encontrada. O painel só mostra nome, e-mail, cidade, estado,
 * papel e datas. Agora a busca devolve os mesmos campos da lista do painel.
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco \
 *     pnpm vitest run --no-file-parallelism server/adminBuscaSemHash.mysql.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAuthMysqlHarness, mysqlTestUrl } from "./authMysqlTestHarness";
import { appRouter } from "./routers";
import * as db from "./db";

const BCRYPT = "$2b$12$abcdefghijklmnopqrstuuJ0r3cZ1n5wQ1yY0b9mKpQ7m2T6l8dEe";

describe.skipIf(!mysqlTestUrl)("N-01: busca de contas do administrador sem o hash da senha", () => {
  const tag = `ab-${Date.now()}`;
  const h = createAuthMysqlHarness(tag);
  let adminId = 0;
  let target = { id: 0, email: "" };

  beforeAll(async () => {
    await h.setup();
    adminId = (await h.addUser("admin", { role: "admin" })).id;
    target = await h.addUser("alvo", { passwordHash: BCRYPT });
    await h.state.conn.execute("UPDATE users SET failedLoginAttempts = 3, lockedUntil = NOW() + INTERVAL 1 HOUR, sessionVersion = 5, city = 'Bagé', state = 'RS' WHERE id = ?", [target.id]);
  });
  afterAll(async () => { await h.teardown(); });

  it("o resultado traz os campos do painel e nenhum dado de autenticação", async () => {
    const admin = await db.getUserById(adminId);
    const { ctx } = h.context("10.9.9.9", admin as never);
    const found = await appRouter.createCaller(ctx).admin.searchUsers({ query: `alvo-${tag}` });
    expect(found).toHaveLength(1);
    const [row] = found;
    expect(Object.keys(row).sort()).toEqual(["blockKind", "blockedUntil", "city", "createdAt", "email", "id", "lastSignedIn", "loginMethod", "name", "phone", "role", "state"]);
    expect(row).toMatchObject({ id: target.id, email: target.email, city: "Bagé", state: "RS", role: "user" });
    expect(JSON.stringify(found)).not.toContain(BCRYPT);
  });

  it("quem não é administrador continua sem acesso à busca", async () => {
    const { ctx } = h.context("10.9.9.10", (await db.getUserById(target.id)) as never);
    await expect(appRouter.createCaller(ctx).admin.searchUsers({ query: "a" })).rejects.toThrow();
  });
});
