// Histórico das vazas no online (runtime clássico em client/public/game-runtime.js).
// Roda o trecho do histórico num contexto isolado, com um DOM mínimo, e confere os
// achados da auditoria do PR 15: numeração depois de recarregar, isolamento por sala e
// mão, atualização imediata nas duplas, legenda da carta quando a imagem falha, quem é
// mão para o leitor de tela, faixa do Truco com nome comprido e o script antigo das cartas.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

const runtime = readFileSync(resolve(process.cwd(), "client/public/game-runtime.js"), "utf8");
const css = readFileSync(resolve(process.cwd(), "client/src/game/game.css"), "utf8");

type FakeEl = {
  id?: string; className: string; textContent: string; dataset: Record<string, string>;
  children: FakeEl[]; append: (...c: FakeEl[]) => void; appendChild: (c: FakeEl) => FakeEl;
  replaceChildren: (...c: FakeEl[]) => void;
};
function el(id?: string): FakeEl {
  const e: FakeEl = {
    id, className: "", textContent: "", dataset: {}, children: [],
    append: (...c) => { e.children.push(...c); },
    appendChild: c => { e.children.push(c); return c; },
    replaceChildren: (...c) => { e.children = c; },
  };
  return e;
}
const walk = (e: FakeEl): FakeEl[] => [e, ...e.children.flatMap(walk)];

