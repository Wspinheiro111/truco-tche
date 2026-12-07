/** P2-003: regra de origem do handshake (sem banco; o teste com sockets de verdade está em socketOrigem.mysql.test.ts). */
import { afterEach, describe, expect, it } from "vitest";
import { headerOccurrences, isAllowedSocketOrigin, readSocketOriginConfig, socketOriginDiagnostics } from "./socketOrigin";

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

describe("rodada 2 (P2-041-01/02): origem completa, e a lista manda quando existe", () => {
  const saved = process.env.NODE_ENV;
  afterEach(() => { process.env.NODE_ENV = saved; });

  it("P2-041-01: mesmo host com outro protocolo não é a mesma origem (produção exige https)", () => {
    process.env.NODE_ENV = "production";
    // Rodada 3: em produção a lista é obrigatória; o caso continua o mesmo, agora com a lista do site.
    process.env.SOCKET_ALLOWED_ORIGINS = "https://novotrucotche.manus.space";
    const host = "novotrucotche.manus.space";
    expect(isAllowedSocketOrigin(req({ origin: "http://novotrucotche.manus.space", host }))).toBe(false);
    expect(isAllowedSocketOrigin(req({ origin: "ws://novotrucotche.manus.space", host }))).toBe(false);
    expect(isAllowedSocketOrigin(req({ origin: "https://novotrucotche.manus.space", host }))).toBe(true);
  });

  it("P2-041-01: porta padrão escrita ou não é a mesma origem; porta diferente não", () => {
    process.env.NODE_ENV = "production";
    process.env.SOCKET_ALLOWED_ORIGINS = "https://novotrucotche.manus.space";
    expect(isAllowedSocketOrigin(req({ origin: "https://novotrucotche.manus.space:443", host: "novotrucotche.manus.space" }))).toBe(true);
    expect(isAllowedSocketOrigin(req({ origin: "https://novotrucotche.manus.space:8443", host: "novotrucotche.manus.space:8443" }))).toBe(false);
  });

  it("P2-041-02: com SOCKET_ALLOWED_ORIGINS, Host e X-Forwarded-Host forjados não abrem a porta", () => {
    process.env.NODE_ENV = "production";
    process.env.SOCKET_ALLOWED_ORIGINS = "https://novotrucotche.manus.space";
    expect(isAllowedSocketOrigin(req({ origin: "https://site-malicioso.example", host: "site-malicioso.example" }))).toBe(false);
    expect(isAllowedSocketOrigin(req({ origin: "https://site-malicioso.example", host: "novotrucotche.manus.space", "x-forwarded-host": "site-malicioso.example" }))).toBe(false);
    expect(isAllowedSocketOrigin(req({ origin: "https://novotrucotche.manus.space", host: "10.0.0.7:8080" }))).toBe(true);
    expect(isAllowedSocketOrigin(req({ origin: "http://novotrucotche.manus.space", host: "novotrucotche.manus.space" }))).toBe(false);
  });

  it("a lista aceita a origem escrita com barra, maiúsculas ou porta padrão, e ignora o que não é origem", () => {
    process.env.SOCKET_ALLOWED_ORIGINS = "HTTPS://Novotrucotche.Manus.Space:443/, null, lixo";
    expect(isAllowedSocketOrigin(req({ origin: "https://novotrucotche.manus.space", host: "x" }))).toBe(true);
    expect(isAllowedSocketOrigin(req({ origin: "null", host: "x" }))).toBe(false);
  });
});

