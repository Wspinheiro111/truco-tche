/**
 * PR A (auditoria 360°), rodada 2: os achados da reauditoria do GPT, reproduzidos contra um
 * MySQL de verdade. Só o SDK do Mercado Pago é simulado (nenhum pagamento real): o código de
 * `server/mercadopago.ts` roda de verdade em cima do SDK falso.
 *
 *   MYSQL_IT_DATABASE_URL=mysql://root:root@127.0.0.1:3306/truco \
 *   NODE_EXTRA_CA_CERTS=/tmp/ca.pem pnpm vitest run server/pilasRodada2.mysql.test.ts
 *
 * Não é homologação com o Mercado Pago: o comportamento real do provedor (idempotência com corpo
 * diferente, busca por referência, reenvio de avisos) continua por homologar.
 */
import { createHmac } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import mysql from "mysql2/promise";
import type { TrpcContext } from "./_core/context";

const fake = vi.hoisted(() => {
  const state = {
    seq: 900000,
    payments: new Map<string, { id: string; status: string; amount: number; currency: string; ref: string | null; qr: boolean }>(),
    byKey: new Map<string, string>(),
    bodies: [] as Array<{ key: string; body: any }>,
    creates: 0,
    loseResponseOnce: false,
    gate: null as null | Promise<void>,
    searchOverride: null as null | ((ref: string) => any[]),
    toApi(p: { id: string; status: string; amount: number; currency: string; ref: string | null; qr: boolean }) {
      return {
        id: Number(p.id),
        status: p.status,
        status_detail: "",
        transaction_amount: p.amount,
        currency_id: p.currency,
        external_reference: p.ref ?? undefined,
        date_of_expiration: new Date(Date.now() + 25 * 60_000).toISOString(),
        point_of_interaction: p.qr ? { transaction_data: { qr_code: `qr-${p.id}`, qr_code_base64: `b64-${p.id}`, ticket_url: `https://mp.test/${p.id}` } } : undefined,
      };
    },
    add(init: { ref: string | null; status?: string; amount?: number; currency?: string; qr?: boolean }) {
      const id = String(++state.seq);
      const p = { id, status: init.status ?? "pending", amount: init.amount ?? 10, currency: init.currency ?? "BRL", ref: init.ref, qr: init.qr ?? true };
      state.payments.set(id, p);
      return p;
    },
  };
  return state;
});

vi.mock("mercadopago", () => {
  class MercadoPagoConfig {
    constructor(public options: unknown) {}
  }
  class Payment {
    constructor(_config: unknown) {}
    async create({ body, requestOptions }: any) {
      const key = requestOptions.idempotencyKey as string;
      fake.bodies.push({ key, body });
      let id = fake.byKey.get(key);
      if (!id) {
        id = fake.add({ ref: body.external_reference ?? null, amount: body.transaction_amount }).id;
        fake.byKey.set(key, id);
        fake.creates++;
      }
      if (fake.gate) await fake.gate;
      if (fake.loseResponseOnce) {
        fake.loseResponseOnce = false;
        throw new Error("conexão perdida depois de criar");
      }
      return fake.toApi(fake.payments.get(id)!);
    }
    async get({ id }: any) {
      const p = fake.payments.get(String(id));
      if (!p) throw new Error("404");
      return fake.toApi(p);
    }
    async search({ options }: any) {
      const ref = options.external_reference as string;
      const list = fake.searchOverride
        ? fake.searchOverride(ref)
        : [...fake.payments.values()].filter(p => p.ref === ref).reverse().map(p => fake.toApi(p));
      return { results: list };
    }
  }
  return { MercadoPagoConfig, Payment };
});

const rawUrl = process.env.MYSQL_IT_DATABASE_URL;
const url = rawUrl && ["127.0.0.1", "localhost"].includes(new URL(rawUrl).hostname) ? rawUrl : undefined;
const TAG = `r2-${Date.now()}`;
const SECRET = "segredo-r2";

