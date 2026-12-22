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
  disabled = false;
  atributos: Record<string, string> = {};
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
  setAttribute(nome: string, valor: string) { this.atributos[nome] = valor; }
}

function achar(raizes: El[], id: string): El | null {
  for (const r of raizes) {
    if (r.id === id) return r;
    const f = achar(r.children, id);
    if (f) return f;
  }
  return null;
}

/** Resposta que o teste solta quando quiser (para pedidos que se cruzam). */
function adiada() {
  let resolver!: (v: unknown) => void, recusar!: (e: Error) => void;
  const promessa = new Promise((ok, erro) => { resolver = ok; recusar = erro; });
  return { promessa, resolver, recusar };
}
const respirar = () => new Promise(ok => setImmediate(ok));
const DONA = 7; // id da conta do perfil aberto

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
  const sessao: { conta: { id: number; name: string } | null } = { conta: opcoes.logado === false ? null : { id: DONA, name: "Ana" } };
  let refrescou = 0;
  const ctx: Record<string, unknown> = {
    document: { getElementById: (id: string) => achar(raizes, id), createElement: (t: string) => new El(t) },
    localStorage: { getItem: () => (sessao.conta ? JSON.stringify(sessao.conta) : null) },
    trpcQuery: async (caminho: string, entrada?: unknown) => {
      chamadas.push({ tipo: "q", caminho, entrada });
      const r = resp.query[caminho];
      if (r instanceof Error) throw r;
      return r; // uma promessa adiada() fica pendente até o teste soltar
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
  const campos = () => ["bd-date", "bd-show", "bd-save", "bd-remove"].map(id => achar(raizes, id)!);
  return { els, raizes, chamadas, resp, sessao, run, campos, refrescou: () => refrescou };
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
    await t.run<Promise<void>>("renderBirthdayCard(7)");
    expect(achar(t.raizes, "bd-date")!.value).toBe("1990-05-17");
    expect(achar(t.raizes, "bd-show")!.checked).toBe(true);
    expect(achar(t.raizes, "bd-date")!.type).toBe("date");
    expect(t.chamadas).toEqual([{ tipo: "q", caminho: "birthday.getMine", entrada: { expectedUserId: DONA } }]);
    expect(t.campos().map(c => c.disabled)).toEqual([false, false, false, false]);
    expect(achar(t.raizes, "bd-msg")!.atributos.role).toBe("status"); // o leitor de tela anuncia "Salvo"
  });

  it("o texto da autorização diz o que aparece e o que nunca aparece", async () => {
    const t = tela();
    t.resp.query["birthday.getMine"] = { birthDate: null, showOnMural: false };
    await t.run<Promise<void>>("renderBirthdayCard(7)");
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
    await t.run<Promise<void>>("renderBirthdayCard(7)");
    achar(t.raizes, "bd-date")!.value = "1990-05-17";
    achar(t.raizes, "bd-show")!.checked = true;
    await t.run<Promise<void>>("saveMyBirthday()");
    expect(t.chamadas.find(c => c.tipo === "m")).toMatchObject({ caminho: "birthday.saveMine", entrada: { birthDate: "1990-05-17", showOnMural: true, expectedUserId: DONA } });
    expect(achar(t.raizes, "bd-msg")!.textContent).toContain("Salvo");
    expect(t.refrescou()).toBe(1);
  });

  it("sem marcar a autorização, salvar manda showOnMural falso e diz que ninguém vê a data", async () => {
    const t = tela();
    t.resp.query["birthday.getMine"] = { birthDate: null, showOnMural: false };
    t.resp.query["birthday.thisWeek"] = [];
    await t.run<Promise<void>>("renderBirthdayCard(7)");
    achar(t.raizes, "bd-date")!.value = "1990-05-17";
    await t.run<Promise<void>>("saveMyBirthday()");
    expect(t.chamadas.find(c => c.tipo === "m")).toMatchObject({ caminho: "birthday.saveMine", entrada: { birthDate: "1990-05-17", showOnMural: false, expectedUserId: DONA } });
    expect(achar(t.raizes, "bd-msg")!.textContent).toContain("Ningu\u00e9m al\u00e9m de voc\u00ea");
  });

  it("sem data escolhida não chama o servidor", async () => {
    const t = tela();
    t.resp.query["birthday.getMine"] = { birthDate: null, showOnMural: false };
    await t.run<Promise<void>>("renderBirthdayCard(7)");
    await t.run<Promise<void>>("saveMyBirthday()");
    expect(t.chamadas.some(c => c.tipo === "m")).toBe(false);
    expect(achar(t.raizes, "bd-msg")!.textContent).toContain("Escolha a data");
  });

  it("recusa do servidor (menor de idade) aparece como mensagem, sem Home atualizada", async () => {
    const t = tela();
    t.resp.query["birthday.getMine"] = { birthDate: null, showOnMural: false };
    t.resp.mutation["birthday.saveMine"] = new Error("O mural de aniversariantes é só para maiores de 18 anos. Nada foi guardado.");
    await t.run<Promise<void>>("renderBirthdayCard(7)");
    achar(t.raizes, "bd-date")!.value = "2015-01-01";
    await t.run<Promise<void>>("saveMyBirthday()");
    expect(achar(t.raizes, "bd-msg")!.textContent).toContain("maiores de 18 anos");
    expect(t.refrescou()).toBe(0);
  });

  it("remover limpa os campos e chama birthday.removeMine", async () => {
    const t = tela();
    t.resp.query["birthday.getMine"] = { birthDate: "1990-05-17", showOnMural: true };
    t.resp.query["birthday.thisWeek"] = [];
    await t.run<Promise<void>>("renderBirthdayCard(7)");
    await t.run<Promise<void>>("removeMyBirthday()");
    expect(t.chamadas.find(c => c.tipo === "m")).toMatchObject({ caminho: "birthday.removeMine", entrada: { expectedUserId: DONA } });
    expect(achar(t.raizes, "bd-date")!.value).toBe("");
    expect(achar(t.raizes, "bd-show")!.checked).toBe(false);
  });
});