describe("rodada 3 (P2-041-04): configuração ausente ou inválida não reabre a regra do Host em produção", () => {
  const saved = process.env.NODE_ENV;
  afterEach(() => { process.env.NODE_ENV = saved; });
  const site = "https://novotrucotche.manus.space";
  const host = "novotrucotche.manus.space";
  // O pedido de um navegador no próprio site e o de um site estranho que forja o X-Forwarded-Host.
  const ownSite = req({ origin: site, host });
  const forged = req({ origin: "https://site-malicioso.example", host, "x-forwarded-host": "site-malicioso.example" });
  const cases: Array<[string, string | undefined]> = [
    ["ausente", undefined],
    ["vazia", ""],
    ["só espaços e vírgulas", " , ,"],
    ["inválida (texto solto, null, caminho, esquema errado)", "novotrucotche.manus.space, null, https://novotrucotche.manus.space/jogo, ws://novotrucotche.manus.space"],
  ];

  for (const [label, value] of cases) {
    it(`produção, lista ${label}: nenhum navegador entra, nem o do próprio site`, () => {
      process.env.NODE_ENV = "production";
      if (value === undefined) delete process.env.SOCKET_ALLOWED_ORIGINS; else process.env.SOCKET_ALLOWED_ORIGINS = value;
      expect(isAllowedSocketOrigin(ownSite)).toBe(false);
      expect(isAllowedSocketOrigin(forged)).toBe(false);
      // Cliente sem Origin (não é navegador) continua entrando.
      expect(isAllowedSocketOrigin(req({ host }))).toBe(true);
      const messages = socketOriginDiagnostics(readSocketOriginConfig(value), true);
      expect(messages.some(m => m.includes("nenhum navegador consegue abrir o socket"))).toBe(true);
    });
  }

  it("produção, lista parcialmente inválida: só as entradas válidas valem, as inválidas são apontadas", () => {
    process.env.NODE_ENV = "production";
    process.env.SOCKET_ALLOWED_ORIGINS = `lixo, ${site}, https://outro.example/caminho`;
    expect(isAllowedSocketOrigin(ownSite)).toBe(true);
    expect(isAllowedSocketOrigin(req({ origin: "https://outro.example", host: "outro.example" }))).toBe(false);
    expect(isAllowedSocketOrigin(forged)).toBe(false);
    const config = readSocketOriginConfig(process.env.SOCKET_ALLOWED_ORIGINS);
    expect([...config.origins]).toEqual([site]);
    expect(config.invalid).toEqual(["lixo", "https://outro.example/caminho"]);
    const messages = socketOriginDiagnostics(config, true);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("entradas inválidas");
  });

  it("produção, lista correta: o site entra, o estranho não, e não há diagnóstico", () => {
    process.env.NODE_ENV = "production";
    process.env.SOCKET_ALLOWED_ORIGINS = site;
    expect(isAllowedSocketOrigin(ownSite)).toBe(true);
    expect(isAllowedSocketOrigin(forged)).toBe(false);
    expect(socketOriginDiagnostics(readSocketOriginConfig(site), true)).toEqual([]);
  });

  it("desenvolvimento, sem lista: continua valendo a mesma origem do pedido (localhost)", () => {
    process.env.NODE_ENV = "development";
    delete process.env.SOCKET_ALLOWED_ORIGINS;
    expect(isAllowedSocketOrigin(req({ origin: "http://localhost:3000", host: "localhost:3000" }))).toBe(true);
    expect(isAllowedSocketOrigin(req({ origin: "https://site-malicioso.example", host: "localhost:3000" }))).toBe(false);
    expect(socketOriginDiagnostics(readSocketOriginConfig(undefined), false)).toEqual([]);
  });
});

