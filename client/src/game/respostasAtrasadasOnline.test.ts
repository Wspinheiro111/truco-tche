// P3-23-28 (rodada 5 do PR #23): a resposta atrasada a um pedido de reconexão ou de sincronização só
// pode trocar a mesa ativa se for a resposta a um pedido DESTA navegação. Antes, bastava haver QUALQUER
// pedido aberto em que o servidor escolhe a mesa: a resposta atrasada de um pedido antigo era aceita
// só porque outro, mais novo, ainda esperava. Os manipuladores rodam de verdade, extraídos do runtime
// clássico, com as dependências trocadas por espiões.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

const runtime = readFileSync(resolve(process.cwd(), "client/public/game-runtime.js"), "utf8");
const slice = (from: string, to: string) => {
  const start = runtime.indexOf(from);
  const end = runtime.indexOf(to, start);
  expect(start, from).toBeGreaterThan(-1);
  expect(end, to).toBeGreaterThan(start);
  return runtime.slice(start, end);
};
const gateSource = slice("function fromOtherOnlineTable(", "var sioRole = '';");
const stateHandlerSource = slice("sio.on('game_state', (data) => {", "sio.on('round_result'");
const enteredSource = slice("function noteOnlineTableEntered() {", "// Aposenta a conexão da mesa deixada");
const releaseSource = slice("function releaseOnlineTable() {", "function confirmLeaveOnlineMatch()");

type State = Record<string, unknown>;

function world(opts: { room?: string | null } = {}) {
  const effects: string[] = [];
  let handler: ((data: State) => void) | null = null;
  let clock = 5_000_000;
  const spy = (name: string) => () => { effects.push(name); };
  const ctx: Record<string, unknown> = {
    sio: { on: (event: string, fn: (data: State) => void) => { if (event === "game_state") handler = fn; } },
    sioRoom: opts.room ?? null,
    sioRole: opts.room ? "p1" : null,
    sioGameActive: !!opts.room,
    sioGameState: null,
    sioOpponentGracePeriod: null,
    awaitingLeftResult: null,
    awaitingLeftTimer: null,
    window: {},
    Date: { now: () => clock },
    sessionStorage: { removeItem: () => {} },
    document: { getElementById: () => ({ classList: { contains: () => false } }) },
    dropRetiredSocket: () => {},
    scheduleOnlineStateSync: spy("sincroniza"),
    restorePendingOnlineNegotiation: spy("negociacao"),
    showOpponentAwayBanner: spy("faixa-ausente"),
    showConnectionBanner: spy("faixa-conexao"),
    rememberOnlineTableRole: spy("papel"),
    syncOnlineTrickHistory: spy("vazas"),
    clearOnlineResolvedTrick: spy("limpa-vaza"),
    closeOnlineModal: () => {},
    stopOnlineStateSync: spy("para-sondagem"),
    // Rodada 6 do PR #28 (P3-028-R5-01): liberar a mesa também tira o painel das cartas mostradas.
    forgetOnlineShowdown: () => {},
    onlineHandClear: () => {},
    show: (screen: string) => { effects.push(`mostra:${screen}`); },
    onlinePlayLockReconcile: () => {},
    renderOnlineGame: (state: State) => { effects.push(`desenha:${String(state.roomCode)}`); },
  };
  vm.createContext(ctx);
  vm.runInContext(gateSource, ctx);
  vm.runInContext(enteredSource, ctx);
  vm.runInContext(releaseSource, ctx);
  vm.runInContext(stateHandlerSource, ctx);
  // A mesa que o cliente já ocupa ao começar é a primeira navegação (no runtime: logo após restaurar a sessão).
  if (opts.room) vm.runInContext("trackOnlineNavigation();", ctx);
  vm.runInContext("var __tokens = []; function __begin(kind, room) { const t = beginOnlineTableRequest(kind, room); __tokens.push(t); return t.id; } function __end(id) { endOnlineTableRequest(__tokens.find(t => t.id === id)); }", ctx);
  expect(handler, "manipulador de game_state").toBeTypeOf("function");
  const read = (expression: string) => vm.runInContext(expression, ctx);
  return {
    effects,
    /** Um pedido novo (reconnect, ou sync com ou sem mesa nomeada). */
    begin: (kind: "reconnect" | "sync", room?: string) => read(`__begin(${JSON.stringify(kind)}, ${room ? JSON.stringify(room) : "null"})`) as string,
    /** O servidor respondeu (o estado chega antes da resposta) e o pedido termina. */
    end: (id: string) => { read(`__end(${JSON.stringify(id)})`); },
    /** O estado que o servidor manda como resposta a um pedido. */
    answer: (roomCode: string, requestId: string | undefined, extra: State = {}) => handler!({ roomCode, requestId, synchronized: true, myRole: "p1", version: 1, phase: "playing", ...extra }),
    /** Um estado qualquer (sem ser resposta). */
    push: (data: State) => handler!(data),
    /** A navegação do cliente: sai da mesa de vez (volta ao lobby). */
    leave: () => { read("releaseOnlineTable()"); },
    /** Entra na mesa por outro caminho (partida encontrada, convite aceito): a mesa ativa muda. */
    enter: (code: string) => { read(`sioRoom = ${JSON.stringify(code)}; sioGameActive = true; noteOnlineTableEntered();`); },
    advance: (ms: number) => { clock += ms; },
    drop: () => { read("onlineTableRequests.clear()"); },
    room: () => read("sioRoom") as string | null,
    state: () => read("sioGameState") as State | null,
    gen: () => read("onlineNavigationGen") as number,
  };
}

