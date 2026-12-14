// Lobby: a mesa aberta aparece com o nome de quem criou e a cadeira livre; as partidas ao vivo aparecem
// com um jogador de cada lado; a tela do espectador mostra só as cartas já jogadas na mesa.
// As funções rodam de verdade, extraídas do runtime clássico; só o socket, o relógio e o DOM são falsos.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

const runtime = readFileSync(resolve(process.cwd(), "client/public/game-runtime.js"), "utf8");
const slice = (from: string, to: string) => {
  const start = runtime.indexOf(from);
  const end = runtime.indexOf(to, start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return runtime.slice(start, end);
};
const markup = readFileSync(resolve(process.cwd(), "client/src/game/legacyMarkup.ts"), "utf8");
const css = readFileSync(resolve(process.cwd(), "client/src/game/game.css"), "utf8");

type Card = { rank: number; suit: string };
type El = { textContent: unknown; innerHTML: string; children: Array<{ cartaDe?: Card }>; className: string; style: Record<string, string>; appendChild(c: unknown): void };
function el(): El {
  return {
    textContent: "", innerHTML: "", children: [], className: "", style: {},
    appendChild(c: { cartaDe?: Card }) { this.children.push(c); },
  };
}
type Ack = (r: { ok?: boolean; error?: string }) => void;

function world(opts: { spectating?: string | null } = {}) {
  const els = new Map<string, El>();
  const get = (id: string) => { if (!els.has(id)) els.set(id, el()); return els.get(id)!; };
  const emitted: string[] = [];
  const handlers = new Map<string, (d: unknown) => void>();
  const pendingAcks: Array<{ event: string; code: string; cb: Ack }> = [];
  const toasts: string[] = [];
  const screens: string[] = [];
  let timer: (() => void) | null = null;
  const ctx: Record<string, unknown> = {
    document: {
      getElementById: (id: string) => {
        if (id.startsWith("sp-table-")) {
          const e = get(id);
          // innerHTML = '' limpa a mesa
          return new Proxy(e, { set(t, k, v) { if (k === "innerHTML" && v === "") t.children = []; (t as Record<string | symbol, unknown>)[k] = v; return true; } });
        }
        return get(id);
      },
      createElement: () => el(),
    },
    escapeRoomText: (v: unknown) => String(v ?? "").replace(/[&<>'"]/g, "x"),
    filterRoomsLocally: (r: unknown[]) => r,
    roomModeLabel: (m: string) => m, roomStakeLabel: (m: string) => m, roomRegionLabel: (m: string) => m,
    renderReadableCard: (node: { cartaDe?: Card }, card: Card) => { node.cartaDe = card; },
    setTimeout: (fn: () => void) => { timer = fn; return 1; },
    clearTimeout: () => { timer = null; },
    toast: (msg: string) => { toasts.push(msg); },
    show: (id: string) => { screens.push(id); },
    openOnlineLobby: () => { screens.push("online-lobby"); },
    sioConnected: true,
    sioSpectating: opts.spectating === undefined ? "ABC123" : opts.spectating,
    sioRoom: null,
    sio: {
      on: (event: string, fn: (d: unknown) => void) => { handlers.set(event, fn); },
      emit: (event: string, data: { code?: string } | undefined, cb?: (r: unknown) => void) => {
        emitted.push(`${event}:${data?.code ?? ""}`);
        if (event === "list_live_rooms") cb?.({ rooms: [{ code: "ABC123", hostName: "Will", guestName: "Gaudério", mode: "1v1", spectators: 2, score: { p1: 3, p2: 5 } }] });
        else if (cb) pendingAcks.push({ event, code: String(data?.code ?? ""), cb: cb as Ack });
      },
    },
  };
  vm.createContext(ctx);
  vm.runInContext(slice("function renderActiveRooms(", "function refreshActiveRooms("), ctx);
  vm.runInContext(slice("// ── Tela do espectador ──", "// ══════════════════════════════════════════════════════\n//  TOURNAMENT BRACKET SCREEN"), ctx);
  vm.runInContext(slice("  sio.on('spectator_state'", "  // Tournament events"), ctx);
  const cards = (p: string) => get(`sp-table-${p}`).children.map(c => c.cartaDe);
  return {
    get, emitted, toasts, screens, cards,
    run: <T>(code: string) => vm.runInContext(code, ctx) as T,
    fire: (event: string, data: unknown) => handlers.get(event)!(data),
    tick: () => { const fn = timer; timer = null; fn?.(); },
    ack: (i: number, res: { ok?: boolean; error?: string }) => pendingAcks[i].cb(res),
    set: (name: string, value: unknown) => { ctx[name] = value; },
    watching: () => vm.runInContext("sioSpectating", ctx) as string | null,
  };
}

const card = (rank: number, suit = "espadas"): Card => ({ rank, suit });
const base = { roomCode: "ABC123", score: { p1: 3, p2: 5 }, target: 18, names: { p1: "Will", p2: "Gaudério" }, spectators: 2 };

describe("mesas abertas e partidas ao vivo", () => {
  it("a mesa aberta mostra o nome do dono e a cadeira livre, e entra pelo toque", () => {
    const w = world();
    w.run('renderActiveRooms([{ code: "xy12", hostName: "Will <b>", mode: "1v1", stakeTier: "amistoso", region: "sul" }])');
    const html = w.get("active-rooms-list").innerHTML;
    expect(html).toContain("Cadeira livre");
    expect(html).toContain("Will xbx");
    expect(html).not.toContain("<b>");
    expect(html).toContain("joinActiveRoom('XY12')");
  });

  it("a partida ao vivo mostra um jogador de cada lado, o placar e o botão de espiar", () => {
    const w = world();
    w.run("loadLiveRooms()");
    const html = w.get("sio-live-rooms").innerHTML;
    expect(html).toContain("Will");
    expect(html).toContain("Gaudério");
    expect(html).toContain("3 × 5");
    expect(html).toContain("spectateRoom('ABC123')");
    expect(w.get("live-rooms-count").textContent).toBe("1 partida acontecendo");
  });

  it("o lobby tem o painel ao vivo e a tela do espectador, sem mão nem botões de jogada, com foco visível", () => {
    expect(markup).toContain('id=\\"live-rooms-panel\\"');
    expect(markup).toContain('id=\\"spectate-scr\\"');
    expect(markup.match(/id=\\"sio-live-rooms\\"/g)).toHaveLength(1);
    const from = markup.indexOf('id=\\"spectate-scr\\"');
    const screen = markup.slice(from, markup.indexOf("TOURNAMENT BRACKET", from));
    expect(screen).not.toContain("og-my-hand");
    expect(screen).not.toContain("og-actions");
    expect(screen).toContain('id=\\"sp-end\\"');
    expect(css).toMatch(/\.open-table:focus-visible,\.live-table:focus-visible/);
  });
});

describe("tela do espectador", () => {
  it("mostra nomes, placar, vez e as cartas jogadas de cada lado", () => {
    const w = world();
    w.fire("spectator_state", { ...base, version: 5, roundWins: ["p1"], phase: "playing", turn: "p2", table: [{ player: "p1", card: card(1) }] });
    expect(w.get("sp-name-p1").textContent).toBe("Will");
    expect(w.get("sp-name-p2").textContent).toBe("Gaudério");
    expect(w.get("sp-score-p2").textContent).toBe(5);
    expect(w.get("sp-phase").textContent).toBe("Vez de Gaudério");
    expect(w.get("sp-wins-p1").textContent).toBe("●");
    expect(w.cards("p1")).toEqual([card(1)]);
    expect(w.cards("p2")).toEqual([]);
  });

  it("P2-063-02: a vaza concluída mostra as duas cartas, mesmo com o estado chegando com a mesa limpa", () => {
    const w = world();
    w.fire("spectator_state", { ...base, version: 5, roundWins: [], phase: "playing", turn: "p2", table: [{ player: "p1", card: card(1) }] });
    // O servidor manda o estado (mesa limpa) e logo o aviso da vaza com as duas cartas.
    w.fire("spectator_state", { ...base, version: 6, roundWins: ["p2"], phase: "playing", turn: "p2", table: [] });
    // Controle negativo: só com o estado, a segunda carta nunca chegaria (a mesa fica vazia).
    expect(w.cards("p2")).toEqual([]);
    w.fire("spectator_trick", { roomCode: "ABC123", version: 6, result: "p2", roundWins: ["p2"], cards: [{ player: "p1", card: card(1) }, { player: "p2", card: card(7) }] });
    expect(w.cards("p1")).toEqual([card(1)]);
    expect(w.cards("p2")).toEqual([card(7)]);
    expect(w.get("sp-wins-p2").textContent).toBe("●");
    // Outro estado de mesa vazia não apaga a vaza antes do tempo; o relógio apaga.
    w.fire("spectator_state", { ...base, version: 6, roundWins: ["p2"], phase: "playing", turn: "p2", table: [] });
    expect(w.cards("p2")).toEqual([card(7)]);
    w.tick();
    expect(w.cards("p1")).toEqual([]);
    expect(w.cards("p2")).toEqual([]);
  });

  it("uma carta nova encerra a mostra da vaza anterior; um estado mais velho é descartado", () => {
    const w = world();
    w.fire("spectator_trick", { roomCode: "ABC123", version: 6, result: "p2", roundWins: ["p2"], cards: [{ player: "p1", card: card(1) }, { player: "p2", card: card(7) }] });
    w.fire("spectator_state", { ...base, version: 7, roundWins: ["p2"], phase: "playing", turn: "p1", table: [{ player: "p2", card: card(3) }] });
    expect(w.cards("p1")).toEqual([]);
    expect(w.cards("p2")).toEqual([card(3)]);
    w.fire("spectator_state", { ...base, score: { p1: 0, p2: 0 }, version: 4, roundWins: [], phase: "playing", turn: "p1", table: [] });
    expect(w.get("sp-score-p2").textContent).not.toBe(0);
    expect(w.cards("p2")).toEqual([card(3)]);
  });

  it("um aviso de outra mesa não entra", () => {
    const w = world();
    w.fire("spectator_trick", { roomCode: "OUTRA1", version: 9, cards: [{ player: "p1", card: card(1) }] });
    w.fire("spectator_end", { roomCode: "OUTRA1", winner: "p1", winnerName: "X" });
    expect(w.cards("p1")).toEqual([]);
    expect(w.get("sp-end").style.display).toBeUndefined();
    expect(w.watching()).toBe("ABC123");
  });

  it("P2-063-06: o fim da partida (W.O.) aparece e encerra a espiada", () => {
    const w = world();
    w.fire("spectator_end", { roomCode: "ABC123", winner: "p2", winnerName: "Gaudério", score: { p1: 3, p2: 18 }, names: base.names, isWalkover: true, left: false });
    expect(w.get("sp-end").style.display).toBe("block");
    expect(w.get("sp-end-text").textContent).toBe("🏆 Gaudério venceu (W.O.)");
    expect(w.get("sp-phase").textContent).toBe("Partida encerrada");
    expect(w.get("sp-score-p2").textContent).toBe(18);
    expect(w.watching()).toBeNull();
    // Depois do fim, nada mais da mesa redesenha a tela.
    w.fire("spectator_state", { ...base, version: 99, phase: "playing", turn: "p1", roundWins: [], table: [{ player: "p1", card: card(4) }] });
    expect(w.cards("p1")).toEqual([]);
  });
});

describe("pedidos de assistir", () => {
  it("P2-063-05: a resposta atrasada não abre a tela de espectador sobre a mesa em que o jogador sentou", () => {
    const w = world({ spectating: null });
    w.run("spectateRoom('ABC123')");
    // O jogador entrou numa mesa própria antes da resposta.
    w.set("sioRoom", "MINHA1");
    w.run("sioSpectating = null; _spectatorRequestSeq++;");
    w.ack(0, { ok: true });
    expect(w.screens).not.toContain("spectate-scr");
    // A inscrição aceita tarde é desfeita no servidor.
    expect(w.emitted).toContain("stop_spectate:ABC123");
  });

  it("P2-063-05: de dois pedidos seguidos, só o mais recente vale", () => {
    const w = world({ spectating: null });
    w.run("spectateRoom('MESA01')");
    w.run("spectateRoom('MESA02')");
    w.ack(1, { ok: true });
    w.ack(0, { ok: true });
    expect(w.screens).toEqual(["spectate-scr"]);
    expect(w.watching()).toBe("MESA02");
    expect(w.emitted).toContain("stop_spectate:MESA01");
    expect(w.emitted).not.toContain("stop_spectate:MESA02");
  });

  it("quem tem mesa própria não sai dela para espiar", () => {
    const w = world({ spectating: null });
    w.set("sioRoom", "MINHA1");
    w.run("spectateRoom('ABC123')");
    expect(w.emitted).toEqual([]);
    expect(w.watching()).toBeNull();
  });

  it("P2-063-04: depois da reconexão a mesa assistida é pedida de novo", () => {
    const w = world();
    w.run("resumeSpectatingAfterReconnect()");
    expect(w.emitted).toEqual(["spectate:ABC123"]);
    w.ack(0, { ok: true });
    expect(w.watching()).toBe("ABC123");
    expect(w.screens).toEqual([]);
  });

  it("P2-063-04: se a mesa acabou durante a queda, avisa e volta ao lobby", () => {
    const w = world();
    w.run("resumeSpectatingAfterReconnect()");
    w.ack(0, { error: "Sala não encontrada" });
    expect(w.toasts).toContain("A partida que você assistia terminou ou não está mais disponível.");
    expect(w.watching()).toBeNull();
    expect(w.screens).toEqual(["online-lobby"]);
  });

  it("P2-063-04: sem espiada em andamento, a reconexão não pede nada", () => {
    const w = world({ spectating: null });
    w.run("resumeSpectatingAfterReconnect()");
    expect(w.emitted).toEqual([]);
  });
});