describe("rodada 4 (P2-041-05): a lista é conferida no texto original, antes da normalização do leitor de URL", () => {
  const saved = process.env.NODE_ENV;
  afterEach(() => { process.env.NODE_ENV = saved; });

  // Cada uma destas entradas, sozinha na lista, tem de ser inválida: não pode virar https://example.com.
  const invalidEntries: Array<[string, string]> = [
    // os cinco casos do auditor
    ["caminho que volta (a/..)", "https://example.com/a/.."],
    ["ponto codificado (%2e)", "https://example.com/%2e"],
    ["consulta vazia", "https://example.com/?"],
    ["fragmento vazio", "https://example.com/#"],
    ["sem as barras (https:host)", "https:example.com"],
    // caminhos normalizados e codificados
    ["ponto codificado maiúsculo com barra", "https://example.com/%2E/"],
    ["ponto", "https://example.com/."],
    ["ponto e barra", "https://example.com/./"],
    ["barra codificada", "https://example.com/%2f"],
    ["caminho", "https://example.com/jogo"],
    // consultas e fragmentos
    ["consulta vazia sem barra", "https://example.com?"],
    ["fragmento vazio sem barra", "https://example.com#"],
    ["consulta", "https://example.com/?x=1"],
    ["fragmento", "https://example.com/#x"],
    // credenciais
    ["usuário e senha", "https://user:senha@example.com"],
    ["só usuário", "https://user@example.com"],
    ["arroba vazio", "https://@example.com"],
    // barras excedentes e invertidas
    ["duas barras no fim", "https://example.com//"],
    ["três barras no começo", "https:///example.com"],
    ["uma barra só", "https:/example.com"],
    ["barra invertida no fim", "https://example.com\\"],
    ["barras invertidas no começo", "https:\\\\example.com"],
    // esquemas inválidos
    ["ws", "ws://example.com"],
    ["wss", "wss://example.com"],
    ["ftp", "ftp://example.com"],
    ["javascript", "javascript:alert(1)"],
    ["file", "file:///tmp"],
    ["null", "null"],
    ["sem esquema", "example.com"],
    ["esquema com espaço", "https ://example.com"],
    // espaços e caracteres de controle
    ["espaço no meio", "https://exa mple.com"],
    ["tabulação no fim", "https://example.com\t"],
    ["quebra de linha no fim", "https://example.com\n"],
    ["caractere nulo", "https://example.com\u0000"],
    ["DEL", "https://example.com\u007f"],
    // hosts e portas fora da forma
    ["IPv4 abreviado (vira 127.0.0.1)", "https://127.1"],
    ["IPv4 em hexadecimal", "https://0x7f.0.0.1"],
    ["IPv4 octal", "https://0177.0.0.1"],
    ["IPv4 fora da faixa", "https://256.0.0.1"],
    ["domínio terminado em ponto", "https://example.com."],
    ["rótulo começando com hífen", "https://-example.com"],
    ["domínio não ASCII (use punycode)", "https://exämple.com"],
    ["IPv6 sem colchetes", "https://::1"],
    ["IPv6 inválido", "https://[::g]"],
    ["porta zero", "https://example.com:0"],
    ["porta acima de 65535", "https://example.com:65536"],
    ["porta com zero à esquerda", "https://example.com:0443"],
    ["dois-pontos sem porta", "https://example.com:"],
  ];

  for (const [label, entry] of invalidEntries) {
    it(`inválida: ${label} (${JSON.stringify(entry)})`, () => {
      const config = readSocketOriginConfig(entry);
      expect([...config.origins]).toEqual([]);
      expect(config.invalid).toEqual([entry]);
      expect(config.reasons[entry]).toBeTruthy();
      // Em produção, sozinha na lista: nenhum navegador entra, e o arranque diz por quê. (Uma variável de
      // ambiente não guarda o caractere nulo: o Node corta o texto nele. Esse caso só pode chegar pela leitura.)
      process.env.NODE_ENV = "production";
      if (!entry.includes("\u0000")) {
        process.env.SOCKET_ALLOWED_ORIGINS = entry;
        expect(isAllowedSocketOrigin(req({ origin: "https://example.com", host: "example.com" }))).toBe(false);
      }
      const messages = socketOriginDiagnostics(config, true);
      expect(messages.some(m => m.includes("entradas inválidas") && m.includes(JSON.stringify(entry)))).toBe(true);
      expect(messages.some(m => m.includes("nenhum navegador consegue abrir o socket"))).toBe(true);
    });
  }

  // Origens legítimas que continuam valendo, e a origem que cada uma representa.
  const validEntries: Array<[string, string]> = [
    ["https://example.com", "https://example.com"],
    ["https://example.com/", "https://example.com"],
    ["HTTPS://Example.COM", "https://example.com"],
    ["https://sub.dominio-com-hifen.example.com", "https://sub.dominio-com-hifen.example.com"],
    ["https://xn--exmple-cua.com", "https://xn--exmple-cua.com"],
    ["http://localhost:3000", "http://localhost:3000"],
    ["https://example.com:8443", "https://example.com:8443"],
    ["https://example.com:65535", "https://example.com:65535"],
    ["https://example.com:443", "https://example.com"],
    ["http://example.com:80/", "http://example.com"],
    ["https://127.0.0.1", "https://127.0.0.1"],
    ["https://10.0.0.7:8443", "https://10.0.0.7:8443"],
    ["https://[::1]", "https://[::1]"],
    ["https://[::1]:8443/", "https://[::1]:8443"],
    ["https://[2001:db8::1]", "https://[2001:db8::1]"],
    ["https://[2001:DB8:0:0:0:0:0:1]", "https://[2001:db8::1]"],
    ["http://[::ffff:127.0.0.1]:3000", "http://[::ffff:7f00:1]:3000"],
  ];
  for (const [entry, origin] of validEntries) {
    it(`válida: ${entry} → ${origin}`, () => {
      const config = readSocketOriginConfig(entry);
      expect([...config.origins]).toEqual([origin]);
      expect(config.invalid).toEqual([]);
      process.env.NODE_ENV = "production";
      process.env.SOCKET_ALLOWED_ORIGINS = entry;
      expect(isAllowedSocketOrigin(req({ origin, host: "qualquer" }))).toBe(true);
      expect(socketOriginDiagnostics(config, true)).toEqual([]);
    });
  }

  it("porta explícita diferente da padrão não se confunde com a padrão", () => {
    process.env.NODE_ENV = "production";
    process.env.SOCKET_ALLOWED_ORIGINS = "https://example.com:8443";
    expect(isAllowedSocketOrigin(req({ origin: "https://example.com:8443", host: "x" }))).toBe(true);
    expect(isAllowedSocketOrigin(req({ origin: "https://example.com", host: "x" }))).toBe(false);
  });

  it("produção, lista parcialmente inválida com os casos do auditor: só a entrada pura vale", () => {
    process.env.NODE_ENV = "production";
    const value = "https://a.example/a/.., https://a.example/%2e, https://a.example/?, https://a.example/#, https:a.example, https://novotrucotche.manus.space";
    process.env.SOCKET_ALLOWED_ORIGINS = value;
    const config = readSocketOriginConfig(value);
    expect([...config.origins]).toEqual(["https://novotrucotche.manus.space"]);
    expect(config.invalid).toHaveLength(5);
    expect(isAllowedSocketOrigin(req({ origin: "https://a.example", host: "a.example" }))).toBe(false);
    expect(isAllowedSocketOrigin(req({ origin: "https://novotrucotche.manus.space", host: "x" }))).toBe(true);
    const messages = socketOriginDiagnostics(config, true);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("entradas inválidas");
  });

  it("produção, lista inteiramente com os casos do auditor: nenhum navegador entra, nem com Host e X-Forwarded-Host forjados", () => {
    process.env.NODE_ENV = "production";
    const value = "https://example.com/a/.., https://example.com/%2e, https://example.com/?, https://example.com/#, https:example.com";
    process.env.SOCKET_ALLOWED_ORIGINS = value;
    expect(readSocketOriginConfig(value).origins.size).toBe(0);
    expect(isAllowedSocketOrigin(req({ origin: "https://example.com", host: "example.com" }))).toBe(false);
    expect(isAllowedSocketOrigin(req({ origin: "https://example.com", host: "example.com", "x-forwarded-host": "example.com" }))).toBe(false);
    expect(isAllowedSocketOrigin(req({ origin: "https://site-malicioso.example", host: "example.com", "x-forwarded-host": "site-malicioso.example" }))).toBe(false);
    expect(socketOriginDiagnostics(readSocketOriginConfig(value), true).some(m => m.includes("não tem nenhuma origem válida"))).toBe(true);
  });

  it("com lista válida, Host e X-Forwarded-Host forjados continuam sem efeito", () => {
    process.env.NODE_ENV = "production";
    process.env.SOCKET_ALLOWED_ORIGINS = "https://novotrucotche.manus.space";
    expect(isAllowedSocketOrigin(req({ origin: "https://site-malicioso.example", host: "site-malicioso.example", "x-forwarded-host": "site-malicioso.example" }))).toBe(false);
    expect(isAllowedSocketOrigin(req({ origin: "https://site-malicioso.example", host: "novotrucotche.manus.space", "x-forwarded-host": "novotrucotche.manus.space" }))).toBe(false);
  });
});

