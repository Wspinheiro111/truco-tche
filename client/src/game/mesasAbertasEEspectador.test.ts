// Lobby: a mesa aberta aparece com o nome de quem criou e a cadeira livre; as partidas ao vivo aparecem
// com um jogador de cada lado; a tela do espectador mostra só as cartas já jogadas na mesa.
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

function el() {
  return { textContent: "", innerHTML: "", children: [] as unknown[], className: "", appendChild(c: unknown) { this.children.push(c); } };
}

function world() {
  const els = new Map<string, ReturnType<typeof el>>();
  const get = (id: string) => { if (!els.has(id)) els.set(id, el()); return els.get(id)!; };
  const emitted: Array<[string, unknown]> = [];
  const ctx: Record<string, unknown> = {
    document: { getElementById: get, createElement: () => el() },
    escapeRoomText: (v: unknown) => String(v ?? "").replace(/[&<>'"]/g, "x"),
    filterRoomsLocally: (r: unknown[]) => r,
    roomModeLabel: (m: string) => m, roomStakeLabel: (m: string) => m, roomRegionLabel: (m: string) => m,
    renderReadableCard: (node: { cartaDe?: unknown }, card: unknown) => { node.cartaDe = card; },
    setTimeout: () => 1, clearTimeout: () => {},
    sioConnected: true,
    sioSpectating: "ABC123",
    sioRoom: null,
    sio: {
      emit: (event: string, data: unknown, cb?: (r: unknown) => void) => {
        emitted.push([event, data]);
        if (event === "list_live_rooms") cb?.({ rooms: [{ code: "ABC123", hostName: "Will", guestName: "Gaudério", mode: "1v1", spectators: 2, score: { p1: 3, p2: 5 } }] });
      },
    },
  };
  vm.createContext(ctx);
  vm.runInContext(slice("function renderActiveRooms(", "function refreshActiveRooms("), ctx);
  vm.runInContext(slice("// ── Tela do espectador ──", "function leaveSpectate("), ctx);
  return { ctx, get, emitted, run: <T>(code: string) => vm.runInContext(code, ctx) as T };
}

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

  it("o espectador vê nomes, placar e as cartas jogadas de cada lado", () => {
    const w = world();
    const card = (rank: number) => ({ rank, suit: "espadas" });
    w.run(`renderSpectatorState(${JSON.stringify({
      roomCode: "ABC123", score: { p1: 3, p2: 5 }, target: 18, roundWins: ["p1"], phase: "playing", turn: "p2",
      names: { p1: "Will", p2: "Gaudério" }, spectators: 2,
      table: [{ player: "p1", card: card(1) }, { player: "p2", card: card(7) }],
    })})`);
    expect(w.get("sp-name-p1").textContent).toBe("Will");
    expect(w.get("sp-name-p2").textContent).toBe("Gaudério");
    expect(w.get("sp-score-p1").textContent).toBe(3);
    expect(w.get("sp-phase").textContent).toBe("Vez de Gaudério");
    expect(w.get("sp-wins-p1").textContent).toBe("●");
    expect(w.get("sp-table-p1").children).toHaveLength(1);
    expect(w.get("sp-table-p2").children).toHaveLength(1);
  });

  it("o lobby tem o painel ao vivo e a tela do espectador, sem mão nem botões de jogada", () => {
    expect(markup).toContain('id=\\"live-rooms-panel\\"');
    expect(markup).toContain('id=\\"spectate-scr\\"');
    expect(markup.match(/id=\\"sio-live-rooms\\"/g)).toHaveLength(1);
    const from = markup.indexOf('id=\\"spectate-scr\\"');
    const screen = markup.slice(from, markup.indexOf("TOURNAMENT BRACKET", from));
    expect(screen).not.toContain("og-my-hand");
    expect(screen).not.toContain("og-actions");
  });
});
