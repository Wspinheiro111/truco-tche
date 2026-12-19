// Aniversariantes (PR 3): o que a Home, o perfil e o painel fazem com os dados.
// Roda o bloco de verdade de client/public/game-runtime.js (entre os marcadores ANIVERSARIO) com uma tela de mentira que
// RECUSA innerHTML: nada vindo do servidor entra como HTML.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

const runtime = readFileSync(resolve(process.cwd(), "client/public/game-runtime.js"), "utf8");
const bloco = runtime.slice(runtime.indexOf("// ANIVERSARIO:INICIO"), runtime.indexOf("// ANIVERSARIO:FIM"));

class El {
  tag: string;
  id = "";
  children: El[] = [];
  style: Record<string, string> & { cssText?: string } = {};
  className = "";
  hidden = false;
  checked = false;
  value = "";
  type = "";
  min = "";
  onclick: (() => void) | null = null;
  private _text = "";
  constructor(tag = "div") { this.tag = tag; }
  get textContent() { return this._text; }
  set textContent(v: string) { this._text = String(v); if (v === "") this.children = []; }
  set innerHTML(_v: string) { throw new Error("innerHTML é proibido: use textContent"); }
  get innerHTML(): string { throw new Error("innerHTML é proibido"); }
  appendChild(c: El) { this.children.push(c); return c; }
}

function achar(raizes: El[], id: string): El | null {
  for (const r of raizes) {
    if (r.id === id) return r;
    const f = achar(r.children, id);
    if (f) return f;
  }
  return null;
}

function tela(opcoes: { logado?: boolean } = {}) {
  const raizes: El[] = [];
  const nova = (id: string, tag = "div") => { const e = new El(tag); e.id = id; raizes.push(e); return e; };
  const els = {
    box: nova("hm-birthdays"), list: nova("hm-birthdays-list", "ul"), perfil: nova("profile-birthday", "section"),
    contagem: nova("admin-birthdays-counts"), listaAdmin: nova("admin-birthdays-list", "ul"),
  };
  els.box.hidden = true;
  const chamadas: Array<{ tipo: "q" | "m"; caminho: string; entrada?: unknown }> = [];
  const resp: { query: Record<string, unknown>; mutation: Record<string, unknown> } = { query: {}, mutation: {} };
  let refrescou = 0;
  const ctx: Record<string, unknown> = {
    document: { getElementById: (id: string) => achar(raizes, id), createElement: (t: string) => new El(t) },
    localStorage: { getItem: () => (opcoes.logado === false ? null : JSON.stringify({ id: 1, name: "Ana" })) },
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
    confirm: () => true,
    Array, String, Object, Number, Date, Promise, RegExp, JSON,
  };
  vm.createContext(ctx);
  vm.runInContext(bloco, ctx);
  // Conta quantas vezes a Home foi atualizada depois de salvar/remover.
  vm.runInContext("var __orig = refreshHomeBirthdays; refreshHomeBirthdays = function(){ __conta(); return __orig(); }", Object.assign(ctx, { __conta: () => { refrescou += 1; } }));
  const run = <T,>(code: string) => vm.runInContext(code, ctx) as T;
  return { els, raizes, chamadas, resp, run, refrescou: () => refrescou };
}

const itens = (e: El) => e.children.map(li => ({ nome: li.children[0].textContent, quando: li.children[1].textContent, tags: li.children.map(c => c.tag), destaque: li.style.borderColor ?? "" }));