describe("rodada 4 (P3-041-06): pedido sem Origin", () => {
  const saved = process.env.NODE_ENV;
  afterEach(() => { process.env.NODE_ENV = saved; });
  const host = "novotrucotche.manus.space";
  const noOrigin = (site?: string) => req(site === undefined ? { host } : { host, "sec-fetch-site": site });

  it("produção com lista válida: navegador de mesma origem entra; de outro site, do mesmo site-pai ou digitado não", () => {
    process.env.NODE_ENV = "production";
    process.env.SOCKET_ALLOWED_ORIGINS = `https://${host}`;
    // Rodada 5 (P2-041-07): o same-origin só entra quando a origem efetiva do pedido está na lista; aqui o
    // pedido chega por TLS direto no servidor (https) com o Host do site.
    expect(isAllowedSocketOrigin({ headers: { host, "sec-fetch-site": "same-origin" }, socket: { encrypted: true } } as never)).toBe(true);
    expect(isAllowedSocketOrigin(noOrigin("cross-site"))).toBe(false);
    expect(isAllowedSocketOrigin(noOrigin("same-site"))).toBe(false);
    expect(isAllowedSocketOrigin(noOrigin("none"))).toBe(false);
    expect(isAllowedSocketOrigin(noOrigin("same-origin, cross-site"))).toBe(false);
    expect(isAllowedSocketOrigin(noOrigin("SAME-ORIGIN"))).toBe(false);
    expect(isAllowedSocketOrigin(req({ host, "sec-fetch-site": ["same-origin", "same-origin"] as never }))).toBe(false);
    // Host e X-Forwarded-Host forjados não mudam nada.
    expect(isAllowedSocketOrigin(req({ host: "site-malicioso.example", "x-forwarded-host": host, "sec-fetch-site": "cross-site" }))).toBe(false);
  });

  for (const [label, value] of [["ausente", undefined], ["vazia", ""], ["inválida", "https://example.com/a/.., null"]] as const) {
    it(`produção com lista ${label}: nem o navegador de mesma origem entra`, () => {
      process.env.NODE_ENV = "production";
      if (value === undefined) delete process.env.SOCKET_ALLOWED_ORIGINS; else process.env.SOCKET_ALLOWED_ORIGINS = value;
      expect(isAllowedSocketOrigin(noOrigin("same-origin"))).toBe(false);
      expect(isAllowedSocketOrigin(noOrigin("cross-site"))).toBe(false);
      expect(isAllowedSocketOrigin(req({ host, "x-forwarded-host": host, "sec-fetch-site": "same-origin" }))).toBe(false);
    });
  }

  it("cliente sem Origin e sem Sec-Fetch-Site (não é navegador): entra em qualquer configuração, como antes", () => {
    for (const env of ["production", "development"]) {
      process.env.NODE_ENV = env;
      for (const value of [undefined, "", "lixo", `https://${host}`]) {
        if (value === undefined) delete process.env.SOCKET_ALLOWED_ORIGINS; else process.env.SOCKET_ALLOWED_ORIGINS = value;
        expect(isAllowedSocketOrigin(noOrigin()), `${env} ${value}`).toBe(true);
      }
    }
  });

  it("desenvolvimento sem lista: mesma origem entra, outro site não", () => {
    process.env.NODE_ENV = "development";
    delete process.env.SOCKET_ALLOWED_ORIGINS;
    expect(isAllowedSocketOrigin(noOrigin("same-origin"))).toBe(true);
    expect(isAllowedSocketOrigin(noOrigin("cross-site"))).toBe(false);
  });
});

