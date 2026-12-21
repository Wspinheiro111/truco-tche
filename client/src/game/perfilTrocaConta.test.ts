import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";

/**
 * P2-89-R4-01 e P3-89-R4-01: troca de conta na MESMA aba (o evento storage não dispara nela) e falha tardia do perfil.
 * Roda as funções reais do runtime: a saveLocalUser interna (login, saída, sessão), a exposta em window e o perfil.
 */
const runtime = readFileSync(path.resolve(process.cwd(), "client/public/game-runtime.js"), "utf8");
function slice(from: string, to: string) {
  const a = runtime.indexOf(from);
  const b = runtime.indexOf(to, a);
  if (a < 0 || b < 0) throw new Error(`trecho não encontrado: ${from}`);
  return runtime.slice(a, b);
}
const PROFILE = slice("let _profileReq = 0;", "/** Cidades do IBGE por UF");
const INTERNAL = slice("  function saveLocalUser(u) {", "  function readNewPassword(");
const EXPOSED = slice("  window.saveLocalUser = function(u, origem) {", "\n})();\n\n// ─── BLOCK 5");

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void };
const A = { id: 1, name: "Jogador A" };
const B = { id: 2, name: "Jogador B" };
const dash = (u: { id: number; name: string }) => ({
  profile: { ...u, city: "Pelotas", state: "RS" },
  stats: { wins: 0, total: 0, winRate: 0, losses: 0, onlineMatches: 0 },
});

function page(user: typeof A | null) {
  const pending: Pending[] = [];
  const body = { innerHTML: "" };
  let overlay: { remove: () => void } | null = null;
  let onProfile = true;
  const checked = vi.fn(), local = vi.fn(), voiceStop = vi.fn();
  const ctx = vm.createContext({
    window: { localUser: user },
    document: {
      body: { contains: () => false },
      getElementById: (id: string) =>
        id === "profile-body" ? body
        : id === "profile-scr" ? { classList: { contains: () => onProfile } }
        : id === "profile-edit-overlay" ? overlay : null,
    },
    localStorage: { setItem: vi.fn(), removeItem: vi.fn() },
    console: { error: vi.fn() },
    trpcQuery: () => new Promise((resolve, reject) => pending.push({ resolve, reject })),
    escapeProfileText: String, formatProfileDate: String, renderProfileMatch: String, charAvatarHTML: String,
    cpuSaveSessionChecked: checked, cpuSaveSessionLocal: local, fxVoiceStop: voiceStop,
    updateHomeCTA: () => {}, updateLoggedScreen: () => {},
  });
  vm.runInContext(`${PROFILE}\nvar localUser = window.localUser;\n${INTERNAL}\n${EXPOSED}`, ctx);
  const run = <T,>(code: string) => vm.runInContext(code, ctx) as T;
  const flush = () => new Promise(resolve => setImmediate(resolve));
  return {
    run, flush, pending, body, checked, local, voiceStop,
    save: (u: unknown) => run(`saveLocalUser(${JSON.stringify(u)})`), // a interna: login, cadastro, saída, sessão
    openEditor: () => { overlay = { remove: () => { overlay = null; } }; },
    editorOpen: () => overlay !== null,
    leaveProfile: () => { onProfile = false; },
    async load(u: typeof A) { run("renderProfile()"); pending[pending.length - 1].resolve(dash(u)); await flush(); },
  };
}

describe("PR 89: perfil na troca de conta na mesma aba", () => {
  it("P2-89-R4-01: saída de A sem novo login: editor fecha, perfil sai da memória e da tela", async () => {
    const p = page(A);
    await p.load(A);
    expect(p.body.innerHTML).toContain("Jogador A");
    p.openEditor();
    p.save(null);
    expect(p.editorOpen()).toBe(false);
    expect(p.run("window._profileData")).toBeNull();
    expect(p.body.innerHTML).toBe("");
    expect(p.checked).toHaveBeenLastCalledWith(null); // saída confirmada pelo servidor, não aviso de outra aba
    expect(p.local).not.toHaveBeenCalled();
    expect(p.voiceStop).toHaveBeenCalledTimes(1);
  });

  it("P2-89-R4-01: saída de A e login de B: a tela aberta passa a ser a de B", async () => {
    const p = page(A);
    await p.load(A);
    p.save(null);
    p.save(B);
    expect(p.body.innerHTML).not.toContain("Jogador A");
    p.pending[p.pending.length - 1].resolve(dash(B));
    await p.flush();
    expect(p.body.innerHTML).toContain("Jogador B");
    expect(p.run("window._profileData.id")).toBe(2);
    expect(p.checked).toHaveBeenLastCalledWith("2");
  });

  it("P2-89-R4-01: resposta de A que chega depois da saída não volta para a tela", async () => {
    const p = page(A);
    p.run("renderProfile()");
    p.save(null);
    p.pending[0].resolve(dash(A));
    await p.flush();
    expect(p.body.innerHTML).toBe("");
    expect(p.run("window._profileData")).toBeNull();
  });

  it("P2-89-R4-01: fora da tela de perfil a troca limpa a memória e não consulta o servidor", async () => {
    const p = page(A);
    await p.load(A);
    p.leaveProfile();
    p.save(B);
    expect(p.run("window._profileData")).toBeNull();
    expect(p.pending).toHaveLength(1);
  });

  it("mesma conta (sessão conferida, e-mail confirmado): nada é fechado, limpo nem cortado", async () => {
    const p = page(A);
    await p.load(A);
    p.openEditor();
    p.save({ ...A, emailVerified: true });
    expect(p.editorOpen()).toBe(true);
    expect(p.run("window._profileData.id")).toBe(1);
    expect(p.body.innerHTML).toContain("Jogador A");
    expect(p.voiceStop).not.toHaveBeenCalled();
    expect(p.pending).toHaveLength(1);
  });

  it("aviso de outra aba continua sem valer como conta confirmada pelo servidor", async () => {
    const p = page(A);
    await p.load(A);
    p.run(`window.saveLocalUser(${JSON.stringify(B)}, 'outra-aba')`);
    expect(p.local).toHaveBeenCalledWith("2");
    expect(p.checked).not.toHaveBeenCalled();
    expect(p.run("window._profileData")).toBeNull();
  });

  it("P3-89-R4-01: falha tardia do pedido de A não apaga o perfil de B; a falha do pedido atual aparece", async () => {
    const p = page(A);
    p.run("renderProfile()");
    p.save(B);
    // sem depender de quem redesenha: o perfil de B é carregado depois da troca
    p.run("renderProfile()");
    p.pending[p.pending.length - 1].resolve(dash(B));
    await p.flush();
    p.pending[0].reject(new Error("tarde demais"));
    await p.flush();
    expect(p.body.innerHTML).toContain("Jogador B");
    expect(p.body.innerHTML).not.toContain("Não foi possível carregar o perfil");
    p.run("renderProfile()");
    p.pending[p.pending.length - 1].reject(new Error("sem rede"));
    await p.flush();
    expect(p.body.innerHTML).toContain("Não foi possível carregar o perfil");
  });
});