// Trecho do histórico: do comentário das vazas até o temporizador da vaza resolvida.
function loadHistory() {
  const start = runtime.indexOf("// Vazas já jogadas na mão atual");
  const end = runtime.indexOf("window._ogResolvedTrickTimer", start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const nodes: Record<string, FakeEl> = { "og-won": el("og-won"), "og-won-team": el("og-won-team") };
  const context: Record<string, unknown> = {
    window: {} as Record<string, unknown>,
    sioGameState: null,
    document: { getElementById: (id: string) => nodes[id] || null, createElement: () => el() },
    renderReadableCard: () => {},
  };
  vm.createContext(context);
  vm.runInContext(runtime.slice(start, end), context);
  const call = (fn: string, ...args: unknown[]) => (vm.runInContext(fn, context) as (...a: unknown[]) => unknown)(...args);
  const tags = (id = "og-won") => walk(nodes[id]).filter(n => n.className === "g2-trick-tag").map(n => n.textContent);
  return { context, call, tags };
}

const card = (rank: number, suit: string) => ({ id: suit + rank, rank, suit, tv: rank });
const duo = (roundWins: string[], extra: Record<string, unknown> = {}) => ({
  myRole: "p1", opponentName: "Gaudério", roomCode: "SALA1", handMano: "p2", roundWins, ...extra,
});
const trick = (roundWins: string[], result: string) => ({
  result, roundWins, cards: [{ card: card(3, "Ouros"), player: "p1" }, { card: card(2, "Copas"), player: "p2" }],
});

describe("histórico das vazas no online", () => {
  it("depois de recarregar na 1ª vaza, a vaza seguinte continua sendo a 2ª (P2-15-01)", () => {
    const { call, tags } = loadHistory();
    // Recarregou: a 1ª vaza (ganha por p1) não está guardada. Chega o resultado da 2ª.
    const state = duo(["p1", "p2"]);
    call("rememberOnlineTrick", trick(["p1", "p2"], "p2"), state);
    call("renderOnlineDoneTricks", state, null);
    expect(tags()).toEqual(["2ª vaza: Gaudério"]);
  });

  it("numera as vazas guardadas pelo número de cada uma", () => {
    const { call, tags } = loadHistory();
    call("rememberOnlineTrick", trick(["p1"], "p1"), duo(["p1"]));
    call("rememberOnlineTrick", trick(["p1", "p2"], "p2"), duo(["p1", "p2"]));
    call("renderOnlineDoneTricks", duo(["p1", "p2"]), null);
    expect(tags()).toEqual(["1ª vaza: tua", "2ª vaza: Gaudério"]);
  });

  it("não leva vazas de uma sala ou de uma mão para outra (P3-15-01)", () => {
    const { call, tags } = loadHistory();
    call("rememberOnlineTrick", trick(["p1"], "p1"), duo(["p1"]));
    // Outra sala, com uma vaza também ganha por p1: não mostra a vaza da sala anterior.
    call("renderOnlineDoneTricks", duo(["p1"], { roomCode: "SALA2" }), null);
    expect(tags()).toEqual([]);
    // Mesma sala, outra mão (mudou quem é mão): também não.
    call("rememberOnlineTrick", trick(["p1"], "p1"), duo(["p1"]));
    call("renderOnlineDoneTricks", duo(["p1"], { handMano: "p1" }), null);
    expect(tags()).toEqual([]);
  });

  it("nas duplas, a vaza entra no histórico assim que o resultado chega, sem redesenhar a mesa (P2-15-02)", () => {
    const start = runtime.indexOf("sio.on('round_result'");
    const handler = runtime.slice(start, runtime.indexOf("});", start));
    expect(handler).toContain("rememberOnlineTrick(data, sioGameState)");
    expect(handler).toContain("if (data.teamGame && sioGameState && sioGameState.isTeamGame) renderOnlineDoneTricks(sioGameState, sioGameState);");
    // A mesa inteira não é redesenhada aqui nas duplas: o relógio da jogada segue.
    expect(handler).not.toMatch(/if \(data\.teamGame[^\n]*renderOnlineGame\(/);

    const { call, tags } = loadHistory();
    const team = { isTeamGame: true, myRole: "p1", team: "A", roomCode: "T1", handMano: "p4", roundWins: ["A"],
      participants: [{ role: "p1", userName: "Will" }, { role: "p3", userName: "Prenda" }] };
    call("rememberOnlineTrick", { result: "A", roundWins: ["A"], teamGame: true, cards: [
      { card: card(3, "Ouros"), player: "p1", team: "A" }, { card: card(2, "Copas"), player: "p2", team: "B" }] }, team);
    call("renderOnlineDoneTricks", team, team);
    expect(tags("og-won-team")).toEqual(["1ª vaza: nossa"]);
  });
});

// Rodada 3 (P3-15-01 residual): quem é mão e a vira se repetem ao longo da partida, então
// o histórico só passa por uma retomada quando dá para confirmar que é a mesma mão.
describe("histórico das vazas numa retomada de estado (P3-15-01 residual)", () => {
  // No código antigo não há sincronização por estado: o teste roda igual e a conferência
  // de quais vazas aparecem é o que falha.
  const setup = () => {
    const h = loadHistory();
    const has = (fn: string) => vm.runInContext(`typeof ${fn}`, h.context) === "function";
    const sync = (state: unknown) => { if (has("syncOnlineTrickHistory")) h.call("syncOnlineTrickHistory", state); };
    const gap = () => { if (has("markOnlineTrickGap")) h.call("markOnlineTrickGap"); };
    const show = (state: Record<string, unknown>) => { h.call("renderOnlineDoneTricks", state, null); return h.tags(); };
    return { ...h, sync, gap, show };
  };
  const vira = card(4, "Bastos");
  const hand = (roundWins: string[], score: [number, number], extra: Record<string, unknown> = {}) =>
    duo(roundWins, { score: { p1: score[0], p2: score[1] }, vira, phase: "playing", table: [], myHand: [], ...extra });
  const played = (roundWins: string[], result: string, mine: ReturnType<typeof card>, theirs: ReturnType<typeof card>) => ({
    result, roundWins, cards: [{ card: mine, player: "p1" }, { card: theirs, player: "p2" }],
  });

  it.each([
    ["com o aviso de reconexão", { reconnected: true }],
    // Depois da queda, um estado comum pode chegar antes do de reconexão.
    ["sem aviso, logo depois da queda", {}],
  ])("mesma sala, mesmo jogador mão e mesma vira, mas mãos no meio que não foram vistas: descarta (%s)", (_label, flag) => {
    const { sync, gap, call, show } = setup();
    sync(hand([], [0, 0], { myHand: [card(3, "Ouros"), card(7, "Espadas"), card(5, "Copas")] }));
    const afterFirst = hand(["p1"], [0, 0], { myHand: [card(7, "Espadas"), card(5, "Copas")] });
    sync(afterFirst);
    call("rememberOnlineTrick", played(["p1"], "p1", card(3, "Ouros"), card(2, "Copas")), afterFirst);
    expect(show(afterFirst)).toEqual(["1ª vaza: tua"]);
    // A conexão cai. Duas mãos passam sem este jogador ver; na volta, p2 é mão de novo,
    // a vira é a mesma por acaso e a 1ª vaza também foi de p1. Só o placar denuncia.
    gap();
    const later = hand(["p1"], [2, 1], { ...flag, myHand: [card(6, "Ouros"), card(1, "Bastos")] });
    sync(later);
    expect(show(later)).toEqual([]);
  });

  it("sincronização com placar diferente do último estado visto também descarta", () => {
    const { sync, call, show } = setup();
    const first = hand(["p1"], [0, 0]);
    sync(first);
    call("rememberOnlineTrick", played(["p1"], "p1", card(3, "Ouros"), card(2, "Copas")), first);
    const synced = hand(["p1"], [1, 0], { synchronized: true });
    sync(synced);
    expect(show(synced)).toEqual([]);
  });

  // P3-17-17: com a CPU ocupada, a sincronização periódica chegou com a mão já encerrada
  // (a vaza que fechou a mão e o ponto) antes do aviso dessa vaza; o histórico da mão
  // era apagado e só a última vaza aparecia.
  it("sincronização adiantada com a mão recém-encerrada mantém as vazas da mão (P3-17-17)", () => {
    const { sync, call, show } = setup();
    const first = hand(["p1"], [0, 0], { myHand: [card(7, "Espadas"), card(5, "Copas")] });
    sync(first);
    call("rememberOnlineTrick", played(["p1"], "p1", card(3, "Ouros"), card(2, "Copas")), first);
    const second = hand(["p1", "p2"], [0, 0], { myHand: [card(5, "Copas")] });
    sync(second);
    call("rememberOnlineTrick", played(["p1", "p2"], "p2", card(7, "Espadas"), card(1, "Espadas")), second);
    const ended = hand(["p1", "p2", "p1"], [1, 0], { synchronized: true, phase: "between_hands" });
    sync(ended);
    call("rememberOnlineTrick", played(["p1", "p2", "p1"], "p1", card(5, "Copas"), card(4, "Ouros")), ended);
    expect(show(ended)).toEqual(["1ª vaza: tua", "2ª vaza: Gaudério", "3ª vaza: tua"]);
  });

  it.each([
    ["depois de uma queda", { gap: true, flag: {} }],
    ["na reconexão", { gap: false, flag: { reconnected: true } }],
    ["com duas vazas a mais", { gap: false, flag: {}, skip: true }],
  ])("mão encerrada com placar novo não passa sem conferência %s", (_label, opts: { gap: boolean; flag: Record<string, unknown>; skip?: boolean }) => {
    const { sync, gap, call, show } = setup();
    const first = hand(["p1"], [0, 0], { myHand: [card(7, "Espadas"), card(5, "Copas")] });
    sync(first);
    call("rememberOnlineTrick", played(["p1"], "p1", card(3, "Ouros"), card(2, "Copas")), first);
    if (opts.gap) gap();
    const rounds = opts.skip ? ["p1", "p2", "p1"] : ["p1", "p2"];
    const ended = hand(rounds, [1, 0], { synchronized: true, phase: "between_hands", ...opts.flag });
    sync(ended);
    expect(show(ended)).toEqual([]);
  });

  it("vaza guardada com resultado diferente do que o servidor diz: descarta", () => {
    const { sync, call, show } = setup();
    const state = hand(["p1"], [0, 0]);
    sync(state);
    // O aviso da vaza dizia p2, mas o servidor registra a 1ª vaza para p1.
    call("rememberOnlineTrick", played(["p2"], "p2", card(3, "Ouros"), card(2, "Copas")), state);
    expect(show(state)).toEqual([]);
  });

  it("carta de uma vaza guardada que está na mão, na vira ou na mesa agora: é de outra mão e descarta", () => {
    for (const where of ["myHand", "vira", "table"] as const) {
      const { sync, call, show } = setup();
      const state = hand(["p1"], [0, 0]);
      sync(state);
      call("rememberOnlineTrick", played(["p1"], "p1", card(3, "Ouros"), card(2, "Copas")), state);
      const reused = card(3, "Ouros");
      const now = hand(["p1"], [0, 0], where === "myHand" ? { myHand: [reused] }
        : where === "table" ? { table: [{ card: reused, player: "p2" }] }
        : { vira: reused });
      // Com a vira trocada a chave da mão já é outra; nos outros casos a carta denuncia.
      sync(now);
      expect(show(now)).toEqual([]);
    }
  });

  it("reconexão na mesma mão mantém as vazas que conferem e numera certo", () => {
    const { sync, gap, call, show } = setup();
    const first = hand(["p1"], [0, 0], { myHand: [card(7, "Espadas"), card(5, "Copas")] });
    sync(first);
    call("rememberOnlineTrick", played(["p1"], "p1", card(3, "Ouros"), card(2, "Copas")), first);
    gap();
    // Durante a queda saiu a 2ª vaza; o placar é o mesmo e as cartas conferem.
    const back = hand(["p1", "p2"], [0, 0], { reconnected: true, myHand: [card(5, "Copas")] });
    sync(back);
    expect(show(back)).toEqual(["1ª vaza: tua"]);
    // A 3ª chega ao vivo e entra como 3ª, sem inventar a 2ª que não foi vista.
    const end = hand(["p1", "p2", "p1"], [1, 0], { phase: "between_hands",
      table: [{ card: card(5, "Copas"), player: "p1" }, { card: card(4, "Ouros"), player: "p2" }] });
    sync(end);
    call("rememberOnlineTrick", played(["p1", "p2", "p1"], "p1", card(5, "Copas"), card(4, "Ouros")), end);
    expect(show(end)).toEqual(["1ª vaza: tua", "3ª vaza: tua"]);
  });

  it("ao vivo, a mão inteira fica no histórico até a próxima distribuição", () => {
    const { sync, call, show } = setup();
    sync(hand([], [0, 0]));
    const t1 = hand(["p1"], [0, 0]);
    sync(t1); call("rememberOnlineTrick", played(["p1"], "p1", card(3, "Ouros"), card(2, "Copas")), t1);
    const t2 = hand(["p1", "p2"], [0, 0]);
    sync(t2); call("rememberOnlineTrick", played(["p1", "p2"], "p2", card(6, "Bastos"), card(1, "Espadas")), t2);
    // Fim da mão: o placar sobe e a mesa ainda mostra a 3ª vaza.
    const t3 = hand(["p1", "p2", "p1"], [1, 0], { phase: "between_hands",
      table: [{ card: card(12, "Ouros"), player: "p1" }, { card: card(10, "Copas"), player: "p2" }] });
    sync(t3); call("rememberOnlineTrick", played(["p1", "p2", "p1"], "p1", card(12, "Ouros"), card(10, "Copas")), t3);
    expect(show(t3)).toEqual(["1ª vaza: tua", "2ª vaza: Gaudério", "3ª vaza: tua"]);
    // A sincronização periódica com o mesmo placar não apaga nada.
    sync({ ...t3, synchronized: true });
    expect(show({ ...t3, synchronized: true })).toEqual(["1ª vaza: tua", "2ª vaza: Gaudério", "3ª vaza: tua"]);
    // Nova distribuição: começa vazio.
    const next = hand([], [1, 0], { handMano: "p1" });
    sync(next);
    expect(show(next)).toEqual([]);
  });

  it("troca de sala começa sem vazas", () => {
    const { sync, call, show } = setup();
    const state = hand(["p1"], [0, 0]);
    sync(state);
    call("rememberOnlineTrick", played(["p1"], "p1", card(3, "Ouros"), card(2, "Copas")), state);
    const other = hand(["p1"], [0, 0], { roomCode: "SALA2", reconnected: true });
    sync(other);
    expect(show(other)).toEqual([]);
  });

  it("nas duplas, a última vaza guardada precisa conferir com a que o servidor manda", () => {
    const { sync, call, tags } = setup();
    const base = { isTeamGame: true, myRole: "p1", team: "A", roomCode: "T1", handMano: "p4", vira, phase: "playing",
      score: { A: 0, B: 0 }, table: [], myHand: [], participants: [{ role: "p1", userName: "Will" }, { role: "p2", userName: "Prenda" }] };
    const ours = [{ card: card(3, "Ouros"), player: "p1", team: "A" }, { card: card(2, "Copas"), player: "p2", team: "B" }];
    const good = { ...base, roundWins: ["A"], lastTrick: { cards: ours, result: "A", winningPlayer: "p1" } };
    sync(good);
    call("rememberOnlineTrick", { result: "A", roundWins: ["A"], teamGame: true, cards: ours }, good);
    call("renderOnlineDoneTricks", good, good);
    expect(tags("og-won-team")).toEqual(["1ª vaza: nossa"]);
    // O servidor diz que a última vaza foi outra (outras cartas): o guardado não vale.
    const other = { ...good, lastTrick: { cards: [{ card: card(7, "Espadas"), player: "p1", team: "A" },
      { card: card(6, "Copas"), player: "p2", team: "B" }], result: "A", winningPlayer: "p1" } };
    sync(other);
    call("renderOnlineDoneTricks", other, other);
    expect(tags("og-won-team")).toEqual([]);
  });

  it("o runtime sincroniza o histórico a cada estado, marca a queda e limpa ao começar partida", () => {
    const stateHandler = runtime.slice(runtime.indexOf("sio.on('game_state'"), runtime.indexOf("sio.on('round_result'"));
    expect(stateHandler).toMatch(/syncOnlineTrickHistory\(data\);\s*sioGameState = data;/);
    // O estado velho das duplas é descartado antes e não mexe no histórico.
    expect(stateHandler.indexOf("data.version < sioGameState.version) return;")).toBeLessThan(stateHandler.indexOf("syncOnlineTrickHistory(data)"));
    const disconnect = runtime.slice(runtime.indexOf("sio.on('disconnect'"), runtime.indexOf("function refreshRoomsAfterInvalidation"));
    expect(disconnect).toContain("markOnlineTrickGap();");
    const started = runtime.slice(runtime.indexOf("sio.on('game_started'"), runtime.indexOf("sio.on('in_person_players_updated'"));
    expect(started).toContain("resetOnlineTrickHistory();");
  });
});

describe("cartas, assentos, faixa e script das cartas", () => {
  it("só esconde a legenda nas mesas novas, e ela volta se a imagem falhar (P2-15-04)", () => {
    expect(css).not.toMatch(/^\.readable-card:has\(img\) \.card-caption\{display:none\}/m);
    expect(css).toContain(":is(#game.g2,#online-game) .readable-card:has(img):not(.card-img-failed,.card-img-loading) .card-caption{display:none}");
    const fn = runtime.slice(runtime.indexOf("function renderReadableCard"), runtime.indexOf("function renderTable"));
    // PR #50 (P2-050-01): o ouvinte de erro passou para attachCardArt e vale a cada falha (sem { once: true }).
    expect(fn).toContain("attachCardArt(art, card, element);");
    const attach = runtime.slice(runtime.indexOf("function attachCardArt"), runtime.indexOf("function swapCardImages"));
    expect(attach).toContain("img.addEventListener('error', () => holder.classList.add('card-img-failed'));");
    expect(attach).not.toContain("{ once: true }");
    // O nome acessível da carta continua no elemento.
    expect(fn).toContain("element.setAttribute('aria-label'");
  });

  it("diz ao leitor de tela quem é mão e quem está na vez nas duplas (P3-15-03)", () => {
    const fn = runtime.slice(runtime.indexOf("function renderTeamSeats"), runtime.indexOf("function renderOnlineGame"));
    expect(fn).toContain("player.role === state.handMano ? 'é a mão' : ''");
    expect(fn).toContain("extra.className = 'og-sr-only';");
    expect(css).toContain(".og-sr-only{position:absolute;width:1px;height:1px;");
  });

  it("a faixa do Truco online quebra a linha com nome comprido (P3-15-02)", () => {
    const rule = css.slice(css.indexOf("#online-game .og-call{"), css.indexOf("}", css.indexOf("#online-game .og-call{")));
    expect(rule).toContain("white-space:normal");
    expect(rule).not.toContain("white-space:nowrap");
  });

  it("o script das cartas não envia nada nem reescreve o manifesto com o CloudFront (P3-15-04)", () => {
    const script = readFileSync(resolve(process.cwd(), "scripts/upload-truco-cards.ts"), "utf8");
    expect(script).not.toContain("storagePut");
    expect(script).not.toContain("writeFile");
  });
});