describe("P3-23-28: a resposta tem de ser a de um pedido desta navegação", () => {
  it("duas reconexões abertas ao mesmo tempo, respostas invertidas: a resposta que chega primeiro entra; a atrasada da outra mesa não volta", () => {
    const w = world({ room: null });
    const first = w.begin("reconnect");
    const second = w.begin("reconnect");
    // O servidor responde ao SEGUNDO pedido primeiro (a mesa B); a mesa ativa passa a ser B.
    w.answer("MESAB1", second);
    w.end(second);
    expect(w.room()).toBe("MESAB1");
    expect(w.state()?.roomCode).toBe("MESAB1");
    // A resposta do PRIMEIRO pedido (mesa A) chega depois: pertence a uma navegação que já passou.
    w.answer("MESAA1", first, { version: 9 });
    expect(w.room()).toBe("MESAB1");
    expect(w.state()?.roomCode).toBe("MESAB1");
    expect(w.effects).not.toContain("desenha:MESAA1");
  });

  it("o mesmo pedido, na ordem normal, ainda funciona: a mesa pedida entra e o pedido termina", () => {
    const w = world({ room: null });
    const only = w.begin("reconnect");
    w.answer("MESAA1", only);
    w.end(only);
    expect(w.room()).toBe("MESAA1");
    expect(w.effects).toContain("desenha:MESAA1");
    expect(w.effects).toContain("mostra:online-game");
  });

  it("A → B → A: a resposta atrasada de um pedido feito quando a mesa era A não a traz de volta depois de B", () => {
    const w = world({ room: null });
    // Pedido de reconexão feito quando o cliente ainda não tinha mesa (primeira navegação).
    const pendingFromFirstNavigation = w.begin("reconnect");
    w.enter("MESAA1");
    w.answer("MESAA1", undefined, { synchronized: false });
    // O jogador sai de A de vez e entra em B.
    w.leave();
    w.enter("MESAB1");
    expect(w.room()).toBe("MESAB1");
    // Nenhum pedido novo foi aberto: a resposta atrasada (mesa A) não é de pedido desta navegação.
    w.answer("MESAA1", pendingFromFirstNavigation, { version: 50 });
    expect(w.room()).toBe("MESAB1");
    // Mesmo sem número (servidor antigo), o pedido aberto é de outra navegação: não vale.
    w.answer("MESAA1", undefined, { version: 51 });
    expect(w.room()).toBe("MESAB1");
    expect(w.effects).not.toContain("desenha:MESAA1:51");
  });

  it("depois de B, uma reconexão PEDIDA agora (navegação atual) traz a mesa A de volta, com o número do pedido novo", () => {
    const w = world({ room: null });
    w.enter("MESAA1");
    w.leave();
    w.enter("MESAB1");
    w.leave();
    // O cliente não tem mesa; pede a reconexão (a página recarregou): o servidor devolve A.
    const fresh = w.begin("reconnect");
    w.answer("MESAA1", fresh, { version: 3 });
    expect(w.room()).toBe("MESAA1");
  });

  it("saída definitiva: o pedido que estava aberto ao sair não autoriza a resposta atrasada da mesa deixada", () => {
    const w = world({ room: "MESAA1" });
    // Sincronização sem mesa nomeada, feita enquanto o jogador ainda estava na mesa A.
    const pending = w.begin("sync");
    w.leave();
    expect(w.room()).toBeNull();
    w.answer("MESAA1", pending, { version: 77 });
    expect(w.room()).toBeNull();
    expect(w.effects.filter(effect => effect.startsWith("desenha:"))).toEqual([]);
    expect(w.effects).not.toContain("mostra:online-game");
  });

  it("nova partida com recuperação pendente: o pedido de recuperação da partida anterior não deixa a resposta atrasada voltar a ela", () => {
    const w = world({ room: "PARTIDA1" });
    const recovery = w.begin("sync");
    // A partida termina e o jogador entra numa partida nova (outra sala): a navegação muda.
    w.leave();
    w.enter("PARTIDA2");
    expect(w.room()).toBe("PARTIDA2");
    // A resposta da recuperação da partida 1 chega agora.
    w.answer("PARTIDA1", recovery, { version: 40 });
    expect(w.room()).toBe("PARTIDA2");
    expect(w.state()).toBeNull();
  });

  it("resposta antiga com um pedido NOVO e válido aberto: o pedido novo não autoriza a resposta do antigo", () => {
    const w = world({ room: null });
    const old = w.begin("reconnect");
    w.enter("MESAB1");
    w.leave();
    // Um pedido novo, desta navegação, ainda está aberto.
    const fresh = w.begin("reconnect");
    w.answer("MESAA1", old, { version: 12 });
    expect(w.room()).toBeNull();
    // A resposta do pedido novo, essa sim, entra.
    w.answer("MESAC1", fresh, { version: 2 });
    expect(w.room()).toBe("MESAC1");
  });

  it("resposta com número que nenhum pedido aberto tem (desconhecido, repetido ou já encerrado) não troca a mesa", () => {
    const w = world({ room: null });
    const only = w.begin("reconnect");
    w.answer("MESAA1", "r999-zzzz");
    expect(w.room()).toBeNull();
    w.answer("MESAA1", only);
    w.end(only);
    expect(w.room()).toBe("MESAA1");
    // Sai e repete a resposta já respondida: o pedido terminou e não vale de novo.
    w.leave();
    w.answer("MESAA1", only, { version: 30 });
    expect(w.room()).toBeNull();
  });

  it("a sincronização que nomeia a mesa (a periódica) nunca escolhe mesa, nem com o número certo", () => {
    const w = world({ room: null });
    const named = w.begin("sync", "MESAA1");
    w.answer("MESAA1", named);
    expect(w.room()).toBeNull();
    // Sem mesa nomeada (o servidor escolhe), vale.
    const open = w.begin("sync");
    w.answer("MESAA1", open);
    expect(w.room()).toBe("MESAA1");
  });

  it("servidor antigo (a resposta sem número): vale se houver pedido desta navegação aberto, e só então", () => {
    const w = world({ room: null });
    w.answer("MESAA1", undefined);
    expect(w.room()).toBeNull();
    const request = w.begin("reconnect");
    w.answer("MESAA1", undefined);
    expect(w.room()).toBe("MESAA1");
    w.end(request);
  });

  it("a conexão que cai descarta os pedidos abertos: a resposta que chegar depois não troca a mesa", () => {
    const w = world({ room: null });
    const request = w.begin("reconnect");
    w.drop();
    w.answer("MESAA1", request);
    expect(w.room()).toBeNull();
  });

  it("o pedido expira em 15 s: a resposta tardia não troca a mesa", () => {
    const w = world({ room: null });
    const request = w.begin("reconnect");
    w.advance(15_001);
    w.answer("MESAA1", request);
    expect(w.room()).toBeNull();
    const again = w.begin("reconnect");
    w.advance(14_000);
    w.answer("MESAA1", again);
    expect(w.room()).toBe("MESAA1");
  });

  it("o estado da própria mesa ativa continua entrando, com ou sem número (a correlação só vale para trocar de mesa)", () => {
    const w = world({ room: "MESAA1" });
    w.push({ roomCode: "MESAA1", version: 5, phase: "playing", myRole: "p1" });
    w.answer("MESAA1", "r123-qualquer", { version: 6 });
    expect(w.state()?.version).toBe(6);
    expect(w.room()).toBe("MESAA1");
  });

  it("a geração da navegação sobe quando a mesa ativa muda (entrar em outra, sair), e só então", () => {
    const w = world({ room: null });
    const start = w.gen();
    w.enter("MESAA1");
    expect(w.gen()).toBe(start + 1);
    // Mesmo estado, mesma mesa: a geração não muda.
    w.answer("MESAA1", undefined, { synchronized: false });
    w.enter("MESAA1");
    expect(w.gen()).toBe(start + 1);
    w.leave();
    expect(w.gen()).toBe(start + 2);
    w.enter("MESAB1");
    expect(w.gen()).toBe(start + 3);
  });
});

