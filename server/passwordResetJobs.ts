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
 * - O link de um pedido é derivado do id do pedido, com o segredo do servidor, e de uma
 *   "geração". Enquanto o link da geração atual estiver ativo, toda nova tentativa manda
 *   o mesmo link com a mesma chave de idempotência: um envio que deu certo mas não
 *   respondeu não vira um segundo e-mail nem invalida o link já enviado. Se o link
 *   venceu sem uso (o Resend ficou fora por mais de 15 minutos), a tentativa seguinte
 *   gera a geração seguinte, com link e chave novos.
 * - Link usado, substituído por um pedido mais novo ou invalidado por uma mudança da
 *   conta: o pedido termina como 'skipped', sem envio. Um pedido antigo retomado nunca
 *   mexe no link de um pedido mais recente.
 * - O destinatário é o e-mail da conta conferido com a linha travada, o mesmo gravado no
 *   link; se o e-mail da conta mudou depois do pedido, nada é enviado.
 * - Falha do Resend: até 5 tentativas, com espera crescente; depois o pedido fica como
 *   'failed'. Em todo fim, o e-mail é apagado da linha.
 */

export const PASSWORD_RESET_JOB_LEASE_MS = 2 * 60 * 1000;
export const PASSWORD_RESET_JOB_MAX_ATTEMPTS = 5;
/** Espera antes da 2ª, 3ª, 4ª e 5ª tentativa. */
export const PASSWORD_RESET_JOB_BACKOFF_MS = [30_000, 2 * 60_000, 10 * 60_000, 30 * 60_000];
export const PASSWORD_RESET_JOB_INTERVAL_MS = 30_000;

/** Link do pedido numa geração: o mesmo em todas as tentativas da geração, imprevisível sem o segredo do servidor. */
export function passwordResetJobToken(job: Pick<db.PasswordResetJob, 'id' | 'createdAt'>, generation = 0, secret = ENV.cookieSecret): string {
  return crypto.createHmac('sha256', `password-reset-job:${secret}`)
    .update(`${job.id}:${job.createdAt.getTime()}:${generation}`)
    .digest('hex');
}

export function passwordResetJobIdempotencyKey(jobId: number, generation = 0): string {
  return `password-reset-job-${jobId}-${generation}`;
}

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export type PasswordResetJobDeps = {
  claim: typeof db.claimPasswordResetJob;
  finish: typeof db.finishPasswordResetJob;
  retry: typeof db.retryPasswordResetJob;
  issue: typeof db.issuePasswordResetForJob;
  send: (to: string, name: string, token: string, firstPassword: boolean, idempotencyKey: string) => Promise<EmailResult>;
};

const defaultDeps: PasswordResetJobDeps = {
  claim: leaseMs => db.claimPasswordResetJob(leaseMs),
  finish: (id, attempts, status) => db.finishPasswordResetJob(id, attempts, status),
  retry: (id, attempts, delayMs) => db.retryPasswordResetJob(id, attempts, delayMs),
  issue: (job, hashForGeneration) => db.issuePasswordResetForJob(job, hashForGeneration),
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
    const issue = await deps.issue(job, generation => hashToken(passwordResetJobToken(job, generation)));
    if (issue.outcome === 'skip') {
      await deps.finish(job.id, job.attempts, 'skipped');
      if (issue.reason !== 'no_account') console.log(`[Auth] Pedido de nova senha #${job.id} terminado sem envio (${issue.reason}).`);
      return 'skipped';
    }
    const token = passwordResetJobToken(job, issue.generation);
    const result = await deps.send(issue.to, issue.name, token, issue.firstPassword, passwordResetJobIdempotencyKey(job.id, issue.generation));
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