describe.skipIf(!url)("PR A rodada 2 — reauditoria (MySQL real, SDK do Mercado Pago simulado)", () => {
  let conn: mysql.Connection;
  let appRouter: typeof import("./routers").appRouter;
  let db: typeof import("./db");
  let recon: typeof import("./pixReconcile");
  let webhook: typeof import("./pixWebhook");
  const saved = { VITEST: process.env.VITEST, NODE_ENV: process.env.NODE_ENV, DATABASE_URL: process.env.DATABASE_URL, TOKEN: process.env.MERCADO_PAGO_ACCESS_TOKEN, SECRET: process.env.MERCADO_PAGO_WEBHOOK_SECRET };
  const userIds: number[] = [];
  let pkgId = 0;
  /** Esta versão do código já tem a rodada 2 (a reprodução no HEAD anterior não tem). */
  let NEW = false;

  const ctxFor = (id: number, sessionVersion = 0) =>
    ({
      user: { id, openId: `${TAG}-${id}`, email: `${TAG}-${id}@t.test`, name: `U${id}`, role: "user", loginMethod: "local", sessionVersion, createdAt: new Date(), updatedAt: new Date(), lastSignedIn: new Date() },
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
  const balanceOf = async (uid: number) => Number((await one("SELECT balance FROM pilasBalance WHERE userId = ?", [uid]))?.balance ?? 0);

  /** Intenção sem pagamento ligado, criada há `ageMin` minutos. */
  async function seedIntent(uid: number, ageMin = 30, extra: { amountCents?: number; pilas?: number } = {}) {
    const key = `${TAG}-k${Math.random().toString(36).slice(2, 10)}${Date.now()}`;
    const [res] = await conn.execute(
      "INSERT INTO pixPayments (userId, packageId, mpPaymentId, intentKey, openSlot, status, amountCents, pilasToCredit, credited, createdAt) VALUES (?, ?, NULL, ?, NULL, 'pending', ?, ?, 0, DATE_SUB(NOW(), INTERVAL ? MINUTE))",
      [uid, pkgId, key, extra.amountCents ?? 1000, extra.pilas ?? 100, ageMin],
    );
    return { id: (res as mysql.ResultSetHeader).insertId, key };
  }
  /** Pix já ligado a um pagamento, criado há `ageMin` minutos. */
  async function seedLinked(uid: number, mpId: string, ageMin = 30, status = "pending", credited = 0) {
    const [res] = await conn.execute(
      "INSERT INTO pixPayments (userId, packageId, mpPaymentId, intentKey, openSlot, status, amountCents, pilasToCredit, credited, createdAt) VALUES (?, ?, ?, ?, NULL, ?, 1000, 100, ?, DATE_SUB(NOW(), INTERVAL ? MINUTE))",
      [uid, pkgId, mpId, `${TAG}-l${mpId}`, status, credited, ageMin],
    );
    return (res as mysql.ResultSetHeader).insertId;
  }
  const reconcileAll = (options: { limit?: number } = {}) =>
    ((recon as any).reconcilePixPayments ?? (recon as any).reconcileOrphanPixIntents)({ olderThanMs: 60_000, ...options });

  beforeAll(async () => {
    delete process.env.VITEST;
    process.env.NODE_ENV = "development";
    process.env.DATABASE_URL = url!;
    process.env.MERCADO_PAGO_ACCESS_TOKEN = "TEST-fake";
    process.env.MERCADO_PAGO_WEBHOOK_SECRET = SECRET;
    conn = await mysql.createConnection(url!);
    ({ appRouter } = await import("./routers"));
    db = await import("./db");
    recon = await import("./pixReconcile");
    webhook = await import("./pixWebhook");
    NEW = typeof (db as any).flagPixReview === "function";
    const [p] = await conn.execute("INSERT INTO pilasPackages (name, pilas, priceCents, bonusPilas, active) VALUES (?, 100, 1000, 0, 1)", [`PacoteR2 ${TAG}`]);
    pkgId = (p as mysql.ResultSetHeader).insertId;
  });

  afterAll(async () => {
    if (userIds.length) {
      await conn.query("DELETE FROM roomChatMessages WHERE senderId IN (?)", [userIds]);
      await conn.query("DELETE FROM onlineRooms WHERE hostId IN (?)", [userIds]);
      await conn.query("DELETE FROM onlineTournaments WHERE creatorId IN (?)", [userIds]);
      await conn.query("DELETE FROM userPurchases WHERE userId IN (?)", [userIds]);
      await conn.query("DELETE FROM pilasTransactions WHERE userId IN (?)", [userIds]);
      await conn.query("DELETE FROM pixPayments WHERE userId IN (?)", [userIds]);
      await conn.query("DELETE FROM pilasBalance WHERE userId IN (?)", [userIds]);
      await conn.query("DELETE FROM users WHERE id IN (?)", [userIds]);
    }
    await conn.query("DELETE FROM passwordResetJobs WHERE email LIKE ?", [`${TAG}%`]);
    if (pkgId) await conn.query("DELETE FROM pilasPackages WHERE id = ?", [pkgId]);
    await conn.end();
    for (const [k, v] of [["VITEST", saved.VITEST], ["NODE_ENV", saved.NODE_ENV], ["DATABASE_URL", saved.DATABASE_URL], ["MERCADO_PAGO_ACCESS_TOKEN", saved.TOKEN], ["MERCADO_PAGO_WEBHOOK_SECRET", saved.SECRET]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  beforeEach(() => {
    fake.payments.clear();
    fake.byKey.clear();
    fake.bodies.length = 0;
    fake.creates = 0;
    fake.loseResponseOnce = false;
    fake.gate = null;
    fake.searchOverride = null;
  });

  // ── 1 e 2: identidade do pagamento na conciliação (P1-071-01) ──
  describe("P1-071-01 — referência externa nunca é fabricada", () => {
    it("controle: pagamento com a referência certa é ligado e creditado uma vez", async () => {
      const uid = await newUser("ok");
      const intent = await seedIntent(uid);
      const pay = fake.add({ ref: intent.key, status: "approved" });
      const first = await reconcileAll();
      expect(first.attached).toBeGreaterThanOrEqual(1);
      expect((await one("SELECT mpPaymentId, credited FROM pixPayments WHERE id = ?", [intent.id]))).toMatchObject({ mpPaymentId: pay.id, credited: 1 });
      await reconcileAll();
      expect(await balanceOf(uid)).toBe(100);
    });

    it("a busca da intenção A devolve pagamento com referência B (valor e moeda iguais): zero associações e zero créditos", async () => {
      const uid = await newUser("refB");
      const intent = await seedIntent(uid);
      const other = fake.add({ ref: `${TAG}-outra-referencia`, status: "approved" });
      fake.searchOverride = () => [fake.toApi(other)];
      await reconcileAll();
      expect((await one("SELECT mpPaymentId, credited FROM pixPayments WHERE id = ?", [intent.id]))).toMatchObject({ mpPaymentId: null, credited: 0 });
      expect(await balanceOf(uid)).toBe(0);
      expect(await count("pixPayments", "mpPaymentId = ?", [other.id])).toBe(0);
    });

    it("a busca devolve pagamento SEM referência (aprovado, valor e moeda iguais): nada é ligado nem creditado", async () => {
      const uid = await newUser("refNull");
      const intent = await seedIntent(uid);
      const anon = fake.add({ ref: null, status: "approved" });
      fake.searchOverride = () => [fake.toApi(anon)];
      await reconcileAll();
      expect((await one("SELECT mpPaymentId, credited FROM pixPayments WHERE id = ?", [intent.id]))).toMatchObject({ mpPaymentId: null, credited: 0 });
      expect(await balanceOf(uid)).toBe(0);
    });

    it("dois pagamentos com a referência da mesma intenção: ambíguo, nada ligado nem creditado, divergência anotada", async () => {
      const uid = await newUser("dois");
      const intent = await seedIntent(uid);
      fake.add({ ref: intent.key, status: "approved" });
      fake.add({ ref: intent.key, status: "approved" });
      await reconcileAll();
      expect((await one("SELECT mpPaymentId, credited FROM pixPayments WHERE id = ?", [intent.id]))).toMatchObject({ mpPaymentId: null, credited: 0 });
      expect(await balanceOf(uid)).toBe(0);
      if (NEW) {
        const row = await one("SELECT needsReview, reviewNote FROM pixPayments WHERE id = ?", [intent.id]);
        expect(row.needsReview).toBe(1);
        expect(row.reviewNote).toMatch(/Mais de um pagamento/);
      }
    });

    it("referência certa, mas valor ou moeda errados: nada é ligado", async () => {
      const uid = await newUser("valor");
      const a = await seedIntent(uid);
      fake.add({ ref: a.key, status: "approved", amount: 99 });
      const uid2 = await newUser("moeda");
      const b = await seedIntent(uid2);
      fake.add({ ref: b.key, status: "approved", currency: "USD" });
      await reconcileAll();
      for (const id of [a.id, b.id]) {
        expect((await one("SELECT mpPaymentId, credited FROM pixPayments WHERE id = ?", [id]))).toMatchObject({ mpPaymentId: null, credited: 0 });
      }
      expect(await balanceOf(uid)).toBe(0);
      expect(await balanceOf(uid2)).toBe(0);
    });

    it("webhook com pagamento de referência diferente da intenção do mesmo identificador: não adota", async () => {
      const uid = await newUser("whref");
      const intent = await seedIntent(uid);
      const credited = await db.updatePixPaymentStatus({ id: "777001", status: "approved", amount: 10, currency: "BRL", externalReference: `${TAG}-nao-e-desta` });
      expect(credited).toBe(false);
      expect((await one("SELECT mpPaymentId FROM pixPayments WHERE id = ?", [intent.id])).mpPaymentId).toBeNull();
    });
  });

  // ── 3 e 4: webhook antecipado e QR (P1-071-02) ──
  describe("P1-071-02 — webhook antecipado e QR Code", () => {
    it("o aviso chega ANTES da resposta da criação: o jogador recebe o QR Code", async () => {
      const uid = await newUser("early");
      const caller = appRouter.createCaller(ctxFor(uid));
      let release!: () => void;
      fake.gate = new Promise<void>(resolve => { release = resolve; });
      const creating = caller.pilas.createPixPayment({ packageId: pkgId });
      // espera o Mercado Pago "criar" o pagamento (a resposta ainda está presa)
      for (let i = 0; i < 100 && fake.creates === 0; i++) await new Promise(r => setTimeout(r, 20));
      expect(fake.creates).toBe(1);
      const pay = [...fake.payments.values()][0];
      // o aviso é tratado agora: consulta o pagamento e adota a intenção pela referência
      const req = signed(pay.id, { type: "payment", data: { id: pay.id } });
      const res = response();
      await webhook.createMercadoPagoWebhookHandler()(req, res);
      expect(res.statusCode).toBe(200);
      expect((await one("SELECT mpPaymentId FROM pixPayments WHERE userId = ?", [uid])).mpPaymentId).toBe(pay.id);
      release();
      const view = await creating;
      expect(view.paymentId).toBe(pay.id);
      expect(view.qrCode).toBe(`qr-${pay.id}`);
      expect(view.qrCodeBase64).toBe(`b64-${pay.id}`);
      const stored = await one("SELECT qrCode, qrCodeBase64, ticketUrl FROM pixPayments WHERE userId = ?", [uid]);
      expect(stored).toMatchObject({ qrCode: `qr-${pay.id}`, qrCodeBase64: `b64-${pay.id}`, ticketUrl: `https://mp.test/${pay.id}` });
    });

    it("a conciliação recupera o QR Code de um Pix pendente cuja resposta se perdeu", async () => {
      const uid = await newUser("qrrec");
      const intent = await seedIntent(uid);
      const pay = fake.add({ ref: intent.key, status: "pending" });
      await reconcileAll();
      expect((await one("SELECT mpPaymentId, qrCode, qrCodeBase64, ticketUrl FROM pixPayments WHERE id = ?", [intent.id]))).toMatchObject({ mpPaymentId: pay.id, qrCode: `qr-${pay.id}`, qrCodeBase64: `b64-${pay.id}`, ticketUrl: `https://mp.test/${pay.id}` });
    });

    it("pedir o Pix de novo recupera o QR Code que faltava, sem sobrescrever dado válido", async () => {
      const uid = await newUser("qrfill");
      const intent = await seedIntent(uid, 30);
      await conn.execute("UPDATE pixPayments SET openSlot = ? WHERE id = ?", [`${uid}:${pkgId}`, intent.id]);
      const pay = fake.add({ ref: intent.key, status: "pending" });
      // já ligado (como um aviso antecipado deixaria), mas sem QR Code, e com uma página de pagamento já gravada
      await conn.execute("UPDATE pixPayments SET mpPaymentId = ?, ticketUrl = 'https://valido.test/p', expiresAt = DATE_ADD(NOW(), INTERVAL 20 MINUTE) WHERE id = ?", [pay.id, intent.id]);
      const view = await appRouter.createCaller(ctxFor(uid)).pilas.createPixPayment({ packageId: pkgId });
      expect(view.qrCode).toBe(`qr-${pay.id}`);
      expect(view.ticketUrl).toBe("https://valido.test/p"); // não foi sobrescrito
    });

    it("completar dados não muda estado financeiro final: Pix aprovado e creditado fica como está", async () => {
      const uid = await newUser("final");
      const id = await seedLinked(uid, "880001", 30, "approved", 1);
      await db.completePixPaymentData?.(id, "880001", { qrCode: "novo", qrCodeBase64: "n", ticketUrl: "u" });
      const row = await one("SELECT status, credited FROM pixPayments WHERE id = ?", [id]);
      expect(row).toMatchObject({ status: "approved", credited: 1 });
    });
  });

  // ── 5: conta removida durante a operação financeira (P2-071-02) ──
  describe("P2-071-02 — conta removida durante a requisição", () => {
    async function withHistory(label: string) {
      const uid = await newUser(label);
      await conn.execute("INSERT INTO pilasBalance (userId, balance, totalPurchased, totalSpent) VALUES (?, 500, 500, 0)", [uid]);
      return uid;
    }

    it("pedido autenticado ANTES da remoção não cria intenção depois dela", async () => {
      const uid = await withHistory("stale");
      const staleCaller = appRouter.createCaller(ctxFor(uid, 0)); // contexto de antes da remoção
      const { mode } = await db.deleteUserById(uid);
      expect(mode).toBe("anonymized");
      await expect(staleCaller.pilas.createPixPayment({ packageId: pkgId })).rejects.toThrow();
      expect(await count("pixPayments", "userId = ?", [uid])).toBe(0);
      expect(fake.creates).toBe(0);
    });

    it("compra na loja com o contexto antigo também é recusada, e o saldo não muda", async () => {
      const uid = await withHistory("staleshop");
      const staleCaller = appRouter.createCaller(ctxFor(uid, 0));
      await db.deleteUserById(uid);
      await expect(staleCaller.pilas.buyShopItem({ category: "skins", itemId: "farroupilha" })).rejects.toThrow();
      expect(await balanceOf(uid)).toBe(500);
      expect(await count("userPurchases", "userId = ?", [uid])).toBe(0);
    });

    it("a remoção acontece ENQUANTO o pedido espera a trava da conta: o pedido é recusado", async () => {
      const uid = await withHistory("lock");
      const holder = await mysql.createConnection(url!);
      try {
        await holder.query("START TRANSACTION");
        await holder.query("SELECT id FROM users WHERE id = ? FOR UPDATE", [uid]);
        let settled = false;
        const request = appRouter.createCaller(ctxFor(uid, 0)).pilas.createPixPayment({ packageId: pkgId })
          .then(() => "criou" as const, () => "recusou" as const)
          .finally(() => { settled = true; });
        await new Promise(r => setTimeout(r, 400));
        expect(settled).toBe(false); // preso na trava da conta, ainda não decidiu
        await holder.query("UPDATE users SET loginMethod = 'removida', openId = ?, sessionVersion = sessionVersion + 1 WHERE id = ?", [`removida-${uid}`, uid]);
        await holder.query("COMMIT");
        expect(await request).toBe("recusou");
        expect(await count("pixPayments", "userId = ?", [uid])).toBe(0);
      } finally {
        await holder.end();
      }
    });

    it("pagamento legítimo anterior à remoção continua conciliável", async () => {
      const uid = await withHistory("antes");
      const intent = await seedIntent(uid);
      const pay = fake.add({ ref: intent.key, status: "approved" });
      await db.deleteUserById(uid);
      await reconcileAll();
      expect((await one("SELECT mpPaymentId, credited FROM pixPayments WHERE id = ?", [intent.id]))).toMatchObject({ mpPaymentId: pay.id, credited: 1 });
    });
  });

  // ── 6: fila da conciliação (P2-071-05) ──
  describe("P2-071-05 — a fila da conciliação avança", () => {
    it("mais de 100 intenções antigas sem pagamento não bloqueiam a 101ª, aprovada", async () => {
      if (NEW) await conn.query("UPDATE pixPayments SET nextReconcileAt = DATE_ADD(NOW(), INTERVAL 1 DAY) WHERE mpPaymentId IS NULL AND userId NOT IN (SELECT id FROM users WHERE openId LIKE ?)", [`${TAG}%`]);
      const uid = await newUser("fila");
      const rows: Array<[number, number, string, number]> = [];
      for (let i = 0; i < 104; i++) rows.push([uid, pkgId, `${TAG}-q${i}-${Date.now()}`, 3000 - i]);
      await conn.query("INSERT INTO pixPayments (userId, packageId, intentKey, status, amountCents, pilasToCredit, credited, createdAt) VALUES ?", [rows.map(r => [r[0], r[1], r[2], "pending", 1000, 100, 0, new Date(Date.now() - r[3] * 60_000)])]);
      const last = rows[rows.length - 1][2];
      const winner = await one("SELECT id FROM pixPayments WHERE intentKey = ?", [last]);
      // o pagamento só existe para a intenção MAIS NOVA do lote (a 104ª)
      fake.add({ ref: last, status: "approved" });
      await reconcileAll({ limit: 100 });
      await reconcileAll({ limit: 100 });
      expect((await one("SELECT credited FROM pixPayments WHERE id = ?", [winner.id])).credited).toBe(1);
      expect(await balanceOf(uid)).toBe(100);
    });

    it("intenção sem resposta não é dada como 'sem cobrança': volta à fila e é achada depois", async () => {
      const uid = await newUser("depois");
      const intent = await seedIntent(uid);
      const first = await reconcileAll();
      expect(first.notFound).toBeGreaterThanOrEqual(1);
      const pay = fake.add({ ref: intent.key, status: "approved" }); // o pagamento aparece só depois
      if (NEW) await conn.query("UPDATE pixPayments SET nextReconcileAt = NULL WHERE id = ?", [intent.id]); // vence o adiamento
      await reconcileAll();
      expect((await one("SELECT mpPaymentId, credited FROM pixPayments WHERE id = ?", [intent.id]))).toMatchObject({ mpPaymentId: pay.id, credited: 1 });
    });

    it("o adiamento cresce com as tentativas e tem teto", () => {
      if (!NEW) return;
      const b = (db as any).pixReconcileBackoffMs as (n: number) => number;
      expect(b(1)).toBeLessThan(b(2));
      expect(b(2)).toBeLessThan(b(3));
      expect(b(50)).toBe(6 * 60 * 60_000);
    });
  });

  // ── 7 e 8: divergências em pagamentos já identificados (P2-071-06) ──
  describe("P2-071-06 — pagamentos identificados, aprovações e estornos perdidos", () => {
    it("aprovado no Mercado Pago, aviso perdido: a conciliação credita uma vez só", async () => {
      const uid = await newUser("aprovperd");
      const pay = fake.add({ ref: null, status: "approved" });
      const id = await seedLinked(uid, pay.id);
      await reconcileAll();
      await reconcileAll();
      expect((await one("SELECT status, credited FROM pixPayments WHERE id = ?", [id]))).toMatchObject({ status: "approved", credited: 1 });
      expect(await balanceOf(uid)).toBe(100);
    });

    it("aprovado lá fora com valor diferente: não credita e fica anotado para o admin", async () => {
      const uid = await newUser("aprovdiv");
      const pay = fake.add({ ref: null, status: "approved", amount: 55 });
      const id = await seedLinked(uid, pay.id);
      const summary = await reconcileAll();
      expect(await balanceOf(uid)).toBe(0);
      expect((await one("SELECT credited FROM pixPayments WHERE id = ?", [id])).credited).toBe(0);
      if (NEW) {
        expect(summary.divergent).toBeGreaterThanOrEqual(1);
        const row = await one("SELECT needsReview, reviewNote FROM pixPayments WHERE id = ?", [id]);
        expect(row.needsReview).toBe(1);
        expect(row.reviewNote).toMatch(/valor/);
        expect((await db.listPixReviewItems()).some(item => item.id === id)).toBe(true);
      }
    });

    it("estorno cujo aviso não chegou: a conciliação debita uma vez; saldo negativo continua permitido", async () => {
      const uid = await newUser("estorno");
      const pay = fake.add({ ref: null, status: "approved" });
      const id = await seedLinked(uid, pay.id, 30, "pending", 0);
      expect(await db.updatePixPaymentStatus({ id: pay.id, status: "approved", amount: 10, currency: "BRL" })).toBe(true);
      await conn.execute("UPDATE pilasBalance SET balance = balance - 80 WHERE userId = ?", [uid]); // o jogador gastou 80
      fake.payments.get(pay.id)!.status = "refunded"; // o aviso do estorno se perdeu
      await reconcileAll();
      await reconcileAll();
      expect((await one("SELECT status FROM pixPayments WHERE id = ?", [id])).status).toBe("refunded");
      expect(await balanceOf(uid)).toBe(-80); // 20 - 100: a dívida fica negativa, como a política aprovada
      expect(await count("pilasTransactions", "userId = ? AND type = 'refund'", [uid])).toBe(1);
    });

    it("checkPaymentStatus: crédito histórico não é situação atual depois do estorno", async () => {
      const uid = await newUser("semant");
      const caller = appRouter.createCaller(ctxFor(uid));
      const view = await caller.pilas.createPixPayment({ packageId: pkgId });
      fake.payments.get(view.paymentId)!.status = "approved";
      const ok: any = await caller.pilas.checkPaymentStatus({ paymentId: view.paymentId });
      expect(ok).toMatchObject({ paymentId: view.paymentId, status: "approved", credited: true, creditedNow: true, needsReconciliation: false });
      fake.payments.get(view.paymentId)!.status = "refunded";
      await db.updatePixPaymentStatus({ id: view.paymentId, status: "refunded", amount: 10, currency: "BRL" }); // o aviso de estorno
      const refunded: any = await caller.pilas.checkPaymentStatus({ paymentId: view.paymentId });
      expect(refunded.status).toBe("refunded");
      expect(refunded.credited).toBe(true);
      expect(refunded.creditedNow).toBe(false);
    });

    it("recusado localmente mas aprovado lá fora: needsReconciliation não é escondido", async () => {
      const uid = await newUser("rejaprov");
      const pay = fake.add({ ref: null, status: "approved" });
      await seedLinked(uid, pay.id, 30, "rejected", 0);
      const caller = appRouter.createCaller(ctxFor(uid));
      const res: any = await caller.pilas.checkPaymentStatus({ paymentId: pay.id });
      expect(res.status).toBe("rejected");
      expect(res.externalStatus).toBe("approved");
      expect(res.needsReconciliation).toBe(true);
    });
  });

  // ── 10: transição de pagamentos pendentes anteriores (P2-071-04) ──
  describe("P2-071-04 — Pix pendente de antes da intenção persistida", () => {
    it("pedir o mesmo pacote reaproveita o Pix pendente antigo em vez de criar outro", async () => {
      const uid = await newUser("legacy");
      const [res] = await conn.execute(
        "INSERT INTO pixPayments (userId, packageId, mpPaymentId, intentKey, openSlot, status, amountCents, pilasToCredit, credited, qrCode, expiresAt) VALUES (?, ?, '123456789', NULL, NULL, 'pending', 1000, 100, 0, 'qr-antigo', DATE_ADD(NOW(), INTERVAL 20 MINUTE))",
        [uid, pkgId],
      );
      const oldId = (res as mysql.ResultSetHeader).insertId;
      const view = await appRouter.createCaller(ctxFor(uid)).pilas.createPixPayment({ packageId: pkgId });
      expect(view.paymentId).toBe("123456789");
      expect(await count("pixPayments", "userId = ?", [uid])).toBe(1);
      expect(fake.creates).toBe(0);
      expect(oldId).toBeGreaterThan(0);
    });

    it("o SQL de transição adota só o pendente sem ambiguidade e deixa as duplicidades de fora", async () => {
      if (!NEW) return;
      const fs = await import("node:fs");
      const sql = fs.readFileSync(new URL("../drizzle/manual/0028_pix_rodada2_conciliacao.sql", import.meta.url), "utf8");
      const update = sql.split("\n").filter(line => !line.startsWith("--")).join("\n").match(/UPDATE `pixPayments` p[\s\S]*?;/)![0];
      const solo = await newUser("sqlsolo");
      const dup = await newUser("sqldup");
      const ins = async (uid: number, mp: string) => {
        const [r] = await conn.execute("INSERT INTO pixPayments (userId, packageId, mpPaymentId, intentKey, openSlot, status, amountCents, pilasToCredit, credited, expiresAt) VALUES (?, ?, ?, NULL, NULL, 'pending', 1000, 100, 0, DATE_ADD(NOW(), INTERVAL 20 MINUTE))", [uid, pkgId, mp]);
        return (r as mysql.ResultSetHeader).insertId;
      };
      const a = await ins(solo, `${TAG}-s1`);
      const b1 = await ins(dup, `${TAG}-d1`);
      const b2 = await ins(dup, `${TAG}-d2`);
      await conn.query(update);
      expect((await one("SELECT openSlot FROM pixPayments WHERE id = ?", [a])).openSlot).toBe(`${solo}:${pkgId}`);
      expect((await one("SELECT openSlot FROM pixPayments WHERE id = ?", [b1])).openSlot).toBeNull();
      expect((await one("SELECT openSlot FROM pixPayments WHERE id = ?", [b2])).openSlot).toBeNull();
      await conn.query(update); // roda de novo sem erro nem efeito
      expect((await one("SELECT openSlot FROM pixPayments WHERE id = ?", [a])).openSlot).toBe(`${solo}:${pkgId}`);
    });
  });

  // ── 11: webhook (P2-071-08) ──
  describe("P2-071-08 — notificação ignorada não cala a legítima", () => {
    it("aviso de pagamento ainda desconhecido, depois o mesmo aviso reenviado quando a intenção já está ligada", async () => {
      const uid = await newUser("whrep");
      const intent = await seedIntent(uid, 30);
      const pay = fake.add({ ref: `${TAG}-so-depois`, status: "approved" }); // ainda não é da intenção
      const handler = webhook.createMercadoPagoWebhookHandler();
      const ts = String(Date.now());
      const first = response();
      await handler(signed(pay.id, { type: "payment", data: { id: pay.id } }, { ts, requestId: "rep-1" }), first);
      expect(first.statusCode).toBe(200);
      expect(await balanceOf(uid)).toBe(0);
      // a intenção passa a ter este pagamento (a conciliação ligou), e o Mercado Pago reenvia o MESMO aviso
      fake.payments.get(pay.id)!.ref = intent.key;
      const second = response();
      await handler(signed(pay.id, { type: "payment", data: { id: pay.id } }, { ts, requestId: "rep-1" }), second);
      expect(second.statusCode).toBe(200);
      expect(await balanceOf(uid)).toBe(100);
    });

    it("a assinatura não cobre o tipo: aviso de outro tipo não cala o aviso de pagamento com a mesma assinatura", async () => {
      const uid = await newUser("whtipo");
      const intent = await seedIntent(uid, 30);
      const pay = fake.add({ ref: intent.key, status: "approved" });
      const handler = webhook.createMercadoPagoWebhookHandler();
      const ts = String(Date.now());
      const other = response();
      await handler(signed(pay.id, { type: "merchant_order", data: { id: pay.id } }, { ts, requestId: "tipo-1" }), other);
      expect(other.statusCode).toBe(200);
      const real = response();
      await handler(signed(pay.id, { type: "payment", data: { id: pay.id } }, { ts, requestId: "tipo-1" }), real);
      expect(real.statusCode).toBe(200);
      expect(await balanceOf(uid)).toBe(100);
    });

    it("controle: o mesmo aviso de pagamento já tratado não consulta o Mercado Pago de novo", async () => {
      const uid = await newUser("whctl");
      const intent = await seedIntent(uid, 30);
      const pay = fake.add({ ref: intent.key, status: "approved" });
      const getSpy = vi.fn(async (id: string) => (await import("./mercadopago")).getPaymentStatus(id));
      const handler = webhook.createMercadoPagoWebhookHandler({
        getPaymentStatus: getSpy as any,
        updatePixPaymentStatus: db.updatePixPaymentStatus,
        applyPixPaymentUpdate: (db as any).applyPixPaymentUpdate,
      } as any);
      const ts = String(Date.now());
      for (let i = 0; i < 3; i++) {
        const res = response();
        await handler(signed(pay.id, { type: "payment", data: { id: pay.id } }, { ts, requestId: "ctl-1" }), res);
        expect(res.statusCode).toBe(200);
      }
      expect(getSpy).toHaveBeenCalledTimes(1);
      expect(await balanceOf(uid)).toBe(100);
    });
  });

  // ── 12 e P2-071-03: concorrência com chaves diferentes e corpo congelado ──
  describe("idempotência ponta a ponta", () => {
    it("solicitações simultâneas de jogadores diferentes não se misturam", async () => {
      const uids = await Promise.all(Array.from({ length: 8 }, (_, i) => newUser(`par${i}`)));
      const views = await Promise.all(uids.map(uid => appRouter.createCaller(ctxFor(uid)).pilas.createPixPayment({ packageId: pkgId })));
      expect(new Set(views.map(v => v.paymentId)).size).toBe(8);
      expect(fake.creates).toBe(8);
      for (const uid of uids) {
        const row = await one("SELECT mpPaymentId, intentKey FROM pixPayments WHERE userId = ?", [uid]);
        expect(fake.byKey.get(row.intentKey)).toBe(row.mpPaymentId);
        expect(fake.payments.get(row.mpPaymentId)!.ref).toBe(row.intentKey);
      }
    });

    it("resposta perdida: a nova tentativa envia EXATAMENTE o mesmo corpo, mesmo com pacote e e-mail alterados", async () => {
      const uid = await newUser("corpo");
      const [p] = await conn.execute("INSERT INTO pilasPackages (name, pilas, priceCents, bonusPilas, active) VALUES (?, 100, 1000, 0, 1)", [`PacoteCorpo ${TAG}`]);
      const id = (p as mysql.ResultSetHeader).insertId;
      try {
        const caller = appRouter.createCaller(ctxFor(uid));
        fake.loseResponseOnce = true;
        fake.searchOverride = () => []; // a busca não acha nada: a nova tentativa vai ao Mercado Pago com a mesma chave
        await expect(caller.pilas.createPixPayment({ packageId: id })).rejects.toThrow();
        await conn.execute("UPDATE pilasPackages SET name = ? WHERE id = ?", [`Pacote Renomeado ${TAG}`, id]);
        await conn.execute("UPDATE users SET email = ? WHERE id = ?", [`${TAG}-novo-email@t.test`, uid]);
        const retry = appRouter.createCaller({ ...ctxFor(uid), user: { ...ctxFor(uid).user!, email: `${TAG}-novo-email@t.test` } } as any);
        await retry.pilas.createPixPayment({ packageId: id });
        expect(fake.bodies).toHaveLength(2);
        expect(fake.bodies[1].key).toBe(fake.bodies[0].key);
        expect(fake.bodies[1].body).toEqual(fake.bodies[0].body); // descrição, e-mail, valor, vencimento e referência
        expect(fake.creates).toBe(1);
      } finally {
        await conn.query("DELETE FROM pixPayments WHERE packageId = ?", [id]);
        await conn.query("DELETE FROM pilasPackages WHERE id = ?", [id]);
      }
    });

    it("resposta perdida: a nova tentativa acha o pagamento já criado e não pede outro", async () => {
      const uid = await newUser("achou");
      const caller = appRouter.createCaller(ctxFor(uid));
      fake.loseResponseOnce = true;
      await expect(caller.pilas.createPixPayment({ packageId: pkgId })).rejects.toThrow();
      expect(fake.creates).toBe(1);
      const view = await caller.pilas.createPixPayment({ packageId: pkgId });
      expect(fake.creates).toBe(1);
      expect(fake.bodies).toHaveLength(1); // a segunda tentativa nem chegou a criar
      expect(view.qrCode).toBe(`qr-${view.paymentId}`);
    });

    it("o vencimento enviado é o gravado (sem milissegundos) e não muda entre tentativas", async () => {
      const uid = await newUser("venc2");
      const caller = appRouter.createCaller(ctxFor(uid));
      fake.loseResponseOnce = true;
      fake.searchOverride = () => [];
      await expect(caller.pilas.createPixPayment({ packageId: pkgId })).rejects.toThrow();
      await caller.pilas.createPixPayment({ packageId: pkgId });
      const [a, b] = fake.bodies;
      expect(b.body.date_of_expiration).toBe(a.body.date_of_expiration);
      const stored = await one("SELECT UNIX_TIMESTAMP(expiresAt) AS t FROM pixPayments WHERE userId = ?", [uid]);
      expect(new Date(a.body.date_of_expiration).getTime()).toBe(Number(stored.t) * 1000);
    });

    it("o e-mail do pagador congelado é apagado quando o pagamento é ligado", async () => {
      const uid = await newUser("mailapaga");
      await appRouter.createCaller(ctxFor(uid)).pilas.createPixPayment({ packageId: pkgId });
      expect((await one("SELECT payerEmail, requestDescription FROM pixPayments WHERE userId = ?", [uid])).payerEmail).toBeNull();
    });

    it("antes da resposta o e-mail e a descrição estão congelados na intenção", async () => {
      const uid = await newUser("mailfica");
      const caller = appRouter.createCaller(ctxFor(uid));
      fake.loseResponseOnce = true;
      await expect(caller.pilas.createPixPayment({ packageId: pkgId })).rejects.toThrow();
      const row = await one("SELECT payerEmail, requestDescription FROM pixPayments WHERE userId = ?", [uid]);
      expect(row.payerEmail).toBe(`${TAG}-${uid}@t.test`);
      expect(row.requestDescription).toMatch(/Truco Meu Galo/);
    });
  });

  // ── P2-071-01: inventário e pseudonimização ──
  describe("P2-071-01 — desativação com pseudonimização", () => {
    it("troca o nome do titular em todas as tabelas, apaga o que é pessoal e preserva o dos outros e o financeiro", async () => {
      const uid = await newUser("pseudo");
      const other = await newUser("outro");
      await conn.execute("INSERT INTO pilasBalance (userId, balance, totalPurchased, totalSpent) VALUES (?, 300, 300, 0)", [uid]);
      const email = `${TAG}-pseudo@t.test`;
      const code = `P${Date.now().toString().slice(-6)}`.slice(0, 10);
      await conn.execute("INSERT INTO onlineRooms (code, hostId, hostName, guestId, guestName) VALUES (?, ?, ?, ?, ?)", [code, uid, "Jogador pseudo", other, "Jogador outro"]);
      const room2 = `${code}b`.slice(0, 10);
      await conn.execute("INSERT INTO onlineRooms (code, hostId, hostName, guestId, guestName) VALUES (?, ?, ?, ?, ?)", [room2, other, "Jogador outro", uid, "Jogador pseudo"]);
      await conn.execute("INSERT INTO roomChatMessages (roomCode, senderId, senderName, text) VALUES (?, ?, ?, ?), (?, ?, ?, ?)", [code, uid, "Jogador pseudo", "meu telefone é 11 99999", code, other, "Jogador outro", "oi"]);
      await conn.execute("INSERT INTO passwordResetJobs (email, nextAttemptAt) VALUES (?, NOW()), (?, NOW())", [email, `${TAG}-outro@t.test`]);
      const bracket = JSON.stringify({ rounds: [[{ round: 0, matchIndex: 0, p1UserId: uid, p2UserId: other, p1Name: "Jogador pseudo", p2Name: "Jogador outro", winnerId: uid, winnerName: "Jogador pseudo" }]], currentRound: 0 });
      const [t] = await conn.execute("INSERT INTO onlineTournaments (creatorId, name, totalRounds, bracketData) VALUES (?, ?, 1, ?)", [other, `Torneio ${TAG}`, bracket]);
      const tid = (t as mysql.ResultSetHeader).insertId;
      await conn.execute("INSERT INTO onlineTournamentPlayers (tournamentId, userId, userName) VALUES (?, ?, ?), (?, ?, ?)", [tid, uid, "Jogador pseudo", tid, other, "Jogador outro"]);
      await conn.execute("INSERT INTO onlineMatches (roomCode, player1Id, player1Name, player2Id, player2Name, winnerId, scoreP1, scoreP2) VALUES (?, ?, ?, ?, ?, ?, 12, 5)", [`m${code}`.slice(0, 10), uid, "Jogador pseudo", other, "Jogador outro", uid]);
      await conn.execute("INSERT INTO pixPayments (userId, packageId, intentKey, status, amountCents, pilasToCredit, credited, payerEmail) VALUES (?, ?, ?, 'pending', 1000, 100, 0, ?)", [uid, pkgId, `${TAG}-pseudo-k`, email]);

      const { mode } = await db.deleteUserById(uid);
      expect(mode).toBe("anonymized");

      const rooms = await conn.query("SELECT code, hostName, guestName FROM onlineRooms WHERE code IN (?, ?) ORDER BY code", [code, room2]) as any;
      const byCode = Object.fromEntries(rooms[0].map((r: any) => [r.code, r]));
      expect(byCode[code]).toMatchObject({ hostName: "Conta removida", guestName: "Jogador outro" });
      expect(byCode[room2]).toMatchObject({ hostName: "Jogador outro", guestName: "Conta removida" });
      expect((await one("SELECT userName FROM onlineTournamentPlayers WHERE tournamentId = ? AND userId = ?", [tid, uid])).userName).toBe("Conta removida");
      expect((await one("SELECT userName FROM onlineTournamentPlayers WHERE tournamentId = ? AND userId = ?", [tid, other])).userName).toBe("Jogador outro");
      const match = await one("SELECT player1Name, player2Name FROM onlineMatches WHERE player1Id = ?", [uid]);
      expect(match).toMatchObject({ player1Name: "Conta removida", player2Name: "Jogador outro" });
      expect(await count("roomChatMessages", "senderId = ?", [uid])).toBe(0);
      expect(await count("roomChatMessages", "senderId = ?", [other])).toBe(1);
      expect(await count("passwordResetJobs", "email = ?", [email])).toBe(0);
      expect(await count("passwordResetJobs", "email = ?", [`${TAG}-outro@t.test`])).toBe(1);
      const after = JSON.parse((await one("SELECT bracketData FROM onlineTournaments WHERE id = ?", [tid])).bracketData);
      expect(after.rounds[0][0]).toMatchObject({ p1UserId: uid, p1Name: "Conta removida", p2Name: "Jogador outro", winnerName: "Conta removida" });
      expect((await one("SELECT payerEmail FROM pixPayments WHERE userId = ?", [uid])).payerEmail ?? null).toBeNull();
      // o financeiro e a conta (desativada) continuam
      expect(await balanceOf(uid)).toBe(300);
      expect(await count("pixPayments", "userId = ?", [uid])).toBe(1);
      expect(await one("SELECT name, email, loginMethod FROM users WHERE id = ?", [uid])).toMatchObject({ name: "Conta removida", email: null, loginMethod: "removida" });
    });
  });

  // ══ RODADA 3 (reauditoria do GPT: 9,0) ══
  describe("R2-01 — Pix legado: conta ativa e adoção atômica", () => {
    async function legacyRow(uid: number, mp: string) {
      const [r] = await conn.execute(
        "INSERT INTO pixPayments (userId, packageId, mpPaymentId, intentKey, openSlot, status, amountCents, pilasToCredit, credited, qrCode, expiresAt) VALUES (?, ?, ?, NULL, NULL, 'pending', 1000, 100, 0, 'qr-antigo', DATE_ADD(NOW(), INTERVAL 20 MINUTE))",
        [uid, pkgId, mp],
      );
      return (r as mysql.ResultSetHeader).insertId;
    }

    it("conta removida com Pix legado: o pedido antigo não reaproveita nem adota o pagamento", async () => {
      const uid = await newUser("lgrem");
      const id = await legacyRow(uid, `${TAG}-lg1`);
      const stale = appRouter.createCaller(ctxFor(uid, 0));
      expect((await db.deleteUserById(uid)).mode).toBe("anonymized");
      await expect(stale.pilas.createPixPayment({ packageId: pkgId })).rejects.toThrow();
      expect((await one("SELECT openSlot FROM pixPayments WHERE id = ?", [id])).openSlot).toBeNull();
      expect(fake.creates).toBe(0);
    });

    it("sessão revogada com Pix legado: o pedido da sessão antiga é recusado", async () => {
      const uid = await newUser("lgsess");
      const id = await legacyRow(uid, `${TAG}-lg2`);
      await conn.query("UPDATE users SET sessionVersion = sessionVersion + 1 WHERE id = ?", [uid]);
      await expect(appRouter.createCaller(ctxFor(uid, 0)).pilas.createPixPayment({ packageId: pkgId })).rejects.toThrow();
      expect((await one("SELECT openSlot FROM pixPayments WHERE id = ?", [id])).openSlot).toBeNull();
      // controle: a sessão atual reaproveita o legado
      const ok = await appRouter.createCaller(ctxFor(uid, 1)).pilas.createPixPayment({ packageId: pkgId });
      expect(ok.paymentId).toBe(`${TAG}-lg2`);
    });

    it("aprovação concorrente com a adoção do openSlot: o pago não ocupa a vaga", async () => {
      const uid = await newUser("lgrace");
      const id = await legacyRow(uid, `${TAG}-lg3`);
      const c2 = await mysql.createConnection(url!);
      try {
        await c2.query("START TRANSACTION");
        await c2.query("SELECT id FROM pixPayments WHERE id = ? FOR UPDATE", [id]);
        const adopting = db.openPixIntent({ userId: uid, packageId: pkgId, amountCents: 1000, pilasToCredit: 100 });
        await new Promise(r => setTimeout(r, 400)); // a adoção espera a trava do webhook
        await c2.query("UPDATE pixPayments SET status = 'approved', credited = 1 WHERE id = ?", [id]);
        await c2.query("COMMIT");
        const result = await adopting;
        expect(result.payment.id).not.toBe(id);
        expect(result.created).toBe(true);
        expect(await one("SELECT status, openSlot FROM pixPayments WHERE id = ?", [id])).toMatchObject({ status: "approved", openSlot: null });
      } finally {
        await c2.end();
      }
    });
  });

  describe("R2-02 — pseudonimização recuperável e sem sobrescrever", () => {
    it("queda entre a desativação e a limpeza do e-mail: a próxima conciliação limpa", async () => {
      const uid = await newUser("scrub");
      await conn.execute("INSERT INTO pixPayments (userId, packageId, intentKey, status, amountCents, pilasToCredit, credited, payerEmail) VALUES (?, ?, ?, 'pending', 1000, 100, 0, ?)", [uid, pkgId, `${TAG}-scrub-k`, "pessoa@t.test"]);
      expect((await db.deleteUserById(uid)).mode).toBe("anonymized");
      // simula a queda: o e-mail volta a existir como se a limpeza pós-transação não tivesse rodado
      await conn.query("UPDATE pixPayments SET payerEmail = 'pessoa@t.test' WHERE userId = ?", [uid]);
      await reconcileAll();
      expect((await one("SELECT payerEmail FROM pixPayments WHERE userId = ?", [uid])).payerEmail ?? null).toBeNull();
      // controle: e-mail de conta ativa NÃO é tocado
      const live = await newUser("scrublive");
      await conn.execute("INSERT INTO pixPayments (userId, packageId, intentKey, status, amountCents, pilasToCredit, credited, payerEmail) VALUES (?, ?, ?, 'pending', 1000, 100, 0, ?)", [live, pkgId, `${TAG}-scrub-l`, "viva@t.test"]);
      await db.scrubRemovedAccountPayerEmails();
      expect((await one("SELECT payerEmail FROM pixPayments WHERE userId = ?", [live])).payerEmail).toBe("viva@t.test");
    });

    it("exclusão física: o chat do titular não fica para trás", async () => {
      const uid = await newUser("fisica");
      const other = await newUser("fisicaoutro");
      const code = `F${Date.now().toString().slice(-6)}`.slice(0, 10);
      await conn.execute("INSERT INTO roomChatMessages (roomCode, senderId, senderName, text) VALUES (?, ?, ?, ?), (?, ?, ?, ?)", [code, uid, "Jogador fisica", "oi", code, other, "Jogador outro", "olá"]);
      expect((await db.deleteUserById(uid)).mode).toBe("deleted");
      expect(await count("roomChatMessages", "senderId = ?", [uid])).toBe(0);
      expect(await count("roomChatMessages", "senderId = ?", [other])).toBe(1);
    });

    it("atualização concorrente da chave do campeonato não é sobrescrita pela pseudonimização", async () => {
      const uid = await newUser("brk");
      const other = await newUser("brkoutro");
      await conn.execute("INSERT INTO pilasBalance (userId, balance, totalPurchased, totalSpent) VALUES (?, 50, 50, 0)", [uid]);
      const bracket = JSON.stringify({ rounds: [[{ p1UserId: uid, p1Name: "Jogador brk", p2UserId: other, p2Name: "Jogador outro" }]], currentRound: 0 });
      const [t] = await conn.execute("INSERT INTO onlineTournaments (creatorId, name, totalRounds, bracketData) VALUES (?, ?, 1, ?)", [other, `Torneio R3 ${TAG}`, bracket]);
      const tid = (t as mysql.ResultSetHeader).insertId;
      const c2 = await mysql.createConnection(url!);
      try {
        await c2.query("START TRANSACTION");
        await c2.query("SELECT id FROM onlineTournaments WHERE id = ? FOR UPDATE", [tid]);
        const deleting = db.deleteUserById(uid);
        await new Promise(r => setTimeout(r, 500));
        const live = JSON.parse(bracket);
        live.currentRound = 1; // o campeonato avançou enquanto a exclusão esperava
        await c2.query("UPDATE onlineTournaments SET bracketData = ? WHERE id = ?", [JSON.stringify(live), tid]);
        await c2.query("COMMIT");
        await deleting;
      } finally {
        await c2.end();
      }
      const after = JSON.parse((await one("SELECT bracketData FROM onlineTournaments WHERE id = ?", [tid])).bracketData);
      expect(after.currentRound).toBe(1);
      expect(after.rounds[0][0]).toMatchObject({ p1UserId: uid, p1Name: "Conta removida", p2Name: "Jogador outro" });
    });
  });

  describe("R2-03 — conciliação não abandona situações em aberto", () => {
    const DAYS = 24 * 60;

    it("intenção sem resolução com mais de 30 dias vai para a revisão do admin; a de 29 dias fica na fila", async () => {
      const uid = await newUser("old30");
      const old = await seedIntent(uid, 31 * DAYS);
      const young = await seedIntent(uid, 29 * DAYS);
      const linkedOld = await seedLinked(uid, `${TAG}-lo`, 35 * DAYS, "pending");
      const summary = await reconcileAll();
      expect(summary.escalated).toBeGreaterThanOrEqual(2);
      expect(await one("SELECT needsReview, reviewNote FROM pixPayments WHERE id = ?", [old.id])).toMatchObject({ needsReview: 1 });
      expect((await one("SELECT needsReview FROM pixPayments WHERE id = ?", [linkedOld])).needsReview).toBe(1);
      expect((await one("SELECT needsReview FROM pixPayments WHERE id = ?", [young.id])).needsReview).toBe(0);
      const listed = await db.listPixReviewItems(500);
      expect(listed.some(i => i.id === old.id)).toBe(true);
    });

    it("aprovado localmente sem crédito, e aprovado fora com estado local final: crédito só onde as regras permitem; o resto é revisão", async () => {
      const u1 = await newUser("inc1");
      const p1 = fake.add({ ref: null, status: "approved" });
      p1.ref = `${TAG}-l${p1.id}`;
      const approvedNoCredit = await seedLinked(u1, p1.id, 30, "approved", 0);
      const u2 = await newUser("inc2");
      const p2 = fake.add({ ref: null, status: "approved" });
      p2.ref = `${TAG}-l${p2.id}`;
      const rejectedLocal = await seedLinked(u2, p2.id, 30, "rejected", 0);
      await reconcileAll();
      expect(await one("SELECT status, credited FROM pixPayments WHERE id = ?", [approvedNoCredit])).toMatchObject({ status: "approved", credited: 1 });
      expect(await balanceOf(u1)).toBe(100);
      // aprovação externa contra um estado final local: NADA muda sozinho, vira revisão
      expect(await one("SELECT status, credited, needsReview FROM pixPayments WHERE id = ?", [rejectedLocal])).toMatchObject({ status: "rejected", credited: 0, needsReview: 1 });
      expect(await balanceOf(u2)).toBe(0);
    });

    it("estorno tardio de um pagamento creditado há mais de 30 dias ainda é tratado pelo aviso", async () => {
      const uid = await newUser("late");
      await conn.execute("INSERT INTO pilasBalance (userId, balance, totalPurchased, totalSpent) VALUES (?, 100, 100, 0)", [uid]);
      const id = await seedLinked(uid, `${TAG}-late`, 40 * DAYS, "approved", 1);
      const r = await db.applyPixPaymentUpdate({ id: `${TAG}-late`, status: "refunded", amount: 10, currency: "BRL", externalReference: `${TAG}-l${TAG}-late` });
      expect(r).toMatchObject({ outcome: "refunded", changed: true });
      expect(await balanceOf(uid)).toBe(0);
      expect((await one("SELECT status FROM pixPayments WHERE id = ?", [id])).status).toBe("refunded");
    });

    it("estorno informado para um pagamento recusado localmente: resultado NÃO é 'refunded', fica anotado e o aviso não é dado como liquidado", async () => {
      const uid = await newUser("refrej");
      const id = await seedLinked(uid, `${TAG}-refrej`, 30, "rejected", 0);
      const remote = { id: `${TAG}-refrej`, status: "refunded", amount: 10, currency: "BRL", externalReference: `${TAG}-l${TAG}-refrej` };
      const r = await db.applyPixPaymentUpdate(remote);
      expect(r).toMatchObject({ outcome: "blocked-state", changed: false });
      expect(await one("SELECT status, needsReview FROM pixPayments WHERE id = ?", [id])).toMatchObject({ status: "rejected", needsReview: 1 });
      const { PIX_SETTLED_OUTCOMES } = await import("./pixOutcomes");
      expect(PIX_SETTLED_OUTCOMES.has(r.outcome)).toBe(false);
    });

    it("recusa informada para um pagamento já creditado: 'blocked-state', nada muda", async () => {
      const uid = await newUser("rejcred");
      const id = await seedLinked(uid, `${TAG}-rejcred`, 30, "approved", 1);
      const r = await db.applyPixPaymentUpdate({ id: `${TAG}-rejcred`, status: "rejected", amount: 10, currency: "BRL", externalReference: `${TAG}-l${TAG}-rejcred` });
      expect(r.outcome).toBe("blocked-state");
      expect(await one("SELECT status, credited, needsReview FROM pixPayments WHERE id = ?", [id])).toMatchObject({ status: "approved", credited: 1, needsReview: 1 });
    });

    it("contadores: o estorno só conta na execução que o gravou", async () => {
      const uid = await newUser("cnt");
      await conn.execute("INSERT INTO pilasBalance (userId, balance, totalPurchased, totalSpent) VALUES (?, 100, 100, 0)", [uid]);
      await seedLinked(uid, `${TAG}-cnt`, 30, "approved", 1);
      const remote = { id: `${TAG}-cnt`, status: "refunded", amount: 10, currency: "BRL", externalReference: `${TAG}-l${TAG}-cnt` };
      const first = await db.applyPixPaymentUpdate(remote);
      const second = await db.applyPixPaymentUpdate(remote);
      expect([first.changed, second.changed]).toEqual([true, false]);
      expect(await balanceOf(uid)).toBe(0); // debitou uma vez
      // a conciliação conta só quando o apply diz que mudou
      const row = await one("SELECT * FROM pixPayments WHERE mpPaymentId = ?", [`${TAG}-cnt`]);
      const summary = await recon.reconcilePixPayments({ olderThanMs: 0, kinds: ["linked-pending"] }, {
        list: async () => [{ ...row, status: "approved" }],
        get: async () => remote as any,
        apply: async () => ({ outcome: "refunded" as const, credited: false, changed: false }),
        schedule: async () => undefined,
      });
      expect(summary.refunded).toBe(0);
    });
  });

  describe("R3-02 — conciliação histórica: estorno sem webhook depois dos 30 dias", () => {
    const DAYS = 24 * 60;
    it("creditado há 40 dias, estornado no MP sem aviso: a conciliação debita exatamente uma vez", async () => {
      const uid = await newUser("hist40");
      await conn.execute("INSERT INTO pilasBalance (userId, balance, totalPurchased, totalSpent) VALUES (?, 100, 100, 0)", [uid]);
      const p = fake.add({ ref: null, status: "refunded" });
      p.ref = `${TAG}-l${p.id}`;
      const id = await seedLinked(uid, p.id, 40 * DAYS, "approved", 1);
      const first = await reconcileAll();
      expect(first.refunded).toBeGreaterThanOrEqual(1);
      expect(await balanceOf(uid)).toBe(0);
      expect((await one("SELECT status FROM pixPayments WHERE id = ?", [id])).status).toBe("refunded");
      await reconcileAll(); // de novo: nada a debitar
      expect(await balanceOf(uid)).toBe(0);
      expect(await count("pilasTransactions", "userId = ? AND type = 'refund'", [uid])).toBe(1);
    });
    it("a reconferência histórica é espaçada e em lote: não consulta de novo antes do prazo", async () => {
      const uid = await newUser("hist7");
      await conn.execute("INSERT INTO pilasBalance (userId, balance, totalPurchased, totalSpent) VALUES (?, 100, 100, 0)", [uid]);
      const p = fake.add({ ref: null, status: "approved" });
      p.ref = `${TAG}-l${p.id}`;
      const id = await seedLinked(uid, p.id, 90 * DAYS, "approved", 1);
      await reconcileAll();
      const next = (await one("SELECT nextReconcileAt FROM pixPayments WHERE id = ?", [id])).nextReconcileAt as Date;
      expect(next.getTime() - Date.now()).toBeGreaterThan(6 * 24 * 3600_000);
      expect(await db.listPixReconcileBatch("credited-historic", { olderThanMs: 60_000, limit: 100 }).then(rows => rows.some(r => r.id === id))).toBe(false);
      // controle: com o MP já estornado depois do prazo, a próxima rodada pega
      p.status = "refunded";
      await conn.query("UPDATE pixPayments SET nextReconcileAt = NULL WHERE id = ?", [id]);
      await reconcileAll();
      expect(await balanceOf(uid)).toBe(0);
    });
    it("passado o teto de 365 dias o pagamento sai da fila automática (limite declarado)", async () => {
      const uid = await newUser("hist400");
      const p = fake.add({ ref: null, status: "approved" });
      p.ref = `${TAG}-l${p.id}`;
      const id = await seedLinked(uid, p.id, 400 * DAYS, "approved", 1);
      const rows = await db.listPixReconcileBatch("credited-historic", { olderThanMs: 60_000, limit: 500 });
      expect(rows.some(r => r.id === id)).toBe(false);
    });
  });

  describe("R3-01 — o campeonato não reintroduz o nome de conta removida", () => {
    it("JSON carregado antes da exclusão e gravado depois: o nome removido não reaparece (tournaments)", async () => {
      const uid = await newUser("bkt1");
      const other = await newUser("bkt1o");
      await conn.execute("INSERT INTO pilasBalance (userId, balance, totalPurchased, totalSpent) VALUES (?, 10, 10, 0)", [uid]);
      const original = { type: "bracket", rounds: [[{ round: 0, matchIndex: 0, p1UserId: uid, p1Name: "Jogador bkt1", p2UserId: other, p2Name: "Jogador outro" }]], currentRound: 0, totalRounds: 1 };
      const [t] = await conn.execute("INSERT INTO tournaments (userId, name, type, status, totalRounds, currentRound, wins, losses, prizeCoins, bracketData) VALUES (?, ?, 'bracket', 'active', 1, 0, 0, 0, 0, ?)", [other, `Piquete R4 ${TAG}`, JSON.stringify(original)]);
      const tid = (t as mysql.ResultSetHeader).insertId;
      const loaded = JSON.parse((await one("SELECT bracketData FROM tournaments WHERE id = ?", [tid])).bracketData); // carregado ANTES
      await db.deleteUserById(uid);
      loaded.currentRound = 1; // atualização legítima baseada no JSON antigo
      const td = await import("./tournamentDb");
      await td.updateTournamentProgress(tid, { bracketData: loaded, currentRound: 1 });
      const after = JSON.parse((await one("SELECT bracketData FROM tournaments WHERE id = ?", [tid])).bracketData);
      expect(after.currentRound).toBe(1); // a atualização legítima foi gravada
      expect(after.rounds[0][0]).toMatchObject({ p1UserId: uid, p1Name: "Conta removida", p2Name: "Jogador outro" });
      expect(JSON.stringify(after)).not.toContain("Jogador bkt1");
      await conn.query("DELETE FROM tournaments WHERE id = ?", [tid]);
    });
    it("redactRemovedPlayersInBracket só mexe em contas removidas", async () => {
      const live = await newUser("bkt2");
      const gone = await newUser("bkt2g");
      await conn.execute("INSERT INTO pilasBalance (userId, balance, totalPurchased, totalSpent) VALUES (?, 10, 10, 0)", [gone]);
      await db.deleteUserById(gone);
      const json = JSON.stringify({ rounds: [[{ p1UserId: live, p1Name: "Viva", p2UserId: gone, p2Name: "Nome antigo", winnerId: live, winnerName: "Viva" }]], currentRound: 0 });
      const dbConn = await (await import("./db")).getDb();
      const out = await dbConn!.transaction(tx => db.redactRemovedPlayersInBracket(tx, json));
      expect(JSON.parse(out).rounds[0][0]).toMatchObject({ p1Name: "Viva", p2Name: "Conta removida", winnerName: "Viva" });
      expect(await db.redactRemovedPlayersInBracket(dbConn as any, JSON.stringify({ rounds: [] }))).toBe(JSON.stringify({ rounds: [] }));
    });
  });

  describe("R4-01 — conta fisicamente excluída e formato real da chave local", () => {
    it("conta SEM histórico financeiro (apagada de vez): JSON antigo gravado depois não traz o nome de volta", async () => {
      const gone = await newUser("bkt3g"); // sem saldo, Pix nem compra: a linha some
      const other = await newUser("bkt3o");
      const original = { type: "bracket", rounds: [[{ round: 0, matchIndex: 0, p1UserId: gone, p1Name: "Jogador bkt3g", p2UserId: other, p2Name: "Jogador outro" }]], currentRound: 0, totalRounds: 1 };
      const [t] = await conn.execute("INSERT INTO tournaments (userId, name, type, status, totalRounds, currentRound, wins, losses, prizeCoins, bracketData) VALUES (?, ?, 'bracket', 'active', 1, 0, 0, 0, 0, ?)", [other, `Piquete R4b ${TAG}`, JSON.stringify(original)]);
      const tid = (t as mysql.ResultSetHeader).insertId;
      const loaded = JSON.parse((await one("SELECT bracketData FROM tournaments WHERE id = ?", [tid])).bracketData);
      expect((await db.deleteUserById(gone)).mode).toBe("deleted");
      expect(await count("users", "id = ?", [gone])).toBe(0); // de fato apagada
      loaded.currentRound = 1;
      await (await import("./tournamentDb")).updateTournamentProgress(tid, { bracketData: loaded, currentRound: 1 });
      const after = JSON.parse((await one("SELECT bracketData FROM tournaments WHERE id = ?", [tid])).bracketData);
      expect(after.currentRound).toBe(1);
      expect(after.rounds[0][0]).toMatchObject({ p1UserId: gone, p1Name: "Conta removida", p2Name: "Jogador outro" });
      expect(JSON.stringify(after)).not.toContain("Jogador bkt3g");
      await conn.query("DELETE FROM tournaments WHERE id = ?", [tid]);
    });

    it("formato real (players/rounds/p1/p2/winner): só o jogador humano do dono removido é trocado; personagens, ids e placares ficam", async () => {
      const owner = await newUser("bkt4");
      await conn.execute("INSERT INTO pilasBalance (userId, balance, totalPurchased, totalSpent) VALUES (?, 10, 10, 0)", [owner]);
      const human = { id: 1, name: "Jogador bkt4", avatar: "a.png", seed: 1 };
      const bot = { id: 2, name: "Bot Gaúcho", avatar: "b.png", seed: 2 };
      const bracket = { players: [human, bot], rounds: [{ name: "Final", matches: [{ p1: human, p2: bot, winner: human, score: "3x1", humanPlayerId: 1 }] }], currentRoundIdx: 0 };
      const [t] = await conn.execute("INSERT INTO tournaments (userId, name, type, status, totalRounds, currentRound, wins, losses, prizeCoins, bracketData) VALUES (?, ?, 'bracket', 'active', 1, 0, 0, 0, 0, ?)", [owner, `Piquete R4c ${TAG}`, JSON.stringify(bracket)]);
      const tid = (t as mysql.ResultSetHeader).insertId;
      const loaded = JSON.parse(JSON.stringify(bracket)); // carregado ANTES
      expect((await db.deleteUserById(owner)).mode).toBe("anonymized");
      const saved = JSON.parse((await one("SELECT bracketData FROM tournaments WHERE id = ?", [tid])).bracketData);
      expect(saved.players[0]).toMatchObject({ id: 1, name: "Conta removida" });
      loaded.currentRoundIdx = 0; loaded.rounds[0].matches[0].score = "3x1";
      await (await import("./tournamentDb")).updateTournamentProgress(tid, { bracketData: loaded });
      const after = JSON.parse((await one("SELECT bracketData FROM tournaments WHERE id = ?", [tid])).bracketData);
      expect(JSON.stringify(after)).not.toContain("Jogador bkt4");
      expect(after.players[1]).toMatchObject({ id: 2, name: "Bot Gaúcho" });
      expect(after.rounds[0].matches[0]).toMatchObject({ score: "3x1", winner: { id: 1, name: "Conta removida" }, p2: { name: "Bot Gaúcho" } });
      await conn.query("DELETE FROM tournaments WHERE id = ?", [tid]);
    });

    it("aplicador do Socket.IO: vencedor apagado de vez, nome antigo no resultado; gravação e avisos sem o nome", async () => {
      const gone = await newUser("bkt5g");
      const b = await newUser("bkt5b");
      const c = await newUser("bkt5c");
      const d = await newUser("bkt5d");
      const bracket = { type: "bracket", currentRound: 0, totalRounds: 2, rounds: [[
        { round: 0, matchIndex: 0, p1UserId: gone, p1Name: "Jogador bkt5g", p2UserId: b, p2Name: "Jogador bkt5b", roomCode: "R4SOCK" },
        { round: 0, matchIndex: 1, p1UserId: c, p1Name: "Jogador bkt5c", p2UserId: d, p2Name: "Jogador bkt5d", roomCode: "R4SOCK2" },
      ]] };
      const [t] = await conn.execute("INSERT INTO onlineTournaments (creatorId, name, maxPlayers, status, totalRounds, currentRound, bracketData) VALUES (?, ?, 4, 'active', 2, 0, ?)", [c, `Online R4 ${TAG}`, JSON.stringify(bracket)]);
      const tid = (t as mysql.ResultSetHeader).insertId;
      expect((await db.deleteUserById(gone)).mode).toBe("deleted");
      const emitted: any[] = [];
      const io: any = { to: () => ({ emit: (ev: string, payload: unknown) => emitted.push({ ev, payload }) }) };
      const { tournamentBracketApplier } = await import("./socketServer");
      const dbConn = await db.getDb();
      const outcome = await dbConn!.transaction(tx => tournamentBracketApplier(io)(tx as any, {
        tournamentId: tid, roomCode: "R4SOCK", winnerId: gone, winnerName: "Jogador bkt5g", loserId: b,
        obligation: { scoreP1: 3, scoreP2: 1 } as any,
      }));
      expect(outcome.kind).toBe("applied");
      const stored = (await one("SELECT bracketData FROM onlineTournaments WHERE id = ?", [tid])).bracketData as string;
      expect(stored).not.toContain("Jogador bkt5g");
      expect(JSON.parse(stored).rounds[0][0]).toMatchObject({ winnerId: gone, winnerName: "Conta removida", p1Name: "Conta removida" });
      if ("after" in outcome && outcome.after) { try { await outcome.after(); } catch { /* certificado/avisos externos */ } }
      expect(JSON.stringify(emitted)).not.toContain("Jogador bkt5g");
      expect(emitted.some(e => e.ev === "tournament_bracket_updated")).toBe(true);
      await conn.query("DELETE FROM onlineTournaments WHERE id = ?", [tid]);
    });
  });

  describe("R2-04 — recuperação ambígua não recria o Pix", () => {
    async function oldOpenIntent(uid: number) {
      const key = `${TAG}-amb${Math.random().toString(36).slice(2, 8)}`;
      const [r] = await conn.execute(
        "INSERT INTO pixPayments (userId, packageId, mpPaymentId, intentKey, openSlot, status, amountCents, pilasToCredit, credited, expiresAt, createdAt) VALUES (?, ?, NULL, ?, ?, 'pending', 1000, 100, 0, DATE_ADD(NOW(), INTERVAL 20 MINUTE), DATE_SUB(NOW(), INTERVAL 5 MINUTE))",
        [uid, pkgId, key, `${uid}:${pkgId}`],
      );
      return { id: (r as mysql.ResultSetHeader).insertId, key };
    }

    it("dois pagamentos com a referência: recusa, anota e NÃO chama a criação", async () => {
      const uid = await newUser("amb2");
      const intent = await oldOpenIntent(uid);
      fake.add({ ref: intent.key });
      fake.add({ ref: intent.key });
      await expect(appRouter.createCaller(ctxFor(uid)).pilas.createPixPayment({ packageId: pkgId })).rejects.toMatchObject({ code: "CONFLICT" });
      expect(fake.bodies.length).toBe(0);
      expect((await one("SELECT needsReview, mpPaymentId FROM pixPayments WHERE id = ?", [intent.id]))).toMatchObject({ needsReview: 1, mpPaymentId: null });
    });

    it("referência divergente: recusa, anota e NÃO chama a criação", async () => {
      const uid = await newUser("ambdiv");
      const intent = await oldOpenIntent(uid);
      const other = fake.add({ ref: `${TAG}-outra` });
      fake.searchOverride = () => [fake.toApi(other)];
      await expect(appRouter.createCaller(ctxFor(uid)).pilas.createPixPayment({ packageId: pkgId })).rejects.toMatchObject({ code: "CONFLICT" });
      expect(fake.bodies.length).toBe(0);
      expect((await one("SELECT needsReview FROM pixPayments WHERE id = ?", [intent.id])).needsReview).toBe(1);
    });

    it("falha da busca: não se sabe se há cobrança, então também não cria; a intenção e a chave ficam", async () => {
      const uid = await newUser("ambfail");
      const intent = await oldOpenIntent(uid);
      fake.searchOverride = () => { throw new Error("rede fora do ar"); };
      await expect(appRouter.createCaller(ctxFor(uid)).pilas.createPixPayment({ packageId: pkgId })).rejects.toMatchObject({ code: "CONFLICT" });
      expect(fake.bodies.length).toBe(0);
      expect(await one("SELECT intentKey, needsReview FROM pixPayments WHERE id = ?", [intent.id])).toMatchObject({ intentKey: intent.key, needsReview: 0 });
      // controle: busca vazia (e funcionando) segue para a criação com a MESMA chave
      fake.searchOverride = () => [];
      const ok = await appRouter.createCaller(ctxFor(uid)).pilas.createPixPayment({ packageId: pkgId });
      expect(ok.paymentId).toBeTruthy();
      expect(fake.bodies[0].key).toBe(intent.key);
    });

    it("resultado distingue os cinco casos", async () => {
      const uid = await newUser("ambkinds");
      const intent = await oldOpenIntent(uid);
      const row = await db.getPixPaymentById(intent.id);
      const ok = fake.add({ ref: intent.key });
      expect(await recon.recoverOrphanIntent(row!, { search: async () => [], flag: async () => undefined })).toBe("not-found");
      expect(await recon.recoverOrphanIntent(row!, { search: async () => { throw new Error("x"); } })).toBe("temporary-failure");
      expect(await recon.recoverOrphanIntent(row!, { search: async () => [{ id: "1", status: "pending", amount: 10, currency: "BRL", externalReference: "outra" }], flag: async () => undefined })).toBe("divergent");
      expect(await recon.recoverOrphanIntent(row!, { search: async () => [{ id: "1", status: "pending", amount: 10, currency: "BRL", externalReference: intent.key }, { id: "2", status: "pending", amount: 10, currency: "BRL", externalReference: intent.key }], flag: async () => undefined })).toBe("ambiguous");
      expect(await recon.recoverOrphanIntent(row!)).toBe("recovered");
      expect(ok.id).toBeTruthy();
    });
  });

  function signed(dataId: string, body: unknown, options: { ts?: string; requestId?: string } = {}) {
    const ts = options.ts ?? String(Date.now());
    const requestId = options.requestId ?? "req-r2";
    const v1 = createHmac("sha256", SECRET).update(`id:${dataId};request-id:${requestId};ts:${ts};`).digest("hex");
    return { query: {}, body, headers: { "x-signature": `ts=${ts},v1=${v1}`, "x-request-id": requestId } } as any;
  }
  function response() {
    const res: any = { statusCode: 0 };
    res.sendStatus = vi.fn((code: number) => { res.statusCode = code; return res; });
    return res;
  }
});
