import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";

// PR #74: todo compartilhamento aponta para o domínio oficial, mesmo com o jogo
// aberto pelo endereço da Manus. Os testes executam as funções REAIS do runtime.
const OFICIAL = "https://www.trucomeugalo.com.br";
const MANUS_ORIGIN = "https://novotrucotche.manus.space";
const runtime = readFileSync(resolve(process.cwd(), "client/public/game-runtime.js"), "utf8");

/** Fonte de uma função de topo, do `function nome(` até a chave que a fecha. */
function extractFunction(name: string): string {
  const start = runtime.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`Função ${name} não encontrada no runtime`);
  const open = runtime.indexOf("{", runtime.indexOf(")", start));
  let depth = 0;
  for (let i = open; i < runtime.length; i += 1) {
    const ch = runtime[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return runtime.slice(start, i + 1);
    }
  }
  throw new Error(`Função ${name} sem fechamento`);
}

const constLine = runtime.split("\n").find((l) => l.startsWith("var SHARE_PUBLIC_URL"));
if (!constLine) throw new Error("SHARE_PUBLIC_URL não encontrada no runtime");

type Opts = { nativeShare?: boolean; clipboard?: boolean };

function makeSandbox(opts: Opts = {}) {
  const share = vi.fn(() => Promise.resolve());
  const writeText = vi.fn(() => Promise.resolve());
  const open = vi.fn();
  const copyText = vi.fn();
  const sandbox: Record<string, unknown> = {
    sioRoom: "AB12",
    document: { getElementById: vi.fn(() => ({ textContent: "AB12" })) },
    navigator: {
      ...(opts.nativeShare === false ? {} : { share }),
      ...(opts.clipboard === false ? {} : { clipboard: { writeText } }),
    },
    location: { origin: MANUS_ORIGIN, href: `${MANUS_ORIGIN}/` },
    toast: vi.fn(),
    prompt: vi.fn(),
    SFX: { click: vi.fn() },
    copyText,
    TT_G: { score: { hu: 12, ai: 7 }, target: 12, char: { name: "Gauchão" } },
    TT_P: { lv: 3, wins: 9 },
  };
  sandbox.window = { location: sandbox.location, open };
  sandbox.open = open;
  vm.runInNewContext(
    [
      constLine,
      extractFunction("shareRoomGeneric"),
      extractFunction("shareRoomWhatsApp"),
      extractFunction("shareResult"),
      "globalThis.__fn = { shareRoomGeneric, shareRoomWhatsApp, shareResult };",
    ].join("\n"),
    sandbox,
  );
  return { sandbox, share, writeText, open, copyText, fn: sandbox.__fn as Record<string, () => void> };
}

describe("links de compartilhamento usam o domínio oficial (PR #74)", () => {
  it("o runtime inteiro continua com sintaxe válida (equivale a node --check)", () => {
    expect(() => new vm.Script(runtime, { filename: "game-runtime.js" })).not.toThrow();
  });

  it("a constante é exatamente o domínio oficial", () => {
    expect(constLine).toBe(`var SHARE_PUBLIC_URL = '${OFICIAL}';`);
  });

  it("WhatsApp: a mensagem decodificada traz o domínio oficial, o código e nada da Manus", () => {
    const { fn, open } = makeSandbox();
    fn.shareRoomWhatsApp();
    expect(open).toHaveBeenCalledTimes(1);
    const [waUrl] = open.mock.calls[0] as unknown as [string];
    expect(waUrl.startsWith("https://wa.me/?text=")).toBe(true);
    const msg = decodeURIComponent(waUrl.slice("https://wa.me/?text=".length));
    expect(msg).toContain(`Entre pelo link: ${OFICIAL}`);
    expect(msg).toContain("*AB12*");
    expect(msg).not.toContain("manus.space");
  });

  it("compartilhamento nativo: campos text e url usam o domínio oficial", () => {
    const { fn, share } = makeSandbox();
    fn.shareRoomGeneric();
    expect(share).toHaveBeenCalledTimes(1);
    const [payload] = share.mock.calls[0] as unknown as [{ text: string; url: string }];
    expect(payload.url).toBe(OFICIAL);
    expect(payload.text).toContain(OFICIAL);
    expect(payload.text).toContain("AB12");
    expect(JSON.stringify(payload)).not.toContain("manus.space");
  });

  it("sem compartilhamento nativo: o texto copiado para a área de transferência usa o domínio oficial", () => {
    const { fn, writeText } = makeSandbox({ nativeShare: false });
    fn.shareRoomGeneric();
    expect(writeText).toHaveBeenCalledTimes(1);
    const [copied] = writeText.mock.calls[0] as unknown as [string];
    expect(copied).toContain(OFICIAL);
    expect(copied).not.toContain("manus.space");
  });

  it("sem nativo e sem área de transferência: o texto mostrado para copiar usa o domínio oficial", () => {
    const { fn, sandbox } = makeSandbox({ nativeShare: false, clipboard: false });
    fn.shareRoomGeneric();
    const prompt = sandbox.prompt as ReturnType<typeof vi.fn>;
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(String(prompt.mock.calls[0][1])).toContain(OFICIAL);
    expect(String(prompt.mock.calls[0][1])).not.toContain("manus.space");
  });

  it.each([
    ["vitória", { hu: 12, ai: 7 }, "Ganhei"],
    ["derrota", { hu: 5, ai: 12 }, "Perdi"],
  ])("resultado contra a máquina (%s): mensagem termina com o domínio oficial", (_nome, score, palavra) => {
    const { fn, sandbox, share } = makeSandbox();
    (sandbox.TT_G as { score: unknown }).score = score;
    fn.shareResult();
    expect(share).toHaveBeenCalledTimes(1);
    const [payload] = share.mock.calls[0] as unknown as [{ text: string }];
    expect(payload.text.startsWith(`${palavra} no Truco Meu Galo!`)).toBe(true);
    expect(payload.text.endsWith(OFICIAL)).toBe(true);
    expect(payload.text).not.toContain("manus.space");
  });

  it("resultado sem compartilhamento nativo: o texto copiado também traz o domínio oficial", () => {
    const { fn, copyText } = makeSandbox({ nativeShare: false });
    fn.shareResult();
    expect(copyText).toHaveBeenCalledTimes(1);
    expect(String(copyText.mock.calls[0][0])).toContain(OFICIAL);
  });

  it("as três funções não leem mais a origem da página; login, Socket.IO e cartas seguem na origem", () => {
    for (const nome of ["shareRoomGeneric", "shareRoomWhatsApp", "shareResult"]) {
      expect(extractFunction(nome)).not.toMatch(/location\.origin/);
    }
    expect(runtime).toContain("trpcMutation('auth.startGoogleLink', { origin: window.location.origin })");
    expect(runtime).toContain("trpcQuery('auth.loginUrl', { origin: window.location.origin })");
    expect(runtime).toContain("_ioFn(window.location.origin, { path: '/api/socketio'");
  });
});
