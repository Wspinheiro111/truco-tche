// Mural de recados (PR 2): o que a Home e o painel fazem com o texto.
// Roda o bloco de verdade de client/public/game-runtime.js (entre os marcadores MURAL) com uma tela de mentira que
// RECUSA innerHTML: o texto do administrador só pode entrar por textContent.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

const runtime = readFileSync(resolve(process.cwd(), "client/public/game-runtime.js"), "utf8");
const bloco = runtime.slice(runtime.indexOf("// MURAL:INICIO"), runtime.indexOf("// MURAL:FIM"));

class El {
  tag: string;
  children: El[] = [];
  style: Record<string, string> & { cssText?: string } = {};
  hidden = false;
  disabled = false;
  checked = false;
  value = "";
  type = "";
  onclick: (() => void) | null = null;
  private _text = "";
  constructor(tag = "div") { this.tag = tag; }
  get textContent() { return this._text; }
  set textContent(v: string) { this._text = String(v); if (v === "") this.children = []; }
  set innerHTML(_v: string) { throw new Error("innerHTML é proibido no mural: use textContent"); }
  get innerHTML(): string { throw new Error("innerHTML é proibido no mural"); }
  appendChild(c: El) { this.children.push(c); return c; }
  focus() {}
}

function tela() {
  const els: Record<string, El> = {};
  for (const id of ["hm-mural", "hm-mural-list", "admin-mural-list", "mu-title", "mu-body", "mu-start", "mu-end", "mu-active", "mu-form-title", "mu-save", "mu-cancel", "mu-error"]) els[id] = new El(id.startsWith("mu-") && ["mu-title", "mu-start", "mu-end"].includes(id) ? "input" : "div");
  els["mu-active"].checked = true;
  els["mu-start"].type = els["mu-end"].type = "date";
  const chamadas: Array<{ tipo: "q" | "m"; caminho: string; entrada?: unknown }> = [];
  const resp: { query: Record<string, unknown>; mutation: Record<string, unknown> } = { query: {}, mutation: {} };
  const avisos: string[] = [];
  const ctx: Record<string, unknown> = {
    document: { getElementById: (id: string) => els[id] ?? null, createElement: (t: string) => new El(t) },
    trpcQuery: async (caminho: string, entrada?: unknown) => {
      chamadas.push({ tipo: "q", caminho, entrada });
      const r = resp.query[caminho];
      if (r instanceof Error) throw r;
      return r;
    },
    trpcMutation: async (caminho: string, entrada?: unknown) => {
      chamadas.push({ tipo: "m", caminho, entrada });
      const r = resp.mutation[caminho];
      if (r instanceof Error) throw r;
      return r ?? { success: true };
    },
    toast: (m: string) => avisos.push(m),
    confirm: () => true,
    Array, String, Object, Number, Date, Promise, RegExp,
  };
  vm.createContext(ctx);
  vm.runInContext(bloco, ctx);
  const run = <T,>(code: string) => vm.runInContext(code, ctx) as T;
  return { els, chamadas, resp, avisos, run };
}

const textosDaLista = (e: El) => e.children.map(li => ({ titulo: li.children[0].textContent, corpo: li.children[1].textContent, tags: li.children.map(c => c.tag) }));

describe("mural na Home", () => {
  it("mostra título e texto de cada recado e abre o painel", async () => {
    const t = tela();
    t.resp.query["mural.listActive"] = [{ id: 1, title: "Torneio sábado", body: "Às 20h\nTraga a cuia" }, { id: 2, title: "Aviso", body: "Manutenção" }];
    await t.run<Promise<void>>("refreshHomeMural()");
    expect(textosDaLista(t.els["hm-mural-list"])).toEqual([
      { titulo: "Torneio sábado", corpo: "Às 20h\nTraga a cuia", tags: ["b", "p"] },
      { titulo: "Aviso", corpo: "Manutenção", tags: ["b", "p"] },
    ]);
    expect(t.els["hm-mural"].hidden).toBe(false);
  });

  it("HTML e script no recado ficam como texto: nenhum innerHTML é usado", async () => {
    const t = tela();
    const perigoso = "<img src=x onerror=alert(1)><script>alert(1)</script>";
    t.resp.query["mural.listActive"] = [{ id: 1, title: perigoso, body: perigoso }];
    await t.run<Promise<void>>("refreshHomeMural()"); // um innerHTML aqui lançaria erro e esconderia o painel
    expect(t.els["hm-mural"].hidden).toBe(false);
    expect(textosDaLista(t.els["hm-mural-list"])[0]).toMatchObject({ titulo: perigoso, corpo: perigoso });
  });

  it("sem recados, erro ou resposta estranha: o painel da Home fica escondido, sem mensagem de erro", async () => {
    for (const resposta of [[], null, undefined, "lixo", new Error("rede caiu")]) {
      const t = tela();
      t.els["hm-mural"].hidden = false;
      t.resp.query["mural.listActive"] = resposta;
      await t.run<Promise<void>>("refreshHomeMural()");
      expect(t.els["hm-mural"].hidden).toBe(true);
    }
  });

  it("recado que sumiu desaparece na próxima consulta (a lista é refeita, não acumulada)", async () => {
    const t = tela();
    t.resp.query["mural.listActive"] = [{ id: 1, title: "A", body: "a" }, { id: 2, title: "B", body: "b" }];
    await t.run<Promise<void>>("refreshHomeMural()");
    t.resp.query["mural.listActive"] = [{ id: 2, title: "B", body: "b" }];
    await t.run<Promise<void>>("refreshHomeMural()");
    expect(textosDaLista(t.els["hm-mural-list"]).map(x => x.titulo)).toEqual(["B"]);
  });
});

