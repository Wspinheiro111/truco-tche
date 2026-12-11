/**
 * E-mails transacionais do Truco Meu Galo, enviados pela API do Resend.
 *
 * Variáveis de ambiente:
 * - RESEND_API_KEY: chave da conta no Resend (obrigatória em produção).
 * - EMAIL_FROM: remetente, ex. "Truco Meu Galo <nao-responda@trucomeugalo.com.br>".
 *   O domínio precisa estar verificado no Resend (SPF e DKIM no DNS).
 * - EMAIL_REPLY_TO (opcional): endereço que recebe as respostas dos jogadores.
 * - PUBLIC_APP_URL: endereço público do jogo, usado nos links dos e-mails. Precisa ser
 *   https e só o endereço do site (sem caminho, usuário ou senha); fora disso, vale o padrão.
 * - RESEND_API_URL: só para testes automáticos (servidor falso do Resend). Em produção é ignorada.
 *
 * Sem RESEND_API_KEY ou EMAIL_FROM nada quebra: o servidor avisa no log ao subir,
 * cada envio devolve `not_configured` e as telas explicam que o e-mail não saiu.
 * Em desenvolvimento, o link vai para o console no lugar do e-mail.
 */

const RESEND_ENDPOINT = 'https://api.resend.com/emails';
const SEND_TIMEOUT_MS = 10_000;
export const DEFAULT_PUBLIC_APP_URL = 'https://novotrucotche.manus.space';

export type EmailMessage = {
  to: string;
  subject: string;
  html: string;
  text: string;
  /** Evita e-mail duplicado se a mesma chamada for repetida (cabeçalho Idempotency-Key). */
  idempotencyKey?: string;
};

export type EmailResult =
  | { ok: true; id: string | null; devLogged?: boolean }
  | { ok: false; reason: 'not_configured' | 'send_failed' };

type EmailConfig = { apiKey: string; from: string; replyTo: string | null };

export function getEmailConfig(env: NodeJS.ProcessEnv = process.env): EmailConfig | null {
  const apiKey = env.RESEND_API_KEY?.trim();
  const from = env.EMAIL_FROM?.trim();
  if (!apiKey || !from) return null;
  return { apiKey, from, replyTo: env.EMAIL_REPLY_TO?.trim() || null };
}

export function isEmailConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return getEmailConfig(env) !== null;
}

/** Envio possível: Resend configurado, ou desenvolvimento (o link vai para o console). */
export function canSendEmail(env: NodeJS.ProcessEnv = process.env): boolean {
  return isEmailConfigured(env) || env.NODE_ENV === 'development';
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const warnedPublicUrls = new Set<string>();

/**
 * Endereço que vai nos links dos e-mails. Aceita só https e só a origem do site; http
 * vale apenas para localhost fora da produção (testes). Valor inválido cai no padrão.
 */
export function getPublicAppUrl(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.PUBLIC_APP_URL?.trim();
  if (!raw) return DEFAULT_PUBLIC_APP_URL;
  try {
    const url = new URL(raw);
    const localTest = env.NODE_ENV !== 'production' && url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname);
    const originOnly = !url.username && !url.password && (url.pathname === '/' || url.pathname === '') && !url.search && !url.hash;
    if ((url.protocol === 'https:' || localTest) && originOnly) return url.origin;
  } catch {
    // cai no aviso abaixo
  }
  if (!warnedPublicUrls.has(raw)) {
    warnedPublicUrls.add(raw);
    console.warn(`[Email] PUBLIC_APP_URL inválida ("${raw.slice(0, 80)}"): use https://seu-dominio sem caminho. Usando ${DEFAULT_PUBLIC_APP_URL}.`);
  }
  return DEFAULT_PUBLIC_APP_URL;
}

/** Endereço da API do Resend. O desvio para um servidor falso só vale fora da produção. */
export function getResendEndpoint(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.RESEND_API_URL?.trim();
  if (!override) return RESEND_ENDPOINT;
  if (env.NODE_ENV === 'production') {
    console.warn('[Email] RESEND_API_URL é só para testes e foi ignorada em produção.');
    return RESEND_ENDPOINT;
  }
  return override;
}

/** Aviso único ao subir o servidor, para a falta de configuração aparecer no log. */
export function logEmailConfigStatus(env: NodeJS.ProcessEnv = process.env): void {
  if (isEmailConfigured(env)) {
    console.log('[Email] Resend configurado: e-mails de confirmação, boas-vindas e recuperação ativos.');
    return;
  }
  const missing = [!env.RESEND_API_KEY?.trim() && 'RESEND_API_KEY', !env.EMAIL_FROM?.trim() && 'EMAIL_FROM']
    .filter(Boolean)
    .join(' e ');
  console.warn(`[Email] AVISO: ${missing} ausente. Confirmação de e-mail, boas-vindas e recuperação de senha não serão enviadas.`);
}

