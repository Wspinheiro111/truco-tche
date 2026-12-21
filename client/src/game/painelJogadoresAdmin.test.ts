// Painel de jogadores do administrador (PR #85, rodada 2): o que a tela guarda e mostra.
// Roda o bloco de verdade de client/public/game-runtime.js (entre os marcadores PAINEL-JOGADORES) com uma tela de mentira:
// - erro ou recusa limpa o painel e mostra a indisponibilidade, nunca "Nenhum inativo" nem zeros;
// - troca de conta, saída ou sessão revogada apaga a lista e descarta resposta que ainda estava a caminho;
// - consulta nova invalida a anterior; a data da última atividade sai em Brasília.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

const runtime = readFileSync(resolve(process.cwd(), "client/public/game-runtime.js"), "utf8");
const bloco = runtime.slice(runtime.indexOf("// PAINEL-JOGADORES:INICIO"), runtime.indexOf("// PAINEL-JOGADORES:FIM"));

const IDS = ["po-total", "po-active", "po-inactive", "po-never", "po-day", "po-week", "po-fortnight", "po-month", "po-weekly", "po-monthly", "po-peak", "po-inactive-list", "po-status"];

function painel() {
  const els: Record<string, { textContent: string; innerHTML: string }> = {};
  for (const id of IDS) els[id] = { textContent: "", innerHTML: "" };
  const pendentes: Array<{ resolve: (v: unknown) => void; reject: (e: unknown) => void }> = [];
  const ctx: Record<string, unknown> = {
    document: { getElementById: (id: string) => els[id] ?? null },
    window: { localUser: { id: 1 } },
    escapeRoomText: (s: string) => String(s).replace(/</g, "&lt;"),
    trpcQuery: () => new Promise((resolve, reject) => pendentes.push({ resolve, reject })),
    Math, Number, String, Date, Promise,
  };
  vm.createContext(ctx);
  vm.runInContext(bloco, ctx);
  const run = <T,>(code: string) => vm.runInContext(code, ctx) as T;
  return { els, pendentes, ctx, run };
}

const resposta = (extra: Record<string, unknown> = {}) => ({
  inactiveAfterDays: 15,
  generatedAt: "2027-01-04T02:30:00.000Z",
  players: { total: 10, active: 7, inactive: 3, neverPlayed: 2 },
  periods: { day: 1, week: 5, fortnight: 8, month: 20 },
  weekly: [{ week: "2026-12-28", matches: 4, newPlayers: 1, partial: true }],
  monthly: [{ month: "2027-01", matches: 4, partial: true }],
  peakHours: [{ hour: 23, matches: 9 }],
  inactivePlayers: [{ id: 5, name: "Zé <b>", email: "ze@exemplo.test", lastActivity: "2027-01-01T02:30:00.000Z" }],
  inactiveListTruncated: false,
  ...extra,
});
const tick = () => new Promise(r => setTimeout(r, 0));

