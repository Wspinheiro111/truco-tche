/**
 * Crédito de Pilas por Pix contra um MySQL real e descartável.
 *
 * Usa `updatePixPaymentStatus` de verdade, com o status do Mercado Pago simulado. Não
 * é homologação com o Mercado Pago: só prova o que o servidor faz com cada resposta.
 *
 *   PIX_SMOKE_DISPOSABLE_DB=1 DATABASE_URL=mysql://... npx tsx scripts/smoke-pix-credito.mts
 *
 * O estorno segue a política aprovada pelo dono: debitar as Pilas num lançamento de
 * compensação e, se já foram gastas, deixar o saldo negativo como dívida.
 *
 * Os casos de concorrência abrem processos separados, cada um com o seu pool de
 * conexões, como duas instâncias do servidor no mesmo banco.
 */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { and, eq } from "drizzle-orm";
import { pilasBalance, pilasPackages, pilasTransactions, pixPayments, users } from "../drizzle/schema";
import { getDb, pixRefundReference, purchaseShopItem, updatePixPaymentStatus, type RemotePixPayment } from "../server/db";

const self = fileURLToPath(import.meta.url);
const runId = `${Date.now()}`;

function remote(id: string, status: string, overrides: Partial<RemotePixPayment> = {}): RemotePixPayment {
  return { id, status, amount: 10, currency: "BRL", ...overrides };
}

async function worker() {
  const [, , , id, status, startAt] = process.argv;
  const wait = Number(startAt) - Date.now();
  if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
  const credited = await updatePixPaymentStatus(remote(id, status));
  process.stdout.write(`\nRESULT ${JSON.stringify({ credited })}\n`);
  process.exit(0);
}

function runWorker(id: string, status: string, startAt: number): Promise<{ credited: boolean }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...process.execArgv, self, "worker", id, status, String(startAt)], { env: process.env, stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", chunk => { out += chunk; });
    child.on("exit", code => code === 0 ? resolve(JSON.parse(out.split("\n").find(line => line.startsWith("RESULT "))!.slice(7))) : reject(new Error(`worker saiu com ${code}`)));
  });
}