export async function sendEmail(message: EmailMessage, fetchImpl: typeof fetch = fetch, timeoutMs = SEND_TIMEOUT_MS): Promise<EmailResult> {
  const config = getEmailConfig();
  if (!config) {
    if (process.env.NODE_ENV === 'development') {
      console.log(`\n[Email - desenvolvimento] Para: ${message.to}\nAssunto: ${message.subject}\n${message.text}\n`);
      return { ok: true, id: null, devLogged: true };
    }
    console.warn(`[Email] Envio ignorado (Resend não configurado): "${message.subject}".`);
    return { ok: false, reason: 'not_configured' };
  }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${config.apiKey}`,
    'Content-Type': 'application/json',
  };
  if (message.idempotencyKey) headers['Idempotency-Key'] = message.idempotencyKey;

  try {
    const response = await fetchImpl(getResendEndpoint(), {
      method: 'POST',
      headers,
      body: JSON.stringify({
        from: config.from,
        to: [message.to],
        subject: message.subject,
        html: message.html,
        text: message.text,
        ...(config.replyTo ? { reply_to: config.replyTo } : {}),
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      // O corpo do erro do Resend explica a causa (domínio não verificado, chave inválida...).
      const detail = await response.text().catch(() => '');
      console.error(`[Email] Resend recusou "${message.subject}" (HTTP ${response.status}): ${detail.slice(0, 300)}`);
      return { ok: false, reason: 'send_failed' };
    }
    const data = await response.json().catch(() => null) as { id?: unknown } | null;
    return { ok: true, id: typeof data?.id === 'string' ? data.id : null };
  } catch (error) {
    console.error(`[Email] Falha ao enviar "${message.subject}":`, error instanceof Error ? error.message : error);
    return { ok: false, reason: 'send_failed' };
  }
}

// ─── Modelos ──────────────────────────────────────────────────────────────────

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[char] ?? char));
}

function appLink(origin: string, params: Record<string, string> = {}): string {
  const url = new URL('/', origin);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url.href;
}

/**
 * Layout comum, nas cores da mesa nova: madeira escura em volta, cartão de couro,
 * faixa de feltro verde no topo, dourado nos títulos e no botão.
 */
function layout(options: { title: string; greeting: string; paragraphs: string[]; button?: { label: string; url: string }; footer: string }): string {
  const { title, greeting, paragraphs, button, footer } = options;
  const body = paragraphs.map(p => `<p style="margin:0 0 14px;line-height:1.6;color:#fbf1dc;font-size:15px;">${p}</p>`).join('');
  const cta = button ? `
        <div style="text-align:center;margin:26px 0 18px;">
          <a href="${escapeHtml(button.url)}" style="background:#f2b938;color:#2a1a0e;font-weight:800;font-size:16px;padding:14px 30px;border-radius:999px;text-decoration:none;display:inline-block;">${escapeHtml(button.label)}</a>
        </div>
        <p style="margin:0 0 6px;font-size:13px;color:#d8c3a0;">Se o botão não abrir, copie este endereço no navegador:</p>
        <p style="margin:0 0 18px;font-size:12px;word-break:break-all;color:#f2b938;background:#2b1a0f;border-radius:10px;padding:10px 12px;">${escapeHtml(button.url)}</p>` : '';
  return `<!DOCTYPE html>
<html lang="pt-BR">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title></head>
<body style="margin:0;padding:28px 14px;background:#2b1a0f;font-family:Arial,Helvetica,sans-serif;">
  <div style="max-width:520px;margin:0 auto;background:#4a2c17;border:2px solid #8a6a3c;border-radius:22px;overflow:hidden;">
    <div style="background:#1d5536;padding:22px 24px;text-align:center;">
      <div style="font-family:Georgia,'Times New Roman',serif;font-size:28px;font-weight:700;color:#f2b938;">Truco Meu Galo</div>
      <div style="font-size:13px;color:#d8c3a0;margin-top:4px;">O Desafio do Pago Virtual</div>
    </div>
    <div style="padding:26px 24px 22px;">
      <p style="margin:0 0 14px;font-size:17px;color:#fbf1dc;">${greeting}</p>
      ${body}${cta}
      <p style="margin:18px 0 0;padding-top:14px;border-top:1px solid #8a6a3c;font-size:12px;line-height:1.5;color:#d8c3a0;">${footer}</p>
    </div>
  </div>
</body>
</html>`;
}

function greet(name: string): string {
  return `Olá, <strong style="color:#f2b938;">${escapeHtml(name)}</strong>!`;
}

export function buildPasswordResetEmail(name: string, resetUrl: string, firstPassword = false) {
  if (firstPassword) {
    return {
      subject: 'Crie uma senha para sua conta do Truco Meu Galo',
      html: layout({
        title: 'Criar senha',
        greeting: greet(name),
        paragraphs: ['Recebemos um pedido para criar uma senha na sua conta do Truco Meu Galo. Com ela, você entra também com e-mail e senha, além do Google.'],
        button: { label: 'Criar minha senha', url: resetUrl },
        footer: 'O link vale por 15 minutos e só pode ser usado uma vez. Se não foi você, ignore este e-mail: nada muda na sua conta.',
      }),
      text: `Olá, ${name}!\n\nRecebemos um pedido para criar uma senha na sua conta do Truco Meu Galo.\n\nAbra este link (vale por 15 minutos):\n${resetUrl}\n\nSe não foi você, ignore este e-mail.`,
    };
  }
  return {
    subject: 'Redefinir sua senha do Truco Meu Galo',
    html: layout({
      title: 'Redefinir senha',
      greeting: greet(name),
      paragraphs: ['Recebemos um pedido para criar uma nova senha na sua conta do Truco Meu Galo.'],
      button: { label: 'Criar nova senha', url: resetUrl },
      footer: 'O link vale por 15 minutos e só pode ser usado uma vez. Ao trocar a senha, as sessões abertas em outros aparelhos são encerradas. Se não foi você, ignore este e-mail: sua senha continua a mesma.',
    }),
    text: `Olá, ${name}!\n\nRecebemos um pedido para criar uma nova senha na sua conta do Truco Meu Galo.\n\nAbra este link (vale por 15 minutos):\n${resetUrl}\n\nSe não foi você, ignore este e-mail: sua senha continua a mesma.`,
  };
}

export function buildVerificationEmail(name: string, verifyUrl: string) {
  return {
    subject: 'Confirme seu e-mail no Truco Meu Galo',
    html: layout({
      title: 'Confirmar e-mail',
      greeting: greet(name),
      paragraphs: ['Falta só um passo: confirme que este e-mail é seu para garantir a recuperação da conta e receber os avisos de campeonatos.'],
      button: { label: 'Confirmar meu e-mail', url: verifyUrl },
      footer: 'O link vale por 24 horas. Se você não criou uma conta no Truco Meu Galo, ignore este e-mail.',
    }),
    text: `Olá, ${name}!\n\nConfirme seu e-mail no Truco Meu Galo abrindo este link (vale por 24 horas):\n${verifyUrl}\n\nSe você não criou uma conta, ignore este e-mail.`,
  };
}

export function buildWelcomeEmail(name: string, appUrl: string) {
  return {
    subject: 'Bem-vindo ao Truco Meu Galo, tchê!',
    html: layout({
      title: 'Bem-vindo',
      greeting: greet(name),
      paragraphs: [
        'Seu e-mail está confirmado e a conta está pronta. Agora é puxar o banquinho e chegar na mesa.',
        'Treine contra o Gauchão, desafie a gauchada online em 1×1, duplas ou trios e acompanhe sua posição no ranking.',
      ],
      button: { label: 'Jogar agora', url: appUrl },
      footer: 'Você recebeu este e-mail porque confirmou uma conta no Truco Meu Galo. Bom jogo!',
    }),
    text: `Olá, ${name}!\n\nSeu e-mail está confirmado e a conta está pronta.\nJogue agora: ${appUrl}\n\nBom jogo!`,
  };
}

// ─── Envios ───────────────────────────────────────────────────────────────────

export async function sendPasswordResetEmail(to: string, name: string, resetToken: string, origin = getPublicAppUrl(), firstPassword = false, idempotencyKey?: string): Promise<EmailResult> {
  const message = buildPasswordResetEmail(name, appLink(origin, { resetToken }), firstPassword);
  return sendEmail({ to, ...message, ...(idempotencyKey ? { idempotencyKey } : {}) });
}

export async function sendVerificationEmail(to: string, name: string, verifyToken: string, origin = getPublicAppUrl()): Promise<EmailResult> {
  const message = buildVerificationEmail(name, appLink(origin, { verifyEmail: verifyToken }));
  return sendEmail({ to, ...message });
}

export async function sendWelcomeEmail(to: string, name: string, userId: number, origin = getPublicAppUrl()): Promise<EmailResult> {
  const message = buildWelcomeEmail(name, appLink(origin));
  return sendEmail({ to, ...message, idempotencyKey: `welcome-${userId}` });
}