describe("rodada 5 (P2-041-07): sem Origin, same-origin só entra se a origem pública efetiva está na lista", () => {
  const saved = { NODE_ENV: process.env.NODE_ENV, TRUST: process.env.SOCKET_TRUST_FORWARDED_HEADERS };
  afterEach(() => {
    process.env.NODE_ENV = saved.NODE_ENV;
    if (saved.TRUST === undefined) delete process.env.SOCKET_TRUST_FORWARDED_HEADERS; else process.env.SOCKET_TRUST_FORWARDED_HEADERS = saved.TRUST;
  });
  const site = "novotrucotche.manus.space";
  /** Navegador sem Origin, mesma origem; tls: o pedido chegou por TLS direto no servidor. */
  const browser = (headers: Record<string, string>, tls = false) =>
    ({ headers: { "sec-fetch-site": "same-origin", ...headers }, socket: { encrypted: tls } }) as never;
  const prod = (list: string, trust?: string) => {
    process.env.NODE_ENV = "production";
    process.env.SOCKET_ALLOWED_ORIGINS = list;
    if (trust === undefined) delete process.env.SOCKET_TRUST_FORWARDED_HEADERS; else process.env.SOCKET_TRUST_FORWARDED_HEADERS = trust;
  };

  describe("sem proxy (padrão): vale o Host que o navegador escreveu e o TLS do próprio soquete", () => {
    it("origem pública autorizada: entra", () => {
      prod(`https://${site}`);
      expect(isAllowedSocketOrigin(browser({ host: site }, true))).toBe(true);
      expect(isAllowedSocketOrigin(browser({ host: `${site}:443` }, true))).toBe(true);
    });
    it("origem pública não autorizada, com lista válida (domínio alternativo, alias, endereço antigo): recusado", () => {
      prod(`https://${site}`);
      for (const alias of ["trucotche-antigo.manus.space", "alias.example", "10.0.0.7", "localhost"]) {
        expect(isAllowedSocketOrigin(browser({ host: alias }, true)), alias).toBe(false);
      }
    });
    it("lista válida referente a outro domínio: recusado", () => {
      prod("https://outro-dominio.example");
      expect(isAllowedSocketOrigin(browser({ host: site }, true))).toBe(false);
    });
    it("protocolo divergente (pedido sem TLS, lista https) e porta divergente: recusado", () => {
      prod(`https://${site}`);
      expect(isAllowedSocketOrigin(browser({ host: site }, false))).toBe(false);
      expect(isAllowedSocketOrigin(browser({ host: `${site}:8443` }, true))).toBe(false);
      prod(`http://${site}`);
      expect(isAllowedSocketOrigin(browser({ host: site }, true))).toBe(false);
      expect(isAllowedSocketOrigin(browser({ host: site }, false))).toBe(true);
    });
    it("cabeçalhos de encaminhamento não confiáveis são ignorados: X-Forwarded-Host/Proto não abrem a porta", () => {
      prod(`https://${site}`);
      expect(isAllowedSocketOrigin(browser({ host: "10.0.0.7:8080", "x-forwarded-host": site, "x-forwarded-proto": "https" }, false))).toBe(false);
      expect(isAllowedSocketOrigin(browser({ host: "alias.example", "x-forwarded-host": site, "x-forwarded-proto": "https" }, true))).toBe(false);
    });
    it("Host ausente, repetido ou que não é host: recusado", () => {
      prod(`https://${site}`);
      expect(isAllowedSocketOrigin(browser({}, true))).toBe(false);
      expect(isAllowedSocketOrigin(browser({ host: `${site}, alias.example` }, true))).toBe(false);
      expect(isAllowedSocketOrigin(browser({ host: `${site}/x` }, true))).toBe(false);
      expect(isAllowedSocketOrigin(browser({ host: `user@${site}` }, true))).toBe(false);
    });
  });

  describe("atrás de proxy confiável (SOCKET_TRUST_FORWARDED_HEADERS=1): valem X-Forwarded-Host e X-Forwarded-Proto", () => {
    it("origem pública autorizada: entra (o Host interno não conta)", () => {
      prod(`https://${site}`, "1");
      expect(isAllowedSocketOrigin(browser({ host: "10.0.0.7:8080", "x-forwarded-host": site, "x-forwarded-proto": "https" }))).toBe(true);
      prod(`https://${site}`, "true");
      expect(isAllowedSocketOrigin(browser({ host: "10.0.0.7:8080", "x-forwarded-host": site, "x-forwarded-proto": "HTTPS" }))).toBe(true);
    });
    it("domínio alternativo, outro domínio na lista, protocolo e porta divergentes: recusado", () => {
      prod(`https://${site}`, "1");
      expect(isAllowedSocketOrigin(browser({ host: site, "x-forwarded-host": "alias.example", "x-forwarded-proto": "https" }))).toBe(false);
      expect(isAllowedSocketOrigin(browser({ "x-forwarded-host": site, "x-forwarded-proto": "http" }))).toBe(false);
      expect(isAllowedSocketOrigin(browser({ "x-forwarded-host": `${site}:8443`, "x-forwarded-proto": "https" }))).toBe(false);
      prod("https://outro-dominio.example", "1");
      expect(isAllowedSocketOrigin(browser({ "x-forwarded-host": site, "x-forwarded-proto": "https" }))).toBe(false);
    });
    it("valor acrescentado pelo cliente (lista), cabeçalho faltando ou protocolo estranho: recusado", () => {
      prod(`https://${site}`, "1");
      expect(isAllowedSocketOrigin(browser({ "x-forwarded-host": `${site}, alias.example`, "x-forwarded-proto": "https" }))).toBe(false);
      expect(isAllowedSocketOrigin(browser({ "x-forwarded-host": `alias.example, ${site}`, "x-forwarded-proto": "https" }))).toBe(false);
      expect(isAllowedSocketOrigin(browser({ "x-forwarded-host": site, "x-forwarded-proto": "https, http" }))).toBe(false);
      expect(isAllowedSocketOrigin(browser({ "x-forwarded-host": site }))).toBe(false);
      expect(isAllowedSocketOrigin(browser({ "x-forwarded-proto": "https", host: site }, true))).toBe(false);
      expect(isAllowedSocketOrigin(browser({ "x-forwarded-host": site, "x-forwarded-proto": "ws" }))).toBe(false);
    });
    it("outros valores da variável não ligam a confiança", () => {
      for (const value of ["0", "false", "sim", "yes", ""]) {
        prod(`https://${site}`, value);
        expect(isAllowedSocketOrigin(browser({ host: "10.0.0.7", "x-forwarded-host": site, "x-forwarded-proto": "https" })), value).toBe(false);
      }
    });
  });

  it("o resto da política não muda: Origin presente segue a lista; sem Origin e sem Sec-Fetch-Site entra; outro Sec-Fetch-Site é recusado", () => {
    prod(`https://${site}`, "1");
    expect(isAllowedSocketOrigin(req({ origin: `https://${site}`, host: "10.0.0.7" }))).toBe(true);
    expect(isAllowedSocketOrigin(req({ origin: "https://alias.example", host: "10.0.0.7", "x-forwarded-host": "alias.example", "x-forwarded-proto": "https" }))).toBe(false);
    expect(isAllowedSocketOrigin(req({ host: "10.0.0.7" }))).toBe(true);
    expect(isAllowedSocketOrigin(req({ host: "10.0.0.7", "sec-fetch-site": "cross-site", "x-forwarded-host": site, "x-forwarded-proto": "https" }))).toBe(false);
  });

  it("desenvolvimento sem lista: same-origin continua entrando", () => {
    process.env.NODE_ENV = "development";
    delete process.env.SOCKET_ALLOWED_ORIGINS;
    delete process.env.SOCKET_TRUST_FORWARDED_HEADERS;
    expect(isAllowedSocketOrigin(browser({ host: "localhost:3000" }))).toBe(true);
  });
});

