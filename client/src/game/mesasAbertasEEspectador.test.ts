// Lobby: a mesa aberta aparece com o nome de quem criou e a cadeira livre; as partidas ao vivo aparecem
// com um jogador de cada lado; a tela do espectador mostra só as cartas já jogadas na mesa.
// As funções rodam de verdade, extraídas do runtime clássico: a lista, a tela do espectador, os pedidos de
// assistir, a saída do lobby, o escape dos nomes (escapeRoomText) e o desenho da carta (renderReadableCard).
// Só o socket, o relógio, a imagem da carta e o DOM são falsos.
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
type El = {
  textContent: unknown; innerHTML: string; children: El[]; className: string; style: Record<string, string>;
  attrs: Record<string, string>; classes: Set<string>;
  classList: { add(c: string): void; contains(c: string): boolean; remove(c: string): void };
  appendChild(c: El): void; setAttribute(k: string, v: string): void; hasAttribute(k: string): boolean; getAttribute(k: string): string | null;
};
function el(): El {
  const classes = new Set<string>();
  const e: El = {
    textContent: "", innerHTML: "", children: [], className: "", style: {}, attrs: {}, classes,
    classList: { add: (c: string) => { classes.add(c); }, contains: (c: string) => classes.has(c), remove: (c: string) => { classes.delete(c); } },
    appendChild(c: El) { this.children.push(c); },
    setAttribute(k: string, v: string) { this.attrs[k] = String(v); },
    hasAttribute(k: string) { return k in this.attrs; },
    getAttribute(k: string) { return k in this.attrs ? this.attrs[k] : null; },
  };
  return e;
}
type Res = { ok?: boolean; error?: string; ended?: unknown };

