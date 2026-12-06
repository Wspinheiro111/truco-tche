/**
 * Rodada 7 (P2-17-18): contratos do 1×1 entre instâncias que os testes com banco e a
 * reprodução com duas instâncias (scripts/repro-1v1-duas-instancias.mjs) não alcançam
 * sozinhos: a ordem dos avisos e o que o cliente faz com o resultado de uma mesa.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const server = readFileSync(resolve(process.cwd(), "server/socketServer.ts"), "utf8");
const client = readFileSync(resolve(process.cwd(), "client/public/game-runtime.js"), "utf8");

/** O texto de uma função ou bloco, do início marcado até o início marcado seguinte. */
function between(source: string, from: string, to: string) {
  const start = source.indexOf(from);
  expect(start, `início não encontrado: ${from}`).toBeGreaterThan(-1);
  const end = source.indexOf(to, start + from.length);
  expect(end, `fim não encontrado: ${to}`).toBeGreaterThan(start);
  return source.slice(start, end);
}

describe("1×1 entre instâncias: servidor", () => {
  it("o tempo esgotado só é avisado depois de gravado sobre a versão lida", () => {
    const task = between(server, 'room.turnTimer = setTimeout(() => oneVsOneTasks(io, room).run("turn_timeout"', "async function persistAndEmitGameState");
    const persist = task.indexOf('persistAndEmitGameState(io, room, "turn_timeout")');
    expect(persist).toBeGreaterThan(-1);
    // Os dois avisos saem de um único lugar (announceTimeout), e ele só é chamado depois da gravação.
    expect(task.match(/emit\("turn_timeout"/g)?.length).toBe(1);
    expect(task.match(/emit\("player_folded"/g)?.length).toBe(1);
    const calls = Array.from(task.matchAll(/announceTimeout\(\)/g)).map(match => match.index!);
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) expect(call).toBeGreaterThan(persist);
    // Um tempo descartado pela versão não vira evento de jogo: a tarefa sai antes do aviso.
    const discarded = task.slice(task.indexOf("tempo de ${currentPlayer} descartado"));
    expect(discarded.indexOf("return;")).toBeGreaterThan(-1);
  });

  it("o tempo que a outra instância já gravou, igual e na versão seguinte, só é avisado; qualquer outro é descartado", () => {
    const task = between(server, 'room.turnTimer = setTimeout(() => oneVsOneTasks(io, room).run("turn_timeout"', "async function persistAndEmitGameState");
    expect(task).toContain('adopted?.eventId === "turn_timeout" && versionRead !== null && adopted.version === versionRead + 1');
    // A marca de uma perda anterior não vale para esta tentativa.
    expect(task.indexOf("room.adopted = null;")).toBeLessThan(task.indexOf('persistAndEmitGameState(io, room, "turn_timeout")'));
    // O aviso do tempo vem de um só lugar, usado pelos dois caminhos.
    expect(task.match(/announceTimeout\(\)/g)?.length).toBe(2);
    const persist = between(server, "async function persistRoomState(", "function adoptedByLostWrite");
    expect(persist).toContain("room.adopted = { version: latest.version, eventId: latest.lastEventId };");
  });

  it("a próxima mão readota a versão gravada e distribui de novo, em vez de parar entre as mãos", () => {
    const deal = between(server, "async function dealNextHand(", "const NEXT_HAND_ATTEMPTS");
    expect(deal).toContain("for (let attempt = 0; attempt < NEXT_HAND_ATTEMPTS; attempt++)");
    expect(deal).toContain('room.state.phase !== "between_hands"');
    expect(deal).toContain("deliverPersistedFinish");
    expect(deal).toContain("throw new Error");
  });

  it("uma próxima mão marcada por sala nesta instância", () => {
    const schedule = between(server, "function scheduleNextHand(", "/** Fim da partida 1×1");
    expect(schedule).toContain("if (room.nextHandTimer || room.gameEnded) return;");
    expect(server).toContain("function cancelNextHand(room: RoomData)");
  });

  it("o fim gravado por outra instância chega aos jogadores desta, uma vez, sem gravar resultado", () => {
    const deliver = between(server, "async function deliverPersistedFinish(", "/**\n * Entrega a esta conexão o fim gravado");
    // Rodada 8: a reserva da entrega vem antes de qualquer await (a rodada 7 só conferia a marca).
    expect(deliver).toContain("if (room.finishDelivered || room.finishDelivering) return;");
    expect(deliver).toContain('emitFinishToRoom(io, room.code, finish)');
    expect(deliver).not.toContain("recordOnlineResult");
    expect(deliver).not.toContain("settleOnlineResult");
    // O fim anunciado por esta instância também conta como entregue e leva a sala.
    const end = between(server, "async function endOnlineGame(", "async function recordOnlineResult");
    expect(end).toContain("room.finishDelivered = true;");
    expect(end).toContain("roomCode: room.code,");
  });

  it("a sala sem convidado só fecha se o banco ainda a tiver esperando", () => {
    const expire = between(server, "async function expireWaitingRoom(", "function adoptStartedCopy(");
    expect(expire).toContain("if (room.guestSocket || room.state) return;");
    expect(expire).toContain('eq(onlineRooms.status, "waiting")');
    expect(expire.indexOf("affectedRows !== 1")).toBeLessThan(expire.indexOf('emit("room_timeout"'));
    // Os dois caminhos que armam a espera (criar e recuperar a sala) usam essa função.
    expect(server.match(/expireWaitingRoom\(io, code, broadcastWaitingRooms\)/g)?.length).toBe(2);
  });

  it("a cópia que recebe a partida gravada encerra a espera e retoma a próxima mão", () => {
    const adopt = between(server, "function adoptStartedCopy(", "async function startGame(");
    expect(adopt).toContain("clearTimeout(room.waitingTimer)");
    expect(adopt).toContain('scheduleNextHand(io, room, "next_hand:resume")');
    const sync = between(server, 'socket.on("sync_game_state"', '// ── Disconnect ──');
    expect(sync).toContain("adoptStartedCopy(io, room)");
    expect(sync).toContain("deliverTableFinishToSocket(io, socket, user.userId");
    // Só quem jogou a partida recebe o fim gravado.
    const toSocket = between(server, "export async function deliverTableFinishToSocket(", "/** O game_over de uma partida 1×1 encerrada");
    expect(toSocket).toContain("persistedFinishEvent(table)");
    expect(toSocket).toContain("table.player1Id !== userId && table.player2Id !== userId");
    const reconnect = between(server, 'socket.on("reconnect_game"', '// ── Authoritative sync');
    expect(reconnect).toContain("adoptStartedCopy(io, room)");
    expect(reconnect).toContain("deliverPersistedFinish(io, room)");
  });
});

describe("1×1 entre instâncias: cliente", () => {
  it("pede a mesa que ocupa ao sincronizar, para receber o fim gravado por outra instância", () => {
    // P3-23-20: o pedido continua nomeando a mesa; o cliente só registra o pedido para saber que a
    // resposta é dele (uma sincronização que nomeia a mesa nunca troca a mesa ativa).
    expect(client).toContain("const request = beginOnlineTableRequest('sync', sioRoom || null);");
    expect(client).toContain("sio.emit('sync_game_state', { roomCode: sioRoom || undefined, requestId: request.id }, () => endOnlineTableRequest(request));");
  });

  it("lê o resultado com o papel da mesa que acabou, não o da mesa em que o jogador está agora", () => {
    const onGameOver = between(client, "const onGameOver = (data) => {", "sio.__ttOnGameOver = onGameOver;");
    expect(onGameOver).toContain("const tableRole = (eventRoom && onlineTableRoles.get(eventRoom)) || sioRole;");
    expect(onGameOver).toContain("data.winner === (data.teamGame ? sioGameState?.team : tableRole)");
    const remember = between(client, "function rememberOnlineTableRole(state) {", "function scheduleOnlineStateSync()");
    expect(remember).toContain("state.isTeamGame");
    expect(remember).toContain("while (onlineTableRoles.size > 20)");
    const gameState = between(client, "sio.on('game_state', (data) => {", "sio.on('round_result'");
    expect(gameState).toContain("rememberOnlineTableRole(data);");
  });

  it("fecha a mesa anterior antes de sentar na próxima do campeonato", () => {
    const enter = between(client, "function enterTournamentMatch(data) {", "function stopTournamentMatchMonitor()");
    const close = enter.indexOf("sio.emit('sync_game_state', { roomCode: sioRoom, requestId: closing.id }");
    const seat = enter.indexOf("const takeSeat = () => {");
    expect(close).toBeGreaterThan(-1);
    expect(close).toBeLessThan(seat);
    expect(enter).toContain("tournamentEntry.closedRoom !== sioRoom");
    // Sem resposta do servidor, a entrada segue sozinha.
    expect(enter).toContain("const fallback = setTimeout(proceed, 4000);");
    expect(enter).toContain("clearTimeout(fallback); proceed();");
  });
});
