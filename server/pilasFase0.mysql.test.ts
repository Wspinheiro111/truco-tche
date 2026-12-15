/**
 * PR A (auditoria 360°): reprodução e regressão dos achados financeiros contra um MySQL de
 * verdade. O mesmo arquivo roda no SHA da auditoria (b36a722), onde os testes dos achados
 * confirmados FALHAM, e na correção, onde passam. Só a API do Mercado Pago é simulada
 * (nenhum pagamento real); banco, transações e travas são os do MySQL.
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco \
 *   NODE_EXTRA_CA_CERTS=/tmp/ca.pem pnpm vitest run server/pilasFase0.mysql.test.ts
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import mysql from "mysql2/promise";
import type { TrpcContext } from "./_core/context";

// ── Mercado Pago simulado: mesma chave de idempotência devolve o mesmo pagamento ──
const mp = vi.hoisted(() => ({
  byKey: new Map<string, { id: string; amount: number; ref?: string }>(),
  seq: 900000,
  failAfterCreateOnce: false,
  remote: new Map<string, { status: string; amount: number; currency: string }>(),
  calls: [] as Array<{ key: string; ref?: string }>,
}));

vi.mock("./mercadopago", async importOriginal => {
  const real = await importOriginal<typeof import("./mercadopago")>();
  return {
    ...real,
    createPixPayment: vi.fn(async (params: any) => {
      mp.calls.push({ key: params.idempotencyKey, ref: params.externalReference });
      let pay = mp.byKey.get(params.idempotencyKey);
      if (!pay) {
        pay = { id: String(++mp.seq), amount: params.amountBRL, ref: params.externalReference };
        mp.byKey.set(params.idempotencyKey, pay);
        mp.remote.set(pay.id, { status: "pending", amount: params.amountBRL, currency: "BRL" });
      }
      await new Promise(r => setTimeout(r, 15));
      if (mp.failAfterCreateOnce) {
        mp.failAfterCreateOnce = false;
        throw new Error("conexão perdida depois de criar o pagamento");
      }
      return {
        paymentId: pay.id,
        status: "pending",
        qrCode: `qr-${pay.id}`,
        qrCodeBase64: `b64-${pay.id}`,
        ticketUrl: `https://mp.test/${pay.id}`,
        expiresAt: new Date(Date.now() + 30 * 60_000),
      };
    }),
    getPaymentStatus: vi.fn(async (id: string) => {
      const r = mp.remote.get(id);
      if (!r) throw new Error("pagamento inexistente");
      const ref = [...mp.byKey.values()].find(p => p.id === id)?.ref;
      return { id, status: r.status, statusDetail: "", amount: r.amount, currency: r.currency, externalReference: ref ?? null };
    }),
    // A busca por referência (usada antes de pedir outro pagamento) lê o mesmo Mercado Pago simulado.
    searchPaymentsByExternalReference: vi.fn(async (ref: string) =>
      [...mp.byKey.values()].filter(p => p.ref === ref).map(p => {
        const r = mp.remote.get(p.id)!;
        return { id: p.id, status: r.status, statusDetail: "", amount: r.amount, currency: r.currency, externalReference: p.ref ?? null };
      })),
  };
});

const rawUrl = process.env.MYSQL_IT_DATABASE_URL;
const url = rawUrl && ["127.0.0.1", "localhost"].includes(new URL(rawUrl).hostname) ? rawUrl : undefined;
const TAG = `pf0-${Date.now()}`;

describe.skipIf(!url)("PR A — achados financeiros (MySQL real)", () => {
  let conn: mysql.Connection;
  let appRouter: typeof import("./routers").appRouter;
  let db: typeof import("./db");
  const saved = { VITEST: process.env.VITEST, NODE_ENV: process.env.NODE_ENV, DATABASE_URL: process.env.DATABASE_URL };
  const userIds: number[] = [];
  let pkgId = 0;

  const ctxFor = (id: number, role: "user" | "admin" = "user") =>
    ({
      user: { id, openId: `${TAG}-${id}`, email: `${TAG}-${id}@t.test`, name: `U${id}`, role, loginMethod: "local", createdAt: new Date(), updatedAt: new Date(), lastSignedIn: new Date() },
      req: { protocol: "https", headers: {} },
      res: { clearCookie: () => {} },
    }) as unknown as TrpcContext;

  async function newUser(label: string, extra: { email?: string | null } = {}) {
    const email = extra.email === undefined ? `${TAG}-${label}@t.test` : extra.email;
    const [res] = await conn.execute("INSERT INTO users (openId, name, email, pinHash) VALUES (?, ?, ?, 'hash')", [`${TAG}-${label}`, `Jogador ${label}`, email]);
    const id = (res as mysql.ResultSetHeader).insertId;
    userIds.push(id);
    return id;
  }
  async function count(table: string, where: string, args: unknown[]) {
    const [rows] = (await conn.query(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`, args)) as any;
    return Number(rows[0].n);
  }
  async function insertPix(userId: number, mpId: string, opts: { status?: string; credited?: boolean; amountCents?: number; pilas?: number } = {}) {
    await conn.execute(
      "INSERT INTO pixPayments (userId, packageId, mpPaymentId, status, amountCents, pilasToCredit, credited, expiresAt) VALUES (?, ?, ?, ?, ?, ?, ?, DATE_ADD(NOW(), INTERVAL 30 MINUTE))",
      [userId, pkgId, mpId, opts.status ?? "pending", opts.amountCents ?? 1000, opts.pilas ?? 100, opts.credited ? 1 : 0],
    );
  }

  beforeAll(async () => {
    delete process.env.VITEST;
    process.env.NODE_ENV = "development";
    process.env.DATABASE_URL = url!;
    process.env.MERCADO_PAGO_ACCESS_TOKEN = "TEST-fake";
    conn = await mysql.createConnection(url!);
    ({ appRouter } = await import("./routers"));
    db = await import("./db");
    const [p] = await conn.execute("INSERT INTO pilasPackages (name, pilas, priceCents, bonusPilas, active) VALUES (?, 100, 1000, 0, 1)", [`Pacote ${TAG}`]);
    pkgId = (p as mysql.ResultSetHeader).insertId;
  });

  afterAll(async () => {
    await conn.query("DROP TRIGGER IF EXISTS pf0_block_delete").catch(() => {});
    await conn.query("DROP TRIGGER IF EXISTS pf0_block_update").catch(() => {});
    if (userIds.length) {
      await conn.query("DELETE FROM pilasTransactions WHERE userId IN (?)", [userIds]);
      await conn.query("DELETE FROM pixPayments WHERE userId IN (?)", [userIds]);
      await conn.query("DELETE FROM pilasBalance WHERE userId IN (?)", [userIds]);
      await conn.query("DELETE FROM matches WHERE userId IN (?)", [userIds]);
      await conn.query("DELETE FROM users WHERE id IN (?)", [userIds]);
    }
    if (pkgId) await conn.query("DELETE FROM pilasPackages WHERE id = ?", [pkgId]);
    await conn.end();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  beforeEach(() => {
    mp.byKey.clear();
    mp.remote.clear();
    mp.calls.length = 0;
    mp.failAfterCreateOnce = false;
  });

  // ───────────────────────── P1-001 ─────────────────────────
  describe("P1-001 — exclusão de conta e registros financeiros", () => {
    it("conta com compra e extrato: o histórico financeiro sobrevive à exclusão", async () => {
      const uid = await newUser("fin");
      await insertPix(uid, `${TAG}-fin-1`, { status: "approved", credited: true });
      await conn.execute("INSERT INTO pilasBalance (userId, balance, totalPurchased, totalSpent) VALUES (?, 100, 100, 0)", [uid]);
      await conn.execute("INSERT INTO pilasTransactions (userId, type, amount, description, referenceId, balanceAfter) VALUES (?, 'purchase', 100, 'Compra', ?, 100)", [uid, `${TAG}-fin-1`]);

      await db.deleteUserById(uid);

      expect(await count("pixPayments", "userId = ?", [uid])).toBe(1);
      expect(await count("pilasTransactions", "userId = ?", [uid])).toBe(1);
      expect(await count("pilasBalance", "userId = ?", [uid])).toBe(1);
    });

    it("conta com histórico financeiro é anonimizada: sem e-mail, senha nem login", async () => {
      const uid = await newUser("anon");
      await insertPix(uid, `${TAG}-anon-1`, { status: "approved", credited: true });
      await db.deleteUserById(uid);
      const [[u]] = (await conn.query("SELECT email, pinHash, openId, name, sessionVersion, phone FROM users WHERE id = ?", [uid])) as any;
      expect(u).toBeTruthy();
      expect(u.email).toBeNull();
      expect(u.pinHash).toBeNull();
      expect(u.openId).not.toContain(TAG);
      expect(u.sessionVersion).toBeGreaterThan(0);
    });

    it("conta sem histórico financeiro é excluída de verdade, com seus dados", async () => {
      const uid = await newUser("limpa");
      await conn.execute("INSERT INTO matches (userId, result, score) VALUES (?, 'win', '12×3')", [uid]);
      await db.deleteUserById(uid);
      expect(await count("users", "id = ?", [uid])).toBe(0);
      expect(await count("matches", "userId = ?", [uid])).toBe(0);
    });

    it("falha no meio da exclusão não deixa a conta pela metade (tudo desfeito)", async () => {
      const uid = await newUser("meio");
      const [[u]] = (await conn.query("SELECT openId FROM users WHERE id = ?", [uid])) as any;
      await conn.execute("INSERT INTO matches (userId, result, score) VALUES (?, 'win', '12×3')", [uid]);
      await conn.execute("INSERT INTO emailVerificationTokens (tokenHash, userId, email, expiresAt) VALUES (?, ?, 'a@b.c', DATE_ADD(NOW(), INTERVAL 1 DAY))", [`${TAG}-tok`.padEnd(64, "0").slice(0, 64), uid]);
      await conn.query("DROP TRIGGER IF EXISTS pf0_block_delete");
      await conn.query(`CREATE TRIGGER pf0_block_delete BEFORE DELETE ON users FOR EACH ROW BEGIN IF OLD.openId = '${u.openId}' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'bloqueado pelo teste'; END IF; END`);
      try {
        await expect(db.deleteUserById(uid)).rejects.toThrow();
      } finally {
        await conn.query("DROP TRIGGER IF EXISTS pf0_block_delete");
      }
      expect(await count("users", "id = ?", [uid])).toBe(1);
      expect(await count("matches", "userId = ?", [uid])).toBe(1);
      expect(await count("emailVerificationTokens", "userId = ?", [uid])).toBe(1);
    });

    it("anonimização que falha também é desfeita por inteiro", async () => {
      const uid = await newUser("meio2");
      const [[u]] = (await conn.query("SELECT openId FROM users WHERE id = ?", [uid])) as any;
      await insertPix(uid, `${TAG}-meio2-1`, { status: "approved", credited: true });
      await conn.execute("INSERT INTO matches (userId, result, score) VALUES (?, 'win', '12×3')", [uid]);
      await conn.query("DROP TRIGGER IF EXISTS pf0_block_update");
      await conn.query(`CREATE TRIGGER pf0_block_update BEFORE UPDATE ON users FOR EACH ROW BEGIN IF OLD.openId = '${u.openId}' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'bloqueado pelo teste'; END IF; END`);
      try {
        await expect(db.deleteUserById(uid)).rejects.toThrow();
      } finally {
        await conn.query("DROP TRIGGER IF EXISTS pf0_block_update");
      }
      const [[after]] = (await conn.query("SELECT email, pinHash FROM users WHERE id = ?", [uid])) as any;
      expect(after.email).not.toBeNull();
      expect(await count("matches", "userId = ?", [uid])).toBe(1);
      expect(await count("pixPayments", "userId = ?", [uid])).toBe(1);
    });

    it("pagamento pendente de conta apagada ainda pode ser creditado depois (registro e saldo preservados)", async () => {
      const uid = await newUser("pend");
      await insertPix(uid, `${TAG}-pend-1`, { status: "pending" });
      await db.deleteUserById(uid);
      const credited = await db.updatePixPaymentStatus({ id: `${TAG}-pend-1`, status: "approved", amount: 10, currency: "BRL" });
      expect(credited).toBe(true);
      expect(await count("pilasTransactions", "userId = ? AND type = 'purchase'", [uid])).toBe(1);
    });
  });

  // ───────────────────────── P2-002 ─────────────────────────
  describe("P2-002 — Pix: uma intenção de compra, um pagamento", () => {
    it("duplo clique simultâneo no mesmo pacote cria um Pix só", async () => {
      const uid = await newUser("dbl");
      const caller = appRouter.createCaller(ctxFor(uid));
      const [a, b] = await Promise.all([caller.pilas.createPixPayment({ packageId: pkgId }), caller.pilas.createPixPayment({ packageId: pkgId })]);
      expect(a.paymentId).toBe(b.paymentId);
      expect(mp.byKey.size).toBe(1);
      expect(await count("pixPayments", "userId = ?", [uid])).toBe(1);
    });

    it("nova tentativa depois de resposta perdida devolve o mesmo Pix, sem criar outro", async () => {
      const uid = await newUser("retry");
      const caller = appRouter.createCaller(ctxFor(uid));
      mp.failAfterCreateOnce = true; // o MP cria o pagamento, mas a resposta se perde
      await expect(caller.pilas.createPixPayment({ packageId: pkgId })).rejects.toThrow();
      const again = await caller.pilas.createPixPayment({ packageId: pkgId });
      expect(mp.byKey.size).toBe(1);
      expect(again.paymentId).toBe([...mp.byKey.values()][0].id);
      expect(await count("pixPayments", "userId = ?", [uid])).toBe(1);
    });

    it("pacote diferente é outra intenção; contas diferentes não se misturam", async () => {
      const u1 = await newUser("i1");
      const u2 = await newUser("i2");
      const [p2] = await conn.execute("INSERT INTO pilasPackages (name, pilas, priceCents, bonusPilas, active) VALUES (?, 200, 1900, 0, 1)", [`Pacote2 ${TAG}`]);
      const pkg2 = (p2 as mysql.ResultSetHeader).insertId;
      try {
        const c1 = appRouter.createCaller(ctxFor(u1));
        const c2 = appRouter.createCaller(ctxFor(u2));
        const a = await c1.pilas.createPixPayment({ packageId: pkgId });
        const b = await c1.pilas.createPixPayment({ packageId: pkg2 });
        const c = await c2.pilas.createPixPayment({ packageId: pkgId });
        expect(new Set([a.paymentId, b.paymentId, c.paymentId]).size).toBe(3);
      } finally {
        await conn.query("DELETE FROM pixPayments WHERE packageId = ?", [pkg2]);
        await conn.query("DELETE FROM pilasPackages WHERE id = ?", [pkg2]);
      }
    });

    it("depois de aprovado, o jogador pode comprar o mesmo pacote de novo", async () => {
      const uid = await newUser("again");
      const caller = appRouter.createCaller(ctxFor(uid));
      const first = await caller.pilas.createPixPayment({ packageId: pkgId });
      mp.remote.set(first.paymentId, { status: "approved", amount: 10, currency: "BRL" });
      const checked = await caller.pilas.checkPaymentStatus({ paymentId: first.paymentId });
      expect(checked.status).toBe("approved");
      const second = await caller.pilas.createPixPayment({ packageId: pkgId });
      expect(second.paymentId).not.toBe(first.paymentId);
      expect(mp.byKey.size).toBe(2);
    });
  });

  // ───────────────────────── P2-009 ─────────────────────────
  describe("P2-009 — consulta de Pix devolve o estado persistido", () => {
    it("aprovado fora com valor divergente: não diz 'approved' nem credita", async () => {
      const uid = await newUser("div");
      await insertPix(uid, `${TAG}-div-1`, { amountCents: 1000 });
      mp.remote.set(`${TAG}-div-1`, { status: "approved", amount: 0.01, currency: "BRL" });
      const caller = appRouter.createCaller(ctxFor(uid));
      const res: any = await caller.pilas.checkPaymentStatus({ paymentId: `${TAG}-div-1` });
      expect(res.status).not.toBe("approved");
      expect(res.credited).toBe(false);
      expect(res.balance).toBeUndefined();
      expect(await count("pilasTransactions", "userId = ?", [uid])).toBe(0);
    });

    it("aprovado fora com moeda divergente: não diz 'approved'", async () => {
      const uid = await newUser("divm");
      await insertPix(uid, `${TAG}-divm-1`, { amountCents: 1000 });
      mp.remote.set(`${TAG}-divm-1`, { status: "approved", amount: 10, currency: "USD" });
      const res: any = await appRouter.createCaller(ctxFor(uid)).pilas.checkPaymentStatus({ paymentId: `${TAG}-divm-1` });
      expect(res.status).not.toBe("approved");
      expect(res.credited).toBe(false);
    });

    it("aprovado que confere: credita uma vez e devolve o saldo gravado", async () => {
      const uid = await newUser("ok");
      await insertPix(uid, `${TAG}-ok-1`, { amountCents: 1000, pilas: 100 });
      mp.remote.set(`${TAG}-ok-1`, { status: "approved", amount: 10, currency: "BRL" });
      const caller = appRouter.createCaller(ctxFor(uid));
      const res: any = await caller.pilas.checkPaymentStatus({ paymentId: `${TAG}-ok-1` });
      expect(res.status).toBe("approved");
      expect(res.balance).toBe(100);
      const again: any = await caller.pilas.checkPaymentStatus({ paymentId: `${TAG}-ok-1` });
      expect(again.status).toBe("approved");
      expect(again.balance).toBe(100);
      expect(await count("pilasTransactions", "userId = ? AND type = 'purchase'", [uid])).toBe(1);
    });

    it("estorno depois do crédito: a consulta mostra o estado persistido (estornado)", async () => {
      const uid = await newUser("est");
      await insertPix(uid, `${TAG}-est-1`, { amountCents: 1000, pilas: 100 });
      mp.remote.set(`${TAG}-est-1`, { status: "approved", amount: 10, currency: "BRL" });
      const caller = appRouter.createCaller(ctxFor(uid));
      await caller.pilas.checkPaymentStatus({ paymentId: `${TAG}-est-1` });
      await db.updatePixPaymentStatus({ id: `${TAG}-est-1`, status: "refunded", amount: 10, currency: "BRL" });
      const res: any = await caller.pilas.checkPaymentStatus({ paymentId: `${TAG}-est-1` });
      expect(res.status).toBe("refunded");
    });
  });

  // ───────────────────────── P2-003 ─────────────────────────
  describe("P2-003 — validação dos pacotes de Pilas (administrador)", () => {
    const admin = () => appRouter.createCaller(ctxFor(userIds[0] ?? 1, "admin"));
    const valid = { name: "Pacote válido", pilas: 100, priceCents: 1000, bonusPilas: 10 };

    it.each([
      ["preço fracionário", { priceCents: 100.5 }],
      ["Pilas fracionárias", { pilas: 1.5 }],
      ["bônus negativo", { bonusPilas: -1 }],
      ["bônus fracionário", { bonusPilas: 0.5 }],
      ["preço acima do teto", { priceCents: 100_000_000 }],
      ["Pilas acima do teto", { pilas: 1_000_000_000 }],
      ["nome vazio", { name: "   " }],
      ["nome longo demais", { name: "x".repeat(101) }],
      ["ordenação fracionária", { displayOrder: 1.5 }],
      ["selo longo demais", { badge: "y".repeat(51) }],
    ])("criação recusa %s", async (_nome, patch) => {
      await expect(admin().pilas.adminCreatePackage({ ...valid, ...patch } as any)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    });

    it.each([
      ["preço negativo", { priceCents: -5 }],
      ["preço zero", { priceCents: 0 }],
      ["preço fracionário", { priceCents: 99.99 }],
      ["Pilas negativas", { pilas: -10 }],
      ["Pilas fracionárias", { pilas: 2.5 }],
      ["bônus negativo", { bonusPilas: -3 }],
      ["nome vazio", { name: "" }],
      ["preço acima do teto", { priceCents: 2_000_000_000 }],
      ["ordenação fracionária", { displayOrder: 0.1 }],
    ])("edição recusa %s e não altera o pacote", async (_nome, patch) => {
      const before = (await conn.query("SELECT name, pilas, priceCents, bonusPilas FROM pilasPackages WHERE id = ?", [pkgId]) as any)[0][0];
      await expect(admin().pilas.adminUpdatePackage({ id: pkgId, ...patch } as any)).rejects.toMatchObject({ code: "BAD_REQUEST" });
      const after = (await conn.query("SELECT name, pilas, priceCents, bonusPilas FROM pilasPackages WHERE id = ?", [pkgId]) as any)[0][0];
      expect(after).toEqual(before);
    });

    it("edição recusa identificador inválido e edição vazia", async () => {
      await expect(admin().pilas.adminUpdatePackage({ id: -1, name: "x" } as any)).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(admin().pilas.adminUpdatePackage({ id: 1.5, name: "x" } as any)).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(admin().pilas.adminUpdatePackage({ id: pkgId } as any)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    });

    it("controle positivo: pacote válido é criado e editado", async () => {
      await admin().pilas.adminCreatePackage({ ...valid, name: `Criado ${TAG}`, badge: "NOVO", displayOrder: 3 });
      const [[row]] = (await conn.query("SELECT id, pilas, priceCents FROM pilasPackages WHERE name = ?", [`Criado ${TAG}`])) as any;
      expect(row.priceCents).toBe(1000);
      await admin().pilas.adminUpdatePackage({ id: row.id, priceCents: 1500, badge: null, active: false });
      const [[row2]] = (await conn.query("SELECT priceCents, active, badge FROM pilasPackages WHERE id = ?", [row.id])) as any;
      expect(row2.priceCents).toBe(1500);
      expect(Boolean(row2.active)).toBe(false);
      expect(row2.badge).toBeNull();
      await conn.query("DELETE FROM pilasPackages WHERE id = ?", [row.id]);
    });
  });
});
