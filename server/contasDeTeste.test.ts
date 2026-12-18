import { describe, expect, it, vi } from "vitest";
import {
  classeDoDominio,
  contaElegivel,
  ehEmailDeTeste,
  lerArgumentos,
  limparContasDeTeste,
  selecionarContasDeTeste,
  type DetalheConta,
  type LinhaConta,
} from "./contasDeTeste";

const conta = (id: number, email: string | null, extra: Partial<LinhaConta> = {}): LinhaConta => ({
  id,
  email,
  role: "user",
  openId: `o${id}`,
  ...extra,
});

describe("ehEmailDeTeste e classeDoDominio: só domínio reservado conta como teste", () => {
  it.each([
    ["a@teste.local", "local"],
    ["b@test.local", "local"],
    ["c@algo.test", "test"],
    ["d@example.invalid", "invalid"],
    ["e@qualquer.example", "example"],
    ["f@host.localhost", "localhost"],
    ["g@example.com", "example.com"],
    ["h@Example.ORG", "example.org"],
    ["i@sub.example.net", "example.net"],
    ["  j@teste.local  ", "local"],
  ])("%s é de teste (classe %s)", (email, classe) => {
    expect(ehEmailDeTeste(email)).toBe(true);
    expect(classeDoDominio(email)).toBe(classe);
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
    expect(classeDoDominio(email as string | null | undefined)).toBeNull();
  });
});