describe("fechamento (P3-041-08): cabeçalho repetido no pedido bruto, que o Node normaliza em req.headers", () => {
  const saved = { NODE_ENV: process.env.NODE_ENV, LIST: process.env.SOCKET_ALLOWED_ORIGINS, TRUST: process.env.SOCKET_TRUST_FORWARDED_HEADERS };
  afterEach(() => {
    process.env.NODE_ENV = saved.NODE_ENV;
    if (saved.LIST === undefined) delete process.env.SOCKET_ALLOWED_ORIGINS; else process.env.SOCKET_ALLOWED_ORIGINS = saved.LIST;
    if (saved.TRUST === undefined) delete process.env.SOCKET_TRUST_FORWARDED_HEADERS; else process.env.SOCKET_TRUST_FORWARDED_HEADERS = saved.TRUST;
  });
  const site = "novotrucotche.manus.space";
  /**
   * Monta o pedido como o Node monta a partir das linhas do fio: req.headers guarda só o primeiro Host e junta
   * as outras repetições com ", "; rawHeaders e headersDistinct guardam tudo.
   */
  function wire(lines: Array<[string, string]>, tls = true) {
    const headers: Record<string, string> = {};
    const headersDistinct: Record<string, string[]> = {};
    for (const [name, value] of lines) {
      const key = name.toLowerCase();
      (headersDistinct[key] ??= []).push(value);
      if (key === "host") headers[key] ??= value;
      else headers[key] = headers[key] === undefined ? value : `${headers[key]}, ${value}`;
    }
    return { headers, rawHeaders: lines.flat(), headersDistinct, socket: { encrypted: tls } } as never;
  }
  const prod = (list: string, trust?: string) => {
    process.env.NODE_ENV = "production";
    process.env.SOCKET_ALLOWED_ORIGINS = list;
    if (trust === undefined) delete process.env.SOCKET_TRUST_FORWARDED_HEADERS; else process.env.SOCKET_TRUST_FORWARDED_HEADERS = trust;
  };
  const same: [string, string] = ["Sec-Fetch-Site", "same-origin"];

  it("conta as linhas pelo rawHeaders, sem diferenciar maiúsculas; na falta, headersDistinct; na falta, req.headers", () => {
    const req = wire([["Host", site], ["host", "alias.example"], same]);
    expect(headerOccurrences(req, "host")).toBe(2);
    expect(headerOccurrences(req, "Sec-Fetch-Site")).toBe(1);
    expect(headerOccurrences({ headers: { host: site }, headersDistinct: { host: [site, "alias.example"] } } as never, "host")).toBe(2);
    expect(headerOccurrences({ headers: { host: site } } as never, "host")).toBe(1);
    expect(headerOccurrences({ headers: {} } as never, "host")).toBe(0);
  });

  it("sem proxy: um Host só, autorizado, entra (controle)", () => {
    prod(`https://${site}`);
    expect(isAllowedSocketOrigin(wire([["Host", site], same]))).toBe(true);
  });

  it("sem proxy: dois Host, o autorizado primeiro, recusam (req.headers.host mostraria só o autorizado)", () => {
    prod(`https://${site}`);
    const req = wire([["Host", site], ["Host", "alias.example"], same]);
    expect((req as { headers: Record<string, string> }).headers.host).toBe(site);
    expect(isAllowedSocketOrigin(req)).toBe(false);
  });

  it("sem proxy: dois Host iguais e autorizados também recusam; o alternativo primeiro recusa", () => {
    prod(`https://${site}`);
    expect(isAllowedSocketOrigin(wire([["Host", site], ["Host", site], same]))).toBe(false);
    expect(isAllowedSocketOrigin(wire([["Host", "alias.example"], ["Host", site], same]))).toBe(false);
  });

  it("Sec-Fetch-Site em duas linhas recusa, mesmo com os dois valores same-origin", () => {
    prod(`https://${site}`);
    expect(isAllowedSocketOrigin(wire([["Host", site], same, same]))).toBe(false);
  });

  it("proxy confiável: um X-Forwarded-Host e um X-Forwarded-Proto entram; qualquer um repetido recusa", () => {
    prod(`https://${site}`, "1");
    const base: Array<[string, string]> = [["Host", "10.0.0.7"], same];
    expect(isAllowedSocketOrigin(wire([...base, ["X-Forwarded-Host", site], ["X-Forwarded-Proto", "https"]], false))).toBe(true);
    expect(isAllowedSocketOrigin(wire([...base, ["X-Forwarded-Host", site], ["X-Forwarded-Host", site], ["X-Forwarded-Proto", "https"]], false))).toBe(false);
    expect(isAllowedSocketOrigin(wire([...base, ["X-Forwarded-Host", site], ["X-Forwarded-Host", "alias.example"], ["X-Forwarded-Proto", "https"]], false))).toBe(false);
    expect(isAllowedSocketOrigin(wire([...base, ["X-Forwarded-Host", site], ["X-Forwarded-Proto", "https"], ["X-Forwarded-Proto", "https"]], false))).toBe(false);
    // Com a confiança ligada, o Host não conta: repetido não muda a decisão.
    expect(isAllowedSocketOrigin(wire([["Host", "10.0.0.7"], ["Host", "10.0.0.8"], same, ["X-Forwarded-Host", site], ["X-Forwarded-Proto", "https"]], false))).toBe(true);
  });

  it("o resto não muda: Origin presente segue a lista; cliente sem Origin e sem Sec-Fetch-Site entra", () => {
    prod(`https://${site}`);
    expect(isAllowedSocketOrigin(wire([["Host", site], ["Host", "alias.example"], ["Origin", `https://${site}`]]))).toBe(true);
    expect(isAllowedSocketOrigin(wire([["Host", site], ["Host", "alias.example"]]))).toBe(true);
  });
});
