import { describe, expect, it, vi } from "vitest";
import {
  ehEmailDeTeste,
  limparContasDeTeste,
  selecionarContasDeTeste,
  type LinhaConta,
} from "./contasDeTeste";

const conta = (id: number, email: string | null, extra: Partial<LinhaConta> = {}): LinhaConta => ({
  id,
  email,
  role: "user",
  openId: `o${id}`,
  ...extra,
});

describe("ehEmailDeTeste: só domínio reservado conta como teste", () => {
  it.each([
    "a@teste.local",
    "b@test.local",
    "c@algo.test",
    "d@example.invalid",
    "e@qualquer.example",
    "f@host.localhost",
    "g@example.com",
    "h@Example.ORG",
    "i@sub.example.net",
    "  j@teste.local  ",
  ])("%s é de teste", email => {
    expect(ehEmailDeTeste(email)).toBe(true);
  });

  it.each([
    "ana@gmail.com",
    "bia@hotmail.com",
    "cris@icloud.com",
    "dono@w9sistemas.com.br",
    "eva@example.com.br",
    "fe@meuexample.com",
    "gi@notexample.org",
    "h@testes.com",
    "sem-arroba",
    "",
    null,
    undefined,
  ])("%s não é de teste", email => {
    expect(ehEmailDeTeste(email as string | null | undefined)).toBe(false);
  });
});

describe("selecionarContasDeTeste", () => {
  it("escolhe só e-mail de teste de quem não é administrador nem conta removida, em ordem de id", () => {
    const linhas = [
      conta(9, "t9@teste.local"),
      conta(1, "ana@gmail.com"),
      conta(4, "t4@test.local"),
      conta(5, "adm@teste.local", { role: "admin" }),
      conta(6, "t6@example.com", { openId: "removida-6" }),
      conta(7, null),
      conta(2, "t2@example.invalid"),
    ];
    expect(selecionarContasDeTeste(linhas)).toEqual([2, 4, 9]);
  });
});

describe("limparContasDeTeste: travas e resultado", () => {
  const linhas = [conta(1, "ana@gmail.com"), conta(4, "t4@teste.local"), conta(5, "t5@test.local"), conta(6, "t6@example.com")];

  function excluidor(modos: Record<number, "deleted" | "anonymized" | Error> = {}) {
    return vi.fn(async (id: number) => {
      const m = modos[id] ?? "deleted";
      if (m instanceof Error) throw m;
      return { mode: m };
    });
  }

  it("listar só mostra e nunca exclui", async () => {
    const excluir = excluidor();
    const r = await limparContasDeTeste({ modo: "listar", linhas, excluir });
    expect(r.codigo).toBe(0);
    expect(r.ids).toEqual([4, 5, 6]);
    expect(excluir).not.toHaveBeenCalled();
    expect(r.linhas.join("\n")).toContain("de teste (e-mail em domínio reservado) 3");
  });

  it("limpar sem --confirmo recusa (2) e não exclui", async () => {
    const excluir = excluidor();
    const r = await limparContasDeTeste({ modo: "limpar", linhas, esperado: 3, excluir });
    expect(r.codigo).toBe(2);
    expect(excluir).not.toHaveBeenCalled();
  });

  it("limpar sem --esperado recusa (2) e não exclui", async () => {
    const excluir = excluidor();
    const r = await limparContasDeTeste({ modo: "limpar", linhas, confirmo: true, esperado: null, excluir });
    expect(r.codigo).toBe(2);
    expect(excluir).not.toHaveBeenCalled();
  });

  it("limpar com contagem diferente recusa (3) e não exclui", async () => {
    const excluir = excluidor();
    for (const esperado of [0, 2, 4, 28]) {
      const r = await limparContasDeTeste({ modo: "limpar", linhas, confirmo: true, esperado, excluir });
      expect(r.codigo).toBe(3);
    }
    expect(excluir).not.toHaveBeenCalled();
  });

  it("limpar com tudo certo exclui só as contas de teste e conta apagadas e desativadas", async () => {
    const excluir = excluidor({ 5: "anonymized" });
    const reler = vi.fn(async () => [conta(1, "ana@gmail.com"), conta(5, null, { openId: "removida-5" })]);
    const r = await limparContasDeTeste({ modo: "limpar", linhas, confirmo: true, esperado: 3, excluir, reler });
    expect(r.codigo).toBe(0);
    expect(excluir.mock.calls.map(c => c[0])).toEqual([4, 5, 6]);
    expect(r.apagadas).toBe(2);
    expect(r.desativadas).toBe(1);
    expect(r.sobraram).toBe(0);
    expect(r.linhas.join("\n")).toContain("RESUMO apagadas 2 | desativadas (com histórico financeiro) 1 | falhas 0");
  });

  it("uma falha não impede as outras e vira código 1 com o número da conta", async () => {
    const excluir = excluidor({ 5: new Error("deadlock") });
    const r = await limparContasDeTeste({ modo: "limpar", linhas, confirmo: true, esperado: 3, excluir });
    expect(r.codigo).toBe(1);
    expect(r.falhas).toEqual([5]);
    expect(r.apagadas).toBe(2);
    expect(excluir).toHaveBeenCalledTimes(3);
  });

  it("a saída não traz e-mail, nome nem texto de erro, só contagens e números", async () => {
    const excluir = excluidor({ 5: new Error("falha em t5@test.local") });
    const r = await limparContasDeTeste({
      modo: "limpar",
      linhas,
      partidas: new Map([[4, 2], [5, 1]]),
      confirmo: true,
      esperado: 3,
      excluir,
    });
    const saida = r.linhas.join("\n");
    expect(saida).not.toMatch(/@/);
    expect(saida).not.toMatch(/gmail|teste\.local|test\.local|example/);
    expect(saida).toContain("partidas das contas de teste: 3");
  });

  it("sem contas de teste, limpar --esperado 0 não faz nada e termina bem (rodar de novo é seguro)", async () => {
    const excluir = excluidor();
    const r = await limparContasDeTeste({ modo: "limpar", linhas: [conta(1, "ana@gmail.com")], confirmo: true, esperado: 0, excluir });
    expect(r.codigo).toBe(0);
    expect(excluir).not.toHaveBeenCalled();
  });
});