describe("aniversário no perfil: pedidos que se cruzam", () => {
  const vazio = { birthDate: null, showOnMural: false };

  it("enquanto a data guardada não chega, nada pode ser salvo nem removido", async () => {
    const t = tela();
    const carga = adiada();
    t.resp.query["birthday.getMine"] = carga.promessa;
    const cartao = t.run<Promise<void>>("renderBirthdayCard(7)");
    expect(t.campos().map(c => c.disabled)).toEqual([true, true, true, true]);
    achar(t.raizes, "bd-date")!.value = "1990-05-17";
    await t.run<Promise<void>>("saveMyBirthday()");
    await t.run<Promise<void>>("removeMyBirthday()");
    expect(t.chamadas.some(c => c.tipo === "m")).toBe(false);
    carga.resolver({ birthDate: "1985-01-02", showOnMural: true });
    await cartao;
    expect(t.campos().map(c => c.disabled)).toEqual([false, false, false, false]);
    expect(achar(t.raizes, "bd-date")!.value).toBe("1985-01-02");
  });

  it("se a carga falha, o cartão continua travado e manda atualizar", async () => {
    const t = tela();
    t.resp.query["birthday.getMine"] = new Error("rede caiu");
    await t.run<Promise<void>>("renderBirthdayCard(7)");
    expect(t.campos().every(c => c.disabled)).toBe(true);
    expect(achar(t.raizes, "bd-msg")!.textContent).toContain("Toque em Atualizar");
    expect(runtime).toContain('<button onclick="renderProfile()"'); // o botão Atualizar do perfil, logo abaixo do cartão
  });

  it("toque duplo em Salvar manda um pedido só, com o que estava na tela no toque", async () => {
    const t = tela();
    t.resp.query["birthday.getMine"] = vazio;
    t.resp.query["birthday.thisWeek"] = [];
    await t.run<Promise<void>>("renderBirthdayCard(7)");
    const gravacao = adiada();
    t.resp.mutation["birthday.saveMine"] = gravacao.promessa;
    achar(t.raizes, "bd-date")!.value = "1990-05-17";
    achar(t.raizes, "bd-show")!.checked = false;
    const primeiro = t.run<Promise<void>>("saveMyBirthday()");
    expect(t.campos().every(c => c.disabled)).toBe(true);
    achar(t.raizes, "bd-show")!.checked = true; // mexido por fora durante o pedido
    await t.run<Promise<void>>("saveMyBirthday()");
    await t.run<Promise<void>>("removeMyBirthday()");
    gravacao.resolver({ success: true });
    await primeiro;
    expect(t.chamadas.filter(c => c.tipo === "m")).toEqual([
      { tipo: "m", caminho: "birthday.saveMine", entrada: { birthDate: "1990-05-17", showOnMural: false, expectedUserId: DONA } },
    ]);
    expect(achar(t.raizes, "bd-msg")!.textContent).toContain("Ninguém além de você"); // fala do que foi salvo
    expect(t.campos().every(c => !c.disabled)).toBe(true);
  });

  it("recusa do servidor devolve os campos para corrigir (salvar e remover)", async () => {
    const t = tela();
    t.resp.query["birthday.getMine"] = { birthDate: "1990-05-17", showOnMural: true };
    await t.run<Promise<void>>("renderBirthdayCard(7)");
    t.resp.mutation["birthday.saveMine"] = new Error("A conta deste navegador mudou. Feche e abra o perfil de novo.");
    t.resp.mutation["birthday.removeMine"] = new Error("sem rede");
    await t.run<Promise<void>>("saveMyBirthday()");
    expect(achar(t.raizes, "bd-msg")!.textContent).toContain("A conta deste navegador mudou");
    await t.run<Promise<void>>("removeMyBirthday()");
    expect(achar(t.raizes, "bd-msg")!.textContent).toContain("sem rede");
    expect(achar(t.raizes, "bd-date")!.value).toBe("1990-05-17"); // não apagou da tela o que não foi removido
    expect(t.campos().every(c => !c.disabled)).toBe(true);
    expect(t.refrescou()).toBe(0);
  });

  it("troca de conta: a data da conta anterior, que chega atrasada, não entra no cartão da nova", async () => {
    const t = tela();
    const daAna = adiada();
    t.resp.query["birthday.getMine"] = daAna.promessa;
    const cartaoAna = t.run<Promise<void>>("renderBirthdayCard(7)");
    t.sessao.conta = { id: 8, name: "Beto" };
    t.run("onBirthdayAccountChanged()");
    expect(t.els.perfil.children).toEqual([]);
    t.resp.query["birthday.getMine"] = vazio;
    await t.run<Promise<void>>("renderBirthdayCard(8)");
    daAna.resolver({ birthDate: "1985-01-02", showOnMural: true });
    await cartaoAna;
    expect(achar(t.raizes, "bd-date")!.value).toBe("");
    expect(achar(t.raizes, "bd-show")!.checked).toBe(false);
    achar(t.raizes, "bd-date")!.value = "1991-02-03";
    await t.run<Promise<void>>("saveMyBirthday()");
    expect(t.chamadas.filter(c => c.tipo === "m")).toEqual([
      { tipo: "m", caminho: "birthday.saveMine", entrada: { birthDate: "1991-02-03", showOnMural: false, expectedUserId: 8 } },
    ]);
  });

  it("troca de conta com uma gravação a caminho: sucesso ou erro da anterior não escreve no cartão da nova", async () => {
    for (const [fim, acao] of [["ok", "saveMyBirthday()"], ["erro", "saveMyBirthday()"], ["ok", "removeMyBirthday()"], ["erro", "removeMyBirthday()"]] as const) {
      const t = tela();
      t.resp.query["birthday.getMine"] = { birthDate: "1990-05-17", showOnMural: true };
      t.resp.query["birthday.thisWeek"] = [];
      await t.run<Promise<void>>("renderBirthdayCard(7)");
      const pedido = adiada();
      t.resp.mutation["birthday.saveMine"] = pedido.promessa;
      t.resp.mutation["birthday.removeMine"] = pedido.promessa;
      const daAna = t.run<Promise<void>>(acao);
      t.sessao.conta = { id: 8, name: "Beto" };
      t.run("onBirthdayAccountChanged()");
      const cargaBeto = adiada();
      t.resp.query["birthday.getMine"] = cargaBeto.promessa;
      const cartaoBeto = t.run<Promise<void>>("renderBirthdayCard(8)");
      if (fim === "ok") pedido.resolver({ success: true }); else pedido.recusar(new Error("falhou"));
      await daAna;
      expect(achar(t.raizes, "bd-msg")!.textContent).toBe("");
      expect(t.campos().every(c => c.disabled)).toBe(true); // o cartão do Beto continua esperando a data dele
      cargaBeto.resolver({ birthDate: "1991-02-03", showOnMural: false });
      await cartaoBeto;
      expect(achar(t.raizes, "bd-date")!.value).toBe("1991-02-03");
    }
  });
});

