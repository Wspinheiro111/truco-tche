/** P2-003: regra de origem do handshake (sem banco; o teste com sockets de verdade está em socketOrigem.mysql.test.ts). */
import { afterEach, describe, expect, it } from "vitest";
import { isAllowedSocketOrigin } from "./socketOrigin";

const req = (headers: Record<string, string | undefined>) => ({ headers }) as never;
afterEach(() => { delete process.env.SOCKET_ALLOWED_ORIGINS; });

describe("P2-003: isAllowedSocketOrigin", () => {
  it("sem Origin: aceito", () => { expect(isAllowedSocketOrigin(req({ host: "novotrucotche.manus.space" }))).toBe(true); });
  it("mesmo host: aceito (com e sem porta, maiúsculas)", () => {
    expect(isAllowedSocketOrigin(req({ origin: "https://novotrucotche.manus.space", host: "novotrucotche.manus.space" }))).toBe(true);
    expect(isAllowedSocketOrigin(req({ origin: "http://localhost:3000", host: "localhost:3000" }))).toBe(true);
    expect(isAllowedSocketOrigin(req({ origin: "https://NovoTrucoTche.manus.space", host: "novotrucotche.manus.space" }))).toBe(true);
  });
  it("atrás de proxy: vale o primeiro X-Forwarded-Host", () => {
    expect(isAllowedSocketOrigin(req({ origin: "https://novotrucotche.manus.space", host: "10.0.0.7:8080", "x-forwarded-host": "novotrucotche.manus.space, interno" }))).toBe(true);
  });
  it("outro site, subdomínio parecido, porta diferente e 'null': recusado", () => {
    const host = "novotrucotche.manus.space";
    for (const origin of ["https://site-malicioso.example", "https://novotrucotche.manus.space.evil.example", "https://evil-novotrucotche.manus.space", "https://novotrucotche.manus.space:8443", "null", "lixo"]) {
      expect(isAllowedSocketOrigin(req({ origin, host })), origin).toBe(false);
    }
  });
  it("SOCKET_ALLOWED_ORIGINS libera as origens listadas (com ou sem barra no fim)", () => {
    process.env.SOCKET_ALLOWED_ORIGINS = "https://a.example/, https://b.example";
    expect(isAllowedSocketOrigin(req({ origin: "https://a.example", host: "x" }))).toBe(true);
    expect(isAllowedSocketOrigin(req({ origin: "https://b.example", host: "x" }))).toBe(true);
    expect(isAllowedSocketOrigin(req({ origin: "https://c.example", host: "x" }))).toBe(false);
  });
});
