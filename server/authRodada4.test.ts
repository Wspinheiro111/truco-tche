/**
 * Rodada 4 da auditoria do PR 17, sem banco: o `state` do login externo (nonce, origem
 * de retorno e provedor) e o corte dos sockets (mensagens privadas incluídas) quando a
 * sessão é encerrada ou quando o banco fica fora por mais que o prazo de tolerância.
 */
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Server } from 'socket.io';
import { io as connectClient, type Socket as ClientSocket } from 'socket.io-client';
import {
  decodeOAuthState,
  encodeOAuthState,
  isGoogleProvider,
  isTrustedOAuthOrigin,
  isTrustedRedirectUri,
  newOAuthNonce,
  signOAuthStateCookie,
  verifyOAuthStateCookie,
} from './_core/oauthState';
import { initSocketServer, SESSION_UNVERIFIABLE_GRACE_MS, sweepRevokedSockets } from './socketServer';

describe('P1-17-01: state do login externo', () => {
  it('o state continua sendo o endereço de retorno em Base64, com o nonce como fragmento tirado antes da troca', () => {
    const nonce = newOAuthNonce();
    const state = encodeOAuthState('https://trucomeugalo.com.br/api/oauth/callback', nonce);
    expect(Buffer.from(state, 'base64').toString()).toBe(`https://trucomeugalo.com.br/api/oauth/callback#tt=${nonce}`);
    expect(decodeOAuthState(state)).toEqual({ redirectUri: 'https://trucomeugalo.com.br/api/oauth/callback', nonce });
    // State no formato antigo (sem nonce): lido, mas sem nonce, então a volta é recusada.
    expect(decodeOAuthState(Buffer.from('https://x.example/api/oauth/callback').toString('base64')).nonce).toBeNull();
    expect(newOAuthNonce()).not.toBe(nonce);
  });

  it('o cookie do nonce é assinado com chave própria e vence', async () => {
    const nonce = newOAuthNonce();
    const cookie = await signOAuthStateCookie(nonce, 'segredo-a-com-tamanho-suficiente');
    await expect(verifyOAuthStateCookie(cookie, 'segredo-a-com-tamanho-suficiente')).resolves.toBe(nonce);
    await expect(verifyOAuthStateCookie(cookie, 'segredo-b-com-tamanho-suficiente')).resolves.toBeNull();
    await expect(verifyOAuthStateCookie(`${cookie}x`, 'segredo-a-com-tamanho-suficiente')).resolves.toBeNull();
    vi.useFakeTimers({ now: Date.now() + 11 * 60 * 1000 });
    try {
      await expect(verifyOAuthStateCookie(cookie, 'segredo-a-com-tamanho-suficiente')).resolves.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('origem de retorno: só a configuração do servidor (e localhost fora da produção)', () => {
    const prod = { NODE_ENV: 'production', PUBLIC_APP_URL: 'https://trucomeugalo.com.br', OAUTH_ALLOWED_ORIGINS: 'https://novotrucotche.manus.space, http://inseguro.example' } as NodeJS.ProcessEnv;
    expect(isTrustedOAuthOrigin('https://trucomeugalo.com.br', prod)).toBe(true);
    expect(isTrustedOAuthOrigin('https://novotrucotche.manus.space', prod)).toBe(true);
    expect(isTrustedOAuthOrigin('http://inseguro.example', prod)).toBe(false);
    expect(isTrustedOAuthOrigin('https://atacante.example', prod)).toBe(false);
    expect(isTrustedOAuthOrigin('http://localhost:3000', prod)).toBe(false);
    expect(isTrustedOAuthOrigin('https://trucomeugalo.com.br/caminho', prod)).toBe(false);
    const dev = { NODE_ENV: 'development' } as NodeJS.ProcessEnv;
    expect(isTrustedOAuthOrigin('http://localhost:3001', dev)).toBe(true);
    expect(isTrustedRedirectUri('https://trucomeugalo.com.br/api/oauth/callback', prod)).toBe(true);
    expect(isTrustedRedirectUri('https://trucomeugalo.com.br/outro', prod)).toBe(false);
    expect(isTrustedRedirectUri('https://trucomeugalo.com.br/api/oauth/callback?x=1', prod)).toBe(false);
    expect(isTrustedRedirectUri('https://atacante.example/api/oauth/callback', prod)).toBe(false);
  });

  it('P3-48-02: domínio oficial e transição dos três endereços', () => {
    // P3-48-04: o aviso de PUBLIC_APP_URL inválida fica calado só neste teste.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const www = 'https://www.trucomeugalo.com.br';
      const raiz = 'https://trucomeugalo.com.br';
      const manus = 'https://novotrucotche.manus.space';
      // Sem PUBLIC_APP_URL (ou com valor inválido): só o domínio oficial padrão é confiável.
      for (const env of [
        { NODE_ENV: 'production' },
        { NODE_ENV: 'production', PUBLIC_APP_URL: 'http://www.trucomeugalo.com.br' },
        { NODE_ENV: 'production', PUBLIC_APP_URL: 'https://outro.example/caminho' },
      ] as NodeJS.ProcessEnv[]) {
        expect(isTrustedOAuthOrigin(www, env)).toBe(true);
        expect(isTrustedOAuthOrigin(raiz, env)).toBe(false);
        expect(isTrustedOAuthOrigin(manus, env)).toBe(false);
        expect(isTrustedRedirectUri(`${www}/api/oauth/callback`, env)).toBe(true);
        expect(isTrustedRedirectUri(`${manus}/api/oauth/callback`, env)).toBe(false);
      }
      // Configuração da publicação: os três endereços aceitos, nada além deles.
      const transicao = { NODE_ENV: 'production', PUBLIC_APP_URL: www, OAUTH_ALLOWED_ORIGINS: `${manus},${raiz}` } as NodeJS.ProcessEnv;
      for (const origin of [www, raiz, manus]) {
        expect(isTrustedOAuthOrigin(origin, transicao)).toBe(true);
        expect(isTrustedRedirectUri(`${origin}/api/oauth/callback`, transicao)).toBe(true);
      }
      for (const origin of ['http://www.trucomeugalo.com.br', 'https://www.trucomeugalo.com.br.evil.example', 'https://evil-trucomeugalo.com.br', 'https://www.trucomeugalo.com.br:8443', 'https://outro.manus.space']) {
        expect(isTrustedOAuthOrigin(origin, transicao)).toBe(false);
      }
      // PUBLIC_APP_URL já em produção (endereço da Manus): o padrão novo não é usado e o domínio novo só entra pela lista.
      const antes = { NODE_ENV: 'production', PUBLIC_APP_URL: manus } as NodeJS.ProcessEnv;
      expect(isTrustedOAuthOrigin(manus, antes)).toBe(true);
      expect(isTrustedOAuthOrigin(www, antes)).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  it('provedor: só o Google conta para o vínculo', () => {
    expect(isGoogleProvider({ platform: 'google', loginMethod: 'google' })).toBe(true);
    expect(isGoogleProvider({ platform: 'REGISTERED_PLATFORM_GOOGLE' })).toBe(true);
    expect(isGoogleProvider({ platform: 'github', loginMethod: 'github' })).toBe(false);
    expect(isGoogleProvider({ platform: 'email' })).toBe(false);
    expect(isGoogleProvider({})).toBe(false);
  });
});

describe('P1-17-02: corte dos sockets (salas e mensagens privadas)', () => {
  let http: HttpServer;
  let io: Server;
  let url = '';

  beforeAll(async () => {
    http = createServer();
    io = initSocketServer(http);
    await new Promise<void>(resolve => http.listen(0, resolve));
    url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    io.close();
    await new Promise(resolve => http.close(resolve));
  });

  /** Um socket autenticado (sessão do jogador `userId`, versão 0) numa sala de jogo. */
  async function connected(userId: number): Promise<{ client: ClientSocket; id: string; events: string[] }> {
    const client = connectClient(url, { path: '/api/socketio', transports: ['websocket'], forceNew: true });
    const events: string[] = [];
    client.onAny(event => events.push(event));
    await new Promise<void>(resolve => client.on('connect', () => resolve()));
    const server = io.sockets.sockets.get(client.id!)!;
    server.data.session = { userId, sessionVersion: 0 };
    await server.join('sala-de-jogo');
    return { client, id: client.id!, events };
  }

  const tick = (ms = 120) => new Promise(resolve => setTimeout(resolve, ms));

  it('sessão encerrada: o socket sai das salas e da sala própria; nem transmissão nem mensagem privada chegam', async () => {
    const { client, id, events } = await connected(901);
    await sweepRevokedSockets(async () => new Map([[901, 1]]));
    io.to(id).emit('game_state', { privado: true });
    io.to('sala-de-jogo').emit('room_update', {});
    await tick();
    expect(events).toContain('session_revoked');
    expect(events).not.toContain('game_state');
    expect(events).not.toContain('room_update');
    expect(client.connected).toBe(false);
  });

  it('banco fora: dentro do prazo nada muda; passado o prazo, os sockets são cortados como "unverifiable"', async () => {
    const { client, id, events } = await connected(902);
    const start = Date.now();
    const down = async () => null;
    await sweepRevokedSockets(down, start);
    await sweepRevokedSockets(down, start + SESSION_UNVERIFIABLE_GRACE_MS - 1);
    io.to(id).emit('game_state', { antes: true });
    await tick();
    expect(events).toContain('game_state');
    expect(client.connected).toBe(true);

    await sweepRevokedSockets(down, start + SESSION_UNVERIFIABLE_GRACE_MS);
    io.to(id).emit('tournament_match_ready', { depois: true });
    await tick();
    expect(events).toContain('session_unverifiable');
    expect(events).not.toContain('tournament_match_ready');
    expect(client.connected).toBe(false);
  });

  it('o banco volta antes do prazo: a contagem recomeça e ninguém cai', async () => {
    const { client } = await connected(903);
    const start = Date.now();
    await sweepRevokedSockets(async () => null, start);
    await sweepRevokedSockets(async () => new Map([[903, 0]]), start + 1);
    await sweepRevokedSockets(async () => { throw new Error('ECONNRESET'); }, start + SESSION_UNVERIFIABLE_GRACE_MS);
    await tick();
    expect(client.connected).toBe(true);
    client.close();
  });
});