function world(opts: { spectating?: string | null; lobbyOn?: boolean } = {}) {
  const els = new Map<string, El>();
  const get = (id: string) => { if (!els.has(id)) els.set(id, el()); return els.get(id)!; };
  // O lobby (onde fica a lista ao vivo) está na tela, salvo quando o teste diz outra coisa.
  if (opts.lobbyOn !== false) get("online-lobby").classList.add("on");
  const emitted: string[] = [];
  const handlers = new Map<string, (d: unknown) => void>();
  const acks: Array<{ event: string; code: string; cb: (r: Res) => void; done: boolean }> = [];
  const toasts: string[] = [];
  const screens: string[] = [];
  let timerId = 0;
  const timers: Array<{ id: number; fn: () => void; ms: number }> = [];
  const clock = { now: 1_000_000 };
  const ctx: Record<string, unknown> = {
    document: {
      getElementById: (id: string) => {
        if (id.startsWith("sp-table-")) {
          const e = get(id);
          // innerHTML = '' limpa a mesa
          return new Proxy(e, { set(t, k, v) { if (k === "innerHTML" && v === "") t.children = []; (t as unknown as Record<string | symbol, unknown>)[k] = v; return true; } });
        }
        return get(id);
      },
      createElement: () => el(),
    },
    filterRoomsLocally: (r: unknown[]) => r,
    roomModeLabel: (m: string) => m, roomStakeLabel: (m: string) => m, roomRegionLabel: (m: string) => m,
    // A imagem da carta vem do baralho escolhido; aqui não há imagem e a carta fica com o texto (o caminho real).
    cimg: () => "",
    attachCardArt: () => {},
    setTimeout: (fn: () => void, ms: number) => { timerId += 1; timers.push({ id: timerId, fn, ms }); return timerId; },
    clearTimeout: (id: number) => { const i = timers.findIndex(t => t.id === id); if (i >= 0) timers.splice(i, 1); },
    Date: { now: () => clock.now },
    Map,
    toast: (msg: string) => { toasts.push(msg); },
    show: (id: string) => {
      screens.push(id);
      get("online-lobby").classList[id === "online-lobby" ? "add" : "remove"]("on");
    },
    openOnlineLobby: () => { screens.push("online-lobby"); get("online-lobby").classList.add("on"); },
    // leaveOnlineLobby real: o que ela chama fora do espectador.
    stopActiveRoomsRefresh: () => {},
    trackOnlineNavigation: () => {},
    stopRoomCountdown: () => {},
    sioInQueue: false,
    sioRole: null,
    sioGameActive: false,
    sioConnected: true,
    sioSpectating: opts.spectating === undefined ? "ABC123" : opts.spectating,
    sioRoom: null,
    sio: {
      on: (event: string, fn: (d: unknown) => void) => { handlers.set(event, fn); },
      emit: (event: string, data: { code?: string } | undefined, cb?: (r: unknown) => void) => {
        emitted.push(`${event}:${data?.code ?? ""}`);
        if (event === "list_live_rooms") cb?.({ rooms: [{ code: "ABC123", hostName: "Will", guestName: "Gaudério", mode: "1v1", spectators: 2, score: { p1: 3, p2: 5 } }] });
        else if (cb) acks.push({ event, code: String(data?.code ?? ""), cb: cb as (r: Res) => void, done: false });
      },
    },
  };
  vm.createContext(ctx);
  vm.runInContext(slice("const SUIT_SYMBOLS", "\n"), ctx);
  vm.runInContext(slice("function renderReadableCard(", "function renderTable("), ctx);
  vm.runInContext(slice("function escapeRoomText(", "// Ícones gaúchos"), ctx);
  vm.runInContext(slice("function leaveOnlineLobby() {", "function switchOnlineTab("), ctx);
  vm.runInContext(slice("function renderActiveRooms(", "function refreshActiveRooms("), ctx);
  vm.runInContext(slice("// ── Tela do espectador ──", "// ══════════════════════════════════════════════════════\n//  TOURNAMENT BRACKET SCREEN"), ctx);
  vm.runInContext(slice("  sio.on('spectator_state'", "  // Tournament events"), ctx);
  // A carta desenhada pelo renderReadableCard de verdade: o rótulo acessível ("Ás de espadas").
  const cards = (p: string) => get(`sp-table-${p}`).children.map(c => c.getAttribute("aria-label"));
  /** Responde ao pedido `event` da mesa `code` que ainda espera resposta (o mais antigo). */
  const reply = (event: string, code: string, res: Res) => {
    const a = acks.find(x => !x.done && x.event === event && x.code === code);
    expect(a, `pedido ${event}:${code} esperando resposta`).toBeTruthy();
    a!.done = true;
    a!.cb(res);
  };
  return {
    get, emitted, toasts, screens, cards, reply, acks,
    run: <T>(code: string) => vm.runInContext(code, ctx) as T,
    fire: (event: string, data: unknown) => handlers.get(event)!(data),
    /** Roda os relógios marcados até agora (a vaza que some, o prazo e a nova tentativa do stop_spectate). */
    tick: () => { const due = timers.splice(0); for (const t of due) t.fn(); return due.map(t => t.ms); },
    /** Roda só os relógios de `ms` milissegundos marcados até agora. */
    tickOnly: (ms: number) => { const due = timers.filter(t => t.ms === ms); for (const t of due) timers.splice(timers.indexOf(t), 1); for (const t of due) t.fn(); return due.length; },
    advance: (ms: number) => { clock.now += ms; },
    set: (name: string, value: unknown) => { ctx[name] = value; },
    watching: () => vm.runInContext("sioSpectating", ctx) as string | null,
    pending: () => vm.runInContext("_spectatorPending", ctx) as string | null,
  };
}

const card = (rank: number, suit = "espadas"): Card => ({ rank, suit });
const label = (rank: number, suit = "espadas") => `${rank === 1 ? "Ás" : rank} de ${suit}`;
const base = { roomCode: "ABC123", score: { p1: 3, p2: 5 }, target: 18, names: { p1: "Will", p2: "Gaudério" }, spectators: 2 };

