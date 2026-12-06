import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";

describe("multiplayer recovery client contract", () => {
  it("executa a restauração dos modais de Truco, Envido e Flor", () => {
    const client = readFileSync(resolve(process.cwd(), "client/public/game-runtime.js"), "utf8");
    const start = client.indexOf("function restorePendingOnlineNegotiation(state)");
    const end = client.indexOf("// ── Socket.io Connection", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);

    const calls: Array<{ kind: string; data: Record<string, unknown> }> = [];
    const context = {
      document: { getElementById: () => null },
      showOnlineTrucoModal: (data: Record<string, unknown>) => calls.push({ kind: "truco", data }),
      showOnlineEnvidoModal: (data: Record<string, unknown>) => calls.push({ kind: "envido", data }),
      showOnlineFlorModal: (data: Record<string, unknown>) => calls.push({ kind: "flor", data }),
    };
    vm.runInNewContext(`${client.slice(start, end)}; globalThis.restore = restorePendingOnlineNegotiation;`, context);
    const restore = (context as typeof context & { restore: (state: Record<string, unknown>) => void }).restore;

    restore({ phase: "truco_neg", turn: "p2", myRole: "p2", trucoCaller: "p1", trucoLevel: 2, myName: "Eu", opponentName: "Oponente" });
    restore({ phase: "envido_neg", turn: "p2", myRole: "p2", envidoCaller: "p1", envidoChain: ["envido"], envidoBet: 2, myName: "Eu", opponentName: "Oponente" });
    restore({ phase: "flor_neg", turn: "p2", myRole: "p2", florCaller: "p1", florChain: ["flor"], florBet: 3, myName: "Eu", opponentName: "Oponente" });

    expect(calls).toEqual([
      { kind: "truco", data: { level: 2, callerName: "Oponente" } },
      { kind: "envido", data: { action: "envido", bet: 2, callerName: "Oponente" } },
      { kind: "flor", data: { action: "flor", bet: 3, callerName: "Oponente" } },
    ]);
  });

  it("mantém o contrato de lock otimista e registro de evento no snapshot", () => {
    const server = readFileSync(resolve(process.cwd(), "server/socketServer.ts"), "utf8");
    expect(server).toContain("updateActiveOnlineGame(room.code, room.snapshotVersion");
    expect(server).toContain("lastEventId: eventId");
    expect(server).toContain("room.snapshotVersion += 1");
    expect(server).toContain("room.snapshotVersion = latest.version");
  });

  it("reidrata uma sala já presente na nova instância com o snapshot persistido mais recente", () => {
    const server = readFileSync(resolve(process.cwd(), "server/socketServer.ts"), "utf8");
    const reconnectStart = server.indexOf('socket.on("reconnect_game"');
    const reconnectEnd = server.indexOf('// ── Authoritative sync:', reconnectStart);
    const reconnectHandler = server.slice(reconnectStart, reconnectEnd);

    expect(reconnectHandler).toContain("const alreadyHydrated = rooms.get(roomCode)");
    // Adota o snapshot persistido, mas só se for mais novo que o da memória (nunca regride a sala).
    expect(reconnectHandler).toContain("adoptSnapshot(room, { state: JSON.parse(snapshot.stateJson) as GameState, version: snapshot.version })");
    // P2-23-16: a marca de retorno é gravada por um caminho só, comum à reconexão e à sincronização.
    expect(reconnectHandler).toContain("recordReturnOrRetry(io, room, role)");
    const syncStart = server.indexOf('socket.on("sync_game_state"');
    const syncHandler = server.slice(syncStart, server.indexOf('socket.on("disconnect"', syncStart));
    expect(syncHandler).toContain("recordReturnOrRetry(io, room, role)");
    const recordStart = server.indexOf("async function recordReturn(");
    expect(recordStart).toBeGreaterThan(-1);
    // Rodada 6 (P2-23-30): a função cresceu (a volta superada por outra instância é abandonada antes de gravar);
    // a busca vai até o fim da função, não até um número fixo de caracteres.
    expect(server.slice(recordStart, server.indexOf("\n}\n", recordStart))).toContain("persistRoomState(room, `reconnect:${role}`)");

    const disconnectStart = server.indexOf('socket.on("disconnect"');
    const disconnectHandler = server.slice(disconnectStart);
    expect(server).toContain("player1ReconnectedAt");
    expect(server).toContain("player2ReconnectedAt");
    // O prazo de reconexão é armado por armWalkover (rodada 3): a queda marca o instante e o prazo
    // confere a retomada gravada por outra instância contra esse instante.
    expect(disconnectHandler).toContain("armWalkover(io, room, player, userId, userName, Date.now())");
    const walkoverStart = server.indexOf("function armWalkover(");
    const walkoverHandler = server.slice(walkoverStart, server.indexOf("async function endOnlineGame", walkoverStart));
    expect(walkoverStart).toBeGreaterThan(-1);
    expect(walkoverHandler).toContain('player === "p1" ? persisted?.player1ReconnectedAt : persisted?.player2ReconnectedAt');
    // Rodada 5 (P2-23-24): a decisão "a marca gravada prova uma volta depois da queda?" saiu do armWalkover
    // para server/returnMark.ts (testada com milissegundos escolhidos em returnMark.test.ts). O armWalkover a
    // chama com a marca lida do banco e o instante da queda, e a regra do segundo continua conferida aqui.
    expect(walkoverHandler).toContain("returnCancelsWalkover({");
    expect(walkoverHandler).toContain("disconnectedAt,");
    const returnMark = readFileSync(resolve(process.cwd(), "server/returnMark.ts"), "utf8");
    expect(returnMark).toContain("Math.floor(disconnectedAt / 1_000) * 1_000");
  });
});
