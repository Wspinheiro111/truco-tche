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

describe("cartas, assentos, faixa e script das cartas", () => {
  it("só esconde a legenda nas mesas novas, e ela volta se a imagem falhar (P2-15-04)", () => {
    expect(css).not.toMatch(/^\.readable-card:has\(img\) \.card-caption\{display:none\}/m);
    expect(css).toContain(":is(#game.g2,#online-game) .readable-card:has(img):not(.card-img-failed) .card-caption{display:none}");
    const fn = runtime.slice(runtime.indexOf("function renderReadableCard"), runtime.indexOf("function renderTable"));
    expect(fn).toContain("art.addEventListener('error', () => element.classList.add('card-img-failed'), { once: true });");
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
