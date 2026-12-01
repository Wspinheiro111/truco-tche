import crypto from 'crypto';
import { ENV } from './_core/env';
import * as db from './db';
import { getPublicAppUrl, sendPasswordResetEmail, type EmailResult } from './email';

/**
 * Pedidos de link de nova senha, processados fora da resposta ao jogador.
 *
 * O pedido é gravado no banco (tabela passwordResetJobs) antes da resposta, para
 * qualquer e-mail, com ou sem conta: a resposta é a mesma e sai no mesmo tempo. Depois,
 * qualquer instância pega o pedido, procura a conta, gera o link e manda o e-mail.
 *
 * - Se o servidor cai no meio, o pedido volta para a fila quando o prazo de quem o
 *   pegou acaba, e outra instância (ou esta, ao subir) termina o trabalho.
 * - O link de um pedido é sempre o mesmo em todas as tentativas (derivado do id do
 *   pedido com o segredo do servidor), e o envio leva a chave de idempotência do
 *   pedido: uma tentativa repetida depois de um envio que deu certo mas não respondeu
 *   não manda um segundo e-mail nem invalida o link já enviado.
 * - Falha do Resend: até 5 tentativas, com espera crescente; depois o pedido fica como
 *   'failed'. Em todo fim, o e-mail é apagado da linha.
 */

export const PASSWORD_RESET_JOB_LEASE_MS = 2 * 60 * 1000;
export const PASSWORD_RESET_JOB_MAX_ATTEMPTS = 5;
/** Espera antes da 2ª, 3ª, 4ª e 5ª tentativa. */
export const PASSWORD_RESET_JOB_BACKOFF_MS = [30_000, 2 * 60_000, 10 * 60_000, 30 * 60_000];
export const PASSWORD_RESET_JOB_INTERVAL_MS = 30_000;

/** Link do pedido: o mesmo em todas as tentativas, imprevisível sem o segredo do servidor. */
export function passwordResetJobToken(job: Pick<db.PasswordResetJob, 'id' | 'createdAt'>, secret = ENV.cookieSecret): string {
  return crypto.createHmac('sha256', `password-reset-job:${secret}`)
    .update(`${job.id}:${job.createdAt.getTime()}`)
    .digest('hex');
}

export function passwordResetJobIdempotencyKey(jobId: number): string {
  return `password-reset-job-${jobId}`;
}

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export type PasswordResetJobDeps = {
  claim: typeof db.claimPasswordResetJob;
  finish: typeof db.finishPasswordResetJob;
  retry: typeof db.retryPasswordResetJob;
  getUserByEmail: typeof db.getUserByEmail;
  createToken: typeof db.createPasswordResetToken;
  send: (to: string, name: string, token: string, firstPassword: boolean, idempotencyKey: string) => Promise<EmailResult>;
};

const defaultDeps: PasswordResetJobDeps = {
  claim: leaseMs => db.claimPasswordResetJob(leaseMs),
  finish: (id, attempts, status) => db.finishPasswordResetJob(id, attempts, status),
  retry: (id, attempts, delayMs) => db.retryPasswordResetJob(id, attempts, delayMs),
  getUserByEmail: email => db.getUserByEmail(email),
  createToken: (userId, tokenHash, ttlMs) => db.createPasswordResetToken(userId, tokenHash, ttlMs),
  send: (to, name, token, firstPassword, idempotencyKey) =>
    sendPasswordResetEmail(to, name, token, getPublicAppUrl(), firstPassword, idempotencyKey),
};

export type JobOutcome = 'sent' | 'skipped' | 'retry' | 'failed';

/** Trata um pedido já pego. Não lança: qualquer erro vira nova tentativa ou falha final. */
export async function handlePasswordResetJob(job: db.PasswordResetJob, deps: PasswordResetJobDeps = defaultDeps): Promise<JobOutcome> {
  const giveUpOrRetry = async (): Promise<JobOutcome> => {
    if (job.attempts >= PASSWORD_RESET_JOB_MAX_ATTEMPTS) {
      await deps.finish(job.id, job.attempts, 'failed');
      console.error(`[Auth] Pedido de nova senha #${job.id} desistido depois de ${job.attempts} tentativas.`);
      return 'failed';
    }
    const delay = PASSWORD_RESET_JOB_BACKOFF_MS[Math.min(job.attempts - 1, PASSWORD_RESET_JOB_BACKOFF_MS.length - 1)];
    await deps.retry(job.id, job.attempts, delay);
    return 'retry';
  };

  try {
    const user = await deps.getUserByEmail(job.email);
    if (!user?.email) {
      await deps.finish(job.id, job.attempts, 'skipped');
      return 'skipped';
    }
    const token = passwordResetJobToken(job);
    if (!await deps.createToken(user.id, hashToken(token))) {
      await deps.finish(job.id, job.attempts, 'skipped');
      return 'skipped';
    }
    const result = await deps.send(user.email, user.name ?? 'Jogador', token, !user.passwordHash, passwordResetJobIdempotencyKey(job.id));
    if (result.ok) {
      await deps.finish(job.id, job.attempts, 'sent');
      return 'sent';
    }
    console.error(`[Auth] E-mail de nova senha do pedido #${job.id} não saiu (tentativa ${job.attempts}).`);
    return await giveUpOrRetry();
  } catch (error) {
    console.error(`[Auth] Falha no pedido de nova senha #${job.id}:`, error instanceof Error ? error.message : error);
    return await giveUpOrRetry().catch(() => 'retry' as const);
  }
}

let running: Promise<number> | null = null;

/** Processa os pedidos prontos, um de cada vez. Chamadas simultâneas nesta instância se juntam. */
export function processPasswordResetJobs(deps: PasswordResetJobDeps = defaultDeps, limit = 25): Promise<number> {
  if (running) return running;
  running = (async () => {
    let handled = 0;
    while (handled < limit) {
      const job = await deps.claim(PASSWORD_RESET_JOB_LEASE_MS);
      if (!job) break;
      await handlePasswordResetJob(job, deps);
      handled++;
    }
    return handled;
  })().finally(() => { running = null; });
  return running;
}

/** Ao subir o servidor e depois a cada 30 s: retoma pedidos parados e os que esperam nova tentativa. */
export function startPasswordResetWorker(): () => void {
  const tick = () => {
    void processPasswordResetJobs().catch(error =>
      console.error('[Auth] Falha ao processar pedidos de nova senha:', error instanceof Error ? error.message : error));
    if (Math.random() < 0.05) void db.prunePasswordResetJobs().catch(() => undefined);
  };
  tick();
  const timer = setInterval(tick, PASSWORD_RESET_JOB_INTERVAL_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}