describe("aniversariantes: entrada, saída e respostas atrasadas", () => {
  const semana = [{ firstName: "Beto", day: 14, month: 12, weekday: 1, isToday: false }];

  it("sair da conta limpa a faixa, o cartão e o painel; entrar de novo traz a faixa", async () => {
    const t = tela();
    t.resp.query["birthday.thisWeek"] = semana;
    t.resp.query["birthday.getMine"] = { birthDate: "1990-05-17", showOnMural: true };
    t.resp.query["birthday.adminOverview"] = { registered: 2, visible: 1, week: semana };
    await t.run<Promise<void>>("refreshHomeBirthdays()");
    await t.run<Promise<void>>("renderBirthdayCard(7)");
    await t.run<Promise<void>>("loadAdminBirthdays()");
    expect(t.els.box.hidden).toBe(false);
    t.sessao.conta = null;
    t.run("onBirthdayAccountChanged()");
    await respirar();
    expect(t.els.box.hidden).toBe(true);
    expect([t.els.list, t.els.perfil, t.els.listaAdmin].map(e => e.children.length)).toEqual([0, 0, 0]);
    expect(t.els.contagem.textContent).toBe("");
    t.sessao.conta = { id: 8, name: "Beto" };
    t.run("onBirthdayAccountChanged()");
    await respirar();
    expect(t.els.box.hidden).toBe(false);
    expect(itens(t.els.list).map(i => i.nome)).toEqual(["Beto"]);
  });

  it("saiu da conta em outra aba com a lista a caminho: a faixa não abre", async () => {
    const t = tela();
    const pedido = adiada();
    t.resp.query["birthday.thisWeek"] = pedido.promessa;
    const faixa = t.run<Promise<void>>("refreshHomeBirthdays()");
    t.sessao.conta = null; // só o armazenamento mudou; esta aba ainda não foi avisada
    pedido.resolver(semana);
    await faixa;
    expect(t.els.box.hidden).toBe(true);
    expect(t.els.list.children).toEqual([]);
  });

  it("a resposta (ou o erro) de um pedido antigo não troca a lista mais nova", async () => {
    for (const fim of ["ok", "erro"]) {
      const t = tela();
      const antigo = adiada();
      t.resp.query["birthday.thisWeek"] = antigo.promessa;
      const primeiro = t.run<Promise<void>>("refreshHomeBirthdays()");
      t.resp.query["birthday.thisWeek"] = semana;
      await t.run<Promise<void>>("refreshHomeBirthdays()");
      if (fim === "ok") antigo.resolver([{ ...semana[0], firstName: "Antigo" }]); else antigo.recusar(new Error("tarde"));
      await primeiro;
      expect(t.els.box.hidden).toBe(false);
      expect(itens(t.els.list).map(i => i.nome)).toEqual(["Beto"]);
    }
  });

  it("falha depois de uma lista boa: a faixa fecha e não guarda nomes antigos", async () => {
    const t = tela();
    t.resp.query["birthday.thisWeek"] = semana;
    await t.run<Promise<void>>("refreshHomeBirthdays()");
    t.resp.query["birthday.thisWeek"] = new Error("rede caiu");
    await t.run<Promise<void>>("refreshHomeBirthdays()");
    expect(t.els.box.hidden).toBe(true);
    expect(t.els.list.children).toEqual([]);
  });

  it("painel: duas cargas ao mesmo tempo não repetem a lista, e a carga de antes da troca de conta não aparece", async () => {
    const t = tela();
    const a = adiada(), b = adiada(), c = adiada();
    const dados = { registered: 2, visible: 1, week: semana };
    t.resp.query["birthday.adminOverview"] = a.promessa;
    const p1 = t.run<Promise<void>>("loadAdminBirthdays()");
    t.resp.query["birthday.adminOverview"] = b.promessa;
    const p2 = t.run<Promise<void>>("loadAdminBirthdays()");
    b.resolver(dados);
    a.resolver(dados);
    await Promise.all([p1, p2]);
    expect(t.els.listaAdmin.children).toHaveLength(1);
    t.resp.query["birthday.adminOverview"] = c.promessa;
    const p3 = t.run<Promise<void>>("loadAdminBirthdays()");
    t.run("onBirthdayAccountChanged()");
    c.resolver(dados);
    await p3;
    expect(t.els.contagem.textContent).toBe("");
    expect(t.els.listaAdmin.children).toEqual([]);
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
    expect(runtime).toMatch(/if \(typeof renderBirthdayCard === 'function'\) renderBirthdayCard\(profile\.id\);/);
    expect(runtime).toMatch(/if \(typeof loadAdminBirthdays === 'function'\) loadAdminBirthdays\(\);/);
  });

  it("a saveLocalUser de verdade avisa os aniversariantes quando a conta muda, e só quando muda", () => {
    const inicio = runtime.indexOf("  window.saveLocalUser = function(u, origem) {");
    const trecho = runtime.slice(inicio, runtime.indexOf("\n})();", inicio));
    expect(inicio).toBeGreaterThan(0);
    let avisos = 0;
    const ctx = vm.createContext({
      window: {}, localUser: { id: 7, name: "Ana" },
      localStorage: { setItem: () => {}, removeItem: () => {} },
      cpuSaveSessionLocal: () => {}, cpuSaveSessionChecked: () => {}, updateHomeCTA: () => {}, updateLoggedScreen: () => {},
      onBirthdayAccountChanged: () => { avisos += 1; },
      console, String, JSON,
    });
    vm.runInContext(trecho, ctx);
    const salvar = (u: unknown, origem?: string) => vm.runInContext(`window.saveLocalUser(${JSON.stringify(u)}, ${JSON.stringify(origem)})`, ctx);
    salvar({ id: 7, name: "Ana Souza" }); // mesma conta, dados atualizados
    expect(avisos).toBe(0);
    salvar(null); // saída
    expect(avisos).toBe(1);
    salvar({ id: 8, name: "Beto" }, "outra-aba"); // entrada vinda de outra aba
    expect(avisos).toBe(2);
    salvar({ id: 7, name: "Ana" }); // troca direta de conta
    expect(avisos).toBe(3);
  });

  it("a política de privacidade conta o que é guardado, o que aparece e como tirar", () => {
    const inicio = markup.indexOf("Privacidade e LGPD");
    const politica = markup.slice(inicio, markup.indexOf("canal de privacidade", inicio));
    expect(politica).toContain("data de nascimento");
    expect(politica).toContain("maiores de 18 anos");
    expect(politica).toContain("primeiro nome e o dia do aniversário, nunca o ano nem a idade, e só se você autorizar");
    expect(politica).toContain("remover a data quando quiser");
  });
});