describe("aniversariantes na Home", () => {
  it("mostra primeiro nome e dia; 'hoje' tem destaque; a faixa abre", async () => {
    const t = tela();
    t.resp.query["birthday.thisWeek"] = [
      { firstName: "Beto", day: 14, month: 12, weekday: 1, isToday: false },
      { firstName: "Ana", day: 19, month: 12, weekday: 6, isToday: true },
    ];
    await t.run<Promise<void>>("refreshHomeBirthdays()");
    expect(itens(t.els.list)).toEqual([
      { nome: "Beto", quando: "seg 14/12", tags: ["b", "span"], destaque: "" },
      { nome: "Ana", quando: "hoje! \u{1F389}", tags: ["b", "span"], destaque: "var(--hm-cream)" },
    ]);
    expect(t.els.box.hidden).toBe(false);
  });

  it("sem login a faixa nem consulta o servidor e fica escondida", async () => {
    const t = tela({ logado: false });
    t.els.box.hidden = false;
    await t.run<Promise<void>>("refreshHomeBirthdays()");
    expect(t.els.box.hidden).toBe(true);
    expect(t.chamadas).toEqual([]);
  });

  it("sem aniversariantes, erro ou resposta estranha: a faixa fica escondida", async () => {
    for (const resposta of [[], null, undefined, "lixo", new Error("rede caiu")]) {
      const t = tela();
      t.els.box.hidden = false;
      t.resp.query["birthday.thisWeek"] = resposta;
      await t.run<Promise<void>>("refreshHomeBirthdays()");
      expect(t.els.box.hidden).toBe(true);
    }
  });

  it("HTML no nome fica como texto: nenhum innerHTML é usado", async () => {
    const t = tela();
    const perigoso = "<img src=x onerror=alert(1)>";
    t.resp.query["birthday.thisWeek"] = [{ firstName: perigoso, day: 1, month: 1, weekday: 4, isToday: false }];
    await t.run<Promise<void>>("refreshHomeBirthdays()");
    expect(t.els.box.hidden).toBe(false);
    expect(itens(t.els.list)[0].nome).toBe(perigoso);
  });
});

describe("aniversário no perfil", () => {
  it("carrega a data e a autorização que o jogador já tinha", async () => {
    const t = tela();
    t.resp.query["birthday.getMine"] = { birthDate: "1990-05-17", showOnMural: true };
    await t.run<Promise<void>>("renderBirthdayCard()");
    expect(achar(t.raizes, "bd-date")!.value).toBe("1990-05-17");
    expect(achar(t.raizes, "bd-show")!.checked).toBe(true);
    expect(achar(t.raizes, "bd-date")!.type).toBe("date");
  });

  it("o texto da autorização diz o que aparece e o que nunca aparece", async () => {
    const t = tela();
    t.resp.query["birthday.getMine"] = { birthDate: null, showOnMural: false };
    await t.run<Promise<void>>("renderBirthdayCard()");
    const todos: string[] = [];
    const coleta = (e: El) => { todos.push(e.textContent); e.children.forEach(coleta); };
    coleta(t.els.perfil);
    const texto = todos.join(" ");
    expect(texto).toContain("maiores de 18 anos");
    expect(texto).toContain("primeiro nome e o dia");
    expect(texto).toContain("nunca o ano nem a idade");
    expect(achar(t.raizes, "bd-show")!.checked).toBe(false); // nunca vem marcada de fábrica
  });

  it("salvar manda a data e a autorização, mostra a confirmação e atualiza a Home", async () => {
    const t = tela();
    t.resp.query["birthday.getMine"] = { birthDate: null, showOnMural: false };
    t.resp.query["birthday.thisWeek"] = [];
    await t.run<Promise<void>>("renderBirthdayCard()");
    achar(t.raizes, "bd-date")!.value = "1990-05-17";
    achar(t.raizes, "bd-show")!.checked = true;
    await t.run<Promise<void>>("saveMyBirthday()");
    expect(t.chamadas.find(c => c.tipo === "m")).toMatchObject({ caminho: "birthday.saveMine", entrada: { birthDate: "1990-05-17", showOnMural: true } });
    expect(achar(t.raizes, "bd-msg")!.textContent).toContain("Salvo");
    expect(t.refrescou()).toBe(1);
  });

  it("sem marcar a autorização, salvar manda showOnMural falso e diz que ninguém vê a data", async () => {
    const t = tela();
    t.resp.query["birthday.getMine"] = { birthDate: null, showOnMural: false };
    t.resp.query["birthday.thisWeek"] = [];
    await t.run<Promise<void>>("renderBirthdayCard()");
    achar(t.raizes, "bd-date")!.value = "1990-05-17";
    await t.run<Promise<void>>("saveMyBirthday()");
    expect(t.chamadas.find(c => c.tipo === "m")).toMatchObject({ caminho: "birthday.saveMine", entrada: { birthDate: "1990-05-17", showOnMural: false } });
    expect(achar(t.raizes, "bd-msg")!.textContent).toContain("Ningu\u00e9m al\u00e9m de voc\u00ea");
  });

  it("sem data escolhida não chama o servidor", async () => {
    const t = tela();
    t.resp.query["birthday.getMine"] = { birthDate: null, showOnMural: false };
    await t.run<Promise<void>>("renderBirthdayCard()");
    await t.run<Promise<void>>("saveMyBirthday()");
    expect(t.chamadas.some(c => c.tipo === "m")).toBe(false);
    expect(achar(t.raizes, "bd-msg")!.textContent).toContain("Escolha a data");
  });

  it("recusa do servidor (menor de idade) aparece como mensagem, sem Home atualizada", async () => {
    const t = tela();
    t.resp.query["birthday.getMine"] = { birthDate: null, showOnMural: false };
    t.resp.mutation["birthday.saveMine"] = new Error("O mural de aniversariantes é só para maiores de 18 anos. Nada foi guardado.");
    await t.run<Promise<void>>("renderBirthdayCard()");
    achar(t.raizes, "bd-date")!.value = "2015-01-01";
    await t.run<Promise<void>>("saveMyBirthday()");
    expect(achar(t.raizes, "bd-msg")!.textContent).toContain("maiores de 18 anos");
    expect(t.refrescou()).toBe(0);
  });

  it("remover limpa os campos e chama birthday.removeMine", async () => {
    const t = tela();
    t.resp.query["birthday.getMine"] = { birthDate: "1990-05-17", showOnMural: true };
    t.resp.query["birthday.thisWeek"] = [];
    await t.run<Promise<void>>("renderBirthdayCard()");
    await t.run<Promise<void>>("removeMyBirthday()");
    expect(t.chamadas.find(c => c.tipo === "m")).toMatchObject({ caminho: "birthday.removeMine" });
    expect(achar(t.raizes, "bd-date")!.value).toBe("");
    expect(achar(t.raizes, "bd-show")!.checked).toBe(false);
  });
});

