/**
 * Sessão fora da Manus (VPS): sem VITE_APP_ID, o cookie de QUALQUER conta precisa nascer
 * com o appId do jogo. Antes, só as contas "local:" ganhavam um; a de quem veio do Google
 * nascia com appId vazio e verifySession a recusava ("Session payload missing required
 * fields"): a conta criava a senha pelo e-mail e caía em seguida.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ENV } from './_core/env';
import { sdk } from './_core/sdk';

const saved = { appId: ENV.appId, secret: ENV.cookieSecret };

beforeEach(() => {
  ENV.cookieSecret = 'segredo-de-teste-com-tamanho-suficiente';
});

afterEach(() => {
  ENV.appId = saved.appId;
  ENV.cookieSecret = saved.secret;
  vi.restoreAllMocks();
});

const contaDoGoogle = 'Kq3Zp9GoogleOpenIdDaManus';
const contaLocal = 'local:peao@example.test';

describe('Sessão sem VITE_APP_ID (VPS)', () => {
  it('conta que veio do Google: o cookie vale, com o appId do jogo', async () => {
    ENV.appId = '';
    const token = await sdk.createSessionToken(contaDoGoogle, { name: 'Peão', sessionVersion: 2 });
    await expect(sdk.verifySession(token)).resolves.toEqual({
      openId: contaDoGoogle, appId: 'truco-meu-galo', name: 'Peão', sessionVersion: 2,
    });
  });

  it('conta local: continua igual', async () => {
    ENV.appId = '';
    const token = await sdk.createSessionToken(contaLocal, { name: 'Peão' });
    await expect(sdk.verifySession(token)).resolves.toMatchObject({ openId: contaLocal, appId: 'truco-meu-galo', sessionVersion: 0 });
  });

  it('a conferência não afrouxou: cookie com appId vazio segue recusado', async () => {
    ENV.appId = '';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const vazio = await sdk.signSession({ openId: contaDoGoogle, appId: '', name: 'Peão' });
    await expect(sdk.verifySession(vazio)).resolves.toBeNull();
    expect(warn).toHaveBeenCalledWith('[Auth] Session payload missing required fields');
  });
});

describe('Sessão com VITE_APP_ID (Manus): nada muda', () => {
  it.each([contaDoGoogle, contaLocal])('%s leva o VITE_APP_ID', async openId => {
    ENV.appId = 'id-do-app-na-manus';
    const token = await sdk.createSessionToken(openId);
    await expect(sdk.verifySession(token)).resolves.toMatchObject({ openId, appId: 'id-do-app-na-manus' });
  });
});
