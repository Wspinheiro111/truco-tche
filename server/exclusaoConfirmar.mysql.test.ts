/**
 * `deleteUserById(id, { confirmar })` contra um MySQL de verdade: a conferência que a limpeza das contas de teste
 * faz DENTRO da transação de cada exclusão, com a conta já travada e antes de qualquer escrita.
 *   - sem a opção, nada muda (é a chamada do painel de administrador);
 *   - `confirmar` recebe a conta como a transação a leu (id, e-mail, papel, openId);
 *   - `confirmar` devolvendo false recusa (UserDeletionRefusedError) e NADA é alterado;
 *   - uma mudança concorrente (outra sessão promove a conta a administrador enquanto a exclusão espera a trava) é vista
 *     pela conferência, porque ela roda depois que a trava foi obtida.
 *
 *   - com `sanitizarLogsDeErro(true)` (o modo do comando de limpeza), a falha da limpeza do e-mail do pagador depois de uma
 *     desativação registra só o código do erro, não a mensagem do banco, a consulta nem o e-mail (P3-084-R2-01). Esse teste
 *     cria um gatilho em pixPayments, então o usuário do banco de teste precisa do privilégio TRIGGER (como o pilasFase0).
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco pnpm vitest run server/exclusaoConfirmar.mysql.test.ts
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { inspect } from "node:util";
import mysql from "mysql2/promise";
import { contaElegivel } from "./contasDeTeste";

const rawUrl = process.env.MYSQL_IT_DATABASE_URL;
const url = rawUrl && ["127.0.0.1", "localhost"].includes(new URL(rawUrl).hostname) ? rawUrl : undefined;
const TAG = `exc-${Date.now()}`;

describe.skipIf(!url)("deleteUserById com confirmar (MySQL real)", () => {
  let conn: mysql.Connection;
  let conn2: mysql.Connection;
  let db: typeof import("./db");
  const saved = { VITEST: process.env.VITEST, NODE_ENV: process.env.NODE_ENV, DATABASE_URL: process.env.DATABASE_URL };
  const userIds: number[] = [];

  async function novaConta(label: string, email: string | null = `${TAG}-${label}@teste.local`, role: "user" | "admin" = "user") {
    const [res] = await conn.execute("INSERT INTO users (openId, name, email, role) VALUES (?, ?, ?, ?)", [`${TAG}-${label}`, `Jogador ${label}`, email, role]);
    const id = (res as mysql.ResultSetHeader).insertId;
    userIds.push(id);
    await conn.execute("INSERT INTO matches (userId, result, score) VALUES (?, 'win', '12-5')", [id]);
    return id;
  }
  const linha = async (id: number) => ((await conn.query("SELECT id, email, role, openId, name FROM users WHERE id = ?", [id])) as any)[0][0];
  const partidas = async (id: number) => Number(((await conn.query("SELECT COUNT(*) AS n FROM matches WHERE userId = ?", [id])) as any)[0][0].n);

  /**
   * Espera a exclusão chegar à trava da linha: a consulta `... from users ... for update` aparece na lista de processos
   * do MySQL enquanto espera (uma consulta que não espera termina em milissegundos e nunca é vista). Se ela nunca
   * aparecer, o teste falha: a exclusão não esperou, e a conferência não estaria sendo provada.
   */
  async function esperarExclusaoParada() {
    for (let i = 0; i < 200; i++) {
      const [rows] = (await conn.query(
        "SELECT COUNT(*) AS n FROM information_schema.processlist WHERE COMMAND = 'Query' AND INFO LIKE '%from `users`%for update%' AND ID <> CONNECTION_ID()",
      )) as any;
      if (Number(rows[0].n) >= 1) {
        await new Promise(r => setTimeout(r, 300));
        return;
      }
      await new Promise(r => setTimeout(r, 25));
    }
    throw new Error("a exclusão não chegou à trava da linha");
  }

  beforeAll(async () => {
    delete process.env.VITEST;
    process.env.NODE_ENV = "development";
    process.env.DATABASE_URL = url!;
    conn = await mysql.createConnection(url!);
    conn2 = await mysql.createConnection(url!);
    db = await import("./db");
  });

  afterAll(async () => {
    if (userIds.length) {
      await conn.query("DELETE FROM pilasBalance WHERE userId IN (?)", [userIds]);
      await conn.query("DELETE FROM matches WHERE userId IN (?)", [userIds]);
      await conn.query("DELETE FROM users WHERE id IN (?)", [userIds]);
    }
    await conn2.end();
    await conn.end();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("sem a opção: apaga como sempre (chamada do painel de administrador) e id inexistente continua sendo no-op", async () => {
    const id = await novaConta("padrao");
    expect(await db.deleteUserById(id)).toEqual({ mode: "deleted" });
    expect(await linha(id)).toBeUndefined();
    expect(await partidas(id)).toBe(0);
    expect(await db.deleteUserById(2147483000)).toEqual({ mode: "deleted" });
  });

  it("confirmar recebe a conta travada (id, e-mail, papel, openId) e, devolvendo true, a exclusão segue", async () => {
    const id = await novaConta("recebe");
    let visto: unknown = "nada";
    const r = await db.deleteUserById(id, { confirmar: c => { visto = c; return true; } });
    expect(r).toEqual({ mode: "deleted" });
    expect(visto).toEqual({ id, email: `${TAG}-recebe@teste.local`, role: "user", openId: `${TAG}-recebe` });
    expect(await linha(id)).toBeUndefined();
  });

  it("confirmar devolvendo false recusa e NADA é alterado (conta, partidas e amizade ficam)", async () => {
    const id = await novaConta("recusa");
    const amigo = await novaConta("amigo", `${TAG}-amigo@gmail.com`);
    await conn.execute("INSERT INTO friendships (requesterId, addresseeId, status) VALUES (?, ?, 'accepted')", [id, amigo]);
    const antes = await linha(id);
    await expect(db.deleteUserById(id, { confirmar: () => false })).rejects.toMatchObject({ name: "UserDeletionRefusedError" });
    expect(await linha(id)).toEqual(antes);
    expect(await partidas(id)).toBe(1);
    expect(Number(((await conn.query("SELECT COUNT(*) AS n FROM friendships WHERE requesterId = ?", [id])) as any)[0][0].n)).toBe(1);
  });

  it("conta que não existe: confirmar recebe null e, sendo elegibilidade, a exclusão é recusada", async () => {
    let visto: unknown = "nada";
    await expect(db.deleteUserById(2147483001, { confirmar: c => { visto = c; return contaElegivel(c); } })).rejects.toMatchObject({ name: "UserDeletionRefusedError" });
    expect(visto).toBeNull();
  });

  it("administrador e e-mail de gente de verdade são recusados pela conferência da limpeza", async () => {
    const adm = await novaConta("adm", `${TAG}-adm@teste.local`, "admin");
    const real = await novaConta("real", `${TAG}-real@gmail.com`);
    for (const id of [adm, real]) {
      await expect(db.deleteUserById(id, { confirmar: contaElegivel })).rejects.toMatchObject({ name: "UserDeletionRefusedError" });
      expect(await linha(id)).toBeDefined();
      expect(await partidas(id)).toBe(1);
    }
  });

  it("conta com saldo de Pilas: com confirmar true é desativada (mesmo caminho do painel)", async () => {
    const id = await novaConta("pilas");
    await conn.execute("INSERT INTO pilasBalance (userId, balance, totalPurchased) VALUES (?, 150, 150)", [id]);
    expect(await db.deleteUserById(id, { confirmar: contaElegivel })).toEqual({ mode: "anonymized" });
    const l = await linha(id);
    expect(l.openId).toBe(`removida-${id}`);
    expect(l.email).toBeNull();
    expect(l.name).toBe("Conta removida");
    expect(await partidas(id)).toBe(0);
    expect(Number(((await conn.query("SELECT balance FROM pilasBalance WHERE userId = ?", [id])) as any)[0][0].balance)).toBe(150);
  });

  it("concorrência real: a conta vira administrador enquanto a exclusão espera a trava; a conferência pega e nada é apagado", async () => {
    const id = await novaConta("corrida");
    // Outra sessão trava a linha antes da exclusão começar.
    await conn2.query("START TRANSACTION");
    await conn2.query("SELECT id FROM users WHERE id = ? FOR UPDATE", [id]);
    const exclusao = db.deleteUserById(id, { confirmar: contaElegivel });
    const resultado = exclusao.then(() => "apagou", (e: Error) => e.name);
    await esperarExclusaoParada();
    await conn2.query("UPDATE users SET role = 'admin' WHERE id = ?", [id]);
    await conn2.query("COMMIT");
    expect(await resultado).toBe("UserDeletionRefusedError");
    const l = await linha(id);
    expect(l.role).toBe("admin");
    expect(await partidas(id)).toBe(1);
  });

  it("concorrência real: o e-mail vira o de uma pessoa de verdade durante a espera; recusado, conta intacta", async () => {
    const id = await novaConta("troca");
    await conn2.query("START TRANSACTION");
    await conn2.query("SELECT id FROM users WHERE id = ? FOR UPDATE", [id]);
    const exclusao = db.deleteUserById(id, { confirmar: contaElegivel });
    const resultado = exclusao.then(() => "apagou", (e: Error) => e.name);
    await esperarExclusaoParada();
    await conn2.query("UPDATE users SET email = ? WHERE id = ?", [`${TAG}-troca@gmail.com`, id]);
    await conn2.query("COMMIT");
    expect(await resultado).toBe("UserDeletionRefusedError");
    expect((await linha(id)).email).toBe(`${TAG}-troca@gmail.com`);
    expect(await partidas(id)).toBe(1);
  });
  /**
   * Falha da limpeza do e-mail do pagador (`scrubRemovedAccountPayerEmails`, que `deleteUserById` chama fora da transação
   * depois de desativar uma conta): um gatilho em pixPayments faz o UPDATE falhar com uma mensagem que traz um texto
   * sensível. A exclusão em si dá certo (a conta é desativada) e o erro só é registrado.
   */
  async function desativarComPixEFalhaNaLimpeza(label: string) {
    const id = await novaConta(label);
    await conn.execute("INSERT INTO pilasBalance (userId, balance, totalPurchased) VALUES (?, 150, 150)", [id]);
    const [p] = await conn.execute("INSERT INTO pilasPackages (name, pilas, priceCents, bonusPilas, active) VALUES (?, 100, 1000, 0, 1)", [`Pacote ${TAG}-${label}`]);
    const pacote = (p as mysql.ResultSetHeader).insertId;
    const pagador = `pagador-${TAG}-${label}@sensivel.exemplo`;
    await conn.execute("INSERT INTO pixPayments (userId, packageId, status, amountCents, pilasToCredit, credited, payerEmail) VALUES (?, ?, 'pending', 1000, 100, 0, ?)", [id, pacote, pagador]);
    return { id, pacote, pagador };
  }

  async function comGatilhoNaLimpeza<T>(corpo: () => Promise<T>): Promise<T> {
    await conn.query("DROP TRIGGER IF EXISTS exc_bloqueia_limpeza_pagador");
    await conn.query(`CREATE TRIGGER exc_bloqueia_limpeza_pagador BEFORE UPDATE ON pixPayments FOR EACH ROW BEGIN IF OLD.payerEmail LIKE '%${TAG}%' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'SEGREDO-GATILHO-${TAG}'; END IF; END`);
    try {
      return await corpo();
    } finally {
      await conn.query("DROP TRIGGER IF EXISTS exc_bloqueia_limpeza_pagador");
      await conn.query("DELETE FROM pixPayments WHERE payerEmail LIKE ?", [`%${TAG}%`]);
      await conn.query("DELETE FROM pilasPackages WHERE name LIKE ?", [`Pacote ${TAG}%`]);
    }
  }

  it("falha interna na limpeza do e-mail do pagador, com o modo da limpeza ligado: registra só o código, sem mensagem do banco, consulta nem e-mail", async () => {
    await comGatilhoNaLimpeza(async () => {
      const { id, pagador } = await desativarComPixEFalhaNaLimpeza("sanit");
      const erro = vi.spyOn(console, "error").mockImplementation(() => {});
      db.sanitizarLogsDeErro(true);
      let saida = "";
      try {
        expect(await db.deleteUserById(id, { confirmar: contaElegivel })).toEqual({ mode: "anonymized" });
        saida = erro.mock.calls.map(a => a.map(x => (typeof x === "string" ? x : inspect(x, { depth: 6 }))).join(" ")).join("\n");
      } finally {
        db.sanitizarLogsDeErro(false);
        erro.mockRestore();
      }
      expect(saida).toContain("Limpeza do e-mail do pagador adiada");
      expect(saida).toContain("(código ER_SIGNAL_EXCEPTION)");
      expect(saida).not.toMatch(/SEGREDO-GATILHO|sensivel\.exemplo|pixPayments|payerEmail|update|params/i);
      expect(saida).not.toContain(pagador);
      // A conta foi desativada mesmo assim, e o e-mail do pagador ficou para a próxima conciliação.
      expect((await linha(id)).openId).toBe(`removida-${id}`);
    });
  });

  it("CONTROLE, modo desligado (o do jogo e do painel): a mesma falha registra a mensagem do banco, então o teste acima enxerga um vazamento", async () => {
    await comGatilhoNaLimpeza(async () => {
      const { id } = await desativarComPixEFalhaNaLimpeza("controle");
      const erro = vi.spyOn(console, "error").mockImplementation(() => {});
      let saida = "";
      try {
        expect(await db.deleteUserById(id, { confirmar: contaElegivel })).toEqual({ mode: "anonymized" });
        saida = erro.mock.calls.map(a => a.map(x => (typeof x === "string" ? x : inspect(x, { depth: 6 }))).join(" ")).join("\n");
      } finally {
        erro.mockRestore();
      }
      expect(saida).toContain("SEGREDO-GATILHO");
    });
  });
});