async function main() {
  if (process.env.PIX_SMOKE_DISPOSABLE_DB !== "1") {
    throw new Error("Defina PIX_SMOKE_DISPOSABLE_DB=1 e use um banco descartável: este teste grava pagamentos e saldos.");
  }
  const db = await getDb();
  if (!db) throw new Error("DATABASE_URL não configurada");

  const [userRow] = await db.insert(users).values({ openId: `pix-smoke-${runId}`, name: "Pix Smoke", loginMethod: "local" });
  const userId = userRow.insertId;
  const [pkgRow] = await db.insert(pilasPackages).values({ name: `Smoke ${runId}`, pilas: 10, priceCents: 1000, bonusPilas: 0, active: false });
  const packageId = pkgRow.insertId;

  let sequence = 0;
  async function newPayment() {
    const mpPaymentId = `smoke-${runId}-${++sequence}`;
    await db!.insert(pixPayments).values({ userId, packageId, mpPaymentId, status: "pending", amountCents: 1000, pilasToCredit: 10, credited: false });
    return mpPaymentId;
  }
  async function payment(id: string) {
    const [row] = await db!.select().from(pixPayments).where(eq(pixPayments.mpPaymentId, id));
    return row;
  }
  async function balance() {
    const [row] = await db!.select().from(pilasBalance).where(eq(pilasBalance.userId, userId));
    return row?.balance ?? 0;
  }
  async function entries(id: string) {
    return (await db!.select().from(pilasTransactions).where(and(eq(pilasTransactions.userId, userId), eq(pilasTransactions.referenceId, id)))).length;
  }
  const results: Record<string, unknown> = {};
  function check(name: string, condition: boolean, detail: unknown) {
    results[name] = condition ? "ok" : detail;
    if (!condition) throw new Error(`${name}: ${JSON.stringify(detail)}`);
  }

  // Pendente, recusado e cancelado não creditam.
  for (const status of ["pending", "in_process", "rejected", "cancelled"]) {
    const id = await newPayment();
    const before = await balance();
    const credited = await updatePixPaymentStatus(remote(id, status));
    const row = await payment(id);
    const expected = status === "rejected" || status === "cancelled" ? status : "pending";
    check(`${status} não credita`, !credited && !row.credited && row.status === expected && await balance() === before, { credited, row: row.status, credited_flag: row.credited });
  }

  // Aprovado credita uma vez; o aviso repetido não credita de novo.
  {
    const id = await newPayment();
    const before = await balance();
    const first = await updatePixPaymentStatus(remote(id, "approved"));
    const second = await updatePixPaymentStatus(remote(id, "approved"));
    check("aprovado credita uma vez", first && !second && await balance() === before + 10 && await entries(id) === 1, { first, second, balance: await balance(), entries: await entries(id) });
  }

  // Valor, moeda ou identificador diferentes não creditam.
  for (const [name, overrides] of [
    ["valor diferente", { amount: 1 }],
    ["moeda diferente", { currency: "USD" }],
    ["valor ausente", { amount: null }],
  ] as const) {
    const id = await newPayment();
    const before = await balance();
    const credited = await updatePixPaymentStatus(remote(id, "approved", overrides));
    const row = await payment(id);
    check(`${name} não credita`, !credited && !row.credited && row.status === "pending" && await balance() === before, { credited, row });
  }

  async function refunds(id: string) {
    return entries(pixRefundReference(id));
  }

  // Estorno depois do crédito: um lançamento de compensação devolve o saldo ao de antes.
  {
    const id = await newPayment();
    const before = await balance();
    await updatePixPaymentStatus(remote(id, "approved"));
    await updatePixPaymentStatus(remote(id, "refunded"));
    const row = await payment(id);
    check("estorno depois do crédito debita uma vez", row.status === "refunded" && await balance() === before && await refunds(id) === 1, { row, balance: await balance(), refunds: await refunds(id) });
    // Aviso repetido, e chargeback depois do estorno, não debitam de novo.
    await updatePixPaymentStatus(remote(id, "refunded"));
    await updatePixPaymentStatus(remote(id, "charged_back"));
    check("estorno repetido não debita de novo", await balance() === before && await refunds(id) === 1, { balance: await balance(), refunds: await refunds(id) });
  }

  // Estorno de pagamento nunca creditado só muda o status.
  {
    const id = await newPayment();
    const before = await balance();
    await updatePixPaymentStatus(remote(id, "refunded"));
    const row = await payment(id);
    check("estorno sem crédito não debita", row.status === "refunded" && await balance() === before && await refunds(id) === 0, { row, balance: await balance() });
  }

  // Estorno seguido de aprovação atrasada: nada é creditado e o estorno permanece.
  for (const terminal of ["refunded", "charged_back", "cancelled", "rejected"]) {
    const id = await newPayment();
    const before = await balance();
    await updatePixPaymentStatus(remote(id, terminal));
    const late = await updatePixPaymentStatus(remote(id, "approved"));
    const row = await payment(id);
    const expected = terminal === "charged_back" ? "refunded" : terminal;
    check(`${terminal} e depois aprovado atrasado`, !late && !row.credited && row.status === expected && await balance() === before, { late, row, balance: await balance() });
  }

  // Aprovado não volta a pendente, recusado ou cancelado.
  {
    const id = await newPayment();
    await updatePixPaymentStatus(remote(id, "approved"));
    for (const status of ["pending", "rejected", "cancelled"]) await updatePixPaymentStatus(remote(id, status));
    const row = await payment(id);
    check("aprovado não regride", row.status === "approved" && row.credited, row);
  }

  // Falha ao gravar o extrato desfaz a marca e o saldo; o próximo aviso credita.
  {
    const id = await newPayment();
    const before = await balance();
    const pool = (db as any).$client;
    await pool.query("DROP TRIGGER IF EXISTS pix_smoke_fail");
    await pool.query(`CREATE TRIGGER pix_smoke_fail BEFORE INSERT ON pilasTransactions FOR EACH ROW BEGIN IF NEW.referenceId = '${id}' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'falha forçada do smoke'; END IF; END`);
    let failed = false;
    try { await updatePixPaymentStatus(remote(id, "approved")); } catch { failed = true; }
    await pool.query("DROP TRIGGER IF EXISTS pix_smoke_fail");
    const row = await payment(id);
    check("falha no extrato desfaz tudo", failed && !row.credited && row.status === "pending" && await balance() === before && await entries(id) === 0, { failed, row, balance: await balance() });
    const retried = await updatePixPaymentStatus(remote(id, "approved"));
    check("reenvio depois da falha credita", retried && await balance() === before + 10 && await entries(id) === 1, { retried, balance: await balance() });
  }

  // Duas instâncias aprovando ao mesmo tempo creditam uma vez.
  {
    const id = await newPayment();
    const before = await balance();
    const startAt = Date.now() + 1500;
    const outcomes = await Promise.all([runWorker(id, "approved", startAt), runWorker(id, "approved", startAt), runWorker(id, "approved", startAt)]);
    const credits = outcomes.filter(outcome => outcome.credited).length;
    check("aprovação simultânea em três processos", credits === 1 && await balance() === before + 10 && await entries(id) === 1, { credits, balance: await balance(), entries: await entries(id) });
  }

  // Estorno e aprovação ao mesmo tempo: ou credita e fica estornado, ou não credita.
  // O que não pode acontecer é terminar aprovado depois do estorno.
  {
    const id = await newPayment();
    const before = await balance();
    const startAt = Date.now() + 1500;
    const [approved] = await Promise.all([runWorker(id, "approved", startAt), runWorker(id, "refunded", startAt)]);
    const row = await payment(id);
    const consistent = row.status === "refunded" && await balance() === before && await refunds(id) === (approved.credited ? 1 : 0);
    check("estorno e aprovação simultâneos", consistent, { approved, row, balance: await balance(), refunds: await refunds(id) });
  }

  // Três processos estornando ao mesmo tempo debitam uma vez.
  {
    const id = await newPayment();
    const before = await balance();
    await updatePixPaymentStatus(remote(id, "approved"));
    const startAt = Date.now() + 1500;
    await Promise.all([runWorker(id, "refunded", startAt), runWorker(id, "refunded", startAt), runWorker(id, "charged_back", startAt)]);
    check("estorno simultâneo em três processos", await balance() === before && await refunds(id) === 1, { balance: await balance(), refunds: await refunds(id) });
  }

  // Pilas já gastas: o estorno deixa dívida, as compras ficam bloqueadas e o próximo
  // crédito abate a dívida. Começa de saldo zero para o valor da dívida ser exato.
  {
    await db.update(pilasBalance).set({ balance: 0 }).where(eq(pilasBalance.userId, userId));
    const id = await newPayment();
    await updatePixPaymentStatus(remote(id, "approved"));
    await purchaseShopItem(userId, "smoke", `item-${runId}-a`, 8);
    check("compra antes do estorno", await balance() === 2, { balance: await balance() });
    await updatePixPaymentStatus(remote(id, "refunded"));
    check("estorno depois de gastar deixa dívida", await balance() === -8 && await refunds(id) === 1, { balance: await balance(), refunds: await refunds(id) });
    let blocked = "";
    try { await purchaseShopItem(userId, "smoke", `item-${runId}-b`, 1); } catch (error: any) { blocked = String(error?.message ?? error); }
    check("dívida bloqueia compra com Pilas", /insuficiente/.test(blocked) && await balance() === -8, { blocked, balance: await balance() });
    const next = await newPayment();
    await updatePixPaymentStatus(remote(next, "approved"));
    check("novo crédito abate a dívida", await balance() === 2, { balance: await balance() });
    let stillBlocked = "";
    try { await purchaseShopItem(userId, "smoke", `item-${runId}-c`, 5); } catch (error: any) { stillBlocked = String(error?.message ?? error); }
    check("compra acima do saldo continua recusada", /insuficiente/.test(stillBlocked) && await balance() === 2, { stillBlocked, balance: await balance() });
    await purchaseShopItem(userId, "smoke", `item-${runId}-d`, 2);
    check("dívida quitada libera compra", await balance() === 0, { balance: await balance() });
  }

  console.log(JSON.stringify({ ok: true, runId, results }));
  process.exit(0);
}

if (process.argv[2] === "worker") void worker().catch(error => { console.error(error); process.exit(1); });
else void main().catch(error => { console.error(error); process.exit(1); });