describe("mural no painel do administrador", () => {
  const linha = (extra: Record<string, unknown> = {}) => ({ id: 7, title: "Aviso <b>", body: "Corpo <i>", active: true, startDate: "2027-01-10", endDate: null, status: "agendado", ...extra });

  it("lista com a situação e as datas em DD/MM/AAAA, tudo como texto", async () => {
    const t = tela();
    t.resp.query["mural.listAll"] = [linha()];
    await t.run<Promise<void>>("loadAdminMural()");
    const card = t.els["admin-mural-list"].children[0];
    expect(card.children[0].textContent).toBe("Aviso <b>");
    expect(card.children[1].textContent).toBe("Corpo <i>");
    expect(card.children[2].textContent).toContain("Agendado");
    expect(card.children[2].textContent).toContain("10/01/2027 a ...");
  });

  it("publicar manda os campos do formulário para mural.create e limpa o formulário", async () => {
    const t = tela();
    t.resp.query["mural.listAll"] = [];
    t.els["mu-title"].value = "Oi";
    t.els["mu-body"].value = "Texto";
    t.els["mu-start"].value = "2027-02-01";
    t.els["mu-active"].checked = false;
    await t.run<Promise<void>>("saveMuralNotice({preventDefault(){}})");
    const m = t.chamadas.find(c => c.tipo === "m")!;
    expect(m.caminho).toBe("mural.create");
    expect(m.entrada).toEqual({ title: "Oi", body: "Texto", active: 0, startDate: "2027-02-01", endDate: null });
    expect(t.els["mu-title"].value).toBe("");
    expect(t.els["mu-active"].checked).toBe(true);
    expect(t.els["mu-save"].disabled).toBe(false);
  });

  it("editar carrega o recado no formulário e salvar chama mural.update com o id", async () => {
    const t = tela();
    t.resp.query["mural.listAll"] = [linha({ id: 9, title: "Velho", body: "Corpo", startDate: null, endDate: "2027-03-01" })];
    await t.run<Promise<void>>("loadAdminMural()");
    t.run("editMuralNotice(9)");
    expect(t.els["mu-title"].value).toBe("Velho");
    expect(t.els["mu-end"].value).toBe("2027-03-01");
    expect(t.els["mu-cancel"].style.display).toBe("");
    t.els["mu-title"].value = "Novo";
    await t.run<Promise<void>>("saveMuralNotice()");
    const m = t.chamadas.find(c => c.tipo === "m")!;
    expect(m.caminho).toBe("mural.update");
    expect(m.entrada).toMatchObject({ id: 9, title: "Novo", endDate: "2027-03-01", startDate: null });
  });

  it("erro do servidor aparece no formulário (não perde o que foi digitado) e o botão volta a funcionar", async () => {
    const t = tela();
    t.els["mu-title"].value = "Oi";
    t.els["mu-body"].value = "Texto";
    t.resp.mutation["mural.create"] = new Error("A data final não pode ser antes da inicial.");
    await t.run<Promise<void>>("saveMuralNotice()");
    expect(t.els["mu-error"].textContent).toBe("A data final não pode ser antes da inicial.");
    expect(t.els["mu-error"].style.display).toBe("block");
    expect(t.els["mu-title"].value).toBe("Oi");
    expect(t.els["mu-save"].disabled).toBe(false);
  });

  it("ligar/desligar manda só o id e o ligado; excluir confirma e chama mural.delete", async () => {
    const t = tela();
    t.resp.query["mural.listAll"] = [];
    await t.run<Promise<void>>("toggleMuralNotice(4, false)");
    await t.run<Promise<void>>("deleteMuralNotice(4)");
    const ms = t.chamadas.filter(c => c.tipo === "m");
    expect(ms[0]).toMatchObject({ caminho: "mural.update", entrada: { id: 4, active: 0 } });
    expect(ms[1]).toMatchObject({ caminho: "mural.delete", entrada: { id: 4 } });
  });
});

describe("mural: ligações no jogo", () => {
  const markup = readFileSync(resolve(process.cwd(), "client/src/game/legacyMarkup.ts"), "utf8");

  it("a Home tem o painel escondido por padrão e o painel do admin tem a aba Mural", () => {
    expect(markup).toContain('id=\\"hm-mural\\" aria-labelledby=\\"hm-mural-t\\" hidden');
    expect(markup).toContain("switchAdminTab('mural',this);loadAdminMural()");
    expect(markup).toContain('id=\\"admin-tab-mural\\"');
    expect(runtime).toContain("['sponsors','stats','users','metrics','monitoring','mural']");
    expect(runtime).toMatch(/refreshHomeActiveRooms\(\);\s*refreshNotificationBadge\(\);\s*if \(typeof refreshHomeMural === 'function'\) refreshHomeMural\(\);/);
  });
});
