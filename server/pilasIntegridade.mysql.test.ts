/**
 * PR A (auditoria 360°), parte 2: intenções de Pix, conciliação de pagamentos órfãos,
 * corridas com a exclusão de conta e a consulta de status, contra um MySQL de verdade.
 * Só a API do Mercado Pago é simulada (nenhum pagamento real).
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco \
 *   NODE_EXTRA_CA_CERTS=/tmp/ca.pem pnpm vitest run server/pilasIntegridade.mysql.test.ts
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import mysql from "mysql2/promise";
import type { TrpcContext } from "./_core/context";

const mp = vi.hoisted(() => ({
  byKey: new Map<string, { id: string; amount: number; ref?: string }>(),
  seq: 700000,
  failBeforeCreateOnce: false,
  remote: new Map<string, { status: string; amount: number; currency: string }>(),
}));

vi.mock("./mercadopago", async importOriginal => {
  const real = await importOriginal<typeof import("./mercadopago")>();
  return {
    ...real,
    createPixPayment: vi.fn(async (params: any) => {
      if (mp.failBeforeCreateOnce) {
        mp.failBeforeCreateOnce = false;
        throw new Error("Mercado Pago fora do ar");
      }
      let pay = mp.byKey.get(params.idempotencyKey);
      if (!pay) {
        pay = { id: String(++mp.seq), amount: params.amountBRL, ref: params.externalReference };
        mp.byKey.set(params.idempotencyKey, pay);
        mp.remote.set(pay.id, { status: "pending", amount: params.amountBRL, currency: "BRL" });
      }
      return { paymentId: pay.id, status: "pending", qrCode: `qr-${pay.id}`, qrCodeBase64: `b64-${pay.id}`, ticketUrl: `https://mp.test/${pay.id}`, expiresAt: params.expiresAt ?? new Date(Date.now() + 30 * 60_000) };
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
const TAG = `pin-${Date.now()}`;

describe.skipIf(!url)("PR A — intenções de Pix e conciliação (MySQL real)", () => {
  let conn: mysql.Connection;
  let appRouter: typeof import("./routers").appRouter;
  let db: typeof import("./db");
  let recon: typeof import("./pixReconcile");
  const saved = { VITEST: process.env.VITEST, NODE_ENV: process.env.NODE_ENV, DATABASE_URL: process.env.DATABASE_URL };
  const userIds: number[] = [];
  let pkgId = 0;

  const ctxFor = (id: number, role: "user" | "admin" = "user") =>
    ({
      user: { id, openId: `${TAG}-${id}`, email: `${TAG}-${id}@t.test`, name: `U${id}`, role, loginMethod: "local", createdAt: new Date(), updatedAt: new Date(), lastSignedIn: new Date() },
      req: { protocol: "https", headers: {} },
      res: { clearCookie: () => {} },
    }) as unknown as TrpcContext;

  async function newUser(label: string) {
    const [res] = await conn.execute("INSERT INTO users (openId, name, email) VALUES (?, ?, ?)", [`${TAG}-${label}`, `Jogador ${label}`, `${TAG}-${label}@t.test`]);
    const id = (res as mysql.ResultSetHeader).insertId;
    userIds.push(id);
    return id;
  }
  async function one(sql: string, args: unknown[] = []) {
    const [rows] = (await conn.query(sql, args)) as any;
    return rows[0];
  }
  async function count(table: string, where: string, args: unknown[]) {
    return Number((await one(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`, args)).n);
  }

  beforeAll(async () => {
    delete process.env.VITEST;
    process.env.NODE_ENV = "development";
    process.env.DATABASE_URL = url!;
    process.env.MERCADO_PAGO_ACCESS_TOKEN = "TEST-fake";
    conn = await mysql.createConnection(url!);
    ({ appRouter } = await import("./routers"));
    db = await import("./db");
    recon = await import("./pixReconcile");
    const [p] = await conn.execute("INSERT INTO pilasPackages (name, pilas, priceCents, bonusPilas, active) VALUES (?, 100, 1000, 0, 1)", [`PacoteI ${TAG}`]);
    pkgId = (p as mysql.ResultSetHeader).insertId;
  });

  afterAll(async () => {
    if (userIds.length) {
      await conn.query("DELETE FROM pilasTransactions WHERE userId IN (?)", [userIds]);
      await conn.query("DELETE FROM pixPayments WHERE userId IN (?)", [userIds]);
      await conn.query("DELETE FROM pilasBalance WHERE userId IN (?)", [userIds]);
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
    mp.failBeforeCreateOnce = false;
  });

  // ── Intenção de Pix ──
  it("falha do Mercado Pago ANTES de criar: a nova tentativa reaproveita a mesma intenção", async () => {
    const uid = await newUser("pre");
    const caller = appRouter.createCaller(ctxFor(uid));
    mp.failBeforeCreateOnce = true;
    await expect(caller.pilas.createPixPayment({ packageId: pkgId })).rejects.toThrow();
    const row1 = await one("SELECT id, intentKey, mpPaymentId FROM pixPayments WHERE userId = ?", [uid]);
    expect(row1.mpPaymentId).toBeNull();
    const ok = await caller.pilas.createPixPayment({ packageId: pkgId });
    const row2 = await one("SELECT id, intentKey, mpPaymentId FROM pixPayments WHERE userId = ?", [uid]);
    expect(row2.id).toBe(row1.id);
    expect(row2.intentKey).toBe(row1.intentKey);
    expect(row2.mpPaymentId).toBe(ok.paymentId);
    expect(mp.byKey.get(row1.intentKey)?.id).toBe(ok.paymentId); // a chave do Mercado Pago é a da intenção
    expect(await count("pixPayments", "userId = ?", [uid])).toBe(1);
  });

  it("dez cliques simultâneos criam um Pix só", async () => {
    const uid = await newUser("dez");
    const caller = appRouter.createCaller(ctxFor(uid));
    const results = await Promise.all(Array.from({ length: 10 }, () => caller.pilas.createPixPayment({ packageId: pkgId })));
    expect(new Set(results.map(r => r.paymentId)).size).toBe(1);
    expect(mp.byKey.size).toBe(1);
    expect(await count("pixPayments", "userId = ?", [uid])).toBe(1);
  });

  it("a resposta repetida traz o mesmo QR e vencimento gravados", async () => {
    const uid = await newUser("qr");
    const caller = appRouter.createCaller(ctxFor(uid));
    const a = await caller.pilas.createPixPayment({ packageId: pkgId });
    const b = await caller.pilas.createPixPayment({ packageId: pkgId });
    expect(b).toEqual(a);
  });

  it("recusado, cancelado ou estornado libera o pacote para uma compra nova", async () => {
    for (const remoteStatus of ["rejected", "cancelled"]) {
      const uid = await newUser(`lib-${remoteStatus}`);
      const caller = appRouter.createCaller(ctxFor(uid));
      const first = await caller.pilas.createPixPayment({ packageId: pkgId });
      mp.remote.set(first.paymentId, { status: remoteStatus, amount: 10, currency: "BRL" });
      const checked: any = await caller.pilas.checkPaymentStatus({ paymentId: first.paymentId });
      expect(checked.status).toBe(remoteStatus);
      const second = await caller.pilas.createPixPayment({ packageId: pkgId });
      expect(second.paymentId).not.toBe(first.paymentId);
    }
    const uid = await newUser("lib-refund");
    const caller = appRouter.createCaller(ctxFor(uid));
    const first = await caller.pilas.createPixPayment({ packageId: pkgId });
    await db.updatePixPaymentStatus({ id: first.paymentId, status: "refunded", amount: 10, currency: "BRL" });
    const second = await caller.pilas.createPixPayment({ packageId: pkgId });
    expect(second.paymentId).not.toBe(first.paymentId);
  });

  it("Pix vencido libera o pacote, mas o registro antigo ainda é creditado se for pago", async () => {
    const uid = await newUser("venc");
    const caller = appRouter.createCaller(ctxFor(uid));
    const first = await caller.pilas.createPixPayment({ packageId: pkgId });
    await conn.execute("UPDATE pixPayments SET expiresAt = DATE_SUB(NOW(), INTERVAL 1 MINUTE) WHERE mpPaymentId = ?", [first.paymentId]);
    const second = await caller.pilas.createPixPayment({ packageId: pkgId });
    expect(second.paymentId).not.toBe(first.paymentId);
    expect(await count("pixPayments", "userId = ?", [uid])).toBe(2);
    const credited = await db.updatePixPaymentStatus({ id: first.paymentId, status: "approved", amount: 10, currency: "BRL" });
    expect(credited).toBe(true);
  });

  it("mudança de preço do pacote abre uma intenção nova com o valor novo", async () => {
    const uid = await newUser("preco");
    const [p] = await conn.execute("INSERT INTO pilasPackages (name, pilas, priceCents, bonusPilas, active) VALUES (?, 50, 500, 0, 1)", [`PacoteP ${TAG}`]);
    const id = (p as mysql.ResultSetHeader).insertId;
    try {
      const caller = appRouter.createCaller(ctxFor(uid));
      const first = await caller.pilas.createPixPayment({ packageId: id });
      expect(first.amountBRL).toBe(5);
      await conn.execute("UPDATE pilasPackages SET priceCents = 700 WHERE id = ?", [id]);
      const second = await caller.pilas.createPixPayment({ packageId: id });
      expect(second.amountBRL).toBe(7);
      expect(second.paymentId).not.toBe(first.paymentId);
    } finally {
      await conn.query("DELETE FROM pixPayments WHERE packageId = ?", [id]);
      await conn.query("DELETE FROM pilasPackages WHERE id = ?", [id]);
    }
  });

  it("pagamentos pendentes não listam intenções sem pagamento", async () => {
    const uid = await newUser("lista");
    await db.openPixIntent({ userId: uid, packageId: pkgId, amountCents: 1000, pilasToCredit: 100 });
    expect(await db.getPendingPixPayments(uid)).toHaveLength(0);
  });

  it("controle negativo: outro jogador não consulta o Pix alheio", async () => {
    const owner = await newUser("dono");
    const other = await newUser("intruso");
    const pay = await appRouter.createCaller(ctxFor(owner)).pilas.createPixPayment({ packageId: pkgId });
    await expect(appRouter.createCaller(ctxFor(other)).pilas.checkPaymentStatus({ paymentId: pay.paymentId })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("attachPixPayment recusa ligar outro pagamento a uma intenção já ligada", async () => {
    const uid = await newUser("attach");
    const { payment } = await db.openPixIntent({ userId: uid, packageId: pkgId, amountCents: 1000, pilasToCredit: 100 });
    const mk = (paymentId: string) => ({ paymentId, qrCode: null, qrCodeBase64: null, ticketUrl: null, expiresAt: new Date(Date.now() + 60_000) });
    await db.attachPixPayment(payment.id, mk("A1"));
    await expect(db.attachPixPayment(payment.id, mk("B2"))).rejects.toThrow(/já está ligada/);
    await expect(db.attachPixPayment(payment.id, mk("A1"))).resolves.toMatchObject({ mpPaymentId: "A1" });
  });

  // ── Divergência na consulta (P2-009) ──
  it("consulta com divergência marca a conferência necessária e não credita", async () => {
    const uid = await newUser("div");
    const caller = appRouter.createCaller(ctxFor(uid));
    const pay = await caller.pilas.createPixPayment({ packageId: pkgId });
    mp.remote.set(pay.paymentId, { status: "approved", amount: 1, currency: "BRL" });
    const res: any = await caller.pilas.checkPaymentStatus({ paymentId: pay.paymentId });
    expect(res).toMatchObject({ status: "pending", credited: false, externalStatus: "approved", needsReconciliation: true });
    expect(await count("pilasTransactions", "userId = ?", [uid])).toBe(0);
  });

  it("consulta que credita informa crédito confirmado e sem divergência", async () => {
    const uid = await newUser("cred");
    const caller = appRouter.createCaller(ctxFor(uid));
    const pay = await caller.pilas.createPixPayment({ packageId: pkgId });
    mp.remote.set(pay.paymentId, { status: "approved", amount: 10, currency: "BRL" });
    const res: any = await caller.pilas.checkPaymentStatus({ paymentId: pay.paymentId });
    expect(res).toMatchObject({ status: "approved", credited: true, externalStatus: "approved", needsReconciliation: false, balance: 100 });
  });

  // ── Conciliação de pagamento órfão ──
  async function orphan(label: string, amountCents = 1000) {
    const uid = await newUser(label);
    const { payment } = await db.openPixIntent({ userId: uid, packageId: pkgId, amountCents, pilasToCredit: 100 });
    return { uid, intent: payment };
  }

  it("aviso de pagamento órfão liga pela referência externa e credita uma vez, mesmo em paralelo", async () => {
    const { uid, intent } = await orphan("orf1");
    const remote = { id: `${TAG}-o1`, status: "approved", amount: 10, currency: "BRL", externalReference: intent.intentKey };
    const results = await Promise.all(Array.from({ length: 6 }, () => db.updatePixPaymentStatus(remote)));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await count("pilasTransactions", "userId = ? AND type = 'purchase'", [uid])).toBe(1);
    const row = await one("SELECT mpPaymentId, status, credited FROM pixPayments WHERE userId = ?", [uid]);
    expect(row).toMatchObject({ mpPaymentId: `${TAG}-o1`, status: "approved", credited: 1 });
    expect((await one("SELECT balance FROM pilasBalance WHERE userId = ?", [uid])).balance).toBe(100);
  });

  it("controle negativo: referência desconhecida não liga nem credita", async () => {
    await orphan("orf2");
    const credited = await db.updatePixPaymentStatus({ id: `${TAG}-o2`, status: "approved", amount: 10, currency: "BRL", externalReference: "nao-existe" });
    expect(credited).toBe(false);
  });

  it("controle negativo: órfão com valor ou moeda divergente liga, mas não credita", async () => {
    const a = await orphan("orf3");
    expect(await db.updatePixPaymentStatus({ id: `${TAG}-o3`, status: "approved", amount: 99, currency: "BRL", externalReference: a.intent.intentKey })).toBe(false);
    const b = await orphan("orf4");
    expect(await db.updatePixPaymentStatus({ id: `${TAG}-o4`, status: "approved", amount: 10, currency: "USD", externalReference: b.intent.intentKey })).toBe(false);
    expect(await count("pilasTransactions", "userId IN (?, ?)", [a.uid, b.uid])).toBe(0);
  });

  it("controle negativo: referência externa diferente da intenção do pagamento impede o crédito", async () => {
    const uid = await newUser("ref");
    const { payment } = await db.openPixIntent({ userId: uid, packageId: pkgId, amountCents: 1000, pilasToCredit: 100 });
    await db.attachPixPayment(payment.id, { paymentId: `${TAG}-r1`, qrCode: null, qrCodeBase64: null, ticketUrl: null, expiresAt: new Date(Date.now() + 60_000) });
    expect(await db.updatePixPaymentStatus({ id: `${TAG}-r1`, status: "approved", amount: 10, currency: "BRL", externalReference: "outra-intencao" })).toBe(false);
    expect(await db.updatePixPaymentStatus({ id: `${TAG}-r1`, status: "approved", amount: 10, currency: "BRL", externalReference: payment.intentKey })).toBe(true);
  });

  it("conciliação: liga e credita o aprovado, ignora o inexistente, registra a falha e não repete", async () => {
    const a = await orphan("rc-ok");
    const b = await orphan("rc-none");
    const c = await orphan("rc-fail");
    const d = await orphan("rc-pend");
    await conn.query("UPDATE pixPayments SET createdAt = DATE_SUB(NOW(), INTERVAL 1 HOUR) WHERE userId IN (?)", [[a.uid, b.uid, c.uid, d.uid]]);
    const remoteFor: Record<string, any> = {
      [a.intent.intentKey as string]: { id: `${TAG}-rc1`, status: "approved", amount: 10, currency: "BRL", externalReference: a.intent.intentKey },
      [d.intent.intentKey as string]: { id: `${TAG}-rc4`, status: "pending", amount: 10, currency: "BRL", externalReference: d.intent.intentKey },
    };
    const search = vi.fn(async (ref: string) => {
      if (ref === c.intent.intentKey) throw new Error("Mercado Pago fora do ar");
      return remoteFor[ref] ? [remoteFor[ref]] : [];
    });
    const get = vi.fn(async (id: string) => Object.values(remoteFor).find(r => r.id === id));
    const mine = <T extends { id: number }>(rows: T[]) => rows.filter(r => [a, b, c, d].some(x => x.intent.id === r.id));
    const overrides = {
      list: async (kind: any, options: any) => mine(await db.listPixReconcileBatch(kind, options)),
      search,
      get,
    };
    const summary = await recon.reconcileOrphanPixIntents({ olderThanMs: 60_000 }, overrides as any);
    expect(summary).toEqual({ checked: 4, attached: 2, credited: 1, refunded: 0, notFound: 1, divergent: 0, escalated: 0, failed: 1 });
    expect(await count("pilasTransactions", "userId = ? AND type = 'purchase'", [a.uid])).toBe(1);
    expect((await one("SELECT mpPaymentId, status FROM pixPayments WHERE userId = ?", [d.uid]))).toMatchObject({ mpPaymentId: `${TAG}-rc4`, status: "pending" });
    // as sem resposta foram adiadas: a fila não repete a mesma intenção de imediato
    const again = await recon.reconcileOrphanPixIntents({ olderThanMs: 60_000 }, overrides as any);
    expect(again).toEqual({ checked: 0, attached: 0, credited: 0, refunded: 0, notFound: 0, divergent: 0, escalated: 0, failed: 0 });
    // vencido o adiamento, voltam à fila (e a que falhou continua falhando, sem creditar nada)
    await conn.query("UPDATE pixPayments SET nextReconcileAt = NULL WHERE userId IN (?)", [[b.uid, c.uid]]);
    const later = await recon.reconcileOrphanPixIntents({ olderThanMs: 60_000 }, overrides as any);
    expect(later).toEqual({ checked: 2, attached: 0, credited: 0, refunded: 0, notFound: 1, divergent: 0, escalated: 0, failed: 1 });
    expect(await count("pilasTransactions", "userId = ? AND type = 'purchase'", [a.uid])).toBe(1);
  });

  it("conciliação ignora intenção recente (a requisição de criação ainda pode estar em curso)", async () => {
    const { intent } = await orphan("rc-new");
    const listed = await db.listPixReconcileBatch("orphan", { olderThanMs: 60_000, limit: 500 });
    expect(listed.some(r => r.id === intent.id)).toBe(false);
  });

  it("controle negativo: só administrador executa a conciliação", async () => {
    const uid = await newUser("naoadmin");
    await expect(appRouter.createCaller(ctxFor(uid)).pilas.adminReconcilePix()).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  // ── Corridas com a exclusão de conta (P1-001) ──
  it("exclusão simultânea com crédito: crédito uma vez, conta anonimizada, nenhum registro órfão", async () => {
    const uid = await newUser("corrida1");
    const caller = appRouter.createCaller(ctxFor(uid));
    const pay = await caller.pilas.createPixPayment({ packageId: pkgId });
    const [mode, credited] = await Promise.all([
      db.deleteUserById(uid),
      db.updatePixPaymentStatus({ id: pay.paymentId, status: "approved", amount: 10, currency: "BRL" }),
    ]);
    expect(mode.mode).toBe("anonymized");
    expect(credited).toBe(true);
    expect(await count("users", "id = ?", [uid])).toBe(1);
    expect(await count("pilasTransactions", "userId = ?", [uid])).toBe(1);
    expect((await one("SELECT balance FROM pilasBalance WHERE userId = ?", [uid])).balance).toBe(100);
  });

  it("exclusão de conta sem histórico corre com a abertura de Pix: nunca sobra registro sem conta", async () => {
    for (let i = 0; i < 12; i++) {
      const uid = await newUser(`corrida2-${i}`);
      const outcomes = await Promise.allSettled([
        db.deleteUserById(uid),
        db.openPixIntent({ userId: uid, packageId: pkgId, amountCents: 1000, pilasToCredit: 100 }),
      ]);
      expect(outcomes[0].status).toBe("fulfilled");
      const intents = await count("pixPayments", "userId = ?", [uid]);
      const userRows = await count("users", "id = ?", [uid]);
      const orphans = await count("pixPayments p", "p.userId = ? AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id = p.userId)", [uid]);
      expect(orphans).toBe(0);
      // Ou a conta sumiu e o Pix nem chegou a existir; ou o Pix existe e a conta foi anonimizada.
      expect(intents === 0 ? userRows === 0 : userRows === 1).toBe(true);
      const result = (outcomes[0] as PromiseFulfilledResult<{ mode: string }>).value;
      expect(result.mode).toBe(intents === 0 ? "deleted" : "anonymized");
    }
  });

  it("pagamento gravado por outra transação ainda não confirmada: a exclusão espera e anonimiza, sem levar o registro", async () => {
    const uid = await newUser("espera");
    const other = await mysql.createConnection(url!);
    try {
      await other.beginTransaction();
      await other.execute("INSERT INTO pixPayments (userId, packageId, mpPaymentId, intentKey, status, amountCents, pilasToCredit, credited) VALUES (?, ?, ?, ?, 'pending', 1000, 100, 0)", [uid, pkgId, `${TAG}-espera`, `${TAG}-espera-k`]);
      const deleting = db.deleteUserById(uid);
      await new Promise(resolve => setTimeout(resolve, 400));
      await other.commit();
      await expect(deleting).resolves.toEqual({ mode: "anonymized" });
    } finally {
      await other.end();
    }
    expect(await count("pixPayments", "userId = ?", [uid])).toBe(1);
    expect(await count("users", "id = ?", [uid])).toBe(1);
  });

  it("conta anonimizada tem dados pessoais removidos e a conta fica inutilizável", async () => {
    const uid = await newUser("pessoal");
    await conn.execute("UPDATE users SET phone = '51999999999', state = 'RS', city = 'Pelotas', googleLinked = 1 WHERE id = ?", [uid]);
    await conn.execute("INSERT INTO whatsappOffers (userId, phone, acceptedAt, textVersion) VALUES (?, '51999999999', NOW(), 'v1')", [uid]);
    await db.openPixIntent({ userId: uid, packageId: pkgId, amountCents: 1000, pilasToCredit: 100 });
    const before = await one("SELECT sessionVersion FROM users WHERE id = ?", [uid]);
    await db.deleteUserById(uid);
    const after = await one("SELECT name, email, phone, state, city, pinHash, googleLinked, loginMethod, sessionVersion FROM users WHERE id = ?", [uid]);
    expect(after).toMatchObject({ name: "Conta removida", email: null, phone: null, state: null, city: null, pinHash: null, googleLinked: 0, loginMethod: "removida" });
    expect(after.sessionVersion).toBe(before.sessionVersion + 1);
    expect(await count("whatsappOffers", "userId = ?", [uid])).toBe(0);
    // Repetir a exclusão é inofensivo e o e-mail antigo fica livre para um novo cadastro.
    await expect(db.deleteUserById(uid)).resolves.toEqual({ mode: "anonymized" });
    expect(await count("users", "email = ?", [`${TAG}-pessoal@t.test`])).toBe(0);
  });

  it("excluir uma conta que não existe não falha", async () => {
    await expect(db.deleteUserById(2_000_000_000)).resolves.toEqual({ mode: "deleted" });
  });
});