describe("mesas abertas e partidas ao vivo", () => {
  it("a mesa aberta mostra o nome do dono (escapado de verdade) e a cadeira livre, e entra pelo toque", () => {
    const w = world();
    w.run('renderActiveRooms([{ code: "xy12", hostName: "Will <b>\\"x\\"", mode: "1v1", stakeTier: "amistoso", region: "sul" }])');
    const html = w.get("active-rooms-list").innerHTML;
    expect(html).toContain("Cadeira livre");
    expect(html).toContain("Will &lt;b&gt;&quot;x&quot;");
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
    expect(markup).toContain('id=\\"online-lobby\\"');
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
  it("mostra nomes, placar, vez e as cartas jogadas de cada lado (desenhadas pelo renderReadableCard real)", () => {
    const w = world();
    w.fire("spectator_state", { ...base, version: 5, roundWins: ["p1"], phase: "playing", turn: "p2", table: [{ player: "p1", card: card(1) }] });
    expect(w.get("sp-name-p1").textContent).toBe("Will");
    expect(w.get("sp-name-p2").textContent).toBe("Gaudério");
    expect(w.get("sp-score-p2").textContent).toBe(5);
    expect(w.get("sp-phase").textContent).toBe("Vez de Gaudério");
    expect(w.get("sp-wins-p1").textContent).toBe("●");
    expect(w.cards("p1")).toEqual([label(1)]);
    const drawn = w.get("sp-table-p1").children[0];
    expect(drawn.classList.contains("readable-card")).toBe(true);
    expect(drawn.children.map(c => c.textContent)).toEqual(["A 🗡️"]);
    expect(w.cards("p2")).toEqual([]);
  });

  it("P2-063-02: a vaza concluída mostra as duas cartas, mesmo com o estado chegando com a mesa limpa", () => {
    const w = world();
    w.fire("spectator_state", { ...base, version: 5, roundWins: [], phase: "playing", turn: "p2", table: [{ player: "p1", card: card(1) }] });
    w.fire("spectator_state", { ...base, version: 6, roundWins: ["p2"], phase: "playing", turn: "p2", table: [] });
    // Controle negativo: só com o estado, a segunda carta nunca chegaria (a mesa fica vazia).
    expect(w.cards("p2")).toEqual([]);
    w.fire("spectator_trick", { roomCode: "ABC123", version: 6, result: "p2", roundWins: ["p2"], cards: [{ player: "p1", card: card(1) }, { player: "p2", card: card(7, "ouros") }] });
    expect(w.cards("p1")).toEqual([label(1)]);
    expect(w.cards("p2")).toEqual([label(7, "ouros")]);
    expect(w.get("sp-wins-p2").textContent).toBe("●");
    w.fire("spectator_state", { ...base, version: 6, roundWins: ["p2"], phase: "playing", turn: "p2", table: [] });
    expect(w.cards("p2")).toEqual([label(7, "ouros")]);
    expect(w.tick()).toEqual([2200]);
    expect(w.cards("p1")).toEqual([]);
    expect(w.cards("p2")).toEqual([]);
  });

  it("uma carta nova encerra a mostra da vaza anterior; um estado mais velho é descartado", () => {
    const w = world();
    w.fire("spectator_trick", { roomCode: "ABC123", version: 6, result: "p2", roundWins: ["p2"], cards: [{ player: "p1", card: card(1) }, { player: "p2", card: card(7) }] });
    w.fire("spectator_state", { ...base, version: 7, roundWins: ["p2"], phase: "playing", turn: "p1", table: [{ player: "p2", card: card(3) }] });
    expect(w.cards("p1")).toEqual([]);
    expect(w.cards("p2")).toEqual([label(3)]);
    w.fire("spectator_state", { ...base, score: { p1: 0, p2: 0 }, version: 4, roundWins: [], phase: "playing", turn: "p1", table: [] });
    expect(w.get("sp-score-p2").textContent).not.toBe(0);
    expect(w.cards("p2")).toEqual([label(3)]);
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
    w.fire("spectator_state", { ...base, version: 99, phase: "playing", turn: "p1", roundWins: [], table: [{ player: "p1", card: card(4) }] });
    expect(w.cards("p1")).toEqual([]);
  });
});

describe("pedidos de assistir", () => {
  it("o primeiro estado chega logo depois da resposta ok e entra na tela (servidor: ack e depois o estado)", () => {
    const w = world({ spectating: null });
    w.run("spectateRoom('ABC123')");
    expect(w.watching()).toBeNull();
    expect(w.pending()).toBe("ABC123");
    // Antes da resposta, um estado da mesa pedida ainda não vale (nada confirmado).
    w.fire("spectator_state", { ...base, version: 1, phase: "playing", turn: "p1", roundWins: [], table: [{ player: "p1", card: card(5) }] });
    expect(w.cards("p1")).toEqual([]);
    w.reply("spectate", "ABC123", { ok: true });
    w.fire("spectator_state", { ...base, version: 1, phase: "playing", turn: "p1", roundWins: [], table: [{ player: "p1", card: card(5) }] });
    expect(w.watching()).toBe("ABC123");
    expect(w.pending()).toBeNull();
    expect(w.screens).toEqual(["spectate-scr"]);
    expect(w.cards("p1")).toEqual([label(5)]);
  });

  it("P2-063-05: a resposta atrasada não abre a tela de espectador sobre a mesa em que o jogador sentou", () => {
    const w = world({ spectating: null });
    w.run("spectateRoom('ABC123')");
    w.set("sioRoom", "MINHA1");
    w.run("cancelPendingSpectate()");
    w.reply("spectate", "ABC123", { ok: true });
    expect(w.screens).not.toContain("spectate-scr");
    expect(w.emitted).toContain("stop_spectate:ABC123");
  });

  it("P2-063-05: de dois pedidos seguidos, só o mais recente vale", () => {
    const w = world({ spectating: null });
    w.run("spectateRoom('MESA01')");
    w.run("spectateRoom('MESA02')");
    w.reply("spectate", "MESA01", { ok: true });
    w.reply("spectate", "MESA02", { ok: true });
    expect(w.screens).toEqual(["spectate-scr"]);
    expect(w.watching()).toBe("MESA02");
    expect(w.emitted).toContain("stop_spectate:MESA01");
    expect(w.emitted).not.toContain("stop_spectate:MESA02");
  });

  it("P2-063-R2-02: A confirmada, B e C pedidas; B recusada e C aceita: fica só C, A é encerrada, nada volta para A", () => {
    const w = world({ spectating: "MESA0A" });
    w.run("spectateRoom('MESA0B')");
    w.run("spectateRoom('MESA0C')");
    // Enquanto pendentes, a confirmada continua A (e os avisos dela continuam entrando).
    expect(w.watching()).toBe("MESA0A");
    w.reply("spectate", "MESA0B", { error: "Sala não encontrada" });
    expect(w.watching()).toBe("MESA0A");
    expect(w.toasts).toEqual([]); // a recusa de um pedido velho não aparece
    w.reply("spectate", "MESA0C", { ok: true });
    expect(w.watching()).toBe("MESA0C");
    expect(w.screens).toEqual(["spectate-scr"]);
    expect(w.emitted).toEqual(["spectate:MESA0B", "spectate:MESA0C", "stop_spectate:MESA0A"]);
    // Um aviso da mesa A (inscrição antiga) não entra mais.
    w.fire("spectator_state", { ...base, roomCode: "MESA0A", version: 50, phase: "playing", turn: "p1", roundWins: [], table: [{ player: "p1", card: card(6) }] });
    expect(w.cards("p1")).toEqual([]);
  });

  it("P2-063-R2-02: dois pedidos recusados não inventam uma mesa: a confirmada segue a mesma (ou nenhuma)", () => {
    const w = world({ spectating: null });
    w.run("spectateRoom('MESA0B')");
    w.run("spectateRoom('MESA0C')");
    w.reply("spectate", "MESA0B", { error: "Sala não encontrada" });
    w.reply("spectate", "MESA0C", { error: "A partida ainda não começou" });
    expect(w.watching()).toBeNull();
    expect(w.pending()).toBeNull();
    expect(w.toasts).toEqual(["A partida ainda não começou"]);
    expect(w.screens).toEqual([]);
    expect(w.emitted.filter(e => e.startsWith("stop_spectate"))).toEqual([]);
  });

  it("P2-063-R2-02: aceita tarde (já se pediu outra) com A confirmada: desfaz a tarde e não finge que A segue assistida", () => {
    const w = world({ spectating: "MESA0A" });
    w.run("spectateRoom('MESA0B')");
    w.run("leaveOnlineLobby()");
    // O servidor aceitou B (e, ao aceitar, trocou A por B na inscrição deste socket).
    w.reply("spectate", "MESA0B", { ok: true });
    expect(w.watching()).toBeNull();
    expect(w.emitted).toContain("stop_spectate:MESA0B");
    expect(w.screens).toEqual(["home"]);
  });

  it("P2-063-R2-03: sair do lobby (leaveOnlineLobby real) antes da resposta: a tela do espectador não abre", () => {
    const w = world({ spectating: null });
    w.run("spectateRoom('ABC123')");
    w.run("leaveOnlineLobby()");
    expect(w.screens).toEqual(["home"]);
    expect(w.pending()).toBeNull();
    w.reply("spectate", "ABC123", { ok: true });
    expect(w.screens).toEqual(["home"]);
    expect(w.watching()).toBeNull();
    expect(w.emitted).toEqual(["spectate:ABC123", "stop_spectate:ABC123"]);
  });

  it("P2-063-R2-03: qualquer outra navegação que tire o lobby da tela também barra a resposta atrasada", () => {
    const w = world({ spectating: null });
    w.run("spectateRoom('ABC123')");
    w.run("show('profile-scr')");
    w.reply("spectate", "ABC123", { ok: true });
    expect(w.screens).toEqual(["profile-scr"]);
    expect(w.watching()).toBeNull();
    expect(w.emitted).toContain("stop_spectate:ABC123");
  });

  it("P2-063-R2-03: a conexão cai antes da primeira resposta; na volta o pedido é refeito e a tela abre", () => {
    const w = world({ spectating: null });
    w.run("spectateRoom('ABC123')");
    // A resposta do socket antigo nunca chega. Reconectou:
    w.run("resumeSpectatingAfterReconnect()");
    expect(w.emitted).toEqual(["spectate:ABC123", "spectate:ABC123"]);
    w.acks[1].done = true;
    w.acks[1].cb({ ok: true });
    expect(w.watching()).toBe("ABC123");
    expect(w.screens).toEqual(["spectate-scr"]);
  });

  it("P2-063-R2-03: caiu antes da resposta e saiu do lobby: a volta não pede nada nem abre a tela", () => {
    const w = world({ spectating: null, lobbyOn: false });
    w.run("_spectatorPending = 'ABC123'");
    w.run("resumeSpectatingAfterReconnect()");
    expect(w.emitted).toEqual([]);
    expect(w.pending()).toBeNull();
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
    w.reply("spectate", "ABC123", { ok: true });
    expect(w.watching()).toBe("ABC123");
    expect(w.screens).toEqual([]);
  });

  it("P2-063-R2-01: volta na janela de limpeza (partida encerrada ainda na memória): mostra o fim, não fica preso", () => {
    const w = world();
    w.run("resumeSpectatingAfterReconnect()");
    w.reply("spectate", "ABC123", { error: "A partida terminou", ended: { roomCode: "ABC123", winner: "p1", winnerName: "Will", score: { p1: 18, p2: 9 }, names: base.names, isWalkover: false, left: false } });
    expect(w.get("sp-end").style.display).toBe("block");
    expect(w.get("sp-end-text").textContent).toBe("🏆 Will venceu");
    expect(w.get("sp-phase").textContent).toBe("Partida encerrada");
    expect(w.watching()).toBeNull();
    expect(w.screens).toEqual([]);
    expect(w.toasts).toEqual([]);
  });

  it("P2-063-04: se a sala sumiu durante a queda, avisa e volta ao lobby", () => {
    const w = world();
    w.run("resumeSpectatingAfterReconnect()");
    w.reply("spectate", "ABC123", { error: "Sala não encontrada" });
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

describe("P3-063-R2-01 / P3-063-R3-01: stop_spectate com resposta, prazo e limpeza", () => {
  const stops = (w: ReturnType<typeof world>) => w.emitted.filter(e => e === "stop_spectate:ABC123").length;

  it("recusado (sessão indisponível, fila cheia): tenta de novo no máximo 2 vezes, com espera crescente", () => {
    const w = world();
    w.run("leaveSpectate()");
    w.reply("stop_spectate", "ABC123", { error: "Muitas solicitações pendentes" });
    expect(w.tickOnly(700)).toBe(1);
    w.reply("stop_spectate", "ABC123", { error: "Muitas solicitações pendentes" });
    expect(w.tickOnly(1400)).toBe(1);
    w.reply("stop_spectate", "ABC123", { error: "Muitas solicitações pendentes" });
    w.tick();
    expect(stops(w)).toBe(3);
  });

  it("confirmado: nenhuma nova tentativa, nem quando o prazo vence depois", () => {
    const w = world();
    w.run("leaveSpectate()");
    w.reply("stop_spectate", "ABC123", { ok: true });
    w.tick();
    expect(stops(w)).toBe(1);
  });

  it("a resposta nunca chega: o prazo de 4 s conta como falha e tenta de novo (no máximo 2 vezes)", () => {
    const w = world();
    w.run("leaveSpectate()");
    expect(w.tickOnly(4000)).toBe(1);
    expect(w.tickOnly(700)).toBe(1);
    expect(w.tickOnly(4000)).toBe(1);
    expect(w.tickOnly(1400)).toBe(1);
    expect(w.tickOnly(4000)).toBe(1);
    w.tick();
    expect(stops(w)).toBe(3);
  });

  it("a resposta que chega depois do prazo não dispara uma tentativa a mais", () => {
    const w = world();
    w.run("leaveSpectate()");
    w.tickOnly(4000); // prazo vencido: uma nova tentativa marcada
    w.reply("stop_spectate", "ABC123", { error: "atrasada" }); // a primeira responde tarde
    w.tickOnly(700);
    expect(stops(w)).toBe(2);
  });

  it("falha temporária: a segunda tentativa é aceita e a limpeza termina", () => {
    const w = world();
    w.run("leaveSpectate()");
    w.reply("stop_spectate", "ABC123", { error: "Conferência da sessão indisponível" });
    w.tickOnly(700);
    w.reply("stop_spectate", "ABC123", { ok: true });
    w.tick();
    expect(stops(w)).toBe(2);
  });

  it("se a mesa voltou a ser pedida durante a recuperação, não a encerra (nem pelo prazo)", () => {
    const w = world();
    w.run("leaveSpectate()");
    w.reply("stop_spectate", "ABC123", { error: "Muitas solicitações pendentes" });
    w.run("spectateRoom('ABC123')");
    w.tick();
    expect(w.emitted).toEqual(["stop_spectate:ABC123", "spectate:ABC123"]);
    w.reply("spectate", "ABC123", { ok: true });
    expect(w.watching()).toBe("ABC123");
  });

  it("tentativas esgotadas: avisos que ainda chegam da mesa deixada pedem nova parada, no máximo uma a cada 10 s", () => {
    const w = world();
    w.run("leaveSpectate()");
    for (let i = 0; i < 3; i++) { w.tickOnly(4000); w.tick(); }
    expect(stops(w)).toBe(3);
    const stray = { ...base, version: 40, phase: "playing", turn: "p1", roundWins: [], table: [{ player: "p1", card: card(2) }] };
    w.advance(11_000);
    w.fire("spectator_state", stray);
    expect(stops(w)).toBe(4);
    w.fire("spectator_trick", { roomCode: "ABC123", version: 41, cards: [] });
    w.fire("spectator_state", { ...stray, version: 42 });
    expect(stops(w)).toBe(4);
    w.advance(11_000);
    w.fire("spectator_state", { ...stray, version: 43 });
    expect(stops(w)).toBe(5);
    // O aviso de fora nunca entra na tela.
    expect(w.cards("p1")).toEqual([]);
  });

  it("aviso velho da mesa assistida agora não é tratado como mesa deixada", () => {
    const w = world();
    w.fire("spectator_state", { ...base, version: 9, phase: "playing", turn: "p1", roundWins: [], table: [] });
    w.advance(20_000);
    w.fire("spectator_state", { ...base, version: 3, phase: "playing", turn: "p1", roundWins: [], table: [] });
    expect(w.emitted.filter(e => e.startsWith("stop_spectate"))).toEqual([]);
  });

  it("a limpeza não toca na partida própria: só stop_spectate, nada de sair da mesa", () => {
    const w = world({ spectating: null });
    w.set("sioRoom", "MINHA1");
    w.advance(20_000);
    w.fire("spectator_state", { ...base, roomCode: "VELHA9", version: 5, phase: "playing", turn: "p1", roundWins: [], table: [] });
    expect(w.emitted).toEqual(["stop_spectate:VELHA9"]);
  });
});

describe("P2-063-R3-01: pedidos repetidos para a mesma mesa", () => {
  it("toque duplo antes da primeira resposta: um pedido só, e a inscrição fica e recebe as cartas", () => {
    const w = world({ spectating: null });
    w.run("spectateRoom('ABC123')");
    w.run("spectateRoom('ABC123')");
    expect(w.emitted).toEqual(["spectate:ABC123"]);
    w.reply("spectate", "ABC123", { ok: true });
    expect(w.watching()).toBe("ABC123");
    expect(w.emitted.filter(e => e.startsWith("stop_spectate"))).toEqual([]);
    w.fire("spectator_trick", { roomCode: "ABC123", version: 2, cards: [{ player: "p1", card: card(1) }, { player: "p2", card: card(3) }] });
    expect(w.cards("p2")).toEqual([label(3)]);
  });

  it("dois pedidos da mesma mesa aceitos na ordem do servidor (saiu e voltou ao lobby no meio): o velho não desfaz o novo", () => {
    const w = world({ spectating: null });
    w.run("spectateRoom('ABC123')");
    w.run("leaveOnlineLobby()");
    w.run("openOnlineLobby()");
    w.run("spectateRoom('ABC123')");
    expect(w.emitted).toEqual(["spectate:ABC123", "spectate:ABC123"]);
    w.reply("spectate", "ABC123", { ok: true }); // o velho
    expect(w.emitted.filter(e => e.startsWith("stop_spectate"))).toEqual([]);
    w.reply("spectate", "ABC123", { ok: true }); // o novo
    expect(w.watching()).toBe("ABC123");
    expect(w.screens.at(-1)).toBe("spectate-scr");
    w.fire("spectator_state", { ...base, version: 3, phase: "playing", turn: "p1", roundWins: [], table: [{ player: "p1", card: card(4) }] });
    expect(w.cards("p1")).toEqual([label(4)]);
  });

  it("pedido duplicado na reconexão (o velho ainda responde depois do novo): a inscrição continua", () => {
    const w = world({ spectating: null });
    w.run("spectateRoom('ABC123')");
    w.run("resumeSpectatingAfterReconnect()");
    expect(w.emitted).toEqual(["spectate:ABC123", "spectate:ABC123"]);
    w.acks[1].done = true; w.acks[1].cb({ ok: true }); // o novo confirma
    w.acks[0].done = true; w.acks[0].cb({ ok: true }); // o velho chega depois
    expect(w.watching()).toBe("ABC123");
    expect(w.emitted.filter(e => e.startsWith("stop_spectate"))).toEqual([]);
  });

  it("saída voluntária durante pedido duplicado: a resposta tarde é desfeita", () => {
    const w = world({ spectating: null });
    w.run("spectateRoom('ABC123')");
    w.run("spectateRoom('ABC123')");
    w.run("leaveOnlineLobby()");
    w.reply("spectate", "ABC123", { ok: true });
    expect(w.watching()).toBeNull();
    expect(w.emitted).toEqual(["spectate:ABC123", "stop_spectate:ABC123"]);
  });
});