describe("painel de jogadores do admin: dados da tela", () => {
  it("mostra os números, a data de Brasília e o texto escapado", async () => {
    const p = painel();
    const done = p.run<Promise<void>>("loadPlayerOverview()");
    p.pendentes[0].resolve(resposta());
    await done;
    expect(p.els["po-inactive"].textContent).toBe("3");
    expect(p.els["po-weekly"].innerHTML).toContain("em andamento");
    expect(p.els["po-inactive-list"].innerHTML).toContain("Zé &lt;b>");
    expect(p.els["po-inactive-list"].innerHTML).toContain("31/12/2026"); // 02:30 UTC de 1º de janeiro ainda é 31/12 em Brasília
    expect(p.els["po-status"].textContent).toBe("");
  });

  it("data histórica usa o deslocamento fixo -03:00, não o horário de verão antigo de America/Sao_Paulo", async () => {
    const p = painel();
    // 01/12/2018 02:30 UTC: com horário de verão (-02:00) seria 01/12 00:30; no contrato fixo (-03:00) ainda é 30/11 23:30.
    const done = p.run<Promise<void>>("loadPlayerOverview()");
    p.pendentes[0].resolve(resposta({ inactivePlayers: [
      { id: 7, name: "Antigo", email: null, lastActivity: "2018-12-01T02:30:00.000Z" },
      { id: 8, name: "Meio-dia", email: null, lastActivity: "2018-12-01T15:00:00.000Z" },
    ] }));
    await done;
    expect(p.els["po-inactive-list"].innerHTML).toContain("30/11/2018");
    expect(p.els["po-inactive-list"].innerHTML).toContain("01/12/2018");
    expect(p.els["po-inactive-list"].innerHTML).not.toMatch(/01\/12\/2018[\s\S]*01\/12\/2018/);
  });

  it("falha na consulta limpa o painel e avisa, sem exibir 'Nenhum inativo' nem zeros", async () => {
    const p = painel();
    let done = p.run<Promise<void>>("loadPlayerOverview()");
    p.pendentes[0].resolve(resposta());
    await done;
    done = p.run<Promise<void>>("loadPlayerOverview()");
    p.pendentes[1].reject(new Error("FORBIDDEN"));
    await done;
    expect(p.els["po-status"].textContent).toBe("Não foi possível consultar os jogadores agora.");
    expect(p.els["po-inactive-list"].innerHTML).toBe("");
    expect(p.els["po-inactive-list"].innerHTML).not.toContain("Nenhum inativo");
    expect(p.els["po-total"].textContent).toBe("-");
    expect(p.els["po-weekly"].innerHTML).toBe("");
  });

  it("troca de conta apaga o que estava na tela", async () => {
    const p = painel();
    const done = p.run<Promise<void>>("loadPlayerOverview()");
    p.pendentes[0].resolve(resposta());
    await done;
    expect(p.els["po-inactive-list"].innerHTML).not.toBe("");
    p.run("window.localUser = { id: 2 }; onAdminPanelAccountChanged()");
    expect(p.els["po-inactive-list"].innerHTML).toBe("");
    expect(p.els["po-total"].textContent).toBe("-");
  });

  it("resposta da conta anterior, que chega depois da troca, é descartada", async () => {
    const p = painel();
    const done = p.run<Promise<void>>("loadPlayerOverview()");
    p.run("window.localUser = null; onAdminPanelAccountChanged()"); // saiu da conta com a consulta a caminho
    p.pendentes[0].resolve(resposta());
    await done;
    await tick();
    expect(p.els["po-inactive-list"].innerHTML).toBe("");
    expect(p.els["po-total"].textContent).toBe("-");
  });

  it("resposta velha não pisa na consulta nova, e erro velho não apaga a nova", async () => {
    const p = painel();
    const velha = p.run<Promise<void>>("loadPlayerOverview()");
    const nova = p.run<Promise<void>>("loadPlayerOverview()");
    p.pendentes[1].resolve(resposta({ players: { total: 99, active: 1, inactive: 98, neverPlayed: 0 } }));
    await nova;
    p.pendentes[0].reject(new Error("tarde demais"));
    await velha;
    expect(p.els["po-total"].textContent).toBe("99");
    expect(p.els["po-status"].textContent).toBe("");
  });

  it("o ponto único que grava a conta avisa o painel", () => {
    const chamadas = runtime.match(/if \(typeof onAdminPanelAccountChanged === 'function'\) onAdminPanelAccountChanged\(\);/g) ?? [];
    expect(chamadas).toHaveLength(1);
    // A função interna só repassa para a exposta em window, que é a única implementação (P2-89-R4-01).
    expect(runtime).toMatch(/function saveLocalUser\(u\) \{\n    window\.saveLocalUser\(u\);\n  \}/);
    expect(runtime).toMatch(/window\.saveLocalUser = function\(u, origem\) \{[\s\S]*?onAdminPanelAccountChanged[\s\S]*?\n  \};/);
  });
});