describe("P3-23-28: todo pedido de reconexão ou de sincronização leva o número ao servidor", () => {
  it("nenhum emit de reconnect_game ou sync_game_state sai sem requestId", () => {
    const emits = runtime.match(/\.emit\('(?:reconnect_game|sync_game_state)'[^\n]*/g) ?? [];
    expect(emits.length).toBeGreaterThanOrEqual(5);
    for (const line of emits) expect(line, line).toContain("requestId");
  });

  it("o estado de resposta só decide a mesa pelo pedido: o manipulador de game_state usa mayChooseOnlineTable com o número", () => {
    expect(stateHandlerSource).toContain("mayChooseOnlineTable(data.requestId)");
  });

  it("toda mudança de sioRoom avisa a navegação: quem limpa a mesa chama trackOnlineNavigation, quem entra numa chama noteOnlineTableEntered", () => {
    const lines = runtime.split("\n");
    const problems: string[] = [];
    lines.forEach((line, index) => {
      const assign = line.match(/\bsioRoom = ([^;]+);/);
      if (!assign || /^\s*(var|let|const) sioRoom\b/.test(line) || /^\s*\/\//.test(line)) return;
      const around = lines.slice(index, index + 4).join("\n");
      const clears = /^(null|'')$/.test(assign[1].trim());
      const restored = /sessionStorage\.getItem/.test(assign[1]);
      const ok = clears || restored
        ? /trackOnlineNavigation\(\)/.test(around)
        : /noteOnlineTableEntered\(\)/.test(around);
      if (!ok) problems.push(`${index + 1}: ${line.trim()}`);
    });
    expect(problems).toEqual([]);
  });

  it("o pedido nasce na geração atual da navegação e o número é diferente a cada pedido", () => {
    const w = world({ room: null });
    const a = w.begin("reconnect");
    const b = w.begin("reconnect");
    expect(a).toMatch(/^r\d+-[a-z0-9]+$/);
    expect(b).toMatch(/^r\d+-[a-z0-9]+$/);
    expect(a).not.toBe(b);
  });
});