describe("contaElegivel e selecionarContasDeTeste (uma definição só)", () => {
  it("elegível: e-mail de teste, não administrador, não removida; null não é", () => {
    expect(contaElegivel(conta(1, "t@teste.local"))).toBe(true);
    expect(contaElegivel(conta(1, "t@teste.local", { role: "admin" }))).toBe(false);
    expect(contaElegivel(conta(1, "t@teste.local", { openId: "removida-1" }))).toBe(false);
    expect(contaElegivel(conta(1, "ana@gmail.com"))).toBe(false);
    expect(contaElegivel(conta(1, null))).toBe(false);
    expect(contaElegivel(null)).toBe(false);
    expect(contaElegivel(undefined)).toBe(false);
  });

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

describe("lerArgumentos: rigor e mensagens que não repetem o que foi digitado", () => {
  it("aceita listar sem argumentos e limpar com --ids e --confirmo, em qualquer ordem", () => {
    expect(lerArgumentos(["listar"])).toEqual({ ok: true, modo: "listar" });
    expect(lerArgumentos(["limpar", "--ids", "5,6,10", "--confirmo"])).toEqual({ ok: true, modo: "limpar", ids: [5, 6, 10], confirmo: true });
    expect(lerArgumentos(["limpar", "--confirmo", "--ids", "7"])).toEqual({ ok: true, modo: "limpar", ids: [7], confirmo: true });
    expect(lerArgumentos(["limpar", "--ids", "7"])).toEqual({ ok: true, modo: "limpar", ids: [7], confirmo: false });
    expect(lerArgumentos(["limpar"])).toEqual({ ok: true, modo: "limpar", ids: null, confirmo: false });
  });

  it.each([
    [[]],
    [["apagar"]],
    [["listar", "--confirmo"]],
    [["listar", "5"]],
    [["limpar", "--tudo"]],
    [["limpar", "--confirmo", "--confirmo"]],
    [["limpar", "--ids", "5", "--ids", "6"]],
    [["limpar", "--ids"]],
    [["limpar", "--ids", ""]],
    [["limpar", "--ids", "5,"]],
    [["limpar", "--ids", ",5"]],
    [["limpar", "--ids", "5,,6"]],
    [["limpar", "--ids", "5,5"]],
    [["limpar", "--ids", "05"]],
    [["limpar", "--ids", "0"]],
    [["limpar", "--ids", "-5"]],
    [["limpar", "--ids", "5.5"]],
    [["limpar", "--ids", "5 6"]],
    [["limpar", "--ids", "99999999999"]],
    [["limpar", "--ids", "2147483648"]],
    [["limpar", "--ids", "abc"]],
    [["limpar", "--esperado", "7", "--confirmo"]],
  ])("recusa %j", args => {
    const r = lerArgumentos(args);
    expect(r.ok).toBe(false);
  });

  it("a mensagem de erro nunca reproduz o argumento recebido", () => {
    for (const lixo of ["segredo@exemplo.com", "senha-muito-secreta", "5,6,joao@teste.local", "--senha=abc123"]) {
      for (const args of [["limpar", lixo], ["limpar", "--ids", lixo], ["listar", lixo], [lixo]]) {
        const r = lerArgumentos(args);
        expect(r.ok).toBe(false);
        if (!r.ok) {
          expect(r.mensagem).not.toContain(lixo);
          expect(r.mensagem).not.toMatch(/@/);
        }
      }
    }
  });
});

describe("limparContasDeTeste: travas, identidade das contas e resultado", () => {
  const linhas = [conta(1, "ana@gmail.com"), conta(4, "t4@teste.local"), conta(5, "t5@test.local"), conta(6, "t6@example.com")];

  function excluidor(modos: Record<number, "deleted" | "anonymized" | Error> = {}) {
    return vi.fn(async (id: number) => {
      const m = modos[id] ?? "deleted";
      if (m instanceof Error) throw m;
      return { mode: m };
    });
  }
  const recusa = () => Object.assign(new Error("A conta mudou de condição e não foi excluída."), { name: "UserDeletionRefusedError" });

  it("listar só mostra (uma linha por conta, sem dado pessoal) e nunca exclui", async () => {
    const excluir = excluidor();
    const detalhes = new Map<number, DetalheConta>([
      [4, { partidas: 2, financeiro: false, criada: "2026-01-02", ultimoAcesso: null }],
      [5, { partidas: 1, financeiro: true, criada: "2026-02-03", ultimoAcesso: "2026-03-04" }],
    ]);
    const r = await limparContasDeTeste({ modo: "listar", linhas, detalhes, excluir });
    expect(r.codigo).toBe(0);
    expect(r.ids).toEqual([4, 5, 6]);
    expect(excluir).not.toHaveBeenCalled();
    const saida = r.linhas.join("\n");
    expect(saida).toContain("de teste (e-mail em domínio reservado) 3");
    expect(saida).toContain("ids de teste: 4,5,6");
    expect(saida).toContain("id 4 | domínio local | partidas 2 | histórico financeiro não (será apagada) | criada 2026-01-02 | último acesso nunca");
    expect(saida).toContain("id 5 | domínio local | partidas 1 | histórico financeiro sim (será desativada) | criada 2026-02-03 | último acesso 2026-03-04");
    expect(saida).toContain("id 6 | domínio example.com |");
    expect(saida).toContain("partidas das contas de teste: 3");
    expect(saida).not.toMatch(/@|gmail|teste\.local|test\.local/);
  });

  it("limpar sem --confirmo recusa (2) e não exclui", async () => {
    const excluir = excluidor();
    const r = await limparContasDeTeste({ modo: "limpar", linhas, ids: [4, 5, 6], excluir });
    expect(r.codigo).toBe(2);
    expect(excluir).not.toHaveBeenCalled();
  });

  it.each([[null], [undefined], [[]], [[4, 4, 5]], [[0, 4]], [[4.5]]])("limpar com --ids %j inválido recusa (2) e não exclui", async ids => {
    const excluir = excluidor();
    const r = await limparContasDeTeste({ modo: "limpar", linhas, confirmo: true, ids: ids as number[] | null | undefined, excluir });
    expect(r.codigo).toBe(2);
    expect(excluir).not.toHaveBeenCalled();
  });

  it("a lista tem de ser a mesma, não só do mesmo tamanho: ids trocados recusam (3) e nada é excluído", async () => {
    const excluir = excluidor();
    // Mesma quantidade (3), identidades diferentes: o caso que a contagem sozinha deixava passar.
    const r = await limparContasDeTeste({ modo: "limpar", linhas, confirmo: true, ids: [4, 5, 99], excluir });
    expect(r.codigo).toBe(3);
    expect(excluir).not.toHaveBeenCalled();
    expect(r.linhas.join("\n")).toContain("faltam na lista: 6 | a mais na lista: 99");
  });

  it.each([[[4, 5]], [[4, 5, 6, 7]], [[1, 4, 5, 6]], [[28]]])("lista %j diferente da de agora recusa (3) e não exclui", async ids => {
    const excluir = excluidor();
    const r = await limparContasDeTeste({ modo: "limpar", linhas, confirmo: true, ids, excluir });
    expect(r.codigo).toBe(3);
    expect(excluir).not.toHaveBeenCalled();
  });

  it("a ordem da lista não importa", async () => {
    const excluir = excluidor();
    const r = await limparContasDeTeste({ modo: "limpar", linhas, confirmo: true, ids: [6, 4, 5], excluir });
    expect(r.codigo).toBe(0);
    expect(excluir.mock.calls.map(c => c[0])).toEqual([4, 5, 6]);
  });

  it("limpar com tudo certo exclui só as contas aprovadas e conta apagadas e desativadas", async () => {
    const excluir = excluidor({ 5: "anonymized" });
    const reler = vi.fn(async () => [conta(1, "ana@gmail.com"), conta(5, null, { openId: "removida-5" })]);
    const r = await limparContasDeTeste({ modo: "limpar", linhas, confirmo: true, ids: [4, 5, 6], excluir, reler });
    expect(r.codigo).toBe(0);
    expect(excluir.mock.calls.map(c => c[0])).toEqual([4, 5, 6]);
    expect(r.apagadas).toBe(2);
    expect(r.desativadas).toBe(1);
    expect(r.sobraram).toBe(0);
    const saida = r.linhas.join("\n");
    expect(saida).toContain("RESUMO apagadas 2 | desativadas (com histórico financeiro) 1 | recusadas (a conta mudou de condição) 0 | falhas 0");
    expect(saida).toContain("contas agora 2 | de teste que sobraram 0");
  });

  it("conta que mudou de condição no meio é RECUSADA (código 1), as outras seguem e o id aparece", async () => {
    // A rotina de verdade (deleteUserById com confirmar) lança este erro, dentro da transação, sem alterar a conta.
    const excluir = excluidor({ 5: recusa() });
    const r = await limparContasDeTeste({ modo: "limpar", linhas, confirmo: true, ids: [4, 5, 6], excluir });
    expect(r.codigo).toBe(1);
    expect(r.recusadas).toEqual([5]);
    expect(r.falhas).toEqual([]);
    expect(r.apagadas).toBe(2);
    expect(excluir).toHaveBeenCalledTimes(3);
    expect(r.linhas.join("\n")).toContain("recusadas (a conta mudou de condição) 1 (ids: 5) | falhas 0");
  });

  it("alterações concorrentes: a conferência dentro da exclusão pega promoção a administrador, troca de e-mail e conta que sumiu", async () => {
    // Banco de mentira que imita deleteUserById: trava a linha, chama `confirmar` com o que leu e só então exclui.
    const banco = new Map<number, LinhaConta>(linhas.map(l => [l.id, { ...l }]));
    const excluidas: number[] = [];
    const excluir = vi.fn(async (id: number) => {
      // Enquanto a limpeza anda, "outra sessão" mexe nas contas que ainda não foram processadas.
      if (id === 4) {
        banco.set(5, { ...banco.get(5)!, role: "admin" });
        banco.set(6, { ...banco.get(6)!, email: "gente-de-verdade@gmail.com" });
      }
      const travada = banco.get(id) ?? null;
      if (!contaElegivel(travada)) throw recusa();
      banco.delete(id);
      excluidas.push(id);
      return { mode: "deleted" as const };
    });
    const r = await limparContasDeTeste({ modo: "limpar", linhas, confirmo: true, ids: [4, 5, 6], excluir, reler: async () => [...banco.values()] });
    expect(r.codigo).toBe(1);
    expect(excluidas).toEqual([4]);
    expect(r.recusadas).toEqual([5, 6]);
    expect(banco.get(5)?.role).toBe("admin");
    expect(banco.get(6)?.email).toBe("gente-de-verdade@gmail.com");

    // Conta que já não existe na hora de apagar também é recusada (a rotina chama confirmar(null)).
    const banco2 = new Map<number, LinhaConta>(linhas.map(l => [l.id, { ...l }]));
    const excluir2 = vi.fn(async (id: number) => {
      if (id === 4) banco2.delete(5);
      if (!contaElegivel(banco2.get(id) ?? null)) throw recusa();
      banco2.delete(id);
      return { mode: "deleted" as const };
    });
    const r2 = await limparContasDeTeste({ modo: "limpar", linhas, confirmo: true, ids: [4, 5, 6], excluir: excluir2 });
    expect(r2.recusadas).toEqual([5]);
    expect(r2.apagadas).toBe(2);
  });

  it("uma falha não impede as outras e vira código 1 com o número da conta (falha não é recusa)", async () => {
    const excluir = excluidor({ 5: new Error("deadlock") });
    const r = await limparContasDeTeste({ modo: "limpar", linhas, confirmo: true, ids: [4, 5, 6], excluir });
    expect(r.codigo).toBe(1);
    expect(r.falhas).toEqual([5]);
    expect(r.recusadas).toEqual([]);
    expect(r.apagadas).toBe(2);
    expect(excluir).toHaveBeenCalledTimes(3);
  });

  it("sobrou conta de teste na conferência final: código 1 e aviso com os ids", async () => {
    const reler = vi.fn(async () => [conta(1, "ana@gmail.com"), conta(8, "novo@teste.local")]);
    const r = await limparContasDeTeste({ modo: "limpar", linhas, confirmo: true, ids: [4, 5, 6], excluir: excluidor(), reler });
    expect(r.codigo).toBe(1);
    expect(r.sobraram).toBe(1);
    expect(r.linhas.join("\n")).toContain("AVISO: ainda há conta de teste (ids: 8)");
  });

  it("a conferência final falhou: código 1, o relatório das exclusões já foi emitido e nada de erro vaza", async () => {
    const emitidas: string[] = [];
    const reler = vi.fn(async () => { throw new Error("ER_X em t5@test.local"); });
    const r = await limparContasDeTeste({
      modo: "limpar", linhas, confirmo: true, ids: [4, 5, 6], excluir: excluidor(), reler, emitir: l => emitidas.push(l),
    });
    expect(r.codigo).toBe(1);
    expect(r.sobraram).toBeNull();
    expect(emitidas).toEqual(r.linhas);
    expect(emitidas.join("\n")).toContain("RESUMO apagadas 3 |");
    expect(emitidas.join("\n")).toContain("AVISO: a conferência final não pôde ser feita");
    expect(emitidas.join("\n")).not.toMatch(/@|t5|ER_X/);
  });

  it("a saída não traz e-mail, nome nem texto de erro, só contagens e números", async () => {
    const excluir = excluidor({ 5: new Error("falha em t5@test.local") });
    const r = await limparContasDeTeste({ modo: "limpar", linhas, confirmo: true, ids: [4, 5, 6], excluir });
    const saida = r.linhas.join("\n");
    expect(saida).not.toMatch(/@/);
    expect(saida).not.toMatch(/gmail|teste\.local|test\.local|example/);
  });

  it("sem contas de teste, qualquer --ids é recusado (3) e nada é feito: rodar de novo é seguro", async () => {
    const excluir = excluidor();
    const r = await limparContasDeTeste({ modo: "limpar", linhas: [conta(1, "ana@gmail.com")], confirmo: true, ids: [4], excluir });
    expect(r.codigo).toBe(3);
    expect(excluir).not.toHaveBeenCalled();
  });

  it("administrador e conta removida com e-mail de teste nunca entram, nem se o operador os puser na lista", async () => {
    const todas = [conta(1, "ana@gmail.com"), conta(2, "adm@teste.local", { role: "admin" }), conta(3, null, { openId: "removida-3" }), conta(4, "t4@teste.local")];
    const excluir = excluidor();
    const r = await limparContasDeTeste({ modo: "limpar", linhas: todas, confirmo: true, ids: [2, 4], excluir });
    expect(r.codigo).toBe(3);
    expect(excluir).not.toHaveBeenCalled();
    const ok = await limparContasDeTeste({ modo: "limpar", linhas: todas, confirmo: true, ids: [4], excluir });
    expect(ok.codigo).toBe(0);
    expect(excluir.mock.calls.map(c => c[0])).toEqual([4]);
  });
});