describe("aniversariantes no painel do administrador", () => {
  it("mostra os números e a lista da semana como texto", async () => {
    const t = tela();
    t.resp.query["birthday.adminOverview"] = { registered: 12, visible: 7, week: [{ firstName: "<b>Ana</b>", day: 19, month: 12, weekday: 6, isToday: true }] };
    await t.run<Promise<void>>("loadAdminBirthdays()");
    expect(t.els.contagem.textContent).toBe("12 informaram a data \u00b7 7 autorizaram aparecer");
    expect(t.els.listaAdmin.children[0].textContent).toBe("<b>Ana</b> \u2014 hoje! \u{1F389}");
  });

  it("erro do servidor aparece na contagem (o painel mostra a falha de verdade)", async () => {
    const t = tela();
    t.resp.query["birthday.adminOverview"] = new Error("Database not available");
    await t.run<Promise<void>>("loadAdminBirthdays()");
    expect(t.els.contagem.textContent).toContain("Erro ao carregar");
    expect(t.els.contagem.textContent).toContain("Database not available");
  });
});

describe("aniversariantes: ligações no jogo", () => {
  const markup = readFileSync(resolve(process.cwd(), "client/src/game/legacyMarkup.ts"), "utf8");

  it("a faixa da Home começa escondida e o painel e o perfil têm onde montar", () => {
    expect(markup).toContain('id=\\"hm-birthdays\\" aria-labelledby=\\"hm-birthdays-t\\" hidden');
    expect(markup).toContain('id=\\"admin-birthdays-list\\"');
    expect(runtime).toContain('<section id="profile-birthday"');
    expect(runtime).toMatch(/if \(typeof refreshHomeBirthdays === 'function'\) refreshHomeBirthdays\(\);/);
    expect(runtime).toMatch(/if \(typeof renderBirthdayCard === 'function'\) renderBirthdayCard\(\);/);
    expect(runtime).toMatch(/if \(typeof loadAdminBirthdays === 'function'\) loadAdminBirthdays\(\);/);
  });
});
